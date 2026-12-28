// User Types
export type UserRole = 
  | 'super_admin' 
  | 'admin' 
  | 'manager' 
  | 'super_manager'
  | 'supervisor' 
  | 'clerk' 
  | 'driver' 
  | 'viewer' 
  | 'fuel_order_maker' 
  | 'boss' 
  | 'yard_personnel' 
  | 'fuel_attendant' 
  | 'station_manager' 
  | 'payment_manager'
  | 'dar_yard'
  | 'tanga_yard'
  | 'mmsa_yard'
  | 'import_officer'
  | 'export_officer';

// Audit Log Types
export type AuditAction =
  // ── CRUD ──────────────────────────────────────────────────────────────────
  | 'CREATE'
  | 'UPDATE'
  | 'DELETE'
  | 'RESTORE'
  | 'PERMANENT_DELETE'
  | 'IMPORT'
  // ── AUTH ──────────────────────────────────────────────────────────────────
  | 'LOGIN'
  | 'LOGOUT'
  | 'FAILED_LOGIN'
  | 'PASSWORD_RESET'
  | 'TOKEN_REFRESH'
  | 'SESSION_EXPIRED'
  // ── ACCESS CONTROL (PCI-DSS 10.2.1 / 10.2.3) ─────────────────────────────
  | 'ACCESS_DENIED'          // any 401 / 403 — auto-logged by middleware
  | 'ROLE_CHANGE'            // user role changed by admin
  | 'ACCOUNT_LOCKED'         // brute-force lock
  | 'ACCOUNT_UNLOCKED'       // admin unlock
  | 'LOGIN_BLOCKED'          // login blocked by risk scoring
  | 'ELEVATED_RISK_LOGIN'    // successful login with elevated risk
  // ── DATA ACCESS (Google Cloud "Data Access Logs" equivalent) ──────────────
  | 'VIEW_SENSITIVE_DATA'    // read of sensitive reports / exports / PII
  | 'EXPORT'
  // ── WORKFLOW ──────────────────────────────────────────────────────────────
  | 'APPROVE'
  | 'REJECT'
  // ── SESSION MANAGEMENT ──────────────────────────────────────────────────────
  | 'FORCE_LOGOUT'            // admin or policy forced a user off
  | 'CONCURRENT_SESSION_KILL' // single-session policy kicked existing session
  | 'SESSION_TERMINATED'      // admin terminated a specific session
  | 'SESSION_REVOKED'         // user self-revoked a session
  // ── ACCOUNT ACTIONS ───────────────────────────────────────────────────────
  | 'ACCOUNT_DEACTIVATED'     // admin disabled the account
  | 'ACCOUNT_ACTIVATED'       // admin re-enabled the account
  | 'ACCOUNT_BANNED'          // admin banned the account
  | 'ACCOUNT_UNBANNED'        // admin lifted a ban
  // ── SYSTEM MANAGEMENT ─────────────────────────────────────────────────────
  | 'CONFIG_CHANGE'
  | 'BULK_OPERATION'
  | 'ENABLE_MAINTENANCE'
  | 'DISABLE_MAINTENANCE'
  // ── CHECKPOINTS ───────────────────────────────────────────────────────────
  | 'CREATE_CHECKPOINT'
  | 'UPDATE_CHECKPOINT'
  | 'DELETE_CHECKPOINT'
  | 'REORDER_CHECKPOINTS'
  | 'SEED_CHECKPOINTS'
  // ── AUDIT INTEGRITY ───────────────────────────────────────────────────────
  | 'VERIFY_INTEGRITY'       // when a superadmin runs an integrity check
  // ── LEGACY / MIGRATION ────────────────────────────────────────────────────
  | 'user_migration_executed'
  | 'user_flag_cleared';

export type AuditSeverity = 'low' | 'medium' | 'high' | 'critical';

/** outcome mirrors Azure resultType / AWS CloudTrail errorCode presence */
export type AuditOutcome = 'SUCCESS' | 'FAILURE' | 'PARTIAL';

export interface IAuditLog {
  timestamp: Date;
  userId?: string;
  username: string;
  action: AuditAction;
  resourceType: string;
  resourceId?: string;
  previousValue?: any;
  newValue?: any;
  ipAddress?: string;
  userAgent?: string;
  details?: string;
  severity: AuditSeverity;

