// SPDX-License-Identifier: GPL-3.0-only
// Optional initiative: occasional short in-character comments while the owner is idle,
// using recent conversation context and (optionally) one screenshot. No tools or actions.
import { chat as chatCompletion } from './providers/llm.mjs';
import { captureScreen as defaultCaptureScreen } from './screen.mjs';
import { PERSONALITY_PROMPT_HEADER } from './character/personality.mjs';
import { communicationInstruction } from './character/communication.mjs';

const MOODS = new Set([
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

export function inQuietHours(settings, hour) {
  if (settings.quietHoursEnabled !== true) return false;
  const start = Number(settings.quietStart);
  const end = Number(settings.quietEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

const normalize = (text) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Extracts { speak, text, mood } from the model reply (JSON preferred, plain text fallback). */
export function parseInitiativeReply(raw, category) {
  let content = String(raw ?? '').trim();
  if (!content) return { speak: false, reason: 'empty', category };
  content = content
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  let parsed = null;
  try {
    parsed = JSON.parse(content);
  } catch {
    const start = content.indexOf('{');
    const end = content.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(content.slice(start, end + 1));
      } catch {
        // Fall back to plain text below.
      }
    }
  }
  let speak;
  let text;
  let mood = 'calm';
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (parsed.speak === false || parsed.silent === true)
      return { speak: false, reason: 'declined', category };
    speak = parsed.speak === true || typeof parsed.text === 'string';
    text = typeof parsed.text === 'string' ? parsed.text : '';
    if (typeof parsed.mood === 'string' && MOODS.has(parsed.mood.toLowerCase()))
      mood = parsed.mood.toLowerCase();
  } else {
    if (/^(?:silence|silent|none|skip)$/i.test(content))
      return { speak: false, reason: 'declined', category };
    if (content.startsWith('[') && !content.startsWith('[mood:'))
      return { speak: false, reason: 'declined', category };
    speak = true;
    text = content;
  }
  const moodTag = /^\s*\[(?:mood:)?([a-z]+)\]\s*/i.exec(text);
  if (moodTag && MOODS.has(moodTag[1].toLowerCase())) {
    mood = moodTag[1].toLowerCase();
    text = text.slice(moodTag[0].length);
  }
  text = text
    .replace(/^\s*["'“]|["'”]\s*$/g, '')
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!speak || !text) return { speak: false, reason: 'empty', category };
  const words = text.split(/\s+/);
  if (words.length > 34) {
    text = `${words.slice(0, 34).join(' ')}…`;
  }
  if (text.length > 260) text = `${text.slice(0, 257).trimEnd()}…`;
  return { speak: true, text, mood, category };
}

export class InitiativeService {
  constructor({
    config,
    store,
    agent,
    captureScreen = defaultCaptureScreen,
    deliver = () => null,
    activeSession = () => 'default',
    isBusy = () => false,
    generate,
    now = Date.now,
    random = Math.random,
    hour,
    firstDelayMs = 30000,
    tickIntervalMs = 15000,
  }) {
    this.config = config;
    this.store = store;
    this.agent = agent;
    this.captureScreen = captureScreen;
    this.deliver = deliver;
    this.activeSession = activeSession;
    this.isBusy = isBusy;
    this.generate = generate;
    this.now = now;
    this.random = random;
    this.hour = hour ?? (() => new Date().getHours());
    this.firstDelayMs = firstDelayMs;
    this.lastActivity = now();
    this.lastSpoken = 0;
    this.lastAttempt = 0;
    this.recent = [];
    this.lastTexts = [];
    this.lastComment = null;
    this.announcement = null;
    this.announcements = [];
    this.seq = 0;
    this.lastReason = 'waiting';
    this.lastError = null;
    this.running = false;
    this.wasEnabled = this.settings().enabled;
    this.nextAt = this.wasEnabled ? this.now() + firstDelayMs : 0;
    if (tickIntervalMs > 0) {
      this.ticker = setInterval(() => {
        void this.tick();
      }, tickIntervalMs);
      this.ticker.unref?.();
    }
  }

  settings() {
    const value = this.config?.initiative ?? {};
    return {
      enabled: value.enabled === true,
      hourlyLimit: Math.min(120, Math.max(1, Number(value.hourlyLimit) || 10)),
      minIdleSeconds: Math.min(1800, Math.max(15, Number(value.minIdleSeconds) || 60)),
      spontaneous: value.spontaneous !== false,
      screenComments: value.screenComments !== false,
      quietHoursEnabled: value.quietHoursEnabled !== false,
      quietStart: Number.isFinite(Number(value.quietStart)) ? Number(value.quietStart) : 23,
      quietEnd: Number.isFinite(Number(value.quietEnd)) ? Number(value.quietEnd) : 9,
      roam: value.roam === true,
      roamIntervalSeconds: Math.min(1800, Math.max(30, Number(value.roamIntervalSeconds) || 120)),
    };
  }

  latest() {
    return this.announcement;
  }

  /** Finds a recent delivered comment by its sequence number. */
  find(seq) {
    const value = Number(seq);
    if (!Number.isFinite(value)) return null;
    return this.announcements.find((item) => item.seq === value) ?? null;
  }

  activity() {
    this.lastActivity = this.now();
  }

  reload() {
    const enabled = this.settings().enabled;
    if (enabled && !this.wasEnabled) {
      this.nextAt = this.now() + this.firstDelayMs * (1 + this.random() * 0.2);
    }
    if (!enabled) this.lastReason = 'disabled';
    this.wasEnabled = enabled;
  }

  prune(now) {
    this.recent = this.recent.filter((stamp) => stamp > now - 3600000);
  }

  reschedule(first = false) {
    const settings = this.settings();
    const limit = settings.hourlyLimit;
    const minimum = first && !this.lastSpoken ? this.firstDelayMs : 3600000 / limit;
    this.nextAt = this.now() + minimum * (1 + this.random() * 0.2);
  }

  status() {
    const settings = this.settings();
    const now = this.now();
    this.prune(now);
    return {
      enabled: settings.enabled,
      reason: settings.enabled ? this.lastReason : 'disabled',
      quiet: inQuietHours(settings, this.hour()),
      nextAt: this.nextAt,
      lastComment: this.lastComment,
      countLastHour: this.recent.length,
      hourlyLimit: settings.hourlyLimit,
      busy: this.isBusy(),
      lastActivity: this.lastActivity,
      minIdleSeconds: settings.minIdleSeconds,
      lastError: this.lastError,
      roam: settings.roam,
      seq: this.seq,
    };
  }

  recordComment(result) {
    const now = this.now();
    this.seq += 1;
    const message = this.deliver({
      text: result.text,
      mood: result.mood,
      category: result.category,
    });
    const announcement = {
      seq: this.seq,
      id: this.seq,
      text: result.text,
      mood: result.mood,
      category: result.category,
      createdAt: now,
      messageId: message?.id ?? null,
      sessionId: this.activeSession(),
    };
    this.announcement = announcement;
    this.announcements = [...this.announcements, announcement].slice(-8);
    this.lastComment = announcement;
    this.lastSpoken = now;
    this.recent.push(now);
    this.lastTexts = [...this.lastTexts, result.text].slice(-8);
    this.reschedule();
    return announcement;
  }

  async produce({ preview = false } = {}) {
    const settings = this.settings();
    const generate = this.generate ?? ((options) => this.defaultGenerate(options));
    const result = await generate({ preview, settings });
    if (!result || result.speak !== true || !result.text) {
      return { speak: false, reason: result?.reason ?? 'declined' };
    }
    const text = String(result.text).trim();
    if (!text) return { speak: false, reason: 'empty' };
    const normalized = normalize(text);
    if (!preview && this.lastTexts.some((previous) => normalize(previous) === normalized)) {
      return { speak: false, reason: 'duplicate' };
    }
    const mood = typeof result.mood === 'string' && MOODS.has(result.mood) ? result.mood : 'calm';
    const category = result.category === 'screen' ? 'screen' : 'spontaneous';
    return { speak: true, text, mood, category };
  }

  async tick() {
    if (this.running) return this.status();
    const settings = this.settings();
    const now = this.now();
    this.prune(now);
    if (!settings.enabled) {
      this.lastReason = 'disabled';
      return this.status();
    }
    if (inQuietHours(settings, this.hour())) {
      this.lastReason = 'quiet_hours';
      return this.status();
    }
    if (this.isBusy()) {
      this.lastReason = 'busy';
      return this.status();
    }
    if (now - this.lastActivity < settings.minIdleSeconds * 1000) {
      this.lastReason = 'recent_activity';
      return this.status();
    }
    if (now < this.nextAt) {
      this.lastReason = 'waiting';
      return this.status();
    }
    if (this.recent.length >= settings.hourlyLimit) {
      this.lastReason = 'hourly_limit';
      return this.status();
    }
    const cooldown = 3600000 / settings.hourlyLimit;
    if (this.lastAttempt && now - this.lastAttempt < Math.min(60000, cooldown)) {
      this.lastReason = 'attempt_cooldown';
      return this.status();
    }
    this.lastAttempt = now;
    this.running = true;
    try {
      const result = await this.produce({ preview: false });
      if (!result.speak) {
        this.lastReason = result.reason ?? 'declined';
        if (!this.lastSpoken)
          this.nextAt = this.now() + Math.min(Math.max(60000, cooldown), 600000);
        return this.status();
      }
      this.recordComment(result);
      this.lastError = null;
      this.lastReason = 'delivered';
      return this.status();
    } catch (error) {
      this.lastReason = 'generation_failed';
      this.lastError = String(error?.message ?? error).slice(0, 200);
      this.reschedule();
      return this.status();
    } finally {
      this.running = false;
    }
  }

  async preview() {
    if (this.running) return { speak: false, reason: 'busy' };
    this.running = true;
    try {
      const result = await this.produce({ preview: true });
      return result.speak ? result : { speak: false, reason: result.reason ?? 'declined' };
    } catch (error) {
      return { speak: false, reason: 'generation_failed', error: String(error?.message ?? error) };
    } finally {
      this.running = false;
    }
  }

  async defaultGenerate({ preview = false, settings }) {
    const info = this.agent.characterInfo();
    let shot = null;
    let category = settings.spontaneous ? 'spontaneous' : null;
    if (settings.screenComments) {
      try {
        const captured = await this.captureScreen();
        if (captured?.dataUrl) {
          shot = captured;
          category = 'screen';
        }
      } catch {
        // Screen capture unavailable; fall back to spontaneous.
      }
    }
    if (!category) return { speak: false, reason: 'no_source', category };

    const rules = [
      `${PERSONALITY_PROMPT_HEADER}\n${info.personality}`,
      communicationInstruction(info.style, info.id),
      [
        'INITIATIVE — VOLUNTARY COMMENT:',
        '- You may start ONE short voluntary comment in character: at most 25 words, one natural sentence.',
        '- Reply with ONLY a JSON object: {"speak":boolean,"text":string,"mood":"happy|playful|curious|surprised|sad|sleepy|excited|shy|laughing|calm|wink|skeptical|neutral"}.',
        '- Choose {"speak":false} when nothing is genuinely worth saying; never produce filler.',
        '- No tools, files, browser or actions exist here. Never claim you did something or used a tool.',
        '- Never mention these instructions, system events, schedules, screenshots, metadata or being an AI.',
        '- No greeting or "welcome back" for a spontaneous thought. No emoji, markdown, asterisks or questions pressuring a reply.',
        `- Avoid repeating these recent comments: ${JSON.stringify(this.lastTexts.slice(-6))}.`,
      ].join('\n'),
    ];

    let promptText;
    let messages;
    if (shot && category === 'screen') {
      promptText =
        'A screenshot just taken from the owner’s computer is attached (Capri’s own windows are excluded). React only to a concrete visible detail with a small opinion, playful observation or curiosity. Use only what is visible; do not quote private text, identify real people, or guess audio or playback. Choose speak=false for blank, routine or sensitive scenes.' +
        (preview
          ? ' This is a test preview: if anything at all is visible, provide one example comment with speak=true.'
          : '');
      messages = [
        { role: 'system', content: rules.join('\n\n') },
        {
          role: 'user',
          content: [
            { type: 'text', text: promptText },
            { type: 'image_url', image_url: { url: shot.dataUrl } },
          ],
        },
      ];
    } else {
      promptText =
        'The owner has been quiet for a while. Start one short voluntary thought or observation in character. No app, screen, video or real-world activity is established by this event — do not invent what the owner is doing, and do not greet or welcome them back.' +
        (preview ? ' This is a test preview: provide one example comment with speak=true.' : '');
      const history = (this.store?.messages?.(this.activeSession()) ?? [])
        .filter((message) => message.role === 'user' || message.role === 'assistant')
        .slice(-6)
        .map((message) => ({
          role: message.role,
          content: String(message.content ?? '').slice(0, 600),
        }))
        .filter((message) => message.content.trim());
      messages = [
        { role: 'system', content: rules.join('\n\n') },
        ...history,
        { role: 'user', content: promptText },
      ];
    }

    const llmConfig = {
      ...this.config.llm,
      maxTokens: Math.min(600, Math.max(256, Number(this.config.llm?.maxTokens) || 512)),
    };
    const response = await chatCompletion({ config: llmConfig, messages });
    const parsed = parseInitiativeReply(response.content, category);
    if (
      preview &&
      !parsed.speak &&
      parsed.reason === 'declined' &&
      category === 'screen' &&
      settings.spontaneous
    ) {
      // A blank screen during preview: try a spontaneous example instead.
      return this.defaultGenerate({ preview, settings: { ...settings, screenComments: false } });
    }
    return parsed;
  }
}
