const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  DEFAULT_DAEMON_LOG_MAX_BYTES,
  DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS,
  getDaemonLogPath,
  getDaemonLogMaxBytes,
  getDaemonLogRotateIntervalMs,
  rotateDaemonLogIfNeededSync,
  openDaemonLogFdSync,
  closeFdSafe,
  readDaemonLogTailSync,
  isProcessZombie
} = require('../../src/core/daemon-log');
const { SecurityError } = require('../../src/core/safe-fs');
const { withIsolatedMeshEnv } = require('../helpers/isolated-env');

const IS_WIN = process.platform === 'win32';

function createSymlinkOrSkip(t, target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath);
    return true;
  } catch (err) {
    if (IS_WIN && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('Symlink creation requires elevated privileges on Windows');
      return false;
    }
    throw err;
  }
}

test('getDaemonLogMaxBytes parses valid overrides/env and falls back on empty, invalid, negative, or non-integer inputs', (t) => {
  const prev = process.env.INTERCOM_DAEMON_LOG_MAX_BYTES;
  t.after(() => {
    if (prev === undefined) delete process.env.INTERCOM_DAEMON_LOG_MAX_BYTES;
    else process.env.INTERCOM_DAEMON_LOG_MAX_BYTES = prev;
  });

  delete process.env.INTERCOM_DAEMON_LOG_MAX_BYTES;
  assert.strictEqual(getDaemonLogMaxBytes(), DEFAULT_DAEMON_LOG_MAX_BYTES);
  assert.strictEqual(getDaemonLogMaxBytes(''), DEFAULT_DAEMON_LOG_MAX_BYTES);
  assert.strictEqual(getDaemonLogMaxBytes(null), DEFAULT_DAEMON_LOG_MAX_BYTES);
  assert.strictEqual(getDaemonLogMaxBytes(undefined), DEFAULT_DAEMON_LOG_MAX_BYTES);

  // Valid overrides
  assert.strictEqual(getDaemonLogMaxBytes(1), 1);
  assert.strictEqual(getDaemonLogMaxBytes(4096), 4096);
  assert.strictEqual(getDaemonLogMaxBytes('8192'), 8192);

  // Invalid overrides
  for (const bad of [0, -1, -1024, 12.5, 'abc', '12.5', NaN, Infinity, -Infinity]) {
    assert.strictEqual(getDaemonLogMaxBytes(bad), DEFAULT_DAEMON_LOG_MAX_BYTES);
  }

  // Env var parsing
  process.env.INTERCOM_DAEMON_LOG_MAX_BYTES = '2048';
  assert.strictEqual(getDaemonLogMaxBytes(), 2048);

  process.env.INTERCOM_DAEMON_LOG_MAX_BYTES = '';
  assert.strictEqual(getDaemonLogMaxBytes(), DEFAULT_DAEMON_LOG_MAX_BYTES);

  process.env.INTERCOM_DAEMON_LOG_MAX_BYTES = '-5';
  assert.strictEqual(getDaemonLogMaxBytes(), DEFAULT_DAEMON_LOG_MAX_BYTES);

  process.env.INTERCOM_DAEMON_LOG_MAX_BYTES = 'not-a-number';
  assert.strictEqual(getDaemonLogMaxBytes(), DEFAULT_DAEMON_LOG_MAX_BYTES);
});

test('getDaemonLogRotateIntervalMs parses valid overrides/env and enforces minimum 50ms bound', (t) => {
  const prev = process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS;
  t.after(() => {
    if (prev === undefined) delete process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS;
    else process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS = prev;
  });

  delete process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS;
  assert.strictEqual(getDaemonLogRotateIntervalMs(), DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS);
  assert.strictEqual(getDaemonLogRotateIntervalMs(''), DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS);
  assert.strictEqual(getDaemonLogRotateIntervalMs(null), DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS);

  // Valid overrides (floored to integer)
  assert.strictEqual(getDaemonLogRotateIntervalMs(50), 50);
  assert.strictEqual(getDaemonLogRotateIntervalMs('250'), 250);
  assert.strictEqual(getDaemonLogRotateIntervalMs(123.9), 123);

  // Out-of-range / invalid overrides
  for (const bad of [49, 0, -50, '49', 'abc', NaN, Infinity, -Infinity]) {
    assert.strictEqual(getDaemonLogRotateIntervalMs(bad), DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS);
  }

  // Env var parsing
  process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS = '500';
  assert.strictEqual(getDaemonLogRotateIntervalMs(), 500);

  process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS = '10';
  assert.strictEqual(getDaemonLogRotateIntervalMs(), DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS);

  process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS = 'invalid';
  assert.strictEqual(getDaemonLogRotateIntervalMs(), DEFAULT_DAEMON_LOG_ROTATE_INTERVAL_MS);
});

