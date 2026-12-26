import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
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
import { recordArrivedGuests } from '../bookings/services/stay-guest-count';
import {
  BookingCancellationRequest,
  CancellationRequestStatus,
} from '../cancellations/entities/booking-cancellation-request.entity';
import { HotelStaff } from '../hotel-staff/entities/hotel-staff.entity';
import {
  HousekeepingTask,
  HousekeepingTaskKind,
  HousekeepingTaskStatus,
} from '../housekeeping/entities/housekeeping-task.entity';
import {
  evaluatePhysicalUnitCheckInReadiness,
  POST_CHECKOUT_CLEANING_BUFFER_MINUTES,
} from '../housekeeping/post-checkout-cleaning.service';
import { PropertyClockService } from '../property-settings/property-clock.service';
import { PropertySettingsService } from '../property-settings/property-settings.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import {
  RoomUnitAllocation,
  RoomUnitAllocationStatus,
} from '../room-units/entities/room-unit-allocation.entity';
import { RoomUnitAllocationEvent } from '../room-units/entities/room-unit-allocation-event.entity';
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
  CheckInIncidentCategory,
  CheckInIncidentSeverity,
  CheckInRoomIncident,
  CheckInRoomIncidentStatus,
} from './entities/checkin-room-incident.entity';
import {
  BookingPresenceEvent,
  PresenceActorType,
  PresenceEventType,
} from './entities/booking-presence-event.entity';

export interface ReportCheckInRoomIncidentInput {
  defectiveUnitId: string;
  ticketId?: string;
  incidentCategory?: CheckInIncidentCategory | string;
  severity?: CheckInIncidentSeverity;
  incidentDescription: string;
  commandId?: string;
}

export interface ManagerHoldIncidentInput {
  managerRemediationNote: string;
  commandId?: string;
}

export interface CompensateSwapSameTierCheckInInput {
  substituteUnitId: string;
  managerRemediationNote?: string;
  /** Số khách thực tế vào phòng được đổi; bỏ trống = đủ như số đã đặt */
  arrivedGuestCount?: number;
  note?: string;
  commandId?: string;
}

export interface ResolveDefectiveRoomInput {
  resolutionNote?: string;
  commandId?: string;
}

export interface SubstituteRoomCandidateDto {
  unitId: string;
  roomNumber: string;
  floor: string | null;
  roomTypeId: string;
  roomTypeName: string;
  pricePerNight: number;
  housekeepingState: string;
}

/** Phòng cùng hạng không có khách nhưng còn đang dọn: khách có thể chọn chờ thay vì nhận lại tiền. */
export interface CleaningSameTypeRoomDto {
  roomNumber: string;
  expectedReadyAt: string | null;
}

/**
 * DỊCH VỤ ĐỘC LẬP XỬ LÝ SỰ CỐ PHÒNG KHI KHÁCH ĐẾN CHECK-IN:
 * 1. Nhân viên báo cáo sự cố phòng cho Quản lý (`reportRoomIncidentToManager`) -> Khóa phòng lỗi OUT_OF_ORDER & tạm hoãn check-in phòng lỗi.
 * 2. Quản lý xác nhận tạm hoãn check-in phòng lỗi & chỉ đạo xử lý triệt để (`managerSuspendAndDirectThoroughRemediation`).
 * 3. Đổi sang 1 phòng khác đúng cùng hạng (0đ phụ thu) và thực hiện Check-in phòng mới cho khách (`compensateSwapSameTierRoomAndCheckIn`).
 *    Không còn phòng cùng hạng nào trống thì hoàn tiền cho khách (`RoomIncidentRefundService`).
 * 4. Quản lý nghiệm thu mở lại phòng lỗi cũ sau khi đã xử lý triệt để (`resolveDefectiveRoomAfterThoroughFix`).
 */
