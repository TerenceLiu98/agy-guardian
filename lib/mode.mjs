import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const LOG_SCAN_LIMIT = 40;
const MAX_FULL_LOG_BYTES = 4 * 1024 * 1024;
const HEAD_BYTES = 512 * 1024;
const TAIL_BYTES = 3 * 1024 * 1024;
const SET_CYCLE_RE = /SetCycleMode called:\s*(.*)$/;
const APPLY_MODE_RE = /applying agent mode\s+(\S+)/;
const OVERRIDE_MODE_RE = /overriding agent mode to\s+(\S+)/;

export function resolveLogDirectory({ env = process.env, home = homedir() } = {}) {
  const appDataDir =
    typeof env.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()
      ? env.ANTIGRAVITY_APP_DATA_DIR.trim()
      : join(home, '.gemini', 'antigravity-cli');
  return join(appDataDir, 'log');
}

function readLogText(path) {
  try {
    const size = statSync(path).size;
    if (size <= MAX_FULL_LOG_BYTES) {
      return readFileSync(path, 'utf8');
    }
    const content = readFileSync(path);
    const head = content.subarray(0, HEAD_BYTES);
    const tail = content.subarray(Math.max(0, content.length - TAIL_BYTES));
    return `${head.toString('utf8')}\n...\n${tail.toString('utf8')}`;
  } catch {
    return '';
  }
}

function recentAgyLogs(logDir) {
  if (!existsSync(logDir)) return [];
  let names = [];
  try {
    names = readdirSync(logDir);
  } catch {
    return [];
  }
  const candidates = [];
  for (const name of names) {
    if (!/^(?:acp-server|cli)-.*\.log$/.test(name)) continue;
    const path = join(logDir, name);
    try {
      candidates.push({ path, mtimeMs: statSync(path).mtimeMs });
    } catch {
      // Ignore logs that disappeared during scan.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, LOG_SCAN_LIMIT).map(item => item.path);
}

export function lastCliMode(logText) {
  let mode;
  for (const line of logText.split(/\r?\n/)) {
    let match = line.match(SET_CYCLE_RE);
    if (match) {
      mode = match[1].trim();
      continue;
    }
    match = line.match(APPLY_MODE_RE) || line.match(OVERRIDE_MODE_RE);
    if (match) mode = match[1].trim();
  }
  return mode;
}

export function lastAcpSessionMode(logText, conversationId) {
  const escaped = conversationId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`Session ${escaped} mode set to\\s+(\\S+)`);
  let mode;
  for (const line of logText.split(/\r?\n/)) {
    const match = line.match(pattern);
    if (match) mode = match[1].trim();
  }
  return mode;
}

export function detectAgyMode(conversationId, {
  env = process.env,
  home = homedir(),
  logDir = resolveLogDirectory({ env, home })
} = {}) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) return null;
  const id = conversationId.trim();
  for (const path of recentAgyLogs(logDir)) {
    const text = readLogText(path);
    if (!text.includes(id)) continue;
    if (path.endsWith('.log') && /(?:^|[/\\])acp-server-/.test(path)) {
      return lastAcpSessionMode(text, id);
    }
    return lastCliMode(text);
  }
  return null;
}
