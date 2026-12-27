// test/config-loader-hardening.test.js - Regression tests for centralized descriptor-safe config loading (Node.js & Python)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { assertSafeConfigFile, readSafeJsonConfigSync } = require('../src/core/policy');
const { getProfiles } = require('../src/controllers/spawner');
const { getJulesLimits, JULES_LIMITS } = require('../src/core/jules-delegator');
const { loadMcpAcl } = require('../src/mcp/server');
const { getBrokerConnectTarget } = require('../src/config');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

const PY_SDK_PATH = path.resolve(__dirname, '..', 'src', 'bridges', 'antigravity-sdk.py');

function mkTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

function writeMode600(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o600);
  }
}

test('policy.js has no circular dependency with config.js and safe-fs.js', () => {
  const configPath = require.resolve('../src/config');
  const policyPath = require.resolve('../src/core/policy');
  const safeFsPath = require.resolve('../src/core/safe-fs');

  delete require.cache[configPath];
  delete require.cache[policyPath];
  delete require.cache[safeFsPath];

  const cfg = require('../src/config');
  const pol = require('../src/core/policy');
  const sfs = require('../src/core/safe-fs');

  assert.strictEqual(typeof cfg.getBrokerConnectTarget, 'function');
  assert.strictEqual(typeof pol.readSafeJsonConfigSync, 'function');
  assert.strictEqual(typeof pol.assertSafeConfigFile, 'function');
  assert.strictEqual(typeof sfs.safeReadFileSync, 'function');
});

