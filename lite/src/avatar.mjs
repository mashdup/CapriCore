// SPDX-License-Identifier: GPL-3.0-only
/** Avatar interaction: body-part tap streaks, escalating reactions, break/apology, pose + movement commands. */

const PARTS = new Set(['head', 'hair', 'chest', 'pelvis', 'arm', 'leg', 'body']);
const TONE_BY_PART = {
  head: 'affectionate',
  hair: 'affectionate',
  chest: 'boundary',
  pelvis: 'boundary',
  leg: 'curious',
  arm: 'neutral',
  body: 'neutral',
};

/** Taps on the same part within the gap escalate at these counts. */
export const TAP_THRESHOLDS = [5, 10, 15];

const LINES = {
  0: 'Okay. We’re good, choom.',
  1: 'Okay, you have my attention.',
  2: 'Hey. That stopped being funny a few taps ago.',
  3: 'I need a minute. Say “sorry” when you’re ready to talk.',
};

const PART_WARNINGS = {
  head: 'All right, my hair has had enough attention for today.',
  chest: 'Hands off. I meant it the first time.',
  pelvis: 'Hey. Personal space is a thing.',
};

const APOLOGY_PATTERNS = [
  /^(?:(?:i(?:'m| am) )?(?:(?:really|so|very|truly) )?(?:sorry|apologize|apologise)|i apologi[sz]e|my bad|my apologies|please forgive me|forgive me)(?:[ ,]+(?:for (?:the |all the )?(?:taps|clicks|poking)|for (?:tapping|clicking|poking)(?: (?:on )?you)?|i kept (?:tapping|clicking|poking)(?: you)?|about that))?$/iu,
  /^(?:sorry|sorry capri|capri sorry|capri, i(?:'m| am) sorry)$/iu,
  /^(?:извини(?:те)?|прости(?:те)?|прошу прощения|сорри|pardon|désolé(?:e)?|lo siento|perdón|discúlpame|desculpa(?:-me)?|scusa(?:mi)?|entschuldigung|tut mir leid|przepraszam|özür dilerim|вибач(?:те)?|перепрошую|对不起|對不起|抱歉|不好意思|ごめん(?:なさい)?|すみません|미안해(?:요)?|죄송합니다)(?:[ ,]+(?:capri|меня|for that|за это))?$/iu,
];

/** True when the owner is apologizing for tapping too much. */
export function avatarTapApology(text) {
  const phrase = String(text ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/[.!。！?？]+$/u, '')
    .replace(/^(?:hey\s+)?capri[ ,:!]+/iu, '')
    .replace(/[, ]+capri$/iu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return Boolean(phrase) && APOLOGY_PATTERNS.some((pattern) => pattern.test(phrase));
}

const COMMANDS = [
  {
    action: 'pose',
    pose: 'dance',
    response: 'Alright, watch the moves.',
    mood: 'playful',
    pattern:
      /^(?:(?:do|show(?: me)?|perform|give me) (?:a |your )?dance|dance(?: for me)?|let'?s see you dance)$/iu,
  },
  {
    action: 'pose',
    pose: 'pullup',
    response: 'Hanging in there — watch this.',
    mood: 'excited',
    pattern:
      /^(?:(?:do|show(?: me)?|perform) (?:a |one )?(?:hanging )?(?:pull[ -]?up|chin[ -]?up)|pull yourself up|hang and pull up)$/iu,
  },
  {
    action: 'pose',
    pose: 'sleep',
    response: 'Alright, I’ll rest my eyes for a bit.',
    mood: 'sleepy',
    pattern: /^(?:go (?:to )?sleep|take a nap|nap time|sleep now|time to sleep)$/iu,
  },
  {
    action: 'move',
    direction: 'left',
    response: 'On my way — left it is.',
    mood: 'playful',
    pattern: /^(?:move|go|step) (?:to the )?left(?: a bit)?$/iu,
  },
  {
    action: 'move',
    direction: 'right',
    response: 'Sliding right.',
    mood: 'playful',
    pattern: /^(?:move|go|step) (?:to the )?right(?: a bit)?$/iu,
  },
  {
    action: 'move',
    direction: 'up',
    response: 'Going up a little.',
    mood: 'playful',
    pattern: /^(?:move|go|step) up(?: a bit)?$/iu,
  },
  {
    action: 'move',
    direction: 'down',
    response: 'Coming down.',
    mood: 'playful',
    pattern: /^(?:move|go|step) down(?: a bit)?$/iu,
  },
  {
    action: 'move',
    direction: 'center',
    response: 'Coming to the middle.',
    mood: 'playful',
    pattern:
      /^(?:come here|come to (?:the )?(?:center|middle)|center yourself|move (?:to the )?(?:center|middle)|go to (?:the )?(?:center|middle))$/iu,
  },
];

/** Parses simple owner requests the pet performs itself ("dance", "move left", "come here"). */
export function parseAvatarCommand(text) {
  const raw = String(text ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/[.!?…]+$/u, '')
    .replace(/^(?:(?:hey\s+)?capri)[\s,:!]+/iu, '')
    .replace(/^(?:please\s+)/iu, '')
    .replace(/(?:,?\s+please)$/iu, '')
    .trim();
  if (!raw) return null;
  const act = raw
    .replace(/^(?:can|could|would) you(?:,\s*|\s+)(?:please(?:,\s*|\s+))?/iu, '')
    .trim();
  for (const command of COMMANDS) {
    if (command.pattern.test(raw) || command.pattern.test(act)) {
      const { pattern: _pattern, ...result } = command;
      return result;
    }
  }
  return null;
}

export class AvatarInteraction {
  constructor({ config, now = Date.now }) {
    this.config = config;
    this.now = now;
    this.part = null;
    this.count = 0;
    this.level = 0;
    this.broken = false;
    this.lastTapAt = 0;
  }

  get enabled() {
    return this.config?.avatar?.interaction !== false;
  }

  get tapGapMs() {
    return Math.max(1, Number(this.config?.avatar?.tapGapSeconds) || 10) * 1000;
  }

  snapshot() {
    return {
      enabled: this.enabled,
      broken: this.broken,
      level: this.level,
      part: this.part,
      count: this.count,
    };
  }

  moodFor(part, level) {
    if (level >= 3) return 'sad';
    if (level === 2) return 'skeptical';
    if (part === 'head' || part === 'hair') return 'shy';
    if (part === 'chest' || part === 'pelvis') return 'skeptical';
    if (part === 'leg') return 'curious';
    return 'happy';
  }

  lineFor(level, part = this.part) {
    if (level === 2 && PART_WARNINGS[part]) return PART_WARNINGS[part];
    return LINES[level] ?? LINES[1];
  }

  /** Registers a tap on a body part and returns the reaction for the pet window. */
  tap(rawPart) {
    const part = PARTS.has(rawPart) ? rawPart : 'body';
    const tone = TONE_BY_PART[part] ?? 'neutral';
    if (!this.enabled) {
      return { ignored: true, part, tone, count: 0, level: 0, broken: false, spark: false };
    }
    if (this.broken) {
      return {
        part,
        tone,
        count: this.count,
        level: 3,
        broken: true,
        escalated: false,
        mood: 'sad',
        line: LINES[3],
        spark: true,
      };
    }
    const now = this.now();
    if (this.part !== part || now - this.lastTapAt > this.tapGapMs) {
      this.part = part;
      this.count = 0;
      this.level = 0;
    }
    this.lastTapAt = now;
    this.count += 1;
    let nextLevel = 0;
    if (this.count >= TAP_THRESHOLDS[2]) nextLevel = 3;
    else if (this.count >= TAP_THRESHOLDS[1]) nextLevel = 2;
    else if (this.count >= TAP_THRESHOLDS[0]) nextLevel = 1;
    const escalated = nextLevel > this.level;
    if (escalated) this.level = nextLevel;
    if (this.level >= 3) this.broken = true;
    return {
      part,
      tone,
      count: this.count,
      level: this.level,
      broken: this.broken,
      escalated,
      mood: this.moodFor(part, this.level),
      line: escalated ? this.lineFor(this.level, part) : null,
      spark: true,
    };
  }

  /** While she is on a tap break, chat is answered locally until the owner apologizes. */
  shouldIntercept(_text, { regenerate = false } = {}) {
    return this.broken && !regenerate;
  }

  handleChat(text) {
    if (!this.broken) return null;
    if (avatarTapApology(text)) {
      this.broken = false;
      this.level = 0;
      this.count = 0;
      this.part = null;
      return { forgiven: true, line: LINES[0], mood: 'happy' };
    }
    return { forgiven: false, line: LINES[3], mood: 'sad' };
  }
}
