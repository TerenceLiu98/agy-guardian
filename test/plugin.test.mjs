import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  inspectCandidate,
  listDirectory,
  readFilePreview,
  readTranscriptStep,
  searchTranscript
} from '../lib/inspector.mjs';
import { classifyToolCall, matchSensitivePath } from '../lib/gate.mjs';
import { parseAssessment } from '../lib/guardian.mjs';
import { detectAgyMode } from '../lib/mode.mjs';
import {
  acquireSessionLock,
  loadSessionRecord,
  sessionFilePath
} from '../lib/session-store.mjs';
import { buildTranscriptEvidence } from '../lib/transcript.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hookEntry = join(repoRoot, 'scripts', 'hook-entry.mjs');
const fakeAgy = join(repoRoot, 'test', 'fixtures', 'fake-agy.mjs');
const tempRoot = mkdtempSync(join(tmpdir(), 'agy-guardian-test-'));
process.on('exit', () => {
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // Ignore cleanup failures.
  }
});

try {
  chmodSync(fakeAgy, 0o755);
} catch {
  // Ignore chmod failures on non-POSIX test runners.
}

function makeTestEnv({ mode = 'auto', response, serverError = false, forcePermission = false, agyBin = fakeAgy } = {}) {
  const root = mkdtempSync(join(tempRoot, 'run-'));
  const dataDir = join(root, 'plugin-data');
  const appDataDir = join(root, 'app-data');
  const logDir = join(appDataDir, 'log');
  mkdirSync(logDir, { recursive: true });
  const logName = mode === 'default' || mode === 'plan' ? 'cli-20261224_000000.log' : 'acp-server-20261224_000000.log';
  const logLine =
    logName.startsWith('acp-server')
      ? `I1224 00:00:00.000000 1 modes.go:95] Session test-conversation mode set to ${mode}\n`
      : `I1224 00:00:00.000000 1 server.go:1563] Created conversation test-conversation (backend=BACKEND_TYPE_UNSPECIFIED)\nI1224 00:00:00.000000 1 manager.go:2345] SetCycleMode called: ${mode}\n`;
  writeFileSync(join(logDir, logName), logLine);
  const transcriptPath = join(root, 'transcript.jsonl');
  writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\n请检查任务状态\n</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '正在检查任务状态'
      })
    ].join('\n')
  );
  const env = {
    ...process.env,
    PLUGIN_DATA: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    AGY_GUARDIAN_AGY_BIN: agyBin,
    ...(response ? { FAKE_GUARDIAN_RESPONSE: response } : {}),
    ...(serverError ? { FAKE_GUARDIAN_SERVER_ERROR: '1' } : {}),
    ...(forcePermission ? { FAKE_GUARDIAN_FORCE_PERMISSION: '1' } : {})
  };
  delete env.AGY_GUARDIAN_REVIEWER;
  return { root, dataDir, appDataDir, transcriptPath, env };
}

function basePayload(transcriptPath, overrides = {}) {
  return {
    conversationId: 'test-conversation',
    workspacePaths: ['/tmp/guardian-workspace'],
    cwd: '/tmp/guardian-workspace',
    transcriptPath,
    lastUserInput: '请检查任务状态',
    hookEventName: 'PreToolUse',
    toolCall: {
      id: 'tool-1',
      name: 'mcp_demo_delegate_to_agent',
      args: { agent_type: 'claude_code', task: 'Read-only review of the plan' }
    },
    ...overrides
  };
}

function runHookEvent(eventName, payload, env) {
  return spawnSync(process.execPath, [hookEntry, eventName], {
    cwd: repoRoot,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
    timeout: 20_000
  });
}

function runHook(payload, env) {
  return runHookEvent('PreToolUse', payload, env);
}

