import { Type } from 'class-transformer';
import {
  IsOptional,
  IsString,
  IsNumberString,
  IsIn,
  IsInt,
  Min,
  Max,
} from 'class-validator';
import { BookingStatus } from '../entities/booking.entity';

export const QUERYABLE_BOOKING_STATUS_FILTERS = [
  ...Object.values(BookingStatus),
  'CANCELLATION_PENDING',
  'REFUND_PENDING',
  'REFUNDED',
] as const;

export class QueryBookingDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Số trang (page) phải là số nguyên.' })
  @Min(1, { message: 'Số trang (page) tối thiểu là 1.' })
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Số lượng mỗi trang (perPage) phải là số nguyên.' })
  @Min(1, { message: 'Số lượng mỗi trang (perPage) tối thiểu là 1.' })
  @Max(100, { message: 'Số lượng mỗi trang (perPage) tối đa là 100.' })
  perPage?: number = 20;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsIn(QUERYABLE_BOOKING_STATUS_FILTERS, {
    message: 'Trạng thái filter không hợp lệ.',
  })
  status?:
    | BookingStatus
    | 'CANCELLATION_PENDING'
    | 'REFUND_PENDING'
    | 'REFUNDED';

  @IsOptional()
  @IsNumberString()
  hotelId?: string;
}
