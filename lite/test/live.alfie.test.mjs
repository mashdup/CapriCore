// SPDX-License-Identifier: GPL-3.0-only
// Live integration tests against alfie.local (LLM :8080, STT :8007, TTS :8010).
// Automatically skipped when the services are unreachable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { chat } from '../src/providers/llm.mjs';
import { transcribe } from '../src/providers/stt.mjs';
import { synthesize, openSpeechStream } from '../src/providers/tts.mjs';
import { Store } from '../src/store/db.mjs';
import { AgentCore } from '../src/agent/core.mjs';

const config = loadConfig();

async function reachable(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    await response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

const health = (base) => {
  try {
    return `${new URL(base).origin}/health`;
  } catch {
    return null;
  }
};

const [llmUp, sttUp, ttsUp] = await Promise.all([
  reachable(`${config.llm.baseUrl}/models`),
  reachable(health(config.stt.baseUrl)),
  reachable(health(config.tts.baseUrl)),
]);

test(
  'alfie LLM streams a reply',
  { skip: !llmUp && 'alfie LLM unreachable', timeout: 120000 },
  async () => {
    const deltas = [];
    const result = await chat({
      config: { ...config.llm, maxTokens: 200 },
      messages: [
        { role: 'user', content: 'Reply with a short friendly greeting in under 10 words.' },
      ],
      onDelta: (text) => deltas.push(text),
    });
    assert.ok(result.content.length > 0, 'expected some content');
    assert.ok(deltas.length > 0, 'expected streamed deltas');
  },
);

test(
  'alfie TTS produces audio that alfie STT transcribes back',
  { skip: (!ttsUp || !sttUp) && 'alfie STT/TTS unreachable', timeout: 180000 },
  async () => {
    const spoken = 'Hello, this is a test of the voice pipeline.';
    const speech = await synthesize({ config: config.tts, text: spoken });
    assert.ok(speech.audio.length > 1000, 'expected non-trivial audio bytes');
    assert.match(speech.contentType, /audio|octet-stream/);

    const result = await transcribe({
      config: config.stt,
      audio: speech.audio,
      filename: 'sample.wav',
      mimeType: speech.contentType,
    });
    const normalized = result.text.toLowerCase();
    assert.ok(
      normalized.includes('hello') || normalized.includes('test') || normalized.includes('voice'),
      `unexpected transcript: ${result.text}`,
    );
  },
);

test(
  'alfie Breeze TTS streams PCM with low first-chunk latency',
  { skip: !ttsUp && 'alfie TTS unreachable', timeout: 120000 },
  async () => {
    const { response, sampleRate, contentType } = await openSpeechStream({
      config: config.tts,
      text: 'Hello there, this is a streaming voice check.',
      format: 'pcm',
    });
    assert.match(contentType, /pcm|octet-stream/);
    assert.equal(sampleRate, 24000);
    // Measure streaming latency from when the stream opens (excludes any busy-queue wait).
    const started = performance.now();
    const reader = response.body.getReader();
    const first = await reader.read();
    const firstMs = performance.now() - started;
    assert.ok(first.value?.length > 0, 'expected a first audio chunk');
    assert.ok(firstMs < 1500, `first chunk took ${Math.round(firstMs)}ms`);
    let total = first.value.length;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
    }
    assert.ok(total > 10000, `expected substantial audio, got ${total} bytes`);
  },
);

test(
  'alfie agent turn runs end to end with memory',
  { skip: !llmUp && 'alfie LLM unreachable', timeout: 180000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-live-'));
    const store = new Store(dir);
    try {
      store.addFact('The owner is testing the new lightweight core.', 'note');
      const agent = new AgentCore({
        config: { ...config, llm: { ...config.llm, maxTokens: 300 } },
        store,
      });
      const result = await agent.runTurn({
        sessionId: 'default',
        text: 'Say hello in one short sentence.',
      });
      assert.ok(result.text.length > 0, 'expected a reply');
      const messages = store.messages('default');
      assert.equal(messages.length, 2);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
