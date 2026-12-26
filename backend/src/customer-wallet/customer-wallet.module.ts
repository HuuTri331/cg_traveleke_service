import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BookingWalletUsage } from './booking-wallet-usage.entity';
import { CustomerWalletController } from './customer-wallet.controller';
import { CustomerWalletSchemaService } from './customer-wallet-schema.service';
import { CustomerWalletService } from './customer-wallet.service';

@Module({
  imports: [TypeOrmModule.forFeature([BookingWalletUsage])],
  controllers: [CustomerWalletController],
  providers: [CustomerWalletSchemaService, CustomerWalletService],
  exports: [CustomerWalletService],
})
export class CustomerWalletModule {}
