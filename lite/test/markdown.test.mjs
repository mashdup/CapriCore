// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, escapeHtml } from '../web/markdown.js';

test('escapes raw HTML to prevent injection', () => {
  const html = renderMarkdown('<script>alert(1)</script><img src=x onerror=alert(1)>');
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.match(html, /&lt;script&gt;/);
});

test('renders emphasis, inline code and links', () => {
  const html = renderMarkdown(
    '**bold** and *italic* and `code` and [link](https://example.com/page)',
  );
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(
    html,
    /<a href="https:\/\/example\.com\/page" target="_blank" rel="noopener noreferrer">link<\/a>/,
  );
});

test('rejects javascript: links and auto-links bare URLs', () => {
  const bad = renderMarkdown('[click](javascript:alert(1))');
  assert.ok(!/href="javascript/i.test(bad));

  const auto = renderMarkdown('Visit https://example.com/docs. Thanks');
  assert.match(
    auto,
    /<a href="https:\/\/example\.com\/docs"[^>]*>https:\/\/example\.com\/docs<\/a>\./,
  );
});

test('renders fenced code blocks with escaping', () => {
  const html = renderMarkdown('```js\nconst a = 1 < 2 && 3 > 2;\n```');
  assert.match(
    html,
    /<pre><code class="language-js">const a = 1 &lt; 2 &amp;&amp; 3 &gt; 2;<\/code><\/pre>/,
  );
});

test('renders lists, headings, blockquotes and rules', () => {
  const html = renderMarkdown('# Title\n\n- one\n- two\n\n1. first\n2. second\n\n> quoted\n\n---');
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(html, /<blockquote><p>quoted<\/p><\/blockquote>/);
  assert.match(html, /<hr>/);
});

test('does not italicize snake_case identifiers', () => {
  const html = renderMarkdown('Use file_read and file_write here');
  assert.ok(!html.includes('<em>'));
  assert.match(html, /file_read and file_write/);
});

test('escapeHtml handles quotes and ampersands', () => {
  assert.equal(
    escapeHtml(`<a href="x">&'</a>`),
    '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;',
  );
});

test('renders GFM tables with alignment, inline formatting and escaping', () => {
  const html = renderMarkdown(
    [
      '| Name | Score | Notes |',
      '| :--- | :---: | ---: |',
      '| **Capri** | 10 | `a|b` and [link](https://example.com) |',
      '| <script>x</script> | 7 | plain |',
    ].join('\n'),
  );
  assert.match(html, /<div class="table-wrap"><table>/);
  assert.match(html, /<thead><tr>/);
  assert.match(html, /<th style="text-align:left">Name<\/th>/);
  assert.match(html, /<th style="text-align:center">Score<\/th>/);
  assert.match(html, /<th style="text-align:right">Notes<\/th>/);
  assert.match(html, /<strong>Capri<\/strong>/);
  assert.match(html, /<code>a\|b<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com"[^>]*>link<\/a>/);
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.match(html, /<tbody><tr>.*<\/tr><tr>.*<\/tr><\/tbody>/);
});

test('table rows pad/truncate to the header and stop at non-pipe lines', () => {
  const html = renderMarkdown(
    ['Name | Value', '--- | ---', 'one | 1 | extra', 'two', '', 'after'].join('\n'),
  );
  assert.match(html, /<tr><td>one<\/td><td>1<\/td><\/tr>/);
  assert.ok(!html.includes('extra'));
  assert.match(html, /<p>after<\/p>/);
  // A separator without a pipe (or with a mismatched column count) is not a table.
  const notTable = renderMarkdown('a | b\n---\nplain');
  assert.ok(!notTable.includes('<table>'));
  const mismatch = renderMarkdown('a | b\n--- | --- | ---\n1 | 2');
  assert.ok(!mismatch.includes('<table>'));
});
