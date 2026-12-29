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
  const shot = await captureScreen({ platform: 'win32', exec, shellBin: process.execPath });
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
      }),
    /desktop app/i,
  );
});
