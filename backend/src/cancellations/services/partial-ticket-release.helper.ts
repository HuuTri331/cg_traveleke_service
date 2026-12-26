import { ConflictException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { Booking } from '../../bookings/entities/booking.entity';
import {
  BookingOrderTicket,
  OrderTicketStatus,
} from '../../bookings/entities/booking-order-ticket.entity';
import { BookingRoom } from '../../bookings/entities/booking-room.entity';
import { BookingHold } from '../../inventory/entities/booking-hold.entity';
import { BookingHoldItem } from '../../inventory/entities/booking-hold-item.entity';
import {
  RoomUnitAllocation,
  RoomUnitAllocationStatus,
} from '../../room-units/entities/room-unit-allocation.entity';
import {
  RoomUnitStaySlot,
  RoomUnitStaySlotStatus,
} from '../../room-units/entities/room-unit-stay-slot.entity';
import { BookingServiceSnapshot } from '../../services/entities/booking-service-snapshot.entity';

const money = (value: unknown) => Math.max(0, Math.round(Number(value || 0)));
const count = (value: unknown) => Math.max(0, Math.round(Number(value || 0)));

/**
 * Loại đúng các vé được chọn ra khỏi hóa đơn và trả phòng / dịch vụ của riêng các vé đó.
 * Các vé giữ lại không bị đụng tới. Lỗi ở bất kỳ bước nào đều ném ra để rollback toàn bộ,
 * vì số phòng của hóa đơn, phiếu giữ chỗ và buồng đã xếp bắt buộc phải khớp nhau thì khách mới nhận phòng được.
 */
export async function releaseSelectedTickets(
  manager: EntityManager,
  params: {
    booking: Booking;
    /** Toàn bộ vé của hóa đơn (đã khóa dòng). */
    tickets: BookingOrderTicket[];
    selectedTicketIds: Set<string>;
    refundByTicketId: Map<string, number>;
    now: Date;
  },
): Promise<{ affectedRoomTypeIds: string[] }> {
  const { booking, tickets, selectedTicketIds, refundByTicketId, now } = params;
  const bookingId = String(booking.id);
  const active = tickets.filter((t) => t.ticketStatus !== OrderTicketStatus.CANCELLED);
  const cancelled = active.filter((t) => selectedTicketIds.has(String(t.id)));
  const kept = active.filter((t) => !selectedTicketIds.has(String(t.id)));
  if (cancelled.length === 0 || kept.length === 0) {
    throw new ConflictException('Danh sách vé hủy không hợp lệ.');
  }

  const roomRepo = manager.getRepository(BookingRoom);
  const lines = await roomRepo.find({
    where: { bookingId },
    order: { id: 'ASC' },
    lock: { mode: 'pessimistic_write' },
  });
  const lineOf = (ticket: BookingOrderTicket): BookingRoom => {
    const line =
      lines.find((l) => ticket.bookingRoomId && String(l.id) === String(ticket.bookingRoomId)) ||
      lines.find((l) => String(l.roomId) === String(ticket.roomTypeId));
    if (!line) {
      throw new ConflictException(`Không tìm thấy hạng phòng của vé ${ticket.ticketLabel}.`);
    }
    return line;
  };

  // Tính theo số vé còn hiệu lực TRƯỚC khi hủy
  const activeByLine = groupBy(active, (t) => String(lineOf(t).id));
  const cancelledByLine = groupBy(cancelled, (t) => String(lineOf(t).id));

  await reduceServiceSnapshots(manager, bookingId, lines, activeByLine, cancelledByLine);

  // Lần lượt từng vé: đánh dấu hủy
  const ticketRepo = manager.getRepository(BookingOrderTicket);
  const cancelledUnitIds = new Set<string>();
  for (const ticket of cancelled) {
    if (ticket.allocatedUnitId) cancelledUnitIds.add(String(ticket.allocatedUnitId));
    ticket.ticketStatus = OrderTicketStatus.CANCELLED;
    ticket.allocatedUnitId = null;
    ticket.allocatedRoomNumber = null;
    ticket.version = Number(ticket.version || 1) + 1;
    await ticketRepo.save(ticket);
  }

  await releaseAllocations(manager, bookingId, kept, cancelledUnitIds, now);
  await reduceHold(manager, bookingId, lines, cancelledByLine, kept);

  for (const line of lines) {
    const removed = cancelledByLine.get(String(line.id)) || [];
    if (removed.length === 0) continue;
    const lineActive = activeByLine.get(String(line.id)) || [];
    const nextQuantity = count(line.quantity) - removed.length;
    if (nextQuantity < 0) {
      throw new ConflictException('Số phòng trên hóa đơn không khớp số vé, cần đối soát trước khi hủy.');
    }
    if (nextQuantity === 0) {
      await roomRepo.delete({ id: line.id });
      continue;
    }
    const subtotal = money(line.subtotal);
    const lineNet = sum(lineActive, (t) => money(t.roomNetAmount));
    const nextSubtotal =
      Math.abs(lineNet - subtotal) <= 1
        ? subtotal - sum(removed, (t) => money(t.roomNetAmount))
        : Math.round((subtotal * nextQuantity) / count(line.quantity));
    line.quantity = nextQuantity;
    line.subtotal = Math.max(0, nextSubtotal).toFixed(2);
    await roomRepo.save(line);
  }

  booking.requestedRoomCount = kept.length;
  booking.totalGuests = Math.max(
    1,
    count(booking.totalGuests) -
      sum(cancelled, (t) => count(t.adultsCount) + count(t.childrenCount)),
  );
  booking.estimatedTotal = Math.max(
    0,
    money(booking.estimatedTotal) -
      sum(cancelled, (t) => refundByTicketId.get(String(t.id)) || 0),
  ).toFixed(2);
  await manager.getRepository(Booking).save(booking);

  return {
    affectedRoomTypeIds: [...new Set(cancelled.map((t) => String(t.roomTypeId)))],
  };
}

/** Trả các buồng đã xếp cho vé bị hủy; buồng của vé giữ lại không đổi. */
async function releaseAllocations(
  manager: EntityManager,
  bookingId: string,
  kept: BookingOrderTicket[],
  cancelledUnitIds: Set<string>,
  now: Date,
): Promise<void> {
  const repo = manager.getRepository(RoomUnitAllocation);
  const allocations = await repo.find({
    where: { bookingId, status: RoomUnitAllocationStatus.ASSIGNED },
    order: { id: 'ASC' },
    lock: { mode: 'pessimistic_write' },
  });
  const keptUnitIds = new Set(
    kept.map((t) => (t.allocatedUnitId ? String(t.allocatedUnitId) : '')).filter(Boolean),
  );
  const toRelease = allocations.filter((a) => cancelledUnitIds.has(String(a.roomUnitId)));

  // Buồng xếp cho cả đơn nhưng chưa gắn vào vé nào: chỉ giữ đủ số vé còn lại của từng hạng phòng
  const remaining = allocations.filter((a) => !cancelledUnitIds.has(String(a.roomUnitId)));
  const keptByType = groupBy(
    // Phòng khách đã nhận không còn nằm trong các buồng ASSIGNED ở trên
    kept.filter((t) => t.ticketStatus !== OrderTicketStatus.CHECKED_IN && !t.checkedInAt),
    (t) => String(t.roomTypeId),
  );
  for (const [typeId, items] of groupBy(remaining, (a) => String(a.roomTypeId))) {
    let surplus = items.length - (keptByType.get(typeId)?.length || 0);
    for (const allocation of [...items].reverse()) {
      if (surplus <= 0) break;
      if (keptUnitIds.has(String(allocation.roomUnitId))) continue;
      toRelease.push(allocation);
      surplus -= 1;
    }
  }

  const slotRepo = manager.getRepository(RoomUnitStaySlot);
  for (const allocation of toRelease) {
    allocation.status = RoomUnitAllocationStatus.RELEASED;
    allocation.releasedAt = now;
    allocation.releaseReason = 'TICKET_CANCELLED_RELEASED_TO_VACANT';
    allocation.version = Number(allocation.version || 1) + 1;
    await repo.save(allocation);
    await slotRepo.update(
      { allocationId: String(allocation.id), status: RoomUnitStaySlotStatus.ACTIVE },
      { status: RoomUnitStaySlotStatus.RELEASED },
    );
  }
}

/** Giảm số phòng đang giữ chỗ đúng bằng số vé bị hủy, phần còn lại vẫn COMMITTED. */
async function reduceHold(
  manager: EntityManager,
  bookingId: string,
  lines: BookingRoom[],
  cancelledByLine: Map<string, BookingOrderTicket[]>,
  kept: BookingOrderTicket[],
): Promise<void> {
  const holdRepo = manager.getRepository(BookingHold);
  const hold = await holdRepo.findOne({
    where: { bookingId },
    lock: { mode: 'pessimistic_write' },
  });
  if (!hold) throw new ConflictException('Đơn chưa có phiếu giữ phòng, cần đối soát trước khi hủy vé.');

  const itemRepo = manager.getRepository(BookingHoldItem);
  const items = await itemRepo.find({
    where: { bookingId },
    order: { lineIndex: 'ASC' },
    lock: { mode: 'pessimistic_write' },
  });
  if (items.length > 0) {
    for (const [index, line] of lines.entries()) {
      let left = cancelledByLine.get(String(line.id))?.length || 0;
      if (left === 0) continue;
      const sameType = items.filter((i) => String(i.roomTypeId) === String(line.roomId));
      // Ưu tiên dòng giữ chỗ cùng thứ tự với dòng hóa đơn (một đơn có thể có 2 dòng cùng hạng phòng)
      sameType.sort(
        (a, b) => Number(b.lineIndex === index) - Number(a.lineIndex === index),
      );
      for (const item of sameType) {
        const take = Math.min(left, count(item.quantity));
        item.quantity = count(item.quantity) - take;
        left -= take;
        if (left === 0) break;
      }
      if (left > 0) {
        throw new ConflictException('Phiếu giữ phòng không khớp số vé, cần đối soát trước khi hủy.');
      }
    }
    for (const item of items) {
      if (count(item.quantity) === 0) await itemRepo.delete({ id: item.id });
      else await itemRepo.save(item);
    }
  }

  hold.quantity = kept.length;
  if (!kept.some((t) => String(t.roomTypeId) === String(hold.roomId))) {
    hold.roomId = String(kept[0].roomTypeId);
  }
  await holdRepo.save(hold);
}

/** Giảm dịch vụ mua kèm / quyền lợi theo đúng phần của các vé bị hủy, tránh khách được dùng dịch vụ đã hoàn tiền. */
async function reduceServiceSnapshots(
  manager: EntityManager,
  bookingId: string,
  lines: BookingRoom[],
  activeByLine: Map<string, BookingOrderTicket[]>,
  cancelledByLine: Map<string, BookingOrderTicket[]>,
): Promise<void> {
  const repo = manager.getRepository(BookingServiceSnapshot);
  const snapshots = await repo.find({
    where: { bookingId: Number(bookingId), status: 'ACTIVE' },
    lock: { mode: 'pessimistic_write' },
  });
  if (snapshots.length === 0) return;

  const touched = new Set<BookingServiceSnapshot>();
  for (const line of lines) {
    const removed = cancelledByLine.get(String(line.id)) || [];
    if (removed.length === 0) continue;
    const lineActive = activeByLine.get(String(line.id)) || [];
    const lineEnds = removed.length === lineActive.length;
    const roomName = removed[0].roomTypeName;

    // Đơn nhiều hạng phòng đặt tên "Dịch vụ (Hạng phòng)", đơn 1 hạng phòng không có hậu tố
    const ownSnapshots =
      lines.length === 1
        ? snapshots
        : snapshots.filter((s) => s.serviceName.endsWith(`(${roomName})`));
    const twinLines = lines.filter((l) => String(l.roomId) === String(line.roomId)).length > 1;

    if (removed.every((t) => Array.isArray(t.servicesJson))) {
      for (const ticket of removed) {
        for (const service of ticket.servicesJson || []) {
          const snapshot = ownSnapshots
            .filter((s) => String(s.serviceId) === String(service.serviceId))
            .sort((a, b) => count(b.quantity) - count(a.quantity))[0];
          if (!snapshot) continue;
          snapshot.quantity = Math.max(0, count(snapshot.quantity) - count(service.paidExtraUnits));
          if (snapshot.quotaIncluded !== null && snapshot.quotaIncluded !== undefined) {
            snapshot.quotaIncluded = Math.max(
              0,
              count(snapshot.quotaIncluded) - count(service.includedUnits),
            );
          }
          snapshot.discountAmount = Math.max(
            0,
            money(snapshot.discountAmount) - money(service.discountAmount),
          );
          snapshot.totalAmount = Math.max(
            0,
            money(snapshot.totalAmount) - money(service.netAmount),
          );
          touched.add(snapshot);
        }
      }
    } else if (!lineEnds) {
      const keptCount = lineActive.length - removed.length;
      const scale = (value: unknown) => (Number(value || 0) * keptCount) / lineActive.length;
      for (const snapshot of ownSnapshots) {
        // Làm tròn lên: vé giữ lại không bị mất suất dịch vụ không chia hết
        snapshot.quantity = Math.ceil(scale(snapshot.quantity));
        if (snapshot.quotaIncluded !== null && snapshot.quotaIncluded !== undefined) {
          snapshot.quotaIncluded = Math.ceil(scale(snapshot.quotaIncluded));
        }
        snapshot.discountAmount = Math.round(scale(snapshot.discountAmount));
        snapshot.totalAmount = Math.round(scale(snapshot.totalAmount));
        touched.add(snapshot);
      }
    }

    if (lineEnds && !twinLines) {
      for (const snapshot of ownSnapshots) {
        snapshot.status = 'FORFEITED';
        snapshot.note = [snapshot.note, '[Đã hủy vé của hạng phòng này & hoàn trả dịch vụ]']
          .filter(Boolean)
          .join(' · ');
        touched.add(snapshot);
      }
    }
  }
  for (const snapshot of touched) await repo.save(snapshot);
}

function sum<T>(items: T[], pick: (item: T) => number): number {
  return items.reduce((total, item) => total + pick(item), 0);
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}
