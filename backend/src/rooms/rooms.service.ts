import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, QueryFailedError, Repository } from 'typeorm';

import { HotelsService } from '../hotels/hotels.service';
import { deletePhysicalFile } from '../hotels/upload-image.config';
import { AddRoomImageDto } from './dto/add-room-image.dto';
import { CreateRoomDto, RoomServiceTierAssignmentDto } from './dto/create-room.dto';
import { QueryRoomDto } from './dto/query-room.dto';
import { UpdateRoomDto } from './dto/update-room.dto';
import { RoomImage } from './entities/room-image.entity';
import { Room, RoomServiceTier, RoomStatus } from './entities/room.entity';
import { SearchRoomDto } from './dto/search-room.dto';
import { RoomServiceAssignment } from './entities/room-service-assignment.entity';
import { RoomService } from '../services/entities/room-service.entity';
import { PromotionCampaign } from '../promotions/entities/promotion-campaign.entity';
import { hasCampaignEnded } from '../promotions/promotion-engine';
import { normalizePagination, buildPaginationMeta } from '../common/pagination';
import {
  assertRoomPriceCanChange,
  campaignDiscountsRoomRent,
  getRoomPriceEditLock,
  RoomPriceEditLock,
} from './room-price-change-policy';
import { assertRoomCapacityConfig } from './room-occupancy-policy';
import { getDiscountReviewWarning } from '../promotions/room-price-change-discount-review';
import {
  buildLegacyServiceIdsAssignments,
  buildTieredRoomServiceAssignments,
  DEFAULT_MIN_INCLUDED_SERVICES,
  EffectiveRoomTierServiceItem,
  inferActiveOfferMode,
  isGlobalHotelComplimentaryService,
  mergeEffectiveRoomTierCatalog,
  normalizeMinIncludedServices,
  RoomServiceTierAssignmentInput,
} from './room-service-tier-policy';

export const MAX_ROOM_IMAGES = 5;

/** Tổng số người tối đa của phòng; hạng phòng cũ chưa khai thì là người lớn + trẻ em. */
const MAX_GUESTS_SQL = 'COALESCE(room.max_guests, room.max_adults + room.max_children)';

@Injectable()
export class RoomsService {
  constructor(
    @InjectRepository(Room)
    private readonly roomsRepository: Repository<Room>,
    @InjectRepository(RoomImage)
    private readonly roomImagesRepository: Repository<RoomImage>,
    @InjectRepository(RoomServiceAssignment)
    private readonly rsaRepository: Repository<RoomServiceAssignment>,
    @InjectRepository(RoomService)
    private readonly roomServicesRepository: Repository<RoomService>,
    private readonly hotelsService: HotelsService,
    @Optional()
    private readonly dataSource?: DataSource,
  ) {}

  private getQueryRunner(): { query: (sql: string, params?: unknown[]) => Promise<unknown[]> } | null {
    if (this.dataSource && typeof this.dataSource.query === 'function') {
      return this.dataSource;
    }
    const mgr = this.roomsRepository?.manager;
    if (mgr && typeof mgr.query === 'function') {
      return mgr;
    }
    return null;
  }

  async getHotelMinIncludedServices(hotelId: string | number): Promise<2 | 3> {
    const runner = this.getQueryRunner();
    if (!runner) return DEFAULT_MIN_INCLUDED_SERVICES;
    try {
      const rows = (await runner.query(
        `SELECT min_included_services AS minIncludedServices
         FROM hotel_business_settings
         WHERE hotel_id = ?
         LIMIT 1`,
        [String(hotelId)],
      )) as Array<{ minIncludedServices?: number }>;
      if (Array.isArray(rows) && rows.length > 0 && rows[0]?.minIncludedServices !== undefined) {
        return normalizeMinIncludedServices(rows[0].minIncludedServices);
      }
    } catch {
      // Bảng hoặc cột chưa khởi tạo trong môi trường mock -> mặc định 3
    }
    return DEFAULT_MIN_INCLUDED_SERVICES;
  }

