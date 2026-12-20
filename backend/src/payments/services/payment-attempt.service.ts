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
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../entities/payment-transaction.entity';
import { Booking, BookingStatus } from '../../bookings/entities/booking.entity';
import { BookingRoom } from '../../bookings/entities/booking-room.entity';
import { BookingStatusLog } from '../../bookings/entities/booking-status-log.entity';
import { VnpayService } from '../vnpay.service';
import { InventoryService } from '../../inventory/inventory.service';
import { runWithDeadlockRetry } from '../../common/database/transaction-retry.helper';
import { BookingPriceQuote } from '../../promotions/entities/booking-price-quote.entity';
import {
  PromotionCampaign,
  PromotionCampaignStatus,
} from '../../promotions/entities/promotion-campaign.entity';
import {
  hasRemainingCampaignBudget,
  wasOrderCreatedBeforeCampaignEnd,
} from '../../promotions/promotion-engine';
import {
  AUTO_CANCEL_UNPAID_2H_TAG,
  BookingAbuseGuardService,
  UNPAID_ABANDON_CANCEL_MS,
} from './booking-abuse-guard.service';

const ALREADY_PAID_OR_POST_PAY_STATUSES: BookingStatus[] = [
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.CHECKED_IN,
  BookingStatus.COMPLETED,
  BookingStatus.NO_SHOW,
  BookingStatus.CLOSED_NO_SHOW,
  BookingStatus.PAYMENT_REVIEW,
];

@Injectable()
export class PaymentAttemptService {
  private readonly logger = new Logger(PaymentAttemptService.name);

  constructor(
    @InjectRepository(PaymentTransaction)
    private readonly paymentRepo: Repository<PaymentTransaction>,
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    private readonly dataSource: DataSource,
    private readonly vnpayService: VnpayService,
    private readonly inventoryService: InventoryService,
    @Optional()
    private readonly abuseGuardService?: BookingAbuseGuardService,
  ) {}

  /**
   * Lấy attempt thanh toán mới nhất của booking
   */
  async getLatestAttempt(
    bookingId: string,
    manager?: EntityManager,
  ): Promise<PaymentTransaction | null> {
    const repo = manager
      ? manager.getRepository(PaymentTransaction)
      : this.paymentRepo;
    return await repo.findOne({
      where: { bookingId },
      order: { attemptNo: 'DESC' },
    });
  }

  /**
   * Lấy active PENDING attempt (nếu còn)
   */
  async getActiveAttempt(
    bookingId: string,
    manager?: EntityManager,
  ): Promise<PaymentTransaction | null> {
    const repo = manager
      ? manager.getRepository(PaymentTransaction)
      : this.paymentRepo;
    return await repo.findOne({
      where: {
        bookingId,
        status: PaymentTransactionStatus.PENDING,
      },
      order: { attemptNo: 'DESC' },
    });
  }

  /**
   * Quy tắc vàng: Một booking tối đa 1 active PENDING payment attempt.
   * Xử lý retry payment an toàn:
   * - Nếu latest attempt đang PENDING và chưa hết hạn gateway: reuse attempt hiện tại!
   * - Nếu latest attempt đang PENDING và đã quá hạn: QueryDr trước!
   *   + Nếu VNPay PAID -> báo đã thanh toán
   *   + Nếu chưa trả -> đánh dấu EXPIRED, sau đó mới cho tạo attempt mới.
   */
  async retryPayment(
    bookingId: string,
    userId: string,
    clientIp = '127.0.0.1',
    finalizePaymentFn?: (txnRef: string, queryDrResult: any) => Promise<any>,
  ) {
    const booking = await this.bookingRepo.findOne({
      where: { id: bookingId },
    });

    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    }
    if (String(booking.userId) !== String(userId)) {
      throw new ForbiddenException('Bạn không có quyền thao tác thanh toán trên đơn đặt phòng của người khác.');
    }
    if (this.abuseGuardService) {
      await this.abuseGuardService.assertUserNotSuspended(userId);
    }
    if (ALREADY_PAID_OR_POST_PAY_STATUSES.includes(booking.status)) {
      throw new ConflictException(
        `ORDER_ALREADY_PAID: Đơn đặt phòng ${booking.bookingCode} đã được thanh toán hoàn tất. Quý khách không thể mở thanh toán thêm lần nữa — vui lòng chờ bộ phận Lễ tân phân công nhân sự và hỗ trợ nhận phòng theo ngày hẹn.`,
      );
    }
    if (
      booking.status === BookingStatus.CANCELLED ||
      booking.status === BookingStatus.REJECTED
    ) {
      throw new BadRequestException('Đơn đặt phòng này đã bị hủy hoặc từ chối, không thể thanh toán lại.');
    }
    if (booking.checkOutAt && new Date(booking.checkOutAt) <= new Date()) {
      throw new BadRequestException(
        'Kỳ lưu trú của đơn đặt phòng này đã qua thời điểm trả phòng, không thể mở lại thanh toán. Vui lòng tạo đơn đặt phòng mới.',
      );
    }

