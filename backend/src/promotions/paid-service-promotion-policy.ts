import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PromotionCampaign, PromotionDiscountType } from './entities/promotion-campaign.entity';
import { computeServiceItemPricing } from './promotion-engine';

/** Giảm giá dịch vụ trả phí chỉ theo phần trăm và phải thấp hơn 50%. */
export const SERVICE_MAX_PERCENT_EXCLUSIVE = 50;

export function assertServiceDiscountAllowed(
  discountType: PromotionDiscountType,
  discountValue: number,
): void {
  if (discountType !== PromotionDiscountType.PERCENT) {
    throw new BadRequestException('Chương trình giảm giá dịch vụ trả phí chỉ giảm theo phần trăm (%).');
  }
  if (
    !Number.isFinite(discountValue) ||
    discountValue < 1 ||
    discountValue >= SERVICE_MAX_PERCENT_EXCLUSIVE
  ) {
    throw new BadRequestException(
      `Mức giảm giá dịch vụ trả phí phải từ 1% và thấp hơn ${SERVICE_MAX_PERCENT_EXCLUSIVE}%.`,
    );
  }
}

export interface PromotionCatalogServiceCandidate {
  id: string | number;
  name: string;
  unit?: string;
  basePrice: number;
  catalogBasePrice?: number;
  customPrice?: number | null;
  effectiveUnitPrice?: number | null;
  isComplimentary?: boolean;
  isCatalogComplimentary?: boolean;
  isGlobalComplimentary?: boolean;
  serviceType?: string;
  categoryName?: string | null;
  offerMode?: string | null;
  includedQuantity?: number | null;
  quotaCycle?: string | null;
  allowExtraPurchase?: boolean;
  canPurchase?: boolean;
}

export interface ClassifiedPromotionCatalogService extends Omit<PromotionCatalogServiceCandidate, 'id'> {
  id: string;
  unit: string;
  isComplimentary: boolean;
  serviceType: string;
  categoryName: string | null;
  eligibleForServicePromotion: boolean;
  isFreeAllOnThisLuxuryTier?: boolean;
  hasTierSponsoredFreeQuota: boolean;
  includedFreeUnits: number;
  paidUnitPrice: number;
  exclusionReason: string | null;
}

export interface PromotionCatalogRoomInput {
  id: string;
  hotelId: string;
  name: string;
  serviceTier: string;
  pricePerNight: number;
  maxAdults: number;
  maxChildren: number;
  status: string;
  services: PromotionCatalogServiceCandidate[];
}

export interface EnrichedPromotionCatalogRoom extends Omit<PromotionCatalogRoomInput, 'services'> {
  services: ClassifiedPromotionCatalogService[];
  paidServices: ClassifiedPromotionCatalogService[];
  excludedComplimentaryServices: ClassifiedPromotionCatalogService[];
}

export interface ServiceRoomTierPricingRule {
  roomId: string;
  roomName: string;
  offerMode: 'PAID_ADDON' | 'INCLUDED_QUOTA';
  includedFreeUnits: number;
  quotaCycle: string | null;
  paidUnitPrice: number;
  ruleSummary: string;
}

export interface AggregatedPaidPromotionService {
  id: string;
  name: string;
  unit: string;
  basePrice: number;
  isComplimentary: false;
  serviceType: string;
  categoryName: string | null;
  eligibleForServicePromotion: true;
  includedInRoomIds: string[];
  includedInRoomNames: string[];
  roomPricingRules: ServiceRoomTierPricingRule[];
}

export interface TierQuotaAwareServicePricingResult {
  requestedQuantity: number;
  tierFreeUnitsEntitled: number;
  tierFreeUnitsAlreadyUsed: number;
  tierFreeUnitsApplied: number;
  payableExtraQuantity: number;
  paidUnitPrice: number;
  grossPayableAmount: number;
  promotionDiscountAmount: number;
  netPayableAmount: number;
  appliedCampaign: PromotionCampaign | null;
}

