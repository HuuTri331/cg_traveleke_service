import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { RoomService, ServiceType } from '../services/entities/room-service.entity';
import { RoomServiceAssignment } from './entities/room-service-assignment.entity';
import { ServiceCatalogRecord } from '../promotions/promotion-engine';

export type RoomServiceOfferMode =
  | 'NOT_OFFERED'
  | 'GLOBAL_INCLUDED'
  | 'INCLUDED_ALL'
  | 'INCLUDED_QUOTA'
  | 'PAID_ADDON';

export type ActiveRoomServiceOfferMode = Exclude<RoomServiceOfferMode, 'NOT_OFFERED'>;

export type RoomServiceQuotaCycle = 'PER_NIGHT' | 'PER_STAY' | 'UNLIMITED';

export type RoomServiceBenefitSource = 'HOTEL_COMMON' | 'ROOM_TIER';

export const DEFAULT_MIN_INCLUDED_SERVICES: 2 | 3 = 3;

export interface RoomServiceTierAssignmentInput {
  serviceId: number;
  offerMode: RoomServiceOfferMode;
  includedQuantity?: number | null;
  quotaCycle?: RoomServiceQuotaCycle | null;
  allowExtraPurchase?: boolean;
  customPrice?: number | null;
  maxQuantityOverride?: number | null;
}

export interface EffectiveRoomTierServiceItem {
  id: number;
  serviceId: number;
  name: string;
  description: string | null;
  unit: string;
  benefitSource: RoomServiceBenefitSource;
  offerMode: ActiveRoomServiceOfferMode;
  isGlobalComplimentary: boolean;
  isComplimentary: boolean;
  serviceType: ServiceType;
  includedQuantity: number | null;
  quotaCycle: RoomServiceQuotaCycle | null;
  allowExtraPurchase: boolean;
  canPurchase: boolean;
  purchaseBlockedReason: string | null;
  basePrice: number;
  customPrice: number | null;
  effectiveUnitPrice: number | null;
  maxQuantity: number | null;
  version: number;
  category: {
    id: number;
    code: string;
    name: string;
    icon: string | null;
  } | null;
}

export interface PreBookingServiceSelectionInput {
  serviceId: string;
  /** Luồng cũ: số đơn vị mua thêm trả phí */
  quantity?: number;
  /** Hợp đồng mới (1 phòng): tổng số suất khách muốn dùng (gồm cả phần tặng + mua vượt) */
  totalQuantity?: number;
  /** Hợp đồng mới (nhiều phòng): tổng số suất khách muốn dùng tách riêng từng phòng, chống bù chéo */
  roomQuantities?: number[];
}

export interface ResolvedTierServiceBreakdown {
  serviceId: string;
  serviceName: string;
  categoryName: string | null;
  unit: string;
  benefitSource: RoomServiceBenefitSource;
  offerMode: ActiveRoomServiceOfferMode;
  quotaCycle: RoomServiceQuotaCycle | null;
  includedPerRoomPerCycle: number | null;
  includedUnitsTotal: number;
  totalDesiredUnits: number;
  unusedIncludedUnits: number;
  payableExtraUnits: number;
  canPurchaseExtra: boolean;
  basePrice: number;
  effectiveUnitPrice: number | null;
  version: number;
  perRoomBreakdown?: Array<{
    roomIndex: number;
    includedUnits: number;
    desiredUnits: number;
    unusedIncludedUnits: number;
    payableExtraUnits: number;
  }>;
}

export interface RoomPolicyImpactItem {
  roomId: string;
  roomName: string;
  includedBefore: number;
  includedAfter: number;
  minRequired: 2 | 3;
  willDropBelowMinimum: boolean;
  missingCount: number;
}

export function normalizeMinIncludedServices(raw: unknown): 2 | 3 {
  const num = Number(raw);
  if (num === 2) return 2;
  return DEFAULT_MIN_INCLUDED_SERVICES;
}

export function validateMinIncludedServicesInput(raw: unknown): 2 | 3 {
  const num = Number(raw);
  if (num !== 2 && num !== 3) {
    throw new BadRequestException(
      'Mức dịch vụ đã bao gồm tối thiểu của khách sạn (minIncludedServices) chỉ cho phép chọn 2 hoặc 3.',
    );
  }
  return num;
}

export function isGlobalHotelComplimentaryService(
  svc?: Partial<RoomService> | null,
): boolean {
  if (!svc) return false;
  return Boolean(svc.isGlobalComplimentary);
}

export function inferActiveOfferMode(
  assignment: Partial<RoomServiceAssignment>,
  svc: Partial<RoomService>,
): ActiveRoomServiceOfferMode {
  if (isGlobalHotelComplimentaryService(svc)) {
    return 'GLOBAL_INCLUDED';
  }
  const explicitMode = assignment.offerMode;
  if (
    explicitMode === 'GLOBAL_INCLUDED' ||
    explicitMode === 'INCLUDED_ALL' ||
    explicitMode === 'INCLUDED_QUOTA' ||
    explicitMode === 'PAID_ADDON'
  ) {
    return explicitMode;
  }
  if (Boolean(assignment.isComplimentary)) {
    if (
      assignment.includedQuantity !== null &&
      assignment.includedQuantity !== undefined &&
      Number(assignment.includedQuantity) > 0
    ) {
      return 'INCLUDED_QUOTA';
    }
    return 'INCLUDED_ALL';
  }
  return 'PAID_ADDON';
}

export function isOfferModeCountedAsIncluded(
  mode: RoomServiceOfferMode | ActiveRoomServiceOfferMode,
): boolean {
  return (
    mode === 'GLOBAL_INCLUDED' ||
    mode === 'INCLUDED_ALL' ||
    mode === 'INCLUDED_QUOTA'
  );
}

function assertServiceBelongsToHotelAndActive(
  svc: RoomService | undefined,
  hotelId: string | number,
  forbidInactiveMessage: string,
): asserts svc is RoomService {
  if (
    !svc ||
    (svc.hotelId !== null &&
      svc.hotelId !== undefined &&
      String(svc.hotelId) !== String(hotelId))
  ) {
    throw new ForbiddenException(
      'Một hoặc nhiều dịch vụ gán cho phòng không tồn tại hoặc thuộc khách sạn khác.',
    );
  }
  if (svc.status && svc.status !== 'ACTIVE') {
    throw new BadRequestException(forbidInactiveMessage);
  }
}

