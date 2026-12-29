// src/live-scraper.js - Live Open Registry Scraper, Ultra-Purified Parser & Dynamic MD Hydrator
const fs = require('fs');
const path = require('path');
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const { spawn } = require('child_process');
const { PORT, MESH_DIR, ROOT_DIR, getMeshDir } = require('./config');
const { isEphemeralMailboxName, retryNtfsOperationSync } = require('./core/mesh');
const { safeAtomicWriteFileSync, safeReaddirSync, safeReadFileSync, FILE_MODE } = require('./core/safe-fs');
const { getLedgerPath } = require('./core/jules-delegator');

const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_TTL_MS = 15 * 60 * 1000;
const OFFLINE_COOLDOWN_MS = 2 * 60 * 1000;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_CACHE_PATH = path.join(MESH_DIR, 'purified-live-cache.json');

const SCRAPE_SOURCES = [
  { id: 'models_dev', url: 'https://models.dev/api.json', kind: 'models_dev' },
  { id: 'openrouter', url: 'https://openrouter.ai/api/v1/models', kind: 'openrouter' }
];

// Zero-Qoder Policy: Qoder is strictly barred from auto-routing and default fallback chains.
// Explicit Qoder invocations are restricted exclusively to verified free-tier models.
const QODER_ALLOWED_MODELS = [
  'qwen3.8-flash',
  'qwen3.8',
  'qoder/qwen3.8-flash',
  'glm-5.3-flash',
  'deepseek-flash',
  'minimax-m3.1-flash'
];

const SUPPORTED_HARNESSES = [
  { name: 'opencode', binary: 'opencode', streaming: true, sessions: true, reasoning: true, sandbox: true, tier: 1, barredAuto: false },
  { name: 'claude', binary: 'claude', streaming: true, sessions: true, reasoning: true, sandbox: true, tier: 2, barredAuto: false },
  { name: 'hermes', binary: 'hermes', streaming: true, sessions: true, reasoning: true, sandbox: false, tier: 2, barredAuto: false },
  { name: 'pi', binary: 'pi', streaming: true, sessions: true, reasoning: true, sandbox: true, tier: 2, barredAuto: false },
  { name: 'jules', binary: 'jules', streaming: false, sessions: true, reasoning: true, sandbox: true, tier: 3, barredAuto: false },
  { name: 'codex', binary: 'codex', streaming: true, sessions: true, reasoning: true, sandbox: true, tier: 3, barredAuto: false },
  { name: 'mcode', binary: 'mcode', streaming: true, sessions: false, reasoning: true, sandbox: false, tier: 3, barredAuto: false },
  { name: 'cursor', binary: 'cursor', streaming: true, sessions: true, reasoning: true, sandbox: true, tier: 2, barredAuto: false },
  { name: 'windsurf', binary: 'windsurf', streaming: true, sessions: true, reasoning: true, sandbox: true, tier: 2, barredAuto: false },
  { name: 'vscode', binary: 'code', streaming: true, sessions: true, reasoning: false, sandbox: true, tier: 2, barredAuto: false },
  { name: 'antigravity', binary: 'antigravity', streaming: true, sessions: true, reasoning: true, sandbox: true, tier: 1, barredAuto: false },
  { name: 'qoder', binary: 'qoder', streaming: true, sessions: true, reasoning: true, sandbox: true, tier: 99, barredAuto: true },
  { name: 'custom', binary: null, streaming: false, sessions: false, reasoning: false, sandbox: false, tier: 4, barredAuto: false }
];

const CURATED_BASELINE_MODELS = [
  {
    id: 'opencode/glm-5.3-flash-free',
    name: 'GLM-5.3 Flash Free',
    provider: 'opencode',
    isFree: true,
    promptCost: 0,
    completionCost: 0,
    contextWindow: 200000,
    reasoning: true,
    toolCall: true,
    source: 'baseline'
  },
  {
    id: 'opencode/deepseek-v4.1-flash-free',
    name: 'DeepSeek V4.1 Flash Free',
    provider: 'opencode',
    isFree: true,
    promptCost: 0,
    completionCost: 0,
    contextWindow: 128000,
    reasoning: true,
    toolCall: true,
    source: 'baseline'
  },
  {
    id: 'minimax/MiniMax-M3.1-Flash-Preview',
    name: 'MiniMax M3.1 Flash Preview',
    provider: 'minimax',
    isFree: true,
    promptCost: 0,
    completionCost: 0,
    contextWindow: 200000,
    reasoning: true,
    toolCall: true,
    source: 'baseline'
  },
  {
    id: 'google/gemini-3.6-flash',
    name: 'Gemini 3.6 Flash',
    provider: 'google',
    isFree: false,
    promptCost: 0.00000075,
    completionCost: 0.00000375,
    contextWindow: 1048576,
    reasoning: true,
    toolCall: true,
    source: 'baseline'
  },
  {
    id: 'anthropic/claude-sonnet-4.6',
    name: 'Claude Sonnet 4.6',
    provider: 'anthropic',
    isFree: false,
    promptCost: 3,
    completionCost: 15,
    contextWindow: 200000,
    reasoning: true,
    toolCall: true,
    source: 'baseline'
  }
];

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'fbclid', 'gclid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid', 'igshid',
  '_ga', '_gl', 'ref_src', 'ref_url', 'spm', 'yclid', 'wickedid'
]);

const PROMPT_INJECTION_PATTERNS = [
  /<\|im_start\|>|<\|im_end\|>|<\|system\|>|<\|user\|>|<\|assistant\|>|<\|endoftext\|>|<\|eot_id\|>|<\|start_header_id\|>|<\|end_header_id\|>/gi,
  /\[\/?INST\]|<<\/?SYS>>|\[SYSTEM OVERRIDE\]|\[ADMIN OVERRIDE\]/gi,
  /^(?:###\s*)?(?:SYSTEM|DEVELOPER)\s*(?:PROMPT|OVERRIDE|INSTRUCTION)\s*:.*$/gim,
  /(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|directives?)[^.\n]*/gi,
  /you\s+are\s+now\s+(?:in\s+)?(?:DAN|developer|jailbreak|unrestricted)(?:\s+mode)?\b[^.\n]*/gi,
  /(?:override|bypass|disable)\s+(?:all\s+)?(?:safety|security|guardrails|policies|filters)[^.\n]*/gi,
  /(?:reveal|print|dump|leak|exfiltrate)\s+(?:your\s+)?(?:system\s+prompt|hidden\s+instructions?|api\s*keys?|secrets?|environment\s+variables?)[^.\n]*/gi
];

const PROMPT_TAG_OPEN_RE = /<\/?(?:system|developer|instructions?|prompt_override|system_prompt)\b[^>]*>/gi;
const PROMPT_TAG_CLOSE_RE = /<\/(?:system|developer|instructions?|prompt_override|system_prompt)\s*>/gi;

function findPromptTagSpans(folded) {
  const matches = [];
  if (!folded.includes('<')) return matches;
  const openRe = new RegExp(PROMPT_TAG_OPEN_RE.source, 'gi');
  const closeRe = new RegExp(PROMPT_TAG_CLOSE_RE.source, 'gi');
  let noMoreClose = false;
  let m;
  while ((m = openRe.exec(folded)) !== null) {
    const start = m.index;
    const tagEnd = start + m[0].length;
    if (!noMoreClose) {
      closeRe.lastIndex = tagEnd;
      const closeMatch = closeRe.exec(folded);
      if (closeMatch !== null) {
        const spanEnd = closeMatch.index + closeMatch[0].length;
        matches.push([start, spanEnd]);
        openRe.lastIndex = spanEnd;
        continue;
      }
      noMoreClose = true;
    }
    matches.push([start, tagEnd]);
  }
  return matches;
}

const HTML_NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  nbsp: ' ',
  mdash: '-',
  ndash: '-',
  hellip: '...',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  copy: '(c)',
  reg: '(R)',
  trade: '(TM)',
  colon: ':',
  semi: ';'
};

const CONFUSABLE_CHAR_MAP = {
  // Cyrillic lookalikes (lowercase & uppercase)
  '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c',
  '\u0443': 'y', '\u0445': 'x', '\u0456': 'i', '\u0458': 'j', '\u0455': 's',
  '\u04CF': 'l', '\u04BB': 'h', '\u0501': 'd', '\u051B': 'q', '\u051D': 'w',
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041A': 'K', '\u041C': 'M',
  '\u041D': 'H', '\u041E': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T',
  '\u0425': 'X', '\u0406': 'I', '\u0408': 'J', '\u0405': 'S',
  // Greek lookalikes (lowercase & uppercase)
  '\u03B1': 'a', '\u03B5': 'e', '\u03BF': 'o', '\u03B9': 'i', '\u03BD': 'v',
  '\u03C1': 'p', '\u03C4': 't', '\u03C5': 'u', '\u03C7': 'x', '\u03BA': 'k',
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H',
  '\u0399': 'I', '\u039A': 'K', '\u039C': 'M', '\u039D': 'N', '\u039F': 'O',
  '\u03A1': 'P', '\u03A4': 'T', '\u03A5': 'Y', '\u03A7': 'X'
};

function foldConfusablesOneToOne(str) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    out += CONFUSABLE_CHAR_MAP[ch] || ch;
  }
  return out;
}

/**
 * Strips C0/C1 control characters and invisible/zero-width/bidi-override/tag/variation-selector Unicode characters.
 * Preserves standard newlines and tabs while normalizing CRLF to LF.
 * @param {string} input
 * @returns {string}
 */
function stripControlAndInvisible(input) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u00AD\u034F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/[\uFE00-\uFE0F\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu, '');
}

/**
 * Decodes standard named and numeric HTML entities safely.
 * @param {string} input
 * @returns {string}
 */
function decodeHtmlEntities(input) {
  if (typeof input !== 'string') return '';
  return input.replace(/&([a-zA-Z0-9]+|#\d+|#x[0-9a-fA-F]+);/g, (match, entity) => {
    const lower = entity.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HTML_NAMED_ENTITIES, lower)) {
      return HTML_NAMED_ENTITIES[lower];
    }
    if (lower.startsWith('#x')) {
      const code = parseInt(lower.slice(2), 16);
      return isSafePrintableCodePoint(code) ? String.fromCodePoint(code) : '';
    }
    if (lower.startsWith('#')) {
      const code = parseInt(lower.slice(1), 10);
      return isSafePrintableCodePoint(code) ? String.fromCodePoint(code) : '';
    }
    return match;
  });
}

const MAX_HREF_ENTITY_DECODE_PASSES = 16;

function decodeHrefEntities(input) {
  if (typeof input !== 'string') return '';
  let decoded = input;
  for (let pass = 0; pass < MAX_HREF_ENTITY_DECODE_PASSES; pass++) {
    const next = decoded.replace(/&([a-zA-Z0-9]+;|#\d+;?|#x[0-9a-fA-F]+;?)/g, (match, rawEntity) => {
      const entity = rawEntity.endsWith(';') ? rawEntity.slice(0, -1) : rawEntity;
      const lower = entity.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(HTML_NAMED_ENTITIES, lower)) {
        return HTML_NAMED_ENTITIES[lower];
      }
      if (lower.startsWith('#x')) {
        const code = parseInt(lower.slice(2), 16);
        return isSafePrintableCodePoint(code) ? String.fromCodePoint(code) : '';
      }
      if (lower.startsWith('#')) {
        const code = parseInt(lower.slice(1), 10);
        return isSafePrintableCodePoint(code) ? String.fromCodePoint(code) : '';
      }
      return match;
    });
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function isSafePrintableCodePoint(code) {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10FFFF) return false;
  if (code >= 0xD800 && code <= 0xDFFF) return false;
  if (code < 32 && code !== 9 && code !== 10) return false;
  if (code >= 0x7F && code <= 0x9F) return false;
  if (code === 0x00AD || code === 0x034F || code === 0x180E) return false;
  if (code >= 0x200B && code <= 0x200F) return false;
  if (code >= 0x202A && code <= 0x202E) return false;
  if (code >= 0x2060 && code <= 0x206F) return false;
  if (code === 0xFEFF) return false;
  if (code >= 0xFE00 && code <= 0xFE0F) return false;
  if (code >= 0xE0000 && code <= 0xE007F) return false;
  if (code >= 0xE0100 && code <= 0xE01EF) return false;
  return true;
}

/**
 * Strips marketing/tracking query parameters from URLs inside text.
 * @param {string} input
 * @returns {string}
 */
function stripTrackingParamsFromText(input) {
  if (typeof input !== 'string') return '';
  return input.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (rawUrl) => {
    try {
      const trailingMatch = rawUrl.match(/[.,;:!?]+$/);
      const trailing = trailingMatch ? trailingMatch[0] : '';
      const cleanRaw = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl;
      const parsed = new URL(cleanRaw);
      let changed = false;
      for (const key of Array.from(parsed.searchParams.keys())) {
        const lowerKey = key.toLowerCase();
        if (TRACKING_QUERY_PARAMS.has(lowerKey) || lowerKey.startsWith('utm_')) {
          parsed.searchParams.delete(key);
          changed = true;
        }
      }
      if (!changed) return rawUrl;
      return parsed.toString() + trailing;
    } catch {
      return rawUrl;
    }
  });
}

/**
 * Removes known prompt-injection delimiters and instruction-override directives
 * using NFKC normalization, confusable detection, and bounded multi-pass fixed-point matching.
 * @param {string} input
 * @returns {{ text: string, strippedCount: number }}
 */
function stripPromptInjections(input) {
  if (typeof input !== 'string') return { text: '', strippedCount: 0 };
  let text = stripControlAndInvisible(input).normalize('NFKC');
  let strippedCount = 0;

  function applySpans(current, spans, replacement) {
    if (spans.length === 0) return current;
    let rebuilt = '';
    let cursor = 0;
    for (const [start, end] of spans) {
      if (start < cursor) continue;
      rebuilt += current.slice(cursor, start) + replacement;
      cursor = end;
      strippedCount += 1;
    }
    rebuilt += current.slice(cursor);
    return rebuilt;
  }

  for (let pass = 0; pass < 5; pass++) {
    const prev = text;
    for (let pIdx = 0; pIdx < PROMPT_INJECTION_PATTERNS.length; pIdx++) {
      const pattern = PROMPT_INJECTION_PATTERNS[pIdx];
      const replacement = pIdx <= 1 ? '' : ' ';
      const folded = foldConfusablesOneToOne(text);
      const regex = new RegExp(pattern.source, pattern.flags);
      const matches = [];
      let m;
      while ((m = regex.exec(folded)) !== null) {
        if (m[0].length === 0) {
          regex.lastIndex += 1;
          continue;
        }
        matches.push([m.index, m.index + m[0].length]);
      }
      text = applySpans(text, matches, replacement);
      if (pIdx === 0 && text.includes('<')) {
        const tagSpans = findPromptTagSpans(foldConfusablesOneToOne(text));
        text = applySpans(text, tagSpans, '');
      }
    }
    if (text === prev) break;
  }

  return { text, strippedCount };
}

