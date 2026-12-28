/** Per-device sessions, forced logout, and what drivers and managers may read. */
jest.mock('nodemailer');
jest.mock('axios');
jest.mock('expo-server-sdk', () => ({ Expo: class {} }));

import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { config } from '../../../config';
import { DriverCredential, FuelRecord, SystemConfig, User } from '../../../models';
import { PushSubscription } from '../../../models/PushSubscription';
import { errorHandler } from '../../../middleware/errorHandler';
import { invalidateAuthUserCache, isTokenStillValid } from '../../../middleware/auth';
import { isDriverRequestAllowed } from '../../../middleware/driverAccess';
import { invalidateJourneyConfigCache } from '../../../services/journeyService';
import { hashToken } from '../../../services/sessionService';
import BlocklistService from '../../../services/blocklistService';
import * as websocket from '../../../services/websocket';
import authRoutes from '../../../routes/authRoutes';
import userRoutes from '../../../routes/userRoutes';
import lpoSummaryRoutes from '../../../routes/lpoSummaryRoutes';
import fuelRecordRoutes from '../../../routes/fuelRecordRoutes';
import deliveryOrderRoutes from '../../../routes/deliveryOrderRoutes';
import tangaLPORoutes from '../../../routes/tangaLPORoutes';
import darLPORoutes from '../../../routes/darLPORoutes';
import { createTestFuelRecord, createTestLPOEntry } from '../../helpers/testUtils';

const app = express();
app.use(express.json());
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/lpo-documents', lpoSummaryRoutes);
app.use('/api/v1/fuel-records', fuelRecordRoutes);
app.use('/api/v1/delivery-orders', deliveryOrderRoutes);
app.use('/api/v1/tanga-lpo', tangaLPORoutes);
app.use('/api/v1/dar-lpo', darLPORoutes);
app.use(errorHandler);

const PASSWORD = 'Old-Passw0rd!x';
const MOBILE = 'FuelOrderMobile/1.0 (Expo)';

const makeUser = (over = {}) =>
  User.create({
    username: 'station1', email: 'station1@test.com', password: PASSWORD, firstName: 'A', lastName: 'B',
    role: 'manager', station: 'LAKE KAPIRI', isActive: true, isDeleted: false, ...over,
  });
const login = async (username = 'station1', password = PASSWORD) =>
  (await request(app).post('/api/v1/auth/login').set('User-Agent', MOBILE).send({ username, password }).expect(200)).body.data;
const refresh = (refreshToken: string) =>
  request(app).post('/api/v1/auth/refresh').set('User-Agent', MOBILE).send({ refreshToken });
const get = (path: string, token: string) =>
  request(app).get(`/api/v1${path}`).set('Authorization', `Bearer ${token}`);
const put = (path: string, token: string, body: object) =>
  request(app).put(`/api/v1${path}`).set('Authorization', `Bearer ${token}`).send(body);

/** Make a token look as if it was issued a minute ago. */
const aged = (token: string) => {
  const { iat: _iat, ...claims } = jwt.decode(token) as any;
  return jwt.sign({ ...claims, iat: Math.floor(Date.now() / 1000) - 60 }, config.jwtSecret);
};

beforeEach(() => {
  BlocklistService._clearMemory();
  invalidateAuthUserCache();
  invalidateJourneyConfigCache();
  jest.spyOn(global, 'fetch').mockRejectedValue(new Error('offline'));
});

