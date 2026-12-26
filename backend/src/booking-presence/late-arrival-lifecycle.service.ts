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
import { runWithDeadlockRetry } from '../common/database/transaction-retry.helper';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import {
  BookingOrderTicket,
  OrderTicketStatus,
} from '../bookings/entities/booking-order-ticket.entity';
import { BookingRoom } from '../bookings/entities/booking-room.entity';
import { BookingStatusLog } from '../bookings/entities/booking-status-log.entity';
import {
  assertBookingOperator,
  assertCommittedEntitlement,
} from '../bookings/services/booking-operation-policy';
import {
  findOrderTickets,
  describeArrivedGuests,
  noteWithGuests,
  recordArrivedGuests,
  summarizeOrderGuests,
} from '../bookings/services/stay-guest-count';
import { GuestWorkTask, WorkTaskStatus, WorkTaskType } from '../guest-work/entities/guest-work-task.entity';
import { HousekeepingTask, HousekeepingTaskStatus } from '../housekeeping/entities/housekeeping-task.entity';
import { evaluatePhysicalUnitCheckInReadiness } from '../housekeeping/post-checkout-cleaning.service';
import { InventoryService } from '../inventory/inventory.service';
import { PropertySettingsService } from '../property-settings/property-settings.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import {
  RoomUnitAllocation,
  RoomUnitAllocationStatus,
} from '../room-units/entities/room-unit-allocation.entity';
import {
  RoomUnitStaySlot,
  RoomUnitStaySlotStatus,
} from '../room-units/entities/room-unit-stay-slot.entity';
import {
  RoomUnit,
  RoomUnitHousekeepingState,
} from '../room-units/entities/room-unit.entity';
import { HotelStaff } from '../hotel-staff/entities/hotel-staff.entity';
import { ConfirmArrivalDto } from './dto/confirm-arrival.dto';
import {
  BookingPresenceEvent,
  PresenceActorType,
  PresenceEventType,
} from './entities/booking-presence-event.entity';

export const DEFAULT_FINAL_DAY_CHECKOUT_GRACE_MINUTES = 30;

export type ArrivalTimeWindowPhase =
  | 'ALREADY_CHECKED_IN'
  | 'TERMINAL_CLOSED'
  | 'BEFORE_CHECKIN_KEEP_SCHEDULE'
  | 'ON_TIME_CHECKIN_WINDOW'
  | 'LATE_CHECKIN_ALLOWED'
  | 'PAST_FINAL_CUTOFF_BLOCK_CHECKIN_ALLOW_RELEASE';

export interface ArrivalTimeWindowEvaluation {
  phase: ArrivalTimeWindowPhase;
  nowIso: string;
  checkInAtIso: string;
  checkOutAtIso: string;
  finalCheckInCutoffAtIso: string;
  finalCutoffGraceMinutes: number;
  isBeforeCheckInTime: boolean;
  isOnTimeMinute: boolean;
  isLateArrival: boolean;
  lateMinutes: number;
  minutesUntilCheckIn: number;
  minutesUntilFinalCutoff: number;
  canStandardOrEarlyCheckIn: boolean;
  canLateCheckIn: boolean;
  isCheckInBlockedPastCutoff: boolean;
  canReceptionistReleaseToVacant: boolean;
  statusBanner: string;
}

/**
 * HÀM THUẦN ĐÁNH GIÁ MỐC THỜI GIAN ĐẾN TRỄ & HẠN CHÓT 12:30 NGÀY KẾT THÚC KỲ Ở:
 * - Trước 14:00 ngày nhận (VD: 12:00, 12:30): Giữ nguyên lịch đã đặt, chưa tính trễ (lateMinutes = 0).
 * - Đúng 14:00 (14:00:00..14:00:59): Khung nhận phòng đúng giờ.
 * - Từ 14:01 trở đi (VD: 14:01, 16:00, 22:00, 09:00 sáng hôm sau...) cho tới 12:30 ngày hạn chót trả phòng:
 *   Tính đến muộn (lateMinutes >= 1) nhưng VẪN CHO PHÉP Check-in trễ / Nhận phòng muộn (kể cả từ PENDING, CONFIRMED hay NO_SHOW).
 * - Qua 12:30 ngày hạn chót (now > checkOutAt + 30 phút) mà chưa từng nhận phòng:
 *   TỰ ĐỘNG CHẶN NHẬN PHÒNG và mở thủ tục để nhân viên lễ tân Check-out hoàn trả phòng về trạng thái trống!
 */
