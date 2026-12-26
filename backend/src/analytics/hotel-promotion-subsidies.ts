import { DataSource } from 'typeorm';
import {
  affectsRoomCharge,
  affectsServiceCharge,
  toLocalHotelDate,
} from '../promotions/promotion-engine';
import { PromotionCampaign } from '../promotions/entities/promotion-campaign.entity';
import {
  cleanServiceDisplayName,
  collectCompensation,
  collectInStayUsage,
  collectPreBookedUsage,
  loadHotelPaidServiceCatalog,
  money,
  PAID_BOOKING_SQL,
  parseJsonSafe,
  Row,
} from './hotel-paid-service-lines';

/**
 * Tổng giá trị các chương trình giảm giá đã hỗ trợ khách trong tháng, gồm đúng 4 nguồn:
 * giảm trực tiếp trên hóa đơn (tiền phòng, dịch vụ) và bù vào số dư sau thanh toán (tiền phòng, dịch vụ).
 * Khách dùng số dư đã được bù KHÔNG phải một khoản giảm mới: tiền đó đã tính lúc bù.
 * Hóa đơn tính theo ngày khách mua, khoản bù tính theo ngày được cộng vào số dư.
 */

const HOTEL_TZ = 'Asia/Ho_Chi_Minh';
const UNKNOWN_CAMPAIGN = 'UNKNOWN';
const OTHER_SERVICE = 'OTHER';
const UNPUBLISHED_STATUSES = new Set([
  'DRAFT',
  'SUBMITTED',
  'REJECTED',
  'CANCELLED_BEFORE_START',
]);

export interface PromotionSubsidyAmounts {
  directRoomAmount: number;
  directServiceAmount: number;
  compensatedRoomAmount: number;
  compensatedServiceAmount: number;
  /** = 4 khoản trên cộng lại */
  totalAmount: number;
}

type AmountKey = Exclude<keyof PromotionSubsidyAmounts, 'totalAmount'>;

export type PromotionSubsidySourceKey =
  | 'DIRECT_ROOM'
  | 'DIRECT_SERVICE'
  | 'COMPENSATED_ROOM'
  | 'COMPENSATED_SERVICE';

export interface PromotionSubsidySource {
  key: PromotionSubsidySourceKey;
  label: string;
  amount: number;
  percentage: number;
  ordersCount: number;
  customersCount: number;
}

export interface PromotionSubsidyServiceRow {
  serviceId: string;
  serviceName: string;
  directServiceAmount: number;
  compensatedServiceAmount: number;
  totalAmount: number;
  percentage: number;
  ordersCount: number;
}

export type CampaignDiscountScopeCategory = 'ROOM_ONLY' | 'SERVICE_ONLY' | 'BOTH_ROOM_AND_SERVICE';

export interface PromotionSubsidyCampaignRow extends PromotionSubsidyAmounts {
  campaignId: string;
  code: string;
  name: string;
  status: string;
  /** null khi chương trình không còn trên hệ thống */
  scopeCategory: CampaignDiscountScopeCategory | null;
  discountSummaryText: string;
  startDate: string | null;
  endInclusiveDate: string | null;
  percentage: number;
  ordersCount: number;
}

export interface PromotionSubsidyDailyPoint extends PromotionSubsidyAmounts {
  date: string;
  dayLabel: string;
}

export interface MonthlyPromotionSubsidies extends PromotionSubsidyAmounts {
  /** Trong số tiền bù của tháng, khách đã dùng bao nhiêu; chỉ để xem, không cộng vào tổng */
  compensationUsedAmount: number;
  ordersCount: number;
  customersCount: number;
  /** Số chương trình có phát sinh tiền giảm hoặc tiền bù trong tháng */
  campaignsCount: number;
  sources: PromotionSubsidySource[];
  services: PromotionSubsidyServiceRow[];
  campaigns: PromotionSubsidyCampaignRow[];
  daily: PromotionSubsidyDailyPoint[];
}

interface SubsidyLine {
  source: AmountKey;
  amount: number;
  campaignId: string;
  bookingId: string;
  orderKey: string;
  at: Date;
  serviceId?: string;
  serviceName?: string;
}

interface MonthRange {
  hotelId: string;
  monthStartDate: string;
  monthEndInclusiveDate: string;
  daysInMonth: number;
  monthStartAt: Date;
  monthEndExclusiveAt: Date;
}

