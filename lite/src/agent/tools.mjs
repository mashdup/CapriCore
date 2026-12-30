// SPDX-License-Identifier: GPL-3.0-only
/** OpenAI function-calling tools exposed to the model. */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { captureScreen } from '../screen.mjs';
import { createSkillRegistry } from '../skills.mjs';
import { createUnifiedDiff } from '../diff.mjs';
import {
  browsePage,
  browseScreenshot,
  browseExtract,
  browseEval,
  isBrowserAvailable,
} from '../browser.mjs';

function stripHtml(text) {
  return text
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---- calculator (safe expression evaluator, no eval) ----
const MATH_FUNCTIONS = {
  sqrt: Math.sqrt,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  log: Math.log10,
  ln: Math.log,
  log10: Math.log10,
  log2: Math.log2,
  abs: Math.abs,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  min: Math.min,
  max: Math.max,
  pow: Math.pow,
  exp: Math.exp,
};

export function evaluateExpression(input) {
  const source = String(input ?? '')
    .replace(/\s+/g, '')
    .toLowerCase();
  if (!source || source.length > 200) throw new Error('Expression is empty or too long.');
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if ((c >= '0' && c <= '9') || c === '.') {
      let j = i;
      while (j < source.length && ((source[j] >= '0' && source[j] <= '9') || source[j] === '.'))
        j += 1;
      const value = Number(source.slice(i, j));
      if (!Number.isFinite(value)) throw new Error(`Invalid number: ${source.slice(i, j)}`);
      tokens.push({ type: 'num', value });
      i = j;
      continue;
    }
    if (/[a-z]/.test(c)) {
      let j = i;
      while (j < source.length && /[a-z0-9_]/.test(source[j])) j += 1;
      tokens.push({ type: 'name', value: source.slice(i, j) });
      i = j;
      continue;
    }
    if ('+-*/%^(),'.includes(c)) {
      tokens.push({ type: c });
      i += 1;
      continue;
    }
    throw new Error(`Unexpected character: ${c}`);
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const expect = (type) => {
    if (peek()?.type !== type) throw new Error(`Expected ${type}`);
    return next();
  };

  function parseExpression() {
    let left = parseTerm();
    while (peek()?.type === '+' || peek()?.type === '-') {
      const op = next().type;
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }
  function parseTerm() {
    let left = parseUnary();
    while (['*', '/', '%'].includes(peek()?.type)) {
      const op = next().type;
      const right = parseUnary();
      if (op === '*') left *= right;
      else if (op === '/') {
        if (right === 0) throw new Error('Division by zero.');
        left /= right;
      } else left %= right;
    }
    return left;
  }
  function parseUnary() {
    if (peek()?.type === '-') {
      next();
      return -parseUnary();
    }
    if (peek()?.type === '+') {
      next();
      return parseUnary();
    }
    return parsePower();
  }
  function parsePower() {
    const base = parsePrimary();
    if (peek()?.type === '^') {
      next();
      return Math.pow(base, parseUnary());
    }
    return base;
  }
  function parsePrimary() {
    const token = peek();
    if (!token) throw new Error('Unexpected end of expression.');
    if (token.type === 'num') {
      next();
      return token.value;
    }
    if (token.type === '(') {
      next();
      const value = parseExpression();
      expect(')');
      return value;
    }
    if (token.type === 'name') {
      next();
      if (token.value === 'pi') return Math.PI;
      if (token.value === 'e') return Math.E;
      const fn = MATH_FUNCTIONS[token.value];
      if (!fn) throw new Error(`Unknown name: ${token.value}`);
      expect('(');
      const args = [];
      if (peek()?.type !== ')') {
        args.push(parseExpression());
        while (peek()?.type === ',') {
          next();
          args.push(parseExpression());
        }
      }
      expect(')');
      return fn(...args);
    }
    throw new Error('Unexpected token.');
  }

  const value = parseExpression();
  if (pos !== tokens.length) throw new Error('Unexpected trailing input.');
  if (!Number.isFinite(value)) throw new Error('Result is not a finite number.');
  return value;
}

// ---- web search ----
function decodeEntities(text) {
  return String(text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeDuckDuckGoUrl(href) {
  let url = String(href);
  if (url.startsWith('//')) url = `https:${url}`;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.endsWith('duckduckgo.com') && parsed.pathname === '/l/') {
      const target = parsed.searchParams.get('uddg');
      if (target) return decodeURIComponent(target);
    }
    return parsed.href;
  } catch {
    return url;
  }
}

export function parseDuckDuckGoHtml(html, limit = 5) {
  const links = [];
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let match;
  while ((match = linkRe.exec(html))) {
    const url = decodeDuckDuckGoUrl(match[1]);
    if (/duckduckgo\.com\/y\.js|bing\.com\/aclick/.test(url)) continue;
    links.push({ url, title: decodeEntities(match[2]) });
  }
  const snippets = [];
  const snippetRe =
    /<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/g;
  while ((match = snippetRe.exec(html))) snippets.push(decodeEntities(match[1]));
  const results = [];
  for (let index = 0; index < links.length && results.length < limit; index += 1) {
    results.push({
      title: links[index].title,
      url: links[index].url,
      snippet: snippets[index] ?? '',
    });
  }
  return results;
}

function parseInstantAnswer(json, limit = 5) {
  const results = [];
  const push = (title, url, snippet) => {
    if (!url || results.length >= limit) return;
    if (results.some((entry) => entry.url === url)) return;
    results.push({ title: title || url, url, snippet: snippet || '' });
  };
  if (json.AbstractText && json.AbstractURL)
    push(json.Heading || json.AbstractText.slice(0, 80), json.AbstractURL, json.AbstractText);
  for (const item of json.Results ?? []) push(item.Text, item.FirstURL, item.Text);
  const walk = (topics) => {
    for (const topic of topics ?? []) {
      if (topic.Topics) walk(topic.Topics);
      else push(topic.Text, topic.FirstURL, topic.Text);
    }
  };
  walk(json.RelatedTopics);
  return results;
}

const defaultSkillRegistry = createSkillRegistry();

function timeoutSignal(ms, signal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

async function searchWeb(query, maxResults = 5, fetchImpl = fetch, signal) {
  const q = String(query ?? '')
    .trim()
    .slice(0, 300);
  if (!q) throw new Error('Query is required.');
  const limit = Math.min(8, Math.max(1, Number(maxResults) || 5));
  const userAgent =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
  let results = [];
  try {
    const response = await fetchImpl(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
      {
        headers: { 'user-agent': userAgent, accept: 'text/html' },
        signal: timeoutSignal(12000, signal),
      },
    );
    if (response.ok) results = parseDuckDuckGoHtml(await response.text(), limit);
  } catch {
    // Fall through to the instant answer API.
  }
  if (!results.length) {
    try {
      const response = await fetchImpl(
        `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`,
        {
          headers: { 'user-agent': userAgent, accept: 'application/json' },
          signal: timeoutSignal(12000, signal),
        },
      );
      if (response.ok) results = parseInstantAnswer(await response.json(), limit);
    } catch {
      // No results available.
    }
  }
  return { query: q, results };
}

// ---- scoped file access ----
function realDir(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

export function resolveScopedPath(config, requested) {
  const dirs = (config?.files?.allowedDirs ?? [])
    .map((dir) => String(dir ?? '').trim())
    .filter(Boolean)
    .map((dir) => path.resolve(dir));
  if (!dirs.length)
    throw new Error(
      'File access is not configured. Add allowed folders in Settings → File access.',
    );
  const target = path.isAbsolute(requested)
    ? path.resolve(requested)
    : path.resolve(dirs[0], requested);
  let probe = target;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const resolvedProbe = realDir(probe);
  const inside = dirs.some((dir) => {
    const relative = path.relative(realDir(dir), resolvedProbe);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  });
  if (!inside) throw new Error('Path is outside the allowed folders.');
  return target;
}

function runShell(command, config, dataDir, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ error: 'Aborted by owner.' });
      return;
    }
    const timeout = Math.min(60000, Math.max(1000, Number(config.timeoutMs) || 15000));
    const cwd = config.cwd && existsSync(config.cwd) ? config.cwd : dataDir || process.cwd();
    const child = spawn(command, { shell: true, cwd, windowsHide: true, env: process.env });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try {
        child.kill();
      } catch {
        // Ignore.
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const append = (text, chunk) => (text.length >= 8000 ? text : (text + chunk).slice(0, 8000));
    child.stdout?.on('data', (chunk) => {
      stdout = append(stdout, chunk.toString());
    });
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk.toString());
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // Ignore.
      }
    }, timeout);
    child.once('error', (error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ error: String(error.message ?? error) });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (aborted) {
        resolve({
          exitCode: code,
          stdout,
          stderr,
          timedOut,
          aborted: true,
          error: 'Aborted by owner.',
        });
        return;
      }
      resolve({ exitCode: code, stdout, stderr, timedOut });
    });
  });
}

