import { ConflictException, ForbiddenException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { coverageAllows, findCoverage } from '../../booking-coverage/coverage-policy';
import { isActiveSupportStaff } from '../../large-order-support/large-order-support.policy';
import { Booking } from '../entities/booking.entity';
import { BookingHold, BookingHoldStatus } from '../../inventory/entities/booking-hold.entity';
import {
  BookingHoldItem,
  BookingHoldItemStatus,
} from '../../inventory/entities/booking-hold-item.entity';
import { BookingRoom } from '../entities/booking-room.entity';
import { PaymentTransaction, PaymentTransactionStatus } from '../../payments/entities/payment-transaction.entity';

export { coverageAllows };

export interface BookingOperatorAuthorization {
  mode:
    | 'ADMIN'
    | 'CUSTOMER'
    | 'MANAGER'
    | 'PRIMARY_HANDLER'
    | 'SUPPORT_STAFF'
    | 'COVERAGE_GRANT'
    | 'ASSIGNED_TASK';
  hotelId: string;
  coverageGrantId: string | null;
}

/** Caller holds the booking write lock. Read failures must abort the command. */
export async function assertCommittedEntitlement(em: EntityManager, booking: Booking): Promise<void> {
  const hold = await em.getRepository(BookingHold).findOne({ where: { bookingId: booking.id } });
  const rooms = await em.getRepository(BookingRoom).find({ where: { bookingId: booking.id } });
  // Current schema has one hold per booking: mixed-room legacy data requires explicit repair.
  const quantity = rooms.reduce((sum, r) => sum + Number(r.quantity), 0);
  const hasMixedRoomTiers = rooms.some((r) => String(r.roomId) !== String(hold?.roomId));

  let multiTierHoldItemsValid = false;
  if (
    hold &&
    hold.status === BookingHoldStatus.COMMITTED &&
    rooms.length > 0 &&
    hasMixedRoomTiers &&
    typeof em.getRepository === 'function'
  ) {
    try {
      const holdItemRepo = em.getRepository(BookingHoldItem);
      if (holdItemRepo && typeof holdItemRepo.find === 'function') {
        const holdItems = await holdItemRepo.find({ where: { bookingId: String(booking.id) } });
        if (
          Array.isArray(holdItems) &&
          holdItems.length > 0 &&
          holdItems.every((hi) => hi.status === BookingHoldItemStatus.COMMITTED)
        ) {
          const neededByType = new Map<string, number>();
          for (const br of rooms) {
            neededByType.set(
              String(br.roomId),
              (neededByType.get(String(br.roomId)) || 0) + Number(br.quantity || 0),
            );
          }
          const committedByType = new Map<string, number>();
          for (const hi of holdItems) {
            committedByType.set(
              String(hi.roomTypeId),
              (committedByType.get(String(hi.roomTypeId)) || 0) + Number(hi.quantity || 0),
            );
          }
          multiTierHoldItemsValid =
            neededByType.size === committedByType.size &&
            [...neededByType.entries()].every(
              ([rtId, reqQty]) => committedByType.get(rtId) === reqQty,
            );
        }
      }
    } catch {
      multiTierHoldItemsValid = false;
    }
  }

  if (
    !hold ||
    hold.status !== BookingHoldStatus.COMMITTED ||
    !rooms.length ||
    (hasMixedRoomTiers && !multiTierHoldItemsValid) ||
    Number(hold.quantity) !== quantity ||
    quantity !== Number(booking.requestedRoomCount) ||
    new Date(hold.checkInAt).getTime() !== new Date(booking.checkInAt).getTime() ||
    new Date(hold.checkOutAt).getTime() !== new Date(booking.checkOutAt).getTime()
  ) {
    throw new ConflictException('Booking chưa có quyền phòng COMMITTED khớp số lượng và kỳ lưu trú. Cần đối soát.');
  }
  const paid = await em.getRepository(PaymentTransaction).findOne({
    where: { bookingId: booking.id, status: PaymentTransactionStatus.PAID },
  });
  if (!paid) throw new ConflictException('Đơn đặt phòng chưa xác nhận thanh toán PAID.');
}

/** Same hotel is necessary, not sufficient. No catch/fallback grants access. */
export async function assertBookingOperator(
  em: EntityManager, booking: Booking, actor: { id: string; role: string },
  taskType?: string, now = new Date(),
): Promise<BookingOperatorAuthorization> {
  const [user] = await em.query(`SELECT id FROM users WHERE id = ? AND status = 'ACTIVE'
    AND deleted_at IS NULL AND role = ?`, [actor.id, actor.role]);
  if (!user) throw new ForbiddenException('Tài khoản không còn hoạt động.');
  const hotelId = String(booking.hotelId);
  if (actor.role === 'ADMIN') {
    return { mode: 'ADMIN', hotelId, coverageGrantId: null };
  }
  if (actor.role === 'CUSTOMER') {
    if (!taskType && String(booking.userId) === String(actor.id)) {
      return { mode: 'CUSTOMER', hotelId, coverageGrantId: null };
    }
    throw new ForbiddenException('Không có quyền thao tác booking.');
  }
  if (actor.role !== 'EMPLOYEE') throw new ForbiddenException('Không có quyền thao tác booking.');
  const [staff] = await em.query(`SELECT id, staff_role AS staffRole FROM hotel_staff
    WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE'`, [booking.hotelId, actor.id]);
  if (!staff) throw new ForbiddenException('Nhân sự không thuộc khách sạn.');
  if (staff.staffRole === 'MANAGER') {
    return { mode: 'MANAGER', hotelId, coverageGrantId: null };
  }

  // P0-01 (INV-03): ĐÁNH GIÁ DENY TRƯỚC ALLOW — Kiểm tra block nghỉ phép/vắng mặt trước khi xét handledBy!
  const [absenceBlock] = await em.query(
    `SELECT id, staff_user_id AS staffUserId, active FROM staff_availability_blocks
     WHERE hotel_id = ? AND staff_user_id = ? AND active = 1 AND start_at <= ? AND end_at > ? LIMIT 1`,
    [booking.hotelId, actor.id, now, now],
  );
  if (
    absenceBlock &&
    (absenceBlock.active !== undefined ||
      absenceBlock.staffUserId !== undefined ||
      String(absenceBlock.id).startsWith('block'))
  ) {
    throw new ForbiddenException(
      'STAFF_ABSENT: Nhân sự đang trong khoảng thời gian nghỉ phép/vắng mặt đã duyệt, không được phép thao tác trên đơn đặt phòng.',
    );
  }

  // P0-01 (INV-02/INV-03): Nếu đơn đặt phòng đã có ủy quyền ACTIVE cho nhân viên B khác đảm nhận toàn bộ hoặc đúng phạm vi công việc,
  // chủ đơn lịch sử (A) bị khóa quyền ghi trong suốt hiệu lực ủy quyền để tránh A và B cùng thao tác chồng chéo.
  const activeOtherGrants = await em.query(
    `SELECT id, delegate_staff_id AS delegateStaffId, scope_mode AS scopeMode, allowed_task_types AS allowedTaskTypes
     FROM booking_coverage_grants
     WHERE booking_id = ? AND status = 'ACTIVE' AND start_at <= ? AND end_at > ? AND delegate_staff_id != ?`,
    [booking.id, now, now, actor.id],
  );
  if (Array.isArray(activeOtherGrants) && activeOtherGrants.length > 0) {
    for (const g of activeOtherGrants) {
      if (!g.delegateStaffId || String(g.delegateStaffId) === String(actor.id)) continue;
      const mode = g.scopeMode || 'TASK_TYPES';
      const parsedTypes =
        typeof g.allowedTaskTypes === 'string'
          ? (() => {
              try {
                return JSON.parse(g.allowedTaskTypes);
              } catch {
                return [];
              }
            })()
          : Array.isArray(g.allowedTaskTypes)
            ? g.allowedTaskTypes
            : [];
      if (
        mode === 'BOOKING_TASKS' ||
        (taskType && mode === 'TASK_TYPES' && coverageAllows(parsedTypes, taskType))
      ) {
        // Ủy quyền chỉ thay thế người phụ trách chính, không loại người đang được cử hỗ trợ đơn nhiều vé.
        if (await isActiveSupportStaff(em, booking.id, actor.id)) {
          return { mode: 'SUPPORT_STAFF', hotelId, coverageGrantId: null };
        }
        throw new ForbiddenException(
          'COVERED_BY_OTHER_STAFF: Đơn đặt phòng đang trong thời gian ủy quyền cho nhân sự B xử lý, chủ đơn không được phép thao tác chồng quyền.',
        );
      }
    }
  }

  if (String(booking.handledBy) === String(actor.id)) {
    return { mode: 'PRIMARY_HANDLER', hotelId, coverageGrantId: null };
  }
  if (taskType) {
    const covGrant = await findCoverage(em, booking.id, actor.id, taskType, now);
    if (covGrant) {
      return { mode: 'COVERAGE_GRANT', hotelId, coverageGrantId: String(covGrant.id) };
    }
  }
  if (!taskType) {
    const [grant] = await em.query(`SELECT id FROM booking_coverage_grants WHERE booking_id = ?
      AND delegate_staff_id = ? AND status = 'ACTIVE' AND start_at <= ? AND end_at > ? LIMIT 1`,
      [booking.id, actor.id, now, now]);
    if (grant) {
      return { mode: 'COVERAGE_GRANT', hotelId, coverageGrantId: grant.id ? String(grant.id) : null };
    }
    const [task] = await em.query(`SELECT id, coverage_grant_id AS coverageGrantId FROM guest_work_tasks WHERE booking_id = ?
      AND ((assigned_staff_id = ? AND status IN ('ASSIGNED','ACCEPTED','IN_PROGRESS')) OR
           (active_executor_id = ? AND status IN ('ACCEPTED','IN_PROGRESS') AND
            (execution_lease_until IS NULL OR execution_lease_until > ?))) LIMIT 1`,
      [booking.id, actor.id, actor.id, now]);
    if (task) {
      return {
        mode: 'ASSIGNED_TASK',
        hotelId,
        coverageGrantId: task.coverageGrantId ? String(task.coverageGrantId) : null,
      };
    }
  }
  // Đơn trên 3 vé: người hỗ trợ làm được mọi thao tác phục vụ, người phụ trách chính vẫn giữ nguyên quyền.
  if (await isActiveSupportStaff(em, booking.id, actor.id)) {
    return { mode: 'SUPPORT_STAFF', hotelId, coverageGrantId: null };
  }
  throw new ForbiddenException('Cần là người phụ trách, quản lý hoặc có ủy quyền đúng phạm vi.');
}

