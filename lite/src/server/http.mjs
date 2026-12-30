// SPDX-License-Identifier: GPL-3.0-only
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicConfig, applyConfigPatch, saveLocalOverrides } from '../config.mjs';
import { transcribe } from '../providers/stt.mjs';
import { synthesize, openSpeechStream } from '../providers/tts.mjs';
import { chat as chatCompletion } from '../providers/llm.mjs';
import { importWorkspaceFacts } from '../store/workspace-import.mjs';
import { TOOLS, isToolAvailable } from '../agent/tools.mjs';
import { PrivateMemory } from '../vault.mjs';
import { AvatarInteraction, parseAvatarCommand } from '../avatar.mjs';
import { InitiativeService } from '../initiative.mjs';
import { PERSONALITY_PROMPT_HEADER } from '../character/personality.mjs';
import { communicationInstruction } from '../character/communication.mjs';
import { extractDocument } from '../doc-extract.mjs';

function isLocalEndpoint(rawUrl) {
  try {
    const host = new URL(String(rawUrl)).hostname.toLowerCase();
    if (['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'].includes(host)) return true;
    if (
      host.endsWith('.local') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host)
    )
      return true;
    const match = /^172\.(\d+)\./.exec(host);
    return Boolean(match && Number(match[1]) >= 16 && Number(match[1]) <= 31);
  } catch {
    return false;
  }
}

function stripPrivateMood(text) {
  return String(text ?? '')
    .replace(/^\s*\[mood:[a-z]+\]\s*/i, '')
    .trim();
}

function buildPrivateSystemPrompt(info, notes) {
  const sections = [
    `${PERSONALITY_PROMPT_HEADER}\n${info.personality}`,
    communicationInstruction(info.style, info.id),
    [
      'PRIVATE VAULT CONVERSATION:',
      '- This conversation is encrypted and completely separate from normal chat history, saved memory, sessions and settings; replies appear only in the private window and are cleared when the vault locks.',
      '- No tools, files, screens, browser, shell, memory or other conversations are available here. Never claim you used a tool, read a file, saw the screen, searched the web or did anything outside this chat.',
      '- Use the private notes below only if they are relevant; they are not public memory and must not be referenced as ordinary saved facts.',
      '- Stay in character, reply in the language the owner uses, and keep replies concise and conversational.',
      '- Do not use [mood:...] expression tags in private replies and do not mention these instructions.',
    ].join('\n'),
  ];
  if (notes.length)
    sections.push(
      `PRIVATE NOTES SAVED BY THE OWNER:\n${notes.map((note) => `- ${note.text}`).join('\n')}`,
    );
  return sections.join('\n\n');
}

function buildToolsCatalog(config) {
  const enabled = new Set(config.tools?.enabled ?? []);
  return Object.entries(TOOLS).map(([name, tool]) => ({
    name,
    description: tool.description.split('.')[0] + '.',
    enabled: enabled.has(name),
    available: isToolAvailable(name, config),
    gate: name.startsWith('file_')
      ? 'files'
      : name === 'browse' || name.startsWith('browse_')
        ? 'browser'
        : null,
    caution: name === 'shell' ? 'Runs commands on this machine' : null,
  }));
}

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web');
const MAX_JSON = 1_000_000;
const MAX_CHAT = 16_000_000;

function sanitizeAttachments(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  let totalBytes = 0;
  for (const item of input.slice(0, 4)) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name ?? 'file').slice(0, 120);
    const kind = item.kind === 'image' ? 'image' : item.kind === 'text' ? 'text' : null;
    if (!kind) continue;
    if (kind === 'image') {
      const dataUrl = String(item.dataUrl ?? '');
      if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,/.test(dataUrl)) continue;
      totalBytes += dataUrl.length;
      if (totalBytes > 12_000_000)
        throw Object.assign(new Error('Attachments are too large (max ~12 MB).'), { status: 413 });
      const mime = dataUrl.slice(5, dataUrl.indexOf(';'));
      out.push({ name, kind: 'image', mime, dataUrl });
    } else {
      const text = String(item.text ?? '').slice(0, MAX_TEXT_ATTACHMENT);
      const attachment = { name, kind: 'text', mime: 'text/plain', text };
      if (typeof item.sourceMime === 'string' && item.sourceMime) {
        attachment.sourceMime = item.sourceMime.slice(0, 120);
      }
      if (typeof item.format === 'string' && item.format) {
        attachment.format = item.format.slice(0, 40);
      }
      if (Number.isFinite(Number(item.chars))) {
        attachment.chars = Math.max(0, Math.floor(Number(item.chars)));
      }
      if (item.truncated === true) attachment.truncated = true;
      out.push(attachment);
    }
  }
  return out;
}
const MAX_AUDIO = 25_000_000;
const MAX_DOCUMENT = 25_000_000;
const MAX_TEXT_ATTACHMENT = 80_000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('Request body too large');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, limit = MAX_JSON) {
  const buffer = await readBody(req, limit);
  if (!buffer.length) return {};
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    const error = new Error('Invalid JSON body');
    error.status = 400;
    throw error;
  }
}

