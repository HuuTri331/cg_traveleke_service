import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BookingHold } from './entities/booking-hold.entity';
import { BookingHoldItem } from './entities/booking-hold-item.entity';
import { Room } from '../rooms/entities/room.entity';
import { InventoryService } from './inventory.service';
import { MultiLineHoldService } from './multi-line-hold.service';
import { RedisModule } from '../redis/redis.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([BookingHold, BookingHoldItem, Room]),
    RedisModule,
  ],
  providers: [InventoryService, MultiLineHoldService],
  exports: [InventoryService, MultiLineHoldService],
})
export class InventoryModule {}
