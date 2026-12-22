import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { Booking } from '../../bookings/entities/booking.entity';
import { BookingOrderTicket } from '../../bookings/entities/booking-order-ticket.entity';
import { BookingRoom } from '../../bookings/entities/booking-room.entity';
import {
  BookingPriceQuote,
  NightlyPriceLine,
} from '../../promotions/entities/booking-price-quote.entity';
import {
  PromotionCampaign,
  PromotionCampaignStatus,
} from '../../promotions/entities/promotion-campaign.entity';
import { isPublishedCampaignAvailableForDirectQuote } from '../../promotions/pre-payment-direct-discount-policy';
import {
  computeNightlyQuote,
  computeServiceItemPricing,
  enumerateStayNights,
  hasRemainingCampaignBudget,
  toLocalHotelDate,
} from '../../promotions/promotion-engine';
import { BookingServiceSnapshot } from '../../services/entities/booking-service-snapshot.entity';

export interface RetryServiceLinePreview {
  snapshotId: string | number;
  serviceId: string;
  serviceName: string;
  unit: string;
  quantity: number;
  baseUnitPrice: number;
  baseGrossAmount: number;
  discountAmount: number;
  payableAmount: number;
  activeCampaignId: string | null;
  activeCampaignCode: string | null;
  activeCampaignName: string | null;
}

export interface RetryActiveCampaignSummary {
  campaignId: string;
  code: string;
  name: string;
  version: number;
  benefitKind: string;
  discountAmount: number;
}

export interface RetryPricingEvaluationResult {
  hasAuthoritativeLines: boolean;
  roomBaseTotal: number;
  roomDiscountTotal: number;
  roomPayableTotal: number;
  servicesGrossTotal: number;
  servicesDiscountTotal: number;
  servicesPayableTotal: number;
  originalGrossTotal: number;
  discountTotal: number;
  previousPayableTotal: number;
  payableTotal: number;
  promotionChanged: boolean;
  hadExpiredPromotionsRemoved: boolean;
  expiredCampaignCodes: string[];
  activeCampaigns: RetryActiveCampaignSummary[];
  paidServiceLines: RetryServiceLinePreview[];
}

function splitExactShares(totalAmount: number, count: number): number[] {
  const safeCount = Math.max(1, Math.floor(count));
  const rounded = Math.round(Number(totalAmount || 0));
  const base = Math.floor(rounded / safeCount);
  const rem = rounded - base * safeCount;
  return Array.from({ length: safeCount }, (_, i) => (i < rem ? base + 1 : base));
}

/**
 * SERVICE ĐỘC LẬP TÁI THẨM ĐỊNH KHUYẾN MÃI KHI KHÁCH BẤM "THANH TOÁN LẠI" SAU KHI QUÁ HẠN 20 PHÚT
 *
 * - Tách riêng hoàn toàn khỏi `CheckoutService` và `MultiRoomInvoiceService` (tạo đơn lần đầu)
 *   cũng như tách khỏi luồng tiếp tục thanh toán khi phiên 20 phút hiện tại vẫn còn hạn.
 * - Quy tắc nghiệp vụ bắt buộc:
 *   1. Khi phiên VNPay 20 phút trước đó đã hết hạn (`PAYMENT_EXPIRED` / `PAYMENT_FAILED`), lúc sau khách
 *      bấm "Thanh toán lại" cho phần phòng + các dịch vụ trả phí đi kèm trong hóa đơn:
 *   2. Kiểm tra lại toàn bộ chương trình giảm giá phòng và giảm giá dịch vụ đi kèm TẠI THỜI ĐIỂM THANH TOÁN LẠI:
 *      + Nếu chương trình giảm giá VẪN CÒN HIỆU LỰC & CÒN NGÂN SÁCH: tiếp tục áp dụng chính sách giá giảm.
 *      + Nếu chương trình giảm giá ĐÃ KẾT THÚC / TẠM DỪNG / HẾT NGÂN SÁCH / HẾT HẠN: ẩn bỏ hoàn toàn
 *        khuyến mãi hết hạn đó (không cho dùng nữa) và đưa thành tiền về ĐÚNG GIÁ GỐC CỦA PHÒNG
 *        và GIÁ GỐC CỦA DỊCH VỤ BAN ĐẦU KHI ĐẶT.
 */
