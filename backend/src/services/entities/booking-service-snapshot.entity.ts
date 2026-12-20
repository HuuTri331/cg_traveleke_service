import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ServiceType } from './room-service.entity';

/**
 * BookingServiceSnapshot
 * Snapshot bất biến quyền lợi và dịch vụ đã mua trên từng vé/booking tại thời điểm chốt đơn.
 * Đảm bảo kể cả khi danh mục hoặc liên kết dịch vụ của hạng phòng bị gỡ hay đổi giá về sau,
 * dữ liệu đã mua và được tặng của đơn cũ vẫn giữ nguyên 100%.
 */
@Entity('booking_service_snapshots')
export class BookingServiceSnapshot {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id: number;

  @Column({ name: 'booking_id', type: 'bigint', unsigned: true })
  bookingId: number;

  @Column({ name: 'service_id', type: 'bigint', unsigned: true })
  serviceId: number;

  @Column({ name: 'service_name', type: 'varchar', length: 200 })
  serviceName: string;

  @Column({
    name: 'service_type',
    type: 'varchar',
    length: 30,
    default: ServiceType.INCLUDED,
  })
  serviceType: ServiceType;

  @Column({
    name: 'category_name',
    type: 'varchar',
    length: 150,
    default: 'Dịch vụ phòng',
  })
  categoryName: string;

  @Column({ type: 'varchar', length: 50, default: 'lần' })
  unit: string;

  @Column({
    name: 'base_price',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
  })
  basePrice: number;

  @Column({
    name: 'unit_price',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
  })
  unitPrice?: number;

  @Column({
    name: 'quantity',
    type: 'smallint',
    unsigned: true,
    default: 0,
  })
  quantity?: number;

  @Column({
    name: 'discount_amount',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
  })
  discountAmount?: number;

  @Column({
    name: 'total_amount',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
  })
  totalAmount?: number;

  @Column({ name: 'is_complimentary', type: 'tinyint', default: 0 })
  isComplimentary: boolean;

  @Column({
    name: 'offer_mode',
    type: 'varchar',
    length: 30,
    nullable: true,
  })
  offerMode?: string | null;

  @Column({
    name: 'benefit_source',
    type: 'varchar',
    length: 30,
    nullable: true,
  })
  benefitSource?: string | null;

  @Column({
    name: 'quota_cycle',
    type: 'varchar',
    length: 20,
    nullable: true,
  })
  quotaCycle?: string | null;

  @Column({
    name: 'quota_included',
    type: 'smallint',
    unsigned: true,
    nullable: true,
  })
  quotaIncluded: number | null;

  @Column({ name: 'quota_used', type: 'smallint', unsigned: true, default: 0 })
  quotaUsed: number;

  @Column({
    name: 'quota_per_night',
    type: 'smallint',
    unsigned: true,
    nullable: true,
  })
  quotaPerNight: number | null;

  @Column({
    name: 'applied_campaign_id',
    type: 'bigint',
    unsigned: true,
    nullable: true,
  })
  appliedCampaignId?: string | number | null;

  @Column({
    name: 'applied_campaign_version',
    type: 'int',
    unsigned: true,
    nullable: true,
  })
  appliedCampaignVersion?: number | null;

  @Column({
    name: 'assignment_version',
    type: 'int',
    unsigned: true,
    default: 1,
  })
  assignmentVersion?: number;

  @Column({ type: 'varchar', length: 30, default: 'ACTIVE' })
  status: 'ACTIVE' | 'WAIVED' | 'FORFEITED';

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
