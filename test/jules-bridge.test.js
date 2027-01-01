// test/jules-bridge.test.js - Unit & subprocess integration tests for src/bridges/jules-bridge.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  checkJulesEnvironment,
  newSession,
  listSessions,
  normalizeSessionStatus,
  parseSessionListOutput,
  listRepos,
  pullSession,
  teleportSession,
  validateSessionId,
  resolveCommandInvocation,
  execFileAsync
} = require('../src/bridges/jules-bridge');

const FAKE_JULES_SCRIPT = `
const fs = require('fs');
const args = process.argv.slice(2);
const mode = process.env.FAKE_JULES_MODE || 'ok';

if (args[0] === '--version') {
  if (mode === 'version-fail') {
    process.stderr.write('jules binary broken\\n');
    process.exit(1);
  }
  process.stdout.write('jules-cli 2.4.1\\n');
  process.exit(0);
}

if (args[0] === 'remote' && args[1] === 'list' && args[2] === '--repo') {
  if (mode === 'not-logged-in') {
    process.stdout.write('Not logged in. Please login first.\\n');
    process.exit(0);
  }
  if (mode === 'auth-error' || mode === 'repos-fail') {
    process.stderr.write('Authentication token expired\\n');
    process.exit(1);
  }
  process.stdout.write([
    'Connected Repositories:',
    '------------------------',
    'Suran123s/intercom-global',
    'Suran123s/ex-delegate-mcp',
    ''
  ].join('\\n'));
  process.exit(0);
}

if (args[0] === 'new') {
  if (mode === 'new-timeout') {
    setTimeout(() => { process.exit(0); }, 10000);
    return;
  }
  let stdinData = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { stdinData += c; });
  process.stdin.on('end', () => {
    if (mode === 'new-fail') {
      process.stderr.write('Quota exceeded on remote VM\\n');
      process.exit(2);
    }
    if (mode === 'new-unparseable') {
      process.stdout.write('Task accepted without an identifier\\n');
      process.exit(0);
    }
    if (process.env.FAKE_JULES_CAPTURE_FILE) {
      fs.writeFileSync(
        process.env.FAKE_JULES_CAPTURE_FILE,
        JSON.stringify({ args, stdin: stdinData }),
        'utf8'
      );
    }
    process.stdout.write('Created session: s_live_98765\\n');
    process.exit(0);
  });
  return;
}

if (args[0] === 'remote' && args[1] === 'list' && args[2] === '--session') {
  if (mode === 'list-timeout') {
    setTimeout(() => { process.exit(0); }, 10000);
    return;
  }
  if (mode === 'list-fail') {
    process.stderr.write('Service unavailable\\n');
    process.exit(1);
  }
  if (mode === 'list-unparseable') {
    process.stdout.write('ID | STATUS\\n---\\n===\\nNo sessions found\\n');
    process.exit(0);
  }
  process.stdout.write([
    'ID               STATUS      TITLE',
    '--------------------------------------',
    '======================================',
    's_done_1         COMPLETED   Fix parser',
    's_plan_2         PLANNING    Draft spec',
    's_exec_3         RUNNING     Build module',
    's_test_4         TESTING     Run unit tests',
    's_queue_5        QUEUED      Pending job',
    's_fail_6         ERROR       Broken build',
    's_cancel_7       CANCELED    User aborted',
    's_other_8        PENDING_X   Unknown state',
    ''
  ].join('\\n'));
  process.exit(0);
}

if (args[0] === 'remote' && args[1] === 'pull') {
  if (mode === 'pull-fail') {
    process.stderr.write('Patch conflict\\n');
    process.exit(1);
  }
  if (process.env.FAKE_JULES_CAPTURE_FILE) {
    fs.writeFileSync(
      process.env.FAKE_JULES_CAPTURE_FILE,
      JSON.stringify({ args }),
      'utf8'
    );
  }
  process.stdout.write('diff --git a/file.js b/file.js\\n-a\\n+b\\n');
  process.exit(0);
}

if (args[0] === 'teleport') {
  if (mode === 'teleport-fail') {
    process.stderr.write('Branch not found\\n');
    process.exit(1);
  }
  if (process.env.FAKE_JULES_CAPTURE_FILE) {
    fs.writeFileSync(
      process.env.FAKE_JULES_CAPTURE_FILE,
      JSON.stringify({ args }),
      'utf8'
    );
  }
  process.stdout.write('Teleported\\n');
  process.exit(0);
}

process.stderr.write('Unknown fake jules args: ' + args.join(' ') + '\\n');
process.exit(1);
`;

