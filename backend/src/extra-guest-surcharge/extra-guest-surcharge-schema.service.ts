import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';

/** Bảo đảm database đang chạy có bảng phụ thu khách vượt (bản SQL đầy đủ nằm trong chuyendetotnghiep.sql). */
@Injectable()
export class ExtraGuestSurchargeSchemaService implements OnModuleInit {
  private readonly logger = new Logger(ExtraGuestSurchargeSchemaService.name);

  constructor(private readonly dataSource: DataSource) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS booking_extra_guest_invoices (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          invoice_code VARCHAR(60) NOT NULL,
          booking_id BIGINT UNSIGNED NOT NULL,
          hotel_id BIGINT UNSIGNED NOT NULL,
          user_id BIGINT UNSIGNED NOT NULL,
          booked_guest_count SMALLINT UNSIGNED NOT NULL,
          arrived_guest_count SMALLINT UNSIGNED NOT NULL,
          extra_guest_count SMALLINT UNSIGNED NOT NULL,
          base_room_id BIGINT UNSIGNED NOT NULL,
          base_room_name VARCHAR(255) NOT NULL,
          price_per_night DECIMAL(15,2) NOT NULL,
          nights SMALLINT UNSIGNED NOT NULL,
          fee_per_guest DECIMAL(15,2) NOT NULL,
          total_amount DECIMAL(15,2) NOT NULL,
          status VARCHAR(30) NOT NULL DEFAULT 'AWAITING_PAYMENT',
          ticket_guest_counts_json JSON NULL,
          kind VARCHAR(20) NOT NULL DEFAULT 'CHECK_IN',
          room_assignments_json JSON NULL,
          admitted_at DATETIME NULL,
          admitted_by BIGINT UNSIGNED NULL,
          note VARCHAR(500) NULL,
          created_by BIGINT UNSIGNED NOT NULL,
          created_by_name VARCHAR(255) NULL,
          paid_at DATETIME NULL,
          cancelled_by BIGINT UNSIGNED NULL,
          cancelled_at DATETIME NULL,
          cancel_reason VARCHAR(500) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_extra_guest_invoice_code (invoice_code),
          KEY ix_extra_guest_invoice_booking (booking_id, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS booking_extra_guest_payments (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          invoice_id BIGINT UNSIGNED NOT NULL,
          txn_ref VARCHAR(100) NOT NULL,
          amount DECIMAL(15,2) NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
          gateway_created_at DATETIME NOT NULL,
          gateway_expire_at DATETIME NOT NULL,
          vnp_transaction_no VARCHAR(100) NULL,
          bank_code VARCHAR(50) NULL,
          paid_at DATETIME NULL,
          refund_status VARCHAR(20) NULL,
          refund_attempt SMALLINT UNSIGNED NOT NULL DEFAULT 0,
          refund_reason VARCHAR(500) NULL,
          refund_sent_at DATETIME NULL,
          refund_ref VARCHAR(160) NULL,
          refund_error VARCHAR(500) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_extra_guest_payment_txn (txn_ref),
          KEY ix_extra_guest_payment_invoice (invoice_id),
          KEY ix_extra_guest_payment_status (status, gateway_expire_at),
          KEY ix_extra_guest_payment_refund (refund_status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      // Bảng tạo từ phiên bản trước chưa có các cột này
      await this.ensureInvoiceColumn('kind', `VARCHAR(20) NOT NULL DEFAULT 'CHECK_IN'`);
      await this.ensureInvoiceColumn('room_assignments_json', 'JSON NULL');
      await this.ensureInvoiceColumn('admitted_at', 'DATETIME NULL');
      await this.ensureInvoiceColumn('admitted_by', 'BIGINT UNSIGNED NULL');
    } catch (err) {
      this.logger.error(
        `Không tạo được bảng phụ thu khách vượt: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async ensureInvoiceColumn(name: string, definition: string): Promise<void> {
    const found = await this.dataSource.query(
      `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'booking_extra_guest_invoices' AND COLUMN_NAME = ?`,
      [name],
    );
    if (found.length === 0) {
      await this.dataSource.query(
        `ALTER TABLE booking_extra_guest_invoices ADD COLUMN ${name} ${definition}`,
      );
    }
  }
}