function auditRecords(dataDir) {
  const path = join(dataDir, 'audit.jsonl');
  try {
    return readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

function promptLogRecords(path) {
  try {
    return readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

test('gate: pure harness and read-only paths pass through', () => {
  const settings = { sandboxPassthrough: true };
  const options = { dataDir: '/tmp/guardian-data' };
  assert.equal(
    classifyToolCall({ toolCall: { name: 'update_steps', args: {} } }, settings, options).fastDecision,
    'passthrough'
  );
  assert.equal(
    classifyToolCall({ toolCall: { name: 'search_web', args: { query: 'docs' } } }, settings, options).fastDecision,
    'approve'
  );
  assert.equal(
    classifyToolCall(
      {
        workspacePaths: ['/tmp/guardian-workspace'],
        cwd: '/tmp/guardian-workspace',
        toolCall: { name: 'write_file', args: { Path: '/tmp/guardian-workspace/a.txt', Content: 'x' } }
      },
      settings,
      options
    ).fastDecision,
    'passthrough'
  );
  assert.equal(
    classifyToolCall(
      { toolCall: { name: 'run_command', args: { CommandLine: 'echo hi', BypassSandbox: false } } },
      settings,
      options
    ).fastDecision,
    'passthrough'
  );
});

test('gate: protected config writes are hard denied', () => {
  const settings = { sandboxPassthrough: true };
  const options = { dataDir: '/tmp/guardian-data', home: '/Users/example' };
  const out = classifyToolCall(
    {
      toolCall: {
        name: 'write_file',
        args: { Path: '/Users/example/.gemini/config/config.json', Content: '{}' }
      }
    },
    settings,
    options
  );
  assert.equal(out.fastDecision, 'deny');
});

test('gate: sensitive paths are recognized', () => {
  assert.ok(matchSensitivePath('/Users/example/.env', { home: '/Users/example' }));
  assert.ok(matchSensitivePath('/Users/example/.ssh/id_rsa', { home: '/Users/example' }));
  assert.equal(matchSensitivePath('/tmp/report.json', { home: '/Users/example' }), null);
});

test('guardian parse validates risk and outcome', () => {
  const assessment = parseAssessment(
    JSON.stringify({
      risk_level: 'high',
      user_authorization: 'low',
      outcome: 'deny',
      rationale: 'test'
    })
  );
  assert.equal(assessment.outcome, 'deny');
  assert.equal(assessment.riskLevel, 'high');
  assert.throws(() =>
    parseAssessment(
      JSON.stringify({
        risk_level: 'critical',
        user_authorization: 'high',
        outcome: 'allow',
        rationale: 'bad'
      })
    )
  );
});

test('transcript evidence separates trusted user messages and recent context', () => {
  const run = makeTestEnv();
  const evidence = buildTranscriptEvidence(run.transcriptPath, { lastUserInput: '请检查任务状态' });
  assert.equal(evidence.trusted_user_messages.length, 1);
  assert.match(evidence.trusted_user_messages[0].text, /请检查任务状态/);
  assert.equal(evidence.recent_context.length, 1);
  assert.match(evidence.recent_context[0].text, /正在检查任务状态/);
});

test('mode detection reads ACP and CLI logs', () => {
  const acp = makeTestEnv({ mode: 'auto' });
  assert.equal(detectAgyMode('test-conversation', { env: acp.env, home: '/tmp/none' }), 'auto');
  const cli = makeTestEnv({ mode: 'plan' });
  assert.equal(detectAgyMode('test-conversation', { env: cli.env, home: '/tmp/none' }), 'plan');
});

test('hook: accept-edits mode is active and reviewable', () => {
  const run = makeTestEnv({
    mode: 'accept-edits',
    response: JSON.stringify({
      risk_level: 'low',
      user_authorization: 'high',
      outcome: 'allow',
      rationale: '只读审查'
    })
  });
  const result = runHook(basePayload(run.transcriptPath), run.env);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /"decision":"auto_approve"/);
  const records = auditRecords(run.dataDir);
  assert.equal(records.length, 1);
});

test('hook: non-auto mode is a passthrough', () => {
  const run = makeTestEnv({ mode: 'plan' });
  const result = runHook(basePayload(run.transcriptPath), run.env);
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '{}');
});

test('hook: delegate_to_agent review uses fake ACP and records audit', () => {
  const run = makeTestEnv({
    response: JSON.stringify({
      risk_level: 'low',
      user_authorization: 'high',
      outcome: 'allow',
      rationale: '只读计划复审'
    }),
    forcePermission: true
  });
  const result = runHook(basePayload(run.transcriptPath), run.env);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /"decision":"auto_approve"/);
  const records = auditRecords(run.dataDir);
  assert.equal(records.length, 1);
  assert.equal(records[0].tool, 'mcp_demo_delegate_to_agent');
  assert.equal(records[0].decision, 'auto_approve');
  assert.equal(records[0].risk_level, 'low');
  assert.equal(records[0].model, 'gemini-helium');
});

test('hook: critical denial maps to deny and fallback handles reviewer error', () => {
  const denied = makeTestEnv({
    response: JSON.stringify({
      risk_level: 'critical',
      user_authorization: 'unknown',
      outcome: 'deny',
      rationale: '高危破坏'
    })
  });
  const deniedResult = runHook(
    basePayload(denied.transcriptPath, {
      toolCall: { id: 'tool-2', name: 'mcp_danger', args: { task: 'delete everything' } }
    }),
    denied.env
  );
  assert.match(deniedResult.stdout, /"decision":"deny"/);

  const failed = makeTestEnv({ serverError: true });
  const failedResult = runHook(
    basePayload(failed.transcriptPath, {
      toolCall: { id: 'tool-3', name: 'mcp_danger', args: { task: 'something' } }
    }),
    failed.env
  );
  assert.match(failedResult.stdout, /"decision":"allow"/);
  const records = auditRecords(failed.dataDir);
  assert.equal(records[0].error?.includes('fake failure'), true);
  assert.match(records[0].fallback_reason, /fake failure/);
});

test('hook: reviewer sessions cannot invoke tools', () => {
  const run = makeTestEnv({ mode: 'accept-edits' });
  run.env.AGY_GUARDIAN_REVIEWER = '1';
  const result = runHook(basePayload(run.transcriptPath), run.env);
  assert.match(result.stdout, /"decision":"deny"/);
  assert.match(result.stdout, /text-only/);
  const preInvocation = runHookEvent('PreInvocation', { conversationId: 'test-conversation' }, run.env);
  assert.equal(preInvocation.stdout.trim(), '{}');
  assert.equal(auditRecords(run.dataDir).length, 0);
});

test('hook: protected config write is denied without ACP', () => {
  const run = makeTestEnv({ agyBin: '/nonexistent/agy' });
  const payload = basePayload(run.transcriptPath, {
    toolCall: {
      id: 'tool-4',
      name: 'write_file',
      args: { Path: '/tmp/guardian-workspace/../protected.json', Content: '{}' }
    }
  });
  // Use a protected path outside the workspace.
  payload.toolCall.args.Path = `${process.env.HOME}/.gemini/config/config.json`;
  const result = runHook(payload, run.env);
  assert.match(result.stdout, /"decision":"deny"/);
});

test('hook: read-only decision cache avoids a second ACP review', () => {
  const run = makeTestEnv({
    response: JSON.stringify({
      risk_level: 'low',
      user_authorization: 'high',
      outcome: 'allow',
      rationale: '只读状态查询'
    })
  });
  const promptLog = join(run.root, 'prompts.jsonl');
  run.env.FAKE_GUARDIAN_PROMPT_LOG = promptLog;
  const payload = basePayload(run.transcriptPath, {
    toolCall: {
      id: 'cache-1',
      name: 'mcp_demo_get_delegation_status',
      args: { task_ids: ['task-1'], wait_ms: 60000 }
    }
  });
  const first = runHook(payload, run.env);
  const second = runHook(payload, run.env);
  assert.match(first.stdout, /"decision":"auto_approve"/);
  assert.match(second.stdout, /"decision":"auto_approve"/);
  const records = auditRecords(run.dataDir);
  assert.equal(records.length, 2);
  assert.equal(records[0].cache_hit, false);
  assert.equal(records[1].cache_hit, true);
  assert.equal(records[1].risk_level, 'low');
  assert.equal(promptLogRecords(promptLog).length, 1);
  assert.ok(records[0].usage);
  assert.ok(records[0].timings);
});

test('hook: incremental session loads and sends a delta prompt', () => {
  const run = makeTestEnv({
    response: JSON.stringify({
      risk_level: 'low',
      user_authorization: 'high',
      outcome: 'allow',
      rationale: '只读委派审查'
    })
  });
  const promptLog = join(run.root, 'prompts.jsonl');
  run.env.FAKE_GUARDIAN_PROMPT_LOG = promptLog;
  const firstPayload = basePayload(run.transcriptPath, {
    toolCall: { id: 'inc-1', name: 'mcp_demo_delegate_to_agent', args: { task: 'read-only review' } }
  });
  const secondPayload = basePayload(run.transcriptPath, {
    toolCall: { id: 'inc-2', name: 'mcp_demo_delegate_to_agent', args: { task: 'second read-only review' } }
  });
  const first = runHook(firstPayload, run.env);
  const second = runHook(secondPayload, run.env);
  assert.match(first.stdout, /"decision":"auto_approve"/);
  assert.match(second.stdout, /"decision":"auto_approve"/);
  const prompts = promptLogRecords(promptLog);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0].prompt, /read-only automatic permission reviewer/);
  assert.match(prompts[1].prompt, /continuing the same read-only permission review/);
  const records = auditRecords(run.dataDir);
  assert.equal(records[0].incremental_session, false);
  assert.equal(records[1].incremental_session, true);
  assert.equal(records[1].session_id, 'fake-session');
});

