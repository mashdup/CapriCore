// SPDX-License-Identifier: GPL-3.0-only
import { chat, complete } from '../providers/llm.mjs';
import { openAiTools, executeTool, TOOLS, isToolAvailable } from './tools.mjs';
import { buildSystemPrompt } from './prompt.mjs';
import { MemoryService } from '../memory.mjs';
import { createSkillRegistry } from '../skills.mjs';
import {
  readPersonality,
  savePersonality,
  resetPersonality,
  defaultPersonality,
} from '../character/personality.mjs';
import {
  readCommunicationStyle,
  saveCommunicationStyle,
  COMMUNICATION_STYLES,
  STYLE_IDS,
} from '../character/communication.mjs';

const MOOD_TAG = /^\s*\[mood:([a-z]+)\]\s*/i;
const BARE_MOOD_TAG = /^\s*\[([a-z]+)\]\s*/i;
const KNOWN_MOODS = new Set([
  'happy',
  'playful',
  'curious',
  'surprised',
  'sad',
  'sleepy',
  'excited',
  'shy',
  'laughing',
  'calm',
  'wink',
  'skeptical',
  'neutral',
]);
const DEFAULT_CONTEXT = {
  maxHistoryMessages: 24,
  maxContextChars: 24000,
  keepRecentMessages: 8,
  summarize: true,
};
const MAX_ENTRY_RESULT_CHARS = 16000;
const MAX_COMMENTARY_NOTES = 4;
const MAX_COMMENTARY_CHARS = 280;

