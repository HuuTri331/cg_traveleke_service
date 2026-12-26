import { ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { CheckInRoomIncidentService } from '../../booking-presence/checkin-room-incident.service';
import {
  CheckInRoomIncident,
  CheckInRoomIncidentStatus,
} from '../../booking-presence/entities/checkin-room-incident.entity';
import {
  BookingOrderTicket,
  OrderTicketStatus,
} from '../../bookings/entities/booking-order-ticket.entity';
import { Booking, BookingStatus } from '../../bookings/entities/booking.entity';
import { assertBookingOperator } from '../../bookings/services/booking-operation-policy';
import {
  BookingExtraGuestInvoice,
  ExtraGuestInvoiceKind,
  ExtraGuestInvoiceStatus,
} from '../../extra-guest-surcharge/entities/booking-extra-guest-invoice.entity';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { User } from '../../users/entities/user.entity';
import { hasGuestEnteredRoom, PaidBookingCancellationService } from './paid-booking-cancellation.service';

const UNRESOLVED_INCIDENT = [
  CheckInRoomIncidentStatus.REPORTED_AWAITING_MANAGER,
  CheckInRoomIncidentStatus.MANAGER_PAUSED_REMEDIATING,
];
const CAN_STILL_CHECK_IN = [
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.NO_SHOW,
  BookingStatus.CHECKED_IN,
];

/**
 * Phòng gặp sự cố lúc check-in mà không còn phòng cùng hạng nào để đổi:
 * lễ tân lập yêu cầu hoàn tiền phòng đó → khách xác nhận → hủy vé và hoàn tiền như khách tự hủy đơn.
 */
@Injectable()
export class RoomIncidentRefundService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly paidCancellation: PaidBookingCancellationService,
    private readonly incidentService: CheckInRoomIncidentService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  async requestRefund(incidentId: string, note: string | undefined, user: User) {
    const incident = await this.dataSource
      .getRepository(CheckInRoomIncident)
      .findOne({ where: { id: String(incidentId) } });
    if (!incident) throw new NotFoundException('Không tìm thấy hồ sơ sự cố phòng.');

    const reason = `Phòng ${incident.roomTypeName} gặp sự cố và khách sạn không còn phòng trống cùng hạng để đổi${
      note?.trim() ? `. ${note.trim()}` : ''
    }`;
    const result = await this.paidCancellation.createRoomIncidentRefundRequest(
      {
        incidentId: String(incident.id),
        bookingId: String(incident.bookingId),
        reason,
        pickTicketIds: async (manager, booking, tickets) => [
          await this.pickTicket(manager, booking, tickets, String(incident.id), user),
        ],
      },
      user,
    );
    await this.notifyGuest(String(incident.bookingId), String(result.data.id), reason);
    return result;
  }

  async answer(requestId: string, accept: boolean, user: User) {
    return await this.paidCancellation.answerRoomIncidentRefund(requestId, accept, user);
  }

  private async pickTicket(
    manager: EntityManager,
    booking: Booking,
    tickets: BookingOrderTicket[],
    incidentId: string,
    user: User,
  ): Promise<string> {
    await assertBookingOperator(
      manager,
      booking,
      { id: String(user.id), role: user.role },
      'ROOM_INCIDENT',
    );
    const incident = (await manager.getRepository(CheckInRoomIncident).findOne({
      where: { id: incidentId },
      lock: { mode: 'pessimistic_write' },
    }))!;
    if (!UNRESOLVED_INCIDENT.includes(incident.status)) {
      throw new ConflictException(
        `Sự cố phòng #${incident.defectiveRoomNumber} đã xử lý xong nên không lập hoàn tiền được nữa.`,
      );
    }
    if (!CAN_STILL_CHECK_IN.includes(booking.status)) {
      throw new ConflictException('Đơn này đã kết thúc hoặc đã hủy nên không lập hoàn tiền được.');
    }

    const ready = await this.incidentService.findReadySameTypeUnits(
      manager,
      booking,
      String(incident.roomTypeId),
    );
    if (ready.length > 0) {
      throw new ConflictException(
        `Hạng ${incident.roomTypeName} vẫn còn phòng ${ready.map((r) => r.roomNumber).join(', ')} đang trống. Hãy đổi phòng cho khách, không cần hoàn tiền.`,
      );
    }

    const ticket = findIncidentTicket(incident, tickets);
    if (!ticket) {
      throw new ConflictException(
        `Không tìm thấy vé hạng ${incident.roomTypeName} nào của đơn còn chờ nhận phòng.`,
      );
    }
    const hasOtherRooms = tickets.some(
      (t) => t !== ticket && t.ticketStatus !== OrderTicketStatus.CANCELLED,
    );
    if (hasOtherRooms) await this.assertNoExtraGuestInRoom(manager, ticket);
    return String(ticket.id);
  }

  /** Hủy cả đơn thì phụ thu tự được hoàn; chỉ hủy một phòng thì phiếu phụ thu của phòng đó phải hoàn riêng trước. */
  private async assertNoExtraGuestInRoom(
    manager: EntityManager,
    ticket: BookingOrderTicket,
  ): Promise<void> {
    const invoices = await manager.getRepository(BookingExtraGuestInvoice).find({
      where: {
        bookingId: String(ticket.bookingId),
        kind: ExtraGuestInvoiceKind.CHECK_IN,
        status: In([ExtraGuestInvoiceStatus.AWAITING_PAYMENT, ExtraGuestInvoiceStatus.PAID]),
      },
    });
    const booked = Number(ticket.adultsCount || 0) + Number(ticket.childrenCount || 0);
    const invoice = invoices.find((i) =>
      (i.ticketGuestCounts || []).some(
        (c) => String(c.ticketId) === String(ticket.id) && Number(c.guestCount) > booked,
      ),
    );
    if (invoice) {
      throw new ConflictException(
        `Phòng này đang có phiếu phụ thu #${invoice.invoiceCode} cho khách phát sinh. Hãy hủy phiếu đó trước để khách được hoàn cả tiền phụ thu.`,
      );
    }
  }

  private async notifyGuest(bookingId: string, requestId: string, reason: string): Promise<void> {
    if (!this.realtimeGateway) return;
    const booking = await this.dataSource.getRepository(Booking).findOne({ where: { id: bookingId } });
    if (!booking) return;
    this.realtimeGateway.emitSystemNotification({
      id: `room_incident_refund_${requestId}`,
      type: 'warning',
      timestamp: new Date().toISOString(),
      scope: 'PRIVATE',
      userId: String(booking.userId),
      title: `Xác nhận hoàn tiền đơn ${booking.bookingCode}`,
      message: `${reason}. Mời bạn mở đơn để đồng ý hoặc từ chối hoàn tiền.`,
    });
  }
}

function findIncidentTicket(
  incident: CheckInRoomIncident,
  tickets: BookingOrderTicket[],
): BookingOrderTicket | undefined {
  const waiting = tickets.filter(
    (t) => t.ticketStatus !== OrderTicketStatus.CANCELLED && !hasGuestEnteredRoom(t),
  );
  if (incident.ticketId) return waiting.find((t) => String(t.id) === String(incident.ticketId));
  return (
    waiting.find((t) => String(t.allocatedUnitId) === String(incident.defectiveUnitId)) ||
    waiting.find((t) => String(t.roomTypeId) === String(incident.roomTypeId))
  );
}
