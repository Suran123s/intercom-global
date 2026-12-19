// src/core/safe-fs.js - Owner-Only (0o700/0o600) & Symlink-Safe Filesystem Primitives
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { getMeshDir } = require('../config');

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const EXCLUSIVE_WRITE_FLAGS =
  fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW;

const IS_POSIX = process.platform !== 'win32';

let _sleepInt32 = null;
function sleepSync(ms) {
  const delayMs = Math.max(0, Math.min(Math.round(Number(ms) || 0), 5000));
  if (delayMs <= 0) return;
  if (!_sleepInt32) {
    try {
      _sleepInt32 = new Int32Array(new SharedArrayBuffer(4));
    } catch {}
  }
  if (_sleepInt32) {
    try {
      Atomics.wait(_sleepInt32, 0, 0, delayMs);
    } catch {}
  }
}

async function retryTransientFs(fn, maxAttempts = 5) {
  const delays = [20, 40, 80, 160, 320];
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      const retryable = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
      if (!retryable || attempt >= maxAttempts) {
        throw err;
      }
      const base = delays[attempt - 1] || 320;
      const jitter = Math.floor(Math.random() * 16);
      await new Promise((resolve) => setTimeout(resolve, base + jitter));
    }
  }
}

function retryTransientFsSync(fn, maxAttempts = 5) {
  const delays = [20, 40, 80, 160, 320];
  let attempt = 0;
  while (true) {
    try {
      return fn();
    } catch (err) {
      attempt++;
      const retryable = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
      if (!retryable || attempt >= maxAttempts) {
        throw err;
      }
      const base = delays[attempt - 1] || 320;
      const jitter = Math.floor(Math.random() * 16);
      sleepSync(base + jitter);
    }
  }
}

function createSymlinkError(targetPath) {
  const err = new Error(`Symlink rejected at path: "${targetPath}"`);
  err.code = 'ELOOP';
  return err;
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  return IS_POSIX ? resolved : resolved.toLowerCase();
}

function isSameOrSubpath(targetPath, basePath) {
  if (!basePath) return false;
  const normTarget = normalizePathForCompare(targetPath);
  const normBase = normalizePathForCompare(basePath);
  if (normTarget === normBase) return true;
  const baseWithSep = normBase.endsWith(path.sep) ? normBase : normBase + path.sep;
  return normTarget.startsWith(baseWithSep);
}

/**
 * Computes the list of path components to lstat-check for symlinks.
 * Starts at options.rootDir (inclusive) or meshDir (inclusive), or strictly below
 * well-known OS boundaries (cwd, tmpdir, HOME) so platform symlinks like /var -> /private/var
 * do not cause false positives.
 */
function getComponentsToVerify(resolvedDir, options = {}) {
  const explicitRoot = options && options.rootDir ? path.resolve(options.rootDir) : null;
  if (explicitRoot && isSameOrSubpath(resolvedDir, explicitRoot)) {
    return buildPathChain(explicitRoot, resolvedDir, true);
  }

  let meshDir = null;
  try {
    meshDir = path.resolve(getMeshDir());
  } catch {}
  if (meshDir && isSameOrSubpath(resolvedDir, meshDir)) {
    return buildPathChain(meshDir, resolvedDir, true);
  }

  const boundaries = [];
  try { boundaries.push(path.resolve(process.cwd())); } catch {}
  try {
    const tmp = path.resolve(os.tmpdir());
    boundaries.push(tmp);
    try {
      const realTmp = fs.realpathSync(tmp);
      if (realTmp !== tmp) boundaries.push(realTmp);
    } catch {}
  } catch {}
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home) {
    try { boundaries.push(path.resolve(home)); } catch {}
  }

  // Pick the deepest matching boundary so we check everything beneath it
  let bestBoundary = null;
  for (const b of boundaries) {
    if (isSameOrSubpath(resolvedDir, b)) {
      if (!bestBoundary || b.length > bestBoundary.length) {
        bestBoundary = b;
      }
    }
  }

  if (bestBoundary) {
    const chain = buildPathChain(bestBoundary, resolvedDir, false);
    return chain.length > 0 ? chain : [resolvedDir];
  }

  return [resolvedDir];
}

