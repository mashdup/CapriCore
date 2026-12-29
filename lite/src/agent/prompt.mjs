// SPDX-License-Identifier: GPL-3.0-only
import { PERSONALITY_PROMPT_HEADER } from '../character/personality.mjs';
import { communicationInstruction } from '../character/communication.mjs';

export function buildSystemPrompt({
  personality,
  style = 'neutral',
  characterId = 'capri',
  characterName = 'Capri',
  facts = [],
  toolNames = [],
  summary = null,
}) {
  const header =
    characterName === 'Capri' ? PERSONALITY_PROMPT_HEADER : 'ACTIVE CHARACTER (PERSONALITY.md):';
  const sections = [`${header}\n${personality}`];

  sections.push(communicationInstruction(style, characterId));

  sections.push(
    [
      'CONVERSATION RULES:',
      '- Stay in character and reply in the language the owner uses.',
      '- Keep replies concise and conversational; they are sometimes spoken aloud.',
      '- Speak directly and naturally in character; follow the owner’s preferred tone.',
      '- Never claim a real-world action you did not actually take.',
      '- Your saved memory and conversation history are stored locally and persist across restarts. Never claim you lose memory or cannot remember after a restart; use `recall` to check saved facts.',
      '- You can see the screen only when a screenshot is attached or provided by the `look_at_screen` tool; never claim to see it otherwise.',
      '- The owner may attach images or files to a message; use them when relevant.',
      '- You may start a reply with one expression tag: [mood:happy|playful|curious|surprised|sad|sleepy|excited|shy|laughing|calm]. The app shows it on your avatar and strips it from the stored text.',
    ].join('\n'),
  );

  if (summary) {
    sections.push(`CONVERSATION SUMMARY SO FAR:\n${summary}`);
  }

  if (toolNames.length) {
    sections.push(
      [
        'TOOLS:',
        `You can call these tools when useful: ${toolNames.join(', ')}.`,
        '- Use `remember` for durable facts the owner shares (name, preferences, important dates). Saved facts persist across restarts.',
        '- Use `recall` before answering when the owner references something from the past.',
        '- Use `look_at_screen` when the owner asks what is on their screen or about something visual on their desktop.',
        '- Do not mention tool names or JSON to the owner; just use the result naturally.',
      ].join('\n'),
    );
  }

  if (facts.length) {
    const lines = facts
      .map((fact) => {
        const date = new Date(fact.created_at ?? Date.now()).toISOString().slice(0, 10);
        const kind = fact.kind && fact.kind !== 'fact' ? ` ${fact.kind}` : '';
        return `- [${date}${kind}] ${fact.text}`;
      })
      .join('\n');
    sections.push(`WHAT YOU REMEMBER ABOUT THE OWNER (dated):\n${lines}`);
  }

  const now = new Date();
  sections.push(
    `CURRENT TIME: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone}).`,
  );

  return sections.join('\n\n');
}
