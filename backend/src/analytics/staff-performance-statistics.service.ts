import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { toLocalHotelDate } from '../promotions/promotion-engine';
import {
  AccessibleStatisticsHotelItem,
  HotelMonthlyStatisticsService,
} from './hotel-monthly-statistics.service';

const DEFAULT_HOTEL_TZ = 'Asia/Ho_Chi_Minh';

export interface StaffBasicIdentity {
  staffUserId: string;
  fullName: string;
  email: string;
  phone: string | null;
  staffRole: string;
  staffStatus: string;
}

export interface StaffConsultationLogItem {
  bookingId: string;
  bookingCode: string;
  ticketCodes: string[];
  consultantStaffId: string;
  consultantStaffName: string;
  consultedAt: string;
  consultedLocalDate: string;
  customerName: string;
  customerPhone: string | null;
  roomSummary: string;
  bookingStatus: string;
  estimatedTotalVnd: number;
  checkInAt: string;
  checkOutAt: string;
  wasHandedOverForStay: boolean;
  inStayServedByStaffIds: string[];
  inStayServedByStaffNames: string[];
}

export interface StaffInStayServingLogItem {
  bookingId: string;
  bookingCode: string;
  ticketCodes: string[];
  allocatedRoomNumbers: string[];
  servingStaffId: string;
  servingStaffName: string;
  servedAt: string;
  servedLocalDate: string;
  customerName: string;
  roomSummary: string;
  bookingStatus: string;
  estimatedTotalVnd: number;
  performedActions: string[];
  performedActionsCount: number;
  initialConsultantStaffId: string | null;
  initialConsultantStaffName: string | null;
  isHandoverFromAnotherConsultant: boolean;
}

export interface StaffDailyEnergyPoint {
  date: string;
  dayOfMonth: number;
  dayLabel: string;
  consultationOrdersCount: number;
  inStayServedOrdersCount: number;
  totalDailyCases: number;
}

export interface PersonalSingleMonthPerformanceStats {
  month: number;
  year: number;
  periodLabel: string;
  monthStartDate: string;
  monthEndInclusiveDate: string;
  daysInMonth: number;
  consultationOrdersCount: number;
  inStayServedOrdersCount: number;
  totalCombinedCasesCount: number;
  totalInStayActionsCount: number;
  handoverAssistedOrdersCount: number;
  activeWorkingDaysCount: number;
  energyScore: number;
  energyLevelLabel: string;
  dailyTimeline: StaffDailyEnergyPoint[];
  consultationLogs: StaffConsultationLogItem[];
  inStayServingLogs: StaffInStayServingLogItem[];
}

export interface PersonalStaffPerformanceResponse {
  staff: StaffBasicIdentity;
  hotels: Array<{
    id: string;
    name: string;
    staffRole: string;
  }>;
  selectedHotel: {
    id: string;
    name: string;
    timezone: string;
  } | null;
  evaluatedAt: string;
  comparisonSummary: {
    currentConsultationCount: number;
    previousConsultationCount: number;
    consultationDelta: number;
    currentInStayServingCount: number;
    previousInStayServingCount: number;
    inStayServingDelta: number;
    currentEnergyScore: number;
    previousEnergyScore: number;
  };
  currentMonth: PersonalSingleMonthPerformanceStats;
  previousMonth: PersonalSingleMonthPerformanceStats;
}

export interface TeamStaffRankingRow {
  rank: number;
  staffUserId: string;
  fullName: string;
  email: string;
  phone: string | null;
  staffRole: string;
  staffStatus: string;
  consultationOrdersCount: number;
  inStayServedOrdersCount: number;
  totalCombinedCasesCount: number;
  totalInStayActionsCount: number;
  handoverAssistedOrdersCount: number;
  activeWorkingDaysCount: number;
  workloadSharePercent: number;
  previousMonthConsultationCount: number;
  previousMonthInStayServedCount: number;
  previousMonthCombinedCount: number;
}

export interface TopSevenStaffChartItem {
  rank: number;
  staffUserId: string;
  fullName: string;
  shortName: string;
  staffRole: string;
  casesCount: number;
  otherFlowCasesCount: number;
  previousMonthCasesCount: number;
  percentageOfTopTotal: number;
}

export interface HotelTeamSingleMonthPerformanceStats {
  month: number;
  year: number;
  periodLabel: string;
  monthStartDate: string;
  monthEndInclusiveDate: string;
  totalStaffCount: number;
  activeParticipatingStaffCount: number;
  totalConsultationCasesCount: number;
  totalInStayServingCasesCount: number;
  totalHandoverStayCasesCount: number;
  staffLeaderboard: TeamStaffRankingRow[];
  top7ConsultationStaff: TopSevenStaffChartItem[];
  top7InStayServingStaff: TopSevenStaffChartItem[];
  consultationLogs: StaffConsultationLogItem[];
  inStayServingLogs: StaffInStayServingLogItem[];
}

export interface HotelTeamStaffPerformanceResponse {
  hotel: {
    id: string;
    name: string;
    address: string | null;
    starRating: number;
    timezone: string;
  };
  evaluatedAt: string;
  currentMonth: HotelTeamSingleMonthPerformanceStats;
  previousMonth: HotelTeamSingleMonthPerformanceStats;
}

interface BookingContextMeta {
  bookingId: string;
  bookingCode: string;
  hotelId: string;
  customerName: string;
  customerPhone: string | null;
  bookingStatus: string;
  estimatedTotalVnd: number;
  createdAt: Date;
  checkInAt: Date;
  checkOutAt: Date;
  actualCheckInAt: Date | null;
  actualCheckOutAt: Date | null;
  createdByStaffId: string | null;
  handledBy: string | null;
  checkInConfirmedBy: string | null;
  checkOutConfirmedBy: string | null;
  ticketCodes: string[];
  allocatedRoomNumbers: string[];
  roomSummary: string;
  initialConsultantStaffId: string | null;
}

function getLocalYearMonthInTz(
  at: Date,
  timeZone = DEFAULT_HOTEL_TZ,
): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(at);
  const year = Number(parts.find((p) => p.type === 'year')?.value || at.getFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value || at.getMonth() + 1);
  return { year, month };
}

function computeMonthBoundaries(year: number, month: number) {
  const pad2 = (v: number) => String(v).padStart(2, '0');
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthStartDate = `${year}-${pad2(month)}-01`;
  const monthEndInclusiveDate = `${year}-${pad2(month)}-${pad2(daysInMonth)}`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const monthEndExclusiveDate = `${nextYear}-${pad2(nextMonth)}-01`;

  return {
    month,
    year,
    daysInMonth,
    yearPrefix: `${year}-${pad2(month)}`,
    periodLabel: `Tháng ${pad2(month)}/${year}`,
    monthStartDate,
    monthEndInclusiveDate,
    monthStartAt: new Date(`${monthStartDate}T00:00:00+07:00`),
    monthEndExclusiveAt: new Date(`${monthEndExclusiveDate}T00:00:00+07:00`),
  };
}

function buildShortStaffName(fullName: string, staffId: string): string {
  const clean = String(fullName || '').trim();
  if (!clean) return `NV #${staffId}`;
  const parts = clean.split(/\s+/);
  if (parts.length <= 2) return clean;
  return `${parts[parts.length - 2]} ${parts[parts.length - 1]}`;
}

function computeEnergyEvaluation(params: {
  consultationCount: number;
  inStayCount: number;
  totalActionsCount: number;
  activeDaysCount: number;
}): { energyScore: number; energyLevelLabel: string } {
  const { consultationCount, inStayCount, totalActionsCount, activeDaysCount } = params;
  const totalCases = consultationCount + inStayCount;
  if (totalCases === 0 && totalActionsCount === 0) {
    return { energyScore: 0, energyLevelLabel: 'Chưa phát sinh ca trong kỳ' };
  }
  const raw =
    consultationCount * 8 +
    inStayCount * 10 +
    Math.min(20, totalActionsCount * 2) +
    Math.min(25, activeDaysCount * 3);
  const score = Math.min(100, Math.max(15, Math.round(raw)));
  if (score >= 85) return { energyScore: score, energyLevelLabel: 'Năng lượng bứt phá xuất sắc' };
  if (score >= 65) return { energyScore: score, energyLevelLabel: 'Nhịp độ làm việc tích cực & ổn định' };
  if (score >= 40) return { energyScore: score, energyLevelLabel: 'Đang duy trì nhịp độ phục vụ' };
  return { energyScore: score, energyLevelLabel: 'Khối lượng ca nhẹ trong kỳ' };
}

