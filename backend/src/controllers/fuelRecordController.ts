import { Response } from 'express';
import mongoose from 'mongoose';
import { matchedData } from 'express-validator';
import { FuelRecord, DeliveryOrder } from '../models';
import { ApiError } from '../middleware/errorHandler';
import { AuthRequest } from '../middleware/auth';
import { ownTruckPattern } from '../middleware/driverAccess';
import { getPaginationParams, createPaginatedResponse, calculateSkip, logger, formatTruckNumber, sanitizeRegexInput, buildFuzzyRegex } from '../utils';
import { AuditService } from '../utils/auditService';
import { createMissingConfigNotification, syncConfigNotifications } from './notificationController';
import { enforceEditLock } from './editLockController';
import { attachLocks } from '../services/lockService';
import { emitDataChange } from '../services/websocket';
import { filterFuelRecordFields } from '../utils/roleFieldPolicy';
import { logFuelRecordChange, snapshotFuelRecord } from '../utils/fuelRecordAudit';
import { checkAndPromoteStartedJourney, getLpoTruckLookupMonths, computeLpoTruckLookupDateFrom, computeLpoTruckLookupMonthKeys, resolveDashboardSearchLimits, reassignJourneyOnTruckChange, afterJourneyCancelled, healCancelledQueuedJourneys, completeJourneyManually, reopenManuallyCompletedJourney, restoreJourneyOnFuelRecordUncancel, suspendJourney, restoreSuspendedJourney, getAllowUnlinkExportDo } from '../services/journeyService';
import { undoTruckChangeSnapshot } from '../services/truckChangeSnapshotService';
import type { JourneyStatus } from '../types';
import { isYardStation, isDarYardStation, isTangaYardStation, YARD_STATION } from '../utils/yardStations';
import { isPendingReturnDo } from '../utils/pendingDoNumber';
import {
  buildExportReturnUnlinkUpdate,
  matchExportRouteLiters,
  resolveStoredOutboundLiters,
} from '../utils/fuelRecordCalculator';
import { RouteConfig } from '../models/RouteConfig';

/**
 * Get available periods (year-month pairs) for the period picker dropdown.
 * Uses MongoDB distinct + aggregation so we never fetch full records.
 */
export const getAvailablePeriods = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const filter: any = { isDeleted: false };
    if (req.user?.role === 'driver') {
      filter.truckNo = req.user.username;
    }

    // Aggregate distinct year-month pairs from the date field
    const results = await FuelRecord.aggregate([
      { $match: filter },
      {
        $addFields: {
          // Parse ISO "YYYY-MM-DD" dates
          isoYear: {
            $cond: [
              { $regexMatch: { input: '$date', regex: /^\d{4}-\d{2}-\d{2}/ } },
              { $toInt: { $substr: ['$date', 0, 4] } },
              null,
            ],
          },
          isoMonth: {
            $cond: [
              { $regexMatch: { input: '$date', regex: /^\d{4}-\d{2}-\d{2}/ } },
              { $toInt: { $substr: ['$date', 5, 2] } },
              null,
            ],
          },
        },
      },
      { $match: { isoYear: { $ne: null }, isoMonth: { $ne: null } } },
      { $group: { _id: { year: '$isoYear', month: '$isoMonth' } } },
      { $sort: { '_id.year': -1, '_id.month': -1 } },
    ]);

    // Also handle "D-Mon-YYYY" format dates via a second pass
    const legacyResults = await FuelRecord.aggregate([
      { $match: { ...filter, date: { $regex: /^\d{1,2}-[A-Za-z]{3}-\d{4}$/ } } },
      {
        $addFields: {
          parsedDate: { $dateFromString: { dateString: '$date', format: '%d-%b-%Y', onError: null } },
        },
      },
      { $match: { parsedDate: { $ne: null } } },
      {
        $group: {
          _id: {
            year: { $year: '$parsedDate' },
            month: { $month: '$parsedDate' },
          },
        },
      },
    ]);

    // Merge both sources
    const seen = new Map<string, { year: number; month: number }>();
    [...results, ...legacyResults].forEach((r) => {
      const key = `${r._id.year}-${r._id.month}`;
      if (!seen.has(key)) seen.set(key, { year: r._id.year, month: r._id.month });
    });

    const periods = Array.from(seen.values()).sort((a, b) =>
      b.year !== a.year ? b.year - a.year : b.month - a.month
    );

    res.status(200).json({ success: true, data: { periods } });
  } catch (error: any) {
    logger.error('Error getting available periods:', error);
    throw error;
  }
};

/**
 * Get available routes for a given month filter.
 * Returns unique {from, to} pairs — no full records fetched.
 */
export const getAvailableRoutes = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { month, routeType } = req.query;
    const filter: any = { isDeleted: false };

    if (req.user?.role === 'driver') {
      filter.truckNo = req.user.username;
    }

    // Apply month filter (reuse same logic as getAllFuelRecords)
    if (month) {
      const monthStr = (month as string).trim();
      const parts = monthStr.split(/\s+/);
      const rawMonth = (parts[0] || '').toLowerCase();
      const yearStr = parts[1] || '';
      const monthAbbrs: Record<string, string> = {
        'january': 'jan', 'february': 'feb', 'march': 'mar', 'april': 'apr',
        'may': 'may', 'june': 'jun', 'july': 'jul', 'august': 'aug',
        'september': 'sep', 'october': 'oct', 'november': 'nov', 'december': 'dec',
      };
      const monthNums: Record<string, string> = {
        'jan': '01', 'feb': '02', 'mar': '03', 'apr': '04', 'may': '05', 'jun': '06',
        'jul': '07', 'aug': '08', 'sep': '09', 'oct': '10', 'nov': '11', 'dec': '12',
      };
      const abbr = monthAbbrs[rawMonth] || rawMonth.substring(0, 3);
      const num = monthNums[abbr] || '';
      const sanitized = sanitizeRegexInput(monthStr);

      if (yearStr && abbr && num) {
        const monthConditions: any[] = [];
        if (sanitized) monthConditions.push({ month: { $regex: sanitized, $options: 'i' } });
        monthConditions.push(
          { $and: [{ date: { $regex: abbr, $options: 'i' } }, { date: { $regex: yearStr } }] },
          { date: { $regex: `^${yearStr}-${num}-` } },
        );
        if (!filter.$and) filter.$and = [];
        (filter.$and as any[]).push({ $or: monthConditions });
      }
    }

    // Only project the fields we need
    const records = await FuelRecord.find(filter)
      .select('from to goingDo returnDo originalGoingFrom originalGoingTo')
      .lean();

    const routesMap = new Map<string, { from: string; to: string }>();
    const type = (routeType as string || 'IMPORT').toUpperCase();

    records.forEach((record: any) => {
      if (type === 'IMPORT') {
        if (record.goingDo && record.goingDo.trim() !== '') {
          const goingFrom = record.originalGoingFrom || record.from;
          const goingTo = record.originalGoingTo || record.to;
          if (goingFrom && goingTo) {
            routesMap.set(`${goingFrom}-${goingTo}`, { from: goingFrom, to: goingTo });
          }
        }
      } else {
        if (record.returnDo && record.returnDo.trim() !== '' && record.from && record.to) {
          routesMap.set(`${record.from}-${record.to}`, { from: record.from, to: record.to });
        }
      }
    });

    const routes = Array.from(routesMap.values()).sort((a, b) =>
      `${a.from} - ${a.to}`.localeCompare(`${b.from} - ${b.to}`)
    );

    res.status(200).json({ success: true, data: { routes } });
  } catch (error: any) {
    logger.error('Error getting available routes:', error);
    throw error;
  }
};

/**
 * Distinct journey statuses + queue orders present for a month (for filter dropdown).
 */
export const getAvailableJourneyStatuses = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { month } = req.query;
    const filter: any = { isDeleted: false };

    if (req.user?.role === 'driver') {
      filter.truckNo = req.user.username;
    }

    if (month) {
      const monthStr = (month as string).trim();
      const parts = monthStr.split(/\s+/);
      const rawMonth = (parts[0] || '').toLowerCase();
      const yearPart = parts[1] || '';
      const monthAbbrs: Record<string, string> = {
        'january': 'jan', 'february': 'feb', 'march': 'mar', 'april': 'apr',
        'may': 'may', 'june': 'jun', 'july': 'jul', 'august': 'aug',
        'september': 'sep', 'october': 'oct', 'november': 'nov', 'december': 'dec',
      };
      const monthNums: Record<string, string> = {
        'jan': '01', 'feb': '02', 'mar': '03', 'apr': '04', 'may': '05', 'jun': '06',
        'jul': '07', 'aug': '08', 'sep': '09', 'oct': '10', 'nov': '11', 'dec': '12',
      };
      const abbr = monthAbbrs[rawMonth] || rawMonth.substring(0, 3);
      const num = monthNums[abbr] || '';

      if (/^\d{4}$/.test(yearPart) && num) {
        filter.monthKey = `${yearPart}-${num}`;
      } else {
        const sanitized = sanitizeRegexInput(monthStr);
        if (sanitized) {
          filter.month = { $regex: sanitized, $options: 'i' };
        }
      }
    }

    const [statuses, queueOrders] = await Promise.all([
      FuelRecord.distinct('journeyStatus', filter),
      FuelRecord.distinct('queueOrder', { ...filter, journeyStatus: 'queued', queueOrder: { $type: 'number', $gte: 1 } }),
    ]);

    const validStatuses: JourneyStatus[] = ['queued', 'active', 'completed', 'cancelled', 'suspended'];
    const orderedStatuses = validStatuses.filter((s) => statuses.includes(s));
    const orderedQueueOrders = (queueOrders as number[])
      .filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 1)
      .sort((a, b) => a - b);

    res.status(200).json({
      success: true,
      data: { statuses: orderedStatuses, queueOrders: orderedQueueOrders },
    });
  } catch (error: any) {
    logger.error('Error getting available journey statuses:', error);
    throw error;
  }
};

/**
 * Get all fuel records with pagination and filters
 */
