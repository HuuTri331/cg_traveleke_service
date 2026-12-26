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

export type OrderOutcomeGroup = 'PAID' | 'CANCELLED' | 'FAILED';

export type OrderOutcomeStage =
  | 'PAID_AWAITING_CHECKIN'
  | 'PAID_CHECKED_IN'
  | 'PAID_CHECKED_OUT'
  | 'PAID_NOSHOW'
  | 'CANCELLED_UNPAID'
  | 'FAILED_AWAITING_REFUND'
  | 'FAILED_REFUNDED'
  | 'FAILED_PAYMENT_EXPIRED'
  | 'FAILED_PAYMENT_ERROR';

export interface OrderOutcomeCounts {
  paidOrdersCount: number;
  cancelledOrdersCount: number;
  failedOrdersCount: number;
}

export interface OrderOutcomeStageStat {
  key: OrderOutcomeStage;
  group: OrderOutcomeGroup;
  label: string;
  ordersCount: number;
  percentage: number;
}

export interface DailyOrderOutcomePoint extends OrderOutcomeCounts {
  date: string;
  dayLabel: string;
}

export interface MonthlyOrderOutcomePoint extends OrderOutcomeCounts {
  month: number;
  year: number;
  periodLabel: string;
}

export interface SingleMonthOrderOutcomeStats extends MonthlyOrderOutcomePoint {
  monthStartDate: string;
  monthEndInclusiveDate: string;
  /** = 3 nhóm cộng lại, mỗi đơn chỉ nằm trong đúng một nhóm của đúng một tháng */
  totalOrdersCount: number;
  paidPercentage: number;
  cancelledPercentage: number;
  failedPercentage: number;
  /** Giá trị các đơn đã thanh toán, đã gồm phụ thu khách ở thêm */
  totalPaidValueVnd: number;
  /** Phần phụ thu khách ở thêm nằm trong totalPaidValueVnd */
  surchargeVnd: number;
  stages: OrderOutcomeStageStat[];
  dailyTimeline: DailyOrderOutcomePoint[];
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
  currentMonth: SingleMonthOrderOutcomeStats;
  previousMonth: SingleMonthOrderOutcomeStats;
  /** 6 tháng gần nhất tính tới tháng đang xem, cũ trước mới sau */
  monthlyTrend: MonthlyOrderOutcomePoint[];
}

type Row = Record<string, unknown>;

interface OrderOutcome {
  stage: OrderOutcomeStage;
  /** Thời điểm quyết định đơn thuộc tháng nào */
  at: Date;
  valueVnd: number;
}

const TREND_MONTHS = 6;

const STAGES: Array<{ key: OrderOutcomeStage; group: OrderOutcomeGroup; label: string }> = [
  { key: 'PAID_AWAITING_CHECKIN', group: 'PAID', label: 'Đã thanh toán, chờ nhận phòng' },
  { key: 'PAID_CHECKED_IN', group: 'PAID', label: 'Đã thanh toán, đang ở' },
  { key: 'PAID_CHECKED_OUT', group: 'PAID', label: 'Đã thanh toán, đã trả phòng' },
  { key: 'PAID_NOSHOW', group: 'PAID', label: 'Đã thanh toán, khách không đến' },
  { key: 'CANCELLED_UNPAID', group: 'CANCELLED', label: 'Huỷ khi khách chưa thanh toán' },
  { key: 'FAILED_AWAITING_REFUND', group: 'FAILED', label: 'Đã thanh toán rồi huỷ, tiền chưa hoàn hết' },
  { key: 'FAILED_REFUNDED', group: 'FAILED', label: 'Đã thanh toán rồi huỷ, đã hoàn hết tiền' },
  { key: 'FAILED_PAYMENT_EXPIRED', group: 'FAILED', label: 'Hết hạn thanh toán' },
  { key: 'FAILED_PAYMENT_ERROR', group: 'FAILED', label: 'Thanh toán thất bại' },
];

