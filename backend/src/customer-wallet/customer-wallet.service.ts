import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { Booking, BookingStatus } from '../bookings/entities/booking.entity';
import { runWithDeadlockRetry } from '../common/database/transaction-retry.helper';
import {
  BenefitAccountStatus,
  BookingBenefitAccount,
} from '../promotions/entities/booking-benefit-account.entity';
import {
  BenefitLedgerEntryType,
  BookingBenefitLedger,
} from '../promotions/entities/booking-benefit-ledger.entity';
import { IN_STAY_BALANCE_COMPENSATION_SOURCE } from '../promotions/in-stay-benefit-compensation.service';
import { BookingWalletUsage, WalletUsageStatus } from './booking-wallet-usage.entity';

/** Cổng VNPay không nhận giao dịch dưới 10.000đ nên mỗi hóa đơn luôn chừa lại ít nhất chừng này. */
export const MIN_GATEWAY_PAYMENT_VND = 10_000;

/** Khách đã nhận phòng thì đơn đó không hủy hoàn tiền được nữa, tiền bù của đơn mới chắc chắn là của khách. */
const SPENDABLE_SOURCE_STATUSES = [BookingStatus.CHECKED_IN, BookingStatus.COMPLETED];

/** Đơn ở các trạng thái này không còn chờ khách trả tiền: tiền ví đang giữ phải về lại ví. */
const CLOSED_UNPAID_STATUSES = [
  BookingStatus.PAYMENT_EXPIRED,
  BookingStatus.PAYMENT_FAILED,
  BookingStatus.PAYMENT_REVIEW,
  BookingStatus.CANCELLED,
  BookingStatus.REJECTED,
];

export interface WalletSummary {
  currency: 'VND';
  availableBalance: number;
  /** Tiền đang giữ cho đơn chờ thanh toán. */
  heldAmount: number;
  minGatewayPayment: number;
  usages: Array<{
    bookingId: string;
    amount: number;
    returnedAmount: number;
    status: WalletUsageStatus;
  }>;
}

const toVnd = (value: unknown): number => Math.max(0, Math.round(Number(value || 0)));
const sumOf = <T>(rows: T[], pick: (row: T) => number): number =>
  rows.reduce((total, row) => total + pick(row), 0);

/**
 * VÍ KHÁCH HÀNG: tiền bù khuyến mãi (khách đã thanh toán trước khi có chương trình) dùng để giảm hóa đơn
 * của lần đặt phòng sau. Số dư gốc nằm ở `booking_benefit_accounts`; ở đây không giữ bản sao số dư nào khác.
 *
 * Thứ tự khóa luôn là: đơn đặt phòng -> `booking_wallet_usages` -> `booking_benefit_accounts` (theo id tăng dần).
 */
@Injectable()
export class CustomerWalletService {
  private readonly logger = new Logger(CustomerWalletService.name);

  constructor(private readonly dataSource: DataSource) {}

  async getSummary(userId: string): Promise<WalletSummary> {
    await this.releaseAbandonedHolds(userId);
    const manager = this.dataSource.manager;
    const accounts = await this.findSpendableAccounts(manager, userId, false);
    const usages = await manager.getRepository(BookingWalletUsage).find({
      where: {
        userId: String(userId),
        status: In([WalletUsageStatus.HELD, WalletUsageStatus.CAPTURED]),
      },
      order: { id: 'DESC' },
    });

    const byBooking = new Map<string, WalletSummary['usages'][number]>();
    for (const usage of usages) {
      const key = `${usage.bookingId}:${usage.status}`;
      const row = byBooking.get(key) ?? {
        bookingId: String(usage.bookingId),
        amount: 0,
        returnedAmount: 0,
        status: usage.status,
      };
      row.amount += toVnd(usage.amount);
      row.returnedAmount += toVnd(usage.returnedAmount);
      byBooking.set(key, row);
    }

    return {
      currency: 'VND',
      availableBalance: sumOf(accounts, (a) => toVnd(a.availableAmount)),
      heldAmount: sumOf(
        usages.filter((u) => u.status === WalletUsageStatus.HELD),
        (u) => toVnd(u.amount),
      ),
      minGatewayPayment: MIN_GATEWAY_PAYMENT_VND,
      usages: [...byBooking.values()],
    };
  }

