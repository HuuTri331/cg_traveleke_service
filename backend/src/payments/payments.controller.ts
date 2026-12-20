import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { PaymentsService } from './payments.service';
import { CheckoutSessionDto } from './dto/checkout-session.dto';
import { ACCOUNT_SUSPENDED_UNPAID_SPAM_CODE } from './services/booking-abuse-guard.service';

export class RequestPaymentRefundDto {
  @IsNumber()
  @Min(1)
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { User } from '../users/entities/user.entity';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  private clearCustomerCookiesIfSuspended(err: unknown, res?: Response) {
    const respPayload = (err as { getResponse?: () => any })?.getResponse?.();
    if (res && respPayload && respPayload.code === ACCOUNT_SUSPENDED_UNPAID_SPAM_CODE) {
      for (const p of ['/api/auth', '/']) {
        res.clearCookie?.('traveleke_customer_refresh_token', { path: p });
        res.clearCookie?.('traveleke_refresh_token', { path: p });
      }
    }
  }

  /**
   * Khởi tạo checkout session & lấy URL thanh toán VNPay
   * POST /payments/checkout-sessions
   */
  @Post('checkout-sessions')
  @UseGuards(JwtAuthGuard)
  async createCheckoutSession(
    @Body() dto: CheckoutSessionDto,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const ip =
      (req.headers['x-forwarded-for'] as string) ||
      req.socket.remoteAddress ||
      '127.0.0.1';
    try {
      return await this.paymentsService.createCheckoutSession(
        dto,
        user.id,
        ip.split(',')[0].trim(),
      );
    } catch (err) {
      this.clearCustomerCookiesIfSuspended(err, res);
      throw err;
    }
  }

  /**
   * Endpoint IPN (Instant Payment Notification) từ cổng thanh toán VNPay
   * GET /payments/vnpay/ipn
   */
  @Get('vnpay/ipn')
  processVnpayIpn(@Query() query: Record<string, any>) {
    return this.paymentsService.processVnpayIpn(query);
  }

  /**
   * Kiểm tra trạng thái thanh toán của booking
   * GET /payments/status/:bookingId
   */
  @Get('status/:bookingId')
  @UseGuards(JwtAuthGuard)
  async getPaymentStatus(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: User,
    @Res({ passthrough: true }) res?: Response,
  ) {
    try {
      return await this.paymentsService.getPaymentStatus(bookingId, user.id);
    } catch (err) {
      this.clearCustomerCookiesIfSuspended(err, res);
      throw err;
    }
  }

  /**
   * Kiểm tra trạng thái thanh toán theo txnRef (Return URL của VNPay)
   * GET /payments/status-by-ref/:txnRef
   */
  @Get('status-by-ref/:txnRef')
  @UseGuards(JwtAuthGuard)
  getPaymentStatusByTxnRef(
    @Param('txnRef') txnRef: string,
    @CurrentUser() user: User,
  ) {
    return this.paymentsService.getPaymentStatusByTxnRef(txnRef, user);
  }

  /**
   * Thử lại thanh toán cho booking chưa thanh toán hoặc đã hết hạn
   * POST /payments/:bookingId/attempts
   */
  @Post(':bookingId/attempts')
  @UseGuards(JwtAuthGuard)
  async retryPayment(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const ip =
      (req.headers['x-forwarded-for'] as string) ||
      req.socket.remoteAddress ||
      '127.0.0.1';
    try {
      return await this.paymentsService.retryPayment(
        bookingId,
        user.id,
        ip.split(',')[0].trim(),
      );
    } catch (err) {
      this.clearCustomerCookiesIfSuspended(err, res);
      throw err;
    }
  }

  /**
   * Đối soát giao dịch với VNPay qua QueryDr
   * POST /payments/:bookingId/reconcile
   */
  @Post(':bookingId/reconcile')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  reconcilePayment(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: User,
  ) {
    return this.paymentsService.reconcilePayment(bookingId, user);
  }

  /**
   * Yêu cầu hoàn tiền (Admin)
   * POST /payments/:bookingId/refund
   */
  @Post(':bookingId/refund')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  requestRefund(
    @Param('bookingId') bookingId: string,
    @Body() body: RequestPaymentRefundDto,
    @CurrentUser() user: User,
  ) {
    return this.paymentsService.requestRefund(
      bookingId,
      body.amount,
      body.reason || 'Hoan tien theo yeu cau Admin',
      user.id,
    );
  }
}