function resolveCandidatePaidUnitPrice(svc: PromotionCatalogServiceCandidate): number {
  if (
    svc.effectiveUnitPrice !== undefined &&
    svc.effectiveUnitPrice !== null &&
    Number(svc.effectiveUnitPrice) > 0
  ) {
    return Math.round(Number(svc.effectiveUnitPrice));
  }
  if (
    svc.customPrice !== undefined &&
    svc.customPrice !== null &&
    Number(svc.customPrice) > 0
  ) {
    return Math.round(Number(svc.customPrice));
  }
  if (Number(svc.basePrice || 0) > 0) {
    return Math.round(Number(svc.basePrice));
  }
  if (Number(svc.catalogBasePrice || 0) > 0) {
    return Math.round(Number(svc.catalogBasePrice));
  }
  return 0;
}

/**
 * GIẢI THUẬT PHÂN LOẠI DỊCH VỤ TRONG CHƯƠNG TRÌNH GIẢM GIÁ (CHUẨN PHÂN TẦNG SUITE vs DELUXE):
 *
 * 1. Dịch vụ bản chất là MIỄN PHÍ MẶC ĐỊNH (không thu tiền):
 *    - Miễn phí chung toàn khách sạn (`GLOBAL_INCLUDED` / `isGlobalComplimentary`, VD: Wi-Fi, Dọn phòng, Nước uống).
 *    - Đặc quyền bao gồm trọn gói không giới hạn theo hạng phòng (`INCLUDED_ALL`, VD: Phòng chờ riêng Suite 0đ).
 *    - Dịch vụ vận hành hoặc định mức quà tặng thuần túy 0đ không mở bán thêm (`OPERATIONAL`, hoặc `basePrice = 0`).
 *    => CẤM đưa vào chương trình giảm giá dịch vụ (`eligibleForServicePromotion = false`).
 *
 * 2. Dịch vụ bản chất là DỊCH VỤ TRẢ TIỀN (`resolvedPaidUnitPrice > 0`, VD: Buffet 150.000đ, Spa 350.000đ):
 *    - Ở hạng phòng như Deluxe không tặng suất miễn phí nào (`PAID_ADDON`): khách trả tiền từ suất thứ 1.
 *    - Ở hạng phòng cao cấp đắt tiền hơn như Suite có hỗ trợ tặng sẵn `N` suất đầu miễn phí (`INCLUDED_QUOTA`,
 *      VD: 1 suất Buffet miễn phí đầu và các suất còn lại khách mua thêm phải trả tiền):
 *      Tuy trên bản ghi gắn phòng có đánh dấu `isComplimentary = true` cho phần định mức suất đầu được tặng,
 *      BẢN CHẤT dịch vụ Buffet/Spa VẪN LÀ DỊCH VỤ TRẢ TIỀN!
 *    => BẮT BUỘC CHO PHÉP tạo chương trình giảm giá áp dụng cho dịch vụ này trên cả Suite và Deluxe
 *       (`eligibleForServicePromotion = true`), tuyệt đối không được vì Suite tặng 1 suất đầu mà coi Buffet là
 *       dịch vụ miễn phí rồi chặn tạo chương trình giảm giá!
 */