@Injectable()
export class CheckInRoomIncidentService implements OnModuleInit {
  private readonly logger = new Logger(CheckInRoomIncidentService.name);

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(CheckInRoomIncident)
    private readonly incidentRepo: Repository<CheckInRoomIncident>,
    @InjectRepository(HotelStaff)
    private readonly hotelStaffRepo: Repository<HotelStaff>,
    private readonly dataSource: DataSource,
    private readonly propertyClock: PropertyClockService,
    @Optional()
    private readonly propertySettings?: PropertySettingsService,
    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  async onModuleInit(): Promise<void> {
    if (typeof this.dataSource?.query !== 'function') return;
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS checkin_room_incidents (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          hotel_id BIGINT UNSIGNED NOT NULL,
          booking_id BIGINT UNSIGNED NOT NULL,
          ticket_id BIGINT UNSIGNED NULL,
          ticket_label VARCHAR(20) NULL,
          defective_unit_id BIGINT UNSIGNED NOT NULL,
          defective_room_number VARCHAR(40) NOT NULL,
          room_type_id BIGINT UNSIGNED NOT NULL,
          room_type_name VARCHAR(150) NOT NULL,
          incident_category VARCHAR(40) NOT NULL DEFAULT 'OTHER',
          severity VARCHAR(20) NOT NULL DEFAULT 'HIGH',
          incident_description TEXT NOT NULL,
          status VARCHAR(45) NOT NULL DEFAULT 'REPORTED_AWAITING_MANAGER',
          reported_by_staff_id BIGINT UNSIGNED NOT NULL,
          reported_at DATETIME NOT NULL,
          manager_reviewed_by_id BIGINT UNSIGNED NULL,
          manager_reviewed_at DATETIME NULL,
          manager_remediation_note TEXT NULL,
          substitute_unit_id BIGINT UNSIGNED NULL,
          substitute_room_number VARCHAR(40) NULL,
          substitute_room_type_id BIGINT UNSIGNED NULL,
          substitute_room_type_name VARCHAR(150) NULL,
          compensated_swapped_by_id BIGINT UNSIGNED NULL,
          compensated_swapped_at DATETIME NULL,
          defective_resolved_by_id BIGINT UNSIGNED NULL,
          defective_resolved_at DATETIME NULL,
          resolution_note TEXT NULL,
          remediation_task_id BIGINT UNSIGNED NULL,
          command_id VARCHAR(120) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY ix_checkin_incidents_hotel_status (hotel_id, status),
          KEY ix_checkin_incidents_booking (booking_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
    } catch (err) {
      this.logger.warn(
        `[CheckInRoomIncident] Bỏ qua khởi tạo tự động bảng checkin_room_incidents: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async getStaffRoleAtHotel(
    actorUserId: string,
    actorSystemRole: string,
    hotelId: string,
    em?: EntityManager,
  ): Promise<{ isManagerOrAdmin: boolean; staffRole: string }> {
    if (String(actorSystemRole || '').toUpperCase() === 'ADMIN') {
      return { isManagerOrAdmin: true, staffRole: 'ADMIN' };
    }
    const repo = em ? em.getRepository(HotelStaff) : this.hotelStaffRepo;
    const relation = await repo.findOne({
      where: {
        staffUserId: String(actorUserId),
        hotelId: String(hotelId),
        status: 'ACTIVE',
      },
    });
    if (!relation) {
      throw new ForbiddenException(
        'Bạn không thuộc nhân sự đang hoạt động tại khách sạn này.',
      );
    }
    const staffRoleUpper = String((relation as any).staffRole || 'RECEPTIONIST').toUpperCase();
    return {
      isManagerOrAdmin: staffRoleUpper === 'MANAGER',
      staffRole: staffRoleUpper,
    };
  }

  private async assertHotelManagerOrAdmin(
    actor: { id: string; role: string },
    hotelId: string,
    em?: EntityManager,
  ): Promise<void> {
    const info = await this.getStaffRoleAtHotel(actor.id, actor.role, hotelId, em);
    if (!info.isManagerOrAdmin) {
      throw new ForbiddenException(
        'MANAGER_REQUIRED: Chỉ Quản lý khách sạn (MANAGER) hoặc Quản trị viên (ADMIN) mới có quyền phê duyệt tạm hoãn xử lý triệt để phòng sự cố.',
      );
    }
  }

  /**
   * Đọc danh sách sự cố phòng của 1 đơn đặt phòng & gợi ý các phòng trống sẵn sàng đúng cùng hạng để đổi cho khách
   * (GET /booking-presence/:bookingId/room-incidents)
   */
  async getBookingIncidentsAndSubstituteCandidates(
    bookingId: string,
    actor: { id: string; role: string },
    nowOverride?: Date,
  ) {
    const now = nowOverride ? new Date(nowOverride) : new Date();
    const booking = await this.bookingRepo.findOne({ where: { id: String(bookingId) } });
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }

    const staffAccess = await this.getStaffRoleAtHotel(
      actor.id,
      actor.role,
      booking.hotelId,
    );

    const em = this.dataSource.manager;
    const incidents = await this.incidentRepo.find({
      where: { bookingId: String(booking.id) },
      order: { id: 'DESC' },
    });

    const tickets = await em
      .getRepository(BookingOrderTicket)
      .find({ where: { bookingId: String(booking.id) }, order: { ticketIndex: 'ASC' } })
      .catch(() => [] as BookingOrderTicket[]);

    const allocs = await em
      .getRepository(RoomUnitAllocation)
      .find({
        where: {
          bookingId: String(booking.id),
          status: In([RoomUnitAllocationStatus.ASSIGNED, RoomUnitAllocationStatus.CHECKED_IN]),
        },
      })
      .catch(() => [] as RoomUnitAllocation[]);

    const bookingRooms = await em
      .getRepository(BookingRoom)
      .find({ where: { bookingId: String(booking.id) } });

    const allHotelRooms = await em
      .getRepository(Room)
      .find({ where: { hotelId: String(booking.hotelId) } })
      .catch(() => [] as Room[]);
    const roomMap = new Map(allHotelRooms.map((r) => [String(r.id), r]));

    const allHotelUnits = await em
      .getRepository(RoomUnit)
      .find({
        where: { hotelId: String(booking.hotelId) },
        order: { roomNumber: 'ASC' },
      })
      .catch(() => [] as RoomUnit[]);

    const substituteCandidatesBySourceType: Record<string, SubstituteRoomCandidateDto[]> = {};
    const cleaningRoomsBySourceType: Record<string, CleaningSameTypeRoomDto[]> = {};
    const relevantSourceTypeIds = Array.from(
      new Set([
        ...bookingRooms.map((r) => String(r.roomId)),
        ...tickets.map((t) => String(t.roomTypeId)),
        ...incidents.map((i) => String(i.roomTypeId)),
      ]),
    ).filter(Boolean);

    for (const srcTypeId of relevantSourceTypeIds) {
      const found = await this.findSameTypeUnits(
        em,
        booking,
        srcTypeId,
        allHotelRooms,
        allHotelUnits,
        now,
      );
      substituteCandidatesBySourceType[srcTypeId] = found.ready;
      cleaningRoomsBySourceType[srcTypeId] = found.cleaning;
    }

    const assignedUnitsForIncidentReport = allHotelUnits
      .filter((u) => {
        const uid = String(u.id);
        return (
          allocs.some((a) => String(a.roomUnitId) === uid) ||
          tickets.some((t) => String(t.allocatedUnitId) === uid)
        );
      })
      .map((u) => ({
        unitId: String(u.id),
        roomNumber: u.roomNumber,
        roomTypeId: String(u.roomTypeId),
        roomTypeName: roomMap.get(String(u.roomTypeId))?.name || `Hạng #${u.roomTypeId}`,
        operationalStatus: u.operationalStatus,
        housekeepingState: u.housekeepingState,
        ticketId:
          tickets.find((t) => String(t.allocatedUnitId) === String(u.id))?.id || null,
        ticketLabel:
          tickets.find((t) => String(t.allocatedUnitId) === String(u.id))?.ticketLabel || null,
      }));

    // Cho phép chọn cả phòng chưa gán chính thức nếu nhân viên vừa kiểm tra buồng trước khi bấm gán
    const selectableHotelUnits = allHotelUnits
      .filter((u) => relevantSourceTypeIds.includes(String(u.roomTypeId)))
      .map((u) => ({
        unitId: String(u.id),
        roomNumber: u.roomNumber,
        roomTypeId: String(u.roomTypeId),
        roomTypeName: roomMap.get(String(u.roomTypeId))?.name || `Hạng #${u.roomTypeId}`,
        operationalStatus: u.operationalStatus,
        housekeepingState: u.housekeepingState,
      }));

    const pendingRefund = await em.getRepository(BookingCancellationRequest).findOne({
      where: { bookingId: String(booking.id), status: CancellationRequestStatus.PENDING },
    });

    return {
      pendingRefund: pendingRefund?.roomIncidentId
        ? {
            requestId: String(pendingRefund.id),
            incidentId: String(pendingRefund.roomIncidentId),
            refundAmount: Math.round(Number(pendingRefund.refundAmount || 0)),
          }
        : null,
      cleaningRoomsBySourceType,
      bookingId: booking.id,
      bookingCode: booking.bookingCode,
      hotelId: booking.hotelId,
      bookingStatus: booking.status,
      isActorManagerOrAdmin: staffAccess.isManagerOrAdmin,
      actorStaffRole: staffAccess.staffRole,
      incidents,
      assignedUnits: assignedUnitsForIncidentReport,
      selectableHotelUnits,
      substituteCandidatesBySourceType,
    };
  }

