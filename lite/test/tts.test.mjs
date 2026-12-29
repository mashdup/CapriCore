// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openSpeechStream, synthesize } from '../src/providers/tts.mjs';

const config = { baseUrl: 'http://mock.local/v1', voice: 'capri', format: 'wav', timeoutMs: 5000 };

function streamResponse(chunks, { status = 200, headers = {} } = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status, headers });
}

test('openSpeechStream returns a streaming PCM response', async () => {
  let seen;
  const fetchImpl = async (url, options) => {
    seen = JSON.parse(options.body);
    return streamResponse(['pcm-bytes'], {
      headers: { 'content-type': 'audio/pcm', 'x-sample-rate': '24000' },
    });
  };
  const result = await openSpeechStream({ config, text: 'hi', format: 'pcm', fetchImpl });
  assert.equal(seen.voice, 'capri');
  assert.equal(seen.response_format, 'pcm');
  assert.equal(result.contentType, 'audio/pcm');
  assert.equal(result.sampleRate, 24000);
  const reader = result.response.body.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), 'pcm-bytes');
});

test('unknown voice retries once with an available non-wife voice', async () => {
  const voices = [];
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    voices.push(body.voice);
    if (body.voice === 'capri')
      return new Response(
        JSON.stringify({ error: "unknown voice 'capri'", voices: ['wife', 'sophia'] }),
        {
          status: 400,
          headers: { 'content-type': 'application/json' },
        },
      );
    return streamResponse(['ok'], { headers: { 'content-type': 'audio/pcm' } });
  };
  const result = await openSpeechStream({ config, text: 'hi', format: 'pcm', fetchImpl });
  assert.deepEqual(voices, ['capri', 'sophia']);
  assert.equal(result.voice, 'sophia');
});

test('busy (409) responses are retried with backoff', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return new Response('busy', { status: 409 });
    return streamResponse(['ok'], { headers: { 'content-type': 'audio/pcm' } });
  };
  const result = await openSpeechStream({ config, text: 'hi', format: 'pcm', fetchImpl });
  assert.equal(calls, 2);
  assert.ok(result.response.ok);
});

test('synthesize buffers the full audio', async () => {
  const fetchImpl = async () =>
    new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { 'content-type': 'audio/wav' },
    });
  const result = await synthesize({ config, text: 'hi', fetchImpl });
  assert.equal(result.contentType, 'audio/wav');
  assert.deepEqual([...result.audio], [1, 2, 3, 4]);
});
