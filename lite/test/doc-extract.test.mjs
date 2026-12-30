// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MAX_EXTRACT_CHARS, extractDocument } from '../src/doc-extract.mjs';
import { Store } from '../src/store/db.mjs';
import { AgentCore } from '../src/agent/core.mjs';
import { createApp } from '../src/server/http.mjs';

/** Minimal zip writer (store or deflate entries) good enough for fixtures. */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, eocd]);
}

function buildPdf(objects) {
  const parts = ['%PDF-1.4\n'];
  objects.forEach((body, index) => {
    parts.push(`${index + 1} 0 obj\n`);
    if (typeof body === 'string') parts.push(body);
    else parts.push(body.dict, '\nstream\n', body.stream, '\nendstream');
    parts.push('\nendobj\n');
  });
  return Buffer.concat(
    parts.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part, 'latin1'))),
  );
}

test('extracts plain text, markdown, code and HTML documents', () => {
  const text = extractDocument({
    buffer: Buffer.from('Hello doc\nsecond line'),
    name: 'notes.myext',
    mime: 'application/octet-stream',
  });
  assert.equal(text.format, 'text');
  assert.match(text.text, /Hello doc/);

  const html = extractDocument({
    buffer: Buffer.from(
      '<html><head><style>x{}</style></head><body><h1>Title</h1><p>Hello <b>world</b> &amp; more</p><script>bad()</script></body></html>',
    ),
    name: 'page.html',
    mime: 'text/html',
  });
  assert.equal(html.format, 'html');
  assert.match(html.text, /Title/);
  assert.match(html.text, /Hello world & more/);
  assert.ok(!html.text.includes('bad()'));
});

test('extracts DOCX (with tables) and ZIP-deflated entries', () => {
  const docx = buildZip([
    {
      name: 'docProps/core.xml',
      deflate: true,
      data: '<cp:coreProperties><dc:title>Plan</dc:title><dc:creator>Capri</dc:creator></cp:coreProperties>',
    },
    {
      name: 'word/document.xml',
      deflate: true,
      data: '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space="preserve"> World</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    },
  ]);
  const result = extractDocument({
    buffer: docx,
    name: 'plan.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  assert.equal(result.format, 'docx');
  assert.match(result.text, /Plan — by Capri/);
  assert.match(result.text, /Hello World/);
  assert.match(result.text, /A1/);
  assert.match(result.text, /B1/);
});

test('extracts PPTX, XLSX, OpenDocument, EPUB and RTF', () => {
  const pptx = buildZip([
    {
      name: 'ppt/slides/slide1.xml',
      data: '<p:sld><a:p><a:r><a:t>First slide</a:t></a:r></a:p></p:sld>',
    },
    {
      name: 'ppt/slides/slide2.xml',
      data: '<p:sld><a:p><a:r><a:t>Second slide</a:t></a:r></a:p></p:sld>',
    },
  ]);
  assert.match(
    extractDocument({ buffer: pptx, name: 'deck.pptx' }).text,
    /\[Slide 1\]\nFirst slide[\s\S]*\[Slide 2\]\nSecond slide/,
  );

  const xlsx = buildZip([
    {
      name: 'xl/workbook.xml',
      data: '<workbook><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    },
    {
      name: 'xl/sharedStrings.xml',
      data: '<sst><si><t>Item</t></si><si><t>Cost</t></si><si><r><t>Notes</t></r></si></sst>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>42</v></c><c r="C2" t="s"><v>2</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>inline text</t></is></c></row></sheetData></worksheet>',
    },
  ]);
  const sheet = extractDocument({ buffer: xlsx, name: 'budget.xlsx' }).text;
  assert.match(sheet, /\[Sheet: Budget\]/);
  assert.match(sheet, /Item\tCost/);
  assert.match(sheet, /42\t\tNotes/);
  assert.match(sheet, /inline text/);

  const odt = buildZip([
    {
      name: 'content.xml',
      data: '<office:document-content><office:body><office:text><text:h>Heading</text:h><text:p>Hello ODT</text:p></office:text></office:body></office:document-content>',
    },
  ]);
  assert.match(extractDocument({ buffer: odt, name: 'doc.odt' }).text, /Heading\nHello ODT/);

  const epub = buildZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    {
      name: 'OEBPS/ch1.xhtml',
      data: '<html><body><h1>Chapter One</h1><p>Once upon a time</p></body></html>',
    },
  ]);
  assert.match(
    extractDocument({ buffer: epub, name: 'book.epub' }).text,
    /Chapter One[\s\S]*Once upon a time/,
  );

  const rtf = extractDocument({
    buffer: Buffer.from(
      "{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\f0 Hello \\b bold\\b0\\par Second \\'e9 line\\par}",
      'latin1',
    ),
    name: 'letter.rtf',
  });
  assert.equal(rtf.format, 'rtf');
  assert.match(rtf.text, /Hello bold\nSecond é line/);
});

test('extracts PDF text streams, TJ arrays and ToUnicode CMaps', () => {
  const content = deflateSync(
    Buffer.from(
      'BT /F1 12 Tf 72 720 Td (Hello PDF) Tj 0 -14 Td [(Second) -250 (line)] TJ ET',
      'latin1',
    ),
  );
  const pdf = buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    { dict: '<< /Filter /FlateDecode >>', stream: content },
  ]);
  const result = extractDocument({ buffer: pdf, name: 'hello.pdf', mime: 'application/pdf' });
  assert.equal(result.format, 'pdf');
  assert.match(result.text, /Hello PDF\nSecond line/);

  // Type0 font using a compressed ToUnicode CMap and hex strings.
  const cmap = deflateSync(
    Buffer.from(
      'begincmap\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n2 beginbfchar\n<01> <0048>\n<02> <0069>\nendbfchar\nendcmap',
      'latin1',
    ),
  );
  const cidContent = deflateSync(Buffer.from('BT /F1 12 Tf 10 700 Td <0102> Tj ET', 'latin1'));
  const cidPdf = buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /Test /ToUnicode 5 0 R >>',
    { dict: '<< /Filter /FlateDecode >>', stream: cmap },
    { dict: '<< /Filter /FlateDecode >>', stream: cidContent },
  ]);
  assert.equal(extractDocument({ buffer: cidPdf, name: 'cid.pdf' }).text, 'Hi');
});

