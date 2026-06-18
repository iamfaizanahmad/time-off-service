import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { CreateTimeOffDto } from './dto/create-time-off.dto';
import { TimeOffRequest } from './time-off-request.entity';
import { TimeOffService } from './time-off.service';

@Controller('time-off-requests')
export class TimeOffController {
  constructor(private readonly timeOffService: TimeOffService) {}

  @Post()
  create(@Body() dto: CreateTimeOffDto): Promise<TimeOffRequest> {
    return this.timeOffService.create(dto);
  }

  @Get(':id')
  findOne(@Param('id') id: string): Promise<TimeOffRequest> {
    return this.timeOffService.findById(id);
  }

  @Post(':id/approve')
  approve(@Param('id') id: string): Promise<TimeOffRequest> {
    return this.timeOffService.approve(id);
  }

  @Post(':id/reject')
  reject(@Param('id') id: string): Promise<TimeOffRequest> {
    return this.timeOffService.reject(id, 'Rejected by manager');
  }

  @Post(':id/cancel')
  cancel(@Param('id') id: string): Promise<TimeOffRequest> {
    return this.timeOffService.cancel(id);
  }
}
