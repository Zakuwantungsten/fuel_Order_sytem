import * as crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { Request } from 'express';
import { RefreshSession } from '../models/RefreshSession';
import { PushSubscription } from '../models/PushSubscription';
import { User } from '../models/User';
import { JWTPayload } from '../types';
import { generateTokens } from '../utils/jwt';
import { invalidateAuthUserCache } from '../middleware/auth';

/** Unused replacement tokens kept per device; only a run of lost replies adds more than one. */
const MAX_ISSUED = 10;

export const hashToken = (token: string): string =>
  crypto.createHash('sha256').update(token).digest('hex');

const expiryOf = (token: string): Date =>
  new Date(((jwt.decode(token) as { exp: number }).exp) * 1000);

const MOBILE_AGENT = 'FuelOrderMobile';

export const isMobileClient = (req: Request): boolean =>
  (req.get('user-agent') || '').includes(MOBILE_AGENT);

/** Mobile stays signed in until logout; web uses the admin-configured lifetime. */
export const refreshLifetime = (req: Request, configuredDays?: number): string | undefined =>
  isMobileClient(req) ? '365d' : configuredDays ? `${configuredDays}d` : undefined;

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  sid: string;
}

/** Start a session for one device. */
export async function openSession(
  req: Request,
  payload: JWTPayload,
  accessExpiry?: string,
  refreshExpiry?: string,
  legacyHash?: string
): Promise<SessionTokens> {
  const sid = new mongoose.Types.ObjectId().toString();
  const tokens = generateTokens({ ...payload, sid }, accessExpiry, refreshExpiry);
  const hash = hashToken(tokens.refreshToken);
  await RefreshSession.create({
    _id: sid,
    ownerId: payload.userId,
    confirmedHash: legacyHash ?? hash,
    issuedHashes: legacyHash ? [hash] : [],
    userAgent: (req.get('user-agent') || '').slice(0, 300),
    expiresAt: expiryOf(tokens.refreshToken),
  });
  return { ...tokens, sid };
}

/**
 * Exchange a refresh token for a new pair. Returns null when the token does not
 * belong to a live session. A superseded token ends its own session only.
 */
export async function rotateSession(
  presented: { token: string; sid?: string },
  payload: JWTPayload,
  accessExpiry?: string,
  refreshExpiry?: string
): Promise<SessionTokens | null> {
  const hash = hashToken(presented.token);
  const ownerId = payload.userId;

  // Tokens from before per-device sessions carry no sid; find the session they became.
  const session = presented.sid
    ? await RefreshSession.findOne({ _id: presented.sid, ownerId })
    : await RefreshSession.findOne({ ownerId, $or: [{ confirmedHash: hash }, { issuedHashes: hash }] });
  if (!session) return null;

  const sid = String(session._id);
  const tokens = generateTokens({ ...payload, sid }, accessExpiry, refreshExpiry);
  const newHash = hashToken(tokens.refreshToken);
  const touched = { lastUsedAt: new Date(), expiresAt: expiryOf(tokens.refreshToken) };

  // Repeat of a token already in use: its reply was lost, or two requests raced.
  const repeat = () =>
    RefreshSession.updateOne(
      { _id: sid, confirmedHash: hash },
      { $set: touched, $push: { issuedHashes: { $each: [newHash], $slice: -MAX_ISSUED } } }
    );
  // First use of an issued token: it becomes the confirmed one.
  const confirm = () =>
    RefreshSession.updateOne(
      { _id: sid, issuedHashes: hash },
      { $set: { ...touched, confirmedHash: hash, issuedHashes: [newHash] } }
    );

  // `repeat` runs again last in case a parallel request confirmed this token first.
  for (const attempt of [repeat, confirm, repeat]) {
    if ((await attempt()).matchedCount) return { ...tokens, sid };
  }

  await RefreshSession.deleteOne({ _id: sid });
  return null;
}

export async function endSession(ownerId: string, sid: string): Promise<void> {
  await RefreshSession.deleteOne({ _id: sid, ownerId });
}

export async function endOtherSessions(ownerId: string, keepSid?: string): Promise<number> {
  const res = await RefreshSession.deleteMany({ ownerId, ...(keepSid ? { _id: { $ne: keepSid } } : {}) });
  return res.deletedCount;
}

/** End an account's website sessions, leaving its phones signed in. Returns the ended session ids. */
export async function endWebSessions(ownerId: string): Promise<string[]> {
  const sessions = await RefreshSession.find({ ownerId, userAgent: { $not: new RegExp(MOBILE_AGENT) } }).select('_id').lean();
  const sids = sessions.map((s) => String(s._id));
  await RefreshSession.deleteMany({ _id: { $in: sids } });
  return sids;
}

/**
 * Sign an account out everywhere: refresh tokens stop working, access tokens
 * already issued are rejected, and its phones stop receiving notifications.
 */
export async function revokeAllSessions(ownerId: string): Promise<void> {
  // Whole seconds minus one: `iat` has second precision and the caller may sign a
  // replacement token immediately (see User.passwordChangedAt).
  const revokedAt = new Date((Math.floor(Date.now() / 1000) - 1) * 1000);
  await Promise.all([
    RefreshSession.deleteMany({ ownerId }),
    PushSubscription.deleteMany({ userId: ownerId, platform: 'expo' }),
    mongoose.isValidObjectId(ownerId)
      ? User.updateOne({ _id: ownerId }, { $set: { sessionsRevokedAt: revokedAt }, $unset: { refreshToken: 1 } })
      : null,
  ]);
  invalidateAuthUserCache(ownerId);
}
