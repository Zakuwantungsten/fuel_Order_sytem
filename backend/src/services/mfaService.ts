import speakeasy from 'speakeasy';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { MFA, IMFA } from '../models/MFA';
import UserMFA from '../models/UserMFA';
import Passkey from '../models/Passkey';
import { User } from '../models/User';
import { SystemConfig } from '../models/SystemConfig';
import PendingOTP from '../models/PendingOTP';
import emailService from '../services/emailService';
import { sendSMS } from '../services/smsService';

interface GenerateTOTPResult {
  secret: string;
  qrCodeUrl: string;
  manualEntryKey: string;
}

interface BackupCodesResult {
  codes: string[];
  hashedCodes: string[];
}

class MFAService {
  /**
   * Generate TOTP secret and QR code for authenticator app setup
   */
  async generateTOTPSecret(
    userId: string,
    username: string,
    email: string
  ): Promise<GenerateTOTPResult> {
    const appName = process.env.APP_NAME || 'Fuel Order System';
    
    // Generate secret
    const secret = speakeasy.generateSecret({
      name: `${appName} (${username})`,
      length: 32,
    });
    
    // Return the otpauth:// URI directly so the frontend can render it
    // as a QR code with react-qr-code (SVG). Google Authenticator needs
    // the otpauth:// URI, not a base64 data URL or raw secret.
    return {
      secret: secret.base32,
      qrCodeUrl: secret.otpauth_url || '',
      manualEntryKey: secret.base32,
    };
  }
  
  /**
   * Verify TOTP code
   */
  verifyTOTPCode(secret: string, token: string): boolean {
    return speakeasy.totp.verify({
      secret,
      encoding: 'base32',
      token,
      window: 2, // Allow 2 time steps before/after for clock drift
    });
  }
  
  /**
   * Generate backup codes
   */
  async generateBackupCodes(count: number = 10): Promise<BackupCodesResult> {
    const codes: string[] = [];
    const hashedCodes: string[] = [];
    
    for (let i = 0; i < count; i++) {
      // Generate 8-character alphanumeric code with dash for readability
      const code = crypto
        .randomBytes(4)
        .toString('hex')
        .toUpperCase()
        .match(/.{1,4}/g)
        ?.join('-') || '';
      
      codes.push(code);
      
      // Hash the NORMALIZED (no dashes) form so verification works whether
      // the user enters the code with or without dashes.
      const normalized = code.replace(/[-\s]/g, '');
      const hashedCode = await bcrypt.hash(normalized, 10);
      hashedCodes.push(hashedCode);
    }
    
    return { codes, hashedCodes };
  }
  
  /**
   * Verify backup code
   */
  async verifyBackupCode(
    hashedCodes: string[],
    code: string
  ): Promise<{ valid: boolean; codeIndex: number }> {
    const normalizedCode = code.replace(/[-\s]/g, '').toUpperCase();
    
    for (let i = 0; i < hashedCodes.length; i++) {
      // Try normalized (no dashes) first — matches newly generated hashes
      const isMatch = await bcrypt.compare(normalizedCode, hashedCodes[i]);
      if (isMatch) {
        return { valid: true, codeIndex: i };
      }
      // Backward compat: old hashes were created from codes WITH dashes.
      // If the user entered the code with dashes, normalizedCode already
      // stripped them, so also try the raw uppercased input.
      const rawCode = code.toUpperCase();
      if (rawCode !== normalizedCode) {
        const rawMatch = await bcrypt.compare(rawCode, hashedCodes[i]);
        if (rawMatch) {
          return { valid: true, codeIndex: i };
        }
      }
    }
    
    return { valid: false, codeIndex: -1 };
  }
  
