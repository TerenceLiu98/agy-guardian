import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import { join } from 'node:path';
import { POLICY_VERSION } from './constants.mjs';

function keyFor(conversationId) {
  return createHash('sha256').update(String(conversationId || 'default'), 'utf8').digest('hex').slice(0, 32);
}

export function sessionsDirectory(dataDir) {
  return join(dataDir, 'sessions');
}

export function sessionFilePath(dataDir, conversationId) {
  return join(sessionsDirectory(dataDir), `${keyFor(conversationId)}.json`);
}

export function sessionLockFilePath(dataDir, conversationId) {
  return join(sessionsDirectory(dataDir), `${keyFor(conversationId)}.lock`);
}

export function computePolicyFingerprint(settings) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        policyVersion: POLICY_VERSION,
        reviewerBackend: settings.reviewerBackend,
        model: settings.model,
        thoughtLevel: settings.thoughtLevel,
        maxTranscriptChars: settings.maxTranscriptChars,
        incrementalSessions: settings.incrementalSessions,
        enableInspector: settings.enableInspector,
        maxInspectFiles: settings.maxInspectFiles
      }),
      'utf8'
    )
    .digest('hex');
}

export function emptySessionRecord(conversationId) {
  return {
    conversationId: String(conversationId || ''),
    sessionId: null,
    policyFingerprint: null,
    lastStepIndex: -1,
    reviews: 0,
    consecutiveDenials: 0,
    recentDenials: [],
    lastUserInputHash: null,
    updatedAt: null
  };
}

export function loadSessionRecord(dataDir, conversationId) {
  const path = sessionFilePath(dataDir, conversationId);
  if (!existsSync(path)) return emptySessionRecord(conversationId);
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object') return emptySessionRecord(conversationId);
    const recent = Array.isArray(raw.recentDenials)
      ? raw.recentDenials.map(Boolean).slice(-50)
      : [];
    return {
      ...emptySessionRecord(conversationId),
      sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : null,
      policyFingerprint:
        typeof raw.policyFingerprint === 'string' && raw.policyFingerprint ? raw.policyFingerprint : null,
      lastStepIndex: Number.isSafeInteger(raw.lastStepIndex) ? raw.lastStepIndex : -1,
      reviews: Number.isSafeInteger(raw.reviews) && raw.reviews >= 0 ? raw.reviews : 0,
      consecutiveDenials:
        Number.isSafeInteger(raw.consecutiveDenials) && raw.consecutiveDenials >= 0
          ? raw.consecutiveDenials
          : 0,
      recentDenials: recent,
      lastUserInputHash:
        typeof raw.lastUserInputHash === 'string' && raw.lastUserInputHash ? raw.lastUserInputHash : null,
      updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null
    };
  } catch {
    return emptySessionRecord(conversationId);
  }
}

export function saveSessionRecord(dataDir, conversationId, record) {
  const dir = sessionsDirectory(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = sessionFilePath(dataDir, conversationId);
  const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const payload = {
    ...emptySessionRecord(conversationId),
    ...record,
    conversationId: String(conversationId || ''),
    recentDenials: Array.isArray(record?.recentDenials)
      ? record.recentDenials.map(Boolean).slice(-50)
      : [],
    updatedAt: new Date().toISOString()
  };
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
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
  return payload;
}

export function pruneStaleSessionFiles(dataDir, { now = Date.now(), maxAgeMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  let removed = 0;
  try {
    const dir = sessionsDirectory(dataDir);
    if (!existsSync(dir)) return removed;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(dir, entry.name);
      try {
        const stat = statSync(path);
        if (now - stat.mtimeMs > maxAgeMs) {
          unlinkSync(path);
          removed += 1;
        }
      } catch {
        // Ignore concurrent cleanup failures.
      }
    }
  } catch {
    // Session pruning is best effort.
  }
  return removed;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function isStaleLock(lockPath, staleMs) {
  try {
    const stat = statSync(lockPath);
    if (Date.now() - stat.mtimeMs > staleMs) return true;
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (!raw) return Date.now() - stat.mtimeMs > 5_000;
    const parsed = JSON.parse(raw);
    if (Number.isInteger(parsed.pid) && !isProcessAlive(parsed.pid)) return true;
    return typeof parsed.acquiredAt === 'number' && Date.now() - parsed.acquiredAt > staleMs;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    try {
      return Date.now() - statSync(lockPath).mtimeMs > 5_000;
    } catch {
      return true;
    }
  }
}

export function acquireSessionLock(dataDir, conversationId, { staleMs = 180_000 } = {}) {
  const dir = sessionsDirectory(dataDir);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // If the directory cannot be created, degrade to an unlocked ephemeral review.
    return { acquired: true, release() {} };
  }
  const lockPath = sessionLockFilePath(dataDir, conversationId);
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, acquiredAt: Date.now() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, payload, null, 'utf8');
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        acquired: true,
        release() {
          if (released) return;
          released = true;
          try {
            const current = JSON.parse(readFileSync(lockPath, 'utf8'));
            if (current?.token !== token) return;
          } catch {
            return;
          }
          try {
            unlinkSync(lockPath);
          } catch {
            // Ignore cleanup failures.
          }
        }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        return { acquired: true, release() {} };
      }
      if (attempt === 0 && isStaleLock(lockPath, staleMs)) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Ignore race with another reclaimer.
        }
        continue;
      }
      return { acquired: false, release() {} };
    }
  }
  return { acquired: false, release() {} };
}
