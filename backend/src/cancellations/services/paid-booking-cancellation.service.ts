import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import {
  BookingCancellationRequest,
  CancellationRequestStatus,
  CancellationRequesterType,
  CancellationScope,
} from '../entities/booking-cancellation-request.entity';
import {
  BookingCancellationRequestTicket,
  CancellationTicketStatus,
} from '../entities/booking-cancellation-request-ticket.entity';
import { Booking, BookingStatus } from '../../bookings/entities/booking.entity';
import {
  BookingOrderTicket,
  OrderTicketStatus,
} from '../../bookings/entities/booking-order-ticket.entity';
import { BookingStatusLog } from '../../bookings/entities/booking-status-log.entity';
import { OrderBatchCheckInService } from '../../bookings/services/order-batch-checkin.service';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../../payments/entities/payment-transaction.entity';
import { BookingRefundOrder } from '../../payments/entities/booking-refund-order.entity';
import { createRefundOrderOnce, loadReservedRefundByPayment } from '../../payments/refund-ledger';
import { User } from '../../users/entities/user.entity';
import { InventoryService } from '../../inventory/inventory.service';
import { OutboxService } from '../../outbox/outbox.service';
import { BookingAccessService } from '../../bookings/services/booking-access.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { CreateCancellationRequestDto } from '../dto/create-cancellation-request.dto';
import { ReviewCancellationRequestDto } from '../dto/review-cancellation-request.dto';
import { runWithDeadlockRetry } from '../../common/database/transaction-retry.helper';
import {
  evaluatePaidBookingCancellationEligibility,
  evaluatePaidCancellationApprovalEligibility,
} from '../paid-cancellation-eligibility';
import { planTicketRefund, TicketRefundPlan } from '../ticket-refund-allocation';
import {
  assertNoActiveBookingAmendment,
  cancelAllBookingOrderTicketsSafe,
  releaseBookingHoldAndPhysicalUnitsSafe,
  restoreInvoiceServicesAndQuotesSafe,
  revokeBookingBenefitAccounts,
} from './cancellation-resource-release.helper';
import { releaseSelectedTickets } from './partial-ticket-release.helper';
import { UNPAID_ORDER_CANCELLABLE_STATUSES } from './unpaid-order-cancellation.service';
import { FolioAutoPostingService } from '../../folio/folio-auto-posting.service';
import { CustomerWalletService } from '../../customer-wallet/customer-wallet.service';
import {
  CheckInRoomIncident,
  CheckInRoomIncidentStatus,
} from '../../booking-presence/entities/checkin-room-incident.entity';

interface PaidOrderContext {
  /** Giao dịch đang PAID, tức còn tiền có thể hoàn. */
  payments: PaymentTransaction[];
  /** Giao dịch dùng để chia tiền cho vé: gồm cả giao dịch đã hoàn hết vì các lần hủy lẻ trước. */
  sharePayments: PaymentTransaction[];
  tickets: BookingOrderTicket[];
  activeTickets: BookingOrderTicket[];
  reserved: Map<string, number>;
}

/**
 * Hoàn tiền vì phòng gặp sự cố mà hết phòng cùng hạng để đổi. Chỉ khác hủy thông thường ở điều kiện
 * (không xét mốc 2 tiếng, vì lỗi thuộc khách sạn) và người xác nhận (khách); cách tính và gửi tiền dùng chung.
 */
export interface RoomIncidentRefundInput {
  incidentId: string;
  bookingId: string;
  reason: string;
  /** Kiểm tra điều kiện trong giao dịch đang khóa đơn, trả về vé của phòng gặp sự cố. */
  pickTicketIds: (
    manager: EntityManager,
    booking: Booking,
    tickets: BookingOrderTicket[],
  ) => Promise<string[]>;
}

/** Khách đã nhận phòng của vé này (kể cả đã trả). */
export function hasGuestEnteredRoom(
  ticket: Pick<BookingOrderTicket, 'ticketStatus' | 'checkedInAt'>,
): boolean {
  return ticket.ticketStatus === OrderTicketStatus.CHECKED_IN || Boolean(ticket.checkedInAt);
}

