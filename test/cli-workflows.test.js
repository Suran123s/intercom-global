// test/cli-workflows.test.js - In-process CLI workflow tests with isolated mesh state and stubbed HTTP/IPC servers
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'intercom.js');

const {
  run,
  runDoctor,
  parseArgs,
  showHelp,
  probeBrokerIpc,
  startFileMeshWatcher
} = require('../src/cli');
const { getBrokerConnectTarget } = require('../src/config');
const { writeMessage } = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const { enqueueDlq } = require('../src/core/dlq');
const { IntercomDaemon } = require('../src/core/daemon');
const { metrics } = require('../src/core/metrics');
const {
  withIsolatedMeshEnv,
  getFreePort,
  listenEphemeral,
  closeServer,
  waitForCondition
} = require('./helpers/isolated-env');

function captureConsole(t) {
  const logs = [];
  const errors = [];
  const origLog = console.log;
  const origError = console.error;
  const origExitCode = process.exitCode;

  console.log = (...args) => {
    logs.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
  };
  console.error = (...args) => {
    errors.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
  };

  t.after(() => {
    console.log = origLog;
    console.error = origError;
    process.exitCode = origExitCode;
  });

  return {
    logs,
    errors,
    reset() {
      logs.length = 0;
      errors.length = 0;
      process.exitCode = undefined;
    },
    out() {
      return logs.join('\n');
    },
    err() {
      return errors.join('\n');
    }
  };
}

async function runWatchAndStop(argv, waitUntil) {
  const beforeSigint = new Set(process.listeners('SIGINT'));
  const promise = run(argv);
  await waitUntil();
  const added = process.listeners('SIGINT').filter((fn) => !beforeSigint.has(fn));
  assert.ok(added.length > 0, 'Expected watch to register a SIGINT handler');
  for (const fn of added) {
    fn();
  }
  await promise;
}

test('parseArgs, showHelp, help/unknown commands, and non-TTY tui rejection', async (t) => {
  const cap = captureConsole(t);

  const parsed = parseArgs([
    'send', 'agent-a', 'hello',
    '--from=op', '--dry-run=false', '--json=0', '--force=no', '--unlink=true',
    '--quiet', '-f=1', '-q', '-n', '5', '-x'
  ]);
  assert.deepStrictEqual(parsed._, ['send', 'agent-a', 'hello']);
  assert.strictEqual(parsed.flags.from, 'op');
  assert.strictEqual(parsed.flags['dry-run'], false);
  assert.strictEqual(parsed.flags.json, false);
  assert.strictEqual(parsed.flags.force, false);
  assert.strictEqual(parsed.flags.unlink, true);
  assert.strictEqual(parsed.flags.quiet, true);
  assert.strictEqual(parsed.flags.f, true);
  assert.strictEqual(parsed.flags.q, true);
  assert.strictEqual(parsed.flags.n, '5');
  assert.strictEqual(parsed.flags.x, true);

  showHelp();
  assert.match(cap.out(), /INTERCOM GLOBAL - UNIVERSAL CROSS-IDE MULTI-AGENT CLI/);

  cap.reset();
  await run([]);
  assert.match(cap.out(), /USAGE:/);

  cap.reset();
  await run(['help']);
  assert.match(cap.out(), /intercom doctor/);

  cap.reset();
  await run(['--help']);
  assert.match(cap.out(), /intercom handoff/);

  cap.reset();
  await run(['does-not-exist']);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /Unknown command/);

  // Non-TTY tui rejection
  const origOutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
  t.after(() => {
    if (origOutTty) Object.defineProperty(process.stdout, 'isTTY', origOutTty);
    else delete process.stdout.isTTY;
  });
  cap.reset();
  await run(['tui']);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /requires an interactive TTY/);
});

test('send (Fast-Path HTTP stub and Safe-Path fallback), read, check, clear, and ack', async (t) => {
  const cap = captureConsole(t);
  const freePort = await getFreePort();
  withIsolatedMeshEnv(t, 'cli-send-', { port: freePort });

  // Missing args
  await run(['send']);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /Recipient agent is required/);

  cap.reset();
  await run(['send', 'worker-a']);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /Message content is required/);

  // Safe-Path fallback when daemon is offline
  cap.reset();
  await run(['send', 'worker-a', 'disk message', '--from', 'lead', '--priority', 'high']);
  assert.match(cap.out(), /Written to Safe-Path File-Mesh/);

  // read, check, ack (archive & unlink & not found), clear
  cap.reset();
  await run(['read']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['read', 'worker-a']);
  const readMsgs = JSON.parse(cap.out());
  assert.strictEqual(readMsgs.length, 1);
  assert.strictEqual(readMsgs[0].message, 'disk message');
  const firstId = readMsgs[0].id;

  cap.reset();
  await run(['check']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['check', 'worker-a']);
  const checked = JSON.parse(cap.out());
  assert.strictEqual(checked.length, 1);
  assert.strictEqual(checked[0].read, true);

  cap.reset();
  await run(['ack']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['ack', 'worker-a', firstId]);
  assert.match(cap.out(), /acknowledged for agent "worker-a" \(archived\)/);

  cap.reset();
  await run(['ack', 'worker-a', 'missing-id']);
  assert.match(cap.out(), /not found in inbox/);

  // Send another and ack with --unlink
  cap.reset();
  await run(['send', 'worker-a', 'second msg']);
  cap.reset();
  await run(['read', 'worker-a']);
  const secondId = JSON.parse(cap.out())[0].id;
  cap.reset();
  await run(['ack', 'worker-a', secondId, '--unlink']);
  assert.match(cap.out(), /\(unlinked\)/);

  cap.reset();
  await run(['clear']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['clear', 'worker-a']);
  assert.match(cap.out(), /Cleared inbox/);

  // Fast-Path HTTP stub
  const receivedBodies = [];
  const stubServer = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/intercom/send') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        receivedBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'FAST_PATH_SSE' }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const stubPort = await listenEphemeral(stubServer);
  t.after(() => closeServer(stubServer));
  process.env.INTERCOM_PORT = String(stubPort);

  cap.reset();
  await run(['send', 'worker-b', 'fast msg', '--correlation-id', 'corr-1', '--parent-id', 'parent-1']);
  assert.match(cap.out(), /Dispatched via FAST_PATH_SSE/);
  assert.strictEqual(receivedBodies.length, 1);
  assert.strictEqual(receivedBodies[0].recipient, 'worker-b');
});