function resolvePositiveUnitPriceOrNull(
  customPrice: number | null | undefined,
  basePrice: number | string | null | undefined,
): number | null {
  if (customPrice !== null && customPrice !== undefined) {
    const c = Math.round(Number(customPrice));
    if (Number.isFinite(c) && c > 0) return c;
  }
  const b = Math.round(Number(basePrice ?? 0));
  if (Number.isFinite(b) && b > 0) return b;
  return null;
}

/**
 * LUỒNG 1 (ĐỘC LẬP): Cấu hình quyền lợi hạng phòng theo 3 nhóm (Miễn phí chung · Đã gồm theo hạng · Bán thêm)
 * Kiểm tra chặt mức tối thiểu 2 hoặc 3 dịch vụ đã bao gồm (không đếm dịch vụ chỉ bán thêm).
 */
export function buildTieredRoomServiceAssignments(params: {
  roomId?: number;
  hotelId: string | number;
  minIncludedServices: 2 | 3;
  globalComplimentaryServices: RoomService[];
  requestedAssignments: RoomServiceTierAssignmentInput[];
  servicesById: Map<number, RoomService>;
  existingAssignmentsByServiceId?: Map<number, RoomServiceAssignment>;
}): Array<Partial<RoomServiceAssignment>> {
  const {
    roomId,
    hotelId,
    minIncludedServices,
    globalComplimentaryServices,
    requestedAssignments,
    servicesById,
    existingAssignmentsByServiceId,
  } = params;

  const seenRequestedIds = new Set<number>();
  for (const item of requestedAssignments) {
    const sId = Number(item.serviceId);
    if (!Number.isInteger(sId) || sId <= 0) {
      throw new BadRequestException('Mã dịch vụ (serviceId) không hợp lệ.');
    }
    if (seenRequestedIds.has(sId)) {
      throw new BadRequestException(
        `Dịch vụ #${sId} bị cấu hình trùng lặp nhiều lần trên cùng hạng phòng.`,
      );
    }
    seenRequestedIds.add(sId);
  }

  const activeGlobals = globalComplimentaryServices.filter(
    (s) =>
      (!s.status || s.status === 'ACTIVE') &&
      (s.hotelId === null ||
        s.hotelId === undefined ||
        String(s.hotelId) === String(hotelId)) &&
      isGlobalHotelComplimentaryService(s),
  );
  const globalIdSet = new Set(activeGlobals.map((s) => Number(s.id)));

  // Chặn việc cố tình gỡ hoặc chuyển dịch vụ miễn phí chung của khách sạn thành trả phí ở riêng một phòng
  for (const req of requestedAssignments) {
    const sId = Number(req.serviceId);
    if (globalIdSet.has(sId)) {
      if (req.offerMode === 'NOT_OFFERED' || req.offerMode === 'PAID_ADDON') {
        const gSvc = activeGlobals.find((g) => Number(g.id) === sId);
        throw new BadRequestException(
          `Dịch vụ "${gSvc?.name || `#${sId}`}" là quyền lợi miễn phí chung của toàn khách sạn nên đã được khóa cho mọi hạng phòng, không thể bỏ riêng hoặc chuyển sang bán thêm tại một phòng.`,
        );
      }
    }
  }

  const resultByServiceId = new Map<number, Partial<RoomServiceAssignment>>();

  // 1. Khóa toàn bộ dịch vụ miễn phí chung của khách sạn
  for (const gSvc of activeGlobals) {
    const sId = Number(gSvc.id);
    const prev = existingAssignmentsByServiceId?.get(sId);
    resultByServiceId.set(sId, {
      ...(roomId !== undefined ? { roomId } : {}),
      serviceId: sId,
      isComplimentary: true,
      offerMode: 'GLOBAL_INCLUDED',
      includedQuantity: null,
      quotaCycle: 'UNLIMITED',
      allowExtraPurchase: false,
      customPrice: null,
      maxQuantityOverride: null,
      version: prev?.version ? Number(prev.version) + 1 : 1,
    });
  }

  // 2. Xử lý quyền lợi riêng theo hạng phòng & dịch vụ bán thêm
  for (const req of requestedAssignments) {
    const sId = Number(req.serviceId);
    if (globalIdSet.has(sId)) {
      continue;
    }

    const svc = servicesById.get(sId);
    assertServiceBelongsToHotelAndActive(
      svc,
      hotelId,
      'Không thể gắn dịch vụ đang bị khóa / tạm ngưng (INACTIVE) vào hạng phòng.',
    );

    if (req.offerMode === 'NOT_OFFERED') {
      continue;
    }

    const prev = existingAssignmentsByServiceId?.get(sId);
    const nextVersion = prev?.version ? Number(prev.version) + 1 : 1;

    if (req.offerMode === 'INCLUDED_ALL' || req.offerMode === 'GLOBAL_INCLUDED') {
      resultByServiceId.set(sId, {
        ...(roomId !== undefined ? { roomId } : {}),
        serviceId: sId,
        isComplimentary: true,
        offerMode: 'INCLUDED_ALL',
        includedQuantity: null,
        quotaCycle: 'UNLIMITED',
        allowExtraPurchase: false,
        customPrice: null,
        maxQuantityOverride: null,
        version: nextVersion,
      });
      continue;
    }

    if (req.offerMode === 'INCLUDED_QUOTA') {
      const qty = Number(req.includedQuantity);
      if (!Number.isInteger(qty) || qty < 1) {
        throw new BadRequestException(
          `Dịch vụ "${svc.name}" ở chế độ bao gồm theo định mức phải có số suất miễn phí (includedQuantity) từ 1 trở lên.`,
        );
      }
      const cycle = req.quotaCycle || 'PER_NIGHT';
      if (cycle !== 'PER_NIGHT' && cycle !== 'PER_STAY') {
        throw new BadRequestException(
          `Chu kỳ định mức (quotaCycle) của dịch vụ "${svc.name}" phải là PER_NIGHT (mỗi đêm) hoặc PER_STAY (mỗi kỳ lưu trú).`,
        );
      }
      const isIntrinsicPaidCatalogService =
        !Boolean(svc.isComplimentary) &&
        !Boolean(svc.isGlobalComplimentary) &&
        Number(svc.basePrice || 0) > 0;
      const allowExtra =
        req.allowExtraPurchase !== undefined
          ? Boolean(req.allowExtraPurchase)
          : isIntrinsicPaidCatalogService;
      let normalizedCustomPrice: number | null = null;
      if (req.customPrice !== null && req.customPrice !== undefined) {
        const cp = Math.round(Number(req.customPrice));
        if (!Number.isFinite(cp) || cp < 0) {
          throw new BadRequestException(
            `Giá đơn vị mua vượt (customPrice) của dịch vụ "${svc.name}" không hợp lệ.`,
          );
        }
        if (cp > 0) normalizedCustomPrice = cp;
      } else if (allowExtra && prev?.customPrice !== null && prev?.customPrice !== undefined && Number(prev.customPrice) > 0) {
        // Giữ giá riêng cũ nếu người dùng không sửa trường customPrice
        normalizedCustomPrice = Math.round(Number(prev.customPrice));
      }

      if (allowExtra) {
        const effectiveExtraPrice = resolvePositiveUnitPriceOrNull(
          normalizedCustomPrice,
          svc.basePrice,
        );
        if (!effectiveExtraPrice || effectiveExtraPrice <= 0) {
          throw new BadRequestException(
            `Dịch vụ "${svc.name}" cho phép khách mua thêm vượt định mức nhưng chưa có đơn giá hợp lệ (> 0đ). Vui lòng nhập đơn giá vượt hoặc đặt giá cơ bản cho dịch vụ.`,
          );
        }
      } else {
        normalizedCustomPrice = null;
      }

      const maxQtyOverride =
        req.maxQuantityOverride !== null &&
        req.maxQuantityOverride !== undefined &&
        Number(req.maxQuantityOverride) > 0
          ? Math.floor(Number(req.maxQuantityOverride))
          : null;

      resultByServiceId.set(sId, {
        ...(roomId !== undefined ? { roomId } : {}),
        serviceId: sId,
        isComplimentary: true,
        offerMode: 'INCLUDED_QUOTA',
        includedQuantity: qty,
        quotaCycle: cycle,
        allowExtraPurchase: allowExtra,
        customPrice: normalizedCustomPrice,
        maxQuantityOverride: maxQtyOverride,
        version: nextVersion,
      });
      continue;
    }

    if (req.offerMode === 'PAID_ADDON') {
      let normalizedCustomPrice: number | null = null;
      if (req.customPrice !== null && req.customPrice !== undefined) {
        const cp = Math.round(Number(req.customPrice));
        if (!Number.isFinite(cp) || cp <= 0) {
          throw new BadRequestException(
            `Giá bán thêm riêng (customPrice) của dịch vụ "${svc.name}" phải lớn hơn 0đ.`,
          );
        }
        normalizedCustomPrice = cp;
      } else if (
        prev?.customPrice !== null &&
        prev?.customPrice !== undefined &&
        Number(prev.customPrice) > 0
      ) {
        normalizedCustomPrice = Math.round(Number(prev.customPrice));
      }

      const effectivePrice = resolvePositiveUnitPriceOrNull(
        normalizedCustomPrice,
        svc.basePrice,
      );
      if (!effectivePrice || effectivePrice <= 0) {
        throw new BadRequestException(
          `Dịch vụ "${svc.name}" đang có đơn giá 0đ nên không thể mở ở chế độ Bán thêm thu phí (hãy đặt giá cơ bản > 0đ, nhập giá bán riêng cho hạng phòng, hoặc chọn Đã bao gồm miễn phí).`,
        );
      }

      const maxQtyOverride =
        req.maxQuantityOverride !== null &&
        req.maxQuantityOverride !== undefined &&
        Number(req.maxQuantityOverride) > 0
          ? Math.floor(Number(req.maxQuantityOverride))
          : null;

      resultByServiceId.set(sId, {
        ...(roomId !== undefined ? { roomId } : {}),
        serviceId: sId,
        isComplimentary: false,
        offerMode: 'PAID_ADDON',
        includedQuantity: null,
        quotaCycle: null,
        allowExtraPurchase: true,
        customPrice: normalizedCustomPrice,
        maxQuantityOverride: maxQtyOverride,
        version: nextVersion,
      });
      continue;
    }

    throw new BadRequestException(
      `Chế độ dịch vụ (offerMode="${String(req.offerMode)}") không hợp lệ.`,
    );
  }

  // 3. Kiểm tra mức tối thiểu dịch vụ đã bao gồm (CHỈ đếm dịch vụ chung + quyền lợi đã gồm theo hạng, KHÔNG đếm dịch vụ bán thêm)
  const allPersisted = [...resultByServiceId.values()];
  const includedCount = allPersisted.filter((a) =>
    isOfferModeCountedAsIncluded(a.offerMode || 'PAID_ADDON'),
  ).length;

  if (includedCount < minIncludedServices) {
    const missing = minIncludedServices - includedCount;
    throw new BadRequestException(
      `MIN_INCLUDED_SERVICES_NOT_MET: Hạng phòng hiện mới có ${includedCount}/${minIncludedServices} dịch vụ đã bao gồm tối thiểu theo chính sách khách sạn (còn thiếu ${missing} dịch vụ đã bao gồm; lưu ý dịch vụ chỉ bán thêm không được tính vào mức tối thiểu).`,
    );
  }

  return allPersisted;
}

