import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { loadAssignmentCandidates } from '../booking-assignment/candidate-loader';
import { StaffCandidate } from '../booking-assignment/assignment-policy';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { RoomServiceTier } from '../rooms/entities/room.entity';
import { StaffAvailabilityService } from '../staff-availability/staff-availability.service';
import { AssignSupportStaffDto } from './dto/assign-support-staff.dto';
import {
  defaultSupportTicketIds,
  LARGE_ORDER_TICKET_THRESHOLD,
  pickSupportStaff,
  requiresSupportStaff,
  SupportCandidate,
} from './large-order-support.policy';

type Row = Record<string, unknown>;
type Actor = { id: string; role: string };

const INCIDENT_KIND = 'LARGE_ORDER_SUPPORT_REQUIRED';
const OPEN_STATUSES = ['PENDING', 'CONFIRMED', 'NO_SHOW', 'CHECKED_IN'];
const DAY_MS = 24 * 60 * 60 * 1000;
const SCAN_BATCH = 200;

export type SupportOutcome =
  | 'NOT_APPLICABLE'
  | 'BELOW_THRESHOLD'
  | 'RELEASED'
  | 'ALREADY_SUPPORTED'
  | 'ASSIGNED'
  | 'REPLACED'
  | 'NO_CANDIDATE';

export interface SupportResult {
  outcome: SupportOutcome;
  supportStaffId: string | null;
}

interface OrderContext {
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  status: string;
  handledBy: string | null;
  checkInAt: Date;
  checkOutAt: Date;
  /** Vé còn hiệu lực (kể cả vé đã trả phòng), theo thứ tự VE001, VE002... */
  tickets: Array<{ id: string; label: string; checkedOut: boolean }>;
  ticketCount: number;
}

/**
 * LUỒNG NHÂN VIÊN HỖ TRỢ CHO ĐƠN NHIỀU VÉ (tách riêng khỏi phân công chính và ủy quyền khi vắng mặt).
 *
 * Người phụ trách chính (A) vẫn giữ đơn và đủ quyền thao tác. Người hỗ trợ (B) làm song song:
 * được check-in / check-out / phục vụ trên cùng đơn và được giao riêng một số vé trong kỳ lưu trú.
 */
