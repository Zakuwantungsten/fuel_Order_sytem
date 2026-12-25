/**
 * Security Alert Service
 *
 * Centralised dispatcher for security alerts.
 * Delivers via four channels:
 *   1. Database – SecurityAlert model (persistent, queryable alert queue)
 *   2. Email    – sendCriticalEmail (to all super_admins + optional extra recipient)
 *   3. Slack    – slackNotificationService.sendNotification (webhook)
 *   4. WebSocket – real-time push to super_admin sockets ('security_alert' event)
 *
 * Rate-limited per (ip + eventType) to prevent alert storms.
 * Respects config toggle `securityEventLogging` and cooldown `securityAlertCooldownMs`.
 */

import { config } from '../config';
import { sendCriticalEmail } from './emailService';
import slackService from './slackNotificationService';
import { emitNotification } from './websocket';
import logger from '../utils/logger';
import {
  SecurityAlert,
  AlertSeverity as ModelAlertSeverity,
  AlertType,
  AlertStatus,
  ISecurityAlertDocument,
} from '../models/SecurityAlert';
import { SecurityIncident } from '../models/SecurityIncident';
import { BlockedIP } from '../models/BlockedIP';
import { SecurityEvent } from '../models/SecurityEvent';

/* ───────── Types ───────── */

export type AlertSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface SecurityAlertInput {
  eventType: string;       // e.g. 'ip_blocked', 'path_blocked'
  severity: AlertSeverity;
  ip: string;
  title: string;           // short human-readable title
  description: string;     // longer explanation
  details?: Record<string, string | number | boolean>;
  url?: string;            // the requested path
  method?: string;
}

/** Aggregated security activity for the scheduled digest email. */
export interface SecurityDigest {
  periodLabel: string;                 // e.g. "last 24 hours"
  since: Date;
  until: Date;
  totalBlocks: number;
  uniqueIPs: number;
  /** Blocks from scanner reasons (honeypot, path, 404, UA, rate_limit) */
  scannerBlocks: number;
  /** Blocks from auth / brute / manual / auto_escalation */
  authBlocks: number;
  byReason: { reason: string; count: number }[];
  topIPs: { ip: string; count: number; reason: string }[];
  criticalAlerts: number;
  highAlerts: number;
  /** HIGH alerts from scanner activity (may exceed blocks if exempt IPs) */
  scannerAlerts: number;
  openCritical: { title: string; severity: string; createdAt: Date }[];
  /** Requests refused in the period, including repeats from already-banned IPs */
  blockedRequests: number;
  /** Security events in the period, by type */
  detections: { type: string; count: number }[];
  /** Busiest hostile sources in the period, whether banned now or earlier */
  topSources: { ip: string; requests: number; types: string[] }[];
  /** Bans in force right now, whenever they were created */
  activeBans: number;
  protections: { name: string; enabled: boolean }[];
  hasActivity: boolean;
}

const SCANNER_BLOCK_REASONS = new Set([
  'honeypot',
  'path_probe',
  'suspicious_404',
  'ua_blocked',
  'rate_limit',
]);

const SCANNER_ALERT_EVENT_TYPES = [
  'honeypot_hit',
  'path_probe',
  'path_blocked',
  'suspicious_404',
  'ua_blocked',
  'rate_limited',
];

/* ───────── Cooldown state ───────── */

// key = `${ip}::${eventType}`, value = last alert timestamp (ms)
const _cooldowns = new Map<string, number>();

function isCoolingDown(ip: string, eventType: string): boolean {
  const key = `${ip}::${eventType}`;
  const last = _cooldowns.get(key);
  if (!last) return false;
  return Date.now() - last < config.securityAlertCooldownMs;
}

function markSent(ip: string, eventType: string): void {
  _cooldowns.set(`${ip}::${eventType}`, Date.now());
}

/** Exposed for testing */
export function _clearCooldowns(): void {
  _cooldowns.clear();
}

/* ───────── Block-spike state (coordinated-attack detection) ───────── */

// Rolling timestamps (ms) of recent IP blocks, used to detect a surge of
// auto-blocks that indicates a coordinated attack rather than routine scanning.
let _recentBlockTimes: number[] = [];

/** Exposed for testing */
export function _clearBlockSpikeState(): void {
  _recentBlockTimes = [];
}

/* ───────── Severity → email priority mapping ───────── */