  /**
   * Generate and send OTP via email
   */
  async sendEmailOTP(userId: string, email: string): Promise<void> {
    const otp = crypto.randomInt(100000, 999999).toString();
    const hashedOTP = await bcrypt.hash(otp, 10);

    // Upsert: replace any existing pending email OTP for this user
    await PendingOTP.findOneAndUpdate(
      { userId, type: 'email' },
      { hashedOTP, attempts: 0, expiresAt: new Date(Date.now() + 5 * 60 * 1000) },
      { upsert: true }
    );

    await emailService.sendNotification(
      email,
      'Your verification code',
      `<p style="font-size:24px;font-weight:bold;letter-spacing:6px;text-align:center;padding:16px 0">${otp}</p>
       <p style="text-align:center;color:#666">This code will expire in 5 minutes.<br/>If you did not request this, you can safely ignore this email.</p>`
    );
  }
  
  /**
   * Generate and send OTP via SMS
   */
  async sendSMSOTP(userId: string, phoneNumber: string): Promise<void> {
    const otp = crypto.randomInt(100000, 999999).toString();
    const hashedOTP = await bcrypt.hash(otp, 10);

    await PendingOTP.findOneAndUpdate(
      { userId, type: 'sms' },
      { hashedOTP, attempts: 0, expiresAt: new Date(Date.now() + 5 * 60 * 1000) },
      { upsert: true }
    );

    await sendSMS({
      to: phoneNumber,
      message: `Your verification code is: ${otp}. Valid for 5 minutes.`,
    });
  }
  
  /**
   * Verify a pending OTP (email or SMS) stored in MongoDB
   */
  async verifyPendingOTP(userId: string, type: 'email' | 'sms', code: string): Promise<boolean> {
    // Count the attempt before comparing, atomically: 5 guesses per code, then it is dead.
    const pending = await PendingOTP.findOneAndUpdate(
      { userId, type },
      { $inc: { attempts: 1 } },
      { new: true },
    );
    if (!pending || pending.expiresAt < new Date()) return false;
    if (pending.attempts > 5) {
      await PendingOTP.deleteOne({ _id: pending._id });
      return false;
    }

    const valid = await bcrypt.compare(code, pending.hashedOTP);
    if (valid) {
      await PendingOTP.deleteOne({ _id: pending._id });
    }
    return valid;
  }

  /**
   * Enable Email OTP for user
   */
  async enableEmailOTP(userId: string): Promise<void> {
    const mfa = await this.getMFASettings(userId);
    mfa.emailEnabled = true;
    mfa.emailVerified = true;
    if (!mfa.totpEnabled && !mfa.smsEnabled) {
      mfa.preferredMethod = 'email';
    }
    mfa.isEnabled = true;
    mfa.isExempt = false;  // Clear exempt flag on consolidated model

    if (mfa.backupCodes.length === 0) {
      const { hashedCodes } = await this.generateBackupCodes();
      mfa.backupCodes = hashedCodes;
    }
    await mfa.save();
    
    // Clear exempt flag on legacy UserMFA model too
    await UserMFA.findOneAndUpdate({ userId }, { $set: { isExempt: false } });
  }

  /**
   * Enable SMS OTP for user
   */
  async enableSMSOTP(userId: string, phoneNumber: string): Promise<void> {
    const mfa = await this.getMFASettings(userId);
    mfa.smsEnabled = true;
    mfa.phoneNumber = phoneNumber;
    mfa.phoneVerified = true;
    if (!mfa.totpEnabled) {
      mfa.preferredMethod = 'sms';
    }
    mfa.isEnabled = true;

    if (mfa.backupCodes.length === 0) {
      const { hashedCodes } = await this.generateBackupCodes();
      mfa.backupCodes = hashedCodes;
    }
    await mfa.save();
  }
  
  /**
   * Get or create MFA settings for user
   */
  async getMFASettings(userId: string): Promise<IMFA> {
    let mfa = await MFA.findOne({ userId }).select('+backupCodes');
    
    if (!mfa) {
      mfa = await MFA.create({ userId });
    }
    
    // Clean up expired trusted devices (with type assertion)
    if (typeof (mfa as any).cleanupExpiredDevices === 'function') {
      (mfa as any).cleanupExpiredDevices();
      await mfa.save();
    }
    
    return mfa;
  }
  
