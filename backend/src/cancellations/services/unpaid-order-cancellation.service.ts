import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import {
  BookingCancellationRequest,
  CancellationRequestStatus,
  CancellationRequesterType,
} from '../entities/booking-cancellation-request.entity';
import { Booking, BookingStatus } from '../../bookings/entities/booking.entity';
import { BookingRoom } from '../../bookings/entities/booking-room.entity';
import { BookingStatusLog } from '../../bookings/entities/booking-status-log.entity';
import { Room } from '../../rooms/entities/room.entity';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../../payments/entities/payment-transaction.entity';
import { User } from '../../users/entities/user.entity';
import { InventoryService } from '../../inventory/inventory.service';
import { ReliableEmailNotificationService } from '../../mail/reliable-email-notification.service';
import { BookingAccessService } from '../../bookings/services/booking-access.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { CreateCancellationRequestDto } from '../dto/create-cancellation-request.dto';
import { ReviewCancellationRequestDto } from '../dto/review-cancellation-request.dto';
import { runWithDeadlockRetry } from '../../common/database/transaction-retry.helper';
import {
  assertNoActiveBookingAmendment,
  cancelAllBookingOrderTicketsSafe,
  releaseBookingHoldAndPhysicalUnitsSafe,
  restoreInvoiceServicesAndQuotesSafe,
} from './cancellation-resource-release.helper';

export const UNPAID_ORDER_CANCELLABLE_STATUSES: BookingStatus[] = [
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.PAYMENT_FAILED,
  BookingStatus.PAYMENT_EXPIRED,
];

/**
 * LUỒNG 1 (ĐỘC LẬP HOÀN TOÀN): Xử lý hủy đơn đặt phòng CHƯA THANH TOÁN (0 ₫).
 * - Chỉ áp dụng cho 3 tình huống đơn chưa thu tiền:
 *   1) Đơn vừa tạo nhưng chưa kịp thanh toán (PAYMENT_PENDING)
 *   2) Khách mới gửi đơn sang cổng thanh toán nhưng chưa thanh toán / thoát cổng (PAYMENT_PENDING / PAYMENT_FAILED)
 *   3) Đơn chưa thanh toán đã hết hạn (PAYMENT_EXPIRED)
 * - Nhân viên Lễ tân thuộc khách sạn (hoặc Quản lý / Admin) xác nhận cho hủy -> trả ngay phòng về trống,
 *   trả nguyên dịch vụ đi kèm, chốt hóa đơn sang Đã hủy bỏ (CANCELLED).
 * - Tuyệt đối không dùng chung hàm xử lý với đơn đã thanh toán / hoàn tiền VNPay.
 */
@Injectable()
export class UnpaidOrderCancellationService {
  private readonly logger = new Logger(UnpaidOrderCancellationService.name);

  constructor(
    @InjectRepository(BookingCancellationRequest)
    private readonly requestRepo: Repository<BookingCancellationRequest>,
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(PaymentTransaction)
    private readonly paymentRepo: Repository<PaymentTransaction>,
    private readonly dataSource: DataSource,
    private readonly inventoryService: InventoryService,
    private readonly bookingAccessService: BookingAccessService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    private readonly reliableEmailService?: ReliableEmailNotificationService,
  ) {}

  async createUnpaidOrderCancellationRequest(
    dto: CreateCancellationRequestDto,
    user: User,
  ) {
    const booking = await this.bookingRepo.findOne({
      where: { id: dto.bookingId },
    });

    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    }

    await this.bookingAccessService.assertCanView(booking, user);

    if (
      booking.status === BookingStatus.CANCELLED ||
      booking.status === BookingStatus.REJECTED
    ) {
      throw new ConflictException(
        'Đơn đặt phòng này đã ở trạng thái hủy bỏ hoặc từ chối trước đó.',
      );
    }

    const verifiedPaidTx =
      typeof this.paymentRepo?.findOne === 'function'
        ? await this.paymentRepo.findOne({
            where: {
              bookingId: booking.id,
              status: In([
                PaymentTransactionStatus.PAID,
                PaymentTransactionStatus.PAID_REQUIRES_REVIEW,
                PaymentTransactionStatus.REFUND_PENDING,
                PaymentTransactionStatus.REFUNDED,
              ]),
            },
            order: { attemptNo: 'DESC' },
          })
        : null;

