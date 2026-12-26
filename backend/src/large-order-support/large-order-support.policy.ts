import { EntityManager } from 'typeorm';
import {
  checkCompetencyLevel,
  pickReceptionist,
  rankCandidates,
  StaffCandidate,
} from '../booking-assignment/assignment-policy';
import { RoomServiceTier } from '../rooms/entities/room.entity';

/** Đơn có NHIỀU HƠN 3 vé (từ 4 vé trở lên) bắt buộc có thêm một nhân viên hỗ trợ. */
export const LARGE_ORDER_TICKET_THRESHOLD = 3;

export function requiresSupportStaff(ticketCount: number): boolean {
  return ticketCount > LARGE_ORDER_TICKET_THRESHOLD;
}

/**
 * Chia vé mặc định: người phụ trách chính giữ nửa đầu (được phần dư), người hỗ trợ nhận nửa sau.
 * Ví dụ 5 vé: VE001–VE003 của người chính, VE004–VE005 của người hỗ trợ.
 */
export function defaultSupportTicketIds(ticketIdsInOrder: string[]): string[] {
  return ticketIdsInOrder.slice(Math.ceil(ticketIdsInOrder.length / 2));
}

type QueryRunnerLike = Pick<EntityManager, 'query'>;

async function querySupportRows(
  em: QueryRunnerLike,
  sql: string,
  params: unknown[],
): Promise<Array<Record<string, unknown>>> {
  try {
    const rows: unknown = await em.query(sql, params as any[]);
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    // Bảng được tạo lúc khởi động; chưa có bảng nghĩa là chưa có ai được cử hỗ trợ.
    if ((err as { code?: string })?.code === 'ER_NO_SUCH_TABLE') return [];
    throw err;
  }
}

/** Người đang được cử hỗ trợ đơn nhiều vé (null nếu chưa có). */
export async function findActiveSupportStaffId(
  em: QueryRunnerLike,
  bookingId: string,
): Promise<string | null> {
  const [row] = await querySupportRows(
    em,
    `SELECT s.staff_user_id AS supportStaffId FROM booking_support_staff s
     WHERE s.booking_id = ? AND s.status = 'ACTIVE' ORDER BY s.id DESC LIMIT 1`,
    [bookingId],
  );
  return row?.supportStaffId ? String(row.supportStaffId) : null;
}

export async function isActiveSupportStaff(
  em: QueryRunnerLike,
  bookingId: string,
  staffId: string,
): Promise<boolean> {
  return (await findActiveSupportStaffId(em, bookingId)) === String(staffId);
}

export async function listSupportedBookingIds(
  em: QueryRunnerLike,
  staffId: string,
): Promise<string[]> {
  const rows = await querySupportRows(
    em,
    `SELECT s.booking_id AS supportedBookingId FROM booking_support_staff s
     JOIN bookings b ON b.id = s.booking_id
     WHERE s.staff_user_id = ? AND s.status = 'ACTIVE'
       AND b.status IN ('PENDING', 'CONFIRMED', 'NO_SHOW', 'CHECKED_IN')`,
    [staffId],
  );
  return rows.filter((r) => r.supportedBookingId).map((r) => String(r.supportedBookingId));
}

export interface SupportCandidate extends StaffCandidate {
  /** Không có ngày nghỉ nào rơi vào kỳ lưu trú của khách. */
  freeForWholeStay: boolean;
}

/**
 * Chọn người hỗ trợ. Ưu tiên người đạt đủ điều kiện phân công thông thường; nếu không có thì bỏ qua
 * các ràng buộc nhất thời (vừa nhận đơn khác, đang bận, chưa vào ca) vì việc hỗ trợ diễn ra ở kỳ lưu trú.
 * Kỹ năng bắt buộc và ngày nghỉ thì không bao giờ được bỏ qua.
 */
export function pickSupportStaff(
  bookingId: string,
  hotelId: string,
  serviceTier: RoomServiceTier,
  now: Date,
  candidates: SupportCandidate[],
): SupportCandidate | null {
  const usable = candidates.filter(
    (c) =>
      c.userActive &&
      c.hotelStaffActive &&
      !c.isAbsent &&
      c.staffRole.toUpperCase() !== 'MANAGER' &&
      c.hasVerifiedSkill !== false &&
      c.eligibleByRule !== false,
  );
  for (const pool of [usable.filter((c) => c.freeForWholeStay), usable]) {
    const standard = pickReceptionist({
      bookingId,
      hotelId,
      serviceTier,
      now,
      candidates: pool,
      managers: [],
    }).chosenCandidate;
    if (standard) return standard as SupportCandidate;
    for (const level of ['M1', 'M2', 'M3', 'M4'] as const) {
      const matched = pool.filter((c) => checkCompetencyLevel(c, level, serviceTier));
      if (matched.length > 0) return rankCandidates(matched)[0] as SupportCandidate;
    }
  }
  return null;
}