export const getAllFuelRecords = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    let { page, limit, sort, order } = getPaginationParams(req.query);
    const dashboardLimits = await resolveDashboardSearchLimits('fuel', req.query);
    if (dashboardLimits) {
      page = dashboardLimits.page;
      limit = dashboardLimits.limit;
    }

    const { dateFrom, dateTo, truckNo, from, to, month, year, search, excludeCancelled, status, journeyStatus, queueOrder } = req.query;

    // Build filter
    const filter: any = { isDeleted: false };

    // Restrict drivers to their own truck's records (least-privilege)
    if (req.user?.role === 'driver') {
      filter.truckNo = await ownTruckPattern(req.user);
    }

    // Status filter: 'active' excludes cancelled, 'cancelled' shows only cancelled, default shows all
    if (excludeCancelled === 'true' || status === 'active') {
      filter.isCancelled = { $ne: true };
    } else if (status === 'cancelled') {
      filter.isCancelled = true;
    }

    // Journey status filter (separate from cancelled/active record status)
    const validJourneyStatuses = ['queued', 'active', 'completed', 'cancelled', 'suspended'];
    if (typeof journeyStatus === 'string' && validJourneyStatuses.includes(journeyStatus)) {
      filter.journeyStatus = journeyStatus;
      if (journeyStatus === 'queued' && queueOrder !== undefined && queueOrder !== '') {
        const q = parseInt(String(queueOrder), 10);
        if (Number.isFinite(q) && q >= 1) {
          filter.queueOrder = q;
        }
      }
    }

    if (dateFrom || dateTo || dashboardLimits) {
      filter.date = {};
      const effFrom = dashboardLimits?.dateFrom ?? dateFrom;
      const effTo = dashboardLimits?.dateTo ?? dateTo;
      if (effFrom) filter.date.$gte = effFrom;
      if (effTo) filter.date.$lte = effTo;
    }

    // Multi-field search - searches truckNo, goingDo, and returnDo.
    // Whitespace/separator-tolerant prefix match so spacing/format drift
    // ("T598 DTB" vs "T598DTB") still matches.
    if (search) {
      const fuzzy = buildFuzzyRegex(search as string);
      if (fuzzy) {
        filter.$or = [
          { truckNo: { $regex: fuzzy, $options: 'i' } },
          { goingDo: { $regex: fuzzy, $options: 'i' } },
          { returnDo: { $regex: fuzzy, $options: 'i' } }
        ];
      }
    } else if (truckNo && req.user?.role !== 'driver') {
      // Fallback to truckNo for backwards compatibility
      const sanitized = sanitizeRegexInput(truckNo as string);
      if (sanitized) {
        filter.truckNo = { $regex: sanitized, $options: 'i' };
      }
    }

    if (from) {
      const sanitized = sanitizeRegexInput(from as string);
      if (sanitized) {
        filter.from = { $regex: sanitized, $options: 'i' };
      }
    }

    if (to) {
      const sanitized = sanitizeRegexInput(to as string);
      if (sanitized) {
        filter.to = { $regex: sanitized, $options: 'i' };
      }
    }

    if (month) {
      // Parse "Full Month YYYY" or "Abbr YYYY" (e.g. "December 2025" or "Dec 2025")
      const monthStr = (month as string).trim();
      const parts = monthStr.split(/\s+/);
      const rawMonth = (parts[0] || '').toLowerCase();
      const yearPart = parts[1] || '';
      const monthAbbrs: Record<string, string> = {
        'january': 'jan', 'february': 'feb', 'march': 'mar', 'april': 'apr',
        'may': 'may', 'june': 'jun', 'july': 'jul', 'august': 'aug',
        'september': 'sep', 'october': 'oct', 'november': 'nov', 'december': 'dec',
      };
      const monthNums: Record<string, string> = {
        'jan': '01', 'feb': '02', 'mar': '03', 'apr': '04', 'may': '05', 'jun': '06',
        'jul': '07', 'aug': '08', 'sep': '09', 'oct': '10', 'nov': '11', 'dec': '12',
      };
      const abbr = monthAbbrs[rawMonth] || rawMonth.substring(0, 3);
      const num = monthNums[abbr] || '';

      if (/^\d{4}$/.test(yearPart) && num) {
        // Indexed equality on the canonical monthKey ("YYYY-MM"), which the
        // model hooks maintain and the boot backfill guarantees for old rows.
        // This replaced a set of case-insensitive $regex conditions over the
        // two historical string date formats that forced a collection scan.
        filter.monthKey = `${yearPart}-${num}`;
      } else {
        const sanitized = sanitizeRegexInput(monthStr);
        if (sanitized) {
          filter.month = { $regex: sanitized, $options: 'i' };
        }
      }
    }

    // Year filter — anchored prefix regex on the indexed monthKey
    if (year && /^\d{4}$/.test(year as string) && !filter.monthKey) {
      filter.monthKey = { $regex: `^${year}-` };
    }

    // Get data with pagination
    const skip = calculateSkip(page, limit);
    const sortOrder = order === 'asc' ? 1 : -1;

    const [fuelRecords, total] = await Promise.all([
      FuelRecord.find(filter)
        .sort({ [sort]: sortOrder })
        .skip(skip)
        .limit(limit)
        .lean(),
      FuelRecord.countDocuments(filter),
    ]);

    // Transform _id to id for frontend compatibility
    const transformedRecords = fuelRecords.map((record: any) => ({
      ...record,
      id: record._id,
    }));

    // Attach live edit-lock info so the "Editing: …" badge shows on load.
    await attachLocks('fuel_records', transformedRecords);

    const response = createPaginatedResponse(transformedRecords, page, limit, total);

    res.status(200).json({
      success: true,
      message: 'Fuel records retrieved successfully',
      data: response,
    });
  } catch (error: any) {
    throw error;
  }
};

/**
 * Get single fuel record by ID
 */
export const getFuelRecordById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const fuelRecord = await FuelRecord.findOne({ _id: id, isDeleted: false });

    if (!fuelRecord) {
      throw new ApiError(404, 'Fuel record not found');
    }

    res.status(200).json({
      success: true,
      message: 'Fuel record retrieved successfully',
      data: fuelRecord,
    });
  } catch (error: any) {
    throw error;
  }
};

/**
 * Fuel records for LPO form truck lookup — date window enforced server-side from journey config.
 * Truck match is separator-tolerant (same as general fuel search) so "T123 ABC" finds "T123ABC".
 * Window uses indexed monthKey, not string date $gte (mixed ISO / Excel-style dates).
 *
 * Query `mode=yard`: no month window — return active/queued (and locked pending) only.
 * Dar/Tanga yard in LPO Detail relies on journeyStatus gates, not calendar range.
 */
export const getFuelRecordsForLpoTruckLookup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { truckNo } = req.params;
    const mode = String(req.query.mode || '').toLowerCase();
    const yardMode = mode === 'yard';

    const fuzzyTruck = buildFuzzyRegex(truckNo);
    if (!fuzzyTruck) {
      throw new ApiError(400, 'Invalid truck number format');
    }

    const lookupMonths = await getLpoTruckLookupMonths();
    const dateFrom = computeLpoTruckLookupDateFrom(lookupMonths);
    const monthKeys = computeLpoTruckLookupMonthKeys(lookupMonths);

    const filter: any = {
      truckNo: { $regex: fuzzyTruck, $options: 'i' },
      isDeleted: false,
      isCancelled: { $ne: true },
    };

    if (yardMode) {
      // Active / queued / locked-pending only — no calendar window
      filter.$or = [
        { journeyStatus: { $in: ['active', 'queued'] } },
        { isLocked: true },
        { isPendingGoing: true },
      ];
    } else {
      filter.monthKey = { $in: monthKeys };
    }

    if (req.user?.role === 'driver') {
      filter.truckNo = req.user.username;
    }

    const fuelRecords = await FuelRecord.find(filter)
      .sort({ date: -1 })
      .limit(500)
      .lean();

    const transformedRecords = fuelRecords.map((record: any) => ({
      ...record,
      id: record._id,
    }));

    res.status(200).json({
      success: true,
      message: 'Fuel records retrieved successfully',
      data: transformedRecords,
      meta: {
        lookupMonths,
        dateFrom,
        monthKeys,
        mode: yardMode ? 'yard' : 'lpo',
        dateWindowApplied: !yardMode,
      },
    });
  } catch (error: any) {
    throw error;
  }
};

/**
 * Get fuel records by truck number
 */
export const getFuelRecordsByTruck = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { truckNo } = req.params;

    const sanitizedTruckNo = sanitizeRegexInput(truckNo);
    if (!sanitizedTruckNo) {
      throw new ApiError(400, 'Invalid truck number format');
    }

    const fuelRecords = await FuelRecord.find({
      truckNo: { $regex: sanitizedTruckNo, $options: 'i' },
      isDeleted: false,
    }).sort({ date: -1 });

    res.status(200).json({
      success: true,
      message: 'Fuel records retrieved successfully',
      data: fuelRecords,
    });
  } catch (error: any) {
    throw error;
  }
};

/**
 * Get fuel record by DO number (searches both goingDo and returnDo)
 * Returns the fuel record along with the detected direction
 */
export const getFuelRecordByGoingDO = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { doNumber } = req.params;
    
    // Check for NIL DO - these are expected for Driver Account and CASH entries
    const doNoUpper = (doNumber || '').toString().trim().toUpperCase();
    const isNilDO = doNoUpper === 'NIL' || doNoUpper === '' || doNoUpper === 'N/A';

    // Search by DO number only (DO numbers are unique enough)
    // Note: Removed date filtering because fuel record dates are stored as strings in various formats
    // (e.g., "6-Oct", "2025-10-06") which don't work reliably with $gte string comparison
    
    // Debug: Log what we're searching for
    logger.info(`[Fuel Record Lookup] Searching for DO: ${doNumber}`);

    // A DO *should* be unique to one truck/journey, but imported data can contain
    // the same DO on two trucks by mistake. Use find() (not findOne) so we can SEE
    // every match and report ambiguity to the caller instead of silently picking one.
    // Going is queried first so it remains the preferred direction (back-compat).
    const goingMatches = await FuelRecord.find({
      goingDo: doNumber,
      isDeleted: false,
      isCancelled: { $ne: true },
    }).sort({ createdAt: -1 }); // Most recent first

    const returnMatches = await FuelRecord.find({
      returnDo: doNumber,
      isDeleted: false,
      isCancelled: { $ne: true },
    }).sort({ createdAt: -1 }); // Most recent first

    // Build a de-duplicated, direction-tagged match list (a record could in theory
    // carry the same value in both DO fields — count it once, prefer 'going').
    const seenIds = new Set<string>();
    const matches: { record: any; direction: 'going' | 'returning' }[] = [];
    for (const r of goingMatches) {
      const id = (r._id as any).toString();
      if (!seenIds.has(id)) { seenIds.add(id); matches.push({ record: r, direction: 'going' }); }
    }
    for (const r of returnMatches) {
      const id = (r._id as any).toString();
      if (!seenIds.has(id)) { seenIds.add(id); matches.push({ record: r, direction: 'returning' }); }
    }

    // Primary = first match (most-recent going, else most-recent returning).
    // Preserves the previous single-record behaviour for every existing caller.
    const fuelRecord = matches.length > 0 ? matches[0].record : null;
    const direction: 'going' | 'returning' = matches.length > 0 ? matches[0].direction : 'going';

    if (!fuelRecord) {
      // Debug: Check if record exists but is cancelled or deleted
      const anyRecord = await FuelRecord.findOne({
        $or: [{ goingDo: doNumber }, { returnDo: doNumber }]
      });
      
      if (anyRecord) {
        logger.info(`[Fuel Record Lookup] Record exists for DO ${doNumber} but is ${anyRecord.isCancelled ? 'CANCELLED' : ''} ${anyRecord.isDeleted ? 'DELETED' : ''}`);
      } else {
        logger.info(`[Fuel Record Lookup] No record exists at all for DO: ${doNumber}`);
      }
      
      // Don't log 404 for NIL DOs as they are expected
      if (!isNilDO) {
        logger.info(`Fuel record not found for DO: ${doNumber}`);
      }
      throw new ApiError(404, 'Fuel record not found');
    }
    
    // Debug: Log what we found
    logger.info(`[Fuel Record Lookup] Found record for DO ${doNumber} - Date: ${fuelRecord.date}, Truck: ${fuelRecord.truckNo}, Direction: ${direction}`);

    const isAmbiguous = matches.length > 1;
    if (isAmbiguous) {
      // Dirty data: the same DO is on more than one truck/journey. Surface it loudly
      // in the logs so it can be cleaned (see GET /fuel-records/duplicate-dos).
      logger.warn(
        `[Fuel Record Lookup] AMBIGUOUS DO ${doNumber} matches ${matches.length} records: ` +
        matches.map(m => `${m.record.truckNo}(${m.direction})`).join(', ')
      );
    }

    // Include direction in the response
    const responseData = {
      ...fuelRecord.toObject(),
      detectedDirection: direction
    };

    // When ambiguous, return EVERY match so the caller can let the user pick the
    // correct truck instead of blindly trusting the primary. Single-match lookups
    // still get a one-element array, so callers can treat `matches` uniformly.
    const matchesData = matches.map(m => ({
      ...m.record.toObject(),
      detectedDirection: m.direction,
    }));

    res.status(200).json({
      success: true,
      message: 'Fuel record retrieved successfully',
      data: responseData,
      ambiguous: isAmbiguous,
      matches: matchesData,
    });
  } catch (error: any) {
    throw error;
  }
};

/**
 * Data-integrity report: find every DO number that appears on more than one
 * (non-cancelled, non-deleted) fuel record — i.e. the same DO shared across two
 * trucks/journeys. These are import defects that make DO→truck lookups ambiguous.
 * Returns each offending DO with the records that carry it so they can be cleaned.
 */
export const getDuplicateDONumbers = async (_req: AuthRequest, res: Response): Promise<void> => {
  const duplicates = await FuelRecord.aggregate([
    { $match: { isDeleted: false, isCancelled: { $ne: true } } },
    // Flatten each record into its valid DO values (going + return), dropping NIL/blank.
    {
      $project: {
        truckNo: 1,
        date: 1,
        dos: {
          $filter: {
            input: [
              { do: '$goingDo', direction: 'going' },
              { do: '$returnDo', direction: 'returning' },
            ],
            as: 'd',
            cond: {
              $and: [
                { $ne: ['$$d.do', null] },
                { $ne: [{ $ifNull: ['$$d.do', ''] }, ''] },
                { $ne: [{ $toUpper: { $ifNull: ['$$d.do', ''] } }, 'NIL'] },
                { $ne: [{ $toUpper: { $ifNull: ['$$d.do', ''] } }, 'N/A'] },
              ],
            },
          },
        },
      },
    },
    { $unwind: '$dos' },
    {
      $group: {
        _id: { $toUpper: '$dos.do' },
        records: {
          $push: {
            recordId: '$_id',
            truckNo: '$truckNo',
            direction: '$dos.direction',
            date: '$date',
            do: '$dos.do',
          },
        },
        recordIds: { $addToSet: '$_id' },
      },
    },
    // Keep only DOs spread across more than one distinct record (the real conflict).
    { $match: { $expr: { $gt: [{ $size: '$recordIds' }, 1] } } },
    {
      $project: {
        _id: 0,
        doNo: '$_id',
        count: { $size: '$recordIds' },
        records: 1,
      },
    },
    { $sort: { count: -1, doNo: 1 } },
  ]);

  res.status(200).json({
    success: true,
    message: `Found ${duplicates.length} DO number(s) shared across multiple trucks`,
    count: duplicates.length,
    data: duplicates,
  });
};

