import crypto from 'crypto';
import { isIP } from 'net';
import { Request } from 'express';
import { config } from '../config';

/** Set by the /api route in frontend/vercel.json from Vercel's WEB_PROXY_SECRET. */
export const WEB_PROXY_HEADER = 'x-web-proxy-secret';
const MIN_SECRET_LENGTH = 32;

const sha256 = (value: string): Buffer => crypto.createHash('sha256').update(value).digest();

/**
 * 'verified'   — came through our own Vercel project, so its X-Forwarded-For is genuine
 * 'mismatched' — carries the header, but it does not match (or no secret is configured here)
 * 'none'       — direct traffic (mobile app, websockets, scanners)
 */
export function webProxyStatus(req: Request): 'verified' | 'mismatched' | 'none' {
  const sent = req.headers[WEB_PROXY_HEADER];
  if (typeof sent !== 'string' || !sent) return 'none';
  const secret = config.webProxySecret;
  if (!secret || secret.length < MIN_SECRET_LENGTH) return 'mismatched';
  return crypto.timingSafeEqual(sha256(sent), sha256(secret)) ? 'verified' : 'mismatched';
}

/**
 * Extracts the real client IP from the request.
 *
 * Priority order (Cloudflare Tunnel setup):
 *   0. X-Forwarded-For   — ONLY when the request proves it came through our Vercel
 *                          project. Website traffic is proxied browser → Vercel →
 *                          Cloudflare, so CF-Connecting-IP is a shared Vercel address
 *                          there. Vercel overwrites X-Forwarded-For with the visitor's IP.
 *   1. CF-Connecting-IP  — injected by Cloudflare edge; cannot be spoofed by the client
 *   2. X-Forwarded-For   — first (leftmost) IP; Cloudflare prepends the real client IP here
 *   3. req.ip            — Express trust-proxy resolved IP
 *   4. socket address    — raw TCP peer (last resort)
 *
 * Strips the ::ffff: IPv4-mapped IPv6 prefix so all callers receive a plain IP string.
 */
export function getClientIP(req: Request): string {
  if (webProxyStatus(req) === 'verified') {
    const visitor = normalize(String(req.headers['x-forwarded-for'] || '').split(',')[0].trim());
    if (isIP(visitor)) return visitor;
  }

  const cfIP = req.headers['cf-connecting-ip'];
  if (typeof cfIP === 'string' && cfIP.trim()) {
    return normalize(cfIP.trim());
  }

  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return normalize(forwarded.split(',')[0].trim());
  }

  if (req.ip) return normalize(req.ip);

  return normalize(req.socket.remoteAddress || 'unknown');
}

function normalize(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}
