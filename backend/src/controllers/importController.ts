/**
 * Excel Import Controller
 *
 * Provides two endpoints consumed by the frontend's Excel Import page:
 *   POST /api/import/preview  – parse the file and return sheet metadata (no DB writes)
 *   POST /api/import/excel    – actually import data into MongoDB
 *
 * File is received as `multipart/form-data` with field name `excelFile`.
 * All parsing logic mirrors the CLI script (src/scripts/importExcelData.ts).
 */

import { Response } from 'express';
import * as XLSX from 'xlsx';
import { FuelRecord, DeliveryOrder, LPOSummary, LPOWorkbook, DarLPODocument } from '../models';
import { TangaLPODocument } from '../models/TangaLPODocument';
import { resolveNextTangaLPONo } from './tangaLPOController';
import { resolveNextDarLPONo } from './darLPOController';
import { computeMonthKey } from '../models/FuelRecord';
import { AuthRequest } from '../middleware/auth';
import logger from '../utils/logger';
import { AuditService } from '../utils/auditService';
import AnomalyDetectionService from '../utils/anomalyDetectionService';
import { emitDataChange, BulkChangeMeta } from '../services/websocket';

// Multer augments Express.Request with `file`; combine types for our handlers
type ImportRequest = AuthRequest & { file?: Express.Multer.File };

// ─── Types ────────────────────────────────────────────────────────────────────

type SheetType = 'fuelRecord' | 'deliveryOrder' | 'lpoEntry' | 'darYardLPO' | 'tangaYardLPO' | 'unknown';

interface ImportResult {
  inserted: number;
  updated: number;
  skipped: number;
  errors: number;
}

interface SheetPreview {
  name: string;
  detectedType: SheetType;
  rowCount: number;
  headers: string[];
}

// ─── Column mappings ─────────────────────────────────────────────────────────

const FUEL_RECORD_COLUMNS: Record<string, string> = {
  date: 'date', month: 'month',
  truck: 'truckNo', 'truck no': 'truckNo', 'truck no.': 'truckNo', 'truck number': 'truckNo',
  truckno: 'truckNo', 'truck #': 'truckNo',
  'going do': 'goingDo', goingdo: 'goingDo', going_do: 'goingDo', do: 'goingDo',
  'return do': 'returnDo', returndo: 'returnDo', return_do: 'returnDo',
  start: 'start', from: 'from', to: 'to',
  'total lts': 'totalLts', 'total liters': 'totalLts', 'total litres': 'totalLts',
  totallts: 'totalLts', extra: 'extra', balance: 'balance',
  status: 'journeyStatus', 'journey status': 'journeyStatus',
  'mmsa yard': 'mmsaYard', mmsayard: 'mmsaYard', mmsa: 'mmsaYard',
  'tanga yard': 'tangaYard', tangayard: 'tangaYard',
  'dar yard': 'darYard', daryard: 'darYard',
  'dar going': 'darGoing', dargoing: 'darGoing',
  'moro going': 'moroGoing', morogoing: 'moroGoing',
  'mbeya going': 'mbeyaGoing', mbeyagoing: 'mbeyaGoing',
  'tdm going': 'tdmGoing', tdmgoing: 'tdmGoing',
  'zambia going': 'zambiaGoing', zambiagoing: 'zambiaGoing',
  'congo fuel': 'congoFuel', congofuel: 'congoFuel', congo: 'congoFuel',
  'zambia return': 'zambiaReturn', zambiareturn: 'zambiaReturn',
  'tunduma return': 'tundumaReturn', tundumareturn: 'tundumaReturn', tunduma: 'tundumaReturn',
  'mbeya return': 'mbeyaReturn', mbeyareturn: 'mbeyaReturn',
  'moro return': 'moroReturn', mororeturn: 'moroReturn',
  'dar return': 'darReturn', darreturn: 'darReturn',
  'tanga return': 'tangaReturn', tangareturn: 'tangaReturn',
};

const DELIVERY_ORDER_COLUMNS: Record<string, string> = {
  sn: 'sn', 's/n': 'sn', serial: 'sn', 'serial number': 'sn', no: 'sn',
  date: 'date',
  // import/export — all variants including CSV "IMPORT OR EXPORT"
  'import/export': 'importOrExport', importexport: 'importOrExport',
  'import or export': 'importOrExport', importorexport: 'importOrExport',
  type: 'doType', 'do type': 'doType', dotype: 'doType',
  // do number — including CSV "D.O No." variants
  'do number': 'doNumber', donumber: 'doNumber', 'do no': 'doNumber', dono: 'doNumber',
  'd.o no.': 'doNumber', 'd.o no': 'doNumber', 'd.o number': 'doNumber',
  invoice: 'invoiceNos', 'invoice nos': 'invoiceNos', invoicenos: 'invoiceNos', 'invoice no': 'invoiceNos',
  client: 'clientName', 'client name': 'clientName', clientname: 'clientName',
  // truck/trailer/container — with and without trailing period
  truck: 'truckNo', 'truck no': 'truckNo', 'truck no.': 'truckNo', truckno: 'truckNo', 'truck number': 'truckNo',
  trailer: 'trailerNo', 'trailer no': 'trailerNo', 'trailer no.': 'trailerNo', trailerno: 'trailerNo',
  container: 'containerNo', 'container no': 'containerNo', 'container no.': 'containerNo', containerno: 'containerNo',
  // border — including full "BORDER ENTRY DRC" from CSV
  border: 'borderEntryDRC', 'border entry': 'borderEntryDRC', 'border entry drc': 'borderEntryDRC',
  'loading point': 'loadingPoint', loadingpoint: 'loadingPoint',
  destination: 'destination', haulier: 'haulier',
  driver: 'driverName', 'driver name': 'driverName', drivername: 'driverName',
  tonnages: 'tonnages', tonnage: 'tonnages',
  'rate per ton': 'ratePerTon', rateperton: 'ratePerTon', 'rate/ton': 'ratePerTon',
  rate: 'rate',
  // explicit total columns (less common, but handle them)
  total: 'totalAmount', 'total amount': 'totalAmount', totalamount: 'totalAmount',
  amount: 'totalAmount', 'total usd': 'totalAmount', totalusd: 'totalAmount',
};

