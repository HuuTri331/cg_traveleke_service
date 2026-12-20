import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../payments/entities/payment-transaction.entity';
import { assertBookingOperator } from '../bookings/services/booking-operation-policy';
import { StaffAvailabilityService } from '../staff-availability/staff-availability.service';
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
import { enumerateStayNights, toLocalHotelDate } from './promotion-engine';
import {
  calculatePostPaymentRoomNightCompensation,
  isStrictlyRoomNightRentalCampaign,
  PostPaymentRoomNightSupportLine,
} from './post-payment-room-night-compensation.calculator';
import {
  calculatePostPaymentPaidServiceCompensation,
  isStrictlyPaidServiceCampaign,
  PostPaymentPaidServiceSupportLine,
} from './post-payment-paid-service-compensation.calculator';
import {
  IN_STAY_BALANCE_COMPENSATION_SOURCE,
  InStayCompensatedItemDetail,
  InStayPromotionBalanceCompensationService,
} from './in-stay-benefit-compensation.service';

export type PostPaymentRewardSkipReason =
  | 'NOT_PAID'
  | 'BOOKING_CANCELLED_OR_INVALID_STATUS'
  | 'NO_ACTIVE_CAMPAIGNS'
  | 'STAY_OUTSIDE_PROMOTION_WINDOW'
  | 'PAID_AFTER_CAMPAIGN_PUBLISHED'
  | 'NO_MATCHING_PAID_ITEMS_FOR_ACTIVE_CAMPAIGNS'
  | 'ALREADY_FULLY_SETTLED';

export interface PostPaymentRewardBookingInspection {
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  userId: string | null;
  customerName: string | null;
  bookingStatus: string;
  checkInLocalDate: string;
  checkOutLocalDate: string;
  stayNightsCount: number;
  paidAt: string | null;
  invoiceImmutable: true;
  originalInvoicePaidAmount: number;
  eligibleForNewSettlement: boolean;
  skipReason: PostPaymentRewardSkipReason | null;
  rentedRoomsSummary: Array<{
    roomTypeId: string;
    roomTypeName: string;
    quantity: number;
    baseRatePerNight: number;
  }>;
  roomNightSupportLines: PostPaymentRoomNightSupportLine[];
  paidServiceSupportLines: PostPaymentPaidServiceSupportLine[];
  alreadyCreditedRewardAmount: number;
  pendingSettlementRewardAmount: number;
  totalEligibleRewardAmount: number;
}

export interface PostPaymentRewardSettlementResult {
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  userId: string | null;
  settledByStaffId: string | null;
  settledByRole: string | null;
  invoiceImmutable: true;
  originalInvoicePaidAmount: number;
  eligible: boolean;
  skipReason: PostPaymentRewardSkipReason | null;
  newlySettledRewardAmount: number;
  alreadyCreditedRewardAmount: number;
  totalCustomerRewardForBooking: number;
  grantedAccounts: BookingBenefitAccount[];
  items: InStayCompensatedItemDetail[];
}

export interface HotelPostPaymentRewardBatchResult {
  hotelId: string;
  evaluatedPaidBookings: number;
  settledBookingsCount: number;
  totalNewlySettledRewardAmount: number;
  results: PostPaymentRewardSettlementResult[];
}

const VALID_PAID_ORDER_STATUSES = new Set<string>([
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.CHECKED_IN,
  BookingStatus.NO_SHOW,
  BookingStatus.COMPLETED,
]);

/**
 * SERVICE ĐỘC LẬP XÉT BÙ TRỪ PHẦN THƯỞNG KHUYẾN MÃI SAU KHI KHÁCH ĐÃ THANH TOÁN TRƯỚC
 * DÀNH CHO CẢ QUẢN LÝ KHÁCH SẠN & NHÂN VIÊN LỄ TÂN:
 *
 * - Tách riêng 100% khỏi luồng báo giá giảm trực tiếp trước thanh toán (`pre-payment-direct-discount-policy.ts`)
 *   và tách khỏi hook quét tự động khi kích hoạt chiến dịch (`compensateInStayBookingsForHotel`).
 * - Chỉ xét các đơn đã thanh toán TRƯỚC khi chương trình giảm giá được tạo/công bố,
 *   và có kỳ lưu trú trong hóa đơn `[checkInLocalDate, checkOutLocalDate)` giao với thời gian chương trình `[stayStartDate, stayEndExclusiveDate)`.
 * - Nếu kỳ lưu trú trong hóa đơn nằm ngoài đợt chương trình (VD: thanh toán 16/12, CT chạy 18–20/12, check-in từ 21/12)
 *   -> Chặn tuyệt đối (`STAY_OUTSIDE_PROMOTION_WINDOW`, `0đ`).
 * - Với dịch vụ trả phí: Nếu hóa đơn khách không mua dịch vụ -> `0đ`; nếu thuê Deluxe mua 3 vé Buffet -> bù đủ 3 vé;
 *   nếu thuê Suite được tặng 1 vé miễn phí (chỉ trả tiền 2 vé trong tổng 3 vé) -> chỉ bù đúng 2 vé đã trả tiền!
 */