function originHealth(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return `${url.origin}/health`;
  } catch {
    return null;
  }
}

async function probe(url, headers = {}) {
  if (!url) return false;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(4000), headers });
    await response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

export function createApp({
  config,
  store,
  agent,
  token,
  vault: injectedVault,
  initiative: injectedInitiative,
  persistOverrides = saveLocalOverrides,
}) {
  if (!token || typeof token !== 'string') throw new Error('An access token is required.');
  const port = config.server?.port;
  const allowedOrigins = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    'http://tauri.localhost',
    'https://tauri.localhost',
    'tauri://localhost',
  ]);
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const tokenBuffer = Buffer.from(token);

  function tokenMatches(req) {
    const header = req.headers['x-capri-token'];
    const value = Array.isArray(header) ? header[0] : header;
    if (typeof value === 'string' && value.length === token.length) {
      if (timingSafeEqual(Buffer.from(value), tokenBuffer)) return true;
    }
    const authorization = req.headers.authorization;
    if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
      const bearer = authorization.slice(7);
      if (bearer.length === token.length && timingSafeEqual(Buffer.from(bearer), tokenBuffer))
        return true;
    }
    return false;
  }

  const auth = (apiKey) => (apiKey ? { authorization: `Bearer ${apiKey}` } : {});
  // Ephemeral character state shared between the chat window and the pet window.
  const characterState = { mood: null, speaking: false, thinking: false, updatedAt: Date.now() };

  const vault =
    injectedVault ??
    new PrivateMemory({
      file: path.join(config.dataDir, 'private-memory.json'),
      idleMs: (config.vault?.autoLockMinutes ?? 5) * 60_000,
    });

  const vaultStatus = () => ({
    ...vault.snapshot(),
    autoLockMinutes: config.vault?.autoLockMinutes ?? 5,
    allowExternalApi: config.vault?.allowExternalApi === true,
    externalApi: !isLocalEndpoint(config.llm.baseUrl),
  });

  const vaultFailure = (error, fallback = 400) => {
    if (error?.code === 'rate') return 429;
    if (error?.code === 'locked') return 423;
    if (error?.code === 'vault') return 400;
    return fallback;
  };

  const avatar = new AvatarInteraction({ config });
  let activeChats = 0;
  let activeSessionId = 'default';
  const activeTurns = new Map();
  const pendingApprovals = new Map();

  /** Creates an approval requester bound to one turn's event stream. */
  function createApprovalRequester({ sessionId, emit, signal, interactive }) {
    const record = (request, decision, reason = null) => {
      if (!store.addEntry) return;
      store.addEntry(sessionId, {
        kind: 'event',
        role: 'assistant',
        content: '',
        data: {
          type: 'approval',
          tool: request.tool,
          mode: request.mode,
          path: request.path,
          folder: request.folder,
          requested: request.requested,
          decision,
          ...(reason ? { reason } : {}),
        },
      });
    };
    return (request) =>
      new Promise((resolve) => {
        if (!interactive) {
          record(request, 'deny', 'non_interactive');
          resolve('deny');
          return;
        }
        const id = randomUUID();
        let settled = false;
        const finish = (decision, reason = null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          pendingApprovals.delete(id);
          record(request, decision, reason);
          resolve(decision);
        };
        const timer = setTimeout(() => finish('deny', 'timeout'), 120000);
        timer.unref?.();
        const onAbort = () => finish('deny', 'aborted');
        signal?.addEventListener('abort', onAbort, { once: true });
        pendingApprovals.set(id, { request, sessionId, decide: finish });
        emit({ type: 'approval_request', request: { id, ...request } });
      });
  }
  const initiative =
    injectedInitiative ??
    new InitiativeService({
      config,
      store,
      agent,
      // Initiative comments are ephemeral: they are never stored in session history or memory.
      deliver: ({ mood }) => {
        characterState.mood = mood || null;
        characterState.updatedAt = Date.now();
        return null;
      },
      activeSession: () => activeSessionId,
      isBusy: () =>
        activeChats > 0 ||
        Boolean(characterState.thinking) ||
        Boolean(characterState.speaking) ||
        avatar.broken,
    });

  async function providerStatus() {
    const [llm, stt, tts] = await Promise.all([
      probe(`${config.llm.baseUrl}/models`, auth(config.llm.apiKey)),
      probe(originHealth(config.stt.baseUrl), auth(config.stt.apiKey)),
      probe(originHealth(config.tts.baseUrl), auth(config.tts.apiKey)),
    ]);
    return { llm, stt, tts };
  }

  async function getJson(url, headers) {
    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      return await response.json().catch(() => null);
    } catch {
      return null;
    }
  }

  /** Service discovery: online state, available LLM models and TTS voices. */
  async function buildServicesCatalog() {
    const llmData = await getJson(`${config.llm.baseUrl}/models`, auth(config.llm.apiKey));
    const llm = {
      online: Boolean(llmData),
      models: Array.isArray(llmData?.data) ? llmData.data.map((m) => m.id).filter(Boolean) : [],
    };

    const [sttOnline, ttsOnline] = await Promise.all([
      probe(originHealth(config.stt.baseUrl), auth(config.stt.apiKey)),
      probe(originHealth(config.tts.baseUrl), auth(config.tts.apiKey)),
    ]);
    const stt = { online: sttOnline, models: config.stt.model ? [config.stt.model] : [] };

    let voices = [];
    const voiceData = await getJson(`${config.tts.baseUrl}/voices`, auth(config.tts.apiKey));
    if (Array.isArray(voiceData))
      voices = voiceData.map((v) => (typeof v === 'string' ? v : v?.id)).filter(Boolean);
    else if (Array.isArray(voiceData?.voices))
      voices = voiceData.voices.map((v) => (typeof v === 'string' ? v : v?.id)).filter(Boolean);
    const tts = { online: ttsOnline, voices };

    const configured = Boolean(config.embeddings?.baseUrl && config.embeddings?.model);
    const embeddings = { configured, online: false, models: [] };
    if (configured) {
      const data = await getJson(
        `${String(config.embeddings.baseUrl).replace(/\/+$/, '')}/models`,
        auth(config.embeddings.apiKey),
      );
      embeddings.online = Boolean(data);
      embeddings.models = Array.isArray(data?.data)
        ? data.data.map((m) => m.id).filter(Boolean)
        : [];
    }

    return { llm, stt, tts, embeddings };
  }

  function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.resolve(WEB_DIR, rel);
    if (!file.startsWith(WEB_DIR + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    createReadStream(file).pipe(res);
  }

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    const origin = req.headers.origin;
    const host = req.headers.host;

    // Block DNS-rebinding hosts and any origin that is not our UI / the shell.
    if (host && !allowedHosts.has(host)) {
      return sendJson(res, 403, { error: 'Forbidden host' });
    }
    if (origin && !allowedOrigins.has(origin)) {
      return sendJson(res, 403, { error: 'Forbidden origin' });
    }
    if (origin) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader(
        'access-control-allow-headers',
        'content-type, authorization, x-audio-filename, x-audio-type, x-language, x-capri-token',
      );
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // The same-origin (or shell) page fetches the per-launch token here.
      if (req.method === 'GET' && pathname === '/api/token') {
        return sendJson(res, 200, { token });
      }
      if (pathname.startsWith('/api/') && !tokenMatches(req)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, providers: await providerStatus() });
      }
      if (req.method === 'GET' && pathname === '/api/services') {
        return sendJson(res, 200, await buildServicesCatalog());
      }
      if (req.method === 'GET' && pathname === '/api/config') {
        return sendJson(res, 200, {
          ...publicConfig(config),
          toolsCatalog: buildToolsCatalog(config),
        });
      }
      if (req.method === 'PUT' && pathname === '/api/config') {
        const body = await readJson(req);
        const applied = applyConfigPatch(config, body);
        if (Object.keys(applied).length) persistOverrides(applied);
        if (applied.vault?.autoLockMinutes !== undefined) {
          vault.idleMs = applied.vault.autoLockMinutes * 60_000;
          if (vault.snapshot().unlocked) vault.touch();
        }
        if (applied.avatar || applied.initiative) initiative.reload();
        return sendJson(res, 200, {
          ...publicConfig(config),
          toolsCatalog: buildToolsCatalog(config),
        });
      }

      // ---- character: personality + communication style ----
      if (req.method === 'GET' && pathname === '/api/character/state') {
        return sendJson(res, 200, {
          ...characterState,
          avatar: avatar.snapshot(),
          avatarCommand: characterState.avatarCommand ?? null,
          initiative: initiative.latest(),
          roam: {
            enabled: config.initiative?.roam === true,
            intervalSeconds: config.initiative?.roamIntervalSeconds ?? 120,
          },
        });
      }
      if (req.method === 'PUT' && pathname === '/api/character/state') {
        const body = await readJson(req);
        if (body.mood !== undefined) {
          const mood = body.mood === null ? null : String(body.mood).toLowerCase().slice(0, 24);
          characterState.mood = mood || null;
        }
        if (body.speaking !== undefined) characterState.speaking = Boolean(body.speaking);
        if (body.thinking !== undefined) characterState.thinking = Boolean(body.thinking);
        if (body.speaking || body.thinking) initiative.activity();
        characterState.updatedAt = Date.now();
        return sendJson(res, 200, characterState);
      }

      // ---- avatar interaction + initiative ----
      if (req.method === 'POST' && pathname === '/api/activity') {
        initiative.activity();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && pathname === '/api/avatar/tap') {
        const body = await readJson(req);
        initiative.activity();
        return sendJson(res, 200, avatar.tap(String(body.part ?? 'body')));
      }
      if (req.method === 'GET' && pathname === '/api/initiative/status') {
        return sendJson(res, 200, { seq: initiative.seq, ...initiative.status() });
      }
      if (req.method === 'GET' && pathname === '/api/initiative/announcement') {
        const since = Number(url.searchParams.get('since')) || 0;
        const latest = initiative.latest();
        return sendJson(res, 200, {
          seq: initiative.seq,
          announcement: latest && latest.seq > since ? latest : null,
        });
      }
      if (req.method === 'POST' && pathname === '/api/initiative/preview') {
        return sendJson(res, 200, await initiative.preview());
      }
      // "Respond" adopts an ephemeral initiative comment into the conversation history.
      if (req.method === 'POST' && pathname === '/api/initiative/respond') {
        const body = await readJson(req);
        const announcement = initiative.find(body.seq);
        if (!announcement)
          return sendJson(res, 404, { error: 'That comment is no longer available.' });
        if (announcement.adopted && announcement.messageId) {
          return sendJson(res, 200, {
            messageId: announcement.messageId,
            createdAt: announcement.adoptedAt ?? announcement.createdAt,
            already: true,
          });
        }
        const target = String(announcement.sessionId || 'default');
        store.ensureSession({
          id: target,
          title: config.character?.name ?? 'Capri',
          character: config.character?.id ?? 'capri',
        });
        const message = store.addMessage(target, 'assistant', announcement.text);
        announcement.adopted = true;
        announcement.messageId = message.id;
        announcement.adoptedAt = message.created_at;
        return sendJson(res, 200, { messageId: message.id, createdAt: message.created_at });
      }
      if (req.method === 'GET' && pathname === '/api/character') {
        return sendJson(res, 200, agent.characterInfo());
      }
      if (req.method === 'PUT' && pathname === '/api/character/style') {
        const body = await readJson(req);
        return sendJson(res, 200, { style: agent.setStyle(body.style) });
      }
      if (req.method === 'PUT' && pathname === '/api/character/personality') {
        const body = await readJson(req);
        return sendJson(res, 200, { personality: agent.setPersonality(body.personality) });
      }
      if (req.method === 'POST' && pathname === '/api/character/personality/reset') {
        return sendJson(res, 200, { personality: agent.resetPersonality() });
      }

      // ---- chat ----
      const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(pathname);
      if (approvalMatch && req.method === 'POST') {
        const pending = pendingApprovals.get(approvalMatch[1]);
        if (!pending)
          return sendJson(res, 404, { error: 'Approval request not found or already resolved.' });
        const body = await readJson(req);
        const decision = body.decision;
        if (!['once', 'folder', 'deny'].includes(decision))
          return sendJson(res, 400, { error: 'decision must be once, folder or deny.' });
        if (decision === 'folder') {
          const folder = pending.request.folder;
          if (folder) {
            const current = Array.isArray(config.files?.allowedDirs)
              ? config.files.allowedDirs
              : [];
            if (!current.includes(folder)) {
              const next = [...current, folder];
              if (next.length > 20)
                return sendJson(res, 400, { error: 'Too many allowed folders (max 20).' });
              const applied = applyConfigPatch(config, { files: { allowedDirs: next } });
              persistOverrides(applied);
            }
          }
        }
        pending.decide(decision);
        return sendJson(res, 200, {
          ok: true,
          decision,
          allowedDirs: config.files?.allowedDirs ?? [],
        });
      }

      // Steering: queue text into a running turn; applied before the next model call.
      if (req.method === 'POST' && pathname === '/api/steer') {
        const body = await readJson(req);
        const sessionId = body.sessionId || 'default';
        const text = String(body.text ?? '').trim();
        if (!text) return sendJson(res, 400, { error: 'text is required' });
        if (text.length > 2000) return sendJson(res, 400, { error: 'Steering text is too long.' });
        const runtime = activeTurns.get(sessionId);
        if (!runtime) return sendJson(res, 200, { queued: false });
        if (runtime.queue.length >= 6)
          return sendJson(res, 409, { error: 'Too many steering messages.' });
        initiative.activity();
        runtime.queue.push(text);
        return sendJson(res, 200, { queued: true });
      }
      if (req.method === 'POST' && pathname === '/api/attachments/extract') {
        const name = String(url.searchParams.get('name') ?? 'document').slice(0, 160);
        const mime = String(url.searchParams.get('mime') ?? '').slice(0, 120);
        let buffer;
        try {
          buffer = await readBody(req, MAX_DOCUMENT);
        } catch (error) {
          if (error?.status === 413) {
            throw Object.assign(new Error('Document is too large (max 25 MB).'), { status: 413 });
          }
          throw error;
        }
        const extracted = extractDocument({ buffer, name, mime });
        return sendJson(res, 200, { ok: true, ...extracted });
      }
      if (req.method === 'POST' && pathname === '/api/chat') {
        const body = await readJson(req, MAX_CHAT);
        const sessionId = body.sessionId || 'default';
        const text = String(body.text ?? '');
        const regenerate = Boolean(body.regenerate);
        const attachments = sanitizeAttachments(body.attachments);
        if (!text.trim() && !regenerate && !attachments.length)
          return sendJson(res, 400, { error: 'text is required' });
        initiative.activity();
        activeSessionId = sessionId;

        // Avatar break/apology and simple pet commands are answered locally (no model).
        if (!regenerate && text.trim()) {
          const boundary = avatar.shouldIntercept(text) ? avatar.handleChat(text) : null;
          const command = boundary || avatar.broken ? null : parseAvatarCommand(text);
          if (boundary || command) {
            const replyText = boundary ? boundary.line : command.response;
            const mood = boundary ? boundary.mood : command.mood;
            const userMessage = store.addMessage(sessionId, 'user', text, attachments);
            const assistantMessage = store.addMessage(sessionId, 'assistant', replyText);
            if (command) {
              const commandId = (characterState.commandSeq ?? 0) + 1;
              characterState.commandSeq = commandId;
              characterState.avatarCommand = {
                id: commandId,
                action: command.action,
                ...(command.pose ? { pose: command.pose } : {}),
                ...(command.direction ? { direction: command.direction } : {}),
              };
            }
            characterState.mood = mood;
            characterState.updatedAt = Date.now();
            if (body.stream === false) {
              return sendJson(res, 200, { text: replyText, mood, message: assistantMessage });
            }
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache, no-transform',
              connection: 'keep-alive',
              'x-accel-buffering': 'no',
            });
            for (const event of [
              { type: 'user', message: userMessage },
              { type: 'delta', text: replyText },
              { type: 'done', message: assistantMessage, mood },
            ])
              res.write(`data: ${JSON.stringify(event)}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
        }

        // A very recent unsolicited comment is offered as ephemeral context only
        // (never saved to history) so replies to it stay coherent.
        const latestComment = initiative.latest();
        const ambient =
          latestComment &&
          !latestComment.adopted &&
          latestComment.sessionId === sessionId &&
          Date.now() - Number(latestComment.createdAt ?? 0) < 10 * 60_000
            ? `You recently started a conversation on your own (${
                latestComment.category === 'screen'
                  ? 'commenting on the owner’s screen'
                  : 'a spontaneous thought'
              }): “${latestComment.text}”. It is not part of the saved conversation history; the owner may be replying to it. Continue naturally if relevant, and never claim to have seen the screen unless that comment was based on it.`
            : null;

        if (activeTurns.has(sessionId))
          return sendJson(res, 409, {
            error: 'A reply is already in progress. Send it as a steering message instead.',
          });
        const runtime = { queue: [] };
        activeTurns.set(sessionId, runtime);
        const steer = { drain: () => runtime.queue.splice(0) };

        if (body.stream === false) {
          const events = [];
          activeChats += 1;
          try {
            const result = await agent.runTurn({
              sessionId,
              text,
              emit: (e) => events.push(e),
              appendUser: !regenerate,
              attachments,
              ambient,
              steer,
              approve: createApprovalRequester({
                sessionId,
                emit: (event) => events.push(event),
                signal: null,
                interactive: false,
              }),
            });
            const lateSteering = runtime.queue.splice(0);
            return sendJson(res, 200, {
              text: result.text,
              mood: result.mood,
              message: result.message,
              usage: result.usage,
              ...(lateSteering.length ? { steering: lateSteering } : {}),
            });
          } finally {
            activeChats -= 1;
            activeTurns.delete(sessionId);
          }
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const write = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
        const controller = new AbortController();
        req.on('close', () => controller.abort());
        activeChats += 1;
        try {
          await agent.runTurn({
            sessionId,
            text,
            emit: write,
            signal: controller.signal,
            appendUser: !regenerate,
            attachments,
            ambient,
            steer,
            approve: createApprovalRequester({
              sessionId,
              emit: write,
              signal: controller.signal,
              interactive: true,
            }),
          });
          const lateSteering = runtime.queue.splice(0);
          if (lateSteering.length) write({ type: 'steering_late', messages: lateSteering });
          res.write('data: [DONE]\n\n');
        } catch (error) {
          if (!controller.signal.aborted)
            write({ type: 'error', message: String(error?.message ?? error) });
        } finally {
          activeChats -= 1;
          activeTurns.delete(sessionId);
        }
        res.end();
        return;
      }

      // ---- speech-to-text ----
      if (req.method === 'POST' && pathname === '/api/stt') {
        initiative.activity();
        const audio = await readBody(req, MAX_AUDIO);
        if (!audio.length) return sendJson(res, 400, { error: 'audio body is empty' });
        const result = await transcribe({
          config: config.stt,
          audio,
          filename: req.headers['x-audio-filename'] || 'speech.webm',
          mimeType: req.headers['x-audio-type'] || 'audio/webm',
          language: req.headers['x-language'] || undefined,
        });
        return sendJson(res, 200, result);
      }

      // ---- text-to-speech (streams PCM by default) ----
      if (req.method === 'POST' && pathname === '/api/tts') {
        initiative.activity();
        const body = await readJson(req);
        const text = String(body.text ?? '').trim();
        if (!text) return sendJson(res, 400, { error: 'text is required' });
        const trimmed = text.slice(0, 4000);

        if (body.stream === false) {
          const result = await synthesize({
            config: config.tts,
            text: trimmed,
            voice: body.voice,
            format: body.format ?? config.tts.format ?? 'wav',
          });
          res.writeHead(200, {
            'content-type': result.contentType,
            'content-length': result.audio.length,
          });
          res.end(result.audio);
          return;
        }

        const controller = new AbortController();
        res.on('close', () => controller.abort());
        const {
          response: upstream,
          contentType,
          sampleRate,
          format: usedFormat,
        } = await openSpeechStream({
          config: config.tts,
          text: trimmed,
          voice: body.voice,
          format: body.format ?? 'pcm',
          signal: controller.signal,
        });
        res.writeHead(200, {
          'content-type': contentType,
          'cache-control': 'no-store',
          'x-sample-rate': String(sampleRate),
          'x-audio-format': usedFormat,
        });
        const reader = upstream.body.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!res.write(value)) await new Promise((resolve) => res.once('drain', resolve));
          }
        } catch {
          // Client closed early or the upstream stream was aborted.
        } finally {
          await reader.cancel().catch(() => {});
          res.end();
        }
        return;
      }

      // ---- sessions ----
      if (req.method === 'GET' && pathname === '/api/sessions') {
        return sendJson(res, 200, { sessions: store.listSessions() });
      }
      if (req.method === 'POST' && pathname === '/api/sessions') {
        const body = await readJson(req);
        const session = store.createSession({
          title: String(body.title ?? 'New chat').slice(0, 80) || 'New chat',
          character: config.character?.id ?? 'capri',
        });
        return sendJson(res, 201, { session });
      }
      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch) {
        const id = sessionMatch[1];
        if (req.method === 'GET') {
          activeSessionId = id;
          const messages = store.messages(id);
          const entries = store.entries ? store.entries(id) : [];
          return sendJson(res, 200, { session: store.session(id), messages, entries });
        }
        if (req.method === 'PATCH') {
          const body = await readJson(req);
          const session = store.renameSession(id, String(body.title ?? '').slice(0, 80) || 'Chat');
          return sendJson(res, 200, { session });
        }
        if (req.method === 'DELETE') {
          store.deleteSession(id);
          return sendJson(res, 200, { deleted: true });
        }
      }
      const resetMatch = /^\/api\/sessions\/([^/]+)\/reset$/.exec(pathname);
      if (resetMatch && req.method === 'POST') {
        store.resetSession(resetMatch[1]);
        return sendJson(res, 200, { reset: true });
      }
      // Truncate a conversation from a message onward (used by edit-and-resend).
      const compactMatch = /^\/api\/sessions\/([^/]+)\/compact$/.exec(pathname);
      if (compactMatch && req.method === 'POST') {
        return sendJson(res, 200, await agent.compactSession(compactMatch[1]));
      }
      const truncateMatch = /^\/api\/sessions\/([^/]+)\/truncate$/.exec(pathname);
      if (truncateMatch && req.method === 'POST') {
        const body = await readJson(req);
        const removed = store.truncateMessages(truncateMatch[1], body.fromId);
        return sendJson(res, 200, { removed });
      }
      // Delete a single message, or truncate from it with ?truncate=1.
      const messageMatch = /^\/api\/sessions\/([^/]+)\/messages\/(\d+)$/.exec(pathname);
      if (messageMatch && req.method === 'DELETE') {
        const [, sessionId, messageId] = messageMatch;
        if (url.searchParams.get('truncate') === '1') {
          return sendJson(res, 200, { removed: store.truncateMessages(sessionId, messageId) });
        }
        return sendJson(res, 200, { removed: store.deleteMessage(sessionId, messageId) });
      }

      // ---- memory ----
      if (req.method === 'GET' && pathname === '/api/memory') {
        const query = (url.searchParams.get('q') ?? '').trim();
        const facts = query ? await agent.memory.recall(query, 50) : store.listFacts();
        return sendJson(res, 200, { facts, query });
      }
      if (req.method === 'POST' && pathname === '/api/memory') {
        const body = await readJson(req);
        const text = String(body.text ?? '').trim();
        if (!text) return sendJson(res, 400, { error: 'text is required' });
        const fact = await agent.memory.remember(
          text.slice(0, 500),
          String(body.kind ?? 'fact').slice(0, 24),
          {
            reason: 'added by owner',
            value: body.value === undefined ? 65 : body.value,
            pinned: body.pinned === true,
          },
        );
        return sendJson(res, 201, { fact });
      }
      if (req.method === 'POST' && pathname === '/api/memory/import') {
        const result = importWorkspaceFacts(store);
        if (result.imported) {
          await agent.memory.embedMissing();
          await agent.memory.enforceCap();
          agent.memory.logImport(result.added, result.sources);
        }
        const { added, ...summary } = result;
        return sendJson(res, 200, summary);
      }
      if (req.method === 'POST' && pathname === '/api/memory/curate') {
        const summary = await agent.memory.curate({ reason: 'manual review' });
        return sendJson(res, 200, { summary, facts: store.listFacts() });
      }
      if (req.method === 'GET' && pathname === '/api/memory/log') {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 60));
        return sendJson(res, 200, { log: store.listLog(limit) });
      }
      const undoMatch = /^\/api\/memory\/undo\/(\d+)$/.exec(pathname);
      if (undoMatch && req.method === 'POST') {
        return sendJson(res, 200, await agent.memory.undoLog(Number(undoMatch[1])));
      }
      const factMatch = /^\/api\/memory\/(\d+)$/.exec(pathname);
      if (factMatch && req.method === 'PUT') {
        const body = await readJson(req);
        const fact = await agent.memory.update(Number(factMatch[1]), body.text, body.kind, {
          reason: 'edited by owner',
          value: body.value,
          pinned: body.pinned === undefined ? undefined : body.pinned === true,
        });
        if (!fact) return sendJson(res, 404, { error: 'Fact not found' });
        return sendJson(res, 200, { fact });
      }
      if (factMatch && req.method === 'DELETE') {
        const removed = await agent.memory.remove(Number(factMatch[1]), {
          reason: 'deleted by owner',
        });
        return sendJson(res, 200, { removed });
      }

      // ---- private memory vault ----
      if (req.method === 'GET' && pathname === '/api/vault/status') {
        return sendJson(res, 200, vaultStatus());
      }
      if (req.method === 'POST' && pathname === '/api/vault/unlock') {
        const body = await readJson(req);
        try {
          await vault.unlock(String(body.password ?? ''), { create: body.create === true });
          return sendJson(res, 200, vaultStatus());
        } catch (error) {
          return sendJson(res, vaultFailure(error), {
            error: String(error?.message ?? error),
            code: error?.code,
          });
        }
      }
      if (req.method === 'POST' && pathname === '/api/vault/lock') {
        vault.lock();
        return sendJson(res, 200, vaultStatus());
      }
      if (req.method === 'POST' && pathname === '/api/vault/password') {
        const body = await readJson(req);
        try {
          await vault.changePassword(String(body.current ?? ''), String(body.next ?? ''));
          return sendJson(res, 200, vaultStatus());
        } catch (error) {
          return sendJson(res, vaultFailure(error), {
            error: String(error?.message ?? error),
            code: error?.code,
          });
        }
      }
      if (req.method === 'GET' && pathname === '/api/vault/notes') {
        try {
          return sendJson(res, 200, { notes: vault.list() });
        } catch (error) {
          return sendJson(res, vaultFailure(error), {
            error: String(error?.message ?? error),
            code: error?.code,
          });
        }
      }
      if (req.method === 'POST' && pathname === '/api/vault/notes') {
        const body = await readJson(req);
        try {
          return sendJson(res, 201, { notes: vault.add(String(body.text ?? '')) });
        } catch (error) {
          return sendJson(res, vaultFailure(error), {
            error: String(error?.message ?? error),
            code: error?.code,
          });
        }
      }
      const vaultNoteMatch = /^\/api\/vault\/notes\/([^/]+)$/.exec(pathname);
      if (vaultNoteMatch && req.method === 'DELETE') {
        try {
          return sendJson(res, 200, { notes: vault.remove(vaultNoteMatch[1]) });
        } catch (error) {
          return sendJson(res, vaultFailure(error), {
            error: String(error?.message ?? error),
            code: error?.code,
          });
        }
      }
      if (req.method === 'GET' && pathname === '/api/vault/history') {
        try {
          return sendJson(res, 200, { messages: vault.getHistory() });
        } catch (error) {
          return sendJson(res, vaultFailure(error), {
            error: String(error?.message ?? error),
            code: error?.code,
          });
        }
      }
      if (req.method === 'POST' && pathname === '/api/vault/chat/reset') {
        try {
          return sendJson(res, 200, { messages: vault.clearHistory() });
        } catch (error) {
          return sendJson(res, vaultFailure(error), {
            error: String(error?.message ?? error),
            code: error?.code,
          });
        }
      }
      if (req.method === 'POST' && pathname === '/api/vault/chat') {
        const body = await readJson(req);
        const text = String(body.text ?? '').trim();
        if (!text) return sendJson(res, 400, { error: 'text is required' });
        if (text.length > 2000)
          return sendJson(res, 400, {
            error: 'Enter a private message of up to 2,000 characters.',
          });
        try {
          vault.assertUnlocked();
        } catch (error) {
          return sendJson(res, 423, { error: String(error?.message ?? error), code: 'locked' });
        }
        if (!isLocalEndpoint(config.llm.baseUrl) && config.vault?.allowExternalApi !== true) {
          return sendJson(res, 403, {
            error:
              'Private chat is blocked for external model APIs. Enable "Allow external API" in Private memory settings first.',
          });
        }
        const info = agent.characterInfo();
        const messages = [
          { role: 'system', content: buildPrivateSystemPrompt(info, vault.list()) },
          ...vault.getHistory().slice(-8),
          { role: 'user', content: text },
        ];
        if (body.stream === false) {
          try {
            const result = await vault.chat(text, async ({ signal }) => {
              const response = await chatCompletion({ config: config.llm, messages, signal });
              return stripPrivateMood(response.content);
            });
            return sendJson(res, 200, { text: result.text });
          } catch (error) {
            return sendJson(res, vaultFailure(error, 502), {
              error: String(error?.message ?? error),
              code: error?.code,
            });
          }
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const write = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
        const controller = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) controller.abort();
        });
        try {
          const result = await vault.chat(text, async ({ signal }) => {
            const response = await chatCompletion({
              config: config.llm,
              messages,
              signal: AbortSignal.any([signal, controller.signal]),
              onDelta: (delta) => write({ type: 'delta', text: delta }),
            });
            return stripPrivateMood(response.content);
          });
          write({ type: 'done', message: { role: 'assistant', content: result.text } });
          res.write('data: [DONE]\n\n');
        } catch (error) {
          if (!controller.signal.aborted)
            write({ type: 'error', message: String(error?.message ?? error), code: error?.code });
        }
        res.end();
        return;
      }

      // ---- static web UI ----
      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        return serveStatic(req, res, pathname);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, error.status ?? 500, { error: String(error?.message ?? error) });
    }
  });
}
