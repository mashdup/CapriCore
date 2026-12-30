// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InitiativeService, inQuietHours, parseInitiativeReply } from '../src/initiative.mjs';

function makeClock(start = 10_000_000) {
  let value = start;
  return { now: () => value, advance: (ms) => (value += ms) };
}

function baseConfig(overrides = {}) {
  return {
    initiative: {
      enabled: true,
      hourlyLimit: 10,
      minIdleSeconds: 15,
      spontaneous: true,
      screenComments: false,
      quietHoursEnabled: false,
      quietStart: 23,
      quietEnd: 9,
      roam: false,
      roamIntervalSeconds: 120,
      ...overrides,
    },
  };
}

function makeService({
  config = baseConfig(),
  clock = makeClock(),
  generate,
  hour = () => 12,
  firstDelayMs = 0,
} = {}) {
  const delivered = [];
  const lines = ['Nice and quiet in here.', 'Another quiet thought.'];
  let lineIndex = 0;
  const service = new InitiativeService({
    config,
    store: { messages: () => [] },
    agent: { characterInfo: () => ({ personality: 'You are Capri.', style: 'wild', id: 'capri' }) },
    deliver: (item) => {
      const message = { id: delivered.length + 1, ...item };
      delivered.push(item);
      return { id: message.id };
    },
    activeSession: () => 'default',
    isBusy: () => false,
    generate:
      generate ??
      (async () => ({
        speak: true,
        text: lines[Math.min(lineIndex++, lines.length - 1)],
        mood: 'calm',
        category: 'spontaneous',
      })),
    now: clock.now,
    random: () => 0,
    hour,
    firstDelayMs,
    tickIntervalMs: 0,
  });
  return { service, delivered, clock, config };
}

test('inQuietHours handles same-day, overnight and disabled ranges', () => {
  assert.equal(inQuietHours({ quietHoursEnabled: false, quietStart: 23, quietEnd: 9 }, 2), false);
  assert.equal(inQuietHours({ quietHoursEnabled: true, quietStart: 23, quietEnd: 9 }, 23), true);
  assert.equal(inQuietHours({ quietHoursEnabled: true, quietStart: 23, quietEnd: 9 }, 2), true);
  assert.equal(inQuietHours({ quietHoursEnabled: true, quietStart: 23, quietEnd: 9 }, 9), false);
  assert.equal(inQuietHours({ quietHoursEnabled: true, quietStart: 23, quietEnd: 9 }, 12), false);
  assert.equal(inQuietHours({ quietHoursEnabled: true, quietStart: 9, quietEnd: 17 }, 12), true);
  assert.equal(inQuietHours({ quietHoursEnabled: true, quietStart: 9, quietEnd: 17 }, 18), false);
  assert.equal(inQuietHours({ quietHoursEnabled: true, quietStart: 5, quietEnd: 5 }, 5), false);
});

test('parseInitiativeReply handles JSON, fences, silence, mood tags and long text', () => {
  assert.deepEqual(
    parseInitiativeReply(
      '{"speak":true,"text":"Rain on the glass again.","mood":"calm"}',
      'screen',
    ),
    { speak: true, text: 'Rain on the glass again.', mood: 'calm', category: 'screen' },
  );
  assert.equal(parseInitiativeReply('{"speak":false,"text":""}', 'spontaneous').speak, false);
  assert.equal(
    parseInitiativeReply('{"speak":true,"text":"Hi","mood":"bogus"}', 'spontaneous').mood,
    'calm',
  );
  const fenced = parseInitiativeReply(
    '```json\n{"speak":true,"text":"*Soft* rain.","mood":"curious"}\n```',
    'screen',
  );
  assert.equal(fenced.text, 'Soft rain.');
  assert.equal(fenced.mood, 'curious');
  assert.deepEqual(
    (() => {
      const parsed = parseInitiativeReply('Silence', 'spontaneous');
      return { speak: parsed.speak, reason: parsed.reason };
    })(),
    { speak: false, reason: 'declined' },
  );
  const tagged = parseInitiativeReply('[mood:playful] Someone is busy.', 'spontaneous');
  assert.equal(tagged.text, 'Someone is busy.');
  assert.equal(tagged.mood, 'playful');
  const long = parseInitiativeReply('word '.repeat(50), 'spontaneous');
  assert.equal(long.speak, true);
  assert.ok(long.text.length <= 261);
  assert.ok(long.text.endsWith('…'));
  assert.equal(parseInitiativeReply('', 'spontaneous').speak, false);
});

