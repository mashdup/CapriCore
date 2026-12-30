// SPDX-License-Identifier: GPL-3.0-only
import { renderMarkdown } from './markdown.js';
import {
  applyEffectsClass,
  effectsPreference,
  scheduleGlitches,
  setEffectsEnabled,
  spawnLightning,
  triggerGlitch,
} from './fx.js';

const $ = (selector) => document.querySelector(selector);
const API_BASE = window.__CAPRI_API ?? '';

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

function stripMoodPrefix(text) {
  const explicit = /^\s*\[mood:([a-z]+)\]\s*/i.exec(text);
  if (explicit) return text.slice(explicit[0].length);
  const bare = /^\s*\[([a-z]+)\]\s*/i.exec(text);
  if (bare && KNOWN_MOODS.has(bare[1].toLowerCase())) return text.slice(bare[0].length);
  return text;
}

function setMarkdown(element, text) {
  element.innerHTML = renderMarkdown(stripMoodPrefix(String(text ?? '')));
}

function invoke(command, args) {
  try {
    return window.__TAURI__?.core?.invoke?.(command, args);
  } catch {
    return undefined;
  }
}

const state = {
  token: null,
  config: null,
  character: null,
  sessionId: 'default',
  busy: false,
  ttsOn: localStorage.getItem('capri.tts') !== 'off',
  recording: false,
  recorder: null,
  chunks: [],
  chatController: null,
  pendingAttachments: [],
  services: null,
  vault: { status: null, messages: [], streaming: false, controller: null },
  initiativeSeq: 0,
  steering: [],
  followUps: [],
  followUpTimer: null,
};

const els = {
  topbar: $('.topbar'),
  windowControls: $('.window-controls'),
  winMin: $('#win-min'),
  winMax: $('#win-max'),
  winClose: $('#win-close'),
  statusLabel: $('#status-label'),
  sessionSelect: $('#session-select'),
  newChat: $('#new-chat'),
  resetChat: $('#reset-chat'),
  toggleMemory: $('#toggle-memory'),
  toggleVault: $('#toggle-vault'),
  toggleSettings: $('#toggle-settings'),
  transcript: $('#transcript'),
  input: $('#input'),
  send: $('#send'),
  stop: $('#stop'),
  attachBtn: $('#attach'),
  fileInput: $('#file-input'),
  attachmentTray: $('#attachment-tray'),
  mic: $('#mic'),
  toggleTts: $('#toggle-tts'),
  memoryPanel: $('#memory-panel'),
  memoryForm: $('#memory-form'),
  memoryText: $('#memory-text'),
  memoryList: $('#memory-list'),
  memorySearch: $('#memory-search'),
  memoryImport: $('#memory-import'),
  memoryStatus: $('#memory-status'),
  memoryCurate: $('#memory-curate'),
  memoryHistory: $('#memory-history'),
  memoryLog: $('#memory-log'),
  memoryCap: $('#memory-cap'),
  settingsPanel: $('#settings-panel'),
  settingsBody: $('#settings-body'),
  settingsForm: $('#settings-form'),
  settingsSave: $('#settings-save'),
  settingsStatus: $('#settings-status'),
  styleChips: $('#style-chips'),
  personalityText: $('#personality-text'),
  personalitySave: $('#personality-save'),
  personalityReset: $('#personality-reset'),
  personalityStatus: $('#personality-status'),
  vaultModal: $('#vault-modal'),
  vaultClose: $('#vault-close'),
  vaultLockView: $('#vault-lock-view'),
  vaultLockHint: $('#vault-lock-hint'),
  vaultUnlockForm: $('#vault-unlock-form'),
  vaultPassword: $('#vault-password'),
  vaultPasswordConfirm: $('#vault-password-confirm'),
  vaultUnlockSubmit: $('#vault-unlock-submit'),
  vaultError: $('#vault-error'),
  vaultChatView: $('#vault-chat-view'),
  vaultChatStatus: $('#vault-chat-status'),
  vaultClear: $('#vault-clear'),
  vaultLockBtn: $('#vault-lock-btn'),
  vaultMessages: $('#vault-messages'),
  vaultChatForm: $('#vault-chat-form'),
  vaultInput: $('#vault-input'),
  vaultSend: $('#vault-send'),
  vaultChatError: $('#vault-chat-error'),
};

function authHeaders(extra = {}) {
  return { ...(state.token ? { 'x-capri-token': state.token } : {}), ...extra };
}

async function api(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: authHeaders({
      ...(options.body && !(options.body instanceof Blob)
        ? { 'content-type': 'application/json' }
        : {}),
      ...(options.headers ?? {}),
    }),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(detail.error || `Request failed (${response.status})`);
  }
  return response;
}

// ---- character state (drives the separate desktop pet window) ----
let currentMood = null;
let currentSpeaking = false;
let moodClearTimer;

function pushCharacterState(patch) {
  api('/api/character/state', { method: 'PUT', body: JSON.stringify(patch) }).catch(() => {});
}

function brandLightning() {
  const brand = document.querySelector('.brand');
  if (!brand) return;
  const rect = brand.getBoundingClientRect();
  for (let index = 0; index < 2; index += 1) {
    const startX = rect.left + Math.random() * rect.width;
    const startY = rect.top + Math.random() * rect.height;
    const angle = Math.random() * Math.PI * 2;
    const length = 26 + Math.random() * 40;
    spawnLightning({
      x1: startX,
      y1: startY,
      x2: startX + Math.cos(angle) * length,
      y2: startY + Math.sin(angle) * length,
      color: index % 2 ? '#ff549a' : '#8ef5ed',
      width: 1.3,
      duration: 360,
      branches: 1,
    });
  }
}

function setMood(mood) {
  currentMood = mood ? String(mood).toLowerCase() : null;
  pushCharacterState({ mood: currentMood });
  clearTimeout(moodClearTimer);
  if (currentMood) {
    moodClearTimer = setTimeout(() => resetMood(), 18000);
    triggerGlitch();
    brandLightning();
  }
}

function resetMood() {
  if (currentMood === null) return;
  currentMood = null;
  clearTimeout(moodClearTimer);
  pushCharacterState({ mood: null });
}

function setSpeaking(speaking) {
  if (currentSpeaking === speaking) return;
  currentSpeaking = speaking;
  pushCharacterState({ speaking });
  if (speaking) {
    triggerGlitch();
    brandLightning();
  }
}

let currentThinking = false;
function setThinking(thinking) {
  if (currentThinking === thinking) return;
  currentThinking = thinking;
  pushCharacterState({ thinking });
}

// ---- transcript ----
const WELCOME_PROMPTS = [
  'Who are you?',
  'What do you remember about me?',
  'Tell me something about Night City.',
  'What can you do?',
];

function scrollToBottom() {
  els.transcript.scrollTop = els.transcript.scrollHeight;
}

/** Re-pins to the bottom after async layout (fonts, markdown, images) settles. */
function keepAtBottom() {
  scrollToBottom();
  requestAnimationFrame(() => {
    scrollToBottom();
    requestAnimationFrame(scrollToBottom);
  });
}

function formatTime(ms) {
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function decorateBubble(bubble, { role, messageId, text, time, isLast }) {
  const meta = document.createElement('div');
  meta.className = 'meta';
  const stamp = document.createElement('span');
  stamp.textContent = formatTime(time);
  meta.append(stamp);

  const addButton = (label, title, handler) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ghost';
    button.textContent = label;
    if (title) button.title = title;
    button.addEventListener('click', handler);
    meta.append(button);
    return button;
  };

  if (role === 'assistant' && text) {
    const copyButton = addButton('Copy', 'Copy reply', async () => {
      try {
        await navigator.clipboard.writeText(text);
        copyButton.textContent = 'Copied';
        setTimeout(() => (copyButton.textContent = 'Copy'), 1200);
      } catch {
        // Clipboard unavailable.
      }
    });
    if (isLast) {
      const regenerateButton = addButton('Regenerate', 'Regenerate this reply', () =>
        regenerateReply(),
      );
      regenerateButton.classList.add('act-regenerate');
    }
    if (messageId)
      addButton('Delete', 'Delete this message', () => deleteMessage(messageId, false));
  } else if (role === 'user' && messageId) {
    addButton('Edit', 'Edit and resend', () => editUserMessage(bubble, messageId, text));
    addButton('Delete', 'Delete from here', () => deleteMessage(messageId, true));
  }
  bubble.append(meta);
}

/** Moves the Regenerate action onto the latest assistant reply only. */
function updateLastAssistantActions() {
  const bubbles = [...els.transcript.querySelectorAll('.msg.assistant:not(.initiative)')];
  const last = bubbles.at(-1);
  for (const bubble of bubbles) {
    if (bubble === last) continue;
    for (const button of bubble.querySelectorAll('.act-regenerate')) button.remove();
  }
  if (!last || !bubbleText(last)?.textContent?.trim() || !last.dataset.messageId) return;
  const meta = last.querySelector('.meta');
  if (!meta || meta.querySelector('.act-regenerate')) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ghost act-regenerate';
  button.textContent = 'Regenerate';
  button.title = 'Regenerate this reply';
  button.addEventListener('click', () => regenerateReply());
  const deleteButton = [...meta.querySelectorAll('button')].find(
    (item) => item.textContent === 'Delete',
  );
  if (deleteButton) meta.insertBefore(button, deleteButton);
  else meta.append(button);
}

function attachmentIcon(attachment) {
  const name = String(attachment?.name ?? '').toLowerCase();
  const format = String(attachment?.format ?? '').toLowerCase();
  const mime = String(attachment?.sourceMime ?? attachment?.mime ?? '').toLowerCase();
  if (format === 'pdf' || /\.pdf$/.test(name) || mime === 'application/pdf') return '📕';
  if (
    ['docx', 'doc', 'odt', 'rtf'].includes(format) ||
    /\.(?:docx?|odt|rtf)$/.test(name) ||
    mime.includes('word') ||
    mime.includes('rtf')
  ) {
    return '📘';
  }
  if (
    ['xlsx', 'xls', 'ods', 'csv'].includes(format) ||
    /\.(?:xlsx?|ods|csv|tsv)$/.test(name) ||
    mime.includes('spreadsheet') ||
    mime.includes('excel')
  ) {
    return '📊';
  }
  if (
    ['pptx', 'ppt', 'odp'].includes(format) ||
    /\.(?:pptx?|odp)$/.test(name) ||
    mime.includes('presentation')
  ) {
    return '📙';
  }
  if (format === 'epub' || /\.epub$/.test(name)) return '📚';
  if (['html', 'htm', 'xhtml'].includes(format) || /\.x?html?$/.test(name)) return '🌐';
  return '📄';
}

function attachmentTitle(attachment) {
  const chars = Number(attachment?.chars);
  const parts = [attachment?.name ?? 'file'];
  if (attachment?.format) parts.push(String(attachment.format).toUpperCase());
  if (Number.isFinite(chars) && chars > 0) parts.push(`${chars.toLocaleString()} chars`);
  if (attachment?.truncated) parts.push('truncated');
  return parts.join(' · ');
}

function addBubble(role, text = '', { time, messageId, attachments } = {}) {
  const bubble = document.createElement('div');
  bubble.className = `msg ${role}`;
  const list = Array.isArray(attachments) ? attachments : [];
  if (list.length) {
    const box = document.createElement('div');
    box.className = 'att-list';
    for (const attachment of list) {
      if (attachment.kind === 'image' && attachment.dataUrl) {
        const img = document.createElement('img');
        img.className = 'att-thumb';
        img.src = attachment.dataUrl;
        img.alt = attachment.name ?? 'image';
        img.addEventListener('load', () => scrollToBottom());
        box.append(img);
      } else {
        const chip = document.createElement('span');
        chip.className = 'att-file';
        chip.textContent = `${attachmentIcon(attachment)} ${attachment.name ?? 'file'}`;
        chip.title = attachmentTitle(attachment);
        box.append(chip);
      }
    }
    bubble.append(box);
  }
  const body = document.createElement('div');
  body.className = 'text';
  if (role === 'assistant') {
    body.classList.add('markdown');
    if (text) setMarkdown(body, text);
  } else {
    body.textContent = text;
  }
  bubble.append(body);
  if (messageId !== undefined && messageId !== null) bubble.dataset.messageId = String(messageId);
  els.transcript.append(bubble);
  scrollToBottom();
  return bubble;
}

