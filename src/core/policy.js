// src/core/policy.js - Offline Local Policy & Guardrail Helper for Bridges and Controllers
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Tightened Windows cmd.exe / .bat metacharacter guard: rejects quotes, parens, whitespace, and shell operators
const UNSAFE_CMD_ARG_REGEX = /[\r\n\0&|;<>^%!"'()\s]/;
// Executable path metacharacter & traversal guards (sliced from PR #36)
const UNSAFE_COMMAND_CHARS_REGEX = /[\0\r\n&|;<>^%!$`(){}\[\]*?~"']/;
const PATH_TRAVERSAL_SEGMENT_REGEX = /(^|[\\/])\.\.([\\/]|$)/;

// ANSI escape sequences (CSI, OSC, 2-byte ESC) and ASCII control characters
const ANSI_ESCAPE_REGEX = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const CONTROL_CHAR_REGEX = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const NEWLINE_REGEX = /[\r\n]/;

const FORBIDDEN_SHELL_BASENAMES = new Set([
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'cmd',
  'cmd.exe',
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'wsl',
  'wsl.exe'
]);

const DEFAULT_ALLOWED_SPAWN_COMMANDS = new Set([
  'opencode',
  'opencode.cmd',
  'opencode.exe',
  'hermes',
  'hermes.exe',
  'hermes.cmd',
  'pi',
  'pi.cmd',
  'pi.exe'
]);

const DEFAULT_ALLOWED_BRIDGE_COMMANDS = new Set([
  'opencode',
  'opencode.cmd',
  'opencode.exe',
  'hermes',
  'hermes.exe',
  'hermes.cmd',
  'pi',
  'pi.cmd',
  'pi.exe',
  'claude',
  'claude.cmd',
  'claude.exe',
  'codex',
  'codex.cmd',
  'codex.exe',
  'gemini',
  'gemini.cmd',
  'gemini.exe',
  'aider',
  'aider.exe'
]);

const NODE_FORBIDDEN_FLAGS = new Set([
  '-',
  '-e',
  '--eval',
  '-i',
  '--interactive',
  '-p',
  '--print',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--input-type',
  '--test',
  '--run',
  '--inspect',
  '--inspect-brk',
  '--inspect-wait',
  '--inspect-port',
  '--env-file',
  '--env-file-if-exists',
  '--experimental-config-file',
  '--entry-url',
  '--experimental-default-config-file',
  '--debug-port'
]);

const NODE_FORBIDDEN_SHORT_FLAG_CHARS = /[epri]/;

const NODE_STANDALONE_INFO_FLAGS = new Set([
  '-v',
  '--version',
  '-h',
  '--help'
]);

const NODE_VALUE_FLAGS = new Set([
  '--conditions',
  '--max-old-space-size',
  '--max-semi-space-size',
  '--max-http-header-size',
  '--stack-size',
  '--openssl-config',
  '--icu-data-dir',
  '--redirect-warnings',
  '--report-dir',
  '--report-directory',
  '--report-filename',
  '--report-signal',
  '--title',
  '--heapsnapshot-signal',
  '--diagnostic-dir',
  '--disable-warning',
  '--dns-result-order',
  '--unhandled-rejections',
  '--cpu-prof-dir',
  '--cpu-prof-name',
  '--cpu-prof-interval',
  '--heap-prof-dir',
  '--heap-prof-name',
  '--heap-prof-interval',
  '--v8-pool-size',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--tls-cipher-list',
  '--network-family-autoselection-attempt-timeout',
  '--build-snapshot-config',
  '--snapshot-blob',
  '--allow-fs-read',
  '--allow-fs-write',
  '--disable-proto',
  '--heapsnapshot-near-heap-limit',
  '--localstorage-file',
  '--max-old-space-size-percentage',
  '--secure-heap',
  '--secure-heap-min',
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-name-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-shard',
  '--test-skip-pattern',
  '--test-timeout',
  '--tls-keylog',
  '--trace-require-module',
  '--use-largepages',
  '--watch-kill-signal',
  '--watch-path',
  '--experimental-default-type',
  '--experimental-sea-config',
  '--experimental-test-isolation'
]);

const DEFAULT_TRUSTED_SENDERS = new Set([
  'master',
  'controller',
  'autowake',
  'intercom',
  'daemon',
  'supervisor'
]);

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseEnvList(envValue) {
  if (typeof envValue !== 'string' || !envValue.trim()) return [];
  return envValue
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function normalizeCommandBasename(command) {
  if (typeof command !== 'string') return '';
  const trimmed = command.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return '';
  return path.basename(trimmed.replace(/\\/g, '/')).toLowerCase();
}

function buildAllowedCommandSet(baseSet, extraList, envVarName) {
  const allowed = new Set(baseSet);
  if (envVarName && process.env[envVarName]) {
    for (const item of parseEnvList(process.env[envVarName])) {
      allowed.add(normalizeCommandBasename(item));
    }
  }
  if (Array.isArray(extraList) || extraList instanceof Set) {
    for (const item of extraList) {
      const normalized = normalizeCommandBasename(String(item || ''));
      if (normalized) allowed.add(normalized);
    }
  }
  allowed.delete('');
  return allowed;
}

/**
 * Validates that a command is non-empty, free of control characters, and matches an explicit executable allowlist.
 * @param {string} command
 * @param {object} [options]
 * @param {Set<string>|string[]} [options.allowedCommands]
 * @param {string} [options.envVar]
 * @param {string} [options.context='command']
 * @param {boolean} [options.blockShells=true]
 * @returns {{ ok: boolean, command?: string, basename?: string, reason?: string }}
 */
function validateAllowedCommand(command, options = {}) {
  const context = options.context || 'command';
  if (typeof command !== 'string' || !command.trim()) {
    return {
      ok: false,
      reason: `Policy guardrail rejected ${context}: an explicit allowlisted executable command is required`
    };
  }
  const trimmed = command.trim();
  if (/[\r\n\0]/.test(trimmed)) {
    return {
      ok: false,
      reason: `Policy guardrail rejected ${context}: control characters are not permitted in executable names`
    };
  }
  if (UNSAFE_COMMAND_CHARS_REGEX.test(trimmed)) {
    return {
      ok: false,
      reason: `Policy guardrail rejected ${context}: shell metacharacters are not permitted in executable paths`
    };
  }
  if (PATH_TRAVERSAL_SEGMENT_REGEX.test(trimmed)) {
    return {
      ok: false,
      reason: `Policy guardrail rejected ${context}: path traversal segments ("..") are not permitted in executable paths`
    };
  }
  if (/[\\/:]/.test(trimmed)) {
    return {
      ok: false,
      reason: `Policy guardrail rejected ${context}: path-prefixed executables are not permitted; specify a bare allowlisted command name resolved from PATH`
    };
  }

  const base = normalizeCommandBasename(trimmed);
  if (!base) {
    return {
      ok: false,
      reason: `Policy guardrail rejected ${context}: unable to resolve executable basename`
    };
  }

  const baseSet = options.baseAllowlist || DEFAULT_ALLOWED_BRIDGE_COMMANDS;
  const allowedSet = options.allowedCommands
    ? buildAllowedCommandSet(new Set(), options.allowedCommands, options.envVar)
    : buildAllowedCommandSet(baseSet, null, options.envVar);

  if (options.blockShells !== false && FORBIDDEN_SHELL_BASENAMES.has(base) && !allowedSet.has(base)) {
    return {
      ok: false,
      reason: `Policy guardrail rejected ${context} "${base}": interactive shell executables are blocked`
    };
  }

  if (!allowedSet.has(base)) {
    return {
      ok: false,
      reason: `Policy guardrail rejected ${context} "${base}": executable is not in the allowlist`
    };
  }

  return { ok: true, command: base, basename: base };
}

/**
 * Validates an argument array for spawning child processes.
 * @param {unknown} args
 * @param {object} [options]
 * @param {string} [options.command]
 * @returns {{ ok: boolean, args?: string[], reason?: string }}
 */
function validateSpawnArgs(args, options = {}) {
  const normalizedArgs = (args === undefined || args === null) ? [] : args;
  if (!Array.isArray(normalizedArgs)) {
    return {
      ok: false,
      reason: 'Policy guardrail rejected spawn args: args must be an array of strings'
    };
  }
  const cmdBase = options && typeof options.command === 'string'
    ? normalizeCommandBasename(options.command)
    : '';
  const isNodeCommand = cmdBase === 'node' || cmdBase === 'node.exe';

  const sanitized = [];
  let seenDoubleDash = false;
  let firstPositional = null;
  let expectingFlagValue = false;

  for (const arg of normalizedArgs) {
    if (typeof arg !== 'string') {
      return {
        ok: false,
        reason: 'Policy guardrail rejected spawn args: every argument must be a string'
      };
    }
    if (/[\r\n\0]/.test(arg)) {
      return {
        ok: false,
        reason: 'Policy guardrail rejected spawn args: argument contains illegal control characters'
      };
    }
    if (isNodeCommand) {
      if (expectingFlagValue) {
        expectingFlagValue = false;
      } else if (!seenDoubleDash && arg === '--') {
        seenDoubleDash = true;
      } else if (!seenDoubleDash && arg.startsWith('--')) {
        const eqIdx = arg.indexOf('=');
        const rawFlag = (eqIdx !== -1 ? arg.slice(0, eqIdx) : arg).toLowerCase();
        const normalizedFlag = rawFlag.replace(/_/g, '-');
        if (NODE_FORBIDDEN_FLAGS.has(normalizedFlag) || normalizedFlag.startsWith('--inspect')) {
          return {
            ok: false,
            reason: `Policy guardrail rejected spawn args: Node.js flag "${normalizedFlag}" is not permitted`
          };
        }
        if (eqIdx === -1 && NODE_VALUE_FLAGS.has(normalizedFlag)) {
          expectingFlagValue = true;
        }
      } else if (!seenDoubleDash && arg.startsWith('-')) {
        const eqIdx = arg.indexOf('=');
        const rawFlag = (eqIdx !== -1 ? arg.slice(0, eqIdx) : arg).toLowerCase();
        if (
          rawFlag === '-' ||
          NODE_FORBIDDEN_FLAGS.has(rawFlag) ||
          NODE_FORBIDDEN_SHORT_FLAG_CHARS.test(rawFlag.slice(1))
        ) {
          return {
            ok: false,
            reason: `Policy guardrail rejected spawn args: Node.js flag "${rawFlag}" is not permitted`
          };
        }
        if (eqIdx === -1 && arg === '-C') {
          expectingFlagValue = true;
        }
      } else if (firstPositional === null && arg.trim() !== '') {
        firstPositional = arg;
        if (firstPositional === '-') {
          return {
            ok: false,
            reason: 'Policy guardrail rejected spawn args: Node.js flag "-" (stdin execution) is not permitted'
          };
        }
        if (firstPositional.toLowerCase() === 'inspect') {
          return {
            ok: false,
            reason: 'Policy guardrail rejected spawn args: Node.js subcommand "inspect" is not permitted'
          };
        }
      }
    }
    sanitized.push(arg);
  }

  if (isNodeCommand && firstPositional === null) {
    const isStandaloneInfoOnly =
      sanitized.length > 0 &&
      sanitized.every((arg) => NODE_STANDALONE_INFO_FLAGS.has(arg));
    if (!isStandaloneInfoOnly) {
      return {
        ok: false,
        reason: 'Policy guardrail rejected spawn args: Node.js invocation requires an explicit script path (implicit stdin execution is not permitted)'
      };
    }
  }

  return { ok: true, args: sanitized };
}

/**
 * Resolves the trusted sender allowlist and checks whether a sender is authorized.
 * @param {string} sender
 * @param {object} [options]
 * @param {string[]|Set<string>} [options.trustedSenders]
 * @returns {{ ok: boolean, sender?: string, reason?: string }}
 */
function validateTrustedSender(sender, options = {}) {
  if (typeof sender !== 'string' || !sender.trim()) {
    return {
      ok: false,
      reason: 'Policy guardrail rejected message: missing sender identity'
    };
  }
  const normalized = sender.trim().toLowerCase();
  if (normalized === 'unknown') {
    return {
      ok: false,
      reason: 'Policy guardrail rejected message: anonymous/unknown sender is not trusted'
    };
  }

  let allowlist;
  if (options.trustedSenders !== undefined) {
    allowlist = new Set();
    for (const s of options.trustedSenders) {
      if (typeof s === 'string' && s.trim()) {
        allowlist.add(s.trim().toLowerCase());
      }
    }
  } else if (process.env.INTERCOM_TRUSTED_SENDERS !== undefined) {
    allowlist = new Set(parseEnvList(process.env.INTERCOM_TRUSTED_SENDERS));
  } else {
    allowlist = DEFAULT_TRUSTED_SENDERS;
  }

  if (!allowlist.has(normalized)) {
    return {
      ok: false,
      reason: `Policy guardrail rejected message from untrusted sender "${normalized}"`
    };
  }

  return { ok: true, sender: normalized };
}

/**
 * Sanitizes stdin payloads by rejecting embedded newline injection and stripping ANSI escapes & control characters.
 * @param {unknown} rawText
 * @param {object} [options]
 * @param {boolean} [options.rejectNewlines=true]
 * @returns {{ ok: boolean, value?: string, reason?: string }}
 */
function sanitizeStdinPayload(rawText, options = {}) {
  if (typeof rawText !== 'string') {
    return {
      ok: false,
      reason: 'Policy guardrail rejected stdin payload: payload must be a string'
    };
  }

  const rejectNewlines = options.rejectNewlines !== false;
  if (rejectNewlines && NEWLINE_REGEX.test(rawText)) {
    return {
      ok: false,
      reason: 'Policy guardrail rejected stdin payload: embedded newline injection is prohibited'
    };
  }

  let cleaned = rawText.replace(ANSI_ESCAPE_REGEX, '');
  if (!rejectNewlines) {
    cleaned = cleaned.replace(/[\r\n]+/g, ' ');
  }
  cleaned = cleaned.replace(CONTROL_CHAR_REGEX, '');

  return { ok: true, value: cleaned };
}

/**
 * Creates a null-prototype map of agent spawn profiles, blocking prototype-pollution keys.
 * @param {object} defaultProfiles
 * @param {object} [customProfiles]
 * @returns {Record<string, object>}
 */
function createSafeProfileMap(defaultProfiles, customProfiles = {}) {
  const map = Object.create(null);

  const assignFrom = (source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return;
    for (const key of Object.keys(source)) {
      const normalized = String(key).toLowerCase().trim();
      if (!normalized || PROTOTYPE_POLLUTION_KEYS.has(normalized)) continue;
      const val = source[key];
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      map[normalized] = { ...val };
    }
  };

  assignFrom(defaultProfiles);
  assignFrom(customProfiles);
  return map;
}

/**
 * Performs an own-property lookup on a safe profile map.
 * @param {Record<string, object>} profilesMap
 * @param {string} key
 * @returns {object|null}
 */
function getSafeProfile(profilesMap, key) {
  if (!profilesMap || typeof key !== 'string') return null;
  const normalized = key.toLowerCase().trim();
  if (!normalized || PROTOTYPE_POLLUTION_KEYS.has(normalized)) return null;
  if (!Object.prototype.hasOwnProperty.call(profilesMap, normalized)) return null;
  return profilesMap[normalized];
}

/**
 * Checks whether a hostname resolves syntactically to a loopback interface.
 * @param {string} hostname
 * @returns {boolean}
 */
function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host === '127.0.0.1') return true;
  if (/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(host)) {
    const parts = host.split('.').map(Number);
    return parts.every((n) => n >= 0 && n <= 255);
  }
  return false;
}

/**
 * Validates an HTTP(S) endpoint URL against loopback rules or an explicit host allowlist.
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {string[]} [options.allowedProtocols=['http:']]
 * @param {string[]|Set<string>} [options.allowlistedHosts]
 * @param {string} [options.allowlistEnvVar]
 * @param {string} [options.context='endpoint URL']
 * @returns {{ ok: boolean, url?: string, parsed?: URL, reason?: string }}
 */
function validateEndpointUrl(rawUrl, options = {}) {
  const context = options.context || 'endpoint URL';
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, reason: `Policy guardrail rejected ${context}: URL must be a non-empty string` };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: `Policy guardrail rejected ${context}: invalid URL format` };
  }

  const allowedProtocols = Array.isArray(options.allowedProtocols) && options.allowedProtocols.length > 0
    ? options.allowedProtocols
    : ['http:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    return {
      ok: false,
      reason: `Policy guardrail rejected ${context}: protocol "${parsed.protocol}" is not permitted (allowed: ${allowedProtocols.join(', ')})`
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: `Policy guardrail rejected ${context}: embedded URL credentials are not permitted`
    };
  }

  const hostLower = parsed.hostname.toLowerCase();
  const hostWithPortLower = parsed.host.toLowerCase();

  if (isLoopbackHostname(hostLower)) {
    return { ok: true, url: parsed.toString().replace(/\/$/, ''), parsed };
  }

  const allowlisted = new Set();
  if (options.allowlistEnvVar && process.env[options.allowlistEnvVar]) {
    for (const h of parseEnvList(process.env[options.allowlistEnvVar])) {
      allowlisted.add(h);
    }
  }
  if (Array.isArray(options.allowlistedHosts) || options.allowlistedHosts instanceof Set) {
    for (const h of options.allowlistedHosts) {
      if (typeof h === 'string' && h.trim()) {
        allowlisted.add(h.trim().toLowerCase());
      }
    }
  }

  if (allowlisted.has(hostLower) || allowlisted.has(hostWithPortLower)) {
    return { ok: true, url: parsed.toString().replace(/\/$/, ''), parsed };
  }

  return {
    ok: false,
    reason: `Policy guardrail rejected ${context}: non-loopback host "${hostLower}" is not allowlisted`
  };
}

/**
 * Returns true if an error represents a blocked HTTP redirect.
 * @param {unknown} err
 * @returns {boolean}
 */
function isRedirectBlockedError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === 'ERR_REDIRECT_BLOCKED') return true;
  const candidates = [err, err.cause];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    if (candidate.code === 'ERR_REDIRECT_BLOCKED' || candidate.code === 'UND_ERR_REDIRECT') {
      return true;
    }
    const msg = typeof candidate.message === 'string' ? candidate.message : '';
    if (/unexpected redirect|redirect(?:s)?\s+(?:are\s+)?(?:not\s+permitted|not\s+allowed|blocked|rejected)/i.test(msg)) {
      return true;
    }
  }
  return false;
}

function createRedirectBlockedError(context = 'endpoint URL', cause = undefined) {
  const err = new Error(`Policy guardrail rejected ${context}: HTTP redirects are not permitted`);
  err.code = 'ERR_REDIRECT_BLOCKED';
  if (cause !== undefined) {
    err.cause = cause;
  }
  return err;
}

/**
 * Validates an endpoint URL via validateEndpointUrl and performs a fetch with
 * non-overridable `redirect: 'error'`. Rejects any redirect error or 3xx response
 * with an ERR_REDIRECT_BLOCKED error.
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {string[]} [options.allowedProtocols=['http:']]
 * @param {string[]|Set<string>} [options.allowlistedHosts]
 * @param {string} [options.allowlistEnvVar]
 * @param {string} [options.context='endpoint URL']
 * @param {object} [options.fetchOptions]
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetchImpl]
 * @returns {Promise<Response>}
 */
async function fetchValidatedEndpoint(rawUrl, options = {}) {
  const context = options.context || 'endpoint URL';
  const urlCheck = validateEndpointUrl(rawUrl, {
    allowedProtocols: options.allowedProtocols,
    allowlistedHosts: options.allowlistedHosts,
    allowlistEnvVar: options.allowlistEnvVar,
    context
  });
  if (!urlCheck.ok) {
    const err = new Error(urlCheck.reason);
    err.code = 'ERR_ENDPOINT_POLICY_BLOCKED';
    throw err;
  }

  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const callerFetchOptions = options.fetchOptions && typeof options.fetchOptions === 'object'
    ? { ...options.fetchOptions }
    : {};
  if (!callerFetchOptions.signal && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
    callerFetchOptions.signal = AbortSignal.timeout(options.timeoutMs);
  }
  // Enforce non-overridable redirect rejection
  callerFetchOptions.redirect = 'error';

  let res;
  try {
    res = await fetchImpl(urlCheck.url, callerFetchOptions);
  } catch (err) {
    if (isRedirectBlockedError(err)) {
      throw createRedirectBlockedError(context, err);
    }
    throw err;
  }

  if (res && typeof res.status === 'number' && res.status >= 300 && res.status < 400) {
    try { await res.body?.cancel(); } catch {}
    throw createRedirectBlockedError(context);
  }

  return res;
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Checks whether a billable cloud wake call is authorized via explicit opt-in or caller token.
 * Never includes secret values in rejection reasons.
 * @param {object} [options]
 * @param {string} [options.callerToken]
 * @returns {{ ok: boolean, reason?: string }}
 */
function authorizeCloudWake(options = {}) {
  if (process.env.INTERCOM_ALLOW_CLOUD_WAKE === '1') {
    return { ok: true };
  }

  const expectedToken = process.env.INTERCOM_CLOUD_WAKE_TOKEN;
  const providedToken = options && typeof options.callerToken === 'string' ? options.callerToken : '';
  if (expectedToken && timingSafeTokenEqual(providedToken, expectedToken)) {
    return { ok: true };
  }

  return {
    ok: false,
    reason: 'Policy guardrail blocked cloud wake: requires INTERCOM_ALLOW_CLOUD_WAKE=1 or an authorized caller token'
  };
}

class SlidingWindowRateLimiter {
  constructor(options = {}) {
    this.maxRequests = Number.isFinite(options.maxRequests) && options.maxRequests > 0 ? options.maxRequests : 3;
    this.windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0 ? options.windowMs : 60 * 1000;
    this.timestamps = [];
  }

  consume(now = Date.now(), overrides = {}) {
    const maxReq = Number.isFinite(overrides.maxRequests) && overrides.maxRequests > 0
      ? overrides.maxRequests
      : this.maxRequests;
    const winMs = Number.isFinite(overrides.windowMs) && overrides.windowMs > 0
      ? overrides.windowMs
      : this.windowMs;

    const cutoff = now - winMs;
    while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
      this.timestamps.shift();
    }

    if (this.timestamps.length >= maxReq) {
      return {
        ok: false,
        remaining: 0,
        reason: `Policy guardrail blocked cloud wake: rate limit exceeded (${maxReq} requests per ${winMs}ms)`
      };
    }

    this.timestamps.push(now);
    return {
      ok: true,
      remaining: Math.max(0, maxReq - this.timestamps.length)
    };
  }

  reset() {
    this.timestamps = [];
  }
}

/**
 * Validates that a local config file is not a symlink, is a regular file, and is not
 * world-writable (or group-writable when checkGroupWritable is enabled).
 * Sliced & hardened from PR #36.
 * @param {string} filePath
 * @param {object} [options]
 * @param {boolean} [options.checkGroupWritable=true]
 * @returns {{ ok: boolean, stat?: fs.Stats, reason?: string }}
 */
function assertSafeConfigFile(filePath, options = {}) {
  const checkGroupWritable = options.checkGroupWritable !== false;
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, reason: 'Invalid config file path' };
  }
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    return { ok: false, code: err && err.code, reason: `Unable to stat config file "${filePath}": ${err.message}` };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: `Unsafe config file "${filePath}": symlinks are rejected` };
  }
  if (!st.isFile()) {
    return { ok: false, reason: `Unsafe config file "${filePath}": must be a regular file` };
  }
  if (process.platform !== 'win32') {
    const mode = st.mode & 0o777;
    if ((mode & 0o002) !== 0) {
      return { ok: false, reason: `Unsafe config file "${filePath}": file is world-writable (mode ${mode.toString(8)})` };
    }
    if (checkGroupWritable && (mode & 0o020) !== 0) {
      return { ok: false, reason: `Unsafe config file "${filePath}": file is group-writable (mode ${mode.toString(8)})` };
    }
  }
  return { ok: true, stat: st };
}

module.exports = {
  UNSAFE_CMD_ARG_REGEX,
  UNSAFE_COMMAND_CHARS_REGEX,
  PATH_TRAVERSAL_SEGMENT_REGEX,
  FORBIDDEN_SHELL_BASENAMES,
  DEFAULT_ALLOWED_SPAWN_COMMANDS,
  DEFAULT_ALLOWED_BRIDGE_COMMANDS,
  NODE_FORBIDDEN_FLAGS,
  DEFAULT_TRUSTED_SENDERS,
  validateAllowedCommand,
  validateSpawnArgs,
  validateTrustedSender,
  sanitizeStdinPayload,
  createSafeProfileMap,
  getSafeProfile,
  isLoopbackHostname,
  validateEndpointUrl,
  isRedirectBlockedError,
  fetchValidatedEndpoint,
  authorizeCloudWake,
  assertSafeConfigFile,
  SlidingWindowRateLimiter
};
