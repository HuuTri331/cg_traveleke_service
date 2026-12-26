import type { DataSource } from 'typeorm';
import { toLocalHotelDate } from '../promotions/promotion-engine';

/**
 * Tiền phụ thu khách ở thêm mà khách sạn thật sự được hưởng.
 * Chỉ lấy phiếu đang ở trạng thái PAID nên mỗi phiếu tính đúng một lần: tiền trả trùng, trả vào phiếu đã hủy
 * và phiếu hủy đang hoàn tiền đều không được cộng vào doanh thu.
 */
const toVnd = (value: unknown) => Math.max(0, Math.round(Number(value) || 0));

/** Tiền phụ thu đã trả của từng đơn trong khách sạn, theo id đơn. */
export async function loadPaidSurchargeByBooking(
  dataSource: Pick<DataSource, 'query'>,
  hotelId: string,
): Promise<Map<string, number>> {
  const rows: Array<{ bookingId: string | number; amount: string | number }> =
    await dataSource.query(
      `SELECT i.booking_id AS bookingId, SUM(i.total_amount) AS amount
       FROM booking_extra_guest_invoices i
       WHERE i.hotel_id = ? AND i.status = 'PAID'
       GROUP BY i.booking_id`,
      [hotelId],
    );
  return new Map((rows || []).map((r) => [String(r.bookingId), toVnd(r.amount)]));
}

export interface SurchargeRevenueTotals {
  total: number;
  /** Khách trả trong tháng hiện tại. */
  thisMonth: number;
  /** Của các đơn đã chốt: chờ nhận phòng, đang ở, đã trả phòng, khách không đến. */
  booked: number;
  /** Của các đơn khách đã nhận phòng. */
  realized: number;
}

/** `staffUserId` có giá trị thì chỉ tính các khách sạn nhân viên đó đang làm việc. */
export async function loadSurchargeRevenueTotals(
  dataSource: Pick<DataSource, 'query'>,
  staffUserId: string | null,
  now: Date = new Date(),
): Promise<SurchargeRevenueTotals> {
  const [year, month] = toLocalHotelDate(now, 'Asia/Ho_Chi_Minh').split('-').map(Number);
  const monthStart = (y: number, m: number) =>
    new Date(`${y}-${String(m).padStart(2, '0')}-01T00:00:00+07:00`);
  const from = monthStart(year, month);
  const to = month === 12 ? monthStart(year + 1, 1) : monthStart(year, month + 1);

  const [row] = await dataSource.query(
    `SELECT
       SUM(i.total_amount) AS total,
       SUM(CASE WHEN i.paid_at >= ? AND i.paid_at < ? THEN i.total_amount ELSE 0 END) AS thisMonth,
       SUM(CASE WHEN b.status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CLOSED_NO_SHOW')
                THEN i.total_amount ELSE 0 END) AS booked,
       SUM(CASE WHEN b.status IN ('CHECKED_IN', 'COMPLETED') THEN i.total_amount ELSE 0 END) AS realized
     FROM booking_extra_guest_invoices i
     INNER JOIN bookings b ON b.id = i.booking_id
     WHERE i.status = 'PAID'
       -- Đơn đã hủy: phiếu phụ thu sẽ được hệ thống hủy theo và hoàn tiền
       AND b.status NOT IN ('CANCELLED', 'REJECTED')
       ${staffUserId ? `AND i.hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = 'ACTIVE')` : ''}`,
    [from, to, ...(staffUserId ? [staffUserId] : [])],
  );
  return {
    total: toVnd(row?.total),
    thisMonth: toVnd(row?.thisMonth),
    booked: toVnd(row?.booked),
    realized: toVnd(row?.realized),
  };
}
