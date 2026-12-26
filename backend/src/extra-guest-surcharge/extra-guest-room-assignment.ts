import type { BookingOrderTicket } from '../bookings/entities/booking-order-ticket.entity';
import type { ArrivedGuestsPlan } from '../bookings/services/stay-guest-count';
import type { ExtraGuestRoomAssignment } from './entities/booking-extra-guest-invoice.entity';

export function assignToRoom(
  ticket: BookingOrderTicket,
  adults: number,
  children: number,
): ExtraGuestRoomAssignment {
  return {
    ticketId: String(ticket.id),
    ticketLabel: ticket.ticketLabel,
    roomTypeName: ticket.roomTypeName,
    roomNumber: ticket.allocatedRoomNumber || null,
    adults,
    children,
  };
}

/** Khách phát sinh nằm ở những phòng có số khách đến nhiều hơn số đã đặt của phòng đó. */
export function findExtraGuestRooms(
  arriving: BookingOrderTicket[],
  plan: ArrivedGuestsPlan,
  extraAdults: number,
  extraChildren: number,
): ExtraGuestRoomAssignment[] {
  let adultsLeft = extraAdults;
  let childrenLeft = extraChildren;
  return arriving.flatMap((ticket) => {
    const next = plan.next.get(String(ticket.id))!;
    const booked = plan.bookedByTicket.get(String(ticket.id)) || { guests: 0, children: 0 };
    const overAdults = next.guests - next.children - (booked.guests - booked.children);
    const adults = Math.min(adultsLeft, Math.max(0, overAdults));
    const children = Math.min(childrenLeft, Math.max(0, next.children - booked.children));
    adultsLeft -= adults;
    childrenLeft -= children;
    return adults + children > 0 ? [assignToRoom(ticket, adults, children)] : [];
  });
}

/** "VE001 - Phòng 305 (1 người)" */
export function describeAssignments(assignments: ExtraGuestRoomAssignment[] | null): string {
  return (assignments || [])
    .map(
      (a) =>
        `${a.ticketLabel}${a.roomNumber ? ` - Phòng ${a.roomNumber}` : ` (${a.roomTypeName})`}: ${a.adults + a.children} người`,
    )
    .join(', ');
}
