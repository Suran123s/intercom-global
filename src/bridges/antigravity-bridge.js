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

function setBoundedCache(map, key, value) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_URL_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

/**
 * Fetches Antigravity runtime web UI configuration and dynamic CSRF token
 * @param {object} [options]
 * @param {string} [options.url]
 * @param {number} [options.timeoutMs=3000]
 * @param {boolean} [options.forceRefresh=false]
 * @returns {Promise<{ online: boolean, csrfToken: string|null, config: object|null, url: string, error?: string }>}
 */
async function getAntigravityConfig(options = {}) {
  const rawUrl = options.url || ANTIGRAVITY_DEFAULT_URL;
  const timeoutMs = options.timeoutMs || 3000;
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
      setBoundedCache(offlineCache, normalizedUrl, { timestamp: Date.now(), result: offlineRes });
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
          if (receivedBytes > MAX_CONFIG_RESPONSE_BYTES) {
            truncated = true;
            req.destroy();
            recordOffline(`Response exceeded ${MAX_CONFIG_RESPONSE_BYTES} byte cap`);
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
            setBoundedCache(configCache, normalizedUrl, { timestamp: Date.now(), config: configObj });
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

/**
 * Routes a message envelope into Antigravity's dual mailboxes and checks webview status
 * @param {object} messageData
 * @param {object} [options]
 * @returns {Promise<{ success: boolean, messageId: string, dualMailboxes: string[], csrfTokenPresent: boolean, webViewOnline: boolean }>}
 */
async function routeMessageToAntigravity(messageData, options = {}) {
  if (!messageData || typeof messageData !== 'object') {
    throw new SecurityError('Invalid messageData: expected non-null object');
  }
  const messageId = messageData.id !== undefined && messageData.id !== null
    ? validateAgentName(String(messageData.id))
    : crypto.randomUUID();
  const epochMs = messageData.epochMs !== undefined ? messageData.epochMs : Date.now();
  if (!Number.isInteger(epochMs) || epochMs < 0) {
    throw new SecurityError(`Invalid epochMs: "${epochMs}" must be a non-negative integer`);
  }
  const timestamp = messageData.timestamp || new Date().toISOString();

  // 1. Check Antigravity webview connectivity & CSRF token
  const agConfig = await getAntigravityConfig({ timeoutMs: 1500 });

  const safeMetadata = {
    ...(messageData.metadata || {}),
    antigravityOnline: agConfig.online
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
    const finalPath = resolveSafePath(dir, fileName);
    try {
      await atomicWriteFile(finalPath, serialized, { baseDir });
      agInboxDirCache.delete(dir);
      writtenPaths.push(finalPath);
    } catch (err) {
      if (err instanceof SecurityError) throw err;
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
  }

  return {
    success: writtenPaths.length > 0,
    messageId,
    dualMailboxes: writtenPaths,
    csrfTokenPresent: Boolean(agConfig.csrfToken),
    webViewOnline: agConfig.online
  };
}

const TERMINAL_ENVELOPE_STATUSES = new Set(['COMPLETED', 'ACKNOWLEDGED']);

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
  const seenIds = new Set();
  const messages = [];

  for (const { dir, baseDir } of targets) {
    try {
      assertNoSymlinkPathSync(dir, baseDir);
      let dirStat;
      try {
        dirStat = fs.lstatSync(dir);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        agInboxDirCache.delete(dir);
        continue;
      }

      const cached = agInboxDirCache.get(dir);
      if (cached && cached.mtimeMs === dirStat.mtimeMs) {
        for (const msg of cached.messages) {
          const msgIdStr = String(msg.id);
          if (tombstones.has(msgIdStr) || isSuppressedAntigravityEnvelope(msg, now)) {
            seenIds.add(msgIdStr);
            continue;
          }
          if (!seenIds.has(msgIdStr)) {
            seenIds.add(msgIdStr);
            messages.push(msg);
          }
        }
        continue;
      }

      const files = retryNtfsOperationSync(() => fs.readdirSync(dir));
      const dirMessages = [];
      for (const file of files) {
        if (!file.endsWith('.json') || file.startsWith('.tmp_') || file.startsWith('.')) continue;
        const filePath = path.join(dir, file);
        try {
          assertNoSymlinkPathSync(filePath, baseDir);
          const fileStat = fs.lstatSync(filePath);
          if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
            agFileCache.delete(filePath);
            continue;
          }
          const cachedFile = agFileCache.get(filePath);
          let parsed;
          if (cachedFile && cachedFile.mtimeMs === fileStat.mtimeMs) {
            parsed = cachedFile.message;
          } else {
            const content = retryNtfsOperationSync(() => safeReadFileSync(filePath, 'utf8', { baseDir }));
            parsed = JSON.parse(content);
            if (!isPlainObject(parsed)) continue;
            if (agFileCache.size > 2000) {
              const oldest = agFileCache.keys().next().value;
              agFileCache.delete(oldest);
            }
            agFileCache.set(filePath, { mtimeMs: fileStat.mtimeMs, message: parsed });
          }
          if (isPlainObject(parsed) && parsed.id) {
            dirMessages.push(parsed);
            const msgIdStr = String(parsed.id);
            const fileMsgId = extractMessageIdFromFilename(file);
            if ((fileMsgId && tombstones.has(fileMsgId)) || tombstones.has(msgIdStr)) {
              seenIds.add(msgIdStr);
              if (fileMsgId) seenIds.add(fileMsgId);
              continue;
            }
            if (isSuppressedAntigravityEnvelope(parsed, now)) {
              seenIds.add(msgIdStr);
              if (fileMsgId) seenIds.add(fileMsgId);
              continue;
            }
            if (!seenIds.has(msgIdStr)) {
              seenIds.add(msgIdStr);
              messages.push(parsed);
            }
          }
        } catch {
          agFileCache.delete(filePath);
        }
      }
      agInboxDirCache.set(dir, { mtimeMs: dirStat.mtimeMs, messages: dirMessages });
    } catch {
      agInboxDirCache.delete(dir);
    }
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

  return await withLock('antigravity_dual_sync', async () => {
    const now = Date.now();
    const tombstones = await readAckTombstones('antigravity', { meshDir, ttlMs: options && options.tombstoneTtlMs });

    try {
      await assertNoSymlinkPath(globalDir, globalBaseDir);
      if (!fs.existsSync(globalDir)) {
        await safeMkdir(globalDir, { recursive: true, mode: DIR_MODE, baseDir: globalBaseDir });
      }
    } catch {
      return report;
    }

    try {
      await assertNoSymlinkPath(workspaceDir, workspaceBaseDir);
      if (!fs.existsSync(workspaceDir)) {
        await safeMkdir(workspaceDir, { recursive: true, mode: DIR_MODE, baseDir: workspaceBaseDir });
      }
    } catch {
      return report;
    }

    let globalFiles = [];
    let workspaceFiles = [];

    try {
      await assertNoSymlinkPath(globalDir, globalBaseDir);
      const gList = await fs.promises.readdir(globalDir);
      globalFiles = gList.filter(f => ENVELOPE_FILENAME_REGEX.test(f));
    } catch {
      return report;
    }

    try {
      await assertNoSymlinkPath(workspaceDir, workspaceBaseDir);
      const wList = await fs.promises.readdir(workspaceDir);
      workspaceFiles = wList.filter(f => ENVELOPE_FILENAME_REGEX.test(f));
    } catch {
      return report;
    }

    const gSet = new Set(globalFiles);
    const wSet = new Set(workspaceFiles);

    // 1. Prune tombstoned global files and copy non-tombstoned files missing from workspaceDir
    for (const f of globalFiles) {
      const src = path.join(globalDir, f);
      const fileMsgId = extractMessageIdFromFilename(f);
      if (fileMsgId && tombstones.has(fileMsgId)) {
        try {
          await assertNoSymlinkPath(src, globalBaseDir);
          await retryNtfsOperation(async () => {
            await assertNoSymlinkPath(src, globalBaseDir);
            if (fs.existsSync(src)) {
              await fs.promises.unlink(src);
            }
          });
          report.prunedTombstoned++;
        } catch {}
        continue;
      }
      if (!wSet.has(f)) {
        const dst = path.join(workspaceDir, f);
        try {
          const content = await retryNtfsOperation(() => safeReadFile(src, 'utf8', { baseDir: globalBaseDir }));
          let parsed = null;
          try {
            parsed = JSON.parse(content);
          } catch {}
          const payloadMsgId = (isPlainObject(parsed) && parsed.id !== undefined && parsed.id !== null)
            ? String(parsed.id)
            : null;
          if (payloadMsgId && tombstones.has(payloadMsgId)) {
            await retryNtfsOperation(async () => {
              await assertNoSymlinkPath(src, globalBaseDir);
              if (fs.existsSync(src)) {
                await fs.promises.unlink(src);
              }
            });
            report.prunedTombstoned++;
            continue;
          }
          if (isPlainObject(parsed) && isEnvelopeExpired(parsed, now)) {
            continue;
          }
          await atomicWriteFile(dst, content, { baseDir: workspaceBaseDir });
          report.copiedToWorkspace++;
          report.syncedCount++;
          report.files.push(f);
        } catch {}
      }
    }

    // 2. Clean tombstoned workspace files and copy non-tombstoned files missing from globalDir
    for (const f of workspaceFiles) {
      const src = path.join(workspaceDir, f);
      const fileMsgId = extractMessageIdFromFilename(f);
      if (fileMsgId && tombstones.has(fileMsgId)) {
        try {
          await assertNoSymlinkPath(src, workspaceBaseDir);
          await retryNtfsOperation(async () => {
            await assertNoSymlinkPath(src, workspaceBaseDir);
            if (fs.existsSync(src)) {
              await fs.promises.unlink(src);
            }
          });
          report.prunedTombstoned++;
        } catch {}
        continue;
      }

      if (!gSet.has(f)) {
        const dst = path.join(globalDir, f);
        try {
          const content = await retryNtfsOperation(() => safeReadFile(src, 'utf8', { baseDir: workspaceBaseDir }));
          let parsed;
          try {
            parsed = JSON.parse(content);
          } catch {
            continue;
          }
          if (!isPlainObject(parsed)) {
            continue;
          }

          const payloadMsgId = (parsed.id !== undefined && parsed.id !== null)
            ? String(parsed.id)
            : null;

          if (payloadMsgId && tombstones.has(payloadMsgId)) {
            await retryNtfsOperation(async () => {
              await assertNoSymlinkPath(src, workspaceBaseDir);
              if (fs.existsSync(src)) {
                await fs.promises.unlink(src);
              }
            });
            report.prunedTombstoned++;
            continue;
          }

          if (isEnvelopeExpired(parsed, now)) {
            await retryNtfsOperation(async () => {
              await assertNoSymlinkPath(src, workspaceBaseDir);
              if (fs.existsSync(src)) {
                await fs.promises.unlink(src);
              }
            });
            report.prunedExpired++;
            continue;
          }

          await atomicWriteFile(dst, content, { baseDir: globalBaseDir });
          report.copiedToGlobal++;
          report.syncedCount++;
          report.files.push(f);
        } catch {}
      }
    }

    if (report.syncedCount > 0 || report.prunedTombstoned > 0 || report.prunedExpired > 0) {
      agInboxDirCache.clear();
    }

    return report;
  }, { meshDir });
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
    } catch {
      return report;
    }

    try {
      assertNoSymlinkPathSync(workspaceDir, workspaceBaseDir);
      if (!fs.existsSync(workspaceDir)) {
        safeMkdirSync(workspaceDir, { recursive: true, mode: DIR_MODE, baseDir: workspaceBaseDir });
      }
    } catch {
      return report;
    }

    let globalFiles = [];
    let workspaceFiles = [];

    try {
      assertNoSymlinkPathSync(globalDir, globalBaseDir);
      globalFiles = fs.readdirSync(globalDir).filter(f => ENVELOPE_FILENAME_REGEX.test(f));
    } catch {
      return report;
    }
    try {
      assertNoSymlinkPathSync(workspaceDir, workspaceBaseDir);
      workspaceFiles = fs.readdirSync(workspaceDir).filter(f => ENVELOPE_FILENAME_REGEX.test(f));
    } catch {
      return report;
    }

    const gSet = new Set(globalFiles);
    const wSet = new Set(workspaceFiles);

    for (const f of globalFiles) {
      const src = path.join(globalDir, f);
      const fileMsgId = extractMessageIdFromFilename(f);
      if (fileMsgId && tombstones.has(fileMsgId)) {
        try {
          assertNoSymlinkPathSync(src, globalBaseDir);
          retryNtfsOperationSync(() => {
            assertNoSymlinkPathSync(src, globalBaseDir);
            if (fs.existsSync(src)) {
              fs.unlinkSync(src);
            }
          });
          report.prunedTombstoned++;
        } catch {}
        continue;
      }
      if (!wSet.has(f)) {
        const dst = path.join(workspaceDir, f);
        try {
          const content = retryNtfsOperationSync(() => safeReadFileSync(src, 'utf8', { baseDir: globalBaseDir }));
          let parsed = null;
          try {
            parsed = JSON.parse(content);
          } catch {}
          const payloadMsgId = (isPlainObject(parsed) && parsed.id !== undefined && parsed.id !== null)
            ? String(parsed.id)
            : null;
          if (payloadMsgId && tombstones.has(payloadMsgId)) {
            retryNtfsOperationSync(() => {
              assertNoSymlinkPathSync(src, globalBaseDir);
              if (fs.existsSync(src)) {
                fs.unlinkSync(src);
              }
            });
            report.prunedTombstoned++;
            continue;
          }
          if (isPlainObject(parsed) && isEnvelopeExpired(parsed, now)) {
            continue;
          }
          atomicWriteFileSync(dst, content, { baseDir: workspaceBaseDir });
          report.copiedToWorkspace++;
          report.syncedCount++;
          report.files.push(f);
        } catch {}
      }
    }

    for (const f of workspaceFiles) {
      const src = path.join(workspaceDir, f);
      const fileMsgId = extractMessageIdFromFilename(f);
      if (fileMsgId && tombstones.has(fileMsgId)) {
        try {
          assertNoSymlinkPathSync(src, workspaceBaseDir);
          retryNtfsOperationSync(() => {
            assertNoSymlinkPathSync(src, workspaceBaseDir);
            if (fs.existsSync(src)) {
              fs.unlinkSync(src);
            }
          });
          report.prunedTombstoned++;
        } catch {}
        continue;
      }

      if (!gSet.has(f)) {
        const dst = path.join(globalDir, f);
        try {
          const content = retryNtfsOperationSync(() => safeReadFileSync(src, 'utf8', { baseDir: workspaceBaseDir }));
          let parsed;
          try {
            parsed = JSON.parse(content);
          } catch {
            continue;
          }
          if (!isPlainObject(parsed)) {
            continue;
          }

          const payloadMsgId = (parsed.id !== undefined && parsed.id !== null)
            ? String(parsed.id)
            : null;

          if (payloadMsgId && tombstones.has(payloadMsgId)) {
            retryNtfsOperationSync(() => {
              assertNoSymlinkPathSync(src, workspaceBaseDir);
              if (fs.existsSync(src)) {
                fs.unlinkSync(src);
              }
            });
            report.prunedTombstoned++;
            continue;
          }

          if (isEnvelopeExpired(parsed, now)) {
            retryNtfsOperationSync(() => {
              assertNoSymlinkPathSync(src, workspaceBaseDir);
              if (fs.existsSync(src)) {
                fs.unlinkSync(src);
              }
            });
            report.prunedExpired++;
            continue;
          }

          atomicWriteFileSync(dst, content, { baseDir: globalBaseDir });
          report.copiedToGlobal++;
          report.syncedCount++;
          report.files.push(f);
        } catch {}
      }
    }

    if (report.syncedCount > 0 || report.prunedTombstoned > 0 || report.prunedExpired > 0) {
      agInboxDirCache.clear();
    }

    return report;
  }, { meshDir });
}

