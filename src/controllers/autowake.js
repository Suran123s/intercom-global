// src/controllers/autowake.js - Universal Multi-Agent Auto-Wake & Interrupt Controller
const net = require('net');
const { getBrokerConnectTarget, getPort } = require('../config');
const { validateAgentName, sanitizeAgentName, writeMessageSync, listActiveMailboxes } = require('../core/mesh');
const { MessageEnvelope } = require('../core/message');
const piIntercom = require('../bridges/pi-intercom');
const { spawnAgent } = require('./spawner');
const {
  validateEndpointUrl,
  isRedirectBlockedError,
  fetchValidatedEndpoint,
  authorizeCloudWake,
  SlidingWindowRateLimiter
} = require('../core/policy');
const { getAuthHeaders } = require('../core/auth');
const { metrics, logStructuredError } = require('../core/metrics');

function extractErrorCode(err) {
  if (!err || typeof err !== 'object') return undefined;
  if (err.code !== undefined && err.code !== null && String(err.code).trim()) {
    return String(err.code);
  }
  if (err.cause && typeof err.cause === 'object' && err.cause.code !== undefined && err.cause.code !== null && String(err.cause.code).trim()) {
    return String(err.cause.code);
  }
  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return 'ETIMEDOUT';
  }
  return undefined;
}

async function drainOrCancelResponseBody(res, preferCancel = false) {
  if (!res) return;
  try {
    if (preferCancel && res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel();
      return;
    }
    if (typeof res.text === 'function') {
      await res.text();
      return;
    }
    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    }
  } catch {}
}

const cloudWakeRateLimiter = new SlidingWindowRateLimiter({
  maxRequests: 3,
  windowMs: 60 * 1000
});

function resetCloudWakeRateLimit() {
  cloudWakeRateLimiter.reset();
}

const connectSocket = piIntercom.connectSocket || ((target, connectListener) => {
  if (typeof target === 'object' && target !== null && target.host && target.port) {
    return net.connect({ host: target.host, port: target.port }, connectListener);
  }
  return net.connect(target, connectListener);
});