/**
 * Create new fuel record
 */
export const createFuelRecord = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const payload = matchedData(req, { locations: ['body'] }) as any;

    // Format truck number to standard format
    if (payload.truckNo) {
      payload.truckNo = formatTruckNumber(payload.truckNo);
    }
    
    // Check if truck already has an active fuel record
    const activeRecord = await FuelRecord.findOne({
      truckNo: payload.truckNo,
      journeyStatus: 'active',
      isDeleted: false,
      isCancelled: { $ne: true },
    });

    if (activeRecord) {
      // Create as QUEUED journey instead of blocking
      const queuedRecords = await FuelRecord.countDocuments({
        truckNo: payload.truckNo,
        journeyStatus: 'queued',
        isDeleted: false,
        isCancelled: { $ne: true },
      });
      
      payload.journeyStatus = 'queued';
      payload.queueOrder = queuedRecords + 1;
      payload.previousJourneyId = activeRecord._id.toString();
      
      logger.info(
        `Creating queued journey for truck ${payload.truckNo} (position: ${queuedRecords + 1}, waiting for: ${activeRecord.goingDo})`
      );
    } else {
      // No active journey - create as active
      payload.journeyStatus = 'active';
      payload.activatedAt = new Date();
      
      logger.info(`Creating active journey for truck ${payload.truckNo}`);
    }

    // Auto-populate month from date if date is provided
    if (payload.date && !payload.month) {
      const date = new Date(payload.date);
      const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 
                          'July', 'August', 'September', 'October', 'November', 'December'];
      payload.month = `${monthNames[date.getMonth()]} ${date.getFullYear()}`;
    }

    // Recalculate balance from persisted fields so create never trusts a
    // client balance that doesn't match the checkpoint amounts being saved.
    // Formula: Balance = (Total + Extra) - (All Checkpoints)
    const checkpointFields = [
      'mmsaYard', 'tangaYard', 'darYard', 'tangaGoing', 'darGoing', 'moroGoing', 'mbeyaGoing',
      'tdmGoing', 'zambiaGoing', 'congoFuel', 'zambiaReturn', 'tundumaReturn',
      'mbeyaReturn', 'moroReturn', 'darReturn', 'tangaReturn',
    ];
    const totalFuel = (payload.totalLts || 0) + (payload.extra || 0);
    const totalCheckpoints = checkpointFields.reduce((sum, field) => {
      return sum + Math.abs(payload[field] || 0);
    }, 0);
    payload.balance = totalFuel - totalCheckpoints;

    const fuelRecord = await FuelRecord.create(payload);

    logger.info(`Fuel record created for truck ${fuelRecord.truckNo} by ${req.user?.username}`);

    await logFuelRecordChange({
      action: 'CREATE',
      resourceId: fuelRecord._id.toString(),
      username: req.user?.username || 'system',
      userId: req.user?.userId,
      ipAddress: req.ip,
      next: snapshotFuelRecord(fuelRecord),
      details: `Created fuel record for truck ${fuelRecord.truckNo} / DO ${fuelRecord.goingDo}` +
        (fuelRecord.from || fuelRecord.to ? ` (${fuelRecord.from || '—'} → ${fuelRecord.to || '—'})` : ''),
      source: 'manual',
      tags: ['create'],
    });

    // Check if configuration is missing and create notification
    if (fuelRecord.isLocked && fuelRecord.pendingConfigReason) {
      const missingFields: ('totalLiters' | 'extraFuel')[] = [];
      
      if (fuelRecord.pendingConfigReason === 'both') {
        missingFields.push('totalLiters', 'extraFuel');
      } else if (fuelRecord.pendingConfigReason === 'missing_total_liters') {
        missingFields.push('totalLiters');
      } else if (fuelRecord.pendingConfigReason === 'missing_extra_fuel') {
        missingFields.push('extraFuel');
      }

      // Extract truck suffix for notification
      const truckSuffix = fuelRecord.truckNo.split(' ').pop() || '';

      await createMissingConfigNotification(
        fuelRecord._id.toString(),
        missingFields,
        {
          doNumber: fuelRecord.goingDo,
          truckNo: fuelRecord.truckNo,
          destination: fuelRecord.to,
          loadingPoint: fuelRecord.from || fuelRecord.start || '',
          truckSuffix,
        },
        req.user?.username || 'system',
        req.user?.role,
        req.user?.userId
      );

      logger.info(`Created notifications for locked fuel record ${fuelRecord._id} - missing: ${missingFields.join(', ')}`);
    }

    // Auto-link any pending yard fuel entries for this truck
    try {
      const { linkPendingYardFuelDirect } = await import('./yardFuelController');
      const linkResult = await linkPendingYardFuelDirect(
        fuelRecord._id.toString(),
        fuelRecord.truckNo,
        fuelRecord.goingDo,
        fuelRecord.date,
        req.user?.username || 'system'
      );

      if (linkResult.linkedCount > 0) {
        logger.info(
          `Auto-linked ${linkResult.linkedCount} pending yard fuel entry(ies) for truck ${fuelRecord.truckNo}`
        );
      }
    } catch (linkError: any) {
      // Don't fail the fuel record creation if linking fails
      logger.warn(`Failed to auto-link pending yard fuel for ${fuelRecord.truckNo}:`, linkError.message);
    }

    res.status(201).json({
      success: true,
      message: fuelRecord.isLocked 
        ? 'Fuel record created but locked - admin notification sent for missing configuration'
        : 'Fuel record created successfully',
      data: fuelRecord,
    });
    emitDataChange('fuel_records', 'create', fuelRecord.toObject(), undefined, undefined, {
      id: req.user?.userId,
      username: req.user?.username,
    });
  } catch (error: any) {
    throw error;
  }
};

/**
 * Update fuel record
 */
export const updateFuelRecord = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const updates = matchedData(req, { locations: ['body'] }) as any;

    // Extract version token and reason — must NOT be written to the DB
    const { clientUpdatedAt, reason: _reason, ...rawUpdates } = updates;

    // Enforce edit lock — the caller must hold a valid lock to update
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');
    await enforceEditLock(FuelRecord, id, username, 'fuel_records');

    // Strip fields the caller’s role is not allowed to write
    const safeUpdates = filterFuelRecordFields(rawUpdates, req.user?.role || 'fuel_order_maker') as any;

    // Auto-populate month from date if date is provided
    if (safeUpdates.date && !safeUpdates.month) {
      const date = new Date(safeUpdates.date);
      const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 
                          'July', 'August', 'September', 'October', 'November', 'December'];
      safeUpdates.month = `${monthNames[date.getMonth()]} ${date.getFullYear()}`;
    }

    // Check if we're filling in missing configuration
    const existingRecord = await FuelRecord.findOne({ _id: id, isDeleted: false });
    if (!existingRecord) {
      throw new ApiError(404, 'Fuel record not found');
    }

    const wasLocked = existingRecord.isLocked;
    const fillingTotalLiters = existingRecord.totalLts === null && safeUpdates.totalLts !== null && safeUpdates.totalLts !== undefined;
    const fillingExtraFuel = existingRecord.extra === null && safeUpdates.extra !== null && safeUpdates.extra !== undefined;

    // Check if any balance-affecting fields are being updated
    const checkpointFields = [
      'mmsaYard', 'tangaYard', 'darYard', 'tangaGoing', 'darGoing', 'moroGoing', 'mbeyaGoing',
      'tdmGoing', 'zambiaGoing', 'congoFuel', 'zambiaReturn', 'tundumaReturn',
      'mbeyaReturn', 'moroReturn', 'darReturn', 'tangaReturn'
    ];
    
    const balanceFieldsUpdated = (
      safeUpdates.totalLts !== undefined ||
      safeUpdates.extra !== undefined ||
      checkpointFields.some(field => safeUpdates[field] !== undefined)
    );

    // Auto-unlock if all required fields are now provided
    if (wasLocked && (fillingTotalLiters || fillingExtraFuel)) {
      const willHaveTotalLts = fillingTotalLiters ? safeUpdates.totalLts : existingRecord.totalLts;
      const willHaveExtra = fillingExtraFuel ? safeUpdates.extra : existingRecord.extra;

      // Unlock if both values are now filled (not null)
      if (willHaveTotalLts !== null && willHaveExtra !== null) {
        safeUpdates.isLocked = false;
        safeUpdates.pendingConfigReason = null;
        logger.info(`Unlocking fuel record ${id} - all required fields now provided`);
      }
    }

    // ALWAYS recalculate balance when any balance-affecting field is updated
    // This ensures balance is correct whether record is locked or unlocked
    if (balanceFieldsUpdated) {
      // Get the final values (use updated values if provided, otherwise existing)
      const finalTotalLts = safeUpdates.totalLts !== undefined ? safeUpdates.totalLts : existingRecord.totalLts;
      const finalExtra = safeUpdates.extra !== undefined ? safeUpdates.extra : existingRecord.extra;
      
      // Get all checkpoint values (updated or existing)
      const getFinalValue = (field: string) => {
        return safeUpdates[field] !== undefined ? safeUpdates[field] : (existingRecord as any)[field];
      };
      
      // Calculate total fuel (handle null values for locked records)
      const totalFuel = (finalTotalLts || 0) + (finalExtra || 0);
      
      // Calculate total checkpoints (all stored as positive values)
      const totalCheckpoints = checkpointFields.reduce((sum, field) => {
        return sum + Math.abs(getFinalValue(field) || 0);
      }, 0);
      
      // Apply formula: Balance = (Total + Extra) - (All Checkpoints)
      safeUpdates.balance = totalFuel - totalCheckpoints;
      
      logger.info(`Recalculating balance for fuel record ${id}: (${finalTotalLts || 0} + ${finalExtra || 0}) - ${totalCheckpoints} = ${safeUpdates.balance}L`);
    }

    // Truck changes must go through queue reassignment (append on new truck / cleanup old truck).
    let truckReassigned = false;
    const incomingTruckRaw = safeUpdates.truckNo;
    if (incomingTruckRaw !== undefined && incomingTruckRaw !== null) {
      const formattedIncoming = formatTruckNumber(String(incomingTruckRaw));
      if (formattedIncoming && formattedIncoming !== formatTruckNumber(existingRecord.truckNo)) {
        delete safeUpdates.truckNo;
        truckReassigned = true;
      } else if (formattedIncoming) {
        safeUpdates.truckNo = formattedIncoming;
      }
    }

    // Field update + optional truck reassignment must commit together (all-or-nothing).
    const session = await mongoose.startSession();
    let fuelRecord: any;
    let reassignAffectedIds: string[] = [];
    try {
      await session.withTransaction(async () => {
        fuelRecord = await FuelRecord.findOneAndUpdate(
          { _id: id, isDeleted: false },
          safeUpdates,
          { new: true, runValidators: true, session }
        );

        if (!fuelRecord) {
          throw new ApiError(404, 'Fuel record not found');
        }

        if (truckReassigned && incomingTruckRaw) {
          const reassign = await reassignJourneyOnTruckChange(
            id,
            String(incomingTruckRaw),
            req.user?.username || 'system',
            { session }
          );
          reassignAffectedIds = reassign.affectedIds || [];
          fuelRecord = await FuelRecord.findById(id).session(session);
          if (!fuelRecord) {
            throw new ApiError(404, 'Fuel record not found after truck reassignment');
          }
        }
      });
    } finally {
      await session.endSession();
    }

    if (!fuelRecord) {
      throw new ApiError(404, 'Fuel record not found');
    }

    logger.info(`Fuel record updated for truck ${fuelRecord.truckNo} by ${req.user?.username}`);

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: fuelRecord._id.toString(),
      username: req.user?.username || 'system',
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existingRecord),
      next: snapshotFuelRecord(fuelRecord),
      source: 'manual',
      tags: truckReassigned ? ['truck-change', 'manual'] : ['manual'],
    });

    // Sync notifications with the record's new state. Runs whenever a locked
    // record is edited so partial fixes downgrade the alert to the remaining
    // issue, and full fixes resolve it.
    if (wasLocked) {
      await syncConfigNotifications(id, req.user?.username || 'admin');
      if (!fuelRecord.isLocked) {
        logger.info(`Fuel record ${id} unlocked and notifications resolved`);
      }
    }

    // If this queued journey's start columns were just filled, the truck has begun
    // it — auto-complete the previous active journey and promote this one (live).
    await checkAndPromoteStartedJourney(fuelRecord, req.user?.username || 'system');

    res.status(200).json({
      success: true,
      message: wasLocked && !fuelRecord.isLocked 
        ? 'Fuel record updated and unlocked successfully'
        : 'Fuel record updated successfully',
      data: fuelRecord,
    });
    const emitIds = new Set<string>([fuelRecord._id.toString(), ...reassignAffectedIds]);
    for (const emitId of emitIds) {
      const fresh = emitId === fuelRecord._id.toString()
        ? fuelRecord
        : await FuelRecord.findById(emitId);
      if (fresh) emitDataChange('fuel_records', 'update', fresh.toObject());
    }
  } catch (error: any) {
    throw error;
  }
};

