/** Security digest accuracy + the hardening controls added alongside it. */
// The dev .env holds live mail credentials — make outbound mail/webhooks impossible here.
jest.mock('nodemailer');
jest.mock('axios');
// ESM-only package Jest cannot parse; push is irrelevant here.
jest.mock('expo-server-sdk', () => ({ Expo: class {} }));

import express from 'express';
import request from 'supertest';
import { securityAlertService } from '../../../services/securityAlertService';
import { emailService } from '../../../services/emailService';
import { runSecurityDigest } from '../../../jobs/securityDigest';
import { SecurityEvent } from '../../../models/SecurityEvent';
import { BlockedIP } from '../../../models/BlockedIP';
import { PendingOTP } from '../../../models/PendingOTP';
import { User, DriverCredential } from '../../../models';
import { config, findWeakProductionConfig } from '../../../config';
import { isBlockedPath } from '../../../middleware/attackPatternMiddleware';
import { findQueryAttack, findBodyAttack, queryPayloadGuard, bodyPayloadGuard } from '../../../middleware/payloadGuard';
import BlocklistService from '../../../services/blocklistService';
import mfaService from '../../../services/mfaService';
import authRoutes from '../../../routes/authRoutes';
import { errorHandler } from '../../../middleware/errorHandler';
import { generateAccessToken } from '../../../utils/jwt';
import { invalidateAuthUserCache } from '../../../middleware/auth';

const DAY = 86_400_000;
const app = express();
app.use(express.json());
app.use('/auth', authRoutes);
app.use(errorHandler);

const makeUser = (over = {}) =>
  User.create({
    username: 'clerk1', email: 'clerk1@test.com', password: 'Old-Passw0rd!x', firstName: 'A', lastName: 'B',
    role: 'clerk', isActive: true, isDeleted: false, ...over,
  });

beforeEach(() => {
  BlocklistService._clearMemory();
  invalidateAuthUserCache();
  // No network: breached-password lookups fail open, mail is captured per test.
  jest.spyOn(global, 'fetch').mockRejectedValue(new Error('offline'));
  jest.spyOn(emailService, 'sendPasswordChangedEmail').mockResolvedValue(undefined as any);
  jest.spyOn(emailService, 'sendCriticalEmail').mockResolvedValue(undefined);
});