const ACTION_CLAIM_PATTERNS = [
  /\bi(?:\s+(?:have|just|already|actually|also)|'ve){0,2}\s+(?:opened|launched|started|sent|ran|executed|wrote|saved|created|deleted|removed|checked|searched|browsed|visited|took|clicked|typed|painted|navigated|downloaded|installed|moved|copied|closed|enabled|disabled|fixed|found)\b/i,
  /^\s*(?:done\b|there\b|found it\b|opened\b|sent\b)/i,
  /\b(?:there it is|there you go|it'?s open(?:ed)?|it is open(?:ed)?|now open|opened it|sent it|it'?s done|all set|exit code 0|found it)\b/i,
  /\b(?:task manager|browser|page|window|app|program|process|file|folder)\s+(?:is|'s)\s+(?:open|up|running|closed|started|done)\b/i,
];
const OFFER_PATTERNS = [
  /\b(?:want me to|would you like me to|should i|shall i|do you want me to|i can do that|i could do that|let me know if you (?:want|need)|just say the word|say the word|would you like that)\b/i,
  /\bi(?:'ll| will| can|could|would|am going to|'m going to)\s+(?:go ahead and\s+)?(?:open|check|look|search|browse|run|read|write|take|grab|pull|find|do that|handle that|take care of)\b/i,
];
const REFUSAL_PATTERNS = [
  /\bi\s+(?:can'?t|cannot|can not|am unable to|am not able to)\b/i,
  /\bi(?:'m| am) (?:not able|unable) to\b/i,
  /\bi\s+(?:don'?t|do not) have (?:access|internet|web|browsing|a browser|tools|the ability)\b/i,
];

/** True when a no-tool reply claims an action happened or offers to do it. */
export function needsToolNudge(text) {
  const value = String(text ?? '');
  if (!value.trim()) return false;
  return [...ACTION_CLAIM_PATTERNS, ...OFFER_PATTERNS, ...REFUSAL_PATTERNS].some((pattern) =>
    pattern.test(value),
  );
}

const TOOL_NUDGE =
  'AUTOMATIC TOOL CHECK: your previous reply did not call any tool. If the owner asked you to do something a tool can do (open a program or URL, run a command, browse a page, take a screenshot, read/write files, search, remember, check time/screen), call the right tool NOW in this reply and then answer from its real result. Do not offer, ask permission, or claim an action you did not perform with a tool. If the owner only wanted conversation, reply normally without pretending anything happened.';

function sanitizeTitle(raw) {
  let text = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  text = text.replace(/^title\s*[:\-]\s*/i, '');
  text = text.replace(/^["'`*#\s]+|["'`*\s]+$/g, '');
  if (!text) return '';
  if (text.length > 60) text = `${text.slice(0, 57).trimEnd()}…`;
  return text.slice(0, 60);
}

function stripMoodTag(text) {
  const explicit = MOOD_TAG.exec(text);
  if (explicit) return { mood: explicit[1].toLowerCase(), text: text.slice(explicit[0].length) };
  const bare = BARE_MOOD_TAG.exec(text);
  if (bare && KNOWN_MOODS.has(bare[1].toLowerCase()))
    return { mood: bare[1].toLowerCase(), text: text.slice(bare[0].length) };
  return { mood: null, text };
}

/** Builds the OpenAI message content, adding text/image attachments when present. */
export function messageContentForLlm(message, { includeImages = false } = {}) {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  if (!attachments.length) return message.content;
  const textParts = [];
  if (message.content) textParts.push(message.content);
  const images = [];
  for (const attachment of attachments) {
    if (attachment.kind === 'image' && attachment.dataUrl) {
      if (includeImages) images.push(attachment.dataUrl);
      else textParts.push(`[image attached: ${attachment.name ?? 'image'}]`);
    } else if (attachment.kind === 'text' && typeof attachment.text === 'string') {
      const suffix = attachment.truncated ? ' (truncated)' : '';
      textParts.push(`[Attachment: ${attachment.name ?? 'file'}${suffix}]\n${attachment.text}`);
    } else {
      textParts.push(`[attachment: ${attachment.name ?? 'file'}]`);
    }
  }
  const text = textParts.join('\n\n');
  if (!images.length) return text;
  return [
    { type: 'text', text },
    ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];
}

/** Converts one session entry into an OpenAI message shape (or null for non-model entries). */
function modelItemForEntry(entry, attachmentsById, { includeImages = false } = {}) {
  if (entry.kind === 'message') {
    if (entry.role === 'user') {
      const attachments = attachmentsById.get(Number(entry.data?.messageId)) ?? [];
      return {
        role: 'user',
        content: messageContentForLlm({ content: entry.content, attachments }, { includeImages }),
      };
    }
    if (entry.role === 'assistant') return { role: 'assistant', content: entry.content };
    return null;
  }
  if (entry.kind === 'assistant_step') {
    const calls = Array.isArray(entry.data?.toolCalls) ? entry.data.toolCalls : [];
    return {
      role: 'assistant',
      content: entry.content || null,
      ...(calls.length
        ? {
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          }
        : {}),
    };
  }
  if (entry.kind === 'tool_result') {
    return {
      role: 'tool',
      tool_call_id: entry.data?.toolCallId ?? `call_${entry.id}`,
      content: entry.content || '{}',
    };
  }
  return null;
}

function entryProjection(entries, attachmentsById) {
  const items = [];
  for (const entry of entries) {
    const item = modelItemForEntry(entry, attachmentsById);
    if (item) items.push({ entry, item });
  }
  return items;
}

/** Finds a safe suffix start (never splitting a tool call from its results). */
function safeSuffixStart(projected, keepCount) {
  if (!projected.length) return 0;
  let start = projected.length;
  let count = 0;
  while (start > 0 && count < keepCount) {
    start -= 1;
    count += 1;
  }
  while (start > 0 && projected[start].entry.kind === 'tool_result') start -= 1;
  return start;
}

export class AgentCore {
  constructor({
    config,
    store,
    fetchImpl = fetch,
    personality,
    memory,
    captureScreen,
    skills,
    extensions,
  }) {
    this.config = config;
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.personalityOverride = personality;
    this.memory = memory ?? new MemoryService({ store, config, fetchImpl });
    this.captureScreen = captureScreen;
    const skillDirs = Array.isArray(config?.skills?.dirs) ? config.skills.dirs : undefined;
    this.skills = skills ?? createSkillRegistry({ dirs: skillDirs });
    this.extensionTools = extensions?.tools ?? {};
    this.toolCallHandlers = extensions?.toolCallHandlers ?? [];
  }

  get maxIterations() {
    return Math.max(1, this.config.tools?.maxIterations ?? 100);
  }

  get factoryFile() {
    return this.config.personalityFile;
  }

  get characterId() {
    return this.config.character?.id ?? 'capri';
  }

  get characterName() {
    return this.config.character?.name ?? 'Capri';
  }

  /** Tool names enabled in config and currently permitted (e.g. shell/files) plus extension tools. */
  availableToolNames() {
    const base = (this.config.tools?.enabled ?? [])
      .filter((name) => Object.hasOwn(TOOLS, name))
      .filter((name) => isToolAvailable(name, this.config));
    for (const name of Object.keys(this.extensionTools)) {
      if (!base.includes(name)) base.push(name);
    }
    return base;
  }

  /** Current personality, communication style and selectable style ids. */
  characterInfo() {
    return {
      id: this.characterId,
      name: this.characterName,
      personality:
        this.personalityOverride ??
        readPersonality({ dataDir: this.config.dataDir, factoryFile: this.factoryFile }),
      style: readCommunicationStyle(this.config.dataDir),
      styles: STYLE_IDS.map((id) => ({ id, description: COMMUNICATION_STYLES[id] })),
    };
  }

  setStyle(style) {
    return saveCommunicationStyle(this.config.dataDir, style);
  }

  setPersonality(text) {
    const value = savePersonality(
      { dataDir: this.config.dataDir, factoryFile: this.factoryFile },
      text,
    );
    this.personalityOverride = undefined;
    return value;
  }

  resetPersonality() {
    const value = resetPersonality({
      dataDir: this.config.dataDir,
      factoryFile: this.factoryFile,
    });
    this.personalityOverride = undefined;
    return value.value ?? defaultPersonality(this.factoryFile);
  }

  async systemPrompt(text, sessionId, ambient = null, summaryOverride = undefined) {
    const personality =
      this.personalityOverride ??
      readPersonality({ dataDir: this.config.dataDir, factoryFile: this.factoryFile });
    const style = readCommunicationStyle(this.config.dataDir);
    const facts = text ? await this.memory.recall(text, 8) : [];
    const storedSummary = sessionId ? (this.store.getSummary?.(sessionId)?.content ?? null) : null;
    const summary = summaryOverride !== undefined ? summaryOverride : storedSummary;
    const toolNames = this.availableToolNames();
    const skills = toolNames.includes('load_skill') ? (this.skills?.list?.() ?? []) : [];
    return buildSystemPrompt({
      personality,
      style,
      characterId: this.characterId,
      characterName: this.characterName,
      facts,
      toolNames,
      summary,
      ambient,
      skills,
    });
  }

  /**
   * Builds the conversation history for the model from the active session entries,
   * compacting older entries into a compaction entry when the budget is exceeded.
   */
  async buildHistory(sessionId, { forceCompact = false } = {}) {
    const context = { ...DEFAULT_CONTEXT, ...(this.config.context ?? {}) };
    const maxMessages = Math.max(2, Number(context.maxHistoryMessages) || 24);
    const maxChars = Math.max(1000, Number(context.maxContextChars) || 24000);
    const keepRecent = Math.max(2, Number(context.keepRecentMessages) || 8);
    const entries = this.store.entries?.(sessionId) ?? [];
    if (!entries.length) {
      return this.buildLegacyHistory(sessionId, { context, maxMessages, maxChars, keepRecent });
    }

    const attachmentsById = new Map(
      (this.store.messages?.(sessionId) ?? []).map((message) => [
        message.id,
        message.attachments ?? [],
      ]),
    );
    const compactions = entries.filter((entry) => entry.kind === 'compaction');
    let summary = null;
    let active = entries.filter((entry) => entry.kind !== 'compaction');
    if (compactions.length) {
      const last = compactions.at(-1);
      summary = last.content || null;
      const firstKept = Number(last.data?.firstKeptEntryId ?? 0);
      active = entries.filter(
        (entry) =>
          entry.kind !== 'compaction' && (firstKept ? entry.id >= firstKept : entry.id > last.id),
      );
    }
    let projected = entryProjection(active, attachmentsById);
    const totalChars = projected.reduce(
      (sum, item) => sum + String(item.entry.content ?? '').length,
      0,
    );
    const overBudget = forceCompact || projected.length > maxMessages || totalChars > maxChars;

    if (overBudget && projected.length > keepRecent + 1) {
      const start = safeSuffixStart(projected, keepRecent);
      if (start > 0) {
        const older = projected.slice(0, start);
        const kept = projected.slice(start);
        let fresh = null;
        if (context.summarize !== false) {
          const olderMessages = older.map((item) => ({
            role: item.item.role,
            content:
              typeof item.item.content === 'string'
                ? item.item.content.slice(0, 800)
                : '[image attachment]',
          }));
          fresh = await this.memory.summarize(olderMessages);
        }
        if (fresh) {
          const combined = summary ? `${summary}\n${fresh}` : fresh;
          const trimmed = combined.slice(-4000);
          const firstKeptEntryId = kept[0].entry.id;
          const lastOlderMessageId =
            [...older]
              .reverse()
              .find((item) => item.entry.kind === 'message' && item.entry.data?.messageId)?.entry
              .data.messageId ?? 0;
          this.store.addEntry?.(sessionId, {
            kind: 'compaction',
            role: 'system',
            content: trimmed,
            data: { firstKeptEntryId, upToEntryId: older.at(-1).entry.id },
          });
          this.store.setSummary?.(sessionId, trimmed, lastOlderMessageId || older.at(-1).entry.id);
          summary = trimmed;
        }
        projected = kept;
      }
    } else if (projected.length > maxMessages) {
      projected = projected.slice(safeSuffixStart(projected, maxMessages));
    }

    // Include images only for the two most recent user messages that have them.
    const imageAllowedEntries = new Set();
    for (let index = projected.length - 1; index >= 0 && imageAllowedEntries.size < 2; index -= 1) {
      const { entry } = projected[index];
      if (entry.kind !== 'message' || entry.role !== 'user') continue;
      const attachments = attachmentsById.get(Number(entry.data?.messageId)) ?? [];
      if (attachments.some((attachment) => attachment.kind === 'image' && attachment.dataUrl))
        imageAllowedEntries.add(entry.id);
    }

    const history = [];
    let pending = new Set();
    const flushPending = () => {
      for (const id of pending) {
        history.push({
          role: 'tool',
          tool_call_id: id,
          content: JSON.stringify({ error: 'Tool call was interrupted.' }),
        });
      }
      pending = new Set();
    };
    for (const item of projected) {
      if (item.entry.kind === 'tool_result') {
        const callId = item.entry.data?.toolCallId;
        if (callId && pending.has(callId)) pending.delete(callId);
        history.push(item.item);
        continue;
      }
      if (pending.size) flushPending();
      if (item.entry.kind === 'assistant_step') {
        for (const call of item.entry.data?.toolCalls ?? []) pending.add(call.id);
      }
      history.push(
        modelItemForEntry(item.entry, attachmentsById, {
          includeImages: imageAllowedEntries.has(item.entry.id),
        }),
      );
    }
    if (pending.size) flushPending();
    return { history, summary };
  }

  /** Legacy message-table context path for sessions without entries. */
  async buildLegacyHistory(sessionId, { context, maxMessages, maxChars, keepRecent }) {
    const stored = this.store.messages(sessionId);
    let summary = this.store.getSummary(sessionId);
    let messages = summary
      ? stored.filter((message) => message.id > summary.upto_id)
      : stored.slice();

    const totalChars = messages.reduce(
      (sum, message) => sum + String(message.content ?? '').length,
      0,
    );
    const overBudget = messages.length > maxMessages || totalChars > maxChars;

    if (context.summarize !== false && overBudget && messages.length > keepRecent + 1) {
      const older = messages.slice(0, messages.length - keepRecent);
      const fresh = await this.memory.summarize(older);
      if (fresh) {
        const combined = summary?.content ? `${summary.content}\n${fresh}` : fresh;
        summary = this.store.setSummary(sessionId, combined.slice(-4000), older.at(-1).id);
        messages = messages.slice(-keepRecent);
      } else {
        messages = messages.slice(-Math.max(keepRecent, maxMessages));
      }
    } else if (messages.length > maxMessages) {
      messages = messages.slice(-maxMessages);
    }

    const imageAllowed = new Set();
    for (let index = messages.length - 1; index >= 0 && imageAllowed.size < 2; index -= 1) {
      const message = messages[index];
      if (
        message.role === 'user' &&
        (message.attachments ?? []).some(
          (attachment) => attachment.kind === 'image' && attachment.dataUrl,
        )
      )
        imageAllowed.add(message.id);
    }

    const history = messages.map((message) => ({
      role: message.role,
      content: messageContentForLlm(message, { includeImages: imageAllowed.has(message.id) }),
    }));
    return { history, summary: summary?.content ?? null };
  }

  /** Manually compacts the session history into a compaction entry. */
  async compactSession(sessionId) {
    this.store.ensureSession({
      id: sessionId,
      title: this.characterName,
      character: this.characterId,
    });
    this.store.backfillEntries?.(sessionId);
    const { history, summary } = await this.buildHistory(sessionId, { forceCompact: true });
    return { summary, historyCount: history.length };
  }

  /** Renames a session from its first exchange when it still has a default title. */
  async autoTitleSession(sessionId, userText, assistantText) {
    try {
      const session = this.store.session(sessionId);
      if (!session) return;
      const defaults = new Set([
        '',
        'new chat',
        'chat',
        String(this.characterName ?? '').toLowerCase(),
      ]);
      if (
        !defaults.has(
          String(session.title ?? '')
            .toLowerCase()
            .trim(),
        )
      )
        return;
      const title = await this.generateTitle(userText, assistantText);
      if (title) this.store.renameSession(sessionId, title);
    } catch {
      // Title generation is best-effort.
    }
  }

  async generateTitle(userText, assistantText) {
    const cleanUser = String(userText ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    let title = '';
    try {
      const { content } = await complete({
        config: this.config.llm,
        messages: [
          {
            role: 'system',
            content:
              'Create a short title for this conversation. Reply with ONLY the title: 2 to 6 words, no quotes, no trailing punctuation.',
          },
          {
            role: 'user',
            content: `Owner: ${cleanUser.slice(0, 500)}\nAssistant: ${String(assistantText ?? '').slice(0, 500)}`,
          },
        ],
        maxTokens: 256,
        temperature: 0.2,
        signal: AbortSignal.timeout(12000),
        fetchImpl: this.fetchImpl,
      });
      title = sanitizeTitle(content);
    } catch {
      // Fall back to a title derived from the owner's message.
    }
    if (!title) title = sanitizeTitle(cleanUser.split(/\s+/).slice(0, 6).join(' '));
    return title;
  }

  /**
   * Runs one conversational turn.
   */
  async runTurn({
    sessionId = 'default',
    text,
    emit = () => {},
    signal,
    appendUser = true,
    attachments = [],
    ambient = null,
    steer = null,
    approve = null,
  }) {
    const cleanText = String(text ?? '').trim();
    if (appendUser && !cleanText && !(Array.isArray(attachments) && attachments.length))
      throw new Error('Message text is required.');

    this.store.ensureSession({
      id: sessionId,
      title: this.characterName,
      character: this.characterId,
    });
    this.store.backfillEntries?.(sessionId);

    let promptText = cleanText;
    if (appendUser) {
      const userMessage = this.store.addMessage(
        sessionId,
        'user',
        cleanText,
        Array.isArray(attachments) ? attachments : [],
      );
      this.store.addEntry?.(sessionId, {
        kind: 'message',
        role: 'user',
        content: cleanText,
        data: { messageId: userMessage.id },
      });
      emit({ type: 'user', message: userMessage });
    } else {
      // Regenerate: drop the trailing assistant reply and reuse the last user turn.
      this.store.deleteTrailingAssistant(sessionId);
      const lastUser = this.store.lastUserMessage(sessionId);
      if (!lastUser) throw new Error('Nothing to regenerate.');
      promptText = lastUser.content;
    }

    const { history, summary } = await this.buildHistory(sessionId);
    const system = await this.systemPrompt(promptText, sessionId, ambient, summary);
    const messages = [{ role: 'system', content: system }, ...history];
    const tools = openAiTools(this.availableToolNames(), this.config);
    for (const [name, tool] of Object.entries(this.extensionTools)) {
      if (tools.some((entry) => entry.function.name === name)) continue;
      tools.push({
        type: 'function',
        function: { name, description: tool.description, parameters: tool.parameters },
      });
    }
    const ctx = {
      store: this.store,
      config: this.config,
      sessionId,
      memory: this.memory,
      captureScreen: this.captureScreen,
      skills: this.skills,
      signal,
      approve: typeof approve === 'function' ? approve : undefined,
    };

    let finalText = '';
    let mood = null;
    let usage = null;
    let streamed = '';
    let aborted = false;
    let usedTools = false;
    let nudged = false;
    let preNudgeText = '';
    let commentaryCount = 0;

    const drainSteering = () => {
      const raw = typeof steer === 'function' ? steer() : (steer?.drain?.() ?? []);
      if (!Array.isArray(raw) || !raw.length) return 0;
      let added = 0;
      for (const item of raw) {
        const value = String(item ?? '').trim();
        if (!value) continue;
        const message = this.store.addMessage(sessionId, 'user', value, []);
        this.store.addEntry?.(sessionId, {
          kind: 'message',
          role: 'user',
          content: value,
          data: { messageId: message.id },
        });
        emit({ type: 'user', message, steering: true });
        messages.push({ role: 'user', content: value });
        added += 1;
      }
      return added;
    };

    const runToolCall = async (call, args) => {
      let rawArgs = args;
      if (this.toolCallHandlers.length) {
        let parsed = null;
        try {
          parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs ?? {});
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed === 'object') {
          for (const { handler, extension } of this.toolCallHandlers) {
            try {
              const decision = await handler({ name: call.name, args: parsed, sessionId }, ctx);
              if (decision && decision.allow === false) {
                return {
                  error: String(decision.reason ?? `Blocked by the ${extension} extension.`),
                };
              }
              if (decision && decision.arguments && typeof decision.arguments === 'object') {
                parsed = decision.arguments;
                rawArgs = JSON.stringify(parsed);
              }
            } catch (error) {
              return { error: `Extension ${extension} failed: ${String(error?.message ?? error)}` };
            }
          }
        }
      }
      const extensionTool = this.extensionTools[call.name];
      if (extensionTool) {
        try {
          const parsed =
            typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs ?? {});
          return { result: await extensionTool.execute(parsed, ctx) };
        } catch (error) {
          return { error: String(error?.message ?? error).slice(0, 500) };
        }
      }
      return executeTool(call.name, rawArgs, ctx);
    };

    try {
      for (let iteration = 0; iteration < this.maxIterations; iteration += 1) {
        signal?.throwIfAborted();
        drainSteering();
        streamed = '';
        let passText = '';
        const passDelta = (delta) => {
          passText += delta;
          streamed += delta;
          emit({ type: 'delta', text: delta });
        };
        const response = await chat({
          config: this.config.llm,
          messages,
          tools: tools.length ? tools : undefined,
          signal,
          fetchImpl: this.fetchImpl,
          onDelta: passDelta,
        });
        usage = response.usage ?? usage;

        if (!response.toolCalls.length) {
          const content = String(response.content ?? '');
          // Safety net: if she replied without calling any tool but claimed an
          // action happened (or offered to do it), nudge her once to actually act.
          if (
            content &&
            !usedTools &&
            !nudged &&
            iteration < this.maxIterations - 1 &&
            needsToolNudge(content)
          ) {
            nudged = true;
            preNudgeText = content;
            streamed = '';
            finalText = '';
            emit({ type: 'reset' });
            messages.push({ role: 'assistant', content });
            messages.push({ role: 'user', content: TOOL_NUDGE });
            continue;
          }
          finalText = content;
          break;
        }

        // Text alongside tool calls is working commentary at a meaningful point.
        const note = stripMoodTag(String(response.content ?? '')).text.trim();
        if (note) {
          const clipped =
            note.length > MAX_COMMENTARY_CHARS
              ? `${note.slice(0, MAX_COMMENTARY_CHARS - 1).trimEnd()}…`
              : note;
          if (commentaryCount < MAX_COMMENTARY_NOTES) {
            commentaryCount += 1;
            emit({ type: 'commentary', text: clipped });
          }
          emit({ type: 'answer_reset' });
          streamed = '';
          finalText = '';
        }
        this.store.addEntry?.(sessionId, {
          kind: 'assistant_step',
          role: 'assistant',
          content: note,
          data: {
            toolCalls: response.toolCalls.map((call) => ({
              id: call.id,
              name: call.name,
              arguments: call.arguments,
            })),
          },
        });
        messages.push({
          role: 'assistant',
          content: response.content || null,
          tool_calls: response.toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          })),
        });

        usedTools = true;
        for (let callIndex = 0; callIndex < response.toolCalls.length; callIndex += 1) {
          const call = response.toolCalls[callIndex];
          emit({ type: 'tool', id: call.id, name: call.name, status: 'start' });
          let outcome;
          if (signal?.aborted) {
            outcome = { error: 'Aborted by owner.' };
          } else {
            try {
              outcome = await runToolCall(call, call.arguments);
            } catch (error) {
              outcome = { error: String(error?.message ?? error) };
            }
          }
          let result = outcome.error ? { error: outcome.error } : outcome.result;
          let imageDataUrl = null;
          let imageLabel = "Screenshot of the owner's screen (just captured):";
          if (result && typeof result === 'object' && typeof result.imageDataUrl === 'string') {
            imageDataUrl = result.imageDataUrl;
            if (typeof result.imageLabel === 'string' && result.imageLabel)
              imageLabel = result.imageLabel;
            const { imageDataUrl: _omit, imageLabel: _omitLabel, ...rest } = result;
            result = rest;
          }
          const diffEvent =
            result && typeof result === 'object' && typeof result.diff === 'string' && result.diff
              ? {
                  diff: result.diff.slice(0, 6000),
                  ...(typeof result.path === 'string'
                    ? { file: result.path.split(/[\\/]/).pop() }
                    : {}),
                  ...(Number.isFinite(Number(result.additions))
                    ? { additions: Number(result.additions) }
                    : {}),
                  ...(Number.isFinite(Number(result.deletions))
                    ? { deletions: Number(result.deletions) }
                    : {}),
                }
              : {};
          emit({
            type: 'tool',
            id: call.id,
            name: call.name,
            status: 'done',
            ok: !outcome.error,
            ...diffEvent,
          });
          const resultContent = JSON.stringify(result);
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: resultContent,
          });
          this.store.addEntry?.(sessionId, {
            kind: 'tool_result',
            role: 'tool',
            content: resultContent.slice(0, MAX_ENTRY_RESULT_CHARS),
            data: { toolCallId: call.id, name: call.name, ok: !outcome.error },
          });
          if (imageDataUrl) {
            // Give the model the captured image as a vision input on the next pass.
            messages.push({
              role: 'user',
              content: [
                { type: 'text', text: imageLabel },
                { type: 'image_url', image_url: { url: imageDataUrl } },
              ],
            });
          }
          if (signal?.aborted) {
            for (const rest of response.toolCalls.slice(callIndex + 1)) {
              emit({ type: 'tool', id: rest.id, name: rest.name, status: 'done', ok: false });
              const abortedResult = JSON.stringify({ error: 'Aborted by owner.' });
              messages.push({ role: 'tool', tool_call_id: rest.id, content: abortedResult });
              this.store.addEntry?.(sessionId, {
                kind: 'tool_result',
                role: 'tool',
                content: abortedResult,
                data: { toolCallId: rest.id, name: rest.name, ok: false },
              });
            }
            throw Object.assign(new Error('Aborted by owner.'), { name: 'AbortError' });
          }
        }

        if (iteration === this.maxIterations - 1) {
          drainSteering();
          const closing = await chat({
            config: this.config.llm,
            messages,
            signal,
            fetchImpl: this.fetchImpl,
            onDelta: passDelta,
          });
          finalText = closing.content;
          usage = closing.usage ?? usage;
        }
      }
    } catch (error) {
      // A client-side stop aborts the request; timeouts and real errors still propagate.
      if (error?.name !== 'AbortError' && error?.code !== 'ABORT_ERR') throw error;
      aborted = true;
    }

    if (!aborted && !finalText && preNudgeText) finalText = preNudgeText;

    if (aborted) {
      const partial = stripMoodTag(streamed);
      const storedPartial = partial.text.trim();
      if (!storedPartial) return { text: '', mood: partial.mood, aborted: true };
      const assistantMessage = this.store.addMessage(sessionId, 'assistant', storedPartial);
      this.store.addEntry?.(sessionId, {
        kind: 'message',
        role: 'assistant',
        content: storedPartial,
        data: { messageId: assistantMessage.id, mood: partial.mood ?? null, partial: true },
      });
      return { text: storedPartial, mood: partial.mood, message: assistantMessage, aborted: true };
    }

    const parsed = stripMoodTag(finalText);
    mood = parsed.mood;
    const stored = parsed.text.trim();
    const assistantMessage = this.store.addMessage(sessionId, 'assistant', stored);
    this.store.addEntry?.(sessionId, {
      kind: 'message',
      role: 'assistant',
      content: stored,
      data: { messageId: assistantMessage.id, mood },
    });

    if (this.config.sessions?.autoTitle === true) {
      await this.autoTitleSession(sessionId, promptText, stored);
    }

    // Auto-extract durable facts in the background when enabled.
    if (this.config.memory?.autoExtract === true) {
      void this.memory.extractAndStore(promptText, stored).catch(() => {});
    }

    emit({ type: 'done', message: assistantMessage, mood, usage });
    return { text: stored, mood, message: assistantMessage, usage };
  }
}