const SOURCES: Array<{ key: PromotionSubsidySourceKey; amountKey: AmountKey; label: string }> = [
  { key: 'DIRECT_ROOM', amountKey: 'directRoomAmount', label: 'Giảm trực tiếp tiền phòng' },
  { key: 'DIRECT_SERVICE', amountKey: 'directServiceAmount', label: 'Giảm trực tiếp dịch vụ' },
  {
    key: 'COMPENSATED_ROOM',
    amountKey: 'compensatedRoomAmount',
    label: 'Bù tiền phòng sau thanh toán',
  },
  {
    key: 'COMPENSATED_SERVICE',
    amountKey: 'compensatedServiceAmount',
    label: 'Bù dịch vụ sau thanh toán',
  },
];

const noAmounts = (): PromotionSubsidyAmounts => ({
  directRoomAmount: 0,
  directServiceAmount: 0,
  compensatedRoomAmount: 0,
  compensatedServiceAmount: 0,
  totalAmount: 0,
});

const addTo = (target: PromotionSubsidyAmounts, line: SubsidyLine) => {
  target[line.source] += line.amount;
  target.totalAmount += line.amount;
};

/** Giảm tiền phòng trên hóa đơn đặt trong tháng; vé đã hủy trong đơn nhiều phòng không còn được tính. */
async function collectDirectRoomDiscounts(db: DataSource, range: MonthRange): Promise<SubsidyLine[]> {
  const params = [range.hotelId, range.monthStartAt, range.monthEndExclusiveAt];
  const [quotes, tickets] = (await Promise.all([
    db.query(
      `SELECT
         q.booking_id AS bookingId,
         q.nightly_lines_json AS nightlyLinesJson,
         b.created_at AS createdAt
       FROM booking_price_quotes q
       INNER JOIN bookings b ON b.id = q.booking_id
       WHERE b.hotel_id = ?
         AND b.created_at >= ?
         AND b.created_at < ?
         AND ${PAID_BOOKING_SQL}
       ORDER BY q.confirmed_at DESC, q.id DESC`,
      params,
    ),
    db.query(
      `SELECT
         t.booking_id AS bookingId,
         t.ticket_status AS ticketStatus,
         t.room_discount_amount AS roomDiscountAmount
       FROM booking_order_tickets t
       INNER JOIN bookings b ON b.id = t.booking_id
       WHERE b.hotel_id = ?
         AND b.created_at >= ?
         AND b.created_at < ?`,
      params,
    ),
  ])) as [Row[], Row[]];

  const ticketsByBooking = new Map<string, Row[]>();
  for (const ticket of tickets) {
    const id = String(ticket.bookingId);
    ticketsByBooking.set(id, [...(ticketsByBooking.get(id) || []), ticket]);
  }
  const shareKept = (bookingId: string): number => {
    const all = ticketsByBooking.get(bookingId) || [];
    if (all.length === 0) return 1;
    const kept = all.filter((t) => t.ticketStatus !== 'CANCELLED');
    const sum = (list: Row[]) => list.reduce((acc, t) => acc + money(t.roomDiscountAmount), 0);
    return sum(all) > 0 ? sum(kept) / sum(all) : kept.length / all.length;
  };

  const lines: SubsidyLine[] = [];
  const seen = new Set<string>();
  for (const quote of quotes) {
    const bookingId = String(quote.bookingId);
    // Mỗi đơn chỉ lấy báo giá chốt mới nhất
    if (seen.has(bookingId)) continue;
    seen.add(bookingId);

    const byCampaign = new Map<string, number>();
    for (const night of parseJsonSafe<Row[]>(quote.nightlyLinesJson, []) || []) {
      // Ưu đãi dạng số dư dịch vụ không trừ vào giá phòng, nên chỉ lấy phần giá thật sự giảm
      const reduced =
        night?.baseSubtotal !== undefined && night?.payableSubtotal !== undefined
          ? money(Number(night.baseSubtotal) - Number(night.payableSubtotal))
          : money(night?.discountAmount);
      if (reduced === 0) continue;
      const campaignId = night.appliedCampaignId ? String(night.appliedCampaignId) : UNKNOWN_CAMPAIGN;
      byCampaign.set(campaignId, (byCampaign.get(campaignId) || 0) + reduced);
    }
    const kept = shareKept(bookingId);
    for (const [campaignId, amount] of byCampaign) {
      lines.push({
        source: 'directRoomAmount',
        amount: Math.round(amount * kept),
        campaignId,
        bookingId,
        orderKey: `BOOKING:${bookingId}`,
        at: new Date(quote.createdAt as string | Date),
      });
    }
  }
  return lines;
}

async function loadCustomerByBooking(
  db: DataSource,
  bookingIds: string[],
): Promise<Map<string, string>> {
  if (bookingIds.length === 0) return new Map();
  const rows: Row[] = await db.query(
    `SELECT id, user_id AS userId FROM bookings WHERE id IN (${bookingIds.map(() => '?').join(',')})`,
    bookingIds,
  );
  return new Map(rows.map((r) => [String(r.id), String(r.userId)]));
}