const SEVERITY_TO_PRIORITY: Record<AlertSeverity, 'critical' | 'high' | 'medium' | 'low'> = {
  critical: 'critical',
  high: 'high',
  medium: 'medium',
  low: 'low',
};

/**
 * Event types that warrant a REAL-TIME email even at HIGH severity — these
 * require a human decision (account compromise, policy violation, exfiltration).
 *
 * Deliberately EXCLUDES routine auto-blocks (ip_blocked, path_probe,
 * rate_limited, ua_blocked, suspicious_404): the block already contained the
 * threat, so there is nothing for a human to do in the moment. Those go to
 * DB + WebSocket dashboard + Slack, and are rolled up into the scheduled
 * security digest (see jobs/securityDigest.ts). This mirrors how large SOCs
 * suppress "the defense worked" signals and reserve paging for events that
 * indicate a successful or escalating attack.
 *
 * A coordinated-attack SPIKE (many blocks in a short window) still escalates to
 * a single real-time critical alert — see `checkBlockSpike()` below.
 */
const HIGH_SEVERITY_EMAIL_EVENTS = new Set([
  'brute_force',       // targeted account attack
  'break_glass',       // emergency access used
  'emergency_unblock', // ops bulk-unblock invoked
  'impossible_travel', // account likely compromised
  'policy_change',     // security config modified
  'mfa_bypass',        // MFA defeated
  'bulk_export',       // potential data exfiltration
  'off_hours',         // sensitive off-hours bulk operation
]);

function shouldSendEmail(severity: AlertSeverity, eventType: string): boolean {
  if (severity === 'critical') return true;
  if (severity === 'high') return HIGH_SEVERITY_EMAIL_EVENTS.has(eventType);
  return false; // medium / low → dashboard + Slack only
}

const SEVERITY_EMOJI: Record<AlertSeverity, string> = {
  critical: '🚨',
  high: '⚠️',
  medium: '⚡',
  low: 'ℹ️',
};

/* ───────── Core dispatch ───────── */

