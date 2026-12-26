import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

export class RequestRoomIncidentRefundDto {
  /** Lời nhắn gửi khách, khách đọc được nội dung này. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class AnswerRoomIncidentRefundDto {
  @IsBoolean()
  accept!: boolean;
}
