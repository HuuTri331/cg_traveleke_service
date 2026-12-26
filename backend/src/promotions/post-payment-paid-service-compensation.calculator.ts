import {
  ChargeComponentType,
  PromotionCampaign,
  PromotionCampaignStatus,
  PromotionDiscountType,
  PromotionTargetScope,
} from './entities/promotion-campaign.entity';
import {
  affectsServiceCharge,
  hasCampaignBenefitPeriodStarted,
  hasRemainingCampaignBudget,
  isBeforeCampaignBenefitStart,
  toLocalHotelDate,
} from './promotion-engine';
import {
  countPaidPortionsServedBeforeCampaign,
  ServedPaidPortion,
} from './paid-service-served-portions';
import {
  classifyServiceForPromotion,
  PromotionCatalogServiceCandidate,
} from './paid-service-promotion-policy';

export interface PaidServiceUsageRecordForCompensation {
  usageKey: string;
  sourceKind: 'PREPAID_TICKET_ADDON' | 'PREPAID_BOOKING_SNAPSHOT' | 'IN_STAY_SERVICE_REQUEST';
  serviceId: string;
  serviceName: string;
  roomTypeId: string | null;
  roomTypeName: string | null;
  totalOrderedQuantity?: number;
  includedFreeUnitsExcluded: number;
  paidQuantity: number;
  paidUnitPrice: number;
  paidGrossAmount: number;
  alreadyDiscountedAmount: number;
  usageAt: Date;
  chargedAt: Date | null;
  alreadyAppliedCampaignId: string | null;
  /** Các suất trả tiền đã phục vụ khách, kèm thời điểm phục vụ. */
  servedPaidPortions?: ServedPaidPortion[];
}

export interface RentedRoomServiceCatalogMapEntry {
  roomTypeId: string;
  roomTypeName: string;
  hasExplicitCatalog: boolean;
  servicesById: Map<string, PromotionCatalogServiceCandidate>;
}

export interface PostPaymentPaidServiceSupportLine {
  flowKind: 'PAID_ROOM_SERVICE';
  usageKey: string;
  sourceKind: 'PREPAID_TICKET_ADDON' | 'PREPAID_BOOKING_SNAPSHOT' | 'IN_STAY_SERVICE_REQUEST';
  roomTypeId: string | null;
  roomTypeName: string | null;
  serviceId: string;
  serviceName: string;
  totalOrderedQuantity: number;
  includedFreeUnitsExcluded: number;
  /** Số suất trả tiền đã phục vụ xong trước khi chương trình bắt đầu (không được bù). */
  servedBeforeCampaignQuantity: number;
  /** Số suất trả tiền được bù. */
  paidQuantity: number;
  paidUnitPrice: number;
  paidGrossAmount: number;
  perUnitCampaignDiscount: number;
  perUnitSupportAmount: number;
  campaignFullServiceDiscount: number;
  alreadyEnjoyedDiscount: number;
  supplementarySupportAmount: number;
  campaignId: string;
  campaignCode: string;
  campaignName: string;
  campaignVersion: number;
  discountType: string;
  discountValue: number;
}

export function isStrictlyPaidServiceCampaign(c: PromotionCampaign): boolean {
  if (c.packageConfig?.promotionKind === 'ROOM_RENTAL') return false;
  if (
    c.packageConfig?.promotionKind === 'ROOM_SERVICE' ||
    c.chargeComponentType === ChargeComponentType.SERVICE_ITEM
  ) {
    return affectsServiceCharge(c);
  }
  return false;
}

function resolveRemainingCampaignBudget(camp: PromotionCampaign): number {
  if (camp.budgetTotal === null || camp.budgetTotal === undefined) return Number.MAX_SAFE_INTEGER;
  const availBudget =
    Math.round(Number(camp.budgetTotal)) -
    Math.round(Number(camp.budgetReserved || 0)) -
    Math.round(Number(camp.budgetConsumed || 0)) +
    Math.round(Number(camp.budgetReversed || 0));
  return Math.max(0, availBudget);
}