const URL_NAME_SPEC = {
  type: 'string',
  description: 'Page URL (http/https; bare hosts default to https).',
  minLength: 4,
  maxLength: 2048,
};
const WAIT_FOR_SPEC = {
  type: 'string',
  description: 'Optional CSS selector to wait for after loading (and after actions).',
  maxLength: 200,
};
const BROWSE_ACTIONS_SPEC = {
  type: 'array',
  maxItems: 20,
  description:
    'Optional ordered page actions to perform before reading. Supported: click/hover/press/wait_for (selector or key string), type (with text), select (with value), scroll ({x,y,selector?}), delay_ms, evaluate. Examples: [{"click":"button"},{"type":"input","text":"Ada"},{"press":"Enter"},{"wait_for":"#result"},{"scroll":{"x":0,"y":600}},{"select":"#s","value":"m"}].',
  items: { type: 'object' },
};

/** @type {Record<string, {description:string, parameters:object, execute:(args:object, ctx:object)=>Promise<any>|any}>} */
export const TOOLS = {
  remember: {
    description:
      'Save a durable fact about the owner or their preferences so you can recall it in future conversations. Use concise third-person statements. If the fact is already stored the tool still succeeds and reports duplicate: true — do not retry or claim it failed.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: {
          type: 'string',
          description: 'The fact to remember.',
          minLength: 1,
          maxLength: 500,
        },
        kind: {
          type: 'string',
          description: 'Category: fact, preference, or person.',
          maxLength: 24,
        },
      },
      required: ['text'],
    },
    async execute({ text, kind = 'fact' }, { memory, store }) {
      if (memory) {
        const fact = await memory.remember(
          String(text).trim(),
          String(kind || 'fact').slice(0, 24),
          { value: 75, reason: 'saved by Capri via remember tool' },
        );
        return {
          saved: true,
          duplicate: Boolean(fact.duplicate),
          alreadyKnown: Boolean(fact.duplicate),
          id: fact.id,
          text: fact.text,
        };
      }
      const fact = store.addFact(String(text).trim(), String(kind || 'fact').slice(0, 24));
      return { saved: true, duplicate: false, alreadyKnown: false, id: fact.id, text: fact.text };
    },
  },
  recall: {
    description: 'Search your saved memory for facts relevant to a query.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'What to look for.', minLength: 1, maxLength: 200 },
      },
      required: ['query'],
    },
    async execute({ query }, { memory, store }) {
      const facts = memory
        ? await memory.recall(String(query), 8)
        : store.recallFacts(String(query), 8);
      return { facts: facts.map((f) => ({ id: f.id, text: f.text, kind: f.kind })) };
    },
  },
  forget: {
    description: 'Delete a saved fact from memory by its id.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'integer', description: 'The fact id to remove.' } },
      required: ['id'],
    },
    async execute({ id }, { store }) {
      return { removed: store.deleteFact(Number(id)) };
    },
  },
  get_time: {
    description: 'Get the current local date and time.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    async execute() {
      const now = new Date();
      return {
        iso: now.toISOString(),
        local: now.toLocaleString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      };
    },
  },
  look_at_screen: {
    description:
      "Capture the owner's screen and see it. Use when the owner asks what is on their screen or about something visual on their desktop.",
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    async execute(_args, ctx) {
      const capture = ctx?.captureScreen ?? captureScreen;
      ctx?.signal?.throwIfAborted?.();
      const shot = await capture();
      return {
        imageDataUrl: shot.dataUrl,
        width: shot.width,
        height: shot.height,
        capturedAt: new Date().toISOString(),
      };
    },
  },
  calculator: {
    description:
      'Evaluate a math expression safely. Supports + - * / % ^, parentheses, functions (sqrt, sin, cos, tan, log, ln, abs, round, floor, ceil, min, max, pow) and constants pi, e.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        expression: {
          type: 'string',
          description: 'The expression to evaluate, e.g. "sqrt(2) * 3 + 1".',
          minLength: 1,
          maxLength: 200,
        },
      },
      required: ['expression'],
    },
    async execute({ expression }) {
      return { expression, result: evaluateExpression(expression) };
    },
  },
  web_search: {
    description: 'Search the web for current information. Returns titles, URLs and snippets.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'What to search for.', minLength: 2, maxLength: 300 },
        maxResults: {
          type: 'integer',
          description: 'How many results (1-8).',
          minimum: 1,
          maximum: 8,
        },
      },
      required: ['query'],
    },
    async execute({ query, maxResults }, ctx = {}) {
      return searchWeb(query, maxResults, fetch, ctx.signal);
    },
  },
  http_get: {
    description: 'Fetch a web page or JSON API and return a short plain-text excerpt.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: {
          type: 'string',
          description: 'An http or https URL.',
          minLength: 8,
          maxLength: 2048,
        },
      },
      required: ['url'],
    },
    async execute({ url }, ctx = {}) {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol))
        throw new Error('Only http and https URLs are allowed.');
      const response = await fetch(parsed, {
        redirect: 'follow',
        signal: timeoutSignal(10000, ctx.signal),
        headers: { 'user-agent': 'CapriLite/0.1' },
      });
      const contentType = response.headers.get('content-type') ?? '';
      const raw = (await response.text()).slice(0, 200_000);
      const text = contentType.includes('html') ? stripHtml(raw) : raw;
      return { status: response.status, url: response.url, text: text.slice(0, 4000) };
    },
  },
  browse: {
    description:
      'Open a web page in a headless browser (runs page JavaScript) and read it as Markdown. Use instead of http_get for modern/JS sites, reading articles, checking pages, or interacting first with actions (click, type, press, select, scroll, wait_for). Returns title, final URL, Markdown and links.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: URL_NAME_SPEC,
        actions: BROWSE_ACTIONS_SPEC,
        waitFor: WAIT_FOR_SPEC,
        maxChars: {
          type: 'integer',
          description: 'Max Markdown characters to return (400-12000).',
          minimum: 400,
          maximum: 12000,
        },
      },
      required: ['url'],
    },
    async execute(args, { config, signal }) {
      return browsePage(config, args, { signal });
    },
  },
  browse_screenshot: {
    description:
      'Open a web page in a headless browser and take a screenshot you can see. Use when a page needs to be looked at visually (layout, images, charts, verifying something after actions). Supports actions and waitFor like browse.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: URL_NAME_SPEC,
        actions: BROWSE_ACTIONS_SPEC,
        waitFor: WAIT_FOR_SPEC,
        fullPage: {
          type: 'boolean',
          description: 'Capture the whole page instead of the 1280x720 viewport.',
        },
        format: {
          type: 'string',
          enum: ['png', 'jpeg'],
          description: 'Image format (default png).',
        },
      },
      required: ['url'],
    },
    async execute(args, { config, signal }) {
      return browseScreenshot(config, args, { signal });
    },
  },
  browse_extract: {
    description:
      'Open a web page and extract structured data matching a JSON spec. Each spec key maps to a CSS selector or an object like {"selector":"li","all":true,"fields":{"name":"a","price":{"selector":"b","type":"number"}}}. Use for repeated records, tables, prices and link lists.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: URL_NAME_SPEC,
        spec: {
          type: 'object',
          description: 'Extraction spec: output keys mapped to CSS selectors or selector objects.',
          additionalProperties: true,
        },
        actions: BROWSE_ACTIONS_SPEC,
        waitFor: WAIT_FOR_SPEC,
        maxChars: {
          type: 'integer',
          description: 'Max JSON characters to return (400-16000).',
          minimum: 400,
          maximum: 16000,
        },
      },
      required: ['url', 'spec'],
    },
    async execute(args, { config, signal }) {
      return browseExtract(config, args, { signal });
    },
  },
  browse_eval: {
    description:
      'Open a web page and run a JavaScript expression/script inside the page, returning its JSON value. Use for computed values (counts, text, attributes) that Markdown does not expose cleanly.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: URL_NAME_SPEC,
        script: {
          type: 'string',
          description: 'JavaScript to evaluate in the page (should produce a JSON value).',
          minLength: 1,
          maxLength: 4000,
        },
        actions: BROWSE_ACTIONS_SPEC,
        waitFor: WAIT_FOR_SPEC,
        maxChars: {
          type: 'integer',
          description: 'Max JSON characters to return (400-16000).',
          minimum: 400,
          maximum: 16000,
        },
      },
      required: ['url', 'script'],
    },
    async execute(args, { config, signal }) {
      return browseEval(config, args, { signal });
    },
  },
  file_list: {
    description: 'List files and folders inside an allowed folder.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          description: 'Folder path (absolute or relative to the first allowed folder).',
          maxLength: 1024,
        },
        limit: {
          type: 'integer',
          description: 'Maximum entries (1-200).',
          minimum: 1,
          maximum: 200,
        },
      },
      required: [],
    },
    async execute({ path: dir = '.', limit = 100 }, { config }) {
      const target = resolveScopedPath(config, dir);
      const stat = statSync(target);
      if (!stat.isDirectory()) throw new Error('Not a directory.');
      const max = Math.min(200, Math.max(1, Number(limit) || 100));
      const entries = readdirSync(target, { withFileTypes: true })
        .slice(0, max)
        .map((entry) => {
          let size = null;
          const type = entry.isDirectory() ? 'dir' : 'file';
          try {
            if (entry.isFile()) size = statSync(path.join(target, entry.name)).size;
          } catch {
            // Ignore unreadable entries.
          }
          return { name: entry.name, type, size };
        });
      return { path: target, entries };
    },
  },
  file_read: {
    description: 'Read a text file inside an allowed folder.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          description: 'File path (absolute or relative to the first allowed folder).',
          minLength: 1,
          maxLength: 1024,
        },
        maxBytes: {
          type: 'integer',
          description: 'Maximum bytes to read (default 100000).',
          minimum: 1,
          maximum: 200000,
        },
      },
      required: ['path'],
    },
    async execute({ path: file, maxBytes = 100000 }, { config }) {
      const target = resolveScopedPath(config, file);
      const stat = statSync(target);
      if (!stat.isFile()) throw new Error('Not a file.');
      const cap = Math.min(200000, Math.max(1, Number(maxBytes) || 100000));
      const buffer = readFileSync(target);
      const slice = buffer.subarray(0, cap);
      if (slice.includes(0)) throw new Error('Binary files are not supported.');
      return {
        path: target,
        size: stat.size,
        truncated: buffer.length > cap,
        text: slice.toString('utf8'),
      };
    },
  },
  file_write: {
    description: 'Write or overwrite a text file inside an allowed folder.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          description: 'File path (absolute or relative to the first allowed folder).',
          minLength: 1,
          maxLength: 1024,
        },
        content: { type: 'string', description: 'File contents.', maxLength: 200000 },
      },
      required: ['path', 'content'],
    },
    async execute({ path: file, content }, { config }) {
      const text = String(content ?? '');
      if (text.length > 200000) throw new Error('Content is too large (max 200 KB).');
      const target = resolveScopedPath(config, file);
      const existed = existsSync(target);
      let before = '';
      let canDiff = !existed;
      if (existed) {
        try {
          const stat = statSync(target);
          if (stat.isFile() && stat.size <= 400000) {
            const raw = readFileSync(target);
            if (!raw.includes(0)) {
              before = raw.toString('utf8');
              canDiff = true;
            }
          }
        } catch {
          canDiff = false;
        }
      }
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, text, 'utf8');
      const change = canDiff
        ? createUnifiedDiff(before, text, { path: path.basename(target) })
        : null;
      return {
        path: target,
        bytes: Buffer.byteLength(text),
        created: !existed,
        ...(change
          ? {
              additions: change.additions,
              deletions: change.deletions,
              diff: change.diff,
              ...(change.truncated ? { diffTruncated: true } : {}),
            }
          : {}),
      };
    },
  },
  shell: {
    description:
      'Run a shell command on the local machine and return its exit code and output. Only available when shell access is enabled.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: {
          type: 'string',
          description: 'The command line to run.',
          minLength: 1,
          maxLength: 2000,
        },
        timeoutMs: {
          type: 'integer',
          description: 'Timeout in milliseconds (1000-60000).',
          minimum: 1000,
          maximum: 60000,
        },
      },
      required: ['command'],
    },
    async execute({ command, timeoutMs }, { config, signal }) {
      const shell = config?.shell ?? {};
      const cmd = String(command ?? '').trim();
      if (!cmd || cmd.length > 2000) throw new Error('Command is empty or too long.');
      const allowed = Array.isArray(shell.allowedCommands)
        ? shell.allowedCommands.map((item) => String(item).trim()).filter(Boolean)
        : [];
      if (allowed.length && !allowed.some((prefix) => cmd === prefix || cmd.startsWith(prefix))) {
        throw new Error(`Command not allowed. Allowed prefixes: ${allowed.join(', ')}`);
      }
      const effectiveTimeout = timeoutMs ?? shell.timeoutMs;
      return runShell(cmd, { ...shell, timeoutMs: effectiveTimeout }, config.dataDir, signal);
    },
  },
  edit: {
    description:
      'Edit a text file inside an allowed folder by replacing an exact string. oldText must match exactly once unless replaceAll is true. Prefer this over file_write for small changes.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          description: 'File path (absolute or relative to the first allowed folder).',
          minLength: 1,
          maxLength: 1024,
        },
        oldText: {
          type: 'string',
          description: 'Exact text to replace (must be unique in the file unless replaceAll).',
          minLength: 1,
          maxLength: 20000,
        },
        newText: {
          type: 'string',
          description: 'Replacement text (may be empty to delete the match).',
          maxLength: 20000,
        },
        replaceAll: {
          type: 'boolean',
          description: 'Replace every occurrence instead of requiring a unique match.',
        },
      },
      required: ['path', 'oldText', 'newText'],
    },
    async execute({ path: file, oldText, newText, replaceAll }, { config, signal }) {
      signal?.throwIfAborted?.();
      const find = String(oldText ?? '');
      const replace = String(newText ?? '');
      if (!find) throw new Error('oldText is required.');
      if (find === replace) throw new Error('oldText and newText are identical.');
      if (find.length > 20000 || replace.length > 20000)
        throw new Error('Edit text is too large (max 20 KB each).');
      const target = resolveScopedPath(config, file);
      const stat = statSync(target);
      if (!stat.isFile()) throw new Error('Not a file.');
      const text = readFileSync(target, 'utf8');
      if (text.includes('\u0000')) throw new Error('Binary files are not supported.');
      const parts = text.split(find);
      const matches = parts.length - 1;
      if (matches === 0) throw new Error('oldText was not found in the file.');
      if (matches > 1 && !replaceAll)
        throw new Error(
          `oldText matches ${matches} times; include more context to make it unique or set replaceAll.`,
        );
      const updated = parts.join(replace);
      writeFileSync(target, updated, 'utf8');
      const change = createUnifiedDiff(text, updated, { path: path.basename(target) });
      return {
        path: target,
        replaced: matches,
        bytes: Buffer.byteLength(updated),
        additions: change.additions,
        deletions: change.deletions,
        diff: change.diff,
        ...(change.truncated ? { diffTruncated: true } : {}),
      };
    },
  },
  load_skill: {
    description:
      'Load the full instructions of an available skill by name (skills are listed in your system prompt). Use before starting a specialized workflow like browser research, form filling, or a coding task.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: {
          type: 'string',
          description: 'Skill name from the SKILLS section.',
          minLength: 1,
          maxLength: 64,
        },
      },
      required: ['name'],
    },
    async execute({ name }, ctx = {}) {
      const registry = ctx.skills ?? defaultSkillRegistry;
      const skill = registry.read(name);
      if (!skill)
        throw new Error(
          `Unknown skill: ${name}. Available: ${
            registry
              .list()
              .map((item) => item.name)
              .join(', ') || '(none)'
          }`,
        );
      return {
        name: skill.name,
        description: skill.description,
        instructions: skill.instructions,
      };
    },
  },
};

export function isToolAvailable(name, config) {
  if (!Object.hasOwn(TOOLS, name)) return false;
  if (name.startsWith('file_') || name === 'edit')
    return Array.isArray(config?.files?.allowedDirs) && config.files.allowedDirs.length > 0;
  if (name === 'browse' || name.startsWith('browse_')) return isBrowserAvailable(config);
  return true;
}

export function openAiTools(enabled = Object.keys(TOOLS), config = {}) {
  return enabled
    .filter((name) => isToolAvailable(name, config))
    .map((name) => ({
      type: 'function',
      function: {
        name,
        description: TOOLS[name].description,
        parameters: TOOLS[name].parameters,
      },
    }));
}

export async function executeTool(name, rawArguments, ctx) {
  const tool = TOOLS[name];
  if (!tool) return { error: `Unknown tool: ${name}` };
  let args;
  try {
    args =
      typeof rawArguments === 'string' ? JSON.parse(rawArguments || '{}') : (rawArguments ?? {});
  } catch {
    return { error: 'Tool arguments were not valid JSON.' };
  }
  try {
    const result = await tool.execute(args, ctx);
    return { result };
  } catch (error) {
    return { error: String(error?.message ?? error).slice(0, 500) };
  }
}
