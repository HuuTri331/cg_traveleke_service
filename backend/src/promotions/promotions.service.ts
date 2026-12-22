import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import { BookingRoom } from '../bookings/entities/booking-room.entity';
import { assertBookingOperator } from '../bookings/services/booking-operation-policy';
import { BookingCoverageService } from '../booking-coverage/booking-coverage.service';
import { OutboxService } from '../outbox/outbox.service';
import { PaymentTransaction, PaymentTransactionStatus } from '../payments/entities/payment-transaction.entity';
import { Room } from '../rooms/entities/room.entity';
import { RoomService } from '../services/entities/room-service.entity';
import { BookingServiceSnapshot } from '../services/entities/booking-service-snapshot.entity';
import { ServiceRequest, ServiceRequestStatus } from '../services/entities/service-request.entity';
import { StaffAvailabilityService } from '../staff-availability/staff-availability.service';
import {
  AcceptConsentDto,
  CalculateQuoteDto,
  ConfirmRefundIntentDto,
  CreatePromotionCampaignDto,
  QuoteServiceItemDto,
  RedeemBenefitDto,
  SettleRefundDto,
  UpdatePromotionCampaignDto,
} from './dto/promotions.dto';
import { BenefitConsentRecord } from './entities/benefit-consent-record.entity';
import { BenefitAccountStatus, BookingBenefitAccount } from './entities/booking-benefit-account.entity';
import { BenefitLedgerEntryType, BookingBenefitLedger } from './entities/booking-benefit-ledger.entity';
import { BookingPriceQuote } from './entities/booking-price-quote.entity';
import {
  BenefitKind, ChargeComponentType, PromotionCampaign, PromotionCampaignStatus,
  PromotionCampaignType, PromotionDiscountType, PromotionTargetScope,
} from './entities/promotion-campaign.entity';
import { PromotionRefundIntent, RefundIntentStatus } from './entities/promotion-refund-intent.entity';
import {
  addDaysToDateStr,
  affectsRoomCharge,
  affectsServiceCharge,
  computeBundledInvoiceQuote,
  computeNightlyQuote,
  computeServiceItemPricing,
  detectCampaignConflicts,
  enumerateStayNights,
  hasCampaignEnded,
  hasCampaignStarted,
  hasRemainingCampaignBudget,
  MAX_PROMOTION_DISCOUNT_PERCENT_EXCLUSIVE,
  MIN_CAMPAIGN_DURATION_MS,
  ServiceCatalogRecord,
  toLocalHotelDate,
  validateRoomGuestCapacity,
} from './promotion-engine';
import { isPublishedCampaignAvailableForDirectQuote } from './pre-payment-direct-discount-policy';
import { notifyNextJsPromotionRevalidate } from './nextjs-revalidator';
import { computeServiceReceivableProjection } from './service-receivable-projection';
import {
  loadEffectiveRoomTierCatalogFromDataSource,
  resolvePreBookingTierServiceSelections,
  ResolvedTierServiceBreakdown,
} from '../rooms/room-service-tier-policy';
import { MultiRoomInvoiceService } from '../payments/services/multi-room-invoice.service';
import {
  assertServiceCampaignHasNoComplimentaryTargetsOnActivation,
  computeTierQuotaAwareServicePromotionPricing,
  enrichCatalogRoomsWithPaidServicePolicy,
  validatePaidOnlyServicesForCampaign,
} from './paid-service-promotion-policy';
import {
  IN_STAY_BALANCE_COMPENSATION_SOURCE,
  InStayPromotionBalanceCompensationService,
} from './in-stay-benefit-compensation.service';

@Injectable()
export class PromotionsService {
  constructor(
    @InjectRepository(PromotionCampaign) private readonly campaignRepo: Repository<PromotionCampaign>,
    @InjectRepository(BookingPriceQuote) private readonly quoteRepo: Repository<BookingPriceQuote>,
    @InjectRepository(BookingBenefitAccount) private readonly accountRepo: Repository<BookingBenefitAccount>,
    @InjectRepository(BookingBenefitLedger) private readonly ledgerRepo: Repository<BookingBenefitLedger>,
    @InjectRepository(Booking) private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(BookingRoom) private readonly bookingRoomRepo: Repository<BookingRoom>,
    @InjectRepository(Room) private readonly roomRepo: Repository<Room>,
    private readonly staffAvailabilityService: StaffAvailabilityService,
    private readonly dataSource: DataSource,
    @Optional() private readonly coverageService?: BookingCoverageService,
    @Optional() private readonly outboxService?: OutboxService,
    @Optional()
    @Inject(forwardRef(() => MultiRoomInvoiceService))
    private readonly multiRoomInvoiceService?: MultiRoomInvoiceService,
    @Optional()
    private readonly inStayCompensationService?: InStayPromotionBalanceCompensationService,
  ) {}

  private getConfiguredRefundMode(): 'MOCK' | 'VNPAY_SANDBOX' | 'MANUAL_TEST' {
    const raw = (process.env.REFUND_PROVIDER || 'MOCK').toUpperCase();
    if (raw === 'VNPAY_SANDBOX' || raw === 'MANUAL_TEST') return raw;
    return 'MOCK';
  }

  private async assertHotelManager(actor: { id: string; role: string }, hotelId: string) {
    if (actor.role === 'ADMIN') return;
    if (actor.role !== 'EMPLOYEE' || !(await this.staffAvailabilityService.isManagerAtHotel(actor.id, hotelId))) {
      throw new ForbiddenException('Chỉ Quản trị viên (ADMIN) hoặc Quản lý khách sạn (MANAGER) của cơ sở này mới có quyền tạo/sửa/duyệt chương trình giảm giá.');
    }
  }

  private async canActorManageHotelPromotions(actor: { id: string; role: string }, hotelId: string): Promise<boolean> {
    if (actor.role === 'ADMIN') return true;
    if (actor.role !== 'EMPLOYEE') return false;
    if (typeof this.staffAvailabilityService?.isManagerAtHotel !== 'function') return false;
    return await this.staffAvailabilityService.isManagerAtHotel(actor.id, hotelId);
  }

  private isTerminalCampaignStatus(status: PromotionCampaignStatus): boolean {
    return [
      PromotionCampaignStatus.ENDED,
      PromotionCampaignStatus.EXHAUSTED,
      PromotionCampaignStatus.CANCELLED_BEFORE_START,
      PromotionCampaignStatus.CANCELLED_WITH_REMEDIATION,
      PromotionCampaignStatus.ARCHIVED,
      PromotionCampaignStatus.REJECTED,
    ].includes(status);
  }

  private async loadHotelRoomsAndServicesCatalog(
    hotelId: string,
    runner?: { query?: (sql: string, params?: unknown[]) => Promise<unknown[]> },
  ) {
    const querySource = runner?.query
      ? runner
      : typeof (this.dataSource as { query?: unknown })?.query === 'function'
      ? (this.dataSource as { query: (sql: string, params?: unknown[]) => Promise<unknown[]> })
      : null;

    let rawRooms: Array<{
      id: string;
      hotelId: string;
      name: string;
      serviceTier?: string;
      pricePerNight: number | string;
      maxAdults?: number;
      maxChildren?: number;
      status?: string;
      services?: Array<Record<string, unknown>>;
    }> = [];

    if (typeof this.roomRepo?.find === 'function') {
      const found = await this.roomRepo.find({
        where: { hotelId: String(hotelId) },
        order: { id: 'ASC' },
      });
      if (Array.isArray(found)) {
        rawRooms = found as unknown as typeof rawRooms;
      }
    } else if (querySource?.query) {
      const rows = await querySource.query(
        `SELECT id, hotel_id AS hotelId, name, service_tier AS serviceTier,
                price_per_night AS pricePerNight, max_adults AS maxAdults,
                max_children AS maxChildren, status
         FROM rooms
         WHERE hotel_id = ? AND deleted_at IS NULL
         ORDER BY id ASC`,
        [hotelId],
      );
      if (Array.isArray(rows)) {
        rawRooms = rows as typeof rawRooms;
      }
    }

    type CatalogServiceEntry = {
      id: string;
      name: string;
      unit: string;
      basePrice: number;
      catalogBasePrice?: number;
      customPrice?: number | null;
      effectiveUnitPrice?: number | null;
      isComplimentary: boolean;
      isCatalogComplimentary?: boolean;
      isGlobalComplimentary?: boolean;
      serviceType: string;
      categoryName: string | null;
      offerMode?: string;
      includedQuantity?: number | null;
      quotaCycle?: string | null;
      allowExtraPurchase?: boolean;
      canPurchase?: boolean;
    };

    const assignmentByRoom = new Map<string, Map<string, CatalogServiceEntry>>();
    const globalCommonServices: CatalogServiceEntry[] = [];

    if (querySource?.query && rawRooms.length > 0) {
      let assignmentRows: unknown[] = [];
      try {
        assignmentRows = await querySource.query(
          `SELECT rsa.room_id AS roomId,
                  rs.id AS serviceId,
                  rs.name AS name,
                  rs.unit AS unit,
                  rs.base_price AS catalogBasePrice,
                  rsa.custom_price AS customPrice,
                  rsa.is_complimentary AS assignmentComplimentary,
                  rsa.offer_mode AS offerMode,
                  rsa.included_quantity AS includedQuantity,
                  rsa.quota_cycle AS quotaCycle,
                  rsa.allow_extra_purchase AS allowExtraPurchase,
                  rs.is_complimentary AS serviceComplimentary,
                  rs.is_global_complimentary AS isGlobalComplimentary,
                  rs.service_type AS serviceType,
                  sc.name AS categoryName
           FROM room_service_assignments rsa
           INNER JOIN rooms r ON r.id = rsa.room_id AND r.hotel_id = ? AND r.deleted_at IS NULL
           INNER JOIN room_services rs ON rs.id = rsa.service_id AND rs.status = 'ACTIVE'
           LEFT JOIN service_categories sc ON sc.id = rs.category_id
           ORDER BY rs.id ASC`,
          [hotelId],
        );
      } catch {
        // Fallback nếu DB chưa có cột mới
        assignmentRows = await querySource
          .query(
            `SELECT rsa.room_id AS roomId,
                    rs.id AS serviceId,
                    rs.name AS name,
                    rs.unit AS unit,
                    rs.base_price AS catalogBasePrice,
                    rsa.custom_price AS customPrice,
                    rsa.is_complimentary AS assignmentComplimentary,
                    rs.is_complimentary AS serviceComplimentary,
                    rs.service_type AS serviceType,
                    sc.name AS categoryName
             FROM room_service_assignments rsa
             INNER JOIN rooms r ON r.id = rsa.room_id AND r.hotel_id = ? AND r.deleted_at IS NULL
             INNER JOIN room_services rs ON rs.id = rsa.service_id AND rs.status = 'ACTIVE'
             LEFT JOIN service_categories sc ON sc.id = rs.category_id
             ORDER BY rs.id ASC`,
            [hotelId],
          )
          .catch(() => []);
      }

      if (Array.isArray(assignmentRows)) {
        for (const row of assignmentRows as Array<Record<string, unknown>>) {
          const rId = String(row.roomId || '');
          const sId = String(row.serviceId || '');
          if (!rId || !sId) continue;
          if (!assignmentByRoom.has(rId)) assignmentByRoom.set(rId, new Map());

          const isGlobal = Boolean(Number(row.isGlobalComplimentary ?? 0));
          const isServiceCatalogFree =
            isGlobal || Boolean(Number(row.serviceComplimentary ?? 0));
          const explicitMode = row.offerMode ? String(row.offerMode) : '';
          if (explicitMode === 'NOT_OFFERED' && !isGlobal) continue;

          const catalogPrice = Math.max(0, Math.round(Number(row.catalogBasePrice || 0)));
          const customPriceVal =
            row.customPrice !== null &&
            row.customPrice !== undefined &&
            Number(row.customPrice) > 0
              ? Math.round(Number(row.customPrice))
              : null;
          const effectivePrice = customPriceVal !== null ? customPriceVal : catalogPrice;

          let offerMode = explicitMode;
          if (isGlobal) {
            offerMode = 'GLOBAL_INCLUDED';
          } else if (!offerMode) {
            if (Boolean(row.assignmentComplimentary)) {
              offerMode =
                !isServiceCatalogFree &&
                effectivePrice > 0 &&
                Number(row.includedQuantity ?? 0) > 0
                  ? 'INCLUDED_QUOTA'
                  : 'INCLUDED_ALL';
            } else {
              offerMode = isServiceCatalogFree ? 'INCLUDED_ALL' : 'PAID_ADDON';
            }
          }

          const hasExplicitAllowExtra =
            row.allowExtraPurchase !== null && row.allowExtraPurchase !== undefined;
          const isIntrinsicPaidCatalogSvc = !isServiceCatalogFree && effectivePrice > 0;
          const allowExtra =
            offerMode === 'INCLUDED_QUOTA'
              ? isIntrinsicPaidCatalogSvc ||
                (hasExplicitAllowExtra && Boolean(Number(row.allowExtraPurchase)))
              : offerMode === 'PAID_ADDON' && effectivePrice > 0;

          const canPurchase =
            (offerMode === 'PAID_ADDON' && effectivePrice > 0) ||
            (offerMode === 'INCLUDED_QUOTA' && allowExtra && effectivePrice > 0);
          const isPureComplimentary = !canPurchase;

          assignmentByRoom.get(rId)!.set(sId, {
            id: sId,
            name: String(row.name || `Dịch vụ #${sId}`),
            unit: String(row.unit || 'lần'),
            basePrice: canPurchase ? effectivePrice : 0,
            catalogBasePrice: catalogPrice,
            customPrice: customPriceVal,
            effectiveUnitPrice: canPurchase ? effectivePrice : null,
            isComplimentary: isPureComplimentary,
            isCatalogComplimentary: isServiceCatalogFree,
            isGlobalComplimentary: isGlobal,
            serviceType: String(row.serviceType || (isPureComplimentary ? 'INCLUDED' : 'ADD_ON')),
            categoryName: row.categoryName ? String(row.categoryName) : null,
            offerMode,
            includedQuantity:
              row.includedQuantity !== null && row.includedQuantity !== undefined
                ? Number(row.includedQuantity)
                : null,
            quotaCycle: row.quotaCycle ? String(row.quotaCycle) : null,
            allowExtraPurchase: allowExtra,
            canPurchase,
          });
        }
      }

      let directSvcRows: unknown[] = [];
      try {
        directSvcRows = await querySource.query(
          `SELECT rs.id AS serviceId,
                  rs.room_type_id AS roomTypeId,
                  rs.name AS name,
                  rs.unit AS unit,
                  rs.base_price AS basePrice,
                  rs.is_complimentary AS isComplimentary,
                  rs.is_global_complimentary AS isGlobalComplimentary,
                  rs.service_type AS serviceType,
                  sc.name AS categoryName
           FROM room_services rs
           LEFT JOIN service_categories sc ON sc.id = rs.category_id
           WHERE rs.status = 'ACTIVE' AND (rs.hotel_id = ? OR rs.hotel_id IS NULL)
           ORDER BY rs.id ASC`,
          [hotelId],
        );
      } catch {
        directSvcRows = await querySource
          .query(
            `SELECT rs.id AS serviceId,
                    rs.room_type_id AS roomTypeId,
                    rs.name AS name,
                    rs.unit AS unit,
                    rs.base_price AS basePrice,
                    rs.is_complimentary AS isComplimentary,
                    rs.service_type AS serviceType,
                    sc.name AS categoryName
             FROM room_services rs
             LEFT JOIN service_categories sc ON sc.id = rs.category_id
             WHERE rs.status = 'ACTIVE' AND (rs.hotel_id = ? OR rs.hotel_id IS NULL)
             ORDER BY rs.id ASC`,
            [hotelId],
          )
          .catch(() => []);
      }

      if (Array.isArray(directSvcRows)) {
        for (const row of directSvcRows as Array<Record<string, unknown>>) {
          const sId = String(row.serviceId || '');
          if (!sId) continue;
          const isGlobal = Boolean(Number(row.isGlobalComplimentary ?? 0));
          const isComp = isGlobal || Boolean(row.isComplimentary);
          const price = isComp ? 0 : Math.max(0, Number(row.basePrice || 0));
          const entry: CatalogServiceEntry = {
            id: sId,
            name: String(row.name || `Dịch vụ #${sId}`),
            unit: String(row.unit || 'lần'),
            basePrice: price,
            isComplimentary: isComp,
            serviceType: String(row.serviceType || 'ADD_ON'),
            categoryName: row.categoryName ? String(row.categoryName) : null,
            offerMode: isGlobal ? 'GLOBAL_INCLUDED' : isComp ? 'INCLUDED_ALL' : 'PAID_ADDON',
            canPurchase: !isComp && price > 0,
          };
          if (isGlobal) {
            globalCommonServices.push(entry);
          } else if (
            row.roomTypeId !== null &&
            row.roomTypeId !== undefined &&
            String(row.roomTypeId) !== ''
          ) {
            const rtId = String(row.roomTypeId);
            if (!assignmentByRoom.has(rtId)) assignmentByRoom.set(rtId, new Map());
            if (!assignmentByRoom.get(rtId)!.has(sId)) {
              assignmentByRoom.get(rtId)!.set(sId, entry);
            }
          }
          // CHÚ Ý (Mục 01.4 & 01.5.6): Tuyệt đối KHÔNG nhồi toàn bộ dịch vụ thu phí của khách sạn vào phòng có danh sách liên kết rỗng!
        }
      }
    }

    return rawRooms.map((r) => {
      const rId = String(r.id);
      const svcMap = new Map<string, CatalogServiceEntry>();

      // Luôn hợp nhất dịch vụ miễn phí chung của khách sạn trước
      for (const gEntry of globalCommonServices) {
        svcMap.set(gEntry.id, gEntry);
      }

      if (Array.isArray(r.services)) {
        for (const s of r.services) {
          const sId = String(s.id || s.serviceId || '');
          if (!sId) continue;
          const rawMode = s.offerMode ? String(s.offerMode) : undefined;
          const isGlobalAttr =
            Boolean(s.isGlobalComplimentary) || rawMode === 'GLOBAL_INCLUDED';
          const catBasePrice =
            s.catalogBasePrice !== undefined &&
            s.catalogBasePrice !== null &&
            Number(s.catalogBasePrice) > 0
              ? Number(s.catalogBasePrice)
              : Number(s.basePrice || 0);
          const effPrice =
            s.effectiveUnitPrice !== undefined &&
            s.effectiveUnitPrice !== null &&
            Number(s.effectiveUnitPrice) > 0
              ? Number(s.effectiveUnitPrice)
              : s.customPrice !== undefined &&
                  s.customPrice !== null &&
                  Number(s.customPrice) > 0
                ? Number(s.customPrice)
                : Number(s.basePrice || 0) > 0
                  ? Number(s.basePrice)
                  : catBasePrice;

          const isCatalogFreeAttr =
            s.isCatalogComplimentary !== undefined
              ? Boolean(s.isCatalogComplimentary)
              : isGlobalAttr || effPrice <= 0;

          // CHÚ Ý QUAN TRỌNG: Ở hạng phòng cao cấp (VD: Suite), dịch vụ trả phí như Buffet/Spa
          // có thể được cấu hình `INCLUDED_QUOTA` (tặng 1–2 suất đầu miễn phí, `isComplimentary: true` trên bản ghi hạng,
          // kể cả khi `allowExtraPurchase` mặc định 0 trong DB) hoặc `INCLUDED_ALL` (miễn phí trọn gói ở phòng đắt tiền).
          // Miễn là bản chất dịch vụ ở danh mục khách sạn là dịch vụ trả phí (`!isCatalogFreeAttr && effPrice > 0`) thì không biến thành dịch vụ miễn phí mặc định!
          const isQuotaWithPaidExtra =
            rawMode === 'INCLUDED_QUOTA' &&
            !isGlobalAttr &&
            effPrice > 0 &&
            (!isCatalogFreeAttr || s.allowExtraPurchase === true);

          const allowExtraAttr =
            isQuotaWithPaidExtra
              ? true
              : s.allowExtraPurchase !== undefined
                ? Boolean(s.allowExtraPurchase)
                : rawMode === 'PAID_ADDON' && effPrice > 0;

          const canPurchaseAttr =
            isQuotaWithPaidExtra
              ? true
              : s.canPurchase !== undefined
                ? Boolean(s.canPurchase)
                : !Boolean(s.isComplimentary) && effPrice > 0;

          svcMap.set(sId, {
            id: sId,
            name: String(s.name || `Dịch vụ #${sId}`),
            unit: String(s.unit || 'lần'),
            basePrice: canPurchaseAttr ? Math.max(0, effPrice) : 0,
            catalogBasePrice: Math.max(0, catBasePrice),
            customPrice:
              s.customPrice !== undefined && s.customPrice !== null
                ? Number(s.customPrice)
                : null,
            effectiveUnitPrice: canPurchaseAttr ? Math.max(0, effPrice) : null,
            isComplimentary: !canPurchaseAttr,
            isCatalogComplimentary: isCatalogFreeAttr,
            isGlobalComplimentary: isGlobalAttr,
            serviceType: String(s.serviceType || 'ADD_ON'),
            categoryName: s.categoryName
              ? String(s.categoryName)
              : (s.category as { name?: string } | undefined)?.name || null,
            offerMode: rawMode,
            includedQuantity:
              s.includedQuantity !== undefined && s.includedQuantity !== null
                ? Number(s.includedQuantity)
                : null,
            quotaCycle: s.quotaCycle ? String(s.quotaCycle) : null,
            allowExtraPurchase: allowExtraAttr,
            canPurchase: canPurchaseAttr,
          });
        }
      }

      const assigned = assignmentByRoom.get(rId);
      if (assigned) {
        for (const [sid, entry] of assigned.entries()) {
          svcMap.set(sid, entry);
        }
      }

      return {
        id: rId,
        hotelId: String(r.hotelId || hotelId),
        name: String(r.name || `Phòng #${rId}`),
        serviceTier: String(r.serviceTier || 'STANDARD'),
        pricePerNight: Math.max(0, Number(r.pricePerNight || 0)),
        maxAdults: Number(r.maxAdults ?? 2),
        maxChildren: Number(r.maxChildren ?? 0),
        status: String(r.status || 'AVAILABLE'),
        services: [...svcMap.values()],
      };
    });
  }

