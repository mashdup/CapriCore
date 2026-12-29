// SPDX-License-Identifier: GPL-3.0-only
/** Speech-to-text over an OpenAI-compatible /audio/transcriptions endpoint. */

function authHeaders(apiKey) {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

export async function transcribe({
  config,
  audio,
  filename = 'speech.webm',
  mimeType = 'audio/webm',
  language,
  signal,
  fetchImpl = fetch,
}) {
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mimeType }), filename);
  form.append('model', config.model ?? '');
  form.append('language', language ?? config.language ?? '');

  const response = await fetchImpl(`${config.baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: authHeaders(config.apiKey),
    body: form,
    signal: AbortSignal.timeout(config.timeoutMs ?? 120000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    const error = new Error(`STT HTTP ${response.status}: ${detail.slice(0, 500)}`);
    error.status = response.status;
    throw error;
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const json = await response.json();
    return { text: String(json.text ?? json.transcript ?? '').trim() };
  }
  return { text: (await response.text()).trim() };
}