test('watch covers validation, --json mode, Fast-Path SSE stream, non-200 fallback, offline fallback, and startFileMeshWatcher', async (t) => {
  const cap = captureConsole(t);
  const offlinePort = await getFreePort();
  const { meshDir } = withIsolatedMeshEnv(t, 'cli-watch-', { port: offlinePort });

  // Validation errors
  await run(['watch']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['watch', 'w-agent', '--timeout', '-1']);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /Invalid --timeout/);

  cap.reset();
  await run(['watch', 'w-agent', '--timeout']);
  assert.strictEqual(process.exitCode, 1);

  // --json mode with pre-seeded message
  const seedEnv = MessageEnvelope.create({
    sender: 'tester',
    recipient: 'w-json',
    type: 'task_dispatch',
    payload: { message: 'hello json watch' }
  });
  await writeMessage('w-json', seedEnv, { meshDir });
  cap.reset();
  await run(['watch', 'w-json', '--json', '--timeout', '1']);
  const jsonOut = JSON.parse(cap.out());
  assert.strictEqual(jsonOut.length, 1);
  assert.strictEqual(jsonOut[0].message, 'hello json watch');

  // Fast-Path SSE stream against stub HTTP server (valid JSON, ping skip, raw data, then stream end -> fallback)
  let sseMode = 'stream';
  const sseServer = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/api/intercom/events')) {
      if (sseMode === 'error503') {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Service Unavailable');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(': keepalive comment\n\n');
      res.write('event: ping\ndata: {"ok":true}\n\n');
      res.write(
        'event: message\ndata: ' + JSON.stringify({
          id: 'sse-1',
          sender: 'alpha',
          recipient: 'w-sse',
          type: 'task_dispatch',
          priority: 'HIGH',
          correlationId: 'c-1',
          parentId: 'p-1',
          payload: { message: 'live sse event' }
        }) + '\n\n'
      );
      res.write('data: raw-non-json-payload\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const ssePort = await listenEphemeral(sseServer);
  t.after(() => closeServer(sseServer));
  process.env.INTERCOM_PORT = String(ssePort);

  cap.reset();
  await runWatchAndStop(['watch', 'w-sse'], () =>
    waitForCondition(() => cap.out().includes('Falling back to Safe-Path File-Mesh'), {
      label: 'SSE stream end fallback'
    })
  );
  assert.match(cap.out(), /Connected to Fast-Path SSE stream/);
  assert.match(cap.out(), /live sse event/);
  assert.match(cap.out(), /\[RAW\]: raw-non-json-payload/);
  assert.match(cap.out(), /CORRELATION: c-1/);
  assert.match(cap.out(), /PARENT: p-1/);

  // Non-200 HTTP response triggers fallback
  sseMode = 'error503';
  cap.reset();
  await runWatchAndStop(['watch', 'w-503'], () =>
    waitForCondition(() => cap.out().includes('Daemon returned HTTP 503'), {
      label: 'HTTP 503 fallback'
    })
  );

  // Offline daemon triggers fallback
  process.env.INTERCOM_PORT = String(offlinePort);
  cap.reset();
  await runWatchAndStop(['watch', 'w-offline'], () =>
    waitForCondition(() => cap.out().includes('Daemon offline'), {
      label: 'offline daemon fallback'
    })
  );

  // Direct startFileMeshWatcher with AbortController
  cap.reset();
  const ac = new AbortController();
  const watchPromise = startFileMeshWatcher('w-file', { signal: ac.signal });
  const fileMsg = MessageEnvelope.create({
    sender: 'disk-sender',
    recipient: 'w-file',
    type: 'task_dispatch',
    payload: { message: 'file mesh delivery' }
  });
  await writeMessage('w-file', fileMsg, { meshDir });
  await waitForCondition(() => cap.out().includes('file mesh delivery'), {
    label: 'startFileMeshWatcher prints file message'
  });
  ac.abort();
  await watchPromise;
});

test('daemon covers status (online/offline), start (already running), stop (offline), run (foreground), and unknown subcommand', async (t) => {
  const cap = captureConsole(t);
  const offlinePort = await getFreePort();
  withIsolatedMeshEnv(t, 'cli-daemon-', { port: offlinePort });

  // Offline status & stop
  await run(['daemon', 'status', '--port', String(offlinePort)]);
  assert.match(cap.out(), /\[DAEMON OFFLINE\]/);

  cap.reset();
  await run(['daemon', 'stop', '--port', String(offlinePort)]);
  assert.match(cap.out(), /No running daemon found/);

  cap.reset();
  await run(['daemon', 'bogus', '--port', String(offlinePort)]);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /Unknown daemon command/);

  // Online stub daemon for status and start (already running)
  const stubDaemon = http.createServer((req, res) => {
    if (req.url === '/api/intercom/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ONLINE', pid: 99999, uptime: 42.5, version: '2.0.0' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const stubPort = await listenEphemeral(stubDaemon);
  t.after(() => closeServer(stubDaemon));

  cap.reset();
  await run(['daemon', 'status', '--port', String(stubPort)]);
  assert.match(cap.out(), /\[DAEMON ONLINE\]/);
  assert.match(cap.out(), /PID\s*:\s*99999/);

  cap.reset();
  await run(['daemon', 'start', '--port', String(stubPort)]);
  assert.match(cap.out(), /Daemon is already running/);

  // Foreground daemon run + clean shutdown via its SIGTERM listener
  const runPort = await getFreePort();
  cap.reset();
  const beforeSigterm = new Set(process.listeners('SIGTERM'));
  const daemonPromise = run(['daemon', 'run', '--port', String(runPort)]);
  await waitForCondition(() => cap.out().includes('[DAEMON ONLINE]'), {
    label: 'foreground daemon online'
  });
  const addedSigterm = process.listeners('SIGTERM').filter((fn) => !beforeSigterm.has(fn));
  assert.ok(addedSigterm.length > 0);
  for (const fn of addedSigterm) {
    fn();
  }
  await daemonPromise;
});

test('daemon stop CLI handles port conflicts, recycled PIDs, surviving SIGTERM-trapping daemons, stale PIDs, and normal stop', async (t) => {
  const cap = captureConsole(t);
  const { root, meshDir } = withIsolatedMeshEnv(t, 'cli-daemon-stop-hardening-');
  const childProcess = require('child_process');
  const binFile = path.join(__dirname, '..', 'bin', 'intercom.js');
  const { startDaemon } = require('../src/core/daemon-manager');

  const waitReady = (child) => new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for READY (got: ${out})`)), 2000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.includes('READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Child exited early (code=${code}, signal=${signal})`));
    });
  });

  // 1. Port conflict: non-Intercom HTTP server in child process receives zero Authorization headers and CLI exits 1
  const reqLogFile = path.join(root, 'cli-blocker-reqs.jsonl');
  const blockerPort = await new Promise((resolve, reject) => {
    const srvScript = `
      const http = require('http');
      const fs = require('fs');
      const logFile = process.argv[1];
      const server = http.createServer((req, res) => {
        fs.appendFileSync(logFile, JSON.stringify({ url: req.url, authorization: req.headers.authorization || null }) + '\\n', 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('other app');
      });
      server.listen(0, '127.0.0.1', () => process.stdout.write('PORT:' + server.address().port + '\\n'));
    `;
    const srvChild = childProcess.spawn(process.execPath, ['-e', srvScript, reqLogFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    t.after(() => { try { process.kill(srvChild.pid, 'SIGKILL'); } catch {} });
    let out = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for blocker server (got: ${out})`)), 3000);
    srvChild.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const m = /PORT:(\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
  });
  fs.writeFileSync(path.join(meshDir, 'daemon.token'), 'shared-default-secret', 'utf8');

  cap.reset();
  process.exitCode = 0;
  await run(['daemon', 'stop', '--port', String(blockerPort)]);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /Port conflict/i);
  const blockerReqs = fs.existsSync(reqLogFile)
    ? fs.readFileSync(reqLogFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
    : [];
  assert.ok(blockerReqs.length >= 1, 'Expected health probe to hit blocker server');
  for (const r of blockerReqs) {
    assert.strictEqual(r.authorization, null);
    assert.notStrictEqual(r.url, '/api/intercom/shutdown');
  }

  // 2. Stale dead PID file: cleaned up, prints not running, exitCode 0
  const stalePort = await getFreePort();
  const stalePortPid = path.join(meshDir, `daemon.${stalePort}.pid`);
  const defaultPid = path.join(meshDir, 'daemon.pid');
  fs.writeFileSync(stalePortPid, JSON.stringify({ pid: 999999, port: stalePort }), 'utf8');
  fs.writeFileSync(defaultPid, JSON.stringify({ pid: 999999, port: stalePort }), 'utf8');

  cap.reset();
  process.exitCode = 0;
  await run(['daemon', 'stop', '--port', String(stalePort)]);
  assert.strictEqual(process.exitCode, 0);
  assert.match(cap.out(), /No running daemon found/);
  assert.strictEqual(fs.existsSync(stalePortPid), false);
  assert.strictEqual(fs.existsSync(defaultPid), false);

  // 3. Recycled / non-Intercom live PID: CLI exits 1 and leaves process alive
  const recycledPort = await getFreePort();
  const dummy = childProcess.spawn(process.execPath, ['-e', "console.log('READY'); setInterval(() => {}, 1000);"], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  t.after(() => { try { process.kill(dummy.pid, 'SIGKILL'); } catch {} });
  await waitReady(dummy);
  fs.writeFileSync(path.join(meshDir, `daemon.${recycledPort}.pid`), JSON.stringify({ pid: dummy.pid, port: recycledPort }), 'utf8');

  cap.reset();
  process.exitCode = 0;
  await run(['daemon', 'stop', '--port', String(recycledPort)]);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /unverified process/i);
  assert.doesNotThrow(() => process.kill(dummy.pid, 0));

  // 4. Surviving SIGTERM-trapping wedged Intercom daemon: preserves PID files and exits 1
  if (process.platform !== 'win32') {
    const stuckPort = await getFreePort();
    const preload = path.join(root, `cli-stuck-${stuckPort}.js`);
    fs.writeFileSync(
      preload,
      `
        const Module = require('module');
        const origLoad = Module._load;
        Module._load = function(request, parent, isMain) {
          if (request === '../src/cli') return { run: () => {} };
          return origLoad.apply(this, arguments);
        };
        process.on('SIGTERM', () => {});
        console.log('READY');
        setInterval(() => {}, 1000);
      `,
      'utf8'
    );
    const stuckChild = childProcess.spawn(process.execPath, ['-r', preload, binFile, '__daemon_run', `--port=${stuckPort}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    t.after(() => { try { process.kill(stuckChild.pid, 'SIGKILL'); } catch {} });
    await waitReady(stuckChild);

    const stuckPortPid = path.join(meshDir, `daemon.${stuckPort}.pid`);
    fs.writeFileSync(stuckPortPid, JSON.stringify({ pid: stuckChild.pid, port: stuckPort }), 'utf8');
    fs.writeFileSync(defaultPid, JSON.stringify({ pid: stuckChild.pid, port: stuckPort }), 'utf8');

    cap.reset();
    process.exitCode = 0;
    await run(['daemon', 'stop', '--port', String(stuckPort)]);
    assert.strictEqual(process.exitCode, 1);
    assert.match(cap.err(), /did not exit/i);
    assert.strictEqual(fs.existsSync(stuckPortPid), true, 'port PID file must remain intact');
    assert.strictEqual(fs.existsSync(defaultPid), true, 'default PID file must remain intact');
    assert.doesNotThrow(() => process.kill(stuckChild.pid, 0));
  }

  // 5. Normal live daemon shutdown via CLI
  const livePort = await getFreePort();
  const started = startDaemon(livePort);
  assert.strictEqual(started.status, 'started');
  t.after(() => { try { process.kill(started.pid, 'SIGKILL'); } catch {} });

  cap.reset();
  process.exitCode = 0;
  await run(['daemon', 'stop', '--port', String(livePort)]);
  assert.strictEqual(process.exitCode, 0);
  assert.match(cap.out(), /Daemon stopped successfully/);
});

test('register, interrupt, compact, peers (online & offline), and metrics (text & json)', async (t) => {
  const cap = captureConsole(t);
  const offlinePort = await getFreePort();
  const { meshDir } = withIsolatedMeshEnv(t, 'cli-ops-', { port: offlinePort });

  // register
  await run(['register']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['register', 'worker-reg', '--ide', 'cursor', '--role', 'reviewer', '--capabilities', 'lint,test', '--pid', String(process.pid)]);
  assert.match(cap.out(), /\[REGISTRY SUCCESS\]/);
  assert.match(cap.out(), /"ide": "cursor"/);

  // interrupt
  cap.reset();
  await run(['interrupt']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['interrupt', 'worker-reg', '--reason', 'pivot immediately', '--mode', 'mesh']);
  assert.match(cap.out(), /\[INTERRUPT RESULT\]/);

  // compact
  cap.reset();
  await run(['compact', '--temp-ttl', '-5']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['compact', '--dry-run', '--no-empty', '--temp-ttl', '5000']);
  assert.match(cap.out(), /\[DRY RUN\]/);
  assert.match(cap.out(), /Compaction complete/);

  cap.reset();
  await run(['compact', 'worker-reg']);
  assert.match(cap.out(), /Compaction complete/);

  // peers offline (with registered agent + mailbox)
  cap.reset();
  await run(['peers']);
  assert.match(cap.out(), /No live Fast-Path SSE streams connected/);
  assert.match(cap.out(), /worker-reg/);

  // peers online with stub HTTP daemon
  const peersServer = http.createServer((req, res) => {
    if (req.url === '/api/intercom/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ONLINE', pid: process.pid, uptime: 10, version: '2.0.0' }));
      return;
    }
    if (req.url === '/api/intercom/peers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ connectedPeers: ['sse-peer-1'] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const peersPort = await listenEphemeral(peersServer);
  t.after(() => closeServer(peersServer));
  process.env.INTERCOM_PORT = String(peersPort);

  cap.reset();
  await run(['peers']);
  assert.match(cap.out(), /sse-peer-1 \(Online on Fast-Path SSE\)/);

  // metrics (--json and Prometheus text)
  cap.reset();
  await run(['metrics', '--json']);
  const metricsJson = JSON.parse(cap.out());
  assert.ok(metricsJson && typeof metricsJson === 'object');
  assert.ok(metricsJson.mailboxCounts && typeof metricsJson.mailboxCounts === 'object');

  cap.reset();
  await run(['metrics']);
  assert.match(cap.out(), /intercom_/);
  assert.ok(fs.existsSync(meshDir));
});

test('jules subcommands cover check, dispatch (file/inline/fallback), list, pull, release, prune, and errors', async (t) => {
  const cap = captureConsole(t);
  const { root } = withIsolatedMeshEnv(t, 'cli-jules-');

  // check text & json
  await run(['jules', 'check', '--dry-run']);
  assert.match(cap.out(), /GOOGLE JULES ENVIRONMENT & QUOTA CHECK/);

  cap.reset();
  await run(['jules', 'check', '--dry-run', '--json', '--sync']);
  const checkJson = JSON.parse(cap.out());
  assert.strictEqual(checkJson.env.installed, true);
  assert.strictEqual(checkJson.syncRemote, true);

  // dispatch missing spec
  cap.reset();
  await run(['jules', 'dispatch']);
  assert.strictEqual(process.exitCode, 1);

  // dispatch from JSON spec file (heavy scope -> dispatches to Jules)
  const specFile = path.join(root, 'jules-spec.json');
  fs.writeFileSync(specFile, JSON.stringify({
    targetFiles: ['src/cli.js'],
    locModifications: 400,
    summary: 'Add comprehensive CLI tests',
    symptomContext: 'Low line coverage in CLI workflows',
    acceptanceCriteria: ['All tests pass with >= 75% coverage'],
    testCommand: 'npm test',
    boundaries: ['Only test files and minimal exports']
  }), 'utf8');

  cap.reset();
  await run(['jules', 'dispatch', specFile, '--dry-run']);
  assert.match(cap.out(), /\[JULES DISPATCH SUCCESS\]/);
  const matchId = cap.out().match(/Session ID:\s*(s_[a-zA-Z0-9_-]+)/);
  assert.ok(matchId, 'Expected dispatched session ID');
  const sessionId = matchId[1];

  // dispatch from inline JSON string (small scope -> fallback activated)
  cap.reset();
  await run(['jules', 'dispatch', JSON.stringify({
    targetFiles: ['src/index.js'],
    summary: 'Inline spec',
    symptomContext: 'Context',
    acceptanceCriteria: ['Pass'],
    testCommand: 'npm test',
    boundaries: ['Minimal']
  }), '--dry-run']);
  assert.match(cap.out(), /\[JULES FALLBACK ACTIVATED\]/);

  // dispatch from plain file path fallback (non-existent path triggers string fallback)
  cap.reset();
  await run(['jules', 'dispatch', 'virtual-target.js', '--dry-run', '--summary', 'Quick overhaul']);
  assert.match(cap.out(), /\[JULES (DISPATCH SUCCESS|FALLBACK ACTIVATED)\]/);

  // list / status (text & json & sync)
  cap.reset();
  await run(['jules', 'list', '--dry-run', '--sync']);
  assert.match(cap.out(), /GOOGLE JULES REMOTE SESSIONS/);

  cap.reset();
  await run(['jules', 'status', '--dry-run', '--json']);
  const listJson = JSON.parse(cap.out());
  assert.ok(Array.isArray(listJson) && listJson.length > 0);

  // pull (missing id, preview, --apply)
  cap.reset();
  await run(['jules', 'pull']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['jules', 'pull', sessionId, '--dry-run']);
  assert.match(cap.out(), /\[JULES PULL SUCCESS\]/);
  assert.match(cap.out(), /diff --git/);

  cap.reset();
  await run(['jules', 'pull', sessionId, '--dry-run', '--apply']);
  assert.match(cap.out(), /Applied: true/);

  // release (missing id, text & json)
  cap.reset();
  await run(['jules', 'release']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['jules', 'release', sessionId]);
  assert.match(cap.out(), /\[JULES RELEASE\]/);

  cap.reset();
  await run(['jules', 'release', sessionId, '--json']);
  assert.strictEqual(JSON.parse(cap.out()).sessionId, sessionId);

  // prune (text & json)
  cap.reset();
  await run(['jules', 'prune']);
  assert.match(cap.out(), /\[JULES PRUNE\]/);

  cap.reset();
  await run(['jules', 'prune', '--json']);
  assert.strictEqual(typeof JSON.parse(cap.out()).prunedCount, 'number');

  // unknown jules subcommand
  cap.reset();
  await run(['jules', 'unknown-sub']);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /Unknown jules command/);
});

