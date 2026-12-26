import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { toLocalHotelDate } from '../promotions/promotion-engine';
import {
  AccessibleStatisticsHotelItem,
  HotelMonthlyStatisticsService,
} from './hotel-monthly-statistics.service';
import { loadPaidSurchargeByBooking } from './paid-extra-guest-surcharges';

const DEFAULT_HOTEL_TZ = 'Asia/Ho_Chi_Minh';

export interface BookingCustomerBehaviorSlice {
  key: 'SINGLE_BOOKING_SINGLE_TYPE' | 'MULTI_TYPE_OR_REPEAT_BOOKINGS';
  label: string;
  uniqueCustomersCount: number;
  percentage: number;
  description: string;
}

export interface DailyUniqueBookingCustomerPoint {
  date: string;
  dayOfMonth: number;
  dayLabel: string;
  newUniqueCustomers: number;
  cumulativeUniqueCustomers: number;
  validBookingsCount: number;
  totalRoomsBooked: number;
}

export interface MonthlyUniqueBookingCustomerRow {
  customerKey: string;
  userId: string;
  fullName: string;
  email: string;
  phone: string | null;
  countedAsUniqueCustomer: 1;
  bookingsCountInMonth: number;
  /** Trong đó, số đơn khách không đến nhận phòng */
  noShowBookingsCount: number;
  totalRoomsBooked: number;
  distinctRoomTypesCount: number;
  roomTypeNames: string[];
  /** Ngày trả phòng; khách không đến thì là ngày trả phòng ghi trên vé */
  firstEndedAt: string;
  latestEndedAt: string;
  /** Đã gồm phụ thu khách ở thêm mà khách đã trả */
  totalBookedValueVnd: number;
  /** Phần phụ thu khách ở thêm nằm trong totalBookedValueVnd */
  surchargeVnd: number;
  alsoBookedInOtherMonth: boolean;
}

export interface SingleMonthBookingCustomersStats {
  month: number;
  year: number;
  periodLabel: string;
  monthStartDate: string;
  monthEndInclusiveDate: string;
  daysInMonth: number;
  totalUniqueBookingCustomers: number;
  totalValidBookingsCount: number;
  checkedOutBookingsCount: number;
  noShowBookingsCount: number;
  totalRoomsBookedCount: number;
  singleBookingSingleTypeCustomersCount: number;
  multiTypeOrRepeatCustomersCount: number;
  byBookingBehavior: BookingCustomerBehaviorSlice[];
  dailyTimeline: DailyUniqueBookingCustomerPoint[];
  customers: MonthlyUniqueBookingCustomerRow[];
}

export interface HotelRoomBookingCustomersComparisonResponse {
  hotel: {
    id: string;
    name: string;
    address: string | null;
    starRating: number;
    timezone: string;
  };
  evaluatedAt: string;
  comparisonSummary: {
    currentMonthUniqueCustomers: number;
    previousMonthUniqueCustomers: number;
    deltaCustomers: number;
    deltaPercentage: number | null;
    newInCurrentMonthCustomersCount: number;
    returningInBothMonthsCustomersCount: number;
    onlyInPreviousMonthCustomersCount: number;
  };
  currentMonth: SingleMonthBookingCustomersStats;
  previousMonth: SingleMonthBookingCustomersStats;
}

function getLocalYearMonthInTz(
  at: Date,
  timeZone = DEFAULT_HOTEL_TZ,
): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(at);
  const year = Number(parts.find((p) => p.type === 'year')?.value || at.getFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value || at.getMonth() + 1);
  return { year, month };
}

