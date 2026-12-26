import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';

/** Bảo đảm database đang chạy có bảng ghi tiền ví dùng cho đơn đặt phòng (bản SQL đầy đủ nằm trong chuyendetotnghiep.sql). */
@Injectable()
export class CustomerWalletSchemaService implements OnModuleInit {
  private readonly logger = new Logger(CustomerWalletSchemaService.name);

  constructor(private readonly dataSource: DataSource) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS booking_wallet_usages (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          booking_id BIGINT UNSIGNED NOT NULL,
          user_id BIGINT UNSIGNED NOT NULL,
          account_id BIGINT UNSIGNED NOT NULL,
          txn_ref VARCHAR(100) NOT NULL,
          amount DECIMAL(15,2) NOT NULL,
          returned_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
          status VARCHAR(20) NOT NULL DEFAULT 'HELD',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY ix_wallet_usage_booking (booking_id, status),
          KEY ix_wallet_usage_user (user_id, status),
          KEY ix_wallet_usage_txn (txn_ref),
          KEY ix_wallet_usage_account (account_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    } catch (err) {
      this.logger.error(
        `Không tạo được bảng dùng số dư ví: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
