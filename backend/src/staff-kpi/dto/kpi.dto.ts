import {
  IsString,
  IsNotEmpty,
  IsNumber,
  IsEnum,
  IsOptional,
  Min,
  Max,
} from 'class-validator';
import { ReviewStage } from '../entities/guest-staff-review.entity';

export class SubmitStaffReviewDto {
  @IsString()
  @IsNotEmpty()
  bookingId!: string;

  @IsString()
  @IsNotEmpty()
  staffUserId!: string;

  @IsEnum(ReviewStage)
  stage!: ReviewStage;

  @IsNumber()
  @Min(1)
  @Max(5)
  stars!: number;

  @IsString()
  @IsOptional()
  comment?: string;

  @IsString()
  @IsOptional()
  commandId?: string;
}

export class UpdateStaffReviewDto {
  @IsNumber()
  @Min(1)
  @Max(5)
  stars!: number;

  @IsString()
  @IsOptional()
  comment?: string;

  @IsString()
  @IsNotEmpty()
  reason!: string;
}

export class RecalculateKpiDto {
  @IsString()
  @IsOptional()
  periodKey?: string;

  @IsString()
  @IsOptional()
  staffUserId?: string;
}

