import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Between, DataSource, EntityManager, In } from 'typeorm';
import { OrderTicketStatus } from '../bookings/entities/booking-order-ticket.entity';
import { BookingRoom } from '../bookings/entities/booking-room.entity';
import { BookingStatusLog } from '../bookings/entities/booking-status-log.entity';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import { assertBookingOperator } from '../bookings/services/booking-operation-policy';
import {
  assertRoomGuestLimits,
  findOrderTickets,
  isExtraGuestPaidAndUsable,
  loadExtraGuestAllowance,
  planArrivedGuests,
  summarizeOrderGuests,
  type TicketGuestCountInput,
} from '../bookings/services/stay-guest-count';
import { FolioAutoPostingService } from '../folio/folio-auto-posting.service';
import { ReliableEmailNotificationService } from '../mail/reliable-email-notification.service';
import { RefundService } from '../payments/services/refund.service';
import { VnpayService } from '../payments/vnpay.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { Room } from '../rooms/entities/room.entity';
import { toLocalHotelDate } from '../promotions/promotion-engine';
import {
  BookingExtraGuestInvoice,
  ExtraGuestInvoiceKind,
  ExtraGuestInvoiceStatus,
} from './entities/booking-extra-guest-invoice.entity';
import {
  BookingExtraGuestPayment,
  ExtraGuestPaymentStatus,
  ExtraGuestRefundStatus,
} from './entities/booking-extra-guest-payment.entity';
import { computeExtraGuestFee, type ExtraGuestFee } from './extra-guest-fee';
import { describeAssignments, findExtraGuestRooms } from './extra-guest-room-assignment';
import { loadExtraGuestInvoiceViews, toExtraGuestInvoiceView } from './extra-guest-invoice.view';

interface Actor {
  id: string;
  role: string;
}

interface GatewayResult {
  txnRef: string;
  amount: number;
  success: boolean;
  transactionNo: string | null;
  bankCode: string | null;
  paidAt: Date;
}

/** Tiền tố mã giao dịch VNPay của phiếu phụ thu, tách khỏi tiền phòng và dịch vụ phòng (SRV-). */
export const EXTRA_GUEST_TXN_PREFIX = 'XGS-';

const CAN_ARRIVE = [BookingStatus.CONFIRMED, BookingStatus.NO_SHOW, BookingStatus.CHECKED_IN];
const PAYMENT_MINUTES = 15;
/** Khách có thể đang nhập OTP đúng lúc hết giờ, nên chờ thêm rồi mới coi giao dịch dở dang là không thành. */
const UNFINISHED_GRACE_MS = 5 * 60 * 1000;
/** Lệnh hoàn kẹt ở "đang gửi" quá lâu là do máy chủ tắt giữa chừng, phải coi như chưa rõ kết quả. */
const REFUND_SEND_TIMEOUT_MS = 5 * 60 * 1000;
/** Giao dịch cũ hơn mức này không còn khả năng thành công, ngừng hỏi VNPay. */
const RECONCILE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const money = (value: unknown) => Math.round(Number(value) || 0);
const vnd = (value: number) => `${value.toLocaleString('vi-VN')}đ`;
const clock = (value: Date) =>
  new Date(value).toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Ho_Chi_Minh',
  });

@Injectable()
export class ExtraGuestSurchargeService {
  private readonly logger = new Logger(ExtraGuestSurchargeService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly vnpayService: VnpayService,
    private readonly refundService: RefundService,
    private readonly folioAutoPosting: FolioAutoPostingService,
    private readonly emailService: ReliableEmailNotificationService,
    private readonly realtimeGateway: RealtimeGateway,
  ) {}

  async getOverview(bookingId: string, actor: Actor) {
    const manager = this.dataSource.manager;
    const booking = await manager.getRepository(Booking).findOne({ where: { id: String(bookingId) } });
    if (!booking) throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    await this.assertCanView(manager, booking, actor);

    const fee = await this.quoteFee(manager, booking);
    const invoices = (await loadExtraGuestInvoiceViews(manager, [booking.id])).get(String(booking.id)) || [];
    return {
      bookingId: String(booking.id),
      fee,
      paidExtraGuestCount: invoices
        .filter(isExtraGuestPaidAndUsable)
        .reduce((sum, i) => sum + i.extraGuestCount, 0),
      openInvoice:
        invoices.find(
          (i) =>
            i.kind !== ExtraGuestInvoiceKind.IN_STAY &&
            i.status === ExtraGuestInvoiceStatus.AWAITING_PAYMENT,
        ) || null,
      invoices,
    };
  }