    if (
      verifiedPaidTx ||
      !UNPAID_ORDER_CANCELLABLE_STATUSES.includes(booking.status)
    ) {
      throw new BadRequestException(
        `Đơn đặt phòng #${booking.bookingCode || booking.id} (trạng thái "${booking.status}") không thuộc diện đơn chưa thanh toán. Vui lòng sử dụng luồng xử lý riêng dành cho đơn đã thanh toán.`,
      );
    }

    if (dto.ticketIds) {
      throw new BadRequestException(
        'Đơn chưa thanh toán chỉ có thể hủy cả đơn. Hủy riêng từng vé chỉ áp dụng cho đơn đã thanh toán.',
      );
    }

    if (
      Boolean(
        (booking as unknown as { actualCheckInAt?: Date | null })
          .actualCheckInAt,
      )
    ) {
      throw new ConflictException(
        'Hóa đơn này đã ghi nhận thủ tục Check-in nên không thể hủy theo diện đơn chưa thanh toán.',
      );
    }

    const existingPending = await this.requestRepo.findOne({
      where: {
        bookingId: booking.id,
        status: CancellationRequestStatus.PENDING,
      },
    });

    if (existingPending) {
      throw new ConflictException(
        'Đơn đặt phòng này đã gửi yêu cầu hủy và đang chờ nhân viên lễ tân xác nhận.',
      );
    }

    await assertNoActiveBookingAmendment(this.dataSource, booking.id);

    // Nếu đơn nháp chưa có handledBy nhưng khách hàng này đã có nhân viên lễ tân phục vụ trước đó đang ACTIVE tại khách sạn này -> gắn về đúng lễ tân đó tiếp nhận hủy
    if (!booking.handledBy && typeof this.dataSource?.query === 'function') {
      try {
        const prevRows = await this.dataSource.query(
          `SELECT b_prev.handled_by AS prevStaffId
           FROM bookings b_prev
           INNER JOIN hotel_staff hs
             ON hs.hotel_id = b_prev.hotel_id
            AND hs.staff_user_id = b_prev.handled_by
            AND hs.status = 'ACTIVE'
           INNER JOIN users u
             ON u.id = b_prev.handled_by
            AND u.status = 'ACTIVE'
            AND u.deleted_at IS NULL
           WHERE b_prev.user_id = ?
             AND b_prev.hotel_id = ?
             AND b_prev.handled_by IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM staff_availability_blocks sab
               WHERE sab.hotel_id = b_prev.hotel_id
                 AND sab.staff_user_id = b_prev.handled_by
                 AND sab.active = 1
                 AND sab.start_at <= NOW()
                 AND sab.end_at > NOW()
             )
           ORDER BY b_prev.id DESC
           LIMIT 1`,
          [booking.userId, booking.hotelId],
        );
        if (
          Array.isArray(prevRows) &&
          prevRows.length > 0 &&
          prevRows[0]?.prevStaffId &&
          typeof this.bookingRepo?.save === 'function'
        ) {
          booking.handledBy = String(prevRows[0].prevStaffId);
          await this.bookingRepo.save(booking);
        }
      } catch {}
    }

    const requesterType =
      user.role === 'ADMIN'
        ? CancellationRequesterType.ADMIN
        : user.role === 'EMPLOYEE'
          ? CancellationRequesterType.STAFF
          : CancellationRequesterType.CUSTOMER;

    const request = this.requestRepo.create({
      bookingId: booking.id,
      requestedBy: user.id,
      requesterType,
      reason: dto.reason.trim(),
      status: CancellationRequestStatus.PENDING,
      refundAmount: '0.00',
    });

    const savedRequest = await this.requestRepo.save(request);
    const now = new Date();

    if (typeof this.dataSource?.getRepository === 'function') {
      try {
        const logRepo = this.dataSource.getRepository(BookingStatusLog);
        if (
          logRepo &&
          typeof logRepo.save === 'function' &&
          typeof logRepo.create === 'function'
        ) {
          await logRepo.save(
            logRepo.create({
              bookingId: booking.id,
              oldStatus: booking.status,
              newStatus: booking.status,
              changedBy: user.id,
              note: `[CHỜ XÁC NHẬN HỦY] Khách hàng yêu cầu hủy đơn chưa thanh toán — Chờ nhân viên lễ tân xác nhận (Lý do: ${dto.reason.trim()})`,
            }),
          );
        }
      } catch {}
    }