export const cancelFuelRecord = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const existingRecord = await FuelRecord.findOne({ _id: id, isDeleted: false });
    if (!existingRecord) throw new ApiError(404, 'Fuel record not found');

    if (existingRecord.isCancelled) {
      throw new ApiError(409, 'Fuel record is already cancelled');
    }

    const wasActive = existingRecord.journeyStatus === 'active';
    const wasQueued = existingRecord.journeyStatus === 'queued';
    const wasSuspended = existingRecord.journeyStatus === 'suspended';

    // Cancel flag + complete/promote/renumber must commit together (all-or-nothing).
    const session = await mongoose.startSession();
    let fuelRecord: any;
    let cancelAffectedIds: string[] = [];
    try {
      await session.withTransaction(async () => {
        fuelRecord = await FuelRecord.findOneAndUpdate(
          { _id: id, isDeleted: false, isCancelled: { $ne: true } },
          { isCancelled: true, cancelledAt: new Date(), cancelledBy: username },
          { new: true, runValidators: true, session }
        );

        if (!fuelRecord) throw new ApiError(404, 'Fuel record not found');

        if (wasSuspended) {
          // Already left the live queue at suspend time — just mark cancelled permanently.
          fuelRecord.journeyStatus = 'cancelled';
          fuelRecord.queueOrder = undefined;
          fuelRecord.suspendedFromJourneyStatus = undefined;
          fuelRecord.suspendedFromQueueOrder = undefined;
          fuelRecord.suspendPromotedSuccessorId = undefined;
          await fuelRecord.save({ session });
          cancelAffectedIds = [fuelRecord._id.toString()];
        } else {
          const sideEffects = await afterJourneyCancelled(id, username, {
            session,
            wasActive,
            wasQueued,
          });
          cancelAffectedIds = sideEffects.affectedIds || [];
          fuelRecord = await FuelRecord.findById(id).session(session);
        }
      });
    } finally {
      await session.endSession();
    }

    if (!fuelRecord) throw new ApiError(404, 'Fuel record not found');

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: fuelRecord._id.toString(),
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existingRecord),
      next: snapshotFuelRecord(fuelRecord),
      source: 'manual',
      tags: ['cancel'],
      severity: 'medium',
    });

    logger.info(`Fuel record ${id} cancelled by ${username}`);

    res.status(200).json({
      success: true,
      message: 'Fuel record cancelled successfully',
      data: fuelRecord,
    });
    const emitIds = new Set<string>([fuelRecord._id.toString(), ...cancelAffectedIds]);
    for (const emitId of emitIds) {
      const fresh = emitId === fuelRecord._id.toString()
        ? fuelRecord
        : await FuelRecord.findById(emitId);
      if (fresh) emitDataChange('fuel_records', 'update', fresh.toObject());
    }
  } catch (error: any) {
    throw error;
  }
};

export const completeFuelRecord = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const existingRecord = await FuelRecord.findOne({ _id: id, isDeleted: false });
    if (!existingRecord) throw new ApiError(404, 'Fuel record not found');

    const { record: fuelRecord, affectedIds } = await completeJourneyManually(id, username);
    if (!fuelRecord) throw new ApiError(404, 'Fuel record not found');

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: fuelRecord._id.toString(),
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existingRecord),
      next: snapshotFuelRecord(fuelRecord),
      source: 'manual',
      tags: ['complete-journey'],
      severity: 'medium',
    });

    logger.info(`Fuel record ${id} marked complete by ${username}`);

    res.status(200).json({
      success: true,
      message: 'Journey marked complete successfully',
      data: fuelRecord,
    });

    const emitIds = new Set<string>([fuelRecord._id.toString(), ...affectedIds]);
    for (const emitId of emitIds) {
      const fresh = emitId === fuelRecord._id.toString()
        ? fuelRecord
        : await FuelRecord.findById(emitId);
      if (fresh) emitDataChange('fuel_records', 'update', fresh.toObject());
    }
  } catch (error: any) {
    throw error;
  }
};

export const uncompleteFuelRecord = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const existingRecord = await FuelRecord.findOne({ _id: id, isDeleted: false });
    if (!existingRecord) throw new ApiError(404, 'Fuel record not found');

    const { record: fuelRecord, affectedIds } = await reopenManuallyCompletedJourney(id, username);
    if (!fuelRecord) throw new ApiError(404, 'Fuel record not found');

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: fuelRecord._id.toString(),
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existingRecord),
      next: snapshotFuelRecord(fuelRecord),
      source: 'manual',
      tags: ['uncomplete-journey'],
      severity: 'medium',
    });

    logger.info(`Fuel record ${id} complete undone by ${username}`);

    res.status(200).json({
      success: true,
      message: 'Journey complete undone successfully',
      data: fuelRecord,
    });

    const emitIds = new Set<string>([fuelRecord._id.toString(), ...affectedIds]);
    for (const emitId of emitIds) {
      const fresh = emitId === fuelRecord._id.toString()
        ? fuelRecord
        : await FuelRecord.findById(emitId);
      if (fresh) emitDataChange('fuel_records', 'update', fresh.toObject());
    }
  } catch (error: any) {
    throw error;
  }
};

/**
 * Undo a truck-change snapshot (restore previous truck + checkpoint liters if reset).
 * Body: { snapshotId?: string } — defaults to the latest active snapshot.
 */
export const undoFuelRecordTruckChange = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const existingRecord = await FuelRecord.findOne({ _id: id, isDeleted: false });
    if (!existingRecord) throw new ApiError(404, 'Fuel record not found');

    const snapshotId = req.body?.snapshotId ? String(req.body.snapshotId) : undefined;
    const result = await undoTruckChangeSnapshot(id, username, { snapshotId });

    const undoDetails =
      `Undo truck-change amendment: Truck ${result.previousTruckNo} → ${result.restoredTruckNo}` +
      (result.decision === 'reset' ? ' (checkpoints restored from snapshot)' : ' (checkpoints were maintained)') +
      (result.doNumber ? `; DO ${result.doNumber}` : '') +
      `; snapshot ${result.snapshotId}`;

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: result.fuelRecord._id.toString(),
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existingRecord),
      next: snapshotFuelRecord(result.fuelRecord),
      source: 'manual',
      tags: ['truck-change', 'undo', 'checkpoint', 'undo-truck-change'],
      severity: 'high',
      details: undoDetails,
    });

    // Mirror into Delivery Order audit history so DO Detail → Audit History shows the undo.
    if (result.deliveryOrderId) {
      const changes = [
        {
          field: 'truckNo',
          oldValue: result.previousTruckNo,
          newValue: result.restoredTruckNo,
        },
      ];
      await AuditService.log({
        userId: req.user?.userId,
        username,
        action: 'UPDATE',
        resourceType: 'DeliveryOrder',
        resourceId: result.deliveryOrderId,
        previousValue: {
          doNumber: result.doNumber,
          truckNo: result.previousTruckNo,
          changes,
        },
        newValue: {
          doNumber: result.doNumber,
          truckNo: result.restoredTruckNo,
          changes,
          undoTruckChange: true,
          snapshotId: result.snapshotId,
          fuelRecordId: String(result.fuelRecord._id),
        },
        details: undoDetails,
        ipAddress: req.ip,
        severity: 'high',
        tags: ['truck-change', 'undo', 'undo-truck-change', 'do_amend'],
      });
    }

    res.status(200).json({
      success: true,
      message: `Truck change undone — restored truck ${result.restoredTruckNo}`,
      data: result.fuelRecord,
      snapshotId: result.snapshotId,
      deliveryOrderId: result.deliveryOrderId,
    });

    const emitIds = new Set<string>(result.affectedIds);
    for (const emitId of emitIds) {
      const fresh =
        emitId === result.fuelRecord._id.toString()
          ? result.fuelRecord
          : await FuelRecord.findById(emitId);
      if (fresh) emitDataChange('fuel_records', 'update', fresh.toObject());
    }
    if (result.deliveryOrderId) {
      emitDataChange('delivery_orders', 'update');
    }
  } catch (error: any) {
    throw error;
  }
};

export const uncancelFuelRecord = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const existingRecord = await FuelRecord.findOne({ _id: id, isDeleted: false });
    if (!existingRecord) throw new ApiError(404, 'Fuel record not found');

    if (!existingRecord.isCancelled) {
      throw new ApiError(409, 'Fuel record is not cancelled');
    }

    const { record: fuelRecord, affectedIds } = await restoreJourneyOnFuelRecordUncancel(id, username);

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: fuelRecord._id.toString(),
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existingRecord),
      next: snapshotFuelRecord(fuelRecord),
      source: 'manual',
      tags: ['uncancel'],
      severity: 'medium',
    });

    logger.info(`Fuel record ${id} uncancelled by ${username}`);

    res.status(200).json({
      success: true,
      message: 'Fuel record uncancelled successfully',
      data: fuelRecord,
    });

    const emitIds = new Set<string>([fuelRecord._id.toString(), ...affectedIds]);
    for (const emitId of emitIds) {
      const fresh = emitId === fuelRecord._id.toString()
        ? fuelRecord
        : await FuelRecord.findById(emitId);
      if (fresh) emitDataChange('fuel_records', 'update', fresh.toObject());
    }
  } catch (error: any) {
    throw error;
  }
};

export const suspendFuelRecord = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const existingRecord = await FuelRecord.findOne({ _id: id, isDeleted: false });
    if (!existingRecord) throw new ApiError(404, 'Fuel record not found');

    const { record: fuelRecord, affectedIds } = await suspendJourney(id, username);
    if (!fuelRecord) throw new ApiError(404, 'Fuel record not found');

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: fuelRecord._id.toString(),
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existingRecord),
      next: snapshotFuelRecord(fuelRecord),
      source: 'manual',
      tags: ['suspend-journey'],
      severity: 'medium',
    });

    logger.info(`Fuel record ${id} suspended by ${username}`);

    res.status(200).json({
      success: true,
      message: 'Journey suspended successfully',
      data: fuelRecord,
    });

    const emitIds = new Set<string>([fuelRecord._id.toString(), ...affectedIds]);
    for (const emitId of emitIds) {
      const fresh = emitId === fuelRecord._id.toString()
        ? fuelRecord
        : await FuelRecord.findById(emitId);
      if (fresh) emitDataChange('fuel_records', 'update', fresh.toObject());
    }
  } catch (error: any) {
    throw error;
  }
};

export const unsuspendFuelRecord = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const existingRecord = await FuelRecord.findOne({ _id: id, isDeleted: false });
    if (!existingRecord) throw new ApiError(404, 'Fuel record not found');

    const { record: fuelRecord, affectedIds } = await restoreSuspendedJourney(id, username);
    if (!fuelRecord) throw new ApiError(404, 'Fuel record not found');

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: fuelRecord._id.toString(),
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existingRecord),
      next: snapshotFuelRecord(fuelRecord),
      source: 'manual',
      tags: ['unsuspend-journey'],
      severity: 'medium',
    });

    logger.info(`Fuel record ${id} unsuspended by ${username}`);

    res.status(200).json({
      success: true,
      message: 'Journey unsuspended successfully',
      data: fuelRecord,
    });

    const emitIds = new Set<string>([fuelRecord._id.toString(), ...affectedIds]);
    for (const emitId of emitIds) {
      const fresh = emitId === fuelRecord._id.toString()
        ? fuelRecord
        : await FuelRecord.findById(emitId);
      if (fresh) emitDataChange('fuel_records', 'update', fresh.toObject());
    }
  } catch (error: any) {
    throw error;
  }
};

/**
 * Unlink a wrongly linked EXPORT return DO from a fuel journey.
 * Restores going from/to, deducts outbound liters, clears return checkpoints.
 * Leaves the EXPORT DO intact so it can be linked again from DO Management.
 * Gated by Journey Config `allowUnlinkExportDo`.
 */
