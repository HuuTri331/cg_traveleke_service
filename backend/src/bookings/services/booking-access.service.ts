import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Booking } from '../entities/booking.entity';
import { User } from '../../users/entities/user.entity';
import { HotelStaff } from '../../hotel-staff/entities/hotel-staff.entity';

@Injectable()
export class BookingAccessService {
  constructor(
    @InjectRepository(HotelStaff)
    private readonly hotelStaffRepo: Repository<HotelStaff>,
  ) {}

  /**
   * Kiểm tra quyền xem chi tiết booking:
   * - ADMIN: được xem tất cả
   * - CUSTOMER: chỉ được xem booking do chính mình đặt (booking.userId === user.id)
   * - EMPLOYEE: phải có bản ghi ACTIVE trong hotel_staff thuộc đúng khách sạn của booking
   */
  async canView(booking: { userId: string; hotelId: string }, user: User): Promise<boolean> {
    if (!user) return false;
    if (user.role === 'ADMIN') return true;

    const currentUserId = String(user.id);
    const bookingUserId = String(booking.userId);

    if (user.role === 'CUSTOMER') {
      return bookingUserId === currentUserId;
    }

    if (user.role === 'EMPLOYEE') {
      // Check if employee is active staff at the booking's hotel
      return await this.isEmployeeAtHotel(currentUserId, String(booking.hotelId));
    }

    return false;
  }

  async assertCanView(
    booking: { userId: string; hotelId: string },
    user: User,
  ): Promise<void> {
    const allowed = await this.canView(booking, user);
    if (!allowed) {
      throw new ForbiddenException(
        'Bạn không có quyền truy cập thông tin đơn đặt phòng này.',
      );
    }
  }

  /**
   * Kiểm tra quyền quản lý / cập nhật booking (Admin hoặc Nhân viên khách sạn đó)
   */
  async canManage(booking: { hotelId: string }, user: User): Promise<boolean> {
    if (!user) return false;
    if (user.role === 'ADMIN') return true;

    if (user.role === 'EMPLOYEE') {
      return await this.isEmployeeAtHotel(String(user.id), String(booking.hotelId));
    }

    return false;
  }

  async assertCanManage(
    booking: { hotelId: string },
    user: User,
  ): Promise<void> {
    const allowed = await this.canManage(booking, user);
    if (!allowed) {
      throw new ForbiddenException(
        'Bạn không có quyền thao tác quản lý đơn đặt phòng tại khách sạn này.',
      );
    }
  }

  /**
   * Kiểm tra quyền phê duyệt yêu cầu hủy phòng & hoàn tiền:
   * - ADMIN: toàn quyền
   * - EMPLOYEE: bắt buộc phải có vai trò MANAGER và đang ACTIVE tại khách sạn của booking
   */
  async canApproveCancellation(
    booking: { hotelId: string },
    user: User,
  ): Promise<boolean> {
    if (!user) return false;
    if (user.role === 'ADMIN') return true;

    if (user.role === 'EMPLOYEE') {
      const staff = await this.hotelStaffRepo.findOne({
        where: {
          staffUserId: String(user.id),
          hotelId: String(booking.hotelId),
          status: 'ACTIVE',
        },
      });
      return !!staff && staff.staffRole === 'MANAGER';
    }

    return false;
  }

  async assertCanApproveCancellation(
    booking: { hotelId: string },
    user: User,
  ): Promise<void> {
    const allowed = await this.canApproveCancellation(booking, user);
    if (!allowed) {
      throw new ForbiddenException(
        'Chỉ Quản lý khách sạn (MANAGER) hoặc Quản trị viên (ADMIN) mới có quyền xét duyệt yêu cầu hủy phòng và hoàn tiền.',
      );
    }
  }

  /**
   * Kiểm tra quyền xác nhận / từ chối hủy đơn đặt phòng CHƯA THANH TOÁN (0đ hoàn tiền):
   * - ADMIN: toàn quyền
   * - EMPLOYEE: nhân viên lễ tân hoặc quản lý đang công tác (ACTIVE) tại đúng khách sạn của đơn
   */
  async assertCanReviewUnpaidCancellation(
    booking: { id?: string; hotelId: string; handledBy?: string | null },
    user: User,
    runner?: { query?: (sql: string, params?: unknown[]) => Promise<unknown> },
  ): Promise<void> {
    await this.assertCanReviewAssignedBookingCancellation(booking, user, runner);
  }

