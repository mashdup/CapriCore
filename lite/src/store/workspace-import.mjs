// SPDX-License-Identifier: GPL-3.0-only
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { LITE_ROOT } from '../config.mjs';

const PLACEHOLDER = /^No (?:user preferences|memories) have been saved yet\.?$/i;
const MAX_FACT = 500;

export const DEFAULT_IMPORT_DIRS = [
  path.resolve(LITE_ROOT, '../data/workspace'),
  path.resolve(LITE_ROOT, '../config/workspace'),
];

/** Turns bullet/plain lines from USER.md / MEMORY.md into memory facts. */
export function parseWorkspaceMarkdown(text) {
  const facts = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('<!--')) continue;
    if (PLACEHOLDER.test(line)) continue;
    const cleaned = line.replace(/^[-*•]\s*/, '').trim();
    if (cleaned.length < 3 || cleaned.length > MAX_FACT) continue;
    facts.push(cleaned);
  }
  return facts;
}

/**
 * Imports saved facts from the original app's workspace markdown files.
 * Existing identical facts are skipped so it is safe to run repeatedly.
 */
export function importWorkspaceFacts(store, { dirs = DEFAULT_IMPORT_DIRS } = {}) {
  const files = [
    { name: 'USER.md', kind: 'person' },
    { name: 'MEMORY.md', kind: 'fact' },
  ];
  const sources = [];
  const added = [];
  let imported = 0;
  let skipped = 0;

  for (const dir of dirs) {
    for (const { name, kind } of files) {
      const file = path.join(dir, name);
      if (!existsSync(file)) continue;
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const facts = parseWorkspaceMarkdown(text);
      let fileImported = 0;
      for (const fact of facts) {
        if (store.factExists(fact)) {
          skipped += 1;
          continue;
        }
        added.push(store.addFact(fact, kind, { value: 55 }));
        imported += 1;
        fileImported += 1;
      }
      sources.push({
        file: path.relative(LITE_ROOT, file).replaceAll('\\', '/'),
        found: facts.length,
        imported: fileImported,
      });
    }
  }

  return { imported, skipped, sources, added };
}
