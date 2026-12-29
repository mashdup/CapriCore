// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.mjs';
import { MemoryService } from '../src/memory.mjs';
import { localEmbed, cosineSimilarity } from '../src/providers/embeddings.mjs';
import { TOOLS } from '../src/agent/tools.mjs';

async function withMemory(fn, configOverrides = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-mem-'));
  const store = new Store(dir);
  const config = {
    llm: { baseUrl: 'http://mock.local/v1', model: 'mock' },
    memory: { autoExtract: true, semanticRecall: true, autoCurate: false, maxEntries: 50 },
    ...configOverrides,
  };
  try {
    return await fn({ store, config });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function jsonComplete(payload) {
  return async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
}

test('local embeddings are similar for related text', () => {
  const a = localEmbed('The owner loves synthwave music');
  const b = localEmbed('synthwave music is loved by the owner');
  const c = localEmbed('quarterly tax documents for accounting');
  assert.ok(cosineSimilarity(a, b) > cosineSimilarity(a, c));
});

test('remember deduplicates, records an audit log and recall works', async () => {
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({ store, config });
    const first = await memory.remember('The owner loves synthwave music.', 'preference');
    assert.ok(!first.duplicate);
    assert.equal(first.kind, 'preference');
    const duplicate = await memory.remember('The owner loves synthwave music.', 'preference');
    assert.equal(duplicate.duplicate, true);
    const contained = await memory.remember('owner loves synthwave music', 'preference');
    assert.equal(contained.duplicate, true);

    await memory.remember('The owner has a cat named Nibbles.', 'person');
    const recalled = await memory.recall('what music does the owner like?', 5);
    assert.ok(recalled.some((fact) => /synthwave/i.test(fact.text)));
    assert.equal(store.listFacts().length, 2);

    const log = store.listLog(10);
    assert.equal(log.filter((entry) => entry.action === 'add').length, 2);
  });
});

test('caps memory and evicts the lowest-value entry, not the oldest', async () => {
  await withMemory(
    async ({ store, config }) => {
      const memory = new MemoryService({ store, config });
      await memory.remember('Owner enjoys hiking in the mountains on Sundays', 'fact', {
        value: 90,
      });
      await memory.remember('Owner collects vintage synthesizers from the eighties', 'fact', {
        value: 80,
      });
      await memory.remember('Owner studies marine biology at the university', 'fact', {
        value: 70,
      });
      await memory.remember('Owner plays chess with friends on Fridays', 'fact', { value: 60 });
      await memory.remember('Owner bakes sourdough bread at weekends', 'fact', { value: 50 });
      assert.equal(store.countFacts(), 5);

      await memory.remember('Owner speaks fluent Japanese and French', 'fact', { value: 95 });
      assert.equal(store.countFacts(), 5);
      const texts = store.listFacts(50).map((fact) => fact.text);
      assert.ok(!texts.some((text) => /sourdough/.test(text)), 'lowest-value entry evicted');
      assert.ok(
        texts.some((text) => /hiking/.test(text)),
        'oldest high-value entry kept',
      );
      assert.ok(store.listLog(10).some((entry) => entry.action === 'evict'));
    },
    { memory: { autoExtract: true, semanticRecall: true, autoCurate: false, maxEntries: 5 } },
  );
});

test('pinned entries are protected from eviction', async () => {
  await withMemory(
    async ({ store, config }) => {
      const memory = new MemoryService({ store, config });
      await memory.remember('Owner is allergic to peanuts', 'fact', { value: 1, pinned: true });
      await memory.remember('Owner collects vintage synthesizers from the eighties', 'fact', {
        value: 50,
      });
      await memory.remember('Owner studies marine biology at the university', 'fact', {
        value: 50,
      });
      await memory.remember('Owner plays chess with friends on Fridays', 'fact', { value: 50 });
      await memory.remember('Owner bakes sourdough bread at weekends', 'fact', { value: 50 });
      await memory.remember('Owner speaks fluent Japanese and French', 'fact', { value: 60 });
      assert.equal(store.countFacts(), 5);
      assert.ok(store.listFacts(50).some((fact) => /peanuts/.test(fact.text)));
    },
    { memory: { autoExtract: true, semanticRecall: true, autoCurate: false, maxEntries: 5 } },
  );
});

test('audit log actions can be undone', async () => {
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({ store, config });

    // Undo an add.
    const added = await memory.remember('Owner lives in Night City.', 'person');
    const addLog = store.listLog(5).find((entry) => entry.action === 'add');
    await memory.undoLog(addLog.id);
    assert.equal(store.getFact(added.id), undefined);

    // Undo a delete restores the fact.
    const second = await memory.remember('Owner lives in Night City.', 'person');
    await memory.remove(second.id, { reason: 'test delete' });
    assert.equal(store.getFact(second.id), undefined);
    const deleteLog = store.listLog(5).find((entry) => entry.action === 'delete');
    await memory.undoLog(deleteLog.id);
    assert.equal(store.getFact(second.id).text, 'Owner lives in Night City.');

    // Undo an update restores the previous text.
    await memory.update(second.id, 'Owner lives in London.', 'person', { reason: 'test update' });
    assert.equal(store.getFact(second.id).text, 'Owner lives in London.');
    const updateLog = store.listLog(5).find((entry) => entry.action === 'update');
    await memory.undoLog(updateLog.id);
    assert.equal(store.getFact(second.id).text, 'Owner lives in Night City.');
    assert.ok(store.listLog(5).some((entry) => entry.action === 'undo'));
  });
});

