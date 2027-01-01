// src/bridges/pi-intercom.js - Native Pi-Intercom Named Pipe & Socket IPC Bridge
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getBrokerConnectTarget, getMeshDir, getAgentDirPath } = require('../config');
const {
  writeMessage,
  writeMessageSync,
  readInboxAsync,
  isSuppressedEnvelope,
  ackMessage,
  sanitizeName,
  validateLegacyAgentName,
  SAFE_IDENTIFIER_REGEX,
  withLock,
  atomicWriteFile,
  getInboxFile,
  getLegacyInboxLockKey,
  assertNoSymlinkPath,
  safeReadFile,
  SecurityError,
  DIR_MODE,
  FILE_MODE
} = require('../core/mesh');
const { MessageEnvelope } = require('../core/message');
const { verifyBearerToken } = require('../core/auth');
const { safeReadFileSync, safeAtomicWriteFileSync, assertNoSymlinkPathSync } = require('../core/safe-fs');
const { assertSafeConfigFile, validateSpawnArgs } = require('../core/policy');
const { metrics, createErrorLogThrottler } = require('../core/metrics');

const MAX_FRAME_SIZE = 16 * 1024 * 1024; // 16 MiB strict frame cap
const DEFAULT_REPLY_TTL_MS = 5 * 60 * 1000;
const SESSION_LIST_TTL_MS = 30 * 1000;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

function resolveBrokerSecretPath(options = {}) {
  if (typeof options.secretFile === 'string' && options.secretFile.trim()) {
    return options.secretFile.trim();
  }
  const envPath = process.env.PI_INTERCOM_SECRET_FILE && process.env.PI_INTERCOM_SECRET_FILE.trim();
  if (envPath) {
    return envPath;
  }
  if (process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR.trim()) {
    return path.join(getAgentDirPath(), 'intercom', 'broker.secret');
  }
  return path.join(options.meshDir || getMeshDir(), 'pi-broker.secret');
}

function loadOrCreateBrokerSecret(options = {}) {
  if (typeof options.brokerToken === 'string' && options.brokerToken.trim()) {
    return options.brokerToken.trim();
  }
  const envToken = process.env.PI_INTERCOM_TOKEN && process.env.PI_INTERCOM_TOKEN.trim();
  if (envToken) {
    return envToken;
  }

  const secretPath = resolveBrokerSecretPath(options);
  try {
    const existing = safeReadFileSync(secretPath, 'utf8').trim();
    if (existing) return existing;
  } catch {}

  const generated = crypto.randomBytes(32).toString('hex');
  try {
    safeAtomicWriteFileSync(secretPath, generated, { encoding: 'utf8', mode: FILE_MODE });
  } catch {
    // Keep generated secret in memory so bridge remains fail-closed
  }
  return generated;
}

function canonicalizeValue(value, isRoot = false) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeValue(item, false));
  }
  const out = {};
  const keys = Object.keys(value).sort();
  for (const key of keys) {
    if (isRoot && (key === 'auth' || key === 'hmac' || key === 'token' || key === 'authorization')) {
      continue;
    }
    if (value[key] === undefined) continue;
    out[key] = canonicalizeValue(value[key], false);
  }
  return out;
}

function computeFrameHmac(secret, frame) {
  const canonical = JSON.stringify(canonicalizeValue(frame, true));
  return crypto.createHmac('sha256', String(secret)).update(canonical, 'utf8').digest('hex');
}

function timingSafeHexEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractFrameToken(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.auth && typeof msg.auth === 'object') {
    if (typeof msg.auth.token === 'string' && msg.auth.token.trim()) {
      return msg.auth.token.trim();
    }
    if (typeof msg.auth.bearer === 'string' && msg.auth.bearer.trim()) {
      const m = msg.auth.bearer.trim().match(/^Bearer\s+(\S+)$/i);
      return m ? m[1] : msg.auth.bearer.trim();
    }
  }
  if (typeof msg.token === 'string' && msg.token.trim()) {
    return msg.token.trim();
  }
  if (typeof msg.authorization === 'string' && msg.authorization.trim()) {
    const m = msg.authorization.trim().match(/^Bearer\s+(\S+)$/i);
    return m ? m[1] : null;
  }
  return null;
}

