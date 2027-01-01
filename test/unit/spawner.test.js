// test/unit/spawner.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const path = require('path');

const {
  spawnAgent,
  getProfiles,
  resolveCommandInvocation
} = require('../../src/controllers/spawner');
const { metrics } = require('../../src/core/metrics');
const {
  withIsolatedMeshEnv,
  listenEphemeral,
  closeServer,
  getFreePort
} = require('../helpers/isolated-env');

let originalConsoleLog;
test.before(() => {
  originalConsoleLog = console.log;
  console.log = () => {};
});
test.after(() => {
  if (originalConsoleLog) {
    console.log = originalConsoleLog;
  }
});

function writeConfig(meshDir, content) {
  const configPath = path.join(path.dirname(meshDir), 'agents.config.json');
  const raw = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  fs.writeFileSync(configPath, raw, { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
  return configPath;
}

function captureStderr() {
  const lines = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, cb) => {
    lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };
  return {
    lines,
    parseRecords() {
      return lines
        .join('')
        .split('\n')
        .filter((l) => l.trim().startsWith('{'))
        .map((l) => JSON.parse(l));
    },
    restore() {
      process.stderr.write = origWrite;
    }
  };
}

function getCounterValue(name, labels) {
  const normalized = metrics._normalizeLabels(labels);
  const key = metrics._seriesKey(name, normalized);
  const entry = metrics.counters.get(key);
  return entry ? entry.value : 0;
}

function createMockChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

test('spawnAgent rejects empty or non-string agent names', async () => {
  for (const bad of ['', '   ', null, undefined, 123]) {
    const res = await spawnAgent(bad);
    assert.equal(res.success, false);
    assert.match(res.error, /non-empty string/i);
  }
});

test('spawnAgent returns alreadyRunning when checkEndpoint is already healthy', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-spawner-running-');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ ok: true }));
  });
  const port = await listenEphemeral(server);
  t.after(() => closeServer(server));

  writeConfig(meshDir, {
    liveagent: {
      name: 'Live Agent',
      command: 'opencode',
      args: ['serve'],
      port,
      checkEndpoint: `http://127.0.0.1:${port}/health`
    }
  });

  const before = getCounterValue('intercom_controller_spawn_total', { profile: 'liveagent', status: 'already_running' });
  const res = await spawnAgent('liveagent');
  assert.equal(res.success, true);
  assert.equal(res.alreadyRunning, true);
  assert.equal(res.port, port);
  const after = getCounterValue('intercom_controller_spawn_total', { profile: 'liveagent', status: 'already_running' });
  assert.equal(after, before + 1);
});

test('spawnAgent validates args against fbCheck.basename when fallback differs from primary', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-spawner-fb-basename-');
  writeConfig(meshDir, {
    nodefallback: {
      name: 'Node Fallback Profile',
      command: 'opencode',
      fallbackCommand: 'node',
      args: ['-e', 'console.log(1)'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    }
  });

  const res = await spawnAgent('nodefallback', { allowedCommands: ['opencode', 'node'] });
  assert.equal(res.success, false);
  assert.match(res.error, /Node\.js flag/i);
});

test('spawnAgent immediate ENOENT fallback returns fallback pid on ready and timeout', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-spawner-imm-fb-');
  const readyServer = http.createServer((req, res) => {
    res.writeHead(200, { Connection: 'close' });
    res.end('ok');
  });
  const readyPort = await listenEphemeral(readyServer);
  const deadPort = await getFreePort();
  t.after(() => closeServer(readyServer));

  writeConfig(meshDir, {
    immready: {
      name: 'Immediate Fallback Ready',
      command: 'opencode.cmd',
      fallbackCommand: 'opencode',
      args: ['serve'],
      port: readyPort,
      checkEndpoint: `http://127.0.0.1:${readyPort}/health`
    },
    immtimeout: {
      name: 'Immediate Fallback Timeout',
      command: 'opencode.cmd',
      fallbackCommand: 'opencode',
      args: ['serve'],
      port: deadPort,
      checkEndpoint: `http://127.0.0.1:${deadPort}/health`
    }
  });

  const origSpawn = cp.spawn;
  t.after(() => { cp.spawn = origSpawn; });

  // Case 1: Immediate ENOENT on primary -> fallback becomes ready -> returns fallback pid
  let spawnCalls = [];
  cp.spawn = (file) => {
    spawnCalls.push(file);
    if (spawnCalls.length === 1) {
      const c = createMockChild(undefined);
      setTimeout(() => {
        const err = new Error('spawn ENOENT');
        err.code = 'ENOENT';
        c.emit('error', err);
      }, 5);
      return c;
    }
    return createMockChild(4242);
  };

  const readyRes = await spawnAgent('immready', { force: true, timeoutMs: 300 });
  assert.equal(readyRes.success, true);
  assert.equal(readyRes.pid, 4242);
  assert.equal(spawnCalls.length, 2);

  // Case 2: Immediate EINVAL on primary -> fallback stays up but endpoint never binds -> returns timedOut with fallback pid
  spawnCalls = [];
  cp.spawn = (file) => {
    spawnCalls.push(file);
    if (spawnCalls.length === 1) {
      const c = createMockChild(undefined);
      setTimeout(() => {
        const err = new Error('spawn EINVAL');
        err.code = 'EINVAL';
        c.emit('error', err);
      }, 5);
      return c;
    }
    return createMockChild(5151);
  };

  const timeoutRes = await spawnAgent('immtimeout', { force: true, timeoutMs: 120 });
  assert.equal(timeoutRes.success, false);
  assert.equal(timeoutRes.timedOut, true);
  assert.equal(timeoutRes.pid, 5151);
  assert.equal(timeoutRes.exitCode, null);
  assert.match(timeoutRes.error, /timed out/i);
  assert.equal(spawnCalls.length, 2);
});

