import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  affectsRoomCharge,
  affectsServiceCharge,
  toLocalHotelDate,
} from '../promotions/promotion-engine';
import { PromotionCampaign } from '../promotions/entities/promotion-campaign.entity';

const DEFAULT_HOTEL_TZ = 'Asia/Ho_Chi_Minh';

const EXCLUDED_UNPUBLISHED_CAMPAIGN_STATUSES = new Set<string>([
  'DRAFT',
  'SUBMITTED',
  'REJECTED',
  'CANCELLED_BEFORE_START',
]);

export type CampaignDiscountScopeCategory =
  | 'ROOM_ONLY'
  | 'SERVICE_ONLY'
  | 'BOTH_ROOM_AND_SERVICE';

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
  uniqueCustomersCount: number;
  percentage: number;
  description: string;
}

export interface CompletedCustomerDailyPoint {
  date: string;
  dayOfMonth: number;
  dayLabel: string;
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
  completedInvoicesCount: number;
  totalRoomsRented: number;
  distinctRoomTypesCount: number;
  roomTypeNames: string[];
  firstCheckOutAt: string;
  latestCheckOutAt: string;
  totalPaidRevenueVnd: number;
}

export interface PromotionPieItemizedSlice {
  key: string;
  category: 'ROOM_RENTAL' | 'PAID_SERVICE';
  serviceId: string | null;
  label: string;
  shortLabel: string;
  amount: number;
  percentage: number;
  invoicesCount: number;
}

export interface PaidServiceDiscountBreakdownRow {
  serviceId: string;
  serviceName: string;
  unit: string;
  discountAmount: number;
  invoicesCount: number;
  percentageOfTotalSubsidy: number;
  percentageOfServiceSubsidy: number;
}

export interface CampaignServiceDiscountSubItem {
  serviceId: string;
  serviceName: string;
  discountAmount: number;
  invoicesCount: number;
}

export interface CampaignMonthlySubsidyRow {
  campaignId: string;
  code: string;
  name: string;
  status: string;
  scopeCategory: CampaignDiscountScopeCategory;
  scopeLabel: string;
  discountSummaryText: string;
  originalStartDate: string;
  originalEndInclusiveDate: string;
  effectiveStartDate: string;
  effectiveEndInclusiveDate: string;
  isClippedToMonthBoundary: boolean;
  participatingInvoicesCount: number;
  excludedOutOfMonthInvoicesCount: number;
  roomDiscountAmount: number;
  serviceDiscountAmount: number;
  totalDiscountAmount: number;
  percentageOfTotalSubsidy: number;
  services: CampaignServiceDiscountSubItem[];
}

export interface CampaignScopeSummaryItem {
  scopeCategory: CampaignDiscountScopeCategory;
  label: string;
  campaignsCount: number;
  participatingInvoicesCount: number;
  roomDiscountAmount: number;
  serviceDiscountAmount: number;
  totalDiscountAmount: number;
  percentage: number;
}

