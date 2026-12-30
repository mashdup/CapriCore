// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createUnifiedDiff } from '../src/diff.mjs';
import { TOOLS, isToolAvailable } from '../src/agent/tools.mjs';
import { Store } from '../src/store/db.mjs';
import { AgentCore } from '../src/agent/core.mjs';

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

test('createUnifiedDiff reports hunks, additions and deletions', () => {
  const before = 'line one\nline two\nline three\nline four\nline five\n';
  const after = 'line one\nline 2\nline three\nline four\nline five\nline six\n';
  const change = createUnifiedDiff(before, after, { path: 'notes.txt' });
  assert.equal(change.additions, 2);
  assert.equal(change.deletions, 1);
  assert.match(change.diff, /^--- a\/notes\.txt\n\+\+\+ b\/notes\.txt\n@@/);
  assert.match(change.diff, /-line two/);
  assert.match(change.diff, /\+line 2/);
  assert.match(change.diff, /\+line six/);
  assert.equal(change.truncated, false);

  const same = createUnifiedDiff(before, before, { path: 'notes.txt' });
  assert.equal(same.diff, '');
  assert.equal(same.additions, 0);
  assert.equal(same.deletions, 0);

  const added = createUnifiedDiff('', 'fresh\nfile\n', { path: 'new.txt' });
  assert.equal(added.additions, 2);
  assert.equal(added.deletions, 0);
  assert.match(added.diff, /\+fresh/);
  assert.match(added.diff, /\+file/);

  const truncated = createUnifiedDiff(
    Array.from({ length: 50 }, (_, i) => `old ${i}`).join('\n'),
    Array.from({ length: 50 }, (_, i) => `new ${i}`).join('\n'),
    { path: 'big.txt', maxChars: 120 },
  );
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.diff.length <= 121);
});

test('file_write and edit return unified diffs and summaries', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-diff-'));
  try {
    const allowed = path.join(dir, 'work');
    mkdirSync(allowed);
    const config = { files: { allowedDirs: [allowed] } };
    const file = path.join(allowed, 'hello.txt');
    assert.equal(isToolAvailable('edit', config), true);

    const created = await TOOLS.file_write.execute(
      { path: file, content: 'hello\nworld\n' },
      { config },
    );
    assert.equal(created.created, true);
    assert.equal(created.additions, 2);
    assert.equal(created.deletions, 0);
    assert.match(created.diff, /\+hello/);
    assert.match(created.diff, /\+world/);

    const overwritten = await TOOLS.file_write.execute(
      { path: file, content: 'hello\nthere\n' },
      { config },
    );
    assert.equal(overwritten.created, false);
    assert.equal(overwritten.additions, 1);
    assert.equal(overwritten.deletions, 1);
    assert.match(overwritten.diff, /-world/);
    assert.match(overwritten.diff, /\+there/);

    const edited = await TOOLS.edit.execute(
      { path: file, oldText: 'there', newText: 'friend' },
      { config },
    );
    assert.equal(edited.replaced, 1);
    assert.equal(edited.additions, 1);
    assert.equal(edited.deletions, 1);
    assert.match(edited.diff, /-there/);
    assert.match(edited.diff, /\+friend/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tool diff metadata streams in tool events and persists in entries', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-diff-agent-'));
  const store = new Store(dir);
  try {
    const allowed = path.join(dir, 'work');
    mkdirSync(allowed);
    const file = path.join(allowed, 'code.js');
    writeFileSync(file, 'const answer = 41;\n');
    let call = 0;
    const fetchImpl = async () => {
      call += 1;
      if (call === 1) {
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  content: 'Fixing that number.',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'edit_1',
                      function: {
                        name: 'edit',
                        arguments: JSON.stringify({
                          path: file,
                          oldText: '41',
                          newText: '42',
                        }),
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
      return sseResponse([
        { choices: [{ delta: { content: 'Updated code.js to 42.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };
    const agent = new AgentCore({
      config: {
        llm: { baseUrl: 'http://mock.local/v1', model: 'mock', maxTokens: 256, timeoutMs: 5000 },
        character: { id: 'capri', name: 'Capri' },
        tools: { enabled: ['edit'], maxIterations: 4 },
        files: { allowedDirs: [allowed] },
        memory: { autoExtract: false },
        sessions: { autoTitle: false },
      },
      store,
      fetchImpl,
      personality: 'You are Capri.',
    });
    const events = [];
    const result = await agent.runTurn({
      sessionId: 'default',
      text: 'fix it',
      emit: (event) => events.push(event),
    });
    assert.equal(result.text, 'Updated code.js to 42.');
    const toolDone = events.find((event) => event.type === 'tool' && event.status === 'done');
    assert.equal(toolDone.ok, true);
    assert.equal(toolDone.file, 'code.js');
    assert.equal(toolDone.additions, 1);
    assert.equal(toolDone.deletions, 1);
    assert.match(toolDone.diff, /-const answer = 41;/);
    assert.match(toolDone.diff, /\+const answer = 42;/);

    const stored = store.entries('default').find((entry) => entry.kind === 'tool_result');
    const parsed = JSON.parse(stored.content);
    assert.match(parsed.diff, /\+const answer = 42;/);
    assert.equal(parsed.additions, 1);
    assert.equal(parsed.deletions, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
