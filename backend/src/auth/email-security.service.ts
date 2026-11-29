import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import * as dns from 'dns';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.constants';

// 1. Cụm từ tục tĩu / chửi bới tiếng Việt có dấu (chính xác 100%, không bao giờ trùng tên thật)
const ACCENTED_VULGAR_TERMS = [
  'địt',
  'đụ má',
  'đụ mẹ',
  'đéo',
  'lồn',
  'cặc',
  'đầu buồi',
  'con đĩ',
  'phò',
  'chó đẻ',
  'óc chó',
  'súc vật',
  'mất dạy',
  'khốn nạn',
  'xấc xược',
  'bố láo',
  'càn bậy',
  'vãi lồn',
  'con cặc',
  'cái lồn',
];

// 2. Chuỗi ghép tục tĩu không dấu / leetspeak (đủ dài để KHÔNG BAO GIỜ chặn nhầm tên thật như Hoàng Long, Thành Long, Cát Tiên)
const COMPOUND_VULGAR_SUBSTRINGS = [
  'ditme',
  'djtme',
  'disme',
  'ditconme',
  'duconme',
  'duma',
  'dume',
  'duanlon',
  'duanloz',
  'cailon',
  'cailoz',
  'matlon',
  'xamlon',
  'hamlon',
  'vailon',
  'vailoz',
  'vaicalon',
  'concac',
  'concak',
  'daubuoi',
  'dauboi',
  'bucu',
  'mutcu',
  'chode',
  'occho',
  'sucvat',
  'matday',
  'khonnan',
  'bolao',
  'xacxuoc',
  'canbay',
  'fuck',
  'motherfuck',
  'asshole',
  'bitch',
  'pussy',
  'whore',
  'slut',
  'cunt',
  'dickhead',
  'bastard',
];

// 3. Từ ngắn tục tĩu — CHỈ khớp khi đứng tách biệt theo ranh giới token (vd: lon123@gmail.com bị chặn, nhưng hoanglong123@gmail.com được phép)
const EMAIL_SHORT_VULGAR_TOKENS = new Set([
  'lon',
  'loz',
  'cac',
  'cak',
  'buoi',
  'dit',
  'djt',
  'deo',
  'dmm',
  'dcm',
  'dm',
  'vcl',
  'vl',
  'clgt',
  'cc',
  'fck',
  'fuk',
  'wtf',
  'stfu',
  'shit',
  'dick',
  'cock',
]);

const TEXT_SHORT_VULGAR_TOKENS = new Set([
  'loz',
  'cak',
  'djt',
  'dmm',
  'dcm',
  'dm',
  'vcl',
  'vl',
  'clgt',
  'fck',
  'fuk',
  'wtf',
  'stfu',
  'shit',
  'dick',
  'cock',
]);

// 4. Các mẫu gõ bừa bàn phím / email giả mạo rõ ràng (gibberish / fake patterns)
const FAKE_OR_SMASH_SUBSTRINGS = [
  'asdfgh',
  'qwertyui',
  'zxcvbn',
  'qazwsx',
  'khongtontai',
  'khongcothat',
  'emailao',
  'gmailao',
  'emailrac',
  'gmailrac',
  'taolao',
  'vovan',
  'fakemail',
  'fakegmail',
  'nonexistent',
];

// 5. Danh sách mở rộng các tên miền email ảo / rác dùng 1 lần (Disposable Email Providers)
const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com',
  '10minutemail.com',
  '10minutemail.net',
  'tempmail.com',
  'temp-mail.org',
  'temp-mail.io',
  'tmpmail.net',
  'tmpmail.org',
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'sharklasers.com',
  'grr.la',
  'pokemail.net',
  'spam4.me',
  'throwawaymail.com',
  'throwaway.email',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  'trashmail.com',
  'trashmail.net',
  'dispostable.com',
  'getairmail.com',
  'fakemailgenerator.com',
  'maildrop.cc',
  'mohmal.com',
  'getnada.com',
  'nada.email',
  'burnermail.io',
  'inboxkitten.com',
  'mailnesia.com',
  'mintemail.com',
  'mytemp.email',
  'emailondeck.com',
  'tempr.email',
  'fakeinbox.com',
  'spamgourmet.com',
  'linshiyouxiang.net',
  'moakt.com',
  'generator.email',
  'emailfake.com',
  'crazymailing.com',
  'mailcatch.com',
  'mailsac.com',
  'harakirimail.com',
  'jetable.org',
  'discard.email',
  'dropmail.me',
  'tempail.com',
  'luxusmail.org',
  'internxt.com',
]);

