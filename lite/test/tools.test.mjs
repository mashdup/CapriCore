// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  evaluateExpression,
  parseDuckDuckGoHtml,
  resolveScopedPath,
  TOOLS,
  isToolAvailable,
  openAiTools,
} from '../src/agent/tools.mjs';

test('calculator evaluates arithmetic, functions and constants', () => {
  assert.equal(evaluateExpression('1 + 2 * 3'), 7);
  assert.equal(evaluateExpression('(1 + 2) * 3'), 9);
  assert.equal(evaluateExpression('2 ^ 3 ^ 2'), 512);
  assert.equal(evaluateExpression('-2 ^ 2'), -4);
  assert.equal(evaluateExpression('sqrt(16) + abs(-3)'), 7);
  assert.equal(evaluateExpression('min(4, 9, 2)'), 2);
  assert.ok(Math.abs(evaluateExpression('sin(pi / 2)') - 1) < 1e-9);
  assert.ok(Math.abs(evaluateExpression('log(1000)') - 3) < 1e-9);
  assert.throws(() => evaluateExpression('1 / 0'), /Division by zero/);
  assert.throws(() => evaluateExpression('nope(2)'), /Unknown name/);
  assert.throws(() => evaluateExpression('1 +'), /end of expression/i);
  assert.throws(() => evaluateExpression('1 & 2'), /Unexpected character/);
});

test('web search HTML parser decodes DuckDuckGo redirect links', () => {
  const html = `
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&rut=x">Example <b>Page</b></a>
    <a class="result__snippet" href="#">A short snippet about the page.</a>
    <a class="result__a" href="//duckduckgo.com/y.js?ad_domain=evil">Ad</a>
  `;
  const results = parseDuckDuckGoHtml(html, 5);
  assert.equal(results.length, 1);
  assert.equal(results[0].url, 'https://example.com/page');
  assert.equal(results[0].title, 'Example Page');
  assert.match(results[0].snippet, /short snippet/);
});

test('web_search falls back to the instant answer API', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('html.duckduckgo.com')) return new Response('', { status: 202 });
    return new Response(
      JSON.stringify({
        AbstractText: 'Cyberpunk 2077 is a role-playing game.',
        AbstractURL: 'https://example.com/cyberpunk',
        RelatedTopics: [{ Text: 'Night City', FirstURL: 'https://example.com/night-city' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    const outcome = await TOOLS.web_search.execute({ query: 'cyberpunk 2077', maxResults: 3 }, {});
    assert.ok(outcome.results.length >= 2);
    assert.equal(outcome.results[0].url, 'https://example.com/cyberpunk');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('file tools stay inside allowed folders', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'capri-lite-files-'));
  const allowed = path.join(root, 'allowed');
  const outside = path.join(root, 'outside.txt');
  mkdirSync(allowed);
  writeFileSync(outside, 'secret');
  const config = { files: { allowedDirs: [allowed] } };
  try {
    const written = await TOOLS.file_write.execute(
      { path: 'notes/todo.txt', content: 'hello world' },
      { config },
    );
    assert.ok(written.path.startsWith(allowed));
    const read = await TOOLS.file_read.execute({ path: 'notes/todo.txt' }, { config });
    assert.equal(read.text, 'hello world');
    const listed = await TOOLS.file_list.execute({ path: '.' }, { config });
    assert.ok(listed.entries.some((entry) => entry.name === 'notes'));

    // With a whitelist set, paths outside it need approval; without a handler they fail.
    await assert.rejects(
      () => TOOLS.file_read.execute({ path: outside }, { config }),
      /needs owner approval/,
    );
    await assert.rejects(
      () => TOOLS.file_read.execute({ path: '../outside.txt' }, { config }),
      /needs owner approval/,
    );
    // An approval callback can allow once.
    const approved = await TOOLS.file_read.execute(
      { path: outside },
      { config, approve: async () => 'once' },
    );
    assert.equal(approved.text, 'secret');
    // Denied approval fails.
    await assert.rejects(
      () => TOOLS.file_read.execute({ path: outside }, { config, approve: async () => 'deny' }),
      /Access denied by the owner/,
    );

    // Empty whitelist allows all folders except blocked ones.
    const openConfig = { files: { allowedDirs: [], blockedDirs: [] } };
    assert.equal(isToolAvailable('file_read', openConfig), true);
    assert.equal(isToolAvailable('file_read', config), true);
    assert.equal(openAiTools(['file_read', 'calculator'], openConfig).length, 2);
    const outsideRead = await TOOLS.file_read.execute({ path: outside }, { config: openConfig });
    assert.equal(outsideRead.text, 'secret');

    // Blocked folders win over both allow-all and whitelist.
    const blockedConfig = {
      files: { allowedDirs: [allowed], blockedDirs: [allowed] },
    };
    await assert.rejects(
      () => TOOLS.file_read.execute({ path: 'notes/todo.txt' }, { config: blockedConfig }),
      /blocked folder/,
    );
    // Blocked entries are hidden from listings.
    const hiddenConfig = { files: { allowedDirs: [], blockedDirs: [path.join(root, 'allowed')] } };
    const rootList = await TOOLS.file_list.execute({ path: root }, { config: hiddenConfig });
    assert.ok(!rootList.entries.some((entry) => entry.name === 'allowed'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveScopedPath allows all when the whitelist is empty and blocks the blacklist', () => {
  const allowed = resolveScopedPath(
    { dataDir: tmpdir(), files: { allowedDirs: [], blockedDirs: [] } },
    'x.txt',
  );
  assert.equal(allowed, path.join(tmpdir(), 'x.txt'));
  assert.throws(
    () =>
      resolveScopedPath(
        { dataDir: tmpdir(), files: { allowedDirs: [tmpdir()], blockedDirs: [] } },
        path.join(tmpdir(), '..', 'escape.txt'),
      ),
    /outside the allowed folders/,
  );
  assert.throws(
    () =>
      resolveScopedPath(
        { files: { allowedDirs: [], blockedDirs: [tmpdir()] } },
        path.join(tmpdir(), 'secret.txt'),
      ),
    /blocked folder/,
  );
});

test('shell tool enforces allowed prefixes and runs commands', async () => {
  assert.equal(isToolAvailable('shell', {}), true);
  const config = { shell: { allowedCommands: ['echo'] } };
  await assert.rejects(
    () => TOOLS.shell.execute({ command: 'whoami' }, { config }),
    /not allowed/i,
  );

  const outcome = await TOOLS.shell.execute({ command: 'echo hello-shell' }, { config });
  assert.equal(outcome.exitCode, 0);
  assert.match(outcome.stdout, /hello-shell/);
});
