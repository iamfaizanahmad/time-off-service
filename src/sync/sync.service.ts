import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { BalanceService } from '../balances/balance.service';
import { LedgerEntryType } from '../common/balance-transaction.entity';
import { HcmClientService } from '../hcm/hcm-client.service';

export interface ReconcileResult {
  updated: number;
  pruned: number;
}

/**
 * Reconciliation between the HCM (source of truth) and our cached balances.
 * Supports two flows from the assignment:
 *   - Batch: the HCM pushes (or we pull) the full corpus and we overwrite caches.
 *   - Realtime: refresh a single balance on demand.
 */
@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);

  constructor(
    private readonly balanceService: BalanceService,
    private readonly hcm: HcmClientService,
  ) {}

  /** Reconcile a corpus that the HCM pushed to us. */
  async reconcileFromCorpus(
    corpus: { employeeId: string; locationId: string; balance: number }[],
    prune = false,
  ): Promise<ReconcileResult> {
    this.logger.log(
      `Reconciling ${corpus.length} balance(s) from pushed corpus (prune=${prune})`,
    );
    return this.balanceService.reconcileBatch(corpus, prune);
  }

  /** Pull the full corpus from the HCM and reconcile (e.g. scheduled job). */
  async pullAndReconcile(prune = false): Promise<ReconcileResult> {
    const corpus = await this.hcm.fetchCorpus();
    return this.balanceService.reconcileBatch(corpus, prune);
  }

  /** Refresh a single balance from the HCM realtime API. */
  async refreshOne(
    employeeId: string,
    locationId: string,
  ): Promise<{ employeeId: string; locationId: string; balance: number }> {
    const result = await this.hcm.getBalance(employeeId, locationId);
    if (!result.found || result.balance === null) {
      throw new NotFoundException(
        `HCM has no balance for employee ${employeeId} at location ${locationId}`,
      );
    }
    const { balance } = await this.balanceService.setSyncedBalance(
      employeeId,
      locationId,
      result.balance,
      LedgerEntryType.HCM_REFRESH,
      'Realtime refresh',
    );
    return {
      employeeId,
      locationId,
      balance: balance.syncedBalance,
    };
  }
}