export function classifyServiceForPromotion(
  svc: PromotionCatalogServiceCandidate,
  options?: { hotelKnownPaidUnitPrices?: Map<string, number> },
): ClassifiedPromotionCatalogService {
  const sid = String(svc.id);
  const offerMode = svc.offerMode ? String(svc.offerMode).toUpperCase() : '';
  const serviceTypeUpper = String(svc.serviceType || 'ADD_ON').toUpperCase();
  const candidatePrice = resolveCandidatePaidUnitPrice(svc);
  const hotelWidePaidPrice = options?.hotelKnownPaidUnitPrices?.get(sid) || 0;
  const resolvedPaidUnitPrice =
    candidatePrice > 0 ? candidatePrice : hotelWidePaidPrice;

  // Dịch vụ miễn phí thực sự là dịch vụ miễn phí chung ở mọi loại phòng (phòng căn bản cũng có sẵn 0đ)
  // hoặc dịch vụ vận hành / tiện ích 0đ không thu phí ở bất kỳ hạng phòng cơ bản nào.
  const isGlobalFree =
    Boolean(svc.isGlobalComplimentary) || offerMode === 'GLOBAL_INCLUDED';
  const isNotOffered = offerMode === 'NOT_OFFERED';
  const isOperationalNonBillable = serviceTypeUpper === 'OPERATIONAL';

  const isIntrinsicPaidCatalogService =
    resolvedPaidUnitPrice > 0 &&
    !isGlobalFree &&
    (!Boolean(svc.isCatalogComplimentary) || hotelWidePaidPrice > 0);

  // Hạng phòng cao cấp (VD: Suite) tặng sẵn 1..N lượt đầu miễn phí (INCLUDED_QUOTA), các lượt vượt khách mua thêm trả phí:
  // Kể cả khi cột allow_extra_purchase trong DB mang giá trị mặc định 0, nếu bản chất là dịch vụ trả tiền (> 0đ) thì vẫn là dịch vụ trả phí!
  const isTierQuotaWithPaidExtra =
    offerMode === 'INCLUDED_QUOTA' &&
    resolvedPaidUnitPrice > 0 &&
    (svc.allowExtraPurchase === true || isIntrinsicPaidCatalogService);

  // Hạng phòng đắt tiền (VD: Suite) miễn phí toàn bộ (INCLUDED_ALL) cho một dịch vụ vốn dĩ là dịch vụ trả tiền ở phòng cơ bản (hotelWidePaidPrice > 0):
  // Bản chất dịch vụ đó VẪN LÀ DỊCH VỤ TRẢ PHÍ của khách sạn (không phải dịch vụ miễn phí chung của mọi phòng căn bản)!
  const isFreeAllOnLuxuryTierForPaidService =
    offerMode === 'INCLUDED_ALL' &&
    !isGlobalFree &&
    (hotelWidePaidPrice > 0 ||
      (Number(svc.catalogBasePrice || 0) > 0 && !Boolean(svc.isCatalogComplimentary)));

  const isTierIncludedAllPureZeroPerk =
    offerMode === 'INCLUDED_ALL' && !isFreeAllOnLuxuryTierForPaidService;

  const isQuotaFreeWithoutPaidExtra =
    offerMode === 'INCLUDED_QUOTA' && !isTierQuotaWithPaidExtra;

  const isIncludedZeroPrice =
    serviceTypeUpper === 'INCLUDED' &&
    !isTierQuotaWithPaidExtra &&
    !isFreeAllOnLuxuryTierForPaidService &&
    (Boolean(svc.isComplimentary) || resolvedPaidUnitPrice <= 0);

  const isExplicitComplimentary =
    !isTierQuotaWithPaidExtra &&
    !isFreeAllOnLuxuryTierForPaidService &&
    (Boolean(svc.isComplimentary) || svc.canPurchase === false);

  const eligibleForServicePromotion =
    !isGlobalFree &&
    !isNotOffered &&
    !isTierIncludedAllPureZeroPerk &&
    !isQuotaFreeWithoutPaidExtra &&
    !isOperationalNonBillable &&
    !isIncludedZeroPrice &&
    !isExplicitComplimentary &&
    resolvedPaidUnitPrice > 0;

  const includedFreeUnits =
    offerMode === 'INCLUDED_QUOTA' && Number(svc.includedQuantity || 0) > 0
      ? Math.max(1, Math.floor(Number(svc.includedQuantity)))
      : 0;

  let exclusionReason: string | null = null;
  if (!eligibleForServicePromotion) {
    if (isGlobalFree) {
      exclusionReason =
        'Dịch vụ miễn phí chung mặc định cho mọi hạng phòng (từ phòng căn bản đã có sẵn) — không áp dụng chương trình giảm giá.';
    } else if (isTierIncludedAllPureZeroPerk) {
      exclusionReason =
        'Đặc quyền miễn phí mặc định (0đ, không phải dịch vụ bán thu phí) — không áp dụng chương trình giảm giá.';
    } else if (isQuotaFreeWithoutPaidExtra) {
      exclusionReason =
        'Định mức quà tặng miễn phí thuần túy (0đ, không bán thêm thu phí) — không áp dụng chương trình giảm giá.';
    } else if (isNotOffered) {
      exclusionReason = 'Dịch vụ không được cung cấp cho hạng phòng này.';
    } else {
      exclusionReason =
        'Dịch vụ miễn phí / không trả phí (0đ) — chỉ các dịch vụ có trả phí mới được phép đưa vào chương trình giảm giá.';
    }
  }

  return {
    ...svc,
    id: String(svc.id),
    name: String(svc.name || `Dịch vụ #${svc.id}`),
    unit: String(svc.unit || 'lần'),
    basePrice: eligibleForServicePromotion ? resolvedPaidUnitPrice : 0,
    paidUnitPrice: eligibleForServicePromotion ? resolvedPaidUnitPrice : 0,
    isComplimentary: !eligibleForServicePromotion,
    serviceType: String(
      svc.serviceType ||
        (isTierQuotaWithPaidExtra
          ? 'QUOTA'
          : eligibleForServicePromotion
            ? 'ADD_ON'
            : 'INCLUDED'),
    ),
    categoryName: svc.categoryName ?? null,
    eligibleForServicePromotion,
    isFreeAllOnThisLuxuryTier: isFreeAllOnLuxuryTierForPaidService,
    hasTierSponsoredFreeQuota: isTierQuotaWithPaidExtra && includedFreeUnits > 0,
    includedFreeUnits: isTierQuotaWithPaidExtra ? includedFreeUnits : 0,
    exclusionReason,
  };
}