/**
 * LUỒNG 2 (ĐỘC LẬP HOÀN TOÀN): Xử lý yêu cầu hủy & hoàn tiền đơn đặt phòng ĐÃ THANH TOÁN (VNPay).
 * - Chỉ cho phép gửi yêu cầu hủy khi đơn đã thanh toán (PENDING / CONFIRMED), CHƯA làm thủ tục Check-in
 *   (kể cả Check-in sớm hay Check-in 1 vé trong đoàn), và còn TRÊN 2 TIẾNG trước giờ Check-in.
 * - CHẶN TUYỆT ĐỐI trong tất cả các tình huống:
 *   1) Gần sát giờ Check-in (chỉ còn <= 2 tiếng trước giờ Check-in)
 *   2) Hóa đơn đã thực hiện thủ tục Check-in (status CHECKED_IN, actualCheckInAt, hoặc có vé đã Check-in / chờ dọn 50p)
 *   3) Khách Check-in muộn (lateCheckInRecoveredAt) hoặc không chịu Check-in khi tới giờ (NO_SHOW / CLOSED_NO_SHOW / now >= checkInAt)
 *   4) Đang trong kỳ lưu trú (checkInAt <= now <= checkOutAt) hoặc đã hoàn tất lưu trú (COMPLETED)
 * - Quyền chấp nhận / từ chối hủy đơn: Chính nhân viên lễ tân đang phụ trách phục vụ hóa đơn đó (`booking.handledBy` / nhận ủy quyền ACTIVE),
 *   hoặc Quản lý khách sạn (MANAGER) / Admin. Nhân viên lễ tân khác không phụ trách hóa đơn bị chặn 403.
 * - Ngoại lệ duy nhất của mốc thời gian: phòng gặp sự cố lúc check-in mà hết phòng cùng hạng (`RoomIncidentRefundInput`).
 * - Khách chọn hủy TOÀN BỘ vé hoặc CHỈ MỘT SỐ vé (VE001..VE00N). Mỗi vé được tính đúng phần tiền đã trả của nó;
 *   vé giữ lại không bị đổi trạng thái, không bị hoàn tiền.
 * - Duyệt hủy chỉ TẠO lệnh hoàn trong sổ `booking_refund_orders`. Việc báo "đã hoàn tiền" do RefundOrderService chốt
 *   sau khi VNPay xác nhận tiền đã về.
 */
@Injectable()
export class PaidBookingCancellationService {
  private readonly logger = new Logger(PaidBookingCancellationService.name);

  constructor(
    @InjectRepository(BookingCancellationRequest)
    private readonly requestRepo: Repository<BookingCancellationRequest>,
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    private readonly dataSource: DataSource,
    private readonly inventoryService: InventoryService,
    private readonly outboxService: OutboxService,
    private readonly bookingAccessService: BookingAccessService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    private readonly folioAutoPostingService?: FolioAutoPostingService,
    @Optional()
    private readonly orderTicketService?: OrderBatchCheckInService,
    @Optional()
    private readonly walletService?: CustomerWalletService,
  ) {}