const bubbleText = (bubble) => bubble.querySelector('.text');

function renderWelcome() {
  if (els.transcript.querySelector('.msg')) return;
  const welcome = document.createElement('div');
  welcome.className = 'welcome';
  const heading = document.createElement('h2');
  heading.textContent = 'Hey, choom.';
  const subtitle = document.createElement('p');
  subtitle.textContent = 'Capri is online. Type a message, use the mic, or pick a starter below.';
  const chips = document.createElement('div');
  chips.className = 'chips';
  for (const prompt of WELCOME_PROMPTS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ghost';
    button.textContent = prompt;
    button.addEventListener('click', () => sendMessage(prompt));
    chips.append(button);
  }
  welcome.append(heading, subtitle, chips);
  els.transcript.append(welcome);
}

/** Renders a collapsible unified diff block from edit/file_write tool output. */
function renderDiffBlock(diffText, meta = {}) {
  const details = document.createElement('details');
  details.className = 'trace-diff';
  const lines = String(diffText ?? '').split('\n');
  const additions = Number.isFinite(Number(meta.additions))
    ? Number(meta.additions)
    : lines.filter((line) => line.startsWith('+') && !line.startsWith('+++')).length;
  const deletions = Number.isFinite(Number(meta.deletions))
    ? Number(meta.deletions)
    : lines.filter((line) => line.startsWith('-') && !line.startsWith('---')).length;
  const summary = document.createElement('summary');
  summary.textContent = `diff${meta.file ? ` · ${meta.file}` : ''} +${additions} −${deletions}`;
  details.append(summary);
  const pre = document.createElement('pre');
  for (const line of lines) {
    if (!line) continue;
    const span = document.createElement('span');
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@'))
      span.className = 'diff-hunk';
    else if (line.startsWith('+')) span.className = 'diff-add';
    else if (line.startsWith('-')) span.className = 'diff-del';
    else span.className = 'diff-ctx';
    span.textContent = `${line}\n`;
    pre.append(span);
  }
  details.append(pre);
  return details;
}

function renderHistory(messages) {
  els.transcript.innerHTML = '';
  const visible = messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  visible.forEach((message, index) => {
    const bubble = addBubble(message.role, message.content, {
      time: message.created_at,
      messageId: message.id,
      attachments: message.attachments,
    });
    decorateBubble(bubble, {
      role: message.role,
      messageId: message.id,
      text: message.content,
      time: message.created_at,
      isLast: index === visible.length - 1,
    });
  });
  if (!visible.length) renderWelcome();
  keepAtBottom();
}

/** Renders the session event log: messages, tool trace, commentary and compactions. */
function renderEntryHistory(entries, messages = []) {
  els.transcript.innerHTML = '';
  const attachmentsById = new Map(
    (messages ?? []).map((message) => [message.id, message.attachments ?? []]),
  );
  let pendingTrace = [];
  let toolIndexById = new Map();

  const appendTrace = (bubble, trace) => {
    if (!trace.length) return;
    const details = document.createElement('details');
    details.className = 'trace';
    const summary = document.createElement('summary');
    const toolCount = trace.filter((item) => item.type === 'tool').length;
    const noteCount = trace.filter((item) => item.type === 'note').length;
    summary.textContent = `Working notes${noteCount ? ` · ${noteCount} note${noteCount === 1 ? '' : 's'}` : ''}${
      toolCount ? ` · ${toolCount} tool call${toolCount === 1 ? '' : 's'}` : ''
    }`;
    details.append(summary);
    for (const item of trace) {
      const row = document.createElement('div');
      if (item.type === 'note') {
        row.className = 'trace-note';
        row.textContent = item.text;
      } else if (item.type === 'todo') {
        row.className = 'trace-todo';
        row.textContent = `📋 ${item.items
          .map(
            (step) =>
              `${
                step.status === 'done'
                  ? '✓'
                  : step.status === 'active'
                    ? '▶'
                    : step.status === 'blocked'
                      ? '!'
                      : '○'
              } ${step.title}`,
          )
          .join(' · ')}`;
      } else if (item.type === 'approval') {
        const info = item.data ?? {};
        const allowed = info.decision === 'once' || info.decision === 'folder';
        row.className = `trace-approval ${allowed ? 'allowed' : 'denied'}`;
        const verb = info.mode === 'write' ? 'write' : 'read';
        row.textContent = allowed
          ? `✓ ${info.decision === 'folder' ? `Allowed folder ${info.folder}` : 'Approved once'} · ${verb} ${info.path}`
          : `⛔ Denied${info.reason ? ` (${info.reason})` : ''} · ${verb} ${info.path}`;
      } else {
        row.className = `trace-tool done${item.ok === false ? ' fail' : ''}`;
        row.textContent = `${item.ok === false ? '✕' : '✓'} ${item.name}`;
      }
      details.append(row);
      if (item.type === 'tool' && item.diff) details.append(renderDiffBlock(item.diff, item));
    }
    bubble.insertBefore(details, bubbleText(bubble));
  };

  for (const entry of entries) {
    if (entry.kind === 'compaction') {
      const marker = document.createElement('div');
      marker.className = 'trace-compaction';
      marker.textContent = '— earlier conversation summarized —';
      els.transcript.append(marker);
      pendingTrace = [];
      toolIndexById = new Map();
      continue;
    }
    if (entry.kind === 'message' && entry.role === 'user') {
      pendingTrace = [];
      toolIndexById = new Map();
      const messageId = entry.data?.messageId ?? null;
      const attachments = messageId ? (attachmentsById.get(Number(messageId)) ?? []) : [];
      const bubble = addBubble('user', entry.content, {
        time: entry.created_at,
        messageId,
        attachments,
      });
      if (messageId)
        decorateBubble(bubble, {
          role: 'user',
          messageId,
          text: entry.content,
          time: entry.created_at,
          isLast: false,
        });
      continue;
    }
    if (entry.kind === 'assistant_step') {
      if (entry.content) pendingTrace.push({ type: 'note', text: entry.content });
      for (const call of entry.data?.toolCalls ?? []) {
        const item = { type: 'tool', name: call.name, ok: null, callId: call.id };
        toolIndexById.set(call.id, item);
        pendingTrace.push(item);
      }
      continue;
    }
    if (entry.kind === 'tool_result') {
      const callId = entry.data?.toolCallId;
      const item = callId ? toolIndexById.get(callId) : null;
      const target = item ?? {
        type: 'tool',
        name: entry.data?.name ?? 'tool',
        ok: entry.data?.ok !== false,
      };
      if (!item) pendingTrace.push(target);
      target.ok = entry.data?.ok !== false;
      try {
        const parsed = JSON.parse(entry.content || 'null');
        if (
          parsed &&
          typeof parsed === 'object' &&
          typeof parsed.diff === 'string' &&
          parsed.diff
        ) {
          target.diff = parsed.diff;
          target.file =
            typeof parsed.path === 'string' ? parsed.path.split(/[\\/]/).pop() : undefined;
          target.additions = parsed.additions;
          target.deletions = parsed.deletions;
        }
      } catch {
        // Non-JSON tool result; nothing extra to show.
      }
      continue;
    }
    if (entry.kind === 'event' && entry.data?.type === 'todo') {
      pendingTrace.push({ type: 'todo', items: entry.data.items ?? [] });
      continue;
    }
    if (entry.kind === 'event' && entry.data?.type === 'approval') {
      pendingTrace.push({ type: 'approval', data: entry.data });
      continue;
    }
    if (entry.kind === 'message' && entry.role === 'assistant') {
      const messageId = entry.data?.messageId ?? null;
      const bubble = addBubble('assistant', entry.content, {
        time: entry.created_at,
        messageId,
      });
      appendTrace(bubble, pendingTrace);
      decorateBubble(bubble, {
        role: 'assistant',
        messageId,
        text: entry.content,
        time: entry.created_at,
        isLast: false,
      });
      pendingTrace = [];
      toolIndexById = new Map();
    }
  }
  updateLastAssistantActions();
  if (!entries.some((entry) => entry.kind === 'message')) {
    els.transcript.querySelectorAll('.msg').forEach((node) => node.remove());
    renderWelcome();
  }
  keepAtBottom();
}

function clearWelcome() {
  els.transcript.querySelector('.welcome')?.remove();
}

function setBusy(busy) {
  state.busy = busy;
  els.input.placeholder = busy ? 'Steer Capri while she works…' : 'Message Capri…';
}

// ---- message actions ----
async function deleteMessage(messageId, truncate) {
  if (!messageId || state.busy) return;
  try {
    const suffix = truncate ? '?truncate=1' : '';
    await api(
      `/api/sessions/${encodeURIComponent(state.sessionId)}/messages/${messageId}${suffix}`,
      { method: 'DELETE' },
    );
    await loadSession(state.sessionId);
  } catch (error) {
    addBubble('error', String(error.message ?? error));
  }
}

async function regenerateReply() {
  if (state.busy) return;
  const assistants = [...els.transcript.querySelectorAll('.msg.assistant:not(.initiative)')];
  assistants.at(-1)?.remove();
  await runChat({ text: '', regenerate: true });
}

function editUserMessage(bubble, messageId, original) {
  if (state.busy || bubble.querySelector('.edit-box')) return;
  const body = bubbleText(bubble);
  const box = document.createElement('div');
  box.className = 'edit-box';
  const area = document.createElement('textarea');
  area.value = original;
  area.rows = Math.min(6, Math.max(2, Math.ceil(original.length / 44)));
  const actions = document.createElement('div');
  actions.className = 'edit-actions';
  const save = document.createElement('button');
  save.type = 'button';
  save.textContent = 'Save & resend';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'ghost';
  cancel.textContent = 'Cancel';
  actions.append(save, cancel);
  box.append(area, actions);
  body.style.display = 'none';
  bubble.append(box);
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
  cancel.addEventListener('click', () => {
    box.remove();
    body.style.display = '';
  });
  save.addEventListener('click', async () => {
    const value = area.value.trim();
    if (!value) return;
    save.disabled = true;
    try {
      await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/truncate`, {
        method: 'POST',
        body: JSON.stringify({ fromId: messageId }),
      });
      await loadSession(state.sessionId);
      await sendMessage(value);
    } catch (error) {
      addBubble('error', String(error.message ?? error));
      save.disabled = false;
    }
  });
}

// ---- attachments ----
const MAX_ATTACHMENTS = 4;
const MAX_IMAGE_DIM = 1024;

function renderAttachmentTray() {
  const list = state.pendingAttachments;
  els.attachmentTray.innerHTML = '';
  els.attachmentTray.hidden = !list.length;
  list.forEach((attachment, index) => {
    const chip = document.createElement('div');
    chip.className = 'attachment-chip';
    chip.title = attachmentTitle(attachment);
    if (attachment.kind === 'image') {
      const img = document.createElement('img');
      img.src = attachment.dataUrl;
      img.alt = attachment.name;
      chip.append(img);
    } else {
      const icon = document.createElement('span');
      icon.textContent = attachmentIcon(attachment);
      chip.append(icon);
    }
    const name = document.createElement('span');
    name.className = 'attachment-name';
    name.textContent = attachment.name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'ghost attachment-remove';
    remove.textContent = '✕';
    remove.title = 'Remove';
    remove.addEventListener('click', () => {
      state.pendingAttachments.splice(index, 1);
      renderAttachmentTray();
    });
    chip.append(name, remove);
    els.attachmentTray.append(chip);
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function downscaleImage(file) {
  const dataUrl = await readFileAsDataUrl(file);
  const image = new Image();
  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(new Error(`Could not decode ${file.name}`));
    image.src = dataUrl;
  });
  const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(image.width, image.height));
  if (scale === 1 && dataUrl.length < 1_500_000) return { dataUrl, mime: file.type || 'image/png' };
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.85), mime: 'image/jpeg' };
}

async function addFiles(fileList) {
  for (const rawFile of [...fileList]) {
    if (state.pendingAttachments.length >= MAX_ATTACHMENTS) {
      addBubble('error', `Up to ${MAX_ATTACHMENTS} attachments per message.`);
      break;
    }
    try {
      const isImage = String(rawFile.type ?? '').startsWith('image/');
      const file = ensureFileName(rawFile, isImage);
      if (isImage) {
        const { dataUrl, mime } = await downscaleImage(file);
        state.pendingAttachments.push({
          name: file.name.slice(0, 120),
          kind: 'image',
          mime,
          dataUrl,
        });
      } else {
        const response = await api(
          `/api/attachments/extract?name=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(file.type || '')}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: await file.arrayBuffer(),
          },
        );
        const extracted = await response.json();
        state.pendingAttachments.push({
          name: file.name.slice(0, 120),
          kind: 'text',
          mime: 'text/plain',
          sourceMime: extracted.sourceMime,
          format: extracted.format,
          chars: extracted.chars,
          truncated: Boolean(extracted.truncated),
          text: extracted.text,
        });
      }
    } catch (error) {
      addBubble('error', String(error.message ?? error));
    }
  }
  renderAttachmentTray();
}

