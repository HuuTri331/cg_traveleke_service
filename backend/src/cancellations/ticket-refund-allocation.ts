/**
 * Phân bổ số tiền khách ĐÃ THANH TOÁN về từng vé, tính bằng đồng nguyên.
 * Bất biến: tổng các phần luôn bằng đúng số tiền đã thu, không thừa không thiếu 1 đồng.
 */
export interface TicketAmountInput {
  id: string;
  allocatedPayableAmount: number | string | null;
}

export interface RefundablePaymentInput {
  id: string;
  amount: number | string;
  refundAmount?: number | string | null;
}

const toVnd = (value: unknown) => Math.max(0, Math.round(Number(value || 0)));

/** Chia `total` theo trọng số, phần lẻ dồn cho các vé có số dư lớn nhất (largest remainder). */
export function splitVndByWeights(total: number, weights: number[]): number[] {
  const target = toVnd(total);
  if (weights.length === 0) return [];
  const safe = weights.map(toVnd);
  const sum = safe.reduce((a, b) => a + b, 0);
  if (sum === target) return safe;
  const base = sum > 0 ? safe : weights.map(() => 1);
  const baseSum = base.reduce((a, b) => a + b, 0);

  // BigInt để nhân số tiền lớn không bị sai số dấu phẩy động
  const parts = base.map((w) => {
    const product = BigInt(target) * BigInt(w);
    return {
      value: Number(product / BigInt(baseSum)),
      remainder: product % BigInt(baseSum),
    };
  });
  let left = target - parts.reduce((a, p) => a + p.value, 0);
  const order = parts
    .map((p, index) => ({ index, remainder: p.remainder }))
    .sort((a, b) =>
      a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
    );
  for (const item of order) {
    if (left <= 0) break;
    parts[item.index].value += 1;
    left -= 1;
  }
  return parts.map((p) => p.value);
}

export interface TicketRefundPlan {
  /** Tất cả vé còn hiệu lực đều bị hủy -> hủy cả hóa đơn. */
  isFullCancellation: boolean;
  totalRefund: number;
  refundByTicketId: Map<string, number>;
  /** Số tiền phải hoàn trên từng giao dịch thanh toán (chỉ gồm phần > 0). */
  refundByPayment: Array<{ paymentId: string; amount: number }>;
}

/**
 * @param allTickets     TẤT CẢ vé của hóa đơn, gồm cả vé đã hủy trước đó, để phần của mỗi vé không đổi theo thời gian
 * @param payments       các giao dịch đã thu tiền của hóa đơn
 * @param reservedByPaymentId tiền đang nằm trong lệnh hoàn chưa xong của từng giao dịch
 */
export function planTicketRefund(params: {
  allTickets: TicketAmountInput[];
  activeTicketIds: string[];
  selectedTicketIds: string[];
  payments: RefundablePaymentInput[];
  reservedByPaymentId?: Map<string, number>;
}): TicketRefundPlan {
  const { allTickets, payments } = params;
  const reserved = params.reservedByPaymentId ?? new Map<string, number>();
  const selected = new Set(params.selectedTicketIds.map(String));

  const paidTotal = payments.reduce((a, p) => a + toVnd(p.amount), 0);
  const capacities = payments.map((p) => ({
    paymentId: String(p.id),
    left: Math.max(
      0,
      toVnd(p.amount) - toVnd(p.refundAmount) - toVnd(reserved.get(String(p.id))),
    ),
  }));
  const remaining = capacities.reduce((a, c) => a + c.left, 0);

  const shares = splitVndByWeights(
    paidTotal,
    allTickets.map((t) => Number(t.allocatedPayableAmount || 0)),
  );
  const selectedTickets = allTickets
    .map((t, i) => ({ id: String(t.id), share: shares[i] }))
    .filter((t) => selected.has(t.id));
  const selectedShare = selectedTickets.reduce((a, t) => a + t.share, 0);

  const isFullCancellation = params.activeTicketIds.every((id) => selected.has(String(id)));
  const totalRefund = isFullCancellation ? remaining : Math.min(selectedShare, remaining);

  const amounts = splitVndByWeights(
    totalRefund,
    selectedTickets.map((t) => t.share),
  );
  const refundByTicketId = new Map(selectedTickets.map((t, i) => [t.id, amounts[i]]));

  const refundByPayment: TicketRefundPlan['refundByPayment'] = [];
  let left = totalRefund;
  for (const cap of capacities) {
    const take = Math.min(left, cap.left);
    if (take <= 0) continue;
    refundByPayment.push({ paymentId: cap.paymentId, amount: take });
    left -= take;
  }

  return { isFullCancellation, totalRefund, refundByTicketId, refundByPayment };
}
