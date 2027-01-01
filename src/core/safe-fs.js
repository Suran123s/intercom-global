// src/core/safe-fs.js - Centralized Safe Filesystem Wrapper (Owner-Only Modes & Symlink Defense)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getMeshDir } = require('../config');

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const IS_WIN = process.platform === 'win32';
const O_NOFOLLOW = (!IS_WIN && fs.constants && typeof fs.constants.O_NOFOLLOW === 'number')
  ? fs.constants.O_NOFOLLOW
  : 0;

// Tracks in-flight atomic write temporary file paths so concurrent compaction never unlinks them
const activeTempFiles = new Set();

function isActiveTempFile(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  return activeTempFiles.has(path.resolve(filePath));
}

const CONTROL_CHARS_REGEX = /[\x00-\x1f\x7f]/;
const DOS_DEVICE_REGEX = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]|CONIN\$|CONOUT\$|CLOCK\$)(\..*)?$/i;

class SecurityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SecurityError';
  }
}

let _sharedSleepInt32 = null;
/**
 * Non-spinning synchronous sleep using Atomics.wait (never burns CPU in a tight Date.now() loop).
 * @param {number} ms
 */
function sleepSyncSafe(ms) {
  const delayMs = Math.max(0, Math.min(Math.round(Number(ms) || 0), 30000));
  if (delayMs <= 0) return;
  if (!_sharedSleepInt32) {
    try {
      _sharedSleepInt32 = new Int32Array(new SharedArrayBuffer(4));
    } catch {}
  }
  if (_sharedSleepInt32) {
    try {
      Atomics.wait(_sharedSleepInt32, 0, 0, delayMs);
    } catch {}
  }
}

/**
 * Dual-sided 5-attempt exponential backoff retry loop on Windows NTFS EBUSY/EPERM/EACCES errors.
 * Schedule: 20ms, 40ms, 80ms, 160ms, 320ms (+ randomized jitter 0-15ms)
 */
async function retryNtfsOperation(fn, maxAttempts = 5) {
  let attempt = 0;
  const delays = [20, 40, 80, 160, 320];

  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      const isLockError = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
      if (!isLockError || attempt >= maxAttempts) {
        throw err;
      }
      const baseDelay = delays[attempt - 1] || 320;
      const jitter = Math.floor(Math.random() * 16);
      await new Promise(resolve => setTimeout(resolve, baseDelay + jitter));
    }
  }
}

/**
 * Synchronous variant of NTFS retry operation.
 */
function retryNtfsOperationSync(fn, maxAttempts = 5) {
  let attempt = 0;
  const delays = [20, 40, 80, 160, 320];

  while (true) {
    try {
      return fn();
    } catch (err) {
      attempt++;
      const isLockError = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
      if (!isLockError || attempt >= maxAttempts) {
        throw err;
      }
      const baseDelay = delays[attempt - 1] || 320;
      const jitter = Math.floor(Math.random() * 16);
      sleepSyncSafe(baseDelay + jitter);
    }
  }
}

function isPathInsideOrEqual(targetPath, baseDir) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const baseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
  const normBase = IS_WIN ? baseWithSep.toLowerCase() : baseWithSep;
  const normBaseExact = IS_WIN ? resolvedBase.toLowerCase() : resolvedBase;
  const normTarget = IS_WIN ? resolvedTarget.toLowerCase() : resolvedTarget;
  return normTarget === normBaseExact || normTarget.startsWith(normBase);
}

function isSamePath(pathA, pathB) {
  return IS_WIN ? pathA.toLowerCase() === pathB.toLowerCase() : pathA === pathB;
}

function resolveJailBase(targetPath, explicitBaseDir) {
  const meshDir = path.resolve(getMeshDir());
  if (explicitBaseDir) {
    const confinementBase = path.resolve(explicitBaseDir);
    const walkRoot = isPathInsideOrEqual(confinementBase, meshDir)
      ? meshDir
      : confinementBase;
    return { walkRoot, confinementBase };
  }
  if (isPathInsideOrEqual(targetPath, meshDir)) {
    return { walkRoot: meshDir, confinementBase: meshDir };
  }
  return null;
}

/**
 * Verifies synchronously that neither targetPath nor any component within baseDir
 * (walking from meshDir when baseDir is nested inside meshDir) is a symlink,
 * and that the canonical realpath of the deepest existing path stays within
 * both canonical walkRoot and canonical confinementBase.
 * @param {string} targetPath
 * @param {string|null} [baseDir]
 */
