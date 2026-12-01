import type { DiagnosticItem } from '../../dist/src/index.js';

export interface SpanLocation {
  found: boolean;
  keyStart?: number;
  keyEnd?: number;
  valueStart?: number;
  valueEnd?: number;
  headerLineEnd?: number;
  ownSectionEnd?: number;
  isDottedKeyContainer?: boolean;
  errorOffset?: number;
}

export interface TextRangeCoords {
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
}

export interface JsoncPropertyEntry {
  key: string;
  keyStart: number;
  keyEnd: number;
  valueStart: number;
  valueEnd: number;
  commaAfter?: number;
}

export interface JsoncArrayItemEntry {
  raw: string;
  stringValue?: string;
  start: number;
  end: number;
}

export function parseJsonPointer(pointer: string): string[] {
  if (!pointer) return [];
  if (pointer === '/') return [''];
  const trimmed = pointer.startsWith('/') ? pointer.slice(1) : pointer;
  return trimmed.split('/').map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
}

export function buildLineIndex(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        i += 1;
      }
      starts.push(i + 1);
    } else if (ch === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

export function offsetToPosition(
  lineStarts: number[],
  offset: number,
  textLength?: number
): { line: number; character: number } {
  const clamped = Math.max(0, textLength !== undefined ? Math.min(offset, textLength) : offset);
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineStarts[mid] <= clamped) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const line = Math.max(0, high);
  return {
    line,
    character: Math.max(0, clamped - lineStarts[line]),
  };
}

export function positionToOffset(lineStarts: number[], line: number, character: number, textLength: number): number {
  const clampedLine = Math.max(0, Math.min(line, lineStarts.length - 1));
  const lineStart = lineStarts[clampedLine];
  const nextLineStart = clampedLine + 1 < lineStarts.length ? lineStarts[clampedLine + 1] : textLength;
  return Math.max(lineStart, Math.min(lineStart + Math.max(0, character), nextLineStart));
}

export function spanToRangeCoords(
  text: string,
  lineStarts: number[],
  startOffset: number,
  endOffset: number
): TextRangeCoords {
  const start = offsetToPosition(lineStarts, startOffset, text.length);
  const end = offsetToPosition(lineStarts, Math.max(startOffset, endOffset), text.length);
  return {
    startLine: start.line,
    startChar: start.character,
    endLine: end.line,
    endChar: end.character,
  };
}

function skipJsoncTrivia(text: string, pos: number, limit = text.length): { pos: number; errorOffset?: number } {
  let i = pos;
  while (i < limit) {
    const ch = text.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || (i === 0 && ch === 0xfeff)) {
      i += 1;
      continue;
    }
    if (ch === 47 && text.charCodeAt(i + 1) === 47) {
      // // line comment
      i += 2;
      while (i < limit && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) {
        i += 1;
      }
      continue;
    }
    if (ch === 47 && text.charCodeAt(i + 1) === 42) {
      // /* block comment */
      const closeIdx = text.indexOf('*/', i + 2);
      if (closeIdx === -1 || closeIdx >= limit) {
        return { pos: i, errorOffset: i };
      }
      i = closeIdx + 2;
      continue;
    }
    break;
  }
  return { pos: i };
}

function parseJsonStringToken(
  text: string,
  start: number,
  limit = text.length
): { ok: boolean; value: string; end: number; errorOffset?: number } {
  if (start >= limit || text[start] !== '"') {
    return { ok: false, value: '', end: start, errorOffset: start };
  }
  let i = start + 1;
  while (i < limit) {
    const ch = text.charCodeAt(i);
    if (ch === 34) {
      // closing quote
      const rawSlice = text.slice(start, i + 1);
      try {
        const value = JSON.parse(rawSlice) as string;
        return { ok: true, value, end: i + 1 };
      } catch {
        return { ok: false, value: '', end: i + 1, errorOffset: start };
      }
    }
    if (ch === 92) {
      // backslash escape
      i += 2;
      continue;
    }
    if (ch < 0x20) {
      return { ok: false, value: '', end: i, errorOffset: i };
    }
    i += 1;
  }
  return { ok: false, value: '', end: start, errorOffset: start };
}

