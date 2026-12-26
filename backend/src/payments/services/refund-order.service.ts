import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Brackets, DataSource, EntityManager } from 'typeorm';
import { Booking } from '../../bookings/entities/booking.entity';
import { runWithDeadlockRetry } from '../../common/database/transaction-retry.helper';
import { OutboxService } from '../../outbox/outbox.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import {
  BookingRefundOrder,
  RefundOrderStatus,
} from '../entities/booking-refund-order.entity';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../entities/payment-transaction.entity';
import { createRefundOrderOnce, loadReservedRefundByPayment } from '../refund-ledger';
import { VnpayService } from '../vnpay.service';

const MINUTE = 60_000;
/** Lâu hơn thời gian một lời gọi HTTP có thể treo, để không có 2 tiến trình cùng gửi một lệnh. */
const LEASE_MS = 10 * MINUTE;
/** VNPay chặn yêu cầu lặp trong 5 phút (mã 94), nên chờ dài hơn mốc đó rồi mới gửi lại. */
const RESEND_WAIT_MS = 6 * MINUTE;
const MAX_SENDS_PER_GENERATION = 5;
/** Quá mốc này mà VNPay chưa báo tiền về thì gắn cờ để nhân viên tra cứu. */
const ACCEPTED_ALERT_MS = 24 * 60 * MINUTE;

/** Mã từ chối dứt khoát: chắc chắn VNPay KHÔNG tạo lệnh hoàn. */
const DEFINITE_REJECT_CODES = new Set(['02', '03', '04', '13', '91', '93', '95', '97']);

type GatewayReply = Record<string, unknown> | null;

type Decision = { codes?: { response: string; status: string } } & (
  | { to: 'SETTLED'; providerRef: string | null }
  | { to: 'ACCEPTED'; providerRef: string | null }
  | { to: 'UNKNOWN'; error: string; needsStaff?: boolean }
  | { to: 'QUEUED'; error: string; waitMs: number; newRequestId?: boolean }
  | { to: 'REJECTED'; error: string }
  | { to: 'KEEP'; error?: string; needsStaff?: boolean }
);

/**
 * NƠI DUY NHẤT gửi lệnh hoàn tiền đặt phòng sang VNPay & chốt kết quả.
 *
 * - Mỗi lệnh được giữ chỗ (lease) bằng khóa dòng trong database trước khi gọi cổng, nên outbox và bộ quét
 *   chạy song song vẫn chỉ gửi 1 lần.
 * - "VNPay đã nhận lệnh" (05/06) KHÁC "tiền đã về": chỉ khi VNPay báo giao dịch hoàn thành công (00), hoặc nhân viên
 *   tra cứu và xác nhận, thì lệnh mới SETTLED, `refundAmount` mới được cộng và khách mới nhận email thành công.
 * - Khi mất mạng giữa chừng thì đối soát bằng QueryDr trước. Chỉ tự gửi lại nếu một lệnh trùng chắc chắn bị
 *   VNPay từ chối (vượt số tiền gốc); nếu không, giao nhân viên kiểm tra.
 */
