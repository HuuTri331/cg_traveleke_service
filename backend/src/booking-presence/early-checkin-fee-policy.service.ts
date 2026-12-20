import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { HotelStaff } from '../hotel-staff/entities/hotel-staff.entity';
import { Room, RoomServiceTier } from '../rooms/entities/room.entity';
import {
  EarlyCheckInTierGroup,
  HotelEarlyCheckInFeePolicy,
} from './entities/early-checkin-fee-policy.entity';

/** Tỷ lệ trần tối đa của lệ phí Check-in sớm so với giá 1 đêm (35%) để bảo đảm lệ phí luôn vừa phải ("tàm tạm") */
export const MAX_EARLY_CHECKIN_FEE_RATIO_OF_NIGHTLY_RATE = 0.35;
export const DEFAULT_DELUXE_EARLY_CHECKIN_FEE_VND = 150_000;
export const DEFAULT_SUITE_EARLY_CHECKIN_FEE_VND = 250_000;
export const FALLBACK_MAX_MODEST_EARLY_FEE_VND = 500_000;

export interface InferredEarlyCheckInTierDefault {
  tierGroup: EarlyCheckInTierGroup;
  isStandardFreeTier: boolean;
  defaultChargeEarlyFee: boolean;
  defaultEarlyFeeVnd: number;
  maxAllowedModestFeeVnd: number;
}

/**
 * HÀM THUẦN PHÂN NHÓM HẠNG PHÒNG & GỢI Ý LỆ PHÍ CHECK-IN SỚM VỪA PHẢI:
 * - Phòng Standard / Tiêu chuẩn / Economy: Mặc định KHÔNG THU LỆ PHÍ (0đ).
 * - Từ phòng Deluxe trở lên (Deluxe, Superior, Premier): Có thể thu mức phí vừa phải (mặc định 150.000đ, không quá 35% giá đêm).
 * - Phòng Suite / Executive / Presidential / VIP: Có thể thu mức phí vừa phải (mặc định 250.000đ, không quá 35% giá đêm).
 */
export function inferRoomTierAndModestEarlyFeeDefault(room: {
  name?: string | null;
  serviceTier?: RoomServiceTier | string | null;
  pricePerNight?: string | number | null;
}): InferredEarlyCheckInTierDefault {
  const rawName = String(room.name || '').toLowerCase();
  const rawServiceTier = String(room.serviceTier || '').toUpperCase();
  const nightlyPrice = Math.max(0, Math.round(Number(room.pricePerNight || 0)));

  const maxAllowedModestFeeVnd =
    nightlyPrice > 0
      ? Math.max(
          50_000,
          Math.floor((nightlyPrice * MAX_EARLY_CHECKIN_FEE_RATIO_OF_NIGHTLY_RATE) / 1000) * 1000,
        )
      : FALLBACK_MAX_MODEST_EARLY_FEE_VND;

  const isSuiteKeyword =
    /\b(suite|presidential|penthouse|executive|villa|royal|ambassador)\b/i.test(rawName) ||
    rawServiceTier === RoomServiceTier.VIP;

  const isDeluxeKeyword = /\b(deluxe|premier|premium|grand|club|luxury|superior)\b/i.test(rawName);

  const isStandardKeyword =
    /\b(standard|tiêu chuẩn|tieu chuan|basic|economy|cơ bản|co ban)\b/i.test(rawName);

  if (isSuiteKeyword && !isStandardKeyword) {
    const suggested = Math.min(DEFAULT_SUITE_EARLY_CHECKIN_FEE_VND, maxAllowedModestFeeVnd);
    return {
      tierGroup: 'SUITE_OR_HIGHER',
      isStandardFreeTier: false,
      defaultChargeEarlyFee: true,
      defaultEarlyFeeVnd: suggested,
      maxAllowedModestFeeVnd,
    };
  }

  if (isDeluxeKeyword && !isStandardKeyword) {
    const suggested = Math.min(DEFAULT_DELUXE_EARLY_CHECKIN_FEE_VND, maxAllowedModestFeeVnd);
    return {
      tierGroup: 'DELUXE',
      isStandardFreeTier: false,
      defaultChargeEarlyFee: true,
      defaultEarlyFeeVnd: suggested,
      maxAllowedModestFeeVnd,
    };
  }

  // Mặc định hạng Standard / Economy: miễn lệ phí Check-in sớm (0đ)
  return {
    tierGroup: 'STANDARD',
    isStandardFreeTier: true,
    defaultChargeEarlyFee: false,
    defaultEarlyFeeVnd: 0,
    maxAllowedModestFeeVnd: 0,
  };
}

