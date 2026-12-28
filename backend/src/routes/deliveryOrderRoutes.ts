import { Router } from 'express';
import { deliveryOrderController } from '../controllers';
import { bulkUpdateDeliveryOrders, previewBulkUpdateDeliveryOrders } from '../controllers/deliveryOrderBulkUpdateController';
import { asyncHandler } from '../middleware/errorHandler';
import { authenticate, authorize } from '../middleware/auth';
import { blockStationManagers } from '../middleware/stationManagerAccess';
import { exportRateLimiter } from '../middleware/rateLimiters';
import { param } from 'express-validator';
import { deliveryOrderValidation, commonValidation } from '../middleware/validation';
import { validate } from '../utils/validate';

const router = Router();

// All routes require authentication
router.use(authenticate);
router.use(blockStationManagers);

// SDO Workbook routes (must be before /:id routes to avoid conflicts)
router.get('/sdo/workbooks', asyncHandler(deliveryOrderController.getAllSDOWorkbooks));
router.get('/sdo/workbooks/years', asyncHandler(deliveryOrderController.getAvailableSDOYears));
router.get('/sdo/workbooks/:year', asyncHandler(deliveryOrderController.getSDOWorkbookByYear));
router.get('/sdo/workbooks/:year/export', exportRateLimiter, authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'), asyncHandler(deliveryOrderController.exportSDOWorkbook));
router.get('/sdo/workbooks/:year/monthly-summaries/export', exportRateLimiter, authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'), asyncHandler(deliveryOrderController.exportSDOYearlyMonthlySummaries));
router.get('/sdo/workbooks/:year/month/:month/export', exportRateLimiter, authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'), asyncHandler(deliveryOrderController.exportSDOMonth));

// DO Workbook routes (must be before /:id routes to avoid conflicts)
router.get('/workbooks', asyncHandler(deliveryOrderController.getAllWorkbooks));
router.get('/workbooks/years', asyncHandler(deliveryOrderController.getAvailableYears));
router.get('/workbooks/:year', asyncHandler(deliveryOrderController.getWorkbookByYear));
router.get('/workbooks/:year/export', exportRateLimiter, authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'), asyncHandler(deliveryOrderController.exportWorkbook));
router.get('/workbooks/:year/monthly-summaries/export', exportRateLimiter, authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'), asyncHandler(deliveryOrderController.exportYearlyMonthlySummaries));
router.get('/workbooks/:year/month/:month/export', exportRateLimiter, authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'), asyncHandler(deliveryOrderController.exportMonth));

// Amended DOs routes (must be before /:id routes)
router.get('/amended', asyncHandler(deliveryOrderController.getAmendedDOs));
router.get('/amended/summary', asyncHandler(deliveryOrderController.getAmendmentsSummary));
router.post(
  '/amended/download-pdf',
  exportRateLimiter,
  authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'),
  asyncHandler(deliveryOrderController.downloadAmendedDOsPDF)
);

// Bulk DOs create route (creates DOs + fuel records server-side in one request)
router.post(
  '/bulk',
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'),
  asyncHandler(deliveryOrderController.createBulkDeliveryOrders)
);

// Bulk edit common fields on many DOs (runs the single-DO update per item)
router.post(
  '/bulk-update/preview',
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'station_manager', 'payment_manager', 'import_officer', 'export_officer'),
  asyncHandler(previewBulkUpdateDeliveryOrders)
);
router.post(
  '/bulk-update',
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'station_manager', 'payment_manager', 'import_officer', 'export_officer'),
  asyncHandler(bulkUpdateDeliveryOrders)
);

// Bulk DOs PDF download route (must be before /:id routes)
router.post(
  '/bulk/download-pdf',
  exportRateLimiter,
  authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'),
  asyncHandler(deliveryOrderController.downloadBulkDOsPDF)
);

// Get routes
router.get('/available-periods', asyncHandler(deliveryOrderController.getAvailablePeriods));
router.get('/summary-aggregate', asyncHandler(deliveryOrderController.getDeliveryOrderSummaryAggregate));
router.get('/summary-entries', asyncHandler(deliveryOrderController.getSummaryEntries));
router.get(
  '/summary-export',
  exportRateLimiter,
  authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'),
  asyncHandler(deliveryOrderController.exportSummaryTab)
);
router.get('/', commonValidation.pagination, validate, asyncHandler(deliveryOrderController.getAllDeliveryOrders));
router.get('/next-do-number', asyncHandler(deliveryOrderController.getNextDONumber));
router.get('/trucks', asyncHandler(deliveryOrderController.getAllTrucks));
// Unlinked EXPORT DOs for a fuel record's truck (LPO return-row link).
// Must stay before /:id so "unlinked-exports" is not parsed as an id.
router.get(
  '/unlinked-exports/:fuelRecordId',
  authorize('super_admin', 'admin', 'fuel_order_maker'),
  param('fuelRecordId').isMongoId().withMessage('Invalid fuel record id'),
  validate,
  asyncHandler(deliveryOrderController.listUnlinkedExportsForFuelRecord)
);
router.get('/truck/:truckNo', asyncHandler(deliveryOrderController.getDeliveryOrdersByTruck));
router.get('/truck/:truckNo/current-journey', asyncHandler(deliveryOrderController.getCurrentJourneyByTruck));

// Single DO PDF download route (must be before generic /:id route)
router.get(
  '/:id/pdf',
  commonValidation.mongoId,
  exportRateLimiter,
  authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'),
  validate,
  asyncHandler(deliveryOrderController.downloadSingleDOPDF)
);

router.get('/:id', commonValidation.mongoId, validate, asyncHandler(deliveryOrderController.getDeliveryOrderById));

// Create route (requires appropriate role)
router.post(
  '/',
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'import_officer', 'export_officer'),
  deliveryOrderValidation.create,
  validate,
  asyncHandler(deliveryOrderController.createDeliveryOrder)
);

// Update route (requires appropriate role)
router.put(
  '/:id',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'station_manager', 'payment_manager', 'import_officer', 'export_officer'),
  deliveryOrderValidation.update,
  validate,
  asyncHandler(deliveryOrderController.updateDeliveryOrder)
);

// Cancel route (different from delete - keeps DO in records but marks as cancelled)
router.put(
  '/:id/cancel',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'station_manager', 'payment_manager', 'import_officer', 'export_officer'),
  validate,
  asyncHandler(deliveryOrderController.cancelDeliveryOrder)
);

// Re-link EXPORT DO to fuel record (after truck number correction)
router.post(
  '/:id/relink-to-fuel-record',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'station_manager', 'payment_manager', 'import_officer', 'export_officer'),
  validate,
  asyncHandler(deliveryOrderController.relinkExportDOToFuelRecord)
);

