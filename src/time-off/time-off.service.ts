import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { BalanceService } from '../balances/balance.service';
import { LedgerEntryType } from '../common/balance-transaction.entity';
import { LedgerService } from '../common/ledger.service';
import { HcmClientService } from '../hcm/hcm-client.service';
import { HcmUnavailableError } from '../hcm/hcm.errors';
import { CreateTimeOffDto } from './dto/create-time-off.dto';
import { TimeOffRequest, TimeOffStatus } from './time-off-request.entity';

/**
 * Owns the time-off request lifecycle and the multi-layer defensive validation
 * against the HCM:
 *   1. Create-time local validation against the available balance (synced - holds).
 *   2. (Optional) pre-commit realtime refresh + re-validation, so we never rely
 *      on the HCM to reject an over-budget request.
 *   3. (Optional) post-commit verification of the HCM's reported balance to
 *      detect an HCM that wrongly accepted a commit.
 */
@Injectable()
export class TimeOffService {
  private readonly logger = new Logger(TimeOffService.name);

  constructor(
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    private readonly balanceService: BalanceService,
    private readonly hcm: HcmClientService,
    private readonly ledger: LedgerService,
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Create a PENDING request, placing a hold. Validates locally against the
   * available balance inside a transaction so concurrent creates cannot
   * double-spend. Idempotent when an idempotencyKey is supplied.
   */
  async create(dto: CreateTimeOffDto): Promise<TimeOffRequest> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(TimeOffRequest);

      if (dto.idempotencyKey) {
        const existing = await repo.findOne({
          where: { idempotencyKey: dto.idempotencyKey },
        });
        if (existing) {
          return existing;
        }
      }

      // Ensure a balance row exists and compute current availability.
      const balance = await this.balanceService.getOrCreate(
        dto.employeeId,
        dto.locationId,
        manager,
      );
      const held = await this.balanceService.sumPendingHolds(
        dto.employeeId,
        dto.locationId,
        manager,
      );
      const available = balance.syncedBalance - held;

      if (dto.days > available) {
        throw new UnprocessableEntityException(
          `Insufficient balance: requested ${dto.days} day(s) but only ${available} available`,
        );
      }

      const request = repo.create({
        employeeId: dto.employeeId,
        locationId: dto.locationId,
        days: dto.days,
        startDate: dto.startDate,
        endDate: dto.endDate,
        status: TimeOffStatus.PENDING,
        idempotencyKey: dto.idempotencyKey ?? null,
      });
      const saved = await repo.save(request);

      await this.ledger.record(
        {
          employeeId: dto.employeeId,
          locationId: dto.locationId,
          type: LedgerEntryType.REQUEST_HOLD,
          delta: 0,
          refRequestId: saved.id,
          note: `Hold placed for ${dto.days} day(s)`,
        },
        manager,
      );

      return saved;
    });
  }

  async findById(id: string): Promise<TimeOffRequest> {
    const request = await this.requestRepo.findOne({ where: { id } });
    if (!request) {
      throw new NotFoundException(`Time-off request ${id} not found`);
    }
    return request;
  }

  /**
   * Manager approval: commit the request to the HCM and debit the synced
   * balance. Applies defensive pre- and post-commit verification.
   */
  async approve(id: string): Promise<TimeOffRequest> {
    const request = await this.findById(id);
    this.assertPending(request);

    // Layer 2: defensive pre-commit verification. Refresh the authoritative
    // balance from the HCM and re-validate, so a stale (too-high) cache cannot
    // let an over-budget request through even if the HCM would wrongly accept.
    if (this.config.get<boolean>('hcm.verifyBeforeCommit')) {
      await this.refreshFromHcm(request.employeeId, request.locationId);
      const available = await this.availableExcluding(request);
      if (request.days > available) {
        return this.reject(
          id,
          `Insufficient balance after HCM refresh: requested ${request.days}, available ${available}`,
        );
      }
    }

    // Commit to the HCM (source of truth).
    let result;
    try {
      result = await this.hcm.commitTimeOff({
        employeeId: request.employeeId,
        locationId: request.locationId,
        days: request.days,
        requestId: request.id,
      });
    } catch (err) {
      if (err instanceof HcmUnavailableError) {
        // Leave the request PENDING and the hold intact; the manager can retry.
        throw new ServiceUnavailableException(
          `HCM unavailable; request ${id} left PENDING for retry`,
        );
      }
      throw err;
    }

    if (!result.accepted) {
      // HCM rejected (the expected, well-behaved path). Sync the reported
      // balance if provided, then reject locally and release the hold.
      if (result.reportedBalance !== null) {
        await this.balanceService.setSyncedBalance(
          request.employeeId,
          request.locationId,
          result.reportedBalance,
          LedgerEntryType.HCM_REFRESH,
          'Refreshed from HCM rejection response',
        );
      }
      return this.reject(id, result.reason ?? 'Rejected by HCM');
    }

    // HCM accepted. Layer 3: detect an HCM that wrongly accepted. If it reports
    // a balance that proves the commit was over-budget, flag the anomaly and
    // reconcile our cache to the HCM's (authoritative) reported value.
    const anomalous =
      this.config.get<boolean>('hcm.verifyAfterCommit') &&
      result.reportedBalance !== null &&
      result.reportedBalance < 0;

    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(TimeOffRequest);
      const fresh = await repo.findOne({ where: { id } });
      this.assertPending(fresh);

      await this.balanceService.debitForCommit(manager, fresh);

      if (anomalous) {
        // Trust the HCM as source of truth (it accepted) but record that it
        // accepted an over-budget commit, leaving a negative balance.
        await this.balanceService.setSyncedBalance(
          fresh.employeeId,
          fresh.locationId,
          result.reportedBalance,
          LedgerEntryType.SYNC_ADJUSTMENT,
          'ANOMALY: HCM accepted an over-budget commit; reconciled to reported balance',
          manager,
        );
        this.logger.warn(
          `HCM accepted over-budget commit for request ${id}; reported balance ${result.reportedBalance}`,
        );
      }

      fresh.status = TimeOffStatus.APPROVED;
      fresh.hcmReference = result.reference;
      fresh.statusReason = anomalous
        ? 'Approved; HCM reported a negative balance (flagged)'
        : 'Approved and committed to HCM';
      return repo.save(fresh);
    });
  }

  /** Reject a PENDING request and release its hold. */
  async reject(id: string, reason = 'Rejected'): Promise<TimeOffRequest> {
    return this.transitionFromPending(id, TimeOffStatus.REJECTED, reason);
  }

  /** Cancel a PENDING request (e.g. employee withdraws) and release its hold. */
  async cancel(id: string): Promise<TimeOffRequest> {
    return this.transitionFromPending(
      id,
      TimeOffStatus.CANCELLED,
      'Cancelled by requester',
    );
  }

  // --- helpers -------------------------------------------------------------

  private async transitionFromPending(
    id: string,
    status: TimeOffStatus,
    reason: string,
  ): Promise<TimeOffRequest> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(TimeOffRequest);
      const request = await repo.findOne({ where: { id } });
      if (!request) {
        throw new NotFoundException(`Time-off request ${id} not found`);
      }
      this.assertPending(request);
      request.status = status;
      request.statusReason = reason;
      const saved = await repo.save(request);
      await this.ledger.record(
        {
          employeeId: request.employeeId,
          locationId: request.locationId,
          type: LedgerEntryType.RELEASE,
          delta: 0,
          refRequestId: request.id,
          note: `Hold released (${status}): ${reason}`,
        },
        manager,
      );
      return saved;
    });
  }

  private assertPending(request: TimeOffRequest | null): asserts request {
    if (!request) {
      throw new NotFoundException('Time-off request not found');
    }
    if (request.status !== TimeOffStatus.PENDING) {
      throw new ConflictException(
        `Request ${request.id} is ${request.status}, expected PENDING`,
      );
    }
  }

  private async refreshFromHcm(
    employeeId: string,
    locationId: string,
  ): Promise<void> {
    const result = await this.hcm.getBalance(employeeId, locationId);
    if (result.found && result.balance !== null) {
      await this.balanceService.setSyncedBalance(
        employeeId,
        locationId,
        result.balance,
        LedgerEntryType.HCM_REFRESH,
        'Pre-commit realtime refresh',
      );
    }
  }

  private async availableExcluding(request: TimeOffRequest): Promise<number> {
    const balance = await this.balanceService.getOrCreate(
      request.employeeId,
      request.locationId,
    );
    const held = await this.balanceService.sumPendingHolds(
      request.employeeId,
      request.locationId,
      undefined,
      request.id,
    );
    return balance.syncedBalance - held;
  }
}
