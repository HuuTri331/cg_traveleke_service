import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PromotionsService } from './promotions.service';
import { InStayPromotionBalanceCompensationService } from './in-stay-benefit-compensation.service';
import { PostPaymentRewardSettlementService } from './post-payment-reward-settlement.service';
import { InStayServiceOrderInvoiceService } from './in-stay-service-order-invoice.service';
import type {
  CreateInStayServiceInvoiceInput,
  InStayServiceInvoicePreviewInput,
} from './in-stay-service-order-invoice.service';
import {
  AcceptConsentDto,
  CalculateQuoteDto,
  ConfirmRefundIntentDto,
  CreatePromotionCampaignDto,
  QuoteServiceItemDto,
  RedeemBenefitDto,
  SettleRefundDto,
  UpdatePromotionCampaignDto,
} from './dto/promotions.dto';

@Controller(['promotions', 'pricing-promotions'])
@UseGuards(JwtAuthGuard, RolesGuard)
export class PromotionsController {
  constructor(
    private readonly promotionsService: PromotionsService,
    @Optional()
    private readonly inStayCompensationService?: InStayPromotionBalanceCompensationService,
    @Optional()
    private readonly postPaymentRewardService?: PostPaymentRewardSettlementService,
    @Optional()
    private readonly inStayServiceInvoiceService?: InStayServiceOrderInvoiceService,
  ) {}

  @Get('customer/my-balance')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async getCustomerPromotionBalance(
    @CurrentUser() user: { id: string; role: string },
    @Query('userId') targetUserId?: string,
  ) {
    const effectiveUserId =
      targetUserId && user.role === 'ADMIN' ? String(targetUserId) : String(user.id);
    if (!this.inStayCompensationService) {
      return {
        userId: effectiveUserId,
        currency: 'VND',
        totalAvailableBalance: 0,
        totalInStayCompensatedGranted: 0,
        totalInStayCompensatedAvailable: 0,
        totalRedeemedAmount: 0,
        totalRefundedAmount: 0,
        activeAccountsCount: 0,
        accounts: [],
      };
    }
    return await this.inStayCompensationService.getCustomerPromotionBalance(
      effectiveUserId,
    );
  }

  @Post('booking/:bookingId/compensate-in-stay')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async compensateInStayBooking(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    if (!this.inStayCompensationService) {
      const granted = await this.promotionsService.evaluateExistingBookingBenefits(
        bookingId,
        user,
      );
      return {
        bookingId,
        eligible: true,
        totalCompensatedAmount: granted.reduce(
          (s, a) => s + Number(a.grantedAmount || 0),
          0,
        ),
        grantedAccounts: granted,
        items: [],
      };
    }
    return await this.inStayCompensationService.compensateInStayBooking(bookingId, user);
  }

  @Post('hotels/:hotelId/compensate-in-stay')
  @Roles('ADMIN', 'EMPLOYEE')
  async compensateInStayHotelBookings(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    if (!this.inStayCompensationService) {
      return await this.promotionsService.evaluateExistingBookingsForHotel(hotelId, user);
    }
    return await this.inStayCompensationService.compensateInStayBookingsForHotel(
      hotelId,
      user,
    );
  }

  @Get('booking/:bookingId/post-payment-support')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async getBookingPostPaymentSupportPreview(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    if (!this.inStayCompensationService) {
      throw new ForbiddenException('Dịch vụ tính bù ưu đãi hậu thanh toán chưa được khởi tạo.');
    }
    return await this.inStayCompensationService.previewPostPaymentSupportForBooking(
      bookingId,
      user,
    );
  }

  @Get('campaigns/:id/post-payment-support')
  @Roles('ADMIN', 'EMPLOYEE')
  async getCampaignPostPaymentSupportPreview(
    @Param('id') campaignId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    if (!this.inStayCompensationService) {
      throw new ForbiddenException('Dịch vụ tính bù ưu đãi hậu thanh toán chưa được khởi tạo.');
    }
    return await this.inStayCompensationService.previewPostPaymentSupportForCampaign(
      campaignId,
      user,
    );
  }

