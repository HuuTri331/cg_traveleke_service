import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingRoom } from '../bookings/entities/booking-room.entity';
import { BookingOrderTicket } from '../bookings/entities/booking-order-ticket.entity';
import { Room } from '../rooms/entities/room.entity';
import { ServiceRequest } from '../services/entities/service-request.entity';
import { RoomService } from '../services/entities/room-service.entity';
import { BookingServiceSnapshot } from '../services/entities/booking-service-snapshot.entity';
import { PaymentTransaction } from '../payments/entities/payment-transaction.entity';
import { PaymentsModule } from '../payments/payments.module';
import { OutboxModule } from '../outbox/outbox.module';
import { MailModule } from '../mail/mail.module';
import { FolioModule } from '../folio/folio.module';
import { StaffAvailabilityModule } from '../staff-availability/staff-availability.module';
import { BookingCoverageModule } from '../booking-coverage/booking-coverage.module';
import { PromotionCampaign } from './entities/promotion-campaign.entity';
import { BookingPriceQuote } from './entities/booking-price-quote.entity';
import { BookingBenefitAccount } from './entities/booking-benefit-account.entity';
import { BookingBenefitLedger } from './entities/booking-benefit-ledger.entity';
import { PromotionRefundIntent } from './entities/promotion-refund-intent.entity';
import { BenefitConsentRecord } from './entities/benefit-consent-record.entity';
import { PromotionsService } from './promotions.service';
import { InStayPromotionBalanceCompensationService } from './in-stay-benefit-compensation.service';
import { PostPaymentRewardSettlementService } from './post-payment-reward-settlement.service';
import { InStayServiceOrderInvoiceService } from './in-stay-service-order-invoice.service';
import { InStayVnpayServiceOrderService } from './in-stay-vnpay-service-order.service';
import { InStayVnpayServiceOrderController } from './in-stay-vnpay-service-order.controller';
import { PromotionsController } from './promotions.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      PromotionCampaign,
      BookingPriceQuote,
      BookingBenefitAccount,
      BookingBenefitLedger,
      PromotionRefundIntent,
      BenefitConsentRecord,
      Booking,
      BookingRoom,
      BookingOrderTicket,
      Room,
      ServiceRequest,
      RoomService,
      BookingServiceSnapshot,
      PaymentTransaction,
    ]),
    StaffAvailabilityModule,
    BookingCoverageModule,
    OutboxModule,
    MailModule,
    FolioModule,
    forwardRef(() => PaymentsModule),
  ],
  controllers: [PromotionsController, InStayVnpayServiceOrderController],
  providers: [
    PromotionsService,
    InStayPromotionBalanceCompensationService,
    PostPaymentRewardSettlementService,
    InStayServiceOrderInvoiceService,
    InStayVnpayServiceOrderService,
  ],
  exports: [
    PromotionsService,
    InStayPromotionBalanceCompensationService,
    PostPaymentRewardSettlementService,
    InStayServiceOrderInvoiceService,
    InStayVnpayServiceOrderService,
  ],
})
export class PromotionsModule {}
