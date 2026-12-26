import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';

/**
 * Bảo đảm database đang chạy có đủ bảng cho luồng hủy theo vé & sổ lệnh hoàn tiền
 * (cùng cách với RoomServiceTierSchemaService; bản SQL đầy đủ nằm trong chuyendetotnghiep.sql).
 */
@Injectable()
export class CancellationSchemaService implements OnModuleInit {
  private readonly logger = new Logger(CancellationSchemaService.name);

  constructor(private readonly dataSource: DataSource) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS booking_cancellation_request_tickets (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          request_id BIGINT UNSIGNED NOT NULL,
          booking_id BIGINT UNSIGNED NOT NULL,
          ticket_id BIGINT UNSIGNED NOT NULL,
          active_ticket_id BIGINT UNSIGNED DEFAULT NULL,
          ticket_label VARCHAR(20) NOT NULL,
          ticket_code VARCHAR(64) NOT NULL,
          room_type_name VARCHAR(150) NOT NULL,
          refund_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
          status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_cancel_ticket_active (active_ticket_id),
          UNIQUE KEY uq_cancel_ticket_request (request_id, ticket_id),
          KEY ix_cancel_ticket_booking (booking_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS booking_refund_orders (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          idempotency_key VARCHAR(160) NOT NULL,
          request_id BIGINT UNSIGNED DEFAULT NULL,
          booking_id BIGINT UNSIGNED NOT NULL,
          payment_id BIGINT UNSIGNED NOT NULL,
          txn_ref VARCHAR(100) NOT NULL,
          amount DECIMAL(15,2) NOT NULL,
          reason VARCHAR(500) DEFAULT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'QUEUED',
          generation INT UNSIGNED NOT NULL DEFAULT 1,
          send_count INT UNSIGNED NOT NULL DEFAULT 0,
          query_count INT UNSIGNED NOT NULL DEFAULT 0,
          had_unknown_send TINYINT NOT NULL DEFAULT 0,
          needs_staff TINYINT NOT NULL DEFAULT 0,
          lease_token VARCHAR(40) DEFAULT NULL,
          lease_until DATETIME DEFAULT NULL,
          next_attempt_at DATETIME DEFAULT NULL,
          last_sent_at DATETIME DEFAULT NULL,
          provider_ref VARCHAR(100) DEFAULT NULL,
          gateway_response_code VARCHAR(10) DEFAULT NULL,
          gateway_status VARCHAR(10) DEFAULT NULL,
          accepted_at DATETIME DEFAULT NULL,
          settled_at DATETIME DEFAULT NULL,
          settled_by BIGINT UNSIGNED DEFAULT NULL,
          staff_note VARCHAR(500) DEFAULT NULL,
          last_error VARCHAR(500) DEFAULT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_refund_order_idempotency (idempotency_key),
          KEY ix_refund_order_request (request_id),
          KEY ix_refund_order_payment (payment_id, status),
          KEY ix_refund_order_due (status, next_attempt_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

      const columns = [
        ['scope', `VARCHAR(10) NOT NULL DEFAULT 'FULL' AFTER requester_type`],
        ['room_incident_id', 'BIGINT UNSIGNED DEFAULT NULL AFTER scope'],
      ];
      for (const [name, definition] of columns) {
        const [column] = await this.dataSource.query(
          `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = 'booking_cancellation_requests' AND COLUMN_NAME = ?`,
          [name],
        );
        if (Number(column?.cnt ?? 0) === 0) {
          await this.dataSource.query(
            `ALTER TABLE booking_cancellation_requests ADD COLUMN ${name} ${definition}`,
          );
        }
      }
    } catch (err) {
      this.logger.error(
        `Không tạo được bảng cho luồng hủy vé & hoàn tiền: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