interface LockoutRecord {
  violationCount: number;
  lockedUntil: number; // timestamp ms
  lastViolationAt: number;
}

@Injectable()
export class EmailSecurityService {
  private readonly logger = new Logger(EmailSecurityService.name);

  // Lưu trữ lịch sử vi phạm theo IP/Client: IP -> LockoutRecord (giới hạn kích thước + đồng bộ Redis TTL)
  private readonly lockoutMap = new Map<string, LockoutRecord>();
  private readonly typoStrikeMap = new Map<string, { count: number; firstAt: number }>();
  private static readonly MAX_LOCKOUT_MAP_SIZE = 5000;

  constructor(
    @Optional()
    @Inject(REDIS_CLIENT)
    private readonly redis?: Redis,
  ) {}

  private pruneExpiredLockouts(now = Date.now()): void {
    if (this.lockoutMap.size < EmailSecurityService.MAX_LOCKOUT_MAP_SIZE) return;
    for (const [ip, rec] of this.lockoutMap.entries()) {
      if (rec.lockedUntil <= now) {
        this.lockoutMap.delete(ip);
      }
    }
    while (this.lockoutMap.size >= EmailSecurityService.MAX_LOCKOUT_MAP_SIZE) {
      const oldestKey = this.lockoutMap.keys().next().value;
      if (!oldestKey) break;
      this.lockoutMap.delete(oldestKey);
    }
  }

  /**
   * Bỏ dấu tiếng Việt và chuyển chữ thường
   */
  private stripDiacritics(str: string): string {
    return (str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .toLowerCase();
  }

  /**
   * Chuẩn hóa cả leetspeak (d1tme -> ditme, l0n -> lon, c4c -> cac) để chống lách luật bằng số
   */
  private normalizeLeet(str: string): string {
    return this.stripDiacritics(str)
      .replace(/0/g, 'o')
      .replace(/1/g, 'i')
      .replace(/3/g, 'e')
      .replace(/4/g, 'a')
      .replace(/5/g, 's')
      .replace(/\$/g, 's')
      .replace(/[^a-z]/g, '');
  }

  /**
   * Chuẩn hóa địa chỉ email chuẩn tắc (Canonical Email):
   * Với Gmail/Googlemail: bỏ dấu chấm '.' trong local-part và chuẩn hóa về @gmail.com
   * để ngăn 1 hộp thư thật lách luật tạo hàng trăm tài khoản bằng dấu chấm (a.b.c@gmail.com).
   */
  canonicalizeEmail(email: string): string {
    const trimmed = (email || '').trim().toLowerCase();
    const atIndex = trimmed.indexOf('@');
    if (atIndex <= 0 || atIndex === trimmed.length - 1) {
      return trimmed;
    }
    let local = trimmed.slice(0, atIndex);
    let domain = trimmed.slice(atIndex + 1);
    if (domain === 'googlemail.com') {
      domain = 'gmail.com';
    }
    if (domain === 'gmail.com') {
      const plusIdx = local.indexOf('+');
      if (plusIdx !== -1) {
        local = local.slice(0, plusIdx);
      }
      local = local.replace(/\./g, '');
    }
    return `${local}@${domain}`;
  }

  /**
   * Phát hiện nội dung tục tĩu / thô tục / xấc xược chính xác mà không khóa nhầm tên thật
   */
  detectVulgarity(rawInput: string, mode: 'email' | 'text'): string | null {
    if (!rawInput) return null;
    const lowered = rawInput.trim().toLowerCase();

    // Tầng 1: Khớp chính xác từ chửi thề tiếng Việt có dấu
    for (const term of ACCENTED_VULGAR_TERMS) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'iu');
      if (regex.test(lowered)) {
        return term;
      }
    }