  /**
   * Giữ tiền ví cho một lượt thanh toán, trả về số tiền ví được trừ. Đơn phải đang bị khóa bởi `manager`.
   * Lượt trước của cùng đơn còn giữ tiền thì trả về ví trước, nên một đơn không bao giờ giữ hai lần.
   */
  async reserveForPayment(
    manager: EntityManager,
    params: {
      bookingId: string;
      userId: string;
      txnRef: string;
      invoiceTotal: number;
      /** Đơn vừa tạo chưa từng giữ tiền ví, khỏi tìm lượt cũ (tránh khóa khoảng trống gây nghẽn lẫn nhau). */
      isNewBooking?: boolean;
    },
  ): Promise<number> {
    if (!params.isNewBooking) {
      await this.releaseHeld(manager, params.bookingId, 'Khách mở lượt thanh toán mới');
    }
    const limit = toVnd(params.invoiceTotal) - MIN_GATEWAY_PAYMENT_VND;
    if (limit <= 0) return 0;
    return this.take(manager, { ...params, limit, status: WalletUsageStatus.HELD });
  }

  /** Đơn này trước đó khách có chọn dùng ví hay không (để lượt thanh toán lại vẫn trừ ví). */
  async hasUsedWallet(manager: EntityManager, bookingId: string): Promise<boolean> {
    const usage = await manager.getRepository(BookingWalletUsage).findOne({
      where: { bookingId: String(bookingId) },
    });
    return Boolean(usage);
  }

  /**
   * VNPay vừa báo thu được tiền của lượt `txnRef`: chốt phần tiền ví đi kèm.
   * Báo trễ sau khi tiền ví đã về lại ví thì lấy lại đúng số đó; không đủ thì trả về `ok: false`
   * và không trừ đồng nào, để nơi gọi hoàn tiền VNPay cho khách.
   */
  async settlePaidAttempt(
    manager: EntityManager,
    params: { bookingId: string; userId: string; txnRef: string },
  ): Promise<{ ok: boolean; walletAmount: number }> {
    const usages = await this.lockUsages(manager, params.bookingId);
    const own = usages.filter((u) => u.txnRef === params.txnRef);
    // Đã chốt rồi thì chỉ tính phần đã chốt, không cộng thêm các dòng cũ đã trả về ví
    const live = own.filter((u) => u.status !== WalletUsageStatus.RELEASED);
    const walletAmount = sumOf(live.length > 0 ? live : own, (u) => toVnd(u.amount));

    // Lượt thanh toán khác của cùng đơn không còn giá trị
    await this.releaseRows(
      manager,
      usages.filter((u) => u.txnRef !== params.txnRef && u.status === WalletUsageStatus.HELD),
      'Đơn đã được thanh toán bằng lượt khác',
    );
    if (walletAmount === 0) return { ok: true, walletAmount: 0 };

    if (live.length > 0) {
      for (const usage of live) {
        usage.status = WalletUsageStatus.CAPTURED;
        await manager.getRepository(BookingWalletUsage).save(usage);
      }
      return { ok: true, walletAmount };
    }

    const accounts = await this.findSpendableAccounts(manager, params.userId, true);
    if (sumOf(accounts, (a) => toVnd(a.availableAmount)) < walletAmount) {
      return { ok: false, walletAmount };
    }
    await this.take(manager, {
      ...params,
      limit: walletAmount,
      status: WalletUsageStatus.CAPTURED,
    });
    return { ok: true, walletAmount };
  }

  /** Trả hết tiền ví của đơn về cho khách (đơn không thành hoặc hủy cả đơn). */
  async returnAll(manager: EntityManager, bookingId: string, reason: string): Promise<number> {
    const usages = await this.lockUsages(manager, bookingId);
    const released = await this.releaseRows(
      manager,
      usages.filter((u) => u.status === WalletUsageStatus.HELD),
      reason,
    );
    return released + (await this.returnCaptured(manager, usages, Infinity, reason));
  }

  /**
   * Khách hủy vé đã thanh toán: tiền ví về lại ví theo đúng tỉ lệ tiền VNPay được hoàn.
   * `refundedVnd` là tổng tiền VNPay đã và đang hoàn của đơn, tính cả lần này; hủy cả đơn thì trả hết.
   */
  async returnForCancellation(
    manager: EntityManager,
    params: {
      bookingId: string;
      isFullCancellation: boolean;
      paidVnd: number;
      refundedVnd: number;
      reason: string;
    },
  ): Promise<number> {
    if (params.isFullCancellation) {
      return this.returnAll(manager, params.bookingId, params.reason);
    }
    const usages = await this.lockUsages(manager, params.bookingId);
    const captured = usages.filter((u) => u.status === WalletUsageStatus.CAPTURED);
    const used = sumOf(captured, (u) => toVnd(u.amount));
    const paid = toVnd(params.paidVnd);
    if (used === 0 || paid === 0) return 0;
    const target = Math.round((used * Math.min(paid, toVnd(params.refundedVnd))) / paid);
    const alreadyReturned = sumOf(captured, (u) => toVnd(u.returnedAmount));
    return this.returnCaptured(manager, usages, target - alreadyReturned, params.reason);
  }