test('disabled initiative never generates; enabled delivers within budget and reschedules', async () => {
  const clock = makeClock();
  const disabled = makeService({ config: baseConfig({ enabled: false }), clock });
  let called = 0;
  disabled.service.generate = async () => {
    called += 1;
    return { speak: true, text: 'should not happen', mood: 'calm', category: 'spontaneous' };
  };
  await disabled.service.tick();
  assert.equal(called, 0);
  assert.equal(disabled.service.status().reason, 'disabled');
  assert.equal(disabled.delivered.length, 0);

  const enabled = makeService({ clock });
  // Not idle yet.
  let status = await enabled.service.tick();
  assert.equal(status.reason, 'recent_activity');
  assert.equal(enabled.delivered.length, 0);

  // Activity resets the idle timer.
  clock.advance(10_000);
  enabled.service.activity();
  status = await enabled.service.tick();
  assert.equal(status.reason, 'recent_activity');

  clock.advance(20_000);
  status = await enabled.service.tick();
  assert.equal(status.reason, 'delivered');
  assert.equal(enabled.delivered.length, 1);
  assert.equal(enabled.delivered[0].text, 'Nice and quiet in here.');
  assert.equal(status.seq, 1);
  assert.equal(enabled.service.latest().seq, 1);
  assert.equal(enabled.service.latest().sessionId, 'default');
  assert.equal(status.countLastHour, 1);

  // Immediately after delivery the cooldown blocks.
  status = await enabled.service.tick();
  assert.equal(status.reason, 'waiting');

  // After the cooldown window another comment is allowed.
  clock.advance(3600_000 / 10 + 10_000);
  status = await enabled.service.tick();
  assert.equal(status.reason, 'delivered');
  assert.equal(status.seq, 2);
});

test('initiative respects quiet hours, busy state and hourly limits', async () => {
  const clock = makeClock();
  let hour = 2;
  const quiet = makeService({
    config: baseConfig({ quietHoursEnabled: true, quietStart: 23, quietEnd: 9 }),
    clock,
    hour: () => hour,
  });
  clock.advance(30_000);
  let status = await quiet.service.tick();
  assert.equal(status.reason, 'quiet_hours');
  assert.equal(status.quiet, true);
  hour = 10;
  clock.advance(30_000);
  status = await quiet.service.tick();
  assert.equal(status.reason, 'delivered');

  const busyClock = makeClock();
  const busy = makeService({ clock: busyClock });
  busy.service.isBusy = () => true;
  busyClock.advance(30_000);
  status = await busy.service.tick();
  assert.equal(status.reason, 'busy');
  assert.equal(busy.delivered.length, 0);

  const limitClock = makeClock();
  const limited = makeService({
    config: baseConfig({ hourlyLimit: 2 }),
    clock: limitClock,
    generate: async () => ({
      speak: true,
      text: `Comment ${Math.random()}`,
      mood: 'calm',
      category: 'spontaneous',
    }),
  });
  limitClock.advance(30_000);
  limited.service.recent = [limitClock.now() - 2000, limitClock.now() - 1000];
  limited.service.nextAt = limitClock.now() - 1;
  limited.service.lastAttempt = 0;
  status = await limited.service.tick();
  assert.equal(status.reason, 'hourly_limit');
  assert.equal(limited.delivered.length, 0);
});

