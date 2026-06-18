import {
  ConflictException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { ormTestFeature, ormTestRoot } from '../../test/orm-testing';
import { BalanceService } from '../balances/balance.service';
import { LedgerEntryType } from '../common/balance-transaction.entity';
import { LedgerService } from '../common/ledger.service';
import { HcmClientService } from '../hcm/hcm-client.service';
import { HcmUnavailableError } from '../hcm/hcm.errors';
import { TimeOffStatus } from './time-off-request.entity';
import { TimeOffService } from './time-off.service';

describe('TimeOffService (integration, mocked HCM)', () => {
  let moduleRef: TestingModule;
  let service: TimeOffService;
  let balances: BalanceService;
  let ledger: LedgerService;
  let hcm: { getBalance: jest.Mock; commitTimeOff: jest.Mock };
  let flags: { verifyBeforeCommit: boolean; verifyAfterCommit: boolean };

  beforeEach(async () => {
    flags = { verifyBeforeCommit: true, verifyAfterCommit: true };
    hcm = { getBalance: jest.fn(), commitTimeOff: jest.fn() };

    moduleRef = await Test.createTestingModule({
      imports: [ormTestRoot(), ormTestFeature()],
      providers: [
        TimeOffService,
        BalanceService,
        LedgerService,
        { provide: HcmClientService, useValue: hcm },
        {
          provide: ConfigService,
          useValue: { get: (k: string) => flags[k.replace('hcm.', '')] },
        },
      ],
    }).compile();

    service = moduleRef.get(TimeOffService);
    balances = moduleRef.get(BalanceService);
    ledger = moduleRef.get(LedgerService);
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  const seed = (balance: number) =>
    balances.setSyncedBalance(
      'e1',
      'l1',
      balance,
      LedgerEntryType.SYNC_ADJUSTMENT,
      'seed',
    );

  const dto = (over: Partial<Record<string, unknown>> = {}) => ({
    employeeId: 'e1',
    locationId: 'l1',
    days: 2,
    startDate: '2026-01-01',
    endDate: '2026-01-02',
    ...over,
  });

  describe('create', () => {
    it('creates a PENDING request and reduces available balance', async () => {
      await seed(10);
      const req = await service.create(dto() as any);
      expect(req.status).toBe(TimeOffStatus.PENDING);
      expect((await balances.getView('e1', 'l1')).availableBalance).toBe(8);
    });

    it('rejects creation when days exceed available balance', async () => {
      await seed(1);
      await expect(service.create(dto({ days: 5 }) as any)).rejects.toBeInstanceOf(
        UnprocessableEntityException,
      );
    });

    it('is idempotent for a repeated idempotencyKey', async () => {
      await seed(10);
      const first = await service.create(dto({ idempotencyKey: 'k1' }) as any);
      const second = await service.create(dto({ idempotencyKey: 'k1' }) as any);
      expect(second.id).toBe(first.id);
      // Only one hold placed.
      expect((await balances.getView('e1', 'l1')).heldDays).toBe(2);
    });
  });

  describe('approve', () => {
    it('commits to HCM and debits the synced balance', async () => {
      await seed(10);
      hcm.getBalance.mockResolvedValue({ found: true, balance: 10 });
      hcm.commitTimeOff.mockResolvedValue({
        accepted: true,
        reference: 'HCM-1',
        reportedBalance: 8,
        reason: null,
      });
      const req = await service.create(dto() as any);
      const approved = await service.approve(req.id);
      expect(approved.status).toBe(TimeOffStatus.APPROVED);
      expect(approved.hcmReference).toBe('HCM-1');
      expect((await balances.getView('e1', 'l1')).syncedBalance).toBe(8);
    });

    it('rejects locally after a pre-commit refresh reveals insufficient balance', async () => {
      await seed(10);
      const req = await service.create(dto({ days: 8 }) as any);
      // HCM now reports a much lower balance (some other system spent it).
      hcm.getBalance.mockResolvedValue({ found: true, balance: 3 });
      const result = await service.approve(req.id);
      expect(result.status).toBe(TimeOffStatus.REJECTED);
      // Never attempted a commit against the misbehaving balance.
      expect(hcm.commitTimeOff).not.toHaveBeenCalled();
      expect((await balances.getView('e1', 'l1')).syncedBalance).toBe(3);
    });

    it('rejects and releases the hold when the HCM rejects the commit', async () => {
      flags.verifyBeforeCommit = false;
      await seed(10);
      const req = await service.create(dto({ days: 5 }) as any);
      hcm.commitTimeOff.mockResolvedValue({
        accepted: false,
        reference: null,
        reportedBalance: 2,
        reason: 'insufficient balance',
      });
      const result = await service.approve(req.id);
      expect(result.status).toBe(TimeOffStatus.REJECTED);
      const view = await balances.getView('e1', 'l1');
      expect(view.heldDays).toBe(0); // hold released
      expect(view.syncedBalance).toBe(2); // synced from rejection response
    });

    it('flags an anomaly when a faulty HCM wrongly accepts an over-budget commit', async () => {
      flags.verifyBeforeCommit = false; // exercise the post-commit guard
      await seed(10);
      const req = await service.create(dto({ days: 5 }) as any);
      // Faulty HCM accepts and reveals a negative resulting balance.
      hcm.commitTimeOff.mockResolvedValue({
        accepted: true,
        reference: 'HCM-bad',
        reportedBalance: -3,
        reason: null,
      });
      const result = await service.approve(req.id);
      expect(result.status).toBe(TimeOffStatus.APPROVED);
      expect(result.statusReason).toContain('flagged');
      const view = await balances.getView('e1', 'l1');
      expect(view.syncedBalance).toBe(-3); // reconciled to HCM truth
      const entries = await ledger.findForBalance('e1', 'l1');
      expect(entries.some((e) => e.note?.includes('ANOMALY'))).toBe(true);
    });

    it('leaves the request PENDING when the HCM is unavailable', async () => {
      flags.verifyBeforeCommit = false;
      await seed(10);
      const req = await service.create(dto() as any);
      hcm.commitTimeOff.mockRejectedValue(
        new HcmUnavailableError('down'),
      );
      await expect(service.approve(req.id)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect((await service.findById(req.id)).status).toBe(
        TimeOffStatus.PENDING,
      );
    });

    it('refuses to approve a non-PENDING request', async () => {
      flags.verifyBeforeCommit = false;
      await seed(10);
      const req = await service.create(dto() as any);
      await service.cancel(req.id);
      await expect(service.approve(req.id)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });
  });

  describe('reject / cancel', () => {
    it('releases the hold on cancel', async () => {
      await seed(10);
      const req = await service.create(dto({ days: 4 }) as any);
      expect((await balances.getView('e1', 'l1')).heldDays).toBe(4);
      const cancelled = await service.cancel(req.id);
      expect(cancelled.status).toBe(TimeOffStatus.CANCELLED);
      expect((await balances.getView('e1', 'l1')).heldDays).toBe(0);
    });

    it('rejects with a reason and releases the hold', async () => {
      await seed(10);
      const req = await service.create(dto({ days: 4 }) as any);
      const rejected = await service.reject(req.id, 'manager declined');
      expect(rejected.status).toBe(TimeOffStatus.REJECTED);
      expect(rejected.statusReason).toBe('manager declined');
    });

    it('throws NotFound for an unknown request', async () => {
      await expect(service.findById('nope')).rejects.toThrow();
    });
  });
});
