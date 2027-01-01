// src/bridges/antigravity-bridge.js - Google Antigravity Web UI & Multi-Mailbox Bridge
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getMeshDir } = require('../config');
const {
  retryNtfsOperation,
  retryNtfsOperationSync,
  atomicWriteFile,
  atomicWriteFileSync,
  withLock,
  withLockSync,
  getLegacyInboxLockKey,
  validateAgentName,
  resolveSafePath,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  safeMkdir,
  safeMkdirSync,
  safeReadFile,
  safeReadFileSync,
  DIR_MODE,
  SecurityError,
  ENVELOPE_FILENAME_REGEX,
  isEnvelopeExpired,
  readAckTombstones,
  readAckTombstonesSync
} = require('../core/mesh');
const { metrics, logStructuredError, createErrorLogThrottler } = require('../core/metrics');
const {
  getConversationServiceConfig,
  probeConversationServiceHealth
} = require('./antigravity-conversations');

const agErrorLogThrottler = createErrorLogThrottler();

function recordAntigravityError(event, operation, key, err, { throttle = true } = {}) {
  metrics.recordBackgroundError('antigravity_bridge');
  const fields = {
    subsystem: 'antigravity_bridge',
    event,
    operation,
    err
  };
  if (throttle) {
    agErrorLogThrottler.log(`${event}:${key}`, fields);
  } else {
    logStructuredError(fields);
  }
}

const ANTIGRAVITY_DEFAULT_URL = process.env.ANTIGRAVITY_URL || 'https://127.0.0.1:58055/';

const CACHE_TTL_MS = 60 * 1000;
const OFFLINE_CACHE_TTL_MS = 5000;
const MAX_URL_CACHE_ENTRIES = 64;
const MAX_CONFIG_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB response cap

const configCache = new Map();
const offlineCache = new Map();

// Caches for Antigravity dual mailboxes
const agInboxDirCache = new Map();
const agFileCache = new Map();

/**
 * Custom HTTPS Agent allowing local self-signed dev certificates strictly for loopback Antigravity web UI
 */
const loopbackHttpsAgent = new https.Agent({
  rejectUnauthorized: false
});

function isLoopbackHost(hostname) {
  if (typeof hostname !== 'string') return false;
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  const ipv4Match = host.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    return ipv4Match.slice(1).every((octet) => {
      const n = Number(octet);
      return Number.isInteger(n) && n >= 0 && n <= 255;
    });
  }
  return false;
}