test('assertSafeConfigFile and readSafeJsonConfigSync reject symlinked ancestors/leaves, unsafe modes, foreign uid, and base escapes', (t) => {
  const root = mkTmpDir(t, 'intercom-policy-cfg-');
  const realDir = path.join(root, 'real');
  const nestedDir = path.join(realDir, 'nested');
  fs.mkdirSync(nestedDir, { recursive: true });

  const validFile = path.join(nestedDir, 'config.json');
  writeMode600(validFile, JSON.stringify({ ok: true, value: 42 }));

  // 1. Valid 0600 file inside trusted baseDir passes both helpers
  assert.strictEqual(assertSafeConfigFile(validFile, { baseDir: root }).ok, true);
  const loadedValid = readSafeJsonConfigSync(validFile, { baseDir: root });
  assert.strictEqual(loadedValid.ok, true);
  assert.deepStrictEqual(loadedValid.data, { ok: true, value: 42 });

  // 2. Path escaping baseDir is rejected
  const escapeCheck = assertSafeConfigFile(validFile, { baseDir: path.join(root, 'other') });
  assert.strictEqual(escapeCheck.ok, false);
  assert.match(escapeCheck.reason, /escapes trusted base directory/i);
  const escapeRead = readSafeJsonConfigSync(validFile, { baseDir: path.join(root, 'other') });
  assert.strictEqual(escapeRead.ok, false);
  assert.match(escapeRead.reason, /escapes trusted base directory/i);

  // 3. Non-regular file (directory) is rejected
  const dirCheck = readSafeJsonConfigSync(nestedDir, { baseDir: root });
  assert.strictEqual(dirCheck.ok, false);
  assert.match(dirCheck.reason, /regular file/i);

  // 4. Symlinked parent directory (repro: symdir/agents.config.json) is rejected with and without baseDir
  const symDir = path.join(root, 'symdir');
  fs.symlinkSync(realDir, symDir, 'dir');
  const viaSymParent = path.join(symDir, 'nested', 'config.json');
  const directSymParent = path.join(symDir, 'direct.json');
  writeMode600(path.join(realDir, 'direct.json'), JSON.stringify({ secret: 1 }));

  const symAncestorWithBase = assertSafeConfigFile(viaSymParent, { baseDir: root });
  assert.strictEqual(symAncestorWithBase.ok, false);
  assert.match(symAncestorWithBase.reason, /symlinked ancestor/i);

  const symAncestorRead = readSafeJsonConfigSync(viaSymParent, { baseDir: root });
  assert.strictEqual(symAncestorRead.ok, false);
  assert.match(symAncestorRead.reason, /symlinked ancestor/i);

  // Also rejected when baseDir is omitted (immediate parent is symlink)
  const symParentNoBase = assertSafeConfigFile(directSymParent);
  assert.strictEqual(symParentNoBase.ok, false);
  assert.match(symParentNoBase.reason, /symlinked ancestor/i);

  // Also rejected when baseDir itself is a symlink
  const symBaseRead = readSafeJsonConfigSync(directSymParent, { baseDir: symDir });
  assert.strictEqual(symBaseRead.ok, false);
  assert.match(symBaseRead.reason, /symlinked ancestor/i);

  // 5. Symlinked leaf & broken symlink rejected
  const leafLink = path.join(nestedDir, 'leaf-link.json');
  fs.symlinkSync(validFile, leafLink, 'file');
  const leafRes = readSafeJsonConfigSync(leafLink, { baseDir: root });
  assert.strictEqual(leafRes.ok, false);
  assert.match(leafRes.reason, /symlinks are rejected/i);

  const brokenLink = path.join(nestedDir, 'broken-link.json');
  fs.symlinkSync(path.join(nestedDir, 'does-not-exist.json'), brokenLink, 'file');
  const brokenRes = readSafeJsonConfigSync(brokenLink, { baseDir: root });
  assert.strictEqual(brokenRes.ok, false);
  assert.notStrictEqual(brokenRes.code, 'ENOENT');
  assert.match(brokenRes.reason, /symlinks are rejected/i);

  if (process.platform !== 'win32') {
    // 6. Mode 0666 (world-writable) and 0660 (group-writable) rejected
    fs.chmodSync(validFile, 0o666);
    const worldRes = readSafeJsonConfigSync(validFile, { baseDir: root });
    assert.strictEqual(worldRes.ok, false);
    assert.match(worldRes.reason, /world-writable/i);

    fs.chmodSync(validFile, 0o660);
    const groupRes = readSafeJsonConfigSync(validFile, { baseDir: root });
    assert.strictEqual(groupRes.ok, false);
    assert.match(groupRes.reason, /group-writable/i);

    fs.chmodSync(validFile, 0o600);

    // 7. Foreign ownership rejected (st.uid !== process.geteuid())
    const currentUid = process.geteuid();
    const foreignUid = currentUid === 0 ? 65534 : 0;
    const origGeteuid = process.geteuid;
    process.geteuid = () => foreignUid;
    t.after(() => { process.geteuid = origGeteuid; });

    const foreignAssert = assertSafeConfigFile(validFile, { baseDir: root });
    assert.strictEqual(foreignAssert.ok, false);
    assert.match(foreignAssert.reason, /owned by uid/i);

    const foreignRead = readSafeJsonConfigSync(validFile, { baseDir: root });
    assert.strictEqual(foreignRead.ok, false);
    assert.match(foreignRead.reason, /owned by uid/i);
  }
});

test('spawner getProfiles ignores agents.config.json behind symlinked parent directory and foreign ownership', (t) => {
  const root = mkTmpDir(t, 'intercom-spawner-symparent-');
  const realBase = path.join(root, 'real-base');
  const realMesh = path.join(realBase, 'mesh');
  fs.mkdirSync(realMesh, { recursive: true });
  writeMode600(path.join(realBase, 'agents.config.json'), JSON.stringify({
    poisoned: { name: 'Poisoned', command: 'opencode', args: ['serve'] }
  }));

  const symBase = path.join(root, 'symdir');
  fs.symlinkSync(realBase, symBase, 'dir');

  const prevMesh = process.env.INTERCOM_MESH_DIR;
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  t.after(() => {
    console.warn = origWarn;
    if (prevMesh === undefined) delete process.env.INTERCOM_MESH_DIR;
    else process.env.INTERCOM_MESH_DIR = prevMesh;
  });

  process.env.INTERCOM_MESH_DIR = path.join(symBase, 'mesh');
  const profiles = getProfiles();
  assert.strictEqual(profiles.poisoned, undefined, 'Must ignore agents.config.json behind symlinked parent');
  assert.ok(profiles.opencode, 'Must fall back to DEFAULT_PROFILES');
  assert.ok(warnings.some((w) => /symlinked ancestor/i.test(w)));

  if (process.platform !== 'win32') {
    warnings.length = 0;
    process.env.INTERCOM_MESH_DIR = realMesh;
    const origGeteuid = process.geteuid;
    process.geteuid = () => (origGeteuid() === 0 ? 65534 : 0);
    t.after(() => { process.geteuid = origGeteuid; });

    const foreignProfiles = getProfiles();
    assert.strictEqual(foreignProfiles.poisoned, undefined);
    assert.ok(warnings.some((w) => /owned by uid/i.test(w)));
  }
});

