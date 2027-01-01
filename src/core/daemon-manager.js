#!/usr/bin/env node
// src/core/daemon-manager.js
// Manages the intercom HTTP daemon as a persistent background process with port-aware PID tracking
const childProcess = require('child_process');
const path = require('path');
const { getMeshDir } = require('../config');
const { loadAuthToken } = require('./auth');
const { logStructuredError } = require('./metrics');
const { MAX_HEALTH_RESPONSE_BYTES, isValidIntercomHealthPayload } = require('./daemon');
const {
  safeMkdirSync,
  safeReadFileSync,
  safeUnlinkSync,
  DIR_MODE,
  SecurityError
} = require('./safe-fs');
const {
  normalizePort,
  openDaemonLogFdSync,
  closeFdSafe,
  readDaemonLogTailSync,
  isProcessZombie,
  isIntercomDaemonProcess
} = require('./daemon-log');

const BIN_FILE = path.join(__dirname, '../../bin/intercom.js');
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {}
}

function getDefaultPidFile(meshDir = getMeshDir()) {
  return path.join(meshDir, 'daemon.pid');
}

function getPortPidFile(port, meshDir = getMeshDir()) {
  const normalizedPort = normalizePort(port);
  return path.join(meshDir, `daemon.${normalizedPort}.pid`);
}

