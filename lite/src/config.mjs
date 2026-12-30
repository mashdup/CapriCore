// SPDX-License-Identifier: GPL-3.0-only
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const trimSlash = (value) => String(value ?? '').replace(/\/+$/, '');

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

function defaultBlockedDirs() {
  const home = os.homedir();
  const dirs = [path.join(home, '.ssh'), path.join(home, '.gnupg'), path.join(home, '.aws')];
  if (process.platform === 'win32') {
    const windir = process.env.WINDIR || path.join(process.env.SystemRoot || 'C:\\', 'Windows');
    dirs.push(path.join(windir, 'System32'));
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'Microsoft', 'Credentials'));
  }
  return dirs;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function env(value) {
  const text = process.env[value];
  return typeof text === 'string' && text.trim() ? text.trim() : undefined;
}

/**
 * Loads defaults, an optional local override file and environment overrides.
 * Local overrides live in config/capri.lite.local.json (never committed).
 */
export function loadConfig({ configPath } = {}) {
  const file =
    configPath ?? env('CAPRI_LITE_CONFIG') ?? path.join(LITE_ROOT, 'config/capri.lite.json');
  const defaults = readJson(path.join(LITE_ROOT, 'config/capri.lite.json'));
  const base = readJson(file);
  const localFile = path.join(LITE_ROOT, 'config/capri.lite.local.json');
  const local = existsSync(localFile) ? readJson(localFile) : {};

  const merged = deepMerge(deepMerge(defaults, base), local);

  // Environment overrides (highest priority).
  const llm = merged.llm ?? (merged.llm = {});
  const stt = merged.stt ?? (merged.stt = {});
  const tts = merged.tts ?? (merged.tts = {});
  const server = merged.server ?? (merged.server = {});

  if (env('CAPRI_LITE_LLM_URL')) llm.baseUrl = env('CAPRI_LITE_LLM_URL');
  if (env('CAPRI_LITE_LLM_MODEL')) llm.model = env('CAPRI_LITE_LLM_MODEL');
  if (env('CAPRI_LITE_LLM_KEY')) llm.apiKey = env('CAPRI_LITE_LLM_KEY');
  if (env('CAPRI_LITE_STT_URL')) stt.baseUrl = env('CAPRI_LITE_STT_URL');
  if (env('CAPRI_LITE_STT_KEY')) stt.apiKey = env('CAPRI_LITE_STT_KEY');
  if (env('CAPRI_LITE_TTS_URL')) tts.baseUrl = env('CAPRI_LITE_TTS_URL');
  if (env('CAPRI_LITE_TTS_KEY')) tts.apiKey = env('CAPRI_LITE_TTS_KEY');
  if (env('CAPRI_LITE_TTS_VOICE')) tts.voice = env('CAPRI_LITE_TTS_VOICE');
  if (env('CAPRI_LITE_PORT')) server.port = Number(env('CAPRI_LITE_PORT'));
  if (env('CAPRI_LITE_HOST')) server.host = env('CAPRI_LITE_HOST');
  const embeddings = merged.embeddings ?? (merged.embeddings = {});
  if (env('CAPRI_LITE_EMBED_URL')) embeddings.baseUrl = env('CAPRI_LITE_EMBED_URL');
  if (env('CAPRI_LITE_EMBED_KEY')) embeddings.apiKey = env('CAPRI_LITE_EMBED_KEY');
  if (env('CAPRI_LITE_EMBED_MODEL')) embeddings.model = env('CAPRI_LITE_EMBED_MODEL');
  if (env('CAPRI_LITE_SHELL') === '1') {
    const tools = merged.tools ?? (merged.tools = {});
    if (!Array.isArray(tools.enabled)) tools.enabled = [];
    if (!tools.enabled.includes('shell')) tools.enabled.push('shell');
  }

  // Generic OpenAI credentials as a fallback ("just add API credentials").
  if (!llm.apiKey && env('OPENAI_API_KEY')) llm.apiKey = env('OPENAI_API_KEY');
  if (!llm.baseUrl && env('OPENAI_BASE_URL')) llm.baseUrl = env('OPENAI_BASE_URL');

  llm.baseUrl = trimSlash(llm.baseUrl);
  stt.baseUrl = trimSlash(stt.baseUrl);
  tts.baseUrl = trimSlash(tts.baseUrl);
  if (embeddings.baseUrl) embeddings.baseUrl = trimSlash(embeddings.baseUrl);

  // Normalise structured settings so tools can rely on their shapes.
  const filesInput = merged.files ?? {};
  const hadBlockedDirs = filesInput.blockedDirs !== undefined;
  merged.files = { allowedDirs: [], ...filesInput };
  if (!Array.isArray(merged.files.allowedDirs))
    merged.files.allowedDirs = String(merged.files.allowedDirs ?? '')
      .split(/[\n,]/)
      .map((dir) => dir.trim())
      .filter(Boolean);
  if (!hadBlockedDirs) merged.files.blockedDirs = defaultBlockedDirs();
  else if (!Array.isArray(merged.files.blockedDirs))
    merged.files.blockedDirs = String(merged.files.blockedDirs ?? '')
      .split(/[\n,]/)
      .map((dir) => dir.trim())
      .filter(Boolean);
  merged.shell = { cwd: '', allowedCommands: [], timeoutMs: 15000, ...(merged.shell ?? {}) };
  merged.browser = {
    binary: '',
    timeoutMs: 30000,
    maxChars: 6000,
    cookieJar: true,
    ...(merged.browser ?? {}),
  };
  merged.vault = { autoLockMinutes: 5, allowExternalApi: false, ...(merged.vault ?? {}) };
  merged.vault.autoLockMinutes = clampInt(merged.vault.autoLockMinutes, 1, 60, 5);
  merged.vault.allowExternalApi = merged.vault.allowExternalApi === true;
  merged.avatar = { interaction: true, tapGapSeconds: 10, ...(merged.avatar ?? {}) };
  merged.avatar.interaction = merged.avatar.interaction !== false;
  merged.avatar.tapGapSeconds = clampInt(merged.avatar.tapGapSeconds, 1, 15, 10);
  merged.initiative = {
    enabled: false,
    hourlyLimit: 10,
    minIdleSeconds: 60,
    spontaneous: true,
    screenComments: true,
    quietHoursEnabled: true,
    quietStart: 23,
    quietEnd: 9,
    roam: false,
    roamIntervalSeconds: 120,
    ...(merged.initiative ?? {}),
  };
  merged.initiative.enabled = merged.initiative.enabled === true;
  merged.initiative.spontaneous = merged.initiative.spontaneous !== false;
  merged.initiative.screenComments = merged.initiative.screenComments !== false;
  merged.initiative.quietHoursEnabled = merged.initiative.quietHoursEnabled !== false;
  merged.initiative.roam = merged.initiative.roam === true;
  merged.initiative.hourlyLimit = clampInt(merged.initiative.hourlyLimit, 1, 120, 10);
  merged.initiative.minIdleSeconds = clampInt(merged.initiative.minIdleSeconds, 15, 1800, 60);
  merged.initiative.quietStart = clampInt(merged.initiative.quietStart, 0, 23, 23);
  merged.initiative.quietEnd = clampInt(merged.initiative.quietEnd, 0, 23, 9);
  merged.initiative.roamIntervalSeconds = clampInt(
    merged.initiative.roamIntervalSeconds,
    30,
    1800,
    120,
  );
  if (!Array.isArray(merged.shell.allowedCommands))
    merged.shell.allowedCommands = String(merged.shell.allowedCommands ?? '')
      .split(/[\n,]/)
      .map((cmd) => cmd.trim())
      .filter(Boolean);
  merged.memory = {
    autoExtract: true,
    semanticRecall: true,
    autoCurate: true,
    maxEntries: 50,
    curateIntervalDays: 7,
    ...(merged.memory ?? {}),
  };
  merged.sessions = { autoTitle: true, ...(merged.sessions ?? {}) };
  merged.sessions.autoTitle = merged.sessions.autoTitle !== false;
  merged.context = {
    maxHistoryMessages: 24,
    maxContextChars: 24000,
    keepRecentMessages: 8,
    summarize: true,
    ...(merged.context ?? {}),
  };

  if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535)
    throw new Error('server.port must be a valid TCP port.');

  const dataDir = path.resolve(LITE_ROOT, merged.storage?.dir ?? 'data');
  const personalityFile = path.resolve(
    LITE_ROOT,
    merged.personalityFile ?? '../config/workspace/PERSONALITY.md',
  );

  return {
    ...merged,
    configPath: file,
    dataDir,
    personalityFile,
  };
}

