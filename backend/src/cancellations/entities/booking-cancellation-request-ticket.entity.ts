import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum CancellationTicketStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

/**
 * Từng vé (VE001..VE00N) nằm trong một yêu cầu hủy & số tiền hoàn của riêng vé đó.
 * `activeTicketId` là UNIQUE: một vé chỉ có thể nằm trong đúng 1 yêu cầu đang chờ / đã duyệt,
 * nên database tự chặn việc hoàn tiền cùng một vé 2 lần. Khi bị từ chối cột này về NULL để khách gửi lại được.
 */
@Entity('booking_cancellation_request_tickets')
@Index('uq_cancel_ticket_active', ['activeTicketId'], { unique: true })
@Index('uq_cancel_ticket_request', ['requestId', 'ticketId'], { unique: true })
@Index('ix_cancel_ticket_booking', ['bookingId'])
export class BookingCancellationRequestTicket {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ name: 'request_id', type: 'bigint', unsigned: true })
  requestId!: string;

  @Column({ name: 'booking_id', type: 'bigint', unsigned: true })
  bookingId!: string;

  @Column({ name: 'ticket_id', type: 'bigint', unsigned: true })
  ticketId!: string;

  @Column({ name: 'active_ticket_id', type: 'bigint', unsigned: true, nullable: true })
  activeTicketId!: string | null;

  @Column({ name: 'ticket_label', type: 'varchar', length: 20 })
  ticketLabel!: string;

  @Column({ name: 'ticket_code', type: 'varchar', length: 64 })
  ticketCode!: string;

  @Column({ name: 'room_type_name', type: 'varchar', length: 150 })
  roomTypeName!: string;

  @Column({ name: 'refund_amount', type: 'decimal', precision: 15, scale: 2, default: 0 })
  refundAmount!: string;

  @Column({ type: 'varchar', length: 20, default: CancellationTicketStatus.PENDING })
  status!: CancellationTicketStatus;

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt!: Date;
}