@Injectable()
export class RefundOrderService {
  private readonly logger = new Logger(RefundOrderService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly vnpayService: VnpayService,
    private readonly outboxService: OutboxService,
    @Optional() private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  /** Admin hoàn một khoản ngoài luồng hủy đơn; dùng chung sổ nên không thể chồng lên lệnh hoàn đang chạy. */
  async createAdminRefund(params: {
    paymentId: string;
    amount: number;
    reason: string;
    adminId: string;
  }): Promise<BookingRefundOrder> {
    const amount = Math.round(Number(params.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Số tiền hoàn phải lớn hơn 0.');
    }
    const order = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const payment = await manager.getRepository(PaymentTransaction).findOne({
          where: { id: params.paymentId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!payment || payment.status !== PaymentTransactionStatus.PAID) {
          throw new ConflictException('Giao dịch không ở trạng thái đã thanh toán nên không thể hoàn tiền.');
        }
        const reserved = await loadReservedRefundByPayment(manager, [params.paymentId]);
        const inFlight = reserved.get(params.paymentId) || 0;
        if (inFlight > 0) {
          throw new ConflictException('Giao dịch này đang có lệnh hoàn chưa xong, vui lòng đợi kết quả.');
        }
        const refunded = vnd(payment.refundAmount);
        if (refunded + amount > vnd(payment.amount)) {
          throw new BadRequestException(
            `Chỉ còn ${(vnd(payment.amount) - refunded).toLocaleString('vi-VN')}đ có thể hoàn.`,
          );
        }
        return await createRefundOrderOnce(manager, {
          idempotencyKey: `admin:${params.paymentId}:${refunded}:${amount}`,
          bookingId: String(payment.bookingId),
          paymentId: params.paymentId,
          txnRef: payment.txnRef,
          amount,
          reason: params.reason,
        });
      },
      { contextName: 'RefundOrderService.createAdminRefund' },
    );
    this.logger.log(`[RefundOrder] Admin ${params.adminId} tạo lệnh hoàn #${order.id}`);
    return (await this.processOrder(String(order.id))) || order;
  }

  async processOrdersOfRequest(requestId: string): Promise<void> {
    const orders = await this.dataSource
      .getRepository(BookingRefundOrder)
      .find({ where: { requestId: String(requestId) }, order: { id: 'ASC' } });
    for (const order of orders) await this.processOrder(String(order.id));
  }

  async sweepDueOrders(limit = 15): Promise<{ scanned: number; settledCount: number }> {
    const now = new Date();
    const due = await this.dataSource
      .getRepository(BookingRefundOrder)
      .createQueryBuilder('o')
      .where('o.status IN (:...open)', {
        open: [
          RefundOrderStatus.QUEUED,
          RefundOrderStatus.SENDING,
          RefundOrderStatus.ACCEPTED,
          RefundOrderStatus.UNKNOWN,
        ],
      })
      .andWhere(
        new Brackets((w) =>
          w.where('o.next_attempt_at IS NULL').orWhere('o.next_attempt_at <= :now', { now }),
        ),
      )
      .andWhere(
        new Brackets((w) =>
          w.where('o.lease_until IS NULL').orWhere('o.lease_until <= :now', { now }),
        ),
      )
      .orderBy('o.next_attempt_at', 'ASC')
      .addOrderBy('o.id', 'ASC')
      .take(limit)
      .getMany();

    let settledCount = 0;
    for (const order of due) {
      const result = await this.processOrder(String(order.id));
      if (result?.status === RefundOrderStatus.SETTLED) settledCount += 1;
    }
    return { scanned: due.length, settledCount };
  }

  /** Đưa một lệnh tiến thêm 1 bước (gửi hoặc đối soát). Trả về null nếu tiến trình khác đang giữ hoặc chưa đến hạn. */
  async processOrder(orderId: string): Promise<BookingRefundOrder | null> {
    const claim = await this.claim(orderId);
    if (!claim) return null;

    const decision =
      claim.action === 'SEND'
        ? await this.sendToGateway(claim.order, claim.payment, claim.hasOtherRefund)
        : await this.queryGateway(claim.order, claim.payment);

    return await this.applyDecision(orderId, claim.token, claim.action, decision);
  }

  // ---------------------------------------------------------------------------
  // Bước 1: giữ chỗ
  // ---------------------------------------------------------------------------
  private async claim(orderId: string): Promise<{
    order: BookingRefundOrder;
    payment: PaymentTransaction;
    action: 'SEND' | 'QUERY';
    token: string;
    hasOtherRefund: boolean;
  } | null> {
    return await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const locked = await this.lockOrderWithPayment(manager, orderId);
        if (!locked) return null;
        const { order, payment } = locked;
        const now = new Date();

        if (
          order.status === RefundOrderStatus.SETTLED ||
          order.status === RefundOrderStatus.REJECTED ||
          (order.leaseUntil && new Date(order.leaseUntil) > now) ||
          (order.nextAttemptAt && new Date(order.nextAttemptAt) > now)
        ) {
          return null;
        }

        const repo = manager.getRepository(BookingRefundOrder);
        const others = await this.loadOtherOrders(manager, order, true);
        let action: 'SEND' | 'QUERY' = 'QUERY';

        if (order.status === RefundOrderStatus.QUEUED) {
          // Hai lệnh cùng giao dịch mà lệnh trước chưa rõ kết quả thì phải chờ, nếu không sẽ không đối soát nổi
          const blocked = others.some(
            (o) =>
              o.status === RefundOrderStatus.SENDING || o.status === RefundOrderStatus.UNKNOWN,
          );
          if (blocked) {
            order.nextAttemptAt = new Date(now.getTime() + MINUTE);
            await repo.save(order);
            return null;
          }

          const committed =
            vnd(payment.refundAmount) +
            others
              .filter((o) => o.status !== RefundOrderStatus.SETTLED)
              .reduce((sum, o) => sum + vnd(o.amount), 0);
          if (committed + vnd(order.amount) > vnd(payment.amount)) {
            order.status = RefundOrderStatus.REJECTED;
            order.needsStaff = 1;
            order.lastError =
              'Tổng tiền hoàn vượt quá số tiền khách đã thanh toán nên hệ thống không gửi lệnh.';
            await repo.save(order);
            this.logger.error(`[RefundOrder] #${order.id} vượt số tiền đã thu, đã chặn.`);
            return null;
          }

          action = 'SEND';
          order.status = RefundOrderStatus.SENDING;
          order.sendCount = Number(order.sendCount || 0) + 1;
          order.lastSentAt = now;
        } else {
          if (order.status === RefundOrderStatus.SENDING) {
            // Lease đã hết hạn: tiến trình chết sau khi có thể đã gửi lệnh
            order.status = RefundOrderStatus.UNKNOWN;
            order.hadUnknownSend = 1;
          }
          order.queryCount = Number(order.queryCount || 0) + 1;
        }

        const token = randomUUID();
        order.leaseToken = token;
        order.leaseUntil = new Date(now.getTime() + LEASE_MS);
        await repo.save(order);

        return {
          order: { ...order },
          payment: { ...payment },
          action,
          token,
          hasOtherRefund: vnd(payment.refundAmount) > 0 || others.length > 0,
        };
      },
      { contextName: 'RefundOrderService.claim' },
    );
  }

