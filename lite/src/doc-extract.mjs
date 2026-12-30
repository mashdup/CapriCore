// SPDX-License-Identifier: GPL-3.0-only
// Zero-dependency document-to-text extraction for chat attachments.
// Supports PDF (text streams + ToUnicode CMaps), DOCX/XLSX/PPTX, ODT/ODS/ODP,
// EPUB, RTF, HTML, and any UTF-8/plain-text or code file. Falls back to
// best-effort printable strings for legacy/binary formats.
import { inflateRawSync, inflateSync } from 'node:zlib';

export const MAX_EXTRACT_CHARS = 60_000;
const MAX_UNZIPPED_BYTES = 40 * 1024 * 1024;
const MAX_BINARY_STRINGS = 20_000;

function fail(message, status = 422) {
  return Object.assign(new Error(message), { status });
}

function fileExtension(name) {
  const base = String(name ?? '')
    .split(/[\\/]/)
    .pop();
  const index = base.lastIndexOf('.');
  return index > 0 ? base.slice(index + 1).toLowerCase() : '';
}

function normalizeText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower === 'nbsp') return ' ';
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function stripTagsToText(xml) {
  return decodeEntities(String(xml).replace(/<[^>]*>/g, ''));
}

function htmlToText(html) {
  let text = String(html);
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, '');
  text = text.replace(/<(br|hr)\b[^>]*>/gi, '\n');
  text = text.replace(
    /<\/(p|div|section|article|header|footer|h[1-6]|li|tr|blockquote|pre)>/gi,
    '\n',
  );
  text = text.replace(/<(td|th)\b[^>]*>/gi, '\t');
  text = text.replace(/<li\b[^>]*>/gi, '- ');
  text = text.replace(/<[^>]*>/g, '');
  return decodeEntities(text);
}

function looksLikeHtml(name, mime) {
  const ext = fileExtension(name);
  return (
    ['html', 'htm', 'xhtml'].includes(ext) ||
    mime === 'text/html' ||
    mime === 'application/xhtml+xml'
  );
}

function hasZipMagic(buffer) {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05) &&
    buffer[3] === 0x04
  );
}

function looksLikeText(buffer) {
  const sample = buffer.subarray(0, 8192);
  if (sample.includes(0)) return false;
  let control = 0;
  for (const byte of sample) {
    if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
  }
  return control / Math.max(1, sample.length) < 0.02;
}

function decodePlainText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buffer.subarray(2));
  }
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const tmp = swapped[i];
      swapped[i] = swapped[i + 1];
      swapped[i + 1] = tmp;
    }
    return new TextDecoder('utf-16le').decode(swapped);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder('windows-1252').decode(buffer);
    } catch {
      return buffer.toString('latin1');
    }
  }
}

// ---------------- zip / OOXML / ODF ----------------

function readZip(buffer) {
  let eocd = -1;
  const min = Math.max(0, buffer.length - 65_557);
  for (let i = buffer.length - 22; i >= min; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw fail('Not a valid zip/OOXML document.');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count && offset + 46 <= buffer.length; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen).replace(/\\/g, '/');
    offset += 46 + nameLen + extraLen + commentLen;
    entries.set(name, { flags, method, compSize, size, localOffset });
  }
  const cache = new Map();
  let total = 0;
  const readEntry = (name) => {
    if (cache.has(name)) return cache.get(name);
    const entry = entries.get(name);
    if (!entry) return null;
    if (entry.flags & 1) throw fail('This document is password-protected.');
    const local = entry.localOffset;
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) {
      throw fail('Corrupt zip document.');
    }
    const nameLen = buffer.readUInt16LE(local + 26);
    const extraLen = buffer.readUInt16LE(local + 28);
    const start = local + 30 + nameLen + extraLen;
    const data = buffer.subarray(start, Math.min(buffer.length, start + entry.compSize));
    total += entry.size;
    if (total > MAX_UNZIPPED_BYTES) throw fail('Document is too large to extract.');
    let result;
    if (entry.method === 0) {
      result = Buffer.from(data);
    } else if (entry.method === 8) {
      try {
        result = inflateRawSync(data);
      } catch (error) {
        throw fail(`Could not unpack ${name}: ${error.message}`);
      }
    } else {
      throw fail('Unsupported zip compression in this document.');
    }
    cache.set(name, result);
    return result;
  };
  return { names: [...entries.keys()], readEntry, has: (name) => entries.has(name) };
}

function ooxmlToText(xml) {
  const text = String(xml)
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<[^>]*>/g, '');
  return decodeEntities(text);
}

