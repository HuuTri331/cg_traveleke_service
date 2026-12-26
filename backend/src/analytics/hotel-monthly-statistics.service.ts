import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { toLocalHotelDate } from '../promotions/promotion-engine';
import { GuestCountTicket, stayedGuestsByTicket } from '../bookings/services/stay-guest-count';
import {
  computeMonthlyPromotionSubsidies,
  MonthlyPromotionSubsidies,
} from './hotel-promotion-subsidies';
import { loadPaidSurchargeByBooking } from './paid-extra-guest-surcharges';

const DEFAULT_HOTEL_TZ = 'Asia/Ho_Chi_Minh';

export interface AccessibleStatisticsHotelItem {
  id: string;
  name: string;
  address: string | null;
  starRating: number;
  coverImageUrl: string | null;
  staffRole: string;
}

export interface CompletedCustomerBookingPatternSlice {
  key: 'SINGLE_ROOM' | 'MULTI_ROOM_SAME_TYPE' | 'MULTI_TYPE_OR_REPEAT';
  label: string;
  /** Số khách thực tế đã ở và tỉ lệ trên tổng số khách */
  stayedGuestsCount: number;
  guestPercentage: number;
  uniqueCustomersCount: number;
  percentage: number;
  description: string;
}

export interface CompletedCustomerDailyPoint {
  date: string;
  dayOfMonth: number;
  dayLabel: string;
  stayedGuestsCount: number;
  cumulativeStayedGuests: number;
  newUniqueCustomers: number;
  cumulativeUniqueCustomers: number;
  completedInvoicesCount: number;
  completedRoomsCount: number;
}

export interface CompletedCustomerRoomTypePoint {
  roomTypeId: string;
  roomTypeName: string;
  serviceTier: string;
  pricePerNight: number;
  stayedGuestsCount: number;
  uniqueCustomersCount: number;
  completedRoomsCount: number;
  completedRoomNightsCount: number;
}

export interface CompletedCustomerSummaryRow {
  customerKey: string;
  userId: string;
  fullName: string;
  email: string;
  phone: string | null;
  countedAsUniqueCustomer: 1;
  bookedGuestsCount: number;
  stayedGuestsCount: number;
  completedInvoicesCount: number;
  totalRoomsRented: number;
  distinctRoomTypesCount: number;
  roomTypeNames: string[];
  firstCheckOutAt: string;
  latestCheckOutAt: string;
  /** Đã gồm phụ thu khách ở thêm mà khách đã trả */
  totalPaidRevenueVnd: number;
}

export interface HotelMonthlyStatisticsResponse {
  hotel: {
    id: string;
    name: string;
    address: string | null;
    starRating: number;
    timezone: string;
  };
  period: {
    month: number;
    year: number;
    periodLabel: string;
    monthStartDate: string;
    monthEndInclusiveDate: string;
    daysInMonth: number;
    evaluatedAt: string;
    isCurrentMonth: boolean;
  };
  completedCustomers: {
    /** Số khách thực tế đã check-in ở và trả phòng xong (mỗi lượt ở của một người = 1) */
    totalStayedGuests: number;
    totalBookedGuests: number;
    /** Số tài khoản đứng tên đặt phòng, không phải số người ở */
    totalUniqueCustomers: number;
    totalCompletedInvoices: number;
    totalCompletedRooms: number;
    totalCompletedRoomNights: number;
    singleRoomCustomersCount: number;
    multiRoomSameTypeCustomersCount: number;
    multiTypeOrRepeatCustomersCount: number;
    byBookingPattern: CompletedCustomerBookingPatternSlice[];
    dailyTimeline: CompletedCustomerDailyPoint[];
    byRoomType: CompletedCustomerRoomTypePoint[];
    customers: CompletedCustomerSummaryRow[];
  };
  promotionSubsidies: MonthlyPromotionSubsidies;
}

function getLocalYearMonthInTz(at: Date, timeZone = DEFAULT_HOTEL_TZ): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(at);
  const year = Number(parts.find((p) => p.type === 'year')?.value || at.getFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value || at.getMonth() + 1);
  return { year, month };
}

