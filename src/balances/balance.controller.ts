import { Controller, Get, Param, Query } from '@nestjs/common';
import { BalanceService, BalanceView } from './balance.service';

@Controller()
export class BalanceController {
  constructor(private readonly balanceService: BalanceService) {}

  /**
   * Current balance view for an employee at a location, including the derived
   * available balance (synced - pending holds).
   */
  @Get('employees/:employeeId/balances')
  getBalance(
    @Param('employeeId') employeeId: string,
    @Query('locationId') locationId: string,
  ): Promise<BalanceView> {
    return this.balanceService.getView(employeeId, locationId);
  }
}
