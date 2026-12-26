import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PaymentTransaction } from './entities/payment-transaction.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingOrderTicket } from '../bookings/entities/booking-order-ticket.entity';
import { BookingStatusLog } from '../bookings/entities/booking-status-log.entity';
import { BookingRoom } from '../bookings/entities/booking-room.entity';
import { Room } from '../rooms/entities/room.entity';
import { BookingHold } from '../inventory/entities/booking-hold.entity';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';
import { VnpayService } from './vnpay.service';
import { InventoryModule } from '../inventory/inventory.module';
import { OutboxModule } from '../outbox/outbox.module';
import { BookingsModule } from '../bookings/bookings.module';
import { FolioModule } from '../folio/folio.module';
import { MailModule } from '../mail/mail.module';
import { PromotionsModule } from '../promotions/promotions.module';
import { ExtraGuestSurchargeModule } from '../extra-guest-surcharge/extra-guest-surcharge.module';
import { CustomerWalletModule } from '../customer-wallet/customer-wallet.module';
import { RedisModule } from '../redis/redis.module';
import { RealtimeModule } from '../realtime/realtime.module';

import { CheckoutService } from './services/checkout.service';
import { PaymentAttemptService } from './services/payment-attempt.service';
import { PaymentFinalizerService } from './services/payment-finalizer.service';
import { PaymentReconciliationService } from './services/payment-reconciliation.service';
import { RefundService } from './services/refund.service';
import { BookingAbuseGuardService } from './services/booking-abuse-guard.service';
import { MultiRoomInvoiceService } from './services/multi-room-invoice.service';
import { RetryPaymentPricingReconcilerService } from './services/retry-payment-pricing-reconciler.service';
import { RefundOrderService } from './services/refund-order.service';
import { BookingRefundOrder } from './entities/booking-refund-order.entity';
import { PendingRefundReconciliationWorkerService } from './services/pending-refund-reconciliation-worker.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      PaymentTransaction,
      Booking,
      BookingOrderTicket,
      BookingStatusLog,
      BookingRoom,
      Room,
      BookingHold,
      BookingRefundOrder,
    ]),
    InventoryModule,
    OutboxModule,
    FolioModule,
    MailModule,
    forwardRef(() => BookingsModule),
    forwardRef(() => PromotionsModule),
    CustomerWalletModule,
    forwardRef(() => ExtraGuestSurchargeModule),
    RedisModule,
    RealtimeModule,
  ],
  controllers: [PaymentsController],
  providers: [
    PaymentsService,
    VnpayService,
    CheckoutService,
    MultiRoomInvoiceService,
    PaymentAttemptService,
    PaymentFinalizerService,
    PaymentReconciliationService,
    RefundService,
    RefundOrderService,
    BookingAbuseGuardService,
    RetryPaymentPricingReconcilerService,
    PendingRefundReconciliationWorkerService,
  ],
  exports: [
    PaymentsService,
    VnpayService,
    CheckoutService,
    MultiRoomInvoiceService,
    PaymentAttemptService,
    PaymentFinalizerService,
    PaymentReconciliationService,
    RefundService,
    RefundOrderService,
    BookingAbuseGuardService,
    RetryPaymentPricingReconcilerService,
    PendingRefundReconciliationWorkerService,
  ],
})
export class PaymentsModule {}
