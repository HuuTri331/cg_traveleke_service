import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { StaffKpiPeriodScore } from './staff-kpi-period-score.entity';

/** Kết quả của một trong 4 tiêu chí: số ca × điểm mỗi ca. */
@Entity('staff_kpi_metric_scores')
@Index('ix_metric_period_score', ['periodScoreId'])
export class StaffKpiMetricScore {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id!: string;

  @Column({ name: 'period_score_id', type: 'bigint', unsigned: true })
  periodScoreId!: string;

  @ManyToOne(() => StaffKpiPeriodScore, (score) => score.metrics, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'period_score_id' })
  periodScore!: StaffKpiPeriodScore;

  @Column({ name: 'metric_code', type: 'varchar', length: 50 })
  metricCode!: string;

  /** Điểm cho mỗi ca. */
  @Column({ type: 'decimal', precision: 5, scale: 2 })
  weight!: number;

  /** Số ca đã làm trong kỳ. */
  @Column({ name: 'evidence_count', type: 'int', unsigned: true, default: 0 })
  evidenceCount!: number;

  /** Điểm cộng dồn, không giới hạn trên. */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  score!: number;
}
