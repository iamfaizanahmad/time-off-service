import { Body, Controller, Post } from '@nestjs/common';
import { BatchSyncDto, RefreshDto } from './dto/batch-sync.dto';
import { SyncService } from './sync.service';

@Controller('sync/hcm')
export class SyncController {
  constructor(private readonly syncService: SyncService) {}

  /** HCM pushes its full corpus of balances here for reconciliation. */
  @Post('batch')
  batch(@Body() dto: BatchSyncDto) {
    return this.syncService.reconcileFromCorpus(dto.balances, dto.prune ?? false);
  }

  /** Pull the full corpus from the HCM and reconcile (on-demand / scheduled). */
  @Post('pull')
  pull(@Body() body: { prune?: boolean }) {
    return this.syncService.pullAndReconcile(body?.prune ?? false);
  }

  /** Refresh a single balance from the HCM realtime API. */
  @Post('refresh')
  refresh(@Body() dto: RefreshDto) {
    return this.syncService.refreshOne(dto.employeeId, dto.locationId);
  }
}
