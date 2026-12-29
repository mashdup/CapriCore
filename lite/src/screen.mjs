// SPDX-License-Identifier: GPL-3.0-only
// Screen capture for Capri's "sight": captures the desktop and returns a data URL.
// Uses the desktop shell binary (`--capture-screen <file>`) when available, with
// native fallbacks on macOS/Linux.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * @param {{platform?: string, exec?: Function, shellBin?: string}} options
 */
export async function captureScreen({
  platform = process.platform,
  exec = run,
  shellBin = process.env.CAPRI_LITE_SHELL_BIN,
  captureUrl = process.env.CAPRI_LITE_CAPTURE_URL,
  captureToken = process.env.CAPRI_LITE_CAPTURE_TOKEN,
  fetchImpl = fetch,
} = {}) {
  // Preferred: capture inside the running desktop app (toggles capture affinity so
  // Capri's windows are excluded without hiding/flashing them).
  if (captureUrl) {
    try {
      const response = await fetchImpl(captureUrl, {
        method: 'GET',
        headers: captureToken ? { 'x-capri-capture-token': captureToken } : {},
        signal: AbortSignal.timeout(15000),
      });
      if (response.ok) {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length) {
          const mime =
            (response.headers.get('content-type') ?? 'image/jpeg').split(';')[0].trim() ||
            'image/jpeg';
          return {
            dataUrl: `data:${mime};base64,${buffer.toString('base64')}`,
            width: null,
            height: null,
            mime,
            source: 'screen',
          };
        }
      }
    } catch {
      // Fall back to the shell binary or platform capture tools.
    }
  }

  if (shellBin && existsSync(shellBin)) {
    const dir = mkdtempSync(path.join(tmpdir(), 'capri-screen-'));
    const file = path.join(dir, 'screen.jpg');
    try {
      await exec(shellBin, ['--capture-screen', file], { timeout: 15000, windowsHide: true });
      const buffer = readFileSync(file);
      if (!buffer.length) throw new Error('Screen capture returned no image.');
      return {
        dataUrl: `data:image/jpeg;base64,${buffer.toString('base64')}`,
        width: null,
        height: null,
        mime: 'image/jpeg',
        source: 'screen',
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  if (platform === 'darwin' || platform === 'linux') {
    const dir = mkdtempSync(path.join(tmpdir(), 'capri-screen-'));
    const file = path.join(dir, 'screen.png');
    try {
      if (platform === 'darwin') {
        await exec('screencapture', ['-x', '-t', 'png', file], { timeout: 15000 });
      } else {
        const tools = [
          ['grim', [file]],
          ['import', ['-window', 'root', file]],
          ['gnome-screenshot', ['-f', file]],
        ];
        let captured = false;
        for (const [command, args] of tools) {
          try {
            await exec(command, args, { timeout: 15000 });
            captured = true;
            break;
          } catch {
            // Try the next capture tool.
          }
        }
        if (!captured)
          throw new Error(
            'No screen capture tool found (install grim, ImageMagick or gnome-screenshot).',
          );
      }
      const buffer = readFileSync(file);
      return {
        dataUrl: `data:image/png;base64,${buffer.toString('base64')}`,
        width: null,
        height: null,
        mime: 'image/png',
        source: 'screen',
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  throw new Error(
    'Screen capture is available in the desktop app (or on macOS/Linux with a capture tool).',
  );
}