const LPO_COLUMNS: Record<string, string> = {
  sn: 'sn', 's/n': 'sn', 's/no.': 'sn', 's/no': 'sn', serial: 'sn', no: 'sn',
  // date — full and truncated variants
  date: 'date', dat: 'date',
  // LPO number — full and truncated (Excel often cuts off trailing chars)
  'lpo no': 'lpoNo', 'lpo no.': 'lpoNo', lpono: 'lpoNo', lpo: 'lpoNo', 'lpo number': 'lpoNo',
  'lpo n': 'lpoNo', 'lpo n -': 'lpoNo', 'lpo n-': 'lpoNo',
  // diesel station — "Diesel @" is the real-world truncated form
  'diesel at': 'dieselAt', 'diesel @': 'dieselAt', dieselat: 'dieselAt',
  diesel: 'dieselAt', station: 'dieselAt', 'fueling station': 'dieselAt',
  // DO/SDO reference — truncated as "DO/SD" in narrowed columns
  'do/sdo': 'doSdo', 'do/sd': 'doSdo', 'do/s': 'doSdo',
  dosdo: 'doSdo', 'do sdo': 'doSdo', do: 'doSdo',
  // truck number — truncated as "Truck N"
  truck: 'truckNo', 'truck no': 'truckNo', 'truck no.': 'truckNo', truckno: 'truckNo',
  'truck n': 'truckNo', 'truck n.': 'truckNo',
  // liters
  ltrs: 'ltrs', liters: 'ltrs', litres: 'ltrs', quantity: 'ltrs', lts: 'ltrs',
  // price — truncated as "Price per"
  'price per ltr': 'pricePerLtr', 'price per litre': 'pricePerLtr',
  'price per': 'pricePerLtr', priceperltr: 'pricePerLtr',
  'price/ltr': 'pricePerLtr', 'price/l': 'pricePerLtr',
  price: 'pricePerLtr', 'unit price': 'pricePerLtr', rate: 'pricePerLtr',
  // destinations — truncated as "Destinatio"
  destinations: 'destinations', destination: 'destinations',
  destinatio: 'destinations', dest: 'destinations',
  // payment mode
  'payment mode': 'paymentMode', paymentmode: 'paymentMode', payment: 'paymentMode',
  // currency
  currency: 'currency',
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function normalizeKey(raw: string): string {
  return raw.toString().toLowerCase().trim().replace(/\s+/g, ' ');
}

function excelSerialToDateStr(serial: number, overrideYear?: number): string {
  const d = new Date((serial - 25569) * 86400000);
  const day = d.getUTCDate();
  const monthAbbrs = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mon = monthAbbrs[d.getUTCMonth()];
  const yr = overrideYear ?? d.getUTCFullYear();
  return `${day}-${mon}-${yr}`;
}

/**
 * Normalise any date value to ISO "YYYY-MM-DD" format.
 * Handles: Excel serials, "DD-Mon-YYYY", "DD/MM/YYYY", "YYYY-MM-DD", JS Date strings.
 */
function normalizeToISODate(value: unknown, overrideYear?: number): string {
  if (value === null || value === undefined || safeStr(value) === '') return '';

  // Excel serial number  → convert to UTC date
  if (isExcelSerial(value)) {
    const d = new Date(((value as number) - 25569) * 86400000);
    const y = overrideYear ?? d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  const str = String(value).trim();
  if (!str) return '';

  // Already ISO "YYYY-MM-DD" (or longer)
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    const iso = str.substring(0, 10);
    if (overrideYear) return `${overrideYear}-${iso.substring(5)}`;
    return iso;
  }

  const MON_MAP: Record<string, string> = {
    jan:'01',feb:'02',mar:'03',apr:'04',may:'05',jun:'06',
    jul:'07',aug:'08',sep:'09',oct:'10',nov:'11',dec:'12',
  };

  // "DD-Mon-YYYY" or "D-Mon-YYYY"  e.g. "15-Jan-2025"
  const dmy = str.match(/^(\d{1,2})[\/\-\s]([A-Za-z]+)[\/\-\s](\d{4})$/);
  if (dmy) {
    const mon = MON_MAP[dmy[2].toLowerCase().substring(0, 3)];
    if (mon) {
      const y = overrideYear ?? parseInt(dmy[3]);
      return `${y}-${mon}-${dmy[1].padStart(2, '0')}`;
    }
  }

  // "DD-Mon" WITHOUT year (e.g. "01-Oct") — common in LPO sheets where the year
  // is implied by the workbook year parameter or the sheet name month.
  const dmNoYear = str.match(/^(\d{1,2})[\/\-\s]([A-Za-z]{3,})$/);
  if (dmNoYear) {
    const mon = MON_MAP[dmNoYear[2].toLowerCase().substring(0, 3)];
    if (mon) {
      const y = overrideYear ?? new Date().getFullYear();
      return `${y}-${mon}-${dmNoYear[1].padStart(2, '0')}`;
    }
  }

  // "DD.MM.YYYY" or "D.M.YYYY"  (dot-delimited – used by Tanga yard Excel files)
  const dotted = str.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (dotted) {
    const d = parseInt(dotted[1]);
    const m = parseInt(dotted[2]);
    const y = overrideYear ?? parseInt(dotted[3]);
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  // "DD/MM/YYYY" or "D/M/YYYY"  (day-first – common in East Africa)
  const slashed = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (slashed) {
    const d = parseInt(slashed[1]);
    const m = parseInt(slashed[2]);
    const y = overrideYear ?? parseInt(slashed[3]);
    // If first number > 12 it must be the day (DD/MM); otherwise assume DD/MM
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  // Fallback: try native JS Date parser
  const native = new Date(str);
  if (!isNaN(native.getTime())) {
    const y = overrideYear ?? native.getFullYear();
    return `${y}-${String(native.getMonth() + 1).padStart(2, '0')}-${String(native.getDate()).padStart(2, '0')}`;
  }

  return str; // return as-is if nothing worked
}

function isExcelSerial(value: unknown): value is number {
  if (typeof value !== 'number') return false;
  return Number.isInteger(value) && value > 40000 && value < 100000;
}

function safeNum(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || value === '-' || value === 'N/A') return null;
  const n = parseFloat(String(value).replace(/,/g, '').trim());
  return isNaN(n) ? null : n;
}

function safeStr(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function isEmptyRow(row: Record<string, unknown>): boolean {
  return Object.values(row).every(v => v === null || v === undefined || safeStr(v) === '');
}

const MONTH_NAMES = /^(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|jun(e)?|jul(y)?|aug(ust)?|sep(tember)?|oct(ober)?|nov(ember)?|dec(ember)?)(\s+\d{4})?$/i;

function monthFromSheetName(sheetName: string): number | null {
  const abbr: Record<string, number> = {
    jan: 1, january: 1, feb: 2, february: 2, fab: 2, mar: 3, march: 3,
    apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
    aug: 8, august: 8, sep: 9, september: 9, oct: 10, october: 10,
    nov: 11, november: 11, dec: 12, december: 12,
  };
  const key = sheetName.trim().toLowerCase().replace(/\s+\d{4}$/, '').trim();
  return abbr[key] ?? null;
}

function detectSheetType(sheetName: string, headers: string[]): SheetType {
  const name = sheetName.toLowerCase().replace(/[\s_-]/g, '');
  const headerStr = headers.map(normalizeKey).join(' ');

  // ── Header-based detection FIRST (most reliable) ──────────────────────────
  // Headers unambiguously identify the collection regardless of sheet name.
  // This handles DO/LPO/FuelRecord workbooks where each sheet is named after a month.

  // Tanga Yard fuel log: DATE | TRUCK/ENTITY | LITERS | RATE | TOTAL
  // Must be checked before darYardLPO because "liters" alone could be ambiguous.
  if (/truck\/entity/.test(headerStr)) {
    return 'tangaYardLPO';
  }

  // Dar Yard fuel log: DATE | VEHICLE NUMBER | LTRS OUT | LTRS IN | LTRS BALANCE
  // Must be checked before the fuelRecord month-name fallback because sheets are
  // named JAN/FEB/… which would otherwise match MONTH_NAMES → fuelRecord.
  if (/vehicle number/.test(headerStr) && /ltrs out/.test(headerStr)) {
    return 'darYardLPO';
  }

  if (/going do|return do|dar going|mbeya going|tanga return|mbeya return/.test(headerStr)) {
    return 'fuelRecord';
  }
  if (/d\.o no|do no\b|do number|donumber|haulier|loading point|import or export/.test(headerStr)) {
    return 'deliveryOrder';
  }
  // Dar Yard LPO document: LPO NO | DATE | TRUCK NO | LTRS | STATION (no price columns)
  // Must be checked before the generic lpoEntry rule because "LPO NO" would otherwise match "lpo n".
  if (/\blpo no\b/.test(headerStr) && /\bstation\b/.test(headerStr) && /\bltrs\b/.test(headerStr) && !/diesel @|diesel at|price per|price\/l/.test(headerStr)) {
    return 'darYardLPO';
  }

  // LPO detection: match both full and truncated header variants
  // "lpo n" covers: "lpo no", "lpo number", "lpo n -", "lpo n."
  // "diesel" covers: "diesel at", "diesel @", "diesel"
  // "price per" covers: "price per ltr", "price per", "price/ltr", "price/l"
  if (/lpo n|diesel @|diesel at|price per|price\/l/.test(headerStr)) {
    return 'lpoEntry';
  }

  // ── Sheet-name-based detection (fallback when headers are not decisive) ────
  // Month-named sheets without distinctive headers default to fuelRecord
  // (the classic use case: one sheet per month for fuel journeys).
  if (MONTH_NAMES.test(sheetName.trim())) return 'fuelRecord';
  if (/fuel|record|journey|fuelrecord/.test(name)) return 'fuelRecord';
  if (/delivery.*order|do.*report|order.*report/.test(name)) return 'deliveryOrder';
  if (/lpo/.test(name)) return 'lpoEntry';

  return 'unknown';
}

// ─── Row mappers ──────────────────────────────────────────────────────────────

const FUEL_NUMERIC_FIELDS = new Set([
  'totalLts', 'extra', 'balance',
  'mmsaYard', 'tangaYard', 'darYard',
  'darGoing', 'moroGoing', 'mbeyaGoing', 'tdmGoing', 'zambiaGoing', 'congoFuel',
  'zambiaReturn', 'tundumaReturn', 'mbeyaReturn', 'moroReturn', 'darReturn', 'tangaReturn',
]);

function mapToFuelRecord(row: Record<string, unknown>, year?: number, sheetMonth?: number): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    journeyStatus: 'completed', isDeleted: false, isCancelled: false, isLocked: false,
    mmsaYard: 0, tangaYard: 0, darYard: 0,
    darGoing: 0, moroGoing: 0, mbeyaGoing: 0, tdmGoing: 0, zambiaGoing: 0, congoFuel: 0,
    zambiaReturn: 0, tundumaReturn: 0, mbeyaReturn: 0, moroReturn: 0, darReturn: 0, tangaReturn: 0,
    balance: 0,
  };

  for (const [rawKey, value] of Object.entries(row)) {
    if (value === null || value === undefined || safeStr(value) === '') continue;
    const field = FUEL_RECORD_COLUMNS[normalizeKey(rawKey)];
    if (!field) continue;

    if (field === 'date') {
      doc[field] = normalizeToISODate(value, year); // store as YYYY-MM-DD
    } else if (FUEL_NUMERIC_FIELDS.has(field)) {
      const n = safeNum(value);
      if (n !== null) doc[field] = n;
    } else {
      doc[field] = safeStr(value);
    }
  }

  // If date is still an Excel serial after the loop (shouldn't happen, but safety net)
  if (isExcelSerial(doc.date)) {
    doc.date = normalizeToISODate(doc.date as number, year);
  }

  if (sheetMonth) {
    const monthAbbr = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][sheetMonth - 1];
    // Always set the month abbreviation if not already present
    if (!doc.month) doc.month = monthAbbr;
    // If date somehow ended up as a bare day number, build a proper ISO date
    if (doc.date && /^\d{1,2}$/.test(String(doc.date).trim())) {
      const day = String(doc.date).padStart(2, '0');
      const mon = String(sheetMonth).padStart(2, '0');
      const yr = year ?? new Date().getFullYear();
      doc.date = `${yr}-${mon}-${day}`;
    }
  }

  // updateOne bypasses the pre('findOneAndUpdate') hook, so compute monthKey here
  // to ensure imported records are visible in the month-filtered Fuel Records tab.
  const mk = computeMonthKey(doc.date as string, doc.month as string);
  if (mk) doc.monthKey = mk;

  return doc;
}

