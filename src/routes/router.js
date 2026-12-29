// src/routes/router.js - Central HTTP Router and Endpoint Dispatcher
const { getPort } = require('../config');
const { readInboxAsync, clearInbox, checkAndMarkReadAsync, sendChannelMessageAsync, readChannelAsync, listChannelsAsync, broadcastToAgents, listActiveMailboxes, validateAgentName, validateLegacyAgentName } = require('../core/mesh');
const { metrics, logStructuredError } = require('../core/metrics');
const { updateMessageStatusAsync, getMessageStatusAsync, getDlqAsync, clearDlqAsync, validateMessageStatus } = require('../core/dlq');
const { spawnAgent } = require('../controllers/spawner');
const {
  generateAgentCard,
  processA2AMessageAsync,
  getA2ATaskAsync,
  isJsonRpcRequest,
  authorizeA2ATaskAccess,
  handleA2AJsonRpc,
  createJsonRpcError,
  JSON_RPC_ERRORS,
  syncA2ATaskFromMeshAckAsync
} = require('../bridges/a2a');
const {
  authenticateRequest,
  issueScopedToken,
  isStrictAgentAuthEnabled,
  loadAuthToken,
  getSecurityHeaders,
  validateLoopbackHost,
  resolveCanonicalBaseUrl,
  sanitizeInterruptOptions
} = require('../core/auth');

function createForbiddenError(message) {
  const err = new Error(message);
  err.statusCode = 403;
  return err;
}

function requireAdminPrincipal(principal) {
  if (!principal || principal.role !== 'admin' || principal.isMaster !== true) {
    throw createForbiddenError('Forbidden: master admin token required');
  }
}

function enforceSenderPrincipal(principal, rawSender, options = {}) {
  if (!principal) return rawSender;
  const strictAgentAuth = isStrictAgentAuthEnabled(options.strictAgentAuth);
  if (principal.role === 'observer') {
    throw createForbiddenError('Forbidden: observer token is read-only');
  }
  if (principal.role === 'admin') {
    if (strictAgentAuth && principal.isMaster) {
      throw createForbiddenError('Forbidden: strict agent auth requires a scoped agent token');
    }
    return rawSender;
  }
  if (principal.role === 'agent') {
    if (rawSender !== undefined && rawSender !== null && String(rawSender).trim() !== '') {
      let cleanSender;
      try {
        cleanSender = validateAgentName(String(rawSender));
      } catch {
        throw createForbiddenError('Forbidden: sender does not match authenticated agent');
      }
      if (cleanSender !== principal.agent) {
        throw createForbiddenError('Forbidden: sender does not match authenticated agent');
      }
    }
    return principal.agent;
  }
  throw createForbiddenError('Forbidden: unsupported token scope');
}

function enforceAgentTargetAccess(principal, targetAgent, options = {}) {
  if (!principal) return;
  if (principal.role === 'admin') return;
  if (principal.role === 'observer') {
    if (options.allowObserverRead) return;
    throw createForbiddenError('Forbidden: observer token is read-only');
  }
  if (principal.role === 'agent') {
    if (targetAgent !== principal.agent) {
      throw createForbiddenError('Forbidden: token is not authorized for requested agent');
    }
    return;
  }
  throw createForbiddenError('Forbidden: unsupported token scope');
}