function wakePiAgent(targetName, message, callback, isRetry = false) {
  let finished = false;
  let retryPending = false;
  let socketTimeout = null;
  let registerTimer = null;
  let endTimer = null;
  let retryTimer = null;

  const clearTimers = () => {
    if (socketTimeout) { clearTimeout(socketTimeout); socketTimeout = null; }
    if (registerTimer) { clearTimeout(registerTimer); registerTimer = null; }
    if (endTimer) { clearTimeout(endTimer); endTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  };

  const done = (result, telemetry = null) => {
    if (finished) return;
    finished = true;
    clearTimers();
    if (telemetry) {
      metrics.recordWakeOutcome('pi-intercom-ipc', telemetry.status);
      if (telemetry.log) {
        logStructuredError(telemetry.log);
      }
    }
    if (callback) callback(result);
  };

  const socket = connectSocket(getBrokerConnectTarget(), () => {
    const senderId = 'wake-' + Date.now();
    piIntercom.writeFrame(socket, {
      type: 'register',
      protocolVersion: 1,
      session: {
        id: senderId,
        name: 'autowake-controller',
        cwd: process.cwd(),
        model: 'autowake-controller',
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
        status: 'active'
      }
    });

    registerTimer = setTimeout(() => {
      if (finished) return;
      const msgId = 'msg-' + Date.now();
      piIntercom.writeFrame(socket, {
        type: 'send',
        to: targetName,
        message: {
          id: msgId,
          timestamp: Date.now(),
          content: { text: message }
        }
      });
      console.log(`⚡ [AUTOWAKE PI] Sent direct interrupting turn trigger to Pi session: "${String(targetName).toUpperCase()}"`);
      endTimer = setTimeout(() => {
        try { socket.end(); } catch {}
        done(
          { delivered: true, method: 'pi-intercom-ipc', target: targetName },
          { status: 'delivered' }
        );
      }, 400);
      if (typeof endTimer.unref === 'function') endTimer.unref();
    }, 150);
    if (typeof registerTimer.unref === 'function') registerTimer.unref();
  });

  // Safety timeout in case pipe hangs
  socketTimeout = setTimeout(() => {
    try { socket.destroy(); } catch {}
    done(
      { delivered: false, method: 'pi-intercom-ipc', reason: 'Connection timed out' },
      {
        status: 'timeout',
        log: {
          event: 'wake_timeout',
          subsystem: 'autowake',
          errorCode: 'ETIMEDOUT',
          message: 'Pi broker IPC socket timed out'
        }
      }
    );
  }, 2500);
  if (typeof socketTimeout.unref === 'function') socketTimeout.unref();

  socket.on('error', (err) => {
    if (socketTimeout) { clearTimeout(socketTimeout); socketTimeout = null; }
    try { socket.destroy(); } catch {}
    if (!isRetry) {
      const spawned = piIntercom.tryAutoSpawnPiBroker();
      if (spawned) {
        retryPending = true;
        console.log(`🚀 [AUTOWAKE PI] Auto-spawning background Pi Intercom Broker for "${String(targetName).toUpperCase()}"...`);
        retryTimer = setTimeout(() => {
          retryPending = false;
          wakePiAgent(targetName, message, callback, true);
        }, 1000);
        if (typeof retryTimer.unref === 'function') retryTimer.unref();
        return;
      }
    }
    done(
      { delivered: false, method: 'pi-intercom-ipc', reason: `Pi Broker offline: ${err.message}` },
      {
        status: 'offline',
        log: {
          event: 'wake_failed',
          subsystem: 'autowake',
          err,
          errorCode: extractErrorCode(err),
          message: `Pi Broker offline: ${err.message}`
        }
      }
    );
  });

  socket.on('close', () => {
    if (retryPending) return;
    done(
      { delivered: false, method: 'pi-intercom-ipc', reason: 'Socket closed prematurely' },
      {
        status: 'failed',
        log: {
          event: 'wake_failed',
          subsystem: 'autowake',
          message: 'Pi Broker socket closed prematurely'
        }
      }
    );
  });
}

function wakeCliAgent(targetName, message) {
  let cleanTarget;
  try {
    cleanTarget = validateAgentName(targetName);
  } catch {
    cleanTarget = sanitizeAgentName(targetName);
  }

  const envelope = MessageEnvelope.create({
    sender: 'autowake',
    recipient: cleanTarget,
    type: 'task_dispatch',
    payload: { message }
  });

  try {
    const writeRes = writeMessageSync(cleanTarget, envelope);
    console.log(`⚡ [AUTOWAKE MAILBOX] Dispatched to durable session mailbox: "${cleanTarget.toUpperCase()}"`);
    metrics.recordWakeOutcome('durable-mailbox', 'delivered');

    // Audio beep completely removed

    return { delivered: true, method: 'durable-mailbox', file: writeRes.path, target: cleanTarget };
  } catch (err) {
    metrics.recordWakeOutcome('durable-mailbox', 'failed');
    logStructuredError({
      event: 'wake_failed',
      subsystem: 'autowake',
      err,
      errorCode: extractErrorCode(err),
      message: `Failed to dispatch durable mailbox wake: ${err && err.message ? err.message : 'write error'}`
    });
    throw err;
  }
}

function wakeOpenCodeAgent(targetName, message, callback) {
  const isOpenCode = targetName.toLowerCase().startsWith('opencode') || targetName.toLowerCase() === 'all';
  const port = process.env.OPENCODE_PORT || 4096;
  const rawBaseUrl = process.env.OPENCODE_URL || `http://127.0.0.1:${port}`;

  if (isOpenCode) {
    const urlCheck = validateEndpointUrl(rawBaseUrl, {
      allowedProtocols: ['http:', 'https:'],
      allowlistEnvVar: 'INTERCOM_ALLOWED_WAKE_HOSTS',
      context: 'OPENCODE_URL'
    });
    if (!urlCheck.ok) {
      console.error(`[AUTOWAKE OPENCODE BLOCKED] ${urlCheck.reason}`);
      metrics.recordWakeOutcome('opencode-rest', 'blocked');
      logStructuredError({
        event: 'wake_blocked',
        subsystem: 'autowake',
        message: urlCheck.reason
      });
      if (callback) callback({ delivered: false, method: 'opencode-rest', reason: urlCheck.reason });
      return;
    }
    const baseUrl = urlCheck.url;
    const policyOpts = {
      allowedProtocols: ['http:', 'https:'],
      allowlistEnvVar: 'INTERCOM_ALLOWED_WAKE_HOSTS',
      context: 'OPENCODE_URL'
    };

    fetchValidatedEndpoint(`${baseUrl}/session`, {
      ...policyOpts,
      fetchOptions: { method: 'GET' },
      timeoutMs: 1500
    })
      .then(async (res) => {
        if (!res.ok) {
          await drainOrCancelResponseBody(res, true);
          const httpErr = new Error(`HTTP ${res.status}`);
          httpErr.statusCode = res.status;
          throw httpErr;
        }
        return res.json();
      })
      .then(async (sessions) => {
        const activeSession = Array.isArray(sessions) && sessions.length > 0 ? sessions[0].id || sessions[0] : 'default';
        const promptRes = await fetchValidatedEndpoint(`${baseUrl}/session/${encodeURIComponent(String(activeSession))}/prompt_async`, {
          ...policyOpts,
          fetchOptions: {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt: `[Intercom AutoWake]: ${message}` })
          },
          timeoutMs: 1500
        });
        if (!promptRes.ok) {
          await drainOrCancelResponseBody(promptRes, true);
          const httpErr = new Error(`HTTP ${promptRes.status}`);
          httpErr.statusCode = promptRes.status;
          throw httpErr;
        }
        await drainOrCancelResponseBody(promptRes, false);
        return activeSession;
      })
      .then((sess) => {
        console.log(`⚡ [AUTOWAKE OPENCODE] Triggered prompt in active OpenCode session (${sess}).`);
        metrics.recordWakeOutcome('opencode-rest', 'delivered');
        if (callback) callback({ delivered: true, method: 'opencode-rest', url: baseUrl, session: sess });
      })
      .catch((err) => {
        if (isRedirectBlockedError(err)) {
          const reason = err.message;
          console.error(`[AUTOWAKE OPENCODE BLOCKED] ${reason}`);
          metrics.recordWakeOutcome('opencode-rest', 'blocked');
          logStructuredError({
            event: 'wake_blocked',
            subsystem: 'autowake',
            err,
            message: reason
          });
          if (callback) callback({ delivered: false, method: 'opencode-rest', reason });
          return;
        }
        if (err && Number.isInteger(err.statusCode)) {
          const statusCode = err.statusCode;
          const reason = `OpenCode API server returned HTTP ${statusCode} at ${baseUrl}`;
          console.log(`ℹ️ [AUTOWAKE OPENCODE NOTICE] ${reason}`);
          metrics.recordWakeOutcome('opencode-rest', 'http_error');
          logStructuredError({
            event: 'wake_http_error',
            subsystem: 'autowake',
            statusCode,
            err,
            message: reason
          });
          if (callback) callback({ delivered: false, method: 'opencode-rest', statusCode, reason });
          return;
        }
        const errorCode = extractErrorCode(err);
        const isTimeout = Boolean(err && (err.name === 'TimeoutError' || err.name === 'AbortError' || errorCode === 'ETIMEDOUT'));
        const reason = `OpenCode API server offline at ${baseUrl} (Start with 'opencode serve')`;
        console.log(`ℹ️ [AUTOWAKE OPENCODE NOTICE] ${reason}`);
        metrics.recordWakeOutcome('opencode-rest', isTimeout ? 'timeout' : 'offline');
        logStructuredError({
          event: isTimeout ? 'wake_timeout' : 'wake_failed',
          subsystem: 'autowake',
          errorCode,
          err,
          message: `${reason}: ${err && err.message ? err.message : 'connection failed'}`
        });
        const result = { delivered: false, method: 'opencode-rest', reason };
        if (errorCode) result.errorCode = errorCode;
        if (callback) callback(result);
      });
  } else {
    if (callback) callback({ delivered: false, skipped: true });
  }
}