function mapToDeliveryOrder(row: Record<string, unknown>): Record<string, unknown> {
  const doc: Record<string, unknown> = { isDeleted: false, importOrExport: 'IMPORT', doType: 'DO' };

  for (const [rawKey, value] of Object.entries(row)) {
    if (value === null || value === undefined || safeStr(value) === '') continue;
    const field = DELIVERY_ORDER_COLUMNS[normalizeKey(rawKey)];
    if (!field) continue;

    if (['sn', 'tonnages', 'ratePerTon', 'totalAmount'].includes(field)) {
      const n = safeNum(value);
      if (n !== null) doc[field] = n;
    } else if (field === 'date') {
      doc[field] = normalizeToISODate(value); // store as YYYY-MM-DD
    } else {
      doc[field] = safeStr(value);
    }
  }

  if (doc.importOrExport) {
    const s = String(doc.importOrExport).toUpperCase();
    doc.importOrExport = s === 'EXPORT' ? 'EXPORT' : 'IMPORT';
  }

  if (doc.doType) {
    doc.doType = String(doc.doType).toUpperCase() === 'SDO' ? 'SDO' : 'DO';
  }

  // ── Rate-type detection ──────────────────────────────────────────────────────
  // Two billing models exist:
  //   per_ton    – TONNAGES × RATE PER TON = totalAmount
  //   fixed_total – a single agreed amount (stored in ratePerTon per model convention)
  //
  // Detection rules (in priority order):
  //   1. tonnages > 0  AND  ratePerTon > 0  →  per_ton
  //   2. tonnages > 0  AND  ratePerTon = 0  AND  rate-string numeric  →  per_ton (RATE col used as rate)
  //   3. ratePerTon > 0  AND  tonnages = 0                            →  fixed_total
  //   4. rate-string numeric  AND  tonnages = 0                       →  fixed_total (RATE col = total)
  //   5. explicit totalAmount column present without rate fields       →  fixed_total
  //   6. fallback                                                      →  per_ton with zeros
  // ────────────────────────────────────────────────────────────────────────────
  const tons    = typeof doc.tonnages    === 'number' ? (doc.tonnages    as number) : 0;
  const ratePT  = typeof doc.ratePerTon  === 'number' ? (doc.ratePerTon  as number) : 0;
  const explicit = typeof doc.totalAmount === 'number' ? (doc.totalAmount as number) : 0;
  // Strip currency symbols / commas from the RATE string column to get a numeric value
  const rateNumeric = parseFloat(String(doc.rate ?? '').replace(/[^0-9.]/g, '')) || 0;

  if (tons > 0 && ratePT > 0) {
    // Classic per-ton billing
    doc.rateType    = 'per_ton';
    doc.tonnages    = tons;
    doc.totalAmount = explicit > 0 ? explicit : tons * ratePT;
  } else if (tons > 0 && ratePT === 0 && rateNumeric > 0) {
    // Tonnages present + value in RATE (not RATE PER TON) col → per-ton rate
    doc.rateType    = 'per_ton';
    doc.ratePerTon  = rateNumeric;
    doc.tonnages    = tons;
    doc.totalAmount = explicit > 0 ? explicit : tons * rateNumeric;
  } else if (ratePT > 0) {
    // No tonnages, RATE PER TON col holds the flat total
    doc.rateType    = 'fixed_total';
    doc.tonnages    = 0;
    doc.totalAmount = explicit > 0 ? explicit : ratePT;
    // ratePerTon already set — model stores fixed total in ratePerTon field
  } else if (rateNumeric > 0) {
    // No tonnages, RATE string col holds the flat total
    doc.rateType    = 'fixed_total';
    doc.ratePerTon  = rateNumeric;
    doc.tonnages    = 0;
    doc.totalAmount = explicit > 0 ? explicit : rateNumeric;
  } else if (explicit > 0) {
    // Explicit TOTAL AMOUNT column only — fixed total
    doc.rateType    = 'fixed_total';
    doc.ratePerTon  = explicit;
    doc.tonnages    = 0;
    doc.totalAmount = explicit;
  } else {
    // No financial data at all — default to per_ton with zeros
    doc.rateType    = 'per_ton';
    doc.tonnages    = tons;
    doc.ratePerTon  = ratePT;
    doc.totalAmount = 0;
  }

  return doc;
}