function parseJsonNumberToken(
  text: string,
  start: number,
  limit = text.length
): { ok: boolean; end: number; errorOffset?: number } {
  let i = start;
  if (text[i] === '-') i += 1;
  if (i >= limit) return { ok: false, end: start, errorOffset: start };
  if (text[i] === '0') {
    i += 1;
  } else if (text[i] >= '1' && text[i] <= '9') {
    while (i < limit && text[i] >= '0' && text[i] <= '9') i += 1;
  } else {
    return { ok: false, end: start, errorOffset: start };
  }
  if (i < limit && text[i] === '.') {
    i += 1;
    if (i >= limit || text[i] < '0' || text[i] > '9') {
      return { ok: false, end: i, errorOffset: i };
    }
    while (i < limit && text[i] >= '0' && text[i] <= '9') i += 1;
  }
  if (i < limit && (text[i] === 'e' || text[i] === 'E')) {
    i += 1;
    if (i < limit && (text[i] === '+' || text[i] === '-')) i += 1;
    if (i >= limit || text[i] < '0' || text[i] > '9') {
      return { ok: false, end: i, errorOffset: i };
    }
    while (i < limit && text[i] >= '0' && text[i] <= '9') i += 1;
  }
  return { ok: true, end: i };
}

interface ParsedJsonNode {
  kind: 'object' | 'array' | 'primitive';
  start: number;
  end: number;
  properties?: Array<{
    key: string;
    keyStart: number;
    keyEnd: number;
    valueNode: ParsedJsonNode;
    commaAfter?: number;
  }>;
  items?: ParsedJsonNode[];
}