function assertNoSymlinkPathSync(targetPath, baseDir = null) {
  const resolvedTarget = path.resolve(targetPath);
  const jail = resolveJailBase(resolvedTarget, baseDir);

  if (jail) {
    const { walkRoot, confinementBase } = jail;
    if (!isPathInsideOrEqual(resolvedTarget, confinementBase)) {
      throw new SecurityError(`Canonical path escape rejected: "${targetPath}" is outside "${confinementBase}"`);
    }

    // Check walkRoot itself if it exists
    let canonicalWalkRoot = null;
    let canonicalConfinementBase = null;
    try {
      const baseStat = fs.lstatSync(walkRoot);
      if (baseStat.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected at base directory: "${walkRoot}"`);
      }
      canonicalWalkRoot = fs.realpathSync(walkRoot);
      if (isSamePath(walkRoot, confinementBase)) {
        canonicalConfinementBase = canonicalWalkRoot;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (err && err.code !== 'ENOENT') throw err;
    }

    // Walk every relative segment from walkRoot through confinementBase down to resolvedTarget
    const rel = path.relative(walkRoot, resolvedTarget);
    const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
    let current = walkRoot;
    let deepestExisting = canonicalWalkRoot ? walkRoot : null;

    for (const seg of segments) {
      current = path.join(current, seg);
      try {
        const st = fs.lstatSync(current);
        if (st.isSymbolicLink()) {
          throw new SecurityError(`Symlink rejected in mesh path: "${current}"`);
        }
        deepestExisting = current;
        if (isSamePath(current, confinementBase)) {
          canonicalConfinementBase = fs.realpathSync(current);
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if (err && err.code === 'ENOENT') {
          break;
        }
        throw err;
      }
    }

    if (canonicalWalkRoot && deepestExisting) {
      try {
        const canonicalExisting = fs.realpathSync(deepestExisting);
        if (!isPathInsideOrEqual(canonicalExisting, canonicalWalkRoot)) {
          throw new SecurityError(
            `Canonical symlink escape rejected: "${targetPath}" resolves to "${canonicalExisting}" outside "${canonicalWalkRoot}"`
          );
        }
        if (canonicalConfinementBase && !isPathInsideOrEqual(canonicalExisting, canonicalConfinementBase)) {
          throw new SecurityError(
            `Canonical symlink escape rejected: "${targetPath}" resolves to "${canonicalExisting}" outside "${canonicalConfinementBase}"`
          );
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if (err && err.code !== 'ENOENT') throw err;
      }
    }
    return;
  }

  // Outside meshDir with no explicit baseDir: still verify parent dir and target are not symlinks
  const checks = [path.dirname(resolvedTarget), resolvedTarget];
  for (const p of checks) {
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected: "${p}"`);
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (err && err.code !== 'ENOENT') throw err;
    }
  }
}

/**
 * Asynchronous symlink and canonical containment verification.
 * @param {string} targetPath
 * @param {string|null} [baseDir]
 */
async function assertNoSymlinkPath(targetPath, baseDir = null) {
  const resolvedTarget = path.resolve(targetPath);
  const jail = resolveJailBase(resolvedTarget, baseDir);

  if (jail) {
    const { walkRoot, confinementBase } = jail;
    if (!isPathInsideOrEqual(resolvedTarget, confinementBase)) {
      throw new SecurityError(`Canonical path escape rejected: "${targetPath}" is outside "${confinementBase}"`);
    }

    let canonicalWalkRoot = null;
    let canonicalConfinementBase = null;
    try {
      const baseStat = await fs.promises.lstat(walkRoot);
      if (baseStat.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected at base directory: "${walkRoot}"`);
      }
      canonicalWalkRoot = await fs.promises.realpath(walkRoot);
      if (isSamePath(walkRoot, confinementBase)) {
        canonicalConfinementBase = canonicalWalkRoot;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (err && err.code !== 'ENOENT') throw err;
    }

    const rel = path.relative(walkRoot, resolvedTarget);
    const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
    let current = walkRoot;
    let deepestExisting = canonicalWalkRoot ? walkRoot : null;

    for (const seg of segments) {
      current = path.join(current, seg);
      try {
        const st = await fs.promises.lstat(current);
        if (st.isSymbolicLink()) {
          throw new SecurityError(`Symlink rejected in mesh path: "${current}"`);
        }
        deepestExisting = current;
        if (isSamePath(current, confinementBase)) {
          canonicalConfinementBase = await fs.promises.realpath(current);
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if (err && err.code === 'ENOENT') {
          break;
        }
        throw err;
      }
    }

    if (canonicalWalkRoot && deepestExisting) {
      try {
        const canonicalExisting = await fs.promises.realpath(deepestExisting);
        if (!isPathInsideOrEqual(canonicalExisting, canonicalWalkRoot)) {
          throw new SecurityError(
            `Canonical symlink escape rejected: "${targetPath}" resolves to "${canonicalExisting}" outside "${canonicalWalkRoot}"`
          );
        }
        if (canonicalConfinementBase && !isPathInsideOrEqual(canonicalExisting, canonicalConfinementBase)) {
          throw new SecurityError(
            `Canonical symlink escape rejected: "${targetPath}" resolves to "${canonicalExisting}" outside "${canonicalConfinementBase}"`
          );
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if (err && err.code !== 'ENOENT') throw err;
      }
    }
    return;
  }

  const checks = [path.dirname(resolvedTarget), resolvedTarget];
  for (const p of checks) {
    try {
      const st = await fs.promises.lstat(p);
      if (st.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected: "${p}"`);
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (err && err.code !== 'ENOENT') throw err;
    }
  }
}