/**
 * GIẢI THUẬT CHI TIẾT TÍNH ĐỊNH MỨC SUẤT MIỄN PHÍ ĐẦU + GIẢM GIÁ KHUYẾN MÃI CHO PHẦN MUA VƯỢT:
 *
 * Ví dụ: Dịch vụ Buffet 150.000đ/suất đang có chương trình giảm giá 20%:
 * - Phòng Suite (được tặng 1 suất miễn phí đầu, còn lại phải mua):
 *   + Khách dùng 1 suất -> Trừ 1 suất miễn phí đầu => Phải mua 0 suất, Giảm giá 0đ, Thu 0đ.
 *   + Khách dùng 3 suất -> Trừ 1 suất miễn phí đầu => Còn lại 2 suất phải mua (300.000đ),
 *     áp giảm 20% trên đúng 2 suất phải mua (-60.000đ) => Thu 240.000đ.
 * - Phòng Deluxe (0 suất miễn phí, phải mua từ suất đầu tiên):
 *   + Khách dùng 3 suất -> Miễn phí 0 suất => Cả 3 suất phải mua (450.000đ),
 *     áp giảm 20% trên cả 3 suất (-90.000đ) => Thu 360.000đ.
 */
export function computeTierQuotaAwareServicePromotionPricing(params: {
  hotelId: string;
  roomId?: string;
  serviceId: string;
  paidUnitPrice: number;
  requestedQuantity: number;
  tierFreeUnitsEntitled?: number;
  tierFreeUnitsAlreadyUsed?: number;
  usageAt: Date | string;
  hotelTimezone?: string;
  activeCampaigns: PromotionCampaign[];
  orderCreatedAt?: Date | string;
}): TierQuotaAwareServicePricingResult {
  const requestedQuantity = Math.max(0, Math.floor(Number(params.requestedQuantity || 0)));
  const paidUnitPrice = Math.max(0, Math.round(Number(params.paidUnitPrice || 0)));
  const entitledFree = Math.max(0, Math.floor(Number(params.tierFreeUnitsEntitled || 0)));
  const usedFree = Math.max(0, Math.floor(Number(params.tierFreeUnitsAlreadyUsed || 0)));
  const remainingFree = Math.max(0, entitledFree - usedFree);

  const tierFreeUnitsApplied = Math.min(requestedQuantity, remainingFree);
  const payableExtraQuantity = Math.max(0, requestedQuantity - tierFreeUnitsApplied);

  if (payableExtraQuantity <= 0 || paidUnitPrice <= 0) {
    return {
      requestedQuantity,
      tierFreeUnitsEntitled: entitledFree,
      tierFreeUnitsAlreadyUsed: usedFree,
      tierFreeUnitsApplied,
      payableExtraQuantity: 0,
      paidUnitPrice,
      grossPayableAmount: 0,
      promotionDiscountAmount: 0,
      netPayableAmount: 0,
      appliedCampaign: null,
    };
  }

  const priced = computeServiceItemPricing({
    hotelId: params.hotelId,
    roomId: params.roomId,
    serviceId: params.serviceId,
    baseUnitPrice: paidUnitPrice,
    quantity: payableExtraQuantity,
    usageAt: params.usageAt,
    hotelTimezone: params.hotelTimezone,
    activeCampaigns: params.activeCampaigns,
    orderCreatedAt: params.orderCreatedAt,
  });

  return {
    requestedQuantity,
    tierFreeUnitsEntitled: entitledFree,
    tierFreeUnitsAlreadyUsed: usedFree,
    tierFreeUnitsApplied,
    payableExtraQuantity,
    paidUnitPrice,
    grossPayableAmount: priced.grossTotal,
    promotionDiscountAmount: priced.discountAmount,
    netPayableAmount: priced.netTotal,
    appliedCampaign: priced.appliedCampaign,
  };
}

