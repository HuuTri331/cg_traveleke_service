import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { coverageAllows } from '../booking-coverage/coverage-policy';
import {
  STAFF_SCORE_POINTS,
  StaffScoreCredit,
  StaffScoreCriterion,
} from './staff-score.constants';

type Row = Record<string, unknown>;

const IN_CLAUSE_CHUNK = 500;

/** Đơn mà khách đã nhận phòng thật (đơn hủy / từ chối / khách không đến đều không lọt vào đây). */
interface StayBooking {
  bookingId: string;
  completed: boolean;
  handledBy: string | null;
  plannedCheckInAt: Date;
  stayStartAt: Date;
  /** null khi khách còn đang ở. */
  stayEndAt: Date | null;
  checkInConfirmedBy: string | null;
  checkOutConfirmedBy: string | null;
}

/** Đơn trên 3 vé có người hỗ trợ: phần vé nào thuộc về ai trong kỳ lưu trú. */
interface SupportedStay {
  /** Mọi người từng hỗ trợ đơn (kể cả đã được thay), để tách việc của họ khỏi phần của người chính. */
  supportStaffIds: Set<string>;
  /** Vé khách đã ở xong do người hỗ trợ phục vụ. */
  supportTickets: Array<{ label: string; staffId: string; finishedAt: Date }>;
  /** Người phụ trách chính còn phục vụ ít nhất 1 vé. */
  primaryHasTickets: boolean;
}

interface WorkEvidence {
  bookingId: string;
  staffId: string;
  occurredAt: Date;
  action: string;
}

function toId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const id = String(value).trim();
  return id && id !== '0' ? id : null;
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  const at = new Date(value as string | Date);
  return Number.isNaN(at.getTime()) ? null : at;
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * NGUỒN CHẤM ĐIỂM DUY NHẤT CHO LỄ TÂN (trang cá nhân, trang đội ngũ và bảng KPI đều gọi vào đây).
 *
 * Mỗi tiêu chí là một hàm riêng vì cách xác định "ai đã làm" khác nhau:
 *  1. collectOnlineBookingSupport – người tư vấn ban đầu của đơn đặt online thành công.
 *  2. collectCheckIns             – người trực tiếp làm check-in (sớm, đúng giờ hay muộn đều tính).
 *  3. collectInStayServices       – người thực sự phục vụ khách trong kỳ lưu trú (kể cả người làm thay).
 *  4. collectCheckOuts            – người trực tiếp làm check-out.
 *
 * Điểm luôn tính trực tiếp từ trạng thái hiện tại của đơn, nên khi khách hủy thì toàn bộ điểm
 * của đơn đó tự mất ở cả 4 tiêu chí.
 */
@Injectable()
export class StaffScoreService {
  constructor(private readonly dataSource: DataSource) {}

  /** Mọi lượt ghi công của khách sạn phát sinh trong khoảng [from, to). */
  async getHotelCredits(hotelId: string, from: Date, to: Date): Promise<StaffScoreCredit[]> {
    const [onlineSupport, stays] = await Promise.all([
      this.collectOnlineBookingSupport(hotelId, from, to),
      this.loadStaysOverlapping(hotelId, from, to),
    ]);
    const [checkIns, inStay, checkOuts] = await Promise.all([
      this.collectCheckIns(stays, from, to),
      this.collectInStayServices(stays, from, to),
      this.collectCheckOuts(stays, from, to),
    ]);
    return [...onlineSupport, ...checkIns, ...inStay, ...checkOuts];
  }

