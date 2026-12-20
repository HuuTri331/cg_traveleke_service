import {
  ChargeComponentType,
  PromotionCampaign,
  PromotionCampaignStatus,
  PromotionTargetScope,
} from './entities/promotion-campaign.entity';
import {
  affectsRoomCharge,
  computeSingleRoomNightDiscount,
  hasRemainingCampaignBudget,
} from './promotion-engine';

export interface RentedRoomCompensationUnit {
  unitKey: string;
  ticketId: string | null;
  ticketCode: string | null;
  roomTypeId: string;
  roomTypeName: string;
  quantity: number;
  baseRatePerNight: number;
}

export interface RoomNightSupportNightDetail {
  nightDate: string;
  baseNightAmount: number;
  campaignFullNightDiscount: number;
  alreadyEnjoyedDiscount: number;
  supplementarySupportAmount: number;
}

export interface PostPaymentRoomNightSupportLine {
  flowKind: 'ROOM_NIGHT_RENTAL';
  unitKey: string;
  ticketId: string | null;
  ticketCode: string | null;
  roomTypeId: string;
  roomTypeName: string;
  quantity: number;
  baseRatePerNight: number;
  perNightSupportAmount: number;
  campaignId: string;
  campaignCode: string;
  campaignName: string;
  campaignVersion: number;
  discountType: string;
  discountValue: number;
  overlappingNightsCount: number;
  overlappingNights: RoomNightSupportNightDetail[];
  supplementarySupportAmount: number;
}

export function isStrictlyRoomNightRentalCampaign(c: PromotionCampaign): boolean {
  if (c.packageConfig?.promotionKind === 'ROOM_SERVICE') return false;
  if (c.chargeComponentType === ChargeComponentType.SERVICE_ITEM) return false;
  if (
    c.packageConfig?.applyServiceDiscount === true &&
    c.packageConfig?.applyRoomDiscount !== true
  ) {
    return false;
  }
  return affectsRoomCharge(c) && Number(c.discountValue || 0) > 0;
}

export function doesRoomCampaignMatchRentedRoomType(
  c: PromotionCampaign,
  roomTypeId: string,
): boolean {
  if (
    c.targetScope === PromotionTargetScope.ALL_ROOMS ||
    c.packageConfig?.roomSelectionMode === 'ALL_ROOMS'
  ) {
    return true;
  }
  const targetIds = [
    ...(Array.isArray(c.targetRoomIds) ? c.targetRoomIds : []),
    ...(Array.isArray(c.packageConfig?.allocatedRoomIds)
      ? c.packageConfig!.allocatedRoomIds!
      : []),
  ].map(String);
  if (targetIds.length === 0) return true;
  return targetIds.includes(String(roomTypeId));
}

function resolveCampaignBookingAllowance(
  camp: PromotionCampaign,
  alreadyUsedInBooking: number,
): number {
  let cap = Number.MAX_SAFE_INTEGER;
  if (
    camp.maxDiscountPerBooking !== null &&
    camp.maxDiscountPerBooking !== undefined &&
    Number(camp.maxDiscountPerBooking) > 0
  ) {
    cap = Math.min(
      cap,
      Math.max(0, Math.round(Number(camp.maxDiscountPerBooking)) - alreadyUsedInBooking),
    );
  }
  if (camp.budgetTotal !== null && camp.budgetTotal !== undefined) {
    const availBudget =
      Math.round(Number(camp.budgetTotal)) -
      Math.round(Number(camp.budgetReserved || 0)) -
      Math.round(Number(camp.budgetConsumed || 0)) +
      Math.round(Number(camp.budgetReversed || 0));
    cap = Math.min(cap, Math.max(0, availBudget));
  }
  return Math.max(0, cap);
}

/**
 * LUỒNG XÉT BÙ ĐỘC LẬP SỐ 1 (CHỈ DÀNH CHO CHƯƠNG TRÌNH GIẢM GIÁ TIỀN PHÒNG MỖI ĐÊM):
 *
 * Điều kiện xét bù (không trừ vào hóa đơn gốc đã thanh toán):
 * 1. Chương trình ưu đãi đang xét là chương trình giảm giá tiền thuê phòng mỗi đêm (`ROOM_RENTAL`).
 * 2. Khách hàng đã hoàn tất thanh toán trước khi chương trình này được áp vào hóa đơn.
 * 3. Loại phòng khách hàng đang thuê khớp đúng với loại phòng được giảm giá trong chương trình.
 * 4. Kỳ lưu trú `[checkInLocalDate, checkOutLocalDate)` có các đêm nằm trong thời gian diễn ra chương trình `[stayStartDate, stayEndExclusiveDate)`.
 *
 * Kết quả: Tính chính xác từng đêm trùng và tổng số tiền bổ trợ / hỗ trợ lại cho khách theo đúng chương trình giảm giá phòng,
 * tuyệt đối không đụng vào luồng dịch vụ và không sửa hóa đơn gốc.
 */