function computeMonthBoundaries(year: number, month: number) {
  const pad2 = (v: number) => String(v).padStart(2, '0');
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthStartDate = `${year}-${pad2(month)}-01`;
  const monthEndInclusiveDate = `${year}-${pad2(month)}-${pad2(daysInMonth)}`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const monthEndExclusiveDate = `${nextYear}-${pad2(nextMonth)}-01`;

  return {
    month,
    year,
    daysInMonth,
    yearPrefix: `${year}-${pad2(month)}`,
    periodLabel: `Tháng ${pad2(month)}/${year}`,
    monthStartDate,
    monthEndInclusiveDate,
    monthStartAt: new Date(`${monthStartDate}T00:00:00+07:00`),
    monthEndExclusiveAt: new Date(`${monthEndExclusiveDate}T00:00:00+07:00`),
  };
}

/**
 * SERVICE ĐỘC LẬP 100% CHO BIỂU ĐỒ 5:
 * Thống kê số lượng khách hàng duy nhất đặt thuê phòng ở khách sạn trong Tháng hiện tại và Tháng trước.
 *
 * - Quy tắc nghiệp vụ cốt lõi:
 *   1) Trong cùng 1 tháng: Dù khách hàng A đặt thuê 1 lần 1 phòng, đặt 3–4 loại phòng khác nhau trong cùng đơn,
 *      hay đặt thuê 3–4 lần (nhiều hóa đơn) trong tháng đó thì cũng CHỈ GHI NHẬN DUY NHẤT = 1 khách hàng.
 *   2) Đơn được xếp vào tháng khách TRẢ PHÒNG, không phải tháng đặt: đặt tháng 11, trả phòng tháng 12 thì thuộc tháng 12.
 *      Khách không đến thì lấy ngày trả phòng ghi trên vé. Mỗi tháng đếm riêng, tháng nào không có đơn kết thúc thì = 0.
 *   3) Chỉ tính đơn đã thanh toán, không bị hoàn hết tiền, và đã kết thúc theo một trong hai cách:
 *      - khách đã làm thủ tục trả phòng (`COMPLETED`), hoặc
 *      - khách không đến nhận phòng, cũng không hủy vé, và kỳ lưu trú đã qua.
 *      Đơn chưa nhận phòng, đang ở, đã hủy, hết hạn hoặc lỗi thanh toán đều không tính.
 *      Khách không đến vẫn có ở đây nhưng không có trong biểu đồ khách hoàn tất lưu trú.
 *   4) Phân quyền nghiêm ngặt: Chỉ ADMIN và Chủ / Quản lý khách sạn (`MANAGER`/`QUAN_LY`/`OWNER`/`CHU_KHACH_SAN`) được xem;
 *      Nhân viên lễ tân bị chặn 403 Forbidden.
 */