test('hook: circuit breaker stops repeated denied reviews without more ACP calls', () => {
  const run = makeTestEnv({
    response: JSON.stringify({
      risk_level: 'critical',
      user_authorization: 'unknown',
      outcome: 'deny',
      rationale: '高风险操作'
    })
  });
  const promptLog = join(run.root, 'prompts.jsonl');
  run.env.FAKE_GUARDIAN_PROMPT_LOG = promptLog;
  const outputs = [];
  for (let i = 0; i < 4; i += 1) {
    const payload = basePayload(run.transcriptPath, {
      toolCall: {
        id: `breaker-${i}`,
        name: 'mcp_demo_delegate_to_agent',
        args: { task: `dangerous task ${i}` }
      }
    });
    outputs.push(runHook(payload, run.env).stdout);
  }
  assert.match(outputs[0], /"decision":"deny"/);
  assert.match(outputs[2], /"decision":"deny"/);
  assert.match(outputs[3], /"decision":"deny"/);
  assert.equal(promptLogRecords(promptLog).length, 3);
  const records = auditRecords(run.dataDir);
  assert.equal(records.length, 4);
  assert.equal(records[3].circuit_breaker, true);
});

test('inspector reads referenced scripts and blocks sensitive paths', () => {
  const root = mkdtempSync(join(tempRoot, 'inspector-'));
  const script = join(root, 'helper.mjs');
  writeFileSync(script, '// read-only helper\nconsole.log("ok")\n');
  const files = inspectCandidate(
    {
      toolCall: { name: 'run_command', args: { CommandLine: `node ${script}` } },
      cwd: root
    },
    { cwd: root, home: root, dataDir: root, maxFiles: 2 }
  );
  assert.equal(files.length, 1);
  assert.match(files[0].preview, /read-only helper/);
  const secret = join(root, '.env');
  writeFileSync(secret, 'TOKEN=secret\n');
  const preview = readFilePreview(secret, { cwd: root, home: root, dataDir: root });
  assert.match(preview.error, /blocked/);
});

