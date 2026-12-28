import { Server as HTTPServer } from 'http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { getRedisPub, getRedisSub } from '../config/redis';
import logger from '../utils/logger';
import { isTokenStillValid } from '../middleware/auth';

let io: SocketIOServer | null = null;

// Store connected users by role and userId for targeted notifications
const connectedUsers = new Map<string, Set<string>>(); // userId -> Set of socket IDs

interface AuthSocket extends Socket {
  userId?: string;
  username?: string;
  role?: string;
  sid?: string;
}

interface ClientEventGuard {
  roles: string[];
  validate?: (payload: unknown) => boolean;
}

const clientEventGuards: Record<string, ClientEventGuard> = {
  // Add client-emitted events here with role and payload validation.
  // Example:
  // 'truck:position:update': {
  //   roles: ['driver', 'admin'],
  //   validate: (payload) => typeof payload === 'object' && payload !== null,
  // },
};

/**
 * Initialize WebSocket server
 */
export const initializeWebSocket = (server: HTTPServer): SocketIOServer => {
  io = new SocketIOServer(server, {
    cors: {
      origin: config.corsOrigin || '*',
      credentials: true,
    },
    transports: ['websocket', 'polling'],
    pingInterval: 25000,
    pingTimeout: 20000,
    maxHttpBufferSize: 1e6,
    connectionStateRecovery: {
      maxDisconnectionDuration: 30 * 1000, // 30 seconds — limits per-socket event buffer in heap
    },
  });

  // Attach Redis adapter for multi-instance pub/sub (if Redis is available)
  const pub = getRedisPub();
  const sub = getRedisSub();
  if (pub && sub) {
    io.adapter(createAdapter(pub, sub));
    logger.info('Socket.io: Redis adapter attached — multi-instance pub/sub enabled');
  } else {
    logger.warn('Socket.io: Running in-memory only (no Redis). Multi-instance broadcasting will NOT work.');
  }

  // Authentication middleware
  io.use(async (socket: AuthSocket, next) => {
    const token = socket.handshake.auth.token || socket.handshake.headers.authorization?.replace('Bearer ', '');

    if (!token) {
      logger.warn('WebSocket connection attempt without token');
      return next(new Error('Authentication required'));
    }

    try {
      const decoded = jwt.verify(token, config.jwtSecret) as any;
      if (!(await isTokenStillValid(decoded))) return next(new Error('Invalid token'));
      socket.userId = decoded.userId;
      socket.username = decoded.username;
      socket.role = decoded.role;
      socket.sid = decoded.sid;
      next();
    } catch (error) {
      logger.error('WebSocket authentication failed:', error);
      return next(new Error('Invalid token'));
    }
  });

  // Connection handler
  io.on('connection', (socket: AuthSocket) => {
    // debug, not info: at 600 concurrent users connect/reconnect churn would
    // otherwise flood the logs and add constant heap/I-O pressure.
    logger.debug(`WebSocket client connected: ${socket.username} (${socket.role}) - Socket ID: ${socket.id}`);

    socket.use((packet, next) => {
      const eventName = packet[0];
      const payload = packet[1];

      const guard = clientEventGuards[eventName];
      if (!guard) {
        logger.warn(`Blocked unregistered socket event: ${eventName}`, {
          user: socket.username,
          role: socket.role,
          socketId: socket.id,
        });
        return next(new Error('Event not allowed'));
      }

      if (guard.roles.length > 0 && (!socket.role || !guard.roles.includes(socket.role))) {
        logger.warn(`Blocked unauthorized socket event: ${eventName}`, {
          user: socket.username,
          role: socket.role,
          socketId: socket.id,
        });
        return next(new Error('Not authorized'));
      }

      if (guard.validate && !guard.validate(payload)) {
        logger.warn(`Blocked invalid socket payload: ${eventName}`, {
          user: socket.username,
          role: socket.role,
          socketId: socket.id,
        });
        return next(new Error('Invalid payload'));
      }

      return next();
    });

    // Track connected user
    if (socket.userId) {
      if (!connectedUsers.has(socket.userId)) {
        connectedUsers.set(socket.userId, new Set());
      }
      connectedUsers.get(socket.userId)!.add(socket.id);
    }

    // Join room based on role (for role-based notifications)
    if (socket.role) {
      socket.join(`role:${socket.role}`);
      logger.debug(`User ${socket.username} joined role room: role:${socket.role}`);
    }

    // Join room based on username (for specific user notifications)
    if (socket.username) {
      socket.join(`user:${socket.username}`);
      logger.debug(`User ${socket.username} joined user room: user:${socket.username}`);
    }

    // Join room based on userId (for direct user notifications keyed by MongoDB ObjectId)
    // emitNotification() stores creatorUserId (ObjectId string) as recipient for personal notifications
    if (socket.userId) {
      socket.join(`user:${socket.userId}`);
      logger.debug(`User ${socket.username} joined userId room: user:${socket.userId}`);
    }

    // Lets one device's session be ended without touching the user's other devices
    if (socket.sid) socket.join(`session:${socket.sid}`);

    // Handle disconnection
    socket.on('disconnect', () => {
      logger.debug(`WebSocket client disconnected: ${socket.username} - Socket ID: ${socket.id}`);
      
      // Remove from connected users
      if (socket.userId && connectedUsers.has(socket.userId)) {
        connectedUsers.get(socket.userId)!.delete(socket.id);
        if (connectedUsers.get(socket.userId)!.size === 0) {
          connectedUsers.delete(socket.userId);
        }
      }
    });

    // Send connection acknowledgment
    socket.emit('connected', {
      message: 'Connected to notification server',
      userId: socket.userId,
      username: socket.username,
      role: socket.role,
    });
  });

  logger.info('WebSocket server initialized');
  return io;
};

