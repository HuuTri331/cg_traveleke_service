import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DataSource, Repository } from 'typeorm';

import {
  InvalidMailboxDeliveryError,
  MailService,
} from '../mail/mail.service';
import { deletePhysicalFile } from '../hotels/upload-image.config';
import { Role } from '../users/entities/role.entity';
import { User } from '../users/entities/user.entity';
import {
  RefreshToken,
  RefreshTokenStatus,
} from './entities/refresh-token.entity';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { EmailSecurityService } from './email-security.service';
import { logWithTrace } from '../observability/trace-logger';
import { runWithDeadlockRetry } from '../common/database/transaction-retry.helper';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import {
  ACCOUNT_SUSPENDED_UNPAID_SPAM_CODE,
  ACCOUNT_SUSPENDED_UNPAID_SPAM_MESSAGE,
} from '../payments/services/booking-abuse-guard.service';

export interface AuthTokenPayload {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  expires_in: string;
  user: MeResponse;
}

export interface StaffHotelAssignmentSummary {
  hotelId: string;
  hotelName: string | null;
  staffRole: string;
  isManager: boolean;
}

export type StaffPortalResolvedRole =
  | 'ADMIN'
  | 'HOTEL_MANAGER'
  | 'RECEPTIONIST'
  | 'CUSTOMER';

export interface MeResponse {
  id: string;
  fullName: string;
  email: string;
  phone: string | null;
  address: string | null;
  avatarUrl: string | null;
  role: string;
  status: string;
  isEmailVerified: boolean;
  emailVerifiedAt: Date | null;
  lastLoginAt: Date | null;
  permissions: string[];
  portalRole?: StaffPortalResolvedRole;
  isHotelManager?: boolean;
  isReceptionist?: boolean;
  managedHotelIds?: string[];
  assignedHotelIds?: string[];
  hotelAssignments?: StaffHotelAssignmentSummary[];
  defaultLandingRoute?: string;
}

// Hash bcrypt giả lập cố định để chống Timing Attack (User Enumeration) khi email không tồn tại
const DUMMY_PASSWORD_HASH =
  '$2b$12$LQv3c1yqBWVHxkd0LHAkCOYz6TtxMQJqhN8/LewdBPj4oL9S1r8aG';

// Hạn chót tối đa xóa sạch tài khoản Gmail rác / lỗi hộp thư + ảnh upload: 2 phút (120,000 ms)
export const TRASH_ACCOUNT_MAX_TTL_MS = 2 * 60 * 1000;

/**
 * Map quyền hạn cho từng role.
 * ADMIN có toàn bộ quyền, EMPLOYEE chỉ có quyền vận hành.
 */
const ROLE_PERMISSIONS: Record<string, string[]> = {
  ADMIN: [
    'hotels.create',
    'hotels.read',
    'hotels.update',
    'hotels.delete',
    'hotels.manage_images',
    'rooms.create',
    'rooms.read',
    'rooms.update',
    'rooms.delete',
    'rooms.manage_images',
    'bookings.read',
    'bookings.update_status',
    'bookings.delete',
    'users.read',
    'users.create',
    'users.update',
    'users.delete',
    'users.manage_staff',
    'users.update_role',
    'users.update_status',
  ],
  EMPLOYEE: [
    'hotels.read',
    'hotels.update',
    'hotels.manage_images',
    'rooms.create',
    'rooms.read',
    'rooms.update',
    'rooms.manage_images',
    'bookings.read',
    'bookings.update_status',
  ],
  CUSTOMER: [],
};

/**
 * Trích xuất chữ ký thiết bị/trình duyệt chuẩn hóa từ User-Agent
 * để phát hiện hành vi đánh cắp Refresh Token sang Postman / cURL / thiết bị khác.
 */
export function extractDeviceSignature(userAgent?: string | null): string | null {
  if (!userAgent || typeof userAgent !== 'string') return null;
  const ua = userAgent.trim().toLowerCase();
  if (!ua) return null;

  if (
    /postmanruntime|insomnia|curl\/|python-requests|go-http-client|httpie|libwww-perl|scrapy|wget\//i.test(
      ua,
    )
  ) {
    return 'SCRIPT_CLIENT';
  }

  let os = 'other';
  if (ua.includes('iphone') || ua.includes('ipad') || ua.includes('ios')) os = 'ios';
  else if (ua.includes('android')) os = 'android';
  else if (ua.includes('mac os') || ua.includes('macintosh')) os = 'mac';
  else if (ua.includes('windows')) os = 'windows';
  else if (ua.includes('linux')) os = 'linux';

  let browser = 'other';
  if (ua.includes('edg/')) browser = 'edge';
  else if (ua.includes('opr/') || ua.includes('opera')) browser = 'opera';
  else if (ua.includes('chrome/') || ua.includes('crios/')) browser = 'chrome';
  else if (ua.includes('firefox/') || ua.includes('fxios/')) browser = 'firefox';
  else if (ua.includes('safari/')) browser = 'safari';

  return `${os}:${browser}`;
}