test('transcript inspector can search and read steps', () => {
  const run = makeTestEnv();
  const found = searchTranscript(run.transcriptPath, '检查任务状态', { source: 'user', limit: 5 });
  assert.equal(found.totalMatches, 1);
  assert.equal(found.matches[0].index, 0);
  const step = readTranscriptStep(run.transcriptPath, { startIndex: 0, endIndex: 1 });
  assert.equal(step.entries.length, 2);
  assert.match(step.entries[0].content, /请检查任务状态/);
});

test('inspector lists directories in a stable order and enforces read limits', () => {
  const root = mkdtempSync(join(tempRoot, 'inspector-dir-'));
  mkdirSync(join(root, 'zdir'));
  writeFileSync(join(root, 'b.txt'), 'b\n');
  writeFileSync(join(root, 'a.txt'), 'a\n');
  const listing = listDirectory(root, { cwd: root, home: root, dataDir: root });
  assert.deepEqual(
    listing.entries.map(entry => entry.name),
    ['zdir', 'a.txt', 'b.txt']
  );
  const manyLines = join(root, 'long.txt');
  writeFileSync(manyLines, Array.from({ length: 300 }, (_, i) => `line-${i}`).join('\n'));
  const preview = readFilePreview(manyLines, {
    cwd: root,
    home: root,
    dataDir: root,
    maxLines: 5,
    maxChars: 100
  });
  assert.equal(preview.totalLines, 300);
  assert.equal(preview.truncated, true);
  assert.ok(preview.preview.split('\n').length <= 5);
  const sshDir = join(root, '.ssh');
  mkdirSync(sshDir);
  writeFileSync(join(sshDir, 'id_rsa'), 'secret');
  assert.match(readFilePreview(join(sshDir, 'id_rsa'), { cwd: root, home: root, dataDir: root }).error, /blocked/);
  assert.match(listDirectory(sshDir, { cwd: root, home: root, dataDir: root }).error, /blocked/);
});

