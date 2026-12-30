// SPDX-License-Identifier: GPL-3.0-only
// Stateful task plan tool: persisted as a session entry (rendered in the work trace).
export default function todoExtension(pi) {
  pi.registerTool({
    name: 'todo_write',
    description:
      'Create or update the task plan for multi-step work (steps with status pending/active/done/blocked). Use for tasks that need several tool steps so progress stays visible; mark steps done as you finish and keep it short.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        items: {
          type: 'array',
          maxItems: 30,
          description: 'Ordered plan steps.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', description: 'Short stable id (optional).' },
              title: { type: 'string', description: 'What the step is.' },
              status: {
                type: 'string',
                enum: ['pending', 'active', 'done', 'blocked'],
                description: 'Step status.',
              },
              note: { type: 'string', description: 'Optional short note.' },
            },
            required: ['title'],
          },
        },
      },
      required: ['items'],
    },
    async execute({ items }, ctx) {
      if (!Array.isArray(items)) throw new Error('items must be an array.');
      const clean = items
        .slice(0, 30)
        .map((item, index) => ({
          id: String(item?.id ?? `step-${index + 1}`).slice(0, 24),
          title: String(item?.title ?? '')
            .trim()
            .slice(0, 200),
          status: ['pending', 'active', 'done', 'blocked'].includes(item?.status)
            ? item.status
            : 'pending',
          ...(item?.note ? { note: String(item.note).trim().slice(0, 240) } : {}),
        }))
        .filter((item) => item.title);
      if (!clean.length) throw new Error('Provide at least one step with a title.');
      if (ctx?.store && ctx.sessionId) {
        ctx.store.addEntry(ctx.sessionId, {
          kind: 'event',
          role: 'assistant',
          content: '',
          data: { type: 'todo', items: clean },
        });
      }
      return { items: clean };
    },
  });
}