function ensureFileName(rawFile, isImage) {
  if (rawFile.name) return rawFile;
  const type = String(rawFile.type || (isImage ? 'image/png' : 'application/octet-stream'));
  const ext =
    (type.split('/')[1] || 'bin')
      .split(';')[0]
      .replace('jpeg', 'jpg')
      .replace(/[^a-z0-9.+-]/gi, '') || 'bin';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const prefix = isImage ? 'pasted-image' : 'pasted-file';
  return new File([rawFile], `${prefix}-${stamp}.${ext}`, { type });
}

function clipboardFiles(event) {
  const data = event.clipboardData;
  if (!data) return [];
  const files = [];
  for (const item of data.items ?? []) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (!files.length && data.files?.length) files.push(...data.files);
  return files;
}

async function sendMessage(text) {
  const value = String(text ?? els.input.value).trim();
  const attachments = state.pendingAttachments.slice();
  if (!value && !attachments.length) return;
  if (state.busy) {
    if (!value || attachments.length) return;
    els.input.value = '';
    autoResize();
    await sendSteering(value);
    return;
  }
  els.input.value = '';
  state.pendingAttachments = [];
  clearSpeechQueue();
  stopPlayback();
  renderAttachmentTray();
  autoResize();
  clearWelcome();
  triggerGlitch({ strength: 0.7 });
  const userBubble = addBubble('user', value, { attachments });
  await runChat({ text: value, regenerate: false, attachments, userBubble });
}

async function sendSteering(text) {
  clearWelcome();
  const bubble = addBubble('user', text);
  bubble.classList.add('steering');
  const tag = document.createElement('div');
  tag.className = 'steering-tag';
  tag.textContent = 'steering…';
  bubble.prepend(tag);
  const entry = { text, bubble };
  state.steering.push(entry);
  try {
    const result = await (
      await api('/api/steer', {
        method: 'POST',
        body: JSON.stringify({ sessionId: state.sessionId, text }),
      })
    ).json();
    if (result.queued) return;
    // No active turn on the server: run it as the next follow-up message.
    state.steering = state.steering.filter((item) => item !== entry);
    bubble.remove();
    state.followUps.push(text);
    scheduleFollowUps();
  } catch (error) {
    state.steering = state.steering.filter((item) => item !== entry);
    bubble.remove();
    els.input.value = [text, els.input.value].filter(Boolean).join('\n');
    autoResize();
    els.input.focus();
    throw error;
  }
}

function scheduleFollowUps() {
  if (state.followUpTimer || state.busy) return;
  const next = state.followUps.shift();
  if (!next) return;
  state.followUpTimer = setTimeout(async () => {
    state.followUpTimer = null;
    if (state.busy) {
      state.followUps.unshift(next);
      return;
    }
    await sendMessage(next).catch(() => {});
  }, 25);
}

async function runChat({ text, regenerate = false, attachments = [], userBubble = null }) {
  if (state.busy) return;
  setBusy(true);
  clearWelcome();
  setThinking(true);

  const controller = new AbortController();
  state.chatController = controller;
  els.stop.hidden = false;

  const assistant = addBubble('assistant', '');
  const assistantBody = bubbleText(assistant);
  const typing = document.createElement('div');
  typing.className = 'typing';
  typing.innerHTML = '<i></i><i></i><i></i>';
  assistantBody.append(typing);
  let traceBox = null;
  const toolChips = new Map();
  let firstDelta = false;
  let lateSteering = [];

  const ensureTrace = () => {
    if (!traceBox) {
      traceBox = document.createElement('div');
      traceBox.className = 'trace';
      assistant.insertBefore(traceBox, assistantBody);
    }
    return traceBox;
  };
  const resetTrace = () => {
    traceBox?.remove();
    traceBox = null;
    toolChips.clear();
  };
  try {
    const response = await fetch(`${API_BASE}/api/chat`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        sessionId: state.sessionId,
        text,
        stream: true,
        regenerate,
        attachments,
      }),
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      const detail = await response.json().catch(() => ({}));
      throw new Error(detail.error || `Chat failed (${response.status})`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalText = '';
    let mood = null;
    let userMessage = null;
    let doneMessage = null;

    while (true) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(chunk, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let event;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }
          if (event.type === 'user') {
            if (event.steering && event.message) {
              const pending = state.steering.shift();
              if (pending) {
                pending.bubble.classList.remove('steering');
                pending.bubble.querySelector('.steering-tag')?.remove();
                pending.bubble.dataset.messageId = String(event.message.id);
                decorateBubble(pending.bubble, {
                  role: 'user',
                  messageId: event.message.id,
                  text: event.message.content,
                  time: event.message.created_at,
                  isLast: false,
                });
              } else {
                const bubble = addBubble('user', event.message.content, {
                  time: event.message.created_at,
                  messageId: event.message.id,
                });
                decorateBubble(bubble, {
                  role: 'user',
                  messageId: event.message.id,
                  text: event.message.content,
                  time: event.message.created_at,
                  isLast: false,
                });
              }
              keepAtBottom();
            } else {
              userMessage = event.message ?? null;
            }
          } else if (event.type === 'commentary') {
            const note = document.createElement('div');
            note.className = 'trace-note';
            note.textContent = event.text;
            ensureTrace().append(note);
            if (state.ttsOn) queueSpeech(event.text);
            scrollToBottom();
          } else if (event.type === 'answer_reset') {
            finalText = '';
            if (!typing.isConnected) {
              assistantBody.innerHTML = '';
              assistantBody.append(typing);
            }
            firstDelta = false;
            setThinking(true);
          } else if (event.type === 'delta') {
            if (!firstDelta) {
              firstDelta = true;
              typing.remove();
              setThinking(false);
            }
            finalText += event.text;
            setMarkdown(assistantBody, finalText);
            scrollToBottom();
          } else if (event.type === 'reset') {
            finalText = '';
            resetTrace();
            if (!typing.isConnected) {
              assistantBody.innerHTML = '';
              assistantBody.append(typing);
            }
            firstDelta = false;
            setThinking(true);
          } else if (event.type === 'tool') {
            const key = event.id || `${event.name}:${toolChips.size}`;
            let chip = toolChips.get(key);
            if (!chip) {
              chip = document.createElement('div');
              chip.className = 'trace-tool';
              ensureTrace().append(chip);
              toolChips.set(key, chip);
            }
            if (event.status === 'done') {
              chip.classList.add('done');
              if (!event.ok) chip.classList.add('fail');
              chip.textContent = `${event.ok ? '✓' : '✕'} ${event.name}`;
              if (event.diff) ensureTrace().append(renderDiffBlock(event.diff, event));
            } else {
              chip.textContent = `🔧 ${event.name}`;
            }
            scrollToBottom();
          } else if (event.type === 'approval_request') {
            const request = event.request ?? {};
            const card = document.createElement('div');
            card.className = 'approval-card';
            const title = document.createElement('div');
            title.className = 'approval-title';
            title.textContent = `🔐 Capri needs approval to ${request.mode === 'write' ? 'write' : 'read'} ${request.path}`;
            const actions = document.createElement('div');
            actions.className = 'approval-actions';
            const feedback = document.createElement('div');
            feedback.className = 'approval-feedback';
            const submit = async (decision) => {
              for (const button of actions.querySelectorAll('button')) button.disabled = true;
              try {
                const response = await api(`/api/approvals/${encodeURIComponent(request.id)}`, {
                  method: 'POST',
                  body: JSON.stringify({ decision }),
                });
                const data = await response.json();
                if (decision === 'folder' && Array.isArray(data.allowedDirs)) {
                  if (!state.config) state.config = {};
                  state.config.files = {
                    ...(state.config.files ?? {}),
                    allowedDirs: data.allowedDirs,
                  };
                }
                actions.remove();
                feedback.textContent =
                  decision === 'once'
                    ? 'Allowed once.'
                    : decision === 'folder'
                      ? `Allowed folder: ${request.folder}`
                      : 'Denied.';
                feedback.classList.add(decision === 'deny' ? 'denied' : 'allowed');
              } catch (error) {
                for (const button of actions.querySelectorAll('button')) button.disabled = false;
                feedback.textContent = String(error.message ?? error);
              }
            };
            const makeButton = (text, decision) => {
              const button = document.createElement('button');
              button.type = 'button';
              button.className = decision === 'deny' ? 'ghost' : '';
              button.textContent = text;
              button.addEventListener('click', () => void submit(decision));
              return button;
            };
            actions.append(
              makeButton('Allow once', 'once'),
              makeButton(`Allow folder: ${request.folder}`, 'folder'),
              makeButton('Deny', 'deny'),
            );
            card.append(title, actions, feedback);
            ensureTrace().append(card);
            scrollToBottom();
          } else if (event.type === 'steering_late') {
            lateSteering = Array.isArray(event.messages) ? event.messages : [];
          } else if (event.type === 'done') {
            doneMessage = event.message ?? null;
            finalText = event.message?.content ?? finalText;
            mood = event.mood ?? null;
            setMarkdown(assistantBody, finalText);
          } else if (event.type === 'error') {
            throw new Error(event.message);
          }
        }
      }
    }

    typing.remove();
    setThinking(false);
    setMood(mood);
    // Decorate the bubbles in place instead of re-rendering the transcript (which
    // would reset scroll and visibly replay the whole conversation).
    if (userBubble && userMessage) {
      userBubble.dataset.messageId = String(userMessage.id);
      decorateBubble(userBubble, {
        role: 'user',
        messageId: userMessage.id,
        text: userMessage.content,
        time: userMessage.created_at,
        isLast: false,
      });
    }
    if (doneMessage?.id) assistant.dataset.messageId = String(doneMessage.id);
    decorateBubble(assistant, {
      role: 'assistant',
      messageId: doneMessage?.id,
      text: finalText,
      time: doneMessage?.created_at ?? Date.now(),
      isLast: true,
    });
    updateLastAssistantActions();
    if (finalText && state.ttsOn) queueSpeech(finalText);
    await refreshSessions().catch(() => {});
    keepAtBottom();
  } catch (error) {
    typing.remove();
    setThinking(false);
    if (error?.name === 'AbortError') {
      const pending = state.steering.splice(0);
      const restored = pending.map((entry) => entry.text).filter(Boolean);
      for (const entry of pending) entry.bubble.remove();
      if (restored.length) {
        els.input.value = [...restored, els.input.value].filter(Boolean).join('\n');
        autoResize();
      }
      stopPlayback();
      await loadSession(state.sessionId).catch(() => {});
      await refreshSessions().catch(() => {});
    } else {
      assistant.remove();
      const bubble = addBubble('error', String(error.message ?? error));
      setTimeout(() => bubble.remove(), 8000);
    }
  } finally {
    for (const item of lateSteering) {
      const index = state.steering.findIndex((entry) => entry.text === item);
      if (index >= 0) {
        const [entry] = state.steering.splice(index, 1);
        entry.bubble.remove();
      }
      state.followUps.push(item);
    }
    setThinking(false);
    els.stop.hidden = true;
    state.chatController = null;
    setBusy(false);
    els.input.focus();
    scheduleFollowUps();
  }
}