  // ---------------------------------------------------------------------------
  // Bước 2: gọi VNPay (ngoài transaction)
  // ---------------------------------------------------------------------------
  private async sendToGateway(
    order: BookingRefundOrder,
    payment: PaymentTransaction,
    hasOtherRefund: boolean,
  ): Promise<Decision> {
    const amount = vnd(order.amount);
    // Đã có lệnh hoàn khác trên giao dịch thì bắt buộc dùng '03' (VNPay trả mã 04 nếu dùng '02')
    const transactionType: '02' | '03' =
      amount === vnd(payment.amount) && !hasOtherRefund ? '02' : '03';

    let reply: GatewayReply = null;
    const decide = (decision: Decision): Decision => ({ ...decision, codes: codesOf(reply) });
    try {
      const dates = transactionDateCandidates(payment);
      for (let i = 0; i < dates.length; i += 1) {
        reply = await this.vnpayService.refund({
          txnRef: payment.txnRef,
          amount,
          transactionNo: payment.vnpTransactionNo || '',
          transactionDate: dates[i],
          createBy: 'SYSTEM_REFUND_WORKER',
          transactionType,
          requestId: `${order.idempotencyKey}:g${order.generation}:d${i}`,
        });
        // 91 = không tìm thấy giao dịch, tức chắc chắn chưa hoàn gì -> an toàn để thử mốc thời gian kế tiếp
        if (code(reply) !== '91') break;
      }
    } catch (err) {
      return decide({ to: 'UNKNOWN', error: errorText(err) });
    }

    const responseCode = code(reply);
    const status = text(reply?.vnp_TransactionStatus);
    const providerRef = gatewayRefOf(reply);
    const message = `VNPay trả mã ${responseCode || '?'}: ${text(reply?.vnp_Message) || 'không có mô tả'}`;

    if (responseCode === '00') {
      if (status === '00') return decide({ to: 'SETTLED', providerRef });
      if (status === '09') {
        return decide({ to: 'REJECTED', error: 'Ngân hàng / VNPay từ chối giao dịch hoàn trả (mã 09).' });
      }
      return decide({ to: 'ACCEPTED', providerRef });
    }

    if (responseCode === '94' || DEFINITE_REJECT_CODES.has(responseCode)) {
      // Từng gửi mà không rõ kết quả rồi nay bị từ chối (trùng / vượt số tiền) => rất có thể lần trước đã thành công
      if (order.hadUnknownSend) {
        return decide({ to: 'UNKNOWN', error: message, needsStaff: true });
      }
      if (responseCode === '94') {
        return decide(
          Number(order.sendCount) >= MAX_SENDS_PER_GENERATION
            ? { to: 'REJECTED', error: message }
            : { to: 'QUEUED', error: message, waitMs: RESEND_WAIT_MS, newRequestId: true },
        );
      }
      return decide({ to: 'REJECTED', error: message });
    }

    return decide({ to: 'UNKNOWN', error: message });
  }