describe('security digest', () => {
  const seedReturningScanner = async () => {
    // Banned a week ago; still knocking today. This is what produced the "0 0 0" email.
    await BlockedIP.create({ ip: '203.0.113.9', reason: 'honeypot', blockedAt: new Date(Date.now() - 7 * DAY) });
    await SecurityEvent.insertMany(
      Array.from({ length: 12 }, () => ({
        ip: '203.0.113.9', url: '/x', eventType: 'ip_blocked', severity: 'high', blocked: true,
      })),
    );
    await SecurityEvent.create({
      ip: '203.0.113.7', url: '/old', eventType: 'path_blocked', severity: 'high',
      timestamp: new Date(Date.now() - 3 * DAY),
    });
  };

  it('counts repeat attacks from IPs banned before the period', async () => {
    await seedReturningScanner();
    const d = await securityAlertService.buildDigest(DAY);
    expect(d.totalBlocks).toBe(0);
    expect(d.blockedRequests).toBe(12);
    expect(d.activeBans).toBe(1);
    expect(d.detections).toEqual([{ type: 'ip_blocked', count: 12 }]);
    expect(d.topSources).toEqual([{ ip: '203.0.113.9', requests: 12, types: ['ip_blocked'] }]);
  });

  it('renders those figures and escapes request-derived text', async () => {
    await seedReturningScanner();
    await SecurityEvent.create({ ip: '<img src=x>', url: '/', eventType: 'path_blocked', severity: 'high' });
    const html = (emailService as any).generateSecurityDigestEmail(await securityAlertService.buildDigest(DAY));
    expect(html).toContain('>13</div>');
    expect(html).toContain('203.0.113.9');
    expect(html).not.toContain('<img src=x>');
  });

  it('sends on a quiet day unless told not to', async () => {
    const send = jest.spyOn(emailService, 'sendSecurityDigest').mockResolvedValue(undefined);
    await runSecurityDigest();
    expect(send).toHaveBeenCalledTimes(1);
    (config as any).securityDigestSendWhenQuiet = false;
    await runSecurityDigest();
    (config as any).securityDigestSendWhenQuiet = true;
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('gate patterns', () => {
  it.each([
    '/.env', '/%2e%65nv', '/%252e%2565nv', '//.env', '/api/.env', '/.aws/credentials', '/phpinfo.php',
    '/.claude/settings.json', '/backup.tar.gz', '/backup.zip', '/id_rsa', '/actuator/env',
  ])('blocks %s', (p) => expect(isBlockedPath(p)).toBe(true));

  it.each([
    '/api/v1/backup', '/api/v1/admin/backups/abc/download', '/api/v1/system-admin/r2-backups',
    '/api/v1/delivery-orders', '/api/v1/lpo-documents/workbooks/2026/export', '/api/v1/auth/login',
    '/api/v1/yard-fuel/truck/T123%20ABC', '/api/v1/system-admin/firewall/honeypot-config', '/api/v1/fuel-records/%E0%A4%A',
  ])('allows %s', (p) => expect(isBlockedPath(p)).toBe(false));

  it.each(["q=1'%20OR%20'1'='1", 'q=%24%7Bjndi:ldap://x%7D', 'f=..%2f..%2fetc', 'q=1+union+select+2'])(
    'flags query %s', (q) => expect(findQueryAttack(q)).not.toBeNull());

  it.each(['q=select fuel from depot', 'search=T123 ABC', "name=O'Brien and sons", 'stations=LAKE NDOLA,LAKE KAPIRI', 'q=DAR and 2 trucks'])(
    'accepts query %s', (q) => expect(findQueryAttack(q)).toBeNull());

  it('checks nested bodies without tripping on ordinary notes', () => {
    expect(findBodyAttack({ a: [{ b: '${jndi:ldap://x}' }] })).not.toBeNull();
    expect(findBodyAttack({ notes: "Driver's subprocess; select pump 2 -- ok", liters: 40 })).toBeNull();
  });

  it('refuses the request without banning a possibly shared address', async () => {
    const guarded = express();
    guarded.use(queryPayloadGuard, express.json(), bodyPayloadGuard);
    guarded.get('/x', (_q, r) => { r.json({ ok: true }); });
    guarded.post('/x', (_q, r) => { r.json({ ok: true }); });
    await request(guarded).get('/x?q=%24%7Bjndi:x%7D').expect(400);
    await request(guarded).post('/x').send({ a: '${jndi:x}' }).expect(400);
    await request(guarded).get('/x?q=hello').expect(200);
    expect(await BlockedIP.countDocuments()).toBe(0);
  });
});

describe('accounts', () => {
  const intruder = {
    username: 'intruder', email: 'i@test.com', password: 'Whatever-123!', firstName: 'X', lastName: 'Y', role: 'super_admin',
  };

  it('refuses registration to the public and to non-super-admins', async () => {
    await request(app).post('/auth/register').send(intruder).expect(401);
    const u = await makeUser();
    const token = generateAccessToken({ userId: u.id, username: u.username, role: u.role });
    await request(app).post('/auth/register').set('Authorization', `Bearer ${token}`).send(intruder).expect(403);
    expect(await User.countDocuments({ username: 'intruder' })).toBe(0);
  });

  it('password change revokes older sessions and keeps this device signed in', async () => {
    const u = await makeUser();
    const jwt = require('jsonwebtoken');
    const old = jwt.sign({ userId: u.id, username: u.username, role: u.role, iat: Math.floor(Date.now() / 1000) - 60 }, config.jwtSecret, { expiresIn: '1h' });
    await request(app).get('/auth/me').set('Authorization', `Bearer ${old}`).expect(200);
    const res = await request(app).post('/auth/change-password').set('Authorization', `Bearer ${old}`)
      .send({ currentPassword: 'Old-Passw0rd!x', newPassword: 'New-Passw0rd!y' }).expect(200);
    await request(app).get('/auth/me').set('Authorization', `Bearer ${old}`).expect(401);
    await request(app).get('/auth/me').set('Authorization', `Bearer ${res.body.data.accessToken}`).expect(200);
    await request(app).post('/auth/refresh').send({ refreshToken: res.body.data.refreshToken }).expect(200);
  });

  it('only reveals a ban to someone who knows the password', async () => {
    await makeUser({ isBanned: true });
    await request(app).post('/auth/login').send({ username: 'clerk1', password: 'wrong' }).expect(401);
    await request(app).post('/auth/login').send({ username: 'clerk1', password: 'Old-Passw0rd!x' }).expect(403);
  });

  it('locks a truck after 5 wrong PINs, and a correct PIN works beforehand', async () => {
    await DriverCredential.create({ truckNo: 'T123 ABC', pin: '4821', isActive: true, createdBy: 't' });
    const login = (password: string) => request(app).post('/auth/login').send({ username: 'T123 ABC', password });
    expect((await login('4821')).status).toBe(200);
    for (let i = 0; i < 5; i += 1) expect((await login('0000')).status).toBe(401);
    expect((await login('4821')).status).toBe(403);
  });

  it('kills an emailed code after 5 wrong guesses', async () => {
    const userId = (await makeUser()).id;
    const bcrypt = require('bcryptjs');
    await PendingOTP.create({ userId, type: 'email', hashedOTP: await bcrypt.hash('123456', 4), expiresAt: new Date(Date.now() + 60_000) });
    for (let i = 0; i < 5; i += 1) expect(await mfaService.verifyPendingOTP(userId, 'email', '000000')).toBe(false);
    expect(await mfaService.verifyPendingOTP(userId, 'email', '123456')).toBe(false);
  });
});

it('reports weak production config without printing values', () => {
  const problems = findWeakProductionConfig({
    NODE_ENV: 'production', JWT_SECRET: 'change-me', JWT_REFRESH_SECRET: 'change-me', CORS_ORIGIN: 'http://localhost:3000',
  } as any);
  expect(problems.length).toBeGreaterThanOrEqual(5);
  expect(problems.join()).not.toContain('change-me');
});
