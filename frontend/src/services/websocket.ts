import { io, Socket } from 'socket.io-client';
import { performTokenRefresh } from './api';

/** Edit-lock change broadcast — drives the "Editing: <name>" badge in place. */
export interface LockChangeEvent {
  collection: string;
  documentId: string;
  lock: { lockedBy: string; lockedByName?: string; lockedUntil: string } | null;
  timestamp: number;
}

let socket: Socket | null = null;
let reconnectAttempts = 0;
/** One token refresh per failed connection streak — prevents a refresh/reject loop. */
let authRefreshAttempted = false;
/** Keep trying forever — recovery after a long outage should not require a refresh. */
const MAX_RECONNECT_ATTEMPTS = Infinity;

// ----- Stable module-level callbacks -----
// These are set by subscribe* functions and read by listeners registered
// once inside initializeWebSocket. This means react re-renders, effect
// cleanups, and react strict-mode double-invocations can never accidentally
// remove the underlying socket.on listener.
//
// _notificationCallbacks is a Map so multiple components (e.g. NotificationBell
// AND ManagerView) can each hold their own subscription without overwriting each
// other. subscribeToNotifications(cb, id) / unsubscribeFromNotifications(id).
const _notificationCallbacks = new Map<string, (notification: any) => void>();
let _sessionEventCallback: ((event: any) => void) | null = null;
let _maintenanceEventCallback: ((event: any) => void) | null = null;
let _settingsEventCallback: ((event: any) => void) | null = null;
let _securityEventCallback: ((event: any) => void) | null = null;
const _dataChangedCallbacks = new Map<string, (event: {
  collection: string;
  action: string;
  timestamp: number;
  record?: any;
  meta?: any;
  actorId?: string | null;
  actorUsername?: string | null;
}) => void>();
const _lockChangedCallbacks = new Map<string, (event: LockChangeEvent) => void>();
let _announcementEventCallback: ((event: { action: string; announcement: any; timestamp: number }) => void) | null = null;
// Fired whenever the socket successfully reconnects so subscribers can reload stale data
const _reconnectCallbacks = new Map<string, () => void>();

/**
 * Initialize WebSocket connection
 */
