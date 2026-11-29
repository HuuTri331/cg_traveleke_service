export interface PromotionRevalidateEvent {
  hotelId: string;
  reason: string;
  occurredAt: string;
}

const recentRevalidateEvents: PromotionRevalidateEvent[] = [];

export function getRecentPromotionRevalidateEvents(): readonly PromotionRevalidateEvent[] {
  return recentRevalidateEvents;
}

export function clearRecentPromotionRevalidateEvents(): void {
  recentRevalidateEvents.length = 0;
}

/**
 * Gửi tín hiệu bất đồng bộ sang Next.js App Router (`/api/promotions/revalidate`)
 * để thực thi `revalidateTag('promotions')` và `revalidateTag('hotel-promotions-<hotelId>')`
 * ngay khi chương trình giảm giá thay đổi hoặc vừa hết hạn hiệu lực.
 */
export async function notifyNextJsPromotionRevalidate(
  hotelId: string | number,
  reason: string = 'PROMOTION_UPDATED',
): Promise<void> {
  const hid = String(hotelId || '').trim();
  if (!hid) return;

  recentRevalidateEvents.push({
    hotelId: hid,
    reason,
    occurredAt: new Date().toISOString(),
  });
  if (recentRevalidateEvents.length > 100) {
    recentRevalidateEvents.shift();
  }

  if (process.env.NODE_ENV === 'test' && !process.env.ENABLE_TEST_REVALIDATE_HTTP) {
    return;
  }

  const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const secret = process.env.REVALIDATE_SECRET || 'traveleke-internal-revalidate';

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    await fetch(`${frontendUrl}/api/promotions/revalidate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-revalidate-secret': secret,
      },
      body: JSON.stringify({
        hotelId: hid,
        reason,
        tags: ['promotions', `hotel-promotions-${hid}`],
      }),
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
  } catch {
    // Non-blocking best-effort webhook; client checkout also triggers local revalidation on 409 PROMOTION_JUST_ENDED
  }
}