test('rotateDaemonLogIfNeededSync handles missing, undersized, rename, and inPlace copy-truncate with 0o600 modes', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-unit-daemon-log-rot-');
  const logPath = getDaemonLogPath(4310, meshDir);
  const backupPath = `${logPath}.1`;

  // 1. Missing file -> no rotation
  const missingRes = rotateDaemonLogIfNeededSync(logPath, { meshDir, maxBytes: 64, inPlace: true });
  assert.strictEqual(missingRes.rotated, false);
  assert.strictEqual(missingRes.logPath, logPath);
  assert.strictEqual(missingRes.backupPath, backupPath);

  // 2. Undersized file -> no rotation
  fs.writeFileSync(logPath, 'short-log\n', { mode: 0o600 });
  const smallRes = rotateDaemonLogIfNeededSync(logPath, { meshDir, maxBytes: 64, inPlace: true });
  assert.strictEqual(smallRes.rotated, false);
  assert.strictEqual(smallRes.size, 10);

  // 3. Oversized file with inPlace: true -> copy-truncate retains trailing maxBytes and truncates log to 0 bytes
  const prefix = 'A'.repeat(100);
  const suffix = 'Z'.repeat(32);
  fs.writeFileSync(logPath, prefix + suffix, { mode: 0o644 });
  if (!IS_WIN) {
    fs.chmodSync(logPath, 0o644);
  }

  const inPlaceRes = rotateDaemonLogIfNeededSync(logPath, { meshDir, maxBytes: 32, inPlace: true });
  assert.strictEqual(inPlaceRes.rotated, true);
  assert.strictEqual(inPlaceRes.previousSize, 132);
  assert.strictEqual(fs.readFileSync(backupPath, 'utf8'), suffix);
  assert.strictEqual(fs.statSync(logPath).size, 0);
  if (!IS_WIN) {
    assert.strictEqual(fs.statSync(backupPath).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(logPath).mode & 0o777, 0o600);
  }

  // 4. Oversized file with inPlace: false -> replaces existing backup via rename
  const renamePayload = 'R'.repeat(80);
  fs.writeFileSync(logPath, renamePayload, { mode: 0o600 });
  const renameRes = rotateDaemonLogIfNeededSync(logPath, { meshDir, maxBytes: 32, inPlace: false });
  assert.strictEqual(renameRes.rotated, true);
  assert.strictEqual(fs.existsSync(logPath), false);
  assert.strictEqual(fs.readFileSync(backupPath, 'utf8'), renamePayload);
});

test('rotateDaemonLogIfNeededSync and openDaemonLogFdSync reject symlinks, non-regular files, tighten 0o644, and guard ELOOP', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-unit-daemon-log-sec-');

  // 1. Symlink at logPath rejected by rotateDaemonLogIfNeededSync
  const targetFile = path.join(root, 'outside-target.log');
  fs.writeFileSync(targetFile, 'X'.repeat(200), 'utf8');
  const symlinkLog = getDaemonLogPath(4320, meshDir);
  if (createSymlinkOrSkip(t, targetFile, symlinkLog)) {
    assert.throws(
      () => rotateDaemonLogIfNeededSync(symlinkLog, { meshDir, maxBytes: 64, inPlace: true }),
      (err) => err instanceof SecurityError
    );
    assert.throws(
      () => openDaemonLogFdSync(4320, { meshDir, maxBytes: 64 }),
      (err) => err instanceof SecurityError
    );
  }

  // 2. Non-regular file (directory) at logPath rejected by rotateDaemonLogIfNeededSync and openDaemonLogFdSync
  const dirLog = getDaemonLogPath(4321, meshDir);
  fs.mkdirSync(dirLog, { recursive: true });
  assert.throws(
    () => rotateDaemonLogIfNeededSync(dirLog, { meshDir, maxBytes: 64, inPlace: true }),
    (err) => err instanceof SecurityError && /Non-regular file/.test(err.message)
  );
  assert.throws(
    () => openDaemonLogFdSync(4321, { meshDir, maxBytes: 64 }),
    (err) => err instanceof SecurityError
  );

  // 3. Permissive 0o644 existing log file is tightened to 0o600 via fchmodSync in openDaemonLogFdSync
  const permLog = getDaemonLogPath(4322, meshDir);
  fs.writeFileSync(permLog, 'hello', { mode: 0o644 });
  if (!IS_WIN) {
    fs.chmodSync(permLog, 0o644);
    assert.strictEqual(fs.statSync(permLog).mode & 0o777, 0o644);
  }
  const opened = openDaemonLogFdSync(4322, { meshDir, maxBytes: 1024 });
  t.after(() => closeFdSafe(opened.fd));
  assert.strictEqual(opened.startOffset, 5);
  assert.strictEqual(opened.port, 4322);
  closeFdSafe(opened.fd);
  if (!IS_WIN) {
    assert.strictEqual(fs.statSync(permLog).mode & 0o777, 0o600);
  }
});