test('governance subcommands cover check, verify-action (compliant and violation), and errors', async (t) => {
  const cap = captureConsole(t);
  withIsolatedMeshEnv(t, 'cli-gov-');

  await run(['governance', 'check']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['governance', 'check', 'worker-gov']);
  assert.match(cap.out(), /GOVERNANCE USAGE CARD: worker-gov/);

  cap.reset();
  await run(['governance', 'verify-action', 'worker-gov']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['governance', 'verify-action', 'worker-gov', 'send_message']);
  assert.match(cap.out(), /\[GOVERNANCE VERIFIED\]/);

  // Zero-Kill Protocol violation caught by top-level CLI error handler
  cap.reset();
  await run(['governance', 'verify-action', 'worker-gov', 'kill']);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /FATAL CLI ERROR/);

  cap.reset();
  await run(['governance', 'unknown-sub']);
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.err(), /Unknown governance command/);
});

test('dlq and channel subcommands cover list, show, clear, send, read, and errors', async (t) => {
  const cap = captureConsole(t);
  withIsolatedMeshEnv(t, 'cli-dlq-chan-');

  // DLQ empty
  await run(['dlq', 'list']);
  assert.match(cap.out(), /DLQ is clean/);

  // Seed DLQ entries
  const d1 = enqueueDlq({ id: 'dlq-1', to: 'agent-x', from: 'op', message: 'failed msg 1' }, 'timeout');
  enqueueDlq({ id: 'dlq-2', to: 'agent-y', from: 'op', message: 'failed msg 2' }, 'locked');

  cap.reset();
  await run(['dlq', 'list', '--limit', '1']);
  assert.match(cap.out(), /showing 1 of 2 items/);

  cap.reset();
  await run(['dlq', 'list', '--json']);
  assert.strictEqual(JSON.parse(cap.out()).length, 2);

  cap.reset();
  await run(['dlq', 'show']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['dlq', 'show', 'nonexistent']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['dlq', 'show', d1.id]);
  assert.match(cap.out(), /DEAD LETTER QUEUE MESSAGE DETAILS/);

  cap.reset();
  await run(['dlq', 'show', d1.id, '--json']);
  assert.strictEqual(JSON.parse(cap.out()).id, d1.id);

  cap.reset();
  await run(['dlq', 'clear']);
  assert.match(cap.out(), /Dead Letter Queue cleared/);

  cap.reset();
  await run(['dlq', 'invalid']);
  assert.strictEqual(process.exitCode, 1);

  // Channel empty -> send -> list -> read -> unknown
  cap.reset();
  await run(['channel', 'list']);
  assert.match(cap.out(), /No active channels found/);

  cap.reset();
  await run(['channel', 'send', '#ops']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['channel', 'send', '#ops', 'deploying v2', '--from', 'ci']);
  assert.match(cap.out(), /\[CHANNEL PUBLISHED\]/);

  cap.reset();
  await run(['channel', 'send', '#ops', 'done', '--json']);
  assert.strictEqual(JSON.parse(cap.out()).channel, '#ops');

  cap.reset();
  await run(['channel', 'list']);
  assert.match(cap.out(), /#ops/);

  cap.reset();
  await run(['channel', 'list', '--json']);
  assert.ok(JSON.parse(cap.out()).length >= 1);

  cap.reset();
  await run(['channel', 'read']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['channel', 'read', '#empty-chan']);
  assert.match(cap.out(), /Empty channel/);

  cap.reset();
  await run(['channel', 'read', '#ops', '--limit', '2']);
  assert.match(cap.out(), /deploying v2/);

  cap.reset();
  await run(['channel', 'read', '#ops', '--json']);
  assert.strictEqual(JSON.parse(cap.out()).length, 2);

  cap.reset();
  await run(['channel', 'bogus']);
  assert.strictEqual(process.exitCode, 1);
});

test('handoff subcommands cover init, accept, complete, reject, status, json output, and validation errors', async (t) => {
  const cap = captureConsole(t);
  withIsolatedMeshEnv(t, 'cli-handoff-');

  // init errors
  await run(['handoff', 'init']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['handoff', 'init', 'worker-h', 'task-1', '{}', '--timeout', '-5']);
  assert.strictEqual(process.exitCode, 1);

  // init -> accept -> complete -> status (text & json)
  cap.reset();
  await run(['handoff', 'init', 'worker-h', 'task-1', '{"step":1}', '--from', 'coord', '--timeout', '60', '--json']);
  const ticket1 = JSON.parse(cap.out());
  assert.ok(ticket1.handoffId);

  // accept validation errors
  cap.reset();
  await run(['handoff', 'accept']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['handoff', 'accept', 'missing-ticket']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['handoff', 'accept', ticket1.handoffId, '--metadata']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['handoff', 'accept', ticket1.handoffId, '--metadata', '{bad-json']);
  assert.strictEqual(process.exitCode, 1);

  // accept valid
  cap.reset();
  await run(['handoff', 'accept', ticket1.handoffId, '--agent', 'worker-h', '--metadata', '{"ready":true}']);
  assert.match(cap.out(), /\[HANDOFF ACCEPTED\]/);

  // complete errors & valid
  cap.reset();
  await run(['handoff', 'complete']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['handoff', 'complete', 'missing-ticket']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['handoff', 'complete', ticket1.handoffId, '{"ok":true}', '--from', 'coord']);
  assert.match(cap.out(), /\[HANDOFF COMPLETED\]/);

  // status text & json & errors
  cap.reset();
  await run(['handoff', 'status']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['handoff', 'status', 'missing-ticket']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['handoff', 'status', ticket1.handoffId]);
  assert.match(cap.out(), /HANDOFF TICKET:/);
  assert.match(cap.out(), /Confirmed:/);
  assert.match(cap.out(), /Completed:/);

  cap.reset();
  await run(['handoff', 'status', ticket1.handoffId, '--json']);
  assert.strictEqual(JSON.parse(cap.out()).status, 'COMPLETED');

  // Second ticket: init (plain string payload, text mode) -> reject (text & json) -> status
  cap.reset();
  await run(['handoff', 'init', 'worker-h2', 'task-2', 'plain context string', '--from', 'coord']);
  assert.match(cap.out(), /\[HANDOFF INITIATED\]/);
  const matchT2 = cap.out().match(/Ticket:\s*(\S+)/);
  assert.ok(matchT2);
  const t2Id = matchT2[1];

  cap.reset();
  await run(['handoff', 'reject']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['handoff', 'reject', 'missing-ticket']);
  assert.strictEqual(process.exitCode, 1);

  cap.reset();
  await run(['handoff', 'reject', t2Id, 'overloaded', '--agent', 'worker-h2']);
  assert.match(cap.out(), /\[HANDOFF REJECTED\]/);

  cap.reset();
  await run(['handoff', 'status', t2Id]);
  assert.match(cap.out(), /Rejected\s*:\s*overloaded/);

  cap.reset();
  await run(['handoff', 'unknown-sub']);
  assert.strictEqual(process.exitCode, 1);
});

test('probeBrokerIpc covers online TCP, online Unix socket, offline target, and timeout', async (t) => {
  // Online TCP
  const tcpSrv = net.createServer((s) => s.end());
  await new Promise((resolve) => tcpSrv.listen(0, '127.0.0.1', resolve));
  const { port } = tcpSrv.address();
  t.after(() => new Promise((resolve) => tcpSrv.close(() => resolve())));

  const tcpRes = await probeBrokerIpc({ host: '127.0.0.1', port }, 500);
  assert.deepStrictEqual(tcpRes, { online: true, reason: null });

  // Offline TCP
  const closedPort = await getFreePort();
  const offlineRes = await probeBrokerIpc({ host: '127.0.0.1', port: closedPort }, 300);
  assert.strictEqual(offlineRes.online, false);
  assert.ok(offlineRes.reason);

  // Online Unix socket (POSIX)
  if (process.platform !== 'win32') {
    const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-probe-'));
    const sockPath = path.join(sockDir, 'b.sock');
    const unixSrv = net.createServer((s) => s.end());
    await new Promise((resolve) => unixSrv.listen(sockPath, resolve));
    t.after(async () => {
      await new Promise((resolve) => unixSrv.close(() => resolve()));
      try { fs.rmSync(sockDir, { recursive: true, force: true }); } catch {}
    });

    const unixRes = await probeBrokerIpc(sockPath, 500);
    assert.deepStrictEqual(unixRes, { online: true, reason: null });
  }
});

test('runDoctor covers DEGRADED (offline daemon, active lock, DLQ) and HEALTHY (online stub daemon + broker + jules)', async (t) => {
  const cap = captureConsole(t);
  const offlinePort = await getFreePort();
  const { meshDir } = withIsolatedMeshEnv(t, 'cli-doctor-', { port: offlinePort });

  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-doc-pi-'));
  const intercomDir = path.join(agentDir, 'intercom');
  fs.mkdirSync(intercomDir, { recursive: true });
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevTransport = process.env.PI_INTERCOM_TRANSPORT;
  const prevPath = process.env.PATH;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  if (process.platform === 'win32') {
    process.env.PI_INTERCOM_TRANSPORT = 'tcp';
  }
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevTransport === undefined) delete process.env.PI_INTERCOM_TRANSPORT;
    else process.env.PI_INTERCOM_TRANSPORT = prevTransport;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    try { fs.rmSync(agentDir, { recursive: true, force: true }); } catch {}
  });

  // 1. DEGRADED state: offline daemon, offline broker, active lock, DLQ entry
  const locksDir = path.join(meshDir, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });
  fs.writeFileSync(path.join(locksDir, 'stale.lock'), 'locked', 'utf8');
  enqueueDlq({ id: 'doc-dlq-1', to: 'agent-z', from: 'op', message: 'fail' }, 'err');

  await run(['doctor']);
  assert.match(cap.out(), /Result: DEGRADED/);
  assert.match(cap.out(), /1 active locks/);
  assert.match(cap.out(), /1 failed messages/);

  // 2. HEALTHY state: remove lock & DLQ, start stub HTTP daemon + stub broker + register agent + fake jules
  fs.unlinkSync(path.join(locksDir, 'stale.lock'));
  const dlqDir = path.join(meshDir, 'dlq');
  for (const f of fs.readdirSync(dlqDir)) {
    fs.unlinkSync(path.join(dlqDir, f));
  }

  await run(['register', 'doc-agent', '--ide', 'vscode', '--role', 'worker', '--pid', String(process.pid)]);

  const stubDaemon = http.createServer((req, res) => {
    if (req.url === '/api/intercom/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ONLINE', pid: process.pid, uptime: 120, version: '2.0.0' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const daemonPort = await listenEphemeral(stubDaemon);
  t.after(() => closeServer(stubDaemon));
  process.env.INTERCOM_PORT = String(daemonPort);

  const brokerSrv = net.createServer((s) => s.end());
  if (process.platform === 'win32') {
    await new Promise((resolve) => brokerSrv.listen(0, '127.0.0.1', resolve));
    fs.writeFileSync(
      path.join(intercomDir, 'broker.port.json'),
      JSON.stringify({ host: '127.0.0.1', port: brokerSrv.address().port }),
      'utf8'
    );
  } else {
    const sockPath = getBrokerConnectTarget();
    try { fs.unlinkSync(sockPath); } catch {}
    await new Promise((resolve) => brokerSrv.listen(sockPath, resolve));
  }
  t.after(() => new Promise((resolve) => brokerSrv.close(() => resolve())));

  // Fake jules binary on PATH
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-doc-bin-'));
  t.after(() => { try { fs.rmSync(binDir, { recursive: true, force: true }); } catch {} });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'jules.cmd'), '@echo off\r\necho jules 2.0.0\r\n', 'utf8');
  } else {
    const julesBin = path.join(binDir, 'jules');
    fs.writeFileSync(julesBin, `#!${process.execPath}\nconsole.log('jules 2.0.0');\n`, { mode: 0o755 });
    fs.chmodSync(julesBin, 0o755);
  }
  process.env.PATH = `${binDir}${path.delimiter}${prevPath || ''}`;

  cap.reset();
  await runDoctor();
  assert.match(cap.out(), /Result: HEALTHY/);
  assert.match(cap.out(), /Pi Broker IPC\s*:\s*ONLINE/);
  assert.match(cap.out(), /Google Jules CLI\s*:\s*DETECTED \(jules 2\.0\.0\)/);
  assert.match(cap.out(), /doc-agent/);

  const { runDoctorDiagnostics } = require('../src/core/doctor');
  const sharedHealthy = await runDoctorDiagnostics({ port: daemonPort, meshDir });
  assert.strictEqual(sharedHealthy.status, 'HEALTHY');
  assert.strictEqual(sharedHealthy.services.intercomDaemon.status, 'ONLINE');
  assert.strictEqual(sharedHealthy.storage.writable, true);
  assert.strictEqual(sharedHealthy.storage.securityOk, true);
  assert.strictEqual(sharedHealthy.activeLocks, 0);
  assert.strictEqual(sharedHealthy.dlqCount, 0);
  assert.strictEqual(sharedHealthy.dlqPoisonCount, 0);
});

