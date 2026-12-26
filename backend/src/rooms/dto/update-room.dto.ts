import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { RoomServiceTier, RoomStatus } from '../entities/room.entity';
import { RoomServiceTierAssignmentDto } from './create-room.dto';

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

export class UpdateRoomDto {
  @IsOptional()
  @IsEnum(RoomServiceTier, {
    message: 'Phân hạng dịch vụ phòng (serviceTier) phải là ECONOMY, STANDARD hoặc VIP',
  })
  serviceTier?: RoomServiceTier;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Khách sạn (hotelId) phải là số nguyên dương' })
  @Min(1, { message: 'Khách sạn (hotelId) phải lớn hơn hoặc bằng 1' })
  hotelId?: number;

  @IsOptional()
  @IsString({ message: 'Tên phòng phải là chuỗi ký tự' })
  @MaxLength(150, { message: 'Tên phòng không được vượt quá 150 ký tự' })
  name?: string;

  @IsOptional()
  @IsString({ message: 'Slug phải là chuỗi ký tự' })
  @MaxLength(180, { message: 'Slug không được vượt quá 180 ký tự' })
  slug?: string;

  @IsOptional()
  @IsString({ message: 'Mô tả phòng phải là chuỗi ký tự' })
  description?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'Giá phòng mỗi đêm (pricePerNight) phải là số hợp lệ' },
  )
  @Min(0, { message: 'Giá phòng mỗi đêm không được nhỏ hơn 0' })
  pricePerNight?: number;

  @IsOptional()
  @Matches(TIME_PATTERN, {
    message:
      'Giờ nhận phòng (checkInTime) phải có định dạng HH:mm hoặc HH:mm:ss (ví dụ: 14:00:00)',
  })
  checkInTime?: string;

  @IsOptional()
  @Matches(TIME_PATTERN, {
    message:
      'Giờ trả phòng (checkOutTime) phải có định dạng HH:mm hoặc HH:mm:ss (ví dụ: 12:00:00)',
  })
  checkOutTime?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Số lượng người lớn tối đa (maxAdults) phải là số nguyên' })
  @Min(1, { message: 'Số lượng người lớn tối đa phải từ 1 người trở lên' })
  maxAdults?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Số lượng trẻ em tối đa (maxChildren) phải là số nguyên' })
  @Min(0, { message: 'Số lượng trẻ em tối đa không được nhỏ hơn 0' })
  maxChildren?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Tổng số người tối đa của phòng (maxGuests) phải là số nguyên' })
  @Min(1, { message: 'Tổng số người tối đa của phòng phải từ 1 người trở lên' })
  @Max(100, { message: 'Tổng số người tối đa của phòng không được vượt quá 100 người' })
  maxGuests?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Tổng số phòng loại này (totalRooms) phải là số nguyên' })
  @Min(1, { message: 'Tổng số phòng loại này phải từ 1 phòng trở lên' })
  totalRooms?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Số phòng còn trống (availableRooms) phải là số nguyên' })
  @Min(0, { message: 'Số phòng còn trống không được nhỏ hơn 0' })
  availableRooms?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Số lượng giường (bedCount) phải là số nguyên' })
  @Min(1, { message: 'Số lượng giường tối thiểu là 1 giường' })
  @Max(2, {
    message: 'Số lượng giường tối đa là 2 giường (không được quá 2 giường)',
  })
  bedCount?: number;

  @IsOptional()
  @IsString({ message: 'Loại giường (bedType) phải là chuỗi ký tự' })
  @MaxLength(100, { message: 'Loại giường không được vượt quá 100 ký tự' })
  bedType?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Diện tích phòng (roomSize) phải là số nguyên (m²)' })
  @Min(1, { message: 'Diện tích phòng phải lớn hơn 0 m²' })
  roomSize?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'Điểm đánh giá (rating) phải là số từ 1 đến 5' },
  )
  @Min(1, { message: 'Điểm đánh giá tối thiểu là 1.00' })
  @Max(5, { message: 'Điểm đánh giá tối đa là 5.00' })
  rating?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Số lượt đánh giá (reviewCount) phải là số nguyên' })
  @Min(0, { message: 'Số lượt đánh giá không được nhỏ hơn 0' })
  reviewCount?: number;

  @IsOptional()
  @IsString({ message: 'Đường dẫn ảnh phòng phải là chuỗi ký tự' })
  @MaxLength(500, {
    message: 'Đường dẫn ảnh phòng không được vượt quá 500 ký tự',
  })
  coverImageUrl?: string | null;

  @IsOptional()
  @IsEnum(RoomStatus, {
    message:
      'Trạng thái phòng không hợp lệ (chỉ chấp nhận: AVAILABLE, UNAVAILABLE, MAINTENANCE)',
  })
  status?: RoomStatus;

  /**
   * Cấu hình quyền lợi dịch vụ theo hạng phòng.
   * Bỏ qua trường này nghĩa là giữ nguyên cấu hình dịch vụ hiện tại của hạng phòng.
   */
  @IsOptional()
  @IsArray({ message: 'Cấu hình dịch vụ theo hạng (serviceAssignments) phải là mảng' })
  @ValidateNested({ each: true })
  @Type(() => RoomServiceTierAssignmentDto)
  serviceAssignments?: RoomServiceTierAssignmentDto[];

  /**
   * Chỉ cập nhật danh sách dịch vụ bán thêm (gửi [] nghĩa là bỏ quyền mua thêm, vẫn giữ dịch vụ chung và số suất đã gồm).
   */
  @IsOptional()
  @IsArray({ message: 'Danh sách dịch vụ bán thêm (addonServiceIds) phải là mảng' })
  @Type(() => Number)
  @IsInt({ each: true, message: 'ID dịch vụ bán thêm phải là số nguyên' })
  addonServiceIds?: number[];

  @IsOptional()
  @IsArray({ message: 'Danh sách dịch vụ (serviceIds) phải là một mảng' })
  @Type(() => Number)
  @IsInt({ each: true, message: 'ID dịch vụ phải là số nguyên' })
  serviceIds?: number[];
}