describe('one login on several phones', () => {
  it('keeps every phone signed in through refreshes and another phone logging out', async () => {
    await makeUser();
    const a = await login();
    const b = await login();

    const a2 = (await refresh(a.refreshToken).expect(200)).body.data;
    const b2 = (await refresh(b.refreshToken).expect(200)).body.data;

    await request(app).post('/api/v1/auth/logout').set('Authorization', `Bearer ${b2.accessToken}`).expect(200);
    await refresh(b2.refreshToken).expect(401);
    const a3 = (await refresh(a2.refreshToken).expect(200)).body.data;
    await get('/auth/me', a3.accessToken).expect(200);
  });

  it('survives lost replies, but refuses a token once its replacement was used', async () => {
    await makeUser();
    const t0 = (await login()).refreshToken;
    await refresh(t0).expect(200); // reply never reached the phone
    const t1 = (await refresh(t0).expect(200)).body.data.refreshToken;
    const t2 = (await refresh(t1).expect(200)).body.data.refreshToken;
    if (t0 !== t1) await refresh(t0).expect(401);
    expect(t2).toBeDefined();
  });

  it('handles parallel refreshes with the same token', async () => {
    await makeUser();
    const t0 = (await login()).refreshToken;
    const replies = await Promise.all([refresh(t0), refresh(t0), refresh(t0)]);
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200]);
    await refresh(replies[2].body.data.refreshToken).expect(200);
  });

  it('gives mobile a one-year refresh token', async () => {
    await makeUser();
    const { exp, iat } = jwt.decode((await login()).refreshToken) as any;
    expect(exp - iat).toBe(365 * 86_400);
  });

  it('carries over phones that signed in before this change, including on retry', async () => {
    const u = await makeUser();
    const legacy = jwt.sign({ userId: u.id, username: u.username, role: u.role }, config.jwtRefreshSecret, { expiresIn: '7d' });
    await User.updateOne({ _id: u._id }, { refreshToken: hashToken(legacy) });
    await login(); // another phone signing in must not cut the old one off
    await refresh(legacy).expect(200);
    const next = (await refresh(legacy).expect(200)).body.data.refreshToken;
    await refresh(next).expect(200);
    await refresh(legacy).expect(401);
  });

  it('works the same for truck logins', async () => {
    await DriverCredential.create({ truckNo: 'T123 ABC', pin: '4821', isActive: true, createdBy: 't' });
    const a = await login('T123 ABC', '4821');
    const b = await login('T123 ABC', '4821');
    await request(app).post('/api/v1/auth/logout').set('Authorization', `Bearer ${b.accessToken}`).expect(200);
    await refresh(b.refreshToken).expect(401);
    await refresh(a.refreshToken).expect(200);
  });
});

describe('"allow multiple sessions" turned off', () => {
  const webLogin = async () =>
    (await request(app).post('/api/v1/auth/login').set('User-Agent', 'Mozilla/5.0 Chrome')
      .send({ username: 'station1', password: PASSWORD }).expect(200)).body.data;

  it('limits the website to one session and never affects phones', async () => {
    await SystemConfig.create({
      configType: 'system_settings', systemSettings: { session: { allowMultipleSessions: false } }, lastUpdatedBy: 't',
    } as any);
    await makeUser();
    const ended = jest.spyOn(websocket, 'emitSessionsEnded');
    const everyone = jest.spyOn(websocket, 'emitToUser');
    const web1 = await webLogin();
    const phones = [await login(), await login()];
    await refresh(web1.refreshToken).expect(200); // phones signing in leave the website alone
    expect(ended).not.toHaveBeenCalled();

    const web2 = await webLogin();
    await refresh(web1.refreshToken).expect(401);
    await refresh(web2.refreshToken).expect(200);
    for (const p of phones) await refresh(p.refreshToken).expect(200);
    expect(ended.mock.calls.map((c) => c[0])).toEqual([[(jwt.decode(web1.accessToken) as any).sid]]);
    expect(everyone).not.toHaveBeenCalled();
  });
});

