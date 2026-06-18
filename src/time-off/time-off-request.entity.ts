import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum TimeOffStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
}

/**
 * A time-off request and its lifecycle. While PENDING it places a "hold" that
 * reduces the employee's available balance, preventing double-spend before the
 * request is committed to the HCM.
 */
@Entity('time_off_requests')
export class TimeOffRequest {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  employeeId: string;

  @Column()
  locationId: string;

  @Column('float')
  days: number;

  @Column()
  startDate: string;

  @Column()
  endDate: string;

  @Column({ type: 'varchar', default: TimeOffStatus.PENDING })
  status: TimeOffStatus;

  /**
   * Client-supplied key that makes create idempotent: a retried create with the
   * same key returns the original request instead of placing a second hold.
   */
  @Index({ unique: true })
  @Column({ type: 'varchar', nullable: true })
  idempotencyKey: string | null;

  /** Reference returned by the HCM once the request is committed there. */
  @Column({ type: 'varchar', nullable: true })
  hcmReference: string | null;

  /** Human-readable reason for the current status (e.g. rejection cause). */
  @Column({ type: 'varchar', nullable: true })
  statusReason: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
