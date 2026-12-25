#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { auditPath } from '../lib/audit.mjs';
import { DEFAULT_SETTINGS } from '../lib/constants.mjs';
import { loadSettings, resetSettings, resolveAgyBinary, resolveDataDirectory, saveSettings } from '../lib/settings.mjs';

const [command = 'status', ...args] = process.argv.slice(2);
const dataDir = resolveDataDirectory();

function parseBool(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error('expected true or false');
}

function parseInteger(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error('expected an integer');
  return parsed;
}

function average(values) {
  if (!values.length) return null;
  return Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10;
}

function summarizeAudit(records) {
  const decisions = {};
  const fallbackReasons = {};
  let cacheHits = 0;
  let incrementalSessions = 0;
  let circuitBreakerBlocks = 0;
  let fallbacks = 0;
  let errors = 0;
  let sessionLoadFallbacks = 0;
  let inspectorFiles = 0;
  const durations = [];
  const timingSamples = {
    spawnMs: [],
    initializeMs: [],
    sessionMs: [],
    modelMs: []
  };
  const tokens = {
    input_tokens: 0,
    output_tokens: 0,
    cached_read_tokens: 0,
    cached_write_tokens: 0,
    thought_tokens: 0,
    total_tokens: 0,
    reported_records: 0
  };
  for (const record of records) {
    const decision = record.decision || 'unknown';
    decisions[decision] = (decisions[decision] || 0) + 1;
    if (record.cache_hit) cacheHits += 1;
    if (record.incremental_session) incrementalSessions += 1;
    if (record.circuit_breaker) circuitBreakerBlocks += 1;
    if (record.fallback) fallbacks += 1;
    if (record.error) errors += 1;
    if (record.session_load_error) sessionLoadFallbacks += 1;
    if (Number.isInteger(record.inspector_files)) inspectorFiles += record.inspector_files;
    if (record.fallback_reason || record.error) {
      const reason = String(record.fallback_reason || record.error).slice(0, 120);
      fallbackReasons[reason] = (fallbackReasons[reason] || 0) + 1;
    }
    if (Number.isFinite(record.duration_ms)) durations.push(record.duration_ms);
    if (record.timings && typeof record.timings === 'object') {
      for (const key of Object.keys(timingSamples)) {
        const value = record.timings[key];
        if (Number.isFinite(value)) timingSamples[key].push(value);
      }
    }
    if (record.usage && typeof record.usage === 'object') {
      tokens.reported_records += 1;
      tokens.input_tokens += Number(record.usage.inputTokens) || 0;
      tokens.output_tokens += Number(record.usage.outputTokens) || 0;
      tokens.cached_read_tokens += Number(record.usage.cachedReadTokens) || 0;
      tokens.cached_write_tokens += Number(record.usage.cachedWriteTokens) || 0;
      tokens.thought_tokens += Number(record.usage.thoughtTokens) || 0;
      tokens.total_tokens += Number(record.usage.totalTokens) || 0;
    }
  }
  durations.sort((a, b) => a - b);
  const percentile = p =>
    durations.length
      ? durations[Math.min(durations.length - 1, Math.floor(p * (durations.length - 1)))]
      : null;
  const rate = count => (records.length ? Math.round((count / records.length) * 1000) / 1000 : 0);
  return {
    total: records.length,
    decisions,
    cache_hits: cacheHits,
    cache_hit_rate: rate(cacheHits),
    incremental_sessions: incrementalSessions,
    incremental_session_rate: rate(incrementalSessions),
    circuit_breaker_blocks: circuitBreakerBlocks,
    fallbacks,
    errors,
    session_load_fallbacks: sessionLoadFallbacks,
    fallback_reasons: fallbackReasons,
    inspector_files: inspectorFiles,
    tokens,
    duration_ms: {
      p50: percentile(0.5),
      p90: percentile(0.9),
      p95: percentile(0.95),
      max: durations.length ? durations[durations.length - 1] : null,
      avg: average(durations)
    },
    timings_ms_average: {
      spawn: average(timingSamples.spawnMs),
      initialize: average(timingSamples.initializeMs),
      session: average(timingSamples.sessionMs),
      model: average(timingSamples.modelMs)
    }
  };
}

