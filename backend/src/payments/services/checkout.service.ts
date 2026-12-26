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
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import * as crypto from 'crypto';
import { CheckoutSessionDto } from '../dto/checkout-session.dto';
import { Booking, BookingStatus } from '../../bookings/entities/booking.entity';
import { BookingRoom } from '../../bookings/entities/booking-room.entity';
import { BookingStatusLog } from '../../bookings/entities/booking-status-log.entity';
import { Room, RoomStatus } from '../../rooms/entities/room.entity';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../entities/payment-transaction.entity';
import { BookingHold } from '../../inventory/entities/booking-hold.entity';
import { VnpayService } from '../vnpay.service';
import { InventoryService } from '../../inventory/inventory.service';
import { OutboxService } from '../../outbox/outbox.service';
import { IdGeneratorService } from '../../common/id/id-generator.service';
import { runWithDeadlockRetry } from '../../common/database/transaction-retry.helper';
import {
  PromotionCampaign,
  PromotionCampaignStatus,
} from '../../promotions/entities/promotion-campaign.entity';
import { BookingPriceQuote } from '../../promotions/entities/booking-price-quote.entity';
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
import { notifyNextJsPromotionRevalidate } from '../../promotions/nextjs-revalidator';
import { RoomService, ServiceType } from '../../services/entities/room-service.entity';
import { BookingServiceSnapshot } from '../../services/entities/booking-service-snapshot.entity';
import { BookingAbuseGuardService } from './booking-abuse-guard.service';
import { MultiRoomInvoiceService } from './multi-room-invoice.service';
import { CustomerWalletService } from '../../customer-wallet/customer-wallet.service';
import {
  loadEffectiveRoomTierCatalogFromDataSource,
  resolvePreBookingTierServiceSelections,
  ResolvedTierServiceBreakdown,
} from '../../rooms/room-service-tier-policy';

const POST_PAYMENT_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.CHECKED_IN,
  BookingStatus.COMPLETED,
  BookingStatus.NO_SHOW,
  BookingStatus.CLOSED_NO_SHOW,
  BookingStatus.PAYMENT_REVIEW,
];

