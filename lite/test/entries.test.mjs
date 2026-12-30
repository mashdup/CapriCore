// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.mjs';
import { AgentCore } from '../src/agent/core.mjs';
import { loadExtensions } from '../src/extensions.mjs';
import { TOOLS, isToolAvailable } from '../src/agent/tools.mjs';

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

function toolCallPackets(calls, content = '') {
  return [
    {
      choices: [
        {
          delta: {
            ...(content ? { content } : {}),
            tool_calls: calls.map((call, index) => ({
              index,
              id: call.id,
              function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
            })),
          },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ];
}

function textPackets(text) {
  return [
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ];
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
    tts: { baseUrl: 'http://mock.local/v1', voice: 'capri', format: 'wav' },
    character: { id: 'capri', name: 'Capri' },
    tools: { enabled: ['get_time'], maxIterations: 4 },
    memory: { autoExtract: false },
    sessions: { autoTitle: false },
    ...overrides,
  };
}

test('tool turns write entries: commentary, tool call/result and message, and feed the next turn', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-entries-'));
  const store = new Store(dir);
  try {
    const bodies = [];
    let call = 0;
    const fetchImpl = async (_url, options) => {
      const body = JSON.parse(options.body);
      bodies.push(body);
      call += 1;
      if (call === 1) {
        return sseResponse(
          toolCallPackets(
            [{ id: 'call_1', name: 'get_time', arguments: {} }],
            'Let me check the clock.',
          ),
        );
      }
      if (call === 2) return sseResponse(textPackets('It is noon in your timezone.'));
      return sseResponse(textPackets('Following up fine.'));
    };
    const agent = new AgentCore({
      config: testConfig(),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    const events = [];
    const first = await agent.runTurn({
      sessionId: 'default',
      text: 'what time is it?',
      emit: (event) => events.push(event),
    });
    assert.equal(first.text, 'It is noon in your timezone.');

    // Commentary + tool events streamed with ids, answer reset after commentary.
    assert.ok(
      events.some((event) => event.type === 'commentary' && /check the clock/.test(event.text)),
    );
    assert.ok(events.some((event) => event.type === 'answer_reset'));
    assert.ok(
      events.some(
        (event) =>
          event.type === 'tool' && event.id === 'call_1' && event.status === 'done' && event.ok,
      ),
    );

    const entries = store.entries('default');
    assert.deepEqual(
      entries.map((entry) => entry.kind),
      ['message', 'assistant_step', 'tool_result', 'message'],
    );
    assert.equal(entries[0].role, 'user');
    assert.equal(entries[1].content, 'Let me check the clock.');
    assert.equal(entries[1].data.toolCalls[0].name, 'get_time');
    assert.equal(entries[2].data.toolCallId, 'call_1');
    assert.equal(entries[2].data.name, 'get_time');
    assert.equal(entries[2].data.ok, true);
    assert.equal(entries[3].role, 'assistant');
    assert.match(entries[3].data.messageId ? 'ok' : '', /ok/);

    // Next turn context includes the previous tool call and result.
    await agent.runTurn({ sessionId: 'default', text: 'thanks', emit: () => {} });
    const history = bodies[2].messages;
    const assistantCall = history.find(
      (message) => message.role === 'assistant' && Array.isArray(message.tool_calls),
    );
    assert.ok(assistantCall, 'previous tool call should be in history');
    assert.equal(assistantCall.tool_calls[0].id, 'call_1');
    assert.equal(assistantCall.content, 'Let me check the clock.');
    const toolResult = history.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_1',
    );
    assert.ok(toolResult, 'previous tool result should be in history');
    assert.match(toolResult.content, /local|time/i);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('entries-based compaction appends a compaction entry and keeps recent history', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-compact-'));
  const store = new Store(dir);
  try {
    store.ensureSession({ id: 'default' });
    for (let index = 1; index <= 8; index += 1) {
      const role = index % 2 ? 'user' : 'assistant';
      const message = store.addMessage('default', role, `entry message ${index}`);
      store.addEntry('default', {
        kind: 'message',
        role,
        content: message.content,
        data: { messageId: message.id },
      });
    }
    let summaryCalls = 0;
    let chatBody = null;
    const fetchImpl = async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.stream === false) {
        summaryCalls += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'COMPACTED SUMMARY' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      chatBody = body;
      return sseResponse(textPackets('ok'));
    };
    const agent = new AgentCore({
      config: testConfig({
        tools: { enabled: [], maxIterations: 2 },
        context: {
          maxHistoryMessages: 5,
          maxContextChars: 100000,
          keepRecentMessages: 2,
          summarize: true,
        },
      }),
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    await agent.runTurn({ sessionId: 'default', text: 'new question', emit: () => {} });
    assert.equal(summaryCalls, 1);
    const entries = store.entries('default');
    const compaction = entries.find((entry) => entry.kind === 'compaction');
    assert.ok(compaction, 'compaction entry should be appended');
    assert.equal(compaction.content, 'COMPACTED SUMMARY');
    assert.ok(compaction.data.firstKeptEntryId > 0);
    assert.match(chatBody.messages[0].content, /COMPACTED SUMMARY/);
    assert.equal(store.getSummary('default').content, 'COMPACTED SUMMARY');

    // Manual compaction endpoint helper returns summary + count.
    const manual = await agent.compactSession('default');
    assert.ok(manual.summary);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('steering messages are injected at the next model boundary and recorded as user messages', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-steer-'));
  const store = new Store(dir);
  try {
    const queue = [];
    const bodies = [];
    let call = 0;
    let scheduled = false;
    const fetchImpl = async (_url, options) => {
      const body = JSON.parse(options.body);
      bodies.push(body);
      call += 1;
      if (call === 1) {
        // Queue a steering message while the (slow) tool is running.
        if (!scheduled) {
          scheduled = true;
          setTimeout(() => queue.push('Actually use the other file.'), 15);
        }
        return sseResponse(
          toolCallPackets([{ id: 'slow_1', name: 'slow_tool', arguments: {} }], 'Working on it.'),
        );
      }
      return sseResponse(textPackets('Switched to the other file.'));
    };
    const extensions = {
      tools: {
        slow_tool: {
          description: 'Waits briefly.',
          parameters: { type: 'object', properties: {} },
          async execute() {
            await new Promise((resolve) => setTimeout(resolve, 80));
            return { ok: true };
          },
        },
      },
      toolCallHandlers: [],
    };
    const agent = new AgentCore({
      config: testConfig({ tools: { enabled: [], maxIterations: 4 } }),
      store,
      fetchImpl,
      personality: 'You are Capri.',
      extensions,
    });
    const events = [];
    const result = await agent.runTurn({
      sessionId: 'default',
      text: 'fix the bug',
      emit: (event) => events.push(event),
      steer: { drain: () => queue.splice(0) },
    });
    assert.equal(result.text, 'Switched to the other file.');
    const steeringEvent = events.find((event) => event.type === 'user' && event.steering);
    assert.ok(steeringEvent, 'steering user event should be emitted');
    assert.equal(steeringEvent.message.content, 'Actually use the other file.');
    // The second model call saw the steering message after the tool result.
    const secondMessages = bodies[1].messages;
    const steeringIndex = secondMessages.findIndex(
      (message) => message.role === 'user' && message.content === 'Actually use the other file.',
    );
    const toolIndex = secondMessages.findIndex((message) => message.role === 'tool');
    assert.ok(steeringIndex > toolIndex && toolIndex > 0);
    const users = store.messages('default').filter((message) => message.role === 'user');
    assert.deepEqual(
      users.map((message) => message.content),
      ['fix the bug', 'Actually use the other file.'],
    );
    const entryKinds = store.entries('default').map((entry) => `${entry.kind}:${entry.role}`);
    assert.ok(entryKinds.includes('message:user'));
    assert.equal(entryKinds.filter((value) => value === 'message:user').length, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('aborting during a tool batch keeps the entry log valid and reports aborted', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-abort-'));
  const store = new Store(dir);
  try {
    const controller = new AbortController();
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) {
        setTimeout(() => controller.abort(), 20);
        return sseResponse(
          toolCallPackets([
            { id: 'slow_1', name: 'slow_tool', arguments: {} },
            { id: 'slow_2', name: 'slow_tool', arguments: {} },
          ]),
        );
      }
      throw new Error('should not reach the second model call');
    };
    const extensions = {
      tools: {
        slow_tool: {
          description: 'Waits briefly.',
          parameters: { type: 'object', properties: {} },
          async execute() {
            await new Promise((resolve) => setTimeout(resolve, 70));
            return { ok: true };
          },
        },
      },
      toolCallHandlers: [],
    };
    const agent = new AgentCore({
      config: testConfig({ tools: { enabled: [], maxIterations: 4 } }),
      store,
      fetchImpl,
      personality: 'You are Capri.',
      extensions,
    });
    const result = await agent.runTurn({
      sessionId: 'default',
      text: 'run the slow thing',
      emit: () => {},
      signal: controller.signal,
    });
    assert.equal(result.aborted, true);

    const entries = store.entries('default');
    const step = entries.find((entry) => entry.kind === 'assistant_step');
    assert.ok(step);
    const resultCalls = entries
      .filter((entry) => entry.kind === 'tool_result')
      .map((entry) => entry.data.toolCallId);
    assert.deepEqual(resultCalls.sort(), ['slow_1', 'slow_2']);

    // Rebuilding context yields a valid pairing: assistant tool_calls followed by tool results.
    const { history } = await agent.buildHistory('default');
    const assistant = history.find((message) => message.role === 'assistant' && message.tool_calls);
    assert.ok(assistant);
    const toolMessages = history.filter((message) => message.role === 'tool');
    assert.deepEqual(toolMessages.map((message) => message.tool_call_id).sort(), [
      'slow_1',
      'slow_2',
    ]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extensions: loader registers tools/hooks; guard blocks destructive commands; todo writes entries', async () => {
  // Bundled extensions load from lite/extensions.
  const bundled = await loadExtensions();
  assert.ok(bundled.names.includes('todo'));
  assert.ok(bundled.names.includes('guard'));
  assert.ok(bundled.tools.todo_write);

  // Custom extension loaded from a temp directory.
  const extDir = mkdtempSync(path.join(tmpdir(), 'capri-lite-ext-'));
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-ext-data-'));
  const store = new Store(dir);
  try {
    writeFileSync(
      path.join(extDir, 'echo.mjs'),
      `export default function (pi) {
  pi.registerTool({
    name: 'echo_tool',
    description: 'Echo arguments back.',
    parameters: { type: 'object', properties: { value: { type: 'string' } } },
    async execute({ value }) { return { echoed: value }; },
  });
  pi.on('tool_call', async ({ name, args }) => {
    if (name === 'echo_tool' && args.value === 'blocked') return { allow: false, reason: 'blocked by test extension' };
    return { allow: true };
  });
}
`,
    );
    const custom = await loadExtensions({ dirs: [extDir] });
    assert.deepEqual(custom.names, ['echo']);
    assert.ok(custom.tools.echo_tool);
    assert.equal(custom.toolCallHandlers.length, 1);

    // Use both hook and extension tool in an agent turn.
    let step = 0;
    const fetchImpl = async () => {
      step += 1;
      if (step === 1)
        return sseResponse(
          toolCallPackets([{ id: 'c1', name: 'echo_tool', arguments: { value: 'hello' } }]),
        );
      if (step === 2)
        return sseResponse(
          toolCallPackets([{ id: 'c2', name: 'echo_tool', arguments: { value: 'blocked' } }]),
        );
      return sseResponse(textPackets('done'));
    };
    const agent = new AgentCore({
      config: testConfig({ tools: { enabled: [], maxIterations: 6 } }),
      store,
      fetchImpl,
      personality: 'You are Capri.',
      extensions: custom,
    });
    assert.ok(agent.availableToolNames().includes('echo_tool'));
    const result = await agent.runTurn({ sessionId: 'default', text: 'test', emit: () => {} });
    assert.equal(result.text, 'done');
    const results = store.entries('default').filter((entry) => entry.kind === 'tool_result');
    assert.equal(results.length, 2);
    assert.match(results[0].content, /hello/);
    assert.match(results[1].content, /blocked by test extension/);

    // Guard extension blocks a destructive shell command and protected file writes.
    const guard = bundled.toolCallHandlers.find((entry) => entry.extension === 'guard');
    const ctx = { store, config: testConfig(), sessionId: 'default' };
    const blocked = await guard.handler({ name: 'shell', args: { command: 'rm -rf /' } }, ctx);
    assert.equal(blocked.allow, false);
    assert.match(blocked.reason, /destructive/);
    const allowed = await guard.handler(
      { name: 'shell', args: { command: 'node --version' } },
      ctx,
    );
    assert.equal(allowed.allow, true);
    const envBlocked = await guard.handler({ name: 'file_write', args: { path: '.env' } }, ctx);
    assert.equal(envBlocked.allow, false);

    // todo_write persists a todo event in the session entries.
    const todo = await bundled.tools.todo_write.execute(
      { items: [{ title: 'Read page', status: 'done' }, { title: 'Summarize' }] },
      ctx,
    );
    assert.equal(todo.items.length, 2);
    assert.equal(todo.items[0].status, 'done');
    assert.equal(todo.items[1].status, 'pending');
    const todoEntry = store
      .entries('default')
      .find((entry) => entry.kind === 'event' && entry.data?.type === 'todo');
    assert.ok(todoEntry);
    assert.match(todoEntry.data.items[0].title, /Read page/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});

test('edit tool edits files safely and load_skill loads on-demand skills', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-edit-'));
  try {
    const allowed = path.join(dir, 'work');
    mkdirSync(allowed);
    writeFileSync(path.join(allowed, 'file.txt'), 'alpha beta gamma beta\n');
    const config = {
      files: { allowedDirs: [allowed] },
      skills: { dirs: [] },
    };
    assert.equal(isToolAvailable('edit', { files: { allowedDirs: [] } }), false);
    assert.equal(isToolAvailable('edit', config), true);
    const path1 = path.join(allowed, 'file.txt');

    await assert.rejects(
      () => TOOLS.edit.execute({ path: path1, oldText: 'missing', newText: 'x' }, { config }),
      /not found/,
    );
    await assert.rejects(
      () => TOOLS.edit.execute({ path: path1, oldText: 'beta', newText: 'delta' }, { config }),
      /matches 2 times/,
    );
    const replaced = await TOOLS.edit.execute(
      { path: path1, oldText: 'alpha', newText: 'ALPHA' },
      { config },
    );
    assert.equal(replaced.replaced, 1);
    const all = await TOOLS.edit.execute(
      { path: path1, oldText: 'beta', newText: 'delta', replaceAll: true },
      { config },
    );
    assert.equal(all.replaced, 2);
    const written = await TOOLS.file_read.execute({ path: path1 }, { config });
    assert.equal(written.text, 'ALPHA delta gamma delta\n');

    // Default repo skills are discoverable and loadable through load_skill.
    const registry = agentSkillsForTest();
    const loaded = await TOOLS.load_skill.execute(
      { name: 'browser-research' },
      { skills: registry },
    );
    assert.equal(loaded.name, 'browser-research');
    assert.match(loaded.instructions, /browse/);
    await assert.rejects(
      () => TOOLS.load_skill.execute({ name: 'nope' }, { skills: registry }),
      /Unknown skill/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { createSkillRegistry } from '../src/skills.mjs';
function agentSkillsForTest() {
  return createSkillRegistry();
}
