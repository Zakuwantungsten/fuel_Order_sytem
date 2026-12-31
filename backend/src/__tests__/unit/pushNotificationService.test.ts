/** Phone notifications survive brief failures and are not sent twice. */
const mockSend = jest.fn();
jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken(): boolean { return true; }
    chunkPushNotifications = (messages: unknown[]) => messages.map((m) => [m]);
    sendPushNotificationsAsync = mockSend;
  },
}));

import { PushSubscription } from '../../models/PushSubscription';
import { sendPushDirect } from '../../services/pushNotificationService';

const OK = [{ status: 'ok', id: 'x' }];
const sentTo = () => mockSend.mock.calls.map(([chunk]) => chunk[0].to);
const addPhone = (userId: string, expoPushToken: string) =>
  PushSubscription.create({ userId, role: 'manager', platform: 'expo', expoPushToken, endpoint: expoPushToken });
const send = () => sendPushDirect(['m1'], { title: 'New LPO', body: 'LPO 1/26' });

beforeEach(async () => {
  mockSend.mockReset();
  // Run retry waits and timeouts immediately; everything else keeps its real timer.
  const real = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: (...a: any[]) => void, ms?: number, ...args: any[]) =>
    real(fn, [1_000, 3_000, 10_000, 30_000].includes(ms ?? 0) ? 20 : ms, ...args)) as any);
  await addPhone('m1', 'A');
});
afterEach(() => jest.restoreAllMocks());

it('retries when Expo cannot be reached, and sends only once', async () => {
  mockSend.mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValue(OK);
  await send();
  expect(sentTo()).toEqual(['A', 'A']);
});

it('does not wait forever for a stuck request', async () => {
  mockSend.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(OK);
  await send();
  expect(mockSend).toHaveBeenCalledTimes(2);
});

it('still notifies the other phones when one batch is rejected, without repeating it', async () => {
  await addPhone('m1', 'B');
  mockSend.mockRejectedValueOnce(Object.assign(new Error('bad request'), { statusCode: 400 })).mockResolvedValue(OK);
  await send();
  expect(sentTo().sort()).toEqual(['A', 'B']);
});

it('forgets phones that uninstalled the app', async () => {
  mockSend.mockResolvedValue([{ status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } }]);
  await send();
  expect(await PushSubscription.countDocuments()).toBe(0);
});