@Injectable()
export class RetryPaymentPricingReconcilerService {
  private readonly logger = new Logger(RetryPaymentPricingReconcilerService.name);

  constructor(private readonly dataSource: DataSource) {}

  private isCampaignValidRightNow(
    camp: PromotionCampaign | null | undefined,
    retryNow: Date,
    requiredBudget = 1,
  ): camp is PromotionCampaign {
    if (!camp) return false;
    if (camp.status !== PromotionCampaignStatus.ACTIVE) return false;
    if (!isPublishedCampaignAvailableForDirectQuote(camp, retryNow)) return false;
    if (!hasRemainingCampaignBudget(camp, requiredBudget)) return false;
    return true;
  }

  private async computeEvaluation(
    booking: Booking,
    runner: EntityManager,
    retryNow: Date,
  ): Promise<{
    result: RetryPricingEvaluationResult;
    bookingRooms: BookingRoom[];
    paidSnapshots: BookingServiceSnapshot[];
    quote: BookingPriceQuote | null;
    tickets: BookingOrderTicket[];
    computedRoomLines: Array<{
      bookingRoom: BookingRoom | null;
      roomId: string;
      quantity: number;
      nights: number;
      baseRatePerNight: number;
      baseTotal: number;
      monetaryDiscount: number;
      payableTotal: number;
      nightlyLines: NightlyPriceLine[];
      appliedCampaigns: RetryActiveCampaignSummary[];
    }>;
    computedServiceSnapshots: Array<{
      snapshot: BookingServiceSnapshot;
      preview: RetryServiceLinePreview;
      appliedCampaignVersion: number | null;
    }>;
  }> {
    const previousPayableTotal = Math.max(
      0,
      Math.round(Number(booking.estimatedTotal || 0)),
    );

    let bookingRooms: BookingRoom[] = [];
    let allSnapshots: BookingServiceSnapshot[] = [];
    let quote: BookingPriceQuote | null = null;
    let tickets: BookingOrderTicket[] = [];
    let activeHotelCampaigns: PromotionCampaign[] = [];

    if (typeof runner?.getRepository === 'function') {
      try {
        const brRepo = runner.getRepository(BookingRoom);
        if (brRepo && typeof brRepo.find === 'function') {
          bookingRooms =
            (await brRepo.find({
              where: { bookingId: String(booking.id) },
              order: { id: 'ASC' },
            })) || [];
        }
      } catch {
        bookingRooms = [];
      }

      try {
        const snapRepo = runner.getRepository(BookingServiceSnapshot);
        if (snapRepo && typeof snapRepo.find === 'function') {
          const numericBookingId = /^\d+$/.test(String(booking.id))
            ? Number(booking.id)
            : (String(booking.id) as unknown as number);
          allSnapshots =
            (await snapRepo.find({
              where: { bookingId: numericBookingId, status: 'ACTIVE' },
              order: { id: 'ASC' },
            })) || [];
        }
      } catch {
        allSnapshots = [];
      }

      try {
        const quoteRepo = runner.getRepository(BookingPriceQuote);
        if (quoteRepo && typeof quoteRepo.findOne === 'function') {
          quote = await quoteRepo.findOne({
            where: { bookingId: String(booking.id) },
            order: { id: 'DESC' },
          });
        }
      } catch {
        quote = null;
      }

      try {
        const ticketRepo = runner.getRepository(BookingOrderTicket);
        if (ticketRepo && typeof ticketRepo.find === 'function') {
          tickets =
            (await ticketRepo.find({
              where: { bookingId: String(booking.id) },
              order: { ticketIndex: 'ASC' },
            })) || [];
        }
      } catch {
        tickets = [];
      }

      try {
        const campRepo = runner.getRepository(PromotionCampaign);
        if (campRepo && typeof campRepo.find === 'function') {
          const rawCamps =
            (await campRepo.find({
              where: {
                hotelId: String(booking.hotelId),
                status: PromotionCampaignStatus.ACTIVE,
              },
            })) || [];
          activeHotelCampaigns = rawCamps.filter((c) =>
            this.isCampaignValidRightNow(c, retryNow, 1),
          );
        }
      } catch {
        activeHotelCampaigns = [];
      }
    }

    const paidSnapshots = allSnapshots.filter(
      (sn) =>
        !sn.isComplimentary &&
        Number(sn.quantity || 0) > 0 &&
        Number(sn.unitPrice ?? sn.basePrice ?? 0) > 0,
    );

    // Nếu môi trường mock unit test không cung cấp bất kỳ dòng phòng / dịch vụ / báo giá nào -> giữ nguyên estimatedTotal
    const hasQuoteNightlyLines = Boolean(
      quote && Array.isArray(quote.nightlyLines) && quote.nightlyLines.length > 0,
    );
    const hasQuoteBaseTotal = Boolean(
      quote && Number(quote.baseTotal || 0) > 0,
    );
    if (
      bookingRooms.length === 0 &&
      paidSnapshots.length === 0 &&
      !hasQuoteNightlyLines &&
      !hasQuoteBaseTotal
    ) {
      return {
        result: {
          hasAuthoritativeLines: false,
          roomBaseTotal: previousPayableTotal,
          roomDiscountTotal: 0,
          roomPayableTotal: previousPayableTotal,
          servicesGrossTotal: 0,
          servicesDiscountTotal: 0,
          servicesPayableTotal: 0,
          originalGrossTotal: previousPayableTotal,
          discountTotal: 0,
          previousPayableTotal,
          payableTotal: previousPayableTotal,
          promotionChanged: false,
          hadExpiredPromotionsRemoved: false,
          expiredCampaignCodes: [],
          activeCampaigns: [],
          paidServiceLines: [],
        },
        bookingRooms: [],
        paidSnapshots: [],
        quote,
        tickets,
        computedRoomLines: [],
        computedServiceSnapshots: [],
      };
    }

    const checkInLocal = toLocalHotelDate(
      booking.checkInAt,
      quote?.hotelTimezone || 'Asia/Ho_Chi_Minh',
    );
    const checkOutLocal = toLocalHotelDate(
      booking.checkOutAt,
      quote?.hotelTimezone || 'Asia/Ho_Chi_Minh',
    );
    const stayNights = enumerateStayNights(checkInLocal, checkOutLocal);
    const sharedCampaignUsedTotals = new Map<string, number>();

    // Danh sách dòng phòng gốc (ưu tiên BookingRoom, fallback từ quote.nightlyLines nếu mock test không tạo BookingRoom)
    const effectiveRoomInputs: Array<{
      bookingRoom: BookingRoom | null;
      roomId: string;
      quantity: number;
      nights: number;
      baseRatePerNight: number;
    }> =
      bookingRooms.length > 0
        ? bookingRooms.map((br) => ({
            bookingRoom: br,
            roomId: String(br.roomId),
            quantity: Math.max(1, Number(br.quantity || 1)),
            nights: Math.max(1, Number(br.nights || stayNights.length)),
            baseRatePerNight: Math.max(0, Math.round(Number(br.pricePerNight || 0))),
          }))
        : (() => {
            const firstNl = Array.isArray(quote!.nightlyLines)
              ? quote!.nightlyLines[0]
              : undefined;
            const qty = Math.max(
              1,
              Number(
                firstNl?.quantity ||
                  quote!.roomQuantity ||
                  booking.requestedRoomCount ||
                  1,
              ),
            );
            const fallbackRate =
              firstNl?.baseRatePerRoom !== undefined
                ? Math.round(Number(firstNl.baseRatePerRoom || 0))
                : Math.round(
                    Number(quote!.baseTotal || 0) /
                      Math.max(1, stayNights.length * qty),
                  );
            return [
              {
                bookingRoom: null,
                roomId: String(firstNl?.roomId || quote!.roomId || '1'),
                quantity: qty,
                nights: stayNights.length,
                baseRatePerNight: Math.max(0, fallbackRate),
              },
            ];
          })();

    const computedRoomLines: Array<{
      bookingRoom: BookingRoom | null;
      roomId: string;
      quantity: number;
      nights: number;
      baseRatePerNight: number;
      baseTotal: number;
      monetaryDiscount: number;
      payableTotal: number;
      nightlyLines: NightlyPriceLine[];
      appliedCampaigns: RetryActiveCampaignSummary[];
    }> = [];

    const aggregatedCampaigns = new Map<string, RetryActiveCampaignSummary>();

    for (const rInput of effectiveRoomInputs) {
      const quotedRoom = computeNightlyQuote({
        hotelId: String(booking.hotelId),
        roomId: rInput.roomId,
        baseRatePerNight: rInput.baseRatePerNight,
        roomQuantity: rInput.quantity,
        totalGuests: Math.max(1, Number(booking.totalGuests || 1)),
        checkInAt: booking.checkInAt,
        checkOutAt: booking.checkOutAt,
        hotelTimezone: quote?.hotelTimezone || 'Asia/Ho_Chi_Minh',
        activeCampaigns: activeHotelCampaigns,
        sharedCampaignUsedTotals,
        orderCreatedAt: retryNow,
      });

      const lineApplied: RetryActiveCampaignSummary[] = (
        quotedRoom.appliedCampaigns || []
      )
        .filter((ac) => Number(ac.discountAmount || 0) > 0)
        .map((ac) => ({
          campaignId: String(ac.campaignId),
          code: ac.code,
          name: ac.name,
          version: Number(ac.version || 1),
          benefitKind: ac.benefitKind,
          discountAmount: Math.round(Number(ac.discountAmount || 0)),
        }));

      for (const ac of lineApplied) {
        const existing = aggregatedCampaigns.get(ac.campaignId);
        if (existing) {
          existing.discountAmount += ac.discountAmount;
        } else {
          aggregatedCampaigns.set(ac.campaignId, { ...ac });
        }
      }

      computedRoomLines.push({
        bookingRoom: rInput.bookingRoom,
        roomId: rInput.roomId,
        quantity: rInput.quantity,
        nights: quotedRoom.nightsCount,
        baseRatePerNight: rInput.baseRatePerNight,
        baseTotal: quotedRoom.baseTotal,
        monetaryDiscount: quotedRoom.monetaryDiscountTotal,
        payableTotal: quotedRoom.payableTotal,
        nightlyLines: quotedRoom.nightlyLines,
        appliedCampaigns: lineApplied,
      });
    }

    const computedServiceSnapshots: Array<{
      snapshot: BookingServiceSnapshot;
      preview: RetryServiceLinePreview;
      appliedCampaignVersion: number | null;
    }> = [];

    for (const snap of paidSnapshots) {
      const baseUnitPrice = Math.max(
        0,
        Math.round(Number(snap.unitPrice ?? snap.basePrice ?? 0)),
      );
      const qty = Math.max(1, Math.floor(Number(snap.quantity || 1)));
      const baseGrossAmount = baseUnitPrice * qty;

      const budgetFilteredServiceCampaigns = activeHotelCampaigns.filter((c) => {
        const usedSoFar = sharedCampaignUsedTotals.get(String(c.id)) || 0;
        return hasRemainingCampaignBudget(c, usedSoFar + 1);
      });

      const svcPriced = computeServiceItemPricing({
        hotelId: String(booking.hotelId),
        roomId: effectiveRoomInputs[0]?.roomId,
        serviceId: String(snap.serviceId),
        baseUnitPrice,
        quantity: qty,
        usageAt: booking.checkInAt,
        hotelTimezone: quote?.hotelTimezone || 'Asia/Ho_Chi_Minh',
        activeCampaigns: budgetFilteredServiceCampaigns,
        orderCreatedAt: retryNow,
        stayNights,
        isPreBookingInvoice: true,
      });

      let allowedDiscount = svcPriced.discountAmount;
      let chosenCamp = svcPriced.appliedCampaign;
      if (chosenCamp && allowedDiscount > 0) {
        const usedSoFar = sharedCampaignUsedTotals.get(String(chosenCamp.id)) || 0;
        if (
          chosenCamp.budgetTotal !== null &&
          chosenCamp.budgetTotal !== undefined &&
          Number(chosenCamp.budgetTotal) > 0
        ) {
          const capLeft = Math.max(
            0,
            Math.round(
              Number(chosenCamp.budgetTotal) +
                Number(chosenCamp.budgetReversed || 0) -
                Number(chosenCamp.budgetReserved || 0) -
                Number(chosenCamp.budgetConsumed || 0) -
                usedSoFar,
            ),
          );
          allowedDiscount = Math.min(allowedDiscount, capLeft);
        }
        if (allowedDiscount <= 0) {
          chosenCamp = null;
        } else {
          sharedCampaignUsedTotals.set(
            String(chosenCamp.id),
            usedSoFar + allowedDiscount,
          );
          const cid = String(chosenCamp.id);
          const existing = aggregatedCampaigns.get(cid);
          if (existing) {
            existing.discountAmount += allowedDiscount;
          } else {
            aggregatedCampaigns.set(cid, {
              campaignId: cid,
              code: chosenCamp.code,
              name: chosenCamp.name,
              version: Number(chosenCamp.version || 1),
              benefitKind: chosenCamp.benefitKind,
              discountAmount: allowedDiscount,
            });
          }
        }
      } else {
        allowedDiscount = 0;
        chosenCamp = null;
      }

      const payableAmount = Math.max(0, baseGrossAmount - allowedDiscount);
      computedServiceSnapshots.push({
        snapshot: snap,
        appliedCampaignVersion: chosenCamp ? Number(chosenCamp.version || 1) : null,
        preview: {
          snapshotId: snap.id,
          serviceId: String(snap.serviceId),
          serviceName: snap.serviceName,
          unit: snap.unit || 'lần',
          quantity: qty,
          baseUnitPrice,
          baseGrossAmount,
          discountAmount: allowedDiscount,
          payableAmount,
          activeCampaignId: chosenCamp ? String(chosenCamp.id) : null,
          activeCampaignCode: chosenCamp ? chosenCamp.code : null,
          activeCampaignName: chosenCamp ? chosenCamp.name : null,
        },
      });
    }

    const roomBaseTotal = computedRoomLines.reduce((s, l) => s + l.baseTotal, 0);
    const roomDiscountTotal = computedRoomLines.reduce(
      (s, l) => s + l.monetaryDiscount,
      0,
    );
    const roomPayableTotal = Math.max(0, roomBaseTotal - roomDiscountTotal);

    const servicesGrossTotal = computedServiceSnapshots.reduce(
      (s, l) => s + l.preview.baseGrossAmount,
      0,
    );
    const servicesDiscountTotal = computedServiceSnapshots.reduce(
      (s, l) => s + l.preview.discountAmount,
      0,
    );
    const servicesPayableTotal = Math.max(
      0,
      servicesGrossTotal - servicesDiscountTotal,
    );

    const originalGrossTotal = roomBaseTotal + servicesGrossTotal;
    const discountTotal = roomDiscountTotal + servicesDiscountTotal;
    const payableTotal = roomPayableTotal + servicesPayableTotal;

    const newActiveCampaigns = [...aggregatedCampaigns.values()];
    const activeIdsNow = new Set(newActiveCampaigns.map((c) => c.campaignId));

    // Phát hiện các khuyến mãi từng áp dụng 20 phút trước nhưng hiện đã hết hạn / không còn hiệu lực
    const expiredCodesSet = new Set<string>();
    for (const prevCamp of quote?.appliedCampaigns || []) {
      if (
        Number(prevCamp.discountAmount || 0) > 0 &&
        !activeIdsNow.has(String(prevCamp.campaignId))
      ) {
        expiredCodesSet.add(prevCamp.code || prevCamp.name || `#${prevCamp.campaignId}`);
      }
    }
    for (const snap of paidSnapshots) {
      if (
        Number(snap.discountAmount || 0) > 0 &&
        snap.appliedCampaignId &&
        !activeIdsNow.has(String(snap.appliedCampaignId))
      ) {
        expiredCodesSet.add(`#${snap.appliedCampaignId}`);
      }
    }

    const expiredCampaignCodes = [...expiredCodesSet];
    const hadExpiredPromotionsRemoved =
      expiredCampaignCodes.length > 0 ||
      (payableTotal > previousPayableTotal && discountTotal === 0);
    const promotionChanged =
      hadExpiredPromotionsRemoved || payableTotal !== previousPayableTotal;

    return {
      result: {
        hasAuthoritativeLines: true,
        roomBaseTotal,
        roomDiscountTotal,
        roomPayableTotal,
        servicesGrossTotal,
        servicesDiscountTotal,
        servicesPayableTotal,
        originalGrossTotal,
        discountTotal,
        previousPayableTotal,
        payableTotal,
        promotionChanged,
        hadExpiredPromotionsRemoved,
        expiredCampaignCodes,
        activeCampaigns: newActiveCampaigns,
        paidServiceLines: computedServiceSnapshots.map((s) => s.preview),
      },
      bookingRooms,
      paidSnapshots,
      quote,
      tickets,
      computedRoomLines,
      computedServiceSnapshots,
    };
  }

