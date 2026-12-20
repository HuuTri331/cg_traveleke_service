import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { assertBookingOperator } from '../bookings/services/booking-operation-policy';
import { ServiceCategory } from './entities/service-category.entity';
import { RoomService, ServiceType } from './entities/room-service.entity';
import {
  ServiceRequest,
  ServiceRequestStatus,
} from './entities/service-request.entity';
import { BookingServiceSnapshot } from './entities/booking-service-snapshot.entity';
import {
  ServiceRecoveryLog,
  RecoveryType,
} from './entities/service-recovery-log.entity';
import {
  CreateServiceCategoryDto,
  UpdateServiceCategoryDto,
  CreateRoomServiceDto,
  UpdateRoomServiceDto,
  CreateServiceRequestDto,
  UpdateServiceRequestDto,
  CreateBookingSnapshotDto,
  CreateServiceRecoveryLogDto,
  ApproveRecoveryDto,
} from './dto/services.dto';
import { OutboxService } from '../outbox/outbox.service';
import { GuestWorkService } from '../guest-work/guest-work.service';
import { PromotionCampaign, PromotionCampaignStatus } from '../promotions/entities/promotion-campaign.entity';
import { BenefitAccountStatus, BookingBenefitAccount } from '../promotions/entities/booking-benefit-account.entity';
import { BenefitLedgerEntryType, BookingBenefitLedger } from '../promotions/entities/booking-benefit-ledger.entity';
import {
  affectsServiceCharge,
  computeServiceItemPricing,
  hasCampaignEnded,
  hasRemainingCampaignBudget,
} from '../promotions/promotion-engine';
import { computeServiceReceivableProjection } from '../promotions/service-receivable-projection';
import {
  DEFAULT_MIN_INCLUDED_SERVICES,
  evaluateServicePolicyImpactOnRooms,
  isGlobalHotelComplimentaryService,
  mergeEffectiveRoomTierCatalog,
  normalizeMinIncludedServices,
} from '../rooms/room-service-tier-policy';
import { RoomServiceAssignment } from '../rooms/entities/room-service-assignment.entity';

@Injectable()
export class ServicesService {
  constructor(
    @InjectRepository(ServiceCategory)
    private readonly categoryRepo: Repository<ServiceCategory>,

    @InjectRepository(RoomService)
    private readonly roomServiceRepo: Repository<RoomService>,

    @InjectRepository(ServiceRequest)
    private readonly serviceRequestRepo: Repository<ServiceRequest>,

    @InjectRepository(BookingServiceSnapshot)
    private readonly snapshotRepo: Repository<BookingServiceSnapshot>,

    @InjectRepository(ServiceRecoveryLog)
    private readonly recoveryLogRepo: Repository<ServiceRecoveryLog>,

    private readonly dataSource: DataSource,

    @Optional()
    private readonly realtimeGateway?: RealtimeGateway,

    @Optional()
    private readonly guestWorkService?: GuestWorkService,
    @Optional()
    private readonly outboxService?: OutboxService,
  ) {}

  // ============================================================
  // SERVICE CATEGORIES
  // ============================================================

  async getAllCategories(includeInactive = false): Promise<ServiceCategory[]> {
    const where = includeInactive ? {} : { status: 'ACTIVE' as const };
    return this.categoryRepo.find({
      where,
      order: { sortOrder: 'ASC', name: 'ASC' },
      relations: ['services'],
    });
  }

  async getCategoryById(id: number): Promise<ServiceCategory> {
    const cat = await this.categoryRepo.findOne({
      where: { id },
      relations: ['services'],
    });
    if (!cat)
      throw new NotFoundException(`Danh mục dịch vụ #${id} không tồn tại`);
    return cat;
  }