function unlinkIgnoreEnoent(filePath, meshDir = getMeshDir()) {
  try {
    safeUnlinkSync(filePath, { baseDir: meshDir });
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

function isRunning(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (isProcessZombie(pid)) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function parsePidContent(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const pid = parseInt(trimmed, 10);
    return Number.isInteger(pid) && pid > 0 ? { pid, port: null } : null;
  }
  try {
    const parsed = JSON.parse(trimmed);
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

function readPidRecord(port = null) {
  const normalizedPort = (port !== null && port !== undefined) ? normalizePort(port) : null;
  const meshDir = getMeshDir();

  if (normalizedPort !== null) {
    const portFile = getPortPidFile(normalizedPort, meshDir);
    try {
      const raw = safeReadFileSync(portFile, 'utf8', { baseDir: meshDir });
      const rec = parsePidContent(raw);
      if (rec) return { ...rec, port: rec.port || normalizedPort, filePath: portFile };
    } catch (err) {
      if (err instanceof SecurityError) {
        logStructuredError({
          event: 'daemon_pid_security_error',
          subsystem: 'daemon_manager',
          err,
          message: `SecurityError reading PID file ${portFile}: ${err.message}`
        });
        return null;
      }
      if (!err || err.code !== 'ENOENT') return null;
    }
  }

  const defaultFile = getDefaultPidFile(meshDir);
  try {
    const raw = safeReadFileSync(defaultFile, 'utf8', { baseDir: meshDir });
    const rec = parsePidContent(raw);
    if (!rec) return null;
    if (normalizedPort !== null && rec.port !== null && rec.port !== normalizedPort) {
      return null;
    }
    return { ...rec, filePath: defaultFile };
  } catch (err) {
    if (err instanceof SecurityError) {
      logStructuredError({
        event: 'daemon_pid_security_error',
        subsystem: 'daemon_manager',
        err,
        message: `SecurityError reading PID file ${defaultFile}: ${err.message}`
      });
    }
    return null;
  }
}

function readPid(port = null) {
  const rec = readPidRecord(port);
  return rec ? rec.pid : null;
}

function probeHealthSync(port) {
  let normalizedPort;
  try {
    normalizedPort = normalizePort(port);
  } catch (err) {
    return { status: 'offline', pid: null, reason: err.message };
  }

  let rawOutput = '';
  try {
    const script = [
      "const h=require('http');",
      `const maxBytes=${MAX_HEALTH_RESPONSE_BYTES};`,
      'let settled=false;',
      'const finish=(obj)=>{if(settled)return;settled=true;process.stdout.write(JSON.stringify(obj));process.exit(0);};',
      `const r=h.get('http://127.0.0.1:${normalizedPort}/api/intercom/health',{timeout:400},res=>{`,
      '  const statusCode=res.statusCode||0;',
      '  const chunks=[];let totalBytes=0;',
      "  res.on('data',chunk=>{",
      '    if(settled)return;',
      '    const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);',
      '    totalBytes+=buf.length;',
      '    if(totalBytes>maxBytes){res.destroy();r.destroy();finish({kind:"oversized",statusCode});return;}',
      '    chunks.push(buf);',
      '  });',
      "  res.on('end',()=>{finish({kind:'response',statusCode,body:Buffer.concat(chunks).toString('utf8')});});",
      "  res.on('error',err=>{finish({kind:'error',reason:(err&&(err.code||err.message))||'response stream error'});});",
      "  res.on('close',()=>{if(!settled&&!res.complete)finish({kind:'error',reason:'connection closed before health response completed'});});",
      '});',
      "r.on('error',err=>{finish({kind:'error',reason:(err&&(err.code||err.message))||'connection failed'});});",
      "r.on('timeout',()=>{r.destroy();finish({kind:'error',reason:'request timed out'});});"
    ].join('');
    rawOutput = childProcess.execFileSync(process.execPath, ['-e', script], {
      timeout: 800,
      encoding: 'utf8',
      maxBuffer: 256 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    });
  } catch (err) {
    return {
      status: 'offline',
      pid: null,
      reason: (err && (err.code || err.message)) || 'health probe failed'
    };
  }

  let probe;
  try {
    probe = JSON.parse(rawOutput);
  } catch {
    return { status: 'offline', pid: null, reason: 'invalid health probe output' };
  }

  if (probe.kind === 'oversized') {
    return { status: 'port_conflict', pid: null, reason: 'oversized non-Intercom HTTP response' };
  }

  if (probe.kind !== 'response') {
    return { status: 'offline', pid: null, reason: probe.reason || 'connection failed' };
  }

  if (probe.statusCode !== 200) {
    return {
      status: 'port_conflict',
      pid: null,
      reason: `HTTP ${probe.statusCode} from non-Intercom server`
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(probe.body);
  } catch {
    return {
      status: 'port_conflict',
      pid: null,
      reason: 'non-JSON response from non-Intercom server'
    };
  }

  if (!isValidIntercomHealthPayload(parsed)) {
    return {
      status: 'port_conflict',
      pid: null,
      reason: 'unexpected JSON payload on /api/intercom/health'
    };
  }

  return { status: 'online', pid: parsed.pid, reason: null };
}

function sendGracefulShutdownSync(port) {
  let normalizedPort;
  try {
    normalizedPort = normalizePort(port);
  } catch {
    return false;
  }
  try {
    const token = loadAuthToken(normalizedPort, getMeshDir(), { allowDefaultFallback: false }) || '';
    const script = `const h=require('http');const t=process.env.INTERCOM_SHUTDOWN_TOKEN;const headers=t?{Authorization:'Bearer '+t}:{};const r=h.request({hostname:'127.0.0.1',port:${normalizedPort},path:'/api/intercom/shutdown',method:'POST',headers,timeout:800},res=>{res.resume();process.exit(res.statusCode>=200&&res.statusCode<300?0:1)});r.on('error',()=>process.exit(1));r.on('timeout',()=>{r.destroy();process.exit(1);});r.end();`;
    childProcess.execFileSync(process.execPath, ['-e', script], {
      timeout: 1200,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, INTERCOM_SHUTDOWN_TOKEN: token }
    });
    return true;
  } catch {
    return false;
  }
}

function startDaemon(port = 4150) {
  let normalizedPort;
  try {
    normalizedPort = normalizePort(port);
  } catch (err) {
    return { status: 'error', error: err.message, port };
  }

  const existing = readPidRecord(normalizedPort);
  if (existing && isRunning(existing.pid)) {
    const existingHealth = probeHealthSync(normalizedPort);
    if (existingHealth.status === 'online' && existingHealth.pid === existing.pid) {
      return { status: 'already_running', pid: existing.pid, port: existing.port || normalizedPort };
    }
    if (existingHealth.status === 'port_conflict') {
      return {
        status: 'error',
        error: `Port conflict on 127.0.0.1:${normalizedPort}: another non-Intercom server is occupying this port (${existingHealth.reason})`,
        reason: 'port_conflict',
        port: normalizedPort
      };
    }
  }

  const meshDir = getMeshDir();
  safeMkdirSync(meshDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });

  const { fd: logFd, logPath, startOffset } = openDaemonLogFdSync(normalizedPort, { meshDir });
  let child;
  try {
    child = childProcess.spawn(process.execPath, [BIN_FILE, '__daemon_run', `--port=${normalizedPort}`], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true
    });
  } finally {
    closeFdSafe(logFd);
  }
  child.unref();

  // Child writes its port-aware PID file after server.listen() succeeds; poll until bound & healthy
  const deadline = Date.now() + 3000;
  let bound = false;
  let lastHealth = null;
  while (Date.now() < deadline) {
    const rec = readPidRecord(normalizedPort);
    if (rec && rec.pid === child.pid) {
      lastHealth = probeHealthSync(normalizedPort);
      if (lastHealth.status === 'online' && lastHealth.pid === child.pid) {
        bound = true;
        break;
      }
      if (lastHealth.status === 'port_conflict') {
        break;
      }
    }
    if (!isRunning(child.pid)) {
      break;
    }
    sleepSync(50);
  }

  if (!bound) {
    if (!lastHealth || lastHealth.status !== 'port_conflict') {
      lastHealth = probeHealthSync(normalizedPort);
    }
    if (lastHealth.status === 'online' && lastHealth.pid === child.pid && isRunning(child.pid)) {
      bound = true;
    }
  }

  if (!bound) {
    const childRunningAtFailure = isRunning(child.pid);
    if (childRunningAtFailure) {
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch {}
      const termDeadline = Date.now() + 500;
      while (Date.now() < termDeadline && isRunning(child.pid)) {
        sleepSync(25);
      }
      if (isRunning(child.pid)) {
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {}
      }
    }
    if (lastHealth && lastHealth.status === 'port_conflict') {
      return {
        status: 'error',
        error: `Port conflict on 127.0.0.1:${normalizedPort}: another non-Intercom server is occupying this port (${lastHealth.reason})`,
        reason: 'port_conflict',
        logPath,
        port: normalizedPort
      };
    }

    const tail = readDaemonLogTailSync(logPath, { meshDir, fromOffset: startOffset });
    const baseError = !childRunningAtFailure
      ? `Daemon process exited before binding port ${normalizedPort}`
      : `Timed out waiting for daemon to bind and pass health check on port ${normalizedPort}`;
    const error = tail
      ? `${baseError}: ${tail} (see ${logPath})`
      : `${baseError} (see ${logPath})`;
    return { status: 'error', error, logPath, port: normalizedPort };
  }

  return { status: 'started', pid: child.pid, port: normalizedPort, logPath };
}

function stopDaemon(port = null) {
  const normalizedPort = (port !== null && port !== undefined) ? normalizePort(port) : null;
  const meshDir = getMeshDir();
  const rec = readPidRecord(normalizedPort);
  if (!rec) {
    if (normalizedPort !== null) {
      const probe = probeHealthSync(normalizedPort);
      if (probe.status === 'port_conflict') {
        return {
          status: 'port_conflict',
          port: normalizedPort,
          reason: probe.reason,
          error: `Port conflict on 127.0.0.1:${normalizedPort}: another non-Intercom server is occupying this port (${probe.reason})`
        };
      }
    }
    return { status: 'not_running' };
  }

  const targetPort = normalizedPort !== null ? normalizedPort : rec.port;
  const defaultFile = getDefaultPidFile(meshDir);
  const portFile = targetPort ? getPortPidFile(targetPort, meshDir) : null;

  const cleanupPidFiles = () => {
    try {
      unlinkIgnoreEnoent(rec.filePath, meshDir);
    } catch (err) {
      if (err instanceof SecurityError) {
        logStructuredError({
          event: 'daemon_pid_security_error',
          subsystem: 'daemon_manager',
          err,
          message: `SecurityError removing PID file ${rec.filePath}: ${err.message}`
        });
      }
    }
    if (portFile) {
      try {
        unlinkIgnoreEnoent(portFile, meshDir);
      } catch (err) {
        if (err instanceof SecurityError) {
          logStructuredError({
            event: 'daemon_pid_security_error',
            subsystem: 'daemon_manager',
            err,
            message: `SecurityError removing PID file ${portFile}: ${err.message}`
          });
        }
      }
    }
    try {
      const defRec = parsePidContent(safeReadFileSync(defaultFile, 'utf8', { baseDir: meshDir }));
      if (defRec && defRec.pid === rec.pid) {
        unlinkIgnoreEnoent(defaultFile, meshDir);
      }
    } catch (err) {
      if (err instanceof SecurityError) {
        logStructuredError({
          event: 'daemon_pid_security_error',
          subsystem: 'daemon_manager',
          err,
          message: `SecurityError cleaning default PID file ${defaultFile}: ${err.message}`
        });
      }
    }
  };

  if (!isRunning(rec.pid)) {
    cleanupPidFiles();
    if (targetPort) {
      const probe = probeHealthSync(targetPort);
      if (probe.status === 'port_conflict') {
        return {
          status: 'port_conflict',
          port: targetPort,
          reason: probe.reason,
          error: `Port conflict on 127.0.0.1:${targetPort}: another non-Intercom server is occupying this port (${probe.reason})`
        };
      }
    }
    return { status: 'not_running' };
  }

  try {
    // 1. Verify daemon health before sending bearer credentials or signaling the tracked PID
    const health = targetPort ? probeHealthSync(targetPort) : null;
    if (health && health.status === 'port_conflict') {
      return {
        status: 'port_conflict',
        port: targetPort,
        pid: rec.pid,
        reason: health.reason,
        error: `Port conflict on 127.0.0.1:${targetPort}: another non-Intercom server is occupying this port (${health.reason})`
      };
    }

    if (health && health.status === 'online' && health.pid !== rec.pid) {
      return {
        status: 'unverified_pid',
        port: targetPort,
        pid: rec.pid,
        reason: 'pid_mismatch',
        error: `Refusing to stop port ${targetPort}: health probe reported PID ${health.pid}, which does not match tracked PID ${rec.pid}`
      };
    }

    const verifiedByHealth = Boolean(health && health.status === 'online' && health.pid === rec.pid);

    // 2. Only attempt graceful HTTP shutdown with bearer credentials when health probe verified this Intercom daemon
    if (verifiedByHealth && targetPort) {
      const sent = sendGracefulShutdownSync(targetPort);
      if (sent) {
        const deadline = Date.now() + 800;
        while (Date.now() < deadline && isRunning(rec.pid)) {
          sleepSync(50);
        }
      }
    }

    // 3. Before sending SIGTERM to any live external PID, require verified ownership (health probe or OS process identity)
    if (rec.pid !== process.pid && isRunning(rec.pid)) {
      const verifiedOwnership = verifiedByHealth || isIntercomDaemonProcess(rec.pid, targetPort);
      if (!verifiedOwnership) {
        return {
          status: 'unverified_pid',
          port: targetPort,
          pid: rec.pid,
          reason: 'process_identity_mismatch',
          error: `Refusing to signal PID ${rec.pid}: process is not a verified Intercom daemon`
        };
      }

      try {
        process.kill(rec.pid, 'SIGTERM');
      } catch (killErr) {
        if (killErr.code !== 'ESRCH') throw killErr;
      }
      const killDeadline = Date.now() + 500;
      while (Date.now() < killDeadline && isRunning(rec.pid)) {
        sleepSync(25);
      }
    }

    if (isRunning(rec.pid)) {
      return {
        status: 'error',
        error: `Daemon process ${rec.pid} did not exit after shutdown and SIGTERM`,
        pid: rec.pid
      };
    }

    cleanupPidFiles();
    return { status: 'stopped', pid: rec.pid };
  } catch (e) {
    return { status: 'error', error: e.message, pid: rec.pid };
  }
}

function daemonStatus(port = null) {
  const normalizedPort = (port !== null && port !== undefined) ? normalizePort(port) : null;
  const rec = readPidRecord(normalizedPort);
  if (!rec || !isRunning(rec.pid)) {
    return { status: 'offline', pid: null };
  }

  const targetPort = normalizedPort !== null ? normalizedPort : rec.port;
  if (targetPort === null || targetPort === undefined) {
    return { status: 'offline', pid: null, reason: 'PID record missing daemon port' };
  }

  const health = probeHealthSync(targetPort);
  if (health.status !== 'online') {
    return {
      status: health.status === 'port_conflict' ? 'port_conflict' : 'offline',
      pid: null,
      reason: health.reason || 'health probe failed'
    };
  }

  if (health.pid !== rec.pid) {
    return {
      status: 'offline',
      pid: null,
      reason: `health probe pid ${health.pid} does not match tracked pid ${rec.pid}`
    };
  }

  return { status: 'online', pid: rec.pid };
}

module.exports = { startDaemon, stopDaemon, daemonStatus, readPid, normalizePort, probeHealthSync };
