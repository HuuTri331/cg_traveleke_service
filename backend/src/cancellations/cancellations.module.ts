import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BookingCancellationRequest } from './entities/booking-cancellation-request.entity';
import { BookingCancellationRequestTicket } from './entities/booking-cancellation-request-ticket.entity';
import { CancellationSchemaService } from './cancellation-schema.service';
import { PaymentsModule } from '../payments/payments.module';
import { Booking } from '../bookings/entities/booking.entity';
import { PaymentTransaction } from '../payments/entities/payment-transaction.entity';
import { CancellationsService } from './cancellations.service';
import { CancellationsController } from './cancellations.controller';
import { UnpaidOrderCancellationService } from './services/unpaid-order-cancellation.service';
import { PaidBookingCancellationService } from './services/paid-booking-cancellation.service';
import { RoomIncidentRefundService } from './services/room-incident-refund.service';
import { BookingPresenceModule } from '../booking-presence/booking-presence.module';
import { BookingsModule } from '../bookings/bookings.module';
import { FolioModule } from '../folio/folio.module';
import { InventoryModule } from '../inventory/inventory.module';
import { MailModule } from '../mail/mail.module';
import { CustomerWalletModule } from '../customer-wallet/customer-wallet.module';
import { OutboxModule } from '../outbox/outbox.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      BookingCancellationRequest,
      BookingCancellationRequestTicket,
      Booking,
      PaymentTransaction,
    ]),
    InventoryModule,
    OutboxModule,
    BookingsModule,
    BookingPresenceModule,
    FolioModule,
    MailModule,
    PaymentsModule,
    CustomerWalletModule,
  ],
  controllers: [CancellationsController],
  providers: [
    CancellationSchemaService,
    UnpaidOrderCancellationService,
    PaidBookingCancellationService,
    RoomIncidentRefundService,
    CancellationsService,
  ],
  exports: [
    UnpaidOrderCancellationService,
    PaidBookingCancellationService,
    CancellationsService,
  ],
})
export class CancellationsModule {}
