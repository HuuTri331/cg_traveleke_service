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
import { runWithDeadlockRetry } from '../../common/database/transaction-retry.helper';
import { BookingPresenceService } from '../../booking-presence/booking-presence.service';
import {
  evaluateBookingArrivalTimeWindow,
  LateArrivalLifecycleService,
  ReleaseExpiredBookingInput,
} from '../../booking-presence/late-arrival-lifecycle.service';
import { evaluateEarlyCheckInUnitEligibility } from '../../booking-presence/early-checkin-lifecycle.service';
import {
  BookingPresenceEvent,
  PresenceActorType,
  PresenceEventType,
} from '../../booking-presence/entities/booking-presence-event.entity';
import {
  HousekeepingTask,
  HousekeepingTaskStatus,
} from '../../housekeeping/entities/housekeeping-task.entity';
import {
  evaluatePhysicalUnitCheckInReadiness,
  PhysicalUnitCheckInReadiness,
  PostCheckoutCleaningService,
} from '../../housekeeping/post-checkout-cleaning.service';
import { formatOrderTicketLabel } from '../../payments/services/multi-room-invoice.service';
import { PropertyClockService } from '../../property-settings/property-clock.service';
import { PropertySettingsService } from '../../property-settings/property-settings.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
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
  RoomUnitOperationalStatus,
} from '../../room-units/entities/room-unit.entity';
import { Room } from '../../rooms/entities/room.entity';
import {
  BookingOrderTicket,
  OrderTicketStatus,
} from '../entities/booking-order-ticket.entity';
import { BookingRoom } from '../entities/booking-room.entity';
import { BookingStatusLog } from '../entities/booking-status-log.entity';
import { Booking, BookingStatus } from '../entities/booking.entity';
import {
  assertBookingOperator,
  assertCommittedEntitlement,
} from './booking-operation-policy';
import {
  ArrivedGuestsInput,
  assertNoWaitingExtraGuests,
  bookedRoomGuestsByTicket,
  loadRoomLimits,
  recordArrivedGuests,
  summarizeOrderGuests,
} from './stay-guest-count';

export interface TicketUnitAssignmentItemInput {
  ticketId: string;
  unitId: string;
}

export interface AllocateOrderTicketsInput {
  assignments?: TicketUnitAssignmentItemInput[];
  autoAssign?: boolean;
  commandId?: string;
}

export interface BatchOrderCheckInInput extends ArrivedGuestsInput {
  assignments?: TicketUnitAssignmentItemInput[];
  autoAssignIfUnassigned?: boolean;
  representativeName?: string;
  note?: string;
  commandId?: string;
}

export interface CompleteWaitingTicketsCheckInInput extends ArrivedGuestsInput {
  ticketIds?: string[];
  note?: string;
  commandId?: string;
}

export interface BatchOrderCheckOutInput {
  ticketIds?: string[];
  note?: string;
  servicePaymentReceiptRef?: string;
  acknowledgeServiceReceivables?: boolean;
  commandId?: string;
}

const POST_PAID_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.CHECKED_IN,
  BookingStatus.COMPLETED,
  BookingStatus.NO_SHOW,
  BookingStatus.CLOSED_NO_SHOW,
];