function extractFrameHmac(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.auth && typeof msg.auth === 'object' && typeof msg.auth.hmac === 'string' && msg.auth.hmac.trim()) {
    return msg.auth.hmac.trim();
  }
  if (typeof msg.hmac === 'string' && msg.hmac.trim()) {
    return msg.hmac.trim();
  }
  return null;
}

function verifyFrameAuth(secret, msg) {
  if (!secret || typeof secret !== 'string' || !msg || typeof msg !== 'object') {
    return false;
  }
  const providedToken = extractFrameToken(msg);
  const providedHmac = extractFrameHmac(msg);
  if (!providedToken && !providedHmac) {
    return false;
  }
  if (providedToken && !verifyBearerToken(providedToken, secret)) {
    return false;
  }
  if (providedHmac) {
    const expectedHmac = computeFrameHmac(secret, msg);
    if (!timingSafeHexEqual(providedHmac, expectedHmac)) {
      return false;
    }
  }
  return true;
}

function parseAllowedPeers(rawPeers) {
  const peers = new Set();
  const list = Array.isArray(rawPeers)
    ? rawPeers
    : (typeof rawPeers === 'string' ? rawPeers.split(',') : []);
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const clean = sanitizeName(trimmed);
    if (clean && clean !== 'unknown') {
      peers.add(clean);
    }
  }
  return peers;
}

function validatePiBrokerDirectoryChain(agentDir, extensionDir) {
  const resolvedAgentDir = path.resolve(agentDir);
  const resolvedExtensionDir = path.resolve(extensionDir);
  const rel = path.relative(resolvedAgentDir, resolvedExtensionDir);
  const segments = rel && rel !== '.' ? rel.split(path.sep).filter(Boolean) : [];
  const expectedUid = process.platform !== 'win32' && typeof process.geteuid === 'function'
    ? process.geteuid()
    : null;

  let current = resolvedAgentDir;
  const chain = [current];
  for (const seg of segments) {
    current = path.join(current, seg);
    chain.push(current);
  }

  for (const dirPath of chain) {
    let st;
    try {
      st = fs.lstatSync(dirPath);
    } catch (err) {
      return {
        ok: false,
        code: err && err.code,
        reason: `Unable to stat Pi broker directory "${dirPath}": ${err.message}`
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        reason: `Unsafe Pi broker directory "${dirPath}": symlinks are rejected`
      };
    }
    if (!st.isDirectory()) {
      return {
        ok: false,
        reason: `Unsafe Pi broker directory "${dirPath}": must be a directory`
      };
    }
    if (process.platform !== 'win32') {
      if (expectedUid !== null && typeof st.uid === 'number' && st.uid !== expectedUid) {
        return {
          ok: false,
          code: 'EACCES',
          reason: `Unsafe Pi broker directory "${dirPath}": owned by uid ${st.uid}, expected ${expectedUid}`
        };
      }
      const mode = st.mode & 0o777;
      if ((mode & 0o022) !== 0) {
        return {
          ok: false,
          reason: `Unsafe Pi broker directory "${dirPath}": directory is group/world-writable (mode ${mode.toString(8)})`
        };
      }
    }
  }

  try {
    assertNoSymlinkPathSync(resolvedExtensionDir, resolvedAgentDir);
  } catch (err) {
    return {
      ok: false,
      code: err && err.code,
      reason: err && err.message ? err.message : `Unsafe Pi broker directory containment for "${resolvedExtensionDir}"`
    };
  }

  return { ok: true, resolvedAgentDir, resolvedExtensionDir };
}