  /**
   * Người tư vấn ban đầu: lượt phân công đầu tiên → người bàn giao đầu tiên → người phụ trách.
   * Giữ nguyên người gốc dù sau đó đơn được chuyển cho đồng nghiệp.
   */
  async resolveInitialConsultants(bookingIds: string[]): Promise<Map<string, string>> {
    const [assignments, transfers, bookings] = await Promise.all([
      this.queryByIds(
        bookingIds,
        (ph) => `SELECT ba.booking_id AS bookingId, ba.staff_user_id AS staffUserId
                 FROM booking_assignments ba
                 WHERE ba.booking_id IN (${ph}) AND ba.staff_user_id IS NOT NULL
                 ORDER BY ba.assignment_version ASC, ba.id ASC`,
      ),
      this.queryByIds(
        bookingIds,
        (ph) => `SELECT bce.booking_id AS bookingId, bce.old_value AS oldValue
                 FROM booking_coverage_events bce
                 WHERE bce.booking_id IN (${ph}) AND bce.event_type = 'PERMANENT_TRANSFER'
                 ORDER BY bce.id ASC`,
      ),
      this.queryByIds(
        bookingIds,
        (ph) => `SELECT b.id AS bookingId, b.handled_by AS handledBy
                 FROM bookings b WHERE b.id IN (${ph})`,
      ),
    ]);

    const result = new Map<string, string>();
    const setFirst = (bookingId: unknown, staffId: string | null) => {
      const bid = String(bookingId);
      if (staffId && !result.has(bid)) result.set(bid, staffId);
    };
    for (const a of assignments) setFirst(a.bookingId, toId(a.staffUserId));
    for (const t of transfers) setFirst(t.bookingId, this.readPreviousStaffId(t.oldValue));
    for (const b of bookings) setFirst(b.bookingId, toId(b.handledBy));
    return result;
  }

  // ---------------------------------------------------------------------------
  // TIÊU CHÍ 1: HỖ TRỢ KHÁCH ĐẶT PHÒNG ONLINE THÀNH CÔNG
  // ---------------------------------------------------------------------------
  /**
   * Tính ngay khi đơn đặt thành công (đã xác nhận / đã thanh toán), kể cả khách chưa tới kỳ nhận phòng
   * hoặc không đến nhận phòng (NO_SHOW). Đơn bị hủy, từ chối hay chưa thanh toán thì không có điểm.
   */
  private async collectOnlineBookingSupport(
    hotelId: string,
    from: Date,
    to: Date,
  ): Promise<StaffScoreCredit[]> {
    const rows = await this.query(
      `SELECT b.id AS bookingId, b.created_at AS createdAt
       FROM bookings b
       WHERE b.hotel_id = ? AND b.created_at >= ? AND b.created_at < ?
         AND (
           b.status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CLOSED_NO_SHOW')
           OR (b.status = 'PENDING' AND EXISTS (
             SELECT 1 FROM payment_transactions pt
             WHERE pt.booking_id = b.id AND pt.status IN ('PAID', 'PAID_REQUIRES_REVIEW')
           ))
         )
       ORDER BY b.id ASC`,
      [hotelId, from, to],
    );
    const consultants = await this.resolveInitialConsultants(rows.map((r) => String(r.bookingId)));

    const evidences: WorkEvidence[] = [];
    for (const row of rows) {
      const bookingId = String(row.bookingId);
      const staffId = consultants.get(bookingId);
      const occurredAt = toDate(row.createdAt);
      if (!staffId || !occurredAt) continue;
      evidences.push({ bookingId, staffId, occurredAt, action: 'Tư vấn đặt phòng online' });
    }
    return this.toCredits('ONLINE_BOOKING_SUPPORT', evidences, from, to);
  }