@Injectable()
export class OrderBatchCheckInService {
  private readonly logger = new Logger(OrderBatchCheckInService.name);

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(BookingRoom)
    private readonly bookingRoomRepo: Repository<BookingRoom>,
    @InjectRepository(BookingOrderTicket)
    private readonly ticketRepo: Repository<BookingOrderTicket>,
    @InjectRepository(RoomUnit)
    private readonly roomUnitRepo: Repository<RoomUnit>,
    @InjectRepository(RoomUnitAllocation)
    private readonly allocationRepo: Repository<RoomUnitAllocation>,
    @InjectRepository(RoomUnitStaySlot)
    private readonly staySlotRepo: Repository<RoomUnitStaySlot>,
    @InjectRepository(HousekeepingTask)
    private readonly housekeepingTaskRepo: Repository<HousekeepingTask>,
    private readonly dataSource: DataSource,
    private readonly propertyClock: PropertyClockService,
    private readonly propertySettings: PropertySettingsService,
    private readonly postCheckoutCleaningService: PostCheckoutCleaningService,
    @Optional()
    private readonly bookingPresenceService?: BookingPresenceService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    private readonly lateArrivalLifecycleService?: LateArrivalLifecycleService,
  ) {}

  /**
   * Tra cứu Hóa đơn gốc từ ID số, Mã hóa đơn (bookingCode) hoặc Mã vé con (BK...-VE001).
   */
  async resolveBookingByOrderOrTicketRef(
    orderIdOrCode: string,
    manager?: EntityManager,
  ): Promise<Booking> {
    const ref = String(orderIdOrCode || '').trim();
    if (!ref) {
      throw new BadRequestException('Mã hóa đơn hoặc mã vé không được để trống.');
    }
    const bRepo = manager ? manager.getRepository(Booking) : this.bookingRepo;
    const tRepo = manager ? manager.getRepository(BookingOrderTicket) : this.ticketRepo;

    let booking: Booking | null = null;
    if (/^\d+$/.test(ref)) {
      booking = await bRepo.findOne({ where: { id: ref } });
    }
    if (!booking) {
      booking = await bRepo.findOne({ where: { bookingCode: ref } });
    }
    if (!booking) {
      const ticket = await tRepo.findOne({ where: { ticketCode: ref } });
      if (ticket) {
        booking = await bRepo.findOne({ where: { id: String(ticket.bookingId) } });
      }
    }
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy hóa đơn hoặc mã vé "${ref}".`);
    }
    return booking;
  }

  private async assertHotelStaffOrCustomerReadAccess(
    booking: Booking,
    actor: { id: string; role: string },
    requireStaff: boolean,
  ): Promise<void> {
    const role = String(actor?.role || '').toUpperCase();
    if (role === 'ADMIN') return;

    if (!requireStaff && (role === 'CUSTOMER' || role === 'USER')) {
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException('Bạn không có quyền xem vé của hóa đơn khách hàng khác.');
      }
      return;
    }

    if (role === 'EMPLOYEE' || role === 'STAFF' || role === 'MANAGER') {
      const rows = await this.dataSource.query(
        `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
        [booking.hotelId, actor.id],
      );
      if (!Array.isArray(rows) || rows.length === 0) {
        throw new ForbiddenException('Bạn không thuộc nhân sự đang hoạt động tại khách sạn này.');
      }
      return;
    }

    throw new ForbiddenException('Bạn không có quyền thực hiện thao tác này.');
  }

  /**
   * Bảo đảm mọi hóa đơn (kể cả đơn cũ tạo trước khi có bảng booking_order_tickets) đều có đủ bộ mã vé VE001..VE00N
   * và đồng bộ số phòng vật lý từ room_unit_allocations nếu lễ tân đã gán phòng trước đó.
   */
  async ensureOrderTicketsSynced(
    booking: Booking,
    manager?: EntityManager,
  ): Promise<BookingOrderTicket[]> {
    const runner = manager || this.dataSource.manager;
    const tRepo = runner.getRepository(BookingOrderTicket);
    const brRepo = runner.getRepository(BookingRoom);
    const roomRepo = runner.getRepository(Room);
    const allocRepo = runner.getRepository(RoomUnitAllocation);
    const unitRepo = runner.getRepository(RoomUnit);

    let tickets = await tRepo.find({
      where: { bookingId: String(booking.id) },
      order: { ticketIndex: 'ASC' },
    });

    const isPostPaid = POST_PAID_BOOKING_STATUSES.includes(booking.status);

    if (tickets.length === 0) {
      const bookingRooms = await brRepo.find({
        where: { bookingId: String(booking.id) },
        order: { id: 'ASC' },
      });

      const roomIds = Array.from(new Set(bookingRooms.map((r) => String(r.roomId))));
      const rooms =
        roomIds.length > 0 ? await roomRepo.find({ where: { id: In(roomIds) } }) : [];
      const roomMap = new Map(rooms.map((r) => [String(r.id), r]));

      const initialStatus =
        booking.status === BookingStatus.COMPLETED
          ? OrderTicketStatus.CHECKED_OUT
          : booking.status === BookingStatus.CHECKED_IN
            ? OrderTicketStatus.CHECKED_IN
            : booking.status === BookingStatus.CANCELLED || booking.status === BookingStatus.REJECTED
              ? OrderTicketStatus.CANCELLED
              : isPostPaid
                ? OrderTicketStatus.ISSUED_PENDING_CHECKIN
                : OrderTicketStatus.PAYMENT_PENDING;

      const lines =
        bookingRooms.length > 0
          ? bookingRooms
          : [
              {
                id: null,
                roomId: '0',
                quantity: Math.max(1, Number(booking.requestedRoomCount || 1)),
                subtotal: booking.estimatedTotal,
              } as unknown as BookingRoom,
            ];

      const totalRoomsCount = lines.reduce(
        (acc, l) => acc + Math.max(1, Number(l.quantity || 1)),
        0,
      );
      const totalInvoicePayable = Math.round(Number(booking.estimatedTotal || 0));
      const baseShare = Math.floor(totalInvoicePayable / Math.max(1, totalRoomsCount));
      const rem = totalInvoicePayable - baseShare * Math.max(1, totalRoomsCount);

      const totalGuests = Math.max(totalRoomsCount, Number(booking.totalGuests || 0));
      let seq = 0;
      const created: BookingOrderTicket[] = [];
      for (const line of lines) {
        const qty = Math.max(1, Number(line.quantity || 1));
        const rm = roomMap.get(String(line.roomId));
        const rmName = rm?.name || `Hạng phòng #${line.roomId}`;
        for (let k = 0; k < qty; k++) {
          const share = seq < rem ? baseShare + 1 : baseShare;
          seq += 1;
          const label = formatOrderTicketLabel(seq);
          const ticket = tRepo.create({
            bookingId: String(booking.id),
            bookingRoomId: line.id ? String(line.id) : null,
            hotelId: String(booking.hotelId),
            ticketIndex: seq,
            ticketLabel: label,
            ticketCode: `${booking.bookingCode}-${label}`,
            roomTypeId: String(line.roomId),
            roomTypeName: rmName,
            allocatedUnitId: null,
            allocatedRoomNumber: null,
            // seq đã tăng ở trên nên vé thứ n nhận phần dư khi n <= số dư
            adultsCount:
              Math.floor(totalGuests / totalRoomsCount) + (seq <= totalGuests % totalRoomsCount ? 1 : 0),
            childrenCount: 0,
            guestName: booking.contactName,
            roomGrossAmount: share.toFixed(2),
            roomDiscountAmount: '0.00',
            roomNetAmount: share.toFixed(2),
            serviceGrossAmount: '0.00',
            serviceDiscountAmount: '0.00',
            serviceNetAmount: '0.00',
            allocatedPayableAmount: share.toFixed(2),
            servicesJson: null,
            ticketStatus: initialStatus,
            checkedInAt:
              initialStatus === OrderTicketStatus.CHECKED_IN ||
              initialStatus === OrderTicketStatus.CHECKED_OUT
                ? booking.actualCheckInAt
                : null,
            checkedInBy: booking.checkInConfirmedBy,
            checkedOutAt:
              initialStatus === OrderTicketStatus.CHECKED_OUT ? booking.actualCheckOutAt : null,
            checkedOutBy: booking.checkOutConfirmedBy,
            version: 1,
          });
          created.push(await tRepo.save(ticket));
        }
      }
      tickets = created;
    }

    // Đồng bộ trạng thái phát hành nếu hóa đơn đã thu tiền và đồng bộ số buồng từ room_unit_allocations nếu có
    const allocations = await allocRepo.find({
      where: {
        bookingId: String(booking.id),
        status: In([
          RoomUnitAllocationStatus.ASSIGNED,
          RoomUnitAllocationStatus.CHECKED_IN,
          RoomUnitAllocationStatus.CHECKED_OUT,
        ]),
      },
      order: { id: 'ASC' },
    });

    const allocUnitIds = Array.from(
      new Set(allocations.map((a) => String(a.roomUnitId)).filter(Boolean)),
    );
    const allocUnits =
      allocUnitIds.length > 0 ? await unitRepo.find({ where: { id: In(allocUnitIds) } }) : [];
    const unitMap = new Map(allocUnits.map((u) => [String(u.id), u]));

    const usedUnitIds = new Set(
      tickets.map((t) => (t.allocatedUnitId ? String(t.allocatedUnitId) : '')).filter(Boolean),
    );
    const unassignedAllocsByType = new Map<string, RoomUnitAllocation[]>();
    for (const a of allocations) {
      if (usedUnitIds.has(String(a.roomUnitId))) continue;
      const rt = String(a.roomTypeId);
      if (!unassignedAllocsByType.has(rt)) unassignedAllocsByType.set(rt, []);
      unassignedAllocsByType.get(rt)!.push(a);
    }

    for (const t of tickets) {
      let dirty = false;
      if (isPostPaid && t.ticketStatus === OrderTicketStatus.PAYMENT_PENDING) {
        t.ticketStatus =
          booking.status === BookingStatus.COMPLETED
            ? OrderTicketStatus.CHECKED_OUT
            : booking.status === BookingStatus.CHECKED_IN
              ? OrderTicketStatus.CHECKED_IN
              : OrderTicketStatus.ISSUED_PENDING_CHECKIN;
        dirty = true;
      }
      if (
        (booking.status === BookingStatus.CANCELLED || booking.status === BookingStatus.REJECTED) &&
        t.ticketStatus !== OrderTicketStatus.CANCELLED
      ) {
        t.ticketStatus = OrderTicketStatus.CANCELLED;
        dirty = true;
      }
      if (t.ticketStatus === OrderTicketStatus.CANCELLED) {
        // Vé đã hủy không được nhận buồng của vé còn hiệu lực
      } else if (!t.allocatedUnitId) {
        const pool = unassignedAllocsByType.get(String(t.roomTypeId));
        const matched = pool?.shift();
        if (matched) {
          const u = unitMap.get(String(matched.roomUnitId));
          t.allocatedUnitId = String(matched.roomUnitId);
          t.allocatedRoomNumber = u?.roomNumber || String(matched.roomUnitId);
          dirty = true;
        }
      } else if (!t.allocatedRoomNumber) {
        const u = unitMap.get(String(t.allocatedUnitId)) ||
          (await unitRepo.findOne({ where: { id: String(t.allocatedUnitId) } }));
        if (u?.roomNumber) {
          t.allocatedRoomNumber = u.roomNumber;
          dirty = true;
        }
      }
      if (dirty) {
        t.version = Number(t.version || 1) + 1;
        await tRepo.save(t);
      }
    }

    return tickets;
  }

  /**
   * Xem danh sách vé thuộc hóa đơn (dùng cho cả Khách hàng chủ đơn và Lễ tân/Quản lý).
   */
  async getOrderTicketsForActor(
    orderIdOrCode: string,
    actor: { id: string; role: string },
  ) {
    const booking = await this.resolveBookingByOrderOrTicketRef(orderIdOrCode);
    await this.assertHotelStaffOrCustomerReadAccess(booking, actor, false);
    const tickets = await this.ensureOrderTicketsSynced(booking);

    const role = String(actor.role || '').toUpperCase();
    const isCustomer = role === 'CUSTOMER' || role === 'USER';
    const settings = await this.propertySettings.getHotelSettings(booking.hotelId);

    const activeTasksMap = await this.loadActiveCleaningTasksByUnit(
      tickets.map((t) => t.allocatedUnitId).filter((x): x is string => Boolean(x)),
    );
    const unitsMap = await this.loadUnitsByIdMap(
      tickets.map((t) => t.allocatedUnitId).filter((x): x is string => Boolean(x)),
    );

    const now = new Date();
    const guestInfo = await this.buildTicketGuestInfo(tickets, booking.totalGuests);
    const shapedTickets = tickets.map((t) => {
      const canRevealRoomNumber =
        !isCustomer ||
        t.ticketStatus === OrderTicketStatus.CHECKED_IN ||
        t.ticketStatus === OrderTicketStatus.CHECKED_OUT ||
        t.ticketStatus === OrderTicketStatus.ARRIVED_WAITING_CLEANING ||
        Boolean(settings.allowGuestRoomNumberReveal);

      const unit = t.allocatedUnitId ? unitsMap.get(String(t.allocatedUnitId)) : undefined;
      const task = t.allocatedUnitId ? activeTasksMap.get(String(t.allocatedUnitId)) : undefined;
      const readiness = unit ? evaluatePhysicalUnitCheckInReadiness(unit, task, now) : null;

      return {
        id: t.id,
        bookingId: t.bookingId,
        ticketIndex: t.ticketIndex,
        ticketLabel: t.ticketLabel,
        ticketCode: t.ticketCode,
        roomTypeId: t.roomTypeId,
        roomTypeName: t.roomTypeName,
        allocatedUnitId: canRevealRoomNumber ? t.allocatedUnitId : null,
        allocatedRoomNumber: canRevealRoomNumber ? t.allocatedRoomNumber : null,
        adultsCount: t.adultsCount,
        childrenCount: t.childrenCount,
        ...guestInfo(t),
        guestName: t.guestName,
        roomGrossAmount: Number(t.roomGrossAmount || 0),
        roomDiscountAmount: Number(t.roomDiscountAmount || 0),
        roomNetAmount: Number(t.roomNetAmount || 0),
        serviceGrossAmount: Number(t.serviceGrossAmount || 0),
        serviceDiscountAmount: Number(t.serviceDiscountAmount || 0),
        serviceNetAmount: Number(t.serviceNetAmount || 0),
        allocatedPayableAmount: Number(t.allocatedPayableAmount || 0),
        services: t.servicesJson || [],
        ticketStatus: t.ticketStatus,
        arrivedWaitingAt: t.arrivedWaitingAt ? t.arrivedWaitingAt.toISOString() : null,
        checkedInAt: t.checkedInAt ? t.checkedInAt.toISOString() : null,
        checkedOutAt: t.checkedOutAt ? t.checkedOutAt.toISOString() : null,
        cleaningInfo:
          readiness && readiness.isInCleaningBuffer
            ? {
                housekeepingState: readiness.housekeepingState,
                blockingStage: readiness.blockingStage,
                cleaningExpectedReadyAt: readiness.cleaningExpectedReadyAt,
                remainingCleaningMinutes: readiness.remainingCleaningMinutes,
                isOverdue70Minutes: readiness.isOverdue70Minutes,
                reason: readiness.reason,
              }
            : null,
      };
    });

    return {
      orderId: booking.id,
      orderCode: booking.bookingCode,
      hotelId: booking.hotelId,
      orderStatus: booking.status,
      checkInAt: booking.checkInAt,
      checkOutAt: booking.checkOutAt,
      totalRooms: booking.requestedRoomCount,
      estimatedTotal: Number(booking.estimatedTotal || 0),
      summary: this.summarizeTickets(tickets, booking.totalGuests),
      tickets: shapedTickets,
    };
  }

  /**
   * Kiểm tra toàn diện điều kiện Check-in hàng loạt của Hóa đơn tại quầy lễ tân (GET /orders/:orderId/check-in-readiness).
   */
  async getOrderCheckInReadiness(
    orderIdOrCode: string,
    actor: { id: string; role: string },
    nowOverride?: Date,
  ) {
    const booking = await this.resolveBookingByOrderOrTicketRef(orderIdOrCode);
    await this.assertHotelStaffOrCustomerReadAccess(booking, actor, true);

    const tickets = await this.ensureOrderTicketsSynced(booking);
    const now = nowOverride ? new Date(nowOverride) : new Date();

    let isFinanciallyCommitted = false;
    let financialBlockReason: string | null = null;
    try {
      await assertCommittedEntitlement(this.dataSource.manager, booking);
      isFinanciallyCommitted = true;
    } catch (err) {
      financialBlockReason =
        err instanceof Error
          ? err.message
          : 'Hóa đơn chưa hoàn tất thanh toán hoặc chưa cam kết giữ chỗ.';
    }

    let canActorOperateCheckIn = false;
    let operatorBlockReason: string | null = null;
    try {
      await assertBookingOperator(this.dataSource.manager, booking, actor, 'CHECK_IN', now);
      canActorOperateCheckIn = true;
    } catch (err) {
      operatorBlockReason =
        err instanceof Error
          ? err.message
          : 'Nhân viên hiện tại chưa được phân quyền thực hiện check-in cho hóa đơn này.';
    }

    // Lấy cấu hình khách sạn để đánh giá mốc 14:00 -> 14:01 trễ -> hạn chót 12:30 ngày cuối & danh sách đêm ở
    const settings = await this.propertySettings.getHotelSettings(booking.hotelId);
    const arrivalWindow = evaluateBookingArrivalTimeWindow(
      {
        checkInAt: booking.checkInAt,
        checkOutAt: booking.checkOutAt,
        actualCheckInAt: booking.actualCheckInAt,
        status: booking.status,
        finalCutoffGraceMinutes: settings?.freeLateCheckoutMinutes ?? 30,
      },
      now,
    );
    const isStayExpired = arrivalWindow.isCheckInBlockedPastCutoff;
    const stayNights = this.propertyClock.enumerateStayNights(
      booking.checkInAt,
      booking.checkOutAt,
      settings.ianaTimezone,
    );

    const requiredTypeIds = Array.from(new Set(tickets.map((t) => String(t.roomTypeId))));
    const allHotelUnits =
      requiredTypeIds.length > 0
        ? await this.roomUnitRepo.find({
            where: {
              hotelId: String(booking.hotelId),
              roomTypeId: In(requiredTypeIds),
            },
            order: { roomNumber: 'ASC' },
          })
        : [];

    const activeTasksMap = await this.loadActiveCleaningTasksByUnit(
      allHotelUnits.map((u) => String(u.id)),
    );

    const occupiedSlots =
      stayNights.length > 0
        ? await this.staySlotRepo.find({
            where: {
              hotelId: String(booking.hotelId),
              stayDate: In(stayNights),
              status: RoomUnitStaySlotStatus.ACTIVE,
            },
          })
        : [];
    const busyByOtherOrderUnitIds = new Set(
      occupiedSlots
        .filter((s) => String(s.bookingId) !== String(booking.id))
        .map((s) => String(s.unitId)),
    );

    const unitReadinessMap = new Map<string, PhysicalUnitCheckInReadiness>();
    for (const u of allHotelUnits) {
      unitReadinessMap.set(
        String(u.id),
        evaluatePhysicalUnitCheckInReadiness(u, activeTasksMap.get(String(u.id)), now),
      );
    }

    // Xếp hạng phòng ứng viên cho từng loại phòng: READY trước -> CLEANING 50 phút sau (loại phòng đã có khách đơn khác hoặc OUT_OF_ORDER/UNVERIFIED)
    const candidatesByRoomType = new Map<
      string,
      Array<{
        unitId: string;
        roomNumber: string;
        floor: string | null;
        housekeepingState: string;
        isReadyForHandover: boolean;
        isInCleaningBuffer: boolean;
        remainingCleaningMinutes: number;
        cleaningExpectedReadyAt: string | null;
        reason: string | null;
      }>
    >();

    for (const rtId of requiredTypeIds) {
      const candidates = allHotelUnits
        .filter((u) => {
          if (String(u.roomTypeId) !== rtId) return false;
          if (busyByOtherOrderUnitIds.has(String(u.id))) return false;
          if (u.verificationStatus === 'UNVERIFIED') return false;
          if (
            u.operationalStatus !== RoomUnitOperationalStatus.ACTIVE &&
            u.operationalStatus !== RoomUnitOperationalStatus.IN_SERVICE
          ) {
            return false;
          }
          return true;
        })
        .map((u) => {
          const rd = unitReadinessMap.get(String(u.id))!;
          return {
            unitId: String(u.id),
            roomNumber: u.roomNumber,
            floor: u.floor,
            housekeepingState: rd.housekeepingState,
            isReadyForHandover: rd.isReadyForHandover,
            isInCleaningBuffer: rd.isInCleaningBuffer,
            remainingCleaningMinutes: rd.remainingCleaningMinutes,
            cleaningExpectedReadyAt: rd.cleaningExpectedReadyAt,
            reason: rd.reason,
          };
        })
        .sort((a, b) => {
          if (a.isReadyForHandover !== b.isReadyForHandover) {
            return a.isReadyForHandover ? -1 : 1;
          }
          if (a.remainingCleaningMinutes !== b.remainingCleaningMinutes) {
            return a.remainingCleaningMinutes - b.remainingCleaningMinutes;
          }
          return a.roomNumber.localeCompare(b.roomNumber, 'en', { numeric: true });
        });

      candidatesByRoomType.set(rtId, candidates);
    }

    // Gợi ý tự động gán buồng vật lý cho các vé chưa có số buồng (không trùng buồng giữa các vé cùng đơn)
    const claimedUnitIds = new Set<string>(
      tickets
        .filter((t) => t.ticketStatus !== OrderTicketStatus.CANCELLED && t.allocatedUnitId)
        .map((t) => String(t.allocatedUnitId)),
    );
    const suggestedAssignments: Record<string, { unitId: string; roomNumber: string; isReady: boolean }> = {};
    for (const t of tickets) {
      if (t.ticketStatus === OrderTicketStatus.CANCELLED || t.allocatedUnitId) continue;
      const pool = candidatesByRoomType.get(String(t.roomTypeId)) || [];
      const pick = pool.find((c) => !claimedUnitIds.has(c.unitId));
      if (pick) {
        claimedUnitIds.add(pick.unitId);
        suggestedAssignments[String(t.id)] = {
          unitId: pick.unitId,
          roomNumber: pick.roomNumber,
          isReady: pick.isReadyForHandover,
        };
      }
    }

    let readyNowCount = 0;
    let waitingCleaningCount = 0;
    let alreadyCheckedInCount = 0;
    let unassignedCount = 0;
    let checkedOutCount = 0;
    let cancelledCount = 0;

    const ticketItems = tickets.map((t) => {
      if (t.ticketStatus === OrderTicketStatus.CANCELLED) {
        cancelledCount += 1;
        return {
          ticketId: t.id,
          ticketIndex: t.ticketIndex,
          ticketLabel: t.ticketLabel,
          ticketCode: t.ticketCode,
          roomTypeId: t.roomTypeId,
          roomTypeName: t.roomTypeName,
          guestName: t.guestName,
          adultsCount: t.adultsCount,
          childrenCount: t.childrenCount,
          allocatedPayableAmount: Number(t.allocatedPayableAmount || 0),
          allocatedUnitId: t.allocatedUnitId,
          allocatedRoomNumber: t.allocatedRoomNumber,
          ticketStatus: t.ticketStatus,
          readinessCategory: 'CANCELLED' as const,
          unitReadiness: null,
          suggestedUnit: null,
        };
      }

      if (t.ticketStatus === OrderTicketStatus.CHECKED_OUT) {
        checkedOutCount += 1;
        return {
          ticketId: t.id,
          ticketIndex: t.ticketIndex,
          ticketLabel: t.ticketLabel,
          ticketCode: t.ticketCode,
          roomTypeId: t.roomTypeId,
          roomTypeName: t.roomTypeName,
          guestName: t.guestName,
          adultsCount: t.adultsCount,
          childrenCount: t.childrenCount,
          allocatedPayableAmount: Number(t.allocatedPayableAmount || 0),
          allocatedUnitId: t.allocatedUnitId,
          allocatedRoomNumber: t.allocatedRoomNumber,
          ticketStatus: t.ticketStatus,
          readinessCategory: 'CHECKED_OUT' as const,
          unitReadiness: null,
          suggestedUnit: null,
        };
      }

      if (t.ticketStatus === OrderTicketStatus.CHECKED_IN) {
        alreadyCheckedInCount += 1;
        return {
          ticketId: t.id,
          ticketIndex: t.ticketIndex,
          ticketLabel: t.ticketLabel,
          ticketCode: t.ticketCode,
          roomTypeId: t.roomTypeId,
          roomTypeName: t.roomTypeName,
          guestName: t.guestName,
          adultsCount: t.adultsCount,
          childrenCount: t.childrenCount,
          allocatedPayableAmount: Number(t.allocatedPayableAmount || 0),
          allocatedUnitId: t.allocatedUnitId,
          allocatedRoomNumber: t.allocatedRoomNumber,
          checkedInAt: t.checkedInAt ? t.checkedInAt.toISOString() : null,
          ticketStatus: t.ticketStatus,
          readinessCategory: 'ALREADY_CHECKED_IN' as const,
          unitReadiness: t.allocatedUnitId ? unitReadinessMap.get(String(t.allocatedUnitId)) || null : null,
          suggestedUnit: null,
        };
      }

      const hotelHasDeclaredUnitsForType = allHotelUnits.some(
        (u) => String(u.roomTypeId) === String(t.roomTypeId),
      );

      if (!t.allocatedUnitId) {
        if (!hotelHasDeclaredUnitsForType) {
          readyNowCount += 1;
          return {
            ticketId: t.id,
            ticketIndex: t.ticketIndex,
            ticketLabel: t.ticketLabel,
            ticketCode: t.ticketCode,
            roomTypeId: t.roomTypeId,
            roomTypeName: t.roomTypeName,
            guestName: t.guestName,
            adultsCount: t.adultsCount,
            childrenCount: t.childrenCount,
            allocatedPayableAmount: Number(t.allocatedPayableAmount || 0),
            allocatedUnitId: null,
            allocatedRoomNumber: null,
            ticketStatus: t.ticketStatus,
            readinessCategory: 'READY_NOW' as const,
            unitReadiness: null,
            suggestedUnit: null,
          };
        }

        unassignedCount += 1;
        return {
          ticketId: t.id,
          ticketIndex: t.ticketIndex,
          ticketLabel: t.ticketLabel,
          ticketCode: t.ticketCode,
          roomTypeId: t.roomTypeId,
          roomTypeName: t.roomTypeName,
          guestName: t.guestName,
          adultsCount: t.adultsCount,
          childrenCount: t.childrenCount,
          allocatedPayableAmount: Number(t.allocatedPayableAmount || 0),
          allocatedUnitId: null,
          allocatedRoomNumber: null,
          ticketStatus: t.ticketStatus,
          readinessCategory: 'NEEDS_UNIT_ASSIGNMENT' as const,
          unitReadiness: null,
          suggestedUnit: suggestedAssignments[String(t.id)] || null,
        };
      }

      const rd = unitReadinessMap.get(String(t.allocatedUnitId));
      if (!rd || rd.isReadyForHandover) {
        readyNowCount += 1;
        return {
          ticketId: t.id,
          ticketIndex: t.ticketIndex,
          ticketLabel: t.ticketLabel,
          ticketCode: t.ticketCode,
          roomTypeId: t.roomTypeId,
          roomTypeName: t.roomTypeName,
          guestName: t.guestName,
          adultsCount: t.adultsCount,
          childrenCount: t.childrenCount,
          allocatedPayableAmount: Number(t.allocatedPayableAmount || 0),
          allocatedUnitId: t.allocatedUnitId,
          allocatedRoomNumber: t.allocatedRoomNumber,
          arrivedWaitingAt: t.arrivedWaitingAt ? t.arrivedWaitingAt.toISOString() : null,
          ticketStatus: t.ticketStatus,
          readinessCategory: 'READY_NOW' as const,
          unitReadiness: rd || null,
          suggestedUnit: null,
        };
      }

      if (rd.isInCleaningBuffer) {
        waitingCleaningCount += 1;
        return {
          ticketId: t.id,
          ticketIndex: t.ticketIndex,
          ticketLabel: t.ticketLabel,
          ticketCode: t.ticketCode,
          roomTypeId: t.roomTypeId,
          roomTypeName: t.roomTypeName,
          guestName: t.guestName,
          adultsCount: t.adultsCount,
          childrenCount: t.childrenCount,
          allocatedPayableAmount: Number(t.allocatedPayableAmount || 0),
          allocatedUnitId: t.allocatedUnitId,
          allocatedRoomNumber: t.allocatedRoomNumber,
          arrivedWaitingAt: t.arrivedWaitingAt ? t.arrivedWaitingAt.toISOString() : null,
          ticketStatus: t.ticketStatus,
          readinessCategory: 'CLEANING_50M_WAIT' as const,
          unitReadiness: rd,
          suggestedUnit: null,
        };
      }

      return {
        ticketId: t.id,
        ticketIndex: t.ticketIndex,
        ticketLabel: t.ticketLabel,
        ticketCode: t.ticketCode,
        roomTypeId: t.roomTypeId,
        roomTypeName: t.roomTypeName,
        guestName: t.guestName,
        adultsCount: t.adultsCount,
        childrenCount: t.childrenCount,
        allocatedPayableAmount: Number(t.allocatedPayableAmount || 0),
        allocatedUnitId: t.allocatedUnitId,
        allocatedRoomNumber: t.allocatedRoomNumber,
        ticketStatus: t.ticketStatus,
        readinessCategory: 'BLOCKED_OPERATIONAL' as const,
        unitReadiness: rd,
        suggestedUnit: null,
      };
    });

    const totalActiveTickets = tickets.length - cancelledCount;
    const guestInfo = await this.buildTicketGuestInfo(tickets, booking.totalGuests);

    return {
      orderId: booking.id,
      orderCode: booking.bookingCode,
      hotelId: booking.hotelId,
      contactName: booking.contactName,
      contactPhone: booking.contactPhone,
      totalGuests: booking.totalGuests,
      orderStatus: booking.status,
      checkInAt: booking.checkInAt,
      checkOutAt: booking.checkOutAt,
      isFinanciallyCommitted,
      financialBlockReason,
      canActorOperateCheckIn,
      operatorBlockReason,
      isStayExpired,
      arrivalWindow,
      summary: {
        totalTickets: tickets.length,
        totalActiveTickets,
        alreadyCheckedInCount,
        readyNowCount,
        waitingCleaningCount,
        unassignedCount,
        checkedOutCount,
        cancelledCount,
        ...summarizeOrderGuests(tickets, booking.totalGuests),
      },
      tickets: ticketItems.map((item, i) => ({
        ...item,
        checkedInAt: tickets[i].checkedInAt,
        ...guestInfo(tickets[i]),
      })),
      candidatesByRoomType: Object.fromEntries(candidatesByRoomType.entries()),
    };
  }

  /**
   * Gán phòng vật lý cụ thể cho từng mã vé VE001 -> 301, VE002 -> 302, VE003 -> 801 trong hóa đơn.
   */
  async allocateOrderTicketUnits(
    orderIdOrCode: string,
    dto: AllocateOrderTicketsInput,
    actor: { id: string; role: string },
  ) {
    const resolved = await this.resolveBookingByOrderOrTicketRef(orderIdOrCode);
    await this.assertHotelStaffOrCustomerReadAccess(resolved, actor, true);

    return await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const booking = await manager
          .getRepository(Booking)
          .createQueryBuilder('b')
          .setLock('pessimistic_write')
          .where('b.id = :id', { id: String(resolved.id) })
          .getOne();
        if (!booking) throw new NotFoundException('Không tìm thấy hóa đơn.');

        await assertBookingOperator(manager, booking, actor, 'ASSIGN_ROOM');
        await assertCommittedEntitlement(manager, booking);

        const tickets = await this.ensureOrderTicketsSynced(booking, manager);
        await this.applyTicketUnitAssignmentsInTx(manager, booking, tickets, dto, actor.id);

        return await this.getOrderCheckInReadiness(booking.id, actor);
      },
      { contextName: 'OrderBatchCheckInService.allocateOrderTicketUnits' },
    );
  }

  /**
   * CHECK-IN HÀNG LOẠT TOÀN BỘ PHÒNG TRONG HÓA ĐƠN (POST /orders/:orderId/batch-check-in):
   * - Nhận phòng ngay (CHECKED_IN) cho tất cả các vé mà buồng vật lý đã sẵn sàng (READY).
   * - Nếu trong đơn 4–5 phòng có 1–2 phòng vừa trả khách trước và đang trong khoảng đệm dọn vệ sinh 50 phút (CLEANING/DIRTY/CLEAN),
   *   hệ thống giao ngay các phòng đã sạch cho đoàn vào ở trước, đồng thời chuyển 1–2 phòng đang dọn sang
   *   ARRIVED_WAITING_CLEANING ("Khách đã đến · Đang chờ dọn phòng 50 phút") và giữ khóa nguyên số phòng đó cho khách!
   */
  async executeBatchOrderCheckIn(
    orderIdOrCode: string,
    dto: BatchOrderCheckInInput,
    actor: { id: string; role: string },
    nowOverride?: Date,
  ) {
    const resolved = await this.resolveBookingByOrderOrTicketRef(orderIdOrCode);
    await this.assertHotelStaffOrCustomerReadAccess(resolved, actor, true);

    const txResult = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const ticketRepo = manager.getRepository(BookingOrderTicket);
        const allocRepo = manager.getRepository(RoomUnitAllocation);
        const unitRepo = manager.getRepository(RoomUnit);
        const taskRepo = manager.getRepository(HousekeepingTask);
        const presenceRepo = manager.getRepository(BookingPresenceEvent);
        const logRepo = manager.getRepository(BookingStatusLog);

        const booking = await bookingRepo
          .createQueryBuilder('b')
          .setLock('pessimistic_write')
          .where('b.id = :id', { id: String(resolved.id) })
          .getOne();
        if (!booking) throw new NotFoundException('Không tìm thấy hóa đơn đặt phòng.');

        if (booking.status === BookingStatus.CANCELLED || booking.status === BookingStatus.REJECTED) {
          throw new ConflictException('Hóa đơn đã hủy, không thể thực hiện check-in.');
        }
        if (booking.status === BookingStatus.COMPLETED) {
          throw new ConflictException('Hóa đơn đã hoàn tất trả phòng, không thể check-in lại.');
        }
        if (booking.status === BookingStatus.CLOSED_NO_SHOW) {
          throw new ConflictException(
            'PAST_FINAL_CUTOFF_ALREADY_RELEASED: Hóa đơn đã quá hạn chót 12:30 ngày cuối và đã được hoàn trả phòng về trạng thái trống.',
          );
        }

        const now = nowOverride ? new Date(nowOverride) : new Date();
        const settingsForCutoff = await this.propertySettings
          .getHotelSettings(booking.hotelId)
          .catch(() => null);
        const arrivalWindow = evaluateBookingArrivalTimeWindow(
          {
            checkInAt: booking.checkInAt,
            checkOutAt: booking.checkOutAt,
            actualCheckInAt: booking.actualCheckInAt,
            status: booking.status,
            finalCutoffGraceMinutes: settingsForCutoff?.freeLateCheckoutMinutes ?? 30,
          },
          now,
        );
        if (arrivalWindow.isCheckInBlockedPastCutoff) {
          throw new ConflictException(
            `PAST_FINAL_CHECKIN_CUTOFF: Đã quá hạn chót nhận phòng lúc ${new Date(
              arrivalWindow.finalCheckInCutoffAtIso,
            ).toLocaleString('vi-VN')} (quá 12:30 ngày lưu trú hạn chót). Hệ thống đã tự động khóa nhận phòng — nhân viên lễ tân vui lòng thực hiện thủ tục Check-out hoàn trả phòng về trạng thái trống.`,
          );
        }

        await assertCommittedEntitlement(manager, booking);
        await assertBookingOperator(manager, booking, actor, 'CHECK_IN', now);

        const tickets = await this.ensureOrderTicketsSynced(booking, manager);

        // Chống gửi lặp cùng commandId
        const cmdId = dto.commandId?.trim() || null;
        if (cmdId && tickets.length > 0 && tickets.every((t) => t.lastCommandId === cmdId)) {
          return {
            booking,
            tickets,
            newlyCheckedInTickets: [] as BookingOrderTicket[],
            waitingCleaningTickets: tickets.filter(
              (t) => t.ticketStatus === OrderTicketStatus.ARRIVED_WAITING_CLEANING,
            ),
            waitingReadinessByTicketId: new Map<string, PhysicalUnitCheckInReadiness>(),
            isIdempotentReplay: true,
          };
        }

        // Áp dụng phân phòng vật lý ngay trong thao tác check-in hàng loạt nếu lễ tân chọn buồng hoặc bật autoAssignIfUnassigned
        if (
          (Array.isArray(dto.assignments) && dto.assignments.length > 0) ||
          dto.autoAssignIfUnassigned
        ) {
          await this.applyTicketUnitAssignmentsInTx(
            manager,
            booking,
            tickets,
            {
              assignments: dto.assignments,
              autoAssign: dto.autoAssignIfUnassigned,
              commandId: cmdId ? `${cmdId}:alloc` : undefined,
            },
            actor.id,
          );
        }

        const activeTickets = tickets.filter(
          (t) => t.ticketStatus !== OrderTicketStatus.CANCELLED,
        );
        if (activeTickets.length === 0) {
          throw new ConflictException('Hóa đơn không còn vé hợp lệ nào để nhận phòng.');
        }

        const pendingHandoverTickets = activeTickets.filter(
          (t) =>
            t.ticketStatus === OrderTicketStatus.ISSUED_PENDING_CHECKIN ||
            t.ticketStatus === OrderTicketStatus.ARRIVED_WAITING_CLEANING,
        );

        // Nếu toàn bộ vé hợp lệ đều đã CHECKED_IN trước đó -> trả về idempotent an toàn
        if (
          pendingHandoverTickets.length === 0 &&
          activeTickets.every((t) => t.ticketStatus === OrderTicketStatus.CHECKED_IN)
        ) {
          return {
            booking,
            tickets,
            newlyCheckedInTickets: [] as BookingOrderTicket[],
            waitingCleaningTickets: [] as BookingOrderTicket[],
            waitingReadinessByTicketId: new Map<string, PhysicalUnitCheckInReadiness>(),
            isIdempotentReplay: true,
          };
        }

        const requiredTypeIds = Array.from(new Set(pendingHandoverTickets.map((t) => String(t.roomTypeId))));
        const declaredHotelUnits =
          requiredTypeIds.length > 0
            ? await unitRepo.find({
                where: {
                  hotelId: String(booking.hotelId),
                  roomTypeId: In(requiredTypeIds),
                },
              })
            : [];
        const hasDeclaredUnitsByType = new Set(
          declaredHotelUnits.map((u) => String(u.roomTypeId)),
        );

        // Kiểm tra vé nào thuộc hạng phòng có buồng vật lý nhưng chưa chọn số phòng
        const missingRoomTickets = pendingHandoverTickets.filter(
          (t) => hasDeclaredUnitsByType.has(String(t.roomTypeId)) && !t.allocatedUnitId,
        );
        if (missingRoomTickets.length > 0) {
          throw new ConflictException(
            `ROOM_UNIT_ALLOCATION_REQUIRED: Vui lòng chọn số phòng vật lý cho vé ${missingRoomTickets
              .map((t) => `${t.ticketLabel} (${t.roomTypeName})`)
              .join(', ')} trước khi xác nhận check-in hàng loạt.`,
          );
        }

        await recordArrivedGuests(manager, booking, tickets, pendingHandoverTickets, dto);

        const assignedUnitIds = Array.from(
          new Set(
            pendingHandoverTickets
              .map((t) => (t.allocatedUnitId ? String(t.allocatedUnitId) : ''))
              .filter(Boolean),
          ),
        );
        const lockedUnits =
          assignedUnitIds.length > 0
            ? await unitRepo
                .createQueryBuilder('u')
                .setLock('pessimistic_write')
                .where('u.id IN (:...ids)', { ids: assignedUnitIds })
                .orderBy('u.id', 'ASC')
                .getMany()
            : [];
        const unitMap = new Map(lockedUnits.map((u) => [String(u.id), u]));
        const activeTasksMap = await this.loadActiveCleaningTasksByUnit(assignedUnitIds, manager);

        const newlyCheckedInTickets: BookingOrderTicket[] = [];
        const waitingCleaningTickets: BookingOrderTicket[] = [];
        const waitingReadinessByTicketId = new Map<string, PhysicalUnitCheckInReadiness>();

        for (const ticket of pendingHandoverTickets) {
          if (!ticket.allocatedUnitId) {
            // Hạng phòng chưa khai báo danh sách buồng vật lý -> cho phép nhận vé trực tiếp
            ticket.ticketStatus = OrderTicketStatus.CHECKED_IN;
            ticket.checkedInAt = now;
            ticket.checkedInBy = actor.id;
            ticket.lastCommandId = cmdId;
            ticket.version = Number(ticket.version || 1) + 1;
            await ticketRepo.save(ticket);
            newlyCheckedInTickets.push(ticket);
            continue;
          }

          const unit = unitMap.get(String(ticket.allocatedUnitId));
          if (!unit) {
            throw new ConflictException(
              `Không tìm thấy phòng vật lý đã gán cho vé ${ticket.ticketLabel}.`,
            );
          }

          const task = activeTasksMap.get(String(unit.id));
          let readiness = evaluatePhysicalUnitCheckInReadiness(unit, task, now);

          // Nếu khách đoàn đến Check-in SỚM trước giờ hiệu lực (now < booking.checkInAt), bắt buộc kiểm tra thêm giãn cách 50 phút kể từ lúc khách trước Check-out
          if (readiness.isReadyForHandover && now.getTime() < new Date(booking.checkInAt).getTime()) {
            const earlyEval = evaluateEarlyCheckInUnitEligibility(
              {
                bookingCheckInAt: booking.checkInAt,
                unit,
                activeCleaningTask: task || null,
                cleaningBufferMinutes:
                  (settingsForCutoff as { cleaningBufferMinutes?: number } | null)
                    ?.cleaningBufferMinutes ?? 50,
              },
              now,
            );
            if (!earlyEval.canEarlyCheckInNow) {
              if (
                earlyEval.outcome === 'WAIT_50M_POST_CHECKOUT_CLEANING' ||
                earlyEval.outcome === 'WAIT_HOUSEKEEPING_FINISH_AFTER_50M'
              ) {
                readiness = {
                  ...readiness,
                  isReadyForHandover: false,
                  isInCleaningBuffer: true,
                  blockingStage: 'CLEANING_50M_BUFFER',
                  cleaningExpectedReadyAt: earlyEval.earliestEarlyCheckInAtIso,
                  remainingCleaningMinutes: earlyEval.remainingWaitMinutes,
                  reason: earlyEval.reason,
                };
              } else {
                throw new ConflictException(earlyEval.reason);
              }
            }
          }

          if (!readiness.isReadyForHandover && !readiness.isInCleaningBuffer) {
            throw new ConflictException(
              readiness.reason ||
                `Phòng #${unit.roomNumber} (${ticket.ticketLabel}) đang khóa bảo trì hoặc chưa xác minh kiểm định.`,
            );
          }

          if (readiness.isReadyForHandover) {
            // PHÒNG ĐÃ SẠCH SẴN SÀNG -> BÀN GIAO NGAY LẬP TỨC!
            ticket.ticketStatus = OrderTicketStatus.CHECKED_IN;
            ticket.checkedInAt = now;
            ticket.checkedInBy = actor.id;
            ticket.cleaningTaskId = null;
            ticket.lastCommandId = cmdId;
            ticket.version = Number(ticket.version || 1) + 1;
            await ticketRepo.save(ticket);
            newlyCheckedInTickets.push(ticket);

            await allocRepo.update(
              {
                bookingId: String(booking.id),
                roomUnitId: String(unit.id),
                status: RoomUnitAllocationStatus.ASSIGNED,
              },
              {
                status: RoomUnitAllocationStatus.CHECKED_IN,
                checkedInAt: now,
              },
            );
          } else {
            // PHÒNG ĐANG TRONG KHOẢNG ĐỆM DỌN DẸP 50 PHÚT SAU TRẢ PHÒNG -> KHÁCH ĐÃ ĐẾN, CHỜ DỌN XONG MỚI GIAO!
            ticket.ticketStatus = OrderTicketStatus.ARRIVED_WAITING_CLEANING;
            ticket.arrivedWaitingAt = ticket.arrivedWaitingAt || now;
            ticket.cleaningTaskId = readiness.cleaningTaskId;
            ticket.lastCommandId = cmdId;
            ticket.version = Number(ticket.version || 1) + 1;
            await ticketRepo.save(ticket);
            waitingCleaningTickets.push(ticket);
            waitingReadinessByTicketId.set(String(ticket.id), readiness);

            // Đẩy ưu tiên URGENT và gắn đơn khách đang chờ vào phiếu dọn buồng
            if (task) {
              task.priority = 'URGENT';
              task.nextArrivalBookingId = String(booking.id);
              await taskRepo.save(task);
            }
          }
        }

        const totalCheckedInNow = activeTickets.filter(
          (t) => t.ticketStatus === OrderTicketStatus.CHECKED_IN,
        ).length;
        const totalWaitingNow = activeTickets.filter(
          (t) => t.ticketStatus === OrderTicketStatus.ARRIVED_WAITING_CLEANING,
        ).length;

        const prevBookingStatus = booking.status;

        if (totalCheckedInNow > 0) {
          const isFromNoShow = prevBookingStatus === BookingStatus.NO_SHOW;
          booking.status = BookingStatus.CHECKED_IN;
          booking.actualCheckInAt = booking.actualCheckInAt || now;
          booking.checkInConfirmedBy = booking.checkInConfirmedBy || actor.id;
          booking.presenceVersion = Number(booking.presenceVersion || 1) + 1;
          if (isFromNoShow || arrivalWindow.lateMinutes > 0) {
            booking.lateCheckInRecoveredAt = booking.lateCheckInRecoveredAt || now;
          }
          if (totalWaitingNow > 0) {
            booking.lateArrivalNote = `Đã nhận trước ${totalCheckedInNow}/${activeTickets.length} phòng; còn ${totalWaitingNow} phòng (${waitingCleaningTickets
              .map((t) => `${t.ticketLabel} - P.${t.allocatedRoomNumber}`)
              .join(', ')}) đang chờ dọn vệ sinh 50 phút.`;
          } else {
            booking.lateArrivalNote = null;
          }
          await bookingRepo.save(booking);

          const checkedInSummary = newlyCheckedInTickets
            .map(
              (t) =>
                `${t.ticketLabel} (${t.roomTypeName}${
                  t.allocatedRoomNumber ? ` - P.${t.allocatedRoomNumber}` : ''
                })`,
            )
            .join(', ');
          const waitingSummary =
            waitingCleaningTickets.length > 0
              ? ` · Đang chờ dọn vệ sinh 50 phút: ${waitingCleaningTickets
                  .map((t) => `${t.ticketLabel} (P.${t.allocatedRoomNumber})`)
                  .join(', ')}`
              : '';

          await presenceRepo.save(
            presenceRepo.create({
              bookingId: booking.id,
              hotelId: booking.hotelId,
              fromStatus: prevBookingStatus,
              toStatus: BookingStatus.CHECKED_IN,
              actorType: PresenceActorType.USER,
              actorId: actor.id,
              eventType:
                prevBookingStatus === BookingStatus.NO_SHOW || arrivalWindow.lateMinutes > 0
                  ? PresenceEventType.LATE_CHECK_IN_RECOVERED
                  : PresenceEventType.ARRIVAL_CONFIRMED,
              lateMinutes: arrivalWindow.lateMinutes,
              reason:
                dto.note?.trim() ||
                `Check-in hàng loạt hóa đơn (${totalCheckedInNow}/${activeTickets.length} phòng đã giao: ${checkedInSummary}${waitingSummary})`,
              idempotencyKey: cmdId,
              occurredAt: now,
            }),
          );

          await logRepo.save(
            logRepo.create({
              bookingId: booking.id,
              changedBy: actor.id,
              actorType: 'USER',
              oldStatus: prevBookingStatus,
              newStatus: BookingStatus.CHECKED_IN,
              note:
                dto.note?.trim() ||
                `Check-in đoàn theo hóa đơn: Đã giao ${totalCheckedInNow}/${activeTickets.length} phòng (${checkedInSummary})${waitingSummary}`,
            }),
          );
        } else {
          // Trường hợp TẤT CẢ các phòng trong hóa đơn đều đang trong 50 phút dọn dẹp -> Ghi nhận khách đã có mặt, giữ khóa phòng, không biến thành No-show
          if (
            booking.status === BookingStatus.PENDING ||
            booking.status === BookingStatus.NO_SHOW
          ) {
            booking.status = BookingStatus.CONFIRMED;
            booking.confirmedAt = booking.confirmedAt || now;
          }
          booking.lateArrivalExpectedAt = now;
          booking.lateArrivalNote = `Khách đã có mặt tại quầy, đang chờ dọn vệ sinh 50 phút cho ${waitingCleaningTickets
            .map((t) => `${t.ticketLabel} (P.${t.allocatedRoomNumber})`)
            .join(', ')}.`;
          booking.presenceVersion = Number(booking.presenceVersion || 1) + 1;
          await bookingRepo.save(booking);

          await logRepo.save(
            logRepo.create({
              bookingId: booking.id,
              changedBy: actor.id,
              actorType: 'USER',
              oldStatus: prevBookingStatus,
              newStatus: booking.status,
              note: `Khách đoàn đã đến quầy nhận phòng nhưng ${waitingCleaningTickets.length} phòng (${waitingCleaningTickets
                .map((t) => `P.${t.allocatedRoomNumber}`)
                .join(', ')}) đang trong khoảng đệm dọn vệ sinh 50 phút. Đã ghi nhận khách chờ nhận phòng.`,
            }),
          );
        }

        return {
          booking,
          tickets,
          newlyCheckedInTickets,
          waitingCleaningTickets,
          waitingReadinessByTicketId,
          isIdempotentReplay: false,
        };
      },
      { contextName: 'OrderBatchCheckInService.executeBatchOrderCheckIn' },
    );

    if (this.realtimeGateway && !txResult.isIdempotentReplay) {
      try {
        this.realtimeGateway.emitBookingStatusChanged({
          id: txResult.booking.id,
          bookingCode: txResult.booking.bookingCode,
          hotelId: txResult.booking.hotelId,
          userId: txResult.booking.userId,
          oldStatus: BookingStatus.CONFIRMED,
          newStatus: txResult.booking.status,
          changedAt: new Date().toISOString(),
          note:
            txResult.waitingCleaningTickets.length > 0
              ? `Đã giao ${txResult.newlyCheckedInTickets.length} phòng, còn ${txResult.waitingCleaningTickets.length} phòng đang chờ dọn vệ sinh 50 phút`
              : `Đã hoàn tất check-in hàng loạt toàn bộ phòng của hóa đơn`,
        });
      } catch {}
    }

    const activeCount = txResult.tickets.filter(
      (t) => t.ticketStatus !== OrderTicketStatus.CANCELLED,
    ).length;
    const totalCheckedIn = txResult.tickets.filter(
      (t) => t.ticketStatus === OrderTicketStatus.CHECKED_IN,
    ).length;
    const totalWaiting = txResult.waitingCleaningTickets.length;

    const outcome =
      totalWaiting === 0
        ? ('ALL_CHECKED_IN' as const)
        : totalCheckedIn > 0
          ? ('PARTIAL_CHECKED_IN_WAITING_CLEANING' as const)
          : ('ALL_WAITING_CLEANING' as const);

    const waitingDetails = txResult.waitingCleaningTickets.map((t) => {
      const rd = txResult.waitingReadinessByTicketId.get(String(t.id));
      return {
        ticketId: t.id,
        ticketLabel: t.ticketLabel,
        ticketCode: t.ticketCode,
        roomTypeName: t.roomTypeName,
        allocatedRoomNumber: t.allocatedRoomNumber,
        remainingCleaningMinutes: rd?.remainingCleaningMinutes ?? 50,
        cleaningExpectedReadyAt: rd?.cleaningExpectedReadyAt ?? null,
        reason:
          rd?.reason ||
          `Phòng ${t.allocatedRoomNumber} đang trong 50 phút dọn dẹp vệ sinh sau khi khách trước trả phòng.`,
      };
    });

    const message =
      outcome === 'ALL_CHECKED_IN'
        ? `Check-in hàng loạt thành công toàn bộ ${totalCheckedIn}/${activeCount} phòng trong hóa đơn ${txResult.booking.bookingCode}!`
        : outcome === 'PARTIAL_CHECKED_IN_WAITING_CLEANING'
          ? `Đã check-in bàn giao ngay ${totalCheckedIn}/${activeCount} phòng sẵn sàng! Riêng ${totalWaiting} phòng đang dọn vệ sinh 50 phút (${waitingDetails
              .map((w) => `${w.ticketLabel} - P.${w.allocatedRoomNumber}: còn ~${w.remainingCleaningMinutes} phút`)
              .join('; ')}) đã chuyển sang trạng thái khách chờ để giao tiếp ngay khi dọn xong.`
          : `Khách đã được ghi nhận có mặt tại quầy! Hiện cả ${totalWaiting} phòng đang trong khoảng đệm dọn vệ sinh 50 phút sau khi khách trước trả phòng — vui lòng mời khách chờ và bấm bàn giao ngay khi buồng phòng hoàn tất.`;

    return {
      orderId: txResult.booking.id,
      orderCode: txResult.booking.bookingCode,
      orderStatus: txResult.booking.status,
      outcome,
      message,
      summary: this.summarizeTickets(txResult.tickets, txResult.booking.totalGuests),
      newlyCheckedInTickets: txResult.newlyCheckedInTickets.map((t) => ({
        ticketId: t.id,
        ticketLabel: t.ticketLabel,
        ticketCode: t.ticketCode,
        roomTypeName: t.roomTypeName,
        allocatedRoomNumber: t.allocatedRoomNumber,
        checkedInAt: t.checkedInAt,
      })),
      waitingCleaningTickets: waitingDetails,
      isIdempotentReplay: txResult.isIdempotentReplay,
    };
  }

  /**
   * HÀM RIÊNG BÀN GIAO NỐT CÁC PHÒNG VỪA DỌN XONG (POST /orders/:orderId/complete-waiting-check-in):
   * Chỉ xử lý các mã vé đang ở ARRIVED_WAITING_CLEANING mà buồng vật lý nay đã đạt READY.
   * Không đụng lại các phòng khách đã nhận từ trước!
   */
  async completeWaitingTicketsCheckIn(
    orderIdOrCode: string,
    dto: CompleteWaitingTicketsCheckInInput,
    actor: { id: string; role: string },
  ) {
    const resolved = await this.resolveBookingByOrderOrTicketRef(orderIdOrCode);
    await this.assertHotelStaffOrCustomerReadAccess(resolved, actor, true);

    return await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const ticketRepo = manager.getRepository(BookingOrderTicket);
        const allocRepo = manager.getRepository(RoomUnitAllocation);
        const unitRepo = manager.getRepository(RoomUnit);
        const logRepo = manager.getRepository(BookingStatusLog);

        const booking = await bookingRepo
          .createQueryBuilder('b')
          .setLock('pessimistic_write')
          .where('b.id = :id', { id: String(resolved.id) })
          .getOne();
        if (!booking) throw new NotFoundException('Không tìm thấy hóa đơn đặt phòng.');

        const now = new Date();
        await assertCommittedEntitlement(manager, booking);
        await assertBookingOperator(manager, booking, actor, 'CHECK_IN', now);

        const allTickets = await ticketRepo.find({
          where: { bookingId: String(booking.id) },
          order: { ticketIndex: 'ASC' },
        });

        const filterIds = Array.isArray(dto.ticketIds) && dto.ticketIds.length > 0
          ? new Set(dto.ticketIds.map(String))
          : null;

        const targetWaitingTickets = allTickets.filter(
          (t) =>
            t.ticketStatus === OrderTicketStatus.ARRIVED_WAITING_CLEANING &&
            (!filterIds || filterIds.has(String(t.id))),
        );

        if (targetWaitingTickets.length === 0) {
          return {
            orderId: booking.id,
            orderCode: booking.bookingCode,
            orderStatus: booking.status,
            handedOverCount: 0,
            stillWaitingCount: allTickets.filter(
              (t) => t.ticketStatus === OrderTicketStatus.ARRIVED_WAITING_CLEANING,
            ).length,
            message: 'Không còn phòng nào đang ở trạng thái chờ dọn vệ sinh cần bàn giao.',
            summary: this.summarizeTickets(allTickets, booking.totalGuests),
          };
        }

        await recordArrivedGuests(manager, booking, allTickets, targetWaitingTickets, dto);

        const unitIds = Array.from(
          new Set(
            targetWaitingTickets
              .map((t) => (t.allocatedUnitId ? String(t.allocatedUnitId) : ''))
              .filter(Boolean),
          ),
        );
        const units =
          unitIds.length > 0 ? await unitRepo.find({ where: { id: In(unitIds) } }) : [];
        const unitMap = new Map(units.map((u) => [String(u.id), u]));
        const tasksMap = await this.loadActiveCleaningTasksByUnit(unitIds, manager);

        const handedOver: BookingOrderTicket[] = [];
        const stillCleaningReasons: string[] = [];

        for (const ticket of targetWaitingTickets) {
          const unit = ticket.allocatedUnitId ? unitMap.get(String(ticket.allocatedUnitId)) : null;
          if (unit) {
            const rd = evaluatePhysicalUnitCheckInReadiness(
              unit,
              tasksMap.get(String(unit.id)),
              now,
            );
            if (!rd.isReadyForHandover) {
              stillCleaningReasons.push(
                `${ticket.ticketLabel} (P.${unit.roomNumber}): ${rd.reason || 'chưa hoàn tất vệ sinh/nghiệm thu'}`,
              );
              continue;
            }
          }

          ticket.ticketStatus = OrderTicketStatus.CHECKED_IN;
          ticket.checkedInAt = now;
          ticket.checkedInBy = actor.id;
          ticket.cleaningTaskId = null;
          ticket.lastCommandId = dto.commandId || null;
          ticket.version = Number(ticket.version || 1) + 1;
          await ticketRepo.save(ticket);
          handedOver.push(ticket);

          if (ticket.allocatedUnitId) {
            await allocRepo.update(
              {
                bookingId: String(booking.id),
                roomUnitId: String(ticket.allocatedUnitId),
                status: RoomUnitAllocationStatus.ASSIGNED,
              },
              {
                status: RoomUnitAllocationStatus.CHECKED_IN,
                checkedInAt: now,
              },
            );
          }
        }

        if (handedOver.length === 0) {
          throw new ConflictException(
            `STILL_CLEANING: Phòng khách đang chờ vẫn chưa hoàn tất vệ sinh/nghiệm thu (${stillCleaningReasons.join(
              '; ',
            )}). Vui lòng hoàn tất và nghiệm thu buồng phòng sang trạng thái Sẵn sàng (READY) trước khi giao chìa khóa.`,
          );
        }

        const remainingWaiting = allTickets.filter(
          (t) => t.ticketStatus === OrderTicketStatus.ARRIVED_WAITING_CLEANING,
        );
        const prevStatus = booking.status;
        booking.status = BookingStatus.CHECKED_IN;
        booking.actualCheckInAt = booking.actualCheckInAt || now;
        booking.checkInConfirmedBy = booking.checkInConfirmedBy || actor.id;
        booking.lateArrivalNote =
          remainingWaiting.length > 0
            ? `Còn ${remainingWaiting.length} phòng đang chờ dọn vệ sinh (${remainingWaiting
                .map((t) => `${t.ticketLabel} - P.${t.allocatedRoomNumber}`)
                .join(', ')}).`
            : null;
        await bookingRepo.save(booking);

        await logRepo.save(
          logRepo.create({
            bookingId: booking.id,
            changedBy: actor.id,
            actorType: 'USER',
            oldStatus: prevStatus,
            newStatus: BookingStatus.CHECKED_IN,
            note:
              dto.note?.trim() ||
              `Đã bàn giao tiếp ${handedOver.length} phòng vừa dọn xong (${handedOver
                .map((t) => `${t.ticketLabel} - P.${t.allocatedRoomNumber}`)
                .join(', ')})`,
          }),
        );

        return {
          orderId: booking.id,
          orderCode: booking.bookingCode,
          orderStatus: booking.status,
          handedOverCount: handedOver.length,
          stillWaitingCount: remainingWaiting.length,
          handedOverTickets: handedOver.map((t) => ({
            ticketId: t.id,
            ticketLabel: t.ticketLabel,
            allocatedRoomNumber: t.allocatedRoomNumber,
            checkedInAt: t.checkedInAt,
          })),
          stillCleaningReasons,
          summary: this.summarizeTickets(allTickets, booking.totalGuests),
          message:
            remainingWaiting.length === 0
              ? `Đã bàn giao hoàn tất ${handedOver.length} phòng chờ dọn! Toàn bộ phòng trong hóa đơn ${booking.bookingCode} đã nhận đủ.`
              : `Đã bàn giao ${handedOver.length} phòng vừa dọn xong; còn ${remainingWaiting.length} phòng vẫn đang hoàn tất vệ sinh.`,
        };
      },
      { contextName: 'OrderBatchCheckInService.completeWaitingTicketsCheckIn' },
    );
  }

  /**
   * TRẢ PHÒNG HÓA ĐƠN / VÉ & KÍCH HOẠT HÀM ĐỆM DỌN PHÒNG 50 PHÚT (POST /orders/:orderId/batch-check-out).
   */
  async executeBatchOrderCheckOut(
    orderIdOrCode: string,
    dto: BatchOrderCheckOutInput,
    actor: { id: string; role: string },
  ) {
    const booking = await this.resolveBookingByOrderOrTicketRef(orderIdOrCode);
    await this.assertHotelStaffOrCustomerReadAccess(booking, actor, true);

    // Nếu trả lẻ một vài vé trong đoàn (khi còn vé khác vẫn đang ở)
    if (Array.isArray(dto.ticketIds) && dto.ticketIds.length > 0) {
      const tickets = await this.ensureOrderTicketsSynced(booking);
      const activeInHouse = tickets.filter((t) => t.ticketStatus === OrderTicketStatus.CHECKED_IN);
      const reqSet = new Set(dto.ticketIds.map(String));
      const isPartialRoomCheckout =
        activeInHouse.some((t) => !reqSet.has(String(t.id))) &&
        activeInHouse.some((t) => reqSet.has(String(t.id)));

      if (isPartialRoomCheckout) {
        return await runWithDeadlockRetry(
          this.dataSource,
          async (manager: EntityManager) => {
            await assertBookingOperator(manager, booking, actor, 'CHECK_OUT');
            await assertNoWaitingExtraGuests(manager, booking.id, reqSet);
            const ticketRepo = manager.getRepository(BookingOrderTicket);
            const allocRepo = manager.getRepository(RoomUnitAllocation);
            const slotRepo = manager.getRepository(RoomUnitStaySlot);
            const now = new Date();
            const vacatedUnitIds: string[] = [];
            const inHouseBefore = summarizeOrderGuests(tickets, booking.totalGuests).inHouseGuestCount;

            for (const t of tickets) {
              if (!reqSet.has(String(t.id)) || t.ticketStatus !== OrderTicketStatus.CHECKED_IN) {
                continue;
              }
              t.ticketStatus = OrderTicketStatus.CHECKED_OUT;
              t.checkedOutAt = now;
              t.checkedOutBy = actor.id;
              t.version = Number(t.version || 1) + 1;
              await ticketRepo.save(t);

              if (t.allocatedUnitId) {
                vacatedUnitIds.push(String(t.allocatedUnitId));
                await allocRepo.update(
                  {
                    bookingId: String(booking.id),
                    roomUnitId: String(t.allocatedUnitId),
                    status: In([
                      RoomUnitAllocationStatus.ASSIGNED,
                      RoomUnitAllocationStatus.CHECKED_IN,
                    ]),
                  },
                  {
                    status: RoomUnitAllocationStatus.CHECKED_OUT,
                    releasedAt: now,
                    releaseReason: 'PARTIAL_TICKET_CHECKOUT',
                  },
                );
                await slotRepo.update(
                  {
                    bookingId: String(booking.id),
                    unitId: String(t.allocatedUnitId),
                    status: RoomUnitStaySlotStatus.ACTIVE,
                  },
                  { status: RoomUnitStaySlotStatus.RELEASED },
                );
              }
            }

            const cleaningRes = await this.postCheckoutCleaningService.executePostCheckoutCleaningBuffer(
              {
                hotelId: booking.hotelId,
                bookingId: booking.id,
                unitIds: vacatedUnitIds,
                checkedOutAt: now,
                actorId: actor.id,
              },
              manager,
            );

            const summary = this.summarizeTickets(tickets, booking.totalGuests);
            return {
              orderId: booking.id,
              orderCode: booking.bookingCode,
              orderStatus: booking.status,
              cleaningBuffer: cleaningRes,
              summary,
              message: `Đã hoàn tất trả phòng lẻ và kích hoạt khoảng đệm dọn phòng 50 phút cho ${cleaningRes.affectedUnits
                .map((u) => `P.${u.roomNumber}`)
                .join(', ')}. ${inHouseBefore - summary.inHouseGuestCount} khách rời đi, còn ${
                summary.inHouseGuestCount
              } khách ở ${summary.checkedInCount} phòng.`,
            };
          },
          { contextName: 'OrderBatchCheckInService.partialTicketCheckout' },
        );
      }
    }

    // Trả toàn bộ hóa đơn -> ủy quyền qua confirmDeparture (kiểm tra quyết toán dịch vụ/sổ quyền lợi + kích hoạt đệm 50 phút)
    if (!this.bookingPresenceService) {
      throw new BadRequestException('Dịch vụ trả phòng chưa sẵn sàng.');
    }
    const departureRes = await this.bookingPresenceService.confirmDeparture(
      booking.id,
      actor.id,
      actor.role,
      {
        note: dto.note,
        servicePaymentReceiptRef: dto.servicePaymentReceiptRef,
        acknowledgeServiceReceivables: dto.acknowledgeServiceReceivables,
        commandId: dto.commandId,
      },
    );

    const refreshedTickets = await this.ticketRepo.find({
      where: { bookingId: String(booking.id) },
      order: { ticketIndex: 'ASC' },
    });

    return {
      orderId: booking.id,
      orderCode: booking.bookingCode,
      orderStatus: departureRes.booking.status,
      summary: this.summarizeTickets(refreshedTickets, booking.totalGuests),
      message: departureRes.message,
    };
  }

  private async applyTicketUnitAssignmentsInTx(
    manager: EntityManager,
    booking: Booking,
    tickets: BookingOrderTicket[],
    dto: AllocateOrderTicketsInput,
    actorId: string,
  ): Promise<void> {
    const ticketRepo = manager.getRepository(BookingOrderTicket);
    const unitRepo = manager.getRepository(RoomUnit);
    const allocRepo = manager.getRepository(RoomUnitAllocation);
    const slotRepo = manager.getRepository(RoomUnitStaySlot);

    const settings = await this.propertySettings.getHotelSettings(booking.hotelId);
    const stayNights = this.propertyClock.enumerateStayNights(
      booking.checkInAt,
      booking.checkOutAt,
      settings.ianaTimezone,
    );
    const checkInDate = stayNights[0] || this.propertyClock.toLocalDateStr(booking.checkInAt, settings.ianaTimezone);
    const checkOutDate = this.propertyClock.toLocalDateStr(booking.checkOutAt, settings.ianaTimezone);

    const ticketMap = new Map(tickets.map((t) => [String(t.id), t]));
    const desiredMap = new Map<string, string>();

    if (Array.isArray(dto.assignments)) {
      for (const pair of dto.assignments) {
        if (!pair?.ticketId || !pair?.unitId) continue;
        const tk = ticketMap.get(String(pair.ticketId));
        if (!tk) {
          throw new NotFoundException(`Không tìm thấy vé #${pair.ticketId} trong hóa đơn.`);
        }
        if (
          tk.ticketStatus === OrderTicketStatus.CHECKED_IN ||
          tk.ticketStatus === OrderTicketStatus.CHECKED_OUT ||
          tk.ticketStatus === OrderTicketStatus.CANCELLED
        ) {
          if (String(tk.allocatedUnitId || '') !== String(pair.unitId)) {
            throw new ConflictException(
              `Vé ${tk.ticketLabel} đang ở trạng thái ${tk.ticketStatus}, không thể gán lại số buồng qua màn hình check-in.`,
            );
          }
          continue;
        }
        desiredMap.set(String(tk.id), String(pair.unitId));
      }
    }

    if (dto.autoAssign) {
      const requiredTypeIds = Array.from(new Set(tickets.map((t) => String(t.roomTypeId))));
      const allUnits =
        requiredTypeIds.length > 0
          ? await unitRepo.find({
              where: {
                hotelId: String(booking.hotelId),
                roomTypeId: In(requiredTypeIds),
              },
              order: { roomNumber: 'ASC' },
            })
          : [];
      const tasksMap = await this.loadActiveCleaningTasksByUnit(
        allUnits.map((u) => String(u.id)),
        manager,
      );
      const occupiedSlots =
        stayNights.length > 0
          ? await slotRepo.find({
              where: {
                hotelId: String(booking.hotelId),
                stayDate: In(stayNights),
                status: RoomUnitStaySlotStatus.ACTIVE,
              },
            })
          : [];
      const busyOtherUnitIds = new Set(
        occupiedSlots
          .filter((s) => String(s.bookingId) !== String(booking.id))
          .map((s) => String(s.unitId)),
      );

      const usedInThisOrder = new Set<string>();
      for (const t of tickets) {
        const chosen = desiredMap.get(String(t.id)) || t.allocatedUnitId;
        if (chosen) usedInThisOrder.add(String(chosen));
      }

      const now = new Date();
      for (const t of tickets) {
        if (
          t.ticketStatus === OrderTicketStatus.CANCELLED ||
          t.ticketStatus === OrderTicketStatus.CHECKED_IN ||
          t.ticketStatus === OrderTicketStatus.CHECKED_OUT ||
          t.allocatedUnitId ||
          desiredMap.has(String(t.id))
        ) {
          continue;
        }

        const candidates = allUnits
          .filter((u) => {
            if (String(u.roomTypeId) !== String(t.roomTypeId)) return false;
            if (busyOtherUnitIds.has(String(u.id))) return false;
            if (usedInThisOrder.has(String(u.id))) return false;
            if (u.verificationStatus === 'UNVERIFIED') return false;
            if (
              u.operationalStatus !== RoomUnitOperationalStatus.ACTIVE &&
              u.operationalStatus !== RoomUnitOperationalStatus.IN_SERVICE
            ) {
              return false;
            }
            return true;
          })
          .sort((a, b) => {
            const ra = evaluatePhysicalUnitCheckInReadiness(a, tasksMap.get(String(a.id)), now);
            const rb = evaluatePhysicalUnitCheckInReadiness(b, tasksMap.get(String(b.id)), now);
            if (ra.isReadyForHandover !== rb.isReadyForHandover) {
              return ra.isReadyForHandover ? -1 : 1;
            }
            return a.roomNumber.localeCompare(b.roomNumber, 'en', { numeric: true });
          });

        if (candidates.length > 0) {
          const picked = candidates[0];
          desiredMap.set(String(t.id), String(picked.id));
          usedInThisOrder.add(String(picked.id));
        }
      }
    }

    if (desiredMap.size === 0) return;

    // Kiểm tra không có hai vé nào trong cùng hóa đơn bị gán trùng một số phòng vật lý
    const finalUnitByTicket = new Map<string, string>();
    for (const t of tickets) {
      if (t.ticketStatus === OrderTicketStatus.CANCELLED) continue;
      const uId = desiredMap.get(String(t.id)) || (t.allocatedUnitId ? String(t.allocatedUnitId) : '');
      if (!uId) continue;
      for (const [otherTid, otherUid] of finalUnitByTicket.entries()) {
        if (otherUid === uId && otherTid !== String(t.id)) {
          throw new ConflictException(
            `DUPLICATE_ROOM_UNIT_IN_ORDER: Không thể gán cùng một phòng vật lý cho hai mã vé khác nhau trong cùng hóa đơn.`,
          );
        }
      }
      finalUnitByTicket.set(String(t.id), uId);
    }

    const targetUnitIds = Array.from(new Set([...desiredMap.values()])).sort(
      (a, b) => Number(a) - Number(b),
    );
    const lockedUnits = await unitRepo
      .createQueryBuilder('u')
      .setLock('pessimistic_write')
      .where('u.id IN (:...ids)', { ids: targetUnitIds })
      .orderBy('u.id', 'ASC')
      .getMany();
    const lockedUnitMap = new Map(lockedUnits.map((u) => [String(u.id), u]));

    for (const [tId, uId] of desiredMap.entries()) {
      const tk = ticketMap.get(tId)!;
      const unit = lockedUnitMap.get(uId);
      if (!unit || String(unit.hotelId) !== String(booking.hotelId)) {
        throw new ConflictException(
          `Phòng vật lý #${uId} không tồn tại hoặc không thuộc khách sạn của hóa đơn.`,
        );
      }
      if (String(unit.roomTypeId) !== String(tk.roomTypeId)) {
        throw new ConflictException(
          `Phòng #${unit.roomNumber} không thuộc hạng phòng "${tk.roomTypeName}" của vé ${tk.ticketLabel}.`,
        );
      }
      if (unit.verificationStatus === 'UNVERIFIED') {
        throw new ConflictException(
          `Phòng #${unit.roomNumber} chưa được xác minh kiểm định (UNVERIFIED).`,
        );
      }
      if (
        unit.operationalStatus !== RoomUnitOperationalStatus.ACTIVE &&
        unit.operationalStatus !== RoomUnitOperationalStatus.IN_SERVICE
      ) {
        throw new ConflictException(
          `Phòng #${unit.roomNumber} đang ngừng khai thác (${unit.operationalStatus}).`,
        );
      }

      if (stayNights.length > 0) {
        const conflicts = await slotRepo.find({
          where: {
            unitId: String(unit.id),
            stayDate: In(stayNights),
            status: RoomUnitStaySlotStatus.ACTIVE,
          },
        });
        const externalConflict = conflicts.find((s) => String(s.bookingId) !== String(booking.id));
        if (externalConflict) {
          throw new ConflictException(
            `Phòng #${unit.roomNumber} đã có khách lưu trú vào đêm ${externalConflict.stayDate}.`,
          );
        }
      }

      // Nếu vé này trước đó được gán tạm sang buồng khác (chưa check-in) thì giải phóng phân buồng cũ
      if (tk.allocatedUnitId && String(tk.allocatedUnitId) !== String(unit.id)) {
        await allocRepo.update(
          {
            bookingId: String(booking.id),
            roomUnitId: String(tk.allocatedUnitId),
            status: RoomUnitAllocationStatus.ASSIGNED,
          },
          {
            status: RoomUnitAllocationStatus.RELEASED,
            releasedAt: new Date(),
            releaseReason: 'REASSIGNED_BEFORE_CHECKIN',
          },
        );
        await slotRepo.update(
          {
            bookingId: String(booking.id),
            unitId: String(tk.allocatedUnitId),
            status: RoomUnitStaySlotStatus.ACTIVE,
          },
          { status: RoomUnitStaySlotStatus.RELEASED },
        );
      }

      tk.allocatedUnitId = String(unit.id);
      tk.allocatedRoomNumber = unit.roomNumber;
      tk.version = Number(tk.version || 1) + 1;
      await ticketRepo.save(tk);

      const existingAlloc = await allocRepo.findOne({
        where: {
          bookingId: String(booking.id),
          roomUnitId: String(unit.id),
          status: In([RoomUnitAllocationStatus.ASSIGNED, RoomUnitAllocationStatus.CHECKED_IN]),
        },
      });

      if (!existingAlloc) {
        const cmdKey = `${dto.commandId || `ord_alloc_${booking.id}_${Date.now()}`}:tk${tk.id}:u${unit.id}`;
        const savedAlloc = await allocRepo.save(
          allocRepo.create({
            bookingId: String(booking.id),
            bookingRoomId: tk.bookingRoomId,
            hotelId: String(booking.hotelId),
            roomTypeId: String(unit.roomTypeId),
            roomUnitId: String(unit.id),
            status: RoomUnitAllocationStatus.ASSIGNED,
            checkInDate,
            checkOutDate,
            assignedBy: String(actorId),
            assignedAt: new Date(),
            checkedInAt: null,
            commandId: cmdKey.slice(0, 100),
            version: 1,
          }),
        );

        for (const stayDate of stayNights) {
          await slotRepo.save(
            slotRepo.create({
              allocationId: String(savedAlloc.id),
              bookingId: String(booking.id),
              hotelId: String(booking.hotelId),
              roomTypeId: String(unit.roomTypeId),
              unitId: String(unit.id),
              stayDate,
              status: RoomUnitStaySlotStatus.ACTIVE,
            }),
          );
        }
      }
    }
  }

  private async loadUnitsByIdMap(
    unitIds: string[],
    manager?: EntityManager,
  ): Promise<Map<string, RoomUnit>> {
    const unique = Array.from(new Set(unitIds.map(String).filter(Boolean)));
    if (unique.length === 0) return new Map();
    const repo = manager ? manager.getRepository(RoomUnit) : this.roomUnitRepo;
    const rows = await repo.find({ where: { id: In(unique) } });
    return new Map(rows.map((u) => [String(u.id), u]));
  }

  private async loadActiveCleaningTasksByUnit(
    unitIds: string[],
    manager?: EntityManager,
  ): Promise<Map<string, HousekeepingTask>> {
    const unique = Array.from(new Set(unitIds.map(String).filter(Boolean)));
    if (unique.length === 0) return new Map();
    const repo = manager ? manager.getRepository(HousekeepingTask) : this.housekeepingTaskRepo;
    const tasks = await repo.find({
      where: {
        unitId: In(unique),
        status: In([
          HousekeepingTaskStatus.OPEN,
          HousekeepingTaskStatus.IN_PROGRESS,
          HousekeepingTaskStatus.CLEANED,
          HousekeepingTaskStatus.ISSUE_REPORTED,
        ]),
      },
      order: { id: 'DESC' },
    });
    const map = new Map<string, HousekeepingTask>();
    for (const t of tasks) {
      const k = String(t.unitId);
      if (!map.has(k)) map.set(k, t);
    }
    return map;
  }

  /** Số khách đã đặt, số khách đã vào ở và số khách tối đa của từng phòng (cho màn hình check-in). */
  private async buildTicketGuestInfo(tickets: BookingOrderTicket[], totalGuests: number) {
    const booked = bookedRoomGuestsByTicket(tickets, totalGuests);
    const limits = await loadRoomLimits(this.dataSource.manager, tickets, booked);
    return (t: BookingOrderTicket) => {
      const { guests = 0, children = 0 } = booked.get(String(t.id)) || {};
      const limit = limits.get(String(t.id))!;
      return {
        bookedGuestCount: guests,
        bookedChildrenCount: children,
        checkedInGuestCount: t.checkedInGuestCount ?? null,
        checkedInChildrenCount: t.checkedInChildrenCount ?? null,
        maxGuestCount: limit.maxGuests,
        maxAdultCount: limit.maxAdults,
      };
    };
  }

  summarizeTickets(tickets: BookingOrderTicket[], totalGuests: number) {
    let checkedInCount = 0;
    let waitingCleaningCount = 0;
    let pendingCheckInCount = 0;
    let checkedOutCount = 0;
    let cancelledCount = 0;
    for (const t of tickets) {
      switch (t.ticketStatus) {
        case OrderTicketStatus.CHECKED_IN:
          checkedInCount += 1;
          break;
        case OrderTicketStatus.ARRIVED_WAITING_CLEANING:
          waitingCleaningCount += 1;
          break;
        case OrderTicketStatus.CHECKED_OUT:
          checkedOutCount += 1;
          break;
        case OrderTicketStatus.CANCELLED:
          cancelledCount += 1;
          break;
        default:
          pendingCheckInCount += 1;
      }
    }
    return {
      ...summarizeOrderGuests(tickets, totalGuests),
      totalTickets: tickets.length,
      totalActiveTickets: tickets.length - cancelledCount,
      checkedInCount,
      waitingCleaningCount,
      pendingCheckInCount,
      checkedOutCount,
      cancelledCount,
    };
  }

  /**
   * Thủ tục Lễ tân Check-out thu hồi & hoàn trả toàn bộ phòng trong Hóa đơn về trạng thái trống sau hạn chót 12:30 ngày cuối
   * (POST /orders/:orderId/release-expired-to-vacant).
   */
  async releaseExpiredOrderToVacant(
    orderIdOrCode: string,
    dto: ReleaseExpiredBookingInput,
    actor: { id: string; role: string },
    nowOverride?: Date,
  ) {
    const resolved = await this.resolveBookingByOrderOrTicketRef(orderIdOrCode);
    await this.assertHotelStaffOrCustomerReadAccess(resolved, actor, true);
    if (!this.lateArrivalLifecycleService) {
      throw new NotFoundException('Dịch vụ hoàn trả phòng quá hạn chưa sẵn sàng.');
    }
    return this.lateArrivalLifecycleService.executeExpiredUnarrivedCheckoutReleaseToVacant(
      resolved.id,
      actor,
      dto,
      nowOverride,
    );
  }
}
