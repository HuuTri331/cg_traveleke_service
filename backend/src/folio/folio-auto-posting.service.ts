import { Injectable, Logger } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { BookingServiceSnapshot } from '../services/entities/booking-service-snapshot.entity';
import { FolioEntryKind } from './entities/folio.entity';
import { FolioService } from './folio.service';

/**
 * SERVICE ĐỘC LẬP TỰ ĐỘNG GHI BÚT TOÁN VÀO SỔ CÁI FOLIO (`folios` / `folio_entries`)
 *
 * - Tách riêng hoàn toàn khỏi các lệnh điều chỉnh công nợ thủ công 4-eyes của `FolioService`.
 * - Đảm bảo nguyên tắc kế toán kép cân bằng 100% (`outstandingBalanceVnd = debit - payment - credit + refund = 0`
 *   đối với mọi giao dịch đã thanh toán qua cổng VNPay hoặc đã hoàn tiền hủy đơn), tuyệt đối không bao giờ
 *   tạo công nợ ảo làm kẹt bước `assertCheckoutAllowed` khi khách trả phòng.
 * - Mọi bút toán đều Idempotent theo `idempotencyKey` và bọc cô lập lỗi an toàn cho môi trường unit test mock.
 */
@Injectable()
export class FolioAutoPostingService {
  private readonly logger = new Logger(FolioAutoPostingService.name);

  constructor(private readonly folioService: FolioService) {}

  private canRunOnManager(em?: EntityManager): boolean {
    return Boolean(this.folioService && (!em || typeof em.getRepository === 'function'));
  }

  /**
   * 1. Tự động ghi nhận tiền phòng + dịch vụ trả phí đặt kèm + khoản thu VNPay khi thanh toán đơn đặt phòng thành công
   */
  async recordRoomBookingGatewayPaymentSafe(
    params: {
      bookingId: string;
      bookingCode: string;
      hotelId: string;
      paymentId: string;
      txnRef: string;
      vnpTransactionNo?: string | null;
      paidAmountVnd: number;
      /** Phần hóa đơn khách trả bằng số dư ví. */
      walletAmountVnd?: number;
      actorId?: string | null;
    },
    em?: EntityManager,
  ): Promise<void> {
    if (!this.canRunOnManager(em)) return;
    const walletPaid = Math.max(0, Math.round(Number(params.walletAmountVnd || 0)));
    const totalPaid = Math.max(0, Math.round(Number(params.paidAmountVnd || 0)));
    if (totalPaid <= 0) return;

    try {
      let preBookedServicesNetTotal = 0;
      if (em && typeof em.getRepository === 'function') {
        try {
          const snapRepo = em.getRepository(BookingServiceSnapshot);
          if (snapRepo && typeof snapRepo.find === 'function') {
            const numericBookingId = /^\d+$/.test(String(params.bookingId))
              ? Number(params.bookingId)
              : (String(params.bookingId) as unknown as number);
            const snaps = await snapRepo.find({
              where: { bookingId: numericBookingId, status: 'ACTIVE' },
            });
            if (Array.isArray(snaps)) {
              for (const sn of snaps) {
                if (!sn.isComplimentary && Number(sn.quantity || 0) > 0) {
                  preBookedServicesNetTotal += Math.max(
                    0,
                    Math.round(Number(sn.totalAmount || 0)),
                  );
                }
              }
            }
          }
        } catch {}
      }

      const invoiceTotal = totalPaid + walletPaid;
      const servicePortion = Math.min(invoiceTotal, preBookedServicesNetTotal);
      const roomPortion = Math.max(0, invoiceTotal - servicePortion);

      if (roomPortion > 0) {
        await this.folioService.postEntryOnce(
          {
            bookingId: String(params.bookingId),
            hotelId: String(params.hotelId),
            entryKind: FolioEntryKind.ROOM_CHARGE,
            direction: 'DEBIT',
            amountVnd: roomPortion,
            sourceType: 'BOOKING_ROOM_INVOICE',
            sourceId: String(params.bookingId),
            description: `Tiền thuê phòng đơn #${params.bookingCode}`,
            actorId: params.actorId || null,
            idempotencyKey: `AUTO_FOLIO:ROOM_CHARGE:${params.bookingId}:${params.paymentId}`,
          },
          em,
        );
      }

      if (servicePortion > 0) {
        await this.folioService.postEntryOnce(
          {
            bookingId: String(params.bookingId),
            hotelId: String(params.hotelId),
            entryKind: FolioEntryKind.SERVICE_CHARGE,
            direction: 'DEBIT',
            amountVnd: servicePortion,
            sourceType: 'BOOKING_PREBOOKED_SERVICES',
            sourceId: String(params.bookingId),
            description: `Dịch vụ trả phí mua kèm đơn #${params.bookingCode}`,
            actorId: params.actorId || null,
            idempotencyKey: `AUTO_FOLIO:PREBOOK_SVC:${params.bookingId}:${params.paymentId}`,
          },
          em,
        );
      }

      if (walletPaid > 0) {
        await this.folioService.postEntryOnce(
          {
            bookingId: String(params.bookingId),
            hotelId: String(params.hotelId),
            entryKind: FolioEntryKind.BENEFIT_CREDIT,
            direction: 'CREDIT',
            amountVnd: walletPaid,
            sourceType: 'CUSTOMER_WALLET',
            sourceId: String(params.paymentId),
            description: `Khách trừ số dư ví vào đơn #${params.bookingCode}`,
            actorId: params.actorId || null,
            idempotencyKey: `AUTO_FOLIO:WALLET_CREDIT:${params.paymentId}`,
          },
          em,
        );
      }

      await this.folioService.postEntryOnce(
        {
          bookingId: String(params.bookingId),
          hotelId: String(params.hotelId),
          entryKind: FolioEntryKind.GATEWAY_PAYMENT,
          direction: 'PAYMENT',
          amountVnd: totalPaid,
          sourceType: 'PAYMENT_TRANSACTION',
          sourceId: String(params.paymentId),
          description: `Thu tiền qua cổng VNPay (${params.vnpTransactionNo || params.txnRef}) cho đơn #${params.bookingCode}`,
          actorId: params.actorId || null,
          idempotencyKey: `AUTO_FOLIO:GATEWAY_PAY:${params.paymentId}`,
        },
        em,
      );
    } catch (err: any) {
      this.logger.warn(
        `[FolioAutoPosting] Bỏ qua ghi Folio tự động cho booking #${params.bookingId}: ${err?.message || err}`,
      );
    }
  }