function mapToLPOEntry(
  row: Record<string, unknown>,
  year?: number,
  sheetMonth?: number,
): Record<string, unknown> {
  const doc: Record<string, unknown> = { isDeleted: false };

  for (const [rawKey, value] of Object.entries(row)) {
    if (value === null || value === undefined || safeStr(value) === '') continue;
    const field = LPO_COLUMNS[normalizeKey(rawKey)];
    if (!field) continue;

    if (['sn', 'ltrs', 'pricePerLtr'].includes(field)) {
      const n = safeNum(value);
      if (n !== null) doc[field] = n;
    } else if (field === 'date') {
      doc[field] = normalizeToISODate(value, year); // pass year so "01-Oct" → "2025-10-01"
    } else {
      doc[field] = safeStr(value);
    }
  }

  // ── Infer date from sheetMonth + year when column was absent / unparseable ──
  if ((!doc.date || doc.date === '') && sheetMonth && year) {
    doc.date = `${year}-${String(sheetMonth).padStart(2, '0')}-01`;
  }

  // ── Set year explicitly to match unique key (lpoNo + year + truckNo) ─────────
  if (year) {
    doc.year = year;
  } else if (typeof doc.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(doc.date)) {
    doc.year = parseInt(doc.date.substring(0, 4), 10);
  }

  // ── Infer paymentMode from dieselAt when no explicit Payment Mode column ────
  // Real-world LPO sheets use the station name or the word "CASH" in Diesel @.
  if (!doc.paymentMode) {
    const station = String(doc.dieselAt ?? '').toUpperCase().trim();
    if (station === 'CASH') {
      doc.paymentMode = 'CASH';
    } else if (station.includes('DRIVER')) {
      doc.paymentMode = 'DRIVER_ACCOUNT';
    } else {
      doc.paymentMode = 'STATION';
    }
  } else {
    const pm = String(doc.paymentMode).toUpperCase().replace(/\s+/g, '_');
    doc.paymentMode = ['STATION', 'CASH', 'DRIVER_ACCOUNT'].includes(pm) ? pm : 'STATION';
  }

  // ── Infer currency from pricePerLtr when no explicit Currency column ─────────
  // Zambia stations (USD): price ~1–5 $/ltr. Tanzania (TZS): price ~2000–4000 TZS/ltr.
  if (!doc.currency) {
    const p = typeof doc.pricePerLtr === 'number' ? doc.pricePerLtr : 0;
    doc.currency = p > 50 ? 'TZS' : 'USD';
  } else {
    const cur = String(doc.currency).toUpperCase().trim();
    doc.currency = ['USD', 'TZS'].includes(cur) ? cur : 'TZS';
  }

  return doc;
}

// ─── Importers ────────────────────────────────────────────────────────────────

async function importFuelRecords(
  rows: Record<string, unknown>[],
  dryRun: boolean,
  year?: number,
  sheetMonth?: number,
): Promise<ImportResult> {
  const result: ImportResult = { inserted: 0, updated: 0, skipped: 0, errors: 0 };
  let lastKnownDate: unknown = null;

  for (const row of rows) {
    if (isEmptyRow(row)) continue;

    const rawDateVal = row['Date'] ?? row['date'] ?? row['DATE'];
    if (rawDateVal !== null && rawDateVal !== undefined) {
      lastKnownDate = rawDateVal;
    } else if (lastKnownDate !== null) {
      row['Date'] = lastKnownDate;
    }

    const doc = mapToFuelRecord(row, year, sheetMonth);

    // If date is still empty but year is known, fall back to Jan 1 of that year so
    // the record is not silently dropped — the user can correct exact dates later.
    if (!doc.date && year) {
      doc.date = `${year}-01-01`;
    }

    if (!doc.truckNo || !doc.date || !doc.goingDo) { result.skipped++; continue; }
    if (!doc.start) doc.start = 'DSM';
    if (!doc.from) doc.from = doc.start;
    if (!doc.to) doc.to = 'UNKNOWN';

    const filter = { truckNo: doc.truckNo, goingDo: doc.goingDo };

    try {
      if (dryRun) {
        const exists = await FuelRecord.exists(filter);
        exists ? result.updated++ : result.inserted++;
        continue;
      }
      // Always upsert — insert new, overwrite existing
      const res = await FuelRecord.updateOne(filter, { $set: doc }, { upsert: true });
      res.upsertedCount ? result.inserted++ : result.updated++;
    } catch (err: unknown) {
      logger.error(`[ImportCtrl][FuelRecord] ${(err as Error).message}`);
      result.errors++;
    }
  }
  return result;
}

