import { BadRequestException } from '@nestjs/common';

/**
 * Quy tắc sức chứa dùng chung từ lúc tạo hạng phòng, đặt phòng, check-in tới phụ thu.
 * - Khách từ 9 tuổi: chiếm suất người lớn, ở thêm ngoài hóa đơn thì phải phụ thu.
 * - Trẻ dưới 9 tuổi: ở cùng người lớn, miễn phí, nhưng vẫn là một người trong tổng sức chứa của phòng.
 */
export const CHILD_UNDER_AGE = 9;

export interface RoomCapacitySource {
  maxAdults?: number | string | null;
  maxChildren?: number | string | null;
  /** Bỏ trống ở hạng phòng cũ = người lớn + trẻ em */
  maxGuests?: number | string | null;
}

export interface RoomCapacity {
  maxAdults: number;
  maxGuests: number;
}

const toCount = (value: unknown) => Math.max(0, Math.floor(Number(value) || 0));

export function resolveRoomCapacity(room: RoomCapacitySource): RoomCapacity {
  const maxAdults = toCount(room.maxAdults);
  return {
    maxAdults,
    maxGuests: toCount(room.maxGuests) || maxAdults + toCount(room.maxChildren),
  };
}

/** Tổng số người tối đa không được nhỏ hơn suất người lớn, cũng không lớn hơn người lớn + trẻ em. */
export function assertRoomCapacityConfig(room: RoomCapacitySource): void {
  if (room.maxGuests === undefined || room.maxGuests === null) return;
  const maxGuests = Number(room.maxGuests);
  const maxAdults = toCount(room.maxAdults);
  const highest = maxAdults + toCount(room.maxChildren);
  if (maxGuests < maxAdults || maxGuests > highest) {
    throw new BadRequestException(
      `Tổng số người tối đa của phòng phải từ ${maxAdults} đến ${highest} người (theo số người lớn và trẻ em tối đa).`,
    );
  }
}

/** Lý do phòng không nhận được số khách này, hoặc null khi nhận được. */
export function findRoomOccupancyProblem(
  capacity: RoomCapacity,
  adults: number,
  children: number,
): string | null {
  if (children > 0 && adults < 1) {
    return `trẻ dưới ${CHILD_UNDER_AGE} tuổi phải ở cùng phòng với người lớn`;
  }
  if (adults > capacity.maxAdults) {
    return `chỉ nhận tối đa ${capacity.maxAdults} người lớn (từ ${CHILD_UNDER_AGE} tuổi)`;
  }
  if (adults + children > capacity.maxGuests) {
    return `chỉ chứa tối đa ${capacity.maxGuests} người, tính cả trẻ em`;
  }
  return null;
}

/**
 * Chia khách của một dòng đặt vào từng phòng: người lớn chia đều, trẻ em vào phòng có người lớn còn nhiều chỗ nhất.
 * Trả về null khi không xếp nổi (ví dụ trẻ phải ở phòng không có người lớn).
 */
export function splitGuestsAcrossRooms(
  adults: number,
  children: number,
  roomCount: number,
  capacity: RoomCapacity | null,
): Array<{ adults: number; children: number }> | null {
  const rooms = Array.from({ length: roomCount }, (_, i) => ({
    adults: Math.floor(adults / roomCount) + (i < adults % roomCount ? 1 : 0),
    children: 0,
  }));
  const hasAdult = rooms.filter((r) => r.adults > 0);
  for (let left = children; left > 0; left -= 1) {
    const target = hasAdult.reduce<(typeof rooms)[number] | null>(
      (best, r) => (!best || r.adults + r.children < best.adults + best.children ? r : best),
      null,
    );
    if (!target || (capacity && target.adults + target.children >= capacity.maxGuests)) return null;
    target.children += 1;
  }
  return rooms;
}
