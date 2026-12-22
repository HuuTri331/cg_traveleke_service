import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';

import { InjectRepository } from '@nestjs/typeorm';

import { DataSource, Repository } from 'typeorm';
import Redis from 'ioredis';

import { Room } from '../rooms/entities/room.entity';

import { CreateBookingDto } from './dto/create-booking.dto';
import { QueryBookingDto } from './dto/query-booking.dto';
import { UpdateBookingStatusDto } from './dto/update-booking-status.dto';
import { Booking, BookingStatus } from './entities/booking.entity';
import { BookingRoom } from './entities/booking-room.entity';
import { BookingStatusLog } from './entities/booking-status-log.entity';
import { IdGeneratorService } from '../common/id/id-generator.service';
import { logWithTrace } from '../observability/trace-logger';
import { normalizePagination, buildPaginationMeta } from '../common/pagination';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { REDIS_CLIENT } from '../redis/redis.constants';
import { RedisLockService } from '../redis/redis-lock.service';
import {
  runWithDeadlockRetry,
  deterministicSort,
} from '../common/database/transaction-retry.helper';
import { BookingAccessService } from './services/booking-access.service';
import { assertBookingOperator } from './services/booking-operation-policy';
import { BookingCoverageService } from '../booking-coverage/booking-coverage.service';
import { BookingPresenceService } from '../booking-presence/booking-presence.service';
import { InventoryService } from '../inventory/inventory.service';
import {
  RetryPaymentPricingReconcilerService,
  RetryPricingEvaluationResult,
} from '../payments/services/retry-payment-pricing-reconciler.service';
import {
  BundledPaidServiceItemDto,
  PreBookedBundledServiceFulfillmentService,
} from '../services/prebooked-bundled-service-fulfillment.service';
import { User } from '../users/entities/user.entity';
import { OutboxEvent, OutboxEventStatus } from '../outbox/entities/outbox-event.entity';

import {
  BookingPresenceEvent,
  PresenceEventType,
  PresenceActorType,
} from '../booking-presence/entities/booking-presence-event.entity';
import {
  BookingAssignment,
  AssignmentType,
} from '../booking-assignment/entities/booking-assignment.entity';
import {
  BookingAssignmentState,
  AssignmentStateStatus,
} from '../booking-assignment/entities/booking-assignment-state.entity';

/**
 * State machine: Các chuyển trạng thái hợp lệ cho booking.
 * Key = trạng thái hiện tại, Value = danh sách trạng thái có thể chuyển sang.
 */
const VALID_STATUS_TRANSITIONS: Record<string, string[]> = {
  // Đơn chưa thanh toán có thể chuyển sang PENDING (khi IPN), hết hạn, thất bại thanh toán, xem xét, hủy đơn chưa trả tiền hoặc từ chối do spam
  PAYMENT_PENDING: ['PENDING', 'PAYMENT_EXPIRED', 'PAYMENT_FAILED', 'PAYMENT_REVIEW', 'CANCELLED', 'REJECTED'],
  // Đơn đã thanh toán (PENDING, CONFIRMED): KHÔNG được hủy trực tiếp bằng updateStatus()
  // Việc hủy và hoàn tiền BẮT BUỘC phải qua quy trình CancellationsService.reviewRequest(APPROVE)
  PENDING: ['CONFIRMED', 'NO_SHOW'],
  CONFIRMED: ['CHECKED_IN', 'NO_SHOW'],
  NO_SHOW: ['CHECKED_IN', 'CLOSED_NO_SHOW'],
  CHECKED_IN: ['COMPLETED'],
  CLOSED_NO_SHOW: [],
  PAYMENT_REVIEW: [],
  // PAYMENT_EXPIRED / PAYMENT_FAILED được mở lại qua PaymentAttemptService.retryPayment(), tự hủy sau 2h hoặc từ chối do spam
  PAYMENT_EXPIRED: ['PAYMENT_PENDING', 'CANCELLED', 'REJECTED'],
  PAYMENT_FAILED: ['PAYMENT_PENDING', 'CANCELLED', 'REJECTED'],
  REJECTED: [],
  COMPLETED: [],
  CANCELLED: [],
};

import { PaymentsService } from '../payments/payments.service';

@Injectable()
export class BookingsService {
  private readonly idGen: IdGeneratorService;

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,

    @InjectRepository(BookingRoom)
    private readonly bookingRoomRepository: Repository<BookingRoom>,

    @InjectRepository(BookingStatusLog)
    private readonly bookingStatusLogRepository: Repository<BookingStatusLog>,

    @InjectRepository(Room)
    private readonly roomRepository: Repository<Room>,