/**
 * Chuẩn hóa danh mục phòng & dịch vụ cho giao diện Quản lý khuyến mãi:
 * - Giữ đầy đủ các dịch vụ trả phí (kể cả dịch vụ trên Suite có tặng 1..N suất đầu miễn phí và các suất sau tính tiền).
 * - Tách riêng các dịch vụ miễn phí mặc định thực sự (Wi-Fi, Dọn phòng, Nước uống, Phòng chờ 0đ) sang `excludedComplimentaryServices`.
 */
export function collectHotelKnownPaidUnitPrices(
  allHotelRooms: PromotionCatalogRoomInput[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const room of allHotelRooms || []) {
    for (const svc of room.services || []) {
      const sid = String(svc.id);
      const mode = svc.offerMode ? String(svc.offerMode).toUpperCase() : '';
      if (Boolean(svc.isGlobalComplimentary) || mode === 'GLOBAL_INCLUDED' || mode === 'NOT_OFFERED') {
        continue;
      }
      const price = resolveCandidatePaidUnitPrice(svc);
      if (price <= 0) continue;
      const isPaidOnThisRoom =
        mode === 'PAID_ADDON' ||
        (mode === 'INCLUDED_QUOTA' && !Boolean(svc.isCatalogComplimentary)) ||
        (!mode && !Boolean(svc.isComplimentary) && svc.canPurchase !== false);
      if (isPaidOnThisRoom) {
        const prev = map.get(sid);
        map.set(sid, prev && prev < price ? prev : price);
      }
    }
  }
  return map;
}

export function enrichCatalogRoomsWithPaidServicePolicy(
  rawRooms: PromotionCatalogRoomInput[],
  allHotelRoomsForReference?: PromotionCatalogRoomInput[],
): {
  rooms: EnrichedPromotionCatalogRoom[];
  billableServices: AggregatedPaidPromotionService[];
} {
  const hotelKnownPaidUnitPrices = collectHotelKnownPaidUnitPrices(
    allHotelRoomsForReference && allHotelRoomsForReference.length > 0
      ? allHotelRoomsForReference
      : rawRooms,
  );
  const billableMap = new Map<string, AggregatedPaidPromotionService>();

  const enrichedRooms: EnrichedPromotionCatalogRoom[] = rawRooms.map((room) => {
    const classified = (room.services || []).map((s) =>
      classifyServiceForPromotion(s, { hotelKnownPaidUnitPrices }),
    );
    const paidServices = classified.filter((s) => s.eligibleForServicePromotion);
    const excludedComplimentaryServices = classified.filter(
      (s) => !s.eligibleForServicePromotion,
    );

    for (const paid of paidServices) {
      const sid = String(paid.id);
      const cycleLabel =
        paid.quotaCycle === 'PER_STAY' ? 'kỳ ở' : 'đêm';
      const ruleSummary = paid.isFreeAllOnThisLuxuryTier
        ? `${room.name}: hạng phòng cao cấp miễn phí trọn gói cho khách (dịch vụ trả phí gốc ${paid.paidUnitPrice.toLocaleString('vi-VN')}đ/${paid.unit} ở hạng cơ bản)`
        : paid.hasTierSponsoredFreeQuota
          ? `${room.name}: tặng ${paid.includedFreeUnits} ${paid.unit}/${cycleLabel} đầu miễn phí, giảm giá cho các ${paid.unit} mua thêm (${paid.paidUnitPrice.toLocaleString('vi-VN')}đ/${paid.unit})`
          : `${room.name}: 0 ${paid.unit} miễn phí, giảm giá ngay từ ${paid.unit} đầu tiên (${paid.paidUnitPrice.toLocaleString('vi-VN')}đ/${paid.unit})`;

      const ruleItem: ServiceRoomTierPricingRule = {
        roomId: String(room.id),
        roomName: room.name,
        offerMode: paid.hasTierSponsoredFreeQuota ? 'INCLUDED_QUOTA' : 'PAID_ADDON',
        includedFreeUnits: paid.includedFreeUnits,
        quotaCycle: paid.quotaCycle ?? null,
        paidUnitPrice: paid.paidUnitPrice,
        ruleSummary,
      };

      const existing = billableMap.get(sid);
      if (existing) {
        if (paid.paidUnitPrice > 0 && paid.paidUnitPrice < existing.basePrice) {
          existing.basePrice = paid.paidUnitPrice;
        }
        if (!existing.includedInRoomIds.includes(String(room.id))) {
          existing.includedInRoomIds.push(String(room.id));
          existing.includedInRoomNames.push(room.name);
          existing.roomPricingRules.push(ruleItem);
        }
      } else {
        billableMap.set(sid, {
          id: sid,
          name: paid.name,
          unit: paid.unit,
          basePrice: paid.paidUnitPrice,
          isComplimentary: false,
          serviceType: paid.serviceType,
          categoryName: paid.categoryName,
          eligibleForServicePromotion: true,
          includedInRoomIds: [String(room.id)],
          includedInRoomNames: [room.name],
          roomPricingRules: [ruleItem],
        });
      }
    }

    return {
      ...room,
      services: classified,
      paidServices,
      excludedComplimentaryServices,
    };
  });

  return {
    rooms: enrichedRooms,
    billableServices: [...billableMap.values()],
  };
}

