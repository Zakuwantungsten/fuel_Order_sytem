import crypto from 'crypto';
import mongoose from 'mongoose';
import QRCode from 'qrcode';
import { LPOSummary, LPOVerification, SystemConfig } from '../models';
import type { ILPOSnapshot, ILPOSnapshotRow, LPOVerificationSource } from '../models';
import { ArchivedLPOSummary } from '../models/ArchivedData';
import { DarLPODocument } from '../models/DarLPODocument';
import { TangaLPODocument } from '../models/TangaLPODocument';
import { ApiError } from '../middleware/errorHandler';
import { config } from '../config';

// Crockford base32: no I, L, O or U, so a code read off paper is unambiguous.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 12; // 60 random bits

/** Everything the image and PDF templates need to draw the verification block. */
export interface LPOVerificationStamp {
  displayCode: string;
  /** Where a person can type the code, without the scheme. */
  manualUrl: string;
  url: string;
  /** Modules per side, without a quiet zone. */
  qrSize: number;
  /** Row-major, 1 = dark. */
  qrModules: Uint8Array;
}

export type LPOVerificationStatus = 'genuine' | 'amended' | 'cancelled' | 'not_found';

export interface LPOVerificationRow {
  truckNo: string;
  doNo: string;
  /** Liters to supply now. */
  liters: number;
  /** Liters on the paper; null when the truck is not on it. */
  printedLiters: number | null;
  status: 'same' | 'changed' | 'cancelled' | 'added';
}

/** The rows a client is about to draw, checked against the database before a code is issued. */
export interface ClientLPOContent {
  lpoNo: string;
  date: string;
  station: string;
  rows: Array<{ truckNo: string; liters: number; amount: number; isCancelled?: boolean }>;
}

const round2 = (n: unknown): number => Math.round((Number(n) || 0) * 100) / 100;
const norm = (s: unknown): string => String(s ?? '').trim().replace(/\s+/g, ' ').toUpperCase();

const dayOf = (d: unknown): string => {
  const s = String(d ?? '').trim();
  const iso = /^\d{4}-\d{2}-\d{2}/.exec(s);
  if (iso) return iso[0];
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? s : parsed.toISOString().slice(0, 10);
};

export const formatVerificationCode = (code: string): string =>
  code.match(/.{1,4}/g)?.join('-') ?? code;

