// src/controllers/spawner.js - On-Demand Dynamic Agent Process Auto-Spawner
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { tryAutoSpawnPiBroker } = require('../bridges/pi-intercom');
const { getMeshDir } = require('../config');
const {
  UNSAFE_CMD_ARG_REGEX,
  DEFAULT_ALLOWED_SPAWN_COMMANDS,
  validateAllowedCommand,
  validateSpawnArgs,
  createSafeProfileMap,
  getSafeProfile,
  validateEndpointUrl,
  fetchValidatedEndpoint,
  assertSafeConfigFile
} = require('../core/policy');
const { metrics, logStructuredError } = require('../core/metrics');

function getConfigFile() {
  return path.join(path.dirname(getMeshDir()), 'agents.config.json');
}

const DEFAULT_PROFILES = {
  opencode: {
    name: 'OpenCode API Server',
    command: process.platform === 'win32' ? 'opencode.cmd' : 'opencode',
    fallbackCommand: 'opencode',
    args: ['serve', '--port', '4096'],
    port: 4096,
    checkEndpoint: 'http://127.0.0.1:4096/session'
  },
  hermes: {
    name: 'Hermes Agent Gateway',
    command: process.platform === 'win32' ? 'hermes.exe' : 'hermes',
    fallbackCommand: 'hermes',
    args: ['gateway'],
    port: 8000,
    checkEndpoint: 'http://127.0.0.1:8000/v1/models'
  },
  pi: {
    name: 'Pi Coding Agent Broker',
    type: 'custom-broker'
  }
};

function getProfiles() {
  let custom = {};
  const configFile = getConfigFile();
  const safeCheck = assertSafeConfigFile(configFile);
  if (!safeCheck.ok) {
    if (safeCheck.code !== 'ENOENT') {
      console.warn(`[Spawner] Ignoring unsafe agents.config.json: ${safeCheck.reason}`);
      metrics.recordControllerConfigError('agents_config', 'unsafe_file');
      logStructuredError({
        event: 'config_unsafe',
        subsystem: 'spawner',
        errorCode: safeCheck.code,
        message: `Ignoring unsafe agents.config.json: ${safeCheck.reason}`
      });
    }
    return createSafeProfileMap(DEFAULT_PROFILES, custom);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      custom = parsed;
    } else {
      metrics.recordControllerConfigError('agents_config', 'invalid_schema');
      logStructuredError({
        event: 'config_invalid_schema',
        subsystem: 'spawner',
        message: 'agents.config.json must contain a top-level JSON object'
      });
    }
  } catch (err) {
    metrics.recordControllerConfigError('agents_config', 'parse_error');
    logStructuredError({
      event: 'config_parse_error',
      subsystem: 'spawner',
      err,
      message: `Failed to parse agents.config.json: ${err && err.message ? err.message : 'invalid JSON'}`
    });
  }
  return createSafeProfileMap(DEFAULT_PROFILES, custom);
}

async function isEndpointReady(url, timeoutMs = 1000) {
  try {
    const res = await fetchValidatedEndpoint(url, {
      allowedProtocols: ['http:'],
      context: 'spawner checkEndpoint',
      timeoutMs
    });
    if (res.status >= 300 && res.status < 400) {
      try { await res.body?.cancel(); } catch {}
      return false;
    }
    try { await res.body?.cancel(); } catch {}
    return res.ok || res.status < 500;
  } catch {
    return false;
  }
}

function resolveCommandInvocation(command, args, options = {}) {
  const safeArgs = Array.isArray(args) ? args.map(String) : [];
  const platform = (options && options.platform) || process.platform;
  const isWinBatch = platform === 'win32' && /\.(cmd|bat)$/i.test(String(command || ''));

  if (isWinBatch) {
    if (UNSAFE_CMD_ARG_REGEX.test(String(command))) {
      throw new Error(`Unsafe batch command rejected: ${command}`);
    }
    for (const arg of safeArgs) {
      if (UNSAFE_CMD_ARG_REGEX.test(arg)) {
        throw new Error(`Unsafe command argument rejected for batch shim: ${arg}`);
      }
    }
    return {
      file: process.env.ComSpec || 'cmd.exe',
      spawnArgs: ['/d', '/c', command, ...safeArgs]
    };
  }

  return {
    file: command,
    spawnArgs: safeArgs
  };
}

async function launchChild(command, args, spawnOptions) {
  const { file, spawnArgs } = resolveCommandInvocation(command, args);
  let spawnError = null;
  let exited = false;
  let exitCode = null;
  let exitSignal = null;

  const child = cp.spawn(file, spawnArgs, {
    ...spawnOptions,
    shell: false
  });

  child.on('error', (err) => {
    spawnError = err;
  });

  child.on('exit', (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });

  if (typeof child.unref === 'function') {
    child.unref();
  }

  // Yield a short tick so synchronous/immediate ENOENT/EINVAL 'error' events surface before polling
  await new Promise((r) => setTimeout(r, 25));

  return {
    child,
    getError: () => spawnError,
    hasExited: () => exited,
    getExitCode: () => exitCode,
    getExitSignal: () => exitSignal
  };
}

