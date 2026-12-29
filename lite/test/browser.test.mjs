// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  normalizeBrowserUrl,
  normalizeActions,
  resolveBrowser,
  isBrowserAvailable,
} from '../src/browser.mjs';
import { TOOLS, isToolAvailable, openAiTools } from '../src/agent/tools.mjs';

function makeFakeBrowser() {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-browser-'));
  const script = path.join(dir, 'fake-browser.cjs');
  const log = path.join(dir, 'argv.json');
  const markdown = '# Example Page\n\n' + 'Some readable words. '.repeat(40);
  const source = `
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(argv));
const cmd = argv[0];
const url = argv[argv.length - 1];
if (/fake-error/.test(url)) {
  process.stderr.write('blood-browser: page 1: dns_failed: no address found\\n');
  process.stdout.write(JSON.stringify({ error: { code: 'dns_failed', message: 'no address found' } }));
  process.exit(4);
}
if (/fake-fail/.test(url)) {
  process.stderr.write('boom failure\\n');
  process.exit(1);
}
const base = { url: 'https://example.com/', status: 200, title: 'Example', notes: [], request_id: '1' };
if (cmd === 'render') {
  process.stdout.write(JSON.stringify({
    ...base,
    data: {
      markdown: ${JSON.stringify(markdown)},
      data: [
        { text: 'Link A', url: 'https://example.com/a' },
        { text: 'Link A again', url: 'https://example.com/a' },
        { text: 'Other', url: 'https://example.com/b' },
        { text: 'Bad', url: 'javascript:alert(1)' },
      ],
    },
  }));
} else if (cmd === 'screenshot') {
  process.stdout.write(JSON.stringify({
    ...base,
    content_type: argv.includes('jpeg') ? 'image/jpeg' : 'image/png',
    width: 64,
    height: 32,
    base64: 'iVBORw0KGgo=',
  }));
} else if (cmd === 'extract') {
  process.stdout.write(JSON.stringify({ ...base, data: { heading: 'Example', items: ['a', 'b'] } }));
} else if (cmd === 'eval') {
  process.stdout.write(JSON.stringify({ ...base, data: { count: 3 } }));
} else {
  process.stderr.write('unknown command ' + cmd + '\\n');
  process.exit(2);
}
`;
  writeFileSync(script, source);
  return {
    dir,
    script,
    log,
    argv() {
      return JSON.parse(readFileSync(log, 'utf8'));
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('browser URL normalisation allows only http and https', () => {
  assert.equal(normalizeBrowserUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeBrowserUrl('http://localhost:3000/x'), 'http://localhost:3000/x');
  assert.equal(normalizeBrowserUrl('localhost:8080/app'), 'https://localhost:8080/app');
  assert.equal(normalizeBrowserUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.throws(() => normalizeBrowserUrl('file:///C:/Windows/win.ini'), /http and https/);
  assert.throws(() => normalizeBrowserUrl('javascript:alert(1)'), /http and https/);
  assert.throws(() => normalizeBrowserUrl('data:text/html,<h1>x</h1>'), /http and https/);
  assert.throws(() => normalizeBrowserUrl(''), /required/);
  assert.throws(() => normalizeBrowserUrl('https://example.com/' + 'a'.repeat(2100)), /too long/);
});

test('browser action list validation', () => {
  assert.equal(normalizeActions(undefined), null);
  assert.equal(normalizeActions([]), '[]');
  assert.equal(
    normalizeActions([{ click: 'button' }, { type: 'input', text: 'Ada' }]),
    '[{"click":"button"},{"type":"input","text":"Ada"}]',
  );
  assert.throws(() => normalizeActions('click'), /array/);
  assert.throws(() => normalizeActions([{ hack: 'x' }]), /unsupported action keys/);
  assert.throws(() => normalizeActions([{ fill: '#q', value: 'x' }]), /unsupported action keys/);
  assert.throws(() => normalizeActions([{ type: 'input' }]), /needs a text field/);
  assert.throws(() => normalizeActions([{ select: '#s' }]), /needs a value field/);
  assert.throws(() => normalizeActions([{ scroll: { x: 0, y: 0 } }]), /nonzero/);
  assert.throws(() => normalizeActions([{ click: 'a', hover: 'b' }]), /exactly one action key/);
  assert.throws(
    () => normalizeActions(Array.from({ length: 21 }, () => ({ click: 'a' }))),
    /Too many/,
  );
});

test('browse tool reads markdown, links, truncates and passes page options', async () => {
  const fake = makeFakeBrowser();
  const config = {
    browser: { binary: fake.script, timeoutMs: 15000, maxChars: 6000, cookieJar: true },
    dataDir: fake.dir,
  };
  try {
    assert.equal(isBrowserAvailable(config), true);
    const outcome = await TOOLS.browse.execute(
      {
        url: 'example.com',
        actions: [{ click: 'button' }, { type: 'input', text: 'Ada' }],
        waitFor: '#out',
        maxChars: 400,
      },
      { config },
    );
    assert.equal(outcome.title, 'Example');
    assert.equal(outcome.url, 'https://example.com/');
    assert.equal(outcome.markdown.length, 400);
    assert.equal(outcome.truncated, true);
    assert.match(outcome.markdown, /^# Example Page/);
    // Duplicate URLs collapse and non-http links are dropped.
    assert.deepEqual(outcome.links, [
      { text: 'Link A', url: 'https://example.com/a' },
      { text: 'Other', url: 'https://example.com/b' },
    ]);
    const argv = fake.argv();
    assert.equal(argv[0], 'render');
    assert.ok(argv.includes('--json'));
    assert.deepEqual(argv.slice(argv.indexOf('--outputs'), argv.indexOf('--outputs') + 2), [
      '--outputs',
      'markdown,data',
    ]);
    assert.deepEqual(argv.slice(argv.indexOf('--wait-for'), argv.indexOf('--wait-for') + 2), [
      '--wait-for',
      '#out',
    ]);
    assert.equal(
      argv[argv.indexOf('--actions') + 1],
      '[{"click":"button"},{"type":"input","text":"Ada"}]',
    );
    assert.ok(argv[argv.indexOf('--cookie-jar') + 1].endsWith('browser-cookies.json'));
    assert.ok(Number(argv[argv.indexOf('--timeout-ms') + 1]) > 0);
    assert.equal(argv[argv.length - 1], 'https://example.com/');
  } finally {
    fake.cleanup();
  }
});

test('browse_screenshot returns a viewable image and format/fullPage flags', async () => {
  const fake = makeFakeBrowser();
  const config = {
    browser: { binary: fake.script, cookieJar: false },
    dataDir: fake.dir,
  };
  try {
    const outcome = await TOOLS.browse_screenshot.execute(
      { url: 'example.com', fullPage: true, format: 'jpeg' },
      { config },
    );
    assert.match(outcome.imageDataUrl, /^data:image\/jpeg;base64,iVBORw0KGgo=$/);
    assert.match(outcome.imageLabel, /Screenshot of the web page https:\/\/example\.com\//);
    assert.equal(outcome.width, 64);
    assert.equal(outcome.height, 32);
    assert.equal(outcome.imageDataUrl.startsWith('data:'), true);
    const argv = fake.argv();
    assert.equal(argv[0], 'screenshot');
    assert.ok(argv.includes('--full-page'));
    assert.equal(argv[argv.indexOf('--format') + 1], 'jpeg');
    assert.ok(!argv.includes('--cookie-jar'));
  } finally {
    fake.cleanup();
  }
});

test('browse_extract and browse_eval return structured data', async () => {
  const fake = makeFakeBrowser();
  const config = { browser: { binary: fake.script }, dataDir: fake.dir };
  try {
    const extracted = await TOOLS.browse_extract.execute(
      { url: 'example.com', spec: { heading: 'h1', items: { selector: 'li', all: true } } },
      { config },
    );
    assert.deepEqual(extracted.data, { heading: 'Example', items: ['a', 'b'] });
    const extractArgv = fake.argv();
    assert.equal(extractArgv[0], 'extract');
    assert.equal(
      extractArgv[extractArgv.indexOf('--spec') + 1],
      '{"heading":"h1","items":{"selector":"li","all":true}}',
    );
    await assert.rejects(
      () => TOOLS.browse_extract.execute({ url: 'example.com', spec: ['bad'] }, { config }),
      /spec must be a JSON object/,
    );

    const evaluated = await TOOLS.browse_eval.execute(
      { url: 'example.com', script: 'document.querySelectorAll("li").length' },
      { config },
    );
    assert.deepEqual(evaluated.data, { count: 3 });
    const evalArgv = fake.argv();
    assert.equal(evalArgv[0], 'eval');
    assert.equal(
      evalArgv[evalArgv.indexOf('--script') + 1],
      'document.querySelectorAll("li").length',
    );
    await assert.rejects(
      () => TOOLS.browse_eval.execute({ url: 'example.com', script: '  ' }, { config }),
      /script is required/,
    );
  } finally {
    fake.cleanup();
  }
});

test('browse reports browser errors clearly', async () => {
  const fake = makeFakeBrowser();
  const config = { browser: { binary: fake.script, cookieJar: false }, dataDir: fake.dir };
  try {
    await assert.rejects(
      () => TOOLS.browse.execute({ url: 'https://fake-error.test/' }, { config }),
      /dns_failed/,
    );
    await assert.rejects(
      () => TOOLS.browse.execute({ url: 'https://fake-fail.test/' }, { config }),
      /Browser failed:.*boom failure/,
    );
    await assert.rejects(
      () => TOOLS.browse.execute({ url: 'file:///etc/passwd' }, { config }),
      /http and https/,
    );
  } finally {
    fake.cleanup();
  }
});

test('browse tools are unavailable when Blood Browser cannot be found', () => {
  const missing = {
    browser: { binary: path.join(tmpdir(), 'definitely-missing-blood-browser.exe') },
  };
  assert.equal(resolveBrowser(missing), null);
  assert.equal(isToolAvailable('browse', missing), false);
  assert.equal(isToolAvailable('browse_screenshot', missing), false);
  assert.equal(isToolAvailable('browse_extract', missing), false);
  assert.equal(isToolAvailable('browse_eval', missing), false);
  const names = openAiTools(['browse', 'calculator'], missing).map((tool) => tool.function.name);
  assert.deepEqual(names, ['calculator']);
  assert.equal(isToolAvailable('browse', {}), resolveBrowser({}) !== null);
});