    try {
      this.realtimeGateway?.emitBookingStatusChanged({
        id: booking.id,
        bookingCode: booking.bookingCode,
        hotelId: booking.hotelId,
        userId: booking.userId,
        oldStatus: booking.status,
        newStatus: booking.status,
        changedAt: now.toISOString(),
        note: `Khách hàng vừa gửi yêu cầu hủy đơn chưa thanh toán #${booking.bookingCode} — Chờ lễ tân xác nhận`,
      });
    } catch {}

    this.logger.log(
      `[UnpaidCancellation] User ${user.id} đã tạo yêu cầu hủy đơn chưa thanh toán #${savedRequest.id} cho booking ${booking.id}`,
    );

    return {
      message:
        'Đã gửi yêu cầu hủy đơn hàng. Đơn của bạn đã chuyển sang trạng thái Chờ nhân viên lễ tân xác nhận hủy.',
      data: savedRequest,
    };
  }

  async reviewUnpaidOrderCancellationRequest(
    requestId: string,
    dto: ReviewCancellationRequestDto,
    user: User,
  ) {
    const request = await this.requestRepo.findOne({
      where: { id: requestId },
    });

    if (!request) {
      throw new NotFoundException('Không tìm thấy yêu cầu hủy đơn.');
    }

    if (request.status !== CancellationRequestStatus.PENDING) {
      throw new BadRequestException(
        `Yêu cầu hủy này đã được xử lý trước đó với kết quả "${request.status}".`,
      );
    }

    const booking = await this.bookingRepo.findOne({
      where: { id: request.bookingId },
    });

    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng liên quan.');
    }

    const existingPaidTx =
      typeof this.paymentRepo?.findOne === 'function'
        ? await this.paymentRepo.findOne({
            where: {
              bookingId: booking.id,
              status: In([
                PaymentTransactionStatus.PAID,
                PaymentTransactionStatus.PAID_REQUIRES_REVIEW,
                PaymentTransactionStatus.REFUND_PENDING,
                PaymentTransactionStatus.REFUNDED,
              ]),
            },
            order: { attemptNo: 'DESC' },
          })
        : null;

    if (
      existingPaidTx ||
      !UNPAID_ORDER_CANCELLABLE_STATUSES.includes(booking.status)
    ) {
      throw new ConflictException(
        `Đơn đặt phòng #${booking.bookingCode || booking.id} đã phát sinh thanh toán hoặc đã chuyển sang trạng thái "${booking.status}", không thể xét duyệt bằng luồng đơn chưa thanh toán.`,
      );
    }

    await this.bookingAccessService.assertCanReviewAssignedBookingCancellation(
      booking,
      user,
      this.dataSource,
    );

    if (dto.action === 'REJECT') {
      const rejectNow = new Date();
      request.status = CancellationRequestStatus.REJECTED;
      request.reviewedBy = user.id;
      request.reviewedAt = rejectNow;
      request.reviewNote = dto.reviewNote || null;
      await this.requestRepo.save(request);

      if (typeof this.dataSource?.getRepository === 'function') {
        try {
          const logRepo = this.dataSource.getRepository(BookingStatusLog);
          if (
            logRepo &&
            typeof logRepo.save === 'function' &&
            typeof logRepo.create === 'function'
          ) {
            await logRepo.save(
              logRepo.create({
                bookingId: booking.id,
                oldStatus: booking.status,
                newStatus: booking.status,
                changedBy: user.id,
                note: `[TỪ CHỐI HỦY ĐƠN CHƯA THANH TOÁN] Nhân viên lễ tân không chấp thuận hủy đơn${
                  dto.reviewNote ? `: ${dto.reviewNote.trim()}` : ''
                }`,
              }),
            );
          }
        } catch {}
      }

      try {
        this.realtimeGateway?.emitBookingStatusChanged({
          id: booking.id,
          bookingCode: booking.bookingCode,
          hotelId: booking.hotelId,
          userId: booking.userId,
          oldStatus: booking.status,
          newStatus: booking.status,
          changedAt: rejectNow.toISOString(),
          note: dto.reviewNote
            ? `Từ chối yêu cầu hủy đơn: ${dto.reviewNote}`
            : 'Từ chối yêu cầu hủy đơn đặt phòng',
        });
      } catch {}

      return {
        message: 'Đã từ chối yêu cầu hủy đơn đặt phòng chưa thanh toán.',
        data: request,
      };
    }

    let releasedRoomIdsForRealtime: string[] = [];
    let oldStatusForRealtime: string = booking.status;
    let cancelledAtForRealtime = new Date();

    const txResult = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const paymentRepo = manager.getRepository(PaymentTransaction);
        const reqRepo = manager.getRepository(BookingCancellationRequest);

        const lockedBooking = await bookingRepo.findOne({
          where: { id: booking.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (lockedBooking) {
          Object.assign(booking, lockedBooking);
        }

        await this.bookingAccessService.assertCanReviewAssignedBookingCancellation(
          booking,
          user,
          manager,
        );

        const lateArrivedPaidTx =
          typeof paymentRepo?.findOne === 'function'
            ? await paymentRepo.findOne({
                where: {
                  bookingId: booking.id,
                  status: PaymentTransactionStatus.PAID,
                },
                order: { attemptNo: 'DESC' },
              })
            : null;

        if (
          lateArrivedPaidTx ||
          !UNPAID_ORDER_CANCELLABLE_STATUSES.includes(booking.status)
        ) {
          throw new ConflictException(
            `Đơn đặt phòng #${booking.bookingCode || booking.id} vừa ghi nhận thanh toán hoặc chuyển trạng thái sang "${booking.status}", không thể hủy theo diện đơn chưa thanh toán.`,
          );
        }

        await assertNoActiveBookingAmendment(manager, booking.id);

        const now = new Date();
        cancelledAtForRealtime = now;
        const oldStatus = booking.status;
        oldStatusForRealtime = oldStatus;

        // 1. Chốt hóa đơn -> CANCELLED (Đã hủy bỏ), ghi nhận lễ tân xử lý nếu đơn nháp chưa gán trước đó
        if (!booking.handledBy && user.role === 'EMPLOYEE') {
          booking.handledBy = user.id;
        }
        booking.status = BookingStatus.CANCELLED;
        booking.cancelledAt = now;
        await bookingRepo.save(booking);

        // 2. Chuyển toàn bộ vé VE001..VE00N sang CANCELLED
        await cancelAllBookingOrderTicketsSafe(manager, booking.id);

        // 3. Giải phóng ngay phòng giữ chỗ & phân buồng vật lý về vị trí trống
        const releaseNote = `Unpaid order cancellation confirmed: ${
          dto.reviewNote || 'Confirmed by Hotel Receptionist'
        }`;
        releasedRoomIdsForRealtime =
          await releaseBookingHoldAndPhysicalUnitsSafe(
            manager,
            this.inventoryService,
            booking.id,
            releaseNote,
            now,
          );

        // 4. Đóng mọi phiên giao dịch PENDING đang mở của đơn chưa thanh toán
        if (typeof paymentRepo?.find === 'function') {
          const pendingPayments = await paymentRepo.find({
            where: {
              bookingId: booking.id,
              status: PaymentTransactionStatus.PENDING,
            },
          });
          for (const pendingTx of pendingPayments || []) {
            pendingTx.status = PaymentTransactionStatus.EXPIRED;
            pendingTx.expiredAt = now;
            await paymentRepo.save(pendingTx);
          }
        }

        // 5. Hoàn trả nguyên vẹn dịch vụ đi kèm, suất khuyến mãi và voucher
        await restoreInvoiceServicesAndQuotesSafe(manager, booking, false);

        // 6. Lưu kết quả xác nhận hủy đơn (0 ₫)
        request.status = CancellationRequestStatus.APPROVED;
        request.reviewedBy = user.id;
        request.reviewedAt = now;
        request.reviewNote = dto.reviewNote || null;
        request.refundAmount = '0.00';
        await reqRepo.save(request);

        // 7. Ghi log đối chiếu minh bạch cho Khách hàng, Lễ tân & Quản lý khách sạn
        const auditLogNote = `[XÁC NHẬN HỦY ĐƠN CHƯA THANH TOÁN] Nhân viên lễ tân / quản lý xác nhận hủy đơn theo yêu cầu khách hàng — Đã trả phòng về vị trí trống & hoàn trả nguyên vẹn dịch vụ đi kèm${
          dto.reviewNote ? `: ${dto.reviewNote}` : ''
        }`;

        await manager.getRepository(BookingStatusLog).save(
          manager.getRepository(BookingStatusLog).create({
            bookingId: booking.id,
            oldStatus,
            newStatus: BookingStatus.CANCELLED,
            changedBy: user.id,
            note: auditLogNote,
          }),
        );

        return {
          message:
            'Đã xác nhận hủy đơn đặt phòng thành công! Phòng đã trả về vị trí trống, dịch vụ đi kèm đã được hoàn trả nguyên vẹn và hóa đơn chuyển sang Đã hủy bỏ.',
          data: {
            request,
            booking,
            payment: null,
          },
        };
      },
      { contextName: 'UnpaidOrderCancellationService.reviewRequest' },
    );

    try {
      this.realtimeGateway?.emitBookingStatusChanged({
        id: booking.id,
        bookingCode: booking.bookingCode,
        hotelId: booking.hotelId,
        userId: booking.userId,
        oldStatus: oldStatusForRealtime,
        newStatus: BookingStatus.CANCELLED,
        changedAt: cancelledAtForRealtime.toISOString(),
        note: txResult.message,
      });

      if (booking.hotelId) {
        for (const roomId of releasedRoomIdsForRealtime) {
          this.realtimeGateway?.emitInventoryUpdated({
            roomId: String(roomId),
            hotelId: String(booking.hotelId),
          });
        }
        this.realtimeGateway?.emitInventoryUpdated({
          roomId: 'ALL',
          hotelId: String(booking.hotelId),
        });
      }
    } catch {}

    // Gửi Gmail thông báo hủy đơn đặt phòng chưa thanh toán thành công (lưu sổ trạng thái chống rớt mạng & chống gửi trùng)
    if (this.reliableEmailService) {
      await this.dispatchUnpaidCancellationSuccessEmailSafe(
        booking,
        request,
        cancelledAtForRealtime,
      );
    }

    return txResult;
  }

  private async dispatchUnpaidCancellationSuccessEmailSafe(
    booking: Booking,
    request: BookingCancellationRequest,
    cancelledAt: Date,
  ): Promise<void> {
    if (!this.reliableEmailService) return;
    try {
      let recipientEmail: string | null = booking.contactEmail || null;
      let hotelName: string | undefined;
      let roomSummary: string | undefined;

      if (typeof this.dataSource?.query === 'function') {
        const uRows = (await this.dataSource
          .query(`SELECT email FROM users WHERE id = ? LIMIT 1`, [
            booking.userId,
          ])
          .catch(() => [])) as Array<{ email?: string }>;
        if (uRows?.[0]?.email) recipientEmail = uRows[0].email;

        const hRows = (await this.dataSource
          .query(`SELECT name FROM hotels WHERE id = ? LIMIT 1`, [
            booking.hotelId,
          ])
          .catch(() => [])) as Array<{ name?: string }>;
        if (hRows?.[0]?.name) hotelName = hRows[0].name;
      }

      if (typeof this.dataSource?.getRepository === 'function') {
        try {
          const brRepo = this.dataSource.getRepository(BookingRoom);
          const roomRepo = this.dataSource.getRepository(Room);
          if (brRepo && typeof brRepo.find === 'function') {
            const bRooms = await brRepo.find({
              where: { bookingId: String(booking.id) },
            });
            if (Array.isArray(bRooms) && bRooms.length > 0) {
              const roomIds = [...new Set(bRooms.map((r) => String(r.roomId)))];
              const rooms =
                roomRepo && typeof roomRepo.find === 'function'
                  ? await roomRepo
                      .find({ where: { id: In(roomIds) } })
                      .catch(() => [])
                  : [];
              const nameMap = new Map(
                (rooms || []).map((rm) => [String(rm.id), rm.name]),
              );
              roomSummary = bRooms
                .map(
                  (br) =>
                    `${nameMap.get(String(br.roomId)) || `Hạng phòng #${br.roomId}`} (×${br.quantity})`,
                )
                .join(', ');
            }
          }
        } catch {}
      }

      await this.reliableEmailService.enqueueOrSendOnce({
        dispatchKey: `BOOKING_CANCELLED_UNPAID:booking:${booking.id}:req:${request.id}`,
        notificationKind: 'BOOKING_CANCELLED_UNPAID',
        recipientEmail,
        bookingId: String(booking.id),
        referenceCode: booking.bookingCode,
        payload: {
          bookingCode: booking.bookingCode,
          contactName: booking.contactName || 'Quý khách',
          hotelName,
          roomSummary,
          checkInAt: booking.checkInAt,
          checkOutAt: booking.checkOutAt,
          cancelReason: request.reason || undefined,
          cancelledAt: cancelledAt.toISOString(),
        },
      });
    } catch (err: any) {
      this.logger.warn(
        `[UnpaidCancellation] Lỗi ghi nhận thông báo Gmail hủy đơn #${booking.bookingCode}: ${err?.message}`,
      );
    }
  }
}
