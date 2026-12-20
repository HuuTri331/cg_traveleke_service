import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { BOOKING_DOMAIN_EVENTS } from '../common/events/booking-domain-event-registry';
import { OutboxService } from '../outbox/outbox.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import {
  RoomUnit,
  RoomUnitHousekeepingState,
  RoomUnitOperationalStatus,
} from '../room-units/entities/room-unit.entity';
import { HousekeepingEvent } from './entities/housekeeping-event.entity';
import {
  HousekeepingTask,
  HousekeepingTaskKind,
  HousekeepingTaskStatus,
} from './entities/housekeeping-task.entity';

export const POST_CHECKOUT_CLEANING_BUFFER_MINUTES = 50;
export const POST_CHECKOUT_OVERDUE_ALERT_MINUTES = 70;

export interface ExecutePostCheckoutCleaningBufferInput {
  hotelId: string;
  bookingId: string;
  unitIds: string[];
  checkedOutAt?: Date;
  actorId?: string | null;
}

export interface PostCheckoutCleaningBufferResult {
  hotelId: string;
  bookingId: string;
  bufferMinutes: number;
  overdueThresholdMinutes: number;
  checkedOutAt: string;
  expectedReadyAt: string;
  affectedUnits: Array<{
    unitId: string;
    roomNumber: string;
    housekeepingState: RoomUnitHousekeepingState;
    taskId: string;
    nextArrivalBookingId: string | null;
    cleaningStartedAt: string;
    cleaningExpectedReadyAt: string;
  }>;
}

export interface PhysicalUnitCheckInReadiness {
  unitId: string;
  roomNumber: string;
  roomTypeId: string;
  housekeepingState: string;
  operationalStatus: string;
  verificationStatus: string;
  isReadyForHandover: boolean;
  isInCleaningBuffer: boolean;
  blockingStage:
    | 'NONE'
    | 'CLEANING_50M_BUFFER'
    | 'NEEDS_CLEANING_START'
    | 'AWAITING_INSPECTION'
    | 'OUT_OF_ORDER'
    | 'UNVERIFIED';
  cleaningTaskId: string | null;
  cleaningTaskStatus: string | null;
  cleaningStartedAt: string | null;
  cleaningExpectedReadyAt: string | null;
  remainingCleaningMinutes: number;
  elapsedCleaningMinutes: number;
  isOverdue50Minutes: boolean;
  isOverdue70Minutes: boolean;
  reason: string | null;
}

/**
 * Hàm thuần đánh giá điều kiện bàn giao phòng vật lý & khoảng đệm dọn phòng 50 phút.
 * Tách riêng độc lập để dùng nhất quán cho cả kiểm tra trước check-in và check-in đoàn hàng loạt.
 */
