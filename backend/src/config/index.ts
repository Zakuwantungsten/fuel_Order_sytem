import dotenv from 'dotenv';

dotenv.config();

export const config = {
  // Server
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '5000', 10),

  // MongoDB
  mongodbUri: process.env.MONGODB_URI || '',

  // JWT – secrets have no fallback; validateEnv() ensures they are set at startup
  jwtSecret: process.env.JWT_SECRET as string,
  jwtRefreshSecret: process.env.JWT_REFRESH_SECRET as string,
  jwtExpire: process.env.JWT_EXPIRE || '15m',
  jwtRefreshExpire: process.env.JWT_REFRESH_EXPIRE || '7d',

  // Website address printed in LPO QR codes. Codes already printed keep the old address.
  lpoVerifyBaseUrl: process.env.LPO_VERIFY_BASE_URL || 'https://www.tahfuelorder.dev',

  // CORS
  corsOrigin: process.env.CORS_ORIGIN 
    ? process.env.CORS_ORIGIN.split(',').map(origin => origin.trim())
    : ['http://localhost:5173', 'http://localhost:3000'],

  // Rate Limiting
  rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000', 10),
  rateLimitMaxRequests: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '100', 10),

  // Logging
  logLevel: process.env.LOG_LEVEL || 'info',
  logFile: process.env.LOG_FILE || 'logs/app.log',

  // Cloudflare R2 (S3-compatible storage)
  r2Endpoint: process.env.R2_ENDPOINT || '',
  // Region for the primary destination. Cloudflare R2 uses 'auto'. Make it
  // configurable so the primary client can be repointed at another S3 provider
  // (e.g. Backblaze B2 'us-west-004') as a last-resort manual failover.
  r2Region: process.env.R2_REGION || 'auto',
  r2AccessKeyId: process.env.R2_ACCESS_KEY_ID || '',
  r2SecretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  // Assets bucket — stores public files such as company logos
  r2BucketName: process.env.R2_BUCKET_NAME || 'fuel-order-assets',
  // Public base URL for R2 assets (e.g. https://pub-xxx.r2.dev or https://assets.yourdomain.com)
  r2PublicUrl: process.env.R2_PUBLIC_URL || '',
  // Backups bucket — private, encrypted database backups (separate from assets)
  // Falls back to r2BucketName only as a last resort so existing single-bucket setups still work.
  r2BackupBucketName: process.env.R2_BACKUP_BUCKET_NAME || process.env.R2_BUCKET_NAME || 'fuel-order-backups',

  // Secondary backup destination (geo/provider redundancy). Optional — leave the
  // bucket name blank to disable. If the secondary endpoint/creds are blank, the
  // primary R2 endpoint+creds are reused (same account, different bucket). Set
  // them to mirror to a different account/region/provider for stronger isolation.
  r2BackupBucketNameSecondary: process.env.R2_BACKUP_BUCKET_NAME_SECONDARY || '',
  r2SecondaryEndpoint: process.env.R2_SECONDARY_ENDPOINT || '',
  r2SecondaryAccessKeyId: process.env.R2_SECONDARY_ACCESS_KEY_ID || '',
  r2SecondarySecretAccessKey: process.env.R2_SECONDARY_SECRET_ACCESS_KEY || '',
  // Region for the secondary destination. Cloudflare R2 uses 'auto', but
  // Backblaze B2 (and most S3 providers) require the real region baked into the
  // endpoint — e.g. 'us-west-004' for s3.us-west-004.backblazeb2.com — or SigV4
  // signature validation fails.
  r2SecondaryRegion: process.env.R2_SECONDARY_REGION || 'auto',

  // Email Configuration
  emailHost: process.env.EMAIL_HOST || process.env.SMTP_HOST || '',
  emailPort: parseInt(process.env.EMAIL_PORT || process.env.SMTP_PORT || '587', 10),
  emailSecure: process.env.EMAIL_SECURE === 'true' || process.env.SMTP_SECURE === 'true',
  emailUser: process.env.EMAIL_USER || process.env.SMTP_USER || '',
  emailPassword: process.env.EMAIL_PASSWORD || process.env.SMTP_PASS || '',
  emailFrom: process.env.EMAIL_FROM || '',
  emailFromName: process.env.EMAIL_FROM_NAME || 'Fuel Order System',

  // ✅ SECURITY: Encryption Keys (required in production)
  // These are used for backup encryption and field-level encryption
  backupEncryptionKey: process.env.BACKUP_ENCRYPTION_KEY || '',
  fieldEncryptionKey: process.env.FIELD_ENCRYPTION_KEY || '',

  // System Timezone
  timezone: process.env.TZ || 'Africa/Nairobi',

  // ✅ SECURITY: Hardening Configuration
  securityPathBlocking: process.env.SECURITY_PATH_BLOCKING !== 'false',   // enabled by default
  securityBlockPaths: process.env.SECURITY_BLOCK_PATHS || '',             // comma-separated extra paths/regex
  securityIpBlocking: process.env.SECURITY_IP_BLOCKING !== 'false',       // enabled by default
  securitySuspiciousThreshold: parseInt(process.env.SECURITY_SUSPICIOUS_THRESHOLD || '10', 10),
  securityBlockDurationMs: parseInt(process.env.SECURITY_BLOCK_DURATION_MS || '600000', 10), // 10 min
  security404CountThreshold: parseInt(process.env.SECURITY_404_COUNT_THRESHOLD || '10', 10),
  security404WindowMs: parseInt(process.env.SECURITY_404_WINDOW_MS || '300000', 10),         // 5 min
  /** Phase 2: first 404/UA/rate-limit offense → temporary ban (default 24h) */
  securityScannerTempBanMs: parseInt(process.env.SECURITY_SCANNER_TEMP_BAN_MS || String(24 * 60 * 60 * 1000), 10),
  securityEventLogging: process.env.SECURITY_EVENT_LOGGING !== 'false',   // enabled by default
  securityAlertEmail: process.env.SECURITY_ALERT_EMAIL || '',
  // When set, critical security emails go ONLY here (not every super_admin account)
  securityAlertEmailOnly: process.env.SECURITY_ALERT_EMAIL_ONLY !== 'false',
  // Office / VPN egress — never auto-blocked (login still requires credentials)
  trustedAdminIps: (process.env.TRUSTED_ADMIN_IPS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Shared with Vercel: proves a request came through our website proxy, so the
  // visitor IP it forwards can be trusted (see utils/getClientIP.ts). Min 32 chars.
  webProxySecret: (process.env.WEB_PROXY_SECRET || '').trim(),
  // Secret token for HTTP emergency bulk-unblock (ops-only; disabled when unset)
  securityEmergencyUnblockToken: process.env.SECURITY_EMERGENCY_UNBLOCK_TOKEN || '',
  securityAlertCooldownMs: parseInt(process.env.SECURITY_ALERT_COOLDOWN_MS || '21600000', 10), // 6 hours
  securityUaBlocking: process.env.SECURITY_UA_BLOCKING !== 'false',       // enabled by default
  securityIpGating: process.env.SECURITY_IP_GATING === 'true',           // disabled by default
  securityEventRetentionDays: parseInt(process.env.SECURITY_EVENT_RETENTION_DAYS || '90', 10),
  // Security digest: rolls routine auto-blocks into a scheduled summary email
  securityDigestEnabled: process.env.SECURITY_DIGEST_ENABLED !== 'false',    // enabled by default
  // Send even when nothing happened, so a missing email always means a fault
  securityDigestSendWhenQuiet: process.env.SECURITY_DIGEST_SEND_WHEN_QUIET !== 'false',
  securityDigestCron: process.env.SECURITY_DIGEST_CRON || '0 7 * * *',       // daily 07:00
  securityDigestWindowMs: parseInt(process.env.SECURITY_DIGEST_WINDOW_MS || '86400000', 10), // 24h
  // Coordinated-attack spike: N auto-blocks within the window → one critical alert
  securityBlockSpikeThreshold: parseInt(process.env.SECURITY_BLOCK_SPIKE_THRESHOLD || '100', 10),
  securityBlockSpikeWindowMs: parseInt(process.env.SECURITY_BLOCK_SPIKE_WINDOW_MS || '600000', 10), // 10 min

  // Redis — used for Socket.io adapter, caching, and session sharing
  redisUrl: process.env.REDIS_URL || '',

  // Web Push (VAPID) — used for browser push notifications
  vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
  vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || '',
  // Accept either VAPID_SUBJECT (new) or VAPID_EMAIL (legacy) from .env
  vapidEmail: process.env.VAPID_SUBJECT || process.env.VAPID_EMAIL || 'mailto:admin@fuelorder.local',

  // WebAuthn / Passkeys (see PASSKEY_IMPLEMENTATION.md §2).
  //   rpId   — registrable domain; must equal or be a parent of the page origin host.
  //            Prod: 'tahfuelorder.dev' (a suffix of www.tahfuelorder.dev). Dev: 'localhost'.
  //   rpName — human-readable name shown in the OS/browser passkey prompt.
  //   origins — exact browser origin(s) allowed to perform ceremonies (comma-separated).
  webauthnRpId: process.env.WEBAUTHN_RP_ID || 'localhost',
  webauthnRpName: process.env.WEBAUTHN_RP_NAME || 'TAH Fuel Order',
  webauthnOrigins: (process.env.WEBAUTHN_ORIGINS || 'http://localhost:5173')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean),
};