test('bin/intercom.js metrics queries live daemon in a separate process and falls back cleanly when offline', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'cli-metrics-live-');
  metrics.invalidateGaugeCache();
  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  let sseReq = null;
  let daemonStopped = false;
  t.after(async () => {
    if (sseReq) {
      try { sseReq.destroy(); } catch {}
      sseReq = null;
    }
    if (!daemonStopped) {
      await daemon.stop();
      daemonStopped = true;
    }
    metrics.invalidateGaugeCache();
  });

  // Connect an active SSE client so intercom_sse_clients_active >= 1 and fast-path delivery triggers
  await new Promise((resolve, reject) => {
    sseReq = http.request({
      hostname: '127.0.0.1',
      port: daemon.port,
      path: '/api/intercom/events?agent=cli-metrics-sse-peer',
      method: 'GET',
      headers: { Authorization: `Bearer ${daemon.authToken}` }
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Expected SSE 200, got ${res.statusCode}`));
        return;
      }
      res.once('data', () => resolve());
    });
    sseReq.on('error', reject);
    sseReq.end();
  });

  // Send a message through the daemon so counters, fast-queue, and delivery latency histogram increment
  const sendRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.authToken}`
    },
    body: JSON.stringify({
      from: 'cli-metrics-sender',
      to: 'cli-metrics-sse-peer',
      type: 'task_dispatch',
      priority: 'HIGH',
      message: 'Live cross-process telemetry check'
    })
  });
  assert.strictEqual(sendRes.status, 200);

  // Build isolated child env without INTERCOM_API_TOKEN so CLI exercises token-file auth
  const childEnv = {
    ...process.env,
    INTERCOM_MESH_DIR: meshDir,
    INTERCOM_PORT: String(daemon.port),
    INTERCOM_ENABLE_LIVE_SYNC: '0'
  };
  delete childEnv.INTERCOM_API_TOKEN;

  // 1. Live daemon Prometheus text from a separate CLI process
  const liveText = await execFileAsync(process.execPath, [CLI_BIN, 'metrics'], { env: childEnv, timeout: 10000 });
  assert.strictEqual(liveText.stderr.trim(), '', 'Live Prometheus output should not emit fallback notice on stderr');
  assert.match(liveText.stdout, /intercom_messages_sent_total\{[^}]*recipient="cli-metrics-sse-peer"[^}]*\}\s+[1-9]\d*/);
  assert.match(liveText.stdout, /intercom_sse_clients_active\s+[1-9]\d*/);
  assert.match(liveText.stdout, /intercom_delivery_latency_ms_count\{[^}]*\}\s+[1-9]\d*/);

  // 2. Live daemon JSON snapshot from a separate CLI process
  const liveJsonRun = await execFileAsync(process.execPath, [CLI_BIN, 'metrics', '--json'], { env: childEnv, timeout: 10000 });
  assert.strictEqual(liveJsonRun.stderr.trim(), '');
  const liveJson = JSON.parse(liveJsonRun.stdout);
  assert.strictEqual(liveJson.daemonRunning, true);
  assert.strictEqual(liveJson.source, 'daemon');
  assert.ok(liveJson.mailboxCounts && typeof liveJson.mailboxCounts === 'object');
  assert.ok(liveJson.mailboxCounts['cli-metrics-sse-peer'] >= 1);
  assert.ok(
    Array.isArray(liveJson.counters) &&
    liveJson.counters.some((c) => c.name === 'intercom_messages_sent_total' && c.labels?.recipient === 'cli-metrics-sse-peer' && c.value >= 1),
    'Expected live sent message counter in JSON snapshot'
  );
  assert.ok(
    Array.isArray(liveJson.gauges) &&
    liveJson.gauges.some((g) => g.name === 'intercom_sse_clients_active' && g.value >= 1),
    'Expected active SSE client gauge in JSON snapshot'
  );
  assert.ok(
    Array.isArray(liveJson.histograms) &&
    liveJson.histograms.some((h) => h.name === 'intercom_delivery_latency_ms' && h.count >= 1),
    'Expected delivery latency histogram observation in JSON snapshot'
  );
  assert.strictEqual(liveJson.process?.pid, process.pid);

  // 3. Stop daemon and verify offline fallback in both --json and Prometheus modes
  if (sseReq) {
    sseReq.destroy();
    sseReq = null;
  }
  await daemon.stop();
  daemonStopped = true;

  const offlineJsonRun = await execFileAsync(process.execPath, [CLI_BIN, 'metrics', '--json'], { env: childEnv, timeout: 10000 });
  const offlineJson = JSON.parse(offlineJsonRun.stdout);
  assert.strictEqual(offlineJson.daemonRunning, false);
  assert.strictEqual(offlineJson.source, 'local-fallback');
  assert.strictEqual(typeof offlineJson.activeMailboxes, 'number');
  assert.ok(offlineJson.mailboxCounts && typeof offlineJson.mailboxCounts === 'object');
  assert.ok(offlineJson.mailboxCounts['cli-metrics-sse-peer'] >= 1);
  assert.strictEqual(typeof offlineJson.dlqCount, 'number');
  assert.strictEqual(typeof offlineJson.dlqPoisonCount, 'number');
  assert.strictEqual(typeof offlineJson.activeLocks, 'number');

  const offlineTextRun = await execFileAsync(process.execPath, [CLI_BIN, 'metrics'], { env: childEnv, timeout: 10000 });
  assert.match(offlineTextRun.stdout, /# HELP intercom_messages_total/);
  assert.match(offlineTextRun.stdout, /intercom_mailboxes_total\s+[1-9]\d*/);
  assert.match(offlineTextRun.stderr, /local filesystem fallback/i);
});

