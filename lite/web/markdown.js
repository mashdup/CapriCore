// SPDX-License-Identifier: GPL-3.0-only
// Small, dependency-free, XSS-safe markdown renderer for chat messages.

const TOKEN_START = '\u0001';
const TOKEN_END = '\u0002';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

function formatEmphasis(text) {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, '<em>$1</em>')
    .replace(/(?<![\w_])_([^_\n]+)_(?![\w_])/g, '<em>$1</em>');
}

function renderInline(raw) {
  const tokens = [];
  const stash = (html) => {
    const index = tokens.push(html) - 1;
    return `${TOKEN_START}${index}${TOKEN_END}`;
  };

  let text = String(raw ?? '');
  // Inline code first, before escaping/emphasis so its content stays literal.
  text = text.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${escapeHtml(code)}</code>`));
  text = escapeHtml(text);

  // [label](url) — only http(s) and mailto links are allowed.
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (_, label, url) =>
    stash(
      `<a href="${url}" target="_blank" rel="noopener noreferrer">${formatEmphasis(label)}</a>`,
    ),
  );

  // Bare URLs become clickable too.
  text = text.replace(/https?:\/\/[^\s<>"']+/g, (match) => {
    let url = match;
    let trailing = '';
    while (/[.,;:!?)\]]$/.test(url)) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }
    if (!url) return match;
    return `${stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)}${trailing}`;
  });

  text = formatEmphasis(text);
  return text.replace(/\u0001(\d+)\u0002/g, (_, index) => tokens[Number(index)] ?? '');
}

/** Splits a markdown table row into cells, respecting code spans and escaped pipes. */
function splitTableRow(line) {
  let text = String(line ?? '').trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  const cells = [];
  let current = '';
  let inCode = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\' && text[index + 1] === '|') {
      current += '|';
      index += 1;
      continue;
    }
    if (char === '`') {
      inCode = !inCode;
      current += char;
      continue;
    }
    if (char === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

/** Returns per-column alignment for a table separator row, or null if invalid. */
function tableAlignment(line) {
  if (!line || !line.includes('-')) return null;
  const cells = splitTableRow(line);
  if (!cells.length) return null;
  const alignments = [];
  for (const cell of cells) {
    const match = /^(:)?(-+)(:)?$/.exec(cell.trim());
    if (!match) return null;
    alignments.push(
      match[1] && match[3] ? 'center' : match[1] ? 'left' : match[3] ? 'right' : null,
    );
  }
  return alignments;
}

/**
 * Renders markdown to sanitized HTML.
 * All raw HTML is escaped; only a safe subset of markdown is converted.
 */
export function renderMarkdown(source) {
  const lines = String(source ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const out = [];
  let paragraph = [];
  let index = 0;

  const flushParagraph = () => {
    if (!paragraph.length) return;
    out.push(`<p>${renderInline(paragraph.join('\n')).replace(/\n/g, '<br>')}</p>`);
    paragraph = [];
  };

  while (index < lines.length) {
    const line = lines[index];

    // Fenced code block.
    const fence = /^\s*```(\w+)?\s*$/.exec(line);
    if (fence) {
      flushParagraph();
      const language = fence[1] ? escapeHtml(fence[1]) : '';
      const code = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1; // closing fence (or end of text while streaming)
      out.push(
        `<pre><code${language ? ` class="language-${language}"` : ''}>${escapeHtml(code.join('\n'))}</code></pre>`,
      );
      continue;
    }

    if (/^\s*$/.test(line)) {
      flushParagraph();
      index += 1;
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      flushParagraph();
      out.push('<hr>');
      index += 1;
      continue;
    }

    // GFM-style table: header row + separator row with optional alignment colons.
    if (line.includes('|') && index + 1 < lines.length && lines[index + 1].includes('|')) {
      const alignments = tableAlignment(lines[index + 1]);
      const headers = splitTableRow(line);
      if (alignments && headers.length > 1 && alignments.length === headers.length) {
        flushParagraph();
        const rows = [];
        index += 2;
        while (
          index < lines.length &&
          lines[index].trim() &&
          lines[index].includes('|') &&
          !/^\s*```/.test(lines[index]) &&
          !/^\s*#{1,6}\s/.test(lines[index])
        ) {
          rows.push(splitTableRow(lines[index]));
          index += 1;
        }
        const cell = (tag, text, col) => {
          const align = alignments[col];
          const style = align ? ` style="text-align:${align}"` : '';
          return `<${tag}${style}>${renderInline(text)}</${tag}>`;
        };
        const head = `<thead><tr>${headers.map((text, col) => cell('th', text, col)).join('')}</tr></thead>`;
        const body = rows.length
          ? `<tbody>${rows
              .map(
                (row) =>
                  `<tr>${headers.map((_, col) => cell('td', row[col] ?? '', col)).join('')}</tr>`,
              )
              .join('')}</tbody>`
          : '';
        out.push(`<div class="table-wrap"><table>${head}${body}</table></div>`);
        continue;
      }
    }

    const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2].trim())}</h${level}>`);
      index += 1;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      flushParagraph();
      const quote = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s*>\s?/, ''));
        index += 1;
      }
      out.push(`<blockquote>${renderMarkdown(quote.join('\n'))}</blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      flushParagraph();
      const items = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*[-*+]\s+/, ''));
        index += 1;
      }
      out.push(`<ul>${items.map((item) => `<li>${renderInline(item)}</li>`).join('')}</ul>`);
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      flushParagraph();
      const items = [];
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*\d+[.)]\s+/, ''));
        index += 1;
      }
      out.push(`<ol>${items.map((item) => `<li>${renderInline(item)}</li>`).join('')}</ol>`);
      continue;
    }

    paragraph.push(line);
    index += 1;
  }

  flushParagraph();
  return out.join('');
}