/**
 * Safely creates a directory with owner-only mode (0o700) after symlink verification.
 * @param {string} dirPath
 * @param {object} [options]
 */
async function tightenDirMode(dirPath, mode = DIR_MODE) {
  if (IS_WIN) return;
  try {
    const st = await fs.promises.lstat(dirPath);
    if (st.isSymbolicLink()) {
      throw new SecurityError(`Symlink rejected at directory: "${dirPath}"`);
    }
    if (st.isDirectory() && (st.mode & 0o777) !== mode) {
      await fs.promises.chmod(dirPath, mode);
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code !== 'ENOENT') throw err;
  }
}

function tightenDirModeSync(dirPath, mode = DIR_MODE) {
  if (IS_WIN) return;
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink()) {
      throw new SecurityError(`Symlink rejected at directory: "${dirPath}"`);
    }
    if (st.isDirectory() && (st.mode & 0o777) !== mode) {
      fs.chmodSync(dirPath, mode);
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code !== 'ENOENT') throw err;
  }
}

function getDirChainToTighten(dirPath, baseDir = null) {
  const resolvedDir = path.resolve(dirPath);
  const jail = resolveJailBase(resolvedDir, baseDir);
  if (!jail || !isPathInsideOrEqual(resolvedDir, jail.confinementBase)) {
    return [resolvedDir];
  }
  const { confinementBase } = jail;
  const rel = path.relative(confinementBase, resolvedDir);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  const dirs = [confinementBase];
  let current = confinementBase;
  for (const seg of segments) {
    current = path.join(current, seg);
    dirs.push(current);
  }
  return dirs;
}

async function tightenDirChain(dirPath, mode = DIR_MODE, baseDir = null) {
  if (IS_WIN) return;
  const dirs = getDirChainToTighten(dirPath, baseDir);
  for (const dir of dirs) {
    await tightenDirMode(dir, mode);
  }
}

function tightenDirChainSync(dirPath, mode = DIR_MODE, baseDir = null) {
  if (IS_WIN) return;
  const dirs = getDirChainToTighten(dirPath, baseDir);
  for (const dir of dirs) {
    tightenDirModeSync(dir, mode);
  }
}

async function safeMkdir(dirPath, options = {}) {
  const recursive = options.recursive !== undefined ? Boolean(options.recursive) : true;
  const mode = options.mode !== undefined ? options.mode : DIR_MODE;
  const baseDir = options.baseDir || null;

  await assertNoSymlinkPath(dirPath, baseDir);
  if (recursive) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fs.promises.mkdir(dirPath, { recursive: true, mode });
        await tightenDirChain(dirPath, mode, baseDir);
        return;
      } catch (err) {
        if (err && err.code === 'ENOENT' && attempt < 2) {
          continue;
        }
        throw err;
      }
    }
  } else {
    await fs.promises.mkdir(dirPath, { mode });
    await tightenDirMode(dirPath, mode);
  }
}

/**
 * Synchronous variant of safeMkdir with owner-only mode (0o700).
 * @param {string} dirPath
 * @param {object} [options]
 */
function safeMkdirSync(dirPath, options = {}) {
  const recursive = options.recursive !== undefined ? Boolean(options.recursive) : true;
  const mode = options.mode !== undefined ? options.mode : DIR_MODE;
  const baseDir = options.baseDir || null;

  assertNoSymlinkPathSync(dirPath, baseDir);
  if (recursive) {
    fs.mkdirSync(dirPath, { recursive: true, mode });
    tightenDirChainSync(dirPath, mode, baseDir);
  } else {
    fs.mkdirSync(dirPath, { mode });
    tightenDirModeSync(dirPath, mode);
  }
}

/**
 * Safely stats a path without following symlinks after verifying confinement within baseDir.
 * Rejects symlinks at targetPath or any ancestor within baseDir with SecurityError.
 * @param {string} targetPath
 * @param {object} [options]
 */
async function safeLstat(targetPath, options = {}) {
  const opts = options || {};
  const baseDir = opts.baseDir || null;
  await assertNoSymlinkPath(targetPath, baseDir);
  const st = await fs.promises.lstat(targetPath);
  if (st.isSymbolicLink()) {
    throw new SecurityError(`Symlink rejected during lstat: "${targetPath}"`);
  }
  return st;
}

/**
 * Safely reads directory entries after verifying confinement and symlink absence within baseDir.
 * Rejects symlinks at dirPath or any ancestor within baseDir with SecurityError.
 * @param {string} dirPath
 * @param {string|object} [options]
 */
