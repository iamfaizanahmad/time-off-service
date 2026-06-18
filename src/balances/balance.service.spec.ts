import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ormTestFeature, ormTestRoot } from '../../test/orm-testing';
import { LedgerService } from '../common/ledger.service';
import { LedgerEntryType } from '../common/balance-transaction.entity';
import {
  TimeOffRequest,
  TimeOffStatus,
} from '../time-off/time-off-request.entity';
import { BalanceService } from './balance.service';

describe('BalanceService (integration, in-memory sqlite)', () => {
  let moduleRef: TestingModule;
  let service: BalanceService;
  let dataSource: DataSource;

  beforeEach(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [ormTestRoot(), ormTestFeature()],
      providers: [BalanceService, LedgerService],
    }).compile();
    service = moduleRef.get(BalanceService);
    dataSource = moduleRef.get(DataSource);
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  const seed = (employeeId: string, locationId: string, balance: number) =>
    service.setSyncedBalance(
      employeeId,
      locationId,
      balance,
      LedgerEntryType.SYNC_ADJUSTMENT,
      'seed',
    );

  it('creates a zero balance on first access', async () => {
    const row = await service.getOrCreate('e1', 'l1');
    expect(row.syncedBalance).toBe(0);
  });

  it('throws NotFound when viewing an unknown balance', async () => {
    await expect(service.getView('ghost', 'l1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('computes available = synced - pending holds', async () => {
    await seed('e1', 'l1', 10);
    await dataSource.getRepository(TimeOffRequest).save({
      employeeId: 'e1',
      locationId: 'l1',
      days: 3,
      startDate: '2026-01-01',
      endDate: '2026-01-03',
      status: TimeOffStatus.PENDING,
    });
    const view = await service.getView('e1', 'l1');
    expect(view.syncedBalance).toBe(10);
    expect(view.heldDays).toBe(3);
    expect(view.availableBalance).toBe(7);
  });

  it('ignores non-PENDING requests when summing holds', async () => {
    await seed('e1', 'l1', 10);
    const repo = dataSource.getRepository(TimeOffRequest);
    await repo.save({
      employeeId: 'e1',
      locationId: 'l1',
      days: 3,
      startDate: '2026-01-01',
      endDate: '2026-01-03',
      status: TimeOffStatus.APPROVED,
    });
    expect(await service.sumPendingHolds('e1', 'l1')).toBe(0);
  });

  it('debits the synced balance on commit and writes a ledger entry', async () => {
    await seed('e1', 'l1', 10);
    const request = await dataSource.getRepository(TimeOffRequest).save({
      employeeId: 'e1',
      locationId: 'l1',
      days: 4,
      startDate: '2026-01-01',
      endDate: '2026-01-04',
      status: TimeOffStatus.PENDING,
    });
    await dataSource.transaction((m) => service.debitForCommit(m, request));
    const view = await service.getView('e1', 'l1');
    expect(view.syncedBalance).toBe(6);
    const ledger = await moduleRef
      .get(LedgerService)
      .findForBalance('e1', 'l1');
    expect(
      ledger.some((e) => e.type === LedgerEntryType.REQUEST_COMMIT && e.delta === -4),
    ).toBe(true);
  });

  it('records the signed delta when reconciling (anniversary bonus)', async () => {
    await seed('e1', 'l1', 10);
    const { delta } = await service.setSyncedBalance(
      'e1',
      'l1',
      15,
      LedgerEntryType.SYNC_ADJUSTMENT,
      'anniversary bonus',
    );
    expect(delta).toBe(5);
    expect((await service.getView('e1', 'l1')).syncedBalance).toBe(15);
  });

  it('reconciles a full corpus and can prune missing keys', async () => {
    await seed('e1', 'l1', 10);
    await seed('e2', 'l1', 5);
    const result = await service.reconcileBatch(
      [
        { employeeId: 'e1', locationId: 'l1', balance: 8 },
        { employeeId: 'e3', locationId: 'l1', balance: 2 },
      ],
      true,
    );
    expect(result.updated).toBe(2);
    expect(result.pruned).toBe(1); // e2 absent from corpus -> zeroed
    expect((await service.getView('e1', 'l1')).syncedBalance).toBe(8);
    expect((await service.getView('e2', 'l1')).syncedBalance).toBe(0);
    expect((await service.getView('e3', 'l1')).syncedBalance).toBe(2);
  });

  it('does not prune when prune=false', async () => {
    await seed('e1', 'l1', 10);
    await seed('e2', 'l1', 5);
    const result = await service.reconcileBatch(
      [{ employeeId: 'e1', locationId: 'l1', balance: 9 }],
      false,
    );
    expect(result.pruned).toBe(0);
    expect((await service.getView('e2', 'l1')).syncedBalance).toBe(5);
  });
});
