// test/autowake.test.js
const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const {
  wakePiAgent,
  wakeCliAgent,
  wakeOpenCodeAgent,
  wakeHermesAgent,
  wakeAgent,
  diagnoseMesh
} = require('../src/controllers/autowake');
const piIntercom = require('../src/bridges/pi-intercom');
const { readInbox } = require('../src/core/mesh');
const { IntercomDaemon } = require('../src/core/daemon');
const { withIsolatedMeshEnv, getFreePort, listenEphemeral, closeServer } = require('./helpers/isolated-env');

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

test('wakeCliAgent writes to mailbox with beep and unread status', (t) => {
  withIsolatedMeshEnv(t, 'intercom-autowake-cli-');
  const agent = 'wake-test-' + Date.now();

  wakeCliAgent(agent, 'Direct wake message');

  const inbox = readInbox(agent);
  assert.strictEqual(inbox.length, 1);
  assert.strictEqual(inbox[0].message, 'Direct wake message');
  assert.strictEqual(inbox[0].read, false);
});

test('wakeCliAgent sanitizes targetName to prevent path traversal', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-autowake-trav-');
  const dangerousTarget = '../../traversal-test-' + Date.now();
  const res = wakeCliAgent(dangerousTarget, 'Malicious payload');

  const resolvedMeshDir = path.resolve(meshDir);
  const resolvedFile = path.resolve(res.file);

  assert.ok(resolvedFile.startsWith(resolvedMeshDir + path.sep), 'File path must be inside MESH_DIR');
});

test('wakeOpenCodeAgent connects to OpenCode API server when present', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-autowake-oc-');
  let receivedPrompt = false;

  const mockOpenCodeServer = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/session' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      return res.end(JSON.stringify([{ id: 'sess-123' }]));
    }
    if (req.url === '/session/sess-123/prompt_async' && req.method === 'POST') {
      receivedPrompt = true;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      return res.end(JSON.stringify({ status: 'ok' }));
    }
    res.writeHead(404, { 'Connection': 'close' });
    res.end();
  });

  const port = await listenEphemeral(mockOpenCodeServer);
  const prevUrl = process.env.OPENCODE_URL;
  process.env.OPENCODE_URL = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (prevUrl === undefined) delete process.env.OPENCODE_URL;
    else process.env.OPENCODE_URL = prevUrl;
    await closeServer(mockOpenCodeServer);
  });

  const result = await new Promise((resolve) => {
    wakeOpenCodeAgent('opencode', 'Test wake task', resolve);
  });
  assert.strictEqual(result.delivered, true);
  assert.strictEqual(result.session, 'sess-123');
  assert.strictEqual(receivedPrompt, true);
});

test('wakeHermesAgent connects to Hermes Gateway API when present', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-autowake-hermes-');
  let receivedChat = false;

  const mockHermesServer = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      receivedChat = true;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      return res.end(JSON.stringify({ id: 'chatcmpl-123', choices: [{ message: { content: 'Ack' } }] }));
    }
    res.writeHead(404, { 'Connection': 'close' });
    res.end();
  });

  const port = await listenEphemeral(mockHermesServer);
  const prevUrl = process.env.HERMES_URL;
  process.env.HERMES_URL = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (prevUrl === undefined) delete process.env.HERMES_URL;
    else process.env.HERMES_URL = prevUrl;
    await closeServer(mockHermesServer);
  });

  const result = await new Promise((resolve) => {
    wakeHermesAgent('hermes', 'Test hermes task', resolve);
  });
  assert.strictEqual(result.delivered, true);
  assert.strictEqual(receivedChat, true);
});

test('wakeAgent coordinates channel dispatch and invokes callback with report', async (t) => {
  const { root } = withIsolatedMeshEnv(t, 'intercom-autowake-rep-');
  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi-agent');
  t.after(() => {
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
  });

  const agent = 'wake-report-test-' + Date.now();

  const report = await new Promise((resolve) => {
    wakeAgent(agent, 'Test full wake report', resolve);
  });
  assert.strictEqual(report.target, agent);
  assert.ok(report.timestamp);
  assert.ok(report.channels);
  assert.strictEqual(report.channels.mailbox.delivered, true);
  assert.ok(report.channels.pi);
  assert.ok(report.channels.opencode);
  assert.ok(report.channels.hermes);
  assert.ok(report.channels.cloud);
});

