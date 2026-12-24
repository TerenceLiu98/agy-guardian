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

function status() {
  const settings = loadSettings(dataDir);
  const logPath = auditPath(dataDir);
  let logLines = 0;
  if (existsSync(logPath)) {
    try {
      logLines = readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).length;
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
  if (['enabled', 'sandboxPassthrough', 'auditLog'].includes(key)) value = parseBool(rawValue);
  else if (key === 'activeModes') value = rawValue.split(',').map(item => item.trim()).filter(Boolean);
  else if (['timeoutMs', 'maxTranscriptChars', 'maxTranscriptBytes', 'maxToolArgsChars', 'defaultNotificationTimeoutSeconds'].includes(key)) value = parseInteger(rawValue);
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
