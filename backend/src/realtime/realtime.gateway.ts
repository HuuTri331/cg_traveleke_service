import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Server, Socket } from 'socket.io';
import { DataSource } from 'typeorm';
import {
  REALTIME_EVENTS,
  BookingCreatedPayload,
  BookingStatusChangedPayload,
  ServiceRequestedPayload,
  SystemNotificationPayload,
} from './realtime.types';

@Injectable()
@WebSocketGateway({
  cors: {
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
      const allowedOrigins = [
        frontendUrl,
        'http://localhost:3000',
        'http://127.0.0.1:3000',
      ];
      if (
        !origin ||
        allowedOrigins.includes(origin) ||
        process.env.NODE_ENV !== 'production'
      ) {
        callback(null, true);
      } else {
        callback(new Error('Origin not allowed by WebSocket CORS'));
      }
    },
    credentials: true,
  },
})
export class RealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger('RealtimeGateway');

  @WebSocketServer()
  server: Server;

  constructor(
    @Optional() private readonly jwtService?: JwtService,
    @Optional() private readonly configService?: ConfigService,
    @Optional() private readonly dataSource?: DataSource,
  ) {}

  afterInit(server: Server) {
    this.logger.log('🚀 [RealtimeGateway] WebSocket server initialized successfully.');

    // Handshake Authentication Middleware theo chuẩn bài viết
    server.use(async (socket: Socket, next) => {
      try {
        const token =
          socket.handshake.auth?.token ||
          (socket.handshake.headers?.authorization
            ? socket.handshake.headers.authorization.replace(/^Bearer\s+/i, '')
            : null);

        if (!token || !this.jwtService) {
          return next(new Error('Authentication error: token required'));
        }

        const secret =
          this.configService?.get<string>('JWT_SECRET') ||
          process.env.JWT_SECRET ||
          '';

        const payload = this.jwtService.verify(token, { secret });
        if (payload?.type && payload.type !== 'ACCESS') {
          return next(new Error('Authentication error: invalid token purpose'));
        }
        if (!this.dataSource && process.env.NODE_ENV === 'production') {
          return next(new Error('Authentication error: session store unavailable'));
        }
        if (this.dataSource) {
          if (this.dataSource.isInitialized === false) {
            return next(new Error('Authentication error: database connection unavailable'));
          }
          if (typeof this.dataSource.query === 'function') {
            const userId = payload.sub || payload.id;
            if (userId) {
              const userRows = await this.dataSource.query(
                `SELECT status, deleted_at AS deletedAt FROM users WHERE id = ? LIMIT 1`,
                [userId],
              );
              if (
                !Array.isArray(userRows) ||
                userRows.length === 0 ||
                userRows[0].status !== 'ACTIVE' ||
                userRows[0].deletedAt
              ) {
                return next(new Error('Authentication error: user inactive or blocked'));
              }
              try {
                const suspRows = await this.dataSource.query(
                  `SELECT suspended_until AS suspendedUntil
                   FROM customer_booking_suspensions
                   WHERE user_id = ? AND revoked_at IS NULL AND suspended_until > NOW()
                   LIMIT 1`,
                  [userId],
                );
                if (Array.isArray(suspRows) && suspRows.length > 0) {
                  return next(new Error('Authentication error: account temporarily suspended'));
                }
              } catch {
                // Bỏ qua nếu bảng chưa được khởi tạo trên môi trường test
              }
            }
            if (payload.sessionId) {
              const sessionRows = await this.dataSource.query(
                `SELECT status FROM refresh_tokens WHERE session_id = ? LIMIT 10`,
                [payload.sessionId],
              );
              if (
                !Array.isArray(sessionRows) ||
                sessionRows.length === 0 ||
                !sessionRows.some((r: any) => r.status === 'ACTIVE')
              ) {
                return next(new Error('Authentication error: session revoked'));
              }
            } else if (userId) {
              const userSessionRows = await this.dataSource.query(
                `SELECT status FROM refresh_tokens WHERE user_id = ? ORDER BY id DESC LIMIT 5`,
                [userId],
              );
              if (
                Array.isArray(userSessionRows) &&
                userSessionRows.length > 0 &&
                userSessionRows.every((r: any) => r.status === 'REVOKED')
              ) {
                return next(new Error('Authentication error: session revoked'));
              }
            }
          }
        }
        socket.data.user = payload;
        this.logger.log(
          `🔐 [Handshake] Authenticated socket ${socket.id} (user: ${payload.sub || payload.id}, role: ${payload.role})`,
        );
        return next();
      } catch (err: any) {
        this.logger.warn(`⚠️ [Handshake] Auth failed for socket ${socket.id}: ${err.message}`);
        return next(new Error('Authentication error: invalid or expired token'));
      }
    });
  }

  handleConnection(client: Socket) {
    const user = client.data?.user;
    if (!user) {
      this.logger.warn(`⛔ [RealtimeGateway] Rejecting unauthenticated socket ${client.id}`);
      client.disconnect?.(true);
      return;
    }
    const userId = user.sub || user.id;
    if (userId && typeof client.join === 'function') {
      client.join(`user:${userId}`);
    }
    this.logger.log(
      `🔌 Client connected: ${client.id} (Authenticated: ${userId})`,
    );
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`❌ Client disconnected: ${client.id}`);
  }

  async verifySocketSessionActive(client: Socket): Promise<boolean> {
    const user = client.data?.user;
    if (!user) return false;
    if (!this.dataSource) {
      return process.env.NODE_ENV !== 'production';
    }
    if (this.dataSource.isInitialized === false || typeof this.dataSource.query !== 'function') {
      client.disconnect?.(true);
      return false;
    }
    try {
      const userId = user.sub || user.id;
      if (userId) {
        const userRows = await this.dataSource.query(
          `SELECT status, deleted_at AS deletedAt FROM users WHERE id = ? LIMIT 1`,
          [userId],
        );
        if (
          !Array.isArray(userRows) ||
          userRows.length === 0 ||
          userRows[0].status !== 'ACTIVE' ||
          userRows[0].deletedAt
        ) {
          client.disconnect?.(true);
          return false;
        }
      }
      if (user.sessionId) {
        const sessionRows = await this.dataSource.query(
          `SELECT status FROM refresh_tokens WHERE session_id = ? LIMIT 10`,
          [user.sessionId],
        );
        if (
          !Array.isArray(sessionRows) ||
          sessionRows.length === 0 ||
          !sessionRows.some((r: any) => r.status === 'ACTIVE')
        ) {
          client.disconnect?.(true);
          return false;
        }
      } else if (userId) {
        const userSessionRows = await this.dataSource.query(
          `SELECT status FROM refresh_tokens WHERE user_id = ? ORDER BY id DESC LIMIT 5`,
          [userId],
        );
        if (
          Array.isArray(userSessionRows) &&
          userSessionRows.length > 0 &&
          userSessionRows.every((r: any) => r.status === 'REVOKED')
        ) {
          client.disconnect?.(true);
          return false;
        }
      }
      return true;
    } catch (err: any) {
      this.logger.error(
        `⛔ [Security] Fail-closed socket session verification error for socket ${client.id}: ${err?.message || err}`,
      );
      client.disconnect?.(true);
      return false;
    }
  }

  disconnectUserSockets(userId: string | number) {
    if (!this.server) return;
    const room = `user:${userId}`;
    this.server.in(room).disconnectSockets(true);
  }

  /**
   * Phát sự kiện thông báo tài khoản bị tạm ngưng 30 phút để Frontend cưỡng bức đăng xuất tức thì
   */
  emitAccountSuspended(payload: {
    userId: string | number;
    code: string;
    message: string;
    suspendedUntil: string;
    remainingMinutes?: number;
  }) {
    if (!this.server || !payload?.userId) return;
    this.server.to(`user:${payload.userId}`).emit(REALTIME_EVENTS.ACCOUNT_SUSPENDED, payload);
    this.logger.warn(
      `⛔ [Realtime] Emitted ${REALTIME_EVENTS.ACCOUNT_SUSPENDED} to user:${payload.userId} (until ${payload.suspendedUntil})`,
    );
  }

  evictUserFromHotelRoom(userId: string | number, hotelId: string | number) {
    if (!this.server) return;
    this.server.in(`user:${userId}`).socketsLeave(`hotel:${hotelId}`);
    this.logger.log(`[Realtime] Evicted user:${userId} from room hotel:${hotelId}`);
  }

  // ============================================================
  // ROOM SUBSCRIPTION HANDLERS
  // ============================================================

  /**
   * Lễ tân / Quản lý tham gia room khách sạn tương ứng
   * Channel format: hotel:<hotelId>
   */
  @SubscribeMessage('subscribe:hotel')
  async handleSubscribeHotel(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { hotelId: number | string },
  ) {
    if (!data?.hotelId) return;

    const user = client.data?.user;
    if (!user || !(await this.verifySocketSessionActive(client))) {
      this.logger.warn(`⛔ [Security] Anonymous/revoked subscribe:hotel denied from socket ${client.id}`);
      return { event: 'error', message: 'Unauthorized: Authentication required' };
    }

    if (user.role === 'CUSTOMER') {
      this.logger.warn(`⛔ [Security] Customer ${user.sub || user.id} tried to subscribe to hotel:${data.hotelId}`);
      return { event: 'error', message: 'Forbidden: Staff access required' };
    }

    if (user.role === 'EMPLOYEE') {
      // Section 20: Phải có hotel_staff ACTIVE đúng hotel
      if (this.dataSource) {
        try {
          const staff = await this.dataSource.query(
            `SELECT id FROM hotel_staff WHERE hotel_id = ? AND staff_user_id = ? AND status = 'ACTIVE' LIMIT 1`,
            [data.hotelId, user.sub || user.id],
          );
          if (!staff || staff.length === 0) {
            this.logger.warn(
              `⛔ [Security] Employee ${user.sub || user.id} is not active staff at hotel ${data.hotelId}`,
            );
            return { event: 'error', message: 'Forbidden: You do not belong to this hotel' };
          }
        } catch (err: any) {
          this.logger.error(`⛔ [Security] DB error checking hotel membership: ${err?.message || err}`);
          return { event: 'error', message: 'Unauthorized: Membership verification unavailable' };
        }
      }
    }

    const room = `hotel:${data.hotelId}`;
    client.join(room);
    this.logger.log(`Client ${client.id} joined room ${room}`);
    return { event: 'subscribed', room };
  }

  @SubscribeMessage('unsubscribe:hotel')
  handleUnsubscribeHotel(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { hotelId: number | string },
  ) {
    if (!data?.hotelId) return;
    const room = `hotel:${data.hotelId}`;
    client.leave(room);
    this.logger.log(`Client ${client.id} left room ${room}`);
    return { event: 'unsubscribed', room };
  }

  /**
   * Khách hàng tham gia room cá nhân của mình để nhận trạng thái đơn đặt phòng
   * Channel format: user:<userId>
   */
  @SubscribeMessage('subscribe:user')
  handleSubscribeUser(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { userId: string | number },
  ): any {
    if (!data?.userId) return;

    const user = client.data?.user;
    if (!user) {
      this.logger.warn(`⛔ [Security] Anonymous subscribe:user denied from socket ${client.id}`);
      return { event: 'error', message: 'Unauthorized: Authentication required' };
    }

    const completeSubscribeUser = () => {
      const targetUserId = String(data.userId);
      const authUserId = String(user?.sub || user?.id || '');

      // Nếu không phải ADMIN, không được phép nghe lén phòng của user khác
      if (user.role !== 'ADMIN' && authUserId && targetUserId !== authUserId) {
        this.logger.warn(
          `⛔ [Security] User ${authUserId} attempted to spy on room of user ${targetUserId}`,
        );
        return { event: 'error', message: 'Forbidden: Cannot subscribe to another user room' };
      }

      const room = `user:${data.userId}`;
      client.join(room);
      this.logger.log(`Client ${client.id} joined personal room ${room}`);
      return { event: 'subscribed', room };
    };

    if (this.dataSource && typeof this.dataSource.query === 'function') {
      return this.verifySocketSessionActive(client).then((active) => {
        if (!active) {
          this.logger.warn(`⛔ [Security] Revoked/blocked subscribe:user denied from socket ${client.id}`);
          return { event: 'error', message: 'Unauthorized: Authentication required' };
        }
        return completeSubscribeUser();
      });
    }

    return completeSubscribeUser();
  }

  @SubscribeMessage('unsubscribe:user')
  handleUnsubscribeUser(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { userId: string | number },
  ) {
    if (!data?.userId) return;
    const room = `user:${data.userId}`;
    client.leave(room);
    this.logger.log(`Client ${client.id} left personal room ${room}`);
    return { event: 'unsubscribed', room };
  }

  /**
   * Nhân viên nội bộ / Lễ tân / Admin lắng nghe kênh thông báo chung của toàn bộ nhân viên
   * Channel format: staff:notifications
   */
  @SubscribeMessage('subscribe:staff')
  handleSubscribeStaff(@ConnectedSocket() client: Socket): any {
    const user = client.data?.user;
    if (!user) {
      this.logger.warn(`⛔ [Security] Anonymous subscribe:staff denied from socket ${client.id}`);
      return { event: 'error', message: 'Unauthorized: Authentication required' };
    }

    const completeSubscribeStaff = () => {
      if (user.role !== 'ADMIN') {
        this.logger.warn(
          `⛔ [Security] Non-admin subscribe:staff denied from socket ${client.id} (role: ${user.role})`,
        );
        return { event: 'error', message: 'Forbidden: Staff access required' };
      }

      const room = 'staff:notifications';
      client.join(room);
      this.logger.log(`Client ${client.id} joined staff channel ${room}`);
      return { event: 'subscribed', room };
    };

    if (this.dataSource && typeof this.dataSource.query === 'function') {
      return this.verifySocketSessionActive(client).then((active) => {
        if (!active) {
          this.logger.warn(`⛔ [Security] Revoked/blocked subscribe:staff denied from socket ${client.id}`);
          return { event: 'error', message: 'Unauthorized: Authentication required' };
        }
        return completeSubscribeStaff();
      });
    }

    return completeSubscribeStaff();
  }

  // ============================================================
  // SERVER-SIDE EMITTERS
  // ============================================================

  /**
   * Phát sự kiện khi khách hàng đặt phòng mới:
   * Gửi tới:
   * 1. hotel:<hotelId> (cho Lễ tân/Quản lý của khách sạn đó)
   * 2. staff:notifications (cho Dashboard chung)
   */
  emitBookingCreated(payload: BookingCreatedPayload) {
    if (!this.server) {
      this.logger.warn('Socket.IO server instance is not yet ready to emit');
      return;
    }
    if (!payload?.hotelId) {
      this.logger.warn(
        `[Realtime] Blocked ${REALTIME_EVENTS.BOOKING_CREATED}: missing authoritative hotelId`,
      );
      return;
    }

    const hotelRoom = `hotel:${payload.hotelId}`;
    this.server.to(hotelRoom).to('staff:notifications').emit(REALTIME_EVENTS.BOOKING_CREATED, payload);

    this.logger.log(
      `[Realtime] Emitted ${REALTIME_EVENTS.BOOKING_CREATED} for booking ${payload.bookingCode} to ${hotelRoom} & staff:notifications`,
    );
  }

  /**
   * Phát sự kiện khi trạng thái đơn đặt phòng thay đổi (CONFIRMED, CHECKED_IN, etc.):
   * Gửi tới:
   * 1. user:<userId> (Khách hàng nhận thông báo tức thì)
   * 2. hotel:<hotelId> (Lễ tân/Quản lý)
   * 3. staff:notifications (Hệ thống điều phối)
   */
  emitBookingStatusChanged(payload: BookingStatusChangedPayload) {
    if (!this.server) {
      this.logger.warn('Socket.IO server instance is not yet ready to emit');
      return;
    }
    if (!payload?.hotelId) {
      this.logger.warn(
        `[Realtime] Blocked ${REALTIME_EVENTS.BOOKING_STATUS_CHANGED}: missing authoritative hotelId`,
      );
      return;
    }

    const hotelRoom = `hotel:${payload.hotelId}`;
    let emitter = this.server.to(hotelRoom).to('staff:notifications');

    if (payload.userId) {
      emitter = emitter.to(`user:${payload.userId}`);
    }

    emitter.emit(REALTIME_EVENTS.BOOKING_STATUS_CHANGED, payload);

    this.logger.log(
      `[Realtime] Emitted ${REALTIME_EVENTS.BOOKING_STATUS_CHANGED} for booking ${payload.bookingCode} (${payload.oldStatus} -> ${payload.newStatus})`,
    );
  }

  /**
   * Phát sự kiện khi có yêu cầu dịch vụ phòng mới:
   * Gửi tới Lễ tân phụ trách khách sạn và kênh nhân viên.
   */
  emitServiceRequested(payload: ServiceRequestedPayload) {
    if (!this.server) return;
    if (!payload?.hotelId) {
      this.logger.warn(
        `[Realtime] Blocked ${REALTIME_EVENTS.SERVICE_REQUESTED} for booking ${payload?.bookingId}: missing authoritative hotelId`,
      );
      return;
    }

    this.server
      .to('staff:notifications')
      .to(`hotel:${payload.hotelId}`)
      .emit(REALTIME_EVENTS.SERVICE_REQUESTED, payload);
    this.logger.log(
      `[Realtime] Emitted ${REALTIME_EVENTS.SERVICE_REQUESTED} for booking ${payload.bookingId} - Service: ${payload.serviceName}`,
    );
  }

  /**
   * Phát thông báo chung toàn hệ thống (hoặc theo phạm vi hotel/user/private)
   */
  emitSystemNotification(
    payload: SystemNotificationPayload & {
      scope?: 'PUBLIC' | 'HOTEL' | 'PRIVATE' | 'ADMIN';
      hotelId?: string | number;
      userId?: string | number;
    },
    targetRoom?: string,
  ) {
    if (!this.server) return;

    const explicitHotelId = payload.hotelId ?? (payload.data as any)?.hotelId;
    const explicitUserId = payload.userId ?? (payload.data as any)?.userId;
    const scope = payload.scope ?? (explicitUserId ? 'PRIVATE' : explicitHotelId ? 'HOTEL' : 'ADMIN');

    if (targetRoom) {
      this.server.to(targetRoom).emit(REALTIME_EVENTS.SYSTEM_NOTIFICATION, payload);
    } else if (explicitUserId) {
      this.server.to(`user:${explicitUserId}`).emit(REALTIME_EVENTS.SYSTEM_NOTIFICATION, payload);
    } else if (explicitHotelId) {
      this.server
        .to(`hotel:${explicitHotelId}`)
        .to('staff:notifications')
        .emit(REALTIME_EVENTS.SYSTEM_NOTIFICATION, payload);
    } else if (scope === 'ADMIN') {
      this.server.to('staff:notifications').emit(REALTIME_EVENTS.SYSTEM_NOTIFICATION, payload);
    } else if (scope === 'PRIVATE' || scope === 'HOTEL') {
      this.logger.warn(
        `[Realtime] Blocked unscoped ${scope} system.notification without targetRoom/hotelId/userId: ${payload.title}`,
      );
      return;
    } else {
      const dataObj = (payload.data || {}) as Record<string, unknown>;
      const hasInternalFields = [
        'bookingId',
        'hotelId',
        'userId',
        'staffId',
        'folioId',
        'approvalRequestId',
        'contactPhone',
        'contactEmail',
      ].some((k) => dataObj[k] !== undefined && dataObj[k] !== null);
      if (hasInternalFields) {
        this.logger.warn(
          `[Realtime] Blocked PUBLIC system.notification containing internal business/PII data: ${payload.title}`,
        );
        return;
      }
      this.server.emit(REALTIME_EVENTS.SYSTEM_NOTIFICATION, payload);
    }

    this.logger.log(`[Realtime] Emitted system notification: ${payload.title}`);
  }

  /**
   * Phát sự kiện thay đổi trạng thái thanh toán (PAID, FAILED, EXPIRED, etc.)
   */
  emitPaymentStatusChanged(payload: {
    bookingId: string;
    bookingCode: string;
    status: string;
    userId?: string;
    hotelId?: string;
  }) {
    if (!this.server) return;
    if (!payload?.hotelId && !payload?.userId) {
      this.logger.warn(
        `[Realtime] Blocked ${REALTIME_EVENTS.PAYMENT_STATUS_CHANGED}: missing hotelId and userId`,
      );
      return;
    }
    let emitter = this.server.to('staff:notifications');
    if (payload.hotelId) {
      emitter = emitter.to(`hotel:${payload.hotelId}`);
    }
    if (payload.userId) {
      emitter = emitter.to(`user:${payload.userId}`);
    }
    emitter.emit(REALTIME_EVENTS.PAYMENT_STATUS_CHANGED, payload);
    this.logger.log(
      `[Realtime] Emitted ${REALTIME_EVENTS.PAYMENT_STATUS_CHANGED} for booking ${payload.bookingCode}: ${payload.status}`,
    );
  }

  /**
   * Phát sự kiện booking đã thanh toán và sẵn sàng để Lễ tân/Quản lý duyệt (PAYMENT PAID -> PENDING)
   */
  emitBookingReadyForConfirmation(payload: any) {
    if (!this.server) return;
    if (!payload?.hotelId) {
      this.logger.warn(
        `[Realtime] Blocked ${REALTIME_EVENTS.BOOKING_READY_FOR_CONFIRMATION}: missing authoritative hotelId`,
      );
      return;
    }
    const hotelRoom = `hotel:${payload.hotelId}`;
    this.server
      .to('staff:notifications')
      .to(hotelRoom)
      .emit(REALTIME_EVENTS.BOOKING_READY_FOR_CONFIRMATION, payload);
    this.logger.log(
      `[Realtime] Emitted ${REALTIME_EVENTS.BOOKING_READY_FOR_CONFIRMATION} for booking ${payload.bookingCode}`,
    );
  }

  /**
   * Phát sự kiện booking hết hạn thanh toán
   */
  emitBookingPaymentExpired(payload: {
    bookingId: string;
    bookingCode: string;
    userId?: string;
    hotelId?: string;
  }) {
    if (!this.server) return;
    if (!payload?.hotelId && !payload?.userId) {
      this.logger.warn(
        `[Realtime] Blocked ${REALTIME_EVENTS.BOOKING_PAYMENT_EXPIRED}: missing hotelId and userId`,
      );
      return;
    }
    let emitter = this.server.to('staff:notifications');
    if (payload.hotelId) {
      emitter = emitter.to(`hotel:${payload.hotelId}`);
    }
    if (payload.userId) {
      emitter = emitter.to(`user:${payload.userId}`);
    }
    emitter.emit(REALTIME_EVENTS.BOOKING_PAYMENT_EXPIRED, payload);
    this.logger.log(
      `[Realtime] Emitted ${REALTIME_EVENTS.BOOKING_PAYMENT_EXPIRED} for booking ${payload.bookingCode}`,
    );
  }

  /**
   * Phát sự kiện cập nhật tồn phòng (inventory updated)
   */
  emitInventoryUpdated(payload: { roomId: string; hotelId: string }) {
    if (!this.server) return;
    if (!payload?.hotelId) {
      this.logger.warn(
        `[Realtime] Blocked ${REALTIME_EVENTS.INVENTORY_UPDATED}: missing authoritative hotelId`,
      );
      return;
    }
    this.server
      .to(`hotel:${payload.hotelId}`)
      .to('staff:notifications')
      .emit(REALTIME_EVENTS.INVENTORY_UPDATED, payload);
  }

  /**
   * Phát sự kiện trạng thái hoàn tiền
   */
  emitRefundStatusChanged(payload: any) {
    if (!this.server) return;
    if (!payload?.hotelId && !payload?.userId) {
      this.logger.warn(
        `[Realtime] Blocked ${REALTIME_EVENTS.REFUND_STATUS_CHANGED}: missing hotelId and userId`,
      );
      return;
    }
    let emitter = this.server.to('staff:notifications');
    if (payload?.hotelId) {
      emitter = emitter.to(`hotel:${payload.hotelId}`);
    }
    if (payload?.userId) {
      emitter = emitter.to(`user:${payload.userId}`);
    }
    emitter.emit(REALTIME_EVENTS.REFUND_STATUS_CHANGED, payload);
  }

  /**
   * Phát thông báo nhắc gần sát giờ trả phòng (Check-out Reminder) cho chính lễ tân đang phụ trách và cho khách hàng
   */
  emitCheckoutReminder(payload: {
    bookingId: string;
    bookingCode: string;
    hotelId: string;
    hotelName?: string;
    userId?: string;
    targetStaffId?: string | null;
    checkOutAt?: string;
  }) {
    if (!this.server) return;
    if (!payload?.hotelId && !payload?.userId) return;

    // 1. Gửi cho khách hàng đang lưu trú
    if (payload.userId) {
      this.server.to(`user:${payload.userId}`).emit('booking.checkout_reminder', payload);
    }

    // 2. Gửi thông báo trực tiếp cho chính lễ tân phụ trách (hoặc lễ tân thay thế B) và phòng khách sạn
    let staffEmitter = this.server.to(`hotel:${payload.hotelId}`);
    if (payload.targetStaffId) {
      staffEmitter = staffEmitter.to(`user:${payload.targetStaffId}`);
    }
    staffEmitter.emit('booking.checkout_reminder', payload);
    staffEmitter.emit(REALTIME_EVENTS.SYSTEM_NOTIFICATION, {
      targetUserId: payload.targetStaffId || undefined,
      hotelId: payload.hotelId,
      type: 'info',
      title: `Sắp tới giờ trả phòng đơn #${payload.bookingCode}`,
      message: `Đơn #${payload.bookingCode} sẽ đến giờ trả phòng lúc ${
        payload.checkOutAt ? new Date(payload.checkOutAt).toLocaleString('vi-VN') : ''
      }. Vui lòng chuẩn bị kiểm tra phòng và xác nhận hoàn tất trả phòng.`,
      timestamp: new Date().toISOString(),
      data: { bookingId: payload.bookingId, bookingCode: payload.bookingCode },
    });
  }
}
