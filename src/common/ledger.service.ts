import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import {
  BalanceTransaction,
  LedgerEntryType,
} from './balance-transaction.entity';

export interface LedgerEntryInput {
  employeeId: string;
  locationId: string;
  type: LedgerEntryType;
  delta?: number;
  resultingBalance?: number | null;
  refRequestId?: string | null;
  note?: string | null;
}

/**
 * Writes append-only audit entries. Accepts an optional EntityManager so the
 * entry can participate in the caller's transaction (atomic with the balance
 * mutation it describes).
 */
@Injectable()
export class LedgerService {
  constructor(
    @InjectRepository(BalanceTransaction)
    private readonly repo: Repository<BalanceTransaction>,
  ) {}

  async record(
    input: LedgerEntryInput,
    manager?: EntityManager,
  ): Promise<BalanceTransaction> {
    const repo = manager
      ? manager.getRepository(BalanceTransaction)
      : this.repo;
    const entry = repo.create({
      employeeId: input.employeeId,
      locationId: input.locationId,
      type: input.type,
      delta: input.delta ?? 0,
      resultingBalance: input.resultingBalance ?? null,
      refRequestId: input.refRequestId ?? null,
      note: input.note ?? null,
    });
    return repo.save(entry);
  }

  async findForBalance(
    employeeId: string,
    locationId: string,
  ): Promise<BalanceTransaction[]> {
    return this.repo.find({
      where: { employeeId, locationId },
      order: { createdAt: 'ASC' },
    });
  }
}
