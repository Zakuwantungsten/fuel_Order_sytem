import { Router } from 'express';
import { fuelRecordController } from '../controllers';
import { asyncHandler } from '../middleware/errorHandler';
import { authenticate, authorize } from '../middleware/auth';
import { blockStationManagers } from '../middleware/stationManagerAccess';
import { fuelRecordValidation, commonValidation } from '../middleware/validation';
import { validate } from '../utils/validate';
import { createEditLockHandlers } from '../controllers/editLockController';
import { getResourceHistory } from '../controllers/historyController';
import { FuelRecord } from '../models';

const router = Router();

// All routes require authentication
router.use(authenticate);
router.use(blockStationManagers);

// Get routes
router.get('/available-periods', asyncHandler(fuelRecordController.getAvailablePeriods));
router.get('/available-routes', asyncHandler(fuelRecordController.getAvailableRoutes));
router.get('/available-journey-statuses', asyncHandler(fuelRecordController.getAvailableJourneyStatuses));
router.get('/pending-dos/stats', authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'yard_personnel', 'station_manager'), asyncHandler(fuelRecordController.getPendingDoStats));
router.get('/pending-dos', authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'yard_personnel', 'station_manager'), asyncHandler(fuelRecordController.getPendingDoList));
router.get('/queued-chains', asyncHandler(fuelRecordController.getQueuedJourneyChains));
router.get('/', commonValidation.pagination, validate, asyncHandler(fuelRecordController.getAllFuelRecords));
router.get('/monthly-summary', asyncHandler(fuelRecordController.getMonthlyFuelSummary));
router.get('/lpo-truck-lookup/:truckNo', asyncHandler(fuelRecordController.getFuelRecordsForLpoTruckLookup));
router.get('/truck/:truckNo', asyncHandler(fuelRecordController.getFuelRecordsByTruck));
router.get('/duplicate-dos', authorize('super_admin', 'admin', 'manager', 'super_manager', 'supervisor', 'boss'), asyncHandler(fuelRecordController.getDuplicateDONumbers));
router.get('/do/:doNumber', asyncHandler(fuelRecordController.getFuelRecordByGoingDO));
router.get('/:id/details', commonValidation.mongoId, validate, asyncHandler(fuelRecordController.getFuelRecordDetails));
router.get('/:id', commonValidation.mongoId, validate, asyncHandler(fuelRecordController.getFuelRecordById));

// Create route
router.post(
  '/',
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'yard_personnel', 'station_manager', 'dar_yard', 'tanga_yard', 'mmsa_yard'),
  fuelRecordValidation.create,
  validate,
  asyncHandler(fuelRecordController.createFuelRecord)
);

// Pending DO create (going PG#### / return PR####)
router.post(
  '/pending-dos/going',
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'yard_personnel', 'station_manager', 'dar_yard', 'tanga_yard', 'mmsa_yard'),
  asyncHandler(fuelRecordController.createPendingGoingDo)
);
router.post(
  '/pending-dos/return',
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'yard_personnel', 'station_manager', 'dar_yard', 'tanga_yard', 'mmsa_yard'),
  asyncHandler(fuelRecordController.createPendingReturnDo)
);
router.put(
  '/pending-dos/:id',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'yard_personnel', 'station_manager', 'dar_yard', 'tanga_yard', 'mmsa_yard'),
  validate,
  asyncHandler(fuelRecordController.updatePendingDo)
);
router.post(
  '/pending-dos/:id/cancel',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss', 'station_manager', 'payment_manager', 'import_officer', 'export_officer'),
  validate,
  asyncHandler(fuelRecordController.cancelPendingDo)
);
router.post(
  '/pending-dos/merge',
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'fuel_order_maker', 'boss'),
  asyncHandler(fuelRecordController.mergePendingGoingDo)
);

// Update route
router.put(
  '/:id',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'driver', 'fuel_order_maker', 'boss', 'yard_personnel', 'fuel_attendant', 'station_manager', 'payment_manager'),
  fuelRecordValidation.update,
  validate,
  asyncHandler(fuelRecordController.updateFuelRecord)
);

// Cancel route — admin-level only, no edit lock required
router.post(
  '/:id/cancel',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'boss'),
  validate,
  asyncHandler(fuelRecordController.cancelFuelRecord)
);

// Uncancel route — super_admin and admin only
router.post(
  '/:id/uncancel',
  commonValidation.mongoId,
  authorize('super_admin', 'admin'),
  validate,
  asyncHandler(fuelRecordController.uncancelFuelRecord)
);

// Manual complete / undo complete — same roles as cancel
router.post(
  '/:id/complete',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'boss'),
  validate,
  asyncHandler(fuelRecordController.completeFuelRecord)
);
router.post(
  '/:id/uncomplete',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'boss'),
  validate,
  asyncHandler(fuelRecordController.uncompleteFuelRecord)
);

// Undo truck-change snapshot (restore previous truck + checkpoints if reset)
router.post(
  '/:id/undo-truck-change',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'boss'),
  validate,
  asyncHandler(fuelRecordController.undoFuelRecordTruckChange)
);

// Suspend / unsuspend — same roles as complete (operational hold, not permanent cancel)
router.post(
  '/:id/suspend',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'boss'),
  validate,
  asyncHandler(fuelRecordController.suspendFuelRecord)
);
router.post(
  '/:id/unsuspend',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'manager', 'supervisor', 'boss'),
  validate,
  asyncHandler(fuelRecordController.unsuspendFuelRecord)
);

// Unlink wrongly linked EXPORT return DO (Journey Config toggle; restores going leg)
router.post(
  '/:id/unlink-export-do',
  commonValidation.mongoId,
  authorize('super_admin', 'admin', 'fuel_order_maker'),
  validate,
  asyncHandler(fuelRecordController.unlinkExportReturnDo)
);

// Edit lock routes (same roles as update)
const fuelLock = createEditLockHandlers(FuelRecord, 'fuel_records');
router.post('/:id/lock', commonValidation.mongoId, authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'driver', 'fuel_order_maker', 'boss', 'yard_personnel', 'fuel_attendant', 'station_manager', 'payment_manager'), validate, asyncHandler(fuelLock.acquireEditLock));
router.delete('/:id/lock', commonValidation.mongoId, authorize('super_admin', 'admin', 'manager', 'supervisor', 'clerk', 'driver', 'fuel_order_maker', 'boss', 'yard_personnel', 'fuel_attendant', 'station_manager', 'payment_manager'), validate, asyncHandler(fuelLock.releaseEditLock));

// Audit history route
router.get('/:id/history', commonValidation.mongoId, validate, asyncHandler(getResourceHistory('fuel_record')));

export default router;
