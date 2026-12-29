// SPDX-License-Identifier: GPL-3.0-only
/** Text-to-speech over an OpenAI-compatible /audio/speech endpoint. */

function authHeaders(apiKey) {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

function withTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs ?? 120000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function speechRequest({ config, text, voice, format, signal, fetchImpl }) {
  return fetchImpl(`${config.baseUrl}/audio/speech`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'audio/*, application/json',
      ...authHeaders(config.apiKey),
    },
    body: JSON.stringify({
      model: config.model ?? '',
      input: text,
      voice,
      response_format: format,
    }),
    signal: withTimeout(signal, config.timeoutMs),
  });
}

function parseVoices(detail) {
  try {
    return JSON.parse(detail).voices ?? [];
  } catch {
    return [];
  }
}

/**
 * Opens a speech request and returns the raw (possibly streaming) Response.
 * Handles an unavailable configured voice and a busy (409) server.
 */
export async function openSpeechStream({ config, text, voice, format, signal, fetchImpl = fetch }) {
  const resolvedFormat = format ?? config.format ?? 'wav';
  let currentVoice = voice ?? config.voice;
  let response = await speechRequest({
    config,
    text,
    voice: currentVoice,
    format: resolvedFormat,
    signal,
    fetchImpl,
  });

  // Unknown voice: retry once with an available voice (never the retired "wife").
  if (response.status === 400) {
    const detail = await response.text().catch(() => '');
    const voices = parseVoices(detail);
    const fallback = voices.find((name) => name !== currentVoice && name !== 'wife') ?? voices[0];
    if (voices.length && fallback && fallback !== currentVoice) {
      console.warn(`TTS voice "${currentVoice}" unavailable; using "${fallback}".`);
      currentVoice = fallback;
      response = await speechRequest({
        config,
        text,
        voice: currentVoice,
        format: resolvedFormat,
        signal,
        fetchImpl,
      });
    } else {
      const error = new Error(`TTS HTTP 400: ${detail.slice(0, 500)}`);
      error.status = 400;
      throw error;
    }
  }

  // Busy server (single generation slot): bounded retry with backoff.
  for (let attempt = 0; !response.ok && response.status === 409 && attempt < 12; attempt += 1) {
    await response.body?.cancel().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, Math.min(150 * (attempt + 1), 800)));
    signal?.throwIfAborted();
    response = await speechRequest({
      config,
      text,
      voice: currentVoice,
      format: resolvedFormat,
      signal,
      fetchImpl,
    });
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    const error = new Error(`TTS HTTP ${response.status}: ${detail.slice(0, 500)}`);
    error.status = response.status;
    throw error;
  }

  const sampleRate = Number(response.headers.get('x-sample-rate')) || 24000;
  return {
    response,
    voice: currentVoice,
    format: resolvedFormat,
    sampleRate,
    contentType:
      response.headers.get('content-type') ??
      (resolvedFormat === 'pcm' ? 'audio/pcm' : 'audio/wav'),
  };
}

/** Buffered synthesis: returns the complete audio as a Buffer. */
export async function synthesize({ config, text, voice, format, signal, fetchImpl = fetch }) {
  const {
    response,
    contentType,
    format: usedFormat,
    sampleRate,
  } = await openSpeechStream({
    config,
    text,
    voice,
    format: format ?? config.format ?? 'wav',
    signal,
    fetchImpl,
  });
  const audio = Buffer.from(await response.arrayBuffer());
  return { audio, contentType, format: usedFormat, sampleRate };
}
