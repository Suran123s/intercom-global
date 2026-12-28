// src/core/doctor.js - Shared Mesh Health & Connectivity Diagnostics for CLI and HTTP
const fs = require('fs');
const net = require('net');
const { getPort, getMeshDir, getBrokerConnectTarget } = require('../config');
const { getDaemonStatus } = require('./daemon');
const { safeMkdirSync, DIR_MODE, SecurityError } = require('./safe-fs');
const { metrics } = require('./metrics');
const { listActiveAgents } = require('./registry');
const { listActiveMailboxes } = require('./mesh');
const piIntercom = require('../bridges/pi-intercom');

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

function defaultConnectSocket(target, connectListener) {
  if (typeof piIntercom.connectSocket === 'function') {
    return piIntercom.connectSocket(target, connectListener);
  }
  if (typeof target === 'object' && target !== null && target.host && target.port) {
    return net.connect({ host: target.host, port: target.port }, connectListener);
  }
  return net.connect(target, connectListener);
}

async function probePiBroker(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const target = opts.target !== undefined ? opts.target : getBrokerConnectTarget();
  const label = typeof target === 'object' && target !== null
    ? `${target.host}:${target.port}`
    : String(target);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : 1000;
  const connectFn = typeof opts.connectSocket === 'function'
    ? opts.connectSocket
    : defaultConnectSocket;

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(res);
    };

    try {
      const socket = connectFn(target, () => {
        try { socket.end(); } catch {}
        finish({ status: 'ONLINE', target: label });
      });
      socket.on('error', (err) => {
        finish({
          status: 'OFFLINE',
          target: label,
          reason: err.message,
          remediation: "Launch Pi session with 'pi-intercom' extension"
        });
      });
      timer = setTimeout(() => {
        try { socket.destroy(); } catch {}
        finish({
          status: 'TIMEOUT',
          target: label,
          reason: 'Broker socket timed out'
        });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    } catch (err) {
      finish({
        status: 'OFFLINE',
        target: label,
        reason: err.message,
        remediation: "Launch Pi session with 'pi-intercom' extension"
      });
    }
  });
}

function formatDaemonService(port, daemonStatus) {
  const daemonUrl = `http://127.0.0.1:${port}`;
  if (daemonStatus.running) {
    return {
      status: 'ONLINE',
      port,
      url: daemonUrl,
      pid: daemonStatus.details && daemonStatus.details.pid !== undefined ? daemonStatus.details.pid : null,
      uptime: daemonStatus.details && daemonStatus.details.uptime !== undefined ? daemonStatus.details.uptime : null,
      version: daemonStatus.details && daemonStatus.details.version !== undefined ? daemonStatus.details.version : null,
      sseUrl: `${daemonUrl}/api/intercom/events`
    };
  }
  if (daemonStatus.conflict) {
    return {
      status: 'PORT_CONFLICT',
      port,
      url: daemonUrl,
      reason: daemonStatus.reason || 'unexpected HTTP response',
      statusCode: daemonStatus.statusCode !== undefined ? daemonStatus.statusCode : null
    };
  }
  return {
    status: 'OFFLINE',
    port,
    url: daemonUrl,
    reason: daemonStatus.reason || 'Daemon offline',
    remediation: "Start daemon with 'intercom daemon start'"
  };
}