  async isHotelManager(
    userId: string | number,
    hotelId: string | number,
  ): Promise<boolean> {
    const rows = await this.dataSource.query(
      `SELECT id FROM hotel_staff WHERE staff_user_id = ? AND hotel_id = ? AND staff_role IN ('MANAGER', 'QUAN_LY') AND status = 'ACTIVE' LIMIT 1`,
      [userId, hotelId],
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  async createCategory(
    dto: CreateServiceCategoryDto,
  ): Promise<ServiceCategory> {
    const cat = this.categoryRepo.create({
      code: dto.code.toUpperCase().replace(/\s+/g, '_'),
      name: dto.name,
      description: dto.description,
      icon: dto.icon,
      sortOrder: dto.sortOrder ?? 0,
      status: 'ACTIVE',
    });
    return this.categoryRepo.save(cat);
  }

  async updateCategory(
    id: number,
    dto: UpdateServiceCategoryDto,
  ): Promise<ServiceCategory> {
    const cat = await this.getCategoryById(id);
    Object.assign(cat, dto);
    return this.categoryRepo.save(cat);
  }

  async deleteCategory(id: number): Promise<{ message: string }> {
    const cat = await this.getCategoryById(id);
    await this.categoryRepo.remove(cat);
    return { message: `Đã xoá danh mục "${cat.name}"` };
  }

  // ============================================================
  // ROOM SERVICES
  // ============================================================

  async getAllRoomServices(
    hotelId?: number,
    categoryId?: number,
    includeInactive = false,
  ): Promise<RoomService[]> {
    const qb = this.roomServiceRepo
      .createQueryBuilder('rs')
      .leftJoinAndSelect('rs.category', 'cat');

    if (!includeInactive) {
      qb.where('rs.status = :status', { status: 'ACTIVE' });
    } else {
      qb.where('1 = 1');
    }

    if (hotelId) {
      qb.andWhere('(rs.hotelId = :hotelId OR rs.hotelId IS NULL)', { hotelId });
    }
    if (categoryId) {
      qb.andWhere('rs.categoryId = :categoryId', { categoryId });
    }

    return qb
      .orderBy('cat.sortOrder', 'ASC')
      .addOrderBy('rs.name', 'ASC')
      .getMany();
  }

  async getRoomServiceById(id: number): Promise<RoomService> {
    const svc = await this.roomServiceRepo.findOne({
      where: { id },
      relations: ['category'],
    });
    if (!svc) throw new NotFoundException(`Dịch vụ #${id} không tồn tại`);
    return svc;
  }

  async createRoomService(dto: CreateRoomServiceDto): Promise<RoomService> {
    const isGlobalComp = Boolean(dto.isGlobalComplimentary);
    const isComp = isGlobalComp ? true : Boolean(dto.isComplimentary ?? false);
    const resolvedBasePrice = isComp ? 0 : Math.max(0, Number(dto.basePrice ?? 0));

    if (!isComp && resolvedBasePrice <= 0) {
      throw new BadRequestException(
        'Dịch vụ có thu phí phải có đơn giá cơ bản (basePrice) lớn hơn 0đ. Nếu là quyền lợi miễn phí (chung hoặc đặc quyền theo hạng), vui lòng bật cờ miễn phí.',
      );
    }

    const svc = this.roomServiceRepo.create({
      categoryId: dto.categoryId,
      hotelId: dto.hotelId ?? null,
      roomTypeId: dto.roomTypeId ?? null,
      name: dto.name,
      description: dto.description,
      unit: dto.unit ?? 'lần',
      basePrice: resolvedBasePrice,
      isComplimentary: isComp,
      isGlobalComplimentary: isGlobalComp,
      serviceType: isComp ? ServiceType.INCLUDED : (dto.serviceType ?? ServiceType.ADD_ON),
      quotaPerBooking: dto.quotaPerBooking ?? null,
      quotaPerNight: dto.quotaPerNight ?? null,
      maxQuantity: dto.maxQuantity ?? null,
      slaMinutes: dto.slaMinutes ?? 30,
      capacityPerHour: dto.capacityPerHour ?? null,
      leadTimeHours: dto.leadTimeHours ?? 0,
      requiresApproval: dto.requiresApproval ?? false,
      departmentOwner: dto.departmentOwner ?? null,
      status: 'ACTIVE',
    });
    return this.roomServiceRepo.save(svc);
  }

  /**
   * Kiểm tra ràng buộc chặt chẽ trước khi Khóa (INACTIVE) hoặc Xóa mềm dịch vụ phòng:
   * 1. Tuyệt đối chặn nếu có bất kỳ đơn hàng nào đang sử dụng dịch vụ này mà chưa kết thúc (chưa qua thủ tục check-out trả phòng COMPLETED).
   * 2. Tuyệt đối chặn nếu dịch vụ đang nằm trong chương trình giảm giá chưa kết thúc thời gian sự kiện.
   * 3. Tuyệt đối không xóa cứng (NO HARD DELETE) một khi đã từng có hóa đơn hoàn thành hoặc chương trình giảm giá trong quá khứ.
   */
  async assertServiceCanBeLockedOrArchived(
    svc: RoomService,
    actionLabel: 'khóa' | 'xóa' | 'khóa hoặc xóa' = 'khóa hoặc xóa',
  ): Promise<{ hasHistoricalUsage: boolean }> {
    if (!this.dataSource || typeof this.dataSource.query !== 'function') {
      return { hasHistoricalUsage: false };
    }

    const unfinishedReqRows = await this.dataSource.query(
      `SELECT COUNT(DISTINCT b.id) AS cnt
       FROM service_requests sr
       INNER JOIN bookings b ON b.id = sr.booking_id
       WHERE sr.service_id = ?
         AND sr.status NOT IN ('CANCELLED', 'FAILED')
         AND (
           b.status IN ('PAYMENT_PENDING', 'PAYMENT_REVIEW', 'PENDING', 'CONFIRMED', 'CHECKED_IN', 'NO_SHOW')
           OR sr.status IN ('PENDING_APPROVAL', 'PENDING', 'ACCEPTED', 'ASSIGNED', 'IN_PROGRESS')
         )`,
      [svc.id],
    );

    const unfinishedSnapRows = await this.dataSource.query(
      `SELECT COUNT(DISTINCT b.id) AS cnt
       FROM booking_service_snapshots bss
       INNER JOIN bookings b ON b.id = bss.booking_id
       WHERE bss.service_id = ?
         AND bss.status = 'ACTIVE'
         AND b.status IN ('PAYMENT_PENDING', 'PAYMENT_REVIEW', 'PENDING', 'CONFIRMED', 'CHECKED_IN', 'NO_SHOW')`,
      [svc.id],
    );

    const unfinishedCount =
      Number(unfinishedReqRows?.[0]?.cnt || 0) + Number(unfinishedSnapRows?.[0]?.cnt || 0);

    if (unfinishedCount > 0) {
      throw new ConflictException(
        `Dịch vụ "${svc.name}" hiện đang có đơn hàng sử dụng dịch vụ vẫn chưa được kết thúc (chưa hoàn tất thủ tục check-out trả phòng) nên không thể ${actionLabel}!`,
      );
    }

    const now = new Date();
    let campaigns: PromotionCampaign[] = [];
    if (typeof this.dataSource.getRepository === 'function') {
      const promoRepo = this.dataSource.getRepository(PromotionCampaign);
      if (promoRepo && typeof promoRepo.find === 'function') {
        campaigns = await promoRepo.find(
          svc.hotelId ? { where: { hotelId: String(svc.hotelId) } } : {},
        );
      }
    }

    const serviceAppliesToCampaign = (camp: PromotionCampaign): boolean => {
      if (!affectsServiceCharge(camp)) return false;
      if (
        camp.targetScope === 'ALL_SERVICES' ||
        camp.packageConfig?.serviceSelectionMode === 'ALL_ROOM_SERVICES'
      ) {
        return true;
      }
      const targetIds = Array.isArray(camp.targetServiceIds)
        ? camp.targetServiceIds.map((id) => String(id))
        : [];
      return targetIds.includes(String(svc.id));
    };

    const nonTerminalStatuses = new Set([
      'DRAFT',
      'SUBMITTED',
      'APPROVED',
      'SCHEDULED',
      'ACTIVE',
      'PAUSED',
    ]);

    const activeOrUnendedPromos = campaigns.filter(
      (c) =>
        nonTerminalStatuses.has(String(c.status)) &&
        !hasCampaignEnded(c, now) &&
        serviceAppliesToCampaign(c),
    );

    if (activeOrUnendedPromos.length > 0) {
      const promoNames = activeOrUnendedPromos.map((c) => c.name || c.code).join(', ');
      throw new ConflictException(
        `Dịch vụ "${svc.name}" đang được áp dụng trong chương trình giảm giá "${promoNames}" vẫn đang diễn ra / chưa kết thúc thời gian sự kiện nên không thể ${actionLabel}!`,
      );
    }

    const pastReqRows = await this.dataSource.query(
      `SELECT COUNT(*) AS cnt FROM service_requests WHERE service_id = ?`,
      [svc.id],
    );
    const pastSnapRows = await this.dataSource.query(
      `SELECT COUNT(*) AS cnt FROM booking_service_snapshots WHERE service_id = ?`,
      [svc.id],
    );
    const pastPromosCount = campaigns.filter((c) => serviceAppliesToCampaign(c)).length;

    const hasHistoricalUsage =
      Number(pastReqRows?.[0]?.cnt || 0) > 0 ||
      Number(pastSnapRows?.[0]?.cnt || 0) > 0 ||
      pastPromosCount > 0;

    return { hasHistoricalUsage };
  }

  /**
   * Xem trước hoặc kiểm tra các hạng phòng bị tụt dưới mức tối thiểu dịch vụ đã bao gồm
   * khi ngừng cung cấp dịch vụ, gỡ quyền miễn phí chung hoặc chuyển dịch vụ sang thu phí.
   */
  async previewServicePolicyImpact(
    id: number,
    proposed?: Partial<UpdateRoomServiceDto>,
  ) {
    const svc = await this.getRoomServiceById(id);
    if (!this.dataSource || typeof this.dataSource.query !== 'function') {
      return {
        serviceId: svc.id,
        minIncludedServices: DEFAULT_MIN_INCLUDED_SERVICES,
        affectedRooms: [],
        violatingRooms: [],
      };
    }

    const nextIsGlobalComp =
      proposed?.isGlobalComplimentary !== undefined
        ? Boolean(proposed.isGlobalComplimentary)
        : Boolean(svc.isGlobalComplimentary);
    const nextIsComp = nextIsGlobalComp
      ? true
      : proposed?.isComplimentary !== undefined
        ? Boolean(proposed.isComplimentary)
        : Boolean(svc.isComplimentary);
    const nextStatus = proposed?.status ?? svc.status;
    const nextBasePrice = nextIsComp
      ? 0
      : Number(proposed?.basePrice !== undefined ? proposed.basePrice : svc.basePrice);

    const forceConvertToPaid =
      Boolean(svc.isComplimentary) && !nextIsComp && nextBasePrice > 0;

    // Xác định danh sách khách sạn cần kiểm tra
    const hotelIdsToCheck: string[] = [];
    if (svc.hotelId !== null && svc.hotelId !== undefined) {
      hotelIdsToCheck.push(String(svc.hotelId));
    } else {
      const hotelRows = await this.dataSource
        .query(
          `SELECT DISTINCT r.hotel_id AS hotelId
           FROM rooms r
           LEFT JOIN room_service_assignments rsa ON rsa.room_id = r.id
           WHERE r.deleted_at IS NULL
             AND r.status = 'AVAILABLE'
             AND (rsa.service_id = ? OR ? = 1)`,
          [svc.id, svc.isGlobalComplimentary ? 1 : 0],
        )
        .catch(() => []);
      for (const hr of Array.isArray(hotelRows) ? hotelRows : []) {
        if (hr?.hotelId !== undefined && hr?.hotelId !== null) {
          hotelIdsToCheck.push(String(hr.hotelId));
        }
      }
    }

    const allAffectedRooms: ReturnType<typeof evaluateServicePolicyImpactOnRooms>['affectedRooms'] = [];
    const allViolatingRooms: ReturnType<typeof evaluateServicePolicyImpactOnRooms>['violatingRooms'] = [];
    let representativeMin: 2 | 3 = DEFAULT_MIN_INCLUDED_SERVICES;

    for (const hid of hotelIdsToCheck) {
      const roomRows = await this.dataSource
        .query(
          `SELECT id, name FROM rooms WHERE hotel_id = ? AND deleted_at IS NULL AND status = 'AVAILABLE' ORDER BY id ASC`,
          [hid],
        )
        .catch(() => []);
      const validRooms = (Array.isArray(roomRows) ? roomRows : []).filter(
        (r: any) => r && r.id !== undefined && typeof r.name === 'string' && r.name.trim().length > 0,
      );
      if (validRooms.length === 0) continue;

      const settingRows = await this.dataSource
        .query(
          `SELECT min_included_services AS minIncludedServices FROM hotel_business_settings WHERE hotel_id = ? LIMIT 1`,
          [hid],
        )
        .catch(() => []);
      const minIncluded =
        Array.isArray(settingRows) && settingRows[0]?.minIncludedServices !== undefined
          ? normalizeMinIncludedServices(settingRows[0].minIncludedServices)
          : DEFAULT_MIN_INCLUDED_SERVICES;
      representativeMin = minIncluded;

      const svcRows = await this.dataSource
        .query(
          `SELECT id, hotel_id AS hotelId, name, unit, base_price AS basePrice,
                  is_complimentary AS isComplimentary, is_global_complimentary AS isGlobalComplimentary,
                  service_type AS serviceType, status
           FROM room_services
           WHERE hotel_id = ? OR hotel_id IS NULL`,
          [hid],
        )
        .catch(() => []);
      const servicesBefore: RoomService[] = (Array.isArray(svcRows) ? svcRows : [])
        .filter((r: any) => r && r.id !== undefined && typeof r.name === 'string')
        .map((r: any) => ({
          ...r,
          id: Number(r.id),
          basePrice: Number(r.basePrice || 0),
          isComplimentary: Boolean(Number(r.isComplimentary ?? 0)),
          isGlobalComplimentary: Boolean(Number(r.isGlobalComplimentary ?? 0)),
        }));
      if (servicesBefore.length === 0) continue;

      const servicesAfter: RoomService[] = servicesBefore.map((item) =>
        Number(item.id) === Number(svc.id)
          ? ({
              ...item,
              status: nextStatus,
              isComplimentary: nextIsComp,
              isGlobalComplimentary: nextIsGlobalComp,
              basePrice: nextBasePrice,
            } as RoomService)
          : item,
      );

      const roomIds = validRooms.map((r: any) => Number(r.id));
      const placeholders = roomIds.map(() => '?').join(',');
      const rsaRows = await this.dataSource
        .query(
          `SELECT room_id AS roomId, service_id AS serviceId, is_complimentary AS isComplimentary,
                  offer_mode AS offerMode, included_quantity AS includedQuantity,
                  quota_cycle AS quotaCycle, allow_extra_purchase AS allowExtraPurchase,
                  custom_price AS customPrice, version
           FROM room_service_assignments
           WHERE room_id IN (${placeholders})`,
          roomIds,
        )
        .catch(() => []);

      const assignmentsByRoomId = new Map<string, RoomServiceAssignment[]>();
      for (const a of Array.isArray(rsaRows) ? rsaRows : []) {
        if (!a || a.roomId === undefined || a.serviceId === undefined) continue;
        const rKey = String(a.roomId);
        if (!assignmentsByRoomId.has(rKey)) assignmentsByRoomId.set(rKey, []);
        assignmentsByRoomId.get(rKey)!.push({
          roomId: Number(a.roomId),
          serviceId: Number(a.serviceId),
          isComplimentary: Boolean(Number(a.isComplimentary ?? 0)),
          offerMode: a.offerMode || undefined,
          includedQuantity: a.includedQuantity !== null && a.includedQuantity !== undefined ? Number(a.includedQuantity) : null,
          quotaCycle: a.quotaCycle || null,
          allowExtraPurchase: Boolean(Number(a.allowExtraPurchase ?? 0)),
          customPrice: a.customPrice !== null && a.customPrice !== undefined ? Number(a.customPrice) : null,
          version: Number(a.version ?? 1),
        } as RoomServiceAssignment);
      }

      const evalResult = evaluateServicePolicyImpactOnRooms({
        hotelId: hid,
        minIncludedServices: minIncluded,
        rooms: validRooms,
        allServicesBefore: servicesBefore,
        allServicesAfter: servicesAfter,
        assignmentsByRoomId,
        mutatedServiceId: Number(svc.id),
        forceConvertMutatedAssignmentsToPaid: forceConvertToPaid,
      });

      allAffectedRooms.push(...evalResult.affectedRooms);
      allViolatingRooms.push(...evalResult.violatingRooms);
    }

    return {
      serviceId: svc.id,
      serviceName: svc.name,
      minIncludedServices: representativeMin,
      affectedRooms: allAffectedRooms,
      violatingRooms: allViolatingRooms,
    };
  }

  private async assertNoRoomDropsBelowMinimumIncluded(
    svc: RoomService,
    proposed: Partial<UpdateRoomServiceDto>,
  ): Promise<void> {
    const wasGlobal = Boolean(svc.isGlobalComplimentary);
    const wasComp = Boolean(svc.isComplimentary);
    const wasActive = !svc.status || svc.status === 'ACTIVE';

    const nextGlobal =
      proposed.isGlobalComplimentary !== undefined
        ? Boolean(proposed.isGlobalComplimentary)
        : wasGlobal;
    const nextComp = nextGlobal
      ? true
      : proposed.isComplimentary !== undefined
        ? Boolean(proposed.isComplimentary)
        : wasComp;
    const nextStatus = proposed.status ?? svc.status;

    const mayReduceIncludedCount =
      (wasActive && nextStatus === 'INACTIVE') ||
      (wasGlobal && !nextGlobal) ||
      (wasComp && !nextComp);

    if (!mayReduceIncludedCount) return;

    const impact = await this.previewServicePolicyImpact(svc.id, proposed);
    if (impact.violatingRooms.length > 0) {
      const details = impact.violatingRooms
        .map(
          (r) =>
            `"${r.roomName}" (còn ${r.includedAfter}/${r.minRequired} dịch vụ đã gồm, thiếu ${r.missingCount})`,
        )
        .join(', ');
      throw new ConflictException(
        `MIN_INCLUDED_SERVICES_VIOLATION: Thay đổi dịch vụ "${svc.name}" sẽ làm các hạng phòng sau xuống dưới mức tối thiểu dịch vụ đã bao gồm: ${details}. Vui lòng bổ sung dịch vụ thay thế cho hạng phòng trước.`,
      );
    }
  }

  async updateRoomService(
    id: number,
    dto: UpdateRoomServiceDto,
  ): Promise<RoomService> {
    const svc = await this.getRoomServiceById(id);
    if (dto.status === 'INACTIVE') {
      await this.assertServiceCanBeLockedOrArchived(svc, 'khóa');
    }

    const nextIsGlobalComp =
      dto.isGlobalComplimentary !== undefined
        ? Boolean(dto.isGlobalComplimentary)
        : Boolean(svc.isGlobalComplimentary);
    const nextIsComp = nextIsGlobalComp
      ? true
      : dto.isComplimentary !== undefined
        ? Boolean(dto.isComplimentary)
        : Boolean(svc.isComplimentary);
    const nextBasePrice = nextIsComp
      ? 0
      : Number(dto.basePrice !== undefined ? dto.basePrice : svc.basePrice);

    if (!nextIsComp && (!Number.isFinite(nextBasePrice) || nextBasePrice <= 0)) {
      throw new BadRequestException(
        'Dịch vụ có thu phí phải có đơn giá cơ bản (basePrice) lớn hơn 0đ.',
      );
    }

    await this.assertNoRoomDropsBelowMinimumIncluded(svc, {
      ...dto,
      isGlobalComplimentary: nextIsGlobalComp,
      isComplimentary: nextIsComp,
      basePrice: nextBasePrice,
    });

    const convertedFromFreeToPaid =
      Boolean(svc.isComplimentary) && !nextIsComp && nextBasePrice > 0;
    const removedGlobalFlag =
      Boolean(svc.isGlobalComplimentary) && !nextIsGlobalComp;

    Object.assign(svc, {
      ...dto,
      isGlobalComplimentary: nextIsGlobalComp,
      isComplimentary: nextIsComp,
      basePrice: nextBasePrice,
      serviceType: nextIsComp
        ? ServiceType.INCLUDED
        : dto.serviceType && dto.serviceType !== ServiceType.INCLUDED
          ? dto.serviceType
          : ServiceType.ADD_ON,
    });

    const saved = await this.roomServiceRepo.save(svc);

    // Mục 01.3.4: Dịch vụ mới chuyển sang thu tiền phải được quản lý chọn rõ ở hạng được bán (không tự biến quyền miễn phí cũ thành món thu tiền âm thầm)
    if (
      (convertedFromFreeToPaid || removedGlobalFlag) &&
      this.dataSource &&
      typeof this.dataSource.query === 'function'
    ) {
      if (convertedFromFreeToPaid) {
        await this.dataSource
          .query(
            `DELETE FROM room_service_assignments
             WHERE service_id = ? AND is_complimentary = 1`,
            [saved.id],
          )
          .catch(() => undefined);
      } else if (removedGlobalFlag) {
        await this.dataSource
          .query(
            `DELETE FROM room_service_assignments
             WHERE service_id = ? AND offer_mode = 'GLOBAL_INCLUDED'`,
            [saved.id],
          )
          .catch(() => undefined);
      }
    }

    return saved;
  }

  async deleteRoomService(id: number): Promise<{
    lockedInsteadOfDeleted: boolean;
    hadHistoricalUsage: boolean;
    status: 'INACTIVE';
    message: string;
  }> {
    const svc = await this.getRoomServiceById(id);
    const { hasHistoricalUsage } = await this.assertServiceCanBeLockedOrArchived(svc, 'xóa');
    await this.assertNoRoomDropsBelowMinimumIncluded(svc, { status: 'INACTIVE' });

    // Tuyệt đối KHÔNG xóa cứng (NO HARD DELETE): chuyển dịch vụ sang trạng thái Khóa / Tạm ngưng (INACTIVE)
    // để bảo toàn nguyên vẹn toàn bộ hóa đơn lịch sử hoàn thành và lịch sử chương trình giảm giá.
    svc.status = 'INACTIVE';
    await this.roomServiceRepo.save(svc);

    return {
      lockedInsteadOfDeleted: true,
      hadHistoricalUsage: hasHistoricalUsage,
      status: 'INACTIVE',
      message: hasHistoricalUsage
        ? `Dịch vụ "${svc.name}" đã từng được sử dụng trong đơn hàng hoàn thành / chương trình giảm giá trong quá khứ nên hệ thống không xóa cứng mà đã chuyển sang trạng thái Khóa (Tạm ngưng phục vụ) để bảo toàn toàn bộ thông tin hóa đơn lịch sử.`
        : `Đã khóa / ngừng phục vụ dịch vụ "${svc.name}" an toàn (không xóa cứng).`,
    };
  }

  // ============================================================
  // SERVICE REQUESTS & LIFECYCLE WORKFLOW
  // Lifecycle: PENDING -> ACCEPTED -> ASSIGNED -> IN_PROGRESS -> COMPLETED -> CONFIRMED
  //                                                          -> FAILED -> RECOVERY
  // ============================================================

  async getServiceRequestsByBooking(
    bookingId: number,
    user?: User,
  ): Promise<ServiceRequest[]> {
    let isNonManagerEmployee = false;
    let bookingHandledBy: string | null = null;
    if (user && user.role !== 'ADMIN') {
      const [booking] = await this.dataSource.query(
        'SELECT id, user_id AS userId, hotel_id AS hotelId, handled_by AS handledBy FROM bookings WHERE id = ? LIMIT 1',
        [bookingId],
      );
      if (!booking) {
        throw new NotFoundException(`Booking #${bookingId} không tồn tại`);
      }
      bookingHandledBy = booking.handledBy !== undefined && booking.handledBy !== null ? String(booking.handledBy) : null;
      if (user.role === 'CUSTOMER' && String(booking.userId) !== String(user.id)) {
        throw new ForbiddenException(
          'Bạn không có quyền truy cập yêu cầu dịch vụ của booking này.',
        );
      }
      if (user.role === 'EMPLOYEE') {
        const [staff] = await this.dataSource.query(
          'SELECT id, staff_role AS staffRole FROM hotel_staff WHERE staff_user_id = ? AND hotel_id = ? AND status = "ACTIVE" LIMIT 1',
          [user.id, booking.hotelId],
        );
        if (!staff) {
          throw new ForbiddenException(
            'Bạn không có quyền quản lý dịch vụ tại khách sạn của booking này.',
          );
        }
        if (staff.staffRole && String(staff.staffRole) !== 'MANAGER') {
          isNonManagerEmployee = true;
        }
      }
    }

    const list = await this.serviceRequestRepo.find({
      where: { bookingId },
      relations: ['service', 'service.category'],
      order: { createdAt: 'DESC' },
    });

    if (user && user.role === 'EMPLOYEE' && isNonManagerEmployee) {
      const isPrimaryHandler = bookingHandledBy !== null && String(bookingHandledBy) === String(user.id);
      const isAssignedToAnyRequest = list.some(
        (r) => r.assignedTo !== undefined && r.assignedTo !== null && String(r.assignedTo) === String(user.id),
      );
      if (!isPrimaryHandler && !isAssignedToAnyRequest && bookingHandledBy !== null) {
        let hasActiveGrantOrTask = false;
        if (typeof this.dataSource?.query === 'function') {
          const grantRows = await this.dataSource
            .query(
              `SELECT id FROM booking_coverage_grants
               WHERE booking_id = ? AND delegate_staff_id = ? AND status = 'ACTIVE' AND start_at <= NOW() AND end_at > NOW() LIMIT 1`,
              [bookingId, user.id],
            )
            .catch(() => []);
          const taskRows = await this.dataSource
            .query(
              `SELECT id FROM guest_work_tasks
               WHERE booking_id = ? AND (assigned_staff_id = ? OR active_executor_id = ?) AND status IN ('ASSIGNED', 'ACCEPTED', 'IN_PROGRESS') LIMIT 1`,
              [bookingId, user.id, user.id],
            )
            .catch(() => []);
          hasActiveGrantOrTask =
            (Array.isArray(grantRows) && grantRows.length > 0) ||
            (Array.isArray(taskRows) && taskRows.length > 0);
        }
        if (!hasActiveGrantOrTask) {
          throw new ForbiddenException(
            'EMPLOYEE_NOT_ASSIGNED_TO_BOOKING: Nhân viên chỉ được xem yêu cầu dịch vụ của đơn đặt phòng đang phụ trách, được ủy quyền hoặc có nhiệm vụ được giao.',
          );
        }
      }
    }

    const enriched = await this.enrichServiceRequestsWithSettlement(list);
    if (user && user.role === 'CUSTOMER') {
      return enriched.map((r) =>
        Object.assign(r, {
          recoveryAction: null,
          recoveryCost: null,
          assignedTo: null,
        }),
      );
    }
    return enriched;
  }

  // Lỗi 14: Nguồn sự thật thống nhất cho số tiền/suất đã cấn trừ và số tiền còn phải thu trên từng ServiceRequest
  private async enrichServiceRequestsWithSettlement(requests: ServiceRequest[]): Promise<ServiceRequest[]> {
    if (!requests.length || typeof this.dataSource?.getRepository !== 'function') return requests;
    const ledgerRepo = this.dataSource.getRepository(BookingBenefitLedger);
    if (!ledgerRepo || typeof ledgerRepo.find !== 'function') return requests;

    const reqIds = requests.map((r) => String(r.id));
    let ledgers: BookingBenefitLedger[] = [];
    try {
      ledgers = await ledgerRepo.find({
        where: {
          serviceRequestId: In(reqIds),
          entryType: In([BenefitLedgerEntryType.REDEEM, BenefitLedgerEntryType.REVERSAL]),
        },
      });
    } catch {
      return requests;
    }

    return requests.map((r) => {
      const proj = computeServiceReceivableProjection(r, ledgers);
      return Object.assign(r, {
        grossTotal: proj.grossTotal,
        directDiscountAmount: proj.directDiscountAmount,
        netTotal: proj.netTotal,
        creditsApplied: proj.creditsApplied,
        redeemedAmount: proj.redeemedAmount,
        redeemedQuota: proj.redeemedQuota,
        cashPaid: proj.cashPaid,
        amountDue: proj.amountDue,
        remainingPayable: proj.remainingPayable,
        settlementStatus: proj.settlementStatus,
      });
    });
  }

  async getAllServiceRequests(
    filters?: {
      status?: string;
      assignedTo?: number;
      hotelId?: number;
    },
    actor?: User,
  ): Promise<ServiceRequest[]> {
    const qb = this.serviceRequestRepo
      .createQueryBuilder('sr')
      .leftJoinAndSelect('sr.service', 'svc')
      .leftJoinAndSelect('svc.category', 'cat')
      .leftJoin('bookings', 'b', 'b.id = sr.booking_id');

    if (filters?.status) {
      qb.andWhere('sr.status = :status', { status: filters.status });
    }
    if (filters?.assignedTo) {
      qb.andWhere('sr.assignedTo = :assignedTo', {
        assignedTo: filters.assignedTo,
      });
    }
    if (filters?.hotelId) {
      qb.andWhere('(svc.hotelId = :hotelId OR b.hotel_id = :hotelId)', {
        hotelId: filters.hotelId,
      });
    }

    if (actor && actor.role === 'EMPLOYEE') {
      if (filters?.hotelId && typeof this.dataSource?.query === 'function') {
        const [staff] = await this.dataSource.query(
          'SELECT id FROM hotel_staff WHERE staff_user_id = ? AND hotel_id = ? AND status = "ACTIVE" LIMIT 1',
          [actor.id, filters.hotelId],
        );
        if (!staff) {
          throw new ForbiddenException(
            'CROSS_HOTEL_FORBIDDEN: Bạn không thuộc nhân sự đang hoạt động tại khách sạn này.',
          );
        }
      }
      qb.andWhere(
        `(svc.hotelId IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = :staffUserId AND status = "ACTIVE") OR b.hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = :staffUserId AND status = "ACTIVE"))
         AND (
           EXISTS (SELECT 1 FROM hotel_staff hs_m WHERE hs_m.hotel_id = b.hotel_id AND hs_m.staff_user_id = :staffUserId AND hs_m.staff_role = "MANAGER" AND hs_m.status = "ACTIVE")
           OR b.handled_by = :staffUserId
           OR sr.assigned_to = :staffUserId
           OR EXISTS (SELECT 1 FROM booking_coverage_grants bcg WHERE bcg.booking_id = b.id AND bcg.delegate_staff_id = :staffUserId AND bcg.status = "ACTIVE" AND bcg.start_at <= NOW() AND bcg.end_at > NOW())
         )`,
        { staffUserId: actor.id },
      );
    }

    const list = await qb.orderBy('sr.createdAt', 'DESC').getMany();
    return this.enrichServiceRequestsWithSettlement(list);
  }

  private async assertServiceRequestOperator(em: any, req: ServiceRequest, actor?: User) {
    if (!actor || actor.role === 'ADMIN') return;
    const queryFn = typeof em?.query === 'function' ? em.query.bind(em) : this.dataSource.query.bind(this.dataSource);
    const [booking] = await queryFn(
      'SELECT id, user_id AS userId, hotel_id AS hotelId, handled_by AS handledBy, status FROM bookings WHERE id = ? LIMIT 1',
      [req.bookingId],
    );
    if (!booking) {
      throw new NotFoundException(`Booking #${req.bookingId} của phiếu dịch vụ không tồn tại`);
    }
    await assertBookingOperator(
      typeof em?.query === 'function' ? em : this.dataSource.manager,
      booking as any,
      { id: String(actor.id), role: actor.role },
      'SERVICE_REQUEST',
    );
  }

  async createServiceRequest(
    dto: CreateServiceRequestDto,
    user?: User,
  ): Promise<ServiceRequest> {
    const service = await this.getRoomServiceById(dto.serviceId);

    // Verify booking exists and authorization (Hotel-First + A->B Task Scope)
    const [booking] = await this.dataSource.query(
      'SELECT id, user_id AS userId, hotel_id AS hotelId, handled_by AS handledBy, status, booking_source AS bookingSource FROM bookings WHERE id = ? LIMIT 1',
      [dto.bookingId],
    );
    if (!booking) {
      throw new NotFoundException(`Booking #${dto.bookingId} không tồn tại`);
    }
    if ((dto as any)?.hotelId !== undefined && String((dto as any).hotelId) !== String(booking.hotelId)) {
      throw new ForbiddenException('hotelId truyền lên không khớp với khách sạn thực tế sở hữu đơn đặt phòng.');
    }
    // P1-18: Chặn tạo dịch vụ khi booking online ở PAYMENT_PENDING, PAYMENT_REVIEW hoặc đã đóng
    if (
      [
        'PAYMENT_PENDING',
        'PAYMENT_REVIEW',
        'CANCELLED',
        'REJECTED',
        'PAYMENT_EXPIRED',
        'CLOSED_NO_SHOW',
        'COMPLETED',
      ].includes(String(booking.status))
    ) {
      throw new ConflictException(`BOOKING_ENTITLEMENT_NOT_COMMITTED: Không thể tạo yêu cầu dịch vụ cho đơn đặt phòng ở trạng thái ${booking.status}.`);
    }

    const isWebsiteBooking = !booking.bookingSource || String(booking.bookingSource) === 'WEBSITE';
    if (isWebsiteBooking && typeof this.dataSource.query === 'function') {
      const entitlementRows = await this.dataSource.query(
        `SELECT
           EXISTS(SELECT 1 FROM payment_transactions WHERE booking_id = ? AND status = 'PAID') AS hasPaidTx,
           EXISTS(SELECT 1 FROM payment_transactions WHERE booking_id = ?) AS hasAnyTx,
           EXISTS(SELECT 1 FROM booking_holds WHERE booking_id = ? AND status = 'COMMITTED') AS hasCommittedHold,
           EXISTS(SELECT 1 FROM booking_holds WHERE booking_id = ?) AS hasAnyHold`,
        [booking.id, booking.id, booking.id, booking.id],
      );
      if (Array.isArray(entitlementRows) && entitlementRows.length > 0) {
        const ent = entitlementRows[0];
        if (
          ent &&
          (ent.hasPaidTx !== undefined || ent.hasCommittedHold !== undefined) &&
          (Number(ent.hasPaidTx) === 0 || Number(ent.hasCommittedHold) === 0)
        ) {
          throw new ConflictException(
            'BOOKING_ENTITLEMENT_NOT_COMMITTED: Đơn đặt phòng trực tuyến chưa hoàn tất thanh toán PAID và giữ phòng COMMITTED.',
          );
        }
      }
    }

    if (user && user.role !== 'ADMIN') {
      if (user.role === 'CUSTOMER' && String(booking.userId) !== String(user.id)) {
        throw new ForbiddenException(
          'Bạn không thể tạo yêu cầu dịch vụ cho đơn đặt phòng của khách khác.',
        );
      }
      if (user.role === 'EMPLOYEE') {
        // Lỗi 27: Bắt buộc kiểm tra quyền thao tác booking theo phạm vi công việc SERVICE_REQUEST (A/B coverage hoặc Manager)
        await assertBookingOperator(
          this.dataSource.manager,
          booking as any,
          { id: String(user.id), role: user.role },
          'SERVICE_REQUEST',
        );
      }
    }

    if (service.hotelId && String(service.hotelId) !== String(booking.hotelId)) {
      throw new BadRequestException('Dịch vụ này không thuộc khách sạn của booking.');
    }

    // P1-19: Kiểm tra điều kiện hợp lệ của dịch vụ (ServiceEligibilityPolicy)
    if (service.status && String(service.status) !== 'ACTIVE') {
      throw new ConflictException('SERVICE_INACTIVE: Dịch vụ hiện đang tạm ngưng phục vụ.');
    }

    const quantity = dto.quantity ?? 1;
    if (service.maxQuantity && Number(service.maxQuantity) > 0 && quantity > Number(service.maxQuantity)) {
      throw new BadRequestException(
        `MAX_QUANTITY_EXCEEDED: Số lượng yêu cầu (${quantity}) vượt quá giới hạn tối đa mỗi lần đặt (${service.maxQuantity}).`,
      );
    }

    const scheduledAt = dto.scheduledAt
      ? new Date(dto.scheduledAt)
      : new Date();
    if (Number.isNaN(scheduledAt.getTime())) {
      throw new BadRequestException('Thời gian hẹn phục vụ (scheduledAt) không hợp lệ.');
    }

    if (dto.scheduledAt && service.leadTimeHours && Number(service.leadTimeHours) > 0) {
      const minScheduledTime = Date.now() + Number(service.leadTimeHours) * 3600000 - 60000;
      if (scheduledAt.getTime() < minScheduledTime) {
        throw new BadRequestException(
          `LEAD_TIME_VIOLATION: Dịch vụ "${service.name}" yêu cầu đặt trước ít nhất ${service.leadTimeHours} giờ.`,
        );
      }
    }

    if (service.capacityPerHour && Number(service.capacityPerHour) > 0 && typeof this.dataSource.query === 'function') {
      const slotStart = new Date(scheduledAt);
      slotStart.setMinutes(0, 0, 0);
      const slotEnd = new Date(slotStart.getTime() + 3600000);
      const capRows = await this.dataSource.query(
        `SELECT COALESCE(SUM(quantity), 0) AS usedQty
         FROM service_requests
         WHERE service_id = ?
           AND status NOT IN ('CANCELLED', 'FAILED')
           AND scheduled_at >= ? AND scheduled_at < ?`,
        [service.id, slotStart, slotEnd],
      );
      const usedQty = Array.isArray(capRows) && capRows[0] ? Number(capRows[0].usedQty || 0) : 0;
      if (usedQty + quantity > Number(service.capacityPerHour)) {
        throw new ConflictException(
          `CAPACITY_EXCEEDED: Khung giờ phục vụ này chỉ còn ${Math.max(0, Number(service.capacityPerHour) - usedQty)} suất khả dụng.`,
        );
      }
    }

    // Mục 01.6 (Luồng E — Trong kỳ ở): Đối chiếu trước với quyền đã mua/đã tặng trên snapshot của vé,
    // không tính tiền lần hai cho phần suất khách đã được bao gồm hoặc đã trả trước.
    let activeSnapshot: BookingServiceSnapshot | null = null;
    if (this.snapshotRepo && typeof this.snapshotRepo.findOne === 'function') {
      activeSnapshot = await this.snapshotRepo
        .findOne({
          where: {
            bookingId: dto.bookingId,
            serviceId: dto.serviceId,
            status: 'ACTIVE',
          },
        })
        .catch(() => null);
    }

    let coveredBySnapshot = 0;
    let payableQuantity = service.isComplimentary ? 0 : quantity;
    if (activeSnapshot) {
      const isUnlimitedIncluded =
        activeSnapshot.offerMode === 'GLOBAL_INCLUDED' ||
        activeSnapshot.offerMode === 'INCLUDED_ALL' ||
        (Boolean(activeSnapshot.isComplimentary) &&
          activeSnapshot.quotaCycle === 'UNLIMITED');
      if (isUnlimitedIncluded) {
        coveredBySnapshot = quantity;
        payableQuantity = 0;
      } else {
        const entitledUnits =
          Math.max(0, Number(activeSnapshot.quotaIncluded || 0)) +
          Math.max(0, Number(activeSnapshot.quantity || 0));
        const usedUnits = Math.max(0, Number(activeSnapshot.quotaUsed || 0));
        const remainingUnits = Math.max(0, entitledUnits - usedUnits);
        coveredBySnapshot = Math.min(quantity, remainingUnits);
        payableQuantity = Math.max(0, quantity - coveredBySnapshot);
      }
    }

    let bookingRoomId: string | undefined = undefined;
    let bookingRoomQty = 1;
    let bookingStayNights = 1;
    let effectiveUnitPrice = service.isComplimentary ? 0 : Number(service.basePrice || 0);
    if (typeof this.dataSource?.query === 'function') {
      const brRows = await this.dataSource
        .query(
          `SELECT room_id AS roomId, quantity AS quantity, nights AS nights
           FROM booking_rooms WHERE booking_id = ? LIMIT 1`,
          [booking.id],
        )
        .catch(() => []);
      if (Array.isArray(brRows) && brRows[0]?.roomId !== undefined && brRows[0]?.roomId !== null) {
        bookingRoomId = String(brRows[0].roomId);
        bookingRoomQty = Math.max(1, Number(brRows[0].quantity || 1));
        bookingStayNights = Math.max(1, Number(brRows[0].nights || 1));
      }

      if (payableQuantity > 0 && bookingRoomId) {
        const roomAssignmentRows = await this.dataSource
          .query(
            `SELECT service_id AS serviceId, is_complimentary AS isComplimentary,
                    offer_mode AS offerMode, included_quantity AS includedQuantity,
                    quota_cycle AS quotaCycle, allow_extra_purchase AS allowExtraPurchase,
                    custom_price AS customPrice
             FROM room_service_assignments
             WHERE room_id = ?`,
            [bookingRoomId],
          )
          .catch(() => []);
        const validAssignRows = (Array.isArray(roomAssignmentRows) ? roomAssignmentRows : []).filter(
          (r: any) => r && r.serviceId !== undefined,
        );
        if (validAssignRows.length > 0) {
          const matchedAssign = validAssignRows.find(
            (r: any) => Number(r.serviceId) === Number(service.id),
          );
          if (!matchedAssign && !isGlobalHotelComplimentaryService(service)) {
            throw new BadRequestException(
              `SERVICE_NOT_OFFERED_FOR_ROOM: Dịch vụ "${service.name}" không được cung cấp cho hạng phòng của đơn đặt phòng này.`,
            );
          }
          if (matchedAssign) {
            const mode = matchedAssign.offerMode;
            if (
              matchedAssign.customPrice !== null &&
              matchedAssign.customPrice !== undefined &&
              Number(matchedAssign.customPrice) > 0
            ) {
              effectiveUnitPrice = Number(matchedAssign.customPrice);
            }

            // Nếu đơn chưa có dòng BookingServiceSnapshot cho dịch vụ này nhưng hạng phòng (VD: Suite)
            // có hỗ trợ tặng sẵn N suất đầu miễn phí (INCLUDED_QUOTA), tự động trừ định mức miễn phí còn lại trước
            // rồi mới tính tiền & áp giảm giá khuyến mãi cho phần suất mua thêm vượt định mức!
            if (!activeSnapshot) {
              if (mode === 'GLOBAL_INCLUDED' || mode === 'INCLUDED_ALL') {
                coveredBySnapshot = quantity;
                payableQuantity = 0;
              } else if (
                mode === 'INCLUDED_QUOTA' &&
                Number(matchedAssign.includedQuantity || 0) > 0
              ) {
                const perRoomFree =
                  String(matchedAssign.quotaCycle) === 'PER_STAY'
                    ? Number(matchedAssign.includedQuantity)
                    : Number(matchedAssign.includedQuantity) * bookingStayNights;
                const totalFreeQuota = perRoomFree * bookingRoomQty;
                const priorReqRows = await this.dataSource
                  .query(
                    `SELECT COALESCE(SUM(quantity), 0) AS priorQty
                     FROM service_requests
                     WHERE booking_id = ? AND service_id = ? AND status NOT IN ('CANCELLED', 'FAILED')`,
                    [booking.id, service.id],
                  )
                  .catch(() => []);
                const priorUsed =
                  Array.isArray(priorReqRows) && priorReqRows[0]
                    ? Math.max(0, Number(priorReqRows[0].priorQty || 0))
                    : 0;
                const remainingTierFree = Math.max(0, totalFreeQuota - priorUsed);
                const coveredByTier = Math.min(payableQuantity, remainingTierFree);
                coveredBySnapshot += coveredByTier;
                payableQuantity = Math.max(0, payableQuantity - coveredByTier);
              }
            }

            if (payableQuantity > 0) {
              const isIntrinsicPaidSvc =
                !Boolean(service.isComplimentary) &&
                !Boolean(service.isGlobalComplimentary) &&
                effectiveUnitPrice > 0;
              const hasExplicitAllowExtra =
                matchedAssign.allowExtraPurchase !== null &&
                matchedAssign.allowExtraPurchase !== undefined;
              const canBuyExtra =
                mode === 'PAID_ADDON' ||
                (mode === 'INCLUDED_QUOTA' &&
                  (isIntrinsicPaidSvc ||
                    (hasExplicitAllowExtra &&
                      Boolean(Number(matchedAssign.allowExtraPurchase))))) ||
                (!mode && !Boolean(Number(matchedAssign.isComplimentary ?? 0)));
              if (!canBuyExtra) {
                throw new BadRequestException(
                  `QUOTA_EXCEEDED_NO_EXTRA_SALE: Dịch vụ "${service.name}" chỉ áp dụng trong định mức miễn phí của hạng phòng, không mở bán thêm vượt định mức.`,
                );
              }
            }
          }
        }
      }
    }

    // Lỗi 12, 13, 24: Fail-closed khi truy vấn khuyến mãi dịch vụ; khóa & tiêu ngân sách campaign trong cùng transaction
    const payableGrossBeforePromo =
      payableQuantity <= 0 ? 0 : effectiveUnitPrice * payableQuantity;
    let totalPrice = payableGrossBeforePromo;
    let promoNoteSuffix = '';
    if (coveredBySnapshot > 0) {
      promoNoteSuffix += ` [Sử dụng ${coveredBySnapshot} ${service.unit || 'suất'} quyền lợi đã có trên vé]`;
    }
    let appliedServiceCampaignId: string | null = null;
    let appliedServiceCampaignVersion: number | null = null;
    let appliedServiceDiscount = 0;

    if (payableQuantity > 0 && effectiveUnitPrice > 0 && typeof this.dataSource.getRepository === 'function') {
      const promoRepo = this.dataSource.getRepository(PromotionCampaign);
      if (promoRepo && typeof promoRepo.find === 'function') {
        const activeCampaigns = await promoRepo.find({
          where: { hotelId: String(booking.hotelId), status: PromotionCampaignStatus.ACTIVE },
        });
        const priced = computeServiceItemPricing({
          hotelId: String(booking.hotelId),
          roomId: bookingRoomId,
          serviceId: String(dto.serviceId),
          baseUnitPrice: effectiveUnitPrice,
          quantity: payableQuantity,
          usageAt: scheduledAt,
          activeCampaigns,
          orderCreatedAt: dto.scheduledAt ? undefined : new Date(),
        });
        totalPrice = priced.netTotal;
        if (priced.discountAmount > 0 && priced.appliedCampaign) {
          appliedServiceCampaignId = String(priced.appliedCampaign.id);
          appliedServiceCampaignVersion = Number(priced.appliedCampaign.version || 1);
          appliedServiceDiscount = priced.discountAmount;
          promoNoteSuffix += ` [KM ${priced.appliedCampaign.code}: -${priced.discountAmount.toLocaleString('vi-VN')}đ]`;
        }
      }
    }

    const slaMinutes = service.slaMinutes ?? 30;
    const slaDueAt = new Date(scheduledAt.getTime() + slaMinutes * 60 * 1000);

    const saved = await this.dataSource.transaction(async (em) => {
      // Rủi ro Mới D (Section 40): Kiểm tra và khóa suất phục vụ theo giờ (capacityPerHour) BÊN TRONG transaction
      if (service.capacityPerHour && Number(service.capacityPerHour) > 0) {
        const slotStart = new Date(scheduledAt);
        slotStart.setMinutes(0, 0, 0);
        const slotEnd = new Date(slotStart.getTime() + 3600000);
        const capQueryFn =
          typeof em?.query === 'function'
            ? em.query.bind(em)
            : typeof this.dataSource?.query === 'function'
              ? this.dataSource.query.bind(this.dataSource)
              : null;
        if (capQueryFn) {
          if (typeof em?.query === 'function') {
            await em.query(`SELECT id FROM room_services WHERE id = ? FOR UPDATE`, [service.id]);
          }
          const capRows = await capQueryFn(
            `SELECT COALESCE(SUM(quantity), 0) AS usedQty
             FROM service_requests
             WHERE service_id = ?
               AND status NOT IN ('CANCELLED', 'FAILED')
               AND scheduled_at >= ? AND scheduled_at < ?`,
            [service.id, slotStart, slotEnd],
          );
          const usedQty = Array.isArray(capRows) && capRows[0] ? Number(capRows[0].usedQty || 0) : 0;
          if (usedQty + quantity > Number(service.capacityPerHour)) {
            throw new ConflictException(
              `CAPACITY_EXCEEDED: Khung giờ phục vụ này chỉ còn ${Math.max(0, Number(service.capacityPerHour) - usedQty)} suất khả dụng.`,
            );
          }
        }
      }

      if (appliedServiceCampaignId && appliedServiceDiscount > 0 && typeof em.getRepository === 'function') {
        const campRepoTx = em.getRepository(PromotionCampaign);
        if (campRepoTx && typeof campRepoTx.findOne === 'function') {
          const lockedCamp = await campRepoTx.findOne({
            where: { id: appliedServiceCampaignId },
            lock: { mode: 'pessimistic_write' },
          });
          if (!lockedCamp || lockedCamp.status !== PromotionCampaignStatus.ACTIVE) {
            throw new ConflictException('Chương trình khuyến mãi dịch vụ vừa kết thúc hoặc tạm dừng, vui lòng tạo lại phiếu.');
          }
          if (!hasRemainingCampaignBudget(lockedCamp, appliedServiceDiscount)) {
            throw new ConflictException('PROMO_BUDGET_EXHAUSTED: Ngân sách hoặc số lượt khuyến mãi dịch vụ vừa hết.');
          }
          lockedCamp.budgetConsumed = Number(lockedCamp.budgetConsumed || 0) + appliedServiceDiscount;
          lockedCamp.redemptionsCount = Number(lockedCamp.redemptionsCount || 0) + 1;
          await campRepoTx.save(lockedCamp);
        }
      }

      if (activeSnapshot && coveredBySnapshot > 0 && typeof em?.getRepository === 'function') {
        const snapRepoTx = em.getRepository(BookingServiceSnapshot);
        if (snapRepoTx && typeof snapRepoTx.findOne === 'function') {
          const lockedSnap = await snapRepoTx.findOne({
            where: { id: activeSnapshot.id },
            lock: { mode: 'pessimistic_write' },
          });
          if (lockedSnap) {
            const isUnlimitedIncluded =
              lockedSnap.offerMode === 'GLOBAL_INCLUDED' ||
              lockedSnap.offerMode === 'INCLUDED_ALL' ||
              (Boolean(lockedSnap.isComplimentary) && lockedSnap.quotaCycle === 'UNLIMITED');
            if (!isUnlimitedIncluded) {
              const entitledUnits =
                Math.max(0, Number(lockedSnap.quotaIncluded || 0)) +
                Math.max(0, Number(lockedSnap.quantity || 0));
              const remainingNow = Math.max(0, entitledUnits - Math.max(0, Number(lockedSnap.quotaUsed || 0)));
              if (remainingNow < coveredBySnapshot) {
                throw new ConflictException(
                  `SNAPSHOT_QUOTA_CHANGED: Số suất quyền lợi còn lại trên vé vừa thay đổi (còn ${remainingNow} ${service.unit || 'suất'}), vui lòng tạo lại phiếu dịch vụ.`,
                );
              }
            }
            lockedSnap.quotaUsed = Math.max(0, Number(lockedSnap.quotaUsed || 0)) + coveredBySnapshot;
            await snapRepoTx.save(lockedSnap);
          }
        }
      }

      const initialStatus = service.requiresApproval
        ? ServiceRequestStatus.PENDING_APPROVAL
        : ServiceRequestStatus.PENDING;
      const created = await em.getRepository(ServiceRequest).save(em.getRepository(ServiceRequest).create({
        bookingId: dto.bookingId, serviceId: dto.serviceId, serviceName: service.name,
        unitPrice: payableQuantity <= 0 ? 0 : effectiveUnitPrice, quantity, totalPrice,
        appliedCampaignId: appliedServiceCampaignId,
        campaignVersion: appliedServiceCampaignVersion,
        originalPriceSnapshot: payableGrossBeforePromo,
        note: dto.note ? `${dto.note}${promoNoteSuffix}` : promoNoteSuffix ? promoNoteSuffix.trim() : null,
        scheduledAt,
        slaDueAt, isSlaBreahed: false, status: initialStatus,
      }));
      const taskPayload = {
        id: String(created.id), hotelId: String(booking.hotelId), bookingId: String(created.bookingId),
        serviceName: created.serviceName, note: created.note ?? undefined,
        actor: user ? { id: String(user.id), role: user.role } : undefined,
      };
      if (this.guestWorkService) {
        await this.guestWorkService.createTaskFromServiceRequest(taskPayload, taskPayload.actor, em);
      }
      if (this.outboxService) {
        await this.outboxService.addEvent(em, 'service_request.created', 'ServiceRequest', String(created.id), taskPayload);
      }
      return created;
    });

    // Phát realtime notification tới Lễ tân của đúng khách sạn sở hữu booking (Vấn đề 01 / Section 13)
    try {
      this.realtimeGateway?.emitServiceRequested({
        id: saved.id,
        bookingId: saved.bookingId,
        hotelId: booking.hotelId,
        serviceName: saved.serviceName,
        quantity: saved.quantity,
        totalPrice: Number(saved.totalPrice),
        note: saved.note ?? undefined,
        requestedAt: new Date().toISOString(),
      });
    } catch {
      // Fail-safe
    }

    const [enriched] = await this.enrichServiceRequestsWithSettlement([saved]);
    return enriched || saved;
  }

  async updateServiceRequest(
    id: number,
    dto: UpdateServiceRequestDto,
    actor?: User,
  ): Promise<ServiceRequest> {
    if (
      dto.status === ServiceRequestStatus.CANCELLED ||
      dto.status === ServiceRequestStatus.FAILED
    ) {
      return this.updateServiceRequestStatus(
        id,
        dto.status,
        {
          assignedTo: dto.assignedTo,
          failureReason: dto.failureReason,
          note: dto.note,
        },
        actor,
      );
    }

    const runUpdate = async (em?: any) => {
      const reqRepo = em?.getRepository ? em.getRepository(ServiceRequest) : this.serviceRequestRepo;
      const req = await reqRepo.findOne({
        where: { id },
        relations: ['service'],
        ...(em ? { lock: { mode: 'pessimistic_write' } } : {}),
      });
      if (!req)
        throw new NotFoundException(`Yêu cầu dịch vụ #${id} không tồn tại`);

      // Lỗi 05: Kiểm tra quyền thao tác của actor trên booking.hotelId và phạm vi công việc
      await this.assertServiceRequestOperator(em || this.dataSource?.manager, req, actor);

      // Lỗi 24: Khi đổi giờ phục vụ (scheduledAt), kiểm tra trạng thái và tính lại giá theo khung giờ khuyến mãi
      if (dto.scheduledAt !== undefined) {
        if (
          [
            ServiceRequestStatus.IN_PROGRESS,
            ServiceRequestStatus.COMPLETED,
            ServiceRequestStatus.CONFIRMED,
            ServiceRequestStatus.CANCELLED,
            ServiceRequestStatus.FAILED,
          ].includes(req.status)
        ) {
          throw new ConflictException(`Không thể đổi giờ phục vụ khi phiếu dịch vụ đang ở trạng thái ${req.status}.`);
        }
        const nextScheduled = new Date(dto.scheduledAt);
        if (Number.isNaN(nextScheduled.getTime())) {
          throw new BadRequestException('Thời gian hẹn phục vụ (scheduledAt) không hợp lệ.');
        }
        const prevScheduledIso = req.scheduledAt ? new Date(req.scheduledAt).toISOString() : 'none';
        const oldTotalPrice = Math.round(Number(req.totalPrice || 0));
        req.scheduledAt = nextScheduled;
        const slaMinutes = req.service?.slaMinutes ?? 30;
        req.slaDueAt = new Date(nextScheduled.getTime() + slaMinutes * 60 * 1000);

        if (!req.service?.isComplimentary && typeof (em?.getRepository || this.dataSource?.getRepository) === 'function') {
          const queryFn = typeof em?.query === 'function' ? em.query.bind(em) : this.dataSource.query.bind(this.dataSource);
          const [booking] = await queryFn(
            'SELECT hotel_id AS hotelId FROM bookings WHERE id = ? LIMIT 1',
            [req.bookingId],
          );
          if ((dto as any)?.hotelId !== undefined && booking?.hotelId && String((dto as any).hotelId) !== String(booking.hotelId)) {
            throw new ForbiddenException('hotelId truyền lên không khớp với khách sạn thực tế của phiếu dịch vụ.');
          }
          const promoRepo = em?.getRepository
            ? em.getRepository(PromotionCampaign)
            : this.dataSource.getRepository(PromotionCampaign);
          if (booking?.hotelId && promoRepo && typeof promoRepo.find === 'function') {
            const activeCampaigns = await promoRepo.find({
              where: { hotelId: String(booking.hotelId), status: PromotionCampaignStatus.ACTIVE },
            });
            let bookingRoomId: string | undefined = undefined;
            if (
              activeCampaigns.some(
                (c: PromotionCampaign) => c.packageConfig?.roomSelectionMode !== undefined,
              )
            ) {
              const brRows = await queryFn(
                'SELECT room_id AS roomId FROM booking_rooms WHERE booking_id = ? LIMIT 1',
                [req.bookingId],
              ).catch(() => []);
              if (Array.isArray(brRows) && brRows[0]?.roomId) {
                bookingRoomId = String(brRows[0].roomId);
              }
            }
            const baseUnit = Number(req.unitPrice || req.service?.basePrice || 0);
            const qty = Number(req.quantity || 1);
            const oldDiscount = Math.max(0, Math.round(baseUnit * qty - oldTotalPrice));
            const repriced = computeServiceItemPricing({
              hotelId: String(booking.hotelId),
              roomId: bookingRoomId,
              serviceId: String(req.serviceId),
              baseUnitPrice: baseUnit,
              quantity: qty,
              usageAt: nextScheduled,
              activeCampaigns,
            });
            // FIX-24: Nếu đổi lịch do lỗi/điều phối từ phía khách sạn (rescheduleInitiator === 'HOTEL') và giá mới cao hơn giá cũ,
            // bảo lưu mức giá ưu đãi ban đầu cho khách; nếu do khách đổi sang ngoài khung giờ thì tính lại giá và hoàn ngân sách.
            const isHotelInitiated = (dto as any)?.rescheduleInitiator === 'HOTEL';
            if (isHotelInitiated && repriced.netTotal > oldTotalPrice) {
              req.totalPrice = oldTotalPrice;
            } else {
              if (repriced.discountAmount > oldDiscount && repriced.appliedCampaign && typeof promoRepo.findOne === 'function') {
                const deltaDisc = repriced.discountAmount - oldDiscount;
                const lockedCamp = await promoRepo.findOne({
                  where: { id: repriced.appliedCampaign.id },
                  ...(em ? { lock: { mode: 'pessimistic_write' } } : {}),
                });
                if (!lockedCamp || lockedCamp.status !== PromotionCampaignStatus.ACTIVE || !hasRemainingCampaignBudget(lockedCamp, deltaDisc)) {
                  throw new ConflictException('PROMO_BUDGET_EXHAUSTED: Ngân sách khuyến mãi khung giờ mới không còn đủ.');
                }
                lockedCamp.budgetConsumed = Number(lockedCamp.budgetConsumed || 0) + deltaDisc;
                if (oldDiscount === 0) {
                  lockedCamp.redemptionsCount = Number(lockedCamp.redemptionsCount || 0) + 1;
                }
                await promoRepo.save(lockedCamp);
              } else if (repriced.discountAmount < oldDiscount && typeof promoRepo.findOne === 'function') {
                const releaseDisc = oldDiscount - repriced.discountAmount;
                // P1-23: Ưu tiên dùng appliedCampaignId snapshot; nếu dữ liệu cũ chưa có thì tìm theo mã KM trong note (kể cả khi campaign đã PAUSED), tuyệt đối KHÔNG fallback activeCampaigns[0]
                let lockedCamp: PromotionCampaign | null = null;
                if (req.appliedCampaignId) {
                  lockedCamp = await promoRepo.findOne({
                    where: { id: String(req.appliedCampaignId) },
                    ...(em ? { lock: { mode: 'pessimistic_write' } } : {}),
                  });
                } else {
                  const codeMatch = String(req.note || '').match(/\[KM\s+([A-Z0-9_-]+):/i);
                  if (codeMatch) {
                    lockedCamp = await promoRepo.findOne({
                      where: { hotelId: String(booking.hotelId), code: codeMatch[1].toUpperCase() },
                      ...(em ? { lock: { mode: 'pessimistic_write' } } : {}),
                    });
                  }
                }
                if (lockedCamp) {
                  lockedCamp.budgetConsumed = Math.max(0, Number(lockedCamp.budgetConsumed || 0) - releaseDisc);
                  if (repriced.discountAmount === 0) {
                    lockedCamp.redemptionsCount = Math.max(0, Number(lockedCamp.redemptionsCount || 0) - 1);
                  }
                  await promoRepo.save(lockedCamp);
                }
              }
              req.totalPrice = repriced.netTotal;
              req.appliedCampaignId = repriced.appliedCampaign ? String(repriced.appliedCampaign.id) : null;
            }
            const historyTag = `[RESCHEDULED ${prevScheduledIso} -> ${nextScheduled.toISOString()} | ${oldTotalPrice}đ -> ${req.totalPrice}đ]`;
            req.note = req.note ? `${req.note} ${historyTag}` : historyTag;
          }
        }
      }

      // P0-08: Không cho phép đổi trạng thái hoặc timestamps trực tiếp qua updateServiceRequest mà bỏ qua state transition matrix
      if (dto.status && dto.status !== req.status) {
        await this.validateAndApplyServiceTransition(em, req, dto.status, {
          assignedTo: dto.assignedTo,
          failureReason: dto.failureReason,
          note: dto.note,
        }, actor);
      }
      if (dto.assignedTo !== undefined && Number(dto.assignedTo) !== Number(req.assignedTo)) {
        await this.validateAndSyncServiceAssignee(em, req, Number(dto.assignedTo), actor);
      }
      if (dto.note !== undefined && !dto.status) {
        const preservedTags = (String(req.note || '').match(/\[(KM|RESCHEDULED|PROMO_SNAPSHOT)[^\]]*\]/g) || []).join(' ');
        req.note = preservedTags ? `${dto.note} ${preservedTags}`.trim() : dto.note;
      }
      if (dto.failureReason) req.failureReason = dto.failureReason;

      // Chặn nhân viên tự ghi đè phê duyệt đền bù (recoveryApprovedBy / recoveryCost) nếu không phải Manager/Admin
      if (
        dto.recoveryAction !== undefined ||
        dto.recoveryApprovedBy !== undefined ||
        dto.recoveryCost !== undefined
      ) {
        if (actor && actor.role !== 'ADMIN') {
          const queryFn = typeof em?.query === 'function' ? em.query.bind(em) : this.dataSource.query.bind(this.dataSource);
          const [booking] = await queryFn(
            'SELECT hotel_id AS hotelId FROM bookings WHERE id = ? LIMIT 1',
            [req.bookingId],
          );
          const isMgr = booking?.hotelId ? await this.isHotelManager(actor.id, booking.hotelId) : false;
          if (!isMgr) {
            throw new ForbiddenException(
              'Chỉ Quản lý khách sạn (MANAGER) hoặc Quản trị viên mới được phép cập nhật thông tin phê duyệt đền bù dịch vụ.',
            );
          }
        }
        if (dto.recoveryAction !== undefined) req.recoveryAction = dto.recoveryAction;
        if (dto.recoveryApprovedBy !== undefined) req.recoveryApprovedBy = dto.recoveryApprovedBy;
        if (dto.recoveryCost !== undefined) req.recoveryCost = dto.recoveryCost;
      }

      const saved = await reqRepo.save(req);
      const [enriched] = await this.enrichServiceRequestsWithSettlement([saved]);
      return enriched || saved;
    };

    if (typeof this.dataSource?.transaction === 'function') {
      return await this.dataSource.transaction(async (em) => runUpdate(em));
    }
    return await runUpdate();
  }

  private static readonly VALID_SERVICE_TRANSITIONS: Record<string, ServiceRequestStatus[]> = {
    [ServiceRequestStatus.PENDING_APPROVAL]: [
      ServiceRequestStatus.PENDING,
      ServiceRequestStatus.ACCEPTED,
      ServiceRequestStatus.ASSIGNED,
      ServiceRequestStatus.CANCELLED,
    ],
    [ServiceRequestStatus.PENDING]: [
      ServiceRequestStatus.ACCEPTED,
      ServiceRequestStatus.ASSIGNED,
      ServiceRequestStatus.IN_PROGRESS,
      ServiceRequestStatus.COMPLETED,
      ServiceRequestStatus.CANCELLED,
      ServiceRequestStatus.FAILED,
    ],
    [ServiceRequestStatus.ACCEPTED]: [
      ServiceRequestStatus.ASSIGNED,
      ServiceRequestStatus.IN_PROGRESS,
      ServiceRequestStatus.COMPLETED,
      ServiceRequestStatus.CANCELLED,
      ServiceRequestStatus.FAILED,
    ],
    [ServiceRequestStatus.ASSIGNED]: [
      ServiceRequestStatus.ACCEPTED,
      ServiceRequestStatus.IN_PROGRESS,
      ServiceRequestStatus.COMPLETED,
      ServiceRequestStatus.CANCELLED,
      ServiceRequestStatus.FAILED,
    ],
    [ServiceRequestStatus.IN_PROGRESS]: [
      ServiceRequestStatus.COMPLETED,
      ServiceRequestStatus.CANCELLED,
      ServiceRequestStatus.FAILED,
    ],
    [ServiceRequestStatus.COMPLETED]: [
      ServiceRequestStatus.CONFIRMED,
    ],
    [ServiceRequestStatus.CONFIRMED]: [],
    [ServiceRequestStatus.CANCELLED]: [],
    [ServiceRequestStatus.FAILED]: [],
  };

  private async validateAndSyncServiceAssignee(
    em: any,
    req: ServiceRequest,
    assignedToUserId: number,
    actor?: User,
  ): Promise<void> {
    const queryFn =
      typeof em?.query === 'function'
        ? em.query.bind(em)
        : typeof this.dataSource?.query === 'function'
          ? this.dataSource.query.bind(this.dataSource)
          : null;
    if (queryFn) {
      const [booking] = await queryFn(
        'SELECT id, hotel_id AS hotelId FROM bookings WHERE id = ? LIMIT 1',
        [req.bookingId],
      );
      if (booking?.hotelId) {
        const staffRows = await queryFn(
          `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
          [booking.hotelId, assignedToUserId],
        );
        if (Array.isArray(staffRows) && staffRows.length === 0) {
          throw new BadRequestException(
            `Nhân sự #${assignedToUserId} không thuộc biên chế đang hoạt động tại khách sạn của đơn đặt phòng.`,
          );
        }
        const absenceRows = await queryFn(
          `SELECT id FROM staff_availability_blocks
           WHERE hotel_id = ? AND staff_user_id = ? AND active = 1 AND start_at <= NOW() AND end_at > NOW() LIMIT 1`,
          [booking.hotelId, assignedToUserId],
        );
        if (Array.isArray(absenceRows) && absenceRows.length > 0) {
          throw new ConflictException(
            `STAFF_ABSENT: Nhân sự #${assignedToUserId} hiện đang trong khoảng nghỉ phép/vắng mặt, không thể nhận phân công dịch vụ.`,
          );
        }
      }
      await queryFn(
        `UPDATE guest_work_tasks
         SET assigned_staff_id = ?, active_executor_id = ?, status = CASE WHEN status = 'CREATED' THEN 'ASSIGNED' ELSE status END, version = version + 1
         WHERE source_table = 'service_requests' AND source_id = ?`,
        [String(assignedToUserId), String(assignedToUserId), String(req.id)],
      ).catch(() => null);
    }
    req.assignedTo = assignedToUserId;
  }

  private async validateAndApplyServiceTransition(
    em: any,
    req: ServiceRequest,
    targetStatus: ServiceRequestStatus,
    payload?: { assignedTo?: number; failureReason?: string; note?: string },
    actor?: User,
  ): Promise<void> {
    const previousStatus = req.status;
    if (previousStatus === targetStatus) return;

    if (
      (previousStatus === ServiceRequestStatus.COMPLETED ||
        previousStatus === ServiceRequestStatus.CONFIRMED ||
        req.completedAt ||
        req.confirmedAt) &&
      (targetStatus === ServiceRequestStatus.CANCELLED || targetStatus === ServiceRequestStatus.FAILED)
    ) {
      throw new ConflictException(
        `Phiếu dịch vụ #${req.id} đã hoàn tất (${previousStatus}) nên không thể chuyển sang ${targetStatus} để đảo tín dụng. Nếu dịch vụ có sai sót cần bù đắp, vui lòng lập biên bản Service Recovery có phê duyệt.`,
      );
    }
    if (
      (previousStatus === ServiceRequestStatus.CANCELLED || previousStatus === ServiceRequestStatus.FAILED) &&
      targetStatus !== previousStatus
    ) {
      throw new ConflictException(
        `Phiếu dịch vụ #${req.id} đã đóng ở trạng thái ${previousStatus}, không thể chuyển tiếp sang ${targetStatus}.`,
      );
    }

    const allowedNext = ServicesService.VALID_SERVICE_TRANSITIONS[previousStatus] || [];
    if (!allowedNext.includes(targetStatus)) {
      throw new ConflictException(
        `INVALID_TRANSITION: Không thể chuyển trạng thái phiếu dịch vụ #${req.id} từ ${previousStatus} sang ${targetStatus}.`,
      );
    }

    const now = new Date();
    if (
      req.slaDueAt &&
      now > req.slaDueAt &&
      targetStatus !== ServiceRequestStatus.COMPLETED &&
      targetStatus !== ServiceRequestStatus.CONFIRMED
    ) {
      req.isSlaBreahed = true;
    }

    req.status = targetStatus;
    const originalNote = String(req.note || '');
    const preservedAuditTags = (originalNote.match(/\[(KM|RESCHEDULED|PROMO_SNAPSHOT)[^\]]*\]/g) || []).join(' ');

    switch (targetStatus) {
      case ServiceRequestStatus.ACCEPTED:
        req.acceptedAt = now;
        break;
      case ServiceRequestStatus.ASSIGNED:
        if (payload?.assignedTo) {
          await this.validateAndSyncServiceAssignee(em, req, Number(payload.assignedTo), actor);
        }
        break;
      case ServiceRequestStatus.IN_PROGRESS:
        req.startedAt = now;
        break;
      case ServiceRequestStatus.COMPLETED:
        req.completedAt = now;
        if (req.slaDueAt && now > req.slaDueAt) {
          req.isSlaBreahed = true;
        }
        break;
      case ServiceRequestStatus.CONFIRMED:
        req.confirmedAt = now;
        break;
      case ServiceRequestStatus.FAILED:
        req.failureReason = payload?.failureReason ?? 'Dịch vụ gặp sự cố không hoàn tất';
        break;
      case ServiceRequestStatus.CANCELLED:
        if (payload?.note) {
          req.note = preservedAuditTags ? `${payload.note} ${preservedAuditTags}`.trim() : payload.note;
        }
        break;
    }

    const queryFn =
      typeof em?.query === 'function'
        ? em.query.bind(em)
        : typeof this.dataSource?.query === 'function'
          ? this.dataSource.query.bind(this.dataSource)
          : null;
    if (queryFn) {
      const taskStatusMap: Record<string, string> = {
        [ServiceRequestStatus.PENDING]: 'ASSIGNED',
        [ServiceRequestStatus.ACCEPTED]: 'ACCEPTED',
        [ServiceRequestStatus.ASSIGNED]: 'ASSIGNED',
        [ServiceRequestStatus.IN_PROGRESS]: 'IN_PROGRESS',
        [ServiceRequestStatus.COMPLETED]: 'COMPLETED',
        [ServiceRequestStatus.CONFIRMED]: 'VERIFIED',
        [ServiceRequestStatus.CANCELLED]: 'CANCELLED',
        [ServiceRequestStatus.FAILED]: 'FAILED',
      };
      const mappedTaskStatus = taskStatusMap[targetStatus];
      if (mappedTaskStatus) {
        await queryFn(
          `UPDATE guest_work_tasks
           SET status = ?, version = version + 1
           WHERE source_table = 'service_requests' AND source_id = ?`,
          [mappedTaskStatus, String(req.id)],
        );
      }
    }
  }