test('runDoctor hardens meshDir to 0o700, tightens existing 0o755, and rejects symlink or file targets', async (t) => {
  const cap = captureConsole(t);
  const offlinePort = await getFreePort();
  const prevMeshDir = process.env.INTERCOM_MESH_DIR;
  const prevPort = process.env.INTERCOM_PORT;
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-doctor-harden-'));
  process.env.INTERCOM_PORT = String(offlinePort);
  t.after(() => {
    if (prevMeshDir === undefined) delete process.env.INTERCOM_MESH_DIR;
    else process.env.INTERCOM_MESH_DIR = prevMeshDir;
    if (prevPort === undefined) delete process.env.INTERCOM_PORT;
    else process.env.INTERCOM_PORT = prevPort;
    try { fs.rmSync(sandboxRoot, { recursive: true, force: true }); } catch {}
  });

  // 1. Fresh meshDir creation enforces 0o700 on POSIX
  const freshMeshDir = path.join(sandboxRoot, 'fresh-mesh');
  process.env.INTERCOM_MESH_DIR = freshMeshDir;
  cap.reset();
  await runDoctor();
  assert.ok(fs.existsSync(freshMeshDir));
  assert.match(cap.out(), /Mesh Storage Permissions\s*:\s*READ\/WRITE OK/);
  if (process.platform !== 'win32') {
    const mode = fs.statSync(freshMeshDir).mode & 0o777;
    assert.strictEqual(mode, 0o700, `Expected fresh meshDir mode 0o700, got 0o${mode.toString(8)}`);
  }

  // 2. Existing 0o755 meshDir is tightened to 0o700 on POSIX
  const looseMeshDir = path.join(sandboxRoot, 'loose-mesh');
  fs.mkdirSync(looseMeshDir, { mode: 0o755 });
  if (process.platform !== 'win32') {
    fs.chmodSync(looseMeshDir, 0o755);
    assert.strictEqual(fs.statSync(looseMeshDir).mode & 0o777, 0o755);
  }
  process.env.INTERCOM_MESH_DIR = looseMeshDir;
  cap.reset();
  await runDoctor();
  assert.match(cap.out(), /Mesh Storage Permissions\s*:\s*READ\/WRITE OK/);
  if (process.platform !== 'win32') {
    const tightenedMode = fs.statSync(looseMeshDir).mode & 0o777;
    assert.strictEqual(tightenedMode, 0o700, `Expected tightened meshDir mode 0o700, got 0o${tightenedMode.toString(8)}`);
  }

  // 3. Symlinked meshDir is rejected with SecurityError, traversal is skipped, and exitCode = 1
  const realTarget = path.join(sandboxRoot, 'real-target');
  fs.mkdirSync(path.join(realTarget, 'locks'), { recursive: true });
  fs.mkdirSync(path.join(realTarget, 'dlq'), { recursive: true });
  fs.writeFileSync(path.join(realTarget, 'locks', 'canary.lock'), 'locked', 'utf8');
  fs.writeFileSync(path.join(realTarget, 'dlq', 'canary.json'), '{}', 'utf8');
  const symlinkMeshDir = path.join(sandboxRoot, 'symlink-mesh');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(realTarget, symlinkMeshDir, 'dir');
    symlinkCreated = true;
  } catch (err) {
    if (process.platform !== 'win32' || (err.code !== 'EPERM' && err.code !== 'EACCES')) {
      throw err;
    }
  }
  if (symlinkCreated) {
    process.env.INTERCOM_MESH_DIR = symlinkMeshDir;
    cap.reset();
    await runDoctor();
    assert.strictEqual(process.exitCode, 1);
    assert.match(cap.out(), /Mesh Storage Permissions\s*:\s*REJECTED \(SECURITY:/);
    assert.match(cap.out(), /Registry Active Agents\s*:\s*SKIPPED \(unsafe mesh directory rejected\)/);
    assert.match(cap.out(), /Inbox Queues\s*:\s*SKIPPED \(unsafe mesh directory rejected\)/);
    assert.match(cap.out(), /CAS Locks\s*:\s*SKIPPED \(unsafe mesh directory rejected\)/);
    assert.match(cap.out(), /Dead Letter Queue \(DLQ\)\s*:\s*SKIPPED \(unsafe mesh directory rejected\)/);
    assert.doesNotMatch(cap.out(), /1 active locks/);
    assert.doesNotMatch(cap.out(), /1 failed messages/);
    assert.match(cap.out(), /Result: UNHEALTHY - .*security check failed/);
  }

  // 4. Regular file at meshDir reports UNAVAILABLE / READ-ONLY and UNHEALTHY
  const fileMeshPath = path.join(sandboxRoot, 'not-a-dir');
  fs.writeFileSync(fileMeshPath, 'blocking file', 'utf8');
  process.env.INTERCOM_MESH_DIR = fileMeshPath;
  cap.reset();
  await runDoctor();
  assert.strictEqual(process.exitCode, 1);
  assert.match(cap.out(), /Mesh Storage Permissions\s*:\s*UNAVAILABLE \/ READ-ONLY/);
  assert.match(cap.out(), /Result: UNHEALTHY - .*mesh directory not writable/);
});