/** Config safe to send to the browser: never includes credentials. */
export function publicConfig(config) {
  return {
    server: { host: config.server.host, port: config.server.port },
    llm: {
      baseUrl: config.llm.baseUrl,
      model: config.llm.model,
      hasApiKey: Boolean(config.llm.apiKey),
    },
    stt: {
      baseUrl: config.stt.baseUrl,
      model: config.stt.model,
      language: config.stt.language,
      hasApiKey: Boolean(config.stt.apiKey),
    },
    tts: {
      baseUrl: config.tts.baseUrl,
      voice: config.tts.voice,
      format: config.tts.format,
      hasApiKey: Boolean(config.tts.apiKey),
    },
    character: config.character,
    tools: {
      ...config.tools,
      shellAvailable: config.shell?.enabled === true,
      fileAccessConfigured: (config.files?.allowedDirs ?? []).length > 0,
    },
    files: {
      allowedDirs: config.files?.allowedDirs ?? [],
      blockedDirs: config.files?.blockedDirs ?? [],
    },
    shell: { cwd: config.shell?.cwd ?? '' },
    browser: {
      timeoutMs: config.browser?.timeoutMs ?? 30000,
      maxChars: config.browser?.maxChars ?? 6000,
      cookieJar: config.browser?.cookieJar !== false,
    },
    vault: {
      autoLockMinutes: config.vault?.autoLockMinutes ?? 5,
      allowExternalApi: config.vault?.allowExternalApi === true,
    },
    avatar: {
      interaction: config.avatar?.interaction !== false,
      tapGapSeconds: config.avatar?.tapGapSeconds ?? 10,
    },
    initiative: {
      enabled: config.initiative?.enabled === true,
      hourlyLimit: config.initiative?.hourlyLimit ?? 10,
      minIdleSeconds: config.initiative?.minIdleSeconds ?? 60,
      spontaneous: config.initiative?.spontaneous !== false,
      screenComments: config.initiative?.screenComments !== false,
      quietHoursEnabled: config.initiative?.quietHoursEnabled !== false,
      quietStart: config.initiative?.quietStart ?? 23,
      quietEnd: config.initiative?.quietEnd ?? 9,
      roam: config.initiative?.roam === true,
      roamIntervalSeconds: config.initiative?.roamIntervalSeconds ?? 120,
    },
    memory: {
      autoExtract: config.memory?.autoExtract !== false,
      autoCurate: config.memory?.autoCurate !== false,
      maxEntries: config.memory?.maxEntries ?? 50,
    },
    sessions: { autoTitle: config.sessions?.autoTitle !== false },
    embeddings: {
      baseUrl: config.embeddings?.baseUrl ?? '',
      model: config.embeddings?.model ?? '',
      hasApiKey: Boolean(config.embeddings?.apiKey),
      configured: Boolean(config.embeddings?.baseUrl && config.embeddings?.model),
    },
    context: config.context,
  };
}