export const initializeWebSocket = (token: string): Socket => {
  // Resolve the WebSocket origin:
  //   1. VITE_WS_URL — explicit override. In production this points at the apex
  //      (https://tahfuelorder.dev) because the SPA is on Vercel and Vercel
  //      rewrites cannot proxy WebSocket upgrades, so the socket must connect
  //      to the backend origin directly even though HTTP API calls are
  //      same-origin (/api/v1).
  //   2. Absolute VITE_API_BASE_URL — strip the /api path to get the origin.
  //   3. Dev: the Vite dev server only proxies /api (not /socket.io), so
  //      connect straight to the local backend.
  //   4. Fallback: same origin as the page.
  const wsOverride = import.meta.env.VITE_WS_URL as string | undefined;
  const apiBase = import.meta.env.VITE_API_BASE_URL as string | undefined;
  const WS_URL =
    wsOverride && wsOverride.trim()
      ? wsOverride.trim()
      : apiBase && !apiBase.startsWith('/')
        ? apiBase.replace(/\/api(?:\/v1)?\/?$/, '')
        : import.meta.env.DEV
          ? 'http://localhost:5000'
          : window.location.origin;

  // Guard against creating multiple socket instances.
  // Check for ANY existing socket (connected OR still connecting) so that
  // concurrent calls from App, NotificationBell, and ManagerView never
  // create more than one socket — which would cause duplicate notifications.
  if (socket) {
    // Multiple components may call init — this is expected; silently return existing socket
    return socket;
  }

  console.log('[WebSocket] Initializing connection to:', WS_URL);

  socket = io(WS_URL, {
    // Read on every (re)connect — the access token rotates after page load, and a
    // stale one is rejected by the server middleware.
    auth: (cb) => cb({ token: sessionStorage.getItem('fuel_order_token') || token }),
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    reconnectionAttempts: MAX_RECONNECT_ATTEMPTS,
  });

  // Register stable application-event listeners once per socket instance.
  // Routing through module-level callbacks means the subscriber (React component)
  // can be swapped without ever touching socket.on / socket.off again.
  socket.on('notification', (notification) => {
    console.log('[WebSocket] Received notification:', notification);
    _notificationCallbacks.forEach((cb) => cb(notification));
  });
  socket.on('session_event', (event) => {
    console.log('[WebSocket] Received session event:', event);
    if (_sessionEventCallback) _sessionEventCallback(event);
  });
  socket.on('maintenance_event', (event) => {
    console.log('[WebSocket] Received maintenance event:', event);
    if (_maintenanceEventCallback) _maintenanceEventCallback(event);
  });
  socket.on('settings_event', (event) => {
    console.log('[WebSocket] Received settings event:', event);
    if (_settingsEventCallback) _settingsEventCallback(event);
  });
  socket.on('security_event', (event) => {
    console.log('[WebSocket] Received security event:', event);
    if (_securityEventCallback) _securityEventCallback(event);
  });
  socket.on('data_changed', (event) => {
    _dataChangedCallbacks.forEach((cb) => cb(event));
  });
  socket.on('lock_changed', (event) => {
    _lockChangedCallbacks.forEach((cb) => cb(event));
  });
  socket.on('announcement_event', (event) => {
    if (_announcementEventCallback) _announcementEventCallback(event);
  });

  let hasConnectedBefore = false;
  socket.on('connect', () => {
    console.log('[WebSocket] Connected - Socket ID:', socket?.id);
    reconnectAttempts = 0;
    authRefreshAttempted = false;
    // Covers manager auto-reconnects and manual connect() after a token refresh,
    // so subscribers reload anything missed while the socket was down.
    if (hasConnectedBefore) _reconnectCallbacks.forEach((cb) => cb());
    hasConnectedBefore = true;
  });

  socket.on('connected', (data) => {
    console.log('[WebSocket] Server acknowledgment:', data);
  });

  socket.on('disconnect', (reason) => {
    console.log('[WebSocket] Disconnected:', reason);
  });

  socket.on('connect_error', (error) => {
    console.error('[WebSocket] Connection error:', error.message);
    reconnectAttempts++;
    // A middleware rejection (expired/invalid token) stops auto-reconnect
    // (socket.active === false). Refresh the token once and retry.
    if (socket && !socket.active && !authRefreshAttempted) {
      authRefreshAttempted = true;
      performTokenRefresh()
        .then((newToken) => {
          if (newToken && socket && !socket.connected) socket.connect();
        })
        .catch((err) => console.error('[WebSocket] Token refresh failed:', err));
    }
  });

  // Reconnection lifecycle events are emitted by the Manager, not the Socket (socket.io-client v4).
  socket.io.on('reconnect', (attemptNumber) => {
    console.log('[WebSocket] Reconnected after', attemptNumber, 'attempts');
  });

  socket.io.on('reconnect_attempt', (attemptNumber) => {
    console.log('[WebSocket] Reconnection attempt:', attemptNumber);
  });

  socket.io.on('reconnect_failed', () => {
    console.error('[WebSocket] Reconnection failed');
  });

  return socket;
};

/**
 * Subscribe to notification events.
 * Pass a unique `id` (e.g. 'bell', 'manager') so multiple components can
 * hold independent subscriptions without overwriting each other.
 * The listener on the socket is registered once in initializeWebSocket and
 * fans out to every registered callback.
 */
export const subscribeToNotifications = (callback: (notification: any) => void, id: string = 'default'): void => {
  _notificationCallbacks.set(id, callback);
};

/**
 * Unsubscribe a specific notification subscriber by id.
 * If no id is given, 'default' is used (backwards-compatible).
 */
export const unsubscribeFromNotifications = (id: string = 'default'): void => {
  _notificationCallbacks.delete(id);
};

/**
 * Subscribe to session management events (force logout, deactivation, ban, etc.)
 * Sets the module-level callback — the socket listener is already registered in
 * initializeWebSocket and will call this callback whenever an event arrives.
 */
export const subscribeToSessionEvents = (callback: (event: any) => void): void => {
  _sessionEventCallback = callback;
};

/**
 * Unsubscribe from session management events
 */
export const unsubscribeFromSessionEvents = (): void => {
  _sessionEventCallback = null;
};

/**
 * Subscribe to system-wide maintenance mode events.
 * Emitted by the server whenever an admin enables or disables maintenance mode.
 * The callback receives { enabled, message, allowedRoles }.
 */
export const subscribeToMaintenanceEvents = (callback: (event: any) => void): void => {
  _maintenanceEventCallback = callback;
};

/**
 * Unsubscribe from maintenance mode events
 */