function authorizeSsePrincipal(principal, { isObserver, agentName, strictAgentAuth } = {}) {
  if (!principal) {
    return { allowed: false, statusCode: 401, error: 'Unauthorized' };
  }
  if (isObserver) {
    if (principal.role === 'observer' || principal.role === 'admin') {
      return { allowed: true };
    }
    return {
      allowed: false,
      statusCode: 403,
      error: 'Forbidden: agent token cannot subscribe to observer stream'
    };
  }
  if (principal.role === 'observer') {
    return {
      allowed: false,
      statusCode: 403,
      error: 'Forbidden: observer token cannot attach to per-agent SSE stream'
    };
  }
  if (principal.role === 'agent') {
    if (agentName !== principal.agent) {
      return {
        allowed: false,
        statusCode: 403,
        error: 'Forbidden: token is not authorized for requested agent'
      };
    }
    return { allowed: true };
  }
  if (principal.role === 'admin') {
    if (isStrictAgentAuthEnabled(strictAgentAuth) && principal.isMaster) {
      return {
        allowed: false,
        statusCode: 403,
        error: 'Forbidden: strict agent auth requires a scoped agent token'
      };
    }
    return { allowed: true };
  }
  return { allowed: false, statusCode: 403, error: 'Forbidden' };
}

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

// 0b. Issue Scoped Token (Admin Only)
async function handleIssueToken(req, res, ctx) {
  try {
    requireAdminPrincipal(ctx.principal);
    const body = await parseJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 'Request body must be a JSON object', 400);
    }
    const rawScope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : '';
    if (rawScope !== 'agent' && rawScope !== 'observer') {
      return sendError(res, 'Field "scope" must be "agent" or "observer"', 400);
    }
    const masterToken = (typeof ctx.authToken === 'string' && ctx.authToken.trim())
      ? ctx.authToken.trim()
      : loadAuthToken();
    const issued = issueScopedToken(masterToken, {
      scope: rawScope,
      agent: body.agent,
      sub: body.sub,
      ttlSeconds: body.ttlSeconds !== undefined ? body.ttlSeconds : body.ttl
    });
    return sendJson(res, 200, issued);
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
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

function isDlqEntryAccessibleByAgent(entry, agentName) {
  if (!entry || typeof entry !== 'object' || typeof agentName !== 'string' || !agentName) {
    return false;
  }
  return [entry.from, entry.sender, entry.to, entry.recipient].some(
    (value) => typeof value === 'string' && value === agentName
  );
}

