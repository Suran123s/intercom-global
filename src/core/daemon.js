// src/core/daemon.js - High-Speed Local Loopback HTTP/SSE Daemon (127.0.0.1:4150)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { getPort, getMeshDir } = require('../config');
const { MessageEnvelope, UUID_REGEX } = require('./message');
const {
  writeMessage,
  readInboxAsync,
  isSuppressedEnvelope,
  listActiveMailboxes,
  compactMailboxes,
  validateAgentName,
  safeMkdirSync,
  safeWriteFileSync,
  safeReadFileSync,
  safeUnlinkSync,
  DIR_MODE,
  FILE_MODE,
  SecurityError
} = require('./mesh');
const { normalizePort, isProcessZombie, isIntercomDaemonProcess } = require('./daemon-log');
const { metrics, logStructuredError } = require('./metrics');
const { listActiveAgents } = require('./registry');
const { handleRequest, parseJsonBody, sendError, sendJson } = require('../routes/router');
const {
  initServerAuthToken,
  persistServerAuthToken,
  cleanupServerAuthToken,
  getAuthHeaders,
  authenticateRequest,
  isStrictAgentAuthEnabled,
  getSecurityHeaders,
  sanitizeInterruptOptions
} = require('./auth');

const MAX_SSE_BACKPRESSURE_BYTES = 1024 * 1024;
const DEFAULT_MAX_SSE_CLIENTS = 100;
const DEFAULT_MAX_SSE_CLIENTS_PER_AGENT = 10;
const DEFAULT_MAX_SSE_BACKLOG = 100;
const DEFAULT_SSE_RETRY_AFTER_SECONDS = 5;
const DEFAULT_COMPACT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

const MAX_HEALTH_RESPONSE_BYTES = 64 * 1024; // 64 KB cap for health probes

/**
 * Validates that a parsed /api/intercom/health payload belongs to an Intercom daemon.
 * Requires status === 'ONLINE' and a valid positive integer pid.
 * @param {any} payload
 * @returns {boolean}
 */
function isValidIntercomHealthPayload(payload) {
  return Boolean(
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    payload.status === 'ONLINE' &&
    Number.isInteger(payload.pid) &&
    payload.pid > 0
  );
}

function parsePositiveIntOption(optionValue, envName, fallback) {
  const raw = optionValue !== undefined && optionValue !== null
    ? optionValue
    : (envName ? process.env[envName] : undefined);
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num)) return fallback;
  return num;
}

