// src/core/daemon-log.js
// Shared port validation and bounded, symlink-safe daemon log sink helpers
const fs = require('fs');
const path = require('path');
const { getMeshDir } = require('../config');
const {
  DIR_MODE,
  FILE_MODE,
  SecurityError,
  assertNoSymlinkPathSync,
  safeMkdirSync,
  safeWriteFileSync,
  safeRenameSync,
  safeUnlinkSync
} = require('./safe-fs');

const IS_WIN = process.platform === 'win32';
const O_NOFOLLOW = (!IS_WIN && fs.constants && typeof fs.constants.O_NOFOLLOW === 'number')
  ? fs.constants.O_NOFOLLOW
  : 0;

const DEFAULT_DAEMON_LOG_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
const DEFAULT_DAEMON_LOG_TAIL_BYTES = 4096;
const DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS = 60 * 1000;

/**
 * Strictly validates a TCP port input (integer number or digit-only string in 1..65535).
 * @param {number|string} port
 * @returns {number}
 */
function normalizePort(port) {
  let num;
  if (typeof port === 'number') {
    if (!Number.isInteger(port)) {
      throw new Error(`Invalid TCP port: ${String(port)}`);
    }
    num = port;
  } else if (typeof port === 'string') {
    if (!/^\d+$/.test(port)) {
      throw new Error(`Invalid TCP port: ${port}`);
    }
    num = Number.parseInt(port, 10);
  } else {
    throw new Error(`Invalid TCP port: ${String(port)}`);
  }

  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid TCP port: ${String(port)}`);
  }
  return num;
}

/**
 * Resolves the port-aware daemon log path inside meshDir.
 * @param {number|string} port
 * @param {string} [meshDir=getMeshDir()]
 * @returns {string}
 */
function getDaemonLogPath(port, meshDir = getMeshDir()) {
  const normalizedPort = normalizePort(port);
  return path.join(meshDir, `daemon.${normalizedPort}.log`);
}

/**
 * Resolves configured max bytes for daemon.<port>.log (INTERCOM_DAEMON_LOG_MAX_BYTES, default 5 MiB).
 * @param {number|string} [overrideMaxBytes]
 * @returns {number}
 */
function getDaemonLogMaxBytes(overrideMaxBytes) {
  const raw = overrideMaxBytes !== undefined && overrideMaxBytes !== null
    ? overrideMaxBytes
    : process.env.INTERCOM_DAEMON_LOG_MAX_BYTES;
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_DAEMON_LOG_MAX_BYTES;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1) {
    return DEFAULT_DAEMON_LOG_MAX_BYTES;
  }
  return num;
}

/**
 * Resolves periodic rotation check interval inside __daemon_run.
 * @param {number|string} [overrideIntervalMs]
 * @returns {number}
 */
function getDaemonLogRotateIntervalMs(overrideIntervalMs) {
  const raw = overrideIntervalMs !== undefined && overrideIntervalMs !== null
    ? overrideIntervalMs
    : process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS;
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 50) {
    return DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS;
  }
  return Math.floor(num);
}

function closeFdSafe(fd) {
  if (fd === undefined || fd === null) return;
  try {
    fs.closeSync(fd);
  } catch {}
}

function readTrailingBytesSync(filePath, meshDir, maxBytes) {
  assertNoSymlinkPathSync(filePath, meshDir);
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | O_NOFOLLOW;
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new SecurityError(`Non-regular file rejected for daemon log: "${filePath}"`);
    }
    if (st.size <= 0 || maxBytes <= 0) return Buffer.alloc(0);
    const readStart = Math.max(0, st.size - maxBytes);
    const length = st.size - readStart;
    const buf = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const n = fs.readSync(fd, buf, offset, length - offset, readStart + offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === length ? buf : buf.subarray(0, offset);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during daemon log read: "${filePath}"`);
    }
    throw err;
  } finally {
    closeFdSafe(fd);
  }
}