  private async queryGateway(
    order: BookingRefundOrder,
    payment: PaymentTransaction,
  ): Promise<Decision> {
    let reply: GatewayReply = null;
    const decide = (decision: Decision): Decision => ({ ...decision, codes: codesOf(reply) });
    try {
      for (const transactionDate of transactionDateCandidates(payment)) {
        reply = await this.vnpayService.queryDr({ txnRef: payment.txnRef, transactionDate });
        if (code(reply) !== '91') break;
      }
    } catch (err) {
      return decide({ to: 'KEEP', error: errorText(err) });
    }
    if (code(reply) !== '00') {
      return decide({ to: 'KEEP', error: `QueryDr trả mã ${code(reply) || '?'}` });
    }

    const others = await this.loadOtherOrders(this.dataSource.manager, order, false);
    const status = text(reply?.vnp_TransactionStatus);
    const type = text(reply?.vnp_TransactionType);
    const gatewayRef = gatewayRefOf(reply);
    const isRefundRow = type === '02' || type === '03';
    const isOnlyRefund = others.length === 0 && vnd(payment.refundAmount) === 0;

    if (isRefundRow && this.belongsToOrder(order, others, reply, isOnlyRefund)) {
      if (status === '00') return decide({ to: 'SETTLED', providerRef: gatewayRef });
      if (status === '09') {
        return decide({ to: 'REJECTED', error: 'Ngân hàng / VNPay từ chối giao dịch hoàn trả (mã 09).' });
      }
      if (status === '05' || status === '06' || status === '01') {
        return decide({ to: 'ACCEPTED', providerRef: gatewayRef });
      }
    }

    // VNPay báo "đang hoàn" trên giao dịch gốc. Chỉ gán cho lệnh này khi nó là lệnh hoàn duy nhất.
    if (!isRefundRow && (status === '05' || status === '06') && isOnlyRefund) {
      return decide({ to: 'ACCEPTED', providerRef: order.providerRef });
    }

    if (order.status === RefundOrderStatus.ACCEPTED) return decide({ to: 'KEEP' });

    // UNKNOWN và VNPay không thấy lệnh hoàn nào trên giao dịch gốc
    if (!isRefundRow && status === '00') {
      const elapsed = Date.now() - new Date(order.lastSentAt || order.createdAt).getTime();
      if (elapsed < RESEND_WAIT_MS) return decide({ to: 'KEEP' });

      // Gửi lại chỉ an toàn khi lệnh trùng (nếu có) sẽ vượt số tiền gốc và bị VNPay từ chối bằng mã 02
      const alreadyCommitted =
        vnd(payment.refundAmount) +
        others
          .filter((o) => o.status === RefundOrderStatus.ACCEPTED)
          .reduce((sum, o) => sum + vnd(o.amount), 0);
      const duplicateWouldBeRefused =
        alreadyCommitted + 2 * vnd(order.amount) > vnd(payment.amount);
      if (duplicateWouldBeRefused && Number(order.sendCount) < MAX_SENDS_PER_GENERATION) {
        return decide({ to: 'QUEUED', error: 'VNPay chưa ghi nhận lệnh hoàn, gửi lại.', waitMs: 0 });
      }
      return decide({
        to: 'KEEP',
        error:
          'Mất kết nối khi gửi lệnh và VNPay chưa hiển thị lệnh hoàn. Cần nhân viên tra cứu trên cổng VNPay để tránh hoàn trùng.',
        needsStaff: true,
      });
    }

    return decide({
      to: 'KEEP',
      error: `Chưa xác định được lệnh hoàn (loại ${type || '?'}, trạng thái ${status || '?'}).`,
      needsStaff: Number(order.queryCount) >= 10,
    });
  }

  private belongsToOrder(
    order: BookingRefundOrder,
    others: BookingRefundOrder[],
    reply: GatewayReply,
    isOnlyRefund: boolean,
  ): boolean {
    const ref = gatewayRefOf(reply);
    if (ref && order.providerRef && ref === order.providerRef) return true;
    if (ref && others.some((o) => o.providerRef === ref)) return false;
    if (isOnlyRefund && reply?.vnp_Amount === undefined) return true;
    const sameAmount = Number(reply?.vnp_Amount) === vnd(order.amount) * 100;
    const ambiguous = others.some((o) => vnd(o.amount) === vnd(order.amount));
    return sameAmount && !ambiguous;
  }

