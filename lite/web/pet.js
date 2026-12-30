// SPDX-License-Identifier: GPL-3.0-only
// Desktop-character window: draggable, transparent, reacts to taps, commands, chats and initiative.
import { applyEffectsClass, scheduleGlitches, spawnLightning, triggerGlitch } from './fx.js';

const API_BASE = window.__CAPRI_API ?? '';

const NEUTRAL_SPRITE = 'character/capri.webp';
const MOOD_SPRITE = {
  happy: 'character/capri-happy.webp',
  laughing: 'character/capri-laughing.webp',
  excited: 'character/capri-excited.webp',
  playful: 'character/capri-wink.webp',
  wink: 'character/capri-wink.webp',
  curious: 'character/capri-skeptical.webp',
  skeptical: 'character/capri-skeptical.webp',
  sad: 'character/capri-sad.webp',
  surprised: 'character/capri-surprised.webp',
  sleepy: 'character/capri-sleepy.webp',
  shy: 'character/capri-shy.webp',
};
const POSE_SPRITE = {
  dance: 'character/pose-dance.webp',
  pullup: 'character/pose-pullup.webp',
  sleep: 'character/pose-sleep.webp',
};
const TAP_MOODS = ['happy', 'playful', 'curious', 'surprised', 'laughing', 'shy'];

const wrap = document.getElementById('pet-wrap');
const sprite = document.getElementById('pet');
const glowSprite = document.getElementById('pet-glow-sprite');
const chatButton = document.getElementById('chat-btn');
const thinkingEl = document.getElementById('pet-thinking');
const speechEl = document.getElementById('pet-speech');
const menu = document.getElementById('pet-menu');
const pinMark = document.getElementById('pin-mark');

function invoke(command, args) {
  try {
    return window.__TAURI__?.core?.invoke?.(command, args) ?? Promise.resolve();
  } catch {
    return Promise.resolve();
  }
}

// ---- sprite-matched glow palette ----
const glowPaletteCache = new Map();

function rgbToHue(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (!delta) return 0;
  let hue;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  return (hue * 60 + 360) % 360;
}

function computeGlowPalette(image, key) {
  if (glowPaletteCache.has(key)) return glowPaletteCache.get(key);
  try {
    const size = 72;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0, size, size);
    const pixels = context.getImageData(0, 0, size, size).data;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let total = 0;
    const hueBuckets = new Map();
    for (let index = 0; index < pixels.length; index += 4) {
      const alpha = pixels[index + 3];
      if (alpha < 96) continue;
      const r = pixels[index];
      const g = pixels[index + 1];
      const b = pixels[index + 2];
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const saturation = max ? (max - min) / max : 0;
      const value = max / 255;
      const weight = (0.25 + saturation * 1.8) * (0.35 + value) * (alpha / 255);
      rSum += r * weight;
      gSum += g * weight;
      bSum += b * weight;
      total += weight;
      if (saturation < 0.3 || value < 0.22) continue;
      const bucket = Math.floor(rgbToHue(r, g, b) / 30) * 30;
      const entry = hueBuckets.get(bucket) ?? { r: 0, g: 0, b: 0, weight: 0 };
      entry.r += r * weight;
      entry.g += g * weight;
      entry.b += b * weight;
      entry.weight += weight;
      hueBuckets.set(bucket, entry);
    }
    const average = total
      ? [Math.round(rSum / total), Math.round(gSum / total), Math.round(bSum / total)]
      : [249, 5, 53];
    const ranked = [...hueBuckets.entries()].sort((a, b) => b[1].weight - a[1].weight);
    const toRgb = (entry) => [
      Math.round(entry.r / entry.weight),
      Math.round(entry.g / entry.weight),
      Math.round(entry.b / entry.weight),
    ];
    const primary = ranked[0] ? toRgb(ranked[0][1]) : average;
    let secondary = null;
    if (ranked[0]) {
      for (const [bucket, entry] of ranked.slice(1)) {
        const diff = Math.abs(bucket - ranked[0][0]);
        if (Math.min(diff, 360 - diff) >= 60) {
          secondary = toRgb(entry);
          break;
        }
      }
    }
    if (!secondary) secondary = [77, 171, 150];
    const palette = { primary, secondary };
    glowPaletteCache.set(key, palette);
    return palette;
  } catch {
    return null;
  }
}