function parseJsoncValue(
  text: string,
  pos: number,
  limit = text.length
): { node?: ParsedJsonNode; nextPos: number; errorOffset?: number } {
  const skip = skipJsoncTrivia(text, pos, limit);
  if (skip.errorOffset !== undefined) {
    return { nextPos: skip.pos, errorOffset: skip.errorOffset };
  }
  const start = skip.pos;
  if (start >= limit) {
    return { nextPos: start, errorOffset: start };
  }

  const ch = text[start];
  if (ch === '{') {
    const properties: NonNullable<ParsedJsonNode['properties']> = [];
    let i = start + 1;
    while (i < limit) {
      const s1 = skipJsoncTrivia(text, i, limit);
      if (s1.errorOffset !== undefined) return { nextPos: s1.pos, errorOffset: s1.errorOffset };
      i = s1.pos;
      if (i >= limit) return { nextPos: i, errorOffset: i };
      if (text[i] === '}') {
        return {
          node: { kind: 'object', start, end: i + 1, properties },
          nextPos: i + 1,
        };
      }
      const keyRes = parseJsonStringToken(text, i, limit);
      if (!keyRes.ok) {
        return { nextPos: keyRes.end, errorOffset: keyRes.errorOffset ?? i };
      }
      const s2 = skipJsoncTrivia(text, keyRes.end, limit);
      if (s2.errorOffset !== undefined) return { nextPos: s2.pos, errorOffset: s2.errorOffset };
      if (s2.pos >= limit || text[s2.pos] !== ':') {
        return { nextPos: s2.pos, errorOffset: s2.pos };
      }
      const valRes = parseJsoncValue(text, s2.pos + 1, limit);
      if (valRes.errorOffset !== undefined || !valRes.node) {
        return { nextPos: valRes.nextPos, errorOffset: valRes.errorOffset ?? valRes.nextPos };
      }
      const s3 = skipJsoncTrivia(text, valRes.nextPos, limit);
      if (s3.errorOffset !== undefined) return { nextPos: s3.pos, errorOffset: s3.errorOffset };
      i = s3.pos;
      let commaAfter: number | undefined;
      if (i < limit && text[i] === ',') {
        commaAfter = i;
        i += 1;
        properties.push({
          key: keyRes.value,
          keyStart: keyRes.end - (keyRes.end - (s1.pos)),
          keyEnd: keyRes.end,
          valueNode: valRes.node,
          commaAfter,
        });
        continue;
      }
      properties.push({
        key: keyRes.value,
        keyStart: s1.pos,
        keyEnd: keyRes.end,
        valueNode: valRes.node,
      });
      if (i < limit && text[i] === '}') {
        return {
          node: { kind: 'object', start, end: i + 1, properties },
          nextPos: i + 1,
        };
      }
      return { nextPos: i, errorOffset: i };
    }
    return { nextPos: limit, errorOffset: start };
  }

  if (ch === '[') {
    const items: ParsedJsonNode[] = [];
    let i = start + 1;
    while (i < limit) {
      const s1 = skipJsoncTrivia(text, i, limit);
      if (s1.errorOffset !== undefined) return { nextPos: s1.pos, errorOffset: s1.errorOffset };
      i = s1.pos;
      if (i >= limit) return { nextPos: i, errorOffset: i };
      if (text[i] === ']') {
        return {
          node: { kind: 'array', start, end: i + 1, items },
          nextPos: i + 1,
        };
      }
      const itemRes = parseJsoncValue(text, i, limit);
      if (itemRes.errorOffset !== undefined || !itemRes.node) {
        return { nextPos: itemRes.nextPos, errorOffset: itemRes.errorOffset ?? itemRes.nextPos };
      }
      items.push(itemRes.node);
      const s2 = skipJsoncTrivia(text, itemRes.nextPos, limit);
      if (s2.errorOffset !== undefined) return { nextPos: s2.pos, errorOffset: s2.errorOffset };
      i = s2.pos;
      if (i < limit && text[i] === ',') {
        i += 1;
        continue;
      }
      if (i < limit && text[i] === ']') {
        return {
          node: { kind: 'array', start, end: i + 1, items },
          nextPos: i + 1,
        };
      }
      return { nextPos: i, errorOffset: i };
    }
    return { nextPos: limit, errorOffset: start };
  }

  if (ch === '"') {
    const strRes = parseJsonStringToken(text, start, limit);
    if (!strRes.ok) {
      return { nextPos: strRes.end, errorOffset: strRes.errorOffset ?? start };
    }
    return {
      node: { kind: 'primitive', start, end: strRes.end },
      nextPos: strRes.end,
    };
  }

  if (ch === 't' && text.startsWith('true', start)) {
    return { node: { kind: 'primitive', start, end: start + 4 }, nextPos: start + 4 };
  }
  if (ch === 'f' && text.startsWith('false', start)) {
    return { node: { kind: 'primitive', start, end: start + 5 }, nextPos: start + 5 };
  }
  if (ch === 'n' && text.startsWith('null', start)) {
    return { node: { kind: 'primitive', start, end: start + 4 }, nextPos: start + 4 };
  }
  if (ch === '-' || (ch >= '0' && ch <= '9')) {
    const numRes = parseJsonNumberToken(text, start, limit);
    if (!numRes.ok) {
      return { nextPos: numRes.end, errorOffset: numRes.errorOffset ?? start };
    }
    return { node: { kind: 'primitive', start, end: numRes.end }, nextPos: numRes.end };
  }

  return { nextPos: start, errorOffset: start };
}

export function scanJsoncFirstErrorOffset(text: string): number | undefined {
  const res = parseJsoncValue(text, 0, text.length);
  if (res.errorOffset !== undefined) return res.errorOffset;
  const tail = skipJsoncTrivia(text, res.nextPos, text.length);
  if (tail.errorOffset !== undefined) return tail.errorOffset;
  if (tail.pos < text.length) return tail.pos;
  return undefined;
}

export function locateJsoncSpan(text: string, segments: string[]): SpanLocation {
  const res = parseJsoncValue(text, 0, text.length);
  if (!res.node) {
    return { found: false, errorOffset: res.errorOffset };
  }
  if (segments.length === 0) {
    return {
      found: true,
      valueStart: res.node.start,
      valueEnd: res.node.end,
    };
  }

  let current: ParsedJsonNode = res.node;
  let lastKeyStart: number | undefined;
  let lastKeyEnd: number | undefined;

  for (const seg of segments) {
    if (current.kind === 'object' && current.properties) {
      const match = current.properties.find((p) => p.key === seg);
      if (!match) {
        return { found: false };
      }
      lastKeyStart = match.keyStart;
      lastKeyEnd = match.keyEnd;
      current = match.valueNode;
    } else if (current.kind === 'array' && current.items) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.items.length) {
        return { found: false };
      }
      lastKeyStart = current.items[idx].start;
      lastKeyEnd = current.items[idx].end;
      current = current.items[idx];
    } else {
      return { found: false };
    }
  }

  return {
    found: true,
    keyStart: lastKeyStart,
    keyEnd: lastKeyEnd,
    valueStart: current.start,
    valueEnd: current.end,
  };
}

