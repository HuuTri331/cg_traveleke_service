import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Req,
  UseGuards,
  HttpStatus,
  HttpCode,
} from '@nestjs/common';
import type { Request } from 'express';
import { AnalyticsService } from './analytics.service';
import { HotelMonthlyStatisticsService } from './hotel-monthly-statistics.service';
import { HotelRoomTypeRentalStatsService } from './hotel-room-type-rental-stats.service';
import { HotelPaidServiceUsageStatsService } from './hotel-paid-service-usage-stats.service';
import { HotelRoomBookingCustomersStatsService } from './hotel-room-booking-customers-stats.service';
import { HotelPaidAndCancelledOrdersStatsService } from './hotel-paid-and-cancelled-orders-stats.service';
import { StaffPerformanceStatisticsService } from './staff-performance-statistics.service';
import { TrackEventDto } from './dto/track-event.dto';
import { RateLimiterGuard } from '../rate-limit/rate-limiter.guard';
import { RateLimit } from '../rate-limit/rate-limit.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { User } from '../users/entities/user.entity';

@Controller('analytics')
export class AnalyticsController {
  constructor(
    private readonly analyticsService: AnalyticsService,
    private readonly hotelMonthlyStatisticsService: HotelMonthlyStatisticsService,
    private readonly hotelRoomTypeRentalStatsService: HotelRoomTypeRentalStatsService,
    private readonly hotelPaidServiceUsageStatsService: HotelPaidServiceUsageStatsService,
    private readonly hotelRoomBookingCustomersStatsService: HotelRoomBookingCustomersStatsService,
    private readonly hotelPaidAndCancelledOrdersStatsService: HotelPaidAndCancelledOrdersStatsService,
    private readonly staffPerformanceStatisticsService: StaffPerformanceStatisticsService,
  ) {}

  /**
   * Trích xuất địa chỉ IP thực tế của Client (hỗ trợ reverse proxy / load balancer)
   */
  private getClientIp(req: Request): string {
    const forwarded = req.headers['x-forwarded-for'];
    let ip = '';
    if (typeof forwarded === 'string') {
      ip = forwarded.split(',')[0].trim();
    } else if (Array.isArray(forwarded)) {
      ip = forwarded[0].trim();
    } else {
      ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    }

    if (ip === '::1' || ip === '::ffff:127.0.0.1' || !ip) {
      return '127.0.0.1';
    }
    return ip;
  }

