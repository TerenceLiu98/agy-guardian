import { createHash } from 'node:crypto';

const RECENT_WINDOW = 50;

export const CIRCUIT_BREAKER_MESSAGE =
  '本轮已连续多次被自动审核拒绝，guardian 暂时停止自动审核；请换用更安全的方法，或明确调整任务后再继续。';

export function hashUserInput(value) {
  return createHash('sha256').update(String(value || ''), 'utf8').digest('hex').slice(0, 32);
}

export function resetDenials(record) {
  record.consecutiveDenials = 0;
  record.recentDenials = [];
  return record;
}

export function prepareTurnState(record, lastUserInput) {
  const currentHash = hashUserInput(lastUserInput || '');
  let reset = false;
  if (record.lastUserInputHash && record.lastUserInputHash !== currentHash) {
    resetDenials(record);
    reset = true;
  }
  record.lastUserInputHash = currentHash;
  return { reset, hash: currentHash };
}

export function circuitRefusal(record, settings) {
  const maxConsecutive = settings.circuitBreakerMaxConsecutiveDenials ?? 3;
  const maxRecent = settings.circuitBreakerMaxRecentDenials ?? 10;
  const recentCount = Array.isArray(record.recentDenials)
    ? record.recentDenials.filter(Boolean).length
    : 0;
  if ((record.consecutiveDenials || 0) >= maxConsecutive || recentCount >= maxRecent) {
    return {
      message: CIRCUIT_BREAKER_MESSAGE,
      consecutiveDenials: record.consecutiveDenials || 0,
      recentDenials: recentCount
    };
  }
  return null;
}

export function isDeniedDecision(decision) {
  return decision === 'deny' || decision === 'force_ask';
}

export function recordDecision(record, decision) {
  const denied = isDeniedDecision(decision);
  record.consecutiveDenials = denied ? (record.consecutiveDenials || 0) + 1 : 0;
  if (!Array.isArray(record.recentDenials)) record.recentDenials = [];
  record.recentDenials.push(denied);
  if (record.recentDenials.length > RECENT_WINDOW) {
    record.recentDenials = record.recentDenials.slice(-RECENT_WINDOW);
  }
  return record;
}