export function listJsoncObjectProperties(
  text: string,
  objStart: number,
  objEnd: number
): JsoncPropertyEntry[] {
  const res = parseJsoncValue(text, objStart, Math.min(text.length, objEnd));
  if (!res.node || res.node.kind !== 'object' || !res.node.properties) {
    return [];
  }
  return res.node.properties.map((p) => ({
    key: p.key,
    keyStart: p.keyStart,
    keyEnd: p.keyEnd,
    valueStart: p.valueNode.start,
    valueEnd: p.valueNode.end,
    commaAfter: p.commaAfter,
  }));
}

export function listJsoncArrayItems(
  text: string,
  arrStart: number,
  arrEnd: number
): JsoncArrayItemEntry[] {
  const res = parseJsoncValue(text, arrStart, Math.min(text.length, arrEnd));
  if (!res.node || res.node.kind !== 'array' || !res.node.items) {
    return [];
  }
  return res.node.items.map((item) => {
    const raw = text.slice(item.start, item.end);
    let stringValue: string | undefined;
    if (raw.startsWith('"') && raw.endsWith('"')) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed === 'string') stringValue = parsed;
      } catch {
        // ignore
      }
    }
    return {
      raw,
      stringValue,
      start: item.start,
      end: item.end,
    };
  });
}

// ---------- Zero-dependency TOML span locator ----------

interface TomlKeyToken {
  segments: string[];
  keyStart: number;
  keyEnd: number;
  nextPos: number;
}

function skipTomlHorizontalWhitespace(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  return i;
}

function skipTomlTriviaAndNewlines(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || (i === 0 && ch.charCodeAt(0) === 0xfeff)) {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    break;
  }
  return i;
}

function parseTomlKeySegment(
  text: string,
  pos: number
): { ok: boolean; value: string; start: number; end: number } {
  const i = skipTomlHorizontalWhitespace(text, pos);
  if (i >= text.length) return { ok: false, value: '', start: i, end: i };
  const ch = text[i];
  if (ch === '"') {
    const res = parseJsonStringToken(text, i, text.length);
    return { ok: res.ok, value: res.value, start: i, end: res.end };
  }
  if (ch === "'") {
    let j = i + 1;
    while (j < text.length && text[j] !== "'" && text[j] !== '\n' && text[j] !== '\r') j += 1;
    if (j < text.length && text[j] === "'") {
      return { ok: true, value: text.slice(i + 1, j), start: i, end: j + 1 };
    }
    return { ok: false, value: '', start: i, end: j };
  }
  // Bare key: [A-Za-z0-9_-]+
  let j = i;
  while (j < text.length && /[A-Za-z0-9_-]/.test(text[j])) j += 1;
  if (j === i) return { ok: false, value: '', start: i, end: i };
  return { ok: true, value: text.slice(i, j), start: i, end: j };
}

function parseTomlDottedKey(text: string, pos: number): TomlKeyToken | null {
  const segments: string[] = [];
  const first = parseTomlKeySegment(text, pos);
  if (!first.ok) return null;
  segments.push(first.value);
  const keyStart = first.start;
  let keyEnd = first.end;
  let cursor = skipTomlHorizontalWhitespace(text, first.end);

  while (cursor < text.length && text[cursor] === '.') {
    const next = parseTomlKeySegment(text, cursor + 1);
    if (!next.ok) return null;
    segments.push(next.value);
    keyEnd = next.end;
    cursor = skipTomlHorizontalWhitespace(text, next.end);
  }

  return {
    segments,
    keyStart,
    keyEnd,
    nextPos: cursor,
  };
}

