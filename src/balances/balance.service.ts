import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { LedgerService } from '../common/ledger.service';
import { LedgerEntryType } from '../common/balance-transaction.entity';
import {
  TimeOffRequest,
  TimeOffStatus,
} from '../time-off/time-off-request.entity';
import { Balance } from './balance.entity';

export interface BalanceView {
  employeeId: string;
  locationId: string;
  /** Last-known HCM balance (source of truth view). */
  syncedBalance: number;
  /** Sum of days held by PENDING requests. */
  heldDays: number;
  /** syncedBalance - heldDays; what a new request may draw against. */
  availableBalance: number;
  lastSyncedAt: Date | null;
  version: number;
}

export interface CorpusEntry {
  employeeId: string;
  locationId: string;
  balance: number;
}

/**
 * Owns all reads and mutations of the cached balance. Centralizes the
 * available-balance rule (synced - holds) and the optimistic-lock-protected
 * mutations used during commit and reconciliation.
 */
@Injectable()
export class BalanceService {
  private readonly logger = new Logger(BalanceService.name);

  constructor(
    @InjectRepository(Balance)
    private readonly balanceRepo: Repository<Balance>,
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    private readonly ledger: LedgerService,
    private readonly dataSource: DataSource,
  ) {}

  /** Ensure a balance row exists for the key; create with 0 if missing. */
  async getOrCreate(
    employeeId: string,
    locationId: string,
    manager?: EntityManager,
  ): Promise<Balance> {
    const repo = manager ? manager.getRepository(Balance) : this.balanceRepo;
    let row = await repo.findOne({ where: { employeeId, locationId } });
    if (!row) {
      row = repo.create({ employeeId, locationId, syncedBalance: 0 });
      row = await repo.save(row);
    }
    return row;
  }

  /** Sum of days currently held by PENDING requests for a key. */
  async sumPendingHolds(
    employeeId: string,
    locationId: string,
    manager?: EntityManager,
    excludeRequestId?: string,
  ): Promise<number> {
    const repo = manager
      ? manager.getRepository(TimeOffRequest)
      : this.requestRepo;
    const pending = await repo.find({
      where: { employeeId, locationId, status: TimeOffStatus.PENDING },
    });
    return pending
      .filter((r) => r.id !== excludeRequestId)
      .reduce((sum, r) => sum + r.days, 0);
  }

  /** Public read: synced balance, held days, and derived available balance. */
  async getView(
    employeeId: string,
    locationId: string,
  ): Promise<BalanceView> {
    const row = await this.balanceRepo.findOne({
      where: { employeeId, locationId },
    });
    if (!row) {
      throw new NotFoundException(
        `No balance for employee ${employeeId} at location ${locationId}`,
      );
    }
    const heldDays = await this.sumPendingHolds(employeeId, locationId);
    return {
      employeeId,
      locationId,
      syncedBalance: row.syncedBalance,
      heldDays,
      availableBalance: row.syncedBalance - heldDays,
      lastSyncedAt: row.lastSyncedAt,
      version: row.version,
    };
  }

  /**
   * Debit the synced balance for a committed request, inside the caller's
   * transaction. Uses save() so TypeORM bumps the optimistic-lock version, and
   * records a REQUEST_COMMIT ledger entry atomically.
   */
  async debitForCommit(
    manager: EntityManager,
    request: TimeOffRequest,
  ): Promise<Balance> {
    const repo = manager.getRepository(Balance);
    const row = await repo.findOne({
      where: { employeeId: request.employeeId, locationId: request.locationId },
    });
    if (!row) {
      throw new NotFoundException(
        `No balance for employee ${request.employeeId} at location ${request.locationId}`,
      );
    }
    row.syncedBalance = round(row.syncedBalance - request.days);
    const saved = await repo.save(row);
    await this.ledger.record(
      {
        employeeId: request.employeeId,
        locationId: request.locationId,
        type: LedgerEntryType.REQUEST_COMMIT,
        delta: -request.days,
        resultingBalance: saved.syncedBalance,
        refRequestId: request.id,
        note: 'Committed to HCM',
      },
      manager,
    );
    return saved;
  }

  /**
   * Set the synced balance to an authoritative HCM value (realtime refresh or
   * batch reconciliation). Records the signed adjustment in the ledger.
   * Returns the delta applied (newValue - oldValue).
   */
  async setSyncedBalance(
    employeeId: string,
    locationId: string,
    hcmBalance: number,
    entryType: LedgerEntryType,
    note: string,
    manager?: EntityManager,
  ): Promise<{ balance: Balance; delta: number }> {
    const run = async (m: EntityManager) => {
      const row = await this.getOrCreate(employeeId, locationId, m);
      const delta = round(hcmBalance - row.syncedBalance);
      row.syncedBalance = round(hcmBalance);
      row.lastSyncedAt = new Date();
      const saved = await m.getRepository(Balance).save(row);
      if (delta !== 0 || entryType === LedgerEntryType.HCM_REFRESH) {
        await this.ledger.record(
          {
            employeeId,
            locationId,
            type: entryType,
            delta,
            resultingBalance: saved.syncedBalance,
            note,
          },
          m,
        );
      }
      return { balance: saved, delta };
    };
    return manager ? run(manager) : this.dataSource.transaction(run);
  }

  /**
   * Reconcile the full corpus pushed by the HCM. Every provided key is set to
   * the HCM value. Keys present locally but absent from the corpus are left
   * untouched by default (the HCM corpus may be scoped); callers that need
   * pruning can pass prune=true to zero out missing keys.
   */
  async reconcileBatch(
    corpus: CorpusEntry[],
    prune = false,
  ): Promise<{ updated: number; pruned: number }> {
    return this.dataSource.transaction(async (m) => {
      let updated = 0;
      for (const entry of corpus) {
        await this.setSyncedBalance(
          entry.employeeId,
          entry.locationId,
          entry.balance,
          LedgerEntryType.SYNC_ADJUSTMENT,
          'Batch reconciliation',
          m,
        );
        updated++;
      }

      let pruned = 0;
      if (prune) {
        const repo = m.getRepository(Balance);
        const corpusKeys = new Set(
          corpus.map((e) => `${e.employeeId}::${e.locationId}`),
        );
        const all = await repo.find();
        for (const row of all) {
          const key = `${row.employeeId}::${row.locationId}`;
          if (!corpusKeys.has(key) && row.syncedBalance !== 0) {
            await this.setSyncedBalance(
              row.employeeId,
              row.locationId,
              0,
              LedgerEntryType.SYNC_ADJUSTMENT,
              'Batch reconciliation: key absent from corpus, zeroed',
              m,
            );
            pruned++;
          }
        }
      }
      return { updated, pruned };
    });
  }

  /** Convenience for tests/admin: list known balance keys. */
  async findKeys(
    employeeIds: string[],
  ): Promise<Balance[]> {
    return this.balanceRepo.find({
      where: { employeeId: In(employeeIds) },
    });
  }
}

/** Avoid floating-point drift on day arithmetic (e.g. 0.5-day increments). */
function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