function parseCompactIntervalOption(optionValue, envName, fallback) {
  if (optionValue === false || optionValue === 0) return 0;
  const raw = optionValue !== undefined && optionValue !== null
    ? optionValue
    : (envName ? process.env[envName] : undefined);
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (raw === '0' || raw === 'false') return 0;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

function getPortPidPath(port, meshDir = getMeshDir()) {
  const normalizedPort = normalizePort(port);
  return path.join(meshDir, `daemon.${normalizedPort}.pid`);
}

function getDefaultPidPath(meshDir = getMeshDir()) {
  return path.join(meshDir, 'daemon.pid');
}

function unlinkIgnoreEnoent(filePath, meshDir = getMeshDir()) {
  try {
    safeUnlinkSync(filePath, { baseDir: meshDir });
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

class IntercomDaemon {
  constructor(options = {}) {
    this.port = options.port !== undefined ? options.port : getPort();
    this.host = '127.0.0.1'; // Invariant: Local loopback only!
    this.server = null;
    this.sseClients = new Map(); // agentName -> Set<http.ServerResponse>
    this.observerClients = new Set(); // Observer-only SSE streams (do not drain inboxes or appear in connectedPeers)
    this.pidFile = getDefaultPidPath();
    this.heartbeatTimer = null;
    this.compactionTimer = null;
    this._compactionRunning = false;
    this.maxSseClients = parsePositiveIntOption(options.maxSseClients, 'INTERCOM_MAX_SSE_CLIENTS', DEFAULT_MAX_SSE_CLIENTS);
    this.maxSseClientsPerAgent = parsePositiveIntOption(
      options.maxSseClientsPerAgent,
      'INTERCOM_MAX_SSE_CLIENTS_PER_AGENT',
      DEFAULT_MAX_SSE_CLIENTS_PER_AGENT
    );
    this.maxSseBacklog = parsePositiveIntOption(options.maxSseBacklog, 'INTERCOM_MAX_SSE_BACKLOG', DEFAULT_MAX_SSE_BACKLOG);
    this.sseRetryAfterSeconds = parsePositiveIntOption(options.sseRetryAfterSeconds, null, DEFAULT_SSE_RETRY_AFTER_SECONDS);
    this.compactIntervalMs = parseCompactIntervalOption(
      options.compactIntervalMs,
      'INTERCOM_COMPACT_INTERVAL_MS',
      DEFAULT_COMPACT_INTERVAL_MS
    );
    this.compactOptions = (options.compactOptions && typeof options.compactOptions === 'object')
      ? { ...options.compactOptions }
      : {};
    this._compactFn = typeof options.compactMailboxes === 'function' ? options.compactMailboxes : compactMailboxes;
    this._explicitAuthToken = options.authToken || null;
    this.strictAgentAuth = typeof options.strictAgentAuth === 'boolean' ? options.strictAgentAuth : undefined;
    this.authToken = null;
    this._ownedTokenFiles = [];
    this._writeMessage = typeof options.writeMessage === 'function' ? options.writeMessage : writeMessage;
  }

  /**
   * Starts the loopback daemon HTTP server
   * @returns {Promise<http.Server>}
   */
  async start() {
    if (this.server) {
      return this.server;
    }

    const hasExplicitToken = typeof this._explicitAuthToken === 'string' && Boolean(this._explicitAuthToken.trim());
    const authInit = initServerAuthToken({ token: this._explicitAuthToken, persist: false });
    this.authToken = authInit.token;
    this._ownedTokenFiles = [...authInit.ownedFiles];

    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handleRequest(req, res));

      this.server.on('error', (err) => {
        cleanupServerAuthToken(this.authToken, this._ownedTokenFiles);
        this._ownedTokenFiles = [];
        this.server = null;
        if (err.code === 'EADDRINUSE') {
          // Port collision: check if an existing daemon is healthy
          this.checkExistingDaemon()
            .then(isRunning => {
              if (isRunning) {
                const error = new Error(`Port ${this.port} is already in use by an active healthy Intercom daemon`);
                error.code = 'EADDRINUSE_HEALTHY';
                reject(error);
              } else {
                reject(err);
              }
            })
            .catch(() => reject(err));
        } else {
          reject(err);
        }
      });

      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address();
        if (addr && typeof addr === 'object' && addr.port) {
          this.port = addr.port;
        }
        if (!hasExplicitToken) {
          const portFiles = persistServerAuthToken(this.authToken, this.port);
          for (const f of portFiles) {
            if (!this._ownedTokenFiles.includes(f)) {
              this._ownedTokenFiles.push(f);
            }
          }
        }
        this.writePidFile();
        this.startHeartbeatBroadcast();
        this.startPeriodicCompaction();
        resolve(this.server);
      });
    });
  }

  /**
   * Graceful shutdown of the daemon
   */
  async stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.compactionTimer) {
      clearInterval(this.compactionTimer);
      this.compactionTimer = null;
    }

    // Close all active SSE streams
    for (const clientSet of this.sseClients.values()) {
      for (const res of clientSet) {
        try {
          if (!res.destroyed && !res.writableEnded) {
            res.write('event: shutdown\ndata: {"status": "DAEMON_SHUTDOWN"}\n\n');
            res.end();
          }
        } catch {}
        try { res.destroy(); } catch {}
      }
    }
    this.sseClients.clear();

    for (const res of this.observerClients) {
      try {
        if (!res.destroyed && !res.writableEnded) {
          res.write('event: shutdown\ndata: {"status": "DAEMON_SHUTDOWN"}\n\n');
          res.end();
        }
      } catch {}
      try { res.destroy(); } catch {}
    }
    this.observerClients.clear();
    this._syncSseClientMetric();

    if (this.server) {
      try {
        if (typeof this.server.closeAllConnections === 'function') {
          this.server.closeAllConnections();
        }
      } catch {}
      await new Promise((resolve) => {
        this.server.close(() => resolve());
      });
      this.server = null;
    }

    this.removePidFile();
    cleanupServerAuthToken(this.authToken, this._ownedTokenFiles);
    this._ownedTokenFiles = [];
  }

  _isDeadSseSocket(clientRes) {
    return !clientRes || clientRes.destroyed || clientRes.writableEnded || Boolean(clientRes.socket && clientRes.socket.destroyed);
  }

  _pruneDeadSseClients() {
    let removed = false;
    for (const [agent, clientSet] of Array.from(this.sseClients.entries())) {
      for (const res of Array.from(clientSet)) {
        if (this._isDeadSseSocket(res)) {
          clientSet.delete(res);
          removed = true;
        }
      }
      if (clientSet.size === 0) {
        this.sseClients.delete(agent);
      }
    }
    for (const res of Array.from(this.observerClients)) {
      if (this._isDeadSseSocket(res)) {
        this.observerClients.delete(res);
        removed = true;
      }
    }
    if (removed) {
      this._syncSseClientMetric();
    }
  }

  _getTotalSseClientCount() {
    let total = this.observerClients.size;
    for (const clientSet of this.sseClients.values()) {
      total += clientSet.size;
    }
    return total;
  }

  _syncSseClientMetric() {
    try {
      metrics.recordSseClientCount(this._getTotalSseClientCount());
    } catch {}
  }

  _sendSseLimitExceeded(res, message, reason = 'global_limit') {
    try { metrics.recordSseRejection(reason); } catch {}
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(429, getSecurityHeaders({
      'Content-Type': 'application/json',
      'Retry-After': String(this.sseRetryAfterSeconds)
    }));
    res.end(JSON.stringify({ error: message }));
  }

  _removeSseClient(agentName, clientRes) {
    const clientSet = this.sseClients.get(agentName);
    if (!clientSet) return;
    const deleted = clientSet.delete(clientRes);
    if (clientSet.size === 0) {
      this.sseClients.delete(agentName);
    }
    if (deleted) {
      this._syncSseClientMetric();
    }
  }

  _writeSsePacket(agentName, clientRes, packet) {
    if (!clientRes || clientRes.destroyed || clientRes.writableEnded) {
      this._removeSseClient(agentName, clientRes);
      return false;
    }
    try {
      const ok = clientRes.write(packet);
      if (!ok && clientRes.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        this._removeSseClient(agentName, clientRes);
        try { metrics.recordSseEviction('backpressure'); } catch {}
        try { clientRes.destroy(); } catch {}
        return false;
      }
      return true;
    } catch {
      this._removeSseClient(agentName, clientRes);
      try { metrics.recordSseEviction('write_error'); } catch {}
      try { clientRes.destroy(); } catch {}
      return false;
    }
  }

  _writeObserverPacket(clientRes, packet) {
    if (!clientRes || clientRes.destroyed || clientRes.writableEnded) {
      if (this.observerClients.delete(clientRes)) {
        this._syncSseClientMetric();
      }
      return false;
    }
    try {
      const ok = clientRes.write(packet);
      if (!ok && clientRes.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        if (this.observerClients.delete(clientRes)) {
          this._syncSseClientMetric();
        }
        try { metrics.recordSseEviction('backpressure'); } catch {}
        try { clientRes.destroy(); } catch {}
        return false;
      }
      return true;
    } catch {
      if (this.observerClients.delete(clientRes)) {
        this._syncSseClientMetric();
      }
      try { metrics.recordSseEviction('write_error'); } catch {}
      try { clientRes.destroy(); } catch {}
      return false;
    }
  }

  _notifyObservers(packet) {
    for (const clientRes of Array.from(this.observerClients)) {
      this._writeObserverPacket(clientRes, packet);
    }
  }

  broadcastEvent(type, payload) {
    const data = JSON.stringify({ type, timestamp: new Date().toISOString(), payload });
    const packet = `event: ${type}\ndata: ${data}\n\n`;
    this._notifyObservers(packet);
  }

  /**
   * Core request dispatcher unified with central router.js
   */
  handleRequest(req, res) {
    return handleRequest(req, res, {
      AUTO_REPLY_ENABLED: false,
      authToken: this.authToken,
      strictAgentAuth: this.strictAgentAuth,
      sseClients: new Set(),
      getHealth: () => ({
        status: 'ONLINE',
        pid: process.pid,
        uptime: process.uptime(),
        port: this.port,
        version: '2.0.0',
        timestamp: new Date().toISOString()
      }),
      getPeers: async () => ({
        connectedPeers: Array.from(this.sseClients.keys()),
        registeredAgents: await listActiveAgents(),
        mailboxes: await listActiveMailboxes()
      }),
      handleSend: (body, principal) => this.handleSend(body, principal),
      handleSseConnect: (rq, rs, parsedUrl, principal) => {
        const agentName = parsedUrl.searchParams ? parsedUrl.searchParams.get('agent') : null;
        const mode = parsedUrl.searchParams ? parsedUrl.searchParams.get('mode') : null;
        if (!agentName || mode === 'observer') {
          return this.handleObserverSseConnect(rq, rs, principal);
        }
        return this.handleSseConnect(agentName, rq, rs, principal);
      },
      handleInterrupt: (body, principal) => this.handleInterrupt(body, principal),
      onShutdown: () => this.stop(),
      broadcastEvent: (type, payload) => this.broadcastEvent(type, payload),
      dispatchMessage: async (from, to, message) => {
        const startMs = performance.now();
        const envelope = MessageEnvelope.create({
          sender: from,
          recipient: to,
          type: 'task_dispatch',
          payload: { message }
        });
        await writeMessage(to, envelope);
        const packet = `event: message\ndata: ${JSON.stringify(envelope.toJSON())}\n\n`;
        const clientSet = this.sseClients.get(envelope.recipient);
        let deliveredCount = 0;
        if (clientSet && clientSet.size > 0) {
          for (const clientRes of Array.from(clientSet)) {
            if (this._writeSsePacket(envelope.recipient, clientRes, packet)) {
              deliveredCount++;
            }
          }
        }
        if (deliveredCount > 0) {
          metrics.recordFastQueueDelivery('fast_path_sse');
        }
        metrics.recordMessageDelivered(
          envelope.type,
          envelope.recipient,
          deliveredCount > 0 ? 'delivered_fast_path' : 'delivered_safe_path',
          Math.max(0.01, performance.now() - startMs),
          deliveredCount > 0 ? 'fast_path_sse' : 'safe_path_disk'
        );
        this._notifyObservers(packet);
        return {
          id: envelope.id,
          from,
          to,
          message,
          timestamp: envelope.timestamp,
          read: false,
          envelope: envelope.toJSON()
        };
      }
    });
  }

  /**
   * Handles message send with Fast-Path in-memory delivery and durable Safe-Path discrete persistence
   */
  async handleSend(body = {}, principal = null) {
    const startMs = performance.now();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      const err = new Error('Request body must be a JSON object');
      err.statusCode = 400;
      throw err;
    }

    if (principal) {
      if (principal.role === 'observer') {
        const err = new Error('Forbidden: observer token is read-only');
        err.statusCode = 403;
        throw err;
      }
      if (principal.role === 'admin' && principal.isMaster && isStrictAgentAuthEnabled(this.strictAgentAuth)) {
        const err = new Error('Forbidden: strict agent auth requires a scoped agent token');
        err.statusCode = 403;
        throw err;
      }
      if (principal.role === 'agent') {
        for (const candidate of [body.sender, body.from]) {
          if (candidate !== undefined && candidate !== null && String(candidate).trim() !== '') {
            let cleanSender;
            try {
              cleanSender = validateAgentName(String(candidate));
            } catch {
              const err = new Error('Forbidden: sender does not match authenticated agent');
              err.statusCode = 403;
              throw err;
            }
            if (cleanSender !== principal.agent) {
              const err = new Error('Forbidden: sender does not match authenticated agent');
              err.statusCode = 403;
              throw err;
            }
          }
        }
        body = { ...body, sender: principal.agent, from: principal.agent };
      }
    }

    const sender = body.sender || body.from;
    const recipient = body.recipient || body.to;
    const hasPayload = body.payload !== undefined && body.payload !== null && (
      typeof body.payload === 'object' ||
      (typeof body.payload === 'string' && body.payload.length > 0)
    );
    const hasMessage = typeof body.message === 'string'
      ? body.message.length > 0
      : (body.message !== undefined && body.message !== null && body.message !== '');
    const hasBody = typeof body.body === 'string'
      ? body.body.length > 0
      : (body.body !== undefined && body.body !== null && body.body !== '');

    if (!sender || !recipient || !(hasPayload || hasMessage || hasBody)) {
      const err = new Error('Missing required fields: sender (or from), recipient (or to), and message content (payload, message, or body)');
      err.statusCode = 400;
      throw err;
    }

    if (body.id !== undefined && (typeof body.id !== 'string' || !UUID_REGEX.test(body.id))) {
      const err = new Error('Field "id" must be a valid UUID string if provided');
      err.statusCode = 400;
      throw err;
    }

    if (body.read !== undefined && body.read !== false) {
      const err = new Error('Field "read" cannot be set to a forged value on send');
      err.statusCode = 400;
      throw err;
    }

    const forgedFields = ['readAt', 'status', 'statusUpdatedAt', 'result', 'deadLetterReason'];
    for (const field of forgedFields) {
      if (body[field] !== undefined) {
        const err = new Error(`Field "${field}" is server-managed and cannot be supplied on send`);
        err.statusCode = 400;
        throw err;
      }
    }

    if (body.ttl !== undefined && (!Number.isInteger(body.ttl) || body.ttl <= 0)) {
      const err = new Error('Field "ttl" must be a positive integer representing milliseconds');
      err.statusCode = 400;
      throw err;
    }
    if (body.ttlMs !== undefined && (!Number.isInteger(body.ttlMs) || body.ttlMs <= 0)) {
      const err = new Error('Field "ttlMs" must be a positive integer representing milliseconds');
      err.statusCode = 400;
      throw err;
    }
    if (body.metadata !== undefined && (typeof body.metadata !== 'object' || body.metadata === null || Array.isArray(body.metadata))) {
      const err = new Error('Field "metadata" must be an object if provided');
      err.statusCode = 400;
      throw err;
    }
    if (body.metadata && body.metadata.read !== undefined && body.metadata.read !== false) {
      const err = new Error('Field "metadata.read" cannot be set to a forged value on send');
      err.statusCode = 400;
      throw err;
    }

    let validatedExpiresAt;
    if (body.ttl === undefined && body.ttlMs === undefined && body.expiresAt !== undefined) {
      let parsedExpiresAt = NaN;
      if (typeof body.expiresAt === 'number') {
        parsedExpiresAt = body.expiresAt;
      } else if (typeof body.expiresAt === 'string') {
        parsedExpiresAt = Date.parse(body.expiresAt);
      }
      if (!Number.isFinite(parsedExpiresAt) || parsedExpiresAt <= Date.now()) {
        const err = new Error('Field "expiresAt" must be a finite future timestamp');
        err.statusCode = 400;
        throw err;
      }
      validatedExpiresAt = Math.trunc(parsedExpiresAt);
    }

    const createOptions = {
      sender,
      recipient,
      type: body.type || 'task_dispatch',
      priority: body.priority || 'NORMAL',
      correlationId: body.correlationId || body.correlation_id,
      parentId: body.parentId || body.parent_id
    };
    if (body.id !== undefined) {
      createOptions.id = typeof body.id === 'string' ? body.id.toLowerCase() : body.id;
    }
    if (body.payload !== undefined && body.payload !== null) {
      createOptions.payload = body.payload;
    }
    if (!Array.isArray(body.payload)) {
      if (body.message !== undefined) createOptions.message = body.message;
      if (body.body !== undefined) createOptions.body = body.body;
    }
    if (body.ttl !== undefined) createOptions.ttl = body.ttl;
    if (body.ttlMs !== undefined) createOptions.ttlMs = body.ttlMs;
    if (validatedExpiresAt !== undefined) createOptions.expiresAt = validatedExpiresAt;
    if (body.metadata !== undefined) {
      const sanitizedMetadata = { ...body.metadata };
      if (sanitizedMetadata.read === false) {
        delete sanitizedMetadata.read;
      }
      if (Object.keys(sanitizedMetadata).length > 0 || !Object.prototype.hasOwnProperty.call(body.metadata, 'read')) {
        createOptions.metadata = sanitizedMetadata;
      }
    }

    let envelope;
    try {
      envelope = MessageEnvelope.create(createOptions);
      if (envelope && typeof envelope.id === 'string') {
        envelope.id = envelope.id.toLowerCase();
      }
    } catch (err) {
      if (err && !Number.isInteger(err.statusCode)) err.statusCode = 400;
      throw err;
    }

    const resolvedRecipient = envelope.recipient;

    if (principal && principal.role === 'agent' && String(envelope.type || '').toLowerCase() === 'interrupt' && resolvedRecipient !== principal.agent) {
      const { loadMcpAcl, isAclAuthorized } = require('../mcp/server');
      const acl = loadMcpAcl();
      if (!isAclAuthorized(acl, principal.agent, 'interrupt', resolvedRecipient)) {
        const err = new Error(`Forbidden: agent "${principal.agent}" is not authorized to interrupt "${resolvedRecipient}"`);
        err.statusCode = 403;
        throw err;
      }
    }

    // Persist durably to the discrete file-mesh BEFORE Fast-Path SSE fanout
    let writeResult;
    try {
      const writeFn = this._writeMessage ? this._writeMessage.bind(this) : writeMessage;
      const writeOpts = body.id !== undefined ? { noOverwrite: true } : {};
      writeResult = await writeFn(resolvedRecipient, envelope, writeOpts);
    } catch (err) {
      if (err && err.name !== 'SecurityError' && !Number.isInteger(err.statusCode)) {
        err.statusCode = 500;
      }
      throw err;
    }

    // Fast-Path: In-memory live delivery only after durable persistence succeeds
    const clientSet = this.sseClients.get(resolvedRecipient);
    const ssePacket = `event: message\ndata: ${JSON.stringify(envelope.toJSON())}\n\n`;
    let deliveredCount = 0;
    if (clientSet && clientSet.size > 0) {
      for (const clientRes of Array.from(clientSet)) {
        if (this._writeSsePacket(resolvedRecipient, clientRes, ssePacket)) {
          deliveredCount++;
        }
      }
    }
    this._notifyObservers(ssePacket);

    const latencyMs = Math.max(0.01, performance.now() - startMs);

    if (deliveredCount > 0) {
      metrics.recordFastQueueDelivery('fast_path_sse');
      metrics.recordMessageDelivered(envelope.type, resolvedRecipient, 'delivered_fast_path', latencyMs, 'fast_path_sse');
      return {
        status: 'DELIVERED_FAST_PATH',
        messageId: envelope.id,
        deliveredClients: deliveredCount,
        path: writeResult && writeResult.path,
        envelope: envelope.toJSON()
      };
    }

    metrics.recordMessageDelivered(envelope.type, resolvedRecipient, 'delivered_safe_path', latencyMs, 'safe_path_disk');
    return {
      status: 'DELIVERED_SAFE_PATH',
      messageId: envelope.id,
      path: writeResult && writeResult.path,
      envelope: envelope.toJSON()
    };
  }

  /**
   * Handles observer SSE connection (no agent inbox draining; receives live mesh traffic)
   */
  handleObserverSseConnect(req, res, principal = null) {
    let resolvedPrincipal = principal;
    if (!resolvedPrincipal) {
      const auth = authenticateRequest(req, this.authToken);
      if (!auth.authorized) {
        sendError(res, 'Unauthorized', 401);
        return;
      }
      resolvedPrincipal = auth.principal;
    }

    if (resolvedPrincipal.role !== 'observer' && resolvedPrincipal.role !== 'admin') {
      sendError(res, 'Forbidden: agent token cannot subscribe to observer stream', 403);
      return;
    }

    this._pruneDeadSseClients();
    if (this._getTotalSseClientCount() >= this.maxSseClients) {
      this._sendSseLimitExceeded(res, `Too Many Requests: global SSE connection limit (${this.maxSseClients}) reached`, 'global_limit');
      return;
    }

    res.writeHead(200, getSecurityHeaders({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    }));

    this.observerClients.add(res);
    this._syncSseClientMetric();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (this.observerClients.delete(res)) {
        this._syncSseClientMetric();
      }
      req.removeListener('close', cleanup);
      req.removeListener('error', cleanup);
      req.removeListener('timeout', cleanup);
      res.removeListener('close', cleanup);
      res.removeListener('error', cleanup);
      res.removeListener('timeout', cleanup);
      res.removeListener('finish', cleanup);
      try { if (!res.writableEnded) res.end(); } catch {}
    };

    req.on('close', cleanup);
    req.on('error', cleanup);
    req.on('timeout', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    res.on('timeout', cleanup);
    res.on('finish', cleanup);

    const ok = this._writeObserverPacket(res, `: connected observer at ${new Date().toISOString()}\n\n`);
    if (!ok) {
      cleanup();
    }
  }

  /**
   * Handles SSE connection registration and inbox backlog draining
   */
  async handleSseConnect(rawAgentName, req, res, principal = null) {
    let resolvedPrincipal = principal;
    if (!resolvedPrincipal) {
      const auth = authenticateRequest(req, this.authToken);
      if (!auth.authorized) {
        sendError(res, 'Unauthorized', 401);
        return;
      }
      resolvedPrincipal = auth.principal;
    }

    let agentName;
    try {
      agentName = validateAgentName(rawAgentName);
    } catch (e) {
      this.sendJson(res, 400, { error: e.message });
      return;
    }

    if (resolvedPrincipal.role === 'observer') {
      sendError(res, 'Forbidden: observer token cannot attach to per-agent SSE stream', 403);
      return;
    }
    if (resolvedPrincipal.role === 'agent' && resolvedPrincipal.agent !== agentName) {
      sendError(res, 'Forbidden: token is not authorized for requested agent', 403);
      return;
    }
    if (resolvedPrincipal.role === 'admin' && resolvedPrincipal.isMaster && isStrictAgentAuthEnabled(this.strictAgentAuth)) {
      sendError(res, 'Forbidden: strict agent auth requires a scoped agent token', 403);
      return;
    }

    this._pruneDeadSseClients();

    if (this._getTotalSseClientCount() >= this.maxSseClients) {
      this._sendSseLimitExceeded(res, `Too Many Requests: global SSE connection limit (${this.maxSseClients}) reached`, 'global_limit');
      return;
    }

    const existingAgentSet = this.sseClients.get(agentName);
    if (existingAgentSet && existingAgentSet.size >= this.maxSseClientsPerAgent) {
      this._sendSseLimitExceeded(
        res,
        `Too Many Requests: per-agent SSE connection limit (${this.maxSseClientsPerAgent}) reached for "${agentName}"`,
        'per_agent_limit'
      );
      return;
    }

    // Set SSE headers with baseline security headers
    res.writeHead(200, getSecurityHeaders({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    }));

    // Register in active clients map
    if (!this.sseClients.has(agentName)) {
      this.sseClients.set(agentName, new Set());
    }
    const clientSet = this.sseClients.get(agentName);
    clientSet.add(res);
    this._syncSseClientMetric();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this._removeSseClient(agentName, res);
      req.removeListener('close', cleanup);
      req.removeListener('error', cleanup);
      req.removeListener('timeout', cleanup);
      res.removeListener('close', cleanup);
      res.removeListener('error', cleanup);
      res.removeListener('timeout', cleanup);
      res.removeListener('finish', cleanup);
      try { if (!res.writableEnded) res.end(); } catch {}
    };

    req.on('close', cleanup);
    req.on('error', cleanup);
    req.on('timeout', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    res.on('timeout', cleanup);
    res.on('finish', cleanup);

    const handshakeOk = this._writeSsePacket(agentName, res, `: connected at ${new Date().toISOString()}\n\n`);
    if (!handshakeOk) {
      cleanup();
      return;
    }

    // Drain bounded pending discrete inbox messages (deliverable unread only)
    try {
      const pending = await readInboxAsync(agentName, {
        limit: this.maxSseBacklog,
        unreadOnly: true,
        deliverableOnly: true
      });
      for (const env of pending) {
        if (cleaned) break;
        if (isSuppressedEnvelope(env)) continue;
        const ok = this._writeSsePacket(
          agentName,
          res,
          `event: message\ndata: ${JSON.stringify(env.toJSON ? env.toJSON() : env)}\n\n`
        );
        if (!ok) {
          cleanup();
          break;
        }
      }
    } catch (err) {
      try { metrics.recordBackgroundError('sse_backlog'); } catch {}
      logStructuredError({
        event: 'background_error',
        subsystem: 'sse_backlog',
        route: '/api/intercom/events',
        err
      });
    }
  }

  /**
   * Handles incoming interruption request.
   * Persists Safe-Path artifacts (envelope + flag file) BEFORE Fast-Path SSE fanout
   * and fails closed (HTTP 400 for SecurityError, HTTP 500 otherwise) on persistence errors.
   */
  async handleInterrupt(body = {}, principal = null) {
    const reqBody = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
    if (principal) {
      if (principal.role === 'observer') {
        const err = new Error('Forbidden: observer token is read-only');
        err.statusCode = 403;
        throw err;
      }
      if (principal.role === 'admin' && principal.isMaster && isStrictAgentAuthEnabled(this.strictAgentAuth)) {
        const err = new Error('Forbidden: strict agent auth requires a scoped agent token');
        err.statusCode = 403;
        throw err;
      }
    }
    const agent = reqBody.agent || reqBody.target;
    const reason = reqBody.reason || 'User requested immediate interruption';
    const cleanAgent = validateAgentName(agent);

    if (principal && principal.role === 'agent' && cleanAgent !== principal.agent) {
      const { loadMcpAcl, isAclAuthorized } = require('../mcp/server');
      const acl = loadMcpAcl();
      if (!isAclAuthorized(acl, principal.agent, 'interrupt', cleanAgent)) {
        const err = new Error(`Forbidden: agent "${principal.agent}" is not authorized to interrupt "${cleanAgent}"`);
        err.statusCode = 403;
        throw err;
      }
    }

    // Persist durably via Safe-Path file-mesh BEFORE Fast-Path SSE fanout (prevent recursive HTTP loop)
    const interrupter = require('./interrupter');
    const rawOpts = (reqBody.options && typeof reqBody.options === 'object' && !Array.isArray(reqBody.options))
      ? reqBody.options
      : {};
    const safeOptions = sanitizeInterruptOptions(
      principal && principal.role === 'agent'
        ? { ...rawOpts, sender: principal.agent }
        : rawOpts
    );
    const interruptResult = await interrupter.interruptAgent(cleanAgent, reason, safeOptions);

    if (!interrupter.isSafePathInterruptPersisted(interruptResult)) {
      throw interrupter.createSafePathInterruptError(interruptResult);
    }

    // Fast-Path: Only push real-time SSE interrupt event after durable persistence succeeds
    const clientSet = this.sseClients.get(cleanAgent);
    let sseNotified = false;
    if (clientSet && clientSet.size > 0) {
      const interruptPayload = JSON.stringify({
        type: 'interrupt',
        priority: 'CRITICAL',
        target: cleanAgent,
        reason,
        timestamp: new Date().toISOString()
      });
      const packet = `event: interrupt\ndata: ${interruptPayload}\n\n`;
      for (const clientRes of Array.from(clientSet)) {
        if (this._writeSsePacket(cleanAgent, clientRes, packet)) {
          sseNotified = true;
        }
      }
    }

    return {
      status: 'INTERRUPTED',
      fastPathSseNotified: sseNotified,
      details: interruptResult
    };
  }

  startHeartbeatBroadcast() {
    this.heartbeatTimer = setInterval(() => {
      const ping = `: ping ${Date.now()}\n\n`;
      for (const [agent, clientSet] of Array.from(this.sseClients.entries())) {
        for (const res of Array.from(clientSet)) {
          this._writeSsePacket(agent, res, ping);
        }
      }
      this._notifyObservers(ping);
    }, 15000);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  startPeriodicCompaction() {
    if (!this.compactIntervalMs || this.compactIntervalMs <= 0) return;
    if (this.compactionTimer) {
      clearInterval(this.compactionTimer);
      this.compactionTimer = null;
    }
    this.compactionTimer = setInterval(() => {
      this.runCompactionTick().catch(() => {});
    }, this.compactIntervalMs);
    if (typeof this.compactionTimer.unref === 'function') {
      this.compactionTimer.unref();
    }
  }

  async runCompactionTick() {
    if (this._compactionRunning) {
      return { skipped: true };
    }
    this._compactionRunning = true;
    try {
      return await this._compactFn({ ...this.compactOptions });
    } catch (err) {
      try { metrics.recordBackgroundError('compaction'); } catch {}
      logStructuredError({
        event: 'background_error',
        subsystem: 'compaction',
        err
      });
      return null;
    } finally {
      this._compactionRunning = false;
    }
  }

  writePidFile() {
    const meshDir = getMeshDir();
    this.pidFile = getDefaultPidPath(meshDir);
    const portPidFile = getPortPidPath(this.port, meshDir);
    const payload = JSON.stringify({ pid: process.pid, port: this.port });
    try {
      safeMkdirSync(meshDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
      safeWriteFileSync(portPidFile, payload, { encoding: 'utf8', mode: FILE_MODE, baseDir: meshDir });
      safeWriteFileSync(this.pidFile, payload, { encoding: 'utf8', mode: FILE_MODE, baseDir: meshDir });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      metrics.recordBackgroundError('daemon');
      logStructuredError({
        event: 'daemon_pid_write_error',
        subsystem: 'daemon',
        operation: 'write_pid_file',
        err
      });
    }
  }

  removePidFile() {
    const meshDir = getMeshDir();
    let normalizedPort = null;
    let portPidFile = null;
    try {
      normalizedPort = normalizePort(this.port);
      portPidFile = getPortPidPath(normalizedPort, meshDir);
    } catch {}
    const defaultPidFile = getDefaultPidPath(meshDir);
    if (portPidFile) {
      try { unlinkIgnoreEnoent(portPidFile, meshDir); } catch {}
    }
    try {
      const defaultData = readPidData(defaultPidFile, meshDir);
      if (defaultData && (defaultData.pid === process.pid || (normalizedPort !== null && defaultData.port === normalizedPort))) {
        unlinkIgnoreEnoent(defaultPidFile, meshDir);
      }
    } catch {}
  }

  async checkExistingDaemon(timeoutMs = 250) {
    const status = await getDaemonStatus(this.port, { host: this.host, timeoutMs });
    return status.running === true;
  }

  readJsonBody(req) {
    return parseJsonBody(req);
  }

  sendJson(res, statusCode, data) {
    return sendJson(res, statusCode, data);
  }
}

/**
 * Starts daemon on specified port
 */
async function startDaemon(port = getPort()) {
  const daemon = new IntercomDaemon({ port });
  await daemon.start();
  return daemon;
}

function readPidData(filePath, meshDir = getMeshDir()) {
  try {
    const content = safeReadFileSync(filePath, 'utf8', { baseDir: meshDir }).trim();
    if (!content) return null;
    if (/^\d+$/.test(content)) {
      const pid = parseInt(content, 10);
      return Number.isInteger(pid) && pid > 0 ? { pid, port: null } : null;
    }
    const parsed = JSON.parse(content);
    if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      let parsedPort = null;
      if (parsed.port !== null && parsed.port !== undefined) {
        parsedPort = normalizePort(parsed.port);
      }
      return { pid: parsed.pid, port: parsedPort };
    }
  } catch {}
  return null;
}