function wakeHermesAgent(targetName, message, callback) {
  const isHermes = targetName.toLowerCase().startsWith('hermes') || targetName.toLowerCase() === 'all';
  const port = process.env.HERMES_PORT || 8000;
  const rawBaseUrl = process.env.HERMES_URL || `http://127.0.0.1:${port}`;

  if (isHermes) {
    const urlCheck = validateEndpointUrl(rawBaseUrl, {
      allowedProtocols: ['http:', 'https:'],
      allowlistEnvVar: 'INTERCOM_ALLOWED_WAKE_HOSTS',
      context: 'HERMES_URL'
    });
    if (!urlCheck.ok) {
      console.error(`[AUTOWAKE HERMES BLOCKED] ${urlCheck.reason}`);
      metrics.recordWakeOutcome('hermes-gateway', 'blocked');
      logStructuredError({
        event: 'wake_blocked',
        subsystem: 'autowake',
        message: urlCheck.reason
      });
      if (callback) callback({ delivered: false, method: 'hermes-gateway', reason: urlCheck.reason });
      return;
    }
    const baseUrl = urlCheck.url;

    fetchValidatedEndpoint(`${baseUrl}/v1/chat/completions`, {
      allowedProtocols: ['http:', 'https:'],
      allowlistEnvVar: 'INTERCOM_ALLOWED_WAKE_HOSTS',
      context: 'HERMES_URL',
      fetchOptions: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'hermes',
          messages: [{ role: 'user', content: `[Intercom AutoWake]: ${message}` }],
          stream: false
        })
      },
      timeoutMs: 1500
    })
      .then(async (res) => {
        if (!res.ok) {
          await drainOrCancelResponseBody(res, true);
          const httpErr = new Error(`HTTP ${res.status}`);
          httpErr.statusCode = res.status;
          throw httpErr;
        }
        await drainOrCancelResponseBody(res, false);
        console.log(`⚡ [AUTOWAKE HERMES] Dispatched prompt to Hermes Gateway API (${baseUrl}).`);
        metrics.recordWakeOutcome('hermes-gateway', 'delivered');
        if (callback) callback({ delivered: true, method: 'hermes-gateway', url: baseUrl });
      })
      .catch((err) => {
        if (isRedirectBlockedError(err)) {
          const reason = err.message;
          console.error(`[AUTOWAKE HERMES BLOCKED] ${reason}`);
          metrics.recordWakeOutcome('hermes-gateway', 'blocked');
          logStructuredError({
            event: 'wake_blocked',
            subsystem: 'autowake',
            err,
            message: reason
          });
          if (callback) callback({ delivered: false, method: 'hermes-gateway', reason });
          return;
        }
        if (err && Number.isInteger(err.statusCode)) {
          const statusCode = err.statusCode;
          const reason = `Hermes Gateway returned HTTP ${statusCode} at ${baseUrl}`;
          console.log(`ℹ️ [AUTOWAKE HERMES NOTICE] ${reason}`);
          metrics.recordWakeOutcome('hermes-gateway', 'http_error');
          logStructuredError({
            event: 'wake_http_error',
            subsystem: 'autowake',
            statusCode,
            err,
            message: reason
          });
          if (callback) callback({ delivered: false, method: 'hermes-gateway', statusCode, reason });
          return;
        }
        const errorCode = extractErrorCode(err);
        const isTimeout = Boolean(err && (err.name === 'TimeoutError' || err.name === 'AbortError' || errorCode === 'ETIMEDOUT'));
        const reason = `Hermes Gateway offline at ${baseUrl} (Start with 'hermes gateway')`;
        console.log(`ℹ️ [AUTOWAKE HERMES NOTICE] ${reason}`);
        metrics.recordWakeOutcome('hermes-gateway', isTimeout ? 'timeout' : 'offline');
        logStructuredError({
          event: isTimeout ? 'wake_timeout' : 'wake_failed',
          subsystem: 'autowake',
          errorCode,
          err,
          message: `${reason}: ${err && err.message ? err.message : 'connection failed'}`
        });
        const result = { delivered: false, method: 'hermes-gateway', reason };
        if (errorCode) result.errorCode = errorCode;
        if (callback) callback(result);
      });
  } else {
    if (callback) callback({ delivered: false, skipped: true });
  }
}