function scanTomlValueEnd(text: string, start: number, stopAtInlineDelimiters = false): number {
  let i = skipTomlHorizontalWhitespace(text, start);
  if (i >= text.length) return i;

  let bracketDepth = 0;
  let braceDepth = 0;
  let inBasic = false;
  let inMultiBasic = false;
  let inLiteral = false;
  let inMultiLiteral = false;
  let escaped = false;

  while (i < text.length) {
    const ch = text[i];

    if (inMultiBasic) {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i += 1;
        continue;
      }
      if (text.startsWith('"""', i)) {
        i += 3;
        inMultiBasic = false;
        if (bracketDepth === 0 && braceDepth === 0) return i;
        continue;
      }
      i += 1;
      continue;
    }

    if (inBasic) {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === '"') {
        i += 1;
        inBasic = false;
        if (bracketDepth === 0 && braceDepth === 0) return i;
        continue;
      }
      if (ch === '\n' || ch === '\r') return i;
      i += 1;
      continue;
    }

    if (inMultiLiteral) {
      if (text.startsWith("'''", i)) {
        i += 3;
        inMultiLiteral = false;
        if (bracketDepth === 0 && braceDepth === 0) return i;
        continue;
      }
      i += 1;
      continue;
    }

    if (inLiteral) {
      if (ch === "'") {
        i += 1;
        inLiteral = false;
        if (bracketDepth === 0 && braceDepth === 0) return i;
        continue;
      }
      if (ch === '\n' || ch === '\r') return i;
      i += 1;
      continue;
    }

    if (text.startsWith('"""', i)) {
      inMultiBasic = true;
      i += 3;
      continue;
    }
    if (ch === '"') {
      inBasic = true;
      i += 1;
      continue;
    }
    if (text.startsWith("'''", i)) {
      inMultiLiteral = true;
      i += 3;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) {
        bracketDepth -= 1;
        i += 1;
        if (bracketDepth === 0 && braceDepth === 0) return i;
        continue;
      }
      return i;
    }
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1;
        i += 1;
        if (bracketDepth === 0 && braceDepth === 0) return i;
        continue;
      }
      let end = i;
      while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
      return end;
    }
    if (stopAtInlineDelimiters && ch === ',' && bracketDepth === 0 && braceDepth === 0) {
      let end = i;
      while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
      return end;
    }
    if (ch === '#') {
      if (bracketDepth === 0 && braceDepth === 0) {
        // Trim trailing whitespace before comment
        let end = i;
        while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
        return end;
      }
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if ((ch === '\n' || ch === '\r') && bracketDepth === 0 && braceDepth === 0) {
      let end = i;
      while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
      return end;
    }
    i += 1;
  }

  let end = text.length;
  while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
  return end;
}

export interface TomlSectionInfo {
  path: string[];
  headerStart: number;
  keyStart: number;
  keyEnd: number;
  headerEnd: number;
  headerLineEnd: number;
  ownSectionEnd: number;
  entries: Array<{
    path: string[];
    keyStart: number;
    keyEnd: number;
    valueStart: number;
    valueEnd: number;
  }>;
}

export function parseTomlSections(text: string): TomlSectionInfo[] {
  const sections: TomlSectionInfo[] = [
    {
      path: [],
      headerStart: 0,
      keyStart: 0,
      keyEnd: 0,
      headerEnd: 0,
      headerLineEnd: 0,
      ownSectionEnd: text.length,
      entries: [],
    },
  ];

  let pos = 0;
  while (pos < text.length) {
    pos = skipTomlTriviaAndNewlines(text, pos);
    if (pos >= text.length) break;

    if (text[pos] === '[') {
      const isArrayTable = text[pos + 1] === '[';
      const headerStart = pos;
      const dotted = parseTomlDottedKey(text, pos + (isArrayTable ? 2 : 1));
      if (dotted) {
        let close = skipTomlHorizontalWhitespace(text, dotted.nextPos);
        const closed = isArrayTable
          ? text[close] === ']' && text[close + 1] === ']'
          : text[close] === ']';
        if (closed) {
          const headerEnd = close + (isArrayTable ? 2 : 1);
          let lineEnd = headerEnd;
          while (lineEnd < text.length && text[lineEnd] !== '\n' && text[lineEnd] !== '\r') {
            lineEnd += 1;
          }
          // Close previous section's ownSectionEnd right before this header
          sections[sections.length - 1].ownSectionEnd = headerStart;
          sections.push({
            path: dotted.segments,
            headerStart,
            keyStart: dotted.keyStart,
            keyEnd: dotted.keyEnd,
            headerEnd,
            headerLineEnd: lineEnd,
            ownSectionEnd: text.length,
            entries: [],
          });
          pos = lineEnd;
          continue;
        }
      }
    }

    // Try key = value
    const keyTok = parseTomlDottedKey(text, pos);
    if (keyTok) {
      const eqPos = skipTomlHorizontalWhitespace(text, keyTok.nextPos);
      if (eqPos < text.length && text[eqPos] === '=') {
        const valueStart = skipTomlHorizontalWhitespace(text, eqPos + 1);
        const valueEnd = scanTomlValueEnd(text, valueStart);
        const currentSection = sections[sections.length - 1];
        currentSection.entries.push({
          path: [...currentSection.path, ...keyTok.segments],
          keyStart: keyTok.keyStart,
          keyEnd: keyTok.keyEnd,
          valueStart,
          valueEnd,
        });
        pos = Math.max(valueEnd, eqPos + 1);
        while (pos < text.length && text[pos] !== '\n' && text[pos] !== '\r') {
          if (text[pos] === '#') {
            while (pos < text.length && text[pos] !== '\n' && text[pos] !== '\r') pos += 1;
            break;
          }
          pos += 1;
        }
        continue;
      }
    }

    // Advance to next line on unrecognized line
    while (pos < text.length && text[pos] !== '\n' && text[pos] !== '\r') pos += 1;
    if (pos < text.length) pos += 1;
  }

  return sections;
}

