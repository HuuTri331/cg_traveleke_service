interface Queryable {
  query?: (sql: string, params?: unknown[]) => Promise<unknown>;
}

type Row = Record<string, unknown>;

/** Hai bảng này chỉ được tạo khi có hóa đơn đầu tiên, nên chưa có bảng nghĩa là chưa có phiếu nào. */
async function rowsOf(db: Queryable, sql: string, params: unknown[]): Promise<Row[]> {
  try {
    const rows = await db.query!(sql, params);
    return Array.isArray(rows) ? (rows as Row[]) : [];
  } catch (err) {
    if ((err as { code?: string })?.code === 'ER_NO_SUCH_TABLE') return [];
    throw err;
  }
}

function parseIds(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

/** Phiếu dịch vụ sinh ra từ chính hóa đơn VNPay đã trả của nó. */
export async function findInvoicePaidSlipIds(
  db: Queryable | undefined,
  bookingIds: Array<string | number>,
): Promise<Set<string>> {
  if (typeof db?.query !== 'function' || bookingIds.length === 0) return new Set();
  const rows = await rowsOf(
    db,
    `SELECT service_request_ids_json AS slipIds
     FROM in_stay_service_invoices
     WHERE booking_id IN (${bookingIds.map(() => '?').join(', ')}) AND payment_status = 'PAID'`,
    bookingIds,
  );
  return new Set(rows.flatMap((row) => parseIds(row.slipIds)).map(String));
}

/**
 * Phiếu dịch vụ khách đã trả tiền online: từ hóa đơn VNPay mua thêm, hoặc mua kèm lúc đặt phòng.
 * Mỗi phiếu chỉ được coi là đã trả theo đúng hóa đơn sinh ra nó, không suy từ đơn hay phiếu khác.
 */
export async function findOnlinePaidSlipIds(
  db: Queryable | undefined,
  bookingIds: Array<string | number>,
): Promise<Set<string>> {
  const slipIds = await findInvoicePaidSlipIds(db, bookingIds);
  if (typeof db?.query !== 'function' || bookingIds.length === 0) return slipIds;
  const bundled = await rowsOf(
    db,
    `SELECT service_request_id AS slipId
     FROM prebooked_bundled_service_fulfillments
     WHERE booking_id IN (${bookingIds.map(() => '?').join(', ')}) AND service_request_id IS NOT NULL`,
    bookingIds,
  );
  for (const row of bundled) if (row.slipId) slipIds.add(String(row.slipId));
  return slipIds;
}
