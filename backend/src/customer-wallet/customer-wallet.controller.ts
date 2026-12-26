import { Controller, Get, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CustomerWalletService } from './customer-wallet.service';

@Controller('customer-wallet')
@UseGuards(JwtAuthGuard, RolesGuard)
export class CustomerWalletController {
  constructor(private readonly walletService: CustomerWalletService) {}

  @Get('me')
  @Roles('CUSTOMER')
  getMyWallet(@CurrentUser() user: { id: string }) {
    return this.walletService.getSummary(String(user.id));
  }
}
