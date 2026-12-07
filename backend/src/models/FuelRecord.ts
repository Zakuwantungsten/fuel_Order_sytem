import mongoose, { Schema, Document } from 'mongoose';
import { IFuelRecord } from '../types';

export interface IFuelRecordDocument extends IFuelRecord, Document {}

const MONTH_NUMBERS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/**
 * Derive the canonical "YYYY-MM" key for a fuel record. Dates are stored as
 * strings in two historical formats ("2026-01-15" from the UI and "7-Jan-2026"
 * from Excel imports), which forced the month filter in getAllFuelRecords to
 * use unindexable regexes. monthKey gives those queries an indexed equality.
 */
export function computeMonthKey(date?: string | null, month?: string | null): string | null {
  if (date) {
    const iso = date.match(/^(\d{4})-(\d{2})-\d{2}/);
    if (iso) return `${iso[1]}-${iso[2]}`;
    const dmy = date.match(/^\d{1,2}-([A-Za-z]{3,})-(\d{4})$/);
    if (dmy) {
      const num = MONTH_NUMBERS[dmy[1].slice(0, 3).toLowerCase()];
      if (num) return `${dmy[2]}-${num}`;
    }
  }
  if (month) {
    // "February 2026" / "Feb 2026"
    const parts = month.trim().split(/\s+/);
    if (parts.length === 2 && /^\d{4}$/.test(parts[1])) {
      const num = MONTH_NUMBERS[parts[0].slice(0, 3).toLowerCase()];
      if (num) return `${parts[1]}-${num}`;
    }
  }
  return null;
}

