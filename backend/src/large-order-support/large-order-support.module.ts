import { Module } from '@nestjs/common';
import { StaffAvailabilityModule } from '../staff-availability/staff-availability.module';
import { LargeOrderSupportController } from './large-order-support.controller';
import { LargeOrderSupportSchemaService } from './large-order-support-schema.service';
import { LargeOrderSupportService } from './large-order-support.service';

@Module({
  imports: [StaffAvailabilityModule],
  controllers: [LargeOrderSupportController],
  providers: [LargeOrderSupportSchemaService, LargeOrderSupportService],
  exports: [LargeOrderSupportService],
})
export class LargeOrderSupportModule {}
