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

export interface OrderOutcomeCompositionSlice {
  key: 'PAID_ACTIVE_ORDERS' | 'CANCELLED_ORDERS';
  label: string;
  ordersCount: number;
  percentage: number;
  description: string;
}

export interface OrderDetailedSubStageSlice {
  key:
    | 'PAID_AWAITING_CHECKIN'
    | 'PAID_CHECKED_IN'
    | 'PAID_CHECKED_OUT'
    | 'PAID_NOSHOW'
    | 'CANCELLED_UNPAID'
    | 'CANCELLED_AFTER_PAID';
  group: 'PAID' | 'CANCELLED';
  label: string;
  ordersCount: number;
  percentageOfTotalTracked: number;
}

export interface DailyPaidVsCancelledOrderPoint {
  date: string;
  dayOfMonth: number;
  dayLabel: string;
  paidOrdersCount: number;
  cancelledOrdersCount: number;
  cancelledUnpaidCount: number;
  cancelledAfterPaidCount: number;
}

export interface SingleMonthPaidAndCancelledOrdersStats {
  month: number;
  year: number;
  periodLabel: string;
  monthStartDate: string;
  monthEndInclusiveDate: string;
  daysInMonth: number;
  totalTrackedOrdersCount: number;
  paidOrdersCount: number;
  paidOrdersBreakdown: {
    awaitingCheckInOrdersCount: number;
    checkedInOrdersCount: number;
    checkedOutCompletedOrdersCount: number;
    noShowPaidOrdersCount: number;
    totalPaidValueVnd: number;
  };
  cancelledOrdersCount: number;
  cancelledOrdersBreakdown: {
    cancelledUnpaidOrdersCount: number;
    cancelledAfterPaidOrdersCount: number;
    totalCancelledValueVnd: number;
  };
  cancellationRatePercent: number;
  paidSuccessRatePercent: number;
  compositionSlices: OrderOutcomeCompositionSlice[];
  detailedSubStageSlices: OrderDetailedSubStageSlice[];
  dailyTimeline: DailyPaidVsCancelledOrderPoint[];
}

export interface HotelPaidAndCancelledOrdersComparisonResponse {
  hotel: {
    id: string;
    name: string;
    address: string | null;
    starRating: number;
    timezone: string;
  };
  evaluatedAt: string;
  comparisonSummary: {
    currentPaidOrdersCount: number;
    previousPaidOrdersCount: number;
    paidDeltaCount: number;
    paidDeltaPercent: number | null;
    currentCancelledOrdersCount: number;
    previousCancelledOrdersCount: number;
    cancelledDeltaCount: number;
    cancelledDeltaPercent: number | null;
  };
  currentMonth: SingleMonthPaidAndCancelledOrdersStats;
  previousMonth: SingleMonthPaidAndCancelledOrdersStats;
}

interface PaidOrdersFlowResult {
  uniqueOrderIds: Set<string>;
  awaitingCheckInOrdersCount: number;
  checkedInOrdersCount: number;
  checkedOutCompletedOrdersCount: number;
  noShowPaidOrdersCount: number;
  totalPaidValueVnd: number;
  dailyCounts: Map<string, number>;
}

