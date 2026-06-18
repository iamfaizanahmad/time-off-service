import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  VersionColumn,
} from 'typeorm';

/**
 * Cached copy of an HCM balance. The HCM remains the source of truth; this row
 * is our best-known view of it, refreshed via realtime pulls or batch sync.
 *
 * Balances are keyed per-employee per-location (assignment constraint).
 */
@Entity('balances')
@Index(['employeeId', 'locationId'], { unique: true })
export class Balance {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  employeeId: string;

  @Column()
  locationId: string;

  /**
   * The balance as last known from the HCM (the source of truth), in days.
   * "Available" balance is derived as: syncedBalance - sum(PENDING holds).
   */
  @Column('float', { default: 0 })
  syncedBalance: number;

  /**
   * Optimistic-lock version. TypeORM bumps this on every save; a concurrent
   * writer with a stale version triggers an OptimisticLockVersionMismatchError,
   * which we surface as a retriable conflict. Guards the double-spend race.
   */
  @VersionColumn()
  version: number;

  @Column({ type: 'datetime', nullable: true })
  lastSyncedAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