  @Get('post-payment-rewards/candidates')
  @Roles('ADMIN', 'EMPLOYEE')
  async listPostPaymentRewardCandidates(
    @CurrentUser() user: { id: string; role: string },
    @Query('hotelId') hotelId?: string,
  ) {
    if (!this.postPaymentRewardService) {
      throw new ForbiddenException('Dịch vụ xét bù trừ phần thưởng khuyến mãi chưa được khởi tạo.');
    }
    return await this.postPaymentRewardService.listEligiblePostPaymentRewardBookings(
      user,
      hotelId,
    );
  }

  @Get('hotels/:hotelId/post-payment-rewards')
  @Roles('ADMIN', 'EMPLOYEE')
  async listHotelPostPaymentRewardCandidates(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    if (!this.postPaymentRewardService) {
      throw new ForbiddenException('Dịch vụ xét bù trừ phần thưởng khuyến mãi chưa được khởi tạo.');
    }
    return await this.postPaymentRewardService.listEligiblePostPaymentRewardBookings(
      user,
      hotelId,
    );
  }

  @Get('booking/:bookingId/post-payment-reward')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async inspectBookingPostPaymentReward(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    if (!this.postPaymentRewardService) {
      throw new ForbiddenException('Dịch vụ xét bù trừ phần thưởng khuyến mãi chưa được khởi tạo.');
    }
    return await this.postPaymentRewardService.inspectBookingPostPaymentReward(
      bookingId,
      user,
    );
  }

  @Post('booking/:bookingId/settle-post-payment-reward')
  @Roles('ADMIN', 'EMPLOYEE')
  async settleBookingPostPaymentReward(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
    @Body('note') note?: string,
  ) {
    if (!this.postPaymentRewardService) {
      throw new ForbiddenException('Dịch vụ xét bù trừ phần thưởng khuyến mãi chưa được khởi tạo.');
    }
    return await this.postPaymentRewardService.settleBookingPostPaymentReward(
      bookingId,
      user,
      note,
    );
  }

  @Post('hotels/:hotelId/settle-post-payment-rewards')
  @Roles('ADMIN', 'EMPLOYEE')
  async settleHotelPostPaymentRewards(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    if (!this.postPaymentRewardService) {
      throw new ForbiddenException('Dịch vụ xét bù trừ phần thưởng khuyến mãi chưa được khởi tạo.');
    }
    return await this.postPaymentRewardService.settleHotelPostPaymentRewards(
      hotelId,
      user,
    );
  }

  @Get('booking/:bookingId/in-stay-service-catalog')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async getInStayPurchasableServices(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    if (!this.inStayServiceInvoiceService) {
      throw new ForbiddenException('Dịch vụ mua thêm dịch vụ lưu trú chưa được khởi tạo.');
    }
    return await this.inStayServiceInvoiceService.getAvailableServicesForInStayOrder(
      bookingId,
      user,
    );
  }

  @Post('booking/:bookingId/in-stay-service-invoices/preview')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async previewInStayServiceInvoice(
    @Param('bookingId') bookingId: string,
    @Body() body: InStayServiceInvoicePreviewInput,
    @CurrentUser() user: { id: string; role: string },
  ) {
    if (!this.inStayServiceInvoiceService) {
      throw new ForbiddenException('Dịch vụ mua thêm dịch vụ lưu trú chưa được khởi tạo.');
    }
    return await this.inStayServiceInvoiceService.previewInStayServiceInvoice(
      bookingId,
      body,
      user,
    );
  }

  @Post('booking/:bookingId/in-stay-service-invoices')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async createAndPayInStayServiceInvoice(
    @Param('bookingId') bookingId: string,
    @Body() body: CreateInStayServiceInvoiceInput,
    @CurrentUser() user: { id: string; role: string },
  ) {
    if (!this.inStayServiceInvoiceService) {
      throw new ForbiddenException('Dịch vụ mua thêm dịch vụ lưu trú chưa được khởi tạo.');
    }
    return await this.inStayServiceInvoiceService.createAndPayInStayServiceInvoice(
      bookingId,
      body,
      user,
    );
  }

