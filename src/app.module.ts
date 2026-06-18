import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BalancesModule } from './balances/balances.module';
import { Balance } from './balances/balance.entity';
import { BalanceTransaction } from './common/balance-transaction.entity';
import configuration from './config/configuration';
import { HcmModule } from './hcm/hcm.module';
import { SyncModule } from './sync/sync.module';
import { TimeOffRequest } from './time-off/time-off-request.entity';
import { TimeOffModule } from './time-off/time-off.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
    }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'better-sqlite3',
        database: config.get<string>('databasePath'),
        entities: [Balance, TimeOffRequest, BalanceTransaction],
        synchronize: true,
      }),
    }),
    HcmModule,
    BalancesModule,
    TimeOffModule,
    SyncModule,
  ],
})
export class AppModule {}