@Injectable()
export class LargeOrderSupportService {
  private readonly logger = new Logger(LargeOrderSupportService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly staffAvailabilityService: StaffAvailabilityService,
    @Optional() private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  // ---------------------------------------------------------------------------
  // TỰ ĐỘNG CỬ NGƯỜI HỖ TRỢ
  // ---------------------------------------------------------------------------
  /** Gọi bao nhiêu lần cũng được: chỉ thay đổi khi đơn thiếu người hỗ trợ hoặc người hỗ trợ không còn dùng được. */
  async ensureSupportForBooking(bookingId: string): Promise<SupportResult> {
    const { result, order, isNewIncident } = await this.dataSource.transaction(
      'READ COMMITTED',
      async (em) => this.ensureInTransaction(em, bookingId, new Date()),
    );
    if (order && result.supportStaffId && ['ASSIGNED', 'REPLACED'].includes(result.outcome)) {
      this.notifySupportStaff(order, result.supportStaffId);
    }
    if (order && isNewIncident) this.notifyMissingSupport(order);
    return result;
  }

  /** Rà soát định kỳ: đơn chưa có người hỗ trợ, người hỗ trợ nghỉ/thôi việc, hoặc đơn đã giảm vé. */
  async ensureSupportForOpenOrders(): Promise<{ checkedCount: number; changedCount: number }> {
    let checkedCount = 0;
    let changedCount = 0;
    let cursor = '0';
    for (;;) {
      const rows: Row[] = await this.dataSource.query(
        `SELECT b.id AS bookingId FROM bookings b
         WHERE b.id > ? AND b.handled_by IS NOT NULL
           AND b.status IN ('PENDING', 'CONFIRMED', 'NO_SHOW', 'CHECKED_IN')
           AND (b.requested_room_count > ? OR EXISTS (
             SELECT 1 FROM booking_support_staff s WHERE s.booking_id = b.id AND s.status = 'ACTIVE'))
         ORDER BY b.id ASC LIMIT ${SCAN_BATCH}`,
        [cursor, LARGE_ORDER_TICKET_THRESHOLD],
      );
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const row of rows) {
        const bookingId = String(row.bookingId);
        cursor = bookingId;
        checkedCount += 1;
        try {
          const { outcome } = await this.ensureSupportForBooking(bookingId);
          if (['ASSIGNED', 'REPLACED', 'RELEASED'].includes(outcome)) changedCount += 1;
        } catch (err) {
          this.logger.error(
            `Không cử được người hỗ trợ cho đơn #${bookingId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (rows.length < SCAN_BATCH) break;
    }
    return { checkedCount, changedCount };
  }

  private async ensureInTransaction(
    em: EntityManager,
    bookingId: string,
    now: Date,
  ): Promise<{ result: SupportResult; order: OrderContext | null; isNewIncident?: boolean }> {
    const order = await this.loadOrder(em, bookingId, true);
    if (!order || !order.handledBy || !(await this.isOpenPaidOrder(em, order))) {
      return { result: { outcome: 'NOT_APPLICABLE', supportStaffId: null }, order };
    }
    const current = await this.loadActiveSupport(em, bookingId);

    if (!requiresSupportStaff(order.ticketCount)) {
      // Khách đang ở thì giữ nguyên người đang phục vụ, chỉ rút người khi đơn giảm vé trước ngày nhận phòng.
      if (current && order.status === 'CHECKED_IN') {
        return { result: { outcome: 'ALREADY_SUPPORTED', supportStaffId: current }, order };
      }
      if (current) await this.endSupport(em, order, now, 'Đơn còn từ 3 vé trở xuống');
      await this.resolveIncident(em, order, now, null);
      return {
        result: { outcome: current ? 'RELEASED' : 'BELOW_THRESHOLD', supportStaffId: null },
        order,
      };
    }

    const problem = current ? await this.findSupportProblem(em, order, current, now) : null;
    if (current && !problem) {
      await this.ensureTicketSplit(em, order, current, null, now);
      return { result: { outcome: 'ALREADY_SUPPORTED', supportStaffId: current }, order };
    }

    const chosen = await this.chooseSupportStaff(em, order, current, now);
    if (!chosen) {
      // Người hỗ trợ chỉ đang nghỉ tạm thì vẫn giữ tên, chờ quản lý chọn người khác.
      const mustEnd = current && problem !== 'ABSENT';
      if (mustEnd) await this.endSupport(em, order, now, 'Người hỗ trợ không còn phù hợp');
      const isNewIncident = await this.openIncident(em, order, now);
      return {
        result: { outcome: 'NO_CANDIDATE', supportStaffId: mustEnd ? null : current },
        order,
        isNewIncident,
      };
    }

    await this.placeSupport(em, order, {
      staffId: chosen.staffUserId,
      assignedBy: null,
      reason: `Hệ thống tự cử hỗ trợ đơn ${order.ticketCount} vé`,
      now,
    });
    return {
      result: { outcome: current ? 'REPLACED' : 'ASSIGNED', supportStaffId: chosen.staffUserId },
      order,
    };
  }

  // ---------------------------------------------------------------------------
  // QUẢN LÝ CHỈ ĐỊNH / ĐỔI NGƯỜI HỖ TRỢ VÀ CHIA LẠI VÉ
  // ---------------------------------------------------------------------------
  async assignByManager(bookingId: string, dto: AssignSupportStaffDto, actor: Actor) {
    const { order, changed } = await this.dataSource.transaction('READ COMMITTED', async (em) => {
      const now = new Date();
      const found = await this.loadOrder(em, bookingId, true);
      if (!found) throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
      if (!(await this.canManage(actor, found.hotelId))) {
        throw new ForbiddenException('Chỉ Quản lý khách sạn hoặc Quản trị viên được cử nhân viên hỗ trợ.');
      }
      if (!found.handledBy || !(await this.isOpenPaidOrder(em, found))) {
        throw new ConflictException('Đơn chưa thanh toán, chưa có người phụ trách chính hoặc đã kết thúc.');
      }
      const current = await this.loadActiveSupport(em, bookingId);
      if (!current && !requiresSupportStaff(found.ticketCount)) {
        throw new BadRequestException(
          `Chỉ đơn trên ${LARGE_ORDER_TICKET_THRESHOLD} vé mới cần nhân viên hỗ trợ (đơn này có ${found.ticketCount} vé).`,
        );
      }
      const staffId = String(dto.staffUserId);
      if (staffId === found.handledBy) {
        throw new BadRequestException('Người hỗ trợ phải khác người phụ trách chính của đơn.');
      }
      if (staffId !== current) {
        const problem = await this.findSupportProblem(em, found, staffId, now);
        if (problem === 'INACTIVE') {
          throw new BadRequestException('Nhân viên không còn làm việc tại khách sạn này.');
        }
        if (problem === 'ABSENT') {
          throw new ConflictException('Nhân viên đang có lịch nghỉ vào thời điểm phục vụ đơn này.');
        }
      }
      const ticketIds = dto.ticketIds
        ? this.validateTicketChoice(found, dto.ticketIds, await this.loadSupportTicketIds(em, bookingId))
        : undefined;

      await this.placeSupport(em, found, {
        staffId,
        assignedBy: String(actor.id),
        reason: 'Quản lý chỉ định hỗ trợ đơn nhiều vé',
        now,
        ticketIds,
      });
      return { order: found, changed: staffId !== current };
    });
    if (changed) this.notifySupportStaff(order, String(dto.staffUserId));
    return this.getOverview(bookingId, actor);
  }

  /** Mỗi người phải giữ ít nhất 1 vé; vé đã trả phòng thì không đổi người phục vụ được nữa. */
  private validateTicketChoice(
    order: OrderContext,
    requested: string[],
    currentSupportTicketIds: string[],
  ): string[] {
    const wanted = new Set(requested.map(String));
    const known = new Set(order.tickets.map((t) => t.id));
    if ([...wanted].some((id) => !known.has(id))) {
      throw new BadRequestException('Có vé không thuộc đơn này hoặc đã bị hủy.');
    }
    const currently = new Set(currentSupportTicketIds);
    const locked = order.tickets.find((t) => t.checkedOut && wanted.has(t.id) !== currently.has(t.id));
    if (locked) {
      throw new ConflictException(`Vé ${locked.label} đã trả phòng, không đổi người phục vụ được nữa.`);
    }
    if (wanted.size === 0 || wanted.size === order.tickets.length) {
      throw new BadRequestException(
        'Người phụ trách chính và người hỗ trợ mỗi người phải phục vụ ít nhất 1 vé.',
      );
    }
    return [...wanted];
  }

  // ---------------------------------------------------------------------------
  // XEM: VÉ NÀO DO AI CHECK-IN, PHỤC VỤ LƯU TRÚ, CHECK-OUT
  // ---------------------------------------------------------------------------
  async getOverview(bookingId: string, actor: Actor) {
    const em = this.dataSource.manager;
    const order = await this.loadOrder(em, bookingId, false);
    if (!order) throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    const canManage = await this.canManage(actor, order.hotelId);
    if (!canManage && !(await this.staffAvailabilityService.isStaffAtHotel(actor.id, order.hotelId))) {
      throw new ForbiddenException('Bạn không thuộc khách sạn của đơn đặt phòng này.');
    }

    const now = new Date();
    const [support]: Row[] = await em.query(
      `SELECT s.staff_user_id AS staffId, s.assigned_by AS assignedBy, s.assigned_at AS assignedAt,
              s.reason AS reason
       FROM booking_support_staff s
       WHERE s.booking_id = ? AND s.status = 'ACTIVE' ORDER BY s.id DESC LIMIT 1`,
      [bookingId],
    );
    const ticketRows: Row[] = await em.query(
      `SELECT t.id AS ticketId, t.ticket_label AS ticketLabel, t.room_type_name AS roomTypeName,
              t.allocated_room_number AS roomNumber, t.ticket_status AS ticketStatus,
              t.checked_in_by AS checkedInBy, t.checked_in_at AS checkedInAt,
              t.checked_out_by AS checkedOutBy, t.checked_out_at AS checkedOutAt,
              (SELECT x.staff_user_id FROM booking_ticket_service_staff x
               WHERE x.ticket_id = t.id AND x.ended_at IS NULL ORDER BY x.id DESC LIMIT 1) AS supportStaffId
       FROM booking_order_tickets t
       WHERE t.booking_id = ? AND t.ticket_status <> 'CANCELLED'
       ORDER BY t.ticket_index ASC`,
      [bookingId],
    );
    const [cover]: Row[] = await em.query(
      `SELECT g.delegate_staff_id AS staffId FROM booking_coverage_grants g
       WHERE g.booking_id = ? AND g.status = 'ACTIVE' AND g.scope_mode = 'BOOKING_TASKS'
         AND g.start_at <= ? AND g.end_at > ?
       ORDER BY g.id DESC LIMIT 1`,
      [bookingId, now, now],
    );
    // Người chính đang nghỉ thì người làm thay là người thực sự phục vụ phần vé của người chính.
    const primaryInCharge = cover?.staffId ? String(cover.staffId) : order.handledBy;

    const staffRows: Row[] = canManage
      ? await em.query(
          `SELECT hs.staff_user_id AS staffId, u.full_name AS name, hs.staff_role AS staffRole,
                  EXISTS(SELECT 1 FROM staff_availability_blocks ab
                    WHERE ab.hotel_id = hs.hotel_id AND ab.staff_user_id = hs.staff_user_id AND ab.active = 1
                      AND ab.start_at <= ? AND ab.end_at > ?) AS absent
           FROM hotel_staff hs JOIN users u ON u.id = hs.staff_user_id
           WHERE hs.hotel_id = ? AND hs.status = 'ACTIVE' AND u.status = 'ACTIVE'
             AND u.deleted_at IS NULL AND u.role = 'EMPLOYEE'
           ORDER BY u.full_name ASC`,
          [this.serviceStart(order, now), this.serviceStart(order, now), order.hotelId],
        )
      : [];

    const names = await this.loadStaffNames(em, [
      order.handledBy,
      primaryInCharge,
      support?.staffId,
      support?.assignedBy,
      ...ticketRows.flatMap((t) => [t.checkedInBy, t.checkedOutBy, t.supportStaffId]),
    ]);
    const person = (id: unknown) =>
      id ? { id: String(id), name: names.get(String(id)) || `Nhân viên #${String(id)}` } : null;

    return {
      bookingId: order.bookingId,
      threshold: LARGE_ORDER_TICKET_THRESHOLD,
      ticketCount: order.ticketCount,
      isSupportRequired: requiresSupportStaff(order.ticketCount),
      canManage: canManage && OPEN_STATUSES.includes(order.status),
      primaryStaff: person(order.handledBy),
      supportStaff: support
        ? {
            ...person(support.staffId)!,
            assignedAt: support.assignedAt,
            assignedBy: person(support.assignedBy),
            reason: support.reason,
          }
        : null,
      tickets: ticketRows.map((t) => ({
        ticketId: String(t.ticketId),
        ticketLabel: t.ticketLabel,
        roomTypeName: t.roomTypeName,
        roomNumber: t.roomNumber,
        ticketStatus: t.ticketStatus,
        isServedBySupport: Boolean(t.supportStaffId),
        checkInStaff: t.checkedInAt ? person(t.checkedInBy) : null,
        checkedInAt: t.checkedInAt || null,
        inStayStaff: person(t.supportStaffId || primaryInCharge),
        checkOutStaff: t.checkedOutAt ? person(t.checkedOutBy) : null,
        checkedOutAt: t.checkedOutAt || null,
      })),
      candidates: staffRows
        .filter((s) => String(s.staffId) !== order.handledBy)
        .map((s) => ({
          id: String(s.staffId),
          name: String(s.name || ''),
          isManager: s.staffRole === 'MANAGER',
          isAbsent: Boolean(Number(s.absent)),
        })),
    };
  }

  // ---------------------------------------------------------------------------
  // CHỌN NGƯỜI
  // ---------------------------------------------------------------------------
  private async chooseSupportStaff(
    em: EntityManager,
    order: OrderContext,
    currentSupportId: string | null,
    now: Date,
  ): Promise<SupportCandidate | null> {
    const tierRows: Row[] = await em.query(
      `SELECT r.service_tier AS serviceTier FROM booking_rooms br
       JOIN rooms r ON r.id = br.room_id WHERE br.booking_id = ?`,
      [order.bookingId],
    );
    const tier = (tierRows || []).some((r) => r.serviceTier === RoomServiceTier.VIP)
      ? RoomServiceTier.VIP
      : RoomServiceTier.STANDARD;

    let candidates: StaffCandidate[];
    try {
      candidates = await loadAssignmentCandidates(em, order.hotelId, tier, now);
    } catch (err) {
      // Khách sạn chưa cấu hình quy tắc phân công: để quản lý tự chọn thay vì đoán bừa.
      if (!(err instanceof ServiceUnavailableException)) throw err;
      this.logger.warn(`Đơn #${order.bookingId}: ${err.message}`);
      return null;
    }

    const serviceStart = this.serviceStart(order, now);
    const absences: Row[] = await em.query(
      `SELECT ab.staff_user_id AS staffId, ab.start_at AS startAt
       FROM staff_availability_blocks ab
       WHERE ab.hotel_id = ? AND ab.active = 1 AND ab.start_at < ? AND ab.end_at > ?`,
      [order.hotelId, order.checkOutAt > serviceStart ? order.checkOutAt : new Date(serviceStart.getTime() + 1), serviceStart],
    );
    const covers: Row[] = await em.query(
      `SELECT g.delegate_staff_id AS staffId FROM booking_coverage_grants g
       WHERE g.booking_id = ? AND g.status IN ('ACTIVE', 'SCHEDULED') AND g.end_at > ?`,
      [order.bookingId, now],
    );
    const excluded = new Set(
      [order.handledBy, currentSupportId, ...covers.map((c) => c.staffId)].filter(Boolean).map(String),
    );
    const absentDuringStay = new Set(absences.map((a) => String(a.staffId)));
    const absentAtStart = new Set(
      absences
        .filter((a) => new Date(a.startAt as string).getTime() <= serviceStart.getTime())
        .map((a) => String(a.staffId)),
    );
    return pickSupportStaff(
      order.bookingId,
      order.hotelId,
      tier,
      now,
      candidates
        .filter((c) => !excluded.has(String(c.staffUserId)))
        .map((c) => ({
          ...c,
          isAbsent: absentAtStart.has(String(c.staffUserId)),
          freeForWholeStay: !absentDuringStay.has(String(c.staffUserId)),
        })),
    );
  }

  /** Lý do người này không hỗ trợ đơn được; null là dùng được. */
  private async findSupportProblem(
    em: EntityManager,
    order: OrderContext,
    staffId: string,
    now: Date,
  ): Promise<'IS_PRIMARY' | 'INACTIVE' | 'ABSENT' | null> {
    if (staffId === order.handledBy) return 'IS_PRIMARY';
    const [active]: Row[] = await em.query(
      `SELECT hs.id AS id FROM hotel_staff hs JOIN users u ON u.id = hs.staff_user_id
       WHERE hs.hotel_id = ? AND hs.staff_user_id = ? AND hs.status = 'ACTIVE'
         AND u.status = 'ACTIVE' AND u.deleted_at IS NULL LIMIT 1`,
      [order.hotelId, staffId],
    );
    if (!active) return 'INACTIVE';
    const serviceStart = this.serviceStart(order, now);
    // Còn xa ngày khách đến thì chưa cần đổi người, lịch nghỉ có thể thay đổi.
    if (serviceStart.getTime() - now.getTime() > DAY_MS) return null;
    const [absent]: Row[] = await em.query(
      `SELECT ab.id AS id FROM staff_availability_blocks ab
       WHERE ab.hotel_id = ? AND ab.staff_user_id = ? AND ab.active = 1
         AND ab.start_at <= ? AND ab.end_at > ? LIMIT 1`,
      [order.hotelId, staffId, serviceStart, serviceStart],
    );
    return absent ? 'ABSENT' : null;
  }

  private serviceStart(order: OrderContext, now: Date): Date {
    return order.status !== 'CHECKED_IN' && order.checkInAt > now ? order.checkInAt : now;
  }

  // ---------------------------------------------------------------------------
  // GHI DỮ LIỆU (luôn chạy khi đã khóa dòng đơn đặt phòng)
  // ---------------------------------------------------------------------------
  /** Đặt người hỗ trợ; đổi người thì người mới nhận tiếp đúng các vé người cũ đang giữ. */
  private async placeSupport(
    em: EntityManager,
    order: OrderContext,
    input: {
      staffId: string;
      assignedBy: string | null;
      reason: string;
      now: Date;
      ticketIds?: string[];
    },
  ): Promise<void> {
    const { staffId, assignedBy, reason, now } = input;
    const current = await this.loadActiveSupport(em, order.bookingId);
    const inheritedTicketIds = current ? await this.loadSupportTicketIds(em, order.bookingId) : [];
    if (current !== staffId) {
      await em.query(
        `UPDATE booking_support_staff SET status = 'ENDED', ended_at = ?, ended_reason = ?
         WHERE booking_id = ? AND status = 'ACTIVE'`,
        [now, 'Đổi người hỗ trợ', order.bookingId],
      );
      await em.query(
        `INSERT INTO booking_support_staff
           (booking_id, hotel_id, staff_user_id, status, assigned_by, reason, assigned_at)
         VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?)`,
        [order.bookingId, order.hotelId, staffId, assignedBy, reason, now],
      );
    }
    const ticketIds = input.ticketIds ?? inheritedTicketIds;
    if (ticketIds.length > 0) {
      await this.setSupportTickets(em, order, staffId, ticketIds, assignedBy, now);
    }
    await this.ensureTicketSplit(em, order, staffId, assignedBy, now);
    await this.resolveIncident(em, order, now, staffId);
  }

  /** Mỗi người đều phải có vé để phục vụ; nếu một bên không còn vé nào thì chia lại theo mặc định. */
  private async ensureTicketSplit(
    em: EntityManager,
    order: OrderContext,
    staffId: string,
    assignedBy: string | null,
    now: Date,
  ): Promise<void> {
    if (order.tickets.length < 2) return;
    const held = new Set(await this.loadSupportTicketIds(em, order.bookingId));
    const heldCount = order.tickets.filter((t) => held.has(t.id)).length;
    const primaryHasNone = heldCount === order.tickets.length && order.status !== 'CHECKED_IN';
    if (heldCount > 0 && !primaryHasNone) return;
    await this.setSupportTickets(
      em,
      order,
      staffId,
      defaultSupportTicketIds(order.tickets.map((t) => t.id)),
      assignedBy,
      now,
    );
  }

  private async setSupportTickets(
    em: EntityManager,
    order: OrderContext,
    staffId: string,
    ticketIds: string[],
    assignedBy: string | null,
    now: Date,
  ): Promise<void> {
    const wanted = new Set(ticketIds);
    const activeRows: Row[] = await em.query(
      `SELECT x.id AS id, x.ticket_id AS ticketId, x.staff_user_id AS staffId
       FROM booking_ticket_service_staff x WHERE x.booking_id = ? AND x.ended_at IS NULL`,
      [order.bookingId],
    );
    // Vé đã trả phòng là việc đã xong, giữ nguyên người đã phục vụ.
    const finished = new Set(order.tickets.filter((t) => t.checkedOut).map((t) => t.id));
    const kept = new Set<string>();
    for (const row of activeRows) {
      const ticketId = String(row.ticketId);
      if (finished.has(ticketId) || (wanted.has(ticketId) && String(row.staffId) === staffId)) {
        kept.add(ticketId);
        continue;
      }
      await em.query(`UPDATE booking_ticket_service_staff SET ended_at = ? WHERE id = ?`, [now, row.id]);
    }
    for (const ticket of order.tickets) {
      if (!wanted.has(ticket.id) || kept.has(ticket.id) || ticket.checkedOut) continue;
      await em.query(
        `INSERT INTO booking_ticket_service_staff
           (booking_id, ticket_id, hotel_id, staff_user_id, assigned_by, started_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [order.bookingId, ticket.id, order.hotelId, staffId, assignedBy, now],
      );
    }
  }

  private async endSupport(
    em: EntityManager,
    order: OrderContext,
    now: Date,
    reason: string,
  ): Promise<void> {
    await em.query(
      `UPDATE booking_support_staff SET status = 'ENDED', ended_at = ?, ended_reason = ?
       WHERE booking_id = ? AND status = 'ACTIVE'`,
      [now, reason, order.bookingId],
    );
    await em.query(
      `UPDATE booking_ticket_service_staff SET ended_at = ? WHERE booking_id = ? AND ended_at IS NULL`,
      [now, order.bookingId],
    );
  }

  private async openIncident(em: EntityManager, order: OrderContext, now: Date): Promise<boolean> {
    const [existing]: Row[] = await em.query(
      `SELECT i.id AS id FROM booking_assignment_incidents i
       WHERE i.booking_id = ? AND i.kind = ? AND i.status = 'OPEN' LIMIT 1`,
      [order.bookingId, INCIDENT_KIND],
    );
    if (existing) return false;
    await em.query(
      `INSERT INTO booking_assignment_incidents
         (booking_id, hotel_id, kind, severity, status, opened_at, due_at, last_error, command_key)
       VALUES (?, ?, ?, 'HIGH', 'OPEN', ?, ?, ?, ?)`,
      [
        order.bookingId,
        order.hotelId,
        INCIDENT_KIND,
        now,
        order.checkInAt,
        `Đơn ${order.ticketCount} vé chưa có nhân viên hỗ trợ khả dụng, cần quản lý chỉ định.`,
        `large-order-support:${order.bookingId}`,
      ],
    );
    return true;
  }

  private async resolveIncident(
    em: EntityManager,
    order: OrderContext,
    now: Date,
    ownerId: string | null,
  ): Promise<void> {
    await em.query(
      `UPDATE booking_assignment_incidents SET status = 'RESOLVED', resolved_at = ?, current_owner_id = ?
       WHERE booking_id = ? AND kind = ? AND status = 'OPEN'`,
      [now, ownerId, order.bookingId, INCIDENT_KIND],
    );
  }

  // ---------------------------------------------------------------------------
  // ĐỌC DỮ LIỆU
  // ---------------------------------------------------------------------------
  private async loadOrder(
    em: EntityManager,
    bookingId: string,
    lock: boolean,
  ): Promise<OrderContext | null> {
    const [b]: Row[] = await em.query(
      `SELECT b.id AS id, b.booking_code AS bookingCode, b.hotel_id AS hotelId, b.status AS status,
              b.handled_by AS handledBy, b.check_in_at AS checkInAt, b.check_out_at AS checkOutAt,
              b.requested_room_count AS requestedRoomCount
       FROM bookings b WHERE b.id = ?${lock ? ' FOR UPDATE' : ''}`,
      [bookingId],
    );
    if (!b) return null;
    const ticketRows: Row[] = await em.query(
      `SELECT t.id AS id, t.ticket_label AS label, t.ticket_status AS status
       FROM booking_order_tickets t WHERE t.booking_id = ? ORDER BY t.ticket_index ASC`,
      [bookingId],
    );
    const tickets = ticketRows
      .filter((t) => t.status !== 'CANCELLED')
      .map((t) => ({
        id: String(t.id),
        label: String(t.label),
        checkedOut: t.status === 'CHECKED_OUT',
      }));
    return {
      bookingId: String(b.id),
      bookingCode: String(b.bookingCode || b.id),
      hotelId: String(b.hotelId),
      status: String(b.status),
      handledBy: b.handledBy ? String(b.handledBy) : null,
      checkInAt: new Date(b.checkInAt as string),
      checkOutAt: new Date(b.checkOutAt as string),
      tickets,
      // Đơn vừa thanh toán có thể chưa sinh mã vé, khi đó đếm theo số phòng đã đặt.
      ticketCount: ticketRows.length > 0 ? tickets.length : Number(b.requestedRoomCount || 0),
    };
  }

  private async isOpenPaidOrder(em: EntityManager, order: OrderContext): Promise<boolean> {
    if (!OPEN_STATUSES.includes(order.status)) return false;
    if (order.status !== 'PENDING') return true;
    const [paid]: Row[] = await em.query(
      `SELECT pt.id AS id FROM payment_transactions pt WHERE pt.booking_id = ? AND pt.status = 'PAID' LIMIT 1`,
      [order.bookingId],
    );
    return Boolean(paid);
  }

  private async loadActiveSupport(em: EntityManager, bookingId: string): Promise<string | null> {
    const [row]: Row[] = await em.query(
      `SELECT s.staff_user_id AS staffId FROM booking_support_staff s
       WHERE s.booking_id = ? AND s.status = 'ACTIVE' ORDER BY s.id DESC LIMIT 1`,
      [bookingId],
    );
    return row?.staffId ? String(row.staffId) : null;
  }

  private async loadSupportTicketIds(em: EntityManager, bookingId: string): Promise<string[]> {
    const rows: Row[] = await em.query(
      `SELECT x.ticket_id AS ticketId FROM booking_ticket_service_staff x
       WHERE x.booking_id = ? AND x.ended_at IS NULL`,
      [bookingId],
    );
    return rows.map((r) => String(r.ticketId));
  }

  private async loadStaffNames(em: EntityManager, ids: unknown[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter(Boolean).map(String))];
    if (unique.length === 0) return new Map();
    const rows: Row[] = await em.query(
      `SELECT u.id AS id, u.full_name AS name FROM users u WHERE u.id IN (${unique.map(() => '?').join(',')})`,
      unique,
    );
    return new Map(rows.map((r) => [String(r.id), String(r.name || '')]));
  }

  private async canManage(actor: Actor, hotelId: string): Promise<boolean> {
    if (actor.role === 'ADMIN') return true;
    if (actor.role !== 'EMPLOYEE') return false;
    return this.staffAvailabilityService.isManagerAtHotel(String(actor.id), hotelId);
  }

  // ---------------------------------------------------------------------------
  // THÔNG BÁO (sau khi đã lưu xong)
  // ---------------------------------------------------------------------------
  private notifySupportStaff(order: OrderContext, staffId: string): void {
    this.realtimeGateway?.emitSystemNotification({
      id: `large-order-support:${order.bookingId}:${staffId}`,
      timestamp: new Date().toISOString(),
      title: 'Bạn được cử hỗ trợ đơn nhiều vé',
      message: `Đơn ${order.bookingCode} có ${order.ticketCount} vé. Mở chi tiết đơn để xem các vé bạn phục vụ lưu trú.`,
      type: 'info',
      userId: staffId,
      data: { bookingId: order.bookingId },
    });
  }

  private notifyMissingSupport(order: OrderContext): void {
    this.realtimeGateway?.emitSystemNotification({
      id: `large-order-support-missing:${order.bookingId}`,
      timestamp: new Date().toISOString(),
      title: 'Đơn nhiều vé chưa có người hỗ trợ',
      message: `Đơn ${order.bookingCode} có ${order.ticketCount} vé nhưng không tìm được nhân viên khả dụng. Quản lý vui lòng chỉ định.`,
      type: 'warning',
      hotelId: order.hotelId,
      data: { bookingId: order.bookingId },
    });
  }
}