  // ---------------------------------------------------------------------------
  // TIÊU CHÍ 2: HỖ TRỢ KHÁCH THỰC HIỆN CHECK-IN
  // ---------------------------------------------------------------------------
  /**
   * Chỉ ghi cho đúng người đã bấm check-in; không bao giờ suy ra từ người phụ trách đơn.
   * Đơn nhiều phòng do nhiều người check-in thì mỗi người được 1 lượt.
   */
  private async collectCheckIns(
    stays: Map<string, StayBooking>,
    from: Date,
    to: Date,
  ): Promise<StaffScoreCredit[]> {
    const tickets = await this.queryByIds(
      [...stays.keys()],
      (ph) => `SELECT t.booking_id AS bookingId, t.ticket_label AS ticketLabel,
                      t.checked_in_by AS staffId, t.checked_in_at AS occurredAt
               FROM booking_order_tickets t
               WHERE t.booking_id IN (${ph})
                 AND t.ticket_status <> 'CANCELLED'
                 AND t.checked_in_by IS NOT NULL AND t.checked_in_at IS NOT NULL
               ORDER BY t.id ASC`,
    );

    const describe = (stay: StayBooking, at: Date) => {
      const diffMinutes = Math.floor((at.getTime() - stay.plannedCheckInAt.getTime()) / 60000);
      if (diffMinutes < 0) return 'Check-in sớm';
      return diffMinutes > 0 ? 'Check-in muộn' : 'Check-in đúng giờ';
    };

    const evidences: WorkEvidence[] = [];
    for (const t of tickets) {
      const stay = stays.get(String(t.bookingId));
      const staffId = toId(t.staffId);
      const occurredAt = toDate(t.occurredAt);
      if (!stay || !staffId || !occurredAt) continue;
      const label = t.ticketLabel ? ` vé ${String(t.ticketLabel)}` : '';
      evidences.push({
        bookingId: stay.bookingId,
        staffId,
        occurredAt,
        action: `${describe(stay, occurredAt)}${label}`,
      });
    }
    // Đơn cũ chưa tách vé chỉ lưu người check-in trên chính đơn đặt phòng.
    const bookingsWithTicketEvidence = new Set(evidences.map((e) => e.bookingId));
    for (const stay of stays.values()) {
      if (!stay.checkInConfirmedBy || bookingsWithTicketEvidence.has(stay.bookingId)) continue;
      evidences.push({
        bookingId: stay.bookingId,
        staffId: stay.checkInConfirmedBy,
        occurredAt: stay.stayStartAt,
        action: describe(stay, stay.stayStartAt),
      });
    }
    return this.toCredits('CHECK_IN', evidences, from, to);
  }

  // ---------------------------------------------------------------------------
  // TIÊU CHÍ 3: PHỤC VỤ KHÁCH TRONG THỜI GIAN LƯU TRÚ
  // ---------------------------------------------------------------------------
  /**
   * - Có việc phục vụ được ghi nhận → điểm về đúng người đã làm việc đó, trong khoảng khách đang ở.
   * - Không có việc nào được ghi nhận → chỉ tính khi khách đã ở xong, cho người thực sự trực đơn
   *   trong kỳ lưu trú (người làm thay nếu có ủy quyền, ngược lại là người phụ trách).
   * Check-in / check-out không được tính lại ở đây.
   * Đơn trên 3 vé có người hỗ trợ đi luồng riêng (creditSupportedStays) vì phải xét theo từng phần vé.
   */
  private async collectInStayServices(
    stays: Map<string, StayBooking>,
    from: Date,
    to: Date,
  ): Promise<StaffScoreCredit[]> {
    const [evidences, supportedStays] = await Promise.all([
      this.loadInStayWork(stays),
      this.loadSupportedStays(stays),
    ]);
    const servedBookingIds = new Set(evidences.map((e) => e.bookingId));
    const finishedWithoutRecord = [...stays.values()].filter(
      (s) =>
        s.completed &&
        s.stayEndAt &&
        !servedBookingIds.has(s.bookingId) &&
        !supportedStays.has(s.bookingId),
    );
    evidences.push(
      ...(await this.resolveStaffInChargeOfStays(finishedWithoutRecord)),
      ...(await this.creditSupportedStays(stays, supportedStays, evidences)),
    );
    return this.toCredits('IN_STAY_SERVICE', evidences, from, to);
  }

  /**
   * Đơn trên 3 vé có người hỗ trợ, tính theo từng phần vé:
   * - Vé giao cho người hỗ trợ: khách ở xong vé đó thì người hỗ trợ có lượt phục vụ lưu trú.
   * - Phần vé còn lại: theo đúng quy tắc của đơn thường, nhưng việc do người hỗ trợ làm không làm mất
   *   phần của người phụ trách chính (hoặc người trực thay người chính).
   */
  private async creditSupportedStays(
    stays: Map<string, StayBooking>,
    supportedStays: Map<string, SupportedStay>,
    recordedWork: WorkEvidence[],
  ): Promise<WorkEvidence[]> {
    const evidences: WorkEvidence[] = [];
    const primaryPartWithoutRecord: StayBooking[] = [];
    for (const [bookingId, supported] of supportedStays) {
      const stay = stays.get(bookingId);
      if (!stay) continue;
      for (const ticket of supported.supportTickets) {
        evidences.push({
          bookingId,
          staffId: ticket.staffId,
          occurredAt: ticket.finishedAt,
          action: `Phục vụ lưu trú vé ${ticket.label}`,
        });
      }
      const primaryPartServed = recordedWork.some(
        (e) => e.bookingId === bookingId && !supported.supportStaffIds.has(e.staffId),
      );
      if (stay.completed && stay.stayEndAt && supported.primaryHasTickets && !primaryPartServed) {
        primaryPartWithoutRecord.push(stay);
      }
    }
    return [...evidences, ...(await this.resolveStaffInChargeOfStays(primaryPartWithoutRecord))];
  }