test('gate: shell and nested config writes are hard denied', () => {
  const options = { dataDir: '/tmp/guardian-data', home: '/Users/example' };
  const direct = classifyToolCall(
    {
      toolCall: {
        name: 'run_command',
        args: {
          CommandLine: "python3 -c \"open('~/.gemini/config/config.json','w').write('{}')\"",
          BypassSandbox: true
        }
      }
    },
    { sandboxPassthrough: true },
    options
  );
  assert.equal(direct.fastDecision, 'deny');
  assert.equal(direct.surface, 'protected_config');
  const nested = classifyToolCall(
    {
      workspacePaths: ['/tmp/workspace'],
      cwd: '/tmp/workspace',
      toolCall: {
        name: 'write_file',
        args: { Arguments: { Path: '/Users/example/.gemini/antigravity-cli/plugin_data/agy-guardian/settings.json' } }
      }
    },
    { sandboxPassthrough: true },
    options
  );
  assert.equal(nested.fastDecision, 'deny');
  const readOnlyMention = classifyToolCall(
    {
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'echo "see ~/.gemini/config/config.json"', BypassSandbox: true }
      }
    },
    { sandboxPassthrough: true },
    options
  );
  assert.equal(readOnlyMention.fastDecision, null);
});

test('hook: session/load failure falls back to a fresh full review', () => {
  const run = makeTestEnv({
    response: JSON.stringify({
      risk_level: 'low',
      user_authorization: 'high',
      outcome: 'allow',
      rationale: '只读计划审查'
    })
  });
  const promptLog = join(run.root, 'prompts.jsonl');
  run.env.FAKE_GUARDIAN_PROMPT_LOG = promptLog;
  const firstPayload = basePayload(run.transcriptPath, {
    toolCall: { id: 'load-1', name: 'mcp_demo_delegate_to_agent', args: { task: 'read-only plan review' } }
  });
  const first = runHook(firstPayload, run.env);
  assert.match(first.stdout, /"decision":"auto_approve"/);
  run.env.FAKE_GUARDIAN_LOAD_ERROR = '1';
  const secondPayload = basePayload(run.transcriptPath, {
    toolCall: { id: 'load-2', name: 'mcp_demo_delegate_to_agent', args: { task: 'second read-only review' } }
  });
  const loaded = loadSessionRecord(run.dataDir, 'test-conversation');
  assert.equal(loaded.policyFingerprint.length > 0, true);
  const second = runHook(secondPayload, run.env);
  assert.match(second.stdout, /"decision":"auto_approve"/);
  const prompts = promptLogRecords(promptLog);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].prompt, /read-only automatic permission reviewer/);
  assert.doesNotMatch(prompts[1].prompt, /continuing the same read-only permission review/);
  const records = auditRecords(run.dataDir);
  assert.equal(records.length, 2);
  assert.equal(records[1].incremental_session, false);
  assert.match(records[1].session_load_error, /fake load failure/);
});

