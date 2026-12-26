import { BadRequestException, ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { In } from 'typeorm';
import {
  BookingExtraGuestInvoice,
  ExtraGuestInvoiceKind,
  ExtraGuestInvoiceStatus,
} from '../../extra-guest-surcharge/entities/booking-extra-guest-invoice.entity';
import { Room } from '../../rooms/entities/room.entity';
import {
  CHILD_UNDER_AGE,
  findRoomOccupancyProblem,
  resolveRoomCapacity,
  type RoomCapacity,
  type RoomCapacitySource,
} from '../../rooms/room-occupancy-policy';
import { BookingOrderTicket, OrderTicketStatus } from '../entities/booking-order-ticket.entity';

export interface TicketGuestCountInput {
  ticketId: string;
  /** Tổng số khách vào phòng, tính cả trẻ em */
  guestCount: number;
  /** Trong đó, số trẻ dưới 9 tuổi */
  childrenCount?: number;
}

/** Lễ tân khai số khách đến: theo từng phòng, hoặc một tổng số cho các phòng đang nhận. Bỏ trống = đủ như hóa đơn. */
export interface ArrivedGuestsInput {
  ticketGuestCounts?: TicketGuestCountInput[];
  arrivedGuestCount?: number;
}

export interface GuestCountTicket {
  id: string | number;
  ticketStatus: string;
  adultsCount: number | string;
  childrenCount: number | string;
  checkedInAt?: Date | string | null;
  checkedInGuestCount?: number | string | null;
  checkedInChildrenCount?: number | string | null;
}

export interface RoomGuests {
  /** Tổng số người, tính cả trẻ em */
  guests: number;
  /** Trong đó, số trẻ dưới 9 tuổi */
  children: number;
}

export interface OrderGuestSummary {
  bookedGuestCount: number;
  arrivedGuestCount: number;
  inHouseGuestCount: number;
  departedGuestCount: number;
  /** Trẻ dưới 9 tuổi trong số khách đã đặt và số khách đã đến */
  bookedChildrenCount: number;
  arrivedChildrenCount: number;
}

const NO_GUESTS: RoomGuests = { guests: 0, children: 0 };
const toCount = (value: unknown) => Math.max(0, Math.floor(Number(value) || 0));
const total = (values: Iterable<number>) => [...values].reduce((sum, value) => sum + value, 0);
const sumGuests = (rooms: Iterable<RoomGuests>) => total([...rooms].map((r) => r.guests));
const sumAdults = (rooms: Iterable<RoomGuests>) =>
  total([...rooms].map((r) => r.guests - r.children));

/**
 * Số khách đã đặt của từng vé còn hiệu lực, cộng lại đúng bằng số khách trên hóa đơn.
 * Vé của đơn cũ được chia làm tròn xuống (7 khách / 4 phòng = 1 mỗi phòng) nên phải bù cho đủ.
 */
export function bookedGuestsByTicket(
  tickets: GuestCountTicket[],
  totalGuests: number | string | null | undefined,
): Map<string, number> {
  const active = tickets.filter((t) => t.ticketStatus !== OrderTicketStatus.CANCELLED);
  const booked = new Map(
    active.map((t) => [String(t.id), toCount(t.adultsCount) + toCount(t.childrenCount)]),
  );
  const invoiceTotal = toCount(totalGuests);
  if (active.length === 0 || invoiceTotal === 0) return booked;

  let gap = invoiceTotal - total(booked.values());
  for (let i = 0; gap > 0; i = (i + 1) % active.length, gap -= 1) {
    const id = String(active[i].id);
    booked.set(id, booked.get(id)! + 1);
  }
  for (let i = active.length - 1; gap < 0; i = (i || active.length) - 1) {
    const id = String(active[i].id);
    if (booked.get(id)! > 0) {
      booked.set(id, booked.get(id)! - 1);
      gap += 1;
    }
  }
  return booked;
}

/** Như trên, kèm số trẻ dưới 9 tuổi của từng vé. */
export function bookedRoomGuestsByTicket(
  tickets: GuestCountTicket[],
  totalGuests: number | string | null | undefined,
): Map<string, RoomGuests> {
  const booked = bookedGuestsByTicket(tickets, totalGuests);
  return new Map(
    tickets
      .filter((t) => booked.has(String(t.id)))
      .map((t) => {
        const guests = booked.get(String(t.id))!;
        return [String(t.id), { guests, children: Math.min(guests, toCount(t.childrenCount)) }];
      }),
  );
}

/** Số khách đã thật sự vào ở của từng vé. Phòng chưa từng nhận khách là 0, kể cả khi vé bị đóng theo đơn. */
export function stayedGuestsByTicket(
  tickets: GuestCountTicket[],
  totalGuests: number | string | null | undefined,
): Map<string, number> {
  const booked = bookedGuestsByTicket(tickets, totalGuests);
  return new Map(
    tickets.map((t) => {
      const id = String(t.id);
      const stayed =
        Boolean(t.checkedInAt) &&
        (t.ticketStatus === OrderTicketStatus.CHECKED_IN ||
          t.ticketStatus === OrderTicketStatus.CHECKED_OUT);
      if (!stayed) return [id, 0];
      return [id, t.checkedInGuestCount == null ? booked.get(id) || 0 : toCount(t.checkedInGuestCount)];
    }),
  );
}

/** Như trên, kèm số trẻ dưới 9 tuổi. Vé cũ chưa ghi riêng trẻ em thì lấy theo số trẻ đã đặt. */
export function stayedRoomGuestsByTicket(
  tickets: GuestCountTicket[],
  totalGuests: number | string | null | undefined,
): Map<string, RoomGuests> {
  const stayed = stayedGuestsByTicket(tickets, totalGuests);
  return new Map(
    tickets.map((t) => {
      const guests = stayed.get(String(t.id)) || 0;
      const children = toCount(t.checkedInChildrenCount ?? t.childrenCount);
      return [String(t.id), { guests, children: Math.min(guests, children) }];
    }),
  );
}

export function summarizeOrderGuests(
  tickets: GuestCountTicket[],
  totalGuests: number | string | null | undefined,
): OrderGuestSummary {
  const stayed = stayedGuestsByTicket(tickets, totalGuests);
  const sumOf = (status: OrderTicketStatus) =>
    total(tickets.filter((t) => t.ticketStatus === status).map((t) => stayed.get(String(t.id))!));
  const inHouseGuestCount = sumOf(OrderTicketStatus.CHECKED_IN);
  const departedGuestCount = sumOf(OrderTicketStatus.CHECKED_OUT);
  return {
    bookedGuestCount: total(bookedGuestsByTicket(tickets, totalGuests).values()),
    arrivedGuestCount: inHouseGuestCount + departedGuestCount,
    inHouseGuestCount,
    departedGuestCount,
    bookedChildrenCount: total(
      [...bookedRoomGuestsByTicket(tickets, totalGuests).values()].map((r) => r.children),
    ),
    arrivedChildrenCount: total(
      [...stayedRoomGuestsByTicket(tickets, totalGuests).values()].map((r) => r.children),
    ),
  };
}

/** Chia tổng số khách đến vào các phòng: mỗi phòng một người trước, rồi lấp dần tới số đã đặt của phòng. */
function spreadAcrossRooms(count: number, limits: number[]): number[] {
  const result = limits.map(() => 0);
  let left = count;
  while (left > 0) {
    for (let i = 0; i < limits.length && left > 0; i += 1) {
      if (result[i] < limits[i]) {
        result[i] += 1;
        left -= 1;
      }
    }
  }
  return result;
}

export interface ExtraGuestAllowance {
  /** Số khách vượt hóa đơn đã trả phụ thu, không gồm khách trả rồi mà chưa vào phòng đang ở. */
  paidExtraGuests: number;
  /** Phiếu phụ thu lập lúc check-in còn chờ khách trả. */
  openInvoiceId: string | null;
  /** Số khách từng phòng lễ tân đã khai khi lập phiếu đã trả, theo id vé. */
  plannedGuests: Map<string, RoomGuests>;
}

async function findExtraGuestInvoices(
  manager: EntityManager,
  bookingId: string,
): Promise<BookingExtraGuestInvoice[]> {
  const repo =
    typeof manager.getRepository === 'function' ? manager.getRepository(BookingExtraGuestInvoice) : null;
  return repo && typeof repo.find === 'function'
    ? (await repo.find({ where: { bookingId: String(bookingId) }, order: { id: 'ASC' } })) || []
    : [];
}

/**
 * Trả phòng khi khách tới sau đã trả phụ thu mà lễ tân chưa ghi nhận vào phòng thì phải xử lý trước,
 * để không sót người trong thống kê và cũng không tự hoàn tiền cho người đã ở thật.
 * `ticketIds` bỏ trống = trả cả đơn. Trả lẻ phòng thì phiếu chưa trả tiền của phòng đó cũng phải đóng trước,
 * vì đơn vẫn mở nên khách còn trả tiền được cho căn phòng đã trả.
 */
export async function assertNoWaitingExtraGuests(
  manager: EntityManager,
  bookingId: string,
  ticketIds?: Iterable<string>,
): Promise<void> {
  const leaving = ticketIds && new Set([...ticketIds].map(String));
  const waiting = (await findExtraGuestInvoices(manager, bookingId)).find(
    (i) =>
      i.kind === ExtraGuestInvoiceKind.IN_STAY &&
      !i.admittedAt &&
      (i.status === ExtraGuestInvoiceStatus.PAID ||
        (leaving && i.status === ExtraGuestInvoiceStatus.AWAITING_PAYMENT)) &&
      (!leaving || (i.roomAssignments || []).some((a) => leaving.has(String(a.ticketId)))),
  );
  if (!waiting) return;
  throw new ConflictException(
    waiting.status === ExtraGuestInvoiceStatus.PAID
      ? `Chưa trả phòng được: khách tới sau đã trả phụ thu phiếu #${waiting.invoiceCode} nhưng chưa được ghi nhận vào phòng. Nếu khách đã ở thì bấm "Xác nhận khách đã vào phòng"; nếu khách không tới thì hủy phiếu để hoàn tiền.`
      : `Chưa trả phòng được: phiếu phụ thu #${waiting.invoiceCode} của phòng này đang chờ khách trả. Hãy hủy phiếu trước.`,
  );
}

export async function loadExtraGuestAllowance(
  manager: EntityManager,
  bookingId: string,
): Promise<ExtraGuestAllowance> {
  const found = await findExtraGuestInvoices(manager, bookingId);
  const atCheckIn = found.filter((i) => i.kind !== ExtraGuestInvoiceKind.IN_STAY);
  const paidAtCheckIn = atCheckIn.filter((i) => i.status === ExtraGuestInvoiceStatus.PAID);
  const open = atCheckIn.find((i) => i.status === ExtraGuestInvoiceStatus.AWAITING_PAYMENT);
  return {
    paidExtraGuests: total(
      found.filter(isExtraGuestPaidAndUsable).map((i) => toCount(i.extraGuestCount)),
    ),
    openInvoiceId: open ? String(open.id) : null,
    plannedGuests: new Map(
      paidAtCheckIn.flatMap((i) =>
        (i.ticketGuestCounts || []).map(
          (c) =>
            [
              String(c.ticketId),
              { guests: toCount(c.guestCount), children: toCount(c.childrenCount) },
            ] as const,
        ),
      ),
    ),
  };
}

/** Khách tới sau chỉ được tính là "đã phụ thu" khi lễ tân xác nhận họ đã vào phòng. */
export function isExtraGuestPaidAndUsable(
  invoice: Pick<BookingExtraGuestInvoice, 'status' | 'kind' | 'admittedAt'>,
): boolean {
  return (
    invoice.status === ExtraGuestInvoiceStatus.PAID &&
    (invoice.kind !== ExtraGuestInvoiceKind.IN_STAY || Boolean(invoice.admittedAt))
  );
}

export interface ArrivedGuestsPlan {
  /** Số khách sẽ vào từng phòng đang nhận, theo id vé. */
  next: Map<string, RoomGuests>;
  bookedByTicket: Map<string, RoomGuests>;
  /** Tổng khách của cả đơn sau lần nhận phòng này. */
  arrived: number;
  invoiceTotal: number;
  /** Số khách từ 9 tuổi vượt hóa đơn; trẻ dưới 9 tuổi ở thêm thì miễn phí nên không tính vào đây. */
  chargeableExtra: number;
}

/** Tính số khách vào từng phòng theo lời khai của lễ tân; chưa kiểm tra giới hạn hóa đơn. */
export function planArrivedGuests(
  booking: { totalGuests?: number | string | null },
  allTickets: BookingOrderTicket[],
  arrivingTickets: BookingOrderTicket[],
  input: ArrivedGuestsInput,
  plannedGuests: Map<string, RoomGuests> = new Map(),
): ArrivedGuestsPlan {
  const bookedByTicket = bookedRoomGuestsByTicket(allTickets, booking.totalGuests);
  const bookedOf = (t: BookingOrderTicket) => bookedByTicket.get(String(t.id)) || NO_GUESTS;
  const next = new Map<string, RoomGuests>(
    arrivingTickets.map((t) => {
      const id = String(t.id);
      const base = plannedGuests.get(id) || bookedOf(t);
      const guests = t.checkedInGuestCount ?? base.guests;
      return [id, { guests, children: Math.min(guests, t.checkedInChildrenCount ?? base.children) }];
    }),
  );
  const setGuests = (ticketId: string, guests: number, children?: number) => {
    const booked = bookedByTicket.get(ticketId) || NO_GUESTS;
    // Không khai riêng trẻ em thì giữ đúng số trẻ trên vé
    const nextChildren = children ?? Math.min(guests, booked.children);
    if (nextChildren > guests) {
      throw new BadRequestException('Số trẻ em không được nhiều hơn tổng số khách của phòng.');
    }
    next.set(ticketId, { guests, children: nextChildren });
  };

  if (input.ticketGuestCounts?.length) {
    for (const item of input.ticketGuestCounts) {
      // Vé đã nhận phòng hoặc đã trả từ trước giữ nguyên số khách đã ghi
      const id = String(item.ticketId);
      if (next.has(id)) setGuests(id, item.guestCount, item.childrenCount);
    }
  } else if (
    input.arrivedGuestCount !== undefined &&
    input.arrivedGuestCount !== sumGuests(next.values())
  ) {
    const booked = arrivingTickets.map((t) => bookedOf(t).guests);
    const max = total(booked);
    if (
      !Number.isInteger(input.arrivedGuestCount) ||
      input.arrivedGuestCount < 1 ||
      input.arrivedGuestCount > max
    ) {
      throw new BadRequestException(`Số khách đến nhận phòng phải từ 1 đến ${max} người theo hóa đơn.`);
    }
    spreadAcrossRooms(input.arrivedGuestCount, booked).forEach((count, i) =>
      setGuests(String(arrivingTickets[i].id), count),
    );
  }

  const stayed = stayedRoomGuestsByTicket(allTickets, booking.totalGuests);
  const others = allTickets
    .filter((t) => !next.has(String(t.id)))
    .map((t) =>
      t.ticketStatus === OrderTicketStatus.ARRIVED_WAITING_CLEANING
        ? { guests: toCount(t.checkedInGuestCount), children: toCount(t.checkedInChildrenCount) }
        : stayed.get(String(t.id)) || NO_GUESTS,
    );
  const everyone = [...others, ...next.values()];
  return {
    next,
    bookedByTicket,
    arrived: sumGuests(everyone),
    invoiceTotal: sumGuests(bookedByTicket.values()),
    chargeableExtra: Math.max(0, sumAdults(everyone) - sumAdults(bookedByTicket.values())),
  };
}

/** Vé đã bán giữ đúng số khách đã đặt, kể cả khi quản lý giảm sức chứa của hạng phòng sau đó. */
export function roomLimitOf(room: RoomCapacitySource | undefined, booked: RoomGuests): RoomCapacity {
  const capacity = resolveRoomCapacity(room || {});
  return {
    maxAdults: Math.max(capacity.maxAdults, booked.guests - booked.children),
    maxGuests: Math.max(capacity.maxGuests, booked.guests),
  };
}

export async function loadRoomLimits(
  manager: EntityManager,
  tickets: BookingOrderTicket[],
  bookedByTicket: Map<string, RoomGuests>,
): Promise<Map<string, RoomCapacity>> {
  const roomTypeIds = [...new Set(tickets.map((t) => String(t.roomTypeId)))];
  const rooms =
    roomTypeIds.length > 0
      ? await manager.getRepository(Room).find({ where: { id: In(roomTypeIds) } })
      : [];
  const roomById = new Map(rooms.map((r) => [String(r.id), r]));
  return new Map(
    tickets.map((t) => [
      String(t.id),
      roomLimitOf(roomById.get(String(t.roomTypeId)), bookedByTicket.get(String(t.id)) || NO_GUESTS),
    ]),
  );
}

/** Không phòng nào vượt sức chứa. Trả phụ thu không làm phòng rộng thêm. */
export async function assertRoomGuestLimits(
  manager: EntityManager,
  arrivingTickets: BookingOrderTicket[],
  plan: ArrivedGuestsPlan,
): Promise<void> {
  const limits = await loadRoomLimits(manager, arrivingTickets, plan.bookedByTicket);
  for (const ticket of arrivingTickets) {
    const id = String(ticket.id);
    const { guests, children } = plan.next.get(id)!;
    const problem = findRoomOccupancyProblem(limits.get(id)!, guests - children, children);
    if (!problem) continue;

    const all = [...limits.values()];
    const fitsElsewhere =
      sumAdults(plan.next.values()) <= total(all.map((l) => l.maxAdults)) &&
      sumGuests(plan.next.values()) <= total(all.map((l) => l.maxGuests));
    throw new BadRequestException(
      `Phòng ${ticket.ticketLabel} (${ticket.roomTypeName}) ${problem}. ${
        fitsElsewhere
          ? 'Hãy xếp khách sang phòng khác trong đơn còn chỗ.'
          : 'Các phòng đang nhận đã đủ người, khách cần đặt thêm phòng mới.'
      }`,
    );
  }
}

/**
 * Ghi số khách thực tế lên các vé đang nhận phòng (chưa lưu xuống DB, nơi gọi tự lưu vé).
 * Khách được đổi phòng cho nhau trong sức chứa. Khách từ 9 tuổi của cả đơn không vượt số trên hóa đơn
 * cộng số khách phát sinh đã trả phụ thu.
 */
export async function recordArrivedGuests(
  manager: EntityManager,
  booking: { id?: string | number; totalGuests?: number | string | null },
  allTickets: BookingOrderTicket[],
  arrivingTickets: BookingOrderTicket[],
  input: ArrivedGuestsInput = {},
): Promise<void> {
  const hasInput = Boolean(input.ticketGuestCounts?.length) || input.arrivedGuestCount !== undefined;
  if (arrivingTickets.length === 0) {
    if (hasInput && allTickets.length === 0) {
      throw new BadRequestException(
        'Đơn chưa có danh sách vé phòng nên chưa ghi được số khách. Vui lòng mở lại đơn rồi thử lại.',
      );
    }
    return;
  }

  const allowance = await loadExtraGuestAllowance(manager, String(booking.id));
  if (allowance.openInvoiceId) {
    throw new ConflictException(
      'Đơn đang có phiếu phụ thu khách ở thêm chưa thanh toán. Chờ khách trả xong hoặc hủy phiếu rồi mới nhận phòng.',
    );
  }
  const extra = allowance.paidExtraGuests;
  const plan = planArrivedGuests(booking, allTickets, arrivingTickets, input, allowance.plannedGuests);

  if (hasInput || extra > 0) {
    if (plan.arrived < 1) {
      throw new BadRequestException('Phải có ít nhất 1 khách đến thì mới nhận phòng được.');
    }
    const over = plan.chargeableExtra - extra;
    if (over > 0) {
      throw new BadRequestException(
        `Có ${plan.arrived} khách đến nhưng hóa đơn chỉ có ${plan.invoiceTotal} khách${
          extra > 0 ? ` và ${extra} khách đã trả phụ thu` : ''
        }. Hãy lập phiếu phụ thu cho ${over} khách vượt, khách trả xong mới nhận phòng.`,
      );
    }
    await assertRoomGuestLimits(manager, arrivingTickets, plan);
  }

  for (const ticket of arrivingTickets) {
    const { guests, children } = plan.next.get(String(ticket.id))!;
    ticket.checkedInGuestCount = guests;
    ticket.checkedInChildrenCount = children;
  }
}

/** "10/8 khách nhận phòng (phát sinh 1 khách đã phụ thu, 1 trẻ dưới 9 tuổi miễn phí)" cho lịch sử đơn. */
export function describeArrivedGuests(guests: OrderGuestSummary): string {
  const extra = Math.max(0, guests.arrivedGuestCount - guests.bookedGuestCount);
  const paid = Math.min(
    extra,
    Math.max(
      0,
      guests.arrivedGuestCount -
        guests.arrivedChildrenCount -
        (guests.bookedGuestCount - guests.bookedChildrenCount),
    ),
  );
  const parts = [
    paid > 0 ? `${paid} khách đã phụ thu` : '',
    extra > paid ? `${extra - paid} trẻ dưới ${CHILD_UNDER_AGE} tuổi miễn phí` : '',
  ].filter(Boolean);
  return `${guests.inHouseGuestCount}/${guests.bookedGuestCount} khách nhận phòng${
    parts.length > 0 ? ` (phát sinh ${parts.join(', ')})` : ''
  }`;
}

/** Nối số khách vào ghi chú lịch sử đơn, giữ trong giới hạn 500 ký tự của cột note. */
export function noteWithGuests(note: string, guestText: string): string {
  return guestText ? `${note.slice(0, 497 - guestText.length)} · ${guestText}` : note;
}

export async function findOrderTickets(
  manager: EntityManager,
  bookingId: string,
): Promise<BookingOrderTicket[]> {
  const repo =
    typeof manager.getRepository === 'function' ? manager.getRepository(BookingOrderTicket) : null;
  if (!repo || typeof repo.find !== 'function') return [];
  return (
    (await repo.find({ where: { bookingId: String(bookingId) }, order: { ticketIndex: 'ASC' } })) || []
  );
}