    private readonly dataSource: DataSource,
    @Optional() idGenerator?: IdGeneratorService,
    @Optional() private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    @Inject(REDIS_CLIENT)
    private readonly redisClient?: Redis,
    @Optional()
    private readonly redisLockService?: RedisLockService,
    @Optional()
    @Inject(forwardRef(() => PaymentsService))
    private readonly paymentsService?: PaymentsService,
    @Optional()
    private readonly bookingAccessService?: BookingAccessService,
    @Optional()
    private readonly inventoryService?: InventoryService,
    @Optional()
    private readonly bookingCoverageService?: BookingCoverageService,
    @Optional()
    private readonly bookingPresenceService?: BookingPresenceService,
    @Optional()
    @Inject(forwardRef(() => RetryPaymentPricingReconcilerService))
    private readonly retryPricingReconciler?: RetryPaymentPricingReconcilerService,
    @Optional()
    private readonly preBookedBundledService?: PreBookedBundledServiceFulfillmentService,
  ) {
    this.idGen = idGenerator ?? new IdGeneratorService();
  }

  async retryPayment(bookingId: string, userId: string, clientIp = '127.0.0.1') {
    if (!this.paymentsService) {
      throw new BadRequestException('Dịch vụ thanh toán chưa sẵn sàng.');
    }
    return this.paymentsService.retryPayment(bookingId, userId, clientIp);
  }

  // ============================================================
  // TẠO BOOKING (Khách hàng)
  // ============================================================

  async create(dto: CreateBookingDto, clientIp = '127.0.0.1', authenticatedUserId?: string) {
    const authoritativeUserId = authenticatedUserId || dto.userId;
    if (this.paymentsService && authoritativeUserId) {
      dto.userId = authoritativeUserId;
      const session = await this.paymentsService.createCheckoutSession(
        dto,
        authoritativeUserId,
        clientIp,
      );
      return {
        message: 'Tạo đơn đặt phòng thành công, vui lòng tiến hành thanh toán.',
        data: session,
      };
    }

    throw new BadRequestException('Dịch vụ checkout chưa sẵn sàng. Không tạo booking website ngoài luồng thanh toán.');
  }

  // ============================================================
  // DANH SÁCH BOOKINGS (Admin/Employee)
  // ============================================================

  async findAll(query: QueryBookingDto, actor?: User) {
    const { page, limit, skip, perPage } = normalizePagination(query, 20, 100);

    const qb = this.dataSource
      .createQueryBuilder()
      .select([
        'b.id AS id',
        'b.booking_code AS bookingCode',
        'b.user_id AS userId',
        'b.hotel_id AS hotelId',
        'b.contact_name AS contactName',
        'b.contact_email AS contactEmail',
        'b.contact_phone AS contactPhone',
        'b.check_in_at AS checkInAt',
        'b.check_out_at AS checkOutAt',
        'b.total_guests AS totalGuests',
        'b.requested_room_count AS requestedRoomCount',
        'b.estimated_total AS estimatedTotal',
        'b.status AS status',
        'b.special_request AS specialRequest',
        'b.handled_by AS handledBy',
        'b.assignment_type AS assignmentType',
        'b.assignment_note AS assignmentNote',
        'b.reassigned_at AS reassignedAt',
        'b.reassigned_by AS reassignedBy',
        'b.confirmed_at AS confirmedAt',
        'b.rejected_at AS rejectedAt',
        'b.cancelled_at AS cancelledAt',
        'b.created_at AS createdAt',
        'h.name AS hotelName',
        'h.address AS hotelAddress',
        'u.full_name AS customerName',
        'u.email AS customerEmail',
        'staff.full_name AS handledByName',
        'staff.email AS handledByEmail',
        'staff.role AS handledByRole',
        '(SELECT pt.status FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS paymentStatus',
        '(SELECT pt.vnp_transaction_no FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS vnpTransactionNo',
        '(SELECT pt.amount FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS paidAmount',
        '(SELECT bh.status FROM booking_holds bh WHERE bh.booking_id = b.id LIMIT 1) AS holdStatus',
      ])
      .from('bookings', 'b')
      .leftJoin('hotels', 'h', 'h.id = b.hotel_id')
      .leftJoin('users', 'u', 'u.id = b.user_id')
      .leftJoin('users', 'staff', 'staff.id = b.handled_by')
      .orderBy('b.created_at', 'DESC');

    if (actor && actor.role === 'EMPLOYEE') {
      if (query.hotelId && typeof this.dataSource?.query === 'function') {
        const [membership] = await this.dataSource.query(
          `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
          [query.hotelId, actor.id],
        );
        if (!membership) {
          throw new ForbiddenException('Bạn không thuộc nhân sự đang hoạt động tại khách sạn này.');
        }
      }
      qb.andWhere(
        `b.hotel_id IN (SELECT hs.hotel_id FROM hotel_staff hs WHERE hs.staff_user_id = :actorId AND hs.status = 'ACTIVE')`,
        { actorId: actor.id },
      );
    }

    // Filter theo status (hỗ trợ cả filter đặc biệt CANCELLATION_PENDING, REFUND_PENDING, REFUNDED)
    if (query.status === 'CANCELLATION_PENDING') {
      qb.andWhere(
        `EXISTS (
          SELECT 1 FROM booking_cancellation_requests bcr
          WHERE bcr.booking_id = b.id AND bcr.status = 'PENDING'
        )`,
      );
    } else if (
      query.status === 'REFUND_PENDING' ||
      query.status === 'REFUNDED'
    ) {
      qb.andWhere(
        `(SELECT pt.status FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) = :ptStatus`,
        { ptStatus: query.status },
      );
    } else if (query.status) {
      qb.andWhere('b.status = :status', { status: query.status });
    }

    // Filter theo hotelId
    if (query.hotelId) {
      qb.andWhere('b.hotel_id = :hotelId', { hotelId: query.hotelId });
    }

    // Search theo mã hóa đơn, mã vé (VE001 / BK..-VE001), số phòng vật lý (301..), khách hàng
    if (query.search?.trim()) {
      const search = `%${query.search.trim()}%`;
      qb.andWhere(
        `(
          b.booking_code LIKE :search
          OR b.contact_name LIKE :search
          OR b.contact_email LIKE :search
          OR b.contact_phone LIKE :search
          OR u.full_name LIKE :search
          OR EXISTS (
            SELECT 1 FROM booking_order_tickets bot
            WHERE bot.booking_id = b.id
              AND (
                bot.ticket_code LIKE :search
                OR bot.ticket_label LIKE :search
                OR bot.allocated_room_number LIKE :search
              )
          )
        )`,
        { search },
      );
    }

    // Đếm tổng
    const totalQuery = qb.clone();
    const totalResult = await totalQuery.select('COUNT(*) AS cnt').getRawOne();
    const total = Number(totalResult?.cnt || 0);

    // Phân trang an toàn với skip và limit đã được chuẩn hóa
    qb.offset(skip).limit(limit);

    const rawData = await qb.getRawMany();
    const data = await this.enrichBookingsWithInvoiceLinesAndTickets(rawData, false);

    return {
      data,
      meta: buildPaginationMeta({
        page,
        limit,
        total,
        dataLength: data.length,
      }),
    };
  }

  /**
   * Gắn danh sách hạng phòng (bookingLines) và danh sách mã vé (VE001..VE00N) vào danh sách hóa đơn mà không nhân bản dòng hóa đơn.
   */
  private async enrichBookingsWithInvoiceLinesAndTickets<T extends Record<string, any>>(
    rows: T[],
    redactCustomerRoomBeforeCheckIn: boolean,
  ): Promise<T[]> {
    if (!Array.isArray(rows) || rows.length === 0 || typeof this.dataSource?.query !== 'function') {
      return rows;
    }
    const bookingIds = Array.from(
      new Set(rows.map((r) => String(r.id || '')).filter(Boolean)),
    );
    if (bookingIds.length === 0) return rows;

    const ph = bookingIds.map(() => '?').join(',');
    const linesByBooking = new Map<string, Array<Record<string, any>>>();
    const ticketsByBooking = new Map<string, Array<Record<string, any>>>();
    const latestCancelByBooking = new Map<string, Record<string, any>>();
    const serviceInvoicesByBooking = new Map<string, Array<Record<string, any>>>();
    const retryPricingByBooking = new Map<string, RetryPricingEvaluationResult>();
    let bundledPaidByBooking = new Map<string, BundledPaidServiceItemDto[]>();

    try {
      const cancelRows = await this.dataSource.query(
        `SELECT
           r.id AS cancellationRequestId,
           r.booking_id AS bookingId,
           r.status AS cancellationStatus,
           r.reason AS cancellationReason,
           r.requester_type AS cancellationRequesterType,
           r.requested_by AS cancellationRequestedBy,
           u_req.full_name AS cancellationRequestedByName,
           r.reviewed_by AS cancellationReviewedBy,
           u_rev.full_name AS cancellationReviewedByName,
           r.reviewed_at AS cancellationReviewedAt,
           r.review_note AS cancellationReviewNote,
           r.refund_amount AS cancellationRefundAmount,
           r.created_at AS cancellationRequestedAt
         FROM booking_cancellation_requests r
         LEFT JOIN users u_req ON u_req.id = r.requested_by
         LEFT JOIN users u_rev ON u_rev.id = r.reviewed_by
         WHERE r.booking_id IN (${ph})
         ORDER BY
           CASE WHEN r.status = 'PENDING' THEN 0 WHEN r.status = 'APPROVED' THEN 1 ELSE 2 END ASC,
           r.id DESC`,
        bookingIds,
      );
      if (Array.isArray(cancelRows)) {
        for (const cr of cancelRows) {
          const bKey = String(cr.bookingId);
          if (!latestCancelByBooking.has(bKey)) {
            latestCancelByBooking.set(bKey, {
              cancellationRequestId: String(cr.cancellationRequestId),
              cancellationStatus: cr.cancellationStatus,
              cancellationReason: cr.cancellationReason || null,
              cancellationRequesterType: cr.cancellationRequesterType || null,
              cancellationRequestedBy: cr.cancellationRequestedBy ? String(cr.cancellationRequestedBy) : null,
              cancellationRequestedByName: cr.cancellationRequestedByName || null,
              cancellationReviewedBy: cr.cancellationReviewedBy ? String(cr.cancellationReviewedBy) : null,
              cancellationReviewedByName: cr.cancellationReviewedByName || null,
              cancellationReviewedAt: cr.cancellationReviewedAt || null,
              cancellationReviewNote: cr.cancellationReviewNote || null,
              cancellationRefundAmount: cr.cancellationRefundAmount ?? '0.00',
              cancellationRequestedAt: cr.cancellationRequestedAt || null,
            });
          }
        }
      }
    } catch {}

    try {
      const lineRows = await this.dataSource.query(
        `SELECT
           br.id,
           br.booking_id AS bookingId,
           br.room_id AS roomId,
           br.quantity,
           br.price_per_night AS pricePerNight,
           br.nights,
           br.subtotal,
           r.name AS roomName,
           r.cover_image_url AS roomImage
         FROM booking_rooms br
         LEFT JOIN rooms r ON r.id = br.room_id
         WHERE br.booking_id IN (${ph})
         ORDER BY br.id ASC`,
        bookingIds,
      );
      if (Array.isArray(lineRows)) {
        for (const lr of lineRows) {
          const bKey = String(lr.bookingId);
          if (!linesByBooking.has(bKey)) linesByBooking.set(bKey, []);
          linesByBooking.get(bKey)!.push(lr);
        }
      }
    } catch {}

    try {
      const ticketRows = await this.dataSource.query(
        `SELECT
           t.id,
           t.booking_id AS bookingId,
           t.ticket_index AS ticketIndex,
           t.ticket_label AS ticketLabel,
           t.ticket_code AS ticketCode,
           t.room_type_id AS roomTypeId,
           t.room_type_name AS roomTypeName,
           t.allocated_unit_id AS allocatedUnitId,
           t.allocated_room_number AS allocatedRoomNumber,
           t.adults_count AS adultsCount,
           t.children_count AS childrenCount,
           t.guest_name AS guestName,
           t.allocated_payable_amount AS allocatedPayableAmount,
           t.ticket_status AS ticketStatus,
           t.arrived_waiting_at AS arrivedWaitingAt,
           t.checked_in_at AS checkedInAt,
           t.checked_out_at AS checkedOutAt,
           ru.housekeeping_state AS unitHousekeepingState,
           ru.cleaning_expected_ready_at AS unitCleaningExpectedReadyAt
         FROM booking_order_tickets t
         LEFT JOIN room_units ru ON ru.id = t.allocated_unit_id
         WHERE t.booking_id IN (${ph})
         ORDER BY t.ticket_index ASC`,
        bookingIds,
      );
      if (Array.isArray(ticketRows)) {
        for (const tr of ticketRows) {
          const bKey = String(tr.bookingId);
          if (!ticketsByBooking.has(bKey)) ticketsByBooking.set(bKey, []);
          const revealRoom =
            !redactCustomerRoomBeforeCheckIn ||
            tr.ticketStatus === 'CHECKED_IN' ||
            tr.ticketStatus === 'CHECKED_OUT' ||
            tr.ticketStatus === 'ARRIVED_WAITING_CLEANING';
          ticketsByBooking.get(bKey)!.push({
            ...tr,
            allocatedUnitId: revealRoom ? tr.allocatedUnitId : null,
            allocatedRoomNumber: revealRoom ? tr.allocatedRoomNumber : null,
            allocatedPayableAmount: Number(tr.allocatedPayableAmount || 0),
          });
        }
      }
    } catch {}

    try {
      const svcInvRows = await this.dataSource.query(
        `SELECT
           inv.id,
           inv.invoice_code AS invoiceCode,
           inv.txn_ref AS txnRef,
           inv.attempt_no AS attemptNo,
           inv.booking_id AS bookingId,
           inv.booking_code AS bookingCode,
           inv.hotel_id AS hotelId,
           inv.user_id AS userId,
           inv.ticket_id AS ticketId,
           inv.ticket_code AS ticketCode,
           inv.room_type_id AS roomTypeId,
           inv.room_type_name AS roomTypeName,
           inv.room_number AS roomNumber,
           inv.items_json AS itemsJson,
           inv.gross_amount AS grossAmount,
           inv.direct_discount_amount AS directDiscountAmount,
           inv.benefit_balance_applied AS benefitBalanceApplied,
           inv.final_payable_amount AS finalPayableAmount,
           inv.payment_status AS paymentStatus,
           inv.order_status AS orderStatus,
           inv.vnp_transaction_no AS vnpTransactionNo,
           inv.bank_code AS bankCode,
           inv.paid_at AS paidAt,
           inv.gateway_expire_at AS gatewayExpireAt,
           inv.note,
           inv.confirmed_by AS confirmedBy,
           inv.confirmed_by_name AS confirmedByName,
           inv.confirmed_at AS confirmedAt,
           inv.confirm_note AS confirmNote,
           inv.cancelled_by AS cancelledBy,
           inv.cancelled_by_name AS cancelledByName,
           inv.cancelled_at AS cancelledAt,
           inv.cancel_reason AS cancelReason,
           inv.refund_amount AS refundAmount,
           inv.refund_provider_ref AS refundProviderRef,
           inv.email_sent_at AS emailSentAt,
           inv.created_at AS createdAt,
           inv.updated_at AS updatedAt
         FROM in_stay_service_invoices inv
         WHERE inv.booking_id IN (${ph})
         ORDER BY inv.id DESC`,
        bookingIds,
      );
      if (Array.isArray(svcInvRows)) {
        const nowMs = Date.now();
        for (const sr of svcInvRows) {
          const bKey = String(sr.bookingId);
          if (!serviceInvoicesByBooking.has(bKey)) {
            serviceInvoicesByBooking.set(bKey, []);
          }
          let items: any[] = [];
          if (typeof sr.itemsJson === 'string' && sr.itemsJson.trim()) {
            try {
              const parsed = JSON.parse(sr.itemsJson);
              if (Array.isArray(parsed)) items = parsed;
            } catch {}
          } else if (Array.isArray(sr.itemsJson)) {
            items = sr.itemsJson;
          }
          let pStatus = String(sr.paymentStatus || 'PAYMENT_PENDING');
          let oStatus = String(sr.orderStatus || 'PAYMENT_PENDING');
          if (
            pStatus === 'PAYMENT_PENDING' &&
            oStatus === 'PAYMENT_PENDING' &&
            sr.gatewayExpireAt &&
            new Date(sr.gatewayExpireAt).getTime() <= nowMs
          ) {
            pStatus = 'PAYMENT_EXPIRED';
            oStatus = 'PAYMENT_EXPIRED';
          }
          serviceInvoicesByBooking.get(bKey)!.push({
            id: String(sr.id),
            invoiceCode: sr.invoiceCode,
            txnRef: sr.txnRef,
            attemptNo: Number(sr.attemptNo || 1),
            bookingId: String(sr.bookingId),
            bookingCode: sr.bookingCode,
            hotelId: String(sr.hotelId),
            userId: String(sr.userId),
            ticketId: sr.ticketId ? String(sr.ticketId) : null,
            ticketCode: sr.ticketCode || null,
            roomTypeId: String(sr.roomTypeId),
            roomTypeName: sr.roomTypeName,
            roomNumber: sr.roomNumber || null,
            items,
            grossAmount: Math.round(Number(sr.grossAmount || 0)),
            directDiscountAmount: Math.round(Number(sr.directDiscountAmount || 0)),
            benefitBalanceApplied: Math.round(Number(sr.benefitBalanceApplied || 0)),
            finalPayableAmount: Math.round(Number(sr.finalPayableAmount || 0)),
            paymentStatus: pStatus,
            orderStatus: oStatus,
            vnpTransactionNo: sr.vnpTransactionNo || null,
            bankCode: sr.bankCode || null,
            paidAt: sr.paidAt || null,
            gatewayExpireAt: sr.gatewayExpireAt || null,
            note: sr.note || null,
            confirmedBy: sr.confirmedBy ? String(sr.confirmedBy) : null,
            confirmedByName: sr.confirmedByName || null,
            confirmedAt: sr.confirmedAt || null,
            confirmNote: sr.confirmNote || null,
            cancelledBy: sr.cancelledBy ? String(sr.cancelledBy) : null,
            cancelledByName: sr.cancelledByName || null,
            cancelledAt: sr.cancelledAt || null,
            cancelReason: sr.cancelReason || null,
            refundAmount: Math.round(Number(sr.refundAmount || 0)),
            refundProviderRef: sr.refundProviderRef || null,
            emailSentAt: sr.emailSentAt || null,
            createdAt: sr.createdAt,
            updatedAt: sr.updatedAt,
          });
        }
      }
    } catch {}

    if (this.retryPricingReconciler) {
      const evalNow = new Date();
      for (const row of rows) {
        const bKey = String(row.id || '');
        if (!bKey) continue;
        const isPastWindowPending =
          row.status === 'PAYMENT_PENDING' &&
          row.paymentStatus !== 'PAID' &&
          Boolean(
            (row.gatewayExpireAt && new Date(row.gatewayExpireAt) <= evalNow) ||
              (row.holdExpiresAt && new Date(row.holdExpiresAt) <= evalNow),
          );
        const isExpiredOrFailedUnpaid =
          row.paymentStatus !== 'PAID' &&
          (row.status === 'PAYMENT_EXPIRED' ||
            row.status === 'PAYMENT_FAILED' ||
            isPastWindowPending);

        if (isExpiredOrFailedUnpaid) {
          try {
            const bookingLike = {
              id: bKey,
              bookingCode: String(row.bookingCode || ''),
              hotelId: String(row.hotelId || ''),
              userId: String(row.userId || ''),
              checkInAt: row.checkInAt ? new Date(row.checkInAt) : evalNow,
              checkOutAt: row.checkOutAt
                ? new Date(row.checkOutAt)
                : new Date(evalNow.getTime() + 86400000),
              totalGuests: Number(row.totalGuests || 1),
              requestedRoomCount: Number(row.requestedRoomCount || row.quantity || 1),
              estimatedTotal: String(row.estimatedTotal || '0'),
              status: row.status,
            } as unknown as Booking;

            const preview = await this.retryPricingReconciler.previewRetryPricing(
              bookingLike,
              this.dataSource.manager,
              evalNow,
            );
            if (preview.hasAuthoritativeLines) {
              retryPricingByBooking.set(bKey, preview);
            }
          } catch {}
        }
      }
    }

    if (this.preBookedBundledService) {
      try {
        bundledPaidByBooking =
          await this.preBookedBundledService.buildBundledPaidServicesMapForBookings(
            rows.map((r) => ({
              id: String(r.id),
              bookingCode: String(r.bookingCode || ''),
              hotelId: String(r.hotelId || ''),
              hotelName: r.hotelName || null,
              orderTickets: ticketsByBooking.get(String(r.id)) || [],
              contactName: r.contactName || null,
              customerName: r.customerName || null,
              contactEmail: r.contactEmail || null,
              customerEmail: r.customerEmail || null,
              handledBy: r.handledBy || null,
              handledByName: r.handledByName || null,
              status: String(r.status || ''),
              paymentStatus: r.paymentStatus || null,
              checkInAt: r.checkInAt || null,
              actualCheckInAt: r.actualCheckInAt || null,
            })),
          );
      } catch {}
    }

    return rows.map((row) => {
      const bKey = String(row.id);
      const lines = linesByBooking.get(bKey) || [];
      const tickets = ticketsByBooking.get(bKey) || [];

      const roomSummaryLabel =
        lines.length > 1
          ? lines
              .map((l) => `${l.roomName || `Phòng #${l.roomId}`} (x${l.quantity})`)
              .join(', ')
          : lines.length === 1
            ? Number(lines[0].quantity || 1) > 1
              ? `${lines[0].roomName || row.roomName || ''} (x${lines[0].quantity})`
              : lines[0].roomName || row.roomName || ''
            : row.roomName || '';

      let checkedInCount = 0;
      let waitingCleaningCount = 0;
      let pendingCheckInCount = 0;
      let checkedOutCount = 0;
      let cancelledCount = 0;
      for (const tk of tickets) {
        if (tk.ticketStatus === 'CHECKED_IN') checkedInCount += 1;
        else if (tk.ticketStatus === 'ARRIVED_WAITING_CLEANING') waitingCleaningCount += 1;
        else if (tk.ticketStatus === 'CHECKED_OUT') checkedOutCount += 1;
        else if (tk.ticketStatus === 'CANCELLED') cancelledCount += 1;
        else pendingCheckInCount += 1;
      }

      const ticketSummary =
        tickets.length > 0
          ? {
              totalTickets: tickets.length,
              totalActiveTickets: tickets.length - cancelledCount,
              checkedInCount,
              waitingCleaningCount,
              pendingCheckInCount,
              checkedOutCount,
              cancelledCount,
            }
          : null;

      const latestCancel = latestCancelByBooking.get(bKey) || null;
      const retryPricing = retryPricingByBooking.get(bKey) || null;

      return {
        ...row,
        ...(retryPricing
          ? {
              estimatedTotal: retryPricing.payableTotal.toFixed(2),
            }
          : {}),
        retryPricing,
        ...(latestCancel || {
          cancellationRequestId: null,
          cancellationStatus: null,
          cancellationReason: null,
          cancellationRequesterType: null,
          cancellationRequestedBy: null,
          cancellationRequestedByName: null,
          cancellationReviewedBy: null,
          cancellationReviewedByName: null,
          cancellationReviewedAt: null,
          cancellationReviewNote: null,
          cancellationRefundAmount: null,
          cancellationRequestedAt: null,
        }),
        roomName:
          lines.length > 1
            ? lines.map((l) => `${l.roomName || `Phòng #${l.roomId}`} (x${l.quantity})`).join(', ')
            : row.roomName || lines[0]?.roomName || undefined,
        roomSummaryLabel,
        bookingLines: lines,
        orderTickets: tickets,
        ticketSummary,
        inStayServiceInvoices: serviceInvoicesByBooking.get(bKey) || [],
        bundledPaidServices: bundledPaidByBooking.get(bKey) || [],
      };
    });
  }

  // ============================================================
  // CHI TIẾT BOOKING
  // ============================================================

  async findOne(id: string, user?: User) {
    const bookings = await this.dataSource.query(
      `
      SELECT
        b.id,
        b.booking_code AS bookingCode,
        b.user_id AS userId,
        b.hotel_id AS hotelId,
        b.contact_name AS contactName,
        b.contact_email AS contactEmail,
        b.contact_phone AS contactPhone,
        b.check_in_at AS checkInAt,
        b.check_out_at AS checkOutAt,
        b.total_guests AS totalGuests,
        b.requested_room_count AS requestedRoomCount,
        b.estimated_total AS estimatedTotal,
        b.status,
        b.special_request AS specialRequest,
        b.handled_by AS handledBy,
        b.assignment_type AS assignmentType,
        b.assignment_note AS assignmentNote,
        b.reassigned_at AS reassignedAt,
        b.reassigned_by AS reassignedBy,
        b.confirmed_at AS confirmedAt,
        b.rejected_at AS rejectedAt,
        b.cancelled_at AS cancelledAt,
        b.created_at AS createdAt,
        b.actual_check_in_at AS actualCheckInAt,
        b.actual_check_out_at AS actualCheckOutAt,
        b.late_check_in_recovered_at AS lateCheckInRecoveredAt,
        b.no_show_at AS noShowAt,
        b.no_show_closed_at AS noShowClosedAt,
        b.late_arrival_expected_at AS lateArrivalExpectedAt,
        b.late_arrival_note AS lateArrivalNote,
        b.presence_version AS presenceVersion,

        br.room_id AS roomId,
        br.quantity,
        br.price_per_night AS pricePerNight,
        br.nights,
        br.subtotal,

        r.name AS roomName,
        r.cover_image_url AS roomImage,

        h.name AS hotelName,
        h.address AS hotelAddress,
        h.cover_image_url AS hotelImage,

        u.full_name AS customerName,
        u.email AS customerEmail,
        u.phone AS customerPhone,

        staff.full_name AS handledByName,
        staff.email AS handledByEmail,
        staff.role AS handledByRole,

        (SELECT pt.status FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS paymentStatus,
        (SELECT pt.vnp_transaction_no FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS vnpTransactionNo,
        (SELECT pt.amount FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS paidAmount,
        (SELECT pt.paid_at FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS paidAt,
        (SELECT bh.status FROM booking_holds bh WHERE bh.booking_id = b.id LIMIT 1) AS holdStatus

      FROM bookings b
      LEFT JOIN booking_rooms br ON br.booking_id = b.id
      LEFT JOIN rooms r ON r.id = br.room_id
      LEFT JOIN hotels h ON h.id = b.hotel_id
      LEFT JOIN users u ON u.id = b.user_id
      LEFT JOIN users staff ON staff.id = b.handled_by
      WHERE b.id = ?
      `,
      [id],
    );

    if (!bookings || bookings.length === 0) {
      throw new NotFoundException('Không tìm thấy booking.');
    }

    const bookingData = { ...bookings[0] };
    if (bookings.length > 1) {
      bookingData.roomName = bookings
        .map((r: any) => `${r.roomName || `Phòng #${r.roomId}`} (x${r.quantity || 1})`)
        .join(', ');
      bookingData.quantity = bookings.reduce(
        (sum: number, r: any) => sum + Number(r.quantity || 1),
        0,
      );
      bookingData.subtotal = bookings
        .reduce((sum: number, r: any) => sum + Number(r.subtotal || 0), 0)
        .toFixed(2);
    }
    const [enrichedSingle] = await this.enrichBookingsWithInvoiceLinesAndTickets(
      [bookingData],
      user?.role === 'CUSTOMER',
    );
    Object.assign(bookingData, enrichedSingle);

    // Resource authorization check
    if (user && this.bookingAccessService) {
      await this.bookingAccessService.assertCanView(
        { userId: bookingData.userId, hotelId: bookingData.hotelId },
        user,
      );
    }

    // Lấy lịch sử trạng thái
    const statusLogs = await this.dataSource.query(
      `
      SELECT
        bsl.id,
        bsl.old_status AS oldStatus,
        bsl.new_status AS newStatus,
        bsl.note,
        bsl.changed_at AS changedAt,
        u.full_name AS changedByName
      FROM booking_status_logs bsl
      LEFT JOIN users u ON u.id = bsl.changed_by
      WHERE bsl.booking_id = ?
      ORDER BY bsl.changed_at DESC
      `,
      [id],
    );

    const canReassign =
      [BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.NO_SHOW, BookingStatus.CHECKED_IN].includes(bookingData.status);

    // Kiểm tra người nhận ủy quyền ACTIVE (B) nếu lễ tân gốc (A) đang vắng mặt
    const [activeGrantRow] = await this.dataSource
      .query(
        `SELECT g.delegate_staff_id AS delegateId, u_del.full_name AS delegateName
         FROM booking_coverage_grants g
         JOIN users u_del ON u_del.id = g.delegate_staff_id
         WHERE g.booking_id = ? AND g.status = 'ACTIVE' AND g.start_at <= NOW() AND g.end_at > NOW()
         ORDER BY g.id DESC LIMIT 1`,
        [id],
      )
      .catch(() => []);

    const isCoveredByDelegate = Boolean(activeGrantRow?.delegateId && activeGrantRow?.delegateName);
    const hasPrimaryOwner = Boolean(bookingData.handledBy && bookingData.handledByName);
    const responsibleContact = isCoveredByDelegate
      ? {
          publicName: activeGrantRow.delegateName,
          roleLabel: 'Lễ tân hỗ trợ trực ca',
          supportGroup: bookingData.hotelName ? `Quầy Lễ tân ${bookingData.hotelName}` : 'Bộ phận Lễ tân & CSKH',
          contactChannel: 'IN_APP_CHAT',
          status: 'AVAILABLE',
          isDelegatedCoverage: true,
        }
      : hasPrimaryOwner
        ? {
            publicName: bookingData.handledByName,
            roleLabel: 'Lễ tân phụ trách đơn',
            supportGroup: bookingData.hotelName ? `Quầy Lễ tân ${bookingData.hotelName}` : 'Bộ phận Lễ tân & CSKH',
            contactChannel: 'IN_APP_CHAT',
            status: 'AVAILABLE',
            isDelegatedCoverage: false,
          }
        : null;

    // Lấy bản chụp dịch vụ đi kèm (booking_service_snapshots) và yêu cầu dịch vụ (service_requests) bất biến theo hóa đơn
    const serviceSnapshots = await this.dataSource
      .query(
        `SELECT
           bss.id,
           bss.service_id AS serviceId,
           bss.service_name AS serviceName,
           bss.service_type AS serviceType,
           bss.category_name AS categoryName,
           bss.unit,
           bss.base_price AS basePrice,
           bss.unit_price AS unitPrice,
           bss.quantity AS quantity,
           bss.discount_amount AS discountAmount,
           bss.total_amount AS totalAmount,
           bss.is_complimentary AS isComplimentary,
           bss.offer_mode AS offerMode,
           bss.benefit_source AS benefitSource,
           bss.quota_cycle AS quotaCycle,
           bss.quota_included AS quotaIncluded,
           bss.quota_used AS quotaUsed,
           bss.quota_per_night AS quotaPerNight,
           bss.status,
           bss.note,
           bss.created_at AS createdAt
         FROM booking_service_snapshots bss
         WHERE bss.booking_id = ?
         ORDER BY bss.id ASC`,
        [id],
      )
      .catch(async () =>
        this.dataSource
          .query(
            `SELECT
               bss.id,
               bss.service_id AS serviceId,
               bss.service_name AS serviceName,
               bss.service_type AS serviceType,
               bss.category_name AS categoryName,
               bss.unit,
               bss.base_price AS basePrice,
               bss.is_complimentary AS isComplimentary,
               bss.quota_included AS quotaIncluded,
               bss.status,
               bss.note,
               bss.created_at AS createdAt
             FROM booking_service_snapshots bss
             WHERE bss.booking_id = ?
             ORDER BY bss.id ASC`,
            [id],
          )
          .catch(() => []),
      );

    const serviceRequests = await this.dataSource
      .query(
        `SELECT
           sr.id,
           sr.service_id AS serviceId,
           sr.service_name AS serviceName,
           sr.unit_price AS unitPrice,
           sr.quantity,
           sr.total_price AS totalPrice,
           sr.status,
           sr.note,
           sr.created_at AS createdAt
         FROM service_requests sr
         WHERE sr.booking_id = ?
         ORDER BY sr.id ASC`,
        [id],
      )
      .catch(() => []);

    const sanitizedData =
      user?.role === 'CUSTOMER'
        ? {
            ...bookingData,
            handledByEmail: null,
          }
        : bookingData;

    return {
      data: {
        ...sanitizedData,
        canReassign,
        responsibleContact,
        statusLogs,
        serviceSnapshots,
        serviceRequests,
      },
    };
  }

  // ============================================================
  // CẬP NHẬT TRẠNG THÁI BOOKING (Admin/Employee)
  // ============================================================

  async updateStatus(
    bookingId: string,
    dto: UpdateBookingStatusDto,
    changedByUserId: string,
    user?: User,
  ) {
    // Legacy PATCH status endpoint delegates presence transitions to BookingPresenceService.
    if (this.bookingPresenceService && ['CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CLOSED_NO_SHOW'].includes(dto.status)) {
      const role = user?.role || 'EMPLOYEE';
      if (dto.status === 'CHECKED_IN') {
        const res = await this.bookingPresenceService.confirmArrival(bookingId, changedByUserId, role, { note: dto.note });
        return { message: res.message, data: res.booking };
      }
      if (dto.status === 'COMPLETED') {
        const res = await this.bookingPresenceService.confirmDeparture(bookingId, changedByUserId, role, { note: dto.note });
        return { message: res.message, data: res.booking };
      }
      if (dto.status === 'NO_SHOW') {
        const updated = await this.bookingPresenceService.markNoShowIfEligible(
          bookingId, dto.note, { id: changedByUserId, role });
        return { message: 'Cập nhật trạng thái thành công.', data: updated };
      }
      const updated = await this.bookingPresenceService.closeExpiredNoShow(bookingId, true);
      return { message: 'Cập nhật trạng thái thành công.', data: updated };
    }

    const result = await runWithDeadlockRetry(
      this.dataSource,
      async (manager) => {
        const bookingRepo = manager.getRepository(Booking);
        const bookingRoomRepo = manager.getRepository(BookingRoom);
        const statusLogRepo = manager.getRepository(BookingStatusLog);

        const booking = await bookingRepo.findOne({
          where: { id: bookingId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!booking) {
          throw new NotFoundException('Không tìm thấy booking.');
        }

        if (user && this.bookingAccessService) {
          await this.bookingAccessService.assertCanManage(booking, user);
        }
        // P0-07: Kiểm tra quyền người phụ trách / ủy quyền B / Quản lý trong cùng transaction đã khóa booking (không chỉ dựa trên cùng khách sạn)
        if (user && user.role === 'EMPLOYEE' && typeof (manager as any).query === 'function') {
          await assertBookingOperator(
            manager,
            booking,
            { id: String(user.id || changedByUserId), role: user.role },
            'WRITE_BOOKING_STATUS',
          );
        }

        const currentStatus = booking.status;
        const newStatus = dto.status;

        // PAID booking cannot be rejected directly (Section 6)
        if (currentStatus === BookingStatus.PENDING && newStatus === 'REJECTED') {
          throw new BadRequestException(
            'Đơn hàng đã thanh toán không thể từ chối trực tiếp. Vui lòng sử dụng quy trình Yêu cầu Hủy / Hoàn tiền (Cancellation Request).',
          );
        }

        // Kiểm tra state machine
        const allowedTransitions = VALID_STATUS_TRANSITIONS[currentStatus] ?? [];
        if (!allowedTransitions.includes(newStatus)) {
          throw new BadRequestException(
            `Không thể chuyển trạng thái từ "${currentStatus}" sang "${newStatus}". ` +
              `Các trạng thái hợp lệ: [${allowedTransitions.join(', ')}].`,
          );
        }

        // ==========================================
        // HOÀN TRẢ TỒN KHO PHÒNG (COMMITTED -> RELEASED) (Section 5)
        // Không dùng rooms.available_rooms global
        // ==========================================
        if (newStatus === 'CANCELLED' || newStatus === 'REJECTED') {
          if (['PAYMENT_PENDING', 'PAYMENT_EXPIRED', 'PAYMENT_FAILED'].includes(currentStatus)) {
            if (this.inventoryService) {
              await this.inventoryService.releaseHold(
                booking.id,
                dto.note ||
                  (newStatus === 'REJECTED'
                    ? 'Từ chối đơn chưa thanh toán'
                    : 'Hủy đơn chưa thanh toán'),
                manager,
              );
            }
          } else if (newStatus === 'CANCELLED') {
            throw new BadRequestException(
              `Đơn đặt phòng ở trạng thái "${currentStatus}" không thể hủy trực tiếp qua cập nhật trạng thái. Vui lòng sử dụng quy trình yêu cầu hủy đơn (Cancellation Workflow) để xét duyệt và hoàn tiền.`,
            );
          }
        }

        // Cập nhật trạng thái và timestamps tương ứng
        booking.status = newStatus as unknown as BookingStatus;

        const now = new Date();
        const presenceRepo = manager.getRepository(BookingPresenceEvent);

        switch (newStatus) {
          case 'CONFIRMED':
            booking.confirmedAt = now;
            break;
          case 'REJECTED':
            booking.rejectedAt = now;
            break;
          case 'CANCELLED':
            booking.cancelledAt = now;
            break;
          default:
            throw new BadRequestException('Trạng thái hiện diện phải xử lý qua BookingPresenceService.');
        }

        const savedBooking = await bookingRepo.save(booking);

        // Ghi log thay đổi trạng thái trong cùng transaction
        const statusLog = statusLogRepo.create({
          bookingId: booking.id,
          changedBy: changedByUserId,
          actorType: 'USER',
          oldStatus: currentStatus,
          newStatus: newStatus,
          note: dto.note ?? null,
        });

        await statusLogRepo.save(statusLog);

        return {
          savedBooking,
          currentStatus,
          newStatus,
          now,
        };
      },
      {
        contextName: 'BookingsService.updateStatus',
        maxRetries: 3,
        baseDelayMs: 50,
      },
    );

    // Phát realtime notification cập nhật trạng thái tới Khách hàng và Lễ tân (NGOÀI TRANSACTION)
    try {
      this.realtimeGateway?.emitBookingStatusChanged({
        id: result.savedBooking.id,
        bookingCode: result.savedBooking.bookingCode,
        hotelId: result.savedBooking.hotelId,
        userId: result.savedBooking.userId,
        oldStatus: result.currentStatus,
        newStatus: result.newStatus,
        changedAt: result.now.toISOString(),
        note: dto.note ?? undefined,
      });
    } catch {
      // Fail-safe: Realtime error does not break status update
    }

    return {
      message: `Đã chuyển trạng thái booking ${result.savedBooking.bookingCode} từ "${result.currentStatus}" sang "${result.newStatus}".`,
      data: result.savedBooking,
    };
  }

  // ============================================================
  // PHÂN CÔNG LẠI NHÂN VIÊN PHỤ TRÁCH (Admin/Quản Lý Lễ Tân)
  // ============================================================

  async reassignStaff(
    bookingId: string, targetStaffUserId: string, changedByUserId: string, note?: string, actor?: User,
  ) {
    if (!this.bookingCoverageService) {
      throw new BadRequestException('Dịch vụ bàn giao phụ trách chưa sẵn sàng.');
    }
    const [staffRow] = await this.dataSource.query(
      `SELECT u.id, u.full_name AS name, u.email FROM users u WHERE u.id = ? LIMIT 1`, [targetStaffUserId]);
    const effectiveRole = actor?.role || 'EMPLOYEE';
    // P1-07: Phân biệt Admin Override và chuyển giao vĩnh viễn theo đúng mã lý do; tránh lỗi 400/409 mơ hồ từ MANUAL_REASSIGN
    const reasonCode = effectiveRole === 'ADMIN' ? 'ADMIN_OVERRIDE' : 'EMPLOYMENT_ENDED';
    const transferred = await this.bookingCoverageService.transferPermanent(
      bookingId,
      { id: String(actor?.id || changedByUserId), role: effectiveRole },
      {
        toStaffUserId: targetStaffUserId,
        reasonCode,
        reason: note || `Quản lý/Admin điều chỉnh người phụ trách sang ${staffRow?.name || targetStaffUserId}`,
      },
    );
    return {
      message: `Đã phân công lại người phụ trách cho đơn đặt phòng #${transferred.booking.bookingCode} thành công.`,
      booking: transferred.booking,
      staff: { id: targetStaffUserId, name: staffRow?.name || '', email: staffRow?.email || '' },
    };
  }

  // ============================================================
  // DANH SÁCH NHÂN VIÊN KHẢ DỤNG CHO ĐƠN ĐẶT PHÒNG
  // ============================================================

  async getAvailableStaffForBooking(bookingId: string, actor?: User) {
    const booking = await this.bookingRepository.findOne({
      where: { id: bookingId },
    });
    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    }

    if (actor && this.bookingAccessService) {
      await this.bookingAccessService.assertCanView(booking, actor);
    }

    // P1-08: Tổng hợp phân hạng phòng (VIP/STANDARD) trên toàn bộ booking_rooms, không chỉ lấy phòng đầu tiên
    const bookedRooms = await this.dataSource.query(
      `SELECT r.id, r.name, r.price_per_night AS pricePerNight, r.service_tier AS serviceTier
       FROM booking_rooms br
       INNER JOIN rooms r ON r.id = br.room_id
       WHERE br.booking_id = ?`,
      [bookingId],
    );
    const room = Array.isArray(bookedRooms) && bookedRooms.length > 0 ? bookedRooms[0] : null;
    const isVip =
      Array.isArray(bookedRooms) &&
      bookedRooms.some(
        (r: any) =>
          String(r.serviceTier || '').toUpperCase() === 'VIP' ||
          Number(r.pricePerNight) >= 1500000 ||
          /vip|suite|presidential|deluxe|luxury/i.test(String(r.name || '')),
      );

    // P1-08: Lấy danh sách nhân sự thuộc khách sạn kèm trạng thái ca trực ACTIVE, vắng mặt, kỹ năng xác minh và bận xử lý
    const staffList = await this.dataSource.query(
      `
      SELECT
        hs.staff_user_id AS staffUserId,
        u.full_name AS staffName,
        u.email AS staffEmail,
        hs.staff_role AS staffRole,
        COALESCE(MAX(ss.level), 1) AS maxSkillLevel,
        COALESCE(MAX(ss.years_exp), 0) AS maxYearsExp,
        COALESCE(MAX(ss.eligibility_level), 'STANDARD') AS eligibilityLevel,
        MAX(CASE WHEN ss.verified_by IS NOT NULL AND ss.verified_at IS NOT NULL AND COALESCE(ss.is_shadow, 0) = 0 THEN 1 ELSE 0 END) AS hasVerifiedSkill,
        EXISTS(
          SELECT 1 FROM staff_availability_blocks ab
          WHERE ab.hotel_id = hs.hotel_id AND ab.staff_user_id = hs.staff_user_id
            AND ab.active = 1 AND ab.start_at <= NOW() AND ab.end_at > NOW()
        ) AS isAbsent,
        EXISTS(
          SELECT 1 FROM staff_shifts sh
          WHERE sh.hotel_id = hs.hotel_id AND sh.staff_user_id = hs.staff_user_id
            AND sh.status = 'ACTIVE'
            AND (sh.planned_start_at IS NULL OR sh.planned_start_at <= NOW())
            AND (sh.planned_end_at IS NULL OR sh.planned_end_at > NOW())
        ) AS onDutyShift,
        EXISTS(
          SELECT 1 FROM staff_shifts sh2
          WHERE sh2.hotel_id = hs.hotel_id AND sh2.status IN ('SCHEDULED', 'ACTIVE')
        ) AS hotelHasShiftSchedule,
        EXISTS(
          SELECT 1 FROM guest_work_tasks t
          WHERE t.hotel_id = hs.hotel_id
            AND (t.assigned_staff_id = hs.staff_user_id OR t.active_executor_id = hs.staff_user_id)
            AND t.status = 'IN_PROGRESS'
            AND (t.type IN ('CHECK_IN', 'CHECK_OUT', 'COMPLAINT_HANDLE') OR t.priority = 'URGENT')
        ) AS isBusyNow,
        (SELECT COUNT(*) FROM bookings b WHERE b.handled_by = hs.staff_user_id AND b.status = 'COMPLETED') AS completedCount,
        (SELECT COUNT(*) FROM bookings b WHERE b.handled_by = hs.staff_user_id AND b.status IN ('PENDING', 'CONFIRMED')) AS activeLoad
      FROM hotel_staff hs
      INNER JOIN users u ON u.id = hs.staff_user_id AND u.status = 'ACTIVE' AND u.deleted_at IS NULL
      LEFT JOIN staff_skills ss ON ss.user_id = hs.staff_user_id
      WHERE hs.hotel_id = ? AND hs.status = 'ACTIVE'
      GROUP BY hs.staff_user_id, u.full_name, u.email, hs.staff_role, hs.hotel_id
      ORDER BY maxSkillLevel DESC, completedCount DESC
      `,
      [booking.hotelId],
    );

    const candidates = staffList || [];

    return {
      bookingId,
      bookingCode: booking.bookingCode,
      currentHandledBy: booking.handledBy,
      assignmentType: booking.assignmentType,
      assignmentNote: booking.assignmentNote,
      roomInfo: room
        ? {
            name: room.name,
            pricePerNight: room.pricePerNight,
            isVip,
          }
        : null,
      canReassign:
        [BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.NO_SHOW, BookingStatus.CHECKED_IN].includes(booking.status),
      staff: candidates.map((s: any) => {
        const isAbsent = Boolean(Number(s.isAbsent || 0));
        const hasSchedule = Boolean(Number(s.hotelHasShiftSchedule || 0));
        const onDutyShift = hasSchedule ? Boolean(Number(s.onDutyShift || 0)) : true;
        const isBusyNow = Boolean(Number(s.isBusyNow || 0));
        const hasVerifiedSkill = Boolean(Number(s.hasVerifiedSkill ?? 1)) || s.staffRole === 'MANAGER';
        const reasons: string[] = [];
        if (isAbsent) reasons.push('ABSENT');
        if (!onDutyShift) reasons.push('OFF_DUTY');
        if (isBusyNow) reasons.push('BUSY');
        if (isVip && !hasVerifiedSkill) reasons.push('NO_VERIFIED_SKILL');
        const eligible = !isAbsent && onDutyShift && !isBusyNow && (!isVip || hasVerifiedSkill);
        return {
          ...s,
          maxSkillLevel: Number(s.maxSkillLevel),
          maxYearsExp: Number(s.maxYearsExp),
          completedCount: Number(s.completedCount),
          activeLoad: Number(s.activeLoad),
          isAbsent,
          onDutyShift,
          isBusyNow,
          hasVerifiedSkill,
          eligible,
          reasons,
          recommended:
            eligible &&
            (isVip
              ? Number(s.maxSkillLevel) >= 4 ||
                Number(s.maxYearsExp) >= 2 ||
                s.staffRole === 'MANAGER'
              : Number(s.maxSkillLevel) <= 3 && Number(s.activeLoad) <= 2),
        };
      }),
    };
  }

  async getAllowedActions(bookingId: string, actor?: User) {
    const booking = await this.bookingRepository.findOne({ where: { id: bookingId } });
    if (!booking) throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    const now = new Date();
    const blockedReasons: string[] = [];
    const allowedActions: string[] = [];

    let effectiveExecutorId: string | null = booking.handledBy ? String(booking.handledBy) : null;
    let coverageGrantId: string | null = null;
    let coverageRequestStatus = 'NONE';
    let dutyStatus = 'ON_DUTY';

    if (typeof this.dataSource?.query === 'function') {
      const grants = await this.dataSource.query(
        `SELECT id, delegate_staff_id AS delegateStaffId, status, scope_mode AS scopeMode
         FROM booking_coverage_grants
         WHERE booking_id = ? AND status IN ('ACTIVE', 'SCHEDULED', 'APPROVED_PENDING_ACCEPTANCE', 'REQUESTED')
           AND end_at > ?
         ORDER BY id DESC LIMIT 1`,
        [booking.id, now],
      );
      if (Array.isArray(grants) && grants.length > 0) {
        coverageRequestStatus = String(grants[0].status);
        if (grants[0].status === 'ACTIVE') {
          effectiveExecutorId = String(grants[0].delegateStaffId);
          coverageGrantId = String(grants[0].id);
        }
      }

      if (actor && actor.role === 'EMPLOYEE') {
        const [absent] = await this.dataSource.query(
          `SELECT id FROM staff_availability_blocks WHERE hotel_id = ? AND staff_user_id = ? AND active = 1 AND start_at <= ? AND end_at > ? LIMIT 1`,
          [booking.hotelId, actor.id, now, now],
        );
        if (absent) {
          dutyStatus = 'ABSENT';
          blockedReasons.push('STAFF_ABSENT');
        }
      }
    }

    if (actor?.role === 'CUSTOMER') {
      if (String(booking.userId) === String(actor.id)) {
        allowedActions.push('CUSTOMER_SEND_MESSAGE');
        if ([BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.NO_SHOW].includes(booking.status)) {
          allowedActions.push('CUSTOMER_LATE_ARRIVAL_NOTICE');
        }
        if ([BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.CHECKED_IN].includes(booking.status)) {
          allowedActions.push('CUSTOMER_REQUEST_SERVICE');
        }
      } else {
        blockedReasons.push('NOT_BOOKING_OWNER');
      }
    } else if (actor) {
      let canOperate = actor.role === 'ADMIN';
      if (!canOperate && actor.role === 'EMPLOYEE') {
        try {
          await assertBookingOperator(
            this.dataSource.manager,
            booking,
            { id: String(actor.id), role: actor.role },
            undefined,
            now,
          );
          canOperate = true;
        } catch (err: any) {
          blockedReasons.push(err?.message || 'NOT_EFFECTIVE_HANDLER');
        }
      }
      if (canOperate && blockedReasons.length === 0) {
        allowedActions.push('SEND_GUEST_MESSAGE', 'EXECUTE_TASK', 'CREATE_SERVICE_REQUEST');
        if (booking.status === BookingStatus.PENDING) {
          allowedActions.push('WRITE_BOOKING_STATUS', 'CHECK_IN');
        } else if (booking.status === BookingStatus.CONFIRMED || booking.status === BookingStatus.NO_SHOW) {
          allowedActions.push('CHECK_IN');
        } else if (booking.status === BookingStatus.CHECKED_IN) {
          allowedActions.push('CHECK_OUT');
        }
      }
    }

    return {
      bookingId: String(booking.id),
      now: now.toISOString(),
      dutyStatus,
      coverageRequestStatus,
      effectiveExecutorId,
      coverageGrantId,
      allowedActions,
      blockedReasons,
    };
  }

  // ============================================================
  // LỊCH SỬ BOOKING CỦA USER (Customer)
  // ============================================================

  async findByUser(userId: string, actor?: User) {
    let sqlCondition = 'WHERE b.user_id = ?';
    const params: any[] = [userId];

    if (actor && actor.role === 'EMPLOYEE') {
      sqlCondition +=
        ' AND b.hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = "ACTIVE")';
      params.push(actor.id);
    }

    const bookings = await this.dataSource.query(
      `
      SELECT
        b.id,
        b.booking_code AS bookingCode,
        b.user_id AS userId,
        b.hotel_id AS hotelId,

        b.contact_name AS contactName,
        b.contact_email AS contactEmail,
        b.contact_phone AS contactPhone,

        b.check_in_at AS checkInAt,
        b.check_out_at AS checkOutAt,

        b.total_guests AS totalGuests,
        b.requested_room_count AS requestedRoomCount,
        b.estimated_total AS estimatedTotal,

        b.status,
        b.special_request AS specialRequest,
        b.created_at AS createdAt,
        b.cancelled_at AS cancelledAt,
        b.actual_check_in_at AS actualCheckInAt,
        b.actual_check_out_at AS actualCheckOutAt,
        b.late_check_in_recovered_at AS lateCheckInRecoveredAt,
        b.no_show_at AS noShowAt,
        b.no_show_closed_at AS noShowClosedAt,
        b.late_arrival_expected_at AS lateArrivalExpectedAt,
        b.late_arrival_note AS lateArrivalNote,
        b.presence_version AS presenceVersion,

        br.room_id AS roomId,
        br.quantity,
        br.price_per_night AS pricePerNight,
        br.nights,
        br.subtotal,

        r.name AS roomName,
        r.cover_image_url AS roomImage,

        h.name AS hotelName,
        h.address AS hotelAddress,

        (SELECT pt.status FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS paymentStatus,
        (SELECT pt.vnp_transaction_no FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS vnpTransactionNo,
        (SELECT pt.gateway_expire_at FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS gatewayExpireAt,
        (SELECT bh.hold_expires_at FROM booking_holds bh WHERE bh.booking_id = b.id LIMIT 1) AS holdExpiresAt,
        (SELECT bh.status FROM booking_holds bh WHERE bh.booking_id = b.id LIMIT 1) AS holdStatus,
        b.handled_by AS handledBy,
        (SELECT u_owner.full_name FROM users u_owner WHERE u_owner.id = b.handled_by LIMIT 1) AS handledByName,
        (SELECT g.delegate_staff_id FROM booking_coverage_grants g WHERE g.booking_id = b.id AND g.status = 'ACTIVE' AND g.start_at <= NOW() AND g.end_at > NOW() ORDER BY g.id DESC LIMIT 1) AS activeDelegateId,
        (SELECT u_del.full_name FROM booking_coverage_grants g JOIN users u_del ON u_del.id = g.delegate_staff_id WHERE g.booking_id = b.id AND g.status = 'ACTIVE' AND g.start_at <= NOW() AND g.end_at > NOW() ORDER BY g.id DESC LIMIT 1) AS activeDelegateName

      FROM bookings b

      LEFT JOIN booking_rooms br
        ON br.booking_id = b.id

      LEFT JOIN rooms r
        ON r.id = br.room_id

      LEFT JOIN hotels h
        ON h.id = b.hotel_id

      ${sqlCondition}

      ORDER BY b.created_at DESC
      `,
      params,
    );

    // Gom các dòng JOIN từ booking_rooms theo đúng 1 Hóa đơn (b.id) để hóa đơn nhiều loại phòng không bị tách làm 2 thẻ trùng nhau
    const uniqueInvoiceRows: any[] = [];
    const seenBookingMap = new Map<string, any>();
    for (const r of bookings || []) {
      const bKey = String(r.id);
      const existing = seenBookingMap.get(bKey);
      if (!existing) {
        const clone = { ...r, _joinedRoomParts: r.roomName ? [`${r.roomName} (x${r.quantity || 1})`] : [] };
        seenBookingMap.set(bKey, clone);
        uniqueInvoiceRows.push(clone);
      } else {
        existing.quantity = Number(existing.quantity || 0) + Number(r.quantity || 0);
        existing.subtotal = (Number(existing.subtotal || 0) + Number(r.subtotal || 0)).toFixed(2);
        if (r.roomName) {
          existing._joinedRoomParts.push(`${r.roomName} (x${r.quantity || 1})`);
          existing.roomName = existing._joinedRoomParts.join(', ');
        }
      }
    }

    // Chuẩn hóa các đơn PAYMENT_PENDING đã thất bại hoặc quá thời hạn 20 phút ngay khi khách mở Lịch sử đơn hàng
    const nowTs = Date.now();
    for (const row of uniqueInvoiceRows) {
      if (row.status === BookingStatus.PAYMENT_PENDING && row.paymentStatus === 'FAILED') {
        row.status = BookingStatus.PAYMENT_FAILED;
        continue;
      }
      const isPendingUnpaid =
        row.status === BookingStatus.PAYMENT_PENDING &&
        row.paymentStatus !== 'PAID' &&
        row.paymentStatus !== 'PAID_REQUIRES_REVIEW';
      const cutoffStr = row.gatewayExpireAt || row.holdExpiresAt;
      if (isPendingUnpaid && cutoffStr && new Date(cutoffStr).getTime() <= nowTs) {
        if (this.paymentsService && typeof this.paymentsService.getPaymentStatus === 'function') {
          try {
            const synced = await this.paymentsService.getPaymentStatus(String(row.id), String(userId));
            row.status = synced.bookingStatus;
            row.paymentStatus = synced.paymentStatus;
            row.holdStatus = synced.holdStatus;
          } catch {
            row.status = BookingStatus.PAYMENT_EXPIRED;
            row.paymentStatus = 'EXPIRED';
          }
        } else {
          row.status = BookingStatus.PAYMENT_EXPIRED;
          row.paymentStatus = 'EXPIRED';
        }
      }
    }

    // P2-02: Bổ sung responsibleContact hiển thị lễ tân hiện hành đang phụ trách (ưu tiên B nếu có grant ACTIVE), không lộ email/lý do nghỉ nội bộ
    const withTickets = await this.enrichBookingsWithInvoiceLinesAndTickets(uniqueInvoiceRows, true);
    const enrichedBookings = (withTickets || []).map((row: any) => {
      delete row._joinedRoomParts;
      const isCoveredByDelegate = Boolean(row.activeDelegateId && row.activeDelegateName);
      const hasPrimaryOwner = Boolean(row.handledBy && row.handledByName);
      const responsibleContact = isCoveredByDelegate
        ? {
            publicName: row.activeDelegateName,
            roleLabel: 'Lễ tân hỗ trợ trực ca',
            supportGroup: row.hotelName ? `Quầy Lễ tân ${row.hotelName}` : 'Bộ phận Lễ tân & CSKH',
            contactChannel: 'IN_APP_CHAT',
            status: 'AVAILABLE',
            isDelegatedCoverage: true,
          }
        : hasPrimaryOwner
          ? {
              publicName: row.handledByName,
              roleLabel: 'Lễ tân phụ trách đơn',
              supportGroup: row.hotelName ? `Quầy Lễ tân ${row.hotelName}` : 'Bộ phận Lễ tân & CSKH',
              contactChannel: 'IN_APP_CHAT',
              status: 'AVAILABLE',
              isDelegatedCoverage: false,
            }
          : {
              publicName: row.hotelName ? `Ban Lễ tân ${row.hotelName}` : 'Bộ phận Lễ tân & Hỗ trợ 24/7',
              roleLabel: 'Điều phối viên trực ca',
              supportGroup: 'Trung tâm Chăm sóc Khách hàng',
              contactChannel: 'IN_APP_CHAT',
              status: 'CONTACT_PENDING',
              isDelegatedCoverage: false,
            };
      return {
        ...row,
        responsibleContact,
      };
    });

    return {
      message: 'Lấy lịch sử đặt phòng thành công.',
      data: enrichedBookings,
    };
  }

  // ============================================================
  // THỐNG KÊ DASHBOARD (Admin/Employee)
  // ============================================================

  async getStatistics(actor?: User) {
    const isEmployee = Boolean(actor && actor.role === 'EMPLOYEE');
    const hotelWhere = isEmployee
      ? `WHERE hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = 'ACTIVE')`
      : '';
    const hotelAnd = isEmployee
      ? `AND hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = 'ACTIVE')`
      : '';
    const params = isEmployee ? [actor!.id] : [];

    const [bookingStats] = await this.dataSource.query(`
      SELECT
        COUNT(*) AS totalBookings,
        SUM(CASE WHEN status = 'PAYMENT_PENDING' THEN 1 ELSE 0 END) AS paymentPendingBookings,
        SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pendingBookings,
        SUM(CASE WHEN status = 'CONFIRMED' THEN 1 ELSE 0 END) AS confirmedBookings,
        SUM(CASE WHEN status = 'CHECKED_IN' THEN 1 ELSE 0 END) AS checkedInBookings,
        SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completedBookings,
        SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END) AS rejectedBookings,
        SUM(CASE WHEN status = 'CANCELLED' THEN 1 ELSE 0 END) AS cancelledBookings,
        SUM(CASE WHEN status = 'PAYMENT_EXPIRED' THEN 1 ELSE 0 END) AS paymentExpiredBookings,
        SUM(CASE WHEN status = 'NO_SHOW' THEN 1 ELSE 0 END) AS noShowBookings,
        SUM(CASE WHEN status = 'CLOSED_NO_SHOW' THEN 1 ELSE 0 END) AS closedNoShowBookings
      FROM bookings ${hotelWhere}
    `, params);

    const [salesAttribution] = await this.dataSource.query(`
      SELECT
        COALESCE(SUM(estimated_total), 0) AS estimatedGrossBookingValue,
        COALESCE(SUM(CASE WHEN status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CLOSED_NO_SHOW') THEN estimated_total ELSE 0 END), 0) AS bookedSales,
        COALESCE(SUM(CASE WHEN status IN ('CHECKED_IN', 'COMPLETED') THEN estimated_total ELSE 0 END), 0) AS realizedRevenue,
        COALESCE(SUM(CASE WHEN (booking_source IS NULL OR booking_source = 'WEBSITE') AND status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CLOSED_NO_SHOW') THEN estimated_total ELSE 0 END), 0) AS websiteSales
      FROM bookings ${hotelWhere}
    `, params);

    const [revenueStats] = await this.dataSource.query(`
      SELECT
        COALESCE(SUM(CASE WHEN pt.status = 'PAID' THEN pt.amount ELSE 0 END) - SUM(pt.refund_amount), 0) AS totalRevenue
      FROM payment_transactions pt
      INNER JOIN bookings b ON b.id = pt.booking_id
      ${isEmployee ? `WHERE b.hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = 'ACTIVE')` : ''}
    `, params);

    const [monthlyStats] = await this.dataSource.query(`
      SELECT
        COUNT(*) AS monthlyBookings
      FROM bookings
      WHERE MONTH(created_at) = MONTH(CURRENT_DATE())
        AND YEAR(created_at) = YEAR(CURRENT_DATE())
        ${hotelAnd}
    `, params);

    const [monthlyRevenueStats] = await this.dataSource.query(`
      SELECT
        COALESCE(SUM(CASE WHEN pt.status = 'PAID' THEN pt.amount ELSE 0 END) - SUM(pt.refund_amount), 0) AS monthlyRevenue
      FROM payment_transactions pt
      INNER JOIN bookings b ON b.id = pt.booking_id
      WHERE MONTH(pt.created_at) = MONTH(CURRENT_DATE())
        AND YEAR(pt.created_at) = YEAR(CURRENT_DATE())
        ${isEmployee ? `AND b.hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = 'ACTIVE')` : ''}
    `, params);

    const [hotelCount] = await this.dataSource.query(`
      SELECT COUNT(*) AS total FROM hotels WHERE deleted_at IS NULL
      ${isEmployee ? `AND id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = 'ACTIVE')` : ''}
    `, params);

    const [roomCount] = await this.dataSource.query(`
      SELECT COUNT(*) AS total FROM rooms WHERE deleted_at IS NULL
      ${hotelAnd}
    `, params);

    const [customerCount] = await this.dataSource.query(`
      SELECT COUNT(*) AS total FROM users WHERE role = 'CUSTOMER' AND deleted_at IS NULL
    `);

    return {
      data: {
        totalHotels: Number(hotelCount?.total || 0),
        totalRooms: Number(roomCount?.total || 0),
        totalCustomers: Number(customerCount?.total || 0),
        totalBookings: Number(bookingStats?.totalBookings || 0),
        paymentPendingBookings: Number(bookingStats?.paymentPendingBookings || 0),
        pendingBookings: Number(bookingStats?.pendingBookings || 0),
        confirmedBookings: Number(bookingStats?.confirmedBookings || 0),
        checkedInBookings: Number(bookingStats?.checkedInBookings || 0),
        completedBookings: Number(bookingStats?.completedBookings || 0),
        rejectedBookings: Number(bookingStats?.rejectedBookings || 0),
        cancelledBookings: Number(bookingStats?.cancelledBookings || 0),
        paymentExpiredBookings: Number(bookingStats?.paymentExpiredBookings || 0),
        noShowBookings: Number(bookingStats?.noShowBookings || 0),
        closedNoShowBookings: Number(bookingStats?.closedNoShowBookings || 0),
        totalRevenue: Number(revenueStats?.totalRevenue || 0),
        cashCollected: Number(revenueStats?.totalRevenue || 0),
        estimatedGrossBookingValue: Number(salesAttribution?.estimatedGrossBookingValue || 0),
        bookedSales: Number(salesAttribution?.bookedSales || 0),
        realizedRevenue: Number(salesAttribution?.realizedRevenue || 0),
        websiteSales: Number(salesAttribution?.websiteSales || 0),
        monthlyBookings: Number(monthlyStats?.monthlyBookings || 0),
        monthlyRevenue: Number(monthlyRevenueStats?.monthlyRevenue || 0),
      },
    };
  }

  /**
   * Kiểm tra quan hệ quản lý trực tiếp giữa Manager và Staff trong cùng khách sạn
   */
  async isManagerOfUser(managerUserId: string | number, targetUserId: string | number): Promise<boolean> {
    const rows = await this.dataSource.query(
      `SELECT m.id 
       FROM hotel_staff m
       INNER JOIN hotel_staff s ON s.hotel_id = m.hotel_id
       WHERE m.staff_user_id = ? AND m.staff_role = 'MANAGER' AND m.status = 'ACTIVE'
         AND s.staff_user_id = ? AND s.status = 'ACTIVE'
       LIMIT 1`,
      [managerUserId, targetUserId],
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  /**
   * Section 18 & 21: Báo cáo hiệu suất & KPI Lễ tân
   * Tách rõ: Doanh số trực tiếp (Walk-in/Phone) vs Booking phục vụ (Web/OTA) vs Dịch vụ bán thêm (Upsell)
   */
  async getStaffPerformance(staffUserId: string, actorUser?: User, hotelId?: string) {
    if (actorUser && actorUser.role !== 'ADMIN') {
      if (hotelId) {
        const [targetInHotel] = await this.dataSource.query(
          `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
          [hotelId, staffUserId],
        );
        if (!targetInHotel) {
          throw new ForbiddenException('Nhân sự được tra cứu không thuộc biên chế đang hoạt động tại khách sạn này.');
        }
      }
      if (String(actorUser.id) !== String(staffUserId)) {
        if (hotelId) {
          const [mgrInHotel] = await this.dataSource.query(
            `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND staff_role = 'MANAGER' AND status = 'ACTIVE' LIMIT 1`,
            [hotelId, actorUser.id],
          );
          if (!mgrInHotel) {
            throw new ForbiddenException('Chỉ Quản lý của khách sạn này mới có quyền xem báo cáo hiệu suất nhân viên.');
          }
        } else {
          const isMgr = await this.isManagerOfUser(actorUser.id, staffUserId);
          if (!isMgr) {
            throw new ForbiddenException(
              'Bạn chỉ có thể xem báo cáo hiệu suất của chính mình hoặc của nhân viên dưới quyền.',
            );
          }
        }
      } else if (hotelId) {
        const [selfInHotel] = await this.dataSource.query(
          `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
          [hotelId, actorUser.id],
        );
        if (!selfInHotel) {
          throw new ForbiddenException('Bạn không thuộc nhân sự đang hoạt động tại khách sạn này.');
        }
      }
    }

    const isScopedEmployee = Boolean(actorUser && actorUser.role === 'EMPLOYEE');
    const bookingHotelScopeSql = hotelId
      ? ' AND hotel_id = ?'
      : isScopedEmployee
      ? ` AND hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = 'ACTIVE')`
      : '';
    const bookingHotelScopeParams = hotelId ? [hotelId] : isScopedEmployee ? [actorUser!.id] : [];

    // 1. Operational Volume (P1-16: Tính lịch sử phục vụ theo assignment history + sự kiện check-in/out thực tế, tránh mất công A khi chuyển sang B)
    const [operationalVolume] = await this.dataSource.query(
      `
      SELECT
        COUNT(DISTINCT b.id) AS totalHandledBookings,
        COALESCE(SUM(CASE WHEN b.status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED') THEN b.estimated_total ELSE 0 END), 0) AS handledVolumeAmount,
        SUM(CASE WHEN b.status IN ('CHECKED_IN', 'COMPLETED') AND COALESCE(b.check_in_confirmed_by, b.handled_by) = ? THEN 1 ELSE 0 END) AS checkedInCount,
        SUM(CASE WHEN b.status = 'COMPLETED' AND COALESCE(b.check_out_confirmed_by, b.handled_by) = ? THEN 1 ELSE 0 END) AS completedCount
      FROM bookings b
      WHERE (
        b.handled_by = ?
        OR b.check_in_confirmed_by = ?
        OR b.check_out_confirmed_by = ?
        OR EXISTS (SELECT 1 FROM booking_assignments ba WHERE ba.booking_id = b.id AND ba.staff_user_id = ?)
        OR EXISTS (SELECT 1 FROM booking_presence_events bpe WHERE bpe.booking_id = b.id AND bpe.actor_id = ?)
      )${bookingHotelScopeSql.replace(/hotel_id/g, 'b.hotel_id')}
      `,
      [
        staffUserId,
        staffUserId,
        staffUserId,
        staffUserId,
        staffUserId,
        staffUserId,
        staffUserId,
        ...bookingHotelScopeParams,
      ],
    );

    // 3. Service Upsells (Yêu cầu dịch vụ giao cho lễ tân xử lý / bán thêm trong phạm vi khách sạn)
    const [serviceUpsell] = await this.dataSource.query(
      `
      SELECT
        COUNT(*) AS totalServiceRequests,
        SUM(CASE WHEN sr.status IN ('COMPLETED', 'CONFIRMED') THEN 1 ELSE 0 END) AS completedServicesCount,
        COALESCE(SUM(CASE WHEN sr.status IN ('COMPLETED', 'CONFIRMED') THEN sr.total_price ELSE 0 END), 0) AS completedServiceAmount,
        SUM(CASE WHEN sr.is_sla_breached = 1 THEN 1 ELSE 0 END) AS slaBreachedCount
      FROM service_requests sr
      INNER JOIN bookings b ON b.id = sr.booking_id
      WHERE sr.assigned_to = ?${
        hotelId
          ? ' AND b.hotel_id = ?'
          : isScopedEmployee
          ? ` AND b.hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = 'ACTIVE')`
          : ''
      }
      `,
      [staffUserId, ...bookingHotelScopeParams],
    );

    // 4. Shift & Attendance (P1-15: Dùng đúng enum ACTIVE/COMPLETED/SCHEDULED của staff_shifts, tương thích ngược OPEN/CLOSED)
    const [shiftStats] = await this.dataSource.query(
      `
      SELECT
        COUNT(*) AS totalShifts,
        SUM(CASE WHEN status IN ('COMPLETED', 'CLOSED') THEN 1 ELSE 0 END) AS closedShifts,
        SUM(CASE WHEN status IN ('ACTIVE', 'OPEN') THEN 1 ELSE 0 END) AS openShifts,
        SUM(CASE WHEN status = 'SCHEDULED' THEN 1 ELSE 0 END) AS scheduledShifts,
        COALESCE(SUM(cash_variance), 0) AS totalCashVariance
      FROM staff_shifts
      WHERE staff_user_id = ?${bookingHotelScopeSql}
      `,
      [staffUserId, ...bookingHotelScopeParams],
    );

    // 5. Thông tin nhân viên
    const [staffInfo] = await this.dataSource.query(
      `SELECT id, full_name AS fullName, email, role, phone FROM users WHERE id = ? LIMIT 1`,
      [staffUserId],
    );

    const totalRequests = Number(serviceUpsell?.totalServiceRequests || 0);
    const completedServices = Number(serviceUpsell?.completedServicesCount || 0);
    const slaBreached = Number(serviceUpsell?.slaBreachedCount || 0);

    return {
      staff: staffInfo ?? { id: staffUserId },
      operations: {
        totalHandledBookings: Number(operationalVolume?.totalHandledBookings || 0),
        handledVolumeAmount: Number(operationalVolume?.handledVolumeAmount || 0),
        checkedInCount: Number(operationalVolume?.checkedInCount || 0),
        completedCount: Number(operationalVolume?.completedCount || 0),
      },
      services: {
        totalRequests,
        completedCount: completedServices,
        totalUpsellAmount: Number(serviceUpsell?.completedServiceAmount || 0),
        slaBreachedCount: slaBreached,
        onTimeRate:
          totalRequests > 0
            ? Math.max(0, Math.round(((completedServices - slaBreached) / totalRequests) * 100))
            : 100,
      },
      shifts: {
        totalShifts: Number(shiftStats?.totalShifts || 0),
        closedShifts: Number(shiftStats?.closedShifts || 0),
        openShifts: Number(shiftStats?.openShifts || 0),
        totalCashVariance: Number(shiftStats?.totalCashVariance || 0),
      },
    };
  }

  // ============================================================
  // NHẬT KÝ VẬN HÀNH / ACTIVITY LOGS (Admin/Employee)
  // ============================================================
  async getActivityLogs(limit = 50, actor?: User) {
    const safeLimit = Math.min(
      100,
      Math.max(1, Math.floor(Number(limit) || 50)),
    );
    const isEmployee = Boolean(actor && actor.role === 'EMPLOYEE');

    const logs = await this.dataSource.query(
      `
      SELECT
        bsl.id,
        bsl.booking_id AS bookingId,
        b.booking_code AS bookingCode,
        b.contact_name AS customerName,
        h.name AS hotelName,
        bsl.old_status AS oldStatus,
        bsl.new_status AS newStatus,
        bsl.note,
        bsl.changed_at AS changedAt,
        u.full_name AS operatorName,
        u.email AS operatorEmail,
        u.role AS operatorRole
      FROM booking_status_logs bsl
      LEFT JOIN bookings b ON b.id = bsl.booking_id
      LEFT JOIN hotels h ON h.id = b.hotel_id
      LEFT JOIN users u ON u.id = bsl.changed_by
      ${isEmployee ? `WHERE b.hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = 'ACTIVE')` : ''}
      ORDER BY bsl.changed_at DESC
      LIMIT ?
      `,
      isEmployee ? [actor!.id, safeLimit] : [safeLimit],
    );

    return {
      message: 'Lấy nhật ký vận hành thành công.',
      data: logs,
    };
  }
}