export function evaluatePhysicalUnitCheckInReadiness(
  unit: Pick<
    RoomUnit,
    | 'id'
    | 'roomNumber'
    | 'roomTypeId'
    | 'housekeepingState'
    | 'operationalStatus'
    | 'verificationStatus'
    | 'cleaningStartedAt'
    | 'cleaningExpectedReadyAt'
  >,
  activeTask?: Pick<
    HousekeepingTask,
    'id' | 'status' | 'startedAt' | 'dueAt' | 'createdAt' | 'expectedDurationMinutes'
  > | null,
  now: Date = new Date(),
): PhysicalUnitCheckInReadiness {
  const unitId = String(unit.id);
  const roomNumber = String(unit.roomNumber || unitId);
  const roomTypeId = String(unit.roomTypeId);
  const hkState = String(unit.housekeepingState || RoomUnitHousekeepingState.READY);
  const opStatus = String(unit.operationalStatus || RoomUnitOperationalStatus.ACTIVE);
  const verStatus = String(unit.verificationStatus || 'VERIFIED');

  if (verStatus === 'UNVERIFIED') {
    return {
      unitId,
      roomNumber,
      roomTypeId,
      housekeepingState: hkState,
      operationalStatus: opStatus,
      verificationStatus: verStatus,
      isReadyForHandover: false,
      isInCleaningBuffer: false,
      blockingStage: 'UNVERIFIED',
      cleaningTaskId: activeTask ? String(activeTask.id) : null,
      cleaningTaskStatus: activeTask ? String(activeTask.status) : null,
      cleaningStartedAt: null,
      cleaningExpectedReadyAt: null,
      remainingCleaningMinutes: 0,
      elapsedCleaningMinutes: 0,
      isOverdue50Minutes: false,
      isOverdue70Minutes: false,
      reason: `Phòng ${roomNumber} chưa được xác minh kiểm định (UNVERIFIED).`,
    };
  }

  if (
    opStatus !== RoomUnitOperationalStatus.ACTIVE &&
    opStatus !== RoomUnitOperationalStatus.IN_SERVICE
  ) {
    return {
      unitId,
      roomNumber,
      roomTypeId,
      housekeepingState: hkState,
      operationalStatus: opStatus,
      verificationStatus: verStatus,
      isReadyForHandover: false,
      isInCleaningBuffer: false,
      blockingStage: 'OUT_OF_ORDER',
      cleaningTaskId: activeTask ? String(activeTask.id) : null,
      cleaningTaskStatus: activeTask ? String(activeTask.status) : null,
      cleaningStartedAt: null,
      cleaningExpectedReadyAt: null,
      remainingCleaningMinutes: 0,
      elapsedCleaningMinutes: 0,
      isOverdue50Minutes: false,
      isOverdue70Minutes: false,
      reason: `Phòng ${roomNumber} đang tạm ngừng khai thác / bảo trì (${opStatus}).`,
    };
  }

  const hasActiveUnfinishedTask =
    activeTask &&
    [
      HousekeepingTaskStatus.OPEN,
      HousekeepingTaskStatus.IN_PROGRESS,
      HousekeepingTaskStatus.CLEANED,
      HousekeepingTaskStatus.ISSUE_REPORTED,
    ].includes(activeTask.status);

  if (hkState === RoomUnitHousekeepingState.READY && !hasActiveUnfinishedTask) {
    return {
      unitId,
      roomNumber,
      roomTypeId,
      housekeepingState: hkState,
      operationalStatus: opStatus,
      verificationStatus: verStatus,
      isReadyForHandover: true,
      isInCleaningBuffer: false,
      blockingStage: 'NONE',
      cleaningTaskId: null,
      cleaningTaskStatus: null,
      cleaningStartedAt: null,
      cleaningExpectedReadyAt: null,
      remainingCleaningMinutes: 0,
      elapsedCleaningMinutes: 0,
      isOverdue50Minutes: false,
      isOverdue70Minutes: false,
      reason: null,
    };
  }

  // Tính mốc bắt đầu dọn và dự kiến hoàn tất 50 phút
  const durationMinutes =
    Number(activeTask?.expectedDurationMinutes || 0) > 0
      ? Number(activeTask!.expectedDurationMinutes)
      : POST_CHECKOUT_CLEANING_BUFFER_MINUTES;

  const rawStart =
    activeTask?.startedAt ||
    unit.cleaningStartedAt ||
    (hkState === RoomUnitHousekeepingState.CLEANING ? activeTask?.createdAt : null) ||
    null;

  const startedAtDate = rawStart ? new Date(rawStart) : null;
  const rawExpected =
    unit.cleaningExpectedReadyAt ||
    (startedAtDate
      ? new Date(startedAtDate.getTime() + durationMinutes * 60 * 1000)
      : activeTask?.dueAt
        ? new Date(activeTask.dueAt)
        : null);
  const expectedReadyDate = rawExpected ? new Date(rawExpected) : null;

  const elapsedMs = startedAtDate ? Math.max(0, now.getTime() - startedAtDate.getTime()) : 0;
  const elapsedCleaningMinutes = startedAtDate ? Math.floor(elapsedMs / 60000) : 0;
  const remainingCleaningMinutes = expectedReadyDate
    ? Math.max(0, Math.ceil((expectedReadyDate.getTime() - now.getTime()) / 60000))
    : durationMinutes;

  const isOverdue50Minutes =
    startedAtDate !== null && elapsedMs > durationMinutes * 60 * 1000;
  // Đúng 70 phút chưa vượt ngưỡng; quá 70 phút (> 70 phút) mới cảnh báo quản lý (Chương 06.3 / VS04)
  const isOverdue70Minutes =
    startedAtDate !== null && elapsedMs > POST_CHECKOUT_OVERDUE_ALERT_MINUTES * 60 * 1000;

  let blockingStage: PhysicalUnitCheckInReadiness['blockingStage'] = 'CLEANING_50M_BUFFER';
  let reason: string;

  if (
    hkState === RoomUnitHousekeepingState.CLEAN ||
    hkState === RoomUnitHousekeepingState.INSPECTION_PENDING ||
    activeTask?.status === HousekeepingTaskStatus.CLEANED
  ) {
    blockingStage = 'AWAITING_INSPECTION';
    reason = `Phòng ${roomNumber} đã dọn xong, đang chờ nghiệm thu buồng phòng trước khi giao chìa khóa.`;
  } else if (!startedAtDate && activeTask?.status === HousekeepingTaskStatus.OPEN) {
    blockingStage = 'NEEDS_CLEANING_START';
    reason = `Phòng ${roomNumber} vừa trả khách trước, đang chờ nhân viên buồng phòng bắt đầu dọn (đệm vệ sinh ${durationMinutes} phút).`;
  } else {
    blockingStage = 'CLEANING_50M_BUFFER';
    const expectedTimeLabel = expectedReadyDate
      ? expectedReadyDate.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })
      : null;
    if (isOverdue70Minutes) {
      reason = `Phòng ${roomNumber} đang dọn vệ sinh quá ${POST_CHECKOUT_OVERDUE_ALERT_MINUTES} phút (đã báo Quản lý khách sạn kiểm tra).`;
    } else if (isOverdue50Minutes) {
      reason = `Phòng ${roomNumber} đang hoàn tất vệ sinh (đã qua mốc dự kiến ${durationMinutes} phút, đang cập nhật tiến độ).`;
    } else {
      reason = `Phòng ${roomNumber} vừa trả khách trước, đang dọn dẹp & tân trang vệ sinh (còn khoảng ${remainingCleaningMinutes}/${durationMinutes} phút${
        expectedTimeLabel ? `, dự kiến xong ${expectedTimeLabel}` : ''
      }).`;
    }
  }

  return {
    unitId,
    roomNumber,
    roomTypeId,
    housekeepingState: hkState,
    operationalStatus: opStatus,
    verificationStatus: verStatus,
    isReadyForHandover: false,
    isInCleaningBuffer: true,
    blockingStage,
    cleaningTaskId: activeTask ? String(activeTask.id) : null,
    cleaningTaskStatus: activeTask ? String(activeTask.status) : null,
    cleaningStartedAt: startedAtDate ? startedAtDate.toISOString() : null,
    cleaningExpectedReadyAt: expectedReadyDate ? expectedReadyDate.toISOString() : null,
    remainingCleaningMinutes,
    elapsedCleaningMinutes,
    isOverdue50Minutes,
    isOverdue70Minutes,
    reason,
  };
}