  // ── Big-tech integrity & correlation fields ────────────────────────────────
  /** SUCCESS / FAILURE / PARTIAL — like Azure resultType / AWS errorCode presence */
  outcome: AuditOutcome;
  /** UUID piped from x-request-id header — like AWS requestID / Azure correlationId */
  correlationId?: string;
  /** Session ID for session-level correlation */
  sessionId?: string;
  /** True for read-only operations (GET), false for mutations — like AWS CloudTrail readOnly */
  readOnly: boolean;
  /** HTTP status or application error code when outcome=FAILURE */
  errorCode?: string;
  /** Automated risk score 0-100 derived from action, severity, failure pattern */
  riskScore: number;
  /** SHA-256 of immutable log fields — tamper detection (like AWS CloudTrail LFIV) */
  hash?: string;
  /** Hash of the previous log entry — forms a verifiable chain of custody */
  previousHash?: string;
  /** Free-form labels for custom categorisation/filtering */
  tags?: string[];

  createdAt: Date;
}

// Database Metrics Types
export interface IActiveConnection {
  identifier: string; // "username@ip"
  user: string;
  role: string;
  ip: string;
  requestCount: number;
  durationSeconds: number; // seconds since first seen
  activeSince: string;     // ISO timestamp
  lastSeen: string;        // ISO timestamp
}

export interface IDatabaseMetrics {
  connections: {
    current: number;
    available: number;
    totalCreated: number;
  };
  performance: {
    queriesPerSecond: number;
    averageResponseTime: number;
    slowQueries: ISlowQuery[];
    failedQueries: number;
  };
  storage: {
    totalSize: number;
    dataSize: number;
    indexSize: number;
    freeSpace: number;
    growthRate: number;
  };
  collections: ICollectionStats[];
  activeConnections: IActiveConnection[];
}

export interface ISlowQuery {
  query: string;
  collection: string;
  executionTime: number;
  timestamp: Date;
  user?: string;
}

export interface ICollectionStats {
  name: string;
  documentCount: number;
  size: number;
  avgDocSize: number;
  indexes: number;
}

// Notification Settings Types
export interface INotificationSettings {
  emailRecipients: string[];
  alertThresholds: {
    slowQueryMs: number;
    storageWarningMB: number;
    failedLoginAttempts: number;
    cpuWarningPercent: number;
    memoryWarningPercent: number;
  };
  frequency: 'immediate' | 'batched' | 'hourly';
  dailySummary: {
    enabled: boolean;
    sendAt: string;
  };
  weeklyReport: {
    enabled: boolean;
    sendOnDay: string;
  };
}

// Trash/Soft Delete Management Types
export interface ITrashItem {
  id: string;
  type: string;
  deletedBy: string;
  deletedAt: Date;
  data: any;
}

export interface IUser {
  username: string;
  email: string;
  password: string;
  firstName: string;
  lastName: string;
  role: UserRole;
  department?: string;
  station?: string;
  yard?: 'DAR YARD' | 'TANGA YARD' | 'MMSA YARD';
  truckNo?: string;
  currentDO?: string;
  isActive: boolean;
  isBanned?: boolean;
  bannedAt?: Date;
  bannedBy?: string;
  bannedReason?: string;
  lastLogin?: Date;
  mustChangePassword?: boolean;
  passwordResetAt?: Date;
  /** Tokens issued before this moment are rejected */
  passwordChangedAt?: Date;
  /** Tokens issued before this are rejected (forced logout, ban, etc.). */
  sessionsRevokedAt?: Date;
  theme?: 'light' | 'dark';
  refreshToken?: string;
  resetPasswordToken?: string;
  resetPasswordExpires?: Date;
  failedLoginAttempts?: number;
  lockedUntil?: Date;
  passwordHistory?: string[];
  isDeleted: boolean;
  deletedAt?: Date;
  // ── Extended admin-management fields ─────────────────────────────────────
  /** Free-text notes visible only to administrators */
  notes?: string;
  /** Username of the admin who created this account */
  createdBy?: string;
  /** Username of the admin who last modified this account */
  lastModifiedBy?: string;
  /** Timestamp of the most recent admin modification */
  lastModifiedAt?: Date;
  /** When set, the account is automatically deactivated after this date */
  accountExpiresAt?: Date;
  /** True until the user completes their first successful login */
  pendingActivation?: boolean;
  /** When set, the temporary password issued at account creation / admin reset expires at this time */
  tempPasswordExpiresAt?: Date;
  /** Hashed one-time activation token for magic-link onboarding (select: false in schema) */
  activationToken?: string;
  /** When the activation token expires */
  activationTokenExpires?: Date;
  createdAt: Date;
  updatedAt: Date;
}

