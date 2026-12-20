import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import { BookingPresenceService } from './booking-presence.service';
import { DEFAULT_FINAL_DAY_CHECKOUT_GRACE_MINUTES } from './late-arrival-lifecycle.service';

@Injectable()
export class PresenceSchedulerService {
  private readonly logger = new Logger(PresenceSchedulerService.name);
  private isProcessing = false;

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    private readonly presenceService: BookingPresenceService,
  ) {}

  /**
   * Quét định kỳ mỗi 5 phút (300.000 ms) để:
   *  1. Tự động chuyển NO_SHOW cho các đơn quá hạn ân hạn (mặc định 6 giờ) mà khách chưa đến.
   *  2. Tự động đóng CLOSED_NO_SHOW cho các đơn No-Show đã qua hạn chót 12:30 ngày kết thúc kỳ lưu trú (checkOutAt + 30 phút).
   */
  @Interval(300_000)
  async handlePresenceCron(): Promise<void> {
    if (this.isProcessing) {
      return;
    }
    this.isProcessing = true;

    try {
      await this.processEligibleNoShows();
      await this.processExpiredNoShows();
      await this.processOverdueUnmarkedArrivals();
      await this.processUpcomingCheckoutReminders();
    } catch (error: any) {
      this.logger.error(`Error in PresenceSchedulerService: ${error?.message}`, error?.stack);
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * Quét và xử lý đánh dấu No-Show cho các đơn quá hạn ân hạn (nhưng vẫn bảo lưu quyền nhận phòng trễ tới 12:30 ngày cuối)
   */
  private async processEligibleNoShows(): Promise<void> {
    const now = new Date();
    const cutoffWithGrace = new Date(
      now.getTime() - DEFAULT_FINAL_DAY_CHECKOUT_GRACE_MINUTES * 60 * 1000,
    );

    // Tìm các đơn CONFIRMED hoặc PENDING, chưa có actual_check_in_at, và chưa vượt quá hạn chót 12:30 ngày trả phòng
    const candidateBookings = await this.bookingRepo
      .createQueryBuilder('b')
      .where('b.status IN (:...statuses)', {
        statuses: [BookingStatus.CONFIRMED, BookingStatus.PENDING],
      })
      .andWhere('b.actualCheckInAt IS NULL')
      .andWhere('b.checkOutAt > :cutoffWithGrace', { cutoffWithGrace })
      .orderBy('b.checkInAt', 'ASC')
      .take(50)
      .getMany();

    for (const booking of candidateBookings) {
      const graceMinutes = booking.noShowGraceMinutes ?? 360;
      const checkInTime = new Date(booking.checkInAt).getTime();
      const thresholdTime = checkInTime + graceMinutes * 60 * 1000;

      if (now.getTime() >= thresholdTime) {
        try {
          await this.presenceService.markNoShowIfEligible(booking.id);
        } catch (err: any) {
          this.logger.warn(
            `Failed to mark No-Show for booking #${booking.bookingCode}: ${err?.message}`,
          );
        }
      }
    }
  }

  /**
   * Quét và xử lý các đơn quá hạn chót 12:30 ngày cuối mà chưa từng nhận phòng và chưa được đánh dấu No-Show (P1-47)
   */
  private async processOverdueUnmarkedArrivals(): Promise<void> {
    const now = new Date();
    const cutoffWithGrace = new Date(
      now.getTime() - DEFAULT_FINAL_DAY_CHECKOUT_GRACE_MINUTES * 60 * 1000,
    );

    const overdueBookings = await this.bookingRepo
      .createQueryBuilder('b')
      .where('b.status IN (:...statuses)', {
        statuses: [BookingStatus.CONFIRMED, BookingStatus.PENDING],
      })
      .andWhere('b.actualCheckInAt IS NULL')
      .andWhere('b.checkOutAt < :cutoffWithGrace', { cutoffWithGrace })
      .orderBy('b.checkOutAt', 'ASC')
      .take(50)
      .getMany();

    for (const booking of overdueBookings) {
      try {
        await this.presenceService.reconcileOverdueNeverCheckedIn(booking.id);
      } catch (err: any) {
        this.logger.warn(
          `Failed to reconcile overdue arrival for booking #${booking.bookingCode}: ${err?.message}`,
        );
      }
    }
  }

  /**
   * Quét và đóng các đơn No-Show đã vượt qua hạn chót 12:30 ngày lưu trú cuối (now > checkOutAt + 30 phút)
   */
  private async processExpiredNoShows(): Promise<void> {
    const now = new Date();
    const cutoffWithGrace = new Date(
      now.getTime() - DEFAULT_FINAL_DAY_CHECKOUT_GRACE_MINUTES * 60 * 1000,
    );

    const expiredCandidates = await this.bookingRepo
      .createQueryBuilder('b')
      .where('b.status = :noShow', { noShow: BookingStatus.NO_SHOW })
      .andWhere('b.checkOutAt < :cutoffWithGrace', { cutoffWithGrace })
      .orderBy('b.checkOutAt', 'ASC')
      .take(50)
      .getMany();

    for (const booking of expiredCandidates) {
      try {
        await this.presenceService.closeExpiredNoShow(booking.id);
      } catch (err: any) {
        this.logger.warn(
          `Failed to close expired No-Show for booking #${booking.bookingCode}: ${err?.message}`,
        );
      }
    }
  }

  /**
   * Quét các đơn CHECKED_IN gần sát giờ trả phòng (trong vòng 4 giờ trước checkOutAt)
   * để tự động gửi thông báo nhắc cho cả lễ tân phụ trách (hoặc người thay thế B) và khách hàng.
   */
  async processUpcomingCheckoutReminders(): Promise<void> {
    const now = new Date();
    const horizon = new Date(now.getTime() + 4 * 60 * 60 * 1000);

    const upcomingCheckouts = await this.bookingRepo
      .createQueryBuilder('b')
      .where('b.status = :checkedIn', { checkedIn: BookingStatus.CHECKED_IN })
      .andWhere('b.checkOutAt > :now', { now })
      .andWhere('b.checkOutAt <= :horizon', { horizon })
      .orderBy('b.checkOutAt', 'ASC')
      .take(50)
      .getMany();

    for (const booking of upcomingCheckouts) {
      try {
        await this.presenceService.sendNearCheckoutReminderIfEligible(booking.id, 240);
      } catch (err: any) {
        this.logger.warn(
          `Failed to send checkout reminder for booking #${booking.bookingCode}: ${err?.message}`,
        );
      }
    }
  }
}
