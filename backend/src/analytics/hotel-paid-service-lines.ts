import { DataSource } from 'typeorm';

/**
 * Các dòng mua dịch vụ trả phí và khoản bù sau thanh toán, dùng chung cho biểu đồ dịch vụ trả phí
 * và biểu đồ chương trình giảm giá để hai biểu đồ luôn cùng một con số.
 */

/** Đơn đặt phòng (bí danh `b`) đã thanh toán, chưa hủy và chưa hoàn hết tiền. */
export const PAID_BOOKING_SQL = `b.status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CLOSED_NO_SHOW')
       AND EXISTS (
         SELECT 1 FROM payment_transactions pt
         WHERE pt.booking_id = b.id
           AND pt.status IN ('PAID', 'PAID_REQUIRES_REVIEW')
           AND NOT (COALESCE(pt.refund_amount, 0) > 0 AND pt.refund_amount >= pt.amount)
       )`;

export type PaidServiceCatalog = Map<
  string,
  { serviceId: string; name: string; unit: string; basePrice: number }
>;

/** Một lần khách mua hoặc được tặng một dịch vụ trả phí trong tháng. */
export interface ServiceUsageLine {
  serviceId: string;
  serviceName: string;
  unit: string | null;
  unitPrice: number;
  source: 'PRE_BOOKED' | 'IN_STAY';
  paidUnits: number;
  freeUnits: number;
  discountVnd: number;
  paidVnd: number;
  /** Chương trình đã giảm giá dòng này */
  campaignId: string | null;
  bookingId: string;
  purchasedAt: Date;
  orderKey: string;
}

export type Row = Record<string, unknown>;

export const units = (value: unknown) => Math.max(0, Math.floor(Number(value || 0)));
export const money = (value: unknown) => Math.max(0, Math.round(Number(value || 0)));