test('initiative failures, declines, duplicates and preview behave safely', async () => {
  const clock = makeClock();
  const failing = makeService({ clock });
  failing.service.generate = async () => {
    throw new Error('model offline');
  };
  clock.advance(30_000);
  let status = await failing.service.tick();
  assert.equal(status.reason, 'generation_failed');
  assert.match(status.lastError, /model offline/);
  assert.equal(failing.delivered.length, 0);

  const declining = makeService({
    clock: makeClock(),
    generate: async () => ({ speak: false, reason: 'declined' }),
  });
  declining.clock.advance(30_000);
  status = await declining.service.tick();
  assert.equal(status.reason, 'declined');
  assert.equal(declining.delivered.length, 0);

  const clock2 = makeClock();
  const duplicate = makeService({
    clock: clock2,
    generate: async () => ({
      speak: true,
      text: 'Same line.',
      mood: 'calm',
      category: 'spontaneous',
    }),
  });
  clock2.advance(30_000);
  assert.equal((await duplicate.service.tick()).reason, 'delivered');
  duplicate.service.nextAt = clock2.now() - 1;
  duplicate.service.lastAttempt = 0;
  duplicate.service.recent = [];
  clock2.advance(30_000);
  status = await duplicate.service.tick();
  assert.equal(status.reason, 'duplicate');
  assert.equal(duplicate.delivered.length, 1);

  const off = makeService({ config: baseConfig({ enabled: false }), clock: makeClock() });
  off.service.generate = async () => ({
    speak: true,
    text: 'Preview thought.',
    mood: 'playful',
    category: 'spontaneous',
  });
  off.clock.advance(30_000);
  const preview = await off.service.preview();
  assert.equal(preview.speak, true);
  assert.equal(preview.text, 'Preview thought.');
  assert.equal(off.delivered.length, 0);
  assert.equal(off.service.seq, 0);
  assert.equal(off.service.status().reason, 'disabled');
});

test('initiative reload schedules first comment when enabled later', async () => {
  const clock = makeClock();
  const config = baseConfig({ enabled: false });
  const { service } = makeService({ config, clock, firstDelayMs: 30_000 });
  assert.equal(service.status().reason, 'disabled');
  config.initiative.enabled = true;
  const before = clock.now();
  service.reload();
  assert.equal(service.status().enabled, true);
  assert.ok(service.nextAt > before);
  clock.advance(10_000);
  const status = await service.tick();
  assert.equal(status.reason, 'recent_activity');
});

// ---- HTTP: Respond adopts an ephemeral comment ----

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