/**
 * LUỒNG 2 (ĐỘC LẬP — TƯƠNG THÍCH NGƯỢC): Dành riêng cho caller cũ chỉ truyền `serviceIds: number[]`.
 * Tách biệt hoàn toàn khỏi Luồng 1 để bảo toàn 100% hợp đồng và toàn bộ unit test cũ,
 * đồng thời giữ lại customPrice/định mức sẵn có nếu người dùng không sửa giá.
 */
export function buildLegacyServiceIdsAssignments(params: {
  roomId: number;
  hotelId: string | number;
  cleanServiceIds: number[];
  foundServices: RoomService[];
  existingAssignmentsByServiceId?: Map<number, RoomServiceAssignment>;
  forbidInactiveMessage: string;
}): Array<Partial<RoomServiceAssignment>> {
  const {
    roomId,
    hotelId,
    cleanServiceIds,
    foundServices,
    existingAssignmentsByServiceId,
    forbidInactiveMessage,
  } = params;

  if (
    foundServices.length !== cleanServiceIds.length ||
    foundServices.some(
      (s) =>
        s.hotelId !== null &&
        s.hotelId !== undefined &&
        String(s.hotelId) !== String(hotelId),
    )
  ) {
    throw new ForbiddenException(
      'Một hoặc nhiều dịch vụ gán cho phòng không tồn tại hoặc thuộc khách sạn khác.',
    );
  }

  if (foundServices.some((s) => s.status && s.status !== 'ACTIVE')) {
    throw new BadRequestException(forbidInactiveMessage);
  }

  const svcMap = new Map(foundServices.map((s) => [Number(s.id), s]));
  return cleanServiceIds.map((sId) => {
    const svc = svcMap.get(sId);
    const prev = existingAssignmentsByServiceId?.get(sId);
    if (prev) {
      const preservedFields: Partial<RoomServiceAssignment> = {
        roomId,
        serviceId: sId,
        isComplimentary: Boolean(prev.isComplimentary),
      };
      if (prev.customPrice !== undefined && prev.customPrice !== null) {
        preservedFields.customPrice = prev.customPrice;
      }
      if (prev.offerMode !== undefined) {
        preservedFields.offerMode = prev.offerMode;
      }
      if (prev.includedQuantity !== undefined && prev.includedQuantity !== null) {
        preservedFields.includedQuantity = prev.includedQuantity;
      }
      if (prev.quotaCycle !== undefined && prev.quotaCycle !== null) {
        preservedFields.quotaCycle = prev.quotaCycle;
      }
      if (prev.allowExtraPurchase !== undefined) {
        preservedFields.allowExtraPurchase = prev.allowExtraPurchase;
      }
      return preservedFields;
    }

    const isComp = Boolean(
      svc?.isComplimentary && Number(svc?.basePrice || 0) === 0,
    );
    return {
      roomId,
      serviceId: sId,
      isComplimentary: isComp,
    };
  });
}

