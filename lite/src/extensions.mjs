// SPDX-License-Identifier: GPL-3.0-only
// Minimal extension loader: modules can register tools and intercept tool calls.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LITE_ROOT } from './skills.mjs';

export const DEFAULT_EXTENSION_DIRS = [
  path.join(LITE_ROOT, 'extensions'),
  path.join(LITE_ROOT, 'data', 'extensions'),
];

/**
 * Loads `.mjs`/`.js` extension modules from the extension directories.
 * Each module default-exports a factory `(pi) => void|Promise<void>` where `pi` provides
 * `registerTool(tool)` and `on('tool_call', handler)`.
 */
export async function loadExtensions({ dirs = DEFAULT_EXTENSION_DIRS } = {}) {
  const tools = {};
  const toolCallHandlers = [];
  const names = [];
  const errors = [];
  for (const dir of dirs ?? []) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !/\.m?js$/i.test(entry.name)) continue;
      const file = path.join(dir, entry.name);
      const name = path.basename(entry.name, path.extname(entry.name));
      try {
        const module = await import(pathToFileURL(file).href);
        const factory = module.default ?? module.extension;
        if (!factory) continue;
        const api = {
          name,
          registerTool(tool) {
            if (
              !tool?.name ||
              typeof tool.execute !== 'function' ||
              typeof tool.description !== 'string' ||
              !tool.parameters
            )
              throw new Error(`Extension registered an invalid tool: ${tool?.name ?? 'unnamed'}`);
            tools[tool.name] = tool;
          },
          on(event, handler) {
            if (event === 'tool_call' && typeof handler === 'function')
              toolCallHandlers.push({ extension: name, handler });
          },
        };
        if (typeof factory === 'function') await factory(api);
        names.push(name);
      } catch (error) {
        errors.push({ file, error: String(error?.message ?? error) });
      }
    }
  }
  return { tools, toolCallHandlers, names, errors };
}
