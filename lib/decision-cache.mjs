import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const READONLY_MCP_RE =
  /(?:^|[-_.])(?:get|list|find|search|show|status|describe|read|overview|query|inspect)(?:[-_.]|$)/i;
const MUTATING_TOOL_RE =
  /(?:^|[-_.])(?:set|update|create|delete|remove|write|edit|append|patch|replace|push|pull|merge|commit|rebase|reset|clean|deploy|publish|release|restart|stop|start|kill|cancel|submit|execute|exec|run|apply|install|uninstall|upload|send|post|put|approve|reject|grant|revoke|login|logout|auth|refresh|sync|modify|mutate|destroy|drop|truncate)(?:[-_.]|$)/i;
const SENSITIVE_CACHE_RE =
  /(?:^|[^a-z0-9])(?:secret|secrets|credential|credentials|password|passwd|token|tokens|private[-_ ]?key|api[-_ ]?key|access[-_ ]?token|auth[-_ ]?token|keychain|ssh|env|production|prod)(?=[^a-z0-9]|$)|id_(?:rsa|dsa|ecdsa|ed25519)|\.ssh(?:[/\\\s]|$)/i;
const READONLY_SHELL_TOOL_RE =
  /\b(?:work_task_get|get_session_info|get_delegation_status|session_list|timeline_read|item_list|overview)\b/i;
const READONLY_NATIVE_TOOLS = new Set([
  'work_task_get',
  'get_session_info',
  'get_delegation_status',
  'session_list',
  'timeline_read',
  'item_list',
  'overview'
]);
const MUTATING_SHELL_RE =
  /\b(?:work_task_update|work_task_return|work_task_delete|create_work_task|delete_work_task|update_work_task|remove_work_task|write_file|append_file|edit_file|delete_file|remove_file|deploy|publish|restart|stop|kill|truncate|chmod|chown|sudo|curl|wget|ssh|scp|install|uninstall)\b|\b(?:rm|mv|cp|dd)\s|\bgit\s+(?:push|reset|clean|commit|add|checkout|rebase|merge|pull|clone|fetch)\b|[<>|;`$()]/i;
const GIT_READONLY_SEGMENT_RE =
  /^\s*git(?:\s+-C\s+\S+)?\s+(?:status|log|diff|show|rev-parse|branch(?:\s+(?:--show-current|--list|-a|-v))?)(?:\s+[^;&|<>`$()\n]*)?$/i;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function isReadOnlyShellCommand(command) {
  if (!command || SENSITIVE_CACHE_RE.test(command) || MUTATING_SHELL_RE.test(command)) return false;
  if (READONLY_SHELL_TOOL_RE.test(command)) return true;
  if (!/[|;<>`$()\n]/.test(command) && command.includes('&&')) {
    const segments = command.split(/\s*&&\s*/).filter(Boolean);
    if (segments.length > 0 && segments.every(segment => GIT_READONLY_SEGMENT_RE.test(segment))) {
      return true;
    }
  }
  return GIT_READONLY_SEGMENT_RE.test(command);
}

export function isReadOnlyCacheable(payload) {
  const toolCall = payload?.toolCall;
  if (!toolCall || typeof toolCall.name !== 'string') return false;
  const toolName = toolCall.name.toLowerCase();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const sensitiveContext = `${toolCall.name}\n${stableStringify(args)}`;
  if (SENSITIVE_CACHE_RE.test(sensitiveContext)) return false;

  if (toolName === 'run_command' || toolName === 'bash' || toolName === 'sh' || toolName === 'shell') {
    const command = String(args.CommandLine ?? args.command ?? args.cmd ?? '');
    return isReadOnlyShellCommand(command);
  }

  if (toolName === 'call_mcp_tool') {
    const effective =
      args.ToolName ?? args.toolName ?? args.tool ?? args.method ?? args.name ?? '';
    if (typeof effective !== 'string' || !effective) return false;
    if (MUTATING_TOOL_RE.test(effective)) return false;
    return READONLY_MCP_RE.test(effective);
  }

  if (toolName.startsWith('mcp_')) {
    if (MUTATING_TOOL_RE.test(toolCall.name)) return false;
    return READONLY_MCP_RE.test(toolCall.name);
  }

  if (MUTATING_TOOL_RE.test(toolName)) return false;
  return READONLY_NATIVE_TOOLS.has(toolName);
}

export function decisionCacheKey({ conversationId, payload, policyFingerprint }) {
  const toolCall = payload?.toolCall || {};
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  return createHash('sha256')
    .update(
      stableStringify({
        conversationId: String(conversationId || ''),
        tool: String(toolCall.name || ''),
        args,
        policyFingerprint: String(policyFingerprint || '')
      }),
      'utf8'
    )
    .digest('hex');
}

function cacheDir(dataDir) {
  return join(dataDir, 'decision-cache');
}

export function pruneDecisionCache(dataDir, { now = Date.now(), maxEntries = 500 } = {}) {
  let removed = 0;
  try {
    if (!existsSync(cacheDir(dataDir))) return removed;
    const entries = readdirSync(cacheDir(dataDir), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => {
        const path = join(cacheDir(dataDir), entry.name);
        let expiresAt = 0;
        try {
          const parsed = JSON.parse(readFileSync(path, 'utf8'));
          expiresAt = Number.isFinite(parsed?.expiresAt) ? parsed.expiresAt : 0;
        } catch {
          expiresAt = 0;
        }
        return { path, expiresAt };
      })
      .sort((a, b) => b.expiresAt - a.expiresAt);
    const stale = entries.filter((entry, index) => entry.expiresAt <= now || index >= maxEntries);
    for (const entry of stale) {
      try {
        unlinkSync(entry.path);
        removed += 1;
      } catch {
        // Ignore concurrent cleanup failures.
      }
    }
  } catch {
    // Cache pruning is best effort.
  }
  return removed;
}

export function getCachedAssessment(dataDir, key) {
  const path = join(cacheDir(dataDir), `${key}.json`);
  if (!existsSync(path)) return null;
  try {
    const entry = JSON.parse(readFileSync(path, 'utf8'));
    if (!entry || typeof entry !== 'object') return null;
    if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= Date.now()) return null;
    const assessment = entry.assessment;
    if (
      !assessment ||
      assessment.outcome !== 'allow' ||
      assessment.riskLevel !== 'low'
    ) {
      return null;
    }
    return {
      assessment: {
        riskLevel: 'low',
        userAuthorization: assessment.userAuthorization || 'unknown',
        outcome: 'allow',
        rationale: typeof assessment.rationale === 'string' ? assessment.rationale : ''
      },
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt
    };
  } catch {
    return null;
  }
}

export function storeCachedAssessment(dataDir, key, assessment, ttlMs) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
  if (!assessment || assessment.outcome !== 'allow' || assessment.riskLevel !== 'low') return false;
  try {
    const dir = cacheDir(dataDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${key}.json`);
    const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const now = Date.now();
    const entry = {
      createdAt: now,
      expiresAt: now + ttlMs,
      assessment: {
        riskLevel: 'low',
        userAuthorization: assessment.userAuthorization || 'unknown',
        outcome: 'allow',
        rationale: assessment.rationale || ''
      }
    };
    try {
      writeFileSync(tmpPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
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
    return true;
  } catch {
    return false;
  }
}
