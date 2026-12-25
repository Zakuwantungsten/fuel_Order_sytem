/**
 * Percent-decode up to 3 times (stopping when stable or malformed), so
 * `/%2e%65nv` and `/%252e%2565nv` are judged as `/.env`.
 */
export function decodeRepeatedly(value: string): string {
  let current = value;
  for (let i = 0; i < 3; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      break;
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

/** Canonical form of a request path for pattern matching only (never routing). */
export function normalizeRequestPath(requestPath: string): string {
  return decodeRepeatedly(requestPath).replace(/\/{2,}/g, '/').toLowerCase();
}