/**
 * Ràng buộc khi tạo hoặc cập nhật chương trình giảm giá dịch vụ (ROOM_SERVICE):
 * - CHO PHÉP mọi dịch vụ bản chất là dịch vụ trả tiền (> 0đ), bao gồm cả trường hợp hạng phòng cao cấp (như Suite)
 *   được tặng sẵn 1..N suất đầu miễn phí và các suất tiếp theo khách mua thêm phải trả tiền, hoặc Deluxe thu tiền từ suất 1.
 * - CHẶN các dịch vụ bản chất là miễn phí mặc định hoàn toàn (Wi-Fi, Dọn phòng, Nước uống, Phòng chờ riêng 0đ, quà tặng 0đ).
 */
export async function validatePaidOnlyServicesForCampaign(params: {
  hotelId: string;
  hasCatalogRooms: boolean;
  allCatalogRooms?: PromotionCatalogRoomInput[];
  selectedRooms: PromotionCatalogRoomInput[];
  resolvedServiceSelectionMode: 'ALL_ROOM_SERVICES' | 'SELECTED_ROOM_SERVICES';
  targetServiceIds?: string[] | null;
  querySource?: { query?: (sql: string, params?: unknown[]) => Promise<unknown[]> } | null;
}): Promise<{
  selectedServicesList: Array<{
    id: string;
    name: string;
    unit: string;
    basePrice: number;
    isComplimentary: boolean;
  }>;
  resolvedTargetServiceIds: string[] | null;
}> {
  const hotelKnownPaidUnitPrices = collectHotelKnownPaidUnitPrices(
    params.allCatalogRooms && params.allCatalogRooms.length > 0
      ? params.allCatalogRooms
      : params.selectedRooms,
  );
  const allRoomServicesMap = new Map<
    string,
    {
      id: string;
      name: string;
      unit: string;
      basePrice: number;
      isComplimentary: boolean;
      exclusionReason: string | null;
    }
  >();
  const billableRoomServicesMap = new Map<
    string,
    {
      id: string;
      name: string;
      unit: string;
      basePrice: number;
      isComplimentary: boolean;
    }
  >();

  for (const room of params.selectedRooms) {
    for (const rawSvc of room.services || []) {
      const classified = classifyServiceForPromotion(rawSvc, {
        hotelKnownPaidUnitPrices,
      });
      const sid = String(classified.id);

      if (!allRoomServicesMap.has(sid)) {
        allRoomServicesMap.set(sid, {
          id: sid,
          name: classified.name,
          unit: classified.unit,
          basePrice: classified.basePrice,
          isComplimentary: classified.isComplimentary,
          exclusionReason: classified.exclusionReason,
        });
      }

      if (classified.eligibleForServicePromotion && classified.basePrice > 0) {
        const prevBillable = billableRoomServicesMap.get(sid);
        const nextItem = {
          id: sid,
          name: classified.name,
          unit: classified.unit,
          basePrice:
            prevBillable && prevBillable.basePrice < classified.basePrice
              ? prevBillable.basePrice
              : classified.basePrice,
          isComplimentary: false,
        };
        billableRoomServicesMap.set(sid, nextItem);
        allRoomServicesMap.set(sid, {
          ...nextItem,
          exclusionReason: null,
        });
      }
    }
  }

  if (params.resolvedServiceSelectionMode === 'ALL_ROOM_SERVICES') {
    if (params.hasCatalogRooms && billableRoomServicesMap.size === 0) {
      throw new BadRequestException(
        'Các loại phòng tương ứng đã chọn chỉ có dịch vụ miễn phí mặc định và không có dịch vụ trả phí nào (> 0đ) nên không thể tạo chương trình giảm giá dịch vụ.',
      );
    }
    const selectedServicesList = [...billableRoomServicesMap.values()];
    return {
      selectedServicesList,
      resolvedTargetServiceIds:
        selectedServicesList.length > 0 ? selectedServicesList.map((s) => s.id) : null,
    };
  }

  const rawSvcIds = (Array.isArray(params.targetServiceIds) ? params.targetServiceIds : [])
    .map((s) => String(s).trim())
    .filter(Boolean);
  const uniqueSvcIds = [...new Set(rawSvcIds)];

  if (uniqueSvcIds.length === 0) {
    throw new BadRequestException(
      'Chương trình giảm giá dịch vụ bắt buộc phải chọn ít nhất 1 dịch vụ có trả phí từ các loại phòng tương ứng.',
    );
  }

  const selectedServicesList: Array<{
    id: string;
    name: string;
    unit: string;
    basePrice: number;
    isComplimentary: boolean;
  }> = [];

  if (params.hasCatalogRooms) {
    for (const sid of uniqueSvcIds) {
      const foundInRooms = allRoomServicesMap.get(sid);
      if (!foundInRooms) {
        throw new BadRequestException(
          `Dịch vụ #${sid} không được cung cấp ở các loại phòng tương ứng đã chọn.`,
        );
      }
      const billableEntry = billableRoomServicesMap.get(sid);
      if (!billableEntry || foundInRooms.isComplimentary || foundInRooms.basePrice <= 0) {
        throw new BadRequestException(
          `Dịch vụ "${foundInRooms.name}" là dịch vụ miễn phí / mặc định đã có sẵn (0đ) trên loại phòng đã chọn nên không được phép đưa vào chương trình giảm giá dịch vụ. Chỉ được phép tạo chương trình giảm giá cho các dịch vụ có trả phí.`,
        );
      }
      selectedServicesList.push(billableEntry);
    }
  } else if (params.querySource?.query) {
    const numericSvcs = uniqueSvcIds.filter((s) => /^\d+$/.test(s));
    if (numericSvcs.length > 0) {
      const ph = numericSvcs.map(() => '?').join(',');
      let svcRows: Array<{
        id: string | number;
        hotelId: string | number | null;
        name?: string;
        unit?: string;
        basePrice?: number | string;
        isComplimentary?: boolean | number;
        isGlobalComplimentary?: boolean | number;
        serviceType?: string;
      }> = [];
      try {
        svcRows = (await params.querySource.query(
          `SELECT id, hotel_id AS hotelId, name, unit, base_price AS basePrice,
                  is_complimentary AS isComplimentary,
                  is_global_complimentary AS isGlobalComplimentary,
                  service_type AS serviceType
           FROM room_services WHERE id IN (${ph})`,
          numericSvcs,
        )) as typeof svcRows;
      } catch {
        svcRows = (await params.querySource.query(
          `SELECT id, hotel_id AS hotelId, name, unit, base_price AS basePrice,
                  is_complimentary AS isComplimentary
           FROM room_services WHERE id IN (${ph})`,
          numericSvcs,
        )) as typeof svcRows;
      }

      if (
        Array.isArray(svcRows) &&
        svcRows.length > 0 &&
        (svcRows.some((s) => s.hotelId !== null && String(s.hotelId) !== String(params.hotelId)) ||
          svcRows.length !== new Set(numericSvcs).size)
      ) {
        throw new ForbiddenException('Một hoặc nhiều dịch vụ mục tiêu thuộc khách sạn khác.');
      }

      for (const sr of svcRows || []) {
        const classified = classifyServiceForPromotion({
          id: String(sr.id),
          name: String(sr.name || `Dịch vụ #${sr.id}`),
          unit: String(sr.unit || 'lần'),
          basePrice: Math.max(0, Number(sr.basePrice || 0)),
          isComplimentary: Boolean(Number(sr.isComplimentary ?? 0)),
          isCatalogComplimentary: Boolean(Number(sr.isComplimentary ?? 0)),
          isGlobalComplimentary: Boolean(Number(sr.isGlobalComplimentary ?? 0)),
          serviceType: sr.serviceType ? String(sr.serviceType) : 'ADD_ON',
        });
        if (!classified.eligibleForServicePromotion || classified.basePrice <= 0) {
          throw new BadRequestException(
            `Dịch vụ "${classified.name}" là dịch vụ miễn phí / mặc định không trả phí (0đ), không được phép đưa vào chương trình giảm giá dịch vụ.`,
          );
        }
        selectedServicesList.push({
          id: classified.id,
          name: classified.name,
          unit: classified.unit,
          basePrice: classified.basePrice,
          isComplimentary: false,
        });
      }
    }
  }

  return {
    selectedServicesList,
    resolvedTargetServiceIds: uniqueSvcIds,
  };
}