function applyGlowPalette(file) {
  if (!sprite.complete || !sprite.naturalWidth) return;
  const palette = computeGlowPalette(sprite, file);
  if (!palette) return;
  wrap.style.setProperty('--glow-primary', palette.primary.join(' '));
  wrap.style.setProperty('--glow-secondary', palette.secondary.join(' '));
}

function syncGlowSprite(file) {
  if (glowSprite) glowSprite.src = file;
  applyGlowPalette(file);
}

function preload() {
  for (const file of new Set([
    NEUTRAL_SPRITE,
    ...Object.values(MOOD_SPRITE),
    ...Object.values(POSE_SPRITE),
  ])) {
    const image = new Image();
    image.src = file;
  }
}

// ---- visual state ----
let current = NEUTRAL_SPRITE;
const remote = { mood: null, speaking: false, thinking: false };
let localMood = null;
let pose = null;
let sleeping = false;
let avatarBroken = false;
let avatarCommandId = 0;
let initiativeSeq = 0;
let lastInitiativeShownAt = 0;
let roamConfig = { enabled: false, intervalSeconds: 120 };
let nextRoamAt = 0;

let localMoodTimer;
let idleTimer;
let poseTimer;
let sleepTimer;
let speechTimer;

function bump() {
  wrap.classList.remove('reacting');
  void wrap.offsetWidth;
  wrap.classList.add('reacting');
}

function remoteActive() {
  return Boolean(remote.mood || remote.speaking || remote.thinking);
}

function showSpeech(text, ms = 6000) {
  if (!text) return;
  speechEl.textContent = String(text).slice(0, 240);
  speechEl.hidden = false;
  clearTimeout(speechTimer);
  speechTimer = setTimeout(() => {
    speechEl.hidden = true;
  }, ms);
}

function spawnSpark(clientX, clientY, tone) {
  const rect = wrap.getBoundingClientRect();
  const spark = document.createElement('span');
  spark.className = 'pet-spark';
  if (['affectionate', 'boundary', 'curious', 'neutral'].includes(tone)) {
    spark.dataset.tone = tone;
  }
  spark.style.left = `${clientX - rect.left}px`;
  spark.style.top = `${clientY - rect.top}px`;
  spark.addEventListener('animationend', () => spark.remove(), { once: true });
  wrap.append(spark);
}

function render() {
  wrap.classList.toggle('speaking', remote.speaking);
  wrap.classList.toggle('thinking', remote.thinking);
  thinkingEl.hidden = !remote.thinking;

  let file;
  let mood;
  if (localMood) {
    file = MOOD_SPRITE[localMood] || NEUTRAL_SPRITE;
    mood = localMood;
  } else if (remote.mood) {
    file = MOOD_SPRITE[remote.mood] || NEUTRAL_SPRITE;
    mood = remote.mood;
  } else if (avatarBroken) {
    file = MOOD_SPRITE.sad;
    mood = 'sad';
  } else if (pose) {
    file = pose.file;
    mood = pose.mood;
  } else if (sleeping) {
    file = POSE_SPRITE.sleep;
    mood = 'sleepy';
  } else {
    file = NEUTRAL_SPRITE;
    mood = 'calm';
  }
  if (file !== current) {
    current = file;
    sprite.src = file;
    syncGlowSprite(file);
  }
  wrap.dataset.mood = mood;
}

function clearIdle() {
  clearTimeout(idleTimer);
  clearTimeout(poseTimer);
  clearTimeout(sleepTimer);
}

function maybeIdlePose() {
  if (remoteActive() || localMood || pose || sleeping || avatarBroken) {
    idleTimer = setTimeout(maybeIdlePose, 8000);
    return;
  }
  const file = Math.random() < 0.6 ? POSE_SPRITE.dance : POSE_SPRITE.pullup;
  pose = { file, mood: file === POSE_SPRITE.dance ? 'playful' : 'curious' };
  bump();
  render();
  poseTimer = setTimeout(() => {
    if (pose && !remoteActive()) {
      pose = null;
      render();
    }
  }, 7000);
  idleTimer = setTimeout(maybeIdlePose, 32000);
}