function extractDocx(buffer) {
  const zip = readZip(buffer);
  if (!zip.has('word/document.xml')) throw fail('Not a valid DOCX document.');
  const parts = [];
  const core = zip.readEntry('docProps/core.xml');
  if (core) {
    const xml = core.toString('utf8');
    const title = /<dc:title>([\s\S]*?)<\/dc:title>/.exec(xml)?.[1];
    const creator = /<dc:creator>([\s\S]*?)<\/dc:creator>/.exec(xml)?.[1];
    const header = [
      title && stripTagsToText(title).trim(),
      creator && `by ${stripTagsToText(creator).trim()}`,
    ]
      .filter(Boolean)
      .join(' — ');
    if (header) parts.push(header);
  }
  for (const name of ['word/document.xml', 'word/footnotes.xml', 'word/endnotes.xml']) {
    const data = zip.readEntry(name);
    if (data) parts.push(ooxmlToText(data.toString('utf8')));
  }
  return parts.join('\n\n');
}

function extractPptx(buffer) {
  const zip = readZip(buffer);
  const slides = zip.names
    .map((name) => ({ name, match: /^ppt\/slides\/slide(\d+)\.xml$/.exec(name) }))
    .filter((item) => item.match)
    .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
  if (!slides.length) throw fail('Not a valid PPTX presentation.');
  const parts = slides.map((slide) => {
    const xml = zip.readEntry(slide.name).toString('utf8');
    const text = decodeEntities(
      xml
        .replace(/<a:br\b[^>]*\/>/g, '\n')
        .replace(/<\/a:p>/g, '\n')
        .replace(/<[^>]*>/g, ''),
    );
    return `[Slide ${Number(slide.match[1])}]\n${text}`;
  });
  return parts.join('\n\n');
}

function columnIndexFromRef(ref) {
  const letters = /^([A-Z]+)/i.exec(String(ref ?? ''))?.[1]?.toUpperCase();
  if (!letters) return 0;
  let index = 0;
  for (const char of letters) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

function extractXlsx(buffer) {
  const zip = readZip(buffer);
  if (!zip.has('xl/workbook.xml') && !zip.names.some((name) => name.startsWith('xl/worksheets/'))) {
    throw fail('Not a valid XLSX workbook.');
  }
  const sharedStrings = [];
  const sharedXml = zip.readEntry('xl/sharedStrings.xml')?.toString('utf8');
  if (sharedXml) {
    for (const block of sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      sharedStrings.push(stripTagsToText(block[1]));
    }
  }
  // Map sheet names to worksheet paths via workbook + relationships.
  const sheetPaths = [];
  const workbookXml = zip.readEntry('xl/workbook.xml')?.toString('utf8') ?? '';
  const relsXml = zip.readEntry('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const rels = new Map();
  for (const rel of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = /\bId="([^"]+)"/.exec(rel[1])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(rel[1])?.[1];
    if (id && target) rels.set(id, target.replace(/^\/?xl\//, '').replace(/^\/+/, ''));
  }
  for (const sheet of workbookXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const name = /\bname="([^"]*)"/.exec(sheet[1])?.[1];
    const rid = /\br:id="([^"]+)"/.exec(sheet[1])?.[1];
    const target = rid ? rels.get(rid) : null;
    const path = target ? (target.startsWith('xl/') ? target : `xl/${target}`) : null;
    if (name && path && zip.has(path)) sheetPaths.push({ name: decodeEntities(name), path });
  }
  if (!sheetPaths.length) {
    const worksheets = zip.names
      .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
      .sort((a, b) => {
        const na = Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0);
        const nb = Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0);
        return na - nb;
      });
    worksheets.forEach((path, index) => sheetPaths.push({ name: `Sheet${index + 1}`, path }));
  }
  const output = [];
  for (const sheet of sheetPaths) {
    const xml = zip.readEntry(sheet.path).toString('utf8');
    const lines = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cellMatch[1];
        const inner = cellMatch[2] ?? '';
        const ref = /\br="([^"]+)"/.exec(attrs)?.[1];
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1];
        let value = '';
        if (type === 'inlineStr') {
          value = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
            .map((match) => decodeEntities(match[1]))
            .join('');
        } else {
          const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? '';
          const decoded = decodeEntities(raw);
          if (type === 's') value = sharedStrings[Number(decoded)] ?? '';
          else if (type === 'b') value = decoded === '1' ? 'TRUE' : 'FALSE';
          else value = decoded;
        }
        const col = ref ? columnIndexFromRef(ref) : cells.length;
        while (cells.length < col) cells.push('');
        cells[col] = value.replace(/[\t\r\n]+/g, ' ').trim();
      }
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      if (cells.some(Boolean)) lines.push(cells.join('\t'));
    }
    if (lines.length) output.push(`[Sheet: ${sheet.name}]\n${lines.join('\n')}`);
  }
  return output.join('\n\n');
}