test('openDaemonLogFdSync and rotateDaemonLogIfNeededSync handle mocked non-regular fstatSync and ELOOP errors', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-unit-daemon-log-mock-');

  // 1. openDaemonLogFdSync rejects non-regular fstatSync and closes fd
  {
    const port = 4330;
    const realFstat = fs.fstatSync;
    const mockFstat = t.mock.method(fs, 'fstatSync', (fd) => {
      const st = realFstat(fd);
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        isFile: () => false
      });
    });
    try {
      assert.throws(
        () => openDaemonLogFdSync(port, { meshDir, maxBytes: 1024 }),
        (err) => err instanceof SecurityError && /Non-regular file/.test(err.message)
      );
    } finally {
      mockFstat.mock.restore();
    }
  }

  // 2. openDaemonLogFdSync translates ELOOP from fs.openSync into SecurityError
  {
    const port = 4331;
    const mockOpen = t.mock.method(fs, 'openSync', () => {
      const err = new Error('too many symbolic links');
      err.code = 'ELOOP';
      throw err;
    });
    try {
      assert.throws(
        () => openDaemonLogFdSync(port, { meshDir, maxBytes: 1024 }),
        (err) => err instanceof SecurityError && /Symlink rejected/.test(err.message)
      );
    } finally {
      mockOpen.mock.restore();
    }
  }

  // 3. rotateDaemonLogIfNeededSync (inPlace: true) translates ELOOP during readTrailingBytesSync
  {
    const logPath = getDaemonLogPath(4332, meshDir);
    fs.writeFileSync(logPath, 'B'.repeat(128), { mode: 0o600 });
    const mockOpen = t.mock.method(fs, 'openSync', () => {
      const err = new Error('too many symbolic links');
      err.code = 'ELOOP';
      throw err;
    });
    try {
      assert.throws(
        () => rotateDaemonLogIfNeededSync(logPath, { meshDir, maxBytes: 32, inPlace: true }),
        (err) => err instanceof SecurityError && /Symlink rejected during daemon log read/.test(err.message)
      );
    } finally {
      mockOpen.mock.restore();
    }
  }

  // 4. rotateDaemonLogIfNeededSync (inPlace: true) translates ELOOP during copyTruncateDaemonLogSync open for truncate
  if (!IS_WIN) {
    const logPath = getDaemonLogPath(4333, meshDir);
    fs.writeFileSync(logPath, 'C'.repeat(128), { mode: 0o600 });
    const realOpen = fs.openSync;
    let calls = 0;
    const mockOpen = t.mock.method(fs, 'openSync', (p, flags, mode) => {
      calls += 1;
      if (p === logPath && calls >= 2 && (flags & fs.constants.O_WRONLY)) {
        const err = new Error('too many symbolic links');
        err.code = 'ELOOP';
        throw err;
      }
      return realOpen(p, flags, mode);
    });
    try {
      assert.throws(
        () => rotateDaemonLogIfNeededSync(logPath, { meshDir, maxBytes: 32, inPlace: true }),
        (err) => err instanceof SecurityError && /Symlink rejected during daemon log truncate/.test(err.message)
      );
    } finally {
      mockOpen.mock.restore();
    }
  }

  // 5. rotateDaemonLogIfNeededSync (inPlace: true) rejects non-regular fstatSync in readTrailingBytesSync
  {
    const logPath = getDaemonLogPath(4334, meshDir);
    fs.writeFileSync(logPath, 'D'.repeat(128), { mode: 0o600 });
    const realFstat = fs.fstatSync;
    const mockFstat = t.mock.method(fs, 'fstatSync', (fd) => {
      const st = realFstat(fd);
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        isFile: () => false
      });
    });
    try {
      assert.throws(
        () => rotateDaemonLogIfNeededSync(logPath, { meshDir, maxBytes: 32, inPlace: true }),
        (err) => err instanceof SecurityError && /Non-regular file/.test(err.message)
      );
    } finally {
      mockFstat.mock.restore();
    }
  }

  // 6. rotateDaemonLogIfNeededSync rejects symlink when lstatSync reports isSymbolicLink
  {
    const logPath = getDaemonLogPath(4335, meshDir);
    fs.writeFileSync(logPath, 'E'.repeat(128), { mode: 0o600 });
    const realLstat = fs.lstatSync;
    let count = 0;
    const mockLstat = t.mock.method(fs, 'lstatSync', (p) => {
      const st = realLstat(p);
      if (p === logPath) {
        count += 1;
        // Let assertNoSymlinkPathSync pass on the first check, then simulate TOCTOU symlink on lstatSync
        if (count >= 2) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            isSymbolicLink: () => true
          });
        }
      }
      return st;
    });
    try {
      assert.throws(
        () => rotateDaemonLogIfNeededSync(logPath, { meshDir, maxBytes: 32, inPlace: true }),
        (err) => err instanceof SecurityError && /Symlink rejected/.test(err.message)
      );
    } finally {
      mockLstat.mock.restore();
    }
  }
});