/**
 * LUỒNG 3 (ĐỘC LẬP — ĐỌC HỢP NHẤT): Hợp nhất quyền miễn phí chung của khách sạn với quyền riêng của hạng phòng.
 * Loại bỏ dịch vụ ngừng hoạt động, thuộc khách sạn khác hoặc không gắn cho hạng phòng này.
 * Tuyệt đối không fallback sang toàn bộ dịch vụ thu phí của khách sạn.
 */
export function mergeEffectiveRoomTierCatalog(params: {
  hotelId?: string | number | null;
  globalComplimentaryServices?: RoomService[];
  roomAssignments: RoomServiceAssignment[];
}): EffectiveRoomTierServiceItem[] {
  const {
    hotelId,
    globalComplimentaryServices = [],
    roomAssignments = [],
  } = params;

  const byServiceId = new Map<number, EffectiveRoomTierServiceItem>();

  const isEligibleServiceForHotel = (svc?: RoomService | null): svc is RoomService => {
    if (!svc) return false;
    if (svc.status && svc.status !== 'ACTIVE') return false;
    if (
      hotelId !== undefined &&
      hotelId !== null &&
      String(hotelId) !== '' &&
      svc.hotelId !== null &&
      svc.hotelId !== undefined &&
      String(svc.hotelId) !== String(hotelId)
    ) {
      return false;
    }
    return true;
  };

  // 1. Nạp dịch vụ miễn phí chung của khách sạn trước
  for (const gSvc of globalComplimentaryServices) {
    if (!isEligibleServiceForHotel(gSvc)) continue;
    if (!isGlobalHotelComplimentaryService(gSvc)) continue;
    const sId = Number(gSvc.id);
    byServiceId.set(sId, {
      id: sId,
      serviceId: sId,
      name: gSvc.name,
      description: gSvc.description ?? null,
      unit: gSvc.unit || 'lần',
      benefitSource: 'HOTEL_COMMON',
      offerMode: 'GLOBAL_INCLUDED',
      isGlobalComplimentary: true,
      isComplimentary: true,
      serviceType: ServiceType.INCLUDED,
      includedQuantity: null,
      quotaCycle: 'UNLIMITED',
      allowExtraPurchase: false,
      canPurchase: false,
      purchaseBlockedReason: 'Đã bao gồm miễn phí chung cho mọi hạng phòng tại khách sạn',
      basePrice: 0,
      customPrice: null,
      effectiveUnitPrice: null,
      maxQuantity: null,
      version: 1,
      category: gSvc.category
        ? {
            id: gSvc.category.id,
            code: gSvc.category.code,
            name: gSvc.category.name,
            icon: gSvc.category.icon,
          }
        : null,
    });
  }

  // 2. Hợp nhất cấu hình riêng theo hạng phòng
  for (const rsa of roomAssignments) {
    const svc = rsa.service;
    if (!isEligibleServiceForHotel(svc)) continue;
    const sId = Number(svc.id);

    // Nếu là dịch vụ miễn phí chung của khách sạn thì luôn khóa ở GLOBAL_INCLUDED
    if (byServiceId.has(sId) && byServiceId.get(sId)!.offerMode === 'GLOBAL_INCLUDED') {
      const existingGlobal = byServiceId.get(sId)!;
      existingGlobal.version = Number(rsa.version ?? existingGlobal.version ?? 1);
      continue;
    }

    if ((rsa.offerMode as string | undefined) === 'NOT_OFFERED') {
      continue;
    }

    const offerMode = inferActiveOfferMode(rsa, svc);
    const benefitSource: RoomServiceBenefitSource =
      offerMode === 'GLOBAL_INCLUDED' ? 'HOTEL_COMMON' : 'ROOM_TIER';
    const basePriceNum = Math.max(0, Math.round(Number(svc.basePrice ?? 0)));
    const customPriceNum =
      rsa.customPrice !== null &&
      rsa.customPrice !== undefined &&
      Number(rsa.customPrice) > 0
        ? Math.round(Number(rsa.customPrice))
        : null;

    let includedQuantity: number | null = null;
    let quotaCycle: RoomServiceQuotaCycle | null = null;
    let allowExtraPurchase = false;
    let canPurchase = false;
    let purchaseBlockedReason: string | null = null;
    let effectiveUnitPrice: number | null = null;
    let isComplimentary = false;
    let mappedServiceType: ServiceType = svc.serviceType || ServiceType.ADD_ON;

    if (offerMode === 'GLOBAL_INCLUDED' || offerMode === 'INCLUDED_ALL') {
      isComplimentary = true;
      quotaCycle = 'UNLIMITED';
      allowExtraPurchase = false;
      canPurchase = false;
      purchaseBlockedReason =
        offerMode === 'GLOBAL_INCLUDED'
          ? 'Đã bao gồm miễn phí chung cho mọi hạng phòng'
          : 'Đã bao gồm miễn phí trọn gói theo hạng phòng';
      effectiveUnitPrice = null;
      mappedServiceType = ServiceType.INCLUDED;
    } else if (offerMode === 'INCLUDED_QUOTA') {
      isComplimentary = true;
      includedQuantity = Math.max(1, Math.floor(Number(rsa.includedQuantity ?? 1)));
      quotaCycle =
        rsa.quotaCycle === 'PER_STAY' ? 'PER_STAY' : 'PER_NIGHT';
      const candidateExtraPrice = resolvePositiveUnitPriceOrNull(
        customPriceNum,
        basePriceNum,
      );
      allowExtraPurchase = Boolean(rsa.allowExtraPurchase) && candidateExtraPrice !== null;
      canPurchase = allowExtraPurchase;
      effectiveUnitPrice = canPurchase ? candidateExtraPrice : null;
      purchaseBlockedReason = canPurchase
        ? null
        : 'Chỉ cung cấp trong định mức miễn phí đã bao gồm của hạng phòng, không mở bán vượt định mức';
      mappedServiceType = ServiceType.QUOTA;
    } else {
      // PAID_ADDON
      const candidatePrice = resolvePositiveUnitPriceOrNull(
        customPriceNum,
        basePriceNum,
      );
      isComplimentary = false;
      includedQuantity = null;
      quotaCycle = null;
      allowExtraPurchase = candidatePrice !== null;
      canPurchase = candidatePrice !== null;
      effectiveUnitPrice = candidatePrice;
      purchaseBlockedReason = canPurchase
        ? null
        : 'Dịch vụ chưa có đơn giá bán hợp lệ cho hạng phòng này';
      mappedServiceType = ServiceType.ADD_ON;
    }

    const resolvedMaxQty =
      rsa.maxQuantityOverride !== null &&
      rsa.maxQuantityOverride !== undefined &&
      Number(rsa.maxQuantityOverride) > 0
        ? Number(rsa.maxQuantityOverride)
        : svc.maxQuantity !== null &&
            svc.maxQuantity !== undefined &&
            Number(svc.maxQuantity) > 0
          ? Number(svc.maxQuantity)
          : null;

    byServiceId.set(sId, {
      id: sId,
      serviceId: sId,
      name: svc.name,
      description: svc.description ?? null,
      unit: svc.unit || 'lần',
      benefitSource,
      offerMode,
      isGlobalComplimentary: offerMode === 'GLOBAL_INCLUDED',
      isComplimentary,
      serviceType: mappedServiceType,
      includedQuantity,
      quotaCycle,
      allowExtraPurchase,
      canPurchase,
      purchaseBlockedReason,
      basePrice: offerMode === 'PAID_ADDON' && effectiveUnitPrice !== null ? effectiveUnitPrice : basePriceNum,
      customPrice: customPriceNum,
      effectiveUnitPrice,
      maxQuantity: resolvedMaxQty,
      version: Number(rsa.version ?? 1),
      category: svc.category
        ? {
            id: svc.category.id,
            code: svc.category.code,
            name: svc.category.name,
            icon: svc.category.icon,
          }
        : null,
    });
  }

  // Sắp xếp ổn định: Miễn phí chung -> Đã gồm theo hạng -> Định mức theo hạng -> Bán thêm
  const modeRank: Record<ActiveRoomServiceOfferMode, number> = {
    GLOBAL_INCLUDED: 1,
    INCLUDED_ALL: 2,
    INCLUDED_QUOTA: 3,
    PAID_ADDON: 4,
  };

  return [...byServiceId.values()].sort((a, b) => {
    const rDiff = modeRank[a.offerMode] - modeRank[b.offerMode];
    if (rDiff !== 0) return rDiff;
    return a.id - b.id;
  });
}

