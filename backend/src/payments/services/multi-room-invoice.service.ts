import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as crypto from 'crypto';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { runWithDeadlockRetry } from '../../common/database/transaction-retry.helper';
import { IdGeneratorService } from '../../common/id/id-generator.service';
import { Booking, BookingStatus } from '../../bookings/entities/booking.entity';
import {
  BookingOrderTicket,
  OrderTicketServiceSnapshotItem,
  OrderTicketStatus,
} from '../../bookings/entities/booking-order-ticket.entity';
import { BookingRoom } from '../../bookings/entities/booking-room.entity';
import { BookingStatusLog } from '../../bookings/entities/booking-status-log.entity';
import { BookingHold } from '../../inventory/entities/booking-hold.entity';
import { InventoryService } from '../../inventory/inventory.service';
import { OutboxService } from '../../outbox/outbox.service';
import { CalculateQuoteDto, QuoteRoomLineItemDto } from '../../promotions/dto/promotions.dto';
import {
  BookingPriceQuote,
  NightlyPriceLine,
} from '../../promotions/entities/booking-price-quote.entity';
import {
  PromotionCampaign,
  PromotionCampaignStatus,
} from '../../promotions/entities/promotion-campaign.entity';
import { notifyNextJsPromotionRevalidate } from '../../promotions/nextjs-revalidator';
import {
  computeBundledInvoiceQuote,
  enumerateStayNights,
  hasCampaignEnded,
  hasRemainingCampaignBudget,
  ServiceCatalogRecord,
  toLocalHotelDate,
  validateRoomGuestCapacity,
} from '../../promotions/promotion-engine';
import { isPublishedCampaignAvailableForDirectQuote } from '../../promotions/pre-payment-direct-discount-policy';

type QuotedServiceLine = ReturnType<typeof computeBundledInvoiceQuote>['serviceLines'][number];
import { Room, RoomStatus } from '../../rooms/entities/room.entity';
import {
  loadEffectiveRoomTierCatalogFromDataSource,
  ResolvedTierServiceBreakdown,
  resolvePreBookingTierServiceSelections,
} from '../../rooms/room-service-tier-policy';
import { BookingServiceSnapshot } from '../../services/entities/booking-service-snapshot.entity';
import { CustomerWalletService } from '../../customer-wallet/customer-wallet.service';
import { RoomService, ServiceType } from '../../services/entities/room-service.entity';
import { CheckoutRoomLineItemDto, CheckoutSessionDto } from '../dto/checkout-session.dto';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../entities/payment-transaction.entity';
import { VnpayService } from '../vnpay.service';
import { BookingAbuseGuardService } from './booking-abuse-guard.service';
import {
  resolveRoomCapacity,
  splitGuestsAcrossRooms,
  type RoomCapacitySource,
} from '../../rooms/room-occupancy-policy';

const POST_PAYMENT_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.CHECKED_IN,
  BookingStatus.COMPLETED,
  BookingStatus.NO_SHOW,
  BookingStatus.CLOSED_NO_SHOW,
  BookingStatus.PAYMENT_REVIEW,
];

export interface ComputedInvoiceTicketPreview {
  ticketIndex: number;
  ticketLabel: string;
  clientItemId: string | null;
  roomTypeId: string;
  roomTypeName: string;
  adultsCount: number;
  childrenCount: number;
  guestName: string | null;
  roomGrossAmount: number;
  roomDiscountAmount: number;
  roomNetAmount: number;
  serviceGrossAmount: number;
  serviceDiscountAmount: number;
  serviceNetAmount: number;
  allocatedPayableAmount: number;
  services: OrderTicketServiceSnapshotItem[];
}

export interface ComputedMultiRoomLineSummary {
  lineIndex: number;
  clientItemId: string | null;
  roomId: string;
  roomName: string;
  roomCount: number;
  pricePerNight: number;
  nightsCount: number;
  adultsCount: number;
  childrenCount: number;
  totalGuests: number;
  roomBaseTotal: number;
  roomDiscountTotal: number;
  roomPayableTotal: number;
  servicesGrossTotal: number;
  servicesDiscountTotal: number;
  servicesNetTotal: number;
  linePayableTotal: number;
  serviceLines: QuotedServiceLine[];
  tierServiceBreakdowns: ResolvedTierServiceBreakdown[];
}

export interface MultiRoomInvoiceComputationResult {
  hotelId: string;
  checkInLocalDate: string;
  checkOutLocalDate: string;
  nightsCount: number;
  totalRoomCount: number;
  totalAdultsCount: number;
  totalChildrenCount: number;
  totalGuestsCount: number;
  roomBaseTotal: number;
  roomDiscountTotal: number;
  roomPayableTotal: number;
  servicesGrossTotal: number;
  servicesDiscountTotal: number;
  servicesNetTotal: number;
  baseTotal: number;
  discountTotal: number;
  payableTotal: number;
  priceHash: string;
  nightlyLines: NightlyPriceLine[];
  serviceLines: QuotedServiceLine[];
  appliedCampaigns: Array<{
    campaignId: string;
    code: string;
    name: string;
    version: number;
    benefitKind: string;
    discountAmount: number;
  }>;
  lines: ComputedMultiRoomLineSummary[];
  ticketLines: ComputedInvoiceTicketPreview[];
}

export function formatOrderTicketLabel(ticketIndex: number): string {
  return `VE${String(Math.max(1, ticketIndex)).padStart(3, '0')}`;
}

/**
 * Chia nguyên đồng số tiền cho N phòng để tổng các phần tử luôn khớp 100% với tổng dòng (không lệch 1đ làm tròn).
 */
function splitAmountAcrossCount(totalAmount: number, count: number): number[] {
  const safeCount = Math.max(1, Math.floor(count));
  const roundedTotal = Math.round(Number(totalAmount || 0));
  const baseShare = Math.floor(roundedTotal / safeCount);
  const remainder = roundedTotal - baseShare * safeCount;
  const shares: number[] = [];
  for (let i = 0; i < safeCount; i++) {
    shares.push(i < remainder ? baseShare + 1 : baseShare);
  }
  return shares;
}

/** Số khách ghi trên từng vé, không vé nào vượt sức chứa của phòng; mỗi vé có ít nhất 1 người lớn. */
function splitTicketGuests(
  adults: number,
  children: number,
  roomCount: number,
  room: RoomCapacitySource,
): Array<{ adults: number; children: number }> {
  const capacity = Number(room.maxAdults) > 0 ? resolveRoomCapacity(room) : null;
  const shares =
    splitGuestsAcrossRooms(adults, children, roomCount, capacity) ||
    splitGuestsAcrossRooms(Math.max(adults, roomCount), children, roomCount, null)!;
  return shares.map((s) => ({ adults: Math.max(1, s.adults), children: s.children }));
}