function maybeSleep() {
  if (remoteActive() || localMood || avatarBroken) {
    sleepTimer = setTimeout(maybeSleep, 8000);
    return;
  }
  clearTimeout(poseTimer);
  pose = null;
  sleeping = true;
  render();
}

function scheduleIdle() {
  clearIdle();
  idleTimer = setTimeout(maybeIdlePose, 20000);
  sleepTimer = setTimeout(maybeSleep, 60000);
}

function wake() {
  clearIdle();
  localMood = null;
  pose = null;
  sleeping = false;
  clearTimeout(localMoodTimer);
  render();
  scheduleIdle();
}

function spawnPetBolt(color) {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const side = Math.floor(Math.random() * 4);
  let x1;
  let y1;
  let x2;
  let y2;
  if (side === 0) {
    x1 = width * (0.04 + Math.random() * 0.14);
    y1 = height * (0.12 + Math.random() * 0.7);
    x2 = width * (0.82 + Math.random() * 0.14);
    y2 = y1 + (Math.random() - 0.5) * height * 0.25;
  } else if (side === 1) {
    x1 = width * (0.82 + Math.random() * 0.14);
    y1 = height * (0.12 + Math.random() * 0.7);
    x2 = width * (0.04 + Math.random() * 0.14);
    y2 = y1 + (Math.random() - 0.5) * height * 0.25;
  } else if (side === 2) {
    x1 = width * (0.25 + Math.random() * 0.5);
    y1 = height * 0.05;
    x2 = x1 + (Math.random() - 0.5) * width * 0.3;
    y2 = height * (0.55 + Math.random() * 0.3);
  } else {
    x1 = width * (0.25 + Math.random() * 0.5);
    y1 = height * 0.94;
    x2 = x1 + (Math.random() - 0.5) * width * 0.3;
    y2 = height * (0.35 + Math.random() * 0.35);
  }
  spawnLightning({
    x1,
    y1,
    x2,
    y2,
    color: color ?? (Math.random() < 0.5 ? '#8ef5ed' : '#ff549a'),
    width: 1.2,
    duration: 340,
    branches: 1,
  });
}

let auraTimer = null;
function startAura() {
  if (auraTimer) return;
  auraTimer = setInterval(() => {
    if (!remote.speaking) {
      stopAura();
      return;
    }
    spawnPetBolt();
  }, 340);
}
function stopAura() {
  clearInterval(auraTimer);
  auraTimer = null;
}

// Maps a click within the sprite image to a body part (rough full-body landmarks).
function bodyPartAt(u, v) {
  if (v < 0.36 && u >= 0.24 && u <= 0.78) return 'head';
  if (v >= 0.36 && v < 0.5 && u >= 0.4 && u <= 0.62) return 'chest';
  if (v >= 0.5 && v < 0.63 && u >= 0.4 && u <= 0.62) return 'pelvis';
  if (v < 0.63) return 'arm';
  return 'leg';
}

// ---- conversation state sync ----
let token = null;
let lastRemoteKey = '';

async function fetchToken() {
  try {
    const response = await fetch(`${API_BASE}/api/token`);
    if (response.ok) token = (await response.json()).token;
  } catch {
    // Core not ready yet; polling will retry.
  }
}

