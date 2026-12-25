// test/intercom-wake.test.js - Unit & CLI tests for bin/intercom-wake.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseWakeArgs, printUsage } = require('../bin/intercom-wake');
const { readInbox } = require('../src/core/mesh');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

const WAKE_BIN = path.resolve(__dirname, '..', 'bin', 'intercom-wake.js');

test('parseWakeArgs parses positional arguments, --to/--msg flags, equals syntax, and help flags', () => {
  assert.deepStrictEqual(
    parseWakeArgs(['Keshav', 'Check customer routes']),
    { to: 'Keshav', msg: 'Check customer routes', help: false }
  );

  assert.deepStrictEqual(
    parseWakeArgs(['--to', 'pal', '--msg', 'Run test verification']),
    { to: 'pal', msg: 'Run test verification', help: false }
  );

  assert.deepStrictEqual(
    parseWakeArgs(['--to=pal', '--msg=Run test verification']),
    { to: 'pal', msg: 'Run test verification', help: false }
  );

  assert.deepStrictEqual(
    parseWakeArgs(['--to', 'pal', 'Positional task']),
    { to: 'pal', msg: 'Positional task', help: false }
  );

  assert.deepStrictEqual(
    parseWakeArgs(['--help']),
    { to: null, msg: null, help: true }
  );

  assert.deepStrictEqual(
    parseWakeArgs(['-h']),
    { to: null, msg: null, help: true }
  );

  assert.deepStrictEqual(
    parseWakeArgs([]),
    { to: null, msg: null, help: false }
  );

  assert.deepStrictEqual(
    parseWakeArgs(['--unknown', 'onlyTarget']),
    { to: 'onlyTarget', msg: null, help: false }
  );
});

test('printUsage prints usage banner and examples', (t) => {
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  t.after(() => {
    console.log = origLog;
  });

  printUsage();
  const output = lines.join('\n');
  assert.match(output, /Intercom Auto-Wake Shortcut/);
  assert.match(output, /intercom-wake --to <targetName> --msg "<task>"/);
});

test('intercom-wake CLI exits 0 on --help and 1 on missing arguments', (t) => {
  const { root, env } = withIsolatedMeshEnv(t, 'intercom-wake-cli-help-');
  const cliEnv = { ...env, PI_CODING_AGENT_DIR: path.join(root, 'pi-agent') };

  const helpRes = spawnSync(process.execPath, [WAKE_BIN, '--help'], {
    encoding: 'utf8',
    env: cliEnv,
    timeout: 10000
  });
  assert.strictEqual(helpRes.status, 0);
  assert.match(helpRes.stdout, /Usage:/);

  const missingRes = spawnSync(process.execPath, [WAKE_BIN], {
    encoding: 'utf8',
    env: cliEnv,
    timeout: 10000
  });
  assert.strictEqual(missingRes.status, 1);
  assert.match(missingRes.stdout, /Usage:/);

  const missingMsgRes = spawnSync(process.execPath, [WAKE_BIN, '--to', 'solo-agent'], {
    encoding: 'utf8',
    env: cliEnv,
    timeout: 10000
  });
  assert.strictEqual(missingMsgRes.status, 1);
});

test('intercom-wake CLI dispatches wake message to isolated mailbox and exits 0', (t) => {
  const { root, env } = withIsolatedMeshEnv(t, 'intercom-wake-cli-run-');
  const cliEnv = { ...env, PI_CODING_AGENT_DIR: path.join(root, 'pi-agent') };
  const target = 'wake-cli-target-' + Date.now();

  const res = spawnSync(process.execPath, [WAKE_BIN, '--to', target, '--msg', 'CLI wake payload'], {
    encoding: 'utf8',
    env: cliEnv,
    timeout: 15000
  });
  assert.strictEqual(res.status, 0, `Expected exit 0, stderr=${res.stderr}`);

  const inbox = readInbox(target);
  assert.strictEqual(inbox.length, 1);
  assert.strictEqual(inbox[0].message, 'CLI wake payload');
});