  /**
   * POST /api/analytics/track
   * Ghi nhận lượt xem chi tiết khách sạn hoặc thao tác tìm kiếm
   */
  @Post('track')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RateLimiterGuard)
  @RateLimit({
    slidingWindow: {
      limit: 120,
      windowMs: 60_000,
    },
  })
  async trackEvent(@Body() dto: TrackEventDto, @Req() req: Request) {
    const ip = this.getClientIp(req);
    const user = (req as any).user;
    const userId = user?.id ?? user?.sub ?? null;

    return this.analyticsService.trackEvent(dto, ip, userId);
  }

  /**
   * GET /api/analytics/recently-viewed
   * Lấy danh sách khách sạn khách đã xem gần đây theo IP / User
   */
  @Get('recently-viewed')
  async getRecentlyViewed(@Req() req: Request, @Query('limit') limit?: number) {
    const ip = this.getClientIp(req);
    const user = (req as any).user;
    const userId = user?.id ?? user?.sub ?? null;

    const hotels = await this.analyticsService.getRecentlyViewed(
      ip,
      userId,
      limit ? Number(limit) : 8,
    );

    return {
      success: true,
      data: hotels,
    };
  }

  /**
   * GET /api/analytics/top-hotels-of-month
   * Lấy Top khách sạn được xem và tìm kiếm nhiều nhất trong tháng (cho Trang chủ)
   */
  @Get('top-hotels-of-month')
  async getTopHotelsOfMonth(
    @Query('month') month?: number,
    @Query('year') year?: number,
    @Query('limit') limit?: number,
  ) {
    const hotels = await this.analyticsService.getTopHotelsOfMonth(
      month ? Number(month) : undefined,
      year ? Number(year) : undefined,
      limit ? Number(limit) : 8,
    );

    return {
      success: true,
      data: hotels,
    };
  }

  /**
   * GET /api/analytics/admin/search-trends
   * Báo cáo xu hướng tìm kiếm và khoảng giá được quan tâm cho Admin Dashboard
   */
  @Get('admin/search-trends')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getAdminSearchTrends(
    @Query('month') month?: number,
    @Query('year') year?: number,
  ) {
    const report = await this.analyticsService.getAdminSearchTrends(
      month ? Number(month) : undefined,
      year ? Number(year) : undefined,
    );

    return {
      success: true,
      data: report,
    };
  }

  /**
   * GET /api/analytics/hotel-statistics/accessible-hotels
   * Lấy danh sách khách sạn được phép xem thống kê chuyên sâu (Chỉ ADMIN hoặc Quản lý khách sạn MANAGER)
   */
  @Get('hotel-statistics/accessible-hotels')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getAccessibleStatisticsHotels(@CurrentUser() user: User) {
    const hotels = await this.hotelMonthlyStatisticsService.getAccessibleHotelsForActor(user);
    return {
      success: true,
      data: hotels,
    };
  }

  /**
   * GET /api/analytics/hotel-statistics
   * Báo cáo thống kê dữ liệu tháng của khách sạn dành riêng cho Quản lý khách sạn & Admin:
   * 1. Tổng khách hàng duy nhất đã đặt thuê phòng, hóa đơn hoàn thành (COMPLETED) và qua giờ check-out.
   * 2. Tổng tiền ưu đãi giảm giá hỗ trợ khách hàng trong tháng (cắt biên tháng chính xác, bóc tách tiền phòng & từng dịch vụ trả phí).
   */
  @Get('hotel-statistics')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getHotelMonthlyStatistics(
    @CurrentUser() user: User,
    @Query('hotelId') hotelId?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    const data = await this.hotelMonthlyStatisticsService.getHotelMonthlyStatistics(user, {
      hotelId: hotelId?.trim() || undefined,
      month: month !== undefined && month !== '' ? Number(month) : undefined,
      year: year !== undefined && year !== '' ? Number(year) : undefined,
    });
    return {
      success: true,
      data,
    };
  }

  /**
   * GET /api/analytics/hotel-statistics/room-type-rentals
   * Biểu đồ 3 (Độc lập): Thống kê số lượng đặt thuê cho mỗi loại phòng (Standard, Deluxe, Suite...)
   * của Tháng hiện tại và Tháng trước — chỉ dành cho ADMIN & Chủ/Quản lý khách sạn (Lễ tân bị chặn 403).
   */
  @Get('hotel-statistics/room-type-rentals')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getHotelRoomTypeRentalStats(
    @CurrentUser() user: User,
    @Query('hotelId') hotelId?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    const data =
      await this.hotelRoomTypeRentalStatsService.getRoomTypeRentalStatsWithPreviousMonth(user, {
        hotelId: hotelId?.trim() || undefined,
        month: month !== undefined && month !== '' ? Number(month) : undefined,
        year: year !== undefined && year !== '' ? Number(year) : undefined,
      });
    return {
      success: true,
      data,
    };
  }

  /**
   * GET /api/analytics/hotel-statistics/paid-service-usage
   * Biểu đồ 4 (Độc lập): Thống kê số lượng suất dịch vụ trả phí được đặt mua (mua kèm lúc đặt phòng + mua thêm trong kỳ lưu trú)
   * của Tháng hiện tại và Tháng trước — chỉ dành cho ADMIN & Chủ/Quản lý khách sạn (Lễ tân bị chặn 403).
   */
  @Get('hotel-statistics/paid-service-usage')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getHotelPaidServiceUsageStats(
    @CurrentUser() user: User,
    @Query('hotelId') hotelId?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    const data =
      await this.hotelPaidServiceUsageStatsService.getPaidServiceUsageStatsWithPreviousMonth(
        user,
        {
          hotelId: hotelId?.trim() || undefined,
          month: month !== undefined && month !== '' ? Number(month) : undefined,
          year: year !== undefined && year !== '' ? Number(year) : undefined,
        },
      );
    return {
      success: true,
      data,
    };
  }

  /**
   * GET /api/analytics/hotel-statistics/booking-customers
   * Biểu đồ 5 (Độc lập): Thống kê số lượng khách hàng duy nhất đặt thuê phòng ở khách sạn
   * trong Tháng hiện tại và Tháng trước (khử trùng 100% theo từng tháng, không cộng dồn khi đặt 3–4 loại phòng hay đặt nhiều lần).
   */
  @Get('hotel-statistics/booking-customers')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getHotelRoomBookingCustomersStats(
    @CurrentUser() user: User,
    @Query('hotelId') hotelId?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    const data =
      await this.hotelRoomBookingCustomersStatsService.getBookingCustomersStatsWithPreviousMonth(
        user,
        {
          hotelId: hotelId?.trim() || undefined,
          month: month !== undefined && month !== '' ? Number(month) : undefined,
          year: year !== undefined && year !== '' ? Number(year) : undefined,
        },
      );
    return {
      success: true,
      data,
    };
  }

  /**
   * GET /api/analytics/hotel-statistics/paid-and-cancelled-orders
   * Biểu đồ 6 (Độc lập): Thống kê tổng số đơn hàng đã thanh toán / hoàn thành và đơn hàng bị hủy bỏ
   * trong Tháng hiện tại so với Tháng trước (khử trùng theo hóa đơn, tự động -1 Đã thanh toán & +1 Bị hủy khi hủy đơn đã trả tiền).
   */
  @Get('hotel-statistics/paid-and-cancelled-orders')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getHotelPaidAndCancelledOrdersStats(
    @CurrentUser() user: User,
    @Query('hotelId') hotelId?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    const data =
      await this.hotelPaidAndCancelledOrdersStatsService.getPaidAndCancelledOrdersStatsWithPreviousMonth(
        user,
        {
          hotelId: hotelId?.trim() || undefined,
          month: month !== undefined && month !== '' ? Number(month) : undefined,
          year: year !== undefined && year !== '' ? Number(year) : undefined,
        },
      );
    return {
      success: true,
      data,
    };
  }

  /**
   * GET /api/analytics/staff-performance/me
   * Thống kê hiệu suất & năng lượng làm việc CÁ NHÂN (Tháng hiện tại & Tháng trước) ngay trong trang Profile.
   * Khóa chặt theo JWT user hiện tại: Nhân viên chỉ xem được của chính mình, nghiêm cấm xem của nhân viên khác.
   */
  @Get('staff-performance/me')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getMyPersonalStaffPerformance(
    @CurrentUser() user: User,
    @Query('hotelId') hotelId?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
    @Query('staffUserId') staffUserId?: string,
  ) {
    const data = await this.staffPerformanceStatisticsService.getMyPersonalPerformance(user, {
      hotelId: hotelId?.trim() || undefined,
      month: month !== undefined && month !== '' ? Number(month) : undefined,
      year: year !== undefined && year !== '' ? Number(year) : undefined,
      staffUserId: staffUserId?.trim() || undefined,
    });
    return {
      success: true,
      data,
    };
  }

  /**
   * GET /api/analytics/staff-performance/hotel-team
   * Thống kê hiệu suất toàn bộ nhân viên khách sạn + Top 7 Tư vấn đặt phòng + Top 7 Phục vụ lưu trú
   * CHỈ dành cho Quản lý khách sạn & Admin (Nhân viên lễ tân bị chặn 403 Forbidden).
   */
  @Get('staff-performance/hotel-team')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getHotelTeamStaffPerformance(
    @CurrentUser() user: User,
    @Query('hotelId') hotelId?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    const data = await this.staffPerformanceStatisticsService.getHotelTeamStaffPerformance(user, {
      hotelId: hotelId?.trim() || undefined,
      month: month !== undefined && month !== '' ? Number(month) : undefined,
      year: year !== undefined && year !== '' ? Number(year) : undefined,
    });
    return {
      success: true,
      data,
    };
  }
}
