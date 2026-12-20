import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { InjectRepository } from '@nestjs/typeorm';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { DataSource, Repository } from 'typeorm';

import { User } from '../../users/entities/user.entity';
import {
  ACCOUNT_SUSPENDED_UNPAID_SPAM_CODE,
  ACCOUNT_SUSPENDED_UNPAID_SPAM_MESSAGE,
} from '../../payments/services/booking-abuse-guard.service';

export interface JwtPayload {
  sub: string; // user.id
  email: string;
  role: string;
  sessionId?: string;
  type?: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @Optional() private readonly dataSource?: DataSource,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_SECRET'),
    });
  }

  async validate(payload: JwtPayload): Promise<User> {
    // Chặn tuyệt đối việc lạm dụng token khác mục đích (vd: EMAIL_VERIFICATION) làm Access Token
    if (payload?.type && payload.type !== 'ACCESS') {
      throw new UnauthorizedException(
        'Loại mã xác thực không hợp lệ cho phiên truy cập API.',
      );
    }

    const user = await this.usersRepository.findOne({
      where: { id: payload.sub },
    });

    if (
      !user ||
      user.status !== 'ACTIVE' ||
      (user.role === 'CUSTOMER' && user.emailVerifiedAt === null)
    ) {
      throw new UnauthorizedException(
        'Phiên đăng nhập không hợp lệ, tài khoản chưa xác thực email hoặc đã bị khoá.',
      );
    }

    const runner = this.dataSource || this.usersRepository.manager;
    if (typeof runner?.query === 'function') {
      if (user.role === 'CUSTOMER') {
        try {
          const now = new Date();
          const suspRows = await runner.query(
            `SELECT suspended_until AS suspendedUntil
             FROM customer_booking_suspensions
             WHERE user_id = ?
               AND revoked_at IS NULL
               AND suspended_until > ?
             ORDER BY suspended_until DESC
             LIMIT 1`,
            [user.id, now],
          );
          if (Array.isArray(suspRows) && suspRows.length > 0 && suspRows[0]?.suspendedUntil) {
            const until = new Date(suspRows[0].suspendedUntil);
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

      if (payload.sessionId) {
        const sessionRows = await runner.query(
          `SELECT status FROM refresh_tokens WHERE session_id = ? LIMIT 10`,
          [payload.sessionId],
        );
        if (
          !Array.isArray(sessionRows) ||
          sessionRows.length === 0 ||
          !sessionRows.some((r: any) => r.status === 'ACTIVE')
        ) {
          throw new UnauthorizedException(
            'Phiên đăng nhập không tồn tại, đã đăng xuất hoặc bị thu hồi. Vui lòng đăng nhập lại.',
          );
        }
      } else {
        const activeRows = await runner.query(
          `SELECT status FROM refresh_tokens WHERE user_id = ? ORDER BY id DESC LIMIT 5`,
          [user.id],
        );
        if (
          !Array.isArray(activeRows) ||
          activeRows.length === 0 ||
          activeRows.every((r: any) => r.status === 'REVOKED')
        ) {
          throw new UnauthorizedException(
            'Phiên đăng nhập không hợp lệ hoặc đã bị thu hồi. Vui lòng đăng nhập lại.',
          );
        }
      }
    }

    return user;
  }
}
