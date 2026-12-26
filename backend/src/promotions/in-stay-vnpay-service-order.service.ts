import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import {
  BookingOrderTicket,
  OrderTicketStatus,
} from '../bookings/entities/booking-order-ticket.entity';
import { assertBookingOperator } from '../bookings/services/booking-operation-policy';
import {
  ServiceRequest,
  ServiceRequestStatus,
} from '../services/entities/service-request.entity';
import { BookingServiceSnapshot } from '../services/entities/booking-service-snapshot.entity';
import { VnpayService } from '../payments/vnpay.service';
import { RefundService } from '../payments/services/refund.service';
import { MailService } from '../mail/mail.service';
import { ReliableEmailNotificationService } from '../mail/reliable-email-notification.service';
import { FolioAutoPostingService } from '../folio/folio-auto-posting.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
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
import {
  BenefitLedgerEntryType,
  BookingBenefitLedger,
} from './entities/booking-benefit-ledger.entity';
import {
  computeServiceItemPricing,
  enumerateStayNights,
  hasRemainingCampaignBudget,
  toLocalHotelDate,
} from './promotion-engine';
import { isPublishedCampaignAvailableForDirectQuote } from './pre-payment-direct-discount-policy';
import { classifyServiceForPromotion } from './paid-service-promotion-policy';
import {
  IN_STAY_BALANCE_COMPENSATION_SOURCE,
  InStayPromotionBalanceCompensationService,
} from './in-stay-benefit-compensation.service';

type RentedRoomCompensationUnit = Parameters<
  InStayPromotionBalanceCompensationService['loadRentedRoomServiceCatalogs']
>[2][number];

export type InStayServicePaymentStatus =
  | 'PAYMENT_PENDING'
  | 'PAID'
  | 'PAYMENT_FAILED'
  | 'PAYMENT_EXPIRED'
  | 'REFUNDED'
  | 'CANCELLED_UNPAID';

export type InStayServiceOrderStatus =
  | 'PAYMENT_PENDING'
  | 'PAYMENT_FAILED'
  | 'PAYMENT_EXPIRED'
  | 'AWAITING_RECEPTION_CONFIRMATION'
  | 'READY_TO_SERVE'
  | 'CANCELLED';

export interface CheckedInRoomOption {
  unitKey: string;
  ticketId: string | null;
  ticketCode: string | null;
  roomTypeId: string;
  roomTypeName: string;
  roomNumber: string | null;
  displayLabel: string;
}

export interface InStayVnpayCatalogServiceItem {
  serviceId: string;
  serviceName: string;
  unit: string;
  roomTypeId: string;
  roomTypeName: string;
  roomNumber: string | null;
  ticketId: string | null;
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

export interface InStayVnpayCatalogResponse {
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  hotelName: string | null;
  bookingStatus: string;
  isEligibleInStay: boolean;
  checkedInRooms: CheckedInRoomOption[];
  customerAvailableServiceBalance: number;
  services: InStayVnpayCatalogServiceItem[];
}

export interface InStayServiceOrderLineSelection {
  serviceId: string;
  quantity: number;
  roomTypeId?: string;
  ticketId?: string | null;
}

export interface PreviewInStayVnpayOrderInput {
  items?: InStayServiceOrderLineSelection[];
  serviceId?: string;
  quantity?: number;
  roomTypeId?: string;
  ticketId?: string | null;
  useBenefitBalance?: boolean;
  note?: string;
}

export interface CreateInStayVnpayOrderInput extends PreviewInStayVnpayOrderInput {
  note?: string;
}

export interface InStayServiceOrderComputedLine {
  serviceId: string;
  serviceName: string;
  unit: string;
  roomTypeId: string;
  roomTypeName: string;
  roomNumber: string | null;
  ticketId: string | null;
  requestedQuantity: number;
  tierFreeUnitsApplied: number;
  payableQuantity: number;
  unitPrice: number;
  grossAmount: number;
  directDiscountAmount: number;
  netAmountAfterPromo: number;
  appliedCampaign: {
    campaignId: string;
    campaignCode: string;
    campaignName: string;
    campaignVersion: number;
    discountType: string;
    discountValue: number;
  } | null;
}

export interface InStayVnpayOrderPreviewResult {
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  roomTypeId: string;
  roomTypeName: string;
  roomNumber: string | null;
  ticketId: string | null;
  items: InStayServiceOrderComputedLine[];
  grossAmount: number;
  directDiscountAmount: number;
  amountAfterDirectPromotion: number;
  availableCustomerServiceBalance: number;
  benefitBalanceApplied: number;
  finalPayableAmount: number;
}

export interface InStayServiceInvoiceDto {
  id: string;
  invoiceCode: string;
  txnRef: string;
  attemptNo: number;
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  hotelName?: string | null;
  userId: string;
  customerName?: string | null;
  customerEmail?: string | null;
  handledBy?: string | null;
  handledByName?: string | null;
  ticketId: string | null;
  ticketCode: string | null;
  roomTypeId: string;
  roomTypeName: string;
  roomNumber: string | null;
  items: InStayServiceOrderComputedLine[];
  grossAmount: number;
  directDiscountAmount: number;
  benefitBalanceApplied: number;
  finalPayableAmount: number;
  paymentStatus: InStayServicePaymentStatus;
  orderStatus: InStayServiceOrderStatus;
  vnpTransactionNo: string | null;
  bankCode: string | null;
  paidAt: string | null;
  gatewayExpireAt: string | null;
  serviceRequestIds: number[];
  note: string | null;
  confirmedBy: string | null;
  confirmedByName: string | null;
  confirmedAt: string | null;
  confirmNote: string | null;
  cancelledBy: string | null;
  cancelledByName: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  refundAmount: number;
  refundProviderRef: string | null;
  emailSentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface InternalStoredInvoiceRecord extends InStayServiceInvoiceDto {
  benefitDeductions: Array<{ accountId: string; amount: number }>;
}

const PAYMENT_MINUTES = 20;
/** Khách có thể trả đúng phút cuối, kết quả VNPay về muộn hơn giờ hết hạn một chút. */
const LATE_RESULT_GRACE_MS = 5 * 60 * 1000;

const isSettled = (invoice: { paymentStatus: string }) =>
  invoice.paymentStatus === 'PAID' || invoice.paymentStatus === 'REFUNDED';

const TERMINAL_NON_STAY_BOOKING_STATUSES = new Set<string>([
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.PAYMENT_FAILED,
  BookingStatus.PAYMENT_EXPIRED,
  BookingStatus.COMPLETED,
  BookingStatus.CANCELLED,
  BookingStatus.REJECTED,
  BookingStatus.NO_SHOW,
  BookingStatus.CLOSED_NO_SHOW,
]);

/**
 * MODULE TÁCH RIÊNG: ĐẶT MUA DỊCH VỤ PHÒNG TRẢ PHÍ TRONG KỲ LƯU TRÚ QUA CỔNG VNPAY
 *
 * - Hoàn toàn tách biệt khỏi `payment_transactions` của đơn phòng (`TRV-...`) bằng bảng riêng
 *   `in_stay_service_invoices` và tiền tố mã tham chiếu `SRV-...` để không bao giờ làm sai lệch
 *   trạng thái thanh toán hay luồng hủy của đơn đặt phòng gốc.
 * - Chỉ mở cho khách hàng đang thực tế trong kỳ lưu trú tại phòng (`CHECKED_IN`).
 * - Chỉ hiển thị & cho phép đặt các dịch vụ trả phí mà Quản lý khách sạn đã tạo và gắn trực tiếp
 *   vào loại phòng khách đang ở (`room_service_assignments`).
 * - Tự động tính giảm giá trực tiếp nếu có chương trình khuyến mãi dịch vụ đang hoạt động.
 * - Mở cổng thanh toán online VNPay -> Khi thanh toán thành công (IPN / Return URL):
 *   + Gửi Gmail thông báo đặt hàng dịch vụ trả phí thành công kèm lời cảm ơn.
 *   + Chuyển sang trạng thái `AWAITING_RECEPTION_CONFIRMATION` (Chờ lễ tân kiểm tra & xác nhận).
 *   + Khi lễ tân nhấn xác nhận trên Dashboard -> chuyển sang `READY_TO_SERVE` (Sẵn sàng đáp ứng).
 * - Nếu hóa đơn dịch vụ đã thanh toán bị hủy trước khi hoàn tất -> gọi `RefundService.processRefund`
 *   hoàn tiền thật qua cổng VNPay + hoàn lại ngân sách KM & số dư ưu đãi.
 * - Mỗi lần mua là một hóa đơn riêng, mã riêng, luôn bắt đầu ở "chờ thanh toán". Trạng thái chỉ đổi theo
 *   kết quả VNPay của chính mã đó; hóa đơn đã trả tiền được khóa, chỉ còn xem, xác nhận phục vụ hoặc hoàn tiền.
 */
@Injectable()
export class InStayVnpayServiceOrderService {
  private readonly logger = new Logger(InStayVnpayServiceOrderService.name);
  private tableEnsured = false;
  private memorySeq = 1;
  private readonly memoryStore = new Map<string, InternalStoredInvoiceRecord>();

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(PromotionCampaign)
    private readonly campaignRepo: Repository<PromotionCampaign>,
    @InjectRepository(BookingBenefitAccount)
    private readonly accountRepo: Repository<BookingBenefitAccount>,
    @InjectRepository(BookingBenefitLedger)
    private readonly ledgerRepo: Repository<BookingBenefitLedger>,
    @InjectRepository(ServiceRequest)
    private readonly serviceRequestRepo: Repository<ServiceRequest>,
    @Inject(forwardRef(() => VnpayService))
    private readonly vnpayService: VnpayService,
    @Inject(forwardRef(() => RefundService))
    private readonly refundService: RefundService,
    private readonly staffAvailabilityService: StaffAvailabilityService,
    private readonly inStayCompensationService: InStayPromotionBalanceCompensationService,
    private readonly dataSource: DataSource,
    @Optional()
    private readonly mailService?: MailService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    private readonly folioAutoPostingService?: FolioAutoPostingService,
    @Optional()
    private readonly reliableEmailService?: ReliableEmailNotificationService,
  ) {}

  private hasRealSqlEngine(): boolean {
    return typeof this.dataSource?.query === 'function';
  }

  async ensureTable(): Promise<boolean> {
    if (this.tableEnsured) return true;
    if (!this.hasRealSqlEngine()) return false;
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS in_stay_service_invoices (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          invoice_code VARCHAR(80) NOT NULL,
          txn_ref VARCHAR(64) NOT NULL,
          attempt_no INT UNSIGNED NOT NULL DEFAULT 1,
          booking_id BIGINT UNSIGNED NOT NULL,
          booking_code VARCHAR(64) NOT NULL,
          hotel_id BIGINT UNSIGNED NOT NULL,
          user_id BIGINT UNSIGNED NOT NULL,
          ticket_id BIGINT UNSIGNED NULL,
          ticket_code VARCHAR(80) NULL,
          room_type_id BIGINT UNSIGNED NOT NULL,
          room_type_name VARCHAR(180) NOT NULL,
          room_number VARCHAR(50) NULL,
          items_json LONGTEXT NOT NULL,
          gross_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          direct_discount_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          benefit_balance_applied DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          final_payable_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          payment_status VARCHAR(32) NOT NULL DEFAULT 'PAYMENT_PENDING',
          order_status VARCHAR(40) NOT NULL DEFAULT 'PAYMENT_PENDING',
          vnp_transaction_no VARCHAR(80) NULL,
          vnp_response_code VARCHAR(16) NULL,
          bank_code VARCHAR(40) NULL,
          card_type VARCHAR(40) NULL,
          paid_at DATETIME NULL,
          gateway_expire_at DATETIME NULL,
          service_request_ids_json TEXT NULL,
          benefit_deductions_json TEXT NULL,
          note VARCHAR(500) NULL,
          confirmed_by BIGINT UNSIGNED NULL,
          confirmed_by_name VARCHAR(160) NULL,
          confirmed_at DATETIME NULL,
          confirm_note VARCHAR(500) NULL,
          cancelled_by BIGINT UNSIGNED NULL,
          cancelled_by_name VARCHAR(160) NULL,
          cancelled_at DATETIME NULL,
          cancel_reason VARCHAR(500) NULL,
          refund_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          refund_provider_ref VARCHAR(160) NULL,
          email_sent_at DATETIME NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_instay_svc_inv_code (invoice_code),
          UNIQUE KEY uq_instay_svc_txn_ref (txn_ref),
          KEY idx_instay_svc_booking (booking_id),
          KEY idx_instay_svc_hotel_status (hotel_id, order_status),
          KEY idx_instay_svc_user (user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      this.tableEnsured = true;
      return true;
    } catch (err) {
      this.logger.error(`Không mở được bảng hóa đơn dịch vụ: ${String(err)}`);
      return false;
    }
  }

  private parseJsonArray<T>(raw: unknown): T[] {
    if (Array.isArray(raw)) return raw as T[];
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? (parsed as T[]) : [];
      } catch {
        return [];
      }
    }
    return [];
  }

