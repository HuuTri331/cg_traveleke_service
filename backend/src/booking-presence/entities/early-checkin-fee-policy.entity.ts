import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export type EarlyCheckInTierGroup = 'STANDARD' | 'DELUXE' | 'SUITE_OR_HIGHER';

@Entity('hotel_early_checkin_fee_policies')
@Index('uq_early_fee_hotel_room_type', ['hotelId', 'roomTypeId'], { unique: true })
export class HotelEarlyCheckInFeePolicy {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ name: 'hotel_id', type: 'bigint', unsigned: true })
  hotelId!: string;

  @Column({ name: 'room_type_id', type: 'bigint', unsigned: true })
  roomTypeId!: string;

  @Column({ name: 'tier_group', type: 'varchar', length: 30, default: 'STANDARD' })
  tierGroup!: EarlyCheckInTierGroup;

  @Column({ name: 'charge_early_fee', type: 'tinyint', width: 1, default: 0 })
  chargeEarlyFee!: boolean;

  @Column({
    name: 'early_fee_vnd',
    type: 'bigint',
    unsigned: true,
    default: 0,
  })
  earlyFeeVnd!: number;

  @Column({ name: 'policy_note', type: 'varchar', length: 300, nullable: true })
  policyNote!: string | null;

  @Column({ name: 'updated_by_manager_id', type: 'bigint', unsigned: true, nullable: true })
  updatedByManagerId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt!: Date;
}

@Entity('early_checkin_fee_settlements')
@Index('ix_early_fee_settlement_booking', ['bookingId'])
export class EarlyCheckInFeeSettlement {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ name: 'hotel_id', type: 'bigint', unsigned: true })
  hotelId!: string;

  @Column({ name: 'booking_id', type: 'bigint', unsigned: true })
  bookingId!: string;

  @Column({ name: 'total_fee_vnd', type: 'bigint', unsigned: true, default: 0 })
  totalFeeVnd!: number;

  @Column({ name: 'payment_method', type: 'varchar', length: 30, default: 'CASH' })
  paymentMethod!: string;

  @Column({ name: 'receipt_ref', type: 'varchar', length: 120, nullable: true })
  receiptRef!: string | null;

  @Column({ name: 'waived_by_manager', type: 'tinyint', width: 1, default: 0 })
  waivedByManager!: boolean;

  @Column({ name: 'waiver_reason', type: 'varchar', length: 300, nullable: true })
  waiverReason!: string | null;

  @Column({ name: 'line_items_json', type: 'simple-json', nullable: true })
  lineItemsJson!: Array<{
    ticketLabel: string | null;
    roomTypeId: string;
    roomTypeName: string;
    tierGroup: EarlyCheckInTierGroup;
    feeVnd: number;
  }> | null;

  @Column({ name: 'collected_by_staff_id', type: 'bigint', unsigned: true })
  collectedByStaffId!: string;

  @Column({ name: 'operator_role_mode', type: 'varchar', length: 40 })
  operatorRoleMode!: string;

  @Column({ name: 'collected_at', type: 'datetime' })
  collectedAt!: Date;

  @Column({ name: 'command_id', type: 'varchar', length: 120, nullable: true })
  commandId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;
}