  // ---------------------------------------------------------------------------
  // Bước 3: ghi kết quả
  // ---------------------------------------------------------------------------
  private async applyDecision(
    orderId: string,
    token: string,
    action: 'SEND' | 'QUERY',
    decision: Decision,
  ): Promise<BookingRefundOrder | null> {
    const saved = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const locked = await this.lockOrderWithPayment(manager, orderId);
        if (!locked) return null;
        const { order, payment } = locked;
        // Mất lease (nhân viên đã chốt tay, hoặc tiến trình khác tiếp quản) -> bỏ kết quả cũ
        if (order.leaseToken !== token) return null;

        const now = new Date();
        order.leaseToken = null;
        order.leaseUntil = null;
        if ('error' in decision && decision.error) {
          order.lastError = decision.error.slice(0, 500);
        }
        if (decision.codes?.response) {
          order.gatewayResponseCode = decision.codes.response.slice(0, 10);
          order.gatewayStatus = decision.codes.status.slice(0, 10) || null;
        }

        switch (decision.to) {
          case 'SETTLED':
            await this.settleLocked(manager, order, payment, {
              providerRef: decision.providerRef,
            });
            return order;
          case 'ACCEPTED':
            order.status = RefundOrderStatus.ACCEPTED;
            order.acceptedAt = order.acceptedAt || now;
            order.providerRef = decision.providerRef || order.providerRef;
            order.needsStaff = 0;
            order.lastError = null;
            break;
          case 'UNKNOWN':
            order.status = RefundOrderStatus.UNKNOWN;
            order.hadUnknownSend = 1;
            if (decision.needsStaff) order.needsStaff = 1;
            break;
          case 'QUEUED':
            order.status = RefundOrderStatus.QUEUED;
            // Mã yêu cầu không được lặp trong ngày; chỉ đổi mã khi chắc chắn lần trước không tạo lệnh hoàn
            if (decision.newRequestId) order.generation = Number(order.generation || 1) + 1;
            break;
          case 'REJECTED':
            order.status = RefundOrderStatus.REJECTED;
            order.needsStaff = 1;
            break;
          case 'KEEP':
            if (decision.needsStaff) order.needsStaff = 1;
            break;
        }

        if (
          order.status === RefundOrderStatus.ACCEPTED &&
          order.acceptedAt &&
          now.getTime() - new Date(order.acceptedAt).getTime() > ACCEPTED_ALERT_MS
        ) {
          order.needsStaff = 1;
        }

        const waitMs =
          decision.to === 'QUEUED'
            ? decision.waitMs
            : action === 'SEND'
              ? MINUTE
              : queryBackoffMs(Number(order.queryCount || 0));
        order.nextAttemptAt = new Date(now.getTime() + waitMs);
        return await manager.getRepository(BookingRefundOrder).save(order);
      },
      { contextName: 'RefundOrderService.applyDecision' },
    );

    if (saved) {
      this.logger.log(
        `[RefundOrder] #${saved.id} (${vnd(saved.amount).toLocaleString('vi-VN')}đ) -> ${saved.status}${saved.lastError ? ` · ${saved.lastError}` : ''}`,
      );
      if (saved.status !== RefundOrderStatus.SETTLED) await this.emitStatus(saved);
    }
    return saved;
  }

  /** Cộng tiền đã hoàn đúng 1 lần, trong cùng transaction với việc chuyển lệnh sang SETTLED. */
  private async settleLocked(
    manager: EntityManager,
    order: BookingRefundOrder,
    payment: PaymentTransaction,
    info: { providerRef: string | null; settledBy?: string; note?: string | null },
  ): Promise<void> {
    const now = new Date();
    order.status = RefundOrderStatus.SETTLED;
    order.settledAt = now;
    order.providerRef = info.providerRef || order.providerRef;
    order.settledBy = info.settledBy || null;
    order.staffNote = info.note || order.staffNote;
    order.needsStaff = 0;
    order.lastError = null;
    order.nextAttemptAt = null;
    order.leaseToken = null;
    order.leaseUntil = null;
    await manager.getRepository(BookingRefundOrder).save(order);

    const refunded = vnd(payment.refundAmount) + vnd(order.amount);
    payment.refundAmount = refunded.toFixed(2);
    payment.refundedAt = now;
    payment.refundNote = order.reason;
    const others = await this.loadOtherOrders(manager, order, true);
    const hasOpenOrder = others.some((o) => o.status !== RefundOrderStatus.SETTLED);
    if (
      refunded >= vnd(payment.amount) ||
      (payment.status === PaymentTransactionStatus.REFUND_PENDING && !hasOpenOrder)
    ) {
      payment.status = PaymentTransactionStatus.REFUNDED;
    }
    await manager.getRepository(PaymentTransaction).save(payment);

    // Email & thông báo đi qua outbox cùng transaction nên không mất khi sập nguồn và không gửi trước khi tiền về
    await this.outboxService.addEvent(
      manager,
      'refund.settled',
      'BookingRefundOrder',
      String(order.id),
      { refundOrderId: String(order.id) },
    );
  }

  // ---------------------------------------------------------------------------
  // Nhân viên chốt kết quả sau khi tra cứu trên cổng VNPay
  // ---------------------------------------------------------------------------
  async confirmByStaff(params: {
    requestId: string;
    refundOrderId?: string;
    outcome: 'RECEIVED' | 'NOT_RECEIVED';
    providerRef?: string;
    note?: string;
    staffId: string;
  }): Promise<BookingRefundOrder> {
    const orders = await this.dataSource.getRepository(BookingRefundOrder).find({
      where: { requestId: String(params.requestId) },
      order: { id: 'ASC' },
    });
    if (orders.length === 0) {
      throw new NotFoundException('Yêu cầu hủy này chưa có lệnh hoàn tiền nào.');
    }
    const open = orders.filter((o) => o.status !== RefundOrderStatus.SETTLED);
    if (open.length === 0) {
      throw new ConflictException('Khoản hoàn này đã về tài khoản khách và đã chốt xong, không thể hoàn thêm.');
    }
    if (!params.refundOrderId && orders.length > 1) {
      throw new BadRequestException('Yêu cầu này có nhiều lệnh hoàn, vui lòng chọn đúng lệnh cần xác nhận.');
    }
    const target = params.refundOrderId
      ? orders.find((o) => String(o.id) === params.refundOrderId)
      : open[0];
    if (!target) {
      throw new NotFoundException('Lệnh hoàn không thuộc yêu cầu hủy này.');
    }

    const saved = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const locked = await this.lockOrderWithPayment(manager, String(target.id));
        if (!locked) throw new NotFoundException('Không tìm thấy lệnh hoàn tiền.');
        const { order, payment } = locked;
        const now = new Date();

        if (order.status === RefundOrderStatus.SETTLED) {
          throw new ConflictException('Khoản hoàn này đã được chốt trước đó.');
        }
        if (
          order.status === RefundOrderStatus.QUEUED ||
          order.status === RefundOrderStatus.SENDING
        ) {
          throw new ConflictException(
            'Lệnh hoàn đang được hệ thống gửi sang VNPay, vui lòng đợi có kết quả rồi xác nhận.',
          );
        }

        const note = params.note?.trim() || null;
        if (params.outcome === 'RECEIVED') {
          const providerRef = params.providerRef?.trim();
          if (!providerRef) {
            throw new BadRequestException('Vui lòng nhập mã giao dịch hoàn tiền tra trên VNPay.');
          }
          const siblings = await this.loadOtherOrders(manager, order, true);
          if (siblings.some((o) => o.providerRef === providerRef)) {
            throw new ConflictException(
              'Mã giao dịch này đã được dùng cho một lần hoàn khác của cùng hóa đơn.',
            );
          }
          await this.settleLocked(manager, order, payment, {
            providerRef,
            settledBy: params.staffId,
            note,
          });
          return order;
        }

        if (order.status === RefundOrderStatus.ACCEPTED) {
          throw new ConflictException(
            'VNPay đã nhận lệnh hoàn này và đang chuyển tiền. Gửi lại sẽ khiến khách được hoàn 2 lần.',
          );
        }
        order.status = RefundOrderStatus.QUEUED;
        order.generation = Number(order.generation || 1) + 1;
        order.sendCount = 0;
        order.hadUnknownSend = 0;
        order.needsStaff = 0;
        order.providerRef = null;
        order.staffNote = note;
        order.lastError = null;
        order.leaseToken = null;
        order.leaseUntil = null;
        order.nextAttemptAt = now;
        return await manager.getRepository(BookingRefundOrder).save(order);
      },
      { contextName: 'RefundOrderService.confirmByStaff' },
    );

    this.logger.log(
      `[RefundOrder] Nhân viên ${params.staffId} xác nhận ${params.outcome} cho lệnh #${saved.id}`,
    );
    return saved;
  }

  // ---------------------------------------------------------------------------
  // Tiện ích
  // ---------------------------------------------------------------------------
  /** Luôn khóa giao dịch thanh toán trước rồi tới lệnh hoàn, cùng thứ tự với lúc duyệt hủy để tránh deadlock. */
  private async lockOrderWithPayment(
    manager: EntityManager,
    orderId: string,
  ): Promise<{ order: BookingRefundOrder; payment: PaymentTransaction } | null> {
    const repo = manager.getRepository(BookingRefundOrder);
    const peek = await repo.findOne({ where: { id: orderId } });
    if (!peek) return null;
    const payment = await manager.getRepository(PaymentTransaction).findOne({
      where: { id: String(peek.paymentId) },
      lock: { mode: 'pessimistic_write' },
    });
    if (!payment) return null;
    const order = await repo.findOne({
      where: { id: orderId },
      lock: { mode: 'pessimistic_write' },
    });
    return order ? { order, payment } : null;
  }

  /** Trong transaction phải đọc có khóa, nếu không REPEATABLE READ trả về trạng thái cũ của lệnh cùng giao dịch. */
  private async loadOtherOrders(
    manager: EntityManager,
    order: BookingRefundOrder,
    inTransaction: boolean,
  ): Promise<BookingRefundOrder[]> {
    const all = await manager.getRepository(BookingRefundOrder).find({
      where: { paymentId: String(order.paymentId) },
      ...(inTransaction ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    return all.filter((o) => String(o.id) !== String(order.id));
  }

  async emitStatus(order: BookingRefundOrder): Promise<void> {
    if (!this.realtimeGateway) return;
    try {
      const booking = await this.dataSource
        .getRepository(Booking)
        .findOne({ where: { id: String(order.bookingId) } });
      if (!booking) return;
      this.realtimeGateway.emitRefundStatusChanged({
        paymentId: String(order.paymentId),
        bookingId: String(order.bookingId),
        bookingCode: booking.bookingCode,
        hotelId: String(booking.hotelId),
        userId: String(booking.userId),
        requestId: order.requestId,
        status: order.status,
        amount: vnd(order.amount),
      });
    } catch (err) {
      this.logger.warn(`[RefundOrder] Không phát được realtime: ${errorText(err)}`);
    }
  }
}

function vnd(value: unknown): number {
  return Math.max(0, Math.round(Number(value || 0)));
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

function codesOf(reply: GatewayReply) {
  return { response: code(reply), status: text(reply?.vnp_TransactionStatus) };
}

function code(reply: GatewayReply): string {
  return text(reply?.vnp_ResponseCode);
}

/** VNPay có thể trả "0" khi chưa có mã giao dịch hoàn. */
function gatewayRefOf(reply: GatewayReply): string | null {
  const ref = text(reply?.vnp_TransactionNo);
  return ref && ref !== '0' ? ref : null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function queryBackoffMs(queryCount: number): number {
  if (queryCount <= 5) return 2 * MINUTE;
  if (queryCount <= 20) return 10 * MINUTE;
  return 60 * MINUTE;
}

/**
 * VNPay yêu cầu `vnp_TransactionDate` trùng `vnp_CreateDate` lúc tạo link thanh toán. Giờ đó gần như bằng `createdAt`,
 * nhưng có thể lệch 1 giây do database làm tròn, nên có thêm mốc dự phòng cho trường hợp VNPay trả 91.
 */
function transactionDateCandidates(payment: PaymentTransaction): Date[] {
  const candidates: Date[] = [];
  const push = (value: Date | string | null | undefined, shiftMs = 0) => {
    if (!value) return;
    const time = new Date(value).getTime() + shiftMs;
    if (Number.isNaN(time)) return;
    if (!candidates.some((c) => Math.floor(c.getTime() / 1000) === Math.floor(time / 1000))) {
      candidates.push(new Date(time));
    }
  };
  push(payment.createdAt);
  push(payment.createdAt, -1000);
  push(payment.payDate || payment.paidAt);
  if (candidates.length === 0) push(new Date());
  return candidates;
}