// Explicit set of known role names so ObjectIds / usernames are never mis-routed
const ROLE_NAMES = new Set([
  'super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'boss',
  'clerk', 'fuel_order_maker', 'driver', 'officer', 'accountant',
  'dar_yard', 'msa_yard', 'tanga_yard',
]);

/**
 * Emit notification to specific users or roles.
 * Recipients are either a known role name OR a userId / username (→ user room).
 * MongoDB ObjectIds (24-char hex) and usernames always go to user rooms.
 */
export const emitNotification = (
  recipients: string[],
  notificationData: any
): void => {
  if (!io) {
    logger.error('WebSocket server not initialized');
    return;
  }

  try {
    recipients.forEach((recipient) => {
      if (ROLE_NAMES.has(recipient)) {
        io!.to(`role:${recipient}`).emit('notification', notificationData);
        logger.debug(`Notification emitted to role: ${recipient}`);
      } else {
        // userId (MongoDB ObjectId) or username → user room
        io!.to(`user:${recipient}`).emit('notification', notificationData);
        logger.debug(`Notification emitted to user: ${recipient}`);
      }
    });
  } catch (error) {
    logger.error('Error emitting notification:', error);
  }
};

/**
 * Emit notification to all connected clients
 */
export const emitToAll = (event: string, data: any): void => {
  if (!io) {
    logger.error('WebSocket server not initialized');
    return;
  }

  io.emit(event, data);
  logger.debug(`Event '${event}' emitted to all clients`);
};

/**
 * Get connected users count
 */
export const getConnectedUsersCount = (): number => {
  return connectedUsers.size;
};

/**
 * Check if user is connected
 */
export const isUserConnected = (userId: string): boolean => {
  return connectedUsers.has(userId) && connectedUsers.get(userId)!.size > 0;
};

/**
 * Emit a targeted event directly to a specific user by username.
 * Used for session management events (force logout, deactivation, bans, etc.)
 */
export const emitToUser = (username: string, event: string, data: any): void => {
  if (!io) {
    logger.warn(`WebSocket server not initialized – cannot emit '${event}' to user: ${username}`);
    return;
  }
  io.to(`user:${username}`).emit(event, data);
  // Do not rely on the client to hang up when its session has ended.
  if (event === 'session_event' && data?.type !== 'account_updated') {
    io.in(`user:${username}`).disconnectSockets(true);
  }
  logger.debug(`Event '${event}' emitted to user: ${username}`);
};