export function evaluateBookingArrivalTimeWindow(
  params: {
    checkInAt: Date | string;
    checkOutAt: Date | string;
    actualCheckInAt?: Date | string | null;
    status: BookingStatus | string;
    finalCutoffGraceMinutes?: number;
  },
  now: Date = new Date(),
): ArrivalTimeWindowEvaluation {
  const checkInDate = new Date(params.checkInAt);
  const checkOutDate = new Date(params.checkOutAt);
  const graceMinutes =
    params.finalCutoffGraceMinutes !== undefined && params.finalCutoffGraceMinutes >= 0
      ? Math.floor(params.finalCutoffGraceMinutes)
      : DEFAULT_FINAL_DAY_CHECKOUT_GRACE_MINUTES;

  const finalCutoffDate = new Date(checkOutDate.getTime() + graceMinutes * 60 * 1000);
  const nowMs = now.getTime();
  const checkInMs = checkInDate.getTime();
  const finalCutoffMs = finalCutoffDate.getTime();

  const statusStr = String(params.status || '').toUpperCase();
  const hasActualCheckIn = Boolean(params.actualCheckInAt);

  const minutesUntilCheckIn =
    nowMs < checkInMs ? Math.ceil((checkInMs - nowMs) / 60000) : 0;
  const minutesUntilFinalCutoff =
    nowMs <= finalCutoffMs ? Math.max(0, Math.floor((finalCutoffMs - nowMs) / 60000)) : 0;

  if (hasActualCheckIn || statusStr === BookingStatus.CHECKED_IN) {
    return {
      phase: 'ALREADY_CHECKED_IN',
      nowIso: now.toISOString(),
      checkInAtIso: checkInDate.toISOString(),
      checkOutAtIso: checkOutDate.toISOString(),
      finalCheckInCutoffAtIso: finalCutoffDate.toISOString(),
      finalCutoffGraceMinutes: graceMinutes,
      isBeforeCheckInTime: false,
      isOnTimeMinute: false,
      isLateArrival: false,
      lateMinutes: 0,
      minutesUntilCheckIn: 0,
      minutesUntilFinalCutoff,
      canStandardOrEarlyCheckIn: false,
      canLateCheckIn: false,
      isCheckInBlockedPastCutoff: false,
      canReceptionistReleaseToVacant: false,
      statusBanner: 'Khách đã hoàn tất thủ tục nhận phòng và đang lưu trú.',
    };
  }

  if (
    [
      BookingStatus.COMPLETED,
      BookingStatus.CANCELLED,
      BookingStatus.REJECTED,
      BookingStatus.CLOSED_NO_SHOW,
      BookingStatus.PAYMENT_PENDING,
      BookingStatus.PAYMENT_EXPIRED,
      BookingStatus.PAYMENT_FAILED,
      BookingStatus.PAYMENT_REVIEW,
    ].includes(statusStr as BookingStatus)
  ) {
    return {
      phase: 'TERMINAL_CLOSED',
      nowIso: now.toISOString(),
      checkInAtIso: checkInDate.toISOString(),
      checkOutAtIso: checkOutDate.toISOString(),
      finalCheckInCutoffAtIso: finalCutoffDate.toISOString(),
      finalCutoffGraceMinutes: graceMinutes,
      isBeforeCheckInTime: false,
      isOnTimeMinute: false,
      isLateArrival: false,
      lateMinutes: 0,
      minutesUntilCheckIn: 0,
      minutesUntilFinalCutoff: 0,
      canStandardOrEarlyCheckIn: false,
      canLateCheckIn: false,
      isCheckInBlockedPastCutoff: statusStr === BookingStatus.CLOSED_NO_SHOW,
      canReceptionistReleaseToVacant: false,
      statusBanner:
        statusStr === BookingStatus.CLOSED_NO_SHOW
          ? 'Đơn quá hạn không nhận phòng — Đã đóng kỳ và hoàn trả phòng về trạng thái trống.'
          : `Đơn đang ở trạng thái ${statusStr}.`,
    };
  }

  // 1. Trước giờ nhận phòng tiêu chuẩn (VD: 12:00, 12:30 trước mốc 14:00) -> Giữ nguyên lịch đã đặt!
  if (nowMs < checkInMs) {
    return {
      phase: 'BEFORE_CHECKIN_KEEP_SCHEDULE',
      nowIso: now.toISOString(),
      checkInAtIso: checkInDate.toISOString(),
      checkOutAtIso: checkOutDate.toISOString(),
      finalCheckInCutoffAtIso: finalCutoffDate.toISOString(),
      finalCutoffGraceMinutes: graceMinutes,
      isBeforeCheckInTime: true,
      isOnTimeMinute: false,
      isLateArrival: false,
      lateMinutes: 0,
      minutesUntilCheckIn,
      minutesUntilFinalCutoff,
      canStandardOrEarlyCheckIn: true,
      canLateCheckIn: false,
      isCheckInBlockedPastCutoff: false,
      canReceptionistReleaseToVacant: false,
      statusBanner: `Chưa đến giờ nhận phòng (${checkInDate.toLocaleString('vi-VN')}) · Hệ thống đang giữ nguyên lịch đặt phòng cho khách.`,
    };
  }

  // 2. Đúng phút 14:00 (chưa sang 14:01 -> lateMinutes === 0)
  const elapsedMinutesSinceCheckIn = Math.floor((nowMs - checkInMs) / 60000);
  if (elapsedMinutesSinceCheckIn < 1 && nowMs <= finalCutoffMs) {
    return {
      phase: 'ON_TIME_CHECKIN_WINDOW',
      nowIso: now.toISOString(),
      checkInAtIso: checkInDate.toISOString(),
      checkOutAtIso: checkOutDate.toISOString(),
      finalCheckInCutoffAtIso: finalCutoffDate.toISOString(),
      finalCutoffGraceMinutes: graceMinutes,
      isBeforeCheckInTime: false,
      isOnTimeMinute: true,
      isLateArrival: false,
      lateMinutes: 0,
      minutesUntilCheckIn: 0,
      minutesUntilFinalCutoff,
      canStandardOrEarlyCheckIn: true,
      canLateCheckIn: false,
      isCheckInBlockedPastCutoff: false,
      canReceptionistReleaseToVacant: false,
      statusBanner: 'Đúng giờ nhận phòng tiêu chuẩn · Sẵn sàng làm thủ tục nhận phòng.',
    };
  }

  // 3. Từ 14:01 trở đi cho tới hạn chót 12:30 ngày cuối (nowMs <= finalCutoffMs) -> Tính đến muộn nhưng VẪN CHO CHECK-IN MUỘN!
  if (nowMs <= finalCutoffMs) {
    const hours = Math.floor(elapsedMinutesSinceCheckIn / 60);
    const mins = elapsedMinutesSinceCheckIn % 60;
    const delayLabel =
      hours > 0
        ? `${hours} giờ${mins > 0 ? ` ${mins} phút` : ''}`
        : `${elapsedMinutesSinceCheckIn} phút`;

    return {
      phase: 'LATE_CHECKIN_ALLOWED',
      nowIso: now.toISOString(),
      checkInAtIso: checkInDate.toISOString(),
      checkOutAtIso: checkOutDate.toISOString(),
      finalCheckInCutoffAtIso: finalCutoffDate.toISOString(),
      finalCutoffGraceMinutes: graceMinutes,
      isBeforeCheckInTime: false,
      isOnTimeMinute: false,
      isLateArrival: true,
      lateMinutes: elapsedMinutesSinceCheckIn,
      minutesUntilCheckIn: 0,
      minutesUntilFinalCutoff,
      canStandardOrEarlyCheckIn: false,
      canLateCheckIn: true,
      isCheckInBlockedPastCutoff: false,
      canReceptionistReleaseToVacant: false,
      statusBanner: `Khách đến muộn (${delayLabel} sau giờ hiệu lực) · Vẫn được phép làm thủ tục Check-in trễ / Nhận phòng muộn tới ${finalCutoffDate.toLocaleString('vi-VN')}.`,
    };
  }

  // 4. Đã qua 12:30 của ngày lưu trú hạn chót (nowMs > finalCutoffMs) mà khách vẫn chưa nhận phòng -> CHẶN NHẬN PHÒNG & MỞ THỦ TỤC CHECK-OUT TRẢ PHÒNG TRỐNG!
  return {
    phase: 'PAST_FINAL_CUTOFF_BLOCK_CHECKIN_ALLOW_RELEASE',
    nowIso: now.toISOString(),
    checkInAtIso: checkInDate.toISOString(),
    checkOutAtIso: checkOutDate.toISOString(),
    finalCheckInCutoffAtIso: finalCutoffDate.toISOString(),
    finalCutoffGraceMinutes: graceMinutes,
    isBeforeCheckInTime: false,
    isOnTimeMinute: false,
    isLateArrival: true,
    lateMinutes: elapsedMinutesSinceCheckIn,
    minutesUntilCheckIn: 0,
    minutesUntilFinalCutoff: 0,
    canStandardOrEarlyCheckIn: false,
    canLateCheckIn: false,
    isCheckInBlockedPastCutoff: true,
    canReceptionistReleaseToVacant: true,
    statusBanner: `Đã quá hạn chót ${finalCutoffDate.toLocaleString('vi-VN')} mà khách không đến · Đã tự động khóa nhận phòng, lễ tân vui lòng thực hiện thủ tục Check-out hoàn trả phòng về trạng thái trống.`,
  };
}