// 2. A2A Send Message / Create Task / JSON-RPC 2.0 Dispatcher
async function handleA2ASendMessage(req, res, ctx) {
  if (ctx.principal) {
    if (ctx.principal.role === 'observer') {
      return sendError(res, 'Forbidden: observer token is read-only', 403);
    }
    if (ctx.principal.role === 'admin') {
      if (ctx.principal.isMaster && isStrictAgentAuthEnabled(ctx.strictAgentAuth)) {
        return sendError(res, 'Forbidden: strict agent auth requires a scoped agent token', 403);
      }
    } else if (ctx.principal.role !== 'agent') {
      return sendError(res, 'Forbidden: unsupported token scope', 403);
    }
  }
  let parsed;
  try {
    parsed = await parseJsonBody(req);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return sendJson(res, 200, createJsonRpcError(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error', err.message));
    }
    return sendError(res, err, err.statusCode || 400);
  }

  const scopedDispatch = (ctx.principal && ctx.principal.role === 'agent')
    ? async (from, to, message, ...rest) => {
        const boundFrom = enforceSenderPrincipal(ctx.principal, from, { strictAgentAuth: ctx.strictAgentAuth });
        return ctx.dispatchMessage(boundFrom, to, message, ...rest);
      }
    : ctx.dispatchMessage;

  if (isJsonRpcRequest(parsed)) {
    try {
      const rpcResponse = await handleA2AJsonRpc(parsed, scopedDispatch, { principal: ctx.principal });
      return sendJson(res, 200, rpcResponse);
    } catch (err) {
      return sendError(res, err, err.statusCode || 400);
    }
  }

  try {
    const task = await processA2AMessageAsync(parsed, scopedDispatch);
    sendJson(res, 200, task);
  } catch (err) {
    sendError(res, err, err.statusCode || 400);
  }
}

// 3. A2A Get Task Status
async function handleA2AGetTask(req, res, ctx) {
  try {
    if (ctx.principal && ctx.principal.role !== 'admin' && ctx.principal.role !== 'observer' && ctx.principal.role !== 'agent') {
      throw createForbiddenError('Forbidden: unsupported token scope');
    }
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
    const authCheck = authorizeA2ATaskAccess(ctx.principal, task, { allowObserver: true });
    if (!authCheck.allowed) {
      throw createForbiddenError(authCheck.error);
    }
    sendJson(res, 200, task);
  } catch (err) {
    sendError(res, err, err.statusCode || (err.name === 'SecurityError' ? 400 : 500));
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
    const health = await diagnoseMesh({ port: ctx.port, meshDir: ctx.meshDir });
    sendJson(res, 200, health);
  } catch (err) {
    sendError(res, err, 500);
  }
}

// 4. Server-Sent Events (SSE) Stream
async function handleEventsStream(req, res, ctx) {
  if (typeof ctx.handleSseConnect === 'function') {
    return ctx.handleSseConnect(req, res, ctx.parsedUrl, ctx.principal);
  }

  const rawAgentName = ctx.parsedUrl && ctx.parsedUrl.searchParams
    ? ctx.parsedUrl.searchParams.get('agent')
    : null;
  const mode = ctx.parsedUrl && ctx.parsedUrl.searchParams
    ? ctx.parsedUrl.searchParams.get('mode')
    : null;
  const isObserver = !rawAgentName || mode === 'observer';

  let cleanAgent = null;
  if (!isObserver) {
    try {
      cleanAgent = validateAgentName(rawAgentName);
    } catch (e) {
      return sendError(res, e.message, 400);
    }
  }

  const authz = authorizeSsePrincipal(ctx.principal, {
    isObserver,
    agentName: cleanAgent,
    strictAgentAuth: ctx.strictAgentAuth
  });
  if (!authz.allowed) {
    return sendError(res, authz.error, authz.statusCode || 403);
  }

  const agentMap = ctx.agentSseClients instanceof Map ? ctx.agentSseClients : null;
  const observerSet = ctx.observerSseClients instanceof Set
    ? ctx.observerSseClients
    : (ctx.sseClients instanceof Set ? ctx.sseClients : null);

  const isDeadSocket = (client) => !client || client.destroyed || client.writableEnded || Boolean(client.socket && client.socket.destroyed);

  const countTotalClients = () => {
    let total = observerSet ? observerSet.size : 0;
    if (agentMap) {
      for (const clientSet of agentMap.values()) {
        total += clientSet.size;
      }
    }
    return total;
  };

  // Prune dead or already-ended sockets before checking connection limits
  let pruned = false;
  if (observerSet) {
    for (const client of Array.from(observerSet)) {
      if (isDeadSocket(client)) {
        observerSet.delete(client);
        pruned = true;
      }
    }
  }
  if (agentMap) {
    for (const [agent, clientSet] of Array.from(agentMap.entries())) {
      for (const client of Array.from(clientSet)) {
        if (isDeadSocket(client)) {
          clientSet.delete(client);
          pruned = true;
        }
      }
      if (clientSet.size === 0) {
        agentMap.delete(agent);
      }
    }
  }
  if (pruned) {
    try { metrics.recordSseClientCount(countTotalClients()); } catch {}
  }

  const rawMax = ctx.maxSseClients !== undefined && ctx.maxSseClients !== null
    ? ctx.maxSseClients
    : process.env.INTERCOM_MAX_SSE_CLIENTS;
  const parsedMax = Number(rawMax);
  const maxSseClients = (Number.isFinite(parsedMax) && parsedMax > 0 && Number.isInteger(parsedMax)) ? parsedMax : 100;

  if (countTotalClients() >= maxSseClients) {
    try { metrics.recordSseRejection('global_limit'); } catch {}
    res.writeHead(429, getSecurityHeaders({
      'Content-Type': 'application/json',
      'Retry-After': '5'
    }));
    return res.end(JSON.stringify({
      error: `Too Many Requests: SSE connection limit (${maxSseClients}) reached`
    }));
  }

  if (!isObserver && agentMap) {
    const rawPerAgent = ctx.maxSseClientsPerAgent !== undefined && ctx.maxSseClientsPerAgent !== null
      ? ctx.maxSseClientsPerAgent
      : process.env.INTERCOM_MAX_SSE_CLIENTS_PER_AGENT;
    const parsedPerAgent = Number(rawPerAgent);
    const maxPerAgent = (Number.isFinite(parsedPerAgent) && parsedPerAgent > 0 && Number.isInteger(parsedPerAgent)) ? parsedPerAgent : 10;
    const existingSet = agentMap.get(cleanAgent);
    if (existingSet && existingSet.size >= maxPerAgent) {
      try { metrics.recordSseRejection('per_agent_limit'); } catch {}
      res.writeHead(429, getSecurityHeaders({
        'Content-Type': 'application/json',
        'Retry-After': '5'
      }));
      return res.end(JSON.stringify({
        error: `Too Many Requests: per-agent SSE connection limit (${maxPerAgent}) reached for "${cleanAgent}"`
      }));
    }
  }

  res.writeHead(200, getSecurityHeaders({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-store, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  }));
  try {
    res.write(`data: ${JSON.stringify({ type: 'connected', mode: isObserver ? 'observer' : 'agent', agent: cleanAgent, time: new Date().toISOString() })}\n\n`);
  } catch {
    try { res.destroy(); } catch {}
    return;
  }

  if (!isObserver && agentMap) {
    if (!agentMap.has(cleanAgent)) {
      agentMap.set(cleanAgent, new Set());
    }
    agentMap.get(cleanAgent).add(res);
  } else if (observerSet) {
    observerSet.add(res);
  }
  try { metrics.recordSseClientCount(countTotalClients()); } catch {}

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    let deleted = false;
    if (!isObserver && agentMap) {
      const set = agentMap.get(cleanAgent);
      if (set) {
        deleted = set.delete(res);
        if (set.size === 0) {
          agentMap.delete(cleanAgent);
        }
      }
    } else if (observerSet) {
      deleted = observerSet.delete(res);
    }
    if (deleted) {
      try { metrics.recordSseClientCount(countTotalClients()); } catch {}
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
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 'Request body must be a JSON object', 400);
    }
    if (ctx.principal) {
      if (ctx.principal.role === 'agent') {
        if (body.sender !== undefined) {
          enforceSenderPrincipal(ctx.principal, body.sender, { strictAgentAuth: ctx.strictAgentAuth });
        }
        if (body.from !== undefined) {
          enforceSenderPrincipal(ctx.principal, body.from, { strictAgentAuth: ctx.strictAgentAuth });
        }
      } else {
        enforceSenderPrincipal(ctx.principal, body.sender || body.from, { strictAgentAuth: ctx.strictAgentAuth });
      }
    }
    const effectiveBody = (ctx.principal && ctx.principal.role === 'agent')
      ? {
          ...body,
          sender: ctx.principal.agent,
          from: ctx.principal.agent
        }
      : body;

    if (ctx.principal && ctx.principal.role === 'agent' && String(effectiveBody.type || '').toLowerCase() === 'interrupt') {
      const rawTarget = effectiveBody.recipient || effectiveBody.to;
      if (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== '') {
        const cleanTarget = validateAgentName(String(rawTarget));
        if (cleanTarget !== ctx.principal.agent) {
          const mcpServer = require('../mcp/server');
          const acl = await mcpServer.loadMcpAclAsync();
          if (!mcpServer.isAclAuthorized(acl, ctx.principal.agent, 'interrupt', cleanTarget)) {
            throw createForbiddenError(`Forbidden: agent "${ctx.principal.agent}" is not authorized to interrupt "${cleanTarget}"`);
          }
          Object.defineProperty(effectiveBody, mcpServer.INTERRUPT_ACL_VERIFIED, {
            value: { agent: ctx.principal.agent, target: cleanTarget },
            enumerable: false,
            configurable: false,
            writable: false
          });
        }
      }
    }

    if (typeof ctx.handleSend === 'function') {
      const result = await ctx.handleSend(effectiveBody, ctx.principal);
      return sendJson(res, 200, result);
    }
    const from = effectiveBody.from || effectiveBody.sender;
    const to = effectiveBody.to || effectiveBody.recipient;
    const message = effectiveBody.message;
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
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 'Request body must be a JSON object', 400);
    }
    if (ctx.principal && ctx.principal.role === 'agent') {
      if (body.sender !== undefined) {
        enforceSenderPrincipal(ctx.principal, body.sender, { strictAgentAuth: ctx.strictAgentAuth });
      }
      if (body.from !== undefined) {
        enforceSenderPrincipal(ctx.principal, body.from, { strictAgentAuth: ctx.strictAgentAuth });
      }
    }
    const boundFrom = enforceSenderPrincipal(ctx.principal, body.from || body.sender, { strictAgentAuth: ctx.strictAgentAuth });
    const from = (ctx.principal && ctx.principal.role === 'agent') ? boundFrom : (body.from || body.sender);
    const { to, message } = body;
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
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 'Request body must be a JSON object', 400);
    }
    if (ctx.principal && ctx.principal.role === 'agent') {
      if (body.sender !== undefined) {
        enforceSenderPrincipal(ctx.principal, body.sender, { strictAgentAuth: ctx.strictAgentAuth });
      }
      if (body.from !== undefined) {
        enforceSenderPrincipal(ctx.principal, body.from, { strictAgentAuth: ctx.strictAgentAuth });
      }
    }
    const boundFrom = enforceSenderPrincipal(ctx.principal, body.from || body.sender, { strictAgentAuth: ctx.strictAgentAuth });
    const from = (ctx.principal && ctx.principal.role === 'agent') ? boundFrom : (body.from || body.sender);
    const { channel, message } = body;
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
    enforceAgentTargetAccess(ctx.principal, cleanAgent, { allowObserverRead: true });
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
    enforceAgentTargetAccess(ctx.principal, cleanAgent, { allowObserverRead: false });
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
    enforceAgentTargetAccess(ctx.principal, cleanAgent, { allowObserverRead: false });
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
    const cleanAgent = validateLegacyAgentName(agent);
    enforceAgentTargetAccess(ctx.principal, cleanAgent, { allowObserverRead: false });
    const targetStatus = (status === undefined || status === null || status === '') ? 'COMPLETED' : status;
    validateMessageStatus(targetStatus);
    const updated = await updateMessageStatusAsync(cleanAgent, messageId, targetStatus, result);
    if (!updated) {
      return sendError(res, `Message #${messageId} not found for agent ${cleanAgent}`, 404);
    }
    try {
      await syncA2ATaskFromMeshAckAsync(cleanAgent, messageId, targetStatus, result, updated.statusUpdatedAt);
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
    const cleanAgent = validateLegacyAgentName(agent);
    enforceAgentTargetAccess(ctx.principal, cleanAgent, { allowObserverRead: true });
    const status = await getMessageStatusAsync(cleanAgent, messageId);
    if (!status) {
      return sendError(res, 'Message not found', 404);
    }
    sendJson(res, 200, status);
  } catch (err) {
    sendError(res, err, err.statusCode || (err.name === 'SecurityError' ? 400 : 500));
  }
}

