import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { clipText } from './redact.mjs';

const MAX_USER_MESSAGES = 8;
const MAX_RECENT_CONTEXT = 16;
const MAX_USER_MESSAGE_CHARS = 2_500;
const MAX_CONTEXT_ENTRY_CHARS = 700;

function readTranscriptFile(path, maxBytes) {
  if (typeof path !== 'string' || !path.trim() || !existsSync(path)) return '';
  try {
    const size = statSync(path).size;
    const length = Math.min(size, maxBytes);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    try {
      readSync(fd, buffer, 0, length, start);
    } finally {
      closeSync(fd);
    }
    return buffer.toString('utf8');
  } catch {
    return '';
  }
}

function extractUserText(content) {
  const text = String(content ?? '');
  const match = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  return (match ? match[1] : text).trim();
}

export function buildTranscriptEvidence(transcriptPath, {
  lastUserInput = '',
  maxChars = 20_000,
  maxBytes = 4 * 1024 * 1024
} = {}) {
  const raw = readTranscriptFile(transcriptPath, maxBytes);
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const users = [];
  const recent = [];

  for (let i = 0; i < lines.length; i += 1) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    const index = Number.isInteger(step.step_index) ? step.step_index : i;
    const source = String(step.source || '');
    const type = String(step.type || '');
    const status = String(step.status || '');
    const content = typeof step.content === 'string' ? step.content : '';
    const toolCalls = step.tool_calls === undefined ? '' : typeof step.tool_calls === 'string' ? step.tool_calls : JSON.stringify(step.tool_calls);

    if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
      const userText = extractUserText(content);
      if (userText) {
        users.push({ index, text: clipText(userText, MAX_USER_MESSAGE_CHARS), truncated: userText.length > MAX_USER_MESSAGE_CHARS });
      }
      continue;
    }
    if (!content && !toolCalls) continue;
    recent.push({
      index,
      source: type || source || 'tool',
      status,
      text: clipText(content, MAX_CONTEXT_ENTRY_CHARS),
      ...(toolCalls ? { tool_calls: clipText(toolCalls, MAX_CONTEXT_ENTRY_CHARS) } : {})
    });
  }

  const trailingInput = extractUserText(lastUserInput || '');
  if (trailingInput && !users.some(item => item.text === trailingInput || item.text === clipText(trailingInput, MAX_USER_MESSAGE_CHARS))) {
    users.push({
      index: recent.length > 0 ? Math.max(...recent.map(item => item.index), 0) + 1 : 0,
      text: clipText(trailingInput, MAX_USER_MESSAGE_CHARS),
      truncated: trailingInput.length > MAX_USER_MESSAGE_CHARS
    });
  }

  const selectedUsers = users.slice(-MAX_USER_MESSAGES);
  const selectedRecent = recent.slice(-MAX_RECENT_CONTEXT);

  // Enforce the caller's character budget by dropping the oldest entries first.
  let total = selectedUsers.reduce((sum, item) => sum + item.text.length, 0) + selectedRecent.reduce((sum, item) => sum + item.text.length + (item.tool_calls?.length || 0), 0);
  while (total > maxChars && (selectedUsers.length > 1 || selectedRecent.length > 0)) {
    if (selectedRecent.length > 0) {
      const removed = selectedRecent.shift();
      total -= removed.text.length + (removed.tool_calls?.length || 0);
    } else {
      const removed = selectedUsers.shift();
      total -= removed.text.length;
    }
  }

  return {
    trusted_user_messages: selectedUsers,
    recent_context: selectedRecent,
    omitted_user_messages: Math.max(0, users.length - selectedUsers.length),
    omitted_recent_entries: Math.max(0, recent.length - selectedRecent.length)
  };
}
