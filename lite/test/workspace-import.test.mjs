// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.mjs';
import { importWorkspaceFacts, parseWorkspaceMarkdown } from '../src/store/workspace-import.mjs';

test('parseWorkspaceMarkdown skips headings, placeholders and blanks', () => {
  const text = [
    '# User',
    '',
    'No user preferences have been saved yet.',
    '<!-- comment -->',
    '- The owner lives in Night City.',
    '* Prefers dark mode.',
    'Likes synthwave.',
  ].join('\n');
  assert.deepEqual(parseWorkspaceMarkdown(text), [
    'The owner lives in Night City.',
    'Prefers dark mode.',
    'Likes synthwave.',
  ]);
});

test('importWorkspaceFacts imports and deduplicates workspace files', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-import-'));
  const dataDir = mkdtempSync(path.join(tmpdir(), 'capri-lite-data-'));
  const store = new Store(dataDir);
  try {
    writeFileSync(
      path.join(dir, 'USER.md'),
      '# User\n- The owner is called V.\n- The owner lives in Night City.\n',
    );
    writeFileSync(path.join(dir, 'MEMORY.md'), '# Memory\n- Met on a rainy evening.\n');

    const first = importWorkspaceFacts(store, { dirs: [dir] });
    assert.equal(first.imported, 3);
    assert.equal(first.skipped, 0);
    assert.deepEqual(
      store
        .listFacts()
        .map((f) => [f.text, f.kind])
        .sort(),
      [
        ['Met on a rainy evening.', 'fact'],
        ['The owner is called V.', 'person'],
        ['The owner lives in Night City.', 'person'],
      ],
    );

    // Re-importing the same files adds nothing.
    const second = importWorkspaceFacts(store, { dirs: [dir] });
    assert.equal(second.imported, 0);
    assert.equal(second.skipped, 3);
    assert.equal(store.listFacts().length, 3);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
