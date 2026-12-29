// SPDX-License-Identifier: GPL-3.0-only
import { embedTexts, cosineSimilarity } from './providers/embeddings.mjs';
import { complete } from './providers/llm.mjs';

const CURATOR_PROMPT = `You are the memory curator for Capri, a desktop companion. You maintain a small, high-value memory about the owner (hard cap around 50 entries).

Storage: one plain-text fact per line; category only when it is a person or a preference ('person' | 'preference' | 'fact').
What counts: durable facts — names, relationships, recurring projects, hard preferences, recurring dates, things the owner explicitly said to keep.
Not memory: moods, one-off questions, anything inferable from the machine, anything the owner would find obvious.

Apply this test to every candidate:
1. Would Capri bring this up unprompted, and would it land better than silence?
2. Is this still true, or just true-on-the-day?
3. Would the owner wince if she opened with this?
Two yeses or more: keep it. Otherwise drop it.

Rules:
- Only use facts the owner explicitly wrote in the message. Never invent or infer. If nothing durable was written, return no operations.
- If the owner explicitly said to remember/keep something, set pinned: true and value >= 90.
- Never stack contradictions: if a new fact contradicts or supersedes an existing entry, use op "update" with that entry's id instead of "add".
- If a new fact is already covered by an existing entry, do not add it (list it in skipped with a reason).
- Merge redundant details about the same thing into one clean line with "update".
Return ONLY JSON: {"operations":[...],"skipped":[{"text":string,"reason":string}]}.
Operations:
- {"op":"add","text":string,"kind":"person|preference|fact","value":0-100,"pinned":boolean,"reason":string}
- {"op":"update","id":number,"text":string,"kind":"person|preference|fact","value":0-100,"pinned":boolean,"reason":string}`;

const CURATE_PROMPT = `You are the memory curator for Capri, a desktop companion. This is the periodic review of her saved memory.

Each line is: id | kind | value | pinned? | date | fact text.

Apply the weekly test:
- Delete entries that are stale, superseded, or contradicted.
- Resolve contradictions: never stack them.
- Promote recurring/redundant entries into one clean line (merge) instead of keeping several decayed ones.
- Never invent new facts. Only use the entries provided; merged/updated text must be supported by them.
- Do not delete pinned entries unless clearly contradicted by another entry.

Return ONLY JSON: {"operations":[...]}.
Operations:
- {"op":"delete","id":number,"reason":string}
- {"op":"update","id":number,"text":string,"kind":"person|preference|fact","value":0-100,"pinned":boolean,"reason":string}
- {"op":"merge","ids":[number,...],"text":string,"kind":"person|preference|fact","value":0-100,"reason":string}
If nothing should change, return {"operations":[]}.`;