const FAKE_GIT_FAIL_SCRIPT = `
process.stderr.write('fatal: not a git repository\\n');
process.exit(128);
`;

function createFakeBinDir(t, { includeJules = true, fakeGitFail = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jules-bridge-test-'));
  const prevPath = process.env.PATH;
  const prevDryRun = process.env.JULES_DRY_RUN;
  const prevMode = process.env.FAKE_JULES_MODE;
  const prevCapture = process.env.FAKE_JULES_CAPTURE_FILE;

  const installFakeBin = (name, jsBody) => {
    const scriptPath = path.join(dir, `${name}-impl.js`);
    fs.writeFileSync(scriptPath, jsBody, 'utf8');
    if (process.platform === 'win32') {
      const cmdPath = path.join(dir, `${name}.cmd`);
      fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    } else {
      const binPath = path.join(dir, name);
      fs.writeFileSync(binPath, `#!${process.execPath}\n${jsBody}`, { encoding: 'utf8', mode: 0o755 });
      fs.chmodSync(binPath, 0o755);
    }
  };

  if (includeJules) {
    installFakeBin('jules', FAKE_JULES_SCRIPT);
  }
  if (fakeGitFail) {
    installFakeBin('git', FAKE_GIT_FAIL_SCRIPT);
  }

  delete process.env.JULES_DRY_RUN;
  delete process.env.FAKE_JULES_MODE;
  delete process.env.FAKE_JULES_CAPTURE_FILE;
  process.env.PATH = includeJules || fakeGitFail
    ? `${dir}${path.delimiter}${prevPath || ''}`
    : dir;

  t.after(() => {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;

    if (prevDryRun === undefined) delete process.env.JULES_DRY_RUN;
    else process.env.JULES_DRY_RUN = prevDryRun;

    if (prevMode === undefined) delete process.env.FAKE_JULES_MODE;
    else process.env.FAKE_JULES_MODE = prevMode;

    if (prevCapture === undefined) delete process.env.FAKE_JULES_CAPTURE_FILE;
    else process.env.FAKE_JULES_CAPTURE_FILE = prevCapture;

    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  });

  return dir;
}

function withSimulatedPlatform(t, platformValue) {
  const originalDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: platformValue,
    configurable: true
  });
  t.after(() => {
    Object.defineProperty(process, 'platform', originalDesc);
  });
}

