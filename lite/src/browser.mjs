// SPDX-License-Identifier: GPL-3.0-only
// Headless browser integration backed by Blood Browser (context-dot-dev/blood-browser).
// We invoke its CLI with --json and no shell, one page per call.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MAX_STDOUT = 24 * 1024 * 1024;
const MAX_STDERR = 16 * 1024;
const MAX_DATA_URL = 12_000_000;

// Action grammar accepted by the Blood Browser CLI (version 0.1.12).
const SIMPLE_ACTIONS = new Set(['click', 'hover', 'wait_for', 'press']);
const PRIMARY_ACTIONS = new Set([
  'click',
  'hover',
  'wait_for',
  'press',
  'type',
  'select',
  'scroll',
  'delay_ms',
  'evaluate',
]);
const ACTION_FIELDS = new Set([...PRIMARY_ACTIONS, 'text', 'value', 'x', 'y', 'selector']);
const ACTION_HELP =
  'click, type (with text), press, select (with value), hover, scroll, wait_for, delay_ms or evaluate';

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function scriptDescriptor(file) {
  if (!existsSync(file)) return null;
  if (/\.(c|m)?js$/i.test(file)) return { command: process.execPath, argsPrefix: [file] };
  return { command: file, argsPrefix: [] };
}

function findOnPath(name) {
  const dirs = String(process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? String(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((ext) => ext.trim().toLowerCase())
          .filter(Boolean)
      : [''];
  const base = name.replace(/\.(exe|cmd|bat|com)$/i, '');
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, base + ext);
      try {
        if (statSync(file).isFile()) return file;
      } catch {
        // Not in this directory.
      }
    }
  }
  return null;
}

/**
 * Finds a usable Blood Browser executable. Order: configured binary/env, local npm
 * optional dependency, standard Windows install, then PATH.
 */
export function resolveBrowser(config = {}) {
  const configured = String(
    config?.browser?.binary || process.env.CAPRI_LITE_BROWSER_BIN || '',
  ).trim();
  if (configured) return scriptDescriptor(configured);

  const scope = path.join(LITE_ROOT, 'node_modules', '@context-dot-dev');
  const nativeName = `blood-browser-${process.platform}-${process.arch}`;
  const nativeBin = path.join(
    scope,
    nativeName,
    'bin',
    process.platform === 'win32' ? 'blood-browser.exe' : 'blood-browser',
  );
  if (existsSync(nativeBin)) return { command: nativeBin, argsPrefix: [] };

  const launcher = path.join(scope, 'blood-browser', 'launcher.cjs');
  if (existsSync(launcher)) return { command: process.execPath, argsPrefix: [launcher] };

  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const installed = path.join(
      process.env.LOCALAPPDATA,
      'Programs',
      'Blood Browser',
      'blood-browser.exe',
    );
    if (existsSync(installed)) return { command: installed, argsPrefix: [] };
  }

  const onPath = findOnPath('blood-browser');
  if (onPath) return { command: onPath, argsPrefix: [] };
  return null;
}

export function isBrowserAvailable(config = {}) {
  return resolveBrowser(config) !== null;
}

/** Accepts http(s) URLs and bare hosts (assumed https). Rejects file:, data:, etc. */
export function normalizeBrowserUrl(input) {
  let text = String(input ?? '').trim();
  if (!text) throw new Error('URL is required.');
  if (text.length > 2048) throw new Error('URL is too long (max 2048 characters).');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const protocol = text.slice(0, text.indexOf('://')).toLowerCase();
    if (protocol !== 'http' && protocol !== 'https')
      throw new Error('Only http and https URLs are allowed.');
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/]+:\d+(\/|$)/.test(text)) {
    // Looks like javascript:, data:, mailto:, file: and friends.
    throw new Error('Only http and https URLs are allowed.');
  } else {
    text = 'https://' + text;
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('URL is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('Only http and https URLs are allowed.');
  return url.toString();
}

function validateAction(step, index) {
  const where = `actions[${index}]`;
  if (!step || typeof step !== 'object' || Array.isArray(step))
    throw new Error(`${where}: each action must be an object, e.g. {"click":"button"}.`);
  const keys = Object.keys(step);
  const unknown = keys.filter((key) => !ACTION_FIELDS.has(key));
  if (unknown.length) {
    throw new Error(
      `${where}: unsupported action keys: ${unknown.join(', ')}. Supported actions: ${ACTION_HELP}.`,
    );
  }
  const primary = keys.filter((key) => PRIMARY_ACTIONS.has(key));
  if (primary.length !== 1) {
    throw new Error(`${where}: provide exactly one action key (${ACTION_HELP}).`);
  }
  const action = primary[0];
  const value = step[action];
  if (SIMPLE_ACTIONS.has(action) || action === 'evaluate') {
    if (typeof value !== 'string' || !value.trim())
      throw new Error(`${where}: ${action} must be a non-empty string.`);
    return;
  }
  if (action === 'type') {
    if (typeof value !== 'string' || !value.trim())
      throw new Error(
        `${where}: type needs a selector string, e.g. {"type":"input","text":"Ada"}.`,
      );
    if (typeof step.text !== 'string' || !step.text)
      throw new Error(`${where}: type needs a text field, e.g. {"type":"input","text":"Ada"}.`);
    return;
  }
  if (action === 'select') {
    if (typeof value !== 'string' || !value.trim())
      throw new Error(
        `${where}: select needs a selector string and a value, e.g. {"select":"#s","value":"m"}.`,
      );
    if (typeof step.value !== 'string' || !step.value)
      throw new Error(`${where}: select needs a value field, e.g. {"select":"#s","value":"m"}.`);
    return;
  }
  if (action === 'scroll') {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error(`${where}: scroll must be an object like {"x":0,"y":600}.`);
    const x = value.x ?? 0;
    const y = value.y ?? 0;
    if (![x, y].every((n) => typeof n === 'number' && Number.isFinite(n)))
      throw new Error(`${where}: scroll x and y must be numbers.`);
    if (x === 0 && y === 0) throw new Error(`${where}: scroll needs a nonzero x or y.`);
    if (value.selector !== undefined && typeof value.selector !== 'string')
      throw new Error(`${where}: scroll selector must be a string.`);
    return;
  }
  if (action === 'delay_ms') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 30000)
      throw new Error(`${where}: delay_ms must be a number between 0 and 30000.`);
  }
}

