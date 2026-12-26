import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from './entities/payment-transaction.entity';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import { BookingStatusLog } from '../bookings/entities/booking-status-log.entity';
import { BookingRoom } from '../bookings/entities/booking-room.entity';
import { Room } from '../rooms/entities/room.entity';
import { BookingHold } from '../inventory/entities/booking-hold.entity';
import { BookingPriceQuote } from '../promotions/entities/booking-price-quote.entity';
import { PromotionCampaign } from '../promotions/entities/promotion-campaign.entity';
import { VnpayService } from './vnpay.service';
import { InventoryService } from '../inventory/inventory.service';
import { OutboxService } from '../outbox/outbox.service';
import { BookingsService } from '../bookings/bookings.service';
import { BookingAccessService } from '../bookings/services/booking-access.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { RedisLockService } from '../redis/redis-lock.service';
import { runWithDeadlockRetry } from '../common/database/transaction-retry.helper';
import { CheckoutSessionDto } from './dto/checkout-session.dto';
import { User } from '../users/entities/user.entity';

import { CheckoutService } from './services/checkout.service';
import { PaymentAttemptService } from './services/payment-attempt.service';
import { PaymentFinalizerService } from './services/payment-finalizer.service';
import { PaymentReconciliationService } from './services/payment-reconciliation.service';
import { RefundService } from './services/refund.service';
import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { RefundOrderService } from './services/refund-order.service';
import { RefundOrderStatus } from './entities/booking-refund-order.entity';
import {
  AUTO_CANCEL_UNPAID_2H_TAG,
  BookingAbuseGuardService,
  MAX_ABANDONED_HOLD_STRIKES,
  UNPAID_ABANDON_CANCEL_MS,
} from './services/booking-abuse-guard.service';
import {
  EXTRA_GUEST_TXN_PREFIX,
  ExtraGuestSurchargeService,
} from '../extra-guest-surcharge/extra-guest-surcharge.service';
import { InStayVnpayServiceOrderService } from '../promotions/in-stay-vnpay-service-order.service';
import {
  RetryPaymentPricingReconcilerService,
  RetryPricingEvaluationResult,
} from './services/retry-payment-pricing-reconciler.service';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @InjectRepository(PaymentTransaction)
    private readonly paymentRepo: Repository<PaymentTransaction>,
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(BookingStatusLog)
    private readonly statusLogRepo: Repository<BookingStatusLog>,
    @InjectRepository(BookingRoom)
    private readonly bookingRoomRepo: Repository<BookingRoom>,
    @InjectRepository(Room)
    private readonly roomRepo: Repository<Room>,
    @InjectRepository(BookingHold)
    private readonly holdRepo: Repository<BookingHold>,
    private readonly dataSource: DataSource,
    private readonly vnpayService: VnpayService,
    private readonly inventoryService: InventoryService,
    private readonly outboxService: OutboxService,
    @Inject(forwardRef(() => BookingsService))
    private readonly bookingsService: BookingsService,
    private readonly checkoutService: CheckoutService,
    private readonly paymentAttemptService: PaymentAttemptService,
    private readonly paymentFinalizerService: PaymentFinalizerService,
    private readonly reconciliationService: PaymentReconciliationService,
    private readonly refundService: RefundService,
    @Optional()
    private readonly bookingAccessService?: BookingAccessService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    private readonly redisLockService?: RedisLockService,
    @Optional()
    private readonly abuseGuardService?: BookingAbuseGuardService,
    @Optional()
    @Inject(forwardRef(() => InStayVnpayServiceOrderService))
    private readonly inStayVnpayServiceOrderService?: InStayVnpayServiceOrderService,
    @Optional()
    private readonly retryPricingReconciler?: RetryPaymentPricingReconcilerService,
    @Optional()
    private readonly refundOrderService?: RefundOrderService,
    @Optional()
    private readonly walletService?: CustomerWalletService,
    @Optional()
    @Inject(forwardRef(() => ExtraGuestSurchargeService))
    private readonly extraGuestSurchargeService?: ExtraGuestSurchargeService,
  ) {}

  /**
   * Tạo Checkout Session + Giữ phòng (HOLD) + Tạo Booking (PAYMENT_PENDING) + Idempotency
   */
  async createCheckoutSession(
    dto: CheckoutSessionDto,
    userId: string,
    clientIp = '127.0.0.1',
  ) {
    return await this.checkoutService.createCheckoutSession(dto, userId, clientIp);
  }

  /**
   * Xử lý VNPay IPN (Server-to-Server)
   * Idempotent + Pessimistic Row Lock + Double Payment Defense
   */
  async processVnpayIpn(queryParams: Record<string, any>) {
    this.logger.log(
      `[VNPay IPN] Nhận callback IPN: ${JSON.stringify(queryParams)}`,
    );

    // 1. Kiểm tra chữ ký bảo mật HMAC-SHA512
    const isValidSignature = this.vnpayService.verifySignature(queryParams);
    if (!isValidSignature) {
      this.logger.warn(`[VNPay IPN] Chữ ký không hợp lệ!`);
      return { RspCode: '97', Message: 'Checksum failed' };
    }

    const txnRef = queryParams['vnp_TxnRef'];

    // Tách riêng hoàn toàn luồng đối soát VNPay cho hóa đơn đặt mua dịch vụ phòng trong kỳ lưu trú (SRV-...)
    if (
      String(txnRef || '').startsWith('SRV-') &&
      this.inStayVnpayServiceOrderService
    ) {
      return await this.inStayVnpayServiceOrderService.processVnpayIpnForServiceOrder(
        queryParams,
        true,
      );
    }

    if (
      String(txnRef || '').startsWith(EXTRA_GUEST_TXN_PREFIX) &&
      this.extraGuestSurchargeService
    ) {
      return await this.extraGuestSurchargeService.processVnpayIpn(queryParams);
    }

    const vnpAmountRaw = Number(queryParams['vnp_Amount']);
    const vnpAmount = vnpAmountRaw / 100;
    const vnpResponseCode = queryParams['vnp_ResponseCode'];
    const vnpTransactionStatus = queryParams['vnp_TransactionStatus'];
    const vnpTransactionNo = queryParams['vnp_TransactionNo'];
    const vnpBankCode = queryParams['vnp_BankCode'];
    const vnpCardType = queryParams['vnp_CardType'];
    const vnpPayDateStr = queryParams['vnp_PayDate'];

    return await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        // 2. Row Lock payment transaction FOR UPDATE
        const payment = await manager.getRepository(PaymentTransaction).findOne({
          where: { txnRef },
          lock: { mode: 'pessimistic_write' },
        });

        if (!payment) {
          this.logger.warn(`[VNPay IPN] Không tìm thấy giao dịch: ${txnRef}`);
          return { RspCode: '01', Message: 'Order not found' };
        }

        // 3. Kiểm tra số tiền
        if (Math.abs(Number(payment.amount) - vnpAmount) > 1) {
          this.logger.warn(
            `[VNPay IPN] Sai lệch số tiền: DB=${payment.amount}, IPN=${vnpAmount}`,
          );
          return { RspCode: '04', Message: 'Invalid amount' };
        }

        // 4. Kiểm tra Idempotency
        if (payment.status === PaymentTransactionStatus.PAID) {
          this.logger.log(
            `[VNPay IPN] Giao dịch ${txnRef} đã được xử lý thành công trước đó (Idempotent OK).`,
          );
          return { RspCode: '02', Message: 'Order already confirmed' };
        }

        // 5. Tìm booking liên quan
        const booking = await manager.getRepository(Booking).findOne({
          where: { id: payment.bookingId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!booking) {
          return { RspCode: '01', Message: 'Order not found' };
        }

        let payDate: Date | null = null;
        if (vnpPayDateStr && vnpPayDateStr.length === 14) {
          const y = Number(vnpPayDateStr.slice(0, 4));
          const m = Number(vnpPayDateStr.slice(4, 6)) - 1;
          const d = Number(vnpPayDateStr.slice(6, 8));
          const h = Number(vnpPayDateStr.slice(8, 10));
          const min = Number(vnpPayDateStr.slice(10, 12));
          const s = Number(vnpPayDateStr.slice(12, 14));
          payDate = new Date(Date.UTC(y, m, d, h - 7, min, s));
        }

        // 6. Xử lý kết quả giao dịch
        if (vnpResponseCode === '00' && vnpTransactionStatus === '00') {
          await this.paymentFinalizerService.finalizeSuccess(
            payment,
            booking,
            {
              responseCode: vnpResponseCode,
              transactionStatus: vnpTransactionStatus,
              vnpTransactionNo,
              bankCode: vnpBankCode,
              cardType: vnpCardType,
              payDate,
              rawResponse: queryParams,
            },
            manager,
          );
          return { RspCode: '00', Message: 'Confirm Success' };
        } else {
          // Thất bại hoặc hủy giao dịch -> đánh dấu cả PaymentTransaction = FAILED và Booking = PAYMENT_FAILED (cho phép thanh toán lại)
          payment.status = PaymentTransactionStatus.FAILED;
          payment.responseCode = vnpResponseCode;
          payment.transactionStatus = vnpTransactionStatus;
          payment.vnpTransactionNo = vnpTransactionNo;
          payment.bankCode = vnpBankCode;
          payment.cardType = vnpCardType;
          payment.payDate = payDate;
          payment.failedAt = new Date();
          payment.rawIpnResponse = queryParams;
          await manager.getRepository(PaymentTransaction).save(payment);

          // Giải phóng hold để phòng trống lại cho tới khi khách bấm Thanh toán lại
          await this.inventoryService.releaseHold(
            booking.id,
            `Thanh toán thất bại (Mã lỗi VNPay: ${vnpResponseCode})`,
            manager,
          );

          // Đồng bộ trạng thái đơn hàng sang PAYMENT_FAILED nếu đơn chưa từng thanh toán thành công
          const alreadyPaidTx = await manager.getRepository(PaymentTransaction).findOne({
            where: { bookingId: booking.id, status: PaymentTransactionStatus.PAID },
          });
          if (
            !alreadyPaidTx &&
            (booking.status === BookingStatus.PAYMENT_PENDING ||
              booking.status === BookingStatus.PAYMENT_EXPIRED ||
              booking.status === BookingStatus.PAYMENT_FAILED)
          ) {
            const prevStatus = booking.status;
            booking.status = BookingStatus.PAYMENT_FAILED;
            await manager.getRepository(Booking).save(booking);

            // Tạm nhả ngân sách khuyến mãi đang giữ (sẽ được giữ lại khi khách bấm Thanh toán lại)
            try {
              const quoteRepo = manager.getRepository(BookingPriceQuote);
              const campRepo = manager.getRepository(PromotionCampaign);
              const quote = await quoteRepo.findOne({
                where: { bookingId: booking.id, status: 'CONFIRMED' },
              });
              if (quote) {
                quote.status = 'EXPIRED';
                await quoteRepo.save(quote);
                for (const applied of quote.appliedCampaigns || []) {
                  const camp = await campRepo.findOne({
                    where: { id: applied.campaignId },
                    lock: { mode: 'pessimistic_write' },
                  });
                  if (camp) {
                    const disc = Math.max(0, Math.round(Number(applied.discountAmount || 0)));
                    camp.budgetReserved = Math.max(0, Number(camp.budgetReserved || 0) - disc);
                    camp.redemptionsCount = Math.max(0, Number(camp.redemptionsCount || 0) - 1);
                    await campRepo.save(camp);
                  }
                }
              }
            } catch {}

            if (prevStatus !== BookingStatus.PAYMENT_FAILED) {
              await manager.getRepository(BookingStatusLog).save(
                manager.getRepository(BookingStatusLog).create({
                  bookingId: booking.id,
                  oldStatus: prevStatus,
                  newStatus: BookingStatus.PAYMENT_FAILED,
                  changedBy: booking.userId,
                  note: `Giao dịch thanh toán VNPay thất bại (Mã phản hồi: ${vnpResponseCode})`,
                }),
              );
            }
          }

          await this.outboxService.addEvent(
            manager,
            'payment.failed',
            'Booking',
            booking.id,
            {
              bookingId: booking.id,
              bookingCode: booking.bookingCode,
              paymentId: payment.id,
              responseCode: vnpResponseCode,
              userId: booking.userId,
              hotelId: booking.hotelId,
            },
          );

          return { RspCode: '00', Message: 'Confirm Success' };
        }
      },
      { contextName: 'PaymentsService.processVnpayIpn' },
    );
  }

  /**
   * Lấy trạng thái thanh toán của booking (đồng thời chuẩn hóa trạng thái quá hạn hoặc đã thanh toán để chặn thanh toán lặp)
   */
  async getPaymentStatus(bookingId: string, userId: string) {
    if (this.abuseGuardService) {
      await this.abuseGuardService.assertUserNotSuspended(userId);
    }

    let booking = await this.bookingRepo.findOne({
      where: { id: bookingId },
    });
    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    }
    if (String(booking.userId) !== String(userId)) {
      throw new ForbiddenException('Bạn không có quyền xem thông tin đơn đặt phòng này.');
    }

    let latestPayment = await this.paymentRepo.findOne({
      where: { bookingId },
      order: { attemptNo: 'DESC' },
    });

    let hold = await this.holdRepo.findOne({
      where: { bookingId },
    });

    const now = new Date();
    const isWindowPast =
      booking.status === BookingStatus.PAYMENT_PENDING &&
      latestPayment?.status === PaymentTransactionStatus.PENDING &&
      ((latestPayment.gatewayExpireAt && new Date(latestPayment.gatewayExpireAt) <= now) ||
        (hold?.holdExpiresAt && hold.status === 'HELD' && new Date(hold.holdExpiresAt) <= now));

    // Nếu đã quá hạn thanh toán nhưng Worker 10s chưa kịp quét -> chủ động đối soát & chuyển PAYMENT_EXPIRED ngay lập tức
    if (isWindowPast) {
      try {
        await this.reconcilePayment(bookingId);
      } catch {}

      await this.dataSource.transaction(async (manager) => {
        const bTx = await manager.getRepository(Booking).findOne({
          where: { id: bookingId },
          lock: { mode: 'pessimistic_write' },
        });
        const pTx = await manager.getRepository(PaymentTransaction).findOne({
          where: { bookingId },
          order: { attemptNo: 'DESC' },
          lock: { mode: 'pessimistic_write' },
        });
        if (
          bTx &&
          bTx.status === BookingStatus.PAYMENT_PENDING &&
          (!pTx || pTx.status === PaymentTransactionStatus.PENDING)
        ) {
          await this.inventoryService.releaseHold(
            bookingId,
            'Quá thời hạn thanh toán 20 phút (On-demand check)',
            manager,
          );
          if (pTx && pTx.status === PaymentTransactionStatus.PENDING) {
            pTx.status = PaymentTransactionStatus.EXPIRED;
            pTx.expiredAt = new Date();
            await manager.getRepository(PaymentTransaction).save(pTx);
          }
          bTx.status = BookingStatus.PAYMENT_EXPIRED;
          await manager.getRepository(Booking).save(bTx);
          await manager.getRepository(BookingStatusLog).save(
            manager.getRepository(BookingStatusLog).create({
              bookingId: bTx.id,
              oldStatus: BookingStatus.PAYMENT_PENDING,
              newStatus: BookingStatus.PAYMENT_EXPIRED,
              changedBy: userId,
              note: 'Đơn hàng quá thời hạn thanh toán 20 phút',
            }),
          );
        }
      });

      booking = (await this.bookingRepo.findOne({ where: { id: bookingId } })) || booking;
      latestPayment = await this.paymentRepo.findOne({
        where: { bookingId },
        order: { attemptNo: 'DESC' },
      });
      hold = await this.holdRepo.findOne({ where: { bookingId } });

      // Nếu khách cố tình đứng tại trang thanh toán chờ hết giờ đủ 3 lần trên cùng đơn -> REJECTED + Khóa 30 phút!
      if (
        this.abuseGuardService &&
        booking.status === BookingStatus.PAYMENT_EXPIRED &&
        (latestPayment?.attemptNo || 0) >= MAX_ABANDONED_HOLD_STRIKES
      ) {
        const strike = await this.abuseGuardService.evaluatePostAbandonmentStrike(
          userId,
          bookingId,
          'THIRD_EXPIRED_ATTEMPT_ON_BOOKING',
        );
        if (strike.penalized && strike.suspendedUntil) {
          throw this.abuseGuardService.buildSuspendedException(strike.suspendedUntil);
        }
      }
    }

    // Kiểm tra xem đơn có đang ở trạng thái chờ nhân viên lễ tân xác nhận hủy không
    let pendingCancellation: { id: string; reason: string } | null = null;
    if (typeof this.dataSource?.query === 'function') {
      try {
        const cancelRows = await this.dataSource.query(
          `SELECT id, reason
           FROM booking_cancellation_requests
           WHERE booking_id = ? AND status = 'PENDING'
           ORDER BY id DESC LIMIT 1`,
          [bookingId],
        );
        if (Array.isArray(cancelRows) && cancelRows.length > 0) {
          pendingCancellation = {
            id: String(cancelRows[0].id),
            reason: String(cancelRows[0].reason || ''),
          };
        }
      } catch {}
    }

    // Nếu đơn ở PAYMENT_EXPIRED hoặc PAYMENT_FAILED quá 2 tiếng không chịu thanh toán lại (và KHÔNG đang chờ lễ tân xác nhận hủy) -> Tự động chuyển CANCELLED & xét vi phạm 3 lần
    if (
      !pendingCancellation &&
      (booking.status === BookingStatus.PAYMENT_EXPIRED ||
        booking.status === BookingStatus.PAYMENT_FAILED) &&
      booking.createdAt &&
      now.getTime() - new Date(booking.createdAt).getTime() >= UNPAID_ABANDON_CANCEL_MS
    ) {
      await this.dataSource.transaction(async (manager) => {
        const bTx = await manager.getRepository(Booking).findOne({
          where: { id: bookingId },
          lock: { mode: 'pessimistic_write' },
        });
        if (
          bTx &&
          (bTx.status === BookingStatus.PAYMENT_EXPIRED ||
            bTx.status === BookingStatus.PAYMENT_FAILED)
        ) {
          const oldSt = bTx.status;
          bTx.status = BookingStatus.CANCELLED;
          bTx.cancelledAt = now;
          await manager.getRepository(Booking).save(bTx);
          await this.inventoryService
            .releaseHold(bookingId, `${AUTO_CANCEL_UNPAID_2H_TAG} Quá 2 giờ không thanh toán`, manager)
            .catch(() => null);
          await manager.getRepository(BookingStatusLog).save(
            manager.getRepository(BookingStatusLog).create({
              bookingId: bTx.id,
              oldStatus: oldSt,
              newStatus: BookingStatus.CANCELLED,
              changedBy: null,
              actorType: 'SYSTEM',
              note: `${AUTO_CANCEL_UNPAID_2H_TAG} Tự động hủy đơn do quá 2 giờ khách hàng không hoàn tất thanh toán`,
            }),
          );
        }
      });

      if (this.abuseGuardService) {
        const strike = await this.abuseGuardService.evaluatePostAbandonmentStrike(
          userId,
          bookingId,
          'TWO_HOUR_UNPAID_AUTO_CANCELLED',
        );
        if (strike.penalized && strike.suspendedUntil) {
          throw this.abuseGuardService.buildSuspendedException(strike.suspendedUntil);
        }
      }

      booking = (await this.bookingRepo.findOne({ where: { id: bookingId } })) || booking;
      hold = await this.holdRepo.findOne({ where: { bookingId } });
    }

    const paidTxCandidate =
      latestPayment?.status === PaymentTransactionStatus.PAID
        ? latestPayment
        : await this.paymentRepo.findOne({
            where: { bookingId, status: PaymentTransactionStatus.PAID },
            order: { attemptNo: 'DESC' },
          });
    const paidTx =
      paidTxCandidate?.status === PaymentTransactionStatus.PAID ? paidTxCandidate : null;

    const isAlreadyPaid =
      Boolean(paidTx) ||
      [
        BookingStatus.PENDING,
        BookingStatus.CONFIRMED,
        BookingStatus.CHECKED_IN,
        BookingStatus.COMPLETED,
        BookingStatus.NO_SHOW,
        BookingStatus.CLOSED_NO_SHOW,
      ].includes(booking.status);

    const isCancellationPending = Boolean(pendingCancellation);

    const canResumePayment =
      !isAlreadyPaid &&
      !isCancellationPending &&
      booking.status === BookingStatus.PAYMENT_PENDING &&
      latestPayment?.status === PaymentTransactionStatus.PENDING &&
      Boolean(latestPayment.gatewayExpireAt && new Date(latestPayment.gatewayExpireAt) > now);

    const canRetryExpiredPayment =
      !isAlreadyPaid &&
      !isCancellationPending &&
      (booking.status === BookingStatus.PAYMENT_EXPIRED ||
        booking.status === BookingStatus.PAYMENT_FAILED ||
        latestPayment?.status === PaymentTransactionStatus.EXPIRED ||
        latestPayment?.status === PaymentTransactionStatus.FAILED) &&
      booking.status !== BookingStatus.CANCELLED &&
      booking.status !== BookingStatus.REJECTED &&
      Boolean(!booking.checkOutAt || new Date(booking.checkOutAt) > now);

    const bookingRoom = await this.bookingRoomRepo.findOne({ where: { bookingId } });

    let retryPricing: RetryPricingEvaluationResult | null = null;
    if (canRetryExpiredPayment && this.retryPricingReconciler) {
      retryPricing = await this.retryPricingReconciler
        .previewRetryPricing(booking, this.dataSource.manager, now)
        .catch(() => null);
    }

    const effectiveEstimatedTotal =
      canRetryExpiredPayment && retryPricing?.hasAuthoritativeLines
        ? retryPricing.payableTotal
        : Number(booking.estimatedTotal);

    let walletAmount = 0;
    if (this.walletService) {
      walletAmount = canRetryExpiredPayment
        ? await this.walletService.previewRetryAmount({
            bookingId,
            userId: String(booking.userId),
            invoiceTotal: effectiveEstimatedTotal,
          })
        : await this.walletService.getAmountOnBooking(this.dataSource.manager, bookingId);
    }

    return {
      bookingId: booking.id,
      bookingCode: booking.bookingCode,
      hotelId: booking.hotelId,
      roomId: bookingRoom?.roomId || null,
      checkInAt: booking.checkInAt?.toISOString() || null,
      checkOutAt: booking.checkOutAt?.toISOString() || null,
      totalGuests: booking.totalGuests,
      roomCount: booking.requestedRoomCount,
      bookingStatus: booking.status,
      paymentStatus: paidTx ? PaymentTransactionStatus.PAID : latestPayment?.status || 'NOT_FOUND',
      holdStatus: hold?.status || null,
      holdExpiresAt: hold?.holdExpiresAt?.toISOString() || null,
      paymentCutoffAt: latestPayment?.gatewayExpireAt?.toISOString() || null,
      estimatedTotal: effectiveEstimatedTotal,
      walletAmount,
      gatewayAmount: effectiveEstimatedTotal - walletAmount,
      retryPricing,
      latestAttemptNo: latestPayment?.attemptNo || 0,
      vnpTransactionNo: paidTx?.vnpTransactionNo || latestPayment?.vnpTransactionNo || null,
      paidAt: paidTx?.paidAt?.toISOString() || null,
      isAlreadyPaid,
      canResumePayment,
      canRetryExpiredPayment,
      cancellationStatus: isCancellationPending ? 'PENDING' : null,
      cancellationRequestId: pendingCancellation?.id || null,
      cancellationReason: pendingCancellation?.reason || null,
    };
  }

  /**
   * Lấy trạng thái thanh toán theo txnRef kèm Resource Authorization (Section 8)
   */
  async getPaymentStatusByTxnRef(txnRef: string, user?: User) {
    // Tách riêng hoàn toàn tra cứu trạng thái giao dịch dịch vụ lưu trú (SRV-...)
    if (
      String(txnRef || '').startsWith('SRV-') &&
      this.inStayVnpayServiceOrderService
    ) {
      return await this.inStayVnpayServiceOrderService.getServicePaymentStatusByTxnRef(
        txnRef,
        user,
      );
    }

    if (
      String(txnRef || '').startsWith(EXTRA_GUEST_TXN_PREFIX) &&
      this.extraGuestSurchargeService
    ) {
      return await this.extraGuestSurchargeService.getPaymentStatusByTxnRef(txnRef, user);
    }

    const payment = await this.paymentRepo.findOne({
      where: { txnRef },
    });
    if (!payment) {
      throw new NotFoundException('Không tìm thấy giao dịch.');
    }

    const booking = await this.bookingRepo.findOne({
      where: { id: payment.bookingId },
    });
    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    }

    // Resource Authorization Check (Section 8 & 9)
    if (user) {
      if (this.bookingAccessService) {
        await this.bookingAccessService.assertCanView(
          { userId: booking.userId, hotelId: booking.hotelId },
          user,
        );
      } else if (user.role === 'CUSTOMER' && String(booking.userId) !== String(user.id)) {
        throw new ForbiddenException('Bạn không có quyền truy cập thông tin đơn đặt phòng này.');
      }
    }

    const hold = await this.holdRepo.findOne({
      where: { bookingId: booking.id },
    });

    return {
      bookingId: booking.id,
      bookingCode: booking.bookingCode,
      txnRef: payment.txnRef,
      amount: Number(payment.amount),
      paymentStatus: payment.status,
      bookingStatus: booking.status,
      holdStatus: hold?.status || null,
      vnpTransactionNo: payment.vnpTransactionNo,
      bankCode: payment.bankCode,
      paidAt: payment.paidAt,
    };
  }

  /**
   * Thử lại thanh toán (Retry) sử dụng PaymentAttemptService (Section 4)
   */
  async retryPayment(
    bookingId: string,
    userId: string,
    clientIp = '127.0.0.1',
  ) {
    return await this.paymentAttemptService.retryPayment(
      bookingId,
      userId,
      clientIp,
      async (txnRef, queryDrResult) => {
        const payment = await this.paymentRepo.findOne({ where: { txnRef } });
        const booking = await this.bookingRepo.findOne({ where: { id: bookingId } });
        if (payment && booking) {
          await runWithDeadlockRetry(this.dataSource, async (manager) => {
            await this.paymentFinalizerService.finalizeSuccess(
              payment,
              booking,
              {
                responseCode: queryDrResult.vnp_ResponseCode,
                transactionStatus: queryDrResult.vnp_TransactionStatus,
                vnpTransactionNo: queryDrResult.vnp_TransactionNo,
                bankCode: queryDrResult.vnp_BankCode,
                cardType: queryDrResult.vnp_CardType,
                payDate: new Date(),
                rawResponse: queryDrResult,
              },
              manager,
            );
          });
        }
      },
    );
  }

  /**
   * Đối soát trạng thái thanh toán thật với VNPay qua QueryDr
   */
  async reconcilePayment(bookingId: string, user?: User) {
    return await this.reconciliationService.reconcilePayment(bookingId, user);
  }

  /**
   * Yêu cầu hoàn tiền theo bookingId (Admin)
   */
  async requestRefund(
    bookingId: string,
    amount: number,
    reason: string,
    adminId: string,
  ) {
    const payment = await this.paymentRepo.findOne({
      where: { bookingId, status: PaymentTransactionStatus.PAID },
      order: { attemptNo: 'DESC' },
    });
    if (!payment) {
      throw new NotFoundException(
        'Không tìm thấy giao dịch thanh toán thành công để hoàn tiền.',
      );
    }
    if (!this.refundOrderService) {
      throw new ServiceUnavailableException('Chưa cấu hình bộ xử lý hoàn tiền.');
    }
    const order = await this.refundOrderService.createAdminRefund({
      paymentId: String(payment.id),
      amount,
      reason,
      adminId,
    });
    return {
      message:
        order.status === RefundOrderStatus.SETTLED
          ? 'Tiền đã được hoàn về tài khoản khách.'
          : 'Đã ghi nhận lệnh hoàn tiền. Hệ thống sẽ báo hoàn thành khi VNPay xác nhận tiền đã về tài khoản khách.',
      data: order,
    };
  }
}