async function importDeliveryOrders(
  rows: Record<string, unknown>[],
  dryRun: boolean,
): Promise<ImportResult> {
  const result: ImportResult = { inserted: 0, updated: 0, skipped: 0, errors: 0 };

  for (const row of rows) {
    if (isEmptyRow(row)) continue;
    const doc = mapToDeliveryOrder(row);
    if (!doc.doNumber) { result.skipped++; continue; }
    if (!doc.truckNo) doc.truckNo = 'UNKNOWN';
    if (!doc.clientName) doc.clientName = 'UNKNOWN';
    if (!doc.trailerNo) doc.trailerNo = 'UNKNOWN';
    if (!doc.loadingPoint) doc.loadingPoint = 'DSM';
    if (!doc.destination) doc.destination = 'UNKNOWN';
    if (!doc.date) doc.date = new Date().toISOString().split('T')[0];

    if (doc.year === undefined && typeof doc.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(doc.date)) {
      doc.year = parseInt(doc.date.substring(0, 4), 10);
    }

    const filter = { doNumber: doc.doNumber };

    try {
      if (dryRun) {
        const exists = await DeliveryOrder.exists(filter);
        exists ? result.updated++ : result.inserted++;
        continue;
      }
      // Always upsert — insert new, overwrite existing
      const res = await DeliveryOrder.updateOne(filter, { $set: doc }, { upsert: true });
      res.upsertedCount ? result.inserted++ : result.updated++;
    } catch (err: unknown) {
      logger.error(`[ImportCtrl][DeliveryOrder] ${(err as Error).message}`);
      result.errors++;
    }
  }
  return result;
}

async function importLPOEntries(
  rows: Record<string, unknown>[],
  dryRun: boolean,
  year?: number,
  sheetMonth?: number,
): Promise<ImportResult> {
  const result: ImportResult = { inserted: 0, updated: 0, skipped: 0, errors: 0 };

  for (const row of rows) {
    if (isEmptyRow(row)) continue;
    const doc = mapToLPOEntry(row, year, sheetMonth);
    if (!doc.lpoNo) { result.skipped++; continue; }

    // Defaults
    const ltrs = (doc.ltrs as number) ?? 0;
    const rate = (doc.pricePerLtr as number) ?? 0;
    const truckNo = ((doc.truckNo as string) || 'UNKNOWN').trim();
    const station = ((doc.dieselAt as string) || 'UNKNOWN').trim();
    const doNo = (doc.doSdo as string) || 'PENDING';
    const dest = (doc.destinations as string) || 'PENDING';
    const date = (doc.date as string) || new Date().toISOString().split('T')[0];
    const docYear = (doc.year as number) || parseInt(date.substring(0, 4), 10);
    const currency = (doc.currency as string) || 'TZS';

    const entryDoc: any = {
      doNo: doNo === 'CANCELLED' ? 'IMPORTED' : doNo,
      truckNo,
      liters: ltrs,
      rate,
      amount: ltrs * rate,
      dest,
      isCancelled: doNo === 'CANCELLED',
      isDriverAccount: (doc.paymentMode as string) === 'DRIVER_ACCOUNT',
      isRefer: false,
    };

    try {
      if (dryRun) {
        const hasEntry = await LPOSummary.exists({
          lpoNo: doc.lpoNo,
          isDeleted: false,
          'entries.truckNo': truckNo,
        });
        hasEntry ? result.updated++ : result.inserted++;
        continue;
      }

      // Try updating an existing entry for this truck within the LPO
      const updateRes = await LPOSummary.updateOne(
        { lpoNo: doc.lpoNo, isDeleted: false, 'entries.truckNo': truckNo },
        {
          $set: {
            'entries.$.liters': ltrs,
            'entries.$.rate': rate,
            'entries.$.amount': ltrs * rate,
            'entries.$.dest': dest,
            'entries.$.doNo': entryDoc.doNo,
            'entries.$.isCancelled': entryDoc.isCancelled,
            'entries.$.isDriverAccount': entryDoc.isDriverAccount,
          },
        }
      );

      if (updateRes.matchedCount > 0) {
        // Recalculate total on the parent LPO
        const lpo = await LPOSummary.findOne({ lpoNo: doc.lpoNo, isDeleted: false });
        if (lpo) {
          lpo.total = (lpo.entries as any[]).reduce((s, e) => s + (e.amount || 0), 0);
          await lpo.save();
        }
        result.updated++;
      } else {
        const existingLpo = await LPOSummary.findOne({ lpoNo: doc.lpoNo, isDeleted: false });
        if (existingLpo) {
          // LPO exists but truckNo entry is new — push it
          (existingLpo.entries as any[]).push(entryDoc);
          existingLpo.total = (existingLpo.entries as any[]).reduce((s, e) => s + (e.amount || 0), 0);
          await existingLpo.save();
          result.inserted++;
        } else {
          // Brand new LPO — create the summary document
          await LPOSummary.create({
            lpoNo: doc.lpoNo,
            date,
            year: docYear,
            station,
            orderOf: 'TAHMEED',
            entries: [entryDoc],
            total: entryDoc.amount,
            currency,
            isDeleted: false,
          });
          // Ensure the year workbook exists
          const wbExists = await LPOWorkbook.exists({ year: docYear, isDeleted: false });
          if (!wbExists) {
            await LPOWorkbook.create({ year: docYear, name: `LPOS ${docYear}` });
          }
          result.inserted++;
        }
      }
    } catch (err: unknown) {
      logger.error(`[ImportCtrl][LPOSummary] lpoNo=${doc.lpoNo} truck=${truckNo}: ${(err as Error).message}`);
      result.errors++;
    }
  }
  return result;
}

/**
 * Dar Yard LPO document importer.
 *
 * Format: LPO NO | DATE | TRUCK NO | LTRS | STATION
 * Groups rows by LPO NO and upserts into the DarLPODocument collection
 * (shown in the Dar LPO tab). Rate and amount are 0 — this file contains volumes only.
 */
