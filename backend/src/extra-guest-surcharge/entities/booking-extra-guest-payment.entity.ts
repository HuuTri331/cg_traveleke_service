import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export enum ExtraGuestPaymentStatus {
  PENDING = 'PENDING',
  PAID = 'PAID',
  FAILED = 'FAILED',
  EXPIRED = 'EXPIRED',
}

export enum ExtraGuestRefundStatus {
  /** Cần trả lại khách, chưa gửi lệnh. */
  PENDING = 'PENDING',
  /** Đang gửi lệnh hoàn sang VNPay. */
  SENDING = 'SENDING',
  /** VNPay đã nhận lệnh, tiền chưa về khách. */
  ACCEPTED = 'ACCEPTED',
  /** Tiền đã về khách. */
  DONE = 'DONE',
  /** Bị từ chối, nhân viên cần gửi lại. */
  FAILED = 'FAILED',
  /** Không rõ VNPay đã nhận lệnh hay chưa, phải đối soát, không tự gửi lại để tránh hoàn trùng. */
  UNKNOWN = 'UNKNOWN',
}

/** Mỗi lần khách mở cổng VNPay là một dòng, nên tiền trả bằng đường dẫn cũ vẫn nhận ra được. */
@Entity('booking_extra_guest_payments')
@Index('ix_extra_guest_payment_invoice', ['invoiceId'])
@Index('ix_extra_guest_payment_status', ['status', 'gatewayExpireAt'])
@Index('ix_extra_guest_payment_refund', ['refundStatus'])
export class BookingExtraGuestPayment {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ name: 'invoice_id', type: 'bigint', unsigned: true })
  invoiceId!: string;

  @Column({ name: 'txn_ref', type: 'varchar', length: 100, unique: true })
  txnRef!: string;

  @Column({ type: 'decimal', precision: 15, scale: 2 })
  amount!: string;

  @Column({ type: 'varchar', length: 20, default: ExtraGuestPaymentStatus.PENDING })
  status!: ExtraGuestPaymentStatus;

  @Column({ name: 'gateway_created_at', type: 'datetime' })
  gatewayCreatedAt!: Date;

  @Column({ name: 'gateway_expire_at', type: 'datetime' })
  gatewayExpireAt!: Date;

  @Column({ name: 'vnp_transaction_no', type: 'varchar', length: 100, nullable: true })
  vnpTransactionNo!: string | null;

  @Column({ name: 'bank_code', type: 'varchar', length: 50, nullable: true })
  bankCode!: string | null;

  @Column({ name: 'paid_at', type: 'datetime', nullable: true })
  paidAt!: Date | null;

  @Column({ name: 'refund_status', type: 'varchar', length: 20, nullable: true })
  refundStatus!: ExtraGuestRefundStatus | null;

  /** Số lần đã gửi lệnh hoàn sang VNPay. */
  @Column({ name: 'refund_attempt', type: 'smallint', unsigned: true, default: 0 })
  refundAttempt!: number;

  @Column({ name: 'refund_reason', type: 'varchar', length: 500, nullable: true })
  refundReason!: string | null;

  @Column({ name: 'refund_sent_at', type: 'datetime', nullable: true })
  refundSentAt!: Date | null;

  @Column({ name: 'refund_ref', type: 'varchar', length: 160, nullable: true })
  refundRef!: string | null;

  @Column({ name: 'refund_error', type: 'varchar', length: 500, nullable: true })
  refundError!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt!: Date;
}
