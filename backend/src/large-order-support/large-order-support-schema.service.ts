import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';

@Injectable()
export class LargeOrderSupportSchemaService implements OnModuleInit {
  private readonly logger = new Logger(LargeOrderSupportSchemaService.name);

  constructor(private readonly dataSource: DataSource) {}

  async onModuleInit(): Promise<void> {
    try {
      // Nhân viên được cử hỗ trợ người phụ trách chính của đơn trên 3 vé.
      await this.dataSource.query(
        `CREATE TABLE IF NOT EXISTS booking_support_staff (
           id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
           booking_id BIGINT UNSIGNED NOT NULL,
           hotel_id BIGINT UNSIGNED NOT NULL,
           staff_user_id BIGINT UNSIGNED NOT NULL,
           status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
           assigned_by BIGINT UNSIGNED NULL,
           reason VARCHAR(255) NULL,
           assigned_at DATETIME NOT NULL,
           ended_at DATETIME NULL,
           ended_reason VARCHAR(255) NULL,
           PRIMARY KEY (id),
           KEY ix_support_staff_booking (booking_id, status),
           KEY ix_support_staff_user (staff_user_id, status)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      );
      // Vé nào do người hỗ trợ phục vụ lưu trú, từ lúc nào đến lúc nào. Vé không có dòng nào là của người phụ trách chính.
      await this.dataSource.query(
        `CREATE TABLE IF NOT EXISTS booking_ticket_service_staff (
           id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
           booking_id BIGINT UNSIGNED NOT NULL,
           ticket_id BIGINT UNSIGNED NOT NULL,
           hotel_id BIGINT UNSIGNED NOT NULL,
           staff_user_id BIGINT UNSIGNED NOT NULL,
           assigned_by BIGINT UNSIGNED NULL,
           started_at DATETIME NOT NULL,
           ended_at DATETIME NULL,
           PRIMARY KEY (id),
           KEY ix_ticket_service_booking (booking_id, ended_at),
           KEY ix_ticket_service_ticket (ticket_id, ended_at)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      );
    } catch (err) {
      this.logger.error(
        `Không tạo được bảng hỗ trợ đơn nhiều vé: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