// Manual EXPORT-DO linking (preview candidates + confirm link to a chosen record).
// Restricted to admin roles + fuel_order_maker — used when doExportUpdate automation
// is off (e.g. imported data). Preview is a dry run; confirm performs the link.
router.get(
  '/:id/link-candidates',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'fuel_order_maker'),
  validate,
  asyncHandler(deliveryOrderController.previewExportLinkCandidates)
);
router.post(
  '/:id/confirm-export-link',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'fuel_order_maker'),
  validate,
  asyncHandler(deliveryOrderController.confirmExportLink)
);

// Merge a real DO into the truck's pending going/return DO (DO Management action).
router.get(
  '/:id/pending-merge-preview',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'station_manager', 'payment_manager', 'import_officer', 'export_officer'),
  validate,
  asyncHandler(deliveryOrderController.previewMergeToPending)
);
router.post(
  '/:id/merge-to-pending',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'station_manager', 'payment_manager', 'import_officer', 'export_officer'),
  validate,
  asyncHandler(deliveryOrderController.mergeDeliveryOrderToPending)
);

// Create notification for unlinked EXPORT DO
router.post(
  '/notify-unlinked-export',
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss'),
  asyncHandler(deliveryOrderController.createUnlinkedExportNotification)
);

// Create notification for bulk DO creation failures
router.post(
  '/notify-bulk-failures',
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss'),
  asyncHandler(deliveryOrderController.createBulkDOFailureNotification)
);

import { createEditLockHandlers } from '../controllers/editLockController';
import { getResourceHistory } from '../controllers/historyController';
import { DeliveryOrder } from '../models';

// NOTE: Delivery orders cannot be deleted — business rule. They are cancelled
// (POST /:id/cancel) instead, which preserves the record. No DELETE /:id route.

// Edit lock routes (same roles as update)
const doLock = createEditLockHandlers(DeliveryOrder, 'delivery_orders');
router.post('/:id/lock', commonValidation.mongoId, authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'station_manager', 'payment_manager', 'import_officer', 'export_officer'), validate, asyncHandler(doLock.acquireEditLock));
router.delete('/:id/lock', commonValidation.mongoId, authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'station_manager', 'payment_manager', 'import_officer', 'export_officer'), validate, asyncHandler(doLock.releaseEditLock));

// Audit history route
router.get('/:id/history', commonValidation.mongoId, validate, asyncHandler(getResourceHistory('delivery_order')));

export default router;
