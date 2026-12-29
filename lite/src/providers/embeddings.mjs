// SPDX-License-Identifier: GPL-3.0-only
// Embeddings for semantic-ish memory recall. Uses an OpenAI-compatible
// /embeddings endpoint when configured, otherwise a dependency-free local
// hashed embedding (bag of words + character trigrams, L2-normalised).

const DIMS = 256;

function hashString(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function localEmbed(text, dims = DIMS) {
  const vector = new Float32Array(dims);
  const normalized = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ');
  const words = normalized.split(/\s+/).filter(Boolean);
  const add = (token, weight) => {
    const hash = hashString(token);
    vector[hash % dims] += weight;
    vector[(hash >>> 8) % dims] += weight * 0.5;
  };
  for (const word of words) {
    add(word, 1);
    if (word.length >= 3) {
      for (let i = 0; i + 3 <= word.length; i += 1) add(`#${word.slice(i, i + 3)}`, 0.35);
    }
  }
  let norm = 0;
  for (let i = 0; i < dims; i += 1) norm += vector[i] * vector[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dims; i += 1) vector[i] /= norm;
  return vector;
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Embeds one or more texts. Returns Float32Array vectors.
 * Falls back to the local embedder if the remote provider is missing or fails.
 */
export async function embedTexts({ config, texts, fetchImpl = fetch }) {
  const list = Array.isArray(texts) ? texts : [texts];
  const baseUrl = String(config?.baseUrl ?? '').replace(/\/+$/, '');
  if (baseUrl && config?.model) {
    try {
      const response = await fetchImpl(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: config.model, input: list }),
        signal: AbortSignal.timeout(15000),
      });
      if (response.ok) {
        const json = await response.json();
        const data = json?.data ?? [];
        if (data.length === list.length) {
          return data.map((item) => Float32Array.from(item.embedding ?? []));
        }
      }
    } catch {
      // Fall through to the local embedder.
    }
  }
  return list.map((text) => localEmbed(text));
}
