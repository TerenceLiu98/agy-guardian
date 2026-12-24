import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { classifyToolCall, matchSensitivePath } from '../lib/gate.mjs';
import { parseAssessment } from '../lib/guardian.mjs';
import { detectAgyMode } from '../lib/mode.mjs';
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
      name: 'mcp_codeg-mcp_delegate_to_agent',
      args: { agent_type: 'claude_code', task: 'Read-only review of the plan' }
    },
    ...overrides
  };
}

function runHook(payload, env) {
  return spawnSync(process.execPath, [hookEntry, 'PreToolUse'], {
    cwd: repoRoot,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
    timeout: 20_000
  });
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
  assert.equal(records[0].tool, 'mcp_codeg-mcp_delegate_to_agent');
  assert.equal(records[0].decision, 'auto_approve');
  assert.equal(records[0].risk_level, 'low');
  assert.equal(records[0].model, 'gemini-4-neon');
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
