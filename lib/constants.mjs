export const PLUGIN_ID = 'agy-guardian';
export const POLICY_VERSION = '2026-12-25.1';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  reviewerBackend: 'agy',
  model: 'gemini-helium',
  thoughtLevel: 'low',
  activeModes: Object.freeze(['accept-edits', 'auto']),
  timeoutMs: 60_000,
  sandboxPassthrough: true,
  approveDecision: 'auto_approve',
  fallbackDecision: 'allow',
  auditLog: true,
  decisionCacheTtlMs: 60_000,
  incrementalSessions: true,
  circuitBreakerMaxConsecutiveDenials: 3,
  circuitBreakerMaxRecentDenials: 10,
  enableInspector: true,
  maxInspectFiles: 2,
  maxTranscriptChars: 20_000,
  maxTranscriptBytes: 4 * 1024 * 1024,
  maxToolArgsChars: 30_000,
  defaultNotificationTimeoutSeconds: 180
});

export const ALLOWED_BACKENDS = new Set(['agy']);
export const ALLOWED_AGY_MODES = new Set(['accept-edits', 'auto', 'default', 'plan']);
export const ALLOWED_THOUGHT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh']);
export const ALLOWED_FALLBACK_DECISIONS = new Set(['allow', 'ask', 'force_ask', 'deny']);
export const ALLOWED_APPROVE_DECISIONS = new Set(['auto_approve', 'allow']);
export const RISK_LEVELS = new Set(['low', 'medium', 'high', 'critical']);
export const AUTHORIZATION_LEVELS = new Set(['unknown', 'low', 'medium', 'high']);
export const OUTCOMES = new Set(['allow', 'deny']);
export const HOOK_PASSTHROUGH_DECISION = 'allow';