test('extractAndStore curates facts via the LLM and skips when disabled', async () => {
  const payload = {
    operations: [
      {
        op: 'add',
        text: 'The owner is called V.',
        kind: 'person',
        value: 80,
        reason: 'name stated',
      },
      {
        op: 'add',
        text: 'The owner likes tea.',
        kind: 'preference',
        value: 70,
        reason: 'hard preference',
      },
    ],
    skipped: [{ text: 'owner is tired today', reason: 'temporary mood' }],
  };
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({ store, config, fetchImpl: jsonComplete(payload) });
    const stored = await memory.extractAndStore('Hi, I am V and I like tea.');
    assert.equal(stored.length, 2);
    assert.equal(store.listFacts().length, 2);
    const log = store.listLog(10);
    assert.ok(log.some((entry) => entry.action === 'add'));
    assert.ok(log.some((entry) => entry.action === 'skip'));
  });

  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({
      store,
      config: { ...config, memory: { autoExtract: false } },
      fetchImpl: jsonComplete(payload),
    });
    const stored = await memory.extractAndStore('I am V and I like tea.');
    assert.equal(stored.length, 0);
    assert.equal(store.listFacts().length, 0);
  });
});

test('extractAndStore resolves contradictions with update instead of stacking', async () => {
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({ store, config });
    const existing = await memory.remember('Owner lives in Night City.', 'person');
    const fetchImpl = jsonComplete({
      operations: [
        {
          op: 'update',
          id: existing.id,
          text: 'Owner lives in London.',
          kind: 'person',
          value: 85,
          reason: 'owner corrected their location',
        },
      ],
      skipped: [],
    });
    const curated = new MemoryService({ store, config, fetchImpl });
    await curated.extractAndStore('I moved to London last month.');
    assert.equal(store.countFacts(), 1);
    assert.equal(store.getFact(existing.id).text, 'Owner lives in London.');
  });
});

test('curate merges recurring facts, deletes stale ones and can undo merges', async () => {
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({ store, config });
    const a = await memory.remember('Owner loves synthwave music', 'preference');
    const b = await memory.remember('Owner listens to synthwave while working', 'preference');
    const c = await memory.remember('Owner used to live in Night City', 'fact');

    const curateFetch = jsonComplete({
      operations: [
        {
          op: 'merge',
          ids: [a.id, b.id],
          text: 'Owner loves synthwave music while working',
          kind: 'preference',
          value: 80,
          reason: 'recurring detail',
        },
        { op: 'delete', id: c.id, reason: 'stale' },
      ],
    });
    const curator = new MemoryService({ store, config, fetchImpl: curateFetch });
    const summary = await curator.curate({ reason: 'test' });
    assert.equal(summary.merged, 1);
    assert.equal(summary.deleted, 1);
    assert.equal(store.countFacts(), 1);
    assert.equal(store.listFacts(10)[0].text, 'Owner loves synthwave music while working');
    assert.ok(store.listLog(10).some((entry) => entry.action === 'merge'));

    // Undo the merge restores both source facts.
    const mergeLog = store.listLog(10).find((entry) => entry.action === 'merge');
    await memory.undoLog(mergeLog.id);
    assert.equal(store.countFacts(), 2);
    const texts = store.listFacts(10).map((fact) => fact.text);
    assert.ok(texts.includes('Owner loves synthwave music'));
    assert.ok(texts.includes('Owner listens to synthwave while working'));
  });
});

test('maybeCurate only runs when due and configured', async () => {
  const payload = { operations: [] };
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({
      store,
      config: { ...config, memory: { ...config.memory, autoCurate: true } },
      fetchImpl: jsonComplete(payload),
    });
    await memory.remember('Owner loves synthwave music', 'preference');
    await memory.remember('Owner has a cat named Nibbles', 'person');
    const first = await memory.maybeCurate();
    assert.equal(first.changed, 0);
    assert.ok(store.getMeta('memoryCuratedAt'));
    // Second call within the interval does nothing.
    const second = await memory.maybeCurate();
    assert.equal(second, null);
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

test('remember tool reports success for duplicates instead of failure', async () => {
  await withMemory(async ({ store, config }) => {
    const memory = new MemoryService({ store, config });
    const ctx = { memory, store, config };
    const first = await TOOLS.remember.execute(
      { text: 'Owner loves synthwave music.', kind: 'preference' },
      ctx,
    );
    assert.equal(first.saved, true);
    assert.equal(first.duplicate, false);
    const second = await TOOLS.remember.execute(
      { text: 'Owner loves synthwave music.', kind: 'preference' },
      ctx,
    );
    assert.equal(second.saved, true);
    assert.equal(second.duplicate, true);
    assert.equal(second.alreadyKnown, true);
    assert.ok(
      !('embedding' in store.listFacts()[0]),
      'embeddings are not exposed in fact listings',
    );
  });
});
