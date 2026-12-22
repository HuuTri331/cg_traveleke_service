import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  AccessibleStatisticsHotelItem,
  HotelMonthlyStatisticsService,
} from './hotel-monthly-statistics.service';

const DEFAULT_HOTEL_TZ = 'Asia/Ho_Chi_Minh';

export interface RoomTypeRentalItemStat {
  roomTypeId: string;
  roomTypeName: string;
  serviceTier: string;
  pricePerNight: number;
  totalPhysicalInventory: number;
  checkedInRoomsCount: number;
  lateOrNoShowRoomsCount: number;
  totalRentedRoomsCount: number;
  totalRentedRoomNights: number;
  qualifyingInvoicesCount: number;
  percentageOfTotalRented: number;
}

export interface SingleMonthRoomTypeRentalStats {
  month: number;
  year: number;
  periodLabel: string;
  monthStartDate: string;
  monthEndInclusiveDate: string;
  totalRentedRoomsCount: number;
  checkedInRoomsCount: number;
  lateOrNoShowRoomsCount: number;
  totalRentedRoomNights: number;
  qualifyingInvoicesCount: number;
  excludedFutureUnarrivedInvoicesCount: number;
  roomTypes: RoomTypeRentalItemStat[];
}

export interface HotelRoomTypeRentalComparisonResponse {
  hotel: {
    id: string;
    name: string;
    address: string | null;
    starRating: number;
    timezone: string;
  };
  evaluatedAt: string;
  currentMonth: SingleMonthRoomTypeRentalStats;
  previousMonth: SingleMonthRoomTypeRentalStats;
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
    periodLabel: `Tháng ${pad2(month)}/${year}`,
    monthStartDate,
    monthEndInclusiveDate,
    monthStartAt: new Date(`${monthStartDate}T00:00:00+07:00`),
    monthEndExclusiveAt: new Date(`${monthEndExclusiveDate}T00:00:00+07:00`),
  };
}

/**
 * SERVICE ĐỘC LẬP 100% CHO BIỂU ĐỒ 3:
 * Thống kê số lượng đặt thuê theo từng Loại phòng (Standard, Deluxe, Suite...)
 * cho cả Tháng hiện tại và Tháng trước.
 *
 * - Quy tắc nghiệp vụ nghiêm ngặt:
 *   1) ĐÃ QUA THỦ TỤC CHECK-IN: Hóa đơn ở trạng thái `CHECKED_IN` hoặc `COMPLETED`
 *      (hoặc đã có `actual_check_in_at`).
 *   2) ĐÃ ĐẶT & THANH TOÁN, KHÔNG HỦY, ĐÃ QUA GIỜ CHECK-IN NHƯNG KHÁCH TRỄ / NO-SHOW:
 *      Hóa đơn không bị hủy (`NO_SHOW`, `CLOSED_NO_SHOW`, hoặc đơn `CONFIRMED` / `PENDING` đã thanh toán `PAID`
 *      mà không hoàn tiền hủy) VÀ đã tới/qua mốc `check_in_at <= now`.
 *   3) LOẠI TRỪ TUYỆT ĐỐI:
 *      - Đơn đã hủy (`CANCELLED`), bị từ chối (`REJECTED`), hết hạn (`PAYMENT_EXPIRED`),
 *        lỗi thanh toán (`PAYMENT_FAILED`), chờ thanh toán chưa trả tiền (`PAYMENT_PENDING`, `PAYMENT_REVIEW`).
 *      - Đơn đặt & thanh toán thành công NHƯNG chưa tới thời gian làm thủ tục check-in (`check_in_at > now` và chưa check-in).
 * - Phân quyền: Chỉ ADMIN và Chủ / Quản lý khách sạn (`MANAGER` / `QUAN_LY`) của cơ sở đó được xem; Lễ tân bị chặn 403.
 */
