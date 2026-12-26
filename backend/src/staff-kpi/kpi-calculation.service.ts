import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import { DataSource, Repository } from 'typeorm';
import { StaffAvailabilityService } from '../staff-availability/staff-availability.service';
import { summarizeStaffCredits, StaffScoreCredit } from '../staff-scoring/staff-score.constants';
import { StaffScoreService } from '../staff-scoring/staff-score.service';
import { StaffKpiMetricScore } from './entities/staff-kpi-metric-score.entity';
import { KpiPeriodStatus, StaffKpiPeriodScore } from './entities/staff-kpi-period-score.entity';

/** Phiên bản cách chấm: 4 tiêu chí, cộng dồn theo ca thực tế. */
export const KPI_SCORING_VERSION = 'v2.0';

const HOTEL_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;

/** Kỳ KPI hiện tại (YYYY-MM) theo giờ khách sạn. */
export function currentKpiPeriod(now: Date = new Date()): string {
  return new Date(now.getTime() + HOTEL_UTC_OFFSET_MS).toISOString().slice(0, 7);
}

export interface StaffKpiMetricView {
  metricCode: string;
  metricName: string;
  weight: number;
  evidenceCount: number;
  score: number;
}

export interface StaffKpiScoreView {
  hotelId: string;
  staffUserId: string;
  staffName: string;
  periodKey: string;
  policyVersion: string;
  calculationVersion: number;
  totalScore: number;
  sampleCount: number;
  status: KpiPeriodStatus;
  sourceHash: string;
  calculatedAt: Date;
  approvedBy: string | null;
  approvedAt: Date | null;
  reviewNote: string | null;
  metrics: StaffKpiMetricView[];
}

/**
 * Bảng điểm KPI theo tháng. Điểm luôn tính trực tiếp từ StaffScoreService nên khách hủy đơn
 * là điểm mất ngay, kể cả khi kỳ đã duyệt; khi đó kỳ quay về "Dự thảo" để quản lý duyệt lại.
 */
@Injectable()
export class KpiCalculationService {
  constructor(
    @InjectRepository(StaffKpiPeriodScore)
    private readonly periodScoreRepo: Repository<StaffKpiPeriodScore>,
    private readonly staffAvailabilityService: StaffAvailabilityService,
    private readonly staffScoreService: StaffScoreService,
    private readonly dataSource: DataSource,
  ) {}

  async getStaffPeriodScore(
    hotelId: string,
    staffUserId: string,
    periodKey: string,
  ): Promise<StaffKpiScoreView> {
    const [credits, snapshots, names] = await Promise.all([
      this.loadPeriodCredits(hotelId, periodKey),
      this.loadLatestSnapshots(hotelId, periodKey),
      this.loadStaffNames([staffUserId]),
    ]);
    return this.buildScoreView(hotelId, staffUserId, periodKey, credits, snapshots, names);
  }

  /** Toàn bộ nhân viên đang làm việc và người đã có công trong kỳ, điểm cao xếp trước. */
  async getHotelPeriodScores(hotelId: string, periodKey: string): Promise<StaffKpiScoreView[]> {
    const [credits, snapshots, staffRows] = await Promise.all([
      this.loadPeriodCredits(hotelId, periodKey),
      this.loadLatestSnapshots(hotelId, periodKey),
      this.dataSource.query(
        `SELECT DISTINCT staff_user_id AS staffUserId
         FROM hotel_staff WHERE hotel_id = ? AND status = 'ACTIVE'`,
        [hotelId],
      ) as Promise<Array<{ staffUserId: string | number }>>,
    ]);
    const staffIds = [
      ...new Set([...staffRows.map((r) => String(r.staffUserId)), ...credits.map((c) => c.staffId)]),
    ];
    const names = await this.loadStaffNames(staffIds);
    return staffIds
      .map((id) => this.buildScoreView(hotelId, id, periodKey, credits, snapshots, names))
      .sort(
        (a, b) => b.totalScore - a.totalScore || a.staffName.localeCompare(b.staffName, 'vi'),
      );
  }

  async calculatePeriodScore(
    hotelId: string,
    staffUserId: string,
    periodKey: string,
  ): Promise<StaffKpiScoreView> {
    const view = await this.getStaffPeriodScore(hotelId, staffUserId, periodKey);
    this.assertNotLocked(view);
    return view.status === KpiPeriodStatus.APPROVED ? view : this.saveSnapshot(view);
  }