  async assignServiceRequest(
    id: number,
    assignedToUserId: number,
    actor?: User,
    note?: string,
  ): Promise<ServiceRequest> {
    if (!assignedToUserId || Number.isNaN(Number(assignedToUserId))) {
      throw new BadRequestException('Bắt buộc cung cấp mã nhân viên được phân công (assignedTo).');
    }
    return this.updateServiceRequestStatus(
      id,
      ServiceRequestStatus.ASSIGNED,
      { assignedTo: Number(assignedToUserId), note },
      actor,
    );
  }

  async updateServiceRequestStatus(
    id: number,
    targetStatus: ServiceRequestStatus,
    payload?: {
      assignedTo?: number;
      failureReason?: string;
      note?: string;
    },
    actor?: User,
  ): Promise<ServiceRequest> {
    const runStatusTransition = async (em?: any) => {
      const reqRepo = em?.getRepository ? em.getRepository(ServiceRequest) : this.serviceRequestRepo;
      const req = await reqRepo.findOne({
        where: { id },
        relations: ['service'],
        ...(em ? { lock: { mode: 'pessimistic_write' } } : {}),
      });
      if (!req)
        throw new NotFoundException(`Yêu cầu dịch vụ #${id} không tồn tại`);

      // Lỗi 05: Bắt buộc kiểm tra quyền của actor trên booking.hotelId
      await this.assertServiceRequestOperator(em, req, actor);

      const previousStatus = req.status;
      const originalNote = String(req.note || '');
      const preservedAuditTags = (originalNote.match(/\[(KM|RESCHEDULED|PROMO_SNAPSHOT)[^\]]*\]/g) || []).join(' ');

      await this.validateAndApplyServiceTransition(em, req, targetStatus, payload, actor);

      if (payload?.note) {
        req.note = preservedAuditTags ? `${payload.note} ${preservedAuditTags}`.trim() : payload.note;
      }
      if (payload?.assignedTo !== undefined && targetStatus !== ServiceRequestStatus.ASSIGNED) {
        await this.validateAndSyncServiceAssignee(em, req, Number(payload.assignedTo), actor);
      }

      const savedReq = await reqRepo.save(req);

      // Lỗi 17 & FIX-12 & P1-23: Đổi trạng thái CANCELLED/FAILED lần đầu, giải phóng ngân sách khuyến mãi dịch vụ trực tiếp và đảo bút toán credit (REVERSAL) trong CÙNG 1 transaction nguyên tử
      const isFirstTimeCancelOrFail =
        previousStatus !== ServiceRequestStatus.CANCELLED &&
        previousStatus !== ServiceRequestStatus.FAILED;
      if (
        targetStatus === ServiceRequestStatus.CANCELLED ||
        targetStatus === ServiceRequestStatus.FAILED
      ) {
        const directDisc = Math.max(
          0,
          Math.round(Number(req.unitPrice || 0) * Math.max(1, Number(req.quantity || 1)) - Number(req.totalPrice || 0)),
        );
        if (isFirstTimeCancelOrFail && directDisc > 0 && typeof em?.getRepository === 'function') {
          const promoRepo = em.getRepository(PromotionCampaign);
          if (promoRepo && typeof promoRepo.findOne === 'function') {
            let lockedCamp: PromotionCampaign | null = null;
            if (req.appliedCampaignId) {
              lockedCamp = await promoRepo.findOne({
                where: { id: String(req.appliedCampaignId) },
                lock: { mode: 'pessimistic_write' },
              });
            } else {
              const codeMatch = originalNote.match(/\[KM\s+([A-Z0-9_-]+):/i);
              if (codeMatch) {
                let resolvedHotelId = req.service?.hotelId ? String(req.service.hotelId) : undefined;
                if (!resolvedHotelId) {
                  const queryFn =
                    typeof em?.query === 'function'
                      ? em.query.bind(em)
                      : typeof this.dataSource?.query === 'function'
                        ? this.dataSource.query.bind(this.dataSource)
                        : null;
                  if (queryFn) {
                    const [bRow] = await queryFn(
                      'SELECT hotel_id AS hotelId FROM bookings WHERE id = ? LIMIT 1',
                      [req.bookingId],
                    );
                    if (bRow?.hotelId) resolvedHotelId = String(bRow.hotelId);
                  }
                }
                const whereClause: Record<string, any> = { code: codeMatch[1].toUpperCase() };
                if (resolvedHotelId) whereClause.hotelId = resolvedHotelId;
                lockedCamp = await promoRepo.findOne({
                  where: whereClause,
                  lock: { mode: 'pessimistic_write' },
                });
              }
            }
            if (lockedCamp) {
              lockedCamp.budgetConsumed = Math.max(0, Number(lockedCamp.budgetConsumed || 0) - directDisc);
              lockedCamp.budgetReversed = Number(lockedCamp.budgetReversed || 0) + directDisc;
              lockedCamp.redemptionsCount = Math.max(0, Number(lockedCamp.redemptionsCount || 0) - 1);
              await promoRepo.save(lockedCamp);
            }
          }
        }
        await this.autoReverseServiceBenefitRedemptions(savedReq, em, actor);
      }

      const [enriched] = await this.enrichServiceRequestsWithSettlement([savedReq]);
      return enriched || savedReq;
    };

    if (typeof this.dataSource?.transaction === 'function') {
      return await this.dataSource.transaction(async (em) => runStatusTransition(em));
    }
    return await runStatusTransition();
  }