/**
 * SERVICE ĐỘC LẬP 100% CHO THỐNG KÊ HIỆU SUẤT & NĂNG LƯỢNG LÀM VIỆC CỦA NHÂN VIÊN:
 *
 * 1) Chế độ Cá nhân (`getMyPersonalPerformance`):
 *    - Khóa cứng `staffUserId === actor.id` từ JWT.
 *    - Nhân viên lễ tân chỉ xem được hiệu suất & chi tiết hóa đơn tư vấn / phục vụ của RIÊNG CHÍNH MÌNH
 *      trong Tháng hiện tại và Tháng trước. Mọi nỗ lực truyền `staffUserId` của người khác đều bị chặn 403!
 *
 * 2) Chế độ Quản lý khách sạn & Admin (`getHotelTeamStaffPerformance`):
 *    - Chỉ ADMIN và Chủ / Quản lý khách sạn (`MANAGER`, `QUAN_LY`, `OWNER`, `CHU_KHACH_SAN`) được phép truy cập;
 *      Nhân viên lễ tân bị chặn tuyệt đối 403 Forbidden.
 *    - Sắp xếp toàn bộ nhân viên từ người có số ca cao nhất xuống thấp nhất (người nhiều nhất ưu tiên lên đầu,
 *      người càng ít càng xếp về cuối).
 *    - Xuất kèm dữ liệu chuẩn cho 2 biểu đồ bên dưới:
 *      + Top 7 nhân viên có số ca Hỗ trợ tư vấn đặt phòng nhiều nhất (sắp xếp giảm dần từ lớn về bé).
 *      + Top 7 nhân viên có số ca Phục vụ khách trong kỳ lưu trú nhiều nhất (sắp xếp giảm dần từ lớn về bé).
 *
 * 3) Tách riêng 2 hàm xử lý nghiệp vụ cốt lõi:
 *    - `collectConsultationCasesForHotelInMonth`: Ghi nhận cho đúng nhân viên ban đầu thực hiện hỗ trợ tư vấn đặt phòng
 *      (`created_by_staff_id` -> `booking_assignments` phiên bản 1 ban đầu -> `previousStaffUserId` trước khi bàn giao -> `handled_by`).
 *    - `collectInStayServingCasesForHotelInMonth`: Ghi nhận cho đúng nhân viên thực tế làm thủ tục Check-in, hỗ trợ dịch vụ
 *      trong thời gian lưu trú, Check-out, hoặc nhận hỗ trợ thay ca (`booking_coverage_grants` / `checked_in_by` / `check_in_confirmed_by`
 *      / `booking_presence_events` / `prebooked_bundled_service_fulfillments` / `in_stay_service_invoices` / `service_requests` / `guest_work_tasks`).
 *    => Đảm bảo chuẩn xác kịch bản thực tế: Hóa đơn `VE004` do Nhân viên A tư vấn đặt phòng, nhưng tới ngày Check-in Nhân viên A bị ốm
 *       xin nghỉ nhường Nhân viên B làm Check-in & phục vụ lưu trú -> Ca tư vấn thuộc về Nhân viên A (+1), Ca phục vụ lưu trú thuộc về Nhân viên B (+1)!
 */
