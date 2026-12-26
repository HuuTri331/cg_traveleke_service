import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Optional,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { User } from '../users/entities/user.entity';
import { BookingPresenceService } from './booking-presence.service';
import { ArrivedGuestsDto } from '../bookings/dto/arrived-guests.dto';
import { CheckInRoomIncidentService } from './checkin-room-incident.service';
import { EarlyCheckInFeePolicyService } from './early-checkin-fee-policy.service';
import { EarlyCheckInLifecycleService } from './early-checkin-lifecycle.service';
import { CheckInIncidentSeverity } from './entities/checkin-room-incident.entity';
import { LateArrivalLifecycleService } from './late-arrival-lifecycle.service';
import { ConfirmArrivalDto } from './dto/confirm-arrival.dto';
import { ConfirmDepartureDto } from './dto/confirm-departure.dto';
import { LateArrivalNoticeDto } from './dto/late-arrival-notice.dto';

export class ReleaseExpiredBookingDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  commandId?: string;
}

export class EarlyCheckInTicketUnitDto {
  @IsOptional()
  @IsString()
  ticketId?: string;

  @IsString()
  @IsNotEmpty()
  unitId!: string;
}

export class ExecuteEarlyCheckInDto extends ArrivedGuestsDto {
  @IsOptional()
  @IsString()
  unitId?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => EarlyCheckInTicketUnitDto)
  assignments?: EarlyCheckInTicketUnitDto[];

  @IsOptional()
  @IsBoolean()
  acknowledgeEarlyFeeCollected?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  earlyFeePaymentMethod?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  earlyFeeReceiptRef?: string;

  @IsOptional()
  @IsBoolean()
  waiveEarlyFeeByManager?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  earlyFeeWaiverReason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  commandId?: string;
}

export class UpsertRoomEarlyFeePolicyItemDto {
  @IsString()
  @IsNotEmpty()
  roomTypeId!: string;

  @IsBoolean()
  chargeEarlyFee!: boolean;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  earlyFeeVnd!: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  policyNote?: string;
}

export class UpsertHotelEarlyFeePoliciesDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => UpsertRoomEarlyFeePolicyItemDto)
  policies!: UpsertRoomEarlyFeePolicyItemDto[];
}

export class ReportCheckInRoomIncidentDto {
  @IsString()
  @IsNotEmpty()
  defectiveUnitId!: string;

  @IsOptional()
  @IsString()
  ticketId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  incidentCategory?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  severity?: CheckInIncidentSeverity;

  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  incidentDescription!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  commandId?: string;
}

export class ManagerHoldRoomIncidentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  managerRemediationNote!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  commandId?: string;
}

export class CompensateSwapSameTierCheckInDto {
  @IsString()
  @IsNotEmpty()
  substituteUnitId!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  arrivedGuestCount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  managerRemediationNote?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  commandId?: string;
}

export class ResolveDefectiveRoomDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  resolutionNote?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  commandId?: string;
}

@Controller('booking-presence')
@UseGuards(JwtAuthGuard)
export class BookingPresenceController {
  constructor(
    private readonly presenceService: BookingPresenceService,
    @Optional()
    private readonly lateArrivalService?: LateArrivalLifecycleService,
    @Optional()
    private readonly earlyCheckInService?: EarlyCheckInLifecycleService,
    @Optional()
    private readonly roomIncidentService?: CheckInRoomIncidentService,
    @Optional()
    private readonly earlyFeePolicyService?: EarlyCheckInFeePolicyService,
  ) {}

  /**
   * Đọc bảng quy định mức lệ phí Check-in sớm theo từng hạng phòng của khách sạn
   * GET /booking-presence/hotel/:hotelId/early-checkin-fee-policies
   */
  @Get('hotel/:hotelId/early-checkin-fee-policies')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getHotelEarlyFeePolicies(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: User,
  ) {
    if (!this.earlyFeePolicyService) {
      throw new NotFoundException('Dịch vụ cấu hình lệ phí Check-in sớm chưa sẵn sàng.');
    }
    return this.earlyFeePolicyService.getHotelEarlyCheckInFeePolicies(hotelId, {
      id: String(user.id),
      role: user.role,
    });
  }