/**
 * Kiểm tra bắt buộc:
 * 1) Dịch vụ `serviceId` PHẢI ĐANG CÓ TRONG CHÍNH LOẠI PHÒNG mà khách hàng đang thuê (`rentedRoomCatalogs`).
 * 2) Dịch vụ đó trên chính loại phòng khách đang thuê PHẢI LÀ DỊCH VỤ TRẢ PHÍ (`eligibleForServicePromotion === true`,
 *    bao gồm `PAID_ADDON` như Deluxe hoặc phần mua thêm trả phí sau suất miễn phí đầu `INCLUDED_QUOTA` như Suite;
 *    loại bỏ hoàn toàn dịch vụ miễn phí mặc định hoặc dịch vụ không có trong hạng phòng khách thuê).
 */
export function verifyPaidServiceBelongsToRentedRoomCatalog(params: {
  serviceId: string;
  usageRoomTypeId: string | null;
  rentedRoomTypeIds: Set<string>;
  rentedRoomCatalogs: Map<string, RentedRoomServiceCatalogMapEntry>;
}): boolean {
  const { serviceId, usageRoomTypeId, rentedRoomTypeIds, rentedRoomCatalogs } = params;
  const candidateRoomIds = usageRoomTypeId
    ? [String(usageRoomTypeId)]
    : [...rentedRoomTypeIds];

  if (candidateRoomIds.length === 0) return false;

  let anyExplicitCatalogChecked = false;
  for (const rId of candidateRoomIds) {
    if (!rentedRoomTypeIds.has(rId)) continue;
    const roomCat = rentedRoomCatalogs.get(rId);
    if (!roomCat || !roomCat.hasExplicitCatalog) continue;

    anyExplicitCatalogChecked = true;
    const svcInRoom = roomCat.servicesById.get(String(serviceId));
    if (!svcInRoom) continue;

    const classified = classifyServiceForPromotion(svcInRoom);
    if (classified.eligibleForServicePromotion && classified.paidUnitPrice > 0) {
      return true;
    }
  }

  // Nếu danh mục dịch vụ của loại phòng khách thuê đã được cấu hình tường minh mà không chứa dịch vụ này (hoặc chỉ là miễn phí 0đ trên phòng đó) -> TỪ CHỐI!
  if (anyExplicitCatalogChecked) {
    return false;
  }

  return true;
}

function doesServiceCampaignMatchTargetAndRoomScope(
  c: PromotionCampaign,
  serviceId: string,
  usageRoomTypeId: string | null,
  rentedRoomTypeIds: Set<string>,
): boolean {
  const explicitScopedRooms = [
    ...(c.packageConfig?.roomSelectionMode === 'SELECTED_ROOMS' &&
    Array.isArray(c.packageConfig?.allocatedRoomIds)
      ? c.packageConfig.allocatedRoomIds
      : []),
    ...(Array.isArray(c.targetRoomIds) ? c.targetRoomIds : []),
  ].map(String);

  if (explicitScopedRooms.length > 0) {
    if (usageRoomTypeId) {
      if (!explicitScopedRooms.includes(String(usageRoomTypeId))) return false;
    } else {
      const anyMatch = explicitScopedRooms.some((rid) => rentedRoomTypeIds.has(rid));
      if (!anyMatch) return false;
    }
  }

  // Ràng buộc chặt chẽ mã dịch vụ: Nếu khách hàng ban đầu chỉ mua dịch vụ khác (VD: mua 2 suất Buffet)
  // mà chương trình giảm giá chỉ áp dụng cho dịch vụ Spa -> BẮT BUỘC trả về false (0đ bù cho Buffet)!
  if (
    c.targetScope === PromotionTargetScope.ALL_SERVICES &&
    (!Array.isArray(c.targetServiceIds) || c.targetServiceIds.length === 0)
  ) {
    return true;
  }
  if (
    c.packageConfig?.serviceSelectionMode === 'ALL_ROOM_SERVICES' &&
    (!Array.isArray(c.targetServiceIds) || c.targetServiceIds.length === 0)
  ) {
    return true;
  }
  const svcIds = (Array.isArray(c.targetServiceIds) ? c.targetServiceIds : [])
    .map((id) => String(id).trim())
    .filter(Boolean);
  if (svcIds.length === 0) {
    return false;
  }
  return svcIds.includes(String(serviceId).trim());
}