function status() {
  const settings = loadSettings(dataDir);
  const logPath = auditPath(dataDir);
  let logLines = 0;
  let metrics = summarizeAudit([]);
  if (existsSync(logPath)) {
    try {
      const records = readFileSync(logPath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .flatMap(line => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        });
      logLines = records.length;
      metrics = summarizeAudit(records);
    } catch {
      logLines = 0;
    }
  }
  console.log(JSON.stringify({
    plugin: 'agy-guardian',
    data_directory: dataDir,
    agy_binary: resolveAgyBinary(),
    settings,
    defaults: DEFAULT_SETTINGS,
    audit_path: logPath,
    audit_entries: logLines,
    metrics,
    agy_guardian_reviewer: process.env.AGY_GUARDIAN_REVIEWER === '1'
  }, null, 2));
}

function logs() {
  const limit = Math.max(1, Math.min(200, Number(args[0]) || 20));
  const path = auditPath(dataDir);
  if (!existsSync(path)) {
    console.log('(no audit log yet)');
    return;
  }
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean);
  for (const line of lines.slice(-limit)) {
    try {
      const record = JSON.parse(line);
      console.log(JSON.stringify({
        timestamp: record.timestamp,
        tool: record.tool,
        decision: record.decision,
        risk_level: record.risk_level,
        user_authorization: record.user_authorization,
        model: record.model,
        duration_ms: record.duration_ms,
        cache_hit: Boolean(record.cache_hit),
        incremental_session: Boolean(record.incremental_session),
        circuit_breaker: Boolean(record.circuit_breaker),
        fallback: Boolean(record.fallback),
        fallback_reason: record.fallback_reason || null,
        session_id: record.session_id || null,
        session_load_error: record.session_load_error || null,
        policy_fingerprint: record.policy_fingerprint || null,
        usage: record.usage || null,
        timings: record.timings || null,
        command: record.command,
        arguments: record.arguments ? `${String(record.arguments).slice(0, 240)}${String(record.arguments).length > 240 ? '…' : ''}` : null,
        rationale: record.rationale,
        error: record.error
      }, null, 2));
    } catch {
      // Ignore malformed audit line.
    }
  }
}

function setValue() {
  if (args.length < 2) throw new Error('usage: set <key> <value>');
  const [key, rawValue] = args;
  const current = loadSettings(dataDir);
  let value = rawValue;
  if ([
    'enabled',
    'sandboxPassthrough',
    'auditLog',
    'incrementalSessions',
    'enableInspector'
  ].includes(key)) value = parseBool(rawValue);
  else if (key === 'activeModes') value = rawValue.split(',').map(item => item.trim()).filter(Boolean);
  else if ([
    'timeoutMs',
    'maxTranscriptChars',
    'maxTranscriptBytes',
    'maxToolArgsChars',
    'defaultNotificationTimeoutSeconds',
    'decisionCacheTtlMs',
    'circuitBreakerMaxConsecutiveDenials',
    'circuitBreakerMaxRecentDenials',
    'maxInspectFiles'
  ].includes(key)) value = parseInteger(rawValue);
  else if (!(key in DEFAULT_SETTINGS)) throw new Error(`unknown setting: ${key}`);
  const updated = saveSettings(dataDir, { ...current, [key]: value });
  console.log(JSON.stringify({ updated: key, value: updated[key], settings: updated }, null, 2));
}

try {
  if (command === 'status') status();
  else if (command === 'logs') logs();
  else if (command === 'set') setValue();
  else if (command === 'reset') console.log(JSON.stringify(resetSettings(dataDir), null, 2));
  else {
    console.error('usage: cli.mjs <status|logs [limit]|set <key> <value>|reset>');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`[agy-guardian] ${error?.message || String(error)}`);
  process.exitCode = 1;
}
