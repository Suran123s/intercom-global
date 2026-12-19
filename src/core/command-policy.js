// src/core/command-policy.js - Command Allowlist & Safe Spawn Policy
const fs = require('fs');
const path = require('path');

const DEFAULT_ALLOWED_COMMANDS = Object.freeze([
  'node',
  'claude',
  'codex',
  'gemini',
  'opencode',
  'pi',
  'hermes'
]);

// Shell metacharacters and control characters prohibited in executable paths/names
const UNSAFE_COMMAND_CHARS_REGEX = /[\0\r\n&|;<>^%!$`(){}\[\]*?~"']/;
const PATH_TRAVERSAL_SEGMENT_REGEX = /(^|[\\/])\.\.([\\/]|$)/;

/**
 * Normalizes an executable name by taking its basename and stripping common
 * Windows executable extensions (.exe, .cmd, .bat).
 * @param {string} rawCommand
 * @returns {string}
 */
function normalizeExecutableName(rawCommand) {
  const normalizedPath = String(rawCommand).replace(/\\/g, '/');
  const base = path.posix.basename(normalizedPath).toLowerCase();
  return base.replace(/\.(exe|cmd|bat)$/i, '');
}

/**
 * Builds the effective set of allowed executable basenames from the default
 * allowlist plus any comma-separated entries in INTERCOM_ALLOWED_COMMANDS.
 * @param {object} [env=process.env]
 * @returns {Set<string>}
 */
function getAllowedCommands(env = process.env) {
  const allowed = new Set(DEFAULT_ALLOWED_COMMANDS);
  const raw = env && typeof env.INTERCOM_ALLOWED_COMMANDS === 'string'
    ? env.INTERCOM_ALLOWED_COMMANDS
    : '';

  if (raw.trim()) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (
        UNSAFE_COMMAND_CHARS_REGEX.test(trimmed) ||
        trimmed.includes('..') ||
        trimmed.includes('/') ||
        trimmed.includes('\\')
      ) {
        continue;
      }
      const normalized = normalizeExecutableName(trimmed);
      if (normalized) {
        allowed.add(normalized);
      }
    }
  }

  return allowed;
}

/**
 * Validates a command, its arguments, and spawn options against the command policy.
 * Always enforces shell: false and rejects non-allowlisted executables, shell
 * metacharacters, path traversal, and invalid argument arrays.
 *
 * @param {string} command
 * @param {string[]} [args=[]]
 * @param {object} [options={}]
 * @returns {{ command: string, args: string[], executable: string, spawnOptions: object }}
 */
function validateCommandPolicy(command, args = [], options = {}) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('Command policy violation: command must be a non-empty string');
  }

  const trimmedCommand = command.trim();

  if (UNSAFE_COMMAND_CHARS_REGEX.test(trimmedCommand)) {
    throw new Error(
      `Command policy violation: unsafe characters or shell metacharacters rejected in command "${trimmedCommand.replace(/\0/g, '\\0')}"`
    );
  }

  if (trimmedCommand.includes('..') || PATH_TRAVERSAL_SEGMENT_REGEX.test(trimmedCommand)) {
    throw new Error(
      `Command policy violation: path traversal rejected in command "${trimmedCommand}"`
    );
  }

  if (options && options.shell !== undefined && options.shell !== false) {
    throw new Error('Command policy violation: shell: true execution is prohibited; shell must be false');
  }

  if (!Array.isArray(args)) {
    throw new Error('Command policy violation: args must be an array of strings');
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== 'string') {
      throw new Error(`Command policy violation: args[${i}] must be a string`);
    }
    if (arg.includes('\0')) {
      throw new Error(`Command policy violation: args[${i}] contains illegal null byte`);
    }
  }

  const executable = normalizeExecutableName(trimmedCommand);
  const allowedSet = options && options.allowedCommands instanceof Set
    ? options.allowedCommands
    : getAllowedCommands(options && options.env ? options.env : process.env);

  if (!executable || !allowedSet.has(executable)) {
    throw new Error(
      `Command policy violation: executable "${executable || trimmedCommand}" is not in the allowed command list. ` +
      `To permit custom agent binaries, add "${executable || trimmedCommand}" to INTERCOM_ALLOWED_COMMANDS.`
    );
  }

  const spawnOptions = {
    ...(options && typeof options === 'object' ? options : {}),
    shell: false
  };
  delete spawnOptions.allowedCommands;
  delete spawnOptions.env;

  return {
    command: trimmedCommand,
    args: [...args],
    executable,
    spawnOptions
  };
}

/**
 * Verifies that a configuration file (e.g. agents.config.json) is owned by the
 * current user and is not world-writable on POSIX systems before loading.
 *
 * @param {string} filePath
 * @param {object} [options={}]
 * @returns {boolean}
 */
function assertSafeConfigFile(filePath, options = {}) {
  const platform = (options && options.platform) || process.platform;
  if (platform === 'win32') {
    return true;
  }

  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Unsafe config file "${filePath}": path is not a regular file`);
  }

  // Reject world-writable files (mode bit 0o002)
  if ((stat.mode & 0o002) !== 0) {
    const octalMode = (stat.mode & 0o777).toString(8).padStart(3, '0');
    throw new Error(
      `Unsafe config file "${filePath}": file is world-writable (mode 0${octalMode}). ` +
      `Run chmod o-w "${filePath}" to restrict write permissions.`
    );
  }

  const currentUid = options && typeof options.currentUid === 'number'
    ? options.currentUid
    : (typeof process.getuid === 'function' ? process.getuid() : null);

  if (currentUid !== null && stat.uid !== currentUid) {
    throw new Error(
      `Unsafe config file "${filePath}": file is owned by uid ${stat.uid}, expected current user uid ${currentUid}`
    );
  }

  return true;
}

module.exports = {
  DEFAULT_ALLOWED_COMMANDS,
  normalizeExecutableName,
  getAllowedCommands,
  validateCommandPolicy,
  assertSafeConfigFile
};
