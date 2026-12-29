// SPDX-License-Identifier: GPL-3.0-only
// Desktop-character window: draggable, transparent, reacts to the conversation.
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
const chatButton = document.getElementById('chat-btn');
const thinkingEl = document.getElementById('pet-thinking');
const menu = document.getElementById('pet-menu');
const pinMark = document.getElementById('pin-mark');

function invoke(command) {
  try {
    return window.__TAURI__?.core?.invoke?.(command) ?? Promise.resolve();
  } catch {
    return Promise.resolve();
  }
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

let localMoodTimer;
let idleTimer;
let poseTimer;
let sleepTimer;

function bump() {
  wrap.classList.remove('reacting');
  void wrap.offsetWidth;
  wrap.classList.add('reacting');
}

function remoteActive() {
  return Boolean(remote.mood || remote.speaking || remote.thinking);
}

function render() {
  wrap.classList.toggle('speaking', remote.speaking);
  wrap.classList.toggle('thinking', remote.thinking);
  thinkingEl.hidden = !remote.thinking;

  let file;
  let mood;
  if (remote.mood) {
    file = MOOD_SPRITE[remote.mood] || NEUTRAL_SPRITE;
    mood = remote.mood;
  } else if (localMood) {
    file = MOOD_SPRITE[localMood] || NEUTRAL_SPRITE;
    mood = localMood;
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
  }
  wrap.dataset.mood = mood;
}

function clearIdle() {
  clearTimeout(idleTimer);
  clearTimeout(poseTimer);
  clearTimeout(sleepTimer);
}

function maybeIdlePose() {
  if (remoteActive() || localMood || pose || sleeping) {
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
  if (remoteActive() || localMood) {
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

function tap() {
  if (remoteActive()) return;
  wake();
  localMood = TAP_MOODS[Math.floor(Math.random() * TAP_MOODS.length)];
  bump();
  render();
  triggerGlitch({ strength: 0.6 });
  spawnPetBolt();
  clearTimeout(localMoodTimer);
  localMoodTimer = setTimeout(() => {
    localMood = null;
    render();
  }, 4000);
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
    const key = `${state.mood || ''}:${state.speaking ? 1 : 0}:${state.thinking ? 1 : 0}`;
    if (key === lastRemoteKey) return;
    lastRemoteKey = key;
    const wasActive = remoteActive();
    const previousMood = remote.mood;
    const previousSpeaking = remote.speaking;
    remote.mood = state.mood || null;
    remote.speaking = Boolean(state.speaking);
    remote.thinking = Boolean(state.thinking);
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

// Drag starts only after a small movement, so a plain click still reacts.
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
    invoke('start_drag');
  }
});

window.addEventListener('pointerup', () => {
  if (pointerDown && !moved) tap();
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

preload();
applyEffectsClass();
scheduleGlitches();
scheduleIdle();
fetchToken().then(pollState);
setInterval(pollState, 600);
