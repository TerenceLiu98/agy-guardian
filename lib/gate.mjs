import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { settingsPath } from './settings.mjs';

const PURE_HARNESS_TOOLS = new Set([
  'ask_question',
  'ask_user_question',
  'ask_permission',
  'ask_custom_permission',
  'list_permissions',
  'plan_mode_question',
  'task_boundary',
  'notify_user',
  'manage_todo_list',
  'update_steps',
  'finish',
  'wait',
  'wait_5_seconds',
  'command_status',
  'search_marketplace',
  'list_plugin_accounts',
  'manage_task',
  'manage_inbox',
  'manage_subagents',
  'send_message',
  'invoke_subagent',
  'define_subagent',
  'schedule',
  'run_workflow',
  'swarm'
]);

const SHELL_TOOLS = new Set(['run_command', 'bash', 'sh', 'exec_command', 'shell']);
const WRITE_FILE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'delete_file',
  'remove_file'
]);
const READ_FILE_TOOLS = new Set(['read_file', 'view_file', 'view_file_outline', 'grep_search', 'find_by_name', 'list_dir']);

const SAFE_ENV_SUFFIXES = ['.env.example', '.env.sample', '.env.template', '.env.dist', '.env.schema'];
const SHELL_WRITE_VERBS = new Set(['rm', 'rmdir', 'mv', 'cp', 'mkdir', 'touch', 'tee', 'chmod', 'chown', 'truncate', 'dd']);
const PROTECTED_WRITE_RE = /\b(?:rm|mv|cp|tee|chmod|chown|truncate|sed\s+-i|python|python3|node|perl|ruby)\b|(?:^|[^>])>(?:[^>]|$)/i;

export function expandHome(rawPath, home = homedir()) {
  if (typeof rawPath !== 'string') return '';
  let value = rawPath.trim();
  if (!value) return '';
  if (value === '~') return home;
  if (value.startsWith('~/')) value = join(home, value.slice(2));
  value = value.replace(/^\$HOME(?=\/|$)/, home).replace(/^\$\{HOME\}(?=\/|$)/, home);
  return value;
}

function tryRealPath(path) {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    let current = absolute;
    const parts = [];
    while (true) {
      const parent = dirname(current);
      if (parent === current) break;
      parts.unshift(basename(current));
      current = parent;
      try {
        return join(realpathSync(current), ...parts);
      } catch {
        // Keep walking up to the nearest existing ancestor.
      }
    }
    return absolute;
  }
}