function requestHttpShutdown(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/api/intercom/shutdown',
      method: 'POST',
      headers: getAuthHeaders(port, getMeshDir(), { allowDefaultFallback: false }),
      timeout: timeoutMs
    }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (isProcessZombie(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stops running daemon cleanly via HTTP shutdown before SIGTERM, respecting port argument.
 * Verifies daemon health before sending bearer credentials and verifies process identity
 * before sending SIGTERM, preserving PID files if an external process survives.
 */
async function stopDaemon(port = getPort()) {
  const normalizedPort = normalizePort(port);
  const meshDir = getMeshDir();
  const portPidFile = getPortPidPath(normalizedPort, meshDir);
  const defaultPidFile = getDefaultPidPath(meshDir);

  const portData = readPidData(portPidFile, meshDir);
  const defaultData = readPidData(defaultPidFile, meshDir);
  const matchingDefault = defaultData && (!defaultData.port || defaultData.port === normalizedPort) ? defaultData : null;
  const pidData = portData || matchingDefault;
  const targetPort = (pidData && pidData.port) || normalizedPort;

  const cleanupPidFiles = () => {
    try { unlinkIgnoreEnoent(portPidFile, meshDir); } catch {}
    if (matchingDefault) {
      try { unlinkIgnoreEnoent(defaultPidFile, meshDir); } catch {}
    }
  };

  // No PID file on disk: only issue HTTP shutdown if health probe confirms an online Intercom daemon
  if (!pidData) {
    const status = await getDaemonStatus(targetPort, { timeoutMs: 500 });
    if (!status.running) {
      return false;
    }
    const gracefulSent = await requestHttpShutdown(targetPort, 1500);
    if (!gracefulSent) {
      return false;
    }
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      const check = await getDaemonStatus(targetPort, { timeoutMs: 200 });
      if (!check.running) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return true;
  }

  // Dead external PID: clean stale PID files and report not stopped (false)
  if (pidData.pid !== process.pid && !isPidAlive(pidData.pid)) {
    cleanupPidFiles();
    return false;
  }

  // 1. Probe daemon health before sending bearer credentials or signaling
  const status = await getDaemonStatus(targetPort, { timeoutMs: 500 });
  if (status.conflict) {
    return false;
  }

  const healthPid = status.running && status.details ? status.details.pid : null;
  if (status.running && healthPid !== pidData.pid) {
    return false;
  }

  const verifiedByHealth = Boolean(status.running && healthPid === pidData.pid);

  // 2. Attempt graceful HTTP shutdown only when health probe verified this Intercom daemon
  let gracefulSent = false;
  if (verifiedByHealth) {
    gracefulSent = await requestHttpShutdown(targetPort, 1500);
    if (gracefulSent) {
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        if (pidData.pid !== process.pid && !isPidAlive(pidData.pid)) break;
        if (pidData.pid === process.pid && !fs.existsSync(portPidFile)) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  // Preserve in-process HTTP shutdown test behavior without signaling process.pid
  if (pidData.pid === process.pid) {
    if (!gracefulSent) {
      return false;
    }
    cleanupPidFiles();
    return true;
  }

  // External daemon exited cleanly via HTTP shutdown
  if (!isPidAlive(pidData.pid)) {
    cleanupPidFiles();
    return true;
  }

  // 3. Fallback to SIGTERM only after verifying ownership (health probe or OS process identity)
  const verifiedOwnership = verifiedByHealth || isIntercomDaemonProcess(pidData.pid, targetPort);
  if (!verifiedOwnership) {
    return false;
  }

  try {
    process.kill(pidData.pid, 'SIGTERM');
  } catch (err) {
    if (!err || err.code !== 'ESRCH') {
      return false;
    }
  }

  const killDeadline = Date.now() + 500;
  while (Date.now() < killDeadline && isPidAlive(pidData.pid)) {
    await new Promise((r) => setTimeout(r, 25));
  }

  if (isPidAlive(pidData.pid)) {
    return false;
  }

  cleanupPidFiles();
  return true;
}

/**
 * Queries running daemon status with strict Intercom health payload validation.
 * Distinguishes running, offline, and port_conflict states.
 * @param {number} port
 * @param {{ host?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ running: boolean, conflict: boolean, state: 'running'|'offline'|'port_conflict', reason: string|null, statusCode: number|null, details: object|null }>}
 */
async function getDaemonStatus(port = getPort(), options = {}) {
  const hostname = (options && options.host) || '127.0.0.1';
  const timeout = (options && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0)
    ? Math.min(1000, Math.max(50, options.timeoutMs))
    : 1000;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request({
      hostname,
      port,
      path: '/api/intercom/health',
      method: 'GET',
      timeout
    }, (res) => {
      const statusCode = res.statusCode || 0;
      const chunks = [];
      let totalBytes = 0;

      res.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_HEALTH_RESPONSE_BYTES) {
          res.destroy();
          req.destroy();
          finish({
            running: false,
            conflict: true,
            state: 'port_conflict',
            reason: 'oversized non-Intercom HTTP response',
            statusCode,
            details: null
          });
          return;
        }
        chunks.push(buf);
      });

      res.on('end', () => {
        if (settled) return;
        if (statusCode !== 200) {
          finish({
            running: false,
            conflict: true,
            state: 'port_conflict',
            reason: `HTTP ${statusCode} from non-Intercom server`,
            statusCode,
            details: null
          });
          return;
        }

        const body = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(body);
        } catch {
          finish({
            running: false,
            conflict: true,
            state: 'port_conflict',
            reason: 'non-JSON response from non-Intercom server',
            statusCode,
            details: null
          });
          return;
        }

        if (!isValidIntercomHealthPayload(parsed)) {
          finish({
            running: false,
            conflict: true,
            state: 'port_conflict',
            reason: 'unexpected JSON payload on /api/intercom/health',
            statusCode,
            details: null
          });
          return;
        }

        finish({
          running: true,
          conflict: false,
          state: 'running',
          reason: null,
          statusCode: 200,
          details: parsed
        });
      });

      res.on('error', (err) => {
        finish({
          running: false,
          conflict: false,
          state: 'offline',
          reason: (err && (err.code || err.message)) || 'response stream error',
          statusCode: null,
          details: null
        });
      });

      res.on('close', () => {
        if (!settled && !res.complete) {
          finish({
            running: false,
            conflict: false,
            state: 'offline',
            reason: 'connection closed before health response completed',
            statusCode: null,
            details: null
          });
        }
      });
    });

    req.on('error', (err) => {
      finish({
        running: false,
        conflict: false,
        state: 'offline',
        reason: (err && (err.code || err.message)) || 'connection failed',
        statusCode: null,
        details: null
      });
    });

    req.on('timeout', () => {
      req.destroy();
      finish({
        running: false,
        conflict: false,
        state: 'offline',
        reason: 'request timed out',
        statusCode: null,
        details: null
      });
    });

    req.end();
  });
}

module.exports = {
  IntercomDaemon,
  startDaemon,
  stopDaemon,
  getDaemonStatus,
  isValidIntercomHealthPayload,
  MAX_HEALTH_RESPONSE_BYTES
};