/**
 * LUỒNG XÉT BÙ ĐỘC LẬP SỐ 2 (CHỈ DÀNH CHO CHƯƠNG TRÌNH GIẢM GIÁ DỊCH VỤ TRẢ PHÍ THUỘC PHÒNG KHÁCH ĐANG THUÊ):
 *
 * Điều kiện xét bù (không trừ vào hóa đơn gốc đã thanh toán):
 * 1. Chương trình ưu đãi đang xét là chương trình giảm giá dịch vụ (`ROOM_SERVICE`).
 * 2. Dịch vụ được giảm giá PHẢI LÀ DỊCH VỤ TRẢ PHÍ (> 0đ) VÀ ĐANG CÓ TRONG CHÍNH LOẠI PHÒNG MÀ KHÁCH HÀNG ĐANG THUÊ.
 * 3. Khách hàng đã thực sự thanh toán / mua các suất trả phí của dịch vụ đó trước khi chương trình diễn ra
 *    (không tính dịch vụ miễn phí mặc định, không tính suất miễn phí đầu của Suite, chỉ tính đúng các suất trả tiền!).
 * 4. Kỳ ở có đêm nằm trong đợt diễn ra chương trình `[stayStartDate, stayEndExclusiveDate)`.
 * 5. Suất trả tiền CHƯA phục vụ khách lúc chương trình bắt đầu. Suất đã dùng xong trước đó thì không bù;
 *    dùng một phần thì chỉ bù các suất còn lại.
 *
 * Kết quả: Tính chính xác tổng chi phí bổ trợ / hỗ trợ lại cho khách hàng theo chương trình giảm giá dịch vụ,
 * hoàn toàn tách biệt khỏi luồng tính tiền thuê phòng mỗi đêm.
 */
