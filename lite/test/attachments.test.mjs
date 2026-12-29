// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.mjs';
import { AgentCore, messageContentForLlm } from '../src/agent/core.mjs';

function sseResponse(content) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`,
        ),
      );
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
        ),
      );
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const config = () => ({
  llm: {
    baseUrl: 'http://mock.local/v1',
    model: 'mock',
    temperature: 0.8,
    maxTokens: 256,
    timeoutMs: 5000,
  },
  character: { id: 'capri', name: 'Capri' },
  tools: { enabled: ['get_time'], maxIterations: 2 },
});

const IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('messages store and return attachments', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-att-'));
  const store = new Store(dir);
  try {
    store.ensureSession({ id: 'default' });
    const attachments = [{ name: 'red.png', kind: 'image', mime: 'image/png', dataUrl: IMAGE }];
    const message = store.addMessage('default', 'user', 'look at this', attachments);
    assert.equal(message.attachments.length, 1);
    const [loaded] = store.messages('default');
    assert.equal(loaded.attachments[0].name, 'red.png');
    assert.equal(loaded.attachments[0].dataUrl, IMAGE);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('messageContentForLlm builds multimodal content', () => {
  const plain = messageContentForLlm({ content: 'hi', attachments: [] });
  assert.equal(plain, 'hi');

  const textAttachment = messageContentForLlm({
    content: 'read this',
    attachments: [{ name: 'notes.txt', kind: 'text', text: 'hello notes' }],
  });
  assert.match(textAttachment, /\[Attachment: notes\.txt\]/);
  assert.match(textAttachment, /hello notes/);

  const multimodal = messageContentForLlm(
    { content: 'what colour?', attachments: [{ name: 'red.png', kind: 'image', dataUrl: IMAGE }] },
    { includeImages: true },
  );
  assert.ok(Array.isArray(multimodal));
  assert.equal(multimodal[0].type, 'text');
  assert.equal(multimodal[1].type, 'image_url');
  assert.equal(multimodal[1].image_url.url, IMAGE);

  const withoutImages = messageContentForLlm(
    { content: 'what colour?', attachments: [{ name: 'red.png', kind: 'image', dataUrl: IMAGE }] },
    { includeImages: false },
  );
  assert.equal(typeof withoutImages, 'string');
  assert.match(withoutImages, /image attached: red\.png/);
});

test('agent sends image attachments to the model and keeps them on regenerate', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-att-'));
  const store = new Store(dir);
  try {
    const requests = [];
    const fetchImpl = async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      return sseResponse('It is red.');
    };
    const agent = new AgentCore({
      config: config(),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    const attachments = [{ name: 'red.png', kind: 'image', mime: 'image/png', dataUrl: IMAGE }];

    await agent.runTurn({ sessionId: 'default', text: 'What colour is this?', attachments });

    const lastUser = requests[0].messages.at(-1);
    assert.ok(Array.isArray(lastUser.content));
    assert.equal(lastUser.content[0].type, 'text');
    assert.equal(lastUser.content[1].type, 'image_url');
    assert.equal(lastUser.content[1].image_url.url, IMAGE);

    const storedUser = store.messages('default').find((message) => message.role === 'user');
    assert.equal(storedUser.attachments.length, 1);

    // Regenerate should reuse the stored user attachment.
    await agent.runTurn({ sessionId: 'default', text: '', appendUser: false });
    const regenUser = requests[1].messages.at(-1);
    assert.ok(Array.isArray(regenUser.content));
    assert.equal(regenUser.content[1].image_url.url, IMAGE);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