function buildPathChain(baseDir, targetDir, includeBase) {
  const rel = path.relative(baseDir, targetDir);
  const chain = [];
  if (includeBase) {
    chain.push(baseDir);
  }
  if (!rel || rel === '.') {
    return chain;
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let current = baseDir;
  for (const part of parts) {
    current = path.join(current, part);
    chain.push(current);
  }
  return chain;
}

async function assertNoSymlinkInChain(resolvedDir, options = {}) {
  const chain = getComponentsToVerify(resolvedDir, options);
  for (const comp of chain) {
    try {
      const st = await fs.promises.lstat(comp);
      if (st.isSymbolicLink()) {
        throw createSymlinkError(comp);
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // Component does not exist yet; subsequent children won't exist either
        break;
      }
      throw err;
    }
  }
}

function assertNoSymlinkInChainSync(resolvedDir, options = {}) {
  const chain = getComponentsToVerify(resolvedDir, options);
  for (const comp of chain) {
    try {
      const st = fs.lstatSync(comp);
      if (st.isSymbolicLink()) {
        throw createSymlinkError(comp);
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        break;
      }
      throw err;
    }
  }
}

async function assertNotSymlink(filePath) {
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink()) {
      throw createSymlinkError(filePath);
    }
    return st;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function assertNotSymlinkSync(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw createSymlinkError(filePath);
    }
    return st;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Ensures a directory exists with owner-only permissions (0o700) and no symlink components.
 * @param {string} dirPath
 * @param {object} [options]
 * @param {string} [options.rootDir]
 * @returns {Promise<string>}
 */
async function ensurePrivateDir(dirPath, options = {}) {
  const resolved = path.resolve(dirPath);
  await assertNoSymlinkInChain(resolved, options);
  await fs.promises.mkdir(resolved, { recursive: true, mode: DIR_MODE });

  const st = await fs.promises.lstat(resolved);
  if (st.isSymbolicLink()) {
    throw createSymlinkError(resolved);
  }
  if (!st.isDirectory()) {
    const err = new Error(`Expected directory at path: "${resolved}"`);
    err.code = 'ENOTDIR';
    throw err;
  }
  if (IS_POSIX && (st.mode & 0o777) !== DIR_MODE) {
    await fs.promises.chmod(resolved, DIR_MODE);
  }
  return resolved;
}

/**
 * Synchronous variant of ensurePrivateDir.
 * @param {string} dirPath
 * @param {object} [options]
 * @param {string} [options.rootDir]
 * @returns {string}
 */
function ensurePrivateDirSync(dirPath, options = {}) {
  const resolved = path.resolve(dirPath);
  assertNoSymlinkInChainSync(resolved, options);
  fs.mkdirSync(resolved, { recursive: true, mode: DIR_MODE });

  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw createSymlinkError(resolved);
  }
  if (!st.isDirectory()) {
    const err = new Error(`Expected directory at path: "${resolved}"`);
    err.code = 'ENOTDIR';
    throw err;
  }
  if (IS_POSIX && (st.mode & 0o777) !== DIR_MODE) {
    fs.chmodSync(resolved, DIR_MODE);
  }
  return resolved;
}

/**
 * Atomically creates a single private directory (non-recursive, throws EEXIST if present).
 * Used by CAS directory locks.
 * @param {string} dirPath
 * @returns {Promise<void>}
 */
async function mkdirPrivateExclusive(dirPath) {
  await fs.promises.mkdir(dirPath, { mode: DIR_MODE });
  if (IS_POSIX) {
    try {
      const st = await fs.promises.lstat(dirPath);
      if (st.isSymbolicLink()) {
        throw createSymlinkError(dirPath);
      }
      if ((st.mode & 0o777) !== DIR_MODE) {
        await fs.promises.chmod(dirPath, DIR_MODE);
      }
    } catch (err) {
      if (err && err.code === 'ELOOP') throw err;
    }
  }
}