export const unsubscribeFromMaintenanceEvents = (): void => {
  _maintenanceEventCallback = null;
};

/**
 * Subscribe to general settings change events.
 * Emitted whenever a super_admin saves General Settings (system name, timezone,
 * date format, language). The callback receives { systemName, timezone, dateFormat, language }.
 * All open tabs across all users apply the changes immediately without a refresh.
 */
export const subscribeToSettingsEvents = (callback: (event: any) => void): void => {
  _settingsEventCallback = callback;
};

/**
 * Unsubscribe from general settings events
 */
export const unsubscribeFromSettingsEvents = (): void => {
  _settingsEventCallback = null;
};

/**
 * Subscribe to security & session settings change events.
 * Emitted to the super_admin role room whenever session or password policy is saved.
 * The callback receives { session?, password? }.
 */
export const subscribeToSecurityEvents = (callback: (event: any) => void): void => {
  _securityEventCallback = callback;
};

/**
 * Unsubscribe from security settings events
 */
export const unsubscribeFromSecurityEvents = (): void => {
  _securityEventCallback = null;
};

/**
 * Subscribe to system announcement events.
 * Fired whenever a super_admin creates, updates, or deletes an announcement.
 * The callback receives { action: 'created'|'updated'|'deleted', announcement, timestamp }.
 */
export const subscribeToAnnouncementEvents = (
  callback: (event: { action: string; announcement: any; timestamp: number }) => void
): void => {
  _announcementEventCallback = callback;
};

export const unsubscribeFromAnnouncementEvents = (): void => {
  _announcementEventCallback = null;
};

export const subscribeToDataChanges = (callback: (event: { collection: string; action: string; timestamp: number; record?: any }) => void, id: string): void => {
  _dataChangedCallbacks.set(id, callback);
};

export const unsubscribeFromDataChanges = (id: string): void => {
  _dataChangedCallbacks.delete(id);
};

/**
 * Subscribe to edit-lock change events (the "Editing: <name>" badge).
 * Kept separate from data-change events so lock activity never triggers a list
 * refetch — it only patches the badge in place.
 */
export const subscribeToLockChanges = (callback: (event: LockChangeEvent) => void, id: string): void => {
  _lockChangedCallbacks.set(id, callback);
};

export const unsubscribeFromLockChanges = (id: string): void => {
  _lockChangedCallbacks.delete(id);
};

/**
 * Subscribe to socket reconnect events.
 * Called every time the socket re-establishes a connection after a drop.
 * Use this to reload any data that may have arrived while the socket was down.
 */
export const subscribeToReconnect = (callback: () => void, id: string): void => {
  _reconnectCallbacks.set(id, callback);
};

export const unsubscribeFromReconnect = (id: string): void => {
  _reconnectCallbacks.delete(id);
};

/**
 * Disconnect WebSocket
 */
export const disconnectWebSocket = (): void => {
  if (socket) {
    console.log('[WebSocket] Disconnecting...');
    socket.disconnect();
    socket = null;
  }
};

/**
 * Re-open the socket after an outage if it exists but is disconnected.
 * Safe to call repeatedly — no-ops when already connected or never initialized.
 */
export const ensureWebSocketConnected = (): void => {
  if (!socket) return;
  if (socket.connected) return;
  console.log('[WebSocket] Ensuring connection after recovery...');
  reconnectAttempts = 0;
  socket.connect();
};

/**
 * Check if WebSocket is connected
 */
export const isConnected = (): boolean => {
  return socket?.connected || false;
};

/**
 * Get current socket instance
 */
export const getSocket = (): Socket | null => {
  return socket;
};

export default {
  initializeWebSocket,
  subscribeToNotifications,
  unsubscribeFromNotifications,
  subscribeToSessionEvents,
  unsubscribeFromSessionEvents,
  subscribeToMaintenanceEvents,
  unsubscribeFromMaintenanceEvents,
  subscribeToSettingsEvents,
  unsubscribeFromSettingsEvents,
  subscribeToSecurityEvents,
  unsubscribeFromSecurityEvents,
  subscribeToDataChanges,
  unsubscribeFromDataChanges,
  subscribeToLockChanges,
  unsubscribeFromLockChanges,
  subscribeToReconnect,
  unsubscribeFromReconnect,
  disconnectWebSocket,
  ensureWebSocketConnected,
  isConnected,
  getSocket,
};