/** Validates an ordered action list and returns its JSON payload (or null). */
export function normalizeActions(input) {
  if (input === undefined || input === null) return null;
  if (!Array.isArray(input)) throw new Error('actions must be an array of action objects.');
  if (input.length > 20) throw new Error('Too many actions (max 20).');
  input.forEach(validateAction);
  const json = JSON.stringify(input);
  if (json.length > 8000) throw new Error('actions payload is too large (max 8000 characters).');
  return json;
}

function browserTimeout(config) {
  return clampInt(config?.browser?.timeoutMs, 5000, 120000, 30000);
}

function pageArgs(config, { url, waitFor, actions }) {
  const args = [];
  const timeout = browserTimeout(config);
  args.push('--timeout-ms', String(Math.max(2000, timeout - 2000)));
  const selector = String(waitFor ?? '').trim();
  if (selector) args.push('--wait-for', selector.slice(0, 200));
  const actionJson = normalizeActions(actions);
  if (actionJson) args.push('--actions', actionJson);
  if (config?.browser?.cookieJar !== false && config?.dataDir) {
    try {
      mkdirSync(config.dataDir, { recursive: true });
      args.push('--cookie-jar', path.join(config.dataDir, 'browser-cookies.json'));
    } catch {
      // Cookie persistence is best-effort.
    }
  }
  args.push(url);
  return args;
}

function runBrowser(config, argv, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted by owner.'), { name: 'AbortError' }));
      return;
    }
    const resolved = resolveBrowser(config);
    if (!resolved) {
      reject(
        new Error(
          'Blood Browser is not installed. Set browser.binary or install @context-dot-dev/blood-browser.',
        ),
      );
      return;
    }
    const timeout = browserTimeout(config);
    const child = spawn(resolved.command, [...resolved.argsPrefix, ...argv], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BLOOD_BROWSER_NO_UPDATE_NOTIFIER: '1' },
    });
    const out = [];
    let outBytes = 0;
    let stderr = '';
    let tooLarge = false;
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

    child.stdout?.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > MAX_STDOUT) {
        tooLarge = true;
        try {
          child.kill();
        } catch {
          // Ignore.
        }
        return;
      }
      out.push(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR) stderr = (stderr + chunk.toString()).slice(0, MAX_STDERR);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // Ignore.
      }
    }, timeout + 3000);
    child.once('error', (error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new Error(`Could not start Blood Browser: ${error.message ?? error}`));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (aborted) {
        reject(Object.assign(new Error('Aborted by owner.'), { name: 'AbortError' }));
        return;
      }
      if (timedOut) {
        reject(new Error('The browser timed out while loading the page.'));
        return;
      }
      if (tooLarge) {
        reject(new Error('The browser output was too large (max 24 MB).'));
        return;
      }
      const stdout = Buffer.concat(out).toString('utf8').trim();
      let parsed = null;
      if (stdout) {
        try {
          parsed = JSON.parse(stdout);
        } catch {
          // Fall through to the error handling below.
        }
      }
      if (parsed?.error) {
        const err = parsed.error;
        const detail =
          typeof err === 'string' ? err : `${err.code ?? 'error'}: ${err.message ?? 'failed'}`;
        reject(new Error(`Browser error (${detail})`));
        return;
      }
      if (code !== 0 || !parsed) {
        const detail = stderr.trim() || stdout.slice(0, 300) || `exit code ${code ?? 'unknown'}`;
        reject(new Error(`Browser failed: ${detail}`));
        return;
      }
      resolve(parsed);
    });
  });
}

