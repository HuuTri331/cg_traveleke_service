import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { BookingCoverageService } from '../booking-coverage/booking-coverage.service';
import { Booking } from '../bookings/entities/booking.entity';
import { assertBookingOperator } from '../bookings/services/booking-operation-policy';
import { PropertyClockService } from '../property-settings/property-clock.service';
import { PropertySettingsService } from '../property-settings/property-settings.service';
import { StaffAvailabilityService } from '../staff-availability/staff-availability.service';
import {
  Folio,
  FolioEntry,
  FolioEntryKind,
  FolioSettlement,
  FolioStatus,
} from './entities/folio.entity';

@Injectable()
export class FolioService {
  constructor(
    @InjectRepository(Folio) private readonly folioRepo: Repository<Folio>,
    @InjectRepository(FolioEntry) private readonly entryRepo: Repository<FolioEntry>,
    @InjectRepository(FolioSettlement) private readonly settlementRepo: Repository<FolioSettlement>,
    private readonly dataSource: DataSource,
    private readonly propertyClock: PropertyClockService,
    private readonly propertySettings: PropertySettingsService,
    @Optional() private readonly staffAvailabilityService?: StaffAvailabilityService,
    @Optional() private readonly coverageService?: BookingCoverageService,
  ) {}

  async getOrCreateFolio(bookingId: string, hotelId: string, em?: EntityManager): Promise<Folio> {
    const repo = em ? em.getRepository(Folio) : this.folioRepo;
    let folio = await repo.findOne({ where: { bookingId: String(bookingId) } });
    if (!folio) {
      folio = repo.create({
        bookingId: String(bookingId),
        hotelId: String(hotelId),
        folioNumber: `FOL-${hotelId}-${bookingId}`,
        currency: 'VND',
        status: FolioStatus.OPEN,
        totalDebitVnd: 0,
        totalPaymentVnd: 0,
        totalCreditVnd: 0,
        totalRefundVnd: 0,
        outstandingBalanceVnd: 0,
        version: 1,
      });
      folio = await repo.save(folio);
    }
    return folio;
  }

  private recomputeBalances(folio: Folio, entries: FolioEntry[]): Folio {
    let debit = 0;
    let payment = 0;
    let credit = 0;
    let refund = 0;
    for (const e of entries) {
      const amt = Math.round(Number(e.amountVnd || 0));
      if (e.direction === 'DEBIT') debit += amt;
      else if (e.direction === 'PAYMENT') payment += amt;
      else if (e.direction === 'CREDIT') credit += amt;
      else if (e.direction === 'REFUND') refund += amt;
    }
    folio.totalDebitVnd = debit;
    folio.totalPaymentVnd = payment;
    folio.totalCreditVnd = credit;
    folio.totalRefundVnd = refund;
    folio.outstandingBalanceVnd = debit - payment - credit + refund;
    if (folio.status !== FolioStatus.CLOSED) {
      folio.status = folio.outstandingBalanceVnd <= 0 && debit > 0 ? FolioStatus.SETTLED : FolioStatus.OPEN;
    }
    return folio;
  }

