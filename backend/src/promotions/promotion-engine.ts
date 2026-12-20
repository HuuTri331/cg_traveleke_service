import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { NightlyPriceLine } from './entities/booking-price-quote.entity';
import {
  BenefitKind,
  ChargeComponentType,
  PromotionCampaign,
  PromotionDiscountType,
  PromotionTargetScope,
} from './entities/promotion-campaign.entity';
import {
  doesDirectDiscountMatchRoomNight,
  doesDirectDiscountMatchServiceLine,
  isPaymentMomentInsideCampaignWindow,
  isPublishedCampaignAvailableForDirectQuote,
} from './pre-payment-direct-discount-policy';

export function toLocalHotelDate(input: Date | string, timeZone = 'Asia/Ho_Chi_Minh'): string {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    return input.trim();
  }
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) {
    throw new BadRequestException('Ngày nhận hoặc trả phòng không hợp lệ.');
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${day}`;
}

export function addDaysToDateStr(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map((n) => parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

/**
 * INV-P02: Enumerate stay nights in half-open interval [checkInLocalDate, checkOutLocalDate).
 * Checkout date is never counted as a stay night.
 */
export function enumerateStayNights(checkInLocalDate: string, checkOutLocalDate: string): string[] {
  if (checkOutLocalDate <= checkInLocalDate) {
    throw new BadRequestException('Ngày trả phòng phải sau ngày nhận phòng.');
  }
  const nights: string[] = [];
  let cursor = checkInLocalDate;
  while (cursor < checkOutLocalDate) {
    nights.push(cursor);
    cursor = addDaysToDateStr(cursor, 1);
    if (nights.length > 366) {
      throw new BadRequestException('Kỳ lưu trú vượt quá số đêm tối đa cho phép.');
    }
  }
  return nights;
}

function effectiveRoomTargets(c: Partial<PromotionCampaign>): { all: boolean; ids: Set<string> } {
  if (
    c.targetScope === PromotionTargetScope.ALL_ROOMS ||
    c.packageConfig?.roomSelectionMode === 'ALL_ROOMS'
  ) {
    return { all: true, ids: new Set() };
  }
  const roomIds = [
    ...(Array.isArray(c.targetRoomIds) ? c.targetRoomIds : []),
    ...(Array.isArray(c.packageConfig?.allocatedRoomIds) ? c.packageConfig!.allocatedRoomIds! : []),
  ].map(String);
  return { all: false, ids: new Set(roomIds) };
}

function effectiveServiceTargets(c: Partial<PromotionCampaign>): { all: boolean; ids: Set<string> } {
  if (c.targetScope === PromotionTargetScope.ALL_SERVICES) return { all: true, ids: new Set() };
  if (
    c.packageConfig?.serviceSelectionMode === 'ALL_ROOM_SERVICES' &&
    (!Array.isArray(c.targetServiceIds) || c.targetServiceIds.length === 0) &&
    (c.packageConfig?.roomSelectionMode === 'ALL_ROOMS' ||
      c.targetScope === PromotionTargetScope.ALL_ROOMS)
  ) {
    return { all: true, ids: new Set() };
  }
  const svcIds = (Array.isArray(c.targetServiceIds) ? c.targetServiceIds : []).map(String);
  return { all: false, ids: new Set(svcIds) };
}

export function affectsRoomCharge(c: Partial<PromotionCampaign>): boolean {
  if (c.packageConfig?.applyRoomDiscount !== undefined) {
    return Boolean(c.packageConfig.applyRoomDiscount) && Number(c.discountValue || 0) > 0;
  }
  if (c.chargeComponentType === ChargeComponentType.ROOM_NIGHT) return true;
  if (
    c.chargeComponentType === ChargeComponentType.PACKAGE_COMPONENT &&
    (Number(c.packageConfig?.roomPriceDiscountPercent || 0) > 0 || Number(c.discountValue || 0) > 0)
  ) {
    return true;
  }
  return false;
}

export function affectsServiceCharge(c: Partial<PromotionCampaign>): boolean {
  if (c.packageConfig?.applyServiceDiscount !== undefined) {
    const svcVal =
      c.packageConfig.serviceDiscountValue !== undefined
        ? Number(c.packageConfig.serviceDiscountValue)
        : Number(c.discountValue || 0);
    return Boolean(c.packageConfig.applyServiceDiscount) && svcVal > 0;
  }
  return c.chargeComponentType === ChargeComponentType.SERVICE_ITEM;
}

export const MAX_PROMOTION_DISCOUNT_PERCENT_EXCLUSIVE = 70;
export const MIN_CAMPAIGN_DURATION_MS = 24 * 60 * 60 * 1000; // Tối thiểu 1 ngày (24 giờ)

/**
 * Xác định xem tại thời điểm `atTime` (thời điểm khách gửi tạo đơn hàng),
 * chương trình giảm giá có đang còn trong thời hạn hiệu lực để áp dụng không.
 */
export function isCampaignBookableAt(
  campaign: Pick<
    Partial<PromotionCampaign>,
    'bookableStartAt' | 'bookableEndAt' | 'stayEndExclusiveDate' | 'hotelTimezone'
  >,
  atTime: Date = new Date(),
): boolean {
  if (campaign.bookableStartAt) {
    const bs = new Date(campaign.bookableStartAt);
    if (!Number.isNaN(bs.getTime()) && atTime.getTime() < bs.getTime()) {
      return false;
    }
  }
  if (campaign.bookableEndAt) {
    const be = new Date(campaign.bookableEndAt);
    if (!Number.isNaN(be.getTime()) && atTime.getTime() >= be.getTime()) {
      return false;
    }
    return true;
  }
  const endExcl = String(campaign.stayEndExclusiveDate || '').trim();
  if (endExcl) {
    const tz = campaign.hotelTimezone || 'Asia/Ho_Chi_Minh';
    const localAt = toLocalHotelDate(atTime, tz);
    if (localAt >= endExcl) {
      return false;
    }
  }
  return true;
}

/**
 * Kiểm tra xem đơn hàng được gửi tạo tại thời điểm `orderCreatedAt` có kịp trước thời điểm kết thúc
 * của chương trình giảm giá hay không (phục vụ bảo lưu ưu đãi khi khách thanh toán lại đơn hàng đó).
 */
export function wasOrderCreatedBeforeCampaignEnd(
  campaign: Pick<
    Partial<PromotionCampaign>,
    'bookableEndAt' | 'stayEndExclusiveDate' | 'hotelTimezone'
  >,
  orderCreatedAt: Date,
): boolean {
  if (Number.isNaN(orderCreatedAt.getTime())) return false;
  if (campaign.bookableEndAt) {
    const be = new Date(campaign.bookableEndAt);
    if (!Number.isNaN(be.getTime())) {
      return orderCreatedAt.getTime() < be.getTime();
    }
  }
  const endExcl = String(campaign.stayEndExclusiveDate || '').trim();
  if (endExcl) {
    const tz = campaign.hotelTimezone || 'Asia/Ho_Chi_Minh';
    const createdLocal = toLocalHotelDate(orderCreatedAt, tz);
    return createdLocal < endExcl;
  }
  return true;
}

/**
 * Xác định xem chương trình giảm giá đã đến hoặc qua thời điểm bắt đầu hiệu lực chưa.
 */
export function hasCampaignStarted(
  campaign: Pick<
    Partial<PromotionCampaign>,
    'stayStartDate' | 'chargeComponentType' | 'serviceStartHour' | 'bookableStartAt' | 'hotelTimezone' | 'packageConfig' | 'discountValue'
  >,
  now: Date = new Date(),
): boolean {
  if (campaign.bookableStartAt) {
    const bs = new Date(campaign.bookableStartAt);
    if (!Number.isNaN(bs.getTime()) && now.getTime() >= bs.getTime()) {
      return true;
    }
  }
  const startDate = String(campaign.stayStartDate || '').trim();
  if (!startDate) return false;

  const tz = campaign.hotelTimezone || 'Asia/Ho_Chi_Minh';
  const todayLocal = toLocalHotelDate(now, tz);

  if (todayLocal > startDate) return true;
  if (todayLocal < startDate) return false;

  // todayLocal === startDate: nếu chỉ giảm dịch vụ theo khung giờ bắt đầu > 0h trong ngày thì kiểm tra giờ hiện tại
  const isServiceOnlyWithStartHour =
    !affectsRoomCharge(campaign) &&
    affectsServiceCharge(campaign) &&
    campaign.serviceStartHour !== null &&
    campaign.serviceStartHour !== undefined &&
    Number(campaign.serviceStartHour) > 0;

  if (isServiceOnlyWithStartHour) {
    const hourParts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const h = parseInt(hourParts.find((p) => p.type === 'hour')?.value || '0', 10);
    const m = parseInt(hourParts.find((p) => p.type === 'minute')?.value || '0', 10);
    const currentDecimalHour = h + m / 60;
    return currentDecimalHour >= Number(campaign.serviceStartHour);
  }

  return true;
}

/**
 * Xác định xem chương trình giảm giá đã qua ngày kết thúc hiệu lực chưa.
 */
export function hasCampaignEnded(
  campaign: Pick<Partial<PromotionCampaign>, 'stayEndExclusiveDate' | 'bookableEndAt' | 'hotelTimezone'>,
  now: Date = new Date(),
): boolean {
  if (campaign.bookableEndAt) {
    const be = new Date(campaign.bookableEndAt);
    if (!Number.isNaN(be.getTime()) && now.getTime() >= be.getTime()) {
      return true;
    }
  }
  const endExcl = String(campaign.stayEndExclusiveDate || '').trim();
  if (!endExcl) return false;
  const tz = campaign.hotelTimezone || 'Asia/Ho_Chi_Minh';
  const todayLocal = toLocalHotelDate(now, tz);
  return todayLocal >= endExcl;
}

export interface CampaignConflictItem {
  conflictingCampaignId: string;
  conflictingCode: string;
  conflictingName: string;
  reason: string;
}

/**
 * Section 7 / INV-P05: Detect overlapping campaigns on the same charge component, target and time slice.
 */
export function detectCampaignConflicts(
  candidate: Partial<PromotionCampaign>,
  existingList: PromotionCampaign[],
): CampaignConflictItem[] {
  const conflicts: CampaignConflictItem[] = [];
  const startA = String(candidate.stayStartDate || '');
  const endA = String(candidate.stayEndExclusiveDate || '');

  for (const ex of existingList) {
    if (candidate.id && String(ex.id) === String(candidate.id)) continue;
    if (String(ex.hotelId) !== String(candidate.hotelId)) continue;
    if (!(startA < ex.stayEndExclusiveDate && endA > ex.stayStartDate)) continue;
    // PP-P1-10: COMBINABLE_INDEPENDENT only applies when at least one campaign is an INDEPENDENT_BENEFIT
    // that does not discount the same monetary charge component (never bypasses two ROOM_NIGHT or two SERVICE_ITEM campaigns).
    if (
      candidate.combinabilityPolicy === 'COMBINABLE_INDEPENDENT' &&
      ex.combinabilityPolicy === 'COMBINABLE_INDEPENDENT' &&
      (candidate.chargeComponentType === ChargeComponentType.INDEPENDENT_BENEFIT ||
        ex.chargeComponentType === ChargeComponentType.INDEPENDENT_BENEFIT) &&
      candidate.chargeComponentType !== ex.chargeComponentType
    ) {
      continue;
    }

    if (affectsRoomCharge(candidate) && affectsRoomCharge(ex)) {
      const tA = effectiveRoomTargets(candidate);
      const tB = effectiveRoomTargets(ex);
      const roomOverlap =
        tA.all || tB.all || [...tA.ids].some((id) => tB.ids.has(id));
      if (roomOverlap) {
        conflicts.push({
          conflictingCampaignId: String(ex.id),
          conflictingCode: ex.code,
          conflictingName: ex.name,
          reason: `Trùng dòng tiền phòng (ROOM_NIGHT) với chương trình "${ex.name}" (${ex.code}) trong khoảng [${ex.stayStartDate}, ${ex.stayEndExclusiveDate})`,
        });
      }
    }

    if (affectsServiceCharge(candidate) && affectsServiceCharge(ex)) {
      const sA = effectiveServiceTargets(candidate);
      const sB = effectiveServiceTargets(ex);
      const svcOverlap =
        sA.all || sB.all || [...sA.ids].some((id) => sB.ids.has(id));
      if (!svcOverlap) continue;

      const hStartA = candidate.serviceStartHour ?? 0;
      const hEndA = candidate.serviceEndHour ?? 24;
      const hStartB = ex.serviceStartHour ?? 0;
      const hEndB = ex.serviceEndHour ?? 24;
      // Half-open hour slice [startHour, endHour): [14,17) and [17,19) do NOT overlap (B16)
      if (hStartA < hEndB && hEndA > hStartB) {
        conflicts.push({
          conflictingCampaignId: String(ex.id),
          conflictingCode: ex.code,
          conflictingName: ex.name,
          reason: `Trùng dịch vụ và khung giờ [${hStartA}:00, ${hEndA}:00) với chương trình "${ex.name}" (${ex.code})`,
        });
      }
    }
  }
  return conflicts;
}

export function hasRemainingCampaignBudget(c: PromotionCampaign, requiredAmount = 1): boolean {
  if (c.maxRedemptions !== null && c.maxRedemptions !== undefined) {
    if (Number(c.redemptionsCount || 0) >= Number(c.maxRedemptions)) return false;
  }
  if (c.budgetTotal === null || c.budgetTotal === undefined) return true;
  const available =
    Number(c.budgetTotal) -
    Number(c.budgetReserved || 0) -
    Number(c.budgetConsumed || 0) +
    Number(c.budgetReversed || 0);
  return available >= requiredAmount && available > 0;
}

export function computeSingleRoomNightDiscount(
  baseRate: number,
  campaign: PromotionCampaign,
): number {
  const floor = Math.max(0, Number(campaign.floorPrice || 0));
  const maxPossibleReduction = Math.max(0, baseRate - floor);
  let rawDiscount = 0;

  if (campaign.discountType === PromotionDiscountType.PERCENT) {
    rawDiscount = Math.round((baseRate * Number(campaign.discountValue || 0)) / 100);
  } else if (
    campaign.discountType === PromotionDiscountType.FIXED_AMOUNT ||
    campaign.discountType === PromotionDiscountType.SERVICE_CREDIT
  ) {
    rawDiscount = Math.round(Number(campaign.discountValue || 0));
  } else if (campaign.discountType === PromotionDiscountType.PACKAGE_FIXED) {
    const pct = Number(campaign.packageConfig?.roomPriceDiscountPercent || 0);
    rawDiscount = pct > 0 ? Math.round((baseRate * pct) / 100) : Math.round(Number(campaign.discountValue || 0));
  }

  if (campaign.maxDiscountPerNight !== null && campaign.maxDiscountPerNight !== undefined) {
    rawDiscount = Math.min(rawDiscount, Math.round(Number(campaign.maxDiscountPerNight)));
  }

  return Math.max(0, Math.min(rawDiscount, maxPossibleReduction));
}

export function computeNightlyQuote(params: {
  hotelId: string;
  roomId: string;
  baseRatePerNight: number;
  roomQuantity: number;
  totalGuests: number;
  checkInAt: Date | string;
  checkOutAt: Date | string;
  hotelTimezone?: string;
  activeCampaigns: PromotionCampaign[];
  forExistingBooking?: boolean;
  sharedCampaignUsedTotals?: Map<string, number>;
  orderCreatedAt?: Date | string;
}) {
  const tz = params.hotelTimezone || 'Asia/Ho_Chi_Minh';
  const checkInLocalDate = toLocalHotelDate(params.checkInAt, tz);
  const checkOutLocalDate = toLocalHotelDate(params.checkOutAt, tz);
  const nights = enumerateStayNights(checkInLocalDate, checkOutLocalDate);
  const qty = Math.max(1, Number(params.roomQuantity || 1));
  const guests = Math.max(1, Number(params.totalGuests || 1));
  const baseRate = Math.round(Number(params.baseRatePerNight));
  const baseTotal = baseRate * qty * nights.length;
  const orderMoment = params.orderCreatedAt ? new Date(params.orderCreatedAt) : null;

  const eligibleCampaigns = params.activeCampaigns.filter((c) => {
    if (String(c.hotelId) !== String(params.hotelId)) return false;
    if (c.status !== 'ACTIVE') return false;
    if (
      orderMoment &&
      !Number.isNaN(orderMoment.getTime()) &&
      !isPublishedCampaignAvailableForDirectQuote(c, orderMoment)
    ) {
      return false;
    }
    if (!orderMoment && c.bookableEndAt && !isPublishedCampaignAvailableForDirectQuote(c, new Date())) {
      return false;
    }
    if (params.forExistingBooking && !c.existingBookingsEligible) return false;
    if (nights.length < Number(c.minNights || 1)) return false;
    if (qty < Number(c.minRooms || 1)) return false;
    if (guests < Number(c.minGuests || 1)) return false;
    if (baseTotal < Number(c.minOrderAmount || 0)) return false;
    const hasQuotas = (c.packageConfig?.includedQuotas || []).some((q) => Number(q.quantity || 0) > 0);
    if (
      !affectsRoomCharge(c) &&
      c.discountType !== PromotionDiscountType.SERVICE_CREDIT &&
      c.benefitKind !== 'INCLUDED_QUOTA' &&
      !hasQuotas
    ) {
      return false;
    }
    const t = effectiveRoomTargets(c);
    if (!t.all && !t.ids.has(String(params.roomId))) return false;
    return hasRemainingCampaignBudget(c, 0);
  });

  // PP-P1-05: Share campaignUsedTotals across multi-room lines when provided
  const campaignUsedTotals = params.sharedCampaignUsedTotals || new Map<string, number>();
  const lineCampaignTotals = new Map<string, number>();
  const nightlyLines: NightlyPriceLine[] = [];

  for (const nightDate of nights) {
    const baseSubtotal = baseRate * qty;
    let chosen: PromotionCampaign | null = null;
    let bestDiscount = 0;

    for (const c of eligibleCampaigns) {
      if (
        !doesDirectDiscountMatchRoomNight({
          campaign: c,
          nightDate,
          orderMoment: params.forExistingBooking ? null : orderMoment,
        })
      ) {
        continue;
      }
      const perRoomDisc = computeSingleRoomNightDiscount(baseRate, c);
      let nightDisc = perRoomDisc * qty;

      const alreadyUsed = campaignUsedTotals.get(String(c.id)) || 0;
      if (c.maxDiscountPerBooking !== null && c.maxDiscountPerBooking !== undefined) {
        const remainingCap = Math.max(0, Math.round(Number(c.maxDiscountPerBooking)) - alreadyUsed);
        nightDisc = Math.min(nightDisc, remainingCap);
      }
      if (c.budgetTotal !== null && c.budgetTotal !== undefined) {
        const availBudget =
          Math.round(Number(c.budgetTotal)) -
          Math.round(Number(c.budgetReserved || 0)) -
          Math.round(Number(c.budgetConsumed || 0)) +
          Math.round(Number(c.budgetReversed || 0)) -
          alreadyUsed;
        nightDisc = Math.min(nightDisc, Math.max(0, availBudget));
      }

      if (nightDisc > bestDiscount) {
        bestDiscount = nightDisc;
        chosen = c;
      }
    }

    if (chosen && bestDiscount > 0) {
      campaignUsedTotals.set(
        String(chosen.id),
        (campaignUsedTotals.get(String(chosen.id)) || 0) + bestDiscount,
      );
      lineCampaignTotals.set(
        String(chosen.id),
        (lineCampaignTotals.get(String(chosen.id)) || 0) + bestDiscount,
      );
    }

    const discountOnRoom =
      chosen && chosen.benefitKind === 'ROOM_PRICE_ADJUSTMENT' ? bestDiscount : 0;
    nightlyLines.push({
      nightDate,
      roomId: String(params.roomId),
      quantity: qty,
      baseRatePerRoom: baseRate,
      baseSubtotal,
      appliedCampaignId: chosen ? String(chosen.id) : null,
      appliedCampaignCode: chosen ? chosen.code : null,
      appliedCampaignVersion: chosen ? chosen.version : null,
      discountAmount: bestDiscount,
      payableSubtotal: Math.max(0, baseSubtotal - discountOnRoom),
    });
  }

  // PP-P1-06 / B40 / PIT-17: Include quota-only package campaigns that match the stay or payment window even when monetary discount is 0
  for (const c of eligibleCampaigns) {
    const hasQuotas = (c.packageConfig?.includedQuotas || []).some((q) => Number(q.quantity || 0) > 0);
    if (
      hasQuotas &&
      !lineCampaignTotals.has(String(c.id)) &&
      (nights.some((nd) => nd >= c.stayStartDate && nd < c.stayEndExclusiveDate) ||
        (!params.forExistingBooking && isPaymentMomentInsideCampaignWindow(c, orderMoment)))
    ) {
      lineCampaignTotals.set(String(c.id), 0);
    }
  }

  const discountTotal = nightlyLines.reduce((sum, l) => sum + l.discountAmount, 0);
  const payableTotal = nightlyLines.reduce((sum, l) => sum + l.payableSubtotal, 0);
  const monetaryDiscountTotal = Math.max(0, baseTotal - payableTotal);
  const noncashBenefitValue = Math.max(0, discountTotal - monetaryDiscountTotal);
  const appliedCampaigns = [...lineCampaignTotals.entries()].map(([cid, amount]) => {
    const camp = eligibleCampaigns.find((c) => String(c.id) === cid)!;
    return {
      campaignId: cid,
      code: camp.code,
      name: camp.name,
      version: camp.version,
      benefitKind: camp.benefitKind,
      discountAmount: amount,
      includedQuotas: camp.packageConfig?.includedQuotas || [],
    };
  });

  const priceHash = createHash('sha256')
    .update(
      JSON.stringify({
        hotelId: params.hotelId,
        roomId: params.roomId,
        qty,
        checkInLocalDate,
        checkOutLocalDate,
        baseTotal,
        discountTotal,
        payableTotal,
        nightlyLines,
      }),
    )
    .digest('hex');

  return {
    checkInLocalDate,
    checkOutLocalDate,
    nightsCount: nights.length,
    baseTotal,
    discountTotal,
    monetaryDiscountTotal,
    noncashBenefitValue,
    payableTotal,
    priceHash,
    nightlyLines,
    appliedCampaigns,
  };
}

/**
 * PP-P1-02 / PIT-16: Computes time-sliced service item discount (e.g. Spa 14:00-17:00 20% off).
 */
export function computeServiceItemPricing(params: {
  hotelId: string;
  roomId?: string;
  serviceId: string;
  baseUnitPrice: number;
  quantity: number;
  usageAt: Date | string;
  hotelTimezone?: string;
  activeCampaigns: PromotionCampaign[];
  orderCreatedAt?: Date | string;
  stayNights?: string[];
  isPreBookingInvoice?: boolean;
}) {
  const tz = params.hotelTimezone || 'Asia/Ho_Chi_Minh';
  const usageDate = toLocalHotelDate(params.usageAt, tz);
  const dt = new Date(params.usageAt);
  const hourParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(dt);
  const h = parseInt(hourParts.find((p) => p.type === 'hour')?.value || '0', 10);
  const m = parseInt(hourParts.find((p) => p.type === 'minute')?.value || '0', 10);
  const usageDecimalHour = h + m / 60;

  const qty = Math.max(1, Number(params.quantity || 1));
  const baseUnit = Math.max(0, Math.round(Number(params.baseUnitPrice || 0)));
  if (baseUnit <= 0) {
    return {
      grossTotal: 0,
      discountAmount: 0,
      netTotal: 0,
      appliedCampaign: null,
    };
  }
  const grossTotal = baseUnit * qty;
  const orderMoment = params.orderCreatedAt ? new Date(params.orderCreatedAt) : null;

  let bestDiscount = 0;
  let chosenCampaign: PromotionCampaign | null = null;

  for (const c of params.activeCampaigns) {
    if (String(c.hotelId) !== String(params.hotelId) || c.status !== 'ACTIVE') continue;
    if (!affectsServiceCharge(c)) continue;
    if (
      orderMoment &&
      !Number.isNaN(orderMoment.getTime()) &&
      !isPublishedCampaignAvailableForDirectQuote(c, orderMoment)
    ) {
      continue;
    }
    if (
      !orderMoment &&
      c.bookableEndAt &&
      !Number.isNaN(dt.getTime()) &&
      !isPublishedCampaignAvailableForDirectQuote(c, dt)
    ) {
      continue;
    }
    if (
      !doesDirectDiscountMatchServiceLine({
        campaign: c,
        usageDate,
        usageDecimalHour,
        orderMoment,
        stayNights: params.stayNights,
        isPreBookingInvoice: params.isPreBookingInvoice,
      })
    ) {
      continue;
    }
    // Bất kỳ loại dịch vụ nào đang được giảm giá thì mọi phòng trong khách sạn có cộng thêm dịch vụ này đều được tính giảm giá
    const sTargets = effectiveServiceTargets(c);
    if (!sTargets.all && !sTargets.ids.has(String(params.serviceId))) continue;

    if (!params.isPreBookingInvoice) {
      const startH = c.serviceStartHour ?? 0;
      const endH = c.serviceEndHour ?? 24;
      if (!(usageDecimalHour >= startH && usageDecimalHour < endH)) continue;
    }
    if (Number(c.minOrderAmount || 0) > 0 && grossTotal < Number(c.minOrderAmount || 0)) continue;
    if (!hasRemainingCampaignBudget(c, 1)) continue;

    const svcDiscountType = c.packageConfig?.applyServiceDiscount
      ? c.packageConfig.serviceDiscountType || c.discountType
      : c.discountType;
    const svcDiscountValue =
      c.packageConfig?.applyServiceDiscount && c.packageConfig.serviceDiscountValue !== undefined
        ? Number(c.packageConfig.serviceDiscountValue || 0)
        : Number(c.discountValue || 0);

    let disc = 0;
    if (svcDiscountType === PromotionDiscountType.PERCENT) {
      disc = Math.round((grossTotal * svcDiscountValue) / 100);
    } else {
      disc = Math.round(svcDiscountValue * qty);
    }
    if (c.maxDiscountPerBooking !== null && c.maxDiscountPerBooking !== undefined && Number(c.maxDiscountPerBooking) > 0) {
      disc = Math.min(disc, Math.round(Number(c.maxDiscountPerBooking)));
    }
    const maxReduction = Math.max(0, grossTotal - Math.round(Number(c.floorPrice || 0)) * qty);
    disc = Math.max(0, Math.min(disc, maxReduction));
    if (disc > bestDiscount) {
      bestDiscount = disc;
      chosenCampaign = c;
    }
  }

  return {
    grossTotal,
    discountAmount: bestDiscount,
    netTotal: Math.max(0, grossTotal - bestDiscount),
    appliedCampaign: chosenCampaign,
  };
}

export interface GuestCapacityValidationResult {
  adultsCount: number;
  childrenCount: number;
  totalGuests: number;
  hasChildren: boolean;
  maxAdultsTotal: number | null;
  maxChildrenExtra: number | null;
}

/**
 * Kiểm tra đầy đủ số lượng người lớn, trẻ em đi kèm và tổng sức chứa của hạng phòng * số lượng phòng.
 */
export function validateRoomGuestCapacity(params: {
  room: {
    id: string | number;
    name?: string | null;
    maxAdults?: number | null;
    maxChildren?: number | null;
  };
  roomCount: number;
  totalGuests?: number;
  adultsCount?: number;
  childrenCount?: number;
}): GuestCapacityValidationResult {
  const qty = Math.max(1, Math.floor(Number(params.roomCount || 1)));
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new BadRequestException('Số lượng phòng đặt phải từ 1 phòng trở lên.');
  }

  let adults: number;
  let children: number;

  if (params.adultsCount !== undefined || params.childrenCount !== undefined) {
    children = Math.floor(Number(params.childrenCount ?? 0));
    if (!Number.isFinite(children) || children < 0) {
      throw new BadRequestException('Số lượng trẻ em đi kèm không hợp lệ.');
    }
    if (params.adultsCount !== undefined) {
      adults = Math.floor(Number(params.adultsCount));
    } else {
      adults = Math.floor(Number(params.totalGuests ?? 1)) - children;
    }
    if (!Number.isFinite(adults) || adults < 1) {
      throw new BadRequestException(
        'Đơn đặt phòng bắt buộc phải có ít nhất 1 người lớn (từ đủ 18 tuổi) đi kèm để làm thủ tục nhận phòng.',
      );
    }
  } else {
    adults = Math.floor(Number(params.totalGuests ?? 1));
    if (!Number.isFinite(adults) || adults < 1) {
      throw new BadRequestException('Tổng số khách lưu trú phải từ 1 người trở lên.');
    }
    children = 0;
  }

  const resolvedTotalGuests = adults + children;
  const hasCapacitySpec =
    params.room.maxAdults !== undefined &&
    params.room.maxAdults !== null &&
    Number(params.room.maxAdults) > 0;

  let maxAdultsTotal: number | null = null;
  let maxChildrenExtra: number | null = null;

  if (hasCapacitySpec) {
    maxAdultsTotal = Number(params.room.maxAdults) * qty;
    maxChildrenExtra = Math.max(0, Number(params.room.maxChildren ?? 0)) * qty;
    const maxCombined = maxAdultsTotal + maxChildrenExtra;
    const roomLabel = params.room.name || `#${params.room.id}`;

    if (adults > maxAdultsTotal) {
      throw new BadRequestException(
        `Vượt sức chứa người lớn: ${qty} phòng "${roomLabel}" tối đa ${maxAdultsTotal} người lớn (bạn đang chọn ${adults} người lớn). Vui lòng tăng số phòng hoặc chọn hạng phòng lớn hơn.`,
      );
    }
    if (resolvedTotalGuests > maxCombined) {
      throw new BadRequestException(
        `Vượt sức chứa lưu trú: ${qty} phòng "${roomLabel}" nhận tối đa ${maxAdultsTotal} người lớn và ${maxChildrenExtra} trẻ em (tổng tối đa ${maxCombined} khách, hiện chọn ${adults} người lớn + ${children} trẻ em). Vui lòng đặt thêm phòng.`,
      );
    }
  }

  return {
    adultsCount: adults,
    childrenCount: children,
    totalGuests: resolvedTotalGuests,
    hasChildren: children > 0,
    maxAdultsTotal,
    maxChildrenExtra,
  };
}