/** Tell specific device sessions that they have ended, and drop their connections. */
export const emitSessionsEnded = (sids: string[], message: string): void => {
  if (!io || sids.length === 0) return;
  const rooms = sids.map((sid) => `session:${sid}`);
  io.to(rooms).emit('session_event', { type: 'force_logout', message });
  io.in(rooms).disconnectSockets(true);
};

/**
 * Broadcast a maintenance mode change to all connected clients.
 * The frontend uses 'enabled' and the client's own role to decide
 * whether to show a full blocking maintenance page or just an info banner.
 */
export const emitMaintenanceEvent = (
  enabled: boolean,
  message: string,
  allowedRoles: string[] = ['super_admin']
): void => {
  if (!io) {
    logger.warn('WebSocket server not initialized – cannot emit maintenance event');
    return;
  }
  io.emit('maintenance_event', { enabled, message, allowedRoles });
  logger.info(`Maintenance event broadcasted: ${enabled ? 'ENABLED' : 'DISABLED'}`);
};

/**
 * Broadcast a general settings change to all connected clients so every open
 * tab (across all users and roles) picks up the new system name, timezone, and
 * date format immediately without needing a page refresh.
 */
export const emitGeneralSettingsEvent = (settings: {
  systemName: string;
  timezone: string;
  dateFormat: string;
  language: string;
}): void => {
  if (!io) {
    logger.warn('WebSocket server not initialized – cannot emit settings event');
    return;
  }
  io.emit('settings_event', settings);
  logger.info(`General settings event broadcasted: systemName=${settings.systemName}, timezone=${settings.timezone}`);
};

/**
 * Broadcast security & session settings changes to all super_admin sockets.
 * Only super_admins have access to these settings, so we emit to their role room
 * rather than to every connected client.
 */
export const emitSecuritySettingsEvent = (settings: {
  session?: {
    sessionTimeout: number;
    jwtExpiry: number;
    refreshTokenExpiry: number;
    maxLoginAttempts: number;
    lockoutDuration: number;
    allowMultipleSessions: boolean;
  };
  password?: {
    minLength: number;
    requireUppercase: boolean;
    requireLowercase: boolean;
    requireNumbers: boolean;
    requireSpecialChars: boolean;
    historyCount: number;
  };
  mfa?: {
    globalEnabled: boolean;
    requiredRoles: string[];
  };
}): void => {
  if (!io) {
    logger.warn('WebSocket server not initialized – cannot emit security settings event');
    return;
  }
  io.to('role:super_admin').emit('security_event', settings);
  logger.info('Security settings event broadcasted to super_admin role');
};

/**
 * Broadcast a data change event to all connected clients.
 * Used for real-time cache invalidation — when any user creates/updates/deletes
 * data, all other connected clients viewing that collection will silently re-fetch.
 */
/**
 * Compact scope descriptor for a *bulk* create (bulk DO create / Excel import).
 * Lets connected clients decide whether any of the newly-created rows would land
 * in their current filtered + paginated view — so they can show a precise
 * "N new records — click to load" affordance instead of silently refetching.
 */
export interface BulkChangeMeta {
  bulk: true;
  count: number;
  dateMin?: string;              // ISO date of earliest created row
  dateMax?: string;              // ISO date of latest created row
  importOrExport?: string[];     // distinct IMPORT/EXPORT values present
  doType?: string[];             // distinct DO/SDO values present (delivery orders)
}

/** Who triggered the change — clients use this to skip the "click to load" pill for their own creates. */
export type DataChangeActor =
  | string
  | { id?: string | null; username?: string | null }
  | null
  | undefined;