  async postEntryOnce(
    params: {
      bookingId: string;
      hotelId: string;
      entryKind: FolioEntryKind;
      direction: 'DEBIT' | 'PAYMENT' | 'CREDIT' | 'REFUND';
      amountVnd: number;
      sourceType: string;
      sourceId: string;
      description: string;
      actorId?: string | null;
      approvedBy?: string | null;
      reversesEntryId?: string | null;
      idempotencyKey?: string;
    },
    em?: EntityManager,
  ): Promise<{ folio: Folio; entry: FolioEntry }> {
    const runner = em || this.dataSource.manager;
    const amt = this.propertyClock.assertValidVndAmount(params.amountVnd, false);
    const idemKey =
      (params.idempotencyKey || '').trim() ||
      `${params.sourceType}:${params.sourceId}:${params.entryKind}`;

    const existing = await runner.getRepository(FolioEntry).findOne({
      where: [
        { idempotencyKey: idemKey },
        {
          sourceType: params.sourceType,
          sourceId: String(params.sourceId),
          entryKind: params.entryKind,
        },
      ],
    });
    if (existing) {
      const folio = await this.getOrCreateFolio(params.bookingId, params.hotelId, runner);
      return { folio, entry: existing };
    }

    const folio = await this.getOrCreateFolio(params.bookingId, params.hotelId, runner);
    if (folio.status === FolioStatus.CLOSED) {
      throw new ConflictException(`FOLIO_ALREADY_CLOSED: Sổ tiền #${folio.folioNumber} đã khóa.`);
    }

    const settings = await this.propertySettings.getHotelSettings(params.hotelId);
    const businessDate = this.propertyClock.resolveBusinessDate(
      new Date(),
      settings.ianaTimezone,
      settings.cutoffTime,
    );

    const entry = await runner.getRepository(FolioEntry).save(
      runner.getRepository(FolioEntry).create({
        folioId: String(folio.id),
        bookingId: String(params.bookingId),
        hotelId: String(params.hotelId),
        entryKind: params.entryKind,
        direction: params.direction,
        amountVnd: amt,
        taxAmountVnd: 0,
        businessDate,
        sourceType: params.sourceType,
        sourceId: String(params.sourceId),
        reversesEntryId: params.reversesEntryId || null,
        description: params.description,
        actorId: params.actorId || null,
        approvedBy: params.approvedBy || null,
        idempotencyKey: idemKey,
      }),
    );

    const allEntries = await runner.getRepository(FolioEntry).find({
      where: { folioId: String(folio.id) },
    });
    this.recomputeBalances(folio, allEntries);
    folio.version += 1;
    const savedFolio = await runner.getRepository(Folio).save(folio);
    return { folio: savedFolio, entry };
  }

  async getBookingFolio(bookingId: string, actor?: { id: string; role: string }) {
    const booking = await this.dataSource.getRepository(Booking).findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) throw new NotFoundException(`Booking #${bookingId} không tồn tại.`);

