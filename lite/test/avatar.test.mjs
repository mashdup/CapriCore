// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AvatarInteraction,
  avatarTapApology,
  parseAvatarCommand,
  TAP_THRESHOLDS,
} from '../src/avatar.mjs';
import { Store } from '../src/store/db.mjs';
import { AgentCore } from '../src/agent/core.mjs';
import { createApp } from '../src/server/http.mjs';

function clock() {
  let value = 5_000_000;
  return { now: () => value, advance: (ms) => (value += ms) };
}

test('avatar tap streaks escalate per part, reset on a new part or after the gap', () => {
  const time = clock();
  const config = { avatar: { interaction: true, tapGapSeconds: 10 } };
  const avatar = new AvatarInteraction({ config, now: time.now });

  assert.equal(TAP_THRESHOLDS[0], 5);
  assert.equal(avatar.tap('head').count, 1);
  for (let i = 2; i < 5; i += 1) {
    const tap = avatar.tap('head');
    assert.equal(tap.level, 0);
    assert.equal(tap.line, null);
  }
  const fifth = avatar.tap('head');
  assert.equal(fifth.count, 5);
  assert.equal(fifth.level, 1);
  assert.equal(fifth.escalated, true);
  assert.match(fifth.line, /have my attention/);
  assert.equal(fifth.mood, 'shy');

  // Different part starts a fresh streak.
  const chest = avatar.tap('chest');
  assert.equal(chest.count, 1);
  assert.equal(chest.level, 0);
  assert.equal(chest.tone, 'boundary');

  // Pausing longer than the configured gap also resets.
  avatar.tap('chest'); // 2
  avatar.tap('chest'); // 3
  assert.equal(avatar.tap('chest').count, 4);
  time.advance(10_001);
  const afterGap = avatar.tap('chest');
  assert.equal(afterGap.count, 1);
  assert.equal(afterGap.level, 0);

  // Reach the warning (10) and break (15) on the same part.
  for (let i = 2; i <= 10; i += 1) {
    const tap = avatar.tap('chest');
    if (i === 10) {
      assert.equal(tap.level, 2);
      assert.equal(tap.escalated, true);
      assert.match(tap.line, /Hands off/);
      assert.equal(tap.mood, 'skeptical');
    }
  }
  for (let i = 11; i <= 15; i += 1) {
    const tap = avatar.tap('chest');
    if (i === 15) {
      assert.equal(tap.level, 3);
      assert.equal(tap.broken, true);
      assert.match(tap.line, /need a minute/);
      assert.equal(tap.mood, 'sad');
    }
  }

  // While broken, taps keep repeating the break line and chat is intercepted.
  const extra = avatar.tap('head');
  assert.equal(extra.broken, true);
  assert.equal(extra.line, avatar.lineFor(3));
  assert.equal(avatar.shouldIntercept('hello'), true);
  assert.equal(avatar.shouldIntercept('hello', { regenerate: true }), false);

  const refused = avatar.handleChat('what are you doing?');
  assert.equal(refused.forgiven, false);
  assert.match(refused.line, /need a minute/);
  assert.equal(refused.mood, 'sad');
  assert.equal(avatar.broken, true);

  const forgiven = avatar.handleChat('sorry');
  assert.equal(forgiven.forgiven, true);
  assert.match(forgiven.line, /We’re good/);
  assert.equal(forgiven.mood, 'happy');
  assert.equal(avatar.broken, false);
  assert.equal(avatar.level, 0);
  assert.equal(avatar.shouldIntercept('hello'), false);
  assert.equal(avatar.handleChat('hello'), null);

  const tapAfter = avatar.tap('head');
  assert.equal(tapAfter.count, 1);
  assert.equal(tapAfter.level, 0);
});

test('avatar tap gap setting is read live and interaction can be disabled', () => {
  const time = clock();
  const config = { avatar: { interaction: true, tapGapSeconds: 2 } };
  const avatar = new AvatarInteraction({ config, now: time.now });
  avatar.tap('leg');
  avatar.tap('leg');
  assert.equal(avatar.tap('leg').count, 3);
  time.advance(2_001);
  assert.equal(avatar.tap('leg').count, 1);

  config.avatar.tapGapSeconds = 15;
  avatar.tap('leg');
  avatar.tap('leg');
  time.advance(5_000);
  assert.equal(avatar.tap('leg').count, 4);

  config.avatar.interaction = false;
  const ignored = avatar.tap('leg');
  assert.equal(ignored.ignored, true);
  assert.equal(ignored.broken, false);
});

test('apology phrases are recognized across common languages', () => {
  for (const text of [
    'sorry',
    'Sorry!',
    'sorry capri',
    'Capri, I am so sorry',
    "I'm sorry for tapping",
    'my bad',
    'please forgive me',
    'прости',
    'pardon',
    'lo siento',
    'desculpa',
    'scusa',
    '对不起',
    'ごめんなさい',
    '미안해',
  ]) {
    assert.equal(avatarTapApology(text), true, text);
  }
  for (const text of ['hello', 'sorry not sorry?', 'what is 2+2', '', 'okay']) {
    assert.equal(avatarTapApology(text), false, text);
  }
  assert.equal(avatarTapApology('Capri, sorry.'), true);
});

