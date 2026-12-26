import { Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../entities/payment-transaction.entity';
import { Booking, BookingStatus } from '../../bookings/entities/booking.entity';
import { BookingStatusLog } from '../../bookings/entities/booking-status-log.entity';
import { FolioAutoPostingService } from '../../folio/folio-auto-posting.service';
import { InventoryService } from '../../inventory/inventory.service';
import { ReliableEmailNotificationService } from '../../mail/reliable-email-notification.service';
import { OutboxService } from '../../outbox/outbox.service';
import { MultiRoomInvoiceService } from './multi-room-invoice.service';
import { CustomerWalletService } from '../../customer-wallet/customer-wallet.service';

interface GatewayPaidDetails {
  responseCode: string;
  transactionStatus: string;
  vnpTransactionNo?: string;
  bankCode?: string;
  cardType?: string;
  payDate?: Date | null;
  rawResponse?: any;
}

@Injectable()
export class PaymentFinalizerService {
  private readonly logger = new Logger(PaymentFinalizerService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly inventoryService: InventoryService,
    private readonly outboxService: OutboxService,
    @Optional()
    private readonly folioAutoPostingService?: FolioAutoPostingService,
    @Optional()
    private readonly reliableEmailService?: ReliableEmailNotificationService,
    @Optional()
    private readonly walletService?: CustomerWalletService,
  ) {}

  /**
   * Finalize thanh toán từ IPN hoặc QueryDr
   * Bao gồm Defense 2: Kiểm tra xem đã có attempt khác của booking này PAID chưa!
   */
  async finalizeSuccess(
    payment: PaymentTransaction,
    booking: Booking,
    details: GatewayPaidDetails,
    manager: EntityManager,
    autoAssignFn?: (bookingId: string, manager: EntityManager) => Promise<void>,
  ) {
    const paymentRepo = manager.getRepository(PaymentTransaction);
    const bookingRepo = manager.getRepository(Booking);

    // Khóa pessimistic_write cả PaymentTransaction và Booking để Finalizer là canonical locking authority duy nhất
    const lockedPayment = await paymentRepo.findOne({
      where: { id: payment.id },
      lock: { mode: 'pessimistic_write' },
    });
    const lockedBooking = await bookingRepo.findOne({
      where: { id: booking.id },
      lock: { mode: 'pessimistic_write' },
    });

    const targetPayment = lockedPayment || payment;
    const targetBooking = lockedBooking || booking;

    // Idempotent: Nếu transaction này đã là PAID thì trả về luôn không xử lý lại
    if (targetPayment.status === PaymentTransactionStatus.PAID) {
      return {
        success: true,
        paymentStatus: PaymentTransactionStatus.PAID,
        bookingStatus: targetBooking.status,
        outcome: 'ALREADY_PAID',
        payment: targetPayment,
        booking: targetBooking,
      };
    }

    // IMP-05: Phân nhánh nếu purpose/paymentPurpose === 'AMENDMENT_SURCHARGE' (không reset booking về PENDING, không gọi lại assignment)
    const paymentPurpose =
      targetPayment.purpose || (targetPayment as any).paymentPurpose || 'INITIAL_BOOKING';
    if (paymentPurpose === 'AMENDMENT_SURCHARGE') {
      targetPayment.status = PaymentTransactionStatus.PAID;
      targetPayment.responseCode = details.responseCode;
      targetPayment.transactionStatus = details.transactionStatus;
      targetPayment.vnpTransactionNo = details.vnpTransactionNo || null;
      targetPayment.bankCode = details.bankCode || null;
      targetPayment.cardType = details.cardType || null;
      targetPayment.payDate = details.payDate || new Date();
      targetPayment.paidAt = new Date();
      targetPayment.rawIpnResponse = details.rawResponse || null;
      await paymentRepo.save(targetPayment);

      const amendmentId = String(
        targetPayment.amendmentId || (targetPayment as any).amendmentId || targetPayment.id,
      );

      if (this.folioAutoPostingService) {
        await this.folioAutoPostingService.recordAmendmentSurchargePaymentSafe(
          {
            bookingId: String(targetBooking.id),
            hotelId: String(targetBooking.hotelId),
            amendmentId,
            paymentId: String(targetPayment.id),
            txnRef: targetPayment.txnRef,
            paidAmountVnd: Number(targetPayment.amount || 0),
            actorId: targetBooking.userId,
          },
          manager,
        );
      }

      await this.outboxService.addEvent(
        manager,
        'amendment.surcharge_paid.v1',
        'BookingAmendment',
        amendmentId,
        {
          amendmentId,
          bookingId: String(targetBooking.id),
          txnRef: targetPayment.txnRef,
          paymentId: targetPayment.id,
        },
      );

      await this.outboxService.addEvent(
        manager,
        'amendment.payment_confirmed.v1',
        'PaymentTransaction',
        targetPayment.id,
        {
          bookingId: targetBooking.id,
          paymentId: targetPayment.id,
          txnRef: targetPayment.txnRef,
          amount: targetPayment.amount,
          amendmentId: targetPayment.amendmentId || (targetPayment as any).amendmentId || null,
          occurredAt: new Date(),
        },
      );

      return {
        success: true,
        paymentStatus: PaymentTransactionStatus.PAID,
        bookingStatus: targetBooking.status,
        outcome: 'AMENDMENT_SURCHARGE_PAID',
        payment: targetPayment,
        booking: targetBooking,
      };
    }

    // ========================================================
    // DEFENSE 2: Double Payment Defense
    // Kiểm tra xem đơn đặt phòng này đã có attempt khác PAID chưa!
    // ========================================================
    const existingPaid = await paymentRepo.findOne({
      where: {
        bookingId: targetBooking.id,
        status: PaymentTransactionStatus.PAID,
      },
    });

    if (existingPaid && existingPaid.id !== targetPayment.id) {
      this.logger.warn(
        `[PaymentFinalizer] Booking ${targetBooking.id} đã có attempt ${existingPaid.txnRef} được thanh toán PAID trước đó. Attempt ${targetPayment.txnRef} là thanh toán trùng thừa (Duplicate Payment). Đánh dấu PAID_REQUIRES_REVIEW và enqueue refund.process.`,
      );

      targetPayment.status = PaymentTransactionStatus.PAID_REQUIRES_REVIEW;
      targetPayment.responseCode = details.responseCode;
      targetPayment.transactionStatus = details.transactionStatus;
      targetPayment.vnpTransactionNo = details.vnpTransactionNo || null;
      targetPayment.bankCode = details.bankCode || null;
      targetPayment.cardType = details.cardType || null;
      targetPayment.payDate = details.payDate || new Date();
      targetPayment.paidAt = new Date();
      targetPayment.rawIpnResponse = details.rawResponse || null;
      await paymentRepo.save(targetPayment);

      // KHÔNG commit inventory lần 2! Enqueue hoàn tiền giao dịch thừa
      await this.outboxService.addEvent(
        manager,
        'refund.process',
        'PaymentTransaction',
        targetPayment.id,
        {
          bookingId: targetBooking.id,
          paymentId: targetPayment.id,
          txnRef: targetPayment.txnRef,
          amount: targetPayment.amount,
          transactionNo: details.vnpTransactionNo,
          transactionDate: details.payDate || new Date(),
          reason: `Duplicate payment charge: already paid via ${existingPaid.txnRef}`,
        },
      );

      return {
        success: false,
        paymentStatus: PaymentTransactionStatus.PAID_REQUIRES_REVIEW,
        bookingStatus: targetBooking.status,
        outcome: 'DUPLICATE_CHARGE',
        duplicateCharge: true,
        message: 'Duplicate payment detected. Marked for refund.',
      };
    }

    // Phần tiền ví đi kèm lượt thanh toán này phải chốt được trước khi nhận đơn
    const wallet = this.walletService
      ? await this.walletService.settlePaidAttempt(manager, {
          bookingId: String(targetBooking.id),
          userId: String(targetBooking.userId),
          txnRef: targetPayment.txnRef,
        })
      : { ok: true, walletAmount: 0 };
    if (!wallet.ok) {
      this.logger.warn(
        `[PaymentFinalizer] Booking ${targetBooking.id} thanh toán trễ, số dư ví ${wallet.walletAmount}đ đã dùng cho đơn khác. Hoàn tiền VNPay cho khách.`,
      );
      return this.refundUnusableLatePayment(manager, targetPayment, targetBooking, details, {
        outcome: 'WALLET_BALANCE_ALREADY_SPENT',
        logNote:
          'Thanh toán trễ, số dư ví của đơn đã được dùng cho đơn khác - Tự động hoàn lại tiền VNPay',
        refundReason: 'Late IPN: wallet balance no longer available',
        message: 'Wallet balance already spent. Compensation refund queued.',
      });
    }

    // ========================================================
    // TỒN KHO: Commit hold hoặc Reacquire (nếu Late IPN)
    // ========================================================
    let holdCommitted = await this.inventoryService.commitHold(
      targetBooking.id,
      manager,
    );

    // Nếu hold đã release (Late IPN case)
    if (!holdCommitted) {
      this.logger.warn(
        `[PaymentFinalizer] Hold của booking ${targetBooking.id} không còn ở trạng thái HELD. Thử reacquire...`,
      );
      const reacquireResult = await this.inventoryService.reacquireInventory(
        targetBooking.id,
        manager,
      );

      if (reacquireResult.success) {
        holdCommitted = reacquireResult.hold!;
      } else {
        // Hết phòng: Tuyệt đối không overbook! Đánh dấu PAID_REQUIRES_REVIEW và enqueue hoàn tiền
        this.logger.error(
          `[PaymentFinalizer] Overbooking prevented! Late payment booking ${targetBooking.id} nhưng phòng đã hết. Đánh dấu PAID_REQUIRES_REVIEW & hoàn tiền bồi hoàn.`,
        );

        await this.walletService?.returnAll(
          manager,
          String(targetBooking.id),
          'Khách sạn đã hết phòng',
        );
        return {
          ...(await this.refundUnusableLatePayment(manager, targetPayment, targetBooking, details, {
            outcome: 'OVERBOOKING_PREVENTED',
            logNote:
              'Thanh toán thành công nhưng hết phòng (Late IPN) - Tự động bồi hoàn hoàn tiền',
            refundReason: 'Overbooking prevented on late IPN',
            message: 'Overbooking prevented. Compensation refund queued.',
          })),
          overbookingPrevented: true,
        };
      }
    }

    // ========================================================
    // Cập nhật Payment -> PAID
    // ========================================================
    targetPayment.status = PaymentTransactionStatus.PAID;
    targetPayment.responseCode = details.responseCode;
    targetPayment.transactionStatus = details.transactionStatus;
    targetPayment.vnpTransactionNo = details.vnpTransactionNo || null;
    targetPayment.bankCode = details.bankCode || null;
    targetPayment.cardType = details.cardType || null;
    targetPayment.payDate = details.payDate || new Date();
    targetPayment.paidAt = new Date();
    targetPayment.rawIpnResponse = details.rawResponse || null;
    await paymentRepo.save(targetPayment);

    // Cập nhật Booking -> PENDING (Đã thanh toán, chờ khách sạn check-in / confirm)
    const oldStatus = targetBooking.status;
    targetBooking.status = BookingStatus.PENDING;
    await bookingRepo.save(targetBooking);

    // Kích hoạt chính thức toàn bộ bộ mã vé VE001..VE00N thuộc hóa đơn này (PAYMENT_PENDING -> ISSUED_PENDING_CHECKIN)
    await MultiRoomInvoiceService.activateOrderTicketsOnPaymentPaidSafe(
      targetBooking.id,
      manager,
    );

    // Tự động ghi bút toán Sổ cái Folio (ROOM_CHARGE + SERVICE_CHARGE + GATEWAY_PAYMENT cân bằng 0đ công nợ)
    if (this.folioAutoPostingService) {
      await this.folioAutoPostingService.recordRoomBookingGatewayPaymentSafe(
        {
          bookingId: String(targetBooking.id),
          bookingCode: targetBooking.bookingCode,
          hotelId: String(targetBooking.hotelId),
          paymentId: String(targetPayment.id),
          txnRef: targetPayment.txnRef,
          vnpTransactionNo: details.vnpTransactionNo || targetPayment.vnpTransactionNo,
          paidAmountVnd: Number(targetPayment.amount || 0),
          walletAmountVnd: wallet.walletAmount,
          actorId: targetBooking.userId,
        },
        manager,
      );
    }

    // Ghi nhật ký trạng thái
    await manager.getRepository(BookingStatusLog).save(
      manager.getRepository(BookingStatusLog).create({
        bookingId: targetBooking.id,
        oldStatus,
        newStatus: BookingStatus.PENDING,
        changedBy: targetBooking.userId,
        note: `Thanh toán VNPay thành công (Mã GD: ${details.vnpTransactionNo || targetPayment.txnRef})${
          wallet.walletAmount > 0
            ? `, đã trừ số dư ví ${wallet.walletAmount.toLocaleString('vi-VN')}đ`
            : ''
        }`,
      }),
    );

    // D1-08: Đã loại bỏ callback autoAssignFn legacy để đảm bảo duy nhất 1 bộ máy phân công công bằng
    // qua sự kiện Outbox 'booking.assignment.requested' -> BookingAssignmentService.assignOnce()

    // Ghi Outbox Events
    await this.outboxService.addEvent(
      manager,
      'payment.paid',
      'Booking',
      targetBooking.id,
      {
        bookingId: targetBooking.id,
        bookingCode: targetBooking.bookingCode,
        paymentId: targetPayment.id,
        vnpTransactionNo: details.vnpTransactionNo,
        amount: targetPayment.amount,
        hotelId: targetBooking.hotelId,
        userId: targetBooking.userId,
      },
    );

    // Kích hoạt phân công lễ tân công bằng bất đồng bộ độc lập (Đợt 1)
    await this.outboxService.addEvent(
      manager,
      'booking.assignment.requested',
      'Booking',
      targetBooking.id,
      {
        bookingId: targetBooking.id,
        hotelId: targetBooking.hotelId,
        causation: 'PAYMENT_PAID',
        occurredAt: new Date(),
      },
    );

    // PP-P0-10 & PP-P1-07: Cấp quyền lợi tín dụng dịch vụ / gói gia đình đã cam kết tại báo giá sau khi thanh toán thành công
    await this.outboxService.addEvent(
      manager,
      'promotion.benefit.grant_requested',
      'Booking',
      targetBooking.id,
      {
        bookingId: targetBooking.id,
        hotelId: targetBooking.hotelId,
        paymentId: targetPayment.id,
        occurredAt: new Date(),
      },
    );

    let emailDispatchPayload: Record<string, any> = {
      dispatchKey: `BOOKING_PAID:booking:${targetBooking.id}`,
      bookingId: targetBooking.id,
      bookingCode: targetBooking.bookingCode,
      recipientEmail: targetBooking.contactEmail,
      contactEmail: targetBooking.contactEmail,
      contactName: targetBooking.contactName,
      amount: targetPayment.amount,
      vnpTransactionNo: details.vnpTransactionNo,
      paidAt: targetPayment.paidAt,
      checkInAt: targetBooking.checkInAt,
      checkOutAt: targetBooking.checkOutAt,
      isRetryPayment: Number(targetPayment.attemptNo || 1) > 1,
    };

    if (this.reliableEmailService) {
      try {
        const snapshot =
          await this.reliableEmailService.buildAuthoritativePaidBookingEmailPayload(
            targetBooking,
            targetPayment,
            { vnpTransactionNo: details.vnpTransactionNo, walletAmount: wallet.walletAmount },
            manager,
          );
        emailDispatchPayload = {
          ...emailDispatchPayload,
          ...snapshot.payload,
          dispatchKey: `BOOKING_PAID:booking:${targetBooking.id}`,
          bookingId: targetBooking.id,
          recipientEmail: snapshot.recipientEmail || targetBooking.contactEmail,
          contactEmail: snapshot.recipientEmail || targetBooking.contactEmail,
          paidAt: targetPayment.paidAt,
        };
      } catch (snapErr: any) {
        this.logger.warn(
          `[PaymentFinalizer] Không thể dựng snapshot chi tiết email cho booking ${targetBooking.id}: ${snapErr?.message}`,
        );
      }
    }

    await this.outboxService.addEvent(
      manager,
      'mail.payment_success',
      'Booking',
      targetBooking.id,
      emailDispatchPayload,
    );

    return {
      success: true,
      paymentStatus: PaymentTransactionStatus.PAID,
      bookingStatus: BookingStatus.PENDING,
      outcome: 'PAID_COMMITTED',
      payment: targetPayment,
      booking: targetBooking,
    };
  }

  /** VNPay đã thu tiền nhưng đơn không nhận được nữa: chuyển đơn sang chờ xem xét và hoàn đủ tiền VNPay. */
  private async refundUnusableLatePayment(
    manager: EntityManager,
    payment: PaymentTransaction,
    booking: Booking,
    details: GatewayPaidDetails,
    reason: { outcome: string; logNote: string; refundReason: string; message: string },
  ) {
    payment.status = PaymentTransactionStatus.PAID_REQUIRES_REVIEW;
    payment.responseCode = details.responseCode;
    payment.transactionStatus = details.transactionStatus;
    payment.vnpTransactionNo = details.vnpTransactionNo || null;
    payment.bankCode = details.bankCode || null;
    payment.cardType = details.cardType || null;
    payment.payDate = details.payDate || new Date();
    payment.paidAt = new Date();
    payment.rawIpnResponse = details.rawResponse || null;
    await manager.getRepository(PaymentTransaction).save(payment);

    const oldStatus = booking.status;
    booking.status = BookingStatus.PAYMENT_REVIEW;
    await manager.getRepository(Booking).save(booking);

    await manager.getRepository(BookingStatusLog).save(
      manager.getRepository(BookingStatusLog).create({
        bookingId: booking.id,
        oldStatus,
        newStatus: BookingStatus.PAYMENT_REVIEW,
        changedBy: booking.userId,
        note: reason.logNote,
      }),
    );

    await this.outboxService.addEvent(
      manager,
      'refund.process',
      'PaymentTransaction',
      payment.id,
      {
        bookingId: booking.id,
        paymentId: payment.id,
        txnRef: payment.txnRef,
        amount: payment.amount,
        transactionNo: details.vnpTransactionNo,
        transactionDate: details.payDate || new Date(),
        reason: reason.refundReason,
      },
    );

    return {
      success: false,
      paymentStatus: PaymentTransactionStatus.PAID_REQUIRES_REVIEW,
      bookingStatus: BookingStatus.PAYMENT_REVIEW,
      outcome: reason.outcome,
      message: reason.message,
    };
  }
}