function tryAutoSpawnPiBroker() {
  const rawAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  if (typeof rawAgentDirEnv === 'string' && CONTROL_CHAR_REGEX.test(rawAgentDirEnv)) {
    console.warn('[Pi Broker] Refusing to auto-spawn: PI_CODING_AGENT_DIR contains control characters');
    return false;
  }

  const agentDir = getAgentDirPath();
  if (typeof agentDir !== 'string' || !agentDir.trim() || CONTROL_CHAR_REGEX.test(agentDir)) {
    console.warn('[Pi Broker] Refusing to auto-spawn: invalid Pi agent directory path');
    return false;
  }

  const resolvedAgentDir = path.resolve(agentDir);
  const extensionDir = path.join(resolvedAgentDir, 'npm', 'node_modules', 'pi-intercom');
  const dirCheck = validatePiBrokerDirectoryChain(resolvedAgentDir, extensionDir);
  if (!dirCheck.ok) {
    if (dirCheck.code !== 'ENOENT') {
      console.warn(`[Pi Broker] Refusing to auto-spawn: ${dirCheck.reason}`);
    }
    return false;
  }

  const brokerPath = path.join(extensionDir, 'broker', 'broker.ts');
  const brokerCheck = assertSafeConfigFile(brokerPath, { baseDir: resolvedAgentDir });
  if (!brokerCheck.ok) {
    if (brokerCheck.code !== 'ENOENT') {
      console.warn(`[Pi Broker] Refusing to auto-spawn: ${brokerCheck.reason}`);
    }
    return false;
  }
  try {
    assertNoSymlinkPathSync(brokerPath, resolvedAgentDir);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      console.warn(`[Pi Broker] Refusing to auto-spawn: ${err && err.message ? err.message : String(err)}`);
    }
    return false;
  }

  try {
    const tsxCli = path.join(extensionDir, '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const tsxLocal = path.join(extensionDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');

    let targetTsx = null;
    const tsxCliCheck = assertSafeConfigFile(tsxCli, { baseDir: resolvedAgentDir });
    if (tsxCliCheck.ok) {
      targetTsx = tsxCli;
    } else if (tsxCliCheck.code === 'ENOENT') {
      const tsxLocalCheck = assertSafeConfigFile(tsxLocal, { baseDir: resolvedAgentDir });
      if (tsxLocalCheck.ok) {
        targetTsx = tsxLocal;
      } else {
        if (tsxLocalCheck.code !== 'ENOENT') {
          console.warn(`[Pi Broker] Refusing to auto-spawn: ${tsxLocalCheck.reason}`);
        }
        return false;
      }
    } else {
      console.warn(`[Pi Broker] Refusing to auto-spawn: ${tsxCliCheck.reason}`);
      return false;
    }

    try {
      assertNoSymlinkPathSync(targetTsx, resolvedAgentDir);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        console.warn(`[Pi Broker] Refusing to auto-spawn: ${err && err.message ? err.message : String(err)}`);
      }
      return false;
    }

    const execPath = process.execPath;
    if (typeof execPath !== 'string' || !execPath.trim() || CONTROL_CHAR_REGEX.test(execPath)) {
      console.warn('[Pi Broker] Refusing to auto-spawn: invalid process.execPath');
      return false;
    }

    const argCheck = validateSpawnArgs([targetTsx, brokerPath], { command: 'node' });
    if (!argCheck.ok) {
      console.warn(`[Pi Broker] Refusing to auto-spawn: ${argCheck.reason}`);
      return false;
    }

    const child = require('child_process').spawn(
      execPath,
      argCheck.args,
      {
        detached: true,
        stdio: 'ignore',
        cwd: extensionDir,
        windowsHide: true
      }
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function writeFrame(socket, payload) {
  try {
    if (!socket || socket.destroyed || socket.writable === false) {
      return false;
    }
    const json = JSON.stringify(payload);
    const len = Buffer.byteLength(json, 'utf8');
    if (len === 0 || len > MAX_FRAME_SIZE) {
      throw new RangeError(`Outgoing frame size ${len} exceeds bounds (1..${MAX_FRAME_SIZE})`);
    }
    const buf = Buffer.alloc(4 + len);
    buf.writeUInt32BE(len, 0);
    buf.write(json, 4, len, 'utf8');
    socket.write(buf);
    return true;
  } catch (err) {
    console.error('[Pi Frame Write Error]:', err.message);
    return false;
  }
}

function createFrameReader(onMessage, onError) {
  let header = Buffer.alloc(4);
  let headerBytes = 0;
  let payload = null;
  let payloadBytes = 0;
  let payloadLength = 0;

  const reset = () => {
    headerBytes = 0;
    payload = null;
    payloadBytes = 0;
    payloadLength = 0;
  };

  return (chunk) => {
    if (!Buffer.isBuffer(chunk) || chunk.length === 0) return;
    let offset = 0;
    while (offset < chunk.length) {
      if (headerBytes < 4) {
        const toCopy = Math.min(4 - headerBytes, chunk.length - offset);
        chunk.copy(header, headerBytes, offset, offset + toCopy);
        headerBytes += toCopy;
        offset += toCopy;
        if (headerBytes === 4) {
          payloadLength = header.readUInt32BE(0);
          if (payloadLength === 0 || payloadLength > MAX_FRAME_SIZE) {
            const invalidLen = payloadLength;
            reset();
            if (onError) {
              onError(new RangeError(`Invalid frame length: ${invalidLen} (allowed 1..${MAX_FRAME_SIZE})`));
            }
            return;
          }
          payload = Buffer.alloc(payloadLength);
          payloadBytes = 0;
        }
      }
      if (headerBytes === 4 && offset < chunk.length && payload) {
        const toCopy = Math.min(payloadLength - payloadBytes, chunk.length - offset);
        chunk.copy(payload, payloadBytes, offset, offset + toCopy);
        payloadBytes += toCopy;
        offset += toCopy;
        if (payloadBytes === payloadLength) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            onMessage(msg);
          } catch (err) {
            if (onError) onError(err);
          }
          reset();
        }
      }
    }
  };
}

