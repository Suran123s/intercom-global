// src/core/daemon-log.js
// Shared port validation and bounded, symlink-safe daemon log sink helpers
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { getMeshDir } = require('../config');
const {
  DIR_MODE,
  FILE_MODE,
  SecurityError,
  retryNtfsOperation,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  safeMkdirSync,
  safeWriteFileSync,
  safeRename,
  safeRenameSync,
  safeUnlink,
  safeUnlinkSync
} = require('./safe-fs');

const IS_WIN = process.platform === 'win32';
const O_NOFOLLOW = (!IS_WIN && fs.constants && typeof fs.constants.O_NOFOLLOW === 'number')
  ? fs.constants.O_NOFOLLOW
  : 0;

const DEFAULT_DAEMON_LOG_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
const DEFAULT_DAEMON_LOG_TAIL_BYTES = 4096;
const DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS = 60 * 1000;
const DAEMON_LOG_COPY_CHUNK_BYTES = 64 * 1024; // 64 KiB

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

async function closeHandleSafe(handle) {
  if (!handle) return;
  try {
    await handle.close();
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

async function copyTruncateDaemonLog(logPath, backupPath, meshDir, maxBytes) {
  await assertNoSymlinkPath(logPath, meshDir);
  await assertNoSymlinkPath(backupPath, meshDir);

  let srcHandle;
  let dstHandle;
  try {
    const readFlags = (IS_WIN || !O_NOFOLLOW)
      ? fs.constants.O_RDONLY
      : (fs.constants.O_RDONLY | O_NOFOLLOW);
    try {
      srcHandle = await retryNtfsOperation(() => fs.promises.open(logPath, readFlags));
    } catch (err) {
      if (err && err.code === 'ELOOP') {
        throw new SecurityError(`Symlink rejected during daemon log read: "${logPath}"`);
      }
      throw err;
    }

    const srcStat = await srcHandle.stat();
    if (!srcStat.isFile()) {
      throw new SecurityError(`Non-regular file rejected for daemon log: "${logPath}"`);
    }

    const writeFlags = (IS_WIN || !O_NOFOLLOW)
      ? (fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC)
      : (fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW);
    try {
      dstHandle = await retryNtfsOperation(() => fs.promises.open(backupPath, writeFlags, FILE_MODE));
    } catch (err) {
      if (err && err.code === 'ELOOP') {
        throw new SecurityError(`Symlink rejected during daemon log backup write: "${backupPath}"`);
      }
      throw err;
    }

    const dstStat = await dstHandle.stat();
    if (!dstStat.isFile()) {
      throw new SecurityError(`Non-regular file rejected for daemon log backup: "${backupPath}"`);
    }
    if (!IS_WIN && (dstStat.mode & 0o777) !== FILE_MODE) {
      await dstHandle.chmod(FILE_MODE);
    }

    const totalToCopy = srcStat.size > 0 && maxBytes > 0
      ? Math.min(srcStat.size, maxBytes)
      : 0;
    const readStart = srcStat.size - totalToCopy;

    if (totalToCopy > 0) {
      const chunkBuf = Buffer.allocUnsafe(Math.min(DAEMON_LOG_COPY_CHUNK_BYTES, totalToCopy));
      let copied = 0;
      while (copied < totalToCopy) {
        const toRead = Math.min(chunkBuf.length, totalToCopy - copied);
        const { bytesRead } = await srcHandle.read(chunkBuf, 0, toRead, readStart + copied);
        if (!bytesRead || bytesRead <= 0) break;
        let written = 0;
        while (written < bytesRead) {
          const { bytesWritten } = await dstHandle.write(chunkBuf, written, bytesRead - written, null);
          if (!bytesWritten || bytesWritten <= 0) {
            throw new Error(`Short write while rotating daemon log backup: "${backupPath}"`);
          }
          written += bytesWritten;
        }
        copied += bytesRead;
      }
    }
  } finally {
    await closeHandleSafe(dstHandle);
    await closeHandleSafe(srcHandle);
  }

  await assertNoSymlinkPath(logPath, meshDir);
  if (IS_WIN || !O_NOFOLLOW) {
    await retryNtfsOperation(() => fs.promises.truncate(logPath, 0));
    return;
  }

  let truncHandle;
  try {
    truncHandle = await retryNtfsOperation(() =>
      fs.promises.open(logPath, fs.constants.O_WRONLY | O_NOFOLLOW, FILE_MODE)
    );
    const st = await truncHandle.stat();
    if (!st.isFile()) {
      throw new SecurityError(`Non-regular file rejected for daemon log: "${logPath}"`);
    }
    await retryNtfsOperation(() => truncHandle.truncate(0));
    if ((st.mode & 0o777) !== FILE_MODE) {
      await truncHandle.chmod(FILE_MODE);
    }
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during daemon log truncate: "${logPath}"`);
    }
    throw err;
  } finally {
    await closeHandleSafe(truncHandle);
  }
}

/**
 * Asynchronously rotates daemon.<port>.log to daemon.<port>.log.1 if its size >= maxBytes.
 * Uses chunked 64 KiB copy-truncate when called inside a running daemon (inPlace: true)
 * so the event loop stays responsive without allocating a full maxBytes buffer.
 *
 * @param {string} logPath
 * @param {object} [options]
 * @param {string} [options.meshDir]
 * @param {number} [options.maxBytes]
 * @param {boolean} [options.inPlace=false]
 * @returns {Promise<{ rotated: boolean, logPath: string, backupPath: string, size?: number, previousSize?: number }>}
 */
async function rotateDaemonLogIfNeeded(logPath, options = {}) {
  const meshDir = (options && options.meshDir) || getMeshDir();
  const maxBytes = getDaemonLogMaxBytes(options && options.maxBytes);
  const inPlace = Boolean(options && options.inPlace);
  const backupPath = `${logPath}.1`;

  await assertNoSymlinkPath(logPath, meshDir);
  await assertNoSymlinkPath(backupPath, meshDir);

  let st;
  try {
    st = await fs.promises.lstat(logPath);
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
      await retryNtfsOperation(() => safeUnlink(backupPath, { baseDir: meshDir }));
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }

    try {
      await retryNtfsOperation(() => safeRename(logPath, backupPath, { baseDir: meshDir }));
      return { rotated: true, logPath, backupPath, previousSize: st.size };
    } catch (err) {
      const isWinLock = IS_WIN && err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
      if (!isWinLock) throw err;
    }
  }

  await copyTruncateDaemonLog(logPath, backupPath, meshDir, maxBytes);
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

const NODE_VALUE_FLAGS = new Set([
  '-r', '--require',
  '--import',
  '--loader', '--experimental-loader',
  '-C', '--conditions',
  '--env-file', '--env-file-if-exists',
  '--title',
  '--input-type',
  '--redirect-warnings',
  '--diagnostic-dir',
  '--heapsnapshot-signal',
  '--inspect', '--inspect-brk', '--inspect-port',
  '--max-old-space-size', '--max-semi-space-size',
  '--openssl-config', '--icu-data-dir'
]);

const NODE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print']);

/**
 * Splits a command-line string into argv tokens, honoring single/double quotes.
 * @param {string|string[]} cmdline
 * @returns {string[]}
 */
function tokenizeCommandLine(cmdline) {
  if (Array.isArray(cmdline)) {
    return cmdline.map((t) => String(t)).filter((t) => t.length > 0);
  }
  if (typeof cmdline !== 'string' || !cmdline.trim()) {
    return [];
  }
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < cmdline.length; i++) {
    const ch = cmdline[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < cmdline.length && (cmdline[i + 1] === '"' || cmdline[i + 1] === '\\')) {
        current += cmdline[++i];
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Reads the OS command line for a PID synchronously, failing closed (returning null)
 * whenever the process cannot be inspected or does not exist.
 * @param {number} pid
 * @returns {string[]|string|null}
 */
function readProcessCommandLineSync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!raw) return null;
      const tokens = raw.split('\0').filter((t) => t.length > 0);
      return tokens.length > 0 ? tokens : null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'win32') {
    try {
      const psScript = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
      const out = childProcess.execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          encoding: 'utf8',
          timeout: 1000,
          maxBuffer: 64 * 1024,
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true
        }
      );
      const trimmed = (out || '').trim();
      return trimmed || null;
    } catch {
      return null;
    }
  }
  // macOS and other POSIX platforms
  try {
    const out = childProcess.execFileSync('ps', ['-p', String(pid), '-o', 'args='], {
      encoding: 'utf8',
      timeout: 500,
      maxBuffer: 64 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const trimmed = (out || '').trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

/**
 * Verifies whether a process command line corresponds to an Intercom daemon process
 * (optionally matching a specific target TCP port). Fails closed on ambiguous inputs.
 * @param {string|string[]|null} cmdlineOrArgs
 * @param {number|string|null} [expectedPort]
 * @returns {boolean}
 */
function matchesIntercomDaemonCommandLine(cmdlineOrArgs, expectedPort = null) {
  const tokens = tokenizeCommandLine(cmdlineOrArgs);
  if (tokens.length < 2) {
    return false;
  }

  let targetPort = null;
  if (expectedPort !== null && expectedPort !== undefined) {
    try {
      targetPort = normalizePort(expectedPort);
    } catch {
      return false;
    }
  }

  const exeName = path.win32.basename(tokens[0]).toLowerCase().replace(/\.exe$/, '');
  const isNodeExe = exeName === 'node' || exeName === 'nodejs' || exeName === 'iojs';
  const isIntercomExe = exeName === 'intercom' || exeName === 'intercom.cmd' || exeName === 'intercom.ps1';
  if (!isNodeExe && !isIntercomExe) {
    return false;
  }

  let appArgs;
  if (isNodeExe) {
    let idx = 1;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === '--') {
        idx += 1;
        break;
      }
      if (!tok.startsWith('-')) {
        break;
      }
      const eqPos = tok.indexOf('=');
      const flagName = eqPos === -1 ? tok : tok.slice(0, eqPos);
      if (NODE_EVAL_FLAGS.has(flagName)) {
        return false;
      }
      if (eqPos === -1 && NODE_VALUE_FLAGS.has(flagName)) {
        idx += 2;
      } else {
        idx += 1;
      }
    }
    if (idx >= tokens.length) {
      return false;
    }
    const scriptToken = tokens[idx];
    const isIntercomScript =
      /(^|[\\/])(bin[\\/])?intercom(\.js)?$/i.test(scriptToken) ||
      /(^|[\\/])src[\\/]cli\.js$/i.test(scriptToken);
    if (!isIntercomScript) {
      return false;
    }
    appArgs = tokens.slice(idx + 1);
  } else {
    appArgs = tokens.slice(1);
  }

  if (appArgs.length === 0) {
    return false;
  }

  const isDaemonRunInternal = appArgs[0] === '__daemon_run';
  const isDaemonRunForeground = appArgs[0] === 'daemon' && appArgs[1] === 'run';
  const isServerAlias = appArgs[0] === 'server';
  if (!isDaemonRunInternal && !isDaemonRunForeground && !isServerAlias) {
    return false;
  }

  // Extract explicit --port / -p argument if present
  let cmdPort = null;
  for (let i = 0; i < appArgs.length; i++) {
    const arg = appArgs[i];
    if (arg.startsWith('--port=')) {
      try { cmdPort = normalizePort(arg.slice('--port='.length)); } catch { return false; }
    } else if (arg.startsWith('-p=')) {
      try { cmdPort = normalizePort(arg.slice('-p='.length)); } catch { return false; }
    } else if ((arg === '--port' || arg === '-p') && i + 1 < appArgs.length) {
      try { cmdPort = normalizePort(appArgs[++i]); } catch { return false; }
    }
  }

  if (targetPort !== null) {
    if (cmdPort !== null) {
      return cmdPort === targetPort;
    }
    if (isDaemonRunInternal) {
      return false;
    }
  }

  return true;
}

/**
 * Cross-platform OS process identity check confirming that `pid` is a live Intercom
 * daemon process (and matches `port` when specified). Fails closed when identity
 * cannot be confirmed.
 * @param {number} pid
 * @param {number|string|null} [port]
 * @returns {boolean}
 */
function isIntercomDaemonProcess(pid, port = null) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (isProcessZombie(pid)) {
    return false;
  }
  const cmdline = readProcessCommandLineSync(pid);
  if (!cmdline) {
    return false;
  }
  return matchesIntercomDaemonCommandLine(cmdline, port);
}

module.exports = {
  DEFAULT_DAEMON_LOG_MAX_BYTES,
  DEFAULT_DAEMON_LOG_TAIL_BYTES,
  DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS,
  DAEMON_LOG_COPY_CHUNK_BYTES,
  normalizePort,
  getDaemonLogPath,
  getDaemonLogMaxBytes,
  getDaemonLogRotateIntervalMs,
  rotateDaemonLogIfNeeded,
  rotateDaemonLogIfNeededSync,
  openDaemonLogFdSync,
  closeFdSafe,
  readDaemonLogTailSync,
  isProcessZombie,
  readProcessCommandLineSync,
  matchesIntercomDaemonCommandLine,
  isIntercomDaemonProcess
};