/**
 * LUỒNG 4 (ĐỘC LẬP — TÍNH ĐỊNH MỨC & PHẦN VƯỢT TRƯỚC THANH TOÁN):
 * Dùng chung duy nhất cho cả Báo giá (`POST /promotions/quotes`) và Phiên thanh toán (`POST /payments/checkout-sessions`).
 * - Chặn dịch vụ không được cung cấp cho hạng phòng.
 * - Tính đúng số suất miễn phí theo chu kỳ (`PER_NIGHT` vs `PER_STAY`), không bù chéo định mức giữa các phòng.
 * - Chỉ đưa phần vượt phải trả tiền (`payableExtraUnits`) sang tính tiền & tính khuyến mãi.
 */
export function resolvePreBookingTierServiceSelections(params: {
  hotelId: string;
  roomId: string;
  roomName: string;
  roomCount: number;
  nightsCount: number;
  effectiveCatalog: EffectiveRoomTierServiceItem[];
  selectedServices?: PreBookingServiceSelectionInput[];
}): {
  payableSelections: Array<{ serviceId: string; quantity: number }>;
  payableCatalogMap: Map<string, ServiceCatalogRecord>;
  tierBreakdowns: ResolvedTierServiceBreakdown[];
} {
  const roomCount = Math.max(1, Math.floor(Number(params.roomCount || 1)));
  const nightsCount = Math.max(1, Math.floor(Number(params.nightsCount || 1)));
  const catalogById = new Map<string, EffectiveRoomTierServiceItem>(
    params.effectiveCatalog.map((item) => [String(item.serviceId), item]),
  );

  // Gom các lựa chọn theo serviceId
  const selectedById = new Map<string, PreBookingServiceSelectionInput>();
  for (const raw of params.selectedServices || []) {
    const sid = String(raw?.serviceId || '').trim();
    if (!sid) continue;
    const offer = catalogById.get(sid);
    if (!offer) {
      throw new BadRequestException(
        `SERVICE_NOT_OFFERED_FOR_ROOM: Dịch vụ #${sid} không được cung cấp cho hạng phòng "${params.roomName}".`,
      );
    }

    const prev = selectedById.get(sid);
    if (!prev) {
      selectedById.set(sid, { ...raw, serviceId: sid });
    } else {
      // Nếu gửi lặp cùng mã dịch vụ trong mảng
      if (Array.isArray(raw.roomQuantities) || Array.isArray(prev.roomQuantities)) {
        throw new BadRequestException(
          `Dịch vụ "${offer.name}" bị gửi trùng lặp nhiều dòng khi dùng roomQuantities.`,
        );
      }
      if (raw.totalQuantity !== undefined || prev.totalQuantity !== undefined) {
        selectedById.set(sid, {
          serviceId: sid,
          totalQuantity:
            Math.max(0, Math.floor(Number(prev.totalQuantity ?? 0))) +
            Math.max(0, Math.floor(Number(raw.totalQuantity ?? 0))),
        });
      } else {
        selectedById.set(sid, {
          serviceId: sid,
          quantity:
            Math.max(0, Math.floor(Number(prev.quantity ?? 0))) +
            Math.max(0, Math.floor(Number(raw.quantity ?? 0))),
        });
      }
    }
  }

  const payableSelections: Array<{ serviceId: string; quantity: number }> = [];
  const payableCatalogMap = new Map<string, ServiceCatalogRecord>();
  const tierBreakdowns: ResolvedTierServiceBreakdown[] = [];

  for (const offer of params.effectiveCatalog) {
    const sid = String(offer.serviceId);
    const sel = selectedById.get(sid);

    const includedPerRoom =
      offer.offerMode === 'INCLUDED_QUOTA' && offer.includedQuantity
        ? offer.quotaCycle === 'PER_NIGHT'
          ? offer.includedQuantity * nightsCount
          : offer.includedQuantity
        : 0;
    const includedUnitsTotal = includedPerRoom * roomCount;
    const maxPerRoomAllowed =
      offer.maxQuantity && offer.maxQuantity > 0
        ? offer.quotaCycle === 'PER_NIGHT'
          ? offer.maxQuantity * nightsCount
          : offer.maxQuantity
        : 50;

    if (offer.offerMode === 'GLOBAL_INCLUDED' || offer.offerMode === 'INCLUDED_ALL') {
      if (sel) {
        const requestedLegacyPaid =
          sel.roomQuantities === undefined &&
          sel.totalQuantity === undefined &&
          Number(sel.quantity || 0) > 0;
        if (requestedLegacyPaid) {
          throw new BadRequestException(
            `Dịch vụ "${offer.name}" đã bao gồm miễn phí trọn gói trong hạng phòng "${params.roomName}", không cần và không được tính phí mua thêm.`,
          );
        }
      }
      tierBreakdowns.push({
        serviceId: sid,
        serviceName: offer.name,
        categoryName: offer.category?.name ?? null,
        unit: offer.unit,
        benefitSource: offer.benefitSource,
        offerMode: offer.offerMode,
        quotaCycle: 'UNLIMITED',
        includedPerRoomPerCycle: null,
        includedUnitsTotal: roomCount,
        totalDesiredUnits: roomCount,
        unusedIncludedUnits: 0,
        payableExtraUnits: 0,
        canPurchaseExtra: false,
        basePrice: 0,
        effectiveUnitPrice: null,
        version: offer.version,
      });
      continue;
    }

    if (offer.offerMode === 'INCLUDED_QUOTA') {
      let totalDesiredUnits = includedUnitsTotal;
      let unusedIncludedUnits = 0;
      let payableExtraUnits = 0;
      let perRoomBreakdown: ResolvedTierServiceBreakdown['perRoomBreakdown'];

      if (sel) {
        if (Array.isArray(sel.roomQuantities)) {
          if (sel.roomQuantities.length !== roomCount) {
            throw new BadRequestException(
              `Danh sách số suất theo từng phòng (roomQuantities) của dịch vụ "${offer.name}" phải khớp đúng số phòng đặt (${roomCount} phòng).`,
            );
          }
          totalDesiredUnits = 0;
          unusedIncludedUnits = 0;
          payableExtraUnits = 0;
          perRoomBreakdown = sel.roomQuantities.map((rawQ, idx) => {
            const desired = Math.floor(Number(rawQ));
            if (!Number.isFinite(desired) || desired < 0) {
              throw new BadRequestException(
                `Số suất của dịch vụ "${offer.name}" tại Phòng ${idx + 1} không hợp lệ.`,
              );
            }
            const extra = Math.max(0, desired - includedPerRoom);
            const unused = Math.max(0, includedPerRoom - desired);
            if (extra > 0 && !offer.canPurchase) {
              throw new BadRequestException(
                `QUOTA_EXCEEDED_NO_EXTRA_SALE: Dịch vụ "${offer.name}" trên hạng phòng "${params.roomName}" chỉ bao gồm tối đa ${includedPerRoom} ${offer.unit}/phòng cho kỳ lưu trú này và không cho phép mua vượt định mức.`,
              );
            }
            if (extra > maxPerRoomAllowed) {
              throw new BadRequestException(
                `Dịch vụ "${offer.name}" tại Phòng ${idx + 1} vượt quá số lượng mua thêm tối đa (${maxPerRoomAllowed} ${offer.unit}).`,
              );
            }
            totalDesiredUnits += desired;
            unusedIncludedUnits += unused;
            payableExtraUnits += extra;
            return {
              roomIndex: idx + 1,
              includedUnits: includedPerRoom,
              desiredUnits: desired,
              unusedIncludedUnits: unused,
              payableExtraUnits: extra,
            };
          });
        } else if (sel.totalQuantity !== undefined) {
          if (roomCount > 1) {
            throw new BadRequestException(
              `PER_ROOM_QUOTA_REQUIRED: Khi đặt ${roomCount} phòng cho dịch vụ có định mức "${offer.name}", vui lòng truyền số suất theo từng phòng (roomQuantities) để không gộp/bù chéo định mức giữa các phòng.`,
            );
          }
          const desired = Math.floor(Number(sel.totalQuantity));
          if (!Number.isFinite(desired) || desired < 0) {
            throw new BadRequestException(
              `Tổng số suất chọn cho dịch vụ "${offer.name}" không hợp lệ.`,
            );
          }
          payableExtraUnits = Math.max(0, desired - includedPerRoom);
          unusedIncludedUnits = Math.max(0, includedPerRoom - desired);
          totalDesiredUnits = desired;
          if (payableExtraUnits > 0 && !offer.canPurchase) {
            throw new BadRequestException(
              `QUOTA_EXCEEDED_NO_EXTRA_SALE: Dịch vụ "${offer.name}" trên hạng phòng "${params.roomName}" chỉ bao gồm tối đa ${includedPerRoom} ${offer.unit} cho kỳ lưu trú này và không cho phép mua vượt định mức.`,
            );
          }
          if (payableExtraUnits > maxPerRoomAllowed) {
            throw new BadRequestException(
              `Dịch vụ "${offer.name}" vượt quá số lượng mua thêm tối đa (${maxPerRoomAllowed} ${offer.unit}).`,
            );
          }
          perRoomBreakdown = [
            {
              roomIndex: 1,
              includedUnits: includedPerRoom,
              desiredUnits: desired,
              unusedIncludedUnits,
              payableExtraUnits,
            },
          ];
        } else if (sel.quantity !== undefined) {
          // Luồng cũ: quantity là số đơn vị mua vượt định mức
          const extra = Math.floor(Number(sel.quantity));
          if (!Number.isFinite(extra) || extra <= 0) {
            throw new BadRequestException(
              `Số lượng mua thêm của dịch vụ "${offer.name}" phải lớn hơn 0.`,
            );
          }
          if (!offer.canPurchase) {
            throw new BadRequestException(
              `QUOTA_EXCEEDED_NO_EXTRA_SALE: Dịch vụ "${offer.name}" trên hạng phòng "${params.roomName}" không mở bán mua thêm vượt định mức.`,
            );
          }
          if (extra > maxPerRoomAllowed * roomCount) {
            throw new BadRequestException(
              `Dịch vụ "${offer.name}" vượt quá giới hạn mua thêm tối đa (${maxPerRoomAllowed * roomCount} ${offer.unit}).`,
            );
          }
          payableExtraUnits = extra;
          totalDesiredUnits = includedUnitsTotal + extra;
          unusedIncludedUnits = 0;
        }
      }

      tierBreakdowns.push({
        serviceId: sid,
        serviceName: offer.name,
        categoryName: offer.category?.name ?? null,
        unit: offer.unit,
        benefitSource: offer.benefitSource,
        offerMode: offer.offerMode,
        quotaCycle: offer.quotaCycle,
        includedPerRoomPerCycle: offer.includedQuantity,
        includedUnitsTotal,
        totalDesiredUnits,
        unusedIncludedUnits,
        payableExtraUnits,
        canPurchaseExtra: offer.canPurchase,
        basePrice: offer.basePrice,
        effectiveUnitPrice: offer.effectiveUnitPrice,
        version: offer.version,
        ...(perRoomBreakdown ? { perRoomBreakdown } : {}),
      });

      if (payableExtraUnits > 0 && offer.effectiveUnitPrice && offer.effectiveUnitPrice > 0) {
        payableSelections.push({
          serviceId: sid,
          quantity: payableExtraUnits,
        });
        payableCatalogMap.set(sid, {
          id: offer.serviceId,
          hotelId: params.hotelId,
          roomTypeId: params.roomId,
          name: offer.name,
          unit: offer.unit,
          basePrice: offer.effectiveUnitPrice,
          isComplimentary: false,
          serviceType: 'ADD_ON',
          maxQuantity: offer.maxQuantity,
          status: 'ACTIVE',
          category: offer.category ? { name: offer.category.name } : null,
        });
      }
      continue;
    }

    // PAID_ADDON
    if (!sel) {
      continue;
    }

    if (!offer.canPurchase || !offer.effectiveUnitPrice || offer.effectiveUnitPrice <= 0) {
      throw new BadRequestException(
        `Dịch vụ "${offer.name}" hiện không khả dụng để mua thêm cho hạng phòng "${params.roomName}".`,
      );
    }

    let payableUnits = 0;
    let perRoomBreakdown: ResolvedTierServiceBreakdown['perRoomBreakdown'];

    if (Array.isArray(sel.roomQuantities)) {
      if (sel.roomQuantities.length !== roomCount) {
        throw new BadRequestException(
          `Danh sách số lượng theo từng phòng (roomQuantities) của dịch vụ "${offer.name}" phải khớp đúng số phòng đặt (${roomCount} phòng).`,
        );
      }
      perRoomBreakdown = sel.roomQuantities.map((rawQ, idx) => {
        const q = Math.floor(Number(rawQ));
        if (!Number.isFinite(q) || q < 0) {
          throw new BadRequestException(
            `Số lượng dịch vụ "${offer.name}" tại Phòng ${idx + 1} không hợp lệ.`,
          );
        }
        if (q > maxPerRoomAllowed) {
          throw new BadRequestException(
            `Dịch vụ "${offer.name}" tại Phòng ${idx + 1} chỉ cho phép tối đa ${maxPerRoomAllowed} ${offer.unit}.`,
          );
        }
        payableUnits += q;
        return {
          roomIndex: idx + 1,
          includedUnits: 0,
          desiredUnits: q,
          unusedIncludedUnits: 0,
          payableExtraUnits: q,
        };
      });
    } else if (sel.totalQuantity !== undefined) {
      const q = Math.floor(Number(sel.totalQuantity));
      if (!Number.isFinite(q) || q < 0) {
        throw new BadRequestException(
          `Số lượng chọn cho dịch vụ "${offer.name}" không hợp lệ.`,
        );
      }
      if (q > maxPerRoomAllowed * roomCount) {
        throw new BadRequestException(
          `Dịch vụ "${offer.name}" chỉ cho phép đặt tối đa ${maxPerRoomAllowed * roomCount} ${offer.unit}.`,
        );
      }
      payableUnits = q;
    } else if (sel.quantity !== undefined) {
      const q = Math.floor(Number(sel.quantity));
      if (!Number.isFinite(q) || q <= 0) {
        throw new BadRequestException(
          `Số lượng dịch vụ đi kèm "${offer.name}" phải lớn hơn 0.`,
        );
      }
      if (q > maxPerRoomAllowed * roomCount) {
        throw new BadRequestException(
          `Dịch vụ "${offer.name}" chỉ cho phép đặt tối đa ${maxPerRoomAllowed * roomCount} ${offer.unit}.`,
        );
      }
      payableUnits = q;
    }

    if (payableUnits > 0) {
      tierBreakdowns.push({
        serviceId: sid,
        serviceName: offer.name,
        categoryName: offer.category?.name ?? null,
        unit: offer.unit,
        benefitSource: offer.benefitSource,
        offerMode: 'PAID_ADDON',
        quotaCycle: null,
        includedPerRoomPerCycle: null,
        includedUnitsTotal: 0,
        totalDesiredUnits: payableUnits,
        unusedIncludedUnits: 0,
        payableExtraUnits: payableUnits,
        canPurchaseExtra: true,
        basePrice: offer.basePrice,
        effectiveUnitPrice: offer.effectiveUnitPrice,
        version: offer.version,
        ...(perRoomBreakdown ? { perRoomBreakdown } : {}),
      });

      payableSelections.push({
        serviceId: sid,
        quantity: payableUnits,
      });
      payableCatalogMap.set(sid, {
        id: offer.serviceId,
        hotelId: params.hotelId,
        roomTypeId: params.roomId,
        name: offer.name,
        unit: offer.unit,
        basePrice: offer.effectiveUnitPrice,
        isComplimentary: false,
        serviceType: 'ADD_ON',
        maxQuantity: offer.maxQuantity,
        status: 'ACTIVE',
        category: offer.category ? { name: offer.category.name } : null,
      });
    }
  }

  return {
    payableSelections,
    payableCatalogMap,
    tierBreakdowns,
  };
}

