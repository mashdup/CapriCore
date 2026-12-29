// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.mjs';
import { AgentCore } from '../src/agent/core.mjs';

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

test('long conversations roll older turns into a stored summary', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-ctx-'));
  const store = new Store(dir);
  try {
    store.ensureSession({ id: 'default' });
    for (let i = 1; i <= 8; i += 1) {
      store.addMessage('default', i % 2 ? 'user' : 'assistant', `message ${i} with some words`);
    }

    let summaryCalls = 0;
    let chatBody = null;
    const fetchImpl = async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.stream === false) {
        summaryCalls += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'SUMMARY OF OLDER TURNS' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      chatBody = body;
      return sseResponse('ok');
    };

    const config = {
      llm: {
        baseUrl: 'http://mock.local/v1',
        model: 'mock',
        temperature: 0.8,
        maxTokens: 256,
        timeoutMs: 5000,
      },
      character: { id: 'capri', name: 'Capri' },
      tools: { enabled: [], maxIterations: 2 },
      context: {
        maxHistoryMessages: 6,
        maxContextChars: 100000,
        keepRecentMessages: 2,
        summarize: true,
      },
    };
    const agent = new AgentCore({ config, store, fetchImpl, personality: 'You are Capri.' });
    const result = await agent.runTurn({ sessionId: 'default', text: 'new question' });
    assert.equal(result.text, 'ok');

    assert.equal(summaryCalls, 1);
    const summary = store.getSummary('default');
    assert.equal(summary.content, 'SUMMARY OF OLDER TURNS');
    assert.ok(summary.upto_id > 0);

    // The system prompt includes the summary and the history was compacted.
    assert.match(
      chatBody.messages[0].content,
      /CONVERSATION SUMMARY SO FAR:\nSUMMARY OF OLDER TURNS/,
    );
    // system + summary + at most keepRecent (2) history messages.
    assert.ok(chatBody.messages.length <= 3);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
