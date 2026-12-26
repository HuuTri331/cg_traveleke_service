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
import {
  STAFF_SCORE_CRITERIA,
  StaffScoreCredit,
  StaffScoreCriterion,
  StaffScoreSummary,
  summarizeStaffCredits,
} from '../staff-scoring/staff-score.constants';
import { StaffScoreService } from '../staff-scoring/staff-score.service';

const DEFAULT_HOTEL_TZ = 'Asia/Ho_Chi_Minh';

export interface StaffBasicIdentity {
  staffUserId: string;
  fullName: string;
  email: string;
  phone: string | null;
  staffRole: string;
  staffStatus: string;
}

/** Một ca được chấm điểm, kèm thông tin đơn để đối chiếu. */
export interface StaffScoreCaseLog {
  criterion: StaffScoreCriterion;
  points: number;
  staffUserId: string;
  staffName: string;
  occurredAt: string;
  localDate: string;
  actions: string[];
  bookingId: string;
  bookingCode: string;
  bookingStatus: string;
  ticketCodes: string[];
  allocatedRoomNumbers: string[];
  customerName: string;
  roomSummary: string;
  estimatedTotalVnd: number;
  initialConsultantStaffId: string | null;
  initialConsultantStaffName: string | null;
  /** Người làm khác với người tư vấn ban đầu của đơn. */
  isSubstitute: boolean;
}

export interface StaffDailyScorePoint {
  date: string;
  dayOfMonth: number;
  dayLabel: string;
  casesByCriterion: Record<StaffScoreCriterion, number>;
  totalPoints: number;
}

interface MonthPeriodInfo {
  month: number;
  year: number;
  periodLabel: string;
  monthStartDate: string;
  monthEndInclusiveDate: string;
}

export interface PersonalSingleMonthPerformanceStats extends MonthPeriodInfo {
  daysInMonth: number;
  score: StaffScoreSummary;
  dailyTimeline: StaffDailyScorePoint[];
  caseLogs: StaffScoreCaseLog[];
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
  currentMonth: PersonalSingleMonthPerformanceStats;
  previousMonth: PersonalSingleMonthPerformanceStats;
}

export interface TeamStaffRankingRow extends StaffBasicIdentity {
  rank: number;
  score: StaffScoreSummary;
  pointsSharePercent: number;
  previousMonthTotalPoints: number;
}

export interface TopSevenStaffChartItem {
  rank: number;
  staffUserId: string;
  fullName: string;
  shortName: string;
  staffRole: string;
  casesCount: number;
  previousMonthCasesCount: number;
}

