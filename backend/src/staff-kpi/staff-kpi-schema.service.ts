import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';

/**
 * Điểm cộng dồn không còn giới hạn ở 100 nên cột DECIMAL(5,2) cũ (tối đa 999.99) có thể tràn.
 * Chỉ nới rộng cột trên database đang chạy, không đụng tới dữ liệu.
 */
@Injectable()
export class StaffKpiSchemaService implements OnModuleInit {
  private readonly logger = new Logger(StaffKpiSchemaService.name);

  constructor(private readonly dataSource: DataSource) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.widenScoreColumn('staff_kpi_period_scores', 'total_score');
      await this.widenScoreColumn('staff_kpi_metric_scores', 'score');
    } catch (err) {
      this.logger.error(
        `Không nới rộng được cột điểm KPI: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async widenScoreColumn(table: string, column: string): Promise<void> {
    const rows: unknown = await this.dataSource.query(
      `SELECT NUMERIC_PRECISION AS numericPrecision FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [table, column],
    );
    const info = Array.isArray(rows) ? (rows[0] as { numericPrecision?: number }) : undefined;
    if (!info || Number(info.numericPrecision) >= 12) return;
    await this.dataSource.query(
      `ALTER TABLE ${table} MODIFY COLUMN ${column} DECIMAL(12,2) NOT NULL DEFAULT 0.00`,
    );
  }
}
