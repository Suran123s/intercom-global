// src/routes/router.js - Central HTTP Router and Endpoint Dispatcher
const { getPort } = require('../config');
const { readInboxAsync, clearInbox, checkAndMarkReadAsync, sendChannelMessageAsync, readChannelAsync, listChannelsAsync, broadcastToAgents, listActiveMailboxes, validateAgentName } = require('../core/mesh');
const { metrics, logStructuredError } = require('../core/metrics');
const { updateMessageStatusAsync, getMessageStatusAsync, getDlqAsync, clearDlqAsync, validateMessageStatus } = require('../core/dlq');
const { spawnAgent } = require('../controllers/spawner');
const {
  generateAgentCard,
  processA2AMessageAsync,
  getA2ATaskAsync,
  isJsonRpcRequest,
  handleA2AJsonRpc,
  createJsonRpcError,
  JSON_RPC_ERRORS,
  syncA2ATaskFromMeshAckAsync
} = require('../bridges/a2a');
const {
  isAuthorizedRequest,
  getSecurityHeaders,
  validateLoopbackHost,
  resolveCanonicalBaseUrl,
  sanitizeInterruptOptions
} = require('../core/auth');

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB strict cap
const BODY_TIMEOUT_MS = 10000;

function setCorsHeaders(req, res) {
  const requestOrigin = req.headers ? req.headers.origin : null;
  const configuredOrigins = process.env.ALLOWED_ORIGINS || process.env.INTERCOM_ALLOWED_ORIGINS;

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Vary', 'Origin');

  if (configuredOrigins) {
    const allowedList = configuredOrigins.split(',').map(o => o.trim()).filter(Boolean);
    if (allowedList.includes('*')) {
      return { wildcardRejected: true };
    }

    if (requestOrigin && allowedList.includes(requestOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
    }
    return { wildcardRejected: false };
  } else if (requestOrigin) {
    try {
      if (requestOrigin !== 'null') {
        const originUrl = new URL(requestOrigin);
        if (
          originUrl.protocol === 'http:' &&
          (originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1' || originUrl.hostname === '[::1]')
        ) {
          res.setHeader('Access-Control-Allow-Origin', requestOrigin);
        }
      }
    } catch {}
  }
  return { wildcardRejected: false };
}

function sendError(res, err, statusCode = 400) {
  if (res.writableEnded || res.destroyed) return;
  const code = (err && Number.isInteger(err.statusCode)) ? err.statusCode : statusCode;
  if (code >= 500) {
    logStructuredError({
      event: 'http_error',
      method: res._intercomMethod,
      route: res._intercomHttpTelemetry && res._intercomHttpTelemetry.route,
      statusCode: code,
      err
    });
  }
  const rawMessage = typeof err === 'string' ? err : (err && err.message ? err.message : 'Unknown error');
  const message = code >= 500 ? 'Internal server error' : rawMessage;
  if (!res.headersSent) {
    const extraHeaders = { 'Content-Type': 'application/json' };
    if (code === 401) {
      extraHeaders['WWW-Authenticate'] = 'Bearer realm="intercom-global"';
    }
    if (code === 413 || code === 408) {
      extraHeaders.Connection = 'close';
    }
    res.writeHead(code, getSecurityHeaders(extraHeaders));
  }
  return res.end(JSON.stringify({ error: message }));
}

function sendJson(res, statusCode, data) {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) {
    res.writeHead(statusCode, getSecurityHeaders({ 'Content-Type': 'application/json' }));
  }
  return res.end(JSON.stringify(data, null, 2));
}

function isJsonContentType(headerValue) {
  if (typeof headerValue !== 'string') return false;
  const mediaType = headerValue.split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

function parseJsonBody(req, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_BODY_BYTES;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : BODY_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('close', onClose);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      const err = new Error('Request body read timed out');
      err.statusCode = 408;
      try { req.destroy(); } catch {}
      fail(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      totalBytes += buf.length;
      if (totalBytes > 0 && !isJsonContentType(req.headers && req.headers['content-type'])) {
        const err = new Error('Unsupported Media Type: Content-Type must be application/json');
        err.statusCode = 415;
        try { req.pause(); } catch {}
        fail(err);
        return;
      }
      if (totalBytes > maxBytes) {
        const err = new Error(`Payload too large (exceeds ${maxBytes} bytes)`);
        err.statusCode = 413;
        try { req.pause(); } catch {}
        fail(err);
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch (err) {
        err.statusCode = 400;
        reject(err);
      }
    };

    const onError = (err) => fail(err);
    const onClose = () => {
      if (!settled && !req.complete) {
        const err = new Error('Request aborted before body completed');
        err.statusCode = 400;
        fail(err);
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

// 0. Health check
async function handleHealth(req, res, ctx) {
  if (typeof ctx.getHealth === 'function') {
    const payload = await ctx.getHealth();
    return sendJson(res, 200, payload);
  }
  return sendJson(res, 200, { status: 'ONLINE', timestamp: new Date().toISOString() });
}

// 1. A2A Agent Card Discovery
async function handleA2AAgentCard(req, res, ctx) {
  try {
    const baseUrl = resolveCanonicalBaseUrl(ctx.host, getPort());
    const card = await generateAgentCard(baseUrl);
    sendJson(res, 200, card);
  } catch (err) {
    sendError(res, err, 500);
  }
}

// 2. A2A Send Message / Create Task / JSON-RPC 2.0 Dispatcher
async function handleA2ASendMessage(req, res, ctx) {
  let parsed;
  try {
    parsed = await parseJsonBody(req);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return sendJson(res, 200, createJsonRpcError(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error', err.message));
    }
    return sendError(res, err, err.statusCode || 400);
  }

  if (isJsonRpcRequest(parsed)) {
    const rpcResponse = await handleA2AJsonRpc(parsed, ctx.dispatchMessage);
    return sendJson(res, 200, rpcResponse);
  }

  try {
    const task = await processA2AMessageAsync(parsed, ctx.dispatchMessage);
    sendJson(res, 200, task);
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
}

// 3. A2A Get Task Status
async function handleA2AGetTask(req, res, ctx) {
  try {
    const parts = ctx.parsedUrl.pathname.split('/');
    const rawTaskId = parts[parts.length - 1];
    let taskId;
    try {
      taskId = decodeURIComponent(rawTaskId);
    } catch {
      return sendError(res, 'Malformed task ID encoding', 400);
    }
    const task = await getA2ATaskAsync(taskId);
    if (!task) {
      return sendError(res, 'Task not found', 404);
    }
    sendJson(res, 200, task);
  } catch (err) {
    sendError(res, err, err.name === 'SecurityError' ? 400 : 500);
  }
}

// 3b. Peers list — all active mailboxes or daemon peers
async function handleGetPeers(req, res, ctx) {
  try {
    if (typeof ctx.getPeers === 'function') {
      const peers = await ctx.getPeers();
      return sendJson(res, 200, peers);
    }
    const peers = await listActiveMailboxes();
    sendJson(res, 200, peers);
  } catch (err) {
    sendError(res, err, 500);
  }
}

// 3c. Doctor — full mesh health probe (used by web dashboard)
async function handleGetDoctor(req, res, ctx) {
  const { diagnoseMesh } = require('../controllers/autowake');
  try {
    const health = await diagnoseMesh({ port: ctx.port, authToken: ctx.authToken });
    sendJson(res, 200, health);
  } catch (err) {
    sendError(res, err, 500);
  }
}

// 4. Server-Sent Events (SSE) Stream
async function handleEventsStream(req, res, ctx) {
  if (typeof ctx.handleSseConnect === 'function') {
    return ctx.handleSseConnect(req, res, ctx.parsedUrl);
  }

  // Prune dead or already-ended sockets before checking connection limit
  if (ctx.sseClients) {
    let pruned = false;
    for (const client of Array.from(ctx.sseClients)) {
      if (!client || client.destroyed || client.writableEnded || (client.socket && client.socket.destroyed)) {
        ctx.sseClients.delete(client);
        pruned = true;
      }
    }
    if (pruned) {
      try { metrics.recordSseClientCount(ctx.sseClients.size); } catch {}
    }
  }

  const rawMax = ctx.maxSseClients !== undefined && ctx.maxSseClients !== null
    ? ctx.maxSseClients
    : process.env.INTERCOM_MAX_SSE_CLIENTS;
  const parsedMax = Number(rawMax);
  const maxSseClients = (Number.isFinite(parsedMax) && parsedMax > 0 && Number.isInteger(parsedMax)) ? parsedMax : 100;

  if (ctx.sseClients && ctx.sseClients.size >= maxSseClients) {
    try { metrics.recordSseRejection('global_limit'); } catch {}
    res.writeHead(429, getSecurityHeaders({
      'Content-Type': 'application/json',
      'Retry-After': '5'
    }));
    return res.end(JSON.stringify({
      error: `Too Many Requests: SSE connection limit (${maxSseClients}) reached`
    }));
  }

  res.writeHead(200, getSecurityHeaders({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-store, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  }));
  try {
    res.write(`data: ${JSON.stringify({ type: 'connected', time: new Date().toISOString() })}\n\n`);
  } catch {
    try { res.destroy(); } catch {}
    return;
  }
  ctx.sseClients.add(res);
  try { metrics.recordSseClientCount(ctx.sseClients.size); } catch {}

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (ctx.sseClients.delete(res)) {
      try { metrics.recordSseClientCount(ctx.sseClients.size); } catch {}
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
}

// 5. Standard Intercom REST Send
async function handleIntercomSend(req, res, ctx) {
  try {
    const body = await parseJsonBody(req);
    if (typeof ctx.handleSend === 'function') {
      const result = await ctx.handleSend(body);
      return sendJson(res, 200, result);
    }
    const { from, to, message } = body;
    if (!from || !to || !message) throw new Error('Missing from, to, or message fields');
    const msgObj = await ctx.dispatchMessage(from, to, message);
    return sendJson(res, 200, { status: 'delivered', to, messageId: msgObj.id, autoReply: ctx.AUTO_REPLY_ENABLED });
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
}

// 6. Multi-Agent Broadcast
async function handleIntercomBroadcast(req, res, ctx) {
  try {
    const body = await parseJsonBody(req);
    const { from, to, message } = body;
    if (!from || !to || !message) throw new Error('Missing from, to, or message fields');
    const results = await broadcastToAgents(from, to, message, ctx.dispatchMessage);
    ctx.broadcastEvent('broadcast', { from, targets: to, message, results });
    return sendJson(res, 200, { status: 'broadcast_dispatched', count: results.length, results });
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
}

// 7. Pub/Sub Channel Send
async function handleChannelSend(req, res, ctx) {
  try {
    const body = await parseJsonBody(req);
    const { channel, from, message } = body;
    if (!channel || !from || !message) throw new Error('Missing channel, from, or message fields');
    const msg = await sendChannelMessageAsync(channel, from, message);
    ctx.broadcastEvent('channel_message', msg);
    sendJson(res, 200, msg);
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
}

// 8. List Pub/Sub Channels
async function handleListChannels(req, res, ctx) {
  try {
    const includeMessages = ctx.parsedUrl.searchParams.get('includeMessages') === 'true';
    const channels = await listChannelsAsync({ includeMessages });
    sendJson(res, 200, channels);
  } catch (err) {
    sendError(res, err, 500);
  }
}

// 9. Read Pub/Sub Channel
async function handleReadChannel(req, res, ctx) {
  const rawChannel = ctx.parsedUrl.pathname.replace('/api/intercom/channels/', '');
  let channel;
  try {
    channel = decodeURIComponent(rawChannel);
  } catch {
    return sendError(res, 'Malformed channel URI encoding', 400);
  }
  if (!channel || channel.includes('..') || channel.includes('/') || channel.includes('\\') || channel.includes('\0')) {
    return sendError(res, 'Invalid channel name', 400);
  }
  try {
    const readOptions = {};
    const limitParam = ctx.parsedUrl.searchParams.get('limit');
    if (limitParam !== null && limitParam !== '') {
      const parsedLimit = Number(limitParam);
      if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
        readOptions.limit = Math.floor(parsedLimit);
      }
    }
    const beforeParam = ctx.parsedUrl.searchParams.get('before');
    if (beforeParam) readOptions.before = beforeParam;
    const sinceParam = ctx.parsedUrl.searchParams.get('since');
    if (sinceParam) readOptions.since = sinceParam;

    const messages = await readChannelAsync(channel, readOptions);
    sendJson(res, 200, messages);
  } catch (err) {
    sendError(res, err, 400);
  }
}

// 10. Read Mailbox (non-destructive v2 discrete inbox read)
async function handleReadInbox(req, res, ctx) {
  const agent = ctx.parsedUrl.searchParams.get('agent');
  if (!agent) {
    return sendError(res, 'agent query param required', 400);
  }
  try {
    const cleanAgent = validateAgentName(agent);
    const messages = await readInboxAsync(cleanAgent);
    const serialized = messages.map(m => (m && typeof m.toJSON === 'function' ? m.toJSON() : m));
    sendJson(res, 200, serialized);
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
}

// 10b. Clear Mailbox
async function handleClearInbox(req, res, ctx) {
  try {
    let agent = ctx.parsedUrl.searchParams.get('agent');
    if (!agent) {
      const body = await parseJsonBody(req);
      agent = body && body.agent;
    }
    if (!agent) {
      return sendError(res, 'agent query param or body field required', 400);
    }
    const cleanAgent = validateAgentName(agent);
    const cleared = await clearInbox(cleanAgent);
    sendJson(res, 200, { status: 'cleared', agent: cleanAgent, cleared });
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
}

// 10b. Explicitly Mark Mailbox Read (POST)
async function handleMarkInboxRead(req, res, ctx) {
  try {
    const body = await parseJsonBody(req);
    const agent = (body && body.agent) || ctx.parsedUrl.searchParams.get('agent');
    if (!agent) {
      return sendError(res, 'agent field or query param required', 400);
    }
    const cleanAgent = validateAgentName(agent);
    const marked = await checkAndMarkReadAsync(cleanAgent);
    return sendJson(res, 200, { status: 'marked_read', agent: cleanAgent, count: marked.length, messages: marked });
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
}

// 11. Task Acknowledgment (ACK/NACK)
async function handleTaskAck(req, res, ctx) {
  try {
    const body = await parseJsonBody(req);
    const { agent, messageId, status, result } = body;
    if (!agent || !messageId) throw new Error('Missing agent or messageId');
    const targetStatus = (status === undefined || status === null || status === '') ? 'COMPLETED' : status;
    validateMessageStatus(targetStatus);
    const updated = await updateMessageStatusAsync(agent, messageId, targetStatus, result);
    if (!updated) {
      return sendError(res, `Message #${messageId} not found for agent ${agent}`, 404);
    }
    try {
      await syncA2ATaskFromMeshAckAsync(agent, messageId, targetStatus, result, updated.statusUpdatedAt);
    } catch (syncErr) {
      try { metrics.recordBackgroundError('a2a_ack_sync'); } catch {}
      logStructuredError({
        event: 'background_error',
        subsystem: 'a2a_ack_sync',
        route: '/api/intercom/ack',
        err: syncErr
      });
    }
    ctx.broadcastEvent('task_ack', updated);
    sendJson(res, 200, updated);
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
}

// 12. Task Status Check
async function handleTaskStatus(req, res, ctx) {
  try {
    const suffix = ctx.parsedUrl.pathname.slice('/api/intercom/status/'.length);
    const parts = suffix.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return sendError(res, 'Usage: /api/intercom/status/:agent/:messageId', 400);
    }
    let agent;
    let messageId;
    try {
      agent = decodeURIComponent(parts[0]);
      messageId = decodeURIComponent(parts[1]);
    } catch {
      return sendError(res, 'Malformed status URI encoding', 400);
    }
    if (!agent || !messageId) {
      return sendError(res, 'Usage: /api/intercom/status/:agent/:messageId', 400);
    }
    const status = await getMessageStatusAsync(agent, messageId);
    if (!status) {
      return sendError(res, 'Message not found', 404);
    }
    sendJson(res, 200, status);
  } catch (err) {
    sendError(res, err, err.name === 'SecurityError' ? 400 : 500);
  }
}

// 13. Dead Letter Queue (DLQ)
async function handleGetDlq(req, res, ctx) {
  try {
    const dlq = await getDlqAsync();
    sendJson(res, 200, dlq);
  } catch (err) {
    sendError(res, err, 500);
  }
}

async function handleClearDlq(req, res, ctx) {
  try {
    await clearDlqAsync();
    return sendJson(res, 200, { status: 'cleared' });
  } catch (err) {
    sendError(res, err, 500);
  }
}

// 14. Auto-Spawn Agent
async function handleSpawnAgent(req, res, ctx) {
  try {
    const body = await parseJsonBody(req);
    const { agent, visible, timeoutMs } = body;
    if (!agent) throw new Error('Missing agent field');
    const result = await spawnAgent(agent, { visible, timeoutMs });
    return sendJson(res, result.success ? 200 : 500, result);
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
}

// 15. Prometheus Metrics Exporter
async function handleGetMetrics(req, res, ctx) {
  try {
    const { metrics } = require('../core/metrics');
    const searchParams = ctx && ctx.parsedUrl ? ctx.parsedUrl.searchParams : null;
    const format = (searchParams && searchParams.get('format') || '').toLowerCase();
    if (format === 'json') {
      const refreshParam = (searchParams && searchParams.get('refresh') || '').toLowerCase();
      const forceRefresh = refreshParam === '1' || refreshParam === 'true';
      const snapshot = await metrics.getJsonSnapshotAsync(forceRefresh ? { forceRefresh: true } : {});
      return sendJson(res, 200, {
        daemonRunning: true,
        source: 'daemon',
        ...snapshot
      });
    }
    const body = await metrics.formatPrometheusAsync();
    res.writeHead(200, getSecurityHeaders({ 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }));
    res.end(body);
  } catch (err) {
    sendError(res, err, 500);
  }
}

// 16. Interrupt Agent
async function handleInterrupt(req, res, ctx) {
  try {
    const body = await parseJsonBody(req);
    if (typeof ctx.handleInterrupt === 'function') {
      const result = await ctx.handleInterrupt(body);
      return sendJson(res, 200, result);
    }
    const agent = body.agent || body.target;
    const reason = body.reason || 'User requested immediate interruption';
    const cleanAgent = validateAgentName(agent);
    const interrupter = require('../core/interrupter');
    const safeOptions = sanitizeInterruptOptions(body.options);
    const details = await interrupter.interruptAgent(cleanAgent, reason, safeOptions);
    if (!interrupter.isSafePathInterruptPersisted(details)) {
      throw interrupter.createSafePathInterruptError(details);
    }
    return sendJson(res, 200, { status: 'INTERRUPTED', fastPathSseNotified: false, details });
  } catch (err) {
    const code = (err && Number.isInteger(err.statusCode))
      ? err.statusCode
      : (err && err.name === 'SecurityError' ? 400 : 500);
    if (err && err.details && typeof err.details === 'object') {
      if (code >= 500) {
        logStructuredError({
          event: 'http_error',
          method: res._intercomMethod,
          route: res._intercomHttpTelemetry && res._intercomHttpTelemetry.route,
          statusCode: code,
          err
        });
      }
      const message = (err.message && typeof err.message === 'string')
        ? err.message
        : 'Safe-Path interrupt persistence failed';
      return sendJson(res, code, {
        error: message,
        status: 'FAILED',
        fastPathSseNotified: false,
        details: err.details
      });
    }
    sendError(res, err, code);
  }
}

// 17. Graceful Daemon Shutdown
async function handleShutdown(req, res, ctx) {
  sendJson(res, 200, { status: 'SHUTTING_DOWN', message: 'Intercom daemon stopping gracefully' });
  if (typeof ctx.onShutdown === 'function') {
    const timer = setTimeout(() => {
      Promise.resolve(ctx.onShutdown()).catch(() => {});
    }, 50);
    if (typeof timer.unref === 'function') timer.unref();
  }
}

/**
 * Route Definitions Table
 */
const routes = [
  {
    method: 'GET',
    route: '/api/intercom/health',
    match: pathname => pathname === '/health' || pathname === '/api/intercom/health',
    handler: handleHealth
  },
  {
    method: 'GET',
    route: '/.well-known/agent.json',
    match: pathname => pathname === '/.well-known/agent.json' || pathname === '/a2a/agent-card' || pathname === '/a2a/v1/agent-card',
    handler: handleA2AAgentCard
  },
  {
    method: 'POST',
    route: '/a2a/sendMessage',
    match: pathname => pathname === '/a2a/sendMessage' || pathname === '/a2a/v1/sendMessage' || pathname === '/a2a/tasks' || pathname === '/a2a/v1/tasks',
    handler: handleA2ASendMessage
  },
  {
    method: 'GET',
    route: '/a2a/tasks/:taskId',
    match: pathname => pathname.startsWith('/a2a/tasks/') || pathname.startsWith('/a2a/v1/tasks/'),
    handler: handleA2AGetTask
  },
  {
    method: 'GET',
    route: '/api/intercom/peers',
    match: pathname => pathname === '/api/intercom/peers',
    handler: handleGetPeers
  },
  {
    method: 'GET',
    route: '/api/intercom/doctor',
    match: pathname => pathname === '/api/intercom/doctor',
    handler: handleGetDoctor
  },
  {
    method: 'GET',
    route: '/api/intercom/events',
    isStreaming: true,
    match: pathname => pathname === '/api/intercom/events' || pathname === '/api/intercom/stream',
    handler: handleEventsStream
  },
  {
    method: 'POST',
    route: '/api/intercom/send',
    match: pathname => pathname === '/api/intercom/send' || pathname === '/messages',
    handler: handleIntercomSend
  },
  {
    method: 'POST',
    route: '/api/intercom/broadcast',
    match: pathname => pathname === '/api/intercom/broadcast',
    handler: handleIntercomBroadcast
  },
  {
    method: 'POST',
    route: '/api/intercom/channels/send',
    match: pathname => pathname === '/api/intercom/channels/send',
    handler: handleChannelSend
  },
  {
    method: 'GET',
    route: '/api/intercom/channels',
    match: pathname => pathname === '/api/intercom/channels',
    handler: handleListChannels
  },
  {
    method: 'GET',
    route: '/api/intercom/channels/:channel',
    match: pathname => pathname.startsWith('/api/intercom/channels/'),
    handler: handleReadChannel
  },
  {
    method: 'GET',
    route: '/api/intercom/inbox',
    match: pathname => pathname === '/api/intercom/inbox',
    handler: handleReadInbox
  },
  {
    method: 'DELETE',
    route: '/api/intercom/inbox',
    match: pathname => pathname === '/api/intercom/inbox',
    handler: handleClearInbox
  },
  {
    method: 'POST',
    route: '/api/intercom/inbox/clear',
    match: pathname => pathname === '/api/intercom/inbox/clear',
    handler: handleClearInbox
  },
  {
    method: 'POST',
    route: '/api/intercom/inbox/read',
    match: pathname => pathname === '/api/intercom/inbox/read',
    handler: handleMarkInboxRead
  },
  {
    method: 'POST',
    route: '/api/intercom/ack',
    match: pathname => pathname === '/api/intercom/ack',
    handler: handleTaskAck
  },
  {
    method: 'GET',
    route: '/api/intercom/status/:agent/:messageId',
    match: pathname => pathname.startsWith('/api/intercom/status/'),
    handler: handleTaskStatus
  },
  {
    method: 'GET',
    route: '/api/intercom/dlq',
    match: pathname => pathname === '/api/intercom/dlq',
    handler: handleGetDlq
  },
  {
    method: 'POST',
    route: '/api/intercom/dlq/clear',
    match: pathname => pathname === '/api/intercom/dlq/clear',
    handler: handleClearDlq
  },
  {
    method: 'POST',
    route: '/api/intercom/spawn',
    match: pathname => pathname === '/api/intercom/spawn',
    handler: handleSpawnAgent
  },
  {
    method: 'POST',
    route: '/api/intercom/interrupt',
    match: pathname => pathname === '/api/intercom/interrupt',
    handler: handleInterrupt
  },
  {
    method: 'POST',
    route: '/api/intercom/shutdown',
    match: pathname => pathname === '/api/intercom/shutdown',
    handler: handleShutdown
  },
  {
    method: 'GET',
    route: '/metrics',
    match: pathname => pathname === '/metrics' || pathname === '/api/intercom/metrics',
    handler: handleGetMetrics
  }
];

function handleRequest(req, res, ctx = {}) {
  const startMs = performance.now();
  const method = (req.method || 'GET').toUpperCase();
  const httpTelemetry = { route: 'unmatched', isStreaming: false };
  res._intercomHttpTelemetry = httpTelemetry;
  res._intercomMethod = method;

  if (typeof res.on === 'function') {
    res.on('finish', () => {
      try {
        const status = res.statusCode || 200;
        const durationMs = Math.max(0, performance.now() - startMs);
        metrics.recordHttpRequest(method, httpTelemetry.route, status, durationMs, {
          observeDuration: !httpTelemetry.isStreaming
        });
      } catch {}
    });
  }

  const corsResult = setCorsHeaders(req, res);
  if (corsResult && corsResult.wildcardRejected) {
    httpTelemetry.route = 'cors_rejected';
    return sendError(res, 'Forbidden: wildcard ALLOWED_ORIGINS=* is not permitted', 403);
  }

  const expectedPort = ctx.port || (req.socket && req.socket.localPort) || getPort();
  const hostValidation = validateLoopbackHost(req.headers && req.headers.host, expectedPort, expectedPort);
  if (!hostValidation.valid) {
    httpTelemetry.route = 'host_rejected';
    return sendError(res, 'Forbidden: invalid Host header', 403);
  }

  if (method === 'OPTIONS') {
    httpTelemetry.route = 'cors_preflight';
    res.writeHead(204, getSecurityHeaders());
    return res.end();
  }

  const host = `http://${hostValidation.host}`;
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', host);
  } catch {
    httpTelemetry.route = 'invalid_url';
    return sendError(res, 'Invalid request URL', 400);
  }

  const isPublicHealthRoute =
    method === 'GET' &&
    (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/api/intercom/health');

  if (!isPublicHealthRoute && !isAuthorizedRequest(req, ctx.authToken)) {
    httpTelemetry.route = 'unauthorized';
    return sendError(res, 'Unauthorized', 401);
  }

  const routeContext = {
    ...ctx,
    port: expectedPort,
    host,
    parsedUrl
  };

  for (const route of routes) {
    if (route.method === method && route.match(parsedUrl.pathname)) {
      httpTelemetry.route = route.route;
      httpTelemetry.isStreaming = Boolean(route.isStreaming);
      return Promise.resolve()
        .then(() => route.handler(req, res, routeContext))
        .catch((err) => {
          const code = (err && Number.isInteger(err.statusCode))
            ? err.statusCode
            : (err && err.name === 'SecurityError' ? 400 : 500);
          if (!res.headersSent) {
            sendError(res, err, code);
          } else {
            if (code >= 500) {
              logStructuredError({
                event: 'http_error',
                method,
                route: httpTelemetry.route,
                statusCode: code,
                err
              });
            }
            try { res.end(); } catch {}
          }
        });
    }
  }

  httpTelemetry.route = 'unmatched';
  return sendJson(res, 404, { error: `Not found: ${method} ${parsedUrl.pathname}` });
}

module.exports = {
  setCorsHeaders,
  sendError,
  sendJson,
  parseJsonBody,
  handleRequest,
  routes
};