  /**
   * Chỉ Quản lý khách sạn (MANAGER / ADMIN) quy định mức lệ phí Check-in sớm theo hạng phòng
   * PUT /booking-presence/hotel/:hotelId/early-checkin-fee-policies
   */
  @Put('hotel/:hotelId/early-checkin-fee-policies')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async upsertHotelEarlyFeePolicies(
    @Param('hotelId') hotelId: string,
    @Body() dto: UpsertHotelEarlyFeePoliciesDto,
    @CurrentUser() user: User,
  ) {
    if (!this.earlyFeePolicyService) {
      throw new NotFoundException('Dịch vụ cấu hình lệ phí Check-in sớm chưa sẵn sàng.');
    }
    return this.earlyFeePolicyService.upsertHotelEarlyCheckInFeePolicies(
      hotelId,
      { id: String(user.id), role: user.role },
      dto.policies,
    );
  }

  /**
   * Đọc điều kiện Check-in sớm & trạng thái giãn cách 50 phút dọn dẹp sau Check-out khách trước
   * GET /booking-presence/:bookingId/early-check-in-status
   */
  @Get(':bookingId/early-check-in-status')
  async getEarlyCheckInStatus(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: User,
  ) {
    if (!this.earlyCheckInService) {
      throw new NotFoundException('Dịch vụ kiểm tra Check-in sớm chưa sẵn sàng.');
    }
    return this.earlyCheckInService.getEarlyCheckInReadiness(bookingId, {
      id: String(user.id),
      role: user.role,
    });
  }

  /**
   * Ghi nhận khách đến sớm nhưng phải đợi đủ 50 phút dọn dẹp vệ sinh sau khi khách trước Check-out
   * POST /booking-presence/:bookingId/early-check-in/wait-cleaning
   */
  @Post(':bookingId/early-check-in/wait-cleaning')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async recordEarlyWaitingCleaning(
    @Param('bookingId') bookingId: string,
    @Body() dto: ExecuteEarlyCheckInDto,
    @CurrentUser() user: User,
  ) {
    if (!this.earlyCheckInService) {
      throw new NotFoundException('Dịch vụ ghi nhận chờ Check-in sớm chưa sẵn sàng.');
    }
    return this.earlyCheckInService.recordEarlyArrivalWaiting50mCleaning(
      bookingId,
      { id: String(user.id), role: user.role },
      dto,
    );
  }

  /**
   * Thực thi thủ tục Check-in sớm (cho ngay nếu phòng luôn trống hoặc đã qua đủ 50 phút dọn vệ sinh; chặn nếu đang trong 50 phút dọn)
   * POST /booking-presence/:bookingId/early-check-in
   */
  @Post(':bookingId/early-check-in')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async confirmEarlyCheckIn(
    @Param('bookingId') bookingId: string,
    @Body() dto: ExecuteEarlyCheckInDto,
    @CurrentUser() user: User,
  ) {
    if (!this.earlyCheckInService) {
      throw new NotFoundException('Dịch vụ Check-in sớm chưa sẵn sàng.');
    }
    return this.earlyCheckInService.executeEarlyCheckIn(
      bookingId,
      { id: String(user.id), role: user.role },
      dto,
    );
  }

  /**
   * Đọc danh sách sự cố phòng khi Check-in của 1 đơn & danh sách phòng trống sẵn sàng cùng hạng / hạng tương tự để bù trừ đổi cho khách
   * GET /booking-presence/:bookingId/room-incidents
   */
  @Get(':bookingId/room-incidents')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getBookingRoomIncidents(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: User,
  ) {
    if (!this.roomIncidentService) {
      throw new NotFoundException('Dịch vụ quản lý sự cố phòng chưa sẵn sàng.');
    }
    return this.roomIncidentService.getBookingIncidentsAndSubstituteCandidates(bookingId, {
      id: String(user.id),
      role: user.role,
    });
  }

  /**
   * Danh sách sự cố phòng khi Check-in toàn khách sạn cho Quản lý theo dõi & xử lý triệt để
   * GET /booking-presence/hotel/:hotelId/room-incidents
   */
  @Get('hotel/:hotelId/room-incidents')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async listHotelRoomIncidents(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: User,
  ) {
    if (!this.roomIncidentService) {
      throw new NotFoundException('Dịch vụ quản lý sự cố phòng chưa sẵn sàng.');
    }
    return this.roomIncidentService.listHotelCheckInIncidents(hotelId, {
      id: String(user.id),
      role: user.role,
    });
  }

  /**
   * BƯỚC 1: Nhân viên báo cáo sự cố phòng cho Quản lý khi khách đến Check-in (khóa tạm hoãn phòng lỗi)
   * POST /booking-presence/:bookingId/room-incidents/report
   */
  @Post(':bookingId/room-incidents/report')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async reportRoomIncident(
    @Param('bookingId') bookingId: string,
    @Body() dto: ReportCheckInRoomIncidentDto,
    @CurrentUser() user: User,
  ) {
    if (!this.roomIncidentService) {
      throw new NotFoundException('Dịch vụ báo cáo sự cố phòng chưa sẵn sàng.');
    }
    return this.roomIncidentService.reportRoomIncidentToManager(
      bookingId,
      { id: String(user.id), role: user.role },
      dto,
    );
  }

