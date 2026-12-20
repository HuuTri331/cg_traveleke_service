import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingPresenceEvent } from './entities/booking-presence-event.entity';
import { CheckInRoomIncident } from './entities/checkin-room-incident.entity';
import {
  EarlyCheckInFeeSettlement,
  HotelEarlyCheckInFeePolicy,
} from './entities/early-checkin-fee-policy.entity';
import { BookingStatusLog } from '../bookings/entities/booking-status-log.entity';
import { HotelStaff } from '../hotel-staff/entities/hotel-staff.entity';
import { BookingPresenceService } from './booking-presence.service';
import { LateArrivalLifecycleService } from './late-arrival-lifecycle.service';
import { EarlyCheckInLifecycleService } from './early-checkin-lifecycle.service';
import { EarlyCheckInFeePolicyService } from './early-checkin-fee-policy.service';
import { CheckInRoomIncidentService } from './checkin-room-incident.service';
import { PresenceSchedulerService } from './presence-scheduler.service';
import { BookingPresenceController } from './booking-presence.controller';
import { StaffAvailabilityModule } from '../staff-availability/staff-availability.module';
import { BookingCoverageModule } from '../booking-coverage/booking-coverage.module';
import { RoomUnitsModule } from '../room-units/room-units.module';
import { FolioModule } from '../folio/folio.module';
import { OutboxModule } from '../outbox/outbox.module';
import { HousekeepingModule } from '../housekeeping/housekeeping.module';
import { InventoryModule } from '../inventory/inventory.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Booking,
      BookingPresenceEvent,
      CheckInRoomIncident,
      HotelEarlyCheckInFeePolicy,
      EarlyCheckInFeeSettlement,
      BookingStatusLog,
      HotelStaff,
    ]),
    StaffAvailabilityModule,
    BookingCoverageModule,
    RoomUnitsModule,
    FolioModule,
    OutboxModule,
    HousekeepingModule,
    InventoryModule,
  ],
  controllers: [BookingPresenceController],
  providers: [
    BookingPresenceService,
    LateArrivalLifecycleService,
    EarlyCheckInFeePolicyService,
    EarlyCheckInLifecycleService,
    CheckInRoomIncidentService,
    PresenceSchedulerService,
  ],
  exports: [
    BookingPresenceService,
    LateArrivalLifecycleService,
    EarlyCheckInFeePolicyService,
    EarlyCheckInLifecycleService,
    CheckInRoomIncidentService,
  ],
})
export class BookingPresenceModule {}