  private mapDbRowToRecord(row: Record<string, any>): InternalStoredInvoiceRecord {
    const now = new Date();
    let paymentStatus = String(
      row.paymentStatus || row.payment_status || 'PAYMENT_PENDING',
    ) as InStayServicePaymentStatus;
    let orderStatus = String(
      row.orderStatus || row.order_status || 'PAYMENT_PENDING',
    ) as InStayServiceOrderStatus;

    const gatewayExpireRaw = row.gatewayExpireAt ?? row.gateway_expire_at ?? null;
    const gatewayExpireAt = gatewayExpireRaw ? new Date(gatewayExpireRaw) : null;
    if (
      paymentStatus === 'PAYMENT_PENDING' &&
      orderStatus === 'PAYMENT_PENDING' &&
      gatewayExpireAt &&
      !Number.isNaN(gatewayExpireAt.getTime()) &&
      gatewayExpireAt <= now
    ) {
      paymentStatus = 'PAYMENT_EXPIRED';
      orderStatus = 'PAYMENT_EXPIRED';
    }

    return {
      id: String(row.id),
      invoiceCode: String(row.invoiceCode ?? row.invoice_code),
      txnRef: String(row.txnRef ?? row.txn_ref),
      attemptNo: Number(row.attemptNo ?? row.attempt_no ?? 1),
      bookingId: String(row.bookingId ?? row.booking_id),
      bookingCode: String(row.bookingCode ?? row.booking_code),
      hotelId: String(row.hotelId ?? row.hotel_id),
      hotelName: row.hotelName ?? row.hotel_name ?? null,
      userId: String(row.userId ?? row.user_id),
      customerName:
        row.customerName ?? row.customer_name ?? row.contactName ?? row.contact_name ?? null,
      customerEmail:
        row.customerEmail ?? row.customer_email ?? row.contactEmail ?? row.contact_email ?? null,
      handledBy:
        row.handledBy !== undefined && row.handledBy !== null
          ? String(row.handledBy)
          : row.handled_by !== undefined && row.handled_by !== null
            ? String(row.handled_by)
            : null,
      handledByName: row.handledByName ?? row.handled_by_name ?? null,
      ticketId:
        row.ticketId !== undefined && row.ticketId !== null
          ? String(row.ticketId)
          : row.ticket_id !== undefined && row.ticket_id !== null
            ? String(row.ticket_id)
            : null,
      ticketCode: row.ticketCode ?? row.ticket_code ?? null,
      roomTypeId: String(row.roomTypeId ?? row.room_type_id),
      roomTypeName: String(row.roomTypeName ?? row.room_type_name),
      roomNumber: row.roomNumber ?? row.room_number ?? null,
      items: this.parseJsonArray<InStayServiceOrderComputedLine>(
        row.items ?? row.itemsJson ?? row.items_json,
      ),
      grossAmount: Math.round(Number(row.grossAmount ?? row.gross_amount ?? 0)),
      directDiscountAmount: Math.round(
        Number(row.directDiscountAmount ?? row.direct_discount_amount ?? 0),
      ),
      benefitBalanceApplied: Math.round(
        Number(row.benefitBalanceApplied ?? row.benefit_balance_applied ?? 0),
      ),
      finalPayableAmount: Math.round(
        Number(row.finalPayableAmount ?? row.final_payable_amount ?? 0),
      ),
      paymentStatus,
      orderStatus,
      vnpTransactionNo: row.vnpTransactionNo ?? row.vnp_transaction_no ?? null,
      bankCode: row.bankCode ?? row.bank_code ?? null,
      paidAt:
        row.paidAt || row.paid_at
          ? new Date(row.paidAt ?? row.paid_at).toISOString()
          : null,
      gatewayExpireAt:
        gatewayExpireAt && !Number.isNaN(gatewayExpireAt.getTime())
          ? gatewayExpireAt.toISOString()
          : null,
      serviceRequestIds: this.parseJsonArray<number>(
        row.serviceRequestIds ??
          row.serviceRequestIdsJson ??
          row.service_request_ids_json,
      ).map((n) => Number(n)),
      benefitDeductions: this.parseJsonArray<{ accountId: string; amount: number }>(
        row.benefitDeductions ??
          row.benefitDeductionsJson ??
          row.benefit_deductions_json,
      ),
      note: row.note ?? null,
      confirmedBy:
        row.confirmedBy !== undefined && row.confirmedBy !== null
          ? String(row.confirmedBy)
          : row.confirmed_by !== undefined && row.confirmed_by !== null
            ? String(row.confirmed_by)
            : null,
      confirmedByName: row.confirmedByName ?? row.confirmed_by_name ?? null,
      confirmedAt:
        row.confirmedAt || row.confirmed_at
          ? new Date(row.confirmedAt ?? row.confirmed_at).toISOString()
          : null,
      confirmNote: row.confirmNote ?? row.confirm_note ?? null,
      cancelledBy:
        row.cancelledBy !== undefined && row.cancelledBy !== null
          ? String(row.cancelledBy)
          : row.cancelled_by !== undefined && row.cancelled_by !== null
            ? String(row.cancelled_by)
            : null,
      cancelledByName: row.cancelledByName ?? row.cancelled_by_name ?? null,
      cancelledAt:
        row.cancelledAt || row.cancelled_at
          ? new Date(row.cancelledAt ?? row.cancelled_at).toISOString()
          : null,
      cancelReason: row.cancelReason ?? row.cancel_reason ?? null,
      refundAmount: Math.round(Number(row.refundAmount ?? row.refund_amount ?? 0)),
      refundProviderRef: row.refundProviderRef ?? row.refund_provider_ref ?? null,
      emailSentAt:
        row.emailSentAt || row.email_sent_at
          ? new Date(row.emailSentAt ?? row.email_sent_at).toISOString()
          : null,
      createdAt: new Date(
        row.createdAt ?? row.created_at ?? new Date(),
      ).toISOString(),
      updatedAt: new Date(
        row.updatedAt ?? row.updated_at ?? new Date(),
      ).toISOString(),
    };
  }

  private stripInternalFields(rec: InternalStoredInvoiceRecord): InStayServiceInvoiceDto {
    const { benefitDeductions: _ignored, ...dto } = rec;
    return dto;
  }

  private buildServiceTxnRef(bookingId: string | number): string {
    return `SRV-${bookingId}-${randomBytes(6).toString('hex').toUpperCase()}`;
  }

  private async assertCanAccessBooking(
    em: EntityManager,
    booking: Booking,
    actor?: { id: string; role: string },
  ): Promise<void> {
    if (!actor || actor.role === 'ADMIN' || actor.role === 'SYSTEM') return;
    if (actor.role === 'CUSTOMER') {
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException(
          'Bạn không có quyền thao tác dịch vụ trên đơn đặt phòng của khách hàng khác.',
        );
      }
      return;
    }
    if (actor.role !== 'EMPLOYEE') {
      throw new ForbiddenException('Tài khoản không có quyền truy cập dịch vụ phòng.');
    }
    const isMgr = await this.staffAvailabilityService.isManagerAtHotel(
      actor.id,
      String(booking.hotelId),
    );
    if (isMgr) return;

    if (typeof em?.query === 'function') {
      const rows = (await em
        .query(
          `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
          [booking.hotelId, actor.id],
        )
        .catch(() => [])) as Array<{ id?: string }>;
      if (Array.isArray(rows) && rows.length > 0) return;
    }
    await assertBookingOperator(em, booking, actor);
  }

  private async assertStaffCanManageServiceOrder(
    em: EntityManager,
    booking: Booking,
    actor: { id: string; role: string },
  ): Promise<string> {
    if (actor.role === 'CUSTOMER') {
      throw new ForbiddenException(
        'Chỉ nhân viên lễ tân phụ trách hoặc Quản lý khách sạn mới có quyền xác nhận đơn dịch vụ.',
      );
    }
    let actorName = actor.role === 'ADMIN' ? 'Quản trị viên' : 'Lễ tân khách sạn';
    if (typeof em?.query === 'function') {
      const uRows = (await em
        .query(`SELECT full_name AS fullName FROM users WHERE id = ? LIMIT 1`, [
          actor.id,
        ])
        .catch(() => [])) as Array<{ fullName?: string }>;
      if (uRows?.[0]?.fullName) actorName = uRows[0].fullName;
    }

    if (actor.role === 'ADMIN') return actorName;

    const isMgr = await this.staffAvailabilityService.isManagerAtHotel(
      actor.id,
      String(booking.hotelId),
    );
    if (isMgr) return actorName;

    if (booking.handledBy) {
      if (typeof em?.query === 'function') {
        await assertBookingOperator(em, booking, actor);
        return actorName;
      }
      if (String(booking.handledBy) === String(actor.id)) {
        return actorName;
      }
    }

    if (typeof em?.query === 'function') {
      const rows = (await em
        .query(
          `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
          [booking.hotelId, actor.id],
        )
        .catch(() => [])) as Array<{ id?: string }>;
      if (Array.isArray(rows) && rows.length > 0) return actorName;
    }