test('rejects encrypted, scanned/empty PDFs and unsupported binaries safely', () => {
  const encrypted = buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [] /Count 0 >>',
    '<< /Type /XRef /Encrypt 4 0 R >>',
  ]);
  assert.throws(
    () => extractDocument({ buffer: encrypted, name: 'locked.pdf' }),
    /password-protected|encrypted/,
  );

  const scanned = buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>',
    { dict: '<< >>', stream: Buffer.from('q 100 0 0 100 0 0 cm /Im1 Do Q', 'latin1') },
  ]);
  assert.throws(
    () => extractDocument({ buffer: scanned, name: 'scan.pdf' }),
    /no extractable text/,
  );

  const legacy = extractDocument({
    buffer: Buffer.from('\x00\x01\x02This is legacy text\x00\x00more words here\x00\xff', 'latin1'),
    name: 'old.doc',
  });
  assert.match(legacy.text, /legacy text/);
  assert.throws(
    () =>
      extractDocument({ buffer: Buffer.from([0, 255, 1, 254, 2, 253, 3, 252]), name: 'blob.bin' }),
    /Could not extract readable text/,
  );
  assert.throws(
    () => extractDocument({ buffer: Buffer.from('x'), name: 'pic.png', mime: 'image/png' }),
    /Images are attached directly/,
  );
});

test('long documents are truncated with a marker', () => {
  const long = 'word '.repeat(20_000);
  const result = extractDocument({ buffer: Buffer.from(long), name: 'big.txt' });
  assert.equal(result.truncated, true);
  assert.ok(result.chars > MAX_EXTRACT_CHARS);
  assert.match(result.text, /\[document truncated: \d+ more characters\]$/);
  assert.ok(result.text.length < MAX_EXTRACT_CHARS + 100);
});

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test('POST /api/attachments/extract extracts documents and reports errors', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'capri-lite-extract-api-'));
  const dataDir = path.join(root, 'data');
  const store = new Store(dataDir);
  try {
    const port = await freePort();
    const TOKEN = 'extract-test-token-0123456789';
    const config = {
      server: { host: '127.0.0.1', port },
      llm: { baseUrl: 'http://mock.local/v1', model: 'mock', maxTokens: 256, timeoutMs: 5000 },
      character: { id: 'capri', name: 'Capri' },
      tools: { enabled: [], maxIterations: 2 },
      files: { allowedDirs: [], blockedDirs: [] },
      memory: { autoExtract: false },
      sessions: { autoTitle: false },
      avatar: { interaction: true, tapGapSeconds: 10 },
      initiative: { enabled: false },
      dataDir,
      personalityFile: path.join(dataDir, 'PERSONALITY.md'),
    };
    const agent = new AgentCore({ config, store, personality: 'You are Capri.' });
    const server = createApp({ config, store, agent, token: TOKEN });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    try {
      const post = (body, query) =>
        new Promise((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: `/api/attachments/extract${query ?? ''}`,
              method: 'POST',
              headers: {
                'content-type': 'application/octet-stream',
                'x-capri-token': TOKEN,
                'content-length': body.length,
              },
            },
            (res) => {
              let data = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => (data += chunk));
              res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
            },
          );
          req.on('error', reject);
          req.end(body);
        });
      const docx = buildZip([
        {
          name: 'word/document.xml',
          data: '<w:document><w:body><w:p><w:r><w:t>Endpoint DOCX text</w:t></w:r></w:p></w:body></w:document>',
        },
      ]);
      const ok = await post(
        docx,
        '?name=report.docx&mime=application%2Fvnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      assert.equal(ok.status, 200);
      assert.match(ok.body.text, /Endpoint DOCX text/);
      assert.equal(ok.body.format, 'docx');
      assert.equal(ok.body.truncated, false);
      assert.ok(ok.body.chars > 0);

      const bad = await post(Buffer.from([0, 255, 1, 254, 7, 6, 5]), '?name=blob.bin');
      assert.equal(bad.status, 422);
      assert.match(bad.body.error, /Could not extract readable text/);

      const unauthorized = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/api/attachments/extract?name=a.txt', method: 'POST' },
          (res) => resolve(res.statusCode),
        );
        req.on('error', reject);
        req.end('hi');
      });
      assert.equal(unauthorized, 401);
    } finally {
      server.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
