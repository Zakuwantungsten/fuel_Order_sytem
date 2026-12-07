import { config } from '../config';
import { BlockedIP, BlockReason } from '../models/BlockedIP';
import { IPRule } from '../models/IPRule';
import { SystemConfig } from '../models/SystemConfig';
import { matchesRule } from '../middleware/ipFilter';
import logger from '../utils/logger';
import { securityAlertService } from './securityAlertService';
import ipThreatIntelService from '../utils/ipThreatIntelService';

// ─── Types ───────────────────────────────────────────────────────────────────

interface SuspiciousRecord {
  count: number;
  events: Array<{ reason: string; timestamp: number }>;
  firstEvent: number;
}

interface BlockRecord {
  expiresAt: number | null;   // null = permanent
  reason: BlockReason;
  blockedAt: number;
}

// ─── In-Memory State ─────────────────────────────────────────────────────────

// Fast in-memory lookup for blocked IPs (avoids DB hit per request)
const blockedIPs = new Map<string, BlockRecord>();

// Suspicious event counts per IP (sliding window)
const suspiciousIPs = new Map<string, SuspiciousRecord>();

// IPs that recently completed a successful authentication (ip → expiry epoch ms).
// Strikes from these IPs are ignored so the firewall can never auto-block its own
// active users: an office/CGNAT egress IP is shared by every legitimate user, and
// their ordinary 404s (deleted records, stale deep-links) were accumulating
// strikes that blocked the whole site for everyone behind that IP.
const trustedIPs = new Map<string, number>();
const TRUSTED_IP_TTL_MS = 60 * 60 * 1000; // 1 hour after last successful auth

// Auto-escalation blocks must always expire. A DB-configured duration of 0/null
// means "permanent" in block(), which for *automatic* blocks turns one bad
// 10-minute window into a forever-outage for a shared IP. Manual admin blocks
// can still be permanent.
const AUTO_BLOCK_FALLBACK_MS = 10 * 60 * 1000;

/**
 * Probe/noise events that reject the request but do NOT escalate via strike
 * counting. Phase 2 bans for these use blockScanner() with temp→permanent
 * tiers instead of strike accumulation (avoids CGNAT lockouts from one-off noise).
 */
const NON_ESCALATING_REASONS = new Set<BlockReason>([
  'suspicious_404',
  'ua_blocked',
  'rate_limit',
]);

/** Reasons accepted by blockScanner (immediate ban path). */
export type ScannerBlockReason =
  | 'honeypot'
  | 'path_probe'
  | 'suspicious_404'
  | 'ua_blocked'
  | 'rate_limit';

// Track when we last synced from DB
let _lastDbSync = 0;
const DB_SYNC_INTERVAL_MS = 60_000; // Re-sync from DB every 60s

// Memory-only blocks (DB persist failed) are kept across syncs for this long
const MEMORY_BLOCK_GRACE_MS = 5 * 60 * 1000;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function normalizeIP(ip: string): string {
  // Strip IPv6-mapped IPv4 prefix
  if (ip.startsWith('::ffff:')) return ip.slice(7);
  return ip;
}

/** Prune expired entries from in-memory maps */
function pruneExpired(): void {
  const now = Date.now();
  for (const [ip, record] of blockedIPs) {
    if (record.expiresAt !== null && record.expiresAt <= now) {
      blockedIPs.delete(ip);
    }
  }
}

/** Prune old suspicious events outside the sliding window */
function pruneSuspiciousWindow(record: SuspiciousRecord): SuspiciousRecord {
  const windowStart = Date.now() - config.security404WindowMs;
  record.events = record.events.filter(e => e.timestamp >= windowStart);
  record.count = record.events.length;
  return record;
}

// Hard ceiling on the number of distinct IPs tracked in suspiciousIPs.
// pruneSuspiciousWindow bounds memory by TIME, but a flood of unique IPs
// (botnet / port-scan sweep) can create entries faster than they age out —
// turning the firewall's own bookkeeping into a memory-exhaustion DoS on the
// box it shares with MongoDB. This count cap makes the map bounded under attack
// too. The cap is far above any realistic count of genuinely suspicious IPs, so
// legitimate behaviour is never affected. Mirrors the trustedIPs size guard.
const SUSPICIOUS_IP_MAX = 50_000;

