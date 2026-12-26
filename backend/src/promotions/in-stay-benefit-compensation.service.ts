import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import { BookingRoom } from '../bookings/entities/booking-room.entity';
import {
  BookingOrderTicket,
  OrderTicketStatus,
} from '../bookings/entities/booking-order-ticket.entity';
import { Room } from '../rooms/entities/room.entity';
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
import { assertBookingOperator } from '../bookings/services/booking-operation-policy';
import {
  BenefitKind,
  PromotionCampaign,
  PromotionCampaignStatus,
} from './entities/promotion-campaign.entity';
import { BookingPriceQuote } from './entities/booking-price-quote.entity';
import {
  BenefitAccountStatus,
  BookingBenefitAccount,
} from './entities/booking-benefit-account.entity';
import {
  BenefitLedgerEntryType,
  BookingBenefitLedger,
} from './entities/booking-benefit-ledger.entity';
import {
  enumerateStayNights,
  hasCampaignBenefitPeriodStarted,
  hasCampaignEnded,
  toLocalHotelDate,
} from './promotion-engine';
import {
  classifyServiceForPromotion,
  PromotionCatalogServiceCandidate,
} from './paid-service-promotion-policy';
import {
  calculatePostPaymentRoomNightCompensation,
  isStrictlyRoomNightRentalCampaign,
  PostPaymentRoomNightSupportLine,
  RentedRoomCompensationUnit,
} from './post-payment-room-night-compensation.calculator';
import {
  calculatePostPaymentPaidServiceCompensation,
  isStrictlyPaidServiceCampaign,
  PaidServiceUsageRecordForCompensation,
  PostPaymentPaidServiceSupportLine,
  RentedRoomServiceCatalogMapEntry,
} from './post-payment-paid-service-compensation.calculator';
import { assignServedPortions, ServiceServedEvent } from './paid-service-served-portions';

export const IN_STAY_BALANCE_COMPENSATION_SOURCE = 'IN_STAY_BALANCE_COMPENSATION';

export interface InStayCompensatedItemDetail {
  accountId: string;
  campaignId: string;
  campaignCode: string;
  campaignName: string;
  compensationType: 'ROOM_RENTAL' | 'PAID_ROOM_SERVICE';
  targetId: string;
  targetName: string;
  compensatedAmount: number;
  note: string;
}

export interface InStayBalanceCompensationResult {
  bookingId: string;
  hotelId: string;
  userId: string | null;
  eligible: boolean;
  skipReason: string | null;
  totalCompensatedAmount: number;
  grantedAccounts: BookingBenefitAccount[];
  items: InStayCompensatedItemDetail[];
}

export interface HotelInStayBalanceCompensationBatchResult {
  hotelId: string;
  evaluatedInStayBookings: number;
  compensatedBookingsCount: number;
  totalCompensatedAmount: number;
  grantedAccountsCount: number;
  results: InStayBalanceCompensationResult[];
}

export interface CustomerPromotionBalanceSummary {
  userId: string;
  currency: 'VND';
  totalAvailableBalance: number;
  totalInStayCompensatedGranted: number;
  totalInStayCompensatedAvailable: number;
  totalRedeemedAmount: number;
  totalRefundedAmount: number;
  activeAccountsCount: number;
  accounts: Array<{
    accountId: string;
    bookingId: string;
    bookingCode: string;
    hotelId: string;
    campaignId: string | null;
    benefitKind: string;
    sourceType: string;
    status: string;
    grantedAmount: number;
    redeemedAmount: number;
    refundedAmount: number;
    availableAmount: number;
    note: string | null;
    createdAt: Date;
  }>;
}

export interface CreditedPostPaymentSupportSummaryItem {
  accountId: string;
  campaignId: string | null;
  flowKind: 'ROOM_NIGHT_RENTAL' | 'PAID_ROOM_SERVICE';
  grantedAmount: number;
  availableAmount: number;
  note: string | null;
}

export interface PostPaymentSupportBookingPreview {
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  bookingStatus: string;
  isPaidBeforePromo: boolean;
  invoiceImmutable: true;
  originalInvoicePaidAmount: number;
  rentedRoomsSummary: Array<{
    roomTypeId: string;
    roomTypeName: string;
    quantity: number;
    baseRatePerNight: number;
  }>;
  creditedSupportItems: CreditedPostPaymentSupportSummaryItem[];
  roomNightSupportLines: PostPaymentRoomNightSupportLine[];
  paidServiceSupportLines: PostPaymentPaidServiceSupportLine[];
  alreadyCreditedSupportAmount: number;
  additionalCalculatedSupportAmount: number;
  totalSupplementarySupportAmount: number;
  supportState:
    | 'CREDITED_TO_CUSTOMER_BALANCE'
    | 'CALCULATED_PENDING_CHECKIN'
    | 'NOT_PAID'
    | 'NO_POST_PAYMENT_PROMO_APPLICABLE';
}

export interface PostPaymentSupportCampaignPreview {
  campaignId: string;
  campaignCode: string;
  campaignName: string;
  hotelId: string;
  status: string;
  stayStartDate: string;
  stayEndExclusiveDate: string;
  discountTargetCategory: 'ROOM_NIGHT_RENTAL' | 'PAID_ROOM_SERVICE';
  discountType: string;
  discountValue: number;
  targetedRoomIds: string[] | null;
  targetedServiceIds: string[] | null;
  invoiceImmutable: true;
  eligiblePaidBookingsCount: number;
  totalAlreadyCreditedAmount: number;
  totalPendingCheckInSupportAmount: number;
  totalCampaignSupplementarySupportAmount: number;
  bookings: Array<{
    bookingId: string;
    bookingCode: string;
    bookingStatus: string;
    originalInvoicePaidAmount: number;
    alreadyCreditedSupportAmount: number;
    additionalCalculatedSupportAmount: number;
    totalBookingSupportAmount: number;
    supportState: PostPaymentSupportBookingPreview['supportState'];
    roomNightSupportLines: PostPaymentRoomNightSupportLine[];
    paidServiceSupportLines: PostPaymentPaidServiceSupportLine[];
  }>;
}

/** Cột người thực hiện chỉ chứa mã người dùng; lượt chạy tự động của hệ thống để trống. */
function resolveStaffActorId(actor?: { id: string; role: string }): string | null {
  return actor && actor.role !== 'SYSTEM' ? actor.id : null;
}

interface PrebookedFulfillment {
  snapshotId: string;
  serviceRequestId: string | null;
  servedAt: Date;
}

/** Phiếu do lễ tân tạo khi bấm "Sẵn sàng phục vụ" cho suất khách đã mua lúc đặt phòng. */
function isPrebookedServiceRequest(sr: ServiceRequest): boolean {
  return String(sr.note || '').startsWith('[Dịch vụ trả phí mua kèm lúc đặt phòng');
}

/** Phiếu sinh từ hóa đơn dịch vụ mua thêm trong kỳ ở (đã thanh toán VNPay). */
function isInStayInvoiceRequest(sr: ServiceRequest): boolean {
  return String(sr.note || '').startsWith('[Hóa đơn DV');
}

function isServedRequest(sr: ServiceRequest): boolean {
  return (
    sr.status === ServiceRequestStatus.COMPLETED || sr.status === ServiceRequestStatus.CONFIRMED
  );
}

function resolveRequestServedAt(sr: ServiceRequest): Date {
  return new Date(
    sr.completedAt || sr.confirmedAt || sr.scheduledAt || sr.createdAt || Date.now(),
  );
}

/** Số suất trong phiếu lấy từ quyền lợi có sẵn trên vé (miễn phí hoặc đã trả tiền lúc đặt phòng). */
function countEntitledUnitsInRequest(sr: ServiceRequest, quantity: number): number {
  const noted = /\[Sử dụng (\d+) .*?quyền lợi đã có trên vé\]/.exec(String(sr.note || ''));
  if (noted) return Math.min(quantity, Number(noted[1]));
  const unitPrice = Math.round(Number(sr.unitPrice || 0));
  if (unitPrice <= 0) return quantity;
  if (sr.originalPriceSnapshot === null || sr.originalPriceSnapshot === undefined) return 0;
  const payable = Math.round(Number(sr.originalPriceSnapshot) / unitPrice);
  return Math.max(0, quantity - payable);
}