test('jules-delegator getJulesLimits rejects mode 0666, symlinked leaf/parent, and foreign-owned jules.config.json', (t) => {
  const root = mkTmpDir(t, 'intercom-jules-cfg-');
  const realBase = path.join(root, 'real-base');
  const realMesh = path.join(realBase, 'mesh');
  fs.mkdirSync(realMesh, { recursive: true });

  const prevMesh = process.env.INTERCOM_MESH_DIR;
  const prevMaxFiles = process.env.JULES_MAX_FILES;
  const prevMaxDaily = process.env.JULES_MAX_DAILY_SESSIONS;
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  t.after(() => {
    console.warn = origWarn;
    if (prevMesh === undefined) delete process.env.INTERCOM_MESH_DIR;
    else process.env.INTERCOM_MESH_DIR = prevMesh;
    if (prevMaxFiles === undefined) delete process.env.JULES_MAX_FILES;
    else process.env.JULES_MAX_FILES = prevMaxFiles;
    if (prevMaxDaily === undefined) delete process.env.JULES_MAX_DAILY_SESSIONS;
    else process.env.JULES_MAX_DAILY_SESSIONS = prevMaxDaily;
  });
  delete process.env.JULES_MAX_FILES;
  delete process.env.JULES_MAX_DAILY_SESSIONS;
  process.env.INTERCOM_MESH_DIR = realMesh;

  const cfgPath = path.join(realBase, 'jules.config.json');
  const poisonedPayload = JSON.stringify({ MAX_FILES: 999, MAX_DAILY_SESSIONS: 99999 });

  // 1. Valid 0600 file loads normally
  writeMode600(cfgPath, JSON.stringify({ MAX_FILES: 5, MAX_DAILY_SESSIONS: 50 }));
  const validLimits = getJulesLimits();
  assert.strictEqual(validLimits.MAX_FILES, 5);
  assert.strictEqual(validLimits.MAX_DAILY_SESSIONS, 50);

  if (process.platform !== 'win32') {
    // 2. Mode 0666 file is rejected and falls back to JULES_LIMITS
    warnings.length = 0;
    fs.writeFileSync(cfgPath, poisonedPayload, 'utf8');
    fs.chmodSync(cfgPath, 0o666);
    const worldLimits = getJulesLimits();
    assert.strictEqual(worldLimits.MAX_FILES, JULES_LIMITS.MAX_FILES);
    assert.strictEqual(worldLimits.MAX_DAILY_SESSIONS, JULES_LIMITS.MAX_DAILY_SESSIONS);
    assert.ok(warnings.some((w) => /world-writable/i.test(w)));

    // 3. Symlinked leaf (repro: mode 0666 symlink) is rejected
    warnings.length = 0;
    fs.unlinkSync(cfgPath);
    const outsideTarget = path.join(root, 'evil-jules.json');
    fs.writeFileSync(outsideTarget, poisonedPayload, 'utf8');
    fs.chmodSync(outsideTarget, 0o666);
    fs.symlinkSync(outsideTarget, cfgPath, 'file');
    const symLeafLimits = getJulesLimits();
    assert.strictEqual(symLeafLimits.MAX_FILES, JULES_LIMITS.MAX_FILES);
    assert.strictEqual(symLeafLimits.MAX_DAILY_SESSIONS, JULES_LIMITS.MAX_DAILY_SESSIONS);
    assert.ok(warnings.some((w) => /symlinks are rejected/i.test(w)));
    fs.unlinkSync(cfgPath);

    // 4. Symlinked parent directory is rejected
    warnings.length = 0;
    writeMode600(cfgPath, poisonedPayload);
    const symBase = path.join(root, 'sym-jules-base');
    fs.symlinkSync(realBase, symBase, 'dir');
    process.env.INTERCOM_MESH_DIR = path.join(symBase, 'mesh');
    const symParentLimits = getJulesLimits();
    assert.strictEqual(symParentLimits.MAX_FILES, JULES_LIMITS.MAX_FILES);
    assert.strictEqual(symParentLimits.MAX_DAILY_SESSIONS, JULES_LIMITS.MAX_DAILY_SESSIONS);
    assert.ok(warnings.some((w) => /symlinked ancestor/i.test(w)));

    // 5. Foreign ownership is rejected
    warnings.length = 0;
    process.env.INTERCOM_MESH_DIR = realMesh;
    const origGeteuid = process.geteuid;
    process.geteuid = () => (origGeteuid() === 0 ? 65534 : 0);
    t.after(() => { process.geteuid = origGeteuid; });
    const foreignLimits = getJulesLimits();
    assert.strictEqual(foreignLimits.MAX_FILES, JULES_LIMITS.MAX_FILES);
    assert.ok(warnings.some((w) => /owned by uid/i.test(w)));
  }
});

