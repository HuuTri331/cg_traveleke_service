import { ConflictException } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { Booking } from '../../bookings/entities/booking.entity';
import {
  BookingOrderTicket,
  OrderTicketStatus,
} from '../../bookings/entities/booking-order-ticket.entity';
import { BookingRoom } from '../../bookings/entities/booking-room.entity';
import { Room } from '../../rooms/entities/room.entity';
import {
  RoomUnitAllocation,
  RoomUnitAllocationStatus,
} from '../../room-units/entities/room-unit-allocation.entity';
import {
  RoomUnitStaySlot,
  RoomUnitStaySlotStatus,
} from '../../room-units/entities/room-unit-stay-slot.entity';
import {
  RoomUnit,
  RoomUnitHousekeepingState,
  RoomUnitOperationalStatus,
} from '../../room-units/entities/room-unit.entity';
import { BookingServiceSnapshot } from '../../services/entities/booking-service-snapshot.entity';
import {
  ServiceRequest,
  ServiceRequestStatus,
} from '../../services/entities/service-request.entity';
import { BookingPriceQuote } from '../../promotions/entities/booking-price-quote.entity';
import { PromotionCampaign } from '../../promotions/entities/promotion-campaign.entity';
import {
  VoucherCode,
  VoucherReservation,
} from '../../vouchers/entities/voucher-code.entity';
import {
  BenefitAccountStatus,
  BookingBenefitAccount,
} from '../../promotions/entities/booking-benefit-account.entity';
import {
  BenefitLedgerEntryType,
  BookingBenefitLedger,
} from '../../promotions/entities/booking-benefit-ledger.entity';
import { InventoryService } from '../../inventory/inventory.service';

export async function assertNoActiveBookingAmendment(
  runner: { query?: (sql: string, params?: unknown[]) => Promise<unknown> },
  bookingId: string,
): Promise<void> {
  if (typeof runner?.query !== 'function') return;
  try {
    const rows = await runner.query(
      `SELECT id FROM booking_amendments
       WHERE booking_id = ?
         AND status IN ('QUOTED', 'AWAITING_SURCHARGE_PAYMENT', 'AWAITING_ADDITIONAL_PAYMENT', 'READY_TO_COMMIT')
       LIMIT 1`,
      [bookingId],
    );
    if (Array.isArray(rows) && rows.length > 0) {
      throw new ConflictException(
        'AMENDMENT_IN_PROGRESS: Đơn đặt phòng đang có yêu cầu sửa đổi/phụ thu chưa hoàn tất, không thể hủy đồng thời.',
      );
    }
  } catch (err) {
    if (err instanceof ConflictException) throw err;
  }
}

export async function cancelAllBookingOrderTicketsSafe(
  manager: EntityManager,
  bookingId: string,
): Promise<void> {
  if (typeof manager?.getRepository !== 'function') return;
  try {
    const ticketRepo = manager.getRepository(BookingOrderTicket);
    if (
      !ticketRepo ||
      typeof ticketRepo.find !== 'function' ||
      typeof ticketRepo.save !== 'function'
    ) {
      return;
    }
    const tickets = await ticketRepo.find({
      where: { bookingId: String(bookingId) },
    });
    for (const tk of tickets || []) {
      if (tk.ticketStatus !== OrderTicketStatus.CANCELLED) {
        tk.ticketStatus = OrderTicketStatus.CANCELLED;
        tk.version = Number(tk.version || 1) + 1;
        await ticketRepo.save(tk);
      }
    }
  } catch {}
}