function extractOpenDocument(buffer) {
  const zip = readZip(buffer);
  const content = zip.readEntry('content.xml');
  if (!content) throw fail('Not a valid OpenDocument file.');
  const text = String(content.toString('utf8'))
    .replace(/<text:tab\b[^>]*\/>/g, '\t')
    .replace(/<text:line-break\b[^>]*\/>/g, '\n')
    .replace(/<\/text:(?:p|h)>/g, '\n')
    .replace(/<\/table:table-cell>/g, '\t')
    .replace(/<\/table:table-row>/g, '\n')
    .replace(/<\/draw:page>/g, '\n\n')
    .replace(/<[^>]*>/g, '');
  return decodeEntities(text);
}

function extractEpub(buffer) {
  const zip = readZip(buffer);
  const docs = zip.names.filter((name) => /\.(?:x?html?|htm)$/i.test(name)).sort();
  if (!docs.length) throw fail('Not a valid EPUB document.');
  return docs.map((name) => htmlToText(zip.readEntry(name).toString('utf8'))).join('\n\n');
}

function rtfHexByte(hex) {
  const byte = Number.parseInt(hex, 16);
  try {
    return new TextDecoder('windows-1252').decode(Uint8Array.from([byte]));
  } catch {
    return String.fromCharCode(byte);
  }
}

function extractRtf(buffer) {
  const source = buffer.toString('latin1');
  const ignoreDestinations = new Set([
    'fonttbl',
    'colortbl',
    'stylesheet',
    'info',
    'pict',
    'object',
    'header',
    'footer',
    'footnote',
    'annotation',
    'xmlnstbl',
    'listtable',
    'listoverridetable',
    'rsidtbl',
    'generator',
    'themedata',
    'colorschememapping',
    'latentstyles',
    'datastore',
    'fldinst',
    'bkmkstart',
    'bkmkend',
  ]);
  const symbols = {
    par: '\n',
    line: '\n',
    tab: '\t',
    emdash: '—',
    endash: '–',
    bullet: '•',
    lquote: '‘',
    rquote: '’',
    ldblquote: '“',
    rdblquote: '”',
    emspace: ' ',
    enspace: ' ',
    qmspace: ' ',
  };
  let out = '';
  const stack = [{ ignore: false, uc: 1 }];
  let pendingSkip = 0;
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const state = stack[stack.length - 1];
    if (char === '{') {
      index += 1;
      const next = { ...state };
      if (source[index] === '\\' && source[index + 1] === '*') {
        next.ignore = true;
        index += 2;
      }
      stack.push(next);
      continue;
    }
    if (char === '}') {
      index += 1;
      if (stack.length > 1) stack.pop();
      continue;
    }
    if (char === '\r' || char === '\n') {
      index += 1;
      continue;
    }
    if (pendingSkip > 0) {
      if (char === '\\' && source[index + 1] === "'") {
        index += 4;
      } else {
        index += 1;
      }
      pendingSkip -= 1;
      continue;
    }
    if (char === '\\') {
      index += 1;
      const next = source[index];
      if (next === undefined) break;
      if (next === "'") {
        const hex = source.slice(index + 1, index + 3);
        index += 3;
        if (!state.ignore) out += rtfHexByte(hex);
        continue;
      }
      if (next === '\\' || next === '{' || next === '}') {
        if (!state.ignore) out += next;
        index += 1;
        continue;
      }
      if (next === '~') {
        if (!state.ignore) out += ' ';
        index += 1;
        continue;
      }
      if (!/[a-zA-Z]/.test(next)) {
        if (!state.ignore && next === '-') out += '';
        index += 1;
        continue;
      }
      let word = '';
      while (index < source.length && /[a-zA-Z]/.test(source[index])) {
        word += source[index];
        index += 1;
      }
      let sign = 1;
      if (source[index] === '-') {
        sign = -1;
        index += 1;
      }
      let digits = '';
      while (index < source.length && /[0-9]/.test(source[index])) {
        digits += source[index];
        index += 1;
      }
      if (source[index] === ' ') index += 1;
      const param = digits ? sign * Number(digits) : null;
      if (ignoreDestinations.has(word)) {
        state.ignore = true;
        continue;
      }
      if (word === 'uc' && param !== null) {
        state.uc = Math.max(0, param);
        continue;
      }
      if (word === 'u' && param !== null) {
        if (!state.ignore) out += String.fromCharCode(param < 0 ? param + 65_536 : param);
        pendingSkip = state.uc;
        continue;
      }
      if (word === 'bin' && param !== null) {
        index += Math.max(0, param);
        continue;
      }
      if (symbols[word] !== undefined) {
        if (!state.ignore) out += symbols[word];
      }
      continue;
    }
    if (!state.ignore) out += char;
    index += 1;
  }
  return out;
}