function stopGenerating() {
  state.chatController?.abort();
  clearSpeechQueue();
  stopPlayback();
}

// ---- text to speech (streaming PCM via Web Audio) ----
let audioCtx = null;
let playback = null;

function getAudioContext() {
  if (!audioCtx) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    audioCtx = new Ctor();
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

function stopPlayback() {
  if (!playback) return;
  const current = playback;
  playback = null;
  try {
    current.controller.abort();
  } catch {
    // Already aborted.
  }
  for (const source of current.sources) {
    try {
      source.stop();
    } catch {
      // Already stopped.
    }
  }
  current.sources.clear();
  setSpeaking(false);
  current.finish?.();
}

let speechQueue = Promise.resolve();
let speechGeneration = 0;

function clearSpeechQueue() {
  speechGeneration += 1;
  speechQueue = Promise.resolve();
}

/** Speaks text after any already-queued speech finishes (commentary then final answer). */
function queueSpeech(text) {
  const clean = String(text ?? '').trim();
  if (!clean || !state.ttsOn) return speechQueue;
  const generation = speechGeneration;
  speechQueue = speechQueue
    .then(async () => {
      if (generation !== speechGeneration || !state.ttsOn) return;
      await speak(clean);
    })
    .catch(() => {});
  return speechQueue;
}

async function speak(text) {
  stopPlayback();
  const ctx = getAudioContext();
  if (!ctx) return speakBuffered(text);

  const controller = new AbortController();
  let finishPlayback;
  const finished = new Promise((resolve) => {
    finishPlayback = resolve;
  });
  const current = {
    controller,
    sources: new Set(),
    nextTime: ctx.currentTime + 0.12,
    active: 0,
    finish: finishPlayback,
  };
  playback = current;
  setSpeaking(true);

  try {
    const response = await fetch(`${API_BASE}/api/tts`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ text, stream: true, format: 'pcm' }),
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`TTS failed (${response.status})`);
    const sampleRate = Number(response.headers.get('x-sample-rate')) || 24000;
    const reader = response.body.getReader();
    let leftover = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      let bytes = value;
      if (leftover) {
        const merged = new Uint8Array(leftover.length + value.length);
        merged.set(leftover);
        merged.set(value, leftover.length);
        bytes = merged;
        leftover = null;
      }
      if (bytes.length % 2) {
        leftover = bytes.slice(bytes.length - 1);
        bytes = bytes.subarray(0, bytes.length - 1);
      }
      if (!bytes.length) continue;

      const samples = bytes.length / 2;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const buffer = ctx.createBuffer(1, samples, sampleRate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < samples; i += 1) channel[i] = view.getInt16(i * 2, true) / 32768;

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      const startAt = Math.max(current.nextTime, ctx.currentTime);
      source.start(startAt);
      current.nextTime = startAt + buffer.duration;
      current.sources.add(source);
      current.active += 1;
      source.onended = () => {
        current.sources.delete(source);
        current.active -= 1;
        if (current.active === 0 && playback === current) {
          playback = null;
          setSpeaking(false);
          finishPlayback?.();
        }
      };
    }

    if (current.active === 0 && playback === current) {
      playback = null;
      setSpeaking(false);
      finishPlayback?.();
    }
  } catch (error) {
    if (error?.name !== 'AbortError') console.warn('TTS failed', error);
    if (playback === current) {
      playback = null;
      setSpeaking(false);
    }
    finishPlayback?.();
  }
  await finished;
}

async function speakBuffered(text) {
  // Fallback for browsers without Web Audio.
  try {
    setSpeaking(true);
    const response = await api('/api/tts', {
      method: 'POST',
      body: JSON.stringify({ text, stream: false }),
    });
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    await new Promise((resolve) => {
      const done = () => {
        URL.revokeObjectURL(url);
        setSpeaking(false);
        resolve();
      };
      audio.addEventListener('ended', done, { once: true });
      audio.addEventListener('error', done, { once: true });
      audio.play().catch(done);
    });
  } catch (error) {
    setSpeaking(false);
    console.warn('TTS failed', error);
  }
}

// ---- speech to text ----
async function toggleRecording() {
  if (state.recording) {
    state.recorder?.stop();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    alert('Microphone is not available in this browser context.');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg', 'audio/mp4'].find(
      (type) => window.MediaRecorder?.isTypeSupported?.(type),
    );
    state.recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    state.chunks = [];
    state.recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size) state.chunks.push(event.data);
    });
    state.recorder.addEventListener('stop', async () => {
      stream.getTracks().forEach((track) => track.stop());
      state.recording = false;
      els.mic.classList.remove('recording');
      els.mic.querySelector('.mic-label').textContent = 'Talk';
      const blob = new Blob(state.chunks, { type: state.recorder.mimeType || 'audio/webm' });
      if (!blob.size) return;
      try {
        els.mic.disabled = true;
        const response = await fetch(`${API_BASE}/api/stt`, {
          method: 'POST',
          headers: authHeaders({
            'content-type': blob.type,
            'x-audio-type': blob.type,
            'x-audio-filename': 'speech.webm',
          }),
          body: blob,
        });
        const detail = await response.json();
        if (!response.ok) throw new Error(detail.error || 'Transcription failed');
        if (detail.text) await sendMessage(detail.text);
      } catch (error) {
        addBubble('error', String(error.message ?? error));
      } finally {
        els.mic.disabled = false;
      }
    });
    state.recorder.start();
    state.recording = true;
    els.mic.classList.add('recording');
    els.mic.querySelector('.mic-label').textContent = 'Stop';
  } catch (error) {
    addBubble('error', `Microphone error: ${error.message}`);
  }
}

// ---- sessions ----
async function refreshSessions() {
  const { sessions } = await (await api('/api/sessions')).json();
  els.sessionSelect.innerHTML = '';
  for (const session of sessions) {
    const option = document.createElement('option');
    option.value = session.id;
    option.textContent = session.title || 'Chat';
    els.sessionSelect.append(option);
  }
  if (!sessions.some((s) => s.id === state.sessionId) && sessions[0])
    state.sessionId = sessions[0].id;
  els.sessionSelect.value = state.sessionId;
}

async function loadSession(id) {
  clearSpeechQueue();
  stopPlayback();
  state.sessionId = id;
  localStorage.setItem('capri.session', id);
  const data = await (await api(`/api/sessions/${encodeURIComponent(id)}`)).json();
  if (Array.isArray(data.entries) && data.entries.length)
    renderEntryHistory(data.entries, data.messages ?? []);
  else renderHistory(data.messages ?? []);
}

// ---- memory ----
function memoryStatus(message) {
  els.memoryStatus.textContent = message;
  if (message) {
    setTimeout(() => {
      if (els.memoryStatus.textContent === message) els.memoryStatus.textContent = '';
    }, 3000);
  }
}

async function refreshMemory() {
  const query = els.memorySearch.value.trim();
  const url = query ? `/api/memory?q=${encodeURIComponent(query)}` : '/api/memory';
  const { facts } = await (await api(url)).json();
  const max = state.config?.memory?.maxEntries ?? 50;
  if (els.memoryCap) els.memoryCap.textContent = query ? '' : `${facts.length} / ${max}`;
  els.memoryList.innerHTML = '';
  if (!facts.length) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = query ? 'No matching facts.' : 'Nothing saved yet.';
    li.append(span);
    els.memoryList.append(li);
    return;
  }
  for (const fact of facts) {
    const li = document.createElement('li');
    const text = document.createElement('span');
    text.className = 'fact-text';
    text.textContent = fact.text;
    const kind = document.createElement('span');
    kind.className = 'kind';
    const date = new Date(fact.created_at ?? Date.now()).toLocaleDateString();
    kind.textContent = `${fact.kind}${fact.pinned ? ' · pinned' : ''} · ${date}`;
    if (fact.value !== undefined) kind.title = `value ${fact.value}`;
    text.append(kind);

    const actions = document.createElement('span');
    actions.className = 'fact-actions';

    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'ghost';
    edit.textContent = '✎';
    edit.title = 'Edit fact';
    edit.addEventListener('click', () => {
      if (li.querySelector('.fact-edit')) return;
      const box = document.createElement('div');
      box.className = 'fact-edit';
      const area = document.createElement('textarea');
      area.value = fact.text;
      area.rows = 2;
      const row = document.createElement('div');
      row.className = 'edit-actions';
      const save = document.createElement('button');
      save.type = 'button';
      save.textContent = 'Save';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'ghost';
      cancel.textContent = 'Cancel';
      row.append(save, cancel);
      box.append(area, row);
      text.style.display = 'none';
      actions.style.display = 'none';
      li.append(box);
      area.focus();
      cancel.addEventListener('click', () => {
        box.remove();
        text.style.display = '';
        actions.style.display = '';
      });
      save.addEventListener('click', async () => {
        const value = area.value.trim();
        if (!value) return;
        try {
          await api(`/api/memory/${fact.id}`, {
            method: 'PUT',
            body: JSON.stringify({ text: value }),
          });
          await refreshMemory();
          if (!els.memoryLog.hidden) await loadMemoryLog();
        } catch (error) {
          memoryStatus(String(error.message ?? error));
        }
      });
    });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'ghost';
    remove.textContent = '✕';
    remove.title = 'Forget';
    remove.addEventListener('click', async () => {
      await api(`/api/memory/${fact.id}`, { method: 'DELETE' });
      await refreshMemory();
      if (!els.memoryLog.hidden) await loadMemoryLog();
    });

    actions.append(edit, remove);
    li.append(text, actions);
    els.memoryList.append(li);
  }
}

async function loadMemoryLog() {
  try {
    const { log } = await (await api('/api/memory/log?limit=60')).json();
    renderMemoryLog(log);
  } catch (error) {
    memoryStatus(String(error.message ?? error));
  }
}

function renderMemoryLog(entries) {
  els.memoryLog.innerHTML = '';
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    empty.textContent = 'No memory changes logged yet.';
    els.memoryLog.append(empty);
    return;
  }
  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = `log-entry${entry.undone ? ' undone' : ''}`;
    const head = document.createElement('div');
    head.className = 'log-head';
    const badge = document.createElement('span');
    badge.className = `log-badge ${entry.action}`;
    badge.textContent = entry.action;
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = new Date(entry.created_at).toLocaleString();
    head.append(badge, time);
    if (!entry.undone && !['skip', 'undo'].includes(entry.action)) {
      const undo = document.createElement('button');
      undo.type = 'button';
      undo.className = 'ghost log-undo';
      undo.textContent = 'Undo';
      undo.addEventListener('click', async () => {
        try {
          await api(`/api/memory/undo/${entry.id}`, { method: 'POST' });
          memoryStatus('Undone.');
          await refreshMemory();
          await loadMemoryLog();
        } catch (error) {
          memoryStatus(String(error.message ?? error));
        }
      });
      head.append(undo);
    }
    row.append(head);
    if (entry.reason) {
      const reason = document.createElement('div');
      reason.className = 'log-reason';
      reason.textContent = entry.reason;
      row.append(reason);
    }
    const lines = [];
    for (const fact of entry.before ?? []) lines.push(`− ${fact.text}`);
    for (const fact of entry.after ?? []) lines.push(`+ ${fact.text}`);
    if (lines.length) {
      const body = document.createElement('div');
      body.className = 'log-text';
      body.textContent = lines.join('\n');
      row.append(body);
    }
    if (entry.undone) {
      const tag = document.createElement('div');
      tag.className = 'log-undone';
      tag.textContent = 'undone';
      row.append(tag);
    }
    els.memoryLog.append(row);
  }
}

