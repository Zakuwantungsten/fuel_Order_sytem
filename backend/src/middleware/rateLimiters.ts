import rateLimit, { Options, RateLimitRequestHandler } from 'express-rate-limit';
import { Request, Response } from 'express';
import { config } from '../config';
import {
  shouldSkipRateLimit,
  shouldApplyAuthRateLimit,
  SERVICE_UNAVAILABLE_MESSAGE,
} from '../utils/requestSecurityContext';
import { getClientIP } from '../utils/getClientIP';
import BlocklistService from '../services/blocklistService';
import { securityLogService } from '../services/securityLogService';
import logger from '../utils/logger';
import { RedisStore, type SendCommandFn } from 'rate-limit-redis';
import Redis from 'ioredis';

/**
 * Build a Redis-backed store so rate-limit counts are shared across all pm2
 * cluster workers and survive restarts (the default MemoryStore is per-worker).
 *
 * Damage-proof by design:
 *  - If Redis is not configured (e.g. dev), returns undefined → express-rate-limit
 *    falls back to its in-memory store (today's behaviour).
 *  - Uses its OWN dedicated ioredis connection, created lazily at module load.
 *    The client object exists immediately and (lazyConnect) BUFFERS commands until
 *    it has connected, so `new RedisStore()` — which issues its Lua-script load at
 *    construction time — gets a pending promise instead of throwing. This avoids the
 *    module-load-order crash that a shared, not-yet-initialised client would cause.
 *  - Paired with `passOnStoreError: true` (see sharedLimiterOpts), any Redis error
 *    FAILS OPEN — the request is allowed through rather than erroring, so a Redis
 *    outage can never take the API down.
 */
let _rlRedis: Redis | null = null;

function getRateLimitRedis(): Redis | null {
  if (!config.redisUrl) return null;
  if (_rlRedis) return _rlRedis;
  _rlRedis = new Redis(config.redisUrl, {
    // rate-limit-redis recommends unlimited retries so a blip buffers rather than rejects.
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
    lazyConnect: true,
    retryStrategy: (times) => Math.min(times * 200, 5000),
  });
  _rlRedis.on('error', (err) =>
    logger.error('[RateLimit] Redis store error:', err.message),
  );
  _rlRedis.on('connect', () => logger.info('[RateLimit] Redis store connected'));
  return _rlRedis;
}

function makeStore(prefix: string): RedisStore | undefined {
  const client = getRateLimitRedis();
  if (!client) return undefined;
  return new RedisStore({
    prefix,
    sendCommand: ((...args: string[]) =>
      (client.call as (...a: string[]) => Promise<unknown>)(...args)) as SendCommandFn,
  });
}

/** Per-IP count of rate-limit window trips (Phase 2 escalation). */
const _rateLimitTrips = new Map<string, number>();
const TRIPS_MAX = 50_000;

function capTrips(): void {
  while (_rateLimitTrips.size > TRIPS_MAX) {
    const first = _rateLimitTrips.keys().next().value;
    if (first === undefined) break;
    _rateLimitTrips.delete(first);
  }
}

/**
 * Phase 2: when a rate limiter fires —
 *   1st trip → temporary ban (24h) + 429
 *   2nd+ trip → permanent ban + 429
 */