// 13. Dead Letter Queue (DLQ)
async function handleGetDlq(req, res, ctx) {
  try {
    const principal = ctx && ctx.principal ? ctx.principal : null;
    if (principal) {
      if (principal.role === 'admin' || principal.role === 'observer') {
        const dlq = await getDlqAsync();
        return sendJson(res, 200, dlq);
      }
      if (principal.role === 'agent') {
        const dlq = await getDlqAsync();
        const scoped = dlq.filter((entry) => isDlqEntryAccessibleByAgent(entry, principal.agent));
        return sendJson(res, 200, scoped);
      }
      throw createForbiddenError('Forbidden: unsupported token scope');
    }
    const dlq = await getDlqAsync();
    sendJson(res, 200, dlq);
  } catch (err) {
    sendError(res, err, err.statusCode || 500);
  }
}

async function handleClearDlq(req, res, ctx) {
  try {
    requireAdminPrincipal(ctx.principal);
    await clearDlqAsync();
    return sendJson(res, 200, { status: 'cleared' });
  } catch (err) {
    sendError(res, err, err.statusCode || 500);
  }
}

// 14. Auto-Spawn Agent
async function handleSpawnAgent(req, res, ctx) {
  try {
    requireAdminPrincipal(ctx.principal);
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
    if (ctx.principal) {
      if (ctx.principal.role === 'observer') {
        throw createForbiddenError('Forbidden: observer token is read-only');
      }
      if (ctx.principal.role === 'admin' && ctx.principal.isMaster && isStrictAgentAuthEnabled(ctx.strictAgentAuth)) {
        throw createForbiddenError('Forbidden: strict agent auth requires a scoped agent token');
      }
    }
    const body = await parseJsonBody(req);
    const reqBody = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
    const agent = reqBody.agent || reqBody.target;
    const cleanAgent = validateAgentName(agent);

    let interruptAclVerified = false;
    let interruptAclMarkerSymbol = null;
    if (ctx.principal && ctx.principal.role === 'agent' && cleanAgent !== ctx.principal.agent) {
      const mcpServer = require('../mcp/server');
      const acl = await mcpServer.loadMcpAclAsync();
      if (!mcpServer.isAclAuthorized(acl, ctx.principal.agent, 'interrupt', cleanAgent)) {
        throw createForbiddenError(`Forbidden: agent "${ctx.principal.agent}" is not authorized to interrupt "${cleanAgent}"`);
      }
      interruptAclVerified = true;
      interruptAclMarkerSymbol = mcpServer.INTERRUPT_ACL_VERIFIED;
    }

    const effectiveBody = (ctx.principal && ctx.principal.role === 'agent')
      ? {
          ...reqBody,
          agent: cleanAgent,
          options: {
            ...(reqBody.options && typeof reqBody.options === 'object' && !Array.isArray(reqBody.options) ? reqBody.options : {}),
            sender: ctx.principal.agent
          }
        }
      : reqBody;
    if (interruptAclVerified && interruptAclMarkerSymbol) {
      Object.defineProperty(effectiveBody, interruptAclMarkerSymbol, {
        value: { agent: ctx.principal.agent, target: cleanAgent },
        enumerable: false,
        configurable: false,
        writable: false
      });
    }
    if (typeof ctx.handleInterrupt === 'function') {
      const result = await ctx.handleInterrupt(effectiveBody, ctx.principal);
      return sendJson(res, 200, result);
    }
    const reason = effectiveBody.reason || 'User requested immediate interruption';
    const interrupter = require('../core/interrupter');
    const safeOptions = sanitizeInterruptOptions(effectiveBody.options);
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
  try {
    requireAdminPrincipal(ctx.principal);
  } catch (err) {
    return sendError(res, err, err.statusCode || 403);
  }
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
    method: 'POST',
    route: '/api/intercom/auth/token',
    match: pathname => pathname === '/api/intercom/auth/token',
    handler: handleIssueToken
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

  let authResult = null;
  if (!isPublicHealthRoute) {
    authResult = authenticateRequest(req, ctx.authToken);
    if (!authResult.authorized) {
      httpTelemetry.route = 'unauthorized';
      return sendError(res, 'Unauthorized', 401);
    }
  }

  const routeContext = {
    ...ctx,
    port: expectedPort,
    host,
    parsedUrl,
    principal: authResult ? authResult.principal : null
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
