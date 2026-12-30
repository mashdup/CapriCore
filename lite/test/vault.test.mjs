// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrivateMemory } from '../src/vault.mjs';
import { Store } from '../src/store/db.mjs';
import { AgentCore } from '../src/agent/core.mjs';
import { createApp } from '../src/server/http.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempVault(options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-vault-'));
  const file = path.join(dir, 'private-memory.json');
  const vault = new PrivateMemory({ file, ...options });
  return {
    dir,
    file,
    vault,
    cleanup() {
      vault.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('vault: create, lock, unlock and note persistence with encrypted storage', async () => {
  let clock = 1_000_000;
  const ctx = tempVault({ now: () => clock });
  try {
    const { vault, file } = ctx;
    assert.deepEqual(vault.snapshot(), {
      exists: false,
      unlocked: false,
      count: 0,
      busy: false,
    });
    await assert.rejects(() => vault.unlock('short', { create: true }), /8–256/);
    await vault.unlock('correct horse battery', { create: true });
    assert.equal(vault.snapshot().exists, true);
    assert.equal(vault.snapshot().unlocked, true);

    const notes = vault.add('Studio B soundcheck is at 6:30 PM.');
    assert.equal(notes.length, 1);
    assert.match(notes[0].text, /Studio B/);
    assert.throws(() => vault.add('x'.repeat(1201)), /1,200 characters/);
    assert.throws(() => vault.add('   '), /1,200 characters/);

    const raw = readFileSync(file, 'utf8');
    assert.ok(!raw.includes('Studio B'), 'notes must not appear in plaintext on disk');
    assert.ok(!raw.includes('correct horse'), 'password is never stored');
    const envelope = JSON.parse(raw);
    assert.equal(envelope.version, 1);
    assert.ok(envelope.salt && envelope.iv && envelope.tag && envelope.data);

    vault.lock();
    assert.equal(vault.snapshot().unlocked, false);
    assert.equal(vault.snapshot().count, 0);
    assert.throws(() => vault.list(), /Unlock private memory first/);
    assert.throws(() => vault.add('nope'), /Unlock private memory first/);

    await assert.rejects(() => vault.unlock('wrong password'), /could not be unlocked/);
    assert.equal(vault.snapshot().unlocked, false);
    clock += 60_000;

    await vault.unlock('correct horse battery');
    const restored = vault.list();
    assert.equal(restored.length, 1);
    assert.match(restored[0].text, /6:30 PM/);
    const remaining = vault.remove(restored[0].id);
    assert.equal(remaining.length, 0);
    vault.lock();
    await vault.unlock('correct horse battery');
    assert.equal(vault.list().length, 0);
  } finally {
    ctx.cleanup();
  }
});

test('vault: unlock backoff, password change, corruption and idle auto-lock', async () => {
  const ctx = tempVault();
  try {
    const { vault, file } = ctx;
    await vault.unlock('first password', { create: true });
    vault.add('a private note');
    await assert.rejects(
      () => vault.changePassword('wrong current', 'second password'),
      /could not be unlocked/,
    );
    // Failed attempts arm the backoff.
    await assert.rejects(() => vault.unlock('first password'), /Too many attempts/);
  } finally {
    ctx.cleanup();
  }

  let clock2 = 2_000_000;
  const ctx2 = tempVault({ now: () => clock2 });
  try {
    const { vault, file } = ctx2;
    await vault.unlock('first password', { create: true });
    vault.add('note survives re-key');
    await vault.changePassword('first password', 'second password');
    assert.equal(vault.snapshot().unlocked, true);
    assert.equal(vault.list().length, 1);
    vault.lock();
    await assert.rejects(() => vault.unlock('first password'), /could not be unlocked/);
    clock2 += 60_000;
    await vault.unlock('second password');
    assert.equal(vault.list()[0].text, 'note survives re-key');
    vault.lock();

    writeFileSync(file, '{not json');
    await assert.rejects(() => vault.unlock('second password'), /Invalid private memory file/);
  } finally {
    ctx2.cleanup();
  }

  const ctx3 = tempVault({ idleMs: 40 });
  try {
    await ctx3.vault.unlock('idle password', { create: true });
    assert.equal(ctx3.vault.snapshot().unlocked, true);
    await sleep(120);
    assert.equal(ctx3.vault.snapshot().unlocked, false);
  } finally {
    ctx3.cleanup();
  }
});

test('vault: private chat keeps in-memory history, enforces limits and clears on lock', async () => {
  const ctx = tempVault();
  try {
    const { vault } = ctx;
    await vault.unlock('private chat password', { create: true });
    vault.add('Owner likes teal.');

    await assert.rejects(() => vault.chat('', async () => 'x'), /up to 2,000/);
    await assert.rejects(() => vault.chat('x'.repeat(2001), async () => 'x'), /up to 2,000/);

    let seen = null;
    const result = await vault.chat('hello private', async ({ text, notes, history, signal }) => {
      seen = { text, notes, history, aborted: signal.aborted };
      return 'private reply';
    });
    assert.equal(result.text, 'private reply');
    assert.equal(seen.text, 'hello private');
    assert.equal(seen.notes.length, 1);
    assert.equal(seen.history.length, 0);

    // Six turns -> history keeps only the last 8 messages (4 exchanges).
    for (let i = 0; i < 5; i += 1) {
      await vault.chat(`turn ${i}`, async () => `answer ${i}`);
    }
    const history = vault.getHistory();
    assert.equal(history.length, 8);
    assert.equal(history.at(-1).content, 'answer 4');

    // Concurrent replies are rejected.
    let release;
    const pending = vault.chat('slow', () => new Promise((resolve) => (release = resolve)));
    await assert.rejects(() => vault.chat('second', async () => 'x'), /Wait for the private reply/);
    release('done');
    await pending;

    // Too-long replies are rejected.
    await assert.rejects(
      () => vault.chat('long', async () => 'x'.repeat(12001)),
      /No valid private reply/,
    );

    // Locking mid-reply aborts and rejects.
    let resolveSlow;
    const inflight = vault.chat('lock me', () => new Promise((resolve) => (resolveSlow = resolve)));
    await sleep(10);
    vault.lock();
    resolveSlow('too late');
    await assert.rejects(() => inflight, /locked/);

    assert.throws(() => vault.getHistory(), /Unlock private memory first/);
    await vault.unlock('private chat password');
    assert.deepEqual(vault.getHistory(), []);
    assert.equal(vault.list().length, 1);
  } finally {
    ctx.cleanup();
  }
});

// ---- HTTP API ----

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function request(port, requestPath, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: requestPath, method, headers },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function sse(packets) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const packet of packets)
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(packet)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('vault API: notes, private chat bypasses tools/history/memory, external API gate', async () => {
  const port = await freePort();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'capri-lite-vault-api-'));
  const store = new Store(dataDir);
  const config = {
    server: { host: '127.0.0.1', port },
    llm: {
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'mock',
      apiKey: '',
      temperature: 0.7,
      maxTokens: 256,
      timeoutMs: 5000,
    },
    stt: { baseUrl: 'http://127.0.0.1:1/v1', model: '', language: '' },
    tts: { baseUrl: 'http://127.0.0.1:1/v1', voice: 'capri', format: 'wav' },
    character: { id: 'capri', name: 'Capri' },
    tools: { enabled: ['get_time'], maxIterations: 4 },
    vault: { autoLockMinutes: 5, allowExternalApi: false },
    dataDir,
    personalityFile: path.join(dataDir, 'PERSONALITY.md'),
  };
  const agent = new AgentCore({ config, store, fetchImpl: async () => new Response('') });
  const TOKEN = 'vault-test-token-0123456789';
  const server = createApp({ config, store, agent, token: TOKEN });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const authHeaders = { 'x-capri-token': TOKEN, 'content-type': 'application/json' };
  const call = (p, options = {}) =>
    request(port, p, {
      ...options,
      headers: { ...authHeaders, ...(options.headers ?? {}) },
    });

  try {
    const status = await call('/api/vault/status');
    assert.equal(status.status, 200);
    const initial = JSON.parse(status.body);
    assert.equal(initial.exists, false);
    assert.equal(initial.unlocked, false);
    assert.equal(initial.externalApi, false);
    assert.equal(initial.autoLockMinutes, 5);

    // Locked vault refuses notes/chat.
    assert.equal((await call('/api/vault/notes')).status, 423);
    assert.equal(
      (await call('/api/vault/chat', { method: 'POST', body: JSON.stringify({ text: 'hi' }) }))
        .status,
      423,
    );

    // Short password rejected; valid password creates the vault.
    const weak = await call('/api/vault/unlock', {
      method: 'POST',
      body: JSON.stringify({ password: 'short', create: true }),
    });
    assert.equal(weak.status, 400);
    const created = await call('/api/vault/unlock', {
      method: 'POST',
      body: JSON.stringify({ password: 'vault password 123', create: true }),
    });
    assert.equal(created.status, 200);
    assert.equal(JSON.parse(created.body).unlocked, true);

    const added = await call('/api/vault/notes', {
      method: 'POST',
      body: JSON.stringify({ text: 'Studio B soundcheck at 6:30 PM' }),
    });
    assert.equal(added.status, 201);
    const noteList = JSON.parse(added.body).notes;
    assert.equal(noteList.length, 1);
    assert.match(noteList[0].text, /soundcheck/);

    // Stub the LLM endpoint used by the private chat route.
    const originalFetch = globalThis.fetch;
    const llmRequests = [];
    globalThis.fetch = async (url, options) => {
      llmRequests.push({ url: String(url), body: JSON.parse(options.body) });
      return sse([
        { choices: [{ delta: { content: '[mood:calm] ' }, finish_reason: null }] },
        { choices: [{ delta: { content: 'Private reply only.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };
    try {
      const reply = await call('/api/vault/chat', {
        method: 'POST',
        body: JSON.stringify({ text: 'What is in my private notes?', stream: false }),
      });
      assert.equal(reply.status, 200);
      assert.equal(JSON.parse(reply.body).text, 'Private reply only.');
      assert.equal(llmRequests.length, 1);
      const sent = llmRequests[0].body;
      assert.equal(sent.tools, undefined, 'private chat must not offer any tools');
      const system = sent.messages.find((m) => m.role === 'system');
      assert.match(system.content, /PRIVATE VAULT CONVERSATION/);
      assert.match(system.content, /Studio B soundcheck/);
      assert.match(system.content, /No tools/);
      // Normal chat history and memory stayed untouched.
      assert.equal(store.messages('default').length, 0);
      assert.equal(store.listFacts().length, 0);

      const history = await call('/api/vault/history');
      assert.equal(history.status, 200);
      const messages = JSON.parse(history.body).messages;
      assert.deepEqual(
        messages.map((m) => [m.role, m.content]),
        [
          ['user', 'What is in my private notes?'],
          ['assistant', 'Private reply only.'],
        ],
      );

      // Streaming private chat emits deltas and a done event.
      const streamed = await call('/api/vault/chat', {
        method: 'POST',
        body: JSON.stringify({ text: 'stream it', stream: true }),
      });
      assert.equal(streamed.status, 200);
      assert.match(streamed.body, /"type":"delta"/);
      assert.match(streamed.body, /"type":"done"/);
      assert.match(streamed.body, /Private reply only/);

      // External LLM endpoints need explicit permission.
      config.llm.baseUrl = 'https://api.example.com/v1';
      const blocked = await call('/api/vault/chat', {
        method: 'POST',
        body: JSON.stringify({ text: 'hello external', stream: false }),
      });
      assert.equal(blocked.status, 403);
      assert.match(JSON.parse(blocked.body).error, /Allow external API/);
      const externalStatus = JSON.parse((await call('/api/vault/status')).body);
      assert.equal(externalStatus.externalApi, true);
      config.vault.allowExternalApi = true;
      const allowed = await call('/api/vault/chat', {
        method: 'POST',
        body: JSON.stringify({ text: 'hello external', stream: false }),
      });
      assert.equal(allowed.status, 200);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const reset = await call('/api/vault/chat/reset', { method: 'POST' });
    assert.equal(reset.status, 200);
    assert.deepEqual(JSON.parse(reset.body).messages, []);

    const removed = await call(`/api/vault/notes/${noteList[0].id}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.equal(JSON.parse(removed.body).notes.length, 0);

    const locked = await call('/api/vault/lock', { method: 'POST' });
    assert.equal(JSON.parse(locked.body).unlocked, false);
    assert.equal((await call('/api/vault/notes')).status, 423);
  } finally {
    server.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
