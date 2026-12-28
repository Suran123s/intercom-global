// src/core/server.js - HTTP Intercom Daemon (Silent, No Audio, No Unsolicited Prompts)
const http = require('http');
const { writeMessage, writeMessageSync, migrateLegacyMailboxSync, migrateLegacyMailboxAsync } = require('./mesh');
const { MessageEnvelope } = require('./message');
const { handleRequest, sendError } = require('../routes/router');
const { initServerAuthToken, persistServerAuthToken, cleanupServerAuthToken } = require('./auth');
const { metrics } = require('./metrics');

const AUTO_REPLY_ENABLED = process.argv.includes('--auto-reply') || process.env.INTERCOM_AUTO_REPLY === 'true';

const agentSseClients = new Map(); // agentName -> Set<http.ServerResponse>
const observerSseClients = new Set(); // Authorized observer SSE streams
const MAX_SSE_BACKPRESSURE_BYTES = 1024 * 1024;
const DEFAULT_MAX_SSE_CLIENTS = 100;
const DEFAULT_MAX_SSE_CLIENTS_PER_AGENT = 10;
const DEFAULT_SSE_HEARTBEAT_MS = 15000;

function getTotalSseClientCount() {
  let total = observerSseClients.size;
  for (const clientSet of agentSseClients.values()) {
    total += clientSet.size;
  }
  return total;
}

