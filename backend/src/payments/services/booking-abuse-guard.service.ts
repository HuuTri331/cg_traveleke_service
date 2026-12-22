import {
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { Booking, BookingStatus } from '../../bookings/entities/booking.entity';
import { BookingStatusLog } from '../../bookings/entities/booking-status-log.entity';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../entities/payment-transaction.entity';
import { BookingPriceQuote } from '../../promotions/entities/booking-price-quote.entity';
import { PromotionCampaign } from '../../promotions/entities/promotion-campaign.entity';
import { InventoryService } from '../../inventory/inventory.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';

export const ACCOUNT_SUSPENDED_UNPAID_SPAM_CODE = 'ACCOUNT_SUSPENDED_UNPAID_SPAM';

export const ACCOUNT_SUSPENDED_UNPAID_SPAM_MESSAGE =
  'Bạn cố tình tạo nhiều đơn hàng nhưng không hề chịu thanh toán và chúng tôi xin tạm ngưng tài khoản của bạn trong 30 phút.';

export const AUTO_CANCEL_UNPAID_2H_TAG = '[AUTO_CANCEL_UNPAID_2H]';

/** Tối đa 4 đơn chưa thanh toán đang treo; gửi đơn thứ 5 (> 4 đơn) sẽ bị REJECTED toàn bộ & khóa 30 phút */
export const MAX_CONCURRENT_UNPAID_BOOKINGS = 4;

/** Lặp đi lặp lại 3 lần hành vi tạo đơn giữ phòng -> hết giờ không thanh toán -> bị hủy (hoặc 3 lần ngâm hết giờ trên cùng đơn) */
export const MAX_ABANDONED_HOLD_STRIKES = 3;

/** Thời gian cho phép thanh toán lại trước khi tự động đưa đơn chưa thanh toán về CANCELLED: 2 giờ (120 phút) */
export const UNPAID_ABANDON_CANCEL_MS = 2 * 60 * 60 * 1000;

/** Thời gian tạm ngưng tài khoản khi cố tình spam đơn không thanh toán: 30 phút */
export const SPAM_SUSPENSION_DURATION_MS = 30 * 60 * 1000;

export interface ActiveSuspensionInfo {
  suspended: true;
  userId: string;
  violationType: string;
  reason: string;
  suspendedAt: Date;
  suspendedUntil: Date;
  remainingSeconds: number;
  remainingMinutes: number;
}

@Injectable()
export class BookingAbuseGuardService implements OnModuleInit {
  private readonly logger = new Logger(BookingAbuseGuardService.name);
  private tableEnsured = false;

  /** Bộ nhớ đệm dự phòng cho môi trường Unit Test không khởi tạo bảng MySQL thật */
  private readonly memorySuspensions = new Map<
    string,
    {
      violationType: string;
      reason: string;
      suspendedAt: Date;
      suspendedUntil: Date;
    }
  >();

  constructor(
    @Optional() private readonly dataSource?: DataSource,
    @Optional() private readonly inventoryService?: InventoryService,
    @Optional() private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.ensureSuspensionTable();
  }

  async ensureSuspensionTable(): Promise<void> {
    if (this.tableEnsured) return;
    if (typeof this.dataSource?.query !== 'function') return;
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS customer_booking_suspensions (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          user_id BIGINT UNSIGNED NOT NULL,
          violation_type VARCHAR(64) NOT NULL,
          reason VARCHAR(500) NOT NULL,
          suspended_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          suspended_until DATETIME NOT NULL,
          revoked_at DATETIME NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_cbs_user_until (user_id, suspended_until),
          INDEX idx_cbs_user_suspended_at (user_id, suspended_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      this.tableEnsured = true;
    } catch (err: any) {
      this.logger.warn(
        `[BookingAbuseGuard] Không thể khởi tạo bảng customer_booking_suspensions: ${err?.message || err}`,
      );
    }
  }

  /**
   * Tạo ngoại lệ chuẩn 401 kèm cờ forceLogout để Frontend đá người dùng văng ra khỏi Login ngay lập tức
   */
  buildSuspendedException(suspendedUntil: Date): UnauthorizedException {
    const remainingMs = Math.max(0, suspendedUntil.getTime() - Date.now());
    const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
    return new UnauthorizedException({
      statusCode: 401,
      code: ACCOUNT_SUSPENDED_UNPAID_SPAM_CODE,
      forceLogout: true,
      locked: true,
      accountSuspended: true,
      suspendedUntil: suspendedUntil.toISOString(),
      lockedUntil: suspendedUntil.getTime(),
      remainingMinutes,
      message: ACCOUNT_SUSPENDED_UNPAID_SPAM_MESSAGE,
    });
  }

  /**
   * Kiểm tra xem tài khoản khách hàng có đang trong thời gian tạm ngưng 30 phút hay không
   */
  async getActiveSuspension(
    userId: string,
    runner?: { query?: (sql: string, params?: any[]) => Promise<any> },
  ): Promise<ActiveSuspensionInfo | null> {
    if (!userId) return null;
    const now = new Date();

    const mem = this.memorySuspensions.get(String(userId));
    if (mem) {
      if (mem.suspendedUntil.getTime() > now.getTime()) {
        const remainingMs = mem.suspendedUntil.getTime() - now.getTime();
        return {
          suspended: true,
          userId: String(userId),
          violationType: mem.violationType,
          reason: mem.reason,
          suspendedAt: mem.suspendedAt,
          suspendedUntil: mem.suspendedUntil,
          remainingSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
          remainingMinutes: Math.max(1, Math.ceil(remainingMs / 60_000)),
        };
      }
    }

    const dbRunner = runner || this.dataSource;
    if (typeof dbRunner?.query !== 'function') {
      return null;
    }

    await this.ensureSuspensionTable();
    try {
      const rows = await dbRunner.query(
        `SELECT violation_type AS violationType,
                reason,
                suspended_at AS suspendedAt,
                suspended_until AS suspendedUntil
         FROM customer_booking_suspensions
         WHERE user_id = ?
           AND revoked_at IS NULL
           AND suspended_until > ?
         ORDER BY suspended_until DESC
         LIMIT 1`,
        [userId, now],
      );
      if (Array.isArray(rows) && rows.length > 0 && rows[0]?.suspendedUntil) {
        const until = new Date(rows[0].suspendedUntil);
        if (until.getTime() > now.getTime()) {
          const suspendedAt = rows[0].suspendedAt ? new Date(rows[0].suspendedAt) : now;
          const remainingMs = until.getTime() - now.getTime();
          return {
            suspended: true,
            userId: String(userId),
            violationType: String(rows[0].violationType || 'UNPAID_SPAM'),
            reason: String(rows[0].reason || ACCOUNT_SUSPENDED_UNPAID_SPAM_MESSAGE),
            suspendedAt,
            suspendedUntil: until,
            remainingSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
            remainingMinutes: Math.max(1, Math.ceil(remainingMs / 60_000)),
          };
        }
      }
    } catch {
      // Bỏ qua nếu môi trường mock test không có bảng
    }

    return null;
  }

  /**
   * Chặn ngay lập tức nếu user đang bị tạm ngưng 30 phút
   */
  async assertUserNotSuspended(
    userId: string,
    runner?: { query?: (sql: string, params?: any[]) => Promise<any> },
  ): Promise<void> {
    const active = await this.getActiveSuspension(userId, runner);
    if (active) {
      throw this.buildSuspendedException(active.suspendedUntil);
    }
  }

  /**
   * Lấy mốc thời gian kết thúc/bắt đầu của lần xử phạt gần nhất (để sau khi hết 30 phút tạm ngưng,
   * các đơn cũ trước lần phạt đó đã bị REJECTED không làm khóa oan lại ngay ở đơn đầu tiên).
   */
  async getLastSuspensionAt(
    userId: string,
    runner?: { query?: (sql: string, params?: any[]) => Promise<any> },
  ): Promise<Date | null> {
    let latest: Date | null = null;
    const mem = this.memorySuspensions.get(String(userId));
    if (mem?.suspendedAt) {
      latest = mem.suspendedAt;
    }

    const dbRunner = runner || this.dataSource;
    if (typeof dbRunner?.query === 'function') {
      await this.ensureSuspensionTable();
      try {
        const rows = await dbRunner.query(
          `SELECT MAX(suspended_at) AS lastSuspendedAt
           FROM customer_booking_suspensions
           WHERE user_id = ?`,
          [userId],
        );
        if (Array.isArray(rows) && rows[0]?.lastSuspendedAt) {
          const dbDate = new Date(rows[0].lastSuspendedAt);
          if (!Number.isNaN(dbDate.getTime()) && (!latest || dbDate > latest)) {
            latest = dbDate;
          }
        }
      } catch {
        // ignore in mock test
      }
    }
    return latest;
  }

  /**
   * Kiểm tra trước khi cho phép tạo Checkout Session mới:
   * 1) Vụ 1: Khách gửi liên tiếp > 4 đơn chưa chịu thanh toán (đã có >= 4 đơn PAYMENT_PENDING / PAYMENT_EXPIRED / PAYMENT_FAILED, đang gửi đơn thứ 5)
   *    -> Chuyển toàn bộ sang REJECTED, giải phóng BookingHold, khóa 30 phút & đá khỏi Login!
   * 2) Vụ 2: Khách cố tình lặp lại 3 lần tạo đơn đứng ở checkout chờ hết giờ -> không thanh toán lại -> bị hủy (CANCELLED)
   *    -> Chuyển toàn bộ sang REJECTED, giải phóng BookingHold, khóa 30 phút & đá khỏi Login!
   */
  async checkAndEnforceBeforeCheckout(userId: string): Promise<void> {
    if (!userId) return;

    // 1. Đang trong 30 phút tạm ngưng -> Đá ra ngay
    await this.assertUserNotSuspended(userId);

    if (!this.dataSource || typeof this.dataSource.getRepository !== 'function') {
      return;
    }

    const bookingRepo = this.dataSource.getRepository(Booking);
    if (!bookingRepo || typeof bookingRepo.find !== 'function') {
      return;
    }

    const lastPenaltyAt = await this.getLastSuspensionAt(userId);

    // 2. Đếm số đơn đang treo chưa thanh toán hiện tại của user (loại trừ các đơn khách đã chủ động gửi yêu cầu hủy đang chờ lễ tân xác nhận)
    let openUnpaidBookings = await bookingRepo.find({
      where: {
        userId: String(userId),
        status: In([
          BookingStatus.PAYMENT_PENDING,
          BookingStatus.PAYMENT_EXPIRED,
          BookingStatus.PAYMENT_FAILED,
        ]),
      },
      order: { createdAt: 'DESC' },
    });

    if (openUnpaidBookings.length > 0 && typeof this.dataSource?.query === 'function') {
      try {
        const openIds = openUnpaidBookings.map((b) => String(b.id));
        const ph = openIds.map(() => '?').join(',');
        const pendingCancelRows = await this.dataSource.query(
          `SELECT DISTINCT booking_id AS bookingId
           FROM booking_cancellation_requests
           WHERE booking_id IN (${ph}) AND status = 'PENDING'`,
          openIds,
        );
        if (Array.isArray(pendingCancelRows) && pendingCancelRows.length > 0) {
          const pendingCancelIdSet = new Set(
            pendingCancelRows.map((r: any) => String(r.bookingId)),
          );
          openUnpaidBookings = openUnpaidBookings.filter(
            (b) => !pendingCancelIdSet.has(String(b.id)),
          );
        }
      } catch {}
    }

    // VỤ 1: Đã có từ 4 đơn chưa thanh toán trở lên và tiếp tục gửi thêm đơn mới (> 4 đơn chưa chịu thanh toán)
    if (openUnpaidBookings.length >= MAX_CONCURRENT_UNPAID_BOOKINGS) {
      const suspendedUntil = await this.enforceSpamSuspensionAndRejectOrders(
        String(userId),
        'UNPAID_ORDER_FLOOD_GT_4',
        `Khách hàng gửi liên tiếp trên ${MAX_CONCURRENT_UNPAID_BOOKINGS} đơn đặt phòng mà không hoàn tất thanh toán -> Tự động REJECTED và tạm ngưng tài khoản 30 phút`,
      );
      throw this.buildSuspendedException(suspendedUntil);
    }

    // VỤ 2: Kiểm tra số lần bỏ đơn hết hạn -> bị hủy (CANCELLED do không thanh toán) kể từ sau lần phạt gần nhất (trong vòng 24 giờ gần nhất)
    const windowStart = lastPenaltyAt
      ? new Date(Math.max(lastPenaltyAt.getTime(), Date.now() - 24 * 60 * 60 * 1000))
      : new Date(Date.now() - 24 * 60 * 60 * 1000);

    const abandonedCancelledIds = await this.findUnpaidAbandonedCancelledBookingIds(
      String(userId),
      windowStart,
    );

    if (abandonedCancelledIds.length >= MAX_ABANDONED_HOLD_STRIKES) {
      const suspendedUntil = await this.enforceSpamSuspensionAndRejectOrders(
        String(userId),
        'REPEATED_CHECKOUT_ABANDON_3X',
        `Khách hàng lặp lại ${abandonedCancelledIds.length} lần tạo đơn giữ phòng nhưng không thanh toán để đơn hết hạn/hủy -> Tự động REJECTED và tạm ngưng tài khoản 30 phút`,
        abandonedCancelledIds,
      );
      throw this.buildSuspendedException(suspendedUntil);
    }
  }

  /**
   * Kiểm tra khi khách bấm "Thanh toán lại" (Retry Payment) trên một đơn đã hết hạn:
   * Nếu khách cố tình đứng tại trang thanh toán chờ hết giờ 20p rồi lại bấm "Thanh toán lại" để giam phòng tiếp
   * lặp đi lặp lại đủ 3 lần không chịu thanh toán -> REJECTED ngay lập tức + Khóa 30 phút + Đá văng khỏi Login!
   */
  async checkAndEnforceBeforeRetry(bookingId: string, userId: string): Promise<void> {
    if (!userId) return;
    await this.assertUserNotSuspended(userId);

    if (!this.dataSource || typeof this.dataSource.getRepository !== 'function') {
      return;
    }

    const paymentRepo = this.dataSource.getRepository(PaymentTransaction);
    if (!paymentRepo || typeof paymentRepo.count !== 'function') {
      return;
    }

    const expiredOrFailedCount = await paymentRepo.count({
      where: {
        bookingId: String(bookingId),
        status: In([PaymentTransactionStatus.EXPIRED, PaymentTransactionStatus.FAILED]),
      },
    });

    if (expiredOrFailedCount >= MAX_ABANDONED_HOLD_STRIKES) {
      const suspendedUntil = await this.enforceSpamSuspensionAndRejectOrders(
        String(userId),
        'REPEATED_RETRY_HOLD_HOARDING_3X',
        `Khách hàng lặp lại ${expiredOrFailedCount} lần giữ phòng tại trang thanh toán cho tới hết giờ nhưng không thanh toán -> Tự động REJECTED và tạm ngưng tài khoản 30 phút`,
        [String(bookingId)],
      );
      throw this.buildSuspendedException(suspendedUntil);
    }
  }

  /**
   * Được gọi từ Background Worker ngay khi:
   * - Một lượt giữ phòng hết hạn 20 phút đã là lượt thứ 3 liên tiếp không trả tiền trên cùng đơn (attemptNo >= 3), HOẶC
   * - Một đơn chưa thanh toán quá 2 tiếng bị tự động hủy sang CANCELLED, làm tổng số lần bỏ đơn không thanh toán chạm ngưỡng 3 lần!
   * Nếu chạm ngưỡng -> Chuyển toàn bộ các đơn vi phạm sang REJECTED, khóa 30 phút, thu hồi phiên và bắn Socket đá khách khỏi Login tức thì!
   */
  async evaluatePostAbandonmentStrike(
    userId: string,
    triggerBookingId: string,
    triggerType: 'THIRD_EXPIRED_ATTEMPT_ON_BOOKING' | 'TWO_HOUR_UNPAID_AUTO_CANCELLED',
  ): Promise<{ penalized: boolean; suspendedUntil?: Date }> {
    if (!userId) return { penalized: false };

    if (triggerType === 'THIRD_EXPIRED_ATTEMPT_ON_BOOKING') {
      const suspendedUntil = await this.enforceSpamSuspensionAndRejectOrders(
        String(userId),
        'REPEATED_RETRY_HOLD_HOARDING_3X',
        'Khách hàng lặp lại 3 lần giữ phòng hết giờ tại trang thanh toán mà không thanh toán -> Tự động REJECTED và tạm ngưng tài khoản 30 phút',
        [String(triggerBookingId)],
      );
      return { penalized: true, suspendedUntil };
    }

    const lastPenaltyAt = await this.getLastSuspensionAt(userId);
    const windowStart = lastPenaltyAt
      ? new Date(Math.max(lastPenaltyAt.getTime(), Date.now() - 24 * 60 * 60 * 1000))
      : new Date(Date.now() - 24 * 60 * 60 * 1000);

    const abandonedCancelledIds = await this.findUnpaidAbandonedCancelledBookingIds(
      String(userId),
      windowStart,
    );

    if (abandonedCancelledIds.length >= MAX_ABANDONED_HOLD_STRIKES) {
      const suspendedUntil = await this.enforceSpamSuspensionAndRejectOrders(
        String(userId),
        'REPEATED_CHECKOUT_ABANDON_3X',
        `Khách hàng lặp lại ${abandonedCancelledIds.length} lần tạo đơn giữ phòng để hết giờ rồi bị hủy không thanh toán -> Tự động REJECTED toàn bộ và tạm ngưng tài khoản 30 phút`,
        abandonedCancelledIds,
      );
      return { penalized: true, suspendedUntil };
    }

    return { penalized: false };
  }

  /**
   * Tìm danh sách các đơn hàng của user đã bị chuyển sang CANCELLED do ngâm không thanh toán
   * (không có bất kỳ giao dịch PAID / REFUND_PENDING / REFUNDED nào) trong cửa sổ theo dõi
   */
  private async findUnpaidAbandonedCancelledBookingIds(
    userId: string,
    since: Date,
  ): Promise<string[]> {
    if (typeof this.dataSource?.query === 'function') {
      try {
        const rows = await this.dataSource.query(
          `SELECT b.id
           FROM bookings b
           WHERE b.user_id = ?
             AND (b.booking_source = 'WEBSITE' OR b.booking_source IS NULL)
             AND b.status = 'CANCELLED'
             AND COALESCE(b.cancelled_at, b.updated_at, b.created_at) > ?
             AND NOT EXISTS (
               SELECT 1 FROM payment_transactions pt
               WHERE pt.booking_id = b.id
                 AND pt.status IN ('PAID', 'PAID_REQUIRES_REVIEW', 'REFUND_PENDING', 'REFUNDED')
             )
             AND NOT EXISTS (
               SELECT 1 FROM booking_cancellation_requests bcr
               WHERE bcr.booking_id = b.id
                 AND bcr.status IN ('PENDING', 'APPROVED')
             )
           ORDER BY b.id DESC
           LIMIT 10`,
          [userId, since],
        );
        if (Array.isArray(rows)) {
          return rows.map((r: any) => String(r.id));
        }
      } catch {
        // Fallback sang repository bên dưới nếu mock không hỗ trợ SQL phức tạp
      }
    }

    if (typeof this.dataSource?.getRepository === 'function') {
      const bookingRepo = this.dataSource.getRepository(Booking);
      if (bookingRepo && typeof bookingRepo.find === 'function') {
        const list = await bookingRepo.find({
          where: {
            userId: String(userId),
            status: BookingStatus.CANCELLED,
          },
        });
        return (list || [])
          .filter((b) => {
            if (b.bookingSource && b.bookingSource !== 'WEBSITE') return false;
            const ts = b.cancelledAt || b.updatedAt || b.createdAt;
            return !ts || new Date(ts).getTime() > since.getTime();
          })
          .map((b) => String(b.id));
      }
    }

    return [];
  }

  /**
   * Thực thi trọn gói hình phạt chống phá đám / spam đơn:
   * 1. Chuyển toàn bộ các đơn chưa thanh toán (PAYMENT_PENDING / PAYMENT_EXPIRED / PAYMENT_FAILED)
   *    và các đơn hủy do ngâm không thanh toán trong đợt vi phạm của user sang REJECTED.
   * 2. Giải phóng toàn bộ BookingHold (HELD -> RELEASED) để trả lại phòng trống ngay cho khách sạn.
   * 3. Hoàn trả ngân sách khuyến mãi tạm giữ (budgetReserved) nếu có.
   * 4. Khóa tạm ngưng tài khoản trong 30 phút.
   * 5. Thu hồi toàn bộ Refresh Tokens đang ACTIVE & bắn sự kiện WebSocket cưỡng bức đăng xuất ngay lập tức.
   */
  async enforceSpamSuspensionAndRejectOrders(
    userId: string,
    violationType: string,
    auditNote: string,
    extraTargetBookingIds: string[] = [],
  ): Promise<Date> {
    const now = new Date();
    const suspendedUntil = new Date(now.getTime() + SPAM_SUSPENSION_DURATION_MS);

    this.memorySuspensions.set(String(userId), {
      violationType,
      reason: ACCOUNT_SUSPENDED_UNPAID_SPAM_MESSAGE,
      suspendedAt: now,
      suspendedUntil,
    });

    await this.ensureSuspensionTable();

    const rejectedEvents: Array<{
      id: string;
      bookingCode: string;
      hotelId: string;
      oldStatus: string;
    }> = [];
    const releasedHotels = new Set<string>();

    const executeInTx = async (manager: EntityManager) => {
      const bookingRepo =
        typeof manager.getRepository === 'function' ? manager.getRepository(Booking) : null;
      const paymentRepo =
        typeof manager.getRepository === 'function'
          ? manager.getRepository(PaymentTransaction)
          : null;
      const logRepo =
        typeof manager.getRepository === 'function'
          ? manager.getRepository(BookingStatusLog)
          : null;

      if (bookingRepo && typeof bookingRepo.find === 'function') {
        const openUnpaid = await bookingRepo.find({
          where: {
            userId: String(userId),
            status: In([
              BookingStatus.PAYMENT_PENDING,
              BookingStatus.PAYMENT_EXPIRED,
              BookingStatus.PAYMENT_FAILED,
            ]),
          },
        });

        let extraBookings: Booking[] = [];
        if (extraTargetBookingIds.length > 0) {
          extraBookings = await bookingRepo.find({
            where: {
              id: In(extraTargetBookingIds),
              userId: String(userId),
            },
          });
        }

        const mergedMap = new Map<string, Booking>();
        for (const b of [...openUnpaid, ...extraBookings]) {
          mergedMap.set(String(b.id), b);
        }

        for (const target of mergedMap.values()) {
          // Bảo vệ tuyệt đối: Không bao giờ đụng vào đơn đã thanh toán thật!
          if (
            ![
              BookingStatus.PAYMENT_PENDING,
              BookingStatus.PAYMENT_EXPIRED,
              BookingStatus.PAYMENT_FAILED,
              BookingStatus.CANCELLED,
            ].includes(target.status)
          ) {
            continue;
          }

          if (paymentRepo && typeof paymentRepo.findOne === 'function') {
            const paidTx = await paymentRepo.findOne({
              where: {
                bookingId: target.id,
                status: In([
                  PaymentTransactionStatus.PAID,
                  PaymentTransactionStatus.PAID_REQUIRES_REVIEW,
                  PaymentTransactionStatus.REFUND_PENDING,
                  PaymentTransactionStatus.REFUNDED,
                ]),
              },
            });
            if (paidTx) continue;
          }

          // Giải phóng BookingHold để trả phòng về trống ngay lập tức
          if (this.inventoryService && typeof this.inventoryService.releaseHold === 'function') {
            await this.inventoryService
              .releaseHold(target.id, auditNote, manager)
              .catch(() => null);
          }

          // Đánh dấu mọi PaymentTransaction đang PENDING sang EXPIRED
          if (paymentRepo && typeof paymentRepo.find === 'function') {
            const pendingTxs = await paymentRepo.find({
              where: { bookingId: target.id, status: PaymentTransactionStatus.PENDING },
            });
            for (const ptx of pendingTxs || []) {
              ptx.status = PaymentTransactionStatus.EXPIRED;
              ptx.expiredAt = now;
              await paymentRepo.save(ptx);
            }
          }

          // Giải phóng ngân sách khuyến mãi đã giữ chỗ nếu có
          try {
            const quoteRepo = manager.getRepository(BookingPriceQuote);
            const campRepo = manager.getRepository(PromotionCampaign);
            if (quoteRepo && typeof quoteRepo.findOne === 'function') {
              const activeQuote = await quoteRepo.findOne({
                where: { bookingId: target.id, status: 'CONFIRMED' },
              });
              if (activeQuote) {
                activeQuote.status = 'EXPIRED';
                await quoteRepo.save(activeQuote);
                if (campRepo && typeof campRepo.findOne === 'function') {
                  for (const applied of activeQuote.appliedCampaigns || []) {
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
              }
            }
          } catch {
            // ignore optional promo release error
          }

          const oldStatus = target.status;
          if (oldStatus !== BookingStatus.REJECTED) {
            target.status = BookingStatus.REJECTED;
            target.rejectedAt = now;
            await bookingRepo.save(target);

            if (logRepo && typeof logRepo.save === 'function' && typeof logRepo.create === 'function') {
              await logRepo.save(
                logRepo.create({
                  bookingId: target.id,
                  oldStatus,
                  newStatus: BookingStatus.REJECTED,
                  changedBy: null,
                  actorType: 'SYSTEM',
                  note: auditNote,
                }),
              );
            }

            rejectedEvents.push({
              id: String(target.id),
              bookingCode: String(target.bookingCode || target.id),
              hotelId: String(target.hotelId || ''),
              oldStatus,
            });
            if (target.hotelId) {
              releasedHotels.add(String(target.hotelId));
            }
          }
        }
      }

      if (typeof manager.query === 'function') {
        await manager
          .query(
            `INSERT INTO customer_booking_suspensions (user_id, violation_type, reason, suspended_at, suspended_until)
             VALUES (?, ?, ?, ?, ?)`,
            [userId, violationType, ACCOUNT_SUSPENDED_UNPAID_SPAM_MESSAGE, now, suspendedUntil],
          )
          .catch(() => null);

        // Thu hồi toàn bộ phiên đăng nhập (Refresh Tokens) đang ACTIVE của khách hàng này
        await manager
          .query(
            `UPDATE refresh_tokens
             SET status = 'REVOKED', revoked_at = ?
             WHERE user_id = ? AND status = 'ACTIVE'`,
            [now, userId],
          )
          .catch(() => null);
      }
    };

    if (typeof this.dataSource?.transaction === 'function') {
      await this.dataSource.transaction(executeInTx);
    } else if (this.dataSource?.manager) {
      await executeInTx(this.dataSource.manager);
    }

    this.logger.warn(
      `⛔ [BookingAbuseGuard] User #${userId} bị tạm ngưng 30 phút đến ${suspendedUntil.toISOString()} (${violationType}). Đã REJECTED ${rejectedEvents.length} đơn chưa thanh toán.`,
    );

    // Phát Realtime cập nhật trạng thái đơn sang REJECTED & đá người dùng văng ra khỏi Login ngay lập tức
    if (this.realtimeGateway) {
      for (const ev of rejectedEvents) {
        if (ev.hotelId) {
          this.realtimeGateway.emitBookingStatusChanged({
            id: ev.id,
            bookingCode: ev.bookingCode,
            hotelId: ev.hotelId,
            userId: String(userId),
            oldStatus: ev.oldStatus,
            newStatus: BookingStatus.REJECTED,
            changedAt: now.toISOString(),
            note: auditNote,
          });
        }
      }
      for (const hid of releasedHotels) {
        this.realtimeGateway.emitInventoryUpdated({ roomId: 'ALL', hotelId: hid });
      }

      if (typeof (this.realtimeGateway as any).emitAccountSuspended === 'function') {
        (this.realtimeGateway as any).emitAccountSuspended({
          userId: String(userId),
          code: ACCOUNT_SUSPENDED_UNPAID_SPAM_CODE,
          message: ACCOUNT_SUSPENDED_UNPAID_SPAM_MESSAGE,
          suspendedUntil: suspendedUntil.toISOString(),
          remainingMinutes: 30,
        });
      }
      const disconnectTimer = setTimeout(() => {
        this.realtimeGateway?.disconnectUserSockets(String(userId));
      }, 250);
      disconnectTimer.unref?.();
    }

    return suspendedUntil;
  }
}