function resolveActor(actor?: DataChangeActor): { actorId: string | null; actorUsername: string | null } {
  if (!actor) return { actorId: null, actorUsername: null };
  if (typeof actor === 'string') return { actorId: actor, actorUsername: null };
  return {
    actorId: actor.id != null && actor.id !== '' ? String(actor.id) : null,
    actorUsername: actor.username ?? null,
  };
}

/** Collapse controller + change-stream double emits for the same document. */
const RECENT_EMIT_DEDUPE_MS = 2500;
const recentEmits = new Map<string, number>();

function shouldSkipDuplicateEmit(
  collection: string,
  action: string,
  changedDocument?: Record<string, any>,
): boolean {
  const rawId = changedDocument?._id ?? changedDocument?.id;
  if (rawId == null || rawId === '') return false;
  const key = `${collection}:${action}:${String(rawId)}`;
  const now = Date.now();
  const prev = recentEmits.get(key);
  if (prev != null && now - prev < RECENT_EMIT_DEDUPE_MS) {
    return true;
  }
  recentEmits.set(key, now);
  // Opportunistic cleanup so the map doesn't grow forever
  if (recentEmits.size > 500) {
    for (const [k, at] of recentEmits) {
      if (now - at > RECENT_EMIT_DEDUPE_MS) recentEmits.delete(k);
    }
  }
  return false;
}

export const emitDataChange = (
  collection: string,
  action: 'create' | 'update' | 'delete' = 'update',
  changedDocument?: Record<string, any>,
  station?: string,
  meta?: BulkChangeMeta,
  actor?: DataChangeActor
): void => {
  if (!io) return;
  if (shouldSkipDuplicateEmit(collection, action, changedDocument)) return;
  const { actorId, actorUsername } = resolveActor(actor);
  io.emit('data_changed', {
    collection,
    action,
    timestamp: Date.now(),
    record: changedDocument ?? null,
    meta: meta ?? null,
    actorId,
    actorUsername,
    station: station ?? changedDocument?.station ?? null,
    isCustomStation:
      changedDocument?.isCustomStation === true ||
      (Array.isArray(changedDocument?.entries) &&
        changedDocument.entries.some((e: any) => e?.isCustomStation === true)) ||
      null,
    customCountry:
      changedDocument?.customCountry ||
      (Array.isArray(changedDocument?.entries)
        ? changedDocument.entries.find((e: any) => e?.customCountry)?.customCountry
        : undefined) ||
      null,
  });
};

/**
 * Broadcast an edit-lock change to all connected clients.
 *
 * This is intentionally separate from `data_changed`: acquiring/releasing a lock
 * is NOT a domain-data change, so it must not cause lists/workbooks to refetch
 * (that was the cause of the "click edit → reload → edit lost" bug). Clients use
 * this only to update the lightweight "Editing: <name>" badge in place.
 *
 * @param lock  The current lock holder info, or null when the lock was released.
 */
export const emitLockChange = (
  collection: string,
  documentId: string,
  lock: { lockedBy: string; lockedByName?: string; lockedUntil: Date } | null
): void => {
  if (!io) return;
  io.emit('lock_changed', { collection, documentId, lock, timestamp: Date.now() });
};

/**
 * Broadcast a system announcement event to all connected clients.
 * Used when a super_admin creates, updates, or deletes an announcement so every
 * open browser tab immediately refreshes its banners without a reload.
 */
export const emitAnnouncementEvent = (
  action: 'created' | 'updated' | 'deleted',
  announcement: any
): void => {
  if (!io) {
    logger.warn('WebSocket server not initialized – cannot emit announcement event');
    return;
  }
  io.emit('announcement_event', { action, announcement, timestamp: Date.now() });
  logger.info(`Announcement event broadcasted: ${action} — "${announcement.title || announcement._id}"`);
};

export default {
  initializeWebSocket,
  emitNotification,
  emitToAll,
  emitDataChange,
  getConnectedUsersCount,
  isUserConnected,
  emitToUser,
  emitMaintenanceEvent,
  emitGeneralSettingsEvent,
  emitSecuritySettingsEvent,
  emitAnnouncementEvent,
  emitLockChange,
};
