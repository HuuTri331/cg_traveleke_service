import {
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { BookingCancellationRequest } from './entities/booking-cancellation-request.entity';
import { Booking } from '../bookings/entities/booking.entity';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../payments/entities/payment-transaction.entity';
import { User } from '../users/entities/user.entity';
import { InventoryService } from '../inventory/inventory.service';
import { OutboxService } from '../outbox/outbox.service';
import { BookingAccessService } from '../bookings/services/booking-access.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { CreateCancellationRequestDto } from './dto/create-cancellation-request.dto';
import { ReviewCancellationRequestDto } from './dto/review-cancellation-request.dto';
import {
  UNPAID_ORDER_CANCELLABLE_STATUSES,
  UnpaidOrderCancellationService,
} from './services/unpaid-order-cancellation.service';
import { PaidBookingCancellationService } from './services/paid-booking-cancellation.service';
import { RefundOrderService } from '../payments/services/refund-order.service';
import {
  loadCancellationRefundDetails,
  type CancellationRefundDetails,
} from './cancellation-refund-details';
import { ConfirmRefundOutcomeDto } from './dto/confirm-refund-outcome.dto';

/**
 * CancellationsService đóng vai trò điều phối (router) và truy vấn danh sách,
 * TÁCH BIỆT HOÀN TOÀN 2 luồng nghiệp vụ vào 2 service độc lập:
 * - Luồng 1: UnpaidOrderCancellationService (Đơn chưa thanh toán 0 ₫ — Lễ tân xác nhận hủy & trả phòng trống)
 * - Luồng 2: PaidBookingCancellationService (Đơn đã thanh toán — Khóa hủy <= 2h trước Check-in / đã Check-in / trong kỳ lưu trú / Check-in muộn / No-show; Quản lý duyệt hoàn tiền VNPay)
 */
@Injectable()
export class CancellationsService {
  private readonly unpaidFlow: UnpaidOrderCancellationService;
  private readonly paidFlow: PaidBookingCancellationService;

  constructor(
    @InjectRepository(BookingCancellationRequest)
    private readonly requestRepo: Repository<BookingCancellationRequest>,
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(PaymentTransaction)
    private readonly paymentRepo: Repository<PaymentTransaction>,
    private readonly dataSource: DataSource,
    private readonly inventoryService: InventoryService,
    private readonly outboxService: OutboxService,
    private readonly bookingAccessService: BookingAccessService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    unpaidOrderCancellationService?: UnpaidOrderCancellationService,
    @Optional()
    paidBookingCancellationService?: PaidBookingCancellationService,
    @Optional()
    private readonly refundOrderService?: RefundOrderService,
  ) {
    this.unpaidFlow =
      unpaidOrderCancellationService ??
      new UnpaidOrderCancellationService(
        this.requestRepo,
        this.bookingRepo,
        this.paymentRepo,
        this.dataSource,
        this.inventoryService,
        this.bookingAccessService,
        this.realtimeGateway,
      );

    this.paidFlow =
      paidBookingCancellationService ??
      new PaidBookingCancellationService(
        this.requestRepo,
        this.bookingRepo,
        this.dataSource,
        this.inventoryService,
        this.outboxService,
        this.bookingAccessService,
        this.realtimeGateway,
      );
  }

  /**
   * LUỒNG 1 RIÊNG BIỆT: Gửi yêu cầu hủy đơn CHƯA THANH TOÁN (0 ₫)
   */
  async createUnpaidOrderRequest(dto: CreateCancellationRequestDto, user: User) {
    return this.unpaidFlow.createUnpaidOrderCancellationRequest(dto, user);
  }

  /**
   * LUỒNG 1 RIÊNG BIỆT: Lễ tân / Quản lý xác nhận hoặc từ chối hủy đơn CHƯA THANH TOÁN
   */
  async reviewUnpaidOrderRequest(
    requestId: string,
    dto: ReviewCancellationRequestDto,
    user: User,
  ) {
    return this.unpaidFlow.reviewUnpaidOrderCancellationRequest(
      requestId,
      dto,
      user,
    );
  }

  /**
   * LUỒNG 2 RIÊNG BIỆT: Gửi yêu cầu hủy & hoàn tiền đơn ĐÃ THANH TOÁN
   */
  async createPaidBookingRequest(dto: CreateCancellationRequestDto, user: User) {
    return this.paidFlow.createPaidBookingCancellationRequest(dto, user);
  }

  /**
   * LUỒNG 2 RIÊNG BIỆT: Quản lý khách sạn / Admin xét duyệt hủy & hoàn tiền đơn ĐÃ THANH TOÁN
   */
  async reviewPaidBookingRequest(
    requestId: string,
    dto: ReviewCancellationRequestDto,
    user: User,
  ) {
    return this.paidFlow.reviewPaidBookingCancellationRequest(
      requestId,
      dto,
      user,
    );
  }

  /** Bảng tiền hoàn của từng vé trước khi khách gửi yêu cầu. */
  async previewPaidBooking(bookingId: string, user: User) {
    return this.paidFlow.previewPaidBookingCancellation(bookingId, user);
  }

  /**
   * Lễ tân phụ trách / Quản lý chốt kết quả hoàn tiền sau khi tra cứu trên cổng VNPay
   * (dùng khi VNPay không trả kết quả tự động). Thao tác này không tự chuyển tiền.
   */
  async confirmRefundOutcome(requestId: string, dto: ConfirmRefundOutcomeDto, user: User) {
    if (!this.refundOrderService) {
      throw new ServiceUnavailableException('Chưa cấu hình bộ xử lý hoàn tiền.');
    }
    const request = await this.requestRepo.findOne({ where: { id: requestId } });
    if (!request) throw new NotFoundException('Không tìm thấy yêu cầu hủy.');
    const booking = await this.bookingRepo.findOne({ where: { id: request.bookingId } });
    if (!booking) throw new NotFoundException('Không tìm thấy đơn đặt phòng liên quan.');
    await this.bookingAccessService.assertCanReviewAssignedBookingCancellation(
      booking,
      user,
      this.dataSource,
    );
    const order = await this.refundOrderService.confirmByStaff({
      requestId: String(request.id),
      refundOrderId: dto.refundOrderId,
      outcome: dto.outcome,
      providerRef: dto.providerRef,
      note: dto.note,
      staffId: String(user.id),
    });
    return {
      message:
        dto.outcome === 'RECEIVED'
          ? 'Đã ghi nhận tiền về tài khoản khách và gửi email thông báo.'
          : 'Đã đưa lệnh hoàn vào hàng đợi gửi lại sang VNPay.',
      data: order,
    };
  }

  /**
   * Bộ định tuyến tương thích ngược: Phân loại đơn chưa thanh toán vs đơn đã thanh toán
   * và chuyển thẳng về đúng Service chuyên trách, không trộn lẫn logic 2 luồng.
   */
  async createRequest(dto: CreateCancellationRequestDto, user: User) {
    const booking = await this.bookingRepo.findOne({
      where: { id: dto.bookingId },
    });
    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    }

    const verifiedPaidTx =
      typeof this.paymentRepo?.findOne === 'function'
        ? await this.paymentRepo.findOne({
            where: {
              bookingId: booking.id,
              status: In([
                PaymentTransactionStatus.PAID,
                PaymentTransactionStatus.PAID_REQUIRES_REVIEW,
                PaymentTransactionStatus.REFUND_PENDING,
                PaymentTransactionStatus.REFUNDED,
              ]),
            },
            order: { attemptNo: 'DESC' },
          })
        : null;

    const isUnpaidOrder =
      !verifiedPaidTx && UNPAID_ORDER_CANCELLABLE_STATUSES.includes(booking.status);

    if (isUnpaidOrder) {
      return this.unpaidFlow.createUnpaidOrderCancellationRequest(dto, user);
    }

    return this.paidFlow.createPaidBookingCancellationRequest(dto, user);
  }

  /**
   * Bộ định tuyến tương thích ngược cho xét duyệt yêu cầu hủy
   */
  async reviewRequest(
    requestId: string,
    dto: ReviewCancellationRequestDto,
    user: User,
  ) {
    const request = await this.requestRepo.findOne({
      where: { id: requestId },
    });
    if (!request) {
      throw new NotFoundException('Không tìm thấy yêu cầu hủy.');
    }

    const booking = await this.bookingRepo.findOne({
      where: { id: request.bookingId },
    });
    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng liên quan.');
    }

    const existingPaidTx =
      typeof this.paymentRepo?.findOne === 'function'
        ? await this.paymentRepo.findOne({
            where: {
              bookingId: booking.id,
              status: In([
                PaymentTransactionStatus.PAID,
                PaymentTransactionStatus.PAID_REQUIRES_REVIEW,
                PaymentTransactionStatus.REFUND_PENDING,
                PaymentTransactionStatus.REFUNDED,
              ]),
            },
            order: { attemptNo: 'DESC' },
          })
        : null;

    const isUnpaidOrder =
      !existingPaidTx && UNPAID_ORDER_CANCELLABLE_STATUSES.includes(booking.status);

    if (isUnpaidOrder) {
      return this.unpaidFlow.reviewUnpaidOrderCancellationRequest(
        requestId,
        dto,
        user,
      );
    }

    return this.paidFlow.reviewPaidBookingCancellationRequest(
      requestId,
      dto,
      user,
    );
  }

  /**
   * Lấy danh sách yêu cầu hủy theo phân quyền (chuẩn hóa đầy đủ trường camelCase phục vụ đối chiếu cho Khách hàng, Lễ tân & Quản lý)
   */
  async findAll(user: User) {
    if (typeof this.dataSource?.query === 'function') {
      let whereSql = '';
      const params: unknown[] = [];

      if (user.role === 'CUSTOMER') {
        whereSql = 'WHERE (r.requested_by = ? OR b.user_id = ?)';
        params.push(user.id, user.id);
      } else if (user.role === 'EMPLOYEE') {
        whereSql = `WHERE EXISTS (
          SELECT 1 FROM hotel_staff hs
          WHERE hs.hotel_id = b.hotel_id
            AND hs.staff_user_id = ?
            AND hs.status = 'ACTIVE'
        )`;
        params.push(user.id);
      } else if (user.role !== 'ADMIN') {
        return [];
      }

      const rows = await this.dataSource.query(
        `
        SELECT
          r.id AS id,
          r.booking_id AS bookingId,
          b.booking_code AS bookingCode,
          b.status AS bookingStatus,
          b.hotel_id AS hotelId,
          h.name AS hotelName,
          b.contact_name AS contactName,
          b.contact_phone AS contactPhone,
          b.requested_room_count AS requestedRoomCount,
          b.estimated_total AS estimatedTotal,
          b.check_in_at AS checkInAt,
          b.check_out_at AS checkOutAt,
          b.handled_by AS handledBy,
          u_handler.full_name AS handledByName,
          (
            SELECT g.delegate_staff_id
            FROM booking_coverage_grants g
            WHERE g.booking_id = b.id
              AND g.status = 'ACTIVE'
              AND g.start_at <= NOW()
              AND g.end_at > NOW()
            ORDER BY g.id DESC
            LIMIT 1
          ) AS activeDelegateId,
          (
            SELECT u_del.full_name
            FROM booking_coverage_grants g
            INNER JOIN users u_del ON u_del.id = g.delegate_staff_id
            WHERE g.booking_id = b.id
              AND g.status = 'ACTIVE'
              AND g.start_at <= NOW()
              AND g.end_at > NOW()
            ORDER BY g.id DESC
            LIMIT 1
          ) AS activeDelegateName,
          r.requested_by AS requestedBy,
          u_req.full_name AS requestedByName,
          r.requester_type AS requesterType,
          r.scope AS scope,
          r.room_incident_id AS roomIncidentId,
          r.reason AS reason,
          r.status AS status,
          r.reviewed_by AS reviewedBy,
          u_rev.full_name AS reviewedByName,
          r.reviewed_at AS reviewedAt,
          r.review_note AS reviewNote,
          r.refund_amount AS refundAmount,
          r.created_at AS createdAt,
          r.updated_at AS updatedAt,
          (SELECT pt.status FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS paymentStatus,
          EXISTS (
            SELECT 1 FROM payment_transactions pt2
            WHERE pt2.booking_id = b.id
              AND pt2.status IN ('PAID', 'PAID_REQUIRES_REVIEW', 'REFUND_PENDING', 'REFUNDED')
          ) AS hasPaidTransaction,
          (
            SELECT GROUP_CONCAT(CONCAT(COALESCE(rm.name, CONCAT('Phòng #', br.room_id)), ' (x', br.quantity, ')') SEPARATOR ', ')
            FROM booking_rooms br
            LEFT JOIN rooms rm ON rm.id = br.room_id
            WHERE br.booking_id = b.id
          ) AS roomSummaryLabel
        FROM booking_cancellation_requests r
        INNER JOIN bookings b ON b.id = r.booking_id
        LEFT JOIN hotels h ON h.id = b.hotel_id
        LEFT JOIN users u_handler ON u_handler.id = b.handled_by
        LEFT JOIN users u_req ON u_req.id = r.requested_by
        LEFT JOIN users u_rev ON u_rev.id = r.reviewed_by
        ${whereSql}
        ORDER BY
          CASE WHEN r.status = 'PENDING' THEN 0 ELSE 1 END ASC,
          r.created_at DESC
        `,
        params,
      );

      const list: Record<string, unknown>[] = Array.isArray(rows) ? rows : [];
      const details = await loadCancellationRefundDetails(
        this.dataSource,
        list.map((row) => ({ id: String(row.id), bookingId: String(row.bookingId) })),
        { includeInternalError: user.role !== 'CUSTOMER' },
      );
      return list.map(
        (row) => ({
          ...row,
          ...(details.get(String(row.id)) as CancellationRefundDetails),
          id: String(row.id),
          bookingId: String(row.bookingId),
          hotelId: row.hotelId ? String(row.hotelId) : undefined,
          handledBy: row.handledBy ? String(row.handledBy) : null,
          activeDelegateId: row.activeDelegateId ? String(row.activeDelegateId) : null,
          requestedBy: String(row.requestedBy),
          roomIncidentId: row.roomIncidentId ? String(row.roomIncidentId) : null,
          reviewedBy: row.reviewedBy ? String(row.reviewedBy) : null,
          isUnpaidOrder: !Boolean(Number(row.hasPaidTransaction || 0)),
        }),
      );
    }

    if (user.role === 'ADMIN') {
      return await this.requestRepo.find({
        order: { createdAt: 'DESC' },
      });
    }

    if (user.role === 'CUSTOMER') {
      return await this.requestRepo.find({
        where: { requestedBy: user.id },
        order: { createdAt: 'DESC' },
      });
    }

    return [];
  }

  /**
   * Xem chi tiết yêu cầu hủy
   */
  async findOne(id: string, user: User) {
    const request = await this.requestRepo.findOne({ where: { id } });
    if (!request) {
      throw new NotFoundException('Không tìm thấy yêu cầu hủy.');
    }

    const booking = await this.bookingRepo.findOne({
      where: { id: request.bookingId },
    });
    if (booking) {
      await this.bookingAccessService.assertCanView(booking, user);
    }

    const details = await loadCancellationRefundDetails(this.dataSource, [
      { id: String(request.id), bookingId: String(request.bookingId) },
    ], { includeInternalError: user.role !== 'CUSTOMER' });
    return { ...request, ...details.get(String(request.id)) };
  }
}
