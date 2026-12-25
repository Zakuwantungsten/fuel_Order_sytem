import express from 'express';
import request from 'supertest';
import QRCode from 'qrcode';
import { LPOSummary, LPOVerification } from '../../../models';
import { ArchivedLPOSummary } from '../../../models/ArchivedData';
import { DarLPODocument } from '../../../models/DarLPODocument';
import lpoVerificationRoutes from '../../../routes/lpoVerificationRoutes';
import { errorHandler } from '../../../middleware/errorHandler';
import {
  issueForClientContent,
  issueLPOVerification,
  normalizeVerificationCode,
  verifyLPOCode,
} from '../../../services/lpoVerificationService';

const rows = [
  { doNo: '4046/26', truckNo: 'T534 EGD', liters: 560, rate: 1.6, amount: 896, dest: 'KOLWEZI' },
  { doNo: '4175/26', truckNo: 'T703 EHJ', liters: 520, rate: 1.6, amount: 832, dest: 'KFM' },
];
const createLPO = (over = {}) =>
  LPOSummary.create({
    lpoNo: '4255/26', date: '2026-12-25', year: 2026, station: 'LAKE MKUSHI', orderOf: 'TAHMEED',
    entries: rows, total: 1728, currency: 'USD', ...over,
  });
const client = (over = {}) => ({
  lpoNo: '4255/26', date: '2026-12-25', station: 'LAKE MKUSHI',
  rows: rows.map(({ truckNo, liters, amount }) => ({ truckNo, liters, amount })), ...over,
});
const check = async (code: string): Promise<any> => verifyLPOCode(code);

