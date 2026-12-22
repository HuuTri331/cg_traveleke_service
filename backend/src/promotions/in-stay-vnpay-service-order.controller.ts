import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import {
  InStayVnpayServiceOrderService,
} from './in-stay-vnpay-service-order.service';
import type {
  CreateInStayVnpayOrderInput,
  PreviewInStayVnpayOrderInput,
} from './in-stay-vnpay-service-order.service';

@Controller('in-stay-service-orders')
@UseGuards(JwtAuthGuard, RolesGuard)
export class InStayVnpayServiceOrderController {
  constructor(
    private readonly serviceOrderService: InStayVnpayServiceOrderService,
  ) {}

  private extractClientIp(req: Request): string {
    const raw =
      (req.headers['x-forwarded-for'] as string) ||
      req.socket?.remoteAddress ||
      '127.0.0.1';
    return raw.split(',')[0].trim() || '127.0.0.1';
  }

  /**
   * Danh sách đơn đặt mua dịch vụ phòng cho Dashboard Nhân viên Lễ tân & Quản lý khách sạn
   */
  @Get()
  @Roles('ADMIN', 'EMPLOYEE')
  async listHotelServiceOrders(
    @Query('hotelId') hotelId: string | undefined,
    @Query('bookingId') bookingId: string | undefined,
    @Query('orderStatus') orderStatus: string | undefined,
    @Query('search') search: string | undefined,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.serviceOrderService.listHotelServiceOrders(
      { hotelId, bookingId, orderStatus, search },
      user,
    );
  }

  /**
   * Tải danh mục dịch vụ trả phí đã được Quản lý khách sạn gắn cho chính loại phòng khách đang ở (`CHECKED_IN`)
   */
  @Get('booking/:bookingId/catalog')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async getCheckedInCatalog(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.serviceOrderService.getCheckedInCatalog(bookingId, user);
  }

  /**
   * Danh sách hóa đơn dịch vụ đi kèm thuộc cùng 1 đợt lưu trú (`bookingId`)
   */
  @Get('booking/:bookingId')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async listBookingServiceOrders(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.serviceOrderService.listBookingServiceOrders(
      bookingId,
      user,
    );
  }

  /**
   * Xem trước báo giá & chương trình giảm giá trực tiếp cho các dịch vụ vừa chọn
   */
  @Post('booking/:bookingId/preview')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async previewOrder(
    @Param('bookingId') bookingId: string,
    @Body() body: PreviewInStayVnpayOrderInput,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.serviceOrderService.previewOrder(bookingId, body, user);
  }

  /**
   * Tạo hóa đơn dịch vụ lưu trú & lấy URL chuyển hướng cổng thanh toán VNPay
   */
  @Post('booking/:bookingId/checkout')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async createCheckoutOrder(
    @Param('bookingId') bookingId: string,
    @Body() body: CreateInStayVnpayOrderInput,
    @CurrentUser() user: { id: string; role: string },
    @Req() req: Request,
  ) {
    return await this.serviceOrderService.createCheckoutOrder(
      bookingId,
      body,
      user,
      this.extractClientIp(req),
    );
  }

  /**
   * Thanh toán lại VNPay cho hóa đơn dịch vụ chưa thanh toán / hết hạn / thất bại
   */
  @Post(':id/retry-payment')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async retryPayment(
    @Param('id') id: string,
    @CurrentUser() user: { id: string; role: string },
    @Req() req: Request,
  ) {
    return await this.serviceOrderService.retryServiceOrderPayment(
      id,
      user,
      this.extractClientIp(req),
    );
  }

  /**
   * Nhân viên Lễ tân / Quản lý khách sạn xác nhận đơn dịch vụ đã thanh toán -> Sẵn sàng đáp ứng (`READY_TO_SERVE`)
   */
  @Patch(':id/confirm')
  @Roles('ADMIN', 'EMPLOYEE')
  async confirmServiceOrder(
    @Param('id') id: string,
    @Body() body: { note?: string },
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.serviceOrderService.confirmServiceOrderByStaff(
      id,
      user,
      body?.note,
    );
  }

  /**
   * Hủy hóa đơn dịch vụ (nếu đã thanh toán VNPay sẽ tự động hoàn tiền thật qua VNPay)
   */
  @Post(':id/cancel')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async cancelServiceOrder(
    @Param('id') id: string,
    @Body() body: { reason?: string },
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.serviceOrderService.cancelServiceOrder(
      id,
      user,
      body?.reason,
    );
  }
}