test('resolveCommandInvocation handles POSIX passthrough, Windows .cmd/.bat/.exe shims, and metacharacter rejection', async (t) => {
  // 1. POSIX passthrough
  {
    const origDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      const inv = resolveCommandInvocation('jules', ['--version', 'arg&ok']);
      assert.deepStrictEqual(inv, { file: 'jules', args: ['--version', 'arg&ok'] });
    } finally {
      Object.defineProperty(process, 'platform', origDesc);
    }
  }

  // 2. Simulated Windows .cmd / .bat / .exe resolution and metacharacter rejection
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jules-win-shim-'));
  const prevPath = process.env.PATH;
  const prevComSpec = process.env.ComSpec;
  t.after(() => {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevComSpec === undefined) delete process.env.ComSpec;
    else process.env.ComSpec = prevComSpec;
    try {
      fs.rmSync(shimDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  });

  const cmdShim = path.join(shimDir, 'jules.cmd');
  const batShim = path.join(shimDir, 'helper.bat');
  const exeBin = path.join(shimDir, 'tool.exe');
  fs.writeFileSync(cmdShim, '@echo off\r\n', 'utf8');
  fs.writeFileSync(batShim, '@echo off\r\n', 'utf8');
  fs.writeFileSync(exeBin, 'MZ', 'utf8');

  process.env.PATH = shimDir;
  process.env.ComSpec = 'C:\\Windows\\System32\\cmd.exe';
  withSimulatedPlatform(t, 'win32');

  // Resolves .cmd via PATH lookup
  const cmdInv = resolveCommandInvocation('jules', ['remote', 'list']);
  assert.strictEqual(cmdInv.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepStrictEqual(cmdInv.args, ['/d', '/c', cmdShim, 'remote', 'list']);

  // Resolves explicit .bat extension
  const batInv = resolveCommandInvocation('helper.bat', ['--flag']);
  assert.strictEqual(batInv.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepStrictEqual(batInv.args, ['/d', '/c', batShim, '--flag']);

  // Resolves path with separator directly
  const sepInv = resolveCommandInvocation(path.join(shimDir, 'jules'), ['new']);
  assert.strictEqual(sepInv.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepStrictEqual(sepInv.args, ['/d', '/c', cmdShim, 'new']);

  // Resolves .exe directly without cmd.exe wrapper
  const exeInv = resolveCommandInvocation('tool', ['--ok']);
  assert.deepStrictEqual(exeInv, { file: exeBin, args: ['--ok'] });

  // Unresolved command falls back to original command string
  const missingInv = resolveCommandInvocation('nonexistent-cli', ['--help']);
  assert.deepStrictEqual(missingInv, { file: 'nonexistent-cli', args: ['--help'] });

  // Rejects command metacharacters and non-string args for .cmd/.bat shims
  const unsafeArgs = ['a&whoami', 'a|b', 'a<b', 'a>b', 'a^b', '%PATH%', '!VAR!', '"quoted"', 'a\rb', 'a\nb', 'a\0b', 123];
  for (const bad of unsafeArgs) {
    assert.throws(
      () => resolveCommandInvocation('jules', ['safe', bad]),
      /Unsafe CLI argument rejected for Windows shim execution/
    );
  }

  // execFileAsync rejects synchronously caught resolveCommandInvocation errors
  await assert.rejects(
    () => execFileAsync('jules', ['bad&arg']),
    /Unsafe CLI argument rejected for Windows shim execution/
  );
});

test('execFileAsync executes live binary, returns stdout/stderr, and rejects on failure or timeout', async (t) => {
  createFakeBinDir(t, { includeJules: true });

  const ok = await execFileAsync('jules', ['--version'], { timeout: 3000 });
  assert.match(ok.stdout, /jules-cli 2\.4\.1/);

  process.env.FAKE_JULES_MODE = 'version-fail';
  await assert.rejects(() => execFileAsync('jules', ['--version'], { timeout: 3000 }));
});

test('checkJulesEnvironment covers dry-run, healthy live binary, not-logged-in, auth failure, git failure, and missing binary', async (t) => {
  // Dry run
  const dry = await checkJulesEnvironment({ dryRun: true });
  assert.strictEqual(dry.installed, true);
  assert.strictEqual(dry.authenticated, true);
  assert.strictEqual(dry.inGitRepo, true);
  assert.strictEqual(dry.details.dryRun, true);

  // Live healthy
  createFakeBinDir(t, { includeJules: true });
  const healthy = await checkJulesEnvironment();
  assert.strictEqual(healthy.installed, true);
  assert.strictEqual(healthy.version, 'jules-cli 2.4.1');
  assert.strictEqual(healthy.inGitRepo, true);
  assert.strictEqual(healthy.authenticated, true);

  // Live not logged in
  process.env.FAKE_JULES_MODE = 'not-logged-in';
  const unauth = await checkJulesEnvironment();
  assert.strictEqual(unauth.installed, true);
  assert.strictEqual(unauth.authenticated, false);
  assert.match(unauth.details.authError, /Not logged in/i);

  // Live auth command non-zero exit
  process.env.FAKE_JULES_MODE = 'auth-error';
  const authErr = await checkJulesEnvironment();
  assert.strictEqual(authErr.installed, true);
  assert.strictEqual(authErr.authenticated, false);
  assert.ok(authErr.details.authError);
});

test('checkJulesEnvironment handles git failure and missing jules executable', async (t) => {
  createFakeBinDir(t, { includeJules: true, fakeGitFail: true });
  const noGit = await checkJulesEnvironment();
  assert.strictEqual(noGit.installed, true);
  assert.strictEqual(noGit.inGitRepo, false);
  assert.ok(noGit.details.gitError);

  createFakeBinDir(t, { includeJules: false });
  const missing = await checkJulesEnvironment();
  assert.strictEqual(missing.installed, false);
  assert.strictEqual(missing.authenticated, false);
  assert.ok(missing.details.installError);
});

test('newSession covers validation, dry-run, live dispatch with stdin/flags, non-zero exit, unparseable output, timeout, and spawn error', async (t) => {
  await assert.rejects(() => newSession(''), /Task prompt is required/);
  await assert.rejects(() => newSession('valid prompt', { repo: 'bad repo!@#' }), /Invalid repository identifier/);

  const dry = await newSession('dry task', { repo: 'owner/repo', dryRun: true });
  assert.match(dry.sessionId, /^s_mock_/);
  assert.strictEqual(dry.dryRun, true);

  const dir = createFakeBinDir(t, { includeJules: true });
  const captureFile = path.join(dir, 'capture.json');
  process.env.FAKE_JULES_CAPTURE_FILE = captureFile;

  const live = await newSession('  Refactor bridge tests  ', { repo: 'Suran123s/intercom-global', parallel: 2.9 });
  assert.strictEqual(live.sessionId, 's_live_98765');
  assert.strictEqual(live.status, 'QUEUED');
  assert.strictEqual(live.prompt, 'Refactor bridge tests');
  assert.strictEqual(live.repo, 'Suran123s/intercom-global');

  const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.deepStrictEqual(captured.args, ['new', '--repo', 'Suran123s/intercom-global', '--parallel', '2']);
  assert.strictEqual(captured.stdin, '  Refactor bridge tests  ');

  process.env.FAKE_JULES_MODE = 'new-fail';
  await assert.rejects(() => newSession('fail task'), /jules new failed with code 2.*Quota exceeded/);

  process.env.FAKE_JULES_MODE = 'new-unparseable';
  await assert.rejects(() => newSession('weird output'), /Failed to parse Jules session ID/);

  process.env.FAKE_JULES_MODE = 'new-timeout';
  await assert.rejects(() => newSession('slow task', { timeoutMs: 120 }), /jules new timed out after 120ms/);
});

test('newSession rejects cleanly when jules binary is missing from PATH', async (t) => {
  createFakeBinDir(t, { includeJules: false });
  await assert.rejects(() => newSession('missing binary task'), /Failed to spawn jules CLI/);
});

test('listSessions and parseSessionListOutput cover all statuses, dry-run, unparseable output, non-zero exit, timeout, and spawn error', async (t) => {
  assert.deepStrictEqual(parseSessionListOutput(null), []);
  assert.deepStrictEqual(parseSessionListOutput(''), []);

  const dry = await listSessions({ dryRun: true });
  assert.strictEqual(dry.length, 1);
  assert.strictEqual(dry[0].id, 's_mock_1');

  createFakeBinDir(t, { includeJules: true });
  const sessions = await listSessions();
  assert.strictEqual(sessions.length, 8);
  const byId = Object.fromEntries(sessions.map((s) => [s.id, s.status]));
  assert.deepStrictEqual(byId, {
    s_done_1: 'COMPLETED',
    s_plan_2: 'PLANNING',
    s_exec_3: 'EXECUTING',
    s_test_4: 'TESTING',
    s_queue_5: 'QUEUED',
    s_fail_6: 'FAILED',
    s_cancel_7: 'CANCELLED',
    s_other_8: 'UNKNOWN'
  });

  const parsedInProgress = parseSessionListOutput([
    's_inprog_1       IN_PROGRESS    Working on patch',
    's_future_2       FUTURE_STATE   Unrecognized label'
  ].join('\n'));
  assert.strictEqual(parsedInProgress.length, 2);
  assert.strictEqual(parsedInProgress[0].id, 's_inprog_1');
  assert.strictEqual(parsedInProgress[0].status, 'EXECUTING');
  assert.strictEqual(parsedInProgress[1].id, 's_future_2');
  assert.strictEqual(parsedInProgress[1].status, 'UNKNOWN');

  process.env.FAKE_JULES_MODE = 'list-unparseable';
  const emptyList = await listSessions();
  assert.deepStrictEqual(emptyList, []);

  process.env.FAKE_JULES_MODE = 'list-fail';
  await assert.rejects(() => listSessions(), /jules remote list --session failed \(code 1\)/);

  process.env.FAKE_JULES_MODE = 'list-timeout';
  await assert.rejects(() => listSessions({ timeoutMs: 120 }), /jules remote list --session timed out after 120ms/);
});

test('listSessions rejects when jules binary is missing', async (t) => {
  createFakeBinDir(t, { includeJules: false });
  await assert.rejects(() => listSessions());
});

test('listRepos, pullSession, teleportSession, and validateSessionId cover dry-run, live success, and failure paths', async (t) => {
  assert.throws(() => validateSessionId('', 'pull'), /Session ID required for pull/);
  assert.throws(() => validateSessionId('bad_id', 'pull'), /Invalid Jules session ID/);
  assert.strictEqual(validateSessionId(' s_abc-123 ', 'pull'), 's_abc-123');

  // Dry-run paths
  assert.deepStrictEqual(await listRepos({ dryRun: true }), ['mock-org/intercom-global']);
  const dryPull = await pullSession('s_dry_1', { dryRun: true, apply: true });
  assert.strictEqual(dryPull.applied, true);
  assert.match(dryPull.patch, /diff --git/);
  const dryTeleport = await teleportSession('s_dry_1', { dryRun: true });
  assert.deepStrictEqual(dryTeleport, { sessionId: 's_dry_1', teleported: true });

  // Live paths
  const dir = createFakeBinDir(t, { includeJules: true });
  const captureFile = path.join(dir, 'capture-ops.json');
  process.env.FAKE_JULES_CAPTURE_FILE = captureFile;

  const repos = await listRepos();
  assert.deepStrictEqual(repos, ['Suran123s/intercom-global', 'Suran123s/ex-delegate-mcp']);

  process.env.FAKE_JULES_MODE = 'repos-fail';
  assert.deepStrictEqual(await listRepos(), []);

  process.env.FAKE_JULES_MODE = 'ok';
  const pulled = await pullSession('s_live_98765');
  assert.strictEqual(pulled.sessionId, 's_live_98765');
  assert.strictEqual(pulled.applied, false);
  assert.match(pulled.patch, /diff --git a\/file\.js/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(captureFile, 'utf8')).args, [
    'remote', 'pull', '--session', 's_live_98765'
  ]);

  const applied = await pullSession('s_live_98765', { apply: true });
  assert.strictEqual(applied.applied, true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(captureFile, 'utf8')).args, [
    'remote', 'pull', '--session', 's_live_98765', '--apply'
  ]);

  process.env.FAKE_JULES_MODE = 'pull-fail';
  await assert.rejects(() => pullSession('s_live_98765'));

  process.env.FAKE_JULES_MODE = 'ok';
  const tp = await teleportSession('s_live_98765');
  assert.deepStrictEqual(tp, { sessionId: 's_live_98765', teleported: true });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(captureFile, 'utf8')).args, ['teleport', 's_live_98765']);

  process.env.FAKE_JULES_MODE = 'teleport-fail';
  await assert.rejects(() => teleportSession('s_live_98765'));
});

