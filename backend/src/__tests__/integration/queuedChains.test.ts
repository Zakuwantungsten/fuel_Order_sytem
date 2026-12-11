jest.mock('expo-server-sdk', () => ({ Expo: class { static isExpoPushToken() { return false; } } }));

import request from 'supertest';
import express, { Express } from 'express';
import { createTestUser, createTestFuelRecord, createTestDeliveryOrder, generateTestToken } from '../helpers/testUtils';
import { errorHandler } from '../../middleware/errorHandler';
import fuelRecordRoutes from '../../routes/fuelRecordRoutes';

const createTestApp = (): Express => {
  const app = express();
  app.use(express.json());
  app.use('/api/fuel-records', fuelRecordRoutes);
  app.use(errorHandler);
  return app;
};

describe('GET /api/fuel-records/queued-chains', () => {
  let app: Express;
  let adminToken: string;

  beforeAll(() => {
    app = createTestApp();
  });

  beforeEach(async () => {
    const admin = await createTestUser({ username: 'qcadmin', email: 'qcadmin@test.com', role: 'admin' });
    adminToken = generateTestToken(admin._id.toString(), admin.username, admin.role);
  });

  it('returns active + queued journeys per truck in queue order with DO details', async () => {
    await createTestDeliveryOrder({ doNumber: 'A100', truckNo: 'T111 AAA', date: '2026-12-01', clientName: 'Acme' });
    await createTestDeliveryOrder({ doNumber: 'Q200', truckNo: 'T111 AAA', date: '2026-12-05' });
    await createTestFuelRecord({ truckNo: 'T111 AAA', goingDo: 'A100', journeyStatus: 'active' });
    await createTestFuelRecord({ truckNo: 'T111 AAA', goingDo: 'Q300', journeyStatus: 'queued', queueOrder: 2 });
    await createTestFuelRecord({ truckNo: 'T111 AAA', goingDo: 'Q200', journeyStatus: 'queued', queueOrder: 1 });
    // Excluded: cancelled queued, completed, and a truck with no queue
    await createTestFuelRecord({ truckNo: 'T111 AAA', goingDo: 'X1', journeyStatus: 'queued', queueOrder: 3, isCancelled: true });
    await createTestFuelRecord({ truckNo: 'T111 AAA', goingDo: 'C1', journeyStatus: 'completed' });
    await createTestFuelRecord({ truckNo: 'T222 BBB', goingDo: 'B1', journeyStatus: 'active' });

    const res = await request(app)
      .get('/api/fuel-records/queued-chains')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const { chains } = res.body.data;
    expect(chains).toHaveLength(1);
    const chain = chains[0];
    expect(chain.truckNo).toBe('T111 AAA');
    expect(chain.current.goingDo).toBe('A100');
    expect(chain.current.goingDoDetails.clientName).toBe('Acme');
    expect(chain.queued.map((j: any) => j.goingDo)).toEqual(['Q200', 'Q300']);
    expect(chain.queued[0].goingDoDetails.date).toBe('2026-12-05');
    expect(chain.queued[1].goingDoDetails).toBeNull();
  });

  it('scopes drivers to their own truck', async () => {
    const driver = await createTestUser({ username: 'T333 CCC', email: 'qcdriver@test.com', role: 'driver' });
    const driverToken = generateTestToken(driver._id.toString(), driver.username, driver.role);
    await createTestFuelRecord({ truckNo: 'T111 AAA', goingDo: 'Q9', journeyStatus: 'queued', queueOrder: 1 });

    const res = await request(app)
      .get('/api/fuel-records/queued-chains')
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(200);
    expect(res.body.data.chains).toHaveLength(0);
  });
});
