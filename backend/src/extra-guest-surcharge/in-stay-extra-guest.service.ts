import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { BookingOrderTicket, OrderTicketStatus } from '../bookings/entities/booking-order-ticket.entity';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import { assertBookingOperator } from '../bookings/services/booking-operation-policy';
import {
  bookedRoomGuestsByTicket,
  findOrderTickets,
  isExtraGuestPaidAndUsable,
  loadRoomLimits,
  stayedRoomGuestsByTicket,
  type RoomGuests,
} from '../bookings/services/stay-guest-count';
import { CHILD_UNDER_AGE, findRoomOccupancyProblem } from '../rooms/room-occupancy-policy';
import {
  BookingExtraGuestInvoice,
  ExtraGuestInvoiceKind,
  ExtraGuestInvoiceStatus,
} from './entities/booking-extra-guest-invoice.entity';
import { assignToRoom, describeAssignments } from './extra-guest-room-assignment';
import { ExtraGuestSurchargeService } from './extra-guest-surcharge.service';

interface Actor {
  id: string;
  role: string;
}

interface AddGuestsInput {
  ticketId: string;
  /** Khách từ 9 tuổi */
  adults: number;
  /** Trẻ dưới 9 tuổi, miễn phí */
  children: number;
  note?: string;
}

const EMPTY: RoomGuests = { guests: 0, children: 0 };
const adultsOf = (rooms: Iterable<RoomGuests>) =>
  [...rooms].reduce((sum, r) => sum + r.guests - r.children, 0);

/**
 * Khách tới sau, khi phòng đã có người ở. Tách riêng khỏi luồng nhận phòng:
 * giữ chỗ trong phòng → thu tiền theo số đêm còn lại → lễ tân xác nhận khách đã vào phòng.
 */
