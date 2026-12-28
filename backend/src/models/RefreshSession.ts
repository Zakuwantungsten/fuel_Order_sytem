import mongoose, { Schema, Document } from 'mongoose';

/**
 * One signed-in device. A user (or a login shared by several phones) has one of
 * these per device, so signing in or out on one never affects the others.
 *
 * `_id` is the `sid` claim carried by the device's tokens.
 */
export interface IRefreshSession extends Document {
  /** User ObjectId string, or `driver_<truck>` for truck/PIN logins. */
  ownerId: string;
  /** Hash of the last refresh token the device has proven it holds. */
  confirmedHash: string;
  /**
   * Hashes issued from `confirmedHash` but not used yet. The confirmed token stays
   * valid until one of these is used, so a reply lost on a weak signal does not
   * sign the device out.
   */
  issuedHashes: string[];
  userAgent?: string;
  lastUsedAt: Date;
  expiresAt: Date;
}

const refreshSessionSchema = new Schema<IRefreshSession>(
  {
    ownerId: { type: String, required: true, index: true },
    confirmedHash: { type: String, required: true },
    issuedHashes: { type: [String], default: [] },
    userAgent: { type: String },
    lastUsedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

refreshSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RefreshSession = mongoose.model<IRefreshSession>('RefreshSession', refreshSessionSchema);
