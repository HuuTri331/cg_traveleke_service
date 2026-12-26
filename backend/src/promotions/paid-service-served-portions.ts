import { PromotionCampaign } from './entities/promotion-campaign.entity';
import { isBeforeCampaignBenefitStart } from './promotion-engine';

/** Một lần khách đã thật sự được phục vụ (không tính phiếu mới đặt, đang chờ làm). */
export interface ServiceServedEvent {
  serviceId: string;
  servedAt: Date;
  quantity: number;
  /**
   * - `FREE_THEN_PAID`: khách gọi suất đã có trên vé, dùng hết suất miễn phí rồi mới tới suất đã mua.
   * - `FREE_ONLY`: chỉ dùng suất miễn phí theo hạng phòng.
   * - `PAID_ONLY`: lễ tân xác nhận phục vụ đúng các suất khách đã trả tiền.
   */
  consumes: 'FREE_THEN_PAID' | 'FREE_ONLY' | 'PAID_ONLY';
  /** Chỉ trừ vào các dòng dịch vụ này; bỏ trống = mọi dòng của cùng dịch vụ. */
  usageKeys?: string[];
}

export interface ServedPaidPortion {
  servedAt: Date;
  quantity: number;
}

interface PrepaidServiceLine {
  usageKey: string;
  serviceId: string;
  paidQuantity: number;
  servedPaidPortions?: ServedPaidPortion[];
}

/**
 * Ghi vào từng dòng dịch vụ đã trả tiền: suất nào đã phục vụ và phục vụ lúc nào.
 * Suất miễn phí luôn được dùng trước, nên suất trả tiền còn lại là nhiều nhất có thể cho khách.
 */
export function assignServedPortions(
  lines: PrepaidServiceLine[],
  freeUnitsByServiceId: Map<string, number>,
  events: ServiceServedEvent[],
): void {
  const freeLeft = new Map(freeUnitsByServiceId);
  const paidLeft = new Map(lines.map((line) => [line.usageKey, line.paidQuantity]));

  const ordered = [...events].sort((a, b) => a.servedAt.getTime() - b.servedAt.getTime());
  for (const event of ordered) {
    let remaining = Math.max(0, Math.floor(event.quantity));

    if (event.consumes !== 'PAID_ONLY') {
      const free = freeLeft.get(event.serviceId) || 0;
      const usedFree = Math.min(free, remaining);
      freeLeft.set(event.serviceId, free - usedFree);
      remaining -= usedFree;
    }
    if (event.consumes === 'FREE_ONLY') continue;

    for (const line of lines) {
      if (remaining <= 0) break;
      if (line.serviceId !== event.serviceId) continue;
      if (event.usageKeys && !event.usageKeys.includes(line.usageKey)) continue;
      const left = paidLeft.get(line.usageKey) || 0;
      const served = Math.min(left, remaining);
      if (served <= 0) continue;
      paidLeft.set(line.usageKey, left - served);
      remaining -= served;
      line.servedPaidPortions = [
        ...(line.servedPaidPortions || []),
        { servedAt: event.servedAt, quantity: served },
      ];
    }
  }
}

/** Số suất trả tiền khách đã dùng xong TRƯỚC khi chương trình bắt đầu: các suất này không được bù. */
export function countPaidPortionsServedBeforeCampaign(
  portions: ServedPaidPortion[] | undefined,
  campaign: PromotionCampaign,
): number {
  return (portions || [])
    .filter((portion) => isBeforeCampaignBenefitStart(portion.servedAt, campaign))
    .reduce((sum, portion) => sum + portion.quantity, 0);
}
