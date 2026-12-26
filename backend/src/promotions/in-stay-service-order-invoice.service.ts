import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import { assertBookingOperator } from '../bookings/services/booking-operation-policy';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../payments/entities/payment-transaction.entity';
import {
  ServiceRequest,
  ServiceRequestStatus,
} from '../services/entities/service-request.entity';
import { RoomService } from '../services/entities/room-service.entity';
import { BookingServiceSnapshot } from '../services/entities/booking-service-snapshot.entity';
import { StaffAvailabilityService } from '../staff-availability/staff-availability.service';
import {
  BenefitKind,
  PromotionCampaign,
  PromotionCampaignStatus,
} from './entities/promotion-campaign.entity';
import {
  BenefitAccountStatus,
  BookingBenefitAccount,
} from './entities/booking-benefit-account.entity';
import { BookingBenefitLedger } from './entities/booking-benefit-ledger.entity';
import {
  computeServiceItemPricing,
  enumerateStayNights,
  toLocalHotelDate,
} from './promotion-engine';
import { classifyServiceForPromotion } from './paid-service-promotion-policy';
import {
  IN_STAY_BALANCE_COMPENSATION_SOURCE,
  InStayPromotionBalanceCompensationService,
} from './in-stay-benefit-compensation.service';

export interface InStayPurchasableServiceOption {
  serviceId: string;
  serviceName: string;
  unit: string;
  roomTypeId: string;
  roomTypeName: string;
  unitPrice: number;
  remainingFreeTierQuota: number;
  activePromotion: {
    campaignId: string;
    campaignCode: string;
    campaignName: string;
    discountType: string;
    discountValue: number;
    perUnitDiscountAmount: number;
    discountedUnitPrice: number;
  } | null;
}

export interface InStayServiceCatalogForBookingResponse {
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  bookingStatus: string;
  customerAvailableServiceBalance: number;
  services: InStayPurchasableServiceOption[];
}

export interface InStayServiceInvoicePreviewInput {
  serviceId: string;
  quantity: number;
  scheduledAt?: string;
  useBenefitBalance?: boolean;
  invoiceCreatedAt?: Date | string;
}

export interface InStayServiceInvoicePreviewResult {
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  roomTypeId: string;
  roomTypeName: string;
  serviceId: string;
  serviceName: string;
  unit: string;
  requestedQuantity: number;
  tierFreeUnitsApplied: number;
  payableQuantity: number;
  unitPrice: number;
  grossAmount: number;
  perUnitDirectDiscountAmount: number;
  directPromotionDiscountAmount: number;
  appliedCampaign: {
    campaignId: string;
    campaignCode: string;
    campaignName: string;
    campaignVersion: number;
    discountType: string;
    discountValue: number;
  } | null;
  amountAfterDirectPromotion: number;
  availableCustomerServiceBalance: number;
  benefitBalanceApplied: number;
  finalPayableAmount: number;
}

const ELIGIBLE_BOOKING_STATUSES_FOR_SERVICE_PURCHASE = new Set<string>([
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.CHECKED_IN,
]);

/**
 * Danh mục và báo giá dịch vụ trả phí khách có thể mua thêm trong kỳ ở (đã trừ suất miễn phí và giảm giá).
 * Chỉ xem giá, không tạo phiếu và không ghi nhận tiền: mua thật luôn đi qua hóa đơn VNPay
 * (`InStayVnpayServiceOrderService`).
 */