    if (actor) {
      const role = String(actor.role || '').toUpperCase();
      if (role === 'CUSTOMER' || role === 'USER') {
        if (String(booking.userId) !== String(actor.id)) {
          throw new ForbiddenException(
            'BOLA_FORBIDDEN: Bạn không có quyền truy cập sổ tiền Folio của khách hàng khác.',
          );
        }
      } else if (role === 'EMPLOYEE' || role === 'STAFF' || role === 'MANAGER') {
        if (typeof this.dataSource?.query === 'function') {
          const staffRows = await this.dataSource.query(
            `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
            [booking.hotelId, actor.id],
          );
          if (!Array.isArray(staffRows) || staffRows.length === 0) {
            throw new ForbiddenException(
              'CROSS_HOTEL_FORBIDDEN: Nhân sự không thuộc khách sạn của đơn đặt phòng này.',
            );
          }
        }
      } else if (role !== 'ADMIN') {
        throw new ForbiddenException('Không có quyền truy cập Folio.');
      }
    }

    const folio = await this.folioRepo.findOne({
      where: { bookingId: String(booking.id) },
    });
    if (!folio) {
      return { folio: null, entries: [], settlements: [] };
    }

    const [entries, settlements] = await Promise.all([
      this.entryRepo.find({ where: { folioId: String(folio.id) }, order: { postedAt: 'ASC', id: 'ASC' } }),
      this.settlementRepo.find({ where: { folioId: String(folio.id) }, order: { createdAt: 'ASC' } }),
    ]);

    const actorRole = String(actor?.role || '').toUpperCase();
    if (actorRole === 'CUSTOMER' || actorRole === 'USER') {
      return {
        folio,
        entries: entries.map((e) => ({
          ...e,
          actorId: null,
          approvedBy: null,
        })),
        settlements: settlements.map((s) => ({
          ...s,
          evidenceUrl: null,
          recordedBy: null,
          providerRef: s.providerRef ? `***${String(s.providerRef).slice(-4)}` : '',
        })),
      };
    }

    return { folio, entries, settlements };
  }

  async recordSettlement(
    folioId: string,
    dto: {
      method: string;
      amountVnd: number;
      providerRef: string;
      evidenceUrl?: string;
      commandId: string;
      approvalRequestId?: string;
      verifiedByGateway?: boolean;
    },
    actor: { id: string; role: string },
  ) {
    const actorRole = String(actor?.role || '').toUpperCase();
    if (!actor?.id || actorRole === 'CUSTOMER' || actorRole === 'USER') {
      throw new ForbiddenException('Khách hàng không được phép tự ghi nhận thu tiền Folio.');
    }
    if (!dto.providerRef?.trim()) {
      throw new BadRequestException('providerRef là bắt buộc.');
    }
    if (!dto.commandId?.trim()) {
      throw new BadRequestException('commandId là bắt buộc.');
    }

    const existing = await this.settlementRepo.findOne({ where: { commandId: dto.commandId.trim() } });
    if (existing) {
      if (String(existing.folioId) !== String(folioId)) {
        throw new ConflictException('commandId đã được sử dụng cho sổ Folio khác.');
      }
      return existing;
    }

    const folio = await this.folioRepo.findOne({ where: { id: String(folioId) } });
    if (!folio) throw new NotFoundException(`Folio #${folioId} không tồn tại.`);

    const booking = await this.dataSource.getRepository(Booking).findOne({
      where: { id: String(folio.bookingId) },
    });
    if (!booking) throw new NotFoundException(`Booking #${folio.bookingId} không tồn tại.`);

    await assertBookingOperator(this.dataSource.manager, booking, actor, 'FOLIO_SETTLEMENT');

    const cleanRef = dto.providerRef.trim();
    const dupProvider = await this.settlementRepo.findOne({
      where: { folioId: String(folio.id), providerRef: cleanRef },
    });
    if (dupProvider && dupProvider.commandId !== dto.commandId.trim()) {
      throw new ConflictException(`DUPLICATE_PROVIDER_REF: Mã giao dịch "${cleanRef}" đã được sử dụng.`);
    }

    let isVerified = false;
    let verifiedApproverId: string | null = null;
    if (typeof this.dataSource?.query === 'function') {
      const paidTx = await this.dataSource.query(
        `SELECT id, amount FROM payment_transactions WHERE booking_id = ? AND status = 'PAID' AND (txn_ref = ? OR vnp_transaction_no = ?) LIMIT 1`,
        [folio.bookingId, cleanRef, cleanRef],
      );
      if (Array.isArray(paidTx) && paidTx.length > 0) {
        const txAmt = paidTx[0]?.amount !== undefined ? Math.round(Number(paidTx[0].amount)) : Math.round(Number(dto.amountVnd));
        if (txAmt === Math.round(Number(dto.amountVnd))) {
          isVerified = true;
        }
      }
      if (!isVerified && dto.approvalRequestId) {
        const appRows = await this.dataSource.query(
          `SELECT id, hotel_id AS hotelId, booking_id AS bookingId, requested_by AS requestedBy,
                  reviewed_by AS reviewedBy, amount, status
           FROM approval_requests
           WHERE id = ? AND hotel_id = ? AND status = 'APPROVED' LIMIT 1`,
          [dto.approvalRequestId, folio.hotelId],
        );
        if (Array.isArray(appRows) && appRows.length > 0) {
          const app = appRows[0];
          const bookingMatches = !app.bookingId || String(app.bookingId) === String(folio.bookingId);
          const amountMatches =
            app.amount === undefined ||
            Math.round(Number(app.amount || 0)) === Math.round(Number(dto.amountVnd || 0));
          const reviewerValid =
            Boolean(app.reviewedBy) &&
            (!app.requestedBy || String(app.requestedBy) !== String(app.reviewedBy)) &&
            String(app.reviewedBy) !== String(actor.id);
          if (bookingMatches && amountMatches && reviewerValid) {
            isVerified = true;
            verifiedApproverId = String(app.reviewedBy);
          }
        }
      }
    }

    const persistSettlementAndEntry = async (em?: EntityManager) => {
      const sRepo = em ? em.getRepository(FolioSettlement) : this.settlementRepo;
      const now = new Date();
      const settlementEntity = sRepo.create({
        folioId: String(folio.id),
        bookingId: String(folio.bookingId),
        hotelId: String(folio.hotelId),
        method: dto.method || 'VN_QR_TRANSFER',
        amountVnd: this.propertyClock.assertValidVndAmount(dto.amountVnd, false),
        providerRef: cleanRef,
        evidenceUrl: dto.evidenceUrl || null,
        status: isVerified ? 'VERIFIED' : 'PENDING_VERIFICATION',
        paidAt: now,
        verifiedAt: isVerified ? now : (null as any),
        recordedBy: String(actor.id),
        commandId: dto.commandId.trim(),
      });
      const settlement = await sRepo.save(settlementEntity);

      if (isVerified) {
        await this.postEntryOnce(
          {
            bookingId: folio.bookingId,
            hotelId: folio.hotelId,
            entryKind: FolioEntryKind.DESK_SETTLEMENT,
            direction: 'PAYMENT',
            amountVnd: Number(settlement.amountVnd),
            sourceType: 'FOLIO_SETTLEMENT',
            sourceId: String(settlement.id),
            description: `Thanh toán tất toán Folio (${settlement.method} - ${settlement.providerRef})`,
            actorId: actor.id,
            approvedBy: verifiedApproverId || actor.id,
            idempotencyKey: `FOLIO_SETTLEMENT:${settlement.id}`,
          },
          em,
        );
      }

      return settlement;
    };

    if (typeof this.dataSource?.transaction === 'function') {
      return this.dataSource.transaction(async (em) => persistSettlementAndEntry(em));
    }
    return persistSettlementAndEntry();
  }

  async verifySettlement(settlementId: string, actor: { id: string; role: string }) {
    const actorRole = String(actor?.role || '').toUpperCase();
    if (!actor?.id || actorRole === 'CUSTOMER' || actorRole === 'USER') {
      throw new ForbiddenException('Chỉ Quản lý khách sạn hoặc ADMIN mới có quyền xác nhận thu tiền.');
    }
    const settlement = await this.settlementRepo.findOne({ where: { id: String(settlementId) } });
    if (!settlement) throw new NotFoundException(`Phiếu thu #${settlementId} không tồn tại.`);
    if (settlement.status && settlement.status !== 'PENDING_VERIFICATION') {
      throw new ConflictException(
        'SETTLEMENT_NOT_PENDING: Chỉ có thể xác minh phiếu thu đang ở trạng thái PENDING_VERIFICATION.',
      );
    }
    if (settlement.recordedBy && String(settlement.recordedBy) === String(actor.id) && actorRole !== 'ADMIN') {
      throw new ForbiddenException('MAKER_CHECKER_VIOLATION: Người ghi nhận phiếu thu không được tự xác minh phiếu thu của chính mình.');
    }
    if (actorRole !== 'ADMIN' && typeof this.dataSource?.query === 'function') {
      const mgrRows = await this.dataSource.query(
        `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND staff_role = 'MANAGER' AND status = 'ACTIVE' LIMIT 1`,
        [settlement.hotelId, actor.id],
      );
      if (!Array.isArray(mgrRows) || mgrRows.length === 0) {
        throw new ForbiddenException('Chỉ Quản lý khách sạn (MANAGER) mới có quyền xác minh phiếu thu Folio.');
      }
    }
    const runVerify = async (em?: EntityManager) => {
      const sRepo = em ? em.getRepository(FolioSettlement) : this.settlementRepo;
      settlement.status = 'VERIFIED';
      settlement.verifiedAt = new Date();
      const saved = await sRepo.save(settlement);
      await this.postEntryOnce(
        {
          bookingId: settlement.bookingId,
          hotelId: settlement.hotelId,
          entryKind: FolioEntryKind.DESK_SETTLEMENT,
          direction: 'PAYMENT',
          amountVnd: Number(settlement.amountVnd),
          sourceType: 'FOLIO_SETTLEMENT',
          sourceId: String(settlement.id),
          description: `Thanh toán tất toán Folio (${settlement.method} - ${settlement.providerRef})`,
          actorId: actor.id,
          approvedBy: actor.id,
          idempotencyKey: `FOLIO_SETTLEMENT:${settlement.id}`,
        },
        em,
      );
      return saved;
    };
    if (typeof this.dataSource?.transaction === 'function') {
      return this.dataSource.transaction(async (em) => runVerify(em));
    }
    return runVerify();
  }

  async postFourEyesAdjustment(
    folioId: string,
    dto: {
      direction: 'CREDIT' | 'DEBIT' | 'REVERSAL';
      amountVnd: number;
      reason: string;
      approvedByManagerId?: string;
      approvalRequestId?: string;
      reversesEntryId?: string;
      commandId: string;
    },
    actor: { id: string; role: string },
  ) {
    const actorRole = String(actor?.role || '').toUpperCase();
    if (!actor?.id || actorRole === 'CUSTOMER' || actorRole === 'USER') {
      throw new ForbiddenException('CUSTOMER_ADJUSTMENT_FORBIDDEN: Khách hàng không được tự điều chỉnh Folio.');
    }
    const approvalReqId = dto.approvalRequestId?.trim();
    const mgrId = dto.approvedByManagerId?.trim();
    if (!approvalReqId || (mgrId && String(mgrId) === String(actor.id))) {
      throw new ForbiddenException(
        'FOUR_EYES_ADJUSTMENT_REQUIRED: Điều chỉnh công nợ Folio bắt buộc phải có quyết định phê duyệt thực tế (approvalRequestId) từ Quản lý độc lập (4-eyes), không chấp nhận chỉ gửi approvedByManagerId.',
      );
    }
    const folio = await this.folioRepo.findOne({ where: { id: String(folioId) } });
    if (!folio) throw new NotFoundException(`Folio #${folioId} không tồn tại.`);

    let effectiveDirection: 'DEBIT' | 'CREDIT' = dto.direction === 'DEBIT' ? 'DEBIT' : 'CREDIT';
    let effectiveAmount = dto.amountVnd;
    if (dto.direction === 'REVERSAL') {
      if (!dto.reversesEntryId) throw new BadRequestException('REVERSAL_REQUIRES_ENTRY_ID: Bắt buộc chỉ định reversesEntryId.');
      const origEntry = await this.entryRepo.findOne({ where: { id: String(dto.reversesEntryId) } });
      if (!origEntry || String(origEntry.folioId) !== String(folio.id)) {
        throw new NotFoundException('Bút toán gốc cần đảo không tồn tại trong sổ Folio này.');
      }
      const priorReversal = await this.entryRepo.findOne({
        where: { folioId: String(folio.id), reversesEntryId: String(origEntry.id), entryKind: FolioEntryKind.REVERSAL },
      });
      if (priorReversal && priorReversal.idempotencyKey !== `FOLIO_ADJ:${dto.commandId}`) {
        throw new ConflictException('ENTRY_ALREADY_REVERSED: Bút toán gốc này đã được đảo trước đó.');
      }
      if (origEntry.direction === 'DEBIT') effectiveDirection = 'CREDIT';
      else if (origEntry.direction === 'CREDIT') effectiveDirection = 'DEBIT';
      else throw new ConflictException(`UNSUPPORTED_REVERSAL_DIRECTION: Không hỗ trợ đảo ${origEntry.direction}.`);
      effectiveAmount = Number(origEntry.amountVnd);
    }

    let verifiedApproverId = String(approvalReqId);
    if (typeof this.dataSource?.query === 'function') {
      if (actorRole !== 'ADMIN') {
        const actorStaff = await this.dataSource.query(
          `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
          [folio.hotelId, actor.id],
        );
        if (!Array.isArray(actorStaff) || actorStaff.length === 0) {
          throw new ForbiddenException('CROSS_HOTEL_FORBIDDEN: Nhân sự không thuộc khách sạn của sổ Folio này.');
        }
      }
      const [app] = await this.dataSource.query(
        `SELECT id, hotel_id AS hotelId, booking_id AS bookingId, requested_by AS requestedBy,
                reviewed_by AS reviewedBy, amount, status FROM approval_requests WHERE id = ? LIMIT 1`,
        [approvalReqId],
      );
      if (
        !app ||
        app.status !== 'APPROVED' ||
        String(app.hotelId) !== String(folio.hotelId) ||
        !app.bookingId ||
        String(app.bookingId) !== String(folio.bookingId) ||
        !app.reviewedBy ||
        String(app.reviewedBy) === String(actor.id) ||
        String(app.requestedBy) === String(app.reviewedBy) ||
        Math.round(Number(app.amount || 0)) !== Math.round(Number(effectiveAmount || 0))
      ) {
        throw new ForbiddenException('INVALID_APPROVAL_DECISION: Quyết định phê duyệt không hợp lệ, không khớp booking/số tiền hoặc vi phạm Maker-Checker.');
      }
      verifiedApproverId = String(app.reviewedBy);
    }

    const priorConsumed = await this.entryRepo.findOne({
      where: {
        sourceType: 'MANUAL_ADJUSTMENT_APPROVAL',
        sourceId: String(approvalReqId),
      },
    });
    if (priorConsumed && priorConsumed.idempotencyKey !== `FOLIO_ADJ:${dto.commandId}`) {
      throw new ConflictException('APPROVAL_ALREADY_CONSUMED: Quyết định phê duyệt này đã được sử dụng cho một bút toán điều chỉnh khác.');
    }

    const executeAdjustment = async (em?: EntityManager) => {
      return this.postEntryOnce(
        {
          bookingId: folio.bookingId,
          hotelId: folio.hotelId,
          entryKind: dto.direction === 'REVERSAL' ? FolioEntryKind.REVERSAL : FolioEntryKind.ADJUSTMENT,
          direction: effectiveDirection,
          amountVnd: effectiveAmount,
          sourceType: 'MANUAL_ADJUSTMENT_APPROVAL',
          sourceId: String(approvalReqId),
          description: dto.reason,
          actorId: actor.id,
          approvedBy: verifiedApproverId,
          reversesEntryId: dto.reversesEntryId || null,
          idempotencyKey: `FOLIO_ADJ:${dto.commandId}`,
        },
        em,
      );
    };

    if (typeof this.dataSource?.transaction === 'function') {
      return this.dataSource.transaction(async (em) => executeAdjustment(em));
    }
    return executeAdjustment();
  }

  async assertCheckoutAllowed(bookingId: string, em?: EntityManager): Promise<Folio> {
    const repo = em ? em.getRepository(Folio) : this.folioRepo;
    const folio = await repo.findOne({ where: { bookingId: String(bookingId) } });
    if (!folio) {
      return { outstandingBalanceVnd: 0 } as Folio;
    }
    if (Number(folio.outstandingBalanceVnd || 0) > 0) {
      throw new ConflictException(
        `FOLIO_OUTSTANDING_BALANCE: Không thể checkout khi sổ tiền Folio còn công nợ chưa thanh toán (${folio.outstandingBalanceVnd} VND).`,
      );
    }
    return folio;
  }
}