async function curateMemory() {
  els.memoryCurate.disabled = true;
  memoryStatus('Curating memory…');
  try {
    const { summary } = await (await api('/api/memory/curate', { method: 'POST' })).json();
    const parts = [];
    if (summary?.deleted) parts.push(`${summary.deleted} deleted`);
    if (summary?.updated) parts.push(`${summary.updated} updated`);
    if (summary?.merged) parts.push(`${summary.merged} merged`);
    memoryStatus(parts.length ? `Curated: ${parts.join(', ')}.` : 'Curated: nothing to change.');
    await refreshMemory();
    if (!els.memoryLog.hidden) await loadMemoryLog();
  } catch (error) {
    memoryStatus(String(error.message ?? error));
  } finally {
    els.memoryCurate.disabled = false;
  }
}

// ---- initiative (voluntary comments) ----
async function pollInitiative() {
  try {
    const data = await (
      await api(`/api/initiative/announcement?since=${state.initiativeSeq}`)
    ).json();
    if (typeof data.seq !== 'number' || data.seq <= state.initiativeSeq) return;
    state.initiativeSeq = data.seq;
    const note = data.announcement;
    if (!note || note.sessionId !== state.sessionId || state.busy) return;
    clearWelcome();
    const bubble = addBubble('assistant', note.text, { time: note.createdAt });
    bubble.classList.add('initiative');
    const tag = document.createElement('div');
    tag.className = 'initiative-tag';
    tag.textContent = note.category === 'screen' ? 'unsolicited · screen' : 'unsolicited thought';
    bubble.prepend(tag);
    const metaEl = document.createElement('div');
    metaEl.className = 'meta';
    const stamp = document.createElement('span');
    stamp.textContent = formatTime(note.createdAt);
    const respondButton = document.createElement('button');
    respondButton.type = 'button';
    respondButton.className = 'ghost';
    respondButton.textContent = 'Respond';
    respondButton.title = 'Keep this comment in the conversation and reply to it';
    metaEl.append(stamp, respondButton);
    bubble.append(metaEl);
    respondButton.addEventListener('click', async () => {
      respondButton.disabled = true;
      try {
        const response = await api('/api/initiative/respond', {
          method: 'POST',
          body: JSON.stringify({ seq: note.seq, sessionId: note.sessionId }),
        });
        const data = await response.json();
        bubble.classList.remove('initiative');
        tag.remove();
        metaEl.remove();
        bubble.dataset.messageId = String(data.messageId);
        decorateBubble(bubble, {
          role: 'assistant',
          messageId: data.messageId,
          text: note.text,
          time: data.createdAt ?? note.createdAt,
          isLast: false,
        });
        els.input.placeholder = 'Reply to Capri…';
        els.input.focus();
        setTimeout(() => {
          if (els.input.placeholder === 'Reply to Capri…') els.input.placeholder = 'Message Capri…';
        }, 15000);
      } catch (error) {
        respondButton.disabled = false;
        respondButton.textContent = 'Retry';
        respondButton.title = String(error.message ?? error);
      }
    });
    if (note.mood) setMood(note.mood);
    if (state.ttsOn && note.text) queueSpeech(note.text);
    keepAtBottom();
  } catch {
    // Core offline; try again on the next poll.
  }
}

async function refreshInitiativeStatus(text) {
  const line = document.querySelector('#initiative-status');
  if (!line) return;
  if (text) {
    line.textContent = text;
    return;
  }
  try {
    const status = await (await api('/api/initiative/status')).json();
    const parts = [
      status.enabled ? 'on' : 'off',
      `status: ${status.reason}`,
      `${status.countLastHour ?? 0}/${status.hourlyLimit ?? 10} this hour`,
      status.quiet ? 'quiet hours' : 'not quiet',
    ];
    line.textContent = parts.join(' · ');
  } catch {
    line.textContent = '';
  }
}

// ---- private memory vault ----
async function vaultApi(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: authHeaders({
      ...(options.body && !(options.body instanceof Blob)
        ? { 'content-type': 'application/json' }
        : {}),
      ...(options.headers ?? {}),
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.code = data.code;
    throw error;
  }
  return data;
}

function vaultStatusLabel(status) {
  if (!status?.exists) return 'Not set up';
  if (!status.unlocked) return 'Locked';
  return `Unlocked · ${status.count ?? 0} note${status.count === 1 ? '' : 's'}`;
}

function updateVaultUi() {
  const status = state.vault.status;
  const unlocked = Boolean(status?.unlocked);
  els.toggleVault.classList.toggle('active', unlocked);
  els.toggleVault.title = unlocked ? 'Private memory (unlocked)' : 'Private memory (locked)';
}

async function refreshVaultStatus() {
  state.vault.status = await vaultApi('/api/vault/status');
  updateVaultUi();
  return state.vault.status;
}

async function submitVaultUnlock(password, confirmValue, create) {
  if (create && password !== confirmValue) throw new Error('The passwords do not match.');
  const status = await vaultApi('/api/vault/unlock', {
    method: 'POST',
    body: JSON.stringify({ password, create }),
  });
  state.vault.status = status;
  updateVaultUi();
  return status;
}

function renderVaultLockView(status) {
  els.vaultChatView.hidden = true;
  els.vaultLockView.hidden = false;
  els.vaultError.textContent = '';
  const create = !status?.exists;
  els.vaultLockHint.textContent = create
    ? 'Create a password of at least 8 characters to set up your encrypted vault.'
    : 'Unlock your encrypted vault to see private notes and talk privately.';
  els.vaultPassword.value = '';
  els.vaultPasswordConfirm.value = '';
  els.vaultPasswordConfirm.hidden = !create;
  els.vaultUnlockSubmit.textContent = create ? 'Create vault' : 'Unlock';
  els.vaultPassword.autocomplete = create ? 'new-password' : 'current-password';
  els.vaultPassword.placeholder = create ? 'New password (8+ characters)' : 'Password';
}

function renderVaultMessages() {
  els.vaultMessages.innerHTML = '';
  if (!state.vault.messages.length) {
    const empty = document.createElement('p');
    empty.className = 'hint vault-empty';
    empty.textContent =
      'Private conversation. Nothing here touches your normal history, memory or tools.';
    els.vaultMessages.append(empty);
    return;
  }
  for (const message of state.vault.messages) {
    const item = document.createElement('div');
    item.className = `vault-msg ${message.role}`;
    const body = document.createElement('div');
    body.className = 'vault-msg-body';
    if (message.role === 'assistant') setMarkdown(body, message.content);
    else body.textContent = message.content;
    item.append(body);
    els.vaultMessages.append(item);
  }
  els.vaultMessages.scrollTop = els.vaultMessages.scrollHeight;
}

function renderVaultChatView() {
  els.vaultLockView.hidden = true;
  els.vaultChatView.hidden = false;
  const status = state.vault.status;
  const minutes = status?.autoLockMinutes ?? 5;
  els.vaultChatStatus.textContent = status?.externalApi
    ? `Encrypted · external API allowed · auto-locks after ${minutes} min`
    : `Encrypted · local model · auto-locks after ${minutes} min`;
  renderVaultMessages();
}

async function refreshVaultModal() {
  try {
    const status = await refreshVaultStatus();
    if (!status.unlocked) {
      state.vault.messages = [];
      renderVaultLockView(status);
    } else {
      const { messages } = await vaultApi('/api/vault/history');
      state.vault.messages = Array.isArray(messages) ? messages : [];
      renderVaultChatView();
    }
  } catch (error) {
    els.vaultError.textContent = String(error.message ?? error);
  }
  renderVaultSettings();
}

async function openVaultModal() {
  els.vaultModal.hidden = false;
  els.vaultError.textContent = '';
  els.vaultChatError.textContent = '';
  await refreshVaultModal();
  if (!els.vaultLockView.hidden) els.vaultPassword.focus();
  else els.vaultInput.focus();
}

async function lockVault() {
  if (state.vault.controller) {
    state.vault.controller.abort();
    state.vault.controller = null;
  }
  try {
    state.vault.status = await vaultApi('/api/vault/lock', { method: 'POST' });
  } catch {
    state.vault.status = { ...(state.vault.status ?? {}), unlocked: false, count: 0 };
  }
  state.vault.messages = [];
  state.vault.streaming = false;
  updateVaultUi();
  if (!els.vaultModal.hidden) renderVaultLockView(state.vault.status);
  renderVaultSettings();
}

function closeVaultModal() {
  els.vaultModal.hidden = true;
  if (state.vault.controller) {
    state.vault.controller.abort();
    state.vault.controller = null;
  }
  maybeLockOnPanelsClosed();
}

function maybeLockOnPanelsClosed() {
  if (!els.vaultModal.hidden || !els.settingsPanel.hidden) return;
  if (state.vault.status?.unlocked) void lockVault();
}

async function sendVaultMessage() {
  const text = els.vaultInput.value.trim();
  if (!text || state.vault.streaming) return;
  if (text.length > 2000) {
    els.vaultChatError.textContent = 'Private messages are limited to 2,000 characters.';
    return;
  }
  els.vaultChatError.textContent = '';
  els.vaultInput.value = '';
  state.vault.streaming = true;
  els.vaultSend.disabled = true;
  els.vaultInput.disabled = true;
  const userMessage = { role: 'user', content: text };
  state.vault.messages.push(userMessage);
  renderVaultMessages();

  const assistantItem = document.createElement('div');
  assistantItem.className = 'vault-msg assistant';
  const assistantBody = document.createElement('div');
  assistantBody.className = 'vault-msg-body';
  const typing = document.createElement('div');
  typing.className = 'typing';
  typing.innerHTML = '<i></i><i></i><i></i>';
  assistantBody.append(typing);
  assistantItem.append(assistantBody);
  els.vaultMessages.append(assistantItem);
  els.vaultMessages.scrollTop = els.vaultMessages.scrollHeight;

  let streamed = '';
  const controller = new AbortController();
  state.vault.controller = controller;
  try {
    const response = await fetch(`${API_BASE}/api/vault/chat`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ text, stream: true }),
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      const detail = await response.json().catch(() => ({}));
      const error = new Error(detail.error || `Private chat failed (${response.status})`);
      error.status = response.status;
      error.code = detail.code;
      throw error;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finished = false;
    let replyText = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let event;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }
          if (event.type === 'delta') {
            if (!streamed) typing.remove();
            streamed += event.text;
            setMarkdown(assistantBody, streamed);
            els.vaultMessages.scrollTop = els.vaultMessages.scrollHeight;
          } else if (event.type === 'done') {
            finished = true;
            replyText = event.message?.content ?? streamed;
            typing.remove();
            setMarkdown(assistantBody, replyText);
          } else if (event.type === 'error') {
            throw new Error(event.message);
          }
        }
      }
    }
    if (finished) {
      state.vault.messages.push({ role: 'assistant', content: replyText });
      renderVaultMessages();
      els.vaultMessages.scrollTop = els.vaultMessages.scrollHeight;
    } else {
      assistantItem.remove();
    }
  } catch (error) {
    assistantItem.remove();
    if (error?.name === 'AbortError') {
      // Locked or closed mid-reply.
    } else if (error.status === 423 || error.code === 'locked') {
      state.vault.streaming = false;
      els.vaultSend.disabled = false;
      els.vaultInput.disabled = false;
      await refreshVaultModal();
      return;
    } else {
      els.vaultChatError.textContent = String(error.message ?? error);
      state.vault.messages = state.vault.messages.filter((item) => item !== userMessage);
      renderVaultMessages();
    }
  } finally {
    if (state.vault.controller === controller) state.vault.controller = null;
    state.vault.streaming = false;
    els.vaultSend.disabled = false;
    els.vaultInput.disabled = false;
    els.vaultInput.focus();
  }
}