function copyTruncateDaemonLogSync(logPath, backupPath, meshDir, maxBytes) {
  const backupBuf = readTrailingBytesSync(logPath, meshDir, maxBytes);
  safeWriteFileSync(backupPath, backupBuf, { mode: FILE_MODE, baseDir: meshDir });

  assertNoSymlinkPathSync(logPath, meshDir);
  if (IS_WIN || !O_NOFOLLOW) {
    fs.truncateSync(logPath, 0);
    return;
  }

  let fd;
  try {
    fd = fs.openSync(logPath, fs.constants.O_WRONLY | O_NOFOLLOW, FILE_MODE);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new SecurityError(`Non-regular file rejected for daemon log: "${logPath}"`);
    }
    fs.ftruncateSync(fd, 0);
    fs.fchmodSync(fd, FILE_MODE);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during daemon log truncate: "${logPath}"`);
    }
    throw err;
  } finally {
    closeFdSafe(fd);
  }
}

/**
 * Rotates daemon.<port>.log to daemon.<port>.log.1 if its size >= maxBytes.
 * Uses rename when called pre-spawn (inPlace: false) and copy-truncate when called
 * inside a running daemon whose stdout/stderr fds already point to logPath (inPlace: true).
 *
 * @param {string} logPath
 * @param {object} [options]
 * @param {string} [options.meshDir]
 * @param {number} [options.maxBytes]
 * @param {boolean} [options.inPlace=false]
 */
function rotateDaemonLogIfNeededSync(logPath, options = {}) {
  const meshDir = (options && options.meshDir) || getMeshDir();
  const maxBytes = getDaemonLogMaxBytes(options && options.maxBytes);
  const inPlace = Boolean(options && options.inPlace);
  const backupPath = `${logPath}.1`;

  assertNoSymlinkPathSync(logPath, meshDir);
  assertNoSymlinkPathSync(backupPath, meshDir);

  let st;
  try {
    st = fs.lstatSync(logPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { rotated: false, logPath, backupPath };
    }
    throw err;
  }

  if (st.isSymbolicLink()) {
    throw new SecurityError(`Symlink rejected for daemon log: "${logPath}"`);
  }
  if (!st.isFile()) {
    throw new SecurityError(`Non-regular file rejected for daemon log: "${logPath}"`);
  }
  if (st.size < maxBytes) {
    return { rotated: false, logPath, backupPath, size: st.size };
  }

  if (!inPlace) {
    try {
      safeUnlinkSync(backupPath, { baseDir: meshDir });
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }

    try {
      safeRenameSync(logPath, backupPath, { baseDir: meshDir });
      return { rotated: true, logPath, backupPath, previousSize: st.size };
    } catch (err) {
      const isWinLock = IS_WIN && err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
      if (!isWinLock) throw err;
    }
  }

  copyTruncateDaemonLogSync(logPath, backupPath, meshDir, maxBytes);
  return { rotated: true, logPath, backupPath, previousSize: st.size };
}

/**
 * Safely prepares meshDir, rotates daemon.<port>.log if oversized, and opens an append fd
 * with 0o600 permissions and O_NOFOLLOW on POSIX.
 *
 * @param {number|string} port
 * @param {object} [options]
 * @returns {{ fd: number, logPath: string, startOffset: number, port: number }}
 */
function openDaemonLogFdSync(port, options = {}) {
  const normalizedPort = normalizePort(port);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const maxBytes = getDaemonLogMaxBytes(options && options.maxBytes);

  safeMkdirSync(meshDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });

  const logPath = getDaemonLogPath(normalizedPort, meshDir);
  assertNoSymlinkPathSync(logPath, meshDir);
  rotateDaemonLogIfNeededSync(logPath, { meshDir, maxBytes, inPlace: false });
  assertNoSymlinkPathSync(logPath, meshDir);

  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | O_NOFOLLOW;
  let fd;
  try {
    fd = fs.openSync(logPath, flags, FILE_MODE);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new SecurityError(`Non-regular file rejected for daemon log: "${logPath}"`);
    }
    if (!IS_WIN && (st.mode & 0o777) !== FILE_MODE) {
      fs.fchmodSync(fd, FILE_MODE);
    }
    return {
      fd,
      logPath,
      startOffset: st.size,
      port: normalizedPort
    };
  } catch (err) {
    closeFdSafe(fd);
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected for daemon log: "${logPath}"`);
    }
    throw err;
  }
}

/**
 * Reads a bounded tail of daemon.<port>.log written since fromOffset (default up to 4 KiB).
 *
 * @param {string} logPath
 * @param {object} [options]
 * @returns {string}
 */
function readDaemonLogTailSync(logPath, options = {}) {
  const meshDir = (options && options.meshDir) || getMeshDir();
  const fromOffset = Math.max(0, Number(options && options.fromOffset) || 0);
  const maxBytes = Math.max(1, Number(options && options.maxBytes) || DEFAULT_DAEMON_LOG_TAIL_BYTES);

  try {
    assertNoSymlinkPathSync(logPath, meshDir);
  } catch {
    return '';
  }

  let fd;
  try {
    const flags = fs.constants.O_RDONLY | O_NOFOLLOW;
    fd = fs.openSync(logPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size === 0) return '';

    const effectiveStart = st.size >= fromOffset ? fromOffset : 0;
    const readStart = Math.max(effectiveStart, st.size - maxBytes);
    const length = st.size - readStart;
    if (length <= 0) return '';

    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, readStart);
    return buf.subarray(0, bytesRead).toString('utf8').trim();
  } catch {
    return '';
  } finally {
    closeFdSafe(fd);
  }
}

/**
 * On Linux, checks if a PID is in zombie ('Z') state so synchronous startup polling
 * detects exited children immediately even before the event loop reaps SIGCHLD.
 * @param {number} pid
 * @returns {boolean}
 */
function isProcessZombie(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen === -1) return false;
    const rest = stat.slice(closeParen + 1).trim();
    return rest.startsWith('Z');
  } catch {
    return false;
  }
}

module.exports = {
  DEFAULT_DAEMON_LOG_MAX_BYTES,
  DEFAULT_DAEMON_LOG_TAIL_BYTES,
  DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS,
  normalizePort,
  getDaemonLogPath,
  getDaemonLogMaxBytes,
  getDaemonLogRotateIntervalMs,
  rotateDaemonLogIfNeededSync,
  openDaemonLogFdSync,
  closeFdSafe,
  readDaemonLogTailSync,
  isProcessZombie
};