  /** Khóa giao dịch đã thu + vé của hóa đơn. Mọi số tiền đều tính từ dữ liệu vừa khóa, không lấy từ client. */
  private async loadPaidOrder(
    manager: EntityManager,
    booking: Booking,
  ): Promise<PaidOrderContext> {
    const allPayments = await manager.getRepository(PaymentTransaction).find({
      where: {
        bookingId: String(booking.id),
        status: In([PaymentTransactionStatus.PAID, PaymentTransactionStatus.REFUNDED]),
      },
      order: { attemptNo: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    const payments = allPayments.filter((p) => p.status === PaymentTransactionStatus.PAID);
    const usedUpIds = await this.loadPaymentsUsedUpByTicketRefunds(manager, String(booking.id));
    // Đơn cũ chưa có dòng vé thì phát hành đủ VE001..VE00N trước
    await this.orderTicketService?.ensureOrderTicketsSynced(booking, manager);
    const tickets = await manager.getRepository(BookingOrderTicket).find({
      where: { bookingId: String(booking.id) },
      order: { ticketIndex: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    return {
      payments,
      sharePayments: allPayments.filter(
        (p) => p.status === PaymentTransactionStatus.PAID || usedUpIds.has(String(p.id)),
      ),
      tickets,
      activeTickets: tickets.filter((t) => t.ticketStatus !== OrderTicketStatus.CANCELLED),
      reserved: await loadReservedRefundByPayment(
        manager,
        payments.map((p) => String(p.id)),
      ),
    };
  }

  /** Phân biệt với giao dịch thu trùng đã hoàn: khoản đó không thuộc tiền của vé nào. */
  private async loadPaymentsUsedUpByTicketRefunds(
    manager: EntityManager,
    bookingId: string,
  ): Promise<Set<string>> {
    const partialRequests = await manager.getRepository(BookingCancellationRequest).find({
      where: {
        bookingId,
        scope: CancellationScope.PARTIAL,
        status: CancellationRequestStatus.APPROVED,
      },
    });
    if (partialRequests.length === 0) return new Set();
    const orders = await manager.getRepository(BookingRefundOrder).find({
      where: { requestId: In(partialRequests.map((r) => String(r.id))) },
    });
    return new Set(orders.map((o) => String(o.paymentId)));
  }

  private planFor(context: PaidOrderContext, selectedTicketIds: string[]): TicketRefundPlan {
    return planTicketRefund({
      allTickets: context.tickets,
      activeTicketIds: context.activeTickets.map((t) => String(t.id)),
      selectedTicketIds,
      payments: context.sharePayments,
      reservedByPaymentId: context.reserved,
    });
  }

  private eligibilityInput(booking: Booking, tickets: BookingOrderTicket[], now: Date) {
    return {
      status: booking.status,
      checkInAt: booking.checkInAt,
      checkOutAt: booking.checkOutAt,
      actualCheckInAt: booking.actualCheckInAt,
      actualCheckOutAt: booking.actualCheckOutAt,
      lateCheckInRecoveredAt: booking.lateCheckInRecoveredAt,
      noShowAt: booking.noShowAt,
      noShowClosedAt: booking.noShowClosedAt,
      tickets,
      now,
    };
  }

  private async lockBooking(manager: EntityManager, bookingId: string): Promise<Booking> {
    const booking = await manager.getRepository(Booking).findOne({
      where: { id: String(bookingId) },
      lock: { mode: 'pessimistic_write' },
    });
    if (!booking) throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    return booking;
  }

  private async lockPendingRequest(
    manager: EntityManager,
    requestId: string,
  ): Promise<BookingCancellationRequest> {
    const request = await manager.getRepository(BookingCancellationRequest).findOne({
      where: { id: String(requestId) },
      lock: { mode: 'pessimistic_write' },
    });
    if (!request) throw new NotFoundException('Không tìm thấy yêu cầu hủy.');
    if (request.status !== CancellationRequestStatus.PENDING) {
      throw new BadRequestException(
        `Yêu cầu hủy này đã được xử lý trước đó với kết quả "${request.status}".`,
      );
    }
    return request;
  }

  private async writeStatusLog(
    manager: EntityManager,
    booking: Booking,
    oldStatus: BookingStatus,
    changedBy: string,
    note: string,
  ): Promise<void> {
    const repo = manager.getRepository(BookingStatusLog);
    await repo.save(
      repo.create({
        bookingId: booking.id,
        oldStatus,
        newStatus: booking.status,
        changedBy,
        note,
      }),
    );
  }

  private emitBookingChanged(booking: Booking, oldStatus: BookingStatus, note: string): void {
    try {
      this.realtimeGateway?.emitBookingStatusChanged({
        id: booking.id,
        bookingCode: booking.bookingCode,
        hotelId: booking.hotelId,
        userId: booking.userId,
        oldStatus,
        newStatus: booking.status,
        changedAt: new Date().toISOString(),
        note,
      });
    } catch (err) {
      this.logger.warn(`Không phát được realtime: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Bảng giá hoàn của từng vé để khách chọn vé cần hủy trước khi gửi yêu cầu. */
  async previewPaidBookingCancellation(bookingId: string, user: User) {
    return await this.dataSource.transaction(async (manager) => {
      const booking = await this.lockBooking(manager, bookingId);
      await this.bookingAccessService.assertCanView(booking, user);

      const context = await this.loadPaidOrder(manager, booking);
      const eligibility = evaluatePaidBookingCancellationEligibility(
        this.eligibilityInput(booking, context.tickets, new Date()),
      );
      const pending = await manager.getRepository(BookingCancellationRequest).findOne({
        where: { bookingId: String(booking.id), status: CancellationRequestStatus.PENDING },
      });
      const activeIds = context.activeTickets.map((t) => String(t.id));
      const full = this.planFor(context, activeIds);

      return {
        bookingId: String(booking.id),
        bookingCode: booking.bookingCode,
        canCancel: eligibility.canCancel && !pending && context.payments.length > 0,
        message: pending
          ? 'Đơn đặt phòng này đã có yêu cầu hủy đang chờ xác nhận.'
          : context.payments.length === 0
            ? 'Đơn không có giao dịch đã thanh toán để hoàn tiền.'
            : eligibility.message,
        refundableAmount: full.totalRefund,
        walletReturnAmount:
          (await this.walletService?.getAmountOnBooking(manager, String(booking.id))) ?? 0,
        tickets: context.tickets.map((t) => {
          const isActive = t.ticketStatus !== OrderTicketStatus.CANCELLED;
          return {
            id: String(t.id),
            ticketLabel: t.ticketLabel,
            ticketCode: t.ticketCode,
            roomTypeName: t.roomTypeName,
            guestName: t.guestName,
            ticketStatus: t.ticketStatus,
            canSelect: isActive,
            refundAmount: isActive ? full.refundByTicketId.get(String(t.id)) || 0 : 0,
          };
        }),
      };
    });
  }

  async createPaidBookingCancellationRequest(
    dto: CreateCancellationRequestDto,
    user: User,
  ) {
    return await this.openRequest(dto, user);
  }

  async createRoomIncidentRefundRequest(input: RoomIncidentRefundInput, user: User) {
    return await this.openRequest({ bookingId: input.bookingId, reason: input.reason }, user, input);
  }

  private async openRequest(
    dto: CreateCancellationRequestDto,
    user: User,
    incident?: RoomIncidentRefundInput,
  ) {
    const reason = dto.reason.trim();
    const result = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const booking = await this.lockBooking(manager, dto.bookingId);
        await this.bookingAccessService.assertCanView(booking, user);

        const context = await this.loadPaidOrder(manager, booking);
        if (
          context.payments.length === 0 &&
          UNPAID_ORDER_CANCELLABLE_STATUSES.includes(booking.status)
        ) {
          throw new BadRequestException(
            `Đơn đặt phòng #${booking.bookingCode || booking.id} chưa phát sinh thanh toán. Vui lòng sử dụng luồng hủy đơn chưa thanh toán.`,
          );
        }

        const ticketIds = incident
          ? await incident.pickTicketIds(manager, booking, context.tickets)
          : dto.ticketIds;
        const eligibility = evaluatePaidBookingCancellationEligibility(
          this.eligibilityInput(booking, context.tickets, new Date()),
        );
        if (!incident && !eligibility.canCancel) {
          if (eligibility.blockCode === 'INVALID_PAID_STATUS') {
            throw new BadRequestException(eligibility.message || 'Không thể hủy đơn.');
          }
          throw new ConflictException(
            eligibility.message ||
              'Đơn đặt phòng không đủ điều kiện hủy theo quy định thời gian và trạng thái lưu trú.',
          );
        }
        if (context.payments.length === 0) {
          throw new ConflictException(
            'Đơn không còn giao dịch đã thanh toán nào để hoàn. Các khoản hoàn trước đó (nếu có) đã được ghi nhận.',
          );
        }

        const requestRepo = manager.getRepository(BookingCancellationRequest);
        const existingPending = await requestRepo.findOne({
          where: {
            bookingId: booking.id,
            status: CancellationRequestStatus.PENDING,
          },
        });
        if (existingPending) {
          throw new ConflictException(
            existingPending.roomIncidentId
              ? 'Đơn này đang có yêu cầu hoàn tiền vì phòng gặp sự cố, chờ khách xác nhận.'
              : 'Đơn đặt phòng này đã có yêu cầu hủy đang chờ lễ tân xác nhận. Vui lòng đợi xử lý xong rồi gửi yêu cầu tiếp theo.',
          );
        }
        await assertNoActiveBookingAmendment(manager, booking.id);

        const selected = this.resolveSelectedTickets(ticketIds, context);
        const plan = this.planFor(
          context,
          selected.map((t) => String(t.id)),
        );
        if (plan.totalRefund <= 0) {
          throw new ConflictException('Các vé này không còn khoản tiền nào cần hoàn.');
        }

        const request = await requestRepo.save(
          requestRepo.create({
            bookingId: booking.id,
            requestedBy: user.id,
            requesterType:
              user.role === 'ADMIN'
                ? CancellationRequesterType.ADMIN
                : user.role === 'EMPLOYEE'
                  ? CancellationRequesterType.STAFF
                  : CancellationRequesterType.CUSTOMER,
            scope: plan.isFullCancellation ? CancellationScope.FULL : CancellationScope.PARTIAL,
            roomIncidentId: incident ? String(incident.incidentId) : null,
            reason,
            status: CancellationRequestStatus.PENDING,
            refundAmount: plan.totalRefund.toFixed(2),
          }),
        );

        const ticketRepo = manager.getRepository(BookingCancellationRequestTicket);
        for (const ticket of selected) {
          await ticketRepo.save(
            ticketRepo.create({
              requestId: String(request.id),
              bookingId: String(booking.id),
              ticketId: String(ticket.id),
              activeTicketId: String(ticket.id),
              ticketLabel: ticket.ticketLabel,
              ticketCode: ticket.ticketCode,
              roomTypeName: ticket.roomTypeName,
              refundAmount: (plan.refundByTicketId.get(String(ticket.id)) || 0).toFixed(2),
              status: CancellationTicketStatus.PENDING,
            }),
          );
        }

        const what = describeTickets(plan.isFullCancellation, selected);
        await this.writeStatusLog(
          manager,
          booking,
          booking.status,
          user.id,
          `[${incident ? 'CHỜ KHÁCH XÁC NHẬN HOÀN TIỀN' : 'CHỜ DUYỆT HỦY & HOÀN TIỀN'}] Yêu cầu hủy ${what}, dự kiến hoàn ${formatVnd(plan.totalRefund)} — Lý do: ${reason}`,
        );
        return { booking, request, what };
      },
      { contextName: 'PaidBookingCancellationService.createRequest' },
    );

    this.emitBookingChanged(
      result.booking,
      result.booking.status,
      `Yêu cầu hủy ${result.what} & hoàn tiền mới cho đơn #${result.booking.bookingCode}`,
    );
    this.logger.log(
      `[PaidCancellation] User ${user.id} đã tạo yêu cầu hủy & hoàn tiền #${result.request.id} cho booking ${result.booking.id}`,
    );
    return {
      message: incident
        ? `Đã gửi yêu cầu hoàn ${formatVnd(Number(result.request.refundAmount))} cho ${result.what}. Khách mở đơn trên tài khoản và bấm đồng ý thì hệ thống mới hủy phòng và hoàn tiền.`
        : `Đã gửi yêu cầu hủy ${result.what}. Lễ tân phụ trách sẽ kiểm tra và xác nhận trước khi hoàn tiền.`,
      data: result.request,
    };
  }

  private resolveSelectedTickets(
    ticketIds: string[] | undefined,
    context: PaidOrderContext,
  ): BookingOrderTicket[] {
    if (!ticketIds) return context.activeTickets;
    const byId = new Map(context.tickets.map((t) => [String(t.id), t]));
    return [...new Set(ticketIds.map(String))].map((id) => {
      const ticket = byId.get(id);
      if (!ticket) throw new BadRequestException('Có vé không thuộc đơn đặt phòng này.');
      if (ticket.ticketStatus === OrderTicketStatus.CANCELLED) {
        throw new ConflictException(
          `Vé ${ticket.ticketLabel} đã được hủy trước đó, không thể hủy hay hoàn tiền thêm lần nữa.`,
        );
      }
      return ticket;
    });
  }

  async reviewPaidBookingCancellationRequest(
    requestId: string,
    dto: ReviewCancellationRequestDto,
    user: User,
  ) {
    const peek = await this.requestRepo.findOne({ where: { id: requestId } });
    if (!peek) throw new NotFoundException('Không tìm thấy yêu cầu hủy.');

    if (dto.action === 'REJECT') return await this.rejectRequest(peek, dto, user);
    if (peek.roomIncidentId) {
      throw new ConflictException(
        'Yêu cầu hoàn tiền vì phòng gặp sự cố phải do chính khách xác nhận trên tài khoản của khách.',
      );
    }
    return await this.approveRequest(peek, dto, user);
  }

  /** Khách trả lời yêu cầu hoàn tiền do lễ tân lập khi phòng gặp sự cố. */
  async answerRoomIncidentRefund(requestId: string, accept: boolean, user: User) {
    const peek = await this.requestRepo.findOne({ where: { id: requestId } });
    if (!peek?.roomIncidentId) throw new NotFoundException('Không tìm thấy yêu cầu hoàn tiền.');
    return accept
      ? await this.approveRequest(peek, { action: 'APPROVE' }, user, true)
      : await this.rejectRequest(peek, { action: 'REJECT' }, user, true);
  }

  private async assertCanAnswer(
    booking: Booking,
    user: User,
    manager: EntityManager,
    byGuest: boolean,
  ): Promise<void> {
    if (!byGuest) {
      await this.bookingAccessService.assertCanReviewAssignedBookingCancellation(booking, user, manager);
    } else if (String(booking.userId) !== String(user.id)) {
      throw new ForbiddenException('Chỉ khách đặt đơn này mới được xác nhận hoàn tiền.');
    }
  }

  private async rejectRequest(
    peek: BookingCancellationRequest,
    dto: ReviewCancellationRequestDto,
    user: User,
    byGuest = false,
  ) {
    const note = dto.reviewNote?.trim() || null;
    const { booking, request } = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const booking = await this.lockBooking(manager, peek.bookingId);
        await this.assertCanAnswer(booking, user, manager, byGuest);
        const request = await this.lockPendingRequest(manager, peek.id);
        request.status = CancellationRequestStatus.REJECTED;
        request.reviewedBy = user.id;
        request.reviewedAt = new Date();
        request.reviewNote = note;
        await manager.getRepository(BookingCancellationRequest).save(request);
        await manager
          .getRepository(BookingCancellationRequestTicket)
          .update(
            { requestId: String(request.id) },
            { status: CancellationTicketStatus.REJECTED, activeTicketId: null },
          );
        await this.writeStatusLog(
          manager,
          booking,
          booking.status,
          user.id,
          byGuest
            ? 'Khách không đồng ý hoàn tiền cho phòng gặp sự cố, vé giữ nguyên hiệu lực'
            : `[TỪ CHỐI YÊU CẦU HỦY] Lễ tân phụ trách / Quản lý từ chối, toàn bộ vé giữ nguyên hiệu lực${note ? `: ${note}` : ''}`,
        );
        return { booking, request };
      },
      { contextName: 'PaidBookingCancellationService.rejectRequest' },
    );

    this.emitBookingChanged(
      booking,
      booking.status,
      note ? `Từ chối yêu cầu hủy: ${note}` : 'Từ chối yêu cầu hủy đơn đặt phòng',
    );
    return {
      message: byGuest
        ? 'Đã ghi nhận bạn chưa đồng ý hoàn tiền. Đơn được giữ nguyên, lễ tân sẽ trao đổi thêm với bạn.'
        : 'Đã từ chối yêu cầu hủy đơn đặt phòng.',
      data: request,
    };
  }

  private async approveRequest(
    peek: BookingCancellationRequest,
    dto: ReviewCancellationRequestDto,
    user: User,
    byGuest = false,
  ) {
    const note = dto.reviewNote?.trim() || null;
    const result = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        // Khóa đơn rồi mới đọc lại yêu cầu: 2 người cùng bấm duyệt thì người sau nhận thông báo "đã xử lý"
        const booking = await this.lockBooking(manager, peek.bookingId);
        await this.assertCanAnswer(booking, user, manager, byGuest);
        const request = await this.lockPendingRequest(manager, peek.id);
        const context = await this.loadPaidOrder(manager, booking);
        const now = new Date();

        const eligibility = evaluatePaidCancellationApprovalEligibility({
          ...this.eligibilityInput(booking, context.tickets, now),
          requestCreatedAt: request.createdAt,
        });
        if (!request.roomIncidentId && !eligibility.canCancel) {
          throw new ConflictException(
            eligibility.message ||
              `Đơn đặt phòng đang ở trạng thái "${booking.status}" hoặc đã vào kỳ lưu trú nên không thể duyệt hủy.`,
          );
        }
        if (context.payments.length === 0) {
          throw new ConflictException('Đơn không còn giao dịch đã thanh toán nào để hoàn.');
        }
        await assertNoActiveBookingAmendment(manager, booking.id);

        const requestTicketRepo = manager.getRepository(BookingCancellationRequestTicket);
        const requestTickets = await requestTicketRepo.find({
          where: { requestId: String(request.id) },
          lock: { mode: 'pessimistic_write' },
        });
        const selected = this.resolveSelectedTickets(
          request.roomIncidentId || request.scope === CancellationScope.PARTIAL
            ? requestTickets.map((t) => String(t.ticketId))
            : undefined,
          context,
        );
        if (request.roomIncidentId && selected.some(hasGuestEnteredRoom)) {
          throw new ConflictException('Phòng này đã được nhận nên không hoàn tiền được nữa.');
        }
        const selectedIds = new Set(selected.map((t) => String(t.id)));
        const plan = this.planFor(context, [...selectedIds]);
        const oldStatus = booking.status;
        const what = describeTickets(plan.isFullCancellation, selected);

        let affectedRoomTypeIds: string[];
        if (plan.isFullCancellation) {
          affectedRoomTypeIds = await this.cancelWholeOrder(manager, booking, user, note, now);
        } else {
          ({ affectedRoomTypeIds } = await releaseSelectedTickets(manager, {
            booking,
            tickets: context.tickets,
            selectedTicketIds: selectedIds,
            refundByTicketId: plan.refundByTicketId,
            now,
          }));
          await revokeBookingBenefitAccounts(manager, booking, user.id, [...selectedIds]);
        }

        // Phần khách trả bằng số dư ví thì trả lại ví, không đi qua VNPay
        const walletReturned = await this.returnWalletPart(manager, booking, context, plan, what);

        // Chốt số tiền từng vé
        for (const row of requestTickets) {
          row.status = CancellationTicketStatus.APPROVED;
          row.refundAmount = (plan.refundByTicketId.get(String(row.ticketId)) || 0).toFixed(2);
          await requestTicketRepo.save(row);
        }

        // Ghi lệnh hoàn vào sổ, mỗi giao dịch thanh toán đúng 1 lệnh cho yêu cầu này
        const paymentById = new Map(context.payments.map((p) => [String(p.id), p]));
        for (const part of plan.refundByPayment) {
          const payment = paymentById.get(part.paymentId)!;
          await createRefundOrderOnce(manager, {
            idempotencyKey: `cancel:${request.id}:pay:${payment.id}`,
            requestId: String(request.id),
            bookingId: String(booking.id),
            paymentId: String(payment.id),
            txnRef: payment.txnRef,
            amount: part.amount,
            reason: request.reason,
          });
        }
        if (plan.isFullCancellation) {
          const refundingIds = new Set([
            ...plan.refundByPayment.map((part) => part.paymentId),
            ...context.reserved.keys(),
          ]);
          for (const payment of context.payments) {
            if (!refundingIds.has(String(payment.id))) continue;
            payment.status = PaymentTransactionStatus.REFUND_PENDING;
            await manager.getRepository(PaymentTransaction).save(payment);
          }
        }

        request.status = CancellationRequestStatus.APPROVED;
        request.reviewedBy = user.id;
        request.reviewedAt = now;
        request.reviewNote = note;
        request.refundAmount = plan.totalRefund.toFixed(2);
        await manager.getRepository(BookingCancellationRequest).save(request);
        if (request.roomIncidentId) await this.markIncidentRefunded(manager, request.roomIncidentId);

        if (plan.totalRefund > 0) {
          await this.folioAutoPostingService?.recordGatewayCancellationRefundSafe(
            {
              bookingId: String(booking.id),
              hotelId: String(booking.hotelId),
              sourceType: 'BOOKING_CANCELLATION',
              sourceId: String(request.id),
              refundGatewayVnd: plan.totalRefund,
              reversedBenefitCreditVnd: walletReturned,
              description: `Hủy ${what} của đơn #${booking.bookingCode}`,
              actorId: String(user.id),
            },
            manager,
          );
          await this.outboxService.addEvent(
            manager,
            'refund.process',
            'BookingCancellationRequest',
            request.id,
            { requestId: String(request.id), bookingId: String(booking.id) },
          );
        }

        await this.writeStatusLog(
          manager,
          booking,
          oldStatus,
          user.id,
          `${byGuest ? 'Khách đồng ý hoàn tiền vì phòng gặp sự cố, đã hủy' : 'Đã duyệt hủy'} ${what}, tạo lệnh hoàn ${formatVnd(plan.totalRefund)} (chờ VNPay xác nhận tiền về khách)${
            walletReturned > 0 ? `, trả lại số dư ví ${formatVnd(walletReturned)}` : ''
          }${
            plan.isFullCancellation ? '' : `. Giữ lại ${booking.requestedRoomCount} vé`
          }${note ? ` — ${note}` : ''}`,
        );
        return { booking, request, oldStatus, what, affectedRoomTypeIds, walletReturned };
      },
      { contextName: 'PaidBookingCancellationService.approveRequest' },
    );

    const { booking, request, oldStatus, what, affectedRoomTypeIds, walletReturned } = result;
    const message = `${byGuest ? `Đã hủy ${what}` : `Đã duyệt hủy ${what} và trả phòng trống`}. Lệnh hoàn ${formatVnd(Number(request.refundAmount))} đang được gửi sang VNPay; hệ thống chỉ báo hoàn tiền thành công khi tiền đã về tài khoản khách.${
      walletReturned > 0 ? ` Đã trả lại ${formatVnd(walletReturned)} vào số dư ví của khách.` : ''
    }`;
    this.emitBookingChanged(booking, oldStatus, message);
    for (const roomId of [...affectedRoomTypeIds, 'ALL']) {
      this.realtimeGateway?.emitInventoryUpdated({
        roomId: String(roomId),
        hotelId: String(booking.hotelId),
      });
    }
    return { message, data: { request, booking } };
  }