  @Get('hotels/:hotelId/active')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async getPublicActive(@Param('hotelId') hotelId: string) {
    return await this.promotionsService.getPublicActiveCampaigns(hotelId);
  }

  @Get(['hotels/:hotelId/eligibility-catalog', 'hotel/:hotelId/eligibility-catalog'])
  @Roles('ADMIN', 'EMPLOYEE')
  async getHotelPromotionCatalog(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.getHotelPromotionCatalog(hotelId, user);
  }

  @Post(['hotels/:hotelId/campaigns', 'hotels/:hotelId/promotions'])
  @Roles('ADMIN', 'EMPLOYEE')
  async createHotelCampaign(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: { id: string; role: string },
    @Body() dto: CreatePromotionCampaignDto,
  ) {
    if (dto.hotelId && String(dto.hotelId) !== String(hotelId)) {
      throw new ForbiddenException('hotelId trong body không khớp với khách sạn trên đường dẫn.');
    }
    dto.hotelId = hotelId;
    return await this.promotionsService.createCampaign(user, dto);
  }

  @Patch(['hotels/:hotelId/campaigns/:id', 'hotels/:hotelId/promotions/:id'])
  @Roles('ADMIN', 'EMPLOYEE')
  async updateHotelCampaign(
    @Param('hotelId') hotelId: string,
    @Param('id') id: string,
    @CurrentUser() user: { id: string; role: string },
    @Body() dto: UpdatePromotionCampaignDto,
  ) {
    return await this.promotionsService.updateCampaign(user, id, dto, hotelId);
  }

  @Patch('campaigns/:id')
  @Roles('ADMIN', 'EMPLOYEE')
  async updateCampaign(
    @Param('id') id: string,
    @CurrentUser() user: { id: string; role: string },
    @Body() dto: UpdatePromotionCampaignDto,
  ) {
    return await this.promotionsService.updateCampaign(user, id, dto);
  }

  @Get(['hotels/:hotelId/campaigns', 'hotels/:hotelId/promotions'])
  @Roles('ADMIN', 'EMPLOYEE')
  async listHotelCampaigns(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.getHotelCampaigns(hotelId, user);
  }

  @Post('campaigns/:id/preview')
  @Roles('ADMIN', 'EMPLOYEE')
  async previewCampaign(
    @Param('id') id: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.previewCampaign(user, id);
  }

  @Post('campaigns/:id/publish')
  @Roles('ADMIN', 'EMPLOYEE')
  async publishCampaign(
    @Param('id') id: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.approveAndActivateCampaign(user, id);
  }

  @Get('quotes/:quoteId')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async getQuote(
    @Param('quoteId') quoteId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.getQuoteById(quoteId, user);
  }

  @Get('bookings/:bookingId/benefits')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async getBookingBenefits(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.getBookingBenefitsAndFolio(bookingId, user);
  }

  @Get('bookings/:bookingId/folio')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async getBookingFolioPlural(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.getBookingBenefitsAndFolio(bookingId, user);
  }

  @Get('hotels/:hotelId/reconciliation')
  @Roles('ADMIN', 'EMPLOYEE')
  async getReconciliation(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.getHotelReconciliationReport(user, hotelId);
  }

  @Post('campaigns')
  @Roles('ADMIN', 'EMPLOYEE')
  async createCampaign(
    @CurrentUser() user: { id: string; role: string },
    @Body() dto: CreatePromotionCampaignDto,
  ) {
    return await this.promotionsService.createCampaign(user, dto);
  }

  @Post('campaigns/:id/activate')
  @Roles('ADMIN', 'EMPLOYEE')
  async activateCampaign(
    @Param('id') id: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.approveAndActivateCampaign(user, id);
  }

  @Post('campaigns/:id/pause')
  @Roles('ADMIN', 'EMPLOYEE')
  async pauseCampaign(
    @Param('id') id: string,
    @CurrentUser() user: { id: string; role: string },
    @Body('reason') reason?: string,
  ) {
    return await this.promotionsService.pauseCampaign(user, id, reason);
  }