@Injectable()
export class InStayExtraGuestService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly surcharge: ExtraGuestSurchargeService,
  ) {}

  /** Các phòng đang ở của đơn và số chỗ còn lại, đã trừ người đang được giữ chỗ. */
  async getRooms(bookingId: string, actor: Actor) {
    const manager = this.dataSource.manager;
    const booking = await manager.getRepository(Booking).findOne({ where: { id: String(bookingId) } });
    if (!booking) throw new NotFoundException('Không tìm thấy đơn đặt phòng.');
    await assertBookingOperator(manager, booking, actor, 'CHECK_IN');
    const state = await this.loadState(manager, booking);
    return {
      freeAdultSlots: state.freeAdultSlots,
      fee: await this.surcharge.quoteFee(manager, booking, 0),
      rooms: state.inHouse.map((t) => {
        const occupied = state.occupied(t);
        const limit = state.limits.get(String(t.id))!;
        const freeTotal = Math.max(0, limit.maxGuests - occupied.guests);
        return {
          ticketId: String(t.id),
          ticketLabel: t.ticketLabel,
          roomTypeName: t.roomTypeName,
          roomNumber: t.allocatedRoomNumber || null,
          guestCount: occupied.guests,
          maxGuestCount: limit.maxGuests,
          maxAdultCount: limit.maxAdults,
          freeAdults: Math.min(
            freeTotal,
            Math.max(0, limit.maxAdults - (occupied.guests - occupied.children)),
          ),
          freeTotal,
        };
      }),
    };
  }

  /** Người còn thiếu của hóa đơn và trẻ dưới 9 tuổi thì vào phòng luôn; người vượt hóa đơn phải trả phụ thu trước. */
  async addGuests(bookingId: string, input: AddGuestsInput, actor: Actor) {
    const adults = Number(input.adults) || 0;
    const children = Number(input.children) || 0;
    if (adults + children < 1) throw new BadRequestException('Hãy nhập số khách tới ở thêm.');

    const result = await this.dataSource.transaction(async (manager) => {
      const booking = await this.surcharge.lockBooking(manager, bookingId);
      await assertBookingOperator(manager, booking, actor, 'CHECK_IN');
      if (booking.status !== BookingStatus.CHECKED_IN) {
        throw new ConflictException('Chỉ thêm khách theo cách này khi đơn đang có phòng đã nhận khách.');
      }
      const state = await this.loadState(manager, booking);
      const ticket = state.inHouse.find((t) => String(t.id) === String(input.ticketId));
      if (!ticket) throw new ConflictException('Phòng này không còn khách đang ở nên không thêm người được.');

      this.assertFits(ticket, state, adults, children);

      const extra = Math.max(0, adults - state.freeAdultSlots);
      // Người còn thiếu của hóa đơn đã được trả tiền phòng nên vào luôn, không phụ thuộc phiếu nào.
      // Trẻ đi cùng người phải phụ thu thì vào cùng người đó.
      const enterNow = { adults: adults - extra, children: extra > 0 ? 0 : children };
      if (enterNow.adults + enterNow.children > 0) {
        await this.putGuestsInRoom(manager, ticket, state, enterNow.adults, enterNow.children);
        await this.surcharge.addLog(
          manager,
          booking,
          actor.id,
          `Khách tới sau vào ${describeAssignments([assignToRoom(ticket, enterNow.adults, enterNow.children)])}, không phụ thu (${[
            enterNow.adults > 0 ? `${enterNow.adults} khách còn thiếu của hóa đơn` : '',
            enterNow.children > 0 ? `${enterNow.children} trẻ dưới ${CHILD_UNDER_AGE} tuổi` : '',
          ]
            .filter(Boolean)
            .join(', ')}).${input.note?.trim() ? ` ${input.note.trim()}` : ''}`,
        );
      }
      if (extra === 0) return { invoice: null, booking };

      if (state.waiting.some((i) => i.status === ExtraGuestInvoiceStatus.AWAITING_PAYMENT)) {
        throw new ConflictException(
          'Đơn đang có phiếu phụ thu của khách tới sau chưa thanh toán. Hãy xử lý xong phiếu đó trước.',
        );
      }
      const fee = await this.surcharge.quoteFee(manager, booking, 0);
      if (fee && fee.nights < 1) {
        throw new ConflictException(
          'Hôm nay là ngày trả phòng, đơn không còn đêm nào để khách phát sinh ở thêm.',
        );
      }
      if (!fee) throw new ConflictException('Đơn thiếu giá phòng hoặc số đêm nên chưa tính được phụ thu.');
      const sumGuests = (rooms: Iterable<RoomGuests>) => [...rooms].reduce((s, r) => s + r.guests, 0);
      const invoice = await this.surcharge.saveInvoice(manager, booking, actor, fee, {
        kind: ExtraGuestInvoiceKind.IN_STAY,
        bookedGuestCount: sumGuests(state.booked.values()),
        arrivedGuestCount: sumGuests(state.stayed.values()) + adults + children,
        extraGuestCount: extra,
        ticketGuestCounts: null,
        roomAssignments: [assignToRoom(ticket, extra, children)],
        note: input.note,
      });
      return { invoice, booking };
    });

    if (!result.invoice) return { admitted: true, invoice: null };
    this.surcharge.announceIssued(result.invoice, result.booking);
    return { admitted: false, invoice: await this.surcharge.viewInvoice(result.invoice.id) };
  }

  /** Lễ tân xác nhận khách đã trả phụ thu thật sự vào phòng. "Đã thu tiền" chưa có nghĩa là khách đã vào. */
  async admitGuests(invoiceId: string, actor: Actor) {
    await this.dataSource.transaction(async (manager) => {
      const { invoice, booking } = await this.surcharge.lockInvoice(manager, invoiceId);
      await assertBookingOperator(manager, booking, actor, 'CHECK_IN');
      if (invoice.kind !== ExtraGuestInvoiceKind.IN_STAY) {
        throw new ConflictException('Phiếu này được dùng lúc nhận phòng, không cần xác nhận riêng.');
      }
      if (invoice.admittedAt) return;
      if (invoice.status !== ExtraGuestInvoiceStatus.PAID) {
        throw new ConflictException('Khách chưa thanh toán phiếu phụ thu nên chưa vào phòng được.');
      }
      const [assignment] = invoice.roomAssignments || [];
      const state = await this.loadState(manager, booking, String(invoice.id));
      const ticket = state.inHouse.find((t) => String(t.id) === String(assignment?.ticketId));
      if (booking.status !== BookingStatus.CHECKED_IN || !ticket) {
        throw new ConflictException('Phòng đã trả nên khách không vào được nữa. Hãy hủy phiếu để hoàn tiền cho khách.');
      }
      this.assertFits(ticket, state, assignment.adults, assignment.children);
      await this.putGuestsInRoom(manager, ticket, state, assignment.adults, assignment.children);

      invoice.admittedAt = new Date();
      invoice.admittedBy = String(actor.id);
      await manager.getRepository(BookingExtraGuestInvoice).save(invoice);
      await this.surcharge.addLog(
        manager,
        booking,
        actor.id,
        `Khách ở thêm đã vào ${describeAssignments(invoice.roomAssignments)} (phiếu #${invoice.invoiceCode}).`,
      );
    });
    return await this.surcharge.viewInvoice(invoiceId);
  }

  private async loadState(manager: EntityManager, booking: Booking, ignoreInvoiceId?: string) {
    const tickets = await findOrderTickets(manager, booking.id);
    const inHouse = tickets.filter((t) => t.ticketStatus === OrderTicketStatus.CHECKED_IN);
    const booked = bookedRoomGuestsByTicket(tickets, booking.totalGuests);
    const stayed = stayedRoomGuestsByTicket(tickets, booking.totalGuests);
    const invoices = await manager
      .getRepository(BookingExtraGuestInvoice)
      .find({ where: { bookingId: String(booking.id) } });
    // Phiếu đang chờ trả hoặc đã trả mà khách chưa vào vẫn giữ chỗ trong phòng
    const waiting = invoices.filter(
      (i) =>
        i.kind === ExtraGuestInvoiceKind.IN_STAY &&
        i.status !== ExtraGuestInvoiceStatus.CANCELLED &&
        !i.admittedAt &&
        String(i.id) !== ignoreInvoiceId,
    );
    const occupied = (ticket: BookingOrderTicket): RoomGuests =>
      waiting
        .flatMap((i) => i.roomAssignments || [])
        .filter((a) => String(a.ticketId) === String(ticket.id))
        .reduce(
          (sum, a) => ({ guests: sum.guests + a.adults + a.children, children: sum.children + a.children }),
          stayed.get(String(ticket.id)) || EMPTY,
        );

    // Phòng chưa nhận khách thì coi như người của phòng đó vẫn sẽ tới đủ
    const arrivedAdults = adultsOf(
      tickets.map((t) => {
        const id = String(t.id);
        const isDone =
          t.ticketStatus === OrderTicketStatus.CHECKED_IN ||
          t.ticketStatus === OrderTicketStatus.CHECKED_OUT;
        return (isDone ? stayed.get(id) : booked.get(id)) || EMPTY;
      }),
    );
    const paidExtra = invoices
      .filter(isExtraGuestPaidAndUsable)
      .reduce((sum, i) => sum + Number(i.extraGuestCount), 0);
    return {
      inHouse,
      booked,
      stayed,
      waiting,
      occupied,
      limits: await loadRoomLimits(manager, inHouse, booked),
      freeAdultSlots: Math.max(0, adultsOf(booked.values()) + paidExtra - arrivedAdults),
    };
  }

  private assertFits(
    ticket: BookingOrderTicket,
    state: Awaited<ReturnType<InStayExtraGuestService['loadState']>>,
    adults: number,
    children: number,
  ): void {
    const now = state.occupied(ticket);
    const problem = findRoomOccupancyProblem(
      state.limits.get(String(ticket.id))!,
      now.guests - now.children + adults,
      now.children + children,
    );
    if (problem) {
      throw new BadRequestException(
        `Phòng ${ticket.ticketLabel} (${ticket.roomTypeName}) ${problem}. Hãy chọn phòng khác trong đơn còn chỗ; nếu các phòng đều đủ người thì khách cần đặt thêm phòng mới.`,
      );
    }
  }

  private async putGuestsInRoom(
    manager: EntityManager,
    ticket: BookingOrderTicket,
    state: Awaited<ReturnType<InStayExtraGuestService['loadState']>>,
    adults: number,
    children: number,
  ): Promise<void> {
    const now = state.stayed.get(String(ticket.id)) || EMPTY;
    ticket.checkedInGuestCount = now.guests + adults + children;
    ticket.checkedInChildrenCount = now.children + children;
    ticket.version = Number(ticket.version || 1) + 1;
    await manager.getRepository(BookingOrderTicket).save(ticket);
  }
}