@Injectable()
export class AuthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AuthService.name);
  private purgeSweepTimer?: ReturnType<typeof setInterval>;

  constructor(
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @InjectRepository(Role)
    private readonly rolesRepository: Repository<Role>,
    @InjectRepository(RefreshToken)
    private readonly refreshTokenRepository: Repository<RefreshToken>,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
    private readonly dataSource: DataSource,
    @Optional() private readonly realtimeGateway?: RealtimeGateway,
    @Optional() private readonly emailSecurityService?: EmailSecurityService,
  ) {}

  async onModuleInit() {
    await this.ensureTableExists();
    if (process.env.NODE_ENV !== 'test') {
      // Quét dọn định kỳ mỗi 30 giây đảm bảo mọi tài khoản rác / ảnh mồ côi bị xóa trong <= 2 phút
      this.purgeSweepTimer = setInterval(() => {
        void this.runTrashPurgeSweep();
      }, 30_000);
      this.purgeSweepTimer.unref?.();
    }
  }

  onModuleDestroy() {
    if (this.purgeSweepTimer) {
      clearInterval(this.purgeSweepTimer);
      this.purgeSweepTimer = undefined;
    }
  }

  /**
   * Khởi tạo các bảng bảo mật xác thực (refresh_tokens, email_verification_tokens, auth_trash_purge_queue)
   */
  async ensureTableExists(): Promise<void> {
    if (typeof this.dataSource?.query !== 'function') return;
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS refresh_tokens (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          user_id BIGINT UNSIGNED NOT NULL,
          session_id VARCHAR(64) NOT NULL,
          family_id VARCHAR(64) NOT NULL,
          token_hash VARCHAR(128) NOT NULL,
          parent_token_id BIGINT UNSIGNED NULL,
          status ENUM('ACTIVE', 'USED', 'REVOKED', 'EXPIRED') NOT NULL DEFAULT 'ACTIVE',
          expires_at DATETIME NOT NULL,
          used_at DATETIME NULL,
          revoked_at DATETIME NULL,
          absolute_expires_at DATETIME NOT NULL,
          ip_address VARCHAR(45) NULL,
          user_agent TEXT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          INDEX idx_rf_token_hash (token_hash),
          INDEX idx_rf_family_id (family_id),
          INDEX idx_rf_user_id (user_id),
          INDEX idx_rf_session_id (session_id),
          INDEX idx_rf_status_expires (status, expires_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS email_verification_tokens (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          user_id BIGINT UNSIGNED NOT NULL,
          email VARCHAR(255) NOT NULL,
          token_hash VARCHAR(128) NOT NULL,
          expires_at DATETIME NOT NULL,
          used_at DATETIME NULL,
          revoked_at DATETIME NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_evt_token_hash (token_hash),
          INDEX idx_evt_user_id (user_id),
          INDEX idx_evt_expires (expires_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS auth_trash_purge_queue (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          user_id BIGINT UNSIGNED NOT NULL,
          email VARCHAR(255) NOT NULL,
          avatar_url VARCHAR(500) NULL,
          reason VARCHAR(255) NOT NULL,
          purge_at DATETIME NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_atpq_user_id (user_id),
          INDEX idx_atpq_purge_at (purge_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS customer_booking_suspensions (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          user_id BIGINT UNSIGNED NOT NULL,
          violation_type VARCHAR(64) NOT NULL,
          reason VARCHAR(500) NOT NULL,
          suspended_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          suspended_until DATETIME NOT NULL,
          revoked_at DATETIME NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_cbs_user_until (user_id, suspended_until),
          INDEX idx_cbs_user_suspended_at (user_id, suspended_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      this.logger.log(
        'Các bảng bảo mật auth (refresh_tokens, email_verification_tokens, auth_trash_purge_queue) đã sẵn sàng.',
      );
    } catch (err: any) {
      this.logger.warn(`Không thể khởi tạo bảng phụ trợ auth: ${err.message}`);
    }
  }

  /**
   * Băm mật mã Opaque Token bằng SHA-256 để lưu trữ an toàn trong Database.
   */
  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /**
   * Xóa cứng (Hard Delete) ngay lập tức một tài khoản rác chưa xác thực kèm ảnh Avatar vật lý trên ổ đĩa.
   * Tuyệt đối KHÔNG xóa tài khoản đã xác thực email (email_verified_at IS NOT NULL).
   */
  async purgeTrashAccountImmediately(
    userId: string,
    avatarUrl?: string | null,
    reason = 'TRASH_OR_INVALID_EMAIL',
  ): Promise<boolean> {
    try {
      const targetUser = await this.usersRepository.findOne({
        where: { id: userId },
      });
      if (targetUser?.emailVerifiedAt) {
        // Tài khoản đã xác thực thật -> chỉ xóa khỏi hàng đợi nếu có, tuyệt đối không xóa user
        if (typeof this.dataSource?.query === 'function') {
          await this.dataSource
            .query(`DELETE FROM auth_trash_purge_queue WHERE user_id = ?`, [userId])
            .catch(() => undefined);
        }
        return false;
      }

      const fileToDelete = avatarUrl || targetUser?.avatarUrl;
      if (fileToDelete) {
        deletePhysicalFile(fileToDelete);
      }

      if (typeof this.dataSource?.query === 'function') {
        await this.dataSource
          .query(`DELETE FROM email_verification_tokens WHERE user_id = ?`, [userId])
          .catch(() => undefined);
        await this.dataSource
          .query(`DELETE FROM users_roles WHERE user_id = ?`, [userId])
          .catch(() => undefined);
        await this.dataSource
          .query(`DELETE FROM auth_trash_purge_queue WHERE user_id = ?`, [userId])
          .catch(() => undefined);
        await this.dataSource.query(
          `DELETE FROM users WHERE id = ? AND email_verified_at IS NULL`,
          [userId],
        );
      } else if (typeof (this.usersRepository as any)?.delete === 'function') {
        await this.usersRepository.delete(userId);
      }

      this.logger.warn(
        `[TRASH_PURGED] Đã xóa sạch tài khoản rác #${userId} và tệp ảnh đính kèm (Lý do: ${reason}).`,
      );
      return true;
    } catch (err: any) {
      this.logger.error(
        `Lỗi khi xóa tài khoản rác #${userId}: ${err?.message || err}`,
      );
      return false;
    }
  }

  /**
   * Đưa tài khoản nghi vấn / lỗi hộp thư vào hàng đợi tự động xóa sạch trong vòng tối đa 2 phút (120s).
   */
  async enqueueTrashPurgeWithinTwoMinutes(
    userId: string,
    email: string,
    avatarUrl: string | null | undefined,
    reason: string,
    delayMs = TRASH_ACCOUNT_MAX_TTL_MS,
  ): Promise<void> {
    const clampedDelay = Math.min(Math.max(delayMs, 0), TRASH_ACCOUNT_MAX_TTL_MS);
    const purgeAt = new Date(Date.now() + clampedDelay);

    if (typeof this.dataSource?.query === 'function') {
      await this.dataSource
        .query(
          `INSERT INTO auth_trash_purge_queue (user_id, email, avatar_url, reason, purge_at)
           VALUES (?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE avatar_url = VALUES(avatar_url), reason = VALUES(reason), purge_at = LEAST(purge_at, VALUES(purge_at))`,
          [userId, email, avatarUrl ?? null, reason.slice(0, 250), purgeAt],
        )
        .catch(() => undefined);
    }

    const timer = setTimeout(() => {
      void this.purgeTrashAccountImmediately(userId, avatarUrl, reason);
    }, clampedDelay);
    timer.unref?.();
  }

  /**
   * Tiến trình quét dọn định kỳ:
   * 1. Xóa toàn bộ tài khoản rác đến hạn (<= 2 phút) trong auth_trash_purge_queue (chưa xác thực email).
   * 2. Quét hậu kiểm các tài khoản chưa xác thực mới tạo có dấu hiệu tục tĩu / domain rác lọt lưới -> xóa ngay kèm ảnh.
   * 3. Quét thư mục uploads/avatars xóa sạch các file ảnh mồ côi (> 2 phút) không gắn với bất kỳ user hợp lệ nào trong DB.
   * Lưu ý: Tuyệt đối GIỮ NGUYÊN các tài khoản Gmail thật đã gửi mail thành công nhưng khách chưa bấm xác nhận (status = 'INACTIVE').
   */
  async runTrashPurgeSweep(): Promise<{ purgedUsers: number; purgedOrphanFiles: number }> {
    let purgedUsers = 0;
    let purgedOrphanFiles = 0;

    if (typeof this.dataSource?.query !== 'function') {
      return { purgedUsers, purgedOrphanFiles };
    }

    try {
      // 1. Xử lý các mục đến hạn trong hàng đợi xóa rác (<= 2 phút)
      const dueRows = await this.dataSource.query(
        `SELECT q.user_id AS userId, q.avatar_url AS avatarUrl, q.reason AS reason
         FROM auth_trash_purge_queue q
         LEFT JOIN users u ON u.id = q.user_id
         WHERE q.purge_at <= NOW()`,
      );

      if (Array.isArray(dueRows)) {
        for (const row of dueRows) {
          const ok = await this.purgeTrashAccountImmediately(
            String(row.userId),
            row.avatarUrl,
            row.reason || 'SCHEDULED_2MIN_TRASH_PURGE',
          );
          if (ok) purgedUsers += 1;
        }
      }

      // 2. Hậu kiểm an ninh đối với các tài khoản mới đăng ký chưa xác thực (nếu có dữ liệu rác/tục tĩu lọt vào DB)
      if (this.emailSecurityService) {
        const recentUnverified = await this.dataSource.query(
          `SELECT id, full_name AS fullName, email, address, avatar_url AS avatarUrl
           FROM users
           WHERE role = 'CUSTOMER'
             AND email_verified_at IS NULL
             AND created_at >= DATE_SUB(NOW(), INTERVAL 30 MINUTE)
           LIMIT 100`,
        );

        if (Array.isArray(recentUnverified)) {
          for (const u of recentUnverified) {
            const emailStr = String(u.email || '').trim().toLowerCase();
            const atIdx = emailStr.indexOf('@');
            const localPart = atIdx > 0 ? emailStr.slice(0, atIdx) : emailStr;
            const vulgarHit =
              this.emailSecurityService.detectVulgarity(localPart, 'email') ||
              this.emailSecurityService.detectVulgarity(String(u.fullName || ''), 'text') ||
              (u.address
                ? this.emailSecurityService.detectVulgarity(String(u.address), 'text')
                : null) ||
              this.emailSecurityService.detectGibberishUsername(localPart);

            if (vulgarHit) {
              const ok = await this.purgeTrashAccountImmediately(
                String(u.id),
                u.avatarUrl,
                `POST_SAVE_AUDIT_DETECTED:${vulgarHit}`,
              );
              if (ok) purgedUsers += 1;
            }
          }
        }
      }

      // 3. Dọn dẹp file ảnh mồ côi trong uploads/avatars quá 2 phút không thuộc về bất kỳ user nào
      const avatarsDir = path.resolve(process.cwd(), 'uploads', 'avatars');
      if (fs.existsSync(avatarsDir)) {
        const files = fs.readdirSync(avatarsDir);
        const nowMs = Date.now();
        const candidateFiles: string[] = [];

        for (const fname of files) {
          if (!fname.startsWith('avatar-')) continue;
          const fullPath = path.join(avatarsDir, fname);
          try {
            const stat = fs.lstatSync(fullPath);
            if (stat.isFile() && !stat.isSymbolicLink() && nowMs - stat.mtimeMs >= TRASH_ACCOUNT_MAX_TTL_MS) {
              candidateFiles.push(fname);
            }
          } catch {
            // ignore
          }
        }

        if (candidateFiles.length > 0) {
          const avatarPaths = candidateFiles.map((f) => `/uploads/avatars/${f}`);
          const placeholders = avatarPaths.map(() => '?').join(',');
          const usedRows = await this.dataSource.query(
            `SELECT avatar_url AS avatarUrl FROM users WHERE avatar_url IN (${placeholders})`,
            avatarPaths,
          );
          const usedSet = new Set(
            (Array.isArray(usedRows) ? usedRows : []).map((r: any) => String(r.avatarUrl)),
          );

          for (const relUrl of avatarPaths) {
            if (!usedSet.has(relUrl)) {
              deletePhysicalFile(relUrl);
              purgedOrphanFiles += 1;
            }
          }
        }
      }
    } catch (err: any) {
      this.logger.warn(`Lỗi nhẹ khi chạy tiến trình dọn rác 2 phút: ${err?.message || err}`);
    }

    return { purgedUsers, purgedOrphanFiles };
  }

  /**
   * Tạo Opaque Verification Token 256-bit dùng 1 lần duy nhất (tách biệt hoàn toàn khỏi JWT Access Token!)
   */
  private async issueOpaqueEmailVerificationToken(
    userId: string,
    email: string,
  ): Promise<string> {
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = this.hashToken(rawToken);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 giờ

    if (typeof this.dataSource?.query === 'function') {
      // Vô hiệu hóa toàn bộ các link xác thực cũ chưa dùng của user này
      await this.dataSource.query(
        `UPDATE email_verification_tokens
         SET revoked_at = NOW()
         WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL`,
        [userId],
      );

      await this.dataSource.query(
        `INSERT INTO email_verification_tokens (user_id, email, token_hash, expires_at)
         VALUES (?, ?, ?, ?)`,
        [userId, email, tokenHash, expiresAt],
      );
    }

    return rawToken;
  }

  /**
   * Đăng ký tài khoản khách hàng mới:
   * - Đặt trạng thái ban đầu là 'INACTIVE' + emailVerifiedAt = null (Chưa xác thực email).
   * - Nếu hộp thư Gmail thật sự nhận được thư: giữ tài khoản ở trạng thái chưa xác thực chờ khách click.
   * - Nếu hộp thư rác / không tồn tại / bị từ chối: lập tức xóa sạch hoặc đưa vào hàng đợi xóa trong <= 2 phút kèm file ảnh!
   */
  async register(
    dto: RegisterDto,
    avatarUrl?: string,
    clientIp?: string,
  ) {
    const normalizedEmail = dto.email.trim().toLowerCase();
    const canonicalEmail = this.emailSecurityService
      ? this.emailSecurityService.canonicalizeEmail(normalizedEmail)
      : normalizedEmail;

    // 1. Kiểm tra trùng lặp email (bao gồm cả lách luật dấu chấm '.' trên Gmail)
    let existing = await this.usersRepository.findOne({
      where: { email: normalizedEmail },
      withDeleted: true,
    });

    if (
      !existing &&
      (canonicalEmail.endsWith('@gmail.com') || normalizedEmail.endsWith('@googlemail.com')) &&
      typeof this.dataSource?.query === 'function'
    ) {
      const canonicalLocal = canonicalEmail.split('@')[0];
      const dotVariants = await this.dataSource.query(
        `SELECT id FROM users
         WHERE LOWER(SUBSTRING_INDEX(email, '@', -1)) IN ('gmail.com', 'googlemail.com')
           AND REPLACE(LOWER(SUBSTRING_INDEX(email, '@', 1)), '.', '') = ?
         LIMIT 1`,
        [canonicalLocal],
      );
      if (Array.isArray(dotVariants) && dotVariants.length > 0) {
        existing = await this.usersRepository.findOne({
          where: { id: String(dotVariants[0].id) },
          withDeleted: true,
        });
      }
    }

    if (existing) {
      if (existing.deletedAt || existing.status === 'BLOCKED') {
        if (avatarUrl) deletePhysicalFile(avatarUrl);
        throw new ConflictException(
          'Địa chỉ email này đã bị hạn chế hoặc không thể đăng ký mới.',
        );
      }

      if (existing.emailVerifiedAt) {
        if (avatarUrl) deletePhysicalFile(avatarUrl);
        throw new ConflictException(
          'Email này đã được đăng ký và xác thực bởi một tài khoản khác.',
        );
      }
    }

    // 2. Kiểm tra trùng số điện thoại (tránh lỗi 500 uq_users_phone)
    const trimmedPhone = dto.phone?.trim() || null;
    if (trimmedPhone) {
      const phoneOwner = await this.usersRepository.findOne({
        where: { phone: trimmedPhone },
        withDeleted: true,
      });
      if (phoneOwner && (!existing || String(phoneOwner.id) !== String(existing.id))) {
        if (avatarUrl) deletePhysicalFile(avatarUrl);
        throw new ConflictException(
          'Số điện thoại này đã được liên kết với một tài khoản khác.',
        );
      }
    }

    const customerRole = await this.rolesRepository.findOne({
      where: { name: 'CUSTOMER' },
    });

    const hashedPassword = await bcrypt.hash(dto.password, 12);

    let saved: User;
    if (existing && !existing.emailVerifiedAt) {
      // Tài khoản trước đó chưa từng xác thực email -> Cập nhật lại thông tin mới và dọn ảnh cũ (nếu có)
      if (avatarUrl && existing.avatarUrl && existing.avatarUrl !== avatarUrl) {
        deletePhysicalFile(existing.avatarUrl);
      }
      existing.fullName = dto.fullName.trim();
      existing.email = normalizedEmail;
      existing.password = hashedPassword;
      existing.phone = trimmedPhone;
      existing.address = dto.address?.trim() ?? null;
      existing.dateOfBirth = dto.dateOfBirth ?? null;
      existing.gender = dto.gender ?? null;
      if (avatarUrl !== undefined) {
        existing.avatarUrl = avatarUrl;
      }
      existing.role = 'CUSTOMER';
      existing.status = 'INACTIVE'; // Giữ trạng thái CHƯA KÍCH HOẠT cho tới khi click xác thực
      existing.emailVerifiedAt = null;
      if (customerRole) {
        existing.roles = [customerRole];
      }
      saved = await this.usersRepository.save(existing);
    } else {
      const user = this.usersRepository.create({
        fullName: dto.fullName.trim(),
        email: normalizedEmail,
        password: hashedPassword,
        phone: trimmedPhone,
        address: dto.address?.trim() ?? null,
        dateOfBirth: dto.dateOfBirth ?? null,
        gender: dto.gender ?? null,
        avatarUrl: avatarUrl ?? null,
        role: 'CUSTOMER',
        status: 'INACTIVE', // Chưa xác nhận email -> INACTIVE (chưa kích hoạt)
        emailVerifiedAt: null,
        roles: customerRole ? [customerRole] : [],
      });

      saved = await this.usersRepository.save(user);
    }

    // 3. Phát hành Opaque Verification Token dùng 1 lần (không dùng chung JWT Access Secret)
    const verificationToken = await this.issueOpaqueEmailVerificationToken(
      saved.id,
      saved.email,
    );

    // 4. Bắn email xác thực qua Gmail SMTP và kiểm định hộp thư thực tế
    try {
      await this.mailService.sendVerificationEmail(
        saved.email,
        saved.fullName,
        verificationToken,
      );

      // Gửi thành công tới hộp thư thật -> Đảm bảo gỡ khỏi hàng đợi xóa rác (giữ lại ở trạng thái INACTIVE chờ khách click)
      if (typeof this.dataSource?.query === 'function') {
        await this.dataSource
          .query(`DELETE FROM auth_trash_purge_queue WHERE user_id = ?`, [saved.id])
          .catch(() => undefined);
      }
    } catch (mailError: any) {
      const errMessage =
        mailError instanceof Error ? mailError.message : String(mailError);

      logWithTrace('error', 'Lỗi khi gửi email xác thực lúc đăng ký', {
        email: saved.email,
        error: errMessage,
      });

      const isPermanentBounce =
        mailError instanceof InvalidMailboxDeliveryError &&
        mailError.isPermanentRecipientError;

      if (isPermanentBounce) {
        // Hộp thư Gmail không tồn tại thực tế -> Xóa sạch ngay lập tức cả User lẫn Ảnh Avatar & ghi nhận vi phạm!
        await this.purgeTrashAccountImmediately(
          saved.id,
          saved.avatarUrl,
          'SMTP_PERMANENT_BOUNCE_INVALID_GMAIL',
        );
        if (clientIp && this.emailSecurityService) {
          this.emailSecurityService.recordViolation(clientIp);
        }
        throw new BadRequestException(
          'Địa chỉ Gmail bạn nhập không tồn tại thực tế hoặc bị máy chủ Google từ chối! Hồ sơ rác và ảnh tải lên đã bị hủy bỏ.',
        );
      }

      // Trường hợp lỗi chuyển phát chưa xác định / hộp thư tào lao không nhận được mail:
      // Đưa vào hàng đợi tự động xóa sạch cả user lẫn ảnh upload trong vòng 2 phút (120s)!
      await this.enqueueTrashPurgeWithinTwoMinutes(
        saved.id,
        saved.email,
        saved.avatarUrl,
        `MAIL_DELIVERY_FAILED:${errMessage}`,
        TRASH_ACCOUNT_MAX_TTL_MS,
      );

      throw new BadRequestException(
        'Không thể gửi thư xác thực tới địa chỉ email này. Vui lòng kiểm tra lại địa chỉ Gmail chính xác và thử lại.',
      );
    }

    return {
      userId: saved.id,
      fullName: saved.fullName,
      email: saved.email,
      status: saved.status,
      requiresVerification: true,
      isEmailVerified: false,
    };
  }

  /**
   * Xác thực tài khoản email thông qua Opaque Token một lần từ liên kết trong Gmail.
   * Chỉ khi khách click xác thực thành công tại đây thì mới chuyển status từ 'INACTIVE' -> 'ACTIVE' và gán emailVerifiedAt!
   */
  async verifyEmail(token: string) {
    const raw = (token || '').trim();
    if (!raw) {
      throw new BadRequestException('Mã token xác thực không được để trống.');
    }

    let user: User | null = null;
    const tokenHash = this.hashToken(raw);

    if (typeof this.dataSource?.query === 'function') {
      const rows = await this.dataSource.query(
        `SELECT id, user_id AS userId, email, expires_at AS expiresAt, used_at AS usedAt, revoked_at AS revokedAt
         FROM email_verification_tokens
         WHERE token_hash = ?
         LIMIT 1`,
        [tokenHash],
      );

      if (!Array.isArray(rows) || rows.length === 0) {
        throw new BadRequestException(
          'Liên kết xác thực không hợp lệ hoặc không tồn tại. Vui lòng yêu cầu gửi lại email xác thực.',
        );
      }

      const tokenRow = rows[0];
      if (tokenRow.revokedAt) {
        throw new BadRequestException(
          'Liên kết xác thực này đã bị thay thế bởi một liên kết mới hơn. Vui lòng kiểm tra email mới nhất của bạn.',
        );
      }

      user = await this.usersRepository.findOne({
        where: { id: String(tokenRow.userId) },
      });

      if (!user) {
        throw new NotFoundException(
          'Không tìm thấy tài khoản người dùng tương ứng.',
        );
      }

      if (tokenRow.usedAt || user.emailVerifiedAt) {
        if (user.emailVerifiedAt) {
          return {
            success: true,
            message: 'Tài khoản của bạn đã được xác thực trước đó.',
            alreadyVerified: true,
            email: user.email,
          };
        }
        throw new BadRequestException(
          'Liên kết xác thực này đã được sử dụng. Vui lòng yêu cầu gửi lại nếu cần.',
        );
      }

      if (new Date(tokenRow.expiresAt).getTime() < Date.now()) {
        throw new BadRequestException(
          'Liên kết xác thực đã hết hạn (quá 24 giờ). Vui lòng nhấn gửi lại liên kết xác thực mới.',
        );
      }

      if (user.status === 'BLOCKED') {
        throw new UnauthorizedException(
          'Tài khoản này đã bị khóa bởi Quản trị viên.',
        );
      }

      const verifiedNow = new Date();
      if (typeof this.dataSource?.transaction === 'function') {
        await this.dataSource.transaction(async (manager) => {
          const markUsed: any = await manager.query(
            `UPDATE email_verification_tokens
             SET used_at = ?
             WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL`,
            [verifiedNow, tokenRow.id],
          );
          if (markUsed && typeof markUsed.affectedRows === 'number' && markUsed.affectedRows === 0) {
            return;
          }
          await manager.query(
            `UPDATE users
             SET email_verified_at = COALESCE(email_verified_at, ?),
                 status = CASE WHEN status = 'INACTIVE' THEN 'ACTIVE' ELSE status END
             WHERE id = ?`,
            [verifiedNow, user!.id],
          );
          await manager
            .query(`DELETE FROM auth_trash_purge_queue WHERE user_id = ?`, [user!.id])
            .catch(() => undefined);
        });
      } else {
        await this.dataSource.query(
          `UPDATE email_verification_tokens
           SET used_at = NOW()
           WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL`,
          [tokenRow.id],
        );
        user.emailVerifiedAt = verifiedNow;
        if (user.status === 'INACTIVE') {
          user.status = 'ACTIVE';
        }
        await this.usersRepository.save(user);
        await this.dataSource
          .query(`DELETE FROM auth_trash_purge_queue WHERE user_id = ?`, [user.id])
          .catch(() => undefined);
      }

      return {
        success: true,
        message:
          'Xác thực tài khoản thành công! Tài khoản đã được kích hoạt, bạn có thể đăng nhập ngay bây giờ.',
        email: user.email,
      };
    } else {
      throw new BadRequestException(
        'Dịch vụ xác thực tạm thời không khả dụng. Vui lòng thử lại.',
      );
    }
  }

  /**
   * Gửi lại email xác thực cho khách hàng chưa xác thực.
   */
  async resendVerification(email: string) {
    const normalizedEmail = (email || '').trim().toLowerCase();
    if (!normalizedEmail) {
      throw new BadRequestException('Vui lòng cung cấp địa chỉ email.');
    }

    const user = await this.usersRepository.findOne({
      where: { email: normalizedEmail },
    });

    if (!user) {
      throw new NotFoundException(
        'Không tìm thấy tài khoản đăng ký với địa chỉ email này.',
      );
    }

    if (user.status === 'BLOCKED') {
      throw new UnauthorizedException(
        'Tài khoản này đã bị khóa bởi Quản trị viên.',
      );
    }

    if (user.emailVerifiedAt) {
      throw new BadRequestException(
        'Tài khoản này đã được xác thực email từ trước. Bạn có thể đăng nhập ngay.',
      );
    }

    const verificationToken = await this.issueOpaqueEmailVerificationToken(
      user.id,
      user.email,
    );

    try {
      await this.mailService.sendVerificationEmail(
        user.email,
        user.fullName,
        verificationToken,
      );
    } catch (mailErr: any) {
      if (
        mailErr instanceof InvalidMailboxDeliveryError &&
        mailErr.isPermanentRecipientError
      ) {
        await this.purgeTrashAccountImmediately(
          user.id,
          user.avatarUrl,
          'RESEND_PERMANENT_BOUNCE',
        );
        throw new BadRequestException(
          'Hộp thư Gmail không tồn tại thực tế. Hồ sơ đăng ký không hợp lệ đã bị xóa bỏ.',
        );
      }
      throw new BadRequestException(
        'Không thể gửi lại email xác thực vào lúc này. Vui lòng kiểm tra lại địa chỉ email.',
      );
    }

    return {
      success: true,
      message:
        'Đã gửi lại liên kết xác thực mới tới Gmail của bạn. Liên kết cũ đã bị vô hiệu hóa.',
    };
  }

  /**
   * Kiểm tra xem tài khoản khách hàng có đang bị tạm ngưng 30 phút do cố tình tạo nhiều đơn không thanh toán hay không
   */
  private async assertCustomerNotSpamSuspended(userId: string): Promise<void> {
    if (!userId || typeof this.dataSource?.query !== 'function') return;
    try {
      const now = new Date();
      const rows = await this.dataSource.query(
        `SELECT suspended_until AS suspendedUntil
         FROM customer_booking_suspensions
         WHERE user_id = ?
           AND revoked_at IS NULL
           AND suspended_until > ?
         ORDER BY suspended_until DESC
         LIMIT 1`,
        [userId, now],
      );
      if (Array.isArray(rows) && rows.length > 0 && rows[0]?.suspendedUntil) {
        const until = new Date(rows[0].suspendedUntil);
        if (until.getTime() > now.getTime()) {
          const remainingMinutes = Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 60_000));
          throw new UnauthorizedException({
            statusCode: 401,
            code: ACCOUNT_SUSPENDED_UNPAID_SPAM_CODE,
            forceLogout: true,
            locked: true,
            accountSuspended: true,
            suspendedUntil: until.toISOString(),
            lockedUntil: until.getTime(),
            remainingMinutes,
            message: ACCOUNT_SUSPENDED_UNPAID_SPAM_MESSAGE,
          });
        }
      }
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
    }
  }

  /**
   * Xác thực email & password:
   * - Chống dò tài khoản (User Enumeration + Timing Attack).
   * - Chặn nghiêm ngặt mọi tài khoản CUSTOMER chưa click xác thực Gmail (emailVerifiedAt === null hoặc status === 'INACTIVE').
   * - Phát hành Access Token ngắn hạn (type: 'ACCESS') và Opaque Refresh Token gắn với Session/Family/Device.
   */
  async login(
    dto: LoginDto,
    meta?: { ipAddress?: string; userAgent?: string },
  ): Promise<AuthTokenPayload> {
    const normalizedEmail = (dto.email || '').trim().toLowerCase();

    const user = await this.usersRepository
      .createQueryBuilder('user')
      .addSelect('user.password')
      .leftJoinAndSelect('user.roles', 'roles')
      .where('LOWER(user.email) = :email', { email: normalizedEmail })
      .andWhere('user.deleted_at IS NULL')
      .getOne();

    if (!user) {
      await bcrypt.compare(dto.password || '', DUMMY_PASSWORD_HASH);
      throw new UnauthorizedException(
        'Email hoặc mật khẩu không chính xác. Vui lòng kiểm tra lại.',
      );
    }

    const isPasswordValid = await bcrypt.compare(dto.password, user.password);
    if (!isPasswordValid) {
      throw new UnauthorizedException(
        'Email hoặc mật khẩu không chính xác. Vui lòng kiểm tra lại.',
      );
    }

    if (user.status === 'BLOCKED') {
      throw new UnauthorizedException(
        'Tài khoản của bạn đã bị khoá bởi Quản trị viên.',
      );
    }

    if (user.role === 'CUSTOMER') {
      await this.assertCustomerNotSpamSuspended(user.id);
    }

    // Bắt buộc tài khoản CUSTOMER phải click xác thực link trong Gmail mới được đăng nhập!
    if (user.role === 'CUSTOMER' && (!user.emailVerifiedAt || user.status === 'INACTIVE')) {
      throw new UnauthorizedException({
        statusCode: 401,
        message:
          'Tài khoản của bạn chưa xác thực email! Vui lòng mở hộp thư Gmail nhấn vào liên kết xác thực (hoặc yêu cầu gửi lại link) trước khi đăng nhập.',
        requiresVerification: true,
        email: user.email,
      });
    }

    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedException(
        'Tài khoản hiện chưa được kích hoạt. Vui lòng liên hệ quản trị viên.',
      );
    }

    // Cập nhật last_login_at
    await this.usersRepository.update(user.id, {
      lastLoginAt: new Date(),
    });

    // Khởi tạo Session ID và Family ID độc nhất
    const sessionId = crypto.randomUUID();
    const familyId = crypto.randomUUID();

    // Access Token ngắn hạn (Mặc định 15 phút)
    const accessExpiresIn =
      this.configService.get<string>('JWT_ACCESS_EXPIRES_IN') ?? '15m';

    const payload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      sessionId,
      type: 'ACCESS',
    };

    const access_token = this.jwtService.sign(payload, {
      expiresIn: accessExpiresIn as any,
    });

    // Tạo Opaque Refresh Token có độ hỗn loạn mật mã học cao (48 bytes base64url = 384-bit entropy)
    const rawRefreshToken = crypto.randomBytes(48).toString('base64url');
    const tokenHash = this.hashToken(rawRefreshToken);

    const now = new Date();
    const refreshTtlDays = Number(
      this.configService.get<number>('JWT_REFRESH_EXPIRES_DAYS') ?? 7,
    );
    const absoluteLifetimeDays = Number(
      this.configService.get<number>('SESSION_ABSOLUTE_LIFETIME_DAYS') ?? 30,
    );

    const expiresAt = new Date(now.getTime() + refreshTtlDays * 86400000);
    const absoluteExpiresAt = new Date(
      now.getTime() + absoluteLifetimeDays * 86400000,
    );

    const refreshTokenRecord = this.refreshTokenRepository.create({
      userId: user.id,
      sessionId,
      familyId,
      tokenHash,
      parentTokenId: null,
      status: RefreshTokenStatus.ACTIVE,
      expiresAt,
      usedAt: null,
      revokedAt: null,
      absoluteExpiresAt,
      ipAddress: meta?.ipAddress ?? null,
      userAgent: meta?.userAgent ?? null,
    });

    await this.refreshTokenRepository.save(refreshTokenRecord);

    const userProfile = await this.getEnrichedMe(user);

    return {
      access_token,
      refresh_token: rawRefreshToken,
      token_type: 'Bearer',
      expires_in: accessExpiresIn,
      user: userProfile,
    };
  }

  /**
   * Cơ chế Token Rotation Engine với Reuse Detection & Device/Audience Binding:
   * 1. Mỗi Refresh Token chỉ được sử dụng 1 lần duy nhất (Single-Use).
   * 2. Phát hiện Replay Attack (USED/REVOKED) -> Thu hồi toàn bộ Token Family.
   * 3. Đối chiếu chữ ký thiết bị/trình duyệt (User-Agent) và cổng truy cập (X-Auth-Context) với Database -> Nếu bị mang sang Postman / khác thiết bị, lập tức hủy toàn bộ Token Family!
   */
  async rotateRefreshToken(
    rawToken: string,
    meta?: {
      ipAddress?: string;
      userAgent?: string;
      expectedContext?: 'customer' | 'staff';
    },
  ) {
    if (!rawToken || typeof rawToken !== 'string') {
      throw new UnauthorizedException('Mã Refresh Token không hợp lệ.');
    }

    const tokenHash = this.hashToken(rawToken);

    const tokenRecord = await this.refreshTokenRepository.findOne({
      where: { tokenHash },
    });

    if (!tokenRecord) {
      throw new UnauthorizedException(
        'Mã Refresh Token không tồn tại hoặc đã bị hủy.',
      );
    }

    // ============================================================
    // 1. THEFT / REUSE DETECTION:
    // Nếu token đã USED hoặc REVOKED xuất hiện trở lại -> Tấn công Token Theft / Replay!
    // ============================================================
    if (
      tokenRecord.status === RefreshTokenStatus.USED ||
      tokenRecord.status === RefreshTokenStatus.REVOKED
    ) {
      logWithTrace(
        'warn',
        '[SECURITY ALERT] Phát hiện Refresh Token đã qua sử dụng bị gửi lại (Token Reuse / Replay Attack). Đang thu hồi toàn bộ Token Family!',
        {
          userId: tokenRecord.userId,
          sessionId: tokenRecord.sessionId,
          familyId: tokenRecord.familyId,
          ipAddress: meta?.ipAddress,
          userAgent: meta?.userAgent,
        },
      );

      await this.refreshTokenRepository.update(
        { familyId: tokenRecord.familyId },
        {
          status: RefreshTokenStatus.REVOKED,
          revokedAt: new Date(),
        },
      );
      this.realtimeGateway?.disconnectUserSockets(String(tokenRecord.userId));

      throw new UnauthorizedException(
        'Cảnh báo an ninh: Phiên làm việc của bạn có dấu hiệu bị can thiệp trái phép (Token Replay). Toàn bộ phiên đã bị hủy bỏ. Vui lòng đăng nhập lại.',
      );
    }

    // ============================================================
    // 2. DEVICE / TOOL ANOMALY DETECTION (Chống copy Cookie sang Postman / máy lạ)
    // ============================================================
    const incomingSig = extractDeviceSignature(meta?.userAgent);
    const originalSig = extractDeviceSignature(tokenRecord.userAgent);

    if (
      incomingSig === 'SCRIPT_CLIENT' ||
      (originalSig && incomingSig && originalSig !== incomingSig)
    ) {
      logWithTrace(
        'warn',
        '[SECURITY ALERT] Phát hiện bất thường thiết bị/công cụ khi gọi Refresh Token! Thu hồi toàn bộ Token Family.',
        {
          userId: tokenRecord.userId,
          sessionId: tokenRecord.sessionId,
          familyId: tokenRecord.familyId,
          originalSig,
          incomingSig,
          ipAddress: meta?.ipAddress,
        },
      );

      await this.refreshTokenRepository.update(
        { familyId: tokenRecord.familyId },
        {
          status: RefreshTokenStatus.REVOKED,
          revokedAt: new Date(),
        },
      );
      this.realtimeGateway?.disconnectUserSockets(String(tokenRecord.userId));

      throw new UnauthorizedException(
        'Cảnh báo an ninh: Môi trường trình duyệt không khớp với phiên đăng nhập gốc. Phiên đã bị thu hồi để bảo vệ tài khoản.',
      );
    }

    // 3. Kiểm tra hết hạn TTL tương đối hoặc Absolute Session Lifetime
    const now = new Date();
    if (
      tokenRecord.status === RefreshTokenStatus.EXPIRED ||
      tokenRecord.expiresAt.getTime() < now.getTime() ||
      tokenRecord.absoluteExpiresAt.getTime() < now.getTime()
    ) {
      await this.refreshTokenRepository.update(tokenRecord.id, {
        status: RefreshTokenStatus.EXPIRED,
      });
      throw new UnauthorizedException(
        'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.',
      );
    }

    // 4. Kiểm tra tài khoản người dùng & trạng thái xác thực email + khớp cổng truy cập
    const user = await this.usersRepository.findOne({
      where: { id: tokenRecord.userId },
    });

    if (
      !user ||
      user.status !== 'ACTIVE' ||
      user.deletedAt ||
      (user.role === 'CUSTOMER' && user.emailVerifiedAt === null)
    ) {
      await this.refreshTokenRepository.update(
        { familyId: tokenRecord.familyId },
        { status: RefreshTokenStatus.REVOKED, revokedAt: now },
      );
      throw new UnauthorizedException(
        'Tài khoản không tồn tại, chưa xác thực hoặc đã bị khóa.',
      );
    }

    if (user.role === 'CUSTOMER') {
      try {
        await this.assertCustomerNotSpamSuspended(user.id);
      } catch (err) {
        await this.refreshTokenRepository.update(
          { familyId: tokenRecord.familyId },
          { status: RefreshTokenStatus.REVOKED, revokedAt: now },
        );
        this.realtimeGateway?.disconnectUserSockets(String(user.id));
        throw err;
      }
    }

    if (
      meta?.expectedContext &&
      ((meta.expectedContext === 'customer' && user.role !== 'CUSTOMER') ||
        (meta.expectedContext === 'staff' && user.role === 'CUSTOMER'))
    ) {
      throw new UnauthorizedException(
        'Phiên đăng nhập không thuộc ngữ cảnh cổng truy cập hiện tại.',
      );
    }

    // ============================================================
    // 5. ATOMIC TOKEN ROTATION TRONG DATABASE TRANSACTION (PESSIMISTIC LOCK)
    // ============================================================
    const result = await runWithDeadlockRetry(
      this.dataSource,
      async (manager) => {
        const repo = manager.getRepository(RefreshToken);
        const lockedToken = await repo
          .createQueryBuilder('rt')
          .setLock('pessimistic_write')
          .where('rt.id = :id', { id: tokenRecord.id })
          .getOne();

        if (!lockedToken || lockedToken.status !== RefreshTokenStatus.ACTIVE) {
          await repo.update(
            { familyId: tokenRecord.familyId },
            { status: RefreshTokenStatus.REVOKED, revokedAt: new Date() },
          );
          throw new UnauthorizedException(
            'Phiên làm việc đã được làm mới ở tiến trình khác hoặc bị thu hồi.',
          );
        }

        // 1. Đánh dấu token cũ là USED (conditional update chống race condition E19)
        lockedToken.status = RefreshTokenStatus.USED;
        tokenRecord.status = RefreshTokenStatus.USED;
        const updateRes: any = await repo.update(
          { id: tokenRecord.id, status: RefreshTokenStatus.ACTIVE } as any,
          {
            status: RefreshTokenStatus.USED,
            usedAt: now,
          },
        );
        if (updateRes && typeof updateRes.affected === 'number' && updateRes.affected === 0) {
          await repo.update(
            { familyId: tokenRecord.familyId },
            { status: RefreshTokenStatus.REVOKED, revokedAt: new Date() },
          );
          throw new UnauthorizedException(
            'Phiên làm việc đã được làm mới ở tiến trình khác hoặc bị thu hồi.',
          );
        }

        // 2. Tạo successor Refresh Token mới thuộc cùng Family (giữ nguyên userAgent gốc nếu có)
        const newRawRefreshToken = crypto.randomBytes(48).toString('base64url');
        const newTokenHash = this.hashToken(newRawRefreshToken);

        const refreshTtlDays = Number(
          this.configService.get<number>('JWT_REFRESH_EXPIRES_DAYS') ?? 7,
        );
        let newExpiresAt = new Date(now.getTime() + refreshTtlDays * 86400000);
        if (newExpiresAt.getTime() > tokenRecord.absoluteExpiresAt.getTime()) {
          newExpiresAt = tokenRecord.absoluteExpiresAt;
        }

        const successor = repo.create({
          userId: user.id,
          sessionId: tokenRecord.sessionId,
          familyId: tokenRecord.familyId,
          tokenHash: newTokenHash,
          parentTokenId: tokenRecord.id,
          status: RefreshTokenStatus.ACTIVE,
          expiresAt: newExpiresAt,
          usedAt: null,
          revokedAt: null,
          absoluteExpiresAt: tokenRecord.absoluteExpiresAt,
          ipAddress: meta?.ipAddress ?? tokenRecord.ipAddress ?? null,
          userAgent: tokenRecord.userAgent ?? meta?.userAgent ?? null,
        });

        await repo.save(successor);

        // 3. Ký Access Token ngắn hạn mới (gắn rõ type: 'ACCESS')
        const accessExpiresIn =
          this.configService.get<string>('JWT_ACCESS_EXPIRES_IN') ?? '15m';

        const access_token = this.jwtService.sign(
          {
            sub: user.id,
            email: user.email,
            role: user.role,
            sessionId: tokenRecord.sessionId,
            type: 'ACCESS',
          },
          { expiresIn: accessExpiresIn as any },
        );

        return {
          access_token,
          refresh_token: newRawRefreshToken,
          token_type: 'Bearer',
          expires_in: accessExpiresIn,
          user: await this.getEnrichedMe(user),
        };
      },
      { contextName: 'AuthService.rotateRefreshToken' },
    );

    return result;
  }

  extractSessionFromBearer(authHeader?: string): { sessionId?: string; userId?: string } {
    if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
      return {};
    }
    const rawAccess = authHeader.slice(7).trim();
    if (!rawAccess) return {};
    try {
      const secret = this.configService.get<string>('JWT_SECRET') || process.env.JWT_SECRET;
      const decoded: any = this.jwtService.verify(rawAccess, {
        secret,
        ignoreExpiration: true,
      });
      if (decoded?.type && decoded.type !== 'ACCESS') {
        return {};
      }
      return {
        sessionId: decoded?.sessionId ? String(decoded.sessionId) : undefined,
        userId: decoded?.sub ? String(decoded.sub) : undefined,
      };
    } catch {
      return {};
    }
  }

  /**
   * Đăng xuất và thu hồi phiên làm việc (Revoke Session & Token Family)
   */
  async logout(rawRefreshToken?: string, sessionId?: string, userId?: string) {
    let resolvedUserId = userId;
    if (rawRefreshToken) {
      const tokenHash = this.hashToken(rawRefreshToken);
      const token = await this.refreshTokenRepository.findOne({
        where: { tokenHash },
      });
      if (token) {
        resolvedUserId = resolvedUserId || String(token.userId);
        await this.refreshTokenRepository.update(
          { familyId: token.familyId },
          { status: RefreshTokenStatus.REVOKED, revokedAt: new Date() },
        );
      }
    }
    if (sessionId) {
      await this.refreshTokenRepository.update(
        { sessionId },
        { status: RefreshTokenStatus.REVOKED, revokedAt: new Date() },
      );
    } else if (userId) {
      await this.refreshTokenRepository.update(
        { userId, status: RefreshTokenStatus.ACTIVE },
        { status: RefreshTokenStatus.REVOKED, revokedAt: new Date() },
      );
    }
    if (resolvedUserId) {
      this.realtimeGateway?.disconnectUserSockets(resolvedUserId);
    }

    return {
      success: true,
      message: 'Đăng xuất thành công. Phiên làm việc đã bị hủy bỏ an toàn.',
    };
  }

  /**
   * Thu hồi toàn bộ phiên đăng nhập trên tất cả thiết bị của người dùng
   */
  async logoutAll(userId: string) {
    await this.refreshTokenRepository.update(
      { userId, status: RefreshTokenStatus.ACTIVE },
      { status: RefreshTokenStatus.REVOKED, revokedAt: new Date() },
    );
    this.realtimeGateway?.disconnectUserSockets(userId);
    return {
      success: true,
      message: 'Đã hủy bỏ toàn bộ phiên làm việc trên mọi thiết bị.',
    };
  }

  /**
   * Lấy thông tin user đang đăng nhập kèm danh sách permissions cơ bản (synchronous).
   */
  getMe(user: User): MeResponse {
    const permissions = [...(ROLE_PERMISSIONS[user.role] ?? [])];
    const portalRole: StaffPortalResolvedRole =
      user.role === 'ADMIN'
        ? 'ADMIN'
        : user.role === 'CUSTOMER'
          ? 'CUSTOMER'
          : 'RECEPTIONIST';
    const defaultLandingRoute =
      user.role === 'ADMIN'
        ? '/dashboard'
        : user.role === 'CUSTOMER'
          ? '/home'
          : '/customers';

    return {
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      address: user.address,
      avatarUrl: user.avatarUrl,
      role: user.role,
      status: user.status,
      isEmailVerified: !!user.emailVerifiedAt,
      emailVerifiedAt: user.emailVerifiedAt,
      lastLoginAt: user.lastLoginAt,
      permissions,
      portalRole,
      isHotelManager: false,
      isReceptionist: user.role === 'EMPLOYEE',
      managedHotelIds: [],
      assignedHotelIds: [],
      hotelAssignments: [],
      defaultLandingRoute,
    };
  }

  /**
   * Bổ sung phân quyền thực tế ở cấp khách sạn (Quản lý khách sạn vs Nhân viên lễ tân)
   * và đường dẫn trang đích mặc định ngay khi đăng nhập / làm mới phiên.
   */
  async getEnrichedMe(user: User): Promise<MeResponse> {
    const base = this.getMe(user);
    if (user.role === 'CUSTOMER') {
      return base;
    }
    if (user.role === 'ADMIN') {
      return {
        ...base,
        permissions: [...new Set([...base.permissions, 'analytics.hotel_statistics', 'customers.read'])],
        portalRole: 'ADMIN',
        isHotelManager: false,
        isReceptionist: false,
        defaultLandingRoute: '/dashboard',
      };
    }

    if (typeof this.dataSource?.query !== 'function') {
      return base;
    }

    try {
      const rows = await this.dataSource.query(
        `SELECT
           hs.hotel_id AS hotelId,
           h.name AS hotelName,
           hs.staff_role AS staffRole
         FROM hotel_staff hs
         LEFT JOIN hotels h ON h.id = hs.hotel_id
         WHERE hs.staff_user_id = ?
           AND hs.status = 'ACTIVE'
           AND (h.id IS NULL OR h.deleted_at IS NULL)
         ORDER BY hs.assigned_at DESC, hs.id ASC`,
        [user.id],
      );

      const assignments: StaffHotelAssignmentSummary[] = (Array.isArray(rows) ? rows : []).map(
        (r: Record<string, unknown>) => {
          const roleStr = String(r.staffRole || 'EMPLOYEE');
          const upper = roleStr.toUpperCase();
          return {
            hotelId: String(r.hotelId),
            hotelName: r.hotelName ? String(r.hotelName) : null,
            staffRole: roleStr,
            isManager:
              upper === 'MANAGER' ||
              upper === 'QUAN_LY' ||
              upper === 'OWNER' ||
              upper === 'CHU_KHACH_SAN',
          };
        },
      );

      const assignedHotelIds = [...new Set(assignments.map((a) => a.hotelId))];
      const managedHotelIds = [
        ...new Set(assignments.filter((a) => a.isManager).map((a) => a.hotelId)),
      ];
      const isHotelManager = managedHotelIds.length > 0;
      const isReceptionist = !isHotelManager;

      const extraPerms = isHotelManager
        ? ['customers.read', 'analytics.hotel_statistics', 'promotions.manage']
        : ['customers.read'];

      return {
        ...base,
        permissions: [...new Set([...base.permissions, ...extraPerms])],
        portalRole: isHotelManager ? 'HOTEL_MANAGER' : 'RECEPTIONIST',
        isHotelManager,
        isReceptionist,
        managedHotelIds,
        assignedHotelIds,
        hotelAssignments: assignments,
        defaultLandingRoute: isHotelManager ? '/hotel-statistics' : '/customers',
      };
    } catch {
      return base;
    }
  }
}
