import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { TicketGuestCountDto } from '../../bookings/dto/arrived-guests.dto';

export class CreateExtraGuestInvoiceDto {
  /** Số khách thực tế vào từng phòng đang nhận; máy chủ tự tính số người vượt và số tiền. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TicketGuestCountDto)
  ticketGuestCounts!: TicketGuestCountDto[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

/** Khách tới sau, vào một phòng đang có người ở. */
export class AddInStayGuestsDto {
  @IsString()
  @IsNotEmpty()
  ticketId!: string;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(50)
  adults!: number;

  /** Trẻ dưới 9 tuổi, miễn phí */
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(50)
  children!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class CancelExtraGuestInvoiceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
