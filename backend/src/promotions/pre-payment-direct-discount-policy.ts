import {
  PromotionCampaign,
  PromotionCampaignStatus,
} from './entities/promotion-campaign.entity';

function formatLocalHotelDate(
  input: Date | string,
  timeZone = 'Asia/Ho_Chi_Minh',
): string {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    return input.trim();
  }
  const d = new Date(input);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${day}`;
}

export function hasPublishedCampaignExpiredAt(
  campaign: Pick<
    Partial<PromotionCampaign>,
    'stayEndExclusiveDate' | 'bookableEndAt' | 'hotelTimezone'
  >,
  atTime: Date = new Date(),
): boolean {
  if (campaign.bookableEndAt) {
    const be = new Date(campaign.bookableEndAt);
    if (!Number.isNaN(be.getTime()) && atTime.getTime() >= be.getTime()) {
      return true;
    }
  }
  const endExcl = String(campaign.stayEndExclusiveDate || '').trim();
  if (!endExcl) return false;
  const tz = campaign.hotelTimezone || 'Asia/Ho_Chi_Minh';
  const localAt = formatLocalHotelDate(atTime, tz);
  return localAt >= endExcl;
}

/**
 * LUỒNG GIẢM GIÁ TRỰC TIẾP TRƯỚC THANH TOÁN (TÁCH RIÊNG 100% KHỎI LUỒNG XÉT BÙ SAU THANH TOÁN):
 *
 * Một chương trình đã được Quản lý khách sạn tạo & công bố (`status === ACTIVE`) và chưa hết hạn tại `atTime`
 * luôn sẵn sàng để xét giảm giá trực tiếp trên hóa đơn cho khách hàng:
 * (kể cả khi khách đặt trước ngày bắt đầu). Việc đêm nào được giảm do `doesDirectDiscountMatchRoomNight` quyết định:
 * chỉ những đêm khách ở nằm trong đợt mới được giảm, ngày thanh toán không làm phát sinh giảm giá.
 */
export function isPublishedCampaignAvailableForDirectQuote(
  campaign: Pick<
    Partial<PromotionCampaign>,
    'status' | 'stayEndExclusiveDate' | 'bookableEndAt' | 'hotelTimezone'
  >,
  atTime: Date = new Date(),
): boolean {
  if (campaign.status && campaign.status !== PromotionCampaignStatus.ACTIVE) {
    return false;
  }
  return !hasPublishedCampaignExpiredAt(campaign, atTime);
}

type CampaignStayPeriod = Pick<
  Partial<PromotionCampaign>,
  'stayStartDate' | 'stayEndExclusiveDate'
>;

/** Ngày (theo lịch khách sạn) có nằm trong đợt `[stayStartDate, stayEndExclusiveDate)` hay không. */
function isDateInCampaign(campaign: CampaignStayPeriod, date: string): boolean {
  const startDate = String(campaign.stayStartDate || '').trim();
  const endExcl = String(campaign.stayEndExclusiveDate || '').trim();
  return Boolean(startDate && endExcl) && date >= startDate && date < endExcl;
}

/**
 * Giảm giá thuê phòng xét theo TỪNG ĐÊM KHÁCH Ở: đêm nằm trong đợt thì được giảm, đêm ngoài đợt tính giá gốc.
 * Ngày đặt hay ngày thanh toán nằm trong đợt không làm đêm ngoài đợt được giảm.
 */
export function doesDirectDiscountMatchRoomNight(params: {
  campaign: CampaignStayPeriod;
  nightDate: string;
}): boolean {
  return isDateInCampaign(params.campaign, params.nightDate);
}

/**
 * Giảm giá dịch vụ trả phí:
 * - Dịch vụ mua kèm trên hóa đơn đặt phòng chưa có ngày sử dụng cụ thể: kỳ ở phải có ít nhất 1 đêm trong đợt.
 * - Dịch vụ gọi trong kỳ ở: xét theo ngày sử dụng dịch vụ.
 */
export function doesDirectDiscountMatchServiceLine(params: {
  campaign: CampaignStayPeriod;
  usageDate: string;
  stayNights?: string[];
  isPreBookingInvoice?: boolean;
}): boolean {
  const { campaign, usageDate, stayNights, isPreBookingInvoice } = params;
  if (isPreBookingInvoice && stayNights?.length) {
    return stayNights.some((night) => isDateInCampaign(campaign, night));
  }
  return isDateInCampaign(campaign, usageDate);
}
