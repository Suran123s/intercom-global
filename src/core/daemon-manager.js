#!/usr/bin/env node
// src/core/daemon-manager.js
// Manages the intercom HTTP daemon as a persistent background process with port-aware PID tracking
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const { getMeshDir } = require('../config');
const { loadAuthToken } = require('./auth');
const { logStructuredError } = require('./metrics');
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
  isProcessZombie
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
  } catch {
    return false;
  }
  try {
    const script = `const h=require('http');const r=h.get('http://127.0.0.1:${normalizedPort}/api/intercom/health',{timeout:400},res=>{process.exit(res.statusCode===200?0:1)});r.on('error',()=>process.exit(1));r.on('timeout',()=>{r.destroy();process.exit(1);});`;
    execFileSync(process.execPath, ['-e', script], { timeout: 800, stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function sendGracefulShutdownSync(port) {
  let normalizedPort;
  try {
    normalizedPort = normalizePort(port);
  } catch {
    return false;
  }
  try {
    const token = loadAuthToken(normalizedPort) || '';
    const script = `const h=require('http');const t=process.env.INTERCOM_SHUTDOWN_TOKEN;const headers=t?{Authorization:'Bearer '+t}:{};const r=h.request({hostname:'127.0.0.1',port:${normalizedPort},path:'/api/intercom/shutdown',method:'POST',headers,timeout:800},res=>{res.resume();process.exit(res.statusCode>=200&&res.statusCode<300?0:1)});r.on('error',()=>process.exit(1));r.on('timeout',()=>{r.destroy();process.exit(1);});r.end();`;
    execFileSync(process.execPath, ['-e', script], {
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
    return { status: 'already_running', pid: existing.pid, port: existing.port || normalizedPort };
  }

  const meshDir = getMeshDir();
  safeMkdirSync(meshDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });

  const { fd: logFd, logPath, startOffset } = openDaemonLogFdSync(normalizedPort, { meshDir });
  let child;
  try {
    child = spawn(process.execPath, [BIN_FILE, '__daemon_run', `--port=${normalizedPort}`], {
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
  while (Date.now() < deadline) {
    const rec = readPidRecord(normalizedPort);
    if (rec && rec.pid === child.pid) {
      bound = true;
      break;
    }
    if (!isRunning(child.pid)) {
      break;
    }
    sleepSync(50);
  }

  if (!bound && isRunning(child.pid)) {
    // Check health endpoint once in case PID file write was delayed
    if (probeHealthSync(normalizedPort)) {
      bound = true;
    }
  }

  if (!bound && !isRunning(child.pid)) {
    const tail = readDaemonLogTailSync(logPath, { meshDir, fromOffset: startOffset });
    const baseError = `Daemon process exited before binding port ${normalizedPort}`;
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
  if (!rec) return { status: 'not_running' };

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
    return { status: 'not_running' };
  }

  try {
    // Attempt graceful HTTP shutdown before SIGTERM so SSE streams flush/close cleanly on Windows
    if (targetPort) {
      const sent = sendGracefulShutdownSync(targetPort);
      if (sent) {
        const deadline = Date.now() + 800;
        while (Date.now() < deadline && isRunning(rec.pid)) {
          sleepSync(50);
        }
      }
    }

    if (rec.pid !== process.pid && isRunning(rec.pid)) {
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

    cleanupPidFiles();
    return { status: 'stopped', pid: rec.pid };
  } catch (e) {
    return { status: 'error', error: e.message };
  }
}

function daemonStatus(port = null) {
  const rec = readPidRecord(port);
  if (!rec || !isRunning(rec.pid)) {
    return { status: 'offline', pid: null };
  }
  return { status: 'online', pid: rec.pid };
}

module.exports = { startDaemon, stopDaemon, daemonStatus, readPid, normalizePort };