@Injectable()
export class HotelRoomTypeRentalStatsService {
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
          'CROSS_HOTEL_ANALYTICS_FORBIDDEN: Bạn chỉ được xem biểu đồ thống kê phòng của khách sạn mình quản lý.',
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

  async getRoomTypeRentalStatsWithPreviousMonth(
    actor: { id: string | number; role: string },
    params?: {
      hotelId?: string | number;
      month?: number;
      year?: number;
    },
    now: Date = new Date(),
  ): Promise<HotelRoomTypeRentalComparisonResponse> {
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

    // Nạp danh mục toàn bộ các loại phòng của khách sạn một lần để đồng nhất thứ tự hiển thị ở cả 2 tháng
    const catalogRooms = (await this.dataSource
      .query(
        `SELECT
           id,
           name,
           COALESCE(service_tier, 'STANDARD') AS serviceTier,
           COALESCE(price_per_night, 0) AS pricePerNight,
           COALESCE(total_rooms, 1) AS totalRooms
         FROM rooms
         WHERE hotel_id = ? AND deleted_at IS NULL
         ORDER BY price_per_night ASC, id ASC`,
        [hotelId],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    const [currentMonthStats, previousMonthStats] = await Promise.all([
      this.computeSingleMonthRoomTypeRentals(
        hotelId,
        catalogRooms,
        targetYear,
        targetMonth,
        now,
      ),
      this.computeSingleMonthRoomTypeRentals(
        hotelId,
        catalogRooms,
        prevYear,
        prevMonth,
        now,
      ),
    ]);

    return {
      hotel: {
        id: hotelId,
        name: targetHotel.name,
        address: targetHotel.address,
        starRating: targetHotel.starRating,
        timezone: DEFAULT_HOTEL_TZ,
      },
      evaluatedAt: now.toISOString(),
      currentMonth: currentMonthStats,
      previousMonth: previousMonthStats,
    };
  }

  private async computeSingleMonthRoomTypeRentals(
    hotelId: string,
    catalogRooms: Array<Record<string, unknown>>,
    year: number,
    month: number,
    now: Date,
  ): Promise<SingleMonthRoomTypeRentalStats> {
    const bounds = computeMonthBoundaries(year, month);
    const { monthStartAt, monthEndExclusiveAt } = bounds;

    // Khởi tạo bucket cho mọi loại phòng của khách sạn (kể cả loại phòng có 0 lượt đặt trong tháng)
    const bucketByRoomId = new Map<
      string,
      {
        roomTypeId: string;
        roomTypeName: string;
        serviceTier: string;
        pricePerNight: number;
        totalPhysicalInventory: number;
        checkedInRoomsCount: number;
        lateOrNoShowRoomsCount: number;
        totalRentedRoomNights: number;
        invoiceIds: Set<string>;
      }
    >();

    for (const r of catalogRooms) {
      const rid = String(r.id);
      bucketByRoomId.set(rid, {
        roomTypeId: rid,
        roomTypeName: String(r.name || `Loại phòng #${rid}`),
        serviceTier: String(r.serviceTier || 'STANDARD'),
        pricePerNight: Math.round(Number(r.pricePerNight || 0)),
        totalPhysicalInventory: Math.max(0, Number(r.totalRooms || 0)),
        checkedInRoomsCount: 0,
        lateOrNoShowRoomsCount: 0,
        totalRentedRoomNights: 0,
        invoiceIds: new Set<string>(),
      });
    }

    // Truy vấn các đơn đặt phòng của khách sạn có mốc lưu trú / nhận phòng nằm trong tháng [monthStartAt, monthEndExclusiveAt)
    const candidateBookings = (await this.dataSource
      .query(
        `SELECT
           b.id AS bookingId,
           b.status AS status,
           b.check_in_at AS checkInAt,
           b.actual_check_in_at AS actualCheckInAt,
           EXISTS (
             SELECT 1 FROM payment_transactions pt
             WHERE pt.booking_id = b.id
               AND pt.status IN ('PAID', 'PAID_REQUIRES_REVIEW')
           ) AS hasPaidTx,
           EXISTS (
             SELECT 1 FROM payment_transactions pt_ref
             WHERE pt_ref.booking_id = b.id
               AND pt_ref.status = 'REFUNDED'
           ) AS hasRefundedTx
         FROM bookings b
         WHERE b.hotel_id = ?
           AND COALESCE(b.actual_check_in_at, b.check_in_at) >= ?
           AND COALESCE(b.actual_check_in_at, b.check_in_at) < ?`,
        [hotelId, monthStartAt, monthEndExclusiveAt],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    const qualifyingBookings = new Map<
      string,
      { mode: 'CHECKED_IN_STAGE' | 'LATE_OR_NOSHOW_COMMITTED' }
    >();
    let excludedFutureUnarrivedInvoicesCount = 0;

    for (const row of candidateBookings) {
      const bid = String(row.bookingId);
      const status = String(row.status || '').toUpperCase();

      // Loại trừ tuyệt đối các hóa đơn hủy, từ chối, hết hạn, thất bại, chưa thanh toán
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

      const hasActualCheckIn =
        row.actualCheckInAt !== null &&
        row.actualCheckInAt !== undefined &&
        !Number.isNaN(new Date(row.actualCheckInAt as string | Date).getTime());

      // Nhánh 1: Đã hoàn tất thủ tục check-in vào lưu trú (CHECKED_IN hoặc COMPLETED)
      if (status === 'CHECKED_IN' || status === 'COMPLETED' || hasActualCheckIn) {
        const effIn = new Date(
          (hasActualCheckIn ? row.actualCheckInAt : row.checkInAt) as string | Date,
        );
        if (
          !Number.isNaN(effIn.getTime()) &&
          effIn.getTime() >= monthStartAt.getTime() &&
          effIn.getTime() < monthEndExclusiveAt.getTime()
        ) {
          qualifyingBookings.set(bid, { mode: 'CHECKED_IN_STAGE' });
        }
        continue;
      }

      // Nhánh 2: Đơn đã đặt & thanh toán, KHÔNG hủy bỏ, nhưng khách không làm thủ tục check-in / trễ / No-show
      // CHỈ tính khi đã TỚI hoặc QUA thời gian check-in (check_in_at <= now)
      const scheduledCheckIn = new Date(row.checkInAt as string | Date);
      if (Number.isNaN(scheduledCheckIn.getTime())) continue;

      if (scheduledCheckIn.getTime() > now.getTime()) {
        // Đơn đặt thành công nhưng chưa tới thời gian check-in -> KHÔNG tính!
        if (status === 'CONFIRMED' || (status === 'PENDING' && Boolean(Number(row.hasPaidTx)))) {
          excludedFutureUnarrivedInvoicesCount += 1;
        }
        continue;
      }

      const isNoShowStatus = status === 'NO_SHOW' || status === 'CLOSED_NO_SHOW';
      const isPaidUncancelledPastCheckIn =
        !Boolean(Number(row.hasRefundedTx)) &&
        (status === 'CONFIRMED' || (status === 'PENDING' && Boolean(Number(row.hasPaidTx))));

      if (isNoShowStatus || isPaidUncancelledPastCheckIn) {
        qualifyingBookings.set(bid, { mode: 'LATE_OR_NOSHOW_COMMITTED' });
      }
    }

    if (qualifyingBookings.size > 0) {
      const qIds = [...qualifyingBookings.keys()];
      const ph = qIds.map(() => '?').join(',');
      const roomLines = (await this.dataSource
        .query(
          `SELECT
             br.booking_id AS bookingId,
             br.room_id AS roomId,
             COALESCE(r.name, CONCAT('Loại phòng #', br.room_id)) AS roomName,
             COALESCE(r.service_tier, 'STANDARD') AS serviceTier,
             COALESCE(r.price_per_night, br.price_per_night, 0) AS pricePerNight,
             COALESCE(r.total_rooms, 0) AS totalRooms,
             br.quantity AS quantity,
             br.nights AS nights
           FROM booking_rooms br
           LEFT JOIN rooms r ON r.id = br.room_id
           WHERE br.booking_id IN (${ph})`,
          qIds,
        )
        .catch(() => [])) as Array<Record<string, unknown>>;

      for (const rl of roomLines) {
        const bid = String(rl.bookingId);
        const qInfo = qualifyingBookings.get(bid);
        if (!qInfo) continue;

        const rid = String(rl.roomId);
        const qty = Math.max(0, Math.floor(Number(rl.quantity || 0)));
        const nights = Math.max(1, Math.floor(Number(rl.nights || 1)));
        if (qty <= 0) continue;

        if (!bucketByRoomId.has(rid)) {
          bucketByRoomId.set(rid, {
            roomTypeId: rid,
            roomTypeName: String(rl.roomName || `Loại phòng #${rid}`),
            serviceTier: String(rl.serviceTier || 'STANDARD'),
            pricePerNight: Math.round(Number(rl.pricePerNight || 0)),
            totalPhysicalInventory: Math.max(0, Number(rl.totalRooms || 0)),
            checkedInRoomsCount: 0,
            lateOrNoShowRoomsCount: 0,
            totalRentedRoomNights: 0,
            invoiceIds: new Set<string>(),
          });
        }

        const bucket = bucketByRoomId.get(rid)!;
        if (qInfo.mode === 'CHECKED_IN_STAGE') {
          bucket.checkedInRoomsCount += qty;
        } else {
          bucket.lateOrNoShowRoomsCount += qty;
        }
        bucket.totalRentedRoomNights += qty * nights;
        bucket.invoiceIds.add(bid);
      }
    }

    let totalCheckedInRooms = 0;
    let totalLateOrNoShowRooms = 0;
    let totalRentedRoomNights = 0;
    const allCountedInvoices = new Set<string>();

    for (const b of bucketByRoomId.values()) {
      totalCheckedInRooms += b.checkedInRoomsCount;
      totalLateOrNoShowRooms += b.lateOrNoShowRoomsCount;
      totalRentedRoomNights += b.totalRentedRoomNights;
      for (const invId of b.invoiceIds) {
        allCountedInvoices.add(invId);
      }
    }

    const totalRentedRoomsCount = totalCheckedInRooms + totalLateOrNoShowRooms;
    const pct = (val: number) =>
      totalRentedRoomsCount > 0
        ? Number(((val / totalRentedRoomsCount) * 100).toFixed(1))
        : 0;

    const roomTypes: RoomTypeRentalItemStat[] = [...bucketByRoomId.values()].map((b) => {
      const totalForType = b.checkedInRoomsCount + b.lateOrNoShowRoomsCount;
      return {
        roomTypeId: b.roomTypeId,
        roomTypeName: b.roomTypeName,
        serviceTier: b.serviceTier,
        pricePerNight: b.pricePerNight,
        totalPhysicalInventory: b.totalPhysicalInventory,
        checkedInRoomsCount: b.checkedInRoomsCount,
        lateOrNoShowRoomsCount: b.lateOrNoShowRoomsCount,
        totalRentedRoomsCount: totalForType,
        totalRentedRoomNights: b.totalRentedRoomNights,
        qualifyingInvoicesCount: b.invoiceIds.size,
        percentageOfTotalRented: pct(totalForType),
      };
    });

    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      totalRentedRoomsCount,
      checkedInRoomsCount: totalCheckedInRooms,
      lateOrNoShowRoomsCount: totalLateOrNoShowRooms,
      totalRentedRoomNights,
      qualifyingInvoicesCount: allCountedInvoices.size,
      excludedFutureUnarrivedInvoicesCount,
      roomTypes,
    };
  }
}
