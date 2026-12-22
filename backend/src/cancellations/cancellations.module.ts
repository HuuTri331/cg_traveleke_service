import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BookingCancellationRequest } from './entities/booking-cancellation-request.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { PaymentTransaction } from '../payments/entities/payment-transaction.entity';
import { CancellationsService } from './cancellations.service';
import { CancellationsController } from './cancellations.controller';
import { UnpaidOrderCancellationService } from './services/unpaid-order-cancellation.service';
import { PaidBookingCancellationService } from './services/paid-booking-cancellation.service';
import { BookingsModule } from '../bookings/bookings.module';
import { FolioModule } from '../folio/folio.module';
import { InventoryModule } from '../inventory/inventory.module';
import { MailModule } from '../mail/mail.module';
import { OutboxModule } from '../outbox/outbox.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      BookingCancellationRequest,
      Booking,
      PaymentTransaction,
    ]),
    InventoryModule,
    OutboxModule,
    BookingsModule,
    FolioModule,
    MailModule,
  ],
  controllers: [CancellationsController],
  providers: [
    UnpaidOrderCancellationService,
    PaidBookingCancellationService,
    CancellationsService,
  ],
  exports: [
    UnpaidOrderCancellationService,
    PaidBookingCancellationService,
    CancellationsService,
  ],
})
export class CancellationsModule {}
