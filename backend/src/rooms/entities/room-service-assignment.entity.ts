import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { Room } from './room.entity';
import { RoomService } from '../../services/entities/room-service.entity';
import type {
  RoomServiceOfferMode,
  RoomServiceQuotaCycle,
} from '../room-service-tier-policy';

@Entity('room_service_assignments')
export class RoomServiceAssignment {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id: number;

  @Column({ name: 'room_id', type: 'bigint', unsigned: true })
  roomId: number;

  @Column({ name: 'service_id', type: 'bigint', unsigned: true })
  serviceId: number;

  @Column({ name: 'is_complimentary', type: 'tinyint', default: 1 })
  isComplimentary: boolean;

  @Column({
    name: 'offer_mode',
    type: 'varchar',
    length: 30,
    default: 'PAID_ADDON',
  })
  offerMode?: RoomServiceOfferMode;

  @Column({
    name: 'included_quantity',
    type: 'smallint',
    unsigned: true,
    nullable: true,
  })
  includedQuantity?: number | null;

  @Column({
    name: 'quota_cycle',
    type: 'varchar',
    length: 20,
    nullable: true,
  })
  quotaCycle?: RoomServiceQuotaCycle | null;

  @Column({
    name: 'allow_extra_purchase',
    type: 'tinyint',
    default: 0,
  })
  allowExtraPurchase?: boolean;

  @Column({
    name: 'custom_price',
    type: 'decimal',
    precision: 12,
    scale: 2,
    nullable: true,
  })
  customPrice: number | null;

  @Column({
    name: 'max_quantity_override',
    type: 'smallint',
    unsigned: true,
    nullable: true,
  })
  maxQuantityOverride?: number | null;

  @Column({
    name: 'version',
    type: 'int',
    unsigned: true,
    default: 1,
  })
  version?: number;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt?: Date;

  @ManyToOne(() => Room, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'room_id' })
  room?: Room;

  @ManyToOne(() => RoomService, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'service_id' })
  service?: RoomService;
}