function rateLimitBanHandler(
  req: Request,
  res: Response,
  _next: unknown,
  optionsUsed: Options,
): void {
  const ip = getClientIP(req);
  const trips = (_rateLimitTrips.get(ip) || 0) + 1;
  _rateLimitTrips.set(ip, trips);
  capTrips();

  const tempMs = config.securityScannerTempBanMs > 0
    ? config.securityScannerTempBanMs
    : 24 * 60 * 60 * 1000;
  const durationMs = trips === 1 ? tempMs : null;

  logger.warn(
    `[RateLimit] IP ${ip} exceeded limit (trip #${trips}) → ${durationMs ? `${durationMs}ms ban` : 'permanent ban'}`,
  );

  (async () => {
    try {
      const ban = await BlocklistService.blockScanner(
        ip,
        'rate_limit',
        `Rate limit exceeded (trip #${trips}) on ${req.method} ${req.originalUrl || req.url}`,
        durationMs,
      );
      await securityLogService.logEvent({
        ip,
        method: req.method,
        url: req.originalUrl || req.url,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 500),
        eventType: 'rate_limited',
        severity: trips >= 2 ? 'high' : 'medium',
        metadata: {
          tripNumber: trips,
          banDurationMs: durationMs ?? 0,
          blocked: ban.blocked,
        },
        blocked: ban.blocked,
      });
    } catch (err) {
      logger.error('[RateLimit] Ban/log failed:', err);
    }
  })();

  res.status(optionsUsed.statusCode).json(optionsUsed.message);
}

const sharedLimiterOpts = {
  standardHeaders: true as const,
  legacyHeaders: false as const,
  handler: rateLimitBanHandler,
  // Fail OPEN on any store (Redis) error — a cache blip must never break the API.
  passOnStoreError: true as const,
};

/**
 * Strict rate limiter for authentication endpoints.
 * Only applies to IPs already flagged suspicious or auto-blocked — clean IPs
 * (typical first-time clerk/driver login) are not throttled.
 */
export const authRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  store: makeStore("rl:auth:"),
  message: { success: false, message: SERVICE_UNAVAILABLE_MESSAGE },
  skipSuccessfulRequests: true,
  skip: (req) => !shouldApplyAuthRateLimit(req),
  ...sharedLimiterOpts,
});

export const mfaSetupRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  store: makeStore("rl:mfa:"),
  message: { success: false, message: SERVICE_UNAVAILABLE_MESSAGE },
  skip: shouldSkipRateLimit,
  ...sharedLimiterOpts,
});

export const passwordResetRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  store: makeStore("rl:pwreset:"),
  message: { success: false, message: SERVICE_UNAVAILABLE_MESSAGE },
  skip: shouldSkipRateLimit,
  ...sharedLimiterOpts,
});

export const registrationRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  store: makeStore("rl:reg:"),
  message: { success: false, message: SERVICE_UNAVAILABLE_MESSAGE },
  skip: shouldSkipRateLimit,
  ...sharedLimiterOpts,
});

export const driverAuthRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  store: makeStore("rl:driverauth:"),
  message: { success: false, message: SERVICE_UNAVAILABLE_MESSAGE },
  skip: (req) => !shouldApplyAuthRateLimit(req),
  ...sharedLimiterOpts,
});

export const generalRateLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  max: config.rateLimitMaxRequests,
  store: makeStore("rl:general:"),
  message: { success: false, message: SERVICE_UNAVAILABLE_MESSAGE },
  skip: shouldSkipRateLimit,
  ...sharedLimiterOpts,
});

export const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: parseInt(process.env.API_RATE_LIMIT_MAX || '500', 10),
  store: makeStore("rl:api:"),
  message: { success: false, message: SERVICE_UNAVAILABLE_MESSAGE },
  skip: shouldSkipRateLimit,
  ...sharedLimiterOpts,
});

export const refreshTokenRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  store: makeStore("rl:refresh:"),
  message: { success: false, message: SERVICE_UNAVAILABLE_MESSAGE },
  skip: shouldSkipRateLimit,
  ...sharedLimiterOpts,
});

export const exportRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  store: makeStore("rl:export:"),
  message: { success: false, message: SERVICE_UNAVAILABLE_MESSAGE },
  skip: shouldSkipRateLimit,
  ...sharedLimiterOpts,
});

/**
 * Public LPO check. Slows guessing but never bans: stations share carrier IPs,
 * and a ban would stop them checking real LPOs.
 */
export const lpoVerifyRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 40,
  store: makeStore("rl:lpoverify:"),
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: true,
  message: { success: false, message: 'Too many checks. Wait a minute and try again.' },
  skip: shouldSkipRateLimit,
});

export type { RateLimitRequestHandler };
