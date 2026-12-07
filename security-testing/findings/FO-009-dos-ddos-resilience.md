# [Info/Low] DoS / DDoS resilience assessment  (ID: FO-009)
- Category: H (availability)
- Status: **Resilient to single-source DoS**; 2 hardening recommendations

## Tests run against the local instance (2026-12-07)

| Attack | Tool | Result |
|--------|------|--------|
| Slowloris (500 slow-header connections, 30s) | slowhttptest | **No impact** — health stayed 200 @ <3ms throughout |
| HTTP flood on `/api/health` (5k req, c=100) | ab | **0 failed**, 1,468 req/s, max 177ms |
| Flood on `/api/v1` from one IP (800 req) | curl xargs | **Rate-limited (429) at 500/min, then source IP AUTO-BLOCKED (403)** |
| ReDoS (1k–50k char inputs in query/UA/path) | curl | **No backtracking** — all <40ms; attack-pattern regexes are safe |
| Oversized body (12 MB) | curl | 413 rejected |
| Deeply-nested JSON (40k) | curl | Caught, worker survived |
| Credential brute | manual/hydra | Account lockout after 3 attempts |

**Verdict:** strong application-layer DoS defense. A flood from a single source is
rate-limited (500/min/IP) and then the IP is automatically banned via
BlocklistService. Slowloris and ReDoS are ineffective. The worker stayed healthy
(health 200 @ 2.5ms) after the entire battery.

## Honest limits & hardening recommendations

### 1. Volumetric / distributed DDoS is an EDGE responsibility
Per-IP app-layer limits + auto-block handle single-source and moderate distributed
floods, but a large **volumetric DDoS from thousands of IPs cannot be absorbed by
Node** — that is the job of the CDN/edge (Cloudflare, already in front per the
Dockerfile notes): enable "Under Attack" mode, L3/4 protection, and edge rate
rules. Keep the app-layer limits as defense-in-depth.

### 2. Rate-limit store is per-worker memory (not shared)  ← recommend fix
`apiRateLimiter` (and the others) use express-rate-limit's **default MemoryStore**.
With 2 pm2 cluster workers this means:
- The effective limit is ~2× the configured value (each worker counts separately).
- Counters reset on any worker restart.
**Recommendation (apply in STAGING, then load/failure-test before prod):** back
the limiters with Redis via `rate-limit-redis`, using a **damage-proof** pattern —
fall back to the default MemoryStore when Redis is absent, and **fail open** on any
store error so a Redis blip can NEVER take the API down:
```ts
import { RedisStore } from 'rate-limit-redis';
import { getRedisClient } from '../config/redis';

function makeStore(prefix: string) {
  const client = getRedisClient();            // ioredis | null
  if (!client) return undefined;              // → express-rate-limit uses MemoryStore
  return new RedisStore({ prefix, sendCommand: (...args: string[]) => client.call(...args) });
}
// each limiter: rateLimit({ ..., store: makeStore('rl:api:'), passOnStoreError: true })
//                                                             ^ express-rate-limit 7.5.1 — fail OPEN
```
Why not auto-applied here: it touches the hot path of every request across both
pm2 workers and adds a dependency; the guards above make it safe, but it should be
verified under cluster + Redis-down conditions in staging (can't be done on a
single local worker). **Merit is moderate, not urgent:** the actual flood
protection — the auto-block/blocklist — ALREADY propagates across workers via its
DB sync, so bans are cluster-wide today; only the raw 500/min counter is
per-worker.

### 3. (Observation) Authenticated requests skip the general rate limiter
`shouldSkipRateLimit` returns true for any valid Bearer token, so a compromised or
malicious authenticated account is not throttled on general API routes (per-route
limiters for export/etc. still apply). Acceptable trade-off; consider a high
per-user ceiling if account abuse is a concern.

### 4. (Optional) Explicit server timeouts
`server.ts` relies on Node's default `headersTimeout`/`requestTimeout`. Slowloris
was ineffective at 500 conns, but setting explicit
`server.headersTimeout`/`requestTimeout`/`keepAliveTimeout` documents intent and
adds margin under higher connection counts.