/**
 * LUỒNG 5 (ĐỘC LẬP — ĐÁNH GIÁ TÁC ĐỘNG KHI GỠ / KHÓA / CHUYỂN PHÍ DỊCH VỤ):
 * Tính toán trước xem có hạng phòng nào của khách sạn bị tụt dưới mức tối thiểu dịch vụ đã bao gồm hay không.
 */
export function evaluateServicePolicyImpactOnRooms(params: {
  hotelId: string;
  minIncludedServices: 2 | 3;
  rooms: Array<{ id: string | number; name: string }>;
  allServicesBefore: RoomService[];
  allServicesAfter: RoomService[];
  assignmentsByRoomId: Map<string, RoomServiceAssignment[]>;
  mutatedServiceId: number;
  forceConvertMutatedAssignmentsToPaid?: boolean;
}): {
  minIncludedServices: 2 | 3;
  affectedRooms: RoomPolicyImpactItem[];
  violatingRooms: RoomPolicyImpactItem[];
} {
  const {
    hotelId,
    minIncludedServices,
    rooms,
    allServicesBefore,
    allServicesAfter,
    assignmentsByRoomId,
    mutatedServiceId,
    forceConvertMutatedAssignmentsToPaid = false,
  } = params;

  const svcBeforeMap = new Map(allServicesBefore.map((s) => [Number(s.id), s]));
  const svcAfterMap = new Map(allServicesAfter.map((s) => [Number(s.id), s]));

  const globalsBefore = allServicesBefore.filter((s) =>
    isGlobalHotelComplimentaryService(s),
  );
  const globalsAfter = allServicesAfter.filter((s) =>
    isGlobalHotelComplimentaryService(s),
  );

  const affectedRooms: RoomPolicyImpactItem[] = [];
  const violatingRooms: RoomPolicyImpactItem[] = [];

  for (const room of rooms) {
    const rKey = String(room.id);
    const rawAssignments = assignmentsByRoomId.get(rKey) || [];

    const hydratedBefore = rawAssignments.map((a) => ({
      ...a,
      service: svcBeforeMap.get(Number(a.serviceId)) || a.service,
    })) as RoomServiceAssignment[];

    const hydratedAfter: RoomServiceAssignment[] = rawAssignments
      .map((a): RoomServiceAssignment | null => {
        const nextSvc = svcAfterMap.get(Number(a.serviceId)) || a.service;
        if (Number(a.serviceId) === Number(mutatedServiceId)) {
          // Nếu dịch vụ trước đó là GLOBAL_INCLUDED rồi bị gỡ cờ chung thì không tự coi vẫn còn gắn riêng trừ khi quản lý gắn riêng
          if (a.offerMode === 'GLOBAL_INCLUDED' && !isGlobalHotelComplimentaryService(nextSvc)) {
            return null;
          }
          if (forceConvertMutatedAssignmentsToPaid) {
            return {
              ...a,
              isComplimentary: false,
              offerMode: 'PAID_ADDON' as RoomServiceOfferMode,
              service: nextSvc,
            };
          }
        }
        return {
          ...a,
          service: nextSvc,
        };
      })
      .filter((x): x is RoomServiceAssignment => x !== null);

    const catalogBefore = mergeEffectiveRoomTierCatalog({
      hotelId,
      globalComplimentaryServices: globalsBefore,
      roomAssignments: hydratedBefore,
    });
    const catalogAfter = mergeEffectiveRoomTierCatalog({
      hotelId,
      globalComplimentaryServices: globalsAfter,
      roomAssignments: hydratedAfter,
    });

    const includedBefore = catalogBefore.filter((i) =>
      isOfferModeCountedAsIncluded(i.offerMode),
    ).length;
    const includedAfter = catalogAfter.filter((i) =>
      isOfferModeCountedAsIncluded(i.offerMode),
    ).length;

    if (includedAfter !== includedBefore) {
      const willDropBelowMinimum =
        includedBefore >= minIncludedServices && includedAfter < minIncludedServices;
      const item: RoomPolicyImpactItem = {
        roomId: rKey,
        roomName: room.name,
        includedBefore,
        includedAfter,
        minRequired: minIncludedServices,
        willDropBelowMinimum,
        missingCount: Math.max(0, minIncludedServices - includedAfter),
      };
      affectedRooms.push(item);
      if (willDropBelowMinimum) {
        violatingRooms.push(item);
      }
    }
  }

  return {
    minIncludedServices,
    affectedRooms,
    violatingRooms,
  };
}