export interface TomlInlineEntry {
  path: string[];
  keyStart: number;
  keyEnd: number;
  valueStart: number;
  valueEnd: number;
}

export function parseTomlInlineTableEntries(
  text: string,
  tableStart: number,
  tableEnd: number
): TomlInlineEntry[] {
  const entries: TomlInlineEntry[] = [];
  const limit = Math.min(text.length, tableEnd);
  let i = tableStart;
  if (text[i] === '{') i += 1;

  while (i < limit) {
    i = skipTomlTriviaAndNewlines(text, i);
    if (i >= limit || text[i] === '}') break;
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    const k = parseTomlDottedKey(text, i);
    if (!k) break;
    const eq = skipTomlTriviaAndNewlines(text, k.nextPos);
    if (eq >= limit || text[eq] !== '=') break;
    const valStart = skipTomlTriviaAndNewlines(text, eq + 1);
    const valEnd = Math.min(limit, scanTomlValueEnd(text, valStart, true));
    entries.push({
      path: k.segments,
      keyStart: k.keyStart,
      keyEnd: k.keyEnd,
      valueStart: valStart,
      valueEnd: valEnd,
    });
    i = Math.max(valEnd, eq + 1);
  }
  return entries;
}

export function segmentsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function segmentsStartsWith(full: string[], prefix: string[]): boolean {
  if (full.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (full[i] !== prefix[i]) return false;
  }
  return true;
}