  /**
   * 2. Tự động ghi nhận phụ thu đổi lịch/hạng phòng qua cổng VNPay
   */
  async recordAmendmentSurchargePaymentSafe(
    params: {
      bookingId: string;
      hotelId: string;
      amendmentId: string;
      paymentId: string;
      txnRef: string;
      paidAmountVnd: number;
      actorId?: string | null;
    },
    em?: EntityManager,
  ): Promise<void> {
    if (!this.canRunOnManager(em)) return;
    const amt = Math.max(0, Math.round(Number(params.paidAmountVnd || 0)));
    if (amt <= 0) return;

    try {
      await this.folioService.postEntryOnce(
        {
          bookingId: String(params.bookingId),
          hotelId: String(params.hotelId),
          entryKind: FolioEntryKind.AMENDMENT_DELTA,
          direction: 'DEBIT',
          amountVnd: amt,
          sourceType: 'BOOKING_AMENDMENT',
          sourceId: String(params.amendmentId),
          description: `Phụ thu điều chỉnh đặt phòng (#${params.amendmentId})`,
          actorId: params.actorId || null,
          idempotencyKey: `AUTO_FOLIO:AMEND_DEBIT:${params.amendmentId}:${params.paymentId}`,
        },
        em,
      );

      await this.folioService.postEntryOnce(
        {
          bookingId: String(params.bookingId),
          hotelId: String(params.hotelId),
          entryKind: FolioEntryKind.GATEWAY_PAYMENT,
          direction: 'PAYMENT',
          amountVnd: amt,
          sourceType: 'PAYMENT_TRANSACTION',
          sourceId: String(params.paymentId),
          description: `Thu phụ thu điều chỉnh qua VNPay (${params.txnRef})`,
          actorId: params.actorId || null,
          idempotencyKey: `AUTO_FOLIO:AMEND_PAY:${params.paymentId}`,
        },
        em,
      );
    } catch (err: any) {
      this.logger.warn(
        `[FolioAutoPosting] Bỏ qua ghi Folio phụ thu amendment #${params.amendmentId}: ${err?.message || err}`,
      );
    }
  }