class SecurityAlertService {
  /**
   * Dispatch a security alert across all configured channels.
   * Fail-open: channel failures are logged but never re-thrown.
   */
  async send(input: SecurityAlertInput): Promise<void> {
    // Check cooldown — avoid alert storms for the same IP + event
    if (isCoolingDown(input.ip, input.eventType)) {
      logger.debug(`[SecurityAlert] Cooldown active for ${input.ip}::${input.eventType}, skipping`);
      return;
    }
    markSent(input.ip, input.eventType);

    const emoji = SEVERITY_EMOJI[input.severity];

    // 0.  Database → persist to SecurityAlert collection for the admin alert queue
    try {
      await this.persistAlert(input);
    } catch (err) {
      logger.error('[SecurityAlert] Database persist failed:', err);
    }

    // 1.  WebSocket → real-time push to super_admin clients
    try {
      emitNotification(['super_admin'], {
        type: 'security_alert',
        title: `${emoji} ${input.title}`,
        message: input.description,
        severity: input.severity,
        ip: input.ip,
        eventType: input.eventType,
        details: input.details,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      logger.error('[SecurityAlert] WebSocket dispatch failed:', err);
    }

    // 2.  Email → only for critical severity or high-severity events that need human action.
    //     Routine scanner blocks (path_probe, ua_blocked, rate_limited, suspicious_404)
    //     go to DB + WebSocket + Slack only — the block is already working.
    if (shouldSendEmail(input.severity, input.eventType)) {
      try {
        const emailOpts: Parameters<typeof sendCriticalEmail>[0] = {
          subject: `${emoji} Security Alert: ${input.title}`,
          message: this.buildEmailBody(input),
          priority: SEVERITY_TO_PRIORITY[input.severity],
        };

        // Private SOC channel: when configured, critical alerts go only to you.
        if (config.securityAlertEmailOnly && config.securityAlertEmail) {
          emailOpts.recipientsOverride = [config.securityAlertEmail];
        } else if (config.securityAlertEmail) {
          emailOpts.additionalRecipients = [config.securityAlertEmail];
        }

        await sendCriticalEmail(emailOpts);
      } catch (err) {
        logger.error('[SecurityAlert] Email dispatch failed:', err);
      }
    } else {
      logger.debug(`[SecurityAlert] Email skipped for ${input.eventType} (${input.severity}) — dashboard/Slack only`);
    }

    // 3.  Slack → webhook notification
    try {
      await slackService.sendNotification({
        severity: input.severity === 'low' ? 'info' : input.severity,
        title: input.title,
        description: input.description,
        details: input.details as any,
        ipAddress: input.ip,
        timestamp: new Date(),
      });
    } catch (err) {
      logger.error('[SecurityAlert] Slack dispatch failed:', err);
    }
  }

  /* ───────── Convenience methods ───────── */

  /** Alert when an IP is auto-blocked by the blocklist service */
  async alertIPBlocked(ip: string, reason: string, details: string, durationMs: number | null): Promise<void> {
    const durationLabel = durationMs && durationMs > 0
      ? `${Math.round(durationMs / 60_000)} minutes`
      : 'permanently';

    await this.send({
      eventType: 'ip_blocked',
      severity: 'high',
      ip,
      title: `IP Auto-Blocked: ${ip}`,
      description: `IP address ${ip} has been blocked ${durationLabel}. Reason: ${reason}. ${details}`,
      details: {
        reason,
        duration: durationLabel,
        blockedBy: 'system',
      },
    });

    // Coordinated-attack detection: a surge of blocks escalates to ONE
    // aggregated real-time critical alert (not one email per IP).
    await this.checkBlockSpike();
  }

  /**
   * Detect a spike of auto-blocks within a short window (a likely coordinated
   * attack) and raise a single aggregated critical alert. Routine, steady
   * scanner traffic stays quiet (dashboard + digest only).
   */
  private async checkBlockSpike(): Promise<void> {
    try {
      const windowMs = (config as any).securityBlockSpikeWindowMs ?? 600_000;
      const threshold = (config as any).securityBlockSpikeThreshold ?? 25;
      if (!threshold || threshold <= 0) return;

      const now = Date.now();
      _recentBlockTimes.push(now);
      // Prune outside the window
      const cutoff = now - windowMs;
      _recentBlockTimes = _recentBlockTimes.filter((t) => t >= cutoff);

      if (_recentBlockTimes.length < threshold) return;

      const windowMin = Math.round(windowMs / 60_000);
      const count = _recentBlockTimes.length;

      // send() applies the per-(ip+eventType) cooldown, so at most one spike
      // email per cooldown period even if the surge continues.
      await this.send({
        eventType: 'block_spike',
        severity: 'critical',
        ip: 'multiple',
        title: `Elevated attack volume: ${count} IPs blocked in ${windowMin} min`,
        description:
          `The auto-block system has blocked ${count} IP address(es) in the last ${windowMin} minute(s), ` +
          `which exceeds the coordinated-attack threshold of ${threshold}. ` +
          `Individual blocks are suppressed; review the security dashboard for details.`,
        details: {
          blocksInWindow: count,
          windowMinutes: windowMin,
          threshold,
        },
      });
    } catch (err) {
      logger.error('[SecurityAlert] Block-spike check failed:', err);
    }
  }

  /**
   * Aggregate security activity over a rolling window for the scheduled digest.
   * Separates scanner blocks/alerts from auth blocks so digests are not confusing
   * when HIGH alerts exist without (or with) IP bans.
   */
  async buildDigest(windowMs: number, periodLabel = 'last 24 hours'): Promise<SecurityDigest> {
    const until = new Date();
    const since = new Date(until.getTime() - windowMs);

    const blocks = await BlockedIP.find({ blockedAt: { $gte: since } })
      .select('ip reason blockedAt')
      .lean();

    const reasonMap = new Map<string, number>();
    const ipMap = new Map<string, { count: number; reason: string }>();
    let scannerBlocks = 0;
    let authBlocks = 0;
    for (const b of blocks) {
      reasonMap.set(b.reason, (reasonMap.get(b.reason) || 0) + 1);
      const cur = ipMap.get(b.ip);
      ipMap.set(b.ip, { count: (cur?.count || 0) + 1, reason: b.reason });
      if (SCANNER_BLOCK_REASONS.has(b.reason)) scannerBlocks += 1;
      else authBlocks += 1;
    }

    const byReason = Array.from(reasonMap.entries())
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count);

    const topIPs = Array.from(ipMap.entries())
      .map(([ip, v]) => ({ ip, count: v.count, reason: v.reason }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    // Scanner bans are permanent, so a returning scanner creates no new ban record —
    // it only shows up as refused requests in SecurityEvent. Counting new bans alone
    // makes the digest drift to 0 while attacks continue.
    const inPeriod = { timestamp: { $gte: since, $lte: until } };
    const [blockedRequests, eventsByType, eventsByIp, activeBans] = await Promise.all([
      SecurityEvent.countDocuments({ ...inPeriod, blocked: true }),
      SecurityEvent.aggregate([
        { $match: inPeriod },
        { $group: { _id: '$eventType', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      SecurityEvent.aggregate([
        { $match: { ...inPeriod, blocked: true } },
        { $group: { _id: '$ip', requests: { $sum: 1 }, types: { $addToSet: '$eventType' } } },
        { $sort: { requests: -1 } },
        { $limit: 10 },
      ]),
      BlockedIP.countDocuments({
        isActive: true,
        $or: [{ expiresAt: null }, { expiresAt: { $gt: until } }],
      }),
    ]);

    const [criticalAlerts, highAlerts, scannerAlerts, openCriticalDocs] = await Promise.all([
      SecurityAlert.countDocuments({ createdAt: { $gte: since }, severity: 'critical' }),
      SecurityAlert.countDocuments({ createdAt: { $gte: since }, severity: 'high' }),
      SecurityAlert.countDocuments({
        createdAt: { $gte: since },
        severity: { $in: ['high', 'medium'] },
        $or: [
          { 'metadata.eventType': { $in: SCANNER_ALERT_EVENT_TYPES } },
          {
            title: {
              $regex: /Honeypot|Suspicious 404|Path Probe|Malicious User-Agent|Rate Limit/i,
            },
          },
        ],
      }),
      SecurityAlert.find({
        severity: { $in: ['critical', 'high'] },
        status: { $in: ['new', 'investigating'] },
      })
        .sort({ createdAt: -1 })
        .limit(10)
        .select('title severity createdAt')
        .lean(),
    ]);

    const openCritical = openCriticalDocs.map((a: any) => ({
      title: a.title,
      severity: a.severity,
      createdAt: a.createdAt,
    }));

    return {
      periodLabel,
      since,
      until,
      totalBlocks: blocks.length,
      uniqueIPs: ipMap.size,
      scannerBlocks,
      authBlocks,
      byReason,
      topIPs,
      criticalAlerts,
      highAlerts,
      scannerAlerts,
      openCritical,
      blockedRequests,
      detections: eventsByType.map((e: any) => ({ type: e._id, count: e.count })),
      topSources: eventsByIp.map((e: any) => ({ ip: e._id, requests: e.requests, types: e.types })),
      activeBans,
      protections: [
        { name: 'IP blocking', enabled: config.securityIpBlocking },
        { name: 'Path & payload blocking', enabled: config.securityPathBlocking },
        { name: 'Event logging', enabled: config.securityEventLogging },
      ],
      hasActivity: blockedRequests > 0 || blocks.length > 0 || criticalAlerts > 0 || highAlerts > 0 || scannerAlerts > 0,
    };
  }

  /** Alert on persistent path probing from the same IP */
  async alertPathProbe(ip: string, path: string, hitCount: number): Promise<void> {
    await this.send({
      eventType: 'path_probe',
      severity: hitCount >= 10 ? 'high' : 'medium',
      ip,
      title: `Path Probe Detected: ${ip}`,
      description: `IP ${ip} has probed ${hitCount} blocked path(s). Latest: ${path}`,
      details: {
        latestPath: path,
        totalProbes: hitCount,
      },
      url: path,
    });
  }

  /** Alert when rate-limiting kicks in */
  async alertRateLimited(ip: string, endpoint: string): Promise<void> {
    await this.send({
      eventType: 'rate_limited',
      severity: 'medium',
      ip,
      title: `Rate Limit Exceeded: ${ip}`,
      description: `IP ${ip} has been rate-limited on ${endpoint}.`,
      details: { endpoint },
      url: endpoint,
    });
  }

  /** Generic alert for custom scenarios */
  async alertCustom(input: SecurityAlertInput): Promise<void> {
    await this.send(input);
  }

  /* ───────── Database persistence & query ───────── */

  /**
   * Map eventType to AlertType enum value.
   */
  private mapAlertType(eventType: string): AlertType {
    const mapping: Record<string, AlertType> = {
      ip_blocked: 'autoblock_trigger',
      path_blocked: 'security_event',
      path_probe: 'security_event',
      ua_blocked: 'security_event',
      suspicious_404: 'security_event',
      honeypot_hit: 'security_event',
      rate_limited: 'security_event',
      csrf_failure: 'security_event',
      jwt_failure: 'auth_failure',
      auth_failure: 'auth_failure',
      brute_force: 'brute_force',
      impossible_travel: 'ueba_anomaly',
      off_hours: 'ueba_anomaly',
      bulk_export: 'ueba_anomaly',
      break_glass: 'break_glass_used',
      score_regression: 'score_regression',
      policy_change: 'policy_change',
      mfa_bypass: 'mfa_bypass',
    };
    return mapping[eventType] || 'security_event';
  }

  /**
   * Persist an alert to the SecurityAlert collection with deduplication.
   */
  private async persistAlert(input: SecurityAlertInput): Promise<ISecurityAlertDocument | null> {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

    // Dedup: skip if identical new alert exists in last hour
    const existing = await SecurityAlert.findOne({
      title: input.title,
      relatedIP: input.ip || undefined,
      status: 'new',
      createdAt: { $gte: oneHourAgo },
    }).lean();

    if (existing) {
      await SecurityAlert.updateOne(
        { _id: existing._id },
        { $set: { 'metadata.duplicateCount': ((existing.metadata as any)?.duplicateCount || 1) + 1 } },
      );
      return null;
    }

    const alert = await SecurityAlert.create({
      severity: input.severity,
      type: this.mapAlertType(input.eventType),
      title: input.title,
      message: input.description,
      metadata: { ...(input.details || {}), eventType: input.eventType },
      relatedIP: input.ip,
    });

    // Auto-create incident for critical alerts or break-glass usage
    if (alert && (input.severity === 'critical' || input.eventType === 'break_glass')) {
      await this.autoCreateIncident(alert);
    }

    return alert;
  }

  /**
   * Automatically create a SecurityIncident from a critical / break-glass alert.
   */
  private async autoCreateIncident(alert: ISecurityAlertDocument): Promise<void> {
    try {
      const year = new Date().getFullYear();
      const prefix = `INC-${year}-`;
      const last = await SecurityIncident.findOne({ incidentId: { $regex: `^${prefix}` } })
        .sort({ incidentId: -1 })
        .select('incidentId')
        .lean();
      const seq = last ? parseInt(last.incidentId.replace(prefix, ''), 10) + 1 : 1;
      const incidentId = `${prefix}${String(seq).padStart(4, '0')}`;

      await SecurityIncident.create({
        incidentId,
        severity: alert.severity,
        status: 'new',
        title: `[AUTO] ${alert.title}`,
        description: alert.message || 'Auto-created from critical security alert.',
        linkedAlerts: [alert._id.toString()],
        createdBy: 'system',
      });

      logger.info(`[SecurityAlert] Auto-created incident ${incidentId} from alert ${alert._id}`);
    } catch (err) {
      logger.error('[SecurityAlert] Auto-incident creation failed:', err);
    }
  }

  /**
   * Raise a direct alert (without email/slack/ws dispatch).
   * Used for break-glass, score regression, policy changes, etc.
   */
  async raiseAlert(params: {
    severity: ModelAlertSeverity;
    type: AlertType;
    title: string;
    message: string;
    metadata?: Record<string, any>;
    relatedIP?: string;
    relatedUserId?: string;
    relatedUsername?: string;
    relatedEventId?: string;
  }): Promise<ISecurityAlertDocument | null> {
    try {
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

      const existing = await SecurityAlert.findOne({
        title: params.title,
        relatedIP: params.relatedIP || undefined,
        status: 'new',
        createdAt: { $gte: oneHourAgo },
      }).lean();

      if (existing) {
        await SecurityAlert.updateOne(
          { _id: existing._id },
          { $set: { 'metadata.duplicateCount': ((existing.metadata as any)?.duplicateCount || 1) + 1 } },
        );
        return null;
      }

      return await SecurityAlert.create({
        severity: params.severity,
        type: params.type,
        title: params.title,
        message: params.message,
        metadata: params.metadata || {},
        relatedIP: params.relatedIP,
        relatedUserId: params.relatedUserId,
        relatedUsername: params.relatedUsername,
        relatedEventId: params.relatedEventId,
      });
    } catch (err) {
      logger.error('[SecurityAlertService] Failed to raise alert:', err);
      return null;
    }
  }

  /**
   * Get paginated, filtered alerts.
   */
  async getAlerts(
    filters: { status?: AlertStatus | AlertStatus[]; severity?: string | string[]; type?: string; from?: Date; to?: Date } = {},
    pagination: { page?: number; limit?: number } = {},
  ) {
    const { page = 1, limit = 50 } = pagination;
    const query: Record<string, any> = {};

    if (filters.status) {
      query.status = Array.isArray(filters.status) ? { $in: filters.status } : filters.status;
    }
    if (filters.severity) {
      query.severity = Array.isArray(filters.severity) ? { $in: filters.severity } : filters.severity;
    }
    if (filters.type) query.type = filters.type;
    if (filters.from || filters.to) {
      query.createdAt = {};
      if (filters.from) query.createdAt.$gte = filters.from;
      if (filters.to) query.createdAt.$lte = filters.to;
    }

    const [alerts, total] = await Promise.all([
      SecurityAlert.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      SecurityAlert.countDocuments(query),
    ]);

    return { alerts, total, page, limit, pages: Math.ceil(total / limit) };
  }

  /**
   * Count unread (new) alerts for the badge — only 'new' status so that
   * opening the Alerts tab (which bulk-acknowledges them) drives the badge to 0.
   */
  async getUnresolvedCount(): Promise<{ total: number; critical: number; high: number }> {
    const [total, critical, high] = await Promise.all([
      SecurityAlert.countDocuments({ status: 'new' }),
      SecurityAlert.countDocuments({ status: 'new', severity: 'critical' }),
      SecurityAlert.countDocuments({ status: 'new', severity: 'high' }),
    ]);
    return { total, critical, high };
  }

  /**
   * Bulk-acknowledge all 'new' alerts — called when the Alerts tab is opened.
   */
  async acknowledgeAllNew(username: string): Promise<number> {
    const result = await SecurityAlert.updateMany(
      { status: 'new' },
      { status: 'acknowledged', acknowledgedBy: username, acknowledgedAt: new Date() },
    );
    return result.modifiedCount;
  }

  /**
   * Acknowledge an alert.
   */
  async acknowledge(alertId: string, username: string): Promise<ISecurityAlertDocument | null> {
    return SecurityAlert.findByIdAndUpdate(
      alertId,
      { status: 'acknowledged', acknowledgedBy: username, acknowledgedAt: new Date() },
      { new: true },
    );
  }

  /**
   * Start investigating an alert.
   */
  async investigate(alertId: string, username: string): Promise<ISecurityAlertDocument | null> {
    return SecurityAlert.findByIdAndUpdate(
      alertId,
      { status: 'investigating', acknowledgedBy: username, acknowledgedAt: new Date() },
      { new: true },
    );
  }

  /**
   * Resolve an alert.
   */
  async resolve(alertId: string, username: string): Promise<ISecurityAlertDocument | null> {
    return SecurityAlert.findByIdAndUpdate(
      alertId,
      { status: 'resolved', resolvedBy: username, resolvedAt: new Date() },
      { new: true },
    );
  }

  /**
   * Mark alert as false positive.
   */
  async markFalsePositive(alertId: string, username: string): Promise<ISecurityAlertDocument | null> {
    return SecurityAlert.findByIdAndUpdate(
      alertId,
      { status: 'false_positive', resolvedBy: username, resolvedAt: new Date() },
      { new: true },
    );
  }

  /**
   * Add investigation note.
   */
  async addNote(alertId: string, authorId: string, author: string, text: string): Promise<ISecurityAlertDocument | null> {
    return SecurityAlert.findByIdAndUpdate(
      alertId,
      { $push: { notes: { author, authorId, text, createdAt: new Date() } } },
      { new: true },
    );
  }

  /* ───────── Internal helpers ───────── */

  private buildEmailBody(input: SecurityAlertInput): string {
    const lines: string[] = [
      `<strong>Event:</strong> ${input.eventType}`,
      `<strong>Severity:</strong> ${input.severity.toUpperCase()}`,
      `<strong>IP:</strong> ${input.ip}`,
    ];

    if (input.url) lines.push(`<strong>URL:</strong> ${input.url}`);
    if (input.method) lines.push(`<strong>Method:</strong> ${input.method}`);

    lines.push('', input.description);

    if (input.details && Object.keys(input.details).length > 0) {
      lines.push('', '<strong>Details:</strong>');
      for (const [k, v] of Object.entries(input.details)) {
        lines.push(`&nbsp;&nbsp;• ${k}: ${v}`);
      }
    }

    return lines.join('<br/>');
  }
}

export const securityAlertService = new SecurityAlertService();