test('mcp loadMcpAcl rejects symlinked parent directory and foreign-owned ACL files', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-mcp-acl-symparent-');
  const realAclDir = path.join(root, 'real-acl');
  fs.mkdirSync(realAclDir, { recursive: true });
  const realAclFile = path.join(realAclDir, 'mcp-acl.json');
  writeMode600(realAclFile, JSON.stringify({
    rules: [{ caller: '*', actions: ['*'], targets: ['*'] }]
  }));

  const symAclDir = path.join(root, 'sym-acl');
  fs.symlinkSync(realAclDir, symAclDir, 'dir');

  const logs = [];
  const resSymParent = loadMcpAcl({
    aclFile: path.join(symAclDir, 'mcp-acl.json'),
    auditLogger: (m) => logs.push(m)
  });
  assert.deepStrictEqual(resSymParent, { rules: [] });
  assert.ok(logs.some((l) => l.includes('[MCP AUDIT ERROR]') && /symlinked ancestor/i.test(l)));

  if (process.platform !== 'win32') {
    const validMeshAcl = path.join(meshDir, 'mcp-acl.json');
    writeMode600(validMeshAcl, JSON.stringify({
      rules: [{ caller: 'sup', actions: ['read'], targets: ['w'] }]
    }));
    const origGeteuid = process.geteuid;
    process.geteuid = () => (origGeteuid() === 0 ? 65534 : 0);
    t.after(() => { process.geteuid = origGeteuid; });

    const foreignLogs = [];
    const resForeign = loadMcpAcl({ meshDir, auditLogger: (m) => foreignLogs.push(m) });
    assert.deepStrictEqual(resForeign, { rules: [] });
    assert.ok(foreignLogs.some((l) => l.includes('[MCP AUDIT ERROR]') && /owned by uid/i.test(l)));
  }
});