function capData(data, limit) {
  const value = data ?? null;
  const serialized = JSON.stringify(value);
  if (serialized.length <= limit) return { data: value };
  return { truncated: true, data_preview: serialized.slice(0, limit) };
}

const LINKS_SCRIPT =
  "[].slice.call(document.querySelectorAll('a[href]')).slice(0,60).map(function(a){return {text:(a.innerText||a.getAttribute('aria-label')||'').trim().replace(/\\s+/g,' ').slice(0,100),url:a.href}}).filter(function(l){return /^https?:/i.test(l.url)})";

/** Opens a page (running page JavaScript) and returns Markdown, title and links. */
export async function browsePage(
  config,
  { url, actions, waitFor, maxChars } = {},
  { signal } = {},
) {
  const target = normalizeBrowserUrl(url);
  const limit = clampInt(maxChars, 400, 12000, config?.browser?.maxChars ?? 6000);
  const args = [
    'render',
    '--json',
    '--outputs',
    'markdown,data',
    '--script',
    LINKS_SCRIPT,
    ...pageArgs(config, { url: target, waitFor, actions }),
  ];
  const json = await runBrowser(config, args, { signal });
  const outputs = json.data ?? {};
  const markdown = String(outputs.markdown ?? '');
  const rawLinks = Array.isArray(outputs.data) ? outputs.data : [];
  const seen = new Set();
  const links = [];
  for (const link of rawLinks) {
    const href = String(link?.url ?? '');
    if (!/^https?:\/\//i.test(href) || seen.has(href)) continue;
    seen.add(href);
    links.push({ text: String(link?.text ?? '').slice(0, 120), url: href.slice(0, 500) });
    if (links.length >= 25) break;
  }
  return {
    url: String(json.url || target),
    title: String(json.title || ''),
    ...(json.status ? { status: json.status } : {}),
    markdown: markdown.slice(0, limit),
    truncated: markdown.length > limit,
    links,
  };
}

/** Opens a page and returns a screenshot the model can see as an image input. */
export async function browseScreenshot(
  config,
  { url, actions, waitFor, fullPage, format } = {},
  { signal } = {},
) {
  const target = normalizeBrowserUrl(url);
  const fmt = format === 'jpeg' || format === 'jpg' ? 'jpeg' : 'png';
  const args = [
    'screenshot',
    '--json',
    '--format',
    fmt,
    ...(fullPage ? ['--full-page'] : []),
    ...pageArgs(config, { url: target, waitFor, actions }),
  ];
  const json = await runBrowser(config, args, { signal });
  const base64 = String(json.base64 ?? '');
  if (!base64) throw new Error('The browser did not return a screenshot.');
  const contentType = String(
    json.content_type || (fmt === 'jpeg' ? 'image/jpeg' : 'image/png'),
  ).split(';')[0];
  const imageDataUrl = `data:${contentType};base64,${base64}`;
  if (imageDataUrl.length > MAX_DATA_URL)
    throw new Error('Screenshot is too large to send; try fullPage: false or format "jpeg".');
  const finalUrl = String(json.url || target);
  return {
    imageDataUrl,
    imageLabel: `Screenshot of the web page ${finalUrl} (just captured):`,
    url: finalUrl,
    title: String(json.title || ''),
    width: json.width,
    height: json.height,
  };
}

/** Extracts structured data from a page using a Blood Browser extraction spec. */
export async function browseExtract(
  config,
  { url, spec, actions, waitFor, maxChars } = {},
  { signal } = {},
) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec))
    throw new Error('spec must be a JSON object mapping output keys to selectors.');
  const specJson = JSON.stringify(spec);
  if (specJson.length > 8000) throw new Error('spec is too large (max 8000 characters).');
  const target = normalizeBrowserUrl(url);
  const limit = clampInt(maxChars, 400, 16000, config?.browser?.maxChars ?? 6000);
  const args = [
    'extract',
    '--json',
    '--spec',
    specJson,
    ...pageArgs(config, { url: target, waitFor, actions }),
  ];
  const json = await runBrowser(config, args, { signal });
  return {
    url: String(json.url || target),
    title: String(json.title || ''),
    ...capData(json.data, limit),
  };
}

/** Runs a JavaScript expression in the page and returns its JSON value. */
export async function browseEval(
  config,
  { url, script, actions, waitFor, maxChars } = {},
  { signal } = {},
) {
  const code = String(script ?? '').trim();
  if (!code) throw new Error('script is required.');
  if (code.length > 4000) throw new Error('script is too long (max 4000 characters).');
  const target = normalizeBrowserUrl(url);
  const limit = clampInt(maxChars, 400, 16000, config?.browser?.maxChars ?? 6000);
  const args = [
    'eval',
    '--json',
    '--script',
    code,
    ...pageArgs(config, { url: target, waitFor, actions }),
  ];
  const json = await runBrowser(config, args, { signal });
  return {
    url: String(json.url || target),
    title: String(json.title || ''),
    ...capData(json.data, limit),
  };
}