@Injectable()
export class StaffPerformanceStatisticsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly accessHelper: HotelMonthlyStatisticsService,
  ) {}

  /**
   * API 1 (DÀNH CHO CÁ NHÂN NHÂN VIÊN TRONG TRANG PROFILE):
   * Chặn tuyệt đối hành vi xem trộm hiệu suất của nhân viên khác.
   */
  async getMyPersonalPerformance(
    actor: { id: string | number; role: string },
    params?: {
      hotelId?: string | number;
      month?: number;
      year?: number;
      staffUserId?: string | number;
    },
    now: Date = new Date(),
  ): Promise<PersonalStaffPerformanceResponse> {
    if (!actor || !actor.id) {
      throw new ForbiddenException('Không xác định được phiên đăng nhập nhân sự.');
    }

    if (actor.role !== 'EMPLOYEE' && actor.role !== 'ADMIN') {
      throw new ForbiddenException(
        'Chỉ tài khoản nhân sự nội bộ mới có hồ sơ thống kê hiệu suất làm việc.',
      );
    }

    const actorId = String(actor.id).trim();
    if (
      params?.staffUserId !== undefined &&
      params?.staffUserId !== null &&
      String(params.staffUserId).trim() !== '' &&
      String(params.staffUserId).trim() !== actorId
    ) {
      throw new ForbiddenException(
        'STAFF_SELF_PERFORMANCE_ONLY: Nhân viên chỉ được phép xem thống kê hiệu suất làm việc của riêng chính mình, nghiêm cấm truy xuất dữ liệu của nhân viên khác.',
      );
    }

    const currentYm = getLocalYearMonthInTz(now, DEFAULT_HOTEL_TZ);
    const targetMonth =
      params?.month !== undefined && params?.month !== null
        ? Number(params.month)
        : currentYm.month;
    const targetYear =
      params?.year !== undefined && params?.year !== null ? Number(params.year) : currentYm.year;

    if (!Number.isInteger(targetMonth) || targetMonth < 1 || targetMonth > 12) {
      throw new BadRequestException('Tháng thống kê không hợp lệ (1–12).');
    }
    if (!Number.isInteger(targetYear) || targetYear < 2000 || targetYear > 2100) {
      throw new BadRequestException('Năm thống kê không hợp lệ.');
    }

    const prevMonth = targetMonth === 1 ? 12 : targetMonth - 1;
    const prevYear = targetMonth === 1 ? targetYear - 1 : targetYear;

    // 1. Nạp thông tin định danh của chính nhân viên đang đăng nhập
    const userRows = (await this.dataSource
      .query(
        `SELECT id, full_name AS fullName, email, phone, role, status
         FROM users
         WHERE id = ?
         LIMIT 1`,
        [actorId],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    const uRow = userRows[0] || {};

    // 2. Nạp danh sách khách sạn mà nhân viên này đang trực thuộc (hoặc toàn bộ khách sạn nếu là ADMIN)
    let assignedHotels: Array<{ id: string; name: string; staffRole: string }> = [];
    if (actor.role === 'ADMIN') {
      const hRows = (await this.dataSource
        .query(
          `SELECT id, name
           FROM hotels
           WHERE deleted_at IS NULL
           ORDER BY id ASC`,
        )
        .catch(() => [])) as Array<Record<string, unknown>>;
      assignedHotels = hRows.map((h) => ({
        id: String(h.id),
        name: String(h.name || `Khách sạn #${h.id}`),
        staffRole: 'ADMIN',
      }));
    } else {
      const hsRows = (await this.dataSource
        .query(
          `SELECT
             h.id AS id,
             h.name AS name,
             hs.staff_role AS staffRole
           FROM hotel_staff hs
           INNER JOIN hotels h ON h.id = hs.hotel_id AND h.deleted_at IS NULL
           WHERE hs.staff_user_id = ?
             AND hs.status = 'ACTIVE'
           ORDER BY hs.assigned_at DESC, h.id ASC`,
          [actorId],
        )
        .catch(() => [])) as Array<Record<string, unknown>>;
      assignedHotels = hsRows.map((h) => ({
        id: String(h.id),
        name: String(h.name || `Khách sạn #${h.id}`),
        staffRole: String(h.staffRole || 'EMPLOYEE'),
      }));
    }

    let selectedHotel: { id: string; name: string; staffRole: string } | null = null;
    const reqHotelId =
      params?.hotelId !== undefined &&
      params?.hotelId !== null &&
      String(params.hotelId).trim() !== ''
        ? String(params.hotelId).trim()
        : '';

    if (reqHotelId) {
      const matched = assignedHotels.find((h) => h.id === reqHotelId);
      if (!matched) {
        throw new ForbiddenException(
          'Bạn không thuộc nhân sự hoạt động tại cơ sở khách sạn này nên không thể truy xuất thống kê.',
        );
      }
      selectedHotel = matched;
    } else if (assignedHotels.length > 0) {
      selectedHotel = assignedHotels[0];
    }

    const staffIdentity: StaffBasicIdentity = {
      staffUserId: actorId,
      fullName: String(uRow.fullName || `Nhân sự #${actorId}`),
      email: String(uRow.email || '—'),
      phone: uRow.phone ? String(uRow.phone) : null,
      staffRole: selectedHotel?.staffRole || String(uRow.role || 'EMPLOYEE'),
      staffStatus: String(uRow.status || 'ACTIVE'),
    };

    if (!selectedHotel) {
      const emptyCurrent = this.buildEmptyPersonalMonthStats(targetYear, targetMonth);
      const emptyPrev = this.buildEmptyPersonalMonthStats(prevYear, prevMonth);
      return {
        staff: staffIdentity,
        hotels: [],
        selectedHotel: null,
        evaluatedAt: now.toISOString(),
        comparisonSummary: {
          currentConsultationCount: 0,
          previousConsultationCount: 0,
          consultationDelta: 0,
          currentInStayServingCount: 0,
          previousInStayServingCount: 0,
          inStayServingDelta: 0,
          currentEnergyScore: 0,
          previousEnergyScore: 0,
        },
        currentMonth: emptyCurrent,
        previousMonth: emptyPrev,
      };
    }

    const staffDirectory = await this.loadHotelStaffDirectory(selectedHotel.id, [staffIdentity]);

    const [currentMonth, previousMonth] = await Promise.all([
      this.computePersonalSingleMonthStats(
        selectedHotel.id,
        actorId,
        staffDirectory,
        targetYear,
        targetMonth,
      ),
      this.computePersonalSingleMonthStats(
        selectedHotel.id,
        actorId,
        staffDirectory,
        prevYear,
        prevMonth,
      ),
    ]);

    return {
      staff: staffIdentity,
      hotels: assignedHotels,
      selectedHotel: {
        id: selectedHotel.id,
        name: selectedHotel.name,
        timezone: DEFAULT_HOTEL_TZ,
      },
      evaluatedAt: now.toISOString(),
      comparisonSummary: {
        currentConsultationCount: currentMonth.consultationOrdersCount,
        previousConsultationCount: previousMonth.consultationOrdersCount,
        consultationDelta:
          currentMonth.consultationOrdersCount - previousMonth.consultationOrdersCount,
        currentInStayServingCount: currentMonth.inStayServedOrdersCount,
        previousInStayServingCount: previousMonth.inStayServedOrdersCount,
        inStayServingDelta:
          currentMonth.inStayServedOrdersCount - previousMonth.inStayServedOrdersCount,
        currentEnergyScore: currentMonth.energyScore,
        previousEnergyScore: previousMonth.energyScore,
      },
      currentMonth,
      previousMonth,
    };
  }

  /**
   * API 2 (CHỈ DÀNH RIÊNG CHO QUẢN LÝ KHÁCH SẠN & ADMIN):
   * Thống kê toàn bộ đội ngũ nhân viên của khách sạn (xếp hạng từ nhiều nhất -> ít nhất,
   * chi tiết từng ca tư vấn & ca phục vụ trong Tháng hiện tại và Tháng trước, cùng 2 danh sách Top 7).
   */
  async getHotelTeamStaffPerformance(
    actor: { id: string | number; role: string },
    params?: {
      hotelId?: string | number;
      month?: number;
      year?: number;
    },
    now: Date = new Date(),
  ): Promise<HotelTeamStaffPerformanceResponse> {
    const targetHotel = await this.resolveTargetHotelForManagerOrAdmin(actor, params?.hotelId);
    const hotelId = String(targetHotel.id);

    const currentYm = getLocalYearMonthInTz(now, DEFAULT_HOTEL_TZ);
    const targetMonth =
      params?.month !== undefined && params?.month !== null
        ? Number(params.month)
        : currentYm.month;
    const targetYear =
      params?.year !== undefined && params?.year !== null ? Number(params.year) : currentYm.year;

    if (!Number.isInteger(targetMonth) || targetMonth < 1 || targetMonth > 12) {
      throw new BadRequestException('Tháng thống kê không hợp lệ (1–12).');
    }
    if (!Number.isInteger(targetYear) || targetYear < 2000 || targetYear > 2100) {
      throw new BadRequestException('Năm thống kê không hợp lệ.');
    }

    const prevMonth = targetMonth === 1 ? 12 : targetMonth - 1;
    const prevYear = targetMonth === 1 ? targetYear - 1 : targetYear;

    const staffDirectory = await this.loadHotelStaffDirectory(hotelId);

    const [currentRaw, previousRaw] = await Promise.all([
      this.computeHotelTeamRawMonth(hotelId, staffDirectory, targetYear, targetMonth),
      this.computeHotelTeamRawMonth(hotelId, staffDirectory, prevYear, prevMonth),
    ]);

    const currentMonth = this.assembleTeamMonthResponse(currentRaw, previousRaw);
    const previousMonth = this.assembleTeamMonthResponse(previousRaw, null);

    return {
      hotel: {
        id: hotelId,
        name: targetHotel.name,
        address: targetHotel.address,
        starRating: targetHotel.starRating,
        timezone: DEFAULT_HOTEL_TZ,
      },
      evaluatedAt: now.toISOString(),
      currentMonth,
      previousMonth,
    };
  }

  private async resolveTargetHotelForManagerOrAdmin(
    actor: { id: string | number; role: string },
    requestedHotelId?: string | number,
  ): Promise<AccessibleStatisticsHotelItem> {
    const accessibleHotels = await this.accessHelper.getAccessibleHotelsForActor(actor);
    const cleanId =
      requestedHotelId !== undefined &&
      requestedHotelId !== null &&
      String(requestedHotelId).trim() !== ''
        ? String(requestedHotelId).trim()
        : '';

    if (cleanId) {
      const matched = accessibleHotels.find((h) => String(h.id) === cleanId);
      if (!matched) {
        if (actor.role === 'ADMIN') {
          throw new NotFoundException(`Không tìm thấy khách sạn #${cleanId}.`);
        }
        throw new ForbiddenException(
          'CROSS_HOTEL_STAFF_PERFORMANCE_FORBIDDEN: Quản lý khách sạn chỉ được xem hiệu suất nhân viên thuộc đúng cơ sở khách sạn mình quản lý.',
        );
      }
      return matched;
    }

    const first = accessibleHotels[0];
    if (!first) {
      throw new NotFoundException('Hiện chưa có khách sạn nào trên hệ thống để thống kê.');
    }
    return first;
  }

  private buildEmptyPersonalMonthStats(
    year: number,
    month: number,
  ): PersonalSingleMonthPerformanceStats {
    const bounds = computeMonthBoundaries(year, month);
    const pad2 = (v: number) => String(v).padStart(2, '0');
    const dailyTimeline: StaffDailyEnergyPoint[] = [];
    for (let d = 1; d <= bounds.daysInMonth; d++) {
      dailyTimeline.push({
        date: `${bounds.yearPrefix}-${pad2(d)}`,
        dayOfMonth: d,
        dayLabel: `${pad2(d)}/${pad2(month)}`,
        consultationOrdersCount: 0,
        inStayServedOrdersCount: 0,
        totalDailyCases: 0,
      });
    }
    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      daysInMonth: bounds.daysInMonth,
      consultationOrdersCount: 0,
      inStayServedOrdersCount: 0,
      totalCombinedCasesCount: 0,
      totalInStayActionsCount: 0,
      handoverAssistedOrdersCount: 0,
      activeWorkingDaysCount: 0,
      energyScore: 0,
      energyLevelLabel: 'Chưa phát sinh ca trong kỳ',
      dailyTimeline,
      consultationLogs: [],
      inStayServingLogs: [],
    };
  }

  private async loadHotelStaffDirectory(
    hotelId: string,
    extraIdentities: StaffBasicIdentity[] = [],
  ): Promise<Map<string, StaffBasicIdentity>> {
    const dir = new Map<string, StaffBasicIdentity>();
    for (const item of extraIdentities) {
      dir.set(String(item.staffUserId), item);
    }

    const rows = (await this.dataSource
      .query(
        `SELECT
           hs.staff_user_id AS staffUserId,
           hs.staff_role AS staffRole,
           hs.status AS staffStatus,
           u.full_name AS fullName,
           u.email AS email,
           u.phone AS phone
         FROM hotel_staff hs
         INNER JOIN users u ON u.id = hs.staff_user_id AND u.deleted_at IS NULL
         WHERE hs.hotel_id = ?
         ORDER BY hs.status = 'ACTIVE' DESC, hs.id ASC`,
        [hotelId],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    for (const r of rows) {
      const sid = String(r.staffUserId || '').trim();
      if (!sid) continue;
      dir.set(sid, {
        staffUserId: sid,
        fullName: String(r.fullName || `Nhân viên #${sid}`),
        email: String(r.email || '—'),
        phone: r.phone ? String(r.phone) : null,
        staffRole: String(r.staffRole || 'EMPLOYEE'),
        staffStatus: String(r.staffStatus || 'ACTIVE'),
      });
    }

    return dir;
  }

  private async ensureMissingStaffNamesLoaded(
    staffIds: Iterable<string>,
    directory: Map<string, StaffBasicIdentity>,
  ): Promise<void> {
    const missing = [...new Set([...staffIds].map((s) => String(s).trim()).filter(Boolean))].filter(
      (id) => !directory.has(id),
    );
    if (missing.length === 0) return;

    const ph = missing.map(() => '?').join(',');
    const rows = (await this.dataSource
      .query(
        `SELECT id, full_name AS fullName, email, phone, role, status
         FROM users
         WHERE id IN (${ph})`,
        missing,
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    for (const r of rows) {
      const sid = String(r.id);
      directory.set(sid, {
        staffUserId: sid,
        fullName: String(r.fullName || `Nhân viên #${sid}`),
        email: String(r.email || '—'),
        phone: r.phone ? String(r.phone) : null,
        staffRole: String(r.role || 'EMPLOYEE'),
        staffStatus: String(r.status || 'ACTIVE'),
      });
    }
  }

  private async computePersonalSingleMonthStats(
    hotelId: string,
    staffUserId: string,
    staffDirectory: Map<string, StaffBasicIdentity>,
    year: number,
    month: number,
  ): Promise<PersonalSingleMonthPerformanceStats> {
    const bounds = computeMonthBoundaries(year, month);
    const pad2 = (v: number) => String(v).padStart(2, '0');

    // Gọi 2 hàm thu thập độc lập hoàn toàn rồi lọc chặt chỉ lấy đúng dữ liệu của chính `staffUserId`
    const [allConsultations, allInStayServings] = await Promise.all([
      this.collectConsultationCasesForHotelInMonth(
        hotelId,
        staffDirectory,
        bounds.monthStartAt,
        bounds.monthEndExclusiveAt,
        bounds.yearPrefix,
      ),
      this.collectInStayServingCasesForHotelInMonth(
        hotelId,
        staffDirectory,
        bounds.monthStartAt,
        bounds.monthEndExclusiveAt,
        bounds.yearPrefix,
      ),
    ]);

    // Liên kết thông tin chéo (nếu đơn mình tư vấn được đồng nghiệp khác phục vụ khi lưu trú) mà chỉ xuất log thuộc về chính mình
    const inStayByBooking = new Map<string, StaffInStayServingLogItem[]>();
    for (const item of allInStayServings) {
      if (!inStayByBooking.has(item.bookingId)) {
        inStayByBooking.set(item.bookingId, []);
      }
      inStayByBooking.get(item.bookingId)!.push(item);
    }

    const myConsultations: StaffConsultationLogItem[] = allConsultations
      .filter((c) => c.consultantStaffId === staffUserId)
      .map((c) => {
        const stayServers = inStayByBooking.get(c.bookingId) || [];
        const otherServers = stayServers.filter((s) => s.servingStaffId !== staffUserId);
        return {
          ...c,
          wasHandedOverForStay:
            otherServers.length > 0 &&
            !stayServers.some((s) => s.servingStaffId === staffUserId),
          inStayServedByStaffIds: stayServers.map((s) => s.servingStaffId),
          inStayServedByStaffNames: stayServers.map((s) => s.servingStaffName),
        };
      })
      .sort((a, b) => new Date(b.consultedAt).getTime() - new Date(a.consultedAt).getTime());

    const myInStayServings: StaffInStayServingLogItem[] = allInStayServings
      .filter((s) => s.servingStaffId === staffUserId)
      .sort((a, b) => new Date(b.servedAt).getTime() - new Date(a.servedAt).getTime());

    const dailyConsult = new Map<string, number>();
    const dailyInStay = new Map<string, number>();
    const activeDates = new Set<string>();

    for (const c of myConsultations) {
      dailyConsult.set(c.consultedLocalDate, (dailyConsult.get(c.consultedLocalDate) || 0) + 1);
      activeDates.add(c.consultedLocalDate);
    }

    let totalInStayActionsCount = 0;
    let handoverAssistedOrdersCount = 0;
    for (const s of myInStayServings) {
      dailyInStay.set(s.servedLocalDate, (dailyInStay.get(s.servedLocalDate) || 0) + 1);
      activeDates.add(s.servedLocalDate);
      totalInStayActionsCount += s.performedActionsCount;
      if (s.isHandoverFromAnotherConsultant) {
        handoverAssistedOrdersCount += 1;
      }
    }

    const dailyTimeline: StaffDailyEnergyPoint[] = [];
    for (let d = 1; d <= bounds.daysInMonth; d++) {
      const dateStr = `${bounds.yearPrefix}-${pad2(d)}`;
      const cCount = dailyConsult.get(dateStr) || 0;
      const sCount = dailyInStay.get(dateStr) || 0;
      dailyTimeline.push({
        date: dateStr,
        dayOfMonth: d,
        dayLabel: `${pad2(d)}/${pad2(month)}`,
        consultationOrdersCount: cCount,
        inStayServedOrdersCount: sCount,
        totalDailyCases: cCount + sCount,
      });
    }

    const { energyScore, energyLevelLabel } = computeEnergyEvaluation({
      consultationCount: myConsultations.length,
      inStayCount: myInStayServings.length,
      totalActionsCount: totalInStayActionsCount,
      activeDaysCount: activeDates.size,
    });

    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      daysInMonth: bounds.daysInMonth,
      consultationOrdersCount: myConsultations.length,
      inStayServedOrdersCount: myInStayServings.length,
      totalCombinedCasesCount: myConsultations.length + myInStayServings.length,
      totalInStayActionsCount,
      handoverAssistedOrdersCount,
      activeWorkingDaysCount: activeDates.size,
      energyScore,
      energyLevelLabel,
      dailyTimeline,
      consultationLogs: myConsultations,
      inStayServingLogs: myInStayServings,
    };
  }

  private async computeHotelTeamRawMonth(
    hotelId: string,
    staffDirectory: Map<string, StaffBasicIdentity>,
    year: number,
    month: number,
  ) {
    const bounds = computeMonthBoundaries(year, month);

    const [consultationsRaw, inStayServings] = await Promise.all([
      this.collectConsultationCasesForHotelInMonth(
        hotelId,
        staffDirectory,
        bounds.monthStartAt,
        bounds.monthEndExclusiveAt,
        bounds.yearPrefix,
      ),
      this.collectInStayServingCasesForHotelInMonth(
        hotelId,
        staffDirectory,
        bounds.monthStartAt,
        bounds.monthEndExclusiveAt,
        bounds.yearPrefix,
      ),
    ]);

    const inStayByBooking = new Map<string, StaffInStayServingLogItem[]>();
    for (const item of inStayServings) {
      if (!inStayByBooking.has(item.bookingId)) {
        inStayByBooking.set(item.bookingId, []);
      }
      inStayByBooking.get(item.bookingId)!.push(item);
    }

    const consultations: StaffConsultationLogItem[] = consultationsRaw
      .map((c) => {
        const stayServers = inStayByBooking.get(c.bookingId) || [];
        const otherServers = stayServers.filter(
          (s) => s.servingStaffId !== c.consultantStaffId,
        );
        return {
          ...c,
          wasHandedOverForStay:
            otherServers.length > 0 &&
            !stayServers.some((s) => s.servingStaffId === c.consultantStaffId),
          inStayServedByStaffIds: stayServers.map((s) => s.servingStaffId),
          inStayServedByStaffNames: stayServers.map((s) => s.servingStaffName),
        };
      })
      .sort((a, b) => new Date(b.consultedAt).getTime() - new Date(a.consultedAt).getTime());

    const sortedInStay = [...inStayServings].sort(
      (a, b) => new Date(b.servedAt).getTime() - new Date(a.servedAt).getTime(),
    );

    return {
      bounds,
      staffDirectory,
      consultations,
      inStayServings: sortedInStay,
    };
  }

  private assembleTeamMonthResponse(
    raw: Awaited<ReturnType<StaffPerformanceStatisticsService['computeHotelTeamRawMonth']>>,
    prevRaw: Awaited<
      ReturnType<StaffPerformanceStatisticsService['computeHotelTeamRawMonth']>
    > | null,
  ): HotelTeamSingleMonthPerformanceStats {
    const { bounds, staffDirectory, consultations, inStayServings } = raw;

    // Tổng hợp tháng trước theo từng nhân viên (nếu có) để đối chiếu tăng trưởng và biểu đồ Top 7
    const prevConsultCountByStaff = new Map<string, number>();
    const prevInStayCountByStaff = new Map<string, number>();
    if (prevRaw) {
      for (const c of prevRaw.consultations) {
        prevConsultCountByStaff.set(
          c.consultantStaffId,
          (prevConsultCountByStaff.get(c.consultantStaffId) || 0) + 1,
        );
      }
      for (const s of prevRaw.inStayServings) {
        prevInStayCountByStaff.set(
          s.servingStaffId,
          (prevInStayCountByStaff.get(s.servingStaffId) || 0) + 1,
        );
      }
    }

    interface StaffAgg {
      identity: StaffBasicIdentity;
      consultationOrdersCount: number;
      inStayServedOrdersCount: number;
      totalInStayActionsCount: number;
      handoverAssistedOrdersCount: number;
      activeDates: Set<string>;
    }

    const aggMap = new Map<string, StaffAgg>();

    // Đưa toàn bộ nhân viên lễ tân / nhân sự vận hành của khách sạn vào danh sách (kể cả người 0 ca để xếp về cuối)
    for (const identity of staffDirectory.values()) {
      aggMap.set(identity.staffUserId, {
        identity,
        consultationOrdersCount: 0,
        inStayServedOrdersCount: 0,
        totalInStayActionsCount: 0,
        handoverAssistedOrdersCount: 0,
        activeDates: new Set<string>(),
      });
    }

    for (const c of consultations) {
      if (!aggMap.has(c.consultantStaffId)) {
        aggMap.set(c.consultantStaffId, {
          identity: {
            staffUserId: c.consultantStaffId,
            fullName: c.consultantStaffName,
            email: '—',
            phone: null,
            staffRole: 'EMPLOYEE',
            staffStatus: 'ACTIVE',
          },
          consultationOrdersCount: 0,
          inStayServedOrdersCount: 0,
          totalInStayActionsCount: 0,
          handoverAssistedOrdersCount: 0,
          activeDates: new Set<string>(),
        });
      }
      const entry = aggMap.get(c.consultantStaffId)!;
      entry.consultationOrdersCount += 1;
      entry.activeDates.add(c.consultedLocalDate);
    }

    let totalHandoverStayCasesCount = 0;
    for (const s of inStayServings) {
      if (!aggMap.has(s.servingStaffId)) {
        aggMap.set(s.servingStaffId, {
          identity: {
            staffUserId: s.servingStaffId,
            fullName: s.servingStaffName,
            email: '—',
            phone: null,
            staffRole: 'EMPLOYEE',
            staffStatus: 'ACTIVE',
          },
          consultationOrdersCount: 0,
          inStayServedOrdersCount: 0,
          totalInStayActionsCount: 0,
          handoverAssistedOrdersCount: 0,
          activeDates: new Set<string>(),
        });
      }
      const entry = aggMap.get(s.servingStaffId)!;
      entry.inStayServedOrdersCount += 1;
      entry.totalInStayActionsCount += s.performedActionsCount;
      entry.activeDates.add(s.servedLocalDate);
      if (s.isHandoverFromAnotherConsultant) {
        entry.handoverAssistedOrdersCount += 1;
        totalHandoverStayCasesCount += 1;
      }
    }

    const totalAllCombinedCases =
      consultations.length + inStayServings.length;

    // Sắp xếp toàn bộ nhân viên: Người nhiều ca nhất ưu tiên lên đầu, người càng ít càng xếp về cuối
    const sortedEntries = [...aggMap.values()].sort((a, b) => {
      const combA = a.consultationOrdersCount + a.inStayServedOrdersCount;
      const combB = b.consultationOrdersCount + b.inStayServedOrdersCount;
      if (combB !== combA) return combB - combA;
      if (b.inStayServedOrdersCount !== a.inStayServedOrdersCount) {
        return b.inStayServedOrdersCount - a.inStayServedOrdersCount;
      }
      if (b.consultationOrdersCount !== a.consultationOrdersCount) {
        return b.consultationOrdersCount - a.consultationOrdersCount;
      }
      return a.identity.fullName.localeCompare(b.identity.fullName, 'vi');
    });

    const staffLeaderboard: TeamStaffRankingRow[] = sortedEntries.map((item, idx) => {
      const sid = item.identity.staffUserId;
      const combined = item.consultationOrdersCount + item.inStayServedOrdersCount;
      const prevC = prevConsultCountByStaff.get(sid) || 0;
      const prevS = prevInStayCountByStaff.get(sid) || 0;
      return {
        rank: idx + 1,
        staffUserId: sid,
        fullName: item.identity.fullName,
        email: item.identity.email,
        phone: item.identity.phone,
        staffRole: item.identity.staffRole,
        staffStatus: item.identity.staffStatus,
        consultationOrdersCount: item.consultationOrdersCount,
        inStayServedOrdersCount: item.inStayServedOrdersCount,
        totalCombinedCasesCount: combined,
        totalInStayActionsCount: item.totalInStayActionsCount,
        handoverAssistedOrdersCount: item.handoverAssistedOrdersCount,
        activeWorkingDaysCount: item.activeDates.size,
        workloadSharePercent:
          totalAllCombinedCases > 0
            ? Number(((combined / totalAllCombinedCases) * 100).toFixed(1))
            : 0,
        previousMonthConsultationCount: prevC,
        previousMonthInStayServedCount: prevS,
        previousMonthCombinedCount: prevC + prevS,
      };
    });

    // BIỂU ĐỒ TOP 7 NHÂN VIÊN HỖ TRỢ TƯ VẤN ĐẶT PHÒNG NHIỀU NHẤT (sắp xếp giảm dần từ lớn về bé, lấy tối đa 7 người)
    const topConsultCandidates = [...aggMap.values()]
      .sort((a, b) => {
        if (b.consultationOrdersCount !== a.consultationOrdersCount) {
          return b.consultationOrdersCount - a.consultationOrdersCount;
        }
        if (b.inStayServedOrdersCount !== a.inStayServedOrdersCount) {
          return b.inStayServedOrdersCount - a.inStayServedOrdersCount;
        }
        return a.identity.fullName.localeCompare(b.identity.fullName, 'vi');
      })
      .slice(0, 7);

    const topConsultSum = topConsultCandidates.reduce(
      (acc, x) => acc + x.consultationOrdersCount,
      0,
    );
    const top7ConsultationStaff: TopSevenStaffChartItem[] = topConsultCandidates.map(
      (x, idx) => ({
        rank: idx + 1,
        staffUserId: x.identity.staffUserId,
        fullName: x.identity.fullName,
        shortName: buildShortStaffName(x.identity.fullName, x.identity.staffUserId),
        staffRole: x.identity.staffRole,
        casesCount: x.consultationOrdersCount,
        otherFlowCasesCount: x.inStayServedOrdersCount,
        previousMonthCasesCount:
          prevConsultCountByStaff.get(x.identity.staffUserId) || 0,
        percentageOfTopTotal:
          topConsultSum > 0
            ? Number(((x.consultationOrdersCount / topConsultSum) * 100).toFixed(1))
            : 0,
      }),
    );

    // BIỂU ĐỒ TOP 7 NHÂN VIÊN PHỤC VỤ LƯU TRÚ NHIỀU NHẤT (độc lập 100%, sắp xếp giảm dần từ lớn về bé, lấy tối đa 7 người)
    const topInStayCandidates = [...aggMap.values()]
      .sort((a, b) => {
        if (b.inStayServedOrdersCount !== a.inStayServedOrdersCount) {
          return b.inStayServedOrdersCount - a.inStayServedOrdersCount;
        }
        if (b.totalInStayActionsCount !== a.totalInStayActionsCount) {
          return b.totalInStayActionsCount - a.totalInStayActionsCount;
        }
        return a.identity.fullName.localeCompare(b.identity.fullName, 'vi');
      })
      .slice(0, 7);

    const topInStaySum = topInStayCandidates.reduce(
      (acc, x) => acc + x.inStayServedOrdersCount,
      0,
    );
    const top7InStayServingStaff: TopSevenStaffChartItem[] = topInStayCandidates.map(
      (x, idx) => ({
        rank: idx + 1,
        staffUserId: x.identity.staffUserId,
        fullName: x.identity.fullName,
        shortName: buildShortStaffName(x.identity.fullName, x.identity.staffUserId),
        staffRole: x.identity.staffRole,
        casesCount: x.inStayServedOrdersCount,
        otherFlowCasesCount: x.consultationOrdersCount,
        previousMonthCasesCount:
          prevInStayCountByStaff.get(x.identity.staffUserId) || 0,
        percentageOfTopTotal:
          topInStaySum > 0
            ? Number(((x.inStayServedOrdersCount / topInStaySum) * 100).toFixed(1))
            : 0,
      }),
    );

    const activeParticipatingStaffCount = staffLeaderboard.filter(
      (r) => r.totalCombinedCasesCount > 0,
    ).length;

    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      totalStaffCount: staffLeaderboard.length,
      activeParticipatingStaffCount,
      totalConsultationCasesCount: consultations.length,
      totalInStayServingCasesCount: inStayServings.length,
      totalHandoverStayCasesCount,
      staffLeaderboard,
      top7ConsultationStaff,
      top7InStayServingStaff,
      consultationLogs: consultations,
      inStayServingLogs: inStayServings,
    };
  }

  /**
   * Nạp metadata hóa đơn (mã đơn, mã vé VE001..VE00N, hạng phòng, người tư vấn ban đầu phiên bản 1)
   * cho danh sách bookingIds chỉ định.
   */
  private async loadBookingsContextMap(
    bookingIds: string[],
  ): Promise<Map<string, BookingContextMeta>> {
    const map = new Map<string, BookingContextMeta>();
    const uniqueIds = [...new Set(bookingIds.map((id) => String(id).trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return map;

    const ph = uniqueIds.map(() => '?').join(',');

    const [bookingRows, roomRows, ticketRows, firstAssignRows, transferEventRows] =
      await Promise.all([
        this.dataSource
          .query(
            `SELECT
               b.id AS bookingId,
               b.booking_code AS bookingCode,
               b.hotel_id AS hotelId,
               COALESCE(u.full_name, b.contact_name, CONCAT('Khách hàng #', b.user_id)) AS customerName,
               COALESCE(b.contact_phone, u.phone) AS customerPhone,
               b.status AS bookingStatus,
               b.estimated_total AS estimatedTotal,
               b.created_at AS createdAt,
               b.check_in_at AS checkInAt,
               b.check_out_at AS checkOutAt,
               b.actual_check_in_at AS actualCheckInAt,
               b.actual_check_out_at AS actualCheckOutAt,
               b.created_by_staff_id AS createdByStaffId,
               b.handled_by AS handledBy,
               b.check_in_confirmed_by AS checkInConfirmedBy,
               b.check_out_confirmed_by AS checkOutConfirmedBy
             FROM bookings b
             LEFT JOIN users u ON u.id = b.user_id
             WHERE b.id IN (${ph})`,
            uniqueIds,
          )
          .catch(() => []) as Promise<Array<Record<string, unknown>>>,

        this.dataSource
          .query(
            `SELECT
               br.booking_id AS bookingId,
               COALESCE(r.name, CONCAT('Hạng phòng #', br.room_id)) AS roomName,
               br.quantity AS quantity
             FROM booking_rooms br
             LEFT JOIN rooms r ON r.id = br.room_id
             WHERE br.booking_id IN (${ph})`,
            uniqueIds,
          )
          .catch(() => []) as Promise<Array<Record<string, unknown>>>,

        this.dataSource
          .query(
            `SELECT
               booking_id AS bookingId,
               ticket_code AS ticketCode,
               allocated_room_number AS allocatedRoomNumber
             FROM booking_order_tickets
             WHERE booking_id IN (${ph})
             ORDER BY ticket_index ASC, id ASC`,
            uniqueIds,
          )
          .catch(() => []) as Promise<Array<Record<string, unknown>>>,

        this.dataSource
          .query(
            `SELECT
               ba.booking_id AS bookingId,
               ba.staff_user_id AS staffUserId,
               ba.assignment_version AS assignmentVersion,
               ba.assigned_at AS assignedAt
             FROM booking_assignments ba
             WHERE ba.booking_id IN (${ph})
               AND ba.staff_user_id IS NOT NULL
             ORDER BY ba.assignment_version ASC, ba.assigned_at ASC, ba.id ASC`,
            uniqueIds,
          )
          .catch(() => []) as Promise<Array<Record<string, unknown>>>,

        this.dataSource
          .query(
            `SELECT
               bce.booking_id AS bookingId,
               bce.old_value AS oldValue
             FROM booking_coverage_events bce
             WHERE bce.booking_id IN (${ph})
               AND bce.event_type = 'PERMANENT_TRANSFER'
             ORDER BY bce.id ASC`,
            uniqueIds,
          )
          .catch(() => []) as Promise<Array<Record<string, unknown>>>,
      ]);

    const roomPartsByBooking = new Map<string, string[]>();
    for (const r of roomRows) {
      const bid = String(r.bookingId);
      if (!roomPartsByBooking.has(bid)) roomPartsByBooking.set(bid, []);
      const qty = Math.max(1, Number(r.quantity || 1));
      roomPartsByBooking.get(bid)!.push(`${String(r.roomName)} (×${qty})`);
    }

    const ticketsByBooking = new Map<string, string[]>();
    const roomNumsByBooking = new Map<string, string[]>();
    for (const t of ticketRows) {
      const bid = String(t.bookingId);
      if (t.ticketCode) {
        if (!ticketsByBooking.has(bid)) ticketsByBooking.set(bid, []);
        ticketsByBooking.get(bid)!.push(String(t.ticketCode));
      }
      if (t.allocatedRoomNumber) {
        if (!roomNumsByBooking.has(bid)) roomNumsByBooking.set(bid, []);
        const num = String(t.allocatedRoomNumber);
        if (!roomNumsByBooking.get(bid)!.includes(num)) {
          roomNumsByBooking.get(bid)!.push(num);
        }
      }
    }

    const earliestAssignedStaffByBooking = new Map<string, string>();
    for (const a of firstAssignRows) {
      const bid = String(a.bookingId);
      if (!earliestAssignedStaffByBooking.has(bid) && a.staffUserId) {
        earliestAssignedStaffByBooking.set(bid, String(a.staffUserId));
      }
    }

    const earliestTransferredFromByBooking = new Map<string, string>();
    for (const ev of transferEventRows) {
      const bid = String(ev.bookingId);
      if (earliestTransferredFromByBooking.has(bid)) continue;
      let parsed: Record<string, unknown> | null = null;
      if (typeof ev.oldValue === 'string') {
        try {
          parsed = JSON.parse(ev.oldValue) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      } else if (ev.oldValue && typeof ev.oldValue === 'object') {
        parsed = ev.oldValue as Record<string, unknown>;
      }
      if (parsed?.previousStaffUserId) {
        earliestTransferredFromByBooking.set(bid, String(parsed.previousStaffUserId));
      }
    }

    for (const b of bookingRows) {
      const bid = String(b.bookingId);
      const createdByStaffId =
        b.createdByStaffId !== null &&
        b.createdByStaffId !== undefined &&
        String(b.createdByStaffId).trim() !== ''
          ? String(b.createdByStaffId).trim()
          : null;
      const handledBy =
        b.handledBy !== null && b.handledBy !== undefined && String(b.handledBy).trim() !== ''
          ? String(b.handledBy).trim()
          : null;

      // Xác định người nhân viên ban đầu thực hiện hỗ trợ tư vấn đặt phòng (bảo toàn ngay cả khi sau đó bàn giao cho người khác phục vụ check-in)
      const initialConsultantStaffId =
        createdByStaffId ||
        earliestAssignedStaffByBooking.get(bid) ||
        earliestTransferredFromByBooking.get(bid) ||
        handledBy ||
        null;

      map.set(bid, {
        bookingId: bid,
        bookingCode: String(b.bookingCode || `BK-${bid}`),
        hotelId: String(b.hotelId),
        customerName: String(b.customerName || 'Khách đặt phòng'),
        customerPhone: b.customerPhone ? String(b.customerPhone) : null,
        bookingStatus: String(b.bookingStatus || 'PENDING').toUpperCase(),
        estimatedTotalVnd: Math.max(0, Math.round(Number(b.estimatedTotal || 0))),
        createdAt: new Date(b.createdAt as string | Date),
        checkInAt: new Date(b.checkInAt as string | Date),
        checkOutAt: new Date(b.checkOutAt as string | Date),
        actualCheckInAt: b.actualCheckInAt ? new Date(b.actualCheckInAt as string | Date) : null,
        actualCheckOutAt: b.actualCheckOutAt
          ? new Date(b.actualCheckOutAt as string | Date)
          : null,
        createdByStaffId,
        handledBy,
        checkInConfirmedBy: b.checkInConfirmedBy ? String(b.checkInConfirmedBy) : null,
        checkOutConfirmedBy: b.checkOutConfirmedBy ? String(b.checkOutConfirmedBy) : null,
        ticketCodes: ticketsByBooking.get(bid) || [],
        allocatedRoomNumbers: roomNumsByBooking.get(bid) || [],
        roomSummary: (roomPartsByBooking.get(bid) || []).join(', ') || 'Phòng tiêu chuẩn',
        initialConsultantStaffId,
      });
    }

    return map;
  }

  /**
   * HÀM ĐỘC LẬP LUỒNG 1:
   * Quét toàn bộ các ca HỖ TRỢ TƯ VẤN ĐẶT PHÒNG trong tháng `[monthStartAt, monthEndExclusiveAt)`.
   * - Gắn công bằng cho đúng nhân viên ban đầu tiếp nhận & tư vấn đơn đặt phòng (`initialConsultantStaffId`),
   *   kể cả khi đến ngày nhận phòng nhân viên đó bị ốm/nghỉ phép và nhường ca phục vụ lưu trú cho đồng nghiệp khác.
   */
  private async collectConsultationCasesForHotelInMonth(
    hotelId: string,
    staffDirectory: Map<string, StaffBasicIdentity>,
    monthStartAt: Date,
    monthEndExclusiveAt: Date,
    yearPrefix: string,
  ): Promise<StaffConsultationLogItem[]> {
    const candidateRows = (await this.dataSource
      .query(
        `SELECT
           b.id AS bookingId,
           b.status AS status,
           b.created_at AS createdAt,
           EXISTS (
             SELECT 1 FROM payment_transactions pt
             WHERE pt.booking_id = b.id
               AND pt.status IN ('PAID', 'PAID_REQUIRES_REVIEW', 'REFUND_PENDING', 'REFUNDED')
           ) AS hasPaidHistory
         FROM bookings b
         WHERE b.hotel_id = ?
           AND b.created_at >= ?
           AND b.created_at < ?
           AND b.status NOT IN ('REJECTED', 'PAYMENT_PENDING', 'PAYMENT_EXPIRED', 'PAYMENT_FAILED', 'PAYMENT_REVIEW', 'CANCELLED')
           AND (
             b.status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CLOSED_NO_SHOW')
             OR (
               b.status = 'PENDING'
               AND EXISTS (
                 SELECT 1 FROM payment_transactions pt2
                 WHERE pt2.booking_id = b.id
                   AND pt2.status IN ('PAID', 'PAID_REQUIRES_REVIEW')
               )
             )
             OR b.created_by_staff_id IS NOT NULL
           )
         ORDER BY b.created_at ASC, b.id ASC`,
        [hotelId, monthStartAt, monthEndExclusiveAt],
      )
      .catch(() => [])) as Array<Record<string, unknown>>;

    const validBookingIds: string[] = [];
    for (const row of candidateRows) {
      const status = String(row.status || '').toUpperCase();
      if (
        status === 'REJECTED' ||
        status === 'CANCELLED' ||
        status === 'PAYMENT_PENDING' ||
        status === 'PAYMENT_EXPIRED' ||
        status === 'PAYMENT_FAILED' ||
        status === 'PAYMENT_REVIEW'
      ) {
        continue;
      }
      const createdAt = new Date(row.createdAt as string | Date);
      if (
        Number.isNaN(createdAt.getTime()) ||
        createdAt.getTime() < monthStartAt.getTime() ||
        createdAt.getTime() >= monthEndExclusiveAt.getTime()
      ) {
        continue;
      }
      const localDate = toLocalHotelDate(createdAt, DEFAULT_HOTEL_TZ);
      if (!localDate.startsWith(yearPrefix)) continue;

      validBookingIds.push(String(row.bookingId));
    }

    if (validBookingIds.length === 0) return [];

    const contextMap = await this.loadBookingsContextMap(validBookingIds);
    const neededStaffIds: string[] = [];
    for (const meta of contextMap.values()) {
      if (meta.initialConsultantStaffId) {
        neededStaffIds.push(meta.initialConsultantStaffId);
      }
    }
    await this.ensureMissingStaffNamesLoaded(neededStaffIds, staffDirectory);

    const seenPairs = new Set<string>();
    const results: StaffConsultationLogItem[] = [];

    for (const bid of validBookingIds) {
      const meta = contextMap.get(bid);
      if (!meta || !meta.initialConsultantStaffId) continue;

      const consultantId = meta.initialConsultantStaffId;
      const dedupKey = `${consultantId}:${bid}`;
      if (seenPairs.has(dedupKey)) continue;
      seenPairs.add(dedupKey);

      const staffInfo = staffDirectory.get(consultantId);
      const localDate = toLocalHotelDate(meta.createdAt, DEFAULT_HOTEL_TZ);

      results.push({
        bookingId: bid,
        bookingCode: meta.bookingCode,
        ticketCodes: meta.ticketCodes,
        consultantStaffId: consultantId,
        consultantStaffName: staffInfo?.fullName || `Nhân viên #${consultantId}`,
        consultedAt: meta.createdAt.toISOString(),
        consultedLocalDate: localDate,
        customerName: meta.customerName,
        customerPhone: meta.customerPhone,
        roomSummary: meta.roomSummary,
        bookingStatus: meta.bookingStatus,
        estimatedTotalVnd: meta.estimatedTotalVnd,
        checkInAt: meta.checkInAt.toISOString(),
        checkOutAt: meta.checkOutAt.toISOString(),
        wasHandedOverForStay: false,
        inStayServedByStaffIds: [],
        inStayServedByStaffNames: [],
      });
    }

    return results;
  }

  /**
   * HÀM ĐỘC LẬP LUỒNG 2:
   * Quét toàn bộ các ca PHỤC VỤ HÓA ĐƠN ĐẶT PHÒNG TRONG KỲ LƯU TRÚ phát sinh trong tháng `[monthStartAt, monthEndExclusiveAt)`.
   * - Ghi nhận cho đúng nhân viên thực tế làm thủ tục Check-in, phục vụ dịch vụ lưu trú, xử lý yêu cầu lưu trú,
   *   Check-out, hoặc nhận ủy quyền hỗ trợ thay ca (`booking_coverage_grants`) khi người tư vấn ban đầu bị ốm/bận việc riêng.
   * - Khử trùng theo `(servingStaffId, bookingId)` trong tháng để mỗi hóa đơn mà nhân viên đó phục vụ trong kỳ lưu trú
   *   được ghi nhận chuẩn `= 1 đơn phục vụ`, đồng thời liệt kê đầy đủ các đầu việc & thời gian đã phục vụ trên hóa đơn đó.
   */
  private async collectInStayServingCasesForHotelInMonth(
    hotelId: string,
    staffDirectory: Map<string, StaffBasicIdentity>,
    monthStartAt: Date,
    monthEndExclusiveAt: Date,
    yearPrefix: string,
  ): Promise<StaffInStayServingLogItem[]> {
    interface RawActionEvidence {
      bookingId: string;
      staffId: string;
      occurredAt: Date;
      actionLabel: string;
    }

    const evidences: RawActionEvidence[] = [];
    const bookingsWithExplicitOperator = new Set<string>();

    const isInMonthWindow = (raw: unknown): Date | null => {
      if (!raw) return null;
      const dt = new Date(raw as string | Date);
      if (
        Number.isNaN(dt.getTime()) ||
        dt.getTime() < monthStartAt.getTime() ||
        dt.getTime() >= monthEndExclusiveAt.getTime()
      ) {
        return null;
      }
      const localDate = toLocalHotelDate(dt, DEFAULT_HOTEL_TZ);
      if (!localDate.startsWith(yearPrefix)) return null;
      return dt;
    };

    const pushEvidence = (
      bookingIdRaw: unknown,
      staffIdRaw: unknown,
      occurredAtRaw: unknown,
      actionLabel: string,
      markExplicit = true,
    ) => {
      const bid = String(bookingIdRaw || '').trim();
      const sid = String(staffIdRaw || '').trim();
      if (!bid || !sid) return;
      const dt = isInMonthWindow(occurredAtRaw);
      if (!dt) return;
      evidences.push({
        bookingId: bid,
        staffId: sid,
        occurredAt: dt,
        actionLabel,
      });
      if (markExplicit) {
        bookingsWithExplicitOperator.add(bid);
      }
    };

    // 1. Truy vấn đồng thời tất cả nguồn bằng chứng phục vụ thực tế trong kỳ lưu trú
    const [
      bookingDirectCheckInOutRows,
      ticketCheckInOutRows,
      presenceRows,
      bundledFulfillmentRows,
      inStayVnpayRows,
      serviceRequestRows,
      guestTaskRows,
      fallbackStayBookingsRows,
    ] = await Promise.all([
      // 1A. Người trực tiếp xác nhận Check-in / Check-out trên bookings
      this.dataSource
        .query(
          `SELECT
             b.id AS bookingId,
             b.check_in_confirmed_by AS checkInConfirmedBy,
             COALESCE(b.actual_check_in_at, b.check_in_at) AS checkInTime,
             b.check_out_confirmed_by AS checkOutConfirmedBy,
             COALESCE(b.actual_check_out_at, b.check_out_at) AS checkOutTime
           FROM bookings b
           WHERE b.hotel_id = ?
             AND b.status NOT IN ('CANCELLED', 'REJECTED', 'PAYMENT_PENDING', 'PAYMENT_EXPIRED', 'PAYMENT_FAILED', 'PAYMENT_REVIEW')
             AND (
               (b.check_in_confirmed_by IS NOT NULL AND COALESCE(b.actual_check_in_at, b.check_in_at) >= ? AND COALESCE(b.actual_check_in_at, b.check_in_at) < ?)
               OR
               (b.check_out_confirmed_by IS NOT NULL AND COALESCE(b.actual_check_out_at, b.check_out_at) >= ? AND COALESCE(b.actual_check_out_at, b.check_out_at) < ?)
             )`,
          [hotelId, monthStartAt, monthEndExclusiveAt, monthStartAt, monthEndExclusiveAt],
        )
        .catch(() => []) as Promise<Array<Record<string, unknown>>>,

      // 1B. Người trực tiếp làm thủ tục Check-in / Check-out từng mã vé VE001..VE00N
      this.dataSource
        .query(
          `SELECT
             t.booking_id AS bookingId,
             t.ticket_code AS ticketCode,
             t.checked_in_by AS checkedInBy,
             t.checked_in_at AS checkedInAt,
             t.checked_out_by AS checkedOutBy,
             t.checked_out_at AS checkedOutAt
           FROM booking_order_tickets t
           INNER JOIN bookings b ON b.id = t.booking_id
           WHERE t.hotel_id = ?
             AND b.status NOT IN ('CANCELLED', 'REJECTED')
             AND t.ticket_status <> 'CANCELLED'
             AND (
               (t.checked_in_by IS NOT NULL AND t.checked_in_at >= ? AND t.checked_in_at < ?)
               OR
               (t.checked_out_by IS NOT NULL AND t.checked_out_at >= ? AND t.checked_out_at < ?)
             )`,
          [hotelId, monthStartAt, monthEndExclusiveAt, monthStartAt, monthEndExclusiveAt],
        )
        .catch(() => []) as Promise<Array<Record<string, unknown>>>,

      // 1C. Sự kiện hiện diện lưu trú (ARRIVAL_CONFIRMED, LATE_CHECK_IN_RECOVERED, DEPARTURE_CONFIRMED)
      this.dataSource
        .query(
          `SELECT
             pe.booking_id AS bookingId,
             pe.actor_id AS actorId,
             pe.event_type AS eventType,
             pe.occurred_at AS occurredAt
           FROM booking_presence_events pe
           INNER JOIN bookings b ON b.id = pe.booking_id
           WHERE pe.hotel_id = ?
             AND pe.actor_type = 'USER'
             AND pe.actor_id IS NOT NULL
             AND pe.event_type IN ('ARRIVAL_CONFIRMED', 'LATE_CHECK_IN_RECOVERED', 'DEPARTURE_CONFIRMED')
             AND pe.occurred_at >= ?
             AND pe.occurred_at < ?
             AND b.status NOT IN ('CANCELLED', 'REJECTED')`,
          [hotelId, monthStartAt, monthEndExclusiveAt],
        )
        .catch(() => []) as Promise<Array<Record<string, unknown>>>,

      // 1D. Lễ tân xác nhận phục vụ dịch vụ mua kèm khi khách đang lưu trú
      this.dataSource
        .query(
          `SELECT
             pbsf.booking_id AS bookingId,
             pbsf.confirmed_by AS confirmedBy,
             pbsf.service_name AS serviceName,
             pbsf.confirmed_at AS confirmedAt
           FROM prebooked_bundled_service_fulfillments pbsf
           INNER JOIN bookings b ON b.id = pbsf.booking_id
           WHERE pbsf.hotel_id = ?
             AND pbsf.confirmed_by IS NOT NULL
             AND pbsf.confirmed_at >= ?
             AND pbsf.confirmed_at < ?
             AND b.status NOT IN ('CANCELLED', 'REJECTED')`,
          [hotelId, monthStartAt, monthEndExclusiveAt],
        )
        .catch(() => []) as Promise<Array<Record<string, unknown>>>,

      // 1E. Lễ tân xác nhận phục vụ hóa đơn dịch vụ phát sinh trong kỳ lưu trú (VNPay in-stay)
      this.dataSource
        .query(
          `SELECT
             isi.booking_id AS bookingId,
             isi.confirmed_by AS confirmedBy,
             isi.invoice_code AS invoiceCode,
             isi.confirmed_at AS confirmedAt
           FROM in_stay_service_invoices isi
           INNER JOIN bookings b ON b.id = isi.booking_id
           WHERE isi.hotel_id = ?
             AND isi.confirmed_by IS NOT NULL
             AND isi.order_status <> 'CANCELLED'
             AND isi.confirmed_at >= ?
             AND isi.confirmed_at < ?
             AND b.status NOT IN ('CANCELLED', 'REJECTED')`,
          [hotelId, monthStartAt, monthEndExclusiveAt],
        )
        .catch(() => []) as Promise<Array<Record<string, unknown>>>,

      // 1F. Yêu cầu phục vụ dịch vụ lưu trú (service_requests)
      this.dataSource
        .query(
          `SELECT
             sr.booking_id AS bookingId,
             sr.assigned_to AS assignedTo,
             sr.service_name AS serviceName,
             COALESCE(sr.completed_at, sr.confirmed_at, sr.started_at, sr.accepted_at, sr.created_at) AS actionAt
           FROM service_requests sr
           INNER JOIN bookings b ON b.id = sr.booking_id
           WHERE b.hotel_id = ?
             AND sr.assigned_to IS NOT NULL
             AND sr.status IN ('ACCEPTED', 'ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'CONFIRMED')
             AND COALESCE(sr.completed_at, sr.confirmed_at, sr.started_at, sr.accepted_at, sr.created_at) >= ?
             AND COALESCE(sr.completed_at, sr.confirmed_at, sr.started_at, sr.accepted_at, sr.created_at) < ?
             AND b.status NOT IN ('CANCELLED', 'REJECTED')`,
          [hotelId, monthStartAt, monthEndExclusiveAt],
        )
        .catch(() => []) as Promise<Array<Record<string, unknown>>>,

      // 1G. Tác vụ phục vụ khách lưu trú trong guest_work_tasks (CHECK_IN, SERVICE_REQUEST, SERVICE_RESPONSE, COMPLAINT_HANDLE, CHECK_OUT)
      this.dataSource
        .query(
          `SELECT
             gwt.booking_id AS bookingId,
             COALESCE(gwt.active_executor_id, gwt.assigned_staff_id) AS executorId,
             gwt.type AS taskType,
             COALESCE(gwt.completed_at, gwt.verified_at, gwt.started_at, gwt.updated_at, gwt.created_at) AS taskAt
           FROM guest_work_tasks gwt
           INNER JOIN bookings b ON b.id = gwt.booking_id
           WHERE gwt.hotel_id = ?
             AND gwt.type IN ('CHECK_IN', 'CHECK_OUT', 'SERVICE_REQUEST', 'SERVICE_RESPONSE', 'COMPLAINT_HANDLE')
             AND gwt.status IN ('ACCEPTED', 'IN_PROGRESS', 'COMPLETED', 'VERIFIED')
             AND COALESCE(gwt.active_executor_id, gwt.assigned_staff_id) IS NOT NULL
             AND COALESCE(gwt.completed_at, gwt.verified_at, gwt.started_at, gwt.updated_at, gwt.created_at) >= ?
             AND COALESCE(gwt.completed_at, gwt.verified_at, gwt.started_at, gwt.updated_at, gwt.created_at) < ?
             AND b.status NOT IN ('CANCELLED', 'REJECTED')`,
          [hotelId, monthStartAt, monthEndExclusiveAt],
        )
        .catch(() => []) as Promise<Array<Record<string, unknown>>>,

      // 1H. Các đơn đã thực sự bước vào kỳ lưu trú (CHECKED_IN / COMPLETED / có actual_check_in_at) để đối chiếu coverage grant hoặc fallback
      this.dataSource
        .query(
          `SELECT
             b.id AS bookingId,
             b.handled_by AS handledBy,
             bas.current_staff_id AS currentAssignedStaffId,
             COALESCE(b.actual_check_in_at, b.check_in_at) AS effectiveCheckInAt,
             COALESCE(b.actual_check_out_at, b.check_out_at) AS effectiveCheckOutAt,
             (
               SELECT bcg.delegate_staff_id
               FROM booking_coverage_grants bcg
               WHERE bcg.booking_id = b.id
                 AND bcg.status IN ('ACTIVE', 'EXPIRED')
                 AND bcg.delegate_staff_id IS NOT NULL
                 AND bcg.start_at <= COALESCE(b.actual_check_out_at, b.check_out_at)
                 AND bcg.end_at >= COALESCE(b.actual_check_in_at, b.check_in_at)
               ORDER BY bcg.id DESC
               LIMIT 1
             ) AS coverageDelegateStaffId
           FROM bookings b
           LEFT JOIN booking_assignment_state bas ON bas.booking_id = b.id
           WHERE b.hotel_id = ?
             AND (b.status IN ('CHECKED_IN', 'COMPLETED') OR b.actual_check_in_at IS NOT NULL)
             AND b.status NOT IN ('CANCELLED', 'REJECTED')
             AND COALESCE(b.actual_check_in_at, b.check_in_at) >= ?
             AND COALESCE(b.actual_check_in_at, b.check_in_at) < ?`,
          [hotelId, monthStartAt, monthEndExclusiveAt],
        )
        .catch(() => []) as Promise<Array<Record<string, unknown>>>,
    ]);

    for (const r of bookingDirectCheckInOutRows) {
      if (r.checkInConfirmedBy) {
        pushEvidence(r.bookingId, r.checkInConfirmedBy, r.checkInTime, 'Thủ tục Check-in nhận phòng');
      }
      if (r.checkOutConfirmedBy) {
        pushEvidence(
          r.bookingId,
          r.checkOutConfirmedBy,
          r.checkOutTime,
          'Thủ tục Check-out trả phòng',
        );
      }
    }

    for (const r of ticketCheckInOutRows) {
      const tkLabel = r.ticketCode ? ` (${String(r.ticketCode)})` : '';
      if (r.checkedInBy) {
        pushEvidence(r.bookingId, r.checkedInBy, r.checkedInAt, `Check-in vé${tkLabel}`);
      }
      if (r.checkedOutBy) {
        pushEvidence(r.bookingId, r.checkedOutBy, r.checkedOutAt, `Check-out vé${tkLabel}`);
      }
    }

    for (const r of presenceRows) {
      const evType = String(r.eventType || '').toUpperCase();
      const label =
        evType === 'DEPARTURE_CONFIRMED'
          ? 'Xác nhận trả phòng (Check-out)'
          : evType === 'LATE_CHECK_IN_RECOVERED'
            ? 'Hỗ trợ Check-in muộn'
            : 'Xác nhận nhận phòng (Check-in)';
      pushEvidence(r.bookingId, r.actorId, r.occurredAt, label);
    }

    for (const r of bundledFulfillmentRows) {
      const svc = r.serviceName ? `: ${String(r.serviceName)}` : '';
      pushEvidence(
        r.bookingId,
        r.confirmedBy,
        r.confirmedAt,
        `Phục vụ dịch vụ đi kèm${svc}`,
      );
    }

    for (const r of inStayVnpayRows) {
      pushEvidence(
        r.bookingId,
        r.confirmedBy,
        r.confirmedAt,
        `Phục vụ hóa đơn dịch vụ lưu trú${r.invoiceCode ? ` #${String(r.invoiceCode)}` : ''}`,
      );
    }

    for (const r of serviceRequestRows) {
      pushEvidence(
        r.bookingId,
        r.assignedTo,
        r.actionAt,
        `Phục vụ yêu cầu dịch vụ${r.serviceName ? `: ${String(r.serviceName)}` : ''}`,
      );
    }

    for (const r of guestTaskRows) {
      const tType = String(r.taskType || '').toUpperCase();
      const label =
        tType === 'CHECK_IN'
          ? 'Thực hiện quy trình Check-in'
          : tType === 'CHECK_OUT'
            ? 'Thực hiện quy trình Check-out'
            : tType === 'COMPLAINT_HANDLE'
              ? 'Xử lý hỗ trợ phản ánh lưu trú'
              : 'Thực hiện nhiệm vụ phục vụ khách lưu trú';
      pushEvidence(r.bookingId, r.executorId, r.taskAt, label);
    }

    // Fallback thông minh cho đơn đã vào lưu trú nhưng chưa ghi log thao tác lẻ:
    // Ưu tiên người nhận hỗ trợ thay ca (coverageDelegateStaffId) khi nhân viên chính nghỉ ốm, sau đó tới người phụ trách hiện tại
    for (const r of fallbackStayBookingsRows) {
      const bid = String(r.bookingId || '').trim();
      if (!bid || bookingsWithExplicitOperator.has(bid)) continue;

      if (r.coverageDelegateStaffId) {
        pushEvidence(
          bid,
          r.coverageDelegateStaffId,
          r.effectiveCheckInAt,
          'Nhận hỗ trợ phục vụ lưu trú thay ca đồng nghiệp',
          false,
        );
      } else {
        const activeHandler = r.currentAssignedStaffId || r.handledBy;
        if (activeHandler) {
          pushEvidence(
            bid,
            activeHandler,
            r.effectiveCheckInAt,
            'Phụ trách phục vụ khách trong kỳ lưu trú',
            false,
          );
        }
      }
    }

    if (evidences.length === 0) return [];

    // Gom nhóm khử trùng theo `(servingStaffId, bookingId)`
    const grouped = new Map<
      string,
      {
        bookingId: string;
        staffId: string;
        earliestServedAt: Date;
        actions: Set<string>;
        rawActionsCount: number;
      }
    >();

    const allBookingIds = new Set<string>();
    const allStaffIds = new Set<string>();

    for (const ev of evidences) {
      allBookingIds.add(ev.bookingId);
      allStaffIds.add(ev.staffId);
      const key = `${ev.staffId}:${ev.bookingId}`;
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = {
          bookingId: ev.bookingId,
          staffId: ev.staffId,
          earliestServedAt: ev.occurredAt,
          actions: new Set<string>(),
          rawActionsCount: 0,
        };
        grouped.set(key, bucket);
      }
      if (ev.occurredAt.getTime() < bucket.earliestServedAt.getTime()) {
        bucket.earliestServedAt = ev.occurredAt;
      }
      bucket.actions.add(ev.actionLabel);
      bucket.rawActionsCount += 1;
    }

    const contextMap = await this.loadBookingsContextMap([...allBookingIds]);
    for (const meta of contextMap.values()) {
      if (meta.initialConsultantStaffId) {
        allStaffIds.add(meta.initialConsultantStaffId);
      }
    }
    await this.ensureMissingStaffNamesLoaded(allStaffIds, staffDirectory);

    const results: StaffInStayServingLogItem[] = [];
    for (const bucket of grouped.values()) {
      const meta = contextMap.get(bucket.bookingId);
      if (!meta) continue;
      if (meta.bookingStatus === 'CANCELLED' || meta.bookingStatus === 'REJECTED') {
        continue;
      }

      const servingStaff = staffDirectory.get(bucket.staffId);
      const initialConsultantId = meta.initialConsultantStaffId;
      const initialConsultantName = initialConsultantId
        ? staffDirectory.get(initialConsultantId)?.fullName ||
          `Nhân viên #${initialConsultantId}`
        : null;

      const isHandoverFromAnotherConsultant = Boolean(
        initialConsultantId && initialConsultantId !== bucket.staffId,
      );

      results.push({
        bookingId: bucket.bookingId,
        bookingCode: meta.bookingCode,
        ticketCodes: meta.ticketCodes,
        allocatedRoomNumbers: meta.allocatedRoomNumbers,
        servingStaffId: bucket.staffId,
        servingStaffName: servingStaff?.fullName || `Nhân viên #${bucket.staffId}`,
        servedAt: bucket.earliestServedAt.toISOString(),
        servedLocalDate: toLocalHotelDate(bucket.earliestServedAt, DEFAULT_HOTEL_TZ),
        customerName: meta.customerName,
        roomSummary: meta.roomSummary,
        bookingStatus: meta.bookingStatus,
        estimatedTotalVnd: meta.estimatedTotalVnd,
        performedActions: [...bucket.actions],
        performedActionsCount: bucket.rawActionsCount,
        initialConsultantStaffId: initialConsultantId,
        initialConsultantStaffName: initialConsultantName,
        isHandoverFromAnotherConsultant,
      });
    }

    return results;
  }
}
