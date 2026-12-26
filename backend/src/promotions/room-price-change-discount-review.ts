import { campaignDiscountsRoomRent } from '../rooms/room-price-change-policy';
import {
  PromotionCampaign,
  PromotionCampaignStatus,
  PromotionDiscountType,
} from './entities/promotion-campaign.entity';
import { hasCampaignEnded } from './promotion-engine';
import { maxFixedDiscountForRoomPrice } from './room-rental-promotion-policy';

export interface PricedRoomType {
  id: string | number;
  name: string;
  pricePerNight: number | string;
}

const CLOSED_STATUSES = new Set<string>([
  PromotionCampaignStatus.ENDED,
  PromotionCampaignStatus.EXHAUSTED,
  PromotionCampaignStatus.CANCELLED_BEFORE_START,
  PromotionCampaignStatus.CANCELLED_WITH_REMEDIATION,
  PromotionCampaignStatus.ARCHIVED,
  PromotionCampaignStatus.REJECTED,
]);

const formatVnd = (value: number) => `${value.toLocaleString('vi-VN')}đ`;

/**
 * Giá phòng đổi chỉ làm lệch mức giảm bằng số tiền cố định.
 * Giảm theo phần trăm tự tính theo giá mới nên không bao giờ vượt ngưỡng.
 */
export function isDiscountAffectedByRoomPrice(
  campaign: PromotionCampaign,
  now: Date = new Date(),
): boolean {
  return (
    campaign.discountType === PromotionDiscountType.FIXED_AMOUNT &&
    !CLOSED_STATUSES.has(campaign.status) &&
    !hasCampaignEnded(campaign, now)
  );
}

/**
 * Cảnh báo quản lý khi mức giảm đã vượt 3/4 giá thuê hiện tại của hạng phòng được áp dụng.
 * Còn trong ngưỡng thì trả về null, không cảnh báo.
 */
export function getDiscountReviewWarning(
  campaign: PromotionCampaign,
  rooms: PricedRoomType[],
  now: Date = new Date(),
): string | null {
  if (!isDiscountAffectedByRoomPrice(campaign, now)) return null;
  const pricedRooms = rooms.filter(
    (room) => Number(room.pricePerNight) > 0 && campaignDiscountsRoomRent(campaign, room.id),
  );
  if (pricedRooms.length === 0) return null;

  const lowest = pricedRooms.reduce((a, b) =>
    Number(b.pricePerNight) < Number(a.pricePerNight) ? b : a,
  );
  const discount = Number(campaign.discountValue || 0);
  const maxDiscount = maxFixedDiscountForRoomPrice(Number(lowest.pricePerNight));
  if (discount <= maxDiscount) return null;

  return `Chương trình "${campaign.name || campaign.code}" đang giảm ${formatVnd(discount)}/đêm, vượt mức tối đa ${formatVnd(maxDiscount)} (3/4 giá thuê hạng phòng "${lowest.name}", hiện là ${formatVnd(Number(lowest.pricePerNight))}/đêm). Vui lòng điều chỉnh lại mức giảm.`;
}
