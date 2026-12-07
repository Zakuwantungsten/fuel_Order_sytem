import * as cron from 'node-cron';
import BackupSchedule from '../models/BackupSchedule';
import backupService from '../services/backupService';
import logger from '../utils/logger';

/**
 * Backup Scheduler
 *
 * Runs every minute and checks for enabled BackupSchedule documents whose
 * nextRun time is due. For each due schedule it triggers a backup, then
 * updates lastRun and computes the next nextRun.
 */

let schedulerJob: cron.ScheduledTask | null = null;

/**
 * Given a BackupSchedule document whose job just ran, compute when it should
 * next execute. Uses the schedule's frequency / time / dayOfWeek / dayOfMonth
 * fields to step one period forward from the current time.
 */
function computeNextRun(schedule: {
  frequency: 'hourly' | 'daily' | 'weekly' | 'monthly';
  time: string;
  dayOfWeek?: number;
  dayOfMonth?: number;
}): Date {
  const [hours, minutes] = schedule.time.split(':').map(Number);

  const next = new Date();
  next.setSeconds(0, 0);

  if (schedule.frequency === 'hourly') {
    // Run every hour at the configured minute (only the mm of `time` matters).
    next.setMinutes(minutes, 0, 0);
    if (next <= new Date()) {
      next.setHours(next.getHours() + 1);
    }
  } else if (schedule.frequency === 'daily') {
    // Advance to the next occurrence of the configured time (always tomorrow or
    // later to prevent immediate re-runs right after a backup completes).
    next.setDate(next.getDate() + 1);
    next.setHours(hours, minutes, 0, 0);
  } else if (schedule.frequency === 'weekly') {
    const targetDay = schedule.dayOfWeek ?? 0; // default Sunday
    const daysUntil = ((targetDay - next.getDay() + 7) % 7) || 7;
    next.setDate(next.getDate() + daysUntil);
    next.setHours(hours, minutes, 0, 0);
  } else {
    // monthly
    const targetDom = schedule.dayOfMonth ?? 1;
    next.setDate(1); // avoid overflow (e.g. Jan 31 + 1 month)
    next.setMonth(next.getMonth() + 1);
    next.setDate(targetDom);
    next.setHours(hours, minutes, 0, 0);
  }

  return next;
}

async function runDueBackups() {
  try {
    const now = new Date();

    // Claim due schedules atomically so two runners can't advance the same row
    const dueSchedules = await BackupSchedule.find({
      enabled: true,
      nextRun: { $lte: now },
    });

    for (const schedule of dueSchedules) {
      const nextRun = computeNextRun({
        frequency: schedule.frequency,
        time: schedule.time,
        dayOfWeek: schedule.dayOfWeek,
        dayOfMonth: schedule.dayOfMonth,
      });

      const claimed = await BackupSchedule.findOneAndUpdate(
        {
          _id: schedule._id,
          enabled: true,
          nextRun: { $lte: now },
        },
        {
          $set: {
            lastRun: now,
            nextRun,
          },
        },
        { new: true },
      );

      if (!claimed) {
        logger.info(`[BACKUP SCHEDULER] Schedule "${schedule.name}" already claimed — skipping`);
        continue;
      }

      logger.info(`[BACKUP SCHEDULER] Queueing scheduled backup: "${claimed.name}" (${claimed.frequency})`);

      try {
        const tier = (['daily', 'weekly', 'monthly'] as const).find(t => t === claimed.frequency);
        const { enqueueBackgroundJob } = await import('../services/backgroundJobQueue');
        await enqueueBackgroundJob({
          name: 'backup-create',
          triggeredBy: 'system-scheduler',
          type: 'scheduled',
          retentionTier: tier,
        });
        logger.info(`[BACKUP SCHEDULER] Backup job enqueued for schedule: "${claimed.name}"`);
      } catch (err: any) {
        logger.error(`[BACKUP SCHEDULER] Backup enqueue failed for "${claimed.name}": ${String(err?.message ?? err)}`);
      }
    }

    // LE-1: Apply tiered retention cleanup for schedules with retentionPolicy
    const tieredSchedules = await BackupSchedule.find({ enabled: true, 'retentionPolicy.daily': { $exists: true } });
    for (const schedule of tieredSchedules) {
      try {
        if (schedule.retentionPolicy) {
          await backupService.cleanupTieredBackups(schedule.retentionPolicy);
        }
      } catch (err: any) {
        logger.warn(`[BACKUP SCHEDULER] Tiered retention cleanup failed for "${schedule.name}": ${String(err?.message ?? err)}`);
      }
    }

    // Fallback: Apply simple retention cleanup for schedules with only retentionDays
    const simpleSchedules = await BackupSchedule.find({ enabled: true, retentionDays: { $gt: 0 }, 'retentionPolicy.daily': { $exists: false } });
    for (const schedule of simpleSchedules) {
      try {
        await backupService.cleanupOldBackups(schedule.retentionDays);
      } catch (err: any) {
        logger.warn(`[BACKUP SCHEDULER] Retention cleanup failed for "${schedule.name}": ${String(err?.message ?? err)}`);
      }
    }

    // Global keep-N via queue (single-flight across workers)
    try {
      await backupService.scheduleConfiguredRetention();
    } catch (err: any) {
      logger.warn(`[BACKUP SCHEDULER] Global retention schedule failed: ${String(err?.message ?? err)}`);
    }
  } catch (err: any) {
    logger.error(`[BACKUP SCHEDULER] Error in runDueBackups: ${String(err?.message ?? err)}`);
  }
}

/**
 * Seed nextRun for any enabled schedule that does not yet have one set.
 * This runs once on startup so newly created schedules become active
 * without requiring a manual first-run trigger.
 */
async function seedNextRunIfMissing() {
  try {
    const schedules = await BackupSchedule.find({ enabled: true, nextRun: { $exists: false } });
    for (const schedule of schedules) {
      schedule.nextRun = computeNextRun({
        frequency: schedule.frequency,
        time: schedule.time,
        dayOfWeek: schedule.dayOfWeek,
        dayOfMonth: schedule.dayOfMonth,
      });
      await schedule.save();
      logger.info(`[BACKUP SCHEDULER] Initialised nextRun for schedule "${schedule.name}": ${schedule.nextRun}`);
    }
  } catch (err: any) {
    logger.warn('[BACKUP SCHEDULER] Could not seed nextRun values:', err.message);
  }
}

export function startBackupScheduler() {
  seedNextRunIfMissing().catch(() => { /* non-fatal */ });

  // Poll every minute for due schedules
  schedulerJob = cron.schedule('* * * * *', async () => {
    await runDueBackups();
  });

  logger.info('[BACKUP SCHEDULER] Started — polling every minute for due backup schedules');
}

export function stopBackupScheduler() {
  if (schedulerJob) {
    schedulerJob.stop();
    schedulerJob = null;
    logger.info('[BACKUP SCHEDULER] Stopped');
  }
}
