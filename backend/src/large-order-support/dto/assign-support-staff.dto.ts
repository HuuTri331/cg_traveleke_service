import { ArrayNotEmpty, IsArray, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class AssignSupportStaffDto {
  @IsString()
  @IsNotEmpty()
  staffUserId!: string;

  /** Các vé người hỗ trợ phục vụ lưu trú; bỏ trống thì giữ cách chia hiện tại hoặc chia mặc định. */
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  ticketIds?: string[];
}