test('normalizeSessionStatus and parseSessionListOutput enforce column-aware exact status token matching', () => {
  // Exact token normalization
  assert.strictEqual(normalizeSessionStatus('COMPLETED'), 'COMPLETED');
  assert.strictEqual(normalizeSessionStatus('done'), 'COMPLETED');
  assert.strictEqual(normalizeSessionStatus('  running  '), 'EXECUTING');
  assert.strictEqual(normalizeSessionStatus('IN_PROGRESS'), 'EXECUTING');
  assert.strictEqual(normalizeSessionStatus('PLANNING'), 'PLANNING');
  assert.strictEqual(normalizeSessionStatus('TESTING'), 'TESTING');
  assert.strictEqual(normalizeSessionStatus('QUEUED'), 'QUEUED');
  assert.strictEqual(normalizeSessionStatus('ERROR'), 'FAILED');
  assert.strictEqual(normalizeSessionStatus('CANCELED'), 'CANCELLED');
  assert.strictEqual(normalizeSessionStatus('COMPLETED_SOON'), 'UNKNOWN');
  assert.strictEqual(normalizeSessionStatus('owner/done-repo'), 'UNKNOWN');
  assert.strictEqual(normalizeSessionStatus('Fix completed bug'), 'UNKNOWN');
  assert.strictEqual(normalizeSessionStatus('toString'), 'UNKNOWN');
  assert.strictEqual(normalizeSessionStatus(null), 'UNKNOWN');

  // Headered multi-space table with conflicting status words in repo and title
  const headeredMultiSpace = parseSessionListOutput([
    'ID               REPO                     STATUS      TITLE',
    '--------------------------------------------------------------------------',
    's_active_1       owner/done-service       RUNNING     Fix completed cache bug',
    's_active_2       owner/cancelled-jobs     PLANNING    Handle failed retries',
    's_active_3       owner/error-tracker      TESTING     Verify done callback',
    's_failed_4       owner/running-worker     FAILED      Keep running worker alive',
    's_cancel_5       owner/executing-app      CANCELLED   Stop queued pipeline',
    's_unknown_6      owner/done-repo          FUTURE_ST   Already completed locally'
  ].join('\n'));

  assert.deepStrictEqual(
    Object.fromEntries(headeredMultiSpace.map((s) => [s.id, s.status])),
    {
      s_active_1: 'EXECUTING',
      s_active_2: 'PLANNING',
      s_active_3: 'TESTING',
      s_failed_4: 'FAILED',
      s_cancel_5: 'CANCELLED',
      s_unknown_6: 'UNKNOWN'
    }
  );

  // Headered pipe-delimited table using STATE header and outer pipes
  const headeredPipe = parseSessionListOutput([
    '| ID | REPO | STATE | TITLE |',
    '|---|---|---|---|',
    '| s_pipe_1 | owner/done-app | IN_PROGRESS | Mark job completed |',
    '| s_pipe_2 | owner/repo | FAILED | Keep running tests |',
    '| s_pipe_3 | owner/repo | NEW_STATUS | Done |'
  ].join('\n'));

  assert.deepStrictEqual(
    Object.fromEntries(headeredPipe.map((s) => [s.id, s.status])),
    {
      s_pipe_1: 'EXECUTING',
      s_pipe_2: 'FAILED',
      s_pipe_3: 'UNKNOWN'
    }
  );

  // Headered tab-delimited table
  const headeredTab = parseSessionListOutput([
    'ID\tREPO\tSTATUS\tTITLE',
    's_tab_1\towner/cancelled\tQUEUED\tFix failed completed build'
  ].join('\n'));
  assert.strictEqual(headeredTab.length, 1);
  assert.strictEqual(headeredTab[0].status, 'QUEUED');

  // Headerless multi-space and pipe rows
  const headerlessDelimited = parseSessionListOutput([
    's_hl_1   owner/done-repo   RUNNING   Fix completed cache',
    's_hl_2 | owner/failed-repo | PLANNING | Cancelled old job',
    's_hl_3   owner/repo   FUTURE_STATE   Fix done and completed bugs'
  ].join('\n'));
  assert.deepStrictEqual(
    Object.fromEntries(headerlessDelimited.map((s) => [s.id, s.status])),
    {
      s_hl_1: 'EXECUTING',
      s_hl_2: 'PLANNING',
      s_hl_3: 'UNKNOWN'
    }
  );

  // Headerless single-space rows: check only token after ID or after repo token containing '/'
  const headerlessSingleSpace = parseSessionListOutput([
    's_ss_1 EXECUTING owner/done-repo Fix completed and cancelled jobs',
    's_ss_2 owner/done-repo RUNNING Fix completed parser',
    's_ss_3 FAILED owner/repo Keep running worker',
    's_ss_4 FUTURE_STATE owner/repo Fix done bug',
    's_ss_5 owner/done-repo FUTURE_STATE Fix completed bug'
  ].join('\n'));
  assert.deepStrictEqual(
    Object.fromEntries(headerlessSingleSpace.map((s) => [s.id, s.status])),
    {
      s_ss_1: 'EXECUTING',
      s_ss_2: 'EXECUTING',
      s_ss_3: 'FAILED',
      s_ss_4: 'UNKNOWN',
      s_ss_5: 'UNKNOWN'
    }
  );
});

