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

export interface PaidServiceUsageItemStat {
  serviceId: string;
  serviceName: string;
  unit: string;
  baseUnitPrice: number;
  preBookedUnitsCount: number;
  inStayUnitsCount: number;
  totalUnitsOrdered: number;
  preBookedOrdersCount: number;
  inStayOrdersCount: number;
  totalOrdersCount: number;
  totalRevenueVnd: number;
  percentageOfTotalUnits: number;
}

export interface SingleMonthPaidServiceUsageStats {
  month: number;
  year: number;
  periodLabel: string;
  monthStartDate: string;
  monthEndInclusiveDate: string;
  totalUnitsOrdered: number;
  preBookedUnitsCount: number;
  inStayUnitsCount: number;
  totalOrdersCount: number;
  totalPaidServiceRevenueVnd: number;
  services: PaidServiceUsageItemStat[];
}

export interface HotelPaidServiceUsageComparisonResponse {
  hotel: {
    id: string;
    name: string;
    address: string | null;
    starRating: number;
    timezone: string;
  };
  evaluatedAt: string;
  currentMonth: SingleMonthPaidServiceUsageStats;
  previousMonth: SingleMonthPaidServiceUsageStats;
}

interface FlowAccumulatedServiceEntry {
  serviceId: string;
  fallbackName: string;
  fallbackUnit: string;
  fallbackUnitPrice: number;
  unitsCount: number;
  revenueVnd: number;
  orderKeys: Set<string>;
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
 * SERVICE ĐỘC LẬP 100% CHO BIỂU ĐỒ 4:
 * Thống kê số lượng suất dịch vụ trả phí được đặt mua trong Tháng hiện tại và Tháng trước.
 *
 * Tách riêng hoàn toàn thành 2 hàm xử lý cho 2 luồng độc lập để không bao giờ gây lỗi chéo:
 * - Hàm Luồng 1 (`collectPreBookedPaidServicesInMonth`):
 *   Quét các dịch vụ TRẢ PHÍ khách đặt mua kèm ngay trong hóa đơn đặt vé thuê phòng (`booking_service_snapshots`)
 *   của các hóa đơn đã thanh toán & không bị hủy đặt trong đúng khung tháng `[monthStartAt, monthEndExclusiveAt)`.
 *   Cộng đúng SỐ SUẤT (`quantity`, VD mua 3 suất Spa -> ghi nhận +3, không phải +1), không phụ thuộc đã dùng hay chưa.
 * - Hàm Luồng 2 (`collectInStayPaidServicesInMonth`):
 *   Quét các dịch vụ TRẢ PHÍ khách đặt mua thêm trong thời gian đang lưu trú (`in_stay_service_invoices` đã `PAID`
 *   và `service_requests` trả phí trực tiếp chưa nằm trong `in_stay_service_invoices` hay `prebooked_bundled_service_fulfillments`)
 *   phát sinh đúng trong khung tháng `[monthStartAt, monthEndExclusiveAt)`.
 *   Cộng đúng số suất mua trả phí (`payableQuantity`, VD mua 2 suất Spa + 3 suất Buffet -> +2 Spa, +3 Buffet).
 * - Phân quyền: Chỉ ADMIN và Chủ / Quản lý khách sạn (`MANAGER` / `QUAN_LY`) của cơ sở đó được xem; Lễ tân bị chặn 403.
 */
@Injectable()
export class HotelPaidServiceUsageStatsService {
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
          'CROSS_HOTEL_ANALYTICS_FORBIDDEN: Bạn chỉ được xem biểu đồ thống kê dịch vụ trả phí của khách sạn mình quản lý.',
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

