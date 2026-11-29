import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { HotelStaff } from './entities/hotel-staff.entity';
import { AssignStaffDto } from './dto/assign-staff.dto';
import { RealtimeGateway } from '../realtime/realtime.gateway';

@Injectable()
export class HotelStaffService {
  constructor(
    @InjectRepository(HotelStaff)
    private readonly hotelStaffRepository: Repository<HotelStaff>,
    private readonly dataSource: DataSource,
    @Optional() private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  /**
   * Phân công nhân viên vào khách sạn (ADMIN hoặc MANAGER của chính khách sạn đó).
   */
  async assignStaff(dto: AssignStaffDto, actor?: { id: string | number; role: string }) {
    if (actor && actor.role !== 'ADMIN') {
      const [mgr] = await this.dataSource.query(
        `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND staff_role = 'MANAGER' AND status = 'ACTIVE' LIMIT 1`,
        [dto.hotelId, actor.id],
      );
      if (!mgr) {
        throw new ForbiddenException('Chỉ Quản lý khách sạn (MANAGER) tại cơ sở này hoặc Quản trị viên mới được phân công nhân sự.');
      }
    }

    // Kiểm tra khách sạn tồn tại
    const [hotel] = await this.dataSource.query(
      'SELECT id, name, status FROM hotels WHERE id = ? AND deleted_at IS NULL',
      [dto.hotelId],
    );
    if (!hotel) {
      throw new NotFoundException('Không tìm thấy khách sạn.');
    }
    if (hotel.status && String(hotel.status) !== 'ACTIVE') {
      throw new ForbiddenException('Khách sạn hiện không ở trạng thái hoạt động (ACTIVE).');
    }

    // Kiểm tra nhân viên tồn tại và có role phù hợp
    const [staff] = await this.dataSource.query(
      'SELECT id, full_name, role FROM users WHERE id = ? AND deleted_at IS NULL',
      [dto.staffUserId],
    );
    if (!staff) {
      throw new NotFoundException('Không tìm thấy nhân viên.');
    }
    if (staff.role === 'CUSTOMER') {
      throw new BadRequestException(
        'Không thể phân công khách hàng vào quản lý khách sạn.',
      );
    }

    // Kiểm tra trùng lặp
    const existing = await this.hotelStaffRepository.findOne({
      where: {
        hotelId: dto.hotelId,
        staffUserId: dto.staffUserId,
      },
    });

    if (existing) {
      throw new ConflictException(
        `Nhân viên "${staff.full_name}" đã được phân công cho khách sạn "${hotel.name}" rồi.`,
      );
    }

    let normalizedRole = dto.staffRole ?? 'EMPLOYEE';
    if (normalizedRole === 'QUAN_LY') normalizedRole = 'MANAGER';
    if (['LE_TAN', 'BUONG_PHONG', 'KE_TOAN'].includes(normalizedRole)) normalizedRole = 'EMPLOYEE';

    const assignment = this.hotelStaffRepository.create({
      hotelId: dto.hotelId,
      staffUserId: dto.staffUserId,
      staffRole: normalizedRole,
      status: 'ACTIVE',
    });

    const saved = await this.hotelStaffRepository.save(assignment);

    return {
      message: `Đã phân công nhân viên "${staff.full_name}" vào khách sạn "${hotel.name}" thành công.`,
      data: saved,
    };
  }

  /**
   * Lấy danh sách nhân viên được phân công cho khách sạn.
   */
  async getStaffByHotel(hotelId: string, actor?: { id: string | number; role: string }) {
    if (actor && actor.role !== 'ADMIN') {
      const [membership] = await this.dataSource.query(
        `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
        [hotelId, actor.id],
      );
      if (!membership) {
        throw new ForbiddenException('Bạn không có quyền xem danh sách nhân sự của khách sạn khác.');
      }
    }
    const data = await this.dataSource.query(
      `
      SELECT
        hs.id,
        hs.hotel_id AS hotelId,
        hs.staff_user_id AS staffUserId,
        hs.staff_role AS staffRole,
        hs.status,
        hs.assigned_at AS assignedAt,
        u.full_name AS staffName,
        u.email AS staffEmail,
        u.phone AS staffPhone,
        u.avatar_url AS staffAvatarUrl,
        u.role AS userRole
      FROM hotel_staff hs
      LEFT JOIN users u ON u.id = hs.staff_user_id
      WHERE hs.hotel_id = ?
      ORDER BY hs.assigned_at DESC
      `,
      [hotelId],
    );

    return { data };
  }

  /**
   * Lấy tất cả phân công nhân viên (lọc theo phạm vi khách sạn nếu là EMPLOYEE).
   */
  async findAll(actor?: { id: string | number; role: string }) {
    if (actor && actor.role === 'EMPLOYEE') {
      const data = await this.dataSource.query(
        `
        SELECT
          hs.id,
          hs.hotel_id AS hotelId,
          hs.staff_user_id AS staffUserId,
          hs.staff_role AS staffRole,
          hs.status,
          hs.assigned_at AS assignedAt,
          u.full_name AS staffName,
          u.email AS staffEmail,
          h.name AS hotelName
        FROM hotel_staff hs
        LEFT JOIN users u ON u.id = hs.staff_user_id
        LEFT JOIN hotels h ON h.id = hs.hotel_id
        WHERE hs.hotel_id IN (
          SELECT hotel_id FROM hotel_staff WHERE staff_user_id = ? AND status = 'ACTIVE'
        )
        ORDER BY hs.assigned_at DESC
        `,
        [actor.id],
      );
      return { data };
    }

    const data = await this.dataSource.query(`
      SELECT
        hs.id,
        hs.hotel_id AS hotelId,
        hs.staff_user_id AS staffUserId,
        hs.staff_role AS staffRole,
        hs.status,
        hs.assigned_at AS assignedAt,
        u.full_name AS staffName,
        u.email AS staffEmail,
        h.name AS hotelName
      FROM hotel_staff hs
      LEFT JOIN users u ON u.id = hs.staff_user_id
      LEFT JOIN hotels h ON h.id = hs.hotel_id
      ORDER BY hs.assigned_at DESC
    `);

    return { data };
  }

  /**
   * Gỡ phân công nhân viên khỏi khách sạn.
   */
  async removeAssignment(id: string, actor?: { id: string | number; role: string }) {
    const assignment = await this.hotelStaffRepository.findOne({
      where: { id },
    });

    if (!assignment) {
      throw new NotFoundException('Không tìm thấy phân công nhân viên.');
    }

    if (actor && actor.role !== 'ADMIN') {
      const [mgr] = await this.dataSource.query(
        `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND staff_role = 'MANAGER' AND status = 'ACTIVE' LIMIT 1`,
        [assignment.hotelId, actor.id],
      );
      if (!mgr) {
        throw new ForbiddenException('Chỉ Quản lý khách sạn sở hữu phân công này hoặc Quản trị viên mới có quyền gỡ nhân sự.');
      }
    }

    // Rủi ro Mới E (Section 41): Kiểm tra Quản lý cuối cùng và các nghĩa vụ vận hành đang mở trước khi gỡ nhân sự
    if (typeof this.dataSource?.query === 'function') {
      if (assignment.staffRole === 'MANAGER' && assignment.status === 'ACTIVE') {
        const otherManagers = await this.dataSource.query(
          `SELECT id FROM hotel_staff
           WHERE hotel_id = ? AND staff_role = 'MANAGER' AND status = 'ACTIVE' AND id != ?
           LIMIT 1`,
          [assignment.hotelId, assignment.id],
        );
        if (Array.isArray(otherManagers) && otherManagers.length === 0 && (!actor || actor.role !== 'ADMIN')) {
          throw new ConflictException(
            'LAST_HOTEL_MANAGER_REQUIRED: Không thể gỡ Quản lý duy nhất đang hoạt động của khách sạn khi chưa có Quản lý thay thế.',
          );
        }
      }

      const [openBookingRows, openTaskRows, activeShiftRows, activeCoverageRows] = await Promise.all([
        this.dataSource.query(
          `SELECT id FROM bookings
           WHERE hotel_id = ? AND handled_by = ?
             AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN', 'WAITING_INFO')
           LIMIT 1`,
          [assignment.hotelId, assignment.staffUserId],
        ),
        this.dataSource.query(
          `SELECT id FROM guest_work_tasks
           WHERE hotel_id = ?
             AND (assigned_staff_id = ? OR active_executor_id = ?)
             AND status IN ('ASSIGNED', 'ACCEPTED', 'IN_PROGRESS')
           LIMIT 1`,
          [assignment.hotelId, assignment.staffUserId, assignment.staffUserId],
        ),
        this.dataSource.query(
          `SELECT id FROM staff_shifts
           WHERE hotel_id = ? AND staff_id = ? AND status = 'ACTIVE'
           LIMIT 1`,
          [assignment.hotelId, assignment.staffUserId],
        ),
        this.dataSource.query(
          `SELECT id FROM booking_coverage_grants
           WHERE hotel_id = ?
             AND (principal_staff_id = ? OR delegate_staff_id = ?)
             AND status IN ('APPROVED_PENDING_ACCEPTANCE', 'ACTIVE')
           LIMIT 1`,
          [assignment.hotelId, assignment.staffUserId, assignment.staffUserId],
        ),
      ]);

      const hasOpenObligations =
        (Array.isArray(openBookingRows) && openBookingRows.length > 0) ||
        (Array.isArray(openTaskRows) && openTaskRows.length > 0) ||
        (Array.isArray(activeShiftRows) && activeShiftRows.length > 0) ||
        (Array.isArray(activeCoverageRows) && activeCoverageRows.length > 0);

      if (hasOpenObligations) {
        throw new ConflictException(
          'OPEN_OBLIGATIONS_REQUIRE_HANDOVER: Nhân sự này còn đơn đặt phòng, nhiệm vụ khách hàng, ca trực hoặc ủy quyền đang mở tại khách sạn. Bắt buộc hoàn tất bàn giao trước khi gỡ phân công.',
        );
      }
    }

    await this.hotelStaffRepository.delete(id);
    this.realtimeGateway?.evictUserFromHotelRoom(
      assignment.staffUserId,
      assignment.hotelId,
    );

    return {
      success: true,
      message: 'Đã gỡ phân công nhân viên khỏi khách sạn thành công.',
    };
  }
}
