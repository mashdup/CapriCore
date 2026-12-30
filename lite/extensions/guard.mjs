// SPDX-License-Identifier: GPL-3.0-only
// Tool-call guard: blocks obviously destructive shell commands and writes to protected paths.
const DESTRUCTIVE = [
  /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b/i,
  /\b(?:del|erase)\b[^\n]*\/s\b[^\n]*\/q\b/i,
  /\bformat\s+[a-z]:/i,
  /\b(?:shutdown|reboot|poweroff)\b/i,
  /\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force/i,
  /\breg\s+delete\b/i,
  /\bbcdedit\b/i,
  /\bdiskpart\b/i,
  /\bmkfs(?:\.|\s)/i,
  /\bdd\s+if=/i,
  /:\(\)\s*\{\s*:\|:&\s*\};:/,
];

const PROTECTED_PATHS = [
  /(^|[\/])\.env(?:\.|$)/i,
  /(^|[\/])\.git([\/]|$)/i,
  /(^|[\/])id_(?:rsa|ed25519)(?:\.pub)?$/i,
];

const WRITE_TOOLS = new Set(['file_write', 'edit']);

export default function guardExtension(pi) {
  pi.on('tool_call', async ({ name, args }) => {
    if (name === 'shell') {
      const command = String(args?.command ?? '');
      if (DESTRUCTIVE.some((pattern) => pattern.test(command))) {
        return {
          allow: false,
          reason:
            'Blocked by the guard extension: this command looks destructive. Ask the owner to run it themselves.',
        };
      }
    }
    if (WRITE_TOOLS.has(name)) {
      const target = String(args?.path ?? '');
      if (PROTECTED_PATHS.some((pattern) => pattern.test(target))) {
        return {
          allow: false,
          reason: `Blocked by the guard extension: ${target || 'that path'} is a protected file or folder.`,
        };
      }
    }
    return { allow: true };
  });
}
