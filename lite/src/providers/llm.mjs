// SPDX-License-Identifier: GPL-3.0-only
/** OpenAI-compatible chat client: streaming, tool calls, and credentials. */

function authHeaders(apiKey) {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

function withTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs ?? 120000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function normalizeToolCalls(raw) {
  const byIndex = new Map();
  for (const call of raw ?? []) {
    if (!call || typeof call !== 'object') continue;
    const index = Number.isInteger(call.index) ? call.index : byIndex.size;
    const existing = byIndex.get(index) ?? { id: '', name: '', arguments: '' };
    if (call.id) existing.id = call.id;
    const fn = call.function ?? {};
    if (fn.name) existing.name = fn.name;
    if (typeof fn.arguments === 'string') existing.arguments += fn.arguments;
    else if (fn.arguments && typeof fn.arguments === 'object')
      existing.arguments += JSON.stringify(fn.arguments);
    byIndex.set(index, existing);
  }
  return [...byIndex.values()]
    .filter((call) => call.name)
    .map((call, i) => ({
      id: call.id || `call_${i}`,
      name: call.name,
      arguments: call.arguments || '{}',
    }));
}

async function* sseLines(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        yield raw;
      }
    }
    if (buffer.trim()) yield buffer;
  } finally {
    reader.releaseLock();
  }
}

/**
 * @param {object} opts
 * @param {object} opts.config - config.llm
 * @param {object[]} opts.messages
 * @param {object[]} [opts.tools] - OpenAI function tool schemas
 * @param {(text:string)=>void} [opts.onDelta]
 * @param {AbortSignal} [opts.signal]
 */
export async function chat({ config, messages, tools, onDelta, signal, fetchImpl = fetch }) {
  const body = {
    model: config.model,
    messages,
    temperature: config.temperature ?? 0.8,
    max_tokens: config.maxTokens ?? 1024,
    stream: true,
  };
  if (tools?.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...authHeaders(config.apiKey),
    },
    body: JSON.stringify(body),
    signal: withTimeout(signal, config.timeoutMs),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    const error = new Error(`LLM HTTP ${response.status}: ${detail.slice(0, 500)}`);
    error.status = response.status;
    throw error;
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream') || !response.body) {
    // Non-streaming fallback: some servers ignore stream=true.
    const json = await response.json();
    return handleNonStreaming(json, onDelta);
  }

  let content = '';
  const toolCallsRaw = [];
  let finishReason = null;
  let usage = null;
  let sawData = false;

  for await (const block of sseLines(response.body)) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      if (data === '[DONE]') continue;
      let packet;
      try {
        packet = JSON.parse(data);
      } catch {
        continue;
      }
      sawData = true;
      if (packet.usage) usage = packet.usage;
      const choice = packet.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        onDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length)
        toolCallsRaw.push(...delta.tool_calls);
    }
  }

  if (!sawData) throw new Error('LLM returned an empty event stream');
  return { content, toolCalls: normalizeToolCalls(toolCallsRaw), finishReason, usage };
}

/**
 * One-shot non-streaming completion for utility calls (fact extraction, summaries).
 */
export async function complete({
  config,
  messages,
  maxTokens,
  temperature,
  signal,
  fetchImpl = fetch,
}) {
  const body = {
    model: config.model,
    messages,
    temperature: temperature ?? 0.3,
    max_tokens: maxTokens ?? 512,
    stream: false,
  };
  const response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...authHeaders(config.apiKey),
    },
    body: JSON.stringify(body),
    signal: withTimeout(signal, config.timeoutMs),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    const error = new Error(`LLM HTTP ${response.status}: ${detail.slice(0, 300)}`);
    error.status = response.status;
    throw error;
  }
  const json = await response.json();
  const choice = json?.choices?.[0];
  return {
    content: typeof choice?.message?.content === 'string' ? choice.message.content : '',
    usage: json?.usage ?? null,
  };
}

function handleNonStreaming(json, onDelta) {
  const choice = json?.choices?.[0];
  const message = choice?.message ?? {};
  const content = typeof message.content === 'string' ? message.content : '';
  if (content) onDelta?.(content);
  return {
    content,
    toolCalls: normalizeToolCalls(message.tool_calls),
    finishReason: choice?.finish_reason ?? null,
    usage: json?.usage ?? null,
  };
}
