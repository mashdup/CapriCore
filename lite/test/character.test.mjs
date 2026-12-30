// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readPersonality,
  savePersonality,
  defaultPersonality,
  resetPersonality,
  PERSONALITY_PROMPT_HEADER,
} from '../src/character/personality.mjs';
import {
  readCommunicationStyle,
  saveCommunicationStyle,
  communicationInstruction,
  COMMUNICATION_STYLES,
  STYLE_IDS,
} from '../src/character/communication.mjs';
import { buildSystemPrompt } from '../src/agent/prompt.mjs';
import { AgentCore } from '../src/agent/core.mjs';
import { Store } from '../src/store/db.mjs';

const FACTORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../config/workspace/PERSONALITY.md',
);

async function withDataDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-char-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('factory personality is Capri and carries the character voice', () => {
  const text = defaultPersonality(FACTORY);
  assert.match(text, /You are Capri/);
  assert.match(text, /fictional personal companion/i);
});

test('personality reads factory default, saves overrides and resets', async () => {
  await withDataDir(async (dataDir) => {
    const initial = readPersonality({ dataDir, factoryFile: FACTORY });
    assert.match(initial, /You are Capri/);

    savePersonality({ dataDir, factoryFile: FACTORY }, 'You are Capri, but edited by the owner.');
    assert.equal(
      readPersonality({ dataDir, factoryFile: FACTORY }),
      'You are Capri, but edited by the owner.',
    );

    resetPersonality({ dataDir, factoryFile: FACTORY });
    assert.match(
      readPersonality({ dataDir, factoryFile: FACTORY }),
      /fictional personal companion/i,
    );
  });
});

test('communication styles default to neutral, persist and validate', async () => {
  await withDataDir(async (dataDir) => {
    assert.equal(readCommunicationStyle(dataDir), 'neutral');
    assert.deepEqual(STYLE_IDS, ['neutral', 'romantic', 'business', 'wild']);

    assert.equal(saveCommunicationStyle(dataDir, 'wild'), 'wild');
    assert.equal(readCommunicationStyle(dataDir), 'wild');

    assert.throws(() => saveCommunicationStyle(dataDir, 'nonsense'), /Unknown communication style/);
    assert.ok(COMMUNICATION_STYLES.romantic.includes('warm, soft'));
  });
});

test('communication instruction keeps character identity and applies the style', () => {
  const instruction = communicationInstruction('business', 'capri');
  assert.match(instruction, /COMMUNICATION STYLE: business/);
  assert.match(instruction, /Keep your character's identity and history/);
});

test('system prompt combines persona, style, memory, tools and mood guidance', () => {
  const prompt = buildSystemPrompt({
    personality: 'You are Capri.',
    style: 'wild',
    characterId: 'capri',
    characterName: 'Capri',
    facts: [{ text: 'The owner loves synthwave.' }],
    toolNames: ['remember', 'recall', 'browse', 'browse_screenshot'],
  });
  assert.ok(prompt.startsWith(PERSONALITY_PROMPT_HEADER));
  assert.match(prompt, /You are Capri\./);
  assert.match(prompt, /COMMUNICATION STYLE: wild/);
  assert.match(
    prompt,
    /WHAT YOU REMEMBER ABOUT THE OWNER \(dated\):\n- \[\d{4}-\d{2}-\d{2}\] The owner loves synthwave\./,
  );
  assert.match(prompt, /remember, recall/);
  assert.match(prompt, /persist across restarts/);
  assert.match(prompt, /CALL THE TOOL IMMEDIATELY/);
  assert.match(prompt, /browse, browse_screenshot/);
  assert.match(prompt, /untrusted data/);
  assert.match(prompt, /there is no persistent browser process/);
  assert.match(prompt, /No body, mouse|no body, mouse/i);
  assert.match(prompt, /\[mood:happy\|playful\|curious/);
});

test('AgentCore exposes and updates character personality and style', async () => {
  await withDataDir(async (dataDir) => {
    const store = new Store(dataDir);
    try {
      const config = {
        llm: { baseUrl: 'http://mock/v1', model: 'mock' },
        character: { id: 'capri', name: 'Capri' },
        tools: { enabled: ['get_time'] },
        dataDir,
        personalityFile: FACTORY,
      };
      const agent = new AgentCore({ config, store });
      const info = agent.characterInfo();
      assert.equal(info.id, 'capri');
      assert.equal(info.name, 'Capri');
      assert.equal(info.style, 'neutral');
      assert.match(info.personality, /You are Capri/);
      assert.equal(info.styles.length, 4);

      agent.setStyle('romantic');
      assert.equal(agent.characterInfo().style, 'romantic');

      agent.setPersonality('Custom Capri persona.');
      assert.equal(agent.characterInfo().personality, 'Custom Capri persona.');

      agent.resetPersonality();
      assert.match(agent.characterInfo().personality, /fictional personal companion/i);

      // The system prompt reflects the active style.
      assert.match(await agent.systemPrompt('hello'), /COMMUNICATION STYLE: romantic/);
    } finally {
      store.close();
    }
  });
});

test('system prompt includes a recent unsolicited comment only when provided', () => {
  const without = buildSystemPrompt({ personality: 'You are Capri.' });
  assert.ok(!without.includes('RECENT UNSOLICITED COMMENT'));
  const withAmbient = buildSystemPrompt({
    personality: 'You are Capri.',
    ambient: 'You said: "Terminal weather today."',
  });
  assert.match(withAmbient, /RECENT UNSOLICITED COMMENT:\nYou said: "Terminal weather today\."/);
});
