import { Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource, In, LessThanOrEqual } from 'typeorm';
import { Booking } from '../../bookings/entities/booking.entity';
import { BookingRoom } from '../../bookings/entities/booking-room.entity';
import {
  BookingCancellationRequest,
  CancellationRequestStatus,
} from '../../cancellations/entities/booking-cancellation-request.entity';
import { ReliableEmailNotificationService } from '../../mail/reliable-email-notification.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { Room } from '../../rooms/entities/room.entity';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../entities/payment-transaction.entity';
import { VnpayService } from '../vnpay.service';
import { RefundService } from './refund.service';

/**
 * WORKER ĐỘC LẬP ĐỐI SOÁT TỰ ĐỘNG CÁC GIAO DỊCH HOÀN TIỀN BỊ TREO (`REFUND_PENDING` / `UNKNOWN_RECONCILE`)
 *
 * - Tách riêng hoàn toàn khỏi luồng thanh toán đơn hàng mới và luồng duyệt hủy trực tiếp.
 * - Khi đơn đặt phòng được duyệt hủy hoàn tiền nhưng gặp sự cố rớt mạng / mất điện / cổng VNPay timeout
 *   khiến giao dịch bị treo ở `REFUND_PENDING` hoặc `UNKNOWN_RECONCILE`:
 *   1) Ngay khi mạng và máy chủ ổn định trở lại, Worker tự động kiểm tra:
 *      + Nếu lần gọi trước bị đứt kết nối giữa chừng (`UNKNOWN_RECONCILE`): gọi `vnpayService.queryDr` đối soát trước.
 *        - Nếu VNPay đã hoàn tiền rồi (`vnp_TransactionStatus` = `'05'` / `'06'`): chốt `REFUNDED` ngay mà KHÔNG hoàn trùng lần 2!
 *        - Nếu VNPay vẫn ở trạng thái thu bình thường (`'00'`, chưa từng nhận lệnh hoàn): xóa cờ treo tạm và thực thi hoàn tiền lại an toàn.
 *      + Nếu chưa từng gọi tới VNPay (mất điện trước khi Outbox chạy hoặc lỗi mạng): thực thi `refundService.processRefund` với khóa Idempotency cố định.
 *   2) Khi hoàn tiền thành công -> chốt `PaymentTransaction.status = REFUNDED` và kích hoạt `ReliableEmailNotificationService`
 *      gửi Gmail thông báo kết quả hủy đơn & hoàn tiền cho khách hàng (đánh dấu `SENT` để chỉ gửi đúng 1 lần duy nhất).
 */
@Injectable()
export class PendingRefundReconciliationWorkerService {
  private readonly logger = new Logger(
    PendingRefundReconciliationWorkerService.name,
  );