    throw new ForbiddenException(
      'Bạn không thuộc nhân sự lễ tân hoặc quản lý phụ trách khách sạn của đơn này.',
    );
  }

  /**
   * Kiểm tra khách hàng bắt buộc đang trong kỳ lưu trú tại phòng (`CHECKED_IN`)
   * và trả về danh sách phòng cụ thể khách đang ở.
   */
  private async resolveCheckedInStayUnits(
    em: EntityManager,
    booking: Booking,
    stayNightsCount: number,
  ): Promise<{
    checkedInRooms: CheckedInRoomOption[];
    rentedUnits: RentedRoomCompensationUnit[];
  }> {
    if (TERMINAL_NON_STAY_BOOKING_STATUSES.has(String(booking.status))) {
      throw new BadRequestException(
        `Chỉ khi quý khách đã nhận phòng và đang trong kỳ lưu trú tại khách sạn mới có thể đặt mua sử dụng dịch vụ phòng (trạng thái hiện tại: ${booking.status}).`,
      );
    }

    let allTickets: BookingOrderTicket[] = [];
    try {
      if (typeof em.getRepository === 'function') {
        const ticketRepo = em.getRepository(BookingOrderTicket);
        if (ticketRepo && typeof ticketRepo.find === 'function') {
          allTickets =
            (await ticketRepo.find({
              where: { bookingId: String(booking.id) },
              order: { ticketIndex: 'ASC' },
            })) || [];
        }
      }
    } catch {
      allTickets = [];
    }

    const checkedInTickets = allTickets.filter(
      (t) => t.ticketStatus === OrderTicketStatus.CHECKED_IN,
    );

    const isBookingCheckedIn = booking.status === BookingStatus.CHECKED_IN;
    if (!isBookingCheckedIn && checkedInTickets.length === 0) {
      throw new BadRequestException(
        'Quý khách chưa làm thủ tục nhận phòng (Check-in) nên chưa thể đặt mua sử dụng dịch vụ phòng trong kỳ lưu trú.',
      );
    }

    if (checkedInTickets.length > 0) {
      const checkedInRooms: CheckedInRoomOption[] = [];
      const rentedUnits: RentedRoomCompensationUnit[] = [];
      for (const tk of checkedInTickets) {
        const roomNo = tk.allocatedRoomNumber ? String(tk.allocatedRoomNumber) : null;
        const rTypeName = tk.roomTypeName || `Hạng phòng #${tk.roomTypeId}`;
        const displayLabel = roomNo
          ? `Phòng ${roomNo} — ${rTypeName}`
          : `${tk.ticketLabel || tk.ticketCode} — ${rTypeName}`;
        const unitKey = `ticket:${tk.id}:room:${tk.roomTypeId}`;

        checkedInRooms.push({
          unitKey,
          ticketId: String(tk.id),
          ticketCode: tk.ticketCode || null,
          roomTypeId: String(tk.roomTypeId),
          roomTypeName: rTypeName,
          roomNumber: roomNo,
          displayLabel,
        });
        rentedUnits.push({
          unitKey,
          ticketId: String(tk.id),
          ticketCode: tk.ticketCode || null,
          roomTypeId: String(tk.roomTypeId),
          roomTypeName: rTypeName,
          quantity: 1,
          baseRatePerNight:
            stayNightsCount > 0
              ? Math.round(Number(tk.roomGrossAmount || 0) / stayNightsCount)
              : 0,
        });
      }
      return { checkedInRooms, rentedUnits };
    }

    const { rentedUnits } =
      await this.inStayCompensationService.loadActiveRentedRoomUnits(
        em,
        booking,
        stayNightsCount,
      );
    if (rentedUnits.length === 0) {
      throw new BadRequestException(
        'Không xác định được thông tin phòng đang lưu trú của đơn đặt phòng.',
      );
    }

    const checkedInRooms: CheckedInRoomOption[] = rentedUnits.map((u) => ({
      unitKey: u.unitKey,
      ticketId: u.ticketId || null,
      ticketCode: u.ticketCode || null,
      roomTypeId: String(u.roomTypeId),
      roomTypeName: u.roomTypeName,
      roomNumber: null,
      displayLabel: `Phòng ${u.roomTypeName}`,
    }));

    return { checkedInRooms, rentedUnits };
  }

  private async loadUsableServiceBenefitAccounts(
    em: EntityManager,
    booking: Booking,
    lockForWrite = false,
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
          ...(lockForWrite ? { lock: { mode: 'pessimistic_write' as const } } : {}),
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

  /** Số dư dùng được cho hóa đơn này, đã trừ phần các hóa đơn khác đang chờ khách trả VNPay giữ chỗ. */
  private async availableBenefitBalance(
    em: EntityManager,
    booking: Booking,
    invoiceId?: string,
  ): Promise<number> {
    const accounts = await this.loadUsableServiceBenefitAccounts(em, booking, Boolean(invoiceId));
    const balance = accounts.reduce(
      (sum, acc) => sum + Math.max(0, Math.round(Number(acc.availableAmount || 0))),
      0,
    );
    if (balance <= 0) return 0;

    const openAfter = new Date(Date.now() - LATE_RESULT_GRACE_MS);
    let held: number;
    if (await this.usesDatabase()) {
      const [row] = await this.dataSource.query(
        `SELECT COALESCE(SUM(benefit_balance_applied), 0) AS held
         FROM in_stay_service_invoices
         WHERE user_id = ? AND hotel_id = ? AND id <> ?
           AND payment_status = 'PAYMENT_PENDING' AND gateway_expire_at > ?`,
        [booking.userId, booking.hotelId, invoiceId || 0, openAfter],
      );
      held = Number(row?.held || 0);
    } else {
      held = [...this.memoryStore.values()]
        .filter(
          (r) =>
            r.id !== invoiceId &&
            r.userId === String(booking.userId) &&
            r.hotelId === String(booking.hotelId) &&
            r.paymentStatus === 'PAYMENT_PENDING' &&
            r.gatewayExpireAt !== null &&
            new Date(r.gatewayExpireAt) > openAfter,
        )
        .reduce((sum, r) => sum + r.benefitBalanceApplied, 0);
    }
    return Math.max(0, balance - Math.round(held));
  }

  private async computeRemainingFreeTierQuota(params: {
    em: EntityManager;
    booking: Booking;
    serviceId: string;
    includedPerCycle: number;
    quotaCycle: string | null;
    roomQuantity: number;
    stayNightsCount: number;
  }): Promise<{
    remainingFreeQuota: number;
    activeSnapshot: BookingServiceSnapshot | null;
  }> {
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

  /**
   * 1. Tải danh sách dịch vụ trả phí đã được Quản lý khách sạn gắn cho chính loại phòng khách đang lưu trú
   */
  async getCheckedInCatalog(
    bookingId: string,
    actor: { id: string; role: string },
    atMoment: Date = new Date(),
  ): Promise<InStayVnpayCatalogResponse> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }
    const em = this.bookingRepo.manager;
    await this.assertCanAccessBooking(em, booking, actor);

    const checkInLocal = toLocalHotelDate(booking.checkInAt, 'Asia/Ho_Chi_Minh');
    const checkOutLocal = toLocalHotelDate(booking.checkOutAt, 'Asia/Ho_Chi_Minh');
    const stayNights = enumerateStayNights(checkInLocal, checkOutLocal);

    const { checkedInRooms, rentedUnits } = await this.resolveCheckedInStayUnits(
      em,
      booking,
      stayNights.length,
    );

    const catalogs =
      await this.inStayCompensationService.loadRentedRoomServiceCatalogs(
        em,
        String(booking.hotelId),
        rentedUnits,
      );

    const rawCampaigns =
      (await this.campaignRepo.find({
        where: {
          hotelId: String(booking.hotelId),
          status: PromotionCampaignStatus.ACTIVE,
        },
      })) || [];
    const activeCampaigns = rawCampaigns.filter((c) =>
      hasRemainingCampaignBudget(c, 1),
    );

    const customerAvailableServiceBalance = await this.availableBenefitBalance(em, booking);

    let hotelName: string | null = null;
    if (typeof em?.query === 'function') {
      const hRows = (await em
        .query(`SELECT name FROM hotels WHERE id = ? LIMIT 1`, [booking.hotelId])
        .catch(() => [])) as Array<{ name?: string }>;
      hotelName = hRows?.[0]?.name || null;
    }

    const services: InStayVnpayCatalogServiceItem[] = [];
    const seenRoomTypeService = new Set<string>();

    for (const roomOpt of checkedInRooms) {
      const roomCat = catalogs.get(String(roomOpt.roomTypeId));
      // CHỈ lấy các dịch vụ được Quản lý khách sạn gắn rõ ràng cho loại phòng này
      if (!roomCat || !roomCat.hasExplicitCatalog) continue;

      for (const [sid, rawCand] of roomCat.servicesById.entries()) {
        const dedupKey = `${roomOpt.roomTypeId}:${sid}`;
        if (seenRoomTypeService.has(dedupKey)) continue;

        const classified = classifyServiceForPromotion(rawCand);
        if (
          !classified.eligibleForServicePromotion ||
          classified.isFreeAllOnThisLuxuryTier ||
          classified.paidUnitPrice <= 0
        ) {
          continue;
        }

        seenRoomTypeService.add(dedupKey);
        const unitInfo =
          rentedUnits.find((u) => String(u.roomTypeId) === String(roomOpt.roomTypeId)) ||
          rentedUnits[0];

        const { remainingFreeQuota } = await this.computeRemainingFreeTierQuota({
          em,
          booking,
          serviceId: sid,
          includedPerCycle: classified.includedFreeUnits,
          quotaCycle: classified.quotaCycle ?? null,
          roomQuantity: unitInfo?.quantity || 1,
          stayNightsCount: stayNights.length,
        });

        const oneUnitPriced = computeServiceItemPricing({
          hotelId: String(booking.hotelId),
          roomId: String(roomOpt.roomTypeId),
          serviceId: sid,
          baseUnitPrice: classified.paidUnitPrice,
          quantity: 1,
          usageAt: atMoment,
          activeCampaigns,
          orderCreatedAt: atMoment,
        });

        const promoValid =
          oneUnitPriced.appliedCampaign &&
          oneUnitPriced.discountAmount > 0 &&
          hasRemainingCampaignBudget(
            oneUnitPriced.appliedCampaign,
            oneUnitPriced.discountAmount,
          );

        services.push({
          serviceId: sid,
          serviceName: classified.name,
          unit: classified.unit,
          roomTypeId: String(roomOpt.roomTypeId),
          roomTypeName: roomOpt.roomTypeName,
          roomNumber: roomOpt.roomNumber,
          ticketId: roomOpt.ticketId,
          unitPrice: classified.paidUnitPrice,
          remainingFreeTierQuota: remainingFreeQuota,
          activePromotion:
            promoValid && oneUnitPriced.appliedCampaign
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
      hotelName,
      bookingStatus: String(booking.status),
      isEligibleInStay: true,
      checkedInRooms,
      customerAvailableServiceBalance,
      services,
    };
  }

  private normalizeSelections(
    input: PreviewInStayVnpayOrderInput,
  ): InStayServiceOrderLineSelection[] {
    const rawList: InStayServiceOrderLineSelection[] =
      Array.isArray(input.items) && input.items.length > 0
        ? input.items
        : input.serviceId
          ? [
              {
                serviceId: String(input.serviceId),
                quantity: Number(input.quantity || 1),
                roomTypeId: input.roomTypeId,
                ticketId: input.ticketId,
              },
            ]
          : [];

    const merged = new Map<string, InStayServiceOrderLineSelection>();
    for (const item of rawList) {
      const sid = String(item.serviceId || '').trim();
      const qty = Math.floor(Number(item.quantity || 0));
      if (!sid || !Number.isFinite(qty) || qty <= 0) continue;
      const key = `${item.roomTypeId || ''}:${sid}`;
      const existing = merged.get(key);
      if (existing) {
        existing.quantity += qty;
      } else {
        merged.set(key, {
          serviceId: sid,
          quantity: qty,
          roomTypeId: item.roomTypeId ? String(item.roomTypeId) : undefined,
          ticketId: item.ticketId ? String(item.ticketId) : null,
        });
      }
    }

    const result = [...merged.values()];
    if (result.length === 0) {
      throw new BadRequestException(
        'Vui lòng chọn ít nhất 1 dịch vụ trả phí với số lượng từ 1 trở lên.',
      );
    }
    return result;
  }

  private async computeOrderPreviewInternal(
    em: EntityManager,
    booking: Booking,
    input: PreviewInStayVnpayOrderInput,
    atMoment: Date = new Date(),
  ): Promise<InStayVnpayOrderPreviewResult> {
    const selections = this.normalizeSelections(input);
    const checkInLocal = toLocalHotelDate(booking.checkInAt, 'Asia/Ho_Chi_Minh');
    const checkOutLocal = toLocalHotelDate(booking.checkOutAt, 'Asia/Ho_Chi_Minh');
    const stayNights = enumerateStayNights(checkInLocal, checkOutLocal);

    const { checkedInRooms, rentedUnits } = await this.resolveCheckedInStayUnits(
      em,
      booking,
      stayNights.length,
    );

    const catalogs =
      await this.inStayCompensationService.loadRentedRoomServiceCatalogs(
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

    // Theo dõi ngân sách khuyến mãi tạm tính giữa nhiều dịch vụ trong cùng 1 giỏ
    const simulatedCampaignSpend = new Map<string, number>();
    const computedLines: InStayServiceOrderComputedLine[] = [];

    for (const sel of selections) {
      const targetRooms = sel.ticketId
        ? checkedInRooms.filter((r) => String(r.ticketId) === String(sel.ticketId))
        : sel.roomTypeId
          ? checkedInRooms.filter(
              (r) => String(r.roomTypeId) === String(sel.roomTypeId),
            )
          : checkedInRooms;

      const candidateRooms =
        targetRooms.length > 0 ? targetRooms : checkedInRooms;

      let matchedRoom: CheckedInRoomOption | null = null;
      let matchedClassified: ReturnType<typeof classifyServiceForPromotion> | null =
        null;

      for (const rm of candidateRooms) {
        const cat = catalogs.get(String(rm.roomTypeId));
        if (!cat || !cat.hasExplicitCatalog) continue;
        const cand = cat.servicesById.get(sel.serviceId);
        if (!cand) continue;

        const classified = classifyServiceForPromotion(cand);
        if (
          !classified.eligibleForServicePromotion ||
          classified.isFreeAllOnThisLuxuryTier ||
          classified.paidUnitPrice <= 0
        ) {
          throw new BadRequestException(
            `Dịch vụ "${classified.name}" là dịch vụ miễn phí theo hạng phòng, không thuộc danh mục dịch vụ trả phí.`,
          );
        }
        matchedRoom = rm;
        matchedClassified = classified;
        break;
      }

      if (!matchedRoom || !matchedClassified) {
        throw new BadRequestException(
          `Dịch vụ #${sel.serviceId} không được Quản lý khách sạn gắn cho loại phòng quý khách đang lưu trú.`,
        );
      }

      const unitInfo =
        rentedUnits.find(
          (u) => String(u.roomTypeId) === String(matchedRoom!.roomTypeId),
        ) || rentedUnits[0];

      const { remainingFreeQuota } = await this.computeRemainingFreeTierQuota({
        em,
        booking,
        serviceId: sel.serviceId,
        includedPerCycle: matchedClassified.includedFreeUnits,
        quotaCycle: matchedClassified.quotaCycle ?? null,
        roomQuantity: unitInfo?.quantity || 1,
        stayNightsCount: stayNights.length,
      });

      const tierFreeUnitsApplied = Math.min(sel.quantity, remainingFreeQuota);
      const payableQuantity = Math.max(0, sel.quantity - tierFreeUnitsApplied);
      const grossAmount = payableQuantity * matchedClassified.paidUnitPrice;

      let directDiscountAmount = 0;
      let appliedCampaignSummary: InStayServiceOrderComputedLine['appliedCampaign'] =
        null;

      if (payableQuantity > 0) {
        const budgetFilteredCampaigns = activeCampaigns.filter((c) => {
          const alreadySim = simulatedCampaignSpend.get(String(c.id)) || 0;
          return hasRemainingCampaignBudget(c, alreadySim + 1);
        });

        const priced = computeServiceItemPricing({
          hotelId: String(booking.hotelId),
          roomId: String(matchedRoom.roomTypeId),
          serviceId: sel.serviceId,
          baseUnitPrice: matchedClassified.paidUnitPrice,
          quantity: payableQuantity,
          usageAt: atMoment,
          activeCampaigns: budgetFilteredCampaigns,
          orderCreatedAt: atMoment,
        });

        if (priced.appliedCampaign && priced.discountAmount > 0) {
          const c = priced.appliedCampaign;
          const prevSim = simulatedCampaignSpend.get(String(c.id)) || 0;
          let allowedDiscount = priced.discountAmount;
          if (c.budgetTotal !== null && c.budgetTotal !== undefined && Number(c.budgetTotal) > 0) {
            const capLeft = Math.max(
              0,
              Math.round(
                Number(c.budgetTotal) +
                  Number(c.budgetReversed || 0) -
                  Number(c.budgetConsumed || 0) -
                  Number(c.budgetReserved || 0) -
                  prevSim,
              ),
            );
            allowedDiscount = Math.min(allowedDiscount, capLeft);
          }

          if (allowedDiscount > 0) {
            directDiscountAmount = allowedDiscount;
            simulatedCampaignSpend.set(
              String(c.id),
              prevSim + directDiscountAmount,
            );
            appliedCampaignSummary = {
              campaignId: String(c.id),
              campaignCode: c.code,
              campaignName: c.name,
              campaignVersion: Number(c.version || 1),
              discountType:
                c.packageConfig?.serviceDiscountType || c.discountType,
              discountValue: Number(
                c.packageConfig?.serviceDiscountValue ?? c.discountValue ?? 0,
              ),
            };
          }
        }
      }

      const netAmountAfterPromo = Math.max(0, grossAmount - directDiscountAmount);
      computedLines.push({
        serviceId: sel.serviceId,
        serviceName: matchedClassified.name,
        unit: matchedClassified.unit,
        roomTypeId: String(matchedRoom.roomTypeId),
        roomTypeName: matchedRoom.roomTypeName,
        roomNumber: matchedRoom.roomNumber,
        ticketId: matchedRoom.ticketId,
        requestedQuantity: sel.quantity,
        tierFreeUnitsApplied,
        payableQuantity,
        unitPrice: matchedClassified.paidUnitPrice,
        grossAmount,
        directDiscountAmount,
        netAmountAfterPromo,
        appliedCampaign: appliedCampaignSummary,
      });
    }

    const totalGross = computedLines.reduce((s, l) => s + l.grossAmount, 0);
    if (totalGross <= 0) {
      throw new BadRequestException(
        'Các suất dịch vụ vừa chọn đều nằm trong hạn mức miễn phí của hạng phòng, không phát sinh hóa đơn trả phí.',
      );
    }

    const totalDirectDiscount = computedLines.reduce(
      (s, l) => s + l.directDiscountAmount,
      0,
    );
    const amountAfterDirectPromotion = Math.max(
      0,
      totalGross - totalDirectDiscount,
    );

    const availableCustomerServiceBalance = await this.availableBenefitBalance(em, booking);

    const benefitBalanceApplied = Boolean(input.useBenefitBalance)
      ? Math.min(availableCustomerServiceBalance, amountAfterDirectPromotion)
      : 0;
    const finalPayableAmount = Math.max(
      0,
      amountAfterDirectPromotion - benefitBalanceApplied,
    );

    const primaryLine = computedLines[0];
    return {
      bookingId: String(booking.id),
      bookingCode: booking.bookingCode,
      hotelId: String(booking.hotelId),
      roomTypeId: primaryLine.roomTypeId,
      roomTypeName: primaryLine.roomTypeName,
      roomNumber: primaryLine.roomNumber,
      ticketId: primaryLine.ticketId,
      items: computedLines,
      grossAmount: totalGross,
      directDiscountAmount: totalDirectDiscount,
      amountAfterDirectPromotion,
      availableCustomerServiceBalance,
      benefitBalanceApplied,
      finalPayableAmount,
    };
  }

  /**
   * 2. Báo giá trực tiếp trước khi chuyển sang cổng thanh toán VNPay
   */
  async previewOrder(
    bookingId: string,
    input: PreviewInStayVnpayOrderInput,
    actor: { id: string; role: string },
  ): Promise<InStayVnpayOrderPreviewResult> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }
    const em = this.bookingRepo.manager;
    await this.assertCanAccessBooking(em, booking, actor);
    return await this.computeOrderPreviewInternal(em, booking, input);
  }

  /** Bộ nhớ tạm chỉ dùng khi không có database; có database mà lỗi thì dừng, không giữ hóa đơn ngoài database. */
  private async usesDatabase(): Promise<boolean> {
    if (!this.hasRealSqlEngine()) return false;
    if (await this.ensureTable()) return true;
    throw new ServiceUnavailableException(
      'Hệ thống hóa đơn dịch vụ đang gián đoạn. Vui lòng thử lại sau ít phút.',
    );
  }

  private async insertInvoice(
    em: EntityManager,
    rec: Omit<InternalStoredInvoiceRecord, 'id'>,
  ): Promise<void> {
    if (await this.usesDatabase()) {
      await em.query(
        `INSERT INTO in_stay_service_invoices (
          invoice_code, txn_ref, attempt_no, booking_id, booking_code,
          hotel_id, user_id, ticket_id, ticket_code, room_type_id,
          room_type_name, room_number, items_json, gross_amount,
          direct_discount_amount, benefit_balance_applied, final_payable_amount,
          payment_status, order_status, gateway_expire_at, note,
          service_request_ids_json, benefit_deductions_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          rec.invoiceCode,
          rec.txnRef,
          rec.attemptNo,
          rec.bookingId,
          rec.bookingCode,
          rec.hotelId,
          rec.userId,
          rec.ticketId || null,
          rec.ticketCode || null,
          rec.roomTypeId,
          rec.roomTypeName,
          rec.roomNumber || null,
          JSON.stringify(rec.items),
          rec.grossAmount,
          rec.directDiscountAmount,
          rec.benefitBalanceApplied,
          rec.finalPayableAmount,
          rec.paymentStatus,
          rec.orderStatus,
          rec.gatewayExpireAt ? new Date(rec.gatewayExpireAt) : null,
          rec.note || null,
          JSON.stringify(rec.serviceRequestIds || []),
          JSON.stringify(rec.benefitDeductions || []),
        ],
      );
      return;
    }
    const memId = String(this.memorySeq++);
    this.memoryStore.set(memId, { ...rec, id: memId });
  }

  private async lockInvoice(em: EntityManager, id: string): Promise<InternalStoredInvoiceRecord> {
    const row = (await this.usesDatabase())
      ? (await em.query(`SELECT * FROM in_stay_service_invoices WHERE id = ? FOR UPDATE`, [id]))[0]
      : this.memoryStore.get(String(id));
    if (!row) throw new NotFoundException(`Không tìm thấy hóa đơn dịch vụ #${id}`);
    return this.mapDbRowToRecord(row);
  }

  /**
   * Mọi thay đổi trên một hóa đơn đều khóa đúng dòng của nó và đọc lại trạng thái mới nhất trước khi ghi,
   * nên không thể ghi đè hóa đơn đã trả tiền bằng dữ liệu cũ. `change` trả về false là không đổi gì.
   */
  private async changeInvoice(
    id: string,
    change: (record: InternalStoredInvoiceRecord, em: EntityManager) => Promise<boolean> | boolean,
  ): Promise<{ record: InternalStoredInvoiceRecord; changed: boolean }> {
    await this.usesDatabase();
    const changed = await this.dataSource.transaction(async (em) => {
      const record = await this.lockInvoice(em, id);
      if (!(await change(record, em))) return false;
      await this.writeInvoice(em, record);
      return true;
    });
    const record = await this.findRecordById(id);
    if (!record) throw new NotFoundException(`Không tìm thấy hóa đơn dịch vụ #${id}`);
    return { record, changed };
  }

  private async writeInvoice(em: EntityManager, rec: InternalStoredInvoiceRecord): Promise<void> {
    rec.updatedAt = new Date().toISOString();
    if (await this.usesDatabase()) {
      await em.query(
        `UPDATE in_stay_service_invoices
         SET txn_ref = ?,
             attempt_no = ?,
             items_json = ?,
             gross_amount = ?,
             direct_discount_amount = ?,
             payment_status = ?,
             order_status = ?,
             vnp_transaction_no = ?,
             bank_code = ?,
             paid_at = ?,
             gateway_expire_at = ?,
             service_request_ids_json = ?,
             benefit_deductions_json = ?,
             benefit_balance_applied = ?,
             final_payable_amount = ?,
             confirmed_by = ?,
             confirmed_by_name = ?,
             confirmed_at = ?,
             confirm_note = ?,
             cancelled_by = ?,
             cancelled_by_name = ?,
             cancelled_at = ?,
             cancel_reason = ?,
             refund_amount = ?,
             refund_provider_ref = ?,
             email_sent_at = ?
         WHERE id = ?`,
        [
          rec.txnRef,
          rec.attemptNo,
          JSON.stringify(rec.items || []),
          rec.grossAmount,
          rec.directDiscountAmount,
          rec.paymentStatus,
          rec.orderStatus,
          rec.vnpTransactionNo || null,
          rec.bankCode || null,
          rec.paidAt ? new Date(rec.paidAt) : null,
          rec.gatewayExpireAt ? new Date(rec.gatewayExpireAt) : null,
          JSON.stringify(rec.serviceRequestIds || []),
          JSON.stringify(rec.benefitDeductions || []),
          rec.benefitBalanceApplied,
          rec.finalPayableAmount,
          rec.confirmedBy || null,
          rec.confirmedByName || null,
          rec.confirmedAt ? new Date(rec.confirmedAt) : null,
          rec.confirmNote || null,
          rec.cancelledBy || null,
          rec.cancelledByName || null,
          rec.cancelledAt ? new Date(rec.cancelledAt) : null,
          rec.cancelReason || null,
          rec.refundAmount,
          rec.refundProviderRef || null,
          rec.emailSentAt ? new Date(rec.emailSentAt) : null,
          rec.id,
        ],
      );
      return;
    }
    this.memoryStore.set(rec.id, { ...rec });
  }

  private async findRecordById(
    id: string,
  ): Promise<InternalStoredInvoiceRecord | null> {
    if (this.memoryStore.has(String(id))) {
      return this.mapDbRowToRecord(this.memoryStore.get(String(id))!);
    }
    const sqlReady = await this.ensureTable();
    if (!sqlReady) return null;
    const rows = await this.dataSource
      .query(
        `SELECT inv.*,
                h.name AS hotelName,
                COALESCE(u.full_name, b.contact_name) AS customerName,
                COALESCE(u.email, b.contact_email) AS customerEmail,
                b.handled_by AS handledBy,
                st.full_name AS handledByName
         FROM in_stay_service_invoices inv
         LEFT JOIN bookings b ON b.id = inv.booking_id
         LEFT JOIN hotels h ON h.id = inv.hotel_id
         LEFT JOIN users u ON u.id = inv.user_id
         LEFT JOIN users st ON st.id = b.handled_by
         WHERE inv.id = ?
         LIMIT 1`,
        [id],
      )
      .catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return this.mapDbRowToRecord(rows[0]);
  }

  private async findRecordByTxnRef(
    txnRef: string,
  ): Promise<InternalStoredInvoiceRecord | null> {
    for (const rec of this.memoryStore.values()) {
      if (rec.txnRef === txnRef) {
        return this.mapDbRowToRecord(rec);
      }
    }
    const sqlReady = await this.ensureTable();
    if (!sqlReady) return null;
    const rows = await this.dataSource
      .query(
        `SELECT inv.*,
                h.name AS hotelName,
                COALESCE(u.full_name, b.contact_name) AS customerName,
                COALESCE(u.email, b.contact_email) AS customerEmail,
                b.handled_by AS handledBy,
                st.full_name AS handledByName
         FROM in_stay_service_invoices inv
         LEFT JOIN bookings b ON b.id = inv.booking_id
         LEFT JOIN hotels h ON h.id = inv.hotel_id
         LEFT JOIN users u ON u.id = inv.user_id
         LEFT JOIN users st ON st.id = b.handled_by
         WHERE inv.txn_ref = ?
         LIMIT 1`,
        [txnRef],
      )
      .catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return this.mapDbRowToRecord(rows[0]);
  }

  /**
   * 3. Tạo hóa đơn dịch vụ phòng & mở cổng thanh toán online VNPay
   *    (Tuyệt đối KHÔNG đưa thẳng sang CONFIRMED khi chưa thanh toán VNPay và chưa được lễ tân xác nhận!)
   */
  async createCheckoutOrder(
    bookingId: string,
    input: CreateInStayVnpayOrderInput,
    actor: { id: string; role: string },
    clientIp = '127.0.0.1',
  ): Promise<{
    requiresVnpayRedirect: boolean;
    paymentUrl: string | null;
    paymentCutoffAt: string | null;
    txnRef: string;
    invoice: InStayServiceInvoiceDto;
  }> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }
    await this.assertCanAccessBooking(this.bookingRepo.manager, booking, actor);

    const txnRef = this.buildServiceTxnRef(booking.id);
    const invoiceCode = `SVC-${booking.bookingCode}-${txnRef.split('-').pop()}`;
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    await this.usesDatabase();

    const payment = await this.dataSource.transaction(async (em) => {
      // Khóa số dư trước khi báo giá: hai hóa đơn mở cùng lúc không được cùng tính trên một khoản số dư
      if (input.useBenefitBalance) await this.loadUsableServiceBenefitAccounts(em, booking, true);
      const preview = await this.computeOrderPreviewInternal(em, booking, input);
      const session =
        preview.finalPayableAmount > 0
          ? this.vnpayService.buildPaymentUrl({
              txnRef,
              amount: preview.finalPayableAmount,
              orderInfo: `Thanh toan dich vu phong ${invoiceCode} don ${booking.bookingCode}`,
              ipAddr: clientIp || '127.0.0.1',
              cutoffMinutes: PAYMENT_MINUTES,
              createDate: now,
            })
          : null;

      await this.insertInvoice(em, {
        invoiceCode,
        txnRef,
        attemptNo: 1,
        bookingId: String(booking.id),
        bookingCode: booking.bookingCode,
        hotelId: String(booking.hotelId),
        userId: String(booking.userId),
        ticketId: preview.ticketId,
        ticketCode: null,
        roomTypeId: preview.roomTypeId,
        roomTypeName: preview.roomTypeName,
        roomNumber: preview.roomNumber,
        items: preview.items,
        grossAmount: preview.grossAmount,
        directDiscountAmount: preview.directDiscountAmount,
        benefitBalanceApplied: preview.benefitBalanceApplied,
        finalPayableAmount: preview.finalPayableAmount,
        paymentStatus: 'PAYMENT_PENDING',
        orderStatus: 'PAYMENT_PENDING',
        vnpTransactionNo: null,
        bankCode: null,
        paidAt: null,
        gatewayExpireAt: session ? session.paymentCutoffAt.toISOString() : null,
        serviceRequestIds: [],
        benefitDeductions: [],
        note: input.note?.trim() || null,
        confirmedBy: null,
        confirmedByName: null,
        confirmedAt: null,
        confirmNote: null,
        cancelledBy: null,
        cancelledByName: null,
        cancelledAt: null,
        cancelReason: null,
        refundAmount: 0,
        refundProviderRef: null,
        emailSentAt: null,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      });
      return session;
    });

    const saved = await this.findRecordByTxnRef(txnRef);
    if (!saved) throw new ConflictException('Chưa lưu được hóa đơn dịch vụ. Vui lòng thử lại.');

    if (payment) {
      return {
        requiresVnpayRedirect: true,
        paymentUrl: payment.paymentUrl,
        paymentCutoffAt: payment.paymentCutoffAt.toISOString(),
        txnRef,
        invoice: this.stripInternalFields(saved),
      };
    }

    // Khách dùng số dư ưu đãi trả hết: chỉ thành đã thanh toán khi trừ đủ số dư, và vẫn chờ lễ tân xác nhận
    try {
      const finalized = await this.finalizePaidInvoiceInternal(saved, booking, {
        vnpTransactionNo: `PROMO_BAL_${invoiceCode}`,
        bankCode: 'PROMO_CREDIT',
        paidAt: now,
      });
      return {
        requiresVnpayRedirect: false,
        paymentUrl: null,
        paymentCutoffAt: null,
        txnRef,
        invoice: this.stripInternalFields(finalized),
      };
    } catch (err) {
      await this.changeInvoice(saved.id, (record) => {
        if (isSettled(record)) return false;
        record.paymentStatus = 'CANCELLED_UNPAID';
        record.orderStatus = 'CANCELLED';
        record.cancelledAt = new Date().toISOString();
        record.cancelReason = 'Không trừ được số dư ưu đãi';
        return true;
      });
      throw err;
    }
  }

  /**
   * Hoàn tất ghi nhận thanh toán thành công cho hóa đơn dịch vụ:
   * - Trừ ngân sách chương trình giảm giá dịch vụ + số dư ưu đãi (nếu có)
   * - Tạo phiếu ServiceRequest ở trạng thái PENDING (CHỜ LỄ TÂN XÁC NHẬN, chưa CONFIRMED!)
   * - Chuyển hóa đơn sang `PAID` + `AWAITING_RECEPTION_CONFIRMATION`
   * - Gửi Gmail thông báo đặt hàng dịch vụ trả phí thành công kèm lời cảm ơn
   * - Phát sự kiện Realtime lên Dashboard Lễ tân & Quản lý
   */
  private async finalizePaidInvoiceInternal(
    invoice: InternalStoredInvoiceRecord,
    booking: Booking,
    gatewayMeta: {
      vnpTransactionNo: string | null;
      bankCode: string | null;
      paidAt: Date;
    },
  ): Promise<InternalStoredInvoiceRecord> {
    const benefitDeductions: Array<{ accountId: string; amount: number }> = [];
    const createdReqIds: number[] = [];

    const { record, changed } = await this.changeInvoice(invoice.id, async (record, em) => {
      if (isSettled(record)) return false;
      if (record.txnRef !== invoice.txnRef) {
        throw new ConflictException(
          `Hóa đơn ${record.invoiceCode} đã chuyển sang mã giao dịch khác, không nhận kết quả của ${invoice.txnRef}.`,
        );
      }
      // 1. Trừ ngân sách các chương trình khuyến mãi đã giảm trực tiếp trên từng dòng dịch vụ
      for (const line of record.items) {
        if (line.appliedCampaign && line.directDiscountAmount > 0) {
          const lockedCamp = await em
            .findOne(PromotionCampaign, {
              where: { id: line.appliedCampaign.campaignId },
              lock: { mode: 'pessimistic_write' },
            })
            .catch(() => null);
          if (lockedCamp) {
            lockedCamp.budgetConsumed =
              Number(lockedCamp.budgetConsumed || 0) + line.directDiscountAmount;
            lockedCamp.redemptionsCount =
              Number(lockedCamp.redemptionsCount || 0) + 1;
            await em.save(PromotionCampaign, lockedCamp);
          }
        }

        // Cập nhật quota miễn phí nếu có dùng kèm
        if (line.tierFreeUnitsApplied > 0 && typeof em.getRepository === 'function') {
          try {
            const snapRepo = em.getRepository(BookingServiceSnapshot);
            const queryBookingId = /^\d+$/.test(String(booking.id))
              ? Number(booking.id)
              : (String(booking.id) as unknown as number);
            const snap = await snapRepo.findOne({
              where: {
                bookingId: queryBookingId,
                serviceId: Number(line.serviceId),
                status: 'ACTIVE',
              },
            });
            if (snap) {
              snap.quotaUsed =
                Math.max(0, Number(snap.quotaUsed || 0)) + line.tierFreeUnitsApplied;
              await snapRepo.save(snap);
            }
          } catch {}
        }
      }

      // 2. Tạo phiếu yêu cầu dịch vụ phòng ở trạng thái PENDING (đợi lễ tân kiểm tra & xác nhận!)
      const queryBookingId = /^\d+$/.test(String(booking.id))
        ? Number(booking.id)
        : (String(booking.id) as unknown as number);

      for (const line of record.items) {
        const roomTag = line.roomNumber
          ? `P.${line.roomNumber} (${line.roomTypeName})`
          : line.roomTypeName;
        const promoTag =
          line.appliedCampaign && line.directDiscountAmount > 0
            ? ` [Giảm KM ${line.appliedCampaign.campaignCode}: -${line.directDiscountAmount.toLocaleString('vi-VN')}đ]`
            : '';
        const userNote = record.note ? ` ${record.note}` : '';
        const reqData: Partial<ServiceRequest> = {
          bookingId: queryBookingId,
          serviceId: Number(line.serviceId),
          serviceName: line.serviceName,
          unitPrice: line.payableQuantity <= 0 ? 0 : line.unitPrice,
          quantity: line.requestedQuantity,
          originalPriceSnapshot: line.grossAmount,
          totalPrice: line.netAmountAfterPromo,
          appliedCampaignId: line.appliedCampaign
            ? line.appliedCampaign.campaignId
            : null,
          campaignVersion: line.appliedCampaign
            ? line.appliedCampaign.campaignVersion
            : null,
          assignedTo: booking.handledBy ? Number(booking.handledBy) : null,
          note: `[Hóa đơn DV ${record.invoiceCode} • ${roomTag} • Đã TT VNPay]${promoTag}${userNote}`,
          scheduledAt: gatewayMeta.paidAt,
          slaDueAt: new Date(gatewayMeta.paidAt.getTime() + 30 * 60 * 1000),
          isSlaBreahed: false,
          status: ServiceRequestStatus.PENDING,
          confirmedAt: null,
          createdAt: gatewayMeta.paidAt,
        };

        let savedReq: ServiceRequest;
        if (typeof em.getRepository === 'function') {
          const srRepo = em.getRepository(ServiceRequest);
          if (
            srRepo &&
            typeof srRepo.create === 'function' &&
            typeof srRepo.save === 'function'
          ) {
            savedReq = await srRepo.save(srRepo.create(reqData));
          } else {
            savedReq = (await em.save(
              ServiceRequest,
              em.create(ServiceRequest, reqData),
            )) as ServiceRequest;
          }
        } else {
          savedReq = (await em.save(
            ServiceRequest,
            em.create(ServiceRequest, reqData),
          )) as ServiceRequest;
        }
        if (savedReq?.id) {
          createdReqIds.push(Number(savedReq.id));
        }
      }

      // 3. Cấn trừ số dư ưu đãi nếu khách có bật dùng kèm
      let actualBalanceDeducted = 0;
      if (record.benefitBalanceApplied > 0) {
        const lockedAccounts = await this.loadUsableServiceBenefitAccounts(
          em,
          booking,
          true,
        );
        let leftToCover = record.benefitBalanceApplied;
        for (const acc of lockedAccounts) {
          if (leftToCover <= 0) break;
          const avail = Math.max(0, Math.round(Number(acc.availableAmount || 0)));
          if (avail <= 0) continue;
          const deduct = Math.min(avail, leftToCover);

          acc.redeemedAmount = Math.round(Number(acc.redeemedAmount || 0)) + deduct;
          acc.availableAmount = avail - deduct;
          if (acc.availableAmount === 0 && Number(acc.availableQuota || 0) === 0) {
            acc.status = BenefitAccountStatus.SETTLED;
          }
          acc.version = Number(acc.version || 1) + 1;
          await em.save(BookingBenefitAccount, acc);

          await em.save(
            BookingBenefitLedger,
            em.create(BookingBenefitLedger, {
              accountId: acc.id,
              bookingId: String(booking.id),
              hotelId: String(booking.hotelId),
              campaignId: acc.campaignId,
              serviceRequestId: createdReqIds[0] ? String(createdReqIds[0]) : null,
              entryType: BenefitLedgerEntryType.REDEEM,
              amountDelta: -deduct,
              balanceAfter: acc.availableAmount,
              quotaDelta: 0,
              quotaAfter: Number(acc.availableQuota || 0),
              performedBy: String(booking.userId),
              idempotencyKey: `instay_vnpay_inv:${record.invoiceCode}:acc:${acc.id}`,
              reason: `Thanh toán hóa đơn dịch vụ ${record.invoiceCode} kết hợp số dư ưu đãi`,
              metadata: {
                invoiceCode: record.invoiceCode,
                txnRef: record.txnRef,
              },
            }),
          );

          benefitDeductions.push({ accountId: String(acc.id), amount: deduct });
          actualBalanceDeducted += deduct;
          leftToCover -= deduct;
        }
        if (leftToCover > 0) {
          if (record.finalPayableAmount <= 0) {
            throw new ConflictException(
              'Số dư ưu đãi vừa được dùng cho đơn khác nên không còn đủ. Vui lòng đặt lại để thanh toán qua VNPay.',
            );
          }
          this.logger.warn(
            `Hóa đơn ${record.invoiceCode} chỉ trừ được ${actualBalanceDeducted}/${record.benefitBalanceApplied}đ số dư ưu đãi.`,
          );
        }
        record.benefitBalanceApplied = actualBalanceDeducted;
      }

      if (this.folioAutoPostingService) {
        const itemsSummary = record.items
          .map((i) => `${i.serviceName} x${i.requestedQuantity}`)
          .join(', ');
        await this.folioAutoPostingService.recordInStayServiceOrderPaidSafe(
          {
            bookingId: String(booking.id),
            hotelId: String(booking.hotelId),
            invoiceId: String(record.id),
            invoiceCode: record.invoiceCode,
            txnRef: record.txnRef,
            vnpTransactionNo: gatewayMeta.vnpTransactionNo,
            paidGatewayVnd: record.finalPayableAmount,
            benefitCreditAppliedVnd: record.benefitBalanceApplied,
            itemsSummary,
            actorId: String(booking.userId),
          },
          em,
        );
      }

      record.paymentStatus = 'PAID';
      record.orderStatus = 'AWAITING_RECEPTION_CONFIRMATION';
      record.vnpTransactionNo = gatewayMeta.vnpTransactionNo;
      record.bankCode = gatewayMeta.bankCode;
      record.paidAt = gatewayMeta.paidAt.toISOString();
      record.serviceRequestIds = createdReqIds;
      record.benefitDeductions = benefitDeductions;
      record.cancelledBy = null;
      record.cancelledByName = null;
      record.cancelledAt = null;
      record.cancelReason = null;
      return true;
    });
    if (!changed) return record;

    // 4. Gửi Gmail thông báo đặt hàng dịch vụ trả phí thành công kèm lời cảm ơn tới email đăng ký của khách hàng
    const recipientInfo = await this.lookupRecipientAndHotel(booking);
    const servicePaidEmailPayload = {
      invoiceCode: record.invoiceCode,
      bookingCode: booking.bookingCode,
      contactName: recipientInfo.customerName,
      hotelName: recipientInfo.hotelName || undefined,
      roomLabel: record.roomNumber
        ? `Phòng ${record.roomNumber} (${record.roomTypeName})`
        : record.roomTypeName,
      items: record.items.map((it) => ({
        serviceName: it.serviceName,
        quantity: it.requestedQuantity,
        unit: it.unit,
        grossAmount: it.grossAmount,
        discountAmount: it.directDiscountAmount,
        netAmount: it.netAmountAfterPromo,
      })),
      grossAmount: record.grossAmount,
      directDiscountAmount: record.directDiscountAmount,
      benefitBalanceApplied: record.benefitBalanceApplied,
      paidAmount: record.finalPayableAmount,
      vnpTransactionNo: gatewayMeta.vnpTransactionNo,
      paidAt: gatewayMeta.paidAt,
    };

    let emailSent = false;
    if (this.reliableEmailService && recipientInfo.email) {
      const dispatchRes = await this.reliableEmailService
        .enqueueOrSendOnce({
          dispatchKey: `INSTAY_SVC_PAID:invoice:${record.id}`,
          notificationKind: 'INSTAY_SERVICE_PAID_SUCCESS',
          recipientEmail: recipientInfo.email,
          bookingId: String(booking.id),
          referenceCode: record.invoiceCode,
          payload: servicePaidEmailPayload,
        })
        .catch(() => ({ delivered: false }));
      emailSent = Boolean(dispatchRes.delivered);
    } else if (this.mailService && recipientInfo.email) {
      emailSent = Boolean(
        await this.mailService
          .sendInStayServiceOrderPaidEmail(recipientInfo.email, servicePaidEmailPayload)
          .catch(() => false),
      );
    }

    const { record: updated } = await this.changeInvoice(record.id, (current) => {
      if (emailSent) current.emailSentAt = new Date().toISOString();
      return emailSent;
    });

    // 5. Thông báo Realtime tức thì lên Dashboard Lễ tân & Quản lý + Khách hàng
    if (this.realtimeGateway) {
      const summaryNames = record.items
        .map((i) => `${i.serviceName} (x${i.requestedQuantity})`)
        .join(', ');
      this.realtimeGateway.emitServiceRequested({
        id: createdReqIds[0] || Number(updated.id) || 1,
        bookingId: booking.id,
        hotelId: booking.hotelId,
        serviceName: summaryNames,
        quantity: record.items.reduce((s, i) => s + i.requestedQuantity, 0),
        totalPrice: record.finalPayableAmount,
        note: `Hóa đơn ${record.invoiceCode} đã thanh toán VNPay — Chờ lễ tân kiểm tra & xác nhận`,
        requestedAt: gatewayMeta.paidAt.toISOString(),
      });
      this.realtimeGateway.emitBookingStatusChanged({
        id: String(booking.id),
        bookingCode: booking.bookingCode,
        hotelId: booking.hotelId,
        userId: booking.userId,
        oldStatus: String(booking.status),
        newStatus: String(booking.status),
        changedAt: gatewayMeta.paidAt.toISOString(),
        note: `Khách hàng vừa thanh toán hóa đơn dịch vụ phòng ${record.invoiceCode} (${summaryNames})`,
      });
    }

    return updated;
  }

  private async lookupRecipientAndHotel(booking: Booking): Promise<{
    email: string | null;
    customerName: string;
    hotelName: string | null;
  }> {
    let email: string | null = booking.contactEmail || null;
    let customerName = booking.contactName || 'Quý khách';
    let hotelName: string | null = null;

    if (this.hasRealSqlEngine()) {
      const uRows = (await this.dataSource
        .query(
          `SELECT email, full_name AS fullName FROM users WHERE id = ? LIMIT 1`,
          [booking.userId],
        )
        .catch(() => [])) as Array<{ email?: string; fullName?: string }>;
      if (uRows?.[0]?.email) email = uRows[0].email;
      if (uRows?.[0]?.fullName) customerName = uRows[0].fullName;

      const hRows = (await this.dataSource
        .query(`SELECT name FROM hotels WHERE id = ? LIMIT 1`, [booking.hotelId])
        .catch(() => [])) as Array<{ name?: string }>;
      if (hRows?.[0]?.name) hotelName = hRows[0].name;
    }

    return { email, customerName, hotelName };
  }

  /**
   * 4. Xử lý VNPay IPN / Return Callback riêng cho giao dịch `SRV-...`
   *    (Không đụng chạm tới `PaymentTransaction` hay trạng thái `Booking` gốc!)
   */
  async processVnpayIpnForServiceOrder(
    queryParams: Record<string, any>,
    signatureAlreadyVerified = false,
  ): Promise<{ RspCode: string; Message: string }> {
    if (!signatureAlreadyVerified) {
      const valid = this.vnpayService.verifySignature(queryParams);
      if (!valid) {
        return { RspCode: '97', Message: 'Checksum failed' };
      }
    }

    const txnRef = String(queryParams['vnp_TxnRef'] || '');
    const vnpAmount = Number(queryParams['vnp_Amount'] || 0) / 100;
    const vnpResponseCode = String(queryParams['vnp_ResponseCode'] || '');
    const vnpTransactionStatus = String(
      queryParams['vnp_TransactionStatus'] || vnpResponseCode,
    );
    const vnpTransactionNo = queryParams['vnp_TransactionNo']
      ? String(queryParams['vnp_TransactionNo'])
      : null;
    const vnpBankCode = queryParams['vnp_BankCode']
      ? String(queryParams['vnp_BankCode'])
      : null;
    const vnpPayDateStr = String(queryParams['vnp_PayDate'] || '');

    const record = await this.findRecordByTxnRef(txnRef);
    if (!record) {
      this.logger.warn(`[VNPay Service IPN] Không tìm thấy hóa đơn dịch vụ: ${txnRef}`);
      return { RspCode: '01', Message: 'Order not found' };
    }

    if (Math.abs(Number(record.finalPayableAmount) - vnpAmount) > 1) {
      this.logger.warn(
        `[VNPay Service IPN] Sai lệch số tiền cho ${txnRef}: DB=${record.finalPayableAmount}, IPN=${vnpAmount}`,
      );
      return { RspCode: '04', Message: 'Invalid amount' };
    }

    if (record.paymentStatus === 'PAID' || record.paymentStatus === 'REFUNDED') {
      return { RspCode: '02', Message: 'Order already confirmed' };
    }

    const booking = await this.bookingRepo.findOne({
      where: { id: String(record.bookingId) },
    });
    if (!booking) {
      return { RspCode: '01', Message: 'Order not found' };
    }

    let payDate = new Date();
    if (vnpPayDateStr && vnpPayDateStr.length === 14) {
      const y = Number(vnpPayDateStr.slice(0, 4));
      const m = Number(vnpPayDateStr.slice(4, 6)) - 1;
      const d = Number(vnpPayDateStr.slice(6, 8));
      const h = Number(vnpPayDateStr.slice(8, 10));
      const min = Number(vnpPayDateStr.slice(10, 12));
      const s = Number(vnpPayDateStr.slice(12, 14));
      const parsed = new Date(Date.UTC(y, m, d, h - 7, min, s));
      if (!Number.isNaN(parsed.getTime())) payDate = parsed;
    }

    if (vnpResponseCode === '00' && vnpTransactionStatus === '00') {
      await this.finalizePaidInvoiceInternal(record, booking, {
        vnpTransactionNo,
        bankCode: vnpBankCode,
        paidAt: payDate,
      });
      return { RspCode: '00', Message: 'Confirm Success' };
    }

    const { changed } = await this.changeInvoice(record.id, (current) => {
      if (isSettled(current) || current.orderStatus === 'CANCELLED' || current.txnRef !== txnRef) {
        return false;
      }
      current.paymentStatus = 'PAYMENT_FAILED';
      current.orderStatus = 'PAYMENT_FAILED';
      current.vnpTransactionNo = vnpTransactionNo;
      current.bankCode = vnpBankCode;
      return true;
    });
    return changed
      ? { RspCode: '00', Message: 'Confirm Success' }
      : { RspCode: '02', Message: 'Order already confirmed' };
  }

  /**
   * 5. Trả kết quả đối soát theo `txnRef` (`SRV-...`) cho trang `/payment/vnpay/result`
   */
  async getServicePaymentStatusByTxnRef(
    txnRef: string,
    user?: { id: string; role: string },
  ) {
    const record = await this.findRecordByTxnRef(txnRef);
    if (!record) {
      throw new NotFoundException('Không tìm thấy giao dịch thanh toán dịch vụ phòng.');
    }

    const booking = await this.bookingRepo.findOne({
      where: { id: String(record.bookingId) },
    });
    if (booking && user) {
      await this.assertCanAccessBooking(this.bookingRepo.manager, booking, user);
    }

    const mappedPaymentStatus =
      record.paymentStatus === 'PAID'
        ? 'PAID'
        : record.paymentStatus === 'PAYMENT_FAILED'
          ? 'FAILED'
          : record.paymentStatus === 'PAYMENT_EXPIRED'
            ? 'EXPIRED'
            : record.paymentStatus === 'REFUNDED'
              ? 'REFUNDED'
              : 'PENDING';

    return {
      orderKind: 'IN_STAY_SERVICE' as const,
      serviceInvoiceId: record.id,
      invoiceCode: record.invoiceCode,
      bookingId: record.bookingId,
      bookingCode: record.bookingCode,
      txnRef: record.txnRef,
      amount: record.finalPayableAmount,
      estimatedTotal: record.finalPayableAmount,
      grossAmount: record.grossAmount,
      directDiscountAmount: record.directDiscountAmount,
      benefitBalanceApplied: record.benefitBalanceApplied,
      paymentStatus: mappedPaymentStatus,
      orderStatus: record.orderStatus,
      bookingStatus: booking?.status || BookingStatus.CHECKED_IN,
      holdStatus: 'COMMITTED',
      vnpTransactionNo: record.vnpTransactionNo,
      bankCode: record.bankCode,
      paidAt: record.paidAt,
      roomNumber: record.roomNumber,
      roomTypeName: record.roomTypeName,
      items: record.items,
    };
  }

  /**
   * 6. Thanh toán lại VNPay cho hóa đơn dịch vụ chưa thanh toán / thất bại / hết hạn khi khách vẫn đang lưu trú
   */
  async retryServiceOrderPayment(
    invoiceId: string,
    actor: { id: string; role: string },
    clientIp = '127.0.0.1',
  ): Promise<{
    paymentUrl: string;
    paymentCutoffAt: string;
    txnRef: string;
    invoice: InStayServiceInvoiceDto;
  }> {
    const record = await this.findRecordById(invoiceId);
    if (!record) {
      throw new NotFoundException(`Không tìm thấy hóa đơn dịch vụ #${invoiceId}`);
    }
    const booking = await this.bookingRepo.findOne({
      where: { id: String(record.bookingId) },
    });
    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng gốc.');
    }

    const em = this.bookingRepo.manager;
    await this.assertCanAccessBooking(em, booking, actor);

    const checkInLocal = toLocalHotelDate(booking.checkInAt, 'Asia/Ho_Chi_Minh');
    const checkOutLocal = toLocalHotelDate(booking.checkOutAt, 'Asia/Ho_Chi_Minh');
    const stayNights = enumerateStayNights(checkInLocal, checkOutLocal);
    await this.resolveCheckedInStayUnits(em, booking, stayNights.length);

    // Phiên cũ hết giờ: phải hỏi VNPay cho rõ rồi mới mở mã mới, kẻo khách đã trả ở mã cũ mà phải trả lần nữa
    if (record.paymentStatus === 'PAYMENT_EXPIRED' && !(await this.isOverdueSessionClosed(record))) {
      const latest = await this.findRecordById(invoiceId);
      throw new ConflictException(
        latest && isSettled(latest)
          ? 'Hóa đơn dịch vụ này đã được thanh toán, không cần thanh toán lại.'
          : 'Lần thanh toán trước đang được xác minh với VNPay. Quý khách vui lòng không trả lại, đợi vài phút rồi mở lại hóa đơn.',
      );
    }

    let payment!: { paymentUrl: string; paymentCutoffAt: Date };
    const { record: updated } = await this.changeInvoice(invoiceId, async (current, em) => {
      if (isSettled(current)) {
        throw new ConflictException(
          'Hóa đơn dịch vụ này đã được thanh toán, không cần thanh toán lại.',
        );
      }
      if (current.orderStatus === 'CANCELLED') {
        throw new BadRequestException(
          'Hóa đơn dịch vụ này đã bị hủy bỏ. Vui lòng tạo đơn đặt dịch vụ mới.',
        );
      }

      // Phiên cũ còn mở thì mở lại đúng mã đó: bấm ở hai tab vẫn ra một giao dịch nên không trả trùng được
      const reopen = current.paymentStatus === 'PAYMENT_PENDING' && Boolean(current.gatewayExpireAt);
      if (!reopen) {
        if (current.txnRef !== record.txnRef || current.paymentStatus !== record.paymentStatus) {
          throw new ConflictException('Hóa đơn vừa thay đổi. Vui lòng bấm thanh toán lại lần nữa.');
        }
        // Tính lại khuyến mãi tại lúc trả lại: chương trình còn hiệu lực thì giữ, đã hết thì về giá gốc
        await this.reconcileInStayServicePromoOnRetry(em, booking, current, new Date());
        if (current.finalPayableAmount <= 0) {
          throw new BadRequestException(
            'Hóa đơn dịch vụ không có số dư cần thanh toán qua VNPay.',
          );
        }
        current.txnRef = this.buildServiceTxnRef(booking.id);
        current.attemptNo = Number(current.attemptNo || 1) + 1;
        current.paymentStatus = 'PAYMENT_PENDING';
        current.orderStatus = 'PAYMENT_PENDING';
      }

      payment = this.vnpayService.buildPaymentUrl({
        txnRef: current.txnRef,
        amount: current.finalPayableAmount,
        orderInfo: `Thanh toan dich vu phong ${current.invoiceCode} don ${booking.bookingCode}`,
        ipAddr: clientIp || '127.0.0.1',
        cutoffMinutes: PAYMENT_MINUTES,
        createDate: reopen
          ? this.sessionStartedAt(current)
          : new Date(Math.floor(Date.now() / 1000) * 1000),
      });
      if (!reopen) current.gatewayExpireAt = payment.paymentCutoffAt.toISOString();
      return !reopen;
    });

    return {
      paymentUrl: payment.paymentUrl,
      paymentCutoffAt: payment.paymentCutoffAt.toISOString(),
      txnRef: updated.txnRef,
      invoice: this.stripInternalFields(updated),
    };
  }

  private sessionStartedAt(record: InternalStoredInvoiceRecord): Date {
    return new Date(new Date(record.gatewayExpireAt!).getTime() - PAYMENT_MINUTES * 60 * 1000);
  }

  /** Hỏi VNPay về phiên đã hết giờ. Đã trả thì ghi nhận luôn; chỉ trả true khi chắc chắn khách chưa trả ở mã này. */
  private async isOverdueSessionClosed(record: InternalStoredInvoiceRecord): Promise<boolean> {
    try {
      const reply = await this.vnpayService.queryDr({
        txnRef: record.txnRef,
        transactionDate: this.sessionStartedAt(record),
      });
      const responseCode = String(reply?.vnp_ResponseCode || '');
      const state = String(reply?.vnp_TransactionStatus || '');
      if (responseCode === '00' && state === '00') {
        await this.processVnpayIpnForServiceOrder({ ...reply, vnp_TxnRef: record.txnRef }, true);
        return false;
      }
      const overdueMs = Date.now() - new Date(record.gatewayExpireAt!).getTime();
      // 91: khách chưa mở giao dịch; 02: thất bại; 01: còn dở dang, phải chờ thêm sau giờ hết hạn
      return (
        responseCode === '91' ||
        (responseCode === '00' &&
          (state === '02' || (state === '01' && overdueMs > LATE_RESULT_GRACE_MS)))
      );
    } catch (err) {
      this.logger.error(`Không đối soát được giao dịch ${record.txnRef}: ${String(err)}`);
      return false;
    }
  }

  private async reconcileInStayServicePromoOnRetry(
    em: EntityManager,
    booking: Booking,
    record: InternalStoredInvoiceRecord,
    retryNow: Date,
  ): Promise<void> {
    const rawCampaigns =
      (await this.campaignRepo.find({
        where: {
          hotelId: String(booking.hotelId),
          status: PromotionCampaignStatus.ACTIVE,
        },
      })) || [];
    const validCampaigns = rawCampaigns.filter(
      (c) =>
        c.status === PromotionCampaignStatus.ACTIVE &&
        isPublishedCampaignAvailableForDirectQuote(c, retryNow) &&
        hasRemainingCampaignBudget(c, 1),
    );

    const simulatedSpend = new Map<string, number>();
    const updatedItems: InStayServiceOrderComputedLine[] = [];

    for (const line of record.items) {
      const baseGross = Math.max(
        0,
        Math.round(Number(line.payableQuantity || 0) * Number(line.unitPrice || 0)),
      );
      let directDiscountAmount = 0;
      let appliedCampaign: InStayServiceOrderComputedLine['appliedCampaign'] = null;

      if (line.payableQuantity > 0 && line.unitPrice > 0) {
        const budgetFiltered = validCampaigns.filter((c) => {
          const used = simulatedSpend.get(String(c.id)) || 0;
          return hasRemainingCampaignBudget(c, used + 1);
        });
        const priced = computeServiceItemPricing({
          hotelId: String(booking.hotelId),
          roomId: String(line.roomTypeId),
          serviceId: String(line.serviceId),
          baseUnitPrice: Number(line.unitPrice),
          quantity: Number(line.payableQuantity),
          usageAt: retryNow,
          activeCampaigns: budgetFiltered,
          orderCreatedAt: retryNow,
        });

        if (priced.appliedCampaign && priced.discountAmount > 0) {
          const c = priced.appliedCampaign;
          const prevUsed = simulatedSpend.get(String(c.id)) || 0;
          let allowed = priced.discountAmount;
          if (
            c.budgetTotal !== null &&
            c.budgetTotal !== undefined &&
            Number(c.budgetTotal) > 0
          ) {
            const capLeft = Math.max(
              0,
              Math.round(
                Number(c.budgetTotal) +
                  Number(c.budgetReversed || 0) -
                  Number(c.budgetConsumed || 0) -
                  Number(c.budgetReserved || 0) -
                  prevUsed,
              ),
            );
            allowed = Math.min(allowed, capLeft);
          }
          if (allowed > 0) {
            directDiscountAmount = allowed;
            simulatedSpend.set(String(c.id), prevUsed + allowed);
            appliedCampaign = {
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
      }

      updatedItems.push({
        ...line,
        grossAmount: baseGross,
        directDiscountAmount,
        netAmountAfterPromo: Math.max(0, baseGross - directDiscountAmount),
        appliedCampaign,
      });
    }

    const nextGross = updatedItems.reduce((s, i) => s + i.grossAmount, 0);
    const nextDisc = updatedItems.reduce((s, i) => s + i.directDiscountAmount, 0);
    const afterPromo = Math.max(0, nextGross - nextDisc);

    let nextBenefitApplied = 0;
    if (record.benefitBalanceApplied > 0) {
      const availBalance = await this.availableBenefitBalance(em, booking, record.id);
      nextBenefitApplied = Math.min(
        record.benefitBalanceApplied,
        availBalance,
        afterPromo,
      );
    }

    record.items = updatedItems;
    record.grossAmount = nextGross;
    record.directDiscountAmount = nextDisc;
    record.benefitBalanceApplied = nextBenefitApplied;
    record.finalPayableAmount = Math.max(0, afterPromo - nextBenefitApplied);
  }

  /**
   * 7. Nhân viên Lễ tân / Quản lý khách sạn kiểm tra và xác nhận đơn dịch vụ đã thanh toán
   *    -> Chuyển sang trạng thái `READY_TO_SERVE` ("Sẵn sàng đáp ứng")
   */
  async confirmServiceOrderByStaff(
    invoiceId: string,
    actor: { id: string; role: string },
    confirmNote?: string,
  ): Promise<InStayServiceInvoiceDto> {
    const record = await this.findRecordById(invoiceId);
    if (!record) {
      throw new NotFoundException(`Không tìm thấy hóa đơn dịch vụ #${invoiceId}`);
    }
    const booking = await this.bookingRepo.findOne({
      where: { id: String(record.bookingId) },
    });
    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng gốc.');
    }

    const em = this.bookingRepo.manager;
    const staffName = await this.assertStaffCanManageServiceOrder(
      em,
      booking,
      actor,
    );

    const now = new Date();
    const { record: updated, changed } = await this.changeInvoice(invoiceId, async (current, txEm) => {
      if (current.orderStatus === 'READY_TO_SERVE') return false;
      if (current.paymentStatus !== 'PAID') {
        throw new BadRequestException(
          'Khách hàng chưa hoàn tất thanh toán VNPay cho hóa đơn dịch vụ này nên lễ tân chưa thể xác nhận.',
        );
      }
      if (current.orderStatus !== 'AWAITING_RECEPTION_CONFIRMATION') {
        throw new ConflictException(
          `Hóa đơn dịch vụ đang ở trạng thái ${current.orderStatus} nên không thể xác nhận.`,
        );
      }

      // Chỉ xác nhận các phiếu sinh ra từ chính hóa đơn này
      if (current.serviceRequestIds.length > 0) {
        const srRepo = txEm.getRepository(ServiceRequest);
        const slips = await srRepo.find({ where: { id: In(current.serviceRequestIds) } });
        for (const slip of slips) {
          slip.status = ServiceRequestStatus.CONFIRMED;
          slip.confirmedAt = now;
          if (/^\d+$/.test(String(actor.id))) slip.assignedTo = Number(actor.id);
          await srRepo.save(slip);
        }
      }

      current.orderStatus = 'READY_TO_SERVE';
      current.confirmedBy = String(actor.id);
      current.confirmedByName = staffName;
      current.confirmedAt = now.toISOString();
      current.confirmNote = confirmNote?.trim() || null;
      return true;
    });
    if (!changed) return this.stripInternalFields(updated);

    // Gửi Gmail thông báo cho khách hàng biết dịch vụ đã được lễ tân xác nhận & Sẵn sàng đáp ứng
    const recipientInfo = await this.lookupRecipientAndHotel(booking);
    const itemsSummary = record.items
      .map((i) => `${i.serviceName} (${i.requestedQuantity} ${i.unit})`)
      .join(', ');
    const readyEmailPayload = {
      invoiceCode: record.invoiceCode,
      bookingCode: booking.bookingCode,
      contactName: recipientInfo.customerName,
      hotelName: recipientInfo.hotelName || undefined,
      roomLabel: record.roomNumber
        ? `Phòng ${record.roomNumber} (${record.roomTypeName})`
        : record.roomTypeName,
      itemsSummary,
      confirmedByName: staffName,
    };
    if (this.reliableEmailService && recipientInfo.email) {
      await this.reliableEmailService
        .enqueueOrSendOnce({
          dispatchKey: `INSTAY_SVC_READY:invoice:${record.id}`,
          notificationKind: 'INSTAY_SERVICE_READY',
          recipientEmail: recipientInfo.email,
          bookingId: String(booking.id),
          referenceCode: record.invoiceCode,
          payload: readyEmailPayload,
        })
        .catch(() => null);
    } else if (this.mailService && recipientInfo.email) {
      await this.mailService
        .sendInStayServiceOrderReadyEmail(recipientInfo.email, readyEmailPayload)
        .catch(() => false);
    }

    if (this.realtimeGateway) {
      this.realtimeGateway.emitBookingStatusChanged({
        id: String(booking.id),
        bookingCode: booking.bookingCode,
        hotelId: booking.hotelId,
        userId: booking.userId,
        oldStatus: String(booking.status),
        newStatus: String(booking.status),
        changedAt: now.toISOString(),
        changedByName: staffName,
        note: `Lễ tân đã xác nhận hóa đơn dịch vụ ${record.invoiceCode} — Sẵn sàng đáp ứng (${itemsSummary})`,
      });
    }

    return this.stripInternalFields(updated);
  }

  /**
   * 8. Hủy hóa đơn dịch vụ lưu trú:
   *    - Nếu chưa thanh toán (`PAYMENT_PENDING` / `PAYMENT_FAILED` / `PAYMENT_EXPIRED`): hủy ngay 0đ.
   *    - Nếu đã thanh toán (`PAID`): gọi `RefundService.processRefund` hoàn tiền thật qua VNPay,
   *      hoàn lại ngân sách chương trình khuyến mãi + hoàn số dư ưu đãi + hủy phiếu `ServiceRequest` + gửi Gmail hoàn tiền!
   */
  async cancelServiceOrder(
    invoiceId: string,
    actor: { id: string; role: string },
    reason?: string,
  ): Promise<InStayServiceInvoiceDto> {
    const record = await this.findRecordById(invoiceId);
    if (!record) {
      throw new NotFoundException(`Không tìm thấy hóa đơn dịch vụ #${invoiceId}`);
    }
    if (record.orderStatus === 'CANCELLED') {
      return this.stripInternalFields(record);
    }

    const booking = await this.bookingRepo.findOne({
      where: { id: String(record.bookingId) },
    });
    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng gốc.');
    }

    const em = this.bookingRepo.manager;
    let actorName = actor.role === 'CUSTOMER' ? 'Khách hàng' : 'Nhân sự khách sạn';
    if (actor.role === 'CUSTOMER') {
      await this.assertCanAccessBooking(em, booking, actor);
      if (record.orderStatus === 'READY_TO_SERVE') {
        throw new BadRequestException(
          'Hóa đơn dịch vụ đã được lễ tân xác nhận và chuyển sang trạng thái Sẵn sàng đáp ứng nên quý khách không thể tự hủy trực tiếp. Vui lòng liên hệ quầy lễ tân nếu cần hỗ trợ.',
        );
      }
      actorName = booking.contactName || 'Khách hàng';
    } else {
      actorName = await this.assertStaffCanManageServiceOrder(em, booking, actor);
    }

    const now = new Date();
    const cancelReason =
      reason?.trim() ||
      (actor.role === 'CUSTOMER'
        ? 'Khách hàng hủy đơn đặt mua dịch vụ phòng'
        : 'Khách sạn hủy & hoàn tiền hóa đơn dịch vụ phòng');

    // Trường hợp 1: Đơn dịch vụ chưa thanh toán -> hủy 0đ ngay lập tức
    if (record.paymentStatus !== 'PAID') {
      const { record: cancelled } = await this.changeInvoice(record.id, (current) => {
        if (isSettled(current)) {
          throw new ConflictException(
            'Hóa đơn vừa được thanh toán thành công. Vui lòng tải lại trang trước khi hủy.',
          );
        }
        if (current.orderStatus === 'CANCELLED') return false;
        current.paymentStatus = 'CANCELLED_UNPAID';
        current.orderStatus = 'CANCELLED';
        current.cancelledBy = String(actor.id);
        current.cancelledByName = actorName;
        current.cancelledAt = now.toISOString();
        current.cancelReason = cancelReason;
        current.refundAmount = 0;
        return true;
      });
      return this.stripInternalFields(cancelled);
    }

    // Trường hợp 2: Đơn dịch vụ ĐÃ THANH TOÁN -> Thực hiện hoàn tiền thật qua VNPay (`RefundService.processRefund`)
    let refundProviderRef: string | null = null;
    if (record.finalPayableAmount > 0) {
      const refundOutcome = await this.refundService.processRefund({
        txnRef: record.txnRef,
        amount: record.finalPayableAmount,
        transactionNo: record.vnpTransactionNo || undefined,
        transactionDate: record.paidAt || record.createdAt,
        createBy: String(actor.id),
        reason: cancelReason,
        idempotencyKey: `srv_refund:${record.id}:${record.txnRef}`,
      });

      if (!refundOutcome.success) {
        throw new ConflictException(
          refundOutcome.error ||
            'Cổng thanh toán VNPay chưa chấp nhận lệnh hoàn tiền cho hóa đơn dịch vụ này. Vui lòng thử lại.',
        );
      }
      refundProviderRef =
        refundOutcome.providerRef ||
        refundOutcome.data?.vnp_TransactionNo ||
        `VNP_REF_${record.invoiceCode}`;
    }

    // Hoàn trả ngân sách khuyến mãi, số dư ưu đãi, quota và hủy các phiếu ServiceRequest liên kết
    let restoredBenefitTotal = 0;
    const { record: updated, changed } = await this.changeInvoice(invoiceId, async (record, txEm) => {
      // Bấm hủy hai lần: VNPay chỉ hoàn một lần (cùng khóa chống trùng), số dư và ưu đãi cũng chỉ trả lại một lần
      if (record.paymentStatus !== 'PAID') return false;
      for (const line of record.items) {
        if (line.appliedCampaign && line.directDiscountAmount > 0) {
          const lockedCamp = await txEm
            .findOne(PromotionCampaign, {
              where: { id: line.appliedCampaign.campaignId },
              lock: { mode: 'pessimistic_write' },
            })
            .catch(() => null);
          if (lockedCamp) {
            lockedCamp.budgetConsumed = Math.max(
              0,
              Number(lockedCamp.budgetConsumed || 0) - line.directDiscountAmount,
            );
            lockedCamp.redemptionsCount = Math.max(
              0,
              Number(lockedCamp.redemptionsCount || 0) - 1,
            );
            await txEm.save(PromotionCampaign, lockedCamp);
          }
        }

        if (
          line.tierFreeUnitsApplied > 0 &&
          typeof txEm.getRepository === 'function'
        ) {
          try {
            const snapRepo = txEm.getRepository(BookingServiceSnapshot);
            const queryBookingId = /^\d+$/.test(String(booking.id))
              ? Number(booking.id)
              : (String(booking.id) as unknown as number);
            const snap = await snapRepo.findOne({
              where: {
                bookingId: queryBookingId,
                serviceId: Number(line.serviceId),
                status: 'ACTIVE',
              },
            });
            if (snap) {
              snap.quotaUsed = Math.max(
                0,
                Number(snap.quotaUsed || 0) - line.tierFreeUnitsApplied,
              );
              await snapRepo.save(snap);
            }
          } catch {}
        }
      }

      if (record.benefitDeductions.length > 0) {
        for (const ded of record.benefitDeductions) {
          if (!ded.accountId || ded.amount <= 0) continue;
          const acc = await txEm
            .findOne(BookingBenefitAccount, {
              where: { id: String(ded.accountId) },
              lock: { mode: 'pessimistic_write' },
            })
            .catch(() => null);
          if (acc) {
            acc.availableAmount =
              Math.max(0, Math.round(Number(acc.availableAmount || 0))) +
              ded.amount;
            acc.redeemedAmount = Math.max(
              0,
              Math.round(Number(acc.redeemedAmount || 0)) - ded.amount,
            );
            if (acc.status === BenefitAccountStatus.SETTLED) {
              acc.status = BenefitAccountStatus.APPROVED;
            }
            acc.version = Number(acc.version || 1) + 1;
            await txEm.save(BookingBenefitAccount, acc);

            await txEm.save(
              BookingBenefitLedger,
              txEm.create(BookingBenefitLedger, {
                accountId: acc.id,
                bookingId: String(booking.id),
                hotelId: String(booking.hotelId),
                campaignId: acc.campaignId,
                serviceRequestId: record.serviceRequestIds[0]
                  ? String(record.serviceRequestIds[0])
                  : null,
                entryType: BenefitLedgerEntryType.REVERSAL,
                amountDelta: ded.amount,
                balanceAfter: acc.availableAmount,
                quotaDelta: 0,
                quotaAfter: Number(acc.availableQuota || 0),
                performedBy: String(actor.id),
                idempotencyKey: `instay_vnpay_rev:${record.invoiceCode}:acc:${acc.id}`,
                reason: `Hoàn lại số dư ưu đãi do hủy hóa đơn dịch vụ ${record.invoiceCode}`,
              }),
            );
            restoredBenefitTotal += ded.amount;
          }
        }
      }

      if (
        record.serviceRequestIds.length > 0 &&
        typeof txEm.getRepository === 'function'
      ) {
        try {
          const srRepo = txEm.getRepository(ServiceRequest);
          if (srRepo && typeof srRepo.find === 'function') {
            const reqs = await srRepo.find({
              where: { id: In(record.serviceRequestIds) },
            });
            for (const req of reqs) {
              req.status = ServiceRequestStatus.CANCELLED;
              await srRepo.save(req);
            }
          }
        } catch {}
      }

      if (this.folioAutoPostingService && record.finalPayableAmount > 0) {
        await this.folioAutoPostingService.recordGatewayCancellationRefundSafe(
          {
            bookingId: String(booking.id),
            hotelId: String(booking.hotelId),
            sourceType: 'IN_STAY_SERVICE_CANCELLATION',
            sourceId: String(record.id),
            refundGatewayVnd: record.finalPayableAmount,
            reversedBenefitCreditVnd: restoredBenefitTotal,
            description: `Hủy hóa đơn dịch vụ phòng #${record.invoiceCode}`,
            actorId: String(actor.id),
          },
          txEm,
        );
      }

      record.paymentStatus = 'REFUNDED';
      record.orderStatus = 'CANCELLED';
      record.cancelledBy = String(actor.id);
      record.cancelledByName = actorName;
      record.cancelledAt = now.toISOString();
      record.cancelReason = cancelReason;
      record.refundAmount = record.finalPayableAmount;
      record.refundProviderRef = refundProviderRef;
      return true;
    });
    if (!changed) return this.stripInternalFields(updated);

    const recipientInfo = await this.lookupRecipientAndHotel(booking);
    const refundEmailPayload = {
      invoiceCode: record.invoiceCode,
      bookingCode: booking.bookingCode,
      contactName: recipientInfo.customerName,
      refundAmount: record.finalPayableAmount,
      benefitBalanceRestored: restoredBenefitTotal,
      reason: cancelReason,
    };
    if (this.reliableEmailService && recipientInfo.email) {
      await this.reliableEmailService
        .enqueueOrSendOnce({
          dispatchKey: `INSTAY_SVC_REFUND:invoice:${record.id}`,
          notificationKind: 'INSTAY_SERVICE_REFUNDED',
          recipientEmail: recipientInfo.email,
          bookingId: String(booking.id),
          referenceCode: record.invoiceCode,
          payload: refundEmailPayload,
        })
        .catch(() => null);
    } else if (this.mailService && recipientInfo.email) {
      await this.mailService
        .sendInStayServiceOrderRefundEmail(
          recipientInfo.email,
          refundEmailPayload,
        )
        .catch(() => false);
    }

    if (this.realtimeGateway) {
      this.realtimeGateway.emitBookingStatusChanged({
        id: String(booking.id),
        bookingCode: booking.bookingCode,
        hotelId: booking.hotelId,
        userId: booking.userId,
        oldStatus: String(booking.status),
        newStatus: String(booking.status),
        changedAt: now.toISOString(),
        changedByName: actorName,
        note: `Hóa đơn dịch vụ ${record.invoiceCode} đã hủy và hoàn tiền ${record.finalPayableAmount.toLocaleString('vi-VN')}đ`,
      });
    }

    return this.stripInternalFields(updated);
  }

  /**
   * 9. Danh sách hóa đơn dịch vụ đi kèm của 1 đợt lưu trú (`bookingId`)
   */
  async listBookingServiceOrders(
    bookingId: string,
    actor?: { id: string; role: string },
  ): Promise<InStayServiceInvoiceDto[]> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }
    if (actor) {
      await this.assertCanAccessBooking(
        this.bookingRepo.manager,
        booking,
        actor,
      );
    }

    const memMatches = [...this.memoryStore.values()]
      .filter((r) => String(r.bookingId) === String(bookingId))
      .map((r) => this.stripInternalFields(this.mapDbRowToRecord(r)));

    const sqlReady = await this.ensureTable();
    if (!sqlReady) {
      return memMatches.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    const rows = await this.dataSource
      .query(
        `SELECT inv.*,
                h.name AS hotelName,
                COALESCE(u.full_name, b.contact_name) AS customerName,
                COALESCE(u.email, b.contact_email) AS customerEmail,
                b.handled_by AS handledBy,
                st.full_name AS handledByName
         FROM in_stay_service_invoices inv
         LEFT JOIN bookings b ON b.id = inv.booking_id
         LEFT JOIN hotels h ON h.id = inv.hotel_id
         LEFT JOIN users u ON u.id = inv.user_id
         LEFT JOIN users st ON st.id = b.handled_by
         WHERE inv.booking_id = ?
         ORDER BY inv.id DESC`,
        [bookingId],
      )
      .catch(() => []);

    if (!Array.isArray(rows)) return memMatches;
    return rows.map((r) => this.stripInternalFields(this.mapDbRowToRecord(r)));
  }

  /**
   * 10. Danh sách đơn đặt mua dịch vụ phòng cho Dashboard Nhân viên Lễ tân & Quản lý khách sạn
   */
  async listHotelServiceOrders(
    query: {
      hotelId?: string;
      bookingId?: string;
      orderStatus?: string;
      search?: string;
    },
    actor: { id: string; role: string },
  ): Promise<InStayServiceInvoiceDto[]> {
    const sqlReady = await this.ensureTable();
    if (!sqlReady) {
      return [...this.memoryStore.values()]
        .filter((r) => {
          if (query.hotelId && String(r.hotelId) !== String(query.hotelId))
            return false;
          if (query.bookingId && String(r.bookingId) !== String(query.bookingId))
            return false;
          if (query.orderStatus && r.orderStatus !== query.orderStatus)
            return false;
          return true;
        })
        .map((r) => this.stripInternalFields(this.mapDbRowToRecord(r)));
    }

    const whereParts: string[] = ['1 = 1'];
    const params: any[] = [];

    if (actor.role === 'EMPLOYEE') {
      if (query.hotelId) {
        const [member] = await this.dataSource.query(
          `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
          [query.hotelId, actor.id],
        );
        if (!member) {
          throw new ForbiddenException(
            'Bạn không thuộc nhân sự đang hoạt động tại khách sạn này.',
          );
        }
      }
      whereParts.push(
        `inv.hotel_id IN (SELECT hs.hotel_id FROM hotel_staff hs WHERE hs.staff_user_id = ? AND hs.status = 'ACTIVE')`,
      );
      params.push(actor.id);
    }

    if (query.hotelId) {
      whereParts.push(`inv.hotel_id = ?`);
      params.push(query.hotelId);
    }
    if (query.bookingId) {
      whereParts.push(`inv.booking_id = ?`);
      params.push(query.bookingId);
    }
    if (query.orderStatus) {
      whereParts.push(`inv.order_status = ?`);
      params.push(query.orderStatus);
    }
    if (query.search?.trim()) {
      const s = `%${query.search.trim()}%`;
      whereParts.push(
        `(inv.invoice_code LIKE ? OR inv.booking_code LIKE ? OR inv.room_number LIKE ? OR inv.room_type_name LIKE ? OR b.contact_name LIKE ? OR u.full_name LIKE ?)`,
      );
      params.push(s, s, s, s, s, s);
    }

    const rows = await this.dataSource
      .query(
        `SELECT inv.*,
                h.name AS hotelName,
                COALESCE(u.full_name, b.contact_name) AS customerName,
                COALESCE(u.email, b.contact_email) AS customerEmail,
                b.handled_by AS handledBy,
                st.full_name AS handledByName
         FROM in_stay_service_invoices inv
         LEFT JOIN bookings b ON b.id = inv.booking_id
         LEFT JOIN hotels h ON h.id = inv.hotel_id
         LEFT JOIN users u ON u.id = inv.user_id
         LEFT JOIN users st ON st.id = b.handled_by
         WHERE ${whereParts.join(' AND ')}
         ORDER BY
           CASE
             WHEN inv.order_status = 'AWAITING_RECEPTION_CONFIRMATION' THEN 0
             WHEN inv.order_status = 'READY_TO_SERVE' THEN 1
             WHEN inv.order_status = 'PAYMENT_PENDING' THEN 2
             ELSE 3
           END ASC,
           inv.id DESC
         LIMIT 200`,
        params,
      )
      .catch(() => []);

    if (!Array.isArray(rows)) return [];
    return rows.map((r) => this.stripInternalFields(this.mapDbRowToRecord(r)));
  }
}