async function importDarYardLPODocuments(
  rows: Record<string, unknown>[],
  dryRun: boolean,
  year?: number,
): Promise<ImportResult> {
  const result: ImportResult = { inserted: 0, updated: 0, skipped: 0, errors: 0 };

  type Entry = { truckNo: string; liters: number };
  type LPOGroup = { lpoNo: string; date: string; year: number; entries: Entry[] };

  const groups = new Map<string, LPOGroup>();
  const order: string[] = [];

  for (const row of rows) {
    if (isEmptyRow(row)) continue;

    const lpoNo = safeStr(row['LPO NO']);
    const truckNo = safeStr(row['TRUCK NO']);
    const ltrs = safeNum(row['LTRS']);
    const rawDate = row['DATE'];

    if (!lpoNo || !truckNo || ltrs === null || ltrs <= 0) continue;

    const date = normalizeToISODate(rawDate, year);
    const entryYear = date ? parseInt(date.substring(0, 4), 10) : (year ?? new Date().getFullYear());

    if (!groups.has(lpoNo)) {
      groups.set(lpoNo, { lpoNo, date: date || `${entryYear}-01-01`, year: entryYear, entries: [] });
      order.push(lpoNo);
    }
    groups.get(lpoNo)!.entries.push({ truckNo, liters: ltrs });
  }

  for (const lpoNo of order) {
    const group = groups.get(lpoNo)!;
    if (group.entries.length === 0) continue;

    const entryDocs = group.entries.map((e) => ({
      doNo: '',
      truckNo: e.truckNo,
      liters: e.liters,
      rate: 0,
      amount: 0,
      dest: '',
      isCancelled: false,
      isDriverAccount: false,
      isRefer: false,
    }));

    try {
      if (dryRun) {
        const exists = await DarLPODocument.exists({ date: group.date, isDeleted: false });
        exists ? result.updated++ : result.inserted++;
        continue;
      }

      const existing = await DarLPODocument.findOne({ date: group.date, isDeleted: false });
      if (existing) {
        (existing.entries as any[]) = entryDocs;
        existing.total = 0;
        await existing.save();
        result.updated++;
      } else {
        const assignedLpoNo = await resolveNextDarLPONo(group.year);
        await DarLPODocument.create({
          lpoNo: assignedLpoNo,
          date: group.date,
          year: group.year,
          entries: entryDocs,
          total: 0,
          currency: 'TZS',
          isDeleted: false,
        });
        result.inserted++;
      }
    } catch (err: unknown) {
      logger.error(`[ImportCtrl][DarLPODocument] lpoNo=${lpoNo}: ${(err as Error).message}`);
      result.errors++;
    }
  }

  return result;
}

/**
 * Tanga Yard fuel dispensing log importer.
 *
 * Format: DATE | TRUCK/ENTITY | LITERS | RATE | TOTAL
 *   - Dates are in DD.MM.YYYY format.
 *   - One TangaLPODocument is created per unique date.
 *   - LPO numbers are auto-assigned as TY-YYYY-NNN via resolveNextTangaLPONo().
 *   - On re-import, existing docs are found by date and their entries overwritten.
 */
async function importTangaYardLPOs(
  rows: Record<string, unknown>[],
  dryRun: boolean,
  year?: number,
): Promise<ImportResult> {
  const result: ImportResult = { inserted: 0, updated: 0, skipped: 0, errors: 0 };

  type Entry = { truckNo: string; liters: number; rate: number; amount: number };
  type DayGroup = { date: string; year: number; entries: Entry[] };

  const groups = new Map<string, DayGroup>();
  const order: string[] = [];

  for (const row of rows) {
    if (isEmptyRow(row)) continue;

    const rawDate = row['date'] ?? row['DATE'];
    const truckNo = safeStr(row['truck/entity'] ?? row['TRUCK/ENTITY']);
    const liters = safeNum(row['liters'] ?? row['LITERS']);
    const rate = safeNum(row['rate'] ?? row['RATE']) ?? 0;
    const amount = safeNum(row['total'] ?? row['TOTAL']) ?? (liters !== null ? liters * rate : 0);

    if (!truckNo || liters === null || liters <= 0) continue;

    const date = normalizeToISODate(rawDate, year);
    if (!date) continue;

    const entryYear = parseInt(date.substring(0, 4), 10) || (year ?? new Date().getFullYear());

    if (!groups.has(date)) {
      groups.set(date, { date, year: entryYear, entries: [] });
      order.push(date);
    }
    groups.get(date)!.entries.push({ truckNo, liters, rate, amount });
  }

  for (const dateKey of order) {
    const group = groups.get(dateKey)!;
    if (group.entries.length === 0) continue;

    const entryDocs = group.entries.map((e) => ({
      doNo: '',
      truckNo: e.truckNo,
      liters: e.liters,
      rate: e.rate,
      amount: e.amount,
      dest: '',
      isCancelled: false,
    }));

    const groupTotal = entryDocs.reduce((s, e) => s + e.amount, 0);

    try {
      if (dryRun) {
        const exists = await TangaLPODocument.exists({ date: dateKey, isDeleted: false });
        exists ? result.updated++ : result.inserted++;
        continue;
      }

      const existing = await TangaLPODocument.findOne({ date: dateKey, isDeleted: false });
      if (existing) {
        (existing.entries as any[]) = entryDocs;
        existing.total = groupTotal;
        await existing.save();
        result.updated++;
      } else {
        const lpoNo = await resolveNextTangaLPONo(group.year);
        await TangaLPODocument.create({
          lpoNo,
          date: group.date,
          year: group.year,
          entries: entryDocs,
          total: groupTotal,
          currency: 'TZS',
          isDeleted: false,
        });
        result.inserted++;
      }
    } catch (err: unknown) {
      logger.error(`[ImportCtrl][TangaYardLPO] date=${dateKey}: ${(err as Error).message}`);
      result.errors++;
    }
  }

  return result;
}

/**
 * Dar Yard fuel dispensing log importer.
 *
 * Format: DATE | VEHICLE NUMBER | LTRS OUT | LTRS IN | LTRS BALANCE
 *   - Rows where DATE changes: update the running current date.
 *   - Rows where LTRS IN > 0 and VEHICLE NUMBER is empty: fuel delivery to yard — skip.
 *   - Rows where VEHICLE NUMBER is present + LTRS OUT > 0: dispensing entry.
 *
 * One DarLPODocument is created per unique date; lpoNo is auto-assigned as DY-YYYY-NNN.
 * Rate and amount are set to 0 because the yard report contains only volumes.
 */