export const unlinkExportReturnDo = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    if (!(await getAllowUnlinkExportDo())) {
      throw new ApiError(403, 'Unlink Export DO is disabled in Journey Config');
    }

    const existingRecord = await FuelRecord.findOne({ _id: id, isDeleted: false });
    if (!existingRecord) throw new ApiError(404, 'Fuel record not found');
    if (existingRecord.isCancelled) {
      throw new ApiError(400, 'Cannot unlink export DO from a cancelled fuel record');
    }

    const returnDo = String(existingRecord.returnDo || '').trim();
    if (!returnDo) {
      throw new ApiError(400, 'This fuel record has no linked return DO');
    }
    if (isPendingReturnDo(returnDo) || existingRecord.isPendingReturn === true) {
      throw new ApiError(400, 'Cannot unlink a pending return DO (PR####). Cancel the pending return instead.');
    }

    let revertFrom = existingRecord.originalGoingFrom;
    let revertTo = existingRecord.originalGoingTo;
    if (!revertFrom || !revertTo) {
      const goingDO = await DeliveryOrder.findOne({
        doNumber: existingRecord.goingDo,
        isDeleted: false,
      });
      if (goingDO) {
        revertFrom = goingDO.destination;
        revertTo = goingDO.loadingPoint;
      } else {
        revertFrom = existingRecord.from;
        revertTo = existingRecord.to;
      }
    }

    let exportRouteLiters = resolveStoredOutboundLiters(existingRecord);
    if (typeof existingRecord.outboundLiters !== 'number') {
      const exportDO = await DeliveryOrder.findOne({
        doNumber: returnDo,
        isDeleted: false,
      }).lean();
      if (exportDO) {
        const activeRoutes = await RouteConfig.find({ isActive: true }).lean();
        const exportMatch = matchExportRouteLiters(
          activeRoutes,
          exportDO.loadingPoint || '',
          exportDO.destination || ''
        );
        if (exportMatch.matched) exportRouteLiters = exportMatch.liters;
      }
    }

    const { update, info } = buildExportReturnUnlinkUpdate(existingRecord, {
      revertFrom,
      revertTo,
      exportRouteLiters,
    });

    const fuelRecord = await FuelRecord.findByIdAndUpdate(id, { $set: update }, { new: true });
    if (!fuelRecord) throw new ApiError(404, 'Fuel record not found');

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: fuelRecord._id.toString(),
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existingRecord),
      next: snapshotFuelRecord(fuelRecord),
      source: 'manual',
      tags: ['unlink-export-do', 'return_do_removed'],
      severity: 'medium',
      details: `Unlinked EXPORT DO ${info.removedReturnDo} from fuel record ${id}. Restored going ${info.revertFrom} → ${info.revertTo}. TotalLts ${info.originalTotalLts}L → ${info.newTotalLts}L (deducted ${info.exportRouteLiters}L).`,
    });

    await AuditService.log({
      userId: req.user?.userId,
      username,
      action: 'UPDATE',
      resourceType: 'FuelRecord',
      resourceId: fuelRecord._id.toString(),
      details: `Unlinked EXPORT DO ${info.removedReturnDo} (truck: ${fuelRecord.truckNo}) from fuel record ${id} by ${username}. From/to restored to going journey; deducted ${info.exportRouteLiters}L.`,
      ipAddress: req.ip,
      severity: 'medium',
    }).catch((err: any) => logger.warn(`Failed to write audit for unlink export DO: ${err?.message}`));

    logger.info(
      `Fuel record ${id} EXPORT return DO ${info.removedReturnDo} unlinked by ${username}. From: ${info.revertFrom}, To: ${info.revertTo}. TotalLts: ${info.originalTotalLts}L → ${info.newTotalLts}L`
    );

    emitDataChange('fuel_records', 'update', fuelRecord.toObject());
    emitDataChange('delivery_orders', 'update');

    res.status(200).json({
      success: true,
      message: `Unlinked EXPORT DO ${info.removedReturnDo}. Journey restored to going-only; the DO can be linked again from DO Management.`,
      data: fuelRecord,
    });
  } catch (error: any) {
    throw error;
  }
};

/**
 * Get monthly fuel summary
 */
export const getMonthlyFuelSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { month, year } = req.query;

    const filter: any = { isDeleted: false };
    
    if (month) {
      const sanitized = sanitizeRegexInput(month as string);
      if (sanitized) {
        filter.month = { $regex: sanitized, $options: 'i' };
      }
    }

    const fuelRecords = await FuelRecord.find(filter).lean();

    // Calculate summary
    const summary = {
      totalRecords: fuelRecords.length,
      totalFuel: fuelRecords.reduce((sum, record) => sum + (record.totalLts || 0), 0),
      totalBalance: fuelRecords.reduce((sum, record) => sum + record.balance, 0),
      yardTotals: {
        mmsa: fuelRecords.reduce((sum, record) => sum + (record.mmsaYard || 0), 0),
        tanga: fuelRecords.reduce((sum, record) => sum + (record.tangaYard || 0), 0),
        dar: fuelRecords.reduce((sum, record) => sum + (record.darYard || 0), 0),
      },
    };

    res.status(200).json({
      success: true,
      message: 'Monthly fuel summary retrieved successfully',
      data: summary,
    });
  } catch (error: any) {
    throw error;
  }
};

/**
 * Get comprehensive details for a fuel record including all LPOs, delivery orders, and fuel allocations
 */