// Delivery Order Types
export type DOStatus = 'active' | 'cancelled';

export interface IDeliveryOrder {
  sn: number;
  date: string;
  importOrExport: 'IMPORT' | 'EXPORT';
  doType: 'DO' | 'SDO';
  doNumber: string;
  invoiceNos?: string;
  clientName: string;
  truckNo: string;
  trailerNo: string;
  containerNo?: string;
  borderEntryDRC?: string;
  loadingPoint: string;
  destination: string;
  haulier: string;
  driverName?: string;
  tonnages: number;
  ratePerTon: number;
  rate?: string;
  cargoType?: 'loosecargo' | 'container';
  rateType?: 'per_ton' | 'fixed_total';
  totalAmount?: number;
  // Status fields
  status: DOStatus;
  isCancelled: boolean;
  cancelledAt?: Date;
  cancellationReason?: string;
  cancelledBy?: string;
  uncancelledAt?: Date;
  uncancelledBy?: string;
  // Edit history tracking
  editHistory?: IDeliveryOrderEditHistory[];
  lastEditedAt?: Date;
  lastEditedBy?: string;
  /** True when this DO has had a truck-number amend that cascaded to fuel. */
  hasTruckChangeAmendment?: boolean;
  /** Pending DO (PG/PR) this real DO replaced, if any */
  promotedFromPendingDo?: string;
  promotedFromPendingAt?: Date;
  pendingAssignedAt?: Date;
  // Soft delete fields
  isDeleted: boolean;
  deletedAt?: Date;
  editLock?: { lockedBy?: string | null; lockedAt?: Date | null; lockedUntil?: Date | null };
  createdAt: Date;
  updatedAt: Date;
}

// Edit history interface to track changes
export interface IDeliveryOrderEditHistory {
  editedAt: Date;
  editedBy: string;
  changes: {
    field: string;
    oldValue: any;
    newValue: any;
  }[];
  reason?: string;
}

// LPO Entry Types (Summary LPOS)
export interface ILPOEntry {
  sn: number;
  date: string;
  actualDate?: Date;  // Full date with year for proper filtering
  year?: number;      // Calendar year for LPO number scoping
  lpoNo: string;
  dieselAt: string;
  doSdo: string;
  truckNo: string;
  ltrs: number;
  pricePerLtr: number;
  destinations: string;
  // Amendment tracking
  originalLtrs?: number | null;
  amendedAt?: Date | null;
  isDeleted: boolean;
  deletedAt?: Date;
  // Driver Account / Cash fields
  isDriverAccount?: boolean;  // True for driver's account (misuse/theft) or cash entries
  isRefer?: boolean;           // True for refer/partner company truck entries
  referenceDo?: string;       // Reference DO for NIL entries to link to a journey
  paymentMode?: 'STATION' | 'CASH' | 'DRIVER_ACCOUNT' | 'REFER';  // Payment method
  currency?: string;          // Currency for this entry (USD or TZS)
  isCancelled?: boolean;
  cancelledAt?: Date | null;
  editLock?: { lockedBy?: string | null; lockedAt?: Date | null; lockedUntil?: Date | null };
  createdAt: Date;
  updatedAt: Date;
}

// LPO Detail (for LPO documents)
export interface ILPODetail {
  doNo: string;
  truckNo: string;
  liters: number;
  rate: number;
  amount: number;
  dest: string;
  sortOrder?: number;
  // Amendment tracking
  originalLiters?: number | null;
  amendedAt?: Date | null;
  // Cancellation and Driver Account fields
  isCancelled?: boolean;
  isDriverAccount?: boolean;
  cancellationPoint?: CancellationPoint;
  // New: Support both directions for CASH payments (can have one or both)
  goingCheckpoint?: CancellationPoint;
  returningCheckpoint?: CancellationPoint;
  originalDoNo?: string;
  /** Pending DO (PG/PR) this entry used before promotion to a real DO */
  previousPendingDo?: string;
  cancellationReason?: string;
  cancelledAt?: Date;
  // Reference DO for NIL entries to link to a journey
  referenceDo?: string;
  // Refer truck fields (partner/third-party company trucks)
  isRefer?: boolean;
  // Stores actual journey DO for DA entries created from main form
  referenceDoNo?: string;
  // Custom station fields (for unlisted stations like small lake stations in Zambia)
  isCustomStation?: boolean;
  customStationName?: string;
  customGoingCheckpoint?: string;   // Fuel record field for going direction (Custom1)
  customReturnCheckpoint?: string;  // Fuel record field for return direction (Custom2)
  customCountry?: string;           // Country for custom stations (default Zambia)
  // Exact FuelRecord column written when liters were dispensed (incl. CASH/CUSTOM)
  dispensedCheckpoint?: string | null;
  // Optional operator note for this truck order
  context?: string | null;
  // In-place fill-station override (truck stays on this LPO)
  pickedAtStation?: string | null;
  pickedAtAt?: Date | null;
  /**
   * Yard LPO fields (Tanga Yard / Dar Yard stations on LPOSummary).
   * Liters dispensed to FuelRecord.tangaYard / darYard; defaults to `liters`.
   */
  dispenseLiters?: number | null;
  /** Linked FuelRecord _id when yard entry is linked for dispense. */
  linkedFuelRecordId?: string;
}

