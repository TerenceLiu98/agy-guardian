import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ALLOWED_AGY_MODES,
  ALLOWED_APPROVE_DECISIONS,
  ALLOWED_BACKENDS,
  ALLOWED_FALLBACK_DECISIONS,
  ALLOWED_THOUGHT_LEVELS,
  DEFAULT_SETTINGS,
  PLUGIN_ID
} from './constants.mjs';

export function resolveDataDirectory({ env = process.env, home = homedir() } = {}) {
  if (typeof env.PLUGIN_DATA === 'string' && env.PLUGIN_DATA.trim()) {
    return resolve(env.PLUGIN_DATA.trim());
  }
  const appDataDir =
    typeof env.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()
      ? env.ANTIGRAVITY_APP_DATA_DIR.trim()
      : join(home, '.gemini', 'antigravity-cli');
  return resolve(appDataDir, 'plugin_data', PLUGIN_ID);
}

export function resolveAgyBinary({ env = process.env, home = homedir() } = {}) {
  if (typeof env.AGY_GUARDIAN_AGY_BIN === 'string' && env.AGY_GUARDIAN_AGY_BIN.trim()) {
    return env.AGY_GUARDIAN_AGY_BIN.trim();
  }
  const candidates = [
    join(home, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy'
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'agy';
}

function clampInteger(value, min, max, fallback) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

export function sanitizeSettings(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULT_SETTINGS.enabled,
    reviewerBackend: ALLOWED_BACKENDS.has(source.reviewerBackend)
      ? source.reviewerBackend
      : DEFAULT_SETTINGS.reviewerBackend,
    model:
      typeof source.model === 'string' && source.model.trim()
        ? source.model.trim()
        : DEFAULT_SETTINGS.model,
    thoughtLevel: ALLOWED_THOUGHT_LEVELS.has(source.thoughtLevel)
      ? source.thoughtLevel
      : DEFAULT_SETTINGS.thoughtLevel,
    activeModes: (() => {
      if (!Array.isArray(source.activeModes)) return [...DEFAULT_SETTINGS.activeModes];
      const modes = [...new Set(source.activeModes.filter(mode => typeof mode === 'string' && ALLOWED_AGY_MODES.has(mode)))];
      return modes.length > 0 ? modes : [...DEFAULT_SETTINGS.activeModes];
    })(),
    timeoutMs: clampInteger(source.timeoutMs, 5_000, 115_000, DEFAULT_SETTINGS.timeoutMs),
    sandboxPassthrough:
      typeof source.sandboxPassthrough === 'boolean'
        ? source.sandboxPassthrough
        : DEFAULT_SETTINGS.sandboxPassthrough,
    approveDecision: ALLOWED_APPROVE_DECISIONS.has(source.approveDecision)
      ? source.approveDecision
      : DEFAULT_SETTINGS.approveDecision,
    fallbackDecision: ALLOWED_FALLBACK_DECISIONS.has(source.fallbackDecision)
      ? source.fallbackDecision
      : DEFAULT_SETTINGS.fallbackDecision,
    auditLog:
      typeof source.auditLog === 'boolean' ? source.auditLog : DEFAULT_SETTINGS.auditLog,
    decisionCacheTtlMs: clampInteger(
      source.decisionCacheTtlMs,
      0,
      3_600_000,
      DEFAULT_SETTINGS.decisionCacheTtlMs
    ),
    incrementalSessions:
      typeof source.incrementalSessions === 'boolean'
        ? source.incrementalSessions
        : DEFAULT_SETTINGS.incrementalSessions,
    circuitBreakerMaxConsecutiveDenials: clampInteger(
      source.circuitBreakerMaxConsecutiveDenials,
      1,
      20,
      DEFAULT_SETTINGS.circuitBreakerMaxConsecutiveDenials
    ),
    circuitBreakerMaxRecentDenials: clampInteger(
      source.circuitBreakerMaxRecentDenials,
      1,
      100,
      DEFAULT_SETTINGS.circuitBreakerMaxRecentDenials
    ),
    enableInspector:
      typeof source.enableInspector === 'boolean'
        ? source.enableInspector
        : DEFAULT_SETTINGS.enableInspector,
    maxInspectFiles: clampInteger(
      source.maxInspectFiles,
      1,
      5,
      DEFAULT_SETTINGS.maxInspectFiles
    ),
    maxTranscriptChars: clampInteger(
      source.maxTranscriptChars,
      2_000,
      100_000,
      DEFAULT_SETTINGS.maxTranscriptChars
    ),
    maxTranscriptBytes: clampInteger(
      source.maxTranscriptBytes,
      65_536,
      50 * 1024 * 1024,
      DEFAULT_SETTINGS.maxTranscriptBytes
    ),
    maxToolArgsChars: clampInteger(
      source.maxToolArgsChars,
      4_000,
      100_000,
      DEFAULT_SETTINGS.maxToolArgsChars
    ),
    defaultNotificationTimeoutSeconds: clampInteger(
      source.defaultNotificationTimeoutSeconds,
      0,
      3_600,
      DEFAULT_SETTINGS.defaultNotificationTimeoutSeconds
    )
  };
}

export function settingsPath(dataDirectory) {
  return join(dataDirectory, 'settings.json');
}

export function loadSettings(dataDirectory) {
  const path = settingsPath(dataDirectory);
  if (!existsSync(path)) {
    return sanitizeSettings({});
  }
  try {
    return sanitizeSettings(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return sanitizeSettings({});
  }
}

export function saveSettings(dataDirectory, settings) {
  const sanitized = sanitizeSettings(settings);
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const path = settingsPath(dataDirectory);
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600 });
  try {
    renameSync(tmpPath, path);
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failures.
      }
    }
  }
  return sanitized;
}

export function resetSettings(dataDirectory) {
  const path = settingsPath(dataDirectory);
  if (existsSync(path)) {
    try {
      unlinkSync(path);
    } catch {
      // Ignore cleanup failures.
    }
  }
  return sanitizeSettings({});
}