// ---------------- PDF ----------------

function pdfStreamBytes(buffer, object) {
  if (!object?.stream) return null;
  const dict = object.dict;
  if (
    /\/Subtype\s*\/Image\b/.test(dict) ||
    /\/Filter\s*(?:\[[^\]]*\s)?\/(?:DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode)\b/.test(dict)
  ) {
    return null;
  }
  let data = buffer.subarray(object.stream[0], object.stream[1]);
  const filterMatch = /\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(dict);
  const filters = filterMatch
    ? [...filterMatch[1].matchAll(/\/(\w+)/g)].map((match) => match[1])
    : [];
  for (const filter of filters) {
    if (filter === 'FlateDecode' || filter === 'Fl') {
      try {
        data = inflateSync(data);
      } catch {
        try {
          data = inflateRawSync(data);
        } catch {
          return null;
        }
      }
    } else if (filter === 'ASCIIHexDecode' || filter === 'AHx') {
      const hex = data
        .toString('latin1')
        .replace(/>.*$/s, '')
        .replace(/[^0-9a-fA-F]/g, '');
      data = Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex');
    } else {
      return null;
    }
  }
  return data;
}

function parsePdfObjects(buffer) {
  const raw = buffer.toString('latin1');
  const objects = new Map();
  const objectRe = /(\d+)\s+(\d+)\s+obj\b/g;
  let match;
  while ((match = objectRe.exec(raw))) {
    const num = Number(match[1]);
    const bodyStart = objectRe.lastIndex;
    const nextEndobj = raw.indexOf('endobj', bodyStart);
    const endobj = nextEndobj >= 0 ? nextEndobj : raw.length;
    const streamPos = raw.indexOf('stream', bodyStart);
    if (streamPos >= 0 && streamPos < endobj) {
      const dict = raw.slice(bodyStart, streamPos);
      let dataStart = streamPos + 6;
      if (raw[dataStart] === '\r' && raw[dataStart + 1] === '\n') dataStart += 2;
      else if (raw[dataStart] === '\n' || raw[dataStart] === '\r') dataStart += 1;
      let endstream = raw.indexOf('endstream', dataStart);
      if (endstream < 0) endstream = endobj;
      const afterEnd = raw.indexOf('endobj', endstream);
      const objectEnd = afterEnd >= 0 ? afterEnd + 6 : raw.length;
      objects.set(num, { num, dict, stream: [dataStart, endstream] });
      objectRe.lastIndex = Math.max(objectRe.lastIndex, objectEnd);
    } else {
      objects.set(num, { num, dict: raw.slice(bodyStart, endobj), stream: null });
    }
  }
  return objects;
}

function normalizeHex(hex) {
  const cleaned = String(hex ?? '')
    .replace(/[^0-9a-fA-F]/g, '')
    .toLowerCase();
  return cleaned.length % 2 ? `0${cleaned}` : cleaned;
}

function unicodeHex(hex) {
  const cleaned = normalizeHex(hex);
  const bytes = Buffer.from(cleaned, 'hex');
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  }
  return out;
}

function parseToUnicodeCMap(text) {
  const map = new Map();
  for (const block of String(text).matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const line of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      map.set(normalizeHex(line[1]), unicodeHex(line[2]));
    }
  }
  for (const block of String(text).matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const rangeRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]*)\])/g;
    for (const match of block[1].matchAll(rangeRe)) {
      const startHex = normalizeHex(match[1]);
      const endHex = normalizeHex(match[2]);
      const start = Number.parseInt(startHex, 16);
      const end = Number.parseInt(endHex, 16);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 65_535) {
        continue;
      }
      const width = startHex.length;
      if (match[4]) {
        const items = [...match[4].matchAll(/<([0-9a-fA-F]+)>/g)].map((item) => item[1]);
        for (let code = start, i = 0; code <= end && i < items.length; code += 1, i += 1) {
          map.set(code.toString(16).padStart(width, '0'), unicodeHex(items[i]));
        }
      } else {
        const dstBytes = Buffer.from(normalizeHex(match[3]), 'hex');
        const units = [];
        for (let i = 0; i + 1 < dstBytes.length; i += 2) {
          units.push((dstBytes[i] << 8) | dstBytes[i + 1]);
        }
        if (!units.length) continue;
        for (let code = start; code <= end; code += 1) {
          map.set(
            code.toString(16).padStart(width, '0'),
            units.map((unit) => String.fromCharCode(unit)).join(''),
          );
          let pos = units.length - 1;
          while (pos >= 0) {
            units[pos] += 1;
            if (units[pos] <= 0xffff) break;
            units[pos] = 0;
            pos -= 1;
          }
        }
      }
    }
  }
  return map;
}