function capSuspiciousIPs(): void {
  if (suspiciousIPs.size <= SUSPICIOUS_IP_MAX) return;

  // Step 1 (cheap, non-destructive): drop entries whose sliding window has
  // fully expired anyway. This alone almost always brings us back under the cap.
  for (const [ip, record] of suspiciousIPs) {
    pruneSuspiciousWindow(record);
    if (record.count === 0) suspiciousIPs.delete(ip);
  }

  // Step 2 (only if a real flood is in progress): evict the oldest-first-seen
  // entries until under the cap. Oldest = least relevant to an active attack.
  while (suspiciousIPs.size > SUSPICIOUS_IP_MAX) {
    let oldestIp: string | null = null;
    let oldestTs = Infinity;
    for (const [ip, record] of suspiciousIPs) {
      if (record.firstEvent < oldestTs) {
        oldestTs = record.firstEvent;
        oldestIp = ip;
      }
    }
    if (oldestIp === null) break;
    suspiciousIPs.delete(oldestIp);
  }
}

// ─── Sync from DB ────────────────────────────────────────────────────────────

async function syncFromDB(): Promise<void> {
  try {
    const now = new Date();
    const activeBlocks = await BlockedIP.find({
      isActive: true,
      $or: [
        { expiresAt: null },
        { expiresAt: { $gt: now } },
      ],
    }).lean();

    // Coerce to epoch millis defensively: some persisted/restored docs may store
    // dates as strings rather than BSON Date, which would make `.getTime()` throw
    // and break the whole sync. Returns null for missing/invalid values.
    const toMillis = (v: any): number | null => {
      if (v == null) return null;
      const t = v instanceof Date ? v.getTime() : new Date(v).getTime();
      return Number.isNaN(t) ? null : t;
    };

    // Rebuild from DB authoritatively so unblocks done outside this process
    // (Security tab on another instance, the unblock-ips script, manual DB
    // edits) take effect within one sync interval instead of requiring a
    // restart. Memory-only blocks (whose DB persist failed) are kept for a
    // short grace period so they aren't silently dropped.
    const fresh = new Map<string, BlockRecord>();
    for (const block of activeBlocks) {
      const ip = normalizeIP(block.ip);
      fresh.set(ip, {
        expiresAt: toMillis(block.expiresAt),
        reason: block.reason,
        blockedAt: toMillis(block.blockedAt) ?? Date.now(),
      });
    }
    const memoryCutoff = Date.now() - MEMORY_BLOCK_GRACE_MS;
    for (const [ip, record] of blockedIPs) {
      if (!fresh.has(ip) && record.blockedAt > memoryCutoff) {
        fresh.set(ip, record);
      }
    }
    blockedIPs.clear();
    for (const [ip, record] of fresh) {
      blockedIPs.set(ip, record);
    }

    _lastDbSync = Date.now();
  } catch (err) {
    logger.error('BlocklistService: Failed to sync from DB', err);
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

const BlocklistService = {

  /**
   * Check if an IP is currently blocked.
   * Fast in-memory check, periodically synced from DB.
   */
  async isBlocked(ip: string): Promise<{ blocked: boolean; reason?: BlockReason; retryAfterMs?: number }> {
    if (!config.securityIpBlocking) {
      return { blocked: false };
    }

    const normalized = normalizeIP(ip);

    // Sync from DB periodically
    if (Date.now() - _lastDbSync > DB_SYNC_INTERVAL_MS) {
      await syncFromDB();
    }

    // Prune expired blocks
    pruneExpired();

    const record = blockedIPs.get(normalized);
    if (!record) {
      return { blocked: false };
    }

    // Check expiry
    if (record.expiresAt !== null && record.expiresAt <= Date.now()) {
      blockedIPs.delete(normalized);
      return { blocked: false };
    }

    const retryAfterMs = record.expiresAt !== null
      ? record.expiresAt - Date.now()
      : undefined;

    return { blocked: true, reason: record.reason, retryAfterMs };
  },

  /**
   * Mark an IP as trusted after a successful authentication. Trusted IPs do not
   * accumulate suspicious-event strikes (see recordSuspiciousEvent) for
   * TRUSTED_IP_TTL_MS. Manual blocks and IP rules still apply to trusted IPs.
   */
  markTrusted(ip: string): void {
    const normalized = normalizeIP(ip);
    trustedIPs.set(normalized, Date.now() + TRUSTED_IP_TTL_MS);

    // Opportunistic sweep so the map can't grow unbounded
    if (trustedIPs.size > 5000) {
      const now = Date.now();
      for (const [key, expiry] of trustedIPs) {
        if (expiry <= now) trustedIPs.delete(key);
      }
    }
  },

  /** True if the IP completed a successful authentication recently. */
  isTrusted(ip: string): boolean {
    const expiry = trustedIPs.get(normalizeIP(ip));
    if (!expiry) return false;
    if (expiry <= Date.now()) {
      trustedIPs.delete(normalizeIP(ip));
      return false;
    }
    return true;
  },

  /** Configured office/VPN egress from TRUSTED_ADMIN_IPS — never auto-blocked. */
  isConfiguredTrustedAdmin(ip: string): boolean {
    const rules = config.trustedAdminIps;
    if (!rules.length) return false;
    return rules.some((rule) => matchesRule(normalizeIP(ip), rule));
  },

  /** Trusted post-auth IP or configured admin egress — skip auto-escalation. */
  isExemptFromAutoBlock(ip: string): boolean {
    const normalized = normalizeIP(ip);
    return this.isTrusted(normalized) || this.isConfiguredTrustedAdmin(normalized);
  },

  /** Fast in-memory block check (no DB sync) — for sync rate-limit skip logic. */
  isBlockedSync(ip: string): { blocked: boolean; reason?: BlockReason; retryAfterMs?: number } {
    if (!config.securityIpBlocking) return { blocked: false };

    pruneExpired();
    const record = blockedIPs.get(normalizeIP(ip));
    if (!record) return { blocked: false };

    if (record.expiresAt !== null && record.expiresAt <= Date.now()) {
      blockedIPs.delete(normalizeIP(ip));
      return { blocked: false };
    }

    const retryAfterMs = record.expiresAt !== null ? record.expiresAt - Date.now() : undefined;
    return { blocked: true, reason: record.reason, retryAfterMs };
  },

  /** Current suspicious strike count within the sliding window (in-memory). */
  getSuspiciousStrikeCount(ip: string): number {
    const record = suspiciousIPs.get(normalizeIP(ip));
    if (!record) return 0;
    pruneSuspiciousWindow(record);
    return record.count;
  },

  /** Clear in-memory blocks immediately after emergency unblock (DB already updated). */
  flushMemoryBlocks(): void {
    blockedIPs.clear();
    suspiciousIPs.clear();
    _lastDbSync = 0;
  },

  /**
   * Record a suspicious event from an IP.
   * After N events within the sliding window → auto-block.
   */
  async recordSuspiciousEvent(ip: string, reason: BlockReason, details?: string): Promise<{ blocked: boolean }> {
    if (!config.securityIpBlocking) {
      return { blocked: false };
    }

    const normalized = normalizeIP(ip);
    const now = Date.now();

    // Never escalate against an IP that real users are actively logged in from,
    // or configured admin/office egress (TRUSTED_ADMIN_IPS).
    if (this.isExemptFromAutoBlock(normalized)) {
      logger.info(`BlocklistService: Suspicious event from exempt IP ${normalized} ignored (${reason})`);
      return { blocked: false };
    }

    // Phase 1: honeypot + path_probe → immediate permanent ban (same as blockScanner).
    if (reason === 'honeypot' || reason === 'path_probe') {
      if (this.isBlockedSync(normalized).blocked) {
        return { blocked: true };
      }
      await this.block(normalized, null, reason, details);
      return { blocked: true };
    }

    // Probe/noise: log the strike but do not accumulate toward IP-wide ban.
    if (NON_ESCALATING_REASONS.has(reason)) {
      logger.debug(`BlocklistService: Non-escalating event from ${normalized} (${reason}) — request rejected only`);
      return { blocked: false };
    }

    // Get or create suspicious record
    let record = suspiciousIPs.get(normalized);
    if (!record) {
      record = { count: 0, events: [], firstEvent: now };
      suspiciousIPs.set(normalized, record);
      // Enforce the count cap whenever a NEW distinct IP is added (the only
      // path that grows the map). No-op until the map exceeds SUSPICIOUS_IP_MAX.
      capSuspiciousIPs();
    }

    // Add the event
    record.events.push({ reason, timestamp: now });

    // Prune events outside the window
    pruneSuspiciousWindow(record);

    logger.debug(`BlocklistService: Suspicious event from ${normalized} (${reason}), count=${record.count}`, {
      ip: normalized,
      reason,
      count: record.count,
      threshold: config.securitySuspiciousThreshold,
    });

    // Check threshold for auto-block. Duration is clamped to a finite value:
    // a 0/null configured duration would create a PERMANENT block, which for
    // automatic escalation means one noisy window locks an IP out forever.
    if (record.count >= config.securitySuspiciousThreshold) {
      const durationMs = config.securityBlockDurationMs > 0
        ? config.securityBlockDurationMs
        : AUTO_BLOCK_FALLBACK_MS;
      await this.block(
        normalized,
        durationMs,
        'auto_escalation',
        `Auto-blocked after ${record.count} suspicious events. Last reason: ${reason}. ${details || ''}`
      );

      // Clear suspicious record after blocking
      suspiciousIPs.delete(normalized);
      return { blocked: true };
    }

    return { blocked: false };
  },

  /**
   * Immediate scanner ban. Respects IP-blocking kill switch and trusted/admin
   * exemptions. durationMs 0 or null = permanent.
   * If already temp-blocked and a permanent ban is requested, upgrades to permanent.
   */
  async blockScanner(
    ip: string,
    reason: ScannerBlockReason,
    details?: string,
    durationMs: number | null = null,
  ): Promise<{ blocked: boolean }> {
    if (!config.securityIpBlocking) {
      return { blocked: false };
    }

    const normalized = normalizeIP(ip);

    if (this.isExemptFromAutoBlock(normalized)) {
      logger.info(`BlocklistService: Scanner block skipped for exempt IP ${normalized} (${reason})`);
      return { blocked: false };
    }

    const wantPermanent = !durationMs || durationMs <= 0;
    const existing = blockedIPs.get(normalized);
    if (existing) {
      const stillActive = existing.expiresAt === null || existing.expiresAt > Date.now();
      if (stillActive) {
        // Upgrade temporary → permanent when re-offending under aggressive policy
        if (wantPermanent && existing.expiresAt !== null) {
          await this.block(normalized, null, reason, details || 'Upgraded to permanent after repeat offense');
          ipThreatIntelService.report(normalized, reason, details).catch(() => {});
        }
        return { blocked: true };
      }
      blockedIPs.delete(normalized);
    }

    await this.block(normalized, wantPermanent ? null : durationMs, reason, details);

    // Phase 3: opt-in public feed sync (AbuseIPDB) — fail-open, deduped
    ipThreatIntelService
      .report(normalized, reason, details)
      .catch(() => {});

    return { blocked: true };
  },

  /**
   * Manually or automatically block an IP.
   * @param durationMs - block duration in ms. 0 or null = permanent.
   */
  async block(ip: string, durationMs: number | null, reason: BlockReason, details?: string, blockedBy?: string): Promise<void> {
    const normalized = normalizeIP(ip);
    const now = Date.now();
    const expiresAt = durationMs && durationMs > 0 ? now + durationMs : null;

    // Add to in-memory map
    blockedIPs.set(normalized, {
      expiresAt,
      reason,
      blockedAt: now,
    });

    // Persist to DB
    try {
      // Deactivate any existing active blocks for this IP
      await BlockedIP.updateMany(
        { ip: normalized, isActive: true },
        { isActive: false }
      );

      // Create new block record
      await BlockedIP.create({
        ip: normalized,
        reason,
        blockedAt: new Date(now),
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        blockedBy: blockedBy || 'system',
        suspiciousCount: suspiciousIPs.get(normalized)?.count || 1,
        lastSuspiciousEvent: new Date(now),
        details: (details || '').slice(0, 1000),
        isActive: true,
      });

      logger.warn('BlocklistService: IP blocked', {
        event: 'IP_BLOCKED',
        ip: normalized,
        reason,
        durationMs,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : 'permanent',
        blockedBy: blockedBy || 'system',
      });

      // Fire alert to admins (email + Slack + WebSocket)
      securityAlertService.alertIPBlocked(
        normalized, reason, details || '', durationMs ?? null
      ).catch(() => {});

      // IP Gating: also add as persistent IP block rule
      if ((config as any).securityIpGating && blockedBy !== 'ip_gating') {
        try {
          const existing = await IPRule.findOne({ ip: normalized, type: 'block', isActive: true });
          if (!existing) {
            await IPRule.create({
              ip: normalized,
              type: 'block',
              description: `Auto-gated: ${reason}. ${(details || '').slice(0, 200)}`,
              isActive: true,
              createdBy: blockedBy || 'system:ip-gating',
            });
            logger.info('BlocklistService: IP added to persistent block rules (IP gating)', {
              ip: normalized, reason,
            });
          }
        } catch (gateErr) {
          logger.error('BlocklistService: Failed to add IP gating rule', { ip: normalized, gateErr });
        }
      }
    } catch (err) {
      logger.error('BlocklistService: Failed to persist block to DB', { ip: normalized, err });
      // In-memory block is still active even if DB persist fails
    }
  },

  /**
   * Unblock an IP (manual admin action).
   */
  async unblock(ip: string, unblockedBy: string): Promise<boolean> {
    const normalized = normalizeIP(ip);

    // Remove from in-memory
    blockedIPs.delete(normalized);
    suspiciousIPs.delete(normalized);

    // Update DB
    try {
      const result = await BlockedIP.updateMany(
        { ip: normalized, isActive: true },
        {
          isActive: false,
          unblockedAt: new Date(),
          unblockedBy,
        }
      );

      logger.info('BlocklistService: IP unblocked', {
        event: 'IP_UNBLOCKED',
        ip: normalized,
        unblockedBy,
        recordsUpdated: result.modifiedCount,
      });

      return result.modifiedCount > 0;
    } catch (err) {
      logger.error('BlocklistService: Failed to unblock in DB', { ip: normalized, err });
      return false;
    }
  },

  /**
   * Get all currently blocked IPs (active, not expired).
   */
  async getBlockedIPs(): Promise<Array<{
    ip: string;
    reason: BlockReason;
    blockedAt: Date;
    expiresAt: Date | null;
    blockedBy: string;
    suspiciousCount: number;
    details: string;
    isActive: boolean;
    lastSuspiciousEvent: string | null;
  }>> {
    try {
      const now = new Date();
      const blocks = await BlockedIP.find({
        isActive: true,
        $or: [
          { expiresAt: null },
          { expiresAt: { $gt: now } },
        ],
      })
        .sort({ blockedAt: -1 })
        .lean();

      return blocks.map(b => {
        const inMemory = suspiciousIPs.get(b.ip);
        const lastEvent = inMemory && inMemory.events.length > 0
          ? new Date(Math.max(...inMemory.events.map(e => e.timestamp))).toISOString()
          : null;
        return {
          ip: b.ip,
          reason: b.reason,
          blockedAt: b.blockedAt,
          expiresAt: b.expiresAt,
          blockedBy: b.blockedBy,
          suspiciousCount: b.suspiciousCount,
          details: b.details,
          isActive: b.isActive,
          lastSuspiciousEvent: lastEvent,
        };
      });
    } catch (err) {
      logger.error('BlocklistService: Failed to fetch blocked IPs', err);
      return [];
    }
  },

  /**
   * Get IPs with suspicious activity (not yet blocked).
   */
  getSuspiciousIPs(): Array<{
    ip: string;
    count: number;
    firstEvent: number;
    lastEvent: number;
    reasons: string[];
  }> {
    const result: Array<{
      ip: string;
      count: number;
      firstEvent: number;
      lastEvent: number;
      reasons: string[];
    }> = [];

    for (const [ip, record] of suspiciousIPs) {
      // Prune expired events first
      pruneSuspiciousWindow(record);
      if (record.count === 0) {
        suspiciousIPs.delete(ip);
        continue;
      }

      const reasons = [...new Set(record.events.map(e => e.reason))];
      const timestamps = record.events.map(e => e.timestamp);

      result.push({
        ip,
        count: record.count,
        firstEvent: Math.min(...timestamps),
        lastEvent: Math.max(...timestamps),
        reasons,
      });
    }

    return result.sort((a, b) => b.count - a.count);
  },

  /**
   * Get block history (all blocks, including expired/unblocked).
   */
  async getBlockHistory(options: {
    page?: number;
    limit?: number;
    ip?: string;
    reason?: string;
    activeOnly?: boolean;
  } = {}): Promise<{ data: any[]; total: number; page: number; limit: number }> {
    const page = options.page || 1;
    const limit = Math.min(options.limit || 50, 200);
    const skip = (page - 1) * limit;

    const filter: any = {};
    if (options.ip) filter.ip = { $regex: options.ip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    if (options.reason) filter.reason = options.reason;
    if (options.activeOnly) {
      filter.isActive = true;
      filter.$or = [
        { expiresAt: null },
        { expiresAt: { $gt: new Date() } },
      ];
    }

    try {
      const [data, total] = await Promise.all([
        BlockedIP.find(filter).sort({ blockedAt: -1 }).skip(skip).limit(limit).lean(),
        BlockedIP.countDocuments(filter),
      ]);

      return { data, total, page, limit };
    } catch (err) {
      logger.error('BlocklistService: Failed to fetch block history', err);
      return { data: [], total: 0, page, limit };
    }
  },

  /**
   * Get stats for the security dashboard.
   */
  async getStats(): Promise<{
    totalBlocked: number;
    activeBlocks: number;
    expiredBlocks: number;
    permanentBlocks: number;
    suspiciousIPs: number;
    byReason: Record<string, number>;
  }> {
    try {
      const now = new Date();

      const [totalBlocked, activeBlocks, expiredBlocks, permanentBlocks, reasonAgg] = await Promise.all([
        BlockedIP.countDocuments({}),
        BlockedIP.countDocuments({
          isActive: true,
          $or: [
            { expiresAt: null },
            { expiresAt: { $gt: now } },
          ],
        }),
        BlockedIP.countDocuments({
          $or: [
            { isActive: false },
            { expiresAt: { $lte: now } },
          ],
        }),
        BlockedIP.countDocuments({
          isActive: true,
          expiresAt: null,
        }),
        BlockedIP.aggregate([
          { $match: { isActive: true } },
          { $group: { _id: '$reason', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 20 },
        ]),
      ]);

      const byReason: Record<string, number> = {};
      for (const r of reasonAgg) {
        if (r._id) byReason[r._id] = r.count;
      }

      return {
        totalBlocked,
        activeBlocks,
        expiredBlocks,
        permanentBlocks,
        suspiciousIPs: suspiciousIPs.size,
        byReason,
      };
    } catch (err) {
      logger.error('BlocklistService: Failed to fetch stats', err);
      return { totalBlocked: 0, activeBlocks: 0, expiredBlocks: 0, permanentBlocks: 0, suspiciousIPs: 0, byReason: {} };
    }
  },

  /**
   * Clean up expired blocks in DB (called by cron or on startup).
   */
  async cleanupExpiredBlocks(): Promise<number> {
    try {
      const result = await BlockedIP.updateMany(
        {
          isActive: true,
          expiresAt: { $ne: null, $lte: new Date() },
        },
        { isActive: false }
      );

      if (result.modifiedCount > 0) {
        logger.info(`BlocklistService: Cleaned up ${result.modifiedCount} expired blocks`);
      }

      return result.modifiedCount;
    } catch (err) {
      logger.error('BlocklistService: Failed to cleanup expired blocks', err);
      return 0;
    }
  },

  /** Force re-sync from DB (e.g. after manual DB edits). */
  async forceSync(): Promise<void> {
    _lastDbSync = 0;
    await syncFromDB();
  },

  /** Clear all in-memory state (for testing). */
  _clearMemory(): void {
    blockedIPs.clear();
    suspiciousIPs.clear();
    trustedIPs.clear();
    _lastDbSync = 0;
  },

  /**
   * Load persisted autoblock config from DB into runtime config.
   * Called once on server startup after DB connection is ready.
   */
  async initConfig(): Promise<void> {
    try {
      const sysConfig = await SystemConfig.findOne({
        configType: 'security_settings',
        isDeleted: false,
      }).lean();

      const ab = sysConfig?.securitySettings?.autoblock;
      if (ab) {
        if (ab.ipBlockingEnabled !== undefined) (config as any).securityIpBlocking = ab.ipBlockingEnabled;
        if (ab.blockDurationMs !== undefined) (config as any).securityBlockDurationMs = ab.blockDurationMs;
        if (ab.suspiciousThreshold !== undefined) (config as any).securitySuspiciousThreshold = ab.suspiciousThreshold;
        if (ab.threshold404Count !== undefined) {
          // Phase 2: migrate legacy soft defaults (30 or 50) → 10
          let count = ab.threshold404Count;
          if (count === 30 || count === 50) count = 10;
          (config as any).security404CountThreshold = count;
        }
        if (ab.threshold404WindowMs !== undefined) (config as any).security404WindowMs = ab.threshold404WindowMs;
        if (ab.uaBlockingEnabled !== undefined) (config as any).securityUaBlocking = ab.uaBlockingEnabled;
        if (ab.ipGatingEnabled !== undefined) (config as any).securityIpGating = ab.ipGatingEnabled;
        logger.info('BlocklistService: Loaded autoblock config from DB', {
          ipBlocking: config.securityIpBlocking,
          blockDurationMs: config.securityBlockDurationMs,
          suspiciousThreshold: config.securitySuspiciousThreshold,
          threshold404Count: config.security404CountThreshold,
        });
      }
    } catch (err) {
      logger.warn('BlocklistService: Could not load autoblock config from DB, using env defaults', err);
    }
  },
};

export default BlocklistService;
