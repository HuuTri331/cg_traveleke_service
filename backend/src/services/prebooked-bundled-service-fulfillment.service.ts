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
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import { BookingStatusLog } from '../bookings/entities/booking-status-log.entity';
import { assertBookingOperator } from '../bookings/services/booking-operation-policy';
import { ReliableEmailNotificationService } from '../mail/reliable-email-notification.service';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../payments/entities/payment-transaction.entity';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { BookingServiceSnapshot } from './entities/booking-service-snapshot.entity';
import {
  ServiceRequest,
  ServiceRequestStatus,
} from './entities/service-request.entity';

/**
 * NGỮ CẢNH 2 (TÁCH RIÊNG 100%): DỊCH VỤ TRẢ PHÍ MUA KÈM NGAY LÚC ĐẶT THUÊ PHÒNG BAN ĐẦU
 *
 * - Hoàn toàn tách biệt khỏi `InStayVnpayServiceOrderService` (Ngữ cảnh 1: dịch vụ khách mua thêm
 *   SAU khi đã nhận phòng `CHECKED_IN` trong kỳ lưu trú). Không dùng chung hàm hay bảng trạng thái
 *   để đảm bảo hai luồng không bao giờ ảnh hưởng chéo nhau.
 *
 * - Quy tắc vòng đời trạng thái chuẩn của Dịch vụ trả phí mua kèm lúc đặt thuê phòng:
 *   1) Khi đơn mới tạo chưa thanh toán (`PAYMENT_PENDING` / `PAYMENT_FAILED` / `PAYMENT_EXPIRED`):
 *      -> `UNPAID_PENDING` ("Chờ thanh toán").
 *   2) Khi đơn đặt thuê phòng vừa thanh toán thành công NHƯNG CHƯA TỚI THỜI GIAN / CHƯA LÀM THỦ TỤC
 *      CHECK-IN NHẬN PHÒNG (`PENDING` / `CONFIRMED` / `NO_SHOW`):
 *      -> Cả hóa đơn lẫn các dịch vụ trả phí mua kèm đều giữ nguyên trạng thái `PAID` ("Đã thanh toán").
 *      -> CHẶN TUYỆT ĐỐI việc chuyển sang "Sẵn sàng phục vụ" khi phòng chưa sang `CHECKED_IN`!
 *   3) Khi khách hàng tới ngày giờ Check-in, hoàn tất thủ tục lấy chìa khóa nhận phòng (`booking.status === 'CHECKED_IN'`):
 *      -> Dịch vụ mua kèm VẪN giữ trạng thái `PAID` ("Đã thanh toán") cho tới khi nhân viên lễ tân trực tiếp
 *         hỏi khách hàng (có thể ngay hoặc sau 5–6 tiếng nghỉ ngơi tùy thực tế) xem khách đã đồng ý dùng chưa.
 *      -> Lúc này nút "Xác nhận sẵn sàng phục vụ" mới được mở cho Lễ tân / Quản lý khách sạn.
 *   4) Khi khách đồng ý dùng và Lễ tân click nút "Xác nhận sẵn sàng phục vụ" (khi phòng đang `CHECKED_IN`):
 *      -> Trạng thái dịch vụ trả phí mua kèm chuyển chính thức sang `READY_TO_SERVE` ("Sẵn sàng phục vụ")!
 *   5) Khi đơn đặt phòng bị hủy bỏ (`CANCELLED` / `REJECTED`):
 *      -> `CANCELLED` ("Đã hủy bỏ").
 */

export type BundledPaidServiceFulfillmentStatus =
  | 'UNPAID_PENDING'
  | 'PAID'
  | 'READY_TO_SERVE'
  | 'CANCELLED';

export type BundledPaidServicePhase =
  | 'AWAITING_PAYMENT'
  | 'PAID_AWAITING_CHECKIN'
  | 'CHECKED_IN_AWAITING_GUEST_READY'
  | 'READY_TO_SERVE'
  | 'STAY_COMPLETED'
  | 'CANCELLED';

export interface BundledPaidServiceItemDto {
  snapshotId: string;
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  hotelName?: string | null;
  roomSummaryLabel?: string | null;
  allocatedRoomNumbers?: string[];
  customerName?: string | null;
  customerEmail?: string | null;
  handledBy?: string | null;
  handledByName?: string | null;
  bookingStatus: string;
  checkInAt?: string | null;
  actualCheckInAt?: string | null;
  serviceId: string;
  serviceName: string;
  unit: string;
  paidQuantity: number;
  includedFreeQuota: number;
  unitPrice: number;
  grossAmount: number;
  discountAmount: number;
  netPaidAmount: number;
  fulfillmentStatus: BundledPaidServiceFulfillmentStatus;
  fulfillmentPhase: BundledPaidServicePhase;
  statusLabelVi: string;
  phaseNoteVi: string;
  isRoomCheckedIn: boolean;
  canConfirmReadyToServe: boolean;
  serviceRequestId: number | null;
  confirmedBy: string | null;
  confirmedByName: string | null;
  confirmedAt: string | null;
  confirmNote: string | null;
}

interface StoredBundledFulfillmentRow {
  bookingId: string;
  snapshotId: string;
  hotelId: string;
  serviceId: string;
  serviceName: string;
  fulfillmentStatus: 'READY_TO_SERVE';
  serviceRequestId: number | null;
  confirmedBy: string;
  confirmedByName: string;
  confirmedAt: string;
  confirmNote: string | null;
}

const PAID_BOOKING_LIFECYCLE_STATUSES = new Set<string>([
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.CHECKED_IN,
  BookingStatus.COMPLETED,
  BookingStatus.NO_SHOW,
  BookingStatus.CLOSED_NO_SHOW,
]);

@Injectable()
export class PreBookedBundledServiceFulfillmentService {
  private readonly logger = new Logger(
    PreBookedBundledServiceFulfillmentService.name,
  );
  private tableEnsured = false;
  private readonly memoryFulfillments = new Map<
    string,
    StoredBundledFulfillmentRow
  >();

  constructor(
    @InjectRepository(BookingServiceSnapshot)
    private readonly snapshotRepo: Repository<BookingServiceSnapshot>,
    @InjectRepository(ServiceRequest)
    private readonly serviceRequestRepo: Repository<ServiceRequest>,
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    private readonly dataSource: DataSource,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    private readonly reliableEmailService?: ReliableEmailNotificationService,
  ) {}