const GROUP_BY_STAGE = new Map(STAGES.map((stage) => [stage.key, stage.group]));
const COUNT_KEY: Record<OrderOutcomeGroup, keyof OrderOutcomeCounts> = {
  PAID: 'paidOrdersCount',
  CANCELLED: 'cancelledOrdersCount',
  FAILED: 'failedOrdersCount',
};

const PAID_STAGE_BY_STATUS: Record<string, OrderOutcomeStage> = {
  PENDING: 'PAID_AWAITING_CHECKIN',
  CONFIRMED: 'PAID_AWAITING_CHECKIN',
  CHECKED_IN: 'PAID_CHECKED_IN',
  COMPLETED: 'PAID_CHECKED_OUT',
  NO_SHOW: 'PAID_NOSHOW',
  CLOSED_NO_SHOW: 'PAID_NOSHOW',
};
const MONEY_RECEIVED_STATUSES = new Set([
  'PAID',
  'PAID_REQUIRES_REVIEW',
  'REFUND_PENDING',
  'REFUNDED',
]);

const time = (value: unknown): number | null => {
  if (!value) return null;
  const ms = new Date(value as string | Date).getTime();
  return Number.isNaN(ms) ? null : ms;
};
const known = (values: Array<number | null>) => values.filter((v): v is number => v !== null);
const earliest = (values: Array<number | null>) =>
  known(values).length > 0 ? Math.min(...known(values)) : null;
const latest = (values: Array<number | null>) =>
  known(values).length > 0 ? Math.max(...known(values)) : null;

const isFullyRefunded = (payment: Row) =>
  payment.status === 'REFUNDED' ||
  (Number(payment.amount || 0) > 0 && Number(payment.refundAmount || 0) >= Number(payment.amount));

/**
 * Xếp một đơn vào đúng một nhóm, kèm thời điểm dùng để chọn tháng:
 * - ĐÃ THANH TOÁN: đã trả tiền và chưa huỷ, kể cả đang ở hay đã trả phòng -> tính theo ngày THANH TOÁN.
 * - ĐÃ HUỶ: bị huỷ khi khách chưa trả đồng nào -> theo ngày HUỶ.
 * - THẤT BẠI: khách đã trả tiền rồi mới huỷ, dù tiền hoàn đã về hay chưa -> theo ngày HUỶ, nên tiền về
 *   tháng sau không làm đơn đổi nhóm hay đổi tháng; hết hạn hoặc lỗi thanh toán -> theo ngày hết hạn hoặc lỗi.
 * Trả về null khi đơn còn đang chờ thanh toán.
 */
