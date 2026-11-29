import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { BookingCoverageService } from '../booking-coverage/booking-coverage.service';
import { Booking } from '../bookings/entities/booking.entity';
import {
  assertBookingOperator,
  assertCommittedEntitlement,
} from '../bookings/services/booking-operation-policy';
import { StaffAvailabilityService } from '../staff-availability/staff-availability.service';
import {
  BookingGuestOccupant,
  PrecheckinSubmission,
  PrecheckinToken,
} from './entities/precheckin.entity';

@Injectable()
export class PrecheckinService {
  constructor(
    @InjectRepository(PrecheckinSubmission)
    private readonly submissionRepo: Repository<PrecheckinSubmission>,
    @InjectRepository(PrecheckinToken)
    private readonly tokenRepo: Repository<PrecheckinToken>,
    @InjectRepository(BookingGuestOccupant)
    private readonly occupantRepo: Repository<BookingGuestOccupant>,
    private readonly dataSource: DataSource,
    @Optional() private readonly staffAvailabilityService?: StaffAvailabilityService,
    @Optional() private readonly coverageService?: BookingCoverageService,
  ) {}

  private hashToken(rawToken: string): string {
    return createHash('sha256').update(rawToken.trim()).digest('hex');
  }

  async createInviteToken(bookingId: string, actor: { id: string; role: string }) {
    const booking = await this.dataSource.getRepository(Booking).findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) throw new NotFoundException(`Booking #${bookingId} không tồn tại.`);
    await assertCommittedEntitlement(this.dataSource.manager, booking);

    if (String(booking.userId) !== String(actor.id)) {
      await assertBookingOperator(
        this.dataSource.manager,
        booking,
        actor,
        'PRECHECKIN',
      );
    }

    const opaqueToken = `pci_${randomBytes(24).toString('hex')}`;
    const tokenHash = this.hashToken(opaqueToken);
    const expiresAt = new Date(new Date(booking.checkOutAt).getTime());

    await this.tokenRepo.save(
      this.tokenRepo.create({
        bookingId: String(booking.id),
        tokenHash,
        expiresAt,
      }),
    );

