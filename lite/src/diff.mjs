// SPDX-License-Identifier: GPL-3.0-only
/** Lightweight line-based unified diff for edit/write tool output (no dependencies). */

function splitLines(text) {
  const value = String(text ?? '').replace(/\r\n/g, '\n');
  if (!value) return [];
  return value.endsWith('\n') ? value.slice(0, -1).split('\n') : value.split('\n');
}

/**
 * Returns { diff, additions, deletions, truncated } between two strings.
 * Falls back to a whole-block replacement for very large changes.
 */
export function createUnifiedDiff(
  before,
  after,
  { path = 'file', context = 2, maxChars = 6000 } = {},
) {
  const a = splitLines(before);
  const b = splitLines(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  )
    suffix += 1;
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  let ops;
  if (midA.length * midB.length > 1_500_000) {
    ops = [
      ...midA.map((line) => ({ type: 'delete', line })),
      ...midB.map((line) => ({ type: 'add', line })),
    ];
  } else {
    const n = midA.length;
    const m = midB.length;
    const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] =
          midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'equal', line: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'delete', line: midA[i] });
        i += 1;
      } else {
        ops.push({ type: 'add', line: midB[j] });
        j += 1;
      }
    }
    while (i < n) ops.push({ type: 'delete', line: midA[i++] });
    while (j < m) ops.push({ type: 'add', line: midB[j++] });
  }

  const fullOps = [
    ...a.slice(0, prefix).map((line) => ({ type: 'equal', line })),
    ...ops,
    ...a.slice(a.length - suffix).map((line) => ({ type: 'equal', line })),
  ];
  const changed = [];
  fullOps.forEach((op, index) => {
    if (op.type !== 'equal') changed.push(index);
  });
  const additions = fullOps.filter((op) => op.type === 'add').length;
  const deletions = fullOps.filter((op) => op.type === 'delete').length;
  if (!changed.length) return { diff: '', additions: 0, deletions: 0, truncated: false };

  const oldAt = new Array(fullOps.length + 1);
  const newAt = new Array(fullOps.length + 1);
  let oldLine = 1;
  let newLine = 1;
  for (let index = 0; index < fullOps.length; index += 1) {
    oldAt[index] = oldLine;
    newAt[index] = newLine;
    const op = fullOps[index];
    if (op.type !== 'add') oldLine += 1;
    if (op.type !== 'delete') newLine += 1;
  }
  oldAt[fullOps.length] = oldLine;
  newAt[fullOps.length] = newLine;

  const groups = [];
  let groupStart = changed[0];
  let previous = changed[0];
  for (const index of changed.slice(1)) {
    if (index - previous <= context * 2 + 1) previous = index;
    else {
      groups.push([groupStart, previous]);
      groupStart = index;
      previous = index;
    }
  }
  groups.push([groupStart, previous]);

  let diff = `--- a/${path}\n+++ b/${path}\n`;
  for (const [startChange, endChange] of groups) {
    const start = Math.max(0, startChange - context);
    const end = Math.min(fullOps.length - 1, endChange + context);
    const slice = fullOps.slice(start, end + 1);
    const oldCount = slice.filter((op) => op.type !== 'add').length;
    const newCount = slice.filter((op) => op.type !== 'delete').length;
    diff += `@@ -${oldAt[start]},${oldCount} +${newAt[start]},${newCount} @@\n`;
    for (const op of slice) {
      diff += `${op.type === 'add' ? '+' : op.type === 'delete' ? '-' : ' '}${op.line}\n`;
    }
  }
  let truncated = false;
  if (diff.length > maxChars) {
    diff = `${diff.slice(0, maxChars - 1)}…`;
    truncated = true;
  }
  return { diff, additions, deletions, truncated };
}
