import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BalanceTransaction } from './balance-transaction.entity';
import { LedgerService } from './ledger.service';

@Module({
  imports: [TypeOrmModule.forFeature([BalanceTransaction])],
  providers: [LedgerService],
  exports: [LedgerService, TypeOrmModule],
})
export class CommonModule {}