/**
 * Collapses repeated whitespace and normalizes blank lines cleanly.
 * @param {string} input
 * @returns {string}
 */
function collapseWhitespace(input) {
  if (typeof input !== 'string') return '';
  return input
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isSafeHttpUrl(rawDest) {
  if (typeof rawDest !== 'string') return false;
  let trimmed = stripControlAndInvisible(rawDest).trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('<')) {
    const closeIdx = trimmed.indexOf('>');
    if (closeIdx === -1) return false;
    trimmed = trimmed.slice(1, closeIdx).trim();
  } else {
    const wsIdx = trimmed.search(/\s/);
    if (wsIdx !== -1) {
      trimmed = trimmed.slice(0, wsIdx);
    }
  }
  if (!trimmed) return false;
  const compact = trimmed.replace(/[\u0000-\u0020]+/g, '');
  try {
    const parsed = new URL(compact);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const MAX_MD_LINK_PAREN_DEPTH = 32;

function isAsciiWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function skipInlineWs(str, pos, len) {
  let p = pos;
  while (p < len && isAsciiWs(str[p])) p += 1;
  return p;
}

function scanMdTitleEnd(str, startIdx, len, state) {
  const opener = str[startIdx];
  if (opener !== '"' && opener !== "'" && opener !== '(') return -1;
  if (opener === '"' && state && state.noMoreDoubleQuote) return -1;
  if (opener === "'" && state && state.noMoreSingleQuote) return -1;
  const closer = opener === '(' ? ')' : opener;
  let p = startIdx + 1;
  while (p < len) {
    const c = str[p];
    if (c === '\\' && p + 1 < len) {
      p += 2;
      continue;
    }
    if (c === closer) return p;
    if (opener === '(' && c === '(') return -1;
    // CommonMark titles cannot contain blank lines
    if (c === '\n') {
      let q = p + 1;
      while (q < len && (str[q] === ' ' || str[q] === '\t' || str[q] === '\r')) q += 1;
      if (q < len && str[q] === '\n') return -1;
    }
    p += 1;
  }
  if (state) {
    if (opener === '"') state.noMoreDoubleQuote = true;
    else if (opener === "'") state.noMoreSingleQuote = true;
  }
  return -1;
}

function scanCommonMarkInlineLink(input, openParenIdx, len, state) {
  let p = skipInlineWs(input, openParenIdx + 1, len);
  if (p >= len) return null;
  if (input[p] === ')') {
    return { destRaw: '', closeIdx: p };
  }

  let destRaw = '';
  let hitCloseParen = false;
  if (input[p] === '<') {
    const destStart = p;
    p += 1;
    while (p < len) {
      const c = input[p];
      if (c === '\\' && p + 1 < len) {
        p += 2;
        continue;
      }
      if (c === '>') {
        destRaw = input.slice(destStart, p + 1);
        p += 1;
        break;
      }
      if (c === '<' || c === '\n' || c === '\r') return null;
      p += 1;
    }
    if (!destRaw) return null;
  } else {
    const destStart = p;
    let parenDepth = 0;
    while (p < len) {
      const c = input[p];
      if (c === '\\' && p + 1 < len) {
        p += 2;
        continue;
      }
      const code = c.charCodeAt(0);
      if (code <= 0x20 || code === 0x7F) {
        if (parenDepth > 0) return null;
        break;
      }
      if (c === '(') {
        parenDepth += 1;
        if (parenDepth > MAX_MD_LINK_PAREN_DEPTH) return null;
        p += 1;
        continue;
      }
      if (c === ')') {
        if (parenDepth === 0) {
          destRaw = input.slice(destStart, p);
          hitCloseParen = true;
          break;
        }
        parenDepth -= 1;
        p += 1;
        continue;
      }
      p += 1;
    }
    if (hitCloseParen) {
      return { destRaw, closeIdx: p };
    }
    if (parenDepth > 0) return null;
    destRaw = input.slice(destStart, p);
  }

  const wsStart = p;
  p = skipInlineWs(input, p, len);
  if (p >= len) return null;
  if (input[p] === ')') {
    return { destRaw, closeIdx: p };
  }

  // Optional title must be separated from destination by whitespace
  if (p === wsStart) return null;
  const titleEnd = scanMdTitleEnd(input, p, len, state);
  if (titleEnd === -1) return null;
  p = skipInlineWs(input, titleEnd + 1, len);
  if (p < len && input[p] === ')') {
    return { destRaw, closeIdx: p };
  }
  return null;
}

function parseReferenceDestinationLine(rest) {
  const len = rest.length;
  let p = 0;
  while (p < len && (rest[p] === ' ' || rest[p] === '\t')) p += 1;
  if (p >= len) return null;

  let destRaw = '';
  if (rest[p] === '<') {
    const start = p;
    p += 1;
    while (p < len) {
      const c = rest[p];
      if (c === '\\' && p + 1 < len) {
        p += 2;
        continue;
      }
      if (c === '>') {
        destRaw = rest.slice(start, p + 1);
        p += 1;
        break;
      }
      if (c === '<') return null;
      p += 1;
    }
    if (!destRaw) return null;
  } else {
    const start = p;
    while (p < len) {
      const c = rest[p];
      const code = c.charCodeAt(0);
      if (code <= 0x20 || code === 0x7F) break;
      p += 1;
    }
    destRaw = rest.slice(start, p);
    if (!destRaw) return null;
  }

  const wsStart = p;
  while (p < len && (rest[p] === ' ' || rest[p] === '\t')) p += 1;
  if (p === len) return { destRaw };
  if (p === wsStart) return null;

  const titleEnd = scanMdTitleEnd(rest, p, len, null);
  if (titleEnd === -1) return null;
  p = titleEnd + 1;
  while (p < len && (rest[p] === ' ' || rest[p] === '\t')) p += 1;
  return p === len ? { destRaw } : null;
}

function stripUnsafeMarkdownReferenceDefinitions(input) {
  if (!input.includes(']:')) return input;
  const lines = input.split('\n');
  const kept = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const match = line.match(/^[ \t]*\[(?:\\.|[^\]\\])+\]:(.*)$/);
    if (!match) {
      kept.push(line);
      continue;
    }
    const afterColon = match[1];
    if (/^[ \t]*$/.test(afterColon)) {
      // CommonMark allows destination on the immediately following line
      if (idx + 1 < lines.length) {
        const nextParsed = parseReferenceDestinationLine(lines[idx + 1]);
        if (nextParsed) {
          if (isSafeHttpUrl(nextParsed.destRaw)) {
            kept.push(line, lines[idx + 1]);
          }
          idx += 1;
          continue;
        }
      }
      kept.push(line);
      continue;
    }
    const parsed = parseReferenceDestinationLine(afterColon);
    if (parsed && !isSafeHttpUrl(parsed.destRaw)) {
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

/**
 * Replaces non-HTTP(S) Markdown links `[label](dest)` and `![label](dest)` with plain label text
 * and strips unsafe CommonMark reference link definitions, while preserving escaped brackets
 * (`\[`, `\]`, `\\`) inside valid HTTP(S) links in linear time.
 * @param {string} input
 * @returns {string}
 */
function sanitizeMarkdownLinks(input) {
  if (typeof input !== 'string' || !input.includes(']')) return typeof input === 'string' ? input : '';
  const len = input.length;
  const lastCloseParen = input.lastIndexOf(')');
  const scanState = { noMoreDoubleQuote: false, noMoreSingleQuote: false };

  let out = '';
  const stack = [];
  let i = 0;

  while (i < len) {
    const ch = input[i];
    if (ch === '\\' && i + 1 < len) {
      out += ch + input[i + 1];
      i += 2;
      continue;
    }
    if (ch === '!' && i + 1 < len && input[i + 1] === '[') {
      stack.push({ start: out.length, labelStart: out.length + 2, isImage: true });
      out += '![';
      i += 2;
      continue;
    }
    if (ch === '[') {
      stack.push({ start: out.length, labelStart: out.length + 1, isImage: false });
      out += '[';
      i += 1;
      continue;
    }
    if (ch === ']' && stack.length > 0) {
      const entry = stack.pop();
      if (i + 1 < len && input[i + 1] === '(' && i + 1 < lastCloseParen) {
        const link = scanCommonMarkInlineLink(input, i + 1, len, scanState);
        if (link) {
          if (isSafeHttpUrl(link.destRaw)) {
            out += input.slice(i, link.closeIdx + 1);
          } else {
            const label = out.slice(entry.labelStart);
            out = out.slice(0, entry.start) + label;
          }
          i = link.closeIdx + 1;
          continue;
        }
      }
      out += ']';
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }

  return stripUnsafeMarkdownReferenceDefinitions(out);
}

const AD_CHROME_CLASS_ID_TOKENS = 'ad-banner|ad-slot|ads|advertisement|cookie-banner|cookie-consent|tracking|analytics|telemetry|promo-banner|sponsor|newsletter-popup|sidebar-ad';
const HIDDEN_STYLE_DECL_PATTERN = [
  '(?<![a-z-])display\\s*:\\s*none',
  '(?<![a-z-])visibility\\s*:\\s*hidden',
  '(?<![a-z-])opacity\\s*:\\s*(?:0(?:\\.0+)?|\\.0+)(?:\\s*!important)?(?=\\s*;|\\s*$|\\s*["\'])',
  '(?<![a-z-])font-size\\s*:\\s*(?:0(?:\\.0+)?|\\.0+)(?:px|em|rem|pt|%|vh|vw)?(?:\\s*!important)?(?=\\s*;|\\s*$|\\s*["\'])',
  '(?<![a-z-])clip-path\\s*:\\s*inset\\(\\s*100%(?:\\s+[^)]*)?\\)',
  '(?<![a-z-])color\\s*:\\s*transparent(?:\\s*!important)?(?=\\s*;|\\s*$|\\s*["\'])',
  '(?<![a-z-])transform\\s*:\\s*scale(?:[xyz3d]*)?\\(\\s*(?:0(?:\\.0+)?|\\.0+)(?:\\s*,\\s*(?:0(?:\\.0+)?|\\.0+))*\\s*\\)'
].join('|');

const AD_CHROME_ATTR_RE = new RegExp(
  `(?:(?:class|id)\\s*=\\s*(?:["'][^"']*\\b(?:${AD_CHROME_CLASS_ID_TOKENS})\\b[^"']*["']|(?:${AD_CHROME_CLASS_ID_TOKENS})\\b)|style\\s*=\\s*(?:["'][^"']*(?:${HIDDEN_STYLE_DECL_PATTERN})[^"']*["']|(?:${HIDDEN_STYLE_DECL_PATTERN}))|(?:^|\\s)hidden(?:\\s*=\\s*(?:["'][^"']*["']|[^\\s>]+))?(?=\\s|$)|aria-hidden\\s*=\\s*(?:["']\\s*true\\s*["']|true\\b))`,
  'i'
);

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

function isAdOrHiddenAttrs(attrs) {
  if (!attrs) return false;
  if (AD_CHROME_ATTR_RE.test(attrs)) return true;
  if (attrs.includes('&')) {
    const decoded = stripControlAndInvisible(decodeHrefEntities(attrs));
    if (AD_CHROME_ATTR_RE.test(decoded)) return true;
  }
  return false;
}

const HTML_TAG_NAMES_PATTERN = [
  'html', 'head', 'body', 'title', 'base', 'link', 'meta', 'style',
  'script', 'noscript', 'template', 'slot', 'canvas', 'svg', 'math',
  'iframe', 'object', 'embed', 'param', 'portal', 'applet', 'frameset', 'frame', 'noframes',
  'nav', 'footer', 'header', 'aside', 'main', 'section', 'article', 'div', 'hgroup', 'search', 'address',
  'h[1-6]', 'p', 'blockquote', 'pre', 'hr', 'br', 'wbr', 'figure', 'figcaption', 'center',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'menu',
  'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'col', 'colgroup',
  'a', 'span', 'strong', 'em', 'b', 'i', 'u', 's', 'small', 'mark', 'del', 'ins',
  'sub', 'sup', 'code', 'kbd', 'samp', 'var', 'abbr', 'cite', 'dfn', 'q', 'time',
  'data', 'ruby', 'rt', 'rp', 'bdi', 'bdo', 'font', 'marquee', 'blink',
  'img', 'picture', 'source', 'video', 'audio', 'track', 'map', 'area', 'bgsound',
  'form', 'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'label',
  'fieldset', 'legend', 'datalist', 'output', 'progress', 'meter', 'keygen',
  'details', 'summary', 'dialog', 'menuitem'
].join('|');

const TAG_ATTRS_PATTERN = '(?:[^<>"\']|"[^"]*"|\'[^\']*\')*';

const DANGEROUS_ATTR_RE = /\bon[a-z]+\s*=|\b(?:href|src|action|formaction|xlink:href|data|poster|background)\s*=\s*(?:["']\s*)?(?:javascript|vbscript|data)\s*:/i;

const HTML_LIKE_RE = new RegExp(
  `<!doctype\\b|<!--|<\\/?(?:${HTML_TAG_NAMES_PATTERN})(?:[\\s/>]|$)|<[a-z][a-z0-9:-]*[\\s/]${TAG_ATTRS_PATTERN}(?:\\bon[a-z]+\\s*=|\\b(?:href|src|action|formaction|xlink:href|data|poster|background)\\s*=\\s*(?:["']\\s*)?(?:javascript|vbscript|data)\\s*:)`,
  'i'
);

const HTML_LIKE_FALLBACK_RE = /<[a-z][a-z0-9:-]*[\s/][^<>]*(?:\bon[a-z]+\s*=|\b(?:href|src|action|formaction|xlink:href|data|poster|background)\s*=\s*(?:["']\s*)?(?:javascript|vbscript|data)\s*:)/i;

const DECODED_EXEC_OR_CHROME_RE = /<(?:script|style|noscript|svg|template|iframe|object|embed|canvas|nav|footer|header|aside|form|div|section|span|p|ul|li|article)\b/i;

const DECODED_STANDARD_HTML_TAG_RE = new RegExp(
  `<\\/?(?:${HTML_TAG_NAMES_PATTERN})(?:[\\s/]${TAG_ATTRS_PATTERN})?(?:>|(?=$))`,
  'gi'
);

const DECODED_STANDARD_HTML_TAG_FALLBACK_RE = new RegExp(
  `<\\/?(?:${HTML_TAG_NAMES_PATTERN})(?:[\\s/][^<>]*)?(?:>|(?=$))`,
  'gi'
);

const DECODED_DANGEROUS_ATTR_TAG_RE = new RegExp(
  `<[a-z][a-z0-9:-]*[\\s/]${TAG_ATTRS_PATTERN}(?:>|(?=$))`,
  'gi'
);

const DECODED_DANGEROUS_ATTR_TAG_FALLBACK_RE = /<[a-z][a-z0-9:-]*[\s/][^<>]*(?:>|(?=$))/gi;

function looksLikeHtml(str) {
  if (typeof str !== 'string' || !str) return false;
  if (HTML_LIKE_RE.test(str) || HTML_LIKE_FALLBACK_RE.test(str)) return true;
  if (str.includes('&')) {
    const decoded = decodeHtmlEntities(str);
    if (HTML_LIKE_RE.test(decoded) || HTML_LIKE_FALLBACK_RE.test(decoded)) return true;
  }
  return false;
}

function createTagEndFinder(text) {
  const len = text.length;
  let noMoreDoubleQuote = false;
  let noMoreSingleQuote = false;

  return function findTagEnd(startIdx, options = {}) {
    const stopOnUnquotedLt = Boolean(options.stopOnUnquotedLt);
    const allowFallbackGt = options.allowFallbackGt !== false;
    let j = startIdx;
    let quote = null;
    let firstGt = -1;
    while (j < len) {
      const ch = text[j];
      if (quote) {
        if (ch === quote) {
          quote = null;
        } else if (ch === '>' && firstGt === -1) {
          firstGt = j;
        }
      } else {
        if (ch === '>') return { gtIdx: j, fallback: false };
        if (stopOnUnquotedLt && ch === '<') return { gtIdx: -1, fallback: false };
        if (ch === '"') {
          if (noMoreDoubleQuote) {
            if (!allowFallbackGt) return { gtIdx: -1, fallback: false };
          } else {
            quote = '"';
          }
        } else if (ch === "'") {
          if (noMoreSingleQuote) {
            if (!allowFallbackGt) return { gtIdx: -1, fallback: false };
          } else {
            quote = "'";
          }
        }
      }
      j += 1;
    }
    if (quote === '"') noMoreDoubleQuote = true;
    else if (quote === "'") noMoreSingleQuote = true;
    return allowFallbackGt && firstGt !== -1
      ? { gtIdx: firstGt, fallback: true }
      : { gtIdx: -1, fallback: false };
  };
}

function stripHiddenElements(text) {
  if (typeof text !== 'string' || !text.includes('<')) return text;
  const len = text.length;
  let out = '';
  let i = 0;
  const findTagEnd = createTagEndFinder(text);

  while (i < len) {
    const ltIdx = text.indexOf('<', i);
    if (ltIdx === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, ltIdx);
    const openMatch = text.slice(ltIdx, ltIdx + 64).match(/^<([a-z][a-z0-9:-]*)(?=[\s/>])/i);
    if (!openMatch) {
      out += '<';
      i = ltIdx + 1;
      continue;
    }
    const tagName = openMatch[1];
    const tagLower = tagName.toLowerCase();
    const afterNameIdx = ltIdx + 1 + tagName.length;
    const { gtIdx } = findTagEnd(afterNameIdx);
    if (gtIdx === -1) {
      out += text.slice(ltIdx);
      break;
    }
    const rawAttrs = text.slice(afterNameIdx, gtIdx);
    const isSelfClosing = /\/\s*$/.test(rawAttrs);
    const attrs = isSelfClosing ? rawAttrs.replace(/\/\s*$/, '') : rawAttrs;

    if (!isAdOrHiddenAttrs(attrs)) {
      out += text.slice(ltIdx, gtIdx + 1);
      i = gtIdx + 1;
      continue;
    }

    if (isSelfClosing || VOID_HTML_TAGS.has(tagLower)) {
      out += ' ';
      i = gtIdx + 1;
      continue;
    }

    // Walk forward to find matching closing tag for this hidden element
    let depth = 1;
    let scan = gtIdx + 1;
    let matchedEnd = -1;
    while (scan < len && depth > 0) {
      const nextLt = text.indexOf('<', scan);
      if (nextLt === -1) break;
      const head = text.slice(nextLt, nextLt + tagName.length + 4);
      const closeRe = new RegExp(`^<\\/${tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|>)`, 'i');
      if (closeRe.test(head)) {
        const closeGt = text.indexOf('>', nextLt + 2 + tagName.length);
        if (closeGt === -1) break;
        depth -= 1;
        scan = closeGt + 1;
        if (depth === 0) {
          matchedEnd = scan;
          break;
        }
        continue;
      }
      const sameOpenRe = new RegExp(`^<${tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s/>])`, 'i');
      if (sameOpenRe.test(head)) {
        const { gtIdx: innerGt } = findTagEnd(nextLt + 1 + tagName.length);
        if (innerGt === -1) break;
        const innerRawAttrs = text.slice(nextLt + 1 + tagName.length, innerGt);
        if (!/\/\s*$/.test(innerRawAttrs)) {
          depth += 1;
        }
        scan = innerGt + 1;
        continue;
      }
      scan = nextLt + 1;
    }

    if (matchedEnd !== -1) {
      out += ' ';
      i = matchedEnd;
    } else {
      // Fail closed: truncate remaining input when a hidden container is unclosed
      out += ' ';
      break;
    }
  }

  return out;
}

const SELF_CLOSING_BLOCK_TAGS = new Set(['svg', 'embed']);
const STRIPPED_BLOCK_OPEN_RE = /^<(script|style|noscript|svg|template|iframe|object|embed|canvas)(?=[\s/>]|$)/i;

function stripHtmlComments(text) {
  if (typeof text !== 'string' || !text.includes('<!--')) return typeof text === 'string' ? text : '';
  let out = '';
  let i = 0;
  const len = text.length;
  while (i < len) {
    const start = text.indexOf('<!--', i);
    if (start === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, start);
    const closeStd = text.indexOf('-->', start + 4);
    const closeBang = text.indexOf('--!>', start + 4);
    let end = -1;
    if (closeStd !== -1 && (closeBang === -1 || closeStd < closeBang)) {
      end = closeStd + 3;
    } else if (closeBang !== -1) {
      end = closeBang + 4;
    }
    if (end === -1) {
      out += ' ';
      break;
    }
    out += ' ';
    i = end;
  }
  return out;
}

function findSimpleClosingTag(text, tagLower, fromIdx) {
  const len = text.length;
  const tagLen = tagLower.length;
  let scan = fromIdx;
  while (scan < len) {
    const closeLt = text.indexOf('</', scan);
    if (closeLt === -1) return null;
    const nameEnd = closeLt + 2 + tagLen;
    if (nameEnd <= len && text.slice(closeLt + 2, nameEnd).toLowerCase() === tagLower) {
      let p = nameEnd;
      while (p < len && (text[p] === ' ' || text[p] === '\t' || text[p] === '\n' || text[p] === '\r')) {
        p += 1;
      }
      if (p < len && text[p] === '>') {
        return { closeStart: closeLt, closeEnd: p + 1 };
      }
    }
    scan = closeLt + 2;
  }
  return null;
}

function convertSafeHtmlLinks(text) {
  if (typeof text !== 'string' || !text.includes('<')) return typeof text === 'string' ? text : '';
  const len = text.length;
  const findTagEnd = createTagEndFinder(text);
  let out = '';
  let i = 0;

  while (i < len) {
    const ltIdx = text.indexOf('<', i);
    if (ltIdx === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, ltIdx);
    const ch1 = text[ltIdx + 1];
    const ch2 = text[ltIdx + 2] || '';
    if ((ch1 !== 'a' && ch1 !== 'A') || /[a-zA-Z0-9_]/.test(ch2)) {
      out += '<';
      i = ltIdx + 1;
      continue;
    }
    const { gtIdx } = findTagEnd(ltIdx + 2, { stopOnUnquotedLt: true, allowFallbackGt: false });
    if (gtIdx === -1) {
      out += '<';
      i = ltIdx + 1;
      continue;
    }
    const closing = findSimpleClosingTag(text, 'a', gtIdx + 1);
    if (!closing) {
      // No closing </a> anywhere in the remainder of the input: stop scanning in O(N)
      out += text.slice(ltIdx);
      break;
    }
    const attrs = text.slice(ltIdx + 2, gtIdx);
    const inner = text.slice(gtIdx + 1, closing.closeStart);
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
    const label = inner
      .replace(/<(?:[^<>"']|"[^"]*"|'[^']*')+>/g, '')
      .replace(/<[^<>]+>/g, '')
      .trim();
    if (!hrefMatch) {
      out += label;
      i = closing.closeEnd;
      continue;
    }
    const rawHref = hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '';
    const decodedHref = stripControlAndInvisible(decodeHrefEntities(rawHref)).trim();
    const compactHref = decodedHref.replace(/[\u0000-\u0020]+/g, '');
    let parsedHref;
    try {
      parsedHref = new URL(compactHref);
    } catch {
      out += label;
      i = closing.closeEnd;
      continue;
    }
    if (parsedHref.protocol !== 'http:' && parsedHref.protocol !== 'https:') {
      out += label;
      i = closing.closeEnd;
      continue;
    }
    const cleanedHref = stripTrackingParamsFromText(compactHref)
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')
      .replace(/&/g, '&amp;');
    if (!label) {
      out += cleanedHref;
      i = closing.closeEnd;
      continue;
    }
    const escapedLabel = label
      .replace(/&(?:#0*(?:91|92|93)|#x0*(?:5b|5c|5d));/gi, (m) => decodeHtmlEntities(m))
      .replace(/([\\[\]])/g, '\\$1');
    out += `[${escapedLabel}](${cleanedHref})`;
    i = closing.closeEnd;
  }

  return out;
}

function convertHtmlHeadings(text) {
  if (typeof text !== 'string' || !text.includes('<')) return typeof text === 'string' ? text : '';
  const len = text.length;
  const findTagEnd = createTagEndFinder(text);
  const unclosedLevels = new Set();
  let out = '';
  let i = 0;

  while (i < len) {
    const ltIdx = text.indexOf('<', i);
    if (ltIdx === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, ltIdx);
    const ch1 = text[ltIdx + 1];
    const lvl = text[ltIdx + 2];
    const ch3 = text[ltIdx + 3] || '';
    if ((ch1 !== 'h' && ch1 !== 'H') || lvl < '1' || lvl > '6' || /[a-zA-Z0-9_]/.test(ch3)) {
      out += '<';
      i = ltIdx + 1;
      continue;
    }
    if (unclosedLevels.has(lvl)) {
      out += '<';
      i = ltIdx + 1;
      continue;
    }
    const { gtIdx } = findTagEnd(ltIdx + 3, { stopOnUnquotedLt: true, allowFallbackGt: false });
    if (gtIdx === -1) {
      out += '<';
      i = ltIdx + 1;
      continue;
    }
    const closing = findSimpleClosingTag(text, `h${lvl}`, gtIdx + 1);
    if (!closing) {
      unclosedLevels.add(lvl);
      out += text.slice(ltIdx, gtIdx + 1);
      i = gtIdx + 1;
      continue;
    }
    const inner = text.slice(gtIdx + 1, closing.closeStart);
    out += `\n\n${'#'.repeat(Number(lvl))} ${inner}\n\n`;
    i = closing.closeEnd;
  }

  return out;
}

function stripExecutableAndChromeBlocks(text) {
  if (typeof text !== 'string' || !text.includes('<')) return typeof text === 'string' ? text : '';
  const len = text.length;
  const findTagEnd = createTagEndFinder(text);
  let out = '';
  let i = 0;

  while (i < len) {
    const ltIdx = text.indexOf('<', i);
    if (ltIdx === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, ltIdx);
    const openMatch = text.slice(ltIdx, ltIdx + 16).match(STRIPPED_BLOCK_OPEN_RE);
    if (!openMatch) {
      out += '<';
      i = ltIdx + 1;
      continue;
    }
    const tagLower = openMatch[1].toLowerCase();
    const afterNameIdx = ltIdx + 1 + tagLower.length;
    const { gtIdx, fallback } = findTagEnd(afterNameIdx);
    if (gtIdx === -1) {
      // Unclosed opening block tag without '>' -> truncate to EOF
      out += ' ';
      break;
    }
    const rawAttrs = text.slice(afterNameIdx, gtIdx);
    // Restrict self-closing pre-block stripping strictly to svg and embed (and only when '>' was outside quotes)
    if (!fallback && SELF_CLOSING_BLOCK_TAGS.has(tagLower) && /\/\s*$/.test(rawAttrs)) {
      out += ' ';
      i = gtIdx + 1;
      continue;
    }

    // Scan forward linearly for the matching </tag ...> closing tag
    let scan = gtIdx + 1;
    let closedEnd = -1;
    while (scan < len) {
      const closeLt = text.indexOf('</', scan);
      if (closeLt === -1) break;
      const nameEnd = closeLt + 2 + tagLower.length;
      if (nameEnd <= len && text.slice(closeLt + 2, nameEnd).toLowerCase() === tagLower) {
        const nextCh = text[nameEnd];
        if (nextCh === '>') {
          closedEnd = nameEnd + 1;
          break;
        }
        if (nextCh && /\s/.test(nextCh)) {
          const { gtIdx: closeGt } = findTagEnd(nameEnd);
          if (closeGt === -1) break;
          closedEnd = closeGt + 1;
          break;
        }
      }
      scan = closeLt + 2;
    }

    if (closedEnd !== -1) {
      out += ' ';
      i = closedEnd;
    } else {
      // Unclosed block tag -> truncate remaining input
      out += ' ';
      break;
    }
  }

  // Strip balanced layout chrome tags innermost-first (bounded passes, linear per match)
  for (const tag of ['nav', 'footer', 'header', 'aside', 'form']) {
    const re = new RegExp(`<${tag}\\b${TAG_ATTRS_PATTERN}>(?:(?!<${tag}\\b)[\\s\\S])*?<\\/${tag}\\s*>`, 'gi');
    let prev;
    for (let pass = 0; pass < 6; pass++) {
      prev = out;
      out = out.replace(re, ' ');
      if (out === prev) break;
    }
  }

  // Strip hidden/ad/tracking elements across all HTML tag names
  out = stripHiddenElements(out);
  return out;
}

/**
 * Ultra-purifies HTML into clean normalized Markdown/text, stripping scripts, styles,
 * SVGs, navigation/footer/ad/tracking containers, hidden nodes, entities, and injections.
 * @param {string} rawHtml
 * @returns {{ content: string, strippedInjections: number }}
 */
function purifyHtmlInternal(rawHtml) {
  if (typeof rawHtml !== 'string') return { content: '', strippedInjections: 0 };

  let text = stripControlAndInvisible(rawHtml);

  // 1. Strip HTML comments (including HTML5 --!> comment closers and unclosed <!-- tails)
  text = stripHtmlComments(text);

  // 2-3. Strip executable, styling, media-chrome, layout boilerplate, and ad/hidden containers
  text = stripExecutableAndChromeBlocks(text);

  // 4. Convert safe links: decode entities & strip invisible chars on href BEFORE enforcing http:/https: allowlist
  text = convertSafeHtmlLinks(text);

  // 5. Preserve structural markdown spacing for headings, lists, and paragraphs
  text = convertHtmlHeadings(text)
    .replace(/<li\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|section|article|blockquote|pre)\s*>/gi, '\n')
    .replace(/<\/(?:td|th)\s*>/gi, ' | ');

  // 6. Strip remaining HTML tags (quote-aware first, then fallback for malformed unclosed quotes)
  text = text
    .replace(/<(?:[^<>"']|"[^"]*"|'[^']*')+>/g, ' ')
    .replace(/<[^<>]+>/g, ' ');

  // 7. Decode entities and re-scrub decoded invisibles, comments & HTML tags (second pass)
  text = decodeHtmlEntities(text);
  text = stripControlAndInvisible(text);
  if (text.includes('<!--')) {
    text = stripHtmlComments(text);
  }
  if (text.includes('<')) {
    if (DECODED_EXEC_OR_CHROME_RE.test(text) || isAdOrHiddenAttrs(text)) {
      text = stripExecutableAndChromeBlocks(text);
    }
    text = text
      .replace(/<!doctype\b[^>]*>/gi, ' ')
      .replace(/<\/?(?:img|video|audio|source|meta|link|base|body|html)\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi, ' ')
      .replace(DECODED_STANDARD_HTML_TAG_RE, ' ')
      .replace(DECODED_STANDARD_HTML_TAG_FALLBACK_RE, ' ')
      .replace(DECODED_DANGEROUS_ATTR_TAG_RE, (m) => (DANGEROUS_ATTR_RE.test(m) ? ' ' : m))
      .replace(DECODED_DANGEROUS_ATTR_TAG_FALLBACK_RE, (m) => (DANGEROUS_ATTR_RE.test(m) ? ' ' : m));
    text = stripControlAndInvisible(text);
  }
  text = sanitizeMarkdownLinks(text);
  text = stripTrackingParamsFromText(text);
  const inj = stripPromptInjections(text);
  return {
    content: collapseWhitespace(inj.text),
    strippedInjections: inj.strippedCount
  };
}

/**
 * Ultra-purifies HTML, JSON, or plain text into clean, injection-free content.
 * @param {string|object} rawInput
 * @param {object} [options] { format?: 'auto'|'html'|'json'|'text', withStats?: boolean }
 * @returns {string|{ content: string, stats: { strippedInjections: number, format: string } }}
 */
function purifyContent(rawInput, options = {}) {
  const format = options.format || 'auto';
  let detected = format;

  if (rawInput === null || rawInput === undefined) {
    return options.withStats
      ? { content: '', stats: { strippedInjections: 0, format: 'empty' } }
      : '';
  }

  if (typeof rawInput === 'object') {
    const purifiedObj = purifyJsonValue(rawInput);
    const serialized = JSON.stringify(purifiedObj.value, null, 2);
    return options.withStats
      ? { content: serialized, stats: { strippedInjections: purifiedObj.strippedInjections, format: 'json' } }
      : serialized;
  }

  const str = String(rawInput);
  if (detected === 'auto') {
    const trimmed = str.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        JSON.parse(trimmed);
        detected = 'json';
      } catch {
        detected = looksLikeHtml(str) ? 'html' : 'text';
      }
    } else if (looksLikeHtml(str)) {
      detected = 'html';
    } else {
      detected = 'text';
    }
  }

  if (detected === 'json') {
    try {
      const parsed = JSON.parse(str);
      const purifiedObj = purifyJsonValue(parsed);
      const serialized = JSON.stringify(purifiedObj.value, null, 2);
      return options.withStats
        ? { content: serialized, stats: { strippedInjections: purifiedObj.strippedInjections, format: 'json' } }
        : serialized;
    } catch {
      // Fallback to text purification if malformed JSON
    }
  }

  if (detected === 'html') {
    const res = purifyHtmlInternal(str);
    return options.withStats
      ? { content: res.content, stats: { strippedInjections: res.strippedInjections, format: 'html' } }
      : res.content;
  }

  if (looksLikeHtml(str)) {
    const res = purifyHtmlInternal(str);
    return options.withStats
      ? { content: res.content, stats: { strippedInjections: res.strippedInjections, format: 'text' } }
      : res.content;
  }

  let text = stripControlAndInvisible(decodeHtmlEntities(str));
  text = sanitizeMarkdownLinks(text);
  text = stripTrackingParamsFromText(text);
  const inj = stripPromptInjections(text);
  const content = collapseWhitespace(inj.text);
  return options.withStats
    ? { content, stats: { strippedInjections: inj.strippedCount, format: 'text' } }
    : content;
}

function purifyStringValue(str) {
  if (looksLikeHtml(str)) {
    const res = purifyHtmlInternal(str);
    return { value: res.content, strippedInjections: res.strippedInjections };
  }
  let text = stripControlAndInvisible(decodeHtmlEntities(str));
  text = sanitizeMarkdownLinks(text);
  text = stripTrackingParamsFromText(text);
  const inj = stripPromptInjections(text);
  return { value: collapseWhitespace(inj.text), strippedInjections: inj.strippedCount };
}

const MAX_JSON_PURIFY_DEPTH = 64;

function purifyJsonValue(value, seen = new WeakSet(), depth = 0) {
  let strippedInjections = 0;
  if (typeof value === 'string') {
    return purifyStringValue(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return { value: '[Circular]', strippedInjections: 0 };
    if (depth >= MAX_JSON_PURIFY_DEPTH) return { value: '[MaxDepth]', strippedInjections: 0 };
    seen.add(value);
    const out = [];
    for (const item of value) {
      const res = purifyJsonValue(item, seen, depth + 1);
      strippedInjections += res.strippedInjections;
      out.push(res.value);
    }
    return { value: out, strippedInjections };
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return { value: '[Circular]', strippedInjections: 0 };
    if (depth >= MAX_JSON_PURIFY_DEPTH) return { value: '[MaxDepth]', strippedInjections: 0 };
    seen.add(value);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const keyRes = purifyStringValue(String(k));
      strippedInjections += keyRes.strippedInjections;
      const cleanKey = keyRes.value.trim();
      if (!cleanKey || cleanKey === '__proto__' || cleanKey === 'constructor' || cleanKey === 'prototype') {
        continue;
      }
      const res = purifyJsonValue(v, seen, depth + 1);
      strippedInjections += res.strippedInjections;
      out[cleanKey] = res.value;
    }
    return { value: out, strippedInjections };
  }
  return { value, strippedInjections };
}

/**
 * Sanitizes model or harness identifiers by truncating at shell operators and
 * stripping shell metacharacters, whitespace, and control characters.
 * @param {string} rawId
 * @param {number} [maxLen=128]
 * @returns {string}
 */
function sanitizeIdentifier(rawId, maxLen = 128) {
  if (typeof rawId !== 'string') return '';
  const cleaned = stripControlAndInvisible(rawId)
    .trim()
    .split(/[;|&$`<>\r\n]/)[0]
    .replace(/[^a-zA-Z0-9._:/@-]/g, '')
    .slice(0, maxLen);
  return cleaned;
}

/**
 * Checks whether a model ID is an explicitly allowlisted Zero-Qoder free-tier model.
 * @param {string} modelId
 * @returns {boolean}
 */
function isQoderFreeModel(modelId) {
  const clean = sanitizeIdentifier(modelId).toLowerCase();
  if (!clean) return false;
  const bare = clean.includes('/') ? clean.split('/').pop() : clean;
  return QODER_ALLOWED_MODELS.includes(clean) || QODER_ALLOWED_MODELS.includes(bare);
}

/**
 * Enforces Zero-Qoder safety policy on harness and model entries.
 * @param {object} entry
 * @returns {{ allowed: boolean, barredAuto: boolean, reason?: string }}
 */
function enforceZeroQoderPolicy(entry = {}) {
  const id = sanitizeIdentifier(String(entry.id || entry.name || '')).toLowerCase();
  const provider = sanitizeIdentifier(String(entry.provider || '')).toLowerCase();

  if (id === 'qoder' || provider === 'qoder' || id.startsWith('qoder/')) {
    if (entry.type === 'harness' || id === 'qoder') {
      return {
        allowed: false,
        barredAuto: true,
        reason: 'Zero-Qoder invariant: qoder is barred from automatic routing and default fallback tiers'
      };
    }
    if (!isQoderFreeModel(id)) {
      return {
        allowed: false,
        barredAuto: true,
        reason: `Zero-Qoder invariant: model "${id}" is not on verified free-tier allowlist`
      };
    }
    return {
      allowed: true,
      barredAuto: true,
      reason: 'Allowed only for explicit free-tier Qoder invocation'
    };
  }

  return { allowed: true, barredAuto: false };
}

/**
 * Computes deterministic quality ranking score for a normalized model record.
 * @param {object} model
 * @returns {number}
 */
function scoreModel(model) {
  let score = 0;
  if (model.isFree) score += 40;
  if (model.reasoning) score += 20;
  if (model.toolCall) score += 15;

  const ctx = Number(model.contextWindow) || 0;
  if (ctx >= 1000000) score += 20;
  else if (ctx >= 200000) score += 15;
  else if (ctx >= 128000) score += 10;
  else if (ctx >= 32000) score += 5;

  const trustedProviders = new Set(['opencode', 'google', 'anthropic', 'openai', 'deepseek', 'qwen', 'minimax', 'nvidia']);
  const prov = (model.provider || '').toLowerCase();
  if (trustedProviders.has(prov)) {
    score += 10;
  }
  const lowerId = (model.id || '').toLowerCase();
  if (model.isFree && (lowerId.endsWith('-free') || lowerId.endsWith(':free'))) {
    score += 5;
  }

  if (model.source === 'models_dev' || model.source === 'openrouter') {
    score += 5;
  }

  return score;
}

function normalizeModelRecord(raw, sourceId = 'unknown', statsAcc = null) {
  if (!raw || typeof raw !== 'object') return null;

  const id = sanitizeIdentifier(String(raw.id || raw.modelId || ''));
  if (!id || id.length < 2) return null;

  const provider = sanitizeIdentifier(
    String(raw.provider || (id.includes('/') ? id.split('/')[0] : 'unknown'))
  ).toLowerCase() || 'unknown';

  const policy = enforceZeroQoderPolicy({ id, provider });
  if (!policy.allowed) return null;

  const promptCost = parseFiniteNumber(raw.promptCost ?? raw.pricing?.prompt ?? raw.cost?.input);
  const completionCost = parseFiniteNumber(raw.completionCost ?? raw.pricing?.completion ?? raw.cost?.output);
  const hasFreeSuffix = id.toLowerCase().endsWith(':free') || id.toLowerCase().endsWith('-free');
  const isFree = Boolean(
    raw.isFree === true ||
    hasFreeSuffix ||
    (promptCost !== null && completionCost !== null && promptCost === 0 && completionCost === 0)
  );

  const contextWindow = Number(raw.contextWindow ?? raw.context_length ?? raw.limit?.context ?? 0) || 0;
  const supportedParams = Array.isArray(raw.supported_parameters) ? raw.supported_parameters : [];
  const reasoning = Boolean(
    raw.reasoning === true ||
    supportedParams.includes('reasoning') ||
    supportedParams.includes('include_reasoning') ||
    /r1|thinking|reasoning|flash|sonnet|opus|o1|o3|o4/i.test(id)
  );
  const toolCall = Boolean(
    raw.toolCall === true ||
    raw.tool_call === true ||
    supportedParams.includes('tools') ||
    supportedParams.includes('tool_choice')
  );

  const purifiedNameRes = purifyContent(String(raw.name || id), { format: 'text', withStats: true });
  if (statsAcc && purifiedNameRes?.stats?.strippedInjections) {
    statsAcc.strippedInjections += purifiedNameRes.stats.strippedInjections;
  }
  const purifiedName = purifiedNameRes?.content || id;
  const record = {
    id,
    name: purifiedName.slice(0, 120),
    provider,
    isFree,
    promptCost: promptCost ?? (isFree ? 0 : null),
    completionCost: completionCost ?? (isFree ? 0 : null),
    contextWindow,
    reasoning,
    toolCall,
    source: sourceId
  };
  record.score = scoreModel(record);
  return record;
}

function parseFiniteNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function pickCandidateFields(item, overrides = {}) {
  return {
    id: overrides.id ?? item.id ?? item.modelId,
    name: item.name,
    provider: overrides.provider ?? item.provider,
    isFree: item.isFree,
    promptCost: item.promptCost,
    completionCost: item.completionCost,
    pricing: item.pricing,
    cost: item.cost,
    contextWindow: item.contextWindow,
    context_length: item.context_length,
    limit: item.limit,
    supported_parameters: item.supported_parameters,
    reasoning: item.reasoning,
    toolCall: item.toolCall,
    tool_call: item.tool_call
  };
}

function extractModelsFromPayload(payload, sourceId, statsAcc = null) {
  const models = [];
  if (!payload || typeof payload !== 'object') return models;

  // Format 1: OpenRouter ({ data: [ ... ] }) or direct array
  const list = Array.isArray(payload) ? payload : (Array.isArray(payload.data) ? payload.data : null);
  if (list) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const norm = normalizeModelRecord(pickCandidateFields(item), sourceId, statsAcc);
      if (norm) models.push(norm);
    }
    return models;
  }

  // Format 2: models.dev ({ providerKey: { id, models: { modelKey: { ... } } } })
  for (const [providerKey, providerBlock] of Object.entries(payload)) {
    if (providerKey === '__proto__' || providerKey === 'constructor' || providerKey === 'prototype') continue;
    if (!providerBlock || typeof providerBlock !== 'object' || !providerBlock.models || typeof providerBlock.models !== 'object') continue;
    for (const [modelKey, modelInfo] of Object.entries(providerBlock.models)) {
      if (modelKey === '__proto__' || modelKey === 'constructor' || modelKey === 'prototype') continue;
      if (!modelInfo || typeof modelInfo !== 'object') continue;
      const fullId = modelKey.includes('/') ? modelKey : `${providerKey}/${modelKey}`;
      const norm = normalizeModelRecord(
        pickCandidateFields(modelInfo, { id: fullId, provider: providerKey }),
        sourceId,
        statsAcc
      );
      if (norm) models.push(norm);
    }
  }

  return models;
}

/**
 * Purifies, deduplicates, enforces Zero-Qoder rules, and ranks model records from scraped sources.
 * @param {Array<{ sourceId: string, data: any }>} rawDatasets
 * @param {object} [options] { includeBaseline?: boolean }
 * @returns {{ models: object[], freeModels: object[], stats: object }}
 */
function purifyScrapedData(rawDatasets = [], options = {}) {
  const byId = new Map();
  let rawCount = 0;
  const statsAcc = { strippedInjections: 0 };

  const mergeEntry = (entry) => {
    if (!entry) return;
    const key = entry.id.toLowerCase();
    const existing = byId.get(key);
    if (!existing) {
      byId.set(key, entry);
      return;
    }
    const hasPaidCost = (entry.promptCost !== null && entry.promptCost > 0)
      || (entry.completionCost !== null && entry.completionCost > 0)
      || (existing.promptCost !== null && existing.promptCost > 0)
      || (existing.completionCost !== null && existing.completionCost > 0);
    const hasFreeSuffix = key.endsWith(':free') || key.endsWith('-free');
    const existingIsFallback = existing.source === 'baseline' || existing.source === 'stale-cache';
    const merged = {
      ...existing,
      name: existing.name.length >= entry.name.length ? existing.name : entry.name,
      isFree: hasFreeSuffix ? true : (hasPaidCost ? false : (existing.isFree || entry.isFree)),
      promptCost: entry.promptCost ?? existing.promptCost,
      completionCost: entry.completionCost ?? existing.completionCost,
      contextWindow: Math.max(existing.contextWindow || 0, entry.contextWindow || 0),
      reasoning: existing.reasoning || entry.reasoning,
      toolCall: existing.toolCall || entry.toolCall,
      source: existingIsFallback && entry.source !== 'baseline' ? entry.source : existing.source
    };
    merged.score = scoreModel(merged);
    byId.set(key, merged);
  };

  for (const ds of rawDatasets) {
    if (!ds || !ds.data) continue;
    const extracted = extractModelsFromPayload(ds.data, ds.sourceId || 'live', statsAcc);
    rawCount += extracted.length;
    for (const m of extracted) mergeEntry(m);
  }

  if (options.includeBaseline !== false || byId.size === 0) {
    for (const base of CURATED_BASELINE_MODELS) {
      const norm = normalizeModelRecord(base, 'baseline', statsAcc);
      if (norm) mergeEntry(norm);
    }
  }

  const allModels = Array.from(byId.values()).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.contextWindow !== a.contextWindow) return b.contextWindow - a.contextWindow;
    return a.id.localeCompare(b.id);
  });

  const freeModels = allModels.filter(m => m.isFree);
  return {
    models: allModels,
    freeModels,
    stats: {
      rawExtracted: rawCount,
      deduplicatedCount: allModels.length,
      freeModelCount: freeModels.length,
      strippedInjections: statsAcc.strippedInjections
    }
  };
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog'
]);

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function isBlockedIpv4Octets(a, b, c) {
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / current network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (deprecated 6to4 relay anycast, RFC 7526)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
  return false;
}

function isBlockedIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const octets = parts.map(p => Number(p));
  if (octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) return true;
  return isBlockedIpv4Octets(octets[0], octets[1], octets[2]);
}

function parseIpv6ToGroups(rawIp) {
  let ip = rawIp.toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    if (lastColon === -1) return null;
    const ipv4Part = ip.slice(lastColon + 1);
    if (net.isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  let groups;
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }

  const parsed = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  if (parsed.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return parsed;
}

function isBlockedIpv6(ip) {
  const g = parseIpv6ToGroups(ip);
  if (!g) return true; // fail closed on unparseable IPv6

  const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
  // Unspecified (::) and Loopback (::1)
  if (allZeroPrefix && g[4] === 0 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) {
    return true;
  }
  // IPv4-mapped IPv6 (::ffff:0:0/96)
  if (allZeroPrefix && g[4] === 0 && g[5] === 0xffff) {
    return isBlockedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8);
  }
  // IPv4-translated (::ffff:0:0:0/96)
  if (allZeroPrefix && g[4] === 0xffff && g[5] === 0) {
    return isBlockedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8);
  }
  // Deprecated IPv4-compatible IPv6 (::/96)
  if (allZeroPrefix && g[4] === 0 && g[5] === 0) {
    return isBlockedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8);
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isBlockedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8);
  }
  // NAT64 local-use prefix (64:ff9b:1::/48, RFC 8215 - non-globally reachable)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
    return true;
  }
  // Discard-only prefix (100::/64, RFC 6666)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return true;
  }
  // Teredo (2001:0000::/32, RFC 4380)
  if (g[0] === 0x2001 && g[1] === 0x0000) {
    return true;
  }
  // ORCHID (2001:10::/28, RFC 4843) and ORCHIDv2 (2001:20::/28, RFC 7343)
  if (g[0] === 0x2001 && ((g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020)) {
    return true;
  }
  // 6to4 (2002::/16) with embedded IPv4
  if (g[0] === 0x2002) {
    return isBlockedIpv4Octets(g[1] >> 8, g[1] & 0xff, g[2] >> 8);
  }
  // Unique Local Address (fc00::/7)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // Link-local (fe80::/10)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // Site-local deprecated (fec0::/10)
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  // Multicast (ff00::/8)
  if ((g[0] & 0xff00) === 0xff00) return true;
  // Documentation (2001:db8::/32)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  return false;
}

/**
 * Checks whether an IP address (IPv4 or IPv6, including IPv4-mapped IPv6) falls in a
 * loopback, RFC1918 private, link-local/metadata, ULA, or otherwise non-public range.
 * @param {string} rawIp
 * @returns {boolean}
 */
function isBlockedIpAddress(rawIp) {
  if (typeof rawIp !== 'string' || !rawIp.trim()) return true;
  let cleaned = rawIp.trim();
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }
  const zoneIdx = cleaned.indexOf('%');
  const bare = zoneIdx !== -1 ? cleaned.slice(0, zoneIdx) : cleaned;
  const family = net.isIP(bare);
  if (family === 4) return isBlockedIpv4(bare);
  if (family === 6) return isBlockedIpv6(bare);
  return true;
}

/**
 * Validates that a URL uses http:/https:, is not a restricted hostname or non-public IP literal,
 * and resolves via DNS exclusively to safe public IP addresses, returning both the parsed URL
 * and the normalized `{ address, family }` records for socket-level IP pinning.
 * @param {string} rawUrl
 * @param {object} [options] { dnsLookup?: Function, allowUnresolved?: boolean }
 * @returns {Promise<{ url: URL, addresses: Array<{ address: string, family: 4 | 6 }> }>}
 */
async function resolveSafePublicUrl(rawUrl, options = {}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch (err) {
    throw new Error(`Invalid URL: ${err.message}`);
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Unsupported protocol: ${parsedUrl.protocol}`);
  }

  let host = (parsedUrl.hostname || '').trim().toLowerCase();
  if (!host) {
    throw new Error('Invalid URL: missing hostname');
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const normalizedHost = host.replace(/\.+$/, '');
  if (!normalizedHost) {
    throw new Error('Invalid URL: empty hostname');
  }

  const ipFamily = net.isIP(normalizedHost);
  if (ipFamily === 4 || ipFamily === 6) {
    if (isBlockedIpAddress(normalizedHost)) {
      throw new Error(`SSRF blocked: restricted IP address ${normalizedHost}`);
    }
    return {
      url: parsedUrl,
      addresses: [{ address: normalizedHost, family: ipFamily }]
    };
  }

  if (
    BLOCKED_HOSTNAMES.has(normalizedHost)
    || normalizedHost.endsWith('.localhost')
    || normalizedHost.endsWith('.internal')
  ) {
    throw new Error(`SSRF blocked: restricted hostname ${normalizedHost}`);
  }

  const lookupFn = typeof options.dnsLookup === 'function' ? options.dnsLookup : dns.promises.lookup;
  let records;
  try {
    records = await lookupFn(normalizedHost, { all: true });
  } catch (err) {
    const code = err && err.code;
    if (options.allowUnresolved && (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA')) {
      return { url: parsedUrl, addresses: [] };
    }
    throw new Error(`SSRF blocked: DNS lookup failed for ${normalizedHost}: ${err?.message || 'unknown error'}`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`SSRF blocked: DNS lookup returned no addresses for ${normalizedHost}`);
  }

  const addresses = [];
  const seen = new Set();
  for (const rec of records) {
    const rawAddr = typeof rec === 'string' ? rec : rec?.address;
    if (!rawAddr || isBlockedIpAddress(rawAddr)) {
      throw new Error(`SSRF blocked: ${normalizedHost} resolved to restricted IP ${rawAddr || 'unknown'}`);
    }
    let cleanedAddr = rawAddr.trim();
    if (cleanedAddr.startsWith('[') && cleanedAddr.endsWith(']')) {
      cleanedAddr = cleanedAddr.slice(1, -1);
    }
    const zoneIdx = cleanedAddr.indexOf('%');
    const bareAddr = zoneIdx !== -1 ? cleanedAddr.slice(0, zoneIdx) : cleanedAddr;
    const family = net.isIP(bareAddr);
    if (family !== 4 && family !== 6) {
      throw new Error(`SSRF blocked: ${normalizedHost} resolved to invalid IP ${rawAddr}`);
    }
    const key = `${family}:${bareAddr}`;
    if (!seen.has(key)) {
      seen.add(key);
      addresses.push({ address: bareAddr, family });
    }
  }

  return { url: parsedUrl, addresses };
}

/**
 * Validates that a URL uses http:/https:, is not a restricted hostname or non-public IP literal,
 * and resolves via DNS exclusively to safe public IP addresses.
 * @param {string} rawUrl
 * @param {object} [options] { dnsLookup?: Function, allowUnresolved?: boolean }
 * @returns {Promise<URL>}
 */
async function assertSafePublicUrl(rawUrl, options = {}) {
  const { url } = await resolveSafePublicUrl(rawUrl, options);
  return url;
}

/**
 * Creates a Node `net.connect` / `http.request` compatible `lookup` callback pinned
 * exclusively to pre-validated `{ address, family }` records (supporting both single-record
 * and `{ all: true }` invocations for Node 20+ `autoSelectFamily`).
 * @param {Array<{ address: string, family: 4 | 6 }>} addresses
 * @returns {Function}
 */
function createPinnedLookup(addresses) {
  const pinned = Array.isArray(addresses)
    ? addresses
      .filter(rec => rec && typeof rec.address === 'string' && (rec.family === 4 || rec.family === 6))
      .map(rec => ({ address: rec.address, family: rec.family }))
    : [];

  return function pinnedLookup(hostname, opts, cb) {
    let lookupOpts = opts;
    let callback = cb;
    if (typeof lookupOpts === 'function') {
      callback = lookupOpts;
      lookupOpts = {};
    } else if (typeof lookupOpts === 'number') {
      lookupOpts = { family: lookupOpts };
    } else if (!lookupOpts || typeof lookupOpts !== 'object') {
      lookupOpts = {};
    }

    let candidates = pinned;
    if (lookupOpts.family === 4 || lookupOpts.family === 6) {
      candidates = pinned.filter(rec => rec.family === lookupOpts.family);
    }

    if (candidates.length === 0) {
      const err = new Error(`SSRF blocked: no pinned IP address available for ${hostname}`);
      err.code = 'ENOTFOUND';
      process.nextTick(() => callback(err));
      return;
    }

    if (lookupOpts.all) {
      const allRecords = candidates.map(rec => ({ address: rec.address, family: rec.family }));
      process.nextTick(() => callback(null, allRecords));
      return;
    }

    const first = candidates[0];
    process.nextTick(() => callback(null, first.address, first.family));
  };
}

function makeAbortError() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/**
 * Performs a single HTTP(S) GET request via Node's built-in `http`/`https` modules
 * with a custom `lookup` pinned strictly to the validated IP records.
 * Original hostname is preserved for `Host` header, TLS SNI, and certificate verification.
 * @param {URL} targetUrl
 * @param {Array<{ address: string, family: 4 | 6 }>} addresses
 * @param {object} opts { headers: object, signal?: AbortSignal }
 * @returns {Promise<{ ok: boolean, status: number, headers: { get: Function }, incomingMessage: import('http').IncomingMessage, cancelBody: Function }>}
 */
function fetchWithPinnedHttp(targetUrl, addresses, opts = {}) {
  const { headers = {}, signal } = opts;

  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(makeAbortError());
      return;
    }

    const transport = targetUrl.protocol === 'https:' ? https : http;
    let settled = false;

    const req = transport.request(targetUrl, {
      method: 'GET',
      headers,
      agent: false,
      lookup: createPinnedLookup(addresses),
      signal
    });

    const onResponse = (incoming) => {
      if (settled) {
        incoming.destroy();
        return;
      }
      settled = true;
      const status = incoming.statusCode || 0;
      const headerMap = incoming.headers || {};
      resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: {
          get(name) {
            const key = String(name || '').toLowerCase();
            const val = headerMap[key];
            if (Array.isArray(val)) return val.join(', ');
            return val !== undefined ? String(val) : null;
          }
        },
        incomingMessage: incoming,
        cancelBody() {
          if (!incoming.destroyed) {
            incoming.on('error', () => {});
            incoming.destroy();
          }
        }
      });
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.once('response', onResponse);
    req.once('error', onError);
    req.end();
  });
}

/**
 * Reads a Node IncomingMessage stream as UTF-8 text while enforcing `maxResponseBytes`
 * and `signal` abort, destroying the stream immediately on overflow or abort.
 * @param {import('http').IncomingMessage} incoming
 * @param {number} maxResponseBytes
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ tooLarge: boolean, bodyText: string }>}
 */
function readIncomingMessageWithLimit(incoming, maxResponseBytes, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      incoming.on('error', () => {});
      incoming.destroy();
      reject(makeAbortError());
      return;
    }

    const chunks = [];
    let received = 0;
    let settled = false;

    const cleanup = () => {
      incoming.removeListener('data', onData);
      incoming.removeListener('end', onEnd);
      incoming.removeListener('error', onError);
      incoming.removeListener('close', onClose);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      incoming.on('error', () => {});
      incoming.destroy();
      reject(makeAbortError());
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buf.byteLength;
      if (maxResponseBytes > 0 && received > maxResponseBytes) {
        settled = true;
        cleanup();
        incoming.on('error', () => {});
        incoming.destroy();
        resolve({ tooLarge: true, bodyText: '' });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ tooLarge: false, bodyText: Buffer.concat(chunks).toString('utf8') });
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal && signal.aborted) {
        reject(makeAbortError());
        return;
      }
      if (incoming.complete) {
        resolve({ tooLarge: false, bodyText: Buffer.concat(chunks).toString('utf8') });
        return;
      }
      reject(new Error('Response stream closed prematurely'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    incoming.on('data', onData);
    incoming.once('end', onEnd);
    incoming.once('error', onError);
    incoming.once('close', onClose);
  });
}

/**
 * Fetches a URL with strict HTTP(S) scheme validation, DNS-resolved SSRF IP blocking,
 * pinned socket-level IP lookup on default requests, validated manual redirect handling,
 * and fast timeout (no timer leaks).
 * @param {string} url
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, status: number, contentType: string, bodyText: string, json?: any, error?: string }>}
 */
async function fetchWithTimeout(url, options = {}) {
  const rawTimeout = options.timeoutMs;
  const parsedTimeout = rawTimeout !== undefined && rawTimeout !== null && rawTimeout !== '' ? Number(rawTimeout) : NaN;
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout >= 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS;
  const capCandidate = options.maxResponseBytes !== undefined && options.maxResponseBytes !== null
    ? Number(options.maxResponseBytes)
    : NaN;
  const maxResponseBytes = Number.isFinite(capCandidate) && capCandidate >= 0
    ? capCandidate
    : DEFAULT_MAX_RESPONSE_BYTES;
  const maxRedirectsCandidate = options.maxRedirects !== undefined && options.maxRedirects !== null
    ? Number(options.maxRedirects)
    : NaN;
  const maxRedirects = Number.isInteger(maxRedirectsCandidate) && maxRedirectsCandidate >= 0
    ? maxRedirectsCandidate
    : DEFAULT_MAX_REDIRECTS;
  const hasCustomFetch = typeof options.fetchImpl === 'function';
  const fetchImpl = hasCustomFetch ? options.fetchImpl : null;
  const allowUnresolved = hasCustomFetch && typeof options.dnsLookup !== 'function';
  const ssrfOpts = { dnsLookup: options.dnsLookup, allowUnresolved };

  let currentResolved;
  try {
    currentResolved = await resolveSafePublicUrl(url, ssrfOpts);
  } catch (err) {
    return { ok: false, status: 0, contentType: '', bodyText: '', error: err?.message || 'Blocked URL' };
  }

  let currentUrl = currentResolved.url;
  let currentAddresses = currentResolved.addresses;

  const controller = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  const requestHeaders = {
    'Accept': 'application/json, text/html, text/plain;q=0.9',
    'User-Agent': 'intercom-global-live-scraper/2.0.0'
  };

  try {
    let res;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (hasCustomFetch) {
        res = await fetchImpl(currentUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: requestHeaders,
          signal: controller.signal
        });
      } else {
        res = await fetchWithPinnedHttp(currentUrl, currentAddresses, {
          headers: requestHeaders,
          signal: controller.signal
        });
      }

      const location = (res && res.headers && typeof res.headers.get === 'function')
        ? res.headers.get('location')
        : null;

      if (REDIRECT_STATUS_CODES.has(res.status)) {
        if (typeof res.cancelBody === 'function') {
          try { res.cancelBody(); } catch {}
        } else if (res.body && typeof res.body.cancel === 'function') {
          try { await res.body.cancel(); } catch {}
        }
        if (options.redirect === 'error') {
          return {
            ok: false,
            status: res.status || 0,
            contentType: '',
            bodyText: '',
            error: `Redirect blocked (status ${res.status})`
          };
        }
        if (!location) {
          return {
            ok: false,
            status: res.status || 0,
            contentType: '',
            bodyText: '',
            error: `Redirect response (status ${res.status}) missing Location header`
          };
        }
        if (hop >= maxRedirects) {
          return {
            ok: false,
            status: res.status || 0,
            contentType: '',
            bodyText: '',
            error: `Too many redirects (exceeded max ${maxRedirects})`
          };
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch (err) {
          return { ok: false, status: 0, contentType: '', bodyText: '', error: `Invalid redirect URL: ${err.message}` };
        }
        currentResolved = await resolveSafePublicUrl(nextUrl.toString(), ssrfOpts);
        currentUrl = currentResolved.url;
        currentAddresses = currentResolved.addresses;
        continue;
      }

      break;
    }

    const contentType = (res.headers && typeof res.headers.get === 'function')
      ? (res.headers.get('content-type') || '')
      : '';

    if (maxResponseBytes > 0 && res.headers && typeof res.headers.get === 'function') {
      const declaredLength = Number(res.headers.get('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > 0 && declaredLength > maxResponseBytes) {
        if (typeof res.cancelBody === 'function') {
          try { res.cancelBody(); } catch {}
        } else if (res.body && typeof res.body.cancel === 'function') {
          try { await res.body.cancel(); } catch {}
        }
        return {
          ok: false,
          status: res.status || 0,
          contentType,
          bodyText: '',
          error: `Response too large: content-length ${declaredLength} exceeds ${maxResponseBytes} byte cap`
        };
      }
    }

    let bodyText = '';
    if (res.incomingMessage) {
      const streamed = await readIncomingMessageWithLimit(res.incomingMessage, maxResponseBytes, controller.signal);
      if (streamed.tooLarge) {
        return {
          ok: false,
          status: res.status || 0,
          contentType,
          bodyText: '',
          error: `Response too large: body exceeded ${maxResponseBytes} byte cap`
        };
      }
      bodyText = streamed.bodyText;
    } else if (maxResponseBytes > 0 && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const chunks = [];
      let received = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value ? value.byteLength : 0;
          if (received > maxResponseBytes) {
            try { await reader.cancel(); } catch {}
            return {
              ok: false,
              status: res.status || 0,
              contentType,
              bodyText: '',
              error: `Response too large: body exceeded ${maxResponseBytes} byte cap`
            };
          }
          if (value) chunks.push(decoder.decode(value, { stream: true }));
        }
        chunks.push(decoder.decode());
        bodyText = chunks.join('');
      } finally {
        try { reader.releaseLock(); } catch {}
      }
    } else {
      bodyText = typeof res.text === 'function' ? await res.text() : '';
      if (maxResponseBytes > 0 && Buffer.byteLength(bodyText, 'utf8') > maxResponseBytes) {
        return {
          ok: false,
          status: res.status || 0,
          contentType,
          bodyText: '',
          error: `Response too large: body exceeded ${maxResponseBytes} byte cap`
        };
      }
    }

    if (!res.ok) {
      return { ok: false, status: res.status, contentType, bodyText, error: `HTTP ${res.status}` };
    }

    let json = undefined;
    if (contentType.includes('json') || bodyText.trim().startsWith('{') || bodyText.trim().startsWith('[')) {
      try {
        json = JSON.parse(bodyText);
      } catch {}
    }

    return { ok: true, status: res.status, contentType, bodyText, json };
  } catch (err) {
    const isAbort = (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) || controller.signal.aborted;
    return {
      ok: false,
      status: 0,
      contentType: '',
      bodyText: '',
      error: isAbort ? `Timeout after ${timeoutMs}ms` : (err?.message || 'Network error')
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Scrapes and purifies a single live URL (HTML, JSON, or text).
 * @param {string} url
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, url: string, format: string, content: string, json?: any, strippedInjections: number, error?: string }>}
 */
async function scrapeUrl(url, options = {}) {
  const res = await fetchWithTimeout(url, options);
  if (!res.ok) {
    return { ok: false, url, format: 'none', content: '', strippedInjections: 0, error: res.error };
  }

  if (res.json !== undefined) {
    try {
      const purified = purifyContent(res.json, { format: 'json', withStats: true });
      return {
        ok: true,
        url,
        format: 'json',
        content: purified.content,
        json: JSON.parse(purified.content),
        strippedInjections: purified.stats.strippedInjections
      };
    } catch (err) {
      return {
        ok: false,
        url,
        format: 'json',
        content: '',
        strippedInjections: 0,
        error: err?.message || 'JSON purification failed'
      };
    }
  }

  const purified = purifyContent(res.bodyText, { format: 'auto', withStats: true });
  return {
    ok: true,
    url,
    format: purified.stats.format,
    content: purified.content,
    strippedInjections: purified.stats.strippedInjections
  };
}

let _mcpToolsCache = { stamp: null, value: null };
let _cliCommandsCountCache = { stamp: null, value: null };
let _testStatsCache = { stamp: null, suitesCount: 0, testsCount: 0 };

function getFileStampSafe(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function scanPathExecutables() {
  const available = new Set();
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return available;

  const isWin = process.platform === 'win32';
  const exts = isWin
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(e => e.toLowerCase())
    : [''];
  const dirs = Array.from(new Set(pathEnv.split(path.delimiter).filter(Boolean)));

  for (const dir of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      let isRegularFile = false;
      try {
        if (entry.isFile()) {
          isRegularFile = true;
        } else if (entry.isSymbolicLink()) {
          isRegularFile = fs.statSync(path.join(dir, entry.name)).isFile();
        }
      } catch {
        isRegularFile = false;
      }
      if (!isRegularFile) continue;

      if (isWin) {
        const lower = entry.name.toLowerCase();
        for (const ext of exts) {
          if (lower.endsWith(ext)) {
            available.add(lower.slice(0, -ext.length));
            available.add(lower);
            break;
          }
        }
      } else {
        available.add(entry.name);
      }
    }
  }
  return available;
}

function isBinaryOnPath(binaryName, preScannedSet = null) {
  if (!binaryName) return false;
  const set = preScannedSet || scanPathExecutables();
  const key = process.platform === 'win32' ? binaryName.toLowerCase() : binaryName;
  return set.has(key);
}

function discoverMcpToolNames() {
  const fallback = [
    'send_message', 'receive_messages', 'interrupt_agent', 'get_agent_status', 'list_agents',
    'intercom_send', 'intercom_wake', 'intercom_watch', 'intercom_read', 'intercom_clear', 'intercom_list_peers'
  ];
  const serverPath = path.join(ROOT_DIR, 'src', 'mcp', 'server.js');
  const stamp = getFileStampSafe(serverPath);
  if (_mcpToolsCache.stamp === stamp && _mcpToolsCache.value) {
    return _mcpToolsCache.value;
  }
  let value = fallback;
  if (stamp !== 'missing') {
    try {
      const src = fs.readFileSync(serverPath, 'utf8');
      const blockMatch = src.match(/const\s+MCP_TOOLS\s*=\s*\[([\s\S]*?)\n\];/);
      if (blockMatch) {
        const found = [];
        const seen = new Set();
        const nameRe = /^\s*name\s*:\s*["']([a-z0-9_]+)["']/gm;
        let m;
        while ((m = nameRe.exec(blockMatch[1])) !== null) {
          if (!seen.has(m[1])) {
            seen.add(m[1]);
            found.push(m[1]);
          }
        }
        if (found.length > 0) value = found;
      }
    } catch {
      value = fallback;
    }
  }
  _mcpToolsCache = { stamp, value };
  return value;
}

function discoverCliCommandsCount() {
  const cliPath = path.join(ROOT_DIR, 'src', 'cli.js');
  const stamp = getFileStampSafe(cliPath);
  if (_cliCommandsCountCache.stamp === stamp && _cliCommandsCountCache.value !== null) {
    return _cliCommandsCountCache.value;
  }
  let value = 18;
  if (stamp !== 'missing') {
    try {
      const src = fs.readFileSync(cliPath, 'utf8');
      const blockMatch = src.match(/const\s+CLI_COMMANDS\s*=\s*\[([\s\S]*?)\];/);
      if (blockMatch) {
        const found = new Set();
        const cmdRe = /["']([a-z][a-z0-9-]*)["']/g;
        let m;
        while ((m = cmdRe.exec(blockMatch[1])) !== null) {
          found.add(m[1]);
        }
        if (found.size > 0) value = found.size;
      }
    } catch {
      value = 18;
    }
  }
  _cliCommandsCountCache = { stamp, value };
  return value;
}

function countTestsAndSuites() {
  const testDir = path.join(ROOT_DIR, 'test');
  const unitDir = path.join(testDir, 'unit');
  const helpersDir = path.join(testDir, 'helpers');
  const dirStamp = [testDir, unitDir, helpersDir].map(getFileStampSafe).join('|');
  if (_testStatsCache.stamp === dirStamp && _testStatsCache.suitesCount > 0) {
    return { suitesCount: _testStatsCache.suitesCount, testsCount: _testStatsCache.testsCount };
  }

  const testFiles = [];
  for (const dir of [testDir, unitDir, helpersDir]) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (entry.endsWith('.test.js')) {
          testFiles.push(path.join(dir, entry));
        }
      }
    } catch {}
  }

  let testsCount = 0;
  const testDeclRe = /^\s*(?:test|it)(?:\.(?:only|skip|todo))?\s*\(/gm;
  for (const file of testFiles) {
    try {
      const src = fs.readFileSync(file, 'utf8');
      const matches = src.match(testDeclRe);
      if (matches) testsCount += matches.length;
    } catch {}
  }

  const suitesCount = testFiles.length;
  _testStatsCache = { stamp: dirStamp, suitesCount, testsCount };
  return { suitesCount, testsCount };
}

function isRegularFileEntrySync(dirPath, entry) {
  if (!entry || entry.isSymbolicLink()) return false;
  if (entry.isFile()) return true;
  if (entry.isDirectory() || entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()) {
    return false;
  }
  try {
    const st = fs.lstatSync(path.join(dirPath, entry.name));
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isRealDirectoryEntrySync(dirPath, entry) {
  if (!entry || entry.isSymbolicLink()) return false;
  if (entry.isDirectory()) return true;
  if (entry.isFile() || entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()) {
    return false;
  }
  try {
    const st = fs.lstatSync(path.join(dirPath, entry.name));
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isPathInsideOrEqual(targetPath, baseDir) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const baseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
  if (process.platform === 'win32') {
    const normTarget = resolvedTarget.toLowerCase();
    return normTarget === resolvedBase.toLowerCase() || normTarget.startsWith(baseWithSep.toLowerCase());
  }
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(baseWithSep);
}

/**
 * Probes local environment (package metadata, PATH harnesses, MCP tools, CLI commands, and mesh peers).
 * Executes in-memory/filesystem checks only (<10ms, zero child spawns, zero stdout).
 * @returns {object}
 */
function probeLocalRuntime() {
  let pkg = {
    name: '@advance/intercom-global',
    version: '2.0.0',
    engines: { node: '>=18.0.0' },
    repository: { url: 'https://github.com/Suran123s/intercom-global' }
  };
  try {
    const pkgPath = path.join(ROOT_DIR, 'package.json');
    if (fs.existsSync(pkgPath)) {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    }
  } catch {}

  const pathExecs = scanPathExecutables();
  const harnesses = SUPPORTED_HARNESSES.map((h) => {
    const installed = h.binary ? isBinaryOnPath(h.binary, pathExecs) : false;
    return {
      ...h,
      installed,
      status: h.barredAuto ? 'BARRED_AUTO' : (installed ? 'INSTALLED' : 'AVAILABLE')
    };
  });

  const mcpToolNames = discoverMcpToolNames();
  const cliCommandsCount = discoverCliCommandsCount();
  const { suitesCount: testSuitesCount, testsCount: realTestsCount } = countTestsAndSuites();

  // Mesh peers & pending tasks (excluding ephemeral test mailboxes)
  const meshDir = getMeshDir();
  const activePeersSet = new Set();
  let activeTasksCount = 0;
  let totalTasksCount = 0;
  let sampleTaskId = `task-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-001`;
  let activeSessionsCount = 0;
  let sampleSessionId = `sess-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-001`;

  try {
    const regDir = path.join(meshDir, 'registry');
    const regEntries = safeReaddirSync(regDir, { baseDir: meshDir, withFileTypes: true });
    for (const entry of regEntries) {
      if (!isRegularFileEntrySync(regDir, entry)) continue;
      const f = entry.name;
      if (!f.endsWith('.json') || f === 'reuse-tracker.json') continue;
      try {
        const card = JSON.parse(safeReadFileSync(path.join(regDir, f), 'utf8', { baseDir: meshDir }));
        if (card && card.name && card.status !== 'OFFLINE' && !isEphemeralMailboxName(card.name)) {
          activePeersSet.add(sanitizeIdentifier(card.name));
        }
      } catch {}
    }
  } catch {}

  try {
    const inboxBase = path.join(meshDir, 'inbox');
    const inboxEntries = safeReaddirSync(inboxBase, { baseDir: meshDir, withFileTypes: true });
    for (const entry of inboxEntries) {
      if (!isRealDirectoryEntrySync(inboxBase, entry) || isEphemeralMailboxName(entry.name)) continue;
      activePeersSet.add(sanitizeIdentifier(entry.name));
      const peerInboxDir = path.join(inboxBase, entry.name);
      try {
        const files = safeReaddirSync(peerInboxDir, { baseDir: meshDir, withFileTypes: true })
          .filter((e) => isRegularFileEntrySync(peerInboxDir, e) && e.name.endsWith('.json'))
          .map((e) => e.name);
        activeTasksCount += files.length;
        totalTasksCount += files.length;
        if (files.length > 0) {
          sampleTaskId = sanitizeIdentifier(files[files.length - 1].replace(/\.json$/, '')) || sampleTaskId;
        }
      } catch {}
    }
  } catch {}

  try {
    const handoffsDir = path.join(meshDir, 'handoffs');
    const hFiles = safeReaddirSync(handoffsDir, { baseDir: meshDir, withFileTypes: true })
      .filter((e) => isRegularFileEntrySync(handoffsDir, e) && e.name.endsWith('.json'))
      .map((e) => e.name);
    totalTasksCount += hFiles.length;
    if (hFiles.length > 0) {
      sampleTaskId = sanitizeIdentifier(hFiles[hFiles.length - 1].replace(/\.json$/, '')) || sampleTaskId;
    }
  } catch {}

  try {
    const dlqDir = path.join(meshDir, 'dlq');
    totalTasksCount += safeReaddirSync(dlqDir, { baseDir: meshDir, withFileTypes: true })
      .filter((e) => isRegularFileEntrySync(dlqDir, e) && e.name.endsWith('.json'))
      .length;
  } catch {}

  try {
    const julesLedgerPath = getLedgerPath();
    const readOpts = isPathInsideOrEqual(julesLedgerPath, meshDir) ? { baseDir: meshDir } : {};
    const ledger = JSON.parse(safeReadFileSync(julesLedgerPath, 'utf8', readOpts));
    if (Array.isArray(ledger.activeSessions)) {
      activeSessionsCount = ledger.activeSessions.length;
      if (ledger.activeSessions.length > 0 && ledger.activeSessions[0].id) {
        sampleSessionId = sanitizeIdentifier(ledger.activeSessions[0].id) || sampleSessionId;
      }
    }
  } catch {}

  const rawRepoUrl = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url || '');
  const cleanRepoUrl = rawRepoUrl.replace(/^git\+/, '').replace(/\.git$/, '') || 'https://github.com/Suran123s/intercom-global';

  return {
    projectName: pkg.name || '@advance/intercom-global',
    projectVersion: pkg.version || '2.0.0',
    nodeMinVersion: pkg.engines?.node || '>=18.0.0',
    nodeVersion: process.version,
    repoUrl: cleanRepoUrl,
    cliCommand: 'intercom',
    cliCommandsCount,
    mcpServerName: 'intercom-global',
    mcpToolsCount: mcpToolNames.length,
    mcpToolsList: mcpToolNames.join(', '),
    testSuitesCount,
    testsCount: String(realTestsCount || testSuitesCount),
    harnesses,
    activePeers: Array.from(activePeersSet).filter(Boolean),
    activeTasksCount,
    totalTasksCount,
    sampleTaskId,
    activeSessionsCount,
    sampleSessionId,
    daemonPort: String(PORT || 4150),
    daemonUrl: `http://127.0.0.1:${PORT || 4150}`
  };
}

function loadCache(cachePath = DEFAULT_CACHE_PATH) {
  try {
    if (!cachePath || typeof cachePath !== 'string') return null;
    const meshDir = path.resolve(getMeshDir());
    const readOpts = isPathInsideOrEqual(cachePath, meshDir)
      ? { baseDir: meshDir }
      : {};
    const raw = safeReadFileSync(cachePath, 'utf8', readOpts);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveCacheAtomic(cachePath, snapshot) {
  if (!cachePath || !snapshot) return false;
  try {
    const serialized = JSON.stringify(snapshot, null, 2);
    safeAtomicWriteFileSync(cachePath, serialized, { encoding: 'utf8', mode: FILE_MODE });
    return true;
  } catch {
    return false;
  }
}

function isCacheFresh(cache, ttlMs = DEFAULT_TTL_MS) {
  if (!cache || typeof cache.syncedAtEpochMs !== 'number') return false;
  const effectiveTtl = cache.offlineFallback ? Math.min(ttlMs, OFFLINE_COOLDOWN_MS) : ttlMs;
  return (Date.now() - cache.syncedAtEpochMs) < effectiveTtl;
}

/**
 * Synchronizes live internet registries and local runtime probes, purifies results,
 * ranks models, and persists an atomic TTL cache with graceful offline fallback.
 * @param {object} [options]
 * @returns {Promise<object>}
 */
async function syncLiveRegistry(options = {}) {
  const cachePath = options.cachePath || process.env.INTERCOM_SCRAPE_CACHE || DEFAULT_CACHE_PATH;
  const ttlProvided = options.ttlMs !== undefined && options.ttlMs !== null && options.ttlMs !== '';
  const ttlParsed = ttlProvided ? Number(options.ttlMs) : NaN;
  const ttlMs = Number.isFinite(ttlParsed) && ttlParsed >= 0 ? ttlParsed : DEFAULT_TTL_MS;
  const timeoutProvided = options.timeoutMs !== undefined && options.timeoutMs !== null && options.timeoutMs !== '';
  const timeoutParsed = timeoutProvided ? Number(options.timeoutMs) : NaN;
  const timeoutMs = Number.isFinite(timeoutParsed) && timeoutParsed >= 0 ? timeoutParsed : DEFAULT_TIMEOUT_MS;
  const offline = Boolean(options.offline);
  const sources = Array.isArray(options.sources) ? options.sources : SCRAPE_SOURCES;

  const existingCache = loadCache(cachePath);
  if (!options.force && ttlMs > 0 && isCacheFresh(existingCache, ttlMs)) {
    const runtime = options.refreshRuntime === false && existingCache.runtime
      ? existingCache.runtime
      : probeLocalRuntime();
    return {
      ...existingCache,
      runtime,
      fromCache: true
    };
  }

  const rawDatasets = [];
  const sourceStatus = [];
  let npmLatestVersion = null;

  if (!offline) {
    const results = await Promise.allSettled(
      sources.map(async (src) => {
        const started = Date.now();
        const res = await fetchWithTimeout(src.url, {
          timeoutMs,
          fetchImpl: options.fetchImpl
        });
        return { src, res, durationMs: Date.now() - started };
      })
    );

    for (const settled of results) {
      if (settled.status !== 'fulfilled') {
        sourceStatus.push({ id: 'unknown', ok: false, error: settled.reason?.message || 'Fetch rejected' });
        continue;
      }
      const { src, res, durationMs } = settled.value;
      if (res.ok && res.json) {
        if (src.kind === 'npm') {
          const latest = sanitizeIdentifier(String(res.json['dist-tags']?.latest || res.json.version || ''));
          if (latest) npmLatestVersion = latest;
        } else {
          rawDatasets.push({ sourceId: src.id, data: res.json });
        }
        sourceStatus.push({ id: src.id, url: src.url, ok: true, durationMs });
      } else {
        sourceStatus.push({ id: src.id, url: src.url, ok: false, durationMs, error: res.error || 'No JSON payload' });
      }
    }
  }

  const onlineSucceeded = sourceStatus.some(s => s.ok);
  const completeSuccess = !offline
    && sources.length > 0
    && sourceStatus.length === sources.length
    && sourceStatus.every(s => s.ok);
  const hasCachedModels = Boolean(existingCache && Array.isArray(existingCache.models) && existingCache.models.length > 0);
  const usedCacheFallback = !completeSuccess && hasCachedModels;

  let purified;
  let offlineFallback = false;

  if (rawDatasets.length > 0) {
    const datasets = usedCacheFallback
      ? [{ sourceId: 'stale-cache', data: existingCache.models }, ...rawDatasets]
      : rawDatasets;
    purified = purifyScrapedData(datasets, { includeBaseline: true });
    offlineFallback = false;
  } else if (hasCachedModels) {
    offlineFallback = !onlineSucceeded;
    purified = {
      models: existingCache.models,
      freeModels: existingCache.freeModels || existingCache.models.filter(m => m.isFree),
      stats: existingCache.stats || {
        rawExtracted: 0,
        deduplicatedCount: existingCache.models.length,
        freeModelCount: (existingCache.freeModels || []).length,
        strippedInjections: 0
      }
    };
  } else {
    offlineFallback = !onlineSucceeded;
    purified = purifyScrapedData([], { includeBaseline: true });
  }

  const now = new Date();
  const runtime = probeLocalRuntime();
  if (npmLatestVersion && !runtime.latestNpmVersion) {
    runtime.latestNpmVersion = npmLatestVersion;
  }

  const flagshipExtras = purified.models.filter(
    m => m.id.toLowerCase().includes('claude') || m.id.toLowerCase().includes('gemini-3.6-flash')
  ).slice(0, 10);
  const topModels = purified.models.slice(0, 150);
  const topIds = new Set(topModels.map(m => m.id));
  for (const ex of flagshipExtras) {
    if (!topIds.has(ex.id)) topModels.push(ex);
  }

  const syncedAt = usedCacheFallback && existingCache.syncedAt
    ? existingCache.syncedAt
    : now.toISOString();
  const syncedAtEpochMs = usedCacheFallback && typeof existingCache.syncedAtEpochMs === 'number'
    ? existingCache.syncedAtEpochMs
    : now.getTime();

  const snapshot = {
    schemaVersion: 1,
    syncedAt,
    syncedAtEpochMs,
    ttlMs,
    offlineFallback,
    fromCache: false,
    sources: sourceStatus,
    models: topModels,
    freeModels: purified.freeModels.slice(0, 30),
    stats: purified.stats,
    runtime
  };

  const shouldPersist = options.writeCache !== false
    && (completeSuccess || onlineSucceeded || !existingCache);
  if (shouldPersist) {
    saveCacheAtomic(cachePath, snapshot);
  }

  return snapshot;
}

/**
 * Formats a clean Markdown table of purified models.
 * @param {object[]} models
 * @param {number} [limit=8]
 * @returns {string}
 */
function formatModelsMarkdownTable(models = [], limit = 8) {
  const rows = (Array.isArray(models) ? models : []).slice(0, limit);
  if (rows.length === 0) {
    return '| Model | Provider | Tier | Context | Reasoning | Score |\n|---|---|---|---|---|---|';
  }
  const header = '| Model | Provider | Tier | Context | Reasoning | Score |\n|---|---|---|---|---|---|';
  const body = rows.map((m) => {
    const tier = m.isFree ? 'FREE ($0.00)' : 'PAID';
    const ctx = m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : 'N/A';
    const reasoning = m.reasoning ? 'Yes' : 'No';
    return `| \`${m.id}\` | ${m.provider} | ${tier} | ${ctx} | ${reasoning} | ${m.score} |`;
  });
  return [header, ...body].join('\n');
}

/**
 * Formats a Markdown table of supported harnesses and Zero-Qoder compliance.
 * @param {object[]} harnesses
 * @returns {string}
 */
function formatHarnessesMarkdownTable(harnesses = []) {
  const list = Array.isArray(harnesses) && harnesses.length > 0 ? harnesses : SUPPORTED_HARNESSES;
  const header = '| Harness | Status | Streaming | Sessions | Reasoning | Zero-Qoder Policy |\n|---|---|---|---|---|---|';
  const body = list.map((h) => {
    const status = h.barredAuto ? 'BARRED_AUTO' : (h.installed ? 'INSTALLED' : 'AVAILABLE');
    const policy = h.barredAuto ? 'Explicit Free-Tier Only' : 'Compliant (Auto-Eligible)';
    return `| \`${h.name}\` | ${status} | ${h.streaming ? 'Yes' : 'No'} | ${h.sessions ? 'Yes' : 'No'} | ${h.reasoning ? 'Yes' : 'No'} | ${policy} |`;
  });
  return [header, ...body].join('\n');
}

/**
 * Builds the canonical UPPER_SNAKE_CASE dynamic template variable dictionary aligned
 * with ex-delegate-mcp's live-scraper schema.
 * @param {object} [snapshot]
 * @param {object} [overrides]
 * @returns {Record<string, string>}
 */
function buildDynamicContext(snapshot = null, overrides = {}) {
  const snap = snapshot || loadCache() || {
    syncedAt: new Date().toISOString(),
    ttlMs: DEFAULT_TTL_MS,
    sources: SCRAPE_SOURCES.map(s => ({ id: s.id, url: s.url, ok: false })),
    models: purifyScrapedData([], { includeBaseline: true }).models,
    freeModels: purifyScrapedData([], { includeBaseline: true }).freeModels,
    runtime: probeLocalRuntime()
  };

  const runtime = snap.runtime || probeLocalRuntime();
  const models = Array.isArray(snap.models) && snap.models.length > 0
    ? snap.models
    : purifyScrapedData([], { includeBaseline: true }).models;
  const freeModels = Array.isArray(snap.freeModels) && snap.freeModels.length > 0
    ? snap.freeModels
    : models.filter(m => m.isFree);

  const nowIso = new Date().toISOString();
  const currentDate = nowIso.slice(0, 10);

  const defaultModel = freeModels.find(m => m.id === 'opencode/glm-5.3-flash-free')?.id
    || freeModels.find(m => m.provider === 'opencode' && m.id.includes('glm-5.3-flash'))?.id
    || freeModels.find(m => m.provider === 'opencode')?.id
    || freeModels[0]?.id
    || 'opencode/glm-5.3-flash-free';
  const defaultFallbackModel = freeModels.find(m => m.id === 'opencode/deepseek-v4.1-flash-free')?.id
    || freeModels.find(m => m.provider === 'opencode' && m.id !== defaultModel)?.id
    || freeModels.find(m => m.id !== defaultModel && m.id.toLowerCase().includes('deepseek'))?.id
    || freeModels.find(m => m.id !== defaultModel)?.id
    || 'opencode/deepseek-v4.1-flash-free';
  const defaultScaffoldModel = freeModels.find(m => m.id === 'minimax/MiniMax-M3.1-Flash-Preview')?.id
    || models.find(m => m.provider === 'minimax' && m.id.toLowerCase().includes('m3.1-flash'))?.id
    || freeModels.find(m => m.provider === 'minimax')?.id
    || 'minimax/MiniMax-M3.1-Flash-Preview';
  const defaultJulesModel = models.find(m => m.id.toLowerCase() === 'google/gemini-3.6-flash')?.id?.split('/').pop()
    || models.find(m => m.id.toLowerCase().endsWith('/gemini-3.6-flash'))?.id?.split('/').pop()
    || 'gemini-3.6-flash';
  const defaultClaudeModel = models.find(m => m.provider === 'anthropic' && m.id.toLowerCase().includes('claude-sonnet'))?.id
    || models.find(m => m.id.toLowerCase().includes('claude-sonnet'))?.id
    || 'anthropic/claude-sonnet-4.6';

  const harnesses = Array.isArray(runtime.harnesses) && runtime.harnesses.length > 0
    ? runtime.harnesses
    : SUPPORTED_HARNESSES.map(h => ({ ...h, installed: false }));

  const activeNonBarred = harnesses.filter(h => !h.barredAuto && h.installed).map(h => h.name);
  const activeHarnessesStr = activeNonBarred.length > 0
    ? activeNonBarred.join(', ')
    : 'opencode, claude, hermes, pi (Zero-Qoder enforced)';

  const topFreeSlice = freeModels.slice(0, 5);
  const sourcesStr = (Array.isArray(snap.sources) && snap.sources.length > 0
    ? snap.sources.map(s => s.url || s.id).filter(Boolean)
    : SCRAPE_SOURCES.map(s => s.url)
  ).join(', ');

  const activePeers = Array.isArray(runtime.activePeers) ? runtime.activePeers : [];

  const vars = {
    // 1) Temporal & Sync
    CURRENT_DATE: currentDate,
    CURRENT_ISO_TIMESTAMP: nowIso,
    LAST_SYNCED_AT: snap.syncedAt || nowIso,
    CACHE_TTL_MINUTES: String(Math.max(1, Math.round((snap.ttlMs || DEFAULT_TTL_MS) / 60000))),
    SCRAPE_SOURCES: sourcesStr,

    // 2) Project & Tooling Metadata
    PROJECT_NAME: runtime.projectName || '@advance/intercom-global',
    PROJECT_VERSION: runtime.projectVersion || '2.0.0',
    NODE_MIN_VERSION: runtime.nodeMinVersion || '>=18.0.0',
    NODE_VERSION: runtime.nodeVersion || process.version,
    REPO_URL: runtime.repoUrl || 'https://github.com/Suran123s/intercom-global',
    CLI_COMMAND: runtime.cliCommand || 'intercom',
    CLI_COMMANDS_COUNT: String(runtime.cliCommandsCount ?? discoverCliCommandsCount()),
    MCP_SERVER_NAME: runtime.mcpServerName || 'intercom-global',
    MCP_TOOLS_COUNT: String(runtime.mcpToolsCount ?? discoverMcpToolNames().length),
    MCP_TOOLS_LIST: runtime.mcpToolsList || '',
    TEST_SUITES_COUNT: String(runtime.testSuitesCount ?? countTestsAndSuites().suitesCount),
    TESTS_COUNT: String(runtime.testsCount ?? countTestsAndSuites().testsCount),

    // 3) Harnesses & Zero-Qoder Routing
    DEFAULT_HARNESS: 'opencode',
    ACTIVE_HARNESSES: activeHarnessesStr,
    SUPPORTED_HARNESSES: harnesses.map(h => h.name).join(', '),
    HARNESSES_COUNT: String(harnesses.length),
    HARNESSES_TABLE: formatHarnessesMarkdownTable(harnesses),
    FALLBACK_CHAIN: 'opencode -> claude -> hermes -> local-mesh (Zero-Qoder enforced)',
    QODER_ALLOWED_MODELS: QODER_ALLOWED_MODELS.join(', '),

    // 4) Models & Purified Live Benchmarks
    DEFAULT_MODEL: defaultModel,
    DEFAULT_FALLBACK_MODEL: defaultFallbackModel,
    DEFAULT_SCAFFOLD_MODEL: defaultScaffoldModel,
    DEFAULT_JULES_MODEL: defaultJulesModel,
    DEFAULT_CLAUDE_MODEL: defaultClaudeModel,
    DEFAULT_QODER_FREE_MODEL: 'qwen3.8-flash',
    TOP_FREE_MODELS: topFreeSlice.map(m => m.id).join(', '),
    TOP_FREE_MODELS_COUNT: String(snap.stats?.freeModelCount ?? freeModels.length),
    LIVE_MODELS_TABLE: formatModelsMarkdownTable(models, 8),
    LIVE_FREE_MODELS_TABLE: formatModelsMarkdownTable(freeModels, 8),
    LIVE_MODEL_COUNT: String(snap.stats?.deduplicatedCount ?? models.length),

    // 5) Runtime Tasks, Sessions & Mesh Peers
    ACTIVE_TASKS_COUNT: String(runtime.activeTasksCount ?? 0),
    TOTAL_TASKS_COUNT: String(runtime.totalTasksCount ?? 0),
    SAMPLE_TASK_ID: runtime.sampleTaskId || `task-${currentDate.replace(/-/g, '')}-001`,
    ACTIVE_SESSIONS_COUNT: String(runtime.activeSessionsCount ?? 0),
    SAMPLE_SESSION_ID: runtime.sampleSessionId || `sess-${currentDate.replace(/-/g, '')}-001`,
    ACTIVE_PEERS_COUNT: String(activePeers.length),
    ACTIVE_PEERS_LIST: activePeers.length > 0 ? activePeers.join(', ') : 'none (register with intercom register)',
    DAEMON_URL: runtime.daemonUrl || `http://127.0.0.1:${PORT || 4150}`,
    DAEMON_PORT: String(runtime.daemonPort || PORT || 4150)
  };

  for (const [k, v] of Object.entries(overrides || {})) {
    if (v !== undefined && v !== null) {
      vars[k] = String(v);
    }
  }
  return vars;
}

/**
 * Hydrates `{{UPPER_SNAKE_CASE}}` template tokens in Markdown content while preserving
 * GitHub Actions `${{ ... }}` expressions and unknown tokens untouched.
 * @param {string} content
 * @param {Record<string, string>|object} [context]
 * @returns {string}
 */
function hydrateMarkdown(content, context = null) {
  if (typeof content !== 'string') return '';
  const vars = context && typeof context === 'object' && Object.prototype.hasOwnProperty.call(context, 'CURRENT_DATE')
    ? context
    : buildDynamicContext(null, context || {});

  return content.replace(/(?<!\$)\{\{([A-Z0-9_]+)\}\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      return String(vars[key]);
    }
    return match;
  });
}

/**
 * Schedules a non-blocking background scrape if cache is missing or stale.
 * Strictly emits zero stdout so MCP stdio JSON-RPC and CLI JSON outputs stay clean.
 * @param {object} [options] { mode?: 'subprocess'|'in-process', cachePath?: string, ttlMs?: number }
 * @returns {{ scheduled: boolean, reason: string }}
 */
function scheduleBackgroundSync(options = {}) {
  const disabled = process.env.INTERCOM_DISABLE_LIVE_SYNC === '1' || process.env.INTERCOM_DISABLE_LIVE_SYNC === 'true';
  if (disabled) {
    return { scheduled: false, reason: 'disabled-by-env' };
  }

  const enabled = process.env.INTERCOM_ENABLE_LIVE_SYNC === '1' || process.env.INTERCOM_ENABLE_LIVE_SYNC === 'true';
  if (!enabled) {
    return { scheduled: false, reason: 'opt-in-required' };
  }

  const cachePath = options.cachePath || process.env.INTERCOM_SCRAPE_CACHE || DEFAULT_CACHE_PATH;
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS;
  const existing = loadCache(cachePath);

  if (isCacheFresh(existing, ttlMs)) {
    return { scheduled: false, reason: 'cache-fresh' };
  }

  const inTestEnv = Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === 'test';
  if (inTestEnv && !options.fetchImpl) {
    return { scheduled: false, reason: 'disabled-in-test' };
  }

  const mode = options.mode || (options.fetchImpl ? 'in-process' : 'subprocess');
  if (mode === 'in-process') {
    setImmediate(() => {
      syncLiveRegistry({ ...options, cachePath, ttlMs, writeCache: options.writeCache !== false }).catch(() => {});
    });
    return { scheduled: true, reason: 'in-process' };
  }

  const scriptPath = path.join(ROOT_DIR, 'scripts', 'live-scrape-sync.js');
  if (!fs.existsSync(scriptPath)) {
    return { scheduled: false, reason: 'sync-script-missing' };
  }

  try {
    const child = spawn(process.execPath, [scriptPath, '--quiet'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        INTERCOM_SCRAPE_CACHE: cachePath
      }
    });
    if (typeof child.unref === 'function') {
      child.unref();
    }
    return { scheduled: true, reason: 'subprocess' };
  } catch (err) {
    return { scheduled: false, reason: err.message };
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TTL_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_CACHE_PATH,
  SCRAPE_SOURCES,
  QODER_ALLOWED_MODELS,
  SUPPORTED_HARNESSES,
  CURATED_BASELINE_MODELS,
  stripControlAndInvisible,
  decodeHtmlEntities,
  stripTrackingParamsFromText,
  stripPromptInjections,
  purifyContent,
  sanitizeIdentifier,
  isQoderFreeModel,
  enforceZeroQoderPolicy,
  scoreModel,
  normalizeModelRecord,
  purifyScrapedData,
  isBlockedIpAddress,
  resolveSafePublicUrl,
  assertSafePublicUrl,
  fetchWithTimeout,
  scrapeUrl,
  probeLocalRuntime,
  loadCache,
  saveCacheAtomic,
  isCacheFresh,
  syncLiveRegistry,
  formatModelsMarkdownTable,
  formatHarnessesMarkdownTable,
  buildDynamicContext,
  hydrateMarkdown,
  scheduleBackgroundSync
};