  constructor(
    private readonly dataSource: DataSource,
    private readonly refundService: RefundService,
    private readonly vnpayService: VnpayService,
    @Optional()
    private readonly reliableEmailService?: ReliableEmailNotificationService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  async sweepAndReconcileStuckRefunds(options?: {
    minStaleSeconds?: number;
    limit?: number;
  }): Promise<{
    scanned: number;
    settledCount: number;
    stillPendingCount: number;
  }> {
    const minStaleSeconds = options?.minStaleSeconds ?? 15;
    const limit = options?.limit ?? 15;
    const threshold = new Date(Date.now() - minStaleSeconds * 1000);

    const paymentRepo = this.dataSource.getRepository(PaymentTransaction);
    const stuckPayments =
      (await paymentRepo.find({
        where: [
          {
            status: PaymentTransactionStatus.REFUND_PENDING,
            ...(minStaleSeconds > 0
              ? { updatedAt: LessThanOrEqual(threshold) }
              : {}),
          },
        ],
        take: limit,
        order: { id: 'ASC' },
      })) || [];

    let settledCount = 0;
    let stillPendingCount = 0;

    for (const payment of stuckPayments) {
      const ok = await this.reconcileSingleStuckPaymentRefund(payment);
      if (ok) settledCount += 1;
      else stillPendingCount += 1;
    }

    return {
      scanned: stuckPayments.length,
      settledCount,
      stillPendingCount,
    };
  }

  async reconcileSingleStuckPaymentRefund(
    payment: PaymentTransaction,
  ): Promise<boolean> {
    const bookingRepo = this.dataSource.getRepository(Booking);
    const booking = await bookingRepo.findOne({
      where: { id: String(payment.bookingId) },
    });
    if (!booking) return false;

    let cancelReq: BookingCancellationRequest | null = null;
    try {
      const cancelRepo = this.dataSource.getRepository(BookingCancellationRequest);
      if (cancelRepo && typeof cancelRepo.findOne === 'function') {
        cancelReq = await cancelRepo.findOne({
          where: {
            bookingId: String(booking.id),
            status: CancellationRequestStatus.APPROVED,
          },
          order: { id: 'DESC' },
        });
      }
    } catch {
      cancelReq = null;
    }

    const paidAmt = Math.max(0, Math.round(Number(payment.amount || 0)));
    const alreadyRefunded = Math.max(
      0,
      Math.round(Number(payment.refundAmount || 0)),
    );
    const requestedRefundAmt = cancelReq
      ? Math.max(0, Math.round(Number(cancelReq.refundAmount || 0)))
      : paidAmt;
    const remainingTarget = Math.max(0, requestedRefundAmt - alreadyRefunded);
    const effectiveAmount = Math.min(
      remainingTarget,
      Math.max(0, paidAmt - alreadyRefunded),
    );

    // Nếu trước đó tiền đã hoàn đủ theo mức được duyệt nhưng chưa kịp gửi Gmail thông báo hoàn tiền (do sập nguồn đúng lúc xong refund)
    if (effectiveAmount <= 0 && (alreadyRefunded > 0 || requestedRefundAmt === 0)) {
      if (payment.status !== PaymentTransactionStatus.REFUNDED) {
        payment.status = PaymentTransactionStatus.REFUNDED;
        payment.refundedAt = payment.refundedAt || new Date();
        await this.dataSource.getRepository(PaymentTransaction).save(payment);
      }
      await this.dispatchBookingRefundSuccessEmailOnce(
        booking,
        payment,
        alreadyRefunded > 0 ? alreadyRefunded : requestedRefundAmt,
        cancelReq?.reason || payment.refundNote || undefined,
        payment.vnpTransactionNo || undefined,
      );
      return true;
    }

    const requestKey = cancelReq
      ? `cancel:${cancelReq.id}`
      : `cancel:${payment.txnRef}`;

    const priorOutcome =
      await this.refundService.getPersistedOrCachedOutcome(requestKey);

    // Nếu lần trước gặp lỗi đứt mạng giữa chừng -> UNKNOWN_RECONCILE: BẮT BUỘC hỏi QueryDr của VNPay trước!
    if (priorOutcome?.outcomeStatus === 'UNKNOWN_RECONCILE') {
      const txDate = payment.payDate || payment.paidAt || payment.createdAt || new Date();
      try {
        const qdr = await this.vnpayService.queryDr({
          txnRef: payment.txnRef,
          transactionDate: new Date(txDate),
        });

        // Nếu mạng vẫn còn đang rớt (QueryDr trả về null / lỗi kết nối) -> đợi chu kỳ sau khi mạng ổn định
        if (!qdr || !qdr.vnp_ResponseCode || qdr.vnp_ResponseCode === '99') {
          this.logger.warn(
            `[PendingRefundWorker] Mạng chưa ổn định khi đối soát QueryDr cho ${payment.txnRef}. Sẽ kiểm tra lại ở chu kỳ kế tiếp.`,
          );
          return false;
        }

        const vnpTxStatus = String(qdr.vnp_TransactionStatus || '');
        // Mã 05 / 06 tại VNPay: Giao dịch đang/đã hoàn trả -> Chốt REFUNDED luôn mà không gọi refund lần 2!
        if (qdr.vnp_ResponseCode === '00' && (vnpTxStatus === '05' || vnpTxStatus === '06')) {
          const settled = await this.refundService.markSettledFromQueryDr({
            paymentId: payment.id,
            txnRef: payment.txnRef,
            requestKey,
            amount: effectiveAmount,
            providerRef: qdr.vnp_TransactionNo
              ? String(qdr.vnp_TransactionNo)
              : undefined,
            reason:
              cancelReq?.reason ||
              'Đối soát tự động xác nhận cổng VNPay đã hoàn tiền thành công',
          });
          this.realtimeGateway?.emitRefundStatusChanged({
            paymentId: payment.id,
            status: 'REFUNDED',
            amount: effectiveAmount,
          });
          await this.dispatchBookingRefundSuccessEmailOnce(
            booking,
            payment,
            effectiveAmount,
            cancelReq?.reason || undefined,
            settled.providerRef,
          );
          return true;
        }

        // Nếu QueryDr phản hồi 00 và trạng thái giao dịch gốc vẫn là 00 (chưa từng nhận lệnh hoàn):
        // Xóa cờ UNKNOWN_RECONCILE để thực hiện gửi lệnh hoàn tiền an toàn ngay bên dưới!
        if (qdr.vnp_ResponseCode === '00' && vnpTxStatus === '00') {
          await this.refundService.clearUnknownReconcileOutcome(requestKey);
        } else {
          return false;
        }
      } catch {
        return false;
      }
    }

    // Thực hiện hoàn tiền qua RefundService (Idempotent theo requestKey)
    const outcome = await this.refundService.processRefund({
      paymentId: payment.id,
      txnRef: payment.txnRef,
      amount: effectiveAmount,
      transactionNo: payment.vnpTransactionNo || undefined,
      transactionDate:
        payment.payDate || payment.paidAt || payment.createdAt || new Date(),
      createBy: 'PENDING_REFUND_RECONCILE_WORKER',
      reason:
        cancelReq?.reason ||
        'Đối soát & hoàn tất hoàn tiền tự động cho đơn hủy',
      idempotencyKey: requestKey,
    });

    if (!outcome.success) {
      return false;
    }

    // Đảm bảo PaymentTransaction chuyển dứt điểm sang REFUNDED
    const paymentRepo = this.dataSource.getRepository(PaymentTransaction);
    const freshPayment = await paymentRepo.findOne({
      where: { id: payment.id },
    });
    if (freshPayment && freshPayment.status !== PaymentTransactionStatus.REFUNDED) {
      freshPayment.status = PaymentTransactionStatus.REFUNDED;
      freshPayment.refundAmount = Math.min(
        paidAmt,
        alreadyRefunded + effectiveAmount,
      ).toFixed(2);
      freshPayment.refundedAt = new Date();
      await paymentRepo.save(freshPayment);
    }

    this.realtimeGateway?.emitRefundStatusChanged({
      paymentId: payment.id,
      status: 'REFUNDED',
      amount: effectiveAmount,
    });

    await this.dispatchBookingRefundSuccessEmailOnce(
      booking,
      freshPayment || payment,
      effectiveAmount,
      cancelReq?.reason || undefined,
      outcome.providerRef,
    );

    this.logger.log(
      `[PendingRefundWorker] Đã đối soát hoàn tiền thành công & kích hoạt Gmail cho đơn #${booking.bookingCode} (${effectiveAmount.toLocaleString('vi-VN')}đ)`,
    );
    return true;
  }

  /**
   * Tiện ích gọi từ Outbox `refund.process` ngay sau khi hoàn tiền thành công
   */
  async dispatchBookingRefundSuccessEmailByIds(params: {
    bookingId?: string | null;
    paymentId?: string | null;
    txnRef?: string | null;
    refundAmount: number;
    cancelReason?: string;
    providerRef?: string;
  }): Promise<void> {
    if (!this.reliableEmailService) return;
    const paymentRepo = this.dataSource.getRepository(PaymentTransaction);
    const bookingRepo = this.dataSource.getRepository(Booking);

    const payment = params.paymentId
      ? await paymentRepo.findOne({ where: { id: String(params.paymentId) } })
      : params.txnRef
        ? await paymentRepo.findOne({ where: { txnRef: String(params.txnRef) } })
        : null;
    if (!payment) return;

    const targetBookingId = params.bookingId || payment.bookingId;
    if (!targetBookingId) return;
    const booking = await bookingRepo.findOne({
      where: { id: String(targetBookingId) },
    });
    if (!booking) return;

    await this.dispatchBookingRefundSuccessEmailOnce(
      booking,
      payment,
      Math.max(0, Math.round(Number(params.refundAmount || payment.refundAmount || 0))),
      params.cancelReason,
      params.providerRef,
    );
  }

  /**
   * Gửi Gmail thông báo hủy đơn & hoàn tiền thành công đúng 1 lần duy nhất (chống gửi trùng bằng dispatchKey)
   */
  async dispatchBookingRefundSuccessEmailOnce(
    booking: Booking,
    payment: PaymentTransaction,
    refundAmount: number,
    cancelReason?: string,
    providerRef?: string,
  ): Promise<void> {
    if (!this.reliableEmailService) return;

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
      dispatchKey: `BOOKING_CANCELLED_REFUNDED:booking:${booking.id}:tx:${payment.id}`,
      notificationKind: 'BOOKING_CANCELLED_REFUNDED',
      recipientEmail,
      bookingId: String(booking.id),
      referenceCode: booking.bookingCode,
      payload: {
        bookingCode: booking.bookingCode,
        contactName: booking.contactName || 'Quý khách',
        refundAmount,
        hotelName,
        roomSummary,
        vnpTransactionNo: payment.vnpTransactionNo || undefined,
        providerRef: providerRef || payment.vnpTransactionNo || payment.txnRef,
        cancelReason,
        refundedAt: payment.refundedAt || new Date().toISOString(),
      },
    });
  }
}