export function locateTomlSpan(text: string, segments: string[]): SpanLocation {
  const sections = parseTomlSections(text);
  if (segments.length === 0) {
    return { found: true, valueStart: 0, valueEnd: text.length };
  }

  // 1. Exact table header match (e.g. [mcp_servers.foo])
  const exactSection = sections.find((s) => segmentsEqual(s.path, segments));
  if (exactSection) {
    return {
      found: true,
      keyStart: exactSection.keyStart,
      keyEnd: exactSection.keyEnd,
      valueStart: exactSection.headerStart,
      valueEnd: exactSection.ownSectionEnd,
      headerLineEnd: exactSection.headerLineEnd,
      ownSectionEnd: exactSection.ownSectionEnd,
    };
  }

  // 2. Exact key=value match across sections (dotted keys like mcp_servers.foo.disabled_tools = [...])
  for (const sec of sections) {
    const entry = sec.entries.find((e) => segmentsEqual(e.path, segments));
    if (entry) {
      return {
        found: true,
        keyStart: entry.keyStart,
        keyEnd: entry.keyEnd,
        valueStart: entry.valueStart,
        valueEnd: entry.valueEnd,
      };
    }
  }

  // 3. Subtable match (e.g. [mcp_servers.foo.env] exists when searching ['mcp_servers', 'foo'])
  const subSection = sections.find((s) => segmentsStartsWith(s.path, segments));
  if (subSection) {
    return {
      found: true,
      keyStart: subSection.keyStart,
      keyEnd: subSection.keyEnd,
      valueStart: subSection.headerStart,
      valueEnd: subSection.ownSectionEnd,
      headerLineEnd: subSection.headerLineEnd,
      ownSectionEnd: subSection.ownSectionEnd,
    };
  }

  // 4. Inline table inside parent key=value (e.g. [mcp_servers] \n foo = { command = "npx" })
  if (segments.length >= 2) {
    const parentSegments = segments.slice(0, -1);
    const targetKey = segments[segments.length - 1];
    const parentSpan = locateTomlSpan(text, parentSegments);
    if (
      parentSpan.found &&
      !parentSpan.isDottedKeyContainer &&
      parentSpan.valueStart !== undefined &&
      parentSpan.valueEnd !== undefined
    ) {
      const parentRaw = text.slice(parentSpan.valueStart, parentSpan.valueEnd);
      if (parentRaw.trimStart().startsWith('{')) {
        const braceStart = parentSpan.valueStart + parentRaw.indexOf('{');
        const entries = parseTomlInlineTableEntries(text, braceStart, parentSpan.valueEnd);
        const match = entries.find((e) => e.path.length === 1 && e.path[0] === targetKey);
        if (match) {
          return {
            found: true,
            keyStart: match.keyStart,
            keyEnd: match.keyEnd,
            valueStart: match.valueStart,
            valueEnd: match.valueEnd,
          };
        }
      }
    }
  }

  // 5. Dotted-key container match (e.g. mcp_servers.foo.command = "npx" when searching ['mcp_servers', 'foo'])
  for (const sec of sections) {
    if (sec.path.length >= segments.length || !segmentsStartsWith(segments, sec.path)) {
      continue;
    }
    const firstDotted = sec.entries.find(
      (e) => e.path.length > segments.length && segmentsStartsWith(e.path, segments)
    );
    if (firstDotted) {
      return {
        found: true,
        keyStart: firstDotted.keyStart,
        keyEnd: firstDotted.keyEnd,
        valueStart: firstDotted.valueStart,
        valueEnd: firstDotted.valueEnd,
        isDottedKeyContainer: true,
      };
    }
  }

  return { found: false };
}

export function listTomlArrayItems(
  text: string,
  arrStart: number,
  arrEnd: number
): JsoncArrayItemEntry[] {
  const items: JsoncArrayItemEntry[] = [];
  let i = arrStart;
  if (text[i] === '[') i += 1;
  const limit = Math.min(text.length, arrEnd);

  while (i < limit) {
    i = skipTomlTriviaAndNewlines(text, i);
    if (i >= limit || text[i] === ']') break;
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    const start = i;
    if (text[i] === '"') {
      const str = parseJsonStringToken(text, i, limit);
      items.push({
        raw: text.slice(start, str.end),
        stringValue: str.ok ? str.value : undefined,
        start,
        end: str.end,
      });
      i = str.end;
      continue;
    }
    if (text[i] === "'") {
      let j = i + 1;
      while (j < limit && text[j] !== "'" && text[j] !== '\n') j += 1;
      const end = j < limit && text[j] === "'" ? j + 1 : j;
      items.push({
        raw: text.slice(start, end),
        stringValue: j < limit ? text.slice(i + 1, j) : undefined,
        start,
        end,
      });
      i = end;
      continue;
    }
    while (i < limit && text[i] !== ',' && text[i] !== ']' && text[i] !== '#') i += 1;
    const raw = text.slice(start, i).trim();
    if (raw) {
      items.push({ raw, start, end: i });
    }
  }
  return items;
}

