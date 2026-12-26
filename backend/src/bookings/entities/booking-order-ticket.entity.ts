import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum OrderTicketStatus {
  PAYMENT_PENDING = 'PAYMENT_PENDING',
  ISSUED_PENDING_CHECKIN = 'ISSUED_PENDING_CHECKIN',
  ARRIVED_WAITING_CLEANING = 'ARRIVED_WAITING_CLEANING',
  CHECKED_IN = 'CHECKED_IN',
  CHECKED_OUT = 'CHECKED_OUT',
  CANCELLED = 'CANCELLED',
}

export interface OrderTicketServiceSnapshotItem {
  serviceId: string;
  serviceName: string;
  unit: string;
  offerMode: string;
  includedUnits: number;
  paidExtraUnits: number;
  unitPrice: number;
  grossAmount: number;
  discountAmount: number;
  netAmount: number;
}

@Entity('booking_order_tickets')
@Index('uq_order_ticket_code', ['ticketCode'], { unique: true })
@Index('uq_order_ticket_booking_seq', ['bookingId', 'ticketIndex'], { unique: true })
@Index('ix_order_tickets_hotel_status', ['hotelId', 'ticketStatus'])
@Index('ix_order_tickets_allocated_unit', ['allocatedUnitId', 'ticketStatus'])
export class BookingOrderTicket {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ name: 'booking_id', type: 'bigint', unsigned: true })
  bookingId!: string;

  @Column({ name: 'booking_room_id', type: 'bigint', unsigned: true, nullable: true })
  bookingRoomId!: string | null;

  @Column({ name: 'hotel_id', type: 'bigint', unsigned: true })
  hotelId!: string;

  @Column({ name: 'ticket_index', type: 'smallint', unsigned: true })
  ticketIndex!: number;

  @Column({ name: 'ticket_label', type: 'varchar', length: 20 })
  ticketLabel!: string;

  @Column({ name: 'ticket_code', type: 'varchar', length: 64 })
  ticketCode!: string;

  @Column({ name: 'room_type_id', type: 'bigint', unsigned: true })
  roomTypeId!: string;

  @Column({ name: 'room_type_name', type: 'varchar', length: 150 })
  roomTypeName!: string;

  @Column({ name: 'allocated_unit_id', type: 'bigint', unsigned: true, nullable: true })
  allocatedUnitId!: string | null;

  @Column({ name: 'allocated_room_number', type: 'varchar', length: 40, nullable: true })
  allocatedRoomNumber!: string | null;

  @Column({ name: 'adults_count', type: 'smallint', unsigned: true, default: 2 })
  adultsCount!: number;

  @Column({ name: 'children_count', type: 'smallint', unsigned: true, default: 0 })
  childrenCount!: number;

  @Column({ name: 'guest_name', type: 'varchar', length: 150, nullable: true })
  guestName!: string | null;

  @Column({ name: 'room_gross_amount', type: 'decimal', precision: 15, scale: 2, default: 0 })
  roomGrossAmount!: string;

  @Column({ name: 'room_discount_amount', type: 'decimal', precision: 15, scale: 2, default: 0 })
  roomDiscountAmount!: string;

  @Column({ name: 'room_net_amount', type: 'decimal', precision: 15, scale: 2, default: 0 })
  roomNetAmount!: string;

  @Column({ name: 'service_gross_amount', type: 'decimal', precision: 15, scale: 2, default: 0 })
  serviceGrossAmount!: string;

  @Column({ name: 'service_discount_amount', type: 'decimal', precision: 15, scale: 2, default: 0 })
  serviceDiscountAmount!: string;

  @Column({ name: 'service_net_amount', type: 'decimal', precision: 15, scale: 2, default: 0 })
  serviceNetAmount!: string;

  @Column({ name: 'allocated_payable_amount', type: 'decimal', precision: 15, scale: 2, default: 0 })
  allocatedPayableAmount!: string;

  @Column({ name: 'services_json', type: 'simple-json', nullable: true })
  servicesJson!: OrderTicketServiceSnapshotItem[] | null;

  @Column({
    name: 'ticket_status',
    type: 'varchar',
    length: 35,
    default: OrderTicketStatus.PAYMENT_PENDING,
  })
  ticketStatus!: OrderTicketStatus;

  @Column({ name: 'arrived_waiting_at', type: 'datetime', nullable: true })
  arrivedWaitingAt!: Date | null;

  @Column({ name: 'checked_in_at', type: 'datetime', nullable: true })
  checkedInAt!: Date | null;

  @Column({ name: 'checked_in_by', type: 'bigint', unsigned: true, nullable: true })
  checkedInBy!: string | null;

  /** Số khách thực tế vào ở phòng này; null = đơn cũ chưa ghi, tính theo số khách đã đặt */
  @Column({ name: 'checked_in_guest_count', type: 'smallint', unsigned: true, nullable: true })
  checkedInGuestCount!: number | null;

  /** Trong số khách thực tế, bao nhiêu bé dưới 9 tuổi (miễn phí, ở cùng người lớn). */
  @Column({ name: 'checked_in_children_count', type: 'smallint', unsigned: true, nullable: true })
  checkedInChildrenCount!: number | null;

  @Column({ name: 'checked_out_at', type: 'datetime', nullable: true })
  checkedOutAt!: Date | null;

  @Column({ name: 'checked_out_by', type: 'bigint', unsigned: true, nullable: true })
  checkedOutBy!: string | null;

  @Column({ name: 'cleaning_task_id', type: 'bigint', unsigned: true, nullable: true })
  cleaningTaskId!: string | null;

  @Column({ name: 'last_command_id', type: 'varchar', length: 100, nullable: true })
  lastCommandId!: string | null;

  @Column({ name: 'version', type: 'int', unsigned: true, default: 1 })
  version!: number;

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt!: Date;
}
