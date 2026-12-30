// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discoverSkills, createSkillRegistry } from '../src/skills.mjs';
import { buildSystemPrompt } from '../src/agent/prompt.mjs';

test('skills are discovered from SKILL.md frontmatter and read on demand', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capri-lite-skills-'));
  try {
    mkdirSync(path.join(dir, 'sample'));
    writeFileSync(
      path.join(dir, 'sample', 'SKILL.md'),
      `---
name: sample-skill
description: Does sample things when asked.
---
# Sample
Step one.
`,
    );
    const skills = discoverSkills({ dirs: [dir] });
    assert.equal(skills.length, 1);
    assert.equal(skills[0].name, 'sample-skill');
    assert.equal(skills[0].description, 'Does sample things when asked.');
    assert.match(skills[0].instructions, /Step one/);

    const registry = createSkillRegistry({ dirs: [dir] });
    assert.equal(registry.list().length, 1);
    assert.match(registry.read('sample-skill').instructions, /Step one/);
    assert.match(registry.read('sample').instructions, /Step one/);
    assert.equal(registry.read('missing'), null);

    // Bundled repo skills exist.
    const bundled = createSkillRegistry()
      .list()
      .map((skill) => skill.name);
    assert.ok(bundled.includes('browser-research'));
    assert.ok(bundled.includes('coding-task'));
    assert.ok(bundled.includes('form-filling'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('system prompt advertises skills on demand only when load_skill is available', () => {
  const skills = [{ name: 'browser-research', description: 'Research pages' }];
  const prompt = buildSystemPrompt({
    personality: 'You are Capri.',
    toolNames: ['remember', 'load_skill'],
    skills,
  });
  assert.match(prompt, /load_skill/);
  assert.match(prompt, /browser-research — Research pages/);
  const withoutTool = buildSystemPrompt({
    personality: 'You are Capri.',
    toolNames: ['remember'],
    skills,
  });
  assert.ok(!withoutTool.includes('browser-research'));
  // Commentary guidance is included in tool rules.
  assert.match(prompt, /Working commentary/);
});
