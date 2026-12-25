import { Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { ApiError } from '../middleware/errorHandler';
import { issueForClientContent, verifyLPOCode } from '../services/lpoVerificationService';

/** Signed-in users: get the verification block for an LPO image about to be drawn. */
export const issueVerification = async (req: AuthRequest, res: Response): Promise<void> => {
  const { lpoNo, date, station, rows } = req.body ?? {};
  if (
    typeof lpoNo !== 'string' || !lpoNo.trim() ||
    typeof date !== 'string' || typeof station !== 'string' ||
    !Array.isArray(rows) || rows.length > 1000 ||
    rows.some((r) => !r || typeof r !== 'object')
  ) {
    throw new ApiError(400, 'Invalid LPO details');
  }
  const stamp = await issueForClientContent({ lpoNo: lpoNo.trim(), date, station, rows }, req.user?.username);
  res.json({
    success: true,
    data: {
      displayCode: stamp.displayCode,
      manualUrl: stamp.manualUrl,
      qrSize: stamp.qrSize,
      qrBits: Array.from(stamp.qrModules).join(''),
    },
  });
};

/**
 * Public: anyone holding the paper can check it. Unknown codes answer 200, because
 * repeated 404s count as scanner strikes and would block a station that mistypes.
 */
export const checkVerification = async (req: Request, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: await verifyLPOCode(req.params.code) });
};
