/**
 * Payload guard — rejects injection / RCE syntax in query strings and bodies.
 *
 * Patterns need real attack *syntax* (a quote break-out, a tautology, a timing
 * call), never plain keywords, so free text such as "select fuel from depot" is
 * never rejected. SQL patterns are applied to the query string only.
 *
 * A hit is rejected with 400 and logged, but never bans the IP: web traffic is
 * proxied by Vercel, so the address seen here may be shared by real users.
 */

import { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { getClientIP } from '../utils/getClientIP';
import { decodeRepeatedly } from '../utils/normalizeRequestPath';
import { hasValidAccessToken } from '../utils/requestSecurityContext';
import { securityLogService } from '../services/securityLogService';
import logger from '../utils/logger';

/** Code / command execution markers — applied to query strings and bodies. */
export const CODE_EXEC_PATTERNS: RegExp[] = [
  /\$\{jndi:/i,
  /__import__\s*\(/i,
  /\bos\.system\s*\(/i,
  /\bcheck_output\s*\(/i,
  /\brequire\s*\(\s*['"](child_process|fs|net)['"]\s*\)/i,
  /\bprocess\.mainModule\b/i,
  /<\?php/i,
];

/** Query-string only. */
export const QUERY_ATTACK_PATTERNS: RegExp[] = [
  ...CODE_EXEC_PATTERNS,
  /\bchild_process\b/i,
  /\/etc\/passwd/i,
  /(\.\.[/\\]){2,}/,
  /<script\b/i,
  /\bunion\s+(all\s+)?select\b/i,
  /['"]\s*(or|and)\s+['"]?\w+['"]?\s*=\s*['"]?\w+/i,
  /\b(or|and)\s+\d+\s*=\s*\d+/i,
  /['";)]\s*(drop\s+table|insert\s+into|delete\s+from|exec\s+xp_)/i,
  /\b(sleep|benchmark|pg_sleep)\s*\(\s*\d/i,
  /\bwaitfor\s+delay\b/i,
  /\binformation_schema\b/i,
  /\bxp_cmdshell\b/i,
];

// Bounds so a large legitimate import can never turn this check into a CPU sink.
const MAX_STRINGS = 5_000;
const MAX_STRING_LENGTH = 10_000;
const MAX_DEPTH = 12;

export function findQueryAttack(rawQuery: string): string | null {
  if (!rawQuery) return null;
  const raw = rawQuery.slice(0, MAX_STRING_LENGTH);
  const decoded = decodeRepeatedly(raw.replace(/\+/g, ' '));
  const hit = QUERY_ATTACK_PATTERNS.find((re) => re.test(raw) || re.test(decoded));
  return hit ? hit.source : null;
}

export function findBodyAttack(body: unknown): string | null {
  let budget = MAX_STRINGS;

  const visit = (value: unknown, depth: number): string | null => {
    if (budget <= 0 || depth > MAX_DEPTH) return null;
    if (typeof value === 'string') {
      budget -= 1;
      const text = value.slice(0, MAX_STRING_LENGTH);
      return CODE_EXEC_PATTERNS.find((re) => re.test(text))?.source ?? null;
    }
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) {
        const hit = visit(child, depth + 1);
        if (hit) return hit;
        if (budget <= 0) return null;
      }
    }
    return null;
  };

  return visit(body, 0);
}

function reject(req: Request, res: Response, where: 'query' | 'body', pattern: string): void {
  const ip = getClientIP(req);
  const signedIn = hasValidAccessToken(req);

  logger.warn('Rejected injection payload', {
    event: 'PAYLOAD_BLOCKED', where, pattern, ip, method: req.method, path: req.path, signedIn,
  });

  // The payload itself is not stored — a body may contain credentials.
  securityLogService.logEvent({
    ip,
    method: req.method,
    url: req.path,
    userAgent: String(req.headers['user-agent'] || '').slice(0, 500),
    eventType: 'path_blocked',
    severity: 'high',
    metadata: { reason: `injection:${where}`, matchedPattern: pattern, signedIn },
    blocked: true,
  }).catch(() => {});

  res.status(400).json({ success: false, message: 'Invalid input detected' });
}

export function queryPayloadGuard(req: Request, res: Response, next: NextFunction): void {
  if (!config.securityPathBlocking) return next();
  const url = req.originalUrl || req.url || '';
  const q = url.indexOf('?');
  const hit = q === -1 ? null : findQueryAttack(url.slice(q + 1));
  if (hit) return reject(req, res, 'query', hit);
  next();
}

export function bodyPayloadGuard(req: Request, res: Response, next: NextFunction): void {
  if (!config.securityPathBlocking) return next();
  const hit = findBodyAttack(req.body);
  if (hit) return reject(req, res, 'body', hit);
  next();
}
