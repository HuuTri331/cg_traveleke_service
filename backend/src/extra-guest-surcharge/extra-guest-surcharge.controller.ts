import { Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import {
  AddInStayGuestsDto,
  CancelExtraGuestInvoiceDto,
  CreateExtraGuestInvoiceDto,
} from './dto/extra-guest-surcharge.dto';
import { ExtraGuestSurchargeService } from './extra-guest-surcharge.service';
import { InStayExtraGuestService } from './in-stay-extra-guest.service';

interface RequestUser {
  id: string;
  role: string;
}

@Controller('extra-guest-surcharges')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ExtraGuestSurchargeController {
  constructor(
    private readonly surchargeService: ExtraGuestSurchargeService,
    private readonly inStayService: InStayExtraGuestService,
  ) {}

  /** Mức phí 1 khách vượt của đơn và các phiếu phụ thu đã lập. */
  @Get('booking/:bookingId')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  getOverview(@Param('bookingId') bookingId: string, @CurrentUser() user: RequestUser) {
    return this.surchargeService.getOverview(bookingId, user);
  }

  /** Lễ tân lập phiếu và gửi cho khách đứng tên đơn. */
  @Post('booking/:bookingId')
  @Roles('ADMIN', 'EMPLOYEE')
  createInvoice(
    @Param('bookingId') bookingId: string,
    @Body() dto: CreateExtraGuestInvoiceDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.surchargeService.createInvoice(bookingId, dto, user);
  }

  /** Phòng đang ở của đơn còn nhận thêm được bao nhiêu người. */
  @Get('booking/:bookingId/in-stay')
  @Roles('ADMIN', 'EMPLOYEE')
  getInStayRooms(@Param('bookingId') bookingId: string, @CurrentUser() user: RequestUser) {
    return this.inStayService.getRooms(bookingId, user);
  }

  /** Khách tới sau, khi phòng đã nhận. */
  @Post('booking/:bookingId/in-stay')
  @Roles('ADMIN', 'EMPLOYEE')
  addInStayGuests(
    @Param('bookingId') bookingId: string,
    @Body() dto: AddInStayGuestsDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.inStayService.addGuests(bookingId, dto, user);
  }

  /** Lễ tân xác nhận khách tới sau đã vào phòng. */
  @Post(':id/admit')
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(200)
  admitGuests(@Param('id') id: string, @CurrentUser() user: RequestUser) {
    return this.inStayService.admitGuests(id, user);
  }

  /** Khách mở cổng VNPay để trả phiếu. */
  @Post(':id/pay')
  @Roles('CUSTOMER')
  @HttpCode(200)
  startPayment(@Param('id') id: string, @CurrentUser() user: RequestUser, @Req() req: Request) {
    const forwarded = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '');
    return this.surchargeService.startPayment(id, user, forwarded.split(',')[0].trim());
  }

  /** Lễ tân hủy phiếu; phiếu đã trả tiền thì hoàn lại cho khách. */
  @Post(':id/cancel')
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(200)
  cancelInvoice(
    @Param('id') id: string,
    @Body() dto: CancelExtraGuestInvoiceDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.surchargeService.cancelInvoice(id, dto.reason, user);
  }

  /** Gửi lại lệnh hoàn đã bị VNPay từ chối. */
  @Post(':id/retry-refund')
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(200)
  retryRefund(@Param('id') id: string, @CurrentUser() user: RequestUser) {
    return this.surchargeService.retryRefund(id, user);
  }
}