    // Nếu đơn ở PAYMENT_EXPIRED hoặc PAYMENT_FAILED đã quá 2 tiếng không chịu thanh toán lại -> Đưa về CANCELLED & xét vi phạm 3 lần!
    if (
      (booking.status === BookingStatus.PAYMENT_EXPIRED ||
        booking.status === BookingStatus.PAYMENT_FAILED) &&
      booking.createdAt &&
      Date.now() - new Date(booking.createdAt).getTime() >= UNPAID_ABANDON_CANCEL_MS
    ) {
      const nowCancel = new Date();
      if (typeof this.dataSource?.transaction === 'function') {
        await this.dataSource.transaction(async (manager) => {
          const bRepo = manager.getRepository(Booking);
          const logRepo = manager.getRepository(BookingStatusLog);
          const locked = await bRepo.findOne({ where: { id: booking.id } });
          if (
            locked &&
            (locked.status === BookingStatus.PAYMENT_EXPIRED ||
              locked.status === BookingStatus.PAYMENT_FAILED)
          ) {
            const prev = locked.status;
            locked.status = BookingStatus.CANCELLED;
            locked.cancelledAt = nowCancel;
            await bRepo.save(locked);
            await this.inventoryService
              ?.releaseHold(
                locked.id,
                `${AUTO_CANCEL_UNPAID_2H_TAG} Quá 2 giờ không thanh toán lại`,
                manager,
              )
              .catch(() => null);
            if (logRepo && typeof logRepo.save === 'function' && typeof logRepo.create === 'function') {
              await logRepo.save(
                logRepo.create({
                  bookingId: locked.id,
                  oldStatus: prev,
                  newStatus: BookingStatus.CANCELLED,
                  changedBy: null,
                  actorType: 'SYSTEM',
                  note: `${AUTO_CANCEL_UNPAID_2H_TAG} Tự động hủy đơn do quá 2 giờ khách hàng không hoàn tất thanh toán`,
                }),
              );
            }
          }
        });
      }
      if (this.abuseGuardService) {
        const strike = await this.abuseGuardService.evaluatePostAbandonmentStrike(
          userId,
          booking.id,
          'TWO_HOUR_UNPAID_AUTO_CANCELLED',
        );
        if (strike.penalized && strike.suspendedUntil) {
          throw this.abuseGuardService.buildSuspendedException(strike.suspendedUntil);
        }
      }
      throw new BadRequestException(
        'Đơn đặt phòng này đã bị hủy tự động do quá 2 giờ không hoàn tất thanh toán. Vui lòng đặt đơn mới.',
      );
    }

    // PHASE A: Kiểm tra nhanh trong short DB transaction
    const phaseAResult = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const paymentRepo = manager.getRepository(PaymentTransaction);

