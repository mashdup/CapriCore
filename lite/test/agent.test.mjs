// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.mjs';
import { AgentCore, needsToolNudge } from '../src/agent/core.mjs';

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

function testConfig(overrides = {}) {
  return {
    llm: {
      baseUrl: 'http://mock.local/v1',
      model: 'mock',
      temperature: 0.8,
      maxTokens: 256,
      timeoutMs: 5000,
    },
    stt: { baseUrl: 'http://mock.local/v1' },
    tts: { baseUrl: 'http://mock.local/v1', voice: 'sophia', format: 'wav' },
    character: { id: 'capri', name: 'Capri' },
    tools: { enabled: ['remember', 'recall', 'get_time'], maxIterations: 4 },
    ...overrides,
  };
}

test('runs a tool-calling turn and streams the final reply', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-agent-'));
  const store = new Store(dir);
  try {
    let call = 0;
    const fetchImpl = async (_url, options) => {
      call += 1;
      const body = JSON.parse(options.body);
      if (call === 1) {
        // First pass: model decides to call the `remember` tool.
        assert.ok(body.tools?.some((tool) => tool.function.name === 'remember'));
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_1',
                      function: {
                        name: 'remember',
                        arguments: '{"text":"The owner loves synthwave."}',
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
      // Second pass: model gives a final answer after receiving the tool result.
      const toolMessage = body.messages.find((m) => m.role === 'tool');
      assert.ok(toolMessage, 'tool result should be sent back to the model');
      assert.match(toolMessage.content, /saved/);
      return sseResponse([
        { choices: [{ delta: { content: '[mood:happy]' }, finish_reason: null }] },
        { choices: [{ delta: { content: 'Locked in, choom.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };

    const agent = new AgentCore({
      config: testConfig(),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    const events = [];
    const result = await agent.runTurn({
      sessionId: 'default',
      text: 'I love synthwave',
      emit: (e) => events.push(e),
    });

    assert.equal(result.text, 'Locked in, choom.');
    assert.equal(result.mood, 'happy');

    // The remember tool actually wrote to memory.
    const facts = store.listFacts();
    assert.equal(facts.length, 1);
    assert.equal(facts[0].text, 'The owner loves synthwave.');

    // Streaming + tool events were emitted.
    assert.ok(
      events.some((e) => e.type === 'tool' && e.name === 'remember' && e.status === 'done' && e.ok),
    );
    assert.ok(events.some((e) => e.type === 'delta' && e.text.includes('Locked in')));
    assert.ok(events.some((e) => e.type === 'done'));

    // Stored assistant message excludes the mood tag.
    const history = store.messages('default');
    assert.equal(history.at(-1).content, 'Locked in, choom.');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bare [mood] tag is parsed and stripped, other brackets are preserved', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-agent-'));
  const store = new Store(dir);
  try {
    let call = 0;
    const fetchImpl = async () => {
      call += 1;
      const content = call === 1 ? '[playful] Hey there, choom.' : '[note] this stays.';
      return sseResponse([
        { choices: [{ delta: { content }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };
    const agent = new AgentCore({
      config: testConfig(),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });

    const first = await agent.runTurn({ sessionId: 'default', text: 'hi' });
    assert.equal(first.mood, 'playful');
    assert.equal(first.text, 'Hey there, choom.');

    const second = await agent.runTurn({ sessionId: 'default', text: 'again' });
    assert.equal(second.mood, null);
    assert.equal(second.text, '[note] this stays.');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plain reply without tools streams content', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-agent-'));
  const store = new Store(dir);
  try {
    const fetchImpl = async () =>
      sseResponse([
        { choices: [{ delta: { content: 'Hey there.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    const agent = new AgentCore({
      config: testConfig(),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    const result = await agent.runTurn({ sessionId: 'default', text: 'hi' });
    assert.equal(result.text, 'Hey there.');
    assert.equal(result.mood, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regenerate reuses the last user message and replaces the reply', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-agent-'));
  const store = new Store(dir);
  try {
    store.ensureSession({ id: 'default' });
    store.addMessage('default', 'user', 'hello there');
    store.addMessage('default', 'assistant', 'old reply');

    let calls = 0;
    const fetchImpl = async (_url, options) => {
      calls += 1;
      const body = JSON.parse(options.body);
      // No new user message is appended during regenerate.
      const users = body.messages.filter((m) => m.role === 'user');
      assert.equal(users.length, 1);
      assert.equal(users[0].content, 'hello there');
      return sseResponse([
        { choices: [{ delta: { content: 'fresh reply' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };

    const agent = new AgentCore({
      config: testConfig(),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    const result = await agent.runTurn({ sessionId: 'default', text: '', appendUser: false });
    assert.equal(result.text, 'fresh reply');
    assert.equal(calls, 1);

    const messages = store.messages('default');
    assert.deepEqual(
      messages.map((m) => [m.role, m.content]),
      [
        ['user', 'hello there'],
        ['assistant', 'fresh reply'],
      ],
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('client stop (abort) saves the partial reply', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-agent-'));
  const store = new Store(dir);
  try {
    const encoder = new TextEncoder();
    const fetchImpl = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial reply' }, finish_reason: null }] })}\n\n`,
              ),
            );
          },
          pull(controller) {
            controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    const agent = new AgentCore({
      config: testConfig(),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    const result = await agent.runTurn({ sessionId: 'default', text: 'hi' });
    assert.equal(result.aborted, true);
    assert.equal(result.text, 'partial reply');
    assert.deepEqual(
      store.messages('default').map((m) => [m.role, m.content]),
      [
        ['user', 'hi'],
        ['assistant', 'partial reply'],
      ],
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tool toggles apply dynamically without recreating the agent', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-agent-'));
  const store = new Store(dir);
  try {
    const cfg = testConfig();
    cfg.tools.enabled = ['get_time'];
    const agent = new AgentCore({
      config: cfg,
      store,
      fetchImpl: async () => new Response(''),
      personality: 'You are Capri.',
    });
    assert.deepEqual(agent.availableToolNames(), ['get_time']);

    cfg.tools.enabled = ['get_time', 'calculator'];
    assert.deepEqual(agent.availableToolNames(), ['get_time', 'calculator']);

    cfg.tools.enabled = ['get_time', 'shell'];
    assert.ok(agent.availableToolNames().includes('shell'));
    cfg.tools.enabled = ['get_time'];
    assert.ok(!agent.availableToolNames().includes('shell'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-titles a new conversation from its first exchange', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-agent-'));
  const store = new Store(dir);
  try {
    store.createSession({ id: 'fresh', title: 'New chat' });
    let titleCalls = 0;
    const fetchImpl = async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.stream === false) {
        titleCalls += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '"Synthwave Chat"' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return sseResponse([
        { choices: [{ delta: { content: 'Sure thing.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };
    const cfg = testConfig();
    cfg.sessions = { autoTitle: true };
    const agent = new AgentCore({ config: cfg, store, fetchImpl, personality: 'You are Capri.' });
    await agent.runTurn({ sessionId: 'fresh', text: 'Tell me about synthwave music' });
    assert.equal(titleCalls, 1);
    assert.equal(store.session('fresh').title, 'Synthwave Chat');

    // A session with an explicit title is left alone.
    store.createSession({ id: 'named', title: 'My project' });
    await agent.runTurn({ sessionId: 'named', text: 'hello' });
    assert.equal(titleCalls, 1);
    assert.equal(store.session('named').title, 'My project');

    // Fallback: derive a title from the owner text when the model call fails.
    store.createSession({ id: 'fallback', title: 'New chat' });
    const failing = async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.stream === false) return new Response('nope', { status: 500 });
      return sseResponse([
        { choices: [{ delta: { content: 'ok' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };
    const agent2 = new AgentCore({
      config: cfg,
      store,
      fetchImpl: failing,
      personality: 'You are Capri.',
    });
    await agent2.runTurn({ sessionId: 'fallback', text: 'Plan a weekend trip to the coast' });
    assert.match(store.session('fallback').title, /^Plan a weekend trip/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('look_at_screen injects the screenshot into the next model call', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-agent-'));
  const store = new Store(dir);
  try {
    let call = 0;
    let secondBody = null;
    const fetchImpl = async (_url, options) => {
      call += 1;
      const body = JSON.parse(options.body);
      if (call === 1) {
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_shot',
                      function: { name: 'look_at_screen', arguments: '{}' },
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
      secondBody = body;
      return sseResponse([
        { choices: [{ delta: { content: 'I see a desktop.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };
    const cfg = testConfig();
    cfg.tools.enabled = ['look_at_screen'];
    const agent = new AgentCore({
      config: cfg,
      store,
      fetchImpl,
      personality: 'You are Capri.',
      captureScreen: async () => ({
        dataUrl: 'data:image/jpeg;base64,SHOTDATA',
        width: 10,
        height: 10,
      }),
    });
    const result = await agent.runTurn({ sessionId: 'default', text: 'what is on my screen?' });
    assert.equal(result.text, 'I see a desktop.');
    const toolMessage = secondBody.messages.find((message) => message.role === 'tool');
    assert.ok(toolMessage, 'tool result message present');
    assert.ok(!toolMessage.content.includes('SHOTDATA'), 'image bytes not in tool text');
    const shotMessage = secondBody.messages.find(
      (message) => message.role === 'user' && Array.isArray(message.content),
    );
    assert.ok(shotMessage, 'screenshot user message present');
    assert.equal(shotMessage.content[1].type, 'image_url');
    assert.equal(shotMessage.content[1].image_url.url, 'data:image/jpeg;base64,SHOTDATA');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('needsToolNudge flags claimed actions and offers but not plain chat', () => {
  for (const text of [
    "There it is, choom — Task Manager's open on your screen.",
    'Done, choom. Live camera, 1920x1080.',
    "There — it's open in your browser now.",
    "That's real — exit code 0, no errors. Task Manager's up.",
    'Found it. The Silk process is running under silk.',
    'I opened my own browser and painted.',
    'I already checked your downloads folder.',
    'Want me to open Task Manager for you?',
    'Should I look up the weather?',
    "I'll open that page for you.",
    "I can't browse the internet.",
    "I don't have access to your screen.",
  ]) {
    assert.equal(needsToolNudge(text), true, text);
  }
  for (const text of [
    'Hey choom, how are you?',
    'That sounds like a cool idea.',
    'What do you want to work on?',
    'Nice — tell me more.',
    '',
  ]) {
    assert.equal(needsToolNudge(text), false, text);
  }
});

test('nudges once and retries with tools when a reply claims an action without a tool call', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-nudge-'));
  const store = new Store(dir);
  try {
    let call = 0;
    const bodies = [];
    const fetchImpl = async (_url, options) => {
      call += 1;
      const body = JSON.parse(options.body);
      bodies.push(body);
      if (call === 1) {
        return sseResponse([
          {
            choices: [
              {
                delta: { content: "There it is — Task Manager's open on your screen." },
                finish_reason: null,
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]);
      }
      if (call === 2) {
        const nudge = body.messages.at(-1);
        assert.equal(nudge.role, 'user');
        assert.match(nudge.content, /AUTOMATIC TOOL CHECK/);
        assert.equal(body.messages.at(-2).role, 'assistant');
        assert.ok(body.tools?.length, 'retry should still offer tools');
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_1', function: { name: 'get_time', arguments: '{}' } },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]);
      }
      const toolMessage = body.messages.find((m) => m.role === 'tool');
      assert.ok(toolMessage, 'tool result should be sent back after the nudged call');
      return sseResponse([
        { choices: [{ delta: { content: '[mood:calm] ' }, finish_reason: null }] },
        { choices: [{ delta: { content: 'Checked the clock for you.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };
    const agent = new AgentCore({
      config: testConfig({ tools: { enabled: ['get_time'], maxIterations: 8 } }),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    const events = [];
    const result = await agent.runTurn({
      sessionId: 'default',
      text: 'open up task manager',
      emit: (e) => events.push(e),
    });
    assert.equal(call, 3);
    assert.equal(result.text, 'Checked the clock for you.');
    assert.equal(result.mood, 'calm');
    assert.ok(events.some((e) => e.type === 'reset'));
    assert.ok(
      events.some((e) => e.type === 'tool' && e.name === 'get_time' && e.status === 'done'),
    );
    assert.equal(store.messages('default').at(-1).content, 'Checked the clock for you.');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not nudge when a tool was already called in the turn', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-nudge2-'));
  const store = new Store(dir);
  try {
    let call = 0;
    const fetchImpl = async () => {
      call += 1;
      if (call === 1) {
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_1', function: { name: 'get_time', arguments: '{}' } },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]);
      }
      return sseResponse([
        { choices: [{ delta: { content: "Done — it's open now." }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };
    const agent = new AgentCore({
      config: testConfig({ tools: { enabled: ['get_time'], maxIterations: 8 } }),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    const events = [];
    const result = await agent.runTurn({
      sessionId: 'default',
      text: 'check the time',
      emit: (e) => events.push(e),
    });
    assert.equal(call, 2);
    assert.equal(result.text, "Done — it's open now.");
    assert.ok(!events.some((e) => e.type === 'reset'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runTurn passes ambient context to the system prompt without storing it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-ambient-'));
  const store = new Store(dir);
  try {
    let seenSystem = '';
    const fetchImpl = async (_url, options) => {
      const body = JSON.parse(options.body);
      seenSystem = body.messages.find((m) => m.role === 'system')?.content ?? '';
      return sseResponse([
        { choices: [{ delta: { content: 'Yeah, that was me.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };
    const agent = new AgentCore({
      config: testConfig({ tools: { enabled: [], maxIterations: 2 } }),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    const result = await agent.runTurn({
      sessionId: 'default',
      text: 'what did you mean?',
      ambient: 'You recently said: “Terminal weather today.”',
    });
    assert.match(seenSystem, /RECENT UNSOLICITED COMMENT:\nYou recently said/);
    assert.equal(result.text, 'Yeah, that was me.');
    // Only the owner's message and the reply are stored; the ambient note is not.
    const messages = store.messages('default');
    assert.equal(
      messages.some((m) => m.content.includes('RECENT UNSOLICITED')),
      false,
    );
    assert.equal(messages.length, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
