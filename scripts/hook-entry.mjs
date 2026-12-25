#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { clipText, redactText } from '../lib/redact.mjs';
import { appendAudit } from '../lib/audit.mjs';
import { reviewWithAgy } from '../lib/agy-acp.mjs';
import {
  circuitRefusal,
  hashUserInput,
  prepareTurnState,
  recordDecision,
  resetDenials
} from '../lib/circuit-breaker.mjs';
import {
  decisionCacheKey,
  getCachedAssessment,
  isReadOnlyCacheable,
  pruneDecisionCache,
  storeCachedAssessment
} from '../lib/decision-cache.mjs';
import { classifyToolCall } from '../lib/gate.mjs';
import { buildReviewPrompt, mapAssessmentToHookOutput } from '../lib/guardian.mjs';
import { inspectCandidate } from '../lib/inspector.mjs';
import { detectAgyMode } from '../lib/mode.mjs';
import {
  acquireSessionLock,
  computePolicyFingerprint,
  loadSessionRecord,
  pruneStaleSessionFiles,
  saveSessionRecord,
  sessionFilePath
} from '../lib/session-store.mjs';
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
  error,
  metrics = {}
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
    policy_fingerprint: metrics.policyFingerprint ?? null,
    cache_hit: Boolean(metrics.cacheHit),
    incremental_session: Boolean(metrics.incrementalSession),
    circuit_breaker: Boolean(metrics.circuitBreaker),
    fallback: Boolean(metrics.fallback),
    fallback_reason: metrics.fallbackReason ? clipText(metrics.fallbackReason, 300) : null,
    session_id: metrics.sessionId ?? null,
    session_load_error: metrics.sessionLoadError
      ? clipText(metrics.sessionLoadError, 300)
      : null,
    inspector_files: Number.isInteger(metrics.inspectorFiles) ? metrics.inspectorFiles : 0,
    usage: metrics.usage ?? null,
    timings: metrics.timings ?? null,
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
  error,
  metrics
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
      error,
      metrics
    })
  );
}

