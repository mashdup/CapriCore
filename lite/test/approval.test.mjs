// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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

function sseResponse(packets) {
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

/** Opens an SSE chat and lets onEvent react (returns events). */
function streamChat(port, token, sessionId, text, onEvent) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ sessionId, text, stream: true });
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/chat',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-capri-token': token,
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let buffer = '';
        const events = [];
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            for (const line of block.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (!data || data === '[DONE]') continue;
              try {
                const event = JSON.parse(data);
                events.push(event);
                onEvent?.(event);
              } catch {
                // Ignore malformed frames.
              }
            }
          }
        });
        res.on('end', () => resolve(events));
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

test('SSE approval flow: allow once, allow folder persists, deny, unknown id', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'capri-lite-approval-api-'));
  const dataDir = path.join(root, 'data');
  const allowed = path.join(root, 'allowed');
  const outside = path.join(root, 'outside');
  mkdirSync(allowed);
  mkdirSync(outside);
  const secretFile = path.join(outside, 'secret.txt');
  writeFileSync(secretFile, 'the secret content');
  const store = new Store(dataDir);
  const port = await freePort();
  const config = {
    server: { host: '127.0.0.1', port },
    llm: { baseUrl: 'http://mock.local/v1', model: 'mock', maxTokens: 256, timeoutMs: 5000 },
    character: { id: 'capri', name: 'Capri' },
    tools: { enabled: ['file_read'], maxIterations: 4 },
    files: { allowedDirs: [allowed], blockedDirs: [] },
    memory: { autoExtract: false },
    sessions: { autoTitle: false },
    avatar: { interaction: true, tapGapSeconds: 10 },
    initiative: { enabled: false },
    dataDir,
    personalityFile: path.join(dataDir, 'PERSONALITY.md'),
  };
  const savedOverrides = [];
  const agent = new AgentCore({
    config,
    store,
    personality: 'You are Capri.',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      const toolMessage = body.messages.find((message) => message.role === 'tool');
      if (!toolMessage) {
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  content: 'Reading that file.',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'read_1',
                      function: {
                        name: 'file_read',
                        arguments: JSON.stringify({ path: secretFile }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]);
      }
      const parsed = JSON.parse(toolMessage.content);
      return sseResponse([
        {
          choices: [
            {
              delta: {
                content: parsed.error ? `Failed: ${parsed.error}` : `File says: ${parsed.text}`,
              },
              finish_reason: null,
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    },
  });
  const TOKEN = 'approval-test-token-0123456789';
  const server = createApp({
    config,
    store,
    agent,
    token: TOKEN,
    persistOverrides: (patch) => savedOverrides.push(patch),
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

  try {
    // Unknown approval id.
    const missing = await request(port, '/api/approvals/does-not-exist', {
      method: 'POST',
      headers: { 'x-capri-token': TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'once' }),
    });
    assert.equal(missing.status, 404);

    // --- allow once ---
    let approvalRequest = null;
    const eventsOnce = await streamChat(port, TOKEN, 's-once', 'read the secret', async (event) => {
      if (event.type !== 'approval_request') return;
      approvalRequest = event.request;
      const decision = await request(
        port,
        `/api/approvals/${encodeURIComponent(event.request.id)}`,
        {
          method: 'POST',
          headers: { 'x-capri-token': TOKEN, 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'once' }),
        },
      );
      assert.equal(decision.status, 200);
      assert.equal(JSON.parse(decision.body).decision, 'once');
    });
    assert.ok(approvalRequest, 'approval_request event should be emitted');
    assert.equal(approvalRequest.tool, 'file_read');
    assert.equal(approvalRequest.mode, 'read');
    assert.equal(approvalRequest.requested, secretFile);
    assert.equal(approvalRequest.folder, outside);
    const doneOnce = eventsOnce.find((event) => event.type === 'done');
    assert.match(doneOnce.message.content, /the secret content/);
    const approvalEntries = store
      .entries('s-once')
      .filter((entry) => entry.kind === 'event' && entry.data?.type === 'approval');
    assert.equal(approvalEntries.length, 1);
    assert.equal(approvalEntries[0].data.decision, 'once');
    // allow once does not modify the whitelist
    assert.deepEqual(config.files.allowedDirs, [allowed]);

    // --- allow folder persists into allowedDirs ---
    const eventsFolder = await streamChat(
      port,
      TOKEN,
      's-folder',
      'read it again',
      async (event) => {
        if (event.type !== 'approval_request') return;
        const decision = await request(
          port,
          `/api/approvals/${encodeURIComponent(event.request.id)}`,
          {
            method: 'POST',
            headers: { 'x-capri-token': TOKEN, 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'folder' }),
          },
        );
        assert.equal(decision.status, 200);
        const data = JSON.parse(decision.body);
        assert.equal(data.decision, 'folder');
        assert.ok(data.allowedDirs.includes(outside));
      },
    );
    const doneFolder = eventsFolder.find((event) => event.type === 'done');
    assert.match(doneFolder.message.content, /the secret content/);
    assert.ok(config.files.allowedDirs.includes(outside));
    assert.ok(savedOverrides.some((patch) => patch.files?.allowedDirs?.includes(outside)));

    // --- deny ---
    config.files.allowedDirs = [allowed];
    const eventsDeny = await streamChat(port, TOKEN, 's-deny', 'try again', async (event) => {
      if (event.type !== 'approval_request') return;
      await request(port, `/api/approvals/${encodeURIComponent(event.request.id)}`, {
        method: 'POST',
        headers: { 'x-capri-token': TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'deny' }),
      });
    });
    const doneDeny = eventsDeny.find((event) => event.type === 'done');
    assert.match(doneDeny.message.content, /Access denied by the owner/);
  } finally {
    server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
