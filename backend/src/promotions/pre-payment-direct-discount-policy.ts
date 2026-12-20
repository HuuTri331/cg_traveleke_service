import {
  PromotionCampaign,
  PromotionCampaignStatus,
} from './entities/promotion-campaign.entity';

function formatLocalHotelDate(input: Date | string, timeZone = 'Asia/Ho_Chi_Minh'): string {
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
 * - Tình huống 1: Quản lý tạo & công bố ngày 17/12 (ví dụ đợt 19–20/12), khách thanh toán ngày 18/12 và check-in ngày 19/12
 *   -> Chương trình ĐÃ CÔNG BỐ và chưa hết hạn nên được đưa vào tính báo giá giảm ngay cho các đêm trùng đợt.
 * - Tình huống 2: Chương trình chạy từ 18/12 đến hết 20/12, khách thanh toán ngày 19/12 cho kỳ lưu trú 25/12
 *   -> Ngày thanh toán nằm trong phạm vi [18/12, 20/12] nên được giảm giá ngay trên hóa đơn lúc chuẩn bị thanh toán.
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

/**
 * Kiểm tra thời điểm khách đặt vé & chuẩn bị thanh toán (`orderMoment`) có nằm trong phạm vi ngày diễn ra
 * của chương trình giảm giá `[stayStartDate, stayEndExclusiveDate)` (bao gồm cả ngày đầu và ngày cuối theo lịch khách sạn) hay không.
 */
export function isPaymentMomentInsideCampaignWindow(
  campaign: Pick<
    Partial<PromotionCampaign>,
    'stayStartDate' | 'stayEndExclusiveDate' | 'bookableEndAt' | 'hotelTimezone'
  >,
  orderMoment: Date | null | undefined,
): boolean {
  if (!orderMoment || Number.isNaN(orderMoment.getTime())) {
    return false;
  }
  if (hasPublishedCampaignExpiredAt(campaign, orderMoment)) {
    return false;
  }
  const startDate = String(campaign.stayStartDate || '').trim();
  const endExcl = String(campaign.stayEndExclusiveDate || '').trim();
  if (!startDate || !endExcl) {
    return false;
  }
  const tz = campaign.hotelTimezone || 'Asia/Ho_Chi_Minh';
  const paymentLocalDate = formatLocalHotelDate(orderMoment, tz);
  return paymentLocalDate >= startDate && paymentLocalDate < endExcl;
}

/**
 * Quy tắc khớp ngày giảm giá trực tiếp trên hóa đơn cho TỪNG ĐÊM PHÒNG:
 * - Nhánh A (Kỳ ở trùng đợt): `nightDate` thuộc `[stayStartDate, stayEndExclusiveDate)`
 *   (áp dụng ngay cả khi khách thanh toán sớm ngày 18/12 sau khi quản lý đã tạo chương trình ngày 17/12 cho đợt từ 19/12).
 * - Nhánh B (Ngày thanh toán thuộc đợt): `orderMoment` thuộc `[stayStartDate, stayEndExclusiveDate)`
 *   (áp dụng ngay khi chuẩn bị thanh toán ngày 19/12 trong đợt 18–20/12, kể cả khi khách lưu trú vào ngày 25/12).
 * - Nếu thỏa cả A và B thì vẫn chỉ trả về `true` một lần (không bao giờ giảm trùng 2 lần trên cùng 1 đêm).
 * - Nếu cả ngày thanh toán lẫn ngày lưu trú đều nằm ngoài đợt -> trả về `false` (0đ).
 */
export function doesDirectDiscountMatchRoomNight(params: {
  campaign: Pick<
    Partial<PromotionCampaign>,
    'stayStartDate' | 'stayEndExclusiveDate' | 'bookableEndAt' | 'hotelTimezone'
  >;
  nightDate: string;
  orderMoment: Date | null | undefined;
}): boolean {
  const { campaign, nightDate, orderMoment } = params;
  const startDate = String(campaign.stayStartDate || '').trim();
  const endExcl = String(campaign.stayEndExclusiveDate || '').trim();
  if (!startDate || !endExcl) return false;

  const isStayNightInCampaign = nightDate >= startDate && nightDate < endExcl;
  if (isStayNightInCampaign) {
    return true;
  }
  return isPaymentMomentInsideCampaignWindow(campaign, orderMoment);
}

/**
 * Quy tắc khớp ngày giảm giá trực tiếp cho DỊCH VỤ TRẢ PHÍ:
 * - Khi tính trên Hóa đơn đặt phòng trước thanh toán (`isPreBookingInvoice === true`):
 *   Đủ điều kiện nếu NGÀY THANH TOÁN thuộc đợt `[stayStartDate, stayEndExclusiveDate)`
 *   HOẶC KỲ LƯU TRÚ có đêm thuộc đợt `[stayStartDate, stayEndExclusiveDate)`.
 * - Khi tính cho phiếu yêu cầu dịch vụ trực tiếp trong kỳ ở (`isPreBookingInvoice !== true`):
 *   Kiểm tra theo đúng ngày và khung giờ sử dụng dịch vụ `[serviceStartHour, serviceEndHour)`.
 */
export function doesDirectDiscountMatchServiceLine(params: {
  campaign: Pick<
    Partial<PromotionCampaign>,
    | 'stayStartDate'
    | 'stayEndExclusiveDate'
    | 'bookableEndAt'
    | 'hotelTimezone'
    | 'serviceStartHour'
    | 'serviceEndHour'
  >;
  usageDate: string;
  usageDecimalHour: number;
  orderMoment: Date | null | undefined;
  stayNights?: string[];
  isPreBookingInvoice?: boolean;
}): boolean {
  const {
    campaign,
    usageDate,
    usageDecimalHour,
    orderMoment,
    stayNights,
    isPreBookingInvoice,
  } = params;
  const startDate = String(campaign.stayStartDate || '').trim();
  const endExcl = String(campaign.stayEndExclusiveDate || '').trim();
  if (!startDate || !endExcl) return false;

  if (isPreBookingInvoice) {
    const hasOverlappingStayNight =
      Array.isArray(stayNights) && stayNights.length > 0
        ? stayNights.some((nd) => nd >= startDate && nd < endExcl)
        : usageDate >= startDate && usageDate < endExcl;
    if (hasOverlappingStayNight) {
      return true;
    }
    return isPaymentMomentInsideCampaignWindow(campaign, orderMoment);
  }

  const startH = campaign.serviceStartHour ?? 0;
  const endH = campaign.serviceEndHour ?? 24;
  if (usageDate >= startDate && usageDate < endExcl) {
    if (usageDecimalHour >= startH && usageDecimalHour < endH) {
      return true;
    }
  }

  // Khi khách đặt mua & tạo hóa đơn thanh toán dịch vụ ngay tại thời điểm chương trình giảm giá đang diễn ra (`orderMoment`),
  // hóa đơn được giảm ngay tại thời điểm tạo đơn theo đúng chính sách Quản lý đã thiết lập
  if (orderMoment && !Number.isNaN(orderMoment.getTime()) && isPaymentMomentInsideCampaignWindow(campaign, orderMoment)) {
    const tz = campaign.hotelTimezone || 'Asia/Ho_Chi_Minh';
    const hourParts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(orderMoment);
    const oh = parseInt(hourParts.find((p) => p.type === 'hour')?.value || '0', 10);
    const om = parseInt(hourParts.find((p) => p.type === 'minute')?.value || '0', 10);
    const orderDecimalHour = oh + om / 60;
    return orderDecimalHour >= startH && orderDecimalHour < endH;
  }

  return false;
}