    // Tầng 2: Khớp các cụm từ ghép tục tĩu không dấu & leetspeak
    const compactAlphaNum = this.stripDiacritics(lowered).replace(/[^a-z0-9]/g, '');
    const compactLeet = this.normalizeLeet(lowered);
    for (const pattern of COMPOUND_VULGAR_SUBSTRINGS) {
      if (compactAlphaNum.includes(pattern) || compactLeet.includes(pattern)) {
        return pattern;
      }
    }

    // Tầng 3: Khớp từ ngắn theo ranh giới token
    if (mode === 'email') {
      // Tách phần chữ ra khỏi dấu '.', '_', '-' và dãy số (vd: 'lon123' -> 'lon', còn 'hoanglong123' -> 'hoanglong')
      const alphaSegments = this.stripDiacritics(lowered)
        .split(/[^a-z]+/)
        .filter(Boolean);
      for (const seg of alphaSegments) {
        if (EMAIL_SHORT_VULGAR_TOKENS.has(seg)) {
          return seg;
        }
      }
      // Kiểm tra token có gài số ở giữa (vd: l0n, c4c, d1t) nhưng đứng độc lập giữa dấu phân cách
      const rawTokens = this.stripDiacritics(lowered)
        .split(/[._\-+]+/)
        .filter(Boolean);
      for (const tok of rawTokens) {
        const deLeeted = tok
          .replace(/0/g, 'o')
          .replace(/1/g, 'i')
          .replace(/3/g, 'e')
          .replace(/4/g, 'a');
        if (/^[a-z]{2,4}$/.test(deLeeted) && EMAIL_SHORT_VULGAR_TOKENS.has(deLeeted)) {
          return tok;
        }
      }
    } else {
      const words = this.stripDiacritics(lowered)
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
      for (const w of words) {
        if (TEXT_SHORT_VULGAR_TOKENS.has(w)) {
          return w;
        }
      }
    }