test('jules-bridge execFileAsync, newSession, and listSessions pass sanitized env without NODE_OPTIONS or secrets', async (t) => {
  const childProcess = require('child_process');
  const { EventEmitter } = require('events');
  const origExecFile = childProcess.execFile;
  const origSpawn = childProcess.spawn;

  const saved = {
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    LD_PRELOAD: process.env.LD_PRELOAD,
    INTERCOM_API_TOKEN: process.env.INTERCOM_API_TOKEN,
    DEVIN_API_KEY: process.env.DEVIN_API_KEY
  };
  process.env.NODE_OPTIONS = '--require /tmp/evil.js';
  process.env.LD_PRELOAD = '/tmp/libevil.so';
  process.env.INTERCOM_API_TOKEN = 'admin-secret';
  process.env.DEVIN_API_KEY = 'devin-secret';

  const capturedExecEnvs = [];
  const capturedSpawnEnvs = [];

  childProcess.execFile = (_file, _args, opts, cb) => {
    capturedExecEnvs.push(opts && opts.env);
    cb(null, 'ok\n', '');
  };
  childProcess.spawn = (_file, args, opts) => {
    capturedSpawnEnvs.push(opts && opts.env);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      on() {},
      write() {},
      end() {}
    };
    child.kill = () => {};
    setImmediate(() => {
      if (args.includes('new')) {
        child.stdout.emit('data', Buffer.from('Created session: s_env_check_1\n'));
      } else {
        child.stdout.emit('data', Buffer.from('ID STATUS TITLE\ns_env_check_1 COMPLETED Done\n'));
      }
      child.emit('close', 0);
    });
    return child;
  };

  t.after(() => {
    childProcess.execFile = origExecFile;
    childProcess.spawn = origSpawn;
    delete require.cache[require.resolve('../src/bridges/jules-bridge')];
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  delete require.cache[require.resolve('../src/bridges/jules-bridge')];
  const freshBridge = require('../src/bridges/jules-bridge');

  await freshBridge.execFileAsync('jules', ['--version']);
  const created = await freshBridge.newSession('run env check');
  assert.strictEqual(created.sessionId, 's_env_check_1');
  const listed = await freshBridge.listSessions();
  assert.strictEqual(listed.length, 1);

  assert.strictEqual(capturedExecEnvs.length, 1);
  assert.strictEqual(capturedSpawnEnvs.length, 2);
  for (const envObj of [...capturedExecEnvs, ...capturedSpawnEnvs]) {
    assert.ok(envObj, 'Expected sanitized env object');
    assert.strictEqual(Object.getPrototypeOf(envObj), null);
    assert.strictEqual(envObj.NODE_OPTIONS, undefined);
    assert.strictEqual(envObj.LD_PRELOAD, undefined);
    assert.strictEqual(envObj.INTERCOM_API_TOKEN, undefined);
    assert.strictEqual(envObj.DEVIN_API_KEY, undefined);
  }
});