@Injectable()
export class PostPaymentRewardSettlementService {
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
    private readonly staffAvailabilityService: StaffAvailabilityService,
    private readonly inStayCompensationService: InStayPromotionBalanceCompensationService,
    private readonly dataSource: DataSource,
  ) {}

  private async resolveStaffHotelAccess(
    em: EntityManager,
    actor: { id: string; role: string },
    hotelId: string,
  ): Promise<'ADMIN' | 'MANAGER' | 'RECEPTIONIST' | 'ASSIGNED_STAFF' | 'NONE'> {
    if (actor.role === 'ADMIN' || actor.role === 'SYSTEM') return 'ADMIN';
    if (actor.role !== 'EMPLOYEE') return 'NONE';

    const isMgr = await this.staffAvailabilityService.isManagerAtHotel(
      actor.id,
      String(hotelId),
    );
    if (isMgr) return 'MANAGER';

    if (typeof em?.query === 'function') {
      const rows = (await em
        .query(
          `SELECT id, staff_role AS staffRole FROM hotel_staff
           WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
          [hotelId, actor.id],
        )
        .catch(() => [])) as Array<{ id?: string; staffRole?: string }>;
      if (Array.isArray(rows) && rows.length > 0) {
        const roleUpper = String(rows[0].staffRole || '').toUpperCase();
        if (roleUpper === 'MANAGER' || roleUpper === 'QUAN_LY') {
          return 'MANAGER';
        }
        if (
          roleUpper === 'RECEPTIONIST' ||
          roleUpper === 'FRONT_DESK' ||
          roleUpper === 'LE_TAN'
        ) {
          return 'RECEPTIONIST';
        }
        return 'ASSIGNED_STAFF';
      }
    }

    const isStaff = await this.staffAvailabilityService.isStaffAtHotel(
      actor.id,
      String(hotelId),
    );
    return isStaff ? 'ASSIGNED_STAFF' : 'NONE';
  }

  private async assertManagerOrReceptionistCanOperateBooking(
    em: EntityManager,
    booking: Booking,
    actor?: { id: string; role: string },
  ): Promise<string> {
    if (!actor || actor.role === 'SYSTEM') return 'SYSTEM';
    if (actor.role === 'ADMIN') return 'ADMIN';
    if (actor.role === 'CUSTOMER') {
      throw new ForbiddenException(
        'Nghiệp vụ xét bù trừ phần thưởng hóa đơn đã thanh toán trước do Quản lý khách sạn hoặc Nhân viên lễ tân thực hiện.',
      );
    }

    const hotelAccess = await this.resolveStaffHotelAccess(
      em,
      actor,
      String(booking.hotelId),
    );
    if (hotelAccess === 'NONE') {
      throw new ForbiddenException(
        'Bạn không thuộc nhân sự của khách sạn sở hữu đơn đặt phòng này.',
      );
    }
    if (hotelAccess === 'MANAGER' || hotelAccess === 'RECEPTIONIST') {
      return hotelAccess;
    }

    // Nhân viên thường: kiểm tra đúng người phụ trách đơn hoặc người nhận ủy quyền hỗ trợ hợp lệ
    await assertBookingOperator(em, booking, actor);
    return 'RECEPTION_OPERATOR';
  }

  async resolveAccessibleHotelIdsForStaff(
    actor: { id: string; role: string },
    requestedHotelId?: string,
  ): Promise<string[]> {
    const em = this.bookingRepo.manager;
    if (requestedHotelId && String(requestedHotelId).trim()) {
      const hid = String(requestedHotelId).trim();
      if (actor.role !== 'ADMIN' && actor.role !== 'SYSTEM') {
        const access = await this.resolveStaffHotelAccess(em, actor, hid);
        if (access === 'NONE') {
          throw new ForbiddenException('Bạn không thuộc nhân sự của khách sạn này.');
        }
      }
      return [hid];
    }

    if (actor.role === 'ADMIN' || actor.role === 'SYSTEM') {
      if (typeof em?.query === 'function') {
        const rows = (await em
          .query(`SELECT id FROM hotels WHERE deleted_at IS NULL ORDER BY id ASC LIMIT 50`)
          .catch(() => [])) as Array<{ id: string | number }>;
        if (Array.isArray(rows) && rows.length > 0) {
          return rows.map((r) => String(r.id));
        }
      }
      const allCamps = await this.campaignRepo.find({
        where: { status: PromotionCampaignStatus.ACTIVE },
      });
      return [...new Set(allCamps.map((c) => String(c.hotelId)))];
    }

    if (typeof em?.query === 'function') {
      const staffHotels = (await em
        .query(
          `SELECT DISTINCT hotel_id AS hotelId FROM hotel_staff
           WHERE staff_user_id = ? AND status = 'ACTIVE'`,
          [actor.id],
        )
        .catch(() => [])) as Array<{ hotelId: string | number }>;
      return staffHotels.map((r) => String(r.hotelId)).filter(Boolean);
    }

    return [];
  }

  private async evaluateBookingCompensationPlan(
    em: EntityManager,
    booking: Booking,
  ): Promise<PostPaymentRewardBookingInspection> {
    const checkInLocalDate = toLocalHotelDate(booking.checkInAt, 'Asia/Ho_Chi_Minh');
    const checkOutLocalDate = toLocalHotelDate(booking.checkOutAt, 'Asia/Ho_Chi_Minh');
    const stayNights = enumerateStayNights(checkInLocalDate, checkOutLocalDate);

    const { rentedUnits, activeTickets } =
      await this.inStayCompensationService.loadActiveRentedRoomUnits(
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
      if (typeof this.paymentRepo?.find === 'function') {
        paidTransactions =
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

    const totalPaidTx = paidTransactions.reduce(
      (s, tx) => s + Math.max(0, Math.round(Number(tx.amount || 0))),
      0,
    );
    const originalInvoicePaidAmount =
      totalPaidTx > 0
        ? totalPaidTx
        : Math.max(0, Math.round(Number(booking.estimatedTotal || 0)));

    let existingAccounts: BookingBenefitAccount[] = [];
    try {
      existingAccounts =
        (await this.accountRepo.find({
          where: { bookingId: String(booking.id) },
        })) || [];
    } catch {
      existingAccounts =
        (await em
          .find(BookingBenefitAccount, { where: { bookingId: String(booking.id) } })
          .catch(() => [])) || [];
    }

    const alreadyCreditedRewardAmount = existingAccounts
      .filter((a) => a.sourceType === IN_STAY_BALANCE_COMPENSATION_SOURCE)
      .reduce((s, a) => s + Math.max(0, Math.round(Number(a.grantedAmount || 0))), 0);

    const baseResult = (
      skipReason: PostPaymentRewardSkipReason | null,
      paidAtDate: Date | null = null,
    ): PostPaymentRewardBookingInspection => ({
      bookingId: String(booking.id),
      bookingCode: booking.bookingCode,
      hotelId: String(booking.hotelId),
      userId: booking.userId ? String(booking.userId) : null,
      customerName: booking.contactName || null,
      bookingStatus: String(booking.status),
      checkInLocalDate,
      checkOutLocalDate,
      stayNightsCount: stayNights.length,
      paidAt: paidAtDate ? paidAtDate.toISOString() : null,
      invoiceImmutable: true,
      originalInvoicePaidAmount,
      eligibleForNewSettlement: false,
      skipReason,
      rentedRoomsSummary,
      roomNightSupportLines: [],
      paidServiceSupportLines: [],
      alreadyCreditedRewardAmount,
      pendingSettlementRewardAmount: 0,
      totalEligibleRewardAmount: alreadyCreditedRewardAmount,
    });

    if (!VALID_PAID_ORDER_STATUSES.has(String(booking.status))) {
      return baseResult('BOOKING_CANCELLED_OR_INVALID_STATUS');
    }
    if (paidTransactions.length === 0) {
      return baseResult('NOT_PAID');
    }

    const bookingPaidAt =
      paidTransactions[0]?.paidAt ||
      paidTransactions[0]?.createdAt ||
      booking.createdAt ||
      null;

    const allActiveCampaigns =
      (await this.campaignRepo.find({
        where: {
          hotelId: String(booking.hotelId),
          status: PromotionCampaignStatus.ACTIVE,
        },
      })) || [];
    const activeEligibleCampaigns = allActiveCampaigns.filter(
      (c) => c.existingBookingsEligible !== false,
    );

    if (activeEligibleCampaigns.length === 0) {
      return baseResult('NO_ACTIVE_CAMPAIGNS', bookingPaidAt);
    }

    // Kiểm tra xem kỳ lưu trú trong hóa đơn có trùng bất kỳ đêm nào với đợt chương trình đang diễn ra không
    const stayOverlappingCampaigns = activeEligibleCampaigns.filter((c) =>
      stayNights.some(
        (nd) => nd >= c.stayStartDate && nd < c.stayEndExclusiveDate,
      ),
    );
    if (stayOverlappingCampaigns.length === 0) {
      // Tình huống 4: Thanh toán ngày 16/12, chương trình 18–20/12, nhưng check-in hóa đơn từ 21/12 -> CHẶN TUYỆT ĐỐI!
      return baseResult('STAY_OUTSIDE_PROMOTION_WINDOW', bookingPaidAt);
    }

    const prePaidBeforeCampaigns = stayOverlappingCampaigns.filter((c) => {
      const pubMoment = c.publishedAt || c.approvedAt || c.createdAt || null;
      if (!bookingPaidAt || !pubMoment) return true;
      return bookingPaidAt.getTime() <= new Date(pubMoment).getTime() + 1000;
    });
    if (prePaidBeforeCampaigns.length === 0) {
      return baseResult('PAID_AFTER_CAMPAIGN_PUBLISHED', bookingPaidAt);
    }

    let confirmedQuotes: BookingPriceQuote[] = [];
    try {
      confirmedQuotes =
        (await em.find(BookingPriceQuote, {
          where: { bookingId: String(booking.id), status: 'CONFIRMED' },
        })) || [];
    } catch {
      confirmedQuotes = [];
    }

    let priorGrantLedgers: BookingBenefitLedger[] = [];
    try {
      priorGrantLedgers =
        (await this.ledgerRepo.find({
          where: {
            bookingId: String(booking.id),
            entryType: BenefitLedgerEntryType.GRANT,
          },
        })) || [];
    } catch {
      priorGrantLedgers =
        (await em
          .find(BookingBenefitLedger, {
            where: {
              bookingId: String(booking.id),
              entryType: BenefitLedgerEntryType.GRANT,
            },
          })
          .catch(() => [])) || [];
    }

    const alreadyGrantedDedupeKeys = new Set(
      existingAccounts.map((a) => String(a.dedupeKey || '')).filter(Boolean),
    );

    const bookingUsedByCampaign = new Map<string, number>();
    for (const cq of confirmedQuotes) {
      for (const ac of cq.appliedCampaigns || []) {
        if (ac?.campaignId && Number(ac.discountAmount || 0) > 0) {
          const cid = String(ac.campaignId);
          bookingUsedByCampaign.set(
            cid,
            (bookingUsedByCampaign.get(cid) || 0) + Math.round(Number(ac.discountAmount)),
          );
        }
      }
    }
    for (const gl of priorGrantLedgers) {
      if (gl.campaignId && Number(gl.amountDelta || 0) > 0) {
        const cid = String(gl.campaignId);
        bookingUsedByCampaign.set(
          cid,
          (bookingUsedByCampaign.get(cid) || 0) + Math.round(Number(gl.amountDelta)),
        );
      }
    }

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
    const priorGrantedByUsageKey = new Map<string, number>();
    for (const gl of priorGrantLedgers) {
      const meta = (gl.metadata || {}) as Record<string, unknown>;
      if (meta.usageKey && Number(gl.amountDelta || 0) > 0) {
        const uk = String(meta.usageKey);
        priorGrantedByUsageKey.set(
          uk,
          (priorGrantedByUsageKey.get(uk) || 0) + Math.round(Number(gl.amountDelta)),
        );
      }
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

    // LUỒNG 1: Xét bù tiền thuê phòng mỗi đêm
    const roomNightSupportLines: PostPaymentRoomNightSupportLine[] = [];
    for (const camp of prePaidBeforeCampaigns.filter((c) =>
      isStrictlyRoomNightRentalCampaign(c),
    )) {
      const calc = calculatePostPaymentRoomNightCompensation({
        campaign: camp,
        bookingPaidAt,
        stayNights,
        totalGuests: Number(booking.totalGuests || 1),
        rentedUnits,
        checkoutCampaignsAppliedOnRoom,
        checkoutDiscountByRoomTypeNight,
        priorGrantedByUnitNight,
        priorGrantedByRoomTypeNight,
        alreadyGrantedDedupeKeys,
        bookingId: String(booking.id),
        bookingUsedByCampaign,
      });
      roomNightSupportLines.push(...calc.lines);
    }

    // LUỒNG 2: Xét bù dịch vụ trả phí thuộc phòng đang thuê mà khách thực sự ĐÃ MUA TRONG HÓA ĐƠN
    // (Không mua = 0đ; Deluxe mua 3 vé = tính 3 vé; Suite tặng 1 vé chỉ thu 2 vé = chỉ tính 2 vé!)
    const paidServiceSupportLines: PostPaymentPaidServiceSupportLine[] = [];
    const paidSvcCamps = prePaidBeforeCampaigns.filter((c) =>
      isStrictlyPaidServiceCampaign(c),
    );
    if (paidSvcCamps.length > 0) {
      const rentedRoomTypeIds = new Set(rentedUnits.map((u) => String(u.roomTypeId)));
      const rentedRoomCatalogs =
        await this.inStayCompensationService.loadRentedRoomServiceCatalogs(
          em,
          String(booking.hotelId),
          rentedUnits,
        );
      const usedPaidServices =
        await this.inStayCompensationService.collectActualUsedPaidServices({
          em,
          booking,
          bookingPaidAt,
          activeTickets,
          rentedUnits,
        });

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
          bookingUsedByCampaign,
        });
        paidServiceSupportLines.push(...calc.lines);
      }
    }

    const pendingSettlementRewardAmount =
      roomNightSupportLines.reduce((s, l) => s + l.supplementarySupportAmount, 0) +
      paidServiceSupportLines.reduce((s, l) => s + l.supplementarySupportAmount, 0);

    const totalEligibleRewardAmount =
      alreadyCreditedRewardAmount + pendingSettlementRewardAmount;

    let skipReason: PostPaymentRewardSkipReason | null = null;
    if (pendingSettlementRewardAmount <= 0) {
      skipReason =
        alreadyCreditedRewardAmount > 0
          ? 'ALREADY_FULLY_SETTLED'
          : 'NO_MATCHING_PAID_ITEMS_FOR_ACTIVE_CAMPAIGNS';
    }

    return {
      bookingId: String(booking.id),
      bookingCode: booking.bookingCode,
      hotelId: String(booking.hotelId),
      userId: booking.userId ? String(booking.userId) : null,
      customerName: booking.contactName || null,
      bookingStatus: String(booking.status),
      checkInLocalDate,
      checkOutLocalDate,
      stayNightsCount: stayNights.length,
      paidAt: bookingPaidAt ? bookingPaidAt.toISOString() : null,
      invoiceImmutable: true,
      originalInvoicePaidAmount,
      eligibleForNewSettlement: pendingSettlementRewardAmount > 0,
      skipReason,
      rentedRoomsSummary,
      roomNightSupportLines,
      paidServiceSupportLines,
      alreadyCreditedRewardAmount,
      pendingSettlementRewardAmount,
      totalEligibleRewardAmount,
    };
  }

  async inspectBookingPostPaymentReward(
    bookingId: string,
    actor: { id: string; role: string },
  ): Promise<PostPaymentRewardBookingInspection> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }
    const em = this.bookingRepo.manager;
    if (actor.role === 'CUSTOMER') {
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException('Bạn không có quyền xem thông tin xét bù của đơn đặt phòng khác.');
      }
    } else {
      await this.assertManagerOrReceptionistCanOperateBooking(em, booking, actor);
    }
    return await this.evaluateBookingCompensationPlan(em, booking);
  }

  async listEligiblePostPaymentRewardBookings(
    actor: { id: string; role: string },
    requestedHotelId?: string,
  ): Promise<{
    hotelIds: string[];
    totalEligibleBookings: number;
    totalPendingRewardAmount: number;
    totalAlreadyCreditedAmount: number;
    items: PostPaymentRewardBookingInspection[];
  }> {
    const hotelIds = await this.resolveAccessibleHotelIdsForStaff(actor, requestedHotelId);
    if (hotelIds.length === 0) {
      return {
        hotelIds: [],
        totalEligibleBookings: 0,
        totalPendingRewardAmount: 0,
        totalAlreadyCreditedAmount: 0,
        items: [],
      };
    }

    const em = this.bookingRepo.manager;
    const candidateBookings = await this.bookingRepo.find({
      where: {
        hotelId: In(hotelIds),
        status: In([...VALID_PAID_ORDER_STATUSES]),
      },
      order: { id: 'DESC' },
    });

    const items: PostPaymentRewardBookingInspection[] = [];
    for (const b of candidateBookings) {
      if (actor.role === 'EMPLOYEE') {
        const access = await this.resolveStaffHotelAccess(em, actor, String(b.hotelId));
        if (access === 'NONE') continue;
        if (access === 'ASSIGNED_STAFF') {
          try {
            await assertBookingOperator(em, b, actor);
          } catch {
            continue;
          }
        }
      }

      const plan = await this.evaluateBookingCompensationPlan(em, b);
      if (plan.totalEligibleRewardAmount > 0) {
        items.push(plan);
      }
    }

    return {
      hotelIds,
      totalEligibleBookings: items.length,
      totalPendingRewardAmount: items.reduce(
        (s, i) => s + i.pendingSettlementRewardAmount,
        0,
      ),
      totalAlreadyCreditedAmount: items.reduce(
        (s, i) => s + i.alreadyCreditedRewardAmount,
        0,
      ),
      items,
    };
  }

  /**
   * Thực thi xét bù trừ phần thưởng khuyến mãi chưa được hưởng vào số dư của riêng khách hàng
   * (Giữ nguyên 100% hóa đơn gốc; hỗ trợ cả Quản lý khách sạn lẫn Nhân viên lễ tân thao tác).
   */
  async settleBookingPostPaymentReward(
    bookingId: string,
    actor: { id: string; role: string },
    staffNote?: string,
  ): Promise<PostPaymentRewardSettlementResult> {
    return await this.dataSource.transaction(async (em) => {
      const booking = await em.findOne(Booking, {
        where: { id: String(bookingId) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!booking) {
        throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
      }

      const operatorRole = await this.assertManagerOrReceptionistCanOperateBooking(
        em,
        booking,
        actor,
      );

      const plan = await this.evaluateBookingCompensationPlan(em, booking);
      if (!plan.eligibleForNewSettlement) {
        return {
          bookingId: plan.bookingId,
          bookingCode: plan.bookingCode,
          hotelId: plan.hotelId,
          userId: plan.userId,
          settledByStaffId: actor?.id || null,
          settledByRole: operatorRole,
          invoiceImmutable: true,
          originalInvoicePaidAmount: plan.originalInvoicePaidAmount,
          eligible: plan.alreadyCreditedRewardAmount > 0,
          skipReason: plan.skipReason,
          newlySettledRewardAmount: 0,
          alreadyCreditedRewardAmount: plan.alreadyCreditedRewardAmount,
          totalCustomerRewardForBooking: plan.totalEligibleRewardAmount,
          grantedAccounts: [],
          items: [],
        };
      }

      const grantedAccounts: BookingBenefitAccount[] = [];
      const items: InStayCompensatedItemDetail[] = [];
      const extraNoteSuffix =
        staffNote && staffNote.trim() ? ` | Ghi chú: ${staffNote.trim()}` : '';

      // 1. Cấp bù các dòng Luồng 1 (Giảm tiền thuê phòng mỗi đêm)
      for (const roomLine of plan.roomNightSupportLines) {
        const camp = await em.findOne(PromotionCampaign, {
          where: { id: roomLine.campaignId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!camp || camp.status !== PromotionCampaignStatus.ACTIVE) continue;

        const dedupeKey = `instay_bal:booking:${booking.id}:${roomLine.unitKey}:camp:${camp.id}:v:${camp.version}`;
        const existingAcc = await em.findOne(BookingBenefitAccount, {
          where: { dedupeKey },
        });
        if (existingAcc) continue;

        const ticketTag = roomLine.ticketCode ? ` (${roomLine.ticketCode})` : '';
        const noteText = `Xét bù phần thưởng tiền phòng (${roomLine.roomTypeName}${ticketTag}, ${roomLine.overlappingNightsCount} đêm trùng đợt) từ CT "${camp.name}" (${camp.code}) — giữ nguyên hóa đơn gốc${extraNoteSuffix}`;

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
            grantedAmount: roomLine.supplementarySupportAmount,
            redeemedAmount: 0,
            reversedAmount: 0,
            refundedAmount: 0,
            availableAmount: roomLine.supplementarySupportAmount,
            grantedQuota: 0,
            usedQuota: 0,
            availableQuota: 0,
            allowedServiceIds: null,
            customerAcceptedCredit: true,
            expiresAt: null,
            dedupeKey,
            approvedBy: actor?.id || camp.approvedBy || null,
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
            amountDelta: roomLine.supplementarySupportAmount,
            balanceAfter: roomLine.supplementarySupportAmount,
            quotaDelta: 0,
            quotaAfter: 0,
            performedBy: actor?.id || null,
            idempotencyKey: `grant:${dedupeKey}`,
            reason: `Xét bù ưu đãi tiền phòng ${roomLine.roomTypeName} (+${roomLine.supplementarySupportAmount.toLocaleString('vi-VN')}đ cho ${roomLine.overlappingNightsCount} đêm trùng CT ${camp.code})`,
            metadata: {
              compensationKind: 'IN_STAY_ROOM_RENTAL',
              settledByRole: operatorRole,
              unitKey: roomLine.unitKey,
              ticketId: roomLine.ticketId,
              roomId: roomLine.roomTypeId,
              roomName: roomLine.roomTypeName,
              discountedNights: roomLine.overlappingNights.map((n) => ({
                nightDate: n.nightDate,
                discountAmount: n.supplementarySupportAmount,
              })),
            },
          }),
        );

        camp.budgetReserved =
          Number(camp.budgetReserved || 0) + roomLine.supplementarySupportAmount;
        camp.redemptionsCount = Number(camp.redemptionsCount || 0) + 1;
        await em.save(PromotionCampaign, camp);

        grantedAccounts.push(savedAcc);
        items.push({
          accountId: String(savedAcc.id),
          campaignId: String(camp.id),
          campaignCode: camp.code,
          campaignName: camp.name,
          compensationType: 'ROOM_RENTAL',
          targetId: roomLine.roomTypeId,
          targetName: `${roomLine.roomTypeName}${ticketTag}`,
          compensatedAmount: roomLine.supplementarySupportAmount,
          note: noteText,
        });
      }

      // 2. Cấp bù các dòng Luồng 2 (Giảm dịch vụ trả phí thuộc phòng khách thuê & đã thanh toán trong hóa đơn)
      for (const svcLine of plan.paidServiceSupportLines) {
        const camp = await em.findOne(PromotionCampaign, {
          where: { id: svcLine.campaignId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!camp || camp.status !== PromotionCampaignStatus.ACTIVE) continue;

        const dedupeKey = `instay_bal:booking:${booking.id}:${svcLine.usageKey}:camp:${camp.id}:v:${camp.version}`;
        const existingAcc = await em.findOne(BookingBenefitAccount, {
          where: { dedupeKey },
        });
        if (existingAcc) continue;

        const freeDetail =
          svcLine.includedFreeUnitsExcluded > 0
            ? ` (đặt ${svcLine.totalOrderedQuantity} vé, miễn phí theo hạng ${svcLine.includedFreeUnitsExcluded} vé, chỉ bù ${svcLine.paidQuantity} vé trả phí)`
            : ` (${svcLine.paidQuantity} vé đã thanh toán)`;
        const roomTag = svcLine.roomTypeName ? ` phòng ${svcLine.roomTypeName}` : '';
        const noteText = `Xét bù phần thưởng DV trả phí "${svcLine.serviceName}"${roomTag}${freeDetail} từ CT "${camp.name}" (${camp.code}) — cộng vào số dư khách hàng${extraNoteSuffix}`;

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
            grantedAmount: svcLine.supplementarySupportAmount,
            redeemedAmount: 0,
            reversedAmount: 0,
            refundedAmount: 0,
            availableAmount: svcLine.supplementarySupportAmount,
            grantedQuota: 0,
            usedQuota: 0,
            availableQuota: 0,
            allowedServiceIds: null,
            customerAcceptedCredit: true,
            expiresAt: null,
            dedupeKey,
            approvedBy: actor?.id || camp.approvedBy || null,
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
            amountDelta: svcLine.supplementarySupportAmount,
            balanceAfter: svcLine.supplementarySupportAmount,
            quotaDelta: 0,
            quotaAfter: 0,
            performedBy: actor?.id || null,
            idempotencyKey: `grant:${dedupeKey}`,
            reason: `Xét bù dịch vụ trả phí "${svcLine.serviceName}"${freeDetail}: +${svcLine.supplementarySupportAmount.toLocaleString('vi-VN')}đ từ CT ${camp.code}`,
            metadata: {
              compensationKind: 'IN_STAY_PAID_SERVICE',
              settledByRole: operatorRole,
              usageKey: svcLine.usageKey,
              sourceKind: svcLine.sourceKind,
              roomTypeId: svcLine.roomTypeId,
              serviceId: svcLine.serviceId,
              serviceName: svcLine.serviceName,
              totalOrderedQuantity: svcLine.totalOrderedQuantity,
              includedFreeUnitsExcluded: svcLine.includedFreeUnitsExcluded,
              paidQuantity: svcLine.paidQuantity,
              paidGrossAmount: svcLine.paidGrossAmount,
            },
          }),
        );

        camp.budgetReserved =
          Number(camp.budgetReserved || 0) + svcLine.supplementarySupportAmount;
        camp.redemptionsCount = Number(camp.redemptionsCount || 0) + 1;
        await em.save(PromotionCampaign, camp);

        grantedAccounts.push(savedAcc);
        items.push({
          accountId: String(savedAcc.id),
          campaignId: String(camp.id),
          campaignCode: camp.code,
          campaignName: camp.name,
          compensationType: 'PAID_ROOM_SERVICE',
          targetId: svcLine.serviceId,
          targetName: svcLine.serviceName,
          compensatedAmount: svcLine.supplementarySupportAmount,
          note: noteText,
        });
      }

      const newlySettledRewardAmount = items.reduce(
        (s, i) => s + i.compensatedAmount,
        0,
      );

      return {
        bookingId: plan.bookingId,
        bookingCode: plan.bookingCode,
        hotelId: plan.hotelId,
        userId: plan.userId,
        settledByStaffId: actor?.id || null,
        settledByRole: operatorRole,
        invoiceImmutable: true,
        originalInvoicePaidAmount: plan.originalInvoicePaidAmount,
        eligible: newlySettledRewardAmount > 0,
        skipReason: newlySettledRewardAmount > 0 ? null : 'ALREADY_FULLY_SETTLED',
        newlySettledRewardAmount,
        alreadyCreditedRewardAmount: plan.alreadyCreditedRewardAmount,
        totalCustomerRewardForBooking:
          plan.alreadyCreditedRewardAmount + newlySettledRewardAmount,
        grantedAccounts,
        items,
      };
    });
  }

  async settleHotelPostPaymentRewards(
    hotelId: string,
    actor: { id: string; role: string },
  ): Promise<HotelPostPaymentRewardBatchResult> {
    const queue = await this.listEligiblePostPaymentRewardBookings(actor, hotelId);
    const results: PostPaymentRewardSettlementResult[] = [];
    let settledBookingsCount = 0;
    let totalNewlySettledRewardAmount = 0;

    for (const candidate of queue.items) {
      if (!candidate.eligibleForNewSettlement) continue;
      const settled = await this.settleBookingPostPaymentReward(
        candidate.bookingId,
        actor,
      );
      results.push(settled);
      if (settled.newlySettledRewardAmount > 0) {
        settledBookingsCount += 1;
        totalNewlySettledRewardAmount += settled.newlySettledRewardAmount;
      }
    }

    return {
      hotelId: String(hotelId),
      evaluatedPaidBookings: queue.items.length,
      settledBookingsCount,
      totalNewlySettledRewardAmount,
      results,
    };
  }
}