  /** Mỗi vé tính cho người phục vụ lâu nhất trong khoảng từ lúc vé check-in đến lúc check-out. */
  private async loadSupportedStays(
    stays: Map<string, StayBooking>,
  ): Promise<Map<string, SupportedStay>> {
    const supportRows = await this.queryByIds(
      [...stays.keys()],
      (ph) => `SELECT s.booking_id AS bookingId, s.staff_user_id AS staffId
               FROM booking_support_staff s WHERE s.booking_id IN (${ph})`,
      true,
    );
    const result = new Map<string, SupportedStay>();
    for (const row of supportRows) {
      const bookingId = String(row.bookingId);
      const staffId = toId(row.staffId);
      if (!staffId) continue;
      const entry = result.get(bookingId) || {
        supportStaffIds: new Set<string>(),
        supportTickets: [],
        primaryHasTickets: false,
      };
      entry.supportStaffIds.add(staffId);
      result.set(bookingId, entry);
    }
    if (result.size === 0) return result;

    const ids = [...result.keys()];
    const [ticketRows, serviceRows] = await Promise.all([
      this.queryByIds(
        ids,
        (ph) => `SELECT t.id AS ticketId, t.booking_id AS bookingId, t.ticket_label AS ticketLabel,
                        t.ticket_status AS ticketStatus,
                        t.checked_in_at AS checkedInAt, t.checked_out_at AS checkedOutAt
                 FROM booking_order_tickets t
                 WHERE t.booking_id IN (${ph}) AND t.ticket_status <> 'CANCELLED'
                 ORDER BY t.ticket_index ASC`,
      ),
      this.queryByIds(
        ids,
        (ph) => `SELECT x.booking_id AS bookingId, x.ticket_id AS ticketId, x.staff_user_id AS staffId,
                        x.started_at AS startedAt, x.ended_at AS endedAt
                 FROM booking_ticket_service_staff x WHERE x.booking_id IN (${ph})
                 ORDER BY x.id ASC`,
        true,
      ),
    ]);

    const servicesByTicket = new Map<string, Row[]>();
    for (const row of serviceRows) {
      const ticketId = String(row.ticketId);
      servicesByTicket.set(ticketId, [...(servicesByTicket.get(ticketId) || []), row]);
    }

    for (const ticket of ticketRows) {
      const entry = result.get(String(ticket.bookingId));
      const checkedInAt = toDate(ticket.checkedInAt)?.getTime();
      const finishedAt = toDate(ticket.checkedOutAt);
      if (!entry || checkedInAt === undefined) continue;
      if (ticket.ticketStatus !== 'CHECKED_OUT' || !finishedAt) {
        entry.primaryHasTickets = true;
        continue;
      }
      const end = Math.max(finishedAt.getTime(), checkedInAt + 1);
      const durations = new Map<string, number>();
      for (const s of servicesByTicket.get(String(ticket.ticketId)) || []) {
        const staffId = toId(s.staffId);
        const startedAt = toDate(s.startedAt)?.getTime();
        if (!staffId || startedAt === undefined) continue;
        const endedAt = toDate(s.endedAt)?.getTime() ?? end;
        const served = Math.min(endedAt, end) - Math.max(startedAt, checkedInAt);
        if (served > 0) durations.set(staffId, (durations.get(staffId) || 0) + served);
      }
      const supportTotal = [...durations.values()].reduce((sum, ms) => sum + ms, 0);
      const [longest] = [...durations.entries()].sort((a, b) => b[1] - a[1]);
      const primaryTotal = end - checkedInAt - supportTotal;
      if (longest && longest[1] >= primaryTotal) {
        entry.supportTickets.push({
          label: String(ticket.ticketLabel || ''),
          staffId: longest[0],
          finishedAt,
        });
      } else {
        entry.primaryHasTickets = true;
      }
    }
    return result;
  }

