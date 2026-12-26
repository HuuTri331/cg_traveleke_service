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
import { toLocalHotelDate } from '../promotions/promotion-engine';
import { PAID_BOOKING_SQL } from './hotel-paid-service-lines';

const DEFAULT_HOTEL_TZ = 'Asia/Ho_Chi_Minh';

export interface RoomTypeRentalItemStat {
  roomTypeId: string;
  roomTypeName: string;
  serviceTier: string;
  pricePerNight: number;
  totalPhysicalInventory: number;
  /** Số phòng được thuê trong tháng, gồm cả phòng khách đặt mà không đến ở */
  totalRentedRoomsCount: number;
  /** Trong đó: phòng khách đã đặt, không hủy, hết lịch vẫn không đến */
  noShowRoomsCount: number;
  /** Phòng đã tới giờ nhận mà khách chưa đến; CHƯA cộng vào tổng */
  lateRoomsCount: number;
  /** Số đêm của các phòng đó rơi vào tháng này */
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
  noShowRoomsCount: number;
  lateRoomsCount: number;
  totalRentedRoomNights: number;
  qualifyingInvoicesCount: number;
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

const EXCLUDED_BOOKING_STATUSES = `'CANCELLED', 'REJECTED', 'PAYMENT_PENDING', 'PAYMENT_EXPIRED', 'PAYMENT_FAILED', 'PAYMENT_REVIEW'`;
const DAY_MS = 86_400_000;

const dayNumber = (localDate: string) => Date.parse(`${localDate}T00:00:00Z`) / DAY_MS;

/**
 * Số đêm của một phòng rơi vào tháng [monthFirstDate, monthLastDate].
 *
 * Mỗi đêm được tính vào ngày khách thức dậy: đêm 31/12 rạng sáng 01/01 thuộc tháng 1.
 * Ở 27/12 → 05/01 (9 đêm) thì tháng 12 có 4 đêm, tháng 1 có 5 đêm.
 *
 * Trả null khi phòng không ở ngày nào trong tháng. Nhận phòng đúng ngày cuối tháng thì phòng
 * vẫn thuộc tháng đó với 0 đêm, vì đêm đầu tiên đã sang tháng sau.
 */
export function roomNightsInMonth(
  stay: { checkInAt: Date | string; checkOutAt: Date | string; leftAt?: Date | string | null },
  monthFirstDate: string,
  monthLastDate: string,
): number | null {
  const start = dayNumber(toLocalHotelDate(stay.checkInAt, DEFAULT_HOTEL_TZ));
  const bookedEnd = dayNumber(toLocalHotelDate(stay.checkOutAt, DEFAULT_HOTEL_TZ));
  // Khách trả phòng sớm thì các đêm còn lại đã được mở bán lại, không tính nữa
  const leftEnd = stay.leftAt ? dayNumber(toLocalHotelDate(stay.leftAt, DEFAULT_HOTEL_TZ)) : bookedEnd;
  const end = Math.max(start + 1, Math.min(bookedEnd, leftEnd));

  const first = dayNumber(monthFirstDate);
  const last = dayNumber(monthLastDate);
  if (start > last || end < first) return null;
  return Math.min(end, last) - Math.max(start, first - 1);
}

/**
 * STAYED: khách đã nhận phòng. NO_SHOW: đã đặt, không hủy, hết lịch vẫn không đến (vẫn là phòng được thuê).
 * LATE: tới giờ nhận mà khách chưa đến, còn trong lịch nên chưa cộng.
 */
type RentedRoomKind = 'STAYED' | 'NO_SHOW' | 'LATE';

function classifyRoom(row: Record<string, unknown>, now: Date): RentedRoomKind | null {
  if (Number(row.hasArrived)) return 'STAYED';
  if (!Number(row.isPaid)) return null;
  const isOver =
    ['COMPLETED', 'CLOSED_NO_SHOW'].includes(String(row.bookingStatus)) ||
    new Date(row.checkOutAt as Date | string) <= now;
  if (isOver) return 'NO_SHOW';
  const isDue = new Date(row.checkInAt as Date | string) <= now;
  return isDue && !Number(row.isWaitingRoom) ? 'LATE' : null;
}

/** Phòng khách không đến được giữ tới hết lịch, trừ khi cả đơn đã trả phòng sớm. */
function roomLeftAt(row: Record<string, unknown>, kind: RentedRoomKind): Date | string | null {
  if (kind === 'STAYED') return row.leftAt as Date | string | null;
  return row.bookingStatus === 'COMPLETED' ? (row.bookingLeftAt as Date | string | null) : null;
}

/**
 * BIỂU ĐỒ 3: số phòng và số đêm được thuê theo từng loại phòng, cho tháng đang xem và tháng trước.
 *
 *   1) Tính theo TỪNG PHÒNG, không tính theo cả hóa đơn. Phòng được cộng khi khách check-in, hoặc khi đã
 *      hết lịch trả phòng mà khách không đến: khách đã đặt, không hủy thì hạng phòng vẫn được thuê.
 *      Hóa đơn 4 phòng mới nhận 301, 302 thì có 2 phòng; 303, 304 khách chưa đến là "đang trễ", chưa cộng.
 *   2) Kỳ ở nằm qua 2 tháng thì mỗi tháng nhận đúng số đêm của mình (xem roomNightsInMonth).
 *      Khách trả phòng sớm thì tính tới ngày trả; khách không đến thì tính đủ số đêm đã đặt.
 *   3) Không tính đơn hủy, bị từ chối, chưa thanh toán, và vé đã hủy hoàn tiền.
 *   4) Phòng gặp sự cố chỉ được đổi sang phòng cùng hạng nên loại phòng của vé không đổi.
 * - Phân quyền: chỉ ADMIN và Chủ / Quản lý của khách sạn đó được xem; Lễ tân bị chặn 403.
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
    const catalogRooms: Array<Record<string, unknown>> = await this.dataSource.query(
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
    );

    const [currentMonthStats, previousMonthStats] = await Promise.all([
      this.computeSingleMonthRoomTypeRentals(hotelId, catalogRooms, targetYear, targetMonth, now),
      this.computeSingleMonthRoomTypeRentals(hotelId, catalogRooms, prevYear, prevMonth, now),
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

    const buckets = new Map<
      string,
      Pick<
        RoomTypeRentalItemStat,
        'roomTypeId' | 'roomTypeName' | 'serviceTier' | 'pricePerNight' | 'totalPhysicalInventory'
      > & { rooms: number; noShow: number; late: number; nights: number; invoiceIds: Set<string> }
    >();
    const bucketFor = (roomTypeId: string, info: Record<string, unknown>) => {
      let bucket = buckets.get(roomTypeId);
      if (!bucket) {
        bucket = {
          roomTypeId,
          roomTypeName: String(info.name || `Loại phòng #${roomTypeId}`),
          serviceTier: String(info.serviceTier || 'STANDARD'),
          pricePerNight: Math.round(Number(info.pricePerNight || 0)),
          totalPhysicalInventory: Math.max(0, Number(info.totalRooms || 0)),
          rooms: 0,
          noShow: 0,
          late: 0,
          nights: 0,
          invoiceIds: new Set<string>(),
        };
        buckets.set(roomTypeId, bucket);
      }
      return bucket;
    };

    // Mọi loại phòng của khách sạn đều hiện trên biểu đồ, kể cả loại chưa có phòng nào được thuê
    for (const r of catalogRooms) bucketFor(String(r.id), r);

    const stayParams = [hotelId, bounds.monthEndExclusiveAt, bounds.monthStartAt];
    const [ticketRows, legacyRows]: Array<Array<Record<string, unknown>>> = await Promise.all([
      this.dataSource.query(
        `SELECT
           b.id AS bookingId,
           b.check_in_at AS checkInAt,
           b.check_out_at AS checkOutAt,
           b.status AS bookingStatus,
           CASE WHEN (${PAID_BOOKING_SQL}) THEN 1 ELSE 0 END AS isPaid,
           -- Trả phòng cả đơn sẽ đóng luôn vé chưa từng nhận khách, nên vé đã đóng phải có giờ check-in
           CASE WHEN t.ticket_status = 'CHECKED_IN'
                  OR (t.ticket_status = 'CHECKED_OUT' AND t.checked_in_at IS NOT NULL)
                THEN 1 ELSE 0 END AS hasArrived,
           CASE WHEN t.ticket_status = 'ARRIVED_WAITING_CLEANING' THEN 1 ELSE 0 END AS isWaitingRoom,
           t.checked_out_at AS leftAt,
           b.actual_check_out_at AS bookingLeftAt,
           t.room_type_id AS roomTypeId,
           1 AS quantity,
           COALESCE(r.name, t.room_type_name) AS name,
           r.service_tier AS serviceTier,
           r.price_per_night AS pricePerNight,
           r.total_rooms AS totalRooms
         FROM booking_order_tickets t
         INNER JOIN bookings b ON b.id = t.booking_id
         LEFT JOIN rooms r ON r.id = t.room_type_id
         WHERE b.hotel_id = ?
           AND b.check_in_at < ?
           AND b.check_out_at >= ?
           AND b.status NOT IN (${EXCLUDED_BOOKING_STATUSES})
           AND t.ticket_status NOT IN ('CANCELLED', 'PAYMENT_PENDING')`,
        stayParams,
      ),
      // Đơn cũ tạo trước khi có mã vé từng phòng: cả đơn check-in cùng lúc
      this.dataSource.query(
        `SELECT
           b.id AS bookingId,
           b.check_in_at AS checkInAt,
           b.check_out_at AS checkOutAt,
           b.status AS bookingStatus,
           CASE WHEN (${PAID_BOOKING_SQL}) THEN 1 ELSE 0 END AS isPaid,
           CASE WHEN b.status IN ('CHECKED_IN', 'COMPLETED') THEN 1 ELSE 0 END AS hasArrived,
           0 AS isWaitingRoom,
           b.actual_check_out_at AS leftAt,
           b.actual_check_out_at AS bookingLeftAt,
           br.room_id AS roomTypeId,
           br.quantity AS quantity,
           r.name AS name,
           r.service_tier AS serviceTier,
           COALESCE(r.price_per_night, br.price_per_night) AS pricePerNight,
           r.total_rooms AS totalRooms
         FROM bookings b
         INNER JOIN booking_rooms br ON br.booking_id = b.id
         LEFT JOIN rooms r ON r.id = br.room_id
         WHERE b.hotel_id = ?
           AND b.check_in_at < ?
           AND b.check_out_at >= ?
           AND b.status NOT IN (${EXCLUDED_BOOKING_STATUSES})
           AND NOT EXISTS (SELECT 1 FROM booking_order_tickets t WHERE t.booking_id = b.id)`,
        stayParams,
      ),
    ]);

    const countedInvoices = new Set<string>();
    let totalRentedRoomsCount = 0;
    let totalRentedRoomNights = 0;
    let noShowRoomsCount = 0;
    let lateRoomsCount = 0;
    for (const row of [...ticketRows, ...legacyRows]) {
      const kind = classifyRoom(row, now);
      if (!kind) continue;
      const nights = roomNightsInMonth(
        {
          checkInAt: row.checkInAt as Date | string,
          checkOutAt: row.checkOutAt as Date | string,
          leftAt: roomLeftAt(row, kind),
        },
        bounds.monthStartDate,
        bounds.monthEndInclusiveDate,
      );
      const quantity = Math.max(0, Math.floor(Number(row.quantity || 0)));
      if (nights === null || quantity === 0) continue;

      const bucket = bucketFor(String(row.roomTypeId), row);
      if (kind === 'LATE') {
        bucket.late += quantity;
        lateRoomsCount += quantity;
        continue;
      }
      if (kind === 'NO_SHOW') {
        bucket.noShow += quantity;
        noShowRoomsCount += quantity;
      }
      bucket.rooms += quantity;
      bucket.nights += quantity * nights;
      bucket.invoiceIds.add(String(row.bookingId));
      totalRentedRoomsCount += quantity;
      totalRentedRoomNights += quantity * nights;
      countedInvoices.add(String(row.bookingId));
    }

    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      totalRentedRoomsCount,
      noShowRoomsCount,
      lateRoomsCount,
      totalRentedRoomNights,
      qualifyingInvoicesCount: countedInvoices.size,
      roomTypes: [...buckets.values()].map(({ rooms, noShow, late, nights, invoiceIds, ...info }) => ({
        ...info,
        totalRentedRoomsCount: rooms,
        noShowRoomsCount: noShow,
        lateRoomsCount: late,
        totalRentedRoomNights: nights,
        qualifyingInvoicesCount: invoiceIds.size,
        percentageOfTotalRented:
          totalRentedRoomsCount > 0
            ? Number(((rooms / totalRentedRoomsCount) * 100).toFixed(1))
            : 0,
      })),
    };
  }
}