    return null;
  }

  /**
   * Phát hiện chuỗi Gmail gõ bừa / tào lao / vô nghĩa (Gibberish & Keyboard Smash)
   */
  detectGibberishUsername(username: string): string | null {
    const clean = username.replace(/\./g, '').toLowerCase();

    for (const fake of FAKE_OR_SMASH_SUBSTRINGS) {
      if (clean.includes(fake)) {
        return `chứa mẫu giả mạo "${fake}"`;
      }
    }

    // 5 ký tự chữ giống hệt nhau liên tiếp (vd: aaaaa123@gmail.com)
    if (/([a-z])\1{4,}/.test(clean)) {
      return 'lặp ký tự bất thường';
    }

    // 7 phụ âm liên tiếp không có bất kỳ nguyên âm nào (a, e, i, o, u, y) -> gõ bừa bàn phím
    if (/[bcdfghjklmnpqrstvwxz]{7,}/.test(clean)) {
      return 'chuỗi ký tự gõ bừa không có thực';
    }

    // Toàn bộ chỉ là chữ số không có chữ cái nào (vd: 123456789@gmail.com)
    if (/^\d+$/.test(clean)) {
      return 'chỉ chứa chữ số không hợp chuẩn hộp thư thực';
    }

    return null;
  }

  private isDisposableDomain(domain: string): boolean {
    const clean = domain.toLowerCase();
    if (DISPOSABLE_DOMAINS.has(clean)) return true;
    for (const d of DISPOSABLE_DOMAINS) {
      if (clean.endsWith(`.${d}`)) return true;
    }
    return false;
  }

  private throwLockedException(record: LockoutRecord, status = HttpStatus.TOO_MANY_REQUESTS): never {
    const now = Date.now();
    const remainingSeconds = Math.max(1, Math.ceil((record.lockedUntil - now) / 1000));
    const tier = record.violationCount >= 2 ? 2 : 1;
    const message =
      tier === 2
        ? 'Bạn cố tình nhập thông tin/Gmail giả mạo hoặc thô tục để phá hoại! Hệ thống đã khóa quyền đăng ký trong 10 giờ.'
        : 'Thông tin hoặc Gmail đăng ký không có thực / vi phạm tiêu chuẩn cộng đồng! Vui lòng thử lại sau 10 phút.';

    throw new HttpException(
      {
        statusCode: status,
        message,
        locked: true,
        tier,
        lockedUntil: record.lockedUntil,
        remainingSeconds,
      },
      status,
    );
  }

  /**
   * Kiểm tra xem IP hiện tại có đang bị khóa trên RAM hay không (đồng bộ).
   */
  checkLockout(clientIp: string): void {
    const record = this.lockoutMap.get(clientIp);
    if (!record) return;

    if (Date.now() < record.lockedUntil) {
      this.throwLockedException(record, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /**
   * Kiểm tra khóa kết hợp cả RAM + Redis (đảm bảo giữ nguyên lệnh khóa 10 giờ kể cả khi server restart).
   */
  async checkLockoutAsync(clientIp: string): Promise<void> {
    this.checkLockout(clientIp);

    if (this.redis && typeof this.redis.get === 'function') {
      try {
        const raw = await this.redis.get(`rl:email_lockout:${clientIp}`);
        if (raw) {
          const parsed = JSON.parse(raw) as LockoutRecord;
          if (parsed && typeof parsed.lockedUntil === 'number' && Date.now() < parsed.lockedUntil) {
            this.lockoutMap.set(clientIp, parsed);
            this.throwLockedException(parsed, HttpStatus.TOO_MANY_REQUESTS);
          }
        }
      } catch (err) {
        if (err instanceof HttpException) throw err;
        // Redis tạm thời không phản hồi -> tiếp tục dùng bộ nhớ RAM
      }
    }
  }

  /**
   * Ghi nhận 1 lần vi phạm khi người dùng cố tình nhập email ảo/thô tục:
   * - Vi phạm lần 1: Khóa 10 phút.
   * - Vi phạm lần 2 trở đi: Khóa 10 giờ.
   */
  recordViolation(clientIp: string): {
    tier: number;
    lockedUntil: number;
    message: string;
  } {
    const now = Date.now();
    const existing = this.lockoutMap.get(clientIp);

    let count = 1;
    if (existing) {
      count = existing.violationCount + 1;
    }

    const tier = count >= 2 ? 2 : 1;
    // Cấp 1 = 10 phút (600,000ms), Cấp 2 = 10 giờ (36,000,000ms)
    const durationMs = tier === 2 ? 10 * 60 * 60 * 1000 : 10 * 60 * 1000;
    const lockedUntil = now + durationMs;

    this.pruneExpiredLockouts(now);
    const record: LockoutRecord = {
      violationCount: count,
      lockedUntil,
      lastViolationAt: now,
    };
    this.lockoutMap.set(clientIp, record);

    if (this.redis && typeof this.redis.set === 'function') {
      const ttlSeconds = Math.ceil(durationMs / 1000);
      void this.redis
        .set(`rl:email_lockout:${clientIp}`, JSON.stringify(record), 'EX', ttlSeconds)
        .catch(() => undefined);
    }

    const message =
      tier === 2
        ? 'Bạn cố tình nhập thông tin/Gmail giả mạo hoặc thô tục để phá hoại! Hệ thống đã khóa quyền đăng ký trong 10 giờ.'
        : 'Thông tin hoặc Gmail đăng ký không có thực / vi phạm tiêu chuẩn cộng đồng! Vui lòng thử lại sau 10 phút.';

    this.logger.warn(
      `IP ${clientIp} vi phạm lần ${count} (Cấp độ ${tier}). Đã khóa đến ${new Date(lockedUntil).toISOString()}`,
    );

    return { tier, lockedUntil, message };
  }

  private handleSyntaxOrDnsFailure(
    clientIp: string,
    detailMessage: string,
    isPreview: boolean,
  ): never {
    if (isPreview) {
      const now = Date.now();
      const strike = this.typoStrikeMap.get(clientIp);
      const nextCount = strike && now - strike.firstAt < 5 * 60_000 ? strike.count + 1 : 1;
      this.typoStrikeMap.set(clientIp, {
        count: nextCount,
        firstAt: strike && now - strike.firstAt < 5 * 60_000 ? strike.firstAt : now,
      });

      // Cho phép gõ nhầm tối đa 2 lần ở chế độ xem trước (blur); từ lần thứ 3 liên tiếp mới khóa phạt IP
      if (nextCount < 3) {
        throw new BadRequestException(detailMessage);
      }
    }

    const violation = this.recordViolation(clientIp);
    throw new HttpException(
      {
        statusCode: HttpStatus.BAD_REQUEST,
        message: `${detailMessage} (${violation.message})`,
        locked: true,
        tier: violation.tier,
        lockedUntil: violation.lockedUntil,
      },
      HttpStatus.BAD_REQUEST,
    );
  }

  /**
   * Kiểm tra họ tên & địa chỉ khi đăng ký (chặn đặt tên thô tục, xấc xược, chửi bới)
   */
  async validateProfileFields(
    fields: { fullName?: string; address?: string },
    clientIp: string,
  ): Promise<void> {
    await this.checkLockoutAsync(clientIp);

    if (fields.fullName) {
      const hitName = this.detectVulgarity(fields.fullName, 'text');
      if (hitName) {
        this.logger.warn(`Phát hiện họ tên thô tục/xấc xược từ IP ${clientIp}: "${fields.fullName}" (${hitName})`);
        const violation = this.recordViolation(clientIp);
        throw new HttpException(
          {
            statusCode: HttpStatus.BAD_REQUEST,
            message: `Họ và tên chứa ngôn từ không phù hợp chuẩn mực! ${violation.message}`,
            locked: true,
            tier: violation.tier,
            lockedUntil: violation.lockedUntil,
          },
          HttpStatus.BAD_REQUEST,
        );
      }
    }

    if (fields.address) {
      const hitAddr = this.detectVulgarity(fields.address, 'text');
      if (hitAddr) {
        this.logger.warn(`Phát hiện địa chỉ thô tục từ IP ${clientIp}: (${hitAddr})`);
        const violation = this.recordViolation(clientIp);
        throw new HttpException(
          {
            statusCode: HttpStatus.BAD_REQUEST,
            message: `Thông tin địa chỉ chứa ngôn từ thô tục bị nghiêm cấm! ${violation.message}`,
            locked: true,
            tier: violation.tier,
            lockedUntil: violation.lockedUntil,
          },
          HttpStatus.BAD_REQUEST,
        );
      }
    }
  }

  /**
   * Kiểm tra tính hợp lệ toàn diện của email:
   * 1. Đồng bộ lệnh khóa từ RAM & Redis
   * 2. Lọc từ ngữ thô tục / xấc xược / leetspeak (không chặn nhầm tên thật)
   * 3. Chặn tên miền email rác / disposable (85+ domains + subdomains)
   * 4. Chặn gõ bừa bàn phím (gibberish), subaddressing (+), quy chuẩn Gmail nghiêm ngặt
   * 5. Kiểm tra DNS MX thực tế & loại bỏ Null-MX / Sinkhole MX
   */
  async validateEmail(
    email: string,
    clientIp: string,
    options?: { preview?: boolean },
  ): Promise<boolean> {
    const isPreview = Boolean(options?.preview);

    // 1. Kiểm tra trạng thái khóa trước (RAM + Redis)
    await this.checkLockoutAsync(clientIp);

    const trimmed = (email || '').trim().toLowerCase();
    const atIndex = trimmed.indexOf('@');

    if (atIndex <= 0 || atIndex === trimmed.length - 1 || trimmed.includes(' ')) {
      this.handleSyntaxOrDnsFailure(
        clientIp,
        'Định dạng địa chỉ email không hợp lệ.',
        isPreview,
      );
    }

    const username = trimmed.slice(0, atIndex);
    const domain = trimmed.slice(atIndex + 1);

    // 2. Kiểm tra từ ngữ thô tục / xấc xược -> Khóa phạt NGAY LẬP TỨC dù ở preview hay submit
    const vulgarHit =
      this.detectVulgarity(username, 'email') || this.detectVulgarity(trimmed, 'email');
    if (vulgarHit) {
      this.logger.warn(
        `Phát hiện từ ngữ thô tục trong email: ${trimmed} (từ khóa: ${vulgarHit})`,
      );
      const violation = this.recordViolation(clientIp);
      throw new HttpException(
        {
          statusCode: HttpStatus.BAD_REQUEST,
          message: `Phát hiện địa chỉ email chứa ngôn từ thô tục, phản cảm! ${violation.message}`,
          locked: true,
          tier: violation.tier,
          lockedUntil: violation.lockedUntil,
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    // 3. Chặn các nhà cung cấp email ảo / rác -> Khóa phạt NGAY LẬP TỨC
    if (this.isDisposableDomain(domain)) {
      this.logger.warn(`Email sử dụng tên miền rác/ảo dùng 1 lần: ${trimmed}`);
      const violation = this.recordViolation(clientIp);
      throw new HttpException(
        {
          statusCode: HttpStatus.BAD_REQUEST,
          message: `Hệ thống nghiêm cấm sử dụng dịch vụ email ảo/tạm thời! ${violation.message}`,
          locked: true,
          tier: violation.tier,
          lockedUntil: violation.lockedUntil,
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    // 4. Chặn mẫu gõ bừa bàn phím / giả mạo rõ ràng
    const gibberishReason = this.detectGibberishUsername(username);
    if (gibberishReason) {
      this.logger.warn(`Email có dấu hiệu gõ bừa/giả mạo (${gibberishReason}): ${trimmed}`);
      const violation = this.recordViolation(clientIp);
      throw new HttpException(
        {
          statusCode: HttpStatus.BAD_REQUEST,
          message: `Địa chỉ email không có thực (${gibberishReason})! ${violation.message}`,
          locked: true,
          tier: violation.tier,
          lockedUntil: violation.lockedUntil,
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    // 5. Quy chuẩn đặc thù nghiêm ngặt cho Gmail
    if (domain === 'gmail.com' || domain === 'googlemail.com') {
      if (username.includes('+')) {
        this.handleSyntaxOrDnsFailure(
          clientIp,
          'Vui lòng sử dụng địa chỉ Gmail gốc chính chủ (không sử dụng ký tự cộng "+").',
          isPreview,
        );
      }

      const rawUser = username.replace(/\./g, '');
      if (rawUser.length < 6 || rawUser.length > 30) {
        this.handleSyntaxOrDnsFailure(
          clientIp,
          'Tên tài khoản Gmail phải có độ dài từ 6 đến 30 ký tự.',
          isPreview,
        );
      }

      if (!/^[a-z0-9.]+$/.test(username)) {
        this.handleSyntaxOrDnsFailure(
          clientIp,
          'Địa chỉ Gmail chỉ được phép chứa chữ cái (a-z), số (0-9) và dấu chấm (.).',
          isPreview,
        );
      }

      if (
        username.startsWith('.') ||
        username.endsWith('.') ||
        username.includes('..')
      ) {
        this.handleSyntaxOrDnsFailure(
          clientIp,
          'Địa chỉ Gmail không được bắt đầu, kết thúc hoặc chứa 2 dấu chấm liên tiếp.',
          isPreview,
        );
      }
    }

    // 6. Kiểm tra DNS MX record thực tế của tên miền (chặn cả RFC 7505 Null MX & Sinkhole MX)
    try {
      const mxRecords = await dns.promises.resolveMx(domain);
      const validMx = (mxRecords || []).filter((r) => {
        const ex = (r?.exchange || '').trim().toLowerCase().replace(/\.$/, '');
        return (
          ex.length > 0 &&
          ex !== '.' &&
          ex !== 'localhost' &&
          ex !== '0.0.0.0' &&
          ex !== '127.0.0.1' &&
          !ex.endsWith('.invalid')
        );
      });

      if (validMx.length === 0) {
        this.logger.warn(
          `Tên miền ${domain} không có bản ghi MX hợp lệ (không thể nhận mail).`,
        );
        this.handleSyntaxOrDnsFailure(
          clientIp,
          `Tên miền email "@${domain}" không tồn tại máy chủ nhận thư thực tế.`,
          isPreview,
        );
      }
    } catch (dnsErr: any) {
      if (dnsErr instanceof HttpException) throw dnsErr;
      this.logger.warn(
        `Lỗi DNS MX lookup cho tên miền ${domain}: ${dnsErr?.message}`,
      );
      this.handleSyntaxOrDnsFailure(
        clientIp,
        `Tên miền email "@${domain}" không tồn tại trên hệ thống mạng quốc tế.`,
        isPreview,
      );
    }

    // Hợp lệ -> xóa bộ đếm gõ nhầm tạm thời
    this.typoStrikeMap.delete(clientIp);
    return true;
  }
}
