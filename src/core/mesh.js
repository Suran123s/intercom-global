// src/core/mesh.js - Zero-Loss Discrete Atomic File-Mesh & Deadlock-Free CAS Advisory Locking
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getMeshDir, getFsyncMode } = require('../config');
const { MessageEnvelope, VALID_TYPES, VALID_PRIORITIES, UUID_REGEX } = require('./message');
const {
  DIR_MODE,
  FILE_MODE,
  CONTROL_CHARS_REGEX,
  DOS_DEVICE_REGEX,
  SecurityError,
  sleepSyncSafe: safeFsSleepSyncSafe,
  retryNtfsOperation,
  retryNtfsOperationSync,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  safeMkdir,
  safeMkdirSync,
  safeLstat,
  safeReaddir,
  safeReaddirSync,
  safeReadFile,
  safeReadFileSync,
  safeReadReverseChunks,
  safeReadReverseChunksSync,
  safeWriteFile,
  safeWriteFileSync,
  safeAppendFile,
  safeAppendFileSync,
  safeRename,
  safeRenameSync,
  safeUnlink,
  safeUnlinkSync,
  safeAtomicWriteFile,
  safeAtomicWriteFileSync,
  isActiveTempFile
} = require('./safe-fs');
const { metrics, logStructuredError } = require('./metrics');

function sleepSyncSafe(ms) {
  return safeFsSleepSyncSafe(ms);
}

// Strict path traversal and identifier regexes (ARCHITECTURE.md Section 8)
const PATH_TRAVERSAL_REGEX = /(\.\.|\/|\\|%2e%2e|%2f|%5c)/i;
const SAFE_IDENTIFIER_REGEX = /^[a-zA-Z0-9_\-]+$/;
const SAFE_LEGACY_IDENTIFIER_REGEX = /^[a-zA-Z0-9_\-#.]+$/;
const ENVELOPE_FILENAME_REGEX = /^\d+_[a-zA-Z0-9_\-]+\.json$/;

class LockTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LockTimeoutError';
  }
}

class LockLeaseLostError extends Error {
  constructor(message = 'Lock lease lost') {
    super(message);
    this.name = 'LockLeaseLostError';
    this.statusCode = 409;
  }
}

/**
 * Validates an agent identifier string strictly rejecting path traversal and DOS devices
 * @param {string} name 
 * @returns {string} clean name
 */
function validateAgentName(name) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new SecurityError('Invalid input: path component must be a non-empty string');
  }
  const trimmed = name.trim();
  if (trimmed.includes('\0')) {
    throw new SecurityError('Invalid input: null byte rejected');
  }
  if (PATH_TRAVERSAL_REGEX.test(trimmed)) {
    throw new SecurityError(`Path traversal attack rejected: "${trimmed}" contains illegal traversal tokens`);
  }
  if (DOS_DEVICE_REGEX.test(trimmed)) {
    throw new SecurityError(
      `Reserved Windows DOS/Win32 device name rejected: "${trimmed}". Extended device handles (CONIN$, CONOUT$, CLOCK$) are prohibited.`
    );
  }
  if (!SAFE_IDENTIFIER_REGEX.test(trimmed)) {
    throw new SecurityError(
      `Invalid agent identifier: "${trimmed}". Only alphanumeric, hyphen, and underscore characters are allowed.`
    );
  }
  return trimmed;
}

/**
 * Validates a legacy agent identifier allowing session-scoped ('#') and dotted ('.') names
 * while strictly rejecting null bytes, path traversal, leading dots, and reserved DOS devices.
 * @param {string} name
 * @returns {string} clean legacy name
 */
function validateLegacyAgentName(name) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new SecurityError('Invalid input: path component must be a non-empty string');
  }
  const trimmed = name.trim();
  if (trimmed.includes('\0')) {
    throw new SecurityError('Invalid input: null byte rejected');
  }
  if (PATH_TRAVERSAL_REGEX.test(trimmed)) {
    throw new SecurityError(`Path traversal attack rejected: "${trimmed}" contains illegal traversal tokens`);
  }
  if (trimmed.startsWith('.')) {
    throw new SecurityError(`Invalid legacy agent identifier: "${trimmed}" cannot start with a dot`);
  }
  if (DOS_DEVICE_REGEX.test(trimmed)) {
    throw new SecurityError(
      `Reserved Windows DOS/Win32 device name rejected: "${trimmed}". Extended device handles (CONIN$, CONOUT$, CLOCK$) are prohibited.`
    );
  }
  if (!SAFE_LEGACY_IDENTIFIER_REGEX.test(trimmed)) {
    throw new SecurityError(
      `Invalid legacy agent identifier: "${trimmed}". Only alphanumeric, hyphen, underscore, '#', and '.' characters are allowed.`
    );
  }
  if (trimmed.includes('#')) {
    const segments = trimmed.split('#');
    for (const seg of segments) {
      if (!seg || seg.startsWith('.')) {
        throw new SecurityError(`Invalid legacy session identifier segment in "${trimmed}"`);
      }
      if (DOS_DEVICE_REGEX.test(seg)) {
        throw new SecurityError(
          `Reserved Windows DOS/Win32 device name rejected in segment "${seg}" of "${trimmed}".`
        );
      }
    }
  }
  return trimmed;
}

/**
 * Sanitizes an agent name into a safe identifier
 * @param {string} name 
 * @returns {string}
 */
function sanitizeAgentName(name) {
  if (typeof name !== 'string') return 'unknown';
  let clean = name.replace(/\0/g, '').replace(/\\/g, '/');
  clean = path.basename(clean);
  clean = clean.replace(/[^a-zA-Z0-9_\-]/g, '_').replace(/^_+/, '');
  if (!clean || DOS_DEVICE_REGEX.test(clean)) {
    clean = clean ? `${clean}_safe` : 'agent_default';
  }
  return clean;
}

const ILLEGAL_CHARS_REGEX = /[<>:"/\\|?*\x00-\x1f\x7f]/g;
const TRAILING_DOTS_SPACES_REGEX = /[\s.]+$/;
const URL_ENCODED_REGEX = /(%2e|%2f|%5c|%00)/i;

function assertWithinBaseDir(baseDir, userInput, rawInput) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, rawInput);
  const baseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
  const isWin = process.platform === 'win32';
  const normBase = isWin ? baseWithSep.toLowerCase() : baseWithSep;
  const normTarget = isWin ? resolvedTarget.toLowerCase() : resolvedTarget;

  if (!normTarget.startsWith(normBase)) {
    throw new SecurityError(`Directory jail violation: "${userInput}" resolves outside "${baseDir}"`);
  }
  return resolvedTarget;
}

function assertSafePathComponent(userInput, adsLabel) {
  if (typeof userInput !== 'string' || userInput.trim() === '') {
    throw new SecurityError('Invalid input: path component must be a non-empty string');
  }
  if (userInput.includes('\0')) {
    throw new SecurityError('Invalid input: null byte rejected');
  }
  if (CONTROL_CHARS_REGEX.test(userInput)) {
    throw new SecurityError(`Invalid input: ASCII control characters rejected in "${userInput}"`);
  }
  const raw = userInput.trim();
  if (raw === '.') {
    throw new SecurityError('Path traversal attack rejected: "." resolves to base directory');
  }
  if (URL_ENCODED_REGEX.test(raw)) {
    throw new SecurityError(`Path traversal attack rejected: "${raw}" contains encoded traversal tokens`);
  }
  if (raw.includes(':')) {
    throw new SecurityError(`${adsLabel}: "${raw}" contains illegal colon`);
  }
  if (PATH_TRAVERSAL_REGEX.test(raw)) {
    throw new SecurityError(`Path traversal attack rejected: "${raw}" contains illegal traversal tokens`);
  }
  if (DOS_DEVICE_REGEX.test(raw)) {
    throw new SecurityError(
      `Reserved Windows DOS/Win32 device name rejected: "${raw}". Extended device handles (CONIN$, CONOUT$, CLOCK$) are prohibited.`
    );
  }
  return raw;
}

/**
 * Resolves safe path within baseDir, preventing directory breakout, ADS streams, control chars, DOS devices, and null bytes
 * @param {string} baseDir 
 * @param {string} userInput 
 * @returns {string}
 */
function resolveSafePath(baseDir, userInput) {
  const raw = assertSafePathComponent(userInput, 'NTFS Alternate Data Stream (ADS) or drive-letter attack rejected');
  return assertWithinBaseDir(baseDir, userInput, raw);
}

/**
 * Rigorously sanitizes an input string into a safe Windows NTFS filename
 * @param {string} name 
 * @param {string} [fallback='safe_file'] 
 * @returns {string} clean filename
 */
function sanitizeWindowsFilename(name, fallback = 'safe_file') {
  if (typeof name !== 'string') return fallback;

  let clean = name.replace(/\0/g, '').trim();
  try {
    clean = decodeURIComponent(clean);
  } catch {}

  clean = path.basename(clean.replace(/\\/g, '/'));
  clean = clean.replace(ILLEGAL_CHARS_REGEX, '_');
  clean = clean.replace(TRAILING_DOTS_SPACES_REGEX, '');

  if (!clean || DOS_DEVICE_REGEX.test(clean)) {
    clean = clean ? `safe_${clean}` : fallback;
  }

  if (clean.length > 255) {
    clean = clean.slice(0, 255);
    clean = clean.replace(TRAILING_DOTS_SPACES_REGEX, '');
  }

  return clean || fallback;
}

/**
 * Rigorously validates and resolves a safe path within a base directory,
 * preventing Windows path traversal, ADS streams, control chars, DOS devices, null bytes, and directory jail breakouts.
 * @param {string} baseDir 
 * @param {string} userInput 
 * @returns {string} safe absolute path
 */
function sanitizeWindowsPath(baseDir, userInput) {
  const raw = assertSafePathComponent(userInput, 'NTFS Alternate Data Stream (ADS) attack rejected');
  return assertWithinBaseDir(baseDir, userInput, raw);
}

/**
 * Normalizes encoding/options for mesh atomic writes and dynamically resolves
 * omitted `fsync` from `INTERCOM_FSYNC_MODE` (`strict` => true, otherwise false)
 * while preserving explicit caller overrides (`{ fsync: true }` / `{ fsync: false }`).
 * @param {string|object} [encodingOrOpts='utf8']
 * @returns {object}
 */
function resolveAtomicWriteOptions(encodingOrOpts = 'utf8') {
  const opts = typeof encodingOrOpts === 'string'
    ? { encoding: encodingOrOpts }
    : (encodingOrOpts && typeof encodingOrOpts === 'object' ? { ...encodingOrOpts } : {});
  if (opts.fsync === undefined) {
    opts.fsync = getFsyncMode() === 'strict';
  }
  return opts;
}

/**
 * Atomically writes data to targetPath via a unique temporary file + rename with NTFS retry,
 * owner-only POSIX modes (0o700 dirs, 0o600 files), and symlink defense.
 * Honors INTERCOM_FSYNC_MODE when opts.fsync is omitted.
 * @param {string} targetPath
 * @param {string|Buffer} data
 * @param {string|object} [encodingOrOpts='utf8']
 */
async function atomicWriteFile(targetPath, data, encodingOrOpts = 'utf8') {
  return safeAtomicWriteFile(targetPath, data, resolveAtomicWriteOptions(encodingOrOpts));
}

/**
 * Synchronous atomic write via unique temporary file + rename with NTFS retry,
 * owner-only POSIX modes (0o700 dirs, 0o600 files), and symlink defense.
 * Honors INTERCOM_FSYNC_MODE when opts.fsync is omitted.
 * @param {string} targetPath
 * @param {string|Buffer} data
 * @param {string|object} [encodingOrOpts='utf8']
 */
function atomicWriteFileSync(targetPath, data, encodingOrOpts = 'utf8') {
  return safeAtomicWriteFileSync(targetPath, data, resolveAtomicWriteOptions(encodingOrOpts));
}

/**
 * Ensures standard mesh subdirectories exist with owner-only POSIX permissions (0o700)
 * @param {string} [meshDir]
 */
