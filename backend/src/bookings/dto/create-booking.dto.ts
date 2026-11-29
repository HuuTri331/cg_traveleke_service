import { Type } from 'class-transformer';

import {
  IsArray,
  IsDateString,
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class CreateBookingSelectedServiceDto {
  @IsString()
  @IsNotEmpty()
  serviceId!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  quantity!: number;
}

export class CreateBookingDto {
  @IsString()
  @IsNotEmpty()
  roomId!: string;

  @IsOptional()
  @IsString()
  hotelId?: string;

  @IsOptional()
  @IsString()
  userId?: string;

  @IsDateString()
  checkInAt!: string;

  @IsDateString()
  checkOutAt!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  totalGuests!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  adultsCount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  childrenCount?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateBookingSelectedServiceDto)
  selectedServices?: CreateBookingSelectedServiceDto[];

  @Type(() => Number)
  @IsInt()
  @Min(1)
  roomCount!: number;

  @IsString()
  @MaxLength(150)
  contactName!: string;

  @IsEmail()
  contactEmail!: string;

  @IsString()
  @MaxLength(20)
  contactPhone!: string;

  @IsOptional()
  @IsString()
  specialRequest?: string;

  /**
   * Idempotency Key gửi từ Client để chống Duplicate Booking khi mạng chập chờn hoặc retry
   */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  idempotencyKey?: string;

  @IsOptional()
  @IsString()
  quoteId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  quoteVersion?: number;

  @IsOptional()
  @IsString()
  priceHash?: string;
}

