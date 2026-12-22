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
import { BookingOrderTicket } from '../../bookings/entities/booking-order-ticket.entity';
import { BookingStatusLog } from '../../bookings/entities/booking-status-log.entity';
import {
  PaymentTransaction,
  PaymentTransactionStatus,
} from '../../payments/entities/payment-transaction.entity';
import { User } from '../../users/entities/user.entity';
import { InventoryService } from '../../inventory/inventory.service';
import { OutboxService } from '../../outbox/outbox.service';
import { BookingAccessService } from '../../bookings/services/booking-access.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { CreateCancellationRequestDto } from '../dto/create-cancellation-request.dto';
import { ReviewCancellationRequestDto } from '../dto/review-cancellation-request.dto';
import { runWithDeadlockRetry } from '../../common/database/transaction-retry.helper';
import {
  BenefitAccountStatus,
  BookingBenefitAccount,
} from '../../promotions/entities/booking-benefit-account.entity';
import {
  BenefitLedgerEntryType,
  BookingBenefitLedger,
} from '../../promotions/entities/booking-benefit-ledger.entity';
import { PromotionCampaign } from '../../promotions/entities/promotion-campaign.entity';
import {
  evaluatePaidBookingCancellationEligibility,
  evaluatePaidCancellationApprovalEligibility,
  PaidCancellationTicketSnapshot,
} from '../paid-cancellation-eligibility';
import {
  assertNoActiveBookingAmendment,
  cancelAllBookingOrderTicketsSafe,
  releaseBookingHoldAndPhysicalUnitsSafe,
  restoreInvoiceServicesAndQuotesSafe,
} from './cancellation-resource-release.helper';
import { UNPAID_ORDER_CANCELLABLE_STATUSES } from './unpaid-order-cancellation.service';
import { FolioAutoPostingService } from '../../folio/folio-auto-posting.service';

/**
 * LUỒNG 2 (ĐỘC LẬP HOÀN TOÀN): Xử lý yêu cầu hủy & hoàn tiền đơn đặt phòng ĐÃ THANH TOÁN (VNPay).
 * - Chỉ cho phép gửi yêu cầu hủy khi đơn đã thanh toán (PENDING / CONFIRMED), CHƯA làm thủ tục Check-in
 *   (kể cả Check-in sớm hay Check-in 1 vé trong đoàn), và còn TRÊN 2 TIẾNG trước giờ Check-in.
 * - CHẶN TUYỆT ĐỐI trong tất cả các tình huống:
 *   1) Gần sát giờ Check-in (chỉ còn <= 2 tiếng trước giờ Check-in)
 *   2) Hóa đơn đã thực hiện thủ tục Check-in (status CHECKED_IN, actualCheckInAt, hoặc có vé đã Check-in / chờ dọn 50p)
 *   3) Khách Check-in muộn (lateCheckInRecoveredAt) hoặc không chịu Check-in khi tới giờ (NO_SHOW / CLOSED_NO_SHOW / now >= checkInAt)
 *   4) Đang trong kỳ lưu trú (checkInAt <= now <= checkOutAt) hoặc đã hoàn tất lưu trú (COMPLETED)
 * - Quyền chấp nhận / từ chối hủy đơn: Chính nhân viên lễ tân đang phụ trách phục vụ hóa đơn đó (`booking.handledBy` / nhận ủy quyền ACTIVE),
 *   hoặc Quản lý khách sạn (MANAGER) / Admin. Nhân viên lễ tân khác không phụ trách hóa đơn bị chặn 403.
 */
@Injectable()
export class PaidBookingCancellationService {
  private readonly logger = new Logger(PaidBookingCancellationService.name);

  constructor(
    @InjectRepository(BookingCancellationRequest)
    private readonly requestRepo: Repository<BookingCancellationRequest>,
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(PaymentTransaction)
    private readonly paymentRepo: Repository<PaymentTransaction>,
    private readonly dataSource: DataSource,
    private readonly inventoryService: InventoryService,
    private readonly outboxService: OutboxService,
    private readonly bookingAccessService: BookingAccessService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    private readonly folioAutoPostingService?: FolioAutoPostingService,
  ) {}

  private async loadTicketSnapshotsSafe(
    runner: { getRepository?: (entity: unknown) => unknown },
    bookingId: string,
  ): Promise<PaidCancellationTicketSnapshot[]> {
    if (typeof runner?.getRepository !== 'function') return [];
    try {
      const repo = runner.getRepository(BookingOrderTicket) as {
        find?: (opts: unknown) => Promise<BookingOrderTicket[]>;
      };
      if (!repo || typeof repo.find !== 'function') return [];
      const rows = await repo.find({ where: { bookingId: String(bookingId) } });
      return Array.isArray(rows)
        ? rows.map((t) => ({
            ticketStatus: t.ticketStatus,
            checkedInAt: (t as unknown as { checkedInAt?: Date | null })
              .checkedInAt,
          }))
        : [];
    } catch {
      return [];
    }
  }