  /**
   * Enable TOTP for user
   */
  async enableTOTP(
    userId: string,
    secret: string,
    verificationCode: string
  ): Promise<{ success: boolean; backupCodes?: string[] }> {
    // Verify the code first
    const isValid = this.verifyTOTPCode(secret, verificationCode);
    if (!isValid) {
      return { success: false };
    }
    
    const mfa = await this.getMFASettings(userId);
    
    // Generate backup codes
    const { codes, hashedCodes } = await this.generateBackupCodes();
    
    // Update MFA settings
    mfa.totpEnabled = true;
    mfa.totpSecret = secret;
    mfa.totpVerified = true;
    mfa.isEnabled = true;
    mfa.preferredMethod = 'totp';
    mfa.backupCodes = hashedCodes;
    mfa.backupCodesUsed = 0;
    mfa.isExempt = false;  // Clear exempt flag on consolidated model
    
    await mfa.save();
    
    // Clear exempt flag on legacy UserMFA model too
    await UserMFA.findOneAndUpdate({ userId }, { $set: { isExempt: false } });
    
    return { success: true, backupCodes: codes };
  }
  
  /**
   * Disable MFA for user
   */
  async disableMFA(userId: string): Promise<void> {
    const mfa = await this.getMFASettings(userId);
    
    mfa.isEnabled = false;
    mfa.totpEnabled = false;
    mfa.totpVerified = false;
    mfa.smsEnabled = false;
    mfa.emailEnabled = false;
    mfa.backupCodes = [];
    mfa.backupCodesUsed = 0;
    // Note: totpSecret is preserved so re-enabling doesn't force QR code re-scan
    
    await mfa.save();
  }

  /**
   * Check if user has an existing TOTP secret (for re-enable without QR scan)
   */
  async hasExistingTOTPSecret(userId: string): Promise<boolean> {
    const mfa = await MFA.findOne({ userId });
    return !!(mfa?.totpSecret);
  }
  
  /**
   * Verify MFA code (any method)
   */
  async verifyMFACode(
    userId: string,
    code: string,
    method?: 'totp' | 'backup' | 'sms' | 'email'
  ): Promise<{ success: boolean; methodUsed?: string }> {
    const mfa = await MFA.findOne({ userId }).select('+backupCodes');
    
    if (!mfa || !mfa.isEnabled) {
      return { success: false };
    }
    
    // Check if account is locked
    if (mfa.lockedUntil && mfa.lockedUntil > new Date()) {
      throw new Error('MFA verification temporarily locked due to too many failed attempts');
    }
    
    let verified = false;
    let methodUsed = '';
    
    // Try TOTP if enabled and no specific method requested
    if (
      (!method || method === 'totp') &&
      mfa.totpEnabled &&
      mfa.totpVerified
    ) {
      verified = this.verifyTOTPCode(mfa.totpSecret, code);
      if (verified) methodUsed = 'totp';
    }
    
    // Try email OTP (always available as fallback for any MFA-enabled user)
    if (!verified && (!method || method === 'email')) {
      const emailValid = await this.verifyPendingOTP(userId, 'email', code);
      if (emailValid) {
        verified = true;
        methodUsed = 'email';
      }
    }

    // Try SMS OTP
    if (!verified && (!method || method === 'sms') && mfa.smsEnabled) {
      const smsValid = await this.verifyPendingOTP(userId, 'sms', code);
      if (smsValid) {
        verified = true;
        methodUsed = 'sms';
      }
    }

    // Try backup codes if TOTP failed or backup method specified
    if (!verified && (!method || method === 'backup')) {
      const backupResult = await this.verifyBackupCode(mfa.backupCodes, code);
      if (backupResult.valid) {
        verified = true;
        methodUsed = 'backup';
        
        // Mark backup code as used by removing it
        mfa.backupCodes.splice(backupResult.codeIndex, 1);
        mfa.backupCodesUsed += 1;
      }
    }
    
    if (verified) {
      // Reset failed attempts
      mfa.failedAttempts = 0;
      mfa.lockedUntil = undefined;
      mfa.lastVerifiedAt = new Date();
      await mfa.save();
      
      return { success: true, methodUsed };
    } else {
      // Increment failed attempts
      mfa.failedAttempts += 1;
      
      // Lock after 5 failed attempts for 15 minutes
      if (mfa.failedAttempts >= 5) {
        const lockDuration = 15 * 60 * 1000; // 15 minutes
        mfa.lockedUntil = new Date(Date.now() + lockDuration);
      }
      
      await mfa.save();
      return { success: false };
    }
  }
  
