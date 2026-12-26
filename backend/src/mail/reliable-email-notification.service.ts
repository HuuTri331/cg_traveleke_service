import { Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingRoom } from '../bookings/entities/booking-room.entity';
import { PaymentTransaction } from '../payments/entities/payment-transaction.entity';
import { BookingPriceQuote } from '../promotions/entities/booking-price-quote.entity';
import { Room } from '../rooms/entities/room.entity';
import { BookingServiceSnapshot } from '../services/entities/booking-service-snapshot.entity';
import { InvalidMailboxDeliveryError, MailService } from './mail.service';

export type ReliableEmailKind =
  | 'BOOKING_PAID_SUCCESS'
  | 'BOOKING_CONFIRMED_BY_STAFF'
  | 'BOOKING_PAYMENT_EXPIRED'
  | 'BOOKING_CANCELLED_UNPAID'
  | 'BOOKING_CANCELLED_REFUNDED'
  | 'INSTAY_SERVICE_PAID_SUCCESS'
  | 'INSTAY_SERVICE_READY'
  | 'INSTAY_SERVICE_REFUNDED'
  | 'PREBOOKED_BUNDLED_SERVICE_READY'
  | 'EXTRA_GUEST_INVOICE_ISSUED'
  | 'EXTRA_GUEST_INVOICE_PAID';

export type ReliableEmailStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'SENT'
  | 'PERMANENT_FAILED';

export interface ReliableEmailDispatchRecord {
  id: string;
  dispatchKey: string;
  notificationKind: ReliableEmailKind;
  recipientEmail: string;
  bookingId: string | null;
  referenceCode: string | null;
  payload: Record<string, any>;
  status: ReliableEmailStatus;
  attemptCount: number;
  lastError: string | null;
  nextRetryAt: string;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * SỔ TRẠNG THÁI & WORKER GỬI LẠI GMAIL CHỐNG RỚT MẠNG / MẤT ĐIỆN (`email_notification_dispatches`)
 *
 * - Tách riêng hoàn toàn khỏi luồng nghiệp vụ thanh toán & hủy đơn.
 * - Quy tắc cốt lõi:
 *   1) Mỗi thông báo Gmail có 1 `dispatchKey` duy nhất (VD: `BOOKING_PAID:booking:701`).
 *   2) Trước khi gửi qua SMTP, bản ghi được lưu bền vững ở trạng thái `PENDING`.
 *      Nếu lúc đó mạng chập chờn, mất mạng hoặc sập điện, bản ghi vẫn còn ở trạng thái `PENDING` (`sent_at IS NULL`).
 *   3) Khi mạng/điện ổn định trở lại, Worker định kỳ (`sweepAndRetryUnsentEmails`) quét các bản ghi `PENDING`
 *      chưa được gửi để thực hiện gửi lại tới Gmail khách hàng.
 *   4) Ngay khi gửi thành công (`delivered === true`), bản ghi được đóng dấu `status = 'SENT'` và `sent_at = NOW()`.
 *      Mọi lần gọi hoặc quét về sau gặp `status === 'SENT'` đều BỎ QUA TUYỆT ĐỐI — không bao giờ gửi trùng lần 2!
 */
@Injectable()
export class ReliableEmailNotificationService {
  private readonly logger = new Logger(ReliableEmailNotificationService.name);
  private tableEnsured = false;
  private memorySeq = 1;
  private readonly memoryDispatches = new Map<string, ReliableEmailDispatchRecord>();

  constructor(
    private readonly mailService: MailService,
    @Optional()
    private readonly dataSource?: DataSource,
  ) {}

  private hasSqlQuery(): boolean {
    return typeof this.dataSource?.query === 'function';
  }