  async recalculateHotelPeriodScores(
    hotelId: string,
    periodKey: string,
    actor?: { id: string; role: string },
  ) {
    if (
      actor &&
      actor.role !== 'ADMIN' &&
      !(await this.staffAvailabilityService.isManagerAtHotel(actor.id, hotelId))
    ) {
      throw new ForbiddenException(
        'Chỉ Quản lý khách sạn hoặc Quản trị viên mới có quyền tính lại KPI toàn cơ sở.',
      );
    }
    const views = await this.getHotelPeriodScores(hotelId, periodKey);
    views.forEach((view) => this.assertNotLocked(view));
    const scores: StaffKpiScoreView[] = [];
    for (const view of views) {
      // Người chưa có ca nào thì không cần lưu bản ghi 0 điểm.
      const nothingToSave = view.sampleCount === 0 && view.calculationVersion === 0;
      scores.push(
        view.status === KpiPeriodStatus.APPROVED || nothingToSave
          ? view
          : await this.saveSnapshot(view),
      );
    }
    return { recalculatedCount: scores.length, scores };
  }

  async approvePeriod(
    hotelId: string,
    periodKey: string,
    managerUserId: string,
    reviewNote?: string,
    actorRole?: string,
  ): Promise<number> {
    if (
      actorRole !== 'ADMIN' &&
      !(await this.staffAvailabilityService.isManagerAtHotel(managerUserId, hotelId))
    ) {
      throw new ForbiddenException('Chỉ Quản lý khách sạn mới có quyền phê duyệt kỳ KPI');
    }
    const views = await this.getHotelPeriodScores(hotelId, periodKey);
    let approvedCount = 0;
    for (const view of views) {
      if (view.status !== KpiPeriodStatus.DRAFT) continue;
      // Điểm về 0 sau khi khách hủy vẫn phải duyệt lại nếu trước đó đã có bản ghi.
      if (view.sampleCount === 0 && view.calculationVersion === 0) continue;
      await this.saveSnapshot(view, { approvedBy: managerUserId, reviewNote: reviewNote || null });
      approvedCount += 1;
    }
    return approvedCount;
  }

  async validateStaffAccess(
    actor: { id: string; role: string },
    hotelId: string,
    targetStaffId?: string,
  ): Promise<void> {
    if (targetStaffId && !(await this.staffAvailabilityService.isStaffAtHotel(targetStaffId, hotelId))) {
      throw new ForbiddenException(
        'Nhân sự mục tiêu không thuộc biên chế đang hoạt động tại khách sạn này.',
      );
    }
    if (actor.role === 'ADMIN') return;
    if (targetStaffId && String(actor.id) === String(targetStaffId)) return;
    if (!(await this.staffAvailabilityService.isManagerAtHotel(actor.id, hotelId))) {
      throw new ForbiddenException(
        'Chỉ Quản lý của khách sạn này mới có quyền truy cập dữ liệu KPI nhân sự.',
      );
    }
  }

  /** [đầu tháng, đầu tháng sau) theo giờ khách sạn (+07:00). */
  private periodBounds(periodKey: string): [Date, Date] {
    const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(periodKey);
    if (!match) throw new BadRequestException('Kỳ KPI phải có dạng YYYY-MM.');
    const year = Number(match[1]);
    const month = Number(match[2]);
    return [
      new Date(Date.UTC(year, month - 1, 1) - HOTEL_UTC_OFFSET_MS),
      new Date(Date.UTC(year, month, 1) - HOTEL_UTC_OFFSET_MS),
    ];
  }

  private async loadPeriodCredits(hotelId: string, periodKey: string): Promise<StaffScoreCredit[]> {
    const [from, to] = this.periodBounds(periodKey);
    return this.staffScoreService.getHotelCredits(hotelId, from, to);
  }

  private async loadLatestSnapshots(
    hotelId: string,
    periodKey: string,
  ): Promise<Map<string, StaffKpiPeriodScore>> {
    const rows = await this.periodScoreRepo.find({ where: { hotelId, periodKey } });
    const latest = new Map<string, StaffKpiPeriodScore>();
    for (const row of rows) {
      const current = latest.get(String(row.staffUserId));
      if (!current || Number(row.calculationVersion) > Number(current.calculationVersion)) {
        latest.set(String(row.staffUserId), row);
      }
    }
    return latest;
  }

  private async loadStaffNames(staffIds: string[]): Promise<Map<string, string>> {
    if (staffIds.length === 0) return new Map();
    const rows = (await this.dataSource.query(
      `SELECT id, full_name AS fullName FROM users WHERE id IN (${staffIds.map(() => '?').join(',')})`,
      staffIds,
    )) as Array<{ id: string | number; fullName: string | null }>;
    return new Map(rows.map((r) => [String(r.id), String(r.fullName || `Nhân viên #${r.id}`)]));
  }