        // Khóa booking row
        const lockedBooking = await manager.getRepository(Booking).findOne({
          where: { id: bookingId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!lockedBooking) {
          throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
        }
        if (ALREADY_PAID_OR_POST_PAY_STATUSES.includes(lockedBooking.status)) {
          throw new ConflictException(
            `ORDER_ALREADY_PAID: Đơn đặt phòng ${lockedBooking.bookingCode} đã được thanh toán hoàn tất, không thể thanh toán lặp lại.`,
          );
        }
        if (
          lockedBooking.status === BookingStatus.CANCELLED ||
          lockedBooking.status === BookingStatus.REJECTED
        ) {
          throw new BadRequestException('Đơn đặt phòng đã bị hủy, không thể thanh toán lại.');
        }

        const existingPaidTx = await paymentRepo.findOne({
          where: {
            bookingId,
            status: In([
              PaymentTransactionStatus.PAID,
              PaymentTransactionStatus.PAID_REQUIRES_REVIEW,
            ]),
          },
        });
        if (existingPaidTx) {
          throw new ConflictException(
            `ORDER_ALREADY_PAID: Hệ thống ghi nhận giao dịch ${existingPaidTx.txnRef} của đơn ${lockedBooking.bookingCode} đã thanh toán thành công. Không cho phép thanh toán lần hai.`,
          );
        }

        const latestAttempt = await paymentRepo.findOne({
          where: { bookingId },
          order: { attemptNo: 'DESC' },
          lock: { mode: 'pessimistic_write' },
        });

        const now = new Date();

        // 1. Nếu có attempt đang PENDING và chưa hết hạn gateway: Reuse attempt hiện tại (cho phép khách quay lại trang thanh toán tiếp tục)!
        if (
          lockedBooking.status === BookingStatus.PAYMENT_PENDING &&
          latestAttempt &&
          latestAttempt.status === PaymentTransactionStatus.PENDING &&
          latestAttempt.gatewayExpireAt &&
          latestAttempt.gatewayExpireAt > now
        ) {
          this.logger.log(
            `[PaymentAttempt] Booking ${bookingId} tái sử dụng active attempt ${latestAttempt.txnRef} (còn hạn đến ${latestAttempt.gatewayExpireAt.toISOString()})`,
          );

          // Tái sử dụng hoặc gia hạn BookingHold row duy nhất
          const hold = await this.inventoryService.reuseOrReacquireHold(
            booking.id,
            manager,
          );

          // Tạo URL thanh toán VNPay tương ứng với txnRef hiện tại
          const vnpayUrlData = this.vnpayService.buildPaymentUrl({
            txnRef: latestAttempt.txnRef,
            amount: Number(booking.estimatedTotal),
            orderInfo: `Thanh toan don hang ${booking.bookingCode}`,
            ipAddr: clientIp,
            createDate: latestAttempt.createdAt,
          });

          return {
            type: 'ACTIVE_REUSED' as const,
            data: {
              bookingId: booking.id,
              bookingCode: booking.bookingCode,
              attemptNo: latestAttempt.attemptNo,
              txnRef: latestAttempt.txnRef,
              paymentUrl: vnpayUrlData.paymentUrl,
              paymentExpiresAt: latestAttempt.gatewayExpireAt.toISOString(),
              holdExpiresAt: hold.holdExpiresAt.toISOString(),
              reused: true,
            },
          };
        }

        // 2. Nếu latest attempt đang PENDING nhưng đã quá hạn gateway: Đánh dấu cần QueryDr
        if (
          latestAttempt &&
          latestAttempt.status === PaymentTransactionStatus.PENDING &&
          latestAttempt.gatewayExpireAt &&
          latestAttempt.gatewayExpireAt <= now
        ) {
          return {
            type: 'NEEDS_RECONCILIATION' as const,
            txnRef: latestAttempt.txnRef,
            createdAt: latestAttempt.createdAt,
          };
        }

        return { type: 'CAN_CREATE_NEW' as const };
      },
      { contextName: 'PaymentAttemptService.retryPayment.phaseA' },
    );

    if (phaseAResult.type === 'ACTIVE_REUSED') {
      return phaseAResult.data;
    }

    // PHASE B: Gọi VNPay QueryDr NGOÀI DB TRANSACTION (không giữ lock trong lúc chờ gateway HTTP I/O)
    if (phaseAResult.type === 'NEEDS_RECONCILIATION') {
      this.logger.log(
        `[PaymentAttempt] Latest attempt ${phaseAResult.txnRef} đã quá hạn gateway. Kiểm tra QueryDr ngoài DB lock...`,
      );

      try {
        const queryDrResult = await this.vnpayService.queryDr({
          txnRef: phaseAResult.txnRef,
          transactionDate: phaseAResult.createdAt,
          ipAddr: clientIp,
        });

        if (
          queryDrResult?.vnp_ResponseCode === '00' &&
          queryDrResult?.vnp_TransactionStatus === '00'
        ) {
          if (finalizePaymentFn) {
            await finalizePaymentFn(phaseAResult.txnRef, queryDrResult);
          } else {
            await this.paymentRepo.update(
              { txnRef: phaseAResult.txnRef },
              {
                status: PaymentTransactionStatus.PAID,
                paidAt: new Date(),
              },
            );
          }
          throw new BadRequestException(
            'Đơn hàng này vừa được xác nhận thanh toán thành công qua VNPay.',
          );
        }
      } catch (err: any) {
        if (err instanceof BadRequestException) throw err;
        this.logger.warn(
          `[PaymentAttempt] QueryDr kiểm tra thất bại: ${err.message}. Tiếp tục đánh dấu EXPIRED và tạo attempt mới.`,
        );
      }
    }