describe('admin actions', () => {
  const asAdmin = async () => {
    await makeUser({ username: 'root', email: 'root@test.com', role: 'super_admin', station: undefined });
    return (await login('root')).accessToken as string;
  };
  const body = (over = {}) => ({
    username: 'station1', email: 'station1@test.com', firstName: 'A', lastName: 'B', role: 'manager',
    station: 'LAKE KAPIRI', isActive: true, ...over,
  });

  it('does not interrupt the user for a simple profile edit', async () => {
    const u = await makeUser();
    const phone = await login();
    const admin = await asAdmin();
    const emit = jest.spyOn(websocket, 'emitToUser');
    await put(`/users/${u.id}`, admin, body({ firstName: 'Renamed' })).expect(200);
    expect(emit).not.toHaveBeenCalled();
    await get('/auth/me', phone.accessToken).expect(200);
    await refresh(phone.refreshToken).expect(200);

    await put(`/users/${u.id}`, admin, body({ station: 'LAKE NDOLA' })).expect(200);
    expect(emit.mock.calls.map((c) => c[2].type)).toEqual(['account_updated']);
    await refresh(phone.refreshToken).then((r) => expect([200, 401]).toContain(r.status));
  });

  it.each(['ban', 'toggle-status', 'deactivate-by-edit', 'delete', 'reset-password'])('%s signs out every phone', async (action) => {
    const u = await makeUser();
    const phones = [await login(), await login()];
    const oldAccess = aged(phones[0].accessToken);
    await get('/auth/me', oldAccess).expect(200);
    await PushSubscription.create({ userId: u.id, role: 'manager', platform: 'expo', expoPushToken: 'ExponentPushToken[x]', endpoint: 'x' });
    const admin = await asAdmin();
    const auth = (r: request.Test) => r.set('Authorization', `Bearer ${admin}`);
    if (action === 'ban') await auth(request(app).post(`/api/v1/users/${u.id}/ban`)).send({ reason: 'test' }).expect(200);
    if (action === 'toggle-status') await auth(request(app).patch(`/api/v1/users/${u.id}/toggle-status`)).expect(200);
    if (action === 'deactivate-by-edit') await put(`/users/${u.id}`, admin, body({ isActive: false })).expect(200);
    if (action === 'delete') await auth(request(app).delete(`/api/v1/users/${u.id}`)).expect(200);
    if (action === 'reset-password') await auth(request(app).post(`/api/v1/users/${u.id}/reset-password`)).send({}).expect(200);

    for (const p of phones) await refresh(p.refreshToken).expect(401);
    expect([401, 403]).toContain((await get('/auth/me', oldAccess)).status);
    expect(await isTokenStillValid(jwt.decode(oldAccess) as any)).toBe(false);
    expect(await PushSubscription.countDocuments({ userId: u.id })).toBe(0);
  });
});

describe('driver access', () => {
  const driver = { userId: 'driver_T123_ABC', username: 'T123 ABC' };
  const allowed = (path: string, method = 'GET') => isDriverRequestAllowed(driver, method, path);

  it('allows only the driver portal, for the driver\'s own truck', async () => {
    for (const p of [
      '/api/v1/auth/me', '/api/v1/notifications', '/api/v1/config/branding', '/api/v1/fuel-records?limit=100',
      '/api/v1/lpo-documents/driver-entries/T123%20ABC?limit=10', '/api/lpo-documents/driver-entries/t123-abc',
      '/api/v1/delivery-orders/truck/T123%20ABC/current-journey',
    ]) expect([p, await allowed(p)]).toEqual([p, true]);

    for (const p of [
      '/api/v1/lpo-documents', '/api/v1/lpo-documents/507f1f77bcf86cd799439011', '/api/v1/lpo-documents/lpo/1%2F26',
      '/api/v1/lpo-documents/driver-entries/T999%20XYZ', '/api/v1/lpo-documents/driver-entries/%E0%A4%A',
      '/api/v1/delivery-orders', '/api/v1/delivery-orders/truck/T999%20XYZ/current-journey',
      '/api/v1/fuel-records/507f1f77bcf86cd799439011', '/api/v1/driver-accounts', '/api/v1/dashboard/stats', '/api/v1/users',
      '/api/v1/tanga-lpo', '/api/v1/yard-fuel',
    ]) expect([p, await allowed(p)]).toEqual([p, false]);
    expect(await allowed('/api/v1/fuel-records', 'POST')).toBe(false);
  });

  it('cannot read another truck by changing the filter', async () => {
    await DriverCredential.create({ truckNo: 'T123 ABC', pin: '4821', isActive: true, createdBy: 't' });
    await createTestFuelRecord({ truckNo: 'T123-ABC', goingDo: '1/25' });
    await createTestFuelRecord({ truckNo: 'T999 XYZ', goingDo: '2/25' });
    expect(await FuelRecord.countDocuments()).toBe(2);
    const { accessToken } = await login('T123 ABC', '4821');
    for (const q of ['', '?truckNo=T999%20XYZ', '?search=T999', '?truckNo=T123%20ABC']) {
      const text = JSON.stringify((await get(`/fuel-records${q}`, accessToken).expect(200)).body);
      expect(text).not.toContain('T999');
      if (!q.includes('T999')) expect(text).toContain('T123-ABC');
    }
    await get('/lpo-documents', accessToken).expect(403);
  });
});