  // PP-P0-05 / PIT-06: Restrict internal campaign list to ADMIN / hotel EMPLOYEE (never CUSTOMER)
  @Get('hotel/:hotelId/campaigns')
  @Roles('ADMIN', 'EMPLOYEE')
  async getHotelCampaigns(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.getHotelCampaigns(hotelId, user);
  }

  @Post('quotes')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async calculateQuote(
    @Body() dto: CalculateQuoteDto,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.calculateAndSaveQuote(dto, user);
  }

  @Post('service-quotes')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async calculateServiceQuote(
    @Body() dto: QuoteServiceItemDto,
    @CurrentUser() user?: { id: string; role: string },
  ) {
    return await this.promotionsService.quoteServiceItem(dto, user);
  }

  @Post('booking/:bookingId/evaluate-benefits')
  @Roles('ADMIN', 'EMPLOYEE')
  async evaluateBookingBenefits(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.evaluateExistingBookingBenefits(bookingId, user);
  }

  @Post('hotel/:hotelId/evaluate-benefits-batch')
  @Roles('ADMIN', 'EMPLOYEE')
  async evaluateHotelBenefitsBatch(
    @Param('hotelId') hotelId: string,
    @CurrentUser() user: { id: string; role: string },
    @Query('batchSize') batchSize?: string,
    @Query('afterBookingId') afterBookingId?: string,
  ) {
    return await this.promotionsService.evaluateExistingBookingsForHotel(
      hotelId,
      user,
      batchSize ? Number(batchSize) : 50,
      afterBookingId || '0',
    );
  }

  @Get('booking/:bookingId/folio')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async getBookingFolio(
    @Param('bookingId') bookingId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.getBookingBenefitsAndFolio(bookingId, user);
  }

  @Post('booking/:bookingId/accounts/:accountId/accept-credit')
  @Roles('ADMIN', 'EMPLOYEE', 'CUSTOMER')
  async acceptRoomAdjustmentAsCredit(
    @Param('bookingId') bookingId: string,
    @Param('accountId') accountId: string,
    @CurrentUser() user: { id: string; role: string },
    @Body() dto?: AcceptConsentDto,
  ) {
    return await this.promotionsService.acceptRoomAdjustmentAsCredit(bookingId, accountId, user, dto);
  }

  @Post('redeem')
  @Roles('ADMIN', 'EMPLOYEE')
  async redeemBenefit(
    @Body() dto: RedeemBenefitDto,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return await this.promotionsService.redeemBenefitForService(user, dto);
  }

  @Post('booking/:bookingId/service/:serviceRequestId/reverse')
  @Roles('ADMIN', 'EMPLOYEE')
  async reverseRedemption(
    @Param('bookingId') bookingId: string,
    @Param('serviceRequestId') serviceRequestId: string,
    @CurrentUser() user: { id: string; role: string },
    @Body('reason') reason?: string,
  ) {
    return await this.promotionsService.reverseServiceRedemption(user, bookingId, serviceRequestId, reason);
  }

  @Post('booking/:bookingId/accounts/:accountId/settle-refund')
  @Roles('ADMIN', 'EMPLOYEE')
  async settleRefund(
    @Param('bookingId') bookingId: string,
    @Param('accountId') accountId: string,
    @CurrentUser() user: { id: string; role: string },
    @Body() body?: SettleRefundDto,
  ) {
    return await this.promotionsService.settleRemainingRefundAtCheckout(
      user,
      bookingId,
      accountId,
      body?.idempotencyKey || `settle_${bookingId}_${accountId}`,
      body?.reason,
      body,
    );
  }

  @Post('refund-intents/:intentId/confirm')
  @Roles('ADMIN', 'EMPLOYEE')
  async confirmRefundIntent(
    @Param('intentId') intentId: string,
    @CurrentUser() user: { id: string; role: string },
    @Body() body: ConfirmRefundIntentDto,
  ) {
    return await this.promotionsService.confirmRefundIntentSettlement(user, intentId, {
      providerRef: body?.providerRef,
      payoutReceiptRef: body?.payoutReceiptRef,
      settlementOutcome: body?.settlementOutcome,
    });
  }
}