    // Chặn hành vi đứng ở checkout chờ hết giờ rồi lại mở lại thanh toán giữ phòng lặp đi lặp lại >= 3 lần!
    if (this.abuseGuardService) {
      await this.abuseGuardService.checkAndEnforceBeforeRetry(bookingId, userId);
    }

    // PHASE C: Short DB transaction - Đánh dấu EXPIRED lượt cũ, reacquire hold, khôi phục PAYMENT_PENDING và mở lượt thanh toán mới
    return await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const paymentRepo = manager.getRepository(PaymentTransaction);
        const bookingRepoTx = manager.getRepository(Booking);

        // Khóa booking row
        const currentBooking = await bookingRepoTx.findOne({
          where: { id: bookingId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!currentBooking) {
          throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
        }

        if (ALREADY_PAID_OR_POST_PAY_STATUSES.includes(currentBooking.status)) {
          throw new ConflictException(
            `ORDER_ALREADY_PAID: Đơn hàng ${currentBooking.bookingCode} đã được thanh toán thành công, không thể mở lượt thanh toán mới.`,
          );
        }
        if (
          currentBooking.status === BookingStatus.CANCELLED ||
          currentBooking.status === BookingStatus.REJECTED
        ) {
          throw new BadRequestException('Đơn đặt phòng đã bị hủy, không thể thanh toán lại.');
        }

        const existingPaidTx = await paymentRepo.findOne({
          where: {
            bookingId,
            status: In([
              PaymentTransactionStatus.PAID,
              PaymentTransactionStatus.PAID_REQUIRES_REVIEW,
            ]),
          },
        });
        if (existingPaidTx) {
          throw new ConflictException(
            `ORDER_ALREADY_PAID: Giao dịch ${existingPaidTx.txnRef} đã hoàn tất thanh toán trước đó.`,
          );
        }

        const latestAttempt = await paymentRepo.findOne({
          where: { bookingId },
          order: { attemptNo: 'DESC' },
          lock: { mode: 'pessimistic_write' },
        });

        // Nếu latest attempt vẫn PENDING -> Đánh dấu EXPIRED
        if (
          latestAttempt &&
          latestAttempt.status === PaymentTransactionStatus.PENDING
        ) {
          latestAttempt.status = PaymentTransactionStatus.EXPIRED;
          latestAttempt.expiredAt = new Date();
          await paymentRepo.save(latestAttempt);
        }

        // Tái sử dụng hoặc reacquire lại hold trên CÙNG 1 ROW (kiểm tra phòng trống FOR UPDATE, không insert duplicate hold)
        const hold = await this.inventoryService.reuseOrReacquireHold(
          currentBooking.id,
          manager,
        );

        // Nếu BookingPriceQuote trước đó bị chuyển sang EXPIRED khi hết hạn, kiểm tra & đặt giữ lại ngân sách khuyến mãi
        if (typeof manager.getRepository === 'function') {
          const quoteRepo = manager.getRepository(BookingPriceQuote);
          const campRepo = manager.getRepository(PromotionCampaign);
          if (quoteRepo && typeof quoteRepo.findOne === 'function') {
            const expiredQuote = await quoteRepo.findOne({
              where: { bookingId: currentBooking.id, status: 'EXPIRED' },
            });
            if (expiredQuote) {
              const orderLockedMoment = new Date(
                expiredQuote.confirmedAt || currentBooking.createdAt || 0,
              );
              if (campRepo && typeof campRepo.findOne === 'function') {
                for (const applied of expiredQuote.appliedCampaigns || []) {
                  const camp = await campRepo.findOne({
                    where: { id: applied.campaignId },
                    lock: { mode: 'pessimistic_write' },
                  });
                  const disc = Math.max(0, Math.round(Number(applied.discountAmount || 0)));
                  const isCancelledCampaign =
                    !camp ||
                    [
                      PromotionCampaignStatus.CANCELLED_BEFORE_START,
                      PromotionCampaignStatus.CANCELLED_WITH_REMEDIATION,
                      PromotionCampaignStatus.REJECTED,
                    ].includes(camp.status);
                  const submittedInTimeBeforeEnd = camp
                    ? wasOrderCreatedBeforeCampaignEnd(camp, orderLockedMoment)
                    : false;
                  const statusEligibleForLockedOrder =
                    camp &&
                    (camp.status === PromotionCampaignStatus.ACTIVE ||
                      (submittedInTimeBeforeEnd &&
                        [PromotionCampaignStatus.ENDED, PromotionCampaignStatus.PAUSED].includes(
                          camp.status,
                        )));

                  if (
                    isCancelledCampaign ||
                    !statusEligibleForLockedOrder ||
                    !hasRemainingCampaignBudget(camp!, disc)
                  ) {
                    throw new ConflictException(
                      'PROMO_EXPIRED_ON_RETRY: Chương trình khuyến mãi trên đơn hàng cũ đã bị thu hồi hoặc hết ngân sách khả dụng. Vui lòng tạo đơn đặt phòng mới theo bảng giá hiện hành.',
                    );
                  }
                  camp!.budgetReserved = Number(camp!.budgetReserved || 0) + disc;
                  camp!.redemptionsCount = Number(camp!.redemptionsCount || 0) + 1;
                  await campRepo.save(camp!);
                }
              }
              expiredQuote.status = 'CONFIRMED';
              expiredQuote.expiresAt = new Date(Date.now() + 20 * 60 * 1000);
              await quoteRepo.save(expiredQuote);
            }
          }
        }

        // Tạo attempt mới (chỉ khi latest attempt đã FAILED hoặc EXPIRED)
        const pastAttempts = await paymentRepo.count({
          where: { bookingId },
        });
        const newAttemptNo = pastAttempts + 1;
        const newTxnRef = `${currentBooking.bookingCode}-A${String(newAttemptNo).padStart(2, '0')}`;

        // Khôi phục trạng thái đơn hàng từ PAYMENT_EXPIRED hoặc PAYMENT_FAILED về PAYMENT_PENDING cho lượt thanh toán mới
        if (
          currentBooking.status === BookingStatus.PAYMENT_EXPIRED ||
          currentBooking.status === BookingStatus.PAYMENT_FAILED
        ) {
          const prevStatus = currentBooking.status;
          currentBooking.status = BookingStatus.PAYMENT_PENDING;
          await bookingRepoTx.save(currentBooking);

          if (typeof manager.getRepository === 'function') {
            const logRepo = manager.getRepository(BookingStatusLog);
            if (logRepo && typeof logRepo.save === 'function' && typeof logRepo.create === 'function') {
              await logRepo.save(
                logRepo.create({
                  bookingId: currentBooking.id,
                  oldStatus: prevStatus,
                  newStatus: BookingStatus.PAYMENT_PENDING,
                  changedBy: userId,
                  note: `Khách hàng mở lại lượt thanh toán mới (#${newTxnRef}) từ Lịch sử đặt phòng`,
                }),
              );
            }
          }
        }

        const vnpayUrlData = this.vnpayService.buildPaymentUrl({
          txnRef: newTxnRef,
          amount: Number(currentBooking.estimatedTotal),
          orderInfo: `Thanh toan lai don hang ${currentBooking.bookingCode}`,
          ipAddr: clientIp,
        });

        const newPayment = paymentRepo.create({
          bookingId: currentBooking.id,
          provider: 'VNPAY',
          attemptNo: newAttemptNo,
          txnRef: newTxnRef,
          amount: currentBooking.estimatedTotal,
          currency: 'VND',
          status: PaymentTransactionStatus.PENDING,
          gatewayExpireAt: vnpayUrlData.paymentCutoffAt,
        });
        await paymentRepo.save(newPayment);

        return {
          bookingId: currentBooking.id,
          bookingCode: currentBooking.bookingCode,
          attemptNo: newAttemptNo,
          txnRef: newTxnRef,
          paymentUrl: vnpayUrlData.paymentUrl,
          paymentExpiresAt: vnpayUrlData.paymentCutoffAt.toISOString(),
          holdExpiresAt: hold.holdExpiresAt.toISOString(),
          reused: false,
        };
      },
      { contextName: 'PaymentAttemptService.retryPayment.phaseC' },
    );
  }
}