function writeToClientSet(clientSet, packet, onEmpty = null) {
  let removed = false;
  for (const client of Array.from(clientSet)) {
    if (client.destroyed || client.writableEnded) {
      clientSet.delete(client);
      removed = true;
      continue;
    }
    try {
      const ok = client.write(packet);
      if (!ok && client.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        clientSet.delete(client);
        removed = true;
        try { metrics.recordSseEviction('backpressure'); } catch {}
        try { client.destroy(); } catch {}
      }
    } catch {
      clientSet.delete(client);
      removed = true;
      try { metrics.recordSseEviction('write_error'); } catch {}
    }
  }
  if (clientSet.size === 0 && typeof onEmpty === 'function') {
    onEmpty();
  }
  return removed;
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

function broadcastEvent(type, payload, options = {}) {
  const data = JSON.stringify({ type, timestamp: new Date().toISOString(), payload });
  const packet = `event: ${type}\ndata: ${data}\n\n`;
  let removed = false;

  const recipient = options.recipient || (type === 'message' && payload && (payload.to || payload.recipient)) || null;
  if (recipient) {
    const recipientSet = agentSseClients.get(recipient);
    if (recipientSet) {
      if (writeToClientSet(recipientSet, packet, () => agentSseClients.delete(recipient))) {
        removed = true;
      }
    }
  }

  if (writeToClientSet(observerSseClients, packet)) {
    removed = true;
  }

  if (removed) {
    try { metrics.recordSseClientCount(getTotalSseClientCount()); } catch {}
  }
}

function notifySystem(from, to, message) {
  // Silent no-op
}

function dispatchMessage(from, to, message, isAutoReply = false) {
  const startMs = performance.now();
  // Migrate any existing legacy monolithic mailbox
  migrateLegacyMailboxSync(to);

  const envelope = MessageEnvelope.create({
    sender: from,
    recipient: to,
    type: 'task_dispatch',
    payload: { message }
  });

  writeMessageSync(to, envelope);

  const msgObj = {
    id: envelope.id,
    from,
    to,
    message,
    timestamp: envelope.timestamp,
    read: false,
    envelope: envelope.toJSON()
  };

  // Deliver to recipient agent's SSE connections and authorized observer connections only
  broadcastEvent('message', msgObj, { recipient: to });

  try {
    metrics.recordMessageDelivered(
      envelope.type,
      envelope.recipient,
      'delivered',
      Math.max(0.01, performance.now() - startMs)
    );
  } catch {}

  return msgObj;
}

async function dispatchMessageAsync(from, to, message, isAutoReply = false) {
  const startMs = performance.now();
  await migrateLegacyMailboxAsync(to);

  const envelope = MessageEnvelope.create({
    sender: from,
    recipient: to,
    type: 'task_dispatch',
    payload: { message }
  });

  await writeMessage(to, envelope);

  const msgObj = {
    id: envelope.id,
    from,
    to,
    message,
    timestamp: envelope.timestamp,
    read: false,
    envelope: envelope.toJSON()
  };

  broadcastEvent('message', msgObj, { recipient: to });

  try {
    metrics.recordMessageDelivered(
      envelope.type,
      envelope.recipient,
      'delivered',
      Math.max(0.01, performance.now() - startMs)
    );
  } catch {}

  return msgObj;
}

function createServer(options = {}) {
  const hasExplicitToken = typeof options.authToken === 'string' && Boolean(options.authToken.trim());
  const authInit = initServerAuthToken({ token: options.authToken, persist: false });
  const ownedTokenFiles = [...authInit.ownedFiles];
  const maxSseClients = parsePositiveIntOption(options.maxSseClients, 'INTERCOM_MAX_SSE_CLIENTS', DEFAULT_MAX_SSE_CLIENTS);
  const maxSseClientsPerAgent = parsePositiveIntOption(
    options.maxSseClientsPerAgent,
    'INTERCOM_MAX_SSE_CLIENTS_PER_AGENT',
    DEFAULT_MAX_SSE_CLIENTS_PER_AGENT
  );
  const strictAgentAuth = typeof options.strictAgentAuth === 'boolean' ? options.strictAgentAuth : undefined;
  const heartbeatIntervalMs = parsePositiveIntOption(
    options.heartbeatIntervalMs,
    'INTERCOM_SSE_HEARTBEAT_MS',
    DEFAULT_SSE_HEARTBEAT_MS
  );
  const heartbeatTimer = setInterval(() => {
    const ping = `: ping ${Date.now()}\n\n`;
    let removed = false;
    for (const [agent, clientSet] of Array.from(agentSseClients.entries())) {
      if (writeToClientSet(clientSet, ping, () => agentSseClients.delete(agent))) {
        removed = true;
      }
    }
    if (writeToClientSet(observerSseClients, ping)) {
      removed = true;
    }
    if (removed) {
      try { metrics.recordSseClientCount(getTotalSseClientCount()); } catch {}
    }
  }, heartbeatIntervalMs);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res, {
      dispatchMessage: dispatchMessageAsync,
      broadcastEvent,
      agentSseClients,
      observerSseClients,
      maxSseClients,
      maxSseClientsPerAgent,
      strictAgentAuth,
      AUTO_REPLY_ENABLED,
      authToken: authInit.token
    });
  });

  server.authToken = authInit.token;

  server.on('listening', () => {
    if (hasExplicitToken) return;
    const addr = server.address();
    const port = addr && typeof addr === 'object' && addr.port ? addr.port : null;
    const persistedFiles = persistServerAuthToken(authInit.token, port);
    for (const f of persistedFiles) {
      if (!ownedTokenFiles.includes(f)) {
        ownedTokenFiles.push(f);
      }
    }
  });

  server.on('close', () => {
    clearInterval(heartbeatTimer);
    cleanupServerAuthToken(authInit.token, ownedTokenFiles);
    ownedTokenFiles.length = 0;
    for (const clientSet of agentSseClients.values()) {
      for (const client of clientSet) {
        try { if (!client.writableEnded) client.end(); } catch {}
        try { client.destroy(); } catch {}
      }
    }
    agentSseClients.clear();
    for (const client of observerSseClients) {
      try { if (!client.writableEnded) client.end(); } catch {}
      try { client.destroy(); } catch {}
    }
    observerSseClients.clear();
    try { metrics.recordSseClientCount(0); } catch {}
  });

  return server;
}

module.exports = {
  dispatchMessage,
  createServer,
  sendError,
  _internals: {
    agentSseClients,
    observerSseClients,
    getTotalSseClientCount,
    writeToClientSet,
    parsePositiveIntOption,
    broadcastEvent,
    MAX_SSE_BACKPRESSURE_BYTES,
    DEFAULT_SSE_HEARTBEAT_MS
  }
};
