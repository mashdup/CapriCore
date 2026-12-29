// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { captureScreen } from '../src/screen.mjs';

test('captureScreen uses the desktop shell binary when available', async () => {
  let called = null;
  const exec = async (command, args) => {
    called = { command, args };
    writeFileSync(args[1], Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  };
  const shot = await captureScreen({
    platform: 'win32',
    exec,
    shellBin: process.execPath,
    captureUrl: '',
  });
  assert.ok(called);
  assert.equal(called.args[0], '--capture-screen');
  assert.equal(shot.mime, 'image/jpeg');
  assert.match(shot.dataUrl, /^data:image\/jpeg;base64,/);
});

test('captureScreen reports a clear error without a capture path', async () => {
  await assert.rejects(
    () =>
      captureScreen({
        platform: 'win32',
        exec: async () => {},
        shellBin: '/definitely/missing/capri-lite',
        captureUrl: '',
      }),
    /desktop app/i,
  );
});

test('captureScreen prefers the in-app capture endpoint', async () => {
  let request = null;
  const fetchImpl = async (url, options) => {
    request = { url, options };
    return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
    });
  };
  const shot = await captureScreen({
    platform: 'win32',
    exec: async () => {
      throw new Error('shell binary should not be used');
    },
    shellBin: process.execPath,
    captureUrl: 'http://127.0.0.1:9999/capture',
    captureToken: 'secret-token',
    fetchImpl,
  });
  assert.equal(request.url, 'http://127.0.0.1:9999/capture');
  assert.equal(request.options.headers['x-capri-capture-token'], 'secret-token');
  assert.equal(shot.mime, 'image/jpeg');
  assert.match(shot.dataUrl, /^data:image\/jpeg;base64,/);
});