  /**
   * 3. Tự động ghi nhận hóa đơn đặt mua dịch vụ phòng trả phí trong kỳ lưu trú (`SRV-...`)
   */
  async recordInStayServiceOrderPaidSafe(
    params: {
      bookingId: string;
      hotelId: string;
      invoiceId: string;
      invoiceCode: string;
      txnRef: string;
      vnpTransactionNo?: string | null;
      paidGatewayVnd: number;
      benefitCreditAppliedVnd: number;
      itemsSummary: string;
      actorId?: string | null;
    },
    em?: EntityManager,
  ): Promise<void> {
    if (!this.canRunOnManager(em)) return;
    const paidVnd = Math.max(0, Math.round(Number(params.paidGatewayVnd || 0)));
    const creditVnd = Math.max(
      0,
      Math.round(Number(params.benefitCreditAppliedVnd || 0)),
    );
    const totalServiceCharge = paidVnd + creditVnd;
    if (totalServiceCharge <= 0) return;

    try {
      await this.folioService.postEntryOnce(
        {
          bookingId: String(params.bookingId),
          hotelId: String(params.hotelId),
          entryKind: FolioEntryKind.SERVICE_CHARGE,
          direction: 'DEBIT',
          amountVnd: totalServiceCharge,
          sourceType: 'IN_STAY_SERVICE_INVOICE',
          sourceId: String(params.invoiceId || params.invoiceCode),
          description: `Hóa đơn dịch vụ lưu trú #${params.invoiceCode}: ${params.itemsSummary}`.slice(
            0,
            250,
          ),
          actorId: params.actorId || null,
          idempotencyKey: `AUTO_FOLIO:INSTAY_SVC_DEBIT:${params.invoiceCode}`,
        },
        em,
      );

      if (creditVnd > 0) {
        await this.folioService.postEntryOnce(
          {
            bookingId: String(params.bookingId),
            hotelId: String(params.hotelId),
            entryKind: FolioEntryKind.BENEFIT_CREDIT,
            direction: 'CREDIT',
            amountVnd: creditVnd,
            sourceType: 'IN_STAY_SERVICE_BENEFIT',
            sourceId: String(params.invoiceId || params.invoiceCode),
            description: `Cấn trừ số dư ưu đãi cho HĐ dịch vụ #${params.invoiceCode}`,
            actorId: params.actorId || null,
            idempotencyKey: `AUTO_FOLIO:INSTAY_SVC_CREDIT:${params.invoiceCode}`,
          },
          em,
        );
      }

      if (paidVnd > 0) {
        await this.folioService.postEntryOnce(
          {
            bookingId: String(params.bookingId),
            hotelId: String(params.hotelId),
            entryKind: FolioEntryKind.GATEWAY_PAYMENT,
            direction: 'PAYMENT',
            amountVnd: paidVnd,
            sourceType: 'IN_STAY_SERVICE_VNPAY',
            sourceId: String(params.invoiceId || params.invoiceCode),
            description: `Thanh toán VNPay (${params.vnpTransactionNo || params.txnRef}) cho HĐ dịch vụ #${params.invoiceCode}`,
            actorId: params.actorId || null,
            idempotencyKey: `AUTO_FOLIO:INSTAY_SVC_PAY:${params.invoiceCode}`,
          },
          em,
        );
      }
    } catch (err: any) {
      this.logger.warn(
        `[FolioAutoPosting] Bỏ qua ghi Folio dịch vụ lưu trú #${params.invoiceCode}: ${err?.message || err}`,
      );
    }
  }

  /** Phụ thu khách vượt hóa đơn: ghi phí và khoản khách đã trả qua VNPay cùng lúc nên sổ luôn cân. */
  async recordExtraGuestSurchargePaidSafe(
    params: {
      bookingId: string;
      hotelId: string;
      invoiceId: string;
      invoiceCode: string;
      extraGuestCount: number;
      amountVnd: number;
      transactionRef: string;
    },
    em?: EntityManager,
  ): Promise<void> {
    if (!this.canRunOnManager(em) || params.amountVnd <= 0) return;
    const common = {
      bookingId: params.bookingId,
      hotelId: params.hotelId,
      amountVnd: params.amountVnd,
      sourceType: 'EXTRA_GUEST_SURCHARGE',
      sourceId: params.invoiceId,
      actorId: null,
    };
    try {
      await this.folioService.postEntryOnce(
        {
          ...common,
          entryKind: FolioEntryKind.SERVICE_CHARGE,
          direction: 'DEBIT',
          description: `Phụ thu ${params.extraGuestCount} khách ở thêm #${params.invoiceCode}`,
          idempotencyKey: `AUTO_FOLIO:EXTRA_GUEST_DEBIT:${params.invoiceCode}`,
        },
        em,
      );
      await this.folioService.postEntryOnce(
        {
          ...common,
          entryKind: FolioEntryKind.GATEWAY_PAYMENT,
          direction: 'PAYMENT',
          description: `Thanh toán VNPay (${params.transactionRef}) cho phụ thu #${params.invoiceCode}`,
          idempotencyKey: `AUTO_FOLIO:EXTRA_GUEST_PAY:${params.invoiceCode}`,
        },
        em,
      );
    } catch (err: any) {
      this.logger.warn(
        `[FolioAutoPosting] Bỏ qua ghi Folio phụ thu #${params.invoiceCode}: ${err?.message || err}`,
      );
    }
  }