/**
 * Kiểm tra lại tại thời điểm kích hoạt (approveAndActivateCampaign):
 * Chỉ chặn nếu dịch vụ thực sự là dịch vụ miễn phí mặc định hoàn toàn (0đ) trên tất cả phòng áp dụng;
 * Dịch vụ trả phí có tặng suất đầu trên Suite (INCLUDED_QUOTA + đơn giá trả phí > 0đ) luôn hợp lệ 100%.
 */
export function assertServiceCampaignHasNoComplimentaryTargetsOnActivation(params: {
  targetServiceIds?: string[] | null;
  scopedRoomIds?: string[] | null;
  catalogRooms: PromotionCatalogRoomInput[];
}): void {
  if (!params.catalogRooms || params.catalogRooms.length === 0) return;

  const scopedSet =
    Array.isArray(params.scopedRoomIds) && params.scopedRoomIds.length > 0
      ? new Set(params.scopedRoomIds.map(String))
      : null;

  const relevantRooms = scopedSet
    ? params.catalogRooms.filter((r) => scopedSet.has(String(r.id)))
    : params.catalogRooms;

  if (relevantRooms.length === 0) return;

  const enriched = enrichCatalogRoomsWithPaidServicePolicy(relevantRooms);
  const billableIds = new Set(enriched.billableServices.map((s) => String(s.id)));

  if (!Array.isArray(params.targetServiceIds) || params.targetServiceIds.length === 0) {
    if (billableIds.size === 0) {
      throw new BadRequestException(
        'Không thể kích hoạt chương trình giảm giá dịch vụ: các loại phòng áp dụng hiện chỉ có dịch vụ miễn phí mặc định, không có dịch vụ trả phí nào (> 0đ).',
      );
    }
    return;
  }

  for (const rawId of params.targetServiceIds) {
    const sid = String(rawId);
    if (!billableIds.has(sid)) {
      const matchedName =
        enriched.rooms
          .flatMap((r) => r.services)
          .find((s) => String(s.id) === sid)?.name || `#${sid}`;
      throw new BadRequestException(
        `Không thể kích hoạt chương trình giảm giá dịch vụ: dịch vụ "${matchedName}" là dịch vụ miễn phí / mặc định không trả phí trên các loại phòng áp dụng.`,
      );
    }
  }
}
