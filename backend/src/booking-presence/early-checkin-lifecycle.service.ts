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
  ArrivedGuestsInput,
  describeArrivedGuests,
  noteWithGuests,
  recordArrivedGuests,
  summarizeOrderGuests,
} from '../bookings/services/stay-guest-count';
import { HotelStaff } from '../hotel-staff/entities/hotel-staff.entity';
import {
  HousekeepingTask,
  HousekeepingTaskStatus,
} from '../housekeeping/entities/housekeeping-task.entity';
import { POST_CHECKOUT_CLEANING_BUFFER_MINUTES } from '../housekeeping/post-checkout-cleaning.service';
import { PropertyClockService } from '../property-settings/property-clock.service';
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
  RoomUnitOperationalStatus,
} from '../room-units/entities/room-unit.entity';
import { Room } from '../rooms/entities/room.entity';
import {
  CheckInRoomIncident,
  CheckInRoomIncidentStatus,
} from './entities/checkin-room-incident.entity';
import { EarlyCheckInFeeSettlement } from './entities/early-checkin-fee-policy.entity';
import { EarlyCheckInFeePolicyService } from './early-checkin-fee-policy.service';
import {
  BookingPresenceEvent,
  PresenceActorType,
  PresenceEventType,
} from './entities/booking-presence-event.entity';

export type EarlyCheckInUnitOutcome =
  | 'NOT_EARLY_WINDOW'
  | 'ALLOWED_EARLY_VACANT_NO_PRIOR_CHECKOUT'
  | 'ALLOWED_EARLY_AFTER_50M_CLEANING_COMPLETED'
  | 'WAIT_50M_POST_CHECKOUT_CLEANING'
  | 'WAIT_HOUSEKEEPING_FINISH_AFTER_50M'
  | 'BLOCKED_PREVIOUS_GUEST_STILL_IN_ROOM'
  | 'BLOCKED_ROOM_INCIDENT_OR_OUT_OF_ORDER'
  | 'BLOCKED_UNVERIFIED';

export interface EarlyCheckInUnitEvaluation {
  unitId: string;
  roomNumber: string;
  roomTypeId: string;
  outcome: EarlyCheckInUnitOutcome;
  canEarlyCheckInNow: boolean;
  hadPriorCheckout: boolean;
  earlyMinutesBeforeSchedule: number;
  cleaningBufferMinutes: number;
  lastCheckedOutAtIso: string | null;
  earliestEarlyCheckInAtIso: string | null;
  remainingWaitMinutes: number;
  housekeepingState: string;
  operationalStatus: string;
  reason: string;
}

/**
 * HÀM THUẦN ĐÁNH GIÁ CHECK-IN SỚM KẾT HỢP KHOẢNG GIÃN CÁCH DỌN PHÒNG 50 PHÚT CỦA KHÁCH TRƯỚC:
 * 1. Nếu phòng trước đó LUÔN TRỐNG (không có lượt check-out của khách trước, trạng thái READY):
 *    -> Không cần đợi 50 phút dọn dẹp vệ sinh, cho phép lễ tân hoàn thành Check-in sớm ngay!
 * 2. Nếu phòng vừa có khách trước hoàn thành thủ tục Check-out lúc T_out (VD: Phòng 301 trả lúc 14:00):
 *    - Nếu khách sau tới sớm trong khoảng < T_out + 50 phút (VD: 14:00 hoặc 14:05):
 *      -> BẮT BUỘC CHỜ ĐỦ 50 PHÚT DỌN DẸP VỆ SINH (tới đúng 14:50 mới mở khóa Check-in sớm).
 *    - Nếu đã qua đủ 50 phút dọn dẹp vệ sinh xong xuôi (VD: Phòng 301 lúc >= 14:50, hoặc Phòng 304 trả 15:00 -> dọn xong 15:50 -> khách 2 tới 16:00 trước lịch 18:00):
 *      -> Cho phép hoàn thành thủ tục Check-in sớm ngay!
 */