  /**
   * Check if user has MFA enabled (raw DB state — has the user configured MFA?).
   * NOTE: This does NOT apply the global kill-switch (globalEnabled). Callers that
   * are used in authentication flows (e.g. authController login) must guard this with
   * the global kill-switch themselves so that disabling enforcement takes immediate effect.
   */
  async isMFAEnabled(userId: string): Promise<boolean> {
    const mfa = await MFA.findOne({ userId });
    return mfa?.isEnabled || false;
  }
  
  /**
   * Check if user is required to use MFA based on system settings or per-user mandatory flag.
   *
   * Priority order (highest → lowest):
   *  1. Global MFA kill-switch: if globalEnabled is false, NO user is required (even isMandatory
   *     per-user flags are suppressed). This lets the super-admin globally disable MFA without
   *     needing to clear every user's individual record.
   *  2. Per-user exempt flag: explicitly opt this user out of role-based policy.
   *  3. Per-user mandatory flag: force-require MFA regardless of role list.
   *  4. Role-based required-roles list from global policy.
   */
  async isMFARequired(userId: string): Promise<boolean> {
    const user = await User.findById(userId);
    if (!user) return false;

    // Read MFA enforcement config from SystemConfig (Security Tab global settings) FIRST.
    // Global disable overrides everything including per-user isMandatory.
    const config = await SystemConfig.findOne({ configType: 'system_settings', isDeleted: false });
    const mfaSettings = config?.securitySettings?.mfa;

    // If MFA is globally disabled or not configured, nobody is required — full stop.
    if (!mfaSettings?.globalEnabled) return false;

    // "Passkey counts as MFA" (policy — see PASSKEY_IMPLEMENTATION.md §9): a user with
    // at least one registered passkey already holds a phishing-resistant second factor,
    // so they are not additionally required to set up TOTP/email MFA. This overrides
    // both role-based and per-user mandatory requirements (but not the global kill-switch
    // above). Passkey login itself is a separate, phishing-resistant path.
    const passkeyCount = await Passkey.countDocuments({ userId: user._id });
    if (passkeyCount > 0) return false;

    // Check consolidated MFA model first, then fall back to UserMFA for backward compat
    const mfa = await MFA.findOne({ userId });
    const userMfa = await UserMFA.findOne({ userId });

    // If admin explicitly exempted this user, skip role-based check
    if (mfa?.isExempt || userMfa?.isExempt) return false;

    // Per-user mandatory flag (either model — MFA model takes precedence)
    if (mfa?.isMandatory || userMfa?.isMandatory) return true;

    // Check if user's role is in the required roles list
    return mfaSettings.requiredRoles.includes(user.role);
  }
  
  /**
   * Regenerate backup codes
   */
  async regenerateBackupCodes(userId: string): Promise<string[]> {
    const mfa = await this.getMFASettings(userId);
    
    if (!mfa.isEnabled) {
      throw new Error('MFA is not enabled');
    }
    
    const { codes, hashedCodes } = await this.generateBackupCodes();
    
    mfa.backupCodes = hashedCodes;
    mfa.backupCodesUsed = 0;
    await mfa.save();
    
    return codes;
  }
}

export default new MFAService();
