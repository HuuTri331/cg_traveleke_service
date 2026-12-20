import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  BenefitKind,
  ChargeComponentType,
  PromotionCampaignType,
  PromotionDiscountType,
  PromotionTargetScope,
} from '../entities/promotion-campaign.entity';

export class IncludedQuotaItemDto {
  @IsString() @IsNotEmpty() serviceCode!: string;
  @IsString() @IsNotEmpty() serviceName!: string;
  @IsInt() @Min(1) quantity!: number;
}

export class PackageConfigDto {
  @IsOptional()
  @IsIn(['ROOM_RENTAL', 'ROOM_SERVICE'])
  promotionKind?: 'ROOM_RENTAL' | 'ROOM_SERVICE';

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => IncludedQuotaItemDto)
  includedQuotas?: IncludedQuotaItemDto[];

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  roomPriceDiscountPercent?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  allocatedRoomIds?: string[];

  @IsOptional()
  @IsIn(['ALL_ROOMS', 'SELECTED_ROOMS'])
  roomSelectionMode?: 'ALL_ROOMS' | 'SELECTED_ROOMS';

  @IsOptional()
  @IsBoolean()
  applyRoomDiscount?: boolean;

  @IsOptional()
  @IsBoolean()
  applyServiceDiscount?: boolean;

  @IsOptional()
  @IsIn(['NONE', 'ALL_ROOM_SERVICES', 'SELECTED_ROOM_SERVICES'])
  serviceSelectionMode?: 'NONE' | 'ALL_ROOM_SERVICES' | 'SELECTED_ROOM_SERVICES';

  @IsOptional()
  @IsEnum(PromotionDiscountType)
  serviceDiscountType?: PromotionDiscountType;

  @IsOptional()
  @IsNumber()
  @Min(0)
  serviceDiscountValue?: number;
}

export class CreatePromotionCampaignDto {
  @IsString() @IsNotEmpty() hotelId!: string;
  @IsString() @IsNotEmpty() code!: string;
  @IsString() @IsNotEmpty() name!: string;
  @IsString() @IsOptional() description?: string;
  @IsIn(['ROOM_RENTAL', 'ROOM_SERVICE']) @IsOptional() promotionKind?: 'ROOM_RENTAL' | 'ROOM_SERVICE';
  @IsEnum(PromotionCampaignType) @IsOptional() campaignType?: PromotionCampaignType;
  @IsEnum(ChargeComponentType) @IsOptional() chargeComponentType?: ChargeComponentType;
  @IsEnum(PromotionTargetScope) @IsOptional() targetScope?: PromotionTargetScope;
  @IsIn(['ALL_ROOMS', 'SELECTED_ROOMS']) @IsOptional() roomSelectionMode?: 'ALL_ROOMS' | 'SELECTED_ROOMS';
  @IsBoolean() @IsOptional() applyRoomDiscount?: boolean;
  @IsBoolean() @IsOptional() applyServiceDiscount?: boolean;
  @IsIn(['NONE', 'ALL_ROOM_SERVICES', 'SELECTED_ROOM_SERVICES'])
  @IsOptional()
  serviceSelectionMode?: 'NONE' | 'ALL_ROOM_SERVICES' | 'SELECTED_ROOM_SERVICES';
  @IsEnum(PromotionDiscountType) @IsOptional() serviceDiscountType?: PromotionDiscountType;
  @IsNumber() @Min(0) @IsOptional() serviceDiscountValue?: number;
  @IsArray() @IsString({ each: true }) @IsOptional() targetRoomIds?: string[];
  @IsArray() @IsString({ each: true }) @IsOptional() targetServiceIds?: string[];
  @IsString() @IsNotEmpty() stayStartDate!: string;
  @IsString() @IsOptional() stayEndExclusiveDate?: string;
  @IsString() @IsOptional() stayEndDate?: string;
  @IsString() @IsOptional() bookableStartAt?: string;
  @IsString() @IsOptional() bookableEndAt?: string;
  @IsInt() @Min(0) @Max(24) @IsOptional() serviceStartHour?: number;
  @IsInt() @Min(0) @Max(24) @IsOptional() serviceEndHour?: number;
  @IsEnum(PromotionDiscountType) @IsOptional() discountType?: PromotionDiscountType;
  @IsNumber() @Min(0) discountValue!: number;
  @IsNumber() @Min(0) @IsOptional() floorPrice?: number;
  @IsNumber() @Min(0) @IsOptional() maxDiscountPerNight?: number;
  @IsNumber() @Min(0) @IsOptional() maxDiscountPerBooking?: number;
  @IsInt() @Min(1) @IsOptional() minNights?: number;
  @IsInt() @Min(1) @IsOptional() minRooms?: number;
  @IsInt() @Min(1) @IsOptional() minGuests?: number;
  @IsNumber() @Min(0) @IsOptional() minOrderAmount?: number;
  @IsEnum(BenefitKind) @IsOptional() benefitKind?: BenefitKind;
  @IsBoolean() @IsOptional() existingBookingsEligible?: boolean;
  @IsBoolean() @IsOptional() retroactiveMode?: boolean;
  @IsNumber() @Min(0) @IsOptional() budgetTotal?: number;
  @IsInt() @Min(1) @IsOptional() maxRedemptions?: number;
  @IsOptional()
  @ValidateNested()
  @Type(() => PackageConfigDto)
  packageConfig?: PackageConfigDto;
}

