import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

export enum LedgerEntryType {
  /** A PENDING request placed a hold (informational; does not change syncedBalance). */
  REQUEST_HOLD = 'REQUEST_HOLD',
  /** A request was committed to the HCM and the synced balance was debited. */
  REQUEST_COMMIT = 'REQUEST_COMMIT',
  /** A hold was released (request rejected/cancelled). */
  RELEASE = 'RELEASE',
  /** Reconciliation adjusted the cached balance to match the HCM. */
  SYNC_ADJUSTMENT = 'SYNC_ADJUSTMENT',
  /** A single balance was refreshed from the HCM realtime API. */
  HCM_REFRESH = 'HCM_REFRESH',
}

/**
 * Append-only audit ledger. Every change that affects (or explains) a balance
 * is recorded here, giving a provable, replayable history of balance integrity.
 */
@Entity('balance_transactions')
export class BalanceTransaction {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column()
  employeeId: string;

  @Index()
  @Column()
  locationId: string;

  @Column({ type: 'varchar' })
  type: LedgerEntryType;

  /** Signed change in days applied to the synced balance (0 for informational entries). */
  @Column('float', { default: 0 })
  delta: number;

  /** Resulting synced balance after this entry, when applicable. */
  @Column('float', { nullable: true })
  resultingBalance: number | null;

  @Column({ type: 'varchar', nullable: true })
  refRequestId: string | null;

  @Column({ type: 'varchar', nullable: true })
  note: string | null;

  @CreateDateColumn()
  createdAt: Date;
}