function ensureMeshDirs(meshDir = getMeshDir()) {
  const dirs = [
    meshDir,
    path.join(meshDir, 'inbox'),
    path.join(meshDir, 'locks'),
    path.join(meshDir, 'archive'),
    path.join(meshDir, 'registry'),
    path.join(meshDir, 'interrupts'),
    path.join(meshDir, 'handoffs'),
    path.join(meshDir, 'heartbeats'),
    path.join(meshDir, 'sessions'),
    path.join(meshDir, 'dlq'),
    path.join(meshDir, 'dlq', 'poison')
  ];
  for (const d of dirs) {
    try {
      safeMkdirSync(d, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }
}

/**
 * Returns the inbox directory for a given agent
 * @param {string} agentName 
 * @param {string} [meshDir]
 * @returns {string}
 */
function getInboxDir(agentName, meshDir = getMeshDir()) {
  const clean = validateAgentName(agentName);
  const inboxBase = path.join(meshDir, 'inbox');
  const target = resolveSafePath(inboxBase, clean);
  if (!fs.existsSync(target)) {
    safeMkdirSync(target, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
  } else {
    assertNoSymlinkPathSync(target, meshDir);
  }
  return target;
}

/**
 * Asynchronously returns and prepares the inbox directory for a given agent
 * without calling fs.existsSync or assertNoSymlinkPathSync on the event loop.
 * @param {string} agentName
 * @param {string} [meshDir]
 * @returns {Promise<string>}
 */
async function getInboxDirAsync(agentName, meshDir = getMeshDir()) {
  const clean = validateAgentName(agentName);
  const inboxBase = path.join(meshDir, 'inbox');
  const target = resolveSafePath(inboxBase, clean);
  try {
    const st = await fs.promises.lstat(target);
    if (st.isSymbolicLink()) {
      throw new SecurityError(`Symlink rejected in mesh path: "${target}"`);
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') {
      await safeMkdir(target, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
    } else {
      throw err;
    }
  }
  return target;
}

function shouldMirrorAntigravityWorkspace(options = {}) {
  if (options && options.mirrorAntigravityWorkspace === true) return true;
  const flag = String(process.env.INTERCOM_MIRROR_ANTIGRAVITY_WORKSPACE || '').trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

async function mirrorAntigravityInbox(cleanRecipient, finalFileName, serialized, primaryInboxDir, options = {}) {
  if (cleanRecipient.toLowerCase() !== 'antigravity') return;
  if (!shouldMirrorAntigravityWorkspace(options)) return;
  try {
    const workspaceInbox = path.resolve(process.cwd(), '.agents', 'mesh', 'inbox', 'antigravity');
    if (workspaceInbox !== primaryInboxDir) {
      const targetPath = resolveSafePath(workspaceInbox, finalFileName);
      const shouldFsync = (options && typeof options.fsync === 'boolean')
        ? options.fsync
        : getFsyncMode() === 'strict';
      await atomicWriteFile(targetPath, serialized, { baseDir: process.cwd(), fsync: shouldFsync });
    }
  } catch {}
}

function mirrorAntigravityInboxSync(cleanRecipient, finalFileName, serialized, primaryInboxDir, options = {}) {
  if (cleanRecipient.toLowerCase() !== 'antigravity') return;
  if (!shouldMirrorAntigravityWorkspace(options)) return;
  try {
    const workspaceInbox = path.resolve(process.cwd(), '.agents', 'mesh', 'inbox', 'antigravity');
    if (workspaceInbox !== primaryInboxDir) {
      const targetPath = resolveSafePath(workspaceInbox, finalFileName);
      const shouldFsync = (options && typeof options.fsync === 'boolean')
        ? options.fsync
        : getFsyncMode() === 'strict';
      atomicWriteFileSync(targetPath, serialized, { baseDir: process.cwd(), fsync: shouldFsync });
    }
  } catch {}
}

/**
 * Generic Least-Recently-Used (LRU) Cache backed by ES6 Map insertion ordering.
 * Guarantees O(1) get and set with automatic bound enforcement.
 */
class LruCache {
  /**
   * @param {number} maxEntries - Maximum number of items before LRU eviction
   */
  constructor(maxEntries = 500) {
    this.maxEntries = Math.max(1, maxEntries);
    this.cache = new Map();
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }

  get(key) {
    if (!this.cache.has(key)) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    const value = this.cache.get(key);
    this.cache.delete(key);
    this.cache.set(key, value);
    return value;
  }

  set(key, value) {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
        this.evictions++;
      }
    }
    this.cache.set(key, value);
    return this;
  }

  has(key) {
    return this.cache.has(key);
  }

  delete(key) {
    return this.cache.delete(key);
  }

  clear() {
    this.cache.clear();
  }

  get size() {
    return this.cache.size;
  }

  keys() {
    return this.cache.keys();
  }

  values() {
    return this.cache.values();
  }

  entries() {
    return this.cache.entries();
  }

  [Symbol.iterator]() {
    return this.cache[Symbol.iterator]();
  }

  forEach(callback, thisArg) {
    return this.cache.forEach(callback, thisArg);
  }

  getStats() {
    return {
      size: this.cache.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions
    };
  }
}

// Bounded in-memory caches
const MAX_INBOX_DIR_CACHE_ENTRIES = 500;
const MAX_FILE_CACHE_ENTRIES = 5000;
const MAX_CHANNEL_METADATA_CACHE_ENTRIES = 500;
const MAX_MAILBOX_SUMMARY_CACHE_ENTRIES = 500;

const inboxDirCache = new LruCache(MAX_INBOX_DIR_CACHE_ENTRIES);
const fileEnvelopeCache = new LruCache(MAX_FILE_CACHE_ENTRIES);
const channelMetadataCache = new LruCache(MAX_CHANNEL_METADATA_CACHE_ENTRIES);
const mailboxSummaryCache = new LruCache(MAX_MAILBOX_SUMMARY_CACHE_ENTRIES);

/**
 * Invalidates cached inbox directory, mailbox summary, and optional envelope file entries.
 * @param {string} inboxDir
 * @param {string} [filePath]
 */
function invalidateInboxCache(inboxDir, filePath = null) {
  if (inboxDir) {
    inboxDirCache.delete(inboxDir);
    mailboxSummaryCache.delete(path.resolve(inboxDir));
  }
  if (filePath) fileEnvelopeCache.delete(filePath);
}

/**
 * Invalidates cached channel metadata entries for one or more channel file paths.
 * @param {...string} filePaths
 */
function invalidateChannelMetadataCache(...filePaths) {
  for (const fp of filePaths) {
    if (fp) channelMetadataCache.delete(path.resolve(fp));
  }
}

/**
 * Resets the in-memory inbox, file payload, channel metadata, and mailbox summary caches
 */
function clearMeshCache() {
  inboxDirCache.clear();
  fileEnvelopeCache.clear();
  channelMetadataCache.clear();
  mailboxSummaryCache.clear();
}

function getMeshCacheStats() {
  return {
    inboxDirCache: inboxDirCache.getStats(),
    fileEnvelopeCache: fileEnvelopeCache.getStats(),
    channelMetadataCache: channelMetadataCache.getStats(),
    mailboxSummaryCache: mailboxSummaryCache.getStats()
  };
}

function validateEnvelopeFilenameFields(envelope) {
  if (!envelope || typeof envelope !== 'object') {
    throw new SecurityError('Invalid envelope: must be a non-null object');
  }
  const id = envelope.id;
  if (typeof id !== 'string' || id.trim() === '' || id !== id.trim()) {
    throw new SecurityError(`Invalid envelope id: "${id}" must be a non-empty trimmed string`);
  }
  if (CONTROL_CHARS_REGEX.test(id) || PATH_TRAVERSAL_REGEX.test(id)) {
    throw new SecurityError(`Unsafe envelope id rejected: "${id}"`);
  }
  if (DOS_DEVICE_REGEX.test(id)) {
    throw new SecurityError(`Reserved Windows DOS/Win32 device name rejected as envelope id: "${id}"`);
  }
  if (!SAFE_IDENTIFIER_REGEX.test(id)) {
    throw new SecurityError(`Invalid envelope id "${id}": only alphanumeric, hyphen, and underscore characters are allowed`);
  }
  if (!Number.isInteger(envelope.epochMs) || envelope.epochMs < 0) {
    throw new SecurityError(`Invalid envelope epochMs: "${envelope.epochMs}" must be a non-negative integer`);
  }
  return envelope;
}

function normalizeEnvelope(cleanRecipient, envelopeData) {
  let envelope;
  if (envelopeData instanceof MessageEnvelope) {
    envelope = envelopeData;
  } else if (envelopeData && typeof envelopeData.toJSON === 'function') {
    envelope = envelopeData;
  } else {
    envelope = MessageEnvelope.create({ ...envelopeData, recipient: cleanRecipient });
  }
  return validateEnvelopeFilenameFields(envelope);
}

function buildEnvelopeFromParsed(parsed) {
  const env = new MessageEnvelope(parsed);
  if (parsed && parsed.status !== undefined) env.status = parsed.status;
  if (parsed && parsed.statusUpdatedAt !== undefined) env.statusUpdatedAt = parsed.statusUpdatedAt;
  if (parsed && parsed.result !== undefined) env.result = parsed.result;
  if (parsed && parsed.deadLetterReason !== undefined) env.deadLetterReason = parsed.deadLetterReason;
  return env;
}

function freezeEnvelopeDeep(env) {
  if (!env || typeof env !== 'object') return env;
  if (env.payload && typeof env.payload === 'object') Object.freeze(env.payload);
  if (env.metadata && typeof env.metadata === 'object') Object.freeze(env.metadata);
  return Object.freeze(env);
}

function cloneEnvelope(env) {
  if (!env) return env;
  const raw = typeof env.toJSON === 'function' ? env.toJSON() : { ...env };
  if (raw.payload && typeof raw.payload === 'object') {
    raw.payload = typeof structuredClone === 'function'
      ? structuredClone(raw.payload)
      : JSON.parse(JSON.stringify(raw.payload));
  }
  if (raw.metadata && typeof raw.metadata === 'object') {
    raw.metadata = typeof structuredClone === 'function'
      ? structuredClone(raw.metadata)
      : JSON.parse(JSON.stringify(raw.metadata));
  }
  const cloned = new MessageEnvelope(raw);
  if (env.status !== undefined) cloned.status = env.status;
  if (env.statusUpdatedAt !== undefined) cloned.statusUpdatedAt = env.statusUpdatedAt;
  if (env.result !== undefined) cloned.result = env.result;
  if (env.deadLetterReason !== undefined) cloned.deadLetterReason = env.deadLetterReason;
  return cloned;
}

/**
 * Writes a discrete message envelope atomically into the recipient's inbox
 * Pattern: mesh/inbox/<recipient>/<timestamp>_<uuid>.json
 * @param {string} recipient 
 * @param {MessageEnvelope|object} envelopeData 
 * @param {object} [options]
 * @returns {Promise<{ messageId: string, path: string, envelope: MessageEnvelope }>}
 */
async function writeMessage(recipient, envelopeData, options = {}) {
  const cleanRecipient = validateAgentName(recipient);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const envelope = normalizeEnvelope(cleanRecipient, envelopeData);

  if (!options || options._skipLegacyMigration !== true) {
    const legacyFile = getInboxFile(cleanRecipient, meshDir);
    let hasLegacy = false;
    try {
      await fs.promises.access(legacyFile);
      hasLegacy = true;
    } catch {}
    if (hasLegacy) {
      try {
        await migrateLegacyMailboxAsync(cleanRecipient, {
          meshDir,
          timeoutMs: options && options.timeoutMs
        });
      } catch (migErr) {
        if (migErr instanceof SecurityError) throw migErr;
      }
    }
  }

  const inboxDir = await getInboxDirAsync(cleanRecipient, meshDir);
  if (typeof envelope.id === 'string') {
    envelope.id = envelope.id.toLowerCase();
  }
  const finalFileName = `${envelope.epochMs}_${envelope.id}.json`;
  const finalFilePath = resolveSafePath(inboxDir, finalFileName);
  const serialized = JSON.stringify(envelope.toJSON ? envelope.toJSON() : envelope, null, 2);
  const shouldFsync = (options && typeof options.fsync === 'boolean')
    ? options.fsync
    : getFsyncMode() === 'strict';

  const persistEnvelope = async () => {
    await atomicWriteFile(finalFilePath, serialized, { baseDir: meshDir, fsync: shouldFsync });
    await mirrorAntigravityInbox(cleanRecipient, finalFileName, serialized, inboxDir, { ...options, fsync: shouldFsync });
  };

  if (options && options.noOverwrite === true) {
    const lockOpts = { meshDir };
    if (options && typeof options.timeoutMs === 'number') lockOpts.timeoutMs = options.timeoutMs;
    if (options && typeof options.ttlMs === 'number') lockOpts.ttlMs = options.ttlMs;
    await withLock(cleanRecipient, async () => {
      const existingIds = await collectExistingDiscreteIdsAsync(inboxDir, meshDir, { strict: true });
      const normalizedId = String(envelope.id).toLowerCase();
      let fileExists = existingIds.has(normalizedId);
      if (!fileExists) {
        try {
          await fs.promises.access(finalFilePath);
          fileExists = true;
        } catch (accessErr) {
          if (accessErr && accessErr.code !== 'ENOENT') throw accessErr;
        }
      }
      if (fileExists) {
        const err = new Error(`Message envelope with id "${envelope.id}" already exists in inbox for "${cleanRecipient}"`);
        err.code = 'EEXIST';
        err.statusCode = 409;
        throw err;
      }
      await persistEnvelope();
    }, lockOpts);
  } else {
    await persistEnvelope();
  }

  invalidateInboxCache(inboxDir, finalFilePath);
  metrics.recordMessageSent(envelope.type, envelope.priority, cleanRecipient);

  return {
    messageId: envelope.id,
    path: finalFilePath,
    envelope
  };
}

/**
 * Synchronous variant of discrete atomic message writing
 * @param {string} recipient 
 * @param {MessageEnvelope|object} envelopeData 
 * @param {object} [options]
 * @returns {{ messageId: string, path: string, envelope: MessageEnvelope }}
 */
function writeMessageSync(recipient, envelopeData, options = {}) {
  const cleanRecipient = validateAgentName(recipient);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const envelope = normalizeEnvelope(cleanRecipient, envelopeData);

  if (!options || options._skipLegacyMigration !== true) {
    const legacyFile = getInboxFile(cleanRecipient, meshDir);
    if (fs.existsSync(legacyFile)) {
      try {
        migrateLegacyMailboxSync(cleanRecipient, {
          meshDir,
          timeoutMs: options && options.timeoutMs
        });
      } catch (migErr) {
        if (migErr instanceof SecurityError) throw migErr;
      }
    }
  }

  const inboxDir = getInboxDir(cleanRecipient, meshDir);
  const finalFileName = `${envelope.epochMs}_${envelope.id}.json`;
  const finalFilePath = resolveSafePath(inboxDir, finalFileName);
  const serialized = JSON.stringify(envelope.toJSON ? envelope.toJSON() : envelope, null, 2);

  atomicWriteFileSync(finalFilePath, serialized, { baseDir: meshDir });
  mirrorAntigravityInboxSync(cleanRecipient, finalFileName, serialized, inboxDir, options);

  invalidateInboxCache(inboxDir, finalFilePath);
  metrics.recordMessageSent(envelope.type, envelope.priority, cleanRecipient);

  return {
    messageId: envelope.id,
    path: finalFilePath,
    envelope
  };
}

/**
 * Writes a batch of discrete message envelopes into the recipient's inbox
 * under a single directory CAS advisory lock, maximizing Windows NTFS throughput.
 * 
 * @param {string} recipient - Validated agent name
 * @param {Array<MessageEnvelope|object>} envelopesData - Array of envelopes to write
 * @param {object} [options]
 * @param {number} [options.lockTtlMs] - Custom lock TTL (defaults to dynamic based on batch size)
 * @param {number} [options.timeoutMs=15000] - Lock acquisition timeout
 * @returns {Promise<Array<{ messageId: string, path: string, envelope: MessageEnvelope }>>}
 */
async function writeMessagesBatch(recipient, envelopesData, options = {}) {
  const cleanRecipient = validateAgentName(recipient);
  if (!Array.isArray(envelopesData) || envelopesData.length === 0) {
    return [];
  }

  const meshDir = (options && options.meshDir) || getMeshDir();
  const batchCount = envelopesData.length;
  const lockTtlMs = options.lockTtlMs || Math.max(5000, batchCount * 50);
  const timeoutMs = options.timeoutMs || 15000;
  const shouldFsync = (options && typeof options.fsync === 'boolean')
    ? options.fsync
    : getFsyncMode() === 'strict';
  const lockOptions = { ttlMs: lockTtlMs, timeoutMs, meshDir, renew: true, fsync: shouldFsync };
  if (options && Number.isFinite(options.renewIntervalMs) && options.renewIntervalMs > 0) {
    lockOptions.renewIntervalMs = options.renewIntervalMs;
  }

  return await withLock(cleanRecipient, async (lockHandle) => {
    if (!options || options._skipLegacyMigration !== true) {
      const legacyFile = getInboxFile(cleanRecipient, meshDir);
      let hasLegacy = false;
      try {
        await fs.promises.access(legacyFile);
        hasLegacy = true;
      } catch {}
      if (hasLegacy) {
        try {
          await migrateLegacyMailboxAsync(cleanRecipient, {
            meshDir,
            timeoutMs,
            _alreadyLocked: true
          });
        } catch (migErr) {
          if (migErr instanceof SecurityError) throw migErr;
        }
      }
    }

    const inboxDir = await getInboxDirAsync(cleanRecipient, meshDir);
    const results = [];
    const now = Date.now();

    const prepared = envelopesData.map((data, idx) => {
      const envelope = normalizeEnvelope(cleanRecipient, data);
      envelope.epochMs = (envelope.epochMs || now) + idx;
      return validateEnvelopeFilenameFields(envelope);
    });

    for (let i = 0; i < prepared.length; i++) {
      const envelope = prepared[i];
      if (lockHandle && lockHandle.leaseLost) {
        if (lockHandle.leaseError instanceof SecurityError) throw lockHandle.leaseError;
        throw new Error(`Lock lease lost before writing batch envelope "${envelope.id}"`);
      }
      const finalFileName = `${envelope.epochMs}_${envelope.id}.json`;
      const finalFilePath = resolveSafePath(inboxDir, finalFileName);
      const serialized = JSON.stringify(envelope.toJSON ? envelope.toJSON() : envelope, null, 2);

      await atomicWriteFile(finalFilePath, serialized, { baseDir: meshDir, fsync: shouldFsync });
      await mirrorAntigravityInbox(cleanRecipient, finalFileName, serialized, inboxDir, { ...options, fsync: shouldFsync });
      fileEnvelopeCache.delete(finalFilePath);
      metrics.recordMessageSent(envelope.type, envelope.priority, cleanRecipient);

      results.push({
        messageId: envelope.id,
        path: finalFilePath,
        envelope
      });
    }

    invalidateInboxCache(inboxDir);
    return results;
  }, lockOptions);
}

/**
 * Synchronous variant of writeMessagesBatch
 * @param {string} recipient 
 * @param {Array<MessageEnvelope|object>} envelopesData 
 * @param {object} [options]
 * @returns {Array<{ messageId: string, path: string, envelope: MessageEnvelope }>}
 */
function writeMessagesBatchSync(recipient, envelopesData, options = {}) {
  const cleanRecipient = validateAgentName(recipient);
  if (!Array.isArray(envelopesData) || envelopesData.length === 0) {
    return [];
  }

  const meshDir = (options && options.meshDir) || getMeshDir();
  const batchCount = envelopesData.length;
  const lockTtlMs = options.lockTtlMs || Math.max(5000, batchCount * 50);
  const timeoutMs = options.timeoutMs || 15000;
  const shouldFsync = (options && typeof options.fsync === 'boolean')
    ? options.fsync
    : getFsyncMode() === 'strict';

  return withLockSync(cleanRecipient, () => {
    if (!options || options._skipLegacyMigration !== true) {
      const legacyFile = getInboxFile(cleanRecipient, meshDir);
      if (fs.existsSync(legacyFile)) {
        try {
          migrateLegacyMailboxSync(cleanRecipient, {
            meshDir,
            timeoutMs,
            _alreadyLocked: true
          });
        } catch (migErr) {
          if (migErr instanceof SecurityError) throw migErr;
        }
      }
    }

    const inboxDir = getInboxDir(cleanRecipient, meshDir);
    const results = [];
    const now = Date.now();

    const prepared = envelopesData.map((data, idx) => {
      const envelope = normalizeEnvelope(cleanRecipient, data);
      envelope.epochMs = (envelope.epochMs || now) + idx;
      return validateEnvelopeFilenameFields(envelope);
    });

    for (let i = 0; i < prepared.length; i++) {
      const envelope = prepared[i];
      const finalFileName = `${envelope.epochMs}_${envelope.id}.json`;
      const finalFilePath = resolveSafePath(inboxDir, finalFileName);
      const serialized = JSON.stringify(envelope.toJSON ? envelope.toJSON() : envelope, null, 2);

      atomicWriteFileSync(finalFilePath, serialized, { baseDir: meshDir, fsync: shouldFsync });
      mirrorAntigravityInboxSync(cleanRecipient, finalFileName, serialized, inboxDir, { ...options, fsync: shouldFsync });
      fileEnvelopeCache.delete(finalFilePath);
      metrics.recordMessageSent(envelope.type, envelope.priority, cleanRecipient);

      results.push({
        messageId: envelope.id,
        path: finalFilePath,
        envelope
      });
    }

    invalidateInboxCache(inboxDir);
    return results;
  }, { ttlMs: lockTtlMs, timeoutMs, meshDir, fsync: shouldFsync });
}

function findDiscreteFilenameCandidates(files, targetId) {
  const suffix = `_${targetId}.json`;
  const matched = [];
  const fallback = [];
  for (const f of files) {
    if (f.startsWith('.tmp') || f.endsWith('.tmp') || !f.endsWith('.json')) continue;
    if (/^\d+_/.test(f) && f.endsWith(suffix)) {
      const sepIdx = f.indexOf('_');
      if (f.slice(sepIdx + 1, -5) === targetId) {
        matched.push(f);
        continue;
      }
    }
    fallback.push(f);
  }
  return { matched, fallback };
}

/**
 * Atomically updates a discrete inbox envelope matching msgId under mailbox CAS lock.
 * Matches ${epochMs}_${id}.json suffix first (O(1) disk I/O), falling back to full scan only if unmatched.
 * Invalidates both fileEnvelopeCache and inboxDirCache.
 * @param {string} agentName
 * @param {string} msgId
 * @param {(msg: object) => object} updaterFn
 * @param {object} [options]
 * @returns {object|null}
 */
function updateDiscreteEnvelopeSync(agentName, msgId, updaterFn, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const inboxDir = path.join(meshDir, 'inbox', cleanRecipient);
  assertNoSymlinkPathSync(inboxDir, meshDir);
  if (!fs.existsSync(inboxDir)) return null;

  const targetId = String(msgId);
  const shouldFsync = (options && typeof options.fsync === 'boolean')
    ? options.fsync
    : getFsyncMode() === 'strict';

  return withLockSync(cleanRecipient, () => {
    if (!fs.existsSync(inboxDir)) return null;
    const files = retryNtfsOperationSync(() => fs.readdirSync(inboxDir));
    const { matched, fallback } = findDiscreteFilenameCandidates(files, targetId);

    const tryUpdateFiles = (candidateFiles) => {
      for (const f of candidateFiles) {
        const fullPath = path.join(inboxDir, f);
        try {
          const raw = retryNtfsOperationSync(() => safeReadFileSync(fullPath, 'utf8', { baseDir: meshDir }));
          const parsed = JSON.parse(raw);
          if (parsed && String(parsed.id) === targetId) {
            const updated = updaterFn(parsed);
            atomicWriteFileSync(fullPath, JSON.stringify(updated, null, 2), { baseDir: meshDir, fsync: shouldFsync });
            invalidateInboxCache(inboxDir, fullPath);
            return updated;
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
        }
      }
      return null;
    };

    const suffixHit = tryUpdateFiles(matched);
    if (suffixHit !== null) return suffixHit;
    return tryUpdateFiles(fallback);
  }, { meshDir });
}

/**
 * Asynchronously and atomically updates a discrete inbox envelope matching msgId under mailbox CAS lock.
 * Matches ${epochMs}_${id}.json suffix first (O(1) disk I/O), falling back to full scan only if unmatched.
 * Uses setTimeout-backed async CAS lock (never blocks event loop with Atomics.wait).
 * @param {string} agentName
 * @param {string} msgId
 * @param {(msg: object) => object} updaterFn
 * @param {object} [options]
 * @returns {Promise<object|null>}
 */
async function updateDiscreteEnvelopeAsync(agentName, msgId, updaterFn, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const inboxDir = path.join(meshDir, 'inbox', cleanRecipient);
  await assertNoSymlinkPath(inboxDir, meshDir);
  try {
    await fs.promises.lstat(inboxDir);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }

  const targetId = String(msgId);
  const shouldFsync = (options && typeof options.fsync === 'boolean')
    ? options.fsync
    : getFsyncMode() === 'strict';

  const lockOptions = { meshDir, renew: true };
  if (options && Number.isFinite(options.ttlMs) && options.ttlMs > 0) {
    lockOptions.ttlMs = options.ttlMs;
  }
  if (options && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
    lockOptions.timeoutMs = options.timeoutMs;
  }
  if (options && Number.isFinite(options.renewIntervalMs) && options.renewIntervalMs > 0) {
    lockOptions.renewIntervalMs = options.renewIntervalMs;
  }

  return withLock(cleanRecipient, async (lockHandle) => {
    await assertNoSymlinkPath(inboxDir, meshDir);
    let files;
    try {
      files = await retryNtfsOperation(() => fs.promises.readdir(inboxDir));
    } catch {
      return null;
    }

    const { matched, fallback } = findDiscreteFilenameCandidates(files, targetId);

    const tryUpdateFiles = async (candidateFiles) => {
      for (const f of candidateFiles) {
        const fullPath = path.join(inboxDir, f);
        let parsed;
        try {
          const raw = await retryNtfsOperation(() => safeReadFile(fullPath, 'utf8', { baseDir: meshDir }));
          parsed = JSON.parse(raw);
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          continue;
        }
        if (parsed && String(parsed.id) === targetId) {
          if (lockHandle && lockHandle.leaseLost) {
            throw lockHandle.leaseError || new LockLeaseLostError(
              `Lock lease lost before committing update to envelope "${targetId}"`
            );
          }
          const updated = updaterFn(parsed);
          if (lockHandle && lockHandle.leaseLost) {
            throw lockHandle.leaseError || new LockLeaseLostError(
              `Lock lease lost before committing update to envelope "${targetId}"`
            );
          }
          await atomicWriteFile(fullPath, JSON.stringify(updated, null, 2), { baseDir: meshDir, fsync: shouldFsync });
          invalidateInboxCache(inboxDir, fullPath);
          return updated;
        }
      }
      return null;
    };

    const suffixHit = await tryUpdateFiles(matched);
    if (suffixHit !== null) return suffixHit;
    return await tryUpdateFiles(fallback);
  }, lockOptions);
}

function buildMigratedEnvelope(cleanRecipient, item, fallbackIndex = 0, fallbackBaseEpochMs = null) {
  const hasValidEpochMs = Boolean(item && Number.isInteger(item.epochMs) && item.epochMs >= 0);
  const rawTimestamp = item && item.timestamp;
  const hasValidTimestamp = typeof rawTimestamp === 'string' && !Number.isNaN(Date.parse(rawTimestamp));
  let validTimestamp;
  let derivedEpochMs;
  if (hasValidTimestamp) {
    validTimestamp = rawTimestamp;
    derivedEpochMs = hasValidEpochMs ? item.epochMs : Date.parse(rawTimestamp);
  } else if (hasValidEpochMs) {
    derivedEpochMs = item.epochMs;
    validTimestamp = new Date(item.epochMs).toISOString();
  } else {
    const baseMs = Number.isInteger(fallbackBaseEpochMs) ? fallbackBaseEpochMs : Date.now();
    derivedEpochMs = Math.max(0, baseMs + fallbackIndex);
    validTimestamp = new Date(derivedEpochMs).toISOString();
  }
  const rawSender = (item && (item.sender || item.from)) || 'legacy';
  const senderStr = String(rawSender).trim();
  const isSafeColonSender = /^pi:[a-zA-Z0-9_\-]+$/.test(senderStr);
  const cleanSender = ((SAFE_IDENTIFIER_REGEX.test(senderStr) || isSafeColonSender) && !DOS_DEVICE_REGEX.test(senderStr))
    ? senderStr
    : sanitizeAgentName(senderStr);
  const payload = (item && item.payload && typeof item.payload === 'object' && !Array.isArray(item.payload))
    ? { ...item.payload }
    : { message: (item && item.message !== undefined) ? item.message : ((item && item.body !== undefined) ? item.body : '') };

  const envelopeOpts = {
    sender: cleanSender,
    recipient: cleanRecipient,
    type: (item && VALID_TYPES.includes(item.type)) ? item.type : 'task_dispatch',
    priority: (item && VALID_PRIORITIES.includes(item.priority)) ? item.priority : 'NORMAL',
    payload,
    timestamp: validTimestamp,
    epochMs: derivedEpochMs
  };

  const rawId = (item && typeof item.id === 'string') ? item.id.trim() : '';
  if (rawId && SAFE_IDENTIFIER_REGEX.test(rawId) && !DOS_DEVICE_REGEX.test(rawId)) {
    envelopeOpts.id = rawId;
  } else {
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({
        idx: fallbackIndex,
        sender: cleanSender,
        timestamp: rawTimestamp !== undefined ? rawTimestamp : null,
        payload
      }))
      .digest('hex')
      .slice(0, 16);
    envelopeOpts.id = `legacy_${hash}`;
  }

  if (item && item.read !== undefined) envelopeOpts.read = Boolean(item.read);
  if (item && item.readAt !== undefined) envelopeOpts.readAt = item.readAt;
  if (item && item.status !== undefined) envelopeOpts.status = item.status;
  if (item && item.statusUpdatedAt !== undefined) envelopeOpts.statusUpdatedAt = item.statusUpdatedAt;
  if (item && item.result !== undefined) envelopeOpts.result = item.result;
  if (item && item.correlationId !== undefined) envelopeOpts.correlationId = item.correlationId;
  if (item && item.parentId !== undefined) envelopeOpts.parentId = item.parentId;
  if (item && item.ttl !== undefined) envelopeOpts.ttl = item.ttl;
  if (item && item.expiresAt !== undefined) envelopeOpts.expiresAt = item.expiresAt;
  if (item && item.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)) {
    envelopeOpts.metadata = { ...item.metadata };
  }

  // Preserve legacy #session routing tags (e.g. "claude#s2") so SessionBridge maintains session isolation after migration
  const rawRecipientTag = (item && typeof item.recipient === 'string' && item.recipient.includes('#'))
    ? item.recipient.trim()
    : ((item && typeof item.to === 'string' && item.to.includes('#')) ? item.to.trim() : '');
  if (rawRecipientTag) {
    const hashIdx = rawRecipientTag.indexOf('#');
    const tagSession = rawRecipientTag.slice(hashIdx + 1).trim();
    const hasMetaSession = Boolean(envelopeOpts.metadata && (envelopeOpts.metadata.sessionId || envelopeOpts.metadata.targetSession));
    if (tagSession && !hasMetaSession) {
      envelopeOpts.metadata = { ...(envelopeOpts.metadata || {}), targetSession: tagSession };
    }
  }

  const env = new MessageEnvelope(envelopeOpts);
  return validateEnvelopeFilenameFields(env);
}

function collectExistingDiscreteIdsSync(inboxDir, meshDir) {
  const existingIds = new Set();
  if (!fs.existsSync(inboxDir)) return existingIds;
  assertNoSymlinkPathSync(inboxDir, meshDir);
  try {
    const files = retryNtfsOperationSync(() => fs.readdirSync(inboxDir));
    for (const f of files) {
      if (!ENVELOPE_FILENAME_REGEX.test(f)) continue;
      const sepIdx = f.indexOf('_');
      if (sepIdx > 0) {
        existingIds.add(f.slice(sepIdx + 1, -5));
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  return existingIds;
}

async function collectExistingDiscreteIdsAsync(inboxDir, meshDir, options = {}) {
  const strict = Boolean(options && options.strict === true);
  const existingIds = new Set();
  try {
    await assertNoSymlinkPath(inboxDir, meshDir);
    const files = await retryNtfsOperation(() => fs.promises.readdir(inboxDir));
    for (const f of files) {
      if (!ENVELOPE_FILENAME_REGEX.test(f)) continue;
      const sepIdx = f.indexOf('_');
      if (sepIdx > 0) {
        existingIds.add(f.slice(sepIdx + 1, -5).toLowerCase());
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') return existingIds;
    if (strict) throw err;
  }
  return existingIds;
}

/**
 * Migrates a legacy monolithic mailbox file (mesh/<agent>.json) to discrete message files
 * @param {string} agentName 
 * @param {object} [options]
 * @returns {number} count of migrated messages
 */
function migrateLegacyMailboxSync(agentName, options = {}) {
  const clean = sanitizeAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const legacyFile = getInboxFile(clean, meshDir);
  if (!fs.existsSync(legacyFile)) return 0;

  const lockOpts = { meshDir };
  if (options && typeof options.timeoutMs === 'number') lockOpts.timeoutMs = options.timeoutMs;
  if (options && typeof options.ttlMs === 'number') lockOpts.ttlMs = options.ttlMs;

  const runUnderLegacyLock = () => {
    return withLockSync(getLegacyInboxLockKey(clean), () => {
      assertNoSymlinkPathSync(legacyFile, meshDir);
      if (!fs.existsSync(legacyFile)) return 0;

      const inboxDir = path.join(meshDir, 'inbox', clean);
      let count = 0;
      try {
        const content = safeReadFileSync(legacyFile, 'utf8', { baseDir: meshDir });
        const parsed = JSON.parse(content);
        if (!Array.isArray(parsed)) {
          return 0;
        }
        const existingIds = collectExistingDiscreteIdsSync(inboxDir, meshDir);
        const fallbackBaseEpochMs = Math.max(0, Date.now() - parsed.length);
        for (let idx = 0; idx < parsed.length; idx++) {
          const item = parsed[idx];
          if (!item || typeof item !== 'object') continue;
          const env = buildMigratedEnvelope(clean, item, idx, fallbackBaseEpochMs);
          if (existingIds.has(env.id)) continue;
          const written = writeMessageSync(clean, env, { meshDir, _skipLegacyMigration: true });
          if (!written || !written.path || !fs.existsSync(written.path)) {
            throw new Error(`Migration verification failed for discrete envelope "${env.id}"`);
          }
          existingIds.add(env.id);
          count++;
        }
        retryNtfsOperationSync(() => {
          try {
            safeUnlinkSync(legacyFile, { baseDir: meshDir });
          } catch (unlinkErr) {
            if (unlinkErr && unlinkErr.code === 'ENOENT') return;
            throw unlinkErr;
          }
        });
        invalidateInboxCache(inboxDir);
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        metrics.recordBackgroundError('compaction');
        logStructuredError({
          event: 'legacy_mailbox_migration_error',
          subsystem: 'compaction',
          operation: 'migrate_legacy_mailbox_sync',
          err,
          message: `Legacy mailbox sync migration failed for "${clean}": ${err && err.message ? err.message : String(err)}`
        });
      }
      return count;
    }, lockOpts);
  };

  if (options && options._alreadyLocked === true) {
    return runUnderLegacyLock();
  }
  return withLockSync(clean, runUnderLegacyLock, lockOpts);
}

/**
 * Asynchronously migrates a legacy monolithic mailbox file (mesh/<agent>.json) to discrete message files
 * @param {string} agentName
 * @param {object} [options]
 * @returns {Promise<number>} count of migrated messages
 */
async function migrateLegacyMailboxAsync(agentName, options = {}) {
  const clean = sanitizeAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const legacyFile = getInboxFile(clean, meshDir);
  try {
    await fs.promises.access(legacyFile);
  } catch {
    return 0;
  }

  const lockOpts = { meshDir };
  if (options && typeof options.timeoutMs === 'number') lockOpts.timeoutMs = options.timeoutMs;
  if (options && typeof options.ttlMs === 'number') lockOpts.ttlMs = options.ttlMs;

  const runUnderLegacyLock = async () => {
    return await withLock(getLegacyInboxLockKey(clean), async () => {
      await assertNoSymlinkPath(legacyFile, meshDir);
      try {
        await fs.promises.access(legacyFile);
      } catch {
        return 0;
      }

      const inboxDir = path.join(meshDir, 'inbox', clean);
      let count = 0;
      try {
        const content = await safeReadFile(legacyFile, 'utf8', { baseDir: meshDir });
        const parsed = JSON.parse(content);
        if (!Array.isArray(parsed)) {
          return 0;
        }
        const existingIds = await collectExistingDiscreteIdsAsync(inboxDir, meshDir);
        const fallbackBaseEpochMs = Math.max(0, Date.now() - parsed.length);
        for (let idx = 0; idx < parsed.length; idx++) {
          const item = parsed[idx];
          if (!item || typeof item !== 'object') continue;
          const env = buildMigratedEnvelope(clean, item, idx, fallbackBaseEpochMs);
          if (existingIds.has(env.id)) continue;
          const written = await writeMessage(clean, env, { meshDir, _skipLegacyMigration: true });
          if (!written || !written.path) {
            throw new Error(`Migration verification failed for discrete envelope "${env.id}"`);
          }
          await fs.promises.access(written.path);
          existingIds.add(env.id);
          count++;
        }
        await retryNtfsOperation(async () => {
          try {
            await safeUnlink(legacyFile, { baseDir: meshDir });
          } catch (unlinkErr) {
            if (unlinkErr && unlinkErr.code === 'ENOENT') return;
            throw unlinkErr;
          }
        });
        invalidateInboxCache(inboxDir);
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        metrics.recordBackgroundError('compaction');
        logStructuredError({
          event: 'legacy_mailbox_migration_error',
          subsystem: 'compaction',
          operation: 'migrate_legacy_mailbox_async',
          err,
          message: `Legacy mailbox async migration failed for "${clean}": ${err && err.message ? err.message : String(err)}`
        });
      }
      return count;
    }, lockOpts);
  };

  if (options && options._alreadyLocked === true) {
    return await runUnderLegacyLock();
  }
  return await withLock(clean, runUnderLegacyLock, lockOpts);
}

function readLegacyMailboxArraySync(legacyFile, meshDir) {
  if (!fs.existsSync(legacyFile)) return null;
  try {
    const content = safeReadFileSync(legacyFile, 'utf8', { baseDir: meshDir });
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }
}

async function readLegacyMailboxArrayAsync(legacyFile, meshDir) {
  try {
    const content = await safeReadFile(legacyFile, 'utf8', { baseDir: meshDir });
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }
}

function mergeDiscreteAndLegacyMessages(discreteEnvelopes, legacyItems, cleanRecipient, resolvedOrder, limit, filterFn = null, unreadOnly = false) {
  const merged = unreadOnly
    ? discreteEnvelopes.filter((env) => !isEnvelopeRead(env))
    : [...discreteEnvelopes];
  const seenIds = new Set();
  for (const env of discreteEnvelopes) {
    if (env && env.id) seenIds.add(String(env.id));
  }

  const fallbackBaseEpochMs = Math.max(0, Date.now() - legacyItems.length);
  for (let idx = 0; idx < legacyItems.length; idx++) {
    const item = legacyItems[idx];
    if (!item || typeof item !== 'object') continue;
    const rawId = (typeof item.id === 'string' && item.id.trim()) ? item.id.trim() : '';
    if (rawId && seenIds.has(rawId)) continue;
    const normalized = buildMigratedEnvelope(cleanRecipient, item, idx, fallbackBaseEpochMs);
    if (seenIds.has(normalized.id)) continue;
    seenIds.add(normalized.id);
    if (unreadOnly && isEnvelopeRead(normalized)) continue;
    merged.push(normalized);
  }

  merged.sort((a, b) => {
    const tsA = Number.isInteger(a.epochMs) ? a.epochMs : (Date.parse(a.timestamp) || 0);
    const tsB = Number.isInteger(b.epochMs) ? b.epochMs : (Date.parse(b.timestamp) || 0);
    if (tsA !== tsB) return resolvedOrder === 'desc' ? (tsB - tsA) : (tsA - tsB);
    const idA = String(a.id || '');
    const idB = String(b.id || '');
    return resolvedOrder === 'desc' ? idB.localeCompare(idA) : idA.localeCompare(idB);
  });

  const filtered = typeof filterFn === 'function' ? merged.filter(filterFn) : merged;
  return limit !== null ? filtered.slice(0, limit) : filtered;
}

const ARCHIVABLE_TERMINAL_STATUSES = new Set(['COMPLETED', 'ACKNOWLEDGED', 'FAILED', 'DLQ_FAILED']);

/**
 * Checks if a message envelope has a terminal status that should be archived
 * rather than dead-lettered upon TTL expiration.
 * @param {object} msg
 * @returns {boolean}
 */
function isTerminalEnvelopeStatus(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (typeof msg.status !== 'string') return false;
  return ARCHIVABLE_TERMINAL_STATUSES.has(msg.status.trim().toUpperCase());
}

/**
 * Stamps an expired terminal envelope for archival while preserving status,
 * statusUpdatedAt, result, and read: true.
 * @param {object} msg
 * @param {string} [nowIso]
 * @returns {object}
 */
function buildArchivedTerminalEnvelope(msg, nowIso = new Date().toISOString()) {
  const normalizedStatus = typeof msg.status === 'string'
    ? msg.status.trim().toUpperCase()
    : 'ACKNOWLEDGED';
  const stamped = {
    ...msg,
    read: true,
    status: normalizedStatus,
    statusUpdatedAt: msg.statusUpdatedAt || nowIso
  };
  if (msg.result !== undefined) {
    stamped.result = msg.result;
  }
  if (stamped.metadata && typeof stamped.metadata === 'object' && !Array.isArray(stamped.metadata)) {
    stamped.metadata = { ...stamped.metadata, read: true };
  }
  return stamped;
}

/**
 * Checks if a message envelope is expired based on ttl/ttlMs or expiresAt
 * @param {object} msg 
 * @param {number} [now=Date.now()] 
 * @returns {boolean}
 */
function isEnvelopeExpired(msg, now = Date.now()) {
  if (!msg || typeof msg !== 'object') return false;
  if (typeof msg.isExpired === 'function') return msg.isExpired(now);

  const ttlVal = (typeof msg.ttl === 'number' && Number.isFinite(msg.ttl) && msg.ttl >= 0)
    ? msg.ttl
    : ((typeof msg.ttlMs === 'number' && Number.isFinite(msg.ttlMs) && msg.ttlMs >= 0) ? msg.ttlMs : null);

  if (ttlVal !== null) {
    let createdMs = null;
    if (typeof msg.epochMs === 'number' && Number.isFinite(msg.epochMs) && msg.epochMs > 0) {
      createdMs = msg.epochMs;
    } else if (typeof msg.timestamp === 'string' && msg.timestamp.trim()) {
      const parsedTs = Date.parse(msg.timestamp);
      if (Number.isFinite(parsedTs)) {
        createdMs = parsedTs;
      }
    }
    if (createdMs !== null && now > createdMs + ttlVal) {
      return true;
    }
  }

  if (msg.expiresAt !== undefined && msg.expiresAt !== null) {
    const expMs = typeof msg.expiresAt === 'number'
      ? msg.expiresAt
      : (typeof msg.expiresAt === 'string' ? Date.parse(msg.expiresAt) : NaN);
    if (Number.isFinite(expMs) && now > expMs) return true;
  }
  return false;
}

/**
 * Checks if a message envelope or legacy inbox entry has been marked read.
 * @param {object} env
 * @returns {boolean}
 */
function isEnvelopeRead(env) {
  return Boolean(env && (env.read === true || (env.metadata && env.metadata.read === true)));
}

const TERMINAL_ENVELOPE_STATUSES = new Set(['COMPLETED', 'ACKNOWLEDGED']);

/**
 * Checks whether an envelope should be suppressed from live delivery because it is
 * malformed, already read, in a terminal status (COMPLETED / ACKNOWLEDGED), or TTL-expired.
 * @param {object} msg
 * @param {number} [now=Date.now()]
 * @returns {boolean}
 */
function isSuppressedEnvelope(msg, now = Date.now()) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return true;
  if (isEnvelopeRead(msg)) return true;
  if (typeof msg.status === 'string' && TERMINAL_ENVELOPE_STATUSES.has(msg.status.trim().toUpperCase())) {
    return true;
  }
  if (isEnvelopeExpired(msg, now)) return true;
  return false;
}

/**
 * Builds an optional predicate for opt-in delivery filtering on inbox reads.
 * Returns null when neither excludeExpired nor deliverableOnly is enabled.
 * @param {object} [options={}]
 * @returns {((env: object) => boolean)|null}
 */
function buildInboxReadFilter(options = {}) {
  const deliverableOnly = Boolean(options && options.deliverableOnly === true);
  const excludeExpired = Boolean(options && options.excludeExpired === true);
  if (!deliverableOnly && !excludeExpired) return null;
  const now = (options && typeof options.now === 'number' && Number.isFinite(options.now))
    ? options.now
    : Date.now();
  if (deliverableOnly) {
    return (env) => !isSuppressedEnvelope(env, now);
  }
  return (env) => !isEnvelopeExpired(env, now);
}

function buildExpiredDlqRecord(msg) {
  const { normalizeDlqRecord } = require('./dlq');
  let entryId;
  let originalMessageId;
  if (msg && msg.id !== undefined && msg.id !== null) {
    const rawId = String(msg.id);
    try {
      entryId = validateAgentName(rawId);
    } catch {
      originalMessageId = rawId;
      entryId = `${Date.now()}_${crypto.randomUUID()}`;
    }
  } else {
    entryId = `${Date.now()}_${crypto.randomUUID()}`;
  }

  const recordInput = {
    ...msg,
    id: entryId,
    deadLetterReason: 'EXPIRED_TTL',
    failureReason: 'EXPIRED_TTL',
    lastError: 'EXPIRED_TTL',
    isTransient: false,
    retries: 0,
    retryCount: 0,
    enqueuedAt: (msg && msg.enqueuedAt) || new Date().toISOString()
  };
  if (originalMessageId !== undefined) {
    recordInput.originalMessageId = originalMessageId;
  }

  const record = normalizeDlqRecord(recordInput, {
    defaultReason: 'EXPIRED_TTL',
    incrementRetries: false
  });

  return { entryId, record };
}

/**
 * Prunes expired messages from an inbox directory.
 * Expired terminal envelopes (COMPLETED, ACKNOWLEDGED, FAILED, DLQ_FAILED) are archived
 * to archive/<YYYY-MM-DD>/<agent>/ without writing to DLQ.
 * Non-terminal expired envelopes are optionally forwarded to DLQ with EXPIRED_TTL.
 * Acquires the per-mailbox sync lock when pruning a discrete inbox directory.
 * @param {string} inboxDir 
 * @param {string} [dlqDir=null] 
 * @param {object} [options={}]
 * @returns {{ active: object[], pruned: object[], archived: object[] }}
 */
function pruneExpiredInbox(inboxDir, dlqDir = null, options = {}) {
  const resolvedInboxDir = path.resolve(inboxDir);
  const explicitMeshDir = (options && options.meshDir) ? path.resolve(options.meshDir) : null;
  const dlqParent = dlqDir ? path.resolve(path.dirname(dlqDir)) : null;

  const isInsideOrEqual = (target, base) => {
    const baseWithSep = base.endsWith(path.sep) ? base : base + path.sep;
    if (process.platform === 'win32') {
      const nt = target.toLowerCase();
      return nt === base.toLowerCase() || nt.startsWith(baseWithSep.toLowerCase());
    }
    return target === base || target.startsWith(baseWithSep);
  };

  let inferredMeshDir = explicitMeshDir;
  if (!inferredMeshDir && dlqParent && isInsideOrEqual(resolvedInboxDir, dlqParent)) {
    inferredMeshDir = dlqParent;
  }
  const parentDir = path.dirname(resolvedInboxDir);
  const isDiscreteInbox = path.basename(parentDir).toLowerCase() === 'inbox';
  if (!inferredMeshDir) {
    inferredMeshDir = isDiscreteInbox ? path.dirname(parentDir) : parentDir;
  }
  const dlqBaseDir = explicitMeshDir || dlqParent || inferredMeshDir;

  let mailboxLockName = null;
  if (isDiscreteInbox) {
    try {
      mailboxLockName = validateAgentName(path.basename(resolvedInboxDir));
    } catch {
      mailboxLockName = null;
    }
  }

  const runPrunePass = () => {
    let files;
    try {
      files = retryNtfsOperationSync(() => safeReaddirSync(inboxDir, { baseDir: inferredMeshDir }))
        .filter((f) => f.endsWith('.json') && !f.startsWith('.tmp'));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (err && err.code === 'ENOENT') return { active: [], pruned: [], archived: [] };
      throw err;
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const today = nowIso.slice(0, 10);
    const active = [];
    const pruned = [];
    const archived = [];
    let changed = false;

    for (const f of files) {
      const filePath = path.join(inboxDir, f);
      try {
        const msg = JSON.parse(retryNtfsOperationSync(() => safeReadFileSync(filePath, 'utf8', { baseDir: inferredMeshDir })));
        if (isEnvelopeExpired(msg, now)) {
          if (isTerminalEnvelopeStatus(msg)) {
            let cleanAgent = mailboxLockName;
            if (!cleanAgent) {
              const rawRecipient = (msg && (msg.to || msg.recipient)) ? String(msg.to || msg.recipient) : 'unknown';
              try {
                cleanAgent = validateAgentName(rawRecipient);
              } catch {
                cleanAgent = 'unknown';
              }
            }
            const archiveAgentDir = path.join(inferredMeshDir, 'archive', today, cleanAgent);
            assertNoSymlinkPathSync(archiveAgentDir, inferredMeshDir);
            safeMkdirSync(archiveAgentDir, { recursive: true, mode: DIR_MODE, baseDir: inferredMeshDir });
            const destPath = resolveSafePath(archiveAgentDir, path.basename(filePath));
            assertNoSymlinkPathSync(destPath, inferredMeshDir);
            const stamped = buildArchivedTerminalEnvelope(msg, nowIso);
            atomicWriteFileSync(destPath, JSON.stringify(stamped, null, 2), {
              baseDir: inferredMeshDir,
              mode: FILE_MODE
            });
            try {
              retryNtfsOperationSync(() => safeUnlinkSync(filePath, { baseDir: inferredMeshDir }));
              fileEnvelopeCache.delete(filePath);
              changed = true;
            } catch (unlinkErr) {
              if (unlinkErr instanceof SecurityError) throw unlinkErr;
              if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
            }
            archived.push(stamped);
            pruned.push(stamped);
            continue;
          }

          let prunedRecord = msg;
          if (dlqDir) {
            const { entryId, record } = buildExpiredDlqRecord(msg);
            const lockMeshDir = dlqBaseDir;
            withLockSync('dlq_storage', () => {
              safeMkdirSync(dlqDir, { recursive: true, mode: DIR_MODE, baseDir: dlqBaseDir });
              const targetFile = resolveSafePath(dlqDir, `${entryId}.json`);
              atomicWriteFileSync(targetFile, JSON.stringify(record, null, 2), { baseDir: dlqBaseDir });
              metrics.recordDlqEnqueue('EXPIRED_TTL');
            }, { meshDir: lockMeshDir, ttlMs: 5000, timeoutMs: 2000 });
            prunedRecord = record;
          }
          try {
            retryNtfsOperationSync(() => safeUnlinkSync(filePath, { baseDir: inferredMeshDir }));
            fileEnvelopeCache.delete(filePath);
            changed = true;
          } catch (unlinkErr) {
            if (unlinkErr instanceof SecurityError) throw unlinkErr;
          }
          pruned.push(prunedRecord);
        } else {
          active.push(msg);
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }

    if (changed) {
      invalidateInboxCache(inboxDir);
    }

    return { active, pruned, archived };
  };

  if (mailboxLockName) {
    return withLockSync(mailboxLockName, runPrunePass, {
      meshDir: inferredMeshDir,
      ttlMs: 5000,
      timeoutMs: 2000
    });
  }
  return runPrunePass();
}

const DEFAULT_CHANNEL_MAX_MESSAGES = 1000;
const DEFAULT_CHANNEL_MAX_BYTES = 1024 * 1024; // 1 MB
const DEFAULT_CHANNEL_LOW_WATER_RATIO = 0.75;
const DEFAULT_CHANNEL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_ARCHIVE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_DLQ_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_DLQ_MAX_COUNT = 1000;
const DEFAULT_DLQ_COMPACT_BATCH_SIZE = 50;

function parsePositiveIntConfig(value, envName, fallback) {
  const raw = value !== undefined && value !== null ? value : (envName ? process.env[envName] : undefined);
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num)) return fallback;
  return num;
}

function parseNonNegativeIntConfig(value, envName, fallback) {
  const raw = value !== undefined && value !== null ? value : (envName ? process.env[envName] : undefined);
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

function isSafeFsTempOwnedByLivePid(fileName, ageMs, tempTtlMs) {
  // Matches safe-fs atomic temp pattern: .<base>.<pid>.<8-hex>.tmp
  const match = /\.(\d+)\.[a-f0-9]{8}\.tmp$/i.exec(fileName);
  if (!match) return false;
  const pid = parseInt(match[1], 10);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const inFlightGraceMs = Math.max(tempTtlMs, 5000);
  if (ageMs >= inFlightGraceMs) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

async function computeDirStatsAsync(dirPath) {
  let files = 0;
  let bytes = 0;
  let entries;
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return { files, bytes };
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const sub = await computeDirStatsAsync(fullPath);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files++;
      try {
        const st = await fs.promises.lstat(fullPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          bytes += st.size;
        }
      } catch {}
    }
  }
  return { files, bytes };
}

async function isSafeExistingDir(dirPath, meshDir) {
  try {
    await assertNoSymlinkPath(dirPath, meshDir);
    const st = await fs.promises.lstat(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function pushSkippedLocked(report, key) {
  if (!report.skippedLocked.includes(key)) {
    report.skippedLocked.push(key);
  }
}

async function compactDlqStoreAsync({
  storeDir,
  meshDir,
  locksDir,
  dryRun,
  pruneTemp,
  tempTtlMs,
  ttlMs,
  maxCount,
  batchSize,
  checkClaimed,
  prunedField,
  probeLockIfEmpty,
  report
}) {
  if (!(await isSafeExistingDir(storeDir, meshDir))) return;

  if (dryRun) {
    const dlqLockDir = path.join(locksDir, 'dlq_storage.lock');
    const isDlqLocked = await fs.promises.access(dlqLockDir).then(() => true, () => false);
    if (isDlqLocked) {
      pushSkippedLocked(report, 'dlq');
      return;
    }
  }

  const scanNow = Date.now();
  let files = [];
  try {
    files = await fs.promises.readdir(storeDir);
  } catch {
    return;
  }

  const tempCandidates = [];
  const jsonCandidates = [];
  for (const f of files) {
    if (f.startsWith('.tmp') || f.endsWith('.tmp')) {
      if (pruneTemp) tempCandidates.push(f);
    } else if (f.endsWith('.json')) {
      jsonCandidates.push(f);
    }
  }

  const staleTempOps = [];
  const SCAN_BATCH_SIZE = 32;

  for (let i = 0; i < tempCandidates.length; i += SCAN_BATCH_SIZE) {
    const batch = tempCandidates.slice(i, i + SCAN_BATCH_SIZE);
    await Promise.all(
      batch.map(async (f) => {
        const fullFilePath = path.join(storeDir, f);
        if (isActiveTempFile(fullFilePath)) return;
        try {
          await assertNoSymlinkPath(fullFilePath, meshDir);
          const st = await fs.promises.lstat(fullFilePath);
          if (st.isSymbolicLink() || !st.isFile()) return;
          const ageMs = scanNow - st.mtimeMs;
          if (ageMs > tempTtlMs && !isSafeFsTempOwnedByLivePid(f, ageMs, tempTtlMs)) {
            staleTempOps.push({
              kind: 'temp',
              fileName: f,
              fullFilePath,
              size: st.size,
              mtimeMs: st.mtimeMs
            });
          }
        } catch {}
      })
    );
  }

  const entries = [];
  for (let i = 0; i < jsonCandidates.length; i += SCAN_BATCH_SIZE) {
    const batch = jsonCandidates.slice(i, i + SCAN_BATCH_SIZE);
    await Promise.all(
      batch.map(async (f) => {
        const fullFilePath = path.join(storeDir, f);
        try {
          await assertNoSymlinkPath(fullFilePath, meshDir);
          const st = await fs.promises.lstat(fullFilePath);
          if (st.isSymbolicLink() || !st.isFile()) return;
          let entryTimeMs = st.mtimeMs;
          let isClaimed = false;
          try {
            const raw = await retryNtfsOperation(() => safeReadFile(fullFilePath, 'utf8', { baseDir: meshDir }));
            const parsed = JSON.parse(raw);
            if (checkClaimed && parsed && Number(parsed.claimedUntil) > scanNow) {
              isClaimed = true;
            }
            const parsedMs = parsed && (parsed.enqueuedAt || parsed.timestamp)
              ? Date.parse(parsed.enqueuedAt || parsed.timestamp)
              : NaN;
            if (Number.isFinite(parsedMs)) {
              entryTimeMs = Math.min(entryTimeMs, parsedMs);
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
          entries.push({
            kind: 'json',
            fullFilePath,
            size: st.size,
            mtimeMs: st.mtimeMs,
            timeMs: entryTimeMs,
            isClaimed
          });
        } catch (err) {
          if (err instanceof SecurityError) {
            metrics.recordBackgroundError('compaction');
            logStructuredError({
              event: 'compaction_security_error',
              subsystem: 'compaction',
              operation: 'compact_dlq_scan',
              err,
              message: `Skipping unsafe DLQ entry ${fullFilePath}: ${err.message}`
            });
            return;
          }
          if (err && err.code !== 'ENOENT') {
            metrics.recordBackgroundError('compaction');
            logStructuredError({
              event: 'compaction_error',
              subsystem: 'compaction',
              operation: 'compact_dlq_scan',
              err,
              message: `Failed scanning DLQ entry ${fullFilePath}: ${err.message}`
            });
          }
        }
      })
    );
  }

  // Sort oldest first so over-cap pruning drops oldest unclaimed entries
  entries.sort((a, b) => a.timeMs - b.timeMs);

  const deleteJsonOps = [];
  const survivors = [];
  for (const item of entries) {
    if (!item.isClaimed && scanNow - item.timeMs > ttlMs) {
      deleteJsonOps.push(item);
    } else {
      survivors.push(item);
    }
  }

  if (survivors.length > maxCount) {
    let overflowCount = survivors.length - maxCount;
    for (let i = 0; i < survivors.length && overflowCount > 0; i++) {
      const item = survivors[i];
      if (item.isClaimed) continue;
      deleteJsonOps.push(item);
      overflowCount--;
    }
  }

  if (dryRun) {
    for (const item of staleTempOps) {
      report.prunedTempFiles++;
      report.reclaimedBytes += item.size;
    }
    for (const item of deleteJsonOps) {
      report[prunedField]++;
      report.reclaimedBytes += item.size;
    }
    return;
  }

  const allOps = [...staleTempOps, ...deleteJsonOps];
  if (allOps.length === 0) {
    if (probeLockIfEmpty) {
      const dlqLockDir = path.join(locksDir, 'dlq_storage.lock');
      const isDlqLocked = await fs.promises.access(dlqLockDir).then(() => true, () => false);
      if (isDlqLocked) {
        try {
          await withLock('dlq_storage', async () => {}, { ttlMs: 5000, timeoutMs: 2000, meshDir });
        } catch (err) {
          if (err instanceof LockTimeoutError) {
            pushSkippedLocked(report, 'dlq');
          } else {
            throw err;
          }
        }
      }
    }
    return;
  }

  let storeAborted = false;
  for (let i = 0; i < allOps.length && !storeAborted; i += batchSize) {
    const batch = allOps.slice(i, i + batchSize);
    try {
      await withLock('dlq_storage', async () => {
        try {
          await assertNoSymlinkPath(storeDir, meshDir);
          const dirStat = await fs.promises.lstat(storeDir);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            storeAborted = true;
            return;
          }
        } catch {
          storeAborted = true;
          return;
        }

        const commitNow = Date.now();
        for (const item of batch) {
          if (item.kind === 'temp') {
            if (isActiveTempFile(item.fullFilePath)) continue;
            try {
              await assertNoSymlinkPath(item.fullFilePath, meshDir);
              const st = await fs.promises.lstat(item.fullFilePath);
              if (st.isSymbolicLink() || !st.isFile()) continue;
              if (st.mtimeMs !== item.mtimeMs) continue;
              const ageMs = commitNow - st.mtimeMs;
              if (ageMs <= tempTtlMs || isSafeFsTempOwnedByLivePid(item.fileName, ageMs, tempTtlMs)) continue;
              if (isActiveTempFile(item.fullFilePath)) continue;
              await assertNoSymlinkPath(item.fullFilePath, meshDir);
              await retryNtfsOperation(() => fs.promises.unlink(item.fullFilePath));
              report.prunedTempFiles++;
              report.reclaimedBytes += st.size;
            } catch (err) {
              if (err && err.code === 'ENOENT') continue;
              throw err;
            }
          } else {
            try {
              await assertNoSymlinkPath(item.fullFilePath, meshDir);
              const st = await fs.promises.lstat(item.fullFilePath);
              if (st.isSymbolicLink() || !st.isFile()) continue;
              // Skip if modified concurrently since unlocked scan (e.g. claimed/updated)
              if (st.mtimeMs !== item.mtimeMs) continue;
              if (checkClaimed) {
                try {
                  const raw = await retryNtfsOperation(() => safeReadFile(item.fullFilePath, 'utf8', { baseDir: meshDir }));
                  const parsed = JSON.parse(raw);
                  if (parsed && Number(parsed.claimedUntil) > commitNow) {
                    continue;
                  }
                } catch (err) {
                  if (err instanceof SecurityError) throw err;
                  if (err && err.code === 'ENOENT') continue;
                  // Corrupt non-symlink JSON still eligible for deletion
                }
              }
              await assertNoSymlinkPath(item.fullFilePath, meshDir);
              await retryNtfsOperation(() => fs.promises.unlink(item.fullFilePath));
              report[prunedField]++;
              report.reclaimedBytes += st.size;
            } catch (err) {
              if (err && err.code === 'ENOENT') continue;
              throw err;
            }
          }
        }
      }, { ttlMs: 5000, timeoutMs: 2000, meshDir });
    } catch (err) {
      if (err instanceof LockTimeoutError) {
        pushSkippedLocked(report, 'dlq');
        break;
      }
      throw err;
    }
  }
}

/**
 * Compacts and prunes all mesh stores:
 * 1. mesh/inbox/      — orphaned .tmp files, expired envelopes (routed to DLQ), empty mailbox dirs
 * 2. mesh/channels/   — legacy .json -> .jsonl migration, retention trimming, stale .tmp files
 * 3. mesh/archive/    — expired <YYYY-MM-DD> archive directories older than archiveRetentionMs
 * 4. mesh/handoffs/   — terminal handoff files (COMPLETED, REJECTED, TIMED_OUT) older than handoffTtlMs
 * 5. mesh/dlq/        — dead-letter files older than dlqTtlMs or exceeding dlqMaxCount
 * 6. mesh/dlq/poison/ — poison-pill files older than poisonDlqTtlMs or exceeding poisonDlqMaxCount
 *
 * When targetMailbox is specified, only that mailbox in mesh/inbox/ is compacted.
 */
async function compactMailboxes(options = {}) {
  const dryRun = options.dryRun === true;
  const pruneEmpty = options.removeEmpty !== undefined ? Boolean(options.removeEmpty) : (options.pruneEmpty !== false);
  const pruneTemp = options.pruneTemp !== false;
  const tempTtlMs = options.tempTtlMs ?? 60000;
  const targetMailbox = options.targetMailbox ? validateAgentName(options.targetMailbox) : null;
  const meshDir = options.meshDir || getMeshDir();
  const dlqCompactBatchSize = parsePositiveIntConfig(
    options.dlqCompactBatchSize,
    'INTERCOM_DLQ_COMPACT_BATCH_SIZE',
    DEFAULT_DLQ_COMPACT_BATCH_SIZE
  );

  // Fail fast if meshDir itself is a symlink
  await assertNoSymlinkPath(meshDir, meshDir);

  const inboxBase = path.join(meshDir, 'inbox');
  const locksDir = path.join(meshDir, 'locks');
  const dlqDir = path.join(meshDir, 'dlq');
  const poisonDir = path.join(dlqDir, 'poison');
  const channelsDir = path.join(meshDir, 'channels');
  const archiveDir = path.join(meshDir, 'archive');
  const handoffsDir = path.join(meshDir, 'handoffs');

  const report = {
    examined: 0,
    prunedDirs: 0,
    prunedEmptyMailboxes: [],
    prunedTempFiles: 0,
    prunedExpired: 0,
    archivedExpired: 0,
    compactedChannels: 0,
    trimmedChannelMessages: 0,
    prunedArchiveDirs: 0,
    prunedArchiveFiles: 0,
    prunedHandoffs: 0,
    prunedDlqFiles: 0,
    prunedPoisonDlqFiles: 0,
    reclaimedBytes: 0,
    skippedLocked: [],
    dryRun
  };

  const now = Date.now();

  // 1. Compact mesh/inbox/
  const hasInboxBase = await isSafeExistingDir(inboxBase, meshDir);
  if (hasInboxBase) {
    let dirEntries;
    if (targetMailbox) {
      const fullDir = path.join(inboxBase, targetMailbox);
      try {
        await assertNoSymlinkPath(fullDir, meshDir);
        const s = await fs.promises.lstat(fullDir);
        dirEntries = (!s.isSymbolicLink() && s.isDirectory()) ? [{ name: targetMailbox }] : [];
      } catch {
        dirEntries = [];
      }
    } else {
      try {
        const all = await fs.promises.readdir(inboxBase, { withFileTypes: true });
        dirEntries = all.filter(d => !d.isSymbolicLink() && d.isDirectory());
      } catch {
        dirEntries = [];
      }
    }

    for (const entry of dirEntries) {
      const entryName = entry.name;
      const fullDir = path.join(inboxBase, entryName);
      try {
        await assertNoSymlinkPath(fullDir, meshDir);
        const dirStat = await fs.promises.lstat(fullDir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      } catch {
        continue;
      }

      report.examined++;

      // Safety: Check if mailbox is currently CAS locked
      const lockDir = path.join(locksDir, `${entryName}.lock`);
      const isLocked = await fs.promises.access(lockDir).then(() => true, () => false);
      if (isLocked) {
        report.skippedLocked.push(entryName);
        continue;
      }

      let files;
      try {
        files = await fs.promises.readdir(fullDir);
      } catch {
        continue;
      }

      let activeMessagesCount = 0;
      let prunedTempInMailbox = 0;
      let prunedExpiredInMailbox = 0;
      let archivedExpiredInMailbox = 0;
      const messageCandidates = [];

      for (const f of files) {
        if (f.startsWith('.tmp') || f.endsWith('.tmp')) {
          if (pruneTemp) {
            const fullFilePath = path.join(fullDir, f);
            // Never unlink an in-flight atomic write temporary file
            if (isActiveTempFile(fullFilePath)) continue;
            try {
              await assertNoSymlinkPath(fullFilePath, meshDir);
              const fileStat = await fs.promises.lstat(fullFilePath);
              if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
              const ageMs = now - fileStat.mtimeMs;
              if (ageMs > tempTtlMs && !isSafeFsTempOwnedByLivePid(f, ageMs, tempTtlMs)) {
                if (!dryRun) {
                  // Re-check active temp set and symlink safety immediately before unlink
                  if (isActiveTempFile(fullFilePath)) continue;
                  await assertNoSymlinkPath(fullFilePath, meshDir);
                  await retryNtfsOperation(() => fs.promises.unlink(fullFilePath));
                  invalidateInboxCache(fullDir, fullFilePath);
                }
                report.prunedTempFiles++;
                prunedTempInMailbox++;
                report.reclaimedBytes += fileStat.size;
              }
            } catch {}
          }
        } else if (ENVELOPE_FILENAME_REGEX.test(f)) {
          messageCandidates.push(f);
        }
      }

      if (options.pruneExpired !== false && messageCandidates.length > 0) {
        const BATCH_SIZE = 32;
        const expiredCandidates = [];
        for (let i = 0; i < messageCandidates.length; i += BATCH_SIZE) {
          const batch = messageCandidates.slice(i, i + BATCH_SIZE);
          await Promise.all(
            batch.map(async (f) => {
              const fullFilePath = path.join(fullDir, f);
              try {
                await assertNoSymlinkPath(fullFilePath, meshDir);
                const st = await fs.promises.lstat(fullFilePath);
                if (st.isSymbolicLink() || !st.isFile()) {
                  activeMessagesCount++;
                  return;
                }
                const raw = await retryNtfsOperation(() => safeReadFile(fullFilePath, 'utf8', { baseDir: meshDir }));
                const msg = JSON.parse(raw);
                if (isEnvelopeExpired(msg, now)) {
                  expiredCandidates.push({ fullFilePath, msg });
                  return;
                }
              } catch {}
              activeMessagesCount++;
            })
          );
        }

        if (expiredCandidates.length > 0) {
          if (dryRun) {
            for (const { msg } of expiredCandidates) {
              if (isTerminalEnvelopeStatus(msg)) {
                archivedExpiredInMailbox++;
                report.archivedExpired++;
              } else {
                prunedExpiredInMailbox++;
                report.prunedExpired++;
              }
            }
          } else {
            const isAntigravityMailbox = entryName.toLowerCase() === 'antigravity';
            const expireBatchRun = async (dualSyncLockHandle = null) => {
              let committedCount = 0;
              const committedAntigravity = [];
              const lockTtlMs = 5000;
              const renewIntervalMs = Math.max(250, Math.floor(lockTtlMs / 2));

              const runUnderMailboxLock = async (mailboxLockHandle) => {
                let lastRenewAt = Date.now();
                let leaseLost = false;
                const ensureLeases = async () => {
                  if (leaseLost) return false;
                  if (mailboxLockHandle && mailboxLockHandle.leaseLost) {
                    leaseLost = true;
                    return false;
                  }
                  if (dualSyncLockHandle && dualSyncLockHandle.leaseLost) {
                    leaseLost = true;
                    return false;
                  }
                  if ((Date.now() - lastRenewAt) < renewIntervalMs) return true;
                  if (mailboxLockHandle && !(await renewLock(mailboxLockHandle, lockTtlMs))) {
                    leaseLost = true;
                    return false;
                  }
                  if (dualSyncLockHandle && !(await renewLock(dualSyncLockHandle, lockTtlMs))) {
                    leaseLost = true;
                    return false;
                  }
                  lastRenewAt = Date.now();
                  return true;
                };

                const terminalExpired = [];
                const nonTerminalExpired = [];

                // Re-read each candidate under the per-mailbox lock to avoid races with concurrent status updates/acks
                for (const { fullFilePath } of expiredCandidates) {
                  if (!(await ensureLeases())) break;
                  try {
                    await assertNoSymlinkPath(fullFilePath, meshDir);
                    let raw;
                    try {
                      raw = await retryNtfsOperation(() => safeReadFile(fullFilePath, 'utf8', { baseDir: meshDir }));
                    } catch (readErr) {
                      if (readErr instanceof SecurityError) throw readErr;
                      if (readErr && readErr.code === 'ENOENT') {
                        committedCount++;
                        continue;
                      }
                      continue;
                    }
                    const freshMsg = JSON.parse(raw);
                    if (!isEnvelopeExpired(freshMsg, now)) {
                      continue;
                    }
                    if (isTerminalEnvelopeStatus(freshMsg)) {
                      terminalExpired.push({ fullFilePath, msg: freshMsg });
                    } else {
                      nonTerminalExpired.push({ fullFilePath, msg: freshMsg });
                    }
                  } catch (err) {
                    if (err instanceof SecurityError) throw err;
                  }
                }

                // 1. Archive expired terminal envelopes to archive/<YYYY-MM-DD>/<agent>/ without touching DLQ
                if (!leaseLost && terminalExpired.length > 0) {
                  const nowIso = new Date(now).toISOString();
                  const today = nowIso.slice(0, 10);
                  const archiveAgentDir = path.join(archiveDir, today, entryName);
                  await assertNoSymlinkPath(archiveAgentDir, meshDir);
                  await safeMkdir(archiveAgentDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });

                  for (const { fullFilePath, msg } of terminalExpired) {
                    if (!(await ensureLeases())) break;
                    try {
                      await assertNoSymlinkPath(fullFilePath, meshDir);
                      const fileName = path.basename(fullFilePath);
                      const destPath = resolveSafePath(archiveAgentDir, fileName);
                      await assertNoSymlinkPath(destPath, meshDir);
                      const stampedEnvelope = buildArchivedTerminalEnvelope(msg, nowIso);
                      await atomicWriteFile(destPath, JSON.stringify(stampedEnvelope, null, 2), {
                        baseDir: meshDir,
                        mode: FILE_MODE
                      });
                      await assertNoSymlinkPath(fullFilePath, meshDir);
                      await retryNtfsOperation(async () => {
                        try {
                          await fs.promises.unlink(fullFilePath);
                        } catch (unlinkErr) {
                          if (unlinkErr && unlinkErr.code === 'ENOENT') return;
                          throw unlinkErr;
                        }
                      });
                      invalidateInboxCache(fullDir, fullFilePath);
                      archivedExpiredInMailbox++;
                      report.archivedExpired++;
                      committedCount++;
                      if (isAntigravityMailbox) {
                        const fileMsgId = extractEnvelopeIdFromFilename(fileName);
                        const payloadMsgId = (msg && msg.id !== undefined && msg.id !== null)
                          ? String(msg.id).trim()
                          : null;
                        committedAntigravity.push({
                          fileName,
                          targetId: payloadMsgId || fileMsgId,
                          fileMsgId
                        });
                      }
                    } catch (err) {
                      if (err instanceof SecurityError) throw err;
                      metrics.recordBackgroundError('compaction');
                      logStructuredError({
                        event: 'compaction_error',
                        subsystem: 'compaction',
                        operation: 'archive_expired_envelope',
                        err,
                        message: `Failed archiving expired terminal envelope ${fullFilePath}: ${err.message}`
                      });
                    }
                  }
                }

                // 2. Dead-letter only non-terminal expired envelopes (lock order: mailbox -> dlq_storage)
                if (!leaseLost && nonTerminalExpired.length > 0) {
                  await assertNoSymlinkPath(dlqDir, meshDir);
                  for (let i = 0; i < nonTerminalExpired.length; i += dlqCompactBatchSize) {
                    if (!(await ensureLeases())) break;
                    const batch = nonTerminalExpired.slice(i, i + dlqCompactBatchSize);
                    try {
                      await withLock('dlq_storage', async (dlqLockHandle) => {
                        await assertNoSymlinkPath(dlqDir, meshDir);
                        await safeMkdir(dlqDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
                        let lastDlqRenewAt = Date.now();
                        for (const { fullFilePath, msg } of batch) {
                          if (!(await ensureLeases())) break;
                          if ((Date.now() - lastDlqRenewAt) >= renewIntervalMs) {
                            const renewed = await renewLock(dlqLockHandle, lockTtlMs);
                            if (!renewed) break;
                            lastDlqRenewAt = Date.now();
                          }
                          try {
                            await assertNoSymlinkPath(fullFilePath, meshDir);
                            try {
                              await fs.promises.access(fullFilePath);
                            } catch (accessErr) {
                              if (accessErr && accessErr.code === 'ENOENT') {
                                committedCount++;
                                continue;
                              }
                              throw accessErr;
                            }
                            const { entryId, record } = buildExpiredDlqRecord(msg);
                            const targetFile = resolveSafePath(dlqDir, `${entryId}.json`);
                            await atomicWriteFile(targetFile, JSON.stringify(record, null, 2), { baseDir: meshDir });
                            metrics.recordDlqEnqueue('EXPIRED_TTL');
                            await assertNoSymlinkPath(fullFilePath, meshDir);
                            await retryNtfsOperation(() => fs.promises.unlink(fullFilePath));
                            invalidateInboxCache(fullDir, fullFilePath);
                            prunedExpiredInMailbox++;
                            report.prunedExpired++;
                            committedCount++;
                            if (isAntigravityMailbox) {
                              const fileName = path.basename(fullFilePath);
                              const fileMsgId = extractEnvelopeIdFromFilename(fileName);
                              const payloadMsgId = (msg && msg.id !== undefined && msg.id !== null)
                                ? String(msg.id).trim()
                                : null;
                              committedAntigravity.push({
                                fileName,
                                targetId: payloadMsgId || fileMsgId,
                                fileMsgId
                              });
                            }
                          } catch (err) {
                            if (err instanceof SecurityError) throw err;
                            // Leave inbox file intact if DLQ write or unlink fails
                            metrics.recordBackgroundError('compaction');
                            logStructuredError({
                              event: 'compaction_error',
                              subsystem: 'compaction',
                              operation: 'move_expired_to_dlq',
                              err,
                              message: `Failed moving expired envelope ${fullFilePath} to DLQ: ${err.message}`
                            });
                          }
                        }
                      }, { ttlMs: lockTtlMs, timeoutMs: 2000, meshDir });
                    } catch (err) {
                      if (err instanceof LockTimeoutError) {
                        pushSkippedLocked(report, 'dlq');
                        break;
                      }
                      throw err;
                    }
                  }
                }
              };

              try {
                await withLock(entryName, runUnderMailboxLock, {
                  ttlMs: lockTtlMs,
                  timeoutMs: 2000,
                  meshDir
                });
              } catch (err) {
                if (err instanceof LockTimeoutError) {
                  pushSkippedLocked(report, entryName);
                  return committedCount;
                }
                throw err;
              }

              if (isAntigravityMailbox && committedAntigravity.length > 0) {
                if (dualSyncLockHandle && dualSyncLockHandle.leaseLost) {
                  return committedCount;
                }
                const tombstoneIds = new Set();
                for (const item of committedAntigravity) {
                  if (item.targetId) tombstoneIds.add(item.targetId);
                  if (item.fileMsgId) tombstoneIds.add(item.fileMsgId);
                }
                if (tombstoneIds.size > 0) {
                  await recordAckTombstones(entryName, tombstoneIds, {
                    meshDir,
                    ttlMs: options.tombstoneTtlMs
                  });
                }
                if (dualSyncLockHandle && dualSyncLockHandle.leaseLost) {
                  return committedCount;
                }
                await removeMirroredAntigravityCopies(
                  entryName,
                  committedAntigravity,
                  fullDir,
                  options
                );
              }

              return committedCount;
            };

            let committedCount = 0;
            if (isAntigravityMailbox) {
              try {
                committedCount = await withLock('antigravity_dual_sync', expireBatchRun, {
                  ttlMs: 5000,
                  timeoutMs: 2000,
                  meshDir,
                  renew: true
                });
              } catch (err) {
                if (err instanceof LockTimeoutError) {
                  pushSkippedLocked(report, 'antigravity_dual_sync');
                } else {
                  throw err;
                }
              }
            } else {
              committedCount = await expireBatchRun();
            }

            const unpruned = expiredCandidates.length - committedCount;
            if (unpruned > 0) {
              activeMessagesCount += unpruned;
            }
          }
        }
      } else {
        activeMessagesCount += messageCandidates.length;
      }

      // Prune empty mailbox directories if 0 active messages remain
      if (pruneEmpty && activeMessagesCount === 0) {
        const isEmptyNow = dryRun
          ? (files.length - prunedTempInMailbox - prunedExpiredInMailbox - archivedExpiredInMailbox === 0)
          : true;
        if (isEmptyNow) {
          if (!dryRun) {
            let remainingFiles = [];
            try {
              await assertNoSymlinkPath(fullDir, meshDir);
              const dirStat = await fs.promises.lstat(fullDir);
              if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
              remainingFiles = await fs.promises.readdir(fullDir);
            } catch {
              continue;
            }

            if (remainingFiles.length === 0) {
              try {
                await assertNoSymlinkPath(fullDir, meshDir);
                await retryNtfsOperation(() => fs.promises.rmdir(fullDir));
                invalidateInboxCache(fullDir);
                report.prunedEmptyMailboxes.push(entryName);
              } catch {}
            }
          } else {
            report.prunedEmptyMailboxes.push(entryName);
          }
        }
      }
    }
  }

  // Unified global store compaction (skipped when compacting a single targetMailbox)
  if (!targetMailbox) {
    // 2. Compact mesh/channels/
    if (options.compactChannels !== false) {
      const hasChannelsDir = await isSafeExistingDir(channelsDir, meshDir);
      if (hasChannelsDir) {
        const channelRetention = {
          maxMessages: parsePositiveIntConfig(options.channelMaxMessages, 'INTERCOM_CHANNEL_MAX_MESSAGES', DEFAULT_CHANNEL_MAX_MESSAGES),
          maxBytes: parsePositiveIntConfig(options.channelMaxBytes, 'INTERCOM_CHANNEL_MAX_BYTES', DEFAULT_CHANNEL_MAX_BYTES),
          maxAgeMs: parseNonNegativeIntConfig(options.channelMaxAgeMs, 'INTERCOM_CHANNEL_MAX_AGE_MS', DEFAULT_CHANNEL_MAX_AGE_MS),
          lowWaterRatio: options.channelLowWaterRatio !== undefined ? options.channelLowWaterRatio : 1,
          now
        };

        let chanFiles = [];
        try {
          chanFiles = await fs.promises.readdir(channelsDir);
        } catch {}

        const channelNames = new Set();
        for (const f of chanFiles) {
          if (f.startsWith('.tmp') || f.endsWith('.tmp')) {
            if (pruneTemp) {
              const fullFilePath = path.join(channelsDir, f);
              if (isActiveTempFile(fullFilePath)) continue;
              try {
                await assertNoSymlinkPath(fullFilePath, meshDir);
                const st = await fs.promises.lstat(fullFilePath);
                if (st.isSymbolicLink() || !st.isFile()) continue;
                const ageMs = now - st.mtimeMs;
                if (ageMs > tempTtlMs && !isSafeFsTempOwnedByLivePid(f, ageMs, tempTtlMs)) {
                  if (!dryRun) {
                    if (isActiveTempFile(fullFilePath)) continue;
                    await assertNoSymlinkPath(fullFilePath, meshDir);
                    await retryNtfsOperation(() => fs.promises.unlink(fullFilePath));
                  }
                  report.prunedTempFiles++;
                  report.reclaimedBytes += st.size;
                }
              } catch {}
            }
          } else if (f.endsWith('.jsonl')) {
            channelNames.add(f.slice(0, -6));
          } else if (f.endsWith('.json')) {
            channelNames.add(f.slice(0, -5));
          }
        }

        for (const clean of channelNames) {
          const lockKey = `channel_${clean.replace(/[^a-zA-Z0-9_\-]/g, '_')}`;
          const jsonlFile = path.join(channelsDir, `${clean}.jsonl`);
          const legacyFile = path.join(channelsDir, `${clean}.json`);

          const compactSingleChannel = async () => {
            let jsonlStat = null;
            let legacyStat = null;
            try {
              await assertNoSymlinkPath(jsonlFile, meshDir);
              const st = await fs.promises.lstat(jsonlFile);
              if (st.isSymbolicLink()) return;
              if (st.isFile()) jsonlStat = st;
            } catch (err) {
              if (err instanceof SecurityError) {
                metrics.recordBackgroundError('compaction');
                logStructuredError({
                  event: 'compaction_security_error',
                  subsystem: 'compaction',
                  operation: 'compact_channel_stat',
                  err,
                  message: `Skipping unsafe channel file ${jsonlFile}: ${err.message}`
                });
                return;
              }
            }
            try {
              await assertNoSymlinkPath(legacyFile, meshDir);
              const st = await fs.promises.lstat(legacyFile);
              if (st.isSymbolicLink()) return;
              if (st.isFile()) legacyStat = st;
            } catch (err) {
              if (err instanceof SecurityError) {
                metrics.recordBackgroundError('compaction');
                logStructuredError({
                  event: 'compaction_security_error',
                  subsystem: 'compaction',
                  operation: 'compact_channel_stat',
                  err,
                  message: `Skipping unsafe channel file ${legacyFile}: ${err.message}`
                });
                return;
              }
            }

            const hasJsonl = Boolean(jsonlStat);
            const hasLegacy = Boolean(legacyStat);
            if (!hasJsonl && !hasLegacy) return;

            let existingBytes = 0;
            const allMessages = [];
            try {
              if (hasLegacy) {
                existingBytes += legacyStat.size;
                const raw = await retryNtfsOperation(() => safeReadFile(legacyFile, 'utf8', { baseDir: meshDir }));
                allMessages.push(...parseChannelLogContent(raw));
              }
              if (hasJsonl) {
                existingBytes += jsonlStat.size;
                const raw = await retryNtfsOperation(() => safeReadFile(jsonlFile, 'utf8', { baseDir: meshDir }));
                allMessages.push(...parseChannelLogContent(raw));
              }
            } catch (err) {
              if (err instanceof SecurityError) {
                metrics.recordBackgroundError('compaction');
                logStructuredError({
                  event: 'compaction_security_error',
                  subsystem: 'compaction',
                  operation: 'compact_channel_read',
                  err,
                  message: `Skipping unsafe channel read for #${clean}: ${err.message}`
                });
                return;
              }
              metrics.recordBackgroundError('compaction');
              logStructuredError({
                event: 'compaction_error',
                subsystem: 'compaction',
                operation: 'compact_channel_read',
                err,
                message: `Failed reading channel #${clean}: ${err.message}`
              });
              return;
            }

            const { trimmedCount, serialized } = trimChannelMessages(allMessages, channelRetention);
            const needsMigration = hasLegacy;
            const needsTrim = trimmedCount > 0;

            if (needsMigration || needsTrim) {
              const newBytes = Buffer.byteLength(serialized, 'utf8');
              const reclaimed = Math.max(0, existingBytes - newBytes);

              if (!dryRun) {
                await atomicWriteFile(jsonlFile, serialized, { baseDir: meshDir });
                if (hasLegacy) {
                  try {
                    await retryNtfsOperation(() => safeUnlink(legacyFile, { baseDir: meshDir }));
                  } catch (unlinkErr) {
                    if (unlinkErr instanceof SecurityError) throw unlinkErr;
                  }
                }
                invalidateChannelMetadataCache(jsonlFile, legacyFile);
                if (trimmedCount > 0) {
                  try { metrics.recordChannelTrim(`#${clean}`, trimmedCount); } catch {}
                }
              }

              report.compactedChannels++;
              report.trimmedChannelMessages += trimmedCount;
              report.reclaimedBytes += reclaimed;
            }
          };

          if (dryRun) {
            const lockDir = path.join(locksDir, `${lockKey}.lock`);
            const isLocked = await fs.promises.access(lockDir).then(() => true, () => false);
            if (isLocked) {
              report.skippedLocked.push(`#${clean}`);
              continue;
            }
            await compactSingleChannel();
          } else {
            try {
              await withLock(lockKey, compactSingleChannel, { ttlMs: 3000, timeoutMs: 2000, meshDir, renew: true });
            } catch (err) {
              if (err instanceof LockTimeoutError) {
                report.skippedLocked.push(`#${clean}`);
              } else {
                throw err;
              }
            }
          }
        }
      }
    }

    // 3. Compact mesh/archive/<YYYY-MM-DD>/
    if (options.pruneArchive !== false) {
      const archiveRetentionMs = parseNonNegativeIntConfig(
        options.archiveRetentionMs,
        'INTERCOM_ARCHIVE_RETENTION_MS',
        DEFAULT_ARCHIVE_RETENTION_MS
      );
      const hasArchiveDir = await isSafeExistingDir(archiveDir, meshDir);
      if (hasArchiveDir) {
        let entries = [];
        try {
          entries = await fs.promises.readdir(archiveDir, { withFileTypes: true });
        } catch {}

        for (const entry of entries) {
          if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
          if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
          const dateMs = Date.parse(`${entry.name}T23:59:59.999Z`);
          if (!Number.isFinite(dateMs)) continue;
          if (now - dateMs > archiveRetentionMs) {
            const fullDateDir = path.join(archiveDir, entry.name);
            try {
              await assertNoSymlinkPath(fullDateDir, meshDir);
              const dirStat = await fs.promises.lstat(fullDateDir);
              if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
              const stats = await computeDirStatsAsync(fullDateDir);
              if (!dryRun) {
                await assertNoSymlinkPath(fullDateDir, meshDir);
                await retryNtfsOperation(() => fs.promises.rm(fullDateDir, { recursive: true, force: true }));
              }
              report.prunedArchiveDirs++;
              report.prunedArchiveFiles += stats.files;
              report.reclaimedBytes += stats.bytes;
            } catch {}
          }
        }
      }
    }

    // 4. Compact mesh/handoffs/ (terminal handoffs older than handoffTtlMs)
    if (options.pruneHandoffs !== false) {
      const handoffTtlMs = parseNonNegativeIntConfig(
        options.handoffTtlMs,
        'INTERCOM_HANDOFF_TTL_MS',
        DEFAULT_HANDOFF_TTL_MS
      );
      const hasHandoffsDir = await isSafeExistingDir(handoffsDir, meshDir);
      if (hasHandoffsDir) {
        let files = [];
        try {
          files = await fs.promises.readdir(handoffsDir);
        } catch {}

        for (const f of files) {
          const fullFilePath = path.join(handoffsDir, f);
          if (f.startsWith('.tmp') || f.endsWith('.tmp')) {
            if (pruneTemp) {
              if (isActiveTempFile(fullFilePath)) continue;
              try {
                await assertNoSymlinkPath(fullFilePath, meshDir);
                const st = await fs.promises.lstat(fullFilePath);
                if (st.isSymbolicLink() || !st.isFile()) continue;
                const ageMs = now - st.mtimeMs;
                if (ageMs > tempTtlMs && !isSafeFsTempOwnedByLivePid(f, ageMs, tempTtlMs)) {
                  if (!dryRun) {
                    if (isActiveTempFile(fullFilePath)) continue;
                    await assertNoSymlinkPath(fullFilePath, meshDir);
                    await retryNtfsOperation(() => fs.promises.unlink(fullFilePath));
                  }
                  report.prunedTempFiles++;
                  report.reclaimedBytes += st.size;
                }
              } catch {}
            }
            continue;
          }
          if (!f.endsWith('.json')) continue;

          const cleanId = f.slice(0, -5);
          const lockDir = path.join(locksDir, `handoff_${cleanId}.lock`);
          const isLocked = await fs.promises.access(lockDir).then(() => true, () => false);
          if (isLocked) {
            report.skippedLocked.push(`handoff:${cleanId}`);
            continue;
          }

          try {
            await assertNoSymlinkPath(fullFilePath, meshDir);
            const st = await fs.promises.lstat(fullFilePath);
            if (st.isSymbolicLink() || !st.isFile()) continue;
            const raw = await retryNtfsOperation(() => safeReadFile(fullFilePath, 'utf8', { baseDir: meshDir }));
            const record = JSON.parse(raw);
            if (!record) continue;
            let effectiveMs = NaN;
            if (TERMINAL_HANDOFF_STATES.has(record.status)) {
              const refTimeStr = record.completedAt || record.rejectedAt || record.expiresAt || record.createdAt;
              const refMs = refTimeStr ? Date.parse(refTimeStr) : NaN;
              effectiveMs = Number.isFinite(refMs) ? refMs : st.mtimeMs;
            } else if (record.status === 'INITIATED') {
              const expiresMs = record.expiresAt ? Date.parse(record.expiresAt) : NaN;
              if (!Number.isFinite(expiresMs) || expiresMs >= now) continue;
              effectiveMs = expiresMs;
            } else {
              continue;
            }
            if (now - effectiveMs > handoffTtlMs) {
              if (!dryRun) {
                await assertNoSymlinkPath(fullFilePath, meshDir);
                await retryNtfsOperation(() => fs.promises.unlink(fullFilePath));
              }
              report.prunedHandoffs++;
              report.reclaimedBytes += st.size;
            }
          } catch {}
        }
      }
    }

    const dlqTtlMs = parseNonNegativeIntConfig(options.dlqTtlMs, 'INTERCOM_DLQ_TTL_MS', DEFAULT_DLQ_TTL_MS);

    // 5. Compact mesh/dlq/ (unlocked bounded-concurrency scan + short-locked batched commits)
    if (options.pruneDlq !== false) {
      const dlqMaxCount = parsePositiveIntConfig(options.dlqMaxCount, 'INTERCOM_DLQ_MAX_COUNT', DEFAULT_DLQ_MAX_COUNT);
      await compactDlqStoreAsync({
        storeDir: dlqDir,
        meshDir,
        locksDir,
        dryRun,
        pruneTemp,
        tempTtlMs,
        ttlMs: dlqTtlMs,
        maxCount: dlqMaxCount,
        batchSize: dlqCompactBatchSize,
        checkClaimed: true,
        prunedField: 'prunedDlqFiles',
        probeLockIfEmpty: true,
        report
      });
    }

    // 6. Compact mesh/dlq/poison/ (expired or over max count)
    if (options.prunePoisonDlq !== false) {
      const poisonDlqTtlMs = parseNonNegativeIntConfig(
        options.poisonDlqTtlMs,
        'INTERCOM_POISON_DLQ_TTL_MS',
        dlqTtlMs
      );
      const poisonDlqMaxCount = parsePositiveIntConfig(
        options.poisonDlqMaxCount,
        'INTERCOM_POISON_DLQ_MAX_COUNT',
        DEFAULT_DLQ_MAX_COUNT
      );
      await compactDlqStoreAsync({
        storeDir: poisonDir,
        meshDir,
        locksDir,
        dryRun,
        pruneTemp,
        tempTtlMs,
        ttlMs: poisonDlqTtlMs,
        maxCount: poisonDlqMaxCount,
        batchSize: dlqCompactBatchSize,
        checkClaimed: false,
        prunedField: 'prunedPoisonDlqFiles',
        probeLockIfEmpty: false,
        report
      });
    }
  }

  report.prunedDirs = report.prunedEmptyMailboxes.length;
  if (!dryRun) {
    metrics.recordCompactionRun(report.prunedDirs, report.reclaimedBytes);
  }
  return report;
}

/**
 * Synchronous variant of readInbox with discrete priority & legacy file fallback
 * @param {string} recipient 
 * @param {object} [options={}]
 * @returns {Array<MessageEnvelope|object>}
 */
function readInboxSync(recipient, options = {}) {
  const cleanRecipient = validateAgentName(recipient);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const inboxDir = path.join(meshDir, 'inbox', cleanRecipient);
  const legacyFile = getInboxFile(cleanRecipient, meshDir);
  const envelopes = [];
  const limit = (options && typeof options.limit === 'number') ? options.limit : null;
  const resolvedOrder = (options && options.order) || ((options && options.newestFirst) ? 'desc' : 'asc');
  const filterFn = buildInboxReadFilter(options);
  const hasDeliveryFilter = filterFn !== null;

  if (fs.existsSync(legacyFile)) {
    try {
      const migTimeout = (options && typeof options.migrationLockTimeoutMs === 'number')
        ? options.migrationLockTimeoutMs
        : 500;
      migrateLegacyMailboxSync(cleanRecipient, { meshDir, timeoutMs: migTimeout });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  const legacyStillExists = fs.existsSync(legacyFile);
  const effectiveDiscreteLimit = legacyStillExists ? null : limit;
  const effectiveDiscreteLoadLimit = (legacyStillExists || hasDeliveryFilter) ? null : limit;

  if (fs.existsSync(inboxDir)) {
    assertNoSymlinkPathSync(inboxDir, meshDir);
    try {
      const dirStat = fs.lstatSync(inboxDir);
      const dirCached = inboxDirCache.get(inboxDir);
      let cacheHandled = false;

      if (dirCached && dirCached.mtimeMs === dirStat.mtimeMs) {
        if (dirCached.allLoaded) {
          const list = resolvedOrder === 'desc' ? dirCached.allDesc : dirCached.allAsc;
          const candidateList = (!legacyStillExists && filterFn) ? list.filter(filterFn) : list;
          const sliced = effectiveDiscreteLimit !== null ? candidateList.slice(0, effectiveDiscreteLimit) : candidateList;
          envelopes.push(...sliced.map(cloneEnvelope));
          cacheHandled = true;
        } else if (!hasDeliveryFilter && dirCached.limit !== null && effectiveDiscreteLimit !== null && dirCached.limit >= effectiveDiscreteLimit && dirCached.order === resolvedOrder) {
          envelopes.push(...dirCached.envelopes.slice(0, effectiveDiscreteLimit).map(cloneEnvelope));
          cacheHandled = true;
        }
      }

      if (!cacheHandled) {
        const files = retryNtfsOperationSync(() => fs.readdirSync(inboxDir));
        const parsedFiles = [];
        for (const f of files) {
          if (!ENVELOPE_FILENAME_REGEX.test(f)) continue;
          const sepIdx = f.indexOf('_');
          parsedFiles.push({
            file: f,
            ts: parseInt(f.slice(0, sepIdx), 10) || 0,
            idPart: f.slice(sepIdx + 1, -5)
          });
        }

        parsedFiles.sort((a, b) => {
          if (a.ts !== b.ts) return a.ts - b.ts;
          return a.idPart.localeCompare(b.idPart);
        });

        const messageFiles = parsedFiles.map(p => p.file);
        const allLoaded = effectiveDiscreteLoadLimit === null || messageFiles.length <= effectiveDiscreteLoadLimit;
        let targetFiles = messageFiles;

        if (!allLoaded) {
          targetFiles = resolvedOrder === 'desc'
            ? messageFiles.slice(-effectiveDiscreteLoadLimit)
            : messageFiles.slice(0, effectiveDiscreteLoadLimit);
        }

        const loadedEnvelopes = [];
        for (const file of targetFiles) {
          const fullPath = path.join(inboxDir, file);
          try {
            assertNoSymlinkPathSync(fullPath, meshDir);
            const fileStat = fs.lstatSync(fullPath);
            const cachedFile = fileEnvelopeCache.get(fullPath);
            if (cachedFile && cachedFile.mtimeMs === fileStat.mtimeMs) {
              loadedEnvelopes.push(cachedFile.envelope);
            } else {
              const content = retryNtfsOperationSync(() => safeReadFileSync(fullPath, 'utf8', { baseDir: meshDir }));
              const parsed = JSON.parse(content);
              const env = freezeEnvelopeDeep(buildEnvelopeFromParsed(parsed));
              fileEnvelopeCache.set(fullPath, { mtimeMs: fileStat.mtimeMs, envelope: env });
              loadedEnvelopes.push(env);
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            continue;
          }
        }

        if (allLoaded) {
          const allAsc = loadedEnvelopes;
          const allDesc = [...loadedEnvelopes].reverse();
          inboxDirCache.set(inboxDir, {
            mtimeMs: dirStat.mtimeMs,
            allLoaded: true,
            allAsc,
            allDesc
          });
          const list = resolvedOrder === 'desc' ? allDesc : allAsc;
          const candidateList = (!legacyStillExists && filterFn) ? list.filter(filterFn) : list;
          const sliced = effectiveDiscreteLimit !== null ? candidateList.slice(0, effectiveDiscreteLimit) : candidateList;
          envelopes.push(...sliced.map(cloneEnvelope));
        } else {
          if (resolvedOrder === 'desc') {
            loadedEnvelopes.reverse();
          }
          inboxDirCache.set(inboxDir, {
            mtimeMs: dirStat.mtimeMs,
            allLoaded: false,
            limit: effectiveDiscreteLimit,
            order: resolvedOrder,
            envelopes: loadedEnvelopes
          });
          envelopes.push(...loadedEnvelopes.map(cloneEnvelope));
        }
      }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
  }

  // Fallback non-destructive read-merge if legacy file still exists (e.g., lock contention or read-only FS)
  if (legacyStillExists) {
    const legacyItems = readLegacyMailboxArraySync(legacyFile, meshDir);
    if (legacyItems && legacyItems.length > 0) {
      return mergeDiscreteAndLegacyMessages(envelopes, legacyItems, cleanRecipient, resolvedOrder, limit, filterFn);
    }
    const filtered = filterFn ? envelopes.filter(filterFn) : envelopes;
    return limit !== null ? filtered.slice(0, limit) : filtered;
  }

  return envelopes;
}

/**
 * Targeted synchronous single-message lookup for an agent's inbox.
 * Uses warm inboxDirCache when available, otherwise matches <ts>_<idPart>.json
 * filenames without reading unrelated inbox files.
 * @param {string} recipient
 * @param {string} messageId
 * @param {object} [options={}]
 * @returns {MessageEnvelope|object|null}
 */
function readInboxMessageSync(recipient, messageId, options = {}) {
  const validatedLegacy = validateLegacyAgentName(recipient);
  if (messageId === undefined || messageId === null) return null;
  const targetId = String(messageId).trim();
  if (!targetId) return null;

  const meshDir = (options && options.meshDir) || getMeshDir();
  if (SAFE_IDENTIFIER_REGEX.test(validatedLegacy)) {
    const inboxDir = path.join(meshDir, 'inbox', validatedLegacy);
    if (fs.existsSync(inboxDir)) {
      assertNoSymlinkPathSync(inboxDir, meshDir);
      try {
        const dirStat = fs.lstatSync(inboxDir);
        const dirCached = inboxDirCache.get(inboxDir);
        let cacheResolved = false;

        if (dirCached && dirCached.mtimeMs === dirStat.mtimeMs) {
          if (dirCached.allLoaded) {
            const hit = dirCached.allAsc.find((m) => m && String(m.id) === targetId);
            if (hit) return cloneEnvelope(hit);
            cacheResolved = true;
          } else if (Array.isArray(dirCached.envelopes)) {
            const hit = dirCached.envelopes.find((m) => m && String(m.id) === targetId);
            if (hit) return cloneEnvelope(hit);
          }
        }

        if (!cacheResolved) {
          const files = retryNtfsOperationSync(() => fs.readdirSync(inboxDir));
          const matchingFiles = [];
          for (const f of files) {
            if (!ENVELOPE_FILENAME_REGEX.test(f)) continue;
            const sepIdx = f.indexOf('_');
            if (f.slice(sepIdx + 1, -5) === targetId) {
              matchingFiles.push(f);
            }
          }

          for (const file of matchingFiles) {
            const fullPath = resolveSafePath(inboxDir, file);
            try {
              assertNoSymlinkPathSync(fullPath, meshDir);
              const fileStat = fs.lstatSync(fullPath);
              const cachedFile = fileEnvelopeCache.get(fullPath);
              if (cachedFile && cachedFile.mtimeMs === fileStat.mtimeMs) {
                if (cachedFile.envelope && String(cachedFile.envelope.id) === targetId) {
                  return cloneEnvelope(cachedFile.envelope);
                }
              } else {
                const content = retryNtfsOperationSync(() => safeReadFileSync(fullPath, 'utf8', { baseDir: meshDir }));
                const parsed = JSON.parse(content);
                const env = freezeEnvelopeDeep(buildEnvelopeFromParsed(parsed));
                fileEnvelopeCache.set(fullPath, { mtimeMs: fileStat.mtimeMs, envelope: env });
                if (env && String(env.id) === targetId) {
                  return cloneEnvelope(env);
                }
              }
            } catch (err) {
              if (err instanceof SecurityError) throw err;
              continue;
            }
          }
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }
  }

  const legacyFile = getInboxFile(validatedLegacy, meshDir);
  assertNoSymlinkPathSync(legacyFile, meshDir);
  if (fs.existsSync(legacyFile)) {
    try {
      const content = safeReadFileSync(legacyFile, 'utf8', { baseDir: meshDir });
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        return parsed.find((m) => m && String(m.id) === targetId) || null;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  return null;
}

function makeThenableArray(arr) {
  Object.defineProperty(arr, 'then', {
    value: function(onFulfilled, onRejected) {
      return Promise.resolve([...this]).then(onFulfilled, onRejected);
    },
    enumerable: false,
    configurable: true,
    writable: true
  });
  Object.defineProperty(arr, 'catch', {
    value: function(onRejected) {
      return Promise.resolve([...this]).catch(onRejected);
    },
    enumerable: false,
    configurable: true,
    writable: true
  });
  Object.defineProperty(arr, 'finally', {
    value: function(onFinally) {
      return Promise.resolve([...this]).finally(onFinally);
    },
    enumerable: false,
    configurable: true,
    writable: true
  });
  return arr;
}

/**
 * Reads all discrete message envelopes from an agent's inbox sorted chronologically
 * Returns a dual Array-Promise: supports sync Array methods and awaitable Promise without V8 deadlock
 * @param {string} recipient 
 * @param {object} options 
 * @returns {Promise<MessageEnvelope[]> & MessageEnvelope[]}
 */
function readInbox(recipient, options = {}) {
  const syncArr = readInboxSync(recipient, options);
  return makeThenableArray(syncArr);
}

const DEFAULT_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_TOMBSTONE_ENTRIES = 2000;

function getTombstoneFilePath(agentName, meshDir = getMeshDir()) {
  const clean = validateAgentName(agentName);
  const tombstoneDir = path.join(meshDir, 'tombstones');
  return resolveSafePath(tombstoneDir, `${clean}.json`);
}

function pruneTombstoneEntries(rawEntries, now = Date.now(), ttlMs = DEFAULT_TOMBSTONE_TTL_MS, maxEntries = MAX_TOMBSTONE_ENTRIES) {
  const effectiveTtl = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : DEFAULT_TOMBSTONE_TTL_MS;
  const effectiveMax = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : MAX_TOMBSTONE_ENTRIES;
  const kept = [];
  let prunedCount = 0;

  if (rawEntries && typeof rawEntries === 'object' && !Array.isArray(rawEntries)) {
    for (const [id, ts] of Object.entries(rawEntries)) {
      if (typeof id !== 'string' || !id.trim()) {
        prunedCount++;
        continue;
      }
      if (typeof ts !== 'number' || !Number.isFinite(ts) || (now - ts) > effectiveTtl) {
        prunedCount++;
        continue;
      }
      kept.push([id, ts]);
    }
  }

  if (kept.length > effectiveMax) {
    kept.sort((a, b) => b[1] - a[1]);
    prunedCount += kept.length - effectiveMax;
    kept.length = effectiveMax;
  }

  const cleaned = Object.create(null);
  for (const [id, ts] of kept) {
    cleaned[id] = ts;
  }
  return { cleaned, prunedCount };
}

/**
 * Records a bounded acknowledgement tombstone for an agent's message ID.
 * @param {string} agentName
 * @param {string} messageId
 * @param {object} [options]
 * @returns {Promise<boolean>}
 */
function extractEnvelopeIdFromFilename(filename) {
  if (typeof filename !== 'string' || !filename.endsWith('.json')) return null;
  if (!/^\d+_/.test(filename)) return null;
  const sepIdx = filename.indexOf('_');
  if (sepIdx <= 0) return null;
  const idPart = filename.slice(sepIdx + 1, -5).trim();
  return idPart || null;
}

async function recordAckTombstones(agentName, messageIds, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  const normalizedIds = [];
  const seen = new Set();
  for (const rawId of (messageIds || [])) {
    if (rawId === undefined || rawId === null) continue;
    const trimmed = String(rawId).trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalizedIds.push(trimmed);
  }
  if (normalizedIds.length === 0) return 0;

  const meshDir = (options && options.meshDir) || getMeshDir();
  const now = Number.isFinite(options && options.now) ? options.now : Date.now();
  const ttlMs = Number.isFinite(options && options.ttlMs) ? options.ttlMs : DEFAULT_TOMBSTONE_TTL_MS;
  const maxEntries = Number.isFinite(options && options.maxEntries) ? options.maxEntries : MAX_TOMBSTONE_ENTRIES;
  const tombstonePath = getTombstoneFilePath(cleanRecipient, meshDir);

  return await withLock(`tombstones_${cleanRecipient}`, async () => {
    let existing = {};
    try {
      const raw = await retryNtfsOperation(() => safeReadFile(tombstonePath, 'utf8', { baseDir: meshDir }));
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (!err || err.code !== 'ENOENT') {
        // Corrupt or unreadable JSON treated as empty
      }
    }

    const { cleaned } = pruneTombstoneEntries(existing, now, ttlMs, maxEntries);
    for (const id of normalizedIds) {
      cleaned[id] = now;
    }
    const bounded = pruneTombstoneEntries(cleaned, now, ttlMs, maxEntries).cleaned;
    await atomicWriteFile(tombstonePath, JSON.stringify(bounded, null, 2), { baseDir: meshDir });
    return normalizedIds.length;
  }, { meshDir });
}

function recordAckTombstonesSync(agentName, messageIds, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  const normalizedIds = [];
  const seen = new Set();
  for (const rawId of (messageIds || [])) {
    if (rawId === undefined || rawId === null) continue;
    const trimmed = String(rawId).trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalizedIds.push(trimmed);
  }
  if (normalizedIds.length === 0) return 0;

  const meshDir = (options && options.meshDir) || getMeshDir();
  const now = Number.isFinite(options && options.now) ? options.now : Date.now();
  const ttlMs = Number.isFinite(options && options.ttlMs) ? options.ttlMs : DEFAULT_TOMBSTONE_TTL_MS;
  const maxEntries = Number.isFinite(options && options.maxEntries) ? options.maxEntries : MAX_TOMBSTONE_ENTRIES;
  const tombstonePath = getTombstoneFilePath(cleanRecipient, meshDir);

  return withLockSync(`tombstones_${cleanRecipient}`, () => {
    let existing = {};
    try {
      const raw = retryNtfsOperationSync(() => safeReadFileSync(tombstonePath, 'utf8', { baseDir: meshDir }));
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (!err || err.code !== 'ENOENT') {
        // Corrupt or unreadable JSON treated as empty
      }
    }

    const { cleaned } = pruneTombstoneEntries(existing, now, ttlMs, maxEntries);
    for (const id of normalizedIds) {
      cleaned[id] = now;
    }
    const bounded = pruneTombstoneEntries(cleaned, now, ttlMs, maxEntries).cleaned;
    atomicWriteFileSync(tombstonePath, JSON.stringify(bounded, null, 2), { baseDir: meshDir });
    return normalizedIds.length;
  }, { meshDir });
}

async function recordAckTombstone(agentName, messageId, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  if (typeof messageId !== 'string' || !messageId.trim()) return false;
  const recorded = await recordAckTombstones(cleanRecipient, [messageId.trim()], options);
  return recorded > 0;
}

/**
 * Reads active (non-expired) acknowledgement tombstones for an agent.
 * @param {string} agentName
 * @param {object} [options]
 * @returns {Promise<Set<string>>}
 */
async function readAckTombstones(agentName, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const now = Number.isFinite(options && options.now) ? options.now : Date.now();
  const ttlMs = Number.isFinite(options && options.ttlMs) ? options.ttlMs : DEFAULT_TOMBSTONE_TTL_MS;
  const maxEntries = Number.isFinite(options && options.maxEntries) ? options.maxEntries : MAX_TOMBSTONE_ENTRIES;
  const tombstonePath = getTombstoneFilePath(cleanRecipient, meshDir);

  await assertNoSymlinkPath(tombstonePath, meshDir);
  try {
    await fs.promises.lstat(tombstonePath);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') return new Set();
    throw err;
  }

  try {
    const raw = await retryNtfsOperation(() => safeReadFile(tombstonePath, 'utf8', { baseDir: meshDir }));
    const parsed = JSON.parse(raw);
    const { cleaned } = pruneTombstoneEntries(parsed, now, ttlMs, maxEntries);
    return new Set(Object.keys(cleaned));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') return new Set();
    return new Set();
  }
}

/**
 * Synchronous variant of readAckTombstones.
 * @param {string} agentName
 * @param {object} [options]
 * @returns {Set<string>}
 */
function readAckTombstonesSync(agentName, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const now = Number.isFinite(options && options.now) ? options.now : Date.now();
  const ttlMs = Number.isFinite(options && options.ttlMs) ? options.ttlMs : DEFAULT_TOMBSTONE_TTL_MS;
  const maxEntries = Number.isFinite(options && options.maxEntries) ? options.maxEntries : MAX_TOMBSTONE_ENTRIES;
  const tombstonePath = getTombstoneFilePath(cleanRecipient, meshDir);

  assertNoSymlinkPathSync(tombstonePath, meshDir);
  try {
    fs.lstatSync(tombstonePath);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') return new Set();
    throw err;
  }

  try {
    const raw = retryNtfsOperationSync(() => safeReadFileSync(tombstonePath, 'utf8', { baseDir: meshDir }));
    const parsed = JSON.parse(raw);
    const { cleaned } = pruneTombstoneEntries(parsed, now, ttlMs, maxEntries);
    return new Set(Object.keys(cleaned));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') return new Set();
    return new Set();
  }
}

async function isMessageTombstoned(agentName, messageId, options = {}) {
  if (typeof messageId !== 'string' || !messageId.trim()) return false;
  const set = await readAckTombstones(agentName, options);
  return set.has(messageId.trim());
}

function isMessageTombstonedSync(agentName, messageId, options = {}) {
  if (typeof messageId !== 'string' || !messageId.trim()) return false;
  const set = readAckTombstonesSync(agentName, options);
  return set.has(messageId.trim());
}

/**
 * Prunes expired or excess tombstone entries on disk for an agent without touching active inbox locks.
 * @param {string} agentName
 * @param {object} [options]
 * @returns {Promise<{ prunedCount: number, remainingCount: number }>}
 */
async function pruneAckTombstones(agentName, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const now = Number.isFinite(options && options.now) ? options.now : Date.now();
  const ttlMs = Number.isFinite(options && options.ttlMs) ? options.ttlMs : DEFAULT_TOMBSTONE_TTL_MS;
  const maxEntries = Number.isFinite(options && options.maxEntries) ? options.maxEntries : MAX_TOMBSTONE_ENTRIES;
  const tombstonePath = getTombstoneFilePath(cleanRecipient, meshDir);

  await assertNoSymlinkPath(tombstonePath, meshDir);
  try {
    await fs.promises.lstat(tombstonePath);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') {
      return { prunedCount: 0, remainingCount: 0 };
    }
    throw err;
  }

  return await withLock(`tombstones_${cleanRecipient}`, async () => {
    let existing = {};
    try {
      const raw = await retryNtfsOperation(() => safeReadFile(tombstonePath, 'utf8', { baseDir: meshDir }));
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      return { prunedCount: 0, remainingCount: 0 };
    }

    const { cleaned, prunedCount } = pruneTombstoneEntries(existing, now, ttlMs, maxEntries);
    const remainingCount = Object.keys(cleaned).length;
    if (prunedCount > 0) {
      await atomicWriteFile(tombstonePath, JSON.stringify(cleaned, null, 2), { baseDir: meshDir });
    }
    return { prunedCount, remainingCount };
  }, { meshDir });
}

function pruneAckTombstonesSync(agentName, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const now = Number.isFinite(options && options.now) ? options.now : Date.now();
  const ttlMs = Number.isFinite(options && options.ttlMs) ? options.ttlMs : DEFAULT_TOMBSTONE_TTL_MS;
  const maxEntries = Number.isFinite(options && options.maxEntries) ? options.maxEntries : MAX_TOMBSTONE_ENTRIES;
  const tombstonePath = getTombstoneFilePath(cleanRecipient, meshDir);

  assertNoSymlinkPathSync(tombstonePath, meshDir);
  try {
    fs.lstatSync(tombstonePath);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') {
      return { prunedCount: 0, remainingCount: 0 };
    }
    throw err;
  }

  return withLockSync(`tombstones_${cleanRecipient}`, () => {
    let existing = {};
    try {
      const raw = retryNtfsOperationSync(() => safeReadFileSync(tombstonePath, 'utf8', { baseDir: meshDir }));
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      return { prunedCount: 0, remainingCount: 0 };
    }

    const { cleaned, prunedCount } = pruneTombstoneEntries(existing, now, ttlMs, maxEntries);
    const remainingCount = Object.keys(cleaned).length;
    if (prunedCount > 0) {
      atomicWriteFileSync(tombstonePath, JSON.stringify(cleaned, null, 2), { baseDir: meshDir });
    }
    return { prunedCount, remainingCount };
  }, { meshDir });
}

async function removeMirroredAntigravityCopies(cleanRecipient, items, primaryInboxDir, options = {}) {
  if (cleanRecipient.toLowerCase() !== 'antigravity') return;
  if (!Array.isArray(items) || items.length === 0) return;
  try {
    const workspaceRoot = (options && options.workspaceRoot)
      ? path.resolve(options.workspaceRoot)
      : path.resolve(process.cwd());
    const workspaceInbox = path.resolve(workspaceRoot, '.agents', 'mesh', 'inbox', 'antigravity');
    if (workspaceInbox === path.resolve(primaryInboxDir)) return;

    const targetFileNames = new Set();
    const targetIds = new Set();
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.fileName) targetFileNames.add(item.fileName);
      if (item.targetId) targetIds.add(String(item.targetId));
      if (item.fileMsgId) targetIds.add(String(item.fileMsgId));
    }
    if (targetFileNames.size === 0 && targetIds.size === 0) return;

    let mirrorFiles;
    try {
      mirrorFiles = await retryNtfsOperation(() => safeReaddir(workspaceInbox, { baseDir: workspaceRoot }));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (err && err.code === 'ENOENT') return;
      return;
    }

    for (const f of mirrorFiles) {
      if (f.startsWith('.tmp') || f.endsWith('.tmp') || !f.endsWith('.json')) continue;
      let matched = targetFileNames.has(f);
      if (!matched && /^\d+_/.test(f)) {
        const sepIdx = f.indexOf('_');
        const extracted = f.slice(sepIdx + 1, -5);
        if (targetIds.has(extracted)) {
          matched = true;
        }
      }
      if (!matched) continue;
      try {
        const candidatePath = resolveSafePath(workspaceInbox, f);
        await retryNtfsOperation(async () => {
          try {
            await safeUnlink(candidatePath, { baseDir: workspaceRoot });
          } catch (unlinkErr) {
            if (unlinkErr && unlinkErr.code === 'ENOENT') return;
            throw unlinkErr;
          }
        });
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if (!err || err.code !== 'ENOENT') {
          // Skip failed per-file mirror cleanup without failing compaction
        }
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
}

async function removeMirroredAntigravityCopy(cleanRecipient, targetFile, targetId, primaryInboxDir, options = {}) {
  if (cleanRecipient.toLowerCase() !== 'antigravity') return;
  try {
    const workspaceRoot = (options && options.workspaceRoot)
      ? path.resolve(options.workspaceRoot)
      : path.resolve(process.cwd());
    const workspaceInbox = path.resolve(workspaceRoot, '.agents', 'mesh', 'inbox', 'antigravity');
    if (workspaceInbox === path.resolve(primaryInboxDir)) return;

    await assertNoSymlinkPath(workspaceInbox, workspaceRoot);
    if (!fs.existsSync(workspaceInbox)) return;

    if (targetFile) {
      try {
        const exactPath = resolveSafePath(workspaceInbox, targetFile);
        await assertNoSymlinkPath(exactPath, workspaceRoot);
        if (fs.existsSync(exactPath)) {
          await retryNtfsOperation(async () => {
            await assertNoSymlinkPath(exactPath, workspaceRoot);
            if (fs.existsSync(exactPath)) {
              await fs.promises.unlink(exactPath);
            }
          });
        }
      } catch (err) {
        if (!(err instanceof SecurityError) && (!err || err.code !== 'ENOENT')) {
          // Skip failed per-file mirror cleanup without failing ackMessage
        }
      }
    }

    await assertNoSymlinkPath(workspaceInbox, workspaceRoot);
    const mirrorFiles = await retryNtfsOperation(() => fs.promises.readdir(workspaceInbox));
    for (const f of mirrorFiles) {
      if (f.startsWith('.tmp') || f.endsWith('.tmp') || !f.endsWith('.json')) continue;
      if (!/^\d+_/.test(f)) continue;
      const sepIdx = f.indexOf('_');
      if (f.slice(sepIdx + 1, -5) === targetId) {
        try {
          const candidatePath = resolveSafePath(workspaceInbox, f);
          await assertNoSymlinkPath(candidatePath, workspaceRoot);
          await retryNtfsOperation(async () => {
            await assertNoSymlinkPath(candidatePath, workspaceRoot);
            if (fs.existsSync(candidatePath)) {
              await fs.promises.unlink(candidatePath);
            }
          });
        } catch (err) {
          if (!(err instanceof SecurityError) && (!err || err.code !== 'ENOENT')) {
            // Skip failed per-file mirror cleanup without failing ackMessage
          }
        }
      }
    }
  } catch {}
}

function clearMirroredAntigravityInboxSync(primaryInboxDir, options = {}) {
  const clearedIds = new Set();
  try {
    const workspaceRoot = (options && options.workspaceRoot)
      ? path.resolve(options.workspaceRoot)
      : path.resolve(process.cwd());
    const workspaceInbox = path.resolve(workspaceRoot, '.agents', 'mesh', 'inbox', 'antigravity');
    if (workspaceInbox === path.resolve(primaryInboxDir)) return clearedIds;

    assertNoSymlinkPathSync(workspaceInbox, workspaceRoot);
    if (!fs.existsSync(workspaceInbox)) return clearedIds;
    const dirStat = fs.lstatSync(workspaceInbox);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return clearedIds;

    const files = retryNtfsOperationSync(() => fs.readdirSync(workspaceInbox));
    for (const f of files) {
      if (!f.endsWith('.json') && !f.endsWith('.tmp')) continue;
      try {
        const candidatePath = resolveSafePath(workspaceInbox, f);
        const st = fs.lstatSync(candidatePath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        assertNoSymlinkPathSync(candidatePath, workspaceRoot);
        if (f.endsWith('.json') && !f.startsWith('.tmp')) {
          const fileId = extractEnvelopeIdFromFilename(f);
          if (fileId) clearedIds.add(fileId);
          try {
            const raw = retryNtfsOperationSync(() => safeReadFileSync(candidatePath, 'utf8', { baseDir: workspaceRoot }));
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined && parsed.id !== null) {
              const idStr = String(parsed.id).trim();
              if (idStr) clearedIds.add(idStr);
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
        }
        retryNtfsOperationSync(() => {
          try {
            safeUnlinkSync(candidatePath, { baseDir: workspaceRoot });
          } catch (unlinkErr) {
            if (unlinkErr && unlinkErr.code === 'ENOENT') return;
            throw unlinkErr;
          }
        });
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if (!err || err.code !== 'ENOENT') {
          // Skip per-file mirror cleanup error without aborting clearInboxSync
        }
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  return clearedIds;
}

async function clearMirroredAntigravityInbox(primaryInboxDir, options = {}) {
  const clearedIds = new Set();
  const tempTtlMs = (options && Number.isFinite(options.tempTtlMs)) ? options.tempTtlMs : 60000;
  const now = Date.now();
  try {
    const workspaceRoot = (options && options.workspaceRoot)
      ? path.resolve(options.workspaceRoot)
      : path.resolve(process.cwd());
    const workspaceInbox = path.resolve(workspaceRoot, '.agents', 'mesh', 'inbox', 'antigravity');
    if (workspaceInbox === path.resolve(primaryInboxDir)) return clearedIds;

    await assertNoSymlinkPath(workspaceInbox, workspaceRoot);
    let dirStat;
    try {
      dirStat = await fs.promises.lstat(workspaceInbox);
    } catch {
      return clearedIds;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return clearedIds;

    const files = await retryNtfsOperation(() => fs.promises.readdir(workspaceInbox));
    for (const f of files) {
      if (!f.endsWith('.json') && !f.endsWith('.tmp')) continue;
      try {
        const candidatePath = resolveSafePath(workspaceInbox, f);
        const st = await fs.promises.lstat(candidatePath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        await assertNoSymlinkPath(candidatePath, workspaceRoot);
        if (f.endsWith('.tmp')) {
          if (isActiveTempFile(candidatePath)) continue;
          const ageMs = now - st.mtimeMs;
          if (isSafeFsTempOwnedByLivePid(f, ageMs, tempTtlMs)) continue;
          if (isActiveTempFile(candidatePath)) continue;
        } else if (f.endsWith('.json') && !f.startsWith('.tmp')) {
          const fileId = extractEnvelopeIdFromFilename(f);
          if (fileId) clearedIds.add(fileId);
          try {
            const raw = await retryNtfsOperation(() => safeReadFile(candidatePath, 'utf8', { baseDir: workspaceRoot }));
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined && parsed.id !== null) {
              const idStr = String(parsed.id).trim();
              if (idStr) clearedIds.add(idStr);
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
        }
        await retryNtfsOperation(async () => {
          try {
            await safeUnlink(candidatePath, { baseDir: workspaceRoot });
          } catch (unlinkErr) {
            if (unlinkErr && unlinkErr.code === 'ENOENT') return;
            throw unlinkErr;
          }
        });
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if (!err || err.code !== 'ENOENT') {
          // Skip per-file mirror cleanup error without aborting clearInbox
        }
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  return clearedIds;
}

/**
 * Truly asynchronous variant of readInbox using fs.promises and async NTFS retry
 * (never blocks the event loop with synchronous I/O or Atomics.wait).
 * @param {string} recipient
 * @param {object} [options={}]
 * @returns {Promise<Array<MessageEnvelope|object>>}
 */
async function readInboxAsync(recipient, options = {}) {
  const cleanRecipient = validateAgentName(recipient);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const inboxDir = path.join(meshDir, "inbox", cleanRecipient);
  const legacyFile = getInboxFile(cleanRecipient, meshDir);
  const envelopes = [];
  const limit = (options && typeof options.limit === "number") ? options.limit : null;
  const resolvedOrder = (options && options.order) || ((options && options.newestFirst) ? "desc" : "asc");
  const filterFn = buildInboxReadFilter(options);
  const hasDeliveryFilter = filterFn !== null;
  const unreadOnly = Boolean(options && options.unreadOnly === true);

  let hasLegacyBefore = false;
  try {
    await fs.promises.access(legacyFile);
    hasLegacyBefore = true;
  } catch {}
  if (hasLegacyBefore) {
    try {
      const migTimeout = (options && typeof options.migrationLockTimeoutMs === 'number')
        ? options.migrationLockTimeoutMs
        : 1500;
      await migrateLegacyMailboxAsync(cleanRecipient, { meshDir, timeoutMs: migTimeout });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  let legacyStillExists = false;
  if (hasLegacyBefore) {
    try {
      await fs.promises.access(legacyFile);
      legacyStillExists = true;
    } catch {}
  }
  const effectiveDiscreteLimit = legacyStillExists ? null : limit;
  const effectiveDiscreteLoadLimit = (legacyStillExists || hasDeliveryFilter) ? null : limit;

  try {
    await assertNoSymlinkPath(inboxDir, meshDir);
    const dirStat = await fs.promises.lstat(inboxDir);
    if (dirStat.isSymbolicLink()) {
      throw new SecurityError(`Symlink rejected in mesh path: "${inboxDir}"`);
    }
    const dirCached = inboxDirCache.get(inboxDir);
    let cacheHandled = false;

    if (dirCached && dirCached.mtimeMs === dirStat.mtimeMs) {
      if (unreadOnly) {
        if (dirCached.allLoaded) {
          const list = resolvedOrder === 'desc' ? dirCached.allDesc : dirCached.allAsc;
          const unreadList = list.filter((env) => !isEnvelopeRead(env));
          const candidateList = (!legacyStillExists && filterFn) ? unreadList.filter(filterFn) : unreadList;
          const sliced = effectiveDiscreteLimit !== null ? candidateList.slice(0, effectiveDiscreteLimit) : candidateList;
          envelopes.push(...sliced.map(cloneEnvelope));
          cacheHandled = true;
        } else if (dirCached.unread) {
          if (dirCached.unread.allLoaded) {
            const list = resolvedOrder === 'desc' ? dirCached.unread.allDesc : dirCached.unread.allAsc;
            const candidateList = (!legacyStillExists && filterFn) ? list.filter(filterFn) : list;
            const sliced = effectiveDiscreteLimit !== null ? candidateList.slice(0, effectiveDiscreteLimit) : candidateList;
            envelopes.push(...sliced.map(cloneEnvelope));
            cacheHandled = true;
          } else if (
            !hasDeliveryFilter &&
            dirCached.unread.limit !== null &&
            effectiveDiscreteLimit !== null &&
            dirCached.unread.limit >= effectiveDiscreteLimit &&
            dirCached.unread.order === resolvedOrder
          ) {
            envelopes.push(...dirCached.unread.envelopes.slice(0, effectiveDiscreteLimit).map(cloneEnvelope));
            cacheHandled = true;
          }
        }
      } else if (dirCached.allLoaded) {
        const list = resolvedOrder === 'desc' ? dirCached.allDesc : dirCached.allAsc;
        const candidateList = (!legacyStillExists && filterFn) ? list.filter(filterFn) : list;
        const sliced = effectiveDiscreteLimit !== null ? candidateList.slice(0, effectiveDiscreteLimit) : candidateList;
        envelopes.push(...sliced.map(cloneEnvelope));
        cacheHandled = true;
      } else if (!hasDeliveryFilter && dirCached.limit !== null && effectiveDiscreteLimit !== null && dirCached.limit >= effectiveDiscreteLimit && dirCached.order === resolvedOrder) {
        envelopes.push(...dirCached.envelopes.slice(0, effectiveDiscreteLimit).map(cloneEnvelope));
        cacheHandled = true;
      }
    }

    if (!cacheHandled) {
      const files = await retryNtfsOperation(() => fs.promises.readdir(inboxDir));
      const parsedFiles = [];
      for (const f of files) {
        if (!ENVELOPE_FILENAME_REGEX.test(f)) continue;
        const sepIdx = f.indexOf('_');
        parsedFiles.push({
          file: f,
          ts: parseInt(f.slice(0, sepIdx), 10) || 0,
          idPart: f.slice(sepIdx + 1, -5)
        });
      }

      parsedFiles.sort((a, b) => {
        if (a.ts !== b.ts) return a.ts - b.ts;
        return a.idPart.localeCompare(b.idPart);
      });

      const messageFiles = parsedFiles.map((p) => p.file);
      const READ_INBOX_CONCURRENCY = 16;
      const requestedConcurrency = (options && typeof options.concurrency === 'number' && Number.isFinite(options.concurrency))
        ? Math.max(1, Math.min(64, Math.floor(options.concurrency)))
        : READ_INBOX_CONCURRENCY;

      const loadSingleEnvelopeFile = async (file) => {
        const fullPath = path.join(inboxDir, file);
        const fileStat = await fs.promises.lstat(fullPath);
        if (fileStat.isSymbolicLink()) {
          throw new SecurityError(`Symlink rejected in mesh path: "${fullPath}"`);
        }
        const cachedFile = fileEnvelopeCache.get(fullPath);
        if (cachedFile && cachedFile.mtimeMs === fileStat.mtimeMs) {
          return cachedFile.envelope;
        }
        const content = await retryNtfsOperation(() =>
          safeReadFile(fullPath, 'utf8', { baseDir: meshDir, skipParentWalk: true })
        );
        const parsed = JSON.parse(content);
        const env = freezeEnvelopeDeep(buildEnvelopeFromParsed(parsed));
        fileEnvelopeCache.set(fullPath, { mtimeMs: fileStat.mtimeMs, envelope: env });
        return env;
      };

      if (unreadOnly) {
        const orderedFiles = resolvedOrder === 'desc' ? [...messageFiles].reverse() : messageFiles;
        const applyDeliveryFilterInScan = !legacyStillExists && hasDeliveryFilter;
        const collectedUnread = [];
        const unfilteredUnread = applyDeliveryFilterInScan ? [] : null;
        let stoppedEarly = false;
        let securityError = null;

        if (effectiveDiscreteLimit === 0) {
          stoppedEarly = orderedFiles.length > 0;
        } else {
          let cursor = 0;
          while (cursor < orderedFiles.length && !stoppedEarly && !securityError) {
            const batchSize = Math.min(requestedConcurrency, orderedFiles.length - cursor);
            const batchFiles = orderedFiles.slice(cursor, cursor + batchSize);
            cursor += batchSize;

            const batchResults = await Promise.all(
              batchFiles.map(async (file) => {
                try {
                  return await loadSingleEnvelopeFile(file);
                } catch (err) {
                  if (err instanceof SecurityError) {
                    if (!securityError) securityError = err;
                    return null;
                  }
                  return null;
                }
              })
            );

            if (securityError) {
              throw securityError;
            }

            for (let i = 0; i < batchResults.length; i++) {
              const env = batchResults[i];
              if (!env || isEnvelopeRead(env)) continue;
              if (unfilteredUnread !== null) {
                unfilteredUnread.push(env);
              }
              if (applyDeliveryFilterInScan && !filterFn(env)) continue;
              collectedUnread.push(env);
              if (effectiveDiscreteLimit !== null && collectedUnread.length >= effectiveDiscreteLimit) {
                const hasMoreInBatch = i + 1 < batchResults.length;
                const hasMoreBatches = cursor < orderedFiles.length;
                if (hasMoreInBatch || hasMoreBatches) {
                  stoppedEarly = true;
                }
                break;
              }
            }
          }
        }

        if (!applyDeliveryFilterInScan || !stoppedEarly) {
          const existingEntry = (dirCached && dirCached.mtimeMs === dirStat.mtimeMs) ? dirCached : null;
          const cacheSource = unfilteredUnread !== null ? unfilteredUnread : collectedUnread;
          let unreadCacheEntry;
          if (!stoppedEarly) {
            const unreadAsc = resolvedOrder === 'desc' ? [...cacheSource].reverse() : cacheSource;
            const unreadDesc = resolvedOrder === 'desc' ? cacheSource : [...cacheSource].reverse();
            unreadCacheEntry = {
              allLoaded: true,
              allAsc: unreadAsc,
              allDesc: unreadDesc
            };
          } else {
            unreadCacheEntry = {
              allLoaded: false,
              limit: effectiveDiscreteLimit,
              order: resolvedOrder,
              envelopes: cacheSource
            };
          }

          inboxDirCache.set(inboxDir, {
            ...(existingEntry || { mtimeMs: dirStat.mtimeMs, allLoaded: false, limit: null }),
            mtimeMs: dirStat.mtimeMs,
            unread: unreadCacheEntry
          });
        }

        envelopes.push(...collectedUnread.map(cloneEnvelope));
      } else {
        const allLoaded = effectiveDiscreteLoadLimit === null || messageFiles.length <= effectiveDiscreteLoadLimit;
        let targetFiles = messageFiles;

        if (!allLoaded) {
          targetFiles = resolvedOrder === 'desc'
            ? messageFiles.slice(-effectiveDiscreteLoadLimit)
            : messageFiles.slice(0, effectiveDiscreteLoadLimit);
        }

        const workerCount = Math.min(requestedConcurrency, targetFiles.length);
        const results = new Array(targetFiles.length);
        let nextIndex = 0;
        let securityError = null;

        const readWorker = async () => {
          while (nextIndex < targetFiles.length && !securityError) {
            const idx = nextIndex++;
            const file = targetFiles[idx];
            try {
              results[idx] = await loadSingleEnvelopeFile(file);
            } catch (err) {
              if (err instanceof SecurityError) {
                securityError = err;
                return;
              }
              results[idx] = null;
            }
          }
        };

        if (workerCount > 0) {
          const workers = [];
          for (let i = 0; i < workerCount; i++) {
            workers.push(readWorker());
          }
          await Promise.all(workers);
        }

        if (securityError) {
          throw securityError;
        }

        const loadedEnvelopes = results.filter((env) => env !== null && env !== undefined);
        const preservedUnread = (dirCached && dirCached.mtimeMs === dirStat.mtimeMs && dirCached.unread)
          ? dirCached.unread
          : undefined;

        if (allLoaded) {
          const allAsc = loadedEnvelopes;
          const allDesc = [...loadedEnvelopes].reverse();
          inboxDirCache.set(inboxDir, {
            mtimeMs: dirStat.mtimeMs,
            allLoaded: true,
            allAsc,
            allDesc
          });
          const list = resolvedOrder === 'desc' ? allDesc : allAsc;
          const candidateList = (!legacyStillExists && filterFn) ? list.filter(filterFn) : list;
          const sliced = effectiveDiscreteLimit !== null ? candidateList.slice(0, effectiveDiscreteLimit) : candidateList;
          envelopes.push(...sliced.map(cloneEnvelope));
        } else {
          if (resolvedOrder === 'desc') {
            loadedEnvelopes.reverse();
          }
          const cacheEntry = {
            mtimeMs: dirStat.mtimeMs,
            allLoaded: false,
            limit: effectiveDiscreteLimit,
            order: resolvedOrder,
            envelopes: loadedEnvelopes
          };
          if (preservedUnread) cacheEntry.unread = preservedUnread;
          inboxDirCache.set(inboxDir, cacheEntry);
          envelopes.push(...loadedEnvelopes.map(cloneEnvelope));
        }
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  // Fallback non-destructive read-merge if legacy file still exists (e.g., lock contention or read-only FS)
  if (legacyStillExists) {
    const legacyItems = await readLegacyMailboxArrayAsync(legacyFile, meshDir);
    if (legacyItems && legacyItems.length > 0) {
      return mergeDiscreteAndLegacyMessages(envelopes, legacyItems, cleanRecipient, resolvedOrder, limit, filterFn, unreadOnly);
    }
    const filtered = filterFn ? envelopes.filter(filterFn) : envelopes;
    return limit !== null ? filtered.slice(0, limit) : filtered;
  }

  return envelopes;
}

/**
 * Targeted asynchronous single-message lookup for an agent's inbox.
 * Checks warm inboxDirCache when available; otherwise matches <ts>_<idPart>.json
 * filenames without reading unrelated inbox files.
 * @param {string} recipient
 * @param {string} messageId
 * @param {object} [options={}]
 * @returns {Promise<MessageEnvelope|object|null>}
 */
async function readInboxMessageAsync(recipient, messageId, options = {}) {
  const validatedLegacy = validateLegacyAgentName(recipient);
  if (messageId === undefined || messageId === null) return null;
  const targetId = String(messageId).trim();
  if (!targetId) return null;

  const meshDir = (options && options.meshDir) || getMeshDir();
  if (SAFE_IDENTIFIER_REGEX.test(validatedLegacy)) {
    const inboxDir = path.join(meshDir, 'inbox', validatedLegacy);
    try {
      await assertNoSymlinkPath(inboxDir, meshDir);
      const dirStat = await fs.promises.lstat(inboxDir);
      const dirCached = inboxDirCache.get(inboxDir);
      let cacheResolved = false;

      if (dirCached && dirCached.mtimeMs === dirStat.mtimeMs) {
        if (dirCached.allLoaded) {
          const hit = dirCached.allAsc.find((m) => m && String(m.id) === targetId);
          if (hit) return cloneEnvelope(hit);
          cacheResolved = true;
        } else if (Array.isArray(dirCached.envelopes)) {
          const hit = dirCached.envelopes.find((m) => m && String(m.id) === targetId);
          if (hit) return cloneEnvelope(hit);
        }
      }

      if (!cacheResolved) {
        const files = await retryNtfsOperation(() => fs.promises.readdir(inboxDir));
        const matchingFiles = [];
        for (const f of files) {
          if (!ENVELOPE_FILENAME_REGEX.test(f)) continue;
          const sepIdx = f.indexOf('_');
          if (f.slice(sepIdx + 1, -5) === targetId) {
            matchingFiles.push(f);
          }
        }

        for (const file of matchingFiles) {
          const fullPath = resolveSafePath(inboxDir, file);
          try {
            await assertNoSymlinkPath(fullPath, meshDir);
            const fileStat = await fs.promises.lstat(fullPath);
            const cachedFile = fileEnvelopeCache.get(fullPath);
            if (cachedFile && cachedFile.mtimeMs === fileStat.mtimeMs) {
              if (cachedFile.envelope && String(cachedFile.envelope.id) === targetId) {
                return cloneEnvelope(cachedFile.envelope);
              }
            } else {
              const content = await retryNtfsOperation(() => safeReadFile(fullPath, 'utf8', { baseDir: meshDir }));
              const parsed = JSON.parse(content);
              const env = freezeEnvelopeDeep(buildEnvelopeFromParsed(parsed));
              fileEnvelopeCache.set(fullPath, { mtimeMs: fileStat.mtimeMs, envelope: env });
              if (env && String(env.id) === targetId) {
                return cloneEnvelope(env);
              }
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            continue;
          }
        }
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  const legacyFile = getInboxFile(validatedLegacy, meshDir);
  await assertNoSymlinkPath(legacyFile, meshDir);
  let legacyExists = false;
  try {
    await fs.promises.lstat(legacyFile);
    legacyExists = true;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (!err || err.code !== 'ENOENT') {
      legacyExists = true;
    }
  }
  if (legacyExists) {
    try {
      const content = await retryNtfsOperation(() => safeReadFile(legacyFile, 'utf8', { baseDir: meshDir }));
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        return parsed.find((m) => m && String(m.id) === targetId) || null;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  return null;
}

const postAckHooks = new Set();

/**
 * Registers a decoupled post-ack listener invoked after ackMessage succeeds.
 * Returns an unsubscribe function.
 * @param {Function} hookFn
 * @returns {Function}
 */
function registerPostAckHook(hookFn) {
  if (typeof hookFn !== 'function') {
    throw new TypeError('Post-ack hook must be a function');
  }
  postAckHooks.add(hookFn);
  return () => {
    postAckHooks.delete(hookFn);
  };
}

/**
 * Unregisters a previously registered post-ack listener.
 * @param {Function} hookFn
 * @returns {boolean}
 */
function unregisterPostAckHook(hookFn) {
  return postAckHooks.delete(hookFn);
}

/**
 * Acknowledges a discrete message by moving it to archive or unlinking,
 * recording a bounded acknowledgement tombstone, cleaning mirrored Antigravity copies,
 * and notifying registered post-ack hooks.
 * @param {string} agentName 
 * @param {string} messageId 
 * @param {object} options { unlink: boolean }
 * @returns {Promise<boolean>}
 */
async function ackMessage(agentName, messageId, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  if (typeof messageId !== 'string' || !messageId.trim()) return false;
  const targetId = messageId.trim();
  const meshDir = (options && options.meshDir) || getMeshDir();
  const inboxDir = getInboxDir(cleanRecipient, meshDir);
  const isAntigravity = cleanRecipient.toLowerCase() === 'antigravity';
  const lockOpts = { meshDir };
  if (options && typeof options.timeoutMs === 'number') lockOpts.timeoutMs = options.timeoutMs;
  if (options && typeof options.ttlMs === 'number') lockOpts.ttlMs = options.ttlMs;

  const findTargetFile = async () => {
    if (!fs.existsSync(inboxDir)) return null;
    let files;
    try {
      files = await retryNtfsOperation(() => fs.promises.readdir(inboxDir));
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
    return files.find((f) => {
      if (f.startsWith('.tmp') || f.endsWith('.tmp') || !f.endsWith('.json')) return false;
      if (!/^\d+_/.test(f)) return false;
      const sepIdx = f.indexOf('_');
      return f.slice(sepIdx + 1, -5) === targetId;
    }) || null;
  };

  const executeAck = async () => {
    const initialTargetFile = await findTargetFile();
    if (!initialTargetFile) return false;

    const lockResult = await withLock(cleanRecipient, async () => {
      const targetFile = await findTargetFile();
      if (!targetFile) return { acked: false, targetFile: null };

      const srcPath = path.join(inboxDir, targetFile);
      const nowIso = new Date().toISOString();
      let parsedEnvelope = null;

      try {
        const raw = await retryNtfsOperation(() => safeReadFile(srcPath, 'utf8', { baseDir: meshDir }));
        const candidate = JSON.parse(raw);
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsedEnvelope = candidate;
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if (err && err.code === 'ENOENT') {
          invalidateInboxCache(inboxDir, srcPath);
          return { acked: false, targetFile: null };
        }
      }

      const existingStatus = parsedEnvelope && typeof parsedEnvelope.status === 'string'
        ? parsedEnvelope.status.toUpperCase()
        : '';
      const preserveTerminal = existingStatus === 'COMPLETED' || existingStatus === 'FAILED';
      const effectiveStatus = preserveTerminal ? existingStatus : 'ACKNOWLEDGED';
      const effectiveStatusUpdatedAt = (preserveTerminal && parsedEnvelope && parsedEnvelope.statusUpdatedAt)
        ? parsedEnvelope.statusUpdatedAt
        : nowIso;
      const effectiveResult = parsedEnvelope && parsedEnvelope.result !== undefined
        ? parsedEnvelope.result
        : null;

      if (options.unlink === true) {
        let removed = false;
        await retryNtfsOperation(async () => {
          try {
            await fs.promises.unlink(srcPath);
            removed = true;
          } catch (err) {
            if (err && err.code === 'ENOENT') return;
            throw err;
          }
        });
        invalidateInboxCache(inboxDir, srcPath);
        return {
          acked: removed,
          targetFile,
          status: effectiveStatus,
          result: effectiveResult,
          statusUpdatedAt: effectiveStatusUpdatedAt
        };
      }

      // Move to archive/<date>/<agentName>/<targetFile>
      const today = nowIso.slice(0, 10);
      const archiveDir = path.join(meshDir, 'archive', today, cleanRecipient);
      await safeMkdir(archiveDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
      const destPath = resolveSafePath(archiveDir, targetFile);

      if (parsedEnvelope) {
        const stampedEnvelope = {
          ...parsedEnvelope,
          read: true,
          status: effectiveStatus,
          statusUpdatedAt: effectiveStatusUpdatedAt
        };
        if (stampedEnvelope.metadata && typeof stampedEnvelope.metadata === 'object') {
          stampedEnvelope.metadata = { ...stampedEnvelope.metadata, read: true };
        }
        await atomicWriteFile(destPath, JSON.stringify(stampedEnvelope, null, 2), {
          baseDir: meshDir,
          mode: FILE_MODE
        });
        await retryNtfsOperation(async () => {
          try {
            await fs.promises.unlink(srcPath);
          } catch (err) {
            if (err && err.code === 'ENOENT') return;
            throw err;
          }
        });
      } else {
        try {
          await retryNtfsOperation(() => safeRename(srcPath, destPath, { baseDir: meshDir }));
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            invalidateInboxCache(inboxDir, srcPath);
            return { acked: false, targetFile: null };
          }
          throw err;
        }
      }

      invalidateInboxCache(inboxDir, srcPath);
      return {
        acked: true,
        targetFile,
        status: effectiveStatus,
        result: effectiveResult,
        statusUpdatedAt: effectiveStatusUpdatedAt
      };
    }, lockOpts);

    if (!lockResult.acked) return false;

    // Record acknowledgment tombstone AFTER mailbox removal/archive succeeds
    // and outside withLock(cleanRecipient) so tombstones_<agent> is never nested inside <agent>.
    await recordAckTombstone(cleanRecipient, targetId, { meshDir, ttlMs: options.tombstoneTtlMs });

    if (isAntigravity) {
      await removeMirroredAntigravityCopy(cleanRecipient, lockResult.targetFile, targetId, inboxDir);
    }

    if (postAckHooks.size > 0) {
      const ackEvent = {
        agent: cleanRecipient,
        messageId: targetId,
        status: lockResult.status || 'ACKNOWLEDGED',
        result: lockResult.result !== undefined ? lockResult.result : null,
        statusUpdatedAt: lockResult.statusUpdatedAt || new Date().toISOString(),
        unlinked: options.unlink === true,
        meshDir
      };
      for (const hook of Array.from(postAckHooks)) {
        try {
          await hook(ackEvent);
        } catch {
          // Isolate post-ack hook failures so ackMessage never fails or rolls back
        }
      }
    }

    return true;
  };

  if (isAntigravity) {
    return await withLock('antigravity_dual_sync', executeAck, lockOpts);
  }
  return await executeAck();
}

// ============================================================================
// Deadlock-Free Compare-And-Swap (CAS) Directory Advisory Locking
// ============================================================================

const RECLAIM_GUARD_TTL_MS = 2000;

function normalizeLockArgs(ttlMsOrOpts, options) {
  let ttlMs = 3000;
  let opts = options || {};
  if (ttlMsOrOpts && typeof ttlMsOrOpts === 'object') {
    opts = ttlMsOrOpts;
    ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : 3000;
  } else if (Number.isFinite(ttlMsOrOpts)) {
    ttlMs = ttlMsOrOpts;
  }
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 10000;
  const meshDir = opts.meshDir || getMeshDir();
  const fsync = typeof opts.fsync === 'boolean' ? opts.fsync : getFsyncMode() === 'strict';
  return { ttlMs, timeoutMs, meshDir, fsync };
}

function parseLockMetadata(metaRaw) {
  if (typeof metaRaw !== 'string' || metaRaw.trim() === '') {
    return null;
  }
  try {
    const meta = JSON.parse(metaRaw);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      return null;
    }
    if (!Number.isFinite(meta.createdAt)) {
      return null;
    }
    return meta;
  } catch {
    return null;
  }
}

function evaluateLockStale(metaRaw, dirStat, ttlMs) {
  if (metaRaw !== null) {
    const meta = parseLockMetadata(metaRaw);
    if (meta !== null) {
      const age = Date.now() - meta.createdAt;
      const effectiveTtl = meta.ttlMs || ttlMs;
      if (age > effectiveTtl) {
        return true;
      }
      if (meta.ownerPid && meta.ownerPid !== process.pid) {
        try {
          process.kill(meta.ownerPid, 0);
        } catch (killErr) {
          if (killErr.code === 'ESRCH') {
            return true;
          }
        }
      }
      return false;
    }
    // Corrupt, empty, or malformed metadata.json falls through to bounded directory-age grace window
  }

  if (!dirStat) return false;
  // Empty, missing, or corrupt lock metadata: fixed short grace window
  const graceMs = Math.min(1000, Math.max(250, ttlMs));
  const dirAge = Date.now() - (dirStat.mtimeMs || dirStat.birthtimeMs || 0);
  return dirAge > graceMs;
}

function createLockMetadata(cleanName, ttlMs, token) {
  return JSON.stringify({
    ownerPid: process.pid,
    createdAt: Date.now(),
    ttlMs,
    resourceName: cleanName,
    token
  }, null, 2);
}

async function cleanupLockDirAsync(targetDir) {
  try {
    const entries = await fs.promises.readdir(targetDir);
    for (const entry of entries) {
      try {
        await retryNtfsOperation(() => fs.promises.unlink(path.join(targetDir, entry)));
      } catch {}
    }
  } catch {}
  try {
    await retryNtfsOperation(() => fs.promises.rmdir(targetDir));
  } catch {}
}

function cleanupLockDirSync(targetDir) {
  try {
    const entries = fs.readdirSync(targetDir);
    for (const entry of entries) {
      try {
        retryNtfsOperationSync(() => fs.unlinkSync(path.join(targetDir, entry)));
      } catch {}
    }
  } catch {}
  try {
    retryNtfsOperationSync(() => fs.rmdirSync(targetDir));
  } catch {}
}

async function tryAcquireReclaimGuardAsync(lockDir, meshDir) {
  const guardDir = `${lockDir}.reclaim`;
  try {
    await safeMkdir(guardDir, { recursive: false, mode: DIR_MODE, baseDir: meshDir });
    return guardDir;
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return null;
    // Evict crashed/expired reclaim guard after bounded TTL
    try {
      const st = await fs.promises.lstat(guardDir);
      const age = Date.now() - (st.mtimeMs || st.birthtimeMs || 0);
      if (age > RECLAIM_GUARD_TTL_MS) {
        const expiredGuard = `${guardDir}.expired.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
        await fs.promises.rename(guardDir, expiredGuard);
        await cleanupLockDirAsync(expiredGuard);
        try {
          await safeMkdir(guardDir, { recursive: false, mode: DIR_MODE, baseDir: meshDir });
          return guardDir;
        } catch {
          return null;
        }
      }
    } catch {}
    return null;
  }
}

async function releaseReclaimGuardAsync(guardDir) {
  if (!guardDir) return;
  try {
    await retryNtfsOperation(() => fs.promises.rmdir(guardDir), 3);
  } catch {}
}

function tryAcquireReclaimGuardSync(lockDir, meshDir) {
  const guardDir = `${lockDir}.reclaim`;
  try {
    safeMkdirSync(guardDir, { recursive: false, mode: DIR_MODE, baseDir: meshDir });
    return guardDir;
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return null;
    try {
      const st = fs.lstatSync(guardDir);
      const age = Date.now() - (st.mtimeMs || st.birthtimeMs || 0);
      if (age > RECLAIM_GUARD_TTL_MS) {
        const expiredGuard = `${guardDir}.expired.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
        fs.renameSync(guardDir, expiredGuard);
        cleanupLockDirSync(expiredGuard);
        try {
          safeMkdirSync(guardDir, { recursive: false, mode: DIR_MODE, baseDir: meshDir });
          return guardDir;
        } catch {
          return null;
        }
      }
    } catch {}
    return null;
  }
}

function releaseReclaimGuardSync(guardDir) {
  if (!guardDir) return;
  try {
    retryNtfsOperationSync(() => fs.rmdirSync(guardDir), 3);
  } catch {}
}

async function inspectLockStateAsync(lockDir, metaFile, meshDir) {
  const dirStat = await fs.promises.lstat(lockDir);
  if (dirStat.isSymbolicLink()) {
    throw new SecurityError(`Symlink rejected at lock directory: "${lockDir}"`);
  }
  let metaRaw = null;
  try {
    metaRaw = await safeReadFile(metaFile, 'utf8', { baseDir: meshDir });
  } catch (readErr) {
    if (readErr instanceof SecurityError) throw readErr;
    if (!readErr || readErr.code !== 'ENOENT') throw readErr;
  }
  const parsedMeta = metaRaw !== null ? parseLockMetadata(metaRaw) : null;
  return {
    dirStat,
    metaRaw,
    token: parsedMeta && typeof parsedMeta.token === 'string' ? parsedMeta.token : null,
    corruptOrMissing: parsedMeta === null
  };
}

function inspectLockStateSync(lockDir, metaFile, meshDir) {
  const dirStat = fs.lstatSync(lockDir);
  if (dirStat.isSymbolicLink()) {
    throw new SecurityError(`Symlink rejected at lock directory: "${lockDir}"`);
  }
  let metaRaw = null;
  try {
    metaRaw = safeReadFileSync(metaFile, 'utf8', { baseDir: meshDir });
  } catch (readErr) {
    if (readErr instanceof SecurityError) throw readErr;
    if (!readErr || readErr.code !== 'ENOENT') throw readErr;
  }
  const parsedMeta = metaRaw !== null ? parseLockMetadata(metaRaw) : null;
  return {
    dirStat,
    metaRaw,
    token: parsedMeta && typeof parsedMeta.token === 'string' ? parsedMeta.token : null,
    corruptOrMissing: parsedMeta === null
  };
}

function lockIdentityMatches(observed, current) {
  if (!observed || !current) return false;
  if (observed.dirStat && current.dirStat && observed.dirStat.ino && current.dirStat.ino) {
    if (observed.dirStat.ino !== current.dirStat.ino) return false;
  }
  if (observed.corruptOrMissing) {
    return current.corruptOrMissing;
  }
  return current.token === observed.token;
}

/**
 * Deadlock-Free Compare-And-Swap (CAS) Directory Advisory Locking
 * @param {string} resourceName 
 * @param {number|object} [ttlMs=3000] Default 3000ms (or options object)
 * @param {object} [options={}] { timeoutMs: 10000, meshDir }
 * @returns {Promise<{ lockDir: string, resourceName: string, token: string, ownerPid: number, ttlMs: number, fsync: boolean }>}
 */
async function acquireLock(resourceName, ttlMsOrOpts = 3000, options = {}) {
  const { ttlMs, timeoutMs, meshDir, fsync: shouldFsync } = normalizeLockArgs(ttlMsOrOpts, options);
  const cleanName = validateAgentName(resourceName);
  const locksDir = path.join(meshDir, 'locks');
  await safeMkdir(locksDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });

  const lockDir = resolveSafePath(locksDir, `${cleanName}.lock`);
  const metaFile = path.join(lockDir, 'metadata.json');
  const startTime = Date.now();
  const waitStartMs = performance.now();
  const token = crypto.randomUUID();

  while (Date.now() - startTime < timeoutMs) {
    try {
      await safeMkdir(lockDir, { recursive: false, mode: DIR_MODE, baseDir: meshDir });
      try {
        await safeAtomicWriteFile(metaFile, createLockMetadata(cleanName, ttlMs, token), {
          encoding: 'utf8',
          mode: FILE_MODE,
          baseDir: meshDir,
          fsync: shouldFsync
        });
      } catch (writeErr) {
        await cleanupLockDirAsync(lockDir);
        throw writeErr;
      }

      try { metrics.recordLockWait('async', Math.max(0, performance.now() - waitStartMs)); } catch {}
      return {
        lockDir,
        resourceName: cleanName,
        token,
        ownerPid: process.pid,
        ttlMs,
        fsync: shouldFsync
      };
    } catch (err) {
      if (err instanceof SecurityError) {
        throw err;
      }
      if (err.code !== 'EEXIST') {
        throw err;
      }
      try { metrics.recordLockContention('async'); } catch {}

      let observed = null;
      let isStale = false;
      try {
        observed = await inspectLockStateAsync(lockDir, metaFile, meshDir);
        isStale = evaluateLockStale(observed.metaRaw, observed.dirStat, ttlMs);
      } catch (inspectErr) {
        if (inspectErr instanceof SecurityError) throw inspectErr;
      }

      if (isStale && observed) {
        const guardDir = await tryAcquireReclaimGuardAsync(lockDir, meshDir);
        if (guardDir) {
          try {
            const current = await inspectLockStateAsync(lockDir, metaFile, meshDir);
            if (lockIdentityMatches(observed, current) && evaluateLockStale(current.metaRaw, current.dirStat, ttlMs)) {
              const stalePurgeDir = `${lockDir}.stale.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
              await safeRename(lockDir, stalePurgeDir, { baseDir: meshDir });
              await cleanupLockDirAsync(stalePurgeDir);
              try { metrics.recordLockStaleReclaim('async'); } catch {}
            }
          } catch (reclaimErr) {
            if (reclaimErr instanceof SecurityError) throw reclaimErr;
          } finally {
            await releaseReclaimGuardAsync(guardDir);
          }
          continue;
        }
      }

      const jitter = Math.floor(Math.random() * 25) + 15;
      await new Promise(resolve => setTimeout(resolve, jitter));
    }
  }

  try { metrics.recordLockTimeout('async'); } catch {}
  try { metrics.recordLockWait('async', Math.max(0, performance.now() - waitStartMs)); } catch {}
  throw new LockTimeoutError(`Lock acquisition timed out after ${timeoutMs}ms for resource "${resourceName}"`);
}

async function verifyLockOwnershipAsync(metaFile, lockDir, token, baseDir = null) {
  if (!token || typeof token !== 'string') return false;
  try {
    const raw = await safeReadFile(metaFile, 'utf8', { baseDir });
    const meta = JSON.parse(raw);
    if (!meta || typeof meta !== 'object' || typeof meta.token !== 'string' || !meta.token) {
      return false;
    }
    return meta.token === token;
  } catch {
    return false;
  }
}

/**
 * Ownership-verified lock lease renewal helper.
 * Refreshes metadata.json timestamps only when the caller's token matches the active lock.
 * Returns false if ownership was lost, the lock was reclaimed, or metadata cannot be verified.
 * @param {object} lockHandle
 * @param {number} [ttlMs]
 * @returns {Promise<boolean>}
 */
async function renewLock(lockHandle, ttlMs, options = {}) {
  if (!lockHandle || !lockHandle.lockDir || !lockHandle.token) return false;
  const { lockDir, token } = lockHandle;
  const metaFile = path.join(lockDir, 'metadata.json');
  const baseDir = path.dirname(path.dirname(lockDir));

  let guardDir = null;
  const guardDeadline = Date.now() + 250;
  while (Date.now() < guardDeadline) {
    guardDir = await tryAcquireReclaimGuardAsync(lockDir, baseDir);
    if (guardDir) break;
    if (!fs.existsSync(lockDir)) return false;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (!guardDir) return false;

  try {
    const dirStat = await fs.promises.lstat(lockDir);
    if (dirStat.isSymbolicLink()) {
      throw new SecurityError(`Symlink rejected at lock directory: "${lockDir}"`);
    }
    const raw = await safeReadFile(metaFile, 'utf8', { baseDir });
    const meta = parseLockMetadata(raw);
    if (!meta || typeof meta.token !== 'string' || meta.token !== token) {
      return false;
    }

    const effectiveTtl = (Number.isFinite(ttlMs) && ttlMs > 0)
      ? ttlMs
      : (Number.isFinite(meta.ttlMs) && meta.ttlMs > 0
        ? meta.ttlMs
        : (Number.isFinite(lockHandle.ttlMs) && lockHandle.ttlMs > 0 ? lockHandle.ttlMs : 3000));
    const now = Date.now();
    const updatedMeta = {
      ...meta,
      ownerPid: process.pid,
      createdAt: now,
      renewedAt: now,
      ttlMs: effectiveTtl
    };

    const shouldFsync = (options && typeof options.fsync === 'boolean')
      ? options.fsync
      : (typeof lockHandle.fsync === 'boolean' ? lockHandle.fsync : getFsyncMode() === 'strict');

    await safeAtomicWriteFile(metaFile, JSON.stringify(updatedMeta, null, 2), {
      encoding: 'utf8',
      mode: FILE_MODE,
      baseDir,
      fsync: shouldFsync
    });

    lockHandle.ttlMs = effectiveTtl;
    lockHandle.renewedAt = now;
    return true;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return false;
  } finally {
    await releaseReclaimGuardAsync(guardDir);
  }
}

/**
 * Releases a CAS advisory lock safely by acquiring the per-resource reclaim guard,
 * verifying ownership fail-closed, and atomically renaming the lock directory before cleanup.
 * @param {object} lockHandle 
 */
async function releaseLock(lockHandle) {
  if (!lockHandle || !lockHandle.lockDir || !lockHandle.token) return;
  const { lockDir, token } = lockHandle;
  const metaFile = path.join(lockDir, 'metadata.json');
  const baseDir = path.dirname(path.dirname(lockDir));

  let guardDir = null;
  const guardDeadline = Date.now() + 500;
  while (Date.now() < guardDeadline) {
    guardDir = await tryAcquireReclaimGuardAsync(lockDir, baseDir);
    if (guardDir) break;
    if (!fs.existsSync(lockDir)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (!guardDir) return;

  try {
    const owned = await verifyLockOwnershipAsync(metaFile, lockDir, token, baseDir);
    if (!owned) return;

    const releasingDir = `${lockDir}.releasing.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
    try {
      await retryNtfsOperation(() => safeRename(lockDir, releasingDir, { baseDir }), 3);
      await cleanupLockDirAsync(releasingDir);
      return;
    } catch (renameErr) {
      if (renameErr && renameErr.code === 'ENOENT') return;
      // On Windows NTFS, concurrent contenders reading metadata.json can block dir rename with EPERM/EACCES/EBUSY.
      // Re-verify ownership token strictly before falling back to unlink+rmdir.
      const stillOwned = await verifyLockOwnershipAsync(metaFile, lockDir, token, baseDir);
      if (!stillOwned) return;
      await cleanupLockDirAsync(lockDir);
    }
  } catch {
    // Lock already removed, stolen, or released
  } finally {
    await releaseReclaimGuardAsync(guardDir);
  }
}

/**
 * Synchronous variant of acquireLock
 */
function acquireLockSync(resourceName, ttlMsOrOpts = 3000, options = {}) {
  const { ttlMs, timeoutMs, meshDir, fsync: shouldFsync } = normalizeLockArgs(ttlMsOrOpts, options);
  const cleanName = validateAgentName(resourceName);
  const locksDir = path.join(meshDir, 'locks');
  if (!fs.existsSync(locksDir)) {
    try {
      safeMkdirSync(locksDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  const lockDir = resolveSafePath(locksDir, `${cleanName}.lock`);
  const metaFile = path.join(lockDir, 'metadata.json');
  const startTime = Date.now();
  const waitStartMs = performance.now();
  const token = crypto.randomUUID();

  while (Date.now() - startTime < timeoutMs) {
    try {
      safeMkdirSync(lockDir, { recursive: false, mode: DIR_MODE, baseDir: meshDir });
      try {
        safeAtomicWriteFileSync(metaFile, createLockMetadata(cleanName, ttlMs, token), {
          encoding: 'utf8',
          mode: FILE_MODE,
          baseDir: meshDir,
          fsync: shouldFsync
        });
      } catch (writeErr) {
        cleanupLockDirSync(lockDir);
        throw writeErr;
      }
      try { metrics.recordLockWait('sync', Math.max(0, performance.now() - waitStartMs)); } catch {}
      return {
        lockDir,
        resourceName: cleanName,
        token,
        ownerPid: process.pid,
        ttlMs,
        fsync: shouldFsync
      };
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (err.code !== 'EEXIST') throw err;
      try { metrics.recordLockContention('sync'); } catch {}

      let observed = null;
      let isStale = false;
      try {
        observed = inspectLockStateSync(lockDir, metaFile, meshDir);
        isStale = evaluateLockStale(observed.metaRaw, observed.dirStat, ttlMs);
      } catch (inspectErr) {
        if (inspectErr instanceof SecurityError) throw inspectErr;
      }

      if (isStale && observed) {
        const guardDir = tryAcquireReclaimGuardSync(lockDir, meshDir);
        if (guardDir) {
          try {
            const current = inspectLockStateSync(lockDir, metaFile, meshDir);
            if (lockIdentityMatches(observed, current) && evaluateLockStale(current.metaRaw, current.dirStat, ttlMs)) {
              const stalePurgeDir = `${lockDir}.stale.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
              safeRenameSync(lockDir, stalePurgeDir, { baseDir: meshDir });
              cleanupLockDirSync(stalePurgeDir);
              try { metrics.recordLockStaleReclaim('sync'); } catch {}
            }
          } catch (reclaimErr) {
            if (reclaimErr instanceof SecurityError) throw reclaimErr;
          } finally {
            releaseReclaimGuardSync(guardDir);
          }
          continue;
        }
      }

      const jitter = Math.floor(Math.random() * 25) + 15;
      sleepSyncSafe(jitter);
    }
  }

  try { metrics.recordLockTimeout('sync'); } catch {}
  try { metrics.recordLockWait('sync', Math.max(0, performance.now() - waitStartMs)); } catch {}
  throw new LockTimeoutError(`Sync lock acquisition timed out after ${timeoutMs}ms for resource "${resourceName}"`);
}

function verifyLockOwnershipSync(metaFile, lockDir, token, baseDir = null) {
  if (!token || typeof token !== 'string') return false;
  try {
    const raw = safeReadFileSync(metaFile, 'utf8', { baseDir });
    const meta = JSON.parse(raw);
    if (!meta || typeof meta !== 'object' || typeof meta.token !== 'string' || !meta.token) {
      return false;
    }
    return meta.token === token;
  } catch {
    return false;
  }
}

/**
 * Synchronous variant of releaseLock
 */
function releaseLockSync(lockHandle) {
  if (!lockHandle || !lockHandle.lockDir || !lockHandle.token) return;
  const { lockDir, token } = lockHandle;
  if (!fs.existsSync(lockDir)) return;

  const metaFile = path.join(lockDir, 'metadata.json');
  const baseDir = path.dirname(path.dirname(lockDir));

  let guardDir = null;
  const guardDeadline = Date.now() + 500;
  while (Date.now() < guardDeadline) {
    guardDir = tryAcquireReclaimGuardSync(lockDir, baseDir);
    if (guardDir) break;
    if (!fs.existsSync(lockDir)) return;
    sleepSyncSafe(10);
  }
  if (!guardDir) return;

  try {
    if (!verifyLockOwnershipSync(metaFile, lockDir, token, baseDir)) return;

    const releasingDir = `${lockDir}.releasing.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
    try {
      retryNtfsOperationSync(() => safeRenameSync(lockDir, releasingDir, { baseDir }), 3);
      cleanupLockDirSync(releasingDir);
      return;
    } catch (renameErr) {
      if (renameErr && renameErr.code === 'ENOENT') return;
      if (!verifyLockOwnershipSync(metaFile, lockDir, token, baseDir)) return;
      cleanupLockDirSync(lockDir);
    }
  } catch {
    // Lock already removed, stolen, or released
  } finally {
    releaseReclaimGuardSync(guardDir);
  }
}

/**
 * Executes a function within the scope of a CAS advisory lock.
 * Supports optional cooperative lease renewal heartbeat via options.renew / options.heartbeat / options.renewIntervalMs.
 * @param {string} resourceName 
 * @param {Function} fn 
 * @param {object} [options]
 * @returns {Promise<any>}
 */
async function withLock(resourceName, fn, options = {}) {
  const ttlMs = (options && Number.isFinite(options.ttlMs) && options.ttlMs > 0) ? options.ttlMs : 5000;
  const lockHandle = await acquireLock(resourceName, ttlMs, options);
  lockHandle.leaseLost = false;
  lockHandle.leaseError = null;

  const renewEnabled = Boolean(
    options && (
      options.renew === true ||
      options.heartbeat === true ||
      (Number.isFinite(options.renewIntervalMs) && options.renewIntervalMs > 0)
    )
  );

  let stopped = false;
  let timer = null;
  let renewInFlight = null;

  if (renewEnabled) {
    const renewIntervalMs = (options && Number.isFinite(options.renewIntervalMs) && options.renewIntervalMs > 0)
      ? Math.max(20, Math.floor(options.renewIntervalMs))
      : Math.max(50, Math.floor(ttlMs / 3));
    const renewOpts = (options && typeof options.fsync === 'boolean')
      ? { fsync: options.fsync }
      : undefined;

    const scheduleRenewal = () => {
      if (stopped) return;
      timer = setTimeout(() => {
        timer = null;
        if (stopped) return;
        renewInFlight = (async () => {
          try {
            const ok = await renewLock(lockHandle, ttlMs, renewOpts);
            if (!ok) {
              const leaseErr = new LockLeaseLostError(
                `Lock lease lost for resource "${resourceName}"`
              );
              lockHandle.leaseLost = true;
              lockHandle.leaseError = leaseErr;
              if (typeof options.onLeaseLost === 'function') {
                try { options.onLeaseLost(lockHandle, leaseErr); } catch {}
              }
              return;
            }
            if (!stopped) {
              scheduleRenewal();
            }
          } catch (err) {
            lockHandle.leaseLost = true;
            lockHandle.leaseError = (err instanceof SecurityError || err instanceof LockLeaseLostError)
              ? err
              : new LockLeaseLostError(
                  `Lock lease renewal failed for resource "${resourceName}": ${err && err.message ? err.message : String(err)}`
                );
            if (typeof options.onLeaseLost === 'function') {
              try { options.onLeaseLost(lockHandle, lockHandle.leaseError); } catch {}
            }
          }
        })().finally(() => {
          renewInFlight = null;
        });
      }, renewIntervalMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    };

    scheduleRenewal();
  }

  let fnThrew = false;
  let fnError = null;
  try {
    return await fn(lockHandle);
  } catch (err) {
    fnThrew = true;
    fnError = err;
    throw err;
  } finally {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (renewInFlight) {
      try { await renewInFlight; } catch {}
    }
    await releaseLock(lockHandle);
    if (lockHandle.leaseError instanceof SecurityError && !(fnThrew && fnError instanceof SecurityError)) {
      throw lockHandle.leaseError;
    }
  }
}

/**
 * Executes a function within the scope of a synchronous CAS advisory lock
 * @param {string} resourceName 
 * @param {Function} fn 
 * @param {object} [options]
 * @returns {any}
 */
function withLockSync(resourceName, fn, options = {}) {
  const ttlMs = options.ttlMs || 5000;
  const lockHandle = acquireLockSync(resourceName, ttlMs, options);
  try {
    return fn(lockHandle);
  } finally {
    releaseLockSync(lockHandle);
  }
}

/**
 * Reactive inbox wait for incoming messages using file watching and timeout
 * @param {string} agentName 
 * @param {number} timeoutMs Default 30000ms
 * @returns {Promise<MessageEnvelope[]>}
 */
async function waitForUnread(agentName, timeoutMs = 30000) {
  const cleanRecipient = validateAgentName(agentName);
  const meshDir = getMeshDir();
  const inboxDir = await getInboxDirAsync(cleanRecipient, meshDir);
  const legacyFile = getInboxFile(cleanRecipient, meshDir);

  const statMtimeOrNull = async (targetPath) => {
    try {
      return (await fs.promises.stat(targetPath)).mtimeMs;
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  };

  let lastMtimeMs = 0;
  let lastLegacyMtimeMs;
  try {
    lastMtimeMs = (await fs.promises.stat(inboxDir)).mtimeMs;
  } catch {}
  try {
    lastLegacyMtimeMs = await statMtimeOrNull(legacyFile);
  } catch {}

  // Check immediately
  const initial = await readInboxAsync(cleanRecipient, { meshDir, deliverableOnly: true });
  if (initial.length > 0) return initial;

  return new Promise((resolve) => {
    let watcher = null;
    let timer = null;
    let pollInterval = null;
    let resolved = false;
    let checking = false;
    let pendingCheck = false;

    const cleanup = () => {
      resolved = true;
      if (timer) clearTimeout(timer);
      if (pollInterval) clearInterval(pollInterval);
      if (watcher) {
        try { watcher.close(); } catch {}
        watcher = null;
      }
    };

    const check = async (forceInvalidate = false) => {
      if (resolved) return;
      if (checking) {
        pendingCheck = pendingCheck || forceInvalidate;
        return;
      }
      checking = true;
      try {
        if (forceInvalidate) {
          invalidateInboxCache(inboxDir);
          try {
            lastMtimeMs = (await fs.promises.stat(inboxDir)).mtimeMs;
          } catch {
            lastMtimeMs = 0;
          }
          try {
            lastLegacyMtimeMs = await statMtimeOrNull(legacyFile);
          } catch {
            lastLegacyMtimeMs = undefined;
          }
        } else {
          try {
            const st = await fs.promises.stat(inboxDir);
            const curLegacyMtimeMs = await statMtimeOrNull(legacyFile);
            if (
              lastMtimeMs > 0 &&
              lastLegacyMtimeMs !== undefined &&
              st.mtimeMs === lastMtimeMs &&
              curLegacyMtimeMs === lastLegacyMtimeMs
            ) {
              return;
            }
            lastMtimeMs = st.mtimeMs;
            lastLegacyMtimeMs = curLegacyMtimeMs;
            invalidateInboxCache(inboxDir);
          } catch {
            invalidateInboxCache(inboxDir);
          }
        }

        const unread = await readInboxAsync(cleanRecipient, { meshDir, deliverableOnly: true });
        if (!resolved && unread.length > 0) {
          cleanup();
          resolve(unread);
          return;
        }
      } catch {
        // Ignore transient watch/read errors while waiting
      } finally {
        checking = false;
      }

      if (!resolved && pendingCheck) {
        pendingCheck = false;
        check(true);
      }
    };

    try {
      watcher = fs.watch(inboxDir, () => {
        check(true);
      });
      watcher.on('error', () => {
        if (watcher) {
          try { watcher.close(); } catch {}
          watcher = null;
        }
      });
    } catch {
      watcher = null;
    }

    // Backup polling check every 250ms in case fs.watch events are dropped
    pollInterval = setInterval(() => check(false), 250);

    timer = setTimeout(() => {
      cleanup();
      resolve([]);
    }, timeoutMs);
  });
}

/**
 * Synchronously clears an agent's inbox
 * @param {string} agentName 
 * @returns {number} count of removed messages
 */
function clearInboxSync(agentName, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const inboxDir = getInboxDir(cleanRecipient, meshDir);
  const isAntigravity = cleanRecipient.toLowerCase() === 'antigravity';
  const lockOpts = { meshDir };
  if (options && typeof options.timeoutMs === 'number') lockOpts.timeoutMs = options.timeoutMs;
  if (options && typeof options.ttlMs === 'number') lockOpts.ttlMs = options.ttlMs;

  const executeClearSync = () => {
    const clearedIds = new Set();
    const count = withLockSync(cleanRecipient, () => {
      let removedCount = 0;

      if (fs.existsSync(inboxDir)) {
        try {
          const files = retryNtfsOperationSync(() => fs.readdirSync(inboxDir));
          for (const f of files) {
            if (f.endsWith('.json') || f.endsWith('.tmp')) {
              const fullPath = path.join(inboxDir, f);
              const fileIds = [];
              if (isAntigravity && f.endsWith('.json') && !f.startsWith('.tmp')) {
                const fileId = extractEnvelopeIdFromFilename(f);
                if (fileId) fileIds.push(fileId);
                try {
                  assertNoSymlinkPathSync(fullPath, meshDir);
                  const raw = retryNtfsOperationSync(() => safeReadFileSync(fullPath, 'utf8', { baseDir: meshDir }));
                  const parsed = JSON.parse(raw);
                  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined && parsed.id !== null) {
                    const idStr = String(parsed.id).trim();
                    if (idStr) fileIds.push(idStr);
                  }
                } catch (err) {
                  if (err instanceof SecurityError) throw err;
                }
              }
              try {
                retryNtfsOperationSync(() => safeUnlinkSync(fullPath, { baseDir: meshDir }));
                fileEnvelopeCache.delete(fullPath);
                for (const id of fileIds) clearedIds.add(id);
                removedCount++;
              } catch (err) {
                if (err instanceof SecurityError) throw err;
              }
            }
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
        }
      }

      // Also clear legacy file if present under deterministic two-lock ordering (<cleanRecipient> -> legacy_inbox_<normalized>)
      const legacyFile = getInboxFile(cleanRecipient, meshDir);
      withLockSync(getLegacyInboxLockKey(cleanRecipient), () => {
        assertNoSymlinkPathSync(legacyFile, meshDir);
        if (fs.existsSync(legacyFile)) {
          const legacyIds = [];
          if (isAntigravity) {
            try {
              const raw = retryNtfsOperationSync(() => safeReadFileSync(legacyFile, 'utf8', { baseDir: meshDir }));
              const list = JSON.parse(raw);
              if (Array.isArray(list)) {
                for (const item of list) {
                  if (item && typeof item === 'object' && item.id !== undefined && item.id !== null) {
                    const idStr = String(item.id).trim();
                    if (idStr) legacyIds.push(idStr);
                  }
                }
              }
            } catch (err) {
              if (err instanceof SecurityError) throw err;
            }
          }
          try {
            let removedLegacy = false;
            retryNtfsOperationSync(() => {
              try {
                fs.unlinkSync(legacyFile);
                removedLegacy = true;
              } catch (unlinkErr) {
                if (unlinkErr && unlinkErr.code === 'ENOENT') return;
                throw unlinkErr;
              }
            });
            if (removedLegacy) {
              for (const id of legacyIds) clearedIds.add(id);
              removedCount++;
            }
          } catch {}
        }
      }, lockOpts);

      inboxDirCache.delete(inboxDir);

      return removedCount;
    }, lockOpts);

    if (isAntigravity) {
      const mirrorClearedIds = clearMirroredAntigravityInboxSync(inboxDir, options);
      for (const id of mirrorClearedIds) {
        clearedIds.add(id);
      }
      if (clearedIds.size > 0) {
        recordAckTombstonesSync(cleanRecipient, clearedIds, {
          meshDir,
          ttlMs: options && options.tombstoneTtlMs
        });
      }
    }

    invalidateInboxCache(inboxDir);

    return count;
  };

  if (isAntigravity) {
    return withLockSync('antigravity_dual_sync', executeClearSync, lockOpts);
  }
  return executeClearSync();
}

/**
 * Clears an agent's inbox asynchronously using bounded batches and mailbox CAS locking.
 * @param {string} agentName 
 * @param {object} [options]
 * @returns {Promise<number>} count of removed messages
 */
async function clearInbox(agentName, options = {}) {
  const cleanRecipient = validateAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const inboxDir = getInboxDir(cleanRecipient, meshDir);
  const tempTtlMs = (options && Number.isFinite(options.tempTtlMs)) ? options.tempTtlMs : 60000;
  const isAntigravity = cleanRecipient.toLowerCase() === 'antigravity';
  const lockOpts = { meshDir };
  if (options && typeof options.timeoutMs === 'number') lockOpts.timeoutMs = options.timeoutMs;
  if (options && typeof options.ttlMs === 'number') lockOpts.ttlMs = options.ttlMs;

  const executeClear = async (dualSyncLockHandle = null) => {
    const clearedIds = new Set();
    const count = await withLock(cleanRecipient, async (mailboxLockHandle) => {
      let removedCount = 0;
      const now = Date.now();

      let files = [];
      try {
        files = await retryNtfsOperation(() => fs.promises.readdir(inboxDir));
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          files = [];
        }
      }

      const candidates = files.filter((f) => f.endsWith('.json') || f.endsWith('.tmp'));
      const BATCH_SIZE = 32;

      for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        if (mailboxLockHandle.leaseLost || (dualSyncLockHandle && dualSyncLockHandle.leaseLost)) {
          break;
        }
        const batch = candidates.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map(async (f) => {
            const fullPath = path.join(inboxDir, f);
            const fileIds = [];
            if (f.endsWith('.tmp')) {
              if (isActiveTempFile(fullPath)) return;
              try {
                const fileStat = await fs.promises.stat(fullPath);
                const ageMs = now - fileStat.mtimeMs;
                if (isSafeFsTempOwnedByLivePid(f, ageMs, tempTtlMs)) return;
              } catch (err) {
                if (err && err.code === 'ENOENT') return;
                return;
              }
              if (isActiveTempFile(fullPath)) return;
            } else if (isAntigravity && f.endsWith('.json') && !f.startsWith('.tmp')) {
              const fileId = extractEnvelopeIdFromFilename(f);
              if (fileId) fileIds.push(fileId);
              try {
                await assertNoSymlinkPath(fullPath, meshDir);
                const raw = await retryNtfsOperation(() => safeReadFile(fullPath, 'utf8', { baseDir: meshDir }));
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined && parsed.id !== null) {
                  const idStr = String(parsed.id).trim();
                  if (idStr) fileIds.push(idStr);
                }
              } catch (err) {
                if (err instanceof SecurityError) throw err;
              }
            }

            try {
              let removed = false;
              await retryNtfsOperation(async () => {
                try {
                  await safeUnlink(fullPath, { baseDir: meshDir });
                  removed = true;
                } catch (unlinkErr) {
                  if (unlinkErr && unlinkErr.code === 'ENOENT') return;
                  throw unlinkErr;
                }
              });
              fileEnvelopeCache.delete(fullPath);
              if (removed) {
                for (const id of fileIds) clearedIds.add(id);
                removedCount++;
              }
            } catch (err) {
              if (err instanceof SecurityError) throw err;
            }
          })
        );
      }

      // Also clear legacy file if present under deterministic two-lock ordering (<cleanRecipient> -> legacy_inbox_<normalized>)
      if (!mailboxLockHandle.leaseLost && !(dualSyncLockHandle && dualSyncLockHandle.leaseLost)) {
        const legacyFile = getInboxFile(cleanRecipient, meshDir);
        await withLock(getLegacyInboxLockKey(cleanRecipient), async (legacyLockHandle) => {
          if (legacyLockHandle.leaseLost || mailboxLockHandle.leaseLost || (dualSyncLockHandle && dualSyncLockHandle.leaseLost)) {
            return;
          }
          await assertNoSymlinkPath(legacyFile, meshDir);
          const legacyIds = [];
          if (isAntigravity) {
            try {
              const raw = await retryNtfsOperation(() => safeReadFile(legacyFile, 'utf8', { baseDir: meshDir }));
              const list = JSON.parse(raw);
              if (Array.isArray(list)) {
                for (const item of list) {
                  if (item && typeof item === 'object' && item.id !== undefined && item.id !== null) {
                    const idStr = String(item.id).trim();
                    if (idStr) legacyIds.push(idStr);
                  }
                }
              }
            } catch (err) {
              if (err instanceof SecurityError) throw err;
            }
          }
          if (legacyLockHandle.leaseLost || mailboxLockHandle.leaseLost || (dualSyncLockHandle && dualSyncLockHandle.leaseLost)) {
            return;
          }
          try {
            let removedLegacy = false;
            await retryNtfsOperation(async () => {
              try {
                await safeUnlink(legacyFile, { baseDir: meshDir });
                removedLegacy = true;
              } catch (err) {
                if (err && err.code === 'ENOENT') return;
                throw err;
              }
            });
            if (removedLegacy) {
              for (const id of legacyIds) clearedIds.add(id);
              removedCount++;
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
        }, { ...lockOpts, renew: true });
      }

      inboxDirCache.delete(inboxDir);

      return removedCount;
    }, { ...lockOpts, renew: true });

    if (isAntigravity && !(dualSyncLockHandle && dualSyncLockHandle.leaseLost)) {
      const mirrorClearedIds = await clearMirroredAntigravityInbox(inboxDir, options);
      for (const id of mirrorClearedIds) {
        clearedIds.add(id);
      }
      if (clearedIds.size > 0 && !(dualSyncLockHandle && dualSyncLockHandle.leaseLost)) {
        await recordAckTombstones(cleanRecipient, clearedIds, {
          meshDir,
          ttlMs: options && options.tombstoneTtlMs
        });
      }
    }

    invalidateInboxCache(inboxDir);

    return count;
  };

  if (isAntigravity) {
    return await withLock('antigravity_dual_sync', executeClear, { ...lockOpts, renew: true });
  }
  return await executeClear();
}

/**
 * Lists all active mailboxes and message counts.
 * Supports lightweight listing modes:
 * - 'names': directory names under inbox/ and legacy root .json filenames (zero envelope reads)
 * - 'totals': counts ENVELOPE_FILENAME_REGEX files per mailbox without JSON parsing
 * - 'full' (default): returns { name, total, unread } backed by bounded mailboxSummaryCache
 *
 * @param {object} [options]
 * @param {'names'|'totals'|'full'} [options.mode='full']
 * @param {boolean} [options.excludeEphemeral=false]
 * @param {string} [options.meshDir]
 * @param {number} [options.migrationLockTimeoutMs]
 * @returns {Promise<Array<{ name: string, total?: number, unread?: number }>>}
 */
const EPHEMERAL_MAILBOX_REGEX = /^(?:(?:test|worker|stress|wake|ephem|fuzz|dry[-_]agent|tmp|agent|alpha|architect|beta|coordinator|reviewer|challenger|auditor|discrete|tui[-_]churn|target_agent|locktest|a2a[-_]http|cron|benchmark|subagent|batch|brand|ended|epipe|burst|chrono|adv|sse|resilience|interrupt|mtime|locked|fallback|merge|offline|online|simulated|tester|explorer|executor|subworker|unit|recursion|crash|mimo|external_daemon|orchestrator|peer|task[-_]unit)[_-])|^(?:test|worker|fuzz|ephem|tester|\d+)$|[_-]\d{8,}$|[_-][0-9a-f]{5,}$/i;

function isEphemeralMailboxName(name) {
  return EPHEMERAL_MAILBOX_REGEX.test(String(name || ''));
}

async function listActiveMailboxes(options = {}) {
  const excludeEphemeral = Boolean(options && options.excludeEphemeral);
  const rawMode = options && options.mode;
  const mode = (rawMode === 'names' || rawMode === 'totals' || rawMode === 'full') ? rawMode : 'full';
  const meshDir = (options && options.meshDir) || getMeshDir();
  const inboxBase = path.join(meshDir, 'inbox');
  const mailboxes = [];
  const seen = new Set();

  // Mode 'names': read only directory names under inbox/ and legacy root .json filenames (zero envelope reads)
  if (mode === 'names') {
    if (fs.existsSync(inboxBase)) {
      await assertNoSymlinkPath(inboxBase, meshDir);
      try {
        const entries = await fs.promises.readdir(inboxBase, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isSymbolicLink()) {
            throw new SecurityError(`Symlink rejected in mesh path: "${path.join(inboxBase, entry.name)}"`);
          }
          if (!entry.isDirectory()) continue;
          if (excludeEphemeral && isEphemeralMailboxName(entry.name)) continue;
          mailboxes.push({ name: entry.name });
          seen.add(entry.name);
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }

    if (fs.existsSync(meshDir)) {
      try {
        const rootEntries = await fs.promises.readdir(meshDir, { withFileTypes: true });
        for (const entry of rootEntries) {
          const rf = entry.name;
          if (!rf.endsWith('.json') || rf === 'dlq.json' || rf === 'daemon.pid') continue;
          if (entry.isSymbolicLink()) {
            throw new SecurityError(`Symlink rejected in mesh path: "${path.join(meshDir, rf)}"`);
          }
          const name = rf.slice(0, -5);
          if (excludeEphemeral && isEphemeralMailboxName(name)) continue;
          if (!seen.has(name)) {
            mailboxes.push({ name });
            seen.add(name);
          }
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }

    return mailboxes;
  }

  // Modes 'totals' and 'full': migrate any legacy root .json mailboxes on access (with fallback merge if migration fails)
  const remainingLegacyFiles = new Map();
  if (fs.existsSync(meshDir)) {
    try {
      const rootEntries = await fs.promises.readdir(meshDir, { withFileTypes: true });
      const migTimeout = (options && typeof options.migrationLockTimeoutMs === 'number')
        ? options.migrationLockTimeoutMs
        : 1500;
      for (const entry of rootEntries) {
        const rf = entry.name;
        if (!rf.endsWith('.json') || rf === 'dlq.json' || rf === 'daemon.pid') continue;
        const legacyPath = path.join(meshDir, rf);
        if (entry.isSymbolicLink()) {
          throw new SecurityError(`Symlink rejected in mesh path: "${legacyPath}"`);
        }
        const name = rf.slice(0, -5);
        if (excludeEphemeral && isEphemeralMailboxName(name)) continue;

        if (SAFE_IDENTIFIER_REGEX.test(name) && !DOS_DEVICE_REGEX.test(name)) {
          try {
            await migrateLegacyMailboxAsync(name, { meshDir, timeoutMs: migTimeout });
          } catch (migErr) {
            if (migErr instanceof SecurityError) throw migErr;
          }
        }

        // Check if legacy file still exists (fallback read-merge needed)
        try {
          await fs.promises.access(legacyPath);
          remainingLegacyFiles.set(name, legacyPath);
        } catch {}
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  // Scan discrete inbox/<agent>/ directories
  if (fs.existsSync(inboxBase)) {
    await assertNoSymlinkPath(inboxBase, meshDir);
    try {
      const entries = await fs.promises.readdir(inboxBase, { withFileTypes: true });
      const dirEntries = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          throw new SecurityError(`Symlink rejected in mesh path: "${path.join(inboxBase, entry.name)}"`);
        }
        if (!entry.isDirectory()) continue;
        if (excludeEphemeral && isEphemeralMailboxName(entry.name)) continue;
        dirEntries.push(entry);
      }

      const BATCH_SIZE = mode === 'full' ? 8 : 48;
      const LIST_ENVELOPE_CONCURRENCY = 16;

      for (let i = 0; i < dirEntries.length; i += BATCH_SIZE) {
        const batch = dirEntries.slice(i, i + BATCH_SIZE);
        const batchResults = await Promise.all(
          batch.map(async (entry) => {
            try {
              const inboxDir = path.join(inboxBase, entry.name);
              const resolvedInboxDir = path.resolve(inboxDir);
              await assertNoSymlinkPath(inboxDir, meshDir);
              const hasFallbackLegacy = remainingLegacyFiles.has(entry.name);

              if (mode === 'totals') {
                const fileEntries = await retryNtfsOperation(() => fs.promises.readdir(inboxDir, { withFileTypes: true }));
                let msgCount = 0;
                const discreteIds = hasFallbackLegacy ? new Set() : null;
                for (const fe of fileEntries) {
                  if (!ENVELOPE_FILENAME_REGEX.test(fe.name)) continue;
                  if (fe.isSymbolicLink()) {
                    throw new SecurityError(`Symlink rejected in mesh path: "${path.join(inboxDir, fe.name)}"`);
                  }
                  msgCount++;
                  if (discreteIds) {
                    const sepIdx = fe.name.indexOf('_');
                    if (sepIdx > 0) discreteIds.add(fe.name.slice(sepIdx + 1, -5));
                  }
                }
                if (hasFallbackLegacy) {
                  const legacyItems = await readLegacyMailboxArrayAsync(remainingLegacyFiles.get(entry.name), meshDir);
                  if (legacyItems) {
                    for (let idx = 0; idx < legacyItems.length; idx++) {
                      const item = legacyItems[idx];
                      if (!item || typeof item !== 'object') continue;
                      const env = buildMigratedEnvelope(entry.name, item, idx);
                      if (!discreteIds.has(env.id)) {
                        discreteIds.add(env.id);
                        msgCount++;
                      }
                    }
                  }
                  remainingLegacyFiles.delete(entry.name);
                }
                return { name: entry.name, total: msgCount };
              }

              // mode === 'full'
              const dirStat = await fs.promises.lstat(inboxDir);
              if (dirStat.isSymbolicLink()) {
                throw new SecurityError(`Symlink rejected in mesh path: "${inboxDir}"`);
              }

              if (!hasFallbackLegacy) {
                const cachedSummary = mailboxSummaryCache.get(resolvedInboxDir);
                if (cachedSummary && cachedSummary.mtimeMs === dirStat.mtimeMs) {
                  return {
                    name: entry.name,
                    total: cachedSummary.total,
                    unread: cachedSummary.unread
                  };
                }
              }

              const fileEntries = await retryNtfsOperation(() => fs.promises.readdir(inboxDir, { withFileTypes: true }));
              const envelopeFiles = [];
              const discreteIds = hasFallbackLegacy ? new Set() : null;
              for (const fe of fileEntries) {
                if (!ENVELOPE_FILENAME_REGEX.test(fe.name)) continue;
                if (fe.isSymbolicLink()) {
                  throw new SecurityError(`Symlink rejected in mesh path: "${path.join(inboxDir, fe.name)}"`);
                }
                envelopeFiles.push(fe.name);
                if (discreteIds) {
                  const sepIdx = fe.name.indexOf('_');
                  if (sepIdx > 0) discreteIds.add(fe.name.slice(sepIdx + 1, -5));
                }
              }

              let msgCount = 0;
              let unreadCount = 0;
              let nextIdx = 0;
              let securityError = null;
              const workerCount = Math.min(LIST_ENVELOPE_CONCURRENCY, envelopeFiles.length);

              const scanWorker = async () => {
                while (nextIdx < envelopeFiles.length && !securityError) {
                  const idx = nextIdx++;
                  const f = envelopeFiles[idx];
                  const fullPath = path.join(inboxDir, f);
                  try {
                    // Reuse hot fileEnvelopeCache entry if present without evicting or inserting new entries
                    if (fileEnvelopeCache.has(fullPath)) {
                      const fileStat = await fs.promises.lstat(fullPath);
                      if (fileStat.isSymbolicLink()) {
                        throw new SecurityError(`Symlink rejected in mesh path: "${fullPath}"`);
                      }
                      const cached = fileEnvelopeCache.get(fullPath);
                      if (cached && cached.mtimeMs === fileStat.mtimeMs) {
                        msgCount++;
                        const env = cached.envelope;
                        const isRead = Boolean(env && (env.read === true || (env.metadata && env.metadata.read === true)));
                        if (!isRead) unreadCount++;
                        continue;
                      }
                    }

                    // Bulk scan read: O_NOFOLLOW via safeReadFile with skipParentWalk (inboxDir validated once)
                    // Do NOT write to fileEnvelopeCache to avoid LRU thrashing on >5000 envelopes.
                    const content = await retryNtfsOperation(() =>
                      safeReadFile(fullPath, 'utf8', { baseDir: meshDir, skipParentWalk: true })
                    );
                    msgCount++;
                    try {
                      const parsed = JSON.parse(content);
                      const isRead = Boolean(parsed && (parsed.read === true || (parsed.metadata && parsed.metadata.read === true)));
                      if (!isRead) unreadCount++;
                    } catch {
                      // File exists but could not be parsed; count conservatively as unread
                      unreadCount++;
                    }
                  } catch (fileErr) {
                    if (fileErr instanceof SecurityError) {
                      securityError = fileErr;
                      return;
                    }
                    if (!fileErr || fileErr.code !== 'ENOENT') {
                      msgCount++;
                      unreadCount++;
                    }
                  }
                }
              };

              if (workerCount > 0) {
                const workers = [];
                for (let w = 0; w < workerCount; w++) {
                  workers.push(scanWorker());
                }
                await Promise.all(workers);
              }

              if (securityError) {
                throw securityError;
              }

              if (hasFallbackLegacy) {
                const legacyItems = await readLegacyMailboxArrayAsync(remainingLegacyFiles.get(entry.name), meshDir);
                if (legacyItems) {
                  for (let idx = 0; idx < legacyItems.length; idx++) {
                    const item = legacyItems[idx];
                    if (!item || typeof item !== 'object') continue;
                    const env = buildMigratedEnvelope(entry.name, item, idx);
                    if (!discreteIds.has(env.id)) {
                      discreteIds.add(env.id);
                      msgCount++;
                      const isRead = Boolean(env.read === true || (env.metadata && env.metadata.read === true));
                      if (!isRead) unreadCount++;
                    }
                  }
                }
                remainingLegacyFiles.delete(entry.name);
              } else {
                mailboxSummaryCache.set(resolvedInboxDir, {
                  mtimeMs: dirStat.mtimeMs,
                  total: msgCount,
                  unread: unreadCount
                });
              }

              return { name: entry.name, total: msgCount, unread: unreadCount };
            } catch (err) {
              if (err instanceof SecurityError) throw err;
              return null;
            }
          })
        );
        for (const item of batchResults) {
          if (item) {
            mailboxes.push(item);
            seen.add(item.name);
          }
        }
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  // Handle any remaining legacy mesh/*.json files without a discrete directory
  for (const [name, legacyPath] of remainingLegacyFiles.entries()) {
    if (seen.has(name)) continue;
    try {
      const content = JSON.parse(await safeReadFile(legacyPath, 'utf8', { baseDir: meshDir }));
      const total = Array.isArray(content) ? content.length : 1;
      if (mode === 'totals') {
        mailboxes.push({ name, total });
      } else {
        const unread = Array.isArray(content) ? content.filter(m => m && !m.read).length : 0;
        mailboxes.push({ name, total, unread });
      }
      seen.add(name);
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  return mailboxes;
}

// --- Backwards Compatibility Legacy Helpers ---
function sanitizeName(name) {
  if (typeof name !== 'string') return 'unknown';
  const base = path.basename(name.replace(/\0/g, '').replace(/\\/g, '/'));
  let clean = base.replace(/[^a-zA-Z0-9_\-#.]/g, '_').replace(/^\.+/, '');
  if (!clean) return 'unknown';
  if (DOS_DEVICE_REGEX.test(clean)) {
    clean = `safe_${clean}`;
  }
  return clean;
}

function safeWriteJson(targetPath, data) {
  atomicWriteFileSync(targetPath, JSON.stringify(data, null, 2));
}

function getInboxFile(agentName, meshDir = getMeshDir()) {
  const raw = (agentName || 'unknown').toString().toLowerCase().trim();
  const resolvedMeshDir = path.resolve(meshDir);
  if (raw.includes('#')) {
    const parts = raw.split('#');
    const agent = sanitizeName(parts[0]);
    const session = sanitizeName(parts.slice(1).join('-'));
    return path.join(resolvedMeshDir, `${agent}-${session}.json`);
  }
  const clean = sanitizeName(raw);
  return path.join(resolvedMeshDir, `${clean}.json`);
}

function getLegacyInboxLockKey(agentName) {
  const inboxFile = getInboxFile(agentName);
  const base = path.basename(inboxFile, '.json').toLowerCase();
  const normalized = base.replace(/[^a-zA-Z0-9_\-]/g, '_');
  return `legacy_inbox_${normalized || 'unknown'}`;
}

function getChannelFile(channelName, meshDir = getMeshDir()) {
  const clean = sanitizeName((channelName || '').replace(/^#/, ''));
  const channelsDir = path.join(meshDir, 'channels');
  assertNoSymlinkPathSync(channelsDir, meshDir);
  if (!fs.existsSync(channelsDir)) {
    try {
      safeMkdirSync(channelsDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }
  const resolvedDir = path.resolve(channelsDir);
  return path.join(resolvedDir, `${clean}.jsonl`);
}

function getLegacyChannelFile(channelName, meshDir = getMeshDir()) {
  const clean = sanitizeName((channelName || '').replace(/^#/, ''));
  const channelsDir = path.join(meshDir, 'channels');
  const resolvedDir = path.resolve(channelsDir);
  return path.join(resolvedDir, `${clean}.json`);
}

function parseChannelLogContent(raw) {
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  const messages = [];
  const lines = trimmed.split('\n');
  for (const line of lines) {
    const l = line.trim();
    if (!l) continue;
    try {
      const obj = JSON.parse(l);
      if (obj && typeof obj === 'object') {
        messages.push(obj);
      }
    } catch {}
  }
  return messages;
}

function isAsciiWhitespaceByte(byte) {
  return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
}

function isChannelMetadataCacheValid(cached, st) {
  if (!cached || !st) return false;
  if (cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) return false;
  if (typeof st.ino === 'number' && Number.isFinite(st.ino) && cached.ino !== st.ino) {
    return false;
  }
  return true;
}

function buildChannelMetadataCacheEntry(st, meta) {
  return {
    mtimeMs: st.mtimeMs,
    size: st.size,
    ino: (typeof st.ino === 'number' && Number.isFinite(st.ino)) ? st.ino : null,
    total: meta.total,
    lastTimestamp: meta.lastTimestamp
  };
}

/**
 * Fast metadata-only summary of a .jsonl channel file buffer.
 * Counts valid non-empty JSON object lines without parsing every object into memory,
 * and parses only the tail line (scanning backwards on corrupt trailing lines) to extract lastTimestamp.
 * Falls back to parseChannelLogContent if the file begins with a JSON array '['.
 * @param {Buffer} buf
 * @returns {{ total: number, lastTimestamp: string|null }}
 */
function isLikelyJsonObjectLine(buf, s, e) {
  if (s >= e || buf[s] !== 0x7b /* '{' */ || buf[e] !== 0x7d /* '}' */) {
    return false;
  }
  let i = s + 1;
  while (i < e && isAsciiWhitespaceByte(buf[i])) i++;
  // Empty object: {}
  if (i === e) return true;
  // Valid JSON object keys must start with a double quote
  if (buf[i] !== 0x22 /* '"' */) return false;
  i++;
  while (i < e) {
    const b = buf[i];
    if (b === 0x5c /* '\\' */) {
      i += 2;
      continue;
    }
    if (b === 0x22 /* '"' */) {
      i++;
      while (i < e && isAsciiWhitespaceByte(buf[i])) i++;
      return i < e && buf[i] === 0x3a /* ':' */;
    }
    if (b < 0x20) return false;
    i++;
  }
  return false;
}

/**
 * Computes line count and lastTimestamp from a JSONL buffer using a fast byte scan
 * without calling JSON.parse on every line (only parsing the last valid line).
 * @param {Buffer} buf
 * @returns {{ total: number, lastTimestamp: string|null }}
 */
function summarizeJsonlBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { total: 0, lastTimestamp: null };
  }

  const len = buf.length;
  let startOffset = 0;
  // Skip optional UTF-8 BOM
  if (len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    startOffset = 3;
  }

  let firstNonWs = startOffset;
  while (firstNonWs < len && isAsciiWhitespaceByte(buf[firstNonWs])) {
    firstNonWs++;
  }
  if (firstNonWs >= len) {
    return { total: 0, lastTimestamp: null };
  }

  // Fallback for legacy JSON array content stored inside a .jsonl file
  if (buf[firstNonWs] === 0x5b /* '[' */) {
    const parsed = parseChannelLogContent(buf.toString('utf8', startOffset));
    const lastTimestamp = parsed.length > 0 ? (parsed[parsed.length - 1].timestamp || null) : null;
    return { total: parsed.length, lastTimestamp };
  }

  let total = 0;
  let lineStart = startOffset;
  while (lineStart < len) {
    let nlIdx = buf.indexOf(0x0a /* '\n' */, lineStart);
    if (nlIdx === -1) nlIdx = len;

    let s = lineStart;
    let e = nlIdx - 1;
    while (s <= e && isAsciiWhitespaceByte(buf[s])) s++;
    while (e >= s && isAsciiWhitespaceByte(buf[e])) e--;

    if (s <= e && isLikelyJsonObjectLine(buf, s, e)) {
      total++;
    }
    lineStart = nlIdx + 1;
  }

  if (total === 0) {
    return { total: 0, lastTimestamp: null };
  }

  // Scan backwards from the end of the file to parse only the last valid JSON object line
  let lastTimestamp = null;
  let pos = len - 1;
  while (pos >= startOffset) {
    let nlIdx = buf.lastIndexOf(0x0a /* '\n' */, pos);
    const lineBegin = nlIdx < startOffset ? startOffset : nlIdx + 1;
    let s = lineBegin;
    let e = pos;
    while (s <= e && isAsciiWhitespaceByte(buf[s])) s++;
    while (e >= s && isAsciiWhitespaceByte(buf[e])) e--;

    if (s <= e && isLikelyJsonObjectLine(buf, s, e)) {
      try {
        const obj = JSON.parse(buf.toString('utf8', s, e + 1));
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          lastTimestamp = obj.timestamp || null;
          break;
        }
        if (total > 0) total--;
      } catch {
        // Malformed trailing line that looked like {...} in forward pass; decrement count and keep scanning backwards
        if (total > 0) total--;
      }
    }

    if (nlIdx < startOffset) break;
    pos = nlIdx - 1;
  }

  return { total, lastTimestamp };
}

function serializeChannelJsonl(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  return messages.map(m => JSON.stringify(m)).join('\n') + '\n';
}

function trimChannelMessages(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const maxMessages = parsePositiveIntConfig(options.maxMessages, 'INTERCOM_CHANNEL_MAX_MESSAGES', DEFAULT_CHANNEL_MAX_MESSAGES);
  const maxBytes = parsePositiveIntConfig(options.maxBytes, 'INTERCOM_CHANNEL_MAX_BYTES', DEFAULT_CHANNEL_MAX_BYTES);
  const maxAgeMs = parseNonNegativeIntConfig(options.maxAgeMs, 'INTERCOM_CHANNEL_MAX_AGE_MS', DEFAULT_CHANNEL_MAX_AGE_MS);
  const now = Number.isFinite(options.now) ? options.now : Date.now();

  let lowWaterRatio = DEFAULT_CHANNEL_LOW_WATER_RATIO;
  const rawRatio = options.lowWaterRatio !== undefined && options.lowWaterRatio !== null
    ? options.lowWaterRatio
    : process.env.INTERCOM_CHANNEL_LOW_WATER_RATIO;
  if (rawRatio !== undefined && rawRatio !== null && rawRatio !== '') {
    const parsedRatio = Number(rawRatio);
    if (Number.isFinite(parsedRatio) && parsedRatio > 0 && parsedRatio <= 1) {
      lowWaterRatio = parsedRatio;
    }
  }

  let kept = list;
  if (maxAgeMs > 0) {
    kept = kept.filter((m) => {
      if (!m || !m.timestamp) return true;
      const ts = Date.parse(m.timestamp);
      if (!Number.isFinite(ts)) return true;
      return (now - ts) <= maxAgeMs;
    });
  }

  if (kept.length > maxMessages) {
    const targetMaxMessages = Math.max(1, Math.min(maxMessages, Math.floor(maxMessages * lowWaterRatio)));
    kept = kept.slice(-targetMaxMessages);
  }

  // Enforce maxBytes by dropping oldest lines; when cap is exceeded, trim down to low-water target (clamped to >= 1 message)
  const lines = kept.map(m => JSON.stringify(m));
  let totalBytes = 0;
  for (const l of lines) {
    totalBytes += Buffer.byteLength(l, 'utf8') + 1;
  }

  let startIdx = 0;
  if (totalBytes > maxBytes) {
    const targetMaxBytes = Math.max(1, Math.min(maxBytes, Math.floor(maxBytes * lowWaterRatio)));
    while (startIdx < lines.length && totalBytes > maxBytes) {
      totalBytes -= (Buffer.byteLength(lines[startIdx], 'utf8') + 1);
      startIdx++;
    }
    while (startIdx < lines.length - 1 && totalBytes > targetMaxBytes) {
      totalBytes -= (Buffer.byteLength(lines[startIdx], 'utf8') + 1);
      startIdx++;
    }
  }

  if (startIdx > 0) {
    kept = kept.slice(startIdx);
  }

  const trimmedCount = Math.max(0, list.length - kept.length);
  const serialized = serializeChannelJsonl(kept);
  return { kept, trimmedCount, serialized };
}

function parseTimestampFilter(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const asNum = Number(val);
  if (Number.isFinite(asNum) && String(val).trim() !== '') return asNum;
  const parsed = Date.parse(String(val));
  return Number.isFinite(parsed) ? parsed : null;
}

function applyChannelPagination(messages, options = {}) {
  let result = Array.isArray(messages) ? messages : [];
  if (!options || typeof options !== 'object') return result;

  const sinceMs = parseTimestampFilter(options.since);
  const beforeMs = parseTimestampFilter(options.before);

  if (sinceMs !== null) {
    result = result.filter((m) => {
      const ts = m && m.timestamp ? Date.parse(m.timestamp) : NaN;
      return Number.isFinite(ts) && ts > sinceMs;
    });
  }

  if (beforeMs !== null) {
    result = result.filter((m) => {
      const ts = m && m.timestamp ? Date.parse(m.timestamp) : NaN;
      return Number.isFinite(ts) && ts < beforeMs;
    });
  }

  const rawLimit = options.limit !== undefined && options.limit !== null ? Number(options.limit) : null;
  if (rawLimit !== null && Number.isFinite(rawLimit) && rawLimit > 0) {
    const limit = Math.floor(rawLimit);
    if (result.length > limit) {
      result = result.slice(-limit);
    }
  }

  return result;
}

function writeInbox(agentName, messages) {
  const clean = sanitizeName(agentName);
  const meshDir = getMeshDir();
  const target = getInboxFile(clean, meshDir);
  const lockKey = getLegacyInboxLockKey(agentName);
  withLockSync(lockKey, () => {
    assertNoSymlinkPathSync(target, meshDir);
    atomicWriteFileSync(target, JSON.stringify(messages, null, 2), { baseDir: meshDir });
    const inboxDir = path.join(meshDir, 'inbox', clean);
    invalidateInboxCache(inboxDir);
  }, { meshDir });
}

function checkAndMarkRead(agentName, options = {}) {
  const clean = sanitizeName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const markedMessages = [];
  const seenIds = new Set();
  const nowIso = new Date().toISOString();

  // 1. Mark unread discrete envelopes in inbox/<agent>/*.json atomically under mailbox lock
  if (SAFE_IDENTIFIER_REGEX.test(clean) && !DOS_DEVICE_REGEX.test(clean)) {
    const inboxDir = path.join(meshDir, 'inbox', clean);
    assertNoSymlinkPathSync(inboxDir, meshDir);
    let inboxDirExists = false;
    try {
      const dirStat = fs.lstatSync(inboxDir);
      inboxDirExists = dirStat.isDirectory();
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }

    if (inboxDirExists) {
      const discreteMarked = withLockSync(clean, () => {
        assertNoSymlinkPathSync(inboxDir, meshDir);
        let files;
        try {
          files = retryNtfsOperationSync(() => fs.readdirSync(inboxDir));
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          return [];
        }

        const parsedFiles = [];
        for (const f of files) {
          if (!ENVELOPE_FILENAME_REGEX.test(f)) continue;
          const sepIdx = f.indexOf('_');
          parsedFiles.push({
            file: f,
            ts: parseInt(f.slice(0, sepIdx), 10) || 0,
            idPart: f.slice(sepIdx + 1, -5)
          });
        }

        parsedFiles.sort((a, b) => {
          if (a.ts !== b.ts) return a.ts - b.ts;
          return a.idPart.localeCompare(b.idPart);
        });

        const updatedList = [];
        for (const item of parsedFiles) {
          const fullPath = path.join(inboxDir, item.file);
          try {
            assertNoSymlinkPathSync(fullPath, meshDir);
            const raw = retryNtfsOperationSync(() => safeReadFileSync(fullPath, 'utf8', { baseDir: meshDir }));
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') continue;
            const alreadyRead = parsed.read === true || (parsed.metadata && parsed.metadata.read === true);
            if (alreadyRead) continue;

            const updated = {
              ...parsed,
              read: true,
              readAt: parsed.readAt || nowIso
            };
            if (updated.metadata && typeof updated.metadata === 'object' && !Array.isArray(updated.metadata)) {
              updated.metadata = { ...updated.metadata, read: true };
            }

            atomicWriteFileSync(fullPath, JSON.stringify(updated, null, 2), { baseDir: meshDir });
            invalidateInboxCache(inboxDir, fullPath);
            updatedList.push(updated);
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
        }
        return updatedList;
      }, { meshDir });

      for (const msg of discreteMarked) {
        if (msg && msg.id) seenIds.add(String(msg.id));
        markedMessages.push(msg);
      }
    }
  }

  // 2. Preserve legacy monolithic <meshDir>/<agent>.json support
  const file = getInboxFile(clean, meshDir);
  assertNoSymlinkPathSync(file, meshDir);
  if (fs.existsSync(file)) {
    const lockKey = getLegacyInboxLockKey(agentName);
    const legacyUnread = withLockSync(lockKey, () => {
      assertNoSymlinkPathSync(file, meshDir);
      if (!fs.existsSync(file)) return [];
      try {
        const raw = retryNtfsOperationSync(() => safeReadFileSync(file, 'utf8', { baseDir: meshDir }));
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return [];
        const unread = list.filter(m => m && !m.read);
        if (unread.length > 0) {
          list.forEach(m => {
            if (m && !m.read) {
              m.read = true;
              if (!m.readAt) m.readAt = nowIso;
            }
          });
          atomicWriteFileSync(file, JSON.stringify(list, null, 2), { baseDir: meshDir });
        }
        return unread;
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        return [];
      }
    }, { meshDir });

    for (const msg of legacyUnread) {
      if (msg && msg.id && seenIds.has(String(msg.id))) continue;
      if (msg && msg.id) seenIds.add(String(msg.id));
      markedMessages.push(msg);
    }
  }

  return markedMessages;
}

async function checkAndMarkReadAsync(agentName, options = {}) {
  const validatedLegacy = validateLegacyAgentName(agentName);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const shouldFsync = (options && typeof options.fsync === 'boolean')
    ? options.fsync
    : getFsyncMode() === 'strict';
  const chunkSize = (options && Number.isFinite(options.chunkSize) && options.chunkSize > 0)
    ? Math.floor(options.chunkSize)
    : 50;
  const markedMessages = [];
  const seenIds = new Set();
  const nowIso = new Date().toISOString();

  const isAlreadyRead = (obj) => Boolean(obj && (obj.read === true || (obj.metadata && obj.metadata.read === true)));

  // 1. Mark unread v2 discrete envelopes in inbox/<agent>/*.json atomically under mailbox lock
  let cleanDiscrete = null;
  if (SAFE_IDENTIFIER_REGEX.test(validatedLegacy)) {
    cleanDiscrete = validateAgentName(validatedLegacy);
  }

  if (cleanDiscrete) {
    const inboxDir = path.join(meshDir, 'inbox', cleanDiscrete);
    await assertNoSymlinkPath(inboxDir, meshDir);
    let dirStatBefore = null;
    try {
      const dirStat = await fs.promises.lstat(inboxDir);
      if (dirStat.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected in mesh path: "${inboxDir}"`);
      }
      if (dirStat.isDirectory()) {
        dirStatBefore = dirStat;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }

    if (dirStatBefore) {
      // Pre-identify unread candidates outside the mailbox lock using fileEnvelopeCache
      let files = [];
      try {
        files = await retryNtfsOperation(() => fs.promises.readdir(inboxDir));
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        files = [];
      }

      const parsedFiles = [];
      const scannedFileNames = new Set();
      for (const f of files) {
        if (!ENVELOPE_FILENAME_REGEX.test(f)) continue;
        scannedFileNames.add(f);
        const sepIdx = f.indexOf('_');
        parsedFiles.push({
          file: f,
          ts: parseInt(f.slice(0, sepIdx), 10) || 0,
          idPart: f.slice(sepIdx + 1, -5)
        });
      }

      parsedFiles.sort((a, b) => {
        if (a.ts !== b.ts) return a.ts - b.ts;
        return a.idPart.localeCompare(b.idPart);
      });

      const SCAN_CONCURRENCY = 16;
      const workerCount = Math.min(SCAN_CONCURRENCY, parsedFiles.length);
      const candidateFlags = new Array(parsedFiles.length).fill(false);
      let nextIndex = 0;
      let securityError = null;

      const scanWorker = async () => {
        while (nextIndex < parsedFiles.length && !securityError) {
          const idx = nextIndex++;
          const fullPath = path.join(inboxDir, parsedFiles[idx].file);
          try {
            const fileStat = await fs.promises.lstat(fullPath);
            if (fileStat.isSymbolicLink()) {
              throw new SecurityError(`Symlink rejected in mesh path: "${fullPath}"`);
            }
            const cachedFile = fileEnvelopeCache.get(fullPath);
            if (cachedFile && cachedFile.mtimeMs === fileStat.mtimeMs) {
              if (!isAlreadyRead(cachedFile.envelope)) {
                candidateFlags[idx] = true;
              }
              continue;
            }
            const raw = await retryNtfsOperation(() =>
              safeReadFile(fullPath, 'utf8', { baseDir: meshDir, skipParentWalk: true })
            );
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') continue;
            const env = freezeEnvelopeDeep(buildEnvelopeFromParsed(parsed));
            fileEnvelopeCache.set(fullPath, { mtimeMs: fileStat.mtimeMs, envelope: env });
            if (!isAlreadyRead(parsed)) {
              candidateFlags[idx] = true;
            }
          } catch (err) {
            if (err instanceof SecurityError) {
              securityError = err;
              return;
            }
          }
        }
      };

      if (workerCount > 0) {
        const workers = [];
        for (let i = 0; i < workerCount; i++) {
          workers.push(scanWorker());
        }
        await Promise.all(workers);
      }

      if (securityError) {
        throw securityError;
      }

      const unreadCandidates = [];
      for (let i = 0; i < parsedFiles.length; i++) {
        if (candidateFlags[i]) {
          unreadCandidates.push(parsedFiles[i]);
        }
      }

      // Detect any new files that arrived while pre-scanning outside the lock
      try {
        const dirStatAfter = await fs.promises.lstat(inboxDir);
        if (dirStatAfter.mtimeMs !== dirStatBefore.mtimeMs) {
          const latestFiles = await retryNtfsOperation(() => fs.promises.readdir(inboxDir));
          const newlyArrived = [];
          for (const f of latestFiles) {
            if (scannedFileNames.has(f) || !ENVELOPE_FILENAME_REGEX.test(f)) continue;
            const sepIdx = f.indexOf('_');
            newlyArrived.push({
              file: f,
              ts: parseInt(f.slice(0, sepIdx), 10) || 0,
              idPart: f.slice(sepIdx + 1, -5)
            });
          }
          if (newlyArrived.length > 0) {
            newlyArrived.sort((a, b) => {
              if (a.ts !== b.ts) return a.ts - b.ts;
              return a.idPart.localeCompare(b.idPart);
            });
            unreadCandidates.push(...newlyArrived);
          }
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }

      // Rewrite unread candidates in bounded chunks under a lease-renewed mailbox lock
      const discreteLockOpts = {
        meshDir,
        ttlMs: (options && Number.isFinite(options.ttlMs) && options.ttlMs > 0) ? options.ttlMs : 5000,
        timeoutMs: (options && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) ? options.timeoutMs : 10000,
        renew: true
      };
      if (options && Number.isFinite(options.renewIntervalMs) && options.renewIntervalMs > 0) {
        discreteLockOpts.renewIntervalMs = options.renewIntervalMs;
      }
      for (let offset = 0; offset < unreadCandidates.length; offset += chunkSize) {
        const chunk = unreadCandidates.slice(offset, offset + chunkSize);
        const chunkMarked = await withLock(cleanDiscrete, async (lockHandle) => {
          await assertNoSymlinkPath(inboxDir, meshDir);
          const updatedList = [];
          let anyMutated = false;

          try {
            for (const item of chunk) {
              if (lockHandle.leaseLost) {
                throw lockHandle.leaseError || new LockLeaseLostError(
                  `Lock lease lost while marking inbox read for "${cleanDiscrete}"`
                );
              }
              const fullPath = path.join(inboxDir, item.file);
              try {
                const fileStat = await fs.promises.lstat(fullPath);
                if (fileStat.isSymbolicLink()) {
                  throw new SecurityError(`Symlink rejected in mesh path: "${fullPath}"`);
                }
                const cachedFile = fileEnvelopeCache.get(fullPath);
                if (cachedFile && cachedFile.mtimeMs === fileStat.mtimeMs && isAlreadyRead(cachedFile.envelope)) {
                  continue;
                }

                const raw = await retryNtfsOperation(() =>
                  safeReadFile(fullPath, 'utf8', { baseDir: meshDir, skipParentWalk: true })
                );
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== 'object') continue;
                if (isAlreadyRead(parsed)) {
                  fileEnvelopeCache.set(fullPath, {
                    mtimeMs: fileStat.mtimeMs,
                    envelope: freezeEnvelopeDeep(buildEnvelopeFromParsed(parsed))
                  });
                  continue;
                }

                const updated = {
                  ...parsed,
                  read: true,
                  readAt: parsed.readAt || nowIso
                };
                if (updated.metadata && typeof updated.metadata === 'object' && !Array.isArray(updated.metadata)) {
                  updated.metadata = { ...updated.metadata, read: true };
                }

                if (lockHandle.leaseLost) {
                  throw lockHandle.leaseError || new LockLeaseLostError(
                    `Lock lease lost before committing read marker for "${cleanDiscrete}"`
                  );
                }

                await atomicWriteFile(fullPath, JSON.stringify(updated, null, 2), {
                  baseDir: meshDir,
                  fsync: shouldFsync
                });
                anyMutated = true;

                try {
                  const updatedStat = await fs.promises.lstat(fullPath);
                  fileEnvelopeCache.set(fullPath, {
                    mtimeMs: updatedStat.mtimeMs,
                    envelope: freezeEnvelopeDeep(buildEnvelopeFromParsed(updated))
                  });
                } catch {
                  fileEnvelopeCache.delete(fullPath);
                }
                updatedList.push(updated);
              } catch (err) {
                if (err instanceof SecurityError || err instanceof LockLeaseLostError) throw err;
              }
            }

            return updatedList;
          } finally {
            if (anyMutated) {
              invalidateInboxCache(inboxDir);
            }
          }
        }, discreteLockOpts);

        for (const msg of chunkMarked) {
          if (msg && msg.id) seenIds.add(String(msg.id));
          markedMessages.push(msg);
        }
      }
    }
  }

  // 2. Preserve legacy monolithic <meshDir>/<agent>.json support
  const legacyFile = getInboxFile(validatedLegacy, meshDir);
  let legacyExists = false;
  try {
    await assertNoSymlinkPath(legacyFile, meshDir);
    await fs.promises.lstat(legacyFile);
    legacyExists = true;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  if (legacyExists) {
    const legacyLockOpts = {
      meshDir,
      ttlMs: (options && Number.isFinite(options.ttlMs) && options.ttlMs > 0) ? options.ttlMs : 3000,
      timeoutMs: (options && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) ? options.timeoutMs : 10000,
      renew: true
    };
    if (options && Number.isFinite(options.renewIntervalMs) && options.renewIntervalMs > 0) {
      legacyLockOpts.renewIntervalMs = options.renewIntervalMs;
    }
    const legacyMarked = await withLock(getLegacyInboxLockKey(validatedLegacy), async (lockHandle) => {
      try {
        await assertNoSymlinkPath(legacyFile, meshDir);
        try {
          await fs.promises.lstat(legacyFile);
        } catch (statErr) {
          if (statErr instanceof SecurityError) throw statErr;
          return [];
        }
        const raw = await retryNtfsOperation(() => safeReadFile(legacyFile, 'utf8', { baseDir: meshDir }));
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return [];
        const unread = [];
        let mutated = false;
        for (const m of list) {
          if (m && !m.read) {
            m.read = true;
            if (!m.readAt) m.readAt = nowIso;
            unread.push(m);
            mutated = true;
          }
        }
        if (mutated) {
          if (lockHandle && lockHandle.leaseLost) {
            throw lockHandle.leaseError || new LockLeaseLostError(
              `Lock lease lost before committing legacy inbox read markers for "${validatedLegacy}"`
            );
          }
          await atomicWriteFile(legacyFile, JSON.stringify(list, null, 2), { baseDir: meshDir, fsync: shouldFsync });
        }
        return unread;
      } catch (err) {
        if (err instanceof SecurityError || err instanceof LockLeaseLostError) throw err;
        return [];
      }
    }, legacyLockOpts);

    for (const msg of legacyMarked) {
      if (msg && msg.id && seenIds.has(String(msg.id))) continue;
      markedMessages.push(msg);
    }
  }

  return markedMessages;
}

function sendChannelMessage(channelName, from, message, options = {}) {
  const normChannel = '#' + (channelName || 'general').replace(/^#/, '');
  const clean = sanitizeName(normChannel.replace(/^#/, ''));
  const meshDir = (options && options.meshDir) || getMeshDir();
  const file = getChannelFile(clean, meshDir);
  const legacyFile = getLegacyChannelFile(clean, meshDir);
  const lockKey = `channel_${clean.replace(/[^a-zA-Z0-9_\-]/g, '_')}`;

  return withLockSync(lockKey, () => {
    const cacheKey = path.resolve(file);
    let migratedCount = null;

    // Transparently migrate legacy .json array file to .jsonl on write
    let legacyRaw = null;
    try {
      legacyRaw = retryNtfsOperationSync(() => safeReadFileSync(legacyFile, 'utf8', { baseDir: meshDir }));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (legacyRaw !== null) {
      const legacyMessages = parseChannelLogContent(legacyRaw);
      let existingMessages = [];
      try {
        existingMessages = parseChannelLogContent(
          retryNtfsOperationSync(() => safeReadFileSync(file, 'utf8', { baseDir: meshDir }))
        );
      } catch (existingErr) {
        if (existingErr instanceof SecurityError) throw existingErr;
        if (!existingErr || existingErr.code !== 'ENOENT') throw existingErr;
      }
      const merged = [...legacyMessages, ...existingMessages];
      atomicWriteFileSync(file, serializeChannelJsonl(merged), { baseDir: meshDir });
      migratedCount = merged.length;
      try {
        retryNtfsOperationSync(() => safeUnlinkSync(legacyFile, { baseDir: meshDir }));
      } catch (unlinkErr) {
        if (unlinkErr instanceof SecurityError) throw unlinkErr;
        if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
      }
      invalidateChannelMetadataCache(legacyFile);
    }

    const prevCached = migratedCount === null ? channelMetadataCache.get(cacheKey) : null;

    const msgObj = {
      id: `${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
      from: from || 'operator',
      channel: normChannel,
      message,
      timestamp: new Date().toISOString()
    };

    const line = JSON.stringify(msgObj) + '\n';
    const lineBytes = Buffer.byteLength(line, 'utf8');
    retryNtfsOperationSync(() => safeAppendFileSync(file, line, { encoding: 'utf8', mode: FILE_MODE, baseDir: meshDir }));
    try { metrics.recordChannelMessage(normChannel); } catch {}

    // Enforce bounded retention if file exceeds configured byte or message cap
    const maxBytes = parsePositiveIntConfig(options.maxBytes, 'INTERCOM_CHANNEL_MAX_BYTES', DEFAULT_CHANNEL_MAX_BYTES);
    const maxMessages = parsePositiveIntConfig(options.maxMessages, 'INTERCOM_CHANNEL_MAX_MESSAGES', DEFAULT_CHANNEL_MAX_MESSAGES);
    try {
      const st = fs.statSync(file);
      let currentCount = null;
      if (migratedCount !== null) {
        currentCount = migratedCount + 1;
      } else if (
        prevCached &&
        prevCached.size + lineBytes === st.size &&
        (typeof st.ino !== 'number' || !Number.isFinite(st.ino) || prevCached.ino === st.ino)
      ) {
        currentCount = prevCached.total + 1;
      } else if (st.size === lineBytes) {
        currentCount = 1;
      } else if (st.size <= maxBytes) {
        const buf = retryNtfsOperationSync(() => safeReadFileSync(file, null, { baseDir: meshDir }));
        currentCount = summarizeJsonlBuffer(buf).total;
      }

      const needsTrim = st.size > maxBytes
        || (currentCount !== null && currentCount > maxMessages)
        || options.maxAgeMs !== undefined;

      if (needsTrim) {
        const raw = retryNtfsOperationSync(() => safeReadFileSync(file, 'utf8', { baseDir: meshDir }));
        const all = parseChannelLogContent(raw);
        const { kept, trimmedCount, serialized } = trimChannelMessages(all, {
          maxMessages,
          maxBytes,
          maxAgeMs: options.maxAgeMs,
          lowWaterRatio: options.lowWaterRatio
        });
        if (trimmedCount > 0) {
          atomicWriteFileSync(file, serialized, { baseDir: meshDir });
          try { metrics.recordChannelTrim(normChannel, trimmedCount); } catch {}
          const trimmedSt = fs.statSync(file);
          const lastTs = kept.length > 0 ? (kept[kept.length - 1].timestamp || null) : null;
          channelMetadataCache.set(cacheKey, buildChannelMetadataCacheEntry(trimmedSt, { total: kept.length, lastTimestamp: lastTs }));
        } else {
          const lastTs = all.length > 0 ? (all[all.length - 1].timestamp || null) : msgObj.timestamp;
          channelMetadataCache.set(cacheKey, buildChannelMetadataCacheEntry(st, { total: all.length, lastTimestamp: lastTs }));
        }
      } else if (currentCount !== null) {
        channelMetadataCache.set(cacheKey, buildChannelMetadataCacheEntry(st, { total: currentCount, lastTimestamp: msgObj.timestamp }));
      } else {
        invalidateChannelMetadataCache(file);
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      invalidateChannelMetadataCache(file);
    }

    invalidateChannelMetadataCache(legacyFile);
    return msgObj;
  }, { ttlMs: 3000, timeoutMs: 10000, meshDir });
}

async function sendChannelMessageAsync(channelName, from, message, options = {}) {
  const normChannel = '#' + (channelName || 'general').replace(/^#/, '');
  const clean = sanitizeName(normChannel.replace(/^#/, ''));
  const meshDir = (options && options.meshDir) || getMeshDir();
  const channelsDir = path.join(meshDir, 'channels');
  await safeMkdir(channelsDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
  const file = path.join(path.resolve(channelsDir), `${clean}.jsonl`);
  const legacyFile = path.join(path.resolve(channelsDir), `${clean}.json`);
  const lockKey = `channel_${clean.replace(/[^a-zA-Z0-9_\-]/g, '_')}`;

  return withLock(lockKey, async () => {
    const cacheKey = path.resolve(file);
    let migratedCount = null;

    // Transparently migrate legacy .json array file to .jsonl on write
    let legacyRaw = null;
    try {
      legacyRaw = await retryNtfsOperation(() => safeReadFile(legacyFile, 'utf8', { baseDir: meshDir }));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (legacyRaw !== null) {
      const legacyMessages = parseChannelLogContent(legacyRaw);
      let existingMessages = [];
      try {
        existingMessages = parseChannelLogContent(
          await retryNtfsOperation(() => safeReadFile(file, 'utf8', { baseDir: meshDir }))
        );
      } catch (existingErr) {
        if (existingErr instanceof SecurityError) throw existingErr;
        if (!existingErr || existingErr.code !== 'ENOENT') throw existingErr;
      }
      const merged = [...legacyMessages, ...existingMessages];
      await atomicWriteFile(file, serializeChannelJsonl(merged), { baseDir: meshDir });
      migratedCount = merged.length;
      try {
        await retryNtfsOperation(() => safeUnlink(legacyFile, { baseDir: meshDir }));
      } catch (unlinkErr) {
        if (unlinkErr instanceof SecurityError) throw unlinkErr;
        if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
      }
      invalidateChannelMetadataCache(legacyFile);
    }

    const prevCached = migratedCount === null ? channelMetadataCache.get(cacheKey) : null;

    const msgObj = {
      id: `${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
      from: from || 'operator',
      channel: normChannel,
      message,
      timestamp: new Date().toISOString()
    };

    const line = JSON.stringify(msgObj) + '\n';
    const lineBytes = Buffer.byteLength(line, 'utf8');
    await retryNtfsOperation(() => safeAppendFile(file, line, { encoding: 'utf8', mode: FILE_MODE, baseDir: meshDir }));
    try { metrics.recordChannelMessage(normChannel); } catch {}

    // Enforce bounded retention if file exceeds configured byte or message cap
    const maxBytes = parsePositiveIntConfig(options.maxBytes, 'INTERCOM_CHANNEL_MAX_BYTES', DEFAULT_CHANNEL_MAX_BYTES);
    const maxMessages = parsePositiveIntConfig(options.maxMessages, 'INTERCOM_CHANNEL_MAX_MESSAGES', DEFAULT_CHANNEL_MAX_MESSAGES);
    try {
      const st = await fs.promises.stat(file);
      let currentCount = null;
      if (migratedCount !== null) {
        currentCount = migratedCount + 1;
      } else if (
        prevCached &&
        prevCached.size + lineBytes === st.size &&
        (typeof st.ino !== 'number' || !Number.isFinite(st.ino) || prevCached.ino === st.ino)
      ) {
        currentCount = prevCached.total + 1;
      } else if (st.size === lineBytes) {
        currentCount = 1;
      } else if (st.size <= maxBytes) {
        const buf = await retryNtfsOperation(() => safeReadFile(file, null, { baseDir: meshDir }));
        currentCount = summarizeJsonlBuffer(buf).total;
      }

      const needsTrim = st.size > maxBytes
        || (currentCount !== null && currentCount > maxMessages)
        || options.maxAgeMs !== undefined;

      if (needsTrim) {
        const raw = await retryNtfsOperation(() => safeReadFile(file, 'utf8', { baseDir: meshDir }));
        const all = parseChannelLogContent(raw);
        const { kept, trimmedCount, serialized } = trimChannelMessages(all, {
          maxMessages,
          maxBytes,
          maxAgeMs: options.maxAgeMs,
          lowWaterRatio: options.lowWaterRatio
        });
        if (trimmedCount > 0) {
          await atomicWriteFile(file, serialized, { baseDir: meshDir });
          try { metrics.recordChannelTrim(normChannel, trimmedCount); } catch {}
          const trimmedSt = await fs.promises.stat(file);
          const lastTs = kept.length > 0 ? (kept[kept.length - 1].timestamp || null) : null;
          channelMetadataCache.set(cacheKey, buildChannelMetadataCacheEntry(trimmedSt, { total: kept.length, lastTimestamp: lastTs }));
        } else {
          const lastTs = all.length > 0 ? (all[all.length - 1].timestamp || null) : msgObj.timestamp;
          channelMetadataCache.set(cacheKey, buildChannelMetadataCacheEntry(st, { total: all.length, lastTimestamp: lastTs }));
        }
      } else if (currentCount !== null) {
        channelMetadataCache.set(cacheKey, buildChannelMetadataCacheEntry(st, { total: currentCount, lastTimestamp: msgObj.timestamp }));
      } else {
        invalidateChannelMetadataCache(file);
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      invalidateChannelMetadataCache(file);
    }

    invalidateChannelMetadataCache(legacyFile);
    return msgObj;
  }, { ttlMs: 3000, timeoutMs: 10000, meshDir, renew: true });
}

function createReverseJsonlTailCollector(limit, sinceMs, beforeMs) {
  const collectedReversed = [];
  let carryBuf = Buffer.alloc(0);
  let fallbackToFullParse = false;
  let stoppedBySince = false;
  let sawAnyNonEmptyLine = false;

  const processLineBuf = (lineBuf) => {
    let s = 0;
    let e = lineBuf.length - 1;
    // Strip UTF-8 BOM if present at start of first line
    if (lineBuf.length >= 3 && lineBuf[0] === 0xef && lineBuf[1] === 0xbb && lineBuf[2] === 0xbf) {
      s = 3;
    }
    while (s <= e && isAsciiWhitespaceByte(lineBuf[s])) s++;
    while (e >= s && isAsciiWhitespaceByte(lineBuf[e])) e--;
    if (s > e) return true;

    const firstByte = lineBuf[s];
    const lastByte = lineBuf[e];
    if (!sawAnyNonEmptyLine) {
      sawAnyNonEmptyLine = true;
      if (firstByte === 0x5b /* '[' */ || (lastByte === 0x5d /* ']' */ && firstByte !== 0x7b /* '{' */)) {
        fallbackToFullParse = true;
        return false;
      }
    } else if (firstByte === 0x5b /* '[' */) {
      fallbackToFullParse = true;
      return false;
    }

    const lineStr = lineBuf.toString('utf8', s, e + 1);
    let obj;
    try {
      obj = JSON.parse(lineStr);
    } catch {
      return true;
    }
    if (!obj || typeof obj !== 'object') return true;
    if (Array.isArray(obj)) {
      fallbackToFullParse = true;
      return false;
    }

    if (beforeMs !== null) {
      const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
      if (!Number.isFinite(ts) || ts >= beforeMs) {
        return true;
      }
    }

    if (sinceMs !== null) {
      const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
      if (!Number.isFinite(ts)) {
        return true;
      }
      if (ts <= sinceMs) {
        stoppedBySince = true;
        return false;
      }
    }

    collectedReversed.push(obj);
    if (collectedReversed.length >= limit) {
      return false;
    }
    return true;
  };

  const onChunk = (chunk, offset) => {
    const combined = carryBuf.length > 0 ? Buffer.concat([chunk, carryBuf]) : chunk;

    if (offset === 0) {
      let idx = 0;
      if (combined.length >= 3 && combined[0] === 0xef && combined[1] === 0xbb && combined[2] === 0xbf) {
        idx = 3;
      }
      while (idx < combined.length && isAsciiWhitespaceByte(combined[idx])) idx++;
      if (idx < combined.length && combined[idx] === 0x5b /* '[' */) {
        fallbackToFullParse = true;
        return false;
      }
    }

    let end = combined.length;
    while (end > 0) {
      const nlIdx = combined.lastIndexOf(0x0a /* '\n' */, end - 1);
      if (nlIdx === -1) {
        if (offset === 0) {
          const lineBuf = combined.subarray(0, end);
          if (!processLineBuf(lineBuf)) return false;
          carryBuf = Buffer.alloc(0);
        } else {
          carryBuf = Buffer.from(combined.subarray(0, end));
        }
        break;
      }
      const lineBuf = combined.subarray(nlIdx + 1, end);
      if (lineBuf.length > 0) {
        if (!processLineBuf(lineBuf)) return false;
      }
      end = nlIdx;
      if (end === 0) {
        carryBuf = Buffer.alloc(0);
      }
    }

    return true;
  };

  return {
    onChunk,
    getResult: () => ({
      messages: collectedReversed.reverse(),
      fallbackToFullParse,
      stoppedBySince
    })
  };
}

function readChannel(channelName, options = {}) {
  const clean = sanitizeName((channelName || 'general').replace(/^#/, ''));
  const meshDir = (options && options.meshDir) || getMeshDir();
  const file = getChannelFile(clean, meshDir);
  const legacyFile = getLegacyChannelFile(clean, meshDir);

  const rawLimit = options && options.limit !== undefined && options.limit !== null ? Number(options.limit) : null;
  const hasPositiveLimit = rawLimit !== null && Number.isFinite(rawLimit) && rawLimit > 0;

  if (hasPositiveLimit) {
    const limit = Math.floor(rawLimit);
    const sinceMs = parseTimestampFilter(options.since);
    const beforeMs = parseTimestampFilter(options.before);
    const collector = createReverseJsonlTailCollector(limit, sinceMs, beforeMs);
    let jsonlMessages = [];
    let fallbackToFullParse = false;
    let stoppedBySince = false;

    try {
      retryNtfsOperationSync(() => safeReadReverseChunksSync(file, collector.onChunk, {
        baseDir: meshDir,
        chunkSize: options.chunkSize
      }));
      const res = collector.getResult();
      jsonlMessages = res.messages;
      fallbackToFullParse = res.fallbackToFullParse;
      stoppedBySince = res.stoppedBySince;
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }

    if (!fallbackToFullParse) {
      if (jsonlMessages.length >= limit || stoppedBySince) {
        return jsonlMessages;
      }
      const legacyMessages = [];
      try {
        const raw = retryNtfsOperationSync(() => safeReadFileSync(legacyFile, 'utf8', { baseDir: meshDir }));
        legacyMessages.push(...parseChannelLogContent(raw));
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
      if (legacyMessages.length === 0) {
        return jsonlMessages;
      }
      return applyChannelPagination([...legacyMessages, ...jsonlMessages], options);
    }
  }

  const messages = [];
  try {
    const raw = retryNtfsOperationSync(() => safeReadFileSync(legacyFile, 'utf8', { baseDir: meshDir }));
    messages.push(...parseChannelLogContent(raw));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  try {
    const raw = retryNtfsOperationSync(() => safeReadFileSync(file, 'utf8', { baseDir: meshDir }));
    messages.push(...parseChannelLogContent(raw));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  return applyChannelPagination(messages, options);
}

async function readChannelAsync(channelName, options = {}) {
  const clean = sanitizeName((channelName || 'general').replace(/^#/, ''));
  const meshDir = (options && options.meshDir) || getMeshDir();
  const channelsDir = path.join(meshDir, 'channels');
  const file = path.join(path.resolve(channelsDir), `${clean}.jsonl`);
  const legacyFile = path.join(path.resolve(channelsDir), `${clean}.json`);

  const rawLimit = options && options.limit !== undefined && options.limit !== null ? Number(options.limit) : null;
  const hasPositiveLimit = rawLimit !== null && Number.isFinite(rawLimit) && rawLimit > 0;

  if (hasPositiveLimit) {
    const limit = Math.floor(rawLimit);
    const sinceMs = parseTimestampFilter(options.since);
    const beforeMs = parseTimestampFilter(options.before);
    const collector = createReverseJsonlTailCollector(limit, sinceMs, beforeMs);
    let jsonlMessages = [];
    let fallbackToFullParse = false;
    let stoppedBySince = false;

    try {
      await retryNtfsOperation(() => safeReadReverseChunks(file, collector.onChunk, {
        baseDir: meshDir,
        chunkSize: options.chunkSize
      }));
      const res = collector.getResult();
      jsonlMessages = res.messages;
      fallbackToFullParse = res.fallbackToFullParse;
      stoppedBySince = res.stoppedBySince;
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }

    if (!fallbackToFullParse) {
      if (jsonlMessages.length >= limit || stoppedBySince) {
        return jsonlMessages;
      }
      const legacyMessages = [];
      try {
        const raw = await retryNtfsOperation(() => safeReadFile(legacyFile, 'utf8', { baseDir: meshDir }));
        legacyMessages.push(...parseChannelLogContent(raw));
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
      if (legacyMessages.length === 0) {
        return jsonlMessages;
      }
      return applyChannelPagination([...legacyMessages, ...jsonlMessages], options);
    }
  }

  const messages = [];
  try {
    const raw = await retryNtfsOperation(() => safeReadFile(legacyFile, 'utf8', { baseDir: meshDir }));
    messages.push(...parseChannelLogContent(raw));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  try {
    const raw = await retryNtfsOperation(() => safeReadFile(file, 'utf8', { baseDir: meshDir }));
    messages.push(...parseChannelLogContent(raw));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  return applyChannelPagination(messages, options);
}

function clearChannel(channelName, options = {}) {
  const clean = sanitizeName((channelName || 'general').replace(/^#/, ''));
  const meshDir = (options && options.meshDir) || getMeshDir();
  const file = getChannelFile(clean, meshDir);
  const legacyFile = getLegacyChannelFile(clean, meshDir);
  assertNoSymlinkPathSync(file, meshDir);
  assertNoSymlinkPathSync(legacyFile, meshDir);
  if (!fs.existsSync(file) && !fs.existsSync(legacyFile)) return true;
  const lockKey = `channel_${clean.replace(/[^a-zA-Z0-9_\-]/g, '_')}`;

  return withLockSync(lockKey, () => {
    let ok = true;
    for (const target of [file, legacyFile]) {
      invalidateChannelMetadataCache(target);
      assertNoSymlinkPathSync(target, meshDir);
      try {
        retryNtfsOperationSync(() => safeUnlinkSync(target, { baseDir: meshDir }));
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if (!err || err.code !== 'ENOENT') {
          ok = false;
        }
      }
    }
    return ok;
  }, { meshDir });
}

const DEFAULT_CHANNEL_SCAN_CONCURRENCY = 4;

function summarizeChannelFileSync(fullPath, isJsonl, meshDir) {
  assertNoSymlinkPathSync(fullPath, meshDir);
  const st = fs.lstatSync(fullPath);
  if (st.isSymbolicLink()) {
    throw new SecurityError(`Symlink rejected in mesh path: "${fullPath}"`);
  }
  if (!st.isFile()) {
    return null;
  }
  const cacheKey = path.resolve(fullPath);
  const cached = channelMetadataCache.get(cacheKey);
  if (isChannelMetadataCacheValid(cached, st)) {
    return {
      bytes: st.size,
      total: cached.total,
      lastTimestamp: cached.lastTimestamp,
      cacheHit: true
    };
  }

  let fileMeta;
  if (isJsonl) {
    const buf = safeReadFileSync(fullPath, null, { baseDir: meshDir });
    fileMeta = summarizeJsonlBuffer(buf);
  } else {
    const raw = safeReadFileSync(fullPath, 'utf8', { baseDir: meshDir });
    const parsed = parseChannelLogContent(raw);
    fileMeta = {
      total: parsed.length,
      lastTimestamp: parsed.length > 0 ? (parsed[parsed.length - 1].timestamp || null) : null
    };
  }

  channelMetadataCache.set(cacheKey, buildChannelMetadataCacheEntry(st, fileMeta));
  return {
    bytes: st.size,
    total: fileMeta.total,
    lastTimestamp: fileMeta.lastTimestamp,
    cacheHit: false
  };
}

async function summarizeChannelFileAsync(fullPath, isJsonl, meshDir) {
  await assertNoSymlinkPath(fullPath, meshDir);
  const st = await fs.promises.lstat(fullPath);
  if (st.isSymbolicLink()) {
    throw new SecurityError(`Symlink rejected in mesh path: "${fullPath}"`);
  }
  if (!st.isFile()) {
    return null;
  }
  const cacheKey = path.resolve(fullPath);
  const cached = channelMetadataCache.get(cacheKey);
  if (isChannelMetadataCacheValid(cached, st)) {
    return {
      bytes: st.size,
      total: cached.total,
      lastTimestamp: cached.lastTimestamp,
      cacheHit: true
    };
  }

  let fileMeta;
  if (isJsonl) {
    const buf = await safeReadFile(fullPath, null, { baseDir: meshDir });
    fileMeta = summarizeJsonlBuffer(buf);
  } else {
    const raw = await safeReadFile(fullPath, 'utf8', { baseDir: meshDir });
    const parsed = parseChannelLogContent(raw);
    fileMeta = {
      total: parsed.length,
      lastTimestamp: parsed.length > 0 ? (parsed[parsed.length - 1].timestamp || null) : null
    };
  }

  channelMetadataCache.set(cacheKey, buildChannelMetadataCacheEntry(st, fileMeta));
  return {
    bytes: st.size,
    total: fileMeta.total,
    lastTimestamp: fileMeta.lastTimestamp,
    cacheHit: false
  };
}

function listChannels(options = {}) {
  const meshDir = (options && options.meshDir) || getMeshDir();
  const includeMessages = Boolean(options && options.includeMessages);
  const channelsDir = path.join(meshDir, 'channels');
  try {
    const files = safeReaddirSync(channelsDir, { baseDir: meshDir });
    const channelMap = new Map();
    for (const f of files) {
      if (f.startsWith('.tmp') || f.endsWith('.tmp')) continue;
      if (f.endsWith('.jsonl')) {
        const clean = f.slice(0, -6);
        channelMap.set(clean, { ...(channelMap.get(clean) || {}), jsonl: f });
      } else if (f.endsWith('.json')) {
        const clean = f.slice(0, -5);
        channelMap.set(clean, { ...(channelMap.get(clean) || {}), json: f });
      }
    }

    const result = [];
    for (const [clean, entry] of channelMap.entries()) {
      const name = '#' + clean;
      let bytes = 0;

      if (includeMessages) {
        const messages = [];
        for (const fname of [entry.json, entry.jsonl].filter(Boolean)) {
          const fullPath = path.join(channelsDir, fname);
          try {
            assertNoSymlinkPathSync(fullPath, meshDir);
            bytes += fs.statSync(fullPath).size;
            const raw = safeReadFileSync(fullPath, 'utf8', { baseDir: meshDir });
            messages.push(...parseChannelLogContent(raw));
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
        }
        const lastTimestamp = messages.length > 0 ? (messages[messages.length - 1].timestamp || null) : null;
        result.push({
          name,
          total: messages.length,
          bytes,
          lastTimestamp,
          messages
        });
      } else {
        let total = 0;
        let lastTimestamp = null;
        for (const fname of [entry.json, entry.jsonl].filter(Boolean)) {
          const fullPath = path.join(channelsDir, fname);
          const isJsonl = fname.endsWith('.jsonl');
          try {
            const meta = summarizeChannelFileSync(fullPath, isJsonl, meshDir);
            if (!meta) continue;
            bytes += meta.bytes;
            total += meta.total;
            if (meta.total > 0) {
              lastTimestamp = meta.lastTimestamp;
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
        }
        result.push({
          name,
          total,
          bytes,
          lastTimestamp
        });
      }
    }
    return result;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return [];
  }
}

async function listChannelsAsync(options = {}) {
  const meshDir = (options && options.meshDir) || getMeshDir();
  const includeMessages = Boolean(options && options.includeMessages);
  const channelsDir = path.join(meshDir, 'channels');
  let files;
  try {
    files = await safeReaddir(channelsDir, { baseDir: meshDir });
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return [];
  }

  const channelMap = new Map();
  for (const f of files) {
    if (f.startsWith('.tmp') || f.endsWith('.tmp')) continue;
    if (f.endsWith('.jsonl')) {
      const clean = f.slice(0, -6);
      channelMap.set(clean, { ...(channelMap.get(clean) || {}), jsonl: f });
    } else if (f.endsWith('.json')) {
      const clean = f.slice(0, -5);
      channelMap.set(clean, { ...(channelMap.get(clean) || {}), json: f });
    }
  }

  const entries = Array.from(channelMap.entries());
  if (entries.length === 0) {
    return [];
  }

  const rawConcurrency = options && options.concurrency !== undefined
    ? options.concurrency
    : process.env.INTERCOM_CHANNEL_SCAN_CONCURRENCY;
  const parsedConcurrency = Number(rawConcurrency);
  const concurrency = (Number.isFinite(parsedConcurrency) && parsedConcurrency > 0)
    ? Math.max(1, Math.min(64, Math.floor(parsedConcurrency)))
    : DEFAULT_CHANNEL_SCAN_CONCURRENCY;

  const results = new Array(entries.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, entries.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= entries.length) break;

      const [clean, entry] = entries[idx];
      const name = '#' + clean;
      let bytes = 0;

      if (includeMessages) {
        const messages = [];
        for (const fname of [entry.json, entry.jsonl].filter(Boolean)) {
          const fullPath = path.join(channelsDir, fname);
          try {
            await assertNoSymlinkPath(fullPath, meshDir);
            const st = await fs.promises.stat(fullPath);
            bytes += st.size;
            const raw = await safeReadFile(fullPath, 'utf8', { baseDir: meshDir });
            messages.push(...parseChannelLogContent(raw));
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
        const lastTimestamp = messages.length > 0 ? (messages[messages.length - 1].timestamp || null) : null;
        results[idx] = {
          name,
          total: messages.length,
          bytes,
          lastTimestamp,
          messages
        };
      } else {
        let total = 0;
        let lastTimestamp = null;
        let didDiskRead = false;
        for (const fname of [entry.json, entry.jsonl].filter(Boolean)) {
          const fullPath = path.join(channelsDir, fname);
          const isJsonl = fname.endsWith('.jsonl');
          try {
            const meta = await summarizeChannelFileAsync(fullPath, isJsonl, meshDir);
            if (!meta) continue;
            bytes += meta.bytes;
            total += meta.total;
            if (meta.total > 0) {
              lastTimestamp = meta.lastTimestamp;
            }
            if (!meta.cacheHit) {
              didDiskRead = true;
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
        }
        results[idx] = {
          name,
          total,
          bytes,
          lastTimestamp
        };
        if (didDiskRead) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    }
  });

  await Promise.all(workers);
  return results;
}

const DEFAULT_BROADCAST_CONCURRENCY = 16;

async function broadcastToAgents(from, targets, message, customDispatcher, options = {}) {
  let targetList = [];
  if (targets === 'all') {
    const mailboxes = await listActiveMailboxes({ mode: 'names' });
    targetList = mailboxes.map(m => m.name);
  } else if (typeof targets === 'string') {
    targetList = targets.split(',').map(t => t.trim()).filter(Boolean);
  } else if (Array.isArray(targets)) {
    targetList = targets;
  }

  if (targetList.length === 0) {
    return [];
  }

  const rawConcurrency = options && options.concurrency !== undefined
    ? options.concurrency
    : process.env.INTERCOM_BROADCAST_CONCURRENCY;
  const parsedConcurrency = Number(rawConcurrency);
  const concurrency = (Number.isInteger(parsedConcurrency) && parsedConcurrency > 0)
    ? parsedConcurrency
    : DEFAULT_BROADCAST_CONCURRENCY;

  const results = new Array(targetList.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, targetList.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= targetList.length) break;
      const t = targetList[idx];
      if (typeof customDispatcher === 'function') {
        results[idx] = await customDispatcher(from, t, message);
      } else {
        const env = MessageEnvelope.create({
          sender: from,
          recipient: t,
          type: 'task_dispatch',
          payload: { message }
        });
        results[idx] = await writeMessage(t, env);
      }
    }
  });

  await Promise.all(workers);
  return results;
}

// ============================================================================
// #70: Peer Liveness Heartbeat Registry
// ============================================================================

class HeartbeatRegistry {
  constructor(meshDir = getMeshDir()) {
    this.meshDir = meshDir || getMeshDir();
    this.heartbeatDir = path.join(this.meshDir, 'heartbeats');
    assertNoSymlinkPathSync(this.heartbeatDir, this.meshDir);
    try {
      safeMkdirSync(this.heartbeatDir, { recursive: true, mode: DIR_MODE, baseDir: this.meshDir });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  touchHeartbeat(agent, metadata = {}) {
    const clean = validateAgentName(agent);
    const epochMs = Date.now();
    const record = {
      agent: clean,
      epochMs,
      timestamp: new Date(epochMs).toISOString(),
      pid: metadata.pid || process.pid,
      status: metadata.status || 'online',
      role: metadata.role || 'worker',
      capabilities: metadata.capabilities || []
    };

    const filePath = resolveSafePath(this.heartbeatDir, `${clean}.json`);
    return withLockSync(`heartbeat_${clean}`, () => {
      atomicWriteFileSync(filePath, JSON.stringify(record, null, 2), { baseDir: this.meshDir });
      return record;
    }, { meshDir: this.meshDir });
  }

  writeHeartbeat(agent, metadata = {}) {
    return this.touchHeartbeat(agent, metadata);
  }

  getPeerStatus(agent, ttlMs = 30000, options = {}) {
    const clean = validateAgentName(agent);
    const effectiveTtl = ttlMs ?? 30000;
    const filePath = resolveSafePath(this.heartbeatDir, `${clean}.json`);
    assertNoSymlinkPathSync(filePath, this.meshDir);
    if (!fs.existsSync(filePath)) {
      return { status: 'unknown', online: false };
    }

    try {
      const record = JSON.parse(safeReadFileSync(filePath, 'utf8', { baseDir: this.meshDir }));
      const ageMs = Date.now() - record.epochMs;
      let isOnline = ageMs <= effectiveTtl;
      let status = isOnline ? record.status : 'stale';

      if (options.checkPid && isOnline && record.pid) {
        try {
          process.kill(record.pid, 0);
        } catch (e) {
          if (e.code === 'ESRCH') {
            isOnline = false;
            status = 'DEAD_PID';
          }
        }
      }

      return {
        ...record,
        ageMs,
        online: isOnline,
        status
      };
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      return { status: 'error', online: false };
    }
  }

  listLivePeers(ttlMs = 30000, options = {}) {
    assertNoSymlinkPathSync(this.heartbeatDir, this.meshDir);
    if (!fs.existsSync(this.heartbeatDir)) return [];
    const files = fs.readdirSync(this.heartbeatDir).filter((f) => f.endsWith('.json') && !f.startsWith('.tmp'));
    const live = [];

    for (const f of files) {
      try {
        const agent = f.replace(/\.json$/, '');
        const st = this.getPeerStatus(agent, ttlMs, options);
        if (st.online) {
          live.push(st);
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        continue;
      }
    }
    return live;
  }

  evictStalePeers(ttlMs = 60000, options = {}) {
    assertNoSymlinkPathSync(this.heartbeatDir, this.meshDir);
    if (!fs.existsSync(this.heartbeatDir)) return [];
    const effectiveTtl = ttlMs ?? 60000;
    const files = fs.readdirSync(this.heartbeatDir).filter((f) => f.endsWith('.json') && !f.startsWith('.tmp'));
    const evicted = [];

    for (const f of files) {
      const filePath = path.join(this.heartbeatDir, f);
      try {
        const record = JSON.parse(safeReadFileSync(filePath, 'utf8', { baseDir: this.meshDir }));
        const ageMs = Date.now() - record.epochMs;
        let dead = ageMs > effectiveTtl;

        if (options.checkPid && !dead && record.pid) {
          try {
            process.kill(record.pid, 0);
          } catch (e) {
            if (e.code === 'ESRCH') dead = true;
          }
        }

        if (dead) {
          try {
            safeUnlinkSync(filePath, { baseDir: this.meshDir });
          } catch (unlinkErr) {
            if (unlinkErr instanceof SecurityError) throw unlinkErr;
            if (!unlinkErr || unlinkErr.code !== 'ENOENT') continue;
          }
          evicted.push(record.agent);
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }
    return evicted;
  }
}

// ============================================================================
// #66: Zero-Loss Transactional Cross-Agent Handoff
// ============================================================================

const MAX_ACTIVE_HANDOFFS = 500;
const TERMINAL_HANDOFF_STATES = new Set(['COMPLETED', 'REJECTED', 'TIMED_OUT']);

class HandoffCoordinator {
  constructor(meshDir = getMeshDir()) {
    this.meshDir = meshDir || getMeshDir();
    this.handoffsDir = path.join(this.meshDir, 'handoffs');
    if (!fs.existsSync(this.handoffsDir)) {
      try { safeMkdirSync(this.handoffsDir, { recursive: true, mode: DIR_MODE, baseDir: this.meshDir }); } catch {}
    }
    this.activeHandoffs = new Map();
  }

  _trackHandoff(cleanId, record) {
    if (TERMINAL_HANDOFF_STATES.has(record.status)) {
      this.activeHandoffs.delete(cleanId);
      return;
    }
    if (this.activeHandoffs.has(cleanId)) {
      this.activeHandoffs.delete(cleanId);
    } else if (this.activeHandoffs.size >= MAX_ACTIVE_HANDOFFS) {
      const oldestKey = this.activeHandoffs.keys().next().value;
      if (oldestKey !== undefined) {
        this.activeHandoffs.delete(oldestKey);
      }
    }
    this.activeHandoffs.set(cleanId, record);
  }

  _readFreshHandoffSync(cleanId) {
    try {
      const handoffPath = resolveSafePath(this.handoffsDir, `${cleanId}.json`);
      if (fs.existsSync(handoffPath)) {
        const raw = retryNtfsOperationSync(() => safeReadFileSync(handoffPath, 'utf8', { baseDir: this.meshDir }));
        const parsed = JSON.parse(raw);
        this._trackHandoff(cleanId, parsed);
        return parsed;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
    return null;
  }

  async _writeHandoffAsync(cleanId, record) {
    this._trackHandoff(cleanId, record);
    const handoffPath = resolveSafePath(this.handoffsDir, `${cleanId}.json`);
    await atomicWriteFile(handoffPath, JSON.stringify(record, null, 2), { baseDir: this.meshDir });
  }

  async initiateHandoff(senderOrOptions, recipientArg, taskIdArg, contextArg = {}, timeoutMsArg = 5000) {
    let sender, recipient, taskId, context, timeoutMs;
    if (senderOrOptions && typeof senderOrOptions === 'object') {
      sender = senderOrOptions.sender;
      recipient = senderOrOptions.recipient;
      taskId = senderOrOptions.taskId;
      context = senderOrOptions.context || {};
      timeoutMs = senderOrOptions.timeoutMs || 5000;
    } else {
      sender = senderOrOptions;
      recipient = recipientArg;
      taskId = taskIdArg;
      context = contextArg || {};
      timeoutMs = timeoutMsArg || 5000;
    }

    if (!sender || !recipient || !taskId) {
      throw new Error('sender, recipient, and taskId are required for handoff');
    }

    const cleanSender = validateAgentName(sender);
    const cleanRecipient = validateAgentName(recipient);
    const handoffId = `hnd_${crypto.randomUUID().slice(0, 12)}`;
    const now = Date.now();

    const record = {
      handoffId,
      sender: cleanSender,
      recipient: cleanRecipient,
      taskId,
      status: 'INITIATED',
      context,
      timeoutMs,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + timeoutMs).toISOString()
    };

    await withLock(`handoff_${handoffId}`, async () => {
      await this._writeHandoffAsync(handoffId, record);
    }, { meshDir: this.meshDir });

    // Dispatch handoff request message to recipient inbox in this.meshDir
    await writeMessage(cleanRecipient, {
      sender: cleanSender,
      type: 'task_dispatch',
      priority: 'HIGH',
      payload: {
        action: 'handoff_request',
        handoffId,
        sender: cleanSender,
        taskId,
        context
      }
    }, { meshDir: this.meshDir });

    return record;
  }

  async _assertNotExpired(cleanId, handoffId, current) {
    if (!current || !current.expiresAt) return;
    const expiresMs = Date.parse(current.expiresAt);
    if (Number.isFinite(expiresMs) && Date.now() > expiresMs) {
      current.status = 'TIMED_OUT';
      await this._writeHandoffAsync(cleanId, current);
      throw new Error(`Handoff '${handoffId}' has expired`);
    }
  }

  async confirmHandoff(handoffId, recipient, metadata = {}) {
    const cleanRecipient = validateAgentName(recipient);
    const cleanId = validateAgentName(handoffId);

    const record = await withLock(`handoff_${cleanId}`, async () => {
      const current = this._readFreshHandoffSync(cleanId);
      if (!current) throw new Error(`Handoff '${handoffId}' not found`);
      if (current.recipient !== cleanRecipient) {
        throw new Error(`Unauthorized recipient '${cleanRecipient}' cannot confirm handoff assigned to '${current.recipient}'`);
      }
      if (current.status !== 'INITIATED') {
        throw new Error(`Cannot confirm handoff in status '${current.status}'`);
      }

      await this._assertNotExpired(cleanId, handoffId, current);

      current.status = 'CONFIRMED';
      current.confirmedAt = new Date().toISOString();
      current.recipientMetadata = metadata;
      await this._writeHandoffAsync(cleanId, current);
      return current;
    }, { meshDir: this.meshDir });

    // Send confirmation ACK to sender in this.meshDir
    await writeMessage(record.sender, {
      sender: cleanRecipient,
      type: 'ack',
      priority: 'HIGH',
      payload: {
        action: 'handoff_ack',
        handoffId,
        status: 'CONFIRMED',
        recipient: cleanRecipient
      }
    }, { meshDir: this.meshDir });

    return record;
  }

  async rejectHandoff(handoffId, recipient, reason = 'Worker capacity exceeded') {
    const cleanRecipient = validateAgentName(recipient);
    const cleanId = validateAgentName(handoffId);

    const record = await withLock(`handoff_${cleanId}`, async () => {
      const current = this._readFreshHandoffSync(cleanId);
      if (!current) throw new Error(`Handoff '${handoffId}' not found`);
      if (current.recipient !== cleanRecipient) {
        throw new Error(`Unauthorized recipient '${cleanRecipient}' cannot reject handoff assigned to '${current.recipient}'`);
      }
      if (current.status !== 'INITIATED') {
        throw new Error(`Cannot reject handoff in status '${current.status}'`);
      }

      await this._assertNotExpired(cleanId, handoffId, current);

      current.status = 'REJECTED';
      current.rejectedAt = new Date().toISOString();
      current.rejectReason = reason;
      await this._writeHandoffAsync(cleanId, current);
      return current;
    }, { meshDir: this.meshDir });

    // Send rejection notice to sender in this.meshDir so sender retains ownership
    await writeMessage(record.sender, {
      sender: cleanRecipient,
      type: 'task_response',
      priority: 'HIGH',
      payload: {
        action: 'handoff_nack',
        handoffId,
        status: 'REJECTED',
        reason,
        recipient: cleanRecipient
      }
    }, { meshDir: this.meshDir });

    return record;
  }

  completeHandoff(handoffId, sender, result = {}) {
    const cleanSender = validateAgentName(sender);
    const cleanId = validateAgentName(handoffId);

    return withLockSync(`handoff_${cleanId}`, () => {
      const record = this._readFreshHandoffSync(cleanId);
      if (!record) throw new Error(`Handoff '${handoffId}' not found`);
      if (record.sender !== cleanSender) {
        throw new Error(`Unauthorized sender '${cleanSender}' cannot complete handoff owned by '${record.sender}'`);
      }
      if (record.status !== 'CONFIRMED') {
        throw new Error(`Cannot complete unconfirmed handoff in status '${record.status}'`);
      }

      record.status = 'COMPLETED';
      record.completedAt = new Date().toISOString();
      record.result = result;
      this._saveHandoffUnlocked(cleanId, record);
      return record;
    }, { meshDir: this.meshDir });
  }

  getHandoff(handoffId) {
    if (typeof handoffId !== 'string' || !handoffId.trim()) return null;
    try {
      const cleanId = validateAgentName(handoffId);
      return this._readFreshHandoffSync(cleanId);
    } catch {
      return null;
    }
  }

  _saveHandoffUnlocked(cleanId, record) {
    this._trackHandoff(cleanId, record);
    const handoffPath = resolveSafePath(this.handoffsDir, `${cleanId}.json`);
    atomicWriteFileSync(handoffPath, JSON.stringify(record, null, 2), { baseDir: this.meshDir });
  }

  saveHandoff(record) {
    if (!record || !record.handoffId) return;
    const cleanId = validateAgentName(record.handoffId);
    withLockSync(`handoff_${cleanId}`, () => {
      this._saveHandoffUnlocked(cleanId, record);
    }, { meshDir: this.meshDir });
  }
}

module.exports = {
  // Core Interface Contracts
  writeMessage,
  writeMessageSync,
  writeMessagesBatch,
  writeMessagesBatchSync,
  migrateLegacyMailboxSync,
  migrateLegacyMailboxAsync,
  compactMailboxes,
  readInbox,
  readInboxAsync,
  readInboxSync,
  readInboxMessageAsync,
  readInboxMessageSync,
  ackMessage,
  registerPostAckHook,
  unregisterPostAckHook,
  recordAckTombstone,
  recordAckTombstones,
  recordAckTombstonesSync,
  readAckTombstones,
  readAckTombstonesSync,
  isMessageTombstoned,
  isMessageTombstonedSync,
  pruneAckTombstones,
  pruneAckTombstonesSync,
  DEFAULT_TOMBSTONE_TTL_MS,
  MAX_TOMBSTONE_ENTRIES,
  acquireLock,
  acquireLockSync,
  renewLock,
  releaseLock,
  releaseLockSync,
  withLock,
  withLockAsync: withLock,
  withLockSync,
  sanitizeAgentName,
  validateAgentName,
  validateLegacyAgentName,
  SAFE_IDENTIFIER_REGEX,
  resolveSafePath,
  sanitizeWindowsFilename,
  sanitizeWindowsPath,

  // Milestone 3 Enhancements (#66, #68, #70, #71)
  HandoffCoordinator,
  HeartbeatRegistry,
  pruneExpiredInbox,
  isEnvelopeExpired,
  isEnvelopeRead,
  isSuppressedEnvelope,
  isTerminalEnvelopeStatus,
  ARCHIVABLE_TERMINAL_STATUSES,
  get SubscriptionFilter() {
    return require('./fast-queue').SubscriptionFilter;
  },

  // Resiliency & Helpers
  LruCache,
  clearMeshCache,
  getMeshCacheStats,
  invalidateInboxCache,
  retryNtfsOperation,
  retryNtfsOperationSync,
  atomicWriteFile,
  atomicWriteFileSync,
  updateDiscreteEnvelopeAsync,
  updateDiscreteEnvelopeSync,
  ensureMeshDirs,
  waitForUnread,
  clearInbox,
  clearInboxSync,
  listActiveMailboxes,
  isEphemeralMailboxName,
  EPHEMERAL_MAILBOX_REGEX,
  ENVELOPE_FILENAME_REGEX,
  sleepSyncSafe,
  getInboxDir,

  // Legacy Helpers
  sanitizeName,
  safeWriteJson,
  getInboxFile,
  getLegacyInboxLockKey,
  getChannelFile,
  getLegacyChannelFile,
  DEFAULT_CHANNEL_MAX_MESSAGES,
  DEFAULT_CHANNEL_MAX_BYTES,
  DEFAULT_CHANNEL_LOW_WATER_RATIO,
  DEFAULT_CHANNEL_MAX_AGE_MS,
  writeInbox,
  checkAndMarkRead,
  checkAndMarkReadAsync,
  sendChannelMessage,
  sendChannelMessageAsync,
  readChannel,
  readChannelAsync,
  clearChannel,
  listChannels,
  listChannelsAsync,
  broadcastToAgents,

  // Safe FS Helpers
  DIR_MODE,
  FILE_MODE,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  safeMkdir,
  safeMkdirSync,
  safeLstat,
  safeReaddir,
  safeReaddirSync,
  safeReadFile,
  safeReadFileSync,
  safeReadReverseChunks,
  safeReadReverseChunksSync,
  safeWriteFile,
  safeWriteFileSync,
  safeAppendFile,
  safeAppendFileSync,
  safeRename,
  safeRenameSync,
  safeUnlink,
  safeUnlinkSync,

  // Errors
  SecurityError,
  LockTimeoutError,
  LockLeaseLostError
};