export interface ServiceCatalogRecord {
  id: string | number;
  hotelId?: string | number | null;
  roomTypeId?: string | number | null;
  name: string;
  unit?: string | null;
  basePrice: number | string;
  isComplimentary?: boolean;
  serviceType?: string;
  maxQuantity?: number | null;
  status?: string;
  category?: { name?: string | null } | null;
}

export interface BundledServiceInvoiceLine {
  serviceId: string;
  serviceName: string;
  categoryName: string | null;
  unit: string;
  serviceType: string;
  isComplimentary: boolean;
  quantity: number;
  baseUnitPrice: number;
  grossTotal: number;
  discountAmount: number;
  netTotal: number;
  appliedCampaignId: string | null;
  appliedCampaignCode: string | null;
  appliedCampaignName: string | null;
  appliedCampaignVersion: number | null;
}

function normalizeCheckoutServiceUsageAt(checkInAt: Date | string): Date {
  if (typeof checkInAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(checkInAt.trim())) {
    return new Date(`${checkInAt.trim()}T14:00:00+07:00`);
  }
  const dt = new Date(checkInAt);
  if (Number.isNaN(dt.getTime())) {
    throw new BadRequestException('Thời điểm nhận phòng không hợp lệ.');
  }
  return dt;
}

/**
 * Tính toán trọn gói hóa đơn trước thanh toán:
 * - Tiền phòng từng đêm + Khuyến mãi khách sạn (ROOM_NIGHT / PACKAGE_COMPONENT / SERVICE_CREDIT / INCLUDED_QUOTA)
 * - Dịch vụ đi kèm khách chọn + Khuyến mãi dịch vụ (SERVICE_ITEM)
 * - Băm toàn vẹn priceHash đảm bảo đồng bộ tuyệt đối giữa Quote và Checkout Session.
 */
