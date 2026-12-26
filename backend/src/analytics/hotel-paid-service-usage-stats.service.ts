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
import {
  cleanServiceDisplayName,
  collectCompensation,
  collectInStayUsage,
  collectPreBookedUsage,
  loadHotelPaidServiceCatalog,
  PaidServiceCatalog,
} from './hotel-paid-service-lines';

const DEFAULT_HOTEL_TZ = 'Asia/Ho_Chi_Minh';

/** Lượt dùng và tiền của một dịch vụ trả phí (hoặc cộng cả tháng). */
export interface PaidServiceUsageFigures {
  /** Suất khách trả tiền mua kèm lúc đặt phòng */
  preBookedUnitsCount: number;
  /** Suất dịch vụ trả phí được tặng theo hạng phòng */
  includedFreeUnitsCount: number;
  /** Suất khách trả tiền mua thêm lúc đang ở */
  inStayUnitsCount: number;
  /** Tổng lượt dùng = 3 loại trên cộng lại */
  totalUnitsOrdered: number;
  totalOrdersCount: number;
  /** Tiền theo giá gốc = tiền được giảm + tiền khách trả */
  grossAmountVnd: number;
  /** Tiền chương trình khuyến mãi giảm ngay trên hóa đơn */
  discountAmountVnd: number;
  /** Tiền khách đã trả sau khi giảm */
  paidAmountVnd: number;
  /** Tiền chương trình bù vào số dư của khách đã trả đủ từ trước; không làm đổi hóa đơn cũ */
  compensatedAmountVnd: number;
}

export interface PaidServiceUsageItemStat extends PaidServiceUsageFigures {
  serviceId: string;
  serviceName: string;
  unit: string;
  baseUnitPrice: number;
  percentageOfTotalUnits: number;
}

export interface SingleMonthPaidServiceUsageStats extends PaidServiceUsageFigures {
  month: number;
  year: number;
  periodLabel: string;
  monthStartDate: string;
  monthEndInclusiveDate: string;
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
 * BIỂU ĐỒ 4: lượt dùng và tiền của từng dịch vụ TRẢ PHÍ, cho tháng đang xem và tháng trước.
 *
 *   1) Chỉ tính dịch vụ có bán lấy tiền. Tiện ích miễn phí chung của khách sạn bị loại hẳn.
 *   2) Lượt dùng = suất mua kèm lúc đặt phòng + suất được tặng theo hạng phòng + suất mua thêm lúc ở.
 *      Khách gọi dùng suất đã mua / đã được tặng từ lúc đặt phòng thì không đếm lại lần nữa.
 *   3) Tiền: giá gốc = tiền chương trình giảm + tiền khách trả. Suất tặng không có tiền.
 *   4) Xếp vào tháng khách ĐẶT MUA. Chương trình 29/12 → 02/01: mua ngày 29–31 thuộc tháng 12,
 *      mua ngày 01–02 thuộc tháng 1, mỗi hóa đơn mang theo đúng số tiền đã giảm của nó.
 *   5) Suất mua kèm và suất tặng được tính ngay khi đơn đã thanh toán, dù khách chưa dùng tới.
 *   6) Không tính đơn hủy, chưa thanh toán hoặc đã hoàn tiền; hủy một số vé thì chỉ bỏ dịch vụ của vé đó.
 *   7) Lượt mua thêm lúc ở chỉ tính hóa đơn trả online qua VNPay; phiếu thu tại quầy chưa áp dụng.
 * - Phân quyền: chỉ ADMIN và Chủ / Quản lý của khách sạn đó được xem; Lễ tân bị chặn 403.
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
    const paidServiceCatalog = await loadHotelPaidServiceCatalog(this.dataSource, hotelId);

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

  private async computeSingleMonthPaidServiceUsage(
    hotelId: string,
    catalog: PaidServiceCatalog,
    year: number,
    month: number,
  ): Promise<SingleMonthPaidServiceUsageStats> {
    const bounds = computeMonthBoundaries(year, month);
    const range = [bounds.monthStartAt, bounds.monthEndExclusiveAt] as const;
    const db = this.dataSource;
    const [preBooked, inStay, compensation] = await Promise.all([
      collectPreBookedUsage(db, hotelId, catalog, ...range),
      collectInStayUsage(db, hotelId, catalog, ...range),
      collectCompensation(db, hotelId, ...range),
    ]);

    const emptyFigures = (): PaidServiceUsageFigures => ({
      preBookedUnitsCount: 0,
      includedFreeUnitsCount: 0,
      inStayUnitsCount: 0,
      totalUnitsOrdered: 0,
      totalOrdersCount: 0,
      grossAmountVnd: 0,
      discountAmountVnd: 0,
      paidAmountVnd: 0,
      compensatedAmountVnd: 0,
    });
    const services = new Map<
      string,
      Omit<PaidServiceUsageItemStat, 'percentageOfTotalUnits'> & { orderKeys: Set<string> }
    >();
    const serviceFor = (
      serviceId: string,
      info: { serviceName: string; unit?: string | null; unitPrice?: number },
    ) => {
      let service = services.get(serviceId);
      if (!service) {
        const known = catalog.get(serviceId);
        service = {
          serviceId,
          serviceName: known?.name || cleanServiceDisplayName(info.serviceName),
          unit: known?.unit || info.unit || 'suất',
          baseUnitPrice: known?.basePrice || info.unitPrice || 0,
          ...emptyFigures(),
          orderKeys: new Set<string>(),
        };
        services.set(serviceId, service);
      }
      return service;
    };

    // Mọi dịch vụ trả phí của khách sạn đều hiện trên biểu đồ, kể cả dịch vụ chưa ai dùng
    for (const known of catalog.values()) serviceFor(known.serviceId, { serviceName: known.name });

    const total = emptyFigures();
    const orderKeys = new Set<string>();
    for (const line of [...preBooked, ...inStay]) {
      const service = serviceFor(line.serviceId, line);
      for (const target of [service, total]) {
        if (line.source === 'PRE_BOOKED') target.preBookedUnitsCount += line.paidUnits;
        else target.inStayUnitsCount += line.paidUnits;
        target.includedFreeUnitsCount += line.freeUnits;
        target.totalUnitsOrdered += line.paidUnits + line.freeUnits;
        target.grossAmountVnd += line.discountVnd + line.paidVnd;
        target.discountAmountVnd += line.discountVnd;
        target.paidAmountVnd += line.paidVnd;
      }
      service.orderKeys.add(line.orderKey);
      orderKeys.add(line.orderKey);
    }
    for (const { kind, serviceId, serviceName, amountVnd } of compensation) {
      if (kind !== 'SERVICE' || !serviceId) continue;
      serviceFor(serviceId, { serviceName }).compensatedAmountVnd += amountVnd;
      total.compensatedAmountVnd += amountVnd;
    }
    total.totalOrdersCount = orderKeys.size;

    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      ...total,
      services: [...services.values()]
        .map(({ orderKeys: keys, ...service }) => ({
          ...service,
          totalOrdersCount: keys.size,
          percentageOfTotalUnits:
            total.totalUnitsOrdered > 0
              ? Number(((service.totalUnitsOrdered / total.totalUnitsOrdered) * 100).toFixed(1))
              : 0,
        }))
        .sort(
          (a, b) =>
            b.totalUnitsOrdered - a.totalUnitsOrdered ||
            a.serviceName.localeCompare(b.serviceName, 'vi'),
        ),
    };
  }
}