/**
 * Starts a background periodic auto-sync daemon with overlap guard
 * @param {number} [intervalMs=5000]
 * @returns {{ stop: Function }}
 */
function startAutoSyncDaemon(intervalMs = 5000) {
  let isSyncing = false;
  const timer = setInterval(async () => {
    if (isSyncing) return;
    isSyncing = true;
    try {
      await syncDualMailboxes();
    } catch {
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
    throw new Error('Invalid message ID: must be a non-empty string');
  }
  if (
    messageId.includes('\0') ||
    messageId.includes('/') ||
    messageId.includes('\\') ||
    messageId.includes('..') ||
    !SAFE_MESSAGE_ID_REGEX.test(messageId)
  ) {
    throw new Error(`Invalid message ID rejected: "${messageId.replace(/\0/g, '\\0')}"`);
  }
  return messageId;
}

function resolveContainedPath(dir, fileName) {
  if (typeof fileName !== 'string' || !fileName || fileName.includes('\0')) {
    throw new Error('Invalid envelope filename rejected');
  }
  const resolvedDir = path.resolve(dir);
  const resolvedTarget = path.resolve(resolvedDir, fileName);
  const dirPrefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`;
  if (!resolvedTarget.startsWith(dirPrefix)) {
    throw new Error(`Path containment violation: "${fileName}" escapes "${resolvedDir}"`);
  }
  return resolvedTarget;
}

module.exports = {
  getAntigravityConfig,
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