type CampaignInfo = Omit<
  PromotionSubsidyCampaignRow,
  keyof PromotionSubsidyAmounts | 'percentage' | 'ordersCount'
>;

async function loadCampaigns(db: DataSource, hotelId: string): Promise<CampaignInfo[]> {
  const rows: Row[] = await db.query(
    `SELECT
       id, code, name, status,
       charge_component_type AS chargeComponentType,
       discount_type AS discountType,
       discount_value AS discountValue,
       package_config_json AS packageConfigJson,
       stay_start_date AS startDate,
       stay_end_exclusive_date AS endExclusiveDate
     FROM promotion_campaigns
     WHERE hotel_id = ?
     ORDER BY stay_start_date ASC, id ASC`,
    [hotelId],
  );
  return rows.map((row) => {
    const packageConfig = parseJsonSafe<PromotionCampaign['packageConfig']>(
      row.packageConfigJson,
      null,
    );
    const discountType = String(row.discountType || 'FIXED_AMOUNT');
    const discountValue = Number(row.discountValue || 0);
    const campaign: Partial<PromotionCampaign> = {
      chargeComponentType: row.chargeComponentType as PromotionCampaign['chargeComponentType'],
      discountType: discountType as PromotionCampaign['discountType'],
      discountValue,
      packageConfig,
    };
    const onRoom = affectsRoomCharge(campaign);
    const onService = affectsServiceCharge(campaign);
    const describe = (type: string, value: number) =>
      type === 'PERCENT' ? `${value}%` : `${Math.round(value).toLocaleString('vi-VN')}đ`;
    const rules: string[] = [];
    if (onRoom) rules.push(`Phòng: -${describe(discountType, discountValue)}`);
    if (onService) {
      rules.push(
        `Dịch vụ: -${describe(
          String(packageConfig?.serviceDiscountType || discountType),
          Number(packageConfig?.serviceDiscountValue ?? discountValue),
        )}`,
      );
    }
    const endExclusive = new Date(`${row.endExclusiveDate}T00:00:00+07:00`);
    return {
      campaignId: String(row.id),
      code: String(row.code || `KM-${row.id}`),
      name: String(row.name || `Chương trình #${row.id}`),
      status: String(row.status || '').toUpperCase(),
      scopeCategory:
        onRoom && onService ? 'BOTH_ROOM_AND_SERVICE' : onService ? 'SERVICE_ONLY' : 'ROOM_ONLY',
      discountSummaryText: rules.join(' · '),
      startDate: String(row.startDate),
      endInclusiveDate: toLocalHotelDate(new Date(endExclusive.getTime() - 1), HOTEL_TZ),
    };
  });
}