function decodeWithCMap(bytes, cmap) {
  if (!cmap?.size) return null;
  const widths = [...new Set([...cmap.keys()].map((key) => key.length))].sort((a, b) => b - a);
  let out = '';
  for (let i = 0; i < bytes.length;) {
    let matched = false;
    for (const width of widths) {
      const count = width / 2;
      if (i + count > bytes.length) continue;
      let hex = '';
      for (let j = 0; j < count; j += 1) hex += bytes[i + j].toString(16).padStart(2, '0');
      if (cmap.has(hex)) {
        out += cmap.get(hex);
        i += count;
        matched = true;
        break;
      }
    }
    if (!matched) {
      const byte = bytes[i];
      if (byte >= 32 && byte !== 127) out += String.fromCharCode(byte);
      i += 1;
    }
  }
  return out;
}

function decodeWinAnsi(bytes) {
  try {
    return new TextDecoder('windows-1252').decode(Uint8Array.from(bytes));
  } catch {
    return Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
  }
}

function decodePdfString(bytes, cmap) {
  if (!bytes?.length) return '';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i + 1] << 8) | bytes[i]);
    }
    return out;
  }
  if (cmap?.size) {
    const mapped = decodeWithCMap(bytes, cmap);
    if (mapped) return mapped;
  }
  return decodeWinAnsi(bytes).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

function readPdfLiteral(text, start) {
  let i = start + 1;
  let depth = 1;
  const bytes = [];
  while (i < text.length && depth > 0) {
    const char = text[i];
    if (char === '\\') {
      i += 1;
      const esc = text[i];
      if (esc === undefined) break;
      if (esc === 'n') {
        bytes.push(10);
        i += 1;
      } else if (esc === 'r') {
        bytes.push(13);
        i += 1;
      } else if (esc === 't') {
        bytes.push(9);
        i += 1;
      } else if (esc === 'b') {
        bytes.push(8);
        i += 1;
      } else if (esc === 'f') {
        bytes.push(12);
        i += 1;
      } else if (esc === '(' || esc === ')' || esc === '\\') {
        bytes.push(esc.charCodeAt(0));
        i += 1;
      } else if (esc === '\n') {
        i += 1;
      } else if (esc === '\r') {
        i += 1;
        if (text[i] === '\n') i += 1;
      } else if (/[0-7]/.test(esc)) {
        let octal = '';
        while (octal.length < 3 && /[0-7]/.test(text[i])) {
          octal += text[i];
          i += 1;
        }
        bytes.push(Number.parseInt(octal, 8) & 0xff);
      } else {
        bytes.push(esc.charCodeAt(0) & 0xff);
        i += 1;
      }
    } else if (char === '(') {
      depth += 1;
      bytes.push(char.charCodeAt(0));
      i += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth > 0) bytes.push(char.charCodeAt(0));
      i += 1;
    } else {
      bytes.push(text.charCodeAt(i) & 0xff);
      i += 1;
    }
  }
  return { bytes, next: i };
}

function hexToBytes(hex) {
  const cleaned = hex.replace(/[^0-9a-fA-F]/g, '');
  const even = cleaned.length % 2 ? `${cleaned}0` : cleaned;
  return Buffer.from(even, 'hex');
}