// Cancellation Point Types
export type CancellationPoint = 
  | 'TANGA_GOING'
  | 'DAR_GOING'
  | 'MORO_GOING'
  | 'MBEYA_GOING'
  | 'INFINITY_GOING'
  | 'TDM_GOING'
  | 'ZAMBIA_GOING'
  | 'CONGO_GOING'
  | 'ZAMBIA_RETURNING'
  | 'TDM_RETURN'
  | 'MBEYA_RETURN'
  | 'MORO_RETURN'
  | 'DAR_RETURN'
  | 'TANGA_RETURN'
  | 'CONGO_RETURNING'
  // Custom station checkpoints (for unlisted stations)
  | 'CUSTOM_GOING'
  | 'CUSTOM_RETURN';

// Cancellation Entry
export interface ICancellationEntry {
  lpoNo: string;
  truckNo: string;
  originalDoNo: string;
  cancellationPoint: CancellationPoint;
  liters: number;
  rate: number;
  reason?: string;
  isDriverAccount: boolean;
  cancelledAt: Date;
  cancelledBy: string;
}

// Payment Mode Types for Driver Account
export type PaymentMode = 'TIGO_LIPA' | 'VODA_LIPA' | 'SELCOM' | 'CASH' | 'STATION';

// Driver Account Entry
export interface IDriverAccountEntry {
  date: string;
  month: string;
  year: number;
  lpoNo: string;
  truckNo: string;
  driverName?: string;
  liters: number;
  rate: number;
  amount: number;
  station: string;
  cancellationPoint?: CancellationPoint;  // Optional - driver account entries don't cancel any LPO
  journeyDirection: 'going' | 'returning';  // Going or returning
  originalDoNo?: string;  // Reference DO (not displayed in exports)
  paymentMode?: PaymentMode;  // Mode of payment
  paybillOrMobile?: string;  // Paybill number or mobile number for mobile payments
  status: 'pending' | 'settled' | 'disputed';
  settledAt?: Date;
  settledBy?: string;
  approvedBy?: string;  // Name of approver for the Driver's Account LPO
  notes?: string;
  createdBy: string;
  // Fields to track LPO creation
  lpoCreated?: boolean;
  lpoSummaryId?: string;
  isDeleted: boolean;
  deletedAt?: Date;
  isCancelled?: boolean;
  cancelledAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// LPO Summary/Document (Sheet in workbook)
export interface ILPOSummary {
  lpoNo: string;
  date: string;
  year: number;
  station: string;
  orderOf: string;
  entries: ILPODetail[];
  total: number;
  // Forwarding tracking - if this LPO was forwarded from another
  forwardedFrom?: {
    lpoId: string;
    lpoNo: string;
    station: string;
  };
  currency?: string;   // Currency for this LPO (USD or TZS)
  createdBy?: string;  // Username of who created this LPO
  approvedBy?: string;  // Name of approver (optional - for any LPO that needs approval signature)
  isCustomStation?: boolean;
  customStationName?: string;
  customGoingCheckpoint?: string;
  customReturnCheckpoint?: string;
  customCountry?: string;
  isDeleted: boolean;
  deletedAt?: Date;
  editLock?: {
    lockedBy: string | null;
    lockedAt: Date | null;
    lockedUntil: Date | null;
  };
  createdAt: Date;
  updatedAt: Date;
}

// LPO Workbook (contains sheets/LPO documents for a year)
export interface ILPOWorkbook {
  year: number;
  name: string;
  isDeleted: boolean;
  deletedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

// Fuel Record Types
export type JourneyStatus = 'queued' | 'active' | 'completed' | 'cancelled' | 'suspended';

export interface IFuelRecord {
  date: string;
  month?: string;
  /** Canonical "YYYY-MM" derived from date/month — indexed for month filtering */
  monthKey?: string;
  truckNo: string;
  goingDo: string;
  returnDo?: string;
  start: string;
  from: string;
  to: string;
  totalLts: number | null;
  extra: number | null;
  // Journey status and queue management
  journeyStatus: JourneyStatus;
  queueOrder?: number;
  activatedAt?: Date;
  completedAt?: Date;
  completedBy?: string;
  manuallyCompleted?: boolean;
  promotedSuccessorId?: string;
  cancelledFromJourneyStatus?: 'active' | 'queued';
  cancelledFromQueueOrder?: number;
  cancelPromotedSuccessorId?: string;
  suspendedFromJourneyStatus?: 'active' | 'queued' | 'completed';
  suspendedFromQueueOrder?: number;
  suspendPromotedSuccessorId?: string;
  suspendedAt?: Date;
  suspendedBy?: string;
  estimatedStartDate?: string;
  previousJourneyId?: string;
  // Lock status for pending configurations
  isLocked?: boolean;
  pendingConfigReason?: 'missing_total_liters' | 'missing_extra_fuel' | 'both' | null;
  mmsaYard?: number;
  tangaYard?: number;
  darYard?: number;
  tangaGoing?: number;
  darGoing?: number;
  moroGoing?: number;
  mbeyaGoing?: number;
  tdmGoing?: number;
  zambiaGoing?: number;
  congoFuel?: number;
  zambiaReturn?: number;
  tundumaReturn?: number;
  mbeyaReturn?: number;
  moroReturn?: number;
  darReturn?: number;
  tangaReturn?: number;
  balance: number;
  // Original going journey locations (stored before EXPORT DO changes them)
  originalGoingFrom?: string;
  originalGoingTo?: string;
  /** EXPORT route liters currently included in totalLts (0 if none matched) */
  outboundLiters?: number;
  /** True while goingDo is a temporary PG#### pending DO */
  isPendingGoing?: boolean;
  /** True while returnDo is a temporary PR#### pending DO */
  isPendingReturn?: boolean;
  pendingGoingAt?: Date;
  pendingReturnAt?: Date;
  previousPendingGoingDo?: string;
  previousPendingGoingAt?: Date;
  previousPendingGoingPromotedAt?: Date;
  previousPendingReturnDo?: string;
  previousPendingReturnAt?: Date;
  previousPendingReturnPromotedAt?: Date;
  // Cancellation fields
  isCancelled?: boolean;
  cancelledAt?: Date;
  cancellationReason?: string;
  cancelledBy?: string;
  uncancelledAt?: Date;
  uncancelledBy?: string;
  isDeleted: boolean;
  deletedAt?: Date;
  /** True when this journey has had at least one non-undone truck change. */
  hasTruckChange?: boolean;
  lastTruckChangeAt?: Date;
  truckChangeSnapshots?: ITruckChangeSnapshot[];
  editLock?: { lockedBy?: string | null; lockedAt?: Date | null; lockedUntil?: Date | null };
  createdAt: Date;
  updatedAt: Date;
}

export interface ITruckChangeSnapshot {
  _id?: any;
  changedAt: Date;
  changedBy: string;
  source: 'do_amend' | 'fuel_record_edit';
  deliveryOrderId?: string;
  doNumber?: string;
  oldTruckNo: string;
  newTruckNo: string;
  decision: 'maintain' | 'reset';
  checkpointsBefore?: Record<string, number>;
  balanceBefore?: number;
  totalLtsBefore?: number | null;
  extraBefore?: number | null;
  journeyBefore?: {
    journeyStatus?: string;
    queueOrder?: number;
    previousJourneyId?: string;
    activatedAt?: Date;
  };
  placement?: string;
  undoneAt?: Date;
  undoneBy?: string;
}

// Yard Fuel Dispensing
export interface IYardFuelDispense {
  date: string;
  truckNo: string;
  liters: number;
  yard: 'DAR YARD' | 'TANGA YARD' | 'MMSA YARD';
  enteredBy: string;
  timestamp: Date;
  notes?: string;
  linkedFuelRecordId?: string;
  linkedDONumber?: string;
  autoLinked?: boolean;
  status: 'pending' | 'linked' | 'manual';
  rejectionReason?: string;
  rejectedBy?: string;
  rejectedAt?: Date;
  rejectionResolved?: boolean;
  rejectionResolvedAt?: Date;
  rejectionResolvedBy?: string;
  isDeleted: boolean;
  deletedAt?: Date;
  history?: Array<{
    action: 'created' | 'updated' | 'rejected' | 're-entered' | 'linked';
    performedBy: string;
    timestamp: Date;
    details?: any;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

// Pagination Types
export interface PaginationQuery {
  page?: number;
  limit?: number;
  sort?: string;
  order?: 'asc' | 'desc';
}

export interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

// API Response Types
export interface ApiResponse<T = any> {
  success: boolean;
  message: string;
  data?: T;
  error?: string;
}

// Authentication Types
export interface LoginRequest {
  username: string;
  password: string;
}

export interface RegisterRequest {
  username: string;
  email: string;
  password: string;
  firstName: string;
  lastName: string;
  role: UserRole;
}

export interface AuthResponse {
  user: Omit<IUser, 'password' | 'refreshToken'>;
  accessToken: string;
  refreshToken: string;
}

export interface JWTPayload {
  userId: string;
  username: string;
  role: UserRole;
  /** RefreshSession id. Absent on tokens issued before per-device sessions. */
  sid?: string;
}

// System Configuration Types
export interface IFuelStation {
  id: string;
  name: string;
  location: string;
  pricePerLiter: number;
  isActive: boolean;
}

export interface IRouteConfig {
  destination: string;
  totalLiters: number;
  isActive: boolean;
}

export interface ITruckBatch {
  truckSuffix: string;
  extraLiters: number;
  truckNumber?: string;
  addedBy: string;
  addedAt: Date;
}

export interface IStandardAllocations {
  tangaYardToDar: number;
  darYardStandard: number;
  darYardKisarawe: number;
  mbeyaGoing: number;
  tundumaReturn: number;
  mbeyaReturn: number;
  moroReturnToMombasa: number;
  tangaReturnToMombasa: number;
}

// ── Tanga Yard LPO ────────────────────────────────────────────────────────────

export interface ITangaLPOEntry {
  _id?: string;
  doNo?: string;
  truckNo: string;
  liters: number;
  rate: number;
  amount: number;
  dest?: string;
  /**
   * Liters actually dispensed to the linked fuel record's yard column.
   * Defaults to `liters` (the full billed amount). Can be overridden per-truck
   * when the journey fuel differs from the billed quantity (e.g. yard reserve
   * top-up that should not count against the journey balance).
   */
  dispenseLiters?: number | null;
  /**
   * Explanation for the diff between billed liters and dispensed liters
   * (e.g. yard reserve top-up). Required on amend when the diff is non-zero.
   */
  context?: string | null;
  sortOrder?: number;
  originalLiters?: number | null;
  amendedAt?: Date | null;
  isCancelled: boolean;
  cancellationReason?: string;
  cancelledAt?: Date;
  linkedFuelRecordId?: string;
  /** Pending DO (PG/PR) this entry used before promotion to a real DO */
  previousPendingDo?: string;
}

export interface ITangaLPODocument {
  _id?: string;
  lpoNo: string;
  date: string;
  year: number;
  entries: ITangaLPOEntry[];
  total: number;
  currency: 'TZS' | 'USD';
  createdBy?: string;
  approvedBy?: string;
  notes?: string;
  isDeleted: boolean;
  deletedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

// ── Dar Yard LPO ──────────────────────────────────────────────────────────────

export interface IDarLPOEntry extends ITangaLPOEntry {}

export interface IDarLPODocument extends Omit<ITangaLPODocument, 'lpoNo'> {
  lpoNo: string; // "DY-YYYY-NNN"
}

export interface ISystemConfig {
  configType: 'fuel_stations' | 'routes' | 'truck_batches' | 'standard_allocations' | 'general';
  fuelStations?: IFuelStation[];
  routes?: IRouteConfig[];
  truckBatches?: {
    batch_100: ITruckBatch[];
    batch_80: ITruckBatch[];
    batch_60: ITruckBatch[];
  };
  standardAllocations?: IStandardAllocations;
  defaultFuelPrice?: number;
  lastUpdatedBy: string;
  isDeleted: boolean;
  deletedAt?: Date;
}