test('wakePiAgent sends register and send IPC frames over local Pi broker socket', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-autowake-pi-');
  const piDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-'));
  const intercomDir = path.join(piDir, 'intercom');
  fs.mkdirSync(intercomDir, { recursive: true });
  const sockPath = path.join(intercomDir, 'broker.sock');

  const receivedFrames = [];
  const server = net.createServer((socket) => {
    const reader = piIntercom.createFrameReader((msg) => {
      receivedFrames.push(msg);
    });
    socket.on('data', reader);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, resolve);
  });

  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = piDir;
  t.after(async () => {
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    await closeServer(server);
    try { fs.rmSync(piDir, { recursive: true, force: true }); } catch {}
  });

  const result = await new Promise((resolve) => {
    wakePiAgent('pi-target', 'Interrupt now', resolve);
  });

  assert.strictEqual(result.delivered, true);
  assert.strictEqual(result.method, 'pi-intercom-ipc');
  assert.strictEqual(result.target, 'pi-target');
  assert.strictEqual(receivedFrames.length, 2);
  assert.strictEqual(receivedFrames[0].type, 'register');
  assert.strictEqual(receivedFrames[1].type, 'send');
  assert.strictEqual(receivedFrames[1].to, 'pi-target');
  assert.strictEqual(receivedFrames[1].message.content.text, 'Interrupt now');
});

test('wakePiAgent times out deterministically after 2.5s when socket hangs', async (t) => {
  const autowakePath = require.resolve('../src/controllers/autowake');
  const origCached = require.cache[autowakePath];
  const origConnectSocket = piIntercom.connectSocket;
  let destroyed = false;

  t.mock.timers.enable({ apis: ['setTimeout'] });
  piIntercom.connectSocket = () => {
    const sock = new EventEmitter();
    sock.destroy = () => { destroyed = true; };
    sock.end = () => {};
    return sock;
  };
  delete require.cache[autowakePath];
  const freshAutowake = require(autowakePath);

  t.after(() => {
    if (origConnectSocket === undefined) delete piIntercom.connectSocket;
    else piIntercom.connectSocket = origConnectSocket;
    require.cache[autowakePath] = origCached;
  });

  const resultPromise = new Promise((resolve) => {
    freshAutowake.wakePiAgent('hang-target', 'Timeout test', resolve);
  });

  t.mock.timers.tick(2600);
  const result = await resultPromise;

  assert.strictEqual(destroyed, true);
  assert.strictEqual(result.delivered, false);
  assert.strictEqual(result.method, 'pi-intercom-ipc');
  assert.match(result.reason, /timed out/i);
});

test('wakePiAgent retries after tryAutoSpawnPiBroker returns true', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-autowake-spawn-');
  const piDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sp-'));
  const intercomDir = path.join(piDir, 'intercom');
  fs.mkdirSync(intercomDir, { recursive: true });
  const sockPath = path.join(intercomDir, 'broker.sock');

  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = piDir;

  const origTrySpawn = piIntercom.tryAutoSpawnPiBroker;
  let spawnCalls = 0;
  let spawnedServer = null;
  const receivedFrames = [];

  piIntercom.tryAutoSpawnPiBroker = () => {
    spawnCalls++;
    if (spawnCalls === 1) {
      spawnedServer = net.createServer((socket) => {
        const reader = piIntercom.createFrameReader((msg) => receivedFrames.push(msg));
        socket.on('data', reader);
      });
      spawnedServer.listen(sockPath);
      return true;
    }
    return false;
  };

  t.after(async () => {
    piIntercom.tryAutoSpawnPiBroker = origTrySpawn;
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    await closeServer(spawnedServer);
    try { fs.rmSync(piDir, { recursive: true, force: true }); } catch {}
  });

  const result = await new Promise((resolve) => {
    wakePiAgent('spawn-target', 'Retry wake', resolve);
  });

  assert.strictEqual(spawnCalls, 1);
  assert.strictEqual(result.delivered, true);
  assert.strictEqual(result.method, 'pi-intercom-ipc');
  assert.strictEqual(receivedFrames.length, 2);
});