export const getFuelRecordDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Get the fuel record
    const fuelRecord = await FuelRecord.findOne({ _id: id, isDeleted: false }).lean();

    if (!fuelRecord) {
      throw new ApiError(404, 'Fuel record not found');
    }

    // Import models we need
    const DeliveryOrder = require('../models').DeliveryOrder;
    const YardFuelDispense = require('../models').YardFuelDispense;
    const DriverAccountEntry = require('../models').DriverAccountEntry;
    const LPOSummary = require('../models').LPOSummary;
    const TangaLPODocument = require('../models').TangaLPODocument;
    const DarLPODocument = require('../models').DarLPODocument;

    // Get the going delivery order
    const goingDO = await DeliveryOrder.findOne({
      doNumber: fuelRecord.goingDo,
      isDeleted: false,
    }).lean();

    // Get the return delivery order (if exists)
    let returnDO = null;
    if (fuelRecord.returnDo) {
      returnDO = await DeliveryOrder.findOne({
        doNumber: fuelRecord.returnDo,
        isDeleted: false,
      }).lean();
    }

    // Get all LPO entries for this truck that are related to this journey
    // Use DO numbers as the primary reference since they are unique per journey
    // A journey has a goingDo (IMPORT) and optionally a returnDo (EXPORT)
    // LPOs are linked to the journey via the doSdo field matching either DO number
    
    const doConditions: any[] = [
      { 'entries.doNo': fuelRecord.goingDo, 'entries.truckNo': fuelRecord.truckNo },
    ];
    if (fuelRecord.returnDo && fuelRecord.returnDo.trim() !== '') {
      doConditions.push({ 'entries.doNo': fuelRecord.returnDo, 'entries.truckNo': fuelRecord.truckNo });
    }

    const lpoEntries = await LPOSummary.aggregate([
      { $match: { isDeleted: false, $or: doConditions } },
      { $unwind: '$entries' },
      { $match: { $or: doConditions } },
      {
        $project: {
          _id: '$entries._id',
          lpoNo: 1,
          date: 1,
          dieselAt: {
            $cond: {
              if: { $gt: [{ $strLenCP: { $ifNull: ['$entries.pickedAtStation', ''] } }, 0] },
              then: '$entries.pickedAtStation',
              else: '$station',
            },
          },
          pickedAtStation: '$entries.pickedAtStation',
          orderStation: '$station',
          doSdo: { $ifNull: ['$entries.doNo', 'PENDING'] },
          truckNo: '$entries.truckNo',
          ltrs: '$entries.liters',
          billedLiters: '$entries.liters',
          dispenseLiters: '$entries.dispenseLiters',
          pricePerLtr: '$entries.rate',
          destinations: { $ifNull: ['$entries.dest', 'PENDING'] },
          isDriverAccount: { $ifNull: ['$entries.isDriverAccount', false] },
          isCancelled: { $ifNull: ['$entries.isCancelled', false] },
          originalLtrs: '$entries.originalLiters',
          goingCheckpoint: '$entries.goingCheckpoint',
          returningCheckpoint: '$entries.returningCheckpoint',
          context: '$entries.context',
        },
      },
      { $sort: { date: 1 } },
    ]);

    // Calculate journey date range for CASH/NIL DO entries
    // Journey starts from fuel record date and ends when balance reaches 0 or the last LPO date
    const journeyStartDate = new Date(fuelRecord.date);
    let journeyEndDate: Date;
    
    // Find the last LPO date to determine journey end
    if (lpoEntries.length > 0) {
      const lastLpoDate = new Date(lpoEntries[lpoEntries.length - 1].date);
      // Add buffer of 7 days after last LPO for any additional CASH entries
      journeyEndDate = new Date(lastLpoDate);
      journeyEndDate.setDate(journeyEndDate.getDate() + 7);
    } else {
      // If no LPOs found, use 60 days from start as maximum journey duration
      journeyEndDate = new Date(journeyStartDate);
      journeyEndDate.setDate(journeyEndDate.getDate() + 60);
    }
    
    // Also fetch CASH mode entries with NIL DO for this truck within the journey date range
    // These are additional fuel entries when:
    // 1. A station is out of fuel and driver gets fuel from another station via cash
    // 2. Driver gets extra fuel due to circumstances (theft, etc.)
    // These entries have doSdo = 'NIL' and destinations = 'NIL'
    // IMPORTANT: exclude yard stations — those are Dar Yard / Tanga Yard, not cash.
    const journeyFromStr = journeyStartDate.toISOString().split('T')[0];
    const journeyToStr   = journeyEndDate.toISOString().split('T')[0];
    const yardStationNames = [YARD_STATION.DAR, YARD_STATION.TANGA, 'DAR YARD', 'TANGA YARD', 'Dar', 'Tanga'];

    const cashLpoEntries = await LPOSummary.aggregate([
      {
        $match: {
          isDeleted: false,
          date: { $gte: journeyFromStr, $lte: journeyToStr },
          station: { $nin: yardStationNames },
          'entries.truckNo': fuelRecord.truckNo,
          $or: [
            { 'entries.doNo': { $in: ['NIL', 'nil', ''] } },
            { 'entries.dest': { $in: ['NIL', 'nil'] } },
          ],
        },
      },
      { $unwind: '$entries' },
      {
        $match: {
          'entries.truckNo': fuelRecord.truckNo,
          $or: [
            { 'entries.doNo': { $in: ['NIL', 'nil', ''] } },
            { 'entries.dest': { $in: ['NIL', 'nil'] } },
          ],
        },
      },
      {
        $project: {
          _id: '$entries._id',
          lpoNo: 1,
          date: 1,
          dieselAt: {
            $cond: {
              if: { $gt: [{ $strLenCP: { $ifNull: ['$entries.pickedAtStation', ''] } }, 0] },
              then: '$entries.pickedAtStation',
              else: '$station',
            },
          },
          pickedAtStation: '$entries.pickedAtStation',
          orderStation: '$station',
          doSdo: { $ifNull: ['$entries.doNo', 'NIL'] },
          truckNo: '$entries.truckNo',
          ltrs: '$entries.liters',
          billedLiters: '$entries.liters',
          dispenseLiters: '$entries.dispenseLiters',
          pricePerLtr: '$entries.rate',
          destinations: { $ifNull: ['$entries.dest', 'NIL'] },
          isDriverAccount: { $ifNull: ['$entries.isDriverAccount', false] },
          isCancelled: { $ifNull: ['$entries.isCancelled', false] },
          originalLtrs: '$entries.originalLiters',
          goingCheckpoint: '$entries.goingCheckpoint',
          returningCheckpoint: '$entries.returningCheckpoint',
          context: '$entries.context',
        },
      },
      { $sort: { date: 1 } },
    ]);

    // Yard LPOSummary rows for this truck in the journey window (or linked to this fuel record).
    // Kept separate from cash so NIL DO yard fills classify as Dar/Tanga Yard.
    const yardLpoEntries = await LPOSummary.aggregate([
      {
        $match: {
          isDeleted: false,
          station: { $in: yardStationNames },
          $or: [
            {
              date: { $gte: journeyFromStr, $lte: journeyToStr },
              'entries.truckNo': fuelRecord.truckNo,
            },
            { 'entries.linkedFuelRecordId': String(id) },
          ],
        },
      },
      { $unwind: '$entries' },
      {
        $match: {
          $or: [
            {
              'entries.truckNo': fuelRecord.truckNo,
              date: { $gte: journeyFromStr, $lte: journeyToStr },
            },
            { 'entries.linkedFuelRecordId': String(id) },
          ],
        },
      },
      {
        $project: {
          _id: '$entries._id',
          lpoNo: 1,
          date: 1,
          dieselAt: {
            $cond: {
              if: { $gt: [{ $strLenCP: { $ifNull: ['$entries.pickedAtStation', ''] } }, 0] },
              then: '$entries.pickedAtStation',
              else: '$station',
            },
          },
          pickedAtStation: '$entries.pickedAtStation',
          orderStation: '$station',
          doSdo: { $ifNull: ['$entries.doNo', 'NIL'] },
          truckNo: '$entries.truckNo',
          ltrs: '$entries.liters',
          billedLiters: '$entries.liters',
          dispenseLiters: '$entries.dispenseLiters',
          pricePerLtr: '$entries.rate',
          destinations: { $ifNull: ['$entries.dest', '-'] },
          isDriverAccount: { $ifNull: ['$entries.isDriverAccount', false] },
          isCancelled: { $ifNull: ['$entries.isCancelled', false] },
          originalLtrs: '$entries.originalLiters',
          goingCheckpoint: '$entries.goingCheckpoint',
          returningCheckpoint: '$entries.returningCheckpoint',
          context: '$entries.context',
          linkedFuelRecordId: '$entries.linkedFuelRecordId',
          source: {
            $cond: {
              if: {
                $regexMatch: {
                  input: { $ifNull: ['$station', ''] },
                  regex: /dar/i,
                },
              },
              then: 'dar',
              else: 'tanga',
            },
          },
        },
      },
      { $sort: { date: 1 } },
    ]);

    // Also fetch Driver Account LPO entries from LPO Summary
    // These are created when driver account entries are added
    const driverAccountLPOs = await LPOSummary.find({
      orderOf: 'DRIVER ACCOUNT',
      'entries.truckNo': fuelRecord.truckNo,
      date: { 
        $gte: journeyStartDate.toISOString().split('T')[0],
        $lte: journeyEndDate.toISOString().split('T')[0]
      },
      isDeleted: false,
    }).sort({ date: 1 }).lean();

    // Convert driver account LPO summaries to LPO entry format
    const driverAccountEntryFormat: any[] = [];
    for (const summary of driverAccountLPOs) {
      for (const entry of summary.entries) {
        if (entry.truckNo === fuelRecord.truckNo) {
          driverAccountEntryFormat.push({
            _id: entry._id,
            lpoNo: summary.lpoNo,
            date: summary.date,
            dieselAt: summary.station,
            doSdo: entry.doNo,  // This will be 'NIL'
            truckNo: entry.truckNo,
            ltrs: entry.liters,
            billedLiters: entry.liters,
            dispenseLiters: (entry as any).dispenseLiters ?? null,
            pricePerLtr: entry.rate,
            destinations: entry.dest,  // This will be 'NIL'
            isDriverAccount: true,
            originalDoNo: entry.originalDoNo,  // The reference DO
            isCancelled: entry.isCancelled ?? false,
            originalLtrs: entry.originalLiters ?? null,
            goingCheckpoint: entry.goingCheckpoint ?? null,
            returningCheckpoint: entry.returningCheckpoint ?? null,
            context: (entry as any).context ?? null,
          });
        }
      }
    }

    // Fetch Tanga depot LPOs for this truck's going/return DO
    const tangaLpoEntries = await TangaLPODocument.aggregate([
      { $match: { isDeleted: false, $or: doConditions } },
      { $unwind: '$entries' },
      { $match: { $or: doConditions } },
      {
        $project: {
          _id: '$entries._id',
          lpoNo: 1,
          date: 1,
          dieselAt: { $literal: 'Tanga' },
          doSdo: { $ifNull: ['$entries.doNo', 'PENDING'] },
          truckNo: '$entries.truckNo',
          ltrs: { $ifNull: ['$entries.dispenseLiters', '$entries.liters'] },
          billedLiters: '$entries.liters',
          dispenseLiters: '$entries.dispenseLiters',
          pricePerLtr: '$entries.rate',
          destinations: { $ifNull: ['$entries.dest', 'PENDING'] },
          isDriverAccount: { $literal: false },
          isCancelled: { $ifNull: ['$entries.isCancelled', false] },
          originalLtrs: '$entries.liters',
          goingCheckpoint: { $literal: null },
          returningCheckpoint: { $literal: null },
          context: '$entries.context',
          linkedFuelRecordId: '$entries.linkedFuelRecordId',
          source: { $literal: 'tanga' },
        },
      },
      { $sort: { date: 1 } },
    ]);

    // Fetch Dar depot LPOs for this truck's going/return DO
    const darLpoEntries = await DarLPODocument.aggregate([
      { $match: { isDeleted: false, $or: doConditions } },
      { $unwind: '$entries' },
      { $match: { $or: doConditions } },
      {
        $project: {
          _id: '$entries._id',
          lpoNo: 1,
          date: 1,
          dieselAt: { $literal: 'Dar' },
          doSdo: { $ifNull: ['$entries.doNo', 'PENDING'] },
          truckNo: '$entries.truckNo',
          ltrs: { $ifNull: ['$entries.dispenseLiters', '$entries.liters'] },
          billedLiters: '$entries.liters',
          dispenseLiters: '$entries.dispenseLiters',
          pricePerLtr: '$entries.rate',
          destinations: { $ifNull: ['$entries.dest', 'PENDING'] },
          isDriverAccount: { $literal: false },
          isCancelled: { $ifNull: ['$entries.isCancelled', false] },
          originalLtrs: '$entries.liters',
          goingCheckpoint: { $literal: null },
          returningCheckpoint: { $literal: null },
          context: '$entries.context',
          linkedFuelRecordId: '$entries.linkedFuelRecordId',
          source: { $literal: 'dar' },
        },
      },
      { $sort: { date: 1 } },
    ]);

    // LPOSummary yard-station entries linked to this journey (by fuel-record id or DO).
    // These are created from LPODetailForm yard mode / unified yard create.
    const fuelRecordIdStr = String(id);
    const yardSummaryDiffEntries = await LPOSummary.aggregate([
      {
        $match: {
          isDeleted: false,
          $or: [
            { station: { $in: ['Tanga Yard', 'Dar Yard', 'TANGA YARD', 'DAR YARD'] } },
            { 'entries.linkedFuelRecordId': fuelRecordIdStr },
          ],
        },
      },
      { $unwind: '$entries' },
      {
        $match: {
          'entries.isCancelled': { $ne: true },
          $or: [
            { 'entries.linkedFuelRecordId': fuelRecordIdStr },
            {
              $and: [
                { 'entries.truckNo': fuelRecord.truckNo },
                {
                  $or: [
                    { 'entries.doNo': fuelRecord.goingDo },
                    ...(fuelRecord.returnDo && fuelRecord.returnDo.trim() !== ''
                      ? [{ 'entries.doNo': fuelRecord.returnDo }]
                      : []),
                  ],
                },
              ],
            },
          ],
        },
      },
      {
        $project: {
          _id: '$entries._id',
          lpoNo: 1,
          date: 1,
          station: 1,
          doNo: '$entries.doNo',
          truckNo: '$entries.truckNo',
          billedLiters: '$entries.liters',
          dispenseLiters: '$entries.dispenseLiters',
          context: '$entries.context',
          linkedFuelRecordId: '$entries.linkedFuelRecordId',
        },
      },
      { $sort: { date: 1 } },
    ]);

    // Also pick up Dar/Tanga legacy docs linked by fuel-record id (may not match DO conditions above)
    const linkedDocMatch = {
      isDeleted: false,
      'entries.linkedFuelRecordId': fuelRecordIdStr,
    };
    const [tangaLinkedExtra, darLinkedExtra] = await Promise.all([
      TangaLPODocument.aggregate([
        { $match: linkedDocMatch },
        { $unwind: '$entries' },
        { $match: { 'entries.linkedFuelRecordId': fuelRecordIdStr, 'entries.isCancelled': { $ne: true } } },
        {
          $project: {
            _id: '$entries._id',
            lpoNo: 1,
            date: 1,
            doNo: '$entries.doNo',
            truckNo: '$entries.truckNo',
            billedLiters: '$entries.liters',
            dispenseLiters: '$entries.dispenseLiters',
            context: '$entries.context',
            linkedFuelRecordId: '$entries.linkedFuelRecordId',
            yard: { $literal: 'Tanga Yard' },
            source: { $literal: 'tanga' },
          },
        },
      ]),
      DarLPODocument.aggregate([
        { $match: linkedDocMatch },
        { $unwind: '$entries' },
        { $match: { 'entries.linkedFuelRecordId': fuelRecordIdStr, 'entries.isCancelled': { $ne: true } } },
        {
          $project: {
            _id: '$entries._id',
            lpoNo: 1,
            date: 1,
            doNo: '$entries.doNo',
            truckNo: '$entries.truckNo',
            billedLiters: '$entries.liters',
            dispenseLiters: '$entries.dispenseLiters',
            context: '$entries.context',
            linkedFuelRecordId: '$entries.linkedFuelRecordId',
            yard: { $literal: 'Dar Yard' },
            source: { $literal: 'dar' },
          },
        },
      ]),
    ]);

    // Combine regular LPO entries with CASH/NIL entries
    const allLpoEntries = [...lpoEntries];

    // Add CASH entries that aren't already included (check by _id to avoid duplicates)
    const existingIds = new Set(lpoEntries.map((e: any) => e._id?.toString()));
    for (const cashEntry of cashLpoEntries) {
      if (!existingIds.has(cashEntry._id?.toString())) {
        allLpoEntries.push(cashEntry);
        existingIds.add(cashEntry._id?.toString());
      }
    }

    // Add yard LPOSummary entries (Dar Yard / Tanga Yard) — not cash
    for (const yardEntry of yardLpoEntries) {
      if (!existingIds.has(yardEntry._id?.toString())) {
        allLpoEntries.push(yardEntry);
        existingIds.add(yardEntry._id?.toString());
      }
    }

    // Add driver account entries (with unique check)
    for (const daEntry of driverAccountEntryFormat) {
      if (!existingIds.has(daEntry._id?.toString())) {
        allLpoEntries.push(daEntry);
        existingIds.add(daEntry._id?.toString());
      }
    }

    // Add Tanga and Dar depot LPO entries (with unique check)
    for (const entry of [...tangaLpoEntries, ...darLpoEntries]) {
      if (!existingIds.has(entry._id?.toString())) {
        allLpoEntries.push(entry);
        existingIds.add(entry._id?.toString());
      }
    }
    
    // Sort combined entries by date
    allLpoEntries.sort((a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime());

    // Since we're using the unique DO numbers to fetch LPOs, all results are already 
    // specific to this journey - no additional date filtering needed
    const filteredLPOs = allLpoEntries;

    // Get yard fuel dispenses for this truck related to this journey
    // Use the same logic - DO numbers are the primary reference
    const yardQueryConditions: any[] = [
      { linkedDONumber: fuelRecord.goingDo },
      { truckNo: fuelRecord.truckNo, linkedFuelRecordId: id }
    ];
    
    if (fuelRecord.returnDo && fuelRecord.returnDo.trim() !== '') {
      yardQueryConditions.push({ linkedDONumber: fuelRecord.returnDo });
    }
    
    const yardDispenses = await YardFuelDispense.find({
      $or: yardQueryConditions,
      isDeleted: false,
    }).sort({ date: 1 }).lean();

    // ── Additional Dispensation (Yard) ──────────────────────────────────────
    // Rows where billed liters ≠ dispense liters (or context explains a yard
    // split), plus legacy freeform YardFuelDispense logs for this journey.
    const additionalSeen = new Set<string>();
    const additionalYardDispensations: any[] = [];

    const pushAdditional = (row: any) => {
      const key = row.id || `${row.kind}|${row.lpoNo}|${row.date}|${row.diff}|${row.context || ''}`;
      if (additionalSeen.has(key)) return;
      additionalSeen.add(key);
      additionalYardDispensations.push(row);
    };

    const yardLabelFromStation = (station: string | null | undefined, source?: string): string => {
      const s = (station || '').toLowerCase();
      if (source === 'dar' || s.includes('dar')) return 'Dar Yard';
      if (source === 'tanga' || s.includes('tanga')) return 'Tanga Yard';
      return station || 'Yard';
    };

    const considerLpoDiff = (raw: any, yardHint?: string, sourceHint?: string) => {
      if (raw.isCancelled) return;
      const billed = Number(
        raw.billedLiters ?? raw.liters ?? raw.originalLtrs ?? 0
      );
      const hasDispenseOverride =
        raw.dispenseLiters != null && raw.dispenseLiters !== undefined && raw.dispenseLiters !== '';
      const dispense = hasDispenseOverride ? Number(raw.dispenseLiters) : billed;
      const diff = +(billed - dispense).toFixed(2);
      const context =
        raw.context != null && String(raw.context).trim() !== ''
          ? String(raw.context).trim()
          : null;
      // Surface when there is a billed≠dispense split, or an explanatory context.
      if (Math.abs(diff) <= 0.001 && !context) return;

      pushAdditional({
        id: raw._id?.toString?.() || raw.id || undefined,
        kind: 'lpo_diff',
        date: raw.date,
        lpoNo: raw.lpoNo,
        yard: yardHint || yardLabelFromStation(raw.station || raw.dieselAt || raw.yard, sourceHint || raw.source),
        doNo: raw.doNo || raw.doSdo || '',
        truckNo: raw.truckNo || fuelRecord.truckNo,
        billedLiters: billed,
        dispenseLiters: dispense,
        diff,
        context,
        source: sourceHint || raw.source || 'summary',
      });
    };

    for (const e of yardSummaryDiffEntries) {
      considerLpoDiff(e, yardLabelFromStation(e.station), 'summary');
    }
    for (const e of [...tangaLpoEntries, ...tangaLinkedExtra]) {
      considerLpoDiff(e, 'Tanga Yard', 'tanga');
    }
    for (const e of [...darLpoEntries, ...darLinkedExtra]) {
      considerLpoDiff(e, 'Dar Yard', 'dar');
    }

    // Legacy freeform yard dispense logs
    for (const d of yardDispenses) {
      pushAdditional({
        id: d._id?.toString?.() || undefined,
        kind: 'legacy_dispense',
        date: d.date,
        lpoNo: null,
        yard: d.yard || 'Yard',
        doNo: d.linkedDONumber || '',
        truckNo: d.truckNo || fuelRecord.truckNo,
        billedLiters: null,
        dispenseLiters: d.liters ?? 0,
        diff: null,
        context: d.notes || null,
        enteredBy: d.enteredBy,
        status: d.status,
        source: 'legacy',
      });
    }

    additionalYardDispensations.sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
    );

    // Sibling journeys for this truck: active + queued (Q1, Q2, …)
    // so inspectors can see what else is lined up for the same truck.
    // Heal legacy cancelled rows still stuck as journeyStatus=queued.
    try {
      await healCancelledQueuedJourneys(fuelRecord.truckNo);
    } catch (healErr: any) {
      logger.warn(
        `healCancelledQueuedJourneys failed for ${fuelRecord.truckNo}: ${healErr?.message || healErr}`
      );
    }

    const currentIdStr = String(fuelRecord._id);
    const siblingRecords = await FuelRecord.find({
      truckNo: fuelRecord.truckNo,
      isDeleted: false,
      isCancelled: { $ne: true },
      journeyStatus: { $in: ['active', 'queued'] },
    })
      .select(
        'truckNo goingDo returnDo from to start date journeyStatus queueOrder balance originalGoingFrom originalGoingTo isPendingGoing isPendingReturn'
      )
      .lean();

    const mapSibling = (r: any) => ({
      id: r._id?.toString?.() || String(r._id),
      truckNo: r.truckNo,
      goingDo: r.goingDo || '',
      returnDo: r.returnDo || '',
      from: r.originalGoingFrom || r.from || '',
      to: r.originalGoingTo || r.to || '',
      start: r.start || '',
      date: r.date || '',
      journeyStatus: r.journeyStatus || 'active',
      queueOrder: r.queueOrder ?? null,
      balance: r.balance ?? 0,
      isPendingGoing: !!r.isPendingGoing,
      isPendingReturn: !!r.isPendingReturn,
      isCurrent: String(r._id) === currentIdStr,
    });

    const activeSibling =
      siblingRecords
        .filter((r: any) => r.journeyStatus === 'active')
        .map(mapSibling)[0] || null;

    const queuedJourneys = siblingRecords
      .filter((r: any) => r.journeyStatus === 'queued')
      .map(mapSibling)
      .sort((a, b) => (a.queueOrder ?? 999) - (b.queueOrder ?? 999));

    // Calculate fuel allocation summary
    const goingFuelAllocations = {
      tangaYard: fuelRecord.tangaYard || 0,
      darYard: fuelRecord.darYard || 0,
      tangaGoing: fuelRecord.tangaGoing || 0,
      darGoing: fuelRecord.darGoing || 0,
      moroGoing: fuelRecord.moroGoing || 0,
      mbeyaGoing: fuelRecord.mbeyaGoing || 0,
      tdmGoing: fuelRecord.tdmGoing || 0,
      zambiaGoing: fuelRecord.zambiaGoing || 0,
      congoFuel: fuelRecord.congoFuel || 0,
    };

    const returnFuelAllocations = {
      zambiaReturn: fuelRecord.zambiaReturn || 0,
      tundumaReturn: fuelRecord.tundumaReturn || 0,
      mbeyaReturn: fuelRecord.mbeyaReturn || 0,
      moroReturn: fuelRecord.moroReturn || 0,
      darReturn: fuelRecord.darReturn || 0,
      tangaReturn: fuelRecord.tangaReturn || 0,
    };

    // Compile comprehensive response
    const details = {
      fuelRecord: {
        ...fuelRecord,
        id: fuelRecord._id,
      },
      journeyInfo: {
        // Going journey info (original if EXPORT changed it)
        goingJourney: {
          from: fuelRecord.originalGoingFrom || fuelRecord.from,
          to: fuelRecord.originalGoingTo || fuelRecord.to,
          doNumber: fuelRecord.goingDo,
          start: fuelRecord.start,
          deliveryOrder: goingDO ? {
            ...goingDO,
            id: goingDO._id,
          } : null,
        },
        // Return journey info (if exists)
        returnJourney: fuelRecord.returnDo ? {
          from: fuelRecord.from, // Current from is the return journey from
          to: fuelRecord.to, // Current to is the return journey to
          doNumber: fuelRecord.returnDo,
          deliveryOrder: returnDO ? {
            ...returnDO,
            id: returnDO._id,
          } : null,
        } : null,
        // Current status
        isOnReturnJourney: !!fuelRecord.returnDo,
        hasDestinationChanged: !!(fuelRecord.originalGoingFrom || fuelRecord.originalGoingTo),
      },
      fuelAllocations: {
        total: fuelRecord.totalLts,
        extra: fuelRecord.extra || 0,
        balance: fuelRecord.balance,
        going: goingFuelAllocations,
        return: returnFuelAllocations,
        totalGoingFuel: Object.values(goingFuelAllocations).reduce((a, b) => a + Math.abs(b), 0),
        totalReturnFuel: Object.values(returnFuelAllocations).reduce((a, b) => a + Math.abs(b), 0),
      },
      lpoEntries: filteredLPOs.map((lpo: any) => {
        // Checkpoint label lookup
        const CHECKPOINT_LABELS: Record<string, string> = {
          DAR_GOING: 'DrG', MORO_GOING: 'MoG', MBEYA_GOING: 'MbG', INFINITY_GOING: 'MbG',
          TDM_GOING: 'TdG', ZAMBIA_GOING: 'ZmG', CONGO_GOING: 'Cng',
          ZAMBIA_RETURNING: 'ZmR', TDM_RETURN: 'TdR', MBEYA_RETURN: 'MbR',
          MORO_RETURN: 'MoR', DAR_RETURN: 'DrR', TANGA_RETURN: 'TnR',
          CONGO_RETURNING: 'Cng', CUSTOM_GOING: 'Cst', CUSTOM_RETURN: 'Cst',
        };
        const stationCheckpointFallback = (station: string, isReturn: boolean): string => {
          const s = (station || '').toUpperCase();
          if (s.startsWith('LAKE') && !s.includes('TUNDUMA')) return isReturn ? 'ZmR' : 'ZmG';
          if (s.includes('TUNDUMA')) return isReturn ? 'TdR' : 'TdG';
          if (s.includes('INFINITY') || s.includes('MBEYA')) return isReturn ? 'MbR' : 'MbG';
          if (s.includes('MOROGORO') || s.includes('KANGE') || s.includes('GBP') || s.includes('GPB')) return isReturn ? 'MoR' : 'MoG';
          if (s.includes('TANGA')) return isReturn ? 'TnR' : 'TnG';
          if (s.includes('DAR') || s === 'CASH') return isReturn ? 'DrR' : 'DrG';
          return '';
        };

        // Determine journey type
        let journeyType: 'going' | 'return' | 'cash' | 'driver_account' | 'related' | 'dar_yard' | 'tanga_yard';
        const isNilDo = !lpo.doSdo || lpo.doSdo === 'NIL' || lpo.doSdo === 'nil' || lpo.doSdo === '';
        const isNilDest = !lpo.destinations || lpo.destinations === 'NIL' || lpo.destinations === 'nil' || lpo.destinations === '';
        const isDriverAccount = lpo.isDriverAccount === true;
        const stationForYard = lpo.orderStation || lpo.dieselAt || '';
        const isDarYard =
          lpo.source === 'dar' || isDarYardStation(stationForYard);
        const isTangaYard =
          lpo.source === 'tanga' || isTangaYardStation(stationForYard);
        const isYard =
          isDarYard || isTangaYard || isYardStation(stationForYard);

        if (isDriverAccount) {
          journeyType = 'driver_account';
        } else if (isYard) {
          // Yard fills (often NIL DO) must not be labeled as cash
          journeyType = isDarYard ? 'dar_yard' : 'tanga_yard';
          if (!lpo.source) {
            lpo.source = isDarYard ? 'dar' : 'tanga';
          }
          if (!lpo.dieselAt || !isYardStation(lpo.dieselAt)) {
            lpo.dieselAt = isDarYard ? YARD_STATION.DAR : YARD_STATION.TANGA;
          }
        } else if (isNilDo || isNilDest) {
          journeyType = 'cash';
        } else if (lpo.doSdo === fuelRecord.goingDo) {
          journeyType = 'going';
        } else if (lpo.doSdo === fuelRecord.returnDo) {
          journeyType = 'return';
        } else {
          journeyType = 'related';
        }
        
        const isReturn = journeyType === 'return';
        const rawCheckpoint = isReturn ? lpo.returningCheckpoint : lpo.goingCheckpoint;
        const checkpoint = rawCheckpoint
          ? (CHECKPOINT_LABELS[rawCheckpoint] || rawCheckpoint)
          : stationCheckpointFallback(lpo.dieselAt, isReturn);

        // Dispense-as: billed liters written differently to the fuel-record yard column.
        const billedLiters = Number(
          lpo.billedLiters != null ? lpo.billedLiters : (lpo.originalLtrs != null && lpo.source ? lpo.originalLtrs : lpo.ltrs) ?? 0
        );
        const hasDispenseOverride =
          lpo.dispenseLiters != null && lpo.dispenseLiters !== undefined && lpo.dispenseLiters !== '';
        const dispenseLiters = hasDispenseOverride ? Number(lpo.dispenseLiters) : billedLiters;
        const dispenseDiff = +(billedLiters - dispenseLiters).toFixed(2);
        const hasDispenseAs = Math.abs(dispenseDiff) > 0.001;

        return {
          ...lpo,
          id: lpo._id,
          journeyType,
          checkpoint,
          isDriverAccount: lpo.isDriverAccount || false,
          originalDoNo: lpo.originalDoNo,  // Reference DO for driver account entries
          billedLiters,
          dispenseLiters: hasDispenseOverride ? dispenseLiters : (lpo.dispenseLiters ?? null),
          dispenseDiff: hasDispenseAs ? dispenseDiff : 0,
          hasDispenseAs,
        };
      }),
      yardDispenses: yardDispenses.map((dispense: any) => ({
        ...dispense,
        id: dispense._id,
      })),
      /** Billed≠dispense yard LPO splits (+ legacy freeform yard logs). */
      additionalYardDispensations,
      /** Same-truck active journey (for queue context) + queued Q1/Q2… journeys. */
      truckQueue: {
        active: activeSibling,
        queued: queuedJourneys,
      },
      summary: {
        totalLPOs: filteredLPOs.length,
        totalYardDispenses: yardDispenses.length,
        totalAdditionalYardDispensations: additionalYardDispensations.length,
        totalQueuedJourneys: queuedJourneys.length,
        totalFuelOrdered: filteredLPOs.reduce((sum: number, lpo: any) => sum + (lpo.ltrs || 0), 0),
        totalYardFuel: yardDispenses.reduce((sum: number, d: any) => sum + (d.liters || 0), 0),
        goingLPOs: filteredLPOs.filter((lpo: any) => lpo.doSdo === fuelRecord.goingDo).length,
        returnLPOs: filteredLPOs.filter((lpo: any) => lpo.doSdo === fuelRecord.returnDo).length,
        cashLPOs: filteredLPOs.filter((lpo: any) => {
          const isNilDo = !lpo.doSdo || lpo.doSdo === 'NIL' || lpo.doSdo === 'nil' || lpo.doSdo === '';
          const stationForYard = lpo.orderStation || lpo.dieselAt || '';
          const isYard =
            lpo.source === 'dar' ||
            lpo.source === 'tanga' ||
            isYardStation(stationForYard);
          return isNilDo && !lpo.isDriverAccount && !isYard;
        }).length,
        driverAccountLPOs: filteredLPOs.filter((lpo: any) => lpo.isDriverAccount === true).length,
        tangaLPOs: filteredLPOs.filter((lpo: any) => {
          const stationForYard = lpo.orderStation || lpo.dieselAt || '';
          return lpo.source === 'tanga' || isTangaYardStation(stationForYard);
        }).length,
        darLPOs: filteredLPOs.filter((lpo: any) => {
          const stationForYard = lpo.orderStation || lpo.dieselAt || '';
          return lpo.source === 'dar' || isDarYardStation(stationForYard);
        }).length,
      },
    };

    res.status(200).json({
      success: true,
      message: 'Fuel record details retrieved successfully',
      data: details,
    });
  } catch (error: any) {
    throw error;
  }
};