async function renderVaultSettings(message = '') {
  const container = document.querySelector('#vault-settings');
  if (!container) return;
  let status = state.vault.status;
  try {
    status = await refreshVaultStatus();
  } catch {
    // Keep the previous status when the core is unreachable.
  }
  container.innerHTML = '';

  const summary = document.createElement('div');
  summary.className = 'vault-summary';
  const stateText = document.createElement('span');
  stateText.className = 'vault-state';
  stateText.textContent = `Encrypted vault: ${vaultStatusLabel(status)}`;
  const openButton = document.createElement('button');
  openButton.type = 'button';
  openButton.className = 'ghost';
  openButton.textContent = 'Open private chat';
  openButton.addEventListener('click', () => {
    if (els.vaultModal.hidden) void openVaultModal();
  });
  summary.append(stateText, openButton);
  container.append(summary);

  const feedback = document.createElement('span');
  feedback.className = 'personality-status';
  feedback.textContent = message;
  if (message) setTimeout(() => (feedback.textContent = ''), 4000);
  container.append(feedback);

  const errorLine = document.createElement('p');
  errorLine.className = 'vault-error';
  container.append(errorLine);

  if (status?.externalApi) {
    const label = document.createElement('label');
    label.className = 'vault-check';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.path = 'vault.allowExternalApi';
    checkbox.checked = Boolean(status.allowExternalApi);
    label.append(
      checkbox,
      document.createTextNode(
        ' Allow the external model API to receive private messages, notes and recent private replies (then Save settings)',
      ),
    );
    container.append(label);
  }

  if (!status?.exists || !status.unlocked) {
    const create = !status?.exists;
    const form = document.createElement('form');
    form.className = 'vault-form-inline';
    const password = document.createElement('input');
    password.type = 'password';
    password.placeholder = create ? 'New password (8+ characters)' : 'Password';
    password.minLength = 8;
    password.maxLength = 256;
    password.autocomplete = create ? 'new-password' : 'current-password';
    password.required = true;
    form.append(password);
    let confirmInput = null;
    if (create) {
      confirmInput = document.createElement('input');
      confirmInput.type = 'password';
      confirmInput.placeholder = 'Repeat password';
      confirmInput.minLength = 8;
      confirmInput.maxLength = 256;
      confirmInput.autocomplete = 'new-password';
      confirmInput.required = true;
      form.append(confirmInput);
    }
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.textContent = create ? 'Create vault' : 'Unlock';
    form.append(submit);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorLine.textContent = '';
      try {
        await submitVaultUnlock(password.value, confirmInput?.value ?? '', create);
        await renderVaultSettings(create ? 'Vault created.' : 'Vault unlocked.');
      } catch (error) {
        errorLine.textContent = String(error.message ?? error);
      }
    });
    container.append(form);
  } else {
    const noteForm = document.createElement('form');
    noteForm.className = 'vault-form-inline';
    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.maxLength = 1200;
    noteInput.placeholder = 'Add a private note for Capri…';
    const noteSave = document.createElement('button');
    noteSave.type = 'submit';
    noteSave.textContent = 'Save note';
    noteForm.append(noteInput, noteSave);
    noteForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const text = noteInput.value.trim();
      if (!text) return;
      errorLine.textContent = '';
      try {
        await vaultApi('/api/vault/notes', { method: 'POST', body: JSON.stringify({ text }) });
        await renderVaultSettings('Note saved.');
      } catch (error) {
        errorLine.textContent = String(error.message ?? error);
      }
    });
    container.append(noteForm);

    const notesList = document.createElement('ul');
    notesList.className = 'vault-notes';
    container.append(notesList);
    try {
      const { notes } = await vaultApi('/api/vault/notes');
      if (!notes.length) {
        const empty = document.createElement('li');
        empty.className = 'hint';
        empty.textContent = 'No private notes yet.';
        notesList.append(empty);
      }
      for (const note of notes) {
        const li = document.createElement('li');
        const text = document.createElement('span');
        text.textContent = note.text;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'ghost';
        remove.textContent = 'Remove';
        remove.addEventListener('click', async () => {
          try {
            await vaultApi(`/api/vault/notes/${encodeURIComponent(note.id)}`, {
              method: 'DELETE',
            });
            await renderVaultSettings('Note removed.');
          } catch (error) {
            errorLine.textContent = String(error.message ?? error);
          }
        });
        li.append(text, remove);
        notesList.append(li);
      }
    } catch (error) {
      errorLine.textContent = String(error.message ?? error);
    }

    const details = document.createElement('details');
    details.className = 'vault-password-box';
    const summaryEl = document.createElement('summary');
    summaryEl.textContent = 'Change password';
    details.append(summaryEl);
    const pwForm = document.createElement('form');
    pwForm.className = 'vault-form-inline';
    const addInput = (placeholder, autocomplete) => {
      const input = document.createElement('input');
      input.type = 'password';
      input.placeholder = placeholder;
      input.minLength = 8;
      input.maxLength = 256;
      input.autocomplete = autocomplete;
      input.required = true;
      return input;
    };
    const current = addInput('Current password', 'current-password');
    const next = addInput('New password (8+ chars)', 'new-password');
    const nextConfirm = addInput('Repeat new password', 'new-password');
    const changeButton = document.createElement('button');
    changeButton.type = 'submit';
    changeButton.textContent = 'Change password';
    pwForm.append(current, next, nextConfirm, changeButton);
    pwForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorLine.textContent = '';
      if (next.value !== nextConfirm.value) {
        errorLine.textContent = 'The new passwords do not match.';
        return;
      }
      try {
        state.vault.status = await vaultApi('/api/vault/password', {
          method: 'POST',
          body: JSON.stringify({ current: current.value, next: next.value }),
        });
        state.vault.messages = [];
        updateVaultUi();
        await renderVaultSettings('Password changed. Private chat history was cleared.');
      } catch (error) {
        errorLine.textContent = String(error.message ?? error);
      }
    });
    details.append(pwForm);
    container.append(details);

    const lockRow = document.createElement('div');
    lockRow.className = 'vault-lock-row';
    const lockNow = document.createElement('button');
    lockNow.type = 'button';
    lockNow.className = 'ghost';
    lockNow.textContent = 'Lock now';
    lockNow.addEventListener('click', async () => {
      await lockVault();
    });
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = `Auto-locks after ${status.autoLockMinutes ?? 5} min idle or when panels close.`;
    lockRow.append(lockNow, hint);
    container.append(lockRow);
  }
}

// ---- settings ----
function addSettingsSection(title) {
  const section = document.createElement('div');
  section.className = 'settings-section';
  const heading = document.createElement('h3');
  heading.textContent = title;
  section.append(heading);
  els.settingsForm.append(section);
  return section;
}

function addTextField(section, label, path, value) {
  const field = document.createElement('div');
  field.className = 'field';
  const lab = document.createElement('label');
  lab.textContent = label;
  lab.htmlFor = `setting-${path}`;
  const input = document.createElement('input');
  input.id = `setting-${path}`;
  input.type = 'text';
  input.value = value ?? '';
  input.dataset.path = path;
  field.append(lab, input);
  section.append(field);
  return input;
}

function addSecretField(section, label, path, hasKey) {
  const field = document.createElement('div');
  field.className = 'field';
  const lab = document.createElement('label');
  lab.textContent = label;
  lab.htmlFor = `setting-${path}`;
  const input = document.createElement('input');
  input.id = `setting-${path}`;
  input.type = 'password';
  input.autocomplete = 'off';
  input.dataset.secret = path;
  input.placeholder = hasKey ? '•••••••• (configured — leave blank to keep)' : 'not set';
  field.append(lab, input);
  section.append(field);
  return input;
}

function addDatalist(section, id, values) {
  const list = document.createElement('datalist');
  list.id = id;
  for (const value of new Set(values ?? [])) {
    if (!value) continue;
    const option = document.createElement('option');
    option.value = value;
    list.append(option);
  }
  section.append(list);
}

function addServiceStatus(section, key) {
  const status = document.createElement('div');
  status.className = 'service-status';
  status.dataset.service = key;
  status.textContent = 'checking…';
  section.append(status);
  return status;
}

function updateServiceStatus() {
  const services = state.services;
  for (const status of document.querySelectorAll('.service-status')) {
    const key = status.dataset.service;
    let text = 'checking…';
    let ok = null;
    if (services) {
      const info = services[key];
      if (key === 'embeddings' && !info?.configured) {
        text = 'local hashed embeddings';
        ok = true;
      } else if (info) {
        const parts = [info.online ? 'online' : 'offline'];
        if (key === 'llm' && info.models?.length) parts.push(`${info.models.length} model(s)`);
        if (key === 'tts' && info.voices?.length) parts.push(`${info.voices.length} voice(s)`);
        if (key === 'embeddings' && info.online) parts.push('remote');
        text = parts.join(' · ');
        ok = Boolean(info.online);
      } else {
        text = 'unknown';
        ok = false;
      }
    }
    status.textContent = text;
    status.classList.toggle('ok', ok === true);
    status.classList.toggle('bad', ok === false);
  }
}

async function loadServices() {
  try {
    state.services = await (await api('/api/services')).json();
  } catch {
    state.services = null;
  }
  updateServiceStatus();
  return state.services;
}

function addCheckboxField(section, label, path, checked) {
  const field = document.createElement('div');
  field.className = 'field checkbox-field';
  const lab = document.createElement('label');
  lab.htmlFor = `setting-${path}`;
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = `setting-${path}`;
  input.dataset.path = path;
  input.checked = Boolean(checked);
  lab.append(input, document.createTextNode(` ${label}`));
  field.append(lab);
  section.append(field);
  return input;
}