  /**
   * BƯỚC 2: Quản lý khách sạn xác nhận tạm hoãn phòng lỗi để xử lý triệt để & phê duyệt đổi phòng cùng hạng cho khách
   * POST /booking-presence/room-incidents/:incidentId/manager-hold
   */
  @Post('room-incidents/:incidentId/manager-hold')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async managerHoldRoomIncident(
    @Param('incidentId') incidentId: string,
    @Body() dto: ManagerHoldRoomIncidentDto,
    @CurrentUser() user: User,
  ) {
    if (!this.roomIncidentService) {
      throw new NotFoundException('Dịch vụ duyệt tạm hoãn phòng sự cố chưa sẵn sàng.');
    }
    return this.roomIncidentService.managerSuspendAndDirectThoroughRemediation(
      incidentId,
      { id: String(user.id), role: user.role },
      dto,
    );
  }

  /**
   * BƯỚC 3: Đổi sang phòng khác đúng cùng hạng (0đ phụ thu) và hoàn tất Check-in nhận phòng cho khách
   * POST /booking-presence/room-incidents/:incidentId/compensate-swap-checkin
   */
  @Post('room-incidents/:incidentId/compensate-swap-checkin')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async compensateSwapAndCheckIn(
    @Param('incidentId') incidentId: string,
    @Body() dto: CompensateSwapSameTierCheckInDto,
    @CurrentUser() user: User,
  ) {
    if (!this.roomIncidentService) {
      throw new NotFoundException('Dịch vụ đổi phòng bù trừ chưa sẵn sàng.');
    }
    return this.roomIncidentService.compensateSwapSameTierRoomAndCheckIn(
      incidentId,
      { id: String(user.id), role: user.role },
      dto,
    );
  }

  /**
   * BƯỚC 4: Quản lý nghiệm thu mở lại phòng lỗi cũ sau khi đã xử lý triệt để
   * POST /booking-presence/room-incidents/:incidentId/resolve-defective-room
   */
  @Post('room-incidents/:incidentId/resolve-defective-room')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async resolveDefectiveRoom(
    @Param('incidentId') incidentId: string,
    @Body() dto: ResolveDefectiveRoomDto,
    @CurrentUser() user: User,
  ) {
    if (!this.roomIncidentService) {
      throw new NotFoundException('Dịch vụ nghiệm thu phòng sự cố chưa sẵn sàng.');
    }
    return this.roomIncidentService.resolveDefectiveRoomAfterThoroughFix(
      incidentId,
      { id: String(user.id), role: user.role },
      dto,
    );
  }

  /**
   * Đọc trạng thái khung giờ đến muộn & hạn chót 12:30 ngày cuối
   * GET /booking-presence/:bookingId/late-arrival-status
   */
  @Get(':bookingId/late-arrival-status')
  async getLateArrivalStatus(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: User,
  ) {
    if (!this.lateArrivalService) {
      throw new NotFoundException('Dịch vụ kiểm tra nhận phòng muộn chưa sẵn sàng.');
    }
    return this.lateArrivalService.getLateArrivalActionState(bookingId, {
      id: String(user.id),
      role: user.role,
    });
  }

  /**
   * Thủ tục riêng Check-in trễ / Nhận phòng muộn (hiệu lực từ 14:01 tới 12:30 ngày lưu trú hạn chót)
   * POST /booking-presence/:bookingId/late-check-in
   */
  @Post(':bookingId/late-check-in')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async confirmLateCheckIn(
    @Param('bookingId') bookingId: string,
    @Body() dto: ConfirmArrivalDto,
    @CurrentUser() user: User,
  ) {
    if (!this.lateArrivalService) {
      return this.presenceService.confirmArrival(
        bookingId,
        user.id,
        user.role,
        dto,
      );
    }
    return this.lateArrivalService.executeLateCheckIn(
      bookingId,
      { id: String(user.id), role: user.role },
      dto,
    );
  }

  /**
   * Thủ tục riêng Lễ tân Check-out thu hồi & hoàn trả phòng về trạng thái trống sau hạn chót 12:30 ngày cuối
   * POST /booking-presence/:bookingId/release-expired-to-vacant
   */
  @Post(':bookingId/release-expired-to-vacant')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async releaseExpiredToVacant(
    @Param('bookingId') bookingId: string,
    @Body() dto: ReleaseExpiredBookingDto,
    @CurrentUser() user: User,
  ) {
    if (!this.lateArrivalService) {
      throw new NotFoundException('Dịch vụ hoàn trả phòng quá hạn chưa sẵn sàng.');
    }
    return this.lateArrivalService.executeExpiredUnarrivedCheckoutReleaseToVacant(
      bookingId,
      { id: String(user.id), role: user.role },
      dto,
    );
  }

