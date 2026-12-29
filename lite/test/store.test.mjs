// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.mjs';

function withStore(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-store-'));
  const store = new Store(dir);
  try {
    return fn(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('sessions and messages persist and reset', () => {
  withStore((store) => {
    const session = store.ensureSession({ id: 'default', title: 'Capri' });
    assert.equal(session.id, 'default');

    store.addMessage('default', 'user', 'hello');
    store.addMessage('default', 'assistant', 'hi there');
    const messages = store.messages('default');
    assert.deepEqual(
      messages.map((m) => [m.role, m.content]),
      [
        ['user', 'hello'],
        ['assistant', 'hi there'],
      ],
    );

    store.resetSession('default');
    assert.equal(store.messages('default').length, 0);
  });
});

test('creating and deleting sessions', () => {
  withStore((store) => {
    const created = store.createSession({ title: 'Side chat' });
    assert.ok(created.id);
    assert.equal(store.listSessions().length, 1);
    store.addMessage(created.id, 'user', 'ping');
    store.deleteSession(created.id);
    assert.equal(store.session(created.id), undefined);
    assert.equal(store.messages(created.id).length, 0);
  });
});

test('memory facts can be added, recalled via FTS and deleted', () => {
  withStore((store) => {
    const fact = store.addFact('The owner lives in Night City and loves synthwave.', 'preference');
    store.addFact('The owner has a cat named Nibbles.', 'person');

    const recalled = store.recallFacts('synthwave');
    assert.equal(recalled.length, 1);
    assert.equal(recalled[0].id, fact.id);

    const likeRecall = store.recallFacts('Nibbles');
    assert.equal(likeRecall.length, 1);

    assert.equal(store.listFacts().length, 2);
    assert.equal(store.deleteFact(fact.id), true);
    assert.equal(store.deleteFact(fact.id), false);
    assert.equal(store.listFacts().length, 1);
  });
});

test('message actions: delete, truncate, trailing assistant, last user', () => {
  withStore((store) => {
    store.ensureSession({ id: 'default' });
    const u1 = store.addMessage('default', 'user', 'first');
    const a1 = store.addMessage('default', 'assistant', 'reply1');
    const u2 = store.addMessage('default', 'user', 'second');
    const a2 = store.addMessage('default', 'assistant', 'reply2');

    assert.equal(store.lastUserMessage('default').id, u2.id);

    // Delete a single assistant message.
    assert.equal(store.deleteMessage('default', a2.id), true);
    assert.equal(store.messages('default').length, 3);

    // Regenerate drops any trailing assistant reply after the last user turn.
    store.addMessage('default', 'assistant', 'reply2b');
    assert.equal(store.deleteTrailingAssistant('default'), 1);
    assert.equal(store.messages('default').at(-1).id, u2.id);

    // Truncate from the first user message removes the whole conversation.
    assert.equal(store.truncateMessages('default', u1.id), 3);
    assert.equal(store.messages('default').length, 0);
    assert.equal(store.deleteMessage('default', a1.id), false);
  });
});

test('updateFact edits text and refreshes FTS', () => {
  withStore((store) => {
    const fact = store.addFact('old text about cats', 'note');
    const updated = store.updateFact(fact.id, 'new text about dogs', 'preference');
    assert.equal(updated.text, 'new text about dogs');
    assert.equal(updated.kind, 'preference');
    assert.equal(store.recallFacts('dogs').length, 1);
    assert.equal(store.recallFacts('cats').length, 0);
    assert.equal(store.updateFact(9999, 'missing'), null);
    assert.throws(() => store.updateFact(fact.id, '   '), /required/);
  });
});
