import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

export class TicketGuestCountDto {
  @IsString()
  @IsNotEmpty()
  ticketId!: string;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  guestCount!: number;

  /** Trong đó, số trẻ dưới 9 tuổi; bỏ trống thì theo số trẻ trên vé. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  childrenCount?: number;
}

/** Số khách thực tế đến nhận phòng; bỏ trống thì tính đủ như hóa đơn. */
export class ArrivedGuestsDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TicketGuestCountDto)
  ticketGuestCounts?: TicketGuestCountDto[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  arrivedGuestCount?: number;
}
