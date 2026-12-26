import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class CheckoutSelectedServiceDto {
  @IsString()
  @IsNotEmpty()
  serviceId!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  quantity?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(200)
  totalQuantity?: number;

  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(50, { each: true })
  roomQuantities?: number[];
}

export class CheckoutRoomLineItemDto {
  @IsOptional()
  @IsString()
  clientItemId?: string;

  @IsString()
  @IsNotEmpty()
  roomId!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  roomCount!: number;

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
  @Type(() => Number)
  @IsInt()
  @Min(1)
  totalGuests?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  guestNames?: string[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CheckoutSelectedServiceDto)
  selectedServices?: CheckoutSelectedServiceDto[];
}

export class CheckoutSessionDto {
  @ValidateIf((o: CheckoutSessionDto) => !Array.isArray(o.items) || o.items.length === 0)
  @IsString()
  @IsNotEmpty()
  roomId?: string;

  @IsOptional()
  @IsString()
  hotelId?: string;

  @IsDateString()
  checkInAt!: string;

  @IsDateString()
  checkOutAt!: string;

  @ValidateIf((o: CheckoutSessionDto) => !Array.isArray(o.items) || o.items.length === 0)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  roomCount?: number;

  @ValidateIf((o: CheckoutSessionDto) => !Array.isArray(o.items) || o.items.length === 0)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  totalGuests?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CheckoutRoomLineItemDto)
  items?: CheckoutRoomLineItemDto[];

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
  @Type(() => CheckoutSelectedServiceDto)
  selectedServices?: CheckoutSelectedServiceDto[];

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

  /** Khách chọn trừ số dư ví vào hóa đơn này. */
  @IsOptional()
  @IsBoolean()
  useWalletBalance?: boolean;
}