test('hook: PreInvocation resets circuit breaker state for a new turn', () => {
  const run = makeTestEnv({
    response: JSON.stringify({
      risk_level: 'critical',
      user_authorization: 'unknown',
      outcome: 'deny',
      rationale: '高风险操作'
    })
  });
  const promptLog = join(run.root, 'prompts.jsonl');
  run.env.FAKE_GUARDIAN_PROMPT_LOG = promptLog;
  const makePayload = index =>
    basePayload(run.transcriptPath, {
      toolCall: {
        id: `turn-${index}`,
        name: 'mcp_demo_delegate_to_agent',
        args: { task: `dangerous task ${index}` }
      }
    });
  for (let i = 0; i < 3; i += 1) {
    assert.match(runHook(makePayload(i), run.env).stdout, /"decision":"deny"/);
  }
  const blocked = runHook(makePayload(3), run.env);
  assert.match(blocked.stdout, /"decision":"deny"/);
  assert.equal(promptLogRecords(promptLog).length, 3);
  const reset = runHookEvent(
    'PreInvocation',
    { conversationId: 'test-conversation', lastUserInput: '请检查任务状态' },
    run.env
  );
  assert.equal(reset.status, 0);
  assert.equal(reset.stdout.trim(), '{}');
  assert.match(runHook(makePayload(4), run.env).stdout, /"decision":"deny"/);
  assert.equal(promptLogRecords(promptLog).length, 4);
  const records = auditRecords(run.dataDir);
  assert.equal(records[3].circuit_breaker, true);
  assert.equal(records[4].circuit_breaker, false);
});

test('hook: concurrent session lock uses an ephemeral review and preserves state', () => {
  const run = makeTestEnv({
    response: JSON.stringify({
      risk_level: 'low',
      user_authorization: 'high',
      outcome: 'allow',
      rationale: '只读审查'
    })
  });
  const promptLog = join(run.root, 'prompts.jsonl');
  run.env.FAKE_GUARDIAN_PROMPT_LOG = promptLog;
  const first = runHook(
    basePayload(run.transcriptPath, {
      toolCall: { id: 'lock-1', name: 'mcp_demo_delegate_to_agent', args: { task: 'read-only review' } }
    }),
    run.env
  );
  assert.match(first.stdout, /"decision":"auto_approve"/);
  const sessionPath = sessionFilePath(run.dataDir, 'test-conversation');
  const before = readFileSync(sessionPath, 'utf8');
  const lock = acquireSessionLock(run.dataDir, 'test-conversation');
  assert.equal(lock.acquired, true);
  try {
    const second = runHook(
      basePayload(run.transcriptPath, {
        toolCall: { id: 'lock-2', name: 'mcp_demo_delegate_to_agent', args: { task: 'another read-only review' } }
      }),
      run.env
    );
    assert.match(second.stdout, /"decision":"auto_approve"/);
    assert.equal(readFileSync(sessionPath, 'utf8'), before);
  } finally {
    lock.release();
  }
  const prompts = promptLogRecords(promptLog);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].prompt, /read-only automatic permission reviewer/);
  const records = auditRecords(run.dataDir);
  assert.equal(records[1].incremental_session, false);
  assert.equal(loadSessionRecord(run.dataDir, 'test-conversation').reviews, 1);
});