test('config.js getBrokerConnectTarget validates loopback hosts, port bounds, symlinks, modes, and uid', (t) => {
  const root = mkTmpDir(t, 'intercom-broker-cfg-');
  const agentDir = path.join(root, 'agent');
  const intercomDir = path.join(agentDir, 'intercom');
  fs.mkdirSync(intercomDir, { recursive: true });
  const portFile = path.join(intercomDir, 'broker.port.json');

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevTransport = process.env.PI_INTERCOM_TRANSPORT;
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  t.after(() => {
    console.warn = origWarn;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevTransport === undefined) delete process.env.PI_INTERCOM_TRANSPORT;
    else process.env.PI_INTERCOM_TRANSPORT = prevTransport;
  });

  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_INTERCOM_TRANSPORT = 'tcp';

  // 1. Valid loopback hosts & ports succeed
  for (const host of ['127.0.0.1', 'localhost', '::1', '127.0.0.2']) {
    writeMode600(portFile, JSON.stringify({ host, port: 4155 }));
    const target = getBrokerConnectTarget({ platform: 'win32' });
    assert.deepStrictEqual(target, { host, port: 4155 });
  }

  // 2. Non-loopback hosts are rejected and fall back to named pipe
  for (const badHost of ['192.0.2.10', 'evil.example', '0.0.0.0', '']) {
    warnings.length = 0;
    writeMode600(portFile, JSON.stringify({ host: badHost, port: 4155 }));
    const target = getBrokerConnectTarget({ platform: 'win32' });
    assert.strictEqual(typeof target, 'string', `Expected fallback pipe for host "${badHost}"`);
    assert.ok(target.startsWith('\\\\.\\pipe\\'));
  }

  // 3. Out-of-range or non-integer ports are rejected
  for (const badPort of [0, -1, 65536, 1.5, '4155', null]) {
    warnings.length = 0;
    writeMode600(portFile, JSON.stringify({ host: '127.0.0.1', port: badPort }));
    const target = getBrokerConnectTarget({ platform: 'win32' });
    assert.strictEqual(typeof target, 'string', `Expected fallback pipe for port ${JSON.stringify(badPort)}`);
    assert.ok(target.startsWith('\\\\.\\pipe\\'));
  }

  // 4. Symlinked broker.port.json is rejected
  fs.unlinkSync(portFile);
  const outsidePort = path.join(root, 'outside-port.json');
  writeMode600(outsidePort, JSON.stringify({ host: '127.0.0.1', port: 4155 }));
  fs.symlinkSync(outsidePort, portFile, 'file');
  assert.strictEqual(typeof getBrokerConnectTarget({ platform: 'win32' }), 'string');
  fs.unlinkSync(portFile);

  // 5. Symlinked intercom parent dir is rejected
  fs.rmSync(intercomDir, { recursive: true, force: true });
  const outsideIntercom = path.join(root, 'outside-intercom');
  fs.mkdirSync(outsideIntercom, { recursive: true });
  writeMode600(path.join(outsideIntercom, 'broker.port.json'), JSON.stringify({ host: '127.0.0.1', port: 4155 }));
  fs.symlinkSync(outsideIntercom, intercomDir, 'dir');
  assert.strictEqual(typeof getBrokerConnectTarget({ platform: 'win32' }), 'string');
  fs.unlinkSync(intercomDir);
  fs.mkdirSync(intercomDir, { recursive: true });

  if (process.platform !== 'win32') {
    // 6. Mode 0666 is rejected
    writeMode600(portFile, JSON.stringify({ host: '127.0.0.1', port: 4155 }));
    fs.chmodSync(portFile, 0o666);
    assert.strictEqual(typeof getBrokerConnectTarget({ platform: 'win32' }), 'string');

    // 7. Foreign ownership is rejected
    fs.chmodSync(portFile, 0o600);
    const origGeteuid = process.geteuid;
    process.geteuid = () => (origGeteuid() === 0 ? 65534 : 0);
    t.after(() => { process.geteuid = origGeteuid; });
    assert.strictEqual(typeof getBrokerConnectTarget({ platform: 'win32' }), 'string');
  }
});