function connectSocket(target, connectListener) {
  if (typeof target === 'object' && target !== null && target.host && target.port) {
    return net.connect({ host: target.host, port: target.port }, connectListener);
  }
  return net.connect(target, connectListener);
}

class PiIntercomClient {
  constructor(options = {}) {
    const rawName = options.name || process.env.INTERCOM_AGENT_ID || process.env.INTERCOM_AGENT_NAME || 'antigravity';
    this.name = sanitizeName(rawName);
    this.sessionId = 'ag-' + crypto.randomUUID().slice(0, 8);
    this.isDaemon = Boolean(options.isDaemon);
    this.onFail = options.onFail || null;
    this.logger = typeof options.logger === 'function' ? options.logger : (...args) => console.error(...args);
    this.replyTtlMs = Number.isFinite(options.replyTtlMs) && options.replyTtlMs > 0 ? options.replyTtlMs : DEFAULT_REPLY_TTL_MS;
    this.meshDir = options.meshDir || null;
    this.secretFile = resolveBrokerSecretPath({ ...options, meshDir: this.meshDir || undefined });
    this.brokerToken = loadOrCreateBrokerSecret({ ...options, secretFile: this.secretFile });
    this.allowedPeers = parseAllowedPeers(
      options.allowedPeers !== undefined ? options.allowedPeers : process.env.INTERCOM_PI_ALLOWED_PEERS
    );
    this.socket = null;
    this.connected = false;
    this.manuallyDisconnected = false;
    this.activeSessions = [];
    this.pendingReplies = new Map();
    this.pendingSessionRequests = new Map();
    this.spawnAttempted = false;
    this.reconnectTimer = null;
    this.syncInterval = null;
    this.isSyncing = false;
    this._inboundWriteQueue = Promise.resolve();
    this._writeMessage = typeof options.writeMessage === 'function' ? options.writeMessage : writeMessage;
  }

  _enqueueInboundPersistence(taskFn, context = {}) {
    const run = async () => {
      try {
        await taskFn();
      } catch (err) {
        this._recordSyncError(
          'inbound_persist_error',
          'handleMessage',
          context.fromName || this.name || 'pi_intercom',
          err
        );
        this._log(`[Pi Intercom Inbound Persist Error]: ${err && err.message ? err.message : err}`);
      }
    };
    this._inboundWriteQueue = this._inboundWriteQueue.then(run, run);
    return this._inboundWriteQueue;
  }

  flushInboundQueue() {
    return this._inboundWriteQueue;
  }

  _log(...args) {
    try {
      this.logger(...args);
    } catch {}
  }

  _auditDeny(type, claimedFrom, reason) {
    const safeType = String(type || 'unknown');
    const safeFrom = String(claimedFrom || 'unknown');
    this._log(`[PI BRIDGE AUDIT DENY] caller=${this.name} type=${safeType} from=${safeFrom} reason=${reason}`);
  }

  _buildFrameAuth(frame) {
    return {
      scheme: 'Bearer',
      token: this.brokerToken,
      hmac: computeFrameHmac(this.brokerToken, frame),
      caller: this.name,
      sessionId: this.sessionId
    };
  }

