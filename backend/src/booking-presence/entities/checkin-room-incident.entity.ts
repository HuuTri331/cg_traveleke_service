import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum CheckInIncidentCategory {
  AC_ELECTRICAL = 'AC_ELECTRICAL',
  PLUMBING_WATER = 'PLUMBING_WATER',
  FURNITURE_EQUIPMENT = 'FURNITURE_EQUIPMENT',
  HYGIENE_ODOR = 'HYGIENE_ODOR',
  SAFETY_LOCK = 'SAFETY_LOCK',
  OTHER = 'OTHER',
}

export enum CheckInIncidentSeverity {
  MEDIUM = 'MEDIUM',
  HIGH = 'HIGH',
  CRITICAL = 'CRITICAL',
}

export enum CheckInRoomIncidentStatus {
  REPORTED_AWAITING_MANAGER = 'REPORTED_AWAITING_MANAGER',
  MANAGER_PAUSED_REMEDIATING = 'MANAGER_PAUSED_REMEDIATING',
  COMPENSATED_SWAPPED_CHECKED_IN = 'COMPENSATED_SWAPPED_CHECKED_IN',
  /** Hết phòng cùng hạng để đổi, khách đã đồng ý hoàn tiền; phòng lỗi vẫn khóa để sửa. */
  REFUNDED_NO_ROOM = 'REFUNDED_NO_ROOM',
  DEFECTIVE_ROOM_RESOLVED = 'DEFECTIVE_ROOM_RESOLVED',
}

@Entity('checkin_room_incidents')
@Index('ix_checkin_incidents_hotel_status', ['hotelId', 'status'])
@Index('ix_checkin_incidents_booking', ['bookingId'])
export class CheckInRoomIncident {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ name: 'hotel_id', type: 'bigint', unsigned: true })
  hotelId!: string;

  @Column({ name: 'booking_id', type: 'bigint', unsigned: true })
  bookingId!: string;

  @Column({ name: 'ticket_id', type: 'bigint', unsigned: true, nullable: true })
  ticketId!: string | null;

  @Column({ name: 'ticket_label', type: 'varchar', length: 20, nullable: true })
  ticketLabel!: string | null;

  @Column({ name: 'defective_unit_id', type: 'bigint', unsigned: true })
  defectiveUnitId!: string;

  @Column({ name: 'defective_room_number', type: 'varchar', length: 40 })
  defectiveRoomNumber!: string;

  @Column({ name: 'room_type_id', type: 'bigint', unsigned: true })
  roomTypeId!: string;

  @Column({ name: 'room_type_name', type: 'varchar', length: 150 })
  roomTypeName!: string;

  @Column({
    name: 'incident_category',
    type: 'varchar',
    length: 40,
    default: CheckInIncidentCategory.OTHER,
  })
  incidentCategory!: string;

  @Column({
    name: 'severity',
    type: 'varchar',
    length: 20,
    default: CheckInIncidentSeverity.HIGH,
  })
  severity!: CheckInIncidentSeverity;

  @Column({ name: 'incident_description', type: 'text' })
  incidentDescription!: string;

  @Column({
    name: 'status',
    type: 'varchar',
    length: 45,
    default: CheckInRoomIncidentStatus.REPORTED_AWAITING_MANAGER,
  })
  status!: CheckInRoomIncidentStatus;

  @Column({ name: 'reported_by_staff_id', type: 'bigint', unsigned: true })
  reportedByStaffId!: string;

  @Column({ name: 'reported_at', type: 'datetime' })
  reportedAt!: Date;

  @Column({ name: 'manager_reviewed_by_id', type: 'bigint', unsigned: true, nullable: true })
  managerReviewedById!: string | null;

  @Column({ name: 'manager_reviewed_at', type: 'datetime', nullable: true })
  managerReviewedAt!: Date | null;

  @Column({ name: 'manager_remediation_note', type: 'text', nullable: true })
  managerRemediationNote!: string | null;

  @Column({ name: 'substitute_unit_id', type: 'bigint', unsigned: true, nullable: true })
  substituteUnitId!: string | null;

  @Column({ name: 'substitute_room_number', type: 'varchar', length: 40, nullable: true })
  substituteRoomNumber!: string | null;

  @Column({ name: 'substitute_room_type_id', type: 'bigint', unsigned: true, nullable: true })
  substituteRoomTypeId!: string | null;

  @Column({ name: 'substitute_room_type_name', type: 'varchar', length: 150, nullable: true })
  substituteRoomTypeName!: string | null;

  @Column({ name: 'compensated_swapped_by_id', type: 'bigint', unsigned: true, nullable: true })
  compensatedSwappedById!: string | null;

  @Column({ name: 'compensated_swapped_at', type: 'datetime', nullable: true })
  compensatedSwappedAt!: Date | null;

  @Column({ name: 'defective_resolved_by_id', type: 'bigint', unsigned: true, nullable: true })
  defectiveResolvedById!: string | null;

  @Column({ name: 'defective_resolved_at', type: 'datetime', nullable: true })
  defectiveResolvedAt!: Date | null;

  @Column({ name: 'resolution_note', type: 'text', nullable: true })
  resolutionNote!: string | null;

  @Column({ name: 'remediation_task_id', type: 'bigint', unsigned: true, nullable: true })
  remediationTaskId!: string | null;

  @Column({ name: 'command_id', type: 'varchar', length: 120, nullable: true })
  commandId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt!: Date;
}
