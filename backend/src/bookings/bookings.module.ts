import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Room } from '../rooms/entities/room.entity';
import { Booking } from './entities/booking.entity';
import { BookingOrderTicket } from './entities/booking-order-ticket.entity';
import { BookingRoom } from './entities/booking-room.entity';
import { BookingStatusLog } from './entities/booking-status-log.entity';
import { HotelStaff } from '../hotel-staff/entities/hotel-staff.entity';
import { BookingPresenceEvent } from '../booking-presence/entities/booking-presence-event.entity';
import { RoomUnit } from '../room-units/entities/room-unit.entity';
import { RoomUnitAllocation } from '../room-units/entities/room-unit-allocation.entity';
import { RoomUnitStaySlot } from '../room-units/entities/room-unit-stay-slot.entity';
import { HousekeepingTask } from '../housekeeping/entities/housekeeping-task.entity';

import { BookingsController } from './bookings.controller';
import { OrdersCheckInController } from './orders-checkin.controller';
import { BookingsService } from './bookings.service';
import { BookingAccessService } from './services/booking-access.service';
import { BookingWritePolicy } from './services/booking-write-policy';
import { OrderBatchCheckInService } from './services/order-batch-checkin.service';
import { RoomAvailabilityService } from './room-availability.service';
import { BookingCoverageModule } from '../booking-coverage/booking-coverage.module';
import { BookingPresenceModule } from '../booking-presence/booking-presence.module';
import { HousekeepingModule } from '../housekeeping/housekeeping.module';
import { PropertySettingsModule } from '../property-settings/property-settings.module';
import { InventoryModule } from '../inventory/inventory.module';
import { PaymentsModule } from '../payments/payments.module';
import { ServicesModule } from '../services/services.module';
import { OutboxModule } from '../outbox/outbox.module';
import { RedisModule } from '../redis/redis.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Booking,
      BookingOrderTicket,
      BookingRoom,
      BookingStatusLog,
      Room,
      HotelStaff,
      BookingPresenceEvent,
      RoomUnit,
      RoomUnitAllocation,
      RoomUnitStaySlot,
      HousekeepingTask,
    ]),
    InventoryModule,
    BookingCoverageModule,
    BookingPresenceModule,
    HousekeepingModule,
    PropertySettingsModule,
    ServicesModule,
    forwardRef(() => PaymentsModule),
    OutboxModule,
    RedisModule,
  ],
  controllers: [BookingsController, OrdersCheckInController],
  providers: [
    BookingsService,
    BookingAccessService,
    BookingWritePolicy,
    RoomAvailabilityService,
    OrderBatchCheckInService,
  ],
  exports: [
    BookingsService,
    BookingAccessService,
    BookingWritePolicy,
    RoomAvailabilityService,
    OrderBatchCheckInService,
  ],
})
export class BookingsModule {}