interface CancelledOrdersFlowResult {
  uniqueOrderIds: Set<string>;
  cancelledUnpaidOrdersCount: number;
  cancelledAfterPaidOrdersCount: number;
  totalCancelledValueVnd: number;
  dailyTotalCounts: Map<string, number>;
  dailyUnpaidCounts: Map<string, number>;
  dailyAfterPaidCounts: Map<string, number>;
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
 * SERVICE ĐỘC LẬP 100% CHO BIỂU ĐỒ 6:
 * Thống kê tổng số Đơn hàng đã thanh toán / hoàn thành và Đơn hàng bị hủy bỏ
 * trong Tháng hiện tại so với Tháng trước.
 *
 * - Tách riêng 2 hàm xử lý độc lập để sửa/bảo trì luồng này không bao giờ ảnh hưởng luồng kia:
 *   1) `collectPaidActiveOrdersInMonth`:
 *      - Ghi nhận mọi hóa đơn trong tháng đã thanh toán thành công (dù chưa check-in `PENDING`/`CONFIRMED`,
 *        đã `CHECKED_IN`, đã check-out `COMPLETED`, hay `NO_SHOW`/`CLOSED_NO_SHOW`).
 *      - Khử trùng tuyệt đối theo `booking.id` (`Set<string>`): Mỗi hóa đơn (kể cả chứa nhiều vé `VE001..VE00N`)
 *        chỉ được cộng `+1` duy nhất; khi hóa đơn chuyển giai đoạn từ chưa check-in -> `CHECKED_IN` -> `COMPLETED`
 *        TUYỆT ĐỐI KHÔNG cộng dồn thêm lần 2.
 *      - Loại trừ hoàn toàn mọi hóa đơn đã chuyển sang `CANCELLED` (đảm bảo khi đơn đã thanh toán bị hủy về sau,
 *        tổng số đơn đã thanh toán tự động giảm đi `-1`).
 *   2) `collectCancelledOrdersInMonth`:
 *      - Ghi nhận mọi hóa đơn bị hủy bỏ (`status = 'CANCELLED'`) trong tháng, bao gồm:
 *        (a) Đơn gửi thanh toán nhưng chưa thanh toán rồi khách hủy bỏ (`cancelledUnpaidOrdersCount`).
 *        (b) Đơn đã từng thanh toán thành công nhưng sau đó hủy bỏ (`cancelledAfterPaidOrdersCount` -> giảm `-1` bên Đã thanh toán
 *            và tăng `+1` bên Đơn bị hủy bỏ).
 * - Phân quyền nghiêm ngặt: Chỉ ADMIN và Chủ / Quản lý khách sạn được xem; Nhân viên lễ tân bị chặn 403.
 */
@Injectable()
export class HotelPaidAndCancelledOrdersStatsService {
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
          'CROSS_HOTEL_ANALYTICS_FORBIDDEN: Bạn chỉ được xem biểu đồ thống kê đơn hàng của khách sạn mình quản lý.',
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

