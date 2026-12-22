import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { User } from '../users/entities/user.entity';
import { PreBookedBundledServiceFulfillmentService } from './prebooked-bundled-service-fulfillment.service';

@Controller('prebooked-bundled-services')
export class PreBookedBundledServiceFulfillmentController {
  constructor(
    private readonly fulfillmentService: PreBookedBundledServiceFulfillmentService,
  ) {}

  /**
   * Dashboard Lễ tân & Quản lý khách sạn: Danh sách dịch vụ trả phí mua kèm lúc đặt thuê phòng
   */
  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  listHotelBundledServices(
    @CurrentUser() user: User,
    @Query('hotelId') hotelId?: string,
    @Query('phaseFilter') phaseFilter?: string,
    @Query('search') search?: string,
  ) {
    return this.fulfillmentService.listHotelPreBookedBundledServices(
      { hotelId, phaseFilter, search },
      { id: String(user.id), role: user.role },
    );
  }

  /**
   * Chi tiết các dịch vụ trả phí mua kèm lúc đặt thuê phòng của 1 đơn (`bookingId`)
   */
  @Get('booking/:bookingId')
  @UseGuards(JwtAuthGuard)
  listBookingBundledServices(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: User,
  ) {
    return this.fulfillmentService.listBookingBundledPaidServices(bookingId, {
      id: String(user.id),
      role: user.role,
    });
  }

  /**
   * Nhân viên lễ tân / Quản lý khách sạn click nút "Xác nhận sẵn sàng phục vụ" cho 1 dịch vụ trả phí mua kèm
   * (Bắt buộc phòng trong hóa đơn đã sang trạng thái CHECKED_IN và lễ tân đã hỏi khách đồng ý dùng)
   */
  @Patch('booking/:bookingId/snapshot/:snapshotId/confirm-ready')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  confirmSingleSnapshotReady(
    @Param('bookingId') bookingId: string,
    @Param('snapshotId') snapshotId: string,
    @Body() body: { note?: string },
    @CurrentUser() user: User,
  ) {
    return this.fulfillmentService.confirmBundledServiceReadyToServe(
      bookingId,
      snapshotId,
      { id: String(user.id), role: user.role },
      body?.note,
    );
  }

  /**
   * Nhân viên lễ tân / Quản lý khách sạn click "Xác nhận tất cả sẵn sàng phục vụ" cho toàn bộ dịch vụ trả phí mua kèm
   * của hóa đơn phòng ĐÃ CHECKED_IN
   */
  @Patch('booking/:bookingId/confirm-all-ready')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  confirmAllBookingSnapshotsReady(
    @Param('bookingId') bookingId: string,
    @Body() body: { note?: string },
    @CurrentUser() user: User,
  ) {
    return this.fulfillmentService.confirmAllBundledServicesReadyToServe(
      bookingId,
      { id: String(user.id), role: user.role },
      body?.note,
    );
  }
}