async function safeReaddir(dirPath, options = {}) {
  const opts = typeof options === 'string' ? { encoding: options } : (options || {});
  const baseDir = opts.baseDir || null;
  await assertNoSymlinkPath(dirPath, baseDir);
  const st = await fs.promises.lstat(dirPath);
  if (st.isSymbolicLink()) {
    throw new SecurityError(`Symlink rejected during readdir: "${dirPath}"`);
  }
  const readdirOpts = {};
  if (opts.encoding !== undefined) readdirOpts.encoding = opts.encoding;
  if (opts.withFileTypes !== undefined) readdirOpts.withFileTypes = opts.withFileTypes;
  if (opts.recursive !== undefined) readdirOpts.recursive = opts.recursive;
  return Object.keys(readdirOpts).length > 0
    ? await fs.promises.readdir(dirPath, readdirOpts)
    : await fs.promises.readdir(dirPath);
}

/**
 * Safely reads a file after symlink verification and O_NOFOLLOW open on POSIX.
 * @param {string} filePath
 * @param {string|object} [encoding='utf8']
 * @param {object} [options]
 */
async function safeReadFile(filePath, encoding = 'utf8', options = {}) {
  const opts = options || {};
  const baseDir = opts.baseDir || null;
  if (!opts.skipParentWalk) {
    await assertNoSymlinkPath(filePath, baseDir);
  } else if (IS_WIN || !O_NOFOLLOW) {
    try {
      const st = await fs.promises.lstat(filePath);
      if (st.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected during read: "${filePath}"`);
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (err && err.code !== 'ENOENT') throw err;
    }
  }

  if (IS_WIN || !O_NOFOLLOW) {
    return await fs.promises.readFile(filePath, encoding);
  }

  let handle;
  try {
    handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    return await handle.readFile(encoding);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during read: "${filePath}"`);
    }
    throw err;
  } finally {
    if (handle) {
      try { await handle.close(); } catch {}
    }
  }
}

/**
 * Synchronous variant of safeReadFile.
 * @param {string} filePath
 * @param {string|object} [encoding='utf8']
 * @param {object} [options]
 */
function safeReadFileSync(filePath, encoding = 'utf8', options = {}) {
  const baseDir = options.baseDir || null;
  assertNoSymlinkPathSync(filePath, baseDir);

  if (IS_WIN || !O_NOFOLLOW) {
    return fs.readFileSync(filePath, encoding);
  }

  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    return fs.readFileSync(fd, encoding);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during read: "${filePath}"`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Safely writes a file with owner-only mode (0o600), symlink verification, and O_NOFOLLOW on POSIX.
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {string|object} [encodingOrOpts='utf8']
 */
async function safeWriteFile(filePath, data, encodingOrOpts = 'utf8') {
  const opts = typeof encodingOrOpts === 'string' ? { encoding: encodingOrOpts } : (encodingOrOpts || {});
  const encoding = opts.encoding || 'utf8';
  const mode = opts.mode !== undefined ? opts.mode : FILE_MODE;
  const baseDir = opts.baseDir || null;

  await assertNoSymlinkPath(filePath, baseDir);

  if (IS_WIN || !O_NOFOLLOW) {
    await fs.promises.writeFile(filePath, data, { encoding, mode });
    return;
  }

  let handle;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW;
    handle = await fs.promises.open(filePath, flags, mode);
    if (!IS_WIN) {
      await handle.chmod(mode);
    }
    await handle.writeFile(data, encoding);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during write: "${filePath}"`);
    }
    throw err;
  } finally {
    if (handle) {
      try { await handle.close(); } catch {}
    }
  }
}

/**
 * Synchronous variant of safeWriteFile with owner-only mode (0o600).
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {string|object} [encodingOrOpts='utf8']
 */
function safeWriteFileSync(filePath, data, encodingOrOpts = 'utf8') {
  const opts = typeof encodingOrOpts === 'string' ? { encoding: encodingOrOpts } : (encodingOrOpts || {});
  const encoding = opts.encoding || 'utf8';
  const mode = opts.mode !== undefined ? opts.mode : FILE_MODE;
  const baseDir = opts.baseDir || null;

  assertNoSymlinkPathSync(filePath, baseDir);

  if (IS_WIN || !O_NOFOLLOW) {
    fs.writeFileSync(filePath, data, { encoding, mode });
    return;
  }

  let fd;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW;
    fd = fs.openSync(filePath, flags, mode);
    if (!IS_WIN) {
      fs.fchmodSync(fd, mode);
    }
    fs.writeFileSync(fd, data, encoding);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during write: "${filePath}"`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Safely appends data to a file with owner-only mode (0o600), symlink verification, and O_NOFOLLOW on POSIX.
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {string|object} [encodingOrOpts='utf8']
 */
async function safeAppendFile(filePath, data, encodingOrOpts = 'utf8') {
  const opts = typeof encodingOrOpts === 'string' ? { encoding: encodingOrOpts } : (encodingOrOpts || {});
  const encoding = opts.encoding || 'utf8';
  const mode = opts.mode !== undefined ? opts.mode : FILE_MODE;
  const baseDir = opts.baseDir || null;

  await assertNoSymlinkPath(filePath, baseDir);

  if (IS_WIN || !O_NOFOLLOW) {
    await fs.promises.appendFile(filePath, data, { encoding, mode });
    return;
  }

  let handle;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | O_NOFOLLOW;
    handle = await fs.promises.open(filePath, flags, mode);
    if (!IS_WIN) {
      await handle.chmod(mode);
    }
    await handle.writeFile(data, encoding);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during append: "${filePath}"`);
    }
    throw err;
  } finally {
    if (handle) {
      try { await handle.close(); } catch {}
    }
  }
}

