import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CommonModule } from '../common/common.module';
import { TimeOffRequest } from '../time-off/time-off-request.entity';
import { BalanceController } from './balance.controller';
import { Balance } from './balance.entity';
import { BalanceService } from './balance.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([Balance, TimeOffRequest]),
    CommonModule,
  ],
  controllers: [BalanceController],
  providers: [BalanceService],
  exports: [BalanceService, TypeOrmModule],
})
export class BalancesModule {}