export function evaluateEarlyCheckInUnitEligibility(
  params: {
    bookingCheckInAt: Date | string;
    unit: Pick<
      RoomUnit,
      | 'id'
      | 'roomNumber'
      | 'roomTypeId'
      | 'housekeepingState'
      | 'operationalStatus'
      | 'verificationStatus'
      | 'lastCheckedOutAt'
      | 'cleaningStartedAt'
      | 'cleaningExpectedReadyAt'
    >;
    activeCleaningTask?: Pick<
      HousekeepingTask,
      'id' | 'status' | 'startedAt' | 'dueAt' | 'expectedDurationMinutes'
    > | null;
    previousAllocationCheckedOutAt?: Date | string | null;
    isOccupiedByOtherGuest?: boolean;
    hasActiveIncidentHold?: boolean;
    cleaningBufferMinutes?: number;
  },
  now: Date = new Date(),
): EarlyCheckInUnitEvaluation {
  const unit = params.unit;
  const unitId = String(unit.id);
  const roomNumber = String(unit.roomNumber || unit.id);
  const roomTypeId = String(unit.roomTypeId);
  const hkState = String(unit.housekeepingState || RoomUnitHousekeepingState.READY);
  const opStatus = String(unit.operationalStatus || RoomUnitOperationalStatus.ACTIVE);
  const verStatus = String(unit.verificationStatus || 'VERIFIED');
  const bufferMinutes =
    params.cleaningBufferMinutes && params.cleaningBufferMinutes > 0
      ? Math.floor(params.cleaningBufferMinutes)
      : POST_CHECKOUT_CLEANING_BUFFER_MINUTES;

  const checkInDate = new Date(params.bookingCheckInAt);
  const nowMs = now.getTime();
  const checkInMs = checkInDate.getTime();
  const earlyMinutesBeforeSchedule =
    nowMs < checkInMs ? Math.max(1, Math.ceil((checkInMs - nowMs) / 60000)) : 0;

  if (nowMs >= checkInMs) {
    return {
      unitId,
      roomNumber,
      roomTypeId,
      outcome: 'NOT_EARLY_WINDOW',
      canEarlyCheckInNow: false,
      hadPriorCheckout: Boolean(unit.lastCheckedOutAt || params.previousAllocationCheckedOutAt),
      earlyMinutesBeforeSchedule: 0,
      cleaningBufferMinutes: bufferMinutes,
      lastCheckedOutAtIso: unit.lastCheckedOutAt
        ? new Date(unit.lastCheckedOutAt).toISOString()
        : null,
      earliestEarlyCheckInAtIso: null,
      remainingWaitMinutes: 0,
      housekeepingState: hkState,
      operationalStatus: opStatus,
      reason: 'Đã tới hoặc qua giờ nhận phòng theo lịch — sử dụng luồng Check-in đúng giờ / Check-in trễ.',
    };
  }

  if (verStatus === 'UNVERIFIED') {
    return {
      unitId,
      roomNumber,
      roomTypeId,
      outcome: 'BLOCKED_UNVERIFIED',
      canEarlyCheckInNow: false,
      hadPriorCheckout: false,
      earlyMinutesBeforeSchedule,
      cleaningBufferMinutes: bufferMinutes,
      lastCheckedOutAtIso: null,
      earliestEarlyCheckInAtIso: null,
      remainingWaitMinutes: 0,
      housekeepingState: hkState,
      operationalStatus: opStatus,
      reason: `Phòng #${roomNumber} chưa được xác minh kiểm định (UNVERIFIED).`,
    };
  }

  if (
    params.hasActiveIncidentHold ||
    (opStatus !== RoomUnitOperationalStatus.ACTIVE &&
      opStatus !== RoomUnitOperationalStatus.IN_SERVICE)
  ) {
    return {
      unitId,
      roomNumber,
      roomTypeId,
      outcome: 'BLOCKED_ROOM_INCIDENT_OR_OUT_OF_ORDER',
      canEarlyCheckInNow: false,
      hadPriorCheckout: false,
      earlyMinutesBeforeSchedule,
      cleaningBufferMinutes: bufferMinutes,
      lastCheckedOutAtIso: null,
      earliestEarlyCheckInAtIso: null,
      remainingWaitMinutes: 0,
      housekeepingState: hkState,
      operationalStatus: opStatus,
      reason: `Phòng #${roomNumber} đang tạm hoãn vì sự cố kỹ thuật / bảo trì — vui lòng đổi sang phòng khác cùng hạng tương tự.`,
    };
  }

  if (params.isOccupiedByOtherGuest) {
    return {
      unitId,
      roomNumber,
      roomTypeId,
      outcome: 'BLOCKED_PREVIOUS_GUEST_STILL_IN_ROOM',
      canEarlyCheckInNow: false,
      hadPriorCheckout: true,
      earlyMinutesBeforeSchedule,
      cleaningBufferMinutes: bufferMinutes,
      lastCheckedOutAtIso: null,
      earliestEarlyCheckInAtIso: null,
      remainingWaitMinutes: bufferMinutes,
      housekeepingState: hkState,
      operationalStatus: opStatus,
      reason: `Phòng #${roomNumber} hiện vẫn còn khách trước đang lưu trú chưa làm thủ tục Check-out (sau khi Check-out sẽ cần thêm ${bufferMinutes} phút dọn vệ sinh).`,
    };
  }

  // Xác định thời điểm khách trước vừa Check-out (nếu có)
  const candidateCheckoutTimestamps: number[] = [];
  if (unit.lastCheckedOutAt) {
    const t = new Date(unit.lastCheckedOutAt).getTime();
    if (!Number.isNaN(t)) candidateCheckoutTimestamps.push(t);
  }
  if (params.previousAllocationCheckedOutAt) {
    const t = new Date(params.previousAllocationCheckedOutAt).getTime();
    if (!Number.isNaN(t)) candidateCheckoutTimestamps.push(t);
  }
  if (unit.cleaningStartedAt) {
    const t = new Date(unit.cleaningStartedAt).getTime();
    if (!Number.isNaN(t)) candidateCheckoutTimestamps.push(t);
  }
  if (params.activeCleaningTask?.startedAt) {
    const t = new Date(params.activeCleaningTask.startedAt).getTime();
    if (!Number.isNaN(t)) candidateCheckoutTimestamps.push(t);
  }

  const lastCheckoutMs =
    candidateCheckoutTimestamps.length > 0 ? Math.max(...candidateCheckoutTimestamps) : null;
  const hadPriorCheckout = lastCheckoutMs !== null;

  const hasUnfinishedTask = Boolean(
    params.activeCleaningTask &&
      [
        HousekeepingTaskStatus.OPEN,
        HousekeepingTaskStatus.IN_PROGRESS,
        HousekeepingTaskStatus.CLEANED,
        HousekeepingTaskStatus.ISSUE_REPORTED,
      ].includes(params.activeCleaningTask.status),
  );
  const isPhysicalStateReady =
    hkState === RoomUnitHousekeepingState.READY && !hasUnfinishedTask;

  // NHÁNH A: Trước đó phòng luôn trống, không có khách trước vừa trả phòng
  if (!hadPriorCheckout) {
    if (isPhysicalStateReady) {
      return {
        unitId,
        roomNumber,
        roomTypeId,
        outcome: 'ALLOWED_EARLY_VACANT_NO_PRIOR_CHECKOUT',
        canEarlyCheckInNow: true,
        hadPriorCheckout: false,
        earlyMinutesBeforeSchedule,
        cleaningBufferMinutes: bufferMinutes,
        lastCheckedOutAtIso: null,
        earliestEarlyCheckInAtIso: now.toISOString(),
        remainingWaitMinutes: 0,
        housekeepingState: hkState,
        operationalStatus: opStatus,
        reason: `Phòng #${roomNumber} trống sẵn từ trước (không có khách vừa trả phòng) — Không cần đợi ${bufferMinutes} phút vệ sinh, đủ điều kiện Check-in sớm ngay!`,
      };
    }

    return {
      unitId,
      roomNumber,
      roomTypeId,
      outcome: 'WAIT_HOUSEKEEPING_FINISH_AFTER_50M',
      canEarlyCheckInNow: false,
      hadPriorCheckout: false,
      earlyMinutesBeforeSchedule,
      cleaningBufferMinutes: bufferMinutes,
      lastCheckedOutAtIso: null,
      earliestEarlyCheckInAtIso: null,
      remainingWaitMinutes: bufferMinutes,
      housekeepingState: hkState,
      operationalStatus: opStatus,
      reason: `Phòng #${roomNumber} hiện đang ở trạng thái buồng phòng ${hkState}, cần hoàn tất nghiệm thu READY trước khi nhận phòng sớm.`,
    };
  }

  // NHÁNH B: Phòng vừa có khách trước làm thủ tục Check-out lúc lastCheckoutMs -> áp dụng giãn cách 50 phút bắt buộc!
  const mandatory50mUnlockMs = lastCheckoutMs! + bufferMinutes * 60 * 1000;
  const expectedReadyCandidates = [mandatory50mUnlockMs];
  if (unit.cleaningExpectedReadyAt) {
    const t = new Date(unit.cleaningExpectedReadyAt).getTime();
    if (!Number.isNaN(t)) expectedReadyCandidates.push(t);
  }
  if (params.activeCleaningTask?.dueAt) {
    const t = new Date(params.activeCleaningTask.dueAt).getTime();
    if (!Number.isNaN(t)) expectedReadyCandidates.push(t);
  }
  const earliestUnlockMs = Math.max(...expectedReadyCandidates);
  const lastCheckoutDate = new Date(lastCheckoutMs!);
  const earliestUnlockDate = new Date(earliestUnlockMs);

  // Chưa đủ 50 phút giãn cách kể từ lúc khách trước Check-out (VD: trả 14:00, khách mới tới 14:00 hoặc 14:05 -> phải đợi tới 14:50!)
  if (nowMs < earliestUnlockMs) {
    const remainingWaitMinutes = Math.max(1, Math.ceil((earliestUnlockMs - nowMs) / 60000));
    const unlockTimeLabel = earliestUnlockDate.toLocaleTimeString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
    });
    const checkoutTimeLabel = lastCheckoutDate.toLocaleTimeString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
    });

    return {
      unitId,
      roomNumber,
      roomTypeId,
      outcome: 'WAIT_50M_POST_CHECKOUT_CLEANING',
      canEarlyCheckInNow: false,
      hadPriorCheckout: true,
      earlyMinutesBeforeSchedule,
      cleaningBufferMinutes: bufferMinutes,
      lastCheckedOutAtIso: lastCheckoutDate.toISOString(),
      earliestEarlyCheckInAtIso: earliestUnlockDate.toISOString(),
      remainingWaitMinutes,
      housekeepingState: hkState,
      operationalStatus: opStatus,
      reason: `Khách trước vừa Check-out phòng #${roomNumber} lúc ${checkoutTimeLabel} — Bắt buộc giãn cách ${bufferMinutes} phút để nhân viên lao công dọn dẹp vệ sinh & thay đồ dùng (còn ${remainingWaitMinutes} phút, từ ${unlockTimeLabel} mới được Check-in sớm).`,
    };
  }

  // Đã qua mốc 50 phút kể từ lúc khách trước Check-out (VD: 14:50 ở ví dụ 1, hoặc 16:00 sau mốc 15:50 ở ví dụ 2)
  if (!isPhysicalStateReady) {
    return {
      unitId,
      roomNumber,
      roomTypeId,
      outcome: 'WAIT_HOUSEKEEPING_FINISH_AFTER_50M',
      canEarlyCheckInNow: false,
      hadPriorCheckout: true,
      earlyMinutesBeforeSchedule,
      cleaningBufferMinutes: bufferMinutes,
      lastCheckedOutAtIso: lastCheckoutDate.toISOString(),
      earliestEarlyCheckInAtIso: earliestUnlockDate.toISOString(),
      remainingWaitMinutes: 0,
      housekeepingState: hkState,
      operationalStatus: opStatus,
      reason: `Đã qua ${bufferMinutes} phút từ lúc khách trước trả phòng #${roomNumber}, đang chờ buồng phòng bấm hoàn tất nghiệm thu READY để nhận phòng sớm.`,
    };
  }

  const completedTimeLabel = earliestUnlockDate.toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
  });
  return {
    unitId,
    roomNumber,
    roomTypeId,
    outcome: 'ALLOWED_EARLY_AFTER_50M_CLEANING_COMPLETED',
    canEarlyCheckInNow: true,
    hadPriorCheckout: true,
    earlyMinutesBeforeSchedule,
    cleaningBufferMinutes: bufferMinutes,
    lastCheckedOutAtIso: lastCheckoutDate.toISOString(),
    earliestEarlyCheckInAtIso: earliestUnlockDate.toISOString(),
    remainingWaitMinutes: 0,
    housekeepingState: hkState,
    operationalStatus: opStatus,
    reason: `Khách trước đã Check-out và phòng #${roomNumber} đã hoàn tất đủ ${bufferMinutes} phút dọn dẹp vệ sinh từ ${completedTimeLabel} — Đủ điều kiện Check-in sớm ngay!`,
  };
}

