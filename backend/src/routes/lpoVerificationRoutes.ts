import { Router } from 'express';
import { asyncHandler } from '../middleware/errorHandler';
import { authenticate } from '../middleware/auth';
import { lpoVerifyRateLimiter } from '../middleware/rateLimiters';
import { checkVerification, issueVerification } from '../controllers/lpoVerificationController';

const router = Router();

router.post('/issue', authenticate, asyncHandler(issueVerification));
router.get('/check/:code', lpoVerifyRateLimiter, asyncHandler(checkVerification));

export default router;