  async getPaidAndCancelledOrdersStatsWithPreviousMonth(
    actor: { id: string | number; role: string },
    params?: {
      hotelId?: string | number;
      month?: number;
      year?: number;
    },
    now: Date = new Date(),
  ): Promise<HotelPaidAndCancelledOrdersComparisonResponse> {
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

    const [currentMonth, previousMonth] = await Promise.all([
      this.computeSingleMonthOrderOutcomes(hotelId, targetYear, targetMonth),
      this.computeSingleMonthOrderOutcomes(hotelId, prevYear, prevMonth),
    ]);

    const paidDeltaCount = currentMonth.paidOrdersCount - previousMonth.paidOrdersCount;
    const paidDeltaPercent =
      previousMonth.paidOrdersCount > 0
        ? Number(((paidDeltaCount / previousMonth.paidOrdersCount) * 100).toFixed(1))
        : null;

    const cancelledDeltaCount =
      currentMonth.cancelledOrdersCount - previousMonth.cancelledOrdersCount;
    const cancelledDeltaPercent =
      previousMonth.cancelledOrdersCount > 0
        ? Number(((cancelledDeltaCount / previousMonth.cancelledOrdersCount) * 100).toFixed(1))
        : null;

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
        currentPaidOrdersCount: currentMonth.paidOrdersCount,
        previousPaidOrdersCount: previousMonth.paidOrdersCount,
        paidDeltaCount,
        paidDeltaPercent,
        currentCancelledOrdersCount: currentMonth.cancelledOrdersCount,
        previousCancelledOrdersCount: previousMonth.cancelledOrdersCount,
        cancelledDeltaCount,
        cancelledDeltaPercent,
      },
      currentMonth,
      previousMonth,
    };
  }

  private async computeSingleMonthOrderOutcomes(
    hotelId: string,
    year: number,
    month: number,
  ): Promise<SingleMonthPaidAndCancelledOrdersStats> {
    const bounds = computeMonthBoundaries(year, month);
    const { monthStartAt, monthEndExclusiveAt, daysInMonth, yearPrefix } = bounds;
    const pad2 = (v: number) => String(v).padStart(2, '0');

    // Chạy 2 hàm độc lập hoàn toàn cho Luồng Đơn đã thanh toán và Luồng Đơn bị hủy bỏ
    const [paidFlow, cancelledFlow] = await Promise.all([
      this.collectPaidActiveOrdersInMonth(
        hotelId,
        monthStartAt,
        monthEndExclusiveAt,
        yearPrefix,
      ),
      this.collectCancelledOrdersInMonth(
        hotelId,
        monthStartAt,
        monthEndExclusiveAt,
        yearPrefix,
      ),
    ]);

    // Chốt chặn bảo toàn bất biến: Một hóa đơn đã nằm trong tập CANCELLED thì tuyệt đối không bao giờ nằm trong tập PAID
    const paidOrdersCount = paidFlow.uniqueOrderIds.size;
    const cancelledOrdersCount = cancelledFlow.uniqueOrderIds.size;
    const totalTrackedOrdersCount = paidOrdersCount + cancelledOrdersCount;

    const pct = (part: number) =>
      totalTrackedOrdersCount > 0
        ? Number(((part / totalTrackedOrdersCount) * 100).toFixed(1))
        : 0;

    const compositionSlices: OrderOutcomeCompositionSlice[] = [
      {
        key: 'PAID_ACTIVE_ORDERS',
        label: 'Đơn hàng đã thanh toán / hoàn thành',
        ordersCount: paidOrdersCount,
        percentage: pct(paidOrdersCount),
        description:
          'Bao gồm hóa đơn đã thanh toán chờ check-in, đang checked-in hoặc đã check-out (mỗi hóa đơn tính đúng 1 lần, không cộng trùng khi chuyển giai đoạn).',
      },
      {
        key: 'CANCELLED_ORDERS',
        label: 'Đơn hàng bị hủy bỏ',
        ordersCount: cancelledOrdersCount,
        percentage: pct(cancelledOrdersCount),
        description:
          'Bao gồm cả đơn chưa thanh toán bị khách hủy và đơn đã thanh toán nhưng hủy về sau (tự động giảm 1 bên Đã thanh toán và tăng 1 bên Đã hủy).',
      },
    ];

    const detailedSubStageSlices: OrderDetailedSubStageSlice[] = [
      {
        key: 'PAID_AWAITING_CHECKIN',
        group: 'PAID',
        label: 'Đã thanh toán (Chờ check-in)',
        ordersCount: paidFlow.awaitingCheckInOrdersCount,
        percentageOfTotalTracked: pct(paidFlow.awaitingCheckInOrdersCount),
      },
      {
        key: 'PAID_CHECKED_IN',
        group: 'PAID',
        label: 'Đã thanh toán (Đang lưu trú / Checked-in)',
        ordersCount: paidFlow.checkedInOrdersCount,
        percentageOfTotalTracked: pct(paidFlow.checkedInOrdersCount),
      },
      {
        key: 'PAID_CHECKED_OUT',
        group: 'PAID',
        label: 'Đã thanh toán (Đã trả phòng / Check-out)',
        ordersCount: paidFlow.checkedOutCompletedOrdersCount,
        percentageOfTotalTracked: pct(paidFlow.checkedOutCompletedOrdersCount),
      },
      ...(paidFlow.noShowPaidOrdersCount > 0
        ? [
            {
              key: 'PAID_NOSHOW' as const,
              group: 'PAID' as const,
              label: 'Đã thanh toán (Quá giờ chưa check-in / No-show)',
              ordersCount: paidFlow.noShowPaidOrdersCount,
              percentageOfTotalTracked: pct(paidFlow.noShowPaidOrdersCount),
            },
          ]
        : []),
      {
        key: 'CANCELLED_UNPAID',
        group: 'CANCELLED',
        label: 'Đơn bị hủy (Chưa thanh toán)',
        ordersCount: cancelledFlow.cancelledUnpaidOrdersCount,
        percentageOfTotalTracked: pct(cancelledFlow.cancelledUnpaidOrdersCount),
      },
      {
        key: 'CANCELLED_AFTER_PAID',
        group: 'CANCELLED',
        label: 'Đơn bị hủy sau khi đã thanh toán',
        ordersCount: cancelledFlow.cancelledAfterPaidOrdersCount,
        percentageOfTotalTracked: pct(cancelledFlow.cancelledAfterPaidOrdersCount),
      },
    ];

    const dailyTimeline: DailyPaidVsCancelledOrderPoint[] = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${yearPrefix}-${pad2(d)}`;
      dailyTimeline.push({
        date: dateStr,
        dayOfMonth: d,
        dayLabel: `${pad2(d)}/${pad2(month)}`,
        paidOrdersCount: paidFlow.dailyCounts.get(dateStr) || 0,
        cancelledOrdersCount: cancelledFlow.dailyTotalCounts.get(dateStr) || 0,
        cancelledUnpaidCount: cancelledFlow.dailyUnpaidCounts.get(dateStr) || 0,
        cancelledAfterPaidCount: cancelledFlow.dailyAfterPaidCounts.get(dateStr) || 0,
      });
    }

    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      daysInMonth,
      totalTrackedOrdersCount,
      paidOrdersCount,
      paidOrdersBreakdown: {
        awaitingCheckInOrdersCount: paidFlow.awaitingCheckInOrdersCount,
        checkedInOrdersCount: paidFlow.checkedInOrdersCount,
        checkedOutCompletedOrdersCount: paidFlow.checkedOutCompletedOrdersCount,
        noShowPaidOrdersCount: paidFlow.noShowPaidOrdersCount,
        totalPaidValueVnd: paidFlow.totalPaidValueVnd,
      },
      cancelledOrdersCount,
      cancelledOrdersBreakdown: {
        cancelledUnpaidOrdersCount: cancelledFlow.cancelledUnpaidOrdersCount,
        cancelledAfterPaidOrdersCount: cancelledFlow.cancelledAfterPaidOrdersCount,
        totalCancelledValueVnd: cancelledFlow.totalCancelledValueVnd,
      },
      cancellationRatePercent: pct(cancelledOrdersCount),
      paidSuccessRatePercent: pct(paidOrdersCount),
      compositionSlices,
      detailedSubStageSlices,
      dailyTimeline,
    };
  }

  /**
   * HÀM ĐỘC LẬP LUỒNG 1:
   * Quét và khử trùng duy nhất theo `booking.id` tất cả hóa đơn ĐÃ THANH TOÁN (và KHÔNG BỊ HỦY) trong tháng.
   * - Hóa đơn ở bất kỳ giai đoạn nào sau khi thanh toán (`PENDING` đã trả tiền, `CONFIRMED`, `CHECKED_IN`,
   *   `COMPLETED` đã check-out, `NO_SHOW`, `CLOSED_NO_SHOW`) đều chỉ tính đúng `+1` lần cho mã hóa đơn đó.
   * - Nếu hóa đơn đó sau này chuyển sang `CANCELLED`, nó sẽ tự động không còn xuất hiện ở hàm này (`-1`).
   */
  private async collectPaidActiveOrdersInMonth(
    hotelId: string,
    monthStartAt: Date,
    monthEndExclusiveAt: Date,
    yearPrefix: string,
  ): Promise<PaidOrdersFlowResult> {
    const uniqueOrderIds = new Set<string>();
    let awaitingCheckInOrdersCount = 0;
    let checkedInOrdersCount = 0;
    let checkedOutCompletedOrdersCount = 0;
    let noShowPaidOrdersCount = 0;
    let totalPaidValueVnd = 0;
    const dailyCounts = new Map<string, number>();

    const rows = (await this.dataSource
      .query(
        `SELECT
           b.id AS bookingId,
           b.status AS status,
           b.estimated_total AS estimatedTotal,
           b.created_at AS createdAt,
           EXISTS (
             SELECT 1 FROM payment_transactions pt
             WHERE pt.booking_id = b.id
               AND pt.status IN ('PAID', 'PAID_REQUIRES_REVIEW')
           ) AS hasPaidTx
         FROM bookings b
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

    for (const row of rows) {
      const bid = String(row.bookingId || '').trim();
      if (!bid || uniqueOrderIds.has(bid)) {
        continue;
      }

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

      // Ghi nhận đúng 1 lần duy nhất cho hóa đơn này bất kể có bao nhiêu vé VE001..VE00N hay đã qua mấy bước trạng thái
      uniqueOrderIds.add(bid);
      totalPaidValueVnd += Math.max(0, Math.round(Number(row.estimatedTotal || 0)));
      dailyCounts.set(localDate, (dailyCounts.get(localDate) || 0) + 1);

      if (status === 'COMPLETED') {
        checkedOutCompletedOrdersCount += 1;
      } else if (status === 'CHECKED_IN') {
        checkedInOrdersCount += 1;
      } else if (status === 'NO_SHOW' || status === 'CLOSED_NO_SHOW') {
        noShowPaidOrdersCount += 1;
      } else {
        // PENDING (đã thanh toán) hoặc CONFIRMED (chưa tới/chưa làm check-in)
        awaitingCheckInOrdersCount += 1;
      }
    }

    return {
      uniqueOrderIds,
      awaitingCheckInOrdersCount,
      checkedInOrdersCount,
      checkedOutCompletedOrdersCount,
      noShowPaidOrdersCount,
      totalPaidValueVnd,
      dailyCounts,
    };
  }

  /**
   * HÀM ĐỘC LẬP LUỒNG 2:
   * Quét và khử trùng duy nhất theo `booking.id` tất cả hóa đơn BỊ HỦY BỎ (`status = 'CANCELLED'`) trong tháng.
   * - Bao gồm cả:
   *   1) Hóa đơn khách đã gửi đơn thanh toán nhưng chưa thanh toán rồi hủy bỏ (`!wasPaidBeforeCancel`).
   *   2) Hóa đơn đã từng thanh toán thành công (từng được +1 bên Đã thanh toán) nhưng sau đó bị hủy bỏ
   *      (`wasPaidBeforeCancel` -> tự động đã giảm -1 ở hàm Luồng 1 và tăng +1 tại hàm Luồng 2 này).
   */
  private async collectCancelledOrdersInMonth(
    hotelId: string,
    monthStartAt: Date,
    monthEndExclusiveAt: Date,
    yearPrefix: string,
  ): Promise<CancelledOrdersFlowResult> {
    const uniqueOrderIds = new Set<string>();
    let cancelledUnpaidOrdersCount = 0;
    let cancelledAfterPaidOrdersCount = 0;
    let totalCancelledValueVnd = 0;
    const dailyTotalCounts = new Map<string, number>();
    const dailyUnpaidCounts = new Map<string, number>();
    const dailyAfterPaidCounts = new Map<string, number>();

    const rows = (await this.dataSource
      .query(
        `SELECT
           b.id AS bookingId,
           b.status AS status,
           b.estimated_total AS estimatedTotal,
           b.created_at AS createdAt,
           EXISTS (
             SELECT 1 FROM payment_transactions pt
             WHERE pt.booking_id = b.id
               AND pt.status IN ('PAID', 'PAID_REQUIRES_REVIEW', 'REFUND_PENDING', 'REFUNDED')
           ) AS hadPaidOrRefundTx
         FROM bookings b
         WHERE b.hotel_id = ?
           AND b.created_at >= ?
           AND b.created_at < ?
           AND b.status = 'CANCELLED'
         ORDER BY b.created_at ASC, b.id ASC`,
        [hotelId, monthStartAt, monthEndExclusiveAt],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    for (const row of rows) {
      const bid = String(row.bookingId || '').trim();
      if (!bid || uniqueOrderIds.has(bid)) {
        continue;
      }

      const status = String(row.status || '').toUpperCase();
      if (status !== 'CANCELLED') {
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

      uniqueOrderIds.add(bid);
      totalCancelledValueVnd += Math.max(0, Math.round(Number(row.estimatedTotal || 0)));
      dailyTotalCounts.set(localDate, (dailyTotalCounts.get(localDate) || 0) + 1);

      const wasPaidBeforeCancel = Boolean(Number(row.hadPaidOrRefundTx));
      if (wasPaidBeforeCancel) {
        cancelledAfterPaidOrdersCount += 1;
        dailyAfterPaidCounts.set(
          localDate,
          (dailyAfterPaidCounts.get(localDate) || 0) + 1,
        );
      } else {
        cancelledUnpaidOrdersCount += 1;
        dailyUnpaidCounts.set(localDate, (dailyUnpaidCounts.get(localDate) || 0) + 1);
      }
    }

    return {
      uniqueOrderIds,
      cancelledUnpaidOrdersCount,
      cancelledAfterPaidOrdersCount,
      totalCancelledValueVnd,
      dailyTotalCounts,
      dailyUnpaidCounts,
      dailyAfterPaidCounts,
    };
  }
}
