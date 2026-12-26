import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum WalletUsageStatus {
  /** Đã trừ khỏi số dư, chờ khách trả xong phần còn lại qua VNPay. */
  HELD = 'HELD',
  /** Đơn đã thanh toán, phần tiền ví đã dùng thật. */
  CAPTURED = 'CAPTURED',
  /** Lượt thanh toán không thành, tiền đã về lại ví. */
  RELEASED = 'RELEASED',
}

/** Một phần tiền ví dùng để giảm hóa đơn của một đơn đặt phòng. */
@Entity('booking_wallet_usages')
@Index('ix_wallet_usage_booking', ['bookingId', 'status'])
@Index('ix_wallet_usage_user', ['userId', 'status'])
@Index('ix_wallet_usage_txn', ['txnRef'])
export class BookingWalletUsage {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ name: 'booking_id', type: 'bigint', unsigned: true })
  bookingId!: string;

  @Column({ name: 'user_id', type: 'bigint', unsigned: true })
  userId!: string;

  /** Khoản tiền bù (`booking_benefit_accounts`) mà phần này lấy ra. */
  @Column({ name: 'account_id', type: 'bigint', unsigned: true })
  accountId!: string;

  @Column({ name: 'txn_ref', type: 'varchar', length: 100 })
  txnRef!: string;

  @Column({ type: 'decimal', precision: 15, scale: 2 })
  amount!: string;

  /** Phần đã trả lại ví khi khách hủy vé. */
  @Column({ name: 'returned_amount', type: 'decimal', precision: 15, scale: 2, default: 0 })
  returnedAmount!: string;

  @Column({ type: 'varchar', length: 20, default: WalletUsageStatus.HELD })
  status!: WalletUsageStatus;

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt!: Date;
}
