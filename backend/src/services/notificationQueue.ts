/**
 * notificationQueue.ts
 *
 * BullMQ-based async notification dispatch.
 * When Redis is available, push notifications are enqueued and processed
 * by a background worker — the HTTP request returns immediately.
 * When Redis is NOT available, falls back to direct (sync) sending.
 */

import { Queue, Worker, Job } from 'bullmq';
import { createBullMQConnection, isRedisAvailable } from '../config/redis';
import logger from '../utils/logger';

// ── Types ────────────────────────────────────────────────────────────────────

export interface PushJobData {
  recipients: string[];
  payload: {
    title: string;
    body: string;
    url?: string;
    tag?: string;
    data?: Record<string, string>;
  };
}

// ── Queue & Worker singletons ────────────────────────────────────────────────

const QUEUE_NAME = 'push-notifications';

let pushQueue: Queue<PushJobData> | null = null;
let pushWorker: Worker<PushJobData> | null = null;

/**
 * Initialize the BullMQ queue and worker.
 * Must be called AFTER Redis is connected (in server.ts startup).
 * If Redis is not available, this is a no-op and the system uses direct sending.
 */
export function initNotificationQueue(): void {
  if (!isRedisAvailable()) {
    logger.warn('NotificationQueue: Redis not available — push notifications will be sent synchronously.');
    return;
  }

  // Fail fast: when Redis is away, enqueuePush() falls back to sending directly.
  const queueConnection = createBullMQConnection({ failFast: true });
  const workerConnection = createBullMQConnection();

  if (!queueConnection || !workerConnection) {
    logger.warn('NotificationQueue: Could not create BullMQ connections — falling back to synchronous sending.');
    return;
  }

  // Create the queue (producer side)
  pushQueue = new Queue<PushJobData>(QUEUE_NAME, {
    connection: queueConnection,
    defaultJobOptions: {
      // sendPushDirect retries failed sends itself, so nobody is notified twice.
      attempts: 1,
      removeOnComplete: { count: 50 },   // keep last 50 completed jobs
      removeOnFail: { count: 50 },       // keep last 50 failed jobs
    },
  });

  // Create the worker (consumer side — runs in the same process).
  // No rate limit: these are orders people wait for, and Expo allows 600 a second.
  // Concurrency is modest because this worker shares the heap with the web server.
  pushWorker = new Worker<PushJobData>(
    QUEUE_NAME,
    async (job: Job<PushJobData>) => {
      // Lazy-import to avoid circular dependency at module load time
      const { sendPushDirect } = await import('./pushNotificationService');
      const waitedMs = Date.now() - job.timestamp;
      if (waitedMs > 2000) logger.warn(`Push job ${job.id} waited ${waitedMs} ms in the queue`);
      await sendPushDirect(job.data.recipients, job.data.payload);
    },
    {
      connection: workerConnection,
      concurrency: 20,
    },
  );

  pushWorker.on('completed', (job) => {
    logger.debug(`Push job ${job.id} completed`);
  });

  pushWorker.on('failed', (job, err) => {
    logger.error(`Push job ${job?.id} failed after ${job?.attemptsMade} attempts:`, err.message);
  });

  // Without a listener, a dropped Redis connection would surface as an unhandled error.
  pushQueue.on('error', (err) => {
    logger.error('Push queue error:', err.message);
  });

  pushWorker.on('error', (err) => {
    logger.error('Push worker error:', err.message);
  });

  logger.info('NotificationQueue: BullMQ queue + worker initialized');
}

/**
 * Enqueue a push notification job.
 * If the queue is not available (no Redis), returns false
 * and the caller should fall back to direct sending.
 */
export async function enqueuePush(
  recipients: string[],
  payload: PushJobData['payload']
): Promise<boolean> {
  if (!pushQueue) return false;

  try {
    await pushQueue.add('send-push', { recipients, payload }, {
      priority: 2, // normal priority
    });
    return true;
  } catch (err) {
    logger.error('Failed to enqueue push notification:', err);
    return false;
  }
}

/**
 * Enqueue a high-priority push notification (e.g., critical alerts).
 */
export async function enqueuePushUrgent(
  recipients: string[],
  payload: PushJobData['payload']
): Promise<boolean> {
  if (!pushQueue) return false;

  try {
    await pushQueue.add('send-push-urgent', { recipients, payload }, {
      priority: 1, // high priority — processed first
    });
    return true;
  } catch (err) {
    logger.error('Failed to enqueue urgent push notification:', err);
    return false;
  }
}

/**
 * Graceful shutdown — close worker and queue.
 */
export async function closeNotificationQueue(): Promise<void> {
  if (pushWorker) {
    await pushWorker.close();
    pushWorker = null;
  }
  if (pushQueue) {
    await pushQueue.close();
    pushQueue = null;
  }
  logger.info('NotificationQueue: closed');
}