  async getHotelPromotionCatalog(hotelId: string, actor?: { id: string; role: string }) {
    if (!actor || actor.role === 'CUSTOMER') {
      throw new ForbiddenException('Khách hàng không được truy cập cấu hình khuyến mãi nội bộ.');
    }
    if (actor.role === 'EMPLOYEE') {
      if (!(await this.staffAvailabilityService.isStaffAtHotel(actor.id, hotelId))) {
        throw new ForbiddenException('Bạn không thuộc nhân sự khách sạn này.');
      }
    }
    const canManage = await this.canActorManageHotelPromotions(actor, hotelId);
    const rawRooms = await this.loadHotelRoomsAndServicesCatalog(hotelId);
    const enrichedCatalog = enrichCatalogRoomsWithPaidServicePolicy(rawRooms);

    return {
      hotelId: String(hotelId),
      canManage,
      viewerRole: actor.role === 'ADMIN' ? 'ADMIN' : canManage ? 'MANAGER' : 'EMPLOYEE',
      rooms: enrichedCatalog.rooms,
      services: enrichedCatalog.billableServices,
    };
  }

  private async expireEndedCampaignsForHotel(hotelId: string, now: Date = new Date()): Promise<number> {
    if (typeof this.campaignRepo?.find !== 'function' || typeof this.campaignRepo?.save !== 'function') {
      return 0;
    }
    const activeList = await this.campaignRepo.find({
      where: { hotelId: String(hotelId), status: PromotionCampaignStatus.ACTIVE },
    });
    if (!Array.isArray(activeList) || activeList.length === 0) return 0;

    let expiredCount = 0;
    for (const camp of activeList) {
      if (hasCampaignEnded(camp, now)) {
        camp.status = PromotionCampaignStatus.ENDED;
        await this.campaignRepo.save(camp);
        expiredCount += 1;
      }
    }
    if (expiredCount > 0) {
      void notifyNextJsPromotionRevalidate(hotelId, 'PROMOTION_EXPIRED');
    }
    return expiredCount;
  }

  private validateAndNormalizeCampaignTimeWindow(params: {
    stayStartDate?: string;
    stayEndDate?: string;
    stayEndExclusiveDate?: string;
    bookableStartAt?: string | null;
    bookableEndAt?: string | null;
    isCreate: boolean;
    hasStartedAlready: boolean;
    existingStayStartDate?: string;
    existingStayEndExclusiveDate?: string;
    existingBookableStartAt?: Date | null;
    existingBookableEndAt?: Date | null;
    hotelTimezone?: string;
    now?: Date;
  }) {
    const now = params.now || new Date();
    const tz = params.hotelTimezone || 'Asia/Ho_Chi_Minh';
    const todayLocal = toLocalHotelDate(now, tz);

    let resolvedBookableStartAt: Date | null = params.existingBookableStartAt
      ? new Date(params.existingBookableStartAt)
      : null;
    if (params.bookableStartAt !== undefined) {
      if (params.bookableStartAt === null || String(params.bookableStartAt).trim() === '') {
        resolvedBookableStartAt = null;
      } else {
        const parsed = new Date(params.bookableStartAt);
        if (Number.isNaN(parsed.getTime())) {
          throw new BadRequestException('Thời gian bắt đầu chương trình (bookableStartAt) không hợp lệ.');
        }
        resolvedBookableStartAt = parsed;
      }
    }

    let resolvedBookableEndAt: Date | null = params.existingBookableEndAt
      ? new Date(params.existingBookableEndAt)
      : null;
    if (params.bookableEndAt !== undefined) {
      if (params.bookableEndAt === null || String(params.bookableEndAt).trim() === '') {
        resolvedBookableEndAt = null;
      } else {
        const parsed = new Date(params.bookableEndAt);
        if (Number.isNaN(parsed.getTime())) {
          throw new BadRequestException('Thời gian kết thúc chương trình (bookableEndAt) không hợp lệ.');
        }
        resolvedBookableEndAt = parsed;
      }
    }

    const stayStartDate = params.stayStartDate
      ? toLocalHotelDate(params.stayStartDate, tz)
      : resolvedBookableStartAt
      ? toLocalHotelDate(resolvedBookableStartAt, tz)
      : params.existingStayStartDate || '';

    if (!stayStartDate) {
      throw new BadRequestException('Vui lòng chọn thời gian bắt đầu chương trình giảm giá.');
    }

    if (params.isCreate || !params.hasStartedAlready) {
      if (stayStartDate < todayLocal) {
        throw new BadRequestException(
          'Thời gian bắt đầu chương trình giảm giá không được chọn trước ngày hiện tại.',
        );
      }
      if (resolvedBookableStartAt && toLocalHotelDate(resolvedBookableStartAt, tz) < todayLocal) {
        throw new BadRequestException(
          'Thời gian bắt đầu chương trình giảm giá không được chọn trước ngày hiện tại.',
        );
      }
    } else if (params.stayStartDate && stayStartDate !== params.existingStayStartDate) {
      throw new BadRequestException(
        'Chương trình đang trong thời gian diễn ra nên không được thay đổi ngày bắt đầu.',
      );
    }

    if (resolvedBookableStartAt && resolvedBookableEndAt) {
      if (resolvedBookableEndAt.getTime() <= resolvedBookableStartAt.getTime()) {
        throw new BadRequestException(
          'Thời gian kết thúc chương trình bắt buộc phải sau thời gian bắt đầu.',
        );
      }
      if (
        resolvedBookableEndAt.getTime() - resolvedBookableStartAt.getTime() <
        MIN_CAMPAIGN_DURATION_MS
      ) {
        throw new BadRequestException(
          'Một chương trình giảm giá tối thiểu phải diễn ra trong vòng 1 ngày (tối thiểu 24 giờ).',
        );
      }
    }

    let stayEndExclusiveDate = '';
    if (params.stayEndExclusiveDate) {
      stayEndExclusiveDate = toLocalHotelDate(params.stayEndExclusiveDate, tz);
    } else if (params.stayEndDate) {
      const endInclusive = toLocalHotelDate(params.stayEndDate, tz);
      if (!(resolvedBookableStartAt && resolvedBookableEndAt) && endInclusive <= stayStartDate) {
        throw new BadRequestException(
          'Thời gian kết thúc chương trình phải sau thời gian bắt đầu và chương trình tối thiểu phải diễn ra trong vòng 1 ngày.',
        );
      }
      stayEndExclusiveDate = addDaysToDateStr(endInclusive, 1);
    } else if (resolvedBookableEndAt) {
      stayEndExclusiveDate = addDaysToDateStr(
        toLocalHotelDate(new Date(resolvedBookableEndAt.getTime() - 1), tz),
        1,
      );
    } else {
      stayEndExclusiveDate = params.existingStayEndExclusiveDate || '';
    }

    if (!stayEndExclusiveDate || stayEndExclusiveDate <= stayStartDate) {
      throw new BadRequestException(
        'Thời gian kết thúc chương trình bắt buộc phải sau thời gian bắt đầu và chương trình tối thiểu phải diễn ra trong vòng 1 ngày.',
      );
    }

    const endAlreadyPassed = resolvedBookableEndAt
      ? resolvedBookableEndAt.getTime() <= now.getTime()
      : stayEndExclusiveDate <= todayLocal;
    if (endAlreadyPassed) {
      throw new BadRequestException(
        'Thời gian kết thúc của chương trình giảm giá phải nằm sau thời điểm hiện tại.',
      );
    }

    return {
      stayStartDate,
      stayEndExclusiveDate,
      bookableStartAt: resolvedBookableStartAt,
      bookableEndAt: resolvedBookableEndAt,
    };
  }

  private inferCampaignPromotionKind(
    c: Partial<PromotionCampaign>,
  ): 'ROOM_RENTAL' | 'ROOM_SERVICE' {
    if (c.packageConfig?.promotionKind === 'ROOM_SERVICE') return 'ROOM_SERVICE';
    if (c.packageConfig?.promotionKind === 'ROOM_RENTAL') return 'ROOM_RENTAL';
    if (
      c.chargeComponentType === ChargeComponentType.SERVICE_ITEM ||
      (c.packageConfig?.applyServiceDiscount === true && c.packageConfig?.applyRoomDiscount !== true)
    ) {
      return 'ROOM_SERVICE';
    }
    return 'ROOM_RENTAL';
  }

  private async countCampaignUsedOrders(
    campaign: Pick<
      PromotionCampaign,
      'id' | 'hotelId' | 'redemptionsCount' | 'budgetReserved' | 'budgetConsumed'
    >,
    runner?: { query?: (sql: string, params?: unknown[]) => Promise<unknown[]> },
  ): Promise<number> {
    const counterUsed = Math.max(
      Number(campaign.redemptionsCount || 0),
      Number(campaign.budgetReserved || 0) > 0 || Number(campaign.budgetConsumed || 0) > 0 ? 1 : 0,
    );

    const querySource = runner?.query
      ? runner
      : typeof (this.dataSource as { query?: unknown })?.query === 'function'
      ? (this.dataSource as { query: (sql: string, params?: unknown[]) => Promise<unknown[]> })
      : null;

    if (!querySource?.query) {
      return counterUsed;
    }

    const cid = String(campaign.id);
    const likeApplied = `%"campaignId":"${cid}"%`;
    const likeNightly = `%"appliedCampaignId":"${cid}"%`;

    const [quoteRows, svcReqRows, benefitRows] = await Promise.all([
      querySource
        .query(
          `SELECT COUNT(DISTINCT q.booking_id) AS cnt
           FROM booking_price_quotes q
           INNER JOIN bookings b ON b.id = q.booking_id AND b.deleted_at IS NULL AND b.status <> 'CANCELLED'
           WHERE q.hotel_id = ?
             AND q.booking_id IS NOT NULL
             AND q.discount_total > 0
             AND (q.applied_campaigns_json LIKE ? OR q.nightly_lines_json LIKE ?)`,
          [campaign.hotelId, likeApplied, likeNightly],
        )
        .catch(() => []),
      querySource
        .query(
          `SELECT COUNT(DISTINCT sr.id) AS cnt
           FROM service_requests sr
           WHERE sr.applied_campaign_id = ?
             AND sr.status NOT IN ('CANCELLED', 'FAILED')`,
          [cid],
        )
        .catch(() => []),
      querySource
        .query(
          `SELECT COUNT(DISTINCT a.booking_id) AS cnt
           FROM booking_benefit_accounts a
           WHERE a.campaign_id = ?
             AND a.status <> 'REVOKED'
             AND (a.granted_amount > 0 OR a.granted_quota > 0)`,
          [cid],
        )
        .catch(() => []),
    ]);

    const qCnt =
      Array.isArray(quoteRows) && quoteRows[0]
        ? Number((quoteRows[0] as { cnt?: number }).cnt || 0)
        : 0;
    const srCnt =
      Array.isArray(svcReqRows) && svcReqRows[0]
        ? Number((svcReqRows[0] as { cnt?: number }).cnt || 0)
        : 0;
    const bCnt =
      Array.isArray(benefitRows) && benefitRows[0]
        ? Number((benefitRows[0] as { cnt?: number }).cnt || 0)
        : 0;

    return Math.max(counterUsed, qCnt + srCnt, bCnt);
  }

  private buildCampaignLifecycleState(
    campaign: PromotionCampaign,
    canManage: boolean,
    usedOrdersCount: number,
    now: Date = new Date(),
  ) {
    const promotionKind = this.inferCampaignPromotionKind(campaign);
    const hasStarted = hasCampaignStarted(campaign, now);
    const hasEnded = hasCampaignEnded(campaign, now) || this.isTerminalCampaignStatus(campaign.status);
    const hasOrdersUsed = usedOrdersCount > 0;

    if (!canManage) {
      return {
        promotionKind,
        hasStarted,
        hasEnded,
        usedOrdersCount,
        hasOrdersUsed,
        canEdit: false,
        editLockCode: 'STAFF_READ_ONLY' as const,
        editLockReason:
          'Nhân viên chỉ có quyền xem, không được phép tạo hoặc chỉnh sửa chương trình giảm giá.',
      };
    }

    if (hasEnded) {
      return {
        promotionKind,
        hasStarted,
        hasEnded,
        usedOrdersCount,
        hasOrdersUsed,
        canEdit: false,
        editLockCode: 'CAMPAIGN_ENDED' as const,
        editLockReason: 'Chương trình giảm giá đã kết thúc hoặc bị đóng nên không thể chỉnh sửa.',
      };
    }

    if (hasStarted && hasOrdersUsed) {
      return {
        promotionKind,
        hasStarted,
        hasEnded,
        usedOrdersCount,
        hasOrdersUsed,
        canEdit: false,
        editLockCode: 'LOCKED_ACTIVE_WITH_ORDERS' as const,
        editLockReason:
          promotionKind === 'ROOM_RENTAL'
            ? `Chương trình giảm giá thuê phòng đang diễn ra và đã có ${usedOrdersCount} đơn hàng phát sinh sử dụng ưu đãi. Đã khóa chết chỉnh sửa: không được đổi mức giảm, không được thêm hoặc bớt loại phòng áp dụng.`
            : `Chương trình giảm giá dịch vụ đang diễn ra và đã có ${usedOrdersCount} đơn đặt dịch vụ sử dụng ưu đãi. Đã khóa chết chỉnh sửa: không được đổi mức giảm, không được thêm hoặc bớt gói dịch vụ áp dụng.`,
      };
    }

    return {
      promotionKind,
      hasStarted,
      hasEnded,
      usedOrdersCount,
      hasOrdersUsed,
      canEdit: true,
      editLockCode: null,
      editLockReason: null,
    };
  }

