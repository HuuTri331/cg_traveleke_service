import { Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { Booking } from '../../bookings/entities/booking.entity';
import {
  BookingOrderTicket,
  OrderTicketStatus,
} from '../../bookings/entities/booking-order-ticket.entity';
import { BookingRoom } from '../../bookings/entities/booking-room.entity';
import {
  BookingCancellationRequest,
  CancellationRequestStatus,
  CancellationScope,
} from '../../cancellations/entities/booking-cancellation-request.entity';
import { BookingCancellationRequestTicket } from '../../cancellations/entities/booking-cancellation-request-ticket.entity';
import { ReliableEmailNotificationService } from '../../mail/reliable-email-notification.service';
import { Room } from '../../rooms/entities/room.entity';
import {
  BookingRefundOrder,
  RefundOrderStatus,
} from '../entities/booking-refund-order.entity';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../entities/payment-transaction.entity';
import { createRefundOrderOnce, loadReservedRefundByPayment } from '../refund-ledger';
import { RefundOrderService } from './refund-order.service';
import { RefundService } from './refund.service';

/**
 * Điều phối nền cho mọi khoản hoàn tiền đặt phòng:
 * 1) nhận sự kiện outbox `refund.process` và đưa vào sổ lệnh hoàn (`booking_refund_orders`);
 * 2) quét các lệnh đến hạn để gửi / đối soát lại với VNPay sau khi rớt mạng, mất điện;
 * 3) chỉ gửi Gmail "hoàn tiền thành công" sau khi lệnh đã SETTLED, tức tiền đã về tài khoản khách.
 * Việc gửi lệnh và chốt tiền nằm trọn trong RefundOrderService.
 */
@Injectable()
export class PendingRefundReconciliationWorkerService {
  private readonly logger = new Logger(
    PendingRefundReconciliationWorkerService.name,
  );

  constructor(
    private readonly dataSource: DataSource,
    private readonly refundService: RefundService,
    private readonly refundOrderService: RefundOrderService,
    @Optional()
    private readonly reliableEmailService?: ReliableEmailNotificationService,
  ) {}

  async sweepAndReconcileStuckRefunds(options?: { limit?: number }): Promise<{
    scanned: number;
    settledCount: number;
    stillPendingCount: number;
  }> {
    const limit = options?.limit ?? 15;
    await this.adoptPaymentsWithoutRefundOrder(limit);
    const { scanned, settledCount } = await this.refundOrderService.sweepDueOrders(limit);
    return { scanned, settledCount, stillPendingCount: scanned - settledCount };
  }

  /**
   * Outbox `refund.process`. Sự kiện do duyệt hủy đã có sẵn lệnh trong sổ; sự kiện thu trùng / hết phòng thì tạo ở đây.
   */
  async handleRefundProcessEvent(payload: {
    paymentId?: string | number | null;
    txnRef?: string | null;
    requestId?: string | number | null;
    amount?: string | number | null;
    reason?: string | null;
  }): Promise<void> {
    const requestId = payload.requestId ? String(payload.requestId) : null;
    if (requestId) {
      const existing = await this.dataSource
        .getRepository(BookingRefundOrder)
        .findOne({ where: { requestId } });
      if (existing) {
        await this.refundOrderService.processOrdersOfRequest(requestId);
        return;
      }
    }

    const paymentRepo = this.dataSource.getRepository(PaymentTransaction);
    const payment = payload.paymentId
      ? await paymentRepo.findOne({ where: { id: String(payload.paymentId) } })
      : payload.txnRef
        ? await paymentRepo.findOne({ where: { txnRef: String(payload.txnRef) } })
        : null;
    if (!payment) {
      throw new Error(`Không tìm thấy giao dịch cần hoàn tiền (${payload.txnRef || payload.paymentId}).`);
    }
    const order = await this.ensureOrder(payment, {
      idempotencyKey: requestId ? `cancel:${requestId}` : `refund:${payment.txnRef}`,
      requestId,
      amount: Number(payload.amount || payment.amount),
      reason: payload.reason || null,
    });
    if (order) await this.refundOrderService.processOrder(String(order.id));
  }

  /** Outbox `refund.settled`: tiền đã về, báo realtime và gửi Gmail đúng 1 lần. */
  async handleRefundSettledEvent(refundOrderId: string): Promise<void> {
    const order = await this.dataSource
      .getRepository(BookingRefundOrder)
      .findOne({ where: { id: String(refundOrderId) } });
    if (!order || order.status !== RefundOrderStatus.SETTLED) return;
    await this.refundOrderService.emitStatus(order);

    const [booking, payment] = await Promise.all([
      this.dataSource
        .getRepository(Booking)
        .findOne({ where: { id: String(order.bookingId) } }),
      this.dataSource
        .getRepository(PaymentTransaction)
        .findOne({ where: { id: String(order.paymentId) } }),
    ]);
    if (booking && payment) await this.dispatchRefundSettledEmailOnce(booking, payment, order);
  }

  /**
   * Giao dịch REFUND_PENDING từ trước khi có sổ lệnh hoàn: đưa vào sổ, giữ nguyên kết quả gửi cổng đã lưu
   * để không gửi lại lệnh mà VNPay có thể đã nhận.
   */
  private async adoptPaymentsWithoutRefundOrder(limit: number): Promise<void> {
    const pending = await this.dataSource
      .getRepository(PaymentTransaction)
      .createQueryBuilder('p')
      .where('p.status = :status', { status: PaymentTransactionStatus.REFUND_PENDING })
      .andWhere(
        'NOT EXISTS (SELECT 1 FROM booking_refund_orders o WHERE o.payment_id = p.id)',
      )
      .orderBy('p.id', 'ASC')
      .take(limit)
      .getMany();

    for (const payment of pending) {
      const request = await this.dataSource.getRepository(BookingCancellationRequest).findOne({
        where: {
          bookingId: String(payment.bookingId),
          status: CancellationRequestStatus.APPROVED,
        },
        order: { id: 'DESC' },
      });
      const idempotencyKey = request ? `cancel:${request.id}` : `cancel:${payment.txnRef}`;
      const prior = await this.refundService.getPersistedOrCachedOutcome(idempotencyKey);
      await this.ensureOrder(payment, {
        idempotencyKey,
        requestId: request ? String(request.id) : null,
        amount: request ? Number(request.refundAmount) : Number(payment.amount),
        reason: request?.reason || payment.refundNote,
        priorStatus:
          prior?.outcomeStatus === 'UNKNOWN_RECONCILE'
            ? RefundOrderStatus.UNKNOWN
            : prior?.success
              ? RefundOrderStatus.ACCEPTED
              : undefined,
        priorProviderRef: prior?.providerRef,
      });
    }
  }

  private async ensureOrder(
    payment: PaymentTransaction,
    input: {
      idempotencyKey: string;
      requestId: string | null;
      amount: number;
      reason: string | null;
      priorStatus?: RefundOrderStatus.UNKNOWN | RefundOrderStatus.ACCEPTED;
      priorProviderRef?: string;
    },
  ): Promise<BookingRefundOrder | null> {
    return await this.dataSource.transaction(async (manager: EntityManager) => {
      const locked = await manager.getRepository(PaymentTransaction).findOne({
        where: { id: String(payment.id) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) return null;

      const repo = manager.getRepository(BookingRefundOrder);
      const existing = await repo.findOne({
        where: { idempotencyKey: input.idempotencyKey },
        lock: { mode: 'pessimistic_write' },
      });
      if (existing) return existing;

      const reserved = await loadReservedRefundByPayment(manager, [String(locked.id)]);
      const refundable =
        Math.round(Number(locked.amount || 0)) -
        Math.round(Number(locked.refundAmount || 0)) -
        (reserved.get(String(locked.id)) || 0);
      const amount = Math.min(Math.round(Number(input.amount || 0)), refundable);
      if (amount <= 0) {
        this.logger.warn(
          `[PendingRefundWorker] Giao dịch ${locked.txnRef} không còn khoản nào cần hoàn, bỏ qua.`,
        );
        return null;
      }

      const order = await createRefundOrderOnce(manager, {
        idempotencyKey: input.idempotencyKey,
        requestId: input.requestId,
        bookingId: String(locked.bookingId),
        paymentId: String(locked.id),
        txnRef: locked.txnRef,
        amount,
        reason: input.reason,
      });
      if (input.priorStatus) {
        order.status = input.priorStatus;
        order.providerRef = input.priorProviderRef || null;
        order.sendCount = 1;
        order.lastSentAt = locked.updatedAt || new Date();
        if (input.priorStatus === RefundOrderStatus.UNKNOWN) order.hadUnknownSend = 1;
        else order.acceptedAt = locked.updatedAt || new Date();
        await repo.save(order);
      }
      return order;
    });
  }

  /** Gmail báo tiền đã về, nêu rõ vé nào đã hủy và vé nào còn hiệu lực. */
  private async dispatchRefundSettledEmailOnce(
    booking: Booking,
    payment: PaymentTransaction,
    order: BookingRefundOrder,
  ): Promise<void> {
    if (!this.reliableEmailService) return;

    const request = order.requestId
      ? await this.dataSource
          .getRepository(BookingCancellationRequest)
          .findOne({ where: { id: String(order.requestId) } })
      : null;
    const isPartial = request?.scope === CancellationScope.PARTIAL;
    let cancelledTickets: string[] = [];
    let keptTickets: string[] = [];
    if (isPartial) {
      const [requestTickets, bookingTickets] = await Promise.all([
        this.dataSource.getRepository(BookingCancellationRequestTicket).find({
          where: { requestId: String(order.requestId) },
          order: { id: 'ASC' },
        }),
        this.dataSource.getRepository(BookingOrderTicket).find({
          where: { bookingId: String(booking.id) },
          order: { ticketIndex: 'ASC' },
        }),
      ]);
      cancelledTickets = requestTickets.map((t) => `${t.ticketLabel} (${t.roomTypeName})`);
      keptTickets = bookingTickets
        .filter((t) => t.ticketStatus !== OrderTicketStatus.CANCELLED)
        .map((t) => `${t.ticketLabel} (${t.roomTypeName})`);
    }

    let recipientEmail: string | null = booking.contactEmail || null;
    let hotelName: string | undefined;
    let roomSummary: string | undefined;

    if (typeof this.dataSource?.query === 'function') {
      const uRows = (await this.dataSource
        .query(`SELECT email FROM users WHERE id = ? LIMIT 1`, [booking.userId])
        .catch(() => [])) as Array<{ email?: string }>;
      if (uRows?.[0]?.email) recipientEmail = uRows[0].email;

      const hRows = (await this.dataSource
        .query(`SELECT name FROM hotels WHERE id = ? LIMIT 1`, [booking.hotelId])
        .catch(() => [])) as Array<{ name?: string }>;
      if (hRows?.[0]?.name) hotelName = hRows[0].name;
    }

    if (typeof this.dataSource?.getRepository === 'function') {
      try {
        const brRepo = this.dataSource.getRepository(BookingRoom);
        const roomRepo = this.dataSource.getRepository(Room);
        if (brRepo && typeof brRepo.find === 'function') {
          const bRooms = await brRepo.find({
            where: { bookingId: String(booking.id) },
          });
          if (Array.isArray(bRooms) && bRooms.length > 0) {
            const roomIds = [...new Set(bRooms.map((r) => String(r.roomId)))];
            const rooms =
              roomRepo && typeof roomRepo.find === 'function'
                ? await roomRepo.find({ where: { id: In(roomIds) } }).catch(() => [])
                : [];
            const nameMap = new Map(
              (rooms || []).map((rm) => [String(rm.id), rm.name]),
            );
            roomSummary = bRooms
              .map(
                (br) =>
                  `${nameMap.get(String(br.roomId)) || `Hạng phòng #${br.roomId}`} (×${br.quantity})`,
              )
              .join(', ');
          }
        }
      } catch {}
    }

    await this.reliableEmailService.enqueueOrSendOnce({
      dispatchKey: `BOOKING_CANCELLED_REFUNDED:refund-order:${order.id}`,
      notificationKind: 'BOOKING_CANCELLED_REFUNDED',
      recipientEmail,
      bookingId: String(booking.id),
      referenceCode: booking.bookingCode,
      payload: {
        bookingCode: booking.bookingCode,
        contactName: booking.contactName || 'Quý khách',
        refundAmount: Math.round(Number(order.amount || 0)),
        refundKind: isPartial ? 'PARTIAL' : request ? 'FULL' : 'PAYMENT_ONLY',
        cancelledTickets,
        keptTickets,
        hotelName,
        roomSummary,
        vnpTransactionNo: payment.vnpTransactionNo || undefined,
        providerRef: order.providerRef || undefined,
        cancelReason: order.reason || undefined,
        refundedAt: order.settledAt || new Date().toISOString(),
      },
    });
  }
}
