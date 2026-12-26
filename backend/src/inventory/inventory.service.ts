import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { BookingHold, BookingHoldStatus } from './entities/booking-hold.entity';
import {
  BookingHoldItem,
  BookingHoldItemStatus,
} from './entities/booking-hold-item.entity';
import { Room, RoomStatus } from '../rooms/entities/room.entity';
import { RedisLockService } from '../redis/redis-lock.service';
import { runWithDeadlockRetry } from '../common/database/transaction-retry.helper';

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(
    @InjectRepository(BookingHold)
    private readonly holdRepo: Repository<BookingHold>,
    @InjectRepository(Room)
    private readonly roomRepo: Repository<Room>,
    private readonly dataSource: DataSource,
    @Optional()
    private readonly redisLockService?: RedisLockService,
  ) {}

  /**
   * Tính toán số phòng đã bị chiếm dụng (occupied) trong khoảng thời gian [checkInAt, checkOutAt)
   * Occupied = tổng quantity của COMMITTED holds + active HELD holds (hold_expires_at > NOW())
   * Overlap condition chuẩn:
   * existing.checkInAt < requested.checkOutAt AND existing.checkOutAt > requested.checkInAt
   */
  async getOccupiedRooms(
    roomId: string,
    checkInAt: Date,
    checkOutAt: Date,
    manager?: EntityManager,
    excludeBookingId?: string,
  ): Promise<number> {
    const repo = manager ? manager.getRepository(BookingHold) : this.holdRepo;
    const now = new Date();

    const qb = repo
      .createQueryBuilder('hold')
      .select('COALESCE(SUM(hold.quantity), 0)', 'occupied')
      .where('hold.room_id = :roomId', { roomId })
      .andWhere('hold.check_in_at < :checkOutAt', { checkOutAt })
      .andWhere('hold.check_out_at > :checkInAt', { checkInAt })
      .andWhere(
        '(hold.status = :committed OR (hold.status = :held AND hold.hold_expires_at > :now))',
        {
          committed: BookingHoldStatus.COMMITTED,
          held: BookingHoldStatus.HELD,
          now,
        },
      );

    if (excludeBookingId) {
      qb.andWhere('hold.booking_id != :excludeBookingId', { excludeBookingId });
    }

    // Khi đang ở trong transaction giữ chỗ (sau khi đã khóa rooms FOR UPDATE),
    // bắt buộc dùng đọc có khóa (locking current read) để tránh lỗi MySQL REPEATABLE READ
    // đọc lại snapshot cũ trước thời điểm chờ khóa, triệt tiêu hoàn toàn overbooking khi còn 1 phòng cuối!
    if (manager && typeof qb.setLock === 'function') {
      qb.setLock('pessimistic_read');
    }

    const result = await qb.getRawOne();
    // Legacy reservations without ANY hold still consume capacity. A released hold must
    // never be resurrected through this compatibility branch. No max(two totals).
    const em = manager || this.holdRepo.manager;
    const lockClause = manager ? ' LOCK IN SHARE MODE' : '';
    const [legacy] = await em.query(
      `SELECT COALESCE(SUM(br.quantity), 0) AS occupied
      FROM booking_rooms br JOIN bookings b ON b.id = br.booking_id
      WHERE br.room_id = ? AND b.check_in_at < ? AND b.check_out_at > ?
        AND b.status IN ('PENDING','CONFIRMED','CHECKED_IN','NO_SHOW','CLOSED_NO_SHOW')
        AND NOT EXISTS (SELECT 1 FROM booking_holds bh WHERE bh.booking_id = b.id)
        AND EXISTS (
          SELECT 1 FROM payment_transactions pt WHERE pt.booking_id = b.id AND pt.status = 'PAID')${lockClause}`,
      [roomId, checkOutAt, checkInAt],
    );

    // Điều chỉnh chính xác cho đơn gộp nhiều loại phòng (booking_hold_items) mà không ảnh hưởng luồng 1 loại phòng
    let multiLineDelta = 0;
    try {
      const excludeItemSql = excludeBookingId ? ' AND bh.booking_id != ?' : '';
      const excludeHoldSql = excludeBookingId ? ' AND bh2.booking_id != ?' : '';
      const deltaParams: unknown[] = [roomId, checkOutAt, checkInAt, now];
      if (excludeBookingId) deltaParams.push(excludeBookingId);
      deltaParams.push(roomId, checkOutAt, checkInAt, now);
      if (excludeBookingId) deltaParams.push(excludeBookingId);

      const deltaRows = await em.query(
        `SELECT (
           COALESCE((
             SELECT SUM(bhi.quantity)
             FROM booking_hold_items bhi
             INNER JOIN booking_holds bh ON bh.id = bhi.hold_id
             WHERE bhi.room_type_id = ?
               AND bh.check_in_at < ? AND bh.check_out_at > ?
               AND (bh.status = 'COMMITTED' OR (bh.status = 'HELD' AND bh.hold_expires_at > ?))${excludeItemSql}
           ), 0)
           -
           COALESCE((
             SELECT SUM(bh2.quantity)
             FROM booking_holds bh2
             WHERE bh2.room_id = ?
               AND bh2.check_in_at < ? AND bh2.check_out_at > ?
               AND (bh2.status = 'COMMITTED' OR (bh2.status = 'HELD' AND bh2.hold_expires_at > ?))
               AND EXISTS (SELECT 1 FROM booking_hold_items bhi2 WHERE bhi2.booking_id = bh2.booking_id)${excludeHoldSql}
           ), 0)
         ) AS multiDelta`,
        deltaParams,
      );
      if (Array.isArray(deltaRows) && deltaRows[0]?.multiDelta !== undefined) {
        multiLineDelta = Number(deltaRows[0].multiDelta || 0);
      }
    } catch {
      multiLineDelta = 0;
    }

    // Khách đã đổi sang phòng khác hoặc đã nhận hoàn tiền thì đơn không còn giữ chỗ cho căn phòng hỏng,
    // nhưng căn đó chưa sửa xong thì chưa bán lại được
    const [broken] = await em.query(
      `SELECT COUNT(DISTINCT i.defective_unit_id) AS brokenRooms
       FROM checkin_room_incidents i
       INNER JOIN bookings b ON b.id = i.booking_id
       INNER JOIN room_units u ON u.id = i.defective_unit_id
       WHERE i.room_type_id = ? AND i.status IN ('REFUNDED_NO_ROOM', 'COMPENSATED_SWAPPED_CHECKED_IN')
         AND u.operational_status = 'OUT_OF_ORDER'
         AND b.check_in_at < ? AND b.check_out_at > ?`,
      [roomId, checkOutAt, checkInAt],
    );

    return Math.max(
      0,
      Number(result?.occupied || 0) +
        Number(legacy?.occupied || 0) +
        multiLineDelta +
        Number(broken?.brokenRooms || 0),
    );
  }

  /**
   * Kiểm tra availability theo khoảng thời gian [checkInAt, checkOutAt)
   */
  async checkAvailability(
    roomId: string,
    checkInAt: Date,
    checkOutAt: Date,
    manager?: EntityManager,
  ) {
    const roomRepo = manager ? manager.getRepository(Room) : this.roomRepo;
    const room = await roomRepo.findOne({ where: { id: roomId } });

    if (!room) {
      throw new NotFoundException('Không tìm thấy thông tin phòng.');
    }

    const occupied = await this.getOccupiedRooms(
      roomId,
      checkInAt,
      checkOutAt,
      manager,
    );
    const available = Math.max(0, room.totalRooms - occupied);

    return {
      room,
      totalRooms: room.totalRooms,
      occupied,
      available,
      isAvailable: available > 0,
    };
  }

  /**
   * Tạo bản ghi giữ chỗ ban đầu (duy nhất 1 row cho 1 booking)
   * Sử dụng Redis Lock + MySQL Pessimistic Row Lock (SELECT FOR UPDATE)
   */
  async createInitialHold(
    params: {
      bookingId: string;
      roomId: string;
      quantity: number;
      checkInAt: Date;
      checkOutAt: Date;
      holdMinutes?: number;
    },
    externalManager?: EntityManager,
  ): Promise<BookingHold> {
    const {
      bookingId,
      roomId,
      quantity,
      checkInAt,
      checkOutAt,
      holdMinutes = 20,
    } = params;

    if (quantity <= 0) {
      throw new BadRequestException('Số lượng phòng phải lớn hơn 0.');
    }
    if (checkOutAt <= checkInAt) {
      throw new BadRequestException(
        'Thời gian trả phòng phải sau thời gian nhận phòng.',
      );
    }

    const executeReserve = async (manager: EntityManager) => {
      // 1. SELECT room row FOR UPDATE to serialize operations on this room type
      const room = await manager.getRepository(Room).findOne({
        where: { id: roomId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!room) {
        throw new NotFoundException('Không tìm thấy loại phòng.');
      }
      if (room.status !== RoomStatus.AVAILABLE) {
        throw new ConflictException('Loại phòng này hiện không khả dụng để đặt.');
      }

      // 2. Query occupied rooms in interval [checkInAt, checkOutAt) excluding current bookingId if updating
      const occupied = await this.getOccupiedRooms(
        roomId,
        checkInAt,
        checkOutAt,
        manager,
        bookingId,
      );
      const available = room.totalRooms - occupied;

      if (available < quantity) {
        throw new ConflictException(
          'Loại phòng này vừa hết trong thời gian bạn chọn.',
        );
      }

      // 3. Create single BookingHold
      const holdExpiresAt = new Date(Date.now() + holdMinutes * 60 * 1000);
      const holdRepo = manager.getRepository(BookingHold);

      // Check existing row if any to respect unique constraint
      let hold = await holdRepo.findOne({
        where: { bookingId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!hold) {
        hold = holdRepo.create({
          bookingId,
          roomId,
          quantity,
          checkInAt,
          checkOutAt,
          status: BookingHoldStatus.HELD,
          holdExpiresAt,
        });
      } else {
        hold.roomId = roomId;
        hold.quantity = quantity;
        hold.checkInAt = checkInAt;
        hold.checkOutAt = checkOutAt;
        hold.status = BookingHoldStatus.HELD;
        hold.holdExpiresAt = holdExpiresAt;
        hold.releasedAt = null;
        hold.releaseReason = null;
        hold.committedAt = null;
      }

      return await holdRepo.save(hold);
    };

    const lockKey = `inventory:room:${roomId}`;
    if (this.redisLockService) {
      return await this.redisLockService.withLock(lockKey, 5000, async () => {
        if (externalManager) {
          return await executeReserve(externalManager);
        }
        return await runWithDeadlockRetry(this.dataSource, executeReserve, {
          contextName: `InventoryReserve-${roomId}`,
        });
      });
    }

    if (externalManager) {
      return await executeReserve(externalManager);
    }
    return await runWithDeadlockRetry(this.dataSource, executeReserve, {
      contextName: `InventoryReserve-${roomId}`,
    });
  }

  /**
   * Giữ chỗ nguyên tử cho 1 Hóa đơn gộp nhiều loại phòng (hoặc nhiều dòng phòng)
   * Tách riêng hoàn toàn khỏi createInitialHold để luồng 1 phòng cũ không bị ảnh hưởng.
   * Khóa các loại phòng theo thứ tự ID tăng dần để chống deadlock; thiếu bất kỳ 1 phòng nào đều rollback cả hóa đơn.
   */
  async createMultiRoomInitialHold(
    params: {
      bookingId: string;
      hotelId: string;
      lines: Array<{
        roomTypeId: string;
        quantity: number;
        adults?: number;
        children?: number;
        unitBasePriceVnd?: number;
      }>;
      checkInAt: Date;
      checkOutAt: Date;
      checkInLocalDate: string;
      checkOutLocalDate: string;
      holdMinutes?: number;
    },
    externalManager?: EntityManager,
  ): Promise<{ hold: BookingHold; holdItems: BookingHoldItem[] }> {
    const {
      bookingId,
      hotelId,
      lines,
      checkInAt,
      checkOutAt,
      checkInLocalDate,
      checkOutLocalDate,
      holdMinutes = 20,
    } = params;

    if (!Array.isArray(lines) || lines.length === 0) {
      throw new BadRequestException('Danh sách phòng cần giữ trong hóa đơn không được rỗng.');
    }
    if (checkOutAt <= checkInAt) {
      throw new BadRequestException('Thời gian trả phòng phải sau thời gian nhận phòng.');
    }

    const executeMultiReserve = async (manager: EntityManager) => {
      const sortedRoomTypeIds = Array.from(
        new Set(lines.map((l) => String(l.roomTypeId))),
      ).sort((a, b) => Number(a) - Number(b));

      const lockedRooms = await manager
        .getRepository(Room)
        .createQueryBuilder('r')
        .setLock('pessimistic_write')
        .where('r.id IN (:...ids)', { ids: sortedRoomTypeIds })
        .orderBy('r.id', 'ASC')
        .getMany();

      if (lockedRooms.length !== sortedRoomTypeIds.length) {
        throw new NotFoundException('Một hoặc nhiều loại phòng trong hóa đơn không tồn tại.');
      }

      const roomMap = new Map<string, Room>();
      for (const rm of lockedRooms) {
        if (String(rm.hotelId) !== String(hotelId)) {
          throw new BadRequestException(
            `Loại phòng "${rm.name}" không thuộc khách sạn #${hotelId}.`,
          );
        }
        if (rm.status !== RoomStatus.AVAILABLE) {
          throw new ConflictException(`Loại phòng "${rm.name}" hiện không khả dụng để đặt.`);
        }
        roomMap.set(String(rm.id), rm);
      }

      const requestedByType = new Map<string, number>();
      let totalQuantity = 0;
      for (const line of lines) {
        const qty = Math.floor(Number(line.quantity || 0));
        if (qty <= 0) {
          throw new BadRequestException('Số lượng phòng mỗi dòng phải lớn hơn 0.');
        }
        const rtId = String(line.roomTypeId);
        requestedByType.set(rtId, (requestedByType.get(rtId) || 0) + qty);
        totalQuantity += qty;
      }

      for (const [rtId, neededQty] of requestedByType.entries()) {
        const rm = roomMap.get(rtId)!;
        const occupied = await this.getOccupiedRooms(
          rtId,
          checkInAt,
          checkOutAt,
          manager,
          bookingId,
        );
        const available = rm.totalRooms - occupied;
        if (available < neededQty) {
          throw new ConflictException(
            `Hạng phòng "${rm.name}" chỉ còn ${Math.max(0, available)} phòng trống trong kỳ lưu trú này (cần ${neededQty} phòng). Đã hoàn tác giữ chỗ toàn bộ hóa đơn.`,
          );
        }
      }

      const holdExpiresAt = new Date(Date.now() + holdMinutes * 60 * 1000);
      const holdRepo = manager.getRepository(BookingHold);
      const primaryRoomId = String(lines[0].roomTypeId);

      let hold = await holdRepo.findOne({
        where: { bookingId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!hold) {
        hold = holdRepo.create({
          bookingId,
          roomId: primaryRoomId,
          quantity: totalQuantity,
          checkInAt,
          checkOutAt,
          status: BookingHoldStatus.HELD,
          holdExpiresAt,
        });
      } else {
        hold.roomId = primaryRoomId;
        hold.quantity = totalQuantity;
        hold.checkInAt = checkInAt;
        hold.checkOutAt = checkOutAt;
        hold.status = BookingHoldStatus.HELD;
        hold.holdExpiresAt = holdExpiresAt;
        hold.releasedAt = null;
        hold.releaseReason = null;
        hold.committedAt = null;
      }

      const savedHold = await holdRepo.save(hold);
      const itemRepo = manager.getRepository(BookingHoldItem);

      await itemRepo.delete({ bookingId: String(bookingId) });

      const savedItems: BookingHoldItem[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const rm = roomMap.get(String(line.roomTypeId))!;
        const holdItem = itemRepo.create({
          holdId: String(savedHold.id),
          bookingId: String(bookingId),
          hotelId: String(hotelId),
          roomTypeId: String(line.roomTypeId),
          ratePlanId: null,
          lineIndex: i,
          quantity: Math.floor(Number(line.quantity)),
          adults: Number(line.adults ?? 2),
          children: Number(line.children ?? 0),
          unitBasePriceVnd: Number(line.unitBasePriceVnd ?? rm.pricePerNight ?? 0),
          checkInDate: checkInLocalDate,
          checkOutDate: checkOutLocalDate,
          status: BookingHoldItemStatus.HELD,
          expiresAt: holdExpiresAt,
        });
        savedItems.push(await itemRepo.save(holdItem));
      }

      return { hold: savedHold, holdItems: savedItems };
    };

    if (externalManager) {
      return await executeMultiReserve(externalManager);
    }
    return await runWithDeadlockRetry(this.dataSource, executeMultiReserve, {
      contextName: `InventoryMultiReserve-${hotelId}-${bookingId}`,
    });
  }

  /**
   * Giữ chỗ tương thích (reserveHold delegates to createInitialHold)
   */
  async reserveHold(
    params: {
      bookingId: string;
      roomId: string;
      quantity: number;
      checkInAt: Date;
      checkOutAt: Date;
      holdMinutes?: number;
    },
    externalManager?: EntityManager,
  ): Promise<BookingHold> {
    return this.createInitialHold(params, externalManager);
  }

  /**
   * Khóa và lấy bản ghi hold với pessimistic_write
   */
  async getHoldForUpdate(
    bookingId: string,
    manager: EntityManager,
  ): Promise<BookingHold | null> {
    const repo = manager.getRepository(BookingHold);
    return await repo.findOne({
      where: { bookingId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /**
   * Tái sử dụng hoặc reacquire lại hold khi người dùng bấm thanh toán lại (Retry)
   * Tuyệt đối KHÔNG INSERT row mới để đảm bảo 1 booking chỉ có 1 hold row duy nhất.
   */
  async reuseOrReacquireHold(
    bookingId: string,
    manager: EntityManager,
  ): Promise<BookingHold> {
    const repo = manager.getRepository(BookingHold);

    const hold = await repo.findOne({
      where: { bookingId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!hold) {
      throw new NotFoundException('Không tìm thấy thông tin giữ phòng cho đơn này.');
    }

    const now = new Date();

    // 1. Đang HELD và còn hạn -> Tái sử dụng hold hiện tại
    if (hold.status === BookingHoldStatus.HELD && hold.holdExpiresAt > now) {
      return hold;
    }

    // 2. Đã COMMITTED -> Đơn đã thanh toán, không cho retry
    if (hold.status === BookingHoldStatus.COMMITTED) {
      return hold;
    }

    // 3. RELEASED hoặc HELD nhưng đã quá hạn -> Kiểm tra xem đơn có nhiều dòng booking_hold_items hay đơn 1 dòng
    const existingHoldItems = await this.findMultiHoldItemsSafe(bookingId, manager);
    if (existingHoldItems.length > 0) {
      const sortedRoomIds = Array.from(
        new Set(existingHoldItems.map((i) => String(i.roomTypeId))),
      ).sort((a, b) => Number(a) - Number(b));

      const rooms = await manager
        .getRepository(Room)
        .createQueryBuilder('r')
        .setLock('pessimistic_write')
        .where('r.id IN (:...ids)', { ids: sortedRoomIds })
        .orderBy('r.id', 'ASC')
        .getMany();

      if (rooms.length !== sortedRoomIds.length) {
        throw new ConflictException('Một hoặc nhiều loại phòng trong hóa đơn không còn khả dụng.');
      }
      const roomMap = new Map(rooms.map((r) => [String(r.id), r]));
      const neededByType = new Map<string, number>();
      for (const item of existingHoldItems) {
        if (roomMap.get(String(item.roomTypeId))?.status !== RoomStatus.AVAILABLE) {
          throw new ConflictException('Một loại phòng trong hóa đơn hiện không khả dụng để đặt.');
        }
        neededByType.set(
          String(item.roomTypeId),
          (neededByType.get(String(item.roomTypeId)) || 0) + Number(item.quantity || 0),
        );
      }

      for (const [rtId, needed] of neededByType.entries()) {
        const rm = roomMap.get(rtId)!;
        const occ = await this.getOccupiedRooms(rtId, hold.checkInAt, hold.checkOutAt, manager, bookingId);
        if (rm.totalRooms - occ < needed) {
          throw new ConflictException(`Loại phòng "${rm.name}" vừa hết trong thời gian bạn chọn.`);
        }
      }

      const nextExpiresAt = new Date(Date.now() + 20 * 60 * 1000);
      hold.status = BookingHoldStatus.HELD;
      hold.holdExpiresAt = nextExpiresAt;
      hold.releasedAt = null;
      hold.releaseReason = null;
      hold.committedAt = null;
      const savedMaster = await repo.save(hold);

      const itemRepo = manager.getRepository(BookingHoldItem);
      for (const item of existingHoldItems) {
        item.status = BookingHoldItemStatus.HELD;
        item.expiresAt = nextExpiresAt;
        item.releasedAt = null;
        item.committedAt = null;
        await itemRepo.save(item);
      }
      return savedMaster;
    }

    const room = await manager.getRepository(Room).findOne({
      where: { id: hold.roomId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!room || room.status !== RoomStatus.AVAILABLE) {
      throw new ConflictException('Loại phòng này hiện không khả dụng để đặt.');
    }

    const occupied = await this.getOccupiedRooms(
      hold.roomId,
      hold.checkInAt,
      hold.checkOutAt,
      manager,
      bookingId,
    );

    if (room.totalRooms - occupied < hold.quantity) {
      throw new ConflictException(
        'Loại phòng này vừa hết trong thời gian bạn chọn.',
      );
    }

    hold.status = BookingHoldStatus.HELD;
    hold.holdExpiresAt = new Date(Date.now() + 20 * 60 * 1000);
    hold.releasedAt = null;
    hold.releaseReason = null;
    hold.committedAt = null;

    return await repo.save(hold);
  }

  private async findMultiHoldItemsSafe(
    bookingId: string,
    manager: EntityManager,
  ): Promise<BookingHoldItem[]> {
    try {
      if (typeof manager.getRepository !== 'function') return [];
      const itemRepo = manager.getRepository(BookingHoldItem);
      if (!itemRepo || typeof itemRepo.find !== 'function') return [];
      const items = await itemRepo.find({ where: { bookingId: String(bookingId) } });
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  private async syncMultiHoldItemsStatusSafe(
    bookingId: string,
    nextStatus: BookingHoldItemStatus,
    manager: EntityManager,
  ): Promise<void> {
    const items = await this.findMultiHoldItemsSafe(bookingId, manager);
    if (items.length === 0) return;
    const itemRepo = manager.getRepository(BookingHoldItem);
    const now = new Date();
    for (const item of items) {
      item.status = nextStatus;
      if (nextStatus === BookingHoldItemStatus.COMMITTED) {
        item.committedAt = now;
      } else if (nextStatus === BookingHoldItemStatus.RELEASED) {
        item.releasedAt = now;
      }
      await itemRepo.save(item);
    }
  }

  /**
   * Commit hold khi payment thành công: HELD -> COMMITTED
   */
  async commitHold(
    bookingId: string,
    manager: EntityManager,
  ): Promise<BookingHold | null> {
    const holdRepo = manager.getRepository(BookingHold);
    const hold = await holdRepo.findOne({
      where: { bookingId, status: BookingHoldStatus.HELD },
      lock: { mode: 'pessimistic_write' },
    });

    if (!hold) {
      return null;
    }

    hold.status = BookingHoldStatus.COMMITTED;
    hold.committedAt = new Date();
    const saved = await holdRepo.save(hold);
    await this.syncMultiHoldItemsStatusSafe(bookingId, BookingHoldItemStatus.COMMITTED, manager);
    return saved;
  }

  /**
   * Giải phóng hold: HELD -> RELEASED (hết hạn / timeout)
   */
  async releaseHold(
    bookingId: string,
    reason: string,
    manager: EntityManager,
  ): Promise<BookingHold | null> {
    const holdRepo = manager.getRepository(BookingHold);
    const hold = await holdRepo.findOne({
      where: { bookingId, status: BookingHoldStatus.HELD },
      lock: { mode: 'pessimistic_write' },
    });

    if (!hold) {
      return null;
    }

    hold.status = BookingHoldStatus.RELEASED;
    hold.releasedAt = new Date();
    hold.releaseReason = reason;
    const saved = await holdRepo.save(hold);
    await this.syncMultiHoldItemsStatusSafe(bookingId, BookingHoldItemStatus.RELEASED, manager);
    return saved;
  }

  /**
   * Giải phóng hold đã COMMITTED khi đơn đặt phòng được Hủy hợp lệ (Cancellation Approved)
   * COMMITTED -> RELEASED
   */
  async releaseCommittedHold(
    bookingId: string,
    reason: string,
    manager: EntityManager,
  ): Promise<BookingHold | null> {
    const holdRepo = manager.getRepository(BookingHold);
    const hold = await holdRepo.findOne({
      where: { bookingId, status: BookingHoldStatus.COMMITTED },
      lock: { mode: 'pessimistic_write' },
    });

    if (!hold) {
      return null;
    }

    hold.status = BookingHoldStatus.RELEASED;
    hold.releasedAt = new Date();
    hold.releaseReason = reason;
    const saved = await holdRepo.save(hold);
    await this.syncMultiHoldItemsStatusSafe(bookingId, BookingHoldItemStatus.RELEASED, manager);
    return saved;
  }

  /**
   * Giải phóng ngay lập tức mọi giữ chỗ đang chiếm dụng (cả HELD lẫn COMMITTED -> RELEASED)
   * dùng khi Lễ tân / Quản lý xác nhận hủy đơn đặt phòng (bao gồm cả đơn chưa thanh toán và đơn đã thanh toán).
   */
  async releaseAnyActiveHold(
    bookingId: string,
    reason: string,
    manager: EntityManager,
  ): Promise<BookingHold | null> {
    const holdRepo = manager.getRepository(BookingHold);
    const hold = await holdRepo.findOne({
      where: { bookingId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!hold) {
      return null;
    }

    if (hold.status === BookingHoldStatus.RELEASED) {
      await this.syncMultiHoldItemsStatusSafe(bookingId, BookingHoldItemStatus.RELEASED, manager);
      return hold;
    }

    hold.status = BookingHoldStatus.RELEASED;
    hold.releasedAt = new Date();
    hold.releaseReason = reason;
    const saved = await holdRepo.save(hold);
    await this.syncMultiHoldItemsStatusSafe(bookingId, BookingHoldItemStatus.RELEASED, manager);
    return saved;
  }

  /**
   * Thử re-acquire inventory trong tình huống Late IPN sau khi hold đã release
   * Tuyệt đối không overbook!
   */
  async reacquireInventory(
    bookingId: string,
    manager: EntityManager,
  ): Promise<{ success: boolean; hold?: BookingHold }> {
    const holdRepo = manager.getRepository(BookingHold);
    const hold = await holdRepo.findOne({
      where: { bookingId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!hold) {
      return { success: false };
    }

    // Nếu đã COMMITTED rồi thì thành công
    if (hold.status === BookingHoldStatus.COMMITTED) {
      return { success: true, hold };
    }

    const existingHoldItems = await this.findMultiHoldItemsSafe(bookingId, manager);
    if (existingHoldItems.length > 0) {
      const sortedRoomIds = Array.from(
        new Set(existingHoldItems.map((i) => String(i.roomTypeId))),
      ).sort((a, b) => Number(a) - Number(b));

      const rooms = await manager
        .getRepository(Room)
        .createQueryBuilder('r')
        .setLock('pessimistic_write')
        .where('r.id IN (:...ids)', { ids: sortedRoomIds })
        .orderBy('r.id', 'ASC')
        .getMany();

      if (rooms.length !== sortedRoomIds.length) {
        return { success: false };
      }
      const roomMap = new Map(rooms.map((r) => [String(r.id), r]));
      const neededByType = new Map<string, number>();
      for (const item of existingHoldItems) {
        if (roomMap.get(String(item.roomTypeId))?.status !== RoomStatus.AVAILABLE) {
          return { success: false };
        }
        neededByType.set(
          String(item.roomTypeId),
          (neededByType.get(String(item.roomTypeId)) || 0) + Number(item.quantity || 0),
        );
      }
      for (const [rtId, needed] of neededByType.entries()) {
        const rm = roomMap.get(rtId)!;
        const occ = await this.getOccupiedRooms(rtId, hold.checkInAt, hold.checkOutAt, manager, bookingId);
        if (rm.totalRooms - occ < needed) {
          return { success: false };
        }
      }

      hold.status = BookingHoldStatus.COMMITTED;
      hold.committedAt = new Date();
      hold.releaseReason = 'REACQUIRED_ON_LATE_IPN';
      const saved = await holdRepo.save(hold);
      await this.syncMultiHoldItemsStatusSafe(bookingId, BookingHoldItemStatus.COMMITTED, manager);
      return { success: true, hold: saved };
    }

    // Row lock room type
    const room = await manager.getRepository(Room).findOne({
      where: { id: hold.roomId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!room || room.status !== RoomStatus.AVAILABLE) {
      return { success: false };
    }

    const occupied = await this.getOccupiedRooms(
      hold.roomId,
      hold.checkInAt,
      hold.checkOutAt,
      manager,
      bookingId,
    );
    const available = room.totalRooms - occupied;

    if (available >= hold.quantity) {
      // Còn phòng, có thể reacquire an toàn
      hold.status = BookingHoldStatus.COMMITTED;
      hold.committedAt = new Date();
      hold.releaseReason = 'REACQUIRED_ON_LATE_IPN';
      const saved = await holdRepo.save(hold);
      return { success: true, hold: saved };
    }

    // Hết phòng: Không overbook!
    return { success: false };
  }
}