/**
 * Tải danh mục dịch vụ hợp nhất của một hạng phòng từ DataSource thực tế.
 * - Trong môi trường unit test mock cũ không đăng ký repository `RoomServiceAssignment`,
 *   trả `hasTierConfiguration: false` để giữ tương thích ngược 100%.
 * - Trong môi trường thực tế có repository `RoomServiceAssignment`, nếu truy vấn DB lỗi thì fail-closed
 *   (không nuốt lỗi) để tránh chốt đơn thiếu quyền lợi (Mục 01.7).
 */
export async function loadEffectiveRoomTierCatalogFromDataSource(
  dataSource:
    | {
        isInitialized?: boolean;
        getRepository?: (entity: unknown) => {
          find?: (opts?: unknown) => Promise<unknown[]>;
        } | null;
      }
    | undefined
    | null,
  room: { id: string | number; hotelId: string | number },
): Promise<{
  hasTierConfiguration: boolean;
  effectiveCatalog: EffectiveRoomTierServiceItem[];
}> {
  if (!dataSource || typeof dataSource.getRepository !== 'function') {
    return { hasTierConfiguration: false, effectiveCatalog: [] };
  }

  const rsaRepo = dataSource.getRepository(RoomServiceAssignment);
  const rsRepo = dataSource.getRepository(RoomService);

  if (!rsaRepo || typeof rsaRepo.find !== 'function') {
    return { hasTierConfiguration: false, effectiveCatalog: [] };
  }

  const roomAssignments = (await rsaRepo.find({
    where: { roomId: Number(room.id) },
    relations: ['service', 'service.category'],
  })) as RoomServiceAssignment[];

  let globalComplimentaryServices: RoomService[] = [];
  if (rsRepo && typeof rsRepo.find === 'function') {
    const allActiveServices = (await rsRepo.find({
      where: { status: 'ACTIVE' },
      relations: ['category'],
    })) as RoomService[];
    globalComplimentaryServices = (allActiveServices || []).filter(
      (s) =>
        isGlobalHotelComplimentaryService(s) &&
        (s.hotelId === null ||
          s.hotelId === undefined ||
          String(s.hotelId) === String(room.hotelId)),
    );
  }

  const hasTierConfiguration =
    Boolean(dataSource.isInitialized) ||
    (Array.isArray(roomAssignments) && roomAssignments.length > 0) ||
    globalComplimentaryServices.length > 0;

  if (!hasTierConfiguration) {
    return { hasTierConfiguration: false, effectiveCatalog: [] };
  }

  const effectiveCatalog = mergeEffectiveRoomTierCatalog({
    hotelId: room.hotelId,
    globalComplimentaryServices,
    roomAssignments: Array.isArray(roomAssignments) ? roomAssignments : [],
  });

  return {
    hasTierConfiguration: true,
    effectiveCatalog,
  };
}