function shouldAllowInsecureLoopbackTls(options = {}) {
  if (options && options.allowInsecureLoopbackTls === true) return true;
  const flag = String(process.env.ANTIGRAVITY_ALLOW_INSECURE_TLS || '').trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

function setBoundedCache(map, key, value, maxEntries = MAX_URL_CACHE_ENTRIES) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

function resetAntigravityConfigCache() {
  configCache.clear();
  offlineCache.clear();
}

/**
 * Fetches Antigravity runtime web UI configuration and dynamic CSRF token
 * @param {object} [options]
 * @param {string} [options.url]
 * @param {number} [options.timeoutMs=3000]
 * @param {boolean} [options.forceRefresh=false]
 * @param {number} [options.maxCacheEntries=64]
 * @param {number} [options.maxResponseBytes=2097152]
 * @returns {Promise<{ online: boolean, csrfToken: string|null, config: object|null, url: string, error?: string }>}
 */
async function getAntigravityConfig(options = {}) {
  const rawUrl = options.url || ANTIGRAVITY_DEFAULT_URL;
  const timeoutMs = options.timeoutMs || 3000;
  const maxCacheEntries = (Number.isFinite(options.maxCacheEntries) && options.maxCacheEntries >= 1)
    ? Math.floor(options.maxCacheEntries)
    : MAX_URL_CACHE_ENTRIES;
  const maxResponseBytes = (Number.isFinite(options.maxResponseBytes) && options.maxResponseBytes >= 1)
    ? Math.floor(options.maxResponseBytes)
    : MAX_CONFIG_RESPONSE_BYTES;
  const now = Date.now();

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch (err) {
    throw new SecurityError(`Invalid URL in getAntigravityConfig: ${err.message}`);
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new SecurityError(
      `Disallowed URL scheme "${parsedUrl.protocol}" in getAntigravityConfig: only http: and https: are permitted`
    );
  }
  if (!isLoopbackHost(parsedUrl.hostname)) {
    throw new SecurityError(
      `SSRF rejected in getAntigravityConfig: host "${parsedUrl.hostname}" is not a loopback address`
    );
  }

  const normalizedUrl = parsedUrl.toString();

  if (!options.forceRefresh) {
    const cached = configCache.get(normalizedUrl);
    if (cached && (now - cached.timestamp < CACHE_TTL_MS)) {
      return {
        online: true,
        csrfToken: cached.config.csrfToken || null,
        config: cached.config,
        url: normalizedUrl
      };
    }

    const offline = offlineCache.get(normalizedUrl);
    if (offline && (now - offline.timestamp < OFFLINE_CACHE_TTL_MS)) {
      return offline.result;
    }
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const recordOffline = (errorMsg) => {
      const offlineRes = {
        online: false,
        csrfToken: null,
        config: null,
        url: normalizedUrl,
        error: errorMsg
      };
      setBoundedCache(offlineCache, normalizedUrl, { timestamp: Date.now(), result: offlineRes }, maxCacheEntries);
      finish(offlineRes);
    };

    try {
      const isHttps = parsedUrl.protocol === 'https:';
      const transport = isHttps ? https : http;
      const defaultPort = isHttps ? 443 : 80;
      const port = parsedUrl.port ? Number(parsedUrl.port) : defaultPort;
      const reqOptions = {
        hostname: parsedUrl.hostname,
        port,
        path: `${parsedUrl.pathname || '/'}${parsedUrl.search || ''}`,
        timeout: timeoutMs,
        headers: {
          'User-Agent': 'intercom-global/2.0.0 (antigravity-bridge)'
        }
      };

      if (isHttps && isLoopbackHost(parsedUrl.hostname) && shouldAllowInsecureLoopbackTls(options)) {
        reqOptions.agent = loopbackHttpsAgent;
      }

      const req = transport.get(reqOptions, (res) => {
        let rawData = '';
        let receivedBytes = 0;
        let truncated = false;

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          receivedBytes += Buffer.byteLength(chunk, 'utf8');
          if (receivedBytes > maxResponseBytes) {
            truncated = true;
            req.destroy();
            recordOffline(`Response exceeded ${maxResponseBytes} byte cap`);
            return;
          }
          rawData += chunk;
        });

        res.on('error', (err) => {
          recordOffline(err.message);
        });

        res.on('end', () => {
          if (truncated || settled) return;
          let extractedConfig = null;
          let csrfToken = null;

          // Pattern 1: window.__APP_CONFIG__ = { ... };
          const appConfigMatch = rawData.match(/window\.__APP_CONFIG__\s*=\s*(\{.*?\});/s);
          if (appConfigMatch) {
            try {
              extractedConfig = JSON.parse(appConfigMatch[1]);
              csrfToken = extractedConfig.csrfToken || null;
            } catch {}
          }

          // Pattern 2: standalone "csrfToken":"..."
          if (!csrfToken) {
            const tokenMatch = rawData.match(/csrfToken["']?\s*[:=]\s*["']([^"']+)["']/i);
            if (tokenMatch) {
              csrfToken = tokenMatch[1];
              if (!extractedConfig) extractedConfig = { csrfToken };
            }
          }

          if (res.statusCode >= 200 && res.statusCode < 400) {
            const configObj = extractedConfig || { csrfToken };
            setBoundedCache(configCache, normalizedUrl, { timestamp: Date.now(), config: configObj }, maxCacheEntries);
            offlineCache.delete(normalizedUrl);

            finish({
              online: true,
              csrfToken: csrfToken || null,
              config: configObj,
              url: normalizedUrl
            });
          } else {
            recordOffline(`HTTP ${res.statusCode}`);
          }
        });
      });

      req.on('timeout', () => {
        req.destroy();
        recordOffline('Connection timeout');
      });

      req.on('error', (err) => {
        recordOffline(err.message);
      });
    } catch (err) {
      recordOffline(err.message);
    }
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Resolves Antigravity's dual mailbox targets paired with their trust root baseDir:
 * 1. options.meshDir or getMeshDir()
 * 2. options.workspaceRoot or Workspace (process.cwd())
 * @param {object} [options]
 * @returns {Array<{ dir: string, baseDir: string }>}
 */
function getDualMailboxTargets(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const targets = [];
  const meshDir = path.resolve(opts.meshDir || getMeshDir());
  targets.push({
    dir: path.join(meshDir, 'inbox', 'antigravity'),
    baseDir: meshDir
  });

  const workspaceRoot = path.resolve(opts.workspaceRoot || process.cwd());
  const workspaceInbox = path.resolve(workspaceRoot, '.agents', 'mesh', 'inbox', 'antigravity');
  if (!targets.some((t) => t.dir === workspaceInbox)) {
    targets.push({
      dir: workspaceInbox,
      baseDir: workspaceRoot
    });
  }

  return targets;
}

/**
 * Resolves Antigravity's dual mailbox directories:
 * 1. options.meshDir or getMeshDir() (<meshDir>/inbox/antigravity/)
 * 2. Workspace (.agents/mesh/inbox/antigravity/)
 * @param {object} [options]
 * @returns {string[]}
 */
function getDualMailboxDirs(options = {}) {
  return getDualMailboxTargets(options).map((t) => t.dir);
}

function shouldProbeLegacyWebView(options = {}) {
  if (options && options.probeWebView === true) return true;
  if (options && options.probeWebView === false) return false;
  if (typeof process.env.ANTIGRAVITY_URL === 'string' && process.env.ANTIGRAVITY_URL.trim()) return true;
  const flag = String(process.env.ANTIGRAVITY_ALLOW_LEGACY_WEBVIEW_PROBE || '').trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

/**
 * Routes a message envelope into Antigravity's dual mailboxes and checks connectivity
 * via the documented ConversationService (never scraping port 58055 HTML by default).
 * @param {object} messageData
 * @param {object} [options]
 * @returns {Promise<{ success: boolean, messageId: string, dualMailboxes: string[], csrfTokenPresent: boolean, webViewOnline: boolean }>}
 */
async function routeMessageToAntigravity(messageData, options = {}) {
  if (!messageData || typeof messageData !== 'object') {
    throw new SecurityError('Invalid messageData: expected non-null object');
  }
  const messageId = messageData.id !== undefined && messageData.id !== null
    ? validateMessageId(String(messageData.id))
    : crypto.randomUUID();
  const epochMs = messageData.epochMs !== undefined ? messageData.epochMs : Date.now();
  if (!Number.isInteger(epochMs) || epochMs < 0) {
    throw new SecurityError(`Invalid epochMs: "${epochMs}" must be a non-negative integer`);
  }
  const timestamp = messageData.timestamp || new Date().toISOString();

  // 1. Prefer documented ConversationService (env-only CSRF); skip legacy 58055 HTML scraping by default
  let agConfig = { online: false, csrfToken: null, config: null, transport: 'mailbox_only' };
  let csCfg = null;
  try {
    csCfg = getConversationServiceConfig();
  } catch {
    csCfg = null;
  }
  if (csCfg && csCfg.configured) {
    const csHealth = await probeConversationServiceHealth({ timeoutMs: 1500 });
    agConfig = {
      online: csHealth.online,
      csrfToken: csHealth.hasCsrfToken ? '[ENV]' : null,
      config: null,
      transport: 'conversation_service'
    };
  } else if (shouldProbeLegacyWebView(options)) {
    const legacy = await getAntigravityConfig({ timeoutMs: 1500 });
    agConfig = { ...legacy, transport: 'legacy_webview' };
  }

  const safeMetadata = {
    ...(messageData.metadata || {}),
    antigravityOnline: agConfig.online,
    antigravityTransport: agConfig.transport
  };
  delete safeMetadata.csrfToken;

  const envelope = {
    id: messageId,
    epochMs,
    timestamp,
    sender: messageData.sender || 'ex-delegate-mcp',
    recipient: 'antigravity',
    type: messageData.type || 'task_dispatch',
    priority: messageData.priority || 'NORMAL',
    payload: messageData.payload || { message: messageData.message || '' },
    metadata: safeMetadata
  };

  const serialized = JSON.stringify(envelope, null, 2);
  const fileName = `${epochMs}_${messageId}.json`;
  const writtenPaths = [];

  // 2. Deliver to Dual Mailboxes (Configured/default mesh & Workspace)
  const targets = getDualMailboxTargets(options);
  for (const { dir, baseDir } of targets) {
    const finalPath = resolveContainedPath(dir, fileName);
    try {
      await atomicWriteFile(finalPath, serialized, { baseDir });
      agFileCache.delete(finalPath);
      agInboxDirCache.delete(dir);
      writtenPaths.push(finalPath);
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      recordAntigravityError('mailbox_write_error', 'routeMessageToAntigravity', finalPath, err, { throttle: false });
      // Continue to next mailbox
    }
  }

  // 3. Deliver to legacy monolithic antigravity.json if exists (locked + atomic)
  try {
    const meshDir = (options && options.meshDir) || getMeshDir();
    const legacyPath = path.join(meshDir, 'antigravity.json');
    if (fs.existsSync(legacyPath)) {
      await withLock(getLegacyInboxLockKey('antigravity'), async () => {
        if (!fs.existsSync(legacyPath)) return;
        const raw = await retryNtfsOperation(() => safeReadFile(legacyPath, 'utf8', { baseDir: meshDir }));
        const list = JSON.parse(raw);
        if (Array.isArray(list)) {
          list.push({
            id: messageId,
            from: envelope.sender,
            message: envelope.payload.message || '',
            timestamp: envelope.timestamp,
            read: false
          });
          await atomicWriteFile(legacyPath, JSON.stringify(list, null, 2), { baseDir: meshDir });
        }
      }, { meshDir });
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    recordAntigravityError('legacy_write_error', 'routeMessageToAntigravity', 'antigravity.json', err, { throttle: false });
  }

  return {
    success: writtenPaths.length > 0,
    messageId,
    dualMailboxes: writtenPaths,
    csrfTokenPresent: Boolean(agConfig.csrfToken),
    webViewOnline: agConfig.online,
    transport: agConfig.transport
  };
}

const TERMINAL_ENVELOPE_STATUSES = new Set(['COMPLETED', 'ACKNOWLEDGED']);
const MAX_AG_FILE_CACHE_ENTRIES = 10000;

function buildFileFingerprint(stat) {
  if (!stat || typeof stat !== 'object') return null;
  return {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino
  };
}

function fingerprintsMatch(a, b) {
  if (!a || !b) return false;
  return (
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.size === b.size &&
    a.ino === b.ino
  );
}

function getCachedEnvelope(filePath, fingerprint) {
  const cached = agFileCache.get(filePath);
  if (cached && fingerprintsMatch(cached.fingerprint, fingerprint)) {
    agFileCache.delete(filePath);
    agFileCache.set(filePath, cached);
    return cached;
  }
  return null;
}

function setCachedEnvelope(filePath, fingerprint, message) {
  if (agFileCache.has(filePath)) {
    agFileCache.delete(filePath);
  } else if (agFileCache.size >= MAX_AG_FILE_CACHE_ENTRIES) {
    const oldest = agFileCache.keys().next().value;
    if (oldest !== undefined) agFileCache.delete(oldest);
  }
  agFileCache.set(filePath, { fingerprint, message });
}

function invalidateCachedEnvelope(dir, filePath) {
  if (filePath) agFileCache.delete(filePath);
  if (dir) agInboxDirCache.delete(dir);
}

function isSuppressedAntigravityEnvelope(msg, now = Date.now()) {
  if (!isPlainObject(msg)) return true;
  if (msg.read === true) return true;
  if (isPlainObject(msg.metadata) && msg.metadata.read === true) return true;
  if (typeof msg.status === 'string' && TERMINAL_ENVELOPE_STATUSES.has(msg.status.trim().toUpperCase())) {
    return true;
  }
  if (isEnvelopeExpired(msg, now)) return true;
  return false;
}

/**
 * Reads all unread discrete messages from Antigravity's dual mailboxes
 * @param {object} [options]
 * @returns {Array<object>}
 */
function readAntigravityInboxSync(options = {}) {
  const targets = getDualMailboxTargets(options);
  const meshDir = path.resolve((options && options.meshDir) || getMeshDir());
  const now = Date.now();
  const tombstones = readAckTombstonesSync('antigravity', {
    meshDir,
    ttlMs: options && options.tombstoneTtlMs
  });
  const suppressedIds = new Set();
  const candidates = [];

  for (const { dir, baseDir } of targets) {
    try {
      assertNoSymlinkPathSync(dir, baseDir);
      let dirStat;
      try {
        dirStat = fs.lstatSync(dir);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          agInboxDirCache.delete(dir);
          continue;
        }
        throw err;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        agInboxDirCache.delete(dir);
        continue;
      }

      const dirFingerprint = buildFileFingerprint(dirStat);
      const cachedDir = agInboxDirCache.get(dir);
      let files;
      if (cachedDir && fingerprintsMatch(cachedDir.fingerprint, dirFingerprint)) {
        files = cachedDir.files;
      } else {
        files = retryNtfsOperationSync(() => fs.readdirSync(dir));
        agInboxDirCache.set(dir, { fingerprint: dirFingerprint, files });
      }

      for (const file of files) {
        if (!file.endsWith('.json') || file.startsWith('.tmp_') || file.startsWith('.')) continue;
        const filePath = path.join(dir, file);
        try {
          assertNoSymlinkPathSync(filePath, baseDir);
          let fileStat;
          try {
            fileStat = fs.lstatSync(filePath);
          } catch (statErr) {
            if (statErr && statErr.code === 'ENOENT') {
              agFileCache.delete(filePath);
              agInboxDirCache.delete(dir);
              continue;
            }
            throw statErr;
          }
          if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
            agFileCache.delete(filePath);
            continue;
          }
          const fileFingerprint = buildFileFingerprint(fileStat);
          const cachedFile = getCachedEnvelope(filePath, fileFingerprint);
          let parsed;
          if (cachedFile) {
            parsed = cachedFile.message;
          } else {
            const content = retryNtfsOperationSync(() => safeReadFileSync(filePath, 'utf8', { baseDir }));
            parsed = JSON.parse(content);
            if (!isPlainObject(parsed)) continue;
            setCachedEnvelope(filePath, fileFingerprint, parsed);
          }
          if (isPlainObject(parsed) && parsed.id) {
            const msgIdStr = String(parsed.id);
            const fileMsgId = extractMessageIdFromFilename(file);
            if ((fileMsgId && tombstones.has(fileMsgId)) || tombstones.has(msgIdStr)) {
              suppressedIds.add(msgIdStr);
              if (fileMsgId) suppressedIds.add(fileMsgId);
              continue;
            }
            if (isSuppressedAntigravityEnvelope(parsed, now)) {
              suppressedIds.add(msgIdStr);
              if (fileMsgId) suppressedIds.add(fileMsgId);
              continue;
            }
            candidates.push({ msgIdStr, fileMsgId, parsed });
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          agFileCache.delete(filePath);
          recordAntigravityError('inbox_file_read_error', 'readAntigravityInboxSync', filePath, err);
        }
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      agInboxDirCache.delete(dir);
      recordAntigravityError('inbox_dir_read_error', 'readAntigravityInboxSync', dir, err);
    }
  }

  const seenIds = new Set();
  const messages = [];
  for (const { msgIdStr, fileMsgId, parsed } of candidates) {
    if (
      suppressedIds.has(msgIdStr) ||
      (fileMsgId && suppressedIds.has(fileMsgId)) ||
      tombstones.has(msgIdStr) ||
      (fileMsgId && tombstones.has(fileMsgId))
    ) {
      continue;
    }
    if (seenIds.has(msgIdStr) || (fileMsgId && seenIds.has(fileMsgId))) {
      continue;
    }
    seenIds.add(msgIdStr);
    if (fileMsgId) seenIds.add(fileMsgId);
    messages.push(parsed);
  }

  messages.sort((a, b) => (a.epochMs || 0) - (b.epochMs || 0));
  return messages;
}

function extractMessageIdFromFilename(filename) {
  if (typeof filename !== 'string' || !filename.endsWith('.json')) return null;
  const sepIdx = filename.indexOf('_');
  if (sepIdx <= 0) return null;
  return filename.slice(sepIdx + 1, -5);
}

/**
 * Pure reconciliation planner shared between syncDualMailboxes (async) and syncDualMailboxesSync (sync).
 * Evaluates asymmetric and mirrored envelopes so both implementations never drift.
 */
function planDualMailboxReconciliation({
  inGlobal,
  inWorkspace,
  globalReadOk,
  globalContent,
  globalParsed,
  workspaceReadOk,
  workspaceContent,
  workspaceParsed,
  tombstones,
  now
}) {
  const globalPayloadId = (isPlainObject(globalParsed) && globalParsed.id !== undefined && globalParsed.id !== null)
    ? String(globalParsed.id)
    : null;
  const workspacePayloadId = (isPlainObject(workspaceParsed) && workspaceParsed.id !== undefined && workspaceParsed.id !== null)
    ? String(workspaceParsed.id)
    : null;

  if ((globalPayloadId && tombstones.has(globalPayloadId)) || (workspacePayloadId && tombstones.has(workspacePayloadId))) {
    return {
      unlinkGlobal: Boolean(inGlobal && globalReadOk),
      unlinkWorkspace: Boolean(inWorkspace && workspaceReadOk),
      reason: 'tombstoned'
    };
  }

  // Case 1: Asymmetric global-only
  if (inGlobal && !inWorkspace) {
    if (!globalReadOk || !isPlainObject(globalParsed)) return { noop: true };
    if (isSuppressedAntigravityEnvelope(globalParsed, now)) {
      // Preserve global expired/read/terminal file (compactMailboxes handles global expired -> DLQ)
      return { noop: true };
    }
    return { copyToWorkspace: globalContent };
  }

  // Case 2: Asymmetric workspace-only
  if (!inGlobal && inWorkspace) {
    if (!workspaceReadOk || !isPlainObject(workspaceParsed)) return { noop: true };
    if (isEnvelopeExpired(workspaceParsed, now)) {
      return { unlinkWorkspace: true, reason: 'expired' };
    }
    if (isSuppressedAntigravityEnvelope(workspaceParsed, now)) {
      return { noop: true };
    }
    return { copyToGlobal: workspaceContent };
  }

  // Case 3: Mirrored in both global and workspace
  if (inGlobal && inWorkspace) {
    const globalExpired = globalReadOk && isPlainObject(globalParsed) && isEnvelopeExpired(globalParsed, now);
    const workspaceExpired = workspaceReadOk && isPlainObject(workspaceParsed) && isEnvelopeExpired(workspaceParsed, now);
    if (globalExpired || workspaceExpired) {
      // Prune expired workspace mirror while preserving global copy for compactMailboxes DLQ archiving
      return { unlinkWorkspace: Boolean(workspaceReadOk), reason: 'expired' };
    }

    const globalSuppressed = globalReadOk && isPlainObject(globalParsed) && isSuppressedAntigravityEnvelope(globalParsed, now);
    const workspaceSuppressed = workspaceReadOk && isPlainObject(workspaceParsed) && isSuppressedAntigravityEnvelope(workspaceParsed, now);

    if (globalSuppressed && !workspaceSuppressed && workspaceReadOk) {
      return { copyToWorkspace: globalContent };
    }
    if (workspaceSuppressed && !globalSuppressed && globalReadOk) {
      return { copyToGlobal: workspaceContent };
    }
  }

  return { noop: true };
}

/**
 * Automatically synchronizes message envelopes between Antigravity's dual mailboxes
 * (global user inbox and local workspace inbox), ensuring bidirectional zero-loss parity
 * while honoring mesh acknowledgement tombstones so acknowledged messages are never resurrected.
 * 
 * @param {object} [options]
 * @returns {Promise<{
 *   syncedCount: number,
 *   copiedToWorkspace: number,
 *   copiedToGlobal: number,
 *   prunedTombstoned: number,
 *   prunedExpired: number,
 *   files: string[]
 * }>}
 */
async function syncDualMailboxes(options = {}) {
  const targets = getDualMailboxTargets(options);
  const report = {
    syncedCount: 0,
    copiedToWorkspace: 0,
    copiedToGlobal: 0,
    prunedTombstoned: 0,
    prunedExpired: 0,
    files: []
  };

  if (targets.length < 2) {
    return report;
  }

  const [globalTarget, workspaceTarget] = targets;
  const { dir: globalDir, baseDir: globalBaseDir } = globalTarget;
  const { dir: workspaceDir, baseDir: workspaceBaseDir } = workspaceTarget;
  const meshDir = path.resolve((options && options.meshDir) || getMeshDir());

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

  return await withLock('antigravity_dual_sync', async (lockHandle) => {
    const now = Date.now();
    const tombstones = await readAckTombstones('antigravity', { meshDir, ttlMs: options && options.tombstoneTtlMs });

    const ensureMailboxDirAsync = async (dir, baseDir) => {
      await assertNoSymlinkPath(dir, baseDir);
      let dirStat = null;
      try {
        dirStat = await fs.promises.lstat(dir);
      } catch (statErr) {
        if (!statErr || statErr.code !== 'ENOENT') throw statErr;
      }
      if (!dirStat) {
        if (lockHandle && lockHandle.leaseLost) return false;
        await safeMkdir(dir, { recursive: true, mode: DIR_MODE, baseDir });
      } else if (dirStat.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected in syncDualMailboxes: "${dir}"`);
      } else if (!dirStat.isDirectory()) {
        throw Object.assign(new Error(`Expected directory at "${dir}"`), { code: 'ENOTDIR' });
      }
      return true;
    };

    try {
      if (!(await ensureMailboxDirAsync(globalDir, globalBaseDir))) return report;
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      recordAntigravityError('sync_dir_prepare_error', 'syncDualMailboxes', globalDir, err);
      return report;
    }

    try {
      if (!(await ensureMailboxDirAsync(workspaceDir, workspaceBaseDir))) return report;
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      recordAntigravityError('sync_dir_prepare_error', 'syncDualMailboxes', workspaceDir, err);
      return report;
    }

    let globalFiles = [];
    let workspaceFiles = [];

    try {
      await assertNoSymlinkPath(globalDir, globalBaseDir);
      const gList = await fs.promises.readdir(globalDir);
      globalFiles = gList.filter(f => ENVELOPE_FILENAME_REGEX.test(f));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      recordAntigravityError('sync_readdir_error', 'syncDualMailboxes', globalDir, err);
      return report;
    }

    try {
      await assertNoSymlinkPath(workspaceDir, workspaceBaseDir);
      const wList = await fs.promises.readdir(workspaceDir);
      workspaceFiles = wList.filter(f => ENVELOPE_FILENAME_REGEX.test(f));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      recordAntigravityError('sync_readdir_error', 'syncDualMailboxes', workspaceDir, err);
      return report;
    }

    const gSet = new Set(globalFiles);
    const wSet = new Set(workspaceFiles);
    const allFiles = new Set([...globalFiles, ...workspaceFiles]);

    const unlinkSafeAsync = async (dir, filePath, baseDir) => {
      await assertNoSymlinkPath(filePath, baseDir);
      let unlinked = false;
      await retryNtfsOperation(async () => {
        await assertNoSymlinkPath(filePath, baseDir);
        let st;
        try {
          st = await fs.promises.lstat(filePath);
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') {
            agFileCache.delete(filePath);
            return;
          }
          throw statErr;
        }
        if (st.isSymbolicLink()) {
          agFileCache.delete(filePath);
          throw new SecurityError(`Symlink rejected during unlink: "${filePath}"`);
        }
        if (!st.isFile()) {
          agFileCache.delete(filePath);
          return;
        }
        try {
          await fs.promises.unlink(filePath);
          unlinked = true;
        } catch (unlinkErr) {
          if (unlinkErr && unlinkErr.code === 'ENOENT') {
            agFileCache.delete(filePath);
            return;
          }
          throw unlinkErr;
        }
      });
      if (unlinked) invalidateCachedEnvelope(dir, filePath);
      return unlinked;
    };

    const readEnvelopeAsync = async (filePath, baseDir) => {
      try {
        await assertNoSymlinkPath(filePath, baseDir);
        let fileStat;
        try {
          fileStat = await fs.promises.lstat(filePath);
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') {
            agFileCache.delete(filePath);
            return { ok: false, content: null, parsed: null };
          }
          throw statErr;
        }
        if (fileStat.isSymbolicLink()) {
          agFileCache.delete(filePath);
          throw new SecurityError(`Symlink rejected in syncDualMailboxes: "${filePath}"`);
        }
        if (!fileStat.isFile()) {
          agFileCache.delete(filePath);
          return { ok: false, content: null, parsed: null };
        }
        const fileFingerprint = buildFileFingerprint(fileStat);
        const cachedFile = getCachedEnvelope(filePath, fileFingerprint);
        if (cachedFile) {
          return { ok: true, content: null, parsed: cachedFile.message };
        }
        const content = await retryNtfsOperation(() => safeReadFile(filePath, 'utf8', { baseDir }));
        const parsed = JSON.parse(content);
        if (isPlainObject(parsed)) {
          setCachedEnvelope(filePath, fileFingerprint, parsed);
        } else {
          agFileCache.delete(filePath);
        }
        return { ok: true, content, parsed };
      } catch (err) {
        if (err instanceof SecurityError) {
          agFileCache.delete(filePath);
          throw err;
        }
        agFileCache.delete(filePath);
        if (err && err.code === 'ENOENT') {
          return { ok: false, content: null, parsed: null };
        }
        recordAntigravityError('sync_envelope_read_error', 'syncDualMailboxes', filePath, err);
        return { ok: false, content: null, parsed: null };
      }
    };

    const readRawEnvelopeAsync = async (filePath, baseDir) => {
      try {
        await assertNoSymlinkPath(filePath, baseDir);
        return await retryNtfsOperation(() => safeReadFile(filePath, 'utf8', { baseDir }));
      } catch (err) {
        if (err instanceof SecurityError) {
          agFileCache.delete(filePath);
          throw err;
        }
        agFileCache.delete(filePath);
        if (err && err.code === 'ENOENT') return null;
        recordAntigravityError('sync_envelope_read_error', 'syncDualMailboxes', filePath, err);
        return null;
      }
    };

    for (const f of allFiles) {
      if (lockHandle && lockHandle.leaseLost) break;

      const inGlobal = gSet.has(f);
      const inWorkspace = wSet.has(f);
      const globalPath = resolveContainedPath(globalDir, f);
      const workspacePath = resolveContainedPath(workspaceDir, f);
      const fileMsgId = extractMessageIdFromFilename(f);

      // Fast path: filename-level tombstone check
      if (fileMsgId && tombstones.has(fileMsgId)) {
        if (inGlobal) {
          if (lockHandle && lockHandle.leaseLost) break;
          try {
            if (await unlinkSafeAsync(globalDir, globalPath, globalBaseDir)) {
              report.prunedTombstoned++;
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            recordAntigravityError('sync_unlink_error', 'syncDualMailboxes', globalPath, err);
          }
        }
        if (inWorkspace) {
          if (lockHandle && lockHandle.leaseLost) break;
          try {
            if (await unlinkSafeAsync(workspaceDir, workspacePath, workspaceBaseDir)) {
              report.prunedTombstoned++;
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            recordAntigravityError('sync_unlink_error', 'syncDualMailboxes', workspacePath, err);
          }
        }
        continue;
      }

      const globalRead = inGlobal
        ? await readEnvelopeAsync(globalPath, globalBaseDir)
        : { ok: false, content: null, parsed: null };
      const workspaceRead = inWorkspace
        ? await readEnvelopeAsync(workspacePath, workspaceBaseDir)
        : { ok: false, content: null, parsed: null };

      const plan = planDualMailboxReconciliation({
        inGlobal,
        inWorkspace,
        globalReadOk: globalRead.ok,
        globalContent: globalRead.content,
        globalParsed: globalRead.parsed,
        workspaceReadOk: workspaceRead.ok,
        workspaceContent: workspaceRead.content,
        workspaceParsed: workspaceRead.parsed,
        tombstones,
        now
      });

      if (plan.noop) continue;

      if (plan.unlinkGlobal) {
        if (lockHandle && lockHandle.leaseLost) break;
        try {
          if (await unlinkSafeAsync(globalDir, globalPath, globalBaseDir)) {
            if (plan.reason === 'tombstoned') report.prunedTombstoned++;
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          recordAntigravityError('sync_unlink_error', 'syncDualMailboxes', globalPath, err);
        }
      }

      if (plan.unlinkWorkspace) {
        if (lockHandle && lockHandle.leaseLost) break;
        try {
          if (await unlinkSafeAsync(workspaceDir, workspacePath, workspaceBaseDir)) {
            if (plan.reason === 'tombstoned') report.prunedTombstoned++;
            else if (plan.reason === 'expired') report.prunedExpired++;
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          recordAntigravityError('sync_unlink_error', 'syncDualMailboxes', workspacePath, err);
        }
      }

      if (plan.copyToWorkspace !== undefined) {
        if (lockHandle && lockHandle.leaseLost) break;
        try {
          let rawToCopy = plan.copyToWorkspace;
          if (rawToCopy === null) {
            rawToCopy = await readRawEnvelopeAsync(globalPath, globalBaseDir);
            if (rawToCopy === null) continue;
          }
          if (lockHandle && lockHandle.leaseLost) break;
          await atomicWriteFile(workspacePath, rawToCopy, { baseDir: workspaceBaseDir });
          invalidateCachedEnvelope(workspaceDir, workspacePath);
          report.copiedToWorkspace++;
          report.syncedCount++;
          report.files.push(f);
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          recordAntigravityError('sync_write_error', 'syncDualMailboxes', workspacePath, err);
        }
      }

      if (plan.copyToGlobal !== undefined) {
        if (lockHandle && lockHandle.leaseLost) break;
        try {
          let rawToCopy = plan.copyToGlobal;
          if (rawToCopy === null) {
            rawToCopy = await readRawEnvelopeAsync(workspacePath, workspaceBaseDir);
            if (rawToCopy === null) continue;
          }
          if (lockHandle && lockHandle.leaseLost) break;
          await atomicWriteFile(globalPath, rawToCopy, { baseDir: globalBaseDir });
          invalidateCachedEnvelope(globalDir, globalPath);
          report.copiedToGlobal++;
          report.syncedCount++;
          report.files.push(f);
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          recordAntigravityError('sync_write_error', 'syncDualMailboxes', globalPath, err);
        }
      }
    }

    if (report.syncedCount > 0 || report.prunedTombstoned > 0 || report.prunedExpired > 0) {
      agInboxDirCache.delete(globalDir);
      agInboxDirCache.delete(workspaceDir);
    }

    return report;
  }, lockOptions);
}

/**
 * Synchronous variant of dual-mailbox synchronization
 */
function syncDualMailboxesSync(options = {}) {
  const targets = getDualMailboxTargets(options);
  const report = {
    syncedCount: 0,
    copiedToWorkspace: 0,
    copiedToGlobal: 0,
    prunedTombstoned: 0,
    prunedExpired: 0,
    files: []
  };

  if (targets.length < 2) return report;
  const [globalTarget, workspaceTarget] = targets;
  const { dir: globalDir, baseDir: globalBaseDir } = globalTarget;
  const { dir: workspaceDir, baseDir: workspaceBaseDir } = workspaceTarget;
  const meshDir = path.resolve((options && options.meshDir) || getMeshDir());

  return withLockSync('antigravity_dual_sync', () => {
    const now = Date.now();
    const tombstones = readAckTombstonesSync('antigravity', { meshDir, ttlMs: options && options.tombstoneTtlMs });

    try {
      assertNoSymlinkPathSync(globalDir, globalBaseDir);
      if (!fs.existsSync(globalDir)) {
        safeMkdirSync(globalDir, { recursive: true, mode: DIR_MODE, baseDir: globalBaseDir });
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      recordAntigravityError('sync_dir_prepare_error', 'syncDualMailboxesSync', globalDir, err);
      return report;
    }

    try {
      assertNoSymlinkPathSync(workspaceDir, workspaceBaseDir);
      if (!fs.existsSync(workspaceDir)) {
        safeMkdirSync(workspaceDir, { recursive: true, mode: DIR_MODE, baseDir: workspaceBaseDir });
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      recordAntigravityError('sync_dir_prepare_error', 'syncDualMailboxesSync', workspaceDir, err);
      return report;
    }

    let globalFiles = [];
    let workspaceFiles = [];

    try {
      assertNoSymlinkPathSync(globalDir, globalBaseDir);
      globalFiles = fs.readdirSync(globalDir).filter(f => ENVELOPE_FILENAME_REGEX.test(f));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      recordAntigravityError('sync_readdir_error', 'syncDualMailboxesSync', globalDir, err);
      return report;
    }
    try {
      assertNoSymlinkPathSync(workspaceDir, workspaceBaseDir);
      workspaceFiles = fs.readdirSync(workspaceDir).filter(f => ENVELOPE_FILENAME_REGEX.test(f));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      recordAntigravityError('sync_readdir_error', 'syncDualMailboxesSync', workspaceDir, err);
      return report;
    }

    const gSet = new Set(globalFiles);
    const wSet = new Set(workspaceFiles);
    const allFiles = new Set([...globalFiles, ...workspaceFiles]);

    const unlinkSafeSync = (dir, filePath, baseDir) => {
      assertNoSymlinkPathSync(filePath, baseDir);
      let unlinked = false;
      retryNtfsOperationSync(() => {
        assertNoSymlinkPathSync(filePath, baseDir);
        let st;
        try {
          st = fs.lstatSync(filePath);
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') {
            agFileCache.delete(filePath);
            return;
          }
          throw statErr;
        }
        if (st.isSymbolicLink()) {
          agFileCache.delete(filePath);
          throw new SecurityError(`Symlink rejected during unlink: "${filePath}"`);
        }
        if (!st.isFile()) {
          agFileCache.delete(filePath);
          return;
        }
        try {
          fs.unlinkSync(filePath);
          unlinked = true;
        } catch (unlinkErr) {
          if (unlinkErr && unlinkErr.code === 'ENOENT') {
            agFileCache.delete(filePath);
            return;
          }
          throw unlinkErr;
        }
      });
      if (unlinked) invalidateCachedEnvelope(dir, filePath);
      return unlinked;
    };

    const readEnvelopeSync = (filePath, baseDir) => {
      try {
        assertNoSymlinkPathSync(filePath, baseDir);
        let fileStat;
        try {
          fileStat = fs.lstatSync(filePath);
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') {
            agFileCache.delete(filePath);
            return { ok: false, content: null, parsed: null };
          }
          throw statErr;
        }
        if (fileStat.isSymbolicLink()) {
          agFileCache.delete(filePath);
          throw new SecurityError(`Symlink rejected in syncDualMailboxesSync: "${filePath}"`);
        }
        if (!fileStat.isFile()) {
          agFileCache.delete(filePath);
          return { ok: false, content: null, parsed: null };
        }
        const fileFingerprint = buildFileFingerprint(fileStat);
        const cachedFile = getCachedEnvelope(filePath, fileFingerprint);
        if (cachedFile) {
          return { ok: true, content: null, parsed: cachedFile.message };
        }
        const content = retryNtfsOperationSync(() => safeReadFileSync(filePath, 'utf8', { baseDir }));
        const parsed = JSON.parse(content);
        if (isPlainObject(parsed)) {
          setCachedEnvelope(filePath, fileFingerprint, parsed);
        } else {
          agFileCache.delete(filePath);
        }
        return { ok: true, content, parsed };
      } catch (err) {
        if (err instanceof SecurityError) {
          agFileCache.delete(filePath);
          throw err;
        }
        agFileCache.delete(filePath);
        if (err && err.code === 'ENOENT') {
          return { ok: false, content: null, parsed: null };
        }
        recordAntigravityError('sync_envelope_read_error', 'syncDualMailboxesSync', filePath, err);
        return { ok: false, content: null, parsed: null };
      }
    };

    const readRawEnvelopeSync = (filePath, baseDir) => {
      try {
        assertNoSymlinkPathSync(filePath, baseDir);
        return retryNtfsOperationSync(() => safeReadFileSync(filePath, 'utf8', { baseDir }));
      } catch (err) {
        if (err instanceof SecurityError) {
          agFileCache.delete(filePath);
          throw err;
        }
        agFileCache.delete(filePath);
        if (err && err.code === 'ENOENT') return null;
        recordAntigravityError('sync_envelope_read_error', 'syncDualMailboxesSync', filePath, err);
        return null;
      }
    };

    for (const f of allFiles) {
      const inGlobal = gSet.has(f);
      const inWorkspace = wSet.has(f);
      const globalPath = resolveContainedPath(globalDir, f);
      const workspacePath = resolveContainedPath(workspaceDir, f);
      const fileMsgId = extractMessageIdFromFilename(f);

      if (fileMsgId && tombstones.has(fileMsgId)) {
        if (inGlobal) {
          try {
            if (unlinkSafeSync(globalDir, globalPath, globalBaseDir)) {
              report.prunedTombstoned++;
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            recordAntigravityError('sync_unlink_error', 'syncDualMailboxesSync', globalPath, err);
          }
        }
        if (inWorkspace) {
          try {
            if (unlinkSafeSync(workspaceDir, workspacePath, workspaceBaseDir)) {
              report.prunedTombstoned++;
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            recordAntigravityError('sync_unlink_error', 'syncDualMailboxesSync', workspacePath, err);
          }
        }
        continue;
      }

      const globalRead = inGlobal
        ? readEnvelopeSync(globalPath, globalBaseDir)
        : { ok: false, content: null, parsed: null };
      const workspaceRead = inWorkspace
        ? readEnvelopeSync(workspacePath, workspaceBaseDir)
        : { ok: false, content: null, parsed: null };

      const plan = planDualMailboxReconciliation({
        inGlobal,
        inWorkspace,
        globalReadOk: globalRead.ok,
        globalContent: globalRead.content,
        globalParsed: globalRead.parsed,
        workspaceReadOk: workspaceRead.ok,
        workspaceContent: workspaceRead.content,
        workspaceParsed: workspaceRead.parsed,
        tombstones,
        now
      });

      if (plan.noop) continue;

      if (plan.unlinkGlobal) {
        try {
          if (unlinkSafeSync(globalDir, globalPath, globalBaseDir)) {
            if (plan.reason === 'tombstoned') report.prunedTombstoned++;
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          recordAntigravityError('sync_unlink_error', 'syncDualMailboxesSync', globalPath, err);
        }
      }

      if (plan.unlinkWorkspace) {
        try {
          if (unlinkSafeSync(workspaceDir, workspacePath, workspaceBaseDir)) {
            if (plan.reason === 'tombstoned') report.prunedTombstoned++;
            else if (plan.reason === 'expired') report.prunedExpired++;
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          recordAntigravityError('sync_unlink_error', 'syncDualMailboxesSync', workspacePath, err);
        }
      }

      if (plan.copyToWorkspace !== undefined) {
        try {
          let rawToCopy = plan.copyToWorkspace;
          if (rawToCopy === null) {
            rawToCopy = readRawEnvelopeSync(globalPath, globalBaseDir);
            if (rawToCopy === null) continue;
          }
          atomicWriteFileSync(workspacePath, rawToCopy, { baseDir: workspaceBaseDir });
          invalidateCachedEnvelope(workspaceDir, workspacePath);
          report.copiedToWorkspace++;
          report.syncedCount++;
          report.files.push(f);
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          recordAntigravityError('sync_write_error', 'syncDualMailboxesSync', workspacePath, err);
        }
      }

      if (plan.copyToGlobal !== undefined) {
        try {
          let rawToCopy = plan.copyToGlobal;
          if (rawToCopy === null) {
            rawToCopy = readRawEnvelopeSync(workspacePath, workspaceBaseDir);
            if (rawToCopy === null) continue;
          }
          atomicWriteFileSync(globalPath, rawToCopy, { baseDir: globalBaseDir });
          invalidateCachedEnvelope(globalDir, globalPath);
          report.copiedToGlobal++;
          report.syncedCount++;
          report.files.push(f);
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          recordAntigravityError('sync_write_error', 'syncDualMailboxesSync', globalPath, err);
        }
      }
    }

    if (report.syncedCount > 0 || report.prunedTombstoned > 0 || report.prunedExpired > 0) {
      agInboxDirCache.delete(globalDir);
      agInboxDirCache.delete(workspaceDir);
    }

    return report;
  }, { meshDir });
}

/**
 * Starts a background periodic auto-sync daemon with overlap guard
 * @param {number} [intervalMs=5000]
 * @param {object} [options]
 * @returns {{ stop: Function }}
 */
function startAutoSyncDaemon(intervalMs = 5000, options = {}) {
  const syncFn = options && typeof options.syncFn === 'function'
    ? options.syncFn
    : () => syncDualMailboxes(options);
  let isSyncing = false;
  const timer = setInterval(async () => {
    if (isSyncing) return;
    isSyncing = true;
    try {
      await syncFn();
    } catch (err) {
      recordAntigravityError('auto_sync_error', 'startAutoSyncDaemon', 'auto_sync', err);
    } finally {
      isSyncing = false;
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    stop: () => clearInterval(timer)
  };
}

const SAFE_MESSAGE_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

function validateMessageId(messageId) {
  if (typeof messageId !== 'string' || !messageId.trim()) {
    throw new SecurityError('Invalid message ID: must be a non-empty string');
  }
  if (
    messageId.includes('\0') ||
    messageId.includes('/') ||
    messageId.includes('\\') ||
    messageId.includes('..') ||
    !SAFE_MESSAGE_ID_REGEX.test(messageId)
  ) {
    throw new SecurityError(`Invalid message ID rejected: "${messageId.replace(/\0/g, '\\0')}"`);
  }
  return validateAgentName(messageId);
}

function resolveContainedPath(dir, fileName) {
  if (typeof fileName !== 'string' || !fileName || fileName.includes('\0')) {
    throw new SecurityError('Invalid envelope filename rejected');
  }
  const resolvedDir = path.resolve(dir);
  const resolvedTarget = path.resolve(resolvedDir, fileName);
  const dirPrefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`;
  if (!resolvedTarget.startsWith(dirPrefix)) {
    throw new SecurityError(`Path containment violation: "${fileName}" escapes "${resolvedDir}"`);
  }
  return resolveSafePath(resolvedDir, fileName);
}

module.exports = {
  getAntigravityConfig,
  resetAntigravityConfigCache,
  getDualMailboxDirs,
  routeMessageToAntigravity,
  readAntigravityInboxSync,
  syncDualMailboxes,
  syncDualMailboxesSync,
  startAutoSyncDaemon,
  validateMessageId,
  resolveContainedPath,
  ANTIGRAVITY_DEFAULT_URL
};