async function spawnAgent(agentName, options = {}) {
  if (typeof agentName !== 'string' || !agentName.trim()) {
    const error = 'Agent name must be a non-empty string';
    metrics.recordSpawnOutcome('unknown', 'blocked');
    logStructuredError({
      event: 'spawn_invalid_agent',
      subsystem: 'spawner',
      message: error
    });
    return { success: false, error };
  }

  const clean = agentName.toLowerCase().trim();
  const profiles = getProfiles();
  const profile = getSafeProfile(profiles, clean);

  if (!profile) {
    const error = `No spawn profile found for "${clean}". Create one in agents.config.json`;
    metrics.recordSpawnOutcome(clean, 'not_found');
    logStructuredError({
      event: 'spawn_profile_not_found',
      subsystem: 'spawner',
      message: error
    });
    return { success: false, error };
  }

  // Handle Pi broker
  if (profile.type === 'custom-broker' || clean === 'pi') {
    const spawned = tryAutoSpawnPiBroker();
    metrics.recordSpawnOutcome(clean, spawned ? 'started' : 'failed');
    if (!spawned) {
      logStructuredError({
        event: 'spawn_failed',
        subsystem: 'spawner',
        message: `Failed to auto-spawn Pi broker for "${clean}"`
      });
    }
    return { success: spawned, method: 'pi-broker-spawn', target: clean };
  }

  // Validate checkEndpoint (loopback http only)
  if (profile.checkEndpoint !== undefined && profile.checkEndpoint !== null && profile.checkEndpoint !== '') {
    const endpointCheck = validateEndpointUrl(profile.checkEndpoint, {
      allowedProtocols: ['http:'],
      context: `spawner checkEndpoint for "${clean}"`
    });
    if (!endpointCheck.ok) {
      metrics.recordSpawnOutcome(clean, 'blocked');
      logStructuredError({
        event: 'spawn_blocked',
        subsystem: 'spawner',
        message: endpointCheck.reason
      });
      return { success: false, error: endpointCheck.reason };
    }
  }

  // Validate command, fallbackCommand, and args against explicit allowlist
  const cmdCheck = validateAllowedCommand(profile.command, {
    baseAllowlist: DEFAULT_ALLOWED_SPAWN_COMMANDS,
    allowedCommands: options && options.allowedCommands,
    envVar: 'INTERCOM_ALLOWED_SPAWN_COMMANDS',
    context: `spawner command for "${clean}"`
  });
  if (!cmdCheck.ok) {
    metrics.recordSpawnOutcome(clean, 'blocked');
    logStructuredError({
      event: 'spawn_blocked',
      subsystem: 'spawner',
      message: cmdCheck.reason
    });
    return { success: false, error: cmdCheck.reason };
  }

  let validatedFallback = null;
  let validatedFallbackBasename = null;
  if (profile.fallbackCommand !== undefined && profile.fallbackCommand !== null && profile.fallbackCommand !== '') {
    const fbCheck = validateAllowedCommand(profile.fallbackCommand, {
      baseAllowlist: DEFAULT_ALLOWED_SPAWN_COMMANDS,
      allowedCommands: options && options.allowedCommands,
      envVar: 'INTERCOM_ALLOWED_SPAWN_COMMANDS',
      context: `spawner fallbackCommand for "${clean}"`
    });
    if (!fbCheck.ok) {
      metrics.recordSpawnOutcome(clean, 'blocked');
      logStructuredError({
        event: 'spawn_blocked',
        subsystem: 'spawner',
        message: fbCheck.reason
      });
      return { success: false, error: fbCheck.reason };
    }
    validatedFallback = fbCheck.command;
    validatedFallbackBasename = fbCheck.basename;
  }

  const argsCheck = validateSpawnArgs(profile.args, { command: cmdCheck.basename });
  if (!argsCheck.ok) {
    metrics.recordSpawnOutcome(clean, 'blocked');
    logStructuredError({
      event: 'spawn_blocked',
      subsystem: 'spawner',
      message: argsCheck.reason
    });
    return { success: false, error: argsCheck.reason };
  }
  if (validatedFallbackBasename && validatedFallbackBasename !== cmdCheck.basename) {
    const fbArgsCheck = validateSpawnArgs(profile.args, { command: validatedFallbackBasename });
    if (!fbArgsCheck.ok) {
      metrics.recordSpawnOutcome(clean, 'blocked');
      logStructuredError({
        event: 'spawn_blocked',
        subsystem: 'spawner',
        message: fbArgsCheck.reason
      });
      return { success: false, error: fbArgsCheck.reason };
    }
  }
  const args = argsCheck.args;

  // Check if already running
  if (!options.force && profile.checkEndpoint && await isEndpointReady(profile.checkEndpoint, 800)) {
    metrics.recordSpawnOutcome(clean, 'already_running');
    return { success: true, message: `${profile.name} is already online`, alreadyRunning: true, port: profile.port };
  }

  console.log(`🚀 [AUTO-SPAWN] Launching agent process: "${profile.name}" (${cmdCheck.command} ${args.join(' ')})...`);

  const spawnOptions = {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: !options.visible
  };

  try {
    let fallbackAttempted = false;
    let launch = await launchChild(cmdCheck.command, args, spawnOptions);
    let err = launch.getError();

    if (err && (err.code === 'ENOENT' || err.code === 'EINVAL') && !fallbackAttempted && validatedFallback && validatedFallback !== cmdCheck.command) {
      fallbackAttempted = true;
      launch = await launchChild(validatedFallback, args, spawnOptions);
      err = launch.getError();
    }

    if (err) {
      const error = `Failed to spawn ${profile.name}: ${err.message}`;
      metrics.recordSpawnOutcome(clean, 'failed');
      logStructuredError({
        event: 'spawn_failed',
        subsystem: 'spawner',
        err,
        message: error
      });
      return { success: false, error };
    }

    if (!profile.checkEndpoint) {
      if (launch.hasExited()) {
        const exitCode = launch.getExitCode();
        const error = `${profile.name} exited early during startup (exit code: ${exitCode})`;
        metrics.recordSpawnOutcome(clean, 'exited_early');
        logStructuredError({
          event: 'spawn_exited_early',
          subsystem: 'spawner',
          message: error
        });
        return { success: false, error, pid: launch.child.pid, exitCode };
      }
      metrics.recordSpawnOutcome(clean, 'started');
      return { success: true, message: `Spawned ${profile.name} (process started)`, pid: launch.child.pid };
    }

    // Wait up to 5s for the port/endpoint to become ready
    const start = Date.now();
    const maxWait = options.timeoutMs || 5000;
    while (Date.now() - start < maxWait) {
      if (launch.getError()) {
        const asyncErr = launch.getError();
        if ((asyncErr.code === 'ENOENT' || asyncErr.code === 'EINVAL') && !fallbackAttempted && validatedFallback && validatedFallback !== cmdCheck.command) {
          fallbackAttempted = true;
          const fallbackLaunch = await launchChild(validatedFallback, args, spawnOptions);
          if (fallbackLaunch.getError()) {
            const error = `Failed to spawn ${profile.name}: ${fallbackLaunch.getError().message}`;
            metrics.recordSpawnOutcome(clean, 'failed');
            logStructuredError({
              event: 'spawn_failed',
              subsystem: 'spawner',
              err: fallbackLaunch.getError(),
              message: error
            });
            return { success: false, error };
          }
          launch = fallbackLaunch;
        } else {
          const error = `Failed to spawn ${profile.name}: ${asyncErr.message}`;
          metrics.recordSpawnOutcome(clean, 'failed');
          logStructuredError({
            event: 'spawn_failed',
            subsystem: 'spawner',
            err: asyncErr,
            message: error
          });
          return { success: false, error };
        }
      }

      if (await isEndpointReady(profile.checkEndpoint, 500)) {
        console.log(`✅ [AUTO-SPAWN READY] "${profile.name}" is now online and accepting commands!`);
        metrics.recordSpawnOutcome(clean, 'ready');
        return { success: true, message: `Spawned ${profile.name} successfully`, pid: launch.child.pid, port: profile.port };
      }

      if (launch.hasExited()) {
        const exitCode = launch.getExitCode();
        const error = `${profile.name} exited early before ${profile.checkEndpoint} became ready (exit code: ${exitCode})`;
        metrics.recordSpawnOutcome(clean, 'exited_early');
        logStructuredError({
          event: 'spawn_exited_early',
          subsystem: 'spawner',
          message: error
        });
        return { success: false, error, pid: launch.child.pid, exitCode };
      }

      await new Promise(r => setTimeout(r, 400));
    }

    const exitCode = launch.getExitCode();
    const timeoutError = `Timed out waiting for ${profile.name} at ${profile.checkEndpoint} after ${maxWait}ms`;
    metrics.recordSpawnOutcome(clean, 'timeout');
    logStructuredError({
      event: 'spawn_timeout',
      subsystem: 'spawner',
      errorCode: 'ETIMEDOUT',
      message: timeoutError
    });
    return {
      success: false,
      timedOut: true,
      error: timeoutError,
      pid: launch.child.pid,
      exitCode
    };
  } catch (err) {
    const error = `Failed to spawn ${profile.name}: ${err.message}`;
    metrics.recordSpawnOutcome(clean, 'failed');
    logStructuredError({
      event: 'spawn_failed',
      subsystem: 'spawner',
      err,
      message: error
    });
    return { success: false, error };
  }
}

module.exports = {
  spawnAgent,
  getProfiles,
  isEndpointReady,
  resolveCommandInvocation,
  UNSAFE_CMD_ARG_REGEX
};