export interface ReleaseExpiredBookingInput {
  note?: string;
  commandId?: string;
}

@Injectable()
export class LateArrivalLifecycleService {
  private readonly logger = new Logger(LateArrivalLifecycleService.name);

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(HotelStaff)
    private readonly hotelStaffRepo: Repository<HotelStaff>,
    private readonly dataSource: DataSource,
    @Optional()
    private readonly propertySettings?: PropertySettingsService,
    @Optional()
    private readonly inventoryService?: InventoryService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  private async assertStaffAtHotel(
    actorUserId: string,
    actorRole: string,
    hotelId: string,
  ): Promise<void> {
    if (String(actorRole || '').toUpperCase() === 'ADMIN') return;
    const relation = await this.hotelStaffRepo.findOne({
      where: {
        staffUserId: String(actorUserId),
        hotelId: String(hotelId),
        status: 'ACTIVE',
      },
    });
    if (!relation) {
      throw new ForbiddenException(
        'Bạn không thuộc nhân sự đang hoạt động tại khách sạn của đơn đặt phòng này.',
      );
    }
  }

  private async resolveFinalCutoffGraceMinutes(hotelId: string): Promise<number> {
    if (this.propertySettings && typeof this.propertySettings.getHotelSettings === 'function') {
      try {
        const settings = await this.propertySettings.getHotelSettings(hotelId);
        if (
          settings &&
          typeof settings.freeLateCheckoutMinutes === 'number' &&
          settings.freeLateCheckoutMinutes >= 0
        ) {
          return settings.freeLateCheckoutMinutes;
        }
      } catch {
        // Fallback mặc định 30 phút (12:00 -> 12:30)
      }
    }
    return DEFAULT_FINAL_DAY_CHECKOUT_GRACE_MINUTES;
  }

  /**
   * API Đọc trạng thái khung giờ đến muộn & quyền hiển thị nút thao tác (GET /booking-presence/:bookingId/late-arrival-status)
   */
  async getLateArrivalActionState(
    bookingId: string,
    actor: { id: string; role: string },
    now: Date = new Date(),
  ) {
    const booking = await this.bookingRepo.findOne({ where: { id: String(bookingId) } });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }

