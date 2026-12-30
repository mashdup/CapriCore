// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.mjs';
import { AgentCore } from '../src/agent/core.mjs';
import { createApp } from '../src/server/http.mjs';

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

test('agentic API: sessions expose entries, steer and compact endpoints work', async () => {
  const port = await freePort();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'capri-lite-agentic-api-'));
  const store = new Store(dataDir);
  store.ensureSession({ id: 'default', title: 'Capri', character: 'capri' });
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
    tools: { enabled: [], maxIterations: 2 },
    memory: { autoExtract: false },
    sessions: { autoTitle: false },
    avatar: { interaction: true, tapGapSeconds: 10 },
    initiative: { enabled: false },
    dataDir,
    personalityFile: path.join(dataDir, 'PERSONALITY.md'),
  };
  const encoder = new TextEncoder();
  const sseBody = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
            ),
          );
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  const agent = new AgentCore({
    config,
    store,
    personality: 'You are Capri.',
    fetchImpl: async () => sseBody(),
  });
  const TOKEN = 'agentic-test-token-0123456789';
  const server = createApp({ config, store, agent, token: TOKEN });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const headers = { 'x-capri-token': TOKEN, 'content-type': 'application/json' };
  const call = (p, options = {}) =>
    request(port, p, { ...options, headers: { ...headers, ...(options.headers ?? {}) } });

  try {
    const chat = await call('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'default', text: 'hello there', stream: false }),
    });
    assert.equal(chat.status, 200);
    assert.equal(JSON.parse(chat.body).text, 'ok');

    const session = JSON.parse((await call('/api/sessions/default')).body);
    assert.equal(session.messages.length, 2);
    assert.ok(Array.isArray(session.entries));
    assert.equal(session.entries.length, 2);
    assert.equal(session.entries[0].kind, 'message');
    assert.equal(session.entries[0].role, 'user');
    assert.equal(session.entries[1].kind, 'message');
    assert.equal(session.entries[1].role, 'assistant');

    // No active turn: steering reports queued:false and empty text is rejected.
    const steer = await call('/api/steer', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'default', text: 'never mind' }),
    });
    assert.equal(steer.status, 200);
    assert.equal(JSON.parse(steer.body).queued, false);
    const emptySteer = await call('/api/steer', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'default', text: '   ' }),
    });
    assert.equal(emptySteer.status, 400);

    // Manual compaction endpoint responds.
    const compact = await call('/api/sessions/default/compact', { method: 'POST' });
    assert.equal(compact.status, 200);
    assert.ok(typeof JSON.parse(compact.body).historyCount === 'number');

    // Reset clears entries too.
    await call('/api/sessions/default/reset', { method: 'POST' });
    const cleared = JSON.parse((await call('/api/sessions/default')).body);
    assert.equal(cleared.entries.length, 0);
    assert.equal(cleared.messages.length, 0);
  } finally {
    server.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