/**
 * Create a temporary fuel record with pending going DO (PG####).
 * Body: { truckNo, date? }
 */
export const createPendingGoingDo = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const truckNo = formatTruckNumber(
      String(req.body?.truckNo || matchedData(req, { locations: ['body'] })?.truckNo || '').trim()
    );
    if (!truckNo || truckNo.length < 3) {
      throw new ApiError(400, 'Valid truck number is required');
    }

    const { createPendingGoingFuelRecord } = await import('../services/pendingDoService');
    const { fuelRecord, pendingDo } = await createPendingGoingFuelRecord({
      truckNo,
      date: req.body?.date,
      username,
    });

    await AuditService.log({
      userId: req.user?.userId || 'system',
      username,
      action: 'CREATE',
      resourceType: 'FuelRecord',
      resourceId: fuelRecord._id.toString(),
      newValue: {
        truckNo,
        goingDo: pendingDo,
        pending: true,
        kind: 'going',
        pendingAt: fuelRecord.pendingGoingAt || fuelRecord.createdAt,
      },
      details: `Pending going DO ${pendingDo} assigned to truck ${truckNo}`,
      ipAddress: req.ip,
      severity: 'low',
      tags: ['pending_do', 'going'],
    });

    emitDataChange('fuel_records', 'create');

    res.status(201).json({
      success: true,
      message: `Pending going DO ${pendingDo} created for truck ${truckNo}`,
      data: { fuelRecord, pendingDo, kind: 'going' },
    });
  } catch (error: any) {
    if (error?.statusCode) throw new ApiError(error.statusCode, error.message);
    throw error;
  }
};

