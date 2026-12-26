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
import { ConfirmRefundOutcomeDto } from './dto/confirm-refund-outcome.dto';
import {
  AnswerRoomIncidentRefundDto,
  RequestRoomIncidentRefundDto,
} from './dto/room-incident-refund.dto';
import { RoomIncidentRefundService } from './services/room-incident-refund.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { User } from '../users/entities/user.entity';

@Controller('cancellations')
export class CancellationsController {
  constructor(
    private readonly cancellationsService: CancellationsService,
    private readonly roomIncidentRefundService: RoomIncidentRefundService,
  ) {}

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

  /**
   * Danh sách vé của hóa đơn kèm số tiền được hoàn của từng vé
   * GET /cancellations/paid/preview/:bookingId
   */
  @Get('paid/preview/:bookingId')
  @UseGuards(JwtAuthGuard)
  previewPaidBooking(@Param('bookingId') bookingId: string, @CurrentUser() user: User) {
    return this.cancellationsService.previewPaidBooking(bookingId, user);
  }

  /**
   * Lễ tân phụ trách / Quản lý / Admin chốt kết quả hoàn tiền sau khi tra cứu trên cổng VNPay
   * PATCH /cancellations/paid/:id/refund-outcome
   */
  @Patch('paid/:id/refund-outcome')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  confirmRefundOutcome(
    @Param('id') id: string,
    @Body() dto: ConfirmRefundOutcomeDto,
    @CurrentUser() user: User,
  ) {
    return this.cancellationsService.confirmRefundOutcome(id, dto, user);
  }

  // =========================================================================
  // LUỒNG 3: PHÒNG GẶP SỰ CỐ LÚC CHECK-IN MÀ HẾT PHÒNG CÙNG HẠNG ĐỂ ĐỔI
  // =========================================================================

  /**
   * Lễ tân lập yêu cầu hoàn tiền phòng gặp sự cố
   * POST /cancellations/room-incidents/:incidentId/refund-request
   */
  @Post('room-incidents/:incidentId/refund-request')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  requestRoomIncidentRefund(
    @Param('incidentId') incidentId: string,
    @Body() dto: RequestRoomIncidentRefundDto,
    @CurrentUser() user: User,
  ) {
    return this.roomIncidentRefundService.requestRefund(incidentId, dto.note, user);
  }

  /**
   * Khách đồng ý hoặc không đồng ý hoàn tiền
   * PATCH /cancellations/room-incident-refunds/:id/answer
   */
  @Patch('room-incident-refunds/:id/answer')
  @UseGuards(JwtAuthGuard)
  answerRoomIncidentRefund(
    @Param('id') id: string,
    @Body() dto: AnswerRoomIncidentRefundDto,
    @CurrentUser() user: User,
  ) {
    return this.roomIncidentRefundService.answer(id, dto.accept, user);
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