test('avatar commands parse poses and movement requests only when addressed', () => {
  assert.deepEqual(parseAvatarCommand('dance'), {
    action: 'pose',
    pose: 'dance',
    response: 'Alright, watch the moves.',
    mood: 'playful',
  });
  assert.deepEqual(parseAvatarCommand('Capri, do a pull-up please'), {
    action: 'pose',
    pose: 'pullup',
    response: 'Hanging in there — watch this.',
    mood: 'excited',
  });
  assert.equal(parseAvatarCommand('go to sleep').pose, 'sleep');
  assert.equal(parseAvatarCommand('move left').direction, 'left');
  assert.equal(parseAvatarCommand('can you move right please').direction, 'right');
  assert.equal(parseAvatarCommand('come here').direction, 'center');
  assert.equal(parseAvatarCommand('What time is it?'), null);
  assert.equal(parseAvatarCommand('right?'), null);
  assert.equal(parseAvatarCommand('kill the process'), null);
});

// ---- HTTP integration ----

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

test('avatar API: taps escalate, break intercepts chat locally, apology and commands work', async () => {
  const port = await freePort();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'capri-lite-avatar-'));
  const store = new Store(dataDir);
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
    tools: { enabled: ['get_time'], maxIterations: 4 },
    avatar: { interaction: true, tapGapSeconds: 10 },
    initiative: { enabled: false },
    dataDir,
    personalityFile: path.join(dataDir, 'PERSONALITY.md'),
  };
  let llmCalls = 0;
  const agent = new AgentCore({
    config,
    store,
    fetchImpl: async () => {
      llmCalls += 1;
      throw new Error('LLM must not be called for local avatar replies');
    },
  });
  const TOKEN = 'avatar-test-token-0123456789';
  const server = createApp({ config, store, agent, token: TOKEN });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const headers = { 'x-capri-token': TOKEN, 'content-type': 'application/json' };
  const call = (p, options = {}) =>
    request(port, p, { ...options, headers: { ...headers, ...(options.headers ?? {}) } });

  try {
    // 5 taps on the head -> level 1 line.
    let last;
    for (let i = 0; i < 5; i += 1) {
      const res = await call('/api/avatar/tap', {
        method: 'POST',
        body: JSON.stringify({ part: 'head' }),
      });
      assert.equal(res.status, 200);
      last = JSON.parse(res.body);
    }
    assert.equal(last.level, 1);
    assert.match(last.line, /have my attention/);

    // 10 more taps -> break.
    for (let i = 0; i < 10; i += 1) {
      const res = await call('/api/avatar/tap', {
        method: 'POST',
        body: JSON.stringify({ part: 'head' }),
      });
      last = JSON.parse(res.body);
    }
    assert.equal(last.broken, true);
    assert.match(last.line, /need a minute/);

    // State exposes the avatar break so the pet window can show it.
    let state = JSON.parse((await call('/api/character/state')).body);
    assert.equal(state.avatar.broken, true);

    // Chat is intercepted (no LLM call) while she wants a break.
    const refused = await call('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'default', text: 'hey Capri', stream: false }),
    });
    assert.equal(refused.status, 200);
    assert.match(JSON.parse(refused.body).text, /need a minute/);
    assert.equal(llmCalls, 0);

    // "sorry" forgives and resumes normal conversation.
    const forgiven = await call('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'default', text: 'sorry', stream: false }),
    });
    assert.equal(JSON.parse(forgiven.body).mood, 'happy');
    assert.match(JSON.parse(forgiven.body).text, /We’re good/);
    assert.equal(llmCalls, 0);
    state = JSON.parse((await call('/api/character/state')).body);
    assert.equal(state.avatar.broken, false);

    // Chat pose command answers locally and sets a pet command.
    const dance = await call('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'default', text: 'dance', stream: false }),
    });
    assert.equal(JSON.parse(dance.body).text, 'Alright, watch the moves.');
    assert.equal(llmCalls, 0);
    state = JSON.parse((await call('/api/character/state')).body);
    assert.equal(state.avatarCommand.action, 'pose');
    assert.equal(state.avatarCommand.pose, 'dance');

    const move = await call('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'default', text: 'move left', stream: false }),
    });
    assert.match(JSON.parse(move.body).text, /left it is/);
    state = JSON.parse((await call('/api/character/state')).body);
    assert.equal(state.avatarCommand.action, 'move');
    assert.equal(state.avatarCommand.direction, 'left');

    // The local exchanges were stored in the session history.
    const history = store.messages('default');
    assert.equal(history.at(-1).content, 'On my way — left it is.');
    assert.equal(
      history.some((message) => message.content === 'dance'),
      true,
    );

    // Activity endpoint works.
    assert.equal((await call('/api/activity', { method: 'POST' })).status, 200);
  } finally {
    server.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
