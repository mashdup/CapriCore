// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyConfigPatch, saveLocalOverrides } from '../src/config.mjs';

function baseConfig() {
  return {
    llm: { baseUrl: 'http://alfie.local:8080/v1', model: 'old-model', apiKey: 'secret' },
    stt: { baseUrl: 'http://alfie.local:8007/v1', model: '', language: '' },
    tts: { baseUrl: 'http://alfie.local:8090/v1', voice: 'capri', format: 'wav' },
  };
}

test('applyConfigPatch updates valid fields in place', () => {
  const config = baseConfig();
  const applied = applyConfigPatch(config, {
    llm: { model: 'new-model', baseUrl: 'http://alfie.local:9000/v1/' },
    tts: { voice: 'capri', format: 'pcm' },
  });
  assert.equal(config.llm.model, 'new-model');
  assert.equal(config.llm.baseUrl, 'http://alfie.local:9000/v1');
  assert.equal(config.tts.format, 'pcm');
  assert.deepEqual(applied, {
    llm: { baseUrl: 'http://alfie.local:9000/v1', model: 'new-model' },
    tts: { format: 'pcm', voice: 'capri' },
  });
  // API keys are never part of a patch and stay untouched.
  assert.equal(config.llm.apiKey, 'secret');
});

test('applyConfigPatch rejects invalid values', () => {
  const config = baseConfig();
  assert.throws(() => applyConfigPatch(config, { llm: { baseUrl: 'ftp://bad' } }), /http or https/);
  assert.throws(() => applyConfigPatch(config, { llm: { model: '   ' } }), /1–200 characters/);
  assert.throws(
    () => applyConfigPatch(config, { tts: { format: 'exe' } }),
    /Unsupported TTS format/,
  );
  // Nothing was mutated by the failed patches.
  assert.equal(config.llm.model, 'old-model');
  assert.equal(config.tts.format, 'wav');
});

test('saveLocalOverrides merges into the local file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-config-'));
  const file = path.join(dir, 'capri.lite.local.json');
  try {
    saveLocalOverrides({ llm: { model: 'a' } }, { file });
    saveLocalOverrides({ llm: { model: 'b' }, tts: { voice: 'capri' } }, { file });
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(saved, { llm: { model: 'b' }, tts: { voice: 'capri' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyConfigPatch updates tools.enabled with validation', () => {
  const config = { tools: { enabled: ['remember'] } };
  const applied = applyConfigPatch(config, {
    tools: { enabled: ['remember', 'calculator', 'bad name!', 'calculator'] },
  });
  assert.deepEqual(config.tools.enabled, ['remember', 'calculator']);
  assert.deepEqual(applied.tools.enabled, ['remember', 'calculator']);
});

test('API keys and embeddings config are editable and never returned raw', async () => {
  const { publicConfig } = await import('../src/config.mjs');
  const config = {
    server: { host: '127.0.0.1', port: 8765 },
    llm: { baseUrl: 'http://x/v1', model: 'm', apiKey: 'secret-llm' },
    stt: { baseUrl: 'http://x/v1', model: '', language: '', apiKey: '' },
    tts: { baseUrl: 'http://x/v1', voice: 'capri', format: 'wav', apiKey: '' },
    embeddings: { baseUrl: '', model: '', apiKey: '' },
    character: { id: 'capri', name: 'Capri' },
    tools: { enabled: [] },
    files: { allowedDirs: [] },
    shell: { cwd: '' },
    memory: { autoExtract: true },
    context: {},
  };
  const applied = applyConfigPatch(config, {
    llm: { apiKey: 'new-llm-key' },
    stt: { apiKey: 'stt-key', language: 'en' },
    tts: { apiKey: 'tts-key' },
    embeddings: { baseUrl: 'http://embed/v1/', model: 'embed-1', apiKey: 'embed-key' },
  });
  assert.equal(config.llm.apiKey, 'new-llm-key');
  assert.equal(config.stt.apiKey, 'stt-key');
  assert.equal(config.tts.apiKey, 'tts-key');
  assert.equal(config.embeddings.baseUrl, 'http://embed/v1');
  assert.equal(applied.embeddings.model, 'embed-1');

  const pub = publicConfig(config);
  assert.equal(pub.llm.hasApiKey, true);
  assert.equal(pub.embeddings.hasApiKey, true);
  assert.equal(pub.embeddings.configured, true);
  assert.ok(!JSON.stringify(pub).includes('new-llm-key'));
  assert.ok(!JSON.stringify(pub).includes('embed-key'));

  assert.throws(() => applyConfigPatch(config, { llm: { apiKey: 'x'.repeat(600) } }), /too long/);
});

test('applyConfigPatch toggles sessions.autoTitle', () => {
  const config = { sessions: { autoTitle: true } };
  applyConfigPatch(config, { sessions: { autoTitle: false } });
  assert.equal(config.sessions.autoTitle, false);
  applyConfigPatch(config, { sessions: { autoTitle: true } });
  assert.equal(config.sessions.autoTitle, true);
});

test('applyConfigPatch validates avatar and initiative settings', () => {
  const config = {
    ...baseConfig(),
    avatar: { interaction: true, tapGapSeconds: 10 },
    initiative: {
      enabled: false,
      hourlyLimit: 10,
      minIdleSeconds: 60,
      spontaneous: true,
      screenComments: true,
      quietHoursEnabled: true,
      quietStart: 23,
      quietEnd: 9,
      roam: false,
      roamIntervalSeconds: 120,
    },
  };
  const applied = applyConfigPatch(config, {
    avatar: { interaction: false, tapGapSeconds: '7' },
    initiative: {
      enabled: true,
      hourlyLimit: '20',
      quietStart: '22',
      roam: true,
      roamIntervalSeconds: '90',
      screenComments: false,
    },
  });
  assert.equal(config.avatar.interaction, false);
  assert.equal(config.avatar.tapGapSeconds, 7);
  assert.equal(config.initiative.enabled, true);
  assert.equal(config.initiative.hourlyLimit, 20);
  assert.equal(config.initiative.quietStart, 22);
  assert.equal(config.initiative.roam, true);
  assert.equal(config.initiative.roamIntervalSeconds, 90);
  assert.equal(config.initiative.screenComments, false);
  assert.equal(applied.initiative.enabled, true);

  assert.throws(() => applyConfigPatch(config, { avatar: { tapGapSeconds: 0 } }), /1–15 seconds/);
  assert.throws(() => applyConfigPatch(config, { initiative: { hourlyLimit: 0 } }), /1–120/);
  assert.throws(
    () => applyConfigPatch(config, { initiative: { roamIntervalSeconds: 5 } }),
    /30–1800 seconds/,
  );
});

test('files blockedDirs and whitelist patch validation', () => {
  const config = { files: { allowedDirs: [], blockedDirs: [] } };
  const applied = applyConfigPatch(config, {
    files: { allowedDirs: 'folder-a, folder-b', blockedDirs: 'vault, keys\narchive' },
  });
  assert.deepEqual(config.files.allowedDirs, ['folder-a', 'folder-b']);
  assert.deepEqual(config.files.blockedDirs, ['vault', 'keys', 'archive']);
  assert.deepEqual(applied.files.blockedDirs, config.files.blockedDirs);
  assert.throws(
    () =>
      applyConfigPatch(config, {
        files: { blockedDirs: Array.from({ length: 51 }, (_, index) => `dir-${index}`) },
      }),
    /Too many blocked folders/,
  );
  assert.throws(
    () =>
      applyConfigPatch(config, { files: { allowedDirs: Array.from({ length: 21 }, () => 'x') } }),
    /Too many allowed folders/,
  );
});