export class UpdatePromotionCampaignDto {
  @IsString() @IsOptional() code?: string;
  @IsString() @IsOptional() name?: string;
  @IsString() @IsOptional() description?: string;
  @IsIn(['ROOM_RENTAL', 'ROOM_SERVICE']) @IsOptional() promotionKind?: 'ROOM_RENTAL' | 'ROOM_SERVICE';
  @IsEnum(PromotionCampaignType) @IsOptional() campaignType?: PromotionCampaignType;
  @IsEnum(ChargeComponentType) @IsOptional() chargeComponentType?: ChargeComponentType;
  @IsEnum(PromotionTargetScope) @IsOptional() targetScope?: PromotionTargetScope;
  @IsIn(['ALL_ROOMS', 'SELECTED_ROOMS']) @IsOptional() roomSelectionMode?: 'ALL_ROOMS' | 'SELECTED_ROOMS';
  @IsBoolean() @IsOptional() applyRoomDiscount?: boolean;
  @IsBoolean() @IsOptional() applyServiceDiscount?: boolean;
  @IsIn(['NONE', 'ALL_ROOM_SERVICES', 'SELECTED_ROOM_SERVICES'])
  @IsOptional()
  serviceSelectionMode?: 'NONE' | 'ALL_ROOM_SERVICES' | 'SELECTED_ROOM_SERVICES';
  @IsEnum(PromotionDiscountType) @IsOptional() serviceDiscountType?: PromotionDiscountType;
  @IsNumber() @Min(0) @IsOptional() serviceDiscountValue?: number;
  @IsArray() @IsString({ each: true }) @IsOptional() targetRoomIds?: string[];
  @IsArray() @IsString({ each: true }) @IsOptional() targetServiceIds?: string[];
  @IsString() @IsOptional() stayStartDate?: string;
  @IsString() @IsOptional() stayEndExclusiveDate?: string;
  @IsString() @IsOptional() stayEndDate?: string;
  @IsString() @IsOptional() bookableStartAt?: string | null;
  @IsString() @IsOptional() bookableEndAt?: string | null;
  @IsInt() @Min(0) @Max(24) @IsOptional() serviceStartHour?: number | null;
  @IsInt() @Min(0) @Max(24) @IsOptional() serviceEndHour?: number | null;
  @IsEnum(PromotionDiscountType) @IsOptional() discountType?: PromotionDiscountType;
  @IsNumber() @Min(0) @IsOptional() discountValue?: number;
  @IsNumber() @Min(0) @IsOptional() floorPrice?: number;
  @IsNumber() @Min(0) @IsOptional() maxDiscountPerNight?: number | null;
  @IsNumber() @Min(0) @IsOptional() maxDiscountPerBooking?: number | null;
  @IsInt() @Min(1) @IsOptional() minNights?: number;
  @IsInt() @Min(1) @IsOptional() minRooms?: number;
  @IsInt() @Min(1) @IsOptional() minGuests?: number;
  @IsNumber() @Min(0) @IsOptional() minOrderAmount?: number;
  @IsEnum(BenefitKind) @IsOptional() benefitKind?: BenefitKind;
  @IsBoolean() @IsOptional() existingBookingsEligible?: boolean;
  @IsBoolean() @IsOptional() retroactiveMode?: boolean;
  @IsNumber() @Min(0) @IsOptional() budgetTotal?: number | null;
  @IsInt() @Min(1) @IsOptional() maxRedemptions?: number | null;
  @IsOptional()
  @ValidateNested()
  @Type(() => PackageConfigDto)
  packageConfig?: PackageConfigDto;
}