  async ensureTable(): Promise<boolean> {
    if (this.tableEnsured) return true;
    if (!this.hasSqlQuery()) return false;
    try {
      await this.dataSource!.query(`
        CREATE TABLE IF NOT EXISTS email_notification_dispatches (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          dispatch_key VARCHAR(180) NOT NULL,
          notification_kind VARCHAR(64) NOT NULL,
          recipient_email VARCHAR(200) NOT NULL,
          booking_id VARCHAR(64) NULL,
          reference_code VARCHAR(100) NULL,
          payload_json LONGTEXT NOT NULL,
          status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
          attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
          last_error TEXT NULL,
          next_retry_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          sent_at DATETIME NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_email_dispatch_key (dispatch_key),
          KEY idx_email_dispatch_pending (status, next_retry_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      this.tableEnsured = true;
      return true;
    } catch {
      return false;
    }
  }

  private mapRow(row: Record<string, any>): ReliableEmailDispatchRecord {
    let parsedPayload: Record<string, any> = {};
    const rawPayload = row.payload ?? row.payloadJson ?? row.payload_json;
    if (rawPayload && typeof rawPayload === 'object') {
      parsedPayload = rawPayload as Record<string, any>;
    } else if (typeof rawPayload === 'string' && rawPayload.trim()) {
      try {
        parsedPayload = JSON.parse(rawPayload);
      } catch {
        parsedPayload = {};
      }
    }
    return {
      id: String(row.id),
      dispatchKey: String(row.dispatchKey ?? row.dispatch_key),
      notificationKind: String(
        row.notificationKind ?? row.notification_kind,
      ) as ReliableEmailKind,
      recipientEmail: String(row.recipientEmail ?? row.recipient_email),
      bookingId:
        row.bookingId !== undefined && row.bookingId !== null
          ? String(row.bookingId)
          : row.booking_id !== undefined && row.booking_id !== null
            ? String(row.booking_id)
            : null,
      referenceCode: row.referenceCode ?? row.reference_code ?? null,
      payload: parsedPayload,
      status: String(row.status || 'PENDING') as ReliableEmailStatus,
      attemptCount: Number(row.attemptCount ?? row.attempt_count ?? 0),
      lastError: row.lastError ?? row.last_error ?? null,
      nextRetryAt: new Date(
        row.nextRetryAt ?? row.next_retry_at ?? new Date(),
      ).toISOString(),
      sentAt:
        row.sentAt || row.sent_at
          ? new Date(row.sentAt ?? row.sent_at).toISOString()
          : null,
      createdAt: new Date(
        row.createdAt ?? row.created_at ?? new Date(),
      ).toISOString(),
      updatedAt: new Date(
        row.updatedAt ?? row.updated_at ?? new Date(),
      ).toISOString(),
    };
  }

  async getDispatchByKey(
    dispatchKey: string,
  ): Promise<ReliableEmailDispatchRecord | null> {
    if (this.memoryDispatches.has(dispatchKey)) {
      return this.mapRow(this.memoryDispatches.get(dispatchKey)!);
    }
    const sqlReady = await this.ensureTable();
    if (!sqlReady) return null;
    const rows = await this.dataSource!
      .query(
        `SELECT * FROM email_notification_dispatches WHERE dispatch_key = ? LIMIT 1`,
        [dispatchKey],
      )
      .catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return this.mapRow(rows[0]);
  }

  private async upsertPendingIfNotExists(params: {
    dispatchKey: string;
    notificationKind: ReliableEmailKind;
    recipientEmail: string;
    bookingId?: string | null;
    referenceCode?: string | null;
    payload: Record<string, any>;
  }): Promise<ReliableEmailDispatchRecord> {
    const existing = await this.getDispatchByKey(params.dispatchKey);
    if (existing) {
      // Nếu chưa gửi thành công (PENDING) và có payload hóa đơn mới nhất thì cập nhật payload mới nhất trước khi gửi
      if (existing.status === 'PENDING') {
        existing.payload = params.payload;
        existing.recipientEmail = params.recipientEmail;
        await this.persistState(existing);
      }
      return existing;
    }

    const now = new Date();
    const sqlReady = await this.ensureTable();
    if (sqlReady) {
      try {
        await this.dataSource!.query(
          `INSERT INTO email_notification_dispatches (
             dispatch_key, notification_kind, recipient_email,
             booking_id, reference_code, payload_json,
             status, attempt_count, next_retry_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?)
           ON DUPLICATE KEY UPDATE id = id`,
          [
            params.dispatchKey,
            params.notificationKind,
            params.recipientEmail,
            params.bookingId ? String(params.bookingId) : null,
            params.referenceCode || null,
            JSON.stringify(params.payload || {}),
            now,
          ],
        );
        const loaded = await this.getDispatchByKey(params.dispatchKey);
        if (loaded) return loaded;
      } catch {}
    }

    const memRec: ReliableEmailDispatchRecord = {
      id: String(this.memorySeq++),
      dispatchKey: params.dispatchKey,
      notificationKind: params.notificationKind,
      recipientEmail: params.recipientEmail,
      bookingId: params.bookingId ? String(params.bookingId) : null,
      referenceCode: params.referenceCode || null,
      payload: params.payload || {},
      status: 'PENDING',
      attemptCount: 0,
      lastError: null,
      nextRetryAt: now.toISOString(),
      sentAt: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    this.memoryDispatches.set(params.dispatchKey, memRec);
    return memRec;
  }

  private async persistState(rec: ReliableEmailDispatchRecord): Promise<void> {
    rec.updatedAt = new Date().toISOString();
    const sqlReady = await this.ensureTable();
    if (sqlReady && !this.memoryDispatches.has(rec.dispatchKey)) {
      await this.dataSource!
        .query(
          `UPDATE email_notification_dispatches
           SET recipient_email = ?,
               payload_json = ?,
               status = ?,
               attempt_count = ?,
               last_error = ?,
               next_retry_at = ?,
               sent_at = ?
           WHERE dispatch_key = ?`,
          [
            rec.recipientEmail,
            JSON.stringify(rec.payload || {}),
            rec.status,
            rec.attemptCount,
            rec.lastError,
            new Date(rec.nextRetryAt),
            rec.sentAt ? new Date(rec.sentAt) : null,
            rec.dispatchKey,
          ],
        )
        .catch(() => null);
      return;
    }
    this.memoryDispatches.set(rec.dispatchKey, { ...rec });
  }

  private async invokeMailerForKind(
    kind: ReliableEmailKind,
    to: string,
    payload: Record<string, any>,
  ): Promise<boolean> {
    switch (kind) {
      case 'BOOKING_PAID_SUCCESS':
        return await this.mailService.sendPaymentSuccessEmail(to, payload as any);
      case 'BOOKING_CONFIRMED_BY_STAFF':
        return await this.mailService.sendBookingConfirmedEmail(to, payload as any);
      case 'BOOKING_PAYMENT_EXPIRED':
        return await this.mailService.sendPaymentExpiredEmail(to, payload as any);
      case 'BOOKING_CANCELLED_UNPAID':
        return await this.mailService.sendUnpaidBookingCancelledEmail(
          to,
          payload as any,
        );
      case 'BOOKING_CANCELLED_REFUNDED':
        return await this.mailService.sendRefundSuccessEmail(to, payload as any);
      case 'INSTAY_SERVICE_PAID_SUCCESS':
        return await this.mailService.sendInStayServiceOrderPaidEmail(
          to,
          payload as any,
        );
      case 'INSTAY_SERVICE_READY':
        return await this.mailService.sendInStayServiceOrderReadyEmail(
          to,
          payload as any,
        );
      case 'INSTAY_SERVICE_REFUNDED':
        return await this.mailService.sendInStayServiceOrderRefundEmail(
          to,
          payload as any,
        );
      case 'PREBOOKED_BUNDLED_SERVICE_READY':
        return await this.mailService.sendPreBookedBundledServiceReadyEmail(
          to,
          payload as any,
        );
      case 'EXTRA_GUEST_INVOICE_ISSUED':
      case 'EXTRA_GUEST_INVOICE_PAID':
        return await this.mailService.sendExtraGuestInvoiceEmail(to, payload as any);
      default:
        return false;
    }
  }

  /**
   * Ghi nhận thông báo vào sổ trạng thái và thử gửi ngay:
   * - Nếu đã ở trạng thái `SENT` -> bỏ qua ngay, không bao giờ gửi lại lần 2!
   * - Nếu mất mạng / SMTP trả về `false` -> giữ ở `PENDING` để Worker tự gửi lại ngay khi có mạng!
   */
  async enqueueOrSendOnce(params: {
    dispatchKey: string;
    notificationKind: ReliableEmailKind;
    recipientEmail: string | null | undefined;
    bookingId?: string | null;
    referenceCode?: string | null;
    payload: Record<string, any>;
  }): Promise<{
    delivered: boolean;
    skippedAlreadySent: boolean;
    status: ReliableEmailStatus;
  }> {
    const cleanEmail = String(params.recipientEmail || '').trim();
    if (!cleanEmail) {
      return {
        delivered: false,
        skippedAlreadySent: false,
        status: 'PERMANENT_FAILED',
      };
    }

    const record = await this.upsertPendingIfNotExists({
      dispatchKey: params.dispatchKey,
      notificationKind: params.notificationKind,
      recipientEmail: cleanEmail,
      bookingId: params.bookingId,
      referenceCode: params.referenceCode,
      payload: params.payload,
    });

    if (record.status === 'SENT') {
      return {
        delivered: true,
        skippedAlreadySent: true,
        status: 'SENT',
      };
    }
    if (record.status === 'PERMANENT_FAILED') {
      return {
        delivered: false,
        skippedAlreadySent: false,
        status: 'PERMANENT_FAILED',
      };
    }

    return await this.attemptDeliveryOnRecord(record);
  }

  private async attemptDeliveryOnRecord(
    record: ReliableEmailDispatchRecord,
  ): Promise<{
    delivered: boolean;
    skippedAlreadySent: boolean;
    status: ReliableEmailStatus;
  }> {
    // Kiểm tra chốt chặn lần nữa: đã SENT thì tuyệt đối không gửi lại!
    if (record.status === 'SENT') {
      return { delivered: true, skippedAlreadySent: true, status: 'SENT' };
    }

    record.status = 'PROCESSING';
    await this.persistState(record);

    try {
      const ok = await this.invokeMailerForKind(
        record.notificationKind,
        record.recipientEmail,
        record.payload,
      );

      if (ok) {
        const now = new Date();
        record.status = 'SENT';
        record.attemptCount += 1;
        record.sentAt = now.toISOString();
        record.lastError = null;
        await this.persistState(record);
        return { delivered: true, skippedAlreadySent: false, status: 'SENT' };
      }

      // MailService trả về false (mạng chập chờn / mất mạng / SMTP timeout) -> giữ PENDING để Worker gửi bù khi mạng ổn định
      record.status = 'PENDING';
      record.attemptCount += 1;
      record.lastError = 'SMTP_TRANSIENT_FAILURE_OR_NETWORK_UNAVAILABLE';
      const backoffMs = Math.min(
        180000,
        Math.pow(2, Math.min(record.attemptCount, 5)) * 5000,
      );
      record.nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
      await this.persistState(record);
      return { delivered: false, skippedAlreadySent: false, status: 'PENDING' };
    } catch (err: any) {
      if (
        err instanceof InvalidMailboxDeliveryError &&
        err.isPermanentRecipientError
      ) {
        record.status = 'PERMANENT_FAILED';
        record.attemptCount += 1;
        record.lastError = err.message;
        await this.persistState(record);
        return {
          delivered: false,
          skippedAlreadySent: false,
          status: 'PERMANENT_FAILED',
        };
      }

      record.status = 'PENDING';
      record.attemptCount += 1;
      record.lastError = err?.message || 'NETWORK_OR_SMTP_ERROR';
      const backoffMs = Math.min(
        180000,
        Math.pow(2, Math.min(record.attemptCount, 5)) * 5000,
      );
      record.nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
      await this.persistState(record);
      return { delivered: false, skippedAlreadySent: false, status: 'PENDING' };
    }
  }

  /**
   * Worker quét & gửi lại toàn bộ các thông báo Gmail chưa gửi được trước đó do mất mạng / mất điện.
   * Những thông báo đã `status = 'SENT'` tuyệt đối không bao giờ bị quét gửi lại!
   */
  async sweepAndRetryUnsentEmails(
    limit = 25,
    ignoreBackoffForImmediateRecovery = false,
  ): Promise<{
    scanned: number;
    sentNow: number;
    stillPending: number;
  }> {
    const now = new Date();
    const candidates: ReliableEmailDispatchRecord[] = [];

    // 1. In-memory fallback records (phục vụ cả unit test lẫn runtime)
    for (const mem of this.memoryDispatches.values()) {
      if (mem.status === 'SENT' || mem.status === 'PERMANENT_FAILED') continue;
      if (
        mem.status === 'PROCESSING' &&
        now.getTime() - new Date(mem.updatedAt).getTime() >= 60000
      ) {
        mem.status = 'PENDING';
      }
      if (
        mem.status === 'PENDING' &&
        (ignoreBackoffForImmediateRecovery ||
          new Date(mem.nextRetryAt).getTime() <= now.getTime())
      ) {
        candidates.push(this.mapRow(mem));
      }
    }

    // 2. Persistent SQL records
    const sqlReady = await this.ensureTable();
    if (sqlReady) {
      // Phục hồi các bản ghi bị kẹt ở PROCESSING quá 60s do mất điện đột ngột giữa chừng
      await this.dataSource!
        .query(
          `UPDATE email_notification_dispatches
           SET status = 'PENDING'
           WHERE status = 'PROCESSING' AND updated_at <= ?`,
          [new Date(now.getTime() - 60000)],
        )
        .catch(() => null);

      const rows = await this.dataSource!
        .query(
          ignoreBackoffForImmediateRecovery
            ? `SELECT * FROM email_notification_dispatches
               WHERE status = 'PENDING' AND sent_at IS NULL
               ORDER BY id ASC LIMIT ?`
            : `SELECT * FROM email_notification_dispatches
               WHERE status = 'PENDING' AND sent_at IS NULL AND next_retry_at <= ?
               ORDER BY id ASC LIMIT ?`,
          ignoreBackoffForImmediateRecovery ? [limit] : [now, limit],
        )
        .catch(() => []);

      if (Array.isArray(rows)) {
        for (const r of rows) {
          const mapped = this.mapRow(r);
          if (!candidates.some((c) => c.dispatchKey === mapped.dispatchKey)) {
            candidates.push(mapped);
          }
        }
      }
    }

    let sentNow = 0;
    let stillPending = 0;
    for (const cand of candidates.slice(0, limit)) {
      const fresh = await this.getDispatchByKey(cand.dispatchKey);
      if (!fresh || fresh.status === 'SENT' || fresh.status === 'PERMANENT_FAILED') {
        continue;
      }
      const res = await this.attemptDeliveryOnRecord(fresh);
      if (res.delivered) {
        sentNow += 1;
        this.logger.log(
          `[ReliableEmailRecovery] Đã gửi bù Gmail thành công (${fresh.notificationKind}) cho ${fresh.recipientEmail} [key=${fresh.dispatchKey}]`,
        );
      } else if (res.status === 'PENDING') {
        stillPending += 1;
      }
    }

    return {
      scanned: Math.min(candidates.length, limit),
      sentNow,
      stillPending,
    };
  }

  /**
   * Dựng dữ liệu hóa đơn đặt phòng ĐÃ THANH TOÁN THỰC TẾ chuẩn xác 100% tại thời điểm thanh toán thành công
   * (Dùng chung được cho cả thanh toán lần 1 lẫn Thanh toán lại sau khi đơn quá hạn / lỗi mạng).
   *
   * - Nếu lượt thanh toán thành công có khuyến mãi đang áp dụng (`paidAmount < originalGrossTotal`):
   *   ghi rõ tên/mã chương trình khuyến mãi và số tiền giảm.
   * - Nếu lượt Thanh toán lại diễn ra sau khi chương trình khuyến mãi đã kết thúc (`paidAmount >= originalGrossTotal`
   *   hoặc `appliedCampaigns` rỗng): `appliedPromotions = []`, `totalDiscountAmount = 0` -> Email xuất đúng hóa đơn giá gốc!
   */
  async buildAuthoritativePaidBookingEmailPayload(
    booking: Booking,
    payment: PaymentTransaction,
    details?: { vnpTransactionNo?: string | null; walletAmount?: number },
    em?: EntityManager,
  ): Promise<{
    recipientEmail: string | null;
    payload: Record<string, any>;
  }> {
    const runner = em || this.dataSource?.manager;
    let recipientEmail: string | null = booking.contactEmail || null;
    let contactName = booking.contactName || 'Quý khách';
    let hotelName: string | undefined;

    if (this.hasSqlQuery()) {
      const uRows = (await this.dataSource!
        .query(
          `SELECT email, full_name AS fullName FROM users WHERE id = ? LIMIT 1`,
          [booking.userId],
        )
        .catch(() => [])) as Array<{ email?: string; fullName?: string }>;
      if (uRows?.[0]?.email) recipientEmail = uRows[0].email;
      if (!booking.contactName && uRows?.[0]?.fullName) {
        contactName = uRows[0].fullName;
      }

      const hRows = (await this.dataSource!
        .query(`SELECT name FROM hotels WHERE id = ? LIMIT 1`, [booking.hotelId])
        .catch(() => [])) as Array<{ name?: string }>;
      if (hRows?.[0]?.name) hotelName = hRows[0].name;
    }

    const roomLines: Array<{
      roomName: string;
      quantity: number;
      nights: number;
      baseRatePerNight: number;
      baseSubtotal: number;
      netSubtotal: number;
    }> = [];
    const paidServiceLines: Array<{
      serviceName: string;
      quantity: number;
      unit: string;
      grossAmount: number;
      discountAmount: number;
      netAmount: number;
    }> = [];
    let quote: BookingPriceQuote | null = null;

    if (runner && typeof runner.getRepository === 'function') {
      try {
        const brRepo = runner.getRepository(BookingRoom);
        const roomRepo = runner.getRepository(Room);
        if (brRepo && typeof brRepo.find === 'function') {
          const bRooms =
            (await brRepo.find({
              where: { bookingId: String(booking.id) },
              order: { id: 'ASC' },
            })) || [];
          for (const br of bRooms) {
            let roomTitle = `Hạng phòng #${br.roomId}`;
            if (roomRepo && typeof roomRepo.findOne === 'function') {
              const rm = await roomRepo
                .findOne({ where: { id: String(br.roomId) } })
                .catch(() => null);
              if (rm?.name) roomTitle = rm.name;
            }
            const qty = Math.max(1, Number(br.quantity || 1));
            const nights = Math.max(1, Number(br.nights || 1));
            const baseRate = Math.max(0, Math.round(Number(br.pricePerNight || 0)));
            const baseSub = baseRate * qty * nights;
            const netSub = Math.max(
              0,
              Math.round(Number(br.subtotal ?? baseSub)),
            );
            roomLines.push({
              roomName: roomTitle,
              quantity: qty,
              nights,
              baseRatePerNight: baseRate,
              baseSubtotal: baseSub,
              netSubtotal: netSub,
            });
          }
        }
      } catch {}