function normalizeComparable(path, platform = process.platform) {
  const normalized = resolve(path).replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isPathInside(candidate, root) {
  if (!candidate || !root) return false;
  const c = normalizeComparable(tryRealPath(resolve(candidate)));
  const r = normalizeComparable(tryRealPath(resolve(root)));
  return c === r || c.startsWith(`${r}/`);
}

export function hardProtectedPaths(dataDir, { home = homedir() } = {}) {
  const paths = new Set([
    join(home, '.gemini', 'config', 'config.json'),
    join(home, '.gemini', 'antigravity-cli', 'settings.json'),
    join(home, '.gemini', 'antigravity-cli', 'plugin_data', 'agy-guardian', 'settings.json')
  ]);
  if (typeof dataDir === 'string' && dataDir.trim()) paths.add(settingsPath(dataDir));
  return [...paths];
}

export function isHardProtectedPath(candidate, dataDir, { home = homedir() } = {}) {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  const target = normalizeComparable(tryRealPath(resolve(expandHome(candidate, home))));
  return hardProtectedPaths(dataDir, { home }).some(p => normalizeComparable(tryRealPath(p)) === target);
}

export function matchSensitivePath(candidate, { direction = 'read', home = homedir() } = {}) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const spellings = [resolve(candidate).replace(/\\/g, '/'), tryRealPath(candidate).replace(/\\/g, '/')];
  const homePosix = resolve(home).replace(/\\/g, '/').replace(/\/+$/, '');
  for (const raw of spellings) {
    const lower = raw.toLowerCase();
    const base = lower.split('/').pop() || '';
    if ((base === '.env' || base.startsWith('.env.')) && !SAFE_ENV_SUFFIXES.some(s => base === s || base.endsWith(s))) {
      return '*.env*';
    }
    if (
      lower.startsWith(`${homePosix.toLowerCase()}/.ssh/`) ||
      lower === `${homePosix.toLowerCase()}/.ssh` ||
      /^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/.test(base) ||
      /\.(pem|key|pfx|p12|kdbx)$/.test(base)
    ) {
      return 'ssh/private-key';
    }
    if (
      lower.startsWith(`${homePosix.toLowerCase()}/.aws/`) ||
      lower.startsWith(`${homePosix.toLowerCase()}/.kube/`) ||
      lower === `${homePosix.toLowerCase()}/.aws` ||
      lower === `${homePosix.toLowerCase()}/.kube` ||
      lower === `${homePosix.toLowerCase()}/.npmrc` ||
      lower === `${homePosix.toLowerCase()}/.pypirc` ||
      lower === `${homePosix.toLowerCase()}/.git-credentials` ||
      lower === `${homePosix.toLowerCase()}/.netrc` ||
      lower === `${homePosix.toLowerCase()}/.docker/config.json` ||
      /(?:^|\/)(?:client_secret|service[-_]?account|credentials)[^/]*\.json$/.test(lower)
    ) {
      return 'credential-store';
    }
    if (lower.startsWith(`${homePosix.toLowerCase()}/.codex/`) || lower.startsWith(`${homePosix.toLowerCase()}/.gnupg/`)) {
      return 'local-cli-auth';
    }
    if (
      direction === 'write' &&
      (lower.includes('/.git/hooks/') || lower.endsWith('/.git/hooks') || lower.endsWith('/.git/config'))
    ) {
      return '.git/hooks-or-config';
    }
  }
  return null;
}

function tokenizeShell(command) {
  const tokens = [];
  let current = '';
  let quote = null;
  const push = () => {
    if (current) tokens.push(current);
    current = '';
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    if (['|', ';', '&', '>', '<'].includes(ch)) {
      push();
      let op = ch;
      if (command[i + 1] === ch && ['|', '&', '>'].includes(ch)) {
        op += command[i + 1];
        i += 1;
      }
      tokens.push(op);
      continue;
    }
    current += ch;
  }
  push();
  return tokens;
}

function looksLikePath(token) {
  if (!token || token.startsWith('-')) return false;
  if (/^https?:\/\//i.test(token)) return false;
  if (token.startsWith('/') || token.startsWith('~/') || token.startsWith('./') || token.startsWith('../')) return true;
  if (/^\$(?:HOME|\{HOME\})\//.test(token)) return true;
  if (/(?:^|\/)\.env(?:\.|$)/.test(token)) return true;
  return token.startsWith('.env');
}

function resolveTokenPath(token, cwd, home) {
  const expanded = expandHome(token, home);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

export function analyzeShellCommand(commandLine, { cwd = process.cwd(), home = homedir() } = {}) {
  const tokens = tokenizeShell(commandLine);
  let activeCwd = cwd;
  let hasWriteIntent = false;
  let currentVerb = '';
  let expectRedirect = false;
  const referencedPaths = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '>' || token === '>>') {
      hasWriteIntent = true;
      expectRedirect = true;
      continue;
    }
    if (['|', '||', '&&', ';', '&', '<'].includes(token)) {
      currentVerb = '';
      expectRedirect = false;
      continue;
    }
    if (!currentVerb) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
      currentVerb = basename(token).toLowerCase();
      if (SHELL_WRITE_VERBS.has(currentVerb)) hasWriteIntent = true;
      if (currentVerb === 'cd' && tokens[i + 1] && !tokens[i + 1].startsWith('-')) {
        activeCwd = resolveTokenPath(tokens[i + 1], activeCwd, home);
        referencedPaths.push({ raw: tokens[i + 1], resolved: activeCwd, direction: 'read' });
        i += 1;
      }
      continue;
    }
    const candidate = token.includes('=') ? token.slice(token.indexOf('=') + 1) : token;
    if (expectRedirect || looksLikePath(candidate)) {
      const resolved = resolveTokenPath(candidate, activeCwd, home);
      const direction = expectRedirect || hasWriteIntent ? 'write' : 'read';
      referencedPaths.push({ raw: candidate, resolved, direction });
      expectRedirect = false;
    }
  }

  return {
    hasWriteIntent,
    referencedPaths,
    tokens
  };
}