async function wakeCloudAgent(targetName, message, options = {}) {
  if (targetName.toLowerCase().startsWith('devin')) {
    const auth = authorizeCloudWake(options);
    if (!auth.ok) {
      console.error(`[AUTOWAKE CLOUD BLOCKED] ${auth.reason}`);
      metrics.recordWakeOutcome('devin-cloud', 'blocked');
      logStructuredError({
        event: 'wake_blocked',
        subsystem: 'autowake',
        message: auth.reason
      });
      return { delivered: false, method: 'devin-cloud', reason: auth.reason };
    }

    const envMax = Number(process.env.INTERCOM_CLOUD_WAKE_MAX_REQUESTS);
    const envWindow = Number(process.env.INTERCOM_CLOUD_WAKE_WINDOW_MS);
    const rateCheck = cloudWakeRateLimiter.consume(Date.now(), {
      maxRequests: (options && options.rateLimit && options.rateLimit.maxRequests) || (Number.isFinite(envMax) && envMax > 0 ? envMax : undefined),
      windowMs: (options && options.rateLimit && options.rateLimit.windowMs) || (Number.isFinite(envWindow) && envWindow > 0 ? envWindow : undefined)
    });
    if (!rateCheck.ok) {
      console.error(`[AUTOWAKE CLOUD BLOCKED] ${rateCheck.reason}`);
      metrics.recordWakeOutcome('devin-cloud', 'rate_limited');
      logStructuredError({
        event: 'wake_rate_limited',
        subsystem: 'autowake',
        message: rateCheck.reason
      });
      return { delivered: false, method: 'devin-cloud', reason: rateCheck.reason };
    }

    if (process.env.DEVIN_API_KEY) {
      console.log(`🚀 [AUTOWAKE CLOUD] Triggering Devin API session...`);
      try {
        const res = await fetch('https://api.devin.ai/v1/sessions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.DEVIN_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ prompt: message }),
          redirect: 'error',
          signal: AbortSignal.timeout(3000)
        });
        if (!res.ok) {
          await drainOrCancelResponseBody(res, true);
          const statusCode = res.status;
          const reason = `Devin API returned HTTP ${statusCode}`;
          metrics.recordWakeOutcome('devin-cloud', 'http_error');
          logStructuredError({
            event: 'wake_http_error',
            subsystem: 'autowake',
            statusCode,
            message: reason
          });
          return { delivered: false, method: 'devin-cloud', statusCode, reason };
        }
        await drainOrCancelResponseBody(res, false);
        metrics.recordWakeOutcome('devin-cloud', 'delivered');
        return { delivered: true, method: 'devin-cloud', statusCode: res.status };
      } catch (err) {
        if (isRedirectBlockedError(err)) {
          const reason = 'Devin wake error: HTTP redirects are not permitted';
          metrics.recordWakeOutcome('devin-cloud', 'blocked');
          logStructuredError({
            event: 'wake_blocked',
            subsystem: 'autowake',
            err,
            message: reason
          });
          return { delivered: false, method: 'devin-cloud', reason };
        }
        const errorCode = extractErrorCode(err);
        const isTimeout = Boolean(err && (err.name === 'TimeoutError' || err.name === 'AbortError' || errorCode === 'ETIMEDOUT'));
        const reason = `Devin wake error: ${err && err.message ? err.message : 'network error'}`;
        metrics.recordWakeOutcome('devin-cloud', isTimeout ? 'timeout' : 'failed');
        logStructuredError({
          event: isTimeout ? 'wake_timeout' : 'wake_failed',
          subsystem: 'autowake',
          errorCode,
          err,
          message: reason
        });
        const result = { delivered: false, method: 'devin-cloud', reason };
        if (errorCode) result.errorCode = errorCode;
        return result;
      }
    } else {
      const reason = 'Devin API key not set (DEVIN_API_KEY missing)';
      console.log(`ℹ️ [AUTOWAKE CLOUD NOTICE] ${reason}`);
      metrics.recordWakeOutcome('devin-cloud', 'failed');
      logStructuredError({
        event: 'wake_failed',
        subsystem: 'autowake',
        errorCode: 'MISSING_API_KEY',
        message: reason
      });
      return { delivered: false, method: 'devin-cloud', reason };
    }
  }
  return { delivered: false, skipped: true };
}