/**
 * Weak-but-bootable production settings. Values are never included in the output.
 * Reported at startup; SECURITY_STRICT_BOOT=true turns them into a refusal to boot.
 */
export const findWeakProductionConfig = (env: NodeJS.ProcessEnv = process.env): string[] => {
  if (env.NODE_ENV !== 'production') return [];
  const problems: string[] = [];
  for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET']) {
    const value = env[key] || '';
    if (value.length < 32) problems.push(`${key} is shorter than 32 characters`);
    if (/change-?me|secret|^dev|example|<.*>/i.test(value)) problems.push(`${key} looks like a placeholder`);
  }
  if (env.JWT_SECRET && env.JWT_SECRET === env.JWT_REFRESH_SECRET) {
    problems.push('JWT_SECRET and JWT_REFRESH_SECRET are identical');
  }
  for (const key of ['CORS_ORIGIN', 'FRONTEND_URL']) {
    if (!env[key]) problems.push(`${key} is not set`);
    else if (/localhost|127\.0\.0\.1/.test(env[key] as string)) problems.push(`${key} contains localhost`);
  }
  return problems;
};

// Validate required environment variables
export const validateEnv = () => {
  // Always required
  const required = ['MONGODB_URI', 'JWT_SECRET', 'JWT_REFRESH_SECRET'];
  
  // Required in production only
  const productionRequired = process.env.NODE_ENV === 'production' ? [
    'BACKUP_ENCRYPTION_KEY',
    'FIELD_ENCRYPTION_KEY',
    'REDIS_URL',
  ] : [];

  // Validate all required variables
  const allRequired = [...required, ...productionRequired];
  const missing = allRequired.filter((key) => !process.env[key]);

  if (missing.length > 0) {
    const envType = process.env.NODE_ENV === 'production' ? 'production' : 'development';
    throw new Error(
      `Missing required environment variables for ${envType}: ${missing.join(', ')}\n` +
      'Please check your .env file or set these environment variables.\n' +
      'Encryption keys are required in production for security.'
    );
  }

  // Validate encryption key lengths
  const encryptionKeys = ['BACKUP_ENCRYPTION_KEY', 'FIELD_ENCRYPTION_KEY'];
  for (const key of encryptionKeys) {
    const value = process.env[key];
    if (value && value.length < 12) {
      throw new Error(
        `${key} must be at least 12 characters long for security. ` +
        `Current length: ${value.length} characters.`
      );
    }
  }
};
