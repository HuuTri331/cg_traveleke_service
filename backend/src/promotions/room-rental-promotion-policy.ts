import { BadRequestException } from '@nestjs/common';
import { PromotionDiscountType } from './entities/promotion-campaign.entity';

/** Giảm theo phần trăm: tối đa 70% giá thuê mỗi đêm. */
export const ROOM_RENTAL_MAX_PERCENT = 70;

/** Giảm theo số tiền: tối đa 3/4 giá thuê một đêm của hạng phòng rẻ nhất được áp dụng. */
export const ROOM_RENTAL_MAX_FIXED_NUMERATOR = 3;
export const ROOM_RENTAL_MAX_FIXED_DENOMINATOR = 4;

export interface RoomRentalPriceTarget {
  name: string;
  pricePerNight: number | string;
}

const formatVnd = (value: number) => `${value.toLocaleString('vi-VN')}đ`;

/** Số tiền giảm tối đa mỗi đêm cho một mức giá thuê phòng. */
export function maxFixedDiscountForRoomPrice(pricePerNight: number): number {
  const price = Math.max(0, Number(pricePerNight) || 0);
  return Math.floor(
    (price * ROOM_RENTAL_MAX_FIXED_NUMERATOR) /
      ROOM_RENTAL_MAX_FIXED_DENOMINATOR,
  );
}

export function assertRoomRentalDiscountAllowed(params: {
  discountType: PromotionDiscountType;
  discountValue: number;
  rooms: RoomRentalPriceTarget[];
}): void {
  const { discountType, discountValue, rooms } = params;

  if (
    discountType !== PromotionDiscountType.PERCENT &&
    discountType !== PromotionDiscountType.FIXED_AMOUNT
  ) {
    throw new BadRequestException(
      'Hình thức giảm giá thuê phòng chỉ gồm phần trăm hoặc số tiền cụ thể.',
    );
  }
  if (!Number.isFinite(discountValue) || discountValue <= 0) {
    throw new BadRequestException('Mức giảm giá thuê phòng phải lớn hơn 0.');
  }
  if (rooms.length === 0) {
    throw new BadRequestException(
      'Không tìm thấy giá thuê của hạng phòng được chọn nên chưa thể áp dụng chương trình giảm giá.',
    );
  }

  const lowestRoom = rooms.reduce((lowest, room) =>
    Number(room.pricePerNight || 0) < Number(lowest.pricePerNight || 0)
      ? room
      : lowest,
  );
  const lowestPrice = Number(lowestRoom.pricePerNight || 0);
  if (lowestPrice <= 0) {
    throw new BadRequestException(
      `Hạng phòng "${lowestRoom.name}" chưa có giá thuê nên không thể áp dụng chương trình giảm giá.`,
    );
  }

  if (discountType === PromotionDiscountType.PERCENT) {
    if (discountValue < 1 || discountValue > ROOM_RENTAL_MAX_PERCENT) {
      throw new BadRequestException(
        `Mức giảm phần trăm phải từ 1% đến ${ROOM_RENTAL_MAX_PERCENT}% giá thuê phòng mỗi đêm.`,
      );
    }
    return;
  }

  if (!Number.isInteger(discountValue)) {
    throw new BadRequestException('Số tiền giảm phải là số nguyên (đồng).');
  }
  const maxAmount = maxFixedDiscountForRoomPrice(lowestPrice);
  if (discountValue > maxAmount) {
    throw new BadRequestException(
      `Số tiền giảm (${formatVnd(discountValue)}) không được lớn hơn 3/4 giá thuê của hạng phòng thấp nhất "${lowestRoom.name}" (${formatVnd(lowestPrice)}/đêm), tức tối đa ${formatVnd(maxAmount)}.`,
    );
  }
}

/**
 * Chặn thêm lúc tính tiền: giá phòng có thể đổi sau khi chương trình đã chạy,
 * nên mỗi đêm vẫn không bao giờ giảm quá mức tối đa của chính giá đêm đó.
 */
export function capRoomNightDiscount(
  baseRate: number,
  discountType: PromotionDiscountType,
  rawDiscount: number,
): number {
  if (discountType === PromotionDiscountType.PERCENT) {
    return Math.min(
      rawDiscount,
      Math.round((baseRate * ROOM_RENTAL_MAX_PERCENT) / 100),
    );
  }
  if (discountType === PromotionDiscountType.FIXED_AMOUNT) {
    return Math.min(rawDiscount, maxFixedDiscountForRoomPrice(baseRate));
  }
  return rawDiscount;
}