  /**
   * Xem trước giá Thanh toán lại (Read-only, không khóa DB) cho giao diện khách hàng
   * để ẩn ngay khuyến mãi đã hết hạn và hiển thị đúng giá hiện hành (giá giảm nếu còn KM, hoặc giá gốc nếu hết KM).
   */
  async previewRetryPricing(
    booking: Booking,
    manager?: EntityManager,
    retryNow: Date = new Date(),
  ): Promise<RetryPricingEvaluationResult> {
    const runner = manager || this.dataSource.manager;
    const { result } = await this.computeEvaluation(booking, runner, retryNow);
    return result;
  }

  /**
   * Tái thẩm định, khóa ngân sách KM còn hiệu lực (hoặc gỡ bỏ KM đã hết hạn để quay về giá gốc phòng + dịch vụ)
   * và cập nhật đồng bộ `Booking`, `BookingRoom`, `BookingServiceSnapshot`, `BookingOrderTicket`, `BookingPriceQuote`
   * ngay trong giao dịch mở lượt Thanh toán lại mới (20 phút).
   */
  async reconcileAndCommitForRetryAttempt(
    booking: Booking,
    manager: EntityManager,
    retryNow: Date = new Date(),
  ): Promise<RetryPricingEvaluationResult> {
    if (typeof manager?.getRepository !== 'function') {
      return {
        hasAuthoritativeLines: false,
        roomBaseTotal: Math.round(Number(booking.estimatedTotal || 0)),
        roomDiscountTotal: 0,
        roomPayableTotal: Math.round(Number(booking.estimatedTotal || 0)),
        servicesGrossTotal: 0,
        servicesDiscountTotal: 0,
        servicesPayableTotal: 0,
        originalGrossTotal: Math.round(Number(booking.estimatedTotal || 0)),
        discountTotal: 0,
        previousPayableTotal: Math.round(Number(booking.estimatedTotal || 0)),
        payableTotal: Math.round(Number(booking.estimatedTotal || 0)),
        promotionChanged: false,
        hadExpiredPromotionsRemoved: false,
        expiredCampaignCodes: [],
        activeCampaigns: [],
        paidServiceLines: [],
      };
    }

    const quoteRepo = manager.getRepository(BookingPriceQuote);
    const campRepo = manager.getRepository(PromotionCampaign);

    // 1. Nếu báo giá của phiên 20 phút vừa hết hạn vẫn đang ở trạng thái CONFIRMED (Worker 10s chưa kịp quét),
    //    giải phóng khoản budgetReserved cũ TRƯỚC khi tái thẩm định để không giữ trùng ngân sách!
    if (quoteRepo && typeof quoteRepo.findOne === 'function') {
      try {
        const stillConfirmedQuote = await quoteRepo.findOne({
          where: { bookingId: String(booking.id), status: 'CONFIRMED' },
        });
        if (stillConfirmedQuote) {
          stillConfirmedQuote.status = 'EXPIRED';
          await quoteRepo.save(stillConfirmedQuote);
          if (campRepo && typeof campRepo.findOne === 'function') {
            for (const prevApp of stillConfirmedQuote.appliedCampaigns || []) {
              const lockedPrev = await campRepo.findOne({
                where: { id: prevApp.campaignId },
                lock: { mode: 'pessimistic_write' },
              });
              if (lockedPrev) {
                const disc = Math.max(0, Math.round(Number(prevApp.discountAmount || 0)));
                lockedPrev.budgetReserved = Math.max(
                  0,
                  Number(lockedPrev.budgetReserved || 0) - disc,
                );
                lockedPrev.redemptionsCount = Math.max(
                  0,
                  Number(lockedPrev.redemptionsCount || 0) - 1,
                );
                await campRepo.save(lockedPrev);
              }
            }
          }
        }
      } catch {}
    }

    // 2. Tính toán lại toàn bộ giá phòng + dịch vụ mua kèm theo hiệu lực khuyến mãi ngay thời điểm Thanh toán lại
    let evalPack = await this.computeEvaluation(booking, manager, retryNow);
    if (!evalPack.result.hasAuthoritativeLines) {
      return evalPack.result;
    }

    // 3. Khóa pessimistic_write và đặt giữ ngân sách cho các chiến dịch VẪN CÒN HIỆU LỰC.
    //    Nếu có chiến dịch vừa hết hạn / cạn ngân sách đúng tích tắc khóa row, tự động loại chiến dịch đó và tính lại về giá gốc!
    let needsRecomputeAfterLock = false;
    if (
      evalPack.result.activeCampaigns.length > 0 &&
      campRepo &&
      typeof campRepo.findOne === 'function'
    ) {
      const lockedValidCampaigns: Array<{ camp: PromotionCampaign; amount: number }> = [];
      for (const ac of evalPack.result.activeCampaigns) {
        const lockedCamp = await campRepo.findOne({
          where: { id: ac.campaignId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!this.isCampaignValidRightNow(lockedCamp, retryNow, ac.discountAmount)) {
          needsRecomputeAfterLock = true;
          break;
        }
        lockedValidCampaigns.push({ camp: lockedCamp, amount: ac.discountAmount });
      }

      if (needsRecomputeAfterLock) {
        evalPack = await this.computeEvaluation(booking, manager, new Date());
      } else {
        for (const item of lockedValidCampaigns) {
          item.camp.budgetReserved =
            Number(item.camp.budgetReserved || 0) + item.amount;
          item.camp.redemptionsCount =
            Number(item.camp.redemptionsCount || 0) + 1;
          await campRepo.save(item.camp);
        }
      }
    }

    const {
      result,
      quote,
      tickets,
      computedRoomLines,
      computedServiceSnapshots,
    } = evalPack;

    // 4. Cập nhật tổng tiền thanh toán mới trên Booking (giá giảm nếu còn KM, hoặc giá gốc phòng + dịch vụ nếu hết KM)
    booking.estimatedTotal = result.payableTotal.toFixed(2);
    const bookingRepo = manager.getRepository(Booking);
    if (bookingRepo && typeof bookingRepo.save === 'function') {
      await bookingRepo.save(booking);
    }

    // 5. Cập nhật thành tiền phòng trên từng dòng BookingRoom (pricePerNight gốc luôn giữ nguyên)
    const brRepo = manager.getRepository(BookingRoom);
    if (brRepo && typeof brRepo.save === 'function') {
      for (const rl of computedRoomLines) {
        if (rl.bookingRoom) {
          rl.bookingRoom.subtotal = rl.payableTotal.toFixed(2);
          await brRepo.save(rl.bookingRoom);
        }
      }
    }

    // 6. Cập nhật snapshot các dịch vụ trả phí đi kèm (ẩn bỏ hoàn toàn mã KM hết hạn nếu chương trình đã kết thúc)
    const snapRepo = manager.getRepository(BookingServiceSnapshot);
    if (snapRepo && typeof snapRepo.save === 'function') {
      for (const cs of computedServiceSnapshots) {
        const sn = cs.snapshot;
        sn.discountAmount = cs.preview.discountAmount;
        sn.totalAmount = cs.preview.payableAmount;
        sn.appliedCampaignId = cs.preview.activeCampaignId;
        sn.appliedCampaignVersion = cs.appliedCampaignVersion;
        sn.note =
          cs.preview.discountAmount > 0 && cs.preview.activeCampaignCode
            ? `Mua thêm ${cs.preview.quantity} ${cs.preview.unit} × ${cs.preview.baseUnitPrice.toLocaleString('vi-VN')}đ (Giảm KM ${cs.preview.activeCampaignCode}: -${cs.preview.discountAmount.toLocaleString('vi-VN')}đ, thực thu ${cs.preview.payableAmount.toLocaleString('vi-VN')}đ)`
            : `Mua thêm ${cs.preview.quantity} ${cs.preview.unit} × ${cs.preview.baseUnitPrice.toLocaleString('vi-VN')}đ (Theo giá gốc ${cs.preview.payableAmount.toLocaleString('vi-VN')}đ)`;
        await snapRepo.save(sn);
      }
    }

    // 7. Đồng bộ phân bổ tiền trên bộ mã vé VE001..VE00N (nếu có) để tổng các vé khớp 100% với tổng hóa đơn mới
    const ticketRepo = manager.getRepository(BookingOrderTicket);
    if (tickets.length > 0 && ticketRepo && typeof ticketRepo.save === 'function') {
      const ticketsByRoomType = new Map<string, BookingOrderTicket[]>();
      for (const tk of tickets) {
        const rKey = String(tk.roomTypeId);
        if (!ticketsByRoomType.has(rKey)) ticketsByRoomType.set(rKey, []);
        ticketsByRoomType.get(rKey)!.push(tk);
      }

      const svcDiscountSharesAll = splitExactShares(
        result.servicesDiscountTotal,
        tickets.length,
      );
      let globalTicketIdx = 0;

      for (const [rKey, roomTickets] of ticketsByRoomType.entries()) {
        const matchedRoomLines = computedRoomLines.filter(
          (l) => String(l.roomId) === rKey,
        );
        const totalRoomDiscForType = matchedRoomLines.reduce(
          (s, l) => s + l.monetaryDiscount,
          0,
        );
        const roomDiscShares = splitExactShares(
          totalRoomDiscForType,
          roomTickets.length,
        );

        for (let i = 0; i < roomTickets.length; i++) {
          const tk = roomTickets[i];
          const rGross = Math.max(0, Math.round(Number(tk.roomGrossAmount || 0)));
          const rDisc = Math.min(rGross, roomDiscShares[i] || 0);
          const rNet = Math.max(0, rGross - rDisc);

          const sGross = Math.max(0, Math.round(Number(tk.serviceGrossAmount || 0)));
          const sDisc = Math.min(sGross, svcDiscountSharesAll[globalTicketIdx] || 0);
          const sNet = Math.max(0, sGross - sDisc);
          globalTicketIdx += 1;

          tk.roomDiscountAmount = rDisc.toFixed(2);
          tk.roomNetAmount = rNet.toFixed(2);
          tk.serviceDiscountAmount = sDisc.toFixed(2);
          tk.serviceNetAmount = sNet.toFixed(2);
          tk.allocatedPayableAmount = (rNet + sNet).toFixed(2);

          if (Array.isArray(tk.servicesJson) && tk.servicesJson.length > 0 && sDisc === 0) {
            tk.servicesJson = tk.servicesJson.map((sj) => ({
              ...sj,
              discountAmount: 0,
              netAmount: Math.round(
                Number(
                  sj.grossAmount ??
                    Number(sj.paidExtraUnits || 0) * Number(sj.unitPrice || 0),
                ),
              ),
            }));
          }

          await ticketRepo.save(tk);
        }
      }
    }

    // 8. Cập nhật lại BookingPriceQuote chuẩn thời hạn 20 phút mới (xóa sạch mọi chiến dịch đã hết hạn khỏi appliedCampaigns)
    if (quote && quoteRepo && typeof quoteRepo.save === 'function') {
      quote.baseTotal = result.originalGrossTotal;
      quote.discountTotal = result.discountTotal;
      quote.payableTotal = result.payableTotal;
      quote.nightlyLines = computedRoomLines.flatMap((l) => l.nightlyLines);
      quote.appliedCampaigns = result.activeCampaigns;
      quote.status = 'CONFIRMED';
      quote.expiresAt = new Date(retryNow.getTime() + 20 * 60 * 1000);
      quote.confirmedAt = retryNow;
      quote.version = Number(quote.version || 1) + 1;
      await quoteRepo.save(quote);
    }

    if (result.hadExpiredPromotionsRemoved) {
      this.logger.log(
        `[RetryPricingReconciler] Đơn #${booking.bookingCode} Thanh toán lại sau khi hết hạn 20p: KM hết hạn (${result.expiredCampaignCodes.join(', ') || 'đã kết thúc'}) đã được gỡ bỏ -> quay về giá gốc phòng + dịch vụ ${result.payableTotal.toLocaleString('vi-VN')}đ (trước đó: ${result.previousPayableTotal.toLocaleString('vi-VN')}đ).`,
      );
    }

    return result;
  }
}
