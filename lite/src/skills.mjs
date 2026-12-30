// SPDX-License-Identifier: GPL-3.0-only
// On-demand skills (Agent Skills layout: <dir>/<name>/SKILL.md with frontmatter).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_SKILL_DIRS = [
  path.join(LITE_ROOT, 'skills'),
  path.join(LITE_ROOT, 'data', 'skills'),
];

function parseFrontmatter(text) {
  const value = String(text ?? '');
  if (!value.startsWith('---')) return { meta: {}, body: value };
  const end = value.indexOf('\n---', 3);
  if (end < 0) return { meta: {}, body: value };
  const meta = {};
  for (const line of value.slice(3, end).split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    meta[match[1].toLowerCase()] = match[2].trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: value.slice(end + 4).replace(/^\s+/, '') };
}

/** Discovers skill directories and returns metadata plus full instructions. */
export function discoverSkills({ dirs = DEFAULT_SKILL_DIRS } = {}) {
  const skills = [];
  const seen = new Set();
  for (const dir of dirs ?? []) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dir, entry.name, 'SKILL.md');
      try {
        if (!statSync(file).isFile()) continue;
      } catch {
        continue;
      }
      const text = readFileSync(file, 'utf8');
      const { meta, body } = parseFrontmatter(text);
      const name = String(meta.name || entry.name)
        .trim()
        .slice(0, 64);
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      const fallback = body
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line && !line.startsWith('#'));
      const description = String(meta.description || fallback || name)
        .trim()
        .slice(0, 240);
      skills.push({
        name,
        description,
        file,
        dir: path.dirname(file),
        instructions: body.trim(),
      });
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

export function createSkillRegistry({ dirs } = {}) {
  const resolvedDirs = Array.isArray(dirs) && dirs.length ? dirs : DEFAULT_SKILL_DIRS;
  return {
    dirs: resolvedDirs,
    list: () => discoverSkills({ dirs: resolvedDirs }),
    read(name) {
      const wanted = String(name ?? '')
        .trim()
        .toLowerCase();
      if (!wanted) return null;
      return (
        discoverSkills({ dirs: resolvedDirs }).find(
          (skill) =>
            skill.name.toLowerCase() === wanted ||
            path.basename(skill.dir).toLowerCase() === wanted,
        ) ?? null
      );
    },
  };
}