    const role = String(actor.role || '').toUpperCase();
    if (role === 'CUSTOMER' || role === 'USER') {
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException('Bạn không có quyền xem thông tin đơn đặt phòng này.');
      }
    } else {
      await this.assertStaffAtHotel(actor.id, actor.role, booking.hotelId);
    }

    const graceMinutes = await this.resolveFinalCutoffGraceMinutes(booking.hotelId);
    const windowEval = evaluateBookingArrivalTimeWindow(
      {
        checkInAt: booking.checkInAt,
        checkOutAt: booking.checkOutAt,
        actualCheckInAt: booking.actualCheckInAt,
        status: booking.status,
        finalCutoffGraceMinutes: graceMinutes,
      },
      now,
    );

    return {
      bookingId: booking.id,
      bookingCode: booking.bookingCode,
      status: booking.status,
      lateArrivalExpectedAt: booking.lateArrivalExpectedAt,
      lateArrivalNote: booking.lateArrivalNote,
      ...windowEval,
    };
  }

  /**
   * HÀM RIÊNG CHECK-IN TRỄ / NHẬN PHÒNG MUỘN (POST /booking-presence/:bookingId/late-check-in):
   * - Xử lý riêng luồng khách tới trễ từ 14:01, 16:00, 22:00, 09:00 sáng hôm sau... cho đến 12:30 ngày lưu trú hạn chót.
   * - Cho phép nhận phòng từ cả PENDING (đã thu tiền), CONFIRMED lẫn NO_SHOW.
   * - Nếu đã qua 12:30 ngày lưu trú hạn chót (now > checkOutAt + 30 phút) -> Tự động chặn cứng nhận phòng!
   */
  async executeLateCheckIn(
    bookingId: string,
    actor: { id: string; role: string },
    dto: ConfirmArrivalDto,
    nowOverride?: Date,
  ) {
    const now = nowOverride ? new Date(nowOverride) : new Date();

    const txRes = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const presenceRepo = manager.getRepository(BookingPresenceEvent);
        const logRepo = manager.getRepository(BookingStatusLog);

        const booking = await bookingRepo
          .createQueryBuilder('booking')
          .setLock('pessimistic_write')
          .where('booking.id = :id', { id: String(bookingId) })
          .getOne();

        if (!booking) {
          throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
        }

        await this.assertStaffAtHotel(actor.id, actor.role, booking.hotelId);

        if (booking.status === BookingStatus.CANCELLED || booking.status === BookingStatus.REJECTED) {
          throw new ConflictException('Đơn đặt phòng này đã bị hủy, không thể nhận phòng trễ.');
        }
        if (booking.status === BookingStatus.CLOSED_NO_SHOW) {
          throw new ConflictException(
            'PAST_FINAL_CUTOFF_ALREADY_RELEASED: Đơn đặt phòng đã quá hạn chót nhận phòng và đã được hoàn trả phòng về trạng thái trống.',
          );
        }

        // Idempotent nếu đã CHECKED_IN
        if (booking.status === BookingStatus.CHECKED_IN && booking.actualCheckInAt) {
          return {
            booking,
            alreadyCheckedIn: true,
            lateMinutes: 0,
            isFromNoShow: false,
            fromStatus: BookingStatus.CHECKED_IN,
            syncedRoomIds: [] as string[],
            message: 'Đơn đặt phòng này đã được xác nhận nhận phòng trước đó.',
          };
        }

        const graceMinutes = await this.resolveFinalCutoffGraceMinutes(booking.hotelId);
        const windowEval = evaluateBookingArrivalTimeWindow(
          {
            checkInAt: booking.checkInAt,
            checkOutAt: booking.checkOutAt,
            actualCheckInAt: booking.actualCheckInAt,
            status: booking.status,
            finalCutoffGraceMinutes: graceMinutes,
          },
          now,
        );

        // Chặn tuyệt đối khi đã vượt qua 12:30 ngày lưu trú hạn chót!
        if (windowEval.isCheckInBlockedPastCutoff) {
          throw new ConflictException(
            `PAST_FINAL_CHECKIN_CUTOFF: Đã quá hạn chót nhận phòng lúc ${new Date(
              windowEval.finalCheckInCutoffAtIso,
            ).toLocaleString('vi-VN')} (quá 12:30 ngày lưu trú hạn chót). Hệ thống đã tự động khóa nhận phòng — nhân viên lễ tân vui lòng thực hiện thủ tục Check-out hoàn trả phòng về trạng thái trống.`,
          );
        }

        const allowedStates: string[] = [
          BookingStatus.PENDING,
          BookingStatus.CONFIRMED,
          BookingStatus.NO_SHOW,
        ];
        if (!allowedStates.includes(booking.status)) {
          throw new BadRequestException(
            `Không thể làm thủ tục nhận phòng muộn từ trạng thái "${booking.status}".`,
          );
        }

        await assertCommittedEntitlement(manager, booking);
        await assertBookingOperator(manager, booking, actor, 'CHECK_IN', now);

        // Kiểm tra phòng vật lý (nếu đã gán) không đang nằm trong khoảng đệm dọn vệ sinh 50 phút
        if (typeof manager.getRepository === 'function') {
          try {
            const allocRepo = manager.getRepository(RoomUnitAllocation);
            const unitRepo = manager.getRepository(RoomUnit);
            const hkRepo = manager.getRepository(HousekeepingTask);
            if (allocRepo && typeof allocRepo.find === 'function') {
              const allocs = await allocRepo.find({
                where: {
                  bookingId: String(booking.id),
                  status: In([
                    RoomUnitAllocationStatus.ASSIGNED,
                    RoomUnitAllocationStatus.CHECKED_IN,
                  ]),
                },
              });
              if (allocs.length > 0 && unitRepo && typeof unitRepo.find === 'function') {
                const uIds = allocs.map((a) => String(a.roomUnitId)).filter(Boolean);
                const units = uIds.length > 0 ? await unitRepo.find({ where: { id: In(uIds) } }) : [];
                const tasks =
                  hkRepo && typeof hkRepo.find === 'function' && uIds.length > 0
                    ? await hkRepo
                        .find({
                          where: {
                            unitId: In(uIds),
                            status: In([
                              HousekeepingTaskStatus.OPEN,
                              HousekeepingTaskStatus.IN_PROGRESS,
                              HousekeepingTaskStatus.CLEANED,
                              HousekeepingTaskStatus.ISSUE_REPORTED,
                            ]),
                          },
                        })
                        .catch(() => [])
                    : [];
                const taskByUnit = new Map(tasks.map((t) => [String(t.unitId), t]));
                const notReady = units
                  .map((u) => evaluatePhysicalUnitCheckInReadiness(u, taskByUnit.get(String(u.id)), now))
                  .filter((rd) => !rd.isReadyForHandover);
                if (notReady.length > 0) {
                  throw new ConflictException(
                    `ROOM_CLEANING_50M_BUFFER: ${notReady
                      .map((r) => r.reason || `Phòng #${r.roomNumber} đang dọn vệ sinh`)
                      .join(' · ')} Với hóa đơn nhiều phòng, vui lòng mở "Check-in đoàn hàng loạt" để nhận trước phòng sạch và chờ phòng đang dọn.`,
                  );
                }

                // Cập nhật các phân phòng vật lý sang CHECKED_IN
                for (const al of allocs) {
                  if (al.status === RoomUnitAllocationStatus.ASSIGNED && typeof allocRepo.save === 'function') {
                    al.status = RoomUnitAllocationStatus.CHECKED_IN;
                    al.checkedInAt = now;
                    await allocRepo.save(al);
                  }
                }
              }
            }
          } catch (err) {
            if (err instanceof ConflictException) throw err;
          }
        }

        // Ghi số khách thực tế đến ở từng phòng (có thể ít hơn số khách trên hóa đơn)
        const tickets = await findOrderTickets(manager, booking.id);
        const arrivingTickets = tickets.filter(
          (tk) =>
            tk.ticketStatus !== OrderTicketStatus.CANCELLED &&
            tk.ticketStatus !== OrderTicketStatus.CHECKED_OUT &&
            tk.ticketStatus !== OrderTicketStatus.CHECKED_IN,
        );
        await recordArrivedGuests(manager, booking, tickets, arrivingTickets, dto);

        const fromStatus = booking.status;
        const isFromNoShow = fromStatus === BookingStatus.NO_SHOW;
        const lateMinutes = windowEval.lateMinutes;

        booking.status = BookingStatus.CHECKED_IN;
        booking.actualCheckInAt = now;
        booking.checkInConfirmedBy = actor.id;
        booking.presenceVersion = Number(booking.presenceVersion || 1) + 1;
        if (lateMinutes > 0 || isFromNoShow) {
          booking.lateCheckInRecoveredAt = now;
        }

        const savedBooking = await bookingRepo.save(booking);

        // Đồng bộ các mã vé VE001..VE00N thuộc hóa đơn sang CHECKED_IN
        for (const tk of arrivingTickets) {
          tk.ticketStatus = OrderTicketStatus.CHECKED_IN;
          tk.checkedInAt = now;
          tk.checkedInBy = actor.id;
          tk.version = Number(tk.version || 1) + 1;
          await manager.getRepository(BookingOrderTicket).save(tk);
        }
        const guests = summarizeOrderGuests(tickets, booking.totalGuests);
        const arrivedNote =
          arrivingTickets.length > 0
            ? describeArrivedGuests(guests)
            : '';

        const syncedRoomIds = await this.recalculateAvailableRoomsSafe(manager, booking.id);

        const hours = Math.floor(lateMinutes / 60);
        const mins = lateMinutes % 60;
        const delayHuman =
          lateMinutes > 0
            ? hours > 0
              ? `trễ ${hours} giờ${mins > 0 ? ` ${mins} phút` : ''} (${lateMinutes} phút)`
              : `trễ ${lateMinutes} phút`
            : 'đúng giờ';

        const eventType =
          isFromNoShow || lateMinutes > 0
            ? PresenceEventType.LATE_CHECK_IN_RECOVERED
            : PresenceEventType.ARRIVAL_CONFIRMED;

        const presenceEvent = await presenceRepo.save(
          presenceRepo.create({
            bookingId: booking.id,
            hotelId: booking.hotelId,
            fromStatus,
            toStatus: BookingStatus.CHECKED_IN,
            actorType: PresenceActorType.USER,
            actorId: actor.id,
            eventType,
            lateMinutes,
            reason:
              dto.note?.trim() ||
              `Hoàn tất thủ tục Check-in muộn / Nhận phòng trễ tại quầy (${delayHuman})`,
            idempotencyKey: dto.commandId || null,
            occurredAt: now,
          }),
        );

        await logRepo.save(
          logRepo.create({
            bookingId: booking.id,
            changedBy: actor.id,
            actorType: 'USER',
            oldStatus: fromStatus,
            newStatus: BookingStatus.CHECKED_IN,
            note: noteWithGuests(
              dto.note?.trim() ||
                `Lễ tân xác nhận khách làm thủ tục Check-in trễ / Nhận phòng trễ (${delayHuman})`,
              arrivedNote,
            ),
          }),
        );

        return {
          booking: savedBooking,
          presenceEvent,
          fromStatus,
          isFromNoShow,
          lateMinutes,
          syncedRoomIds,
          alreadyCheckedIn: false,
          message:
            lateMinutes > 0
              ? `Xác nhận Check-in muộn thành công (${delayHuman})! Đã bàn giao phòng cho khách.`
              : 'Xác nhận nhận phòng tại quầy thành công!',
        };
      },
      { contextName: 'LateArrivalLifecycleService.executeLateCheckIn' },
    );

    if (this.realtimeGateway && !txRes.alreadyCheckedIn) {
      try {
        this.realtimeGateway.emitBookingStatusChanged({
          id: txRes.booking.id,
          bookingCode: txRes.booking.bookingCode,
          hotelId: txRes.booking.hotelId,
          userId: txRes.booking.userId,
          oldStatus: txRes.fromStatus,
          newStatus: BookingStatus.CHECKED_IN,
          changedAt: now.toISOString(),
          note: txRes.message,
        });
      } catch {}
    }

    return txRes;
  }

  /**
   * HÀM RIÊNG THỦ TỤC LỄ TÂN CHECK-OUT THU HỒI & HOÀN TRẢ PHÒNG VỀ TRẠNG THÁI TRỐNG KHI QUÁ 12:30 NGÀY HẠN CHÓT
   * (POST /booking-presence/:bookingId/release-expired-to-vacant):
   * - Chỉ cho phép thực thi khi ĐÃ QUA 12:30 của ngày lưu trú hạn chót (now > checkOutAt + 30 phút) mà khách vẫn không đến nhận phòng!
   * - Nếu chưa qua 12:30 ngày hạn chót -> Chặn tuyệt đối để bảo lưu quyền nhận phòng trễ của khách.
   * - Khi thực thi: Chặn vĩnh viễn nhận phòng đơn này (CLOSED_NO_SHOW), giải phóng toàn bộ giữ chỗ / phân buồng vật lý / stay-slots,
   *   đưa phòng vật lý (vốn khách chưa hề vào ở) về ngay trạng thái SẴN SÀNG TRỐNG (READY) và khôi phục tồn phòng trống (available_rooms)!
   */
  async executeExpiredUnarrivedCheckoutReleaseToVacant(
    bookingId: string,
    actor: { id: string; role: string },
    dto: ReleaseExpiredBookingInput = {},
    nowOverride?: Date,
  ) {
    const now = nowOverride ? new Date(nowOverride) : new Date();

    const txRes = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const presenceRepo = manager.getRepository(BookingPresenceEvent);
        const logRepo = manager.getRepository(BookingStatusLog);

        const booking = await bookingRepo
          .createQueryBuilder('booking')
          .setLock('pessimistic_write')
          .where('booking.id = :id', { id: String(bookingId) })
          .getOne();

        if (!booking) {
          throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
        }

        await this.assertStaffAtHotel(actor.id, actor.role, booking.hotelId);

        // Idempotent nếu đơn đã được đóng và hoàn trả phòng về trống trước đó
        if (booking.status === BookingStatus.CLOSED_NO_SHOW) {
          return {
            booking,
            alreadyReleased: true,
            releasedUnitNumbers: [] as string[],
            syncedRoomIds: [] as string[],
            fromStatus: BookingStatus.CLOSED_NO_SHOW,
            message: `Đơn ${booking.bookingCode} đã được đóng và hoàn trả phòng về trạng thái trống trước đó.`,
          };
        }

        if (booking.actualCheckInAt !== null || booking.status === BookingStatus.CHECKED_IN) {
          throw new ConflictException(
            'Khách đã nhận phòng thực tế và đang lưu trú — vui lòng dùng thủ tục Trả phòng lưu trú thông thường (sẽ kích hoạt dọn phòng 50 phút).',
          );
        }

        if (
          ![BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.NO_SHOW].includes(
            booking.status,
          )
        ) {
          throw new BadRequestException(
            `Không thể thực hiện thủ tục thu hồi trả phòng trống cho đơn ở trạng thái "${booking.status}".`,
          );
        }

        const graceMinutes = await this.resolveFinalCutoffGraceMinutes(booking.hotelId);
        const windowEval = evaluateBookingArrivalTimeWindow(
          {
            checkInAt: booking.checkInAt,
            checkOutAt: booking.checkOutAt,
            actualCheckInAt: booking.actualCheckInAt,
            status: booking.status,
            finalCutoffGraceMinutes: graceMinutes,
          },
          now,
        );

        // BẮT BUỘC PHẢI QUA 12:30 NGÀY HẠN CHÓT MỚI ĐƯỢC THU HỒI PHÒNG!
        if (!windowEval.canReceptionistReleaseToVacant) {
          throw new ConflictException(
            `NOT_PAST_FINAL_CUTOFF: Chưa qua hạn chót ${new Date(
              windowEval.finalCheckInCutoffAtIso,
            ).toLocaleString('vi-VN')} (12:30 ngày lưu trú hạn chót). Phải giữ nguyên phòng cho khách có thể đến làm thủ tục nhận phòng muộn!`,
          );
        }

        await assertBookingOperator(manager, booking, actor, 'CHECK_OUT', now);

        const releasedUnitNumbers: string[] = [];

        // 1. Giải phóng toàn bộ phân buồng vật lý (RoomUnitAllocation + RoomUnitStaySlot) & đưa phòng về trạng thái TRỐNG SẴN SÀNG (READY)
        if (typeof manager.getRepository === 'function') {
          try {
            const allocRepo = manager.getRepository(RoomUnitAllocation);
            const slotRepo = manager.getRepository(RoomUnitStaySlot);
            const unitRepo = manager.getRepository(RoomUnit);

            if (allocRepo && typeof allocRepo.find === 'function') {
              const allocs = await allocRepo.find({
                where: {
                  bookingId: String(booking.id),
                  status: In([RoomUnitAllocationStatus.ASSIGNED]),
                },
              });
              const unitIds = Array.from(
                new Set(allocs.map((a) => String(a.roomUnitId)).filter(Boolean)),
              );

              for (const al of allocs) {
                al.status = RoomUnitAllocationStatus.RELEASED;
                al.releasedAt = now;
                al.releaseReason = 'EXPIRED_CUTOFF_1230_RELEASED_TO_VACANT';
                await allocRepo.save(al);
              }

              if (slotRepo && typeof slotRepo.update === 'function') {
                await slotRepo.update(
                  { bookingId: String(booking.id), status: RoomUnitStaySlotStatus.ACTIVE },
                  { status: RoomUnitStaySlotStatus.RELEASED },
                );
              }

              // Khách chưa từng vào ở nên phòng vật lý được hoàn trả thẳng về trạng thái TRỐNG SẴN SÀNG (READY)
              if (unitIds.length > 0 && unitRepo && typeof unitRepo.find === 'function') {
                const units = await unitRepo.find({ where: { id: In(unitIds) } });
                for (const u of units) {
                  releasedUnitNumbers.push(u.roomNumber);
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
        }

        // 2. Đóng toàn bộ bộ mã vé VE001..VE00N chưa nhận phòng thuộc hóa đơn này
        if (typeof manager.getRepository === 'function') {
          try {
            const ticketRepo = manager.getRepository(BookingOrderTicket);
            if (ticketRepo && typeof ticketRepo.find === 'function' && typeof ticketRepo.save === 'function') {
              const tickets = await ticketRepo.find({ where: { bookingId: String(booking.id) } });
              for (const tk of tickets) {
                if (tk.allocatedRoomNumber && !releasedUnitNumbers.includes(tk.allocatedRoomNumber)) {
                  releasedUnitNumbers.push(tk.allocatedRoomNumber);
                }
                if (tk.ticketStatus !== OrderTicketStatus.CANCELLED) {
                  tk.ticketStatus = OrderTicketStatus.CHECKED_OUT;
                  tk.checkedOutAt = now;
                  tk.checkedOutBy = actor.id;
                  tk.version = Number(tk.version || 1) + 1;
                  await ticketRepo.save(tk);
                }
              }
            }
          } catch {}
        }

        // 3. Giải phóng giữ chỗ thương mại (BookingHold & BookingHoldItem COMMITTED -> RELEASED) để trả phòng về quỹ trống
        if (this.inventoryService && typeof this.inventoryService.releaseCommittedHold === 'function') {
          await this.inventoryService
            .releaseCommittedHold(
              booking.id,
              'Quá hạn chót 12:30 ngày cuối khách không đến — Lễ tân check-out hoàn trả phòng về trạng thái trống',
              manager,
            )
            .catch(() => null);
        }

        // 4. Đóng trạng thái đơn sang CLOSED_NO_SHOW (không tạo actualCheckInAt giả, ghi nhận lễ tân thực hiện đóng trả phòng trống)
        const fromStatus = booking.status;
        booking.status = BookingStatus.CLOSED_NO_SHOW;
        booking.noShowClosedAt = now;
        booking.checkOutConfirmedBy = actor.id;
        booking.presenceVersion = Number(booking.presenceVersion || 1) + 1;
        const savedBooking = await bookingRepo.save(booking);

        // 5. Đóng các nhiệm vụ mở của đơn (nếu có)
        if (typeof manager.getRepository === 'function') {
          try {
            const workRepo = manager.getRepository(GuestWorkTask);
            if (workRepo && typeof workRepo.find === 'function' && typeof workRepo.save === 'function') {
              const openTasks = await workRepo.find({
                where: {
                  bookingId: String(booking.id),
                  status: In([
                    WorkTaskStatus.CREATED,
                    WorkTaskStatus.ASSIGNED,
                    WorkTaskStatus.ACCEPTED,
                    WorkTaskStatus.IN_PROGRESS,
                  ]),
                },
              });
              for (const wt of openTasks) {
                if (wt.type === WorkTaskType.PRE_ARRIVAL_CONTACT || wt.type === WorkTaskType.CHECK_IN) {
                  wt.status = WorkTaskStatus.CANCELLED;
                  await workRepo.save(wt);
                }
              }
            }
          } catch {}
        }

        // 6. Tính lại available_rooms thực tế của các hạng phòng liên quan để hoàn trả phòng trống lên kệ
        const syncedRoomIds = await this.recalculateAvailableRoomsSafe(manager, booking.id);

        const releasedLabel =
          releasedUnitNumbers.length > 0
            ? ` (Đã trả trống buồng: ${releasedUnitNumbers.map((n) => `#${n}`).join(', ')})`
            : '';
        const reasonNote =
          dto.note?.trim() ||
          `Quá hạn chót ${new Date(windowEval.finalCheckInCutoffAtIso).toLocaleString(
            'vi-VN',
          )} mà khách không tới nhận phòng — Lễ tân thực hiện thủ tục Check-out hoàn trả phòng về trạng thái trống${releasedLabel}.`;

        await presenceRepo.save(
          presenceRepo.create({
            bookingId: booking.id,
            hotelId: booking.hotelId,
            fromStatus,
            toStatus: BookingStatus.CLOSED_NO_SHOW,
            actorType: PresenceActorType.USER,
            actorId: actor.id,
            eventType: PresenceEventType.NO_SHOW_CLOSED,
            reason: reasonNote,
            idempotencyKey: dto.commandId || null,
            occurredAt: now,
          }),
        );

        await logRepo.save(
          logRepo.create({
            bookingId: booking.id,
            changedBy: actor.id,
            actorType: 'USER',
            oldStatus: fromStatus,
            newStatus: BookingStatus.CLOSED_NO_SHOW,
            note: reasonNote,
          }),
        );

        this.logger.log(
          `[LateArrivalLifecycle] Đơn #${booking.bookingCode} quá hạn 12:30 không đến -> Lễ tân #${actor.id} đã đóng kỳ & hoàn trả phòng về trạng thái trống${releasedLabel}.`,
        );

        return {
          booking: savedBooking,
          alreadyReleased: false,
          releasedUnitNumbers,
          syncedRoomIds,
          fromStatus,
          message: `Đã hoàn tất thủ tục đóng kỳ quá hạn 12:30 và hoàn trả toàn bộ phòng của đơn ${booking.bookingCode} về trạng thái trống!`,
        };
      },
      { contextName: 'LateArrivalLifecycleService.executeExpiredUnarrivedCheckoutReleaseToVacant' },
    );

    if (this.realtimeGateway && !txRes.alreadyReleased) {
      try {
        this.realtimeGateway.emitBookingStatusChanged({
          id: txRes.booking.id,
          bookingCode: txRes.booking.bookingCode,
          hotelId: txRes.booking.hotelId,
          userId: txRes.booking.userId,
          oldStatus: txRes.fromStatus,
          newStatus: BookingStatus.CLOSED_NO_SHOW,
          changedAt: now.toISOString(),
          note: txRes.message,
        });
        for (const rId of txRes.syncedRoomIds) {
          this.realtimeGateway.emitInventoryUpdated({
            roomId: String(rId),
            hotelId: String(txRes.booking.hotelId),
          });
        }
      } catch {}
    }

    return txRes;
  }

  /**
   * Lễ tân hoặc Khách hàng ghi nhận thông báo khách dự kiến đến muộn (giữ phòng trong suốt thời hạn trước 12:30 ngày cuối).
   */
  async recordStaffOrCustomerLateNotice(
    bookingId: string,
    actor: { id: string; role: string },
    dto: { expectedArrivalAt: string; note?: string },
  ) {
    return await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const eventRepo = manager.getRepository(BookingPresenceEvent);

        const booking = await bookingRepo.findOne({
          where: { id: String(bookingId) },
          lock: { mode: 'pessimistic_write' },
        });
        if (!booking) {
          throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
        }

        const role = String(actor.role || '').toUpperCase();
        if (role === 'CUSTOMER' || role === 'USER') {
          if (String(booking.userId) !== String(actor.id)) {
            throw new ForbiddenException('Bạn không phải chủ sở hữu đơn đặt phòng này.');
          }
        } else {
          await this.assertStaffAtHotel(actor.id, actor.role, booking.hotelId);
        }

        if (
          booking.actualCheckInAt !== null ||
          ![BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.NO_SHOW].includes(
            booking.status,
          )
        ) {
          throw new ConflictException(
            `Không thể ghi nhận thông báo đến muộn cho đơn ở trạng thái "${booking.status}".`,
          );
        }

        const graceMinutes = await this.resolveFinalCutoffGraceMinutes(booking.hotelId);
        const checkInDate = new Date(booking.checkInAt);
        const finalCutoffDate = new Date(
          new Date(booking.checkOutAt).getTime() + graceMinutes * 60 * 1000,
        );
        const expectedDate = new Date(dto.expectedArrivalAt);

        if (
          Number.isNaN(expectedDate.getTime()) ||
          expectedDate < checkInDate ||
          expectedDate > finalCutoffDate
        ) {
          throw new BadRequestException(
            `Thời gian dự kiến đến muộn phải nằm từ ${checkInDate.toLocaleString(
              'vi-VN',
            )} đến trước hạn chót ${finalCutoffDate.toLocaleString('vi-VN')}.`,
          );
        }

        const noteText =
          dto.note?.trim() ||
          (role === 'CUSTOMER'
            ? 'Khách báo dự kiến đến nhận phòng muộn'
            : 'Lễ tân ghi nhận khách báo sẽ đến nhận phòng muộn');

        booking.lateArrivalExpectedAt = expectedDate;
        booking.lateArrivalNote = noteText;
        await bookingRepo.save(booking);

        await eventRepo.save(
          eventRepo.create({
            bookingId: booking.id,
            hotelId: booking.hotelId,
            fromStatus: booking.status,
            toStatus: booking.status,
            actorType: PresenceActorType.USER,
            actorId: actor.id,
            eventType: PresenceEventType.LATE_ARRIVAL_NOTICED,
            reason: `Dự kiến đến muộn lúc ${expectedDate.toLocaleString('vi-VN')}: ${noteText}`,
            occurredAt: new Date(),
          }),
        );

        return {
          success: true,
          data: {
            bookingId: booking.id,
            lateArrivalExpectedAt: booking.lateArrivalExpectedAt,
            lateArrivalNote: booking.lateArrivalNote,
          },
          message: 'Đã ghi nhận lịch hẹn nhận phòng muộn và bảo lưu phòng tới hạn chót thành công!',
        };
      },
      { contextName: 'LateArrivalLifecycleService.recordStaffOrCustomerLateNotice' },
    );
  }

  private async recalculateAvailableRoomsSafe(
    manager: EntityManager,
    bookingId: string,
  ): Promise<string[]> {
    if (typeof manager?.query !== 'function') return [];
    try {
      const brRows = await manager.query(
        `SELECT DISTINCT room_id AS roomId FROM booking_rooms WHERE booking_id = ?`,
        [bookingId],
      );
      if (!Array.isArray(brRows) || brRows.length === 0) return [];
      const roomIds: string[] = [];
      for (const r of brRows) {
        if (!r?.roomId) continue;
        const rid = String(r.roomId);
        roomIds.push(rid);
        await manager
          .query(
            `UPDATE rooms rm
             SET rm.available_rooms = GREATEST(
               0,
               rm.total_rooms - COALESCE((
                 SELECT SUM(br2.quantity)
                 FROM booking_rooms br2
                 INNER JOIN bookings b2 ON b2.id = br2.booking_id
                 WHERE br2.room_id = rm.id
                   AND b2.status = 'CHECKED_IN'
               ), 0)
             )
             WHERE rm.id = ?`,
            [rid],
          )
          .catch(() => undefined);
      }
      return roomIds;
    } catch {
      return [];
    }
  }
}