function handlePreInvocation(payload) {
  const dataDir = resolveDataDirectory();
  const settings = loadSettings(dataDir);
  if (!settings.enabled) return;
  const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : '';
  const sessionKey = conversationId || 'default';
  const lock = acquireSessionLock(dataDir, sessionKey, {
    staleMs: Math.max(settings.timeoutMs + 30_000, 180_000)
  });
  if (lock.acquired) {
    try {
      const path = sessionFilePath(dataDir, sessionKey);
      const existed = existsSync(path);
      const record = loadSessionRecord(dataDir, sessionKey);
      const hadDenials =
        (record.consecutiveDenials || 0) > 0 ||
        (Array.isArray(record.recentDenials) && record.recentDenials.some(Boolean));
      resetDenials(record);
      if (typeof payload?.lastUserInput === 'string' && payload.lastUserInput) {
        record.lastUserInputHash = hashUserInput(payload.lastUserInput);
      }
      if (existed || hadDenials || record.reviews > 0) {
        saveSessionRecord(dataDir, sessionKey, record);
      }
    } finally {
      lock.release();
    }
  }
  pruneDecisionCache(dataDir);
  pruneStaleSessionFiles(dataDir);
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

  if (eventName === 'PreInvocation') {
    handlePreInvocation(payload);
    writeJson({});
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
  const policyFingerprint = computePolicyFingerprint(settings);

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
      elapsedMs: Date.now() - startedAt,
      metrics: { policyFingerprint }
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
      elapsedMs: Date.now() - startedAt,
      metrics: { policyFingerprint }
    });
    return;
  }

  const sessionKey = conversationId || 'default';
  const lock = acquireSessionLock(dataDir, sessionKey, {
    staleMs: Math.max(settings.timeoutMs + 30_000, 180_000)
  });
  let record = loadSessionRecord(dataDir, sessionKey);
  let savedSessionRecord = false;

  try {
    prepareTurnState(record, payload.lastUserInput || '');

    const refusal = circuitRefusal(record, settings);
    if (refusal) {
      const reason = `[agy-guardian] ${refusal.message}`;
      auditFromDecision({
        dataDir,
        settings,
        payload,
        classification,
        decision: 'deny',
        riskLevel: 'high',
        userAuthorization: 'unknown',
        rationale: refusal.message,
        reason,
        elapsedMs: Date.now() - startedAt,
        metrics: {
          policyFingerprint,
          circuitBreaker: true,
          cacheHit: false,
          incrementalSession: false
        }
      });
      if (lock.acquired) {
        saveSessionRecord(dataDir, sessionKey, record);
        savedSessionRecord = true;
      }
      writeJson({ decision: 'deny', reason });
      return;
    }

    const cacheable = isReadOnlyCacheable(payload);
    let cacheKey = null;
    if (settings.decisionCacheTtlMs > 0 && cacheable) {
      cacheKey = decisionCacheKey({
        conversationId: sessionKey,
        payload,
        policyFingerprint
      });
      const cached = getCachedAssessment(dataDir, cacheKey);
      if (cached) {
        const output = mapAssessmentToHookOutput(cached.assessment, settings);
        recordDecision(record, output.decision);
        record.lastUserInputHash = sha256(payload.lastUserInput || '').slice(0, 32);
        if (lock.acquired) {
          saveSessionRecord(dataDir, sessionKey, record);
          savedSessionRecord = true;
        }
        auditFromDecision({
          dataDir,
          settings,
          payload,
          classification,
          decision: output.decision,
          riskLevel: cached.assessment.riskLevel,
          userAuthorization: cached.assessment.userAuthorization,
          rationale: cached.assessment.rationale,
          reason: output.reason,
          elapsedMs: Date.now() - startedAt,
          metrics: {
            policyFingerprint,
            cacheHit: true,
            incrementalSession: false
          }
        });
        writeJson(output);
        return;
      }
    }

    const inspections =
      settings.enableInspector !== false
        ? inspectCandidate(payload, {
            cwd: typeof payload.cwd === 'string' ? payload.cwd : process.cwd(),
            home: homedir(),
            dataDir,
            maxFiles: settings.maxInspectFiles
          })
        : [];

    const transcriptPath = payload.transcriptPath || '';
    const fullEvidence = buildTranscriptEvidence(transcriptPath, {
      lastUserInput: payload.lastUserInput || '',
      maxChars: settings.maxTranscriptChars,
      maxBytes: settings.maxTranscriptBytes
    });
    const fullPrompt = buildReviewPrompt({
      toolCall: payload.toolCall || {},
      evidence: fullEvidence,
      cwd: payload.cwd || '',
      workspacePaths: payload.workspacePaths || [],
      lastUserInput: payload.lastUserInput || '',
      localInspections: inspections,
      incremental: false
    });

    const canResume =
      lock.acquired &&
      settings.incrementalSessions !== false &&
      typeof record.sessionId === 'string' &&
      record.sessionId &&
      record.policyFingerprint === policyFingerprint;

    let followUpPrompt = null;
    if (canResume) {
      const deltaEvidence = buildTranscriptEvidence(transcriptPath, {
        lastUserInput: payload.lastUserInput || '',
        maxChars: settings.maxTranscriptChars,
        maxBytes: settings.maxTranscriptBytes,
        afterStepIndex: Number.isInteger(record.lastStepIndex) ? record.lastStepIndex : -1
      });
      followUpPrompt = buildReviewPrompt({
        toolCall: payload.toolCall || {},
        evidence: deltaEvidence,
        cwd: payload.cwd || '',
        workspacePaths: payload.workspacePaths || [],
        lastUserInput: payload.lastUserInput || '',
        localInspections: inspections,
        incremental: true
      });
    }

    const result = await reviewWithAgy({
      settings,
      fullPrompt,
      followUpPrompt,
      resumeSessionId: canResume ? record.sessionId : null,
      persistSession: lock.acquired,
      dataDir,
      agyBinary: resolveAgyBinary(),
      env: process.env
    });

    const output = mapAssessmentToHookOutput(result.assessment, settings);
    recordDecision(record, output.decision);
    record.reviews = (record.reviews || 0) + 1;
    record.sessionId = result.sessionId || record.sessionId;
    record.policyFingerprint = policyFingerprint;
    record.lastStepIndex = Math.max(
      Number.isInteger(record.lastStepIndex) ? record.lastStepIndex : -1,
      Number.isInteger(fullEvidence.last_step_index) ? fullEvidence.last_step_index : -1
    );
    if (
      cacheKey &&
      result.assessment.outcome === 'allow' &&
      result.assessment.riskLevel === 'low' &&
      output.decision === settings.approveDecision
    ) {
      storeCachedAssessment(dataDir, cacheKey, result.assessment, settings.decisionCacheTtlMs);
    }
    if (lock.acquired) {
      saveSessionRecord(dataDir, sessionKey, record);
      savedSessionRecord = true;
    }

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
      elapsedMs: Date.now() - startedAt,
      metrics: {
        policyFingerprint,
        cacheHit: false,
        incrementalSession: Boolean(result.reusedSession),
        sessionId: result.sessionId,
        sessionLoadError: result.loadError || null,
        inspectorFiles: inspections.length,
        usage: result.usage,
        timings: result.timings
      }
    });
    writeJson(output);
  } catch (error) {
    const message = error?.message || String(error);
    const fallback = settings.fallbackDecision || 'allow';
    const reason = `[agy-guardian] 自动审核不可用 (${clipText(message, 120)})，已回退原生流程。`;
    if (fallback === 'deny' || fallback === 'force_ask') {
      recordDecision(record, fallback);
    }
    if (lock.acquired && !savedSessionRecord) {
      saveSessionRecord(dataDir, sessionKey, record);
    }
    auditFromDecision({
      dataDir,
      settings,
      payload,
      classification,
      decision: fallback,
      rationale: reason,
      reason,
      elapsedMs: Date.now() - startedAt,
      error: message,
      metrics: {
        policyFingerprint,
        fallback: true,
        fallbackReason: message,
        cacheHit: false,
        incrementalSession: false
      }
    });
    writeJson({
      decision: fallback,
      reason
    });
  } finally {
    lock.release();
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