  private buildScoreView(
    hotelId: string,
    staffUserId: string,
    periodKey: string,
    hotelCredits: StaffScoreCredit[],
    snapshots: Map<string, StaffKpiPeriodScore>,
    names: Map<string, string>,
  ): StaffKpiScoreView {
    const credits = hotelCredits.filter((c) => c.staffId === String(staffUserId));
    const summary = summarizeStaffCredits(credits);
    const sourceHash = createHash('sha256')
      .update(
        JSON.stringify([
          KPI_SCORING_VERSION,
          credits.map((c) => `${c.criterion}:${c.bookingId}:${c.points}`).sort(),
        ]),
      )
      .digest('hex');

    const snapshot = snapshots.get(String(staffUserId));
    const locked = snapshot?.status === KpiPeriodStatus.LOCKED;
    const stillApproved =
      snapshot?.status === KpiPeriodStatus.APPROVED && snapshot.sourceHash === sourceHash;
    const settled = locked || stillApproved ? snapshot : undefined;

    return {
      hotelId: String(hotelId),
      staffUserId: String(staffUserId),
      staffName: names.get(String(staffUserId)) || `Nhân viên #${staffUserId}`,
      periodKey,
      policyVersion: KPI_SCORING_VERSION,
      calculationVersion: Number(snapshot?.calculationVersion || 0),
      totalScore: summary.totalPoints,
      sampleCount: summary.totalCases,
      status: settled?.status ?? KpiPeriodStatus.DRAFT,
      sourceHash,
      calculatedAt: new Date(),
      approvedBy: settled?.approvedBy ?? null,
      approvedAt: settled?.approvedAt ?? null,
      reviewNote: settled?.reviewNote ?? null,
      metrics: summary.criteria.map((c) => ({
        metricCode: c.criterion,
        metricName: c.label,
        weight: c.pointsPerCase,
        evidenceCount: c.casesCount,
        score: c.points,
      })),
    };
  }

  /** Bản đã duyệt không bao giờ bị ghi đè: điểm thay đổi thì lưu thành phiên bản mới. */
  private async saveSnapshot(
    view: StaffKpiScoreView,
    approval?: { approvedBy: string; reviewNote: string | null },
  ): Promise<StaffKpiScoreView> {
    return this.dataSource.transaction(async (em) => {
      const periodRepo = em.getRepository(StaffKpiPeriodScore);
      const metricRepo = em.getRepository(StaffKpiMetricScore);
      const [latest] = await periodRepo.find({
        where: {
          hotelId: view.hotelId,
          staffUserId: view.staffUserId,
          periodKey: view.periodKey,
        },
        order: { calculationVersion: 'DESC' },
        take: 1,
        lock: { mode: 'pessimistic_write' },
      });
      const reusable = latest?.status === KpiPeriodStatus.DRAFT ? latest : null;
      if (reusable) await metricRepo.delete({ periodScoreId: reusable.id });

      const calculationVersion = Number(latest?.calculationVersion || 0) + 1;
      const status = approval ? KpiPeriodStatus.APPROVED : KpiPeriodStatus.DRAFT;
      const approvedAt = approval ? new Date() : null;
      const saved = await periodRepo.save(
        periodRepo.create({
          ...(reusable ? { id: reusable.id } : {}),
          hotelId: view.hotelId,
          staffUserId: view.staffUserId,
          periodKey: view.periodKey,
          policyVersion: view.policyVersion,
          calculationVersion,
          totalScore: view.totalScore,
          sampleCount: view.sampleCount,
          sourceHash: view.sourceHash,
          calculatedAt: view.calculatedAt,
          status,
          approvedBy: approval?.approvedBy ?? null,
          approvedAt,
          reviewNote: approval?.reviewNote ?? null,
        }),
      );
      await metricRepo.save(
        view.metrics.map((m) =>
          metricRepo.create({
            periodScoreId: saved.id,
            metricCode: m.metricCode,
            weight: m.weight,
            evidenceCount: m.evidenceCount,
            score: m.score,
          }),
        ),
      );
      return {
        ...view,
        calculationVersion,
        status,
        approvedBy: approval?.approvedBy ?? null,
        approvedAt,
        reviewNote: approval?.reviewNote ?? null,
      };
    });
  }

  private assertNotLocked(view: StaffKpiScoreView): void {
    if (view.status === KpiPeriodStatus.LOCKED) {
      throw new ConflictException(`Kỳ KPI ${view.periodKey} đã bị khóa, không thể tính lại`);
    }
  }
}