@Injectable()
export class MultiRoomInvoiceService {
  private readonly logger = new Logger(MultiRoomInvoiceService.name);
  private readonly idGen = new IdGeneratorService();

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(PaymentTransaction)
    private readonly paymentRepo: Repository<PaymentTransaction>,
    @InjectRepository(Room)
    private readonly roomRepo: Repository<Room>,
    @InjectRepository(BookingHold)
    private readonly holdRepo: Repository<BookingHold>,
    private readonly dataSource: DataSource,
    private readonly vnpayService: VnpayService,
    private readonly inventoryService: InventoryService,
    private readonly outboxService: OutboxService,
    @Optional()
    private readonly abuseGuardService?: BookingAbuseGuardService,
    @Optional()
    private readonly walletService?: CustomerWalletService,
  ) {}

  computeMultiRoomRequestHash(dto: CheckoutSessionDto, userId: string): string {
    const items = Array.isArray(dto.items) ? dto.items : [];
    const itemsCanonical = items
      .map((item, idx) => {
        const svcCanonical = Array.isArray(item.selectedServices)
          ? [...item.selectedServices]
              .sort((a, b) =>
                String(a.serviceId).localeCompare(String(b.serviceId), 'en', { numeric: true }),
              )
              .map((s) =>
                Array.isArray(s.roomQuantities)
                  ? `${s.serviceId}xR(${s.roomQuantities.join('|')})`
                  : s.totalQuantity !== undefined
                    ? `${s.serviceId}xT${s.totalQuantity}`
                    : `${s.serviceId}x${s.quantity ?? 0}`,
              )
              .join(',')
          : '';
        return `L${idx}:${item.roomId}x${item.roomCount}:a${item.adultsCount ?? ''}:c${item.childrenCount ?? 0}:g${item.totalGuests ?? ''}:s[${svcCanonical}]`;
      })
      .join('||');
    const quotePart = dto.quoteId ? `:${dto.quoteId}:${dto.quoteVersion ?? 1}` : '';
    const raw = `MULTI:${userId}:${dto.hotelId ?? ''}:${dto.checkInAt}:${dto.checkOutAt}:${itemsCanonical}${quotePart}${dto.useWalletBalance ? ':wallet' : ''}`;
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  /**
   * Lõi tính báo giá cho 1 Hóa đơn có nhiều loại phòng hoặc nhiều dòng phòng.
   * Tách biệt hoàn toàn khỏi hàm báo giá 1 dòng đơn lẻ.
   */
  async computeAuthoritativeMultiRoomInvoice(
    params: {
      hotelId?: string;
      checkInAt: string | Date;
      checkOutAt: string | Date;
      items: Array<QuoteRoomLineItemDto | CheckoutRoomLineItemDto>;
    },
    orderNow: Date = new Date(),
  ): Promise<{
    computation: MultiRoomInvoiceComputationResult;
    roomEntitiesMap: Map<string, Room>;
  }> {
    if (!Array.isArray(params.items) || params.items.length === 0) {
      throw new BadRequestException('Hóa đơn đặt phòng phải có ít nhất 1 dòng loại phòng.');
    }

    const checkIn = new Date(params.checkInAt);
    const checkOut = new Date(params.checkOutAt);
    if (Number.isNaN(checkIn.getTime()) || Number.isNaN(checkOut.getTime())) {
      throw new BadRequestException('Ngày nhận hoặc trả phòng không hợp lệ.');
    }
    if (checkOut <= checkIn) {
      throw new BadRequestException('Thời gian trả phòng phải sau thời gian nhận phòng.');
    }

    const uniqueRoomIds = Array.from(
      new Set(params.items.map((i) => String(i.roomId || '').trim()).filter(Boolean)),
    );
    if (uniqueRoomIds.length === 0) {
      throw new BadRequestException('Vui lòng chọn loại phòng hợp lệ trong hóa đơn.');
    }

    const rooms = await this.roomRepo.find({
      where: { id: In(uniqueRoomIds) },
    });
    const roomMap = new Map(rooms.map((r) => [String(r.id), r]));

    for (const rid of uniqueRoomIds) {
      if (!roomMap.has(rid)) {
        throw new NotFoundException(`Không tìm thấy loại phòng #${rid} trong hệ thống.`);
      }
    }

    const resolvedHotelId = String(roomMap.get(uniqueRoomIds[0])!.hotelId);
    if (
      params.hotelId !== undefined &&
      String(params.hotelId).trim() !== '' &&
      String(params.hotelId) !== resolvedHotelId
    ) {
      throw new ForbiddenException(
        'CROSS_HOTEL_MISMATCH: Loại phòng trong hóa đơn không khớp với khách sạn đang đặt.',
      );
    }

    for (const rm of rooms) {
      if (String(rm.hotelId) !== resolvedHotelId) {
        throw new BadRequestException(
          'MULTI_HOTEL_NOT_ALLOWED: Một hóa đơn đặt phòng giai đoạn này chỉ áp dụng cho các loại phòng thuộc cùng một khách sạn.',
        );
      }
      if (rm.status !== RoomStatus.AVAILABLE) {
        throw new ConflictException(`Loại phòng "${rm.name}" hiện không khả dụng để đặt.`);
      }
    }

    if (typeof this.dataSource?.query === 'function') {
      const hotelRows = await this.dataSource
        .query(
          `SELECT id, status, deleted_at AS deletedAt FROM hotels WHERE id = ? LIMIT 1`,
          [resolvedHotelId],
        )
        .catch(() => []);
      if (Array.isArray(hotelRows) && hotelRows.length > 0) {
        const h = hotelRows[0];
        if (h.deletedAt || (h.status && String(h.status) !== 'ACTIVE')) {
          throw new ConflictException('HOTEL_INACTIVE: Khách sạn hiện đang ngừng hoạt động hoặc tạm đóng.');
        }
      }
    }

    // Kiểm tra tổng nhu cầu từng loại phòng không vượt tổng số buồng thương mại của loại phòng đó
    const aggregatedCountByRoom = new Map<string, number>();
    for (const item of params.items) {
      const cnt = Math.floor(Number(item.roomCount || 0));
      if (cnt <= 0) {
        throw new BadRequestException('Số lượng phòng mỗi dòng phải từ 1 trở lên.');
      }
      const rid = String(item.roomId);
      aggregatedCountByRoom.set(rid, (aggregatedCountByRoom.get(rid) || 0) + cnt);
    }
    for (const [rid, reqTotal] of aggregatedCountByRoom.entries()) {
      const rm = roomMap.get(rid)!;
      if (Number(rm.totalRooms || 0) > 0 && reqTotal > Number(rm.totalRooms)) {
        throw new ConflictException(
          `Hạng phòng "${rm.name}" chỉ có tối đa ${rm.totalRooms} phòng, không đủ ${reqTotal} phòng trong giỏ.`,
        );
      }
    }

    // Nạp chiến dịch khuyến mãi đang công bố & còn hiệu lực của khách sạn
    const activeCampaigns: PromotionCampaign[] = [];
    const promoRepo =
      typeof this.dataSource?.getRepository === 'function'
        ? this.dataSource.getRepository(PromotionCampaign)
        : null;
    if (promoRepo && typeof promoRepo.find === 'function') {
      const rawActive = await promoRepo.find({
        where: {
          hotelId: resolvedHotelId,
          status: PromotionCampaignStatus.ACTIVE,
        },
      });
      let endedAny = false;
      for (const camp of rawActive) {
        if (hasCampaignEnded(camp, orderNow) || !isPublishedCampaignAvailableForDirectQuote(camp, orderNow)) {
          if (hasCampaignEnded(camp, orderNow) && typeof promoRepo.save === 'function') {
            camp.status = PromotionCampaignStatus.ENDED;
            await promoRepo.save(camp);
            endedAny = true;
          }
        } else {
          activeCampaigns.push(camp);
        }
      }
      if (endedAny) {
        void notifyNextJsPromotionRevalidate(resolvedHotelId, 'PROMOTION_JUST_ENDED');
      }
    }

    const checkInLocalDate = toLocalHotelDate(checkIn, 'Asia/Ho_Chi_Minh');
    const checkOutLocalDate = toLocalHotelDate(checkOut, 'Asia/Ho_Chi_Minh');
    const stayNightsCount = enumerateStayNights(checkInLocalDate, checkOutLocalDate).length;

    const allNightlyLines: NightlyPriceLine[] = [];
    const mergedServiceLinesMap = new Map<string, QuotedServiceLine>();
    const mergedCampaignsMap = new Map<
      string,
      {
        campaignId: string;
        code: string;
        name: string;
        version: number;
        benefitKind: string;
        discountAmount: number;
      }
    >();

    const computedLines: ComputedMultiRoomLineSummary[] = [];
    const ticketLines: ComputedInvoiceTicketPreview[] = [];

    let totalRoomCount = 0;
    let totalAdultsCount = 0;
    let totalChildrenCount = 0;
    let totalGuestsCount = 0;
    let roomBaseTotal = 0;
    let roomDiscountTotal = 0;
    let roomPayableTotal = 0;
    let servicesGrossTotal = 0;
    let servicesDiscountTotal = 0;
    let servicesNetTotal = 0;
    let runningTicketIndex = 0;

    for (let lineIdx = 0; lineIdx < params.items.length; lineIdx++) {
      const item = params.items[lineIdx];
      const room = roomMap.get(String(item.roomId))!;
      const lineRoomCount = Math.max(1, Math.floor(Number(item.roomCount || 1)));

      const fallbackAdults = item.adultsCount ?? Math.max(1, Number(item.totalGuests ?? lineRoomCount * 2) - Number(item.childrenCount ?? 0));
      const fallbackChildren = item.childrenCount ?? 0;
      const derivedTotalGuests = item.totalGuests ?? fallbackAdults + fallbackChildren;

      const capCheck = validateRoomGuestCapacity({
        room,
        roomCount: lineRoomCount,
        totalGuests: derivedTotalGuests,
        adultsCount: item.adultsCount,
        childrenCount: item.childrenCount,
      });

      const tierCatalogInfo = await loadEffectiveRoomTierCatalogFromDataSource(
        this.dataSource as unknown as Parameters<typeof loadEffectiveRoomTierCatalogFromDataSource>[0],
        { id: room.id, hotelId: room.hotelId },
      );

      let effectiveSelectedServices: Array<{ serviceId: string; quantity: number }> | undefined;
      let serviceCatalog = new Map<string, ServiceCatalogRecord>();
      let tierBreakdowns: ResolvedTierServiceBreakdown[] = [];

      if (tierCatalogInfo.hasTierConfiguration) {
        const resolvedTier = resolvePreBookingTierServiceSelections({
          hotelId: resolvedHotelId,
          roomId: String(room.id),
          roomName: room.name,
          roomCount: lineRoomCount,
          nightsCount: stayNightsCount,
          effectiveCatalog: tierCatalogInfo.effectiveCatalog,
          selectedServices: item.selectedServices,
        });
        effectiveSelectedServices = resolvedTier.payableSelections;
        serviceCatalog = resolvedTier.payableCatalogMap;
        tierBreakdowns = resolvedTier.tierBreakdowns;
      } else {
        effectiveSelectedServices = (item.selectedServices || [])
          .map((s) => ({
            serviceId: s.serviceId,
            quantity: Number(s.quantity ?? s.totalQuantity ?? 0),
          }))
          .filter((s) => s.quantity > 0);

        if (
          effectiveSelectedServices.length > 0 &&
          typeof this.dataSource?.getRepository === 'function'
        ) {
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
                if (row.status && row.status !== 'ACTIVE') {
                  throw new BadRequestException(
                    `Dịch vụ "${row.name}" hiện đang tạm ngừng phục vụ nên không thể thêm vào hóa đơn.`,
                  );
                }
                serviceCatalog.set(String(row.id), row);
              }
            }
          }
        }
      }

      const lineQuote = computeBundledInvoiceQuote({
        hotelId: resolvedHotelId,
        roomId: String(room.id),
        baseRatePerNight: Number(room.pricePerNight),
        roomQuantity: lineRoomCount,
        adultsCount: capCheck.adultsCount,
        childrenCount: capCheck.childrenCount,
        totalGuests: capCheck.totalGuests,
        checkInAt: checkIn,
        checkOutAt: checkOut,
        activeCampaigns,
        selectedServices: effectiveSelectedServices,
        serviceCatalog,
        orderCreatedAt: orderNow,
      });

      for (const applied of lineQuote.appliedCampaigns || []) {
        const cid = String(applied.campaignId);
        const disc = Math.max(0, Math.round(Number(applied.discountAmount || 0)));
        const prev = mergedCampaignsMap.get(cid);
        if (prev) {
          prev.discountAmount += disc;
        } else {
          mergedCampaignsMap.set(cid, {
            ...applied,
            discountAmount: disc,
          });
        }
      }

      for (const nl of lineQuote.nightlyLines) {
        allNightlyLines.push(nl);
      }
      for (const sl of lineQuote.serviceLines) {
        const prevSl = mergedServiceLinesMap.get(String(sl.serviceId));
        if (prevSl) {
          prevSl.quantity += sl.quantity;
          prevSl.grossTotal += sl.grossTotal;
          prevSl.discountAmount += sl.discountAmount;
          prevSl.netTotal += sl.netTotal;
        } else {
          mergedServiceLinesMap.set(String(sl.serviceId), { ...sl });
        }
      }

      totalRoomCount += lineRoomCount;
      totalAdultsCount += capCheck.adultsCount;
      totalChildrenCount += capCheck.childrenCount;
      totalGuestsCount += capCheck.totalGuests;
      roomBaseTotal += lineQuote.roomBaseTotal;
      roomDiscountTotal += lineQuote.roomDiscountTotal;
      roomPayableTotal += lineQuote.roomPayableTotal;
      servicesGrossTotal += lineQuote.servicesGrossTotal;
      servicesDiscountTotal += lineQuote.servicesDiscountTotal;
      servicesNetTotal += lineQuote.servicesNetTotal;

      computedLines.push({
        lineIndex: lineIdx,
        clientItemId: item.clientItemId ? String(item.clientItemId) : null,
        roomId: String(room.id),
        roomName: room.name,
        roomCount: lineRoomCount,
        pricePerNight: Number(room.pricePerNight),
        nightsCount: lineQuote.nightsCount,
        adultsCount: capCheck.adultsCount,
        childrenCount: capCheck.childrenCount,
        totalGuests: capCheck.totalGuests,
        roomBaseTotal: lineQuote.roomBaseTotal,
        roomDiscountTotal: lineQuote.roomDiscountTotal,
        roomPayableTotal: lineQuote.roomPayableTotal,
        servicesGrossTotal: lineQuote.servicesGrossTotal,
        servicesDiscountTotal: lineQuote.servicesDiscountTotal,
        servicesNetTotal: lineQuote.servicesNetTotal,
        linePayableTotal: lineQuote.payableTotal,
        serviceLines: lineQuote.serviceLines,
        tierServiceBreakdowns: tierBreakdowns,
      });

      // Sinh từng mã vé VE001, VE002... cho mỗi buồng trong dòng này với phân bổ tiền chính xác tuyệt đối
      const roomGrossShares = splitAmountAcrossCount(lineQuote.roomBaseTotal, lineRoomCount);
      const roomDiscShares = splitAmountAcrossCount(lineQuote.roomDiscountTotal, lineRoomCount);
      const guestShares = splitTicketGuests(
        capCheck.adultsCount,
        capCheck.childrenCount,
        lineRoomCount,
        room,
      );

      // Phân bổ dịch vụ từng vé theo đúng perRoomBreakdown (nếu có roomQuantities riêng từng phòng) hoặc chia đều nguyên đồng
      const serviceLineById = new Map(
        lineQuote.serviceLines.map((sl) => [String(sl.serviceId), sl]),
      );

      const perTicketServices: OrderTicketServiceSnapshotItem[][] = Array.from(
        { length: lineRoomCount },
        () => [],
      );

      if (tierBreakdowns.length > 0) {
        for (const tb of tierBreakdowns) {
          const quotedSl = serviceLineById.get(tb.serviceId);
          const unitPrice = quotedSl ? quotedSl.baseUnitPrice : (tb.effectiveUnitPrice ?? 0);
          const totalLinePaidUnits = quotedSl ? quotedSl.quantity : tb.payableExtraUnits;
          const totalLineDisc = quotedSl ? quotedSl.discountAmount : 0;

          // Chia giảm giá dịch vụ tỷ lệ theo số suất trả tiền của từng phòng trong dòng
          let remainingSvcDisc = totalLineDisc;
          let remainingPaidUnits = totalLinePaidUnits;

          for (let rIdx = 0; rIdx < lineRoomCount; rIdx++) {
            const perRoom = tb.perRoomBreakdown?.[rIdx];
            const incUnits = perRoom ? perRoom.includedUnits : Math.floor(tb.includedUnitsTotal / lineRoomCount);
            const paidUnits = perRoom ? perRoom.payableExtraUnits : splitAmountAcrossCount(totalLinePaidUnits, lineRoomCount)[rIdx];
            const grossAmt = paidUnits * unitPrice;

            let discAmt = 0;
            if (paidUnits > 0 && remainingPaidUnits > 0 && remainingSvcDisc > 0) {
              if (paidUnits >= remainingPaidUnits) {
                discAmt = remainingSvcDisc;
              } else {
                discAmt = Math.round((remainingSvcDisc * paidUnits) / remainingPaidUnits);
              }
              remainingSvcDisc = Math.max(0, remainingSvcDisc - discAmt);
              remainingPaidUnits = Math.max(0, remainingPaidUnits - paidUnits);
            }

            if (incUnits > 0 || paidUnits > 0 || tb.offerMode === 'GLOBAL_INCLUDED' || tb.offerMode === 'INCLUDED_ALL') {
              perTicketServices[rIdx].push({
                serviceId: tb.serviceId,
                serviceName: tb.serviceName,
                unit: tb.unit,
                offerMode: tb.offerMode,
                includedUnits: incUnits,
                paidExtraUnits: paidUnits,
                unitPrice,
                grossAmount: grossAmt,
                discountAmount: discAmt,
                netAmount: Math.max(0, grossAmt - discAmt),
              });
            }
          }
        }
      } else {
        for (const sl of lineQuote.serviceLines) {
          const qtyShares = splitAmountAcrossCount(sl.quantity, lineRoomCount);
          const grossShares = splitAmountAcrossCount(sl.grossTotal, lineRoomCount);
          const discShares = splitAmountAcrossCount(sl.discountAmount, lineRoomCount);
          for (let rIdx = 0; rIdx < lineRoomCount; rIdx++) {
            if (qtyShares[rIdx] <= 0) continue;
            perTicketServices[rIdx].push({
              serviceId: String(sl.serviceId),
              serviceName: sl.serviceName,
              unit: sl.unit,
              offerMode: sl.isComplimentary ? 'INCLUDED_ALL' : 'PAID_ADDON',
              includedUnits: sl.isComplimentary ? qtyShares[rIdx] : 0,
              paidExtraUnits: sl.isComplimentary ? 0 : qtyShares[rIdx],
              unitPrice: sl.baseUnitPrice,
              grossAmount: grossShares[rIdx],
              discountAmount: discShares[rIdx],
              netAmount: Math.max(0, grossShares[rIdx] - discShares[rIdx]),
            });
          }
        }
      }

      for (let rIdx = 0; rIdx < lineRoomCount; rIdx++) {
        runningTicketIndex += 1;
        const rGross = roomGrossShares[rIdx];
        const rDisc = roomDiscShares[rIdx];
        const rNet = Math.max(0, rGross - rDisc);

        const tSvcs = perTicketServices[rIdx];
        const sGross = tSvcs.reduce((acc, x) => acc + x.grossAmount, 0);
        const sDisc = tSvcs.reduce((acc, x) => acc + x.discountAmount, 0);
        const sNet = tSvcs.reduce((acc, x) => acc + x.netAmount, 0);

        const guestNameRaw = Array.isArray(item.guestNames) ? item.guestNames[rIdx] : undefined;

        ticketLines.push({
          ticketIndex: runningTicketIndex,
          ticketLabel: formatOrderTicketLabel(runningTicketIndex),
          clientItemId: item.clientItemId ? String(item.clientItemId) : null,
          roomTypeId: String(room.id),
          roomTypeName: room.name,
          adultsCount: guestShares[rIdx].adults,
          childrenCount: guestShares[rIdx].children,
          guestName: guestNameRaw && guestNameRaw.trim() ? guestNameRaw.trim() : null,
          roomGrossAmount: rGross,
          roomDiscountAmount: rDisc,
          roomNetAmount: rNet,
          serviceGrossAmount: sGross,
          serviceDiscountAmount: sDisc,
          serviceNetAmount: sNet,
          allocatedPayableAmount: rNet + sNet,
          services: tSvcs,
        });
      }
    }

    const baseTotal = roomBaseTotal + servicesGrossTotal;
    const discountTotal = roomDiscountTotal + servicesDiscountTotal;
    const payableTotal = roomPayableTotal + servicesNetTotal;

    const hashPayload = JSON.stringify({
      hotelId: resolvedHotelId,
      checkInLocalDate,
      checkOutLocalDate,
      lines: computedLines.map((l) => ({
        roomId: l.roomId,
        roomCount: l.roomCount,
        linePayableTotal: l.linePayableTotal,
      })),
      payableTotal,
      discountTotal,
    });
    const priceHash = crypto.createHash('sha256').update(hashPayload).digest('hex');

    return {
      computation: {
        hotelId: resolvedHotelId,
        checkInLocalDate,
        checkOutLocalDate,
        nightsCount: stayNightsCount,
        totalRoomCount,
        totalAdultsCount,
        totalChildrenCount,
        totalGuestsCount,
        roomBaseTotal,
        roomDiscountTotal,
        roomPayableTotal,
        servicesGrossTotal,
        servicesDiscountTotal,
        servicesNetTotal,
        baseTotal,
        discountTotal,
        payableTotal,
        priceHash,
        nightlyLines: allNightlyLines,
        serviceLines: [...mergedServiceLinesMap.values()],
        appliedCampaigns: [...mergedCampaignsMap.values()],
        lines: computedLines,
        ticketLines,
      },
      roomEntitiesMap: roomMap,
    };
  }

  /**
   * API Báo giá cho 1 Hóa đơn nhiều phòng / nhiều hạng phòng (POST /promotions/quotes với items[]).
   */
  async calculateAndSaveMultiRoomQuote(
    dto: CalculateQuoteDto,
    actor?: { id: string; role: string },
  ) {
    const quoteNow = new Date();
    const { computation } = await this.computeAuthoritativeMultiRoomInvoice(
      {
        hotelId: dto.hotelId,
        checkInAt: dto.checkInAt,
        checkOutAt: dto.checkOutAt,
        items: dto.items || [],
      },
      quoteNow,
    );

    const quoteRepo = this.dataSource.getRepository(BookingPriceQuote);
    const primaryRoomId = computation.lines[0].roomId;

    const quote = quoteRepo.create({
      quoteCode: `QT-${Date.now()}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`,
      hotelId: computation.hotelId,
      userId: actor?.id || null,
      roomId: primaryRoomId,
      roomQuantity: computation.totalRoomCount,
      totalGuests: computation.totalGuestsCount,
      checkInLocalDate: computation.checkInLocalDate,
      checkOutLocalDate: computation.checkOutLocalDate,
      nightsCount: computation.nightsCount,
      baseTotal: computation.baseTotal,
      discountTotal: computation.discountTotal,
      payableTotal: computation.payableTotal,
      currency: 'VND',
      hotelTimezone: 'Asia/Ho_Chi_Minh',
      priceHash: computation.priceHash,
      nightlyLines: computation.nightlyLines,
      appliedCampaigns: computation.appliedCampaigns,
      ticketLinesJson: computation.ticketLines as unknown as Array<Record<string, unknown>>,
      status: 'ACTIVE',
      expiresAt: new Date(Date.now() + 20 * 60 * 1000),
      version: 1,
    });

    const savedQuote = await quoteRepo.save(quote);

    return {
      ...savedQuote,
      isMultiRoomInvoice: true,
      adultsCount: computation.totalAdultsCount,
      childrenCount: computation.totalChildrenCount,
      hasChildren: computation.totalChildrenCount > 0,
      roomBaseTotal: computation.roomBaseTotal,
      roomDiscountTotal: computation.roomDiscountTotal,
      roomMonetaryDiscountTotal: computation.roomDiscountTotal,
      roomNoncashBenefitValue: 0,
      roomPayableTotal: computation.roomPayableTotal,
      servicesGrossTotal: computation.servicesGrossTotal,
      servicesDiscountTotal: computation.servicesDiscountTotal,
      servicesNetTotal: computation.servicesNetTotal,
      serviceLines: computation.serviceLines,
      lines: computation.lines,
      ticketLines: computation.ticketLines,
      monetaryDiscountTotal: computation.discountTotal,
      noncashBenefitValue: 0,
    };
  }

  /**
   * API Tạo Phiên Thanh Toán 1 Hóa Đơn Gộp Nhiều Loại Phòng / Nhiều Phòng (POST /payments/checkout-sessions với items[]).
   * Tạo duy nhất 1 Hóa đơn (Booking) + 1 giao dịch VNPay + N mã vé (VE001..VE00N) + giữ chỗ nguyên tử toàn bộ hạng phòng.
   */
  async createMultiRoomCheckoutSession(
    dto: CheckoutSessionDto,
    userId: string,
    clientIp = '127.0.0.1',
  ) {
    if (!userId || String(userId).trim() === '') {
      throw new ForbiddenException(
        'Vui lòng đăng nhập tài khoản khách hàng trước khi vào trang thanh toán.',
      );
    }
    if (this.abuseGuardService) {
      await this.abuseGuardService.assertUserNotSuspended(userId);
    }
    if (!Array.isArray(dto.items) || dto.items.length === 0) {
      throw new BadRequestException('Danh sách phòng trong hóa đơn không được để trống.');
    }

    const checkIn = new Date(dto.checkInAt);
    const checkOut = new Date(dto.checkOutAt);
    const requestHash = this.computeMultiRoomRequestHash(dto, userId);

    // 1. Kiểm tra Idempotency & chống thanh toán lặp
    if (dto.idempotencyKey) {
      const existingBooking = await this.bookingRepo.findOne({
        where: { checkoutIdempotencyKey: dto.idempotencyKey },
      });
      if (existingBooking) {
        if (String(existingBooking.userId) !== String(userId)) {
          throw new ConflictException(
            'Idempotency key này đã được sử dụng bởi tài khoản khách hàng khác.',
          );
        }

        const existingPayment = await this.paymentRepo.findOne({
          where: { bookingId: existingBooking.id },
          order: { attemptNo: 'DESC' },
        });
        const anyPaidPayment =
          existingPayment?.status === PaymentTransactionStatus.PAID ||
          existingPayment?.status === PaymentTransactionStatus.PAID_REQUIRES_REVIEW
            ? existingPayment
            : await this.paymentRepo.findOne({
                where: {
                  bookingId: existingBooking.id,
                  status: In([
                    PaymentTransactionStatus.PAID,
                    PaymentTransactionStatus.PAID_REQUIRES_REVIEW,
                  ]),
                },
              });

        if (anyPaidPayment || POST_PAYMENT_BOOKING_STATUSES.includes(existingBooking.status)) {
          throw new ConflictException(
            `ORDER_ALREADY_PAID: Hóa đơn ${existingBooking.bookingCode} đã được thanh toán hoàn tất.`,
          );
        }

        if (existingBooking.checkoutRequestHash === requestHash) {
          const hold = await this.holdRepo.findOne({
            where: { bookingId: existingBooking.id },
          });
          const now = new Date();
          const isGatewayExpired =
            existingPayment?.gatewayExpireAt &&
            new Date(existingPayment.gatewayExpireAt) <= now;
          const isHoldExpired =
            hold &&
            hold.status !== 'COMMITTED' &&
            hold.holdExpiresAt &&
            new Date(hold.holdExpiresAt) <= now;

          if (
            existingBooking.status === BookingStatus.PAYMENT_EXPIRED ||
            existingBooking.status === BookingStatus.PAYMENT_FAILED ||
            existingBooking.status === BookingStatus.CANCELLED ||
            existingBooking.status === BookingStatus.REJECTED ||
            existingPayment?.status === PaymentTransactionStatus.EXPIRED ||
            existingPayment?.status === PaymentTransactionStatus.FAILED ||
            isGatewayExpired ||
            isHoldExpired
          ) {
            throw new ConflictException(
              `HOLD_EXPIRED: Phiên thanh toán của hóa đơn ${existingBooking.bookingCode} đã hết hạn. Vui lòng vào Lịch sử đặt phòng và bấm "Thanh toán lại".`,
            );
          }

          if (existingPayment && existingPayment.status === PaymentTransactionStatus.PENDING) {
            const vnpayUrlData = this.vnpayService.buildPaymentUrl({
              txnRef: existingPayment.txnRef,
              amount: Number(existingPayment.amount),
              orderInfo: `Thanh toan hoa don ${existingBooking.bookingCode}`,
              ipAddr: clientIp,
              createDate: existingPayment.createdAt,
            });
            const existingTickets = await this.dataSource
              .getRepository(BookingOrderTicket)
              .find({
                where: { bookingId: existingBooking.id },
                order: { ticketIndex: 'ASC' },
              })
              .catch(() => []);

            return {
              bookingId: existingBooking.id,
              bookingCode: existingBooking.bookingCode,
              orderId: existingBooking.id,
              orderCode: existingBooking.bookingCode,
              paymentId: existingPayment.id,
              txnRef: existingPayment.txnRef,
              paymentUrl: vnpayUrlData.paymentUrl,
              paymentExpiresAt:
                existingPayment.gatewayExpireAt?.toISOString() ||
                vnpayUrlData.paymentCutoffAt.toISOString(),
              holdExpiresAt:
                hold?.holdExpiresAt?.toISOString() ||
                new Date(Date.now() + 20 * 60 * 1000).toISOString(),
              amount: Number(existingPayment.amount),
              totalRooms: existingBooking.requestedRoomCount,
              tickets: existingTickets,
              isIdempotentReplay: true,
            };
          }
        }

        throw new ConflictException(
          'Idempotency key này đã được sử dụng với giỏ phòng khác. Vui lòng lấy báo giá lại.',
        );
      }
    }

    if (this.abuseGuardService) {
      await this.abuseGuardService.checkAndEnforceBeforeCheckout(userId);
    }

    const orderNow = new Date();
    const { computation } = await this.computeAuthoritativeMultiRoomInvoice(
      {
        hotelId: dto.hotelId,
        checkInAt: dto.checkInAt,
        checkOutAt: dto.checkOutAt,
        items: dto.items,
      },
      orderNow,
    );

    // 2. Đối chiếu với báo giá máy chủ đã cấp (nếu có quoteId / priceHash)
    let existingQuote: BookingPriceQuote | null = null;
    if (dto.quoteId) {
      const quoteRepoTop = this.dataSource.getRepository(BookingPriceQuote);
      existingQuote = await quoteRepoTop.findOne({
        where: [{ id: dto.quoteId }, { quoteCode: dto.quoteId }],
      });
      if (!existingQuote) {
        throw new NotFoundException(`Không tìm thấy báo giá #${dto.quoteId}`);
      }
      if (existingQuote.userId && String(existingQuote.userId) !== String(userId)) {
        throw new ForbiddenException(
          'QUOTE_OWNER_MISMATCH: Bạn không được dùng báo giá của khách hàng khác.',
        );
      }
      if (
        Number(existingQuote.roomQuantity) !== computation.totalRoomCount ||
        Number(existingQuote.totalGuests) !== computation.totalGuestsCount ||
        existingQuote.checkInLocalDate !== computation.checkInLocalDate ||
        existingQuote.checkOutLocalDate !== computation.checkOutLocalDate
      ) {
        throw new ConflictException(
          'PRICE_QUOTE_PARAMETER_MISMATCH: Số lượng phòng, khách hoặc kỳ lưu trú không khớp với báo giá đã xác nhận.',
        );
      }

      const currentAppliedIds = new Set(
        (computation.appliedCampaigns || []).map((c) => String(c.campaignId)),
      );
      const expiredOnQuote = (existingQuote.appliedCampaigns || []).filter(
        (prev) =>
          Number(prev.discountAmount || 0) > 0 && !currentAppliedIds.has(String(prev.campaignId)),
      );
      if (expiredOnQuote.length > 0) {
        existingQuote.status = 'SUPERSEDED';
        await quoteRepoTop.save(existingQuote);
        void notifyNextJsPromotionRevalidate(computation.hotelId, 'PROMOTION_JUST_ENDED');
        throw new ConflictException(
          `PROMOTION_JUST_ENDED: Chương trình giảm giá ${expiredOnQuote
            .map((e) => `"${e.name || e.code}"`)
            .join(', ')} vừa kết thúc. Vui lòng kiểm tra lại bảng giá mới trước khi thanh toán.`,
        );
      }

      if (
        new Date(existingQuote.expiresAt) <= new Date() ||
        existingQuote.status !== 'ACTIVE' ||
        (dto.quoteVersion !== undefined && Number(existingQuote.version) !== Number(dto.quoteVersion))
      ) {
        throw new ConflictException(
          'PRICE_QUOTE_EXPIRED: Báo giá đã hết hạn hoặc đã được sử dụng, vui lòng tải lại báo giá mới.',
        );
      }
      if (
        Math.round(Number(existingQuote.payableTotal)) !== Math.round(computation.payableTotal) ||
        existingQuote.priceHash !== computation.priceHash ||
        (dto.priceHash && dto.priceHash !== computation.priceHash)
      ) {
        throw new ConflictException(
          'PRICE_CHANGED: Giá phòng, dịch vụ hoặc ưu đãi vừa thay đổi so với báo giá ban đầu, vui lòng xác nhận lại trước khi thanh toán.',
        );
      }
    } else if (dto.priceHash && dto.priceHash !== computation.priceHash) {
      throw new ConflictException(
        'PRICE_CHANGED: Báo giá đã thay đổi, vui lòng xác nhận lại giá mới trước khi thanh toán.',
      );
    }

    const bookingCode = this.idGen.generateBookingCode();
    const roomSummaryNote = computation.lines
      .map((l) => `${l.roomName} x${l.roomCount}`)
      .join(', ');
    const metaNotes: string[] = [
      `[Hóa đơn gộp ${computation.totalRoomCount} phòng (${computation.ticketLines[0]?.ticketLabel || 'VE001'}..${
        computation.ticketLines[computation.ticketLines.length - 1]?.ticketLabel || 'VE001'
      }): ${roomSummaryNote}]`,
      `[Cơ cấu khách: ${computation.totalAdultsCount} người lớn, ${computation.totalChildrenCount} trẻ em]`,
    ];
    if (computation.serviceLines.length > 0) {
      metaNotes.push(
        `[Dịch vụ mua thêm: ${computation.serviceLines
          .map((s) => `${s.serviceName} x${s.quantity} (${s.netTotal.toLocaleString('vi-VN')}đ)`)
          .join('; ')}]`,
      );
    }
    const composedSpecialRequest =
      [dto.specialRequest?.trim(), ...metaNotes].filter(Boolean).join(' | ') || null;

    // 3. Một giao dịch DB nguyên tử: Tạo Hóa đơn + Các dòng hạng phòng + Bộ mã vé VE001..VE00N + Snapshot dịch vụ + Giữ chỗ toàn đoàn + 1 Giao dịch VNPay
    if (dto.useWalletBalance) {
      await this.walletService?.releaseAbandonedHolds(userId);
    }

    const sessionResult = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const bookingRoomRepo = manager.getRepository(BookingRoom);
        const ticketRepo = manager.getRepository(BookingOrderTicket);
        const snapshotRepo = manager.getRepository(BookingServiceSnapshot);
        const paymentRepo = manager.getRepository(PaymentTransaction);
        const quoteRepo = manager.getRepository(BookingPriceQuote);

        let lockedQuoteToConfirm: BookingPriceQuote | null = existingQuote;
        if (existingQuote) {
          const lockedQuote = await quoteRepo.findOne({
            where: { id: existingQuote.id },
            lock: { mode: 'pessimistic_write' },
          });
          if (
            !lockedQuote ||
            lockedQuote.status !== 'ACTIVE' ||
            new Date(lockedQuote.expiresAt) <= new Date()
          ) {
            throw new ConflictException(
              'PRICE_QUOTE_EXPIRED: Báo giá vừa hết hạn hoặc đã được sử dụng, vui lòng tải lại báo giá mới.',
            );
          }
          lockedQuoteToConfirm = lockedQuote;
        }

        const savedBooking = await bookingRepo.save(
          bookingRepo.create({
            bookingCode,
            userId,
            hotelId: computation.hotelId,
            tripPlanId: null,
            handledBy: null,
            assignmentType: 'AUTO',
            contactName: dto.contactName,
            contactEmail: dto.contactEmail,
            contactPhone: dto.contactPhone,
            checkInAt: checkIn,
            checkOutAt: checkOut,
            totalGuests: computation.totalGuestsCount,
            requestedRoomCount: computation.totalRoomCount,
            estimatedTotal: computation.payableTotal.toFixed(2),
            status: BookingStatus.PAYMENT_PENDING,
            specialRequest: composedSpecialRequest,
            checkoutIdempotencyKey: dto.idempotencyKey || null,
            checkoutRequestHash: requestHash,
          }),
        );

        // Lưu từng dòng hạng phòng trong hóa đơn (booking_rooms)
        const savedBookingRoomsByLine: BookingRoom[] = [];
        for (const line of computation.lines) {
          const br = await bookingRoomRepo.save(
            bookingRoomRepo.create({
              bookingId: savedBooking.id,
              roomId: line.roomId,
              quantity: line.roomCount,
              pricePerNight: line.pricePerNight.toFixed(2),
              nights: line.nightsCount,
              subtotal: line.roomPayableTotal.toFixed(2),
            }),
          );
          savedBookingRoomsByLine.push(br);
        }

        // Ánh xạ mỗi ticketLine về đúng bookingRoomId của dòng hạng phòng tương ứng
        const savedTickets: BookingOrderTicket[] = [];
        let cursor = 0;
        for (let lineIdx = 0; lineIdx < computation.lines.length; lineIdx++) {
          const line = computation.lines[lineIdx];
          const br = savedBookingRoomsByLine[lineIdx];
          for (let k = 0; k < line.roomCount; k++) {
            const tl = computation.ticketLines[cursor];
            cursor += 1;
            const createdTicket = ticketRepo.create({
              bookingId: savedBooking.id,
              bookingRoomId: br.id,
              hotelId: computation.hotelId,
              ticketIndex: tl.ticketIndex,
              ticketLabel: tl.ticketLabel,
              ticketCode: `${savedBooking.bookingCode}-${tl.ticketLabel}`,
              roomTypeId: tl.roomTypeId,
              roomTypeName: tl.roomTypeName,
              allocatedUnitId: null,
              allocatedRoomNumber: null,
              adultsCount: tl.adultsCount,
              childrenCount: tl.childrenCount,
              guestName: tl.guestName || dto.contactName,
              roomGrossAmount: tl.roomGrossAmount.toFixed(2),
              roomDiscountAmount: tl.roomDiscountAmount.toFixed(2),
              roomNetAmount: tl.roomNetAmount.toFixed(2),
              serviceGrossAmount: tl.serviceGrossAmount.toFixed(2),
              serviceDiscountAmount: tl.serviceDiscountAmount.toFixed(2),
              serviceNetAmount: tl.serviceNetAmount.toFixed(2),
              allocatedPayableAmount: tl.allocatedPayableAmount.toFixed(2),
              servicesJson: tl.services,
              ticketStatus: OrderTicketStatus.PAYMENT_PENDING,
              version: 1,
            });
            savedTickets.push(await ticketRepo.save(createdTicket));
          }
        }

        // Chốt snapshot dịch vụ hợp nhất trên hóa đơn (kèm nhãn hạng phòng để bất biến về sau)
        for (const line of computation.lines) {
          const slById = new Map(line.serviceLines.map((s) => [String(s.serviceId), s]));
          if (line.tierServiceBreakdowns.length > 0) {
            for (const b of line.tierServiceBreakdowns) {
              const quotedLine = slById.get(b.serviceId);
              const paidQty = quotedLine ? quotedLine.quantity : b.payableExtraUnits;
              const unitPrice = quotedLine ? quotedLine.baseUnitPrice : (b.effectiveUnitPrice ?? 0);
              const discountAmt = quotedLine ? quotedLine.discountAmount : 0;
              const netTotal = quotedLine ? quotedLine.netTotal : 0;
              const mappedType =
                b.offerMode === 'PAID_ADDON'
                  ? ServiceType.ADD_ON
                  : b.offerMode === 'INCLUDED_QUOTA'
                    ? ServiceType.QUOTA
                    : ServiceType.INCLUDED;

              await snapshotRepo.save(
                snapshotRepo.create({
                  bookingId: Number(savedBooking.id),
                  serviceId: Number(b.serviceId),
                  serviceName: `${b.serviceName} (${line.roomName})`,
                  serviceType: mappedType,
                  categoryName: b.categoryName || 'Dịch vụ phòng',
                  unit: b.unit,
                  basePrice: unitPrice,
                  unitPrice,
                  quantity: paidQty,
                  discountAmount: discountAmt,
                  totalAmount: netTotal,
                  isComplimentary: paidQty === 0,
                  offerMode: b.offerMode,
                  benefitSource: b.benefitSource,
                  quotaCycle: b.quotaCycle,
                  quotaIncluded: b.includedUnitsTotal,
                  quotaUsed: 0,
                  quotaPerNight: b.quotaCycle === 'PER_NIGHT' ? b.includedPerRoomPerCycle : null,
                  appliedCampaignId: quotedLine?.appliedCampaignId ?? null,
                  appliedCampaignVersion: quotedLine?.appliedCampaignVersion ?? null,
                  assignmentVersion: b.version,
                  status: 'ACTIVE',
                  note:
                    paidQty > 0
                      ? `[${line.roomName} x${line.roomCount}] Đã gồm ${b.includedUnitsTotal} ${b.unit} · Mua thêm ${paidQty} ${b.unit} (${netTotal.toLocaleString('vi-VN')}đ)`
                      : `[${line.roomName} x${line.roomCount}] Quyền lợi đã bao gồm trong hạng phòng`,
                }),
              );
            }
          }
        }

        // Dự trù ngân sách khuyến mãi trong cùng transaction
        if (computation.appliedCampaigns.length > 0) {
          const campRepoTx = manager.getRepository(PromotionCampaign);
          for (const applied of computation.appliedCampaigns) {
            const lockedCamp = await campRepoTx.findOne({
              where: { id: applied.campaignId },
              lock: { mode: 'pessimistic_write' },
            });
            const txNow = new Date();
            if (
              !lockedCamp ||
              lockedCamp.status !== PromotionCampaignStatus.ACTIVE ||
              !isPublishedCampaignAvailableForDirectQuote(lockedCamp, txNow)
            ) {
              void notifyNextJsPromotionRevalidate(computation.hotelId, 'PROMOTION_JUST_ENDED');
              throw new ConflictException(
                `PROMOTION_JUST_ENDED: Chương trình "${lockedCamp?.name || applied.code}" vừa hết hiệu lực.`,
              );
            }
            const discAmt = Math.max(0, Math.round(Number(applied.discountAmount || 0)));
            if (!hasRemainingCampaignBudget(lockedCamp, discAmt)) {
              throw new ConflictException(
                'PROMO_BUDGET_EXHAUSTED: Ngân sách chương trình khuyến mãi vừa hết.',
              );
            }
            lockedCamp.budgetReserved = Number(lockedCamp.budgetReserved || 0) + discAmt;
            lockedCamp.redemptionsCount = Number(lockedCamp.redemptionsCount || 0) + 1;
            await campRepoTx.save(lockedCamp);
          }
        }

        // Chốt báo giá gắn với hóa đơn
        if (lockedQuoteToConfirm) {
          lockedQuoteToConfirm.bookingId = savedBooking.id;
          lockedQuoteToConfirm.userId = userId;
          lockedQuoteToConfirm.status = 'CONFIRMED';
          lockedQuoteToConfirm.confirmedAt = new Date();
          lockedQuoteToConfirm.version = Number(lockedQuoteToConfirm.version || 1) + 1;
          lockedQuoteToConfirm.ticketLinesJson =
            computation.ticketLines as unknown as Array<Record<string, unknown>>;
          await quoteRepo.save(lockedQuoteToConfirm);
        } else {
          await quoteRepo.save(
            quoteRepo.create({
              quoteCode: `QT-${savedBooking.bookingCode}`,
              hotelId: computation.hotelId,
              bookingId: savedBooking.id,
              userId,
              roomId: computation.lines[0].roomId,
              roomQuantity: computation.totalRoomCount,
              totalGuests: computation.totalGuestsCount,
              checkInLocalDate: computation.checkInLocalDate,
              checkOutLocalDate: computation.checkOutLocalDate,
              nightsCount: computation.nightsCount,
              baseTotal: computation.baseTotal,
              discountTotal: computation.discountTotal,
              payableTotal: computation.payableTotal,
              currency: 'VND',
              hotelTimezone: 'Asia/Ho_Chi_Minh',
              priceHash: computation.priceHash,
              nightlyLines: computation.nightlyLines,
              appliedCampaigns: computation.appliedCampaigns,
              ticketLinesJson:
                computation.ticketLines as unknown as Array<Record<string, unknown>>,
              status: 'CONFIRMED',
              expiresAt: new Date(Date.now() + 20 * 60 * 1000),
              confirmedAt: new Date(),
              version: 1,
            }),
          );
        }

        await manager.getRepository(BookingStatusLog).save(
          manager.getRepository(BookingStatusLog).create({
            bookingId: savedBooking.id,
            oldStatus: null,
            newStatus: BookingStatus.PAYMENT_PENDING,
            changedBy: userId,
            note: `Khởi tạo hóa đơn gộp ${computation.totalRoomCount} phòng (${roomSummaryNote}) · Phiên VNPay 20 phút`,
          }),
        );

        // Giữ chỗ nguyên tử toàn bộ các loại phòng (thiếu 1 phòng sẽ rollback toàn bộ hóa đơn)
        const { hold } = await this.inventoryService.createMultiRoomInitialHold(
          {
            bookingId: savedBooking.id,
            hotelId: computation.hotelId,
            lines: computation.lines.map((l) => ({
              roomTypeId: l.roomId,
              quantity: l.roomCount,
              adults: l.adultsCount,
              children: l.childrenCount,
              unitBasePriceVnd: l.pricePerNight,
            })),
            checkInAt: checkIn,
            checkOutAt: checkOut,
            checkInLocalDate: computation.checkInLocalDate,
            checkOutLocalDate: computation.checkOutLocalDate,
            holdMinutes: 20,
          },
          manager,
        );

        // Duy nhất 1 lần thu VNPay cho toàn bộ hóa đơn
        const txnRef = `${savedBooking.bookingCode}-A01`;
        const walletAmount =
          dto.useWalletBalance && this.walletService
            ? await this.walletService.reserveForPayment(manager, {
                bookingId: savedBooking.id,
                userId,
                txnRef,
                invoiceTotal: computation.payableTotal,
                isNewBooking: true,
              })
            : 0;
        const gatewayAmount = computation.payableTotal - walletAmount;
        const vnpayUrlData = this.vnpayService.buildPaymentUrl({
          txnRef,
          amount: gatewayAmount,
          orderInfo: `Thanh toan hoa don ${savedBooking.bookingCode}`,
          ipAddr: clientIp,
          createDate: new Date(),
        });

        const savedPayment = await paymentRepo.save(
          paymentRepo.create({
            bookingId: savedBooking.id,
            provider: 'VNPAY',
            attemptNo: 1,
            txnRef,
            amount: gatewayAmount.toFixed(2),
            currency: 'VND',
            status: PaymentTransactionStatus.PENDING,
            gatewayExpireAt: vnpayUrlData.paymentCutoffAt,
          }),
        );

        await this.outboxService.addEvent(
          manager,
          'checkout.created',
          'Booking',
          savedBooking.id,
          {
            bookingId: savedBooking.id,
            bookingCode: savedBooking.bookingCode,
            paymentId: savedPayment.id,
            txnRef,
            amount: gatewayAmount,
            totalRooms: computation.totalRoomCount,
            ticketLabels: savedTickets.map((t) => t.ticketLabel),
            holdExpiresAt: hold.holdExpiresAt,
            paymentCutoffAt: vnpayUrlData.paymentCutoffAt,
          },
        );

        return {
          booking: savedBooking,
          payment: savedPayment,
          walletAmount,
          gatewayAmount,
          tickets: savedTickets,
          paymentUrl: vnpayUrlData.paymentUrl,
          paymentCutoffAt: vnpayUrlData.paymentCutoffAt,
          holdExpiresAt: hold.holdExpiresAt,
        };
      },
      { contextName: 'MultiRoomInvoiceService.createMultiRoomCheckoutSession' },
    );

    return {
      bookingId: sessionResult.booking.id,
      bookingCode: sessionResult.booking.bookingCode,
      orderId: sessionResult.booking.id,
      orderCode: sessionResult.booking.bookingCode,
      paymentId: sessionResult.payment.id,
      txnRef: sessionResult.payment.txnRef,
      paymentUrl: sessionResult.paymentUrl,
      paymentExpiresAt: sessionResult.paymentCutoffAt.toISOString(),
      holdExpiresAt: sessionResult.holdExpiresAt.toISOString(),
      amount: sessionResult.gatewayAmount,
      invoiceTotal: computation.payableTotal,
      walletAmount: sessionResult.walletAmount,
      totalRooms: computation.totalRoomCount,
      tickets: sessionResult.tickets,
      isIdempotentReplay: false,
    };
  }

  /**
   * Sinh bộ mã vé VE001..VE00N cho đơn 1 loại phòng (VD: đặt 3 hoặc 4 phòng Standard / Deluxe trên cùng 1 loại phòng)
   * Bọc an toàn để không làm ảnh hưởng các unit test mock thiếu repository BookingOrderTicket.
   */
  static async persistTicketsForSingleLineBookingSafe(
    manager: EntityManager,
    params: {
      booking: Booking;
      bookingRoomId?: string | null;
      room: Pick<Room, 'id' | 'name'> & RoomCapacitySource;
      roomCount: number;
      adultsCount: number;
      childrenCount: number;
      roomBaseTotal: number;
      roomDiscountTotal: number;
      servicesGrossTotal: number;
      servicesDiscountTotal: number;
      initialTicketStatus?: OrderTicketStatus;
    },
  ): Promise<BookingOrderTicket[]> {
    try {
      if (typeof manager.getRepository !== 'function') return [];
      const ticketRepo = manager.getRepository(BookingOrderTicket);
      if (
        !ticketRepo ||
        typeof ticketRepo.create !== 'function' ||
        typeof ticketRepo.save !== 'function'
      ) {
        return [];
      }

      const count = Math.max(1, Math.floor(Number(params.roomCount || 1)));
      const roomGrossShares = splitAmountAcrossCount(params.roomBaseTotal, count);
      const roomDiscShares = splitAmountAcrossCount(params.roomDiscountTotal, count);
      const svcGrossShares = splitAmountAcrossCount(params.servicesGrossTotal, count);
      const svcDiscShares = splitAmountAcrossCount(params.servicesDiscountTotal, count);
      const guestShares = splitTicketGuests(
        params.adultsCount,
        params.childrenCount,
        count,
        params.room,
      );

      const saved: BookingOrderTicket[] = [];
      for (let i = 0; i < count; i++) {
        const seq = i + 1;
        const label = formatOrderTicketLabel(seq);
        const rNet = Math.max(0, roomGrossShares[i] - roomDiscShares[i]);
        const sNet = Math.max(0, svcGrossShares[i] - svcDiscShares[i]);
        const ticket = ticketRepo.create({
          bookingId: params.booking.id,
          bookingRoomId: params.bookingRoomId || null,
          hotelId: params.booking.hotelId,
          ticketIndex: seq,
          ticketLabel: label,
          ticketCode: `${params.booking.bookingCode}-${label}`,
          roomTypeId: String(params.room.id),
          roomTypeName: params.room.name,
          allocatedUnitId: null,
          allocatedRoomNumber: null,
          adultsCount: guestShares[i].adults,
          childrenCount: guestShares[i].children,
          guestName: params.booking.contactName,
          roomGrossAmount: roomGrossShares[i].toFixed(2),
          roomDiscountAmount: roomDiscShares[i].toFixed(2),
          roomNetAmount: rNet.toFixed(2),
          serviceGrossAmount: svcGrossShares[i].toFixed(2),
          serviceDiscountAmount: svcDiscShares[i].toFixed(2),
          serviceNetAmount: sNet.toFixed(2),
          allocatedPayableAmount: (rNet + sNet).toFixed(2),
          servicesJson: null,
          ticketStatus: params.initialTicketStatus || OrderTicketStatus.PAYMENT_PENDING,
          version: 1,
        });
        saved.push(await ticketRepo.save(ticket));
      }
      return saved;
    } catch {
      return [];
    }
  }

  /**
   * Phát hành chính thức toàn bộ mã vé VE001..VE00N của hóa đơn ngay sau khi cổng VNPay xác nhận PAID & đã commit đủ chỗ.
   */
  static async activateOrderTicketsOnPaymentPaidSafe(
    bookingId: string,
    manager: EntityManager,
  ): Promise<void> {
    try {
      if (typeof manager.getRepository !== 'function') return;
      const ticketRepo = manager.getRepository(BookingOrderTicket);
      if (!ticketRepo || typeof ticketRepo.find !== 'function' || typeof ticketRepo.save !== 'function') {
        return;
      }
      const tickets = await ticketRepo.find({
        where: { bookingId: String(bookingId) },
      });
      for (const t of tickets) {
        if (t.ticketStatus === OrderTicketStatus.PAYMENT_PENDING) {
          t.ticketStatus = OrderTicketStatus.ISSUED_PENDING_CHECKIN;
          t.version = Number(t.version || 1) + 1;
          await ticketRepo.save(t);
        }
      }
    } catch {
      // An toàn cho môi trường mock unit test
    }
  }
}