function tokenizePdfContent(text) {
  const tokens = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const char = text[i];
    if (char === '%') {
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (/\s/.test(char)) {
      i += 1;
      continue;
    }
    if (char === '(') {
      const { bytes, next } = readPdfLiteral(text, i);
      tokens.push({ type: 'string', bytes });
      i = next;
      continue;
    }
    if (char === '<') {
      if (text[i + 1] === '<') {
        tokens.push({ type: 'op', value: '<<' });
        i += 2;
        continue;
      }
      const end = text.indexOf('>', i + 1);
      if (end < 0) break;
      tokens.push({ type: 'string', bytes: hexToBytes(text.slice(i + 1, end)) });
      i = end + 1;
      continue;
    }
    if (char === '>') {
      if (text[i + 1] === '>') {
        tokens.push({ type: 'op', value: '>>' });
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (char === '[' || char === ']') {
      tokens.push({ type: 'array', value: char });
      i += 1;
      continue;
    }
    if (char === '/') {
      let j = i + 1;
      while (j < n && !/[\s[\]<>()/%]/.test(text[j])) j += 1;
      tokens.push({ type: 'name', value: text.slice(i + 1, j) });
      i = j;
      continue;
    }
    if (/[0-9+\-.]/.test(char)) {
      let j = i + 1;
      while (j < n && /[0-9.]/.test(text[j])) j += 1;
      const value = Number(text.slice(i, j));
      tokens.push({ type: 'number', value: Number.isFinite(value) ? value : 0 });
      i = j;
      continue;
    }
    let j = i;
    while (j < n && !/[\s[\]<>()/%]/.test(text[j])) j += 1;
    if (j === i) {
      i += 1;
      continue;
    }
    tokens.push({ type: 'op', value: text.slice(i, j) });
    i = j;
  }
  return tokens;
}

function interpretPdfContent(tokens, fontMap) {
  let out = '';
  let operands = [];
  const arrays = [];
  let currentFont = null;
  let lastX = null;
  let lastY = null;
  const appendText = (value) => {
    if (value) out += value;
  };
  const newline = () => {
    if (out && !out.endsWith('\n')) out += '\n';
  };
  const space = () => {
    if (out && !/[\s]$/.test(out)) out += ' ';
  };
  const showBytes = (bytes) => {
    const cmap = currentFont ? fontMap.get(currentFont) : null;
    appendText(decodePdfString(bytes, cmap));
  };
  for (const token of tokens) {
    if (token.type === 'array') {
      if (token.value === '[') {
        arrays.push([]);
      } else {
        const items = arrays.pop() ?? [];
        const target = arrays.length ? arrays[arrays.length - 1] : operands;
        target.push({ type: 'array', items });
      }
      continue;
    }
    if (token.type !== 'op') {
      const target = arrays.length ? arrays[arrays.length - 1] : operands;
      target.push(token);
      continue;
    }
    if (arrays.length) continue;
    const op = token.value;
    if (op === 'Tf') {
      const font = operands[operands.length - 2];
      if (font?.type === 'name') currentFont = font.value;
    } else if (op === 'Tj' || op === 'TJ' || op === "'" || op === '"') {
      if (op === "'" || op === '"') newline();
      const operand = operands[operands.length - 1];
      if (op === 'TJ' && operand?.type === 'array') {
        for (const item of operand.items) {
          if (item.type === 'string') showBytes(item.bytes);
          else if (item.type === 'number' && item.value <= -180) space();
        }
      } else if (operand?.type === 'string') {
        showBytes(operand.bytes);
      }
    } else if (op === 'Td' || op === 'TD') {
      const tx = operands[operands.length - 2]?.value ?? 0;
      const ty = operands[operands.length - 1]?.value ?? 0;
      if (Math.abs(ty) > 0.5) newline();
      else if (tx > 0.5) space();
    } else if (op === 'Tm') {
      const e = operands[operands.length - 2]?.value ?? 0;
      const f = operands[operands.length - 1]?.value ?? 0;
      if (lastY !== null && Math.abs(f - lastY) > 0.5) newline();
      else if (lastX !== null && e - lastX > 0.5 && out && !out.endsWith('\n')) space();
      lastX = e;
      lastY = f;
    } else if (op === 'T*') {
      newline();
    } else if (op === 'ET') {
      newline();
    }
    operands = [];
  }
  return out;
}

function pageFontMap(page, objects, fontMaps) {
  let searchText = page.dict;
  const resourcesRef = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(searchText);
  if (resourcesRef) {
    const resourceObject = objects.get(Number(resourcesRef[1]));
    if (resourceObject) searchText += `\n${resourceObject.dict}`;
  }
  let fontDict = null;
  const inlineFont = /\/Font\s*<<([\s\S]*?)>>/.exec(searchText);
  if (inlineFont) {
    fontDict = inlineFont[1];
  } else {
    const fontRef = /\/Font\s+(\d+)\s+\d+\s+R/.exec(searchText);
    if (fontRef) fontDict = objects.get(Number(fontRef[1]))?.dict ?? null;
  }
  const map = new Map();
  if (fontDict) {
    for (const entry of fontDict.matchAll(/\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+\d+\s+R/g)) {
      map.set(entry[1], fontMaps.get(Number(entry[2])) ?? null);
    }
  }
  return map;
}

function extractPdf(buffer, name) {
  const raw = buffer.toString('latin1');
  if (!raw.startsWith('%PDF')) throw fail('Not a valid PDF document.');
  if (/\/Encrypt\s+(?:\d+\s+\d+\s+R|<<)/.test(raw)) {
    throw fail(`"${name}" is password-protected or encrypted.`);
  }
  const objects = parsePdfObjects(buffer);
  const fontMaps = new Map();
  for (const object of objects.values()) {
    if (!/\/Type\s*\/Font\b/.test(object.dict)) continue;
    const toUnicode = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(object.dict);
    if (!toUnicode) continue;
    const cmapObject = objects.get(Number(toUnicode[1]));
    const cmapBytes = pdfStreamBytes(buffer, cmapObject);
    if (!cmapBytes) continue;
    const cmap = parseToUnicodeCMap(cmapBytes.toString('latin1'));
    if (cmap.size) fontMaps.set(object.num, cmap);
  }
  const pages = [...objects.values()].filter((object) => /\/Type\s*\/Page\b/.test(object.dict));
  const parts = [];
  for (const page of pages) {
    const contents = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(page.dict)?.[1];
    if (!contents) continue;
    const fontMap = pageFontMap(page, objects, fontMaps);
    for (const ref of contents.matchAll(/(\d+)\s+\d+\s+R/g)) {
      const contentObject = objects.get(Number(ref[1]));
      const bytes = pdfStreamBytes(buffer, contentObject);
      if (!bytes) continue;
      const tokens = tokenizePdfContent(bytes.toString('latin1'));
      const text = interpretPdfContent(tokens, fontMap);
      if (text.trim()) parts.push(text);
    }
  }
  if (!parts.length) {
    // Fallback for PDFs with unusual page trees: inspect all text-bearing streams.
    const globalFonts = new Map();
    for (const [objectNum, cmap] of fontMaps) {
      const object = objects.get(objectNum);
      const nameMatch = /\/BaseFont\s*\/([^\s/<>]+)/.exec(object?.dict ?? '');
      if (nameMatch) globalFonts.set(nameMatch[1], cmap);
    }
    for (const object of objects.values()) {
      const bytes = pdfStreamBytes(buffer, object);
      if (!bytes) continue;
      const content = bytes.toString('latin1');
      if (!content.includes('BT') || !/\b(?:Tj|TJ)\b/.test(content)) continue;
      const text = interpretPdfContent(tokenizePdfContent(content), new Map());
      if (text.trim()) parts.push(text);
    }
  }
  const text = normalizeText(parts.join('\n'));
  if (!text) {
    throw fail(
      `"${name}" contains no extractable text (it may be a scanned PDF or use unsupported font encoding).`,
    );
  }
  return text;
}

// ---------------- fallback binary strings ----------------

function extractPrintableStrings(buffer) {
  const chunks = [];
  let total = 0;
  const push = (text) => {
    const cleaned = text.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 4 || !/[A-Za-z]{2}/.test(cleaned)) return;
    chunks.push(cleaned);
    total += cleaned.length;
  };
  // ASCII runs.
  const ascii = buffer.toString('latin1');
  let current = '';
  for (let i = 0; i < ascii.length; i += 1) {
    const code = ascii.charCodeAt(i);
    if (code >= 32 && code < 127) {
      current += ascii[i];
    } else {
      if (current.length >= 4) push(current);
      current = '';
      if (total > MAX_BINARY_STRINGS) break;
    }
  }
  if (current.length >= 4) push(current);
  // UTF-16LE runs (common in legacy .doc/.xls).
  if (total < MAX_BINARY_STRINGS) {
    let wide = '';
    for (let i = 0; i + 1 < buffer.length; i += 2) {
      const low = buffer[i];
      const high = buffer[i + 1];
      if (high === 0 && low >= 32 && low < 127) {
        wide += String.fromCharCode(low);
      } else {
        if (wide.length >= 4) push(wide);
        wide = '';
        if (total > MAX_BINARY_STRINGS) break;
      }
    }
    if (wide.length >= 4) push(wide);
  }
  return chunks.join('\n');
}

function dispatchByZip(buffer, name) {
  const zip = readZip(buffer);
  const has = (target) => zip.names.some((entry) => entry === target);
  if (has('word/document.xml')) return { format: 'docx', text: extractDocx(buffer) };
  if (zip.names.some((entry) => entry.startsWith('ppt/slides/slide'))) {
    return { format: 'pptx', text: extractPptx(buffer) };
  }
  if (has('xl/workbook.xml') || zip.names.some((entry) => entry.startsWith('xl/worksheets/'))) {
    return { format: 'xlsx', text: extractXlsx(buffer) };
  }
  if (has('content.xml')) return { format: 'odf', text: extractOpenDocument(buffer) };
  if (has('mimetype') && zip.readEntry('mimetype')?.toString('utf8').includes('epub')) {
    return { format: 'epub', text: extractEpub(buffer) };
  }
  if (name.toLowerCase().endsWith('.epub')) return { format: 'epub', text: extractEpub(buffer) };
  // Generic zip of documents: extract text-like entries up to a cap.
  const texts = [];
  for (const entry of zip.names.slice(0, 40)) {
    if (
      /\/$/.test(entry) ||
      !/\.(?:txt|md|markdown|csv|json|xml|html?|xhtml|rtf|log)$/i.test(entry)
    ) {
      continue;
    }
    const data = zip.readEntry(entry);
    if (!data) continue;
    const content = /\.(?:html?|xhtml)$/i.test(entry)
      ? htmlToText(data.toString('utf8'))
      : decodePlainText(data);
    texts.push(`[${entry}]\n${content}`);
    if (texts.join('\n\n').length > MAX_EXTRACT_CHARS * 2) break;
  }
  if (texts.length) return { format: 'zip', text: texts.join('\n\n') };
  throw fail(`"${name}" is a zip archive without readable text documents inside.`);
}

/**
 * Extracts readable text from a document buffer.
 * @param {{ buffer: Buffer, name?: string, mime?: string }} input
 * @returns {{ text: string, format: string, truncated: boolean, chars: number, sourceMime: string }}
 */
export function extractDocument({ buffer, name = 'document', mime = '' } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (!buf.length) throw fail('The file is empty.');
  const lowerName = String(name ?? 'document');
  const ext = fileExtension(lowerName);
  const lowerMime = String(mime ?? '').toLowerCase();
  if (
    lowerMime.startsWith('image/') ||
    /\.(?:png|jpe?g|gif|webp|bmp|ico|tiff?|avif|svg)$/i.test(lowerName)
  ) {
    throw fail('Images are attached directly as images, not as documents.', 415);
  }
  let result = null;
  const magic = buf.subarray(0, 5).toString('latin1');
  if (ext === 'pdf' || lowerMime === 'application/pdf' || magic === '%PDF-') {
    result = { format: 'pdf', text: extractPdf(buf, lowerName) };
  } else if (ext === 'docx' || lowerMime.includes('wordprocessingml')) {
    result = { format: 'docx', text: extractDocx(buf) };
  } else if (ext === 'pptx' || lowerMime.includes('presentationml')) {
    result = { format: 'pptx', text: extractPptx(buf) };
  } else if (ext === 'xlsx' || lowerMime.includes('spreadsheetml')) {
    result = { format: 'xlsx', text: extractXlsx(buf) };
  } else if (['odt', 'ods', 'odp'].includes(ext)) {
    result = { format: ext, text: extractOpenDocument(buf) };
  } else if (ext === 'epub' || lowerMime === 'application/epub+zip') {
    result = { format: 'epub', text: extractEpub(buf) };
  } else if (
    ext === 'rtf' ||
    lowerMime === 'application/rtf' ||
    lowerMime === 'text/rtf' ||
    buf.subarray(0, 5).toString('latin1') === '{\\rtf'
  ) {
    result = { format: 'rtf', text: extractRtf(buf) };
  } else if (looksLikeHtml(lowerName, lowerMime)) {
    result = { format: 'html', text: htmlToText(decodePlainText(buf)) };
  } else if (hasZipMagic(buf)) {
    result = dispatchByZip(buf, lowerName);
  } else if (looksLikeText(buf)) {
    const format = ext === 'md' || ext === 'markdown' ? 'markdown' : 'text';
    result = { format, text: decodePlainText(buf) };
  } else {
    const fallback = extractPrintableStrings(buf);
    if (fallback.trim()) {
      result = { format: ext || 'binary', text: fallback };
    } else {
      throw fail(
        `Could not extract readable text from "${lowerName}" (unsupported or binary format).`,
      );
    }
  }
  const normalized = normalizeText(result.text);
  if (!normalized) throw fail(`No readable text could be extracted from "${lowerName}".`);
  const chars = normalized.length;
  const truncated = chars > MAX_EXTRACT_CHARS;
  const text = truncated
    ? `${normalized.slice(0, MAX_EXTRACT_CHARS).trimEnd()}\n\n[document truncated: ${chars - MAX_EXTRACT_CHARS} more characters]`
    : normalized;
  return {
    text,
    format: result.format,
    truncated,
    chars,
    sourceMime: lowerMime || `application/${result.format}`,
  };
}