test('spawnAgent async ENOENT fallback updates pid on ready/timeout and never re-spawns on second async ENOENT', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-spawner-async-fb-');
  let endpointReady = false;
  const server = http.createServer((req, res) => {
    if (endpointReady) {
      res.writeHead(200, { Connection: 'close' });
      return res.end('ready');
    }
    res.writeHead(503, { Connection: 'close' });
    res.end('starting');
  });
  const port = await listenEphemeral(server);
  t.after(() => closeServer(server));

  writeConfig(meshDir, {
    asyncfb: {
      name: 'Async Fallback Agent',
      command: 'opencode.cmd',
      fallbackCommand: 'opencode',
      args: ['serve'],
      port,
      checkEndpoint: `http://127.0.0.1:${port}/health`
    }
  });

  const origSpawn = cp.spawn;
  t.after(() => { cp.spawn = origSpawn; });

  // Case 1: Primary emits ENOENT asynchronously AFTER launchChild's 25ms tick; fallback succeeds and endpoint comes up
  let spawnCount = 0;
  endpointReady = false;
  cp.spawn = () => {
    spawnCount++;
    if (spawnCount === 1) {
      const primary = createMockChild(1111);
      setTimeout(() => {
        const err = new Error('delayed ENOENT primary');
        err.code = 'ENOENT';
        primary.emit('error', err);
      }, 60);
      return primary;
    }
    const fallback = createMockChild(2222);
    setTimeout(() => { endpointReady = true; }, 40);
    return fallback;
  };

  const readyRes = await spawnAgent('asyncfb', { force: true, timeoutMs: 1200 });
  assert.equal(readyRes.success, true);
  assert.equal(readyRes.pid, 2222);
  assert.equal(spawnCount, 2);

  // Case 2: Primary emits async ENOENT -> fallback launches -> fallback times out -> returns fallback pid (NOT stale primary pid)
  spawnCount = 0;
  endpointReady = false;
  cp.spawn = () => {
    spawnCount++;
    if (spawnCount === 1) {
      const primary = createMockChild(undefined);
      setTimeout(() => {
        const err = new Error('delayed ENOENT primary');
        err.code = 'ENOENT';
        primary.emit('error', err);
      }, 50);
      return primary;
    }
    return createMockChild(3333);
  };

  const timeoutRes = await spawnAgent('asyncfb', { force: true, timeoutMs: 550 });
  assert.equal(timeoutRes.success, false);
  assert.equal(timeoutRes.timedOut, true);
  assert.equal(timeoutRes.pid, 3333);
  assert.equal(spawnCount, 2);

  // Case 3: Second async ENOENT on fallback child fails immediately without re-spawning (fallbackAttempted guard)
  spawnCount = 0;
  endpointReady = false;
  cp.spawn = () => {
    spawnCount++;
    const c = createMockChild(spawnCount === 1 ? 1001 : 1002);
    setTimeout(() => {
      const err = new Error(`delayed ENOENT #${spawnCount}`);
      err.code = 'ENOENT';
      c.emit('error', err);
    }, 50);
    return c;
  };

  const doubleFailRes = await spawnAgent('asyncfb', { force: true, timeoutMs: 1500 });
  assert.equal(doubleFailRes.success, false);
  assert.match(doubleFailRes.error, /delayed ENOENT/i);
  assert.equal(spawnCount, 2, 'Fallback must be attempted at most once');
});

