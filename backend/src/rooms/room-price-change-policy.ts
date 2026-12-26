import { ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import {
  PromotionCampaign,
  PromotionCampaignStatus,
} from '../promotions/entities/promotion-campaign.entity';
import {
  affectsRoomCharge,
  hasCampaignEnded,
  hasCampaignStarted,
} from '../promotions/promotion-engine';

/**
 * Giá thuê của một hạng phòng chỉ được sửa khi:
 * 1. Không còn hoá đơn nào đang lưu trú có hạng phòng này.
 * 2. Không có chương trình giảm giá thuê phòng nào đang chạy trên hạng phòng này.
 * Chương trình chưa bắt đầu hoặc đang tạm dừng thì không khoá giá, chỉ cảnh báo quản lý xem lại mức giảm
 * nếu giá mới làm mức giảm vượt ngưỡng (promotions/room-price-change-discount-review.ts).
 * Đơn đã đặt luôn giữ giá cũ (booking_rooms.price_per_night) nên không cần chặn thêm vì đơn chưa tới ngày ở.
 */
export interface RoomPriceEditLock {
  locked: boolean;
  message: string | null;
}

type PricedRoom = { id: string | number; hotelId: string | number; name: string };

/** Chương trình có giảm tiền thuê của hạng phòng này không (chương trình giảm giá dịch vụ thì không). */
export function campaignDiscountsRoomRent(
  campaign: PromotionCampaign,
  roomId: string | number,
): boolean {
  if (!affectsRoomCharge(campaign)) return false;
  if (
    campaign.targetScope === 'ALL_ROOMS' ||
    campaign.packageConfig?.roomSelectionMode === 'ALL_ROOMS'
  ) {
    return true;
  }
  return (
    Array.isArray(campaign.targetRoomIds) &&
    campaign.targetRoomIds.map(String).includes(String(roomId))
  );
}

/** Mã các hoá đơn khách đang ở có hạng phòng này; vé đã huỷ hoặc đã trả phòng thì không tính. */
async function findStayingBookingCodes(
  manager: EntityManager,
  room: PricedRoom,
): Promise<string[]> {
  const rows: Array<{ bookingCode: string }> = await manager.query(
    `SELECT b.booking_code AS bookingCode
     FROM bookings b
     WHERE b.hotel_id = ?
       AND b.status = 'CHECKED_IN'
       AND (
         EXISTS (
           SELECT 1 FROM booking_order_tickets t
           WHERE t.booking_id = b.id
             AND t.room_type_id = ?
             AND t.ticket_status NOT IN ('CANCELLED', 'CHECKED_OUT')
         )
         -- Đơn cũ tạo trước khi có mã vé từng phòng
         OR (
           EXISTS (SELECT 1 FROM booking_rooms br WHERE br.booking_id = b.id AND br.room_id = ?)
           AND NOT EXISTS (SELECT 1 FROM booking_order_tickets t2 WHERE t2.booking_id = b.id)
         )
         -- Khách đặt hạng khác nhưng đang được đổi sang ở hạng phòng này
         OR EXISTS (
           SELECT 1 FROM room_unit_allocations ra
           WHERE ra.booking_id = b.id AND ra.room_type_id = ? AND ra.status = 'CHECKED_IN'
         )
       )
     ORDER BY b.check_out_at ASC, b.id ASC`,
    [room.hotelId, room.id, room.id, room.id],
  );
  return rows.map((row) => String(row.bookingCode));
}

export async function getRoomPriceEditLock(
  manager: EntityManager,
  room: PricedRoom,
  now: Date = new Date(),
): Promise<RoomPriceEditLock> {
  const [stayingCodes, campaigns] = await Promise.all([
    findStayingBookingCodes(manager, room),
    manager.getRepository(PromotionCampaign).find({ where: { hotelId: String(room.hotelId) } }),
  ]);
  const running = campaigns.filter(
    (c) =>
      c.status === PromotionCampaignStatus.ACTIVE &&
      hasCampaignStarted(c, now) &&
      !hasCampaignEnded(c, now) &&
      campaignDiscountsRoomRent(c, room.id),
  );

  const reasons: string[] = [];
  if (stayingCodes.length > 0) {
    const shown = stayingCodes.slice(0, 3).join(', ');
    reasons.push(
      `đang có ${stayingCodes.length} hoá đơn khách lưu trú (${shown}${stayingCodes.length > 3 ? ', …' : ''})`,
    );
  }
  if (running.length > 0) {
    reasons.push(
      `chương trình giảm giá ${running.map((c) => `"${c.name || c.code}"`).join(', ')} đang chạy`,
    );
  }
  if (reasons.length === 0) return { locked: false, message: null };
  return {
    locked: true,
    message: `Chưa thể sửa giá thuê hạng phòng "${room.name}" vì ${reasons.join(' và ')}. Chỉ đổi được giá khi khách đã trả phòng hết và không còn chương trình giảm giá nào đang chạy.`,
  };
}

export async function assertRoomPriceCanChange(
  manager: EntityManager,
  room: PricedRoom,
  now: Date = new Date(),
): Promise<void> {
  const lock = await getRoomPriceEditLock(manager, room, now);
  if (lock.locked) throw new ConflictException(lock.message);
}
