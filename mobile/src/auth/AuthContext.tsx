import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { AuthUser } from '../types';
import * as authApi from '../api/auth';
import { AppState } from 'react-native';
import { setAuthFailureHandler } from '../api/client';
import { forgetPushRegistration, registerForPush, unregisterPush } from '../push/registerPush';
import {
  clearCachedUser,
  clearTokens,
  getAccessToken,
  getCachedUser,
  saveCachedUser,
  saveTokens,
} from './secureStore';

interface AuthState {
  user: AuthUser | null;
  /** True until we've finished checking SecureStore on app start. */
  initializing: boolean;
  signIn: (username: string, password: string) => Promise<authApi.LoginResult>;
  signOut: () => Promise<void>;
  /** Update the in-memory user and cached profile after a first-login password change. */
  updateUser: (user: AuthUser) => Promise<void>;
  /** Reload the profile after an admin changes this account's role or station. */
  reloadUser: () => Promise<void>;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [initializing, setInitializing] = useState(true);

  const signOut = useCallback(async () => {
    await unregisterPush(); // remove device token while we still have a valid session
    await authApi.logout();
    await clearTokens();
    await clearCachedUser();
    setUser(null);
  }, []);

  const reloadUser = useCallback(async () => {
    const me = await authApi.getMe();
    setUser(me);
    await saveCachedUser(me);
  }, []);

  // Push registration needs the network; try again each time the app is opened.
  const userId = user && !user.mustChangePassword ? user._id : null;
  useEffect(() => {
    if (!userId) return;
    registerForPush();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') registerForPush();
    });
    return () => sub.remove();
  }, [userId]);

  // When a token refresh definitively fails mid-session, drop back to login.
  useEffect(() => {
    setAuthFailureHandler(() => {
      clearCachedUser();
      forgetPushRegistration();
      setUser(null);
    });
    return () => setAuthFailureHandler(null);
  }, []);

  // On app start: restore the session and keep it until the user logs out.
  // 1) If we have a cached profile + token, log in instantly (works offline).
  // 2) Reload the profile. If the server has ended the session, the API client
  //    signs out through setAuthFailureHandler; any other error keeps the user in.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [token, cached] = await Promise.all([getAccessToken(), getCachedUser<AuthUser>()]);
        if (!token) return; // never logged in (or logged out) → show login

        if (cached && !cancelled) setUser(cached); // instant restore

        try {
          const me = await authApi.getMe(); // auto-refreshes the access token if needed
          if (!cancelled) {
            setUser(me);
            await saveCachedUser(me);
          }
        } catch {
          // Offline or server trouble → stay logged in with the cached profile.
        }
      } finally {
        if (!cancelled) setInitializing(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const signIn = useCallback(
    async (username: string, password: string): Promise<authApi.LoginResult> => {
      const result = await authApi.login(username, password);
      if (
        (result.status === 'success' || result.status === 'password_change_required') &&
        result.accessToken
      ) {
        await saveTokens({
          accessToken: result.accessToken,
          refreshToken: result.refreshToken ?? null,
        });
        // Prefer the user from login; fall back to /auth/me if absent.
        const me = result.user ?? (await authApi.getMe());
        setUser(me);
        await saveCachedUser(me);
      }
      return result;
    },
    []
  );

  const updateUser = useCallback(async (updatedUser: AuthUser) => {
    setUser(updatedUser);
    await saveCachedUser(updatedUser);
  }, []);

  const value = useMemo<AuthState>(
    () => ({ user, initializing, signIn, signOut, updateUser, reloadUser }),
    [user, initializing, signIn, signOut, updateUser, reloadUser]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}