  /** Các việc phục vụ đã hoàn tất, chỉ giữ việc diễn ra sau khi khách nhận phòng. */
  private async loadInStayWork(stays: Map<string, StayBooking>): Promise<WorkEvidence[]> {
    const ids = [...stays.keys()];
    const [tasks, requests, fulfillments, invoices] = await Promise.all([
      // Nhật ký tự khai (SELF_REPORTED) chỉ có giá trị sau khi được nghiệm thu.
      this.queryByIds(
        ids,
        (ph) => `SELECT t.booking_id AS bookingId, t.type AS taskType,
                        t.source_table AS sourceTable, t.source_id AS sourceId,
                        COALESCE(e.actor_staff_id, t.active_executor_id, t.assigned_staff_id) AS staffId,
                        COALESCE(e.occurred_at, t.completed_at, t.verified_at, t.updated_at) AS occurredAt
                 FROM guest_work_tasks t
                 LEFT JOIN guest_work_events e
                   ON e.task_id = t.id AND e.event_type = 'TASK_COMPLETED'
                 WHERE t.booking_id IN (${ph})
                   AND t.type IN ('SERVICE_REQUEST', 'SERVICE_RESPONSE', 'COMPLAINT_HANDLE')
                   AND t.status IN ('COMPLETED', 'VERIFIED')
                   AND (e.id IS NULL OR e.evidence_type IS NULL
                        OR e.evidence_type <> 'SELF_REPORTED' OR t.status = 'VERIFIED')
                 ORDER BY t.id ASC`,
      ),
      this.queryByIds(
        ids,
        (ph) => `SELECT sr.id AS requestId, sr.booking_id AS bookingId,
                        sr.assigned_to AS staffId, sr.service_name AS serviceName,
                        COALESCE(sr.completed_at, sr.confirmed_at) AS occurredAt
                 FROM service_requests sr
                 WHERE sr.booking_id IN (${ph})
                   AND sr.assigned_to IS NOT NULL
                   AND sr.status IN ('COMPLETED', 'CONFIRMED')
                 ORDER BY sr.id ASC`,
      ),
      this.queryByIds(
        ids,
        (ph) => `SELECT f.booking_id AS bookingId, f.confirmed_by AS staffId,
                        f.service_name AS serviceName, f.confirmed_at AS occurredAt
                 FROM prebooked_bundled_service_fulfillments f
                 WHERE f.booking_id IN (${ph}) AND f.confirmed_by IS NOT NULL`,
        true,
      ),
      this.queryByIds(
        ids,
        (ph) => `SELECT i.booking_id AS bookingId, i.confirmed_by AS staffId,
                        i.invoice_code AS invoiceCode, i.confirmed_at AS occurredAt
                 FROM in_stay_service_invoices i
                 WHERE i.booking_id IN (${ph})
                   AND i.confirmed_by IS NOT NULL AND i.order_status <> 'CANCELLED'`,
        true,
      ),
    ]);

    const evidences: WorkEvidence[] = [];
    const push = (row: Row, action: string) => {
      const stay = stays.get(String(row.bookingId));
      const staffId = toId(row.staffId);
      const at = toDate(row.occurredAt);
      if (!stay || !staffId || !at || at.getTime() < stay.stayStartAt.getTime()) return;
      // Phiếu được chốt sau khi khách đã trả phòng vẫn thuộc về kỳ lưu trú đó.
      const occurredAt =
        stay.stayEndAt && at.getTime() > stay.stayEndAt.getTime() ? stay.stayEndAt : at;
      evidences.push({ bookingId: stay.bookingId, staffId, occurredAt, action });
    };

    // Phiếu dịch vụ có nhiệm vụ đi kèm: người hoàn tất nhiệm vụ mới là người phục vụ,
    // `assigned_to` có thể vẫn là người gốc khi đồng nghiệp làm thay.
    const requestsWithTask = new Set<string>();
    for (const t of tasks) {
      if (t.sourceTable === 'service_requests' && t.sourceId) {
        requestsWithTask.add(String(t.sourceId));
      }
      push(
        t,
        t.taskType === 'COMPLAINT_HANDLE'
          ? 'Xử lý phản ánh của khách lưu trú'
          : 'Phục vụ yêu cầu của khách lưu trú',
      );
    }
    for (const r of requests) {
      if (requestsWithTask.has(String(r.requestId))) continue;
      push(r, `Phục vụ dịch vụ${r.serviceName ? `: ${String(r.serviceName)}` : ''}`);
    }
    for (const f of fulfillments) {
      push(f, `Phục vụ dịch vụ mua kèm${f.serviceName ? `: ${String(f.serviceName)}` : ''}`);
    }
    for (const i of invoices) {
      push(i, `Phục vụ hóa đơn dịch vụ${i.invoiceCode ? ` #${String(i.invoiceCode)}` : ''}`);
    }
    return evidences;
  }

  /** Người trực đơn lâu nhất trong kỳ lưu trú, dựng lại từ lịch sử phân công và ủy quyền làm thay. */
  private async resolveStaffInChargeOfStays(stays: StayBooking[]): Promise<WorkEvidence[]> {
    const ids = stays.map((s) => s.bookingId);
    const [assignmentRows, grantRows] = await Promise.all([
      this.queryByIds(
        ids,
        (ph) => `SELECT ba.booking_id AS bookingId, ba.staff_user_id AS staffId,
                        ba.assigned_at AS startAt
                 FROM booking_assignments ba
                 WHERE ba.booking_id IN (${ph}) AND ba.staff_user_id IS NOT NULL
                 ORDER BY ba.assignment_version ASC, ba.id ASC`,
      ),
      // Ủy quyền bị thu hồi không cập nhật end_at nên lấy mốc sửa cuối làm lúc kết thúc.
      this.queryByIds(
        ids,
        (ph) => `SELECT g.booking_id AS bookingId, g.delegate_staff_id AS staffId,
                        g.start_at AS startAt, g.end_at AS endAt, g.updated_at AS updatedAt,
                        g.status AS status, g.scope_mode AS scopeMode,
                        g.allowed_task_types AS allowedTaskTypes
                 FROM booking_coverage_grants g
                 WHERE g.booking_id IN (${ph})
                   AND (g.status = 'ACTIVE'
                        OR (g.status IN ('EXPIRED', 'REVOKED') AND g.accepted_at IS NOT NULL))
                 ORDER BY g.id ASC`,
      ),
    ]);

    const assignments = this.groupByBooking(assignmentRows);
    const grants = this.groupByBooking(grantRows);
    const evidences: WorkEvidence[] = [];

    for (const stay of stays) {
      if (!stay.stayEndAt) continue;
      const start = stay.stayStartAt.getTime();
      const end = Math.max(stay.stayEndAt.getTime(), start + 1);

      const owners = (assignments.get(stay.bookingId) || []).flatMap((a) => {
        const staffId = toId(a.staffId);
        const startAt = toDate(a.startAt);
        return staffId && startAt ? [{ staffId, startAt: startAt.getTime() }] : [];
      });
      const delegates = (grants.get(stay.bookingId) || []).flatMap((g) => {
        const staffId = toId(g.staffId);
        const startAt = toDate(g.startAt)?.getTime();
        let endAt = toDate(g.endAt)?.getTime();
        if (!staffId || startAt === undefined || endAt === undefined) return [];
        if (g.status === 'REVOKED') {
          endAt = Math.min(endAt, toDate(g.updatedAt)?.getTime() ?? endAt);
        }
        if (g.scopeMode === 'TASK_IDS') return [];
        const coversStay =
          g.scopeMode === 'BOOKING_TASKS' ||
          coverageAllows(toStringList(g.allowedTaskTypes), 'SERVICE_REQUEST');
        return coversStay && endAt > startAt ? [{ staffId, startAt, endAt }] : [];
      });

      const inChargeAt = (at: number): string | null => {
        const delegate = [...delegates].reverse().find((d) => d.startAt <= at && d.endAt > at);
        if (delegate) return delegate.staffId;
        const owner = [...owners].reverse().find((o) => o.startAt <= at) || owners[0];
        return owner?.staffId || stay.handledBy;
      };

      const boundaries = [
        ...new Set([
          start,
          end,
          ...owners.map((o) => o.startAt),
          ...delegates.flatMap((d) => [d.startAt, d.endAt]),
        ]),
      ]
        .filter((at) => at >= start && at <= end)
        .sort((a, b) => a - b);

      const durations = new Map<string, number>();
      for (let i = 0; i < boundaries.length - 1; i++) {
        const staffId = inChargeAt(boundaries[i]);
        if (!staffId) continue;
        durations.set(
          staffId,
          (durations.get(staffId) || 0) + boundaries[i + 1] - boundaries[i],
        );
      }
      const [longest] = [...durations.entries()].sort((a, b) => b[1] - a[1]);
      if (!longest) continue;
      evidences.push({
        bookingId: stay.bookingId,
        staffId: longest[0],
        occurredAt: stay.stayEndAt,
        action: 'Phụ trách khách suốt kỳ lưu trú',
      });
    }
    return evidences;
  }

  // ---------------------------------------------------------------------------
  // TIÊU CHÍ 4: LÀM THỦ TỤC CHECK-OUT CHO KHÁCH
  // ---------------------------------------------------------------------------
  /**
   * Chỉ ghi cho đúng người đã bấm check-out và chỉ với khách đã nhận phòng thật:
   * thao tác "đóng đơn khách không đến" cũng lưu người check-out nhưng không phải phục vụ khách.
   */
  private async collectCheckOuts(
    stays: Map<string, StayBooking>,
    from: Date,
    to: Date,
  ): Promise<StaffScoreCredit[]> {
    const tickets = await this.queryByIds(
      [...stays.keys()],
      (ph) => `SELECT t.booking_id AS bookingId, t.ticket_label AS ticketLabel,
                      t.checked_out_by AS staffId, t.checked_out_at AS occurredAt
               FROM booking_order_tickets t
               WHERE t.booking_id IN (${ph})
                 AND t.ticket_status = 'CHECKED_OUT'
                 AND t.checked_in_at IS NOT NULL
                 AND t.checked_out_by IS NOT NULL AND t.checked_out_at IS NOT NULL
               ORDER BY t.id ASC`,
    );

    const evidences: WorkEvidence[] = [];
    for (const t of tickets) {
      const staffId = toId(t.staffId);
      const occurredAt = toDate(t.occurredAt);
      if (!staffId || !occurredAt) continue;
      evidences.push({
        bookingId: String(t.bookingId),
        staffId,
        occurredAt,
        action: `Check-out${t.ticketLabel ? ` vé ${String(t.ticketLabel)}` : ''}`,
      });
    }
    const bookingsWithTicketEvidence = new Set(evidences.map((e) => e.bookingId));
    for (const stay of stays.values()) {
      if (
        !stay.completed ||
        !stay.stayEndAt ||
        !stay.checkOutConfirmedBy ||
        bookingsWithTicketEvidence.has(stay.bookingId)
      ) {
        continue;
      }
      evidences.push({
        bookingId: stay.bookingId,
        staffId: stay.checkOutConfirmedBy,
        occurredAt: stay.stayEndAt,
        action: 'Check-out',
      });
    }
    return this.toCredits('CHECK_OUT', evidences, from, to);
  }

  // ---------------------------------------------------------------------------
  // PHẦN DÙNG CHUNG
  // ---------------------------------------------------------------------------
  /** Các đơn có kỳ lưu trú giao với [from, to): mọi việc check-in, phục vụ, check-out đều nằm trong đó. */
  private async loadStaysOverlapping(
    hotelId: string,
    from: Date,
    to: Date,
  ): Promise<Map<string, StayBooking>> {
    const rows = await this.query(
      `SELECT b.id AS bookingId, b.status AS status, b.handled_by AS handledBy,
              b.check_in_at AS plannedCheckInAt,
              COALESCE(b.actual_check_in_at, b.check_in_at) AS stayStartAt,
              COALESCE(b.actual_check_out_at, b.check_out_at) AS stayEndAt,
              b.check_in_confirmed_by AS checkInConfirmedBy,
              b.check_out_confirmed_by AS checkOutConfirmedBy
       FROM bookings b
       WHERE b.hotel_id = ?
         AND b.status IN ('CHECKED_IN', 'COMPLETED')
         AND COALESCE(b.actual_check_in_at, b.check_in_at) < ?
         AND (b.status = 'CHECKED_IN' OR COALESCE(b.actual_check_out_at, b.check_out_at) >= ?)
       ORDER BY b.id ASC`,
      [hotelId, to, from],
    );
    const stays = new Map<string, StayBooking>();
    for (const r of rows) {
      const stayStartAt = toDate(r.stayStartAt);
      if (!stayStartAt) continue;
      const bookingId = String(r.bookingId);
      const completed = r.status === 'COMPLETED';
      stays.set(bookingId, {
        bookingId,
        completed,
        handledBy: toId(r.handledBy),
        plannedCheckInAt: toDate(r.plannedCheckInAt) || stayStartAt,
        stayStartAt,
        stayEndAt: completed ? toDate(r.stayEndAt) : null,
        checkInConfirmedBy: toId(r.checkInConfirmedBy),
        checkOutConfirmedBy: toId(r.checkOutConfirmedBy),
      });
    }
    return stays;
  }

  /**
   * Gộp về 1 lượt cho mỗi (nhân viên, đơn), lấy thời điểm sớm nhất rồi mới lọc theo kỳ,
   * để một đơn kéo dài qua 2 tháng không bị cộng điểm 2 lần.
   */
  private toCredits(
    criterion: StaffScoreCriterion,
    evidences: WorkEvidence[],
    from: Date,
    to: Date,
  ): StaffScoreCredit[] {
    const credits = new Map<string, StaffScoreCredit>();
    for (const e of evidences) {
      const key = `${e.staffId}:${e.bookingId}`;
      const existing = credits.get(key);
      if (!existing) {
        credits.set(key, {
          criterion,
          staffId: e.staffId,
          bookingId: e.bookingId,
          occurredAt: e.occurredAt,
          points: STAFF_SCORE_POINTS[criterion],
          actions: [e.action],
        });
        continue;
      }
      if (e.occurredAt.getTime() < existing.occurredAt.getTime()) existing.occurredAt = e.occurredAt;
      if (!existing.actions.includes(e.action)) existing.actions.push(e.action);
    }
    return [...credits.values()].filter(
      (c) => c.occurredAt.getTime() >= from.getTime() && c.occurredAt.getTime() < to.getTime(),
    );
  }

  private readPreviousStaffId(oldValue: unknown): string | null {
    let value = oldValue;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return null;
      }
    }
    return value && typeof value === 'object'
      ? toId((value as { previousStaffUserId?: unknown }).previousStaffUserId)
      : null;
  }

  private groupByBooking(rows: Row[]): Map<string, Row[]> {
    const grouped = new Map<string, Row[]>();
    for (const row of rows) {
      const bookingId = String(row.bookingId);
      const list = grouped.get(bookingId);
      if (list) list.push(row);
      else grouped.set(bookingId, [row]);
    }
    return grouped;
  }

  private async query(sql: string, params: unknown[]): Promise<Row[]> {
    const rows: unknown = await this.dataSource.query(sql, params);
    return Array.isArray(rows) ? (rows as Row[]) : [];
  }

  /**
   * @param tableMayBeMissing bảng do service khác tạo khi chạy lần đầu nên có thể chưa tồn tại.
   * Mọi lỗi SQL khác đều được ném ra: thà báo lỗi còn hơn âm thầm chấm thiếu điểm.
   */
  private async queryByIds(
    ids: string[],
    buildSql: (placeholders: string) => string,
    tableMayBeMissing = false,
  ): Promise<Row[]> {
    const uniqueIds = [...new Set(ids)];
    const rows: Row[] = [];
    for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_CHUNK) {
      const chunk = uniqueIds.slice(i, i + IN_CLAUSE_CHUNK);
      try {
        rows.push(...(await this.query(buildSql(chunk.map(() => '?').join(',')), chunk)));
      } catch (err) {
        if (tableMayBeMissing && (err as { code?: string })?.code === 'ER_NO_SUCH_TABLE') return [];
        throw err;
      }
    }
    return rows;
  }
}