  /** Phần hóa đơn đang được trả bằng ví, đã bớt phần trả lại khi hủy vé. */
  async getAmountOnBooking(manager: EntityManager, bookingId: string): Promise<number> {
    const usages = await manager.getRepository(BookingWalletUsage).find({
      where: {
        bookingId: String(bookingId),
        status: In([WalletUsageStatus.HELD, WalletUsageStatus.CAPTURED]),
      },
    });
    return sumOf(usages, (u) => toVnd(u.amount) - toVnd(u.returnedAmount));
  }

  /** Số tiền ví sẽ được trừ nếu khách bấm thanh toán lại đơn này. */
  async previewRetryAmount(params: {
    bookingId: string;
    userId: string;
    invoiceTotal: number;
  }): Promise<number> {
    const manager = this.dataSource.manager;
    if (!(await this.hasUsedWallet(manager, params.bookingId))) return 0;
    await this.releaseAbandonedHolds(params.userId);
    const accounts = await this.findSpendableAccounts(manager, params.userId, false);
    const limit = Math.max(0, toVnd(params.invoiceTotal) - MIN_GATEWAY_PAYMENT_VND);
    return Math.min(
      limit,
      sumOf(accounts, (a) => toVnd(a.availableAmount)),
    );
  }

  /**
   * Đơn hết giờ, thất bại, bị hủy hoặc từ chối mà còn giữ tiền ví: trả về ví cho khách.
   * Mọi đường kết thúc đơn đều đi qua đây nên không cần sửa từng chỗ đổi trạng thái đơn.
   */
  async releaseAbandonedHolds(userId?: string): Promise<number> {
    const held = await this.dataSource.manager.getRepository(BookingWalletUsage).find({
      where: { status: WalletUsageStatus.HELD, ...(userId ? { userId: String(userId) } : {}) },
      order: { id: 'ASC' },
    });
    let released = 0;
    for (const bookingId of new Set(held.map((u) => String(u.bookingId)))) {
      try {
        released += await runWithDeadlockRetry(
          this.dataSource,
          async (manager: EntityManager) => {
            const booking = await manager.getRepository(Booking).findOne({
              where: { id: bookingId },
              lock: { mode: 'pessimistic_write' },
            });
            if (booking && !CLOSED_UNPAID_STATUSES.includes(booking.status)) return 0;
            return this.releaseHeld(manager, bookingId, 'Đơn không thanh toán thành công');
          },
          { contextName: 'CustomerWalletService.releaseAbandonedHolds' },
        );
      } catch (err) {
        this.logger.error(
          `Chưa trả được tiền ví của đơn #${bookingId}, lượt quét sau thử lại: ${(err as Error).message}`,
        );
      }
    }
    return released;
  }

  private async releaseHeld(
    manager: EntityManager,
    bookingId: string,
    reason: string,
  ): Promise<number> {
    const usages = await this.lockUsages(manager, bookingId);
    return this.releaseRows(
      manager,
      usages.filter((u) => u.status === WalletUsageStatus.HELD),
      reason,
    );
  }