  /**
   * Kiểm tra quyền chấp nhận / từ chối yêu cầu hủy đơn đặt phòng từ khách hàng (áp dụng cho cả 2 luồng):
   * - ADMIN: toàn quyền.
   * - EMPLOYEE (Quản lý khách sạn — staffRole === 'MANAGER' ACTIVE tại khách sạn của đơn): toàn quyền tại khách sạn đó.
   * - EMPLOYEE (Nhân viên lễ tân / phục vụ ACTIVE tại khách sạn của đơn):
   *   + Nếu hóa đơn đã thuộc về một nhân viên lễ tân phụ trách phục vụ trước (`booking.handledBy`):
   *     CHỈ chính nhân viên lễ tân đang phụ trách hóa đơn đó (hoặc nhân sự đang nhận ủy quyền hợp lệ `booking_coverage_grants` ACTIVE trên đơn)
   *     mới được quyền chấp nhận / từ chối hủy đơn đó. Nhân viên lễ tân khác không phụ trách hóa đơn này bị chặn 403.
   *   + Nếu hóa đơn nháp chưa gán `handledBy` (`null`): lễ tân đang công tác ACTIVE tại khách sạn đó được phép tiếp nhận xác nhận hủy.
   */
  async assertCanReviewAssignedBookingCancellation(
    booking: { id?: string; hotelId: string; handledBy?: string | null },
    user: User,
    runner?: { query?: (sql: string, params?: unknown[]) => Promise<unknown> },
  ): Promise<void> {
    if (!user) {
      throw new ForbiddenException('Không xác định được tài khoản nhân sự thực hiện.');
    }

    if (user.role === 'ADMIN') {
      return;
    }

    if (user.role !== 'EMPLOYEE') {
      throw new ForbiddenException(
        'Chỉ Nhân viên Lễ tân phụ trách hóa đơn, Quản lý khách sạn hoặc Quản trị viên mới có quyền xác nhận hủy đơn đặt phòng.',
      );
    }

    const staff = await this.hotelStaffRepo.findOne({
      where: {
        staffUserId: String(user.id),
        hotelId: String(booking.hotelId),
        status: 'ACTIVE',
      },
    });

    if (!staff) {
      throw new ForbiddenException(
        'Bạn không thuộc biên chế nhân sự đang công tác tại khách sạn của đơn đặt phòng này.',
      );
    }

    if (staff.staffRole === 'MANAGER') {
      return;
    }

    let isDelegatedToActor = false;
    let isCoveredByAnotherDelegate = false;

    if (booking.id && typeof runner?.query === 'function') {
      try {
        const now = new Date();
        const grants = await runner.query(
          `SELECT delegate_staff_id AS delegateStaffId, scope_mode AS scopeMode
           FROM booking_coverage_grants
           WHERE booking_id = ? AND status = 'ACTIVE' AND start_at <= ? AND end_at > ?`,
          [booking.id, now, now],
        );
        if (Array.isArray(grants)) {
          for (const g of grants as Array<{
            delegateStaffId?: string | number | null;
            scopeMode?: string | null;
          }>) {
            if (!g?.delegateStaffId) continue;
            if (String(g.delegateStaffId) === String(user.id)) {
              isDelegatedToActor = true;
            } else if (!g.scopeMode || g.scopeMode === 'BOOKING_TASKS') {
              isCoveredByAnotherDelegate = true;
            }
          }
        }
      } catch {
        // Ignore optional coverage table lookup when mocked in unit tests
      }
    }

    if (booking.handledBy) {
      if (isDelegatedToActor) {
        return;
      }
      if (isCoveredByAnotherDelegate) {
        throw new ForbiddenException(
          'Hóa đơn đặt phòng này đang trong thời gian ủy quyền cho nhân viên lễ tân khác trực tiếp xử lý.',
        );
      }
      if (String(booking.handledBy) === String(user.id)) {
        return;
      }
      throw new ForbiddenException(
        'Hóa đơn đặt phòng này thuộc trách nhiệm của nhân viên lễ tân phục vụ trước. Chỉ chính nhân viên lễ tân phụ trách hóa đơn này (hoặc Quản lý khách sạn) mới có quyền xác nhận hủy bỏ đơn.',
      );
    }
  }

  /**
   * Kiểm tra nhân viên có đang công tác (ACTIVE) tại khách sạn cụ thể hay không
   */
  async isEmployeeAtHotel(staffUserId: string, hotelId: string): Promise<boolean> {
    const staff = await this.hotelStaffRepo.findOne({
      where: {
        staffUserId,
        hotelId,
        status: 'ACTIVE',
      },
    });
    return !!staff;
  }
}