export function calculatePostPaymentPaidServiceCompensation(params: {
  campaign: PromotionCampaign;
  bookingId: string;
  stayNights: string[];
  rentedRoomTypeIds: Set<string>;
  rentedRoomCatalogs: Map<string, RentedRoomServiceCatalogMapEntry>;
  usedPaidServices: PaidServiceUsageRecordForCompensation[];
  priorGrantedByUsageKey: Map<string, number>;
  alreadyGrantedDedupeKeys: Set<string>;
  now?: Date;
}): {
  lines: PostPaymentPaidServiceSupportLine[];
  totalServiceSupportAmount: number;
} {
  const {
    campaign,
    bookingId,
    stayNights,
    rentedRoomTypeIds,
    rentedRoomCatalogs,
    usedPaidServices,
    priorGrantedByUsageKey,
    alreadyGrantedDedupeKeys,
  } = params;

  if (!campaign || campaign.status !== PromotionCampaignStatus.ACTIVE) {
    return { lines: [], totalServiceSupportAmount: 0 };
  }
  if (!isStrictlyPaidServiceCampaign(campaign)) {
    return { lines: [], totalServiceSupportAmount: 0 };
  }
  if (usedPaidServices.length === 0) {
    return { lines: [], totalServiceSupportAmount: 0 };
  }
  // Chương trình bật sẵn nhưng chưa tới ngày bắt đầu: chưa biết suất nào còn lại nên chưa cộng tiền
  if (!hasCampaignBenefitPeriodStarted(campaign, params.now)) {
    return { lines: [], totalServiceSupportAmount: 0 };
  }

  const tz = campaign.hotelTimezone || 'Asia/Ho_Chi_Minh';
  const campPublishedMoment =
    campaign.publishedAt || campaign.approvedAt || campaign.createdAt || null;

  const svcDiscountType = campaign.packageConfig?.applyServiceDiscount
    ? campaign.packageConfig.serviceDiscountType || campaign.discountType
    : campaign.discountType;
  const svcDiscountValue =
    campaign.packageConfig?.applyServiceDiscount &&
    campaign.packageConfig.serviceDiscountValue !== undefined
      ? Number(campaign.packageConfig.serviceDiscountValue || 0)
      : Number(campaign.discountValue || 0);

  if (!Number.isFinite(svcDiscountValue) || svcDiscountValue <= 0) {
    return { lines: [], totalServiceSupportAmount: 0 };
  }

  const lines: PostPaymentPaidServiceSupportLine[] = [];

  for (const usage of usedPaidServices) {
    if (usage.paidGrossAmount <= 0 || usage.paidUnitPrice <= 0 || usage.paidQuantity <= 0) {
      continue;
    }
    if (
      usage.alreadyAppliedCampaignId &&
      String(usage.alreadyAppliedCampaignId) === String(campaign.id)
    ) {
      continue;
    }

    // 1. Kiểm tra dịch vụ thuộc đối tượng chiến dịch và phạm vi phòng của chiến dịch
    if (
      !doesServiceCampaignMatchTargetAndRoomScope(
        campaign,
        usage.serviceId,
        usage.roomTypeId,
        rentedRoomTypeIds,
      )
    ) {
      continue;
    }

    // 2. RÀNG BUỘC CỐT LÕI: Dịch vụ trả phí này PHẢI ĐANG CÓ TRONG CHÍNH LOẠI PHÒNG MÀ KHÁCH HÀNG ĐANG THUÊ!
    if (
      !verifyPaidServiceBelongsToRentedRoomCatalog({
        serviceId: usage.serviceId,
        usageRoomTypeId: usage.roomTypeId,
        rentedRoomTypeIds,
        rentedRoomCatalogs,
      })
    ) {
      continue;
    }

    // 3. Chỉ xét bù cho khoản đã thanh toán TRƯỚC. Thanh toán khi chương trình đang chạy thì đã được giảm ngay trên hóa đơn.
    const isInStayOrder = usage.sourceKind === 'IN_STAY_SERVICE_REQUEST';
    if (usage.chargedAt) {
      if (isInStayOrder) {
        if (!isBeforeCampaignBenefitStart(usage.chargedAt, campaign)) continue;
      } else if (
        campPublishedMoment &&
        usage.chargedAt.getTime() > new Date(campPublishedMoment).getTime() + 1000
      ) {
        continue;
      }
    }

    // 4. Kỳ ở phải có đêm trong đợt; dịch vụ hẹn giờ sau khi đợt kết thúc thì không tính
    const hasOverlappingStayNight = stayNights.some(
      (nd) => nd >= campaign.stayStartDate && nd < campaign.stayEndExclusiveDate,
    );
    if (!hasOverlappingStayNight) continue;
    if (
      isInStayOrder &&
      toLocalHotelDate(usage.usageAt, tz) >= campaign.stayEndExclusiveDate
    ) {
      continue;
    }

    // 5. Suất đã phục vụ xong trước khi chương trình bắt đầu thì không bù
    const servedBeforeCampaignQuantity = Math.min(
      usage.paidQuantity,
      countPaidPortionsServedBeforeCampaign(usage.servedPaidPortions, campaign),
    );
    const eligibleQuantity = usage.paidQuantity - servedBeforeCampaignQuantity;
    if (eligibleQuantity <= 0) continue;

    if (
      Number(campaign.minOrderAmount || 0) > 0 &&
      usage.paidGrossAmount < Number(campaign.minOrderAmount || 0)
    ) {
      continue;
    }

    const dedupeKey = `instay_bal:booking:${bookingId}:${usage.usageKey}:camp:${campaign.id}:v:${campaign.version}`;
    if (alreadyGrantedDedupeKeys.has(dedupeKey)) {
      continue;
    }

    // Quy đổi mức giảm cho 1 lượt trả phí trước, sau đó nhân với đúng số lượt khách thực sự đã thanh toán
    // (VD: Spa 350.000đ giảm 10% -> 1 lượt giảm 35.000đ, khách Suite đặt 3 lượt được tặng 1 lượt nên chỉ thanh toán 2 lượt -> 2 × 35.000đ = 70.000đ)
    let perUnitRawDiscount = 0;
    if (svcDiscountType === PromotionDiscountType.PERCENT) {
      perUnitRawDiscount = Math.round((usage.paidUnitPrice * svcDiscountValue) / 100);
    } else {
      perUnitRawDiscount = Math.round(svcDiscountValue);
    }
    const perUnitFloorMax = Math.max(
      0,
      usage.paidUnitPrice - Math.round(Number(campaign.floorPrice || 0)),
    );
    const perUnitCampaignDiscount = Math.max(
      0,
      Math.min(perUnitRawDiscount, perUnitFloorMax),
    );
    const campaignFullServiceDiscount = perUnitCampaignDiscount * eligibleQuantity;

    const priorGrantedForUsage = priorGrantedByUsageKey.get(usage.usageKey) || 0;
    const directDiscountOnEligible = Math.round(
      (usage.alreadyDiscountedAmount * eligibleQuantity) / usage.paidQuantity,
    );
    const alreadyEnjoyedDiscount = directDiscountOnEligible + priorGrantedForUsage;
    let missingServiceDelta = Math.max(
      0,
      campaignFullServiceDiscount - alreadyEnjoyedDiscount,
    );
    if (missingServiceDelta <= 0) continue;

    missingServiceDelta = Math.min(missingServiceDelta, resolveRemainingCampaignBudget(campaign));
    if (missingServiceDelta <= 0) continue;
    if (!hasRemainingCampaignBudget(campaign, missingServiceDelta)) continue;

    const totalOrderedQuantity =
      usage.totalOrderedQuantity !== undefined && usage.totalOrderedQuantity > 0
        ? usage.totalOrderedQuantity
        : usage.includedFreeUnitsExcluded + usage.paidQuantity;
    const perUnitSupportAmount = Math.round(missingServiceDelta / eligibleQuantity);

    lines.push({
      flowKind: 'PAID_ROOM_SERVICE',
      usageKey: usage.usageKey,
      sourceKind: usage.sourceKind,
      roomTypeId: usage.roomTypeId,
      roomTypeName: usage.roomTypeName,
      serviceId: usage.serviceId,
      serviceName: usage.serviceName,
      totalOrderedQuantity,
      includedFreeUnitsExcluded: usage.includedFreeUnitsExcluded,
      servedBeforeCampaignQuantity,
      paidQuantity: eligibleQuantity,
      paidUnitPrice: usage.paidUnitPrice,
      paidGrossAmount: Math.round(
        (usage.paidGrossAmount * eligibleQuantity) / usage.paidQuantity,
      ),
      perUnitCampaignDiscount,
      perUnitSupportAmount,
      campaignFullServiceDiscount,
      alreadyEnjoyedDiscount,
      supplementarySupportAmount: missingServiceDelta,
      campaignId: String(campaign.id),
      campaignCode: campaign.code,
      campaignName: campaign.name,
      campaignVersion: Number(campaign.version || 1),
      discountType: svcDiscountType,
      discountValue: svcDiscountValue,
    });
  }

  const totalServiceSupportAmount = lines.reduce(
    (s, l) => s + l.supplementarySupportAmount,
    0,
  );
  return { lines, totalServiceSupportAmount };
}