export async function releaseBookingHoldAndPhysicalUnitsSafe(
  manager: EntityManager,
  inventoryService: InventoryService,
  bookingId: string,
  releaseNote: string,
  now: Date,
): Promise<string[]> {
  if (
    typeof (inventoryService as unknown as { releaseAnyActiveHold?: unknown })
      ?.releaseAnyActiveHold === 'function'
  ) {
    await inventoryService.releaseAnyActiveHold(bookingId, releaseNote, manager);
  } else {
    if (typeof inventoryService?.releaseHold === 'function') {
      await inventoryService.releaseHold(bookingId, releaseNote, manager);
    }
    if (typeof inventoryService?.releaseCommittedHold === 'function') {
      await inventoryService.releaseCommittedHold(
        bookingId,
        releaseNote,
        manager,
      );
    }
  }

  const affectedRoomTypeIds = new Set<string>();
  if (typeof manager?.getRepository !== 'function') return [];

  try {
    const allocRepo = manager.getRepository(RoomUnitAllocation);
    const slotRepo = manager.getRepository(RoomUnitStaySlot);
    const unitRepo = manager.getRepository(RoomUnit);

    if (allocRepo && typeof allocRepo.find === 'function') {
      const allocs = await allocRepo.find({
        where: {
          bookingId: String(bookingId),
          status: In([RoomUnitAllocationStatus.ASSIGNED]),
        },
      });
      const unitIds = Array.from(
        new Set((allocs || []).map((a) => String(a.roomUnitId)).filter(Boolean)),
      );

      for (const al of allocs || []) {
        if (al.roomTypeId) affectedRoomTypeIds.add(String(al.roomTypeId));
        al.status = RoomUnitAllocationStatus.RELEASED;
        al.releasedAt = now;
        al.releaseReason = 'BOOKING_CANCELLED_RELEASED_TO_VACANT';
        await allocRepo.save(al);
      }

      if (slotRepo && typeof slotRepo.update === 'function') {
        await slotRepo.update(
          {
            bookingId: String(bookingId),
            status: RoomUnitStaySlotStatus.ACTIVE,
          },
          { status: RoomUnitStaySlotStatus.RELEASED },
        );
      }

      if (unitIds.length > 0 && unitRepo && typeof unitRepo.find === 'function') {
        const units = await unitRepo.find({ where: { id: In(unitIds) } });
        for (const u of units || []) {
          if (u.roomTypeId) affectedRoomTypeIds.add(String(u.roomTypeId));
          // Phòng đang khóa vì sự cố / bảo trì thì giữ nguyên cho tới khi quản lý mở lại
          if (u.operationalStatus === RoomUnitOperationalStatus.OUT_OF_ORDER) continue;
          if (u.housekeepingState !== RoomUnitHousekeepingState.READY) {
            u.housekeepingState = RoomUnitHousekeepingState.READY;
            u.cleaningStartedAt = null;
            u.cleaningExpectedReadyAt = null;
            await unitRepo.save(u);
          }
        }
      }
    }
  } catch {}

  try {
    const brRepo = manager.getRepository(BookingRoom);
    const roomRepo = manager.getRepository(Room);
    if (brRepo && typeof brRepo.find === 'function') {
      const bookingRooms = await brRepo.find({
        where: { bookingId: String(bookingId) },
      });
      for (const br of bookingRooms || []) {
        if (br.roomId) affectedRoomTypeIds.add(String(br.roomId));
      }
    }

    if (
      affectedRoomTypeIds.size > 0 &&
      roomRepo &&
      typeof roomRepo.findOne === 'function' &&
      typeof manager.query === 'function'
    ) {
      for (const rId of affectedRoomTypeIds) {
        const room = await roomRepo.findOne({
          where: { id: rId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!room) continue;
        const [occRow] = await manager.query(
          `SELECT COALESCE(SUM(br.quantity), 0) AS inHouseQty
           FROM booking_rooms br
           INNER JOIN bookings b ON b.id = br.booking_id
           WHERE br.room_id = ?
             AND b.status = 'CHECKED_IN'`,
          [rId],
        );
        const inHouseQty = Number(occRow?.inHouseQty ?? 0);
        const total = Math.max(0, Number(room.totalRooms ?? 0));
        room.availableRooms = Math.max(0, Math.min(total, total - inHouseQty));
        await roomRepo.save(room);
      }
    }
  } catch {}

  return [...affectedRoomTypeIds];
}

export async function restoreInvoiceServicesAndQuotesSafe(
  manager: EntityManager,
  booking: Booking,
  wasPaidOrder: boolean,
): Promise<void> {
  if (typeof manager?.getRepository !== 'function') return;

  // 1. Hoàn trả snapshot dịch vụ đi kèm trên hóa đơn (giữ dòng dịch vụ để đối chiếu hóa đơn đã hủy, mở khóa ACTIVE -> FORFEITED, reset quotaUsed = 0)
  try {
    const snapRepo = manager.getRepository(BookingServiceSnapshot);
    if (
      snapRepo &&
      typeof snapRepo.find === 'function' &&
      typeof snapRepo.save === 'function'
    ) {
      const numericBookingId = /^\d+$/.test(String(booking.id))
        ? Number(booking.id)
        : (booking.id as unknown as number);
      const snapshots = await snapRepo.find({
        where: { bookingId: numericBookingId },
      });
      for (const snap of snapshots || []) {
        if (snap.status === 'ACTIVE') {
          snap.status = 'FORFEITED';
          snap.quotaUsed = 0;
          const restoreTag = '[Đã hủy đơn & hoàn trả nguyên vẹn dịch vụ]';
          if (!String(snap.note || '').includes(restoreTag)) {
            snap.note = snap.note
              ? `${snap.note} · ${restoreTag}`
              : restoreTag;
          }
          await snapRepo.save(snap);
        }
      }
    }
  } catch {}

  // 2. Hủy mọi phiếu yêu cầu dịch vụ (ServiceRequest) đang mở để trả lại suất phục vụ theo giờ & đóng task
  try {
    const srRepo = manager.getRepository(ServiceRequest);
    const campRepo = manager.getRepository(PromotionCampaign);
    if (
      srRepo &&
      typeof srRepo.find === 'function' &&
      typeof srRepo.save === 'function'
    ) {
      const numericBookingId = /^\d+$/.test(String(booking.id))
        ? Number(booking.id)
        : (booking.id as unknown as number);
      const openReqs = await srRepo.find({
        where: { bookingId: numericBookingId },
      });
      for (const sr of openReqs || []) {
        if (
          [
            ServiceRequestStatus.PENDING_APPROVAL,
            ServiceRequestStatus.PENDING,
            ServiceRequestStatus.ACCEPTED,
            ServiceRequestStatus.ASSIGNED,
            ServiceRequestStatus.IN_PROGRESS,
          ].includes(sr.status)
        ) {
          sr.status = ServiceRequestStatus.CANCELLED;
          const cancelNote =
            '[Tự động hoàn trả dịch vụ do hóa đơn đặt phòng đã hủy]';
          sr.note = sr.note ? `${sr.note} ${cancelNote}` : cancelNote;
          await srRepo.save(sr);

          const directDisc = Math.max(
            0,
            Math.round(
              Number(
                sr.originalPriceSnapshot ??
                  Number(sr.unitPrice || 0) *
                    Math.max(1, Number(sr.quantity || 1)),
              ) - Number(sr.totalPrice || 0),
            ),
          );
          if (
            sr.appliedCampaignId &&
            directDisc > 0 &&
            campRepo &&
            typeof campRepo.findOne === 'function'
          ) {
            const lockedCamp = await campRepo.findOne({
              where: { id: String(sr.appliedCampaignId) },
              lock: { mode: 'pessimistic_write' },
            });
            if (lockedCamp) {
              lockedCamp.budgetConsumed = Math.max(
                0,
                Number(lockedCamp.budgetConsumed || 0) - directDisc,
              );
              lockedCamp.budgetReversed =
                Number(lockedCamp.budgetReversed || 0) + directDisc;
              lockedCamp.redemptionsCount = Math.max(
                0,
                Number(lockedCamp.redemptionsCount || 0) - 1,
              );
              await campRepo.save(lockedCamp);
            }
          }

          if (typeof manager.query === 'function') {
            await manager
              .query(
                `UPDATE guest_work_tasks
                 SET status = 'CANCELLED', version = version + 1
                 WHERE source_table = 'service_requests' AND source_id = ? AND status NOT IN ('COMPLETED', 'VERIFIED', 'CANCELLED')`,
                [String(sr.id)],
              )
              .catch(() => null);
          }
        }
      }
    }
  } catch {}

  // 3. Hoàn trả ngân sách khuyến mãi phòng & dịch vụ đi kèm trên BookingPriceQuote + hoàn trả lượt VoucherReservation
  try {
    const quoteRepo = manager.getRepository(BookingPriceQuote);
    const campRepo = manager.getRepository(PromotionCampaign);
    if (quoteRepo && typeof quoteRepo.findOne === 'function') {
      const activeQuote = await quoteRepo.findOne({
        where: { bookingId: String(booking.id), status: 'CONFIRMED' },
      });
      if (activeQuote) {
        activeQuote.status = 'EXPIRED';
        await quoteRepo.save(activeQuote);

        if (campRepo && typeof campRepo.findOne === 'function') {
          for (const applied of activeQuote.appliedCampaigns || []) {
            const camp = await campRepo.findOne({
              where: { id: applied.campaignId },
              lock: { mode: 'pessimistic_write' },
            });
            if (camp) {
              const disc = Math.max(
                0,
                Math.round(Number(applied.discountAmount || 0)),
              );
              if (wasPaidOrder && Number(camp.budgetConsumed || 0) >= disc) {
                camp.budgetConsumed = Math.max(
                  0,
                  Number(camp.budgetConsumed || 0) - disc,
                );
                camp.budgetReversed =
                  Number(camp.budgetReversed || 0) + disc;
              } else {
                camp.budgetReserved = Math.max(
                  0,
                  Number(camp.budgetReserved || 0) - disc,
                );
              }
              camp.redemptionsCount = Math.max(
                0,
                Number(camp.redemptionsCount || 0) - 1,
              );
              await campRepo.save(camp);
            }
          }
        }

        const voucherResRepo = manager.getRepository(VoucherReservation);
        const voucherCodeRepo = manager.getRepository(VoucherCode);
        if (voucherResRepo && typeof voucherResRepo.find === 'function') {
          const vReservations = await voucherResRepo.find({
            where: [
              { quoteId: String(activeQuote.id) },
              { bookingId: String(booking.id) },
            ],
          });
          for (const vr of vReservations || []) {
            if (vr.status === 'RESERVED' || vr.status === 'CONSUMED') {
              const wasConsumed = vr.status === 'CONSUMED';
              vr.status = 'RELEASED';
              await voucherResRepo.save(vr);
              if (
                wasConsumed &&
                voucherCodeRepo &&
                typeof voucherCodeRepo.findOne === 'function'
              ) {
                const vc = await voucherCodeRepo.findOne({
                  where: { id: String(vr.voucherId) },
                  lock: { mode: 'pessimistic_write' },
                });
                if (vc) {
                  vc.usedCount = Math.max(0, Number(vc.usedCount || 0) - 1);
                  await voucherCodeRepo.save(vc);
                }
              }
            }
          }
        }
      }
    }
  } catch {}
}

/**
 * Thu hồi quyền lợi chưa dùng (BookingBenefitAccount). Truyền `ticketIds` để chỉ thu hồi phần đã cấp riêng cho các vé bị hủy.
 */
export async function revokeBookingBenefitAccounts(
  manager: EntityManager,
  booking: Booking,
  actorId: string,
  ticketIds?: string[],
): Promise<void> {
  const accRepo = manager.getRepository(BookingBenefitAccount);
  const ledgerRepo = manager.getRepository(BookingBenefitLedger);
  const campRepo = manager.getRepository(PromotionCampaign);

  if (accRepo && typeof accRepo.find === 'function') {
    const openAccounts = await accRepo.find({
      where: { bookingId: String(booking.id) },
      lock: { mode: 'pessimistic_write' },
    });
    for (const acc of openAccounts) {
      if (ticketIds && !ticketIds.some((id) => String(acc.dedupeKey || '').includes(`:ticket:${id}:`))) {
        continue;
      }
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
              performedBy: String(actorId),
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