@Injectable()
export class InStayPromotionBalanceCompensationService {
  private readonly logger = new Logger(InStayPromotionBalanceCompensationService.name);

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(BookingRoom)
    private readonly bookingRoomRepo: Repository<BookingRoom>,
    @InjectRepository(Room)
    private readonly roomRepo: Repository<Room>,
    @InjectRepository(PromotionCampaign)
    private readonly campaignRepo: Repository<PromotionCampaign>,
    @InjectRepository(BookingPriceQuote)
    private readonly quoteRepo: Repository<BookingPriceQuote>,
    @InjectRepository(BookingBenefitAccount)
    private readonly accountRepo: Repository<BookingBenefitAccount>,
    @InjectRepository(BookingBenefitLedger)
    private readonly ledgerRepo: Repository<BookingBenefitLedger>,
    @InjectRepository(PaymentTransaction)
    private readonly paymentRepo: Repository<PaymentTransaction>,
    @InjectRepository(ServiceRequest)
    private readonly serviceRequestRepo: Repository<ServiceRequest>,
    private readonly staffAvailabilityService: StaffAvailabilityService,
    private readonly dataSource: DataSource,
  ) {}

  private async assertActorCanEvaluateBooking(
    booking: Booking,
    actor?: { id: string; role: string },
  ): Promise<void> {
    if (!actor || actor.role === 'ADMIN' || actor.role === 'SYSTEM') return;
    if (actor.role === 'CUSTOMER') {
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException(
          'Bạn không có quyền đồng bộ số dư ưu đãi cho đơn đặt phòng của khách hàng khác.',
        );
      }
      return;
    }
    const isMgr = await this.staffAvailabilityService.isManagerAtHotel(
      actor.id,
      String(booking.hotelId),
    );
    if (isMgr) return;

    // Cho phép Nhân viên lễ tân phụ trách / hỗ trợ hợp lệ tại khách sạn xử lý xét bù ưu đãi trên đơn
    if (actor.role === 'EMPLOYEE' && typeof this.bookingRepo.manager?.query === 'function') {
      const staffRows = (await this.bookingRepo.manager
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
    await assertBookingOperator(this.bookingRepo.manager, booking, actor);
  }

  private async assertActorCanReadBookingSupportPreview(
    booking: Booking,
    actor?: { id: string; role: string },
  ): Promise<void> {
    if (!actor || actor.role === 'ADMIN' || actor.role === 'SYSTEM') return;
    if (actor.role === 'CUSTOMER') {
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException(
          'Bạn không có quyền xem bảng tính hỗ trợ ưu đãi của đơn đặt phòng khác.',
        );
      }
      return;
    }
    const isMgr = await this.staffAvailabilityService.isManagerAtHotel(
      actor.id,
      String(booking.hotelId),
    );
    if (isMgr) return;
    await assertBookingOperator(this.bookingRepo.manager, booking, actor);
  }

  async compensateInStayBookingsForHotel(
    hotelId: string,
    actor?: { id: string; role: string },
    campaignIdFilter?: string,
  ): Promise<HotelInStayBalanceCompensationBatchResult> {
    if (actor && actor.role !== 'ADMIN' && actor.role !== 'SYSTEM') {
      const isMgr = await this.staffAvailabilityService.isManagerAtHotel(
        actor.id,
        String(hotelId),
      );
      if (!isMgr) {
        throw new ForbiddenException(
          'Chỉ Quản lý khách sạn hoặc Quản trị viên mới được quét bù số dư khuyến mãi toàn khách sạn.',
        );
      }
    }

    const checkedInBookings = await this.bookingRepo.find({
      where: {
        hotelId: String(hotelId),
        status: BookingStatus.CHECKED_IN,
      },
      order: { id: 'ASC' },
    });

    const results: InStayBalanceCompensationResult[] = [];
    let compensatedBookingsCount = 0;
    let totalCompensatedAmount = 0;
    let grantedAccountsCount = 0;

    for (const b of checkedInBookings) {
      const res = await this.compensateInStayBooking(
        String(b.id),
        actor || { id: 'SYSTEM_IN_STAY_SCAN', role: 'SYSTEM' },
        campaignIdFilter,
      );
      results.push(res);
      if (res.totalCompensatedAmount > 0) {
        compensatedBookingsCount += 1;
        totalCompensatedAmount += res.totalCompensatedAmount;
        grantedAccountsCount += res.grantedAccounts.length;
      }
    }

    return {
      hotelId: String(hotelId),
      evaluatedInStayBookings: checkedInBookings.length,
      compensatedBookingsCount,
      totalCompensatedAmount,
      grantedAccountsCount,
      results,
    };
  }

  /**
   * Quét định kỳ: chương trình bật sẵn vừa tới ngày bắt đầu, hoặc khách vừa nhận phòng giữa đợt,
   * thì tiền bù được cộng vào ví mà không cần ai bấm nút. Chạy lại nhiều lần không cộng trùng.
   */
  async compensateGuestsOfRunningCampaigns(now: Date = new Date()): Promise<{
    evaluatedBookings: number;
    totalCompensatedAmount: number;
  }> {
    const activeCampaigns = await this.campaignRepo.find({
      where: { status: PromotionCampaignStatus.ACTIVE },
    });
    const hotelIds = [
      ...new Set(
        activeCampaigns
          .filter(
            (c) =>
              c.existingBookingsEligible !== false &&
              hasCampaignBenefitPeriodStarted(c, now) &&
              !hasCampaignEnded(c, now),
          )
          .map((c) => String(c.hotelId)),
      ),
    ];
    if (hotelIds.length === 0) return { evaluatedBookings: 0, totalCompensatedAmount: 0 };

    const guests = await this.bookingRepo.find({
      where: { hotelId: In(hotelIds), status: BookingStatus.CHECKED_IN },
      select: { id: true },
      order: { id: 'ASC' },
    });
    let totalCompensatedAmount = 0;
    for (const { id } of guests) {
      try {
        const result = await this.compensateInStayBooking(String(id), {
          id: 'SYSTEM_IN_STAY_SCAN',
          role: 'SYSTEM',
        });
        totalCompensatedAmount += result.totalCompensatedAmount;
      } catch (err) {
        this.logger.error(
          `Chưa cộng được tiền bù cho đơn #${id}, lượt quét sau thử lại: ${(err as Error).message}`,
        );
      }
    }
    return { evaluatedBookings: guests.length, totalCompensatedAmount };
  }

  /**
   * Ghi nhận cấp bù tiền hỗ trợ bổ sung vào số dư khách hàng (giữ nguyên 100% hóa đơn gốc đã thanh toán).
   * Hai luồng tính toán được tách riêng hoàn toàn:
   * - `compensateInStayRoomRentalCampaigns` -> gọi `calculatePostPaymentRoomNightCompensation`
   * - `compensateInStayPaidServiceCampaigns` -> gọi `calculatePostPaymentPaidServiceCompensation`
   */
  async compensateInStayBooking(
    bookingId: string,
    actor?: { id: string; role: string },
    campaignIdFilter?: string,
  ): Promise<InStayBalanceCompensationResult> {
    return await this.dataSource.transaction(async (em) => {
      const booking = await em.findOne(Booking, {
        where: { id: String(bookingId) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!booking) {
        throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
      }

      await this.assertActorCanEvaluateBooking(booking, actor);

      if (booking.status !== BookingStatus.CHECKED_IN) {
        return {
          bookingId: String(booking.id),
          hotelId: String(booking.hotelId),
          userId: booking.userId ? String(booking.userId) : null,
          eligible: false,
          skipReason: 'GUEST_NOT_IN_STAY_CHECKED_IN',
          totalCompensatedAmount: 0,
          grantedAccounts: [],
          items: [],
        };
      }

      const paidTransactions = await em.find(PaymentTransaction, {
        where: {
          bookingId: String(booking.id),
          status: PaymentTransactionStatus.PAID,
        },
        order: { id: 'ASC' },
      });

      if (!paidTransactions || paidTransactions.length === 0) {
        return {
          bookingId: String(booking.id),
          hotelId: String(booking.hotelId),
          userId: booking.userId ? String(booking.userId) : null,
          eligible: false,
          skipReason: 'BOOKING_NOT_PAID',
          totalCompensatedAmount: 0,
          grantedAccounts: [],
          items: [],
        };
      }

      const primaryPaidTx = paidTransactions[0];
      const bookingPaidAt: Date | null =
        primaryPaidTx.paidAt || primaryPaidTx.createdAt || booking.createdAt || null;

      const allActiveCampaigns = await em.find(PromotionCampaign, {
        where: {
          hotelId: String(booking.hotelId),
          status: PromotionCampaignStatus.ACTIVE,
        },
      });

      const candidateCampaigns = allActiveCampaigns.filter((c) => {
        if (c.existingBookingsEligible === false) return false;
        if (campaignIdFilter && String(c.id) !== String(campaignIdFilter)) return false;
        return true;
      });

      if (candidateCampaigns.length === 0) {
        return {
          bookingId: String(booking.id),
          hotelId: String(booking.hotelId),
          userId: booking.userId ? String(booking.userId) : null,
          eligible: true,
          skipReason: 'NO_ACTIVE_CAMPAIGNS',
          totalCompensatedAmount: 0,
          grantedAccounts: [],
          items: [],
        };
      }

      const hotelTz = candidateCampaigns[0]?.hotelTimezone || 'Asia/Ho_Chi_Minh';
      const checkInLocalDate = toLocalHotelDate(booking.checkInAt, hotelTz);
      const checkOutLocalDate = toLocalHotelDate(booking.checkOutAt, hotelTz);
      const stayNights = enumerateStayNights(checkInLocalDate, checkOutLocalDate);

      const { rentedUnits, activeTickets } = await this.loadActiveRentedRoomUnits(
        em,
        booking,
        stayNights.length,
      );

      if (rentedUnits.length === 0) {
        return {
          bookingId: String(booking.id),
          hotelId: String(booking.hotelId),
          userId: booking.userId ? String(booking.userId) : null,
          eligible: false,
          skipReason: 'NO_ACTIVE_RENTED_ROOMS',
          totalCompensatedAmount: 0,
          grantedAccounts: [],
          items: [],
        };
      }

      const confirmedQuotes = await em.find(BookingPriceQuote, {
        where: { bookingId: String(booking.id), status: 'CONFIRMED' },
      });
      const priorGrantLedgers = await em.find(BookingBenefitLedger, {
        where: {
          bookingId: String(booking.id),
          entryType: BenefitLedgerEntryType.GRANT,
        },
      });
      const existingAccounts = await this.loadExistingBookingAccounts(em, String(booking.id));
      const alreadyGrantedDedupeKeys = new Set(
        existingAccounts.map((a) => String(a.dedupeKey || '')).filter(Boolean),
      );


      const grantedAccounts: BookingBenefitAccount[] = [];
      const items: InStayCompensatedItemDetail[] = [];

      // LUỒNG 1 (TÁCH RIÊNG 100%): Xét bù chương trình giảm giá TIỀN PHÒNG MỖI ĐÊM theo loại phòng đang thuê
      const roomRentalCampaigns = candidateCampaigns.filter((c) =>
        isStrictlyRoomNightRentalCampaign(c),
      );
      if (roomRentalCampaigns.length > 0) {
        const roomRes = await this.compensateInStayRoomRentalCampaigns({
          em,
          booking,
          bookingPaidAt,
          stayNights,
          rentedUnits,
          campaigns: roomRentalCampaigns,
          confirmedQuotes,
          priorGrantLedgers,
          alreadyGrantedDedupeKeys,
          actor,
        });
        grantedAccounts.push(...roomRes.grantedAccounts);
        items.push(...roomRes.items);
      }

      // LUỒNG 2 (TÁCH RIÊNG 100%): Xét bù chương trình giảm giá DỊCH VỤ TRẢ PHÍ đang có trong chính loại phòng đang thuê
      const paidServiceCampaigns = candidateCampaigns.filter((c) =>
        isStrictlyPaidServiceCampaign(c),
      );
      if (paidServiceCampaigns.length > 0) {
        const svcRes = await this.compensateInStayPaidServiceCampaigns({
          em,
          booking,
          bookingPaidAt,
          stayNights,
          rentedUnits,
          activeTickets,
          campaigns: paidServiceCampaigns,
          priorGrantLedgers,
          alreadyGrantedDedupeKeys,
          actor,
        });
        grantedAccounts.push(...svcRes.grantedAccounts);
        items.push(...svcRes.items);
      }

      const totalCompensatedAmount = items.reduce(
        (sum, item) => sum + item.compensatedAmount,
        0,
      );

      return {
        bookingId: String(booking.id),
        hotelId: String(booking.hotelId),
        userId: booking.userId ? String(booking.userId) : null,
        eligible: true,
        skipReason: null,
        totalCompensatedAmount,
        grantedAccounts,
        items,
      };
    });
  }

  /**
   * Bảng tính xem xét chi tiết chi phí bổ trợ / hỗ trợ lại cho khách hàng sau khi đã thanh toán trước
   * (Giữ nguyên hóa đơn gốc không trừ hóa đơn; tách rạch ròi Luồng 1 Tiền phòng mỗi đêm vs Luồng 2 Dịch vụ trả phí thuộc phòng đang thuê).
   */
  async previewPostPaymentSupportForBooking(
    bookingId: string,
    actor?: { id: string; role: string },
    campaignIdFilter?: string,
  ): Promise<PostPaymentSupportBookingPreview> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }
    await this.assertActorCanReadBookingSupportPreview(booking, actor);

    const em = this.bookingRepo.manager;
    let paidTransactions: PaymentTransaction[] = [];
    try {
      paidTransactions =
        (await em.find(PaymentTransaction, {
          where: {
            bookingId: String(booking.id),
            status: PaymentTransactionStatus.PAID,
          },
          order: { id: 'ASC' },
        })) || [];
    } catch {
      paidTransactions = [];
    }

    const totalPaidTxAmount = paidTransactions.reduce(
      (s, tx) => s + Math.max(0, Math.round(Number(tx.amount || 0))),
      0,
    );
    const originalInvoicePaidAmount =
      totalPaidTxAmount > 0
        ? totalPaidTxAmount
        : Math.max(0, Math.round(Number(booking.estimatedTotal || 0)));

    const existingAccounts = await this.loadExistingBookingAccounts(em, String(booking.id));
    const creditedSupportItems: CreditedPostPaymentSupportSummaryItem[] = existingAccounts
      .filter(
        (a) =>
          a.sourceType === IN_STAY_BALANCE_COMPENSATION_SOURCE &&
          (!campaignIdFilter || String(a.campaignId) === String(campaignIdFilter)),
      )
      .map((a) => ({
        accountId: String(a.id),
        campaignId: a.campaignId ? String(a.campaignId) : null,
        flowKind:
          a.benefitKind === BenefitKind.SERVICE_BENEFIT_CREDIT
            ? 'PAID_ROOM_SERVICE'
            : 'ROOM_NIGHT_RENTAL',
        grantedAmount: Math.max(0, Math.round(Number(a.grantedAmount || 0))),
        availableAmount: Math.max(0, Math.round(Number(a.availableAmount || 0))),
        note: a.note,
      }));

    const alreadyCreditedSupportAmount = creditedSupportItems.reduce(
      (s, i) => s + i.grantedAmount,
      0,
    );

    const checkInLocalDate = toLocalHotelDate(booking.checkInAt, 'Asia/Ho_Chi_Minh');
    const checkOutLocalDate = toLocalHotelDate(booking.checkOutAt, 'Asia/Ho_Chi_Minh');
    const stayNights = enumerateStayNights(checkInLocalDate, checkOutLocalDate);
    const { rentedUnits, activeTickets } = await this.loadActiveRentedRoomUnits(
      em,
      booking,
      stayNights.length,
    );

    const rentedRoomsSummary = rentedUnits.map((u) => ({
      roomTypeId: u.roomTypeId,
      roomTypeName: u.roomTypeName,
      quantity: u.quantity,
      baseRatePerNight: u.baseRatePerNight,
    }));

    const disqualifiedStatuses = new Set<string>([
      BookingStatus.PAYMENT_PENDING,
      BookingStatus.PAYMENT_FAILED,
      BookingStatus.PAYMENT_EXPIRED,
      BookingStatus.CANCELLED,
      BookingStatus.REJECTED,
      BookingStatus.CLOSED_NO_SHOW,
    ]);

    if (
      paidTransactions.length === 0 ||
      disqualifiedStatuses.has(String(booking.status))
    ) {
      return {
        bookingId: String(booking.id),
        bookingCode: booking.bookingCode,
        hotelId: String(booking.hotelId),
        bookingStatus: String(booking.status),
        isPaidBeforePromo: false,
        invoiceImmutable: true,
        originalInvoicePaidAmount,
        rentedRoomsSummary,
        creditedSupportItems,
        roomNightSupportLines: [],
        paidServiceSupportLines: [],
        alreadyCreditedSupportAmount,
        additionalCalculatedSupportAmount: 0,
        totalSupplementarySupportAmount: alreadyCreditedSupportAmount,
        supportState: 'NOT_PAID',
      };
    }

    const bookingPaidAt =
      paidTransactions[0]?.paidAt ||
      paidTransactions[0]?.createdAt ||
      booking.createdAt ||
      null;

    const allActiveCampaigns = await this.campaignRepo.find({
      where: {
        hotelId: String(booking.hotelId),
        status: PromotionCampaignStatus.ACTIVE,
      },
    });
    const candidateCampaigns = (allActiveCampaigns || []).filter((c) => {
      if (c.existingBookingsEligible === false) return false;
      if (campaignIdFilter && String(c.id) !== String(campaignIdFilter)) return false;
      return true;
    });

    const confirmedQuotes = await this.safeFindConfirmedQuotes(em, String(booking.id));
    const priorGrantLedgers = await this.safeFindPriorGrantLedgers(em, String(booking.id));
    const alreadyGrantedDedupeKeys = new Set(
      existingAccounts.map((a) => String(a.dedupeKey || '')).filter(Boolean),
    );

    const {
      checkoutDiscountByRoomTypeNight,
      checkoutCampaignsAppliedOnRoom,
      priorGrantedByUnitNight,
      priorGrantedByRoomTypeNight,
    } = this.buildRoomNightPriorDiscounts(confirmedQuotes, priorGrantLedgers);

    const roomNightSupportLines: PostPaymentRoomNightSupportLine[] = [];
    for (const camp of candidateCampaigns.filter((c) =>
      isStrictlyRoomNightRentalCampaign(c),
    )) {
      const calc = calculatePostPaymentRoomNightCompensation({
        campaign: camp,
        bookingPaidAt,
        hasConfirmedCheckoutQuotes: confirmedQuotes.length > 0,
        stayNights,
        rentedUnits,
        checkoutCampaignsAppliedOnRoom,
        checkoutDiscountByRoomTypeNight,
        priorGrantedByUnitNight,
        priorGrantedByRoomTypeNight,
        alreadyGrantedDedupeKeys,
        bookingId: String(booking.id),
      });
      roomNightSupportLines.push(...calc.lines);
    }

    const paidServiceSupportLines: PostPaymentPaidServiceSupportLine[] = [];
    const paidSvcCamps = candidateCampaigns.filter((c) =>
      isStrictlyPaidServiceCampaign(c),
    );
    if (paidSvcCamps.length > 0) {
      const rentedRoomTypeIds = new Set(rentedUnits.map((u) => String(u.roomTypeId)));
      const rentedRoomCatalogs = await this.loadRentedRoomServiceCatalogs(
        em,
        String(booking.hotelId),
        rentedUnits,
      );
      const usedPaidServices = await this.collectActualUsedPaidServices({
        em,
        booking,
        bookingPaidAt,
        activeTickets,
        rentedUnits,
      });
      const priorGrantedByUsageKey = this.buildPriorServiceGrantsMap(priorGrantLedgers);

      for (const camp of paidSvcCamps) {
        const calc = calculatePostPaymentPaidServiceCompensation({
          campaign: camp,
          bookingId: String(booking.id),
          stayNights,
          rentedRoomTypeIds,
          rentedRoomCatalogs,
          usedPaidServices,
          priorGrantedByUsageKey,
          alreadyGrantedDedupeKeys,
        });
        paidServiceSupportLines.push(...calc.lines);
      }
    }

    const additionalCalculatedSupportAmount =
      roomNightSupportLines.reduce((s, l) => s + l.supplementarySupportAmount, 0) +
      paidServiceSupportLines.reduce((s, l) => s + l.supplementarySupportAmount, 0);

    const totalSupplementarySupportAmount =
      alreadyCreditedSupportAmount + additionalCalculatedSupportAmount;

    const supportState: PostPaymentSupportBookingPreview['supportState'] =
      totalSupplementarySupportAmount <= 0
        ? 'NO_POST_PAYMENT_PROMO_APPLICABLE'
        : booking.status === BookingStatus.CHECKED_IN || alreadyCreditedSupportAmount > 0
          ? 'CREDITED_TO_CUSTOMER_BALANCE'
          : 'CALCULATED_PENDING_CHECKIN';

    return {
      bookingId: String(booking.id),
      bookingCode: booking.bookingCode,
      hotelId: String(booking.hotelId),
      bookingStatus: String(booking.status),
      isPaidBeforePromo: true,
      invoiceImmutable: true,
      originalInvoicePaidAmount,
      rentedRoomsSummary,
      creditedSupportItems,
      roomNightSupportLines,
      paidServiceSupportLines,
      alreadyCreditedSupportAmount,
      additionalCalculatedSupportAmount,
      totalSupplementarySupportAmount,
      supportState,
    };
  }

  /**
   * Bảng tổng hợp xét bù hậu thanh toán cho 1 chương trình giảm giá cụ thể:
   * - Xác định rõ chương trình đang giảm giá cho cái gì:
   *   (1) `ROOM_NIGHT_RENTAL`: Chỉ giảm giá tiền phòng mỗi đêm theo loại phòng tương ứng
   *   (2) `PAID_ROOM_SERVICE`: Chỉ giảm giá dịch vụ trả phí đang có trong chính loại phòng khách hàng thuê
   * - Quét toàn bộ đơn đã thanh toán trước và tính tổng chi phí bổ trợ / hỗ trợ lại cho từng đơn.
   */
  async previewPostPaymentSupportForCampaign(
    campaignId: string,
    actor?: { id: string; role: string },
  ): Promise<PostPaymentSupportCampaignPreview> {
    const campaign = await this.campaignRepo.findOne({
      where: { id: String(campaignId) },
    });
    if (!campaign) {
      throw new NotFoundException(`Không tìm thấy chương trình giảm giá #${campaignId}`);
    }

    if (actor && actor.role !== 'ADMIN' && actor.role !== 'SYSTEM') {
      const isStaff = await this.staffAvailabilityService.isStaffAtHotel(
        actor.id,
        String(campaign.hotelId),
      );
      if (!isStaff) {
        throw new ForbiddenException(
          'Bạn không thuộc nhân sự khách sạn của chương trình giảm giá này.',
        );
      }
    }

    const discountTargetCategory: 'ROOM_NIGHT_RENTAL' | 'PAID_ROOM_SERVICE' =
      isStrictlyPaidServiceCampaign(campaign)
        ? 'PAID_ROOM_SERVICE'
        : 'ROOM_NIGHT_RENTAL';

    const candidateBookings = await this.bookingRepo.find({
      where: {
        hotelId: String(campaign.hotelId),
        status: In([
          BookingStatus.PENDING,
          BookingStatus.CONFIRMED,
          BookingStatus.CHECKED_IN,
        ]),
      },
      order: { id: 'DESC' },
    });

    const bookingsBreakdowns: PostPaymentSupportCampaignPreview['bookings'] = [];
    let totalAlreadyCreditedAmount = 0;
    let totalPendingCheckInSupportAmount = 0;

    for (const b of candidateBookings) {
      const preview = await this.previewPostPaymentSupportForBooking(
        String(b.id),
        { id: 'SYSTEM_CAMPAIGN_SUPPORT_PREVIEW', role: 'SYSTEM' },
        String(campaign.id),
      );
      if (!preview.isPaidBeforePromo || preview.totalSupplementarySupportAmount <= 0) {
        continue;
      }

      totalAlreadyCreditedAmount += preview.alreadyCreditedSupportAmount;
      totalPendingCheckInSupportAmount += preview.additionalCalculatedSupportAmount;

      bookingsBreakdowns.push({
        bookingId: preview.bookingId,
        bookingCode: preview.bookingCode,
        bookingStatus: preview.bookingStatus,
        originalInvoicePaidAmount: preview.originalInvoicePaidAmount,
        alreadyCreditedSupportAmount: preview.alreadyCreditedSupportAmount,
        additionalCalculatedSupportAmount: preview.additionalCalculatedSupportAmount,
        totalBookingSupportAmount: preview.totalSupplementarySupportAmount,
        supportState: preview.supportState,
        roomNightSupportLines: preview.roomNightSupportLines,
        paidServiceSupportLines: preview.paidServiceSupportLines,
      });
    }

    const targetedRoomIds =
      Array.isArray(campaign.targetRoomIds) && campaign.targetRoomIds.length > 0
        ? campaign.targetRoomIds
        : Array.isArray(campaign.packageConfig?.allocatedRoomIds) &&
            campaign.packageConfig!.allocatedRoomIds!.length > 0
          ? campaign.packageConfig!.allocatedRoomIds!
          : null;

    return {
      campaignId: String(campaign.id),
      campaignCode: campaign.code,
      campaignName: campaign.name,
      hotelId: String(campaign.hotelId),
      status: campaign.status,
      stayStartDate: campaign.stayStartDate,
      stayEndExclusiveDate: campaign.stayEndExclusiveDate,
      discountTargetCategory,
      discountType:
        discountTargetCategory === 'PAID_ROOM_SERVICE'
          ? campaign.packageConfig?.serviceDiscountType || campaign.discountType
          : campaign.discountType,
      discountValue:
        discountTargetCategory === 'PAID_ROOM_SERVICE' &&
        campaign.packageConfig?.serviceDiscountValue !== undefined
          ? Number(campaign.packageConfig.serviceDiscountValue)
          : Number(campaign.discountValue || 0),
      targetedRoomIds,
      targetedServiceIds: campaign.targetServiceIds || null,
      invoiceImmutable: true,
      eligiblePaidBookingsCount: bookingsBreakdowns.length,
      totalAlreadyCreditedAmount,
      totalPendingCheckInSupportAmount,
      totalCampaignSupplementarySupportAmount:
        totalAlreadyCreditedAmount + totalPendingCheckInSupportAmount,
      bookings: bookingsBreakdowns,
    };
  }

  private async loadExistingBookingAccounts(
    em: EntityManager,
    bookingId: string,
  ): Promise<BookingBenefitAccount[]> {
    try {
      const fromRepo = await this.accountRepo.find({
        where: { bookingId: String(bookingId) },
      });
      if (Array.isArray(fromRepo)) return fromRepo;
    } catch {
      // Fallback to em
    }
    try {
      return (
        (await em.find(BookingBenefitAccount, {
          where: { bookingId: String(bookingId) },
        })) || []
      );
    } catch {
      return [];
    }
  }

  private async safeFindConfirmedQuotes(
    em: EntityManager,
    bookingId: string,
  ): Promise<BookingPriceQuote[]> {
    try {
      return (
        (await em.find(BookingPriceQuote, {
          where: { bookingId, status: 'CONFIRMED' },
        })) || []
      );
    } catch {
      return [];
    }
  }

  private async safeFindPriorGrantLedgers(
    em: EntityManager,
    bookingId: string,
  ): Promise<BookingBenefitLedger[]> {
    try {
      return (
        (await em.find(BookingBenefitLedger, {
          where: { bookingId, entryType: BenefitLedgerEntryType.GRANT },
        })) || []
      );
    } catch {
      return [];
    }
  }

  private buildRoomNightPriorDiscounts(
    confirmedQuotes: BookingPriceQuote[],
    priorGrantLedgers: BookingBenefitLedger[],
  ) {
    const checkoutDiscountByRoomTypeNight = new Map<string, number>();
    const checkoutCampaignsAppliedOnRoom = new Set<string>();
    for (const cq of confirmedQuotes) {
      for (const nl of cq.nightlyLines || []) {
        const disc = Math.max(0, Math.round(Number(nl.discountAmount || 0)));
        if (disc > 0) {
          const key = `${nl.roomId}:${nl.nightDate}`;
          checkoutDiscountByRoomTypeNight.set(
            key,
            (checkoutDiscountByRoomTypeNight.get(key) || 0) + disc,
          );
          if (nl.appliedCampaignId) {
            checkoutCampaignsAppliedOnRoom.add(`${nl.roomId}:${nl.appliedCampaignId}`);
          }
        }
      }
    }

    const priorGrantedByUnitNight = new Map<string, number>();
    const priorGrantedByRoomTypeNight = new Map<string, number>();
    for (const gl of priorGrantLedgers) {
      const meta = (gl.metadata || {}) as Record<string, unknown>;
      const rId = meta.roomId ? String(meta.roomId) : null;
      const uKey = meta.unitKey ? String(meta.unitKey) : null;
      const nightsMeta = Array.isArray(meta.discountedNights)
        ? (meta.discountedNights as Array<{ nightDate?: string; discountAmount?: number }>)
        : [];
      for (const nm of nightsMeta) {
        const amt = Math.max(0, Math.round(Number(nm?.discountAmount || 0)));
        if (!nm?.nightDate || amt <= 0) continue;
        if (uKey) {
          const k = `${uKey}:${nm.nightDate}`;
          priorGrantedByUnitNight.set(k, (priorGrantedByUnitNight.get(k) || 0) + amt);
        } else if (rId) {
          const k = `${rId}:${nm.nightDate}`;
          priorGrantedByRoomTypeNight.set(
            k,
            (priorGrantedByRoomTypeNight.get(k) || 0) + amt,
          );
        }
      }
    }

    return {
      checkoutDiscountByRoomTypeNight,
      checkoutCampaignsAppliedOnRoom,
      priorGrantedByUnitNight,
      priorGrantedByRoomTypeNight,
    };
  }

  private buildPriorServiceGrantsMap(
    priorGrantLedgers: BookingBenefitLedger[],
  ): Map<string, number> {
    const map = new Map<string, number>();
    for (const gl of priorGrantLedgers) {
      const meta = (gl.metadata || {}) as Record<string, unknown>;
      if (meta.usageKey && Number(gl.amountDelta || 0) > 0) {
        const uk = String(meta.usageKey);
        map.set(uk, (map.get(uk) || 0) + Math.round(Number(gl.amountDelta)));
      }
    }
    return map;
  }

  public async loadActiveRentedRoomUnits(
    em: EntityManager,
    booking: Booking,
    nightsCount: number,
  ): Promise<{
    rentedUnits: RentedRoomCompensationUnit[];
    activeTickets: BookingOrderTicket[];
  }> {
    let tickets: BookingOrderTicket[] = [];
    try {
      if (typeof em.getRepository === 'function') {
        const ticketRepo = em.getRepository(BookingOrderTicket);
        if (ticketRepo && typeof ticketRepo.find === 'function') {
          tickets =
            (await ticketRepo.find({
              where: { bookingId: String(booking.id) },
              order: { ticketIndex: 'ASC' },
            })) || [];
        }
      }
    } catch {
      tickets = [];
    }

    if (tickets.length > 0) {
      const checkedInTickets = tickets.filter(
        (t) => t.ticketStatus === OrderTicketStatus.CHECKED_IN,
      );
      const effectiveTickets =
        checkedInTickets.length > 0
          ? checkedInTickets
          : tickets.filter(
              (t) =>
                t.ticketStatus !== OrderTicketStatus.CANCELLED &&
                t.ticketStatus !== OrderTicketStatus.PAYMENT_PENDING,
            );

      // Vé cũ chưa ghi tiền phòng thì lấy giá lúc đặt trên hoá đơn, không lấy giá phòng hiện tại
      const bookedPriceByRoomType = new Map<string, number>();
      if (effectiveTickets.some((t) => !(Number(t.roomGrossAmount) > 0))) {
        const booked = await em.find(BookingRoom, { where: { bookingId: String(booking.id) } });
        for (const br of booked || []) {
          bookedPriceByRoomType.set(String(br.roomId), Number(br.pricePerNight || 0));
        }
      }

      const units: RentedRoomCompensationUnit[] = [];
      for (const t of effectiveTickets) {
        const room = await em
          .findOne(Room, { where: { id: String(t.roomTypeId) } })
          .catch(() => null);
        const gross = Math.max(0, Math.round(Number(t.roomGrossAmount || 0)));
        const derivedNightly =
          gross > 0 && nightsCount > 0
            ? Math.round(gross / nightsCount)
            : Math.max(
                0,
                Math.round(
                  bookedPriceByRoomType.get(String(t.roomTypeId)) || Number(room?.pricePerNight || 0),
                ),
              );
        units.push({
          unitKey: `ticket:${t.id}:room:${t.roomTypeId}`,
          ticketId: String(t.id),
          ticketCode: t.ticketCode,
          roomTypeId: String(t.roomTypeId),
          roomTypeName: t.roomTypeName || room?.name || `Hạng phòng #${t.roomTypeId}`,
          quantity: 1,
          baseRatePerNight: derivedNightly,
        });
      }
      return { rentedUnits: units, activeTickets: effectiveTickets };
    }

    let bookingRooms: BookingRoom[] = [];
    try {
      bookingRooms =
        (await em.find(BookingRoom, {
          where: { bookingId: String(booking.id) },
        })) || [];
    } catch {
      bookingRooms = [];
    }

    const units: RentedRoomCompensationUnit[] = [];
    for (const br of bookingRooms) {
      const room = await em
        .findOne(Room, { where: { id: String(br.roomId) } })
        .catch(() => null);
      const qty = Math.max(1, Number(br.quantity || booking.requestedRoomCount || 1));
      const baseRate = Math.max(
        0,
        Math.round(Number(br.pricePerNight || room?.pricePerNight || 0)),
      );
      units.push({
        unitKey: `room:${br.roomId}`,
        ticketId: null,
        ticketCode: null,
        roomTypeId: String(br.roomId),
        roomTypeName: room?.name || `Hạng phòng #${br.roomId}`,
        quantity: qty,
        baseRatePerNight: baseRate,
      });
    }
    return { rentedUnits: units, activeTickets: [] };
  }

  /**
   * Tải danh mục dịch vụ thực tế của CHÍNH CÁC LOẠI PHÒNG mà khách hàng đang thuê
   * để đảm bảo chỉ xét bù cho dịch vụ trả phí đang thực sự có trong loại phòng khách thuê.
   */
  public async loadRentedRoomServiceCatalogs(
    em: EntityManager,
    hotelId: string,
    rentedUnits: RentedRoomCompensationUnit[],
  ): Promise<Map<string, RentedRoomServiceCatalogMapEntry>> {
    const catalogMap = new Map<string, RentedRoomServiceCatalogMapEntry>();
    const uniqueRoomIds = [...new Set(rentedUnits.map((u) => String(u.roomTypeId)))];

    for (const rId of uniqueRoomIds) {
      const unitInfo = rentedUnits.find((u) => String(u.roomTypeId) === rId);
      const roomEntity = await em
        .findOne(Room, { where: { id: rId } })
        .catch(() => null);

      const servicesById = new Map<string, PromotionCatalogServiceCandidate>();
      let hasExplicitCatalog = false;

      const attachedServices = (
        roomEntity as unknown as { services?: Array<Record<string, unknown>> } | null
      )?.services;

      if (Array.isArray(attachedServices) && attachedServices.length > 0) {
        hasExplicitCatalog = true;
        for (const rawSvc of attachedServices) {
          const sid = String(rawSvc.id ?? rawSvc.serviceId ?? '');
          if (!sid) continue;
          servicesById.set(sid, {
            id: sid,
            name: String(rawSvc.name || `Dịch vụ #${sid}`),
            unit: String(rawSvc.unit || 'lần'),
            basePrice: Number(rawSvc.basePrice || 0),
            catalogBasePrice:
              rawSvc.catalogBasePrice !== undefined && rawSvc.catalogBasePrice !== null
                ? Number(rawSvc.catalogBasePrice)
                : undefined,
            customPrice:
              rawSvc.customPrice !== undefined && rawSvc.customPrice !== null
                ? Number(rawSvc.customPrice)
                : null,
            effectiveUnitPrice:
              rawSvc.effectiveUnitPrice !== undefined && rawSvc.effectiveUnitPrice !== null
                ? Number(rawSvc.effectiveUnitPrice)
                : null,
            isComplimentary: Boolean(rawSvc.isComplimentary),
            isCatalogComplimentary:
              rawSvc.isCatalogComplimentary !== undefined
                ? Boolean(rawSvc.isCatalogComplimentary)
                : undefined,
            isGlobalComplimentary: Boolean(rawSvc.isGlobalComplimentary),
            serviceType: rawSvc.serviceType ? String(rawSvc.serviceType) : undefined,
            offerMode: rawSvc.offerMode ? String(rawSvc.offerMode) : undefined,
            includedQuantity:
              rawSvc.includedQuantity !== undefined && rawSvc.includedQuantity !== null
                ? Number(rawSvc.includedQuantity)
                : null,
            quotaCycle: rawSvc.quotaCycle ? String(rawSvc.quotaCycle) : null,
            allowExtraPurchase:
              rawSvc.allowExtraPurchase !== undefined
                ? Boolean(rawSvc.allowExtraPurchase)
                : undefined,
            canPurchase:
              rawSvc.canPurchase !== undefined ? Boolean(rawSvc.canPurchase) : undefined,
          });
        }
      } else if (typeof em.query === 'function') {
        const rows = await em
          .query(
            `SELECT rsa.service_id AS serviceId,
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
                    rs.service_type AS serviceType
             FROM room_service_assignments rsa
             INNER JOIN rooms r ON r.id = rsa.room_id AND r.hotel_id = ?
             INNER JOIN room_services rs ON rs.id = rsa.service_id AND rs.status = 'ACTIVE'
             WHERE rsa.room_id = ?`,
            [hotelId, rId],
          )
          .catch(() => []);

        if (Array.isArray(rows) && rows.length > 0) {
          hasExplicitCatalog = true;
          for (const row of rows as Array<Record<string, unknown>>) {
            const sid = String(row.serviceId || '');
            if (!sid) continue;
            const isGlobal = Boolean(Number(row.isGlobalComplimentary ?? 0));
            const isCatalogFree = isGlobal || Boolean(Number(row.serviceComplimentary ?? 0));
            const catPrice = Math.max(0, Math.round(Number(row.catalogBasePrice || 0)));
            const custPrice =
              row.customPrice !== null &&
              row.customPrice !== undefined &&
              Number(row.customPrice) > 0
                ? Math.round(Number(row.customPrice))
                : null;
            const effPrice = custPrice !== null ? custPrice : catPrice;
            const explicitMode = row.offerMode ? String(row.offerMode) : '';
            if (explicitMode === 'NOT_OFFERED' && !isGlobal) continue;

            const offerMode = isGlobal
              ? 'GLOBAL_INCLUDED'
              : explicitMode ||
                (Boolean(row.assignmentComplimentary)
                  ? !isCatalogFree && effPrice > 0 && Number(row.includedQuantity ?? 0) > 0
                    ? 'INCLUDED_QUOTA'
                    : 'INCLUDED_ALL'
                  : 'PAID_ADDON');

            const hasExplicitAllow =
              row.allowExtraPurchase !== null && row.allowExtraPurchase !== undefined;
            const isIntrinsicPaidCatalogSvc = !isCatalogFree && effPrice > 0;
            const allowExtra =
              offerMode === 'INCLUDED_QUOTA'
                ? isIntrinsicPaidCatalogSvc ||
                  (hasExplicitAllow && Boolean(Number(row.allowExtraPurchase)))
                : offerMode === 'PAID_ADDON' && effPrice > 0;

            servicesById.set(sid, {
              id: sid,
              name: String(row.name || `Dịch vụ #${sid}`),
              unit: String(row.unit || 'lần'),
              basePrice: effPrice,
              catalogBasePrice: catPrice,
              customPrice: custPrice,
              effectiveUnitPrice: allowExtra ? effPrice : null,
              isComplimentary: !allowExtra,
              isCatalogComplimentary: isCatalogFree,
              isGlobalComplimentary: isGlobal,
              serviceType: row.serviceType ? String(row.serviceType) : undefined,
              offerMode,
              includedQuantity:
                row.includedQuantity !== null && row.includedQuantity !== undefined
                  ? Number(row.includedQuantity)
                  : null,
              quotaCycle: row.quotaCycle ? String(row.quotaCycle) : null,
              allowExtraPurchase: allowExtra,
              canPurchase: allowExtra,
            });
          }
        }
      }

      catalogMap.set(rId, {
        roomTypeId: rId,
        roomTypeName: roomEntity?.name || unitInfo?.roomTypeName || `Hạng phòng #${rId}`,
        hasExplicitCatalog,
        servicesById,
      });
    }

    return catalogMap;
  }

  /**
   * LUỒNG 1 (TÁCH RIÊNG 100%): Ghi nhận cấp bù cho các chương trình giảm giá TIỀN PHÒNG MỖI ĐÊM.
   */
  private async compensateInStayRoomRentalCampaigns(params: {
    em: EntityManager;
    booking: Booking;
    bookingPaidAt: Date | null;
    stayNights: string[];
    rentedUnits: RentedRoomCompensationUnit[];
    campaigns: PromotionCampaign[];
    confirmedQuotes: BookingPriceQuote[];
    priorGrantLedgers: BookingBenefitLedger[];
    alreadyGrantedDedupeKeys: Set<string>;
    actor?: { id: string; role: string };
  }): Promise<{
    grantedAccounts: BookingBenefitAccount[];
    items: InStayCompensatedItemDetail[];
  }> {
    const {
      em,
      booking,
      bookingPaidAt,
      stayNights,
      rentedUnits,
      campaigns,
      confirmedQuotes,
      priorGrantLedgers,
      alreadyGrantedDedupeKeys,
      actor,
    } = params;

    const grantedAccounts: BookingBenefitAccount[] = [];
    const items: InStayCompensatedItemDetail[] = [];

    const {
      checkoutDiscountByRoomTypeNight,
      checkoutCampaignsAppliedOnRoom,
      priorGrantedByUnitNight,
      priorGrantedByRoomTypeNight,
    } = this.buildRoomNightPriorDiscounts(confirmedQuotes, priorGrantLedgers);

    for (const rawCamp of campaigns) {
      const camp = await em.findOne(PromotionCampaign, {
        where: { id: rawCamp.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!camp || camp.status !== PromotionCampaignStatus.ACTIVE) continue;

      const calc = calculatePostPaymentRoomNightCompensation({
        campaign: camp,
        bookingPaidAt,
        hasConfirmedCheckoutQuotes: confirmedQuotes.length > 0,
        stayNights,
        rentedUnits,
        checkoutCampaignsAppliedOnRoom,
        checkoutDiscountByRoomTypeNight,
        priorGrantedByUnitNight,
        priorGrantedByRoomTypeNight,
        alreadyGrantedDedupeKeys,
        bookingId: String(booking.id),
      });

      for (const line of calc.lines) {
        const dedupeKey = `instay_bal:booking:${booking.id}:${line.unitKey}:camp:${camp.id}:v:${camp.version}`;
        const existingAcc = await em.findOne(BookingBenefitAccount, {
          where: { dedupeKey },
        });
        if (existingAcc) continue;

        const ticketTag = line.ticketCode ? ` (${line.ticketCode})` : '';
        const noteText = `Bù ưu đãi tiền phòng mỗi đêm (${line.roomTypeName}${ticketTag}, ${line.overlappingNightsCount} đêm) từ CT "${camp.name}" (${camp.code}) — giữ nguyên hóa đơn gốc, cộng vào số dư khách hàng`;

        const savedAcc = await em.save(
          BookingBenefitAccount,
          em.create(BookingBenefitAccount, {
            bookingId: String(booking.id),
            hotelId: String(booking.hotelId),
            campaignId: String(camp.id),
            benefitKind: camp.benefitKind || BenefitKind.ROOM_PRICE_ADJUSTMENT,
            sourceType: IN_STAY_BALANCE_COMPENSATION_SOURCE,
            status: BenefitAccountStatus.APPROVED,
            currency: 'VND',
            grantedAmount: line.supplementarySupportAmount,
            redeemedAmount: 0,
            reversedAmount: 0,
            refundedAmount: 0,
            availableAmount: line.supplementarySupportAmount,
            grantedQuota: 0,
            usedQuota: 0,
            availableQuota: 0,
            allowedServiceIds: null,
            customerAcceptedCredit: true,
            expiresAt: null,
            dedupeKey,
            approvedBy: resolveStaffActorId(actor) || camp.approvedBy || null,
            approvedAt: new Date(),
            note: noteText.slice(0, 250),
            version: 1,
          }),
        );

        await em.save(
          BookingBenefitLedger,
          em.create(BookingBenefitLedger, {
            accountId: savedAcc.id,
            bookingId: String(booking.id),
            hotelId: String(booking.hotelId),
            campaignId: String(camp.id),
            entryType: BenefitLedgerEntryType.GRANT,
            amountDelta: line.supplementarySupportAmount,
            balanceAfter: line.supplementarySupportAmount,
            quotaDelta: 0,
            quotaAfter: 0,
            performedBy: resolveStaffActorId(actor),
            idempotencyKey: `grant:${dedupeKey}`,
            reason: `Hỗ trợ bù tiền phòng mỗi đêm ${line.roomTypeName} (+${line.supplementarySupportAmount.toLocaleString('vi-VN')}đ cho ${line.overlappingNightsCount} đêm trùng đợt ${camp.code})`,
            metadata: {
              compensationKind: 'IN_STAY_ROOM_RENTAL',
              unitKey: line.unitKey,
              ticketId: line.ticketId,
              roomId: line.roomTypeId,
              roomName: line.roomTypeName,
              discountedNights: line.overlappingNights.map((n) => ({
                nightDate: n.nightDate,
                discountAmount: n.supplementarySupportAmount,
              })),
            },
          }),
        );

        alreadyGrantedDedupeKeys.add(dedupeKey);
        for (const nd of line.overlappingNights) {
          const k = `${line.unitKey}:${nd.nightDate}`;
          priorGrantedByUnitNight.set(
            k,
            (priorGrantedByUnitNight.get(k) || 0) + nd.supplementarySupportAmount,
          );
        }

        camp.budgetReserved =
          Number(camp.budgetReserved || 0) + line.supplementarySupportAmount;
        camp.redemptionsCount = Number(camp.redemptionsCount || 0) + 1;
        await em.save(PromotionCampaign, camp);

        grantedAccounts.push(savedAcc);
        items.push({
          accountId: String(savedAcc.id),
          campaignId: String(camp.id),
          campaignCode: camp.code,
          campaignName: camp.name,
          compensationType: 'ROOM_RENTAL',
          targetId: line.roomTypeId,
          targetName: `${line.roomTypeName}${ticketTag}`,
          compensatedAmount: line.supplementarySupportAmount,
          note: noteText,
        });
      }
    }

    return { grantedAccounts, items };
  }

  /**
   * LUỒNG 2 (TÁCH RIÊNG 100%): Ghi nhận cấp bù cho các chương trình giảm giá DỊCH VỤ TRẢ PHÍ
   * thuộc chính loại phòng mà khách hàng đang thuê.
   */
  private async compensateInStayPaidServiceCampaigns(params: {
    em: EntityManager;
    booking: Booking;
    bookingPaidAt: Date | null;
    stayNights: string[];
    rentedUnits: RentedRoomCompensationUnit[];
    activeTickets: BookingOrderTicket[];
    campaigns: PromotionCampaign[];
    priorGrantLedgers: BookingBenefitLedger[];
    alreadyGrantedDedupeKeys: Set<string>;
    actor?: { id: string; role: string };
  }): Promise<{
    grantedAccounts: BookingBenefitAccount[];
    items: InStayCompensatedItemDetail[];
  }> {
    const {
      em,
      booking,
      bookingPaidAt,
      stayNights,
      rentedUnits,
      activeTickets,
      campaigns,
      priorGrantLedgers,
      alreadyGrantedDedupeKeys,
      actor,
    } = params;

    const grantedAccounts: BookingBenefitAccount[] = [];
    const items: InStayCompensatedItemDetail[] = [];

    const rentedRoomTypeIds = new Set(rentedUnits.map((u) => String(u.roomTypeId)));
    const rentedRoomCatalogs = await this.loadRentedRoomServiceCatalogs(
      em,
      String(booking.hotelId),
      rentedUnits,
    );
    const usedPaidServices = await this.collectActualUsedPaidServices({
      em,
      booking,
      bookingPaidAt,
      activeTickets,
      rentedUnits,
    });

    if (usedPaidServices.length === 0) {
      return { grantedAccounts: [], items: [] };
    }

    const priorGrantedByUsageKey = this.buildPriorServiceGrantsMap(priorGrantLedgers);

    for (const rawCamp of campaigns) {
      const camp = await em.findOne(PromotionCampaign, {
        where: { id: rawCamp.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!camp || camp.status !== PromotionCampaignStatus.ACTIVE) continue;

      const calc = calculatePostPaymentPaidServiceCompensation({
        campaign: camp,
        bookingId: String(booking.id),
        stayNights,
        rentedRoomTypeIds,
        rentedRoomCatalogs,
        usedPaidServices,
        priorGrantedByUsageKey,
        alreadyGrantedDedupeKeys,
      });

      for (const line of calc.lines) {
        const dedupeKey = `instay_bal:booking:${booking.id}:${line.usageKey}:camp:${camp.id}:v:${camp.version}`;
        const existingAcc = await em.findOne(BookingBenefitAccount, {
          where: { dedupeKey },
        });
        if (existingAcc) continue;

        const roomTag = line.roomTypeName ? ` thuộc phòng ${line.roomTypeName}` : '';
        const noteText = `Bù ưu đãi dịch vụ trả phí "${line.serviceName}" (${line.paidQuantity} suất đã trả tiền, chưa dùng${roomTag}) từ CT "${camp.name}" (${camp.code}) — giữ nguyên hóa đơn gốc, cộng vào số dư khách hàng`;

        const savedAcc = await em.save(
          BookingBenefitAccount,
          em.create(BookingBenefitAccount, {
            bookingId: String(booking.id),
            hotelId: String(booking.hotelId),
            campaignId: String(camp.id),
            benefitKind: BenefitKind.SERVICE_BENEFIT_CREDIT,
            sourceType: IN_STAY_BALANCE_COMPENSATION_SOURCE,
            status: BenefitAccountStatus.APPROVED,
            currency: 'VND',
            grantedAmount: line.supplementarySupportAmount,
            redeemedAmount: 0,
            reversedAmount: 0,
            refundedAmount: 0,
            availableAmount: line.supplementarySupportAmount,
            grantedQuota: 0,
            usedQuota: 0,
            availableQuota: 0,
            allowedServiceIds: null,
            customerAcceptedCredit: true,
            expiresAt: null,
            dedupeKey,
            approvedBy: resolveStaffActorId(actor) || camp.approvedBy || null,
            approvedAt: new Date(),
            note: noteText.slice(0, 250),
            version: 1,
          }),
        );

        await em.save(
          BookingBenefitLedger,
          em.create(BookingBenefitLedger, {
            accountId: savedAcc.id,
            bookingId: String(booking.id),
            hotelId: String(booking.hotelId),
            campaignId: String(camp.id),
            entryType: BenefitLedgerEntryType.GRANT,
            amountDelta: line.supplementarySupportAmount,
            balanceAfter: line.supplementarySupportAmount,
            quotaDelta: 0,
            quotaAfter: 0,
            performedBy: resolveStaffActorId(actor),
            idempotencyKey: `grant:${dedupeKey}`,
            reason: `Hỗ trợ bù dịch vụ trả phí "${line.serviceName}" (+${line.supplementarySupportAmount.toLocaleString('vi-VN')}đ từ CT ${camp.code})`,
            metadata: {
              compensationKind: 'IN_STAY_PAID_SERVICE',
              usageKey: line.usageKey,
              sourceKind: line.sourceKind,
              roomTypeId: line.roomTypeId,
              serviceId: line.serviceId,
              serviceName: line.serviceName,
              paidQuantity: line.paidQuantity,
              servedBeforeCampaignQuantity: line.servedBeforeCampaignQuantity,
              paidGrossAmount: line.paidGrossAmount,
            },
          }),
        );

        alreadyGrantedDedupeKeys.add(dedupeKey);
        priorGrantedByUsageKey.set(
          line.usageKey,
          (priorGrantedByUsageKey.get(line.usageKey) || 0) +
            line.supplementarySupportAmount,
        );

        camp.budgetReserved =
          Number(camp.budgetReserved || 0) + line.supplementarySupportAmount;
        camp.redemptionsCount = Number(camp.redemptionsCount || 0) + 1;
        await em.save(PromotionCampaign, camp);

        grantedAccounts.push(savedAcc);
        items.push({
          accountId: String(savedAcc.id),
          campaignId: String(camp.id),
          campaignCode: camp.code,
          campaignName: camp.name,
          compensationType: 'PAID_ROOM_SERVICE',
          targetId: line.serviceId,
          targetName: line.serviceName,
          compensatedAmount: line.supplementarySupportAmount,
          note: noteText,
        });
      }
    }

    return { grantedAccounts, items };
  }

  public async collectActualUsedPaidServices(params: {
    em: EntityManager;
    booking: Booking;
    bookingPaidAt: Date | null;
    activeTickets: BookingOrderTicket[];
    rentedUnits: RentedRoomCompensationUnit[];
  }): Promise<PaidServiceUsageRecordForCompensation[]> {
    const { em, booking, bookingPaidAt, activeTickets, rentedUnits } = params;
    const candidates: PaidServiceUsageRecordForCompensation[] = [];
    const freeUnitsByServiceId = new Map<string, number>();
    const addFreeUnits = (serviceId: string, units: number) =>
      freeUnitsByServiceId.set(serviceId, (freeUnitsByServiceId.get(serviceId) || 0) + units);
    const primaryRoomTypeId = rentedUnits[0]?.roomTypeId || null;
    const primaryRoomTypeName = rentedUnits[0]?.roomTypeName || null;
    const queryBookingId = /^\d+$/.test(String(booking.id))
      ? Number(booking.id)
      : (String(booking.id) as unknown as number);

    let hasTicketServiceRecords = false;
    for (const ticket of activeTickets) {
      if (!Array.isArray(ticket.servicesJson) || ticket.servicesJson.length === 0) continue;
      hasTicketServiceRecords = true;
      for (const svcItem of ticket.servicesJson) {
        const includedUnits = Math.max(0, Math.floor(Number(svcItem.includedUnits || 0)));
        addFreeUnits(String(svcItem.serviceId), includedUnits);
        const rawPaidUnits = Math.max(0, Math.floor(Number(svcItem.paidExtraUnits || 0)));
        const unitPrice = Math.max(0, Math.round(Number(svcItem.unitPrice || 0)));
        const alreadyDisc = Math.max(0, Math.round(Number(svcItem.discountAmount || 0)));
        const netAmt =
          svcItem.netAmount !== undefined && svcItem.netAmount !== null
            ? Math.max(0, Math.round(Number(svcItem.netAmount)))
            : Math.max(
                0,
                Math.round(Number(svcItem.grossAmount || rawPaidUnits * unitPrice)) - alreadyDisc,
              );
        const invoicePaidPlusPriorDisc = netAmt + alreadyDisc;
        const gross =
          invoicePaidPlusPriorDisc > 0
            ? invoicePaidPlusPriorDisc
            : Math.max(0, Math.round(Number(svcItem.grossAmount || 0)));
        const paidUnits =
          unitPrice > 0 && gross > 0 ? Math.max(1, Math.round(gross / unitPrice)) : 0;
        if (paidUnits <= 0 || unitPrice <= 0 || gross <= 0) continue;

        const classified = classifyServiceForPromotion({
          id: String(svcItem.serviceId),
          name: svcItem.serviceName,
          unit: svcItem.unit,
          basePrice: unitPrice,
          isComplimentary: false,
          offerMode: svcItem.offerMode,
          allowExtraPurchase: true,
          canPurchase: true,
        });
        if (!classified.eligibleForServicePromotion) continue;

        candidates.push({
          usageKey: `ticket_svc:${ticket.id}:svc:${svcItem.serviceId}`,
          sourceKind: 'PREPAID_TICKET_ADDON',
          serviceId: String(svcItem.serviceId),
          serviceName: svcItem.serviceName || classified.name,
          roomTypeId: String(ticket.roomTypeId),
          roomTypeName: ticket.roomTypeName || primaryRoomTypeName,
          totalOrderedQuantity: includedUnits + paidUnits,
          includedFreeUnitsExcluded: includedUnits,
          paidQuantity: paidUnits,
          paidUnitPrice: unitPrice,
          paidGrossAmount: gross,
          alreadyDiscountedAmount: alreadyDisc,
          usageAt: booking.actualCheckInAt || booking.checkInAt,
          chargedAt: bookingPaidAt,
          alreadyAppliedCampaignId: null,
        });
      }
    }

    let snapshots: BookingServiceSnapshot[] = [];
    if (typeof em.getRepository === 'function') {
      const snapRepo = em.getRepository(BookingServiceSnapshot);
      if (snapRepo && typeof snapRepo.find === 'function') {
        snapshots = (await snapRepo.find({ where: { bookingId: queryBookingId } })) || [];
      }
    }

    if (!hasTicketServiceRecords) {
      for (const snap of snapshots) {
        if (snap.status && snap.status !== 'ACTIVE') continue;
        if (Boolean(snap.isComplimentary)) {
          addFreeUnits(
            String(snap.serviceId),
            Math.max(0, Math.floor(Number(snap.quotaIncluded || 0))),
          );
          continue;
        }

        const rawQty = Math.max(0, Math.floor(Number(snap.quantity || 0)));
        const unitPrice = Math.max(
          0,
          Math.round(Number(snap.unitPrice ?? snap.basePrice ?? 0)),
        );
        const totalNet = Math.max(0, Math.round(Number(snap.totalAmount || 0)));
        const alreadyDisc = Math.max(0, Math.round(Number(snap.discountAmount || 0)));
        const invoicePaidPlusPriorDisc = totalNet + alreadyDisc;
        const gross =
          invoicePaidPlusPriorDisc > 0
            ? invoicePaidPlusPriorDisc
            : snap.totalAmount !== undefined && snap.totalAmount !== null
              ? 0
              : rawQty * unitPrice;
        const paidQty =
          unitPrice > 0 && gross > 0 ? Math.max(1, Math.round(gross / unitPrice)) : 0;
        const recordedFreeQuota = Math.max(0, Math.floor(Number(snap.quotaIncluded || 0)));
        const derivedFreeFromTotal = Math.max(0, rawQty - paidQty);
        const includedFreeUnits = Math.max(recordedFreeQuota, derivedFreeFromTotal);
        addFreeUnits(String(snap.serviceId), includedFreeUnits);

        if (paidQty <= 0 || unitPrice <= 0 || gross <= 0) continue;

        const classified = classifyServiceForPromotion({
          id: String(snap.serviceId),
          name: snap.serviceName,
          unit: snap.unit,
          basePrice: unitPrice,
          isComplimentary: Boolean(snap.isComplimentary),
          serviceType: snap.serviceType,
          offerMode: snap.offerMode || 'PAID_ADDON',
          allowExtraPurchase: true,
          canPurchase: true,
        });
        if (!classified.eligibleForServicePromotion) continue;

        candidates.push({
          usageKey: `snap_svc:${snap.id}:svc:${snap.serviceId}`,
          sourceKind: 'PREPAID_BOOKING_SNAPSHOT',
          serviceId: String(snap.serviceId),
          serviceName: snap.serviceName,
          roomTypeId: primaryRoomTypeId,
          roomTypeName: primaryRoomTypeName,
          totalOrderedQuantity: includedFreeUnits + paidQty,
          includedFreeUnitsExcluded: includedFreeUnits,
          paidQuantity: paidQty,
          paidUnitPrice: unitPrice,
          paidGrossAmount: gross,
          alreadyDiscountedAmount: alreadyDisc,
          usageAt: booking.actualCheckInAt || booking.checkInAt,
          chargedAt: bookingPaidAt,
          alreadyAppliedCampaignId: snap.appliedCampaignId
            ? String(snap.appliedCampaignId)
            : null,
        });
      }
    }

    const serviceReqs =
      (await em.find(ServiceRequest, {
        where: { bookingId: queryBookingId },
        order: { id: 'ASC' },
      })) || [];

    // Suất mua kèm lúc đặt phòng: đánh dấu suất nào đã phục vụ, phục vụ lúc nào
    const fulfillments = await this.loadPrebookedFulfillments(em, String(booking.id));
    assignServedPortions(
      candidates,
      freeUnitsByServiceId,
      this.buildServedEvents(candidates, snapshots, serviceReqs, fulfillments),
    );
    const prebookedRequestIds = new Set(
      fulfillments.map((f) => f.serviceRequestId).filter(Boolean),
    );

    const validInStayStatuses = new Set<string>([
      ServiceRequestStatus.PENDING,
      ServiceRequestStatus.ACCEPTED,
      ServiceRequestStatus.ASSIGNED,
      ServiceRequestStatus.IN_PROGRESS,
      ServiceRequestStatus.COMPLETED,
      ServiceRequestStatus.CONFIRMED,
    ]);

    for (const sr of serviceReqs) {
      if (!validInStayStatuses.has(String(sr.status))) continue;
      // Phiếu phục vụ của suất đã mua lúc đặt phòng không phải một lần mua mới: đã tính ở trên
      if (prebookedRequestIds.has(String(sr.id)) || isPrebookedServiceRequest(sr)) continue;
      const qty = Math.max(1, Math.floor(Number(sr.quantity || 1)));
      const netPrice = Math.max(0, Math.round(Number(sr.totalPrice || 0)));
      const unitPrice = Math.max(0, Math.round(Number(sr.unitPrice || 0)));
      if (netPrice <= 0 || unitPrice <= 0) continue;

      const dbService = await em
        .findOne(RoomService, { where: { id: Number(sr.serviceId) } })
        .catch(() => null);

      const classified = classifyServiceForPromotion({
        id: String(sr.serviceId),
        name: dbService?.name || sr.serviceName,
        unit: dbService?.unit || 'lần',
        basePrice: dbService ? Math.max(unitPrice, Number(dbService.basePrice || 0)) : unitPrice,
        isComplimentary: Boolean(dbService?.isComplimentary),
        isGlobalComplimentary: Boolean(dbService?.isGlobalComplimentary),
        serviceType: dbService?.serviceType || 'ADD_ON',
        canPurchase: true,
      });
      if (!classified.eligibleForServicePromotion) continue;

      const grossSnapshot =
        sr.originalPriceSnapshot !== null &&
        sr.originalPriceSnapshot !== undefined &&
        Number(sr.originalPriceSnapshot) > 0
          ? Math.round(Number(sr.originalPriceSnapshot))
          : Math.max(netPrice, unitPrice * qty);

      const derivedPaidQty =
        unitPrice > 0 && grossSnapshot < unitPrice * qty
          ? Math.max(1, Math.round(grossSnapshot / unitPrice))
          : qty;
      const freeUnitsExcluded = Math.max(0, qty - derivedPaidQty);
      const alreadyDirectDiscount = Math.max(0, grossSnapshot - netPrice);

      candidates.push({
        usageKey: `sr_svc:${sr.id}:svc:${sr.serviceId}`,
        sourceKind: 'IN_STAY_SERVICE_REQUEST',
        serviceId: String(sr.serviceId),
        serviceName: sr.serviceName || classified.name,
        roomTypeId: primaryRoomTypeId,
        roomTypeName: primaryRoomTypeName,
        totalOrderedQuantity: qty,
        includedFreeUnitsExcluded: freeUnitsExcluded,
        paidQuantity: derivedPaidQty,
        paidUnitPrice: Math.round(grossSnapshot / derivedPaidQty),
        paidGrossAmount: grossSnapshot,
        alreadyDiscountedAmount: alreadyDirectDiscount,
        usageAt: sr.scheduledAt || sr.completedAt || sr.createdAt || new Date(),
        chargedAt: sr.createdAt || bookingPaidAt,
        alreadyAppliedCampaignId: sr.appliedCampaignId
          ? String(sr.appliedCampaignId)
          : null,
        servedPaidPortions: isServedRequest(sr)
          ? [{ servedAt: resolveRequestServedAt(sr), quantity: derivedPaidQty }]
          : [],
      });
    }

    return candidates;
  }

  /** Các lần lễ tân đã xác nhận phục vụ suất mua kèm lúc đặt phòng. */
  private async loadPrebookedFulfillments(
    em: EntityManager,
    bookingId: string,
  ): Promise<PrebookedFulfillment[]> {
    if (typeof em.query !== 'function') return [];
    let rows: Array<{
      snapshotId: string | number;
      serviceRequestId: string | number | null;
      confirmedAt: Date | string;
    }>;
    try {
      rows = await em.query(
        `SELECT snapshot_id AS snapshotId, service_request_id AS serviceRequestId,
                confirmed_at AS confirmedAt
         FROM prebooked_bundled_service_fulfillments
         WHERE booking_id = ? AND fulfillment_status = 'READY_TO_SERVE'`,
        [bookingId],
      );
    } catch (err) {
      // Bảng chỉ được tạo khi lễ tân xác nhận lần đầu; lỗi khác phải dừng để không cộng nhầm tiền
      if ((err as { code?: string })?.code === 'ER_NO_SUCH_TABLE') return [];
      throw err;
    }
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => r?.snapshotId && r?.confirmedAt)
      .map((r) => ({
        snapshotId: String(r.snapshotId),
        serviceRequestId: r.serviceRequestId ? String(r.serviceRequestId) : null,
        servedAt: new Date(r.confirmedAt),
      }));
  }

  private buildServedEvents(
    prepaidLines: PaidServiceUsageRecordForCompensation[],
    snapshots: BookingServiceSnapshot[],
    serviceReqs: ServiceRequest[],
    fulfillments: PrebookedFulfillment[],
  ): ServiceServedEvent[] {
    const events: ServiceServedEvent[] = [];
    const linkedRequestIds = new Set<string>();

    for (const fulfillment of fulfillments) {
      if (fulfillment.serviceRequestId) linkedRequestIds.add(fulfillment.serviceRequestId);
      const snapshot = snapshots.find((s) => String(s.id) === fulfillment.snapshotId);
      if (!snapshot) continue;
      const serviceId = String(snapshot.serviceId);
      const sameService = prepaidLines.filter((line) => line.serviceId === serviceId);
      const ownLines = sameService.filter(
        (line) =>
          line.usageKey === `snap_svc:${snapshot.id}:svc:${snapshot.serviceId}` ||
          // Đơn nhiều hạng phòng đặt tên dòng là "Dịch vụ (Hạng phòng)"
          (line.roomTypeName && snapshot.serviceName.endsWith(`(${line.roomTypeName})`)),
      );
      events.push({
        serviceId,
        servedAt: fulfillment.servedAt,
        quantity: Math.max(0, Math.floor(Number(snapshot.quantity || 0))),
        consumes: 'PAID_ONLY',
        usageKeys: (ownLines.length > 0 ? ownLines : sameService).map((line) => line.usageKey),
      });
    }

    for (const sr of serviceReqs) {
      if (!isServedRequest(sr) || linkedRequestIds.has(String(sr.id))) continue;
      const quantity = Math.max(1, Math.floor(Number(sr.quantity || 1)));
      const base = { serviceId: String(sr.serviceId), servedAt: resolveRequestServedAt(sr) };
      if (isPrebookedServiceRequest(sr)) {
        events.push({ ...base, quantity, consumes: 'PAID_ONLY' });
        continue;
      }
      const entitledUnits = countEntitledUnitsInRequest(sr, quantity);
      if (entitledUnits > 0) {
        events.push({
          ...base,
          quantity: entitledUnits,
          consumes: isInStayInvoiceRequest(sr) ? 'FREE_ONLY' : 'FREE_THEN_PAID',
        });
      }
    }
    return events;
  }

  async getCustomerPromotionBalance(
    userId: string,
  ): Promise<CustomerPromotionBalanceSummary> {
    const userBookings = await this.bookingRepo.find({
      where: { userId: String(userId) },
      order: { id: 'DESC' },
    });

    if (userBookings.length === 0) {
      return {
        userId: String(userId),
        currency: 'VND',
        totalAvailableBalance: 0,
        totalInStayCompensatedGranted: 0,
        totalInStayCompensatedAvailable: 0,
        totalRedeemedAmount: 0,
        totalRefundedAmount: 0,
        activeAccountsCount: 0,
        accounts: [],
      };
    }

    const bookingMap = new Map(userBookings.map((b) => [String(b.id), b]));
    const bookingIds = [...bookingMap.keys()];

    const accounts = await this.accountRepo.find({
      where: {
        bookingId: In(bookingIds),
      },
      order: { id: 'DESC' },
    });

    const now = new Date();
    let totalAvailableBalance = 0;
    let totalInStayCompensatedGranted = 0;
    let totalInStayCompensatedAvailable = 0;
    let totalRedeemedAmount = 0;
    let totalRefundedAmount = 0;
    let activeAccountsCount = 0;

    const mappedAccounts = accounts.map((acc) => {
      const b = bookingMap.get(String(acc.bookingId));
      const avail = Math.max(0, Math.round(Number(acc.availableAmount || 0)));
      const granted = Math.max(0, Math.round(Number(acc.grantedAmount || 0)));
      const redeemed = Math.max(0, Math.round(Number(acc.redeemedAmount || 0)));
      const refunded = Math.max(0, Math.round(Number(acc.refundedAmount || 0)));
      const isNotExpired = !acc.expiresAt || new Date(acc.expiresAt) > now;
      const isUsableBalance =
        acc.status === BenefitAccountStatus.APPROVED &&
        isNotExpired &&
        avail > 0 &&
        (Boolean(acc.customerAcceptedCredit) ||
          acc.sourceType === IN_STAY_BALANCE_COMPENSATION_SOURCE ||
          acc.benefitKind === BenefitKind.SERVICE_BENEFIT_CREDIT);

      if (isUsableBalance) {
        totalAvailableBalance += avail;
        activeAccountsCount += 1;
      }
      if (acc.sourceType === IN_STAY_BALANCE_COMPENSATION_SOURCE) {
        totalInStayCompensatedGranted += granted;
        if (acc.status === BenefitAccountStatus.APPROVED && isNotExpired) {
          totalInStayCompensatedAvailable += avail;
        }
      }
      totalRedeemedAmount += redeemed;
      totalRefundedAmount += refunded;

      return {
        accountId: String(acc.id),
        bookingId: String(acc.bookingId),
        bookingCode: b?.bookingCode || `#${acc.bookingId}`,
        hotelId: String(acc.hotelId),
        campaignId: acc.campaignId ? String(acc.campaignId) : null,
        benefitKind: acc.benefitKind,
        sourceType: acc.sourceType,
        status: acc.status,
        grantedAmount: granted,
        redeemedAmount: redeemed,
        refundedAmount: refunded,
        availableAmount: avail,
        note: acc.note,
        createdAt: acc.createdAt,
      };
    });

    return {
      userId: String(userId),
      currency: 'VND',
      totalAvailableBalance,
      totalInStayCompensatedGranted,
      totalInStayCompensatedAvailable,
      totalRedeemedAmount,
      totalRefundedAmount,
      activeAccountsCount,
      accounts: mappedAccounts,
    };
  }
}