  async getPaidServiceUsageStatsWithPreviousMonth(
    actor: { id: string | number; role: string },
    params?: {
      hotelId?: string | number;
      month?: number;
      year?: number;
    },
    now: Date = new Date(),
  ): Promise<HotelPaidServiceUsageComparisonResponse> {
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

    // Nạp danh mục các dịch vụ trả phí đang áp dụng cho các phòng của khách sạn
    const paidServiceCatalog = await this.loadHotelPaidServiceCatalog(hotelId);

    const [currentMonthStats, previousMonthStats] = await Promise.all([
      this.computeSingleMonthPaidServiceUsage(
        hotelId,
        paidServiceCatalog,
        targetYear,
        targetMonth,
      ),
      this.computeSingleMonthPaidServiceUsage(
        hotelId,
        paidServiceCatalog,
        prevYear,
        prevMonth,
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

  private async loadHotelPaidServiceCatalog(
    hotelId: string,
  ): Promise<Map<string, { serviceId: string; name: string; unit: string; basePrice: number }>> {
    const catalog = new Map<
      string,
      { serviceId: string; name: string; unit: string; basePrice: number }
    >();

    // 1. Các dịch vụ trả phí gắn vào các hạng phòng của khách sạn qua room_service_assignments
    const assignedRows = (await this.dataSource
      .query(
        `SELECT DISTINCT
           rs.id AS serviceId,
           rs.name AS name,
           COALESCE(rs.unit, 'suất') AS unit,
           COALESCE(rsa.custom_price, rs.base_price, 0) AS effectivePrice,
           COALESCE(rs.is_complimentary, 0) AS svcComplimentary,
           COALESCE(rs.is_global_complimentary, 0) AS globalComplimentary,
           COALESCE(rsa.is_complimentary, 0) AS assignComplimentary,
           rsa.offer_mode AS offerMode
         FROM room_service_assignments rsa
         INNER JOIN rooms r ON r.id = rsa.room_id AND r.hotel_id = ? AND r.deleted_at IS NULL
         INNER JOIN room_services rs ON rs.id = rsa.service_id
         WHERE COALESCE(rs.is_global_complimentary, 0) = 0
           AND COALESCE(rsa.custom_price, rs.base_price, 0) > 0`,
        [hotelId],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    for (const row of assignedRows) {
      const offerMode = row.offerMode ? String(row.offerMode).toUpperCase() : '';
      if (offerMode === 'NOT_OFFERED' || offerMode === 'GLOBAL_INCLUDED') continue;
      if (
        Boolean(Number(row.assignComplimentary)) &&
        Boolean(Number(row.svcComplimentary)) &&
        offerMode !== 'PAID_ADDON' &&
        offerMode !== 'INCLUDED_QUOTA'
      ) {
        continue;
      }
      const sid = String(row.serviceId);
      if (!catalog.has(sid)) {
        catalog.set(sid, {
          serviceId: sid,
          name: String(row.name || `Dịch vụ #${sid}`),
          unit: String(row.unit || 'suất'),
          basePrice: Math.round(Number(row.effectivePrice || 0)),
        });
      }
    }

    // 2. Các dịch vụ trả phí khai báo trực tiếp thuộc khách sạn trong bảng room_services
    const hotelSvcRows = (await this.dataSource
      .query(
        `SELECT
           rs.id AS serviceId,
           rs.name AS name,
           COALESCE(rs.unit, 'suất') AS unit,
           COALESCE(rs.base_price, 0) AS basePrice,
           COALESCE(rs.is_complimentary, 0) AS isComplimentary,
           COALESCE(rs.is_global_complimentary, 0) AS isGlobalComplimentary
         FROM room_services rs
         WHERE rs.hotel_id = ?
           AND COALESCE(rs.is_complimentary, 0) = 0
           AND COALESCE(rs.is_global_complimentary, 0) = 0
           AND COALESCE(rs.base_price, 0) > 0
         ORDER BY rs.id ASC`,
        [hotelId],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    for (const row of hotelSvcRows) {
      const sid = String(row.serviceId);
      if (!catalog.has(sid)) {
        catalog.set(sid, {
          serviceId: sid,
          name: String(row.name || `Dịch vụ #${sid}`),
          unit: String(row.unit || 'suất'),
          basePrice: Math.round(Number(row.basePrice || 0)),
        });
      }
    }

    return catalog;
  }

  /**
   * HÀM ĐỘC LẬP LUỒNG 1:
   * Chỉ quét dịch vụ trả phí khách đặt mua KÈM ngay lúc đặt vé thuê phòng (`booking_service_snapshots`)
   * trong đúng khung tháng `[monthStartAt, monthEndExclusiveAt)`.
   * Ghi nhận đúng số suất (`quantity`, VD 3 hoặc 4 suất), không cần xét khách đã dùng hay chưa.
   */
  private async collectPreBookedPaidServicesInMonth(
    hotelId: string,
    monthStartAt: Date,
    monthEndExclusiveAt: Date,
  ): Promise<Map<string, FlowAccumulatedServiceEntry>> {
    const result = new Map<string, FlowAccumulatedServiceEntry>();

    const rows = (await this.dataSource
      .query(
        `SELECT
           bss.booking_id AS bookingId,
           bss.service_id AS serviceId,
           bss.service_name AS serviceName,
           COALESCE(bss.unit, 'suất') AS unit,
           COALESCE(bss.unit_price, bss.base_price, 0) AS unitPrice,
           bss.quantity AS quantity,
           COALESCE(bss.total_amount, 0) AS totalAmount,
           COALESCE(bss.is_complimentary, 0) AS isComplimentary,
           b.created_at AS bookingCreatedAt
         FROM booking_service_snapshots bss
         INNER JOIN bookings b ON b.id = bss.booking_id
         WHERE b.hotel_id = ?
           AND bss.status = 'ACTIVE'
           AND bss.quantity > 0
           AND b.created_at >= ?
           AND b.created_at < ?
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
        [hotelId, monthStartAt, monthEndExclusiveAt],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    for (const r of rows) {
      const createdAt = new Date(r.bookingCreatedAt as string | Date);
      if (
        Number.isNaN(createdAt.getTime()) ||
        createdAt.getTime() < monthStartAt.getTime() ||
        createdAt.getTime() >= monthEndExclusiveAt.getTime()
      ) {
        continue;
      }

      const paidQty = Math.max(0, Math.floor(Number(r.quantity || 0)));
      if (paidQty <= 0) continue;

      const unitPrice = Math.max(0, Number(r.unitPrice || 0));
      const totalAmt = Math.max(0, Number(r.totalAmount || 0));
      const isComp = Boolean(Number(r.isComplimentary));

      // Bỏ qua các tiện ích miễn phí 0đ đi kèm hạng phòng
      if ((isComp && totalAmt <= 0 && unitPrice <= 0) || (unitPrice <= 0 && totalAmt <= 0)) {
        continue;
      }

      const sid = String(r.serviceId);
      const orderKey = `PREBOOK:${r.bookingId}`;
      const lineRev = totalAmt > 0 ? Math.round(totalAmt) : Math.round(unitPrice * paidQty);

      if (!result.has(sid)) {
        result.set(sid, {
          serviceId: sid,
          fallbackName: cleanServiceDisplayName(String(r.serviceName || '')),
          fallbackUnit: String(r.unit || 'suất'),
          fallbackUnitPrice: Math.round(unitPrice),
          unitsCount: 0,
          revenueVnd: 0,
          orderKeys: new Set<string>(),
        });
      }
      const entry = result.get(sid)!;
      entry.unitsCount += paidQty;
      entry.revenueVnd += lineRev;
      entry.orderKeys.add(orderKey);
    }

    return result;
  }

  /**
   * HÀM ĐỘC LẬP LUỒNG 2:
   * Chỉ quét dịch vụ trả phí khách đặt mua THÊM trong thời gian lưu trú (`in_stay_service_invoices`
   * đã thanh toán và các phiếu `service_requests` mua trực tiếp độc lập) phát sinh đúng trong khung
   * tháng `[monthStartAt, monthEndExclusiveAt)`.
   */
  private async collectInStayPaidServicesInMonth(
    hotelId: string,
    monthStartAt: Date,
    monthEndExclusiveAt: Date,
  ): Promise<Map<string, FlowAccumulatedServiceEntry>> {
    const result = new Map<string, FlowAccumulatedServiceEntry>();
    const excludedServiceRequestIds = new Set<string>();

    // 2A. Nạp danh sách service_request_id sinh từ xác nhận dịch vụ mua kèm lúc đặt phòng (nếu có) để chống đếm trùng
    const prebookedFulfillmentLinks = (await this.dataSource
      .query(
        `SELECT service_request_id AS serviceRequestId
         FROM prebooked_bundled_service_fulfillments
         WHERE hotel_id = ? AND service_request_id IS NOT NULL`,
        [hotelId],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    for (const row of prebookedFulfillmentLinks) {
      if (row.serviceRequestId !== null && row.serviceRequestId !== undefined) {
        excludedServiceRequestIds.add(String(row.serviceRequestId));
      }
    }

    // 2B. Quét hóa đơn mua dịch vụ trả phí trong kỳ lưu trú qua cổng VNPay (in_stay_service_invoices)
    const allInStayVnpayInvoices = (await this.dataSource
      .query(
        `SELECT
           id,
           items_json AS itemsJson,
           service_request_ids_json AS serviceRequestIdsJson,
           paid_at AS paidAt,
           created_at AS createdAt
         FROM in_stay_service_invoices
         WHERE hotel_id = ?
           AND payment_status = 'PAID'
           AND order_status <> 'CANCELLED'`,
        [hotelId],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    for (const inv of allInStayVnpayInvoices) {
      // Đánh dấu mọi service_request_id thuộc hóa đơn VNPay để không bao giờ cộng lặp ở bước 2C
      const linkedSrIds = parseJsonSafe<Array<string | number>>(inv.serviceRequestIdsJson, []);
      for (const srid of linkedSrIds) {
        excludedServiceRequestIds.add(String(srid));
      }

      const orderAt = new Date((inv.paidAt || inv.createdAt) as string | Date);
      if (
        Number.isNaN(orderAt.getTime()) ||
        orderAt.getTime() < monthStartAt.getTime() ||
        orderAt.getTime() >= monthEndExclusiveAt.getTime()
      ) {
        // Nằm ngoài khung tháng đang xét -> tuyệt đối không cộng
        continue;
      }

      const items = parseJsonSafe<
        Array<{
          serviceId?: string | number;
          serviceName?: string;
          unit?: string;
          requestedQuantity?: number;
          tierFreeUnitsApplied?: number;
          payableQuantity?: number;
          unitPrice?: number;
          netAmountAfterPromo?: number;
          grossAmount?: number;
        }>
      >(inv.itemsJson, []);

      const orderKey = `INSTAY_VNPAY:${inv.id}`;
      for (const item of items) {
        const sid = String(item?.serviceId || '').trim();
        if (!sid) continue;

        const payableQty =
          item?.payableQuantity !== undefined && item?.payableQuantity !== null
            ? Math.max(0, Math.floor(Number(item.payableQuantity)))
            : Math.max(
                0,
                Math.floor(
                  Number(item?.requestedQuantity || 0) -
                    Number(item?.tierFreeUnitsApplied || 0),
                ),
              );
        const unitPrice = Math.max(0, Number(item?.unitPrice || 0));
        const netRev = Math.max(
          0,
          Math.round(Number(item?.netAmountAfterPromo ?? item?.grossAmount ?? unitPrice * payableQty)),
        );

        if (payableQty <= 0 || (unitPrice <= 0 && netRev <= 0)) {
          continue;
        }

        if (!result.has(sid)) {
          result.set(sid, {
            serviceId: sid,
            fallbackName: cleanServiceDisplayName(String(item?.serviceName || '')),
            fallbackUnit: String(item?.unit || 'suất'),
            fallbackUnitPrice: Math.round(unitPrice),
            unitsCount: 0,
            revenueVnd: 0,
            orderKeys: new Set<string>(),
          });
        }
        const entry = result.get(sid)!;
        entry.unitsCount += payableQty;
        entry.revenueVnd += netRev;
        entry.orderKeys.add(orderKey);
      }
    }

    // 2C. Quét các phiếu mua dịch vụ trả phí trực tiếp trong kỳ lưu trú tại quầy (service_requests độc lập)
    const directRequests = (await this.dataSource
      .query(
        `SELECT
           sr.id AS id,
           sr.service_id AS serviceId,
           sr.service_name AS serviceName,
           sr.unit_price AS unitPrice,
           sr.quantity AS quantity,
           sr.total_price AS totalPrice,
           sr.created_at AS createdAt
         FROM service_requests sr
         INNER JOIN bookings b ON b.id = sr.booking_id
         WHERE b.hotel_id = ?
           AND sr.status NOT IN ('CANCELLED', 'FAILED')
           AND sr.quantity > 0
           AND sr.created_at >= ?
           AND sr.created_at < ?
           AND (COALESCE(sr.unit_price, 0) > 0 OR COALESCE(sr.total_price, 0) > 0)`,
        [hotelId, monthStartAt, monthEndExclusiveAt],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    for (const sr of directRequests) {
      const srId = String(sr.id);
      if (excludedServiceRequestIds.has(srId)) {
        continue;
      }

      const createdAt = new Date(sr.createdAt as string | Date);
      if (
        Number.isNaN(createdAt.getTime()) ||
        createdAt.getTime() < monthStartAt.getTime() ||
        createdAt.getTime() >= monthEndExclusiveAt.getTime()
      ) {
        continue;
      }

      const qty = Math.max(0, Math.floor(Number(sr.quantity || 0)));
      const unitPrice = Math.max(0, Number(sr.unitPrice || 0));
      const totalPrice = Math.max(0, Math.round(Number(sr.totalPrice || 0)));
      if (qty <= 0 || (unitPrice <= 0 && totalPrice <= 0)) continue;

      const sid = String(sr.serviceId);
      if (!result.has(sid)) {
        result.set(sid, {
          serviceId: sid,
          fallbackName: cleanServiceDisplayName(String(sr.serviceName || '')),
          fallbackUnit: 'suất',
          fallbackUnitPrice: Math.round(unitPrice),
          unitsCount: 0,
          revenueVnd: 0,
          orderKeys: new Set<string>(),
        });
      }
      const entry = result.get(sid)!;
      entry.unitsCount += qty;
      entry.revenueVnd += totalPrice > 0 ? totalPrice : Math.round(unitPrice * qty);
      entry.orderKeys.add(`DIRECT_SR:${srId}`);
    }

    return result;
  }

  private async computeSingleMonthPaidServiceUsage(
    hotelId: string,
    paidServiceCatalog: Map<
      string,
      { serviceId: string; name: string; unit: string; basePrice: number }
    >,
    year: number,
    month: number,
  ): Promise<SingleMonthPaidServiceUsageStats> {
    const bounds = computeMonthBoundaries(year, month);
    const { monthStartAt, monthEndExclusiveAt } = bounds;

    // Gọi 2 hàm độc lập cho 2 luồng mua dịch vụ trả phí
    const [preBookedMap, inStayMap] = await Promise.all([
      this.collectPreBookedPaidServicesInMonth(hotelId, monthStartAt, monthEndExclusiveAt),
      this.collectInStayPaidServicesInMonth(hotelId, monthStartAt, monthEndExclusiveAt),
    ]);

    const allServiceIds = new Set<string>([
      ...paidServiceCatalog.keys(),
      ...preBookedMap.keys(),
      ...inStayMap.keys(),
    ]);

    const mergedRows: Array<Omit<PaidServiceUsageItemStat, 'percentageOfTotalUnits'>> = [];
    let totalPreBookedUnits = 0;
    let totalInStayUnits = 0;
    let totalPaidServiceRevenueVnd = 0;
    const allOrderKeys = new Set<string>();

    for (const sid of allServiceIds) {
      const cat = paidServiceCatalog.get(sid);
      const pre = preBookedMap.get(sid);
      const ins = inStayMap.get(sid);

      const preUnits = pre?.unitsCount ?? 0;
      const inStayUnits = ins?.unitsCount ?? 0;
      const totalUnits = preUnits + inStayUnits;
      const totalRev = (pre?.revenueVnd ?? 0) + (ins?.revenueVnd ?? 0);

      const svcOrderKeys = new Set<string>();
      if (pre) {
        for (const k of pre.orderKeys) {
          svcOrderKeys.add(k);
          allOrderKeys.add(k);
        }
      }
      if (ins) {
        for (const k of ins.orderKeys) {
          svcOrderKeys.add(k);
          allOrderKeys.add(k);
        }
      }

      totalPreBookedUnits += preUnits;
      totalInStayUnits += inStayUnits;
      totalPaidServiceRevenueVnd += totalRev;

      mergedRows.push({
        serviceId: sid,
        serviceName:
          cat?.name || pre?.fallbackName || ins?.fallbackName || `Dịch vụ trả phí #${sid}`,
        unit: cat?.unit || pre?.fallbackUnit || ins?.fallbackUnit || 'suất',
        baseUnitPrice:
          cat?.basePrice || pre?.fallbackUnitPrice || ins?.fallbackUnitPrice || 0,
        preBookedUnitsCount: preUnits,
        inStayUnitsCount: inStayUnits,
        totalUnitsOrdered: totalUnits,
        preBookedOrdersCount: pre ? pre.orderKeys.size : 0,
        inStayOrdersCount: ins ? ins.orderKeys.size : 0,
        totalOrdersCount: svcOrderKeys.size,
        totalRevenueVnd: totalRev,
      });
    }

    const totalUnitsOrdered = totalPreBookedUnits + totalInStayUnits;
    const pct = (val: number) =>
      totalUnitsOrdered > 0 ? Number(((val / totalUnitsOrdered) * 100).toFixed(1)) : 0;

    mergedRows.sort((a, b) => {
      if (b.totalUnitsOrdered !== a.totalUnitsOrdered) {
        return b.totalUnitsOrdered - a.totalUnitsOrdered;
      }
      return a.serviceName.localeCompare(b.serviceName, 'vi');
    });

    const services: PaidServiceUsageItemStat[] = mergedRows.map((item) => ({
      ...item,
      percentageOfTotalUnits: pct(item.totalUnitsOrdered),
    }));

    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      totalUnitsOrdered,
      preBookedUnitsCount: totalPreBookedUnits,
      inStayUnitsCount: totalInStayUnits,
      totalOrdersCount: allOrderKeys.size,
      totalPaidServiceRevenueVnd,
      services,
    };
  }
}
