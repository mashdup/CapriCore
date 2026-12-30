#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
import { randomBytes } from 'node:crypto';
import { loadConfig, publicConfig } from './config.mjs';
import { Store } from './store/db.mjs';
import { AgentCore } from './agent/core.mjs';
import { loadExtensions } from './extensions.mjs';
import { MemoryService } from './memory.mjs';
import { createApp } from './server/http.mjs';

async function probe(url, headers = {}) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(4000), headers });
    await response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

function originHealth(baseUrl) {
  try {
    return `${new URL(baseUrl).origin}/health`;
  } catch {
    return null;
  }
}

async function status(config) {
  const auth = (key) => (key ? { authorization: `Bearer ${key}` } : {});
  const [llm, stt, tts] = await Promise.all([
    probe(`${config.llm.baseUrl}/models`, auth(config.llm.apiKey)),
    probe(originHealth(config.stt.baseUrl), auth(config.stt.apiKey)),
    probe(originHealth(config.tts.baseUrl), auth(config.tts.apiKey)),
  ]);
  return { llm, stt, tts };
}

async function main() {
  const command = process.argv[2] ?? 'serve';
  const config = loadConfig();

  if (command === 'doctor') {
    const providers = await status(config);
    console.log(JSON.stringify({ config: publicConfig(config), providers }, null, 2));
    const allUp = providers.llm && providers.stt && providers.tts;
    if (!allUp) process.exitCode = 1;
    return;
  }

  const store = new Store(config.dataDir);
  store.ensureSession({
    id: 'default',
    title: config.character?.name ?? 'Capri',
    character: config.character?.id ?? 'capri',
  });
  const memory = new MemoryService({ store, config });
  void memory.embedMissing().catch(() => {});
  void memory.maybeCurate().catch(() => {});
  const curateTimer = setInterval(
    () => {
      void memory.maybeCurate().catch(() => {});
    },
    6 * 60 * 60 * 1000,
  );
  curateTimer.unref?.();
  const extensions = await loadExtensions();
  const agent = new AgentCore({ config, store, memory, extensions });
  const token = process.env.CAPRI_LITE_TOKEN || randomBytes(32).toString('hex');
  const server = createApp({ config, store, agent, token });

  const host = config.server.host;
  const port = config.server.port;
  server.listen(port, host, () => {
    console.log(`Capri Lite core listening on http://${host}:${port}`);
    console.log(`  LLM  ${config.llm.baseUrl} (${config.llm.model})`);
    console.log(`  STT  ${config.stt.baseUrl}`);
    console.log(`  TTS  ${config.tts.baseUrl} (voice: ${config.tts.voice})`);
    console.log(`  data ${config.dataDir}`);
    if (extensions.names.length) console.log(`  extensions ${extensions.names.join(', ')}`);
    for (const failure of extensions.errors)
      console.warn(`  extension error (${failure.file}): ${failure.error}`);
  });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // When launched by the desktop shell, exit if the parent closes our stdin pipe.
  if (process.env.CAPRI_LITE_LIFELINE === 'stdin') {
    process.stdin.resume();
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.on('error', shutdown);
  }
}

main().catch((error) => {
  console.error(String(error?.stack ?? error));
  process.exit(1);
});
