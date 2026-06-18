import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ormTestFeature, ormTestRoot } from '../../test/orm-testing';
import { BalanceService } from '../balances/balance.service';
import { LedgerService } from '../common/ledger.service';
import { HcmClientService } from '../hcm/hcm-client.service';
import { SyncService } from './sync.service';

describe('SyncService (integration, mocked HCM)', () => {
  let moduleRef: TestingModule;
  let service: SyncService;
  let balances: BalanceService;
  let hcm: { getBalance: jest.Mock; fetchCorpus: jest.Mock };

  beforeEach(async () => {
    hcm = { getBalance: jest.fn(), fetchCorpus: jest.fn() };
    moduleRef = await Test.createTestingModule({
      imports: [ormTestRoot(), ormTestFeature()],
      providers: [
        SyncService,
        BalanceService,
        LedgerService,
        { provide: HcmClientService, useValue: hcm },
      ],
    }).compile();
    service = moduleRef.get(SyncService);
    balances = moduleRef.get(BalanceService);
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  it('reconciles a pushed corpus', async () => {
    const result = await service.reconcileFromCorpus([
      { employeeId: 'e1', locationId: 'l1', balance: 7 },
    ]);
    expect(result.updated).toBe(1);
    expect((await balances.getView('e1', 'l1')).syncedBalance).toBe(7);
  });

  it('pulls the corpus from the HCM and reconciles', async () => {
    hcm.fetchCorpus.mockResolvedValue([
      { employeeId: 'e1', locationId: 'l1', balance: 4 },
      { employeeId: 'e2', locationId: 'l1', balance: 9 },
    ]);
    const result = await service.pullAndReconcile();
    expect(result.updated).toBe(2);
    expect((await balances.getView('e2', 'l1')).syncedBalance).toBe(9);
  });

  it('refreshes a single balance from the realtime API', async () => {
    hcm.getBalance.mockResolvedValue({ found: true, balance: 12 });
    const res = await service.refreshOne('e1', 'l1');
    expect(res.balance).toBe(12);
    expect((await balances.getView('e1', 'l1')).syncedBalance).toBe(12);
  });

  it('throws NotFound when the HCM has no such balance', async () => {
    hcm.getBalance.mockResolvedValue({ found: false, balance: null });
    await expect(service.refreshOne('ghost', 'l1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
