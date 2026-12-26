import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';

@Injectable()
export class RoomServiceTierSchemaService implements OnModuleInit {
  private readonly logger = new Logger(RoomServiceTierSchemaService.name);

  constructor(@Optional() private readonly dataSource?: DataSource) {}

  async onModuleInit(): Promise<void> {
    if (!this.dataSource || typeof this.dataSource.query !== 'function') {
      return;
    }

    try {
      const addedMaxGuests = await this.ensureColumn(
        'rooms',
        'max_guests',
        `ALTER TABLE rooms ADD COLUMN max_guests TINYINT UNSIGNED NULL AFTER max_children`,
      );
      if (addedMaxGuests) {
        // Giữ đúng sức chứa đang bán của các hạng phòng cũ, quản lý hạ xuống sau nếu cần
        await this.dataSource.query(`UPDATE rooms SET max_guests = max_adults + max_children`);
      }
      await this.ensureColumn(
        'room_services',
        'is_global_complimentary',
        `ALTER TABLE room_services ADD COLUMN is_global_complimentary TINYINT(1) NOT NULL DEFAULT 0 AFTER is_complimentary`,
      );

      await this.ensureColumn(
        'hotel_business_settings',
        'min_included_services',
        `ALTER TABLE hotel_business_settings ADD COLUMN min_included_services TINYINT UNSIGNED NOT NULL DEFAULT 3 AFTER free_late_checkout_minutes`,
      );

      const addedOfferMode = await this.ensureColumn(
        'room_service_assignments',
        'offer_mode',
        `ALTER TABLE room_service_assignments ADD COLUMN offer_mode VARCHAR(30) NOT NULL DEFAULT 'PAID_ADDON' AFTER is_complimentary`,
      );
      await this.ensureColumn(
        'room_service_assignments',
        'included_quantity',
        `ALTER TABLE room_service_assignments ADD COLUMN included_quantity SMALLINT UNSIGNED DEFAULT NULL AFTER offer_mode`,
      );
      await this.ensureColumn(
        'room_service_assignments',
        'quota_cycle',
        `ALTER TABLE room_service_assignments ADD COLUMN quota_cycle VARCHAR(20) DEFAULT NULL AFTER included_quantity`,
      );
      await this.ensureColumn(
        'room_service_assignments',
        'allow_extra_purchase',
        `ALTER TABLE room_service_assignments ADD COLUMN allow_extra_purchase TINYINT(1) NOT NULL DEFAULT 0 AFTER quota_cycle`,
      );
      await this.ensureColumn(
        'room_service_assignments',
        'max_quantity_override',
        `ALTER TABLE room_service_assignments ADD COLUMN max_quantity_override SMALLINT UNSIGNED DEFAULT NULL AFTER custom_price`,
      );
      await this.ensureColumn(
        'room_service_assignments',
        'version',
        `ALTER TABLE room_service_assignments ADD COLUMN version INT UNSIGNED NOT NULL DEFAULT 1 AFTER max_quantity_override`,
      );
      await this.ensureColumn(
        'room_service_assignments',
        'updated_at',
        `ALTER TABLE room_service_assignments ADD COLUMN updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP AFTER created_at`,
      );

      if (addedOfferMode) {
        await this.dataSource.query(
          `UPDATE room_service_assignments
           SET offer_mode = CASE WHEN is_complimentary = 1 THEN 'INCLUDED_ALL' ELSE 'PAID_ADDON' END,
               quota_cycle = CASE WHEN is_complimentary = 1 THEN 'UNLIMITED' ELSE NULL END`,
        );
      }

      // Đồng bộ bảng booking_service_snapshots tránh lỗi NOT NULL thiếu default
      await this.ensureColumn(
        'booking_service_snapshots',
        'unit_price',
        `ALTER TABLE booking_service_snapshots ADD COLUMN unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER base_price`,
      );
      await this.ensureColumn(
        'booking_service_snapshots',
        'quantity',
        `ALTER TABLE booking_service_snapshots ADD COLUMN quantity SMALLINT UNSIGNED NOT NULL DEFAULT 0 AFTER unit_price`,
      );
      await this.ensureColumn(
        'booking_service_snapshots',
        'discount_amount',
        `ALTER TABLE booking_service_snapshots ADD COLUMN discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER quantity`,
      );
      await this.ensureColumn(
        'booking_service_snapshots',
        'total_amount',
        `ALTER TABLE booking_service_snapshots ADD COLUMN total_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER discount_amount`,
      );
      await this.ensureColumn(
        'booking_service_snapshots',
        'offer_mode',
        `ALTER TABLE booking_service_snapshots ADD COLUMN offer_mode VARCHAR(30) DEFAULT NULL AFTER is_complimentary`,
      );
      await this.ensureColumn(
        'booking_service_snapshots',
        'benefit_source',
        `ALTER TABLE booking_service_snapshots ADD COLUMN benefit_source VARCHAR(30) DEFAULT NULL AFTER offer_mode`,
      );
      await this.ensureColumn(
        'booking_service_snapshots',
        'quota_cycle',
        `ALTER TABLE booking_service_snapshots ADD COLUMN quota_cycle VARCHAR(20) DEFAULT NULL AFTER benefit_source`,
      );
      await this.ensureColumn(
        'booking_service_snapshots',
        'applied_campaign_id',
        `ALTER TABLE booking_service_snapshots ADD COLUMN applied_campaign_id BIGINT UNSIGNED DEFAULT NULL AFTER quota_per_night`,
      );
      await this.ensureColumn(
        'booking_service_snapshots',
        'applied_campaign_version',
        `ALTER TABLE booking_service_snapshots ADD COLUMN applied_campaign_version INT UNSIGNED DEFAULT NULL AFTER applied_campaign_id`,
      );
      await this.ensureColumn(
        'booking_service_snapshots',
        'assignment_version',
        `ALTER TABLE booking_service_snapshots ADD COLUMN assignment_version INT UNSIGNED NOT NULL DEFAULT 1 AFTER applied_campaign_version`,
      );

      // Bảo đảm category_name, unit_price, total_amount có giá trị mặc định an toàn nếu bảng được tạo từ SQL cũ
      await this.dataSource
        .query(
          `ALTER TABLE booking_service_snapshots
             MODIFY COLUMN category_name VARCHAR(150) NOT NULL DEFAULT 'Dịch vụ phòng',
             MODIFY COLUMN unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
             MODIFY COLUMN total_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00`,
        )
        .catch(() => undefined);

      // Bảng mã vé từng phòng thuộc cùng 1 Hóa đơn đặt phòng (VE001, VE002, VE003...)
      await this.dataSource.query(
        `CREATE TABLE IF NOT EXISTS booking_order_tickets (
           id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
           booking_id BIGINT UNSIGNED NOT NULL,
           booking_room_id BIGINT UNSIGNED NULL,
           hotel_id BIGINT UNSIGNED NOT NULL,
           ticket_index SMALLINT UNSIGNED NOT NULL,
           ticket_label VARCHAR(20) NOT NULL,
           ticket_code VARCHAR(64) NOT NULL,
           room_type_id BIGINT UNSIGNED NOT NULL,
           room_type_name VARCHAR(150) NOT NULL,
           allocated_unit_id BIGINT UNSIGNED NULL,
           allocated_room_number VARCHAR(40) NULL,
           adults_count SMALLINT UNSIGNED NOT NULL DEFAULT 2,
           children_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
           guest_name VARCHAR(150) NULL,
           room_gross_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
           room_discount_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
           room_net_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
           service_gross_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
           service_discount_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
           service_net_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
           allocated_payable_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
           services_json JSON NULL,
           ticket_status VARCHAR(35) NOT NULL DEFAULT 'PAYMENT_PENDING',
           arrived_waiting_at DATETIME NULL,
           checked_in_at DATETIME NULL,
           checked_in_by BIGINT UNSIGNED NULL,
           checked_in_guest_count SMALLINT UNSIGNED NULL,
           checked_in_children_count SMALLINT UNSIGNED NULL,
           checked_out_at DATETIME NULL,
           checked_out_by BIGINT UNSIGNED NULL,
           cleaning_task_id BIGINT UNSIGNED NULL,
           last_command_id VARCHAR(100) NULL,
           version INT UNSIGNED NOT NULL DEFAULT 1,
           created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
           updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
           PRIMARY KEY (id),
           UNIQUE KEY uq_order_ticket_code (ticket_code),
           UNIQUE KEY uq_order_ticket_booking_seq (booking_id, ticket_index),
           KEY ix_order_tickets_hotel_status (hotel_id, ticket_status),
           KEY ix_order_tickets_allocated_unit (allocated_unit_id, ticket_status)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      );

      await this.ensureColumn(
        'booking_order_tickets',
        'checked_in_guest_count',
        `ALTER TABLE booking_order_tickets ADD COLUMN checked_in_guest_count SMALLINT UNSIGNED NULL AFTER checked_in_by`,
      );
      await this.ensureColumn(
        'booking_order_tickets',
        'checked_in_children_count',
        `ALTER TABLE booking_order_tickets ADD COLUMN checked_in_children_count SMALLINT UNSIGNED NULL AFTER checked_in_guest_count`,
      );

      // Các cột theo dõi khoảng đệm vệ sinh 50 phút sau trả phòng & cảnh báo quá 70 phút
      await this.ensureColumn(
        'room_units',
        'cleaning_started_at',
        `ALTER TABLE room_units ADD COLUMN cleaning_started_at DATETIME NULL AFTER last_cleaned_at`,
      );
      await this.ensureColumn(
        'room_units',
        'cleaning_expected_ready_at',
        `ALTER TABLE room_units ADD COLUMN cleaning_expected_ready_at DATETIME NULL AFTER cleaning_started_at`,
      );
      await this.ensureColumn(
        'room_units',
        'last_checked_out_at',
        `ALTER TABLE room_units ADD COLUMN last_checked_out_at DATETIME NULL AFTER cleaning_expected_ready_at`,
      );

      await this.ensureColumn(
        'housekeeping_tasks',
        'expected_duration_minutes',
        `ALTER TABLE housekeeping_tasks ADD COLUMN expected_duration_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 50 AFTER inspected_at`,
      );
      await this.ensureColumn(
        'housekeeping_tasks',
        'overdue_alert_threshold_minutes',
        `ALTER TABLE housekeeping_tasks ADD COLUMN overdue_alert_threshold_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 70 AFTER expected_duration_minutes`,
      );
      await this.ensureColumn(
        'housekeeping_tasks',
        'overdue_alert_sent_at',
        `ALTER TABLE housekeeping_tasks ADD COLUMN overdue_alert_sent_at DATETIME NULL AFTER overdue_alert_threshold_minutes`,
      );

      await this.ensureColumn(
        'booking_price_quotes',
        'ticket_lines_json',
        `ALTER TABLE booking_price_quotes ADD COLUMN ticket_lines_json JSON NULL AFTER applied_campaigns_json`,
      );
    } catch (err) {
      this.logger.warn(
        `[RoomServiceTierSchemaService] Không thể tự đồng bộ schema (có thể đang chạy mock/test): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async ensureColumn(
    tableName: string,
    columnName: string,
    alterSql: string,
  ): Promise<boolean> {
    if (!this.dataSource) return false;
    const rows = await this.dataSource.query(
      `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
       LIMIT 1`,
      [tableName, columnName],
    );
    if (Array.isArray(rows) && rows.length > 0) {
      return false;
    }
    await this.dataSource.query(alterSql);
    return true;
  }
}
