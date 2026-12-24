import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function auditPath(dataDir) {
  return join(dataDir, 'audit.jsonl');
}

export function appendAudit(dataDir, record) {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const path = auditPath(dataDir);
    appendFileSync(path, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    process.stderr.write(`[agy-guardian] audit write failed: ${error?.message || String(error)}\n`);
  }
}
