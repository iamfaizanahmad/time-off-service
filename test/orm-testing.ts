import { TypeOrmModule } from '@nestjs/typeorm';
import { Balance } from '../src/balances/balance.entity';
import { BalanceTransaction } from '../src/common/balance-transaction.entity';
import { TimeOffRequest } from '../src/time-off/time-off-request.entity';

export const TEST_ENTITIES = [Balance, TimeOffRequest, BalanceTransaction];

/** In-memory SQLite TypeORM root for fast, isolated integration tests. */
export const ormTestRoot = () =>
  TypeOrmModule.forRoot({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: TEST_ENTITIES,
    synchronize: true,
    dropSchema: true,
  });

export const ormTestFeature = () => TypeOrmModule.forFeature(TEST_ENTITIES);
