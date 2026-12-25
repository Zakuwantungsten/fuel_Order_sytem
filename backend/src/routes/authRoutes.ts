import { Router } from 'express';
import { authController, passkeyController } from '../controllers';
import { asyncHandler } from '../middleware/errorHandler';
import { authenticate, authorize } from '../middleware/auth';
import { userValidation } from '../middleware/validation';
import { validate } from '../utils/validate';
import {
  authRateLimiter,
  mfaSetupRateLimiter,
  passwordResetRateLimiter,
  registrationRateLimiter,
  refreshTokenRateLimiter,
} from '../middleware/rateLimiters';

const router = Router();

// Creating accounts is an admin action. This route honours `role` from the body, so it
// must never be public — it would let anyone mint a super_admin.
router.post(
  '/register', 
  registrationRateLimiter,
  authenticate,
  authorize('super_admin'),
  userValidation.register, 
  validate, 
  asyncHandler(authController.register)
);

router.post(
  '/login', 
  authRateLimiter,
  userValidation.login, 
  validate, 
  asyncHandler(authController.login)
);

// MFA verification (after initial login)
router.post(
  '/verify-mfa',
  authRateLimiter,
  asyncHandler(authController.verifyMFA)
);

// MFA forced setup (when admin requires MFA but user hasn't set it up)
router.post(
  '/setup-mfa/generate',
  mfaSetupRateLimiter,
  asyncHandler(authController.setupMFAGenerate)
);

router.post(
  '/setup-mfa/verify',
  mfaSetupRateLimiter,
  asyncHandler(authController.setupMFAVerify)
);

// Email MFA forced setup (alternative to TOTP during forced MFA setup)
router.post(
  '/setup-mfa/email/send',
  mfaSetupRateLimiter,
  asyncHandler(authController.setupMFAEmailSend)
);

router.post(
  '/setup-mfa/email/verify',
  mfaSetupRateLimiter,
  asyncHandler(authController.setupMFAEmailVerify)
);

router.post('/refresh', refreshTokenRateLimiter, asyncHandler(authController.refreshToken));

// ── Passkeys / WebAuthn (see PASSKEY_IMPLEMENTATION.md) ──────────────────
// Passwordless login (public, rate-limited)
router.post(
  '/passkey/login/options',
  authRateLimiter,
  asyncHandler(passkeyController.passkeyLoginOptions)
);
router.post(
  '/passkey/login/verify',
  authRateLimiter,
  asyncHandler(passkeyController.passkeyLoginVerify)
);

// Enrollment & management (must be authenticated)
router.post(
  '/passkey/register/options',
  authenticate,
  mfaSetupRateLimiter,
  asyncHandler(passkeyController.passkeyRegisterOptions)
);
router.post(
  '/passkey/register/verify',
  authenticate,
  mfaSetupRateLimiter,
  asyncHandler(passkeyController.passkeyRegisterVerify)
);
router.get('/passkey', authenticate, asyncHandler(passkeyController.listPasskeys));
router.delete('/passkey/:id', authenticate, asyncHandler(passkeyController.deletePasskey));
router.patch('/passkey/:id', authenticate, asyncHandler(passkeyController.renamePasskey));

// Magic-link account activation (public — token acts as the credential)
router.post(
  '/activate-account',
  authRateLimiter,
  asyncHandler(authController.activateAccount)
);

router.post(
  '/forgot-password',
  passwordResetRateLimiter,
  userValidation.forgotPassword, 
  validate, 
  asyncHandler(authController.forgotPassword)
);

router.post(
  '/reset-password', 
  passwordResetRateLimiter,
  userValidation.resetPassword, 
  validate, 
  asyncHandler(authController.resetPassword)
);

// Public — returns the active password policy so the reset-password UI can
// display live requirement hints (no auth required, no sensitive data exposed)
router.get('/password-policy', asyncHandler(authController.getPasswordPolicyPublic));

// Protected routes
router.post('/logout', authenticate, asyncHandler(authController.logout));
router.get('/me', authenticate, asyncHandler(authController.getProfile));
router.put('/me', authenticate, userValidation.update, validate, asyncHandler(authController.updateProfile));
router.post('/change-password', authenticate, asyncHandler(authController.changePassword));
router.post('/first-login-password', authenticate, asyncHandler(authController.firstLoginPassword));
router.patch('/preferences', authenticate, asyncHandler(authController.updatePreferences));

export default router;
