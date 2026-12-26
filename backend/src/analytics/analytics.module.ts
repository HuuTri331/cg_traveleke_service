import { Module, OnModuleInit } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HotelTrackingEntity } from './entities/hotel-tracking.entity';
import { Hotel } from '../hotels/entities/hotel.entity';
import { AnalyticsService } from './analytics.service';
import { HotelMonthlyStatisticsService } from './hotel-monthly-statistics.service';
import { HotelRoomTypeRentalStatsService } from './hotel-room-type-rental-stats.service';
import { HotelPaidServiceUsageStatsService } from './hotel-paid-service-usage-stats.service';
import { HotelRoomBookingCustomersStatsService } from './hotel-room-booking-customers-stats.service';
import { HotelPaidAndCancelledOrdersStatsService } from './hotel-paid-and-cancelled-orders-stats.service';
import { StaffPerformanceStatisticsService } from './staff-performance-statistics.service';
import { AnalyticsController } from './analytics.controller';
import { StaffScoringModule } from '../staff-scoring/staff-scoring.module';
import { RateLimitModule } from '../rate-limit/rate-limit.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([HotelTrackingEntity, Hotel]),
    RateLimitModule,
    StaffScoringModule,
  ],
  controllers: [AnalyticsController],
  providers: [
    AnalyticsService,
    HotelMonthlyStatisticsService,
    HotelRoomTypeRentalStatsService,
    HotelPaidServiceUsageStatsService,
    HotelRoomBookingCustomersStatsService,
    HotelPaidAndCancelledOrdersStatsService,
    StaffPerformanceStatisticsService,
  ],
  exports: [
    AnalyticsService,
    HotelMonthlyStatisticsService,
    HotelRoomTypeRentalStatsService,
    HotelPaidServiceUsageStatsService,
    HotelRoomBookingCustomersStatsService,
    HotelPaidAndCancelledOrdersStatsService,
    StaffPerformanceStatisticsService,
  ],
})
export class AnalyticsModule implements OnModuleInit {
  constructor(private readonly analyticsService: AnalyticsService) {}

  async onModuleInit() {
    await this.analyticsService.ensureTableExists();
  }
}