export interface DailyPromotionSubsidyPoint {
  date: string;
  dayOfMonth: number;
  dayLabel: string;
  roomDiscountAmount: number;
  serviceDiscountAmount: number;
  totalDiscountAmount: number;
  invoicesCount: number;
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
  promotionSubsidies: {
    grandTotalSubsidyAmount: number;
    roomRentalDiscountAmount: number;
    roomRentalDiscountedInvoicesCount: number;
    paidServicesDiscountAmount: number;
    paidServicesDiscountedInvoicesCount: number;
    totalParticipatingInvoicesCount: number;
    overlappingCampaignsCount: number;
    clippedBoundaryCampaignsCount: number;
    pieItemizedSlices: PromotionPieItemizedSlice[];
    paidServicesBreakdown: PaidServiceDiscountBreakdownRow[];
    campaignsBreakdown: CampaignMonthlySubsidyRow[];
    byCampaignScope: CampaignScopeSummaryItem[];
    dailySubsidyTimeline: DailyPromotionSubsidyPoint[];
  };
}

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    try {
      return JSON.parse(trimmed) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function cleanServiceDisplayName(rawName: string): string {
  const s = String(rawName || '').trim();
  if (!s) return 'Dịch vụ trả phí';
  return s.replace(/\s*\([^()]+\)\s*$/, '').trim() || s;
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
   * 1. Tổng số khách hàng duy nhất (deduplicated = 1 khách/người) trong tháng đã đặt thuê phòng,
   *    hóa đơn đã ghi nhận hoàn thành (COMPLETED) và đã qua thời gian check-out trả phòng.
   * 2. Tổng chi phí ưu đãi giảm giá đã hỗ trợ khách hàng trong các chương trình sự kiện có lịch diễn ra
   *    trong tháng đó — cắt chính xác theo biên ngày đầu tháng / cuối tháng (loại trừ mọi hóa đơn ngoài tháng
   *    kể cả khi chương trình kéo dài qua 2 tháng), và bóc tách chi tiết số tiền giảm giá thuê phòng cùng
   *    số tiền giảm giá của TỪNG dịch vụ trả phí cụ thể.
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
      this.computeMonthlyPromotionSubsidies({
        hotelId,
        targetMonth,
        daysInMonth,
        monthStartDate,
        monthEndInclusiveDate,
        monthEndExclusiveDate,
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
   * Tổng số lượng khách hàng duy nhất trong tháng đã đặt thuê phòng tại khách sạn,
   * hóa đơn đã ghi nhận hoàn thành (status = 'COMPLETED') VÀ đã qua thời gian check-out trả phòng.
   * Mỗi khách hàng dù đặt phòng đơn giản nhất hay đặt 3-4 loại phòng khác loại/cùng loại hay nhiều đơn
   * trong tháng cũng chỉ tính duy nhất = 1 khách.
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

    // Nạp chi tiết dòng phòng của các đơn hoàn thành để biết số lượng phòng & hạng phòng từng khách đã thuê
    let bookingRoomRows: Array<Record<string, unknown>> = [];
    if (bookingIds.length > 0) {
      const ph = bookingIds.map(() => '?').join(',');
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

    const roomTypeStatsMap = new Map<
      string,
      {
        roomTypeId: string;
        roomTypeName: string;
        serviceTier: string;
        pricePerNight: number;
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
        uniqueCustomerKeys: new Set<string>(),
        completedRoomsCount: 0,
        completedRoomNightsCount: 0,
      });
    }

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
      agg.totalPaidRevenueVnd += Math.max(0, Math.round(Number(bRow.estimatedTotal || 0)));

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
    const newUniqueByDate = new Map<string, number>();

    const customers: CompletedCustomerSummaryRow[] = [];
    for (const agg of customerMap.values()) {
      newUniqueByDate.set(
        agg.firstCheckOutLocalDate,
        (newUniqueByDate.get(agg.firstCheckOutLocalDate) || 0) + 1,
      );

      if (agg.completedBookingIds.size === 1 && agg.totalRoomsRented <= 1) {
        singleRoomCustomersCount += 1;
      } else if (agg.completedBookingIds.size === 1 && agg.roomTypeIds.size <= 1) {
        multiRoomSameTypeCustomersCount += 1;
      } else {
        multiTypeOrRepeatCustomersCount += 1;
      }

      customers.push({
        customerKey: agg.customerKey,
        userId: agg.userId,
        fullName: agg.fullName,
        email: agg.email,
        phone: agg.phone,
        countedAsUniqueCustomer: 1,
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

    const byBookingPattern: CompletedCustomerBookingPatternSlice[] = [
      {
        key: 'SINGLE_ROOM',
        label: 'Đặt 1 phòng hoàn tất (Tính = 1 khách)',
        uniqueCustomersCount: singleRoomCustomersCount,
        percentage: pct(singleRoomCustomersCount),
        description:
          'Khách đặt 1 phòng (kể cả hạng phòng đơn giản nhất), đã hoàn thành hóa đơn và qua giờ check-out.',
      },
      {
        key: 'MULTI_ROOM_SAME_TYPE',
        label: 'Đặt nhiều phòng cùng loại (Vẫn tính = 1 khách)',
        uniqueCustomersCount: multiRoomSameTypeCustomersCount,
        percentage: pct(multiRoomSameTypeCustomersCount),
        description:
          'Khách đặt 2–4+ phòng cùng hạng trong hóa đơn hoàn tất, đã trả phòng — chỉ ghi nhận 1 khách duy nhất.',
      },
      {
        key: 'MULTI_TYPE_OR_REPEAT',
        label: 'Đặt nhiều loại phòng / nhiều đơn (Vẫn tính = 1 khách)',
        uniqueCustomersCount: multiTypeOrRepeatCustomersCount,
        percentage: pct(multiTypeOrRepeatCustomersCount),
        description:
          'Khách đặt 3–4 loại phòng khác nhau hoặc quay lại đặt nhiều đơn hoàn tất trong tháng — chỉ tính 1 khách.',
      },
    ];

    const dailyTimeline: CompletedCustomerDailyPoint[] = [];
    let runningUnique = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${yearPrefix}-${pad2(d)}`;
      const newUnique = newUniqueByDate.get(dateStr) || 0;
      runningUnique += newUnique;
      dailyTimeline.push({
        date: dateStr,
        dayOfMonth: d,
        dayLabel: `${pad2(d)}/${pad2(targetMonth)}`,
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
        uniqueCustomersCount: rt.uniqueCustomerKeys.size,
        completedRoomsCount: rt.completedRoomsCount,
        completedRoomNightsCount: rt.completedRoomNightsCount,
      }),
    );

    return {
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

  /**
   * SỐ LIỆU ĐẶC TRƯNG 2:
   * Tổng số tiền ưu đãi giảm giá hỗ trợ khách hàng trong các chương trình sự kiện diễn ra trong tháng:
   * - Bước 1: Kiểm tra lịch diễn ra của từng chương trình khuyến mãi có giao với [01/MM, cuối tháng/MM] không.
   *   Nếu chương trình vắt qua 2 tháng (VD: 25/11 -> 03/12), cắt chính xác vùng hiệu lực trong tháng 12 là [01/12 -> 03/12].
   * - Bước 2: Chỉ xét các hóa đơn đặt trong đúng khung thời gian giao nhau [effectiveStartAt, effectiveEndExclusiveAt)
   *   thuộc tháng đang tính (tuyệt đối loại bỏ các hóa đơn đặt từ 25/11 -> 30/11).
   * - Bước 3: Phân loại chương trình (Giảm giá thuê phòng / Giảm giá dịch vụ trả phí / Cả hai) và bóc tách rõ ràng:
   *   + Số tiền giảm giá đặt thuê phòng trong tháng.
   *   + Số tiền giảm giá cho TỪNG dịch vụ trả phí cụ thể (liệt kê riêng từng dịch vụ trả phí).
   *   + Tổng toàn bộ vùng biểu đồ tròn = Tổng tiền giảm thuê phòng + Tổng tiền giảm của từng dịch vụ trả phí.
   */
  private async computeMonthlyPromotionSubsidies(params: {
    hotelId: string;
    targetMonth: number;
    daysInMonth: number;
    monthStartDate: string;
    monthEndInclusiveDate: string;
    monthEndExclusiveDate: string;
    monthStartAt: Date;
    monthEndExclusiveAt: Date;
  }): Promise<HotelMonthlyStatisticsResponse['promotionSubsidies']> {
    const {
      hotelId,
      targetMonth,
      daysInMonth,
      monthStartDate,
      monthEndInclusiveDate,
      monthEndExclusiveDate,
      monthStartAt,
      monthEndExclusiveAt,
    } = params;
    const pad2 = (v: number) => String(v).padStart(2, '0');
    const yearPrefix = monthStartDate.slice(0, 7);

    // 1. Nạp danh mục dịch vụ của khách sạn để chuẩn hóa tên từng dịch vụ trả phí
    const rawServices = (await this.dataSource
      .query(
        `SELECT id, name, COALESCE(unit, 'suất') AS unit
         FROM room_services
         WHERE hotel_id = ? OR hotel_id IS NULL`,
        [hotelId],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    const serviceCatalogMap = new Map<string, { name: string; unit: string }>();
    for (const s of rawServices) {
      serviceCatalogMap.set(String(s.id), {
        name: String(s.name || `Dịch vụ #${s.id}`),
        unit: String(s.unit || 'suất'),
      });
    }

    // 2. Nạp toàn bộ chương trình khuyến mãi của khách sạn và tìm vùng giao với tháng đang xét
    const rawCampaigns = (await this.dataSource
      .query(
        `SELECT
           id,
           hotel_id AS hotelId,
           code,
           name,
           status,
           campaign_type AS campaignType,
           charge_component_type AS chargeComponentType,
           target_scope AS targetScope,
           target_room_ids_json AS targetRoomIdsJson,
           target_service_ids_json AS targetServiceIdsJson,
           stay_start_date AS stayStartDate,
           stay_end_exclusive_date AS stayEndExclusiveDate,
           bookable_start_at AS bookableStartAt,
           bookable_end_at AS bookableEndAt,
           discount_type AS discountType,
           discount_value AS discountValue,
           benefit_kind AS benefitKind,
           package_config_json AS packageConfigJson
         FROM promotion_campaigns
         WHERE hotel_id = ?
         ORDER BY stay_start_date ASC, id ASC`,
        [hotelId],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    interface CampaignWindowBucket {
      campaignId: string;
      code: string;
      name: string;
      status: string;
      scopeCategory: CampaignDiscountScopeCategory;
      scopeLabel: string;
      discountSummaryText: string;
      rawStartAt: Date;
      rawEndExclusiveAt: Date;
      effectiveStartAt: Date;
      effectiveEndExclusiveAt: Date;
      originalStartDate: string;
      originalEndInclusiveDate: string;
      effectiveStartDate: string;
      effectiveEndInclusiveDate: string;
      isClippedToMonthBoundary: boolean;
      participatingInvoiceKeys: Set<string>;
      excludedOutOfMonthInvoiceKeys: Set<string>;
      roomDiscountAmount: number;
      serviceDiscountAmount: number;
      servicesMap: Map<
        string,
        { serviceId: string; serviceName: string; discountAmount: number; invoiceKeys: Set<string> }
      >;
    }

    const campaignMap = new Map<string, CampaignWindowBucket>();

    for (const row of rawCampaigns) {
      const statusStr = String(row.status || '').toUpperCase();
      if (EXCLUDED_UNPUBLISHED_CAMPAIGN_STATUSES.has(statusStr)) {
        continue;
      }

      const cid = String(row.id);
      const stayStartDate = String(row.stayStartDate || '').trim();
      const stayEndExcl = String(row.stayEndExclusiveDate || '').trim();
      if (!stayStartDate || !stayEndExcl) continue;

      const parsedBookableStart = row.bookableStartAt ? new Date(row.bookableStartAt as string | Date) : null;
      const parsedBookableEnd = row.bookableEndAt ? new Date(row.bookableEndAt as string | Date) : null;

      const rawStartAt =
        parsedBookableStart && !Number.isNaN(parsedBookableStart.getTime())
          ? parsedBookableStart
          : new Date(`${stayStartDate}T00:00:00+07:00`);
      const rawEndExclusiveAt =
        parsedBookableEnd && !Number.isNaN(parsedBookableEnd.getTime())
          ? parsedBookableEnd
          : new Date(`${stayEndExcl}T00:00:00+07:00`);

      if (
        Number.isNaN(rawStartAt.getTime()) ||
        Number.isNaN(rawEndExclusiveAt.getTime()) ||
        rawEndExclusiveAt.getTime() <= rawStartAt.getTime()
      ) {
        continue;
      }

      // Kiểm tra giao nhau với tháng đang xét [monthStartAt, monthEndExclusiveAt)
      const effectiveStartMs = Math.max(rawStartAt.getTime(), monthStartAt.getTime());
      const effectiveEndExclusiveMs = Math.min(
        rawEndExclusiveAt.getTime(),
        monthEndExclusiveAt.getTime(),
      );

      if (effectiveStartMs >= effectiveEndExclusiveMs) {
        // Chương trình nằm hoàn toàn ngoài tháng này -> bỏ qua
        continue;
      }

      const effectiveStartAt = new Date(effectiveStartMs);
      const effectiveEndExclusiveAt = new Date(effectiveEndExclusiveMs);

      const originalStartDate = toLocalHotelDate(rawStartAt, DEFAULT_HOTEL_TZ);
      const originalEndInclusiveDate = toLocalHotelDate(
        new Date(rawEndExclusiveAt.getTime() - 1),
        DEFAULT_HOTEL_TZ,
      );
      const effectiveStartDate =
        originalStartDate < monthStartDate ? monthStartDate : originalStartDate;
      const rawEffEndInclusive = toLocalHotelDate(
        new Date(effectiveEndExclusiveAt.getTime() - 1),
        DEFAULT_HOTEL_TZ,
      );
      const effectiveEndInclusiveDate =
        rawEffEndInclusive > monthEndInclusiveDate ? monthEndInclusiveDate : rawEffEndInclusive;

      const isClippedToMonthBoundary =
        rawStartAt.getTime() < monthStartAt.getTime() ||
        rawEndExclusiveAt.getTime() > monthEndExclusiveAt.getTime() ||
        stayStartDate < monthStartDate ||
        stayEndExcl > monthEndExclusiveDate;

      const packageConfig = parseJsonSafe< PromotionCampaign['packageConfig'] >(
        row.packageConfigJson,
        null,
      );
      const campaignLike: Partial<PromotionCampaign> = {
        chargeComponentType: row.chargeComponentType as PromotionCampaign['chargeComponentType'],
        discountType: row.discountType as PromotionCampaign['discountType'],
        discountValue: Number(row.discountValue || 0),
        packageConfig,
      };

      const hasRoom = affectsRoomCharge(campaignLike);
      const hasSvc = affectsServiceCharge(campaignLike);
      let scopeCategory: CampaignDiscountScopeCategory = 'ROOM_ONLY';
      let scopeLabel = 'Giảm giá đặt thuê phòng';
      if (hasRoom && hasSvc) {
        scopeCategory = 'BOTH_ROOM_AND_SERVICE';
        scopeLabel = 'Giảm giá thuê phòng & dịch vụ trả phí';
      } else if (!hasRoom && hasSvc) {
        scopeCategory = 'SERVICE_ONLY';
        scopeLabel = 'Giảm giá dịch vụ trả phí';
      }

      const roomDiscVal = Number(row.discountValue || 0);
      const roomDiscType = String(row.discountType || 'FIXED_AMOUNT');
      const svcDiscType = String(packageConfig?.serviceDiscountType || row.discountType || 'FIXED_AMOUNT');
      const svcDiscVal = Number(
        packageConfig?.serviceDiscountValue !== undefined
          ? packageConfig.serviceDiscountValue
          : row.discountValue || 0,
      );
      const fmtRule = (t: string, v: number) =>
        t === 'PERCENT' ? `${v}%` : `${Math.round(v).toLocaleString('vi-VN')}đ`;
      let discountSummaryText = '';
      if (scopeCategory === 'BOTH_ROOM_AND_SERVICE') {
        discountSummaryText = `Phòng: -${fmtRule(roomDiscType, roomDiscVal)} · Dịch vụ: -${fmtRule(svcDiscType, svcDiscVal)}`;
      } else if (scopeCategory === 'SERVICE_ONLY') {
        discountSummaryText = `Dịch vụ trả phí: -${fmtRule(svcDiscType, svcDiscVal)}`;
      } else {
        discountSummaryText = `Thuê phòng: -${fmtRule(roomDiscType, roomDiscVal)}`;
      }

      campaignMap.set(cid, {
        campaignId: cid,
        code: String(row.code || `KM-${cid}`),
        name: String(row.name || `Chương trình #${cid}`),
        status: statusStr,
        scopeCategory,
        scopeLabel,
        discountSummaryText,
        rawStartAt,
        rawEndExclusiveAt,
        effectiveStartAt,
        effectiveEndExclusiveAt,
        originalStartDate,
        originalEndInclusiveDate,
        effectiveStartDate,
        effectiveEndInclusiveDate,
        isClippedToMonthBoundary,
        participatingInvoiceKeys: new Set<string>(),
        excludedOutOfMonthInvoiceKeys: new Set<string>(),
        roomDiscountAmount: 0,
        serviceDiscountAmount: 0,
        servicesMap: new Map(),
      });
    }

    // Các bộ tích lũy toàn tháng (đảm bảo tổng từng lát biểu đồ tròn == tổng toàn bộ chương trình == grandTotal)
    let roomRentalDiscountAmount = 0;
    const roomRentalInvoiceKeys = new Set<string>();
    const paidServicesInvoiceKeys = new Set<string>();
    const allParticipatingInvoiceKeys = new Set<string>();

    const globalPaidServiceMap = new Map<
      string,
      {
        serviceId: string;
        serviceName: string;
        unit: string;
        discountAmount: number;
        invoiceKeys: Set<string>;
      }
    >();

    const dailyBucketMap = new Map<
      string,
      { roomDiscountAmount: number; serviceDiscountAmount: number; invoiceKeys: Set<string> }
    >();
    for (let d = 1; d <= daysInMonth; d++) {
      dailyBucketMap.set(`${yearPrefix}-${pad2(d)}`, {
        roomDiscountAmount: 0,
        serviceDiscountAmount: 0,
        invoiceKeys: new Set<string>(),
      });
    }

    const evaluateInvoiceAgainstCampaignWindow = (
      cid: string,
      invoiceAt: Date,
      invoiceKey: string,
    ): { allowed: boolean; camp: CampaignWindowBucket | null; localDate: string } => {
      const camp = campaignMap.get(cid) || null;
      if (!camp || Number.isNaN(invoiceAt.getTime())) {
        return { allowed: false, camp: null, localDate: '' };
      }

      const ts = invoiceAt.getTime();
      // Điều kiện tiên quyết 1: Phải đặt NGAY TRONG THÁNG ĐANG TÍNH [monthStartAt, monthEndExclusiveAt)
      if (ts < monthStartAt.getTime() || ts >= monthEndExclusiveAt.getTime()) {
        // Nếu hóa đơn thuộc đợt của chương trình ở tháng trước/tháng sau (VD: 25/11..30/11), ghi nhận đã loại trừ
        if (ts >= camp.rawStartAt.getTime() && ts < camp.rawEndExclusiveAt.getTime()) {
          camp.excludedOutOfMonthInvoiceKeys.add(invoiceKey);
        }
        return { allowed: false, camp, localDate: '' };
      }

      // Điều kiện 2: Phải nằm trong vùng ngày giờ diễn ra chương trình giao với tháng hiện tại [effectiveStartAt, effectiveEndExclusiveAt)
      if (ts < camp.effectiveStartAt.getTime() || ts >= camp.effectiveEndExclusiveAt.getTime()) {
        return { allowed: false, camp, localDate: '' };
      }

      const localDate = toLocalHotelDate(invoiceAt, DEFAULT_HOTEL_TZ);
      if (!localDate.startsWith(yearPrefix)) {
        return { allowed: false, camp, localDate: '' };
      }
      return { allowed: true, camp, localDate };
    };

    const recordRoomDiscount = (
      cid: string,
      invoiceAt: Date,
      invoiceKey: string,
      rawAmount: number,
    ) => {
      const amount = Math.max(0, Math.round(Number(rawAmount || 0)));
      if (amount <= 0) return;
      const check = evaluateInvoiceAgainstCampaignWindow(cid, invoiceAt, invoiceKey);
      if (!check.allowed || !check.camp) return;

      roomRentalDiscountAmount += amount;
      roomRentalInvoiceKeys.add(invoiceKey);
      allParticipatingInvoiceKeys.add(invoiceKey);

      check.camp.roomDiscountAmount += amount;
      check.camp.participatingInvoiceKeys.add(invoiceKey);

      const dayB = dailyBucketMap.get(check.localDate);
      if (dayB) {
        dayB.roomDiscountAmount += amount;
        dayB.invoiceKeys.add(invoiceKey);
      }
    };

    const recordPaidServiceDiscount = (
      cid: string,
      invoiceAt: Date,
      invoiceKey: string,
      rawServiceId: string | number,
      fallbackServiceName: string,
      fallbackUnit: string | null,
      rawAmount: number,
    ) => {
      const amount = Math.max(0, Math.round(Number(rawAmount || 0)));
      if (amount <= 0) return;
      const check = evaluateInvoiceAgainstCampaignWindow(cid, invoiceAt, invoiceKey);
      if (!check.allowed || !check.camp) return;

      const svcId = String(rawServiceId || 'UNKNOWN').trim() || 'UNKNOWN';
      const catalogEntry = serviceCatalogMap.get(svcId);
      const canonicalName = catalogEntry?.name || cleanServiceDisplayName(fallbackServiceName);
      const canonicalUnit = catalogEntry?.unit || fallbackUnit || 'suất';

      paidServicesInvoiceKeys.add(invoiceKey);
      allParticipatingInvoiceKeys.add(invoiceKey);

      if (!globalPaidServiceMap.has(svcId)) {
        globalPaidServiceMap.set(svcId, {
          serviceId: svcId,
          serviceName: canonicalName,
          unit: canonicalUnit,
          discountAmount: 0,
          invoiceKeys: new Set<string>(),
        });
      }
      const gSvc = globalPaidServiceMap.get(svcId)!;
      gSvc.discountAmount += amount;
      gSvc.invoiceKeys.add(invoiceKey);

      check.camp.serviceDiscountAmount += amount;
      check.camp.participatingInvoiceKeys.add(invoiceKey);
      if (!check.camp.servicesMap.has(svcId)) {
        check.camp.servicesMap.set(svcId, {
          serviceId: svcId,
          serviceName: canonicalName,
          discountAmount: 0,
          invoiceKeys: new Set<string>(),
        });
      }
      const cSvc = check.camp.servicesMap.get(svcId)!;
      cSvc.discountAmount += amount;
      cSvc.invoiceKeys.add(invoiceKey);

      const dayB = dailyBucketMap.get(check.localDate);
      if (dayB) {
        dayB.serviceDiscountAmount += amount;
        dayB.invoiceKeys.add(invoiceKey);
      }
    };

    if (campaignMap.size > 0) {
      // 3A. Nạp các hóa đơn đặt phòng hợp lệ (đã thanh toán / xác nhận / đang ở / hoàn thành) của khách sạn
      const validBookings = (await this.dataSource
        .query(
          `SELECT
             b.id AS bookingId,
             b.booking_code AS bookingCode,
             b.status AS status,
             b.created_at AS createdAt
           FROM bookings b
           WHERE b.hotel_id = ?
             AND (
               b.status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CLOSED_NO_SHOW')
               OR (
                 b.status = 'PENDING'
                 AND EXISTS (
                   SELECT 1 FROM payment_transactions pt
                   WHERE pt.booking_id = b.id
                     AND pt.status IN ('PAID', 'PAID_REQUIRES_REVIEW')
                 )
               )
             )`,
          [hotelId],
        )
        .catch(() => [])) as Array<Record<string, unknown>>;

      const validBookingMap = new Map<string, { bookingId: string; createdAt: Date }>();
      for (const vb of validBookings) {
        const dt = new Date(vb.createdAt as string | Date);
        if (!Number.isNaN(dt.getTime())) {
          validBookingMap.set(String(vb.bookingId), {
            bookingId: String(vb.bookingId),
            createdAt: dt,
          });
        }
      }

      if (validBookingMap.size > 0) {
        const validBookingIds = [...validBookingMap.keys()];
        const ph = validBookingIds.map(() => '?').join(',');

        // Báo giá gắn với hóa đơn (chứa chi tiết giảm giá từng đêm thuê phòng & campaignId)
        const quoteRows = (await this.dataSource
          .query(
            `SELECT
               q.id AS quoteId,
               q.booking_id AS bookingId,
               q.discount_total AS discountTotal,
               q.nightly_lines_json AS nightlyLinesJson,
               q.applied_campaigns_json AS appliedCampaignsJson,
               q.confirmed_at AS confirmedAt
             FROM booking_price_quotes q
             WHERE q.hotel_id = ?
               AND q.booking_id IN (${ph})
               AND q.discount_total > 0
             ORDER BY q.confirmed_at DESC, q.id DESC`,
            [hotelId, ...validBookingIds],
          )
          .catch(() => [])) as Array<Record<string, unknown>>;

        // Chỉ lấy báo giá chốt mới nhất cho mỗi bookingId để chống trùng lặp
        const latestQuoteByBooking = new Map<string, Record<string, unknown>>();
        for (const qr of quoteRows) {
          const bid = String(qr.bookingId);
          if (!latestQuoteByBooking.has(bid)) {
            latestQuoteByBooking.set(bid, qr);
          }
        }

        // Snapshot dịch vụ trả phí đặt kèm hóa đơn phòng
        const snapshotRows = (await this.dataSource
          .query(
            `SELECT
               bss.booking_id AS bookingId,
               bss.service_id AS serviceId,
               bss.service_name AS serviceName,
               bss.unit AS unit,
               bss.discount_amount AS discountAmount,
               bss.applied_campaign_id AS appliedCampaignId
             FROM booking_service_snapshots bss
             WHERE bss.booking_id IN (${ph})
               AND bss.status = 'ACTIVE'
               AND bss.discount_amount > 0`,
            validBookingIds,
          )
          .catch(() => [])) as Array<Record<string, unknown>>;

        const snapshotsByBooking = new Map<string, Array<Record<string, unknown>>>();
        for (const sr of snapshotRows) {
          const bid = String(sr.bookingId);
          if (!snapshotsByBooking.has(bid)) snapshotsByBooking.set(bid, []);
          snapshotsByBooking.get(bid)!.push(sr);
        }

        for (const [bid, bInfo] of validBookingMap.entries()) {
          const invoiceKey = `BOOKING:${bid}`;
          const quote = latestQuoteByBooking.get(bid);
          const bSnapshots = snapshotsByBooking.get(bid) || [];

          const appliedCampaigns = quote
            ? parseJsonSafe<
                Array<{
                  campaignId?: string | number;
                  benefitKind?: string;
                  discountAmount?: number;
                }>
              >(quote.appliedCampaignsJson, [])
            : [];

          // 1) Tách phần giảm giá ĐẶT THUÊ PHÒNG trên hóa đơn
          if (quote) {
            const nightlyLines = parseJsonSafe<
              Array<{
                appliedCampaignId?: string | number | null;
                discountAmount?: number;
              }>
            >(quote.nightlyLinesJson, []);

            let recordedRoomFromNightly = 0;
            for (const nl of nightlyLines) {
              const disc = Math.max(0, Math.round(Number(nl?.discountAmount || 0)));
              if (disc > 0 && nl?.appliedCampaignId) {
                recordedRoomFromNightly += disc;
                recordRoomDiscount(String(nl.appliedCampaignId), bInfo.createdAt, invoiceKey, disc);
              }
            }

            // Fallback an toàn nếu báo giá lưu ở appliedCampaignsJson mà không có nightlyLines chi tiết
            if (recordedRoomFromNightly === 0 && appliedCampaigns.length > 0) {
              const snapshotSvcDiscountSum = bSnapshots.reduce(
                (acc, s) => acc + Math.max(0, Math.round(Number(s.discountAmount || 0))),
                0,
              );
              for (const ac of appliedCampaigns) {
                const cid = String(ac?.campaignId || '');
                if (!cid || !campaignMap.has(cid)) continue;
                const campBucket = campaignMap.get(cid)!;
                const acDisc = Math.max(0, Math.round(Number(ac?.discountAmount || 0)));
                if (acDisc <= 0) continue;

                if (campBucket.scopeCategory === 'ROOM_ONLY') {
                  recordRoomDiscount(cid, bInfo.createdAt, invoiceKey, acDisc);
                } else if (
                  campBucket.scopeCategory === 'BOTH_ROOM_AND_SERVICE' &&
                  acDisc > snapshotSvcDiscountSum
                ) {
                  recordRoomDiscount(
                    cid,
                    bInfo.createdAt,
                    invoiceKey,
                    acDisc - snapshotSvcDiscountSum,
                  );
                }
              }
            }
          }

          // 2) Tách phần giảm giá cho TỪNG DỊCH VỤ TRẢ PHÍ đặt kèm trên hóa đơn
          let fallbackServiceCampaignId = '';
          for (const ac of appliedCampaigns) {
            const cid = String(ac?.campaignId || '');
            const cb = campaignMap.get(cid);
            if (
              cb &&
              (cb.scopeCategory === 'SERVICE_ONLY' ||
                cb.scopeCategory === 'BOTH_ROOM_AND_SERVICE')
            ) {
              fallbackServiceCampaignId = cid;
              break;
            }
          }

          for (const snap of bSnapshots) {
            const disc = Math.max(0, Math.round(Number(snap.discountAmount || 0)));
            if (disc <= 0) continue;
            const cid = snap.appliedCampaignId
              ? String(snap.appliedCampaignId)
              : fallbackServiceCampaignId;
            if (!cid) continue;

            recordPaidServiceDiscount(
              cid,
              bInfo.createdAt,
              invoiceKey,
              String(snap.serviceId),
              String(snap.serviceName || ''),
              snap.unit ? String(snap.unit) : null,
              disc,
            );
          }
        }
      }

      // 3B. Nạp các hóa đơn mua dịch vụ trả phí trong kỳ lưu trú qua cổng VNPay (in_stay_service_invoices)
      const coveredServiceRequestIds = new Set<string>();
      const inStayInvoices = (await this.dataSource
        .query(
          `SELECT
             id,
             invoice_code AS invoiceCode,
             items_json AS itemsJson,
             service_request_ids_json AS serviceRequestIdsJson,
             created_at AS createdAt
           FROM in_stay_service_invoices
           WHERE hotel_id = ?
             AND payment_status = 'PAID'
             AND order_status <> 'CANCELLED'`,
          [hotelId],
        )
        .catch(() => [])) as Array<Record<string, unknown>>;

      for (const inv of inStayInvoices) {
        const invId = String(inv.id);
        const invoiceKey = `INSTAY_INV:${invId}`;
        const invAt = new Date(inv.createdAt as string | Date);

        const srIds = parseJsonSafe<Array<string | number>>(inv.serviceRequestIdsJson, []);
        for (const srid of srIds) {
          coveredServiceRequestIds.add(String(srid));
        }

        const lines = parseJsonSafe<
          Array<{
            serviceId?: string | number;
            serviceName?: string;
            unit?: string;
            directDiscountAmount?: number;
            appliedCampaign?: { campaignId?: string | number } | null;
          }>
        >(inv.itemsJson, []);

        for (const line of lines) {
          const disc = Math.max(0, Math.round(Number(line?.directDiscountAmount || 0)));
          const cid = line?.appliedCampaign?.campaignId
            ? String(line.appliedCampaign.campaignId)
            : '';
          if (disc <= 0 || !cid) continue;

          recordPaidServiceDiscount(
            cid,
            invAt,
            invoiceKey,
            String(line.serviceId || ''),
            String(line.serviceName || ''),
            line.unit ? String(line.unit) : null,
            disc,
          );
        }
      }

      // 3C. Nạp các phiếu hóa đơn dịch vụ trả phí trực tiếp (service_requests không trùng với in_stay_service_invoices)
      const directServiceReqs = (await this.dataSource
        .query(
          `SELECT
             sr.id AS id,
             sr.service_id AS serviceId,
             sr.service_name AS serviceName,
             sr.total_price AS totalPrice,
             sr.original_price_snapshot AS originalPriceSnapshot,
             sr.applied_campaign_id AS appliedCampaignId,
             sr.created_at AS createdAt
           FROM service_requests sr
           INNER JOIN bookings b ON b.id = sr.booking_id
           WHERE b.hotel_id = ?
             AND sr.applied_campaign_id IS NOT NULL
             AND sr.status NOT IN ('CANCELLED', 'FAILED')`,
          [hotelId],
        )
        .catch(() => [])) as Array<Record<string, unknown>>;

      for (const sr of directServiceReqs) {
        const srId = String(sr.id);
        if (coveredServiceRequestIds.has(srId)) continue;

        const orig = Number(sr.originalPriceSnapshot || 0);
        const total = Number(sr.totalPrice || 0);
        const disc = Math.max(0, Math.round(orig - total));
        const cid = sr.appliedCampaignId ? String(sr.appliedCampaignId) : '';
        if (disc <= 0 || !cid) continue;

        recordPaidServiceDiscount(
          cid,
          new Date(sr.createdAt as string | Date),
          `SVC_REQ:${srId}`,
          String(sr.serviceId || ''),
          String(sr.serviceName || ''),
          null,
          disc,
        );
      }

      // 3D. Nạp các khoản hỗ trợ bù ưu đãi sau thanh toán (booking_benefit_accounts) phát sinh trong khung tháng
      const benefitAccounts = (await this.dataSource
        .query(
          `SELECT
             a.id AS accountId,
             a.booking_id AS bookingId,
             a.campaign_id AS campaignId,
             a.benefit_kind AS benefitKind,
             a.granted_amount AS grantedAmount,
             a.reversed_amount AS reversedAmount,
             a.allowed_service_ids_json AS allowedServiceIdsJson,
             a.created_at AS createdAt
           FROM booking_benefit_accounts a
           INNER JOIN bookings b ON b.id = a.booking_id
           WHERE a.hotel_id = ?
             AND a.campaign_id IS NOT NULL
             AND a.status NOT IN ('CANCELLED', 'EXPIRED', 'REVOKED')
             AND b.status NOT IN ('CANCELLED', 'REJECTED')`,
          [hotelId],
        )
        .catch(() => [])) as Array<Record<string, unknown>>;

      for (const acc of benefitAccounts) {
        const netGranted = Math.max(
          0,
          Math.round(Number(acc.grantedAmount || 0) - Number(acc.reversedAmount || 0)),
        );
        const cid = acc.campaignId ? String(acc.campaignId) : '';
        if (netGranted <= 0 || !cid) continue;

        const grantAt = new Date(acc.createdAt as string | Date);
        const invoiceKey = `BOOKING:${acc.bookingId}`;
        const kind = String(acc.benefitKind || '');

        if (kind === 'SERVICE_BENEFIT_CREDIT') {
          const allowedIds = parseJsonSafe<string[]>(acc.allowedServiceIdsJson, []);
          const primarySvcId = allowedIds.length === 1 ? String(allowedIds[0]) : 'SERVICE_CREDIT';
          const fallbackLabel =
            primarySvcId === 'SERVICE_CREDIT'
              ? 'Tín dụng ưu đãi dịch vụ trả phí'
              : serviceCatalogMap.get(primarySvcId)?.name || `Dịch vụ #${primarySvcId}`;
          recordPaidServiceDiscount(
            cid,
            grantAt,
            invoiceKey,
            primarySvcId,
            fallbackLabel,
            'gói',
            netGranted,
          );
        } else {
          recordRoomDiscount(cid, grantAt, invoiceKey, netGranted);
        }
      }
    }

    // 4. Tổng hợp kết quả cuối cùng đảm bảo bất biến:
    // grandTotalSubsidyAmount === roomRentalDiscountAmount + paidServicesDiscountAmount
    const paidServicesDiscountAmount = [...globalPaidServiceMap.values()].reduce(
      (sum, item) => sum + item.discountAmount,
      0,
    );
    const grandTotalSubsidyAmount = roomRentalDiscountAmount + paidServicesDiscountAmount;

    const pctTotal = (val: number) =>
      grandTotalSubsidyAmount > 0
        ? Number(((val / grandTotalSubsidyAmount) * 100).toFixed(1))
        : 0;
    const pctSvc = (val: number) =>
      paidServicesDiscountAmount > 0
        ? Number(((val / paidServicesDiscountAmount) * 100).toFixed(1))
        : 0;

    const paidServicesBreakdown: PaidServiceDiscountBreakdownRow[] = [
      ...globalPaidServiceMap.values(),
    ]
      .sort((a, b) => b.discountAmount - a.discountAmount)
      .map((s) => ({
        serviceId: s.serviceId,
        serviceName: s.serviceName,
        unit: s.unit,
        discountAmount: s.discountAmount,
        invoicesCount: s.invoiceKeys.size,
        percentageOfTotalSubsidy: pctTotal(s.discountAmount),
        percentageOfServiceSubsidy: pctSvc(s.discountAmount),
      }));

    // Lát cắt Biểu đồ tròn (Pie/Donut): Liệt kê rõ Tiền giảm thuê phòng + TỪNG dịch vụ trả phí cụ thể!
    const pieItemizedSlices: PromotionPieItemizedSlice[] = [];
    if (roomRentalDiscountAmount > 0) {
      pieItemizedSlices.push({
        key: 'ROOM_RENTAL',
        category: 'ROOM_RENTAL',
        serviceId: null,
        label: 'Giảm giá đặt thuê phòng',
        shortLabel: 'Thuê phòng',
        amount: roomRentalDiscountAmount,
        percentage: pctTotal(roomRentalDiscountAmount),
        invoicesCount: roomRentalInvoiceKeys.size,
      });
    }
    for (const svc of paidServicesBreakdown) {
      if (svc.discountAmount > 0) {
        pieItemizedSlices.push({
          key: `PAID_SERVICE:${svc.serviceId}`,
          category: 'PAID_SERVICE',
          serviceId: svc.serviceId,
          label: `DV trả phí: ${svc.serviceName}`,
          shortLabel: svc.serviceName,
          amount: svc.discountAmount,
          percentage: pctTotal(svc.discountAmount),
          invoicesCount: svc.invoicesCount,
        });
      }
    }

    const campaignsBreakdown: CampaignMonthlySubsidyRow[] = [...campaignMap.values()]
      .map((c) => {
        const totalDisc = c.roomDiscountAmount + c.serviceDiscountAmount;
        const services: CampaignServiceDiscountSubItem[] = [...c.servicesMap.values()]
          .sort((a, b) => b.discountAmount - a.discountAmount)
          .map((sv) => ({
            serviceId: sv.serviceId,
            serviceName: sv.serviceName,
            discountAmount: sv.discountAmount,
            invoicesCount: sv.invoiceKeys.size,
          }));

        return {
          campaignId: c.campaignId,
          code: c.code,
          name: c.name,
          status: c.status,
          scopeCategory: c.scopeCategory,
          scopeLabel: c.scopeLabel,
          discountSummaryText: c.discountSummaryText,
          originalStartDate: c.originalStartDate,
          originalEndInclusiveDate: c.originalEndInclusiveDate,
          effectiveStartDate: c.effectiveStartDate,
          effectiveEndInclusiveDate: c.effectiveEndInclusiveDate,
          isClippedToMonthBoundary: c.isClippedToMonthBoundary,
          participatingInvoicesCount: c.participatingInvoiceKeys.size,
          excludedOutOfMonthInvoicesCount: c.excludedOutOfMonthInvoiceKeys.size,
          roomDiscountAmount: c.roomDiscountAmount,
          serviceDiscountAmount: c.serviceDiscountAmount,
          totalDiscountAmount: totalDisc,
          percentageOfTotalSubsidy: pctTotal(totalDisc),
          services,
        };
      })
      .sort((a, b) => b.totalDiscountAmount - a.totalDiscountAmount);

    const scopeOrder: Array<{
      cat: CampaignDiscountScopeCategory;
      label: string;
    }> = [
      { cat: 'ROOM_ONLY', label: 'Chương trình chỉ giảm giá đặt thuê phòng' },
      { cat: 'SERVICE_ONLY', label: 'Chương trình chỉ giảm giá gói dịch vụ trả phí' },
      {
        cat: 'BOTH_ROOM_AND_SERVICE',
        label: 'Chương trình giảm giá đồng thời thuê phòng & dịch vụ trả phí',
      },
    ];

    const byCampaignScope: CampaignScopeSummaryItem[] = scopeOrder.map(({ cat, label }) => {
      const matching = campaignsBreakdown.filter((c) => c.scopeCategory === cat);
      const roomAmt = matching.reduce((s, c) => s + c.roomDiscountAmount, 0);
      const svcAmt = matching.reduce((s, c) => s + c.serviceDiscountAmount, 0);
      const totAmt = roomAmt + svcAmt;
      const invCnt = matching.reduce((s, c) => s + c.participatingInvoicesCount, 0);
      return {
        scopeCategory: cat,
        label,
        campaignsCount: matching.length,
        participatingInvoicesCount: invCnt,
        roomDiscountAmount: roomAmt,
        serviceDiscountAmount: svcAmt,
        totalDiscountAmount: totAmt,
        percentage: pctTotal(totAmt),
      };
    });

    const dailySubsidyTimeline: DailyPromotionSubsidyPoint[] = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${yearPrefix}-${pad2(d)}`;
      const db = dailyBucketMap.get(dateStr)!;
      dailySubsidyTimeline.push({
        date: dateStr,
        dayOfMonth: d,
        dayLabel: `${pad2(d)}/${pad2(targetMonth)}`,
        roomDiscountAmount: db.roomDiscountAmount,
        serviceDiscountAmount: db.serviceDiscountAmount,
        totalDiscountAmount: db.roomDiscountAmount + db.serviceDiscountAmount,
        invoicesCount: db.invoiceKeys.size,
      });
    }

    const clippedBoundaryCampaignsCount = campaignsBreakdown.filter(
      (c) => c.isClippedToMonthBoundary,
    ).length;

    return {
      grandTotalSubsidyAmount,
      roomRentalDiscountAmount,
      roomRentalDiscountedInvoicesCount: roomRentalInvoiceKeys.size,
      paidServicesDiscountAmount,
      paidServicesDiscountedInvoicesCount: paidServicesInvoiceKeys.size,
      totalParticipatingInvoicesCount: allParticipatingInvoiceKeys.size,
      overlappingCampaignsCount: campaignsBreakdown.length,
      clippedBoundaryCampaignsCount,
      pieItemizedSlices,
      paidServicesBreakdown,
      campaignsBreakdown,
      byCampaignScope,
      dailySubsidyTimeline,
    };
  }
}
