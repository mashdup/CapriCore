// SPDX-License-Identifier: GPL-3.0-only
/** Filesystem access policy: whitelist, blacklist and approval classification. */
import { existsSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function expandText(value) {
  let text = String(value ?? '').trim();
  if (!text) return '';
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = path.join(os.homedir(), text.slice(1));
  }
  text = text
    .replace(/%([^%]+)%/g, (match, name) => process.env[name] ?? match)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, name) => process.env[name] ?? match);
  return text;
}

export function expandDir(value) {
  const text = expandText(value);
  return text ? path.resolve(text) : '';
}

function realOrResolve(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** Resolves symlinks/junctions for the nearest existing ancestor of a path. */
export function canonicalPath(target) {
  const absolute = path.resolve(target);
  let probe = absolute;
  const tail = [];
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  const base = realOrResolve(probe);
  return tail.length ? path.join(base, ...tail) : base;
}

function comparable(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when candidate is root itself or inside root (boundary-safe). */
export function pathInside(candidate, root) {
  const relative = path.relative(comparable(root), comparable(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function configuredRoots(config, key) {
  const raw = config?.files?.[key];
  return (Array.isArray(raw) ? raw : [])
    .map(expandDir)
    .filter(Boolean)
    .map((dir) => canonicalPath(dir));
}

/** Returns the blocked root containing absolutePath, or null. */
export function isBlockedPath(config, absolutePath) {
  const canonical = canonicalPath(absolutePath);
  return configuredRoots(config, 'blockedDirs').find((root) => pathInside(canonical, root)) ?? null;
}

/**
 * Classifies a requested path for file tools.
 * Rules: explicit blacklist wins; empty whitelist allows all except blocked;
 * non-empty whitelist allows inside and returns needs_approval outside.
 */
export function classifyFileAccess(config, requested, { directory = false } = {}) {
  const requestedText = String(requested ?? '').trim();
  if (!requestedText) throw new Error('Path is required.');
  const allowedRaw = (Array.isArray(config?.files?.allowedDirs) ? config.files.allowedDirs : [])
    .map(expandDir)
    .filter(Boolean);
  const base = allowedRaw[0] ?? config?.dataDir ?? process.cwd();
  const requestedExpanded = expandText(requestedText);
  const target = path.isAbsolute(requestedExpanded)
    ? path.resolve(requestedExpanded)
    : path.resolve(base, requestedExpanded);
  const canonical = canonicalPath(target);

  const blockedRoot = isBlockedPath(config, canonical);
  if (blockedRoot) return { status: 'blocked', target, canonical, blockedBy: blockedRoot };

  const allowed = allowedRaw.map((dir) => canonicalPath(dir));
  if (!allowed.length) return { status: 'allowed', target, canonical, allowAll: true };
  if (allowed.some((root) => pathInside(canonical, root)))
    return { status: 'allowed', target, canonical };

  let folder = path.dirname(canonical);
  if (directory) folder = canonical;
  else {
    try {
      if (statSync(target).isDirectory()) folder = canonical;
    } catch {
      // Path does not exist yet; use its containing folder.
    }
  }
  return { status: 'needs_approval', target, canonical, folder };
}

/**
 * Resolves a path for a tool. Returns the access classification or throws.
 * Outside the whitelist, `approve(request)` must return once | folder | deny.
 */
export async function authorizePath(
  config,
  requested,
  { tool = 'file', mode = 'read', approve, signal, directory = false } = {},
) {
  const access = classifyFileAccess(config, requested, { directory });
  if (access.status === 'allowed') return access;
  if (access.status === 'blocked') {
    const label = path.basename(access.blockedBy) || access.blockedBy;
    throw new Error(`Path is inside a blocked folder (${label}).`);
  }
  signal?.throwIfAborted?.();
  if (typeof approve !== 'function')
    throw new Error('Path is outside the allowed folders and needs owner approval.');
  const decision = await approve({
    tool,
    mode,
    path: access.canonical,
    requested: String(requested),
    folder: access.folder,
  });
  if (decision === 'once' || decision === 'folder' || decision === 'allow') return access;
  throw new Error('Access denied by the owner.');
}

/** Synchronous resolver kept for direct callers/tests (no approval prompts). */
export function resolveScopedPath(config, requested, options = {}) {
  const access = classifyFileAccess(config, requested, options);
  if (access.status === 'blocked') throw new Error('Path is inside a blocked folder.');
  if (access.status === 'needs_approval') throw new Error('Path is outside the allowed folders.');
  return access.target;
}