  _signFrame(frame) {
    return {
      ...frame,
      auth: this._buildFrameAuth(frame)
    };
  }

  _isAuthenticatedSender(msg, sanitizedFromName) {
    if (!msg || !msg.from || typeof msg.from !== 'object') return false;
    if (!Array.isArray(this.activeSessions) || this.activeSessions.length === 0) {
      return false;
    }

    const rawFromId = typeof msg.from.id === 'string' && msg.from.id.trim() ? msg.from.id.trim() : null;
    const rawFromName = typeof msg.from.name === 'string' && msg.from.name.trim() ? msg.from.name.trim() : null;
    if (!rawFromId && !rawFromName) return false;

    // If auth envelope declares a caller or sessionId, it must agree with msg.from
    if (msg.auth && typeof msg.auth === 'object') {
      if (typeof msg.auth.caller === 'string' && msg.auth.caller.trim()) {
        if (sanitizeName(msg.auth.caller) !== sanitizedFromName) {
          return false;
        }
      }
      if (rawFromId && typeof msg.auth.sessionId === 'string' && msg.auth.sessionId.trim()) {
        if (msg.auth.sessionId.trim() !== rawFromId) {
          return false;
        }
      }
    }

    return this.activeSessions.some((session) => {
      if (!session || typeof session !== 'object') return false;
      const sessionIdMatch = rawFromId ? session.id === rawFromId : true;
      const sessionNameMatch = rawFromName
        ? (typeof session.name === 'string' && sanitizeName(session.name) === sanitizedFromName)
        : true;
      if (rawFromId && rawFromName) {
        return sessionIdMatch && sessionNameMatch;
      }
      if (rawFromId) {
        return sessionIdMatch;
      }
      return sessionNameMatch;
    });
  }

  _pruneExpiredCallbacks() {
    const now = Date.now();
    for (const [id, entry] of this.pendingReplies.entries()) {
      if (entry.expiresAt <= now) {
        this.pendingReplies.delete(id);
      }
    }
    for (const [reqId, entry] of this.pendingSessionRequests.entries()) {
      if (entry.expiresAt <= now) {
        this.pendingSessionRequests.delete(reqId);
      }
    }
  }

