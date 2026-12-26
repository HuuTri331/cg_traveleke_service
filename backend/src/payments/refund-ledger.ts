import { EntityManager, In, Not } from 'typeorm';
import {
  BookingRefundOrder,
  RefundOrderStatus,
} from './entities/booking-refund-order.entity';

/**
 * Tổng tiền còn "treo" trong sổ lệnh hoàn (mọi lệnh chưa SETTLED, kể cả REJECTED vì vẫn nợ khách).
 * Số này phải được trừ trước khi tạo bất kỳ lệnh hoàn mới nào trên cùng giao dịch.
 * Phải gọi trong transaction: đọc có khóa để không lấy nhầm ảnh chụp cũ.
 */
export async function loadReservedRefundByPayment(
  manager: EntityManager,
  paymentIds: string[],
): Promise<Map<string, number>> {
  const reserved = new Map<string, number>();
  if (paymentIds.length === 0) return reserved;
  const orders = await manager.getRepository(BookingRefundOrder).find({
    where: {
      paymentId: In(paymentIds.map(String)),
      status: Not(RefundOrderStatus.SETTLED),
    },
    lock: { mode: 'pessimistic_write' },
  });
  for (const order of orders) {
    const key = String(order.paymentId);
    reserved.set(key, (reserved.get(key) || 0) + Math.round(Number(order.amount || 0)));
  }
  return reserved;
}

/**
 * Ghi lệnh hoàn vào sổ đúng 1 lần theo `idempotencyKey`. Phải gọi trong transaction đang khóa giao dịch thanh toán.
 */
export async function createRefundOrderOnce(
  manager: EntityManager,
  input: {
    idempotencyKey: string;
    requestId?: string | null;
    bookingId: string;
    paymentId: string;
    txnRef: string;
    amount: number;
    reason?: string | null;
  },
): Promise<BookingRefundOrder> {
  const repo = manager.getRepository(BookingRefundOrder);
  const existing = await repo.findOne({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing) return existing;
  return await repo.save(
    repo.create({
      idempotencyKey: input.idempotencyKey,
      requestId: input.requestId ? String(input.requestId) : null,
      bookingId: String(input.bookingId),
      paymentId: String(input.paymentId),
      txnRef: input.txnRef,
      amount: Math.round(input.amount).toFixed(2),
      reason: input.reason ? input.reason.slice(0, 500) : null,
      status: RefundOrderStatus.QUEUED,
      generation: 1,
      sendCount: 0,
      queryCount: 0,
      hadUnknownSend: 0,
      needsStaff: 0,
    }),
  );
}
