import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FolioModule } from '../folio/folio.module';
import { MailModule } from '../mail/mail.module';
import { PaymentsModule } from '../payments/payments.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { BookingExtraGuestInvoice } from './entities/booking-extra-guest-invoice.entity';
import { BookingExtraGuestPayment } from './entities/booking-extra-guest-payment.entity';
import { ExtraGuestSurchargeController } from './extra-guest-surcharge.controller';
import { ExtraGuestSurchargeSchemaService } from './extra-guest-surcharge-schema.service';
import { ExtraGuestSurchargeService } from './extra-guest-surcharge.service';
import { InStayExtraGuestService } from './in-stay-extra-guest.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([BookingExtraGuestInvoice, BookingExtraGuestPayment]),
    forwardRef(() => PaymentsModule),
    FolioModule,
    MailModule,
    RealtimeModule,
  ],
  controllers: [ExtraGuestSurchargeController],
  providers: [ExtraGuestSurchargeSchemaService, ExtraGuestSurchargeService, InStayExtraGuestService],
  exports: [ExtraGuestSurchargeService],
})
export class ExtraGuestSurchargeModule {}