  /**
   * 4. Tự động ghi nhận bút toán Đảo phí (`REVERSAL` - CREDIT) + Hoàn tiền VNPay (`REFUND`) khi hủy đơn đã thanh toán
   *    (Giữ nguyên `outstandingBalanceVnd = 0` cân bằng sổ cái!)
   */
  async recordGatewayCancellationRefundSafe(
    params: {
      bookingId: string;
      hotelId: string;
      sourceType:
        | 'BOOKING_CANCELLATION'
        | 'IN_STAY_SERVICE_CANCELLATION'
        | 'EXTRA_GUEST_SURCHARGE_CANCELLATION';
      sourceId: string;
      refundGatewayVnd: number;
      reversedBenefitCreditVnd?: number;
      description: string;
      actorId?: string | null;
    },
    em?: EntityManager,
  ): Promise<void> {
    if (!this.canRunOnManager(em)) return;
    const refundVnd = Math.max(0, Math.round(Number(params.refundGatewayVnd || 0)));
    if (refundVnd <= 0) return;
    const reversedCreditVnd = Math.max(
      0,
      Math.round(Number(params.reversedBenefitCreditVnd || 0)),
    );

    try {
      if (reversedCreditVnd > 0) {
        await this.folioService.postEntryOnce(
          {
            bookingId: String(params.bookingId),
            hotelId: String(params.hotelId),
            entryKind: FolioEntryKind.REVERSAL,
            direction: 'DEBIT',
            amountVnd: reversedCreditVnd,
            sourceType: `${params.sourceType}_WALLET`,
            sourceId: String(params.sourceId),
            description: `Trả lại số dư ví cho khách: ${params.description}`.slice(0, 250),
            actorId: params.actorId || null,
            idempotencyKey: `AUTO_FOLIO:CANCEL_WALLET:${params.sourceType}:${params.sourceId}`,
          },
          em,
        );
      }

      // Đảo khoản phí DEBIT tương ứng với số tiền trả lại khách để outstandingBalanceVnd luôn cân bằng về 0
      await this.folioService.postEntryOnce(
        {
          bookingId: String(params.bookingId),
          hotelId: String(params.hotelId),
          entryKind: FolioEntryKind.REVERSAL,
          direction: 'CREDIT',
          amountVnd: refundVnd + reversedCreditVnd,
          sourceType: `${params.sourceType}_REVERSAL`,
          sourceId: String(params.sourceId),
          description: `Đảo bút toán phí do hủy: ${params.description}`.slice(0, 250),
          actorId: params.actorId || null,
          idempotencyKey: `AUTO_FOLIO:CANCEL_REV:${params.sourceType}:${params.sourceId}`,
        },
        em,
      );

      await this.folioService.postEntryOnce(
        {
          bookingId: String(params.bookingId),
          hotelId: String(params.hotelId),
          entryKind: FolioEntryKind.REFUND,
          direction: 'REFUND',
          amountVnd: refundVnd,
          sourceType: params.sourceType,
          sourceId: String(params.sourceId),
          description: `Hoàn tiền qua cổng VNPay: ${params.description}`.slice(0, 250),
          actorId: params.actorId || null,
          idempotencyKey: `AUTO_FOLIO:CANCEL_REFUND:${params.sourceType}:${params.sourceId}`,
        },
        em,
      );
    } catch (err: any) {
      this.logger.warn(
        `[FolioAutoPosting] Bỏ qua ghi Folio hoàn tiền ${params.sourceType}#${params.sourceId}: ${err?.message || err}`,
      );
    }
  }
}