@Injectable()
export class PostCheckoutCleaningService {
  private readonly logger = new Logger(PostCheckoutCleaningService.name);

  constructor(
    @InjectRepository(HousekeepingTask)
    private readonly taskRepo: Repository<HousekeepingTask>,
    @InjectRepository(HousekeepingEvent)
    private readonly eventRepo: Repository<HousekeepingEvent>,
    @InjectRepository(RoomUnit)
    private readonly roomUnitRepo: Repository<RoomUnit>,
    private readonly dataSource: DataSource,
    @Optional() private readonly outboxService?: OutboxService,
    @Optional() private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  /**
   * HÀM RIÊNG HẬU CHECK-OUT: Kích hoạt khoảng đệm dọn phòng 50 phút cho mọi buồng vật lý vừa trả phòng.
   * Chuyển trạng thái phòng sang CLEANING ("Đang dọn dẹp"), khóa nhận phòng tức thì trong 50 phút
   * cho đến khi nhân sự buồng phòng hoàn tất vệ sinh & nghiệm thu chuyển về READY.
   */
  async executePostCheckoutCleaningBuffer(
    input: ExecutePostCheckoutCleaningBufferInput,
    externalManager?: EntityManager,
  ): Promise<PostCheckoutCleaningBufferResult> {
    const checkedOutAt = input.checkedOutAt ? new Date(input.checkedOutAt) : new Date();
    const expectedReadyAt = new Date(
      checkedOutAt.getTime() + POST_CHECKOUT_CLEANING_BUFFER_MINUTES * 60 * 1000,
    );
    const uniqueUnitIds = Array.from(
      new Set((input.unitIds || []).map((id) => String(id).trim()).filter(Boolean)),
    );

    if (uniqueUnitIds.length === 0) {
      return {
        hotelId: String(input.hotelId),
        bookingId: String(input.bookingId),
        bufferMinutes: POST_CHECKOUT_CLEANING_BUFFER_MINUTES,
        overdueThresholdMinutes: POST_CHECKOUT_OVERDUE_ALERT_MINUTES,
        checkedOutAt: checkedOutAt.toISOString(),
        expectedReadyAt: expectedReadyAt.toISOString(),
        affectedUnits: [],
      };
    }

    const runner = externalManager || this.dataSource.manager;
    const unitRepo =
      typeof runner.getRepository === 'function'
        ? runner.getRepository(RoomUnit)
        : this.roomUnitRepo;
    const taskRepo =
      typeof runner.getRepository === 'function'
        ? runner.getRepository(HousekeepingTask)
        : this.taskRepo;
    const eventRepo =
      typeof runner.getRepository === 'function'
        ? runner.getRepository(HousekeepingEvent)
        : this.eventRepo;

    const units =
      unitRepo && typeof unitRepo.find === 'function'
        ? await unitRepo.find({ where: { id: In(uniqueUnitIds) } })
        : [];
    const unitMap = new Map(units.map((u) => [String(u.id), u]));

    const affectedUnits: PostCheckoutCleaningBufferResult['affectedUnits'] = [];

    for (const unitId of uniqueUnitIds) {
      const unit = unitMap.get(unitId);
      const roomNumber = unit?.roomNumber || unitId;

      // Tìm lượt đặt phòng kế tiếp (nếu đã gán trước vào buồng vật lý này) để gắn ưu tiên URGENT
      let nextArrivalBookingId: string | null = null;
      if (typeof runner.query === 'function') {
        try {
          const upcomingRows = await runner.query(
            `SELECT booking_id AS bookingId
             FROM booking_order_tickets
             WHERE allocated_unit_id = ?
               AND booking_id != ?
               AND ticket_status IN ('ISSUED_PENDING_CHECKIN', 'ARRIVED_WAITING_CLEANING')
             ORDER BY id ASC
             LIMIT 1`,
            [unitId, input.bookingId],
          );
          if (Array.isArray(upcomingRows) && upcomingRows[0]?.bookingId) {
            nextArrivalBookingId = String(upcomingRows[0].bookingId);
          } else {
            const allocRows = await runner.query(
              `SELECT booking_id AS bookingId
               FROM room_unit_allocations
               WHERE room_unit_id = ?
                 AND booking_id != ?
                 AND status = 'ASSIGNED'
               ORDER BY check_in_date ASC, id ASC
               LIMIT 1`,
              [unitId, input.bookingId],
            );
            if (Array.isArray(allocRows) && allocRows[0]?.bookingId) {
              nextArrivalBookingId = String(allocRows[0].bookingId);
            }
          }
        } catch {
          nextArrivalBookingId = null;
        }
      }

      // Chuyển buồng vật lý sang trạng thái CLEANING (Đang dọn dẹp 50 phút sau trả phòng)
      if (unit && unitRepo && typeof unitRepo.save === 'function') {
        unit.housekeepingState = RoomUnitHousekeepingState.CLEANING;
        unit.cleaningStartedAt = checkedOutAt;
        unit.cleaningExpectedReadyAt = expectedReadyAt;
        unit.lastCheckedOutAt = checkedOutAt;
        unit.version = Number(unit.version || 1) + 1;
        await unitRepo.save(unit);
      } else if (unitRepo && typeof unitRepo.update === 'function') {
        await unitRepo
          .update(
            { id: unitId },
            {
              housekeepingState: RoomUnitHousekeepingState.CLEANING,
              cleaningStartedAt: checkedOutAt,
              cleaningExpectedReadyAt: expectedReadyAt,
              lastCheckedOutAt: checkedOutAt,
            },
          )
          .catch(async () => {
            await unitRepo.update(
              { id: unitId },
              { housekeepingState: RoomUnitHousekeepingState.CLEANING },
            );
          });
      }

      const sourceKey = `${BOOKING_DOMAIN_EVENTS.ROOM_CHECKOUT_CONFIRMED_V1}:${input.bookingId}:${unitId}`;
      let savedTask: HousekeepingTask | null =
        taskRepo && typeof taskRepo.findOne === 'function'
          ? await taskRepo.findOne({ where: { sourceEventKey: sourceKey } })
          : null;

      if (!savedTask && taskRepo && typeof taskRepo.create === 'function' && typeof taskRepo.save === 'function') {
        const createdTask = taskRepo.create({
          hotelId: String(input.hotelId),
          unitId,
          bookingId: String(input.bookingId),
          nextArrivalBookingId,
          kind: HousekeepingTaskKind.CHECKOUT_CLEAN,
          priority: nextArrivalBookingId ? 'URGENT' : 'NORMAL',
          status: HousekeepingTaskStatus.IN_PROGRESS,
          startedAt: checkedOutAt,
          dueAt: expectedReadyAt,
          expectedDurationMinutes: POST_CHECKOUT_CLEANING_BUFFER_MINUTES,
          overdueAlertThresholdMinutes: POST_CHECKOUT_OVERDUE_ALERT_MINUTES,
          overdueAlertSentAt: null,
          sourceEventKey: sourceKey,
          version: 1,
        });
        savedTask = await taskRepo.save(createdTask);

        if (eventRepo && typeof eventRepo.create === 'function' && typeof eventRepo.save === 'function') {
          await eventRepo
            .save(
              eventRepo.create({
                taskId: String(savedTask.id),
                hotelId: String(input.hotelId),
                unitId,
                eventType: 'POST_CHECKOUT_50M_CLEANING_STARTED',
                fromStatus: HousekeepingTaskStatus.OPEN,
                toStatus: HousekeepingTaskStatus.IN_PROGRESS,
                actorId: input.actorId ? String(input.actorId) : '0',
                note: `Khách cũ vừa trả phòng #${roomNumber}. Kích hoạt khoảng đệm dọn dẹp & tân trang vệ sinh ${POST_CHECKOUT_CLEANING_BUFFER_MINUTES} phút (dự kiến xong ${expectedReadyAt.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}).`,
                commandId: null,
              }),
            )
            .catch(() => undefined);
        }
      }

      affectedUnits.push({
        unitId,
        roomNumber,
        housekeepingState: RoomUnitHousekeepingState.CLEANING,
        taskId: savedTask ? String(savedTask.id) : '',
        nextArrivalBookingId,
        cleaningStartedAt: checkedOutAt.toISOString(),
        cleaningExpectedReadyAt: expectedReadyAt.toISOString(),
      });
    }

    this.logger.log(
      `[PostCheckoutCleaning50m] Đã chuyển ${affectedUnits.length} phòng vật lý (${affectedUnits
        .map((u) => u.roomNumber)
        .join(', ')}) của đơn #${input.bookingId} sang trạng thái ĐANG DỌN DẸP (${POST_CHECKOUT_CLEANING_BUFFER_MINUTES} phút).`,
    );

    return {
      hotelId: String(input.hotelId),
      bookingId: String(input.bookingId),
      bufferMinutes: POST_CHECKOUT_CLEANING_BUFFER_MINUTES,
      overdueThresholdMinutes: POST_CHECKOUT_OVERDUE_ALERT_MINUTES,
      checkedOutAt: checkedOutAt.toISOString(),
      expectedReadyAt: expectedReadyAt.toISOString(),
      affectedUnits,
    };
  }

  /**
   * Giám sát trên máy chủ: Khi thời gian dọn phòng vượt quá 70 phút (> 70 phút) mà chưa READY,
   * gửi đúng 1 cảnh báo duy nhất cho Quản lý khách sạn đó (Chương 06.3 / VS04).
   */
  async sweepOverdue70MinuteCleaningTasks(now: Date = new Date()): Promise<number> {
    if (!this.taskRepo || typeof this.taskRepo.find !== 'function') return 0;

    const activeTasks = await this.taskRepo.find({
      where: {
        status: In([
          HousekeepingTaskStatus.IN_PROGRESS,
          HousekeepingTaskStatus.CLEANED,
          HousekeepingTaskStatus.ISSUE_REPORTED,
        ]),
      },
      take: 100,
    });

    let alertedCount = 0;
    for (const task of activeTasks) {
      if (task.overdueAlertSentAt) continue;
      if (!task.startedAt) continue;

      const thresholdMinutes =
        Number(task.overdueAlertThresholdMinutes || 0) > 0
          ? Number(task.overdueAlertThresholdMinutes)
          : POST_CHECKOUT_OVERDUE_ALERT_MINUTES;

      const elapsedMs = now.getTime() - new Date(task.startedAt).getTime();
      // Phải vượt quá 70 phút (> 70 phút), đúng 70 phút chưa báo
      if (elapsedMs <= thresholdMinutes * 60 * 1000) {
        continue;
      }

      const unit = await this.roomUnitRepo
        .findOne({ where: { id: String(task.unitId) } })
        .catch(() => null);
      if (unit && unit.housekeepingState === RoomUnitHousekeepingState.READY) {
        continue;
      }

      task.overdueAlertSentAt = now;
      task.version = Number(task.version || 1) + 1;
      await this.taskRepo.save(task);
      alertedCount += 1;

      const elapsedMinutes = Math.floor(elapsedMs / 60000);
      const roomLabel = unit?.roomNumber || task.unitId;
      const stageLabel =
        task.status === HousekeepingTaskStatus.CLEANED
          ? 'chờ nghiệm thu buồng phòng'
          : task.status === HousekeepingTaskStatus.ISSUE_REPORTED
            ? 'đang vướng sự cố buồng phòng'
            : 'đang dọn vệ sinh chưa hoàn tất';

      await this.eventRepo
        .save(
          this.eventRepo.create({
            taskId: String(task.id),
            hotelId: String(task.hotelId),
            unitId: String(task.unitId),
            eventType: 'CLEANING_OVERDUE_70M_MANAGER_ALERT',
            fromStatus: task.status,
            toStatus: task.status,
            actorId: '0',
            note: `Cảnh báo Quản lý: Phòng #${roomLabel} đã quá ${elapsedMinutes} phút (vượt ngưỡng ${thresholdMinutes} phút), hiện ${stageLabel}.`,
            commandId: null,
          }),
        )
        .catch(() => undefined);

      // Tìm danh sách Quản lý khách sạn để gửi thông báo nội bộ đúng cơ sở
      if (this.realtimeGateway && typeof this.dataSource?.query === 'function') {
        try {
          const managers = await this.dataSource.query(
            `SELECT staff_user_id AS managerId
             FROM hotel_staff
             WHERE hotel_id = ? AND staff_role = 'MANAGER' AND status = 'ACTIVE'`,
            [task.hotelId],
          );
          if (Array.isArray(managers)) {
            for (const mgr of managers) {
              if (!mgr?.managerId) continue;
              this.realtimeGateway.emitSystemNotification({
                id: `hk70_${task.id}_${now.getTime()}`,
                type: 'warning',
                timestamp: now.toISOString(),
                scope: 'PRIVATE',
                userId: String(mgr.managerId),
                hotelId: String(task.hotelId),
                title: `Cảnh báo vệ sinh phòng #${roomLabel} quá ${thresholdMinutes} phút`,
                message: `Phòng #${roomLabel} bắt đầu dọn từ ${new Date(
                  task.startedAt,
                ).toLocaleTimeString('vi-VN', {
                  hour: '2-digit',
                  minute: '2-digit',
                })} (${elapsedMinutes} phút, ${stageLabel})${
                  task.nextArrivalBookingId ? ` · Ảnh hưởng đơn #${task.nextArrivalBookingId}` : ''
                }.`,
              });
            }
          }
        } catch (err) {
          this.logger.warn(
            `[PostCheckoutCleaning50m] Không thể gửi realtime cảnh báo 70 phút: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }

    return alertedCount;
  }
}
