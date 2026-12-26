import { Module } from '@nestjs/common';
import { StaffScoreService } from './staff-score.service';

@Module({
  providers: [StaffScoreService],
  exports: [StaffScoreService],
})
export class StaffScoringModule {}
