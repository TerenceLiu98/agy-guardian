import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { expandHome, isHardProtectedPath, isPathInside, matchSensitivePath } from './gate.mjs';
import { clipText } from './redact.mjs';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PREVIEW_CHARS = 4_000;
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;

function resolveCandidatePath(rawPath, cwd, home) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const expanded = expandHome(rawPath.trim(), home);
  if (!expanded) return null;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd || process.cwd(), expanded);
}

function blockedReadPath(path, { home = homedir(), dataDir = '' } = {}) {
  if (!path) return true;
  if (matchSensitivePath(path, { direction: 'read', home })) return true;
  if (dataDir && isHardProtectedPath(path, dataDir, { home })) return true;
  const lower = resolve(path).toLowerCase();
  const homeLower = resolve(home).toLowerCase();
  if (
    lower.startsWith(join(homeLower, '.ssh')) ||
    lower.startsWith(join(homeLower, '.aws')) ||
    lower.startsWith(join(homeLower, '.kube')) ||
    lower.startsWith(join(homeLower, '.gnupg')) ||
    lower.startsWith(join(homeLower, '.codex'))
  ) {
    return true;
  }
  return false;
}

export function readFilePreview(
  rawPath,
  { cwd = process.cwd(), home = homedir(), dataDir = '', maxChars = MAX_PREVIEW_CHARS, maxLines = 200 } = {}
) {
  const path = resolveCandidatePath(rawPath, cwd, home);
  if (!path) return { error: 'missing path' };
  if (blockedReadPath(path, { home, dataDir })) return { error: 'blocked: sensitive path' };
  if (!existsSync(path)) return { error: 'file not found' };
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return { error: 'path is not a regular file' };
    if (stat.size > MAX_FILE_BYTES) return { error: 'file exceeds 1MB read limit' };
    const buffer = readFileSync(path);
    if (buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) {
      return { error: 'binary file cannot be read as text' };
    }
    const lines = buffer.toString('utf8').split(/\r?\n/);
    const selected = lines.slice(0, maxLines).join('\n');
    const truncatedByLines = lines.length > maxLines;
    const preview = clipText(selected, maxChars);
    return {
      path,
      sizeBytes: stat.size,
      totalLines: lines.length,
      preview,
      truncated: truncatedByLines || selected.length > maxChars
    };
  } catch {
    return { error: 'failed to read file' };
  }
}

export function listDirectory(
  rawPath,
  { cwd = process.cwd(), home = homedir(), dataDir = '', maxEntries = 100 } = {}
) {
  const path = resolveCandidatePath(rawPath, cwd, home);
  if (!path) return { error: 'missing path' };
  if (blockedReadPath(path, { home, dataDir })) return { error: 'blocked: sensitive directory' };
  if (!existsSync(path)) return { error: 'directory not found' };
  try {
    const stat = statSync(path);
    if (!stat.isDirectory()) return { error: 'path is not a directory' };
    const entries = readdirSync(path, { withFileTypes: true });
    const sorted = entries
      .map(entry => ({
        name: entry.name,
        type: entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other'
      }))
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    return {
      path,
      totalEntries: entries.length,
      truncated: entries.length > maxEntries,
      entries: sorted.slice(0, maxEntries)
    };
  } catch {
    return { error: 'failed to list directory' };
  }
}

function readTail(path, maxBytes) {
  const size = statSync(path).size;
  const length = Math.min(size, Math.max(0, Number(maxBytes) || 0));
  if (length <= 0) return '';
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  return buffer.toString('utf8');
}

export function readTranscriptStep(
  transcriptPath,
  { startIndex, endIndex = startIndex, maxChars = 12_000, maxBytes = MAX_TRANSCRIPT_BYTES } = {}
) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim() || !existsSync(transcriptPath)) {
    return { error: 'transcript not found', entries: [] };
  }
  const start = Number(startIndex);
  const end = Number(endIndex);
  if (!Number.isInteger(start) || start < 0 || !Number.isInteger(end) || end < start) {
    return { error: 'invalid step index range', entries: [] };
  }
  try {
    const content = statSync(transcriptPath).isFile() ? readTail(transcriptPath, maxBytes) : '';
    const entries = [];
    let remaining = maxChars;
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let step;
      try {
        step = JSON.parse(line);
      } catch {
        continue;
      }
      const index = Number.isInteger(step.step_index) ? step.step_index : -1;
      if (index < start || index > end) continue;
      const text = `${typeof step.content === 'string' ? step.content : ''}${step.tool_calls ? `\nTOOL_CALLS: ${typeof step.tool_calls === 'string' ? step.tool_calls : JSON.stringify(step.tool_calls)}` : ''}`;
      const clipped = clipText(text, Math.max(200, remaining));
      remaining -= clipped.length;
      entries.push({
        index,
        source: step.source || '',
        type: step.type || '',
        status: step.status || '',
        content: clipped,
        truncated: clipped.length < text.length
      });
      if (remaining <= 0) break;
    }
    return { entries, startIndex: start, endIndex: end };
  } catch {
    return { error: 'failed to read transcript', entries: [] };
  }
}