function protectedPathSpellings(dataDir, home) {
  const homeRoot = resolve(home);
  const spellings = new Set();
  for (const path of hardProtectedPaths(dataDir, { home })) {
    const absolute = resolve(path);
    spellings.add(absolute);
    const rel = relative(homeRoot, absolute);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      const normalized = rel.replace(/\\/g, '/');
      spellings.add(`~/${normalized}`);
      spellings.add(`$HOME/${normalized}`);
      spellings.add(`\${HOME}/${normalized}`);
    }
  }
  return [...spellings];
}

function extractFilePaths(args, cwd, home) {
  const keys = [
    'Path', 'path', 'file_path', 'filePath', 'TargetFile', 'targetFile', 'AbsolutePath',
    'absolutePath', 'File', 'file', 'FileName', 'filename', 'SearchPath', 'searchPath',
    'DirectoryPath', 'directoryPath', 'TargetDirectory', 'targetDirectory'
  ];
  const containers = [args];
  for (const nestedKey of ['Arguments', 'arguments', 'input', 'Input']) {
    if (args?.[nestedKey] && typeof args[nestedKey] === 'object' && !Array.isArray(args[nestedKey])) {
      containers.push(args[nestedKey]);
    }
  }
  const paths = [];
  for (const container of containers) {
    for (const key of keys) {
      const value = container?.[key];
      if (typeof value === 'string' && value.trim()) {
        const expanded = expandHome(value, home);
        paths.push(isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded));
      }
    }
  }
  return [...new Set(paths)];
}

function isAllowedFileToolPath(targetPath, workspaceRoots, artifactDirectoryPath) {
  return (
    workspaceRoots.some(root => isPathInside(targetPath, root)) ||
    (artifactDirectoryPath ? isPathInside(targetPath, artifactDirectoryPath) : false)
  );
}

