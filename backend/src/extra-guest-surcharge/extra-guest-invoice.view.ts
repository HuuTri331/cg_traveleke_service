import type { EntityManager } from 'typeorm';
import { In } from 'typeorm';
import { BookingExtraGuestInvoice } from './entities/booking-extra-guest-invoice.entity';
import {
  BookingExtraGuestPayment,
  ExtraGuestPaymentStatus,
} from './entities/booking-extra-guest-payment.entity';

/** Phiếu phụ thu gửi ra màn hình: đủ cách tính, trạng thái trả tiền và các khoản đang hoàn. */
export function toExtraGuestInvoiceView(
  invoice: BookingExtraGuestInvoice,
  payments: BookingExtraGuestPayment[],
) {
  const paid = payments.find((p) => p.paidAt && !p.refundStatus) || payments.find((p) => p.paidAt);
  const opened = payments.find((p) => p.status === ExtraGuestPaymentStatus.PENDING);
  return {
    id: String(invoice.id),
    kind: invoice.kind,
    invoiceCode: invoice.invoiceCode,
    bookingId: String(invoice.bookingId),
    status: invoice.status,
    bookedGuestCount: Number(invoice.bookedGuestCount),
    arrivedGuestCount: Number(invoice.arrivedGuestCount),
    extraGuestCount: Number(invoice.extraGuestCount),
    baseRoomName: invoice.baseRoomName,
    pricePerNight: Math.round(Number(invoice.pricePerNight)),
    nights: Number(invoice.nights),
    feePerGuest: Math.round(Number(invoice.feePerGuest)),
    totalAmount: Math.round(Number(invoice.totalAmount)),
    ticketGuestCounts: invoice.ticketGuestCounts || [],
    /** Khách phát sinh ở phòng nào */
    roomAssignments: invoice.roomAssignments || [],
    admittedAt: invoice.admittedAt || null,
    /** Khách đang mở trang VNPay tới giờ này; quá giờ mà còn giá trị nghĩa là đang xác minh với VNPay */
    paymentOpenUntil: opened?.gatewayExpireAt || null,
    note: invoice.note || null,
    createdByName: invoice.createdByName || null,
    createdAt: invoice.createdAt,
    paidAt: invoice.paidAt || null,
    vnpTransactionNo: paid?.vnpTransactionNo || null,
    cancelledAt: invoice.cancelledAt || null,
    cancelReason: invoice.cancelReason || null,
    refunds: payments
      .filter((p) => p.refundStatus)
      .map((p) => ({
        amount: Math.round(Number(p.amount)),
        status: p.refundStatus!,
        vnpTransactionNo: p.vnpTransactionNo || null,
      })),
  };
}

export type ExtraGuestInvoiceView = ReturnType<typeof toExtraGuestInvoiceView>;

export async function loadExtraGuestInvoiceViews(
  manager: EntityManager,
  bookingIds: string[],
): Promise<Map<string, ExtraGuestInvoiceView[]>> {
  const byBooking = new Map<string, ExtraGuestInvoiceView[]>();
  if (bookingIds.length === 0) return byBooking;
  const invoices = await manager.getRepository(BookingExtraGuestInvoice).find({
    where: { bookingId: In(bookingIds.map(String)) },
    order: { id: 'ASC' },
  });
  if (invoices.length === 0) return byBooking;
  const payments = await manager
    .getRepository(BookingExtraGuestPayment)
    .find({ where: { invoiceId: In(invoices.map((i) => String(i.id))) }, order: { id: 'ASC' } });
  for (const invoice of invoices) {
    const key = String(invoice.bookingId);
    byBooking.set(key, [
      ...(byBooking.get(key) || []),
      toExtraGuestInvoiceView(
        invoice,
        payments.filter((p) => String(p.invoiceId) === String(invoice.id)),
      ),
    ]);
  }
  return byBooking;
}