  async createInvoice(
    bookingId: string,
    input: { ticketGuestCounts: TicketGuestCountInput[]; note?: string },
    actor: Actor,
  ) {
    const { invoice, booking, isNew } = await this.dataSource.transaction(async (manager) => {
      const booking = await this.lockBooking(manager, bookingId);
      await assertBookingOperator(manager, booking, actor, 'CHECK_IN');
      if (!CAN_ARRIVE.includes(booking.status)) {
        throw new ConflictException('Chỉ lập phụ thu khi đơn đã được xác nhận và khách đang làm thủ tục nhận phòng.');
      }

      const tickets = await findOrderTickets(manager, booking.id);
      const arriving = tickets.filter(
        (t) =>
          t.ticketStatus === OrderTicketStatus.ISSUED_PENDING_CHECKIN ||
          t.ticketStatus === OrderTicketStatus.ARRIVED_WAITING_CLEANING,
      );
      if (arriving.length === 0) {
        throw new ConflictException('Đơn không còn phòng nào đang chờ nhận nên không lập được phụ thu.');
      }

      const allowance = await loadExtraGuestAllowance(manager, booking.id);
      const plan = planArrivedGuests(booking, tickets, arriving, input, allowance.plannedGuests);
      const extra = plan.chargeableExtra - allowance.paidExtraGuests;

      if (allowance.openInvoiceId) {
        const open = await manager
          .getRepository(BookingExtraGuestInvoice)
          .findOne({ where: { id: allowance.openInvoiceId } });
        // Bấm hai lần thì trả lại đúng phiếu vừa lập
        if (open && Number(open.extraGuestCount) === extra) return { invoice: open, booking, isNew: false };
        throw new ConflictException(
          `Đơn đang có phiếu phụ thu #${open?.invoiceCode} chờ khách trả. Hãy hủy phiếu đó trước khi lập phiếu khác.`,
        );
      }
      if (extra < 1) {
        throw new BadRequestException('Không có khách từ 9 tuổi nào vượt hóa đơn nên không cần phụ thu.');
      }
      // Kiểm tra trước khi thu tiền: phòng hết chỗ thì khách phải đặt thêm phòng, không thu phụ thu
      await assertRoomGuestLimits(manager, arriving, plan);

      const fee = await this.quoteFee(manager, booking);
      if (!fee) throw new ConflictException('Đơn thiếu giá phòng hoặc số đêm nên chưa tính được phụ thu.');

      const extraPeople = Math.max(extra, plan.arrived - plan.invoiceTotal - allowance.paidExtraGuests);
      const invoice = await this.saveInvoice(manager, booking, actor, fee, {
        kind: ExtraGuestInvoiceKind.CHECK_IN,
        bookedGuestCount: plan.invoiceTotal,
        arrivedGuestCount: plan.arrived,
        extraGuestCount: extra,
        ticketGuestCounts: arriving.map((t) => {
          const { guests, children } = plan.next.get(String(t.id))!;
          return { ticketId: String(t.id), guestCount: guests, childrenCount: children };
        }),
        roomAssignments: findExtraGuestRooms(arriving, plan, extra, extraPeople - extra),
        note: input.note,
      });
      return { invoice, booking, isNew: true };
    });

    if (isNew) this.announceIssued(invoice, booking);
    return toExtraGuestInvoiceView(invoice, []);
  }

  async saveInvoice(
    manager: EntityManager,
    booking: Booking,
    actor: Actor,
    fee: ExtraGuestFee & { baseRoomName: string },
    details: Pick<
      BookingExtraGuestInvoice,
      | 'kind'
      | 'bookedGuestCount'
      | 'arrivedGuestCount'
      | 'extraGuestCount'
      | 'ticketGuestCounts'
      | 'roomAssignments'
    > & { note?: string },
  ): Promise<BookingExtraGuestInvoice> {
    const [staff] = await manager.query('SELECT full_name AS fullName FROM users WHERE id = ?', [actor.id]);
    const repo = manager.getRepository(BookingExtraGuestInvoice);
    const invoice = await repo.save(
      repo.create({
        ...details,
        invoiceCode: `PT-${booking.bookingCode}-${randomBytes(3).toString('hex').toUpperCase()}`,
        bookingId: String(booking.id),
        hotelId: String(booking.hotelId),
        userId: String(booking.userId),
        baseRoomId: fee.baseRoomId,
        baseRoomName: fee.baseRoomName,
        pricePerNight: fee.pricePerNight.toFixed(2),
        nights: fee.nights,
        feePerGuest: fee.feePerGuest.toFixed(2),
        totalAmount: (fee.feePerGuest * details.extraGuestCount).toFixed(2),
        status: ExtraGuestInvoiceStatus.AWAITING_PAYMENT,
        note: details.note?.trim() || null,
        createdBy: String(actor.id),
        createdByName: staff?.fullName || null,
      }),
    );
    await this.addLog(
      manager,
      booking,
      actor.id,
      `Đặt ban đầu ${details.bookedGuestCount} người, thực tế ${details.arrivedGuestCount} người. Lập phiếu phụ thu #${invoice.invoiceCode} cho ${details.extraGuestCount} người: ${vnd(money(invoice.totalAmount))} (${describeAssignments(details.roomAssignments)}).`,
    );
    return invoice;
  }

  announceIssued(invoice: BookingExtraGuestInvoice, booking: Booking): void {
    this.notifyGuest(
      invoice,
      booking,
      'Phiếu phụ thu khách ở thêm',
      `Đơn #${booking.bookingCode} có thêm ${invoice.extraGuestCount} khách. Vui lòng thanh toán ${vnd(money(invoice.totalAmount))} để khách ở thêm được vào phòng.`,
      'info',
    );
    void this.sendEmail('EXTRA_GUEST_INVOICE_ISSUED', invoice, booking);
  }