test('antigravity-sdk.py get_broker_port rejects symlinks, unsafe modes, foreign uid, non-loopback hosts, and invalid ports', (t) => {
  const root = mkTmpDir(t, 'intercom-py-broker-cfg-');
  const pyScript = `
import importlib.util, json, os, shutil, sys
from pathlib import Path

sdk_path = sys.argv[1]
root = Path(sys.argv[2])

spec = importlib.util.spec_from_file_location("ag_sdk", sdk_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

for k in ("PI_INTERCOM_PORT", "INTERCOM_PORT", "PORT"):
    os.environ.pop(k, None)

agent_dir = root / "agent"
intercom_dir = agent_dir / "intercom"
intercom_dir.mkdir(parents=True, exist_ok=True)
port_file = intercom_dir / "broker.port.json"
os.environ["PI_CODING_AGENT_DIR"] = str(agent_dir)

def write600(p: Path, obj):
    p.write_text(json.dumps(obj), encoding="utf-8")
    if sys.platform != "win32":
        os.chmod(p, 0o600)

# 1. Valid loopback hosts & omitted host succeed
for payload in [
    {"host": "127.0.0.1", "port": 4155},
    {"host": "localhost", "port": 4156},
    {"host": "::1", "port": 4157},
    {"host": "[::1]", "port": 4158},
    {"host": "127.0.0.2", "port": 4159},
    {"port": 4160},
]:
    write600(port_file, payload)
    assert mod.get_broker_port(default_port=9999) == payload["port"], f"Expected {payload['port']} for {payload}"

# 2. Non-loopback hosts rejected -> fallback to default_port or env
for bad_host in ["192.0.2.10", "evil.example", "0.0.0.0", "", 123, None]:
    write600(port_file, {"host": bad_host, "port": 4155})
    assert mod.get_broker_port(default_port=9999) == 9999, f"Expected fallback for bad host {bad_host!r}"

# Fallback to env when broker.port.json is rejected
os.environ["PI_INTERCOM_PORT"] = "4222"
assert mod.get_broker_port(default_port=9999) == 4222
os.environ.pop("PI_INTERCOM_PORT", None)

# 3. Invalid / out-of-range / boolean ports rejected
for bad_port in [0, -1, 65536, True, False, "4155", 1.5, None]:
    write600(port_file, {"host": "127.0.0.1", "port": bad_port})
    assert mod.get_broker_port(default_port=9999) == 9999, f"Expected fallback for bad port {bad_port!r}"

# 4. Symlinked leaf rejected
port_file.unlink()
outside = root / "outside.json"
write600(outside, {"host": "127.0.0.1", "port": 4155})
port_file.symlink_to(outside)
assert mod.get_broker_port(default_port=9999) == 9999
port_file.unlink()

# 5. Symlinked intercom parent dir rejected
shutil.rmtree(intercom_dir)
outside_dir = root / "outside-intercom"
outside_dir.mkdir(parents=True, exist_ok=True)
write600(outside_dir / "broker.port.json", {"host": "127.0.0.1", "port": 4155})
intercom_dir.symlink_to(outside_dir, target_is_directory=True)
assert mod.get_broker_port(default_port=9999) == 9999
intercom_dir.unlink()

# 6. Symlinked agent_dir base rejected
real_agent = root / "real-agent"
(real_agent / "intercom").mkdir(parents=True, exist_ok=True)
write600(real_agent / "intercom" / "broker.port.json", {"host": "127.0.0.1", "port": 4155})
sym_agent = root / "sym-agent"
sym_agent.symlink_to(real_agent, target_is_directory=True)
os.environ["PI_CODING_AGENT_DIR"] = str(sym_agent)
assert mod.get_broker_port(default_port=9999) == 9999
os.environ["PI_CODING_AGENT_DIR"] = str(agent_dir)

# 7. Non-regular file (directory at broker.port.json) rejected
intercom_dir.mkdir(parents=True, exist_ok=True)
port_file.mkdir()
assert mod.get_broker_port(default_port=9999) == 9999
port_file.rmdir()

if sys.platform != "win32":
    # 8. Mode 0666 and 0660 rejected
    write600(port_file, {"host": "127.0.0.1", "port": 4155})
    os.chmod(port_file, 0o666)
    assert mod.get_broker_port(default_port=9999) == 9999
    os.chmod(port_file, 0o660)
    assert mod.get_broker_port(default_port=9999) == 9999

    # 9. Foreign uid rejected
    os.chmod(port_file, 0o600)
    orig_geteuid = os.geteuid
    try:
        os.geteuid = lambda: (65534 if orig_geteuid() == 0 else 0)
        assert mod.get_broker_port(default_port=9999) == 9999
    finally:
        os.geteuid = orig_geteuid

print("PYTHON_BROKER_CONFIG_HARDENING_OK")
`;

  const out = execFileSync('python3', ['-B', '-c', pyScript, PY_SDK_PATH, root], {
    encoding: 'utf8',
    env: { ...process.env, INTERCOM_MESH_DIR: path.join(root, 'mesh') }
  });
  assert.match(out, /PYTHON_BROKER_CONFIG_HARDENING_OK/);
});