@Injectable()
export class HotelRoomBookingCustomersStatsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly accessHelper: HotelMonthlyStatisticsService,
  ) {}

  private async resolveTargetHotelForManagerOrAdmin(
    actor: { id: string | number; role: string },
    requestedHotelId?: string | number,
  ): Promise<AccessibleStatisticsHotelItem> {
    const accessibleHotels = await this.accessHelper.getAccessibleHotelsForActor(actor);
    const cleanId =
      requestedHotelId !== undefined &&
      requestedHotelId !== null &&
      String(requestedHotelId).trim() !== ''
        ? String(requestedHotelId).trim()
        : '';

    if (cleanId) {
      const matched = accessibleHotels.find((h) => String(h.id) === cleanId);
      if (!matched) {
        if (actor.role === 'ADMIN') {
          throw new NotFoundException(`Không tìm thấy khách sạn #${cleanId}.`);
        }
        throw new ForbiddenException(
          'CROSS_HOTEL_ANALYTICS_FORBIDDEN: Bạn chỉ được xem biểu đồ thống kê khách đặt phòng của khách sạn mình quản lý.',
        );
      }
      return matched;
    }

    const first = accessibleHotels[0];
    if (!first) {
      throw new NotFoundException('Hiện chưa có khách sạn nào trên hệ thống để thống kê.');
    }
    return first;
  }

  async getBookingCustomersStatsWithPreviousMonth(
    actor: { id: string | number; role: string },
    params?: {
      hotelId?: string | number;
      month?: number;
      year?: number;
    },
    now: Date = new Date(),
  ): Promise<HotelRoomBookingCustomersComparisonResponse> {
    const targetHotel = await this.resolveTargetHotelForManagerOrAdmin(actor, params?.hotelId);
    const hotelId = String(targetHotel.id);

    const currentYm = getLocalYearMonthInTz(now, DEFAULT_HOTEL_TZ);
    const targetMonth =
      params?.month !== undefined && params?.month !== null
        ? Number(params.month)
        : currentYm.month;
    const targetYear =
      params?.year !== undefined && params?.year !== null ? Number(params.year) : currentYm.year;

    if (!Number.isInteger(targetMonth) || targetMonth < 1 || targetMonth > 12) {
      throw new BadRequestException('Tháng thống kê không hợp lệ (1–12).');
    }
    if (!Number.isInteger(targetYear) || targetYear < 2000 || targetYear > 2100) {
      throw new BadRequestException('Năm thống kê không hợp lệ.');
    }

    const prevMonth = targetMonth === 1 ? 12 : targetMonth - 1;
    const prevYear = targetMonth === 1 ? targetYear - 1 : targetYear;

    const [currentRaw, previousRaw] = await Promise.all([
      this.computeSingleMonthUniqueBookingCustomers(hotelId, targetYear, targetMonth, now),
      this.computeSingleMonthUniqueBookingCustomers(hotelId, prevYear, prevMonth, now),
    ]);

    const currentKeys = new Set(currentRaw.customers.map((c) => c.customerKey));
    const previousKeys = new Set(previousRaw.customers.map((c) => c.customerKey));

    // Đánh dấu chéo khách quay lại giữa 2 tháng mà không làm thay đổi số đếm độc lập của từng tháng
    const currentCustomers: MonthlyUniqueBookingCustomerRow[] = currentRaw.customers.map((c) => ({
      ...c,
      alsoBookedInOtherMonth: previousKeys.has(c.customerKey),
    }));
    const previousCustomers: MonthlyUniqueBookingCustomerRow[] = previousRaw.customers.map((c) => ({
      ...c,
      alsoBookedInOtherMonth: currentKeys.has(c.customerKey),
    }));

    let returningInBothMonths = 0;
    for (const key of currentKeys) {
      if (previousKeys.has(key)) {
        returningInBothMonths += 1;
      }
    }

    const currentCount = currentRaw.totalUniqueBookingCustomers;
    const previousCount = previousRaw.totalUniqueBookingCustomers;
    const deltaCustomers = currentCount - previousCount;
    const deltaPercentage =
      previousCount > 0 ? Number(((deltaCustomers / previousCount) * 100).toFixed(1)) : null;

    return {
      hotel: {
        id: hotelId,
        name: targetHotel.name,
        address: targetHotel.address,
        starRating: targetHotel.starRating,
        timezone: DEFAULT_HOTEL_TZ,
      },
      evaluatedAt: now.toISOString(),
      comparisonSummary: {
        currentMonthUniqueCustomers: currentCount,
        previousMonthUniqueCustomers: previousCount,
        deltaCustomers,
        deltaPercentage,
        newInCurrentMonthCustomersCount: Math.max(0, currentCount - returningInBothMonths),
        returningInBothMonthsCustomersCount: returningInBothMonths,
        onlyInPreviousMonthCustomersCount: Math.max(0, previousCount - returningInBothMonths),
      },
      currentMonth: {
        ...currentRaw,
        customers: currentCustomers,
      },
      previousMonth: {
        ...previousRaw,
        customers: previousCustomers,
      },
    };
  }

  private async computeSingleMonthUniqueBookingCustomers(
    hotelId: string,
    year: number,
    month: number,
    now: Date,
  ): Promise<SingleMonthBookingCustomersStats> {
    const bounds = computeMonthBoundaries(year, month);
    const { monthStartAt, monthEndExclusiveAt, daysInMonth, yearPrefix } = bounds;
    const pad2 = (v: number) => String(v).padStart(2, '0');

    const qualifiedBookings: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT
         b.id AS bookingId,
         b.user_id AS userId,
         u.full_name AS userFullName,
         u.email AS userEmail,
         u.phone AS userPhone,
         b.contact_name AS contactName,
         b.contact_email AS contactEmail,
         b.contact_phone AS contactPhone,
         b.requested_room_count AS requestedRoomCount,
         b.estimated_total AS estimatedTotal,
         b.status AS status,
         COALESCE(b.actual_check_out_at, b.check_out_at) AS endedAt
       FROM bookings b
       LEFT JOIN users u ON u.id = b.user_id
       WHERE b.hotel_id = ?
         AND COALESCE(b.actual_check_out_at, b.check_out_at) >= ?
         AND COALESCE(b.actual_check_out_at, b.check_out_at) < ?
         AND (
           b.status IN ('COMPLETED', 'CLOSED_NO_SHOW')
           -- Khách không đến nhưng hệ thống chưa kịp chuyển đơn sang CLOSED_NO_SHOW
           OR (
             b.status IN ('PENDING', 'CONFIRMED', 'NO_SHOW')
             AND b.actual_check_in_at IS NULL
             AND b.check_out_at <= ?
           )
         )
         AND EXISTS (
           SELECT 1 FROM payment_transactions pt
           WHERE pt.booking_id = b.id
             AND pt.status = 'PAID'
             AND COALESCE(pt.refund_amount, 0) < pt.amount
         )
       ORDER BY endedAt ASC, b.id ASC`,
      [hotelId, monthStartAt, monthEndExclusiveAt, now],
    );

    const bookingIds = qualifiedBookings.map((r) => String(r.bookingId));
    const surchargeByBooking = await loadPaidSurchargeByBooking(this.dataSource, hotelId);
    let bookingRoomRows: Array<Record<string, unknown>> = [];
    if (bookingIds.length > 0) {
      const ph = bookingIds.map(() => '?').join(',');
      bookingRoomRows = await this.dataSource.query(
        `SELECT
           br.booking_id AS bookingId,
           br.room_id AS roomId,
           r.name AS roomName,
           br.quantity AS quantity
         FROM booking_rooms br
         LEFT JOIN rooms r ON r.id = br.room_id
         WHERE br.booking_id IN (${ph}) AND br.quantity > 0`,
        bookingIds,
      );
    }

    const roomsByBookingId = new Map<
      string,
      Array<{ roomId: string; roomName: string; quantity: number }>
    >();
    for (const r of bookingRoomRows) {
      const bid = String(r.bookingId);
      if (!roomsByBookingId.has(bid)) {
        roomsByBookingId.set(bid, []);
      }
      roomsByBookingId.get(bid)!.push({
        roomId: String(r.roomId),
        roomName: String(r.roomName || `Loại phòng #${r.roomId}`),
        quantity: Math.max(1, Math.floor(Number(r.quantity || 1))),
      });
    }

    interface CustomerBucket {
      customerKey: string;
      userId: string;
      fullName: string;
      email: string;
      phone: string | null;
      bookingIds: Set<string>;
      noShowBookingsCount: number;
      totalRoomsBooked: number;
      roomTypeIds: Set<string>;
      roomTypeNames: Set<string>;
      firstEndedAt: Date;
      latestEndedAt: Date;
      firstEndedLocalDate: string;
      totalBookedValueVnd: number;
      surchargeVnd: number;
    }

    const customerMap = new Map<string, CustomerBucket>();
    const dailyBookingsCount = new Map<string, number>();
    const dailyRoomsBookedCount = new Map<string, number>();
    let totalValidBookingsCount = 0;
    let noShowBookingsCount = 0;
    let totalRoomsBookedCount = 0;

    for (const bRow of qualifiedBookings) {
      const bid = String(bRow.bookingId);
      const bRooms = roomsByBookingId.get(bid) || [];
      const fallbackRoomCount = Math.max(0, Math.floor(Number(bRow.requestedRoomCount || 0)));

      if (bRooms.length === 0 && fallbackRoomCount <= 0) {
        continue;
      }

      const endedAt = new Date(bRow.endedAt as string | Date);
      const endedLocalDate = toLocalHotelDate(endedAt, DEFAULT_HOTEL_TZ);

      const uid =
        bRow.userId !== null && bRow.userId !== undefined && String(bRow.userId).trim() !== ''
          ? String(bRow.userId).trim()
          : '';
      const normEmail = String(bRow.userEmail || bRow.contactEmail || '')
        .trim()
        .toLowerCase();
      const normPhone = String(bRow.userPhone || bRow.contactPhone || '').trim();
      const customerKey = uid
        ? `USER:${uid}`
        : `GUEST:${normEmail || normPhone || bid}`;

      let orderRoomsQty = 0;
      if (bRooms.length > 0) {
        for (const rm of bRooms) {
          orderRoomsQty += rm.quantity;
        }
      } else {
        orderRoomsQty = Math.max(1, fallbackRoomCount);
      }

      const isNoShow = bRow.status !== 'COMPLETED';
      totalValidBookingsCount += 1;
      if (isNoShow) noShowBookingsCount += 1;
      totalRoomsBookedCount += orderRoomsQty;

      dailyBookingsCount.set(
        endedLocalDate,
        (dailyBookingsCount.get(endedLocalDate) || 0) + 1,
      );
      dailyRoomsBookedCount.set(
        endedLocalDate,
        (dailyRoomsBookedCount.get(endedLocalDate) || 0) + orderRoomsQty,
      );

      let bucket = customerMap.get(customerKey);
      if (!bucket) {
        bucket = {
          customerKey,
          userId: uid || bid,
          fullName: String(
            bRow.userFullName || bRow.contactName || `Khách hàng #${uid || bid}`,
          ).trim(),
          email: String(bRow.userEmail || bRow.contactEmail || '—').trim(),
          phone:
            bRow.userPhone || bRow.contactPhone
              ? String(bRow.userPhone || bRow.contactPhone).trim()
              : null,
          bookingIds: new Set<string>(),
          noShowBookingsCount: 0,
          totalRoomsBooked: 0,
          roomTypeIds: new Set<string>(),
          roomTypeNames: new Set<string>(),
          firstEndedAt: endedAt,
          latestEndedAt: endedAt,
          firstEndedLocalDate: endedLocalDate,
          totalBookedValueVnd: 0,
          surchargeVnd: 0,
        };
        customerMap.set(customerKey, bucket);
      }

      bucket.bookingIds.add(bid);
      if (isNoShow) bucket.noShowBookingsCount += 1;
      bucket.totalRoomsBooked += orderRoomsQty;
      const surchargeVnd = surchargeByBooking.get(bid) || 0;
      bucket.surchargeVnd += surchargeVnd;
      bucket.totalBookedValueVnd +=
        Math.max(0, Math.round(Number(bRow.estimatedTotal || 0))) + surchargeVnd;

      if (bRooms.length > 0) {
        for (const rm of bRooms) {
          bucket.roomTypeIds.add(rm.roomId);
          bucket.roomTypeNames.add(rm.roomName);
        }
      } else {
        bucket.roomTypeIds.add('DEFAULT_ROOM');
        bucket.roomTypeNames.add('Phòng tiêu chuẩn');
      }

      if (endedAt.getTime() < bucket.firstEndedAt.getTime()) {
        bucket.firstEndedAt = endedAt;
        bucket.firstEndedLocalDate = endedLocalDate;
      }
      if (endedAt.getTime() > bucket.latestEndedAt.getTime()) {
        bucket.latestEndedAt = endedAt;
      }
    }

    // Tổng số khách duy nhất = kích thước tập hợp customerKey đã khử trùng 100%
    const totalUniqueBookingCustomers = customerMap.size;
    let singleBookingSingleTypeCustomersCount = 0;
    let multiTypeOrRepeatCustomersCount = 0;

    const newCustomersByDate = new Map<string, number>();
    const customers: MonthlyUniqueBookingCustomerRow[] = [];

    for (const c of customerMap.values()) {
      const bookingsCount = c.bookingIds.size;
      const distinctTypes = c.roomTypeIds.size;

      if (bookingsCount === 1 && c.totalRoomsBooked === 1 && distinctTypes <= 1) {
        singleBookingSingleTypeCustomersCount += 1;
      } else {
        multiTypeOrRepeatCustomersCount += 1;
      }

      newCustomersByDate.set(
        c.firstEndedLocalDate,
        (newCustomersByDate.get(c.firstEndedLocalDate) || 0) + 1,
      );

      customers.push({
        customerKey: c.customerKey,
        userId: c.userId,
        fullName: c.fullName,
        email: c.email,
        phone: c.phone,
        countedAsUniqueCustomer: 1,
        bookingsCountInMonth: bookingsCount,
        noShowBookingsCount: c.noShowBookingsCount,
        totalRoomsBooked: c.totalRoomsBooked,
        distinctRoomTypesCount: distinctTypes,
        roomTypeNames: [...c.roomTypeNames],
        firstEndedAt: c.firstEndedAt.toISOString(),
        latestEndedAt: c.latestEndedAt.toISOString(),
        totalBookedValueVnd: c.totalBookedValueVnd,
        surchargeVnd: c.surchargeVnd,
        alsoBookedInOtherMonth: false,
      });
    }

    customers.sort(
      (a, b) => new Date(b.latestEndedAt).getTime() - new Date(a.latestEndedAt).getTime(),
    );

    const pct = (part: number) =>
      totalUniqueBookingCustomers > 0
        ? Number(((part / totalUniqueBookingCustomers) * 100).toFixed(1))
        : 0;

    const byBookingBehavior: BookingCustomerBehaviorSlice[] = [
      {
        key: 'SINGLE_BOOKING_SINGLE_TYPE',
        label: 'Khách đặt 1 phòng (1 lần trong tháng)',
        uniqueCustomersCount: singleBookingSingleTypeCustomersCount,
        percentage: pct(singleBookingSingleTypeCustomersCount),
        description:
          'Khách đặt thuê 1 phòng duy nhất 1 lần trong tháng — ghi nhận đúng = 1 khách hàng.',
      },
      {
        key: 'MULTI_TYPE_OR_REPEAT_BOOKINGS',
        label: 'Khách đặt nhiều phòng hoặc nhiều đơn (vẫn tính = 1 khách)',
        uniqueCustomersCount: multiTypeOrRepeatCustomersCount,
        percentage: pct(multiTypeOrRepeatCustomersCount),
        description:
          'Khách đặt từ 2 phòng trở lên hoặc đặt nhiều đơn trong cùng tháng — vẫn chỉ ghi nhận = 1 khách.',
      },
    ];

    const dailyTimeline: DailyUniqueBookingCustomerPoint[] = [];
    let runningUnique = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${yearPrefix}-${pad2(d)}`;
      const newCust = newCustomersByDate.get(dateStr) || 0;
      runningUnique += newCust;
      dailyTimeline.push({
        date: dateStr,
        dayOfMonth: d,
        dayLabel: `${pad2(d)}/${pad2(month)}`,
        newUniqueCustomers: newCust,
        cumulativeUniqueCustomers: runningUnique,
        validBookingsCount: dailyBookingsCount.get(dateStr) || 0,
        totalRoomsBooked: dailyRoomsBookedCount.get(dateStr) || 0,
      });
    }

    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      daysInMonth,
      totalUniqueBookingCustomers,
      totalValidBookingsCount,
      checkedOutBookingsCount: totalValidBookingsCount - noShowBookingsCount,
      noShowBookingsCount,
      totalRoomsBookedCount,
      singleBookingSingleTypeCustomersCount,
      multiTypeOrRepeatCustomersCount,
      byBookingBehavior,
      dailyTimeline,
      customers,
    };
  }
}
