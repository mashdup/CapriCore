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

const TOKEN = 'test-token-abcdef0123456789';

test('loopback server requires a token and rejects foreign origins/hosts', async () => {
  const port = await freePort();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'capri-lite-sec-'));
  const store = new Store(dataDir);
  const config = {
    server: { host: '127.0.0.1', port },
    llm: { baseUrl: 'http://127.0.0.1:1/v1', model: 'mock', apiKey: '' },
    stt: { baseUrl: 'http://127.0.0.1:1/v1', model: '', language: '' },
    tts: { baseUrl: 'http://127.0.0.1:1/v1', voice: 'capri', format: 'wav' },
    character: { id: 'capri', name: 'Capri' },
    tools: { enabled: [] },
    dataDir,
    personalityFile: path.join(dataDir, 'PERSONALITY.md'),
  };
  const agent = new AgentCore({ config, store, fetchImpl: async () => new Response('') });
  const server = createApp({ config, store, agent, token: TOKEN });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

  try {
    // Static UI loads without a token.
    const page = await request(port, '/');
    assert.equal(page.status, 200);

    // Same-origin / shell page can obtain the token.
    const tokenRes = await request(port, '/api/token');
    assert.equal(tokenRes.status, 200);
    assert.equal(JSON.parse(tokenRes.body).token, TOKEN);

    // API calls without the token are rejected.
    const noToken = await request(port, '/api/sessions');
    assert.equal(noToken.status, 401);

    // With the token they succeed.
    const withToken = await request(port, '/api/sessions', {
      headers: { 'x-capri-token': TOKEN },
    });
    assert.equal(withToken.status, 200);

    // Bearer form also works.
    const bearer = await request(port, '/api/sessions', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(bearer.status, 200);

    // Foreign origin is rejected outright (even for /api/token).
    const evilOrigin = await request(port, '/api/token', {
      headers: { origin: 'http://evil.example' },
    });
    assert.equal(evilOrigin.status, 403);
    const evilApi = await request(port, '/api/sessions', {
      headers: { origin: 'http://evil.example', 'x-capri-token': TOKEN },
    });
    assert.equal(evilApi.status, 403);

    // DNS-rebinding host is rejected.
    const evilHost = await request(port, '/api/token', {
      headers: { host: `evil.example:${port}` },
    });
    assert.equal(evilHost.status, 403);

    // Tauri shell origin is allowed and CORS echoes it.
    const tauri = await request(port, '/api/sessions', {
      headers: { origin: 'http://tauri.localhost', 'x-capri-token': TOKEN },
    });
    assert.equal(tauri.status, 200);
    assert.equal(tauri.headers['access-control-allow-origin'], 'http://tauri.localhost');

    // Preflight from a foreign origin is rejected; from the shell it succeeds.
    const preflightEvil = await request(port, '/api/chat', {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.example' },
    });
    assert.equal(preflightEvil.status, 403);
    const preflightTauri = await request(port, '/api/chat', {
      method: 'OPTIONS',
      headers: { origin: 'http://tauri.localhost' },
    });
    assert.equal(preflightTauri.status, 204);
    assert.equal(preflightTauri.headers['access-control-allow-origin'], 'http://tauri.localhost');

    // Config exposes a tools catalog for the settings toggles.
    const configRes = await request(port, '/api/config', { headers: { 'x-capri-token': TOKEN } });
    const configJson = JSON.parse(configRes.body);
    assert.ok(Array.isArray(configJson.toolsCatalog));
    assert.ok(configJson.toolsCatalog.some((tool) => tool.name === 'calculator'));

    // Service discovery endpoint reports the four services (offline in this fixture).
    const servicesRes = await request(port, '/api/services', {
      headers: { 'x-capri-token': TOKEN },
    });
    assert.equal(servicesRes.status, 200);
    const servicesJson = JSON.parse(servicesRes.body);
    for (const key of ['llm', 'stt', 'tts', 'embeddings'])
      assert.ok(key in servicesJson, `missing ${key}`);
    assert.ok(Array.isArray(servicesJson.llm.models));

    // Character state shared between the chat and pet windows.
    const stateHeaders = { 'x-capri-token': TOKEN };
    const state0 = await request(port, '/api/character/state', { headers: stateHeaders });
    assert.equal(JSON.parse(state0.body).mood, null);
    const putState = await request(port, '/api/character/state', {
      method: 'PUT',
      headers: { ...stateHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mood: 'happy', speaking: true }),
    });
    assert.equal(JSON.parse(putState.body).mood, 'happy');
    const state1 = await request(port, '/api/character/state', { headers: stateHeaders });
    assert.equal(JSON.parse(state1.body).speaking, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
