// src/core/server.js - HTTP Intercom Daemon (Silent, No Audio, No Unsolicited Prompts)
const http = require('http');
const { writeMessage, writeMessageSync, migrateLegacyMailboxSync, migrateLegacyMailboxAsync } = require('./mesh');
const { MessageEnvelope } = require('./message');
const { handleRequest, sendError } = require('../routes/router');
const { initServerAuthToken, persistServerAuthToken, cleanupServerAuthToken } = require('./auth');
const { metrics } = require('./metrics');

const AUTO_REPLY_ENABLED = process.argv.includes('--auto-reply') || process.env.INTERCOM_AUTO_REPLY === 'true';

const sseClients = new Set();
const MAX_SSE_BACKPRESSURE_BYTES = 1024 * 1024;
const DEFAULT_MAX_SSE_CLIENTS = 100;

function parsePositiveIntOption(optionValue, envName, fallback) {
  const raw = optionValue !== undefined && optionValue !== null
    ? optionValue
    : (envName ? process.env[envName] : undefined);
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num)) return fallback;
  return num;
}

function broadcastEvent(type, payload) {
  const data = JSON.stringify({ type, timestamp: new Date().toISOString(), payload });
  const packet = `event: ${type}\ndata: ${data}\n\n`;
  let removed = false;
  for (const client of sseClients) {
    if (client.destroyed || client.writableEnded) {
      sseClients.delete(client);
      removed = true;
      continue;
    }
    try {
      const ok = client.write(packet);
      if (!ok && client.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        sseClients.delete(client);
        removed = true;
        try { metrics.recordSseEviction('backpressure'); } catch {}
        try { client.destroy(); } catch {}
      }
    } catch {
      sseClients.delete(client);
      removed = true;
      try { metrics.recordSseEviction('write_error'); } catch {}
    }
  }
  if (removed) {
    try { metrics.recordSseClientCount(sseClients.size); } catch {}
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

  // Broadcast to all live SSE consumers
  broadcastEvent('message', msgObj);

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

  broadcastEvent('message', msgObj);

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
  const heartbeatTimer = setInterval(() => {
    const ping = `: ping ${Date.now()}\n\n`;
    let removed = false;
    for (const client of sseClients) {
      if (client.destroyed || client.writableEnded) {
        sseClients.delete(client);
        removed = true;
        continue;
      }
      try {
        const ok = client.write(ping);
        if (!ok && client.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
          sseClients.delete(client);
          removed = true;
          try { metrics.recordSseEviction('backpressure'); } catch {}
          try { client.destroy(); } catch {}
        }
      } catch {
        sseClients.delete(client);
        removed = true;
        try { metrics.recordSseEviction('write_error'); } catch {}
      }
    }
    if (removed) {
      try { metrics.recordSseClientCount(sseClients.size); } catch {}
    }
  }, 15000);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res, {
      dispatchMessage: dispatchMessageAsync,
      broadcastEvent,
      sseClients,
      maxSseClients,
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
    for (const client of sseClients) {
      try { if (!client.writableEnded) client.end(); } catch {}
      try { client.destroy(); } catch {}
    }
    sseClients.clear();
    try { metrics.recordSseClientCount(0); } catch {}
  });

  return server;
}

module.exports = {
  dispatchMessage,
  createServer,
  sendError
};
