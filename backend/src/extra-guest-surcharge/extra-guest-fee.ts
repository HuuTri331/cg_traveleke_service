/**
 * Phí 1 khách vượt = giá thuê của loại phòng rẻ nhất trong đơn × số đêm ÷ 3, làm tròn lên hàng nghìn đồng.
 * `nightsLeft`: khách tới muộn chỉ trả cho những đêm còn lại, không quá số đêm đã đặt.
 */
export const EXTRA_GUEST_FEE_DIVISOR = 3;
const ROUND_UP_TO_VND = 1000;

export interface BookedRoomPrice {
  roomId: string | number;
  quantity: number | string;
  pricePerNight: number | string;
  nights: number | string;
}

export interface ExtraGuestFee {
  baseRoomId: string;
  pricePerNight: number;
  nights: number;
  feePerGuest: number;
}

export function computeExtraGuestFee(
  rooms: BookedRoomPrice[],
  nightsLeft?: number,
): ExtraGuestFee | null {
  const priced = rooms.filter(
    (r) => Number(r.quantity) > 0 && Number(r.pricePerNight) > 0 && Number(r.nights) > 0,
  );
  if (priced.length === 0) return null;
  const base = priced.reduce((min, r) =>
    Number(r.pricePerNight) < Number(min.pricePerNight) ? r : min,
  );
  const pricePerNight = Math.round(Number(base.pricePerNight));
  const bookedNights = Number(base.nights);
  const nights = nightsLeft === undefined ? bookedNights : Math.min(bookedNights, nightsLeft);
  return {
    baseRoomId: String(base.roomId),
    pricePerNight,
    nights,
    feePerGuest:
      Math.ceil((pricePerNight * nights) / EXTRA_GUEST_FEE_DIVISOR / ROUND_UP_TO_VND) *
      ROUND_UP_TO_VND,
  };
}