/**
 * Synchronous variant of safeAppendFile with owner-only mode (0o600) and O_NOFOLLOW on POSIX.
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {string|object} [encodingOrOpts='utf8']
 */
function safeAppendFileSync(filePath, data, encodingOrOpts = 'utf8') {
  const opts = typeof encodingOrOpts === 'string' ? { encoding: encodingOrOpts } : (encodingOrOpts || {});
  const encoding = opts.encoding || 'utf8';
  const mode = opts.mode !== undefined ? opts.mode : FILE_MODE;
  const baseDir = opts.baseDir || null;

  assertNoSymlinkPathSync(filePath, baseDir);

  if (IS_WIN || !O_NOFOLLOW) {
    fs.appendFileSync(filePath, data, { encoding, mode });
    return;
  }

  let fd;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | O_NOFOLLOW;
    fd = fs.openSync(filePath, flags, mode);
    if (!IS_WIN) {
      fs.fchmodSync(fd, mode);
    }
    fs.writeFileSync(fd, data, encoding);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during append: "${filePath}"`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Safely renames srcPath to destPath after symlink verification on both paths.
 * @param {string} srcPath
 * @param {string} destPath
 * @param {object} [options]
 */
async function safeRename(srcPath, destPath, options = {}) {
  const baseDir = options.baseDir || null;
  await assertNoSymlinkPath(srcPath, baseDir);
  await assertNoSymlinkPath(destPath, baseDir);
  await fs.promises.rename(srcPath, destPath);
}

/**
 * Synchronous variant of safeRename.
 * @param {string} srcPath
 * @param {string} destPath
 * @param {object} [options]
 */
function safeRenameSync(srcPath, destPath, options = {}) {
  const baseDir = options.baseDir || null;
  assertNoSymlinkPathSync(srcPath, baseDir);
  assertNoSymlinkPathSync(destPath, baseDir);
  fs.renameSync(srcPath, destPath);
}

/**
 * Synchronous variant of safeReaddir.
 * @param {string} dirPath
 * @param {string|object} [options]
 * @returns {string[]|fs.Dirent[]}
 */
function safeReaddirSync(dirPath, options = {}) {
  const opts = typeof options === 'string' ? { encoding: options } : (options || {});
  const baseDir = opts.baseDir || null;
  assertNoSymlinkPathSync(dirPath, baseDir);
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink()) {
    throw new SecurityError(`Symlink rejected during readdir: "${dirPath}"`);
  }
  const readdirOpts = {};
  if (opts.encoding !== undefined) readdirOpts.encoding = opts.encoding;
  if (opts.withFileTypes !== undefined) readdirOpts.withFileTypes = opts.withFileTypes;
  if (opts.recursive !== undefined) readdirOpts.recursive = opts.recursive;
  return Object.keys(readdirOpts).length > 0
    ? fs.readdirSync(dirPath, readdirOpts)
    : fs.readdirSync(dirPath);
}

/**
 * Safely reads a file in fixed-size chunks backwards from EOF with symlink confinement and O_NOFOLLOW.
 * Invokes `onChunk(chunkBuffer, offset, fileSize)` for each chunk from EOF toward offset 0;
 * stops early if `onChunk` returns `false`.
 * @param {string} filePath
 * @param {(chunk: Buffer, offset: number, fileSize: number) => (boolean|void|Promise<boolean|void>)} onChunk
 * @param {object} [options]
 */
async function safeReadReverseChunks(filePath, onChunk, options = {}) {
  const opts = (options && typeof options === 'object') ? options : {};
  const baseDir = opts.baseDir || null;
  const rawChunkSize = Number(opts.chunkSize);
  const chunkSize = (Number.isFinite(rawChunkSize) && rawChunkSize >= 1024)
    ? Math.floor(rawChunkSize)
    : 32768;

  await assertNoSymlinkPath(filePath, baseDir);

  let handle;
  try {
    const flags = (IS_WIN || !O_NOFOLLOW)
      ? fs.constants.O_RDONLY
      : (fs.constants.O_RDONLY | O_NOFOLLOW);
    handle = await fs.promises.open(filePath, flags);
    const stat = await handle.stat();
    const fileSize = stat.size;
    if (fileSize <= 0) return;

    let position = fileSize;
    while (position > 0) {
      const readLen = Math.min(chunkSize, position);
      position -= readLen;
      const buf = Buffer.allocUnsafe(readLen);
      let totalRead = 0;
      while (totalRead < readLen) {
        const res = await handle.read(buf, totalRead, readLen - totalRead, position + totalRead);
        if (!res || res.bytesRead <= 0) break;
        totalRead += res.bytesRead;
      }
      const chunk = totalRead === readLen ? buf : buf.subarray(0, totalRead);
      const keepGoing = await onChunk(chunk, position, fileSize);
      if (keepGoing === false) break;
    }
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during read: "${filePath}"`);
    }
    throw err;
  } finally {
    if (handle) {
      try { await handle.close(); } catch {}
    }
  }
}