async function reportTap(part, clientX, clientY) {
  if (remote.speaking || remote.thinking) return;
  wake();
  nextRoamAt = Date.now() + 60000;
  spawnSpark(clientX, clientY);
  bump();
  triggerGlitch({ strength: 0.6 });
  let reaction = null;
  try {
    if (!token) await fetchToken();
    if (token) {
      const response = await fetch(`${API_BASE}/api/avatar/tap`, {
        method: 'POST',
        headers: { 'x-capri-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ part }),
      });
      if (response.ok) reaction = await response.json();
    }
  } catch {
    // Offline or tap rejected; still react locally.
  }
  if (reaction?.line) showSpeech(reaction.line, reaction.broken ? 8000 : 6000);
  if (reaction?.spark !== false) {
    spawnPetBolt(reaction?.tone === 'boundary' ? '#ff7894' : undefined);
  }
  if (reaction?.broken) {
    avatarBroken = true;
    sleeping = false;
    pose = null;
  }
  localMood = reaction?.mood || TAP_MOODS[Math.floor(Math.random() * TAP_MOODS.length)];
  render();
  clearTimeout(localMoodTimer);
  localMoodTimer = setTimeout(() => {
    localMood = null;
    render();
  }, 4500);
}

function runAvatarCommand(command) {
  if (!command || command.action === undefined) return;
  if (command.action === 'pose') {
    const file = POSE_SPRITE[command.pose] || POSE_SPRITE.dance;
    const mood =
      command.pose === 'sleep' ? 'sleepy' : command.pose === 'pullup' ? 'excited' : 'playful';
    clearIdle();
    sleeping = false;
    localMood = null;
    clearTimeout(localMoodTimer);
    pose = { file, mood };
    bump();
    triggerGlitch();
    render();
    clearTimeout(poseTimer);
    poseTimer = setTimeout(() => {
      if (pose && !remoteActive()) {
        pose = null;
        render();
      }
      scheduleIdle();
    }, 7000);
  } else if (command.action === 'move') {
    invoke('pet_move', { direction: command.direction });
    bump();
  }
}

function refreshRoamKey(state) {
  const enabled = Boolean(state.roam?.enabled);
  const interval = Number(state.roam?.intervalSeconds) || 120;
  if (enabled && !roamConfig.enabled) nextRoamAt = Date.now() + interval * 1000 * 0.6;
  if (!enabled) nextRoamAt = 0;
  roamConfig = { enabled, intervalSeconds: interval };
}

function roamTick() {
  if (!roamConfig.enabled) return;
  const now = Date.now();
  const interval = Math.max(30, Number(roamConfig.intervalSeconds) || 120) * 1000;
  if (!nextRoamAt) {
    nextRoamAt = now + interval;
    return;
  }
  if (now < nextRoamAt) return;
  if (remoteActive() || avatarBroken || sleeping || pointerDown || !menu.hidden) {
    nextRoamAt = now + 15000;
    return;
  }
  const directions = ['left', 'right', 'right', 'left', 'up', 'down', 'center'];
  const direction = directions[Math.floor(Math.random() * directions.length)];
  invoke('pet_move', { direction, step: 140 + Math.floor(Math.random() * 200) });
  bump();
  nextRoamAt = now + interval * (0.8 + Math.random() * 0.4);
}

async function pollState() {
  if (!token) {
    await fetchToken();
    if (!token) return;
  }
  try {
    const response = await fetch(`${API_BASE}/api/character/state`, {
      headers: { 'x-capri-token': token },
    });
    if (response.status === 401) {
      token = null;
      return;
    }
    if (!response.ok) return;
    const state = await response.json();
    const broken = Boolean(state.avatar?.broken);
    const command = state.avatarCommand ?? null;
    const commandId = command?.id ?? 0;
    const initiative = state.initiative ?? null;
    const intSeq = initiative?.seq ?? 0;
    const roamKey = `${state.roam?.enabled ? 1 : 0}:${state.roam?.intervalSeconds ?? 120}`;
    const key = `${state.mood || ''}:${state.speaking ? 1 : 0}:${state.thinking ? 1 : 0}:${broken ? 1 : 0}:${commandId}:${intSeq}:${roamKey}`;
    if (key === lastRemoteKey) return;
    lastRemoteKey = key;

    const wasActive = remoteActive();
    const previousMood = remote.mood;
    const previousSpeaking = remote.speaking;
    remote.mood = state.mood || null;
    remote.speaking = Boolean(state.speaking);
    remote.thinking = Boolean(state.thinking);
    avatarBroken = broken;
    refreshRoamKey(state);

    if (command && commandId && commandId !== avatarCommandId) {
      avatarCommandId = commandId;
      runAvatarCommand(command);
    }
    if (initiative && intSeq && intSeq !== initiativeSeq) {
      const first = initiativeSeq === 0;
      initiativeSeq = intSeq;
      if (!first && Date.now() - Number(initiative.createdAt ?? 0) < 20000) {
        lastInitiativeShownAt = Date.now();
        showSpeech(initiative.text, 9000);
        triggerGlitch();
        if (['happy', 'playful', 'excited', 'laughing', 'surprised'].includes(initiative.mood)) {
          spawnPetBolt();
        }
        if (initiative.mood) {
          localMood = initiative.mood;
          clearTimeout(localMoodTimer);
          localMoodTimer = setTimeout(() => {
            localMood = null;
            render();
          }, 8000);
        }
      }
    }
    if (remote.speaking !== previousSpeaking) {
      if (remote.speaking) startAura();
      else stopAura();
      triggerGlitch();
    }
    if (remote.mood && remote.mood !== previousMood) {
      triggerGlitch();
      if (['excited', 'laughing', 'surprised', 'playful'].includes(remote.mood)) {
        for (let index = 0; index < 3; index += 1) setTimeout(() => spawnPetBolt(), index * 90);
      }
    }
    if (remoteActive()) {
      clearIdle();
      clearTimeout(localMoodTimer);
      localMood = null;
      pose = null;
      sleeping = false;
      if (remote.mood) bump();
      render();
    } else if (wasActive) {
      render();
      scheduleIdle();
    } else {
      render();
    }
    if (avatarBroken && wasActive && !remoteActive()) clearIdle();
  } catch {
    // Ignore transient errors.
  }
}

function openChat() {
  invoke('open_chat');
}

// ---- context menu ----
function hideMenu() {
  menu.hidden = true;
}

async function showMenu(x, y) {
  menu.hidden = false;
  const width = menu.offsetWidth || 160;
  const height = menu.offsetHeight || 130;
  const left = Math.max(2, Math.min(x, window.innerWidth - width - 2));
  const top = Math.max(2, Math.min(y, window.innerHeight - height - 2));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  try {
    const pinned = await invoke('pin_state');
    pinMark.style.visibility = pinned ? 'visible' : 'hidden';
  } catch {
    // Ignore.
  }
}

menu.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  hideMenu();
  if (action === 'chat') invoke('open_chat');
  else if (action === 'pin') await invoke('toggle_pin');
  else if (action === 'hide') invoke('hide_pet');
  else if (action === 'quit') invoke('quit_app');
});