async function runDoctorDiagnostics(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const port = resolveDoctorPort(opts.port);
  const meshDir = typeof opts.meshDir === 'string' && opts.meshDir.trim()
    ? opts.meshDir
    : getMeshDir();
  const timestamp = new Date().toISOString();

  // 1. Daemon status via unauthenticated /api/intercom/health
  const daemonStatus = await getDaemonStatus(port, {
    timeoutMs: opts.daemonTimeoutMs
  });
  const intercomDaemon = formatDaemonService(port, daemonStatus);

  // 2. Optional Pi Broker IPC probe
  const includeBrokerProbe = opts.includeBrokerProbe !== false;
  const piBroker = includeBrokerProbe
    ? await probePiBroker({
        target: opts.brokerTarget,
        timeoutMs: opts.brokerTimeoutMs,
        connectSocket: opts.connectSocket
      })
    : null;

  // 3. Mesh storage writability and symlink safety verification
  let meshWritable = false;
  let meshSecurityError = null;
  let meshStorageError = null;
  try {
    safeMkdirSync(meshDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
    fs.accessSync(meshDir, fs.constants.R_OK | fs.constants.W_OK);
    meshWritable = true;
  } catch (err) {
    if (err instanceof SecurityError || (err && err.name === 'SecurityError')) {
      meshSecurityError = err;
    } else {
      meshStorageError = err;
    }
  }

  const storage = {
    meshDir,
    writable: meshWritable,
    securityOk: !meshSecurityError,
    securityError: meshSecurityError ? meshSecurityError.message : null,
    error: meshStorageError ? meshStorageError.message : null,
    status: meshSecurityError
      ? `REJECTED (SECURITY: ${meshSecurityError.message})`
      : (meshWritable ? 'READ/WRITE OK' : 'UNAVAILABLE / READ-ONLY')
  };

  // 4. Filesystem gauges (CAS locks, DLQ, poison DLQ) and optional registry/mailbox listings
  let activeLocks = 0;
  let dlqCount = 0;
  let dlqPoisonCount = 0;
  let agents = null;
  let mailboxes = null;

  if (!meshSecurityError) {
    if (opts.includeRegistry) {
      agents = await listActiveAgents();
    }
    if (opts.includeMailboxes) {
      mailboxes = opts.mailboxMode
        ? await listActiveMailboxes({ mode: opts.mailboxMode })
        : await listActiveMailboxes();
    }
    const fsGauges = await metrics.gatherFilesystemGauges(meshDir, {
      includeMailboxCounts: false,
      forceRefresh: true
    });
    activeLocks = fsGauges.activeLocks;
    dlqCount = fsGauges.dlqCount;
    dlqPoisonCount = fsGauges.dlqPoisonCount;
  } else {
    if (opts.includeRegistry) agents = [];
    if (opts.includeMailboxes) mailboxes = [];
  }

  // 5. Overall health status and structured issues
  const issues = [];
  if (meshSecurityError) {
    issues.push(`mesh directory security check failed (${meshSecurityError.message})`);
  } else if (!meshWritable) {
    issues.push('mesh directory not writable');
  }
  if (daemonStatus.conflict) {
    issues.push(`HTTP daemon port conflict on :${port} (${daemonStatus.reason || 'non-Intercom server'})`);
  } else if (!daemonStatus.running) {
    issues.push('HTTP daemon offline');
  }
  if (activeLocks > 0) issues.push(`${activeLocks} active CAS lock(s)`);
  if (dlqCount > 0) issues.push(`${dlqCount} DLQ message(s)`);
  if (dlqPoisonCount > 0) issues.push(`${dlqPoisonCount} quarantined poison-pill message(s)`);

  let status;
  if (!meshWritable) {
    status = 'UNHEALTHY';
  } else if (daemonStatus.running && activeLocks === 0 && dlqCount === 0 && dlqPoisonCount === 0) {
    status = 'HEALTHY';
  } else {
    status = 'DEGRADED';
  }

  const result = {
    timestamp,
    status,
    issues,
    port,
    meshDir,
    storage,
    activeLocks,
    dlqCount,
    dlqPoisonCount,
    daemon: daemonStatus,
    services: {
      intercomDaemon
    }
  };

  if (includeBrokerProbe) {
    result.services.piBroker = piBroker;
  }
  if (opts.includeRegistry) {
    result.agents = agents;
  }
  if (opts.includeMailboxes) {
    result.mailboxes = mailboxes;
  }

  return result;
}

module.exports = {
  runDoctorDiagnostics,
  resolveDoctorPort,
  probePiBroker
};