function logWakeHeader(to, message, options = {}) {
  console.log(`\n===========================================================`);
  console.log(`🔔 [UNIVERSAL AUTOWAKE TRIGGER INITIATED]`);
  console.log(`🎯 Recipient : ${to.toUpperCase()}`);
  console.log(`💬 Message   : "${message}"`);
  if (options.autoSpawn) console.log(`🚀 Auto-Spawn: ENABLED (Will attempt launch if offline)`);
  console.log(`===========================================================\n`);
}

function logDeliveryDiagnostics(to, channels) {
  console.log(`\n📋 [DELIVERY DIAGNOSTICS FOR ${to.toUpperCase()}]:`);
  console.log(`- 📬 Durable Mailbox : ✅ DELIVERED (${channels.mailbox?.file})`);
  if (channels.pi?.delivered) console.log(`- 🥧 Pi IPC Pipe     : ✅ DELIVERED`);
  else if (channels.pi?.reason) console.log(`- 🥧 Pi IPC Pipe     : ℹ️ NOT CONNECTED (${channels.pi.reason})`);

  if (channels.opencode?.delivered) console.log(`- 💻 OpenCode REST   : ✅ PROMPT INJECTED (Session: ${channels.opencode.session})`);
  else if (channels.opencode?.reason) console.log(`- 💻 OpenCode REST   : ℹ️ OFFLINE (${channels.opencode.reason})`);

  if (channels.hermes?.delivered) console.log(`- 🦙 Hermes Gateway  : ✅ DISPATCHED (${channels.hermes.url})`);
  else if (channels.hermes?.reason) console.log(`- 🦙 Hermes Gateway  : ℹ️ OFFLINE (${channels.hermes.reason})`);

  if (channels.cloud?.delivered) console.log(`- ☁️ Devin Cloud     : ✅ SESSION TRIGGERED`);
  else if (channels.cloud?.reason) console.log(`- ☁️ Devin Cloud     : ℹ️ SKIPPED (${channels.cloud.reason})`);

  console.log(`- 🔔 Desktop Toast   : ℹ️ OS NOTIFICATION DISABLED`);
  console.log(`===========================================================\n`);
}

