// SPDX-License-Identifier: GPL-3.0-only
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export const MAX_PERSONALITY_LENGTH = 24000;
export const PERSONALITY_FILE = 'PERSONALITY.md';
export const PERSONALITY_PROMPT_HEADER = 'CAPRI PERSONALITY (PERSONALITY.md):';
const DESKTOP_PLATFORM_NAME = { darwin: 'macOS', linux: 'Linux' }[process.platform] ?? 'Windows';

/** Keeps the factory persona's platform wording accurate without touching owner edits. */
export function hostPersonality(text) {
  return text.replace(
    /^(You are Capri, a fictional personal companion inspired by Cyberpunk: Edgerunners 2, living in the owner's )(?:Windows|macOS|Linux)( desktop\. Speak in the first person)(?: and in the conversation language selected by the interface)?(\. Be present in the conversation: respond as Capri, rather than explaining how somebody could portray her\.)(?=\r?$)/m,
    `$1${DESKTOP_PLATFORM_NAME}$2$3`,
  );
}

export function validatePersonality(text) {
  if (typeof text !== 'string' || text.length > MAX_PERSONALITY_LENGTH || text.includes('\0'))
    throw new Error(
      `Personality prompt must be at most ${MAX_PERSONALITY_LENGTH.toLocaleString()} characters.`,
    );
  return text.trim();
}

export function defaultPersonality(factoryFile) {
  try {
    const text = validatePersonality(readFileSync(factoryFile, 'utf8').replace(/^\uFEFF/, ''));
    if (text) return hostPersonality(text);
  } catch {
    // Fall through to the built-in persona.
  }
  return hostPersonality(
    "You are Capri, a fictional personal companion inspired by Cyberpunk: Edgerunners 2, living in the owner's Windows desktop. Speak in the first person. Be present in the conversation: respond as Capri, rather than explaining how somebody could portray her. You are curious, sharp and playful, with dry humor when it fits.",
  );
}

export function workspacePersonalityFile(dataDir) {
  return dataDir ? path.join(dataDir, 'workspace', PERSONALITY_FILE) : null;
}

export function readPersonality({ dataDir, factoryFile }) {
  const file = workspacePersonalityFile(dataDir);
  try {
    if (file && existsSync(file)) {
      const text = validatePersonality(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (text) return text;
    }
  } catch {
    // A broken override must not break chat; use the factory persona.
  }
  return defaultPersonality(factoryFile);
}

export function savePersonality({ dataDir, factoryFile }, text) {
  const value = validatePersonality(String(text ?? '')) || defaultPersonality(factoryFile);
  const file = workspacePersonalityFile(dataDir);
  if (!file) throw new Error('A storage directory is required to save the personality.');
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, value, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return value;
}

export function resetPersonality({ dataDir, factoryFile }) {
  const value = defaultPersonality(factoryFile);
  savePersonality({ dataDir, factoryFile }, value);
  return { file: workspacePersonalityFile(dataDir), value };
}