  /**
   * Mỗi phiếu chỉ có một giao dịch VNPay còn mở: bấm trả ở hai tab vẫn ra cùng một giao dịch nên không trả trùng được.
   * Giao dịch cũ hết giờ thì phải hỏi VNPay cho rõ rồi mới mở giao dịch mới.
   */
  async startPayment(invoiceId: string, actor: Actor, clientIp: string) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const opened = await this.dataSource.transaction(async (manager) => {
        const { invoice, booking } = await this.lockInvoice(manager, invoiceId);
        if (String(booking.userId) !== String(actor.id)) {
          throw new ForbiddenException('Bạn không có quyền thanh toán phiếu phụ thu của khách khác.');
        }
        if (invoice.status === ExtraGuestInvoiceStatus.PAID) {
          throw new ConflictException('Phiếu phụ thu này đã được thanh toán.');
        }
        if (invoice.status === ExtraGuestInvoiceStatus.CANCELLED || !CAN_ARRIVE.includes(booking.status)) {
          throw new ConflictException('Phiếu phụ thu này không còn hiệu lực. Vui lòng hỏi quầy lễ tân.');
        }

        const pending = await this.findPendingPayments(manager, invoice.id);
        const expired = pending.find((p) => new Date(p.gatewayExpireAt).getTime() <= Date.now());
        if (expired) return { unsettled: expired };

        // Cột DATETIME không giữ mili giây, mà QueryDr đòi đúng giây tạo giao dịch
        const createDate = pending[0]
          ? new Date(pending[0].gatewayCreatedAt)
          : new Date(Math.floor(Date.now() / 1000) * 1000);
        const txnRef =
          pending[0]?.txnRef ||
          `${EXTRA_GUEST_TXN_PREFIX}${invoice.id}-${randomBytes(6).toString('hex').toUpperCase()}`;
        const { paymentUrl, paymentCutoffAt } = this.vnpayService.buildPaymentUrl({
          txnRef,
          amount: money(invoice.totalAmount),
          orderInfo: `Phu thu khach o them ${invoice.invoiceCode}`,
          ipAddr: clientIp || '127.0.0.1',
          cutoffMinutes: PAYMENT_MINUTES,
          createDate,
        });
        if (!pending[0]) {
          const repo = manager.getRepository(BookingExtraGuestPayment);
          await repo.save(
            repo.create({
              invoiceId: String(invoice.id),
              txnRef,
              amount: invoice.totalAmount,
              status: ExtraGuestPaymentStatus.PENDING,
              gatewayCreatedAt: createDate,
              gatewayExpireAt: paymentCutoffAt,
            }),
          );
        }
        return { session: { paymentUrl, txnRef, paymentCutoffAt } };
      });
      if (opened.session) return opened.session;
      if ((await this.settlePayment(opened.unsettled!)) === 'UNKNOWN') break;
    }
    throw new ConflictException(
      'Lần thanh toán trước đang được xác minh với VNPay. Quý khách vui lòng không trả lại, đợi vài phút rồi mở lại phiếu.',
    );
  }

  /** IPN của VNPay, chữ ký đã được PaymentsService kiểm tra. */
  async processVnpayIpn(query: Record<string, any>): Promise<{ RspCode: string; Message: string }> {
    const responseCode = String(query['vnp_ResponseCode'] || '');
    return await this.applyGatewayResult({
      txnRef: String(query['vnp_TxnRef'] || ''),
      amount: Number(query['vnp_Amount'] || 0) / 100,
      success: responseCode === '00' && String(query['vnp_TransactionStatus'] || responseCode) === '00',
      transactionNo: query['vnp_TransactionNo'] ? String(query['vnp_TransactionNo']) : null,
      bankCode: query['vnp_BankCode'] ? String(query['vnp_BankCode']) : null,
      paidAt: parseVnpayDate(query['vnp_PayDate']) || new Date(),
    });
  }

  async getPaymentStatusByTxnRef(txnRef: string, actor?: Actor) {
    const manager = this.dataSource.manager;
    const payment = await manager
      .getRepository(BookingExtraGuestPayment)
      .findOne({ where: { txnRef: String(txnRef) } });
    const invoice =
      payment &&
      (await manager.getRepository(BookingExtraGuestInvoice).findOne({ where: { id: payment.invoiceId } }));
    const booking =
      invoice && (await manager.getRepository(Booking).findOne({ where: { id: invoice.bookingId } }));
    if (!payment || !invoice || !booking) {
      throw new NotFoundException('Không tìm thấy giao dịch phụ thu.');
    }
    if (actor) await this.assertCanView(manager, booking, actor);
    return {
      orderKind: 'EXTRA_GUEST_SURCHARGE' as const,
      extraGuestInvoiceId: String(invoice.id),
      invoiceCode: invoice.invoiceCode,
      extraGuestCount: Number(invoice.extraGuestCount),
      bookingId: String(booking.id),
      bookingCode: booking.bookingCode,
      bookingStatus: booking.status,
      txnRef: payment.txnRef,
      amount: money(payment.amount),
      estimatedTotal: money(payment.amount),
      // Tiền trả thừa hoặc trả vào phiếu đã hủy thì đang được hoàn, không báo là thanh toán xong
      paymentStatus: payment.refundStatus ? 'REFUNDING' : payment.status,
      vnpTransactionNo: payment.vnpTransactionNo,
      paidAt: payment.paidAt,
    };
  }

  async cancelInvoice(invoiceId: string, reason: string, actor: Actor) {
    const manager = this.dataSource.manager;
    const before = await manager
      .getRepository(BookingExtraGuestInvoice)
      .findOne({ where: { id: String(invoiceId) } });
    if (!before) throw new NotFoundException('Không tìm thấy phiếu phụ thu.');
    if (before.status === ExtraGuestInvoiceStatus.AWAITING_PAYMENT) {
      const booking = await manager.getRepository(Booking).findOne({ where: { id: before.bookingId } });
      if (!booking) throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
      await assertBookingOperator(manager, booking, actor, 'CHECK_IN');
      // Hỏi VNPay trước khi hủy, để không hủy nhầm phiếu mà khách vừa trả xong
      for (const payment of await this.findPendingPayments(manager, invoiceId)) {
        if ((await this.settlePayment(payment)) === 'PAID') {
          throw new ConflictException(
            'Khách vừa thanh toán xong phiếu này nên chưa hủy. Tải lại phiếu; nếu khách không ở nữa thì hủy để hoàn tiền.',
          );
        }
      }
    }
    await this.closeInvoice(invoiceId, reason.trim(), actor);
    return await this.viewInvoice(invoiceId);
  }

  async retryRefund(invoiceId: string, actor: Actor) {
    await this.dataSource.transaction(async (manager) => {
      const { invoice, booking } = await this.lockInvoice(manager, invoiceId);
      await assertBookingOperator(manager, booking, actor, 'CHECK_IN');
      const repo = manager.getRepository(BookingExtraGuestPayment);
      const failed = (await repo.find({ where: { invoiceId: String(invoice.id) } })).filter(
        (p) => p.refundStatus === ExtraGuestRefundStatus.FAILED,
      );
      if (failed.length === 0) throw new ConflictException('Phiếu không có khoản hoàn nào cần gửi lại.');
      for (const payment of failed) {
        payment.refundStatus = ExtraGuestRefundStatus.PENDING;
        await repo.save(payment);
      }
    });
    await this.sendPendingRefunds(invoiceId);
    return await this.viewInvoice(invoiceId);
  }

  /** Chạy định kỳ: đối soát giao dịch treo, đóng phiếu của đơn đã hủy, gửi và theo dõi các khoản hoàn. */
  async sweep(): Promise<void> {
    await this.reconcileUnansweredPayments();
    await this.closeInvoicesOfEndedBookings();
    await this.sendPendingRefunds();
    await this.followUpSentRefunds();
  }

  private async applyGatewayResult(result: GatewayResult): Promise<{ RspCode: string; Message: string }> {
    const known = await this.dataSource.manager
      .getRepository(BookingExtraGuestPayment)
      .findOne({ where: { txnRef: result.txnRef } });
    if (!known) return { RspCode: '01', Message: 'Order not found' };

    const outcome = await this.dataSource.transaction(async (manager) => {
      const { invoice, booking } = await this.lockInvoice(manager, known.invoiceId);
      const repo = manager.getRepository(BookingExtraGuestPayment);
      const payment = (await repo.findOne({
        where: { id: known.id },
        lock: { mode: 'pessimistic_write' },
      }))!;

      if (Math.abs(money(payment.amount) - result.amount) > 1) {
        return { reply: { RspCode: '04', Message: 'Invalid amount' } };
      }
      if (payment.paidAt) return { reply: { RspCode: '02', Message: 'Order already confirmed' } };
      const isStillPayable =
        invoice.status === ExtraGuestInvoiceStatus.AWAITING_PAYMENT && CAN_ARRIVE.includes(booking.status);

      const done = { RspCode: '00', Message: 'Confirm Success' };
      if (!result.success) {
        payment.status = ExtraGuestPaymentStatus.FAILED;
        await repo.save(payment);
        return { reply: done };
      }

      payment.status = ExtraGuestPaymentStatus.PAID;
      payment.paidAt = result.paidAt;
      payment.vnpTransactionNo = result.transactionNo;
      payment.bankCode = result.bankCode;

      // Lưới an toàn cuối: giao dịch đã khóa một phiên cho một phiếu nên bình thường không vào nhánh này
      if (!isStillPayable) {
        payment.refundStatus = ExtraGuestRefundStatus.PENDING;
        payment.refundReason =
          invoice.status === ExtraGuestInvoiceStatus.PAID
            ? `Khách trả trùng phiếu phụ thu #${invoice.invoiceCode}`
            : `Khách trả vào phiếu phụ thu #${invoice.invoiceCode} không còn hiệu lực`;
        await repo.save(payment);
        return { reply: done, refundInvoiceId: String(invoice.id) };
      }

      await repo.save(payment);
      invoice.status = ExtraGuestInvoiceStatus.PAID;
      invoice.paidAt = result.paidAt;
      await manager.getRepository(BookingExtraGuestInvoice).save(invoice);
      await this.folioAutoPosting.recordExtraGuestSurchargePaidSafe(
        {
          bookingId: String(booking.id),
          hotelId: String(booking.hotelId),
          invoiceId: String(invoice.id),
          invoiceCode: invoice.invoiceCode,
          extraGuestCount: Number(invoice.extraGuestCount),
          amountVnd: money(invoice.totalAmount),
          transactionRef: result.transactionNo || payment.txnRef,
        },
        manager,
      );
      await this.addLog(
        manager,
        booking,
        booking.userId,
        `Khách đã trả ${vnd(money(invoice.totalAmount))} phụ thu ${invoice.extraGuestCount} khách phát sinh, đính kèm phiếu #${invoice.invoiceCode}.`,
      );
      return { reply: done, paid: { invoice, booking } };
    });

    if (outcome.paid) {
      const { invoice, booking } = outcome.paid;
      this.notifyGuest(
        invoice,
        booking,
        'Đã thanh toán phụ thu',
        `Phiếu #${invoice.invoiceCode} đã được đính kèm hóa đơn #${booking.bookingCode}. Mời quý khách gặp quầy lễ tân để vào phòng.`,
        'success',
      );
      this.notifyHotel(
        invoice,
        booking,
        `Khách đơn #${booking.bookingCode} đã trả ${vnd(money(invoice.totalAmount))} phụ thu ${invoice.extraGuestCount} người. ${
          invoice.kind === ExtraGuestInvoiceKind.IN_STAY
            ? `Hãy xác nhận khi khách vào ${describeAssignments(invoice.roomAssignments)}.`
            : `Có thể check-in ${invoice.arrivedGuestCount} khách.`
        }`,
      );
      void this.sendEmail('EXTRA_GUEST_INVOICE_PAID', invoice, booking);
    }
    if (outcome.refundInvoiceId) {
      await this.sendPendingRefunds(outcome.refundInvoiceId).catch((err) => this.logError('hoàn tiền thừa', err));
    }
    return outcome.reply;
  }

  /** `actor` bỏ trống khi hệ thống tự đóng phiếu của đơn đã hủy. */
  private async closeInvoice(invoiceId: string, reason: string, actor?: Actor): Promise<void> {
    const closed = await this.dataSource.transaction(async (manager) => {
      const { invoice, booking } = await this.lockInvoice(manager, invoiceId);
      if (actor) await assertBookingOperator(manager, booking, actor, 'CHECK_IN');
      if (invoice.status === ExtraGuestInvoiceStatus.CANCELLED) return null;

      const wasPaid = invoice.status === ExtraGuestInvoiceStatus.PAID;
      if (wasPaid && actor) await this.assertExtraGuestsNotInRoom(manager, invoice, booking);
      const [open] = wasPaid ? [] : await this.findPendingPayments(manager, invoice.id);
      if (open) {
        throw new ConflictException(
          new Date(open.gatewayExpireAt).getTime() > Date.now()
            ? `Khách đang mở trang thanh toán VNPay của phiếu này. Nhờ khách bấm hủy giao dịch trên trang đó, hoặc đợi tới ${clock(open.gatewayExpireAt)} rồi hủy phiếu.`
            : 'Khách vừa mở thanh toán phiếu này, hệ thống đang xác minh với VNPay. Đợi vài phút rồi hủy lại.',
        );
      }

      invoice.status = ExtraGuestInvoiceStatus.CANCELLED;
      invoice.cancelledAt = new Date();
      invoice.cancelledBy = actor ? String(actor.id) : null;
      invoice.cancelReason = reason;
      await manager.getRepository(BookingExtraGuestInvoice).save(invoice);

      if (wasPaid) {
        const repo = manager.getRepository(BookingExtraGuestPayment);
        const payments = await repo.find({ where: { invoiceId: String(invoice.id) } });
        for (const payment of payments.filter((p) => p.paidAt && !p.refundStatus)) {
          payment.refundStatus = ExtraGuestRefundStatus.PENDING;
          payment.refundReason = `Hủy phiếu phụ thu #${invoice.invoiceCode}: ${reason}`.slice(0, 500);
          await repo.save(payment);
        }
      }
      await this.addLog(
        manager,
        booking,
        actor?.id || null,
        `Hủy phiếu phụ thu #${invoice.invoiceCode}${wasPaid ? `, hoàn lại khách ${vnd(money(invoice.totalAmount))}` : ''}. Lý do: ${reason}`,
      );
      return { invoice, booking, wasPaid };
    });
    if (!closed) return;

    this.notifyGuest(
      closed.invoice,
      closed.booking,
      'Phiếu phụ thu đã hủy',
      closed.wasPaid
        ? `Phiếu #${closed.invoice.invoiceCode} đã hủy, ${vnd(money(closed.invoice.totalAmount))} đang được hoàn về tài khoản quý khách đã dùng để trả.`
        : `Phiếu #${closed.invoice.invoiceCode} đã hủy, quý khách không cần thanh toán nữa.`,
      'info',
    );
    if (closed.wasPaid) await this.sendPendingRefunds(invoiceId);
  }

  /** Khách của phiếu đã vào phòng thì không hủy phiếu để hoàn tiền được nữa. */
  private async assertExtraGuestsNotInRoom(
    manager: EntityManager,
    invoice: BookingExtraGuestInvoice,
    booking: Booking,
  ): Promise<void> {
    let isInRoom = Boolean(invoice.admittedAt);
    if (invoice.kind !== ExtraGuestInvoiceKind.IN_STAY) {
      const guests = summarizeOrderGuests(await findOrderTickets(manager, booking.id), booking.totalGuests);
      const { paidExtraGuests } = await loadExtraGuestAllowance(manager, booking.id);
      isInRoom =
        guests.arrivedGuestCount - guests.arrivedChildrenCount >
        guests.bookedGuestCount -
          guests.bookedChildrenCount +
          paidExtraGuests -
          Number(invoice.extraGuestCount);
    }
    if (isInRoom) {
      throw new ConflictException('Khách phát sinh đã nhận phòng nên không hủy được phiếu phụ thu này.');
    }
  }

  private async findPendingPayments(manager: EntityManager, invoiceId: string) {
    return await manager.getRepository(BookingExtraGuestPayment).find({
      where: { invoiceId: String(invoiceId), status: ExtraGuestPaymentStatus.PENDING },
      order: { id: 'ASC' },
    });
  }

  private async sendPendingRefunds(invoiceId?: string): Promise<void> {
    const pending = await this.dataSource.manager.getRepository(BookingExtraGuestPayment).find({
      where: { refundStatus: ExtraGuestRefundStatus.PENDING, ...(invoiceId ? { invoiceId: String(invoiceId) } : {}) },
      order: { id: 'ASC' },
      take: 20,
    });
    for (const { id } of pending) {
      try {
        await this.sendRefund(id);
      } catch (err) {
        this.logError(`gửi lệnh hoàn #${id}`, err);
      }
    }
  }

  private async sendRefund(paymentId: string): Promise<void> {
    // Đổi sang SENDING và lưu trước khi gọi VNPay: hai luồng chạy cùng lúc cũng chỉ một luồng gửi được
    const payment = await this.updatePayment(paymentId, (p) => {
      if (p.refundStatus !== ExtraGuestRefundStatus.PENDING) return false;
      p.refundStatus = ExtraGuestRefundStatus.SENDING;
      // Mỗi lần gửi thật là một mã riêng, nếu không RefundService trả lại kết quả của lần đã bị từ chối
      p.refundAttempt = Number(p.refundAttempt || 0) + 1;
      p.refundSentAt = new Date();
      p.refundError = null;
    });
    if (!payment) return;

    const outcome = await this.refundService.processRefund({
      txnRef: payment.txnRef,
      amount: money(payment.amount),
      transactionNo: payment.vnpTransactionNo || undefined,
      transactionDate: payment.gatewayCreatedAt,
      reason: payment.refundReason || 'Hoàn phụ thu khách ở thêm',
      idempotencyKey: `extra_guest_refund:${payment.id}:${payment.refundAttempt}`,
    });
    // Mã 94: VNPay đang giữ một lệnh hoàn trước đó của giao dịch này, phải đối soát chứ chưa phải bị từ chối
    const isAlreadyInProgress = String(outcome.data?.vnp_ResponseCode || '') === '94';
    const status = !outcome.success
      ? outcome.outcomeStatus === 'UNKNOWN_RECONCILE' || isAlreadyInProgress
        ? ExtraGuestRefundStatus.UNKNOWN
        : ExtraGuestRefundStatus.FAILED
      : outcome.outcomeStatus === 'SANDBOX_ACCEPTED'
        ? ExtraGuestRefundStatus.ACCEPTED
        : ExtraGuestRefundStatus.DONE;
    await this.finishRefund(payment.id, status, outcome.providerRef || null, outcome.error || null);
  }

  private async finishRefund(
    paymentId: string,
    status: ExtraGuestRefundStatus,
    providerRef: string | null,
    error: string | null,
  ): Promise<void> {
    const payment = await this.updatePayment(paymentId, (p) => {
      if (p.refundStatus === ExtraGuestRefundStatus.DONE) return false;
      p.refundStatus = status;
      p.refundRef = providerRef || p.refundRef || null;
      p.refundError = error ? error.slice(0, 500) : null;
    });
    if (!payment || status !== ExtraGuestRefundStatus.DONE) return;

    const manager = this.dataSource.manager;
    const invoice = await manager
      .getRepository(BookingExtraGuestInvoice)
      .findOne({ where: { id: payment.invoiceId } });
    if (!invoice) return;
    // Khoản trả trùng / trả vào phiếu đã hủy chưa từng ghi sổ nên không có gì để đảo
    const wasRecorded =
      invoice.paidAt && new Date(invoice.paidAt).getTime() === new Date(payment.paidAt!).getTime();
    if (invoice.status === ExtraGuestInvoiceStatus.CANCELLED && wasRecorded) {
      await this.folioAutoPosting.recordGatewayCancellationRefundSafe({
        bookingId: String(invoice.bookingId),
        hotelId: String(invoice.hotelId),
        sourceType: 'EXTRA_GUEST_SURCHARGE_CANCELLATION',
        sourceId: String(invoice.id),
        refundGatewayVnd: money(payment.amount),
        description: `Phụ thu khách ở thêm #${invoice.invoiceCode}`,
      });
    }
    this.realtimeGateway.emitSystemNotification({
      id: `extra-guest-refund-${payment.id}`,
      title: 'Đã hoàn tiền phụ thu',
      message: `${vnd(money(payment.amount))} của phiếu #${invoice.invoiceCode} đã được hoàn về tài khoản quý khách.`,
      type: 'success',
      timestamp: new Date().toISOString(),
      userId: invoice.userId,
      data: { bookingId: String(invoice.bookingId) },
    });
  }

  private async followUpSentRefunds(): Promise<void> {
    const repo = this.dataSource.manager.getRepository(BookingExtraGuestPayment);
    const waiting = await repo.find({
      where: {
        refundStatus: In([
          ExtraGuestRefundStatus.SENDING,
          ExtraGuestRefundStatus.ACCEPTED,
          ExtraGuestRefundStatus.UNKNOWN,
        ]),
      },
      order: { updatedAt: 'ASC' },
      take: 20,
    });
    for (const payment of waiting) {
      if (
        payment.refundStatus === ExtraGuestRefundStatus.SENDING &&
        Date.now() - new Date(payment.refundSentAt || 0).getTime() < REFUND_SEND_TIMEOUT_MS
      ) {
        continue;
      }
      try {
        const reply = await this.vnpayService.queryDr({
          txnRef: payment.txnRef,
          transactionDate: payment.gatewayCreatedAt,
        });
        // Mỗi giao dịch chỉ có đúng một lệnh hoàn toàn phần, nên dòng hoàn VNPay trả về chắc chắn là của lệnh này
        const isRefundRow = ['02', '03'].includes(String(reply?.vnp_TransactionType || ''));
        const state = String(reply?.vnp_TransactionStatus || '');
        const ref = reply?.vnp_TransactionNo ? String(reply.vnp_TransactionNo) : null;
        // VNPay chưa thấy lệnh hoàn nào: gửi lại an toàn, vì lệnh trùng sẽ vượt số tiền gốc và bị VNPay từ chối
        if (
          !isRefundRow &&
          String(reply?.vnp_ResponseCode || '') === '00' &&
          state === '00' &&
          payment.refundStatus !== ExtraGuestRefundStatus.ACCEPTED &&
          Date.now() - new Date(payment.refundSentAt || 0).getTime() >= REFUND_SEND_TIMEOUT_MS
        ) {
          await this.updatePayment(payment.id, (p) => {
            if (p.refundStatus !== payment.refundStatus) return false;
            p.refundStatus = ExtraGuestRefundStatus.PENDING;
          });
          continue;
        }
        let next = ExtraGuestRefundStatus.UNKNOWN;
        if (isRefundRow && state === '00') next = ExtraGuestRefundStatus.DONE;
        else if (isRefundRow && state === '09') next = ExtraGuestRefundStatus.FAILED;
        else if (isRefundRow || payment.refundStatus === ExtraGuestRefundStatus.ACCEPTED) {
          next = ExtraGuestRefundStatus.ACCEPTED;
        }
        await this.finishRefund(
          payment.id,
          next,
          isRefundRow ? ref : null,
          next === ExtraGuestRefundStatus.FAILED ? 'Ngân hàng từ chối hoàn tiền (mã 09).' : payment.refundError,
        );
      } catch (err) {
        this.logError(`đối soát khoản hoàn #${payment.id}`, err);
      }
    }
  }

  /** Khách đã trả nhưng IPN không tới: hỏi lại VNPay sau khi phiên thanh toán hết giờ. */
  private async reconcileUnansweredPayments(): Promise<void> {
    const overdue = await this.dataSource.manager.getRepository(BookingExtraGuestPayment).find({
      where: {
        status: ExtraGuestPaymentStatus.PENDING,
        gatewayExpireAt: Between(new Date(Date.now() - RECONCILE_WINDOW_MS), new Date()),
      },
      order: { gatewayExpireAt: 'ASC' },
      take: 20,
    });
    for (const payment of overdue) await this.settlePayment(payment);
  }

  /** Hỏi VNPay kết quả thật của một giao dịch. Không rõ thì trả UNKNOWN, nơi gọi không được thu lại hay hủy phiếu. */
  private async settlePayment(
    payment: BookingExtraGuestPayment,
  ): Promise<'PAID' | 'CLOSED' | 'UNKNOWN'> {
    try {
      const reply = await this.vnpayService.queryDr({
        txnRef: payment.txnRef,
        transactionDate: payment.gatewayCreatedAt,
      });
      const responseCode = String(reply?.vnp_ResponseCode || '');
      const state = String(reply?.vnp_TransactionStatus || '');
      if (responseCode === '00' && state === '00') {
        const { RspCode } = await this.applyGatewayResult({
          txnRef: payment.txnRef,
          amount: Number(reply.vnp_Amount || 0) / 100,
          success: true,
          transactionNo: reply.vnp_TransactionNo ? String(reply.vnp_TransactionNo) : null,
          bankCode: reply.vnp_BankCode ? String(reply.vnp_BankCode) : null,
          paidAt: parseVnpayDate(reply.vnp_PayDate) || new Date(),
        });
        return RspCode === '00' || RspCode === '02' ? 'PAID' : 'UNKNOWN';
      }
      const overdueMs = Date.now() - new Date(payment.gatewayExpireAt).getTime();
      // 91: khách chưa hề mở giao dịch; 02: thất bại; 01: còn dở dang, phải chờ thêm một lúc sau giờ hết hạn
      const isOver =
        (responseCode === '91' && overdueMs > 0) ||
        (responseCode === '00' &&
          (state === '02' || (state === '01' && overdueMs > UNFINISHED_GRACE_MS)));
      if (!isOver) return 'UNKNOWN';
      const closed = await this.updatePayment(payment.id, (p) => {
        if (p.status !== ExtraGuestPaymentStatus.PENDING) return false;
        p.status = ExtraGuestPaymentStatus.EXPIRED;
      });
      return closed ? 'CLOSED' : 'UNKNOWN';
    } catch (err) {
      this.logError(`đối soát giao dịch ${payment.txnRef}`, err);
      return 'UNKNOWN';
    }
  }

  private async closeInvoicesOfEndedBookings(): Promise<void> {
    const rows: Array<{ id: string | number }> = await this.dataSource.query(
      `SELECT i.id
       FROM booking_extra_guest_invoices i
       INNER JOIN bookings b ON b.id = i.booking_id
       WHERE (i.status = 'AWAITING_PAYMENT'
              AND b.status IN ('CANCELLED', 'REJECTED', 'COMPLETED', 'CLOSED_NO_SHOW')
              AND NOT EXISTS (SELECT 1 FROM booking_extra_guest_payments p
                              WHERE p.invoice_id = i.id AND p.status = 'PENDING'))
          OR (i.status = 'PAID' AND b.status IN ('CANCELLED', 'REJECTED'))
       ORDER BY i.id ASC
       LIMIT 20`,
    );
    for (const { id } of rows) {
      try {
        await this.closeInvoice(String(id), 'Đơn đặt phòng đã kết thúc hoặc đã hủy');
      } catch (err) {
        this.logError(`đóng phiếu phụ thu #${id}`, err);
      }
    }
  }

  /** Tính theo số đêm còn lại; khách đang làm thủ tục nhận phòng luôn tính ít nhất 1 đêm. */
  async quoteFee(manager: EntityManager, booking: Booking, minNights = 1) {
    const fee = computeExtraGuestFee(
      await manager.getRepository(BookingRoom).find({ where: { bookingId: String(booking.id) } }),
      nightsUntilCheckOut(booking, minNights),
    );
    if (!fee) return null;
    const room = await manager.getRepository(Room).findOne({ where: { id: fee.baseRoomId } });
    return { ...fee, baseRoomName: room?.name || `Loại phòng #${fee.baseRoomId}` };
  }

  /** Mọi luồng khóa theo thứ tự: đơn đặt phòng → phiếu → giao dịch, để không khóa chéo nhau. */
  async lockBooking(manager: EntityManager, bookingId: string): Promise<Booking> {
    const booking = await manager
      .getRepository(Booking)
      .findOne({ where: { id: String(bookingId) }, lock: { mode: 'pessimistic_write' } });
    if (!booking) throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    return booking;
  }

  async lockInvoice(manager: EntityManager, invoiceId: string) {
    const repo = manager.getRepository(BookingExtraGuestInvoice);
    const found = await repo.findOne({ where: { id: String(invoiceId) } });
    if (!found) throw new NotFoundException('Không tìm thấy phiếu phụ thu.');
    const booking = await this.lockBooking(manager, found.bookingId);
    const invoice = (await repo.findOne({
      where: { id: String(invoiceId) },
      lock: { mode: 'pessimistic_write' },
    }))!;
    return { invoice, booking };
  }

  /** `change` trả về false khi dòng không còn ở trạng thái cần xử lý. */
  private async updatePayment(
    paymentId: string,
    change: (payment: BookingExtraGuestPayment) => boolean | void,
  ): Promise<BookingExtraGuestPayment | null> {
    return await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(BookingExtraGuestPayment);
      const payment = await repo.findOne({
        where: { id: String(paymentId) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!payment || change(payment) === false) return null;
      return await repo.save(payment);
    });
  }

  async viewInvoice(invoiceId: string) {
    const manager = this.dataSource.manager;
    const invoice = await manager
      .getRepository(BookingExtraGuestInvoice)
      .findOne({ where: { id: String(invoiceId) } });
    if (!invoice) throw new NotFoundException('Không tìm thấy phiếu phụ thu.');
    return toExtraGuestInvoiceView(
      invoice,
      await manager.getRepository(BookingExtraGuestPayment).find({ where: { invoiceId: String(invoice.id) } }),
    );
  }

  private async assertCanView(manager: EntityManager, booking: Booking, actor: Actor): Promise<void> {
    if (actor.role === 'ADMIN') return;
    if (actor.role === 'CUSTOMER') {
      if (String(booking.userId) === String(actor.id)) return;
    } else if (actor.role === 'EMPLOYEE') {
      const [staff] = await manager.query(
        `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
        [booking.hotelId, actor.id],
      );
      if (staff) return;
    }
    throw new ForbiddenException('Bạn không có quyền xem phụ thu của đơn này.');
  }

  async addLog(
    manager: EntityManager,
    booking: Booking,
    changedBy: string | null,
    note: string,
  ): Promise<void> {
    const repo = manager.getRepository(BookingStatusLog);
    await repo.save(
      repo.create({
        bookingId: String(booking.id),
        changedBy: changedBy ? String(changedBy) : null,
        actorType: changedBy ? 'USER' : 'SYSTEM',
        oldStatus: booking.status,
        newStatus: booking.status,
        note: note.slice(0, 500),
      }),
    );
  }

  private notifyGuest(
    invoice: BookingExtraGuestInvoice,
    booking: Booking,
    title: string,
    message: string,
    type: 'info' | 'success',
  ): void {
    this.realtimeGateway.emitSystemNotification({
      id: `extra-guest-${invoice.id}-${invoice.status}`,
      title,
      message,
      type,
      timestamp: new Date().toISOString(),
      userId: booking.userId,
      data: { bookingId: String(booking.id), extraGuestInvoiceId: String(invoice.id) },
    });
  }

  private notifyHotel(invoice: BookingExtraGuestInvoice, booking: Booking, message: string): void {
    this.realtimeGateway.emitSystemNotification({
      id: `extra-guest-hotel-${invoice.id}-${invoice.status}`,
      title: 'Khách đã trả phụ thu',
      message,
      type: 'success',
      timestamp: new Date().toISOString(),
      hotelId: booking.hotelId,
      data: { bookingId: String(booking.id), extraGuestInvoiceId: String(invoice.id) },
    });
  }

  private async sendEmail(
    kind: 'EXTRA_GUEST_INVOICE_ISSUED' | 'EXTRA_GUEST_INVOICE_PAID',
    invoice: BookingExtraGuestInvoice,
    booking: Booking,
  ): Promise<void> {
    try {
      const [user] = await this.dataSource.query('SELECT email FROM users WHERE id = ?', [booking.userId]);
      const [hotel] = await this.dataSource.query('SELECT name FROM hotels WHERE id = ?', [booking.hotelId]);
      await this.emailService.enqueueOrSendOnce({
        dispatchKey: `${kind}:${invoice.id}`,
        notificationKind: kind,
        recipientEmail: user?.email || booking.contactEmail,
        bookingId: String(booking.id),
        referenceCode: invoice.invoiceCode,
        payload: {
          isPaid: kind === 'EXTRA_GUEST_INVOICE_PAID',
          customerName: booking.contactName,
          hotelName: hotel?.name || 'Khách sạn',
          bookingCode: booking.bookingCode,
          invoiceCode: invoice.invoiceCode,
          bookedGuestCount: Number(invoice.bookedGuestCount),
          arrivedGuestCount: Number(invoice.arrivedGuestCount),
          extraGuestCount: Number(invoice.extraGuestCount),
          baseRoomName: invoice.baseRoomName,
          pricePerNight: money(invoice.pricePerNight),
          nights: Number(invoice.nights),
          feePerGuest: money(invoice.feePerGuest),
          totalAmount: money(invoice.totalAmount),
        },
      });
    } catch (err) {
      this.logError(`gửi email phiếu #${invoice.invoiceCode}`, err);
    }
  }

  private logError(what: string, err: unknown): void {
    this.logger.error(`Lỗi ${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Giờ VNPay dạng yyyyMMddHHmmss theo giờ Việt Nam. */
function parseVnpayDate(value: unknown): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(value || ''));
  return m ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+07:00`) : null;
}

function nightsUntilCheckOut(booking: Booking, minNights: number): number | undefined {
  if (!booking.checkOutAt) return undefined;
  const dayOf = (value: Date) => Date.parse(toLocalHotelDate(value));
  const left = Math.round((dayOf(new Date(booking.checkOutAt)) - dayOf(new Date())) / 86_400_000);
  return Math.max(minNights, left);
}