@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);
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
    private readonly multiRoomInvoiceService?: MultiRoomInvoiceService,
    @Optional()
    private readonly walletService?: CustomerWalletService,
  ) {}

  /**
   * Tính toán hash SHA-256 từ thông tin cốt lõi của checkout request
   */
  computeRequestHash(dto: CheckoutSessionDto, userId: string): string {
    const quotePart = dto.quoteId ? `:${dto.quoteId}:${dto.quoteVersion ?? 1}` : '';
    const childrenPart = dto.childrenCount !== undefined && dto.childrenCount > 0 ? `:c${dto.childrenCount}:a${dto.adultsCount ?? ''}` : '';
    const servicesPart =
      Array.isArray(dto.selectedServices) && dto.selectedServices.length > 0
        ? `:svc[${[...dto.selectedServices]
            .sort((a, b) => String(a.serviceId).localeCompare(String(b.serviceId), 'en', { numeric: true }))
            .map((s) =>
              Array.isArray(s.roomQuantities)
                ? `${s.serviceId}xR(${s.roomQuantities.join('|')})`
                : s.totalQuantity !== undefined
                  ? `${s.serviceId}xT${s.totalQuantity}`
                  : `${s.serviceId}x${s.quantity}`,
            )
            .join(',')}]`
        : '';
    const payload = `${userId}:${dto.roomId}:${dto.checkInAt}:${dto.checkOutAt}:${dto.roomCount}:${dto.totalGuests}${childrenPart}${servicesPart}${quotePart}${dto.useWalletBalance ? ':wallet' : ''}`;
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  /**
   * Tạo Checkout Session với Idempotency check đầy đủ & chặn tuyệt đối thanh toán lại đơn đã trả tiền
   */
  async createCheckoutSession(
    dto: CheckoutSessionDto,
    userId: string,
    clientIp = '127.0.0.1',
  ) {
    if (!userId || String(userId).trim() === '') {
      throw new ForbiddenException('Vui lòng đăng nhập tài khoản khách hàng trước khi vào trang thanh toán.');
    }

    // Luồng Hóa đơn gộp nhiều loại phòng / nhiều dòng phòng được tách sang service độc lập
    if (Array.isArray(dto.items) && dto.items.length > 0) {
      if (!this.multiRoomInvoiceService) {
        throw new BadRequestException(
          'Dịch vụ thanh toán hóa đơn gộp nhiều loại phòng chưa sẵn sàng.',
        );
      }
      return await this.multiRoomInvoiceService.createMultiRoomCheckoutSession(
        dto,
        userId,
        clientIp,
      );
    }

    if (this.abuseGuardService) {
      await this.abuseGuardService.assertUserNotSuspended(userId);
    }
    if (!dto.roomId || String(dto.roomId).trim() === '') {
      throw new BadRequestException('Vui lòng chọn loại phòng cụ thể tại khách sạn trước khi thanh toán.');
    }

    const checkIn = new Date(dto.checkInAt);
    const checkOut = new Date(dto.checkOutAt);

    if (Number.isNaN(checkIn.getTime()) || Number.isNaN(checkOut.getTime())) {
      throw new BadRequestException('Ngày nhận hoặc trả phòng không hợp lệ.');
    }
    if (checkOut <= checkIn) {
      throw new BadRequestException(
        'Thời gian trả phòng phải sau thời gian nhận phòng.',
      );
    }
    const singleRoomCount = Number(dto.roomCount ?? 0);
    if (singleRoomCount <= 0) {
      throw new BadRequestException('Số lượng phòng phải lớn hơn hoặc bằng 1.');
    }
    dto.roomCount = singleRoomCount;
    dto.totalGuests = Number(dto.totalGuests ?? 1);

    const requestHash = this.computeRequestHash(dto, userId);

    // ========================================================
    // 1. IDEMPOTENCY & ANTI-DOUBLE-PAYMENT CHECK TRÊN DATABASE
    // ========================================================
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

        // CHẶN TUYỆT ĐỐI hành vi spam link / gửi lặp idempotencyKey của đơn hàng ĐÃ THANH TOÁN!
        if (
          anyPaidPayment ||
          POST_PAYMENT_BOOKING_STATUSES.includes(existingBooking.status)
        ) {
          throw new ConflictException(
            `ORDER_ALREADY_PAID: Đơn đặt phòng ${existingBooking.bookingCode} đã được thanh toán hoàn tất. Quý khách không thể thanh toán thêm lần nữa — vui lòng chờ bộ phận Lễ tân phân công nhân viên phục vụ và hỗ trợ thủ tục nhận phòng khi đến ngày check-in.`,
          );
        }

        // Cùng user và cùng request hash -> Kiểm tra phiên thanh toán còn hạn mới cho tiếp tục
        if (existingBooking.checkoutRequestHash === requestHash) {
          this.logger.log(
            `[CheckoutIdempotency] Idempotency hit cho key "${dto.idempotencyKey}" (Booking ${existingBooking.id}). Kiểm tra thời hạn phiên hiện tại.`,
          );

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
              `HOLD_EXPIRED: Phiên thanh toán của đơn ${existingBooking.bookingCode} đã hết hạn hoặc giao dịch trước thất bại. Vui lòng vào Lịch sử đặt phòng và bấm "Thanh toán lại" để mở lượt thanh toán mới.`,
            );
          }

          if (existingPayment && existingPayment.status === PaymentTransactionStatus.PENDING) {
            const vnpayUrlData = this.vnpayService.buildPaymentUrl({
              txnRef: existingPayment.txnRef,
              amount: Number(existingPayment.amount),
              orderInfo: `Thanh toan don hang ${existingBooking.bookingCode}`,
              ipAddr: clientIp,
              createDate: existingPayment.createdAt,
            });

            return {
              bookingId: existingBooking.id,
              bookingCode: existingBooking.bookingCode,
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
              isIdempotentReplay: true,
            };
          }
        }

        // Khác payload -> 409 Conflict
        throw new ConflictException(
          'Idempotency key này đã được sử dụng với thông tin đặt phòng khác.',
        );
      }
    }

    // ========================================================
    // 1B. CHỐNG SPAM GIỮ PHÒNG (> 4 ĐƠN CHƯA THANH TOÁN HOẶC 3 LẦN NGÂM ĐƠN HẾT GIỜ/HỦY)
    // ========================================================
    if (this.abuseGuardService) {
      await this.abuseGuardService.checkAndEnforceBeforeCheckout(userId);
    }

    // ========================================================
    // 2. KIỂM TRA KHÁCH SẠN, LOẠI PHÒNG, SỨC CHỨA (NGƯỜI LỚN + TRẺ EM), DỊCH VỤ & KHUYẾN MÃI
    // ========================================================
    const room = await this.roomRepo.findOne({
      where: { id: dto.roomId },
    });
    if (!room) {
      throw new NotFoundException('Không tìm thấy thông tin loại phòng đã chọn.');
    }
    if (dto.hotelId !== undefined && String(dto.hotelId).trim() !== '' && String(dto.hotelId) !== String(room.hotelId)) {
      throw new ForbiddenException(
        'CROSS_HOTEL_MISMATCH: Phòng đã chọn không thuộc khách sạn truyền lên (hotelId mismatch).',
      );
    }
    if (room.status !== RoomStatus.AVAILABLE) {
      throw new ConflictException('Loại phòng này hiện không khả dụng để đặt.');
    }
    if (typeof this.dataSource?.query === 'function') {
      const hotelRows = await this.dataSource
        .query(
          `SELECT id, status, deleted_at AS deletedAt FROM hotels WHERE id = ? LIMIT 1`,
          [room.hotelId],
        )
        .catch(() => []);
      if (Array.isArray(hotelRows) && hotelRows.length > 0) {
        const h = hotelRows[0];
        if (h.deletedAt || (h.status && String(h.status) !== 'ACTIVE')) {
          throw new ConflictException('HOTEL_INACTIVE: Khách sạn hiện đang ngừng hoạt động hoặc tạm đóng.');
        }
      }
    }

    // Kiểm tra sức chứa người lớn + trẻ em theo đúng hạng phòng * số lượng phòng
    const capacityCheck = validateRoomGuestCapacity({
      room,
      roomCount: dto.roomCount,
      totalGuests: dto.totalGuests || 1,
      adultsCount: dto.adultsCount,
      childrenCount: dto.childrenCount,
    });

    const orderNow = new Date();
    const pricePerNight = Number(room.pricePerNight);
    // PP-P0-09 / PIT-10: Do not silently swallow SQL/DB errors on PromotionCampaign when repository is registered
    let activeCampaigns: PromotionCampaign[] = [];
    const newlyEndedCampaignMap = new Map<string, PromotionCampaign>();
    const promoRepo =
      typeof this.dataSource.getRepository === 'function'
        ? this.dataSource.getRepository(PromotionCampaign)
        : null;
    if (promoRepo && typeof promoRepo.find === 'function') {
      const rawActive = await promoRepo.find({
        where: {
          hotelId: String(room.hotelId),
          status: PromotionCampaignStatus.ACTIVE,
        },
      });
      for (const camp of rawActive) {
        if (hasCampaignEnded(camp, orderNow) || !isPublishedCampaignAvailableForDirectQuote(camp, orderNow)) {
          if (hasCampaignEnded(camp, orderNow)) {
            camp.status = PromotionCampaignStatus.ENDED;
            newlyEndedCampaignMap.set(String(camp.id), camp);
            if (typeof promoRepo.save === 'function') {
              await promoRepo.save(camp);
            }
          }
        } else {
          activeCampaigns.push(camp);
        }
      }
      if (newlyEndedCampaignMap.size > 0) {
        void notifyNextJsPromotionRevalidate(String(room.hotelId), 'PROMOTION_JUST_ENDED');
      }
    }

    const stayNightsCount = enumerateStayNights(
      toLocalHotelDate(checkIn, 'Asia/Ho_Chi_Minh'),
      toLocalHotelDate(checkOut, 'Asia/Ho_Chi_Minh'),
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
        roomCount: dto.roomCount,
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

      if (
        effectiveSelectedServices.length > 0 &&
        typeof this.dataSource.getRepository === 'function'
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
                  `Dịch vụ "${row.name}" hiện đang bị khóa / ngừng phục vụ nên không thể thêm vào đơn đặt phòng mới.`,
                );
              }
              serviceCatalog.set(String(row.id), row);
            }
          }
        }
      }
    }

    const quoteCalc = computeBundledInvoiceQuote({
      hotelId: String(room.hotelId),
      roomId: String(room.id),
      baseRatePerNight: pricePerNight,
      roomQuantity: dto.roomCount,
      adultsCount: capacityCheck.adultsCount,
      childrenCount: capacityCheck.childrenCount,
      totalGuests: capacityCheck.totalGuests,
      checkInAt: checkIn,
      checkOutAt: checkOut,
      activeCampaigns,
      selectedServices: effectiveSelectedServices,
      serviceCatalog,
      orderCreatedAt: orderNow,
    });

    // PP-P0-04 / PIT-08 / PIT-09: Authoritative quote binding & validation
    let existingQuote: BookingPriceQuote | null = null;
    if (dto.quoteId) {
      const quoteRepoTop =
        typeof this.dataSource.getRepository === 'function'
          ? this.dataSource.getRepository(BookingPriceQuote)
          : null;
      if (quoteRepoTop && typeof quoteRepoTop.findOne === 'function') {
        existingQuote = await quoteRepoTop.findOne({
          where: [{ id: dto.quoteId }, { quoteCode: dto.quoteId }],
        });
      }
      if (!existingQuote) {
        throw new NotFoundException(`Không tìm thấy báo giá #${dto.quoteId}`);
      }
      if (existingQuote.userId && String(existingQuote.userId) !== String(userId)) {
        throw new ForbiddenException('QUOTE_OWNER_MISMATCH: Bạn không được dùng báo giá của khách hàng khác.');
      }
      if (
        String(existingQuote.roomId) !== String(room.id) ||
        Number(existingQuote.roomQuantity) !== Number(dto.roomCount) ||
        Number(existingQuote.totalGuests) !== Number(capacityCheck.totalGuests) ||
        existingQuote.checkInLocalDate !== quoteCalc.checkInLocalDate ||
        existingQuote.checkOutLocalDate !== quoteCalc.checkOutLocalDate
      ) {
        throw new ConflictException(
          'PRICE_QUOTE_PARAMETER_MISMATCH: Thông tin phòng, kỳ lưu trú hoặc số lượng khách (người lớn/trẻ em) không khớp với báo giá đã chọn.',
        );
      }

      // Kiểm tra sát thời điểm tạo đơn: nếu báo giá cũ đang chứa chương trình giảm giá vừa hết hạn (không kịp thời gian hiệu lực)
      const currentAppliedIds = new Set(
        (quoteCalc.appliedCampaigns || []).map((c) => String(c.campaignId)),
      );
      const expiredOnQuote = (existingQuote.appliedCampaigns || []).filter(
        (prev) =>
          Number(prev.discountAmount || 0) > 0 && !currentAppliedIds.has(String(prev.campaignId)),
      );
      if (expiredOnQuote.length > 0) {
        if (quoteRepoTop && typeof quoteRepoTop.save === 'function') {
          existingQuote.status = 'SUPERSEDED';
          await quoteRepoTop.save(existingQuote);
        }
        void notifyNextJsPromotionRevalidate(String(room.hotelId), 'PROMOTION_JUST_ENDED');
        const endedLabels = expiredOnQuote
          .map((e) => `"${e.name || e.code}"`)
          .join(', ');
        throw new ConflictException(
          `PROMOTION_JUST_ENDED: Chương trình giảm giá ${endedLabels} vừa kết thúc ngay khi tạo đơn hàng! Hệ thống đã tự động cập nhật lại bảng giá mới nhất không còn ưu đãi này, vui lòng kiểm tra lại hóa đơn trước khi thanh toán.`,
        );
      }
      if (
        new Date(existingQuote.expiresAt) <= new Date() ||
        existingQuote.status === 'EXPIRED' ||
        existingQuote.status === 'SUPERSEDED' ||
        existingQuote.status === 'CONFIRMED' ||
        (dto.quoteVersion !== undefined && Number(existingQuote.version) !== Number(dto.quoteVersion))
      ) {
        throw new ConflictException(
          'PRICE_QUOTE_EXPIRED: Báo giá đã hết hạn hoặc đã được sử dụng, vui lòng xác nhận lại báo giá mới.',
        );
      }
      if (
        Math.round(Number(existingQuote.payableTotal)) !== Math.round(quoteCalc.payableTotal) ||
        existingQuote.priceHash !== quoteCalc.priceHash ||
        (dto.priceHash && dto.priceHash !== quoteCalc.priceHash)
      ) {
        throw new ConflictException(
          'PRICE_CHANGED: Giá phòng, dịch vụ đi kèm hoặc chương trình khuyến mãi vừa thay đổi so với báo giá ban đầu, vui lòng xác nhận lại giá mới trước khi thanh toán.',
        );
      }
    } else if (dto.priceHash && dto.priceHash !== quoteCalc.priceHash) {
      throw new ConflictException(
        'PRICE_CHANGED: Báo giá đã thay đổi, vui lòng xác nhận lại giá mới trước khi thanh toán.',
      );
    }

    const nights = quoteCalc.nightsCount;
    const subtotal = quoteCalc.payableTotal;
    const bookingCode = this.idGen.generateBookingCode();

    const invoiceMetaNotes: string[] = [];
    if (capacityCheck.hasChildren) {
      invoiceMetaNotes.push(
        `[Cơ cấu khách: ${capacityCheck.adultsCount} người lớn, ${capacityCheck.childrenCount} trẻ em]`,
      );
    }
    if (quoteCalc.serviceLines.length > 0) {
      const svcSummary = quoteCalc.serviceLines
        .map(
          (l) =>
            `${l.serviceName} x${l.quantity}${
              l.discountAmount > 0
                ? ` (${l.netTotal.toLocaleString('vi-VN')}đ, đã giảm KM ${l.discountAmount.toLocaleString('vi-VN')}đ)`
                : ` (${l.netTotal.toLocaleString('vi-VN')}đ)`
            }`,
        )
        .join('; ');
      invoiceMetaNotes.push(`[Dịch vụ đi kèm đã thanh toán gộp: ${svcSummary}]`);
    }
    const composedSpecialRequest = [dto.specialRequest?.trim(), ...invoiceMetaNotes]
      .filter(Boolean)
      .join(' | ') || null;

    if (dto.useWalletBalance) {
      await this.walletService?.releaseAbandonedHolds(userId);
    }

    const sessionResult = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const bookingRoomRepo = manager.getRepository(BookingRoom);
        const paymentRepo = manager.getRepository(PaymentTransaction);
        const quoteRepo =
          typeof manager.getRepository === 'function' ? manager.getRepository(BookingPriceQuote) : null;

        // FIX-21: Khóa BookingPriceQuote NGAY ĐẦU transaction trước khi tạo Booking, giữ phòng hoặc trừ ngân sách
        let lockedQuoteToConfirm: BookingPriceQuote | null = existingQuote;
        if (existingQuote && quoteRepo && typeof quoteRepo.findOne === 'function') {
          const lockedQuote = await quoteRepo.findOne({
            where: { id: existingQuote.id },
            lock: { mode: 'pessimistic_write' },
          });
          if (!lockedQuote) {
            throw new NotFoundException(`Không tìm thấy báo giá #${dto.quoteId}`);
          }
          if (lockedQuote.userId && String(lockedQuote.userId) !== String(userId)) {
            throw new ForbiddenException('QUOTE_OWNER_MISMATCH: Bạn không được dùng báo giá của khách hàng khác.');
          }
          if (
            lockedQuote.status !== 'ACTIVE' ||
            new Date(lockedQuote.expiresAt) <= new Date() ||
            (dto.quoteVersion !== undefined && Number(lockedQuote.version) !== Number(dto.quoteVersion))
          ) {
            throw new ConflictException(
              'PRICE_QUOTE_EXPIRED: Báo giá đã hết hạn hoặc vừa được sử dụng bởi giao dịch khác, vui lòng xác nhận lại báo giá mới.',
            );
          }
          lockedQuoteToConfirm = lockedQuote;
        }

        // Tạo Booking ở trạng thái PAYMENT_PENDING
        const booking = bookingRepo.create({
          bookingCode,
          userId,
          hotelId: room.hotelId,
          tripPlanId: null,
          handledBy: null,
          assignmentType: 'AUTO',
          contactName: dto.contactName,
          contactEmail: dto.contactEmail,
          contactPhone: dto.contactPhone,
          checkInAt: checkIn,
          checkOutAt: checkOut,
          totalGuests: capacityCheck.totalGuests,
          requestedRoomCount: dto.roomCount,
          estimatedTotal: subtotal.toFixed(2),
          status: BookingStatus.PAYMENT_PENDING,
          specialRequest: composedSpecialRequest,
          checkoutIdempotencyKey: dto.idempotencyKey || null,
          checkoutRequestHash: requestHash,
        });

        const savedBooking = await bookingRepo.save(booking);

        // Snapshot phòng đặt (lưu thành tiền phòng sau giảm giá phòng)
        const bookingRoom = bookingRoomRepo.create({
          bookingId: savedBooking.id,
          roomId: room.id,
          quantity: dto.roomCount,
          pricePerNight: pricePerNight.toFixed(2),
          nights,
          subtotal: quoteCalc.roomPayableTotal.toFixed(2),
        });
        const savedBookingRoom = await bookingRoomRepo.save(bookingRoom);

        // Phát sinh bộ mã vé VE001..VE00N cho đơn 1 loại phòng (VD: đặt 3 hoặc 4 phòng Standard / Deluxe)
        await MultiRoomInvoiceService.persistTicketsForSingleLineBookingSafe(manager, {
          booking: savedBooking,
          bookingRoomId: savedBookingRoom?.id || null,
          room,
          roomCount: singleRoomCount,
          adultsCount: capacityCheck.adultsCount,
          childrenCount: capacityCheck.childrenCount,
          roomBaseTotal: quoteCalc.roomBaseTotal,
          roomDiscountTotal: quoteCalc.roomDiscountTotal,
          servicesGrossTotal: quoteCalc.servicesGrossTotal,
          servicesDiscountTotal: quoteCalc.servicesDiscountTotal,
        });

        // Lưu snapshot bất biến quyền lợi đã bao gồm (chung + riêng theo hạng) & dịch vụ mua thêm theo từng dòng (Mục 01.7)
        if (typeof manager.getRepository === 'function') {
          const snapshotRepo = manager.getRepository(BookingServiceSnapshot);
          if (snapshotRepo && typeof snapshotRepo.save === 'function' && typeof snapshotRepo.create === 'function') {
            if (tierCatalogInfo.hasTierConfiguration && tierServiceBreakdowns.length > 0) {
              const serviceLineById = new Map(
                quoteCalc.serviceLines.map((l) => [String(l.serviceId), l]),
              );

              for (const b of tierServiceBreakdowns) {
                const quotedLine = serviceLineById.get(b.serviceId);
                const paidQty = quotedLine ? quotedLine.quantity : b.payableExtraUnits;
                const unitPrice = quotedLine
                  ? quotedLine.baseUnitPrice
                  : (b.effectiveUnitPrice ?? 0);
                const discountAmt = quotedLine ? quotedLine.discountAmount : 0;
                const netTotal = quotedLine ? quotedLine.netTotal : 0;
                const mappedType =
                  b.offerMode === 'PAID_ADDON'
                    ? ServiceType.ADD_ON
                    : b.offerMode === 'INCLUDED_QUOTA'
                      ? ServiceType.QUOTA
                      : ServiceType.INCLUDED;

                const noteParts: string[] = [];
                if (b.offerMode === 'GLOBAL_INCLUDED') {
                  noteParts.push('Miễn phí chung toàn khách sạn đã bao gồm trong giá phòng');
                } else if (b.offerMode === 'INCLUDED_ALL') {
                  noteParts.push('Đặc quyền miễn phí riêng theo hạng phòng');
                } else if (b.offerMode === 'INCLUDED_QUOTA') {
                  noteParts.push(
                    `Đã gồm miễn phí ${b.includedUnitsTotal} ${b.unit} (${b.includedPerRoomPerCycle} ${b.unit}/phòng/${
                      b.quotaCycle === 'PER_NIGHT' ? 'đêm' : 'kỳ ở'
                    })`,
                  );
                }
                if (paidQty > 0) {
                  noteParts.push(
                    discountAmt > 0
                      ? `Mua thêm ${paidQty} ${b.unit} × ${unitPrice.toLocaleString('vi-VN')}đ (Giảm KM ${
                          quotedLine?.appliedCampaignCode || ''
                        }: -${discountAmt.toLocaleString('vi-VN')}đ, thực thu ${netTotal.toLocaleString('vi-VN')}đ)`
                      : `Mua thêm ${paidQty} ${b.unit} × ${unitPrice.toLocaleString('vi-VN')}đ (Thực thu ${netTotal.toLocaleString('vi-VN')}đ)`,
                  );
                }

                await snapshotRepo.save(
                  snapshotRepo.create({
                    bookingId: Number(savedBooking.id),
                    serviceId: Number(b.serviceId),
                    serviceName: b.serviceName,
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
                    quotaPerNight:
                      b.quotaCycle === 'PER_NIGHT' ? b.includedPerRoomPerCycle : null,
                    appliedCampaignId: quotedLine?.appliedCampaignId ?? null,
                    appliedCampaignVersion: quotedLine?.appliedCampaignVersion ?? null,
                    assignmentVersion: b.version,
                    status: 'ACTIVE',
                    note: noteParts.join(' · ') || null,
                  }),
                );
              }
            } else {
              const snapshottedServiceIds = new Set<number>();
              for (const svcLine of quoteCalc.serviceLines) {
                const numericSvcId = Number(svcLine.serviceId);
                snapshottedServiceIds.add(numericSvcId);
                await snapshotRepo.save(
                  snapshotRepo.create({
                    bookingId: Number(savedBooking.id),
                    serviceId: numericSvcId,
                    serviceName: svcLine.serviceName,
                    serviceType: (svcLine.serviceType as ServiceType) || ServiceType.ADD_ON,
                    categoryName: svcLine.categoryName || 'Dịch vụ phòng',
                    unit: svcLine.unit,
                    basePrice: svcLine.baseUnitPrice,
                    unitPrice: svcLine.baseUnitPrice,
                    quantity: svcLine.quantity,
                    discountAmount: svcLine.discountAmount,
                    totalAmount: svcLine.netTotal,
                    isComplimentary: svcLine.isComplimentary,
                    offerMode: svcLine.isComplimentary ? 'INCLUDED_ALL' : 'PAID_ADDON',
                    benefitSource: 'ROOM_TIER',
                    quotaIncluded: svcLine.isComplimentary ? svcLine.quantity : 0,
                    quotaUsed: 0,
                    quotaPerNight: null,
                    appliedCampaignId: svcLine.appliedCampaignId,
                    appliedCampaignVersion: svcLine.appliedCampaignVersion,
                    assignmentVersion: 1,
                    status: 'ACTIVE',
                    note:
                      svcLine.discountAmount > 0
                        ? `Đã gộp trong hóa đơn đặt phòng: ${svcLine.quantity} ${svcLine.unit} (Tạm tính ${svcLine.grossTotal.toLocaleString('vi-VN')}đ, giảm KM ${svcLine.appliedCampaignCode || ''}: -${svcLine.discountAmount.toLocaleString('vi-VN')}đ, thực thu ${svcLine.netTotal.toLocaleString('vi-VN')}đ)`
                        : `Đã gộp trong hóa đơn đặt phòng: ${svcLine.quantity} ${svcLine.unit} (${svcLine.netTotal.toLocaleString('vi-VN')}đ)`,
                  }),
                );
              }

              if (typeof manager.query === 'function') {
                const complimentaryRows = await manager
                  .query(
                    `SELECT rs.id AS serviceId, rs.name AS serviceName, rs.unit AS unit, sc.name AS categoryName
                     FROM room_service_assignments rsa
                     INNER JOIN room_services rs ON rs.id = rsa.service_id
                     LEFT JOIN service_categories sc ON sc.id = rs.category_id
                     WHERE rsa.room_id = ?
                       AND rs.status = 'ACTIVE'
                       AND (rsa.is_complimentary = 1 OR (rs.is_complimentary = 1 AND rs.base_price = 0))`,
                    [room.id],
                  )
                  .catch(() => []);

                if (Array.isArray(complimentaryRows)) {
                  for (const comp of complimentaryRows) {
                    const compSvcId = Number(comp.serviceId);
                    if (!compSvcId || snapshottedServiceIds.has(compSvcId)) continue;
                    snapshottedServiceIds.add(compSvcId);
                    await snapshotRepo.save(
                      snapshotRepo.create({
                        bookingId: Number(savedBooking.id),
                        serviceId: compSvcId,
                        serviceName: String(comp.serviceName || 'Dịch vụ miễn phí đi kèm'),
                        serviceType: ServiceType.INCLUDED,
                        categoryName: comp.categoryName ? String(comp.categoryName) : 'Dịch vụ phòng',
                        unit: String(comp.unit || 'lần'),
                        basePrice: 0,
                        unitPrice: 0,
                        quantity: 0,
                        discountAmount: 0,
                        totalAmount: 0,
                        isComplimentary: true,
                        offerMode: 'INCLUDED_ALL',
                        benefitSource: 'ROOM_TIER',
                        quotaIncluded: 1,
                        quotaUsed: 0,
                        quotaPerNight: null,
                        assignmentVersion: 1,
                        status: 'ACTIVE',
                        note: 'Dịch vụ miễn phí đi kèm hạng phòng tại thời điểm đặt phòng',
                      }),
                    );
                  }
                }
              }
            }
          }
        }

        // PP-P1-03 / PIT-14: Atomic campaign budget & redemption reservation inside the checkout transaction
        if (quoteCalc.appliedCampaigns && quoteCalc.appliedCampaigns.length > 0) {
          const campRepoTx =
            typeof manager.getRepository === 'function' ? manager.getRepository(PromotionCampaign) : null;
          if (campRepoTx && typeof campRepoTx.findOne === 'function') {
            for (const applied of quoteCalc.appliedCampaigns) {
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
                void notifyNextJsPromotionRevalidate(String(room.hotelId), 'PROMOTION_JUST_ENDED');
                throw new ConflictException(
                  `PROMOTION_JUST_ENDED: Chương trình giảm giá "${lockedCamp?.name || applied.code}" vừa kết thúc ngay tại thời điểm tạo đơn! Hệ thống đã cập nhật lại hóa đơn mới nhất, vui lòng kiểm tra lại giá trước khi thanh toán.`,
                );
              }
              const discAmt = Math.max(0, Math.round(Number(applied.discountAmount || 0)));
              if (!hasRemainingCampaignBudget(lockedCamp, discAmt)) {
                throw new ConflictException(
                  'PROMO_BUDGET_EXHAUSTED: Ngân sách hoặc số lượt áp dụng chương trình khuyến mãi vừa hết.',
                );
              }
              lockedCamp.budgetReserved = Number(lockedCamp.budgetReserved || 0) + discAmt;
              lockedCamp.redemptionsCount = Number(lockedCamp.redemptionsCount || 0) + 1;
              await campRepoTx.save(lockedCamp);
            }
          }
        }

        // Chốt trạng thái BookingPriceQuote đã được khóa ở đầu transaction
        if (quoteRepo && typeof quoteRepo.save === 'function') {
          if (lockedQuoteToConfirm) {
            lockedQuoteToConfirm.bookingId = savedBooking.id;
            lockedQuoteToConfirm.userId = userId;
            lockedQuoteToConfirm.status = 'CONFIRMED';
            lockedQuoteToConfirm.confirmedAt = new Date();
            lockedQuoteToConfirm.version = Number(lockedQuoteToConfirm.version || 1) + 1;
            await quoteRepo.save(lockedQuoteToConfirm);
          } else if (typeof quoteRepo.create === 'function') {
            await quoteRepo.save(
              quoteRepo.create({
                quoteCode: `QT-${savedBooking.bookingCode}`,
                hotelId: String(room.hotelId),
                bookingId: savedBooking.id,
                userId,
                roomId: String(room.id),
                roomQuantity: singleRoomCount,
                totalGuests: capacityCheck.totalGuests,
                checkInLocalDate: quoteCalc.checkInLocalDate,
                checkOutLocalDate: quoteCalc.checkOutLocalDate,
                nightsCount: quoteCalc.nightsCount,
                baseTotal: quoteCalc.baseTotal,
                discountTotal: quoteCalc.discountTotal,
                payableTotal: quoteCalc.payableTotal,
                currency: 'VND',
                hotelTimezone: 'Asia/Ho_Chi_Minh',
                priceHash: quoteCalc.priceHash,
                nightlyLines: quoteCalc.nightlyLines,
                appliedCampaigns: quoteCalc.appliedCampaigns,
                status: 'CONFIRMED',
                expiresAt: new Date(Date.now() + 20 * 60 * 1000),
                confirmedAt: new Date(),
                version: 1,
              }),
            );
          }
        }

        // Log trạng thái ban đầu PAYMENT_PENDING
        await manager.getRepository(BookingStatusLog).save(
          manager.getRepository(BookingStatusLog).create({
            bookingId: savedBooking.id,
            oldStatus: null,
            newStatus: BookingStatus.PAYMENT_PENDING,
            changedBy: userId,
            note: 'Khởi tạo phiên thanh toán VNPay (20 phút)',
          }),
        );

        // Giữ phòng (duy nhất 1 hold row trong 20 phút)
        const hold = await this.inventoryService.createInitialHold(
          {
            bookingId: savedBooking.id,
            roomId: room.id,
            quantity: singleRoomCount,
            checkInAt: checkIn,
            checkOutAt: checkOut,
            holdMinutes: 20,
          },
          manager,
        );

        // Tạo PaymentTransaction Attempt 1
        const txnRef = `${savedBooking.bookingCode}-A01`;
        const walletAmount =
          dto.useWalletBalance && this.walletService
            ? await this.walletService.reserveForPayment(manager, {
                bookingId: savedBooking.id,
                userId,
                txnRef,
                invoiceTotal: subtotal,
                isNewBooking: true,
              })
            : 0;
        const gatewayAmount = subtotal - walletAmount;
        const vnpayUrlData = this.vnpayService.buildPaymentUrl({
          txnRef,
          amount: gatewayAmount,
          orderInfo: `Thanh toan don hang ${savedBooking.bookingCode}`,
          ipAddr: clientIp,
          createDate: new Date(),
        });

        const payment = paymentRepo.create({
          bookingId: savedBooking.id,
          provider: 'VNPAY',
          attemptNo: 1,
          txnRef,
          amount: gatewayAmount.toFixed(2),
          currency: 'VND',
          status: PaymentTransactionStatus.PENDING,
          gatewayExpireAt: vnpayUrlData.paymentCutoffAt,
        });
        const savedPayment = await paymentRepo.save(payment);

        // Outbox event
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
            holdExpiresAt: hold.holdExpiresAt,
            paymentCutoffAt: vnpayUrlData.paymentCutoffAt,
          },
        );

        return {
          booking: savedBooking,
          payment: savedPayment,
          walletAmount,
          gatewayAmount,
          paymentUrl: vnpayUrlData.paymentUrl,
          paymentCutoffAt: vnpayUrlData.paymentCutoffAt,
          holdExpiresAt: hold.holdExpiresAt,
        };
      },
      { contextName: 'CheckoutService.createCheckoutSession' },
    );

    return {
      bookingId: sessionResult.booking.id,
      bookingCode: sessionResult.booking.bookingCode,
      paymentId: sessionResult.payment.id,
      txnRef: sessionResult.payment.txnRef,
      paymentUrl: sessionResult.paymentUrl,
      paymentExpiresAt: sessionResult.paymentCutoffAt.toISOString(),
      holdExpiresAt: sessionResult.holdExpiresAt.toISOString(),
      amount: sessionResult.gatewayAmount,
      invoiceTotal: subtotal,
      walletAmount: sessionResult.walletAmount,
      isIdempotentReplay: false,
    };
  }
}