@Injectable()
export class HotelMonthlyStatisticsService {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Trả về danh sách khách sạn mà tài khoản hiện tại có thẩm quyền xem Thống kê dữ liệu khách sạn.
   * - ADMIN: toàn bộ khách sạn đang tồn tại (deleted_at IS NULL).
   * - QUẢN LÝ KHÁCH SẠN (EMPLOYEE + staff_role IN ('MANAGER', 'QUAN_LY') + ACTIVE): chỉ các khách sạn mình trực tiếp quản lý.
   * - NHÂN VIÊN LỄ TÂN / KHÁCH HÀNG: chặn nghiêm ngặt với 403 ForbiddenException.
   */
  async getAccessibleHotelsForActor(actor: {
    id: string | number;
    role: string;
  }): Promise<AccessibleStatisticsHotelItem[]> {
    if (!actor || !actor.id) {
      throw new ForbiddenException('Không xác định được tài khoản truy cập.');
    }

    if (actor.role === 'ADMIN') {
      const rows = await this.dataSource.query(
        `SELECT id, name, address, star_rating AS starRating, cover_image_url AS coverImageUrl
         FROM hotels
         WHERE deleted_at IS NULL
         ORDER BY id ASC`,
      );
      return (Array.isArray(rows) ? rows : []).map((r: Record<string, unknown>) => ({
        id: String(r.id),
        name: String(r.name || `Khách sạn #${r.id}`),
        address: r.address ? String(r.address) : null,
        starRating: Number(r.starRating || 0),
        coverImageUrl: r.coverImageUrl ? String(r.coverImageUrl) : null,
        staffRole: 'ADMIN',
      }));
    }

    if (actor.role !== 'EMPLOYEE') {
      throw new ForbiddenException(
        'Chỉ Quản lý khách sạn hoặc Quản trị viên hệ thống mới có quyền truy cập thống kê dữ liệu khách sạn.',
      );
    }

    const rows = await this.dataSource.query(
      `SELECT
         h.id AS id,
         h.name AS name,
         h.address AS address,
         h.star_rating AS starRating,
         h.cover_image_url AS coverImageUrl,
         hs.staff_role AS staffRole
       FROM hotel_staff hs
       INNER JOIN hotels h ON h.id = hs.hotel_id AND h.deleted_at IS NULL
       WHERE hs.staff_user_id = ?
         AND hs.status = 'ACTIVE'
         AND UPPER(hs.staff_role) IN ('MANAGER', 'QUAN_LY', 'OWNER', 'CHU_KHACH_SAN')
       ORDER BY hs.assigned_at DESC, h.id ASC`,
      [actor.id],
    );

    if (!Array.isArray(rows) || rows.length === 0) {
      throw new ForbiddenException(
        'Tài khoản Nhân viên lễ tân không có quyền truy cập trang thống kê dữ liệu quản lý khách sạn.',
      );
    }

    return rows.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      name: String(r.name || `Khách sạn #${r.id}`),
      address: r.address ? String(r.address) : null,
      starRating: Number(r.starRating || 0),
      coverImageUrl: r.coverImageUrl ? String(r.coverImageUrl) : null,
      staffRole: 'MANAGER',
    }));
  }

  /**
   * Thống kê dữ liệu chuyên sâu trong tháng của khách sạn dành riêng cho Quản lý khách sạn & Admin:
   * 1. Tổng số khách thực tế đã check-in ở và trả phòng xong trong tháng (cộng số khách của từng phòng),
   *    của các hóa đơn đã hoàn thành (COMPLETED) và đã qua thời gian check-out trả phòng.
   * 2. Tổng tiền các chương trình giảm giá đã hỗ trợ khách trong tháng (giảm trực tiếp + bù sau thanh toán).
   */
  async getHotelMonthlyStatistics(
    actor: { id: string | number; role: string },
    params?: {
      hotelId?: string | number;
      month?: number;
      year?: number;
    },
    now: Date = new Date(),
  ): Promise<HotelMonthlyStatisticsResponse> {
    const accessibleHotels = await this.getAccessibleHotelsForActor(actor);

    let targetHotel: AccessibleStatisticsHotelItem | undefined;
    const requestedHotelId =
      params?.hotelId !== undefined && params?.hotelId !== null && String(params.hotelId).trim() !== ''
        ? String(params.hotelId).trim()
        : '';

    if (requestedHotelId) {
      targetHotel = accessibleHotels.find((h) => String(h.id) === requestedHotelId);
      if (!targetHotel) {
        if (actor.role === 'ADMIN') {
          throw new NotFoundException(`Không tìm thấy khách sạn #${requestedHotelId}.`);
        }
        throw new ForbiddenException(
          'CROSS_HOTEL_ANALYTICS_FORBIDDEN: Quản lý khách sạn chỉ được phép xem dữ liệu thống kê của đúng khách sạn mình quản lý.',
        );
      }
    } else {
      targetHotel = accessibleHotels[0];
      if (!targetHotel) {
        throw new NotFoundException('Hiện chưa có khách sạn nào trên hệ thống để thống kê.');
      }
    }

    const hotelId = String(targetHotel.id);
    const currentYm = getLocalYearMonthInTz(now, DEFAULT_HOTEL_TZ);
    const targetMonth =
      params?.month !== undefined && params?.month !== null ? Number(params.month) : currentYm.month;
    const targetYear =
      params?.year !== undefined && params?.year !== null ? Number(params.year) : currentYm.year;

    if (!Number.isInteger(targetMonth) || targetMonth < 1 || targetMonth > 12) {
      throw new BadRequestException('Tháng thống kê không hợp lệ (chấp nhận từ 1 đến 12).');
    }
    if (!Number.isInteger(targetYear) || targetYear < 2000 || targetYear > 2100) {
      throw new BadRequestException('Năm thống kê không hợp lệ.');
    }

    const pad2 = (v: number) => String(v).padStart(2, '0');
    const daysInMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
    const monthStartDate = `${targetYear}-${pad2(targetMonth)}-01`;
    const monthEndInclusiveDate = `${targetYear}-${pad2(targetMonth)}-${pad2(daysInMonth)}`;
    const nextYear = targetMonth === 12 ? targetYear + 1 : targetYear;
    const nextMonth = targetMonth === 12 ? 1 : targetMonth + 1;
    const monthEndExclusiveDate = `${nextYear}-${pad2(nextMonth)}-01`;

    const monthStartAt = new Date(`${monthStartDate}T00:00:00+07:00`);
    const monthEndExclusiveAt = new Date(`${monthEndExclusiveDate}T00:00:00+07:00`);
    const isCurrentMonth = targetYear === currentYm.year && targetMonth === currentYm.month;

    const [completedCustomers, promotionSubsidies] = await Promise.all([
      this.computeCompletedUniqueCustomers({
        hotelId,
        targetMonth,
        daysInMonth,
        monthStartDate,
        monthStartAt,
        monthEndExclusiveAt,
        now,
      }),
      computeMonthlyPromotionSubsidies(this.dataSource, {
        hotelId,
        monthStartDate,
        monthEndInclusiveDate,
        daysInMonth,
        monthStartAt,
        monthEndExclusiveAt,
      }),
    ]);

    return {
      hotel: {
        id: hotelId,
        name: targetHotel.name,
        address: targetHotel.address,
        starRating: targetHotel.starRating,
        timezone: DEFAULT_HOTEL_TZ,
      },
      period: {
        month: targetMonth,
        year: targetYear,
        periodLabel: `Tháng ${pad2(targetMonth)}/${targetYear}`,
        monthStartDate,
        monthEndInclusiveDate,
        daysInMonth,
        evaluatedAt: now.toISOString(),
        isCurrentMonth,
      },
      completedCustomers,
      promotionSubsidies,
    };
  }

  /**
   * SỐ LIỆU ĐẶC TRƯNG 1:
   * Số khách thực tế đã ở, của hóa đơn đã hoàn thành (status = 'COMPLETED') VÀ đã qua thời gian trả phòng.
   * Một tài khoản có thể đặt nhiều phòng cho nhiều người, nên cộng số khách ghi lúc check-in của từng phòng
   * (đặt 8 người mà 7 người đến thì tính 7). Đơn cũ chưa ghi số khách lúc check-in thì lấy số khách trên hóa đơn.
   * Số tài khoản đặt phòng (unique) vẫn được trả kèm để đối chiếu.
   */
  private async computeCompletedUniqueCustomers(params: {
    hotelId: string;
    targetMonth: number;
    daysInMonth: number;
    monthStartDate: string;
    monthStartAt: Date;
    monthEndExclusiveAt: Date;
    now: Date;
  }): Promise<HotelMonthlyStatisticsResponse['completedCustomers']> {
    const {
      hotelId,
      targetMonth,
      daysInMonth,
      monthStartAt,
      monthEndExclusiveAt,
      now,
    } = params;
    const pad2 = (v: number) => String(v).padStart(2, '0');
    const yearPrefix = params.monthStartDate.slice(0, 7);

    // Nạp danh sách toàn bộ hạng phòng của khách sạn để biểu đồ theo hạng phòng hiển thị đầy đủ
    const hotelRoomRows = (await this.dataSource
      .query(
        `SELECT id, name, COALESCE(service_tier, 'STANDARD') AS serviceTier, price_per_night AS pricePerNight
         FROM rooms
         WHERE hotel_id = ? AND deleted_at IS NULL
         ORDER BY price_per_night ASC, id ASC`,
        [hotelId],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    // Nạp các đơn đặt phòng thuộc khách sạn đã ghi nhận hoàn thành (COMPLETED)
    // VÀ đã qua thời gian check-out trả phòng (check_out_at <= now và COALESCE(actual_check_out_at, check_out_at) <= now)
    // VÀ thời điểm hoàn tất trả phòng nằm trong tháng đang xét [monthStartAt, monthEndExclusiveAt)
    const completedBookingRows = (await this.dataSource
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
           b.total_guests AS totalGuests,
           b.estimated_total AS estimatedTotal,
           b.check_in_at AS checkInAt,
           b.check_out_at AS checkOutAt,
           b.actual_check_out_at AS actualCheckOutAt
         FROM bookings b
         LEFT JOIN users u ON u.id = b.user_id
         WHERE b.hotel_id = ?
           AND b.status = 'COMPLETED'
           AND b.check_out_at <= ?
           AND COALESCE(b.actual_check_out_at, b.check_out_at) <= ?
           AND COALESCE(b.actual_check_out_at, b.check_out_at) >= ?
           AND COALESCE(b.actual_check_out_at, b.check_out_at) < ?
         ORDER BY COALESCE(b.actual_check_out_at, b.check_out_at) ASC, b.id ASC`,
        [hotelId, now, now, monthStartAt, monthEndExclusiveAt],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    const bookingIds = completedBookingRows.map((r) => String(r.bookingId));
    const surchargeByBooking = await loadPaidSurchargeByBooking(this.dataSource, hotelId);

    // Nạp chi tiết dòng phòng của các đơn hoàn thành để biết số lượng phòng & hạng phòng từng khách đã thuê
    let bookingRoomRows: Array<Record<string, unknown>> = [];
    const ticketsByBookingId = new Map<string, Array<GuestCountTicket & { roomTypeId: string; roomTypeName: string }>>();
    if (bookingIds.length > 0) {
      const ph = bookingIds.map(() => '?').join(',');
      const ticketRows = await this.dataSource.query(
        `SELECT
           t.id AS id,
           t.booking_id AS bookingId,
           t.room_type_id AS roomTypeId,
           t.room_type_name AS roomTypeName,
           t.ticket_status AS ticketStatus,
           t.adults_count AS adultsCount,
           t.children_count AS childrenCount,
           t.checked_in_at AS checkedInAt,
           t.checked_in_guest_count AS checkedInGuestCount
         FROM booking_order_tickets t
         WHERE t.booking_id IN (${ph})
         ORDER BY t.booking_id ASC, t.ticket_index ASC`,
        bookingIds,
      );
      for (const row of Array.isArray(ticketRows) ? ticketRows : []) {
        const bid = String(row.bookingId);
        if (!ticketsByBookingId.has(bid)) ticketsByBookingId.set(bid, []);
        ticketsByBookingId.get(bid)!.push(row);
      }
      bookingRoomRows = (await this.dataSource
        .query(
          `SELECT
             br.booking_id AS bookingId,
             br.room_id AS roomId,
             COALESCE(r.name, CONCAT('Hạng phòng #', br.room_id)) AS roomName,
             COALESCE(r.service_tier, 'STANDARD') AS serviceTier,
             COALESCE(r.price_per_night, br.price_per_night, 0) AS pricePerNight,
             br.quantity AS quantity,
             br.nights AS nights
           FROM booking_rooms br
           LEFT JOIN rooms r ON r.id = br.room_id
           WHERE br.booking_id IN (${ph})`,
          bookingIds,
        )
        .catch(() => [])) as Array<Record<string, unknown>>;
    }

    const roomsByBookingId = new Map<
      string,
      Array<{
        roomId: string;
        roomName: string;
        serviceTier: string;
        pricePerNight: number;
        quantity: number;
        nights: number;
      }>
    >();
    for (const row of bookingRoomRows) {
      const bid = String(row.bookingId);
      if (!roomsByBookingId.has(bid)) roomsByBookingId.set(bid, []);
      roomsByBookingId.get(bid)!.push({
        roomId: String(row.roomId),
        roomName: String(row.roomName || `Phòng #${row.roomId}`),
        serviceTier: String(row.serviceTier || 'STANDARD'),
        pricePerNight: Math.round(Number(row.pricePerNight || 0)),
        quantity: Math.max(1, Number(row.quantity || 1)),
        nights: Math.max(1, Number(row.nights || 1)),
      });
    }

    interface CustomerAgg {
      customerKey: string;
      userId: string;
      fullName: string;
      email: string;
      phone: string | null;
      completedBookingIds: Set<string>;
      totalRoomsRented: number;
      totalRoomNights: number;
      bookedGuests: number;
      stayedGuests: number;
      roomTypeIds: Set<string>;
      roomTypeNames: Set<string>;
      firstCheckOutAt: Date;
      latestCheckOutAt: Date;
      firstCheckOutLocalDate: string;
      totalPaidRevenueVnd: number;
    }

    const customerMap = new Map<string, CustomerAgg>();
    const dailyInvoicesCount = new Map<string, number>();
    const dailyRoomsCount = new Map<string, number>();
    const dailyGuestsCount = new Map<string, number>();

    const roomTypeStatsMap = new Map<
      string,
      {
        roomTypeId: string;
        roomTypeName: string;
        serviceTier: string;
        pricePerNight: number;
        stayedGuestsCount: number;
        uniqueCustomerKeys: Set<string>;
        completedRoomsCount: number;
        completedRoomNightsCount: number;
      }
    >();

    for (const hr of hotelRoomRows) {
      const rid = String(hr.id);
      roomTypeStatsMap.set(rid, {
        roomTypeId: rid,
        roomTypeName: String(hr.name || `Hạng phòng #${rid}`),
        serviceTier: String(hr.serviceTier || 'STANDARD'),
        pricePerNight: Math.round(Number(hr.pricePerNight || 0)),
        stayedGuestsCount: 0,
        uniqueCustomerKeys: new Set<string>(),
        completedRoomsCount: 0,
        completedRoomNightsCount: 0,
      });
    }

    let totalStayedGuests = 0;
    let totalBookedGuests = 0;
    let totalCompletedInvoices = 0;
    let totalCompletedRooms = 0;
    let totalCompletedRoomNights = 0;

    for (const bRow of completedBookingRows) {
      const bid = String(bRow.bookingId);
      const bRooms = roomsByBookingId.get(bid) || [];
      const fallbackRoomCount = Math.max(0, Number(bRow.requestedRoomCount || 0));

      // Phải là đơn đặt thuê phòng hợp lệ (có ít nhất 1 phòng)
      if (bRooms.length === 0 && fallbackRoomCount <= 0) {
        continue;
      }

      const rawCheckOut = new Date((bRow.actualCheckOutAt || bRow.checkOutAt) as string | Date);
      const scheduledCheckOut = new Date(bRow.checkOutAt as string | Date);
      if (Number.isNaN(rawCheckOut.getTime()) || Number.isNaN(scheduledCheckOut.getTime())) {
        continue;
      }
      // Đảm bảo chắc chắn đã qua thời gian check-out trả phòng
      if (scheduledCheckOut.getTime() > now.getTime() || rawCheckOut.getTime() > now.getTime()) {
        continue;
      }
      if (
        rawCheckOut.getTime() < monthStartAt.getTime() ||
        rawCheckOut.getTime() >= monthEndExclusiveAt.getTime()
      ) {
        continue;
      }

      const checkOutLocalDate = toLocalHotelDate(rawCheckOut, DEFAULT_HOTEL_TZ);
      if (!checkOutLocalDate.startsWith(yearPrefix)) {
        continue;
      }

      const uid =
        bRow.userId !== null && bRow.userId !== undefined && String(bRow.userId).trim() !== ''
          ? String(bRow.userId).trim()
          : '';
      const normEmail = String(bRow.userEmail || bRow.contactEmail || '')
        .trim()
        .toLowerCase();
      const customerKey = uid ? `USER:${uid}` : `GUEST:${normEmail || bid}`;

      let bookingRoomsQty = 0;
      let bookingRoomNights = 0;
      if (bRooms.length > 0) {
        for (const rm of bRooms) {
          bookingRoomsQty += rm.quantity;
          bookingRoomNights += rm.quantity * rm.nights;
          if (!roomTypeStatsMap.has(rm.roomId)) {
            roomTypeStatsMap.set(rm.roomId, {
              roomTypeId: rm.roomId,
              roomTypeName: rm.roomName,
              serviceTier: rm.serviceTier,
              pricePerNight: rm.pricePerNight,
              stayedGuestsCount: 0,
              uniqueCustomerKeys: new Set<string>(),
              completedRoomsCount: 0,
              completedRoomNightsCount: 0,
            });
          }
          const rtBucket = roomTypeStatsMap.get(rm.roomId)!;
          rtBucket.uniqueCustomerKeys.add(customerKey);
          rtBucket.completedRoomsCount += rm.quantity;
          rtBucket.completedRoomNightsCount += rm.quantity * rm.nights;
        }
      } else {
        bookingRoomsQty = Math.max(1, fallbackRoomCount);
        const ci = new Date(bRow.checkInAt as string | Date);
        const diffDays = !Number.isNaN(ci.getTime())
          ? Math.max(1, Math.round((scheduledCheckOut.getTime() - ci.getTime()) / 86_400_000))
          : 1;
        bookingRoomNights = bookingRoomsQty * diffDays;
      }

      const { bookedGuests, stayedGuests, guestsByRoomType } = this.countStayedGuests(
        Number(bRow.totalGuests || 0),
        ticketsByBookingId.get(bid) || [],
        bRooms,
        bookingRoomsQty,
      );
      totalBookedGuests += bookedGuests;
      totalStayedGuests += stayedGuests;
      dailyGuestsCount.set(
        checkOutLocalDate,
        (dailyGuestsCount.get(checkOutLocalDate) || 0) + stayedGuests,
      );
      for (const [roomTypeId, { name, guests }] of guestsByRoomType) {
        // Phòng đổi do sự cố có thể thuộc hạng khác với hạng đã đặt
        if (!roomTypeStatsMap.has(roomTypeId)) {
          roomTypeStatsMap.set(roomTypeId, {
            roomTypeId,
            roomTypeName: name,
            serviceTier: 'STANDARD',
            pricePerNight: 0,
            stayedGuestsCount: 0,
            uniqueCustomerKeys: new Set<string>(),
            completedRoomsCount: 0,
            completedRoomNightsCount: 0,
          });
        }
        roomTypeStatsMap.get(roomTypeId)!.stayedGuestsCount += guests;
      }

      totalCompletedInvoices += 1;
      totalCompletedRooms += bookingRoomsQty;
      totalCompletedRoomNights += bookingRoomNights;

      dailyInvoicesCount.set(
        checkOutLocalDate,
        (dailyInvoicesCount.get(checkOutLocalDate) || 0) + 1,
      );
      dailyRoomsCount.set(
        checkOutLocalDate,
        (dailyRoomsCount.get(checkOutLocalDate) || 0) + bookingRoomsQty,
      );

      let agg = customerMap.get(customerKey);
      if (!agg) {
        agg = {
          customerKey,
          userId: uid || bid,
          fullName: String(bRow.userFullName || bRow.contactName || `Khách hàng #${uid || bid}`),
          email: String(bRow.userEmail || bRow.contactEmail || '—'),
          phone: bRow.userPhone
            ? String(bRow.userPhone)
            : bRow.contactPhone
              ? String(bRow.contactPhone)
              : null,
          completedBookingIds: new Set<string>(),
          totalRoomsRented: 0,
          totalRoomNights: 0,
          bookedGuests: 0,
          stayedGuests: 0,
          roomTypeIds: new Set<string>(),
          roomTypeNames: new Set<string>(),
          firstCheckOutAt: rawCheckOut,
          latestCheckOutAt: rawCheckOut,
          firstCheckOutLocalDate: checkOutLocalDate,
          totalPaidRevenueVnd: 0,
        };
        customerMap.set(customerKey, agg);
      }

      agg.completedBookingIds.add(bid);
      agg.totalRoomsRented += bookingRoomsQty;
      agg.totalRoomNights += bookingRoomNights;
      agg.bookedGuests += bookedGuests;
      agg.stayedGuests += stayedGuests;
      agg.totalPaidRevenueVnd +=
        Math.max(0, Math.round(Number(bRow.estimatedTotal || 0))) + (surchargeByBooking.get(bid) || 0);

      for (const rm of bRooms) {
        agg.roomTypeIds.add(rm.roomId);
        agg.roomTypeNames.add(rm.roomName);
      }

      if (rawCheckOut.getTime() < agg.firstCheckOutAt.getTime()) {
        agg.firstCheckOutAt = rawCheckOut;
        agg.firstCheckOutLocalDate = checkOutLocalDate;
      }
      if (rawCheckOut.getTime() > agg.latestCheckOutAt.getTime()) {
        agg.latestCheckOutAt = rawCheckOut;
      }
    }

    const totalUniqueCustomers = customerMap.size;
    let singleRoomCustomersCount = 0;
    let multiRoomSameTypeCustomersCount = 0;
    let multiTypeOrRepeatCustomersCount = 0;
    const guestsByPattern = { SINGLE_ROOM: 0, MULTI_ROOM_SAME_TYPE: 0, MULTI_TYPE_OR_REPEAT: 0 };
    const newUniqueByDate = new Map<string, number>();

    const customers: CompletedCustomerSummaryRow[] = [];
    for (const agg of customerMap.values()) {
      newUniqueByDate.set(
        agg.firstCheckOutLocalDate,
        (newUniqueByDate.get(agg.firstCheckOutLocalDate) || 0) + 1,
      );

      if (agg.completedBookingIds.size === 1 && agg.totalRoomsRented <= 1) {
        singleRoomCustomersCount += 1;
        guestsByPattern.SINGLE_ROOM += agg.stayedGuests;
      } else if (agg.completedBookingIds.size === 1 && agg.roomTypeIds.size <= 1) {
        multiRoomSameTypeCustomersCount += 1;
        guestsByPattern.MULTI_ROOM_SAME_TYPE += agg.stayedGuests;
      } else {
        multiTypeOrRepeatCustomersCount += 1;
        guestsByPattern.MULTI_TYPE_OR_REPEAT += agg.stayedGuests;
      }

      customers.push({
        customerKey: agg.customerKey,
        userId: agg.userId,
        fullName: agg.fullName,
        email: agg.email,
        phone: agg.phone,
        countedAsUniqueCustomer: 1,
        bookedGuestsCount: agg.bookedGuests,
        stayedGuestsCount: agg.stayedGuests,
        completedInvoicesCount: agg.completedBookingIds.size,
        totalRoomsRented: agg.totalRoomsRented,
        distinctRoomTypesCount: Math.max(1, agg.roomTypeIds.size),
        roomTypeNames:
          agg.roomTypeNames.size > 0 ? [...agg.roomTypeNames] : ['Phòng tiêu chuẩn'],
        firstCheckOutAt: agg.firstCheckOutAt.toISOString(),
        latestCheckOutAt: agg.latestCheckOutAt.toISOString(),
        totalPaidRevenueVnd: agg.totalPaidRevenueVnd,
      });
    }

    customers.sort(
      (a, b) => new Date(b.latestCheckOutAt).getTime() - new Date(a.latestCheckOutAt).getTime(),
    );

    const pct = (n: number) =>
      totalUniqueCustomers > 0 ? Number(((n / totalUniqueCustomers) * 100).toFixed(1)) : 0;

    const guestPart = (key: keyof typeof guestsByPattern) => ({
      stayedGuestsCount: guestsByPattern[key],
      guestPercentage:
        totalStayedGuests > 0
          ? Number(((guestsByPattern[key] / totalStayedGuests) * 100).toFixed(1))
          : 0,
    });

    const byBookingPattern: CompletedCustomerBookingPatternSlice[] = [
      {
        key: 'SINGLE_ROOM',
        label: 'Đặt 1 phòng',
        ...guestPart('SINGLE_ROOM'),
        uniqueCustomersCount: singleRoomCustomersCount,
        percentage: pct(singleRoomCustomersCount),
        description:
          'Số khách đã ở theo các đơn chỉ đặt 1 phòng, đã hoàn thành hóa đơn và qua giờ trả phòng.',
      },
      {
        key: 'MULTI_ROOM_SAME_TYPE',
        label: 'Đặt nhiều phòng cùng loại',
        ...guestPart('MULTI_ROOM_SAME_TYPE'),
        uniqueCustomersCount: multiRoomSameTypeCustomersCount,
        percentage: pct(multiRoomSameTypeCustomersCount),
        description:
          'Số khách đã ở theo các đơn đặt nhiều phòng cùng hạng, cộng số người check-in của từng phòng.',
      },
      {
        key: 'MULTI_TYPE_OR_REPEAT',
        label: 'Đặt nhiều loại phòng / nhiều đơn',
        ...guestPart('MULTI_TYPE_OR_REPEAT'),
        uniqueCustomersCount: multiTypeOrRepeatCustomersCount,
        percentage: pct(multiTypeOrRepeatCustomersCount),
        description:
          'Số khách đã ở theo các tài khoản đặt nhiều loại phòng hoặc nhiều đơn trong tháng, cộng số người check-in của từng phòng.',
      },
    ];

    const dailyTimeline: CompletedCustomerDailyPoint[] = [];
    let runningUnique = 0;
    let runningGuests = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${yearPrefix}-${pad2(d)}`;
      const newUnique = newUniqueByDate.get(dateStr) || 0;
      runningUnique += newUnique;
      const dayGuests = dailyGuestsCount.get(dateStr) || 0;
      runningGuests += dayGuests;
      dailyTimeline.push({
        date: dateStr,
        dayOfMonth: d,
        dayLabel: `${pad2(d)}/${pad2(targetMonth)}`,
        stayedGuestsCount: dayGuests,
        cumulativeStayedGuests: runningGuests,
        newUniqueCustomers: newUnique,
        cumulativeUniqueCustomers: runningUnique,
        completedInvoicesCount: dailyInvoicesCount.get(dateStr) || 0,
        completedRoomsCount: dailyRoomsCount.get(dateStr) || 0,
      });
    }

    const byRoomType: CompletedCustomerRoomTypePoint[] = [...roomTypeStatsMap.values()].map(
      (rt) => ({
        roomTypeId: rt.roomTypeId,
        roomTypeName: rt.roomTypeName,
        serviceTier: rt.serviceTier,
        pricePerNight: rt.pricePerNight,
        stayedGuestsCount: rt.stayedGuestsCount,
        uniqueCustomersCount: rt.uniqueCustomerKeys.size,
        completedRoomsCount: rt.completedRoomsCount,
        completedRoomNightsCount: rt.completedRoomNightsCount,
      }),
    );

    return {
      totalStayedGuests,
      totalBookedGuests,
      totalUniqueCustomers,
      totalCompletedInvoices,
      totalCompletedRooms,
      totalCompletedRoomNights,
      singleRoomCustomersCount,
      multiRoomSameTypeCustomersCount,
      multiTypeOrRepeatCustomersCount,
      byBookingPattern,
      dailyTimeline,
      byRoomType,
      customers,
    };
  }

  /** Số khách đã ở của một đơn đã trả phòng, tách theo hạng phòng. */
  private countStayedGuests(
    invoiceGuests: number,
    tickets: Array<GuestCountTicket & { roomTypeId: string; roomTypeName: string }>,
    rooms: Array<{ roomId: string; roomName: string; quantity: number }>,
    roomsQty: number,
  ) {
    const bookedGuests = Math.max(1, invoiceGuests);
    // Đơn cũ (chưa có vé, hoặc vé chưa ghi giờ nhận phòng) coi như khách đến đủ như hóa đơn
    const recorded = tickets.some((t) => t.checkedInAt);
    const guestsByRoomType = new Map<string, { name: string; guests: number }>();
    const add = (roomTypeId: string, name: string, guests: number) => {
      const bucket = guestsByRoomType.get(roomTypeId) || { name, guests: 0 };
      bucket.guests += guests;
      guestsByRoomType.set(roomTypeId, bucket);
    };

    let stayedGuests = 0;
    if (recorded) {
      const stayed = stayedGuestsByTicket(tickets, bookedGuests);
      for (const t of tickets) {
        const guests = stayed.get(String(t.id)) || 0;
        stayedGuests += guests;
        if (guests > 0) add(String(t.roomTypeId), String(t.roomTypeName), guests);
      }
    } else {
      stayedGuests = bookedGuests;
      let roomIndex = 0;
      for (const room of rooms) {
        for (let i = 0; i < room.quantity; i += 1, roomIndex += 1) {
          const share =
            Math.floor(bookedGuests / roomsQty) + (roomIndex < bookedGuests % roomsQty ? 1 : 0);
          add(room.roomId, room.roomName, share);
        }
      }
    }
    return { bookedGuests, stayedGuests, guestsByRoomType };
  }
}