test('respond adopts a comment into conversation history and clears ephemeral context', async () => {
  const http = await import('node:http');
  const net = await import('node:net');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { Store } = await import('../src/store/db.mjs');
  const { AgentCore } = await import('../src/agent/core.mjs');
  const { createApp } = await import('../src/server/http.mjs');

  const port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port: free } = server.address();
      server.close(() => resolve(free));
    });
  });
  const dataDir = mkdtempSync(path.join(tmpdir(), 'capri-lite-respond-'));
  const store = new Store(dataDir);
  store.ensureSession({ id: 'default', title: 'Capri', character: 'capri' });
  const config = {
    server: { host: '127.0.0.1', port },
    llm: {
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'mock',
      apiKey: '',
      maxTokens: 256,
      timeoutMs: 5000,
    },
    stt: { baseUrl: 'http://127.0.0.1:1/v1', model: '', language: '' },
    tts: { baseUrl: 'http://127.0.0.1:1/v1', voice: 'capri', format: 'wav' },
    character: { id: 'capri', name: 'Capri' },
    tools: { enabled: [], maxIterations: 2 },
    avatar: { interaction: true, tapGapSeconds: 10 },
    initiative: {
      enabled: true,
      hourlyLimit: 10,
      minIdleSeconds: 15,
      spontaneous: true,
      screenComments: false,
      quietHoursEnabled: false,
      quietStart: 23,
      quietEnd: 9,
      roam: false,
      roamIntervalSeconds: 120,
    },
    dataDir,
    personalityFile: path.join(dataDir, 'PERSONALITY.md'),
  };
  let seenSystem = '';
  let seenMessages = [];
  const agent = new AgentCore({
    config,
    store,
    personality: 'You are Capri.',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      seenSystem = body.messages.find((m) => m.role === 'system')?.content ?? '';
      seenMessages = body.messages;
      return sse([
        { choices: [{ delta: { content: 'Just watching your terminal.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    },
  });
  let clockValue = 20_000_000;
  const initiative = new InitiativeService({
    config,
    store,
    agent,
    activeSession: () => 'default',
    deliver: () => null,
    generate: async () => ({
      speak: true,
      text: 'Terminal weather looks busy.',
      mood: 'playful',
      category: 'spontaneous',
    }),
    now: () => clockValue,
    random: () => 0,
    hour: () => 12,
    firstDelayMs: 0,
    tickIntervalMs: 0,
  });
  const TOKEN = 'respond-test-token-0123456789';
  const server = createApp({ config, store, agent, token: TOKEN, initiative });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const request = (requestPath, options = {}) =>
    new Promise((resolve, reject) => {
      const body = options.body ? JSON.stringify(options.body) : undefined;
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: requestPath,
          method: options.method ?? 'GET',
          headers: {
            'x-capri-token': TOKEN,
            'content-type': 'application/json',
            ...(options.headers ?? {}),
          },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: data }));
        },
      );
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });

  try {
    // Deliver a comment (no message stored yet).
    clockValue += 20_000;
    await initiative.tick();
    assert.equal(initiative.seq, 1);
    assert.equal(store.messages('default').length, 0);
    assert.equal(initiative.find(1)?.adopted, undefined);

    // Unknown sequence is rejected.
    const missing = await request('/api/initiative/respond', { method: 'POST', body: { seq: 99 } });
    assert.equal(missing.status, 404);

    // Respond adopts the comment into history as an assistant message.
    const adopted = await request('/api/initiative/respond', {
      method: 'POST',
      body: { seq: 1, sessionId: 'default' },
    });
    assert.equal(adopted.status, 200);
    const adoptedData = JSON.parse(adopted.body);
    assert.ok(adoptedData.messageId > 0);
    const stored = store.messages('default');
    assert.equal(stored.length, 1);
    assert.equal(stored[0].role, 'assistant');
    assert.equal(stored[0].content, 'Terminal weather looks busy.');
    assert.equal(stored[0].id, adoptedData.messageId);
    assert.equal(initiative.find(1).adopted, true);
    assert.equal(initiative.find(1).messageId, adoptedData.messageId);

    // Adopting again is idempotent.
    const again = await request('/api/initiative/respond', { method: 'POST', body: { seq: 1 } });
    assert.equal(again.status, 200);
    assert.equal(JSON.parse(again.body).messageId, adoptedData.messageId);
    assert.equal(JSON.parse(again.body).already, true);
    assert.equal(store.messages('default').length, 1);

    // The next chat sees the adopted comment as history and gets no ephemeral ambient note.
    const chat = await request('/api/chat', {
      method: 'POST',
      body: { sessionId: 'default', text: 'what did you mean?', stream: false },
    });
    assert.equal(chat.status, 200);
    assert.equal(JSON.parse(chat.body).text, 'Just watching your terminal.');
    assert.ok(!seenSystem.includes('RECENT UNSOLICITED COMMENT'));
    const historyAssistant = seenMessages.find(
      (m) => m.role === 'assistant' && m.content === 'Terminal weather looks busy.',
    );
    assert.ok(historyAssistant, 'adopted comment should be sent as conversation history');
    assert.equal(store.messages('default').length, 3); // comment + user + reply
  } finally {
    server.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