export function computeBundledInvoiceQuote(params: {
  hotelId: string;
  roomId: string;
  baseRatePerNight: number;
  roomQuantity: number;
  adultsCount: number;
  childrenCount: number;
  totalGuests: number;
  checkInAt: Date | string;
  checkOutAt: Date | string;
  hotelTimezone?: string;
  activeCampaigns: PromotionCampaign[];
  selectedServices?: Array<{ serviceId: string; quantity: number }>;
  serviceCatalog?: Map<string, ServiceCatalogRecord>;
  orderCreatedAt?: Date | string;
}) {
  const roomQuote = computeNightlyQuote({
    hotelId: params.hotelId,
    roomId: params.roomId,
    baseRatePerNight: params.baseRatePerNight,
    roomQuantity: params.roomQuantity,
    totalGuests: params.totalGuests,
    checkInAt: params.checkInAt,
    checkOutAt: params.checkOutAt,
    hotelTimezone: params.hotelTimezone,
    activeCampaigns: params.activeCampaigns,
    orderCreatedAt: params.orderCreatedAt,
  });

  // Gom nhóm & chuẩn hóa danh sách dịch vụ đi kèm theo thứ tự ID tăng dần để hash ổn định
  const aggregatedServices = new Map<string, number>();
  for (const item of params.selectedServices || []) {
    const sid = String(item?.serviceId || '').trim();
    if (!sid) continue;
    const q = Math.floor(Number(item?.quantity || 0));
    if (!Number.isFinite(q) || q <= 0) {
      throw new BadRequestException(`Số lượng dịch vụ đi kèm (#${sid}) phải lớn hơn 0.`);
    }
    aggregatedServices.set(sid, (aggregatedServices.get(sid) || 0) + q);
  }

  const sortedServiceEntries = [...aggregatedServices.entries()].sort((a, b) =>
    a[0].localeCompare(b[0], 'en', { numeric: true }),
  );

  const serviceLines: BundledServiceInvoiceLine[] = [];
  const serviceCampaignTotals = new Map<
    string,
    { campaign: PromotionCampaign; discountAmount: number }
  >();
  const usageAt = normalizeCheckoutServiceUsageAt(params.checkInAt);

  for (const [serviceId, quantity] of sortedServiceEntries) {
    const svc = params.serviceCatalog?.get(serviceId);
    if (!svc) {
      throw new NotFoundException(`Không tìm thấy dịch vụ đi kèm #${serviceId} tại khách sạn.`);
    }
    if (svc.status && svc.status !== 'ACTIVE') {
      throw new BadRequestException(`Dịch vụ "${svc.name}" hiện đang tạm ngưng phục vụ.`);
    }
    if (svc.hotelId !== null && svc.hotelId !== undefined && String(svc.hotelId) !== String(params.hotelId)) {
      throw new ForbiddenException(
        `CROSS_HOTEL_SERVICE_FORBIDDEN: Dịch vụ "${svc.name}" không thuộc khách sạn đã chọn.`,
      );
    }
    if (
      svc.roomTypeId !== null &&
      svc.roomTypeId !== undefined &&
      String(svc.roomTypeId) !== String(params.roomId)
    ) {
      throw new BadRequestException(
        `Dịch vụ "${svc.name}" không áp dụng cho hạng phòng đã chọn.`,
      );
    }
    const maxAllowed =
      svc.maxQuantity !== null && svc.maxQuantity !== undefined && Number(svc.maxQuantity) > 0
        ? Number(svc.maxQuantity) * Math.max(1, Number(params.roomQuantity || 1))
        : 50;
    if (quantity > maxAllowed) {
      throw new BadRequestException(
        `Dịch vụ "${svc.name}" chỉ cho phép đặt tối đa ${maxAllowed} ${svc.unit || 'suất'}.`,
      );
    }

    const isFreeService =
      Boolean(svc.isComplimentary) ||
      svc.serviceType === 'INCLUDED' ||
      svc.serviceType === 'OPERATIONAL';
    const baseUnitPrice = isFreeService ? 0 : Math.max(0, Math.round(Number(svc.basePrice || 0)));

    const priced = computeServiceItemPricing({
      hotelId: params.hotelId,
      roomId: String(params.roomId),
      serviceId: String(svc.id),
      baseUnitPrice,
      quantity,
      usageAt,
      hotelTimezone: params.hotelTimezone,
      activeCampaigns: params.activeCampaigns,
      orderCreatedAt: params.orderCreatedAt,
      stayNights: roomQuote.nightlyLines.map((l) => l.nightDate),
      isPreBookingInvoice: true,
    });

    if (priced.appliedCampaign && priced.discountAmount > 0) {
      const cid = String(priced.appliedCampaign.id);
      const prev = serviceCampaignTotals.get(cid);
      serviceCampaignTotals.set(cid, {
        campaign: priced.appliedCampaign,
        discountAmount: (prev?.discountAmount || 0) + priced.discountAmount,
      });
    }

    serviceLines.push({
      serviceId: String(svc.id),
      serviceName: svc.name,
      categoryName: svc.category?.name || null,
      unit: svc.unit || 'lần',
      serviceType: svc.serviceType || 'ADD_ON',
      isComplimentary: isFreeService,
      quantity,
      baseUnitPrice,
      grossTotal: priced.grossTotal,
      discountAmount: priced.discountAmount,
      netTotal: priced.netTotal,
      appliedCampaignId: priced.appliedCampaign ? String(priced.appliedCampaign.id) : null,
      appliedCampaignCode: priced.appliedCampaign ? priced.appliedCampaign.code : null,
      appliedCampaignName: priced.appliedCampaign ? priced.appliedCampaign.name : null,
      appliedCampaignVersion: priced.appliedCampaign ? priced.appliedCampaign.version : null,
    });
  }

  const servicesGrossTotal = serviceLines.reduce((sum, l) => sum + l.grossTotal, 0);
  const servicesDiscountTotal = serviceLines.reduce((sum, l) => sum + l.discountAmount, 0);
  const servicesNetTotal = serviceLines.reduce((sum, l) => sum + l.netTotal, 0);

  const combinedAppliedCampaigns: Array<{
    campaignId: string;
    code: string;
    name: string;
    version: number;
    benefitKind: string;
    chargeComponentType?: string;
    discountAmount: number;
    includedQuotas?: Array<{ serviceCode: string; serviceName: string; quantity: number }>;
  }> = roomQuote.appliedCampaigns.map((ac) => ({
    ...ac,
    chargeComponentType: 'ROOM_NIGHT',
  }));

  for (const [cid, entry] of serviceCampaignTotals.entries()) {
    const existingIdx = combinedAppliedCampaigns.findIndex((c) => c.campaignId === cid);
    if (existingIdx >= 0) {
      combinedAppliedCampaigns[existingIdx].discountAmount += entry.discountAmount;
    } else {
      combinedAppliedCampaigns.push({
        campaignId: cid,
        code: entry.campaign.code,
        name: entry.campaign.name,
        version: entry.campaign.version,
        benefitKind: entry.campaign.benefitKind || BenefitKind.ROOM_PRICE_ADJUSTMENT,
        chargeComponentType: ChargeComponentType.SERVICE_ITEM,
        discountAmount: entry.discountAmount,
        includedQuotas: [],
      });
    }
  }

  const baseTotal = roomQuote.baseTotal + servicesGrossTotal;
  const discountTotal = roomQuote.discountTotal + servicesDiscountTotal;
  const monetaryDiscountTotal = roomQuote.monetaryDiscountTotal + servicesDiscountTotal;
  const noncashBenefitValue = roomQuote.noncashBenefitValue;
  const payableTotal = roomQuote.payableTotal + servicesNetTotal;

  // Giữ tương thích ngược 100% mã băm nếu không có dịch vụ cộng thêm và không có trẻ em
  const priceHash =
    serviceLines.length === 0 && params.childrenCount === 0
      ? roomQuote.priceHash
      : createHash('sha256')
          .update(
            JSON.stringify({
              roomPriceHash: roomQuote.priceHash,
              adultsCount: params.adultsCount,
              childrenCount: params.childrenCount,
              serviceLines: serviceLines.map((l) => ({
                serviceId: l.serviceId,
                quantity: l.quantity,
                grossTotal: l.grossTotal,
                discountAmount: l.discountAmount,
                netTotal: l.netTotal,
                appliedCampaignId: l.appliedCampaignId,
                appliedCampaignVersion: l.appliedCampaignVersion,
              })),
              payableTotal,
            }),
          )
          .digest('hex');

  return {
    checkInLocalDate: roomQuote.checkInLocalDate,
    checkOutLocalDate: roomQuote.checkOutLocalDate,
    nightsCount: roomQuote.nightsCount,
    adultsCount: params.adultsCount,
    childrenCount: params.childrenCount,
    hasChildren: params.childrenCount > 0,
    totalGuests: params.totalGuests,
    roomBaseTotal: roomQuote.baseTotal,
    roomDiscountTotal: roomQuote.discountTotal,
    roomMonetaryDiscountTotal: roomQuote.monetaryDiscountTotal,
    roomNoncashBenefitValue: roomQuote.noncashBenefitValue,
    roomPayableTotal: roomQuote.payableTotal,
    servicesGrossTotal,
    servicesDiscountTotal,
    servicesNetTotal,
    serviceLines,
    baseTotal,
    discountTotal,
    monetaryDiscountTotal,
    noncashBenefitValue,
    payableTotal,
    priceHash,
    nightlyLines: roomQuote.nightlyLines,
    appliedCampaigns: combinedAppliedCampaigns,
  };
}