async function importDarYardLPOs(
  rows: Record<string, unknown>[],
  dryRun: boolean,
  year?: number,
  sheetMonth?: number,
): Promise<ImportResult> {
  // Route LPO NO + STATION + LTRS format to DarLPODocument
  const firstRow = rows.find((r) => !isEmptyRow(r));
  if (firstRow && 'LPO NO' in firstRow) {
    return importDarYardLPODocuments(rows, dryRun, year);
  }

  const result: ImportResult = { inserted: 0, updated: 0, skipped: 0, errors: 0 };

  // ── Step 1: parse rows into date-keyed groups ─────────────────────────────
  type Entry = { truckNo: string; liters: number; rate: number; amount: number };
  type DayGroup = { date: string; year: number; entries: Entry[] };

  const groups = new Map<string, DayGroup>();
  const order: string[] = [];
  let currentDate: string | null = null;

  for (const row of rows) {
    const rawDate = row['DATE'];
    const vehicle = safeStr(row['VEHICLE NUMBER']);
    const ltrsOut = safeNum(row['LTRS OUT']);

    // Update the running date whenever the DATE cell is filled
    if (rawDate !== null && rawDate !== undefined && safeStr(rawDate) !== '') {
      currentDate = normalizeToISODate(rawDate, year);
      // Tanzania files are often typed in DD/MM/YYYY but Excel stores them as
      // MM/DD, swapping day and month. Detect and correct when the sheet name
      // tells us the expected month: if parsedDay equals sheetMonth but
      // parsedMonth does not, the values were swapped.
      if (currentDate && sheetMonth) {
        const parts = currentDate.split('-');
        const parsedMonth = parseInt(parts[1], 10);
        const parsedDay   = parseInt(parts[2], 10);
        if (parsedMonth !== sheetMonth && parsedDay === sheetMonth) {
          const candidate = `${parts[0]}-${String(parsedDay).padStart(2, '0')}-${String(parsedMonth).padStart(2, '0')}`;
          const test = new Date(candidate);
          if (!isNaN(test.getTime())) currentDate = candidate;
        }
      }
    }

    // Skip rows without a dispensing (no vehicle or zero/null liters out)
    if (!vehicle || ltrsOut === null || ltrsOut <= 0) continue;
    if (!currentDate) continue;

    const entryYear = parseInt(currentDate.substring(0, 4), 10) || (year ?? new Date().getFullYear());

    // Read rate; compute amount from total column when present, else calculate
    const entryRate = safeNum(row['rate']) ?? safeNum(row['RATE']) ?? 0;
    const rawTotal = safeNum(row['total']) ?? safeNum(row['TOTAL']);
    const entryAmount = rawTotal !== null ? rawTotal : ltrsOut * entryRate;

    if (!groups.has(currentDate)) {
      groups.set(currentDate, { date: currentDate, year: entryYear, entries: [] });
      order.push(currentDate);
    }
    groups.get(currentDate)!.entries.push({ truckNo: vehicle, liters: ltrsOut, rate: entryRate, amount: entryAmount });
  }

  // ── Step 2: upsert one DarLPODocument per date group ────────────────────
  for (const dateKey of order) {
    const group = groups.get(dateKey)!;
    if (group.entries.length === 0) continue;

    const entryDocs = group.entries.map((e) => ({
      doNo: '',
      truckNo: e.truckNo,
      liters: e.liters,
      rate: e.rate,
      amount: e.amount,
      dest: '',
      isCancelled: false,
    }));

    const groupTotal = entryDocs.reduce((s, e) => s + e.amount, 0);

    try {
      if (dryRun) {
        const exists = await DarLPODocument.exists({ date: group.date, isDeleted: false });
        exists ? result.updated++ : result.inserted++;
        continue;
      }

      const existing = await DarLPODocument.findOne({ date: group.date, isDeleted: false });
      if (existing) {
        (existing.entries as any[]) = entryDocs;
        existing.total = groupTotal;
        await existing.save();
        result.updated++;
      } else {
        const assignedLpoNo = await resolveNextDarLPONo(group.year);
        await DarLPODocument.create({
          lpoNo: assignedLpoNo,
          date: group.date,
          year: group.year,
          entries: entryDocs,
          total: groupTotal,
          currency: 'TZS',
          isDeleted: false,
        });
        result.inserted++;
      }
    } catch (err: unknown) {
      logger.error(`[ImportCtrl][DarYardLPO] date=${dateKey}: ${(err as Error).message}`);
      result.errors++;
    }
  }

  return result;
}

/**
 * POST /api/import/migrate-lpo-data
 * Repairs LPOSummary docs where the stored `year` doesn't match their ISO `date`,
 * and ensures LPOWorkbook documents exist for every year present.
 */
export const migrateLPOData = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const wrongYearSummaries = await LPOSummary.find({
      isDeleted: false,
      date: /^\d{4}-\d{2}-\d{2}/,
    }).select('date year').lean();

    let repairedYears = 0;
    for (const summary of wrongYearSummaries) {
      const correctYear = parseInt((summary.date as string).split('-')[0], 10);
      if (!isNaN(correctYear) && correctYear !== summary.year) {
        await LPOSummary.updateOne({ _id: summary._id }, { $set: { year: correctYear } });
        repairedYears++;
      }
    }

    if (repairedYears > 0) {
      logger.info(`[migrateLPOData] Repaired year on ${repairedYears} LPOSummary docs`);
      const uniqueYears = [...new Set(
        wrongYearSummaries
          .map(s => parseInt((s.date as string).split('-')[0], 10))
          .filter(y => !isNaN(y))
      )];
      for (const y of uniqueYears) {
        const exists = await LPOWorkbook.exists({ year: y, isDeleted: false });
        if (!exists) {
          await LPOWorkbook.create({ year: y, name: `LPOS ${y}` });
          logger.info(`[migrateLPOData] Created workbook for year ${y}`);
        }
      }
    }

    res.json({
      success: true,
      message: 'Migration complete',
      repairedLPOSummaryYears: repairedYears,
    });
  } catch (err: unknown) {
    logger.error('[migrateLPOData] Error:', err);
    res.status(500).json({ success: false, message: 'Migration failed. Check server logs.' });
  }
};

// ─── Sheet processor ──────────────────────────────────────────────────────────

async function processSheet(
  workbook: XLSX.WorkBook,
  sheetName: string,
  dryRun: boolean,
  year?: number,
): Promise<{ type: SheetType; result: ImportResult }> {
  const emptyResult: ImportResult = { inserted: 0, updated: 0, skipped: 0, errors: 0 };
  const worksheet = workbook.Sheets[sheetName];

  const rawRows: Record<string, unknown>[] = XLSX.utils.sheet_to_json(worksheet, {
    defval: null,
    blankrows: false,
  });

  if (rawRows.length === 0) return { type: 'unknown', result: emptyResult };

  const headers = Object.keys(rawRows[0] as object);
  const sheetType = detectSheetType(sheetName, headers);
  const sheetMonth = monthFromSheetName(sheetName) ?? undefined;

  if (sheetType === 'unknown') return { type: 'unknown', result: emptyResult };

  let result: ImportResult;
  if (sheetType === 'fuelRecord') {
    result = await importFuelRecords(rawRows, dryRun, year, sheetMonth);
  } else if (sheetType === 'deliveryOrder') {
    result = await importDeliveryOrders(rawRows, dryRun);
  } else if (sheetType === 'darYardLPO') {
    result = await importDarYardLPOs(rawRows, dryRun, year, sheetMonth);
  } else if (sheetType === 'tangaYardLPO') {
    result = await importTangaYardLPOs(rawRows, dryRun, year);
  } else {
    // Pass year + sheetMonth so LPO date "01-Oct" resolves to "2025-10-01"
    result = await importLPOEntries(rawRows, dryRun, year, sheetMonth);
  }

  return { type: sheetType, result };
}