function toBuffer(vector) {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

function fromBuffer(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vector = new Float32Array(Math.floor(bytes.byteLength / 4));
  for (let i = 0; i < vector.length; i += 1) vector[i] = view.getFloat32(i * 4, true);
  return vector;
}

function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeKind(kind) {
  return kind === 'person' || kind === 'preference' ? kind : 'fact';
}

function clampValue(value, fallback = 50) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function snapshot(fact) {
  return {
    id: fact.id,
    text: fact.text,
    kind: fact.kind,
    value: fact.value ?? 50,
    pinned: fact.pinned ? 1 : 0,
    created_at: fact.created_at,
    last_used: fact.last_used,
  };
}

function parseJsonObject(raw) {
  let text = String(raw ?? '').trim();
  text = text
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

export class MemoryService {
  constructor({ store, config, fetchImpl = fetch }) {
    this.store = store;
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  get embedConfig() {
    return this.config.embeddings ?? {};
  }

  get maxEntries() {
    const value = Number(this.config.memory?.maxEntries);
    return Number.isFinite(value) && value >= 5 ? Math.min(200, Math.floor(value)) : 50;
  }

  get curateIntervalDays() {
    const value = Number(this.config.memory?.curateIntervalDays);
    return Number.isFinite(value) && value >= 1 ? value : 7;
  }

  async embed(texts) {
    return embedTexts({ config: this.embedConfig, texts, fetchImpl: this.fetchImpl });
  }

  /** Finds an existing fact that duplicates (or contains) the candidate text. */
  findDuplicate(text) {
    const target = normalizeText(text);
    if (!target) return null;
    for (const fact of this.store.listFacts(1000)) {
      const existing = normalizeText(fact.text);
      if (!existing) continue;
      if (existing === target) return fact;
      if (target.length >= 8 && existing.includes(target)) return fact;
      if (existing.length >= 8 && target.includes(existing)) return fact;
    }
    return null;
  }

  findSimilar(vector) {
    for (const fact of this.store.factsWithEmbeddings()) {
      if (cosineSimilarity(vector, fromBuffer(fact.embedding)) >= 0.88) return fact;
    }
    return null;
  }

  async remember(rawText, rawKind = 'fact', options = {}) {
    const { value = 50, pinned = false, reason = 'added', action = 'add', log = true } = options;
    const clean = String(rawText ?? '')
      .trim()
      .slice(0, 500);
    if (!clean) throw new Error('Fact text is required.');
    const duplicate = this.findDuplicate(clean);
    if (duplicate) return { ...duplicate, duplicate: true };
    let vector = null;
    try {
      [vector] = await this.embed([clean]);
    } catch {
      vector = null;
    }
    if (vector) {
      const similar = this.findSimilar(vector);
      if (similar) return { ...similar, duplicate: true };
    }
    const fact = this.store.addFact(clean, normalizeKind(rawKind), {
      value: clampValue(value, 50),
      pinned: pinned === true,
    });
    if (vector) {
      try {
        this.store.setFactEmbedding(fact.id, toBuffer(vector));
      } catch {
        // Embedding is optional.
      }
    }
    if (log) this.store.addLog({ action, reason, after: [snapshot(fact)] });
    await this.enforceCap();
    return fact;
  }

  async embedFact(fact) {
    try {
      const [vector] = await this.embed([fact.text]);
      this.store.setFactEmbedding(fact.id, toBuffer(vector));
    } catch {
      // Embedding is optional; FTS recall still works.
    }
  }

  /** Embeds any facts that were stored without an embedding. */
  async embedMissing() {
    const missing = this.store.factsMissingEmbeddings(200);
    for (const fact of missing) await this.embedFact(fact);
    return missing.length;
  }

  /** Evicts the lowest-value (not oldest) entries when over the cap. */
  async enforceCap() {
    const max = this.maxEntries;
    const evicted = [];
    let count = this.store.countFacts();
    while (count > max) {
      const victim = this.store.evictionCandidate();
      if (!victim) break;
      this.store.deleteFact(victim.id);
      this.store.addLog({
        action: 'evict',
        reason: `over cap (${max}) — evicted lowest-value entry (value ${victim.value ?? 50})`,
        before: [snapshot(victim)],
        after: [],
      });
      evicted.push(victim);
      count -= 1;
    }
    return evicted;
  }

  async update(id, text, kind, options = {}) {
    const existing = this.store.getFact(Number(id));
    if (!existing) return null;
    const clean = String(text ?? '').trim();
    if (!clean) throw new Error('Fact text is required.');
    const before = [snapshot(existing)];
    const fact = this.store.updateFact(Number(id), clean, normalizeKind(kind || existing.kind), {
      value:
        options.value === undefined ? existing.value : clampValue(options.value, existing.value),
      pinned: options.pinned === undefined ? Boolean(existing.pinned) : options.pinned === true,
    });
    await this.embedFact(fact);
    this.store.addLog({
      action: 'update',
      reason: options.reason ?? 'updated',
      before,
      after: [snapshot(fact)],
    });
    return fact;
  }

  async remove(id, { reason = 'deleted', action = 'delete' } = {}) {
    const existing = this.store.getFact(Number(id));
    if (!existing) return false;
    this.store.deleteFact(Number(id));
    this.store.addLog({ action, reason, before: [snapshot(existing)], after: [] });
    return true;
  }

  logImport(added, sources = []) {
    if (!Array.isArray(added) || !added.length) return null;
    const files = sources
      .filter((source) => source.imported > 0)
      .map((source) => source.file)
      .join(', ');
    return this.store.addLog({
      action: 'import',
      reason: `imported ${added.length} fact(s) from workspace${files ? ` (${files})` : ''}`,
      after: added.map(snapshot),
    });
  }

  /**
   * Hybrid recall: semantic (cosine over embeddings) merged with FTS results.
   */
  async recall(query, limit = 8) {
    const clean = String(query ?? '').trim();
    if (!clean) return [];
    const fts = this.store.recallFacts(clean, limit * 2);
    let semantic = [];
    if (this.config.memory?.semanticRecall !== false) {
      try {
        const facts = this.store.factsWithEmbeddings();
        if (facts.length) {
          const [queryVector] = await this.embed([clean]);
          semantic = facts
            .map((fact) => ({
              fact,
              score: cosineSimilarity(queryVector, fromBuffer(fact.embedding)),
            }))
            .filter((entry) => entry.score > 0.05)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit * 2)
            .map((entry) => entry.fact);
        }
      } catch {
        // Fall back to keyword results only.
      }
    }
    const seen = new Set();
    const merged = [];
    for (const fact of [...semantic, ...fts]) {
      if (seen.has(fact.id)) continue;
      seen.add(fact.id);
      merged.push(fact);
      if (merged.length >= limit) break;
    }
    return merged;
  }

  /**
   * Curator for new owner messages: extracts durable facts, applies the
   * write test, resolves contradictions/merges, and stores accepted facts.
   */
  async extractAndStore(userText) {
    if (this.config.memory?.autoExtract !== true) return [];
    const content = String(userText ?? '').trim();
    if (content.length < 4) return [];
    const existing = this.store.listFacts(200);
    const memoryLines =
      existing
        .map(
          (fact) =>
            `${fact.id} | ${fact.kind} | v${fact.value ?? 50}${fact.pinned ? ' | pinned' : ''} | ${fact.text}`,
        )
        .join('\n') || '(empty)';
    try {
      const { content: raw } = await complete({
        config: this.config.llm,
        messages: [
          { role: 'system', content: CURATOR_PROMPT },
          {
            role: 'user',
            content: `Current memory:\n${memoryLines}\n\nOwner's message:\n${content}`,
          },
        ],
        maxTokens: 500,
        temperature: 0.1,
        signal: AbortSignal.timeout(20000),
        fetchImpl: this.fetchImpl,
      });
      const parsed = parseJsonObject(raw) ?? {};
      const operations = Array.isArray(parsed.operations) ? parsed.operations : [];
      const skipped = Array.isArray(parsed.skipped) ? parsed.skipped : [];
      const stored = [];

      for (const skip of skipped.slice(0, 5)) {
        if (skip && typeof skip.reason === 'string')
          this.store.addLog({
            action: 'skip',
            reason: `curator dropped: ${String(skip.reason).slice(0, 240)}`,
          });
      }

      for (const operation of operations.slice(0, 6)) {
        if (!operation || typeof operation !== 'object') continue;
        const op = String(operation.op ?? 'add');
        const reason = `curator: ${String(operation.reason ?? 'durable fact').slice(0, 200)}`;
        const kind = normalizeKind(operation.kind);
        const value = clampValue(operation.value, 55);
        const pinned = operation.pinned === true;
        if (
          op === 'add' &&
          typeof operation.text === 'string' &&
          operation.text.trim().length >= 3
        ) {
          const fact = await this.remember(operation.text.trim(), kind, { value, pinned, reason });
          if (fact && !fact.duplicate) stored.push(fact);
        } else if (
          op === 'update' &&
          Number.isInteger(Number(operation.id)) &&
          typeof operation.text === 'string' &&
          operation.text.trim()
        ) {
          const existingFact = this.store.getFact(Number(operation.id));
          if (existingFact) {
            const updated = await this.update(
              Number(operation.id),
              operation.text.trim(),
              kind || existingFact.kind,
              { value, pinned: pinned || Boolean(existingFact.pinned), reason },
            );
            if (updated) stored.push(updated);
          }
        }
      }
      return stored;
    } catch {
      return [];
    }
  }

  /**
   * Periodic (weekly) review: prune stale/contradicted entries, merge recurring
   * ones into a single clean line. Never invents new facts.
   */
  async curate({ reason = 'review' } = {}) {
    const facts = this.store.listFacts(200);
    if (facts.length < 2) {
      this.store.setMeta('memoryCuratedAt', String(Date.now()));
      return { changed: 0, deleted: 0, updated: 0, merged: 0 };
    }
    const lines = facts
      .map(
        (fact) =>
          `${fact.id} | ${fact.kind} | v${fact.value ?? 50}${fact.pinned ? ' | pinned' : ''} | ${new Date(fact.created_at).toISOString().slice(0, 10)} | ${fact.text}`,
      )
      .join('\n');
    const summary = { changed: 0, deleted: 0, updated: 0, merged: 0 };
    try {
      const { content: raw } = await complete({
        config: this.config.llm,
        messages: [
          { role: 'system', content: CURATE_PROMPT },
          { role: 'user', content: lines },
        ],
        maxTokens: 700,
        temperature: 0.1,
        signal: AbortSignal.timeout(25000),
        fetchImpl: this.fetchImpl,
      });
      const parsed = parseJsonObject(raw) ?? {};
      const operations = Array.isArray(parsed.operations) ? parsed.operations : [];
      for (const operation of operations.slice(0, 12)) {
        if (!operation || typeof operation !== 'object') continue;
        const op = String(operation.op ?? '');
        const note = `curate (${reason}): ${String(operation.reason ?? '').slice(0, 200)}`;
        if (op === 'delete' && operation.id !== undefined) {
          if (await this.remove(Number(operation.id), { reason: note, action: 'delete' })) {
            summary.deleted += 1;
            summary.changed += 1;
          }
        } else if (
          op === 'update' &&
          operation.id !== undefined &&
          typeof operation.text === 'string' &&
          operation.text.trim()
        ) {
          const existing = this.store.getFact(Number(operation.id));
          if (existing) {
            const updated = await this.update(
              Number(operation.id),
              operation.text.trim(),
              normalizeKind(operation.kind || existing.kind),
              {
                value: operation.value,
                pinned:
                  operation.pinned === undefined
                    ? Boolean(existing.pinned)
                    : operation.pinned === true,
                reason: note,
              },
            );
            if (updated) {
              summary.updated += 1;
              summary.changed += 1;
            }
          }
        } else if (
          op === 'merge' &&
          Array.isArray(operation.ids) &&
          typeof operation.text === 'string' &&
          operation.text.trim()
        ) {
          const ids = operation.ids.map(Number).filter((id) => Number.isInteger(id));
          const sources = ids.map((id) => this.store.getFact(id)).filter(Boolean);
          if (sources.length >= 2) {
            const before = sources.map(snapshot);
            const primary = sources[0];
            const mergedFact = this.store.updateFact(
              primary.id,
              operation.text.trim(),
              normalizeKind(operation.kind || primary.kind),
              {
                value: clampValue(operation.value, 60),
                pinned: sources.some((source) => Boolean(source.pinned)),
              },
            );
            await this.embedFact(mergedFact);
            for (const source of sources.slice(1)) this.store.deleteFact(source.id);
            this.store.addLog({
              action: 'merge',
              reason: note,
              before,
              after: [snapshot(mergedFact)],
            });
            summary.merged += 1;
            summary.changed += 1;
          }
        }
      }
      this.store.setMeta('memoryCuratedAt', String(Date.now()));
      return summary;
    } catch {
      return { ...summary, error: 'curation failed' };
    }
  }

  async maybeCurate() {
    if (this.config.memory?.autoCurate !== true) return null;
    const last = Number(this.store.getMeta('memoryCuratedAt') || 0);
    const interval = this.curateIntervalDays * 24 * 60 * 60 * 1000;
    if (last && Date.now() - last < interval) return null;
    if (this.store.countFacts() < 2) {
      this.store.setMeta('memoryCuratedAt', String(Date.now()));
      return null;
    }
    return this.curate({ reason: 'scheduled review' });
  }

  /** Reverts a logged add/delete/update/evict/merge/import using its snapshots. */
  async undoLog(logId) {
    const entry = this.store.getLog(Number(logId));
    if (!entry) throw Object.assign(new Error('Log entry not found.'), { status: 404 });
    if (entry.undone)
      throw Object.assign(new Error('This entry was already undone.'), { status: 409 });
    if (entry.action === 'skip' || entry.action === 'undo')
      throw Object.assign(new Error('This entry cannot be undone.'), { status: 400 });
    const before = Array.isArray(entry.before) ? entry.before : [];
    const after = Array.isArray(entry.after) ? entry.after : [];
    const beforeIds = new Set(before.map((fact) => fact.id));
    for (const fact of after) {
      if (!beforeIds.has(fact.id)) this.store.deleteFact(fact.id);
    }
    for (const fact of before) this.store.restoreFact(fact);
    await this.embedMissing();
    this.store.markLogUndone(entry.id);
    this.store.addLog({ action: 'undo', reason: `undid log #${entry.id} (${entry.action})` });
    return { undone: entry.id, restored: before.length };
  }

  /** Summarises older conversation messages for rolling compaction. */
  async summarize(messages) {
    if (!messages?.length) return null;
    const transcript = messages
      .map((message) => `${message.role}: ${message.content}`)
      .join('\n')
      .slice(-6000);
    try {
      const { content } = await complete({
        config: this.config.llm,
        messages: [
          {
            role: 'system',
            content:
              'Summarize the conversation into concise notes that preserve names, preferences, decisions, and open threads. Keep it under 150 words, third person.',
          },
          { role: 'user', content: transcript },
        ],
        maxTokens: 400,
        temperature: 0.2,
        fetchImpl: this.fetchImpl,
      });
      return content.trim() || null;
    } catch {
      return null;
    }
  }
}
