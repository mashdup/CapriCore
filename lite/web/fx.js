// SPDX-License-Identifier: GPL-3.0-only
// Visual effects: periodic glitch bursts, CRT overlay and SVG lightning bolts.

export function effectsPreference() {
  try {
    return localStorage.getItem('capri.fx') !== 'off';
  } catch {
    return true;
  }
}

export function effectsEnabled() {
  if (!effectsPreference()) return false;
  try {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
  } catch {
    // Ignore.
  }
  return true;
}

export function applyEffectsClass() {
  document.documentElement.classList.toggle('fx-off', !effectsEnabled());
}

export function setEffectsEnabled(enabled) {
  try {
    localStorage.setItem('capri.fx', enabled ? 'on' : 'off');
  } catch {
    // Ignore storage failures.
  }
  applyEffectsClass();
}

export function ensureFxLayer() {
  let layer = document.getElementById('fx-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'fx-layer';
    layer.className = 'fx-layer';
    layer.setAttribute('aria-hidden', 'true');
    document.body.append(layer);
  }
  return layer;
}

function spawnGlitchBars(strength = 1) {
  const layer = ensureFxLayer();
  const count = 3 + Math.floor(Math.random() * 3 * strength);
  for (let i = 0; i < count; i += 1) {
    const bar = document.createElement('div');
    bar.className = 'fx-glitch-bar';
    bar.style.top = `${Math.random() * 100}%`;
    bar.style.height = `${1 + Math.random() * 4}px`;
    bar.style.width = `${30 + Math.random() * 70}%`;
    bar.style.left = `${-20 + Math.random() * 30}%`;
    bar.style.background =
      Math.random() < 0.5 ? 'rgba(142, 245, 237, 0.35)' : 'rgba(255, 84, 154, 0.35)';
    bar.style.animationDuration = `${180 + Math.random() * 220}ms`;
    layer.append(bar);
    setTimeout(() => bar.remove(), 500);
  }
}

let glitchClassTimer;
export function triggerGlitch({ strength = 1 } = {}) {
  if (!effectsEnabled()) return;
  const root = document.documentElement;
  root.classList.remove('glitching');
  void root.offsetWidth;
  root.classList.add('glitching');
  spawnGlitchBars(strength);
  clearTimeout(glitchClassTimer);
  glitchClassTimer = setTimeout(() => root.classList.remove('glitching'), 440);
}

let glitchTimer;
export function scheduleGlitches() {
  clearTimeout(glitchTimer);
  const run = () => {
    if (effectsEnabled() && !document.hidden) triggerGlitch();
    glitchTimer = setTimeout(run, 22000 + Math.random() * 18000);
  };
  glitchTimer = setTimeout(run, 14000 + Math.random() * 12000);
}

function boltPoints(x1, y1, x2, y2, displacement = 16, depth = 4) {
  let points = [
    [x1, y1],
    [x2, y2],
  ];
  let spread = displacement;
  for (let level = 0; level < depth; level += 1) {
    const next = [];
    for (let i = 0; i < points.length - 1; i += 1) {
      const [ax, ay] = points[i];
      const [bx, by] = points[i + 1];
      const mx = (ax + bx) / 2;
      const my = (ay + by) / 2;
      const dx = bx - ax;
      const dy = by - ay;
      const length = Math.hypot(dx, dy) || 1;
      const offset = (Math.random() - 0.5) * 2 * spread;
      next.push([ax, ay], [mx + (-dy / length) * offset, my + (dx / length) * offset]);
    }
    next.push(points[points.length - 1]);
    points = next;
    spread *= 0.55;
  }
  return points;
}

export function spawnLightning({
  x1,
  y1,
  x2,
  y2,
  color = '#8ef5ed',
  width = 1.5,
  duration = 400,
  branches = 1,
  layer,
} = {}) {
  if (!effectsEnabled()) return;
  const host = layer ?? ensureFxLayer();
  const ns = 'http://www.w3.org/2000/svg';
  const viewWidth = window.innerWidth;
  const viewHeight = window.innerHeight;
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'fx-bolt');
  svg.setAttribute('viewBox', `0 0 ${viewWidth} ${viewHeight}`);
  svg.setAttribute('aria-hidden', 'true');

  const makePath = (points, stroke, strokeWidth, opacity, blur) => {
    const d = `M${points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}`;
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', stroke);
    path.setAttribute('stroke-width', String(strokeWidth));
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('stroke-linecap', 'round');
    if (opacity !== undefined) path.setAttribute('opacity', String(opacity));
    if (blur) path.style.filter = `blur(${blur}px)`;
    return path;
  };

  const points = boltPoints(x1, y1, x2, y2);
  svg.append(
    makePath(points, color, width * 3.2, 0.3, 3),
    makePath(points, color, width * 1.7, 0.6, 0),
    makePath(points, '#ffffff', width, 0.95, 0),
  );

  for (let index = 0; index < branches; index += 1) {
    const at = 1 + Math.floor(Math.random() * Math.max(1, points.length - 2));
    const [bx, by] = points[at];
    const angle = Math.random() * Math.PI * 2;
    const length = 16 + Math.random() * 32;
    const branch = boltPoints(
      bx,
      by,
      bx + Math.cos(angle) * length,
      by + Math.sin(angle) * length,
      9,
      3,
    );
    svg.append(makePath(branch, color, width * 0.8, 0.65, 0));
  }

  svg.style.animationDuration = `${duration}ms`;
  host.append(svg);
  setTimeout(() => svg.remove(), duration + 80);
}