test('spawnAgent fails with exitCode when child exits early, and succeeds when no checkEndpoint is configured', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-spawner-exit-');
  const deadPort = await getFreePort();
  writeConfig(meshDir, {
    crasher: {
      name: 'Crashing Agent',
      command: 'opencode',
      args: ['serve'],
      port: deadPort,
      checkEndpoint: `http://127.0.0.1:${deadPort}/health`
    },
    noendpoint: {
      name: 'Headless Agent',
      command: 'opencode',
      args: ['serve']
    }
  });

  const origSpawn = cp.spawn;
  t.after(() => { cp.spawn = origSpawn; });

  const stderr = captureStderr();
  t.after(() => stderr.restore());

  // Child exits early with code 1 before endpoint binds
  cp.spawn = () => {
    const child = createMockChild(7777);
    setTimeout(() => child.emit('exit', 1, null), 10);
    return child;
  };

  const beforeExited = getCounterValue('intercom_controller_spawn_total', { profile: 'crasher', status: 'exited_early' });
  const crashRes = await spawnAgent('crasher', { force: true, timeoutMs: 1000 });
  assert.equal(crashRes.success, false);
  assert.equal(crashRes.pid, 7777);
  assert.equal(crashRes.exitCode, 1);
  assert.match(crashRes.error, /exited early/i);
  assert.equal(
    getCounterValue('intercom_controller_spawn_total', { profile: 'crasher', status: 'exited_early' }),
    beforeExited + 1
  );
  assert.ok(stderr.parseRecords().some((r) => r.event === 'spawn_exited_early' && r.subsystem === 'spawner'));

  // Profile with no checkEndpoint succeeds when child stays alive
  cp.spawn = () => createMockChild(8888);
  const okRes = await spawnAgent('noendpoint');
  assert.equal(okRes.success, true);
  assert.equal(okRes.pid, 8888);
});

test('getProfiles logs structured error, increments config error metric, and falls back to DEFAULT_PROFILES on malformed JSON', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-spawner-badjson-');
  writeConfig(meshDir, '{ invalid json !!!');

  const stderr = captureStderr();
  t.after(() => stderr.restore());

  const before = getCounterValue('intercom_controller_config_errors_total', {
    source: 'agents_config',
    reason: 'parse_error'
  });

  const profiles = getProfiles();
  assert.ok(profiles.opencode, 'Should fall back to DEFAULT_PROFILES');
  assert.ok(profiles.hermes, 'Should include default hermes profile');
  assert.equal(
    getCounterValue('intercom_controller_config_errors_total', {
      source: 'agents_config',
      reason: 'parse_error'
    }),
    before + 1
  );

  const records = stderr.parseRecords();
  assert.ok(
    records.some((r) => r.event === 'config_parse_error' && r.subsystem === 'spawner'),
    'Expected structured config_parse_error log on stderr'
  );
});

test('resolveCommandInvocation rejects unsafe batch command names on win32 and passes non-batch commands through', () => {
  assert.throws(
    () => resolveCommandInvocation('evil&cmd.cmd', ['serve'], { platform: 'win32' }),
    /Unsafe batch command rejected/i
  );

  const posix = resolveCommandInvocation('opencode', ['serve', '--port', '4096'], { platform: 'linux' });
  assert.deepEqual(posix, { file: 'opencode', spawnArgs: ['serve', '--port', '4096'] });
});

test('spawnAgent passes a sanitized env without NODE_OPTIONS, loader vars, or control-plane secrets', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-spawner-env-');
  writeConfig(meshDir, {
    envcheck: {
      name: 'Env Check Agent',
      command: 'opencode',
      args: ['serve']
    }
  });

  const saved = {
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    LD_PRELOAD: process.env.LD_PRELOAD,
    INTERCOM_API_TOKEN: process.env.INTERCOM_API_TOKEN,
    DEVIN_API_KEY: process.env.DEVIN_API_KEY,
    PI_INTERCOM_TOKEN: process.env.PI_INTERCOM_TOKEN,
    INTERCOM_CLOUD_WAKE_TOKEN: process.env.INTERCOM_CLOUD_WAKE_TOKEN,
    INTERCOM_MCP_ACL: process.env.INTERCOM_MCP_ACL
  };
  process.env.NODE_OPTIONS = '--require /tmp/evil.js';
  process.env.LD_PRELOAD = '/tmp/libevil.so';
  process.env.INTERCOM_API_TOKEN = 'admin-secret-token';
  process.env.DEVIN_API_KEY = 'devin-secret';
  process.env.PI_INTERCOM_TOKEN = 'pi-secret';
  process.env.INTERCOM_CLOUD_WAKE_TOKEN = 'wake-secret';
  process.env.INTERCOM_MCP_ACL = 'acl-secret';

  const origSpawn = cp.spawn;
  let capturedEnv = null;
  cp.spawn = (_file, _args, opts) => {
    capturedEnv = opts && opts.env;
    return createMockChild(9090);
  };

  t.after(() => {
    cp.spawn = origSpawn;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  const res = await spawnAgent('envcheck');
  assert.equal(res.success, true);
  assert.ok(capturedEnv, 'Expected spawnAgent to pass an explicit env object');
  assert.equal(Object.getPrototypeOf(capturedEnv), null);
  assert.equal(capturedEnv.NODE_OPTIONS, undefined);
  assert.equal(capturedEnv.LD_PRELOAD, undefined);
  assert.equal(capturedEnv.INTERCOM_API_TOKEN, undefined);
  assert.equal(capturedEnv.DEVIN_API_KEY, undefined);
  assert.equal(capturedEnv.PI_INTERCOM_TOKEN, undefined);
  assert.equal(capturedEnv.INTERCOM_CLOUD_WAKE_TOKEN, undefined);
  assert.equal(capturedEnv.INTERCOM_MCP_ACL, undefined);
  assert.equal(capturedEnv.INTERCOM_MESH_DIR, meshDir);
});
