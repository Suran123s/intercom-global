// test/unit/live-scrape-sync.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const syncSrc = require('../../src/live-scrape-sync');
const syncShim = require('../../scripts/live-scrape-sync');
const { saveCacheAtomic } = require('../../src/live-scraper');

const {
  resolveContainedRelativePath,
  parseNumericArg,
  parseCliArgs,
  printHelp,
  collectDefaultMarkdownFiles,
  runSyncCli
} = syncSrc;

function makeTempDir(prefix = 'intercom-sync-unit-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSeedCache(cachePath) {
  saveCacheAtomic(cachePath, {
    schemaVersion: 1,
    syncedAt: new Date().toISOString(),
    syncedAtEpochMs: Date.now(),
    models: [
      {
        id: 'opencode/beam-free',
        provider: 'opencode',
        isFree: true,
        reasoning: true,
        toolCall: true,
        contextWindow: 1000000,
        score: 115
      }
    ],
    freeModels: [
      {
        id: 'opencode/beam-free',
        provider: 'opencode',
        isFree: true,
        reasoning: true,
        toolCall: true,
        contextWindow: 1000000,
        score: 115
      }
    ]
  });
}

async function captureConsole(fn) {
  const logs = [];
  const errors = [];
  const origLog = console.log;
  const origError = console.error;
  const origExitCode = process.exitCode;
  process.exitCode = 0;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const result = await fn();
    const exitCode = process.exitCode;
    return { result, logs, errors, exitCode };
  } finally {
    console.log = origLog;
    console.error = origError;
    process.exitCode = origExitCode;
  }
}