/**
 * Synchronous variant of safeReadReverseChunks.
 * @param {string} filePath
 * @param {(chunk: Buffer, offset: number, fileSize: number) => (boolean|void)} onChunk
 * @param {object} [options]
 */
function safeReadReverseChunksSync(filePath, onChunk, options = {}) {
  const opts = (options && typeof options === 'object') ? options : {};
  const baseDir = opts.baseDir || null;
  const rawChunkSize = Number(opts.chunkSize);
  const chunkSize = (Number.isFinite(rawChunkSize) && rawChunkSize >= 1024)
    ? Math.floor(rawChunkSize)
    : 32768;

  assertNoSymlinkPathSync(filePath, baseDir);

  let fd;
  try {
    const flags = (IS_WIN || !O_NOFOLLOW)
      ? fs.constants.O_RDONLY
      : (fs.constants.O_RDONLY | O_NOFOLLOW);
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize <= 0) return;

    let position = fileSize;
    while (position > 0) {
      const readLen = Math.min(chunkSize, position);
      position -= readLen;
      const buf = Buffer.allocUnsafe(readLen);
      let totalRead = 0;
      while (totalRead < readLen) {
        const bytesRead = fs.readSync(fd, buf, totalRead, readLen - totalRead, position + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      const chunk = totalRead === readLen ? buf : buf.subarray(0, totalRead);
      const keepGoing = onChunk(chunk, position, fileSize);
      if (keepGoing === false) break;
    }
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new SecurityError(`Symlink rejected during read: "${filePath}"`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Safely unlinks a file after symlink verification on the path and its ancestors.
 * When options.skipParentWalk is true (caller already validated the parent directory),
 * performs a single leaf lstat check to reject symlinks with SecurityError before unlinking.
 * @param {string} filePath
 * @param {object} [options]
 */
async function safeUnlink(filePath, options = {}) {
  const opts = options || {};
  const baseDir = opts.baseDir || null;
  if (!opts.skipParentWalk) {
    await assertNoSymlinkPath(filePath, baseDir);
  } else {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new SecurityError(`Symlink rejected during unlink: "${filePath}"`);
    }
    if (st.isDirectory()) {
      const err = new Error(`EISDIR: illegal operation on a directory, unlink '${filePath}'`);
      err.code = 'EISDIR';
      throw err;
    }
  }
  await fs.promises.unlink(filePath);
}

/**
 * Synchronous variant of safeUnlink.
 * @param {string} filePath
 * @param {object} [options]
 */
function safeUnlinkSync(filePath, options = {}) {
  const baseDir = (options && options.baseDir) || null;
  assertNoSymlinkPathSync(filePath, baseDir);
  fs.unlinkSync(filePath);
}

/**
 * Internal single-pass async containment check and parent directory preparation for safeAtomicWriteFile.
 * Verifies jail containment and absence of symlinks across all components of targetPath (including its parent dir)
 * in a single pass, then creates or tightens dir only when needed.
 * @param {string} dir
 * @param {string} targetPath
 * @param {string|null} baseDir
 * @param {number} dirMode
 */
async function _verifyAtomicTargetAndEnsureDir(dir, targetPath, baseDir, dirMode) {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedDir = path.resolve(dir);
  const jail = resolveJailBase(resolvedTarget, baseDir);

  let dirStat = null;
  const looseDirsToTighten = [];

  if (jail) {
    const { walkRoot, confinementBase } = jail;
    if (!isPathInsideOrEqual(resolvedTarget, confinementBase)) {
      throw new SecurityError(`Canonical path escape rejected: "${targetPath}" is outside "${confinementBase}"`);
    }

    const rel = path.relative(walkRoot, resolvedTarget);
    const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
    const pathsToCheck = [walkRoot];
    let current = walkRoot;
    for (const seg of segments) {
      current = path.join(current, seg);
      pathsToCheck.push(current);
    }

    const statResults = await Promise.all(
      pathsToCheck.map((p) =>
        fs.promises.lstat(p).then(
          (stat) => ({ stat, err: null }),
          (err) => ({ stat: null, err })
        )
      )
    );

    const baseRes = statResults[0];
    let deepestExisting = null;
    let confinementBaseExists = false;
    if (baseRes.err) {
      if (baseRes.err.code !== 'ENOENT') throw baseRes.err;
    } else {
      if (baseRes.stat.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected at base directory: "${walkRoot}"`);
      }
      deepestExisting = walkRoot;
      if (isSamePath(walkRoot, confinementBase)) {
        confinementBaseExists = true;
      }
      if (isSamePath(walkRoot, resolvedDir)) {
        dirStat = baseRes.stat;
      }
      if (
        !IS_WIN &&
        baseRes.stat.isDirectory() &&
        (baseRes.stat.mode & 0o777) !== dirMode &&
        isPathInsideOrEqual(walkRoot, confinementBase) &&
        isPathInsideOrEqual(resolvedDir, walkRoot)
      ) {
        looseDirsToTighten.push(walkRoot);
      }
    }

    for (let i = 1; i < pathsToCheck.length; i++) {
      const p = pathsToCheck[i];
      const res = statResults[i];
      if (res.err) {
        if (res.err.code === 'ENOENT') {
          break;
        }
        throw res.err;
      }
      if (res.stat.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected in mesh path: "${p}"`);
      }
      deepestExisting = p;
      if (isSamePath(p, confinementBase)) {
        confinementBaseExists = true;
      }
      if (isSamePath(p, resolvedDir)) {
        dirStat = res.stat;
      }
      if (
        !IS_WIN &&
        res.stat.isDirectory() &&
        (res.stat.mode & 0o777) !== dirMode &&
        isPathInsideOrEqual(p, confinementBase) &&
        isPathInsideOrEqual(resolvedDir, p)
      ) {
        looseDirsToTighten.push(p);
      }
    }

    if (deepestExisting) {
      try {
        const canonicalWalkRoot = await fs.promises.realpath(walkRoot);
        const canonicalExisting = await fs.promises.realpath(deepestExisting);
        if (!isPathInsideOrEqual(canonicalExisting, canonicalWalkRoot)) {
          throw new SecurityError(
            `Canonical symlink escape rejected: "${targetPath}" resolves to "${canonicalExisting}" outside "${canonicalWalkRoot}"`
          );
        }
        if (confinementBaseExists && !isSamePath(confinementBase, walkRoot)) {
          const canonicalConfinementBase = await fs.promises.realpath(confinementBase);
          if (!isPathInsideOrEqual(canonicalExisting, canonicalConfinementBase)) {
            throw new SecurityError(
              `Canonical symlink escape rejected: "${targetPath}" resolves to "${canonicalExisting}" outside "${canonicalConfinementBase}"`
            );
          }
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if (err && err.code !== 'ENOENT') throw err;
      }
    }
  } else {
    const [dirRes, targetRes] = await Promise.all([
      fs.promises.lstat(resolvedDir).then((stat) => ({ stat, err: null }), (err) => ({ stat: null, err })),
      fs.promises.lstat(resolvedTarget).then((stat) => ({ stat, err: null }), (err) => ({ stat: null, err }))
    ]);
    if (dirRes.err) {
      if (dirRes.err.code !== 'ENOENT') throw dirRes.err;
    } else {
      if (dirRes.stat.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected: "${resolvedDir}"`);
      }
      dirStat = dirRes.stat;
    }
    if (targetRes.err) {
      if (targetRes.err.code !== 'ENOENT') throw targetRes.err;
    } else if (targetRes.stat.isSymbolicLink()) {
      throw new SecurityError(`Symlink rejected: "${resolvedTarget}"`);
    }
  }

  if (!dirStat) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fs.promises.mkdir(resolvedDir, { recursive: true, mode: dirMode });
        await tightenDirChain(resolvedDir, dirMode, baseDir);
        break;
      } catch (err) {
        if (err && err.code === 'ENOENT' && attempt < 2) {
          continue;
        }
        throw err;
      }
    }
  } else if (!IS_WIN) {
    if (looseDirsToTighten.length > 0) {
      for (const looseDir of looseDirsToTighten) {
        await tightenDirMode(looseDir, dirMode);
      }
    } else if (!jail && dirStat.isDirectory() && (dirStat.mode & 0o777) !== dirMode) {
      await tightenDirMode(resolvedDir, dirMode);
    }
  }
}

/**
 * Atomically writes data to targetPath via an exclusive 0o600 temp file + rename
 * with symlink verification, 0o700 parent directory creation, optional fsync, and NTFS retry.
 * @param {string} targetPath
 * @param {string|Buffer} data
 * @param {string|object} [encodingOrOpts='utf8']
 */
async function safeAtomicWriteFile(targetPath, data, encodingOrOpts = 'utf8') {
  const opts = typeof encodingOrOpts === 'string' ? { encoding: encodingOrOpts } : (encodingOrOpts || {});
  const encoding = opts.encoding || 'utf8';
  const mode = opts.mode !== undefined ? opts.mode : FILE_MODE;
  const baseDir = opts.baseDir || null;
  const shouldFsync = opts.fsync !== undefined ? Boolean(opts.fsync) : true;

  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  const resolvedTmpPath = path.resolve(tmpPath);

  await _verifyAtomicTargetAndEnsureDir(dir, targetPath, baseDir, DIR_MODE);

  activeTempFiles.add(resolvedTmpPath);
  let renamed = false;
  try {
    await retryNtfsOperation(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          if (IS_WIN || !O_NOFOLLOW) {
            await fs.promises.writeFile(tmpPath, data, { encoding, mode, flag: 'wx' });
          } else {
            const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
            let handle;
            try {
              handle = await fs.promises.open(tmpPath, flags, mode);
              await handle.writeFile(data, encoding);
              if (shouldFsync) {
                await handle.sync();
              }
              if (!IS_WIN && mode !== FILE_MODE) {
                await handle.chmod(mode);
              }
            } catch (err) {
              if (err && err.code === 'ELOOP') {
                throw new SecurityError(`Symlink rejected during atomic temp write: "${tmpPath}"`);
              }
              throw err;
            } finally {
              if (handle) {
                try { await handle.close(); } catch {}
              }
            }
          }
          return;
        } catch (err) {
          if (err && err.code === 'ENOENT' && attempt < 2) {
            await safeMkdir(dir, { recursive: true, mode: DIR_MODE, baseDir });
            continue;
          }
          throw err;
        }
      }
    });
    await retryNtfsOperation(() => fs.promises.rename(tmpPath, targetPath));
    renamed = true;
  } finally {
    activeTempFiles.delete(resolvedTmpPath);
    if (!renamed) {
      try {
        await retryNtfsOperation(() => fs.promises.unlink(tmpPath));
      } catch {}
    }
  }
}

/**
 * Synchronous atomic write via an exclusive 0o600 temp file + rename
 * with symlink verification, 0o700 parent directory creation, optional fsync, and NTFS retry.
 * @param {string} targetPath
 * @param {string|Buffer} data
 * @param {string|object} [encodingOrOpts='utf8']
 */
function safeAtomicWriteFileSync(targetPath, data, encodingOrOpts = 'utf8') {
  const opts = typeof encodingOrOpts === 'string' ? { encoding: encodingOrOpts } : (encodingOrOpts || {});
  const encoding = opts.encoding || 'utf8';
  const mode = opts.mode !== undefined ? opts.mode : FILE_MODE;
  const baseDir = opts.baseDir || null;
  const shouldFsync = opts.fsync !== undefined ? Boolean(opts.fsync) : true;

  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  const resolvedTmpPath = path.resolve(tmpPath);

  safeMkdirSync(dir, { recursive: true, mode: DIR_MODE, baseDir });
  assertNoSymlinkPathSync(targetPath, baseDir);

  activeTempFiles.add(resolvedTmpPath);
  let renamed = false;
  try {
    retryNtfsOperationSync(() => {
      if (IS_WIN || !O_NOFOLLOW) {
        fs.writeFileSync(tmpPath, data, { encoding, mode, flag: 'wx' });
      } else {
        const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
        let fd;
        try {
          fd = fs.openSync(tmpPath, flags, mode);
          fs.writeFileSync(fd, data, encoding);
          if (shouldFsync) {
            fs.fsyncSync(fd);
          }
          if (!IS_WIN) {
            fs.fchmodSync(fd, mode);
          }
        } catch (err) {
          if (err && err.code === 'ELOOP') {
            throw new SecurityError(`Symlink rejected during atomic temp write: "${tmpPath}"`);
          }
          throw err;
        } finally {
          if (fd !== undefined) {
            try { fs.closeSync(fd); } catch {}
          }
        }
      }
    });
    retryNtfsOperationSync(() => fs.renameSync(tmpPath, targetPath));
    renamed = true;
  } finally {
    activeTempFiles.delete(resolvedTmpPath);
    if (!renamed) {
      try {
        retryNtfsOperationSync(() => fs.unlinkSync(tmpPath));
      } catch {}
    }
  }
}

module.exports = {
  DIR_MODE,
  FILE_MODE,
  CONTROL_CHARS_REGEX,
  DOS_DEVICE_REGEX,
  SecurityError,
  sleepSyncSafe,
  retryNtfsOperation,
  retryNtfsOperationSync,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  safeMkdir,
  safeMkdirSync,
  safeLstat,
  safeReaddir,
  safeReaddirSync,
  safeReadFile,
  safeReadFileSync,
  safeReadReverseChunks,
  safeReadReverseChunksSync,
  safeWriteFile,
  safeWriteFileSync,
  safeAppendFile,
  safeAppendFileSync,
  safeRename,
  safeRenameSync,
  safeUnlink,
  safeUnlinkSync,
  safeAtomicWriteFile,
  safeAtomicWriteFileSync,
  activeTempFiles,
  isActiveTempFile
};