function renderSettings() {
  const c = state.config;
  if (!c) return;
  els.settingsForm.innerHTML = '';

  const services = state.services;

  const llmSection = addSettingsSection('LLM');
  addTextField(llmSection, 'Endpoint', 'llm.baseUrl', c.llm.baseUrl);
  const llmModelInput = addTextField(llmSection, 'Model', 'llm.model', c.llm.model);
  addDatalist(llmSection, 'llm-models', services?.llm?.models ?? []);
  llmModelInput.setAttribute('list', 'llm-models');
  addSecretField(llmSection, 'API key', 'llm.apiKey', c.llm.hasApiKey);
  addServiceStatus(llmSection, 'llm');

  const speechSection = addSettingsSection('Speech');
  addTextField(speechSection, 'STT endpoint', 'stt.baseUrl', c.stt.baseUrl);
  addTextField(speechSection, 'STT model', 'stt.model', c.stt.model);
  addTextField(speechSection, 'STT language', 'stt.language', c.stt.language);
  addSecretField(speechSection, 'STT API key', 'stt.apiKey', c.stt.hasApiKey);
  addServiceStatus(speechSection, 'stt');
  addTextField(speechSection, 'TTS endpoint', 'tts.baseUrl', c.tts.baseUrl);
  const ttsVoiceInput = addTextField(speechSection, 'TTS voice', 'tts.voice', c.tts.voice);
  addDatalist(speechSection, 'tts-voices', services?.tts?.voices ?? []);
  ttsVoiceInput.setAttribute('list', 'tts-voices');
  addSecretField(speechSection, 'TTS API key', 'tts.apiKey', c.tts.hasApiKey);
  addServiceStatus(speechSection, 'tts');

  const embedSection = addSettingsSection('Embeddings');
  addTextField(
    embedSection,
    'Endpoint (optional)',
    'embeddings.baseUrl',
    c.embeddings?.baseUrl ?? '',
  );
  const embedModelInput = addTextField(
    embedSection,
    'Model (optional)',
    'embeddings.model',
    c.embeddings?.model ?? '',
  );
  addDatalist(embedSection, 'embedding-models', services?.embeddings?.models ?? []);
  embedModelInput.setAttribute('list', 'embedding-models');
  addSecretField(embedSection, 'API key', 'embeddings.apiKey', c.embeddings?.hasApiKey);
  addServiceStatus(embedSection, 'embeddings');
  const embedHint = document.createElement('p');
  embedHint.className = 'hint';
  embedHint.textContent = 'Leave empty to use the built-in local hashed embeddings.';
  embedSection.append(embedHint);

  const refreshRow = document.createElement('div');
  refreshRow.className = 'settings-actions';
  const refreshButton = document.createElement('button');
  refreshButton.type = 'button';
  refreshButton.textContent = 'Refresh services';
  refreshButton.addEventListener('click', async () => {
    await loadServices();
    renderSettings();
  });
  refreshRow.append(refreshButton);
  els.settingsForm.append(refreshRow);

  const access = addSettingsSection('Access');
  addTextField(
    access,
    'Allowed folders (whitelist, comma-separated — empty allows all except blocked)',
    'files.allowedDirs',
    (c.files?.allowedDirs ?? []).join(', '),
  );
  addTextField(
    access,
    'Blocked folders (always denied, comma-separated)',
    'files.blockedDirs',
    (c.files?.blockedDirs ?? []).join(', '),
  );
  const accessHint = document.createElement('p');
  accessHint.className = 'hint';
  accessHint.textContent =
    'Allowed list empty: file tools may use any folder except blocked ones. Allowed list set: folders inside are allowed, blocked folders are always denied, and reading/writing elsewhere asks for your approval (Allow once / Allow folder / Deny). Relative paths resolve against the first allowed folder, or the data folder when the list is empty. Shell access is governed separately.';
  access.append(accessHint);
  addTextField(access, 'Shell working directory (optional)', 'shell.cwd', c.shell?.cwd ?? '');

  const memorySection = addSettingsSection('Memory');
  addCheckboxField(
    memorySection,
    'Auto-extract durable facts after each reply',
    'memory.autoExtract',
    c.memory?.autoExtract !== false,
  );
  addCheckboxField(
    memorySection,
    'Weekly memory review (curate)',
    'memory.autoCurate',
    c.memory?.autoCurate !== false,
  );

  const chatSection = addSettingsSection('Chat');
  addCheckboxField(
    chatSection,
    'Auto-title new conversations from the first exchange',
    'sessions.autoTitle',
    c.sessions?.autoTitle !== false,
  );

  const fxSection = addSettingsSection('Effects');
  const fxField = document.createElement('div');
  fxField.className = 'field checkbox-field';
  const fxLabel = document.createElement('label');
  fxLabel.htmlFor = 'setting-fx-enabled';
  const fxInput = document.createElement('input');
  fxInput.type = 'checkbox';
  fxInput.id = 'setting-fx-enabled';
  fxInput.checked = effectsPreference();
  fxInput.addEventListener('change', () => {
    setEffectsEnabled(fxInput.checked);
    if (fxInput.checked) {
      triggerGlitch();
      brandLightning();
    }
  });
  fxLabel.append(fxInput, document.createTextNode(' Visual glitch & lightning effects'));
  fxField.append(fxLabel);
  fxSection.append(fxField);

  if (window.__TAURI__) {
    const windowSection = addSettingsSection('Window');
    const field = document.createElement('div');
    field.className = 'field checkbox-field';
    const label = document.createElement('label');
    label.htmlFor = 'setting-always-on-top';
    const pinCheckbox = document.createElement('input');
    pinCheckbox.type = 'checkbox';
    pinCheckbox.id = 'setting-always-on-top';
    pinCheckbox.checked = true;
    pinCheckbox.addEventListener('change', () => {
      invoke('set_pin', { enabled: pinCheckbox.checked });
    });
    label.append(
      pinCheckbox,
      document.createTextNode(' Always on top (character window stays above other windows)'),
    );
    field.append(label);
    windowSection.append(field);
    Promise.resolve(invoke('pin_state'))
      .then((pinned) => {
        if (typeof pinned === 'boolean') pinCheckbox.checked = pinned;
      })
      .catch(() => {});
  }

  const toolsSection = addSettingsSection('Tools');
  const list = document.createElement('div');
  list.className = 'tools-list';
  for (const tool of c.toolsCatalog ?? []) {
    const row = document.createElement('label');
    row.className = 'tool-row';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.path = 'tools.enabled';
    checkbox.dataset.tool = tool.name;
    checkbox.checked = Boolean(tool.enabled);
    const info = document.createElement('span');
    info.className = 'tool-info';
    const name = document.createElement('span');
    name.className = 'tool-name';
    name.textContent = tool.name;
    const desc = document.createElement('span');
    desc.className = 'tool-desc';
    desc.textContent = tool.description;
    info.append(name, desc);
    row.append(checkbox, info);
    if (tool.caution) {
      const tag = document.createElement('span');
      tag.className = 'tool-state caution';
      tag.textContent = 'runs commands';
      row.append(tag);
    } else if (!tool.available) {
      const stateTag = document.createElement('span');
      stateTag.className = 'tool-state';
      stateTag.textContent =
        tool.gate === 'files'
          ? 'needs folders'
          : tool.gate === 'browser'
            ? 'needs Blood Browser'
            : 'unavailable';
      row.append(stateTag);
    }
    list.append(row);
  }
  toolsSection.append(list);
  const toolsHint = document.createElement('p');
  toolsHint.className = 'hint';
  toolsHint.textContent =
    'Toggles apply immediately after saving. The shell tool runs local commands on this machine; file tools follow the allowed/blocked folders and ask for approval outside a non-empty whitelist; browse tools need Blood Browser installed.';
  toolsSection.append(toolsHint);

  const avatarSection = addSettingsSection('Avatar interaction');
  addCheckboxField(
    avatarSection,
    'React to taps on Capri (body-part streaks, reactions, break/apology)',
    'avatar.interaction',
    c.avatar?.interaction !== false,
  );
  addTextField(
    avatarSection,
    'Maximum pause between taps (seconds, 1–15)',
    'avatar.tapGapSeconds',
    c.avatar?.tapGapSeconds ?? 10,
  );
  const avatarHint = document.createElement('p');
  avatarHint.className = 'hint';
  avatarHint.textContent =
    'Tap the same body part repeatedly: 5 taps gets her attention, 10 earns a warning, 15 asks for a break. Say “sorry” in chat to make up. Chat commands like “dance”, “do a pull-up”, “move left/right” or “come here” move her too.';
  avatarSection.append(avatarHint);

  const initiativeSection = addSettingsSection('Initiative');
  addCheckboxField(
    initiativeSection,
    'Let Capri start occasional comments while you are idle',
    'initiative.enabled',
    c.initiative?.enabled === true,
  );
  addCheckboxField(
    initiativeSection,
    'Occasional spontaneous thoughts',
    'initiative.spontaneous',
    c.initiative?.spontaneous !== false,
  );
  addCheckboxField(
    initiativeSection,
    'Comment on a screenshot of the screen when taking a look',
    'initiative.screenComments',
    c.initiative?.screenComments !== false,
  );
  addTextField(
    initiativeSection,
    'Maximum comments per hour (1–120)',
    'initiative.hourlyLimit',
    c.initiative?.hourlyLimit ?? 10,
  );
  addTextField(
    initiativeSection,
    'Idle before commenting (seconds, 15–1800)',
    'initiative.minIdleSeconds',
    c.initiative?.minIdleSeconds ?? 60,
  );
  addCheckboxField(
    initiativeSection,
    'Quiet hours',
    'initiative.quietHoursEnabled',
    c.initiative?.quietHoursEnabled !== false,
  );
  addTextField(
    initiativeSection,
    'Quiet hours start (0–23)',
    'initiative.quietStart',
    c.initiative?.quietStart ?? 23,
  );
  addTextField(
    initiativeSection,
    'Quiet hours end (0–23)',
    'initiative.quietEnd',
    c.initiative?.quietEnd ?? 9,
  );
  addCheckboxField(
    initiativeSection,
    'Let Capri roam around the screen (she pauses while you interact)',
    'initiative.roam',
    c.initiative?.roam === true,
  );
  addTextField(
    initiativeSection,
    'Time between moves (seconds, 30–1800)',
    'initiative.roamIntervalSeconds',
    c.initiative?.roamIntervalSeconds ?? 120,
  );
  const initiativeNote = document.createElement('p');
  initiativeNote.className = 'hint';
  initiativeNote.textContent =
    'Comments are ephemeral: shown on the pet and in the open chat window, never saved to conversation history or memory. Press Respond on a comment to keep it in the conversation and reply; otherwise the latest comment stays available as context for about 10 minutes.';
  initiativeSection.append(initiativeNote);
  const initiativeTestRow = document.createElement('div');
  initiativeTestRow.className = 'vault-lock-row';
  const initiativeTest = document.createElement('button');
  initiativeTest.type = 'button';
  initiativeTest.className = 'ghost';
  initiativeTest.textContent = 'Test comment now';
  const initiativeStatus = document.createElement('span');
  initiativeStatus.id = 'initiative-status';
  initiativeStatus.className = 'hint';
  initiativeTestRow.append(initiativeTest, initiativeStatus);
  initiativeSection.append(initiativeTestRow);
  initiativeTest.addEventListener('click', async () => {
    initiativeTest.disabled = true;
    await refreshInitiativeStatus('Thinking of something…');
    try {
      const result = await (
        await api('/api/initiative/preview', { method: 'POST', body: JSON.stringify({}) })
      ).json();
      await refreshInitiativeStatus(
        result.speak
          ? `Example: “${result.text}”`
          : `No comment right now (${result.reason ?? result.error ?? 'declined'}).`,
      );
    } catch (error) {
      await refreshInitiativeStatus(String(error.message ?? error));
    } finally {
      initiativeTest.disabled = false;
    }
  });
  refreshInitiativeStatus();

  const vaultSection = addSettingsSection('Private memory');
  const vaultWrap = document.createElement('div');
  vaultWrap.id = 'vault-settings';
  vaultWrap.className = 'vault-settings';
  vaultSection.append(vaultWrap);
  renderVaultSettings();

  const rows = [
    ['LLM API key', c.llm.hasApiKey ? 'configured' : 'none'],
    ['STT API key', c.stt.hasApiKey ? 'configured' : 'none'],
    ['TTS API key', c.tts.hasApiKey ? 'configured' : 'none'],
    ['Embeddings', c.embeddings?.configured ? 'remote' : 'local'],
    ['Character', c.character?.name ?? 'Capri'],
  ];
  els.settingsBody.innerHTML = '';
  for (const [label, value] of rows) {
    const row = document.createElement('div');
    row.className = 'row';
    const left = document.createElement('span');
    left.textContent = label;
    const right = document.createElement('span');
    right.textContent = value;
    row.append(left, right);
    els.settingsBody.append(row);
  }
  updateServiceStatus();
}

async function saveSettings() {
  const patch = {};
  const enabledTools = [];
  for (const input of els.settingsForm.querySelectorAll('input[data-path]')) {
    const path = input.dataset.path;
    if (path === 'tools.enabled') {
      if (input.checked) enabledTools.push(input.dataset.tool);
      continue;
    }
    const [section, key] = path.split('.');
    patch[section] ??= {};
    patch[section][key] = input.type === 'checkbox' ? input.checked : input.value.trim();
  }
  patch.tools = { ...(patch.tools ?? {}), enabled: enabledTools };
  for (const input of els.settingsForm.querySelectorAll('input[data-secret]')) {
    const value = input.value.trim();
    if (!value) continue;
    const [section, key] = input.dataset.secret.split('.');
    patch[section] ??= {};
    patch[section][key] = value;
  }
  try {
    const updated = await (
      await api('/api/config', {
        method: 'PUT',
        body: JSON.stringify(patch),
      })
    ).json();
    state.config = updated;
    await loadServices();
    renderSettings();
    refreshHealth();
    els.settingsStatus.textContent = 'Saved.';
    setTimeout(() => (els.settingsStatus.textContent = ''), 2500);
  } catch (error) {
    els.settingsStatus.textContent = String(error.message ?? error);
  }
}