function runNodeScript(scriptPath, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: ROOT_DIR,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('scripts/live-scrape-sync.js shim re-exports src/live-scrape-sync.js', () => {
  assert.strictEqual(syncShim.parseCliArgs, syncSrc.parseCliArgs);
  assert.strictEqual(syncShim.runSyncCli, syncSrc.runSyncCli);
  assert.strictEqual(syncShim.resolveContainedRelativePath, syncSrc.resolveContainedRelativePath);
  assert.strictEqual(syncShim.parseNumericArg, syncSrc.parseNumericArg);
  assert.strictEqual(syncShim.printHelp, syncSrc.printHelp);
  assert.strictEqual(syncShim.collectDefaultMarkdownFiles, syncSrc.collectDefaultMarkdownFiles);
});

test('resolveContainedRelativePath maps contained paths and rejects traversal/outside paths', (t) => {
  const outDir = makeTempDir('intercom-sync-contain-');
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  const mappedReadme = resolveContainedRelativePath(outDir, path.join(ROOT_DIR, 'README.md'));
  assert.equal(mappedReadme, path.join(outDir, 'README.md'));

  const mappedDoc = resolveContainedRelativePath(outDir, path.join(ROOT_DIR, 'docs', 'GUIDE.md'));
  assert.equal(mappedDoc, path.join(outDir, 'docs', 'GUIDE.md'));

  assert.throws(
    () => resolveContainedRelativePath(outDir, ROOT_DIR),
    /SecurityError/
  );
  assert.throws(
    () => resolveContainedRelativePath(outDir, path.join(ROOT_DIR, '..', 'outside.md')),
    /SecurityError/
  );
  assert.throws(
    () => resolveContainedRelativePath(outDir, path.join(ROOT_DIR, 'docs', '..', '..', 'escape.md')),
    /SecurityError/
  );
  assert.throws(
    () => resolveContainedRelativePath(outDir, path.join(os.tmpdir(), 'external.md')),
    /SecurityError/
  );
});

test('parseNumericArg validates integers, decimals, and rejects invalid/missing inputs', () => {
  assert.deepEqual(parseNumericArg('--timeout', '0'), { ok: true, value: 0 });
  assert.deepEqual(parseNumericArg('--timeout', ' 2500 '), { ok: true, value: 2500 });
  assert.deepEqual(parseNumericArg('--ttl', '1.5', { min: 0, integer: false }), { ok: true, value: 1.5 });

  assert.equal(parseNumericArg('--timeout', undefined).ok, false);
  assert.equal(parseNumericArg('--timeout', null).ok, false);
  assert.equal(parseNumericArg('--timeout', '').ok, false);
  assert.equal(parseNumericArg('--timeout', 'abc').ok, false);
  assert.equal(parseNumericArg('--timeout', '-5').ok, false);
  assert.equal(parseNumericArg('--timeout', '1.5', { min: 0, integer: true }).ok, false);
  assert.equal(parseNumericArg('--ttl', 'Infinity', { min: 0, integer: false }).ok, false);
});

test('parseCliArgs parses all supported flags and reports flag/positional errors', () => {
  const full = parseCliArgs([
    '-f',
    '--offline',
    '-q',
    '--json',
    '-h',
    '--hydrate=README.md',
    '--write',
    '--in-place',
    '--vars',
    '--out-dir=out/dir',
    '--out=out/file.md',
    '--cache=tmp/cache.json',
    '--url=https://example.com/docs',
    '--timeout=1200',
    '--ttl=2.5'
  ]);
  assert.equal(full.errors.length, 0);
  assert.equal(full.force, true);
  assert.equal(full.offline, true);
  assert.equal(full.quiet, true);
  assert.equal(full.json, true);
  assert.equal(full.help, true);
  assert.equal(full.hydrate, true);
  assert.equal(full.target, 'README.md');
  assert.equal(full.write, true);
  assert.equal(full.inPlace, true);
  assert.equal(full.vars, true);
  assert.equal(full.outDir, 'out/dir');
  assert.equal(full.out, 'out/file.md');
  assert.equal(full.cachePath, 'tmp/cache.json');
  assert.equal(full.url, 'https://example.com/docs');
  assert.equal(full.timeoutMs, 1200);
  assert.equal(full.ttlMs, 150000);

  const bareHydrate = parseCliArgs(['--hydrate', '--offline']);
  assert.equal(bareHydrate.errors.length, 0);
  assert.equal(bareHydrate.hydrate, true);
  assert.equal(bareHydrate.target, null);

  const errOpts = parseCliArgs([
    '--hydrate=',
    '--out-dir',
    '--out',
    '--cache',
    '--url',
    '--timeout', 'notanumber',
    '--ttl=-1',
    '--unknown-flag',
    'stray-positional'
  ]);
  assert.ok(errOpts.errors.some((e) => e.includes('Missing value for --hydrate=')));
  assert.ok(errOpts.errors.some((e) => e.includes('Missing value for --out-dir')));
  assert.ok(errOpts.errors.some((e) => e.includes('Missing value for --out')));
  assert.ok(errOpts.errors.some((e) => e.includes('Missing value for --cache')));
  assert.ok(errOpts.errors.some((e) => e.includes('Missing value for --url')));
  assert.ok(errOpts.errors.some((e) => e.includes('Invalid numeric value for --timeout')));
  assert.ok(errOpts.errors.some((e) => e.includes('Invalid numeric value for --ttl')));
  assert.ok(errOpts.errors.some((e) => e.includes('Unknown flag: --unknown-flag')));
  assert.ok(errOpts.errors.some((e) => e.includes('Unexpected positional argument: stray-positional')));
});

test('runSyncCli handles --help and invalid flag errors with and without --quiet', async () => {
  const helpOut = await captureConsole(() => runSyncCli(['--help']));
  assert.deepEqual(helpOut.result, { ok: true, help: true });
  assert.equal(helpOut.exitCode, 0);
  assert.ok(helpOut.logs.join('\n').includes('Usage: intercom sync [options]'));

  const quietHelp = await captureConsole(() => runSyncCli(['--help', '--quiet']));
  assert.deepEqual(quietHelp.result, { ok: true, help: true });
  assert.equal(quietHelp.logs.length, 0);

  const errOut = await captureConsole(() => runSyncCli(['--bogus-flag']));
  assert.equal(errOut.result.ok, false);
  assert.equal(errOut.exitCode, 1);
  assert.ok(errOut.errors.some((e) => e.includes('Unknown flag: --bogus-flag')));

  const quietErr = await captureConsole(() => runSyncCli(['--bogus-flag', '--quiet']));
  assert.equal(quietErr.result.ok, false);
  assert.equal(quietErr.exitCode, 1);
  assert.equal(quietErr.logs.length, 0);
  assert.equal(quietErr.errors.length, 0);
});

test('runSyncCli --url supports plain text, --json, --quiet, and error reporting', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/plain' },
    text: async () => 'Hello purified content'
  });

  const plainRes = await captureConsole(() =>
    runSyncCli(['--url', 'https://example.com/page', '--timeout', '2000'], { fetchImpl: mockFetch })
  );
  assert.equal(plainRes.result.ok, true);
  assert.equal(plainRes.exitCode, 0);
  assert.ok(plainRes.logs.join('\n').includes('Hello purified content'));

  const jsonRes = await captureConsole(() =>
    runSyncCli(['--url', 'https://example.com/page', '--json'], { fetchImpl: mockFetch })
  );
  assert.equal(jsonRes.result.ok, true);
  const parsed = JSON.parse(jsonRes.logs.join('\n'));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.url, 'https://example.com/page');

  const quietRes = await captureConsole(() =>
    runSyncCli(['--url', 'https://example.com/page', '--quiet'], { fetchImpl: mockFetch })
  );
  assert.equal(quietRes.result.ok, true);
  assert.equal(quietRes.logs.length, 0);

  // SSRF-blocked loopback URL fails deterministically without network access
  const failRes = await captureConsole(() =>
    runSyncCli(['--url', 'http://127.0.0.1/blocked'])
  );
  assert.equal(failRes.result.ok, false);
  assert.equal(failRes.exitCode, 1);
  assert.ok(failRes.errors.some((e) => e.includes('Error scraping http://127.0.0.1/blocked')));
});

