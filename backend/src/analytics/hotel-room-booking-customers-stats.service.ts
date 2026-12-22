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
  totalRoomsBooked: number;
  distinctRoomTypesCount: number;
  roomTypeNames: string[];
  firstBookedAt: string;
  latestBookedAt: string;
  totalBookedValueVnd: number;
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
 *   2) Tách biệt ranh giới tháng tuyệt đối:
 *      - Nếu Tháng 11 khách hàng A không đặt thuê phòng nào mà sang Tháng 12 mới đặt -> Tháng 11 = 0 cho A, Tháng 12 = 1 cho A.
 *      - Nếu Tháng 11 khách hàng B đặt 3–4 loại phòng mà sang Tháng 12 không đặt -> Tháng 11 = 1 cho B, Tháng 12 = 0 cho B.
 *   3) Chỉ ghi nhận từ các đơn đặt thuê phòng hợp lệ đã thanh toán và không bị hủy/từ chối
 *      (loại trừ đơn nháp chưa thanh toán `PAYMENT_PENDING`, hết hạn `PAYMENT_EXPIRED`, lỗi `PAYMENT_FAILED`,
 *      hoặc đơn đã hủy `CANCELLED` / `REJECTED`).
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
      this.computeSingleMonthUniqueBookingCustomers(hotelId, targetYear, targetMonth),
      this.computeSingleMonthUniqueBookingCustomers(hotelId, prevYear, prevMonth),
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
  ): Promise<SingleMonthBookingCustomersStats> {
    const bounds = computeMonthBoundaries(year, month);
    const { monthStartAt, monthEndExclusiveAt, daysInMonth, yearPrefix } = bounds;
    const pad2 = (v: number) => String(v).padStart(2, '0');

    // Truy vấn các đơn đặt thuê phòng hợp lệ (đã thanh toán, không bị hủy/từ chối) phát sinh đúng trong tháng
    const bookingRows = (await this.dataSource
      .query(
        `SELECT
           b.id AS bookingId,
           b.booking_code AS bookingCode,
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
           b.created_at AS createdAt,
           EXISTS (
             SELECT 1 FROM payment_transactions pt
             WHERE pt.booking_id = b.id
               AND pt.status IN ('PAID', 'PAID_REQUIRES_REVIEW')
           ) AS hasPaidTx
         FROM bookings b
         LEFT JOIN users u ON u.id = b.user_id
         WHERE b.hotel_id = ?
           AND b.created_at >= ?
           AND b.created_at < ?
           AND b.status NOT IN ('CANCELLED', 'REJECTED', 'PAYMENT_PENDING', 'PAYMENT_EXPIRED', 'PAYMENT_FAILED', 'PAYMENT_REVIEW')
           AND (
             b.status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CLOSED_NO_SHOW')
             OR (
               b.status = 'PENDING'
               AND EXISTS (
                 SELECT 1 FROM payment_transactions pt2
                 WHERE pt2.booking_id = b.id
                   AND pt2.status IN ('PAID', 'PAID_REQUIRES_REVIEW')
               )
             )
           )
         ORDER BY b.created_at ASC, b.id ASC`,
        [hotelId, monthStartAt, monthEndExclusiveAt],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    // Lọc chặt lần 2 trên tầng ứng dụng để đảm bảo không lọt bất kỳ đơn nào ngoài biên tháng hoặc trạng thái không hợp lệ
    const qualifiedBookings: Array<Record<string, unknown>> = [];
    for (const row of bookingRows) {
      const status = String(row.status || '').toUpperCase();
      if (
        status === 'CANCELLED' ||
        status === 'REJECTED' ||
        status === 'PAYMENT_PENDING' ||
        status === 'PAYMENT_EXPIRED' ||
        status === 'PAYMENT_FAILED' ||
        status === 'PAYMENT_REVIEW'
      ) {
        continue;
      }
      if (status === 'PENDING' && !Boolean(Number(row.hasPaidTx))) {
        continue;
      }

      const createdAt = new Date(row.createdAt as string | Date);
      if (
        Number.isNaN(createdAt.getTime()) ||
        createdAt.getTime() < monthStartAt.getTime() ||
        createdAt.getTime() >= monthEndExclusiveAt.getTime()
      ) {
        continue;
      }
      const localDate = toLocalHotelDate(createdAt, DEFAULT_HOTEL_TZ);
      if (!localDate.startsWith(yearPrefix)) {
        continue;
      }

      qualifiedBookings.push(row);
    }

    const bookingIds = qualifiedBookings.map((r) => String(r.bookingId));
    let bookingRoomRows: Array<Record<string, unknown>> = [];
    if (bookingIds.length > 0) {
      const ph = bookingIds.map(() => '?').join(',');
      bookingRoomRows = (await this.dataSource
        .query(
          `SELECT
             br.booking_id AS bookingId,
             br.room_id AS roomId,
             COALESCE(r.name, CONCAT('Loại phòng #', br.room_id)) AS roomName,
             br.quantity AS quantity
           FROM booking_rooms br
           LEFT JOIN rooms r ON r.id = br.room_id
           WHERE br.booking_id IN (${ph})`,
          bookingIds,
        )
        .catch(() => [])) as Array<Record<string, unknown>>;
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
      totalRoomsBooked: number;
      roomTypeIds: Set<string>;
      roomTypeNames: Set<string>;
      firstBookedAt: Date;
      latestBookedAt: Date;
      firstBookedLocalDate: string;
      totalBookedValueVnd: number;
    }

    const customerMap = new Map<string, CustomerBucket>();
    const dailyBookingsCount = new Map<string, number>();
    const dailyRoomsBookedCount = new Map<string, number>();
    let totalValidBookingsCount = 0;
    let totalRoomsBookedCount = 0;

    for (const bRow of qualifiedBookings) {
      const bid = String(bRow.bookingId);
      const bRooms = roomsByBookingId.get(bid) || [];
      const fallbackRoomCount = Math.max(0, Math.floor(Number(bRow.requestedRoomCount || 0)));

      if (bRooms.length === 0 && fallbackRoomCount <= 0) {
        continue;
      }

      const createdAt = new Date(bRow.createdAt as string | Date);
      const bookedLocalDate = toLocalHotelDate(createdAt, DEFAULT_HOTEL_TZ);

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

      totalValidBookingsCount += 1;
      totalRoomsBookedCount += orderRoomsQty;

      dailyBookingsCount.set(
        bookedLocalDate,
        (dailyBookingsCount.get(bookedLocalDate) || 0) + 1,
      );
      dailyRoomsBookedCount.set(
        bookedLocalDate,
        (dailyRoomsBookedCount.get(bookedLocalDate) || 0) + orderRoomsQty,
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
          totalRoomsBooked: 0,
          roomTypeIds: new Set<string>(),
          roomTypeNames: new Set<string>(),
          firstBookedAt: createdAt,
          latestBookedAt: createdAt,
          firstBookedLocalDate: bookedLocalDate,
          totalBookedValueVnd: 0,
        };
        customerMap.set(customerKey, bucket);
      }

      bucket.bookingIds.add(bid);
      bucket.totalRoomsBooked += orderRoomsQty;
      bucket.totalBookedValueVnd += Math.max(0, Math.round(Number(bRow.estimatedTotal || 0)));

      if (bRooms.length > 0) {
        for (const rm of bRooms) {
          bucket.roomTypeIds.add(rm.roomId);
          bucket.roomTypeNames.add(rm.roomName);
        }
      } else {
        bucket.roomTypeIds.add('DEFAULT_ROOM');
        bucket.roomTypeNames.add('Phòng tiêu chuẩn');
      }

      if (createdAt.getTime() < bucket.firstBookedAt.getTime()) {
        bucket.firstBookedAt = createdAt;
        bucket.firstBookedLocalDate = bookedLocalDate;
      }
      if (createdAt.getTime() > bucket.latestBookedAt.getTime()) {
        bucket.latestBookedAt = createdAt;
      }
    }

    // Tổng số khách duy nhất = kích thước tập hợp customerKey đã khử trùng 100%
    const totalUniqueBookingCustomers = customerMap.size;
    let singleBookingSingleTypeCustomersCount = 0;
    let multiTypeOrRepeatCustomersCount = 0;

    const firstBookingByDate = new Map<string, number>();
    const customers: MonthlyUniqueBookingCustomerRow[] = [];

    for (const c of customerMap.values()) {
      const bookingsCount = c.bookingIds.size;
      const distinctTypes = c.roomTypeIds.size;

      if (bookingsCount === 1 && c.totalRoomsBooked === 1 && distinctTypes <= 1) {
        singleBookingSingleTypeCustomersCount += 1;
      } else {
        multiTypeOrRepeatCustomersCount += 1;
      }

      firstBookingByDate.set(
        c.firstBookedLocalDate,
        (firstBookingByDate.get(c.firstBookedLocalDate) || 0) + 1,
      );

      customers.push({
        customerKey: c.customerKey,
        userId: c.userId,
        fullName: c.fullName,
        email: c.email,
        phone: c.phone,
        countedAsUniqueCustomer: 1,
        bookingsCountInMonth: bookingsCount,
        totalRoomsBooked: c.totalRoomsBooked,
        distinctRoomTypesCount: distinctTypes,
        roomTypeNames: [...c.roomTypeNames],
        firstBookedAt: c.firstBookedAt.toISOString(),
        latestBookedAt: c.latestBookedAt.toISOString(),
        totalBookedValueVnd: c.totalBookedValueVnd,
        alsoBookedInOtherMonth: false,
      });
    }

    customers.sort(
      (a, b) => new Date(b.latestBookedAt).getTime() - new Date(a.latestBookedAt).getTime(),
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
        label: 'Khách đặt nhiều loại phòng / đặt 3–4 lần (vẫn tính = 1 khách)',
        uniqueCustomersCount: multiTypeOrRepeatCustomersCount,
        percentage: pct(multiTypeOrRepeatCustomersCount),
        description:
          'Khách đặt 3–4 loại phòng khác nhau hoặc đặt nhiều lần trong cùng tháng — vẫn khử trùng ghi nhận = 1 khách.',
      },
    ];

    const dailyTimeline: DailyUniqueBookingCustomerPoint[] = [];
    let runningUnique = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${yearPrefix}-${pad2(d)}`;
      const newCust = firstBookingByDate.get(dateStr) || 0;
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
      totalRoomsBookedCount,
      singleBookingSingleTypeCustomersCount,
      multiTypeOrRepeatCustomersCount,
      byBookingBehavior,
      dailyTimeline,
      customers,
    };
  }
}
