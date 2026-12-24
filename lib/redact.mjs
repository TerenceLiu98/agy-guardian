const SECRET_ASSIGN_RE =
  /(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH)[A-Z0-9_]*\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi;
const SECRET_FLAG_RE =
  /(--?(?:token|password|passwd|api[-_]?key|secret|access[-_]?key|auth[-_]?token|client[-_]?secret)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi;
const AUTH_HEADER_RE = /(\bAuthorization:\s*(?:Bearer|Basic|Token)\s+)[A-Za-z0-9._~+/=-]+/gi;
const BEARER_RE = /(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const URL_CRED_RE = /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^@\s]+)(@)/gi;

export function redactText(input, maxChars = 4_000) {
  let value = String(input ?? '');
  value = value.replace(SECRET_ASSIGN_RE, '$1***');
  value = value.replace(SECRET_FLAG_RE, '$1***');
  value = value.replace(AUTH_HEADER_RE, '$1***');
  value = value.replace(BEARER_RE, '$1***');
  value = value.replace(URL_CRED_RE, '$1***$3');
  if (value.length > maxChars) {
    value = `${value.slice(0, maxChars - 1)}…`;
  }
  return value;
}

export function clipText(input, maxChars) {
  const value = String(input ?? '');
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}