  private async resolveAndValidateCampaignTargets(
    hotelId: string,
    input: {
      promotionKind?: 'ROOM_RENTAL' | 'ROOM_SERVICE';
      roomSelectionMode?: 'ALL_ROOMS' | 'SELECTED_ROOMS';
      applyRoomDiscount?: boolean;
      applyServiceDiscount?: boolean;
      serviceSelectionMode?: 'NONE' | 'ALL_ROOM_SERVICES' | 'SELECTED_ROOM_SERVICES';
      serviceDiscountType?: PromotionDiscountType;
      serviceDiscountValue?: number;
      chargeComponentType?: ChargeComponentType;
      targetScope?: PromotionTargetScope;
      targetRoomIds?: string[] | null;
      targetServiceIds?: string[] | null;
      discountType?: PromotionDiscountType;
      discountValue?: number;
      benefitKind?: BenefitKind;
      packageConfig?: PromotionCampaign['packageConfig'];
    },
    runner?: { query?: (sql: string, params?: unknown[]) => Promise<unknown[]> },
  ) {
    const querySource = runner?.query
      ? runner
      : typeof (this.dataSource as { query?: unknown })?.query === 'function'
      ? (this.dataSource as { query: (sql: string, params?: unknown[]) => Promise<unknown[]> })
      : null;

    if (querySource?.query) {
      const hotelRows = await querySource.query(
        `SELECT id, status FROM hotels WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
        [hotelId],
      );
      if (
        Array.isArray(hotelRows) &&
        hotelRows.length > 0 &&
        (hotelRows[0] as { status?: string }).status &&
        String((hotelRows[0] as { status?: string }).status) !== 'ACTIVE'
      ) {
        throw new ForbiddenException(`Khách sạn #${hotelId} hiện không ở trạng thái hoạt động (ACTIVE).`);
      }
    }

    // 1. Tách biệt tuyệt đối 2 kiểu chương trình giảm giá (Không cho gộp chung phòng + dịch vụ trong 1 chương trình)
    if (
      (input.applyRoomDiscount === true && input.applyServiceDiscount === true) ||
      (input.promotionKind === 'ROOM_RENTAL' && input.applyServiceDiscount === true) ||
      (input.promotionKind === 'ROOM_SERVICE' && input.applyRoomDiscount === true)
    ) {
      throw new BadRequestException(
        'Hệ thống tách riêng 2 loại chương trình giảm giá độc lập: (1) Giảm giá thuê phòng khách sạn hoặc (2) Giảm giá dịch vụ của từng loại phòng. Không được gộp chung cả hai trong cùng một chương trình.',
      );
    }

    const explicitKind = input.promotionKind || input.packageConfig?.promotionKind;
    const resolvedPromotionKind: 'ROOM_RENTAL' | 'ROOM_SERVICE' =
      explicitKind ||
      (input.chargeComponentType === ChargeComponentType.SERVICE_ITEM ||
      input.applyServiceDiscount === true ||
      input.targetScope === PromotionTargetScope.SERVICE_IDS ||
      input.targetScope === PromotionTargetScope.ALL_SERVICES
        ? 'ROOM_SERVICE'
        : 'ROOM_RENTAL');

    const hasQuotaBenefit =
      resolvedPromotionKind === 'ROOM_RENTAL' &&
      input.benefitKind === BenefitKind.INCLUDED_QUOTA &&
      Array.isArray(input.packageConfig?.includedQuotas) &&
      input.packageConfig!.includedQuotas!.some((q) => Number(q.quantity || 0) > 0);

    if (
      resolvedPromotionKind === 'ROOM_RENTAL' &&
      input.applyRoomDiscount === false &&
      !hasQuotaBenefit
    ) {
      throw new BadRequestException(
        'Chương trình giảm giá thuê phòng bắt buộc phải bật áp dụng mức giảm cho ít nhất 1 loại phòng.',
      );
    }
    if (resolvedPromotionKind === 'ROOM_SERVICE' && input.applyServiceDiscount === false) {
      throw new BadRequestException(
        'Chương trình giảm giá dịch vụ bắt buộc phải bật áp dụng mức giảm cho ít nhất 1 loại dịch vụ của phòng.',
      );
    }

    const catalogRooms = await this.loadHotelRoomsAndServicesCatalog(hotelId, runner);
    const hasCatalogRooms = catalogRooms.length > 0;

    // 2. Xác định các loại phòng của khách sạn
    const rawRoomIds = (
      Array.isArray(input.targetRoomIds)
        ? input.targetRoomIds
        : Array.isArray(input.packageConfig?.allocatedRoomIds)
          ? input.packageConfig!.allocatedRoomIds!
          : []
    )
      .map((r) => String(r).trim())
      .filter(Boolean);
    const uniqueRoomIds = [...new Set(rawRoomIds)];

    const resolvedRoomSelectionMode: 'ALL_ROOMS' | 'SELECTED_ROOMS' | null =
      resolvedPromotionKind === 'ROOM_SERVICE'
        ? input.roomSelectionMode ||
          input.packageConfig?.roomSelectionMode ||
          (uniqueRoomIds.length > 0 ? 'SELECTED_ROOMS' : 'ALL_ROOMS')
        : input.roomSelectionMode ||
          input.packageConfig?.roomSelectionMode ||
          (input.targetScope === PromotionTargetScope.ALL_ROOMS
            ? 'ALL_ROOMS'
            : uniqueRoomIds.length > 0 || input.targetScope === PromotionTargetScope.ROOM_IDS
            ? 'SELECTED_ROOMS'
            : null);

    if (!resolvedRoomSelectionMode) {
      throw new BadRequestException(
        'Chương trình giảm giá thuê phòng bắt buộc phải chọn ít nhất 1 loại phòng của khách sạn (hoặc Tất cả loại phòng).',
      );
    }

    let selectedRooms = catalogRooms;
    let resolvedTargetRoomIds: string[] | null = null;

    if (resolvedRoomSelectionMode === 'ALL_ROOMS') {
      if (typeof this.roomRepo?.find === 'function' && catalogRooms.length === 0) {
        throw new BadRequestException(
          'Khách sạn hiện chưa có loại phòng nào đang hoạt động để áp dụng chương trình giảm giá.',
        );
      }
      resolvedTargetRoomIds = null;
      selectedRooms = catalogRooms;
    } else {
      if (uniqueRoomIds.length === 0) {
        throw new BadRequestException(
          'Bắt buộc phải chọn ít nhất 1 loại phòng trong khách sạn cho chương trình giảm giá.',
        );
      }
      if (hasCatalogRooms) {
        const roomMap = new Map(catalogRooms.map((r) => [String(r.id), r]));
        const invalidRoom = uniqueRoomIds.find((rid) => !roomMap.has(rid));
        if (invalidRoom) {
          throw new ForbiddenException(
            `Loại phòng #${invalidRoom} không tồn tại hoặc không thuộc khách sạn đang thao tác.`,
          );
        }
        selectedRooms = uniqueRoomIds.map((rid) => roomMap.get(rid)!);
      } else if (querySource?.query) {
        const numericRooms = uniqueRoomIds.filter((r) => /^\d+$/.test(r));
        if (numericRooms.length > 0) {
          const ph = numericRooms.map(() => '?').join(',');
          const roomRows = (await querySource.query(
            `SELECT id, hotel_id AS hotelId, name, price_per_night AS pricePerNight
             FROM rooms WHERE id IN (${ph}) AND deleted_at IS NULL`,
            numericRooms,
          )) as Array<{ id: string | number; hotelId: string | number; name?: string; pricePerNight?: number | string }>;
          if (
            Array.isArray(roomRows) &&
            (roomRows.some((r) => String(r.hotelId) !== String(hotelId)) ||
              roomRows.length !== new Set(numericRooms).size)
          ) {
            throw new ForbiddenException('Một hoặc nhiều loại phòng mục tiêu không thuộc khách sạn đang thao tác.');
          }
          selectedRooms = roomRows.map((rr) => ({
            id: String(rr.id),
            hotelId: String(rr.hotelId),
            name: String(rr.name || `Phòng #${rr.id}`),
            serviceTier: 'STANDARD',
            pricePerNight: Math.max(0, Number(rr.pricePerNight || 0)),
            maxAdults: 2,
            maxChildren: 0,
            status: 'AVAILABLE',
            services: [],
          }));
        }
      }
      resolvedTargetRoomIds = uniqueRoomIds;
    }

    // 3A. KIỂU 1: CHƯƠNG TRÌNH GIẢM GIÁ THUÊ PHÒNG CỦA KHÁCH SẠN (ROOM_RENTAL)
    if (resolvedPromotionKind === 'ROOM_RENTAL') {
      const roomDiscountType = input.discountType || PromotionDiscountType.FIXED_AMOUNT;
      const roomDiscountValue = Number(input.discountValue ?? 0);

      if (!hasQuotaBenefit) {
        if (!Number.isFinite(roomDiscountValue) || roomDiscountValue <= 0) {
          throw new BadRequestException('Giá trị giảm giá thuê phòng phải lớn hơn 0.');
        }

        if (roomDiscountType === PromotionDiscountType.PERCENT) {
          if (roomDiscountValue >= MAX_PROMOTION_DISCOUNT_PERCENT_EXCLUSIVE) {
            throw new BadRequestException(
              `Tỷ lệ phần trăm giảm giá thuê phòng chỉ được phép dưới ${MAX_PROMOTION_DISCOUNT_PERCENT_EXCLUSIVE}% (không được từ ${MAX_PROMOTION_DISCOUNT_PERCENT_EXCLUSIVE}% trở lên).`,
            );
          }
          if (selectedRooms.length > 0) {
            const zeroPriceRoom = selectedRooms.find((r) => Number(r.pricePerNight || 0) <= 0);
            if (zeroPriceRoom) {
              throw new BadRequestException(
                `Loại phòng "${zeroPriceRoom.name}" có giá thuê gốc 0đ nên không thể áp dụng chương trình giảm giá.`,
              );
            }
          }
        } else {
          // Giảm số tiền mặc định cố định (FIXED_AMOUNT / SERVICE_CREDIT): bắt buộc < giá thuê gốc của từng phòng được chọn
          if (selectedRooms.length > 0) {
            const sortedByPrice = [...selectedRooms].sort(
              (a, b) => Number(a.pricePerNight || 0) - Number(b.pricePerNight || 0),
            );
            const lowestRoom = sortedByPrice[0];
            const lowestPrice = Number(lowestRoom.pricePerNight || 0);
            if (lowestPrice <= 0 || roomDiscountValue >= lowestPrice) {
              throw new BadRequestException(
                `Số tiền giảm mặc định (${roomDiscountValue.toLocaleString('vi-VN')}đ) bắt buộc phải nhỏ hơn giá thuê phòng gốc của loại phòng "${lowestRoom.name}" (${lowestPrice.toLocaleString('vi-VN')}đ/đêm).`,
              );
            }
          }
        }
      }

      const normalizedPackageConfig: NonNullable<PromotionCampaign['packageConfig']> = {
        ...(input.packageConfig || {}),
        promotionKind: 'ROOM_RENTAL',
        roomSelectionMode: resolvedRoomSelectionMode,
        applyRoomDiscount: true,
        applyServiceDiscount: false,
        serviceSelectionMode: 'NONE',
        serviceDiscountType: undefined,
        serviceDiscountValue: 0,
      };

      return {
        promotionKind: 'ROOM_RENTAL' as const,
        chargeComponentType:
          input.chargeComponentType === ChargeComponentType.PACKAGE_COMPONENT
            ? ChargeComponentType.PACKAGE_COMPONENT
            : ChargeComponentType.ROOM_NIGHT,
        targetScope:
          resolvedRoomSelectionMode === 'ALL_ROOMS'
            ? PromotionTargetScope.ALL_ROOMS
            : PromotionTargetScope.ROOM_IDS,
        targetRoomIds: resolvedTargetRoomIds,
        targetServiceIds: null,
        discountType: roomDiscountType,
        discountValue: roomDiscountValue,
        packageConfig: normalizedPackageConfig,
      };
    }

    // 3B. KIỂU 2: CHƯƠNG TRÌNH GIẢM GIÁ CHO CÁC GÓI DỊCH VỤ TRẢ PHÍ CỦA TỪNG LOẠI PHÒNG (ROOM_SERVICE)
    // Tách riêng chính sách kiểm tra: CHỈ cho phép tạo chương trình giảm giá cho các dịch vụ CÓ TRẢ PHÍ (> 0đ),
    // cấm tuyệt đối các dịch vụ miễn phí chung và dịch vụ miễn phí mặc định đã có sẵn theo hạng phòng.
    const resolvedServiceSelectionMode: 'ALL_ROOM_SERVICES' | 'SELECTED_ROOM_SERVICES' =
      input.serviceSelectionMode === 'ALL_ROOM_SERVICES' ||
      input.packageConfig?.serviceSelectionMode === 'ALL_ROOM_SERVICES' ||
      input.targetScope === PromotionTargetScope.ALL_SERVICES
        ? 'ALL_ROOM_SERVICES'
        : 'SELECTED_ROOM_SERVICES';

    const { selectedServicesList, resolvedTargetServiceIds } =
      await validatePaidOnlyServicesForCampaign({
        hotelId,
        hasCatalogRooms,
        allCatalogRooms: catalogRooms,
        selectedRooms,
        resolvedServiceSelectionMode,
        targetServiceIds: input.targetServiceIds,
        querySource,
      });

    const svcDiscountType =
      input.serviceDiscountType ||
      input.discountType ||
      input.packageConfig?.serviceDiscountType ||
      PromotionDiscountType.PERCENT;

    const svcDiscountValue =
      input.serviceDiscountValue !== undefined
        ? Number(input.serviceDiscountValue)
        : input.discountValue !== undefined
        ? Number(input.discountValue)
        : Number(input.packageConfig?.serviceDiscountValue ?? 0);

    if (!Number.isFinite(svcDiscountValue) || svcDiscountValue <= 0) {
      throw new BadRequestException('Giá trị giảm giá của gói dịch vụ phải lớn hơn 0.');
    }

    if (svcDiscountType === PromotionDiscountType.PERCENT) {
      if (svcDiscountValue >= MAX_PROMOTION_DISCOUNT_PERCENT_EXCLUSIVE) {
        throw new BadRequestException(
          `Tỷ lệ phần trăm giảm giá dịch vụ chỉ được phép dưới ${MAX_PROMOTION_DISCOUNT_PERCENT_EXCLUSIVE}% (không được từ ${MAX_PROMOTION_DISCOUNT_PERCENT_EXCLUSIVE}% trở lên).`,
        );
      }
    } else {
      // Giảm số tiền mặc định cố định cho gói dịch vụ: bắt buộc < giá gốc của từng gói dịch vụ được chọn
      if (selectedServicesList.length > 0) {
        const sortedByBasePrice = [...selectedServicesList].sort(
          (a, b) => Number(a.basePrice || 0) - Number(b.basePrice || 0),
        );
        const lowestSvc = sortedByBasePrice[0];
        const lowestSvcPrice = Number(lowestSvc.basePrice || 0);
        if (lowestSvcPrice <= 0 || svcDiscountValue >= lowestSvcPrice) {
          throw new BadRequestException(
            `Số tiền giảm mặc định (${svcDiscountValue.toLocaleString('vi-VN')}đ) bắt buộc phải nhỏ hơn giá gốc của gói dịch vụ "${lowestSvc.name}" (${lowestSvcPrice.toLocaleString('vi-VN')}đ/${lowestSvc.unit}).`,
          );
        }
      }
    }

    const effectiveRoomScopeMode = resolvedRoomSelectionMode || 'ALL_ROOMS';
    const normalizedPackageConfig: NonNullable<PromotionCampaign['packageConfig']> = {
      ...(input.packageConfig || {}),
      promotionKind: 'ROOM_SERVICE',
      roomSelectionMode: effectiveRoomScopeMode,
      allocatedRoomIds:
        effectiveRoomScopeMode === 'SELECTED_ROOMS' && resolvedTargetRoomIds
          ? resolvedTargetRoomIds
          : undefined,
      applyRoomDiscount: false,
      applyServiceDiscount: true,
      serviceSelectionMode: resolvedServiceSelectionMode,
      serviceDiscountType: svcDiscountType,
      serviceDiscountValue: svcDiscountValue,
    };

    return {
      promotionKind: 'ROOM_SERVICE' as const,
      chargeComponentType: ChargeComponentType.SERVICE_ITEM,
      targetScope:
        resolvedServiceSelectionMode === 'ALL_ROOM_SERVICES' &&
        (!resolvedTargetServiceIds || resolvedTargetServiceIds.length === 0)
          ? PromotionTargetScope.ALL_SERVICES
          : PromotionTargetScope.SERVICE_IDS,
      targetRoomIds: null,
      targetServiceIds: resolvedTargetServiceIds,
      discountType: svcDiscountType,
      discountValue: svcDiscountValue,
      packageConfig: normalizedPackageConfig,
    };
  }

  async createCampaign(actor: { id: string; role: string }, dto: CreatePromotionCampaignDto) {
    await this.assertHotelManager(actor, dto.hotelId);
    const timeWindow = this.validateAndNormalizeCampaignTimeWindow({
      stayStartDate: dto.stayStartDate,
      stayEndDate: dto.stayEndDate,
      stayEndExclusiveDate: dto.stayEndExclusiveDate,
      bookableStartAt: dto.bookableStartAt,
      bookableEndAt: dto.bookableEndAt,
      isCreate: true,
      hasStartedAlready: false,
    });
    if (dto.serviceStartHour !== undefined && dto.serviceEndHour !== undefined) {
      if (
        dto.serviceStartHour < 0 ||
        dto.serviceEndHour > 24 ||
        dto.serviceStartHour >= dto.serviceEndHour
      ) {
        throw new BadRequestException('Khung giờ dịch vụ [serviceStartHour, serviceEndHour) không hợp lệ.');
      }
    }

    const resolvedTargets = await this.resolveAndValidateCampaignTargets(dto.hotelId, {
      promotionKind: dto.promotionKind,
      roomSelectionMode: dto.roomSelectionMode,
      applyRoomDiscount: dto.applyRoomDiscount,
      applyServiceDiscount: dto.applyServiceDiscount,
      serviceSelectionMode: dto.serviceSelectionMode,
      serviceDiscountType: dto.serviceDiscountType,
      serviceDiscountValue: dto.serviceDiscountValue,
      chargeComponentType: dto.chargeComponentType,
      targetScope: dto.targetScope,
      targetRoomIds: dto.targetRoomIds,
      targetServiceIds: dto.targetServiceIds,
      discountType: dto.discountType,
      discountValue: dto.discountValue,
      benefitKind: dto.benefitKind,
      packageConfig: dto.packageConfig || null,
    });

    const candidate = this.campaignRepo.create({
      hotelId: dto.hotelId,
      code: dto.code.trim().toUpperCase(),
      name: dto.name.trim(),
      description: dto.description || null,
      campaignType: dto.campaignType || PromotionCampaignType.STAY_DATE,
      status: PromotionCampaignStatus.DRAFT,
      chargeComponentType: resolvedTargets.chargeComponentType,
      targetScope: resolvedTargets.targetScope,
      targetRoomIds: resolvedTargets.targetRoomIds,
      targetServiceIds: resolvedTargets.targetServiceIds,
      stayStartDate: timeWindow.stayStartDate,
      stayEndExclusiveDate: timeWindow.stayEndExclusiveDate,
      bookableStartAt: timeWindow.bookableStartAt,
      bookableEndAt: timeWindow.bookableEndAt,
      serviceStartHour:
        resolvedTargets.promotionKind === 'ROOM_SERVICE' ? (dto.serviceStartHour ?? 0) : null,
      serviceEndHour:
        resolvedTargets.promotionKind === 'ROOM_SERVICE' ? (dto.serviceEndHour ?? 24) : null,
      discountType: resolvedTargets.discountType,
      discountValue: resolvedTargets.discountValue,
      floorPrice: dto.floorPrice ?? 0,
      maxDiscountPerNight: dto.maxDiscountPerNight ?? null,
      maxDiscountPerBooking: dto.maxDiscountPerBooking ?? null,
      minNights: dto.minNights ?? 1,
      minRooms: dto.minRooms ?? 1,
      minGuests: dto.minGuests ?? 1,
      minOrderAmount: dto.minOrderAmount ?? 0,
      benefitKind: dto.benefitKind || BenefitKind.ROOM_PRICE_ADJUSTMENT,
      existingBookingsEligible: dto.existingBookingsEligible ?? true,
      retroactiveMode: dto.retroactiveMode ?? false,
      budgetTotal: dto.budgetTotal ?? null,
      maxRedemptions: dto.maxRedemptions ?? null,
      packageConfig: resolvedTargets.packageConfig,
      version: 1,
      createdBy: actor.id,
    });
    const activeOrApproved = await this.campaignRepo.find({
      where: {
        hotelId: dto.hotelId,
        status: In([
          PromotionCampaignStatus.APPROVED,
          PromotionCampaignStatus.SCHEDULED,
          PromotionCampaignStatus.ACTIVE,
        ]),
      },
    });
    const conflictWarnings = detectCampaignConflicts(candidate, activeOrApproved);
    const saved = await this.campaignRepo.save(candidate);
    const lifecycle = this.buildCampaignLifecycleState(saved, true, 0, new Date());
    return {
      campaign: Object.assign(saved, lifecycle),
      conflictWarnings,
    };
  }

