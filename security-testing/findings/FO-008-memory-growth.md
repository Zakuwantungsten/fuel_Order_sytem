# [Medium] Memory growth / worker RSS creep (146MB → ~600MB over days)  (ID: FO-008)
- Category: resource management / availability
- Components: `middleware/uaBlockingMiddleware.ts`, `routes/honeypotRoutes.ts`,
  runtime/pm2 config
- Status: **Leak #1 FIXED**; RSS-retention mitigations recommended

## Root causes

### (1) Unbounded per-IP Maps — the real heap leak  ✅ FIXED
Two module-level `_hitCounts = new Map<string, number>()` counters added **one
entry per unique client IP and never evicted**:
- `middleware/uaBlockingMiddleware.ts` (ran on every request, global)
- `routes/honeypotRoutes.ts`

On a public API behind a proxy, `clientIP` is the *real* visitor IP, so bots and
scanners add a new key on every unique source — the Map grows for the life of the
worker (heapUsed climbs steadily → the daily creep). **It never showed in dev**
because from loopback every request is `127.0.0.1` (a single key).

**Fix applied:** bounded FIFO eviction (cap 50,000 entries), mirroring the
existing `rateLimiters.ts` / `suspicious404Middleware.ts` pattern:
```ts
const HIT_COUNTS_MAX = 50_000;
function capHitCounts(){ while (_hitCounts.size > HIT_COUNTS_MAX){ const f=_hitCounts.keys().next().value; if(f===undefined)break; _hitCounts.delete(f);} }
// called right after _hitCounts.set(ip, hits)
```
(The other IP-keyed maps — blocklistService, suspicious404, rateLimiters — were
audited and are already bounded with caps + time pruning.)

### (2) RSS not returned to the OS — separate, native-memory effect
Load test (3×5,000 requests): **heapUsed stayed flat/declined (170→149 MB, GC
healthy) while RSS kept rising (+82, +32, +27 MB) and did not fall.** That is V8
arenas + glibc `malloc` fragmentation holding freed pages — not a JS leak. Because
**pm2 reports RSS**, this alone can push a busy worker toward 600 MB.

**Recommended mitigations (ops, not a code bug):**
1. `pm2` memory-based restart in `ecosystem.config.js`:
   `max_memory_restart: '500M'` (complements the daily restart — recycles a worker
   before it bloats, with zero-downtime in cluster mode).
2. Reduce glibc arena fragmentation: run workers with `MALLOC_ARENA_MAX=2`
   (env). Big, reliable RSS reduction for Node under concurrency.
3. Optionally cap the JS heap: `node --max-old-space-size=512`.

## Verification
- Backend recompiled + restarted cleanly with the two fixes; health 200.
- heapUsed stable under sustained load (no hot-path leak).
- Full repro of (1) needs many distinct IPs (production-like); validated by code
  + the bounded-pattern precedent.

## Follow-ups to watch
- `services/blocklistService.ts` keeps a per-IP `events[]` array; confirm it is
  time/size-trimmed if a single IP can trigger many events over a worker's life.
- Re-check after deploy with `pm2 monit` / heap snapshots over 24–48h.