/** Accepts what people type: lower case, spaces, dashes, O for 0, I or L for 1. */
export const normalizeVerificationCode = (raw: string): string | null => {
  const code = String(raw ?? '')
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  return new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`).test(code) ? code : null;
};

const newCode = (): string =>
  Array.from(crypto.randomBytes(CODE_LENGTH), (b) => ALPHABET[b & 31]).join('');

const printedDoNo = (e: any): string => {
  if (e.isRefer) return 'REF';
  if (e.isDriverAccount) return e.referenceDoNo ? `DA(NIL)-${e.referenceDoNo}` : 'DA(NIL)';
  return e.doNo || 'NIL';
};

export const buildLPOSnapshot = (source: LPOVerificationSource, doc: any): ILPOSnapshot => {
  const station =
    source === 'dar' ? 'DAR YARD' : source === 'tanga' ? 'TANGA YARD' : String(doc.station ?? '');
  const upper = station.toUpperCase();
  return {
    lpoNo: String(doc.lpoNo),
    date: dayOf(doc.date),
    station,
    // Same fallback the image and PDF templates use for old LPOs without a currency
    currency:
      doc.currency || (upper.startsWith('LAKE') && !upper.includes('TUNDUMA') ? 'USD' : 'TZS'),
    rows: (doc.entries ?? []).map((e: any) => ({
      doNo: printedDoNo(e),
      truckNo: String(e.truckNo ?? '').trim(),
      liters: Number(e.liters) || 0,
      amount: round2(e.amount),
      isCancelled: !!e.isCancelled,
    })),
  };
};

const fingerprintOf = (s: ILPOSnapshot): string =>
  crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        s.lpoNo, s.date, s.station, s.currency,
        s.rows.map((r) => [r.doNo, r.truckNo, r.liters, r.amount, r.isCancelled]),
      ])
    )
    .digest('hex');

const activeRows = (rows: ILPOSnapshotRow[]) => rows.filter((r) => !r.isCancelled);
const totals = (s: ILPOSnapshot) => ({
  totalLiters: round2(activeRows(s.rows).reduce((sum, r) => sum + r.liters, 0)),
  totalAmount: round2(activeRows(s.rows).reduce((sum, r) => sum + r.amount, 0)),
});

const supplyKey = (rows: Array<{ truckNo: string; liters: number; amount: number; isCancelled?: boolean }>) =>
  rows
    .filter((r) => !r.isCancelled)
    .map((r) => `${norm(r.truckNo)}|${round2(r.liters)}|${round2(r.amount)}`)
    .sort()
    .join('\n');

const buildStamp = (code: string): LPOVerificationStamp => {
  const base = config.lpoVerifyBaseUrl.replace(/\/+$/, '');
  const url = `${base}/v/${code}`;
  // Keep the link lower case: many scanner apps show "HTTPS://..." as plain text
  // instead of opening it. Level M keeps the code at 29 modules, large enough to
  // scan from a compressed WhatsApp photo.
  const qr = QRCode.create(url, { errorCorrectionLevel: 'M' });
  return {
    displayCode: formatVerificationCode(code),
    manualUrl: `${base.replace(/^https?:\/\//i, '')}/verify`,
    url,
    qrSize: qr.modules.size,
    qrModules: Uint8Array.from(qr.modules.data as ArrayLike<number>, (m) => (m ? 1 : 0)),
  };
};

/** Get the verification block for a stored LPO, reusing its code when nothing changed. */
export const issueLPOVerification = async (
  source: LPOVerificationSource,
  doc: any,
  issuedBy?: string
): Promise<LPOVerificationStamp> => {
  const snapshot = buildLPOSnapshot(source, doc);
  const key = { source, sourceId: doc._id, fingerprint: fingerprintOf(snapshot) };

  for (let attempt = 0; ; attempt++) {
    try {
      const record = await LPOVerification.findOneAndUpdate(
        key,
        { $setOnInsert: { ...key, code: newCode(), snapshot, issuedBy } },
        { upsert: true, new: true }
      ).lean();
      return buildStamp(record!.code);
    } catch (error: any) {
      // Two exports of the same LPO at once, or (very unlikely) a repeated code
      if (error?.code !== 11000 || attempt >= 2) throw error;
    }
  }
};

/** Issue for an image drawn in the browser. Refuses when the browser's copy is out of date. */
export const issueForClientContent = async (
  content: ClientLPOContent,
  issuedBy?: string
): Promise<LPOVerificationStamp> => {
  const filter = { lpoNo: content.lpoNo, isDeleted: false };
  const [summary, dar, tanga] = await Promise.all([
    LPOSummary.findOne(filter).lean(),
    DarLPODocument.findOne(filter).lean(),
    TangaLPODocument.findOne(filter).lean(),
  ]);
  const candidates = (
    [['summary', summary], ['dar', dar], ['tanga', tanga]] as Array<[LPOVerificationSource, any]>
  ).filter(([, doc]) => doc);
  if (candidates.length === 0) throw new ApiError(404, 'LPO document not found');

  const wanted = supplyKey(content.rows);
  const match = candidates.find(([source, doc]) => {
    const stored = buildLPOSnapshot(source, doc);
    // Yard pages print their own station label ("Dar Yard")
    const sameStation =
      norm(stored.station) === norm(content.station) ||
      (/YARD$/.test(norm(stored.station)) &&
        norm(stored.station).replace(/\s/g, '') === norm(content.station).replace(/\s/g, ''));
    return sameStation && stored.date === dayOf(content.date) && supplyKey(stored.rows) === wanted;
  });
  if (!match) {
    throw new ApiError(
      409,
      'This LPO has unsaved or newer changes. Save or refresh it, then try again.'
    );
  }
  return issueLPOVerification(match[0], match[1], issuedBy);
};

const loadCurrent = async (source: LPOVerificationSource, id: mongoose.Types.ObjectId): Promise<any> => {
  if (source === 'dar') return DarLPODocument.findById(id).lean();
  if (source === 'tanga') return TangaLPODocument.findById(id).lean();
  return (
    (await LPOSummary.findById(id).lean()) ??
    (await ArchivedLPOSummary.findOne({ originalId: id }).lean())
  );
};

/** Pair each printed truck with what the LPO says now. */
const compareRows = (printed: ILPOSnapshotRow[], current: ILPOSnapshotRow[]): LPOVerificationRow[] => {
  const left = [...current];
  const take = (test: (r: ILPOSnapshotRow) => boolean) => {
    const i = left.findIndex(test);
    return i === -1 ? undefined : left.splice(i, 1)[0];
  };
  // Exact matches first, so a truck listed twice is not paired with the wrong row
  const exact = printed.map((p) =>
    take(
      (r) =>
        norm(r.truckNo) === norm(p.truckNo) && r.liters === p.liters && r.isCancelled === p.isCancelled
    )
  );
  const rows = printed.map((p, i): LPOVerificationRow => {
    const now = exact[i] ?? take((r) => norm(r.truckNo) === norm(p.truckNo));
    const gone = !now || now.isCancelled;
    const printedLiters = p.isCancelled ? 0 : p.liters;
    const liters = gone ? 0 : now.liters;
    return {
      truckNo: p.truckNo,
      doNo: p.doNo,
      liters,
      printedLiters,
      status: gone ? 'cancelled' : liters === printedLiters ? 'same' : 'changed',
    };
  });
  for (const r of left) {
    if (r.isCancelled) continue;
    rows.push({ truckNo: r.truckNo, doNo: r.doNo, liters: r.liters, printedLiters: null, status: 'added' });
  }
  return rows;
};

const contactPhone = async (): Promise<string> => {
  const doc = await SystemConfig.findOne({ configType: 'system_settings', isDeleted: false })
    .select('systemSettings.general.companyPhone')
    .lean();
  return (doc as any)?.systemSettings?.general?.companyPhone || '';
};

export const verifyLPOCode = async (rawCode: string) => {
  const checkedAt = new Date().toISOString();
  const code = normalizeVerificationCode(rawCode);
  const record = code ? await LPOVerification.findOne({ code }).lean() : null;
  if (!record) {
    return { status: 'not_found' as LPOVerificationStatus, checkedAt, contactPhone: await contactPhone() };
  }

  const printed = record.snapshot;
  const doc = await loadCurrent(record.source, record.sourceId);
  const current = doc && !doc.isDeleted ? buildLPOSnapshot(record.source, doc) : null;

  // A DO number alone may change (a pending DO gets its real number) without
  // affecting what the station should supply, so it does not count as an amendment.
  const unchanged =
    !!current &&
    current.date === printed.date &&
    norm(current.station) === norm(printed.station) &&
    current.currency === printed.currency &&
    supplyKey(current.rows) === supplyKey(printed.rows);

  let status: LPOVerificationStatus;
  if (!current || activeRows(current.rows).length === 0) status = 'cancelled';
  else status = unchanged ? 'genuine' : 'amended';

  const shown = current ?? printed;
  const cancelledTimes = ((doc?.entries ?? []) as any[])
    .map((e) => (e.cancelledAt ? new Date(e.cancelledAt).getTime() : 0))
    .filter(Boolean);

  return {
    status,
    checkedAt,
    displayCode: formatVerificationCode(record.code),
    lpoNo: shown.lpoNo,
    date: shown.date,
    station: shown.station,
    currency: shown.currency,
    rows: compareRows(printed.rows, current?.rows ?? []),
    ...totals(shown),
    printed: { date: printed.date, station: printed.station, ...totals(printed) },
    cancelledAt:
      status === 'cancelled' && cancelledTimes.length
        ? new Date(Math.max(...cancelledTimes)).toISOString()
        : null,
    contactPhone: status === 'genuine' ? '' : await contactPhone(),
  };
};
