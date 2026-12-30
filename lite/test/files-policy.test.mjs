// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  authorizePath,
  canonicalPath,
  classifyFileAccess,
  expandDir,
  isBlockedPath,
  pathInside,
} from '../src/files-policy.mjs';
import { Store } from '../src/store/db.mjs';
import { AgentCore } from '../src/agent/core.mjs';

test('pathInside is boundary-safe', () => {
  assert.equal(pathInside('/tmp/foo', '/tmp/foo'), true);
  assert.equal(pathInside('/tmp/foo/bar', '/tmp/foo'), true);
  assert.equal(pathInside('/tmp/foobar', '/tmp/foo'), false);
  assert.equal(pathInside('/tmp/other', '/tmp/foo'), false);
});

test('classifyFileAccess: blacklist wins, empty whitelist allows all, non-empty asks approval', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'capri-lite-policy-'));
  try {
    const allowed = path.join(root, 'allowed');
    const blocked = path.join(root, 'secret');
    const outside = path.join(root, 'outside');
    mkdirSync(allowed);
    mkdirSync(blocked);
    mkdirSync(outside);
    writeFileSync(path.join(root, 'root.txt'), 'root');
    writeFileSync(path.join(outside, 'file.txt'), 'outside');
    writeFileSync(path.join(blocked, 'key.txt'), 'key');

    // Empty whitelist: allow all except blocked.
    const open = { files: { allowedDirs: [], blockedDirs: [blocked] } };
    const openAccess = classifyFileAccess(open, path.join(outside, 'file.txt'));
    assert.equal(openAccess.status, 'allowed');
    assert.equal(openAccess.allowAll, true);
    const blockedAccess = classifyFileAccess(open, path.join(blocked, 'key.txt'));
    assert.equal(blockedAccess.status, 'blocked');
    assert.ok(blockedAccess.blockedBy);

    // Non-empty whitelist: inside allowed, blacklisted always blocked even under an allowed parent.
    const strict = { files: { allowedDirs: [root], blockedDirs: [blocked] } };
    assert.equal(classifyFileAccess(strict, path.join(allowed, 'x.txt')).status, 'allowed');
    assert.equal(classifyFileAccess(strict, path.join(blocked, 'key.txt')).status, 'blocked');

    // Blacklist wins even when a parent folder is whitelisted.
    const narrow = { files: { allowedDirs: [root], blockedDirs: [blocked] } };
    assert.equal(classifyFileAccess(narrow, path.join(blocked, 'key.txt')).status, 'blocked');
    assert.equal(isBlockedPath(narrow, path.join(blocked, 'key.txt')) !== null, true);

    // Outside a whitelist that excludes a sibling root.
    const onlyAllowed = { files: { allowedDirs: [allowed], blockedDirs: [] } };
    const outsideOnly = classifyFileAccess(onlyAllowed, path.join(outside, 'file.txt'));
    assert.equal(outsideOnly.status, 'needs_approval');
    assert.equal(outsideOnly.folder, outside);
    assert.equal(outsideOnly.canonical, canonicalPath(path.join(outside, 'file.txt')));
    // Directory requests suggest the directory itself as the approvable folder.
    assert.equal(
      classifyFileAccess(onlyAllowed, outside, { directory: true }).folder,
      canonicalPath(outside),
    );
    // Relative paths resolve against the first allowed folder, or dataDir when empty.
    assert.equal(
      classifyFileAccess(onlyAllowed, 'note.txt').target,
      path.join(allowed, 'note.txt'),
    );
    assert.equal(
      classifyFileAccess({ dataDir: root, files: { allowedDirs: [], blockedDirs: [] } }, 'note.txt')
        .target,
      path.join(root, 'note.txt'),
    );

    // Environment/~ expansion helpers.
    assert.equal(expandDir(root), path.resolve(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('authorizePath asks for approval and honors once/folder/deny/blocked', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'capri-lite-authz-'));
  try {
    const allowed = path.join(root, 'allowed');
    const outside = path.join(root, 'outside');
    const blocked = path.join(root, 'blocked');
    mkdirSync(allowed);
    mkdirSync(outside);
    mkdirSync(blocked);
    const config = { files: { allowedDirs: [allowed], blockedDirs: [blocked] } };
    const target = path.join(outside, 'data.txt');

    let seen = null;
    const allowedAccess = await authorizePath(config, target, {
      tool: 'file_read',
      mode: 'read',
      approve: async (request) => {
        seen = request;
        return 'once';
      },
    });
    assert.equal(allowedAccess.canonical, canonicalPath(target));
    assert.equal(seen.tool, 'file_read');
    assert.equal(seen.mode, 'read');
    assert.equal(seen.path, canonicalPath(target));
    assert.equal(seen.folder, outside);

    await assert.rejects(
      () => authorizePath(config, target, { tool: 'file_read', mode: 'read' }),
      /needs owner approval/,
    );
    await assert.rejects(
      () =>
        authorizePath(config, target, {
          tool: 'file_write',
          mode: 'write',
          approve: async () => 'deny',
        }),
      /Access denied by the owner/,
    );
    let asked = false;
    await assert.rejects(
      () =>
        authorizePath(config, path.join(blocked, 'x.txt'), {
          tool: 'file_read',
          mode: 'read',
          approve: async () => {
            asked = true;
            return 'once';
          },
        }),
      /blocked folder/,
    );
    assert.equal(asked, false);

    // Empty whitelist needs no approval at all.
    const openConfig = { files: { allowedDirs: [], blockedDirs: [blocked] } };
    let openAsked = false;
    await authorizePath(openConfig, target, {
      approve: async () => {
        openAsked = true;
        return 'deny';
      },
    });
    assert.equal(openAsked, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agent file tool approval flow passes request details and records results', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'capri-lite-approval-core-'));
  const store = new Store(path.join(root, 'data'));
  try {
    const allowed = path.join(root, 'allowed');
    const outside = path.join(root, 'outside');
    mkdirSync(allowed);
    mkdirSync(outside);
    const secretFile = path.join(outside, 'note.txt');
    writeFileSync(secretFile, 'top secret note');

    const encoder = new TextEncoder();
    const sse = (packets) =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const packet of packets)
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(packet)}\n\n`));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );

    async function run(decision) {
      let call = 0;
      const requests = [];
      const fetchImpl = async (_url, options) => {
        call += 1;
        const body = JSON.parse(options.body);
        if (call === 1) {
          return sse([
            {
              choices: [
                {
                  delta: {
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
        const toolResult = body.messages.find((message) => message.role === 'tool')?.content ?? '';
        return sse([
          { choices: [{ delta: { content: 'done' }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]);
      };
      const agent = new AgentCore({
        config: {
          llm: { baseUrl: 'http://mock.local/v1', model: 'mock', maxTokens: 256, timeoutMs: 5000 },
          character: { id: 'capri', name: 'Capri' },
          tools: { enabled: ['file_read'], maxIterations: 4 },
          files: { allowedDirs: [allowed], blockedDirs: [] },
          memory: { autoExtract: false },
          sessions: { autoTitle: false },
          dataDir: path.join(root, 'data'),
        },
        store,
        fetchImpl,
        personality: 'You are Capri.',
      });
      const events = [];
      const result = await agent.runTurn({
        sessionId: `session-${decision}`,
        text: 'read that note',
        emit: (event) => events.push(event),
        approve: async (request) => {
          requests.push(request);
          return decision;
        },
      });
      const toolDone = events.find((event) => event.type === 'tool' && event.status === 'done');
      return { result, requests, toolDone };
    }

    const once = await run('once');
    assert.equal(once.requests.length, 1);
    assert.equal(once.requests[0].tool, 'file_read');
    assert.equal(once.requests[0].path, canonicalPath(secretFile));
    assert.equal(once.requests[0].folder, canonicalPath(outside));
    assert.equal(once.toolDone.ok, true);

    const denied = await run('deny');
    assert.equal(denied.requests.length, 1);
    assert.equal(denied.toolDone.ok, false);
    const deniedResult = store
      .entries('session-deny')
      .find((entry) => entry.kind === 'tool_result');
    assert.match(deniedResult.content, /Access denied by the owner/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