export function classifyOrderOutcome(order: Row, payments: Row[]): OrderOutcome | null {
  const status = String(order.status || '').toUpperCase();
  if (status === 'PAYMENT_PENDING') return null;

  const createdAt = time(order.createdAt);
  const closedAt = time(order.cancelledAt) ?? time(order.rejectedAt);
  const outcome = (stage: OrderOutcomeStage, ...candidates: Array<number | null>): OrderOutcome => ({
    stage,
    at: new Date([...candidates, createdAt].find((ms) => ms !== null) as number),
    valueVnd: Math.max(0, Math.round(Number(order.estimatedTotal || 0))),
  });

  const received = payments.filter((p) => MONEY_RECEIVED_STATUSES.has(String(p.status)));
  // PAYMENT_REVIEW: tiền về sau khi đơn đã hết hạn, đơn không nhận được nữa và tiền được trả lại
  if (received.length > 0 && status !== 'PAYMENT_REVIEW') {
    if (received.every(isFullyRefunded)) {
      return outcome('FAILED_REFUNDED', closedAt, latest(received.map((p) => time(p.refundedAt))));
    }
    const kept = received.filter((p) => !isFullyRefunded(p) && p.status !== 'REFUND_PENDING');
    const paidStage = PAID_STAGE_BY_STATUS[status];
    if (paidStage && kept.length > 0) {
      const paidAt = kept.map((p) => time(p.paidAt) ?? time(p.payDate) ?? time(p.createdAt));
      return outcome(paidStage, earliest(paidAt));
    }
    return outcome('FAILED_AWAITING_REFUND', closedAt);
  }

  // Trạng thái đã thanh toán nhưng không có giao dịch nào thu được tiền: không đủ căn cứ để đếm
  if (PAID_STAGE_BY_STATUS[status]) return null;

  // Đơn quá hạn 2 giờ bị hệ thống tự đổi sang CANCELLED: đó là hết hạn thanh toán, không phải khách huỷ
  if (status === 'CANCELLED' && !Number(order.cancelledBySystem || 0)) {
    return outcome('CANCELLED_UNPAID', closedAt);
  }
  const lastAttempt = [...payments].sort(
    (a, b) => Number(b.attemptNo || 0) - Number(a.attemptNo || 0),
  )[0];
  return outcome(
    status === 'PAYMENT_FAILED' || lastAttempt?.status === 'FAILED'
      ? 'FAILED_PAYMENT_ERROR'
      : 'FAILED_PAYMENT_EXPIRED',
    latest(payments.map((p) => time(p.failedAt) ?? time(p.expiredAt))),
    closedAt,
  );
}

type OrderOutcomeWithSurcharge = OrderOutcome & { surchargeVnd: number };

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