  private async autoReverseServiceBenefitRedemptions(
    req: ServiceRequest,
    existingEm?: any,
    actor?: User,
  ): Promise<void> {
    const executeReversal = async (em: any) => {
      if (!em || typeof em.find !== 'function') return;
      const redeems = await em.find(BookingBenefitLedger, {
        where: {
          bookingId: String(req.bookingId),
          serviceRequestId: String(req.id),
          entryType: BenefitLedgerEntryType.REDEEM,
        },
      });
      for (const red of redeems) {
        const revKey = `reversal:ledger:${red.id}`;
        const existingRev = await em.findOne(BookingBenefitLedger, {
          where: { idempotencyKey: revKey },
        });
        if (existingRev) continue;

        const acc = await em.findOne(BookingBenefitAccount, {
          where: { id: red.accountId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!acc) continue;

        const restoreAmt = Math.abs(Math.round(Number(red.amountDelta || 0)));
        const restoreQ = Math.abs(Math.round(Number(red.quotaDelta || 0)));
        const nextAvailAmt = Number(acc.availableAmount || 0) + restoreAmt;
        const nextAvailQuota = Number(acc.availableQuota || 0) + restoreQ;

        await em.save(
          BookingBenefitLedger,
          em.create(BookingBenefitLedger, {
            accountId: acc.id,
            bookingId: String(req.bookingId),
            hotelId: red.hotelId,
            campaignId: acc.campaignId,
            entryType: BenefitLedgerEntryType.REVERSAL,
            amountDelta: restoreAmt,
            balanceAfter: nextAvailAmt,
            quotaDelta: restoreQ,
            quotaAfter: nextAvailQuota,
            serviceRequestId: String(req.id),
            referenceEntryId: red.id,
            performedBy: actor ? String(actor.id) : req.assignedTo ? String(req.assignedTo) : null,
            idempotencyKey: revKey,
            reason: `Tự động hoàn lại tín dụng do dịch vụ #${req.id} chuyển sang trạng thái ${req.status}`,
          }),
        );

        acc.reversedAmount = Number(acc.reversedAmount || 0) + restoreAmt;
        acc.redeemedAmount = Math.max(0, Number(acc.redeemedAmount || 0) - restoreAmt);
        acc.availableAmount = nextAvailAmt;
        acc.usedQuota = Math.max(0, Number(acc.usedQuota || 0) - restoreQ);
        acc.availableQuota = nextAvailQuota;
        if (acc.status === BenefitAccountStatus.SETTLED && (acc.availableAmount > 0 || acc.availableQuota > 0)) {
          acc.status = BenefitAccountStatus.APPROVED;
        }
        acc.version += 1;
        await em.save(BookingBenefitAccount, acc);
      }
    };

    if (existingEm) {
      await executeReversal(existingEm);
      return;
    }
    if (typeof this.dataSource?.transaction === 'function') {
      await this.dataSource.transaction(async (em) => executeReversal(em));
    }
  }

  // ============================================================
  // BOOKING SERVICE SNAPSHOTS (Quyền lợi booking đã chốt)
  // ============================================================

  async createBookingSnapshots(
    bookingId: number,
    roomTypeId?: number,
    hotelId?: number,
    user?: User,
  ): Promise<BookingServiceSnapshot[]> {
    const [booking] = await this.dataSource.query(
      'SELECT id, user_id AS userId, hotel_id AS hotelId, handled_by AS handledBy, status FROM bookings WHERE id = ? LIMIT 1',
      [bookingId],
    );
    if (!booking) {
      throw new NotFoundException(`Booking #${bookingId} không tồn tại`);
    }

    // Lỗi 26 (Hotel-First): Tuyệt đối không tin hotelId từ client; luôn lấy booking.hotelId thực từ DB
    if (hotelId !== undefined && hotelId !== null && String(hotelId) !== String(booking.hotelId)) {
      throw new ForbiddenException('hotelId truyền lên không khớp với khách sạn thực tế sở hữu booking.');
    }
    const targetHotelId = booking.hotelId;

    if (user && user.role !== 'ADMIN') {
      await assertBookingOperator(
        this.dataSource.manager,
        booking as any,
        { id: String(user.id), role: user.role },
      );
    }

    // P2-05 & Ch.01: Ràng buộc quyền lợi dịch vụ theo danh sách phòng thực tế đã đặt thông qua hợp nhất dịch vụ chung + room_service_assignments
    const bookedRoomRows = await this.dataSource.query(
      'SELECT room_id AS roomId, quantity, nights FROM booking_rooms WHERE booking_id = ?',
      [bookingId],
    );
    const actualRoomIds = Array.from(
      new Set<number>(
        (bookedRoomRows || [])
          .map((r: any) => Number(r.roomId))
          .filter((n: number) => Number.isFinite(n) && n > 0),
      ),
    );

    if (roomTypeId !== undefined && roomTypeId !== null) {
      const [roomRow] = await this.dataSource.query(
        'SELECT id, hotel_id AS hotelId FROM rooms WHERE id = ? LIMIT 1',
        [roomTypeId],
      );
      if (roomRow && String(roomRow.hotelId) !== String(targetHotelId)) {
        throw new ForbiddenException('Loại phòng (roomTypeId) truyền lên không thuộc khách sạn của booking.');
      }
      if (actualRoomIds.length > 0 && !actualRoomIds.includes(Number(roomTypeId))) {
        throw new ForbiddenException(
          'ROOM_NOT_IN_BOOKING: Loại phòng (roomTypeId) truyền lên không nằm trong danh sách phòng thực tế của booking.',
        );
      }
    }

    const effectiveRoomIds =
      actualRoomIds.length > 0
        ? actualRoomIds
        : roomTypeId !== undefined && roomTypeId !== null
          ? [Number(roomTypeId)]
          : [];

    const snapshots: BookingServiceSnapshot[] = [];
    if (effectiveRoomIds.length > 0 && typeof this.dataSource?.getRepository === 'function') {
      const rsaRepo = this.dataSource.getRepository(RoomServiceAssignment);
      if (rsaRepo && typeof rsaRepo.find === 'function') {
        const [assignments, allHotelServices] = await Promise.all([
          rsaRepo.find({
            where: { roomId: In(effectiveRoomIds) },
            relations: ['service', 'service.category'],
          }),
          this.getAllRoomServices(targetHotelId ? Number(targetHotelId) : undefined, undefined, false),
        ]);
        const globals = allHotelServices.filter((s) => isGlobalHotelComplimentaryService(s));
        const merged = mergeEffectiveRoomTierCatalog({
          hotelId: targetHotelId,
          globalComplimentaryServices: globals,
          roomAssignments: assignments,
        });
        const totalRoomQty = Math.max(
          1,
          (bookedRoomRows || []).reduce((acc: number, r: any) => acc + Math.max(1, Number(r.quantity || 1)), 0),
        );
        const stayNights = Math.max(
          1,
          Number(bookedRoomRows?.[0]?.nights || 1),
        );

        for (const item of merged) {
          if (item.offerMode === 'PAID_ADDON') continue;
          const existing = await this.snapshotRepo.findOne({
            where: { bookingId, serviceId: item.serviceId },
          });
          if (!existing) {
            const quotaPerRoom =
              item.offerMode === 'INCLUDED_QUOTA' && item.includedQuantity
                ? item.quotaCycle === 'PER_NIGHT'
                  ? item.includedQuantity * stayNights
                  : item.includedQuantity
                : 1;
            const snap = this.snapshotRepo.create({
              bookingId,
              serviceId: item.serviceId,
              serviceName: item.name,
              serviceType: item.serviceType,
              categoryName: item.category?.name || 'Dịch vụ phòng',
              unit: item.unit,
              basePrice: 0,
              unitPrice: 0,
              quantity: 0,
              discountAmount: 0,
              totalAmount: 0,
              isComplimentary: true,
              offerMode: item.offerMode,
              benefitSource: item.benefitSource,
              quotaCycle: item.quotaCycle,
              quotaIncluded:
                item.offerMode === 'INCLUDED_QUOTA'
                  ? quotaPerRoom * totalRoomQty
                  : totalRoomQty,
              quotaPerNight:
                item.offerMode === 'INCLUDED_QUOTA' && item.quotaCycle === 'PER_NIGHT'
                  ? item.includedQuantity
                  : null,
              assignmentVersion: item.version,
            });
            snapshots.push(await this.snapshotRepo.save(snap));
          }
        }
        return snapshots;
      }
    }

    // Fallback an toàn cho mock test cũ không có repository RoomServiceAssignment
    const qb = this.roomServiceRepo
      .createQueryBuilder('rs')
      .leftJoinAndSelect('rs.category', 'cat')
      .where('rs.status = :status', { status: 'ACTIVE' })
      .andWhere('rs.serviceType IN (:...types)', {
        types: [ServiceType.INCLUDED, ServiceType.QUOTA],
      });
    if (effectiveRoomIds.length > 0) {
      qb.andWhere('(rs.roomTypeId IN (:...effectiveRoomIds) OR rs.roomTypeId IS NULL)', {
        effectiveRoomIds,
      });
    }
    if (targetHotelId) {
      qb.andWhere('(rs.hotelId = :hotelId OR rs.hotelId IS NULL)', { hotelId: targetHotelId });
    }

    const services = await qb.getMany();
    for (const svc of services) {
      const existing = await this.snapshotRepo.findOne({
        where: { bookingId, serviceId: svc.id },
      });
      if (!existing) {
        const snap = this.snapshotRepo.create({
          bookingId,
          serviceId: svc.id,
          serviceName: svc.name,
          serviceType: svc.serviceType,
          categoryName: svc.category?.name || 'Dịch vụ phòng',
          unit: svc.unit,
          basePrice: svc.basePrice,
          unitPrice: 0,
          quantity: 0,
          discountAmount: 0,
          totalAmount: 0,
          isComplimentary: svc.isComplimentary,
          quotaIncluded: svc.quotaPerBooking ?? 0,
          quotaPerNight: svc.quotaPerNight ?? null,
        });
        snapshots.push(await this.snapshotRepo.save(snap));
      }
    }

    return snapshots;
  }

  async getBookingSnapshots(
    bookingId: number,
    user?: User,
  ): Promise<BookingServiceSnapshot[]> {
    if (user && user.role !== 'ADMIN') {
      const [booking] = await this.dataSource.query(
        'SELECT id, user_id AS userId, hotel_id AS hotelId FROM bookings WHERE id = ? LIMIT 1',
        [bookingId],
      );
      if (!booking) {
        throw new NotFoundException(`Booking #${bookingId} không tồn tại`);
      }
      if (user.role === 'CUSTOMER' && String(booking.userId) !== String(user.id)) {
        throw new ForbiddenException(
          'Bạn không có quyền xem quyền lợi dịch vụ của booking này.',
        );
      }
      if (user.role === 'EMPLOYEE') {
        const [staff] = await this.dataSource.query(
          'SELECT id FROM hotel_staff WHERE staff_user_id = ? AND hotel_id = ? AND status = "ACTIVE" LIMIT 1',
          [user.id, booking.hotelId],
        );
        if (!staff) {
          throw new ForbiddenException(
            'Bạn không thuộc khách sạn của booking này.',
          );
        }
      }
    }

    return this.snapshotRepo.find({
      where: { bookingId },
      order: { createdAt: 'ASC' },
    });
  }

  // ============================================================
  // SERVICE FAILURE & RECOVERY (Bù đắp sai lỗi dịch vụ)
  // ============================================================

  async createRecoveryLog(
    dto: CreateServiceRecoveryLogDto,
    actor?: User,
  ): Promise<ServiceRecoveryLog> {
    const [booking] = await this.dataSource.query(
      'SELECT id, user_id AS userId, hotel_id AS hotelId, handled_by AS handledBy, status FROM bookings WHERE id = ? LIMIT 1',
      [dto.bookingId],
    );
    if (!booking) {
      throw new NotFoundException(`Booking #${dto.bookingId} không tồn tại`);
    }
    if ((dto as any)?.hotelId !== undefined && String((dto as any).hotelId) !== String(booking.hotelId)) {
      throw new ForbiddenException('hotelId truyền lên không khớp với khách sạn thực tế sở hữu đơn đặt phòng.');
    }

    // Lỗi 07 & Vấn đề 13: Bắt buộc xác thực actor từ phiên đăng nhập (không cho phép thiếu actor hoặc tự khai reportedBy)
    if (!actor?.id) {
      throw new ForbiddenException(
        'AUTH_ACTOR_REQUIRED: Bắt buộc đăng nhập để lập biên bản sự cố dịch vụ, không chấp nhận tự khai reportedBy.',
      );
    }
    if (String(actor.role).toUpperCase() === 'CUSTOMER') {
      throw new ForbiddenException('Khách hàng không được tự tạo biên bản Service Recovery nội bộ.');
    }
    if (actor.role !== 'ADMIN') {
      await assertBookingOperator(
        this.dataSource.manager,
        booking as any,
        { id: String(actor.id), role: actor.role },
        'SERVICE_REQUEST',
      );
    }
    const authoritativeReporter = Number(actor.id);

    const runCreateRecovery = async (em?: any) => {
      const recoveryRepo = em?.getRepository ? em.getRepository(ServiceRecoveryLog) : this.recoveryLogRepo;
      const reqRepo = em?.getRepository ? em.getRepository(ServiceRequest) : this.serviceRequestRepo;

      let linkedReq: ServiceRequest | null = null;
      if (dto.serviceRequestId) {
        linkedReq = await reqRepo.findOne({
          where: { id: dto.serviceRequestId },
          ...(em ? { lock: { mode: 'pessimistic_write' } } : {}),
        });
        if (!linkedReq) {
          throw new NotFoundException(`Yêu cầu dịch vụ #${dto.serviceRequestId} không tồn tại`);
        }
        if (String(linkedReq.bookingId) !== String(booking.id)) {
          throw new ForbiddenException(
            `Phiếu dịch vụ #${dto.serviceRequestId} không thuộc booking #${dto.bookingId}.`,
          );
        }
      }

      const log = recoveryRepo.create({
        serviceRequestId: dto.serviceRequestId ?? null,
        bookingId: dto.bookingId,
        reportedBy: authoritativeReporter,
        recoveryType: dto.recoveryType,
        reason: dto.reason,
        actionTaken: dto.actionTaken,
        costIncurred: dto.costIncurred ?? 0,
        status: 'PENDING',
      });
      const saved = await recoveryRepo.save(log);

      if (linkedReq) {
        // FIX-07 & Section IV: Nếu dịch vụ đã hoàn tất (COMPLETED/CONFIRMED), biên bản PENDING chỉ ghi nhận yêu cầu bồi hoàn chờ Manager duyệt,
        // tuyệt đối KHÔNG tự ý hạ trạng thái về FAILED và KHÔNG tự đảo credit như thể dịch vụ chưa từng được cung cấp!
        const isAlreadyProvided =
          linkedReq.status === ServiceRequestStatus.COMPLETED ||
          linkedReq.status === ServiceRequestStatus.CONFIRMED;
        if (!isAlreadyProvided && linkedReq.status !== ServiceRequestStatus.CANCELLED) {
          linkedReq.status = ServiceRequestStatus.FAILED;
          linkedReq.failureReason = dto.reason || linkedReq.failureReason;
          linkedReq.recoveryAction = `${dto.recoveryType}: ${dto.actionTaken}`;
          linkedReq.recoveryCost = dto.costIncurred ?? 0;
          const savedReq = await reqRepo.save(linkedReq);
          await this.autoReverseServiceBenefitRedemptions(savedReq, em, actor);
        } else {
          linkedReq.recoveryAction = `[PENDING_APPROVAL] ${dto.recoveryType}: ${dto.actionTaken}`;
          await reqRepo.save(linkedReq);
        }
      }

      return saved;
    };

    if (typeof this.dataSource?.transaction === 'function') {
      return await this.dataSource.transaction(async (em) => runCreateRecovery(em));
    }
    return await runCreateRecovery();
  }

  async approveRecoveryLog(
    id: number,
    dto: ApproveRecoveryDto,
    actor?: User,
  ): Promise<ServiceRecoveryLog> {
    if (!actor?.id || String(actor.role).toUpperCase() === 'CUSTOMER') {
      throw new ForbiddenException('Bắt buộc đăng nhập bằng tài khoản Quản lý khách sạn hoặc ADMIN để phê duyệt biên bản đền bù.');
    }
    const log = await this.recoveryLogRepo.findOne({ where: { id } });
    if (!log)
      throw new NotFoundException(`Biên bản recovery #${id} không tồn tại`);
    if (log.status && log.status !== 'PENDING') {
      throw new ConflictException(
        `RECOVERY_ALREADY_DECIDED: Biên bản đền bù #${id} đã được xử lý trước đó (${log.status}).`,
      );
    }

    // Maker-Checker (Section 02.5 & 20.3): Không tự duyệt biên bản đền bù do chính mình lập
    if (log.reportedBy && Number(log.reportedBy) === Number(actor.id)) {
      throw new ForbiddenException(
        'Không thể tự phê duyệt biên bản đền bù do chính mình lập (Nguyên tắc Maker-Checker).',
      );
    }

    if (actor.role === 'EMPLOYEE') {
      const [booking] = await this.dataSource.query(
        'SELECT hotel_id AS hotelId FROM bookings WHERE id = ? LIMIT 1',
        [log.bookingId],
      );
      if (!booking) {
        throw new NotFoundException('Không tìm thấy booking tương ứng với biên bản đền bù.');
      }
      const isManager = await this.isHotelManager(actor.id, booking.hotelId);
      if (!isManager) {
        throw new ForbiddenException(
          'Chỉ Quản lý khách sạn (MANAGER) của cơ sở này hoặc Quản trị viên mới có quyền phê duyệt biên bản đền bù.',
        );
      }
    }

    log.approvedBy = Number(actor.id);
    log.status = dto.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED';
    if (typeof this.dataSource?.transaction === 'function') {
      return this.dataSource.transaction(async (em) => {
        const repo = em?.getRepository ? em.getRepository(ServiceRecoveryLog) : this.recoveryLogRepo;
        return repo.save(log);
      });
    }
    return this.recoveryLogRepo.save(log);
  }

  async getRecoveryLogs(bookingId?: number, actor?: User, hotelId?: number): Promise<ServiceRecoveryLog[]> {
    // Lỗi 06: Lọc phạm vi khách sạn cho EMPLOYEE, cấm rò dữ liệu recovery logs xuyên khách sạn
    if (actor && actor.role !== 'ADMIN') {
      if (bookingId) {
        const [booking] = await this.dataSource.query(
          'SELECT id, user_id AS userId, hotel_id AS hotelId FROM bookings WHERE id = ? LIMIT 1',
          [bookingId],
        );
        if (!booking) {
          throw new NotFoundException(`Booking #${bookingId} không tồn tại`);
        }
        if (actor.role === 'CUSTOMER' && String(booking.userId) !== String(actor.id)) {
          throw new ForbiddenException('Bạn không có quyền xem biên bản sự cố của đơn đặt phòng này.');
        }
        if (actor.role === 'EMPLOYEE') {
          const [staff] = await this.dataSource.query(
            'SELECT id FROM hotel_staff WHERE staff_user_id = ? AND hotel_id = ? AND status = "ACTIVE" LIMIT 1',
            [actor.id, booking.hotelId],
          );
          if (!staff) {
            throw new ForbiddenException('Bạn không thuộc nhân sự khách sạn của đơn đặt phòng này.');
          }
        }
        return this.recoveryLogRepo.find({
          where: { bookingId },
          order: { createdAt: 'DESC' },
        });
      }

      if (actor.role === 'EMPLOYEE') {
        if (hotelId) {
          const [staff] = await this.dataSource.query(
            'SELECT id FROM hotel_staff WHERE staff_user_id = ? AND hotel_id = ? AND status = "ACTIVE" LIMIT 1',
            [actor.id, hotelId],
          );
          if (!staff) {
            throw new ForbiddenException('Bạn không thuộc nhân sự đang hoạt động tại khách sạn này.');
          }
        }
        const qb = this.recoveryLogRepo
          .createQueryBuilder('rl')
          .innerJoin('bookings', 'b', 'b.id = rl.booking_id')
          .where(
            'b.hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = :staffUserId AND status = "ACTIVE")',
            { staffUserId: actor.id },
          );
        if (hotelId) {
          qb.andWhere('b.hotel_id = :hotelId', { hotelId });
        }
        return qb.orderBy('rl.createdAt', 'DESC').getMany();
      }

      return [];
    }

    if (hotelId && !bookingId) {
      return this.recoveryLogRepo
        .createQueryBuilder('rl')
        .innerJoin('bookings', 'b', 'b.id = rl.booking_id')
        .where('b.hotel_id = :hotelId', { hotelId })
        .orderBy('rl.createdAt', 'DESC')
        .getMany();
    }

    const where = bookingId ? { bookingId } : {};
    return this.recoveryLogRepo.find({
      where,
      order: { createdAt: 'DESC' },
    });
  }

  // ============================================================
  // STATISTICS
  // ============================================================

  async getServiceStats(actor?: User, hotelId?: number): Promise<{
    totalCategories: number;
    totalServices: number;
    totalRequests: number;
    pendingRequests: number;
    completedRequests: number;
    breachedSlaRequests: number;
  }> {
    if (actor && actor.role === 'EMPLOYEE') {
      if (hotelId) {
        const [staff] = await this.dataSource.query(
          'SELECT id FROM hotel_staff WHERE staff_user_id = ? AND hotel_id = ? AND status = "ACTIVE" LIMIT 1',
          [actor.id, hotelId],
        );
        if (!staff) {
          throw new ForbiddenException('Bạn không thuộc nhân sự đang hoạt động tại khách sạn này.');
        }
      }
      const totalCategories = await this.categoryRepo.count({ where: { status: 'ACTIVE' } });
      const svcQb = this.roomServiceRepo
        .createQueryBuilder('rs')
        .where('rs.status = :status', { status: 'ACTIVE' })
        .andWhere(
          '(rs.hotelId IS NULL OR rs.hotelId IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = :staffUserId AND status = "ACTIVE"))',
          { staffUserId: actor.id },
        );
      if (hotelId) {
        svcQb.andWhere('(rs.hotelId IS NULL OR rs.hotelId = :hotelId)', { hotelId });
      }

      const buildReqCountQb = () => {
        const qb = this.serviceRequestRepo
          .createQueryBuilder('sr')
          .innerJoin('bookings', 'b', 'b.id = sr.booking_id')
          .where(
            'b.hotel_id IN (SELECT hotel_id FROM hotel_staff WHERE staff_user_id = :staffUserId AND status = "ACTIVE")',
            { staffUserId: actor.id },
          );
        if (hotelId) {
          qb.andWhere('b.hotel_id = :hotelId', { hotelId });
        }
        return qb;
      };

      const [totalServices, totalRequests, pendingRequests, completedRequests, breachedSlaRequests] =
        await Promise.all([
          svcQb.getCount(),
          buildReqCountQb().getCount(),
          buildReqCountQb().andWhere('sr.status = :st', { st: ServiceRequestStatus.PENDING }).getCount(),
          buildReqCountQb().andWhere('sr.status = :st', { st: ServiceRequestStatus.COMPLETED }).getCount(),
          buildReqCountQb().andWhere('sr.isSlaBreahed = :br', { br: true }).getCount(),
        ]);

      return {
        totalCategories,
        totalServices,
        totalRequests,
        pendingRequests,
        completedRequests,
        breachedSlaRequests,
      };
    }

    const [
      totalCategories,
      totalServices,
      totalRequests,
      pendingRequests,
      completedRequests,
      breachedSlaRequests,
    ] = await Promise.all([
      this.categoryRepo.count({ where: { status: 'ACTIVE' } }),
      this.roomServiceRepo.count({ where: { status: 'ACTIVE' } }),
      this.serviceRequestRepo.count(),
      this.serviceRequestRepo.count({
        where: { status: ServiceRequestStatus.PENDING },
      }),
      this.serviceRequestRepo.count({
        where: { status: ServiceRequestStatus.COMPLETED },
      }),
      this.serviceRequestRepo.count({ where: { isSlaBreahed: true } }),
    ]);

    return {
      totalCategories,
      totalServices,
      totalRequests,
      pendingRequests,
      completedRequests,
      breachedSlaRequests,
    };
  }
}