test('readDaemonLogTailSync handles bounded tail reads, offset resets, empty/missing files, symlinks, and directories', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-unit-daemon-log-tail-');
  const logPath = getDaemonLogPath(4340, meshDir);

  // Missing file -> ''
  assert.strictEqual(readDaemonLogTailSync(logPath, { meshDir }), '');

  // Empty file -> ''
  fs.writeFileSync(logPath, '', { mode: 0o600 });
  assert.strictEqual(readDaemonLogTailSync(logPath, { meshDir }), '');

  // Bounded tail read & fromOffset
  fs.writeFileSync(logPath, 'line1\nline2\nline3\n', { mode: 0o600 });
  assert.strictEqual(readDaemonLogTailSync(logPath, { meshDir, maxBytes: 6 }), 'line3');
  assert.strictEqual(readDaemonLogTailSync(logPath, { meshDir, fromOffset: 6 }), 'line2\nline3');

  // Offset reset when file shrank below fromOffset (e.g. after rotation)
  assert.strictEqual(readDaemonLogTailSync(logPath, { meshDir, fromOffset: 9999 }), 'line1\nline2\nline3');

  // fromOffset equal to exact size -> ''
  const exactSize = fs.statSync(logPath).size;
  assert.strictEqual(readDaemonLogTailSync(logPath, { meshDir, fromOffset: exactSize }), '');

  // Non-regular file (directory) -> ''
  const dirPath = getDaemonLogPath(4341, meshDir);
  fs.mkdirSync(dirPath, { recursive: true });
  assert.strictEqual(readDaemonLogTailSync(dirPath, { meshDir }), '');

  // Symlink -> ''
  const outsideFile = path.join(root, 'outside-tail.log');
  fs.writeFileSync(outsideFile, 'secret-content', 'utf8');
  const symlinkPath = getDaemonLogPath(4342, meshDir);
  if (createSymlinkOrSkip(t, outsideFile, symlinkPath)) {
    assert.strictEqual(readDaemonLogTailSync(symlinkPath, { meshDir }), '');
  }
});

test('isProcessZombie returns false for invalid/nonexistent/live PIDs and detects mocked Z state on Linux', (t) => {
  for (const badPid of [0, -1, 1.5, '123', null, undefined, NaN]) {
    assert.strictEqual(isProcessZombie(badPid), false);
  }
  assert.strictEqual(isProcessZombie(99999999), false);
  assert.strictEqual(isProcessZombie(process.pid), false);

  if (process.platform === 'linux') {
    const realReadFileSync = fs.readFileSync;
    const mockRead = t.mock.method(fs, 'readFileSync', (p, enc) => {
      if (p === '/proc/424242/stat') {
        return '424242 (node) Z 1 424242 424242 0 -1';
      }
      if (p === '/proc/424243/stat') {
        return 'malformed-without-paren';
      }
      return realReadFileSync(p, enc);
    });
    try {
      assert.strictEqual(isProcessZombie(424242), true);
      assert.strictEqual(isProcessZombie(424243), false);
    } finally {
      mockRead.mock.restore();
    }
  }
});