/** Biểu đồ 6: số đơn đã thanh toán, đã huỷ và thất bại theo từng tháng. Chỉ Admin và Quản lý khách sạn được xem. */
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

    const months = Array.from({ length: TREND_MONTHS }, (_, i) => {
      const index = targetYear * 12 + (targetMonth - 1) - (TREND_MONTHS - 1 - i);
      return computeMonthBoundaries(Math.floor(index / 12), (index % 12) + 1);
    });
    const outcomes = await this.loadOrderOutcomes(
      hotelId,
      months[TREND_MONTHS - 1].monthEndExclusiveAt,
    );
    const stats = months.map((bounds) => this.summarizeMonth(outcomes, bounds));

    return {
      hotel: {
        id: hotelId,
        name: targetHotel.name,
        address: targetHotel.address,
        starRating: targetHotel.starRating,
        timezone: DEFAULT_HOTEL_TZ,
      },
      evaluatedAt: now.toISOString(),
      currentMonth: stats[TREND_MONTHS - 1],
      previousMonth: stats[TREND_MONTHS - 2],
      monthlyTrend: stats.map((m) => ({
        month: m.month,
        year: m.year,
        periodLabel: m.periodLabel,
        paidOrdersCount: m.paidOrdersCount,
        cancelledOrdersCount: m.cancelledOrdersCount,
        failedOrdersCount: m.failedOrdersCount,
      })),
    };
  }

  /** Mọi đơn tạo trước cuối tháng đang xem: đơn tạo tháng trước vẫn có thể được trả tiền hoặc huỷ trong tháng này. */
  private async loadOrderOutcomes(hotelId: string, createdBefore: Date): Promise<OrderOutcomeWithSurcharge[]> {
    const [orders, payments, surchargeByBooking] = (await Promise.all([
      this.dataSource.query(
        `SELECT
           b.id AS bookingId,
           b.status AS status,
           b.estimated_total AS estimatedTotal,
           b.created_at AS createdAt,
           b.cancelled_at AS cancelledAt,
           b.rejected_at AS rejectedAt,
           EXISTS (
             SELECT 1 FROM booking_status_logs l
             WHERE l.booking_id = b.id AND l.new_status = 'CANCELLED' AND l.actor_type = 'SYSTEM'
           ) AS cancelledBySystem
         FROM bookings b
         WHERE b.hotel_id = ? AND b.created_at < ?`,
        [hotelId, createdBefore],
      ),
      this.dataSource.query(
        `SELECT
           pt.booking_id AS bookingId,
           pt.status AS status,
           pt.attempt_no AS attemptNo,
           pt.amount AS amount,
           pt.refund_amount AS refundAmount,
           pt.paid_at AS paidAt,
           pt.pay_date AS payDate,
           pt.failed_at AS failedAt,
           pt.expired_at AS expiredAt,
           pt.refunded_at AS refundedAt,
           pt.created_at AS createdAt
         FROM payment_transactions pt
         INNER JOIN bookings b ON b.id = pt.booking_id
         WHERE b.hotel_id = ? AND b.created_at < ?`,
        [hotelId, createdBefore],
      ),
      loadPaidSurchargeByBooking(this.dataSource, hotelId),
    ])) as [Row[], Row[], Map<string, number>];

    const paymentsByOrder = new Map<string, Row[]>();
    for (const payment of payments) {
      const id = String(payment.bookingId);
      const list = paymentsByOrder.get(id);
      if (list) list.push(payment);
      else paymentsByOrder.set(id, [payment]);
    }
    return orders
      .map((order) => {
        const id = String(order.bookingId);
        const outcome = classifyOrderOutcome(order, paymentsByOrder.get(id) || []);
        return outcome && { ...outcome, surchargeVnd: surchargeByBooking.get(id) || 0 };
      })
      .filter((outcome): outcome is OrderOutcomeWithSurcharge => outcome !== null);
  }

  private summarizeMonth(
    outcomes: OrderOutcomeWithSurcharge[],
    bounds: ReturnType<typeof computeMonthBoundaries>,
  ): SingleMonthOrderOutcomeStats {
    const inMonth = outcomes.filter(
      ({ at }) => at >= bounds.monthStartAt && at < bounds.monthEndExclusiveAt,
    );
    const noOrders = (): OrderOutcomeCounts => ({
      paidOrdersCount: 0,
      cancelledOrdersCount: 0,
      failedOrdersCount: 0,
    });
    const total = noOrders();
    const byStage = new Map<OrderOutcomeStage, number>();
    const daily = new Map<string, DailyOrderOutcomePoint>();
    const pad2 = (v: number) => String(v).padStart(2, '0');
    for (let day = 1; day <= bounds.daysInMonth; day++) {
      const date = `${bounds.yearPrefix}-${pad2(day)}`;
      daily.set(date, { date, dayLabel: `${pad2(day)}/${pad2(bounds.month)}`, ...noOrders() });
    }

    let totalPaidValueVnd = 0;
    let totalSurchargeVnd = 0;
    for (const { stage, at, valueVnd, surchargeVnd } of inMonth) {
      const group = GROUP_BY_STAGE.get(stage)!;
      total[COUNT_KEY[group]] += 1;
      daily.get(toLocalHotelDate(at, DEFAULT_HOTEL_TZ))![COUNT_KEY[group]] += 1;
      byStage.set(stage, (byStage.get(stage) || 0) + 1);
      if (group === 'PAID') {
        totalPaidValueVnd += valueVnd + surchargeVnd;
        totalSurchargeVnd += surchargeVnd;
      }
    }
    const percent = (count: number) =>
      inMonth.length > 0 ? Number(((count / inMonth.length) * 100).toFixed(1)) : 0;

    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      totalOrdersCount: inMonth.length,
      ...total,
      paidPercentage: percent(total.paidOrdersCount),
      cancelledPercentage: percent(total.cancelledOrdersCount),
      failedPercentage: percent(total.failedOrdersCount),
      totalPaidValueVnd,
      surchargeVnd: totalSurchargeVnd,
      stages: STAGES.map((stage) => ({
        ...stage,
        ordersCount: byStage.get(stage.key) || 0,
        percentage: percent(byStage.get(stage.key) || 0),
      })),
      dailyTimeline: [...daily.values()],
    };
  }
}
