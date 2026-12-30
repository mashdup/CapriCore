// SPDX-License-Identifier: GPL-3.0-only
// Password-protected encrypted vault for private notes and private conversation.
// Notes are encrypted at rest; private chat history is memory-only and cleared on lock.
import { scrypt, randomBytes, createCipheriv, createDecipheriv, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const derive = promisify(scrypt);
const AAD = Buffer.from('Capri Lite private memory v1');
const MAX_FILE = 512 * 1024;
const MAX_NOTES = 200;
const MAX_NOTE_CHARS = 1200;
const MAX_MESSAGE_CHARS = 2000;
const MAX_REPLY_CHARS = 12000;
const MAX_HISTORY = 8;
const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

const vaultError = (message, code = 'vault') => Object.assign(new Error(message), { code });
const passwordValid = (value) =>
  typeof value === 'string' && value.length >= 8 && value.length <= 256;

function safeFile(file) {
  if (!existsSync(file)) return;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_FILE)
    throw vaultError('Private memory file is unsafe or too large.');
}

function readEnvelope(file) {
  safeFile(file);
  let value;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw vaultError('Invalid private memory file.');
  }
  if (
    value?.version !== 1 ||
    !['salt', 'iv', 'tag', 'data'].every(
      (key) => typeof value[key] === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(value[key]),
    )
  )
    throw vaultError('Invalid private memory file.');
  const result = Object.fromEntries(
    ['salt', 'iv', 'tag', 'data'].map((key) => [key, Buffer.from(value[key], 'base64')]),
  );
  if (
    result.salt.length !== 16 ||
    result.iv.length !== 12 ||
    result.tag.length !== 16 ||
    !result.data.length ||
    result.data.length > MAX_FILE / 2
  )
    throw vaultError('Invalid private memory file.');
  return result;
}

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export class PrivateMemory {
  constructor({ file, idleMs = 5 * 60_000, now = Date.now }) {
    this.file = file;
    this.idleMs = idleMs;
    this.now = now;
    this.generation = 0;
    this.failures = 0;
    this.nextTry = 0;
    this.notes = [];
    this.history = [];
    this.controller = null;
  }

  snapshot() {
    return {
      exists: existsSync(this.file),
      unlocked: Boolean(this.key),
      count: this.key ? this.notes.length : 0,
      busy: Boolean(this.pending),
    };
  }

  touch() {
    clearTimeout(this.timer);
    if (!this.key) return;
    this.timer = setTimeout(() => this.lock(), this.idleMs);
    this.timer.unref?.();
  }

  lock() {
    this.generation += 1;
    this.controller?.abort();
    this.controller = null;
    clearTimeout(this.timer);
    this.key?.fill(0);
    this.key = null;
    this.salt = null;
    this.notes = [];
    this.history = [];
  }

  async exclusive(work) {
    if (this.pending) throw vaultError('Wait for the current private-memory operation.');
    this.pending = true;
    try {
      return await work();
    } finally {
      this.pending = false;
    }
  }

  async unlock(password, { create = false } = {}) {
    if (!passwordValid(password)) throw vaultError('Use a password of 8–256 characters.');
    if (this.now() < this.nextTry)
      throw vaultError('Too many attempts. Wait before trying again.', 'rate');
    return this.exclusive(async () => {
      if (this.key) throw vaultError('Lock private memory first.');
      if (create && existsSync(this.file))
        throw vaultError('Private memory already exists. Unlock it instead.');
      if (!create && !existsSync(this.file)) throw vaultError('Private memory is not set up yet.');
      const generation = this.generation;
      const sealed = create ? { salt: randomBytes(16) } : readEnvelope(this.file);
      let key = null;
      let data;
      try {
        key = await derive(password, sealed.salt, 32, SCRYPT);
        if (create) {
          data = { notes: [] };
        } else {
          const decipher = createDecipheriv('aes-256-gcm', key, sealed.iv);
          decipher.setAAD(AAD);
          decipher.setAuthTag(sealed.tag);
          const plaintext = Buffer.concat([decipher.update(sealed.data), decipher.final()]);
          try {
            data = JSON.parse(plaintext.toString('utf8'));
          } finally {
            plaintext.fill(0);
          }
        }
        if (generation !== this.generation)
          throw vaultError('Private memory was locked.', 'locked');
        if (
          !Array.isArray(data.notes) ||
          data.notes.length > MAX_NOTES ||
          data.notes.some(
            (note) =>
              !note ||
              typeof note.id !== 'string' ||
              typeof note.text !== 'string' ||
              note.text.length > MAX_NOTE_CHARS,
          )
        )
          throw vaultError('Invalid private memory content.');
        this.key = key;
        key = null;
        this.salt = sealed.salt;
        this.notes = data.notes;
        this.history = [];
        if (create) this.persist();
        this.failures = 0;
        this.nextTry = 0;
        this.touch();
        return this.snapshot();
      } catch (error) {
        key?.fill(0);
        if (error?.code === 'locked') throw error;
        if (this.key && generation === this.generation) this.lock();
        this.failures += 1;
        this.nextTry = this.now() + Math.min(30000, 1000 * 2 ** Math.min(this.failures - 1, 5));
        throw vaultError('Private memory could not be unlocked. Check the password and file.');
      }
    });
  }

  assertUnlocked() {
    if (!this.key) throw vaultError('Unlock private memory first.', 'locked');
    this.touch();
  }

  persist() {
    this.assertUnlocked();
    safeFile(this.file);
    safeFile(`${this.file}.bak`);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(AAD);
    const plain = Buffer.from(JSON.stringify({ notes: this.notes }));
    if (plain.length > MAX_FILE / 2) {
      plain.fill(0);
      throw vaultError('Private memory is full. Remove a note first.');
    }
    let encrypted;
    try {
      encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    } finally {
      plain.fill(0);
    }
    const sealed = {
      version: 1,
      salt: this.salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: encrypted.toString('base64'),
    };
    if (existsSync(this.file)) writeJsonAtomic(`${this.file}.bak`, sealed);
    writeJsonAtomic(this.file, sealed);
  }

  list() {
    this.assertUnlocked();
    return structuredClone(this.notes);
  }

  add(text) {
    this.assertUnlocked();
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean || clean.length > MAX_NOTE_CHARS || this.notes.length >= MAX_NOTES)
      throw vaultError('Enter a private note of up to 1,200 characters (maximum 200 notes).');
    const note = { id: randomUUID(), text: clean };
    this.notes.push(note);
    try {
      this.persist();
    } catch (error) {
      this.notes.pop();
      throw error;
    }
    return this.list();
  }

  remove(id) {
    this.assertUnlocked();
    const previous = this.notes;
    this.notes = this.notes.filter((note) => note.id !== id);
    try {
      this.persist();
    } catch (error) {
      this.notes = previous;
      throw error;
    }
    return this.list();
  }

  async changePassword(oldPassword, newPassword) {
    if (!passwordValid(newPassword)) throw vaultError('Use a password of 8–256 characters.');
    // Re-authenticate from disk instead of trusting an unlocked UI as authorization.
    this.lock();
    await this.unlock(oldPassword);
    return this.exclusive(async () => {
      const generation = this.generation;
      const salt = randomBytes(16);
      const key = await derive(newPassword, salt, 32, SCRYPT);
      if (generation !== this.generation) {
        key.fill(0);
        throw vaultError('Private memory was locked.', 'locked');
      }
      const previousKey = this.key;
      const previousSalt = this.salt;
      this.key = key;
      this.salt = salt;
      try {
        this.persist();
        previousKey.fill(0);
        return this.snapshot();
      } catch (error) {
        key.fill(0);
        this.key = previousKey;
        this.salt = previousSalt;
        throw error;
      }
    });
  }

  getHistory() {
    this.assertUnlocked();
    return structuredClone(this.history);
  }

  clearHistory() {
    this.assertUnlocked();
    this.history = [];
    return [];
  }

  /** Runs a private chat turn. `respond` receives notes/history/signal and returns the reply. */
  async chat(text, respond) {
    this.assertUnlocked();
    if (this.controller) throw vaultError('Wait for the private reply.');
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean || clean.length > MAX_MESSAGE_CHARS)
      throw vaultError('Enter a private message of up to 2,000 characters.');
    const generation = this.generation;
    const controller = (this.controller = new AbortController());
    const timer = setTimeout(() => controller.abort(), 90000);
    timer.unref?.();
    try {
      const answer = await respond({
        text: clean,
        notes: this.list(),
        history: this.getHistory(),
        signal: controller.signal,
      });
      if (generation !== this.generation || controller.signal.aborted)
        throw vaultError('Private memory was locked.', 'locked');
      const reply = typeof answer === 'string' ? answer.trim() : '';
      if (!reply || reply.length > MAX_REPLY_CHARS)
        throw vaultError('No valid private reply was returned.');
      this.history = [
        ...this.history,
        { role: 'user', content: clean },
        { role: 'assistant', content: reply },
      ].slice(-MAX_HISTORY);
      this.touch();
      return { text: reply };
    } catch (error) {
      if (this.generation !== generation || this.controller !== controller)
        throw vaultError('Private memory was locked.', 'locked');
      if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR')
        throw vaultError('The private reply did not finish. Nothing was saved.');
      throw error;
    } finally {
      clearTimeout(timer);
      if (this.controller === controller) this.controller = null;
    }
  }

  close() {
    this.lock();
  }
}