document.addEventListener('pointerdown', (event) => {
  if (!menu.hidden && !menu.contains(event.target)) hideMenu();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') hideMenu();
});

// Drag starts only after a small movement, so a plain click still counts as a tap.
let pointerDown = false;
let moved = false;
let startX = 0;
let startY = 0;

wrap.addEventListener('pointerdown', (event) => {
  if (event.target.closest('.pet-chat-btn')) return;
  hideMenu();
  pointerDown = true;
  moved = false;
  startX = event.clientX;
  startY = event.clientY;
});

window.addEventListener('pointermove', (event) => {
  if (!pointerDown || moved) return;
  if (Math.hypot(event.clientX - startX, event.clientY - startY) > 5) {
    moved = true;
    pointerDown = false;
    nextRoamAt = Date.now() + 60000;
    invoke('start_drag');
  }
});

window.addEventListener('pointerup', (event) => {
  if (pointerDown && !moved) {
    const rect = sprite.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const u = (event.clientX - rect.left) / rect.width;
      const v = (event.clientY - rect.top) / rect.height;
      const inside = u >= 0 && u <= 1 && v >= 0 && v <= 1;
      const part = inside ? bodyPartAt(u, v) : 'body';
      void reportTap(part, event.clientX, event.clientY);
    }
  }
  pointerDown = false;
});

wrap.addEventListener('dblclick', openChat);
chatButton.addEventListener('click', (event) => {
  event.stopPropagation();
  openChat();
});
wrap.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  showMenu(event.clientX, event.clientY);
});

sprite.addEventListener('load', () => applyGlowPalette(current));
syncGlowSprite(current);
preload();
applyEffectsClass();
scheduleGlitches();
scheduleIdle();
setInterval(roamTick, 5000);
fetchToken().then(pollState);
setInterval(pollState, 600);