test('wakeOpenCodeAgent handles non-2xx responses and offline server cleanly', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-autowake-oc-err-');
  const prevUrl = process.env.OPENCODE_URL;

  const errorServer = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/session' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      return res.end(JSON.stringify([{ id: 'sess-err' }]));
    }
    res.writeHead(500, { 'Content-Type': 'text/plain', 'Connection': 'close' });
    res.end('Internal Error');
  });

  const port = await listenEphemeral(errorServer);
  const offlinePort = await getFreePort();
  t.after(async () => {
    if (prevUrl === undefined) delete process.env.OPENCODE_URL;
    else process.env.OPENCODE_URL = prevUrl;
    await closeServer(errorServer);
  });

  process.env.OPENCODE_URL = `http://127.0.0.1:${port}`;
  const non2xx = await new Promise((resolve) => {
    wakeOpenCodeAgent('opencode', 'Trigger 500', resolve);
  });
  assert.strictEqual(non2xx.delivered, false);
  assert.strictEqual(non2xx.method, 'opencode-rest');
  assert.strictEqual(non2xx.statusCode, 500);
  assert.match(non2xx.reason, /HTTP 500/i);

  process.env.OPENCODE_URL = `http://127.0.0.1:${offlinePort}`;
  const offline = await new Promise((resolve) => {
    wakeOpenCodeAgent('opencode', 'Trigger offline', resolve);
  });
  assert.strictEqual(offline.delivered, false);
  assert.strictEqual(offline.method, 'opencode-rest');
  assert.match(offline.reason, /offline/i);
});

test('wakeHermesAgent handles non-2xx responses and offline server cleanly', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-autowake-hermes-err-');
  const prevUrl = process.env.HERMES_URL;

  const errorServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(503, { 'Content-Type': 'text/plain', 'Connection': 'close' });
    res.end('Service Unavailable');
  });

  const port = await listenEphemeral(errorServer);
  const offlinePort = await getFreePort();
  t.after(async () => {
    if (prevUrl === undefined) delete process.env.HERMES_URL;
    else process.env.HERMES_URL = prevUrl;
    await closeServer(errorServer);
  });

  process.env.HERMES_URL = `http://127.0.0.1:${port}`;
  const non2xx = await new Promise((resolve) => {
    wakeHermesAgent('hermes', 'Trigger 503', resolve);
  });
  assert.strictEqual(non2xx.delivered, false);
  assert.strictEqual(non2xx.method, 'hermes-gateway');
  assert.strictEqual(non2xx.statusCode, 503);
  assert.match(non2xx.reason, /HTTP 503/i);

  process.env.HERMES_URL = `http://127.0.0.1:${offlinePort}`;
  const offline = await new Promise((resolve) => {
    wakeHermesAgent('hermes', 'Trigger offline', resolve);
  });
  assert.strictEqual(offline.delivered, false);
  assert.strictEqual(offline.method, 'hermes-gateway');
  assert.match(offline.reason, /offline/i);
});