// ─── Controllers ─────────────────────────────────────────────────────────────

/**
 * POST /api/import/preview
 * Returns sheet metadata without writing to DB.
 */
export const previewExcel = async (req: ImportRequest, res: Response): Promise<void> => {
  if (!req.file) {
    res.status(400).json({ success: false, message: 'No file uploaded.' });
    return;
  }

  try {
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheets: SheetPreview[] = workbook.SheetNames.map((name) => {
      const ws = workbook.Sheets[name];
      const rows: Record<string, unknown>[] = XLSX.utils.sheet_to_json(ws, {
        defval: null,
        blankrows: false,
      });
      const headers = rows.length > 0 ? Object.keys(rows[0] as object) : [];
      return {
        name,
        detectedType: detectSheetType(name, headers),
        rowCount: rows.length,
        headers: headers.slice(0, 15), // first 15 headers for preview
      };
    });

    res.json({
      success: true,
      fileName: (req.file as any).safeFilename || req.file.originalname, // ✅ Use safe filename
      fileSize: req.file.size,
      totalSheets: sheets.length,
      sheets,
    });
  } catch (err: unknown) {
    logger.error('[ImportCtrl] Preview error:', err);
    res.status(400).json({ success: false, message: 'Failed to parse Excel file. Make sure it is a valid .xlsx or .xls file.' });
  }
};

/**
 * POST /api/import/excel
 * Imports data from uploaded Excel file into MongoDB.
 * Body params (multipart):
 *   excelFile  – the file (.xlsx, .xls, or .csv)
 *   dryRun     – "true" / "false"
 *   year       – optional 4-digit year to override dates
 *   sheets     – optional JSON array of sheet names to process (if blank → all)
 *
 * Note: force-overwrite is always enabled — every record is upserted.
 */
export const importExcel = async (req: ImportRequest, res: Response): Promise<void> => {
  if (!req.file) {
    res.status(400).json({ success: false, message: 'No file uploaded.' });
    return;
  }

  const dryRun = req.body.dryRun === 'true';
  const yearRaw = req.body.year ? parseInt(req.body.year, 10) : undefined;
  const year = yearRaw && !isNaN(yearRaw) ? yearRaw : undefined;
  const requestedSheets: string[] | undefined = req.body.sheets
    ? JSON.parse(req.body.sheets)
    : undefined;

  try {
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });

    const sheetsToProcess = requestedSheets
      ? workbook.SheetNames.filter((n) => requestedSheets.includes(n))
      : workbook.SheetNames;

    const sheetResults: Array<{
      name: string;
      type: SheetType;
      inserted: number;
      updated: number;
      skipped: number;
      errors: number;
    }> = [];

    let totalInserted = 0;
    let totalUpdated = 0;
    let totalSkipped = 0;
    let totalErrors = 0;

    for (const sheetName of sheetsToProcess) {
      const { type, result } = await processSheet(workbook, sheetName, dryRun, year);
      sheetResults.push({ name: sheetName, type, ...result });
      totalInserted += result.inserted;
      totalUpdated += result.updated;
      totalSkipped += result.skipped;
      totalErrors += result.errors;
    }

    logger.info(
      `[ImportCtrl] ${dryRun ? '[DRY RUN] ' : ''}Import complete by ${req.user?.username} — ` +
      `inserted=${totalInserted} updated=${totalUpdated} skipped=${totalSkipped} errors=${totalErrors}`,
    );

    // Log bulk import operation to audit trail
    if (!dryRun && totalInserted > 0) {
      const username = req.user?.username || 'system';
      const userId = req.user?.userId;
      const totalRecords = totalInserted + totalUpdated;
      
      // Log the bulk operation
      await AuditService.logBulkOperation(
        userId || 'unknown',
        username,
        'import',
        `import ${totalRecords} records`,
        totalRecords,
        req.ip
      );
      
      logger.info(`[ImportCtrl] Logged bulk import operation: ${totalRecords} records by ${username}`);
      
      // Detect anomalies (off-hours, large volume, etc)
      await AnomalyDetectionService.detectBulkOperationAnomaly(
        username,
        'excel_import',
        totalRecords,
        req.ip,
        req.get('user-agent')
      );
    }

    res.json({
      success: true,
      dryRun,
      fileName: (req.file as any).safeFilename || req.file.originalname, // ✅ Use safe filename
      summary: {
        totalInserted,
        totalUpdated,
        totalSkipped,
        totalErrors,
        sheetsProcessed: sheetsToProcess.length,
        lpoSummariesCreated: 0, // LPOs now written directly to LPOSummary during import
      },
      sheets: sheetResults,
    });
    if (!dryRun) {
      // Sum inserts/updates per collection so each list can decide whether to
      // show a "N new records — click to load" pill (inserts) or just quietly
      // refresh in the background (update-only, e.g. re-imported rows).
      const byType = sheetResults.reduce((acc, s) => {
        acc[s.type] = acc[s.type] || { inserted: 0, updated: 0 };
        acc[s.type].inserted += s.inserted;
        acc[s.type].updated += s.updated;
        return acc;
      }, {} as Record<string, { inserted: number; updated: number }>);

      const emitActor = { id: req.user?.userId, username: req.user?.username };
      const emitFor = (collection: string, type: SheetType) => {
        const stats = byType[type];
        if (!stats) return;
        if (stats.inserted > 0) {
          const meta: BulkChangeMeta = { bulk: true, count: stats.inserted };
          emitDataChange(collection, 'create', undefined, undefined, meta, emitActor);
        } else if (stats.updated > 0) {
          emitDataChange(collection, 'update');
        }
      };

      emitFor('fuel_records', 'fuelRecord');
      emitFor('delivery_orders', 'deliveryOrder');
      emitFor('lpo_summaries', 'lpoEntry');
      emitFor('tanga_lpo_documents', 'tangaYardLPO');
      emitFor('dar_lpo_documents', 'darYardLPO');
    }
  } catch (err: unknown) {
    logger.error('[ImportCtrl] Import error:', err);
    res.status(500).json({ success: false, message: 'Import failed. Check server logs for details.' });
  }
};
