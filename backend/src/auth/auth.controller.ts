import {
  BadRequestException,
  Body,
  CallHandler,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Injectable,
  NestInterceptor,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { diskStorage } from 'multer';
import { Observable, catchError, throwError } from 'rxjs';
import * as path from 'path';
import * as fs from 'fs';

import { AuthService } from './auth.service';
import { EmailSecurityService } from './email-security.service';
import { CurrentUser } from './decorators/current-user.decorator';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';
import { ValidateEmailDto } from './dto/validate-email.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { User } from '../users/entities/user.entity';
import { RateLimiterGuard } from '../rate-limit/rate-limiter.guard';
import { RateLimit } from '../rate-limit/rate-limit.decorator';
import {
  assertValidImageMagicBytes,
  deletePhysicalFile,
} from '../hotels/upload-image.config';

export class RefreshOrLogoutBodyDto {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  refreshToken?: string;
}

const ALLOWED_AVATAR_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const avatarMulterOptions = {
  storage: diskStorage({
    destination: (_req: any, _file: any, cb: any) => {
      const dir = path.join(process.cwd(), 'uploads', 'avatars');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req: any, file: any, cb: any) => {
      const rawExt = path.extname(file.originalname || '').toLowerCase();
      const safeExt = ALLOWED_AVATAR_EXTENSIONS.has(rawExt) ? rawExt : '.jpg';
      cb(null, `avatar-${Date.now()}-${Math.round(Math.random() * 1e9)}${safeExt}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req: any, file: any, cb: any) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/jpg'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!allowed.includes(file.mimetype) || !ALLOWED_AVATAR_EXTENSIONS.has(ext)) {
      return cb(
        new BadRequestException('Chỉ chấp nhận ảnh JPG, PNG, WEBP hợp lệ.'),
        false,
      );
    }
    cb(null, true);
  },
};

/**
 * Interceptor bảo vệ chống rác ổ đĩa:
 * Nếu Multer đã lưu file avatar vào ổ đĩa nhưng ValidationPipe (DTO) hoặc bất kỳ bước kiểm tra
 * email/tục tĩu nào ném lỗi, lập tức xóa sạch file tạm ngay lập tức.
 */
@Injectable()
export class CleanupUploadedAvatarOnErrorInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    return next.handle().pipe(
      catchError((err) => {
        try {
          const req = context.switchToHttp().getRequest<Request & { file?: Express.Multer.File }>();
          if (req?.file?.filename) {
            deletePhysicalFile(`/uploads/avatars/${req.file.filename}`);
          }
        } catch {
          // ignore cleanup error
        }
        return throwError(() => err);
      }),
    );
  }
}

@Controller('auth')
@UseGuards(RateLimiterGuard)
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
    private readonly emailSecurityService: EmailSecurityService,
  ) {}

  /**
   * Lấy địa chỉ IP của Client để quản lý vi phạm và chống spam.
   * E09 (SEC-15): Chỉ tin tưởng X-Forwarded-For khi đứng sau reverse proxy được cấu hình (TRUST_PROXY=true).
   */
  private getClientIp(req: Request): string {
    if (process.env.TRUST_PROXY === 'true') {
      const forwarded = req.headers['x-forwarded-for'];
      if (typeof forwarded === 'string') {
        return forwarded.split(',')[0].trim();
      }
      if (Array.isArray(forwarded)) {
        return forwarded[0].trim();
      }
    }
    const rawIp = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    return rawIp.startsWith('::ffff:') ? rawIp.replace('::ffff:', '') : rawIp;
  }

  /**
   * Lấy danh sách các Origin hợp lệ được phép thực hiện thao tác Cookie nhạy cảm (Refresh / Logout)
   */
  private getAllowedOrigins(): Set<string> {
    const raw =
      this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3000';
    const origins = new Set<string>();
    for (const item of raw.split(',')) {
      const trimmed = item.trim().replace(/\/+$/, '');
      if (trimmed) origins.add(trimmed);
    }
    if (process.env.NODE_ENV !== 'production') {
      origins.add('http://localhost:3000');
      origins.add('http://127.0.0.1:3000');
    }
    return origins;
  }

  /**
   * Kiểm tra nghiêm ngặt Origin + Sec-Fetch-Site + Custom Header X-Requested-With + X-Auth-Context
   * chống tấn công CSRF, Cross-Site Cookie Replay và công cụ tự động (Postman / cURL) chọc phá.
   */
  private assertTrustedCookieRequest(
    req: Request,
    options?: { requireStrictCustomHeaders?: boolean },
  ): 'customer' | 'staff' | undefined {
    const headers = req.headers || {};

    // 1. Chặn tuyệt đối yêu cầu cross-site từ trình duyệt lạ
    const secFetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetchSite === 'cross-site') {
      throw new ForbiddenException(
        'CSRF_BLOCKED: Từ chối yêu cầu xác thực từ nguồn chéo (cross-site).',
      );
    }

    // 2. Chặn các công cụ đâm chọc phổ biến (Postman, Insomnia, cURL, Python requests...)
    const ua = String(headers['user-agent'] || '');
    if (
      /postmanruntime|insomnia|curl\/|python-requests|go-http-client|httpie|wget\//i.test(
        ua,
      )
    ) {
      throw new ForbiddenException(
        'AUTOMATED_TOOL_BLOCKED: Từ chối yêu cầu từ công cụ bên ngoài trình duyệt.',
      );
    }

    // 3. Đối chiếu Origin / Referer với danh sách Frontend chính thống
    const allowedOrigins = this.getAllowedOrigins();
    const rawOrigin = typeof headers.origin === 'string' ? headers.origin.trim().replace(/\/+$/, '') : '';
    let resolvedOrigin = rawOrigin;
    if (!resolvedOrigin && typeof headers.referer === 'string') {
      try {
        resolvedOrigin = new URL(headers.referer).origin;
      } catch {
        resolvedOrigin = '';
      }
    }

    if (options?.requireStrictCustomHeaders) {
      if (!resolvedOrigin || !allowedOrigins.has(resolvedOrigin)) {
        throw new ForbiddenException(
          'ORIGIN_MISMATCH: Nguồn gốc yêu cầu (Origin) không hợp lệ hoặc không được cấp phép.',
        );
      }

      const requestedWith = String(headers['x-requested-with'] || '');
      if (requestedWith !== 'Traveleke-WebClient') {
        throw new ForbiddenException(
          'MISSING_CLIENT_SIGNATURE: Yêu cầu thiếu chữ ký định danh trình khách Web hợp lệ.',
        );
      }

      const authContext = String(headers['x-auth-context'] || '').toLowerCase();
      if (authContext !== 'customer' && authContext !== 'staff') {
        throw new ForbiddenException(
          'INVALID_AUTH_CONTEXT: Thiếu hoặc sai ngữ cảnh xác thực (X-Auth-Context).',
        );
      }
      return authContext;
    }

    if (resolvedOrigin && !allowedOrigins.has(resolvedOrigin)) {
      throw new ForbiddenException(
        'ORIGIN_MISMATCH: Nguồn gốc yêu cầu (Origin) không được cấp phép.',
      );
    }

    const authContext = String(headers['x-auth-context'] || '').toLowerCase();
    if (authContext === 'customer' || authContext === 'staff') {
      return authContext;
    }
    return undefined;
  }

  /**
   * POST /api/auth/validate-email
   * Kiểm tra email có thật không, có tục tĩu/ảo không trước khi đăng ký.
   * Nếu phát hiện tục tĩu / domain ảo / spam lặp lại, kích hoạt khóa 10 phút -> 10 giờ.
   */
  @Post('validate-email')
  @HttpCode(HttpStatus.OK)
  @RateLimit({
    slidingWindow: {
      limit: 15,
      windowMs: 60_000,
    },
  })
  async validateEmail(@Body() dto: ValidateEmailDto, @Req() req: Request) {
    const clientIp = this.getClientIp(req);
    if (dto.fullName) {
      await this.emailSecurityService.validateProfileFields(
        { fullName: dto.fullName },
        clientIp,
      );
    }
    await this.emailSecurityService.validateEmail(dto.email, clientIp, {
      preview: dto.preview,
    });
    return {
      success: true,
      valid: true,
      message: 'Địa chỉ email hợp lệ.',
    };
  }

  /**
   * POST /api/auth/register
   * Đăng ký tài khoản khách hàng mới (có thể upload avatar).
   * - Kiểm tra Magic Bytes thực tế của ảnh + tự động xóa ngay file ảnh nếu đăng ký bị từ chối.
   * - Lọc nghiêm ngặt email ảo / gõ bừa / từ ngữ tục tĩu trong cả Email, Họ tên và Địa chỉ.
   * - Tài khoản Gmail thật chưa bấm xác nhận sẽ ở trạng thái INACTIVE (chưa xác thực);
   *   tài khoản rác / hộp thư không tồn tại bị xóa sạch kèm ảnh trong vòng <= 2 phút.
   */
  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  @RateLimit({
    slidingWindow: {
      limit: 5,
      windowMs: 60_000,
    },
  })
  @UseInterceptors(
    FileInterceptor('avatar', avatarMulterOptions),
    CleanupUploadedAvatarOnErrorInterceptor,
  )
  async register(
    @Body() dto: RegisterDto,
    @Req() req: Request,
    @UploadedFile() avatarFile?: Express.Multer.File,
  ) {
    const clientIp = this.getClientIp(req);
    const avatarUrl = avatarFile
      ? `/uploads/avatars/${avatarFile.filename}`
      : undefined;

    try {
      // 1. Nếu có upload ảnh đại diện, kiểm tra chữ ký nhị phân (Magic Bytes) chống file độc hại giả dạng ảnh
      if (avatarFile?.path) {
        assertValidImageMagicBytes(avatarFile.path);
      }

      // 2. Kiểm tra ngôn từ trong Họ tên & Địa chỉ + kiểm tra an ninh Email
      await this.emailSecurityService.validateProfileFields(
        { fullName: dto.fullName, address: dto.address },
        clientIp,
      );
      await this.emailSecurityService.validateEmail(dto.email, clientIp, {
        preview: false,
      });

      const data = await this.authService.register(dto, avatarUrl, clientIp);
      return {
        success: true,
        message:
          'Đăng ký tài khoản thành công! Chúng tôi đã gửi email xác thực tới địa chỉ Gmail của bạn. Tài khoản hiện ở trạng thái chờ xác nhận — vui lòng bấm vào liên kết trong Gmail để kích hoạt.',
        data,
      };
    } catch (err) {
      if (avatarUrl) {
        deletePhysicalFile(avatarUrl);
      }
      throw err;
    }
  }

  /**
   * POST /api/auth/verify-email
   * API xác thực email từ Opaque Token một lần (dành cho frontend SPA gọi)
   */
  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  @RateLimit({
    slidingWindow: {
      limit: 15,
      windowMs: 60_000,
    },
  })
  async verifyEmail(@Body() dto: VerifyEmailDto) {
    return this.authService.verifyEmail(dto.token);
  }

  /**
   * GET /api/auth/verify-email?token=xxx
   * Không tiêu thụ token một lần ngay trên GET (tránh trình quét link tự động của Gmail làm mất hiệu lực link trước khi khách bấm).
   * Chuyển hướng an toàn về trang Frontend để thực hiện xác nhận qua POST.
   */
  @Get('verify-email')
  async verifyEmailRedirect(
    @Query('token') token: string,
    @Res() res: Response,
  ) {
    const frontendUrl = this.configService.get<string>(
      'FRONTEND_URL',
      'http://localhost:3000',
    );
    if (!token || typeof token !== 'string') {
      return res.redirect(
        `${frontendUrl}/verify-email?error=${encodeURIComponent('Thiếu mã xác thực tài khoản.')}`,
      );
    }
    return res.redirect(
      `${frontendUrl}/verify-email?token=${encodeURIComponent(token.trim())}`,
    );
  }

  /**
   * POST /api/auth/resend-verification
   * Gửi lại liên kết xác thực tới Gmail của khách hàng
   * Giới hạn tối đa 3 lần/phút/IP để tránh spam cạn quota mail service.
   */
  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  @RateLimit({
    slidingWindow: {
      limit: 3,
      windowMs: 60_000,
    },
  })
  async resendVerification(
    @Body() dto: ResendVerificationDto,
    @Req() req: Request,
  ) {
    const clientIp = this.getClientIp(req);
    await this.emailSecurityService.checkLockoutAsync(clientIp);
    return this.authService.resendVerification(dto.email);
  }

  private extractCookie(req: Request, name: string): string | undefined {
    const header = req.headers.cookie;
    if (!header) return undefined;
    const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : undefined;
  }

  private buildRefreshCookieOptions() {
    return {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: (process.env.NODE_ENV === 'production' ? 'strict' : 'lax') as
        | 'strict'
        | 'lax',
      path: '/api/auth',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    };
  }

  private clearScopedRefreshCookies(
    res: Response,
    scope: 'customer' | 'staff' | 'all',
  ) {
    const paths = ['/api/auth', '/'];
    for (const p of paths) {
      if (scope === 'customer' || scope === 'all') {
        res.clearCookie?.('traveleke_customer_refresh_token', { path: p });
      }
      if (scope === 'staff' || scope === 'all') {
        res.clearCookie?.('traveleke_staff_refresh_token', { path: p });
      }
      res.clearCookie?.('traveleke_refresh_token', { path: p });
    }
  }

  /**
   * POST /api/auth/login
   * Đăng nhập và nhận Access Token ngắn hạn (chỉ giữ trong RAM trình duyệt) + HttpOnly Refresh Cookie tách biệt.
   */
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @RateLimit({
    slidingWindow: {
      limit: 10,
      windowMs: 60_000,
    },
  })
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const clientIp = this.getClientIp(req);
    const userAgent = req.headers['user-agent'] as string | undefined;

    const token = await this.authService.login(dto, {
      ipAddress: clientIp,
      userAgent,
    });

    if (token.refresh_token) {
      const cookieOpts = this.buildRefreshCookieOptions();
      const isCustomer = token.user?.role === 'CUSTOMER';
      const scopedCookieName = isCustomer
        ? 'traveleke_customer_refresh_token'
        : 'traveleke_staff_refresh_token';

      // Xóa cookie cũ ở path '/' nếu từng tồn tại và gán cookie HttpOnly cô lập tại '/api/auth'
      res.clearCookie?.(scopedCookieName, { path: '/' });
      res.clearCookie?.('traveleke_refresh_token', { path: '/' });
      res.cookie(scopedCookieName, token.refresh_token, cookieOpts);
    }

    const { refresh_token: _omittedRefreshToken, ...safeLoginData } = token;

    return {
      success: true,
      message: 'Đăng nhập thành công.',
      data: safeLoginData,
    };
  }

  /**
   * POST /api/auth/refresh
   * Token Rotation Engine:
   * - CHỈ đọc Refresh Token từ HttpOnly Cookie (từ chối nhận qua JSON body).
   * - Bắt buộc kiểm tra Origin + Sec-Fetch-Site + X-Requested-With + X-Auth-Context.
   * - Đối chiếu Database (token_hash, familyId, User-Agent, Role) và xoay vòng thay thế Cookie cũ bằng Cookie mới.
   */
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @RateLimit({
    slidingWindow: {
      limit: 30,
      windowMs: 60_000,
    },
  })
  async refresh(
    @Body() _dto: RefreshOrLogoutBodyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const authContext = this.assertTrustedCookieRequest(req, {
      requireStrictCustomHeaders: true,
    })!;
    const clientIp = this.getClientIp(req);
    const userAgent = req.headers['user-agent'] as string | undefined;

    const rawToken =
      authContext === 'customer'
        ? this.extractCookie(req, 'traveleke_customer_refresh_token')
        : this.extractCookie(req, 'traveleke_staff_refresh_token');

    try {
      const result = await this.authService.rotateRefreshToken(rawToken || '', {
        ipAddress: clientIp,
        userAgent,
        expectedContext: authContext,
      });

      if (result.refresh_token) {
        const cookieOpts = this.buildRefreshCookieOptions();
        const scopedCookieName =
          result.user?.role === 'CUSTOMER'
            ? 'traveleke_customer_refresh_token'
            : 'traveleke_staff_refresh_token';
        res.clearCookie?.(scopedCookieName, { path: '/' });
        res.clearCookie?.('traveleke_refresh_token', { path: '/' });
        res.cookie(scopedCookieName, result.refresh_token, cookieOpts);
      }

      const { refresh_token: _omittedRotatedToken, ...safeRefreshData } = result;

      return {
        success: true,
        message: 'Làm mới phiên đăng nhập thành công.',
        data: safeRefreshData,
      };
    } catch (err) {
      // Nếu token hết hạn / không hợp lệ / phát hiện giả mạo -> xóa luôn cookie hỏng ở trình duyệt
      this.clearScopedRefreshCookies(res, authContext);
      throw err;
    }
  }

  /**
   * GET /api/auth/me
   * Lấy thông tin user đang đăng nhập kèm danh sách permissions.
   */
  @Get('me')
  @UseGuards(JwtAuthGuard)
  async getMe(@CurrentUser() user: User) {
    const me =
      typeof this.authService.getEnrichedMe === 'function'
        ? await this.authService.getEnrichedMe(user)
        : this.authService.getMe(user);
    return {
      success: true,
      data: me,
    };
  }

  /**
   * POST /api/auth/logout
   * Hủy bỏ phiên đăng nhập (Revoke Session / Token Family) và xóa sạch HttpOnly Cookie.
   */
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(
    @Body() _dto: RefreshOrLogoutBodyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const authContext = this.assertTrustedCookieRequest(req, {
      requireStrictCustomHeaders: false,
    });

    const rawToken =
      authContext === 'customer'
        ? this.extractCookie(req, 'traveleke_customer_refresh_token')
        : authContext === 'staff'
          ? this.extractCookie(req, 'traveleke_staff_refresh_token')
          : this.extractCookie(req, 'traveleke_customer_refresh_token') ||
            this.extractCookie(req, 'traveleke_staff_refresh_token') ||
            this.extractCookie(req, 'traveleke_refresh_token');

    const { sessionId, userId } = this.authService.extractSessionFromBearer(
      req.headers.authorization as string | undefined,
    );

    await this.authService.logout(rawToken, sessionId, userId);

    this.clearScopedRefreshCookies(res, authContext || 'all');

    return {
      success: true,
      message: 'Đăng xuất thành công. Phiên làm việc đã được hủy bỏ an toàn.',
    };
  }

  /**
   * POST /api/auth/logout-all
   * Thu hồi toàn bộ phiên đăng nhập trên tất cả thiết bị của người dùng hiện tại.
   */
  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async logoutAll(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.authService.logoutAll(user.id);
    this.clearScopedRefreshCookies(res, 'all');

    return {
      success: true,
      message: 'Đã đăng xuất toàn bộ phiên làm việc trên mọi thiết bị.',
    };
  }
}