test('diagnoseMesh probes online services, non-2xx responses, and Pi broker timeout', async (t) => {
  const piDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-dg-'));
  const intercomDir = path.join(piDir, 'intercom');
  fs.mkdirSync(intercomDir, { recursive: true });
  const sockPath = path.join(intercomDir, 'broker.sock');

  const piServer = net.createServer((sock) => sock.end());
  await new Promise((resolve, reject) => {
    piServer.once('error', reject);
    piServer.listen(sockPath, resolve);
  });

  let returnError = false;
  const opencodeServer = http.createServer((req, res) => {
    req.resume();
    if (returnError) {
      res.writeHead(500, { 'Connection': 'close' });
      return res.end('err');
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
    res.end(JSON.stringify([{ id: 's1' }, { id: 's2' }]));
  });
  const hermesServer = http.createServer((req, res) => {
    req.resume();
    if (returnError) {
      res.writeHead(502, { 'Connection': 'close' });
      return res.end('bad gateway');
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
    res.end(JSON.stringify({ data: [] }));
  });
  const daemonServer = http.createServer((req, res) => {
    req.resume();
    if (returnError) {
      res.writeHead(500, { 'Connection': 'close' });
      return res.end('daemon err');
    }
    if (req.url === '/api/intercom/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      return res.end(JSON.stringify({ status: 'ONLINE', pid: process.pid, uptime: 42, version: '2.0.0' }));
    }
    res.writeHead(404, { 'Connection': 'close' });
    res.end();
  });

  const ocPort = await listenEphemeral(opencodeServer);
  const hermesPort = await listenEphemeral(hermesServer);
  const daemonPort = await listenEphemeral(daemonServer);

  withIsolatedMeshEnv(t, 'intercom-autowake-diag-', { port: daemonPort });
  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  const prevOcUrl = process.env.OPENCODE_URL;
  const prevHermesUrl = process.env.HERMES_URL;
  process.env.PI_CODING_AGENT_DIR = piDir;
  process.env.OPENCODE_URL = `http://127.0.0.1:${ocPort}`;
  process.env.HERMES_URL = `http://127.0.0.1:${hermesPort}`;

  t.after(async () => {
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    if (prevOcUrl === undefined) delete process.env.OPENCODE_URL;
    else process.env.OPENCODE_URL = prevOcUrl;
    if (prevHermesUrl === undefined) delete process.env.HERMES_URL;
    else process.env.HERMES_URL = prevHermesUrl;
    await Promise.all([
      closeServer(piServer),
      closeServer(opencodeServer),
      closeServer(hermesServer),
      closeServer(daemonServer)
    ]);
    try { fs.rmSync(piDir, { recursive: true, force: true }); } catch {}
  });

  // 1. All services ONLINE
  const onlineReport = await diagnoseMesh();
  assert.strictEqual(onlineReport.status, 'HEALTHY');
  assert.deepStrictEqual(onlineReport.issues, []);
  assert.strictEqual(onlineReport.storage.writable, true);
  assert.strictEqual(onlineReport.storage.securityOk, true);
  assert.strictEqual(onlineReport.activeLocks, 0);
  assert.strictEqual(onlineReport.dlqCount, 0);
  assert.strictEqual(onlineReport.dlqPoisonCount, 0);
  assert.strictEqual(onlineReport.services.piBroker.status, 'ONLINE');
  assert.strictEqual(onlineReport.services.opencodeApi.status, 'ONLINE');
  assert.strictEqual(onlineReport.services.opencodeApi.activeSessions, 2);
  assert.strictEqual(onlineReport.services.hermesGateway.status, 'ONLINE');
  assert.strictEqual(onlineReport.services.intercomDaemon.status, 'ONLINE');
  assert.strictEqual(onlineReport.services.intercomDaemon.port, daemonPort);
  assert.strictEqual(onlineReport.services.intercomDaemon.url, `http://127.0.0.1:${daemonPort}`);
  assert.strictEqual(onlineReport.services.intercomDaemon.pid, process.pid);

  // 1b. Invalid port override falls back to getPort()
  const invalidPortReport = await diagnoseMesh({ port: 99999 });
  assert.strictEqual(invalidPortReport.services.intercomDaemon.status, 'ONLINE');
  assert.strictEqual(invalidPortReport.services.intercomDaemon.port, daemonPort);

  // 2. Non-2xx HTTP responses report OFFLINE for wake services and PORT_CONFLICT for daemon port
  returnError = true;
  const errorReport = await diagnoseMesh();
  assert.strictEqual(errorReport.status, 'DEGRADED');
  assert.strictEqual(errorReport.services.opencodeApi.status, 'OFFLINE');
  assert.match(errorReport.services.opencodeApi.reason, /HTTP 500/);
  assert.strictEqual(errorReport.services.hermesGateway.status, 'OFFLINE');
  assert.match(errorReport.services.hermesGateway.reason, /HTTP 502/);
  assert.strictEqual(errorReport.services.intercomDaemon.status, 'PORT_CONFLICT');
  assert.strictEqual(errorReport.services.intercomDaemon.port, daemonPort);
  assert.match(errorReport.services.intercomDaemon.reason, /HTTP 500/);

  // 3. Pi Broker TIMEOUT path via mocked hanging socket
  const autowakePath = require.resolve('../src/controllers/autowake');
  const origCached = require.cache[autowakePath];
  const origConnectSocket = piIntercom.connectSocket;
  piIntercom.connectSocket = () => {
    const sock = new EventEmitter();
    sock.destroy = () => {};
    sock.end = () => {};
    return sock;
  };
  delete require.cache[autowakePath];
  const freshAutowake = require(autowakePath);
  try {
    const timeoutReport = await freshAutowake.diagnoseMesh();
    assert.strictEqual(timeoutReport.services.piBroker.status, 'TIMEOUT');
    assert.match(timeoutReport.services.piBroker.reason, /timed out/i);
  } finally {
    if (origConnectSocket === undefined) delete piIntercom.connectSocket;
    else piIntercom.connectSocket = origConnectSocket;
    require.cache[autowakePath] = origCached;
  }
});

test('diagnoseMesh handles mismatched bearer token, non-Intercom PORT_CONFLICT, and offline intercom daemon start remediation', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-autowake-diag-edge-');

  // 1. Healthy IntercomDaemon with mismatched bearer token still reports ONLINE and HEALTHY
  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const mismatchReport = await diagnoseMesh({
    port: daemon.port,
    authToken: 'intentionally-wrong-bearer-token'
  });
  assert.strictEqual(mismatchReport.services.intercomDaemon.status, 'ONLINE');
  assert.strictEqual(mismatchReport.services.intercomDaemon.port, daemon.port);
  assert.strictEqual(mismatchReport.services.intercomDaemon.url, `http://127.0.0.1:${daemon.port}`);
  assert.strictEqual(mismatchReport.status, 'HEALTHY');

  // 2. Non-Intercom HTTP servers (200 text/plain and 200 {}) report PORT_CONFLICT
  const textServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Connection': 'close' });
    res.end('plain text from foreign server');
  });
  const jsonServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
    res.end(JSON.stringify({}));
  });
  const textPort = await listenEphemeral(textServer);
  const jsonPort = await listenEphemeral(jsonServer);
  t.after(async () => {
    await Promise.all([closeServer(textServer), closeServer(jsonServer)]);
  });

  const textConflict = await diagnoseMesh({ port: textPort });
  assert.strictEqual(textConflict.services.intercomDaemon.status, 'PORT_CONFLICT');
  assert.strictEqual(textConflict.status, 'DEGRADED');
  assert.ok(textConflict.issues.some((i) => /port conflict/i.test(i)));

  const jsonConflict = await diagnoseMesh({ port: jsonPort });
  assert.strictEqual(jsonConflict.services.intercomDaemon.status, 'PORT_CONFLICT');
  assert.strictEqual(jsonConflict.status, 'DEGRADED');

  // 3. Offline port reports OFFLINE with 'intercom daemon start' remediation (not 'intercom server')
  const freePort = await getFreePort();
  const offlineReport = await diagnoseMesh({ port: freePort });
  assert.strictEqual(offlineReport.services.intercomDaemon.status, 'OFFLINE');
  assert.match(offlineReport.services.intercomDaemon.remediation, /intercom daemon start/);
  assert.doesNotMatch(offlineReport.services.intercomDaemon.remediation, /intercom server/);
  assert.strictEqual(offlineReport.status, 'DEGRADED');
});