const fuelRecordSchema = new Schema<IFuelRecordDocument>(
  {
    date: {
      type: String,
      required: [true, 'Date is required'],
    },
    month: {
      type: String,
      trim: true,
    },
    // Canonical "YYYY-MM" derived from date/month — kept by the save/insertMany
    // hooks below and backfilled at boot (see scripts/backfillFuelMonthKeys.ts).
    monthKey: {
      type: String,
      trim: true,
    },
    truckNo: {
      type: String,
      required: [true, 'Truck number is required'],
      trim: true,
    },
    goingDo: {
      type: String,
      required: [true, 'Going DO is required'],
      trim: true,
    },
    returnDo: {
      type: String,
      trim: true,
    },
    start: {
      type: String,
      required: [true, 'Start location is required'],
      trim: true,
    },
    from: {
      type: String,
      required: [true, 'From location is required'],
      trim: true,
    },
    to: {
      type: String,
      required: [true, 'To location is required'],
      trim: true,
    },
    totalLts: {
      type: Number,
      required: false, // Changed to allow null for pending admin configuration
      min: [0, 'Total liters cannot be negative'],
      default: null,
    },
    extra: {
      type: Number,
      required: false, // Changed to allow null for pending admin configuration
      default: null,
    },
    // Journey status and queue management
    journeyStatus: {
      type: String,
      enum: ['queued', 'active', 'completed', 'cancelled', 'suspended'],
      default: 'active',
      required: true,
    },
    queueOrder: {
      type: Number,
      required: false,
    },
    activatedAt: {
      type: Date,
      required: false,
    },
    completedAt: {
      type: Date,
      required: false,
    },
    completedBy: {
      type: String,
      trim: true,
    },
    /** True when completed via the Mark Complete action (undoable). */
    manuallyCompleted: {
      type: Boolean,
      default: false,
    },
    /** Journey promoted to active when this one was manually completed. */
    promotedSuccessorId: {
      type: String,
      required: false,
    },
    /** Journey status before cancel side-effects (for uncancel queue restore). */
    cancelledFromJourneyStatus: {
      type: String,
      enum: ['active', 'queued'],
      required: false,
    },
    /** Queue slot before a queued journey was cancelled. */
    cancelledFromQueueOrder: {
      type: Number,
      required: false,
    },
    /** Journey promoted when an active journey was cancelled (undo on uncancel). */
    cancelPromotedSuccessorId: {
      type: String,
      required: false,
    },
    /** Journey status before suspend side-effects (for unsuspend restore). */
    suspendedFromJourneyStatus: {
      type: String,
      enum: ['active', 'queued', 'completed'],
      required: false,
    },
    /** Queue slot before a queued journey was suspended. */
    suspendedFromQueueOrder: {
      type: Number,
      required: false,
    },
    /** Journey promoted when an active journey was suspended (undo on unsuspend). */
    suspendPromotedSuccessorId: {
      type: String,
      required: false,
    },
    suspendedAt: {
      type: Date,
      required: false,
    },
    suspendedBy: {
      type: String,
      trim: true,
    },
    estimatedStartDate: {
      type: String,
      required: false,
    },
    previousJourneyId: {
      type: String,
      required: false,
    },
    // Lock status for pending configurations
    isLocked: {
      type: Boolean,
      default: false,
    },
    pendingConfigReason: {
      type: String,
      enum: ['missing_total_liters', 'missing_extra_fuel', 'both', null],
      default: null,
    },
    // Yard allocations
    mmsaYard: {
      type: Number,
      default: 0,
    },
    tangaYard: {
      type: Number,
      default: 0,
    },
    darYard: {
      type: Number,
      default: 0,
    },
    // Going fuel
    tangaGoing: {
      type: Number,
      default: 0,
    },
    darGoing: {
      type: Number,
      default: 0,
    },
    moroGoing: {
      type: Number,
      default: 0,
    },
    mbeyaGoing: {
      type: Number,
      default: 0,
    },
    tdmGoing: {
      type: Number,
      default: 0,
    },
    zambiaGoing: {
      type: Number,
      default: 0,
    },
    congoFuel: {
      type: Number,
      default: 0,
    },
    // Return fuel
    zambiaReturn: {
      type: Number,
      default: 0,
    },
    tundumaReturn: {
      type: Number,
      default: 0,
    },
    mbeyaReturn: {
      type: Number,
      default: 0,
    },
    moroReturn: {
      type: Number,
      default: 0,
    },
    darReturn: {
      type: Number,
      default: 0,
    },
    tangaReturn: {
      type: Number,
      default: 0,
    },
    balance: {
      type: Number,
      required: [true, 'Balance is required'],
    },
    // Original going journey locations (stored before EXPORT DO changes them)
    originalGoingFrom: {
      type: String,
      trim: true,
    },
    originalGoingTo: {
      type: String,
      trim: true,
    },
    // EXPORT (outbound) route liters currently included in totalLts (0 if none matched).
    // No default — missing means legacy record (infer from route when needed).
    outboundLiters: {
      type: Number,
      min: [0, 'Outbound liters cannot be negative'],
      required: false,
    },
    // Temporary pending DO placeholders (PG#### / PR####) before real IMPORT/EXPORT exists
    isPendingGoing: {
      type: Boolean,
      default: false,
    },
    isPendingReturn: {
      type: Boolean,
      default: false,
    },
    /** When current/last pending going DO was assigned */
    pendingGoingAt: {
      type: Date,
    },
    /** When current/last pending return DO was assigned */
    pendingReturnAt: {
      type: Date,
    },
    /** Last promoted pending going ID (kept after real IMPORT replaces PG####) */
    previousPendingGoingDo: {
      type: String,
      trim: true,
    },
    previousPendingGoingAt: {
      type: Date,
    },
    previousPendingGoingPromotedAt: {
      type: Date,
    },
    /** Last promoted pending return ID (kept after real EXPORT replaces PR####) */
    previousPendingReturnDo: {
      type: String,
      trim: true,
    },
    previousPendingReturnAt: {
      type: Date,
    },
    previousPendingReturnPromotedAt: {
      type: Date,
    },
    // Cancellation fields
    isCancelled: {
      type: Boolean,
      default: false,
    },
    cancelledAt: {
      type: Date,
    },
    cancellationReason: {
      type: String,
      trim: true,
    },
    cancelledBy: {
      type: String,
      trim: true,
    },
    uncancelledAt: {
      type: Date,
    },
    uncancelledBy: {
      type: String,
      trim: true,
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
    deletedAt: {
      type: Date,
    },
    /** True when this journey has had at least one non-undone truck change. */
    hasTruckChange: {
      type: Boolean,
      default: false,
    },
    lastTruckChangeAt: {
      type: Date,
    },
    /**
     * Structured history of truck reassignments (DO amend / fuel edit) with
     * checkpoint liters captured so maintain/reset decisions can be audited
     * and undone.
     */
    truckChangeSnapshots: [
      {
        changedAt: { type: Date, required: true },
        changedBy: { type: String, trim: true, required: true },
        source: {
          type: String,
          enum: ['do_amend', 'fuel_record_edit'],
          required: true,
        },
        deliveryOrderId: { type: String, trim: true },
        doNumber: { type: String, trim: true },
        oldTruckNo: { type: String, trim: true, required: true },
        newTruckNo: { type: String, trim: true, required: true },
        decision: {
          type: String,
          enum: ['maintain', 'reset'],
          required: true,
        },
        checkpointsBefore: { type: Schema.Types.Mixed },
        balanceBefore: { type: Number },
        totalLtsBefore: { type: Number },
        extraBefore: { type: Number },
        journeyBefore: {
          journeyStatus: { type: String },
          queueOrder: { type: Number },
          previousJourneyId: { type: String },
          activatedAt: { type: Date },
        },
        placement: { type: String },
        undoneAt: { type: Date },
        undoneBy: { type: String, trim: true },
      },
    ],
    // Edit locks are NOT stored here — they live in the dedicated `EditLock`
    // collection (see services/lockService.ts). The `editLock` field on the
    // response type is populated at read-time via attachLocks().
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: function (_doc: any, ret: any) {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

// Indexes
fuelRecordSchema.index({ truckNo: 1 });
fuelRecordSchema.index({ date: 1 });
fuelRecordSchema.index({ goingDo: 1 });
fuelRecordSchema.index({ returnDo: 1 });
fuelRecordSchema.index({ isDeleted: 1 });
fuelRecordSchema.index({ month: 1 });
fuelRecordSchema.index({ journeyStatus: 1 });

// Compound indexes for common queries
fuelRecordSchema.index({ truckNo: 1, date: -1 });
fuelRecordSchema.index({ date: -1, isDeleted: 1 });
fuelRecordSchema.index({ truckNo: 1, journeyStatus: 1, queueOrder: 1 }); // For queue management
fuelRecordSchema.index({ truckNo: 1, journeyStatus: 1, isDeleted: 1 }); // For finding active/queued journeys
fuelRecordSchema.index({ isPendingGoing: 1, journeyStatus: 1, isDeleted: 1 });
fuelRecordSchema.index({ isPendingReturn: 1, journeyStatus: 1, isDeleted: 1 });
// Index for yard fuel auto-linking queries (optimized for finding active records)
fuelRecordSchema.index({ truckNo: 1, date: -1, isDeleted: 1, isCancelled: 1 });
// Covers the Fuel Records list's default view: month equality + soft-delete flag,
// sorted by date desc
fuelRecordSchema.index({ monthKey: 1, isDeleted: 1, date: -1 });

// Dashboard stats/chart queries filter on isDeleted + isCancelled without truckNo.
// Without these, { isCancelled: { $ne: true } } forces a collection scan since the
// existing compound indexes all start with truckNo and can't be used here.
fuelRecordSchema.index({ isDeleted: 1, isCancelled: 1, date: -1 });        // chart-data date range + recent activity sort
fuelRecordSchema.index({ isDeleted: 1, isCancelled: 1, journeyStatus: 1 }); // active-trips countDocuments
fuelRecordSchema.index({ isDeleted: 1, isCancelled: 1, month: 1 });         // stats month-label filter

// Keep monthKey in sync whenever a record is created or its date/month changes.
fuelRecordSchema.pre('save', function (this: IFuelRecordDocument, next) {
  if (this.isNew || this.isModified('date') || this.isModified('month') || !this.monthKey) {
    const key = computeMonthKey(this.date, this.month);
    if (key) this.monthKey = key;
  }
  next();
});

// findOneAndUpdate / findByIdAndUpdate bypass the save hook — recompute the
// monthKey whenever such an update touches date or month (covers the fuel
// record update endpoint, DO-driven updates, and the Excel import upsert).
fuelRecordSchema.pre('findOneAndUpdate', function (next) {
  const update: any = this.getUpdate();
  if (update && !Array.isArray(update)) {
    const target = update.$set ?? update;
    if (target.date || target.month) {
      const key = computeMonthKey(target.date, target.month);
      if (key) target.monthKey = key;
    }
  }
  next();
});

// updateOne (used by the Excel import upsert) is a separate operation from
// findOneAndUpdate and does NOT trigger the hook above. Mirror the same logic
// so that any updateOne that sets date or month also keeps monthKey in sync.
fuelRecordSchema.pre('updateOne', function (next) {
  const update: any = this.getUpdate();
  if (update && !Array.isArray(update)) {
    const target = update.$set ?? update;
    if (target.date || target.month) {
      const key = computeMonthKey(target.date, target.month);
      if (key) target.monthKey = key;
    }
  }
  next();
});

fuelRecordSchema.pre('insertMany', function (next: (err?: Error) => void, docs: any[]) {
  if (Array.isArray(docs)) {
    for (const doc of docs) {
      if (doc && !doc.monthKey) {
        const key = computeMonthKey(doc.date, doc.month);
        if (key) doc.monthKey = key;
      }
    }
  }
  next();
});

export const FuelRecord = mongoose.model<IFuelRecordDocument>('FuelRecord', fuelRecordSchema);
