import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingStatusLog } from '../bookings/entities/booking-status-log.entity';
import { GuestWorkModule } from '../guest-work/guest-work.module';
import { MailModule } from '../mail/mail.module';
import { OutboxModule } from '../outbox/outbox.module';
import { PaymentTransaction } from '../payments/entities/payment-transaction.entity';
import { RealtimeModule } from '../realtime/realtime.module';
import { ServiceCategory } from './entities/service-category.entity';
import { RoomService } from './entities/room-service.entity';
import { ServiceRequest } from './entities/service-request.entity';
import { BookingServiceSnapshot } from './entities/booking-service-snapshot.entity';
import { ServiceRecoveryLog } from './entities/service-recovery-log.entity';
import { PreBookedBundledServiceFulfillmentController } from './prebooked-bundled-service-fulfillment.controller';
import { PreBookedBundledServiceFulfillmentService } from './prebooked-bundled-service-fulfillment.service';
import { ServicesService } from './services.service';
import { ServicesController } from './services.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ServiceCategory,
      RoomService,
      ServiceRequest,
      BookingServiceSnapshot,
      ServiceRecoveryLog,
      Booking,
      BookingStatusLog,
      PaymentTransaction,
    ]),
    GuestWorkModule,
    OutboxModule,
    MailModule,
    RealtimeModule,
  ],
  controllers: [
    ServicesController,
    PreBookedBundledServiceFulfillmentController,
  ],
  providers: [
    ServicesService,
    PreBookedBundledServiceFulfillmentService,
  ],
  exports: [
    ServicesService,
    PreBookedBundledServiceFulfillmentService,
  ],
})
export class ServicesModule {}