      try {
        const snapRepo = runner.getRepository(BookingServiceSnapshot);
        if (snapRepo && typeof snapRepo.find === 'function') {
          const numericBookingId = /^\d+$/.test(String(booking.id))
            ? Number(booking.id)
            : (String(booking.id) as unknown as number);
          const snaps =
            (await snapRepo.find({
              where: { bookingId: numericBookingId, status: 'ACTIVE' },
              order: { id: 'ASC' },
            })) || [];
          for (const sn of snaps) {
            const qty = Math.max(0, Number(sn.quantity || 0));
            const unitBase = Math.max(
              0,
              Math.round(Number(sn.unitPrice ?? sn.basePrice ?? 0)),
            );
            if (!sn.isComplimentary && qty > 0 && unitBase > 0) {
              const gross = unitBase * qty;
              const disc = Math.max(0, Math.round(Number(sn.discountAmount || 0)));
              const net = Math.max(
                0,
                Math.round(Number(sn.totalAmount ?? gross - disc)),
              );
              paidServiceLines.push({
                serviceName: sn.serviceName,
                quantity: qty,
                unit: sn.unit || 'lần',
                grossAmount: gross,
                discountAmount: disc,
                netAmount: net,
              });
            }
          }
        }
      } catch {}

      try {
        const quoteRepo = runner.getRepository(BookingPriceQuote);
        if (quoteRepo && typeof quoteRepo.findOne === 'function') {
          quote = await quoteRepo.findOne({
            where: { bookingId: String(booking.id) },
            order: { id: 'DESC' },
          });
        }
      } catch {}
    }

    const paidAmount = Math.max(0, Math.round(Number(payment.amount || booking.estimatedTotal || 0)));
    const walletAmount = Math.max(0, Math.round(Number(details?.walletAmount || 0)));
    // Tiền ví là tiền của khách, không phải khoản giảm giá của chương trình
    const invoiceTotal = paidAmount + walletAmount;
    const computedRoomsGross = roomLines.reduce((s, r) => s + r.baseSubtotal, 0);
    const computedServicesGross = paidServiceLines.reduce(
      (s, l) => s + l.grossAmount,
      0,
    );
    const originalGrossTotal =
      computedRoomsGross + computedServicesGross > 0
        ? computedRoomsGross + computedServicesGross
        : quote && Number(quote.baseTotal || 0) > 0
          ? Math.round(Number(quote.baseTotal))
          : invoiceTotal;

    // Số tiền giảm thực tế trên giao dịch vừa thanh toán thành công:
    // Nếu khách Thanh toán lại sau khi hết KM -> paidAmount === originalGrossTotal => actualDiscount === 0!
    const actualDiscount = Math.max(0, originalGrossTotal - invoiceTotal);
    const appliedPromotions =
      actualDiscount > 0 && Array.isArray(quote?.appliedCampaigns)
        ? quote!.appliedCampaigns
            .filter((c) => Number(c.discountAmount || 0) > 0)
            .map((c) => ({
              code: c.code,
              name: c.name || c.code,
              discountAmount: Math.round(Number(c.discountAmount)),
            }))
        : [];

    const totalDiscountAmount =
      appliedPromotions.length > 0 ? actualDiscount : 0;

    return {
      recipientEmail,
      payload: {
        bookingCode: booking.bookingCode,
        contactName,
        amount: paidAmount,
        walletAmount,
        vnpTransactionNo:
          details?.vnpTransactionNo || payment.vnpTransactionNo || payment.txnRef,
        checkInAt: booking.checkInAt,
        checkOutAt: booking.checkOutAt,
        hotelName,
        roomName:
          roomLines.length > 0
            ? roomLines.map((r) => `${r.roomName} (×${r.quantity})`).join(', ')
            : undefined,
        roomLines,
        paidServiceLines,
        appliedPromotions: totalDiscountAmount > 0 ? appliedPromotions : [],
        originalGrossTotal,
        totalDiscountAmount,
        isRetryPayment: Number(payment.attemptNo || 1) > 1,
      },
    };
  }
}