@Injectable()
export class InStayServiceOrderInvoiceService {
  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(PromotionCampaign)
    private readonly campaignRepo: Repository<PromotionCampaign>,
    @InjectRepository(BookingBenefitAccount)
    private readonly accountRepo: Repository<BookingBenefitAccount>,
    @InjectRepository(BookingBenefitLedger)
    private readonly ledgerRepo: Repository<BookingBenefitLedger>,
    @InjectRepository(PaymentTransaction)
    private readonly paymentRepo: Repository<PaymentTransaction>,
    @InjectRepository(ServiceRequest)
    private readonly serviceRequestRepo: Repository<ServiceRequest>,
    private readonly staffAvailabilityService: StaffAvailabilityService,
    private readonly inStayCompensationService: InStayPromotionBalanceCompensationService,
  ) {}

  private async assertActorCanPurchaseServiceForBooking(
    em: EntityManager,
    booking: Booking,
    actor?: { id: string; role: string },
  ): Promise<void> {
    if (!actor || actor.role === 'ADMIN' || actor.role === 'SYSTEM') return;
    if (actor.role === 'CUSTOMER') {
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException(
          'Bạn không có quyền đặt mua dịch vụ trên đơn đặt phòng của khách hàng khác.',
        );
      }
      return;
    }
    if (actor.role !== 'EMPLOYEE') {
      throw new ForbiddenException('Tài khoản không có quyền tạo hóa đơn dịch vụ.');
    }
    const isMgr = await this.staffAvailabilityService.isManagerAtHotel(
      actor.id,
      String(booking.hotelId),
    );
    if (isMgr) return;

    if (typeof em?.query === 'function') {
      const staffRows = (await em
        .query(
          `SELECT id, staff_role AS staffRole FROM hotel_staff
           WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
          [booking.hotelId, actor.id],
        )
        .catch(() => [])) as Array<{ id?: string; staffRole?: string }>;
      const roleUpper = String(staffRows?.[0]?.staffRole || '').toUpperCase();
      if (
        roleUpper === 'MANAGER' ||
        roleUpper === 'QUAN_LY' ||
        roleUpper === 'RECEPTIONIST' ||
        roleUpper === 'FRONT_DESK' ||
        roleUpper === 'LE_TAN'
      ) {
        return;
      }
    }
    await assertBookingOperator(em, booking, actor);
  }

  private async assertBookingIsPaidAndActiveForInStayPurchase(
    em: EntityManager,
    booking: Booking,
  ): Promise<void> {
    if (!ELIGIBLE_BOOKING_STATUSES_FOR_SERVICE_PURCHASE.has(String(booking.status))) {
      throw new BadRequestException(
        `Đơn đặt phòng ${booking.bookingCode} đang ở trạng thái ${booking.status} nên không thể tạo hóa đơn mua thêm dịch vụ lưu trú.`,
      );
    }

    let paidTxs: PaymentTransaction[] = [];
    try {
      paidTxs =
        (await em.find(PaymentTransaction, {
          where: {
            bookingId: String(booking.id),
            status: PaymentTransactionStatus.PAID,
          },
        })) || [];
    } catch {
      if (typeof this.paymentRepo?.find === 'function') {
        paidTxs =
          (await this.paymentRepo
            .find({
              where: {
                bookingId: String(booking.id),
                status: PaymentTransactionStatus.PAID,
              },
            })
            .catch(() => [])) || [];
      }
    }

    if (paidTxs.length === 0 && booking.status !== BookingStatus.CHECKED_IN) {
      throw new BadRequestException(
        'Đơn đặt phòng chưa hoàn tất thanh toán nên chưa thể mua thêm dịch vụ lưu trú.',
      );
    }
  }

  private async loadUsableServiceBenefitAccounts(
    em: EntityManager,
    booking: Booking,
  ): Promise<BookingBenefitAccount[]> {
    let userBookingIds: string[] = [String(booking.id)];
    if (booking.userId) {
      try {
        const sameHotelBookings = await this.bookingRepo.find({
          where: {
            userId: String(booking.userId),
            hotelId: String(booking.hotelId),
          },
        });
        if (Array.isArray(sameHotelBookings) && sameHotelBookings.length > 0) {
          userBookingIds = [...new Set(sameHotelBookings.map((b) => String(b.id)))];
        }
      } catch {
        userBookingIds = [String(booking.id)];
      }
    }

    let accounts: BookingBenefitAccount[] = [];
    try {
      accounts =
        (await em.find(BookingBenefitAccount, {
          where: {
            bookingId: In(userBookingIds),
            hotelId: String(booking.hotelId),
            status: BenefitAccountStatus.APPROVED,
          },
          order: { id: 'ASC' },
        })) || [];
    } catch {
      if (typeof this.accountRepo?.find === 'function') {
        accounts =
          (await this.accountRepo
            .find({
              where: {
                bookingId: In(userBookingIds),
                status: BenefitAccountStatus.APPROVED,
              },
            })
            .catch(() => [])) || [];
      }
    }

    const now = new Date();
    return accounts
      .filter((acc) => {
        if (String(acc.hotelId) !== String(booking.hotelId)) return false;
        if (acc.status !== BenefitAccountStatus.APPROVED) return false;
        if (acc.expiresAt && new Date(acc.expiresAt) <= now) return false;
        const avail = Math.max(0, Math.round(Number(acc.availableAmount || 0)));
        if (avail <= 0) return false;
        // Ưu tiên số dư dịch vụ (SERVICE_BENEFIT_CREDIT) hoặc số dư hoàn bù đã được khách đồng ý dùng cho dịch vụ
        return (
          acc.benefitKind === BenefitKind.SERVICE_BENEFIT_CREDIT ||
          Boolean(acc.customerAcceptedCredit) ||
          acc.sourceType === IN_STAY_BALANCE_COMPENSATION_SOURCE
        );
      })
      .sort((a, b) => {
        const aIsSvc = a.benefitKind === BenefitKind.SERVICE_BENEFIT_CREDIT ? 0 : 1;
        const bIsSvc = b.benefitKind === BenefitKind.SERVICE_BENEFIT_CREDIT ? 0 : 1;
        if (aIsSvc !== bIsSvc) return aIsSvc - bIsSvc;
        return String(a.id).localeCompare(String(b.id), 'en', { numeric: true });
      });
  }

  private async computeRemainingFreeTierQuota(params: {
    em: EntityManager;
    booking: Booking;
    serviceId: string;
    includedPerCycle: number;
    quotaCycle: string | null;
    roomQuantity: number;
    stayNightsCount: number;
  }): Promise<{ remainingFreeQuota: number; activeSnapshot: BookingServiceSnapshot | null }> {
    const {
      em,
      booking,
      serviceId,
      includedPerCycle,
      quotaCycle,
      roomQuantity,
      stayNightsCount,
    } = params;
    const queryBookingId = /^\d+$/.test(String(booking.id))
      ? Number(booking.id)
      : (String(booking.id) as unknown as number);

    let activeSnapshot: BookingServiceSnapshot | null = null;
    try {
      if (typeof em.getRepository === 'function') {
        const snapRepo = em.getRepository(BookingServiceSnapshot);
        if (snapRepo && typeof snapRepo.findOne === 'function') {
          activeSnapshot = await snapRepo
            .findOne({
              where: {
                bookingId: queryBookingId,
                serviceId: Number(serviceId),
                status: 'ACTIVE',
              },
            })
            .catch(() => null);
        }
      }
    } catch {
      activeSnapshot = null;
    }

    if (activeSnapshot) {
      const entitled =
        Math.max(0, Number(activeSnapshot.quotaIncluded || 0)) +
        Math.max(0, Number(activeSnapshot.quantity || 0));
      const used = Math.max(0, Number(activeSnapshot.quotaUsed || 0));
      return {
        remainingFreeQuota: Math.max(0, entitled - used),
        activeSnapshot,
      };
    }

    if (includedPerCycle <= 0) {
      return { remainingFreeQuota: 0, activeSnapshot: null };
    }

    const totalEntitled =
      (quotaCycle === 'PER_STAY'
        ? includedPerCycle
        : includedPerCycle * Math.max(1, stayNightsCount)) * Math.max(1, roomQuantity);

    let priorUsed = 0;
    try {
      const existingReqs =
        (await em.find(ServiceRequest, {
          where: { bookingId: queryBookingId },
        })) || [];
      priorUsed = existingReqs
        .filter(
          (r) =>
            String(r.serviceId) === String(serviceId) &&
            r.status !== ServiceRequestStatus.CANCELLED &&
            r.status !== ServiceRequestStatus.FAILED,
        )
        .reduce((s, r) => s + Math.max(0, Number(r.quantity || 0)), 0);
    } catch {
      priorUsed = 0;
    }

    return {
      remainingFreeQuota: Math.max(0, totalEntitled - priorUsed),
      activeSnapshot: null,
    };
  }

  async getAvailableServicesForInStayOrder(
    bookingId: string,
    actor: { id: string; role: string },
    atMoment: Date = new Date(),
  ): Promise<InStayServiceCatalogForBookingResponse> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }
    const em = this.bookingRepo.manager;
    await this.assertActorCanPurchaseServiceForBooking(em, booking, actor);

    const checkInLocal = toLocalHotelDate(booking.checkInAt, 'Asia/Ho_Chi_Minh');
    const checkOutLocal = toLocalHotelDate(booking.checkOutAt, 'Asia/Ho_Chi_Minh');
    const stayNights = enumerateStayNights(checkInLocal, checkOutLocal);

    const { rentedUnits } = await this.inStayCompensationService.loadActiveRentedRoomUnits(
      em,
      booking,
      stayNights.length,
    );
    const catalogs = await this.inStayCompensationService.loadRentedRoomServiceCatalogs(
      em,
      String(booking.hotelId),
      rentedUnits,
    );

    const activeCampaigns =
      (await this.campaignRepo.find({
        where: {
          hotelId: String(booking.hotelId),
          status: PromotionCampaignStatus.ACTIVE,
        },
      })) || [];

    const usableAccounts = await this.loadUsableServiceBenefitAccounts(em, booking);
    const customerAvailableServiceBalance = usableAccounts.reduce(
      (s, a) => s + Math.max(0, Math.round(Number(a.availableAmount || 0))),
      0,
    );

    const optionsMap = new Map<string, InStayPurchasableServiceOption>();
    for (const unit of rentedUnits) {
      const roomCat = catalogs.get(String(unit.roomTypeId));
      if (!roomCat) continue;
      for (const [sid, rawCand] of roomCat.servicesById.entries()) {
        if (optionsMap.has(sid)) continue;
        const classified = classifyServiceForPromotion(rawCand);
        if (
          !classified.eligibleForServicePromotion ||
          classified.isFreeAllOnThisLuxuryTier ||
          classified.paidUnitPrice <= 0
        ) {
          continue;
        }

        const { remainingFreeQuota } = await this.computeRemainingFreeTierQuota({
          em,
          booking,
          serviceId: sid,
          includedPerCycle: classified.includedFreeUnits,
          quotaCycle: classified.quotaCycle ?? null,
          roomQuantity: unit.quantity,
          stayNightsCount: stayNights.length,
        });

        const oneUnitPriced = computeServiceItemPricing({
          hotelId: String(booking.hotelId),
          roomId: String(unit.roomTypeId),
          serviceId: sid,
          baseUnitPrice: classified.paidUnitPrice,
          quantity: 1,
          usageAt: atMoment,
          activeCampaigns,
          orderCreatedAt: atMoment,
        });

        optionsMap.set(sid, {
          serviceId: sid,
          serviceName: classified.name,
          unit: classified.unit,
          roomTypeId: String(unit.roomTypeId),
          roomTypeName: roomCat.roomTypeName,
          unitPrice: classified.paidUnitPrice,
          remainingFreeTierQuota: remainingFreeQuota,
          activePromotion:
            oneUnitPriced.appliedCampaign && oneUnitPriced.discountAmount > 0
              ? {
                  campaignId: String(oneUnitPriced.appliedCampaign.id),
                  campaignCode: oneUnitPriced.appliedCampaign.code,
                  campaignName: oneUnitPriced.appliedCampaign.name,
                  discountType:
                    oneUnitPriced.appliedCampaign.packageConfig?.serviceDiscountType ||
                    oneUnitPriced.appliedCampaign.discountType,
                  discountValue: Number(
                    oneUnitPriced.appliedCampaign.packageConfig?.serviceDiscountValue ??
                      oneUnitPriced.appliedCampaign.discountValue ??
                      0,
                  ),
                  perUnitDiscountAmount: oneUnitPriced.discountAmount,
                  discountedUnitPrice: oneUnitPriced.netTotal,
                }
              : null,
        });
      }
    }

    return {
      bookingId: String(booking.id),
      bookingCode: booking.bookingCode,
      hotelId: String(booking.hotelId),
      bookingStatus: String(booking.status),
      customerAvailableServiceBalance,
      services: [...optionsMap.values()],
    };
  }

  private async buildServiceInvoiceComputation(
    em: EntityManager,
    booking: Booking,
    input: InStayServiceInvoicePreviewInput,
  ): Promise<{
    preview: InStayServiceInvoicePreviewResult;
    activeSnapshot: BookingServiceSnapshot | null;
  }> {
    const requestedQty = Math.floor(Number(input.quantity || 0));
    if (!Number.isFinite(requestedQty) || requestedQty <= 0) {
      throw new BadRequestException('Số lượng dịch vụ đặt mua phải từ 1 trở lên.');
    }

    const invoiceMoment = input.invoiceCreatedAt
      ? new Date(input.invoiceCreatedAt)
      : new Date();
    const scheduledMoment = input.scheduledAt ? new Date(input.scheduledAt) : invoiceMoment;
    if (Number.isNaN(invoiceMoment.getTime()) || Number.isNaN(scheduledMoment.getTime())) {
      throw new BadRequestException('Thời điểm tạo hóa đơn hoặc hẹn sử dụng dịch vụ không hợp lệ.');
    }

    const checkInLocal = toLocalHotelDate(booking.checkInAt, 'Asia/Ho_Chi_Minh');
    const checkOutLocal = toLocalHotelDate(booking.checkOutAt, 'Asia/Ho_Chi_Minh');
    const stayNights = enumerateStayNights(checkInLocal, checkOutLocal);

    const { rentedUnits } = await this.inStayCompensationService.loadActiveRentedRoomUnits(
      em,
      booking,
      stayNights.length,
    );
    if (rentedUnits.length === 0) {
      throw new BadRequestException('Không xác định được hạng phòng đang thuê của đơn đặt phòng.');
    }

    const catalogs = await this.inStayCompensationService.loadRentedRoomServiceCatalogs(
      em,
      String(booking.hotelId),
      rentedUnits,
    );

    const sid = String(input.serviceId || '').trim();
    let matchedUnit = rentedUnits[0];
    let matchedServiceName = '';
    let matchedServiceUnit = 'lượt';
    let matchedUnitPrice = 0;
    let includedFreeUnitsPerCycle = 0;
    let quotaCycle: string | null = null;
    let foundInCatalog = false;

    for (const unit of rentedUnits) {
      const cat = catalogs.get(String(unit.roomTypeId));
      if (!cat || !cat.hasExplicitCatalog) continue;
      const cand = cat.servicesById.get(sid);
      if (!cand) continue;

      const classified = classifyServiceForPromotion(cand);
      if (!classified.eligibleForServicePromotion || classified.isFreeAllOnThisLuxuryTier) {
        throw new BadRequestException(
          `Dịch vụ "${classified.name}" là dịch vụ miễn phí đã có sẵn của hạng phòng, quý khách không cần đặt mua thanh toán thêm.`,
        );
      }
      matchedUnit = unit;
      matchedServiceName = classified.name;
      matchedServiceUnit = classified.unit;
      matchedUnitPrice = classified.paidUnitPrice;
      includedFreeUnitsPerCycle = classified.includedFreeUnits;
      quotaCycle = classified.quotaCycle ?? null;
      foundInCatalog = true;
      break;
    }

    if (!foundInCatalog) {
      const anyExplicit = [...catalogs.values()].some((c) => c.hasExplicitCatalog);
      if (anyExplicit) {
        throw new BadRequestException(
          `SERVICE_NOT_OFFERED_FOR_ROOM: Dịch vụ #${sid} không được cung cấp cho hạng phòng quý khách đang thuê.`,
        );
      }
      const dbSvc = await em
        .findOne(RoomService, { where: { id: Number(sid) } })
        .catch(() => null);
      if (!dbSvc || dbSvc.status !== 'ACTIVE') {
        throw new NotFoundException(`Không tìm thấy dịch vụ trả phí #${sid} đang hoạt động.`);
      }
      if (dbSvc.isComplimentary || Number(dbSvc.basePrice || 0) <= 0) {
        throw new BadRequestException(
          `Dịch vụ "${dbSvc.name}" là dịch vụ miễn phí nên không cần tạo hóa đơn thanh toán.`,
        );
      }
      matchedServiceName = dbSvc.name;
      matchedServiceUnit = dbSvc.unit || 'lượt';
      matchedUnitPrice = Math.round(Number(dbSvc.basePrice));
    }

    const { remainingFreeQuota, activeSnapshot } = await this.computeRemainingFreeTierQuota({
      em,
      booking,
      serviceId: sid,
      includedPerCycle: includedFreeUnitsPerCycle,
      quotaCycle,
      roomQuantity: matchedUnit.quantity,
      stayNightsCount: stayNights.length,
    });

    const tierFreeUnitsApplied = Math.min(requestedQty, remainingFreeQuota);
    const payableQuantity = Math.max(0, requestedQty - tierFreeUnitsApplied);
    const grossAmount = payableQuantity * matchedUnitPrice;

    const activeCampaigns =
      (await this.campaignRepo.find({
        where: {
          hotelId: String(booking.hotelId),
          status: PromotionCampaignStatus.ACTIVE,
        },
      })) || [];

    let directPromotionDiscountAmount = 0;
    let perUnitDirectDiscountAmount = 0;
    let appliedCampaignSummary: InStayServiceInvoicePreviewResult['appliedCampaign'] = null;

    if (payableQuantity > 0 && matchedUnitPrice > 0) {
      const priced = computeServiceItemPricing({
        hotelId: String(booking.hotelId),
        roomId: String(matchedUnit.roomTypeId),
        serviceId: sid,
        baseUnitPrice: matchedUnitPrice,
        quantity: payableQuantity,
        usageAt: scheduledMoment,
        activeCampaigns,
        orderCreatedAt: invoiceMoment,
      });
      directPromotionDiscountAmount = priced.discountAmount;
      perUnitDirectDiscountAmount =
        payableQuantity > 0
          ? Math.round(directPromotionDiscountAmount / payableQuantity)
          : 0;

      if (priced.appliedCampaign && priced.discountAmount > 0) {
        const c = priced.appliedCampaign;
        appliedCampaignSummary = {
          campaignId: String(c.id),
          campaignCode: c.code,
          campaignName: c.name,
          campaignVersion: Number(c.version || 1),
          discountType: c.packageConfig?.serviceDiscountType || c.discountType,
          discountValue: Number(
            c.packageConfig?.serviceDiscountValue ?? c.discountValue ?? 0,
          ),
        };
      }
    }

    const amountAfterDirectPromotion = Math.max(
      0,
      grossAmount - directPromotionDiscountAmount,
    );

    const usableAccounts = await this.loadUsableServiceBenefitAccounts(em, booking);
    const availableCustomerServiceBalance = usableAccounts.reduce(
      (s, a) => s + Math.max(0, Math.round(Number(a.availableAmount || 0))),
      0,
    );

    const shouldUseBalance = Boolean(input.useBenefitBalance);
    const benefitBalanceApplied = shouldUseBalance
      ? Math.min(availableCustomerServiceBalance, amountAfterDirectPromotion)
      : 0;
    const finalPayableAmount = Math.max(
      0,
      amountAfterDirectPromotion - benefitBalanceApplied,
    );

    return {
      preview: {
        bookingId: String(booking.id),
        bookingCode: booking.bookingCode,
        hotelId: String(booking.hotelId),
        roomTypeId: String(matchedUnit.roomTypeId),
        roomTypeName: matchedUnit.roomTypeName,
        serviceId: sid,
        serviceName: matchedServiceName,
        unit: matchedServiceUnit,
        requestedQuantity: requestedQty,
        tierFreeUnitsApplied,
        payableQuantity,
        unitPrice: matchedUnitPrice,
        grossAmount,
        perUnitDirectDiscountAmount,
        directPromotionDiscountAmount,
        appliedCampaign: appliedCampaignSummary,
        amountAfterDirectPromotion,
        availableCustomerServiceBalance,
        benefitBalanceApplied,
        finalPayableAmount,
      },
      activeSnapshot,
    };
  }

  async previewInStayServiceInvoice(
    bookingId: string,
    input: InStayServiceInvoicePreviewInput,
    actor: { id: string; role: string },
  ): Promise<InStayServiceInvoicePreviewResult> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }
    const em = this.bookingRepo.manager;
    await this.assertActorCanPurchaseServiceForBooking(em, booking, actor);
    await this.assertBookingIsPaidAndActiveForInStayPurchase(em, booking);

    const { preview } = await this.buildServiceInvoiceComputation(em, booking, input);
    return preview;
  }
}