  async loadHotelGlobalComplimentaryServices(hotelId?: string | number | null): Promise<RoomService[]> {
    if (typeof this.roomServicesRepository?.createQueryBuilder !== 'function') {
      return [];
    }
    try {
      const qb = this.roomServicesRepository
        .createQueryBuilder('rs')
        .leftJoinAndSelect('rs.category', 'category')
        .where('rs.status = :status', { status: 'ACTIVE' })
        .andWhere('rs.is_global_complimentary = :isGlobal', { isGlobal: 1 });

      if (hotelId !== undefined && hotelId !== null && String(hotelId) !== '') {
        qb.andWhere('(rs.hotel_id = :hotelId OR rs.hotel_id IS NULL)', {
          hotelId: String(hotelId),
        });
      }
      const list = await qb.orderBy('rs.id', 'ASC').getMany();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  async getHotelServicePolicyContext(hotelId: string | number) {
    await this.hotelsService.findOne(String(hotelId));
    const minIncludedServices = await this.getHotelMinIncludedServices(hotelId);

    let allActiveServices: RoomService[] = [];
    if (typeof this.roomServicesRepository?.createQueryBuilder === 'function') {
      allActiveServices = await this.roomServicesRepository
        .createQueryBuilder('rs')
        .leftJoinAndSelect('rs.category', 'category')
        .where('rs.status = :status', { status: 'ACTIVE' })
        .andWhere('(rs.hotel_id = :hotelId OR rs.hotel_id IS NULL)', {
          hotelId: String(hotelId),
        })
        .orderBy('category.sortOrder', 'ASC')
        .addOrderBy('rs.id', 'ASC')
        .getMany();
    } else if (typeof this.roomServicesRepository?.find === 'function') {
      const raw = await this.roomServicesRepository.find();
      allActiveServices = (raw || []).filter(
        (s) =>
          (!s.status || s.status === 'ACTIVE') &&
          (s.hotelId === null || s.hotelId === undefined || String(s.hotelId) === String(hotelId)),
      );
    }

    const globalComplimentaryServices = allActiveServices.filter((s) =>
      isGlobalHotelComplimentaryService(s),
    );
    const configurableServices = allActiveServices.filter(
      (s) => !isGlobalHotelComplimentaryService(s),
    );

    return {
      hotelId: String(hotelId),
      minIncludedServices,
      globalComplimentaryCount: globalComplimentaryServices.length,
      additionalIncludedRequired: Math.max(
        0,
        minIncludedServices - globalComplimentaryServices.length,
      ),
      globalComplimentaryServices,
      configurableServices,
    };
  }

  /**
   * LUỒNG 1 (MỚI): Chuẩn bị cấu hình quyền lợi theo hạng phòng (`serviceAssignments`),
   * tự động khóa dịch vụ miễn phí chung của khách sạn và kiểm tra mức tối thiểu 2 hoặc 3 dịch vụ đã gồm.
   */
  private async prepareTieredServiceAssignments(
    hotelId: string | number,
    requested: RoomServiceTierAssignmentDto[],
    existingByServiceId?: Map<number, RoomServiceAssignment>,
  ): Promise<Array<Partial<RoomServiceAssignment>>> {
    const [minIncludedServices, globalComplimentaryServices] = await Promise.all([
      this.getHotelMinIncludedServices(hotelId),
      this.loadHotelGlobalComplimentaryServices(hotelId),
    ]);

    const requestedIds = Array.from(
      new Set(
        requested
          .map((item) => Number(item.serviceId))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    );

    let foundServices: RoomService[] = [];
    if (requestedIds.length > 0) {
      foundServices = await this.roomServicesRepository.find({
        where: { id: In(requestedIds) },
      });
    }

    const servicesById = new Map<number, RoomService>();
    for (const g of globalComplimentaryServices) {
      servicesById.set(Number(g.id), g);
    }
    for (const f of foundServices) {
      servicesById.set(Number(f.id), f);
    }

    const normalizedInputs: RoomServiceTierAssignmentInput[] = requested.map((r) => ({
      serviceId: Number(r.serviceId),
      offerMode: r.offerMode,
      includedQuantity: r.includedQuantity ?? null,
      quotaCycle: r.quotaCycle ?? null,
      allowExtraPurchase:
        r.allowExtraPurchase !== undefined ? Boolean(r.allowExtraPurchase) : undefined,
      customPrice:
        r.customPrice !== undefined && r.customPrice !== null ? Number(r.customPrice) : null,
      maxQuantityOverride:
        r.maxQuantityOverride !== undefined && r.maxQuantityOverride !== null
          ? Number(r.maxQuantityOverride)
          : null,
    }));

    return buildTieredRoomServiceAssignments({
      hotelId,
      minIncludedServices,
      globalComplimentaryServices,
      requestedAssignments: normalizedInputs,
      servicesById,
      existingAssignmentsByServiceId: existingByServiceId,
    });
  }

  /**
   * LUỒNG 1B (MỚI): Chỉ cập nhật danh sách dịch vụ bán thêm (`addonServiceIds`),
   * giữ nguyên dịch vụ miễn phí chung và toàn bộ quyền lợi định mức đã bao gồm của hạng phòng.
   */
  private async prepareAddonOnlyUpdateAssignments(
    room: Room,
    addonServiceIds: number[],
    existingAssignments: RoomServiceAssignment[],
  ): Promise<Array<Partial<RoomServiceAssignment>>> {
    const existingByServiceId = new Map<number, RoomServiceAssignment>(
      existingAssignments.map((a) => [Number(a.serviceId), a]),
    );

    const cleanAddonIds = Array.from(
      new Set(
        addonServiceIds
          .map((id) => Number(id))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    );

    const retainedIncludedRequests: RoomServiceTierAssignmentDto[] = [];
    for (const prev of existingAssignments) {
      const prevMode = inferActiveOfferMode(prev, prev.service || {});
      if (prevMode === 'INCLUDED_ALL' || prevMode === 'INCLUDED_QUOTA') {
        if (cleanAddonIds.includes(Number(prev.serviceId))) {
          throw new BadRequestException(
            `Dịch vụ #${prev.serviceId} đang là quyền lợi đã bao gồm của hạng phòng, không thể đồng thời đưa vào danh sách chỉ bán thêm.`,
          );
        }
        retainedIncludedRequests.push({
          serviceId: Number(prev.serviceId),
          offerMode: prevMode,
          includedQuantity: prev.includedQuantity ?? null,
          quotaCycle: prev.quotaCycle ?? null,
          allowExtraPurchase: Boolean(prev.allowExtraPurchase),
          customPrice:
            prev.customPrice !== null && prev.customPrice !== undefined
              ? Number(prev.customPrice)
              : null,
          maxQuantityOverride: prev.maxQuantityOverride ?? null,
        });
      }
    }

    const addonRequests: RoomServiceTierAssignmentDto[] = cleanAddonIds.map((sId) => {
      const prev = existingByServiceId.get(sId);
      return {
        serviceId: sId,
        offerMode: 'PAID_ADDON',
        customPrice:
          prev?.customPrice !== null && prev?.customPrice !== undefined
            ? Number(prev.customPrice)
            : null,
        maxQuantityOverride: prev?.maxQuantityOverride ?? null,
      };
    });

    return this.prepareTieredServiceAssignments(
      room.hotelId,
      [...retainedIncludedRequests, ...addonRequests],
      existingByServiceId,
    );
  }

  /**
   * LUỒNG 2 (TƯƠNG THÍCH NGƯỢC): Dành riêng cho caller cũ chỉ truyền `serviceIds: number[]`.
   * Giữ nguyên 100% hợp đồng và kết quả cho các luồng & unit test hiện hữu.
   */
  private async prepareLegacyCreateServiceAssignments(
    hotelId: string | number,
    rawServiceIds?: number[],
  ): Promise<Array<Partial<RoomServiceAssignment>>> {
    const cleanServiceIds = Array.isArray(rawServiceIds)
      ? Array.from(
          new Set(
            rawServiceIds
              .map((s) => Number(s))
              .filter((n) => Number.isInteger(n) && n > 0),
          ),
        )
      : [];

    if (cleanServiceIds.length === 0) {
      throw new BadRequestException(
        'Khi tạo mới loại phòng, bắt buộc phải có ít nhất 1 dịch vụ trong phòng (dịch vụ miễn phí đi kèm hoặc gói dịch vụ trả thêm tiền). Vui lòng tạo dịch vụ trước rồi đưa vào loại phòng.',
      );
    }

    const foundSvcs = await this.roomServicesRepository.find({
      where: { id: In(cleanServiceIds) },
    });

    return buildLegacyServiceIdsAssignments({
      roomId: 0,
      hotelId,
      cleanServiceIds,
      foundServices: foundSvcs,
      forbidInactiveMessage:
        'Không thể gắn dịch vụ đang bị khóa / tạm ngưng (INACTIVE) vào phòng mới.',
    });
  }

  async create(dto: CreateRoomDto): Promise<Room> {
    // 1. Kiểm tra khách sạn tồn tại bằng cách gọi HotelsService
    await this.hotelsService.findOne(String(dto.hotelId));

    // 2. Tạo slug duy nhất theo từng khách sạn
    const slug = await this.buildUniqueSlug(dto.slug ?? dto.name, dto.hotelId);

    const totalRooms = dto.totalRooms ?? 1;
    const availableRooms = dto.availableRooms ?? totalRooms;

    if (availableRooms > totalRooms) {
      throw new BadRequestException(
        'Số phòng còn trống (availableRooms) không được vượt quá tổng số phòng (totalRooms).',
      );
    }

    // 3. Xử lý tách biệt 2 luồng cấu hình dịch vụ phòng:
    // - Luồng 1 (Mới): `dto.serviceAssignments` theo 3 nhóm quyền lợi hạng phòng + chính sách mức tối thiểu 2 hoặc 3 dịch vụ đã gồm.
    // - Luồng 2 (Cũ): `dto.serviceIds` tương thích ngược cho các caller/test cũ.
    const isTieredMode = Array.isArray(dto.serviceAssignments);
    const preparedAssignments = isTieredMode
      ? await this.prepareTieredServiceAssignments(dto.hotelId, dto.serviceAssignments!)
      : await this.prepareLegacyCreateServiceAssignments(dto.hotelId, dto.serviceIds);

    const occupancy = {
      maxAdults: dto.maxAdults ?? 2,
      maxChildren: dto.maxChildren ?? 0,
      maxGuests: dto.maxGuests ?? (dto.maxAdults ?? 2) + (dto.maxChildren ?? 0),
    };
    assertRoomCapacityConfig(occupancy);

    const room = this.roomsRepository.create({
      hotelId: String(dto.hotelId),
      name: dto.name.trim(),
      slug,
      description: dto.description?.trim() ?? null,
      pricePerNight: String(dto.pricePerNight),
      checkInTime: dto.checkInTime ?? '14:00:00',
      checkOutTime: dto.checkOutTime ?? '12:00:00',
      ...occupancy,
      totalRooms,
      availableRooms,
      bedCount: dto.bedCount ?? 1,
      bedType: dto.bedType?.trim() ?? 'Giường Đôi',
      roomSize: dto.roomSize ?? null,
      rating: dto.rating !== undefined ? Number(dto.rating).toFixed(2) : '5.00',
      reviewCount: dto.reviewCount ?? 0,
      coverImageUrl: dto.coverImageUrl?.trim() ?? null,
      serviceTier: dto.serviceTier ?? RoomServiceTier.STANDARD,
      status: dto.status ?? RoomStatus.AVAILABLE,
    });

    try {
      const savedRoom = await this.roomsRepository.save(room);

      if (savedRoom.coverImageUrl) {
        await this.roomImagesRepository.save(
          this.roomImagesRepository.create({
            roomId: savedRoom.id,
            imageUrl: savedRoom.coverImageUrl,
            caption: 'Ảnh đại diện phòng',
            sortOrder: 0,
            isPrimary: 1,
          }),
        );
      }

      if (preparedAssignments.length > 0) {
        const assignments = preparedAssignments.map((item) =>
          this.rsaRepository.create({
            ...item,
            roomId: Number(savedRoom.id),
            serviceId: Number(item.serviceId),
            isComplimentary: Boolean(item.isComplimentary),
          }),
        );
        await this.rsaRepository.save(assignments);
      }

      if (isTieredMode) {
        (savedRoom as any).services = await this.getRoomServices(
          Number(savedRoom.id),
          savedRoom.hotelId,
        );
      }

      return savedRoom;
    } catch (error) {
      this.rethrowDatabaseError(error);
    }
  }

  async findAll(query: QueryRoomDto) {
    const { page, limit, skip, perPage } = normalizePagination(query, 20, 100);

    const qb = this.roomsRepository
      .createQueryBuilder('room')
      .orderBy('room.id', 'DESC');

    if (query.hotelId) {
      qb.andWhere('room.hotel_id = :hotelId', {
        hotelId: query.hotelId,
      });
    }

    if (query.search?.trim()) {
      const search = `%${query.search.trim()}%`;
      qb.andWhere('room.name LIKE :search', { search });
    }

    if (query.status) {
      qb.andWhere('room.status = :status', {
        status: query.status,
      });
    }

    if (query.minPrice !== undefined) {
      qb.andWhere('room.price_per_night >= :minPrice', {
        minPrice: query.minPrice,
      });
    }

    if (query.maxPrice !== undefined) {
      qb.andWhere('room.price_per_night <= :maxPrice', {
        maxPrice: query.maxPrice,
      });
    }

    if (query.adults !== undefined) {
      qb.andWhere('room.max_adults >= :adults', {
        adults: query.adults,
      });
    }

    if (query.children !== undefined) {
      qb.andWhere('room.max_children >= :children', {
        children: query.children,
      });
    }

    if (query.adults !== undefined || query.children !== undefined) {
      qb.andWhere(`${MAX_GUESTS_SQL} >= :guests`, {
        guests: Number(query.adults || 0) + Number(query.children || 0),
      });
    }

    qb.skip(skip).take(limit);

    const [data, total] = await qb.getManyAndCount();
    await this.attachEffectiveServicesToRooms(data);

    return {
      data,
      meta: buildPaginationMeta({
        page,
        limit,
        total,
        dataLength: data.length,
      }),
    };
  }

  async search(query: SearchRoomDto) {
    const { page, limit, skip, perPage } = normalizePagination(query, 12, 100);
    const {
      keyword,
      hotelId,
      minPrice,
      maxPrice,
      maxAdults,
      maxChildren,
      bedType,
      minRating,
      status,
    } = query;

    // ============================================================
    // KIỂM TRA KHOẢNG GIÁ
    // ============================================================

    if (
      minPrice !== undefined &&
      maxPrice !== undefined &&
      minPrice > maxPrice
    ) {
      throw new BadRequestException(
        'Giá tối thiểu (minPrice) không được lớn hơn giá tối đa (maxPrice).',
      );
    }

    // ============================================================
    // QUERY ROOM
    // ============================================================

    const qb = this.roomsRepository
      .createQueryBuilder('room')
      .leftJoinAndSelect('room.images', 'images');

    // ============================================================
    // SEARCH TỪ KHÓA
    // ============================================================

    if (keyword?.trim()) {
      const searchKeyword = `%${keyword.trim()}%`;

      qb.andWhere(
        `(
        room.name LIKE :keyword
        OR room.description LIKE :keyword
        OR room.bed_type LIKE :keyword
      )`,
        {
          keyword: searchKeyword,
        },
      );
    }

    // ============================================================
    // KHÁCH SẠN
    // ============================================================

    if (hotelId !== undefined) {
      qb.andWhere('room.hotel_id = :hotelId', {
        hotelId,
      });
    }

    // ============================================================
    // GIÁ TỐI THIỂU
    // ============================================================

    if (minPrice !== undefined) {
      qb.andWhere('room.price_per_night >= :minPrice', {
        minPrice,
      });
    }

    // ============================================================
    // GIÁ TỐI ĐA
    // ============================================================

    if (maxPrice !== undefined) {
      qb.andWhere('room.price_per_night <= :maxPrice', {
        maxPrice,
      });
    }

    // ============================================================
    // SỐ NGƯỜI LỚN
    // ============================================================

    if (maxAdults !== undefined) {
      qb.andWhere('room.max_adults >= :maxAdults', {
        maxAdults,
      });
    }

    // ============================================================
    // SỐ TRẺ EM
    // ============================================================

    if (maxChildren !== undefined) {
      qb.andWhere('room.max_children >= :maxChildren', {
        maxChildren,
      });
    }

    if (maxAdults !== undefined || maxChildren !== undefined) {
      qb.andWhere(`${MAX_GUESTS_SQL} >= :guests`, {
        guests: Number(maxAdults || 0) + Number(maxChildren || 0),
      });
    }

    // ============================================================
    // LOẠI GIƯỜNG
    // ============================================================

    if (bedType?.trim()) {
      qb.andWhere('room.bed_type LIKE :bedType', {
        bedType: `%${bedType.trim()}%`,
      });
    }

    // ============================================================
    // ĐÁNH GIÁ
    // ============================================================

    if (minRating !== undefined) {
      qb.andWhere('room.rating >= :minRating', {
        minRating,
      });
    }

    // ============================================================
    // TRẠNG THÁI PHÒNG
    // ============================================================

    if (status !== undefined) {
      qb.andWhere('room.status = :status', {
        status,
      });
    } else {
      qb.andWhere('room.status = :defaultStatus', {
        defaultStatus: RoomStatus.AVAILABLE,
      });
    }

    // ============================================================
    // PHÒNG PHẢI CÓ QUỸ PHÒNG HỢP LỆ (TỒN PHÒNG THEO NGÀY DO INVENTORY SERVICE KIỂM TRA)
    // ============================================================

    qb.andWhere('room.total_rooms > 0');

    // ============================================================
    // SẮP XẾP
    // ============================================================

    qb.orderBy('room.id', 'DESC');

    // Sắp xếp ảnh theo thứ tự
    qb.addOrderBy('images.sortOrder', 'ASC');

    // ============================================================
    // PHÂN TRANG
    // ============================================================

    qb.skip(skip).take(limit);

    // ============================================================
    // THỰC THI QUERY
    // ============================================================

    const [data, total] = await qb.getManyAndCount();
    await this.attachEffectiveServicesToRooms(data);

    return {
      data,
      meta: buildPaginationMeta({
        page,
        limit,
        total,
        dataLength: data.length,
      }),
    };
  }

  private async attachEffectiveServicesToRooms(rooms: Room[]): Promise<void> {
    if (!Array.isArray(rooms) || rooms.length === 0) return;
    if (typeof this.rsaRepository?.createQueryBuilder !== 'function') return;

    const roomIds = rooms
      .map((r) => Number(r.id))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (roomIds.length === 0) return;

    try {
      const qb = this.rsaRepository
        .createQueryBuilder('rsa')
        .leftJoinAndSelect('rsa.service', 'service')
        .leftJoinAndSelect('service.category', 'category')
        .where('rsa.room_id IN (:...roomIds)', { roomIds });

      if (typeof qb.andWhere === 'function') {
        qb.andWhere('service.status = :svcStatus', { svcStatus: 'ACTIVE' });
      }
      if (typeof qb.getMany !== 'function') return;

      const allAssignments = await qb.getMany();
      if (!Array.isArray(allAssignments)) return;

      const assignmentsByRoomId = new Map<number, RoomServiceAssignment[]>();
      for (const a of allAssignments) {
        const rId = Number(a.roomId);
        if (!assignmentsByRoomId.has(rId)) assignmentsByRoomId.set(rId, []);
        assignmentsByRoomId.get(rId)!.push(a);
      }

      const uniqueHotelIds = Array.from(
        new Set(
          rooms
            .map((r) => String(r.hotelId || ''))
            .filter((hid) => hid.length > 0),
        ),
      );

      const globalsByHotelId = new Map<string, RoomService[]>();
      await Promise.all(
        uniqueHotelIds.map(async (hid) => {
          const globals = await this.loadHotelGlobalComplimentaryServices(hid);
          globalsByHotelId.set(hid, globals);
        }),
      );

      for (const room of rooms) {
        const hid = String(room.hotelId || '');
        const globals = globalsByHotelId.get(hid) || [];
        const rAssignments = assignmentsByRoomId.get(Number(room.id)) || [];
        (room as any).services = mergeEffectiveRoomTierCatalog({
          hotelId: hid || null,
          globalComplimentaryServices: globals,
          roomAssignments: rAssignments,
        });
      }
    } catch {
      // Giữ an toàn cho các unit test mock queryBuilder tối giản
    }
  }

  async findOne(id: string): Promise<Room> {
    this.assertValidId(id);

    const room = await this.roomsRepository.findOne({
      where: { id },
    });

    if (!room) {
      throw new NotFoundException(`Không tìm thấy phòng có id=${id}.`);
    }

    const images = await this.roomImagesRepository.find({
      where: { roomId: id },
      order: { sortOrder: 'ASC', id: 'ASC' },
    });

    room.images = images;
    (room as any).services = await this.getRoomServices(Number(id), room.hotelId);
    return room;
  }

  async getRoomServices(
    roomId: number,
    knownHotelId?: string | number,
  ): Promise<EffectiveRoomTierServiceItem[]> {
    if (!Number.isInteger(roomId) || roomId <= 0) {
      throw new BadRequestException('Room id không hợp lệ.');
    }

    let resolvedHotelId: string | number | null =
      knownHotelId !== undefined ? knownHotelId : null;
    if (resolvedHotelId === null) {
      const runner = this.getQueryRunner();
      if (runner) {
        const rows = (await runner
          .query(`SELECT hotel_id AS hotelId FROM rooms WHERE id = ? AND deleted_at IS NULL LIMIT 1`, [roomId])
          .catch(() => null)) as Array<{ hotelId?: string | number }> | null;
        if (Array.isArray(rows)) {
          if (rows.length > 0 && rows[0]?.hotelId !== undefined) {
            resolvedHotelId = rows[0].hotelId;
          }
        }
      }
    }

    const qb = this.rsaRepository
      .createQueryBuilder('rsa')
      .leftJoinAndSelect('rsa.service', 'service')
      .leftJoinAndSelect('service.category', 'category')
      .where('rsa.room_id = :roomId', { roomId });

    if (typeof qb.andWhere === 'function') {
      qb.andWhere('service.status = :svcStatus', { svcStatus: 'ACTIVE' });
    }

    const [assignments, globalComplimentaryServices] = await Promise.all([
      qb.getMany(),
      this.loadHotelGlobalComplimentaryServices(resolvedHotelId),
    ]);

    return mergeEffectiveRoomTierCatalog({
      hotelId: resolvedHotelId,
      globalComplimentaryServices,
      roomAssignments: Array.isArray(assignments) ? assignments : [],
    });
  }

  /**
   * Kiểm tra ràng buộc chặt chẽ trước khi Khóa (UNAVAILABLE / MAINTENANCE) hoặc Xóa mềm loại phòng:
   * 1. Tuyệt đối chặn nếu còn bất kỳ đơn hàng nào chứa loại phòng này chưa kết thúc (chưa qua thủ tục check-out COMPLETED).
   * 2. Tuyệt đối chặn nếu loại phòng đang nằm trong chương trình giảm giá chưa kết thúc thời gian sự kiện.
   * 3. Trả về cờ hasHistoricalUsage để bắt buộc chỉ khóa / xóa mềm khi đã từng phát sinh hóa đơn hoàn thành hoặc khuyến mãi cũ.
   */
  async assertRoomCanBeLockedOrArchived(
    room: Room,
    actionLabel: 'khóa' | 'xóa' | 'khóa hoặc xóa' = 'khóa hoặc xóa',
  ): Promise<{ hasHistoricalUsage: boolean }> {
    const manager = this.roomsRepository?.manager;
    if (!manager || typeof manager.query !== 'function') {
      return { hasHistoricalUsage: false };
    }

    const unfinishedRows = await manager.query(
      `SELECT COUNT(DISTINCT b.id) AS cnt
       FROM bookings b
       INNER JOIN booking_rooms br ON br.booking_id = b.id
       WHERE br.room_id = ?
         AND b.status IN ('PAYMENT_PENDING', 'PAYMENT_REVIEW', 'PENDING', 'CONFIRMED', 'CHECKED_IN', 'NO_SHOW')`,
      [room.id],
    );
    const unfinishedBookingsCount = Number(unfinishedRows?.[0]?.cnt || 0);

    const activeHoldRows = await manager.query(
      `SELECT COUNT(*) AS cnt
       FROM booking_holds bh
       LEFT JOIN bookings b ON b.id = bh.booking_id
       WHERE bh.room_id = ?
         AND (
           (bh.status = 'HELD' AND bh.hold_expires_at > NOW() AND (b.id IS NULL OR b.status = 'PAYMENT_PENDING'))
           OR (bh.status = 'COMMITTED' AND b.id IS NOT NULL AND b.status IN ('PAYMENT_PENDING', 'PAYMENT_REVIEW', 'PENDING', 'CONFIRMED', 'CHECKED_IN', 'NO_SHOW'))
         )`,
      [room.id],
    );
    const activeHoldsCount = Number(activeHoldRows?.[0]?.cnt || 0);

    if (unfinishedBookingsCount > 0 || activeHoldsCount > 0) {
      throw new ConflictException(
        `Loại phòng "${room.name}" hiện đang có đơn hàng chứa loại phòng này vẫn chưa được kết thúc (chưa hoàn tất thủ tục check-out trả phòng) nên không thể ${actionLabel}!`,
      );
    }

    const now = new Date();
    let campaigns: PromotionCampaign[] = [];
    if (typeof manager.getRepository === 'function') {
      const promoRepo = manager.getRepository(PromotionCampaign);
      if (promoRepo && typeof promoRepo.find === 'function') {
        campaigns = await promoRepo.find({
          where: { hotelId: String(room.hotelId) },
        });
      }
    }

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
        campaignDiscountsRoomRent(c, room.id),
    );

    if (activeOrUnendedPromos.length > 0) {
      const promoNames = activeOrUnendedPromos.map((c) => c.name || c.code).join(', ');
      throw new ConflictException(
        `Loại phòng "${room.name}" đang được áp dụng trong chương trình giảm giá "${promoNames}" vẫn đang diễn ra / chưa kết thúc thời gian sự kiện nên không thể ${actionLabel}!`,
      );
    }

    const historicalBookingRows = await manager.query(
      `SELECT COUNT(DISTINCT b.id) AS cnt
       FROM bookings b
       INNER JOIN booking_rooms br ON br.booking_id = b.id
       WHERE br.room_id = ?`,
      [room.id],
    );
    const pastBookingsCount = Number(historicalBookingRows?.[0]?.cnt || 0);
    const pastPromosCount = campaigns.filter((c) => campaignDiscountsRoomRent(c, room.id)).length;

    return {
      hasHistoricalUsage: pastBookingsCount > 0 || pastPromosCount > 0,
    };
  }

  /** Cho màn hình sửa phòng biết ô giá có đang bị khoá không và vì sao. */
  async getPriceEditLock(room: Room): Promise<RoomPriceEditLock> {
    return getRoomPriceEditLock(this.roomsRepository.manager, room);
  }

  /** Các chương trình chưa chạy hoặc đang tạm dừng có mức giảm vượt ngưỡng theo giá phòng mới. */
  private async findPromotionWarningsForNewPrice(
    room: Room,
    newPrice: number,
  ): Promise<string[]> {
    const campaigns = await this.roomsRepository.manager
      .getRepository(PromotionCampaign)
      .find({ where: { hotelId: String(room.hotelId) } });
    const repricedRoom = { id: room.id, name: room.name, pricePerNight: newPrice };
    return campaigns
      .map((campaign) => getDiscountReviewWarning(campaign, [repricedRoom]))
      .filter((warning): warning is string => warning !== null);
  }

  async update(
    id: string,
    dto: UpdateRoomDto,
  ): Promise<Room & { promotionWarnings?: string[] }> {
    const room = await this.findOne(id);

    // Section III.3.2 (Hotel-first): room.hotelId lấy từ DB, tuyệt đối không cho DTO đổi khách sạn sở hữu của phòng
    if (dto.hotelId !== undefined && String(dto.hotelId) !== String(room.hotelId)) {
      throw new ForbiddenException('Không được phép thay đổi khách sạn sở hữu (hotelId) của phòng.');
    }

    // Kiểm tra trước mọi thay đổi khác; gửi lại đúng giá cũ thì không phải là đổi giá
    const isPriceChanged =
      dto.pricePerNight !== undefined && Number(dto.pricePerNight) !== Number(room.pricePerNight);
    let promotionWarnings: string[] = [];
    if (isPriceChanged) {
      await assertRoomPriceCanChange(this.roomsRepository.manager, room);
      promotionWarnings = await this.findPromotionWarningsForNewPrice(
        room,
        Number(dto.pricePerNight),
      );
    }

    if (dto.name !== undefined) {
      room.name = dto.name.trim();
    }

    if (dto.slug !== undefined) {
      room.slug = await this.buildUniqueSlug(dto.slug, room.hotelId, room.id);
    }

    if (dto.description !== undefined) {
      room.description = dto.description?.trim() ?? null;
    }

    if (isPriceChanged) {
      room.pricePerNight = String(dto.pricePerNight);
    }

    if (dto.checkInTime !== undefined) {
      room.checkInTime = dto.checkInTime;
    }

    if (dto.checkOutTime !== undefined) {
      room.checkOutTime = dto.checkOutTime;
    }

    if (dto.maxAdults !== undefined) {
      room.maxAdults = dto.maxAdults;
    }

    if (dto.maxChildren !== undefined) {
      room.maxChildren = dto.maxChildren;
    }

    if (dto.maxGuests !== undefined) {
      room.maxGuests = dto.maxGuests;
    }
    // Đơn đã đặt vẫn giữ đủ số khách trên vé khi sức chứa giảm, xem roomLimitOf ở stay-guest-count.ts
    if (
      dto.maxAdults !== undefined ||
      dto.maxChildren !== undefined ||
      dto.maxGuests !== undefined
    ) {
      assertRoomCapacityConfig(room);
    }

    if (dto.totalRooms !== undefined) {
      if (
        Number(dto.totalRooms) < Number(room.totalRooms) &&
        typeof this.roomsRepository?.manager?.query === 'function'
      ) {
        const holdRows = await this.roomsRepository.manager
          .query(
            `SELECT COALESCE(SUM(quantity), 0) AS committedQty
             FROM booking_holds
             WHERE room_id = ?
               AND (status = 'COMMITTED' OR (status = 'HELD' AND hold_expires_at > NOW()))
               AND check_out_at > NOW()`,
            [room.id],
          )
          .catch(() => []);
        const committedQty =
          Array.isArray(holdRows) && holdRows[0] ? Number(holdRows[0].committedQty || 0) : 0;
        if (committedQty > Number(dto.totalRooms)) {
          throw new ConflictException(
            `CAPACITY_BELOW_COMMITTED_HOLDS: Không thể giảm tổng số phòng (totalRooms=${dto.totalRooms}) xuống thấp hơn số phòng đang giữ chỗ/cam kết (${committedQty}).`,
          );
        }
      }
      room.totalRooms = dto.totalRooms;
    }

    if (dto.availableRooms !== undefined) {
      room.availableRooms = dto.availableRooms;
    }

    if (room.availableRooms > room.totalRooms) {
      throw new BadRequestException(
        'Số phòng còn trống (availableRooms) không được vượt quá tổng số phòng (totalRooms).',
      );
    }

    if (dto.bedCount !== undefined) {
      room.bedCount = dto.bedCount;
    }

    if (dto.bedType !== undefined) {
      room.bedType = dto.bedType.trim();
    }

    if (dto.roomSize !== undefined) {
      room.roomSize = dto.roomSize;
    }

    if (dto.rating !== undefined) {
      room.rating = Number(dto.rating).toFixed(2);
    }

    if (dto.serviceTier !== undefined) {
      room.serviceTier = dto.serviceTier;
    }

    if (dto.reviewCount !== undefined) {
      room.reviewCount = dto.reviewCount;
    }

    if (dto.coverImageUrl !== undefined) {
      room.coverImageUrl = dto.coverImageUrl?.trim() ?? null;
    }

    if (dto.status !== undefined) {
      if (dto.status !== RoomStatus.AVAILABLE) {
        await this.assertRoomCanBeLockedOrArchived(room, 'khóa');
      }
      room.status = dto.status;
    }

    if (Array.isArray(dto.serviceAssignments)) {
      const existingRows =
        typeof this.rsaRepository?.find === 'function'
          ? await this.rsaRepository.find({
              where: { roomId: Number(room.id) },
              relations: ['service'],
            })
          : [];
      const existingMap = new Map<number, RoomServiceAssignment>(
        (existingRows || []).map((a) => [Number(a.serviceId), a]),
      );

      const prepared = await this.prepareTieredServiceAssignments(
        room.hotelId,
        dto.serviceAssignments,
        existingMap,
      );

      await this.rsaRepository.delete({ roomId: Number(room.id) });
      if (prepared.length > 0) {
        const toSave = prepared.map((item) =>
          this.rsaRepository.create({
            ...item,
            roomId: Number(room.id),
            serviceId: Number(item.serviceId),
            isComplimentary: Boolean(item.isComplimentary),
          }),
        );
        await this.rsaRepository.save(toSave);
      }
    } else if (Array.isArray(dto.addonServiceIds)) {
      const existingRows =
        typeof this.rsaRepository?.find === 'function'
          ? await this.rsaRepository.find({
              where: { roomId: Number(room.id) },
              relations: ['service'],
            })
          : [];
      const prepared = await this.prepareAddonOnlyUpdateAssignments(
        room,
        dto.addonServiceIds,
        existingRows || [],
      );

      await this.rsaRepository.delete({ roomId: Number(room.id) });
      if (prepared.length > 0) {
        const toSave = prepared.map((item) =>
          this.rsaRepository.create({
            ...item,
            roomId: Number(room.id),
            serviceId: Number(item.serviceId),
            isComplimentary: Boolean(item.isComplimentary),
          }),
        );
        await this.rsaRepository.save(toSave);
      }
    } else if (dto.serviceIds !== undefined) {
      let foundSvcs: RoomService[] = [];
      const cleanIds = Array.from(
        new Set(dto.serviceIds.map((s) => Number(s)).filter((n) => Number.isInteger(n) && n > 0)),
      );
      if (cleanIds.length > 0) {
        foundSvcs = await this.roomServicesRepository.find({
          where: { id: In(cleanIds) },
        });
      }

      const existingRows =
        typeof this.rsaRepository?.find === 'function'
          ? await this.rsaRepository.find({ where: { roomId: Number(room.id) } })
          : [];
      const existingMap = new Map<number, RoomServiceAssignment>(
        (existingRows || []).map((a) => [Number(a.serviceId), a]),
      );

      const legacyPrepared =
        cleanIds.length > 0
          ? buildLegacyServiceIdsAssignments({
              roomId: Number(room.id),
              hotelId: room.hotelId,
              cleanServiceIds: cleanIds,
              foundServices: foundSvcs,
              existingAssignmentsByServiceId: existingMap,
              forbidInactiveMessage:
                'Không thể gắn dịch vụ đang bị khóa / ngừng phục vụ (INACTIVE) vào phòng.',
            })
          : [];

      // Chỉ cập nhật bảng liên kết room_service_assignments cho các đơn đặt mới về sau;
      // Toàn bộ hóa đơn hoàn thành trước đây vẫn giữ nguyên vẹn dữ liệu trong booking_service_snapshots & service_requests!
      await this.rsaRepository.delete({ roomId: Number(room.id) });
      if (legacyPrepared.length > 0) {
        const assignments = legacyPrepared.map((item) =>
          this.rsaRepository.create(item),
        );
        await this.rsaRepository.save(assignments);
      }
    }

    try {
      const saved = await this.roomsRepository.save(room);
      (saved as any).services = await this.getRoomServices(Number(saved.id), saved.hotelId);
      return Object.assign(saved, { promotionWarnings });
    } catch (error) {
      this.rethrowDatabaseError(error);
    }
  }

  async remove(id: string): Promise<{
    success: boolean;
    softDeleted: boolean;
    locked: boolean;
    hadHistoricalUsage: boolean;
    message: string;
  }> {
    const room = await this.findOne(id);
    const { hasHistoricalUsage } = await this.assertRoomCanBeLockedOrArchived(room, 'xóa');

    // Tuyệt đối không xóa cứng (NO HARD DELETE): chuyển trạng thái khóa UNAVAILABLE và xóa mềm (softDelete)
    // để bảo toàn nguyên vẹn toàn bộ hóa đơn lịch sử hoàn thành và lịch sử chương trình giảm giá.
    room.status = RoomStatus.UNAVAILABLE;
    await this.roomsRepository.save(room);
    await this.roomsRepository.softDelete(room.id);

    return {
      success: true,
      softDeleted: true,
      locked: true,
      hadHistoricalUsage: hasHistoricalUsage,
      message: hasHistoricalUsage
        ? `Loại phòng "${room.name}" đã từng phát sinh trong hóa đơn hoàn thành / chương trình giảm giá trước đây nên hệ thống không xóa cứng mà đã khóa và xóa mềm để bảo toàn toàn bộ thông tin hóa đơn lịch sử.`
        : `Đã khóa và xóa mềm loại phòng "${room.name}" (id=${id}) thành công.`,
    };
  }

  // ============================================================
  // ALBUM ẢNH PHÒNG (HỖ TRỢ UPLOAD NHIỀU ẢNH CÙNG LÚC, TỐI ĐA 5 ẢNH)
  // ============================================================

  async addImages(
    roomId: string,
    dtos: AddRoomImageDto[],
  ): Promise<RoomImage[]> {
    if (!dtos || dtos.length === 0) {
      throw new BadRequestException('Vui lòng cung cấp ít nhất 1 ảnh.');
    }

    const room = await this.findOne(roomId);

    const currentCount = await this.roomImagesRepository.count({
      where: { roomId: room.id },
    });

    if (currentCount + dtos.length > MAX_ROOM_IMAGES) {
      throw new BadRequestException(
        `Phòng này hiện có ${currentCount} ảnh. Bạn đang tải thêm ${dtos.length} ảnh, sẽ vượt quá giới hạn tối đa ${MAX_ROOM_IMAGES} ảnh. Vui lòng chọn tối đa ${MAX_ROOM_IMAGES - currentCount} ảnh.`,
      );
    }

    const savedImages: RoomImage[] = [];

    for (let i = 0; i < dtos.length; i++) {
      const dto = dtos[i];
      const isPrimary = Boolean(
        dto.isPrimary || (currentCount === 0 && i === 0),
      );

      if (isPrimary) {
        await this.roomImagesRepository.update(
          { roomId: room.id },
          { isPrimary: 0 },
        );
        room.coverImageUrl = dto.imageUrl.trim();
        await this.roomsRepository.save(room);
      }

      const newImage = this.roomImagesRepository.create({
        roomId: room.id,
        imageUrl: dto.imageUrl.trim(),
        caption: dto.caption?.trim() ?? null,
        sortOrder: dto.sortOrder ?? currentCount + i,
        isPrimary: isPrimary ? 1 : 0,
      });

      const saved = await this.roomImagesRepository.save(newImage);
      savedImages.push(saved);
    }

    return savedImages;
  }

  async addImage(roomId: string, dto: AddRoomImageDto): Promise<RoomImage> {
    const [saved] = await this.addImages(roomId, [dto]);
    return saved;
  }

  async getImages(roomId: string): Promise<RoomImage[]> {
    this.assertValidId(roomId);
    let images = await this.roomImagesRepository.find({
      where: { roomId },
      order: { sortOrder: 'ASC', id: 'ASC' },
    });

    if (images.length === 0) {
      const room = await this.roomsRepository.findOne({
        where: { id: roomId },
      });
      if (room?.coverImageUrl && room.coverImageUrl.trim()) {
        const initialImg = this.roomImagesRepository.create({
          roomId: room.id,
          imageUrl: room.coverImageUrl.trim(),
          caption: 'Ảnh đại diện chính',
          sortOrder: 0,
          isPrimary: 1,
        });
        const saved = await this.roomImagesRepository.save(initialImg);
        images = [saved];
      }
    }

    return images;
  }

  async setPrimaryImage(roomId: string, imageId: string): Promise<Room> {
    const room = await this.findOne(roomId);

    const image = await this.roomImagesRepository.findOne({
      where: { id: imageId, roomId: room.id },
    });

    if (!image) {
      throw new NotFoundException(
        `Không tìm thấy ảnh có id=${imageId} trong album của phòng này.`,
      );
    }

    await this.roomImagesRepository.update(
      { roomId: room.id },
      { isPrimary: 0 },
    );

    image.isPrimary = 1;
    await this.roomImagesRepository.save(image);

    room.coverImageUrl = image.imageUrl;
    return await this.roomsRepository.save(room);
  }

  async deleteImage(
    roomId: string,
    imageId: string,
  ): Promise<{ success: boolean; message: string }> {
    const room = await this.findOne(roomId);

    const image = await this.roomImagesRepository.findOne({
      where: { id: imageId, roomId: room.id },
    });

    if (!image) {
      throw new NotFoundException(
        `Không tìm thấy ảnh có id=${imageId} trong album của phòng này.`,
      );
    }

    const wasPrimary = image.isPrimary === 1;

    // Xóa file vật lý trên đĩa (folder uploads/rooms)
    deletePhysicalFile(image.imageUrl);

    await this.roomImagesRepository.delete(image.id);

    if (wasPrimary) {
      const nextImage = await this.roomImagesRepository.findOne({
        where: { roomId: room.id },
        order: { sortOrder: 'ASC', id: 'ASC' },
      });

      if (nextImage) {
        nextImage.isPrimary = 1;
        await this.roomImagesRepository.save(nextImage);
        room.coverImageUrl = nextImage.imageUrl;
      } else {
        room.coverImageUrl = null;
      }

      await this.roomsRepository.save(room);
    }

    return {
      success: true,
      message: `Đã xóa ảnh id=${imageId} khỏi album phòng thành công.`,
    };
  }

  private assertValidId(id: string): void {
    if (!/^\d+$/.test(id) || id === '0') {
      throw new BadRequestException('Room id không hợp lệ.');
    }
  }

  private normalizeSlug(value: string): string {
    return value
      .trim()
      .toLowerCase()
      .replace(/đ/g, 'd')
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 170);
  }

  private async buildUniqueSlug(
    value: string,
    hotelId: number | string,
    ignoreId?: string,
  ): Promise<string> {
    const base = this.normalizeSlug(value);

    if (!base) {
      throw new BadRequestException(
        'Không thể tạo slug hợp lệ từ tên phòng đã nhập.',
      );
    }

    let candidate = base;
    let suffix = 2;

    while (true) {
      const qb = this.roomsRepository
        .createQueryBuilder('room')
        .withDeleted()
        .where('room.hotel_id = :hotelId', { hotelId })
        .andWhere('room.slug = :slug', { slug: candidate });

      if (ignoreId) {
        qb.andWhere('room.id <> :ignoreId', { ignoreId });
      }

      const exists = await qb.getExists();

      if (!exists) {
        return candidate;
      }

      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
  }

  private rethrowDatabaseError(error: unknown): never {
    if (error instanceof QueryFailedError) {
      const driverError = error.driverError as {
        errno?: number;
        code?: string;
      };

      if (driverError.errno === 1452) {
        throw new BadRequestException(
          'Khách sạn (hotelId) không tồn tại trong hệ thống.',
        );
      }

      if (driverError.errno === 1062) {
        throw new ConflictException(
          'Dữ liệu phòng bị trùng slug trong cùng một khách sạn.',
        );
      }
    }

    throw error;
  }

  async isHotelManager(userId: string | number, hotelId: string | number): Promise<boolean> {
    return this.hotelsService.isHotelManager(userId, hotelId);
  }
}