describe('manager access', () => {
  it('limits single LPOs to the station and date window, and finds cancelled ones', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const mine = await createTestLPOEntry({ lpoNo: '4258/26', date: today, dieselAt: 'LAKE KAPIRI' });
    mine.entries[0].isCancelled = true;
    await mine.save();
    const other = await createTestLPOEntry({ lpoNo: '4259/26', date: today, dieselAt: 'LAKE NDOLA' });
    const old = await createTestLPOEntry({ lpoNo: '0001/20', date: '2020-01-01', dieselAt: 'LAKE KAPIRI' });
    await SystemConfig.create({ configType: 'journey_config', journeyConfig: { managerLpoLookbackDays: 30 }, lastUpdatedBy: 't' } as any);
    await makeUser();
    const { accessToken: t } = await login();

    await get(`/lpo-documents/${mine.id}`, t).expect(200);
    await get('/lpo-documents/lpo/4258%2F26', t).expect(200);
    for (const id of [other.id, old.id]) await get(`/lpo-documents/${id}`, t).expect(404);
    await get('/lpo-documents/lpo/4259%2F26', t).expect(404);
    await get(`/lpo-documents/${other.id}/pdf`, t).expect(404);
    for (const p of ['', '/workbooks', '/workbooks/2026', '/summary-entries', '/summary-export/month', '/find-at-checkpoint'])
      expect([p, (await get(`/lpo-documents${p}`, t)).status]).toEqual([p, 403]);

    // What the app does when a notification is tapped.
    const found = (await get('/lpo-documents/entries?search=4258%2F26&limit=30', t).expect(200)).body.data.data;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ lpoNo: '4258/26', isCancelled: true });
    expect((await get('/lpo-documents/entries?search=4259%2F26', t).expect(200)).body.data.data).toHaveLength(0);
  });

  it.each(['manager', 'station_manager'])('%s is read-only and cannot see delivery orders or fuel records', async (role) => {
    const lpo = await createTestLPOEntry({ dieselAt: 'LAKE KAPIRI', truckNo: 'T123 ABC' });
    await makeUser({ role });
    const { accessToken: t } = await login();
    const post = (path: string) => request(app).post(`/api/v1${path}`).set('Authorization', `Bearer ${t}`).send({});
    for (const p of [
      '/lpo-documents', '/lpo-documents/cancel-truck', '/lpo-documents/amend-truck', '/lpo-documents/forward',
      `/lpo-documents/${lpo.id}/cancel-all`, '/tanga-lpo', '/dar-lpo/cancel-entry', '/fuel-records', '/delivery-orders',
    ]) expect([p, (await post(p)).status]).toEqual([p, 403]);
    await put(`/lpo-documents/${lpo.id}`, t, { station: 'LAKE NDOLA' }).expect(403);
    for (const p of ['/delivery-orders', '/delivery-orders/truck/T123%20ABC', '/fuel-records', '/fuel-records/truck/T123%20ABC'])
      expect([p, (await get(p, t)).status]).toEqual([p, 403]);
    await get('/lpo-documents/entries', t).expect(200);

    await makeUser({ username: 'sup', email: 'sup@test.com', role: 'supervisor', station: undefined });
    const sup = (await login('sup')).accessToken;
    await get('/delivery-orders', sup).expect(200);
    await get('/fuel-records', sup).expect(200);
  });

  it('cannot move itself to another station, and office roles keep full access', async () => {
    const lpo = await createTestLPOEntry({ dieselAt: 'LAKE NDOLA' });
    const u = await makeUser();
    await put('/auth/me', (await login()).accessToken, { firstName: 'New', station: 'LAKE NDOLA' }).expect(200);
    expect(await User.findById(u.id).lean()).toMatchObject({ firstName: 'New', station: 'LAKE KAPIRI' });

    await makeUser({ username: 'maker', email: 'maker@test.com', role: 'fuel_order_maker', station: undefined });
    const { accessToken } = await login('maker');
    await get('/lpo-documents', accessToken).expect(200);
    await get(`/lpo-documents/${lpo.id}`, accessToken).expect(200);
  });
});