  private async markIncidentRefunded(manager: EntityManager, incidentId: string): Promise<void> {
    const repo = manager.getRepository(CheckInRoomIncident);
    const incident = await repo.findOne({
      where: { id: String(incidentId) },
      lock: { mode: 'pessimistic_write' },
    });
    if (!incident || incident.status === CheckInRoomIncidentStatus.DEFECTIVE_ROOM_RESOLVED) return;
    incident.status = CheckInRoomIncidentStatus.REFUNDED_NO_ROOM;
    await repo.save(incident);
  }

  /** Hủy một phần thì tiền ví về theo đúng tỉ lệ tiền VNPay hoàn, hủy cả đơn thì về hết. */
  private async returnWalletPart(
    manager: EntityManager,
    booking: Booking,
    context: PaidOrderContext,
    plan: TicketRefundPlan,
    what: string,
  ): Promise<number> {
    if (!this.walletService) return 0;
    const paidVnd = context.sharePayments.reduce((s, p) => s + Number(p.amount || 0), 0);
    const refundedBefore = context.sharePayments.reduce(
      (s, p) => s + Number(p.refundAmount || 0) + (context.reserved.get(String(p.id)) || 0),
      0,
    );
    const returned = await this.walletService.returnForCancellation(manager, {
      bookingId: String(booking.id),
      isFullCancellation: plan.isFullCancellation,
      paidVnd,
      refundedVnd: refundedBefore + plan.totalRefund,
      reason: `Hủy ${what}`,
    });
    if (returned > 0 && !plan.isFullCancellation) {
      booking.estimatedTotal = Math.max(0, Number(booking.estimatedTotal) - returned).toFixed(2);
      await manager.getRepository(Booking).save(booking);
    }
    return returned;
  }

  private async cancelWholeOrder(
    manager: EntityManager,
    booking: Booking,
    user: User,
    note: string | null,
    now: Date,
  ): Promise<string[]> {
    booking.status = BookingStatus.CANCELLED;
    booking.cancelledAt = now;
    await manager.getRepository(Booking).save(booking);
    await cancelAllBookingOrderTicketsSafe(manager, booking.id);
    const affectedRoomTypeIds = await releaseBookingHoldAndPhysicalUnitsSafe(
      manager,
      this.inventoryService,
      booking.id,
      `Paid booking cancellation approved: ${note || 'Confirmed by Assigned Receptionist / Hotel Manager'}`,
      now,
    );
    await restoreInvoiceServicesAndQuotesSafe(manager, booking, true);
    await revokeBookingBenefitAccounts(manager, booking, user.id);
    return affectedRoomTypeIds;
  }
}

function describeTickets(isFull: boolean, tickets: BookingOrderTicket[]): string {
  const labels = tickets.map((t) => t.ticketLabel).join(', ');
  return isFull ? `toàn bộ đơn${labels ? ` (${labels})` : ''}` : `vé ${labels}`;
}

function formatVnd(amount: number): string {
  return `${Math.round(amount).toLocaleString('vi-VN')}đ`;
}