async function dispatchChannels(to, message) {
  const pi = await new Promise((resolve) => wakePiAgent(to, message, resolve));
  const opencode = await new Promise((resolve) => wakeOpenCodeAgent(to, message, resolve));
  const hermes = await new Promise((resolve) => wakeHermesAgent(to, message, resolve));
  const mailbox = wakeCliAgent(to, message);
  const cloud = await wakeCloudAgent(to, message);

  return { pi, opencode, hermes, mailbox, cloud };
}

async function executeWake(to, message, callback) {
  const channels = await dispatchChannels(to, message);
  const report = {
    target: to,
    timestamp: new Date().toISOString(),
    channels
  };

  // OS balloon notification disabled
  logDeliveryDiagnostics(to, channels);

  if (callback) callback(report);
  return report;
}

function wakeAgent(to, message, callback, options = {}) {
  logWakeHeader(to, message, options);

  const runWake = () => executeWake(to, message, callback);

  if (options.autoSpawn) {
    spawnAgent(to).then(runWake).catch(runWake);
  } else {
    runWake();
  }
}

function resolveDoctorPort(rawPort) {
  if (typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535) {
    return rawPort;
  }
  if (typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim())) {
    const parsed = Number(rawPort.trim());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }
  return getPort();
}

async function diagnoseMesh(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const status = {
    timestamp: new Date().toISOString(),
    services: {}
  };

  const piTarget = getBrokerConnectTarget();
  const port = resolveDoctorPort(opts.port);
  const explicitAuthToken = typeof opts.authToken === 'string' && opts.authToken.trim()
    ? opts.authToken.trim()
    : null;
  const daemonHeaders = explicitAuthToken
    ? { Authorization: `Bearer ${explicitAuthToken}` }
    : getAuthHeaders(port);

  // 1. Pi Broker
  status.services.piBroker = await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      resolve(res);
    };

    const socket = connectSocket(piTarget, () => {
      try { socket.end(); } catch {}
      finish({ status: 'ONLINE', target: typeof piTarget === 'object' ? `${piTarget.host}:${piTarget.port}` : piTarget });
    });
    socket.on('error', (err) => {
      finish({ status: 'OFFLINE', reason: err.message, remediation: "Launch Pi session with 'pi-intercom' extension" });
    });
    timer = setTimeout(() => {
      try { socket.destroy(); } catch {}
      finish({ status: 'TIMEOUT', reason: 'Broker socket timed out' });
    }, 1000);
    if (typeof timer.unref === 'function') timer.unref();
  });

  // 2. OpenCode API
  const opencodePort = process.env.OPENCODE_PORT || 4096;
  const rawOpencodeUrl = process.env.OPENCODE_URL || `http://127.0.0.1:${opencodePort}`;
  const opencodeUrlCheck = validateEndpointUrl(rawOpencodeUrl, {
    allowedProtocols: ['http:', 'https:'],
    allowlistEnvVar: 'INTERCOM_ALLOWED_WAKE_HOSTS',
    context: 'OPENCODE_URL'
  });
  if (!opencodeUrlCheck.ok) {
    status.services.opencodeApi = { status: 'BLOCKED', url: rawOpencodeUrl, reason: opencodeUrlCheck.reason };
  } else {
    const opencodeUrl = opencodeUrlCheck.url;
    status.services.opencodeApi = await fetchValidatedEndpoint(`${opencodeUrl}/session`, {
      allowedProtocols: ['http:', 'https:'],
      allowlistEnvVar: 'INTERCOM_ALLOWED_WAKE_HOSTS',
      context: 'OPENCODE_URL',
      timeoutMs: 1000
    })
      .then(async (res) => {
        if (!res.ok) {
          try { await res.body?.cancel(); } catch {}
          throw new Error(`HTTP ${res.status}`);
        }
        const sessions = await res.json();
        return { status: 'ONLINE', url: opencodeUrl, activeSessions: Array.isArray(sessions) ? sessions.length : 0 };
      })
      .catch(err => ({ status: 'OFFLINE', url: opencodeUrl, reason: err.message, remediation: `Start OpenCode with 'opencode serve --port ${opencodePort}'` }));
  }

  // 3. Hermes Gateway
  const hermesPort = process.env.HERMES_PORT || 8000;
  const rawHermesUrl = process.env.HERMES_URL || `http://127.0.0.1:${hermesPort}`;
  const hermesUrlCheck = validateEndpointUrl(rawHermesUrl, {
    allowedProtocols: ['http:', 'https:'],
    allowlistEnvVar: 'INTERCOM_ALLOWED_WAKE_HOSTS',
    context: 'HERMES_URL'
  });
  if (!hermesUrlCheck.ok) {
    status.services.hermesGateway = { status: 'BLOCKED', url: rawHermesUrl, reason: hermesUrlCheck.reason };
  } else {
    const hermesUrl = hermesUrlCheck.url;
    status.services.hermesGateway = await fetchValidatedEndpoint(`${hermesUrl}/v1/models`, {
      allowedProtocols: ['http:', 'https:'],
      allowlistEnvVar: 'INTERCOM_ALLOWED_WAKE_HOSTS',
      context: 'HERMES_URL',
      timeoutMs: 1000
    })
      .then(async (res) => {
        if (!res.ok) {
          try { await res.body?.cancel(); } catch {}
          throw new Error(`HTTP ${res.status}`);
        }
        try { await res.body?.cancel(); } catch {}
        return { status: 'ONLINE', url: hermesUrl };
      })
      .catch(err => ({ status: 'OFFLINE', url: hermesUrl, reason: err.message, remediation: `Start Hermes with 'hermes gateway'` }));
  }

  // 4. Global Intercom Daemon
  const daemonUrl = `http://127.0.0.1:${port}`;
  status.services.intercomDaemon = await fetchValidatedEndpoint(`${daemonUrl}/.well-known/agent.json`, {
    allowedProtocols: ['http:'],
    context: 'intercom daemon probe',
    fetchOptions: { headers: daemonHeaders },
    timeoutMs: 1000
  })
    .then(async (res) => {
      if (!res.ok) {
        try { await res.body?.cancel(); } catch {}
        throw new Error(`HTTP ${res.status}`);
      }
      const card = await res.json();
      return { status: 'ONLINE', port, url: daemonUrl, agentCard: card.name };
    })
    .catch(err => ({ status: 'OFFLINE', port, url: daemonUrl, reason: err.message, remediation: "Start daemon with 'intercom server'" }));

  // 5. Active Mailboxes
  status.mailboxes = await listActiveMailboxes();

  return status;
}

module.exports = {
  wakeAgent,
  wakePiAgent,
  wakeOpenCodeAgent,
  wakeHermesAgent,
  wakeCliAgent,
  wakeCloudAgent,
  diagnoseMesh,
  resetCloudWakeRateLimit
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const toIdx = args.indexOf('--to');
  const msgIdx = args.indexOf('--msg');
  if (toIdx === -1 || msgIdx === -1) {
    console.error('Usage: node autowake.js --to <agentName> --msg "<task>"');
    process.exit(1);
  }
  wakeAgent(args[toIdx + 1], args[msgIdx + 1], () => {
    setTimeout(() => process.exit(0), 500);
  });
}
