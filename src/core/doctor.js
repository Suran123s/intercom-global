// src/core/doctor.js - Shared Mesh Health & Connectivity Diagnostics for CLI and HTTP
const fs = require('fs');
const net = require('net');
const { getPort, getMeshDir, getBrokerConnectTarget } = require('../config');
const { getDaemonStatus } = require('./daemon');
const { safeMkdir, DIR_MODE, SecurityError } = require('./safe-fs');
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

function normalizeDoctorScanError(subdir, err) {
  const isSecurityError = Boolean(err instanceof SecurityError || (err && err.name === 'SecurityError'));
  const code = err && err.code !== undefined && err.code !== null
    ? String(err.code)
    : (isSecurityError ? 'SECURITY_ERROR' : 'UNKNOWN');
  const errorName = err && err.name ? String(err.name) : 'Error';
  const message = err && err.message ? String(err.message) : String(err || 'Unknown error');
  return {
    subdir,
    code,
    errorName,
    message,
    isSecurityError
  };
}

async function runDoctorDiagnostics(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const port = resolveDoctorPort(opts.port);
  const meshDir = typeof opts.meshDir === 'string' && opts.meshDir.trim()
    ? opts.meshDir
    : getMeshDir();
  const timestamp = new Date().toISOString();
  const includeBrokerProbe = opts.includeBrokerProbe !== false;
  const forceRefresh = opts.forceRefresh === true;

  // Run daemon status, optional Pi broker probe, and async storage/gauge checks concurrently
  const daemonPromise = getDaemonStatus(port, {
    timeoutMs: opts.daemonTimeoutMs
  });

  const brokerPromise = includeBrokerProbe
    ? probePiBroker({
        target: opts.brokerTarget,
        timeoutMs: opts.brokerTimeoutMs,
        connectSocket: opts.connectSocket
      })
    : Promise.resolve(null);

  const storagePromise = (async () => {
    let meshWritable = false;
    let meshSecurityError = null;
    let meshStorageError = null;
    try {
      await safeMkdir(meshDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
      await fs.promises.access(meshDir, fs.constants.R_OK | fs.constants.W_OK);
      meshWritable = true;
    } catch (err) {
      if (err instanceof SecurityError || (err && err.name === 'SecurityError')) {
        meshSecurityError = err;
      } else {
        meshStorageError = err;
      }
    }

    let activeLocks = 0;
    let dlqCount = 0;
    let dlqPoisonCount = 0;
    let agents = null;
    let mailboxes = null;
    const scanErrors = [];

    if (!meshSecurityError) {
      const registryPromise = opts.includeRegistry
        ? listActiveAgents({ meshDir }).catch((err) => {
            scanErrors.push(normalizeDoctorScanError('registry', err));
            return [];
          })
        : Promise.resolve(null);

      const mailboxPromise = opts.includeMailboxes
        ? listActiveMailboxes(opts.mailboxMode ? { mode: opts.mailboxMode, meshDir } : { meshDir }).catch((err) => {
            scanErrors.push(normalizeDoctorScanError('inbox', err));
            return [];
          })
        : Promise.resolve(null);

      const gaugesPromise = metrics.gatherFilesystemGauges(meshDir, {
        includeMailboxCounts: false,
        forceRefresh
      }).catch((err) => {
        scanErrors.push(normalizeDoctorScanError('gauges', err));
        return {
          activeLocks: 0,
          dlqCount: 0,
          dlqPoisonCount: 0,
          scanErrors: []
        };
      });

      const [regResult, mboxResult, fsGauges] = await Promise.all([
        registryPromise,
        mailboxPromise,
        gaugesPromise
      ]);

      agents = regResult;
      mailboxes = mboxResult;
      activeLocks = fsGauges.activeLocks;
      dlqCount = fsGauges.dlqCount;
      dlqPoisonCount = fsGauges.dlqPoisonCount;

      if (Array.isArray(fsGauges.scanErrors) && fsGauges.scanErrors.length > 0) {
        scanErrors.push(...fsGauges.scanErrors);
      }
    } else {
      if (opts.includeRegistry) agents = [];
      if (opts.includeMailboxes) mailboxes = [];
    }

    return {
      meshWritable,
      meshSecurityError,
      meshStorageError,
      activeLocks,
      dlqCount,
      dlqPoisonCount,
      agents,
      mailboxes,
      scanErrors
    };
  })();

  const [daemonStatus, piBroker, storageState] = await Promise.all([
    daemonPromise,
    brokerPromise,
    storagePromise
  ]);

  const intercomDaemon = formatDaemonService(port, daemonStatus);
  const {
    meshWritable,
    meshSecurityError,
    meshStorageError,
    activeLocks,
    dlqCount,
    dlqPoisonCount,
    agents,
    mailboxes,
    scanErrors
  } = storageState;

  // Deduplicate scanErrors by subdir + isSecurityError so overlapping checks (e.g. inbox) stay clean
  const dedupedScanErrors = [];
  const seenScanKeys = new Set();
  for (const err of scanErrors) {
    if (!err) continue;
    const key = `${err.subdir || 'unknown'}:${err.isSecurityError ? 'sec' : (err.code || 'io')}`;
    if (seenScanKeys.has(key)) continue;
    seenScanKeys.add(key);
    dedupedScanErrors.push(err);
  }

  const subdirSecurityErrors = dedupedScanErrors.filter((e) => e.isSecurityError);
  const subdirIoErrors = dedupedScanErrors.filter((e) => !e.isSecurityError);
  const hasSecurityError = Boolean(meshSecurityError) || subdirSecurityErrors.length > 0;
  const primarySecurityErrorMessage = meshSecurityError
    ? meshSecurityError.message
    : (subdirSecurityErrors[0] ? subdirSecurityErrors[0].message : null);
  const primaryStorageErrorMessage = meshStorageError
    ? meshStorageError.message
    : (subdirIoErrors[0] ? subdirIoErrors[0].message : null);

  const storage = {
    meshDir,
    writable: meshWritable,
    securityOk: !hasSecurityError,
    securityError: primarySecurityErrorMessage,
    error: primaryStorageErrorMessage,
    status: hasSecurityError
      ? `REJECTED (SECURITY: ${primarySecurityErrorMessage})`
      : (meshWritable ? 'READ/WRITE OK' : 'UNAVAILABLE / READ-ONLY')
  };

  // 5. Overall health status and structured issues
  const issues = [];
  if (meshSecurityError) {
    issues.push(`mesh directory security check failed (${meshSecurityError.message})`);
  } else if (!meshWritable) {
    issues.push('mesh directory not writable');
  }
  for (const secErr of subdirSecurityErrors) {
    issues.push(`mesh subdirectory "${secErr.subdir}" security check failed (${secErr.message})`);
  }
  for (const ioErr of subdirIoErrors) {
    issues.push(`mesh subdirectory "${ioErr.subdir}" scan failed (${ioErr.code}: ${ioErr.message})`);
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
  if (!meshWritable || hasSecurityError) {
    status = 'UNHEALTHY';
  } else if (
    daemonStatus.running &&
    activeLocks === 0 &&
    dlqCount === 0 &&
    dlqPoisonCount === 0 &&
    subdirIoErrors.length === 0
  ) {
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