/**
 * Attach a pending return DO (PR####) to an existing going fuel record.
 * Body: { truckNo, fuelRecordId? }
 */
export const createPendingReturnDo = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const truckNo = formatTruckNumber(String(req.body?.truckNo || '').trim());
    if (!truckNo || truckNo.length < 3) {
      throw new ApiError(400, 'Valid truck number is required');
    }

    const { createPendingReturnDo: createPendingReturn } = await import('../services/pendingDoService');
    const { fuelRecord, pendingDo } = await createPendingReturn({
      truckNo,
      fuelRecordId: req.body?.fuelRecordId,
      month: typeof req.body?.month === 'string' ? req.body.month.trim() : undefined,
      username,
    });

    await AuditService.log({
      userId: req.user?.userId,
      username,
      action: 'UPDATE',
      resourceType: 'FuelRecord',
      resourceId: String(fuelRecord._id),
      previousValue: { returnDo: null },
      newValue: {
        returnDo: pendingDo,
        kind: 'return',
        pendingAt: fuelRecord.pendingReturnAt,
      },
      details: `Pending return DO ${pendingDo} assigned to truck ${truckNo}`,
      ipAddress: req.ip,
      severity: 'medium',
      tags: ['pending_do', 'return'],
    });

    emitDataChange('fuel_records', 'update');

    res.status(201).json({
      success: true,
      message: `Pending return DO ${pendingDo} created for truck ${truckNo}`,
      data: { fuelRecord, pendingDo, kind: 'return' },
    });
  } catch (error: any) {
    if (error?.statusCode) throw new ApiError(error.statusCode, error.message);
    throw error;
  }
};

/**
 * Update a pending DO journey (PG/PR) — syncs truck/date/route on the fuel record.
 * Body: { truckNo?, date?, from?, to?, start? }
 */
export const updatePendingDo = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const { id } = req.params;
    if (!id) throw new ApiError(400, 'Fuel record id is required');

    const existingPending = await FuelRecord.findOne({ _id: id, isDeleted: false }).lean();

    const { updatePendingDoFuelRecord } = await import('../services/pendingDoService');
    const { fuelRecord } = await updatePendingDoFuelRecord({
      fuelRecordId: id,
      username,
      truckNo: req.body?.truckNo ? formatTruckNumber(String(req.body.truckNo).trim()) : undefined,
      date: req.body?.date,
      from: req.body?.from,
      to: req.body?.to,
      start: req.body?.start,
      trailerNo: req.body?.trailerNo,
    });

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: String(fuelRecord._id),
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existingPending),
      next: snapshotFuelRecord(fuelRecord),
      source: 'pending_do',
      tags: ['pending_do'],
    });

    emitDataChange('fuel_records', 'update');
    emitDataChange('delivery_orders', 'update');

    res.status(200).json({
      success: true,
      message: `Pending DO updated for truck ${fuelRecord.truckNo}`,
      data: { fuelRecord },
    });
  } catch (error: any) {
    if (error?.statusCode) throw new ApiError(error.statusCode, error.message);
    throw error;
  }
};

/**
 * Cancel a pending going (PG####) or pending return (PR####) DO — used from DO Management.
 * Body: { kind: 'going' | 'return' }
 */
export const cancelPendingDo = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const { id } = req.params;
    if (!id) throw new ApiError(400, 'Fuel record id is required');

    const kind = req.body?.kind;
    if (kind !== 'going' && kind !== 'return') {
      throw new ApiError(400, 'kind must be "going" or "return"');
    }

    const existing = await FuelRecord.findOne({ _id: id, isDeleted: false }).lean();
    if (!existing) throw new ApiError(404, 'Fuel record not found');

    const { cancelPendingDo: cancelPending } = await import('../services/pendingDoService');
    const result = await cancelPending({
      fuelRecordId: id,
      kind,
      username,
    });

    await logFuelRecordChange({
      action: 'UPDATE',
      resourceId: String(result.fuelRecord._id),
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
      previous: snapshotFuelRecord(existing),
      next: snapshotFuelRecord(result.fuelRecord),
      source: 'pending_do',
      tags: ['pending_do', 'cancel', kind],
      severity: 'medium',
    });

    emitDataChange('fuel_records', 'update');
    emitDataChange('delivery_orders', 'update');

    const message = result.cancelledWholeRecord
      ? `Pending going DO ${result.pendingDo} cancelled — fuel record cancelled`
      : `Pending return DO ${result.pendingDo} removed — going route restored on fuel record`;

    res.status(200).json({
      success: true,
      message,
      data: result,
    });
  } catch (error: any) {
    if (error?.statusCode) throw new ApiError(error.statusCode, error.message);
    throw error;
  }
};

/** Count trucks/records with pending going and/or return DOs */
export const getPendingDoStats = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { countPendingDos } = await import('../services/pendingDoService');
    const stats = await countPendingDos();
    res.status(200).json({
      success: true,
      message: 'Pending DO stats retrieved',
      data: stats,
    });
  } catch (error: any) {
    throw error;
  }
};

/** List fuel records that still have pending going/return DOs */
export const getPendingDoList = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const kind = (req.query.kind as 'going' | 'return' | 'all' | 'assigned') || 'all';
    const limit = Math.min(parseInt(String(req.query.limit || '100'), 10) || 100, 500);
    const { listPendingDos } = await import('../services/pendingDoService');
    const rows = await listPendingDos({ kind, limit });
    res.status(200).json({
      success: true,
      message: `${rows.length} pending DO record(s)`,
      data: rows,
    });
  } catch (error: any) {
    throw error;
  }
};

/**
 * Manually merge a pending going fuel record with a same-truck real-DO fuel record.
 * Body: { pendingFuelRecordId, sourceFuelRecordId }
 */
export const mergePendingGoingDo = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const username = req.user?.username;
    if (!username) throw new ApiError(401, 'Authentication required');

    const pendingFuelRecordId = String(req.body?.pendingFuelRecordId || '').trim();
    const sourceFuelRecordId = String(req.body?.sourceFuelRecordId || '').trim();
    if (!pendingFuelRecordId || !sourceFuelRecordId) {
      throw new ApiError(400, 'pendingFuelRecordId and sourceFuelRecordId are required');
    }

    const { mergePendingGoingWithSourceFuelRecord } = await import('../services/pendingDoService');
    const result = await mergePendingGoingWithSourceFuelRecord({
      pendingFuelRecordId,
      sourceFuelRecordId,
      username,
      userId: req.user?.userId,
      ipAddress: req.ip,
    });

    emitDataChange('fuel_records', 'update');
    emitDataChange('delivery_orders', 'update');
    emitDataChange('lpo_summaries', 'update');

    res.status(200).json({
      success: true,
      message: `Merged ${result.previousPendingDo} → ${result.realDoNumber}`,
      data: result,
    });
  } catch (error: any) {
    if (error?.statusCode) throw new ApiError(error.statusCode, error.message);
    throw error;
  }
};

/**
 * Queued-journey chains: for every truck that has at least one live queued
 * journey, return its current (active) journey followed by the queued ones in
 * queueOrder, with the going/return delivery orders attached. Read-only.
 */
export const getQueuedJourneyChains = async (req: AuthRequest, res: Response): Promise<void> => {
  const liveBase: Record<string, unknown> = { isDeleted: false, isCancelled: { $ne: true } };
  if (req.user?.role === 'driver') {
    liveBase.truckNo = req.user.username;
  }

  const trucks = (await FuelRecord.distinct('truckNo', { ...liveBase, journeyStatus: 'queued' })) as string[];
  if (trucks.length === 0) {
    res.status(200).json({ success: true, message: 'No queued journeys', data: { chains: [] } });
    return;
  }

  const journeys = await FuelRecord.find({
    ...liveBase,
    truckNo: { $in: trucks },
    journeyStatus: { $in: ['active', 'queued'] },
  })
    .select(
      'date month truckNo goingDo returnDo start from to totalLts extra balance journeyStatus queueOrder ' +
      'activatedAt estimatedStartDate isPendingGoing isPendingReturn isLocked createdAt'
    )
    .sort({ truckNo: 1, queueOrder: 1, createdAt: 1 })
    .limit(5000)
    .lean();

  const doNumbers = new Set<string>();
  for (const j of journeys as any[]) {
    if (j.goingDo) doNumbers.add(j.goingDo);
    if (j.returnDo) doNumbers.add(j.returnDo);
  }

  const dos = doNumbers.size
    ? await DeliveryOrder.find({ doNumber: { $in: [...doNumbers] }, isDeleted: false })
        .select(
          'doNumber date importOrExport doType clientName truckNo trailerNo containerNo borderEntryDRC ' +
          'loadingPoint destination haulier driverName tonnages cargoType status isCancelled invoiceNos createdAt'
        )
        .lean()
    : [];

  const dosByNumber = new Map<string, any[]>();
  for (const d of dos as any[]) {
    const list = dosByNumber.get(d.doNumber) || [];
    list.push(d);
    dosByNumber.set(d.doNumber, list);
  }

  // DO numbers are not guaranteed unique: prefer the DO on the same truck,
  // then the expected direction, then a non-cancelled one.
  const pickDo = (doNumber: string | undefined, truckNo: string, direction: 'IMPORT' | 'EXPORT') => {
    if (!doNumber) return null;
    const candidates = dosByNumber.get(doNumber);
    if (!candidates?.length) return null;
    const score = (d: any) =>
      (d.truckNo === truckNo ? 4 : 0) + (d.importOrExport === direction ? 2 : 0) + (d.isCancelled ? 0 : 1);
    const best = [...candidates].sort((a, b) => score(b) - score(a))[0];
    return { ...best, id: best._id };
  };

  const byTruck = new Map<string, { current: any | null; queued: any[] }>();
  for (const j of journeys as any[]) {
    const entry = byTruck.get(j.truckNo) || { current: null, queued: [] };
    const journey = {
      ...j,
      id: j._id,
      goingDoDetails: pickDo(j.goingDo, j.truckNo, 'IMPORT'),
      returnDoDetails: pickDo(j.returnDo, j.truckNo, 'EXPORT'),
    };
    if (j.journeyStatus === 'active') {
      // One active per truck is the invariant; if violated, keep the newest as current.
      if (!entry.current || new Date(j.createdAt) > new Date(entry.current.createdAt)) {
        if (entry.current) entry.queued.unshift(entry.current);
        entry.current = journey;
      } else {
        entry.queued.unshift(journey);
      }
    } else {
      entry.queued.push(journey);
    }
    byTruck.set(j.truckNo, entry);
  }

  const chains = [...byTruck.entries()]
    .filter(([, c]) => c.queued.some((q) => q.journeyStatus === 'queued'))
    .map(([truckNo, c]) => ({
      truckNo,
      current: c.current,
      queued: c.queued.sort(
        (a, b) => (a.queueOrder ?? 0) - (b.queueOrder ?? 0) ||
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      ),
    }))
    .sort((a, b) => b.queued.length - a.queued.length || a.truckNo.localeCompare(b.truckNo));

  res.status(200).json({
    success: true,
    message: `${chains.length} truck(s) with queued journeys`,
    data: { chains },
  });
};
