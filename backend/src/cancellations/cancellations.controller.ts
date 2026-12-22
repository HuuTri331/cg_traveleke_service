import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CancellationsService } from './cancellations.service';
import { CreateCancellationRequestDto } from './dto/create-cancellation-request.dto';
import { ReviewCancellationRequestDto } from './dto/review-cancellation-request.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { User } from '../users/entities/user.entity';

@Controller('cancellations')
export class CancellationsController {
  constructor(private readonly cancellationsService: CancellationsService) {}

  // =========================================================================
  // LUỒNG 1 (TÁCH RIÊNG): HỦY ĐƠN ĐẶT PHÒNG CHƯA THANH TOÁN (0 ₫)
  // =========================================================================

  /**
   * Khách hàng / Lễ tân gửi yêu cầu hủy đơn chưa thanh toán (0 ₫)
   * POST /cancellations/unpaid/request
   */
  @Post('unpaid/request')
  @UseGuards(JwtAuthGuard)
  createUnpaidOrderRequest(
    @Body() dto: CreateCancellationRequestDto,
    @CurrentUser() user: User,
  ) {
    return this.cancellationsService.createUnpaidOrderRequest(dto, user);
  }

  /**
   * Nhân viên Lễ tân / Quản lý / Admin xác nhận cho hủy đơn chưa thanh toán
   * PATCH /cancellations/unpaid/:id/review
   */
  @Patch('unpaid/:id/review')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  reviewUnpaidOrderRequest(
    @Param('id') id: string,
    @Body() dto: ReviewCancellationRequestDto,
    @CurrentUser() user: User,
  ) {
    return this.cancellationsService.reviewUnpaidOrderRequest(id, dto, user);
  }

  // =========================================================================
  // LUỒNG 2 (TÁCH RIÊNG): HỦY & HOÀN TIỀN ĐƠN ĐÃ THANH TOÁN (VNPay)
  // =========================================================================

  /**
   * Khách hàng / Nhân viên gửi yêu cầu hủy & hoàn tiền đơn đã thanh toán (> 2h trước Check-in)
   * POST /cancellations/paid/request
   */
  @Post('paid/request')
  @UseGuards(JwtAuthGuard)
  createPaidBookingRequest(
    @Body() dto: CreateCancellationRequestDto,
    @CurrentUser() user: User,
  ) {
    return this.cancellationsService.createPaidBookingRequest(dto, user);
  }

  /**
   * Quản lý khách sạn (MANAGER) / Admin xét duyệt hủy & hoàn tiền đơn đã thanh toán
   * PATCH /cancellations/paid/:id/review
   */
  @Patch('paid/:id/review')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  reviewPaidBookingRequest(
    @Param('id') id: string,
    @Body() dto: ReviewCancellationRequestDto,
    @CurrentUser() user: User,
  ) {
    return this.cancellationsService.reviewPaidBookingRequest(id, dto, user);
  }

  // =========================================================================
  // ENDPOINT TƯƠNG THÍCH NGƯỢC (Tự động định tuyến về đúng 1 trong 2 Service)
  // =========================================================================

  /**
   * POST /cancellations/request
   */
  @Post('request')
  @UseGuards(JwtAuthGuard)
  createRequest(
    @Body() dto: CreateCancellationRequestDto,
    @CurrentUser() user: User,
  ) {
    return this.cancellationsService.createRequest(dto, user);
  }

  /**
   * PATCH /cancellations/:id/review
   */
  @Patch(':id/review')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  reviewRequest(
    @Param('id') id: string,
    @Body() dto: ReviewCancellationRequestDto,
    @CurrentUser() user: User,
  ) {
    return this.cancellationsService.reviewRequest(id, dto, user);
  }

  /**
   * Danh sách yêu cầu hủy (theo quyền)
   * GET /cancellations
   */
  @Get()
  @UseGuards(JwtAuthGuard)
  findAll(@CurrentUser() user: User) {
    return this.cancellationsService.findAll(user);
  }

  /**
   * Chi tiết yêu cầu hủy
   * GET /cancellations/:id
   */
  @Get(':id')
  @UseGuards(JwtAuthGuard)
  findOne(@Param('id') id: string, @CurrentUser() user: User) {
    return this.cancellationsService.findOne(id, user);
  }
}
