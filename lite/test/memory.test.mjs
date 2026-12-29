// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.mjs';
import { MemoryService } from '../src/memory.mjs';
import { localEmbed, cosineSimilarity } from '../src/providers/embeddings.mjs';

async function withMemory(fn, configOverrides = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-mem-'));
  const store = new Store(dir);
  const config = {
    llm: { baseUrl: 'http://mock.local/v1', model: 'mock' },
    memory: { autoExtract: true, semanticRecall: true },
    ...configOverrides,
  };
  try {
    return await fn({ store, config });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('local embeddings are similar for related text', () => {
  const a = localEmbed('The owner loves synthwave music');
  const b = localEmbed('synthwave music is loved by the owner');
  const c = localEmbed('quarterly tax documents for accounting');
  assert.ok(cosineSimilarity(a, b) > cosineSimilarity(a, c));
});

test('remember deduplicates and recall finds semantically related facts', async () => {
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({ store, config });
    const first = await memory.remember('The owner loves synthwave music.', 'preference');
    assert.ok(!first.duplicate);
    const duplicate = await memory.remember('The owner loves synthwave music.', 'preference');
    assert.equal(duplicate.duplicate, true);
    const contained = await memory.remember('owner loves synthwave music', 'preference');
    assert.equal(contained.duplicate, true);

    await memory.remember('The owner has a cat named Nibbles.', 'person');
    const recalled = await memory.recall('what music does the owner like?', 5);
    assert.ok(recalled.some((fact) => /synthwave/i.test(fact.text)));
    assert.equal(store.listFacts().length, 2);
  });
});

test('update re-embeds and recall reflects the change', async () => {
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({ store, config });
    const fact = await memory.remember('The owner lives in Night City.', 'person');
    await memory.update(fact.id, 'The owner lives in London.', 'person');
    const recalled = await memory.recall('where does the owner live in London', 5);
    assert.ok(recalled.some((entry) => /London/.test(entry.text)));
  });
});

test('extractAndStore pulls facts via the LLM and skips when disabled', async () => {
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.stream, false);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '["The owner is called V.", "The owner likes tea."]' } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({ store, config, fetchImpl });
    const stored = await memory.extractAndStore(
      'Hi, I am V and I like tea.',
      'Nice to meet you, V.',
    );
    assert.equal(stored.length, 2);
    assert.equal(store.listFacts().length, 2);
  });

  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({
      store,
      config: { ...config, memory: { autoExtract: false } },
      fetchImpl,
    });
    const stored = await memory.extractAndStore('I am V and I like tea.', 'ok');
    assert.equal(stored.length, 0);
    assert.equal(store.listFacts().length, 0);
  });
});

test('summarize returns model summary text', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: 'They discussed tea.' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({ store, config, fetchImpl });
    const summary = await memory.summarize([
      { role: 'user', content: 'I like tea' },
      { role: 'assistant', content: 'Noted' },
    ]);
    assert.equal(summary, 'They discussed tea.');
  });
});