  private lockUsages(manager: EntityManager, bookingId: string): Promise<BookingWalletUsage[]> {
    return manager.getRepository(BookingWalletUsage).find({
      where: { bookingId: String(bookingId) },
      order: { accountId: 'ASC', id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private async findSpendableAccounts(
    manager: EntityManager,
    userId: string,
    lock: boolean,
  ): Promise<BookingBenefitAccount[]> {
    const sourceBookings = await manager.getRepository(Booking).find({
      where: { userId: String(userId), status: In(SPENDABLE_SOURCE_STATUSES) },
      select: { id: true },
    });
    if (sourceBookings.length === 0) return [];
    const accounts = await manager.getRepository(BookingBenefitAccount).find({
      where: {
        bookingId: In(sourceBookings.map((b) => String(b.id))),
        sourceType: IN_STAY_BALANCE_COMPENSATION_SOURCE,
        status: BenefitAccountStatus.APPROVED,
      },
      order: { id: 'ASC' },
      ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    const now = Date.now();
    return accounts.filter(
      (a) =>
        toVnd(a.availableAmount) > 0 && (!a.expiresAt || new Date(a.expiresAt).getTime() > now),
    );
  }

  /** Trừ tối đa `limit` từ các khoản tiền bù, khoản cũ dùng trước. */
  private async take(
    manager: EntityManager,
    params: {
      bookingId: string;
      userId: string;
      txnRef: string;
      limit: number;
      status: WalletUsageStatus;
    },
  ): Promise<number> {
    const usageRepo = manager.getRepository(BookingWalletUsage);
    const accounts = await this.findSpendableAccounts(manager, params.userId, true);
    let left = params.limit;
    for (const account of accounts) {
      if (left <= 0) break;
      const amount = Math.min(left, toVnd(account.availableAmount));
      const usage = await usageRepo.save(
        usageRepo.create({
          bookingId: String(params.bookingId),
          userId: String(params.userId),
          accountId: String(account.id),
          txnRef: params.txnRef,
          amount: amount.toFixed(2),
          returnedAmount: '0.00',
          status: params.status,
        }),
      );
      await this.moveBalance(manager, account, -amount, {
        key: `wallet:redeem:usage:${usage.id}`,
        reason: `Dùng số dư ví giảm hóa đơn đặt phòng #${params.bookingId}`,
        usage,
      });
      left -= amount;
    }
    return params.limit - left;
  }

  private async releaseRows(
    manager: EntityManager,
    rows: BookingWalletUsage[],
    reason: string,
  ): Promise<number> {
    let total = 0;
    for (const usage of rows) {
      const amount = toVnd(usage.amount);
      await this.creditBack(manager, usage, amount, `wallet:release:usage:${usage.id}`, reason);
      usage.status = WalletUsageStatus.RELEASED;
      await manager.getRepository(BookingWalletUsage).save(usage);
      total += amount;
    }
    return total;
  }

  private async returnCaptured(
    manager: EntityManager,
    usages: BookingWalletUsage[],
    amount: number,
    reason: string,
  ): Promise<number> {
    let returned = 0;
    for (const usage of usages) {
      if (usage.status !== WalletUsageStatus.CAPTURED) continue;
      const before = toVnd(usage.returnedAmount);
      const part = Math.min(amount - returned, toVnd(usage.amount) - before);
      if (part <= 0) continue;
      const after = before + part;
      await this.creditBack(
        manager,
        usage,
        part,
        `wallet:return:usage:${usage.id}:${after}`,
        reason,
      );
      usage.returnedAmount = after.toFixed(2);
      await manager.getRepository(BookingWalletUsage).save(usage);
      returned += part;
    }
    return returned;
  }

  private async creditBack(
    manager: EntityManager,
    usage: BookingWalletUsage,
    amount: number,
    key: string,
    reason: string,
  ): Promise<void> {
    const account = await manager.getRepository(BookingBenefitAccount).findOne({
      where: { id: String(usage.accountId) },
      lock: { mode: 'pessimistic_write' },
    });
    if (!account) {
      throw new Error(`Không tìm thấy khoản tiền ví #${usage.accountId} để trả lại cho khách`);
    }
    await this.moveBalance(manager, account, amount, {
      key,
      reason: `Trả lại ví: ${reason} (đơn #${usage.bookingId})`,
      usage,
    });
  }

  private async moveBalance(
    manager: EntityManager,
    account: BookingBenefitAccount,
    delta: number,
    entry: { key: string; reason: string; usage: BookingWalletUsage },
  ): Promise<void> {
    account.availableAmount = toVnd(account.availableAmount) + delta;
    account.redeemedAmount = toVnd(toVnd(account.redeemedAmount) - delta);
    if (delta < 0 && account.availableAmount === 0 && toVnd(account.availableQuota) === 0) {
      account.status = BenefitAccountStatus.SETTLED;
    } else if (delta > 0 && account.status === BenefitAccountStatus.SETTLED) {
      account.status = BenefitAccountStatus.APPROVED;
    }
    account.version = Number(account.version || 1) + 1;
    await manager.getRepository(BookingBenefitAccount).save(account);

    const ledgerRepo = manager.getRepository(BookingBenefitLedger);
    await ledgerRepo.save(
      ledgerRepo.create({
        accountId: String(account.id),
        bookingId: String(account.bookingId),
        hotelId: String(account.hotelId),
        campaignId: account.campaignId,
        entryType: delta < 0 ? BenefitLedgerEntryType.REDEEM : BenefitLedgerEntryType.REVERSAL,
        amountDelta: delta,
        balanceAfter: account.availableAmount,
        quotaDelta: 0,
        quotaAfter: toVnd(account.availableQuota),
        performedBy: delta < 0 ? String(entry.usage.userId) : null,
        idempotencyKey: entry.key,
        reason: entry.reason.slice(0, 250),
        metadata: {
          walletUsageId: String(entry.usage.id),
          usedForBookingId: String(entry.usage.bookingId),
          txnRef: entry.usage.txnRef,
        },
      }),
    );
  }
}