/**
 * Synchronous variant of mkdirPrivateExclusive.
 * @param {string} dirPath
 */
function mkdirPrivateExclusiveSync(dirPath) {
  fs.mkdirSync(dirPath, { mode: DIR_MODE });
  if (IS_POSIX) {
    try {
      const st = fs.lstatSync(dirPath);
      if (st.isSymbolicLink()) {
        throw createSymlinkError(dirPath);
      }
      if ((st.mode & 0o777) !== DIR_MODE) {
        fs.chmodSync(dirPath, DIR_MODE);
      }
    } catch (err) {
      if (err && err.code === 'ELOOP') throw err;
    }
  }
}

/**
 * Exclusively creates and writes a private file (O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600),
 * fsyncing before close.
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {string} [encoding='utf8']
 */
async function writePrivateFileExclusive(filePath, data, encoding = 'utf8') {
  const fh = await fs.promises.open(filePath, EXCLUSIVE_WRITE_FLAGS, FILE_MODE);
  try {
    await fh.writeFile(data, encoding);
    await fh.sync();
    if (IS_POSIX) {
      await fh.chmod(FILE_MODE);
    }
  } finally {
    await fh.close();
  }
}

/**
 * Synchronous variant of writePrivateFileExclusive.
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {string} [encoding='utf8']
 */
function writePrivateFileExclusiveSync(filePath, data, encoding = 'utf8') {
  const fd = fs.openSync(filePath, EXCLUSIVE_WRITE_FLAGS, FILE_MODE);
  try {
    fs.writeFileSync(fd, data, encoding);
    fs.fsyncSync(fd);
    if (IS_POSIX) {
      fs.fchmodSync(fd, FILE_MODE);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Atomically writes a private file (0o600) using O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW
 * on a unique sibling temp file, fsyncs, verifies target is not a symlink, and renames into place.
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {string} [encoding='utf8']
 * @param {object} [options]
 */
async function writePrivateFileAtomic(filePath, data, encoding = 'utf8', options = {}) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const maxAttempts = 5;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await ensurePrivateDir(dir, options);
    await assertNotSymlink(resolved);

    const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`);
    try {
      await retryTransientFs(() => writePrivateFileExclusive(tmpPath, data, encoding));
      await assertNotSymlink(resolved);
      await retryTransientFs(() => fs.promises.rename(tmpPath, resolved));
      return;
    } catch (err) {
      if (err && err.code === 'ENOENT' && attempt < maxAttempts) {
        continue;
      }
      throw err;
    } finally {
      try {
        await fs.promises.unlink(tmpPath);
      } catch {}
    }
  }
}

/**
 * Synchronous variant of writePrivateFileAtomic.
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {string} [encoding='utf8']
 * @param {object} [options]
 */
function writePrivateFileAtomicSync(filePath, data, encoding = 'utf8', options = {}) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const maxAttempts = 5;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    ensurePrivateDirSync(dir, options);
    assertNotSymlinkSync(resolved);

    const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`);
    try {
      retryTransientFsSync(() => writePrivateFileExclusiveSync(tmpPath, data, encoding));
      assertNotSymlinkSync(resolved);
      retryTransientFsSync(() => fs.renameSync(tmpPath, resolved));
      return;
    } catch (err) {
      if (err && err.code === 'ENOENT' && attempt < maxAttempts) {
        continue;
      }
      throw err;
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
  }
}

module.exports = {
  DIR_MODE,
  FILE_MODE,
  ensurePrivateDir,
  ensurePrivateDirSync,
  mkdirPrivateExclusive,
  mkdirPrivateExclusiveSync,
  writePrivateFileExclusive,
  writePrivateFileExclusiveSync,
  writePrivateFileAtomic,
  writePrivateFileAtomicSync
};