  async createPaidBookingCancellationRequest(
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
      !verifiedPaidTx &&
      UNPAID_ORDER_CANCELLABLE_STATUSES.includes(booking.status)
    ) {
      throw new BadRequestException(
        `Đơn đặt phòng #${booking.bookingCode || booking.id} chưa phát sinh thanh toán. Vui lòng sử dụng luồng hủy đơn chưa thanh toán.`,
      );
    }

    const now = new Date();
    const tickets = await this.loadTicketSnapshotsSafe(
      this.dataSource,
      booking.id,
    );
    const bookingMeta = booking as unknown as {
      actualCheckInAt?: Date | string | null;
      actualCheckOutAt?: Date | string | null;
      lateCheckInRecoveredAt?: Date | string | null;
      noShowAt?: Date | string | null;
      noShowClosedAt?: Date | string | null;
    };

    const eligibility = evaluatePaidBookingCancellationEligibility({
      status: booking.status,
      checkInAt: booking.checkInAt,
      checkOutAt: booking.checkOutAt,
      actualCheckInAt: bookingMeta.actualCheckInAt,
      actualCheckOutAt: bookingMeta.actualCheckOutAt,
      lateCheckInRecoveredAt: bookingMeta.lateCheckInRecoveredAt,
      noShowAt: bookingMeta.noShowAt,
      noShowClosedAt: bookingMeta.noShowClosedAt,
      tickets,
      now,
    });

    if (!eligibility.canCancel) {
      if (eligibility.blockCode === 'INVALID_PAID_STATUS') {
        throw new BadRequestException(eligibility.message || 'Không thể hủy đơn.');
      }
      throw new ConflictException(
        eligibility.message ||
          'Đơn đặt phòng không đủ điều kiện hủy theo quy định thời gian và trạng thái lưu trú.',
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
        'Đơn đặt phòng này đã có yêu cầu hủy đang chờ quản lý xét duyệt hoàn tiền.',
      );
    }

    await assertNoActiveBookingAmendment(this.dataSource, booking.id);

    const requesterType =
      user.role === 'ADMIN'
        ? CancellationRequesterType.ADMIN
        : user.role === 'EMPLOYEE'
          ? CancellationRequesterType.STAFF
          : CancellationRequesterType.CUSTOMER;

    const computedRefundAmount = verifiedPaidTx
      ? Math.max(
          0,
          Number(verifiedPaidTx.amount || 0) -
            Number(verifiedPaidTx.refundAmount || 0),
        ).toFixed(2)
      : booking.estimatedTotal;

    const request = this.requestRepo.create({
      bookingId: booking.id,
      requestedBy: user.id,
      requesterType,
      reason: dto.reason.trim(),
      status: CancellationRequestStatus.PENDING,
      refundAmount: computedRefundAmount,
    });