describe('LPO verification', () => {
  beforeAll(() => LPOVerification.init());

  it('confirms an unchanged LPO and reuses its code, also under concurrent exports', async () => {
    const lpo = await createLPO();
    const stamps = await Promise.all([1, 2, 3, 4].map(() => issueLPOVerification('summary', lpo)));
    expect(new Set(stamps.map((s) => s.displayCode)).size).toBe(1);
    expect(await LPOVerification.countDocuments()).toBe(1);

    const result = await check(stamps[0].displayCode.toLowerCase());
    expect(result).toMatchObject({ status: 'genuine', lpoNo: '4255/26', totalLiters: 1080, totalAmount: 1728 });
    expect(result.rows.map((r: any) => r.status)).toEqual(['same', 'same']);
  });

  it('encodes a lower-case https link that scanner apps open', async () => {
    const stamp = await issueLPOVerification('summary', await createLPO());
    expect(stamp.url).toMatch(/^https:\/\/www\.tahfuelorder\.dev\/v\/[0-9A-Z]{12}$/);
    const expected = QRCode.create(stamp.url, { errorCorrectionLevel: 'M' }).modules;
    expect(stamp.qrSize).toBe(29);
    expect(Array.from(stamp.qrModules)).toEqual(Array.from(expected.data as any, (m) => (m ? 1 : 0)));
  });

  it('reports amended liters, cancelled trucks and added trucks against the paper', async () => {
    const lpo = await createLPO();
    const { displayCode } = await issueLPOVerification('summary', lpo);
    lpo.entries[0].liters = 400;
    lpo.entries[0].amount = 640;
    lpo.entries[1].isCancelled = true;
    lpo.entries.push({ ...rows[0], truckNo: 'T999 NEW', liters: 100, amount: 160 } as any);
    await lpo.save();

    const result = await check(displayCode);
    expect(result.status).toBe('amended');
    expect(result.rows).toEqual([
      expect.objectContaining({ truckNo: 'T534 EGD', liters: 400, printedLiters: 560, status: 'changed' }),
      expect.objectContaining({ truckNo: 'T703 EHJ', liters: 0, printedLiters: 520, status: 'cancelled' }),
      expect.objectContaining({ truckNo: 'T999 NEW', liters: 100, printedLiters: null, status: 'added' }),
    ]);
    // A new export gets a new code; the old paper stays out of date
    const again = await issueLPOVerification('summary', lpo);
    expect(again.displayCode).not.toBe(displayCode);
    expect((await check(again.displayCode)).status).toBe('genuine');
  });

  it('stays genuine when only a pending DO number is replaced', async () => {
    const lpo = await createLPO();
    const { displayCode } = await issueLPOVerification('summary', lpo);
    lpo.entries[0].doNo = '9999/26';
    await lpo.save();
    const result = await check(displayCode);
    expect(result.status).toBe('genuine');
    expect(result.rows[0].doNo).toBe('4046/26');
  });

  it('reports cancelled and deleted LPOs as cancelled', async () => {
    const lpo = await createLPO();
    const { displayCode } = await issueLPOVerification('summary', lpo);
    lpo.entries.forEach((e) => { e.isCancelled = true; e.cancelledAt = new Date('2026-12-26T10:00:00Z'); });
    await lpo.save();
    expect(await check(displayCode)).toMatchObject({ status: 'cancelled', cancelledAt: '2026-12-26T10:00:00.000Z' });

    const other = await createLPO({ lpoNo: '4256/26' });
    const stamp = await issueLPOVerification('summary', other);
    await LPOSummary.updateOne({ _id: other._id }, { isDeleted: true });
    expect((await check(stamp.displayCode)).status).toBe('cancelled');
  });

  it('still confirms an LPO after it is archived', async () => {
    const lpo = await createLPO();
    const { displayCode } = await issueLPOVerification('summary', lpo);
    const { _id, ...rest } = lpo.toObject() as any;
    await ArchivedLPOSummary.create({ ...rest, originalId: _id });
    await LPOSummary.deleteOne({ _id });
    expect((await check(displayCode)).status).toBe('genuine');
  });

  it('refuses a code when the browser copy differs from the saved LPO', async () => {
    await createLPO();
    await expect(issueForClientContent(client())).resolves.toBeDefined();
    const forged = client({ rows: [{ truckNo: 'T534 EGD', liters: 5600, amount: 8960 }] });
    await expect(issueForClientContent(forged)).rejects.toMatchObject({ statusCode: 409 });
    await expect(issueForClientContent(client({ station: 'LAKE NDOLA' }))).rejects.toMatchObject({ statusCode: 409 });
    await expect(issueForClientContent(client({ lpoNo: '1/26' }))).rejects.toMatchObject({ statusCode: 404 });
  });

  it('issues for old yard LPOs with cancelled trucks', async () => {
    await DarLPODocument.create({
      lpoNo: 'DY-0001/26', date: '2026-12-25', year: 2026,
      entries: [rows[0], { ...rows[1], isCancelled: true }],
    });
    const stamp = await issueForClientContent({
      lpoNo: 'DY-0001/26', date: '2026-12-25', station: 'Dar Yard',
      rows: [rows[0], { ...rows[1], isCancelled: true }],
    });
    expect(await check(stamp.displayCode)).toMatchObject({ status: 'genuine', station: 'DAR YARD', totalLiters: 560 });
  });

  it('accepts easily confused characters and rejects malformed codes', () => {
    expect(normalizeVerificationCode('ok3m 9qxt-4hbl')).toBe('0K3M9QXT4HB1');
    expect(normalizeVerificationCode('7K3M')).toBeNull();
    expect(normalizeVerificationCode('../../etc/pwd')).toBeNull();
  });

  it('checks without login, answers 200 for unknown codes, and needs login to issue', async () => {
    const app = express();
    app.use(express.json());
    app.use('/v', lpoVerificationRoutes);
    app.use(errorHandler);
    const unknown = await request(app).get('/v/check/7K3M-9QXT-4HBD');
    expect(unknown.status).toBe(200);
    expect(unknown.body.data.status).toBe('not_found');
    expect((await request(app).post('/v/issue').send(client())).status).toBe(401);
  });
});