export interface HotelTeamSingleMonthPerformanceStats extends MonthPeriodInfo {
  totalStaffCount: number;
  activeParticipatingStaffCount: number;
  score: StaffScoreSummary;
  staffLeaderboard: TeamStaffRankingRow[];
  topStaffByCriterion: Record<StaffScoreCriterion, TopSevenStaffChartItem[]>;
  caseLogs: StaffScoreCaseLog[];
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
  bookingCode: string;
  bookingStatus: string;
  customerName: string;
  estimatedTotalVnd: number;
  ticketCodes: string[];
  allocatedRoomNumbers: string[];
  roomSummary: string;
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

function countCasesByCriterion(
  items: ReadonlyArray<{ criterion: StaffScoreCriterion }>,
): Record<StaffScoreCriterion, number> {
  const counts = Object.fromEntries(STAFF_SCORE_CRITERIA.map((c) => [c, 0])) as Record<
    StaffScoreCriterion,
    number
  >;
  for (const item of items) counts[item.criterion] += 1;
  return counts;
}

/**
 * Thống kê hiệu suất lễ tân theo 4 tiêu chí (điểm do StaffScoreService chấm).
 *  - getMyPersonalPerformance: nhân viên chỉ xem được số liệu của chính mình.
 *  - getHotelTeamStaffPerformance: quản lý khách sạn / Admin xem toàn đội, xếp hạng theo tổng điểm.
 */
@Injectable()
export class StaffPerformanceStatisticsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly accessHelper: HotelMonthlyStatisticsService,
    private readonly staffScoreService: StaffScoreService,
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
      return {
        staff: staffIdentity,
        hotels: [],
        selectedHotel: null,
        evaluatedAt: now.toISOString(),
        currentMonth: this.buildPersonalMonthStats(targetYear, targetMonth, []),
        previousMonth: this.buildPersonalMonthStats(prevYear, prevMonth, []),
      };
    }

    const hotelId = selectedHotel.id;
    const staffDirectory = await this.loadHotelStaffDirectory(hotelId, [staffIdentity]);
    const loadMyMonth = async (year: number, month: number) => {
      const { monthStartAt, monthEndExclusiveAt } = computeMonthBoundaries(year, month);
      const credits = await this.staffScoreService.getHotelCredits(
        hotelId,
        monthStartAt,
        monthEndExclusiveAt,
      );
      const myLogs = await this.buildCaseLogs(
        credits.filter((c) => c.staffId === actorId),
        staffDirectory,
      );
      return this.buildPersonalMonthStats(year, month, myLogs);
    };
    const [currentMonth, previousMonth] = await Promise.all([
      loadMyMonth(targetYear, targetMonth),
      loadMyMonth(prevYear, prevMonth),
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
      currentMonth,
      previousMonth,
    };
  }

  /**
   * API 2 (CHỈ DÀNH RIÊNG CHO QUẢN LÝ KHÁCH SẠN & ADMIN):
   * Xếp hạng toàn đội theo tổng điểm, kèm chi tiết từng ca và Top 7 của mỗi tiêu chí.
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
    const rosterIds = new Set(staffDirectory.keys());

    const loadTeamLogs = async (year: number, month: number) => {
      const { monthStartAt, monthEndExclusiveAt } = computeMonthBoundaries(year, month);
      return this.buildCaseLogs(
        await this.staffScoreService.getHotelCredits(hotelId, monthStartAt, monthEndExclusiveAt),
        staffDirectory,
      );
    };
    const [currentLogs, previousLogs] = await Promise.all([
      loadTeamLogs(targetYear, targetMonth),
      loadTeamLogs(prevYear, prevMonth),
    ]);

    const currentMonth = this.buildTeamMonthStats(
      targetYear,
      targetMonth,
      staffDirectory,
      rosterIds,
      currentLogs,
      previousLogs,
    );
    const previousMonth = this.buildTeamMonthStats(
      prevYear,
      prevMonth,
      staffDirectory,
      rosterIds,
      previousLogs,
      [],
    );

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

  private buildPersonalMonthStats(
    year: number,
    month: number,
    caseLogs: StaffScoreCaseLog[],
  ): PersonalSingleMonthPerformanceStats {
    const bounds = computeMonthBoundaries(year, month);
    const pad2 = (v: number) => String(v).padStart(2, '0');
    const dailyTimeline = Array.from({ length: bounds.daysInMonth }, (_, idx) => {
      const day = idx + 1;
      const date = `${bounds.yearPrefix}-${pad2(day)}`;
      const logsOfDay = caseLogs.filter((log) => log.localDate === date);
      return {
        date,
        dayOfMonth: day,
        dayLabel: `${pad2(day)}/${pad2(month)}`,
        casesByCriterion: countCasesByCriterion(logsOfDay),
        totalPoints: logsOfDay.reduce((sum, log) => sum + log.points, 0),
      };
    });
    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      daysInMonth: bounds.daysInMonth,
      score: summarizeStaffCredits(caseLogs),
      dailyTimeline,
      caseLogs,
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

  /** Ghép lượt ghi công với thông tin đơn đặt phòng, mới nhất xếp trước. */
  private async buildCaseLogs(
    credits: StaffScoreCredit[],
    staffDirectory: Map<string, StaffBasicIdentity>,
  ): Promise<StaffScoreCaseLog[]> {
    if (credits.length === 0) return [];
    const bookingIds = [...new Set(credits.map((c) => c.bookingId))];
    const [contexts, consultants] = await Promise.all([
      this.loadBookingsContextMap(bookingIds),
      this.staffScoreService.resolveInitialConsultants(bookingIds),
    ]);
    await this.ensureMissingStaffNamesLoaded(
      [...credits.map((c) => c.staffId), ...consultants.values()],
      staffDirectory,
    );
    const nameOf = (staffId: string) =>
      staffDirectory.get(staffId)?.fullName || `Nhân viên #${staffId}`;

    return credits
      .map((credit) => {
        const booking = contexts.get(credit.bookingId);
        const consultantId = consultants.get(credit.bookingId) || null;
        return {
          criterion: credit.criterion,
          points: credit.points,
          staffUserId: credit.staffId,
          staffName: nameOf(credit.staffId),
          occurredAt: credit.occurredAt.toISOString(),
          localDate: toLocalHotelDate(credit.occurredAt, DEFAULT_HOTEL_TZ),
          actions: credit.actions,
          bookingId: credit.bookingId,
          bookingCode: booking?.bookingCode || `BK-${credit.bookingId}`,
          bookingStatus: booking?.bookingStatus || '',
          ticketCodes: booking?.ticketCodes || [],
          allocatedRoomNumbers: booking?.allocatedRoomNumbers || [],
          customerName: booking?.customerName || 'Khách đặt phòng',
          roomSummary: booking?.roomSummary || '',
          estimatedTotalVnd: booking?.estimatedTotalVnd || 0,
          initialConsultantStaffId: consultantId,
          initialConsultantStaffName: consultantId ? nameOf(consultantId) : null,
          isSubstitute: Boolean(consultantId && consultantId !== credit.staffId),
        };
      })
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  }

  private buildTeamMonthStats(
    year: number,
    month: number,
    staffDirectory: Map<string, StaffBasicIdentity>,
    rosterIds: ReadonlySet<string>,
    caseLogs: StaffScoreCaseLog[],
    previousLogs: StaffScoreCaseLog[],
  ): HotelTeamSingleMonthPerformanceStats {
    const bounds = computeMonthBoundaries(year, month);
    const teamScore = summarizeStaffCredits(caseLogs);

    // Người chưa có ca nào vẫn nằm trong bảng, xếp cuối với 0 điểm.
    // Tài khoản ngoài biên chế chỉ xuất hiện khi thực sự có ca trong tháng này.
    const workedIds = new Set(caseLogs.map((log) => log.staffUserId));
    const members = [...staffDirectory.values()]
      .filter((s) => rosterIds.has(s.staffUserId) || workedIds.has(s.staffUserId))
      .map((identity) => {
        const byStaff = (logs: StaffScoreCaseLog[]) =>
          logs.filter((log) => log.staffUserId === identity.staffUserId);
        return {
          identity,
          score: summarizeStaffCredits(byStaff(caseLogs)),
          cases: countCasesByCriterion(byStaff(caseLogs)),
          previousScore: summarizeStaffCredits(byStaff(previousLogs)),
          previousCases: countCasesByCriterion(byStaff(previousLogs)),
        };
      });
    const byName = (a: (typeof members)[number], b: (typeof members)[number]) =>
      a.identity.fullName.localeCompare(b.identity.fullName, 'vi');

    const staffLeaderboard: TeamStaffRankingRow[] = [...members]
      .sort(
        (a, b) =>
          b.score.totalPoints - a.score.totalPoints ||
          b.score.totalCases - a.score.totalCases ||
          byName(a, b),
      )
      .map((m, idx) => ({
        ...m.identity,
        rank: idx + 1,
        score: m.score,
        pointsSharePercent:
          teamScore.totalPoints > 0
            ? Number(((m.score.totalPoints / teamScore.totalPoints) * 100).toFixed(1))
            : 0,
        previousMonthTotalPoints: m.previousScore.totalPoints,
      }));

    const topStaffByCriterion = Object.fromEntries(
      STAFF_SCORE_CRITERIA.map((criterion) => [
        criterion,
        [...members]
          .sort((a, b) => b.cases[criterion] - a.cases[criterion] || byName(a, b))
          .slice(0, 7)
          .map((m, idx) => ({
            rank: idx + 1,
            staffUserId: m.identity.staffUserId,
            fullName: m.identity.fullName,
            shortName: buildShortStaffName(m.identity.fullName, m.identity.staffUserId),
            staffRole: m.identity.staffRole,
            casesCount: m.cases[criterion],
            previousMonthCasesCount: m.previousCases[criterion],
          })),
      ]),
    ) as Record<StaffScoreCriterion, TopSevenStaffChartItem[]>;

    return {
      month: bounds.month,
      year: bounds.year,
      periodLabel: bounds.periodLabel,
      monthStartDate: bounds.monthStartDate,
      monthEndInclusiveDate: bounds.monthEndInclusiveDate,
      totalStaffCount: staffLeaderboard.length,
      activeParticipatingStaffCount: members.filter((m) => m.score.totalCases > 0).length,
      score: teamScore,
      staffLeaderboard,
      topStaffByCriterion,
      caseLogs,
    };
  }

  /** Thông tin đơn dùng để hiển thị nhật ký: mã đơn, khách, hạng phòng, mã vé và số phòng. */
  private async loadBookingsContextMap(
    bookingIds: string[],
  ): Promise<Map<string, BookingContextMeta>> {
    const map = new Map<string, BookingContextMeta>();
    if (bookingIds.length === 0) return map;
    const ph = bookingIds.map(() => '?').join(',');

    const [bookingRows, roomRows, ticketRows] = (await Promise.all([
      this.dataSource.query(
        `SELECT
           b.id AS bookingId,
           b.booking_code AS bookingCode,
           COALESCE(u.full_name, b.contact_name) AS customerName,
           b.status AS bookingStatus,
           b.estimated_total AS estimatedTotal
         FROM bookings b
         LEFT JOIN users u ON u.id = b.user_id
         WHERE b.id IN (${ph})`,
        bookingIds,
      ),
      this.dataSource.query(
        `SELECT br.booking_id AS bookingId, r.name AS roomName, br.quantity AS quantity
         FROM booking_rooms br
         LEFT JOIN rooms r ON r.id = br.room_id
         WHERE br.booking_id IN (${ph})`,
        bookingIds,
      ),
      this.dataSource.query(
        `SELECT booking_id AS bookingId, ticket_code AS ticketCode,
                allocated_room_number AS allocatedRoomNumber
         FROM booking_order_tickets
         WHERE booking_id IN (${ph}) AND ticket_status <> 'CANCELLED'
         ORDER BY ticket_index ASC, id ASC`,
        bookingIds,
      ),
    ])) as Array<Array<Record<string, unknown>>>;

    const append = (target: Map<string, string[]>, bookingId: unknown, value: unknown) => {
      if (!value) return;
      const list = target.get(String(bookingId)) || [];
      if (!list.includes(String(value))) list.push(String(value));
      target.set(String(bookingId), list);
    };
    const roomParts = new Map<string, string[]>();
    const ticketCodes = new Map<string, string[]>();
    const roomNumbers = new Map<string, string[]>();
    for (const r of roomRows) {
      append(
        roomParts,
        r.bookingId,
        `${String(r.roomName || 'Hạng phòng')} (×${Math.max(1, Number(r.quantity || 1))})`,
      );
    }
    for (const t of ticketRows) {
      append(ticketCodes, t.bookingId, t.ticketCode);
      append(roomNumbers, t.bookingId, t.allocatedRoomNumber);
    }

    for (const b of bookingRows) {
      const bid = String(b.bookingId);
      map.set(bid, {
        bookingCode: String(b.bookingCode || `BK-${bid}`),
        bookingStatus: String(b.bookingStatus || '').toUpperCase(),
        customerName: String(b.customerName || 'Khách đặt phòng'),
        estimatedTotalVnd: Math.max(0, Math.round(Number(b.estimatedTotal || 0))),
        ticketCodes: ticketCodes.get(bid) || [],
        allocatedRoomNumbers: roomNumbers.get(bid) || [],
        roomSummary: (roomParts.get(bid) || []).join(', '),
      });
    }
    return map;
  }
}