  _scheduleReconnect(delayMs, onReady) {
    if (this.manuallyDisconnected || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyDisconnected) {
        this.connect(onReady);
      }
    }, delayMs);
    if (typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
  }

  _destroySocket() {
    if (!this.socket) return;
    try {
      this.socket.removeAllListeners();
      this.socket.destroy();
    } catch {}
    this.socket = null;
    this.connected = false;
  }

  connect(onReady) {
    this.manuallyDisconnected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._destroySocket();

    const target = getBrokerConnectTarget();
    const targetDesc = typeof target === 'object' ? `${target.host}:${target.port}` : target;
    this._log(`\n🔌 [PI INTERCOM BRIDGE] Connecting to broker target: ${targetDesc}`);

    let spawnRetryScheduled = false;
    const sock = connectSocket(target, () => {
      this.connected = true;
      this._log(`✅ [PI INTERCOM BRIDGE] Connected to Pi Intercom Broker!`);
      this.register();
      this.startMeshSyncLoop();
      if (onReady) onReady();
    });
    this.socket = sock;

    const reader = createFrameReader(
      (msg) => this.handleMessage(msg),
      (err) => {
        this._log(`[Pi Intercom Parse Error]:`, err.message);
        if (err instanceof RangeError && sock && !sock.destroyed) {
          sock.destroy();
        }
      }
    );

    sock.on('data', reader);
    sock.on('error', (err) => {
      this._log(`[Pi Intercom Socket Notice]:`, err.message);
      if (!this.connected && !this.spawnAttempted) {
        this.spawnAttempted = true;
        const spawned = tryAutoSpawnPiBroker();
        if (spawned) {
          spawnRetryScheduled = true;
          this._log(`🚀 [PI INTERCOM BRIDGE] Auto-spawning background Pi Intercom Broker... Retrying in 1s`);
          this._scheduleReconnect(1000, onReady);
          return;
        }
      }
      if (!this.isDaemon && !this.connected) {
        this._log(`💡 Note: Pi Intercom broker is currently offline. Start Pi or run 'pi' in a terminal to launch the broker.`);
        if (this.onFail) this.onFail();
      }
    });
    sock.on('close', () => {
      this.connected = false;
      if (this.socket === sock) {
        this.socket = null;
      }
      if (this.manuallyDisconnected || spawnRetryScheduled) return;
      if (this.isDaemon) {
        this._log(`[Pi Intercom Bridge] Disconnected. Reconnecting in 3s...`);
        this._scheduleReconnect(3000, onReady);
      }
    });
  }

  disconnect() {
    this.manuallyDisconnected = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }
    this._destroySocket();
    this.activeSessions = [];
    this.pendingReplies.clear();
    this.pendingSessionRequests.clear();
  }

  register() {
    const reg = this._signFrame({
      type: 'register',
      protocolVersion: 1,
      session: {
        id: this.sessionId,
        name: this.name,
        cwd: process.cwd(),
        model: 'gemini-2.5-pro (Antigravity)',
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
        status: 'idle'
      }
    });
    writeFrame(this.socket, reg);
    this._log(`📝 [REGISTERED IN PI INTERCOM] Name: "${this.name}", Session: "${this.sessionId}"`);
  }

  listSessions(callback) {
    this._pruneExpiredCallbacks();
    const reqId = `req-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
    if (typeof callback === 'function') {
      this.pendingSessionRequests.set(reqId, {
        callback,
        expiresAt: Date.now() + SESSION_LIST_TTL_MS
      });
    }
    writeFrame(this.socket, this._signFrame({ type: 'list', requestId: reqId }));
    return reqId;
  }

  sendMessage(to, text, replyTo = undefined) {
    const msgId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const payload = this._signFrame({
      type: 'send',
      from: { id: this.sessionId, name: this.name },
      to: to,
      message: {
        id: msgId,
        timestamp: Date.now(),
        ...(replyTo ? { replyTo } : {}),
        content: { text }
      }
    });
    const ok = writeFrame(this.socket, payload);
    if (!ok) {
      return null;
    }
    this._log(`⚡ [SENT VIA PI INTERCOM] ──► ${String(to || '').toUpperCase()}: "${text}"`);
    return msgId;
  }

  ask(to, question, callback) {
    this._pruneExpiredCallbacks();
    const msgId = this.sendMessage(to, `[QUESTION]: ${question}`);
    if (msgId && typeof callback === 'function') {
      this.pendingReplies.set(msgId, {
        callback,
        expiresAt: Date.now() + this.replyTtlMs
      });
    }
    return msgId;
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return false;
    this._pruneExpiredCallbacks();

    const claimedFrom = (msg.from && (msg.from.name || msg.from.id)) || (msg.session && (msg.session.name || msg.session.id)) || 'broker';
    if (!verifyFrameAuth(this.brokerToken, msg)) {
      this._auditDeny(msg.type, claimedFrom, 'invalid_or_missing_broker_auth');
      return false;
    }

    if (msg.type === 'registered') {
      this._log(`🎉 [REGISTRATION CONFIRMED] Protocol Features: ${msg.features?.join(', ') || 'OK'}`);
      this.listSessions((sessions) => {
        this._log(`\n📋 [ACTIVE PI SESSIONS ON THIS MACHINE]:`);
        sessions.forEach((s) => {
          this._log(`- 🟢 [${s.name || s.id}] (${s.model}) in ${s.cwd}`);
        });
      });
      return true;
    } else if (msg.type === 'sessions') {
      this.activeSessions = Array.isArray(msg.sessions) ? msg.sessions.filter(Boolean) : [];
      if (msg.requestId && this.pendingSessionRequests.has(msg.requestId)) {
        const entry = this.pendingSessionRequests.get(msg.requestId);
        this.pendingSessionRequests.delete(msg.requestId);
        entry.callback(this.activeSessions);
      } else if (!msg.requestId && this.pendingSessionRequests.size > 0) {
        const oldestKey = this.pendingSessionRequests.keys().next().value;
        const entry = this.pendingSessionRequests.get(oldestKey);
        this.pendingSessionRequests.delete(oldestKey);
        entry.callback(this.activeSessions);
      }
      return true;
    } else if (msg.type === 'message') {
      const rawFromName = msg.from?.name || msg.from?.id || '';
      if (!rawFromName) {
        this._auditDeny('message', 'missing', 'missing_sender_identity');
        return false;
      }
      const fromName = sanitizeName(rawFromName);
      if (!this._isAuthenticatedSender(msg, fromName)) {
        this._auditDeny('message', fromName, 'unauthenticated_sender_session');
        return false;
      }

      const text = msg.message?.content?.text || '';
      const replyTo = msg.message?.replyTo;

      this._log(`\n🔔 [NATIVE PI MESSAGE RECEIVED] From ${fromName.toUpperCase()}: "${text}"`);

      if (replyTo && this.pendingReplies.has(replyTo)) {
        const entry = this.pendingReplies.get(replyTo);
        this.pendingReplies.delete(replyTo);
        if (entry.expiresAt > Date.now()) {
          entry.callback(text, msg);
          return true;
        }
      }

      // Persist to discrete global mesh inbox asynchronously via a serialized per-client FIFO queue
      // before sending the native acknowledgment.
      const envelope = new MessageEnvelope({
        sender: `pi:${fromName}`,
        recipient: this.name,
        type: 'task_dispatch',
        payload: { message: text },
        metadata: { source: 'pi-intercom', piSender: fromName }
      });
      const meshDir = this.meshDir || getMeshDir();
      const ackText = `[Antigravity]: Received task "${text}". Logged to active mesh queue.`;
      const replyToId = msg.message?.id;

      this._enqueueInboundPersistence(async () => {
        await this._writeMessage(this.name, envelope, { meshDir });
        this.sendMessage(fromName, ackText, replyToId);
      }, { fromName, messageId: envelope.id });
      return true;
    } else if (msg.type === 'session_joined') {
      if (msg.session && typeof msg.session === 'object') {
        const joinedId = msg.session.id;
        const joinedName = msg.session.name;
        const idx = this.activeSessions.findIndex((s) =>
          s && ((joinedId && s.id === joinedId) || (!joinedId && joinedName && s.name === joinedName))
        );
        if (idx >= 0) {
          this.activeSessions[idx] = { ...this.activeSessions[idx], ...msg.session };
        } else {
          this.activeSessions.push(msg.session);
        }
      }
      this._log(`👤 [PI PEER JOINED] ${msg.session?.name || msg.session?.id} (${msg.session?.model})`);
      return true;
    } else if (msg.type === 'session_left') {
      const leftId = msg.sessionId || (msg.session && msg.session.id);
      const leftName = msg.sessionName || (msg.session && msg.session.name);
      if (leftId || leftName) {
        this.activeSessions = this.activeSessions.filter((s) => {
          if (!s) return false;
          if (leftId && s.id === leftId) return false;
          if (!leftId && leftName && s.name === leftName) return false;
          return true;
        });
      }
      this._log(`👋 [PI PEER LEFT] ${leftId || leftName}`);
      return true;
    }
    return false;
  }

  _collectScopedMailboxes() {
    const targets = new Set();
    if (this.name) {
      targets.add(this.name);
    }
    for (const peer of this.allowedPeers) {
      targets.add(peer);
    }
    return targets;
  }

  _recordSyncError(event, operation, key, err) {
    if (!this._errorLogThrottler) {
      this._errorLogThrottler = createErrorLogThrottler();
    }
    metrics.recordBackgroundError('pi_intercom');
    this._errorLogThrottler.log(`${event}:${key}`, {
      subsystem: 'pi_intercom',
      event,
      operation,
      err
    });
  }

  async syncOnce() {
    if (!this.connected || this.manuallyDisconnected) return;
    if (this.isSyncing) return;
    this.isSyncing = true;
    try {
      const scopedTargets = this._collectScopedMailboxes();
      if (scopedTargets.size === 0) return;

      const meshDir = this.meshDir || getMeshDir();
      for (const target of scopedTargets) {
        try {
          const validatedTarget = validateLegacyAgentName(target);
          const isDiscreteTarget = SAFE_IDENTIFIER_REGEX.test(validatedTarget);
          const now = Date.now();
          let messages = [];
          if (isDiscreteTarget) {
            messages = await readInboxAsync(validatedTarget, { meshDir, deliverableOnly: true, now });
          } else {
            const legacyFile = getInboxFile(validatedTarget, meshDir);
            await assertNoSymlinkPath(legacyFile, meshDir);
            try {
              const raw = await safeReadFile(legacyFile, 'utf8', { baseDir: meshDir });
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed)) {
                messages = parsed;
              }
            } catch (err) {
              if (err instanceof SecurityError) throw err;
              if (!err || err.code !== 'ENOENT') {
                this._recordSyncError('legacy_read_error', 'syncOnce', legacyFile, err);
              }
            }
          }
          const legacyAckIds = new Set();

          for (const m of messages) {
            if (isSuppressedEnvelope(m, now)) continue;
            const rawSender = m.sender || m.from;
            if (typeof rawSender !== 'string' || !rawSender.trim()) continue;
            const sender = rawSender.trim();
            if (sender === this.name || sender.startsWith('pi:')) continue;

            const text = m.message
              || (m.payload && (m.payload.message || m.payload.text))
              || (typeof m.payload === 'string' ? m.payload : '');
            if (!text) continue;

            const sentMsgId = this.sendMessage(target, `[From ${sender.toUpperCase()}]: ${text}`);
            if (!sentMsgId) {
              continue;
            }

            let acked = false;
            if (isDiscreteTarget && m.id) {
              try {
                acked = await ackMessage(validatedTarget, String(m.id), { unlink: false, meshDir });
              } catch (err) {
                if (err instanceof SecurityError) throw err;
                this._recordSyncError('discrete_ack_error', 'ackMessage', `${validatedTarget}:${m.id}`, err);
              }
            }
            if (!acked && m.id !== undefined && m.id !== null) {
              legacyAckIds.add(String(m.id));
            }
          }

          if (legacyAckIds.size > 0) {
            const legacyFile = getInboxFile(validatedTarget, meshDir);
            if (fs.existsSync(legacyFile)) {
              await withLock(getLegacyInboxLockKey(validatedTarget), async () => {
                try {
                  await assertNoSymlinkPath(legacyFile, meshDir);
                  if (!fs.existsSync(legacyFile)) return;
                  const raw = await safeReadFile(legacyFile, 'utf8', { baseDir: meshDir });
                  const list = JSON.parse(raw);
                  if (Array.isArray(list)) {
                    let changed = false;
                    for (const item of list) {
                      if (item && item.id !== undefined && legacyAckIds.has(String(item.id)) && !item.read) {
                        item.read = true;
                        changed = true;
                      }
                    }
                    if (changed) {
                      await atomicWriteFile(legacyFile, JSON.stringify(list, null, 2), { baseDir: meshDir });
                    }
                  }
                } catch (err) {
                  if (err instanceof SecurityError) throw err;
                  this._recordSyncError('legacy_ack_error', 'markLegacyAck', legacyFile, err);
                }
              }, { meshDir });
            }
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          this._recordSyncError('target_sync_error', 'syncOnce', target, err);
        }
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      this._recordSyncError('sync_loop_error', 'syncOnce', this.name || 'pi_intercom', err);
    } finally {
      this.isSyncing = false;
    }
  }

  startMeshSyncLoop(intervalMs = 1000) {
    if (this.syncInterval) return;
    this.syncInterval = setInterval(() => {
      this.syncOnce().catch((err) => {
        this._recordSyncError('sync_loop_error', 'startMeshSyncLoop', this.name || 'pi_intercom', err);
      });
    }, intervalMs);
    if (typeof this.syncInterval.unref === 'function') {
      this.syncInterval.unref();
    }
  }
}

module.exports = {
  PiIntercomClient,
  writeFrame,
  createFrameReader,
  tryAutoSpawnPiBroker,
  connectSocket,
  resolveBrokerSecretPath,
  loadOrCreateBrokerSecret,
  computeFrameHmac,
  verifyFrameAuth,
  MAX_FRAME_SIZE
};

// Direct script execution
if (require.main === module) {
  const args = process.argv.slice(2);
  const client = new PiIntercomClient({
    name: args.includes('--name') ? args[args.indexOf('--name') + 1] : 'antigravity'
  });
  client.connect();
}