  /**
   * Xác nhận khách nhận phòng tại quầy (Check-in hoặc Late Check-In Recovery)
   * POST /booking-presence/:bookingId/check-in
   */
  @Post(':bookingId/check-in')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async confirmArrival(
    @Param('bookingId') bookingId: string,
    @Body() dto: ConfirmArrivalDto,
    @CurrentUser() user: User,
  ) {
    return this.presenceService.confirmArrival(
      bookingId,
      user.id,
      user.role,
      dto,
    );
  }

  /**
   * Xác nhận khách trả phòng (Check-out)
   * POST /booking-presence/:bookingId/check-out
   */
  @Post(':bookingId/check-out')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async confirmDeparture(
    @Param('bookingId') bookingId: string,
    @Body() dto: ConfirmDepartureDto,
    @CurrentUser() user: User,
  ) {
    return this.presenceService.confirmDeparture(
      bookingId,
      user.id,
      user.role,
      dto,
    );
  }

  /**
   * Khách hàng hoặc Lễ tân ghi nhận thông báo dự kiến đến muộn
   * POST /booking-presence/:bookingId/late-arrival-notice
   */
  @Post(':bookingId/late-arrival-notice')
  @HttpCode(HttpStatus.OK)
  async recordLateArrivalNotice(
    @Param('bookingId') bookingId: string,
    @Body() dto: LateArrivalNoticeDto,
    @CurrentUser() user: User,
  ) {
    const roleUpper = String(user.role || '').toUpperCase();
    if (
      this.lateArrivalService &&
      (roleUpper === 'ADMIN' || roleUpper === 'EMPLOYEE')
    ) {
      return this.lateArrivalService.recordStaffOrCustomerLateNotice(
        bookingId,
        { id: String(user.id), role: user.role },
        dto,
      );
    }
    if (this.lateArrivalService) {
      return this.lateArrivalService.recordStaffOrCustomerLateNotice(
        bookingId,
        { id: String(user.id), role: user.role },
        dto,
      );
    }
    return this.presenceService.recordLateArrivalNotice(
      bookingId,
      user.id,
      dto,
    );
  }

  /**
   * Lấy nhật ký dòng thời gian hiện diện của booking
   * GET /booking-presence/:bookingId/timeline
   */
  @Get(':bookingId/timeline')
  async getPresenceTimeline(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: User,
  ) {
    return this.presenceService.getPresenceTimeline(bookingId, user);
  }

  /**
   * Xem thống kê lượt đến, No-show, in-house tại khách sạn
   * GET /booking-presence/hotel/:hotelId/arrivals
   */
  @Get('hotel/:hotelId/arrivals')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  async getArrivalsSummary(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: User,
  ) {
    const hasAccess = await this.presenceService.validateStaffHotelAccess(
      String(user.id),
      hotelId,
      user.role,
    );
    if (!hasAccess) {
      throw new ForbiddenException(
        'Bạn không có quyền truy cập thông tin lượt đến tại khách sạn này.',
      );
    }
    return this.presenceService.getArrivalsSummary(hotelId);
  }

  /**
   * Kích hoạt đánh dấu No-show thủ công cho quản lý
   * POST /booking-presence/:bookingId/mark-no-show
   */
  @Post(':bookingId/mark-no-show')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  async markNoShowManual(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: User,
  ) {
    const booking = await this.presenceService.getBookingById(bookingId);
    if (!booking) {
      throw new NotFoundException(`Không tìm thấy đơn đặt phòng #${bookingId}`);
    }

    const canMark = await this.presenceService.validateManagerHotelAccess(
      String(user.id),
      String(booking.hotelId),
      user.role,
    );
    if (!canMark) {
      throw new ForbiddenException(
        'Chỉ Quản lý khách sạn (MANAGER) hoặc Quản trị viên (ADMIN) mới có quyền đánh dấu No-Show thủ công.',
      );
    }

    const bookingUpdated = await this.presenceService.markNoShowIfEligible(
      bookingId,
      'Quản lý kiểm tra và đánh dấu No-Show thủ công tại quầy',
      { id: String(user.id), role: user.role },
    );
    return {
      success: true,
      data: bookingUpdated,
      message: 'Đã cập nhật trạng thái No-Show cho đơn đặt phòng thành công.',
    };
  }
}
