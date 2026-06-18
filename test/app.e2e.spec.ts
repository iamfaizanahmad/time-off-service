import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Server } from 'http';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { createMockHcm, MockHcmStore } from '../mock-hcm/mock-hcm';

/**
 * End-to-end tests exercising the full HTTP surface of the service against a
 * real (in-process) mock HCM server. Covers the assignment's headline
 * scenarios: happy path, insufficient balance, anniversary bonus, concurrency,
 * a faulty HCM, batch reconciliation, idempotency, and HCM downtime.
 */
describe('Time-Off Microservice (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let hcmServer: Server;
  let store: MockHcmStore;
  let hcmPort: number;

  /** Boot a fresh app wired to a fresh mock HCM, with the given env flags. */
  const boot = async (env: Record<string, string> = {}) => {
    const mock = createMockHcm();
    store = mock.store;
    hcmServer = await new Promise<Server>((resolve) => {
      const s = mock.app.listen(0, () => resolve(s));
    });
    hcmPort = (hcmServer.address() as any).port;

    process.env.DATABASE_PATH = ':memory:';
    process.env.HCM_BASE_URL = `http://localhost:${hcmPort}`;
    process.env.HCM_VERIFY_BEFORE_COMMIT =
      env.HCM_VERIFY_BEFORE_COMMIT ?? 'true';
    process.env.HCM_VERIFY_AFTER_COMMIT = env.HCM_VERIFY_AFTER_COMMIT ?? 'true';
    process.env.HCM_TIMEOUT_MS = env.HCM_TIMEOUT_MS ?? '5000';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true }),
    );
    await app.init();
    httpServer = app.getHttpServer();
  };

  /** Populate the service's local cache from the HCM (as a batch sync would). */
  const seedLocal = (employeeId: string, locationId: string) =>
    request(httpServer)
      .post('/sync/hcm/refresh')
      .send({ employeeId, locationId })
      .expect(201);

  const shutdown = async () => {
    if (app) await app.close();
    if (hcmServer) await new Promise((r) => hcmServer.close(() => r(null)));
  };

  afterEach(shutdown);

  it('happy path: create -> approve -> balance debited', async () => {
    await boot();
    store.balances.set('emp-1::loc-1', 10);
    await seedLocal('emp-1', 'loc-1');

    const created = await request(httpServer)
      .post('/time-off-requests')
      .send({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        days: 3,
        startDate: '2026-02-01',
        endDate: '2026-02-03',
      })
      .expect(201);
    expect(created.body.status).toBe('PENDING');

    // Available reflects the hold immediately.
    const held = await request(httpServer)
      .get('/employees/emp-1/balances?locationId=loc-1')
      .expect(200);
    expect(held.body.availableBalance).toBe(7);

    const approved = await request(httpServer)
      .post(`/time-off-requests/${created.body.id}/approve`)
      .expect(201);
    expect(approved.body.status).toBe('APPROVED');
    expect(approved.body.hcmReference).toBeTruthy();

    const after = await request(httpServer)
      .get('/employees/emp-1/balances?locationId=loc-1')
      .expect(200);
    expect(after.body.syncedBalance).toBe(7);
    expect(store.balances.get('emp-1::loc-1')).toBe(7);
  });

  it('insufficient balance is rejected at creation', async () => {
    await boot();
    store.balances.set('emp-1::loc-1', 2);
    await seedLocal('emp-1', 'loc-1');
    await request(httpServer)
      .post('/time-off-requests')
      .send({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        days: 5,
        startDate: '2026-02-01',
        endDate: '2026-02-05',
      })
      .expect(422);
  });

  it('anniversary bonus: HCM balance grows independently and reconciles', async () => {
    await boot();
    store.balances.set('emp-1::loc-1', 10);
    // Seed local cache via a refresh.
    await request(httpServer)
      .post('/sync/hcm/refresh')
      .send({ employeeId: 'emp-1', locationId: 'loc-1' })
      .expect(201);

    // HCM grants a work-anniversary bonus out of band.
    store.balances.set('emp-1::loc-1', 15);

    // Batch corpus push reconciles the local cache.
    await request(httpServer)
      .post('/sync/hcm/batch')
      .send({ balances: [{ employeeId: 'emp-1', locationId: 'loc-1', balance: 15 }] })
      .expect(201);

    const view = await request(httpServer)
      .get('/employees/emp-1/balances?locationId=loc-1')
      .expect(200);
    expect(view.body.syncedBalance).toBe(15);
  });

  it('concurrency: two simultaneous requests cannot double-spend', async () => {
    await boot();
    store.balances.set('emp-1::loc-1', 5);
    await seedLocal('emp-1', 'loc-1');

    const mk = () =>
      request(httpServer).post('/time-off-requests').send({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        days: 4,
        startDate: '2026-02-01',
        endDate: '2026-02-04',
      });

    const [a, b] = await Promise.all([mk(), mk()]);
    const statuses = [a.status, b.status].sort();
    // Exactly one succeeds (201), the other is rejected (422).
    expect(statuses).toEqual([201, 422]);

    const view = await request(httpServer)
      .get('/employees/emp-1/balances?locationId=loc-1')
      .expect(200);
    expect(view.body.availableBalance).toBe(1);
  });

  it('faulty HCM: wrongly-accepted over-budget commit is flagged, cache stays truthful', async () => {
    // Disable the pre-commit refresh so the post-commit guard is exercised.
    await boot({ HCM_VERIFY_BEFORE_COMMIT: 'false' });
    store.balances.set('emp-1::loc-1', 5);
    await seedLocal('emp-1', 'loc-1');

    const created = await request(httpServer)
      .post('/time-off-requests')
      .send({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        days: 5,
        startDate: '2026-02-01',
        endDate: '2026-02-05',
      })
      .expect(201);

    // Drop the real HCM balance and turn on faulty mode so it wrongly accepts.
    store.balances.set('emp-1::loc-1', 2);
    store.mode.faulty = true;

    const approved = await request(httpServer)
      .post(`/time-off-requests/${created.body.id}/approve`)
      .expect(201);
    expect(approved.body.status).toBe('APPROVED');
    expect(approved.body.statusReason).toContain('flagged');

    // Our cache reconciled to the HCM's (negative) reported truth: 2 - 5 = -3.
    const view = await request(httpServer)
      .get('/employees/emp-1/balances?locationId=loc-1')
      .expect(200);
    expect(view.body.syncedBalance).toBe(-3);
  });

  it('pre-commit defense: stale cache is corrected and request rejected before HCM commit', async () => {
    await boot(); // verifyBeforeCommit defaults to true
    store.balances.set('emp-1::loc-1', 10);
    await seedLocal('emp-1', 'loc-1');
    const created = await request(httpServer)
      .post('/time-off-requests')
      .send({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        days: 8,
        startDate: '2026-02-01',
        endDate: '2026-02-08',
      })
      .expect(201);

    // HCM truth drops below the requested amount before approval.
    store.balances.set('emp-1::loc-1', 3);

    const result = await request(httpServer)
      .post(`/time-off-requests/${created.body.id}/approve`)
      .expect(201);
    expect(result.body.status).toBe('REJECTED');
    expect(store.balances.get('emp-1::loc-1')).toBe(3); // untouched by a commit
  });

  it('batch reconciliation overwrites local cache and prunes missing keys', async () => {
    await boot();
    await request(httpServer)
      .post('/sync/hcm/batch')
      .send({
        balances: [
          { employeeId: 'emp-1', locationId: 'loc-1', balance: 10 },
          { employeeId: 'emp-2', locationId: 'loc-1', balance: 5 },
        ],
      })
      .expect(201);

    // Next corpus omits emp-2 and changes emp-1; prune zeroes emp-2.
    const res = await request(httpServer)
      .post('/sync/hcm/batch')
      .send({
        prune: true,
        balances: [{ employeeId: 'emp-1', locationId: 'loc-1', balance: 8 }],
      })
      .expect(201);
    expect(res.body).toEqual({ updated: 1, pruned: 1 });

    const e1 = await request(httpServer).get(
      '/employees/emp-1/balances?locationId=loc-1',
    );
    const e2 = await request(httpServer).get(
      '/employees/emp-2/balances?locationId=loc-1',
    );
    expect(e1.body.syncedBalance).toBe(8);
    expect(e2.body.syncedBalance).toBe(0);
  });

  it('idempotency: duplicate create with same key places a single hold', async () => {
    await boot();
    store.balances.set('emp-1::loc-1', 10);
    await seedLocal('emp-1', 'loc-1');
    const body = {
      employeeId: 'emp-1',
      locationId: 'loc-1',
      days: 2,
      startDate: '2026-02-01',
      endDate: '2026-02-02',
      idempotencyKey: 'dup-key-1',
    };
    const first = await request(httpServer)
      .post('/time-off-requests')
      .send(body)
      .expect(201);
    const second = await request(httpServer)
      .post('/time-off-requests')
      .send(body)
      .expect(201);
    expect(second.body.id).toBe(first.body.id);

    const view = await request(httpServer).get(
      '/employees/emp-1/balances?locationId=loc-1',
    );
    expect(view.body.heldDays).toBe(2);
  });

  it('manager reject and employee cancel both release the hold', async () => {
    await boot();
    store.balances.set('emp-1::loc-1', 10);
    await seedLocal('emp-1', 'loc-1');

    const a = await request(httpServer)
      .post('/time-off-requests')
      .send({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        days: 3,
        startDate: '2026-02-01',
        endDate: '2026-02-03',
      })
      .expect(201);
    const rejected = await request(httpServer)
      .post(`/time-off-requests/${a.body.id}/reject`)
      .expect(201);
    expect(rejected.body.status).toBe('REJECTED');

    const b = await request(httpServer)
      .post('/time-off-requests')
      .send({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        days: 4,
        startDate: '2026-03-01',
        endDate: '2026-03-04',
      })
      .expect(201);
    const cancelled = await request(httpServer)
      .post(`/time-off-requests/${b.body.id}/cancel`)
      .expect(201);
    expect(cancelled.body.status).toBe('CANCELLED');

    // Both holds released -> full balance available again.
    const view = await request(httpServer)
      .get('/employees/emp-1/balances?locationId=loc-1')
      .expect(200);
    expect(view.body.availableBalance).toBe(10);
  });

  it('HCM unavailable: approval fails gracefully and request stays PENDING', async () => {
    await boot({ HCM_VERIFY_BEFORE_COMMIT: 'false' });
    store.balances.set('emp-1::loc-1', 10);
    await seedLocal('emp-1', 'loc-1');
    const created = await request(httpServer)
      .post('/time-off-requests')
      .send({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        days: 2,
        startDate: '2026-02-01',
        endDate: '2026-02-02',
      })
      .expect(201);

    store.mode.failCommit = true; // HCM goes down
    await request(httpServer)
      .post(`/time-off-requests/${created.body.id}/approve`)
      .expect(503);

    const still = await request(httpServer)
      .get(`/time-off-requests/${created.body.id}`)
      .expect(200);
    expect(still.body.status).toBe('PENDING');
  });
});