  async updateCampaign(
    actor: { id: string; role: string },
    campaignId: string,
    dto: UpdatePromotionCampaignDto,
    expectedHotelId?: string,
  ) {
    return await this.dataSource.transaction(async (em) => {
      const campaign = await em.findOne(PromotionCampaign, {
        where: { id: campaignId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!campaign) {
        throw new NotFoundException(`Không tìm thấy chiến dịch khuyến mãi #${campaignId}`);
      }
      if (expectedHotelId && String(campaign.hotelId) !== String(expectedHotelId)) {
        throw new ForbiddenException('Chiến dịch khuyến mãi không thuộc khách sạn trên đường dẫn.');
      }

      // 1. Chỉ ADMIN hoặc Quản lý khách sạn (MANAGER) được phép sửa; Nhân viên thường bị chặn 403
      await this.assertHotelManager(actor, campaign.hotelId);

      const runner = em as unknown as { query?: (sql: string, params?: unknown[]) => Promise<unknown[]> };
      const now = new Date();
      const usedOrdersCount = await this.countCampaignUsedOrders(campaign, runner);
      const lifecycle = this.buildCampaignLifecycleState(campaign, true, usedOrdersCount, now);

      // 2. Chặn sửa khi đã kết thúc hoặc khi ĐANG DIỄN RA VÀ ĐÃ CÓ ĐƠN HÀNG SỬ DỤNG ƯU ĐÃI (Khóa chết form edit!)
      if (!lifecycle.canEdit) {
        throw new ConflictException(
          `${lifecycle.editLockCode || 'CAMPAIGN_LOCKED'}: ${lifecycle.editLockReason}`,
        );
      }

      const existingKind = lifecycle.promotionKind;
      const requestedKind = dto.promotionKind || dto.packageConfig?.promotionKind;
      if (requestedKind && requestedKind !== existingKind) {
        throw new BadRequestException(
          'Không được phép chuyển đổi loại chương trình giữa Giảm giá thuê phòng và Giảm giá dịch vụ phòng.',
        );
      }

      const timeWindow = this.validateAndNormalizeCampaignTimeWindow({
        stayStartDate: dto.stayStartDate,
        stayEndDate: dto.stayEndDate,
        stayEndExclusiveDate: dto.stayEndExclusiveDate,
        bookableStartAt: dto.bookableStartAt,
        bookableEndAt: dto.bookableEndAt,
        isCreate: false,
        hasStartedAlready: lifecycle.hasStarted,
        existingStayStartDate: campaign.stayStartDate,
        existingStayEndExclusiveDate: campaign.stayEndExclusiveDate,
        existingBookableStartAt: campaign.bookableStartAt,
        existingBookableEndAt: campaign.bookableEndAt,
        hotelTimezone: campaign.hotelTimezone,
        now,
      });
      const nextStayStartDate = timeWindow.stayStartDate;
      const nextStayEndExclusiveDate = timeWindow.stayEndExclusiveDate;

      const nextServiceStartHour =
        dto.serviceStartHour !== undefined ? dto.serviceStartHour : campaign.serviceStartHour;
      const nextServiceEndHour =
        dto.serviceEndHour !== undefined ? dto.serviceEndHour : campaign.serviceEndHour;

      if (
        nextServiceStartHour !== null &&
        nextServiceStartHour !== undefined &&
        nextServiceEndHour !== null &&
        nextServiceEndHour !== undefined
      ) {
        if (
          nextServiceStartHour < 0 ||
          nextServiceEndHour > 24 ||
          nextServiceStartHour >= nextServiceEndHour
        ) {
          throw new BadRequestException(
            'Khung giờ dịch vụ [serviceStartHour, serviceEndHour) không hợp lệ.',
          );
        }
      }

      const mergedPackageConfig = {
        ...(campaign.packageConfig || {}),
        ...(dto.packageConfig || {}),
      };

      const resolvedTargets = await this.resolveAndValidateCampaignTargets(
        campaign.hotelId,
        {
          promotionKind: existingKind,
          roomSelectionMode:
            dto.roomSelectionMode ??
            dto.packageConfig?.roomSelectionMode ??
            campaign.packageConfig?.roomSelectionMode ??
            (campaign.targetScope === PromotionTargetScope.ALL_ROOMS ? 'ALL_ROOMS' : 'SELECTED_ROOMS'),
          applyRoomDiscount:
            dto.applyRoomDiscount ??
            dto.packageConfig?.applyRoomDiscount ??
            (existingKind === 'ROOM_RENTAL'),
          applyServiceDiscount:
            dto.applyServiceDiscount ??
            dto.packageConfig?.applyServiceDiscount ??
            (existingKind === 'ROOM_SERVICE'),
          serviceSelectionMode:
            dto.serviceSelectionMode ??
            dto.packageConfig?.serviceSelectionMode ??
            campaign.packageConfig?.serviceSelectionMode ??
            (campaign.targetScope === PromotionTargetScope.ALL_SERVICES
              ? 'ALL_ROOM_SERVICES'
              : existingKind === 'ROOM_SERVICE'
              ? 'SELECTED_ROOM_SERVICES'
              : 'NONE'),
          serviceDiscountType:
            dto.serviceDiscountType ??
            dto.packageConfig?.serviceDiscountType ??
            (existingKind === 'ROOM_SERVICE' ? dto.discountType : undefined) ??
            campaign.packageConfig?.serviceDiscountType ??
            (existingKind === 'ROOM_SERVICE' ? campaign.discountType : undefined),
          serviceDiscountValue:
            dto.serviceDiscountValue ??
            dto.packageConfig?.serviceDiscountValue ??
            (existingKind === 'ROOM_SERVICE' ? dto.discountValue : undefined) ??
            campaign.packageConfig?.serviceDiscountValue ??
            (existingKind === 'ROOM_SERVICE' ? Number(campaign.discountValue || 0) : undefined),
          chargeComponentType:
            existingKind === 'ROOM_SERVICE'
              ? ChargeComponentType.SERVICE_ITEM
              : dto.chargeComponentType ?? campaign.chargeComponentType,
          targetScope: dto.targetScope ?? campaign.targetScope,
          targetRoomIds: dto.targetRoomIds !== undefined ? dto.targetRoomIds : campaign.targetRoomIds,
          targetServiceIds:
            dto.targetServiceIds !== undefined ? dto.targetServiceIds : campaign.targetServiceIds,
          discountType: dto.discountType ?? campaign.discountType,
          discountValue:
            dto.discountValue !== undefined ? dto.discountValue : Number(campaign.discountValue || 0),
          benefitKind: dto.benefitKind ?? campaign.benefitKind,
          packageConfig: mergedPackageConfig,
        },
        runner,
      );

      if (dto.name !== undefined) campaign.name = dto.name.trim();
      if (dto.description !== undefined) campaign.description = dto.description || null;
      if (dto.campaignType !== undefined) campaign.campaignType = dto.campaignType;
      campaign.stayStartDate = nextStayStartDate;
      campaign.stayEndExclusiveDate = nextStayEndExclusiveDate;
      campaign.bookableStartAt = timeWindow.bookableStartAt;
      campaign.bookableEndAt = timeWindow.bookableEndAt;
      campaign.serviceStartHour =
        existingKind === 'ROOM_SERVICE' ? (nextServiceStartHour ?? 0) : null;
      campaign.serviceEndHour =
        existingKind === 'ROOM_SERVICE' ? (nextServiceEndHour ?? 24) : null;
      campaign.chargeComponentType = resolvedTargets.chargeComponentType;
      campaign.targetScope = resolvedTargets.targetScope;
      campaign.targetRoomIds = resolvedTargets.targetRoomIds;
      campaign.targetServiceIds = resolvedTargets.targetServiceIds;
      campaign.discountType = resolvedTargets.discountType;
      campaign.discountValue = resolvedTargets.discountValue;
      campaign.packageConfig = resolvedTargets.packageConfig;

      if (dto.floorPrice !== undefined) campaign.floorPrice = dto.floorPrice;
      if (dto.maxDiscountPerNight !== undefined) campaign.maxDiscountPerNight = dto.maxDiscountPerNight;
      if (dto.maxDiscountPerBooking !== undefined) {
        campaign.maxDiscountPerBooking = dto.maxDiscountPerBooking;
      }
      if (dto.minNights !== undefined) campaign.minNights = dto.minNights;
      if (dto.minRooms !== undefined) campaign.minRooms = dto.minRooms;
      if (dto.minGuests !== undefined) campaign.minGuests = dto.minGuests;
      if (dto.minOrderAmount !== undefined) campaign.minOrderAmount = dto.minOrderAmount;
      if (dto.benefitKind !== undefined) campaign.benefitKind = dto.benefitKind;
      if (dto.existingBookingsEligible !== undefined) {
        campaign.existingBookingsEligible = dto.existingBookingsEligible;
      }
      if (dto.retroactiveMode !== undefined) campaign.retroactiveMode = dto.retroactiveMode;
      if (dto.budgetTotal !== undefined) campaign.budgetTotal = dto.budgetTotal;
      if (dto.maxRedemptions !== undefined) campaign.maxRedemptions = dto.maxRedemptions;

      const activeList = await em.find(PromotionCampaign, {
        where: {
          hotelId: campaign.hotelId,
          status: In([
            PromotionCampaignStatus.APPROVED,
            PromotionCampaignStatus.SCHEDULED,
            PromotionCampaignStatus.ACTIVE,
          ]),
        },
      });
      const conflicts = detectCampaignConflicts(campaign, activeList);

      if (
        [
          PromotionCampaignStatus.APPROVED,
          PromotionCampaignStatus.SCHEDULED,
          PromotionCampaignStatus.ACTIVE,
        ].includes(campaign.status) &&
        conflicts.length > 0
      ) {
        throw new ConflictException(
          `Không thể lưu thay đổi do xung đột giảm giá chồng lấn: ${conflicts.map((c) => c.reason).join('; ')}`,
        );
      }

      campaign.version = Number(campaign.version || 1) + 1;
      const saved = await em.save(PromotionCampaign, campaign);
      const updatedLifecycle = this.buildCampaignLifecycleState(saved, true, usedOrdersCount, now);
      void notifyNextJsPromotionRevalidate(campaign.hotelId, 'PROMOTION_UPDATED');
      return {
        campaign: Object.assign(saved, updatedLifecycle),
        conflictWarnings: conflicts,
      };
    });
  }

  async approveAndActivateCampaign(actor: { id: string; role: string }, campaignId: string) {
    const result = await this.dataSource.transaction(async (em) => {
      const campaign = await em.findOne(PromotionCampaign, {
        where: { id: campaignId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!campaign) throw new NotFoundException(`Không tìm thấy chiến dịch #${campaignId}`);
      await this.assertHotelManager(actor, campaign.hotelId);

      if (![PromotionCampaignStatus.DRAFT, PromotionCampaignStatus.SUBMITTED, PromotionCampaignStatus.APPROVED].includes(campaign.status)) {
        throw new ConflictException(`Không thể kích hoạt chiến dịch từ trạng thái ${campaign.status}`);
      }
      if (campaign.budgetTotal !== null && Number(campaign.budgetTotal) <= 0) {
        throw new BadRequestException('Ngân sách chiến dịch = 0 nên không thể kích hoạt cấp mới.');
      }

      if (this.inferCampaignPromotionKind(campaign) === 'ROOM_SERVICE') {
        const catalogRooms = await this.loadHotelRoomsAndServicesCatalog(
          campaign.hotelId,
          em as unknown as { query?: (sql: string, params?: unknown[]) => Promise<unknown[]> },
        );
        assertServiceCampaignHasNoComplimentaryTargetsOnActivation({
          targetServiceIds: campaign.targetServiceIds,
          scopedRoomIds:
            campaign.targetRoomIds || campaign.packageConfig?.allocatedRoomIds || null,
          catalogRooms,
        });
      }

      if (em.query) {
        await em.query(
          `INSERT IGNORE INTO hotel_assignment_dispatch_locks (hotel_id, version, updated_at) VALUES (?, 0, NOW())`,
          [campaign.hotelId],
        );
        await em.query(
          `SELECT hotel_id FROM hotel_assignment_dispatch_locks WHERE hotel_id = ? FOR UPDATE`,
          [campaign.hotelId],
        );
      }

      const activeList = await em.find(PromotionCampaign, {
        where: {
          hotelId: campaign.hotelId,
          status: In([PromotionCampaignStatus.APPROVED, PromotionCampaignStatus.SCHEDULED, PromotionCampaignStatus.ACTIVE]),
        },
      });
      const conflicts = detectCampaignConflicts(campaign, activeList);
      if (conflicts.length > 0) {
        throw new ConflictException(
          `Chặn kích hoạt do xung đột giảm giá chồng lấn: ${conflicts.map((c) => c.reason).join('; ')}`,
        );
      }

      const now = new Date();
      campaign.status = PromotionCampaignStatus.ACTIVE;
      campaign.approvedBy = actor.id;
      campaign.approvedAt = now;
      campaign.publishedAt = now;
      const savedCampaign = await em.save(PromotionCampaign, campaign);

      if (savedCampaign.existingBookingsEligible && this.outboxService) {
        await this.outboxService.addEvent(
          em,
          'promotion.retroactive_scan_requested',
          'PromotionCampaign',
          String(savedCampaign.id),
          {
            campaignId: savedCampaign.id,
            hotelId: savedCampaign.hotelId,
            version: savedCampaign.version,
            actorId: actor.id,
          },
        );
      }

      return savedCampaign;
    });

    if (result.existingBookingsEligible) {
      if (this.inStayCompensationService) {
        // Chỉ cộng bù số dư cho các khách hàng ĐÃ THANH TOÁN và ĐANG LƯU TRÚ THỰC TẾ (CHECKED_IN) có thuê đúng loại phòng hoặc có sử dụng dịch vụ trả phí
        await this.inStayCompensationService.compensateInStayBookingsForHotel(
          result.hotelId,
          actor,
          String(result.id),
        );
      } else {
        let cursor = '0';
        let safetyPages = 0;
        while (safetyPages < 50) {
          safetyPages += 1;
          const page = await this.evaluateExistingBookingsForHotel(result.hotelId, actor, 50, cursor);
          if (!page.hasMore || !page.nextCursor || page.nextCursor === cursor) break;
          cursor = page.nextCursor;
        }
      }
    }
    void notifyNextJsPromotionRevalidate(result.hotelId, 'PROMOTION_ACTIVATED');
    return result;
  }

  async pauseCampaign(actor: { id: string; role: string }, campaignId: string, reason?: string) {
    const campaign = await this.campaignRepo.findOne({ where: { id: campaignId } });
    if (!campaign) throw new NotFoundException(`Không tìm thấy chiến dịch #${campaignId}`);
    await this.assertHotelManager(actor, campaign.hotelId);
    campaign.status = PromotionCampaignStatus.PAUSED;
    campaign.pausedReason = reason || 'Quản lý tạm dừng cấp mới';
    const saved = await this.campaignRepo.save(campaign);
    void notifyNextJsPromotionRevalidate(campaign.hotelId, 'PROMOTION_PAUSED');
    return saved;
  }

  async getHotelCampaigns(hotelId: string, actor?: { id: string; role: string }) {
    if (!actor || actor.role === 'CUSTOMER') {
      throw new ForbiddenException('Khách hàng không được truy cập danh sách chiến dịch nội bộ. Vui lòng dùng endpoint public /hotels/:hotelId/active.');
    }
    if (actor.role === 'EMPLOYEE') {
      if (!(await this.staffAvailabilityService.isStaffAtHotel(actor.id, hotelId))) {
        throw new ForbiddenException('Bạn không thuộc nhân sự khách sạn này.');
      }
    }
    const now = new Date();
    await this.expireEndedCampaignsForHotel(hotelId, now);
    const canManage = await this.canActorManageHotelPromotions(actor, hotelId);
    const list = await this.campaignRepo.find({
      where: { hotelId },
      order: { createdAt: 'DESC' },
    });
    const enriched = await Promise.all(
      list.map(async (c) => {
        const usedOrdersCount = await this.countCampaignUsedOrders(c);
        const lifecycle = this.buildCampaignLifecycleState(c, canManage, usedOrdersCount, now);
        return Object.assign(c, lifecycle);
      }),
    );
    return enriched;
  }

  async calculateAndSaveQuote(dto: CalculateQuoteDto, actor?: { id: string; role: string }) {
    if (Array.isArray(dto.items) && dto.items.length > 0) {
      if (!this.multiRoomInvoiceService) {
        throw new BadRequestException(
          'Dịch vụ báo giá hóa đơn gộp nhiều loại phòng chưa sẵn sàng.',
        );
      }
      return await this.multiRoomInvoiceService.calculateAndSaveMultiRoomQuote(dto, actor);
    }
    if (!dto.roomId) {
      throw new BadRequestException('Vui lòng chọn loại phòng để tính báo giá.');
    }
    const room = await this.roomRepo.findOne({ where: { id: dto.roomId } });
    if (!room) throw new NotFoundException(`Không tìm thấy phòng #${dto.roomId}`);
    if (dto.hotelId !== undefined && String(dto.hotelId).trim() !== '' && String(dto.hotelId) !== String(room.hotelId)) {
      throw new ForbiddenException(
        'CROSS_HOTEL_MISMATCH: Loại phòng đã chọn không thuộc khách sạn đang truy cập.',
      );
    }

    const roomCount = Math.max(1, Math.floor(Number(dto.roomCount ?? 1)));
    const capacityCheck = validateRoomGuestCapacity({
      room,
      roomCount,
      totalGuests: dto.totalGuests ?? 2,
      adultsCount: dto.adultsCount,
      childrenCount: dto.childrenCount,
    });

    const quoteNow = new Date();
    await this.expireEndedCampaignsForHotel(String(room.hotelId), quoteNow);
    const activeCampaigns = await this.campaignRepo.find({
      where: { hotelId: String(room.hotelId), status: PromotionCampaignStatus.ACTIVE },
    });

    const stayNightsCount = enumerateStayNights(
      toLocalHotelDate(dto.checkInAt, 'Asia/Ho_Chi_Minh'),
      toLocalHotelDate(dto.checkOutAt, 'Asia/Ho_Chi_Minh'),
    ).length;

    const tierCatalogInfo = await loadEffectiveRoomTierCatalogFromDataSource(
      this.dataSource as unknown as Parameters<typeof loadEffectiveRoomTierCatalogFromDataSource>[0],
      { id: room.id, hotelId: room.hotelId },
    );

    let effectiveSelectedServices: Array<{ serviceId: string; quantity: number }> | undefined;
    let serviceCatalog = new Map<string, ServiceCatalogRecord>();
    let tierServiceBreakdowns: ResolvedTierServiceBreakdown[] = [];

    if (tierCatalogInfo.hasTierConfiguration) {
      const resolvedTier = resolvePreBookingTierServiceSelections({
        hotelId: String(room.hotelId),
        roomId: String(room.id),
        roomName: room.name,
        roomCount,
        nightsCount: stayNightsCount,
        effectiveCatalog: tierCatalogInfo.effectiveCatalog,
        selectedServices: dto.selectedServices,
      });
      effectiveSelectedServices = resolvedTier.payableSelections;
      serviceCatalog = resolvedTier.payableCatalogMap;
      tierServiceBreakdowns = resolvedTier.tierBreakdowns;
    } else {
      effectiveSelectedServices = (dto.selectedServices || [])
        .map((s) => ({
          serviceId: s.serviceId,
          quantity: Number(s.quantity ?? s.totalQuantity ?? 0),
        }))
        .filter((s) => s.quantity > 0);

      if (effectiveSelectedServices.length > 0 && typeof this.dataSource?.getRepository === 'function') {
        const roomServiceRepo = this.dataSource.getRepository(RoomService);
        if (roomServiceRepo && typeof roomServiceRepo.find === 'function') {
          const numericIds = [
            ...new Set(
              effectiveSelectedServices
                .map((s) => Number(s.serviceId))
                .filter((n) => Number.isFinite(n) && n > 0),
            ),
          ];
          if (numericIds.length > 0) {
            const rows = await roomServiceRepo.find({
              where: { id: In(numericIds) },
              relations: ['category'],
            });
            for (const row of rows) {
              serviceCatalog.set(String(row.id), row);
            }
          }
        }
      }
    }

    const computed = computeBundledInvoiceQuote({
      hotelId: String(room.hotelId),
      roomId: String(room.id),
      baseRatePerNight: Number(room.pricePerNight),
      roomQuantity: roomCount,
      adultsCount: capacityCheck.adultsCount,
      childrenCount: capacityCheck.childrenCount,
      totalGuests: capacityCheck.totalGuests,
      checkInAt: dto.checkInAt,
      checkOutAt: dto.checkOutAt,
      activeCampaigns,
      selectedServices: effectiveSelectedServices,
      serviceCatalog,
      orderCreatedAt: quoteNow,
    });

    const quote = this.quoteRepo.create({
      quoteCode: `QT-${Date.now()}-${randomUUID().slice(0, 6).toUpperCase()}`,
      hotelId: String(room.hotelId),
      userId: actor?.id || null,
      roomId: String(room.id),
      roomQuantity: roomCount,
      totalGuests: capacityCheck.totalGuests,
      checkInLocalDate: computed.checkInLocalDate,
      checkOutLocalDate: computed.checkOutLocalDate,
      nightsCount: computed.nightsCount,
      baseTotal: computed.baseTotal,
      discountTotal: computed.discountTotal,
      payableTotal: computed.payableTotal,
      currency: 'VND',
      hotelTimezone: 'Asia/Ho_Chi_Minh',
      priceHash: computed.priceHash,
      nightlyLines: computed.nightlyLines,
      appliedCampaigns: computed.appliedCampaigns,
      status: 'ACTIVE',
      expiresAt: new Date(Date.now() + 20 * 60 * 1000),
      version: 1,
    });
    const savedQuote = await this.quoteRepo.save(quote);

    return {
      ...savedQuote,
      adultsCount: computed.adultsCount,
      childrenCount: computed.childrenCount,
      hasChildren: computed.hasChildren,
      maxAdultsPerRoom: Number(room.maxAdults || 2),
      maxChildrenPerRoom: Math.max(0, Number(room.maxChildren ?? 0)),
      roomBaseTotal: computed.roomBaseTotal,
      roomDiscountTotal: computed.roomDiscountTotal,
      roomMonetaryDiscountTotal: computed.roomMonetaryDiscountTotal,
      roomNoncashBenefitValue: computed.roomNoncashBenefitValue,
      roomPayableTotal: computed.roomPayableTotal,
      servicesGrossTotal: computed.servicesGrossTotal,
      servicesDiscountTotal: computed.servicesDiscountTotal,
      servicesNetTotal: computed.servicesNetTotal,
      serviceLines: computed.serviceLines,
      tierServiceBreakdowns,
      monetaryDiscountTotal: computed.monetaryDiscountTotal,
      noncashBenefitValue: computed.noncashBenefitValue,
    };
  }

  async getQuoteById(quoteId: string, actor?: { id: string; role: string }) {
    const quote = await this.quoteRepo.findOne({
      where: [{ id: quoteId }, { quoteCode: quoteId }],
    });
    if (!quote) throw new NotFoundException(`Không tìm thấy báo giá #${quoteId}`);
    // PP-P0-06 / PIT-07: Enforce quote ownership & hotel staff access
    if (actor && actor.role !== 'ADMIN') {
      if (actor.role === 'CUSTOMER') {
        if (!quote.userId || String(quote.userId) !== String(actor.id)) {
          throw new ForbiddenException('Bạn không có quyền đọc báo giá của khách hàng khác.');
        }
      } else if (actor.role === 'EMPLOYEE') {
        if (!(await this.staffAvailabilityService.isStaffAtHotel(actor.id, quote.hotelId))) {
          throw new ForbiddenException('Bạn không thuộc nhân sự khách sạn của báo giá này.');
        }
      }
    }
    return quote;
  }

  async getPublicActiveCampaigns(hotelId: string) {
    const now = new Date();
    await this.expireEndedCampaignsForHotel(hotelId, now);
    const list = await this.campaignRepo.find({
      where: { hotelId, status: PromotionCampaignStatus.ACTIVE },
      order: { stayStartDate: 'ASC' },
    });
    return list
      .filter((c) => isPublishedCampaignAvailableForDirectQuote(c, now))
      .map((c) => ({
        id: c.id,
        hotelId: c.hotelId,
        code: c.code,
        name: c.name,
        description: c.description,
        campaignType: c.campaignType,
        chargeComponentType: c.chargeComponentType,
        targetScope: c.targetScope,
        targetRoomIds: c.targetRoomIds,
        targetServiceIds: c.targetServiceIds,
        stayStartDate: c.stayStartDate,
        stayEndExclusiveDate: c.stayEndExclusiveDate,
        bookableStartAt: c.bookableStartAt,
        bookableEndAt: c.bookableEndAt,
        serviceStartHour: c.serviceStartHour,
        serviceEndHour: c.serviceEndHour,
        discountType: c.discountType,
        discountValue: c.discountValue,
        minNights: c.minNights,
        minRooms: c.minRooms,
        minGuests: c.minGuests,
        minOrderAmount: c.minOrderAmount,
        benefitKind: c.benefitKind,
        packageConfig: c.packageConfig,
      }));
  }

  async previewCampaign(actor: { id: string; role: string }, campaignId: string) {
    const campaign = await this.campaignRepo.findOne({ where: { id: campaignId } });
    if (!campaign) throw new NotFoundException(`Không tìm thấy chiến dịch #${campaignId}`);
    await this.assertHotelManager(actor, campaign.hotelId);
    const activeList = await this.campaignRepo.find({
      where: {
        hotelId: campaign.hotelId,
        status: In([PromotionCampaignStatus.APPROVED, PromotionCampaignStatus.SCHEDULED, PromotionCampaignStatus.ACTIVE]),
      },
    });
    const conflicts = detectCampaignConflicts(campaign, activeList);
    return {
      campaign,
      canPublish: conflicts.length === 0,
      conflicts,
    };
  }

  async quoteServiceItem(
    params: QuoteServiceItemDto & {
      hotelId?: string;
      bookingId?: string;
      baseUnitPrice?: number;
      usageAt?: Date | string;
    },
    actor?: { id: string; role: string },
  ) {
    if ((params as any).baseUnitPrice !== undefined) {
      throw new BadRequestException('Không chấp nhận đơn giá dịch vụ (baseUnitPrice) tự khai từ phía client.');
    }
    let bookingHotelId: string | null = null;
    let bookingRoomId: string | undefined = undefined;
    if (params.bookingId && typeof this.bookingRepo?.findOne === 'function') {
      const booking = await this.bookingRepo.findOne({ where: { id: String(params.bookingId) } });
      if (!booking) {
        throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${params.bookingId}`);
      }
      bookingHotelId = String(booking.hotelId);
      if (typeof this.bookingRoomRepo?.findOne === 'function') {
        const br = await this.bookingRoomRepo.findOne({ where: { bookingId: String(params.bookingId) } });
        if (br?.roomId) {
          bookingRoomId = String(br.roomId);
        }
      }
      if ((params as any).hotelId && String((params as any).hotelId) !== bookingHotelId) {
        throw new ForbiddenException('CROSS_HOTEL_FORBIDDEN: hotelId truyền lên không khớp với khách sạn thực tế của đơn đặt phòng.');
      }
      if (actor) {
        if (actor.role === 'CUSTOMER' && String(booking.userId) !== String(actor.id)) {
          throw new ForbiddenException('BOLA_FORBIDDEN: Bạn không có quyền báo giá dịch vụ trên đơn đặt phòng của khách khác.');
        }
        if (actor.role === 'EMPLOYEE' && typeof this.dataSource?.query === 'function') {
          const staffRows = await this.dataSource.query(
            `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
            [booking.hotelId, actor.id],
          );
          if (!Array.isArray(staffRows) || staffRows.length === 0) {
            throw new ForbiddenException('CROSS_HOTEL_FORBIDDEN: Nhân sự không thuộc khách sạn của đơn đặt phòng này.');
          }
        }
      }
    }
    let authoritativeHotelId = bookingHotelId || '';
    let authoritativeBasePrice: number | undefined;

    if (typeof this.dataSource?.getRepository === 'function') {
      const roomServiceRepo = this.dataSource.getRepository(RoomService);
      if (roomServiceRepo && typeof roomServiceRepo.findOne === 'function') {
        const svc = await roomServiceRepo.findOne({ where: { id: Number(params.serviceId) } });
        if (!svc) {
          throw new NotFoundException(`Không tìm thấy dịch vụ #${params.serviceId}`);
        }
        if (bookingHotelId && svc.hotelId && String(svc.hotelId) !== bookingHotelId) {
          throw new ForbiddenException('CROSS_HOTEL_SERVICE_FORBIDDEN: Dịch vụ này thuộc khách sạn khác, không thể báo giá cho đơn đặt phòng hiện tại.');
        }
        if ((params as any).hotelId && svc.hotelId && String(svc.hotelId) !== String((params as any).hotelId)) {
          throw new ForbiddenException('Dịch vụ này không thuộc khách sạn đã chọn.');
        }
        authoritativeHotelId = String(bookingHotelId || svc.hotelId || (params as any).hotelId || '');
        authoritativeBasePrice = svc.isComplimentary ? 0 : Number(svc.basePrice || 0);
      }
    }

    if (!authoritativeHotelId) {
      throw new BadRequestException('Không xác định được khách sạn sở hữu dịch vụ trên hệ thống.');
    }
    if (authoritativeBasePrice === undefined || Number.isNaN(authoritativeBasePrice)) {
      throw new BadRequestException('Không xác định được đơn giá gốc của dịch vụ từ cơ sở dữ liệu.');
    }

    const usageAtDate = params.usageAt ? new Date(params.usageAt) : new Date();
    const requestedQuantity = Math.max(1, Math.floor(Number(params.quantity || 1)));
    let tierFreeUnitsEntitled = 0;
    let tierFreeUnitsAlreadyUsed = 0;

    // Nếu báo giá gắn với đơn đặt phòng cụ thể (VD: phòng Suite được tặng 1 suất Buffet đầu miễn phí, các suất sau tính phí;
    // phòng Deluxe 0 suất miễn phí), tự động trừ định mức suất miễn phí còn lại trước khi tính giảm giá cho phần phải mua!
    if (params.bookingId && authoritativeBasePrice > 0 && typeof this.dataSource?.getRepository === 'function') {
      try {
        const snapRepo = this.dataSource.getRepository(BookingServiceSnapshot);
        if (snapRepo && typeof snapRepo.findOne === 'function') {
          const snap = await snapRepo
            .findOne({
              where: {
                bookingId: Number(params.bookingId),
                serviceId: Number(params.serviceId),
                status: 'ACTIVE',
              },
            })
            .catch(() => null);
          if (snap) {
            if (snap.offerMode === 'GLOBAL_INCLUDED' || snap.offerMode === 'INCLUDED_ALL') {
              tierFreeUnitsEntitled = requestedQuantity;
              tierFreeUnitsAlreadyUsed = 0;
            } else {
              tierFreeUnitsEntitled =
                Math.max(0, Number(snap.quotaIncluded || 0)) +
                Math.max(0, Number(snap.quantity || 0));
              tierFreeUnitsAlreadyUsed = Math.max(0, Number(snap.quotaUsed || 0));
            }
          }
        }
      } catch {
        // Fallback sang room_service_assignments nếu không có bảng snapshot trong môi trường mock
      }

      if (
        tierFreeUnitsEntitled === 0 &&
        bookingRoomId &&
        typeof this.dataSource?.query === 'function'
      ) {
        const assignRows = await this.dataSource
          .query(
            `SELECT offer_mode AS offerMode, included_quantity AS includedQuantity,
                    quota_cycle AS quotaCycle, custom_price AS customPrice
             FROM room_service_assignments
             WHERE room_id = ? AND service_id = ? LIMIT 1`,
            [bookingRoomId, params.serviceId],
          )
          .catch(() => []);
        if (Array.isArray(assignRows) && assignRows[0]) {
          const ar = assignRows[0] as Record<string, unknown>;
          if (ar.customPrice !== null && ar.customPrice !== undefined && Number(ar.customPrice) > 0) {
            authoritativeBasePrice = Math.round(Number(ar.customPrice));
          }
          if (ar.offerMode === 'INCLUDED_ALL' || ar.offerMode === 'GLOBAL_INCLUDED') {
            tierFreeUnitsEntitled = requestedQuantity;
          } else if (ar.offerMode === 'INCLUDED_QUOTA' && Number(ar.includedQuantity || 0) > 0) {
            const brInfo =
              typeof this.bookingRoomRepo?.findOne === 'function'
                ? await this.bookingRoomRepo
                    .findOne({ where: { bookingId: String(params.bookingId) } })
                    .catch(() => null)
                : null;
            const nights = Math.max(1, Number(brInfo?.nights || 1));
            const roomQty = Math.max(1, Number(brInfo?.quantity || 1));
            const perRoomQuota =
              String(ar.quotaCycle) === 'PER_STAY'
                ? Number(ar.includedQuantity)
                : Number(ar.includedQuantity) * nights;
            tierFreeUnitsEntitled = perRoomQuota * roomQty;

            const usedRows = await this.dataSource
              .query(
                `SELECT COALESCE(SUM(quantity), 0) AS usedQty
                 FROM service_requests
                 WHERE booking_id = ? AND service_id = ? AND status NOT IN ('CANCELLED', 'FAILED')`,
                [params.bookingId, params.serviceId],
              )
              .catch(() => []);
            tierFreeUnitsAlreadyUsed =
              Array.isArray(usedRows) && usedRows[0]
                ? Math.max(0, Number((usedRows[0] as { usedQty?: number }).usedQty || 0))
                : 0;
          }
        }
      }
    }

    const activeCampaigns = await this.campaignRepo.find({
      where: { hotelId: authoritativeHotelId, status: PromotionCampaignStatus.ACTIVE },
    });
    const tierPricing = computeTierQuotaAwareServicePromotionPricing({
      hotelId: authoritativeHotelId,
      roomId: bookingRoomId,
      serviceId: String(params.serviceId),
      paidUnitPrice: authoritativeBasePrice,
      requestedQuantity,
      tierFreeUnitsEntitled,
      tierFreeUnitsAlreadyUsed,
      usageAt: usageAtDate,
      activeCampaigns,
    });
    const expiresAt = new Date(Date.now() + 20 * 60 * 1000).toISOString();
    const priceHash = createHash('sha256')
      .update(
        JSON.stringify({
          hotelId: authoritativeHotelId,
          serviceId: String(params.serviceId),
          baseUnitPrice: authoritativeBasePrice,
          quantity: requestedQuantity,
          includedFreeUnitsApplied: tierPricing.tierFreeUnitsApplied,
          payableQuantity: tierPricing.payableExtraQuantity,
          grossTotal: tierPricing.grossPayableAmount,
          discountAmount: tierPricing.promotionDiscountAmount,
          netTotal: tierPricing.netPayableAmount,
          campaignId: tierPricing.appliedCampaign ? String(tierPricing.appliedCampaign.id) : null,
        }),
      )
      .digest('hex');

    return {
      hotelId: authoritativeHotelId,
      serviceId: String(params.serviceId),
      baseUnitPrice: authoritativeBasePrice,
      requestedQuantity,
      includedFreeUnitsApplied: tierPricing.tierFreeUnitsApplied,
      payableQuantity: tierPricing.payableExtraQuantity,
      grossTotal: tierPricing.grossPayableAmount,
      discountAmount: tierPricing.promotionDiscountAmount,
      netTotal: tierPricing.netPayableAmount,
      campaignId: tierPricing.appliedCampaign ? String(tierPricing.appliedCampaign.id) : null,
      campaignCode: tierPricing.appliedCampaign ? tierPricing.appliedCampaign.code : null,
      campaignVersion: tierPricing.appliedCampaign ? tierPricing.appliedCampaign.version : null,
      priceHash,
      expiresAt,
    };
  }

  async getHotelReconciliationReport(actor: { id: string; role: string }, hotelId: string) {
    await this.assertHotelManager(actor, hotelId);
    const [accounts, ledger, campaigns] = await Promise.all([
      this.accountRepo.find({ where: { hotelId } }),
      this.ledgerRepo.find({ where: { hotelId } }),
      this.campaignRepo.find({ where: { hotelId } }),
    ]);
    let refundIntents: PromotionRefundIntent[] = [];
    try {
      refundIntents = await this.dataSource.getRepository(PromotionRefundIntent).find({ where: { hotelId } });
    } catch {
      refundIntents = [];
    }

    const ledgerByAcc = new Map<string, BookingBenefitLedger[]>();
    for (const entry of ledger) {
      const key = String(entry.accountId);
      const arr = ledgerByAcc.get(key) || [];
      arr.push(entry);
      ledgerByAcc.set(key, arr);
    }

    const discrepancies: Array<{ accountId: string; bookingId: string; materialized: number; ledgerSum: number }> = [];
    for (const acc of accounts) {
      const sum = (ledgerByAcc.get(String(acc.id)) || []).reduce((s, e) => s + Number(e.amountDelta || 0), 0);
      if (Math.round(sum) !== Math.round(Number(acc.availableAmount || 0))) {
        discrepancies.push({
          accountId: acc.id,
          bookingId: acc.bookingId,
          materialized: Number(acc.availableAmount || 0),
          ledgerSum: sum,
        });
      }
    }

    const pendingStatuses: string[] = [
      RefundIntentStatus.REQUESTED,
      RefundIntentStatus.PROCESSING,
      RefundIntentStatus.SANDBOX_ACCEPTED,
      RefundIntentStatus.UNKNOWN_RECONCILE,
    ];
    const simulatedRefundIntentsAmount = refundIntents
      .filter((i) => i.status === RefundIntentStatus.SIMULATED_SUCCEEDED || i.status === RefundIntentStatus.MANUAL_TEST_VERIFIED)
      .reduce((s, i) => s + Number(i.amount || 0), 0);
    const settledRefundIntentsAmount = refundIntents
      .filter((i) => i.status === RefundIntentStatus.SUCCEEDED || i.status === RefundIntentStatus.SANDBOX_SETTLED)
      .reduce((s, i) => s + Number(i.amount || 0), 0);

    return {
      hotelId,
      refundProviderMode: (process.env.REFUND_PROVIDER || 'MOCK').toUpperCase(),
      isDemoMode: (process.env.REFUND_PROVIDER || 'MOCK').toUpperCase() !== 'VNPAY_LIVE',
      totalAccounts: accounts.length,
      totalLedgerEntries: ledger.length,
      discrepanciesCount: discrepancies.length,
      discrepancies,
      financialSummary: {
        totalGranted: accounts.reduce((s, a) => s + Number(a.grantedAmount || 0), 0),
        totalRedeemed: accounts.reduce((s, a) => s + Number(a.redeemedAmount || 0), 0),
        totalRefunded: settledRefundIntentsAmount,
        totalSimulatedRefunded: simulatedRefundIntentsAmount,
        totalAvailableLiability: accounts
          .filter((a) => a.status === BenefitAccountStatus.APPROVED || a.status === BenefitAccountStatus.REFUND_PENDING)
          .reduce((s, a) => s + Number(a.availableAmount || 0), 0),
        pendingRefundIntentsCount: refundIntents.filter((i) => pendingStatuses.includes(i.status)).length,
        succeededRefundIntentsAmount: settledRefundIntentsAmount,
        simulatedRefundIntentsAmount,
        campaignsBudgetReserved: campaigns.reduce((s, c) => s + Number(c.budgetReserved || 0), 0),
        campaignsBudgetConsumed: campaigns.reduce((s, c) => s + Number(c.budgetConsumed || 0), 0),
      },
    };
  }

  async evaluateExistingBookingsForHotel(
    hotelId: string,
    actor?: { id: string; role: string },
    batchSize = 50,
    afterBookingId = '0',
  ) {
    if (actor) await this.assertHotelManager(actor, hotelId);
    return this.runRetroactiveScanBatch(hotelId, batchSize, afterBookingId, actor);
  }

  /**
   * P1-21 & P1-22: Method nội bộ dành riêng cho trusted Outbox Worker (không mở role SYSTEM từ HTTP controller)
   */
  async evaluateExistingBookingsForHotelInternal(
    hotelId: string,
    batchSize = 50,
    afterBookingId = '0',
    trace?: { actorId?: string },
  ) {
    return this.runRetroactiveScanBatch(hotelId, batchSize, afterBookingId, {
      id: trace?.actorId || 'SYSTEM_RETRO_WORKER',
      role: 'SYSTEM',
    });
  }

  async evaluateExistingBookingBenefitsInternal(bookingId: string, trace?: { actorId?: string }) {
    return this.evaluateExistingBookingBenefits(bookingId, {
      id: trace?.actorId || 'SYSTEM_RETRO_WORKER',
      role: 'SYSTEM',
    });
  }

  private async runRetroactiveScanBatch(
    hotelId: string,
    batchSize = 50,
    afterBookingId = '0',
    actor?: { id: string; role: string },
  ) {
    const targetStatuses = this.inStayCompensationService
      ? [BookingStatus.CHECKED_IN]
      : [
          BookingStatus.PENDING,
          BookingStatus.CONFIRMED,
          BookingStatus.CHECKED_IN,
          BookingStatus.NO_SHOW,
        ];
    const bookings = await this.bookingRepo
      .createQueryBuilder('b')
      .where('b.hotel_id = :hotelId', { hotelId })
      .andWhere('b.status IN (:...statuses)', {
        statuses: targetStatuses,
      })
      .andWhere('b.id > :afterBookingId', { afterBookingId })
      .orderBy('b.id', 'ASC')
      .take(Math.max(1, Math.min(200, batchSize)))
      .getMany();

    const granted: BookingBenefitAccount[] = [];
    const failedBookingIds: string[] = [];
    for (const b of bookings) {
      try {
        const res = await this.evaluateExistingBookingBenefits(b.id, actor);
        granted.push(...res);
      } catch {
        failedBookingIds.push(String(b.id));
      }
    }
    return {
      evaluatedBookings: bookings.length,
      grantedCount: granted.length,
      granted,
      failedBookingIds,
      nextCursor: bookings.length > 0 ? String(bookings[bookings.length - 1].id) : afterBookingId,
      hasMore: bookings.length >= batchSize,
    };
  }

  async evaluateExistingBookingBenefits(bookingId: string, actor?: { id: string; role: string }) {
    if (this.inStayCompensationService) {
      const compensated = await this.inStayCompensationService.compensateInStayBooking(
        bookingId,
        actor,
      );
      return compensated.grantedAccounts;
    }

    return await this.dataSource.transaction(async (em) => {
      const booking = await em.findOne(Booking, {
        where: { id: bookingId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!booking) throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);

      // Lỗi 04 (FIX-04 & Ma trận 3.5): Đối với thao tác cấp tiền vào sổ tài chính, chỉ Quản lý đúng booking.hotelId, ADMIN,
      // hoặc hệ thống worker (SYSTEM) mới được phép; lễ tân/khách hàng chỉ được đề nghị, không đủ quyền tự ghi khoản cấp.
      if (actor && actor.role !== 'ADMIN' && actor.role !== 'SYSTEM') {
        await this.assertHotelManager(actor, String(booking.hotelId));
      }

      if (![BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.CHECKED_IN, BookingStatus.NO_SHOW].includes(booking.status as BookingStatus)) {
        return [];
      }

      const bookingRooms = await em.find(BookingRoom, { where: { bookingId: booking.id } });
      if (!bookingRooms.length) return [];

      // PP-P0-07 / PIT-12: Check confirmed checkout quote & existing GRANT ledger so nights already discounted at checkout are never double-granted
      const confirmedQuotes = await em.find(BookingPriceQuote, {
        where: { bookingId: booking.id, status: 'CONFIRMED' },
      });
      const alreadyDiscountedRoomNights = new Set<string>();
      const alreadyAppliedCheckoutCampaigns = new Set<string>();
      for (const cq of confirmedQuotes) {
        for (const nl of cq.nightlyLines || []) {
          if (Number(nl.discountAmount || 0) > 0 && nl.appliedCampaignId) {
            alreadyDiscountedRoomNights.add(`${nl.roomId}:${nl.nightDate}`);
            alreadyAppliedCheckoutCampaigns.add(`${nl.roomId}:${nl.appliedCampaignId}`);
          }
        }
      }

      const priorGrantLedgers = await em.find(BookingBenefitLedger, {
        where: { bookingId: booking.id, entryType: BenefitLedgerEntryType.GRANT },
      });
      for (const gl of priorGrantLedgers) {
        const nightsMeta = (gl.metadata as any)?.discountedNights;
        const rId = (gl.metadata as any)?.roomId;
        if (rId && Array.isArray(nightsMeta)) {
          for (const nm of nightsMeta) {
            if (nm?.nightDate && Number(nm?.discountAmount || 0) > 0) {
              alreadyDiscountedRoomNights.add(`${rId}:${nm.nightDate}`);
            }
          }
        }
      }

      const activeCampaigns = await em.find(PromotionCampaign, {
        where: { hotelId: String(booking.hotelId), status: PromotionCampaignStatus.ACTIVE },
      });
      const createdAccounts: BookingBenefitAccount[] = [];
      const sharedCampaignUsedTotals = new Map<string, number>();

      for (const br of bookingRooms) {
        const room = await em.findOne(Room, { where: { id: br.roomId } });
        const baseRate = Number(br.pricePerNight || room?.pricePerNight || 0);
        const qty = Number(br.quantity || booking.requestedRoomCount || 1);
        const nightsInRow = Math.max(1, Number(br.nights || 1));
        const actualRoomNightRate =
          Number(br.subtotal || 0) > 0
            ? Math.round(Number(br.subtotal) / (nightsInRow * qty))
            : baseRate;
        // Lỗi 20: Không suy đoán thô subtotal < expectedUndiscounted để bỏ qua toàn bộ ROOM_PRICE_ADJUSTMENT;
        // dùng đơn giá thực tế từng đêm của booking khi không có quote và bảo vệ bằng camp.floorPrice + alreadyDiscountedRoomNights
        const effectiveRateForQuote =
          confirmedQuotes.length === 0 && actualRoomNightRate > 0 && actualRoomNightRate < baseRate
            ? actualRoomNightRate
            : baseRate;

        const quote = computeNightlyQuote({
          hotelId: String(booking.hotelId),
          roomId: String(br.roomId),
          baseRatePerNight: effectiveRateForQuote,
          roomQuantity: qty,
          totalGuests: Number(booking.totalGuests || 1),
          checkInAt: booking.checkInAt,
          checkOutAt: booking.checkOutAt,
          activeCampaigns,
          forExistingBooking: true,
          sharedCampaignUsedTotals,
        });

        for (const applied of quote.appliedCampaigns) {
          const camp = await em.findOne(PromotionCampaign, {
            where: { id: applied.campaignId },
            lock: { mode: 'pessimistic_write' },
          });
          if (!camp || camp.status !== PromotionCampaignStatus.ACTIVE) continue;
          if (alreadyAppliedCheckoutCampaigns.has(`${br.roomId}:${camp.id}`)) continue;

          const todayLocal = toLocalHotelDate(new Date(), camp.hotelTimezone || 'Asia/Ho_Chi_Minh');
          const eligibleNights = quote.nightlyLines.filter((l) => {
            if (String(l.appliedCampaignId) !== String(camp.id)) return false;
            if (!camp.retroactiveMode && l.nightDate < todayLocal) return false;
            if (alreadyDiscountedRoomNights.has(`${br.roomId}:${l.nightDate}`)) return false;
            return l.discountAmount > 0;
          });

          const effectiveDiscountAmount = eligibleNights.reduce((s, l) => s + Number(l.discountAmount || 0), 0);
          const totalQuota = (camp.packageConfig?.includedQuotas || []).reduce(
            (s, q) => s + Number(q.quantity || 0),
            0,
          );
          const hasStayOverlapForQuota =
            totalQuota > 0 &&
            quote.nightlyLines.some(
              (l) =>
                l.nightDate >= camp.stayStartDate &&
                l.nightDate < camp.stayEndExclusiveDate &&
                (camp.retroactiveMode || l.nightDate >= todayLocal),
            );

          if (effectiveDiscountAmount <= 0 && !hasStayOverlapForQuota) continue;

          if (effectiveDiscountAmount > 0 && !hasRemainingCampaignBudget(camp, effectiveDiscountAmount)) {
            if (camp.budgetTotal !== null) {
              camp.status = PromotionCampaignStatus.EXHAUSTED;
              await em.save(PromotionCampaign, camp);
            }
            continue;
          }

          const dedupeKey = `booking:${booking.id}:room:${br.roomId}:camp:${camp.id}:v:${camp.version}`;
          const existingAcc = await em.findOne(BookingBenefitAccount, { where: { dedupeKey } });
          if (existingAcc) continue;

          const quotaServiceCodes = (camp.packageConfig?.includedQuotas || [])
            .map((q) => String(q.serviceCode || ''))
            .filter(Boolean);
          const allowedServices =
            camp.targetServiceIds && camp.targetServiceIds.length > 0
              ? camp.targetServiceIds
              : quotaServiceCodes.length > 0
              ? quotaServiceCodes
              : null;

          const account = await em.save(
            BookingBenefitAccount,
            em.create(BookingBenefitAccount, {
              bookingId: booking.id,
              hotelId: String(booking.hotelId),
              campaignId: camp.id,
              benefitKind: camp.benefitKind,
              sourceType: 'CAMPAIGN_RETROACTIVE',
              status: BenefitAccountStatus.APPROVED,
              currency: 'VND',
              grantedAmount: effectiveDiscountAmount,
              redeemedAmount: 0,
              reversedAmount: 0,
              refundedAmount: 0,
              availableAmount: effectiveDiscountAmount,
              grantedQuota: totalQuota,
              usedQuota: 0,
              availableQuota: totalQuota,
              allowedServiceIds: allowedServices,
              customerAcceptedCredit: camp.benefitKind !== BenefitKind.ROOM_PRICE_ADJUSTMENT,
              expiresAt: camp.benefitKind === BenefitKind.ROOM_PRICE_ADJUSTMENT ? null : new Date(booking.checkOutAt),
              dedupeKey,
              approvedBy: actor?.id || camp.approvedBy || null,
              approvedAt: new Date(),
              note: `Quyền lợi từ chiến dịch ${camp.name} (${camp.code}) cho ${eligibleNights.length || quote.nightsCount} đêm`,
              version: 1,
            }),
          );

          await em.save(
            BookingBenefitLedger,
            em.create(BookingBenefitLedger, {
              accountId: account.id,
              bookingId: booking.id,
              hotelId: String(booking.hotelId),
              campaignId: camp.id,
              entryType: BenefitLedgerEntryType.GRANT,
              amountDelta: effectiveDiscountAmount,
              balanceAfter: effectiveDiscountAmount,
              quotaDelta: totalQuota,
              quotaAfter: totalQuota,
              performedBy: actor?.id || null,
              idempotencyKey: `grant:${dedupeKey}`,
              reason: `Cấp quyền lợi ${camp.benefitKind} (${effectiveDiscountAmount.toLocaleString('vi-VN')}đ${totalQuota > 0 ? ` +${totalQuota} suất` : ''})`,
              metadata: {
                roomId: String(br.roomId),
                discountedNights: eligibleNights.map((d) => ({
                  nightDate: d.nightDate,
                  discountAmount: d.discountAmount,
                })),
                includedQuotas: camp.packageConfig?.includedQuotas || [],
              },
            }),
          );

          for (const en of eligibleNights) {
            alreadyDiscountedRoomNights.add(`${br.roomId}:${en.nightDate}`);
          }

          camp.budgetReserved = Number(camp.budgetReserved || 0) + effectiveDiscountAmount;
          camp.redemptionsCount = Number(camp.redemptionsCount || 0) + 1;
          await em.save(PromotionCampaign, camp);
          createdAccounts.push(account);
        }
      }
      return createdAccounts;
    });
  }

  async acceptRoomAdjustmentAsCredit(
    bookingId: string,
    accountId: string,
    actor: { id: string; role: string },
    dto?: AcceptConsentDto,
  ) {
    return await this.dataSource.transaction(async (em) => {
      const booking = await em.findOne(Booking, { where: { id: bookingId } });
      if (!booking) throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
      const consentChannel = dto?.channel || 'CUSTOMER_APP';

      // FIX-09 & Ma trận 3.5: Chỉ chính khách hàng sở hữu đơn đặt phòng mới được xác nhận đổi tiền hoàn thành tín dụng dịch vụ.
      // Nhân viên/Quản lý/Admin không được dùng chuỗi evidenceRef tự khai/bịa để xác nhận thay khách khi chưa có OTP/chữ ký đã xác thực.
      if (actor.role !== 'CUSTOMER') {
        throw new ForbiddenException(
          'Chỉ chính khách hàng sở hữu đơn đặt phòng mới được xác nhận đồng ý chuyển tiền hoàn thành tín dụng dịch vụ; không chấp nhận evidenceRef tự khai từ nhân viên/quản lý.',
        );
      }
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException('Bạn chỉ có thể xác nhận phương án cấn trừ cho đơn của chính mình.');
      }

      const acc = await em.findOne(BookingBenefitAccount, {
        where: { id: accountId, bookingId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!acc) throw new NotFoundException(`Không tìm thấy tài khoản quyền lợi #${accountId}`);
      if (acc.benefitKind !== BenefitKind.ROOM_PRICE_ADJUSTMENT) {
        throw new BadRequestException('Chỉ khoản giảm giá phòng (ROOM_PRICE_ADJUSTMENT) mới cần xác nhận chuyển thành tín dụng dịch vụ.');
      }
      if (acc.status !== BenefitAccountStatus.APPROVED || Number(acc.availableAmount || 0) <= 0) {
        throw new ConflictException('Tài khoản quyền lợi không còn ở trạng thái mở hoặc đã hết số dư.');
      }

      // Lỗi 09: Lưu chứng cứ đồng ý (BenefitConsentRecord) TRƯỚC và KHÔNG bọc try/catch rỗng (fail-closed)
      await em.save(
        BenefitConsentRecord,
        em.create(BenefitConsentRecord, {
          accountId: acc.id,
          bookingId: booking.id,
          hotelId: String(booking.hotelId),
          guestUserId: String(booking.userId),
          channel: consentChannel,
          termsVersion: dto?.termsVersion || 'v1.0',
          evidenceRef: `GUEST_AUTHENTICATED_CONSENT:user:${actor.id}:booking:${booking.id}:acc:${acc.id}`,
        }),
      );

      acc.customerAcceptedCredit = true;
      acc.version += 1;
      const savedAcc = await em.save(BookingBenefitAccount, acc);
      return savedAcc;
    });
  }

  async redeemBenefitForService(actor: { id: string; role: string }, dto: RedeemBenefitDto & { customerAgreedToOffset?: boolean }) {
    return await this.dataSource.transaction(async (em) => {
      const booking = await em.findOne(Booking, {
        where: { id: dto.bookingId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!booking) throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${dto.bookingId}`);
      if ((dto as any)?.hotelId !== undefined && String((dto as any).hotelId) !== String(booking.hotelId)) {
        throw new ForbiddenException('hotelId truyền lên không khớp với khách sạn thực tế của đơn đặt phòng.');
      }

      const opAuth = await assertBookingOperator(em, booking, actor, 'SERVICE_REQUEST');

      const payloadHash = createHash('sha256')
        .update(
          JSON.stringify({
            bookingId: String(dto.bookingId),
            serviceRequestId: String(dto.serviceRequestId || ''),
            requestedAmount: Number(dto.requestedAmount || 0),
            requestedQuota: Number(dto.requestedQuota || 0),
          }),
        )
        .digest('hex');

      const existingEntries = await em.find(BookingBenefitLedger, {
        where: { bookingId: booking.id },
      });
      const matched = existingEntries.filter(
        (e) =>
          e.idempotencyKey === dto.idempotencyKey ||
          e.idempotencyKey.startsWith(`${dto.idempotencyKey}:acc:`),
      );
      if (matched.length > 0) {
        const storedMeta = (matched[0].metadata || {}) as any;
        if (storedMeta.payloadHash && storedMeta.payloadHash !== payloadHash) {
          throw new ConflictException(
            'IDEMPOTENCY_KEY_REUSED: Mã idempotencyKey đã được sử dụng cho một lệnh cấn trừ có thông số khác.',
          );
        }
        return {
          serviceRequestId: matched[0].serviceRequestId,
          redeemedAmount: matched.reduce((s, e) => s + Math.abs(Number(e.amountDelta)), 0),
          redeemedQuota: matched.reduce((s, e) => s + Math.abs(Number(e.quotaDelta)), 0),
          remainingServicePayable:
            storedMeta.remainingServicePayable !== undefined ? Number(storedMeta.remainingServicePayable) : 0,
          isIdempotentRepeat: true,
        };
      }

      if (!dto.serviceRequestId || !String(dto.serviceRequestId).trim()) {
        throw new BadRequestException('Bắt buộc chỉ định mã yêu cầu dịch vụ (serviceRequestId) để cấn trừ.');
      }

      const serviceReq = await em.findOne(ServiceRequest, {
        where: { id: Number(dto.serviceRequestId) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!serviceReq) {
        throw new NotFoundException(`Không tìm thấy phiếu yêu cầu dịch vụ #${dto.serviceRequestId} để cấn trừ.`);
      }
      if (String(serviceReq.bookingId) !== String(booking.id)) {
        throw new ForbiddenException(`Phiếu yêu cầu dịch vụ #${dto.serviceRequestId} không thuộc đơn đặt phòng #${booking.id}.`);
      }
      if (serviceReq.status === 'CANCELLED' || serviceReq.status === 'FAILED') {
        throw new ConflictException(`Không thể cấn trừ cho phiếu dịch vụ #${dto.serviceRequestId} đang ở trạng thái ${serviceReq.status}.`);
      }

      // Lỗi 08: Không cho phép dto.serviceId từ client ghi đè hoặc vượt kiểm tra serviceReq.serviceId thật trong DB
      if (
        dto.serviceId !== undefined &&
        String(dto.serviceId).trim() !== '' &&
        String(dto.serviceId).trim() !== String(serviceReq.serviceId)
      ) {
        throw new BadRequestException(
          `Mã dịch vụ truyền lên (${dto.serviceId}) không khớp với dịch vụ thực tế của phiếu #${dto.serviceRequestId} (${serviceReq.serviceId}).`,
        );
      }

      const serviceNet = Math.max(0, Math.round(Number(serviceReq.totalPrice || 0)));
      const serviceQty = Math.max(1, Math.round(Number(serviceReq.quantity || 1)));
      const priorServiceEntries = existingEntries.filter((e) => String(e.serviceRequestId) === String(dto.serviceRequestId));
      const alreadyAllocatedAmount = priorServiceEntries.reduce((sum, e) => {
        if (e.entryType === BenefitLedgerEntryType.REDEEM) return sum + Math.abs(Math.round(Number(e.amountDelta || 0)));
        if (e.entryType === BenefitLedgerEntryType.REVERSAL) return sum - Math.abs(Math.round(Number(e.amountDelta || 0)));
        return sum;
      }, 0);
      const alreadyAllocatedQuota = priorServiceEntries.reduce((sum, e) => {
        if (e.entryType === BenefitLedgerEntryType.REDEEM) return sum + Math.abs(Math.round(Number(e.quotaDelta || 0)));
        if (e.entryType === BenefitLedgerEntryType.REVERSAL) return sum - Math.abs(Math.round(Number(e.quotaDelta || 0)));
        return sum;
      }, 0);

      const remainingQuotaUnits = Math.max(0, serviceQty - Math.max(0, alreadyAllocatedQuota));
      const unitNetPrice = serviceQty > 0 ? Math.round(serviceNet / serviceQty) : serviceNet;
      const alreadyQuotaValue = Math.max(0, alreadyAllocatedQuota) * unitNetPrice;
      const actualOutstanding = Math.max(0, serviceNet - Math.max(0, alreadyAllocatedAmount) - alreadyQuotaValue);
      const reqQuota = Math.max(0, Math.round(Number(dto.requestedQuota || 0)));
      const maxQuotaByOutstanding =
        unitNetPrice > 0 ? Math.floor(actualOutstanding / unitNetPrice) : remainingQuotaUnits;
      const effectiveMaxQuota = Math.min(remainingQuotaUnits, maxQuotaByOutstanding);

      // FIX-15: Khóa số suất được cấn trừ theo số lượng suất dịch vụ chưa thanh toán; ngăn dùng hai ưu đãi trên cùng khoản phí
      if (actualOutstanding <= 0) {
        throw new ConflictException(
          `Phiếu dịch vụ #${dto.serviceRequestId} đã được cấn trừ đủ (còn phải thu: 0đ), không thể áp dụng thêm tín dụng hoặc suất gói.`,
        );
      }
      if (reqQuota > effectiveMaxQuota) {
        throw new ConflictException(
          `Số suất yêu cầu cấn trừ (${reqQuota}) vượt quá số lượng dịch vụ còn lại chưa thanh toán trên phiếu #${dto.serviceRequestId} (${effectiveMaxQuota} suất).`,
        );
      }

      const remainingPayableAfterReqQuota = Math.max(0, actualOutstanding - reqQuota * unitNetPrice);
      if (
        reqQuota > 0 &&
        dto.requestedAmount !== undefined &&
        Math.round(Number(dto.requestedAmount)) > remainingPayableAfterReqQuota
      ) {
        throw new ConflictException(
          'Không thể vừa trừ suất gói (quota) vừa trừ trùng tiền tín dụng (credit) vượt quá số tiền còn phải thu trên cùng phiếu dịch vụ.',
        );
      }

      const requestedAmt =
        dto.requestedAmount !== undefined && Number(dto.requestedAmount) > 0
          ? Math.min(Math.round(Number(dto.requestedAmount)), remainingPayableAfterReqQuota)
          : reqQuota > 0
            ? 0
            : actualOutstanding;

      const accounts = await em
        .getRepository(BookingBenefitAccount)
        .createQueryBuilder('a')
        .setLock('pessimistic_write')
        .where("a.booking_id = :bookingId AND a.status = 'APPROVED'", { bookingId: booking.id })
        .orderBy('a.id', 'ASC')
        .getMany();

      let remainingToRedeem = requestedAmt;
      let remainingQuotaToRedeem = reqQuota;
      let totalRedeemedAmount = 0;
      let totalRedeemedQuota = 0;
      const effectiveServiceKey = String(serviceReq.serviceId || '');
      const allowedCandidateKeys = new Set<string>([effectiveServiceKey]);
      if (serviceReq.serviceName) {
        allowedCandidateKeys.add(String(serviceReq.serviceName).trim().toUpperCase());
      }
      if (typeof (em as any).findOne === 'function' && serviceReq.serviceId) {
        const dbSvc = await em.findOne(RoomService, { where: { id: Number(serviceReq.serviceId) }, relations: ['category'] }).catch(() => null);
        if (dbSvc) {
          if (dbSvc.hotelId && String(dbSvc.hotelId) !== String(booking.hotelId)) {
            throw new ForbiddenException('Dịch vụ của phiếu yêu cầu không thuộc cùng khách sạn với đơn đặt phòng.');
          }
          if (dbSvc.name) allowedCandidateKeys.add(String(dbSvc.name).trim().toUpperCase());
          if ((dbSvc as any).category?.code) allowedCandidateKeys.add(String((dbSvc as any).category.code).trim().toUpperCase());
        }
      }
      const stagedLedgers: Array<{ acc: BookingBenefitAccount; useAmt: number; useQ: number }> = [];

      for (const acc of accounts) {
        if (String(acc.hotelId) !== String(booking.hotelId) || String(acc.bookingId) !== String(booking.id)) {
          throw new ForbiddenException('Tài khoản quyền lợi không thuộc cùng đơn đặt phòng và khách sạn.');
        }
        if (acc.expiresAt && new Date(acc.expiresAt) <= new Date()) continue;
        if (
          effectiveServiceKey &&
          Array.isArray(acc.allowedServiceIds) &&
          acc.allowedServiceIds.length > 0 &&
          !acc.allowedServiceIds.some((allowKey) =>
            allowedCandidateKeys.has(String(allowKey).trim()) ||
            allowedCandidateKeys.has(String(allowKey).trim().toUpperCase()),
          )
        ) {
          continue;
        }
        if (acc.benefitKind === BenefitKind.ROOM_PRICE_ADJUSTMENT && !acc.customerAcceptedCredit) {
          throw new ConflictException(
            'Khoản giảm giá phòng (ROOM_PRICE_ADJUSTMENT) là tiền phải hoàn; cần khách hàng xác nhận đồng ý cấn trừ dịch vụ trước khi trừ.',
          );
        }

        const availAmt = Math.max(0, Math.round(Number(acc.availableAmount || 0)));
        const availQ = Math.max(0, Math.round(Number(acc.availableQuota || 0)));
        const useAmt = Math.min(remainingToRedeem, availAmt);
        const useQ = Math.min(remainingQuotaToRedeem, availQ);
        if (useAmt <= 0 && useQ <= 0) continue;

        acc.redeemedAmount = Number(acc.redeemedAmount || 0) + useAmt;
        acc.availableAmount = availAmt - useAmt;
        acc.usedQuota = Number(acc.usedQuota || 0) + useQ;
        acc.availableQuota = availQ - useQ;
        acc.version += 1;
        await em.save(BookingBenefitAccount, acc);

        stagedLedgers.push({ acc, useAmt, useQ });
        remainingToRedeem -= useAmt;
        remainingQuotaToRedeem -= useQ;
        totalRedeemedAmount += useAmt;
        totalRedeemedQuota += useQ;
        if (remainingToRedeem === 0 && remainingQuotaToRedeem === 0) break;
      }

      if (totalRedeemedAmount === 0 && totalRedeemedQuota === 0) {
        throw new ConflictException('Không còn số dư quyền lợi hoặc quota hợp lệ để cấn trừ.');
      }

      const quotaCoveredAmount = totalRedeemedQuota * unitNetPrice;
      const finalRemainingServicePayable = Math.max(0, actualOutstanding - totalRedeemedAmount - quotaCoveredAmount);

      for (const item of stagedLedgers) {
        await em.save(
          BookingBenefitLedger,
          em.create(BookingBenefitLedger, {
            accountId: item.acc.id,
            bookingId: booking.id,
            hotelId: String(booking.hotelId),
            campaignId: item.acc.campaignId,
            entryType: BenefitLedgerEntryType.REDEEM,
            amountDelta: -item.useAmt,
            balanceAfter: item.acc.availableAmount,
            quotaDelta: -item.useQ,
            quotaAfter: item.acc.availableQuota,
            serviceRequestId: String(dto.serviceRequestId),
            performedBy: actor.id,
            coverageGrantId: opAuth?.coverageGrantId || null,
            idempotencyKey: `${dto.idempotencyKey}:acc:${item.acc.id}`,
            reason: dto.reason || `Cấn trừ dịch vụ #${dto.serviceRequestId} (${serviceReq.serviceName})`,
            metadata: {
              payloadHash,
              serviceGross: serviceNet,
              serviceNet,
              previouslyAllocated: alreadyAllocatedAmount,
              remainingServicePayable: finalRemainingServicePayable,
            },
          }),
        );
      }

      return {
        serviceRequestId: String(dto.serviceRequestId),
        serviceGross: serviceNet,
        serviceNet,
        redeemedAmount: totalRedeemedAmount,
        redeemedQuota: totalRedeemedQuota,
        remainingServicePayable: finalRemainingServicePayable,
        isIdempotentRepeat: false,
      };
    });
  }

  async reverseServiceRedemption(
    actor: { id: string; role: string },
    bookingId: string,
    serviceRequestId: string,
    reason?: string,
  ) {
    return await this.dataSource.transaction(async (em) => {
      const booking = await em.findOne(Booking, {
        where: { id: bookingId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!booking) throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
      // FIX-16: Endpoint reverse trực tiếp chỉ dành cho Manager của khách sạn (hoặc Admin/System) xử lý dispute;
      // luồng hủy dịch vụ thông thường đã tự động đảo nguyên tử qua ServicesService.updateServiceRequestStatus.
      if (actor.role !== 'ADMIN' && actor.role !== 'SYSTEM') {
        await this.assertHotelManager(actor, String(booking.hotelId));
      }

      const serviceReq = await em.findOne(ServiceRequest, {
        where: { id: Number(serviceRequestId) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!serviceReq) {
        throw new NotFoundException(`Không tìm thấy phiếu dịch vụ #${serviceRequestId} để đảo cấn trừ.`);
      }
      if (String(serviceReq.bookingId) !== String(booking.id)) {
        throw new ForbiddenException(`Phiếu dịch vụ #${serviceRequestId} không thuộc đơn đặt phòng #${booking.id}.`);
      }
      // Lỗi 16 (Section 1.3 & Section IV & FIX-16): Chỉ được đảo bút toán cấn trừ (REVERSAL) khi phiếu dịch vụ đã HỦY hoặc THẤT BẠI hợp lệ
      // và CHƯA TỪNG được cung cấp/nghiệm thu (trừ khi đã có quyết định phê duyệt đền bù recoveryApprovedBy của Manager).
      const hasApprovedRecoveryDecision = Boolean((serviceReq as any).recoveryApprovedBy);
      if (
        serviceReq.status !== ServiceRequestStatus.CANCELLED &&
        serviceReq.status !== ServiceRequestStatus.FAILED &&
        !hasApprovedRecoveryDecision
      ) {
        throw new ConflictException(
          `Chỉ được đảo bút toán cấn trừ khi phiếu dịch vụ #${serviceRequestId} đã ở trạng thái CANCELLED hoặc FAILED hợp lệ (trạng thái hiện tại: ${serviceReq.status}).`,
        );
      }
      if ((serviceReq.completedAt || serviceReq.confirmedAt) && !hasApprovedRecoveryDecision) {
        throw new ConflictException(
          `Dịch vụ #${serviceRequestId} đã được thực hiện/nghiệm thu nên không được đảo bút toán REVERSAL khi thiếu quyết định điều chỉnh/Service Recovery có phê duyệt.`,
        );
      }
      const cancellationFee = Math.max(0, Math.round(Number((serviceReq as any).cancellationFee || 0)));
      if (cancellationFee > 0) {
        throw new ConflictException(
          `Phiếu dịch vụ #${serviceRequestId} có phát sinh phí hủy (${cancellationFee.toLocaleString('vi-VN')}đ), không được tự động đảo toàn bộ cấn trừ.`,
        );
      }

      const redeems = await em.find(BookingBenefitLedger, {
        where: { bookingId, serviceRequestId, entryType: BenefitLedgerEntryType.REDEEM },
      });
      if (!redeems.length) {
        return { reversedAmount: 0, reversedQuota: 0 };
      }

      let reversedAmount = 0;
      let reversedQuota = 0;
      for (const red of redeems) {
        const revKey = `reversal:ledger:${red.id}`;
        const existingRev = await em.findOne(BookingBenefitLedger, { where: { idempotencyKey: revKey } });
        if (existingRev) continue;

        const acc = await em.findOne(BookingBenefitAccount, {
          where: { id: red.accountId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!acc) continue;

        const restoreAmt = Math.abs(Math.round(Number(red.amountDelta || 0)));
        const restoreQ = Math.abs(Math.round(Number(red.quotaDelta || 0)));
        acc.reversedAmount = Number(acc.reversedAmount || 0) + restoreAmt;
        acc.redeemedAmount = Math.max(0, Number(acc.redeemedAmount || 0) - restoreAmt);
        acc.availableAmount = Number(acc.availableAmount || 0) + restoreAmt;
        acc.usedQuota = Math.max(0, Number(acc.usedQuota || 0) - restoreQ);
        acc.availableQuota = Number(acc.availableQuota || 0) + restoreQ;
        if (acc.status === BenefitAccountStatus.SETTLED && (acc.availableAmount > 0 || acc.availableQuota > 0)) {
          acc.status = BenefitAccountStatus.APPROVED;
        }
        acc.version += 1;
        await em.save(BookingBenefitAccount, acc);

        await em.save(
          BookingBenefitLedger,
          em.create(BookingBenefitLedger, {
            accountId: acc.id,
            bookingId,
            hotelId: String(booking.hotelId),
            campaignId: acc.campaignId,
            entryType: BenefitLedgerEntryType.REVERSAL,
            amountDelta: restoreAmt,
            balanceAfter: acc.availableAmount,
            quotaDelta: restoreQ,
            quotaAfter: acc.availableQuota,
            serviceRequestId,
            referenceEntryId: red.id,
            performedBy: actor.id,
            idempotencyKey: revKey,
            reason: reason || `Đảo giao dịch do hủy dịch vụ #${serviceRequestId}`,
          }),
        );

        reversedAmount += restoreAmt;
        reversedQuota += restoreQ;
      }
      return { reversedAmount, reversedQuota };
    });
  }

  async settleRemainingRefundAtCheckout(
    actor: { id: string; role: string },
    bookingId: string,
    accountId: string,
    idempotencyKey: string,
    reason?: string,
    options?: SettleRefundDto & { simulateProviderTimeout?: boolean },
  ) {
    return await this.dataSource.transaction(async (em) => {
      const booking = await em.findOne(Booking, { where: { id: bookingId }, lock: { mode: 'pessimistic_write' } });
      if (!booking) throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
      if ((options as any)?.hotelId !== undefined && String((options as any).hotelId) !== String(booking.hotelId)) {
        throw new ForbiddenException('hotelId truyền lên không khớp với khách sạn thực tế sở hữu đơn đặt phòng.');
      }

      // Section II.2.5 & Ma trận 3.5: Chỉ Quản lý đúng khách sạn (MANAGER) hoặc ADMIN mới được duyệt tạo RefundIntent
      if (actor.role !== 'ADMIN') {
        await this.assertHotelManager(actor, String(booking.hotelId));
      }

      const acc = await em.findOne(BookingBenefitAccount, {
        where: { id: accountId, bookingId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!acc) throw new NotFoundException(`Không tìm thấy tài khoản quyền lợi #${accountId}`);
      if (String(acc.hotelId) !== String(booking.hotelId)) {
        throw new ForbiddenException('Tài khoản quyền lợi không thuộc cùng khách sạn với đơn đặt phòng.');
      }
      if (acc.benefitKind !== BenefitKind.ROOM_PRICE_ADJUSTMENT) {
        throw new BadRequestException('Chỉ khoản giảm giá phòng (ROOM_PRICE_ADJUSTMENT) mới được tất toán hoàn tiền.');
      }

      const existingIntent = await em.findOne(PromotionRefundIntent, { where: { idempotencyKey } });
      if (existingIntent) {
        const isSim =
          existingIntent.status === RefundIntentStatus.SIMULATED_SUCCEEDED ||
          existingIntent.status === RefundIntentStatus.MANUAL_TEST_VERIFIED;
        const isSettled = existingIntent.status === RefundIntentStatus.SANDBOX_SETTLED;
        return {
          settledRefundAmount: isSettled ? Number(existingIntent.amount) : 0,
          simulatedRefundAmount: isSim ? Number(existingIntent.amount) : 0,
          reservedRefundAmount: Number(existingIntent.amount),
          status: existingIntent.status,
          refundIntent: existingIntent,
          account: acc,
          isIdempotentRepeat: true,
        };
      }

      const existingLedger = await em.findOne(BookingBenefitLedger, { where: { idempotencyKey } });
      if (existingLedger) {
        const meta = (existingLedger.metadata || {}) as any;
        const outcomeStatus = meta.settlementOutcome || RefundIntentStatus.SIMULATED_SUCCEEDED;
        const isSim = Boolean(meta.isSimulated ?? true);
        const amt = Math.abs(Math.round(Number(existingLedger.amountDelta || 0)));
        return {
          settledRefundAmount: isSim ? 0 : amt,
          simulatedRefundAmount: isSim ? amt : 0,
          status: outcomeStatus,
          account: acc,
          isIdempotentRepeat: true,
        };
      }

      if (acc.status === BenefitAccountStatus.REFUND_PENDING) {
        throw new ConflictException('Tài khoản quyền lợi này đang có lệnh hoàn tiền chờ xử lý (REFUND_PENDING).');
      }

      const refundAmt = Math.max(0, Math.round(Number(acc.availableAmount || 0)));
      if (refundAmt <= 0) return { settledRefundAmount: 0, status: acc.status, account: acc };

      const payment = await em.findOne(PaymentTransaction, {
        where: { bookingId: booking.id, status: PaymentTransactionStatus.PAID },
        lock: { mode: 'pessimistic_write' },
      });
      if (payment) {
        const maxRefundable = Math.max(0, Math.round(Number(payment.amount || 0) - Number(payment.refundAmount || 0)));
        if (refundAmt > maxRefundable) {
          throw new ConflictException(`Số tiền hoàn (${refundAmt}đ) vượt quá số thực thu còn có thể hoàn (${maxRefundable}đ).`);
        }
      }

      const channel = options?.channel || 'VNPAY_PROVIDER';
      if ((channel === 'BANK_TRANSFER_PROOF' || channel === 'CASH_RECEIPT') && (!options?.payoutReceiptRef || !options.payoutReceiptRef.trim())) {
        throw new BadRequestException('Hoàn tiền qua chuyển khoản/tiền mặt bắt buộc có mã chứng từ chi (payoutReceiptRef).');
      }

      // Section II.2.3: Chọn adapter dựa vào config deployment, KHÔNG nhận providerMode từ DTO
      const configuredMode = channel !== 'VNPAY_PROVIDER' ? 'MANUAL_TEST' : this.getConfiguredRefundMode();

      // Lỗi 01 & Section II.2.3: Luôn khóa/reserve số dư + tạo PromotionRefundIntent + ghi Outbox.
      acc.status = BenefitAccountStatus.REFUND_PENDING;
      acc.version += 1;
      await em.save(BookingBenefitAccount, acc);

      const isTimeoutFixture = Boolean(options?.simulateProviderTimeout && process.env.NODE_ENV === 'test');
      const initialStatus = isTimeoutFixture
        ? RefundIntentStatus.UNKNOWN_RECONCILE
        : RefundIntentStatus.REQUESTED;

      const savedIntent = await em.save(
        PromotionRefundIntent,
        em.create(PromotionRefundIntent, {
          bookingId,
          hotelId: String(booking.hotelId),
          accountId: acc.id,
          paymentId: payment?.id || null,
          amount: refundAmt,
          channel,
          status: initialStatus,
          payoutReceiptRef: channel === 'VNPAY_PROVIDER' ? null : options?.payoutReceiptRef?.trim() || null,
          idempotencyKey,
          requestedBy: actor.id,
          reason: reason || 'Yêu cầu hoàn tiền chênh lệch giảm giá phòng',
        }),
      );

      if (!isTimeoutFixture && this.outboxService) {
        await this.outboxService.addEvent(em, 'promotion.refund.requested', 'BookingBenefitAccount', String(acc.id), {
          intentId: savedIntent?.id,
          bookingId,
          accountId: acc.id,
          paymentId: payment?.id || null,
          txnRef: payment?.txnRef || booking.bookingCode,
          amount: refundAmt,
          channel,
          payoutReceiptRef: channel === 'VNPAY_PROVIDER' ? null : options?.payoutReceiptRef?.trim() || null,
          idempotencyKey,
          reason,
        });
      }

      return {
        settledRefundAmount: 0,
        simulatedRefundAmount: 0,
        reservedRefundAmount: refundAmt,
        status: savedIntent?.status || initialStatus,
        providerMode: configuredMode,
        isDemoMode: true,
        refundIntent: savedIntent,
        account: acc,
      };
    });
  }

  async confirmRefundIntentSettlement(
    actor: { id: string; role: string },
    intentId: string,
    payload: ConfirmRefundIntentDto,
  ) {
    return await this.dataSource.transaction(async (em) => {
      const intent = await em.findOne(PromotionRefundIntent, {
        where: { id: intentId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!intent) throw new NotFoundException(`Không tìm thấy yêu cầu hoàn tiền #${intentId}`);

      const acc = await em.findOne(BookingBenefitAccount, {
        where: { id: intent.accountId, bookingId: intent.bookingId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!acc) throw new NotFoundException(`Không tìm thấy tài khoản quyền lợi #${intent.accountId}`);

      // Section III.3.2: Resolve intent.accountId -> account.bookingId -> booking.hotelId
      const booking = await em.findOne(Booking, { where: { id: acc.bookingId } });
      const authoritativeHotelId = String(booking?.hotelId || acc.hotelId || intent.hotelId);
      if (
        (booking && (String(acc.hotelId) !== String(booking.hotelId) || String(intent.hotelId) !== String(booking.hotelId))) ||
        String(acc.hotelId) !== String(intent.hotelId)
      ) {
        throw new ForbiddenException('Chuỗi sở hữu RefundIntent -> BenefitAccount -> Booking không hợp lệ.');
      }
      if ((payload as any)?.hotelId !== undefined && String((payload as any).hotelId) !== authoritativeHotelId) {
        throw new ForbiddenException('hotelId truyền lên không khớp với khách sạn thực tế sở hữu yêu cầu hoàn tiền.');
      }

      const isSystemWorker = actor.role === 'SYSTEM' && actor.id === 'SYSTEM_REFUND_WORKER';
      if (!isSystemWorker) {
        // FIX-02 & Ma trận 3.5: Kênh VNPAY_PROVIDER chỉ được xác nhận bởi Provider worker sau khi xác minh chữ ký;
        // con người không được gọi API confirm với providerRef tự khai để đánh dấu hoàn thành!
        if (intent.channel === 'VNPAY_PROVIDER') {
          throw new ForbiddenException(
            'Kênh VNPAY_PROVIDER chỉ được xác nhận tự động bởi hệ thống đối soát cổng thanh toán sau khi xác thực chữ ký; không chấp nhận xác nhận thủ công.',
          );
        }
        await this.assertHotelManager(actor, authoritativeHotelId);
        if (intent.requestedBy && String(intent.requestedBy) === String(actor.id)) {
          throw new ForbiddenException(
            'Nguyên tắc Maker-Checker: Người tạo đề nghị hoàn tiền không được tự phê duyệt/xác nhận hoàn tất.',
          );
        }
      }

      const doneStatuses: string[] = [
        RefundIntentStatus.SUCCEEDED,
        RefundIntentStatus.SANDBOX_SETTLED,
        RefundIntentStatus.SIMULATED_SUCCEEDED,
        RefundIntentStatus.MANUAL_TEST_VERIFIED,
      ];
      if (doneStatuses.includes(intent.status)) {
        const isSettled = intent.status === RefundIntentStatus.SANDBOX_SETTLED;
        return {
          settledRefundAmount: isSettled ? Number(intent.amount) : 0,
          simulatedRefundAmount: !isSettled ? Number(intent.amount) : 0,
          status: intent.status,
          refundIntent: intent,
          isIdempotentRepeat: true,
        };
      }

      const refundAmt = Math.max(0, Math.round(Number(intent.amount || acc.availableAmount || 0)));
      const providerRef = isSystemWorker ? payload?.providerRef?.trim() || intent.providerRef?.trim() || null : intent.providerRef;
      const payoutReceiptRef = payload?.payoutReceiptRef?.trim() || intent.payoutReceiptRef?.trim() || null;

      if (intent.channel !== 'VNPAY_PROVIDER' && !payoutReceiptRef && payload?.settlementOutcome !== 'FAILED') {
        throw new BadRequestException('Hoàn tiền thủ công bắt buộc có mã chứng từ chi (payoutReceiptRef) hợp lệ.');
      }
      if (
        intent.channel === 'VNPAY_PROVIDER' &&
        !providerRef &&
        payload?.settlementOutcome !== 'FAILED' &&
        payload?.settlementOutcome !== 'UNKNOWN_RECONCILE' &&
        payload?.settlementOutcome !== 'SANDBOX_ACCEPTED'
      ) {
        throw new BadRequestException('Thiếu mã giao dịch xác thực từ cổng hoàn tiền (providerRef).');
      }

      const configuredMode = intent.channel !== 'VNPAY_PROVIDER' ? 'MANUAL_TEST' : this.getConfiguredRefundMode();

      let outcome: RefundIntentStatus;
      if (!isSystemWorker) {
        outcome =
          payload?.settlementOutcome === 'FAILED'
            ? RefundIntentStatus.FAILED
            : RefundIntentStatus.MANUAL_TEST_VERIFIED;
      } else {
        const reqOutcome = payload?.settlementOutcome as RefundIntentStatus | undefined;
        if (
          reqOutcome === RefundIntentStatus.FAILED ||
          reqOutcome === RefundIntentStatus.UNKNOWN_RECONCILE ||
          reqOutcome === RefundIntentStatus.SANDBOX_ACCEPTED
        ) {
          outcome = reqOutcome;
        } else if (intent.channel !== 'VNPAY_PROVIDER' || configuredMode === 'MANUAL_TEST') {
          outcome = RefundIntentStatus.MANUAL_TEST_VERIFIED;
        } else if (configuredMode === 'VNPAY_SANDBOX') {
          outcome = RefundIntentStatus.SANDBOX_SETTLED;
        } else {
          outcome = RefundIntentStatus.SIMULATED_SUCCEEDED;
        }
      }

      intent.status = outcome;
      intent.providerRef = providerRef;
      intent.payoutReceiptRef = payoutReceiptRef;
      intent.verifiedBy = isSystemWorker ? null : actor.id;
      await em.save(PromotionRefundIntent, intent);

      if (outcome === RefundIntentStatus.UNKNOWN_RECONCILE || outcome === RefundIntentStatus.SANDBOX_ACCEPTED) {
        acc.status = BenefitAccountStatus.REFUND_PENDING;
        await em.save(BookingBenefitAccount, acc);
        return { settledRefundAmount: 0, simulatedRefundAmount: 0, reservedRefundAmount: refundAmt, status: intent.status, refundIntent: intent, account: acc };
      }

      if (outcome === RefundIntentStatus.FAILED) {
        acc.status = BenefitAccountStatus.APPROVED;
        acc.version += 1;
        await em.save(BookingBenefitAccount, acc);
        return { settledRefundAmount: 0, simulatedRefundAmount: 0, reservedRefundAmount: 0, status: intent.status, refundIntent: intent, account: acc };
      }

      acc.refundedAmount = Number(acc.refundedAmount || 0) + refundAmt;
      acc.availableAmount = Math.max(0, Number(acc.availableAmount || 0) - refundAmt);
      acc.status = acc.availableAmount === 0 ? BenefitAccountStatus.SETTLED : BenefitAccountStatus.APPROVED;
      acc.version += 1;
      await em.save(BookingBenefitAccount, acc);

      const isSimulated = outcome === RefundIntentStatus.SIMULATED_SUCCEEDED || outcome === RefundIntentStatus.MANUAL_TEST_VERIFIED;

      await em.save(
        BookingBenefitLedger,
        em.create(BookingBenefitLedger, {
          accountId: acc.id,
          bookingId: intent.bookingId,
          hotelId: String(intent.hotelId),
          campaignId: acc.campaignId,
          entryType: BenefitLedgerEntryType.REFUND_SETTLEMENT,
          amountDelta: -refundAmt,
          balanceAfter: acc.availableAmount,
          quotaDelta: 0,
          quotaAfter: acc.availableQuota,
          performedBy: isSystemWorker ? null : actor.id,
          idempotencyKey: intent.idempotencyKey,
          reason:
            intent.reason ||
            (isSimulated
              ? `[DEMO/${outcome}] Đã mô phỏng hoàn ${refundAmt.toLocaleString('vi-VN')}đ — chưa thực chi`
              : `Xác nhận hoàn tiền thành công (${refundAmt.toLocaleString('vi-VN')}đ)`),
          metadata: {
            intentId: intent.id,
            channel: intent.channel,
            providerMode: configuredMode,
            settlementOutcome: outcome,
            isSimulated,
            providerRef,
            payoutReceiptRef,
          },
        }),
      );

      return {
        settledRefundAmount: isSimulated ? 0 : refundAmt,
        simulatedRefundAmount: isSimulated ? refundAmt : 0,
        status: intent.status,
        isSimulated,
        refundIntent: intent,
        account: acc,
      };
    });
  }

  async grantQuoteBenefitsForPaidBooking(bookingId: string) {
    return await this.dataSource.transaction(async (em) => {
      const booking = await em.findOne(Booking, { where: { id: bookingId }, lock: { mode: 'pessimistic_write' } });
      if (!booking) return [];
      const confirmedQuote = await em.findOne(BookingPriceQuote, {
        where: { bookingId: booking.id, status: 'CONFIRMED' },
        order: { id: 'DESC' },
        lock: { mode: 'pessimistic_write' },
      });
      if (!confirmedQuote || !Array.isArray(confirmedQuote.appliedCampaigns)) return [];

      const granted: BookingBenefitAccount[] = [];
      let quoteModified = false;
      for (const applied of confirmedQuote.appliedCampaigns as Array<any>) {
        const camp = await em.findOne(PromotionCampaign, {
          where: { id: applied.campaignId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!camp) continue;

        const appliedAmt = Math.max(0, Math.round(Number(applied.discountAmount || 0)));
        const totalQuota = (camp.packageConfig?.includedQuotas || []).reduce((s, q) => s + Number(q.quantity || 0), 0);
        const isServiceBenefit =
          camp.benefitKind === BenefitKind.SERVICE_BENEFIT_CREDIT ||
          camp.benefitKind === BenefitKind.INCLUDED_QUOTA ||
          totalQuota > 0;

        // Lỗi 11: Kiểm tra dedupeKey TRƯỚC khi chuyển budgetReserved sang budgetConsumed
        const dedupeKey = `quote_benefit:booking:${booking.id}:camp:${camp.id}:v:${camp.version}`;
        if (isServiceBenefit && (await em.findOne(BookingBenefitAccount, { where: { dedupeKey } }))) {
          continue;
        }

        if (!applied.budgetConsumedAt && appliedAmt > 0 && Number(camp.budgetReserved || 0) >= appliedAmt) {
          camp.budgetReserved = Math.max(0, Number(camp.budgetReserved || 0) - appliedAmt);
          camp.budgetConsumed = Number(camp.budgetConsumed || 0) + appliedAmt;
          await em.save(PromotionCampaign, camp);
          applied.budgetConsumedAt = new Date().toISOString();
          quoteModified = true;
        }

        if (!isServiceBenefit || (appliedAmt <= 0 && totalQuota <= 0)) continue;

        const quotaCodes = (camp.packageConfig?.includedQuotas || []).map((q) => String(q.serviceCode || '')).filter(Boolean);
        const allowedServices = camp.targetServiceIds?.length ? camp.targetServiceIds : quotaCodes.length ? quotaCodes : null;
        const creditAmt = camp.benefitKind === BenefitKind.SERVICE_BENEFIT_CREDIT ? appliedAmt : 0;

        const account = await em.save(
          BookingBenefitAccount,
          em.create(BookingBenefitAccount, {
            bookingId: booking.id,
            hotelId: String(booking.hotelId),
            campaignId: camp.id,
            benefitKind: camp.benefitKind,
            sourceType: 'QUOTE_BENEFIT',
            status: BenefitAccountStatus.APPROVED,
            currency: 'VND',
            grantedAmount: creditAmt,
            redeemedAmount: 0,
            reversedAmount: 0,
            refundedAmount: 0,
            availableAmount: creditAmt,
            grantedQuota: totalQuota,
            usedQuota: 0,
            availableQuota: totalQuota,
            allowedServiceIds: allowedServices,
            customerAcceptedCredit: true,
            expiresAt: new Date(booking.checkOutAt),
            dedupeKey,
            approvedBy: camp.approvedBy || null,
            approvedAt: new Date(),
            note: `Quyền lợi từ báo giá thanh toán (${camp.code})`,
            version: 1,
          }),
        );

        await em.save(
          BookingBenefitLedger,
          em.create(BookingBenefitLedger, {
            accountId: account.id,
            bookingId: booking.id,
            hotelId: String(booking.hotelId),
            campaignId: camp.id,
            entryType: BenefitLedgerEntryType.GRANT,
            amountDelta: creditAmt,
            balanceAfter: creditAmt,
            quotaDelta: totalQuota,
            quotaAfter: totalQuota,
            performedBy: booking.userId || null,
            idempotencyKey: `grant:${dedupeKey}`,
            reason: `Cấp quyền lợi theo báo giá đã thanh toán (${creditAmt}đ${totalQuota > 0 ? ` +${totalQuota} suất` : ''})`,
            metadata: {
              includedQuotas: camp.packageConfig?.includedQuotas || [],
            },
          }),
        );
        granted.push(account);
      }

      if (quoteModified) {
        await em.save(BookingPriceQuote, confirmedQuote);
      }
      return granted;
    });
  }

  async getBookingBenefitsAndFolio(bookingId: string, actor: { id: string; role: string }) {
    const booking = await this.bookingRepo.findOne({ where: { id: bookingId } });
    if (!booking) throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    if (actor.role === 'CUSTOMER') {
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException('Bạn không có quyền xem sổ quyền lợi của đơn đặt phòng người khác.');
      }
    } else if (actor.role !== 'ADMIN') {
      await assertBookingOperator(this.bookingRepo.manager, booking, actor);
    }

    // Tự động đồng bộ bù ưu đãi vào số dư cho khách hàng khi khách đang thực tế lưu trú (CHECKED_IN)
    if (this.inStayCompensationService && booking.status === BookingStatus.CHECKED_IN) {
      await this.inStayCompensationService
        .compensateInStayBooking(bookingId, {
          id: 'SYSTEM_FOLIO_IN_STAY_SYNC',
          role: 'SYSTEM',
        })
        .catch(() => null);
    }

    const [accounts, ledger] = await Promise.all([
      this.accountRepo.find({ where: { bookingId }, order: { id: 'ASC' } }),
      this.ledgerRepo.find({ where: { bookingId }, order: { id: 'ASC' } }),
    ]);

    let refundIntents: PromotionRefundIntent[] = [];
    try {
      refundIntents = await this.dataSource.getRepository(PromotionRefundIntent).find({
        where: { bookingId },
        order: { id: 'DESC' },
      });
    } catch {}

    const adjustmentRefundableWithoutConsent = accounts
      .filter((a) => a.benefitKind === BenefitKind.ROOM_PRICE_ADJUSTMENT && !a.customerAcceptedCredit && a.status === BenefitAccountStatus.APPROVED)
      .reduce((s, a) => s + Number(a.availableAmount || 0), 0);

    const refundableButOffsetPermitted = accounts
      .filter((a) => a.benefitKind === BenefitKind.ROOM_PRICE_ADJUSTMENT && a.customerAcceptedCredit && a.status === BenefitAccountStatus.APPROVED)
      .reduce((s, a) => s + Number(a.availableAmount || 0), 0);

    const pureServiceVoucher = accounts
      .filter(
        (a) =>
          a.benefitKind === BenefitKind.SERVICE_BENEFIT_CREDIT &&
          a.status === BenefitAccountStatus.APPROVED &&
          (!a.expiresAt || new Date(a.expiresAt) > new Date()),
      )
      .reduce((s, a) => s + Number(a.availableAmount || 0), 0);

    const pendingRefundSettlementAmount = accounts
      .filter((a) => a.status === BenefitAccountStatus.REFUND_PENDING)
      .reduce((s, a) => s + Number(a.availableAmount || 0), 0);

    const totalOutstandingLiability =
      adjustmentRefundableWithoutConsent +
      refundableButOffsetPermitted +
      pureServiceVoucher +
      pendingRefundSettlementAmount;

    const refundReceivableAmount = adjustmentRefundableWithoutConsent + refundableButOffsetPermitted;
    const availableServiceCredit = refundableButOffsetPermitted + pureServiceVoucher;
    const availableQuota = accounts
      .filter((a) => a.status === BenefitAccountStatus.APPROVED)
      .reduce((s, a) => s + Number(a.availableQuota || 0), 0);

    const simulatedRefundedAmount = refundIntents
      .filter((i) => i.status === RefundIntentStatus.SIMULATED_SUCCEEDED || i.status === RefundIntentStatus.MANUAL_TEST_VERIFIED)
      .reduce((s, i) => s + Number(i.amount || 0), 0);
    const settledRefundedAmount = refundIntents
      .filter((i) => i.status === RefundIntentStatus.SUCCEEDED || i.status === RefundIntentStatus.SANDBOX_SETTLED)
      .reduce((s, i) => s + Number(i.amount || 0), 0);
    const refundProviderMode = (process.env.REFUND_PROVIDER || 'MOCK').toUpperCase();

    // FIX-14: Thống nhất projection ServiceReceivable/Folio (gross, directDiscount, net, creditsApplied, quotaApplied, cashPaid, amountDue)
    let serviceReceivables: Array<{
      serviceRequestId: string;
      serviceId: string;
      serviceName: string;
      status: string;
      grossTotal: number;
      directDiscountAmount: number;
      netTotal: number;
      creditsApplied: number;
      redeemedAmount: number;
      redeemedQuota: number;
      cashPaid: number;
      amountDue: number;
      remainingPayable: number;
      settlementStatus: string;
    }> = [];
    try {
      const srRepo = this.dataSource?.getRepository?.(ServiceRequest);
      if (srRepo && typeof srRepo.find === 'function') {
        const reqs = await srRepo.find({
          where: { bookingId: Number(booking.id) },
          order: { id: 'ASC' },
        });
        serviceReceivables = (reqs || []).map((r) => computeServiceReceivableProjection(r, ledger));
      }
    } catch {}
    const totalServiceAmountDue = serviceReceivables.reduce((s, r) => s + r.amountDue, 0);

    const inStayCompensatedGrantedTotal = accounts
      .filter((a) => a.sourceType === IN_STAY_BALANCE_COMPENSATION_SOURCE)
      .reduce((s, a) => s + Number(a.grantedAmount || 0), 0);
    const inStayCompensatedBalance = accounts
      .filter(
        (a) =>
          a.sourceType === IN_STAY_BALANCE_COMPENSATION_SOURCE &&
          a.status === BenefitAccountStatus.APPROVED,
      )
      .reduce((s, a) => s + Number(a.availableAmount || 0), 0);

    let customerTotalAvailableBalance = availableServiceCredit;
    let postPaymentSupportPreview = null;
    if (this.inStayCompensationService) {
      if (booking.userId) {
        const custBal = await this.inStayCompensationService
          .getCustomerPromotionBalance(String(booking.userId))
          .catch(() => null);
        if (custBal) {
          customerTotalAvailableBalance = custBal.totalAvailableBalance;
        }
      }
      postPaymentSupportPreview = await this.inStayCompensationService
        .previewPostPaymentSupportForBooking(String(booking.id), {
          id: 'SYSTEM_FOLIO_SUPPORT_PREVIEW',
          role: 'SYSTEM',
        })
        .catch(() => null);
    }

    return {
      bookingId: booking.id,
      bookingCode: booking.bookingCode,
      hotelId: booking.hotelId,
      refundProviderMode,
      isDemoMode: refundProviderMode !== 'VNPAY_LIVE',
      originalEstimatedTotal: Number(booking.estimatedTotal || 0),
      refundReceivableAmount,
      availableServiceCredit,
      inStayCompensatedGrantedTotal,
      inStayCompensatedBalance,
      customerTotalAvailableBalance,
      postPaymentSupportPreview,
      availableQuota,
      adjustmentRefundableWithoutConsent,
      refundableButOffsetPermitted,
      pureServiceVoucher,
      pendingRefundSettlementAmount,
      simulatedRefundedAmount,
      settledRefundedAmount,
      totalOutstandingLiability,
      totalServiceAmountDue,
      serviceReceivables,
      refundIntents,
      accounts,
      ledger,
    };
  }
}