test('runSyncCli default sync summary and --vars output modes', async (t) => {
  const tmpDir = makeTempDir('intercom-sync-summary-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cachePath = path.join(tmpDir, 'cache.json');
  writeSeedCache(cachePath);

  const summary = await captureConsole(() =>
    runSyncCli(['--offline', '--cache', cachePath, '--ttl', '60'])
  );
  assert.ok(summary.result.snapshot);
  assert.ok(summary.logs.join('\n').includes('[LIVE SCRAPE SYNC]'));

  const jsonSummary = await captureConsole(() =>
    runSyncCli(['--offline', '--cache', cachePath, '--json'])
  );
  const parsedSummary = JSON.parse(jsonSummary.logs.join('\n'));
  assert.ok(parsedSummary.defaultModel);

  const varsOut = await captureConsole(() =>
    runSyncCli(['--offline', '--cache', cachePath, '--vars'])
  );
  const parsedVars = JSON.parse(varsOut.logs.join('\n'));
  assert.ok(parsedVars.DEFAULT_MODEL);
});

test('runSyncCli --hydrate supports stdout preview, --out, --in-place, --write/--out-dir, --json, and error handling', async (t) => {
  const tmpDir = makeTempDir('intercom-sync-hydrate-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cachePath = path.join(tmpDir, 'cache.json');
  writeSeedCache(cachePath);

  const tplPath = path.join(tmpDir, 'sample.md');
  fs.writeFileSync(tplPath, 'Default model: {{DEFAULT_MODEL}}\n', 'utf8');

  // 1. Single-file stdout preview
  const preview = await captureConsole(() =>
    runSyncCli(['--offline', '--cache', cachePath, '--hydrate', tplPath])
  );
  assert.equal(preview.exitCode, 0);
  assert.equal(preview.result.hydrated.length, 1);
  assert.equal(preview.result.hydrated[0].destPath, null);
  assert.ok(preview.logs.join('\n').includes('Default model: '));
  assert.doesNotMatch(preview.logs.join('\n'), /\{\{DEFAULT_MODEL\}\}/);

  // 2. --out single-file write
  const outFile = path.join(tmpDir, 'hydrated-out.md');
  const outRes = await captureConsole(() =>
    runSyncCli(['--offline', '--cache', cachePath, '--hydrate', tplPath, '--out', outFile])
  );
  assert.equal(outRes.exitCode, 0);
  assert.equal(outRes.result.hydrated[0].destPath, outFile);
  assert.ok(fs.existsSync(outFile));
  assert.doesNotMatch(fs.readFileSync(outFile, 'utf8'), /\{\{DEFAULT_MODEL\}\}/);

  // 3. --in-place write on temp copy
  const inPlaceFile = path.join(tmpDir, 'in-place.md');
  fs.writeFileSync(inPlaceFile, 'InPlace: {{DEFAULT_MODEL}}\n', 'utf8');
  const inPlaceRes = await captureConsole(() =>
    runSyncCli(['--offline', '--cache', cachePath, '--hydrate', inPlaceFile, '--in-place', '--json'])
  );
  assert.equal(inPlaceRes.exitCode, 0);
  const inPlaceJson = JSON.parse(inPlaceRes.logs.join('\n'));
  assert.equal(inPlaceJson[0].destPath, inPlaceFile);
  assert.doesNotMatch(fs.readFileSync(inPlaceFile, 'utf8'), /\{\{DEFAULT_MODEL\}\}/);

  // 4. --write with --out-dir on contained repo file (writes only inside tmpDir)
  const writeOutDir = path.join(tmpDir, 'hydrated-tree');
  const writeRes = await captureConsole(() =>
    runSyncCli(['--offline', '--cache', cachePath, '--hydrate', path.join(ROOT_DIR, 'README.md'), '--write', '--out-dir', writeOutDir])
  );
  assert.equal(writeRes.exitCode, 0);
  const expectedDest = path.join(writeOutDir, 'README.md');
  assert.equal(writeRes.result.hydrated[0].destPath, expectedDest);
  assert.ok(fs.existsSync(expectedDest));

  // 5. --write rejects uncontained target outside ROOT_DIR
  await assert.rejects(
    () => runSyncCli(['--offline', '--cache', cachePath, '--hydrate', tplPath, '--write', '--out-dir', writeOutDir, '--quiet']),
    /SecurityError/
  );

  // 6. Missing target error
  const missingRes = await captureConsole(() =>
    runSyncCli(['--offline', '--cache', cachePath, '--hydrate', path.join(tmpDir, 'does-not-exist.md')])
  );
  assert.equal(missingRes.result.ok, false);
  assert.equal(missingRes.exitCode, 1);
  assert.ok(missingRes.errors.some((e) => e.includes('Markdown target not found')));

  // 7. --out with multiple default files error
  const defaultFiles = collectDefaultMarkdownFiles();
  assert.ok(defaultFiles.length > 1);
  const multiOutErr = await captureConsole(() =>
    runSyncCli(['--offline', '--cache', cachePath, '--hydrate', '--out', path.join(tmpDir, 'multi.md')])
  );
  assert.equal(multiOutErr.result.ok, false);
  assert.equal(multiOutErr.exitCode, 1);
  assert.ok(multiOutErr.errors.some((e) => e.includes('--out can only be used with a single --hydrate <file> target')));
});

test('Direct CLI execution of src/live-scrape-sync.js, scripts/live-scrape-sync.js shim, and intercom sync', async (t) => {
  const tmpDir = makeTempDir('intercom-sync-cli-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cachePath = path.join(tmpDir, 'cli-cache.json');

  const srcQuiet = await runNodeScript(
    path.join(ROOT_DIR, 'src', 'live-scrape-sync.js'),
    ['--quiet', '--offline', '--cache', cachePath]
  );
  assert.equal(srcQuiet.code, 0);
  assert.equal(srcQuiet.stdout, '', `Expected 0 stdout bytes from src/live-scrape-sync.js --quiet, got: ${srcQuiet.stdout}`);

  const shimQuiet = await runNodeScript(
    path.join(ROOT_DIR, 'scripts', 'live-scrape-sync.js'),
    ['--quiet', '--offline', '--cache', cachePath]
  );
  assert.equal(shimQuiet.code, 0);
  assert.equal(shimQuiet.stdout, '', `Expected 0 stdout bytes from scripts/live-scrape-sync.js --quiet, got: ${shimQuiet.stdout}`);

  const shimHelp = await runNodeScript(
    path.join(ROOT_DIR, 'scripts', 'live-scrape-sync.js'),
    ['--help']
  );
  assert.equal(shimHelp.code, 0);
  assert.ok(shimHelp.stdout.includes('Usage: intercom sync [options]'));

  const intercomSyncVars = await runNodeScript(
    path.join(ROOT_DIR, 'bin', 'intercom.js'),
    ['sync', '--offline', '--vars', '--cache', cachePath]
  );
  assert.equal(intercomSyncVars.code, 0);
  const syncVarsJson = JSON.parse(intercomSyncVars.stdout);
  assert.ok(syncVarsJson.DEFAULT_MODEL);
});

test('npm pack --dry-run includes src/live-scrape-sync.js and excludes scripts/run-coverage.js', () => {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const raw = execFileSync(npmCmd, ['pack', '--dry-run', '--json'], {
    cwd: ROOT_DIR,
    encoding: 'utf8'
  });
  const parsed = JSON.parse(raw);
  assert.ok(Array.isArray(parsed) && parsed.length > 0, 'Expected npm pack --dry-run --json array output');
  const packedPaths = new Set((parsed[0].files || []).map((f) => f.path));

  assert.equal(packedPaths.has('src/live-scrape-sync.js'), true, 'src/live-scrape-sync.js must be included in npm pack');
  assert.equal(packedPaths.has('scripts/run-coverage.js'), false, 'scripts/run-coverage.js must be excluded from npm pack');
  for (const packedPath of packedPaths) {
    assert.equal(packedPath.startsWith('scripts/'), false, `Unexpected dev script packed: ${packedPath}`);
  }
});