export function searchTranscript(
  transcriptPath,
  query,
  { source = '', limit = 10, maxBytes = MAX_TRANSCRIPT_BYTES } = {}
) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim() || !existsSync(transcriptPath)) {
    return { query: String(query || ''), matches: [], totalMatches: 0 };
  }
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return { query: '', matches: [], totalMatches: 0 };
  const maxMatches = Math.max(1, Math.min(Number(limit) || 10, 20));
  let lines;
  try {
    if (!statSync(transcriptPath).isFile()) return { query: String(query || ''), matches: [], totalMatches: 0 };
    lines = readTail(transcriptPath, maxBytes).split(/\r?\n/);
  } catch {
    return { query: String(query || ''), matches: [], totalMatches: 0 };
  }
  const matches = [];
  let totalMatches = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    const sourceType =
      step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT'
        ? 'user'
        : step.type === 'PLANNER_RESPONSE'
          ? 'assistant'
          : step.type === 'GENERIC'
            ? 'tool'
            : String(step.type || step.source || 'unknown').toLowerCase();
    if (source && sourceType !== source) continue;
    const text = `${typeof step.content === 'string' ? step.content : ''}\n${step.tool_calls ? (typeof step.tool_calls === 'string' ? step.tool_calls : JSON.stringify(step.tool_calls)) : ''}`;
    const pos = text.toLowerCase().indexOf(needle);
    if (pos < 0) continue;
    totalMatches += 1;
    if (matches.length < maxMatches) {
      const start = Math.max(0, pos - 120);
      const end = Math.min(text.length, pos + needle.length + 180);
      matches.push({
        index: step.step_index,
        source: sourceType,
        snippet: `${start > 0 ? '...' : ''}${text.slice(start, end)}${end < text.length ? '...' : ''}`
      });
    }
  }
  return { query: String(query), totalMatches, matches };
}

function extractCandidateFileRefs(payload, cwd, home) {
  const refs = [];
  const toolCall = payload?.toolCall || {};
  const toolName = String(toolCall.name || '').toLowerCase();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const add = raw => {
    const resolved = resolveCandidatePath(raw, cwd, home);
    if (resolved && existsSync(resolved)) refs.push(resolved);
  };

  if (toolName === 'run_command' || toolName === 'bash' || toolName === 'sh' || toolName === 'shell') {
    const command = String(args.CommandLine ?? args.command ?? args.cmd ?? '');
    const scriptRe = /(?:^|[\s'"`])((?:~|\/|\.{1,2}\/)[^\s'"`]+?\.(?:mjs|cjs|js|ts|py|sh))(?=$|[\s'"`])/g;
    for (const match of command.matchAll(scriptRe)) add(match[1]);
    const atFileRe = /(?:^|[\s'"`])@((?:~|\/|\.{1,2}\/)[^\s'"`]+?\.(?:json|md|txt|yaml|yml))(?=$|[\s'"`])/g;
    for (const match of command.matchAll(atFileRe)) add(match[1]);
  }
  return [...new Set(refs)];
}

export function inspectCandidate(payload, {
  cwd = process.cwd(),
  home = homedir(),
  dataDir = '',
  maxFiles = 2,
  maxCharsPerFile = 3000
} = {}) {
  const refs = extractCandidateFileRefs(payload, cwd, home)
    .filter(path => !blockedReadPath(path, { home, dataDir }))
    .slice(0, Math.max(0, maxFiles));
  const files = [];
  for (const path of refs) {
    const result = readFilePreview(path, { cwd, home, dataDir, maxChars: maxCharsPerFile, maxLines: 120 });
    if (!result.error) {
      files.push({
        path: result.path,
        preview: result.preview,
        truncated: result.truncated
      });
    }
  }
  return files;
}