export interface RoomTypeEarlyFeePolicyItemDto {
  roomTypeId: string;
  roomTypeName: string;
  serviceTier: string;
  pricePerNight: number;
  tierGroup: EarlyCheckInTierGroup;
  isStandardFreeTier: boolean;
  chargeEarlyFee: boolean;
  earlyFeeVnd: number;
  maxAllowedModestFeeVnd: number;
  policyNote: string | null;
  isConfiguredByManager: boolean;
  updatedByManagerId: string | null;
}

export interface UpsertRoomEarlyFeePolicyItemInput {
  roomTypeId: string;
  chargeEarlyFee: boolean;
  earlyFeeVnd: number;
  policyNote?: string | null;
}

@Injectable()
export class EarlyCheckInFeePolicyService implements OnModuleInit {
  private readonly logger = new Logger(EarlyCheckInFeePolicyService.name);

  constructor(
    @InjectRepository(HotelEarlyCheckInFeePolicy)
    private readonly policyRepo: Repository<HotelEarlyCheckInFeePolicy>,
    @InjectRepository(HotelStaff)
    private readonly hotelStaffRepo: Repository<HotelStaff>,
    private readonly dataSource: DataSource,
  ) {}

  async onModuleInit(): Promise<void> {
    if (typeof this.dataSource?.query !== 'function') return;
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS hotel_early_checkin_fee_policies (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          hotel_id BIGINT UNSIGNED NOT NULL,
          room_type_id BIGINT UNSIGNED NOT NULL,
          tier_group VARCHAR(30) NOT NULL DEFAULT 'STANDARD',
          charge_early_fee TINYINT(1) NOT NULL DEFAULT 0,
          early_fee_vnd BIGINT UNSIGNED NOT NULL DEFAULT 0,
          policy_note VARCHAR(300) NULL,
          updated_by_manager_id BIGINT UNSIGNED NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_early_fee_hotel_room_type (hotel_id, room_type_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS early_checkin_fee_settlements (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          hotel_id BIGINT UNSIGNED NOT NULL,
          booking_id BIGINT UNSIGNED NOT NULL,
          total_fee_vnd BIGINT UNSIGNED NOT NULL DEFAULT 0,
          payment_method VARCHAR(30) NOT NULL DEFAULT 'CASH',
          receipt_ref VARCHAR(120) NULL,
          waived_by_manager TINYINT(1) NOT NULL DEFAULT 0,
          waiver_reason VARCHAR(300) NULL,
          line_items_json TEXT NULL,
          collected_by_staff_id BIGINT UNSIGNED NOT NULL,
          operator_role_mode VARCHAR(40) NOT NULL,
          collected_at DATETIME NOT NULL,
          command_id VARCHAR(120) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY ix_early_fee_settlement_booking (booking_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
    } catch (err) {
      this.logger.warn(
        `[EarlyCheckInFeePolicy] Bỏ qua khởi tạo bảng tự động: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async getActorHotelRole(
    actor: { id: string; role: string },
    hotelId: string,
  ): Promise<{ isManagerOrAdmin: boolean; staffRole: string }> {
    if (String(actor.role || '').toUpperCase() === 'ADMIN') {
      return { isManagerOrAdmin: true, staffRole: 'ADMIN' };
    }
    const rel = await this.hotelStaffRepo.findOne({
      where: {
        staffUserId: String(actor.id),
        hotelId: String(hotelId),
        status: 'ACTIVE',
      },
    });
    if (!rel) {
      throw new ForbiddenException(
        'Bạn không thuộc nhân sự đang hoạt động tại khách sạn này.',
      );
    }
    const staffRoleUpper = String((rel as { staffRole?: string }).staffRole || 'RECEPTIONIST').toUpperCase();
    return {
      isManagerOrAdmin: staffRoleUpper === 'MANAGER',
      staffRole: staffRoleUpper,
    };
  }

  /**
   * Đọc bảng quy định lệ phí Check-in sớm theo từng hạng phòng của khách sạn
   * (GET /booking-presence/hotel/:hotelId/early-checkin-fee-policies)
   */
  async getHotelEarlyCheckInFeePolicies(
    hotelId: string,
    actor: { id: string; role: string },
  ): Promise<{
    hotelId: string;
    canEditPolicy: boolean;
    actorStaffRole: string;
    maxRatioPercent: number;
    items: RoomTypeEarlyFeePolicyItemDto[];
  }> {
    const roleInfo = await this.getActorHotelRole(actor, String(hotelId));
    const items = await this.resolvePoliciesForHotelRooms(this.dataSource.manager, String(hotelId));
    return {
      hotelId: String(hotelId),
      canEditPolicy: roleInfo.isManagerOrAdmin,
      actorStaffRole: roleInfo.staffRole,
      maxRatioPercent: Math.round(MAX_EARLY_CHECKIN_FEE_RATIO_OF_NIGHTLY_RATE * 100),
      items,
    };
  }

  /**
   * CHỈ QUẢN LÝ KHÁCH SẠN (MANAGER / ADMIN) ĐƯỢC QUY ĐỊNH MỨC LỆ PHÍ CHECK-IN SỚM:
   * - Phòng Standard: bắt buộc miễn phí 0đ (không thu lệ phí).
   * - Từ phòng Deluxe, Suite trở lên: có thể bật/tắt thu lệ phí, và mức phí chỉ vừa phải (<= 35% giá 1 đêm).
   * (PUT /booking-presence/hotel/:hotelId/early-checkin-fee-policies)
   */
  async upsertHotelEarlyCheckInFeePolicies(
    hotelId: string,
    actor: { id: string; role: string },
    policies: UpsertRoomEarlyFeePolicyItemInput[],
  ) {
    const roleInfo = await this.getActorHotelRole(actor, String(hotelId));
    if (!roleInfo.isManagerOrAdmin) {
      throw new ForbiddenException(
        'ONLY_HOTEL_MANAGER_CAN_SET_EARLY_FEE: Chỉ Quản lý khách sạn (MANAGER) hoặc Quản trị viên (ADMIN) mới có quyền quy định mức lệ phí Check-in sớm.',
      );
    }

    if (!Array.isArray(policies) || policies.length === 0) {
      throw new BadRequestException('Danh sách cấu hình lệ phí hạng phòng không được để trống.');
    }

    const roomRepo = this.dataSource.manager.getRepository(Room);
    const roomIds = Array.from(new Set(policies.map((p) => String(p.roomTypeId))));
    const rooms = await roomRepo.find({
      where: { id: In(roomIds), hotelId: String(hotelId) },
    });
    if (rooms.length !== roomIds.length) {
      throw new NotFoundException(
        'Một hoặc nhiều hạng phòng không tồn tại hoặc không thuộc khách sạn này.',
      );
    }
    const roomMap = new Map(rooms.map((r) => [String(r.id), r]));

    for (const item of policies) {
      const room = roomMap.get(String(item.roomTypeId))!;
      const inferred = inferRoomTierAndModestEarlyFeeDefault(room);
      const rawFee = Math.round(Number(item.earlyFeeVnd || 0));

      if (rawFee < 0 || !Number.isFinite(rawFee)) {
        throw new BadRequestException(
          `Mức lệ phí Check-in sớm của hạng "${room.name}" không hợp lệ.`,
        );
      }

      // Quy tắc 1: Hạng Standard không thu lệ phí Check-in sớm (luôn 0đ)
      if (inferred.isStandardFreeTier && (item.chargeEarlyFee || rawFee > 0)) {
        throw new BadRequestException(
          `STANDARD_TIER_MUST_BE_FREE: Hạng phòng "${room.name}" thuộc nhóm phòng Standard / Tiêu chuẩn nên không thu lệ phí Check-in sớm (phải giữ 0 ₫). Chỉ quy định thu lệ phí từ hạng Deluxe, Suite trở lên.`,
        );
      }

      // Quy tắc 2: Từ Deluxe / Suite trở lên có thể thu phí nhưng chỉ vừa phải ("tàm tạm" <= 35% giá 1 đêm)
      const effectiveCharge = inferred.isStandardFreeTier ? false : Boolean(item.chargeEarlyFee);
      const effectiveFee = effectiveCharge ? rawFee : 0;

      if (effectiveCharge && effectiveFee > inferred.maxAllowedModestFeeVnd) {
        throw new BadRequestException(
          `EARLY_FEE_TOO_HIGH: Lệ phí Check-in sớm cho hạng "${room.name}" chỉ được quy định ở mức vừa phải (tối đa ${inferred.maxAllowedModestFeeVnd.toLocaleString(
            'vi-VN',
          )} ₫ — tương đương 35% giá 1 đêm phòng).`,
        );
      }

      let existing = await this.policyRepo.findOne({
        where: {
          hotelId: String(hotelId),
          roomTypeId: String(room.id),
        },
      });

      if (!existing) {
        existing = this.policyRepo.create({
          hotelId: String(hotelId),
          roomTypeId: String(room.id),
          tierGroup: inferred.tierGroup,
          chargeEarlyFee: effectiveCharge,
          earlyFeeVnd: effectiveFee,
          policyNote: item.policyNote?.trim() || null,
          updatedByManagerId: String(actor.id),
        });
      } else {
        existing.tierGroup = inferred.tierGroup;
        existing.chargeEarlyFee = effectiveCharge;
        existing.earlyFeeVnd = effectiveFee;
        existing.policyNote =
          item.policyNote !== undefined ? item.policyNote?.trim() || null : existing.policyNote;
        existing.updatedByManagerId = String(actor.id);
      }

      await this.policyRepo.save(existing);
    }

    const updatedItems = await this.resolvePoliciesForHotelRooms(
      this.dataSource.manager,
      String(hotelId),
    );
    return {
      hotelId: String(hotelId),
      items: updatedItems,
      message: 'Đã lưu quy định mức lệ phí Check-in sớm theo hạng phòng của khách sạn!',
    };
  }

  /**
   * Tính chi tiết lệ phí Check-in sớm cho từng vé / hạng phòng trong Hóa đơn dựa trên quy định của Quản lý khách sạn.
   */
  async computeBookingEarlyCheckInFeeQuote(
    em: EntityManager,
    hotelId: string,
    lines: Array<{
      ticketId?: string | null;
      ticketLabel?: string | null;
      roomTypeId: string;
      quantity?: number;
    }>,
  ): Promise<{
    totalEarlyCheckInFeeVnd: number;
    requiresFeeCollection: boolean;
    lines: Array<{
      ticketId: string | null;
      ticketLabel: string | null;
      roomTypeId: string;
      roomTypeName: string;
      tierGroup: EarlyCheckInTierGroup;
      isStandardFreeTier: boolean;
      quantity: number;
      unitEarlyFeeVnd: number;
      lineEarlyFeeVnd: number;
      feeRuleSummary: string;
    }>;
  }> {
    const policyItems = await this.resolvePoliciesForHotelRooms(em, String(hotelId));
    const policyByRoomType = new Map(policyItems.map((p) => [String(p.roomTypeId), p]));

    let totalEarlyCheckInFeeVnd = 0;
    const computedLines = lines.map((ln) => {
      const qty = Math.max(1, Math.floor(Number(ln.quantity || 1)));
      const pol = policyByRoomType.get(String(ln.roomTypeId));
      const roomTypeName = pol?.roomTypeName || `Hạng phòng #${ln.roomTypeId}`;
      const tierGroup: EarlyCheckInTierGroup = pol?.tierGroup || 'STANDARD';
      const isStandardFreeTier = pol ? pol.isStandardFreeTier : true;
      const unitEarlyFeeVnd =
        pol && pol.chargeEarlyFee && !pol.isStandardFreeTier ? Number(pol.earlyFeeVnd || 0) : 0;
      const lineEarlyFeeVnd = unitEarlyFeeVnd * qty;
      totalEarlyCheckInFeeVnd += lineEarlyFeeVnd;

      const feeRuleSummary = isStandardFreeTier
        ? 'Hạng Standard — Miễn thu lệ phí Check-in sớm (0 ₫)'
        : unitEarlyFeeVnd > 0
          ? `Hạng ${roomTypeName} — Lệ phí Check-in sớm vừa phải do Quản lý quy định: ${unitEarlyFeeVnd.toLocaleString(
              'vi-VN',
            )} ₫/phòng`
          : `Hạng ${roomTypeName} — Quản lý đang cấu hình miễn phí Check-in sớm (0 ₫)`;

      return {
        ticketId: ln.ticketId ? String(ln.ticketId) : null,
        ticketLabel: ln.ticketLabel || null,
        roomTypeId: String(ln.roomTypeId),
        roomTypeName,
        tierGroup,
        isStandardFreeTier,
        quantity: qty,
        unitEarlyFeeVnd,
        lineEarlyFeeVnd,
        feeRuleSummary,
      };
    });

    return {
      totalEarlyCheckInFeeVnd,
      requiresFeeCollection: totalEarlyCheckInFeeVnd > 0,
      lines: computedLines,
    };
  }

  async resolvePoliciesForHotelRooms(
    em: EntityManager,
    hotelId: string,
  ): Promise<RoomTypeEarlyFeePolicyItemDto[]> {
    const rooms = await em
      .getRepository(Room)
      .find({
        where: { hotelId: String(hotelId) },
        order: { pricePerNight: 'ASC', id: 'ASC' },
      })
      .catch(() => [] as Room[]);

    const savedPolicies = await em
      .getRepository(HotelEarlyCheckInFeePolicy)
      .find({ where: { hotelId: String(hotelId) } })
      .catch(() => [] as HotelEarlyCheckInFeePolicy[]);

    const savedByRoomType = new Map(savedPolicies.map((p) => [String(p.roomTypeId), p]));

    return rooms.map((room) => {
      const inferred = inferRoomTierAndModestEarlyFeeDefault(room);
      const saved = savedByRoomType.get(String(room.id));
      const chargeEarlyFee = inferred.isStandardFreeTier
        ? false
        : saved
          ? Boolean(saved.chargeEarlyFee)
          : inferred.defaultChargeEarlyFee;
      const rawFee = saved ? Number(saved.earlyFeeVnd || 0) : inferred.defaultEarlyFeeVnd;
      const earlyFeeVnd = chargeEarlyFee
        ? Math.min(rawFee, inferred.maxAllowedModestFeeVnd || rawFee)
        : 0;

      return {
        roomTypeId: String(room.id),
        roomTypeName: room.name,
        serviceTier: String(room.serviceTier || RoomServiceTier.STANDARD),
        pricePerNight: Math.round(Number(room.pricePerNight || 0)),
        tierGroup: inferred.tierGroup,
        isStandardFreeTier: inferred.isStandardFreeTier,
        chargeEarlyFee,
        earlyFeeVnd,
        maxAllowedModestFeeVnd: inferred.maxAllowedModestFeeVnd,
        policyNote: saved?.policyNote || null,
        isConfiguredByManager: Boolean(saved),
        updatedByManagerId: saved?.updatedByManagerId || null,
      };
    });
  }
}
