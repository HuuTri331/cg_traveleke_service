import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export enum ExtraGuestInvoiceKind {
  /** Khách vượt hóa đơn ngay lúc làm thủ tục nhận phòng. */
  CHECK_IN = 'CHECK_IN',
  /** Phòng đã có khách ở, sau đó mới có người tới ở thêm. */
  IN_STAY = 'IN_STAY',
}

export interface ExtraGuestRoomAssignment {
  ticketId: string;
  ticketLabel: string;
  roomTypeName: string;
  roomNumber: string | null;
  /** Khách từ 9 tuổi ở thêm */
  adults: number;
  /** Trẻ dưới 9 tuổi ở thêm, miễn phí */
  children: number;
}

export enum ExtraGuestInvoiceStatus {
  AWAITING_PAYMENT = 'AWAITING_PAYMENT',
  PAID = 'PAID',
  CANCELLED = 'CANCELLED',
}

/** Hóa đơn phụ thu khách vượt số người trên hóa đơn gốc, luôn đính kèm một đơn đặt phòng. */
@Entity('booking_extra_guest_invoices')
@Index('ix_extra_guest_invoice_booking', ['bookingId', 'status'])
export class BookingExtraGuestInvoice {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ name: 'invoice_code', type: 'varchar', length: 60, unique: true })
  invoiceCode!: string;

  @Column({ name: 'booking_id', type: 'bigint', unsigned: true })
  bookingId!: string;

  @Column({ name: 'hotel_id', type: 'bigint', unsigned: true })
  hotelId!: string;

  @Column({ name: 'user_id', type: 'bigint', unsigned: true })
  userId!: string;

  /** Số khách trên hóa đơn gốc lúc lập phiếu. */
  @Column({ name: 'booked_guest_count', type: 'smallint', unsigned: true })
  bookedGuestCount!: number;

  /** Số khách thực tế đến nhận phòng. */
  @Column({ name: 'arrived_guest_count', type: 'smallint', unsigned: true })
  arrivedGuestCount!: number;

  /** Số khách phải trả phụ thu trong phiếu này. */
  @Column({ name: 'extra_guest_count', type: 'smallint', unsigned: true })
  extraGuestCount!: number;

  /** Loại phòng có giá thấp nhất trong đơn, dùng làm gốc tính phí. */
  @Column({ name: 'base_room_id', type: 'bigint', unsigned: true })
  baseRoomId!: string;

  @Column({ name: 'base_room_name', type: 'varchar', length: 255 })
  baseRoomName!: string;

  @Column({ name: 'price_per_night', type: 'decimal', precision: 15, scale: 2 })
  pricePerNight!: string;

  @Column({ type: 'smallint', unsigned: true })
  nights!: number;

  @Column({ name: 'fee_per_guest', type: 'decimal', precision: 15, scale: 2 })
  feePerGuest!: string;

  @Column({ name: 'total_amount', type: 'decimal', precision: 15, scale: 2 })
  totalAmount!: string;

  @Column({ type: 'varchar', length: 30, default: ExtraGuestInvoiceStatus.AWAITING_PAYMENT })
  status!: ExtraGuestInvoiceStatus;

  /** Số khách dự kiến vào từng phòng, dùng để điền sẵn khi check-in sau khi khách trả xong. */
  @Column({ name: 'ticket_guest_counts_json', type: 'json', nullable: true })
  ticketGuestCounts!: Array<{ ticketId: string; guestCount: number; childrenCount?: number }> | null;

  @Column({ type: 'varchar', length: 20, default: ExtraGuestInvoiceKind.CHECK_IN })
  kind!: ExtraGuestInvoiceKind;

  /** Khách phát sinh ở phòng nào của đơn. */
  @Column({ name: 'room_assignments_json', type: 'json', nullable: true })
  roomAssignments!: ExtraGuestRoomAssignment[] | null;

  /** Phiếu IN_STAY: lúc lễ tân xác nhận khách đã vào phòng. */
  @Column({ name: 'admitted_at', type: 'datetime', nullable: true })
  admittedAt!: Date | null;

  @Column({ name: 'admitted_by', type: 'bigint', unsigned: true, nullable: true })
  admittedBy!: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  note!: string | null;

  @Column({ name: 'created_by', type: 'bigint', unsigned: true })
  createdBy!: string;

  @Column({ name: 'created_by_name', type: 'varchar', length: 255, nullable: true })
  createdByName!: string | null;

  @Column({ name: 'paid_at', type: 'datetime', nullable: true })
  paidAt!: Date | null;

  @Column({ name: 'cancelled_by', type: 'bigint', unsigned: true, nullable: true })
  cancelledBy!: string | null;

  @Column({ name: 'cancelled_at', type: 'datetime', nullable: true })
  cancelledAt!: Date | null;

  @Column({ name: 'cancel_reason', type: 'varchar', length: 500, nullable: true })
  cancelReason!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt!: Date;
}