// ---- character: personality + communication style ----
function renderStyleChips() {
  const character = state.character;
  if (!character) return;
  els.styleChips.innerHTML = '';
  for (const style of character.styles) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'style-chip' + (style.id === character.style ? ' active' : '');
    button.textContent = style.id;
    button.title = style.description;
    button.addEventListener('click', () => setStyle(style.id));
    els.styleChips.append(button);
  }
}

async function loadCharacter() {
  state.character = await (await api('/api/character')).json();
  els.personalityText.value = state.character.personality ?? '';
  renderStyleChips();
}

async function setStyle(style) {
  if (!state.character || state.character.style === style) return;
  const result = await (
    await api('/api/character/style', {
      method: 'PUT',
      body: JSON.stringify({ style }),
    })
  ).json();
  state.character.style = result.style;
  renderStyleChips();
}

async function savePersonality() {
  const text = els.personalityText.value;
  try {
    const result = await (
      await api('/api/character/personality', {
        method: 'PUT',
        body: JSON.stringify({ personality: text }),
      })
    ).json();
    state.character.personality = result.personality;
    els.personalityStatus.textContent = 'Saved.';
    setTimeout(() => (els.personalityStatus.textContent = ''), 2500);
  } catch (error) {
    els.personalityStatus.textContent = String(error.message ?? error);
  }
}

async function resetPersonality() {
  if (!confirm('Reset personality to the default Capri persona?')) return;
  const result = await (await api('/api/character/personality/reset', { method: 'POST' })).json();
  state.character.personality = result.personality;
  els.personalityText.value = result.personality;
  els.personalityStatus.textContent = 'Reset to default.';
  setTimeout(() => (els.personalityStatus.textContent = ''), 2500);
}

// ---- health ----
async function refreshHealth() {
  try {
    const { providers } = await (await api('/api/health')).json();
    let okCount = 0;
    for (const dot of document.querySelectorAll('.dot')) {
      const ok = Boolean(providers[dot.dataset.provider]);
      dot.classList.toggle('ok', ok);
      dot.classList.toggle('bad', !ok);
      if (ok) okCount += 1;
    }
    els.statusLabel.textContent = okCount === 3 ? 'online' : `${okCount}/3 online`;
  } catch {
    els.statusLabel.textContent = 'core offline';
  }
}

function autoResize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 160)}px`;
}

function openPanel(panel) {
  for (const other of [els.memoryPanel, els.settingsPanel]) {
    if (other !== panel) other.hidden = true;
  }
  panel.hidden = !panel.hidden;
  els.toggleMemory.classList.toggle('active', !els.memoryPanel.hidden);
  els.toggleSettings.classList.toggle('active', !els.settingsPanel.hidden);
  if (!panel.hidden && panel === els.memoryPanel) refreshMemory();
  if (!panel.hidden && panel === els.settingsPanel) {
    renderSettings();
    loadServices().then(renderSettings);
  }
  maybeLockOnPanelsClosed();
}

async function init() {
  applyEffectsClass();
  scheduleGlitches();
  const tokenResponse = await fetch(`${API_BASE}/api/token`);
  if (!tokenResponse.ok) throw new Error('Could not obtain an access token.');
  state.token = (await tokenResponse.json()).token;
  state.config = await (await api('/api/config')).json();
  els.toggleTts.classList.toggle('active', state.ttsOn);
  await loadServices();
  await refreshVaultStatus().catch(() => {});
  try {
    const status = await (await api('/api/initiative/status')).json();
    state.initiativeSeq = typeof status.seq === 'number' ? status.seq : 0;
  } catch {
    // Ignore; poll starts at 0.
  }
  renderSettings();
  setInterval(pollInitiative, 4000);
  await loadCharacter();
  refreshHealth();
  setInterval(refreshHealth, 15000);

  state.sessionId = localStorage.getItem('capri.session') || 'default';
  await refreshSessions();
  await loadSession(state.sessionId).catch(() => loadSession('default'));

  els.transcript.addEventListener('click', (event) => {
    const anchor = event.target.closest('a[href]');
    if (!anchor || !window.__TAURI__) return;
    event.preventDefault();
    invoke('open_external', { url: anchor.getAttribute('href') });
  });
  els.send.addEventListener('click', () => sendMessage());
  els.stop.addEventListener('click', stopGenerating);
  els.attachBtn.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', async () => {
    await addFiles(els.fileInput.files ?? []);
    els.fileInput.value = '';
  });
  document.addEventListener('paste', async (event) => {
    if (els.vaultModal && !els.vaultModal.hidden) return;
    const target = event.target;
    const editable =
      target instanceof HTMLElement && target.matches('input, textarea, [contenteditable="true"]');
    if (editable && target !== els.input) return;
    const files = clipboardFiles(event);
    if (!files.length) return;
    event.preventDefault();
    await addFiles(files);
  });
  let dragDepth = 0;
  const hasDraggedFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes('Files');
  window.addEventListener('dragenter', (event) => {
    if (!hasDraggedFiles(event)) return;
    dragDepth += 1;
    document.body.classList.add('drag-over');
  });
  window.addEventListener('dragover', (event) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
  });
  window.addEventListener('dragleave', (event) => {
    if (!hasDraggedFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.body.classList.remove('drag-over');
  });
  window.addEventListener('drop', async (event) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('drag-over');
    await addFiles(event.dataTransfer?.files ?? []);
  });

  if (window.__TAURI__ && els.windowControls) {
    els.winMin.addEventListener('click', () => invoke('minimize_window'));
    els.winMax.addEventListener('click', () => invoke('toggle_maximize'));
    els.winClose.addEventListener('click', () => invoke('hide_window'));
    els.topbar.addEventListener('pointerdown', (event) => {
      if (event.target.closest('button, select, input, textarea, a')) return;
      invoke('start_drag');
    });
    els.topbar.addEventListener('dblclick', (event) => {
      if (event.target.closest('button, select, input, textarea, a')) return;
      invoke('toggle_maximize');
    });
  } else if (els.windowControls) {
    els.windowControls.hidden = true;
  }
  els.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  });
  els.input.addEventListener('input', autoResize);
  els.mic.addEventListener('click', toggleRecording);
  els.toggleTts.addEventListener('click', () => {
    state.ttsOn = !state.ttsOn;
    localStorage.setItem('capri.tts', state.ttsOn ? 'on' : 'off');
    els.toggleTts.classList.toggle('active', state.ttsOn);
  });
  els.sessionSelect.addEventListener('change', () => loadSession(els.sessionSelect.value));
  els.newChat.addEventListener('click', async () => {
    const { session } = await (
      await api('/api/sessions', { method: 'POST', body: JSON.stringify({}) })
    ).json();
    await refreshSessions();
    await loadSession(session.id);
  });
  els.resetChat.addEventListener('click', async () => {
    if (!confirm('Clear this conversation?')) return;
    await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/reset`, { method: 'POST' });
    renderHistory([]);
    resetMood();
  });
  els.toggleMemory.addEventListener('click', () => openPanel(els.memoryPanel));
  els.toggleVault.addEventListener('click', () => {
    if (els.vaultModal.hidden) void openVaultModal();
    else closeVaultModal();
  });
  els.toggleSettings.addEventListener('click', () => openPanel(els.settingsPanel));
  els.vaultClose.addEventListener('click', () => closeVaultModal());
  els.vaultModal.addEventListener('click', (event) => {
    if (event.target === els.vaultModal) closeVaultModal();
  });
  els.vaultUnlockForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const create = !state.vault.status?.exists;
    try {
      els.vaultError.textContent = '';
      await submitVaultUnlock(els.vaultPassword.value, els.vaultPasswordConfirm.value, create);
      await refreshVaultModal();
      els.vaultInput.focus();
    } catch (error) {
      els.vaultError.textContent = String(error.message ?? error);
    }
  });
  els.vaultChatForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void sendVaultMessage();
  });
  els.vaultInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendVaultMessage();
    }
  });
  els.vaultClear.addEventListener('click', async () => {
    try {
      const { messages } = await vaultApi('/api/vault/chat/reset', { method: 'POST' });
      state.vault.messages = Array.isArray(messages) ? messages : [];
      renderVaultMessages();
    } catch (error) {
      if (error.status === 423) await refreshVaultModal();
      else els.vaultChatError.textContent = String(error.message ?? error);
    }
  });
  els.vaultLockBtn.addEventListener('click', () => void lockVault());
  setInterval(async () => {
    if (els.vaultModal.hidden && els.settingsPanel.hidden) return;
    if (!state.vault.status?.unlocked) return;
    try {
      const status = await refreshVaultStatus();
      if (!status.unlocked) {
        state.vault.messages = [];
        if (!els.vaultModal.hidden) renderVaultLockView(status);
        renderVaultSettings();
      }
    } catch {
      // Core unreachable; try again on the next tick.
    }
  }, 20000);
  els.personalitySave.addEventListener('click', savePersonality);
  els.personalityReset.addEventListener('click', resetPersonality);
  els.settingsSave.addEventListener('click', saveSettings);
  for (const button of document.querySelectorAll('.close-panel')) {
    button.addEventListener('click', () =>
      openPanel(document.getElementById(button.dataset.close)),
    );
  }
  els.memoryForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = els.memoryText.value.trim();
    if (!text) return;
    await api('/api/memory', { method: 'POST', body: JSON.stringify({ text }) });
    els.memoryText.value = '';
    refreshMemory();
  });
  let memorySearchTimer;
  els.memorySearch.addEventListener('input', () => {
    clearTimeout(memorySearchTimer);
    memorySearchTimer = setTimeout(refreshMemory, 200);
  });
  els.memoryImport.addEventListener('click', async () => {
    try {
      const result = await (await api('/api/memory/import', { method: 'POST' })).json();
      memoryStatus(
        result.imported ? `Imported ${result.imported} fact(s).` : 'Nothing new to import.',
      );
      await refreshMemory();
      if (!els.memoryLog.hidden) await loadMemoryLog();
    } catch (error) {
      memoryStatus(String(error.message ?? error));
    }
  });
  els.memoryCurate.addEventListener('click', curateMemory);
  els.memoryHistory.addEventListener('click', async () => {
    els.memoryLog.hidden = !els.memoryLog.hidden;
    els.memoryHistory.classList.toggle('active', !els.memoryLog.hidden);
    if (!els.memoryLog.hidden) await loadMemoryLog();
  });
  const unlockAudio = () => {
    try {
      getAudioContext();
    } catch {
      // Audio unavailable.
    }
  };
  let lastActivityPing = 0;
  const pingActivity = () => {
    const now = Date.now();
    if (now - lastActivityPing < 5000) return;
    lastActivityPing = now;
    fetch(`${API_BASE}/api/activity`, { method: 'POST', headers: authHeaders() }).catch(() => {});
  };
  window.addEventListener('pointerdown', () => {
    unlockAudio();
    pingActivity();
  });
  window.addEventListener('keydown', pingActivity);
  window.addEventListener('keydown', (event) => {
    unlockAudio();
    if (event.key === 'Escape') {
      if (!els.vaultModal.hidden) closeVaultModal();
      for (const panel of [els.memoryPanel, els.settingsPanel]) panel.hidden = true;
      els.toggleMemory.classList.remove('active');
      els.toggleSettings.classList.remove('active');
      maybeLockOnPanelsClosed();
    }
  });
  els.input.focus();
}

init().catch((error) => {
  document.body.innerHTML = `<pre style="padding:20px;color:#ff9aa8">Failed to start: ${error.message}</pre>`;
});