function extractTomlErrorLineAndCol(
  message: string,
  totalLines: number
): { lineOneBased: number; colOneBased: number } | undefined {
  // 1. Real smol-toml multi-line codeblock format:
  //    4:  command = "node"
  //    5:  broken_key = [1, 2,
  //                            ^
  const msgLines = message.split(/\r?\n/);
  let lastCodeLineNum: number | undefined;
  for (let i = 0; i < msgLines.length; i += 1) {
    const codeMatch = msgLines[i].match(/^(\d+\s*:\s{1,2})/);
    if (codeMatch) {
      const numMatch = codeMatch[1].match(/^(\d+)/);
      if (numMatch) {
        lastCodeLineNum = Number(numMatch[1]);
      }
    }
    const caretMatch = msgLines[i].match(/^(\s*)\^/);
    if (caretMatch && i > 0) {
      const prevMatch = msgLines[i - 1].match(/^(\d+\s*:\s{1,2})/);
      if (prevMatch) {
        const lineNumMatch = prevMatch[1].match(/^(\d+)/);
        if (lineNumMatch) {
          const lineOneBased = Number(lineNumMatch[1]);
          const caretOffset = caretMatch[1].length;
          const colZeroBased = Math.max(0, caretOffset - prevMatch[1].length);
          return { lineOneBased, colOneBased: colZeroBased + 1 };
        }
      }
    }
  }

  // smol-toml omits the error line & caret when the error occurs on an empty trailing line
  if (lastCodeLineNum !== undefined) {
    const lineOneBased = lastCodeLineNum < totalLines ? lastCodeLineNum + 1 : lastCodeLineNum;
    return { lineOneBased, colOneBased: 1 };
  }

  // 2. Fallback formats ("TOML parse error: 2:13: ..." or "line 2, col 13")
  const lineMatch =
    message.match(/TOML parse error:\s*(\d+)(?::(\d+))?:/i) ||
    message.match(/line\s+(\d+)(?:,\s*col(?:umn)?\s+(\d+))?/i);
  if (lineMatch) {
    return {
      lineOneBased: Number(lineMatch[1]),
      colOneBased: lineMatch[2] ? Number(lineMatch[2]) : 1,
    };
  }

  return undefined;
}

export function resolveDiagnosticRange(
  text: string,
  format: 'json' | 'jsonc' | 'toml',
  diag: Pick<DiagnosticItem, 'ruleId' | 'message' | 'jsonPointer'>
): TextRangeCoords {
  const lineStarts = buildLineIndex(text);

  if (diag.ruleId === 'CONFIG_PARSE_ERROR') {
    if (format === 'toml') {
      const parsedPos = extractTomlErrorLineAndCol(diag.message, lineStarts.length);
      if (parsedPos) {
        const line = Math.max(0, Math.min(parsedPos.lineOneBased - 1, lineStarts.length - 1));
        const lineStart = lineStarts[line];
        const nextLineStart = line + 1 < lineStarts.length ? lineStarts[line + 1] : text.length;
        let lineEnd = nextLineStart;
        if (lineEnd > lineStart && text[lineEnd - 1] === '\n') lineEnd -= 1;
        if (lineEnd > lineStart && text[lineEnd - 1] === '\r') lineEnd -= 1;
        const startOffset = Math.min(lineStart + Math.max(0, parsedPos.colOneBased - 1), lineEnd);
        const endOffset = startOffset < lineEnd ? Math.max(startOffset + 1, lineEnd) : lineEnd;
        return spanToRangeCoords(text, lineStarts, startOffset, endOffset);
      }
    } else {
      const offsetMatch = diag.message.match(/at offset (\d+)/i);
      const scannedOffset = offsetMatch ? Number(offsetMatch[1]) : scanJsoncFirstErrorOffset(text);
      if (scannedOffset !== undefined) {
        const start = Math.max(0, Math.min(scannedOffset, text.length));
        const end = Math.min(text.length, start + 1);
        return spanToRangeCoords(text, lineStarts, start, end);
      }
    }
    return spanToRangeCoords(text, lineStarts, 0, Math.min(text.length, 1));
  }

  if (diag.jsonPointer) {
    const segments = parseJsonPointer(diag.jsonPointer);
    const span = format === 'toml' ? locateTomlSpan(text, segments) : locateJsoncSpan(text, segments);
    if (span.found) {
      if (span.keyStart !== undefined && span.keyEnd !== undefined) {
        return spanToRangeCoords(text, lineStarts, span.keyStart, span.keyEnd);
      }
      if (span.valueStart !== undefined) {
        const valEnd = span.valueEnd ?? span.valueStart;
        const newlineIdx = text.indexOf('\n', span.valueStart);
        const end = newlineIdx !== -1 && newlineIdx < valEnd ? newlineIdx : valEnd;
        return spanToRangeCoords(text, lineStarts, span.valueStart, end);
      }
    }
  }

  return { startLine: 0, startChar: 0, endLine: 0, endChar: text.length > 0 ? 1 : 0 };
}