export function calculatePostPaymentRoomNightCompensation(params: {
  campaign: PromotionCampaign;
  bookingPaidAt: Date | null;
  hasConfirmedCheckoutQuotes?: boolean;
  stayNights: string[];
  totalGuests: number;
  rentedUnits: RentedRoomCompensationUnit[];
  checkoutCampaignsAppliedOnRoom: Set<string>;
  checkoutDiscountByRoomTypeNight: Map<string, number>;
  priorGrantedByUnitNight: Map<string, number>;
  priorGrantedByRoomTypeNight: Map<string, number>;
  alreadyGrantedDedupeKeys: Set<string>;
  bookingId: string;
  bookingUsedByCampaign: Map<string, number>;
}): {
  lines: PostPaymentRoomNightSupportLine[];
  totalRoomSupportAmount: number;
} {
  const {
    campaign,
    bookingPaidAt,
    stayNights,
    totalGuests,
    rentedUnits,
    checkoutCampaignsAppliedOnRoom,
    checkoutDiscountByRoomTypeNight,
    priorGrantedByUnitNight,
    priorGrantedByRoomTypeNight,
    alreadyGrantedDedupeKeys,
    bookingId,
    bookingUsedByCampaign,
  } = params;

  if (!campaign || campaign.status !== PromotionCampaignStatus.ACTIVE) {
    return { lines: [], totalRoomSupportAmount: 0 };
  }
  if (!isStrictlyRoomNightRentalCampaign(campaign)) {
    return { lines: [], totalRoomSupportAmount: 0 };
  }

  // Chỉ xét bù cho đơn đã thanh toán TRƯỚC khi chương trình diễn ra / công bố (không áp cho đơn thanh toán sau khi CT đã công bố)
  const campPublishedMoment =
    campaign.publishedAt || campaign.approvedAt || campaign.createdAt || null;
  if (
    bookingPaidAt &&
    campPublishedMoment &&
    bookingPaidAt.getTime() > new Date(campPublishedMoment).getTime() + 1000
  ) {
    return { lines: [], totalRoomSupportAmount: 0 };
  }

  const totalRentedRooms = rentedUnits.reduce((s, u) => s + u.quantity, 0);
  const totalRoomBase = rentedUnits.reduce(
    (s, u) => s + u.baseRatePerNight * u.quantity * stayNights.length,
    0,
  );

  if (stayNights.length < Number(campaign.minNights || 1)) {
    return { lines: [], totalRoomSupportAmount: 0 };
  }
  if (totalRentedRooms < Number(campaign.minRooms || 1)) {
    return { lines: [], totalRoomSupportAmount: 0 };
  }
  if (Math.max(1, totalGuests) < Number(campaign.minGuests || 1)) {
    return { lines: [], totalRoomSupportAmount: 0 };
  }
  if (totalRoomBase < Number(campaign.minOrderAmount || 0)) {
    return { lines: [], totalRoomSupportAmount: 0 };
  }

  const roomTypeQtyTotals = new Map<string, number>();
  for (const u of rentedUnits) {
    roomTypeQtyTotals.set(
      u.roomTypeId,
      (roomTypeQtyTotals.get(u.roomTypeId) || 0) + u.quantity,
    );
  }

  const lines: PostPaymentRoomNightSupportLine[] = [];

  for (const unit of rentedUnits) {
    // Kiểm tra loại phòng khách đang thuê có đúng là loại phòng được giảm giá trong chương trình hay không
    if (!doesRoomCampaignMatchRentedRoomType(campaign, unit.roomTypeId)) {
      continue;
    }
    if (checkoutCampaignsAppliedOnRoom.has(`${unit.roomTypeId}:${campaign.id}`)) {
      continue;
    }

    const dedupeKey = `instay_bal:booking:${bookingId}:${unit.unitKey}:camp:${campaign.id}:v:${campaign.version}`;
    if (alreadyGrantedDedupeKeys.has(dedupeKey)) {
      continue;
    }

    const totalQtyOfType = Math.max(
      1,
      roomTypeQtyTotals.get(unit.roomTypeId) || unit.quantity,
    );
    const maxNightsLimitRaw = (
      campaign.packageConfig as { maxDiscountedNights?: number } | null
    )?.maxDiscountedNights;
    const maxDiscountedNights =
      maxNightsLimitRaw !== undefined &&
      maxNightsLimitRaw !== null &&
      Number(maxNightsLimitRaw) > 0
        ? Math.floor(Number(maxNightsLimitRaw))
        : Number.MAX_SAFE_INTEGER;
    const overlappingNights: RoomNightSupportNightDetail[] = [];

    for (const nightDate of stayNights) {
      if (overlappingNights.length >= maxDiscountedNights) {
        break;
      }
      if (!(nightDate >= campaign.stayStartDate && nightDate < campaign.stayEndExclusiveDate)) {
        continue;
      }

      const baseNightAmount = unit.baseRatePerNight * unit.quantity;
      const perRoomDisc = computeSingleRoomNightDiscount(unit.baseRatePerNight, campaign);
      const campaignFullNightDiscount = perRoomDisc * unit.quantity;
      if (campaignFullNightDiscount <= 0) continue;

      const checkoutRoomTypeDisc =
        checkoutDiscountByRoomTypeNight.get(`${unit.roomTypeId}:${nightDate}`) || 0;
      const allocatedCheckoutDisc = Math.round(
        (checkoutRoomTypeDisc * unit.quantity) / totalQtyOfType,
      );
      const priorUnitDisc =
        priorGrantedByUnitNight.get(`${unit.unitKey}:${nightDate}`) || 0;
      const priorRoomTypeDisc = Math.round(
        ((priorGrantedByRoomTypeNight.get(`${unit.roomTypeId}:${nightDate}`) || 0) *
          unit.quantity) /
          totalQtyOfType,
      );

      const alreadyEnjoyedDiscount =
        allocatedCheckoutDisc + priorUnitDisc + priorRoomTypeDisc;
      let missingDelta = Math.max(0, campaignFullNightDiscount - alreadyEnjoyedDiscount);
      if (missingDelta <= 0) continue;

      const alreadyUsedForCamp = bookingUsedByCampaign.get(String(campaign.id)) || 0;
      const remainingAllowance = resolveCampaignBookingAllowance(
        campaign,
        alreadyUsedForCamp,
      );
      missingDelta = Math.min(missingDelta, remainingAllowance);
      if (missingDelta <= 0) continue;

      bookingUsedByCampaign.set(String(campaign.id), alreadyUsedForCamp + missingDelta);
      overlappingNights.push({
        nightDate,
        baseNightAmount,
        campaignFullNightDiscount,
        alreadyEnjoyedDiscount,
        supplementarySupportAmount: missingDelta,
      });
    }

    const unitSupportTotal = overlappingNights.reduce(
      (sum, n) => sum + n.supplementarySupportAmount,
      0,
    );
    if (unitSupportTotal <= 0) continue;
    if (!hasRemainingCampaignBudget(campaign, unitSupportTotal)) continue;
    const perNightSupportAmount =
      overlappingNights.length > 0
        ? Math.round(unitSupportTotal / overlappingNights.length)
        : 0;

    lines.push({
      flowKind: 'ROOM_NIGHT_RENTAL',
      unitKey: unit.unitKey,
      ticketId: unit.ticketId,
      ticketCode: unit.ticketCode,
      roomTypeId: unit.roomTypeId,
      roomTypeName: unit.roomTypeName,
      quantity: unit.quantity,
      baseRatePerNight: unit.baseRatePerNight,
      perNightSupportAmount,
      campaignId: String(campaign.id),
      campaignCode: campaign.code,
      campaignName: campaign.name,
      campaignVersion: Number(campaign.version || 1),
      discountType: campaign.discountType,
      discountValue: Number(campaign.discountValue || 0),
      overlappingNightsCount: overlappingNights.length,
      overlappingNights,
      supplementarySupportAmount: unitSupportTotal,
    });
  }

  const totalRoomSupportAmount = lines.reduce(
    (s, l) => s + l.supplementarySupportAmount,
    0,
  );
  return { lines, totalRoomSupportAmount };
}
