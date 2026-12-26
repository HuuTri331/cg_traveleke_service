import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsNotEmpty,
  IsNumberString,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class CreateCancellationRequestDto {
  @IsString()
  @IsNotEmpty()
  bookingId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  reason!: string;

  /** Danh sách id vé muốn hủy. Bỏ trống = hủy toàn bộ vé còn lại của hóa đơn. */
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty({ message: 'Vui lòng chọn ít nhất 1 vé cần hủy.' })
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsNumberString({ no_symbols: true }, { each: true })
  ticketIds?: string[];
}