function isPlain(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

export function deepMerge(a, b) {
  if (!isPlain(a) || !isPlain(b)) return b === undefined ? a : b;
  const out = { ...a };
  for (const [key, value] of Object.entries(b)) {
    out[key] = isPlain(value) && isPlain(a[key]) ? deepMerge(a[key], value) : value;
  }
  return out;
}

export const LOCAL_CONFIG_FILE = path.join(LITE_ROOT, 'config/capri.lite.local.json');

/** Merge a patch into the local override file (never committed). */
export function saveLocalOverrides(patch, { file = LOCAL_CONFIG_FILE } = {}) {
  const current = existsSync(file) ? readJson(file) : {};
  const merged = deepMerge(current, patch);
  writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return merged;
}

const invalid = (message) => Object.assign(new Error(message), { status: 400 });

function validUrl(value, label) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw invalid(`${label} must be a valid URL.`);
  }
  if (!['http:', 'https:'].includes(url.protocol))
    throw invalid(`${label} must use http or https.`);
  return trimSlash(String(value));
}

/**
 * Validates a partial settings patch and applies it to the live config object.
 * Returns only the accepted keys so the caller can persist them.
 */
export function applyConfigPatch(config, patch) {
  const applied = {};
  const set = (section, key, value) => {
    applied[section] ??= {};
    applied[section][key] = value;
    config[section][key] = value;
  };

  const validKey = (value, label) => {
    const key = String(value ?? '').trim();
    if (key.length > 500) throw invalid(`${label} API key is too long.`);
    return key;
  };
  if (patch?.llm) {
    if (patch.llm.baseUrl !== undefined)
      set('llm', 'baseUrl', validUrl(patch.llm.baseUrl, 'LLM endpoint'));
    if (patch.llm.model !== undefined) {
      const model = String(patch.llm.model).trim();
      if (!model || model.length > 200) throw invalid('LLM model must be 1–200 characters.');
      set('llm', 'model', model);
    }
    if (patch.llm.apiKey !== undefined) set('llm', 'apiKey', validKey(patch.llm.apiKey, 'LLM'));
  }
  if (patch?.stt) {
    if (patch.stt.baseUrl !== undefined)
      set('stt', 'baseUrl', validUrl(patch.stt.baseUrl, 'STT endpoint'));
    if (patch.stt.model !== undefined)
      set('stt', 'model', String(patch.stt.model).trim().slice(0, 200));
    if (patch.stt.language !== undefined)
      set('stt', 'language', String(patch.stt.language).trim().slice(0, 20));
    if (patch.stt.apiKey !== undefined) set('stt', 'apiKey', validKey(patch.stt.apiKey, 'STT'));
  }
  if (patch?.tts) {
    if (patch.tts.baseUrl !== undefined)
      set('tts', 'baseUrl', validUrl(patch.tts.baseUrl, 'TTS endpoint'));
    if (patch.tts.voice !== undefined) {
      const voice = String(patch.tts.voice).trim();
      if (!voice || voice.length > 200) throw invalid('TTS voice must be 1–200 characters.');
      set('tts', 'voice', voice);
    }
    if (patch.tts.format !== undefined) {
      const format = String(patch.tts.format).trim().toLowerCase();
      if (!['wav', 'pcm', 'mp3', 'opus'].includes(format)) throw invalid('Unsupported TTS format.');
      set('tts', 'format', format);
    }
    if (patch.tts.apiKey !== undefined) set('tts', 'apiKey', validKey(patch.tts.apiKey, 'TTS'));
  }
  if (patch?.embeddings) {
    if (patch.embeddings.baseUrl !== undefined) {
      const raw = String(patch.embeddings.baseUrl ?? '').trim();
      set('embeddings', 'baseUrl', raw ? validUrl(raw, 'Embeddings endpoint') : '');
    }
    if (patch.embeddings.model !== undefined) {
      const model = String(patch.embeddings.model ?? '').trim();
      if (model.length > 200) throw invalid('Embeddings model is too long.');
      set('embeddings', 'model', model);
    }
    if (patch.embeddings.apiKey !== undefined)
      set('embeddings', 'apiKey', validKey(patch.embeddings.apiKey, 'Embeddings'));
  }
  if (patch?.files) {
    const parseDirs = (value) =>
      (Array.isArray(value) ? value : String(value ?? '').split(/[\n,]/))
        .map((dir) => String(dir ?? '').trim())
        .filter(Boolean);
    if (patch.files.allowedDirs !== undefined) {
      const dirs = parseDirs(patch.files.allowedDirs);
      if (dirs.length > 20) throw invalid('Too many allowed folders (max 20).');
      if (dirs.some((dir) => dir.length > 500)) throw invalid('Folder path is too long.');
      config.files = { ...(config.files ?? {}), allowedDirs: dirs };
      applied.files = { ...(applied.files ?? {}), allowedDirs: dirs };
    }
    if (patch.files.blockedDirs !== undefined) {
      const dirs = parseDirs(patch.files.blockedDirs);
      if (dirs.length > 50) throw invalid('Too many blocked folders (max 50).');
      if (dirs.some((dir) => dir.length > 500)) throw invalid('Folder path is too long.');
      config.files = { ...(config.files ?? {}), blockedDirs: dirs };
      applied.files = { ...(applied.files ?? {}), blockedDirs: dirs };
    }
  }
  if (patch?.shell) {
    if (patch.shell.cwd !== undefined) {
      const cwd = String(patch.shell.cwd ?? '')
        .trim()
        .slice(0, 500);
      config.shell = { ...(config.shell ?? {}), cwd };
      applied.shell = { ...(applied.shell ?? {}), cwd };
    }
    if (patch.shell.allowedCommands !== undefined) {
      const raw = Array.isArray(patch.shell.allowedCommands)
        ? patch.shell.allowedCommands
        : String(patch.shell.allowedCommands ?? '').split(/[\n,]/);
      const commands = raw
        .map((cmd) => String(cmd ?? '').trim())
        .filter(Boolean)
        .slice(0, 50);
      config.shell = { ...(config.shell ?? {}), allowedCommands: commands };
      applied.shell = { ...(applied.shell ?? {}), allowedCommands: commands };
    }
  }
  if (patch?.browser) {
    if (patch.browser.timeoutMs !== undefined) {
      const ms = Number(patch.browser.timeoutMs);
      if (!Number.isFinite(ms) || ms < 5000 || ms > 120000)
        throw invalid('Browser timeout must be 5000–120000 ms.');
      set('browser', 'timeoutMs', Math.round(ms));
    }
    if (patch.browser.maxChars !== undefined) {
      const chars = Number(patch.browser.maxChars);
      if (!Number.isFinite(chars) || chars < 400 || chars > 16000)
        throw invalid('Browser page character limit must be 400–16000.');
      set('browser', 'maxChars', Math.round(chars));
    }
    if (patch.browser.cookieJar !== undefined)
      set('browser', 'cookieJar', patch.browser.cookieJar !== false);
  }
  if (patch?.vault) {
    if (patch.vault.autoLockMinutes !== undefined) {
      const minutes = Number(patch.vault.autoLockMinutes);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 60)
        throw invalid('Vault auto-lock must be 1–60 minutes.');
      set('vault', 'autoLockMinutes', Math.round(minutes));
    }
    if (patch.vault.allowExternalApi !== undefined)
      set('vault', 'allowExternalApi', patch.vault.allowExternalApi === true);
  }
  if (patch?.avatar) {
    if (patch.avatar.interaction !== undefined)
      set('avatar', 'interaction', patch.avatar.interaction !== false);
    if (patch.avatar.tapGapSeconds !== undefined) {
      const seconds = Number(patch.avatar.tapGapSeconds);
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > 15)
        throw invalid('Avatar tap gap must be 1–15 seconds.');
      set('avatar', 'tapGapSeconds', Math.round(seconds));
    }
  }
  if (patch?.initiative) {
    for (const flag of ['enabled', 'spontaneous', 'screenComments', 'quietHoursEnabled', 'roam']) {
      if (patch.initiative[flag] !== undefined)
        set('initiative', flag, patch.initiative[flag] === true);
    }
    const ranges = {
      hourlyLimit: [1, 120, 'Initiative hourly limit must be 1–120.'],
      minIdleSeconds: [15, 1800, 'Initiative idle time must be 15–1800 seconds.'],
      quietStart: [0, 23, 'Quiet start hour must be 0–23.'],
      quietEnd: [0, 23, 'Quiet end hour must be 0–23.'],
      roamIntervalSeconds: [30, 1800, 'Roam interval must be 30–1800 seconds.'],
    };
    for (const [key, [min, max, message]] of Object.entries(ranges)) {
      if (patch.initiative[key] === undefined) continue;
      const value = Number(patch.initiative[key]);
      if (!Number.isFinite(value) || value < min || value > max) throw invalid(message);
      set('initiative', key, Math.round(value));
    }
  }
  if (patch?.tools) {
    if (patch.tools.enabled !== undefined) {
      const list = Array.isArray(patch.tools.enabled) ? patch.tools.enabled : [];
      const enabled = [
        ...new Set(
          list
            .map((name) => String(name ?? '').trim())
            .filter((name) => /^[a-z][a-z0-9_]{0,39}$/.test(name)),
        ),
      ].slice(0, 40);
      config.tools = { ...(config.tools ?? {}), enabled };
      applied.tools = { enabled };
    }
  }
  if (patch?.sessions) {
    if (patch.sessions.autoTitle !== undefined) {
      const autoTitle = patch.sessions.autoTitle === true;
      config.sessions = { ...(config.sessions ?? {}), autoTitle };
      applied.sessions = { ...(applied.sessions ?? {}), autoTitle };
    }
  }
  if (patch?.memory) {
    if (patch.memory.autoExtract !== undefined) {
      const autoExtract = patch.memory.autoExtract === true;
      config.memory = { ...(config.memory ?? {}), autoExtract };
      applied.memory = { ...(applied.memory ?? {}), autoExtract };
    }
    if (patch.memory.semanticRecall !== undefined) {
      const semanticRecall = patch.memory.semanticRecall === true;
      config.memory = { ...(config.memory ?? {}), semanticRecall };
      applied.memory = { ...(applied.memory ?? {}), semanticRecall };
    }
    if (patch.memory.autoCurate !== undefined) {
      const autoCurate = patch.memory.autoCurate === true;
      config.memory = { ...(config.memory ?? {}), autoCurate };
      applied.memory = { ...(applied.memory ?? {}), autoCurate };
    }
    if (patch.memory.maxEntries !== undefined) {
      const maxEntries = Number(patch.memory.maxEntries);
      if (!Number.isInteger(maxEntries) || maxEntries < 5 || maxEntries > 200)
        throw invalid('memory.maxEntries must be an integer between 5 and 200.');
      config.memory = { ...(config.memory ?? {}), maxEntries };
      applied.memory = { ...(applied.memory ?? {}), maxEntries };
    }
  }
  return applied;
}