export async function computeMonthlyPromotionSubsidies(
  db: DataSource,
  range: MonthRange,
): Promise<MonthlyPromotionSubsidies> {
  const { hotelId, monthStartAt, monthEndExclusiveAt } = range;
  const catalog = await loadHotelPaidServiceCatalog(db, hotelId);
  const month = [monthStartAt, monthEndExclusiveAt] as const;
  const [roomLines, preBooked, inStay, compensation, campaignInfos] = await Promise.all([
    collectDirectRoomDiscounts(db, range),
    collectPreBookedUsage(db, hotelId, catalog, ...month),
    collectInStayUsage(db, hotelId, catalog, ...month),
    collectCompensation(db, hotelId, ...month),
    loadCampaigns(db, hotelId),
  ]);

  const lines: SubsidyLine[] = [
    ...roomLines,
    ...[...preBooked, ...inStay].map((line) => ({
      source: 'directServiceAmount' as const,
      amount: line.discountVnd,
      campaignId: line.campaignId || UNKNOWN_CAMPAIGN,
      bookingId: line.bookingId,
      orderKey: line.orderKey,
      at: line.purchasedAt,
      serviceId: line.serviceId,
      serviceName: line.serviceName,
    })),
    ...compensation.map((line) => ({
      source:
        line.kind === 'ROOM'
          ? ('compensatedRoomAmount' as const)
          : ('compensatedServiceAmount' as const),
      amount: line.amountVnd,
      campaignId: line.campaignId || UNKNOWN_CAMPAIGN,
      bookingId: line.bookingId,
      orderKey: `BOOKING:${line.bookingId}`,
      at: line.grantedAt,
      ...(line.kind === 'SERVICE' && {
        serviceId: line.serviceId || OTHER_SERVICE,
        serviceName: line.serviceName || 'Dịch vụ khác',
      }),
    })),
  ].filter((line) => line.amount > 0);

  const customerByBooking = await loadCustomerByBooking(db, [
    ...new Set(lines.map((line) => line.bookingId)),
  ]);

  const total = noAmounts();
  const orders = new Set<string>();
  const customers = new Set<string>();
  const sourceStats = new Map(
    SOURCES.map(({ amountKey }) => [
      amountKey,
      { orders: new Set<string>(), customers: new Set<string>() },
    ]),
  );
  const services = new Map<string, PromotionSubsidyServiceRow & { orders: Set<string> }>();
  const campaigns = new Map(
    campaignInfos.map((info) => [
      info.campaignId,
      { info, amounts: noAmounts(), orders: new Set<string>() },
    ]),
  );
  const daily = new Map<string, PromotionSubsidyDailyPoint>();
  for (let day = 1; day <= range.daysInMonth; day++) {
    const dd = String(day).padStart(2, '0');
    const date = `${range.monthStartDate.slice(0, 7)}-${dd}`;
    daily.set(date, {
      date,
      dayLabel: `${dd}/${range.monthStartDate.slice(5, 7)}`,
      ...noAmounts(),
    });
  }

  for (const line of lines) {
    addTo(total, line);
    addTo(daily.get(toLocalHotelDate(line.at, HOTEL_TZ))!, line);

    const customer = customerByBooking.get(line.bookingId) || `BOOKING:${line.bookingId}`;
    const stats = sourceStats.get(line.source)!;
    orders.add(line.orderKey);
    customers.add(customer);
    stats.orders.add(line.orderKey);
    stats.customers.add(customer);

    // Chương trình đã bị xóa vẫn phải nằm trong tổng để số tiền từng chương trình cộng lại luôn khớp
    const campaignId = campaigns.has(line.campaignId) ? line.campaignId : UNKNOWN_CAMPAIGN;
    if (!campaigns.has(campaignId)) {
      campaigns.set(campaignId, {
        info: {
          campaignId,
          code: '—',
          name: 'Chương trình không còn trên hệ thống',
          status: 'UNKNOWN',
          scopeCategory: null,
          discountSummaryText: '',
          startDate: null,
          endInclusiveDate: null,
        },
        amounts: noAmounts(),
        orders: new Set<string>(),
      });
    }
    const campaign = campaigns.get(campaignId)!;
    addTo(campaign.amounts, line);
    campaign.orders.add(line.orderKey);

    if (line.serviceId) {
      let service = services.get(line.serviceId);
      if (!service) {
        service = {
          serviceId: line.serviceId,
          serviceName:
            catalog.get(line.serviceId)?.name || cleanServiceDisplayName(line.serviceName || ''),
          directServiceAmount: 0,
          compensatedServiceAmount: 0,
          totalAmount: 0,
          percentage: 0,
          ordersCount: 0,
          orders: new Set<string>(),
        };
        services.set(line.serviceId, service);
      }
      if (line.source === 'directServiceAmount') service.directServiceAmount += line.amount;
      else service.compensatedServiceAmount += line.amount;
      service.totalAmount += line.amount;
      service.orders.add(line.orderKey);
    }
  }

  const percentOfTotal = (amount: number) =>
    total.totalAmount > 0 ? Number(((amount / total.totalAmount) * 100).toFixed(1)) : 0;
  const isRunningThisMonth = (info: CampaignInfo) =>
    !UNPUBLISHED_STATUSES.has(info.status) &&
    info.startDate !== null &&
    info.endInclusiveDate !== null &&
    info.startDate <= range.monthEndInclusiveDate &&
    info.endInclusiveDate >= range.monthStartDate;

  return {
    ...total,
    compensationUsedAmount: compensation.reduce((sum, line) => sum + line.usedVnd, 0),
    ordersCount: orders.size,
    customersCount: customers.size,
    campaignsCount: [...campaigns.values()].filter((c) => c.amounts.totalAmount > 0).length,
    sources: SOURCES.map(({ key, amountKey, label }) => ({
      key,
      label,
      amount: total[amountKey],
      percentage: percentOfTotal(total[amountKey]),
      ordersCount: sourceStats.get(amountKey)!.orders.size,
      customersCount: sourceStats.get(amountKey)!.customers.size,
    })),
    services: [...services.values()]
      .map(({ orders: serviceOrders, ...service }) => ({
        ...service,
        percentage: percentOfTotal(service.totalAmount),
        ordersCount: serviceOrders.size,
      }))
      .sort((a, b) => b.totalAmount - a.totalAmount),
    campaigns: [...campaigns.values()]
      .filter(({ info, amounts }) => amounts.totalAmount > 0 || isRunningThisMonth(info))
      .map(({ info, amounts, orders: campaignOrders }) => ({
        ...info,
        ...amounts,
        percentage: percentOfTotal(amounts.totalAmount),
        ordersCount: campaignOrders.size,
      }))
      .sort((a, b) => b.totalAmount - a.totalAmount),
    daily: [...daily.values()],
  };
}