export interface ExecuteEarlyCheckInInput extends ArrivedGuestsInput {
  unitId?: string;
  assignments?: Array<{ ticketId?: string; unitId: string }>;
  acknowledgeEarlyFeeCollected?: boolean;
  earlyFeePaymentMethod?: 'CASH' | 'BANK_TRANSFER' | 'CARD' | string;
  earlyFeeReceiptRef?: string;
  waiveEarlyFeeByManager?: boolean;
  earlyFeeWaiverReason?: string;
  note?: string;
  commandId?: string;
}

export interface EarlyCheckInOperatorAuthorityInfo {
  canActorExecute: boolean;
  operatorRoleMode:
    | 'ASSIGNED_RECEPTIONIST'
    | 'DELEGATED_RECEPTIONIST'
    | 'MANAGER_FALLBACK'
    | 'ADMIN_FALLBACK'
    | 'BLOCKED_UNASSIGNED_STAFF';
  isPrimaryAssignedReceptionist: boolean;
  isManagerOrAdmin: boolean;
  assignedReceptionistId: string | null;
  assignedReceptionistName: string | null;
  blockedReason: string | null;
}

@Injectable()
export class EarlyCheckInLifecycleService {
  private readonly logger = new Logger(EarlyCheckInLifecycleService.name);

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(HotelStaff)
    private readonly hotelStaffRepo: Repository<HotelStaff>,
    private readonly dataSource: DataSource,
    private readonly propertyClock: PropertyClockService,
    @Optional()
    private readonly propertySettings?: PropertySettingsService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    private readonly earlyFeePolicyService?: EarlyCheckInFeePolicyService,
  ) {}

  /**
   * Kiểm tra chặt chẽ quyền thực hiện thủ tục Check-in sớm:
   * - Người thực hiện chuẩn: ĐÚNG nhân viên lễ tân phục vụ hóa đơn đặt vé này (booking.handledBy hoặc lễ tân trực thay B có ủy quyền).
   * - Dự phòng hợp lệ: Quản lý khách sạn (MANAGER) hoặc ADMIN vẫn thực hiện được khi cần.
   * - Mọi nhân viên lễ tân khác không phụ trách hóa đơn này đều bị chặn!
   */
  private async inspectEarlyCheckInOperatorAuthority(
    em: EntityManager,
    booking: Booking,
    actor: { id: string; role: string },
    now: Date,
  ): Promise<EarlyCheckInOperatorAuthorityInfo> {
    let assignedReceptionistName: string | null = null;
    if (booking.handledBy && typeof em?.query === 'function') {
      try {
        const rows = await em.query(
          `SELECT full_name AS fullName FROM users WHERE id = ? LIMIT 1`,
          [booking.handledBy],
        );
        if (Array.isArray(rows) && rows[0]?.fullName) {
          assignedReceptionistName = String(rows[0].fullName);
        }
      } catch {}
    }

    try {
      const auth = await assertBookingOperator(em, booking, actor, 'CHECK_IN', now);
      if (auth.mode === 'PRIMARY_HANDLER') {
        return {
          canActorExecute: true,
          operatorRoleMode: 'ASSIGNED_RECEPTIONIST',
          isPrimaryAssignedReceptionist: true,
          isManagerOrAdmin: false,
          assignedReceptionistId: booking.handledBy ? String(booking.handledBy) : null,
          assignedReceptionistName,
          blockedReason: null,
        };
      }
      if (auth.mode === 'COVERAGE_GRANT') {
        return {
          canActorExecute: true,
          operatorRoleMode: 'DELEGATED_RECEPTIONIST',
          isPrimaryAssignedReceptionist: true,
          isManagerOrAdmin: false,
          assignedReceptionistId: booking.handledBy ? String(booking.handledBy) : null,
          assignedReceptionistName,
          blockedReason: null,
        };
      }
      if (auth.mode === 'MANAGER') {
        return {
          canActorExecute: true,
          operatorRoleMode: 'MANAGER_FALLBACK',
          isPrimaryAssignedReceptionist: false,
          isManagerOrAdmin: true,
          assignedReceptionistId: booking.handledBy ? String(booking.handledBy) : null,
          assignedReceptionistName,
          blockedReason: null,
        };
      }
      return {
        canActorExecute: true,
        operatorRoleMode: 'ADMIN_FALLBACK',
        isPrimaryAssignedReceptionist: false,
        isManagerOrAdmin: true,
        assignedReceptionistId: booking.handledBy ? String(booking.handledBy) : null,
        assignedReceptionistName,
        blockedReason: null,
      };
    } catch (err) {
      const assignedLabel = assignedReceptionistName
        ? `${assignedReceptionistName} (#${booking.handledBy})`
        : booking.handledBy
          ? `NV #${booking.handledBy}`
          : 'chưa gán lễ tân';
      const detail =
        err instanceof Error && err.message.includes('STAFF_ABSENT')
          ? err.message
          : `NOT_ASSIGNED_INVOICE_RECEPTIONIST: Chỉ nhân viên lễ tân phụ trách phục vụ hóa đơn này (${assignedLabel}) — hoặc Quản lý khách sạn khi cần — mới được thực hiện thủ tục Check-in sớm.`;
      return {
        canActorExecute: false,
        operatorRoleMode: 'BLOCKED_UNASSIGNED_STAFF',
        isPrimaryAssignedReceptionist: false,
        isManagerOrAdmin: false,
        assignedReceptionistId: booking.handledBy ? String(booking.handledBy) : null,
        assignedReceptionistName,
        blockedReason: detail,
      };
    }
  }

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

  private async resolveCleaningBufferMinutes(hotelId: string): Promise<{
    cleaningBufferMinutes: number;
    ianaTimezone: string;
  }> {
    if (this.propertySettings && typeof this.propertySettings.getHotelSettings === 'function') {
      try {
        const s = (await this.propertySettings.getHotelSettings(hotelId)) as {
          cleaningBufferMinutes?: number;
          ianaTimezone?: string;
        };
        return {
          cleaningBufferMinutes:
            typeof s?.cleaningBufferMinutes === 'number' && s.cleaningBufferMinutes > 0
              ? s.cleaningBufferMinutes
              : POST_CHECKOUT_CLEANING_BUFFER_MINUTES,
          ianaTimezone: s?.ianaTimezone || 'Asia/Ho_Chi_Minh',
        };
      } catch {
        // Fallback mặc định 50 phút
      }
    }
    return {
      cleaningBufferMinutes: POST_CHECKOUT_CLEANING_BUFFER_MINUTES,
      ianaTimezone: 'Asia/Ho_Chi_Minh',
    };
  }

  /**
   * API Đọc trạng thái sẵn sàng Check-in sớm & kiểm tra xung đột 50 phút dọn dẹp sau Check-out của khách trước
   * (GET /booking-presence/:bookingId/early-check-in-status)
   */
  async getEarlyCheckInReadiness(
    bookingId: string,
    actor: { id: string; role: string },
    nowOverride?: Date,
  ) {
    const now = nowOverride ? new Date(nowOverride) : new Date();
    const booking = await this.bookingRepo.findOne({ where: { id: String(bookingId) } });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }

    const roleUpper = String(actor.role || '').toUpperCase();
    if (roleUpper === 'CUSTOMER' || roleUpper === 'USER') {
      if (String(booking.userId) !== String(actor.id)) {
        throw new ForbiddenException('Bạn không có quyền xem đơn đặt phòng này.');
      }
    } else {
      await this.assertStaffAtHotel(actor.id, actor.role, booking.hotelId);
    }

    const { cleaningBufferMinutes, ianaTimezone } = await this.resolveCleaningBufferMinutes(
      booking.hotelId,
    );

    const checkInDate = new Date(booking.checkInAt);
    const isEarlyWindow = now.getTime() < checkInDate.getTime();
    const earlyMinutesBeforeSchedule = isEarlyWindow
      ? Math.max(1, Math.ceil((checkInDate.getTime() - now.getTime()) / 60000))
      : 0;

    const em = this.dataSource.manager;
    const bookingRooms = await em
      .getRepository(BookingRoom)
      .find({ where: { bookingId: String(booking.id) } });
    const tickets = await em
      .getRepository(BookingOrderTicket)
      .find({
        where: { bookingId: String(booking.id) },
        order: { ticketIndex: 'ASC' },
      })
      .catch(() => [] as BookingOrderTicket[]);

    const activeAllocs = await em
      .getRepository(RoomUnitAllocation)
      .find({
        where: {
          bookingId: String(booking.id),
          status: In([RoomUnitAllocationStatus.ASSIGNED, RoomUnitAllocationStatus.CHECKED_IN]),
        },
      })
      .catch(() => [] as RoomUnitAllocation[]);

    const roomTypeIds = Array.from(
      new Set([
        ...bookingRooms.map((r) => String(r.roomId)),
        ...tickets.map((t) => String(t.roomTypeId)),
      ]),
    ).filter(Boolean);

    const hotelUnits =
      roomTypeIds.length > 0
        ? await em
            .getRepository(RoomUnit)
            .find({
              where: {
                hotelId: String(booking.hotelId),
                roomTypeId: In(roomTypeIds),
              },
              order: { roomNumber: 'ASC' },
            })
            .catch(() => [] as RoomUnit[])
        : [];

    const unitEvaluations = await this.buildUnitEarlyEvaluations(
      em,
      booking,
      hotelUnits,
      cleaningBufferMinutes,
      ianaTimezone,
      now,
    );

    const assignedUnitIds = Array.from(
      new Set([
        ...activeAllocs.map((a) => String(a.roomUnitId)),
        ...tickets
          .filter((t) => t.ticketStatus !== OrderTicketStatus.CANCELLED && t.allocatedUnitId)
          .map((t) => String(t.allocatedUnitId)),
      ]),
    ).filter(Boolean);

    const assignedEvaluations = assignedUnitIds
      .map((uid) => unitEvaluations.get(uid))
      .filter((x): x is EarlyCheckInUnitEvaluation => Boolean(x));

    const candidatesByRoomType: Record<string, EarlyCheckInUnitEvaluation[]> = {};
    for (const rtId of roomTypeIds) {
      candidatesByRoomType[rtId] = hotelUnits
        .filter((u) => String(u.roomTypeId) === rtId)
        .map((u) => unitEvaluations.get(String(u.id))!)
        .filter(Boolean)
        .sort((a, b) => {
          if (a.canEarlyCheckInNow !== b.canEarlyCheckInNow) {
            return a.canEarlyCheckInNow ? -1 : 1;
          }
          if (a.remainingWaitMinutes !== b.remainingWaitMinutes) {
            return a.remainingWaitMinutes - b.remainingWaitMinutes;
          }
          return a.roomNumber.localeCompare(b.roomNumber, 'en', { numeric: true });
        });
    }

    const canExecuteEarlyCheckInNow =
      isEarlyWindow &&
      [BookingStatus.PENDING, BookingStatus.CONFIRMED].includes(booking.status) &&
      (hotelUnits.length === 0 ||
        (assignedEvaluations.length > 0
          ? assignedEvaluations.every((ev) => ev.canEarlyCheckInNow)
          : Object.values(candidatesByRoomType).some((arr) =>
              arr.some((c) => c.canEarlyCheckInNow),
            )));

    const blockingWaitEvaluations = assignedEvaluations.filter((ev) => !ev.canEarlyCheckInNow);
    const maxRemainingWaitMinutes =
      blockingWaitEvaluations.length > 0
        ? Math.max(...blockingWaitEvaluations.map((ev) => ev.remainingWaitMinutes))
        : 0;

    const operatorAuthority =
      roleUpper === 'CUSTOMER' || roleUpper === 'USER'
        ? null
        : await this.inspectEarlyCheckInOperatorAuthority(em, booking, actor, now);

    const activeTicketsForFee = tickets.filter((t) => t.ticketStatus !== OrderTicketStatus.CANCELLED);
    const feeLinesInput =
      activeTicketsForFee.length > 0
        ? activeTicketsForFee.map((t) => ({
            ticketId: String(t.id),
            ticketLabel: t.ticketLabel,
            roomTypeId: String(t.roomTypeId),
            quantity: 1,
          }))
        : bookingRooms.map((br) => ({
            ticketId: null,
            ticketLabel: null,
            roomTypeId: String(br.roomId),
            quantity: Number(br.quantity || 1),
          }));

    const feeQuote = this.earlyFeePolicyService
      ? await this.earlyFeePolicyService.computeBookingEarlyCheckInFeeQuote(
          em,
          String(booking.hotelId),
          feeLinesInput,
        )
      : {
          totalEarlyCheckInFeeVnd: 0,
          requiresFeeCollection: false,
          lines: [],
        };

    return {
      bookingId: booking.id,
      bookingCode: booking.bookingCode,
      hotelId: booking.hotelId,
      status: booking.status,
      checkInAt: checkInDate.toISOString(),
      nowIso: now.toISOString(),
      isEarlyWindow,
      earlyMinutesBeforeSchedule,
      cleaningBufferMinutes,
      canExecuteEarlyCheckInNow:
        canExecuteEarlyCheckInNow && (operatorAuthority ? operatorAuthority.canActorExecute : false),
      maxRemainingWaitMinutes,
      operatorAuthority,
      feeQuote,
      assignedUnits: assignedEvaluations,
      tickets: tickets.map((t) => ({
        ticketId: t.id,
        ticketLabel: t.ticketLabel,
        ticketCode: t.ticketCode,
        roomTypeId: t.roomTypeId,
        roomTypeName: t.roomTypeName,
        allocatedUnitId: t.allocatedUnitId,
        allocatedRoomNumber: t.allocatedRoomNumber,
        ticketStatus: t.ticketStatus,
        earlyEvaluation: t.allocatedUnitId
          ? unitEvaluations.get(String(t.allocatedUnitId)) || null
          : null,
      })),
      candidatesByRoomType,
    };
  }

  /**
   * HÀM RIÊNG GHI NHẬN KHÁCH ĐẾN SỚM NHƯNG PHẢI CHỜ ĐỦ 50 PHÚT VỆ SINH CỦA KHÁCH TRƯỚC
   * (POST /booking-presence/:bookingId/early-check-in/wait-cleaning)
   */
  async recordEarlyArrivalWaiting50mCleaning(
    bookingId: string,
    actor: { id: string; role: string },
    dto: { unitId?: string; note?: string; commandId?: string } = {},
    nowOverride?: Date,
  ) {
    const now = nowOverride ? new Date(nowOverride) : new Date();

    return await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const ticketRepo = manager.getRepository(BookingOrderTicket);
        const taskRepo = manager.getRepository(HousekeepingTask);
        const logRepo = manager.getRepository(BookingStatusLog);

        const booking = await bookingRepo
          .createQueryBuilder('b')
          .setLock('pessimistic_write')
          .where('b.id = :id', { id: String(bookingId) })
          .getOne();
        if (!booking) {
          throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
        }

        await this.assertStaffAtHotel(actor.id, actor.role, booking.hotelId);
        await assertCommittedEntitlement(manager, booking);
        const waitOpAuth = await this.inspectEarlyCheckInOperatorAuthority(
          manager,
          booking,
          actor,
          now,
        );
        if (!waitOpAuth.canActorExecute) {
          throw new ForbiddenException(waitOpAuth.blockedReason || 'Không có quyền thực hiện.');
        }

        const { cleaningBufferMinutes, ianaTimezone } = await this.resolveCleaningBufferMinutes(
          booking.hotelId,
        );

        const tickets = await ticketRepo
          .find({ where: { bookingId: String(booking.id) }, order: { ticketIndex: 'ASC' } })
          .catch(() => [] as BookingOrderTicket[]);

        const targetUnitIds = new Set<string>();
        if (dto.unitId) targetUnitIds.add(String(dto.unitId));
        for (const t of tickets) {
          if (t.allocatedUnitId) targetUnitIds.add(String(t.allocatedUnitId));
        }

        const allocs = await manager
          .getRepository(RoomUnitAllocation)
          .find({
            where: {
              bookingId: String(booking.id),
              status: In([RoomUnitAllocationStatus.ASSIGNED]),
            },
          })
          .catch(() => [] as RoomUnitAllocation[]);
        for (const a of allocs) {
          if (a.roomUnitId) targetUnitIds.add(String(a.roomUnitId));
        }

        const units =
          targetUnitIds.size > 0
            ? await manager
                .getRepository(RoomUnit)
                .find({ where: { id: In([...targetUnitIds]) } })
            : [];
        const evalMap = await this.buildUnitEarlyEvaluations(
          manager,
          booking,
          units,
          cleaningBufferMinutes,
          ianaTimezone,
          now,
        );

        const waitList = [...evalMap.values()].filter((e) => !e.canEarlyCheckInNow);
        const maxRemain =
          waitList.length > 0
            ? Math.max(...waitList.map((w) => w.remainingWaitMinutes))
            : cleaningBufferMinutes;
        const latestUnlockIso =
          waitList
            .map((w) => w.earliestEarlyCheckInAtIso)
            .filter((x): x is string => Boolean(x))
            .sort()
            .pop() || new Date(now.getTime() + maxRemain * 60000).toISOString();

        for (const tk of tickets) {
          if (
            tk.ticketStatus === OrderTicketStatus.ISSUED_PENDING_CHECKIN &&
            (!tk.allocatedUnitId || !evalMap.get(String(tk.allocatedUnitId))?.canEarlyCheckInNow)
          ) {
            tk.ticketStatus = OrderTicketStatus.ARRIVED_WAITING_CLEANING;
            tk.arrivedWaitingAt = tk.arrivedWaitingAt || now;
            tk.version = Number(tk.version || 1) + 1;
            await ticketRepo.save(tk);
          }
        }

        // Thúc giục ưu tiên URGENT trên phiếu dọn phòng 50 phút của buồng đang có khách đến sớm chờ
        if (targetUnitIds.size > 0 && taskRepo && typeof taskRepo.find === 'function') {
          const openTasks = await taskRepo
            .find({
              where: {
                unitId: In([...targetUnitIds]),
                status: In([HousekeepingTaskStatus.OPEN, HousekeepingTaskStatus.IN_PROGRESS]),
              },
            })
            .catch(() => [] as HousekeepingTask[]);
          for (const ht of openTasks) {
            ht.priority = 'URGENT';
            ht.nextArrivalBookingId = String(booking.id);
            await taskRepo.save(ht);
          }
        }

        const unlockTimeStr = new Date(latestUnlockIso).toLocaleTimeString('vi-VN', {
          hour: '2-digit',
          minute: '2-digit',
        });
        const waitSummary =
          dto.note?.trim() ||
          `Khách đã đến sớm làm thủ tục Check-in nhưng phòng vừa có khách trước trả — Đang chờ đủ ${cleaningBufferMinutes} phút dọn vệ sinh (còn ~${maxRemain} phút, mở nhận phòng sớm từ ${unlockTimeStr}).`;

        booking.lateArrivalNote = waitSummary;
        booking.presenceVersion = Number(booking.presenceVersion || 1) + 1;
        await bookingRepo.save(booking);

        await logRepo.save(
          logRepo.create({
            bookingId: booking.id,
            changedBy: actor.id,
            actorType: 'USER',
            oldStatus: booking.status,
            newStatus: booking.status,
            note: waitSummary,
          }),
        );

        return {
          bookingId: booking.id,
          bookingCode: booking.bookingCode,
          status: booking.status,
          remainingWaitMinutes: maxRemain,
          earliestEarlyCheckInAt: latestUnlockIso,
          message: waitSummary,
        };
      },
      { contextName: 'EarlyCheckInLifecycleService.recordEarlyArrivalWaiting50mCleaning' },
    );
  }

  /**
   * HÀM RIÊNG THỰC THI CHECK-IN SỚM (POST /booking-presence/:bookingId/early-check-in):
   * - Nếu phòng trước đó không có khách ở (luôn trống, READY) -> Cho nhận phòng sớm ngay, không bắt chờ 50 phút!
   * - Nếu phòng vừa có khách trước Check-out -> Bắt buộc kiểm tra đã qua đủ 50 phút dọn dẹp vệ sinh và đạt READY mới cho nhận phòng sớm!
   */
  async executeEarlyCheckIn(
    bookingId: string,
    actor: { id: string; role: string },
    dto: ExecuteEarlyCheckInInput = {},
    nowOverride?: Date,
  ) {
    const now = nowOverride ? new Date(nowOverride) : new Date();

    const txRes = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const ticketRepo = manager.getRepository(BookingOrderTicket);
        const allocRepo = manager.getRepository(RoomUnitAllocation);
        const slotRepo = manager.getRepository(RoomUnitStaySlot);
        const unitRepo = manager.getRepository(RoomUnit);
        const presenceRepo = manager.getRepository(BookingPresenceEvent);
        const logRepo = manager.getRepository(BookingStatusLog);

        const booking = await bookingRepo
          .createQueryBuilder('b')
          .setLock('pessimistic_write')
          .where('b.id = :id', { id: String(bookingId) })
          .getOne();
        if (!booking) {
          throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
        }

        await this.assertStaffAtHotel(actor.id, actor.role, booking.hotelId);

        if (booking.status === BookingStatus.CHECKED_IN && booking.actualCheckInAt) {
          return {
            booking,
            alreadyCheckedIn: true,
            earlyMinutes: 0,
            fromStatus: BookingStatus.CHECKED_IN,
            checkedInRoomNumbers: [] as string[],
            message: 'Đơn đặt phòng này đã hoàn tất nhận phòng trước đó.',
          };
        }

        if (![BookingStatus.PENDING, BookingStatus.CONFIRMED].includes(booking.status)) {
          throw new BadRequestException(
            `Không thể làm thủ tục Check-in sớm từ trạng thái "${booking.status}".`,
          );
        }

        const checkInDate = new Date(booking.checkInAt);
        if (now.getTime() >= checkInDate.getTime()) {
          throw new BadRequestException(
            'NOT_EARLY_CHECKIN_WINDOW: Hiện tại đã đến hoặc qua giờ nhận phòng theo lịch — vui lòng dùng nút Check-in tiêu chuẩn hoặc Check-in trễ.',
          );
        }

        await assertCommittedEntitlement(manager, booking);
        const operatorAuth = await this.inspectEarlyCheckInOperatorAuthority(
          manager,
          booking,
          actor,
          now,
        );
        if (!operatorAuth.canActorExecute) {
          throw new ForbiddenException(
            operatorAuth.blockedReason ||
              'NOT_ASSIGNED_INVOICE_RECEPTIONIST: Chỉ lễ tân phụ trách phục vụ hóa đơn này (hoặc Quản lý khách sạn) mới được làm thủ tục Check-in sớm.',
          );
        }

        const { cleaningBufferMinutes, ianaTimezone } = await this.resolveCleaningBufferMinutes(
          booking.hotelId,
        );
        const earlyMinutes = Math.max(
          1,
          Math.ceil((checkInDate.getTime() - now.getTime()) / 60000),
        );

        const bookingRooms = await manager
          .getRepository(BookingRoom)
          .find({ where: { bookingId: String(booking.id) } });
        const tickets = await ticketRepo
          .find({
            where: { bookingId: String(booking.id) },
            order: { ticketIndex: 'ASC' },
          })
          .catch(() => [] as BookingOrderTicket[]);

        const existingAllocs = await allocRepo
          .find({
            where: {
              bookingId: String(booking.id),
              status: In([RoomUnitAllocationStatus.ASSIGNED, RoomUnitAllocationStatus.CHECKED_IN]),
            },
          })
          .catch(() => [] as RoomUnitAllocation[]);

        // Gom danh sách phòng vật lý cần kiểm tra 50 phút & bàn giao sớm
        const requestedAssignments = new Map<string, string>();
        if (Array.isArray(dto.assignments)) {
          for (const a of dto.assignments) {
            if (a.ticketId && a.unitId) {
              requestedAssignments.set(String(a.ticketId), String(a.unitId));
            }
          }
        }

        const targetUnitIds: string[] = [];
        const activeTickets = tickets.filter((t) => t.ticketStatus !== OrderTicketStatus.CANCELLED);
        // Ghi số khách thực tế đến ở từng phòng (có thể ít hơn số khách trên hóa đơn)
        await recordArrivedGuests(manager, booking, tickets, activeTickets, dto);

        if (activeTickets.length > 0) {
          for (let idx = 0; idx < activeTickets.length; idx += 1) {
            const tk = activeTickets[idx];
            const chosenUid =
              requestedAssignments.get(String(tk.id)) ||
              (idx === 0 && dto.unitId ? String(dto.unitId) : null) ||
              (tk.allocatedUnitId ? String(tk.allocatedUnitId) : null) ||
              (existingAllocs[idx]?.roomUnitId ? String(existingAllocs[idx].roomUnitId) : null);
            if (chosenUid) {
              targetUnitIds.push(chosenUid);
            }
          }
        } else {
          if (dto.unitId) {
            targetUnitIds.push(String(dto.unitId));
          } else {
            for (const al of existingAllocs) {
              if (al.roomUnitId) targetUnitIds.push(String(al.roomUnitId));
            }
          }
        }

        const roomTypeIds = Array.from(
          new Set([
            ...bookingRooms.map((r) => String(r.roomId)),
            ...activeTickets.map((t) => String(t.roomTypeId)),
          ]),
        ).filter(Boolean);

        // Kiểm tra & xác nhận thu lệ phí Check-in sớm theo hạng phòng (Standard = 0đ; Deluxe / Suite+ = theo quy định Quản lý)
        let collectedEarlyFeeVnd = 0;
        let feeSummaryNote = '';
        if (this.earlyFeePolicyService) {
          const feeLinesInput =
            activeTickets.length > 0
              ? activeTickets.map((t) => ({
                  ticketId: String(t.id),
                  ticketLabel: t.ticketLabel,
                  roomTypeId: String(t.roomTypeId),
                  quantity: 1,
                }))
              : bookingRooms.map((br) => ({
                  ticketId: null,
                  ticketLabel: null,
                  roomTypeId: String(br.roomId),
                  quantity: Number(br.quantity || 1),
                }));

          const feeQuote = await this.earlyFeePolicyService.computeBookingEarlyCheckInFeeQuote(
            manager,
            String(booking.hotelId),
            feeLinesInput,
          );

          if (feeQuote.totalEarlyCheckInFeeVnd > 0) {
            if (dto.waiveEarlyFeeByManager) {
              if (!operatorAuth.isManagerOrAdmin) {
                throw new ForbiddenException(
                  'RECEPTIONIST_CANNOT_WAIVE_EARLY_FEE: Nhân viên lễ tân không được tự ý miễn lệ phí Check-in sớm do Quản lý khách sạn quy định.',
                );
              }
              collectedEarlyFeeVnd = 0;
              feeSummaryNote = ` · Quản lý duyệt miễn lệ phí Check-in sớm (${feeQuote.totalEarlyCheckInFeeVnd.toLocaleString(
                'vi-VN',
              )} ₫ -> 0 ₫)`;
            } else {
              if (!dto.acknowledgeEarlyFeeCollected) {
                throw new BadRequestException(
                  `EARLY_CHECKIN_FEE_COLLECTION_REQUIRED: Hóa đơn có lệ phí Check-in sớm theo hạng phòng (do Quản lý khách sạn quy định) là ${feeQuote.totalEarlyCheckInFeeVnd.toLocaleString(
                    'vi-VN',
                  )} ₫ — nhân viên lễ tân phục vụ hóa đơn vui lòng xác nhận đã thu lệ phí trước khi giao phòng sớm.`,
                );
              }
              collectedEarlyFeeVnd = feeQuote.totalEarlyCheckInFeeVnd;
              const methodLabel = dto.earlyFeePaymentMethod || 'CASH';
              const receiptLabel = dto.earlyFeeReceiptRef?.trim()
                ? `, biên lai ${dto.earlyFeeReceiptRef.trim()}`
                : '';
              feeSummaryNote = ` · Đã thu lệ phí Check-in sớm: ${collectedEarlyFeeVnd.toLocaleString(
                'vi-VN',
              )} ₫ (${methodLabel}${receiptLabel})`;
            }

            const settlementRepo = manager.getRepository(EarlyCheckInFeeSettlement);
            if (
              settlementRepo &&
              typeof settlementRepo.create === 'function' &&
              typeof settlementRepo.save === 'function'
            ) {
              await settlementRepo.save(
                settlementRepo.create({
                  hotelId: String(booking.hotelId),
                  bookingId: String(booking.id),
                  totalFeeVnd: collectedEarlyFeeVnd,
                  paymentMethod: dto.waiveEarlyFeeByManager
                    ? 'MANAGER_WAIVED'
                    : String(dto.earlyFeePaymentMethod || 'CASH'),
                  receiptRef: dto.earlyFeeReceiptRef?.trim() || null,
                  waivedByManager: Boolean(dto.waiveEarlyFeeByManager),
                  waiverReason: dto.earlyFeeWaiverReason?.trim() || null,
                  lineItemsJson: feeQuote.lines.map((ln) => ({
                    ticketLabel: ln.ticketLabel,
                    roomTypeId: ln.roomTypeId,
                    roomTypeName: ln.roomTypeName,
                    tierGroup: ln.tierGroup,
                    feeVnd: dto.waiveEarlyFeeByManager ? 0 : ln.lineEarlyFeeVnd,
                  })),
                  collectedByStaffId: String(actor.id),
                  operatorRoleMode: operatorAuth.operatorRoleMode,
                  collectedAt: now,
                  commandId: dto.commandId || null,
                }),
              );
            }
          } else {
            feeSummaryNote = ' · Miễn lệ phí Check-in sớm (0 ₫)';
          }
        }

        const declaredUnitsForTypes =
          roomTypeIds.length > 0
            ? await unitRepo
                .find({
                  where: {
                    hotelId: String(booking.hotelId),
                    roomTypeId: In(roomTypeIds),
                  },
                })
                .catch(() => [] as RoomUnit[])
            : [];

        if (declaredUnitsForTypes.length > 0 && targetUnitIds.length === 0) {
          throw new ConflictException(
            'EARLY_CHECKIN_UNIT_REQUIRED: Vui lòng chọn số phòng vật lý để hệ thống kiểm tra trạng thái trống hoặc khoảng đệm dọn phòng 50 phút trước khi Check-in sớm.',
          );
        }

        const uniqueTargetUnitIds = Array.from(new Set(targetUnitIds));
        if (uniqueTargetUnitIds.length !== targetUnitIds.length) {
          throw new ConflictException(
            ' Không thể gán trùng một số phòng vật lý cho nhiều vé trong cùng hóa đơn.',
          );
        }

        const checkedInRoomNumbers: string[] = [];

        if (uniqueTargetUnitIds.length > 0) {
          const lockedUnits = await unitRepo
            .createQueryBuilder('u')
            .setLock('pessimistic_write')
            .where('u.id IN (:...ids)', { ids: uniqueTargetUnitIds })
            .orderBy('u.id', 'ASC')
            .getMany();

          if (lockedUnits.length !== uniqueTargetUnitIds.length) {
            throw new NotFoundException('Không tìm thấy đầy đủ phòng vật lý đã chọn để Check-in sớm.');
          }

          for (const u of lockedUnits) {
            if (String(u.hotelId) !== String(booking.hotelId)) {
              throw new ForbiddenException(
                `Phòng #${u.roomNumber} không thuộc cơ sở khách sạn của đơn đặt phòng.`,
              );
            }
          }

          const evalMap = await this.buildUnitEarlyEvaluations(
            manager,
            booking,
            lockedUnits,
            cleaningBufferMinutes,
            ianaTimezone,
            now,
          );

          const blockedEvals = uniqueTargetUnitIds
            .map((uid) => evalMap.get(uid)!)
            .filter((ev) => !ev.canEarlyCheckInNow);

          if (blockedEvals.length > 0) {
            const firstBlock = blockedEvals[0];
            const codePrefix =
              firstBlock.outcome === 'WAIT_50M_POST_CHECKOUT_CLEANING' ||
              firstBlock.outcome === 'WAIT_HOUSEKEEPING_FINISH_AFTER_50M'
                ? 'EARLY_CHECKIN_50M_CLEANING_BUFFER_ACTIVE'
                : firstBlock.outcome === 'BLOCKED_ROOM_INCIDENT_OR_OUT_OF_ORDER'
                  ? 'ROOM_INCIDENT_CHECKIN_SUSPENDED'
                  : 'EARLY_CHECKIN_NOT_READY';

            throw new ConflictException(
              `${codePrefix}: ${blockedEvals.map((b) => b.reason).join(' | ')}`,
            );
          }

          const stayNights = this.propertyClock.enumerateStayNights(
            booking.checkInAt,
            booking.checkOutAt,
            ianaTimezone,
          );
          const checkInLocalDate = this.propertyClock.toLocalDateStr(
            booking.checkInAt,
            ianaTimezone,
          );
          const checkOutLocalDate = this.propertyClock.toLocalDateStr(
            booking.checkOutAt,
            ianaTimezone,
          );

          // Kiểm tra không xung đột stay-slot với đơn khác
          if (stayNights.length > 0 && slotRepo && typeof slotRepo.find === 'function') {
            const conflicts = await slotRepo.find({
              where: {
                unitId: In(uniqueTargetUnitIds),
                stayDate: In(stayNights),
                status: RoomUnitStaySlotStatus.ACTIVE,
              },
            });
            if (conflicts.some((s) => String(s.bookingId) !== String(booking.id))) {
              throw new ConflictException(
                'ROOM_STAY_CONFLICT: Phòng đã chọn có lịch phân phòng trùng kỳ lưu trú với đơn khác.',
              );
            }
          }

          const unitById = new Map(lockedUnits.map((u) => [String(u.id), u]));

          for (let idx = 0; idx < uniqueTargetUnitIds.length; idx += 1) {
            const uid = uniqueTargetUnitIds[idx];
            const unit = unitById.get(uid)!;
            checkedInRoomNumbers.push(unit.roomNumber);

            let alloc = existingAllocs.find((a) => String(a.roomUnitId) === uid) || null;
            if (alloc) {
              alloc.status = RoomUnitAllocationStatus.CHECKED_IN;
              alloc.checkedInAt = now;
              await allocRepo.save(alloc);
            } else if (typeof allocRepo.create === 'function' && typeof allocRepo.save === 'function') {
              const allocCmdId = dto.commandId
                ? `${dto.commandId}:u:${uid}`
                : `early_ci_${booking.id}_${uid}_${now.getTime()}`;
              alloc = await allocRepo.save(
                allocRepo.create({
                  bookingId: String(booking.id),
                  bookingRoomId: bookingRooms[0]?.id ? String(bookingRooms[0].id) : null,
                  hotelId: String(booking.hotelId),
                  roomTypeId: String(unit.roomTypeId),
                  roomUnitId: String(unit.id),
                  status: RoomUnitAllocationStatus.CHECKED_IN,
                  checkInDate: checkInLocalDate,
                  checkOutDate: checkOutLocalDate,
                  assignedBy: String(actor.id),
                  assignedAt: now,
                  checkedInAt: now,
                  commandId: allocCmdId,
                  version: 1,
                }),
              );

              if (
                alloc &&
                stayNights.length > 0 &&
                slotRepo &&
                typeof slotRepo.create === 'function' &&
                typeof slotRepo.save === 'function'
              ) {
                for (const sd of stayNights) {
                  await slotRepo.save(
                    slotRepo.create({
                      allocationId: String(alloc.id),
                      bookingId: String(booking.id),
                      hotelId: String(booking.hotelId),
                      roomTypeId: String(unit.roomTypeId),
                      unitId: String(unit.id),
                      stayDate: sd,
                      status: RoomUnitStaySlotStatus.ACTIVE,
                    }),
                  );
                }
              }
            }

            if (activeTickets[idx]) {
              const tk = activeTickets[idx];
              tk.allocatedUnitId = String(unit.id);
              tk.allocatedRoomNumber = unit.roomNumber;
              tk.ticketStatus = OrderTicketStatus.CHECKED_IN;
              tk.checkedInAt = now;
              tk.checkedInBy = actor.id;
              tk.version = Number(tk.version || 1) + 1;
              await ticketRepo.save(tk);
            }
          }
        } else {
          for (const tk of activeTickets) {
            tk.ticketStatus = OrderTicketStatus.CHECKED_IN;
            tk.checkedInAt = now;
            tk.checkedInBy = actor.id;
            tk.version = Number(tk.version || 1) + 1;
            await ticketRepo.save(tk);
          }
        }

        const fromStatus = booking.status;
        booking.status = BookingStatus.CHECKED_IN;
        booking.actualCheckInAt = now;
        booking.checkInConfirmedBy = actor.id;
        booking.lateArrivalNote = null;
        booking.presenceVersion = Number(booking.presenceVersion || 1) + 1;
        const savedBooking = await bookingRepo.save(booking);

        const roomBadge =
          checkedInRoomNumbers.length > 0
            ? ` (Phòng: ${checkedInRoomNumbers.map((r) => `#${r}`).join(', ')})`
            : '';
        const earlyHours = Math.floor(earlyMinutes / 60);
        const earlyRemMins = earlyMinutes % 60;
        const earlyHuman =
          earlyHours > 0
            ? `sớm ${earlyHours} giờ${earlyRemMins > 0 ? ` ${earlyRemMins} phút` : ''}`
            : `sớm ${earlyMinutes} phút`;

        const operatorLabel =
          operatorAuth.operatorRoleMode === 'ASSIGNED_RECEPTIONIST'
            ? 'Lễ tân phụ trách hóa đơn thực hiện'
            : operatorAuth.operatorRoleMode === 'DELEGATED_RECEPTIONIST'
              ? 'Lễ tân trực thay được ủy quyền thực hiện'
              : 'Quản lý khách sạn thực hiện';

        const guests = summarizeOrderGuests(tickets, booking.totalGuests);
        const reasonNote =
          dto.note?.trim() ||
          `[${operatorLabel}] Hoàn tất thủ tục Check-in sớm & bàn giao phòng cho khách (${earlyHuman} trước lịch hẹn)${roomBadge}${feeSummaryNote}.`;

        await presenceRepo.save(
          presenceRepo.create({
            bookingId: booking.id,
            hotelId: booking.hotelId,
            fromStatus,
            toStatus: BookingStatus.CHECKED_IN,
            actorType: PresenceActorType.USER,
            actorId: actor.id,
            eventType: PresenceEventType.ARRIVAL_CONFIRMED,
            lateMinutes: 0,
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
            newStatus: BookingStatus.CHECKED_IN,
            note: noteWithGuests(
              reasonNote,
              activeTickets.length > 0
                ? describeArrivedGuests(guests)
                : '',
            ),
          }),
        );

        return {
          booking: savedBooking,
          alreadyCheckedIn: false,
          earlyMinutes,
          collectedEarlyFeeVnd,
          operatorRoleMode: operatorAuth.operatorRoleMode,
          fromStatus,
          checkedInRoomNumbers,
          message: `Xác nhận Check-in sớm thành công (${earlyHuman})${roomBadge}${feeSummaryNote}!`,
        };
      },
      { contextName: 'EarlyCheckInLifecycleService.executeEarlyCheckIn' },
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

  private async buildUnitEarlyEvaluations(
    em: EntityManager,
    booking: Booking,
    units: RoomUnit[],
    cleaningBufferMinutes: number,
    _ianaTimezone: string,
    now: Date,
  ): Promise<Map<string, EarlyCheckInUnitEvaluation>> {
    const result = new Map<string, EarlyCheckInUnitEvaluation>();
    if (units.length === 0) return result;

    const unitIds = units.map((u) => String(u.id));

    const openCleaningTasks = await em
      .getRepository(HousekeepingTask)
      .find({
        where: {
          unitId: In(unitIds),
          status: In([
            HousekeepingTaskStatus.OPEN,
            HousekeepingTaskStatus.IN_PROGRESS,
            HousekeepingTaskStatus.CLEANED,
            HousekeepingTaskStatus.ISSUE_REPORTED,
          ]),
        },
        order: { id: 'DESC' },
      })
      .catch(() => [] as HousekeepingTask[]);

    const taskByUnit = new Map<string, HousekeepingTask>();
    for (const t of openCleaningTasks) {
      const uid = String(t.unitId);
      if (!taskByUnit.has(uid)) taskByUnit.set(uid, t);
    }

    // Kiểm tra xem có khách trước đang CHECKED_IN hoặc vừa CHECKED_OUT trên các phòng này không
    const recentAllocs = await em
      .getRepository(RoomUnitAllocation)
      .find({
        where: {
          roomUnitId: In(unitIds),
          status: In([RoomUnitAllocationStatus.CHECKED_IN, RoomUnitAllocationStatus.CHECKED_OUT]),
        },
      })
      .catch(() => [] as RoomUnitAllocation[]);

    const occupiedUnitIds = new Set<string>();
    const latestCheckedOutByUnit = new Map<string, Date>();

    for (const al of recentAllocs) {
      if (String(al.bookingId) === String(booking.id)) continue;
      const uid = String(al.roomUnitId);
      if (al.status === RoomUnitAllocationStatus.CHECKED_IN) {
        occupiedUnitIds.add(uid);
      } else if (al.status === RoomUnitAllocationStatus.CHECKED_OUT && al.releasedAt) {
        const dt = new Date(al.releasedAt);
        const cur = latestCheckedOutByUnit.get(uid);
        if (!cur || dt.getTime() > cur.getTime()) {
          latestCheckedOutByUnit.set(uid, dt);
        }
      }
    }

    // Kiểm tra các sự cố phòng đang tạm hoãn chưa xử lý triệt để xong
    const openIncidents = await em
      .getRepository(CheckInRoomIncident)
      .find({
        where: {
          defectiveUnitId: In(unitIds),
          status: In([
            CheckInRoomIncidentStatus.REPORTED_AWAITING_MANAGER,
            CheckInRoomIncidentStatus.MANAGER_PAUSED_REMEDIATING,
            CheckInRoomIncidentStatus.COMPENSATED_SWAPPED_CHECKED_IN,
            CheckInRoomIncidentStatus.REFUNDED_NO_ROOM,
          ]),
        },
      })
      .catch(() => [] as CheckInRoomIncident[]);
    const incidentUnitIds = new Set(openIncidents.map((inc) => String(inc.defectiveUnitId)));

    // Tên hạng phòng (tuỳ chọn cho hiển thị)
    const typeIds = Array.from(new Set(units.map((u) => String(u.roomTypeId))));
    await em
      .getRepository(Room)
      .find({ where: { id: In(typeIds) } })
      .catch(() => [] as Room[]);

    for (const unit of units) {
      const uid = String(unit.id);
      const ev = evaluateEarlyCheckInUnitEligibility(
        {
          bookingCheckInAt: booking.checkInAt,
          unit,
          activeCleaningTask: taskByUnit.get(uid) || null,
          previousAllocationCheckedOutAt: latestCheckedOutByUnit.get(uid) || null,
          isOccupiedByOtherGuest: occupiedUnitIds.has(uid),
          hasActiveIncidentHold: incidentUnitIds.has(uid),
          cleaningBufferMinutes,
        },
        now,
      );
      result.set(uid, ev);
    }

    return result;
  }
}