  private hasRealSqlEngine(): boolean {
    return typeof this.dataSource?.query === 'function';
  }

  private buildMemKey(bookingId: string | number, snapshotId: string | number) {
    return `${bookingId}:${snapshotId}`;
  }

  async ensureTable(): Promise<boolean> {
    if (this.tableEnsured) return true;
    if (!this.hasRealSqlEngine()) return false;
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS prebooked_bundled_service_fulfillments (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          booking_id BIGINT UNSIGNED NOT NULL,
          snapshot_id BIGINT UNSIGNED NOT NULL,
          hotel_id BIGINT UNSIGNED NOT NULL,
          service_id BIGINT UNSIGNED NOT NULL,
          service_name VARCHAR(200) NOT NULL,
          fulfillment_status VARCHAR(40) NOT NULL DEFAULT 'READY_TO_SERVE',
          service_request_id BIGINT UNSIGNED NULL,
          confirmed_by BIGINT UNSIGNED NOT NULL,
          confirmed_by_name VARCHAR(160) NOT NULL,
          confirmed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          confirm_note VARCHAR(500) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_prebooked_bundled_snapshot (booking_id, snapshot_id),
          KEY idx_prebooked_bundled_hotel (hotel_id, fulfillment_status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      this.tableEnsured = true;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Chỉ nhận diện các dòng dịch vụ TRẢ PHÍ được khách mua gộp ngay trong hóa đơn đặt thuê phòng
   * (loại trừ các tiện ích miễn phí 0đ đi kèm hạng phòng không có số lượng mua thêm trả phí).
   */
  isPaidBundledSnapshot(snap: {
    quantity?: number | string | null;
    isComplimentary?: boolean | number | null;
    unitPrice?: number | string | null;
    basePrice?: number | string | null;
    totalAmount?: number | string | null;
  }): boolean {
    const paidQty = Math.max(0, Number(snap.quantity || 0));
    if (paidQty <= 0) return false;
    const isComp =
      snap.isComplimentary === true || Number(snap.isComplimentary) === 1;
    const unitPrice = Math.max(
      0,
      Number(snap.unitPrice ?? snap.basePrice ?? 0),
    );
    const totalAmt = Math.max(0, Number(snap.totalAmount ?? 0));
    if (isComp && totalAmt <= 0 && unitPrice <= 0) return false;
    return unitPrice > 0 || totalAmt > 0;
  }

  private async loadStoredFulfillmentsForBookingIds(
    bookingIds: string[],
  ): Promise<Map<string, StoredBundledFulfillmentRow>> {
    const map = new Map<string, StoredBundledFulfillmentRow>();
    if (bookingIds.length === 0) return map;

    const idSet = new Set(bookingIds.map(String));
    for (const [k, rec] of this.memoryFulfillments.entries()) {
      if (idSet.has(String(rec.bookingId))) {
        map.set(k, rec);
      }
    }

    const sqlReady = await this.ensureTable();
    if (!sqlReady) return map;

    const ph = bookingIds.map(() => '?').join(',');
    const rows = await this.dataSource
      .query(
        `SELECT
           booking_id AS bookingId,
           snapshot_id AS snapshotId,
           hotel_id AS hotelId,
           service_id AS serviceId,
           service_name AS serviceName,
           fulfillment_status AS fulfillmentStatus,
           service_request_id AS serviceRequestId,
           confirmed_by AS confirmedBy,
           confirmed_by_name AS confirmedByName,
           confirmed_at AS confirmedAt,
           confirm_note AS confirmNote
         FROM prebooked_bundled_service_fulfillments
         WHERE booking_id IN (${ph})`,
        bookingIds,
      )
      .catch(() => []);

    if (Array.isArray(rows)) {
      for (const r of rows) {
        const key = this.buildMemKey(r.bookingId, r.snapshotId);
        map.set(key, {
          bookingId: String(r.bookingId),
          snapshotId: String(r.snapshotId),
          hotelId: String(r.hotelId),
          serviceId: String(r.serviceId),
          serviceName: String(r.serviceName || ''),
          fulfillmentStatus: 'READY_TO_SERVE',
          serviceRequestId: r.serviceRequestId
            ? Number(r.serviceRequestId)
            : null,
          confirmedBy: String(r.confirmedBy),
          confirmedByName: String(r.confirmedByName || 'Lễ tân khách sạn'),
          confirmedAt: new Date(r.confirmedAt).toISOString(),
          confirmNote: r.confirmNote || null,
        });
      }
    }
    return map;
  }

  private async persistReadyFulfillment(
    rec: StoredBundledFulfillmentRow,
  ): Promise<void> {
    const key = this.buildMemKey(rec.bookingId, rec.snapshotId);
    const sqlReady = await this.ensureTable();
    if (sqlReady) {
      try {
        await this.dataSource.query(
          `INSERT INTO prebooked_bundled_service_fulfillments (
             booking_id, snapshot_id, hotel_id, service_id, service_name,
             fulfillment_status, service_request_id,
             confirmed_by, confirmed_by_name, confirmed_at, confirm_note
           ) VALUES (?, ?, ?, ?, ?, 'READY_TO_SERVE', ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             fulfillment_status = 'READY_TO_SERVE',
             service_request_id = VALUES(service_request_id),
             confirmed_by = VALUES(confirmed_by),
             confirmed_by_name = VALUES(confirmed_by_name),
             confirmed_at = VALUES(confirmed_at),
             confirm_note = VALUES(confirm_note)`,
          [
            rec.bookingId,
            rec.snapshotId,
            rec.hotelId,
            rec.serviceId,
            rec.serviceName,
            rec.serviceRequestId,
            rec.confirmedBy,
            rec.confirmedByName,
            new Date(rec.confirmedAt),
            rec.confirmNote,
          ],
        );
        this.memoryFulfillments.delete(key);
        return;
      } catch {}
    }
    this.memoryFulfillments.set(key, { ...rec });
  }

  /**
   * Tính toán trạng thái hiển thị chuẩn xác của 1 dịch vụ trả phí mua kèm lúc đặt thuê phòng
   * dựa trên trạng thái thanh toán hóa đơn, trạng thái Check-in của phòng và xác nhận của lễ tân.
   */
  resolveBundledItemDto(params: {
    booking: {
      id: string | number;
      bookingCode: string;
      hotelId: string | number;
      hotelName?: string | null;
      roomSummaryLabel?: string | null;
      allocatedRoomNumbers?: string[];
      customerName?: string | null;
      customerEmail?: string | null;
      handledBy?: string | null;
      handledByName?: string | null;
      status: string;
      paymentStatus?: string | null;
      checkInAt?: Date | string | null;
      actualCheckInAt?: Date | string | null;
    };
    snapshot: {
      id: string | number;
      serviceId: string | number;
      serviceName: string;
      unit?: string | null;
      quantity?: number | string | null;
      quotaIncluded?: number | string | null;
      unitPrice?: number | string | null;
      basePrice?: number | string | null;
      discountAmount?: number | string | null;
      totalAmount?: number | string | null;
      status?: string | null;
    };
    storedFulfillment?: StoredBundledFulfillmentRow | null;
  }): BundledPaidServiceItemDto {
    const { booking, snapshot, storedFulfillment } = params;
    const bStatus = String(booking.status || '');
    const pStatus = String(booking.paymentStatus || '');

    const paidQty = Math.max(0, Number(snapshot.quantity || 0));
    const unitPrice = Math.max(
      0,
      Math.round(Number(snapshot.unitPrice ?? snapshot.basePrice ?? 0)),
    );
    const grossAmount = unitPrice * paidQty;
    const discountAmount = Math.max(
      0,
      Math.round(Number(snapshot.discountAmount || 0)),
    );
    const netPaidAmount = Math.max(
      0,
      Math.round(Number(snapshot.totalAmount ?? grossAmount - discountAmount)),
    );

    const isCancelled =
      bStatus === BookingStatus.CANCELLED ||
      bStatus === BookingStatus.REJECTED ||
      snapshot.status === 'FORFEITED';

    const isBookingPaid =
      !isCancelled &&
      (pStatus === PaymentTransactionStatus.PAID ||
        PAID_BOOKING_LIFECYCLE_STATUSES.has(bStatus));

    const isRoomCheckedIn = bStatus === BookingStatus.CHECKED_IN;
    const isStayCompleted = bStatus === BookingStatus.COMPLETED;

    let fulfillmentStatus: BundledPaidServiceFulfillmentStatus = 'UNPAID_PENDING';
    let fulfillmentPhase: BundledPaidServicePhase = 'AWAITING_PAYMENT';
    let statusLabelVi = 'Chờ thanh toán';
    let phaseNoteVi =
      'Đang chờ khách hàng hoàn tất thanh toán hóa đơn đặt thuê phòng';
    let canConfirmReadyToServe = false;

    if (isCancelled) {
      fulfillmentStatus = 'CANCELLED';
      fulfillmentPhase = 'CANCELLED';
      statusLabelVi = 'Đã hủy bỏ';
      phaseNoteVi = 'Hóa đơn đặt phòng đã hủy — Đã hoàn trả nguyên dịch vụ';
      canConfirmReadyToServe = false;
    } else if (!isBookingPaid) {
      fulfillmentStatus = 'UNPAID_PENDING';
      fulfillmentPhase = 'AWAITING_PAYMENT';
      statusLabelVi = 'Chờ thanh toán';
      phaseNoteVi =
        'Chưa hoàn tất thanh toán cùng hóa đơn đặt thuê phòng';
      canConfirmReadyToServe = false;
    } else if (storedFulfillment?.fulfillmentStatus === 'READY_TO_SERVE') {
      fulfillmentStatus = 'READY_TO_SERVE';
      fulfillmentPhase = isStayCompleted ? 'STAY_COMPLETED' : 'READY_TO_SERVE';
      statusLabelVi = 'Sẵn sàng phục vụ';
      phaseNoteVi = storedFulfillment.confirmedByName
        ? `Lễ tân ${storedFulfillment.confirmedByName} đã hỏi khách & xác nhận sẵn sàng phục vụ`
        : 'Lễ tân đã xác nhận sẵn sàng phục vụ cho khách tại phòng';
      canConfirmReadyToServe = false;
    } else if (isRoomCheckedIn) {
      // ĐÃ CHECK-IN NHẬN PHÒNG NHƯNG LỄ TÂN CHƯA BẤM XÁC NHẬN SẴN SÀNG PHỤC VỤ:
      // Vẫn giữ trạng thái "Đã thanh toán", đồng thời mở nút để lễ tân hỏi khách và xác nhận Sẵn sàng phục vụ!
      fulfillmentStatus = 'PAID';
      fulfillmentPhase = 'CHECKED_IN_AWAITING_GUEST_READY';
      statusLabelVi = 'Đã thanh toán';
      phaseNoteVi =
        'Phòng đã Check-in — Lễ tân hỏi khách khi nào dùng và bấm "Sẵn sàng phục vụ"';
      canConfirmReadyToServe = true;
    } else if (isStayCompleted) {
      fulfillmentStatus = 'PAID';
      fulfillmentPhase = 'STAY_COMPLETED';
      statusLabelVi = 'Đã thanh toán';
      phaseNoteVi = 'Kỳ lưu trú đã hoàn tất thủ tục trả phòng (Check-out)';
      canConfirmReadyToServe = false;
    } else {
      // ĐƠN ĐÃ THANH TOÁN NHƯNG CHƯA TỚI THỜI GIAN / CHƯA THỰC HIỆN CHECK-IN NHẬN PHÒNG:
      // Giữ nguyên "Đã thanh toán" & khóa chặt không cho chuyển sang Sẵn sàng phục vụ!
      fulfillmentStatus = 'PAID';
      fulfillmentPhase = 'PAID_AWAITING_CHECKIN';
      statusLabelVi = 'Đã thanh toán';
      phaseNoteVi =
        'Chưa thực hiện thủ tục Check-in nhận phòng — Giữ trạng thái Đã thanh toán';
      canConfirmReadyToServe = false;
    }

    return {
      snapshotId: String(snapshot.id),
      bookingId: String(booking.id),
      bookingCode: String(booking.bookingCode || ''),
      hotelId: String(booking.hotelId || ''),
      hotelName: booking.hotelName || null,
      roomSummaryLabel: booking.roomSummaryLabel || null,
      allocatedRoomNumbers: booking.allocatedRoomNumbers || [],
      customerName: booking.customerName || null,
      customerEmail: booking.customerEmail || null,
      handledBy: booking.handledBy ? String(booking.handledBy) : null,
      handledByName: booking.handledByName || null,
      bookingStatus: bStatus,
      checkInAt: booking.checkInAt
        ? new Date(booking.checkInAt).toISOString()
        : null,
      actualCheckInAt: booking.actualCheckInAt
        ? new Date(booking.actualCheckInAt).toISOString()
        : null,
      serviceId: String(snapshot.serviceId),
      serviceName: snapshot.serviceName,
      unit: snapshot.unit || 'lần',
      paidQuantity: paidQty,
      includedFreeQuota: Math.max(0, Number(snapshot.quotaIncluded || 0)),
      unitPrice,
      grossAmount,
      discountAmount,
      netPaidAmount,
      fulfillmentStatus,
      fulfillmentPhase,
      statusLabelVi,
      phaseNoteVi,
      isRoomCheckedIn,
      canConfirmReadyToServe,
      serviceRequestId: storedFulfillment?.serviceRequestId ?? null,
      confirmedBy: storedFulfillment?.confirmedBy ?? null,
      confirmedByName: storedFulfillment?.confirmedByName ?? null,
      confirmedAt: storedFulfillment?.confirmedAt ?? null,
      confirmNote: storedFulfillment?.confirmNote ?? null,
    };
  }

  /**
   * Làm giàu danh sách `bundledPaidServices` cho hàng loạt hóa đơn đặt phòng (dùng trong `BookingsService`)
   */
  async buildBundledPaidServicesMapForBookings(
    bookingRows: Array<{
      id: string | number;
      bookingCode: string;
      hotelId: string | number;
      hotelName?: string | null;
      roomSummaryLabel?: string | null;
      orderTickets?: Array<{ allocatedRoomNumber?: string | null }>;
      contactName?: string | null;
      customerName?: string | null;
      contactEmail?: string | null;
      customerEmail?: string | null;
      handledBy?: string | null;
      handledByName?: string | null;
      status: string;
      paymentStatus?: string | null;
      checkInAt?: Date | string | null;
      actualCheckInAt?: Date | string | null;
    }>,
  ): Promise<Map<string, BundledPaidServiceItemDto[]>> {
    const resultMap = new Map<string, BundledPaidServiceItemDto[]>();
    if (!Array.isArray(bookingRows) || bookingRows.length === 0) {
      return resultMap;
    }

    const bookingIds = Array.from(
      new Set(bookingRows.map((b) => String(b.id || '')).filter(Boolean)),
    );
    if (bookingIds.length === 0) return resultMap;

    let allSnapshots: any[] = [];
    if (this.hasRealSqlEngine()) {
      const ph = bookingIds.map(() => '?').join(',');
      allSnapshots = await this.dataSource
        .query(
          `SELECT
             id,
             booking_id AS bookingId,
             service_id AS serviceId,
             service_name AS serviceName,
             unit,
             base_price AS basePrice,
             unit_price AS unitPrice,
             quantity,
             discount_amount AS discountAmount,
             total_amount AS totalAmount,
             is_complimentary AS isComplimentary,
             quota_included AS quotaIncluded,
             status
           FROM booking_service_snapshots
           WHERE booking_id IN (${ph})
           ORDER BY id ASC`,
          bookingIds,
        )
        .catch(() => []);
    } else if (this.snapshotRepo && typeof this.snapshotRepo.find === 'function') {
      allSnapshots = await this.snapshotRepo
        .find({
          where: {
            bookingId: In(bookingIds.map((id) => Number(id))) as any,
          },
          order: { id: 'ASC' },
        })
        .catch(() => []);
    }

    const storedMap = await this.loadStoredFulfillmentsForBookingIds(bookingIds);
    const bookingById = new Map(bookingRows.map((b) => [String(b.id), b]));

    for (const sn of allSnapshots || []) {
      if (!this.isPaidBundledSnapshot(sn)) continue;
      const bId = String(sn.bookingId);
      const bRow = bookingById.get(bId);
      if (!bRow) continue;

      const roomNums = Array.from(
        new Set(
          (bRow.orderTickets || [])
            .map((t) => t.allocatedRoomNumber)
            .filter((n): n is string => Boolean(n && String(n).trim())),
        ),
      );

      const stored = storedMap.get(this.buildMemKey(bId, sn.id)) || null;
      const dto = this.resolveBundledItemDto({
        booking: {
          id: bId,
          bookingCode: bRow.bookingCode,
          hotelId: bRow.hotelId,
          hotelName: bRow.hotelName || null,
          roomSummaryLabel: bRow.roomSummaryLabel || null,
          allocatedRoomNumbers: roomNums,
          customerName: bRow.customerName || bRow.contactName || null,
          customerEmail: bRow.customerEmail || bRow.contactEmail || null,
          handledBy: bRow.handledBy || null,
          handledByName: bRow.handledByName || null,
          status: bRow.status,
          paymentStatus: bRow.paymentStatus || null,
          checkInAt: bRow.checkInAt || null,
          actualCheckInAt: bRow.actualCheckInAt || null,
        },
        snapshot: sn,
        storedFulfillment: stored,
      });

      if (!resultMap.has(bId)) resultMap.set(bId, []);
      resultMap.get(bId)!.push(dto);
    }

    return resultMap;
  }

  private async assertCanViewBooking(
    em: EntityManager,
    booking: Booking,
    actor: { id: string; role: string },
  ): Promise<void> {
    if (actor.role === 'ADMIN') return;
    if (actor.role === 'CUSTOMER') {
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException(
          'Bạn không có quyền xem dịch vụ đi kèm của đơn đặt phòng khác.',
        );
      }
      return;
    }
    if (typeof em?.query === 'function') {
      const [member] = await em.query(
        `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
        [booking.hotelId, actor.id],
      );
      if (!member) {
        throw new ForbiddenException(
          'Bạn không thuộc nhân sự đang hoạt động tại khách sạn của đơn đặt phòng này.',
        );
      }
    }
  }

  private async assertStaffCanConfirmBundledService(
    em: EntityManager,
    booking: Booking,
    actor: { id: string; role: string },
  ): Promise<string> {
    if (actor.role === 'CUSTOMER') {
      throw new ForbiddenException(
        'Chỉ nhân viên lễ tân phục vụ đơn hoặc Quản lý khách sạn mới có quyền xác nhận Sẵn sàng phục vụ cho dịch vụ mua kèm.',
      );
    }

    let staffName =
      actor.role === 'ADMIN' ? 'Quản trị viên' : 'Nhân viên lễ tân';

    if (typeof em?.query === 'function') {
      const uRows = (await em
        .query(`SELECT full_name AS fullName FROM users WHERE id = ? LIMIT 1`, [
          actor.id,
        ])
        .catch(() => [])) as Array<{ fullName?: string }>;
      if (uRows?.[0]?.fullName) staffName = uRows[0].fullName;
    }

    if (actor.role === 'ADMIN') return staffName;

    if (typeof em?.query === 'function') {
      const staffRows = (await em
        .query(
          `SELECT staff_role AS staffRole
           FROM hotel_staff
           WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE'
           LIMIT 1`,
          [booking.hotelId, actor.id],
        )
        .catch(() => [])) as Array<{ staffRole?: string }>;

      if (!staffRows || staffRows.length === 0) {
        throw new ForbiddenException(
          'Bạn không thuộc nhân sự đang hoạt động tại khách sạn này.',
        );
      }
      if (
        staffRows[0].staffRole === 'MANAGER' ||
        staffRows[0].staffRole === 'QUAN_LY'
      ) {
        return staffName;
      }

      if (booking.handledBy) {
        await assertBookingOperator(
          em,
          booking,
          { id: String(actor.id), role: actor.role },
          'CONFIRM_PREBOOKED_BUNDLED_SERVICE_READY',
        );
      }
    } else if (
      booking.handledBy &&
      String(booking.handledBy) !== String(actor.id)
    ) {
      throw new ForbiddenException(
        'Chỉ nhân viên lễ tân phụ trách hóa đơn đặt phòng này hoặc Quản lý khách sạn mới có quyền xác nhận Sẵn sàng phục vụ.',
      );
    }

    return staffName;
  }

  private async verifyBookingIsCheckedInAndPaidForServiceReady(
    booking: Booking,
  ): Promise<void> {
    // RÀNG BUỘC CỐT LÕI:
    // Chưa tới ngày giờ Check-in / chưa hoàn tất thủ tục Check-in nhận phòng (phòng chưa sang CHECKED_IN)
    // -> Cả hóa đơn lẫn dịch vụ trả phí mua kèm lúc đặt phòng BẮT BUỘC giữ trạng thái "Đã thanh toán",
    //    TUYỆT ĐỐI KHÔNG cho phép chuyển sang "Sẵn sàng phục vụ"!
    if (
      booking.status === BookingStatus.CANCELLED ||
      booking.status === BookingStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Đơn đặt phòng này đã hủy bỏ hoặc bị từ chối nên không thể xác nhận phục vụ dịch vụ đi kèm.',
      );
    }

    if (
      booking.status === BookingStatus.PAYMENT_PENDING ||
      booking.status === BookingStatus.PAYMENT_FAILED ||
      booking.status === BookingStatus.PAYMENT_EXPIRED
    ) {
      throw new BadRequestException(
        'Hóa đơn đặt thuê phòng này chưa hoàn tất thanh toán nên chưa thể phục vụ dịch vụ đi kèm.',
      );
    }

    if (booking.status === BookingStatus.COMPLETED) {
      throw new BadRequestException(
        'Đơn đặt phòng này đã hoàn tất thủ tục trả phòng (Check-out) nên không thể kích hoạt phục vụ mới.',
      );
    }

    if (booking.status !== BookingStatus.CHECKED_IN) {
      throw new BadRequestException(
        `Phòng của đơn #${booking.bookingCode} hiện chưa thực hiện thủ tục Check-in nhận phòng (trạng thái hiện tại: Đã thanh toán / Chờ nhận phòng). Dịch vụ trả phí mua kèm lúc đặt thuê phòng bắt buộc giữ trạng thái "Đã thanh toán" và chỉ được chuyển sang "Sẵn sàng phục vụ" sau khi khách đã nhận phòng (Checked-in) và đồng ý sử dụng dịch vụ.`,
      );
    }

    // Kiểm tra đối chứng giao dịch thanh toán nếu có repo PaymentTransaction
    if (typeof this.dataSource?.getRepository === 'function') {
      try {
        const payRepo = this.dataSource.getRepository(PaymentTransaction);
        if (payRepo && typeof payRepo.findOne === 'function') {
          const latestPaid = await payRepo.findOne({
            where: {
              bookingId: String(booking.id),
              status: PaymentTransactionStatus.PAID,
            },
          });
          // Trong môi trường thực có bảng payment_transactions, đảm bảo không có giao dịch đang hoàn hủy
          const refundedOrPending = await payRepo.findOne({
            where: {
              bookingId: String(booking.id),
              status: In([
                PaymentTransactionStatus.REFUND_PENDING,
                PaymentTransactionStatus.REFUNDED,
              ]),
            },
          });
          if (!latestPaid && refundedOrPending) {
            throw new ConflictException(
              'Hóa đơn đặt phòng đang trong quá trình hoàn tiền nên không thể kích hoạt dịch vụ.',
            );
          }
        }
      } catch (err) {
        if (err instanceof ConflictException) throw err;
      }
    }
  }

  /**
   * Lấy danh sách dịch vụ trả phí mua kèm lúc đặt thuê phòng của 1 đơn (`bookingId`)
   */
  async listBookingBundledPaidServices(
    bookingId: string,
    actor?: { id: string; role: string },
  ): Promise<BundledPaidServiceItemDto[]> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }
    const em = this.bookingRepo.manager;
    if (actor) {
      await this.assertCanViewBooking(em, booking, actor);
    }

    let paymentStatus: string | null = null;
    let hotelName: string | null = null;
    let handledByName: string | null = null;

    if (this.hasRealSqlEngine()) {
      const [metaRow] = await this.dataSource
        .query(
          `SELECT
             h.name AS hotelName,
             st.full_name AS handledByName,
             (SELECT pt.status FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS paymentStatus
           FROM bookings b
           LEFT JOIN hotels h ON h.id = b.hotel_id
           LEFT JOIN users st ON st.id = b.handled_by
           WHERE b.id = ? LIMIT 1`,
          [booking.id],
        )
        .catch(() => []);
      if (metaRow) {
        paymentStatus = metaRow.paymentStatus || null;
        hotelName = metaRow.hotelName || null;
        handledByName = metaRow.handledByName || null;
      }
    }

    const map = await this.buildBundledPaidServicesMapForBookings([
      {
        id: booking.id,
        bookingCode: booking.bookingCode,
        hotelId: booking.hotelId,
        hotelName,
        contactName: booking.contactName,
        contactEmail: booking.contactEmail,
        handledBy: booking.handledBy,
        handledByName,
        status: booking.status,
        paymentStatus,
        checkInAt: booking.checkInAt,
        actualCheckInAt: (booking as any).actualCheckInAt || null,
      },
    ]);

    return map.get(String(booking.id)) || [];
  }

