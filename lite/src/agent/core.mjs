// SPDX-License-Identifier: GPL-3.0-only
import { chat, complete } from '../providers/llm.mjs';
import { openAiTools, executeTool, TOOLS, isToolAvailable } from './tools.mjs';
import { buildSystemPrompt } from './prompt.mjs';
import { MemoryService } from '../memory.mjs';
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
      textParts.push(`[Attachment: ${attachment.name ?? 'file'}]\n${attachment.text}`);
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

export class AgentCore {
  constructor({ config, store, fetchImpl = fetch, personality, memory, captureScreen }) {
    this.config = config;
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.personalityOverride = personality;
    this.memory = memory ?? new MemoryService({ store, config, fetchImpl });
    this.captureScreen = captureScreen;
  }

  get maxIterations() {
    return Math.max(1, this.config.tools?.maxIterations ?? 8);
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

  /** Tool names enabled in config and currently permitted (e.g. shell/files). */
  availableToolNames() {
    return (this.config.tools?.enabled ?? [])
      .filter((name) => Object.hasOwn(TOOLS, name))
      .filter((name) => isToolAvailable(name, this.config));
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

  async systemPrompt(text, sessionId, ambient = null) {
    const personality =
      this.personalityOverride ??
      readPersonality({ dataDir: this.config.dataDir, factoryFile: this.factoryFile });
    const style = readCommunicationStyle(this.config.dataDir);
    const facts = text ? await this.memory.recall(text, 8) : [];
    const summary = sessionId ? (this.store.getSummary(sessionId)?.content ?? null) : null;
    return buildSystemPrompt({
      personality,
      style,
      characterId: this.characterId,
      characterName: this.characterName,
      facts,
      toolNames: this.availableToolNames(),
      summary,
      ambient,
    });
  }

  /**
   * Builds the conversation history for the model, compacting older turns into
   * a stored summary when the context budget is exceeded.
   */
  async buildHistory(sessionId) {
    const context = { ...DEFAULT_CONTEXT, ...(this.config.context ?? {}) };
    const maxMessages = Math.max(2, Number(context.maxHistoryMessages) || 24);
    const maxChars = Math.max(1000, Number(context.maxContextChars) || 24000);
    const keepRecent = Math.max(2, Number(context.keepRecentMessages) || 8);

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

    // Include images only for the two most recent user messages that have them.
    const imageAllowed = new Set();
    for (let index = messages.length - 1; index >= 0 && imageAllowed.size < 2; index -= 1) {
      const message = messages[index];
      if (
        message.role === 'user' &&
        (message.attachments ?? []).some((a) => a.kind === 'image' && a.dataUrl)
      )
        imageAllowed.add(message.id);
    }

    const history = messages.map((message) => ({
      role: message.role,
      content: messageContentForLlm(message, { includeImages: imageAllowed.has(message.id) }),
    }));
    return { history, summary: summary?.content ?? null };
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
  }) {
    const cleanText = String(text ?? '').trim();
    if (appendUser && !cleanText && !(Array.isArray(attachments) && attachments.length))
      throw new Error('Message text is required.');

    this.store.ensureSession({
      id: sessionId,
      title: this.characterName,
      character: this.characterId,
    });

    let promptText = cleanText;
    if (appendUser) {
      const userMessage = this.store.addMessage(
        sessionId,
        'user',
        cleanText,
        Array.isArray(attachments) ? attachments : [],
      );
      emit({ type: 'user', message: userMessage });
    } else {
      // Regenerate: drop the trailing assistant reply and reuse the last user turn.
      this.store.deleteTrailingAssistant(sessionId);
      const lastUser = this.store.lastUserMessage(sessionId);
      if (!lastUser) throw new Error('Nothing to regenerate.');
      promptText = lastUser.content;
    }

    const { history } = await this.buildHistory(sessionId);
    const system = await this.systemPrompt(promptText, sessionId, ambient);
    const messages = [{ role: 'system', content: system }, ...history];
    const tools = openAiTools(this.availableToolNames(), this.config);
    const ctx = {
      store: this.store,
      config: this.config,
      sessionId,
      memory: this.memory,
      captureScreen: this.captureScreen,
    };

    let finalText = '';
    let mood = null;
    let usage = null;
    let streamed = '';
    let aborted = false;
    let usedTools = false;
    let nudged = false;
    let preNudgeText = '';

    const onDelta = (delta) => {
      streamed += delta;
      emit({ type: 'delta', text: delta });
    };

    try {
      for (let iteration = 0; iteration < this.maxIterations; iteration += 1) {
        signal?.throwIfAborted();
        const response = await chat({
          config: this.config.llm,
          messages,
          tools: tools.length ? tools : undefined,
          signal,
          fetchImpl: this.fetchImpl,
          onDelta,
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
        for (const call of response.toolCalls) {
          emit({ type: 'tool', name: call.name, status: 'start' });
          const outcome = await executeTool(call.name, call.arguments, ctx);
          emit({ type: 'tool', name: call.name, status: 'done', ok: !outcome.error });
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
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify(result),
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
        }

        if (iteration === this.maxIterations - 1) {
          const closing = await chat({
            config: this.config.llm,
            messages,
            signal,
            fetchImpl: this.fetchImpl,
            onDelta,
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
      return { text: storedPartial, mood: partial.mood, message: assistantMessage, aborted: true };
    }

    const parsed = stripMoodTag(finalText);
    mood = parsed.mood;
    const stored = parsed.text.trim();
    const assistantMessage = this.store.addMessage(sessionId, 'assistant', stored);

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