    const savedRequest = await this.requestRepo.save(request);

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
              note: `[CHỜ DUYỆT HỦY & HOÀN TIỀN] Yêu cầu hủy đơn đã thanh toán hợp lệ (> 2 tiếng trước Check-in) — Lý do: ${dto.reason.trim()}`,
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
        note: `Yêu cầu hủy & hoàn tiền mới cho đơn #${booking.bookingCode}`,
      });
    } catch {}

    this.logger.log(
      `[PaidCancellation] User ${user.id} đã tạo yêu cầu hủy & hoàn tiền #${savedRequest.id} cho booking ${booking.id}`,
    );

    return {
      message:
        'Gửi yêu cầu hủy đơn và hoàn tiền thành công. Yêu cầu đã được chuyển tới nhân viên lễ tân phụ trách hóa đơn và Ban quản lý khách sạn để xác nhận.',
      data: savedRequest,
    };
  }

  async reviewPaidBookingCancellationRequest(
    requestId: string,
    dto: ReviewCancellationRequestDto,
    user: User,
  ) {
    const request = await this.requestRepo.findOne({
      where: { id: requestId },
    });

    if (!request) {
      throw new NotFoundException('Không tìm thấy yêu cầu hủy.');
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

    // Chính nhân viên lễ tân đang phụ trách phục vụ hóa đơn (hoặc người nhận ủy quyền ACTIVE) + Quản lý khách sạn (MANAGER) + ADMIN được quyền chấp nhận/từ chối hủy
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
                note: `[TỪ CHỐI YÊU CẦU HỦY ĐƠN] Lễ tân phụ trách / Quản lý từ chối hủy đơn đã thanh toán${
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
        message: 'Đã từ chối yêu cầu hủy đơn đặt phòng.',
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

        const now = new Date();
        const tickets = await this.loadTicketSnapshotsSafe(manager, booking.id);
        const lockedMeta = booking as unknown as {
          actualCheckInAt?: Date | string | null;
          actualCheckOutAt?: Date | string | null;
          lateCheckInRecoveredAt?: Date | string | null;
          noShowAt?: Date | string | null;
          noShowClosedAt?: Date | string | null;
        };

        const approvalEligibility = evaluatePaidCancellationApprovalEligibility({
          status: booking.status,
          checkInAt: booking.checkInAt,
          checkOutAt: booking.checkOutAt,
          actualCheckInAt: lockedMeta.actualCheckInAt,
          actualCheckOutAt: lockedMeta.actualCheckOutAt,
          lateCheckInRecoveredAt: lockedMeta.lateCheckInRecoveredAt,
          noShowAt: lockedMeta.noShowAt,
          noShowClosedAt: lockedMeta.noShowClosedAt,
          tickets,
          requestCreatedAt: request.createdAt,
          now,
        });

        if (!approvalEligibility.canCancel) {
          throw new ConflictException(
            approvalEligibility.message ||
              `Đơn đặt phòng đang ở trạng thái "${booking.status}" hoặc đã vào kỳ lưu trú nên không thể duyệt hủy.`,
          );
        }

        await assertNoActiveBookingAmendment(manager, booking.id);

        const payment = await paymentRepo.findOne({
          where: {
            bookingId: booking.id,
            status: PaymentTransactionStatus.PAID,
          },
          order: { attemptNo: 'DESC' },
        });

        cancelledAtForRealtime = now;
        const oldStatus = booking.status;
        oldStatusForRealtime = oldStatus;

        // 1. Cập nhật hóa đơn -> CANCELLED
        booking.status = BookingStatus.CANCELLED;
        booking.cancelledAt = now;
        await bookingRepo.save(booking);

        // 2. Hủy toàn bộ vé VE001..VE00N
        await cancelAllBookingOrderTicketsSafe(manager, booking.id);

        // 3. Giải phóng giữ chỗ & phân buồng vật lý về vị trí trống
        const releaseNote = `Paid booking cancellation approved: ${
          dto.reviewNote || 'Confirmed by Assigned Receptionist / Hotel Manager'
        }`;
        releasedRoomIdsForRealtime =
          await releaseBookingHoldAndPhysicalUnitsSafe(
            manager,
            this.inventoryService,
            booking.id,
            releaseNote,
            now,
          );

        // 4. Hoàn trả nguyên vẹn dịch vụ đi kèm, khuyến mãi & voucher
        await restoreInvoiceServicesAndQuotesSafe(
          manager,
          booking,
          Boolean(payment),
        );

        // 5. Thu hồi tài khoản quyền lợi sau thanh toán (BookingBenefitAccount)
        const paidAmt = payment ? Number(payment.amount || 0) : 0;
        const priorRefundedAmt = payment ? Number(payment.refundAmount || 0) : 0;
        const netRefundableAmt = payment
          ? Math.max(0, paidAmt - priorRefundedAmt)
          : 0;

        if (typeof manager.getRepository === 'function') {
          const accRepo = manager.getRepository(BookingBenefitAccount);
          const ledgerRepo = manager.getRepository(BookingBenefitLedger);
          const campRepo = manager.getRepository(PromotionCampaign);

          if (accRepo && typeof accRepo.find === 'function') {
            const openAccounts = await accRepo.find({
              where: { bookingId: String(booking.id) },
              lock: { mode: 'pessimistic_write' },
            });
            for (const acc of openAccounts) {
              if (
                ![
                  BenefitAccountStatus.APPROVED,
                  BenefitAccountStatus.PENDING_REVIEW,
                ].includes(acc.status)
              ) {
                continue;
              }
              const revokeAmt = Math.max(
                0,
                Math.round(Number(acc.availableAmount || 0)),
              );
              const revokeQuota = Math.max(
                0,
                Math.round(Number(acc.availableQuota || 0)),
              );
              const revKey = `revoke:cancel_booking:${booking.id}:acc:${acc.id}`;

              acc.reversedAmount = Number(acc.reversedAmount || 0) + revokeAmt;
              acc.availableAmount = 0;
              acc.availableQuota = 0;
              acc.status = BenefitAccountStatus.CANCELLED;
              acc.version = Number(acc.version || 1) + 1;
              await accRepo.save(acc);

              if (
                (revokeAmt > 0 || revokeQuota > 0) &&
                ledgerRepo &&
                typeof ledgerRepo.save === 'function'
              ) {
                const existingRev =
                  typeof ledgerRepo.findOne === 'function'
                    ? await ledgerRepo.findOne({
                        where: { idempotencyKey: revKey },
                      })
                    : null;
                if (!existingRev) {
                  await ledgerRepo.save(
                    ledgerRepo.create({
                      accountId: acc.id,
                      bookingId: String(booking.id),
                      hotelId: String(acc.hotelId || booking.hotelId),
                      campaignId: acc.campaignId,
                      entryType: BenefitLedgerEntryType.BENEFIT_REVOCATION,
                      amountDelta: -revokeAmt,
                      balanceAfter: 0,
                      quotaDelta: -revokeQuota,
                      quotaAfter: 0,
                      performedBy: String(user.id),
                      idempotencyKey: revKey,
                      reason: `Thu hồi quyền lợi chưa sử dụng do hủy đơn đặt phòng #${booking.bookingCode || booking.id}`,
                    }),
                  );
                }
              }

              if (
                acc.campaignId &&
                revokeAmt > 0 &&
                campRepo &&
                typeof campRepo.findOne === 'function'
              ) {
                const lockedCamp = await campRepo.findOne({
                  where: { id: acc.campaignId },
                  lock: { mode: 'pessimistic_write' },
                });
                if (lockedCamp) {
                  if (Number(lockedCamp.budgetReserved || 0) >= revokeAmt) {
                    lockedCamp.budgetReserved = Math.max(
                      0,
                      Number(lockedCamp.budgetReserved || 0) - revokeAmt,
                    );
                  } else {
                    lockedCamp.budgetReversed =
                      Number(lockedCamp.budgetReversed || 0) + revokeAmt;
                  }
                  await campRepo.save(lockedCamp);
                }
              }
            }
          }
        }

        if (payment && netRefundableAmt > 0) {
          payment.status = PaymentTransactionStatus.REFUND_PENDING;
          await paymentRepo.save(payment);

          if (this.folioAutoPostingService) {
            await this.folioAutoPostingService.recordGatewayCancellationRefundSafe(
              {
                bookingId: String(booking.id),
                hotelId: String(booking.hotelId),
                sourceType: 'BOOKING_CANCELLATION',
                sourceId: String(request.id),
                refundGatewayVnd: netRefundableAmt,
                description: `Hủy đơn đặt phòng #${booking.bookingCode}`,
                actorId: String(user.id),
              },
              manager,
            );
          }
        }

        // 6. Cập nhật CancellationRequest -> APPROVED
        request.status = CancellationRequestStatus.APPROVED;
        request.reviewedBy = user.id;
        request.reviewedAt = now;
        request.reviewNote = dto.reviewNote || null;
        request.refundAmount = netRefundableAmt.toFixed(2);
        await reqRepo.save(request);

        // 7. Ghi nhật ký trạng thái đối chiếu
        await manager.getRepository(BookingStatusLog).save(
          manager.getRepository(BookingStatusLog).create({
            bookingId: booking.id,
            oldStatus,
            newStatus: BookingStatus.CANCELLED,
            changedBy: user.id,
            note: `Hủy đơn đã thanh toán và chấp thuận hoàn tiền (${netRefundableAmt.toLocaleString('vi-VN')}đ) — Đã trả phòng trống & hoàn trả dịch vụ${
              dto.reviewNote ? `: ${dto.reviewNote}` : ''
            }`,
          }),
        );

        // 8. Ghi Outbox event hoàn tiền VNPay
        if (payment && netRefundableAmt > 0) {
          await this.outboxService.addEvent(
            manager,
            'refund.process',
            'BookingCancellationRequest',
            request.id,
            {
              bookingId: booking.id,
              paymentId: payment.id,
              txnRef: payment.txnRef,
              amount: netRefundableAmt.toFixed(2),
              transactionNo: payment.vnpTransactionNo,
              transactionDate: payment.payDate || payment.paidAt || now,
              requestId: request.id,
              reason: `Customer cancellation approved: ${dto.reviewNote || ''}`,
            },
          );
        }

        return {
          message:
            'Đã chấp thuận yêu cầu hủy, trả phòng & dịch vụ về trống. Lệnh hoàn tiền VNPay đã được đưa vào hàng đợi xử lý.',
          data: {
            request,
            booking,
            payment,
          },
        };
      },
      { contextName: 'PaidBookingCancellationService.reviewRequest' },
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

    return txResult;
  }
}
