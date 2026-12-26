import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Vòng đời một lệnh hoàn tiền gửi sang VNPay:
 * QUEUED   : đã duyệt, chưa gửi sang cổng
 * SENDING  : đang gọi cổng (có lease; quá hạn lease nghĩa là tiến trình chết giữa chừng)
 * ACCEPTED : VNPay đã NHẬN lệnh nhưng tiền CHƯA về tài khoản khách (mã 05 / 06 / 01)
 * UNKNOWN  : không biết VNPay đã nhận lệnh hay chưa (rớt mạng, timeout) -> phải đối soát, cấm gửi lại mù
 * SETTLED  : tiền đã về tài khoản khách. Trạng thái DUY NHẤT được phép báo "hoàn tiền thành công"
 * REJECTED : VNPay từ chối dứt khoát, khách chưa nhận được tiền -> nhân viên phải xử lý
 */
export enum RefundOrderStatus {
  QUEUED = 'QUEUED',
  SENDING = 'SENDING',
  ACCEPTED = 'ACCEPTED',
  UNKNOWN = 'UNKNOWN',
  SETTLED = 'SETTLED',
  REJECTED = 'REJECTED',
}

@Entity('booking_refund_orders')
@Index('uq_refund_order_idempotency', ['idempotencyKey'], { unique: true })
@Index('ix_refund_order_request', ['requestId'])
@Index('ix_refund_order_payment', ['paymentId', 'status'])
@Index('ix_refund_order_due', ['status', 'nextAttemptAt'])
export class BookingRefundOrder {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ name: 'idempotency_key', type: 'varchar', length: 160 })
  idempotencyKey!: string;

  /** Yêu cầu hủy sinh ra lệnh này (null khi hoàn do thu trùng / hết phòng / Admin). */
  @Column({ name: 'request_id', type: 'bigint', unsigned: true, nullable: true })
  requestId!: string | null;

  @Column({ name: 'booking_id', type: 'bigint', unsigned: true })
  bookingId!: string;

  @Column({ name: 'payment_id', type: 'bigint', unsigned: true })
  paymentId!: string;

  @Column({ name: 'txn_ref', type: 'varchar', length: 100 })
  txnRef!: string;

  @Column({ type: 'decimal', precision: 15, scale: 2 })
  amount!: string;

  @Column({ type: 'varchar', length: 500, nullable: true })
  reason!: string | null;

  @Column({ type: 'varchar', length: 20, default: RefundOrderStatus.QUEUED })
  status!: RefundOrderStatus;

  /** Tăng lên khi VNPay đã từ chối dứt khoát và cần gửi một yêu cầu MỚI (mã yêu cầu mới). */
  @Column({ type: 'int', unsigned: true, default: 1 })
  generation!: number;

  @Column({ name: 'send_count', type: 'int', unsigned: true, default: 0 })
  sendCount!: number;

  @Column({ name: 'query_count', type: 'int', unsigned: true, default: 0 })
  queryCount!: number;

  /** Đã từng có lần gửi không rõ kết quả trong generation hiện tại. */
  @Column({ name: 'had_unknown_send', type: 'tinyint', default: 0 })
  hadUnknownSend!: number;

  @Column({ name: 'needs_staff', type: 'tinyint', default: 0 })
  needsStaff!: number;

  @Column({ name: 'lease_token', type: 'varchar', length: 40, nullable: true })
  leaseToken!: string | null;

  @Column({ name: 'lease_until', type: 'datetime', nullable: true })
  leaseUntil!: Date | null;

  @Column({ name: 'next_attempt_at', type: 'datetime', nullable: true })
  nextAttemptAt!: Date | null;

  @Column({ name: 'last_sent_at', type: 'datetime', nullable: true })
  lastSentAt!: Date | null;

  @Column({ name: 'provider_ref', type: 'varchar', length: 100, nullable: true })
  providerRef!: string | null;

  @Column({ name: 'gateway_response_code', type: 'varchar', length: 10, nullable: true })
  gatewayResponseCode!: string | null;

  @Column({ name: 'gateway_status', type: 'varchar', length: 10, nullable: true })
  gatewayStatus!: string | null;

  @Column({ name: 'accepted_at', type: 'datetime', nullable: true })
  acceptedAt!: Date | null;

  @Column({ name: 'settled_at', type: 'datetime', nullable: true })
  settledAt!: Date | null;

  /** Nhân viên xác nhận thủ công (null khi hệ thống tự đối soát). */
  @Column({ name: 'settled_by', type: 'bigint', unsigned: true, nullable: true })
  settledBy!: string | null;

  @Column({ name: 'staff_note', type: 'varchar', length: 500, nullable: true })
  staffNote!: string | null;

  @Column({ name: 'last_error', type: 'varchar', length: 500, nullable: true })
  lastError!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt!: Date;
}
