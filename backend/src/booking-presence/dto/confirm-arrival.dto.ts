import { IsOptional, IsString, IsNumber } from 'class-validator';
import { ArrivedGuestsDto } from '../../bookings/dto/arrived-guests.dto';

export class ConfirmArrivalDto extends ArrivedGuestsDto {
  @IsOptional()
  @IsString()
  note?: string;

  @IsOptional()
  @IsString()
  commandId?: string;

  @IsOptional()
  @IsNumber()
  expectedPresenceVersion?: number;
}
