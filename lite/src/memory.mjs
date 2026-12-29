// SPDX-License-Identifier: GPL-3.0-only
import { embedTexts, cosineSimilarity } from './providers/embeddings.mjs';
import { complete } from './providers/llm.mjs';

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

export class MemoryService {
  constructor({ store, config, fetchImpl = fetch }) {
    this.store = store;
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  get embedConfig() {
    return this.config.embeddings ?? {};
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

  async remember(text, kind = 'fact') {
    const clean = String(text ?? '')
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
    const fact = this.store.addFact(clean, kind);
    if (vector) {
      try {
        this.store.setFactEmbedding(fact.id, toBuffer(vector));
      } catch {
        // Embedding is optional.
      }
    }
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

  /** Embeds any facts that were stored without an embedding (e.g. imports). */
  async embedMissing() {
    const missing = this.store.factsMissingEmbeddings(200);
    for (const fact of missing) await this.embedFact(fact);
    return missing.length;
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

  async update(id, text, kind) {
    const fact = this.store.updateFact(id, text, kind);
    if (!fact) return null;
    await this.embedFact(fact);
    return fact;
  }

  /** Extracts durable facts from a completed exchange and stores new ones. */
  async extractAndStore(userText, assistantText) {
    if (this.config.memory?.autoExtract !== true) return [];
    const content = String(userText ?? '').trim();
    if (content.length < 8) return [];
    try {
      const { content: raw } = await complete({
        config: this.config.llm,
        messages: [
          {
            role: 'system',
            content:
              'You extract durable facts that the owner explicitly stated about themselves. Return ONLY a JSON array of short third-person fact strings (max 3). Only include facts the owner actually wrote; never infer, guess, or invent details. Prefer the owner’s own wording. Return [] when nothing durable was stated.',
          },
          { role: 'user', content: `Owner wrote: ${content}` },
        ],
        maxTokens: 300,
        temperature: 0.1,
        fetchImpl: this.fetchImpl,
      });
      const match = raw.match(/\[[\s\S]*\]/);
      if (!match) return [];
      const parsed = JSON.parse(match[0]);
      const stored = [];
      for (const item of Array.isArray(parsed) ? parsed.slice(0, 3) : []) {
        if (typeof item !== 'string' || item.trim().length < 4) continue;
        const fact = await this.remember(item.trim(), 'fact');
        if (fact && !fact.duplicate) stored.push(fact);
      }
      return stored;
    } catch {
      return [];
    }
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
