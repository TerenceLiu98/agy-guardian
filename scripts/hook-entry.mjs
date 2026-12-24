#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { clipText, redactText } from '../lib/redact.mjs';
import { appendAudit } from '../lib/audit.mjs';
import { reviewWithAgy } from '../lib/agy-acp.mjs';
import { classifyToolCall } from '../lib/gate.mjs';
import { buildReviewPrompt, mapAssessmentToHookOutput } from '../lib/guardian.mjs';
import { detectAgyMode } from '../lib/mode.mjs';
import {
  loadSettings,
  resolveAgyBinary,
  resolveDataDirectory
} from '../lib/settings.mjs';
import { buildTranscriptEvidence } from '../lib/transcript.mjs';

async function readStdin() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function buildAuditRecord({
  payload,
  settings,
  classification,
  decision,
  riskLevel,
  userAuthorization,
  rationale,
  reason,
  elapsedMs,
  error
}) {
  const toolCall = payload?.toolCall || {};
  const toolName = String(toolCall.name || 'unknown');
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const isShell = toolName.toLowerCase() === 'run_command';
  const rawCommand = isShell ? String(args.CommandLine ?? '') : '';
  const argsText = isShell ? '' : JSON.stringify(args);
  const actionText = isShell ? rawCommand : argsText;
  return {
    timestamp: new Date().toISOString(),
    conversation_id: String(payload?.conversationId || ''),
    tool: toolName,
    command: isShell ? redactText(rawCommand) : null,
    arguments: isShell ? null : redactText(argsText),
    command_sha256: isShell ? sha256(rawCommand) : null,
    payload_sha256: sha256(`${toolName}\n${actionText}`),
    decision: decision || settings.fallbackDecision,
    risk_level: riskLevel ?? null,
    user_authorization: userAuthorization ?? null,
    rationale: rationale ? clipText(rationale, 400) : null,
    reason: reason ? clipText(reason, 400) : null,
    reviewer_backend: settings.reviewerBackend,
    model: settings.model,
    thought_level: settings.thoughtLevel,
    duration_ms: Math.max(0, Number(elapsedMs || 0)),
    error: error ? clipText(error, 500) : null
  };
}

function auditFromDecision({
  dataDir,
  settings,
  payload,
  classification,
  decision,
  riskLevel,
  userAuthorization,
  rationale,
  reason,
  elapsedMs,
  error
}) {
  if (!settings.auditLog) return;
  appendAudit(
    dataDir,
    buildAuditRecord({
      payload,
      settings,
      classification,
      decision,
      riskLevel,
      userAuthorization,
      rationale,
      reason,
      elapsedMs,
      error
    })
  );
}

async function runHook() {
  const eventArg = process.argv[2] || '';
  const raw = await readStdin();
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    writeJson({});
    return;
  }
  const eventName = eventArg || payload.hookEventName || 'PreToolUse';

  if (process.env.AGY_GUARDIAN_REVIEWER === '1') {
    if (eventName === 'PreToolUse') {
      writeJson({
        decision: 'deny',
        reason: '[agy-guardian] Reviewer sessions are text-only; tool calls are denied.'
      });
    } else {
      writeJson({});
    }
    return;
  }

  if (eventName !== 'PreToolUse') {
    writeJson({});
    return;
  }

  const dataDir = resolveDataDirectory();
  const settings = loadSettings(dataDir);

  if (!settings.enabled) {
    writeJson({});
    return;
  }

  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : '';
  const agyMode = detectAgyMode(conversationId, { env: process.env });
  if (!agyMode || !settings.activeModes.includes(agyMode)) {
    writeJson({});
    return;
  }

  const classification = classifyToolCall(payload, settings, { dataDir });
  const startedAt = Date.now();

  if (classification.fastDecision === 'passthrough') {
    writeJson({});
    return;
  }

  if (classification.fastDecision === 'approve') {
    const reason = `[agy-guardian] ${classification.reason || '只读操作'}`;
    writeJson({ decision: settings.approveDecision, reason });
    auditFromDecision({
      dataDir,
      settings,
      payload,
      classification,
      decision: settings.approveDecision,
      riskLevel: 'low',
      rationale: classification.reason || '只读操作',
      reason,
      elapsedMs: Date.now() - startedAt
    });
    return;
  }

  if (classification.fastDecision === 'deny') {
    const reason = `[agy-guardian] ${classification.reason || '受保护的配置路径不允许修改'}`;
    writeJson({ decision: 'deny', reason });
    auditFromDecision({
      dataDir,
      settings,
      payload,
      classification,
      decision: 'deny',
      riskLevel: 'critical',
      rationale: classification.reason || '受保护路径',
      reason,
      elapsedMs: Date.now() - startedAt
    });
    return;
  }

  try {
    const evidence = buildTranscriptEvidence(payload.transcriptPath, {
      lastUserInput: payload.lastUserInput || '',
      maxChars: settings.maxTranscriptChars,
      maxBytes: settings.maxTranscriptBytes
    });
    const prompt = buildReviewPrompt({
      toolCall: payload.toolCall || {},
      evidence,
      cwd: payload.cwd || '',
      workspacePaths: payload.workspacePaths || [],
      lastUserInput: payload.lastUserInput || ''
    });
    const result = await reviewWithAgy({
      settings,
      prompt,
      dataDir,
      agyBinary: resolveAgyBinary(),
      env: process.env
    });
    const output = mapAssessmentToHookOutput(result.assessment, settings);
    auditFromDecision({
      dataDir,
      settings,
      payload,
      classification,
      decision: output.decision,
      riskLevel: result.assessment.riskLevel,
      userAuthorization: result.assessment.userAuthorization,
      rationale: result.assessment.rationale,
      reason: output.reason,
      elapsedMs: Date.now() - startedAt
    });
    writeJson(output);
  } catch (error) {
    const message = error?.message || String(error);
    const fallback = settings.fallbackDecision || 'allow';
    const reason = `[agy-guardian] 自动审核不可用 (${clipText(message, 120)})，已回退原生流程。`;
    auditFromDecision({
      dataDir,
      settings,
      payload,
      classification,
      decision: fallback,
      rationale: reason,
      reason,
      elapsedMs: Date.now() - startedAt,
      error: message
    });
    writeJson({
      decision: fallback,
      reason
    });
  }
}

runHook().catch(error => {
  const message = error?.message || String(error);
  process.stderr.write(`[agy-guardian] hook error: ${message}\n`);
  process.stdout.write(
    `${JSON.stringify({
      decision: 'allow',
      reason: `[agy-guardian] Hook 内部异常 (${clipText(message, 120)})，已回退原生流程。`
    })}\n`
  );
});