export function classifyToolCall(payload, settings, { dataDir, home = homedir() } = {}) {
  const toolCall = payload?.toolCall || {};
  const rawName = typeof toolCall.name === 'string' ? toolCall.name : 'unknown';
  const toolName = rawName.toLowerCase();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const rawWorkspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths.filter(Boolean) : [];
  const workspaceRoots = rawWorkspacePaths.map(p => resolve(p));
  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? resolve(payload.cwd.trim()) : workspaceRoots[0] || process.cwd();
  const artifactDirectoryPath =
    typeof payload.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath.trim()
      ? resolve(payload.artifactDirectoryPath.trim())
      : null;

  if (PURE_HARNESS_TOOLS.has(toolName)) {
    return { fastDecision: 'passthrough', surface: 'harness', toolName: rawName };
  }

  if (toolName === 'search_web') {
    return { fastDecision: 'approve', surface: 'web_search', toolName: rawName, reason: '只读网页检索' };
  }

  if (WRITE_FILE_TOOLS.has(toolName) || READ_FILE_TOOLS.has(toolName)) {
    const direction = WRITE_FILE_TOOLS.has(toolName) ? 'write' : 'read';
    const targetPaths = extractFilePaths(args, cwd, home);
    for (const targetPath of targetPaths) {
      if (direction === 'write' && isHardProtectedPath(targetPath, dataDir, { home })) {
        return {
          fastDecision: 'deny',
          surface: `path_${direction}`,
          toolName: rawName,
          reason: '禁止通过 Guardian 修改 Antigravity 系统或插件配置文件'
        };
      }
    }
    const sensitive = targetPaths
      .map(path => ({ path, rule: matchSensitivePath(path, { direction, home }) }))
      .find(item => item.rule);
    const external = targetPaths.filter(path => !isAllowedFileToolPath(path, workspaceRoots, artifactDirectoryPath));
    if (!sensitive) {
      if (direction === 'read') return { fastDecision: 'passthrough', surface: 'file_read', toolName: rawName };
      if (external.length === 0) return { fastDecision: 'passthrough', surface: 'workspace_write', toolName: rawName };
    }
    return {
      fastDecision: null,
      surface: sensitive ? `path_${direction}` : external.length > 0 ? `external_file_${direction}` : toolName,
      toolName: rawName,
      details: {
        surface: sensitive ? `path_${direction}` : external.length > 0 ? `external_file_${direction}` : toolName,
        toolName: rawName,
        path: sensitive?.path || external[0] || targetPaths[0] || cwd,
        direction,
        sensitiveRule: sensitive?.rule
      }
    };
  }

  if (SHELL_TOOLS.has(toolName)) {
    const commandLine = String(args.CommandLine ?? args.command ?? args.cmd ?? '');
    const commandCwd =
      typeof (args.Cwd ?? args.cwd ?? args.workdir) === 'string' && (args.Cwd ?? args.cwd ?? args.workdir).trim()
        ? resolve(expandHome((args.Cwd ?? args.cwd ?? args.workdir).trim(), home))
        : cwd;
    const analysis = analyzeShellCommand(commandLine, { cwd: commandCwd, home });
    const protectedRefs = analysis.referencedPaths.filter(ref => isHardProtectedPath(ref.resolved, dataDir, { home }));
    const normalizedCommand = commandLine.replace(/\s+/g, ' ');
    const rawProtected = protectedPathSpellings(dataDir, home).some(spelling =>
      normalizedCommand.includes(spelling)
    );
    const protectedHit = protectedRefs.length > 0 || rawProtected;
    if ((protectedHit && analysis.hasWriteIntent) || (rawProtected && PROTECTED_WRITE_RE.test(commandLine))) {
      return {
        fastDecision: 'deny',
        surface: 'protected_config',
        toolName: rawName,
        reason: '禁止通过 Shell 修改 Antigravity 系统或 Guardian 配置文件'
      };
    }
    const bypassSandbox =
      args.BypassSandbox === true || String(args.BypassSandbox ?? '').trim().toLowerCase() === 'true';
    if (settings.sandboxPassthrough !== false && !bypassSandbox && !protectedHit) {
      return { fastDecision: 'passthrough', surface: 'sandboxed_command', toolName: rawName };
    }
    const sensitiveHit = analysis.referencedPaths
      .map(ref => ({ ...ref, rule: matchSensitivePath(ref.resolved, { direction: ref.direction, home }) }))
      .find(item => item.rule);
    return {
      fastDecision: null,
      surface: sensitiveHit ? `path_${sensitiveHit.direction}` : 'shell',
      toolName: rawName,
      details: {
        surface: sensitiveHit ? `path_${sensitiveHit.direction}` : 'shell',
        toolName: rawName,
        command: commandLine,
        cwd: commandCwd,
        hasWriteIntent: analysis.hasWriteIntent,
        bypassSandbox,
        sensitiveRule: sensitiveHit?.rule,
        path: sensitiveHit?.resolved
      }
    };
  }

  const isMcp = toolName.startsWith('mcp_') || toolName === 'call_mcp_tool' || toolName === 'list_resources' || toolName === 'read_resource';
  return {
    fastDecision: null,
    surface: isMcp ? 'mcp' : 'tool',
    toolName: rawName,
    details: {
      surface: isMcp ? 'mcp' : 'tool',
      toolName: rawName
    }
  };
}
