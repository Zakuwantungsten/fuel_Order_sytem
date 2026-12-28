import { Router } from 'express';
import { asyncHandler } from '../middleware/errorHandler';
import { authenticate, authorize } from '../middleware/auth';
import { stationManagersReadOnly } from '../middleware/stationManagerAccess';
import { commonValidation } from '../middleware/validation';
import { validate } from '../utils/validate';
import { createYardLpoEditLockHandlers } from '../controllers/editLockController';
import * as darLPOController from '../controllers/darLPOController';
import { exportRateLimiter } from '../middleware/rateLimiters';

const router = Router();

const WRITE_ROLES = ['super_admin', 'admin', 'manager', 'supervisor', 'dar_yard'] as const;
const EXPORT_ROLES = [
  'super_admin', 'admin', 'manager', 'super_manager', 'supervisor',
  'fuel_order_maker', 'boss', 'dar_yard',
] as const;

router.use(authenticate);
router.use(stationManagersReadOnly);

// Read routes — all authenticated users
router.get('/next-number',       asyncHandler(darLPOController.getNextDarLPONumber));
router.get('/years',             asyncHandler(darLPOController.getDarAvailableYears));
router.get('/filter-options',    asyncHandler(darLPOController.getDarFilterOptions));
router.get(
  '/summary-export/month',
  exportRateLimiter,
  authorize(...EXPORT_ROLES),
  asyncHandler(darLPOController.exportDarSummaryMonth)
);
router.get(
  '/summary-export/year',
  exportRateLimiter,
  authorize(...EXPORT_ROLES),
  asyncHandler(darLPOController.exportDarSummaryYear)
);
router.get('/workbooks/:year/:month/pdf', asyncHandler(darLPOController.downloadDarMonthPDF));
router.get('/workbooks/:year',   asyncHandler(darLPOController.getDarWorkbookByYear));
router.get('/lpo/:lpoNo',        asyncHandler(darLPOController.getDarLPOByLPONo));
router.get('/:id/pdf', commonValidation.mongoId, validate, asyncHandler(darLPOController.downloadDarLPOPDF));
router.get('/:id', commonValidation.mongoId, validate, asyncHandler(darLPOController.getDarLPOById));
router.get('/',                  asyncHandler(darLPOController.getAllDarLPOs));

// Write routes — yard + management roles
router.post('/',
  authorize(...WRITE_ROLES),
  asyncHandler(darLPOController.createDarLPO)
);

router.put('/:id',
  commonValidation.mongoId,
  authorize(...WRITE_ROLES),
  validate,
  asyncHandler(darLPOController.updateDarLPO)
);

router.post('/cancel-entry',
  authorize(...WRITE_ROLES),
  asyncHandler(darLPOController.cancelEntryInDarLPO)
);

router.post('/amend-entry',
  authorize(...WRITE_ROLES),
  asyncHandler(darLPOController.amendEntryInDarLPO)
);

router.post('/manual-link',
  authorize(...WRITE_ROLES),
  asyncHandler(darLPOController.manualLinkDarEntry)
);

router.post('/unlink-entry',
  authorize(...WRITE_ROLES),
  asyncHandler(darLPOController.unlinkDarEntry)
);

router.post('/relink-identity',
  authorize(...WRITE_ROLES),
  asyncHandler(darLPOController.relinkDarEntryIdentity)
);

router.post('/preview-manual-link',
  authorize(...WRITE_ROLES),
  asyncHandler(darLPOController.previewManualLinkDarEntry)
);

router.post('/:id/preview-bulk-link',
  commonValidation.mongoId,
  authorize(...WRITE_ROLES),
  validate,
  asyncHandler(darLPOController.previewBulkAutoLinkDarEntries)
);

router.post('/:id/bulk-link',
  commonValidation.mongoId,
  authorize(...WRITE_ROLES),
  validate,
  asyncHandler(darLPOController.bulkAutoLinkDarEntries)
);

router.post('/:id/cancel-all',
  commonValidation.mongoId,
  authorize(...WRITE_ROLES),
  validate,
  asyncHandler(darLPOController.cancelAllEntriesInDarLPO)
);

// Edit lock routes
const darLPOLock = createYardLpoEditLockHandlers('dar');
router.post('/:id/lock',
  commonValidation.mongoId,
  authorize(...WRITE_ROLES),
  validate,
  asyncHandler(darLPOLock.acquireEditLock)
);
router.delete('/:id/lock',
  commonValidation.mongoId,
  authorize(...WRITE_ROLES),
  validate,
  asyncHandler(darLPOLock.releaseEditLock)
);

export default router;