    return { bookingId: String(booking.id), opaqueToken, expiresAt };
  }

  async submitByToken(
    opaqueToken: string,
    dto: {
      eta?: string;
      arrivalTransport?: string;
      bedPreference?: string;
      specialRequests?: string;
      guestDataMinimal?: Record<string, any>;
      commandId?: string;
    },
  ): Promise<PrecheckinSubmission> {
    const tokenHash = this.hashToken(opaqueToken || '');
    const executeSubmit = async (em?: any) => {
      const tRepo = em?.getRepository ? em.getRepository(PrecheckinToken) : this.tokenRepo;
      const sRepo = em?.getRepository ? em.getRepository(PrecheckinSubmission) : this.submissionRepo;
      const bRepo = em?.getRepository ? em.getRepository(Booking) : this.dataSource.getRepository(Booking);

      const tokenRow = await tRepo.findOne({
        where: { tokenHash },
        ...(em ? { lock: { mode: 'pessimistic_write' } } : {}),
      });
      if (!tokenRow || tokenRow.revokedAt) {
        throw new ForbiddenException('PRECHECKIN_TOKEN_INVALID: Mã liên kết Pre-check-in không hợp lệ hoặc đã bị thu hồi.');
      }
      if (tokenRow.usedAt) {
        throw new ConflictException(
          'PRECHECKIN_TOKEN_ALREADY_USED: Mã liên kết Pre-check-in chỉ được phép sử dụng 1 lần.',
        );
      }
      if (new Date(tokenRow.expiresAt).getTime() <= Date.now()) {
        throw new ForbiddenException('PRECHECKIN_TOKEN_EXPIRED: Mã liên kết Pre-check-in đã hết hạn.');
      }

      const booking = await bRepo.findOne({
        where: { id: String(tokenRow.bookingId) },
      });
      if (!booking) throw new NotFoundException('Booking không tồn tại.');

      let parsedEta: Date | undefined;
      if (dto.eta !== undefined && dto.eta !== null) {
        parsedEta = new Date(dto.eta);
        if (Number.isNaN(parsedEta.getTime())) {
          throw new BadRequestException('INVALID_ETA: Thời gian dự kiến đến (ETA) không hợp lệ.');
        }
        if (parsedEta.getTime() >= new Date(booking.checkOutAt).getTime()) {
          throw new BadRequestException('ETA_AFTER_CHECKOUT: Giờ dự kiến đến (ETA) không được sau thời điểm trả phòng.');
        }
      }

      let sub = await sRepo.findOne({ where: { bookingId: String(booking.id) } });
      if (sub && sub.status === 'REVIEWED') {
        throw new ConflictException(
          'PRECHECKIN_ALREADY_REVIEWED: Hồ sơ Pre-check-in đã được Lễ tân phê duyệt, không thể ghi đè bằng liên kết cũ.',
        );
      }
      if (!sub) {
        sub = sRepo.create({
          bookingId: String(booking.id),
          hotelId: String(booking.hotelId),
          currentVersion: 1,
        });
      } else {
        sub.currentVersion += 1;
      }

      sub.status = 'SUBMITTED';
      sub.eta = parsedEta ?? sub.eta;
      sub.arrivalTransport = dto.arrivalTransport ?? sub.arrivalTransport;
      sub.bedPreference = dto.bedPreference ?? sub.bedPreference;
      sub.specialRequests = dto.specialRequests ?? sub.specialRequests;
      sub.guestDataMinimalJson = dto.guestDataMinimal ?? sub.guestDataMinimalJson;
      sub.submittedAt = new Date();
      sub.commandId = dto.commandId || null;

      // Lưu submission TRƯỚC hoặc trong cùng transaction với việc đánh dấu usedAt,
      // đảm bảo nếu lưu submission thất bại thì token không bị mất hiệu lực oan.
      const savedSub = await sRepo.save(sub);
      tokenRow.usedAt = new Date();
      await tRepo.save(tokenRow);
      return savedSub;
    };

    if (typeof this.dataSource?.transaction === 'function') {
      return this.dataSource.transaction(async (em) => executeSubmit(em));
    }
    return executeSubmit();
  }

  async reviewPrecheckin(
    bookingId: string,
    dto: { approved: boolean; note?: string },
    actor: { id: string; role: string },
  ): Promise<PrecheckinSubmission> {
    const booking = await this.dataSource.getRepository(Booking).findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) throw new NotFoundException(`Booking #${bookingId} không tồn tại.`);

    await assertBookingOperator(
      this.dataSource.manager,
      booking,
      actor,
      'PRECHECKIN_REVIEW',
    );

    const sub = await this.submissionRepo.findOne({ where: { bookingId: String(bookingId) } });
    if (!sub) throw new NotFoundException('Chưa có hồ sơ Pre-check-in cho booking này.');

    sub.status = dto.approved ? 'REVIEWED' : 'REJECTED';
    sub.reviewedBy = String(actor.id);
    sub.reviewedAt = new Date();
    sub.reviewNote = dto.note || null;
    sub.currentVersion += 1;
    return this.submissionRepo.save(sub);
  }

  async upsertOccupants(
    bookingId: string,
    dto: {
      occupants: Array<{
        fullName: string;
        contactRole?: 'BOOKER' | 'PAYER' | 'LEAD_GUEST' | 'OCCUPANT';
        isAdult?: boolean;
        childAge?: number;
        phone?: string;
        leadGuest?: boolean;
      }>;
      commandId: string;
      expectedVersion?: number;
    },
    actor: { id: string; role: string },
  ): Promise<BookingGuestOccupant[]> {
    if (!dto.commandId || !dto.commandId.trim()) {
      throw new BadRequestException('commandId là bắt buộc khi cập nhật danh sách khách lưu trú.');
    }
    const booking = await this.dataSource.getRepository(Booking).findOne({
      where: { id: String(bookingId) },
    });
    if (!booking) throw new NotFoundException(`Booking #${bookingId} không tồn tại.`);

    if (String(booking.userId) !== String(actor.id)) {
      await assertBookingOperator(
        this.dataSource.manager,
        booking,
        actor,
        'OCCUPANT_UPDATE',
      );
    }

    const list = Array.isArray(dto.occupants) ? dto.occupants : [];
    if (list.length === 0) {
      throw new BadRequestException('Danh sách khách lưu trú không được rỗng.');
    }
    const maxCapacity = Math.max(Number(booking.totalGuests || 2), Number(booking.requestedRoomCount || 1) * 4);
    if (list.length > maxCapacity) {
      throw new BadRequestException(
        `OCCUPANT_CAPACITY_EXCEEDED: Số lượng người lưu trú (${list.length}) vượt quá sức chứa tối đa (${maxCapacity}).`,
      );
    }

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item || typeof item.fullName !== 'string' || !item.fullName.trim()) {
        throw new BadRequestException(`Khách lưu trú ở vị trí #${i + 1} có họ tên (fullName) không hợp lệ.`);
      }
      if (
        item.childAge !== undefined &&
        item.childAge !== null &&
        (typeof item.childAge !== 'number' || !Number.isInteger(item.childAge) || item.childAge < 0 || item.childAge > 17)
      ) {
        throw new BadRequestException(`Khách lưu trú ở vị trí #${i + 1} có tuổi trẻ em (childAge) không hợp lệ.`);
      }
    }

    const persistOccupants = async (repo: Repository<BookingGuestOccupant>) => {
      await repo.delete({ bookingId: String(booking.id) });
      const saved: BookingGuestOccupant[] = [];
      for (const item of list) {
        saved.push(
          await repo.save(
            repo.create({
              bookingId: String(booking.id),
              hotelId: String(booking.hotelId),
              contactRole: item.contactRole || (item.leadGuest ? 'LEAD_GUEST' : 'OCCUPANT'),
              fullName: item.fullName.trim(),
              isAdult: item.isAdult ?? true,
              childAge: item.childAge ?? null,
              phone: item.phone || null,
              leadGuest: Boolean(item.leadGuest),
              version: (dto.expectedVersion || 0) + 1,
            }),
          ),
        );
      }
      return saved;
    };

    if (typeof this.dataSource?.transaction === 'function') {
      return this.dataSource.transaction(async (em) =>
        persistOccupants(em.getRepository(BookingGuestOccupant)),
      );
    }
    return persistOccupants(this.occupantRepo);
  }
}