export function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    try {
      return JSON.parse(trimmed) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

export function cleanServiceDisplayName(rawName: string): string {
  const s = String(rawName || '').trim();
  if (!s) return 'Dịch vụ trả phí';
  return s.replace(/\s*\([^()]+\)\s*$/, '').trim() || s;
}

export async function loadHotelPaidServiceCatalog(
  db: DataSource,
  hotelId: string,
): Promise<PaidServiceCatalog> {
  const catalog: PaidServiceCatalog = new Map();

  // 1. Các dịch vụ trả phí gắn vào các hạng phòng của khách sạn qua room_service_assignments
  const assignedRows = (await db.query(
    `SELECT DISTINCT
       rs.id AS serviceId,
       rs.name AS name,
       COALESCE(rs.unit, 'suất') AS unit,
       COALESCE(rsa.custom_price, rs.base_price, 0) AS effectivePrice,
       COALESCE(rs.is_complimentary, 0) AS svcComplimentary,
       COALESCE(rs.is_global_complimentary, 0) AS globalComplimentary,
       COALESCE(rsa.is_complimentary, 0) AS assignComplimentary,
       rsa.offer_mode AS offerMode
     FROM room_service_assignments rsa
     INNER JOIN rooms r ON r.id = rsa.room_id AND r.hotel_id = ? AND r.deleted_at IS NULL
     INNER JOIN room_services rs ON rs.id = rsa.service_id
     WHERE COALESCE(rs.is_global_complimentary, 0) = 0
       AND COALESCE(rsa.custom_price, rs.base_price, 0) > 0`,
    [hotelId],
  )) as Row[];

  for (const row of assignedRows) {
    const offerMode = row.offerMode ? String(row.offerMode).toUpperCase() : '';
    if (offerMode === 'NOT_OFFERED' || offerMode === 'GLOBAL_INCLUDED') continue;
    if (offerMode === 'INCLUDED_ALL' && Boolean(Number(row.svcComplimentary))) continue;
    if (
      Boolean(Number(row.assignComplimentary)) &&
      Boolean(Number(row.svcComplimentary)) &&
      offerMode !== 'PAID_ADDON' &&
      offerMode !== 'INCLUDED_QUOTA'
    ) {
      continue;
    }
    const sid = String(row.serviceId);
    if (!catalog.has(sid)) {
      catalog.set(sid, {
        serviceId: sid,
        name: String(row.name || `Dịch vụ #${sid}`),
        unit: String(row.unit || 'suất'),
        basePrice: Math.round(Number(row.effectivePrice || 0)),
      });
    }
  }

  // 2. Các dịch vụ trả phí khai báo trực tiếp thuộc khách sạn trong bảng room_services
  const hotelSvcRows = (await db.query(
    `SELECT
       rs.id AS serviceId,
       rs.name AS name,
       COALESCE(rs.unit, 'suất') AS unit,
       COALESCE(rs.base_price, 0) AS basePrice,
       COALESCE(rs.is_complimentary, 0) AS isComplimentary,
       COALESCE(rs.is_global_complimentary, 0) AS isGlobalComplimentary
     FROM room_services rs
     WHERE rs.hotel_id = ?
       AND COALESCE(rs.is_complimentary, 0) = 0
       AND COALESCE(rs.is_global_complimentary, 0) = 0
       AND COALESCE(rs.base_price, 0) > 0
     ORDER BY rs.id ASC`,
    [hotelId],
  )) as Row[];

  for (const row of hotelSvcRows) {
    const sid = String(row.serviceId);
    if (!catalog.has(sid)) {
      catalog.set(sid, {
        serviceId: sid,
        name: String(row.name || `Dịch vụ #${sid}`),
        unit: String(row.unit || 'suất'),
        basePrice: Math.round(Number(row.basePrice || 0)),
      });
    }
  }

  return catalog;
}

/** Bảng do service khác tạo khi chạy lần đầu nên có thể chưa có; mọi lỗi SQL khác đều được báo ra. */
export async function queryOptionalTable(
  db: DataSource,
  sql: string,
  params: unknown[],
): Promise<Row[]> {
  try {
    return await db.query(sql, params);
  } catch (err) {
    if ((err as { code?: string })?.code === 'ER_NO_SUCH_TABLE') return [];
    throw err;
  }
}

/** Dịch vụ trả phí trên hóa đơn đặt phòng: suất khách mua kèm và suất được tặng theo hạng phòng. */
export async function collectPreBookedUsage(
  db: DataSource,
  hotelId: string,
  catalog: PaidServiceCatalog,
  monthStartAt: Date,
  monthEndExclusiveAt: Date,
): Promise<ServiceUsageLine[]> {
  const rows: Row[] = await db.query(
    `SELECT
       bss.booking_id AS bookingId,
       bss.service_id AS serviceId,
       bss.service_name AS serviceName,
       bss.unit AS unit,
       bss.unit_price AS unitPrice,
       bss.quantity AS quantity,
       bss.quota_included AS quotaIncluded,
       bss.discount_amount AS discountAmount,
       bss.total_amount AS totalAmount,
       bss.is_complimentary AS isComplimentary,
       bss.offer_mode AS offerMode,
       bss.applied_campaign_id AS campaignId,
       b.created_at AS createdAt
     FROM booking_service_snapshots bss
     INNER JOIN bookings b ON b.id = bss.booking_id
     WHERE b.hotel_id = ?
       AND bss.status = 'ACTIVE'
       AND b.created_at >= ?
       AND b.created_at < ?
       AND ${PAID_BOOKING_SQL}`,
    [hotelId, monthStartAt, monthEndExclusiveAt],
  );

  const lines: ServiceUsageLine[] = [];
  for (const r of rows) {
    const serviceId = String(r.serviceId);
    const quantity = units(r.quantity);
    const quota = units(r.quotaIncluded);
    // Dòng miễn phí có thể ghi cùng một số suất ở cả quantity lẫn quota_included
    const isFreeLine = Boolean(Number(r.isComplimentary));
    const wasSold = !isFreeLine && (money(r.unitPrice) > 0 || money(r.totalAmount) > 0);
    const paidUnits = wasSold ? quantity : 0;
    const isGivenPaidService =
      String(r.offerMode || '') !== 'GLOBAL_INCLUDED' &&
      (catalog.has(serviceId) || paidUnits > 0);
    const freeUnits = isGivenPaidService ? (isFreeLine ? Math.max(quantity, quota) : quota) : 0;
    if (paidUnits + freeUnits === 0) continue;

    lines.push({
      serviceId,
      serviceName: String(r.serviceName || ''),
      unit: r.unit ? String(r.unit) : null,
      unitPrice: money(r.unitPrice),
      source: 'PRE_BOOKED',
      paidUnits,
      freeUnits,
      discountVnd: paidUnits > 0 ? money(r.discountAmount) : 0,
      paidVnd: paidUnits > 0 ? money(r.totalAmount) : 0,
      campaignId: r.campaignId ? String(r.campaignId) : null,
      bookingId: String(r.bookingId),
      purchasedAt: new Date(r.createdAt as string | Date),
      orderKey: `BOOKING:${r.bookingId}`,
    });
  }
  return lines;
}

/**
 * Dịch vụ trả phí khách mua thêm lúc đang ở. Khách mua và trả tiền online nên chỉ hóa đơn VNPay đã trả
 * mới là lượt mua; phiếu yêu cầu chỉ dùng để đếm suất miễn phí của đơn cũ không lưu quyền lợi.
 */
export async function collectInStayUsage(
  db: DataSource,
  hotelId: string,
  catalog: PaidServiceCatalog,
  monthStartAt: Date,
  monthEndExclusiveAt: Date,
): Promise<ServiceUsageLine[]> {
  const [invoices, fulfillments, requests, quotaRows] = await Promise.all([
    // Lấy mọi tháng: phiếu phục vụ trong tháng này có thể thuộc hóa đơn của tháng trước
    queryOptionalTable(
      db,
      `SELECT
         id,
         booking_id AS bookingId,
         items_json AS itemsJson,
         service_request_ids_json AS serviceRequestIdsJson,
         created_at AS createdAt
       FROM in_stay_service_invoices
       WHERE hotel_id = ? AND payment_status = 'PAID' AND order_status <> 'CANCELLED'`,
      [hotelId],
    ),
    queryOptionalTable(
      db,
      `SELECT service_request_id AS serviceRequestId
       FROM prebooked_bundled_service_fulfillments
       WHERE hotel_id = ? AND service_request_id IS NOT NULL`,
      [hotelId],
    ),
    db.query(
      `SELECT
         sr.id AS id,
         sr.booking_id AS bookingId,
         sr.service_id AS serviceId,
         sr.service_name AS serviceName,
         sr.quantity AS quantity,
         sr.created_at AS createdAt
       FROM service_requests sr
       INNER JOIN bookings b ON b.id = sr.booking_id
       WHERE b.hotel_id = ?
         AND ${PAID_BOOKING_SQL}
         AND sr.status NOT IN ('CANCELLED', 'FAILED')
         AND sr.created_at >= ?
         AND sr.created_at < ?
         -- Phiếu phục vụ suất đã mua lúc đặt phòng, không phải một lần mua mới
         AND COALESCE(sr.note, '') NOT LIKE '[Dịch vụ trả phí mua kèm lúc đặt phòng%'
         -- Phiếu có giá tiền mà không đi kèm hóa đơn VNPay là phiếu tại quầy, chưa áp dụng
         AND sr.unit_price <= 0`,
      [hotelId, monthStartAt, monthEndExclusiveAt],
    ) as Promise<Row[]>,
    db.query(
      `SELECT DISTINCT bss.booking_id AS bookingId, bss.service_id AS serviceId
       FROM booking_service_snapshots bss
       INNER JOIN bookings b ON b.id = bss.booking_id
       WHERE b.hotel_id = ? AND bss.status = 'ACTIVE'`,
      [hotelId],
    ) as Promise<Row[]>,
  ]);

  // Suất miễn phí dùng lúc ở đã được đếm trên hóa đơn đặt phòng, trừ đơn cũ không lưu quyền lợi
  const countedAtBooking = new Set(quotaRows.map((r) => `${r.bookingId}:${r.serviceId}`));
  const freeUnitsNotCountedYet = (bookingId: unknown, serviceId: string, free: number) =>
    catalog.has(serviceId) && !countedAtBooking.has(`${bookingId}:${serviceId}`) ? free : 0;

  const lines: ServiceUsageLine[] = [];
  const push = (line: Omit<ServiceUsageLine, 'source'>) => {
    if (line.paidUnits + line.freeUnits > 0) lines.push({ ...line, source: 'IN_STAY' });
  };
  const linkedRequestIds = new Set(fulfillments.map((f) => String(f.serviceRequestId)));

  for (const inv of invoices) {
    for (const id of parseJsonSafe<Array<string | number>>(inv.serviceRequestIdsJson, [])) {
      linkedRequestIds.add(String(id));
    }
    const createdAt = new Date(inv.createdAt as string | Date).getTime();
    if (!(createdAt >= monthStartAt.getTime() && createdAt < monthEndExclusiveAt.getTime())) {
      continue;
    }
    for (const item of parseJsonSafe<Row[]>(inv.itemsJson, [])) {
      const serviceId = String(item?.serviceId || '').trim();
      if (!serviceId) continue;
      const free = units(item.tierFreeUnitsApplied);
      const campaign = item.appliedCampaign as { campaignId?: string | number } | null | undefined;
      const paidUnits =
        money(item.unitPrice) > 0
          ? units(item.payableQuantity ?? Number(item.requestedQuantity || 0) - free)
          : 0;
      const gross = money(item.grossAmount ?? Number(item.unitPrice || 0) * paidUnits);
      const paidVnd = paidUnits > 0 ? money(item.netAmountAfterPromo ?? gross) : 0;
      push({
        serviceId,
        serviceName: String(item.serviceName || ''),
        unit: item.unit ? String(item.unit) : null,
        unitPrice: money(item.unitPrice),
        paidUnits,
        freeUnits: freeUnitsNotCountedYet(inv.bookingId, serviceId, free),
        discountVnd: paidUnits > 0 ? Math.max(0, gross - paidVnd) : 0,
        paidVnd,
        campaignId: campaign?.campaignId ? String(campaign.campaignId) : null,
        bookingId: String(inv.bookingId),
        purchasedAt: new Date(createdAt),
        orderKey: `INSTAY_INVOICE:${inv.id}`,
      });
    }
  }

  for (const sr of requests) {
    if (linkedRequestIds.has(String(sr.id))) continue;
    const serviceId = String(sr.serviceId);
    push({
      serviceId,
      serviceName: String(sr.serviceName || ''),
      unit: null,
      unitPrice: 0,
      paidUnits: 0,
      freeUnits: freeUnitsNotCountedYet(sr.bookingId, serviceId, units(sr.quantity)),
      discountVnd: 0,
      paidVnd: 0,
      campaignId: null,
      bookingId: String(sr.bookingId),
      purchasedAt: new Date(sr.createdAt as string | Date),
      orderKey: `SERVICE_REQUEST:${sr.id}`,
    });
  }
  return lines;
}

/** Khoản chương trình bù vào số dư của khách đã thanh toán trước khi chương trình diễn ra. */
export interface CompensationLine {
  accountId: string;
  bookingId: string;
  campaignId: string | null;
  kind: 'ROOM' | 'SERVICE';
  serviceId: string | null;
  serviceName: string;
  /** Tiền đã bù, giữ nguyên dù khách dùng hay chưa dùng */
  amountVnd: number;
  /** Phần khách đã dùng, chỉ để tham khảo */
  usedVnd: number;
  grantedAt: Date;
}

/**
 * Tiền bù được ghi nhận đủ ngay khi cấp. Khách dùng số dư không làm khoản này tăng hay giảm;
 * `reversed_amount` cũng tăng khi số dư được trả lại cho khách nên không được lấy để trừ.
 * Chỉ khi đơn hoặc vé bị hủy, phần chưa dùng bị thu hồi thì mới còn lại phần khách đã dùng.
 */
export async function collectCompensation(
  db: DataSource,
  hotelId: string,
  monthStartAt: Date,
  monthEndExclusiveAt: Date,
): Promise<CompensationLine[]> {
  const rows: Row[] = await db.query(
    `SELECT
       a.id AS accountId,
       a.booking_id AS bookingId,
       a.campaign_id AS campaignId,
       a.benefit_kind AS benefitKind,
       a.status AS status,
       a.granted_amount AS grantedAmount,
       a.redeemed_amount AS redeemedAmount,
       a.refunded_amount AS refundedAmount,
       a.allowed_service_ids_json AS allowedServiceIdsJson,
       a.created_at AS createdAt,
       l.metadata_json AS metadataJson
     FROM booking_benefit_accounts a
     LEFT JOIN booking_benefit_ledger l ON l.account_id = a.id AND l.entry_type = 'GRANT'
     WHERE a.hotel_id = ?
       AND a.status <> 'PENDING_REVIEW'
       AND a.created_at >= ?
       AND a.created_at < ?
     ORDER BY a.id ASC, l.id ASC`,
    [hotelId, monthStartAt, monthEndExclusiveAt],
  );

  const lines = new Map<string, CompensationLine>();
  for (const row of rows) {
    const accountId = String(row.accountId);
    if (lines.has(accountId)) continue;
    const usedVnd = money(Number(row.redeemedAmount || 0) + Number(row.refundedAmount || 0));
    const wasRevoked = row.status === 'CANCELLED' || row.status === 'REVOKED';
    const amountVnd = wasRevoked ? usedVnd : money(row.grantedAmount);
    if (amountVnd === 0) continue;

    const meta = parseJsonSafe<Row>(row.metadataJson, {}) || {};
    const isRoom = meta.compensationKind
      ? meta.compensationKind === 'IN_STAY_ROOM_RENTAL'
      : row.benefitKind === 'ROOM_PRICE_ADJUSTMENT';
    const allowed = parseJsonSafe<Array<string | number>>(row.allowedServiceIdsJson, []) || [];
    const serviceId = meta.serviceId ?? (allowed.length === 1 ? allowed[0] : null);
    lines.set(accountId, {
      accountId,
      bookingId: String(row.bookingId),
      campaignId: row.campaignId ? String(row.campaignId) : null,
      kind: isRoom ? 'ROOM' : 'SERVICE',
      serviceId: isRoom || serviceId === null ? null : String(serviceId),
      serviceName: String(meta.serviceName || ''),
      amountVnd,
      usedVnd: Math.min(usedVnd, amountVnd),
      grantedAt: new Date(row.createdAt as string | Date),
    });
  }
  return [...lines.values()];
}