  /**
   * Lễ tân / Quản lý khách sạn click nút "Xác nhận sẵn sàng phục vụ" cho 1 dịch vụ trả phí mua kèm
   * SAU KHI khách hàng đã Check-in lấy chìa khóa nhận phòng (`CHECKED_IN`) và đồng ý dùng dịch vụ.
   */
  async confirmBundledServiceReadyToServe(
    bookingId: string,
    snapshotId: string,
    actor: { id: string; role: string },
    note?: string,
  ): Promise<BundledPaidServiceItemDto> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }

    const em = this.bookingRepo.manager;
    const staffName = await this.assertStaffCanConfirmBundledService(
      em,
      booking,
      actor,
    );

    await this.verifyBookingIsCheckedInAndPaidForServiceReady(booking);

    const numericBookingId = /^\d+$/.test(String(booking.id))
      ? Number(booking.id)
      : (String(booking.id) as unknown as number);
    const numericSnapId = /^\d+$/.test(String(snapshotId))
      ? Number(snapshotId)
      : (String(snapshotId) as unknown as number);

    const snapshot = await this.snapshotRepo.findOne({
      where: {
        id: numericSnapId,
        bookingId: numericBookingId,
      },
    });
    if (!snapshot) {
      throw new NotFoundException(
        `Không tìm thấy mục dịch vụ mua kèm #${snapshotId} trong hóa đơn đặt phòng #${booking.bookingCode}.`,
      );
    }
    if (!this.isPaidBundledSnapshot(snapshot)) {
      throw new BadRequestException(
        `Mục "${snapshot.serviceName}" là tiện ích miễn phí mặc định của hạng phòng, không phải dịch vụ trả phí mua kèm.`,
      );
    }
    if (snapshot.status === 'FORFEITED') {
      throw new BadRequestException(
        `Dịch vụ "${snapshot.serviceName}" đã bị hủy hiệu lực trước đó.`,
      );
    }

    const existingMap = await this.loadStoredFulfillmentsForBookingIds([
      String(booking.id),
    ]);
    const existing = existingMap.get(this.buildMemKey(booking.id, snapshot.id));
    if (existing?.fulfillmentStatus === 'READY_TO_SERVE') {
      return this.resolveBundledItemDto({
        booking: {
          id: booking.id,
          bookingCode: booking.bookingCode,
          hotelId: booking.hotelId,
          customerName: booking.contactName,
          customerEmail: booking.contactEmail,
          handledBy: booking.handledBy,
          status: booking.status,
          paymentStatus: PaymentTransactionStatus.PAID,
          checkInAt: booking.checkInAt,
          actualCheckInAt: (booking as any).actualCheckInAt || null,
        },
        snapshot,
        storedFulfillment: existing,
      });
    }

    const now = new Date();
    const cleanNote =
      note?.trim() ||
      'Khách đã Check-in nhận phòng và xác nhận đồng ý sử dụng dịch vụ mua kèm';

    const storedRecord = await this.activateSingleSnapshotToReadyInternal(
      booking,
      snapshot,
      actor,
      staffName,
      cleanNote,
      now,
    );

    await this.notifyBundledServicesReadySafe(
      booking,
      [snapshot],
      staffName,
      now,
      `bundled_snap_${snapshot.id}`,
    );

    return this.resolveBundledItemDto({
      booking: {
        id: booking.id,
        bookingCode: booking.bookingCode,
        hotelId: booking.hotelId,
        customerName: booking.contactName,
        customerEmail: booking.contactEmail,
        handledBy: booking.handledBy,
        status: booking.status,
        paymentStatus: PaymentTransactionStatus.PAID,
        checkInAt: booking.checkInAt,
        actualCheckInAt: (booking as any).actualCheckInAt || null,
      },
      snapshot,
      storedFulfillment: storedRecord,
    });
  }

  /**
   * Lễ tân / Quản lý khách sạn click "Xác nhận tất cả sẵn sàng phục vụ" cho toàn bộ dịch vụ trả phí mua kèm
   * thuộc hóa đơn phòng ĐÃ CHECK-IN (`booking.status === 'CHECKED_IN'`).
   */
  async confirmAllBundledServicesReadyToServe(
    bookingId: string,
    actor: { id: string; role: string },
    note?: string,
  ): Promise<BundledPaidServiceItemDto[]> {
    const booking = await this.bookingRepo.findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }

    const em = this.bookingRepo.manager;
    const staffName = await this.assertStaffCanConfirmBundledService(
      em,
      booking,
      actor,
    );

    await this.verifyBookingIsCheckedInAndPaidForServiceReady(booking);

    const numericBookingId = /^\d+$/.test(String(booking.id))
      ? Number(booking.id)
      : (String(booking.id) as unknown as number);

    const allSnaps =
      (await this.snapshotRepo.find({
        where: { bookingId: numericBookingId },
        order: { id: 'ASC' },
      })) || [];

    const paidSnaps = allSnaps.filter(
      (sn) => this.isPaidBundledSnapshot(sn) && sn.status !== 'FORFEITED',
    );
    if (paidSnaps.length === 0) {
      throw new BadRequestException(
        'Hóa đơn đặt phòng này không có dịch vụ trả phí nào mua kèm lúc đặt phòng.',
      );
    }

    const existingMap = await this.loadStoredFulfillmentsForBookingIds([
      String(booking.id),
    ]);
    const now = new Date();
    const cleanNote =
      note?.trim() ||
      'Khách đã Check-in nhận phòng và xác nhận đồng ý sử dụng các dịch vụ trả phí mua kèm';

    const newlyConfirmedSnaps: BookingServiceSnapshot[] = [];
    for (const snap of paidSnaps) {
      const key = this.buildMemKey(booking.id, snap.id);
      if (existingMap.get(key)?.fulfillmentStatus === 'READY_TO_SERVE') {
        continue;
      }
      const saved = await this.activateSingleSnapshotToReadyInternal(
        booking,
        snap,
        actor,
        staffName,
        cleanNote,
        now,
      );
      existingMap.set(key, saved);
      newlyConfirmedSnaps.push(snap);
    }

    if (newlyConfirmedSnaps.length > 0) {
      await this.notifyBundledServicesReadySafe(
        booking,
        newlyConfirmedSnaps,
        staffName,
        now,
        `bundled_all_${ newlyConfirmedSnaps.map((s) => s.id).join('_') }`,
      );
    }

    return paidSnaps.map((snap) =>
      this.resolveBundledItemDto({
        booking: {
          id: booking.id,
          bookingCode: booking.bookingCode,
          hotelId: booking.hotelId,
          customerName: booking.contactName,
          customerEmail: booking.contactEmail,
          handledBy: booking.handledBy,
          status: booking.status,
          paymentStatus: PaymentTransactionStatus.PAID,
          checkInAt: booking.checkInAt,
          actualCheckInAt: (booking as any).actualCheckInAt || null,
        },
        snapshot: snap,
        storedFulfillment: existingMap.get(this.buildMemKey(booking.id, snap.id)) || null,
      }),
    );
  }

  private async activateSingleSnapshotToReadyInternal(
    booking: Booking,
    snapshot: BookingServiceSnapshot,
    actor: { id: string; role: string },
    staffName: string,
    cleanNote: string,
    now: Date,
  ): Promise<StoredBundledFulfillmentRow> {
    let createdServiceRequestId: number | null = null;
    const paidQty = Math.max(1, Number(snapshot.quantity || 1));
    const unitPrice = Math.max(
      0,
      Math.round(Number(snapshot.unitPrice ?? snapshot.basePrice ?? 0)),
    );
    const netTotal = Math.max(
      0,
      Math.round(Number(snapshot.totalAmount ?? unitPrice * paidQty)),
    );

    if (
      this.serviceRequestRepo &&
      typeof this.serviceRequestRepo.create === 'function' &&
      typeof this.serviceRequestRepo.save === 'function'
    ) {
      try {
        const sr = this.serviceRequestRepo.create({
          bookingId: Number(booking.id),
          serviceId: Number(snapshot.serviceId),
          assignedTo: /^\d+$/.test(String(actor.id)) ? Number(actor.id) : null,
          serviceName: snapshot.serviceName,
          unitPrice,
          quantity: paidQty,
          totalPrice: netTotal,
          appliedCampaignId: snapshot.appliedCampaignId
            ? String(snapshot.appliedCampaignId)
            : null,
          campaignVersion: snapshot.appliedCampaignVersion ?? null,
          originalPriceSnapshot: unitPrice * paidQty,
          note: `[Dịch vụ trả phí mua kèm lúc đặt phòng #${booking.bookingCode}] ${cleanNote}`,
          status: ServiceRequestStatus.CONFIRMED,
          confirmedAt: now,
        });
        const savedSr = await this.serviceRequestRepo.save(sr);
        if (savedSr?.id) createdServiceRequestId = Number(savedSr.id);
      } catch {}
    }

    const storedRecord: StoredBundledFulfillmentRow = {
      bookingId: String(booking.id),
      snapshotId: String(snapshot.id),
      hotelId: String(booking.hotelId),
      serviceId: String(snapshot.serviceId),
      serviceName: snapshot.serviceName,
      fulfillmentStatus: 'READY_TO_SERVE',
      serviceRequestId: createdServiceRequestId,
      confirmedBy: String(actor.id),
      confirmedByName: staffName,
      confirmedAt: now.toISOString(),
      confirmNote: cleanNote,
    };

    await this.persistReadyFulfillment(storedRecord);

    if (typeof this.dataSource?.getRepository === 'function') {
      try {
        const logRepo = this.dataSource.getRepository(BookingStatusLog);
        if (
          logRepo &&
          typeof logRepo.create === 'function' &&
          typeof logRepo.save === 'function'
        ) {
          await logRepo.save(
            logRepo.create({
              bookingId: String(booking.id),
              oldStatus: booking.status,
              newStatus: booking.status,
              changedBy: String(actor.id),
              note: `[SẴN SÀNG PHỤC VỤ DỊCH VỤ MUA KÈM] Lễ tân ${staffName} đã hỏi khách sau Check-in và xác nhận Sẵn sàng phục vụ: ${snapshot.serviceName} (×${paidQty} ${snapshot.unit || 'lần'})`,
            }),
          );
        }
      } catch {}
    }

    return storedRecord;
  }

  private async notifyBundledServicesReadySafe(
    booking: Booking,
    snapshots: BookingServiceSnapshot[],
    staffName: string,
    now: Date,
    dedupSuffix: string,
  ): Promise<void> {
    const itemsSummary = snapshots
      .map(
        (s) => `${s.serviceName} (×${Math.max(1, Number(s.quantity || 1))} ${s.unit || 'lần'})`,
      )
      .join(', ');

    try {
      this.realtimeGateway?.emitBookingStatusChanged({
        id: String(booking.id),
        bookingCode: booking.bookingCode,
        hotelId: booking.hotelId,
        userId: booking.userId,
        oldStatus: booking.status,
        newStatus: booking.status,
        changedAt: now.toISOString(),
        changedByName: staffName,
        note: `Dịch vụ trả phí mua kèm (${itemsSummary}) đã chuyển sang Sẵn sàng phục vụ`,
      });
    } catch {}

    if (this.reliableEmailService) {
      let recipientEmail: string | null = booking.contactEmail || null;
      let hotelName: string | undefined;
      let roomLabel: string | undefined;

      if (this.hasRealSqlEngine()) {
        const uRows = (await this.dataSource
          .query(`SELECT email FROM users WHERE id = ? LIMIT 1`, [booking.userId])
          .catch(() => [])) as Array<{ email?: string }>;
        if (uRows?.[0]?.email) recipientEmail = uRows[0].email;

        const hRows = (await this.dataSource
          .query(`SELECT name FROM hotels WHERE id = ? LIMIT 1`, [booking.hotelId])
          .catch(() => [])) as Array<{ name?: string }>;
        if (hRows?.[0]?.name) hotelName = hRows[0].name;

        const tRows = (await this.dataSource
          .query(
            `SELECT room_type_name AS roomTypeName, allocated_room_number AS roomNum
             FROM booking_order_tickets
             WHERE booking_id = ? AND ticket_status = 'CHECKED_IN'
             ORDER BY ticket_index ASC`,
            [booking.id],
          )
          .catch(() => [])) as Array<{ roomTypeName?: string; roomNum?: string }>;
        if (Array.isArray(tRows) && tRows.length > 0) {
          roomLabel = tRows
            .map((t) =>
              t.roomNum
                ? `Phòng ${t.roomNum} (${t.roomTypeName || ''})`
                : t.roomTypeName || '',
            )
            .filter(Boolean)
            .join(', ');
        }
      }

      await this.reliableEmailService
        .enqueueOrSendOnce({
          dispatchKey: `PREBOOKED_SVC_READY:booking:${booking.id}:${dedupSuffix}`,
          notificationKind: 'PREBOOKED_BUNDLED_SERVICE_READY',
          recipientEmail,
          bookingId: String(booking.id),
          referenceCode: booking.bookingCode,
          payload: {
            bookingCode: booking.bookingCode,
            contactName: booking.contactName || 'Quý khách',
            hotelName,
            roomLabel,
            itemsSummary,
            confirmedByName: staffName,
          },
        })
        .catch(() => null);
    }
  }

  /**
   * Danh sách dịch vụ trả phí mua kèm lúc đặt thuê phòng dành cho Dashboard Lễ tân & Quản lý khách sạn (`/services`)
   */
  async listHotelPreBookedBundledServices(
    query: {
      hotelId?: string;
      phaseFilter?: string;
      search?: string;
    },
    actor: { id: string; role: string },
  ): Promise<BundledPaidServiceItemDto[]> {
    if (!this.hasRealSqlEngine()) return [];

    const whereParts: string[] = [
      `bss.quantity > 0`,
      `(bss.is_complimentary = 0 OR bss.total_amount > 0 OR bss.unit_price > 0)`,
    ];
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
        `b.hotel_id IN (SELECT hs.hotel_id FROM hotel_staff hs WHERE hs.staff_user_id = ? AND hs.status = 'ACTIVE')`,
      );
      params.push(actor.id);
    }

    if (query.hotelId) {
      whereParts.push(`b.hotel_id = ?`);
      params.push(query.hotelId);
    }

    if (query.search?.trim()) {
      const s = `%${query.search.trim()}%`;
      whereParts.push(
        `(b.booking_code LIKE ? OR bss.service_name LIKE ? OR b.contact_name LIKE ? OR u.full_name LIKE ?)`,
      );
      params.push(s, s, s, s);
    }

    const bookingRows = await this.dataSource
      .query(
        `SELECT DISTINCT
           b.id AS id,
           b.booking_code AS bookingCode,
           b.hotel_id AS hotelId,
           h.name AS hotelName,
           COALESCE(u.full_name, b.contact_name) AS customerName,
           COALESCE(u.email, b.contact_email) AS customerEmail,
           b.handled_by AS handledBy,
           st.full_name AS handledByName,
           b.status AS status,
           b.check_in_at AS checkInAt,
           b.actual_check_in_at AS actualCheckInAt,
           (SELECT pt.status FROM payment_transactions pt WHERE pt.booking_id = b.id ORDER BY pt.attempt_no DESC LIMIT 1) AS paymentStatus,
           (SELECT GROUP_CONCAT(CONCAT(r.name, ' (x', br.quantity, ')') SEPARATOR ', ')
            FROM booking_rooms br LEFT JOIN rooms r ON r.id = br.room_id WHERE br.booking_id = b.id) AS roomSummaryLabel
         FROM booking_service_snapshots bss
         INNER JOIN bookings b ON b.id = bss.booking_id
         LEFT JOIN hotels h ON h.id = b.hotel_id
         LEFT JOIN users u ON u.id = b.user_id
         LEFT JOIN users st ON st.id = b.handled_by
         WHERE ${whereParts.join(' AND ')}
         ORDER BY
           CASE
             WHEN b.status = 'CHECKED_IN' THEN 0
             WHEN b.status IN ('CONFIRMED', 'PENDING') THEN 1
             ELSE 2
           END ASC,
           b.id DESC
         LIMIT 150`,
        params,
      )
      .catch(() => []);

    if (!Array.isArray(bookingRows) || bookingRows.length === 0) return [];

    // Nạp số phòng đã gán cho các đơn đang CHECKED_IN
    const bIds = bookingRows.map((r) => String(r.id));
    const ph = bIds.map(() => '?').join(',');
    const ticketRows = await this.dataSource
      .query(
        `SELECT booking_id AS bookingId, allocated_room_number AS allocatedRoomNumber
         FROM booking_order_tickets
         WHERE booking_id IN (${ph}) AND allocated_room_number IS NOT NULL`,
        bIds,
      )
      .catch(() => []);
    const ticketsByBooking = new Map<
      string,
      Array<{ allocatedRoomNumber?: string | null }>
    >();
    if (Array.isArray(ticketRows)) {
      for (const tr of ticketRows) {
        const k = String(tr.bookingId);
        if (!ticketsByBooking.has(k)) ticketsByBooking.set(k, []);
        ticketsByBooking.get(k)!.push({
          allocatedRoomNumber: tr.allocatedRoomNumber,
        });
      }
    }

    const enrichedRows = bookingRows.map((r) => ({
      ...r,
      orderTickets: ticketsByBooking.get(String(r.id)) || [],
    }));

    const byBooking =
      await this.buildBundledPaidServicesMapForBookings(enrichedRows);

    const flatList: BundledPaidServiceItemDto[] = [];
    for (const r of enrichedRows) {
      const items = byBooking.get(String(r.id)) || [];
      for (const item of items) {
        if (
          query.phaseFilter &&
          query.phaseFilter !== 'ALL' &&
          item.fulfillmentPhase !== query.phaseFilter &&
          item.fulfillmentStatus !== query.phaseFilter
        ) {
          continue;
        }
        flatList.push(item);
      }
    }

    // Ưu tiên đơn ĐÃ CHECK-IN chờ lễ tân hỏi khách lên đầu tiên
    return flatList.sort((a, b) => {
      const rank = (x: BundledPaidServiceItemDto) =>
        x.fulfillmentPhase === 'CHECKED_IN_AWAITING_GUEST_READY'
          ? 0
          : x.fulfillmentPhase === 'READY_TO_SERVE'
            ? 1
            : x.fulfillmentPhase === 'PAID_AWAITING_CHECKIN'
              ? 2
              : 3;
      return rank(a) - rank(b);
    });
  }
}
