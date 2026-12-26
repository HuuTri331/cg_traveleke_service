import { Body, Controller, Get, Param, Put, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { User } from '../users/entities/user.entity';
import { AssignSupportStaffDto } from './dto/assign-support-staff.dto';
import { LargeOrderSupportService } from './large-order-support.service';

@Controller('large-order-support')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN', 'EMPLOYEE')
export class LargeOrderSupportController {
  constructor(private readonly largeOrderSupportService: LargeOrderSupportService) {}

  /** Vé nào do ai check-in, phục vụ lưu trú, check-out trong một đơn. */
  @Get(':bookingId')
  async getOverview(@Param('bookingId') bookingId: string, @CurrentUser() user: User) {
    const data = await this.largeOrderSupportService.getOverview(bookingId, {
      id: String(user.id),
      role: user.role,
    });
    return { success: true, data };
  }

  /** Quản lý cử / đổi nhân viên hỗ trợ và chia lại vé. */
  @Put(':bookingId')
  async assign(
    @Param('bookingId') bookingId: string,
    @Body() dto: AssignSupportStaffDto,
    @CurrentUser() user: User,
  ) {
    const data = await this.largeOrderSupportService.assignByManager(bookingId, dto, {
      id: String(user.id),
      role: user.role,
    });
    return { success: true, data, message: 'Đã cập nhật nhân viên hỗ trợ và phân chia vé.' };
  }
}
