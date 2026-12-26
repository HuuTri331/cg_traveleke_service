import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { User } from '../users/entities/user.entity';
import { ArrivedGuestsDto } from './dto/arrived-guests.dto';
import { OrderBatchCheckInService } from './services/order-batch-checkin.service';

export class TicketUnitAssignmentItemDto {
  @IsString()
  @IsNotEmpty()
  ticketId!: string;

  @IsString()
  @IsNotEmpty()
  unitId!: string;
}

export class AllocateOrderTicketsDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TicketUnitAssignmentItemDto)
  assignments?: TicketUnitAssignmentItemDto[];

  @IsOptional()
  @IsBoolean()
  autoAssign?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  commandId?: string;
}

export class BatchOrderCheckInDto extends ArrivedGuestsDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TicketUnitAssignmentItemDto)
  assignments?: TicketUnitAssignmentItemDto[];

  @IsOptional()
  @IsBoolean()
  autoAssignIfUnassigned?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  representativeName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  commandId?: string;
}

export class CompleteWaitingTicketsCheckInDto extends ArrivedGuestsDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ticketIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  commandId?: string;
}

export class BatchOrderCheckOutDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ticketIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  servicePaymentReceiptRef?: string;

  @IsOptional()
  @IsBoolean()
  acknowledgeServiceReceivables?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  commandId?: string;
}

export class ReleaseExpiredOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  commandId?: string;
}

@Controller('orders')
@UseGuards(JwtAuthGuard)
export class OrdersCheckInController {
  constructor(private readonly orderBatchCheckInService: OrderBatchCheckInService) {}

  @Get(':orderId/tickets')
  getOrderTickets(
    @Param('orderId') orderId: string,
    @CurrentUser() user: User,
  ) {
    return this.orderBatchCheckInService.getOrderTicketsForActor(orderId, {
      id: user.id,
      role: user.role,
    });
  }

  @Get(':orderId/check-in-readiness')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  getCheckInReadiness(
    @Param('orderId') orderId: string,
    @CurrentUser() user: User,
  ) {
    return this.orderBatchCheckInService.getOrderCheckInReadiness(orderId, {
      id: user.id,
      role: user.role,
    });
  }

  @Post(':orderId/allocate-tickets')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  allocateTickets(
    @Param('orderId') orderId: string,
    @Body() dto: AllocateOrderTicketsDto,
    @CurrentUser() user: User,
  ) {
    return this.orderBatchCheckInService.allocateOrderTicketUnits(orderId, dto, {
      id: user.id,
      role: user.role,
    });
  }

  @Post(':orderId/batch-check-in')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  batchCheckIn(
    @Param('orderId') orderId: string,
    @Body() dto: BatchOrderCheckInDto,
    @CurrentUser() user: User,
  ) {
    return this.orderBatchCheckInService.executeBatchOrderCheckIn(orderId, dto, {
      id: user.id,
      role: user.role,
    });
  }

  @Post(':orderId/complete-waiting-check-in')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  completeWaitingCheckIn(
    @Param('orderId') orderId: string,
    @Body() dto: CompleteWaitingTicketsCheckInDto,
    @CurrentUser() user: User,
  ) {
    return this.orderBatchCheckInService.completeWaitingTicketsCheckIn(orderId, dto, {
      id: user.id,
      role: user.role,
    });
  }

  @Post(':orderId/batch-check-out')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  batchCheckOut(
    @Param('orderId') orderId: string,
    @Body() dto: BatchOrderCheckOutDto,
    @CurrentUser() user: User,
  ) {
    return this.orderBatchCheckInService.executeBatchOrderCheckOut(orderId, dto, {
      id: user.id,
      role: user.role,
    });
  }

  @Post(':orderId/release-expired-to-vacant')
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'EMPLOYEE')
  @HttpCode(HttpStatus.OK)
  releaseExpiredOrderToVacant(
    @Param('orderId') orderId: string,
    @Body() dto: ReleaseExpiredOrderDto,
    @CurrentUser() user: User,
  ) {
    return this.orderBatchCheckInService.releaseExpiredOrderToVacant(orderId, dto, {
      id: user.id,
      role: user.role,
    });
  }
}
