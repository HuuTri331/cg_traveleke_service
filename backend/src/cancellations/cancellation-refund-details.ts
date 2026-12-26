import { DataSource, In } from 'typeorm';
import {
  BookingOrderTicket,
  OrderTicketStatus,
} from '../bookings/entities/booking-order-ticket.entity';
import {
  BookingRefundOrder,
  RefundOrderStatus,
} from '../payments/entities/booking-refund-order.entity';
import { BookingCancellationRequestTicket } from './entities/booking-cancellation-request-ticket.entity';

/**
 * Tiến độ tiền hoàn hiển thị cho khách & lễ tân. Chỉ `RECEIVED` mới được phép ghi "đã hoàn tiền".
 * QUEUED: chờ gửi VNPay · PROCESSING: VNPay đang chuyển tiền · NEEDS_STAFF: cần nhân viên tra cứu · RECEIVED: tiền đã về.
 */
export type RefundProgress = 'QUEUED' | 'PROCESSING' | 'NEEDS_STAFF' | 'RECEIVED';

export interface CancellationRefundDetails {
  tickets: Array<{
    ticketId: string;
    ticketLabel: string;
    ticketCode: string;
    roomTypeName: string;
    refundAmount: number;
  }>;
  keptTickets: Array<{ ticketId: string; ticketLabel: string; roomTypeName: string }>;
  refundProgress: RefundProgress | null;
  refundOrders: Array<{
    id: string;
    amount: number;
    status: RefundOrderStatus;
    needsStaff: boolean;
    providerRef: string | null;
    acceptedAt: Date | null;
    settledAt: Date | null;
    lastError: string | null;
  }>;
}

export function resolveRefundProgress(
  orders: Array<Pick<BookingRefundOrder, 'status' | 'needsStaff'>>,
): RefundProgress | null {
  if (orders.length === 0) return null;
  if (orders.every((o) => o.status === RefundOrderStatus.SETTLED)) return 'RECEIVED';
  if (orders.some((o) => o.status !== RefundOrderStatus.SETTLED && Number(o.needsStaff))) {
    return 'NEEDS_STAFF';
  }
  if (orders.every((o) => o.status === RefundOrderStatus.QUEUED)) return 'QUEUED';
  return 'PROCESSING';
}

export async function loadCancellationRefundDetails(
  dataSource: DataSource,
  requests: Array<{ id: string; bookingId: string }>,
  options: { includeInternalError?: boolean } = {},
): Promise<Map<string, CancellationRefundDetails>> {
  const result = new Map<string, CancellationRefundDetails>();
  if (requests.length === 0) return result;
  const requestIds = requests.map((r) => r.id);

  const [requestTickets, refundOrders, bookingTickets] = await Promise.all([
    dataSource
      .getRepository(BookingCancellationRequestTicket)
      .find({ where: { requestId: In(requestIds) }, order: { id: 'ASC' } }),
    dataSource
      .getRepository(BookingRefundOrder)
      .find({ where: { requestId: In(requestIds) }, order: { id: 'ASC' } }),
    dataSource.getRepository(BookingOrderTicket).find({
      where: { bookingId: In([...new Set(requests.map((r) => r.bookingId))]) },
      order: { ticketIndex: 'ASC' },
    }),
  ]);

  for (const request of requests) {
    const own = requestTickets.filter((t) => String(t.requestId) === request.id);
    const selectedIds = new Set(own.map((t) => String(t.ticketId)));
    const orders = refundOrders.filter((o) => String(o.requestId) === request.id);
    result.set(request.id, {
      tickets: own.map((t) => ({
        ticketId: String(t.ticketId),
        ticketLabel: t.ticketLabel,
        ticketCode: t.ticketCode,
        roomTypeName: t.roomTypeName,
        refundAmount: Math.round(Number(t.refundAmount || 0)),
      })),
      keptTickets: bookingTickets
        .filter(
          (t) =>
            own.length > 0 &&
            String(t.bookingId) === request.bookingId &&
            t.ticketStatus !== OrderTicketStatus.CANCELLED &&
            !selectedIds.has(String(t.id)),
        )
        .map((t) => ({
          ticketId: String(t.id),
          ticketLabel: t.ticketLabel,
          roomTypeName: t.roomTypeName,
        })),
      refundProgress: resolveRefundProgress(orders),
      refundOrders: orders.map((o) => ({
        id: String(o.id),
        amount: Math.round(Number(o.amount || 0)),
        status: o.status,
        needsStaff: Boolean(Number(o.needsStaff)),
        providerRef: o.providerRef,
        acceptedAt: o.acceptedAt,
        settledAt: o.settledAt,
        lastError: options.includeInternalError ? o.lastError : null,
      })),
    });
  }
  return result;
}