export class SelectedServiceLineInputDto {
  @IsString()
  @IsNotEmpty()
  serviceId!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  quantity?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(200)
  totalQuantity?: number;

  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(50, { each: true })
  roomQuantities?: number[];
}

export class QuoteRoomLineItemDto {
  @IsOptional()
  @IsString()
  clientItemId?: string;

  @IsString()
  @IsNotEmpty()
  roomId!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  roomCount!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  adultsCount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  childrenCount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  totalGuests?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  guestNames?: string[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SelectedServiceLineInputDto)
  selectedServices?: SelectedServiceLineInputDto[];
}

export class CalculateQuoteDto {
  @ValidateIf((o: CalculateQuoteDto) => !Array.isArray(o.items) || o.items.length === 0)
  @IsString()
  @IsNotEmpty()
  roomId?: string;

  @IsString() @IsOptional() hotelId?: string;
  @IsString() @IsNotEmpty() checkInAt!: string;
  @IsString() @IsNotEmpty() checkOutAt!: string;
  @Type(() => Number) @IsNumber() @Min(1) @IsOptional() roomCount?: number;
  @Type(() => Number) @IsNumber() @Min(1) @IsOptional() totalGuests?: number;
  @Type(() => Number) @IsInt() @Min(1) @IsOptional() adultsCount?: number;
  @Type(() => Number) @IsInt() @Min(0) @IsOptional() childrenCount?: number;
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SelectedServiceLineInputDto)
  selectedServices?: SelectedServiceLineInputDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuoteRoomLineItemDto)
  items?: QuoteRoomLineItemDto[];
}

export class AcceptConsentDto {
  @IsOptional() @IsString() channel?: string;
  @IsOptional() @IsString() termsVersion?: string;
  @IsOptional() @IsString() evidenceRef?: string;
}

export class RedeemBenefitDto {
  @IsString() @IsNotEmpty() bookingId!: string;
  @IsString() @IsNotEmpty() serviceRequestId!: string;
  @IsNumber() @Min(0) @IsOptional() requestedAmount?: number;
  @IsNumber() @Min(0) @IsOptional() requestedQuota?: number;
  @IsString() @IsOptional() serviceId?: string;
  @IsString() @IsNotEmpty() idempotencyKey!: string;
  @IsString() @IsOptional() reason?: string;
}

export class SettleRefundDto {
  @IsOptional() @IsString() idempotencyKey?: string;
  @IsOptional() @IsString() channel?: 'VNPAY_PROVIDER' | 'BANK_TRANSFER_PROOF' | 'CASH_RECEIPT';
  @IsOptional() @IsString() payoutReceiptRef?: string;
  @IsOptional() @IsString() reason?: string;
}

export class ConfirmRefundIntentDto {
  @IsOptional() @IsString() providerRef?: string;
  @IsOptional() @IsString() payoutReceiptRef?: string;
  @IsOptional() @IsString() settlementOutcome?:
    | 'SIMULATED_SUCCEEDED'
    | 'SANDBOX_ACCEPTED'
    | 'SANDBOX_SETTLED'
    | 'MANUAL_TEST_VERIFIED'
    | 'FAILED'
    | 'UNKNOWN_RECONCILE';
}

export class QuoteServiceItemDto {
  @IsNotEmpty() @IsString() serviceId!: string;
  @IsOptional() @IsNumber() @Min(1) quantity?: number;
  @IsOptional() @IsString() usageAt?: string;
}