  /**
   * Danh sách sự cố phòng khi Check-in toàn khách sạn cho Quản lý theo dõi & xử lý triệt để
   * (GET /booking-presence/hotel/:hotelId/room-incidents)
   */
  async listHotelCheckInIncidents(
    hotelId: string,
    actor: { id: string; role: string },
  ) {
    const access = await this.getStaffRoleAtHotel(actor.id, actor.role, String(hotelId));
    const incidents = await this.incidentRepo.find({
      where: { hotelId: String(hotelId) },
      order: { id: 'DESC' },
      take: 100,
    });
    return {
      hotelId: String(hotelId),
      isActorManagerOrAdmin: access.isManagerOrAdmin,
      incidents,
    };
  }

  /**
   * BƯỚC 1 (HÀM RIÊNG): NHÂN VIÊN BÁO CÁO SỰ CỐ PHÒNG CHO QUẢN LÝ KHI KHÁCH TỚI CHECK-IN
   * (POST /booking-presence/:bookingId/room-incidents/report)
   * - Tạm hoãn ngay thủ tục check-in trên phòng bị lỗi (khóa phòng lỗi sang OUT_OF_ORDER để không ai giao nhầm).
   * - Tạo phiếu sự cố kỹ thuật/buồng phòng khẩn cấp.
   * - Gửi cảnh báo trực tiếp cho Quản lý khách sạn để tạm hoãn xử lý triệt để phòng đó và mở phương án đổi phòng hạng tương tự cho khách.
   */
  async reportRoomIncidentToManager(
    bookingId: string,
    actor: { id: string; role: string },
    dto: ReportCheckInRoomIncidentInput,
    nowOverride?: Date,
  ) {
    if (!dto.incidentDescription || !dto.incidentDescription.trim()) {
      throw new BadRequestException('Vui lòng nhập mô tả chi tiết sự cố tại phòng cần báo Quản lý.');
    }
    const now = nowOverride ? new Date(nowOverride) : new Date();

    const txRes = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const bookingRepo = manager.getRepository(Booking);
        const unitRepo = manager.getRepository(RoomUnit);
        const roomRepo = manager.getRepository(Room);
        const ticketRepo = manager.getRepository(BookingOrderTicket);
        const hkRepo = manager.getRepository(HousekeepingTask);
        const incRepo = manager.getRepository(CheckInRoomIncident);
        const logRepo = manager.getRepository(BookingStatusLog);

        const booking = await bookingRepo
          .createQueryBuilder('b')
          .setLock('pessimistic_write')
          .where('b.id = :id', { id: String(bookingId) })
          .getOne();
        if (!booking) {
          throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
        }

        await this.getStaffRoleAtHotel(actor.id, actor.role, booking.hotelId, manager);
        await assertBookingOperator(manager, booking, actor, 'ROOM_INCIDENT', now);

        const defectiveUnit = await unitRepo.findOne({
          where: { id: String(dto.defectiveUnitId) },
        });
        if (!defectiveUnit) {
          throw new NotFoundException(`Không tìm thấy phòng vật lý #${dto.defectiveUnitId}.`);
        }
        if (String(defectiveUnit.hotelId) !== String(booking.hotelId)) {
          throw new ForbiddenException('Phòng báo sự cố không thuộc khách sạn của đơn đặt phòng.');
        }

        // Chống gửi lặp cùng commandId
        if (dto.commandId?.trim()) {
          const existing = await incRepo.findOne({
            where: { commandId: dto.commandId.trim() },
          });
          if (existing) {
            return {
              booking,
              incident: existing,
              substituteCandidates: [] as SubstituteRoomCandidateDto[],
              isReplay: true,
            };
          }
        }

        const roomType = await roomRepo
          .findOne({ where: { id: String(defectiveUnit.roomTypeId) } })
          .catch(() => null);
        const roomTypeName = roomType?.name || `Hạng #${defectiveUnit.roomTypeId}`;

        const matchedTicket = dto.ticketId
          ? await ticketRepo.findOne({ where: { id: String(dto.ticketId) } }).catch(() => null)
          : await ticketRepo
              .findOne({
                where: {
                  bookingId: String(booking.id),
                  allocatedUnitId: String(defectiveUnit.id),
                },
              })
              .catch(() => null);

        // 1. Khóa ngay phòng bị sự cố sang OUT_OF_ORDER để tạm hoãn nhận phòng vào buồng lỗi này
        defectiveUnit.operationalStatus = RoomUnitOperationalStatus.OUT_OF_ORDER;
        defectiveUnit.housekeepingState = RoomUnitHousekeepingState.DIRTY;
        defectiveUnit.notes = `[TẠM HOÃN CHECK-IN - SỰ CỐ PHÒNG ĐƠN ${booking.bookingCode}]: ${dto.incidentDescription.trim()}`;
        defectiveUnit.version = Number(defectiveUnit.version || 1) + 1;
        await unitRepo.save(defectiveUnit);

        // 2. Tạo phiếu buồng phòng / kỹ thuật khẩn cấp để xử lý triệt để phòng lỗi
        let remediationTaskId: string | null = null;
        if (hkRepo && typeof hkRepo.create === 'function' && typeof hkRepo.save === 'function') {
          const savedTask = await hkRepo.save(
            hkRepo.create({
              hotelId: String(booking.hotelId),
              unitId: String(defectiveUnit.id),
              bookingId: String(booking.id),
              kind: HousekeepingTaskKind.DEEP_CLEAN,
              priority: 'URGENT',
              status: HousekeepingTaskStatus.ISSUE_REPORTED,
              issueNote: `[BÁO QUẢN LÝ KHI KHÁCH ĐẾN CHECK-IN] Phòng #${defectiveUnit.roomNumber}: ${dto.incidentDescription.trim()}`,
              expectedDurationMinutes: POST_CHECKOUT_CLEANING_BUFFER_MINUTES,
              version: 1,
            }),
          );
          remediationTaskId = savedTask?.id ? String(savedTask.id) : null;
        }

        // 3. Lưu hồ sơ báo cáo sự cố trình Quản lý
        const incident = await incRepo.save(
          incRepo.create({
            hotelId: String(booking.hotelId),
            bookingId: String(booking.id),
            ticketId: matchedTicket ? String(matchedTicket.id) : null,
            ticketLabel: matchedTicket ? matchedTicket.ticketLabel : null,
            defectiveUnitId: String(defectiveUnit.id),
            defectiveRoomNumber: defectiveUnit.roomNumber,
            roomTypeId: String(defectiveUnit.roomTypeId),
            roomTypeName,
            incidentCategory: dto.incidentCategory || CheckInIncidentCategory.OTHER,
            severity: dto.severity || CheckInIncidentSeverity.HIGH,
            incidentDescription: dto.incidentDescription.trim(),
            status: CheckInRoomIncidentStatus.REPORTED_AWAITING_MANAGER,
            reportedByStaffId: String(actor.id),
            reportedAt: now,
            remediationTaskId,
            commandId: dto.commandId?.trim() || null,
          }),
        );

        const pauseNote = `Phát sinh sự cố tại phòng #${defectiveUnit.roomNumber} (${roomTypeName}) khi khách tới Check-in: "${dto.incidentDescription.trim()}". Đã báo cáo Quản lý khách sạn để tạm hoãn nhận phòng lỗi, xử lý triệt để phòng #${defectiveUnit.roomNumber} và đổi sang phòng khác đúng cùng hạng cho khách.`;

        booking.lateArrivalNote = pauseNote;
        booking.presenceVersion = Number(booking.presenceVersion || 1) + 1;
        await bookingRepo.save(booking);

        await logRepo.save(
          logRepo.create({
            bookingId: booking.id,
            changedBy: actor.id,
            actorType: 'USER',
            oldStatus: booking.status,
            newStatus: booking.status,
            note: pauseNote,
          }),
        );

        const allHotelRooms = await roomRepo
          .find({ where: { hotelId: String(booking.hotelId) } })
          .catch(() => [] as Room[]);
        const allHotelUnits = await unitRepo
          .find({ where: { hotelId: String(booking.hotelId) } })
          .catch(() => [] as RoomUnit[]);
        const { ready: substituteCandidates } = await this.findSameTypeUnits(
          manager,
          booking,
          String(defectiveUnit.roomTypeId),
          allHotelRooms,
          allHotelUnits,
          now,
        );

        return {
          booking,
          incident,
          substituteCandidates,
          isReplay: false,
        };
      },
      { contextName: 'CheckInRoomIncidentService.reportRoomIncidentToManager' },
    );

    // Gửi cảnh báo trực tiếp cho toàn bộ Quản lý (MANAGER) đang hoạt động tại khách sạn
    if (this.realtimeGateway && !txRes.isReplay && typeof this.dataSource?.query === 'function') {
      try {
        const managers = await this.dataSource.query(
          `SELECT staff_user_id AS managerId
           FROM hotel_staff
           WHERE hotel_id = ? AND staff_role = 'MANAGER' AND status = 'ACTIVE'`,
          [txRes.booking.hotelId],
        );
        if (Array.isArray(managers)) {
          for (const mgr of managers) {
            if (!mgr?.managerId) continue;
            this.realtimeGateway.emitSystemNotification({
              id: `ci_inc_${txRes.incident.id}_${now.getTime()}`,
              type: 'error',
              timestamp: now.toISOString(),
              scope: 'PRIVATE',
              userId: String(mgr.managerId),
              hotelId: String(txRes.booking.hotelId),
              title: `Khẩn: Sự cố phòng #${txRes.incident.defectiveRoomNumber} khi khách đến Check-in (${txRes.booking.bookingCode})`,
              message: `Nhân viên báo cáo phòng #${txRes.incident.defectiveRoomNumber} (${txRes.incident.roomTypeName}) gặp sự cố: "${txRes.incident.incidentDescription}". Vui lòng tạm hoãn phòng lỗi để xử lý triệt để và duyệt bù trừ đổi phòng cùng hạng cho khách.`,
            });
          }
        }
      } catch {}
    }

    return {
      incident: txRes.incident,
      substituteCandidates: txRes.substituteCandidates,
      message: `Đã báo cáo sự cố phòng #${txRes.incident.defectiveRoomNumber} cho Quản lý và tạm khóa phòng lỗi! Hiện có ${txRes.substituteCandidates.length} phòng trống sẵn sàng đúng cùng hạng để đổi cho khách.`,
    };
  }

  /**
   * BƯỚC 2 (HÀM RIÊNG DÀNH CHO QUẢN LÝ): QUẢN LÝ TẠM HOÃN THỦ TỤC TRÊN PHÒNG LỖI, CHỈ ĐẠO XỬ LÝ TRIỆT ĐỂ & PHÊ DUYỆT BÙ TRỪ ĐỔI PHÒNG CÙNG HẠNG
   * (POST /booking-presence/room-incidents/:incidentId/manager-hold)
   */
  async managerSuspendAndDirectThoroughRemediation(
    incidentId: string,
    actor: { id: string; role: string },
    dto: ManagerHoldIncidentInput,
    nowOverride?: Date,
  ) {
    if (!dto.managerRemediationNote || !dto.managerRemediationNote.trim()) {
      throw new BadRequestException(
        'Quản lý vui lòng nhập chỉ đạo xử lý triệt để cho phòng gặp sự cố.',
      );
    }
    const now = nowOverride ? new Date(nowOverride) : new Date();

    const txRes = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const incRepo = manager.getRepository(CheckInRoomIncident);
        const bookingRepo = manager.getRepository(Booking);
        const unitRepo = manager.getRepository(RoomUnit);
        const logRepo = manager.getRepository(BookingStatusLog);

        const incident = await incRepo.findOne({
          where: { id: String(incidentId) },
          lock: { mode: 'pessimistic_write' },
        });
        if (!incident) {
          throw new NotFoundException(`Không tìm thấy hồ sơ sự cố phòng #${incidentId}`);
        }

        await this.assertHotelManagerOrAdmin(actor, incident.hotelId, manager);

        const booking = await bookingRepo.findOne({
          where: { id: String(incident.bookingId) },
        });
        if (!booking) {
          throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${incident.bookingId}`);
        }

        assertIncidentNotRefunded(incident);

        const defectiveUnit = await unitRepo.findOne({
          where: { id: String(incident.defectiveUnitId) },
        });
        if (defectiveUnit) {
          defectiveUnit.operationalStatus = RoomUnitOperationalStatus.OUT_OF_ORDER;
          defectiveUnit.notes = `[QUẢN LÝ ĐÌNH CHỈ XỬ LÝ TRIỆT ĐỂ]: ${dto.managerRemediationNote.trim()}`;
          await unitRepo.save(defectiveUnit);
        }

        incident.status = CheckInRoomIncidentStatus.MANAGER_PAUSED_REMEDIATING;
        incident.managerReviewedById = String(actor.id);
        incident.managerReviewedAt = now;
        incident.managerRemediationNote = dto.managerRemediationNote.trim();
        const savedIncident = await incRepo.save(incident);

        const logNote = `[QUẢN LÝ XÁC NHẬN TẠM HOÃN & XỬ LÝ TRIỆT ĐỂ PHÒNG #${incident.defectiveRoomNumber}]: "${dto.managerRemediationNote.trim()}" — Cho phép đổi ngay sang 1 phòng khác đúng cùng hạng (${incident.roomTypeName}, 0đ phụ thu) và hoàn tất Check-in cho khách.`;
        await logRepo.save(
          logRepo.create({
            bookingId: booking.id,
            changedBy: actor.id,
            actorType: 'USER',
            oldStatus: booking.status,
            newStatus: booking.status,
            note: logNote,
          }),
        );

        return { booking, incident: savedIncident };
      },
      { contextName: 'CheckInRoomIncidentService.managerSuspendAndDirectThoroughRemediation' },
    );

    if (this.realtimeGateway && txRes.booking.handledBy) {
      try {
        this.realtimeGateway.emitSystemNotification({
          id: `mgr_hold_${txRes.incident.id}_${now.getTime()}`,
          type: 'info',
          timestamp: now.toISOString(),
          scope: 'PRIVATE',
          userId: String(txRes.booking.handledBy),
          hotelId: String(txRes.booking.hotelId),
          title: `Quản lý đã duyệt tạm hoãn phòng #${txRes.incident.defectiveRoomNumber} & cho đổi phòng cùng hạng`,
          message: `Đơn ${txRes.booking.bookingCode}: Quản lý đã khóa xử lý triệt để phòng #${txRes.incident.defectiveRoomNumber}. Lễ tân có thể bấm đổi sang phòng khác cùng hạng và Check-in ngay cho khách.`,
        });
      } catch {}
    }

    return {
      incident: txRes.incident,
      message: `Quản lý đã xác nhận tạm hoãn phòng #${txRes.incident.defectiveRoomNumber} để xử lý triệt để và mở quyền bù trừ đổi phòng cùng hạng cho khách!`,
    };
  }

  /**
   * BƯỚC 3 (HÀM RIÊNG): ĐỔI SANG 1 PHÒNG KHÁC ĐÚNG CÙNG HẠNG (0Đ PHỤ THU) & HOÀN TẤT CHECK-IN PHÒNG MỚI CHO KHÁCH
   * (POST /booking-presence/room-incidents/:incidentId/compensate-swap-checkin)
   * - Giữ nguyên phòng lỗi cũ ở trạng thái khóa OUT_OF_ORDER để kỹ thuật xử lý triệt để.
   * - Gỡ phân bổ khách khỏi phòng lỗi cũ, chuyển sang phòng thay thế đúng cùng hạng đang trống sẵn sàng (READY),
   *   và hoàn tất Check-in phòng mới ngay cho khách hàng!
   */
  async compensateSwapSameTierRoomAndCheckIn(
    incidentId: string,
    actor: { id: string; role: string },
    dto: CompensateSwapSameTierCheckInInput,
    nowOverride?: Date,
  ) {
    if (!dto.substituteUnitId || !String(dto.substituteUnitId).trim()) {
      throw new BadRequestException('Vui lòng chọn số phòng thay thế cùng hạng để đổi và Check-in cho khách.');
    }
    const now = nowOverride ? new Date(nowOverride) : new Date();

    const txRes = await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const incRepo = manager.getRepository(CheckInRoomIncident);
        const bookingRepo = manager.getRepository(Booking);
        const ticketRepo = manager.getRepository(BookingOrderTicket);
        const allocRepo = manager.getRepository(RoomUnitAllocation);
        const slotRepo = manager.getRepository(RoomUnitStaySlot);
        const allocEventRepo = manager.getRepository(RoomUnitAllocationEvent);
        const unitRepo = manager.getRepository(RoomUnit);
        const roomRepo = manager.getRepository(Room);
        const hkRepo = manager.getRepository(HousekeepingTask);
        const presenceRepo = manager.getRepository(BookingPresenceEvent);
        const logRepo = manager.getRepository(BookingStatusLog);

        const incident = await incRepo.findOne({
          where: { id: String(incidentId) },
          lock: { mode: 'pessimistic_write' },
        });
        if (!incident) {
          throw new NotFoundException(`Không tìm thấy hồ sơ sự cố phòng #${incidentId}`);
        }

        if (incident.status === CheckInRoomIncidentStatus.COMPENSATED_SWAPPED_CHECKED_IN) {
          const existingBooking = await bookingRepo.findOne({
            where: { id: String(incident.bookingId) },
          });
          return {
            booking: existingBooking!,
            incident,
            fromStatus: existingBooking?.status || BookingStatus.CHECKED_IN,
            alreadySwapped: true,
          };
        }

        const booking = await bookingRepo
          .createQueryBuilder('b')
          .setLock('pessimistic_write')
          .where('b.id = :id', { id: String(incident.bookingId) })
          .getOne();
        if (!booking) {
          throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${incident.bookingId}`);
        }

        assertIncidentNotRefunded(incident);
        const pendingRefund = await manager.getRepository(BookingCancellationRequest).findOne({
          where: {
            roomIncidentId: String(incident.id),
            status: CancellationRequestStatus.PENDING,
          },
        });
        if (pendingRefund) {
          throw new ConflictException(
            'Đang chờ khách xác nhận hoàn tiền cho phòng này. Hãy rút lại yêu cầu hoàn tiền trước khi đổi phòng.',
          );
        }

        const actorHotelRole = await this.getStaffRoleAtHotel(
          actor.id,
          actor.role,
          booking.hotelId,
          manager,
        );

        // Bắt buộc Quản lý đã xác nhận tạm hoãn phòng lỗi (MANAGER_PAUSED_REMEDIATING), HOẶC chính Quản lý/Admin trực tiếp thực hiện đổi & check-in
        if (
          incident.status === CheckInRoomIncidentStatus.REPORTED_AWAITING_MANAGER &&
          !actorHotelRole.isManagerOrAdmin
        ) {
          throw new ConflictException(
            'AWAITING_MANAGER_HOLD: Sự cố phòng đã được báo cáo — vui lòng chờ Quản lý khách sạn xác nhận tạm hoãn xử lý phòng lỗi trước khi đổi phòng Check-in cho khách.',
          );
        }

        if (!actorHotelRole.isManagerOrAdmin) {
          await assertBookingOperator(manager, booking, actor, 'CHECK_IN', now);
        }
        await assertCommittedEntitlement(manager, booking);

        if (String(dto.substituteUnitId) === String(incident.defectiveUnitId)) {
          throw new BadRequestException(
            `Không thể đổi sang chính phòng #${incident.defectiveRoomNumber} đang bị lỗi cần xử lý triệt để.`,
          );
        }

        const [defectiveUnit, substituteUnit] = await Promise.all([
          unitRepo.findOne({ where: { id: String(incident.defectiveUnitId) } }),
          unitRepo
            .createQueryBuilder('u')
            .setLock('pessimistic_write')
            .where('u.id = :id', { id: String(dto.substituteUnitId) })
            .getOne(),
        ]);

        if (!substituteUnit) {
          throw new NotFoundException(
            `Không tìm thấy phòng thay thế #${dto.substituteUnitId}.`,
          );
        }
        if (String(substituteUnit.hotelId) !== String(booking.hotelId)) {
          throw new ForbiddenException('Phòng thay thế không thuộc khách sạn của đơn đặt phòng.');
        }

        // Khách thuê hạng nào thì đổi đúng hạng đó, để số phòng được thuê của từng hạng không bị lệch
        if (String(substituteUnit.roomTypeId) !== String(incident.roomTypeId)) {
          throw new BadRequestException(
            `SAME_TIER_REQUIRED: Phòng #${substituteUnit.roomNumber} khác hạng "${incident.roomTypeName}" khách đã đặt. Chỉ được đổi sang phòng cùng hạng; nếu hạng này hết phòng thì lập yêu cầu hoàn tiền cho khách.`,
          );
        }

        // Kiểm tra phòng thay thế phải SẴN SÀNG (READY), không dính dọn 50 phút, không dính sự cố
        const subOpenTasks = await hkRepo
          .find({
            where: {
              unitId: String(substituteUnit.id),
              status: In([
                HousekeepingTaskStatus.OPEN,
                HousekeepingTaskStatus.IN_PROGRESS,
                HousekeepingTaskStatus.CLEANED,
                HousekeepingTaskStatus.ISSUE_REPORTED,
              ]),
            },
          })
          .catch(() => [] as HousekeepingTask[]);
        const subReadiness = evaluatePhysicalUnitCheckInReadiness(
          substituteUnit,
          subOpenTasks[0] || null,
          now,
        );
        if (!subReadiness.isReadyForHandover) {
          throw new ConflictException(
            `SUBSTITUTE_ROOM_NOT_READY: Phòng thay thế #${substituteUnit.roomNumber} hiện chưa sẵn sàng bàn giao (${
              subReadiness.reason || subReadiness.housekeepingState
            }).`,
          );
        }

        const settings =
          this.propertySettings && typeof this.propertySettings.getHotelSettings === 'function'
            ? await this.propertySettings.getHotelSettings(booking.hotelId).catch(() => null)
            : null;
        const ianaTz = settings?.ianaTimezone || 'Asia/Ho_Chi_Minh';
        const stayNights = this.remainingStayNights(booking, now, ianaTz);
        const checkInLocalDate = this.propertyClock.toLocalDateStr(booking.checkInAt, ianaTz);
        const checkOutLocalDate = this.propertyClock.toLocalDateStr(booking.checkOutAt, ianaTz);

        if (stayNights.length > 0 && slotRepo && typeof slotRepo.find === 'function') {
          const conflicts = await slotRepo.find({
            where: {
              unitId: String(substituteUnit.id),
              stayDate: In(stayNights),
              status: RoomUnitStaySlotStatus.ACTIVE,
            },
          });
          if (conflicts.some((c) => String(c.bookingId) !== String(booking.id))) {
            throw new ConflictException(
              `SUBSTITUTE_ROOM_OCCUPIED: Phòng thay thế #${substituteUnit.roomNumber} đã có lịch khách khác trong kỳ lưu trú này.`,
            );
          }
        }

        // 1. Giữ khóa phòng lỗi cũ ở OUT_OF_ORDER để tiếp tục xử lý triệt để, đồng thời gỡ phân bổ khách khỏi phòng lỗi
        if (defectiveUnit) {
          defectiveUnit.operationalStatus = RoomUnitOperationalStatus.OUT_OF_ORDER;
          await unitRepo.save(defectiveUnit);
        }

        const oldAllocs = await allocRepo
          .find({
            where: {
              bookingId: String(booking.id),
              roomUnitId: String(incident.defectiveUnitId),
              status: In([
                RoomUnitAllocationStatus.ASSIGNED,
                RoomUnitAllocationStatus.CHECKED_IN,
              ]),
            },
          })
          .catch(() => [] as RoomUnitAllocation[]);

        let inheritedBookingRoomId: string | null = null;
        for (const oldAl of oldAllocs) {
          inheritedBookingRoomId = inheritedBookingRoomId || oldAl.bookingRoomId || null;
          oldAl.status = RoomUnitAllocationStatus.MOVED_OUT;
          oldAl.releasedAt = now;
          oldAl.releaseReason = `DEFECTIVE_ROOM_INCIDENT_${incident.id}_SWAPPED_TO_${substituteUnit.roomNumber}`;
          await allocRepo.save(oldAl);

          if (slotRepo && typeof slotRepo.update === 'function') {
            await slotRepo.update(
              { allocationId: String(oldAl.id), status: RoomUnitStaySlotStatus.ACTIVE },
              { status: RoomUnitStaySlotStatus.RELEASED },
            );
          }
        }

        if (!inheritedBookingRoomId) {
          const bRooms = await manager
            .getRepository(BookingRoom)
            .find({ where: { bookingId: String(booking.id) } });
          inheritedBookingRoomId = bRooms[0]?.id ? String(bRooms[0].id) : null;
        }

        // 2. Tạo phân phòng mới ở trạng thái CHECKED_IN trên phòng thay thế cùng hạng (bù trừ 0đ phụ thu)
        const cmdKey = dto.commandId?.trim() || `inc_swap_${incident.id}_${now.getTime()}`;
        const newAlloc = await allocRepo.save(
          allocRepo.create({
            bookingId: String(booking.id),
            bookingRoomId: inheritedBookingRoomId,
            hotelId: String(booking.hotelId),
            roomTypeId: String(substituteUnit.roomTypeId),
            roomUnitId: String(substituteUnit.id),
            status: RoomUnitAllocationStatus.CHECKED_IN,
            checkInDate: checkInLocalDate,
            checkOutDate: checkOutLocalDate,
            assignedBy: String(actor.id),
            assignedAt: now,
            checkedInAt: now,
            commandId: `${cmdKey}:alloc`,
            version: 1,
          }),
        );

        if (
          stayNights.length > 0 &&
          slotRepo &&
          typeof slotRepo.create === 'function' &&
          typeof slotRepo.save === 'function'
        ) {
          for (const sd of stayNights) {
            await slotRepo.save(
              slotRepo.create({
                allocationId: String(newAlloc.id),
                bookingId: String(booking.id),
                hotelId: String(booking.hotelId),
                roomTypeId: String(substituteUnit.roomTypeId),
                unitId: String(substituteUnit.id),
                stayDate: sd,
                status: RoomUnitStaySlotStatus.ACTIVE,
              }),
            );
          }
        }

        if (allocEventRepo && typeof allocEventRepo.create === 'function') {
          await allocEventRepo
            .save(
              allocEventRepo.create({
                bookingId: String(booking.id),
                hotelId: String(booking.hotelId),
                allocationId: String(newAlloc.id),
                fromUnitId: String(incident.defectiveUnitId),
                toUnitId: String(substituteUnit.id),
                fromRoomTypeId: String(incident.roomTypeId),
                toRoomTypeId: String(substituteUnit.roomTypeId),
                eventType: 'ROOM_MOVED',
                moveType: 'SAME_ROOM_TYPE',
                priceDeltaVnd: 0,
                reason: `Bù trừ đổi phòng #${incident.defectiveRoomNumber} bị sự cố sang phòng #${substituteUnit.roomNumber} và Check-in cho khách`,
                actorId: String(actor.id),
                approvedBy: incident.managerReviewedById || String(actor.id),
                commandId: cmdKey,
              }),
            )
            .catch(() => undefined);
        }

        // 3. Cập nhật mã vé con (VE001...) sang phòng mới & CHECKED_IN
        const allTickets = await ticketRepo
          .find({ where: { bookingId: String(booking.id) }, order: { ticketIndex: 'ASC' } })
          .catch(() => [] as BookingOrderTicket[]);

        let targetTicket =
          allTickets.find(
            (t) =>
              (incident.ticketId && String(t.id) === String(incident.ticketId)) ||
              String(t.allocatedUnitId) === String(incident.defectiveUnitId),
          ) ||
          allTickets.find(
            (t) =>
              t.ticketStatus !== OrderTicketStatus.CANCELLED &&
              t.ticketStatus !== OrderTicketStatus.CHECKED_IN &&
              String(t.roomTypeId) === String(incident.roomTypeId),
          ) ||
          null;

        if (targetTicket) {
          targetTicket.allocatedUnitId = String(substituteUnit.id);
          targetTicket.allocatedRoomNumber = substituteUnit.roomNumber;
          await recordArrivedGuests(manager, booking, allTickets, [targetTicket], {
            ticketGuestCounts:
              dto.arrivedGuestCount === undefined
                ? undefined
                : [{ ticketId: String(targetTicket.id), guestCount: dto.arrivedGuestCount }],
          });
          targetTicket.ticketStatus = OrderTicketStatus.CHECKED_IN;
          targetTicket.checkedInAt = now;
          targetTicket.checkedInBy = actor.id;
          targetTicket.version = Number(targetTicket.version || 1) + 1;
          await ticketRepo.save(targetTicket);
        }

        // 4. Hoàn tất trạng thái CHECKED_IN trên Booking (giữ nguyên giá gốc khách đã đặt, 0đ phụ phí!)
        const fromStatus = booking.status;
        booking.status = BookingStatus.CHECKED_IN;
        booking.actualCheckInAt = booking.actualCheckInAt || now;
        booking.checkInConfirmedBy = booking.checkInConfirmedBy || actor.id;
        booking.lateArrivalNote = null;
        booking.presenceVersion = Number(booking.presenceVersion || 1) + 1;
        const savedBooking = await bookingRepo.save(booking);

        // 5. Cập nhật hồ sơ sự cố phòng (nếu Quản lý trực tiếp thực hiện từ bước 1 thì ghi luôn dấu duyệt Quản lý)
        if (!incident.managerReviewedById && actorHotelRole.isManagerOrAdmin) {
          incident.managerReviewedById = String(actor.id);
          incident.managerReviewedAt = now;
          incident.managerRemediationNote =
            dto.managerRemediationNote?.trim() ||
            `Quản lý trực tiếp đình chỉ phòng #${incident.defectiveRoomNumber} để xử lý triệt để và đổi phòng cho khách.`;
        }
        incident.status = CheckInRoomIncidentStatus.COMPENSATED_SWAPPED_CHECKED_IN;
        incident.substituteUnitId = String(substituteUnit.id);
        incident.substituteRoomNumber = substituteUnit.roomNumber;
        incident.substituteRoomTypeId = String(substituteUnit.roomTypeId);
        incident.substituteRoomTypeName = incident.roomTypeName;
        incident.compensatedSwappedById = String(actor.id);
        incident.compensatedSwappedAt = now;
        const savedIncident = await incRepo.save(incident);

        const swapSummary =
          dto.note?.trim() ||
          `Đã bù trừ đổi từ phòng sự cố #${incident.defectiveRoomNumber} sang phòng #${
            substituteUnit.roomNumber
          } (${incident.roomTypeName}, 0đ phụ thu) và hoàn tất Check-in nhận phòng cho khách. Phòng #${
            incident.defectiveRoomNumber
          } tiếp tục giữ khóa OUT_OF_ORDER để xử lý triệt để.`;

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
            reason: swapSummary,
            idempotencyKey: cmdKey,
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
            note: swapSummary,
          }),
        );

        return {
          booking: savedBooking,
          incident: savedIncident,
          fromStatus,
          alreadySwapped: false,
        };
      },
      { contextName: 'CheckInRoomIncidentService.compensateSwapSameTierRoomAndCheckIn' },
    );

    if (this.realtimeGateway && !txRes.alreadySwapped) {
      try {
        this.realtimeGateway.emitBookingStatusChanged({
          id: txRes.booking.id,
          bookingCode: txRes.booking.bookingCode,
          hotelId: txRes.booking.hotelId,
          userId: txRes.booking.userId,
          oldStatus: txRes.fromStatus,
          newStatus: BookingStatus.CHECKED_IN,
          changedAt: now.toISOString(),
          note: `Đã đổi sang phòng #${txRes.incident.substituteRoomNumber} và hoàn tất Check-in`,
        });
      } catch {}
    }

    return {
      booking: txRes.booking,
      incident: txRes.incident,
      alreadySwapped: txRes.alreadySwapped,
      message: `Đã bù trừ đổi sang phòng #${txRes.incident.substituteRoomNumber} (${txRes.incident.substituteRoomTypeName}, 0đ phụ thu) và hoàn tất Check-in nhận phòng cho khách! Phòng lỗi #${txRes.incident.defectiveRoomNumber} vẫn giữ khóa để xử lý triệt để.`,
    };
  }

  /**
   * BƯỚC 4 (HÀM RIÊNG DÀNH CHO QUẢN LÝ): XÁC NHẬN ĐÃ XỬ LÝ TRIỆT ĐỂ PHÒNG LỖI CŨ & MỞ LẠI PHÒNG VỀ TRẠNG THÁI SẴN SÀNG
   * (POST /booking-presence/room-incidents/:incidentId/resolve-defective-room)
   */
  async resolveDefectiveRoomAfterThoroughFix(
    incidentId: string,
    actor: { id: string; role: string },
    dto: ResolveDefectiveRoomInput = {},
    nowOverride?: Date,
  ) {
    const now = nowOverride ? new Date(nowOverride) : new Date();

    return await runWithDeadlockRetry(
      this.dataSource,
      async (manager: EntityManager) => {
        const incRepo = manager.getRepository(CheckInRoomIncident);
        const unitRepo = manager.getRepository(RoomUnit);
        const hkRepo = manager.getRepository(HousekeepingTask);

        const incident = await incRepo.findOne({
          where: { id: String(incidentId) },
          lock: { mode: 'pessimistic_write' },
        });
        if (!incident) {
          throw new NotFoundException(`Không tìm thấy hồ sơ sự cố phòng #${incidentId}`);
        }

        await this.assertHotelManagerOrAdmin(actor, incident.hotelId, manager);

        const defectiveUnit = await unitRepo.findOne({
          where: { id: String(incident.defectiveUnitId) },
        });
        if (defectiveUnit) {
          defectiveUnit.operationalStatus = RoomUnitOperationalStatus.ACTIVE;
          defectiveUnit.housekeepingState = RoomUnitHousekeepingState.READY;
          defectiveUnit.cleaningStartedAt = null;
          defectiveUnit.cleaningExpectedReadyAt = null;
          defectiveUnit.lastInspectedAt = now;
          defectiveUnit.lastInspectedBy = String(actor.id);
          defectiveUnit.notes =
            dto.resolutionNote?.trim() ||
            `Đã khắc phục sự cố & tổng vệ sinh triệt để ngày ${now.toLocaleString('vi-VN')}`;
          defectiveUnit.version = Number(defectiveUnit.version || 1) + 1;
          await unitRepo.save(defectiveUnit);
        }

        if (incident.remediationTaskId && hkRepo && typeof hkRepo.findOne === 'function') {
          const task = await hkRepo
            .findOne({ where: { id: String(incident.remediationTaskId) } })
            .catch(() => null);
          if (task) {
            task.status = HousekeepingTaskStatus.INSPECTED_READY;
            task.inspectorId = String(actor.id);
            task.inspectedAt = now;
            await hkRepo.save(task);
          }
        }

        incident.status = CheckInRoomIncidentStatus.DEFECTIVE_ROOM_RESOLVED;
        incident.defectiveResolvedById = String(actor.id);
        incident.defectiveResolvedAt = now;
        incident.resolutionNote =
          dto.resolutionNote?.trim() || 'Đã sửa chữa & nghiệm thu triệt để, mở lại khai thác READY.';
        const savedIncident = await incRepo.save(incident);

        return {
          incident: savedIncident,
          message: `Phòng #${incident.defectiveRoomNumber} đã được Quản lý nghiệm thu xử lý triệt để và đưa trở lại trạng thái trống sẵn sàng (READY)!`,
        };
      },
      { contextName: 'CheckInRoomIncidentService.resolveDefectiveRoomAfterThoroughFix' },
    );
  }

  /** Phòng cùng hạng đang trống, giao được ngay cho khách trong suốt kỳ ở còn lại. */
  async findReadySameTypeUnits(
    em: EntityManager,
    booking: Booking,
    roomTypeId: string,
    now: Date = new Date(),
  ): Promise<SubstituteRoomCandidateDto[]> {
    const where = { hotelId: String(booking.hotelId) };
    const [rooms, units] = await Promise.all([
      em.getRepository(Room).find({ where }),
      em.getRepository(RoomUnit).find({ where }),
    ]);
    return (await this.findSameTypeUnits(em, booking, roomTypeId, rooms, units, now)).ready;
  }

  /**
   * Các đêm khách còn ở tính từ bây giờ. Khách đến trễ một ngày thì đêm đã qua không được tính,
   * nếu không phòng có khách ở đêm trước và đã trả sẽ bị coi là hết phòng.
   */
  private remainingStayNights(booking: Booking, now: Date, timeZone: string): string[] {
    const nights = this.propertyClock.enumerateStayNights(
      booking.checkInAt,
      booking.checkOutAt,
      timeZone,
    );
    // Đêm của ngày D kết thúc lúc 12:00 ngày D+1
    const current = this.propertyClock.toLocalDateStr(new Date(now.getTime() - 12 * 3_600_000), timeZone);
    const remaining = nights.filter((night) => night >= current);
    return remaining.length > 0 ? remaining : nights.slice(-1);
  }

  private async findSameTypeUnits(
    em: EntityManager,
    booking: Booking,
    sourceRoomTypeId: string,
    allHotelRooms: Room[],
    allHotelUnits: RoomUnit[],
    now: Date,
  ): Promise<{ ready: SubstituteRoomCandidateDto[]; cleaning: CleaningSameTypeRoomDto[] }> {
    const room = allHotelRooms.find((r) => String(r.id) === String(sourceRoomTypeId));
    const settings =
      this.propertySettings && typeof this.propertySettings.getHotelSettings === 'function'
        ? await this.propertySettings.getHotelSettings(booking.hotelId).catch(() => null)
        : null;
    const stayNights = this.remainingStayNights(
      booking,
      now,
      settings?.ianaTimezone || 'Asia/Ho_Chi_Minh',
    );

    const occupiedSlots =
      stayNights.length > 0
        ? await em
            .getRepository(RoomUnitStaySlot)
            .find({
              where: {
                hotelId: String(booking.hotelId),
                stayDate: In(stayNights),
                status: RoomUnitStaySlotStatus.ACTIVE,
              },
            })
            .catch(() => [] as RoomUnitStaySlot[])
        : [];
    const busyUnitIds = new Set(occupiedSlots.map((s) => String(s.unitId)));

    const unitIds = allHotelUnits.map((u) => String(u.id));
    const openTasks =
      unitIds.length > 0
        ? await em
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
            })
            .catch(() => [] as HousekeepingTask[])
        : [];
    const taskByUnit = new Map(openTasks.map((t) => [String(t.unitId), t]));

    const ready: SubstituteRoomCandidateDto[] = [];
    const cleaning: CleaningSameTypeRoomDto[] = [];
    for (const u of allHotelUnits) {
      if (String(u.roomTypeId) !== String(sourceRoomTypeId) || busyUnitIds.has(String(u.id))) continue;
      const rd = evaluatePhysicalUnitCheckInReadiness(u, taskByUnit.get(String(u.id)) || null, now);
      if (rd.isReadyForHandover) {
        ready.push({
          unitId: String(u.id),
          roomNumber: u.roomNumber,
          floor: u.floor,
          roomTypeId: String(u.roomTypeId),
          roomTypeName: room?.name || `Hạng #${u.roomTypeId}`,
          pricePerNight: Number(room?.pricePerNight || 0),
          housekeepingState: u.housekeepingState,
        });
      } else if (!['OUT_OF_ORDER', 'UNVERIFIED'].includes(rd.blockingStage)) {
        cleaning.push({ roomNumber: u.roomNumber, expectedReadyAt: rd.cleaningExpectedReadyAt });
      }
    }
    const byNumber = (a: { roomNumber: string }, b: { roomNumber: string }) =>
      a.roomNumber.localeCompare(b.roomNumber, 'en', { numeric: true });
    return { ready: ready.sort(byNumber), cleaning: cleaning.sort(byNumber) };
  }
}

function assertIncidentNotRefunded(incident: CheckInRoomIncident): void {
  if (incident.status !== CheckInRoomIncidentStatus.REFUNDED_NO_ROOM) return;
  throw new ConflictException(
    `Khách của phòng #${incident.defectiveRoomNumber} đã nhận hoàn tiền nên không đổi phòng được nữa.`,
  );
}
