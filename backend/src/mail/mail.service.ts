import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

export class InvalidMailboxDeliveryError extends Error {
  readonly isPermanentRecipientError: boolean;

  constructor(message: string, isPermanentRecipientError = false) {
    super(message);
    this.name = 'InvalidMailboxDeliveryError';
    this.isPermanentRecipientError = isPermanentRecipientError;
  }
}

function escapeHtml(input: unknown): string {
  const str = String(input ?? '');
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isPermanentSmtpRejection(error: any): boolean {
  const code = Number(error?.responseCode || 0);
  if (code >= 550 && code <= 559) {
    return true;
  }
  const msg = String(error?.response || error?.message || '').toLowerCase();
  return (
    msg.includes('5.1.1') ||
    msg.includes('5.1.2') ||
    msg.includes('5.1.3') ||
    msg.includes('does not exist') ||
    msg.includes('user unknown') ||
    msg.includes('no such user') ||
    msg.includes('recipient address rejected') ||
    msg.includes('address rejected') ||
    msg.includes('invalid recipient') ||
    msg.includes('mailbox unavailable')
  );
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: Transporter;

  constructor(private readonly configService: ConfigService) {
    const host = this.configService.get<string>('MAIL_HOST', 'smtp.gmail.com');
    const port = Number(this.configService.get<number>('MAIL_PORT', 465));
    const secure =
      this.configService.get<string>('MAIL_SECURE', 'true') === 'true' ||
      port === 465;
    const user = this.configService.get<string>(
      'MAIL_USER',
      'dangquangminhdn76@gmail.com',
    );
    const rawPass =
      this.configService.get<string>('MAIL_PASS') ||
      process.env.MAIL_PASS ||
      '';
    // Bỏ qua dấu cách nếu có trong mật khẩu ứng dụng Gmail
    const pass = rawPass.replace(/\s+/g, '');

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: {
        user,
        pass,
      },
    });

    // Kiểm tra kết nối SMTP lúc khởi tạo (bỏ qua trong môi trường test để tránh giữ socket mở)
    if (process.env.NODE_ENV !== 'test') {
      this.transporter.verify((err) => {
        if (err) {
          this.logger.error(`SMTP Connection failed: ${err.message}`);
        } else {
          this.logger.log('SMTP Server is ready to deliver verification emails.');
        }
      });
    }
  }

  /**
   * Gửi email xác thực tài khoản cho khách hàng mới đăng ký
   */
  async sendVerificationEmail(
    to: string,
    fullName: string,
    token: string,
  ): Promise<boolean> {
    const frontendUrl = this.configService.get<string>(
      'FRONTEND_URL',
      'http://localhost:3000',
    );
    const verifyUrl = `${frontendUrl}/verify-email?token=${encodeURIComponent(token)}&email=${encodeURIComponent(to)}`;
    const safeFullName = escapeHtml(fullName || 'Quý khách');
    const safeVerifyUrl = escapeHtml(verifyUrl);
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke Support" <dangquangminhdn76@gmail.com>',
    );

    const htmlContent = `
    <!DOCTYPE html>
    <html lang="vi">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Xác Thực Tài Khoản Traveleke</title>
      <style>
        body { margin: 0; padding: 0; background-color: #f4f7fb; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
        .container { max-width: 600px; margin: 30px auto; background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.06); }
        .header { background: linear-gradient(135deg, #1E4752 0%, #2a6270 100%); padding: 36px 30px; text-align: center; }
        .header h1 { color: #ffffff; margin: 0; font-size: 26px; font-weight: 700; letter-spacing: -0.5px; }
        .header p { color: #f8dfa1; margin: 8px 0 0 0; font-size: 14px; }
        .content { padding: 36px 32px; color: #334155; line-height: 1.6; }
        .greeting { font-size: 18px; font-weight: 600; color: #0f172a; margin-bottom: 16px; }
        .btn-wrapper { text-align: center; margin: 32px 0; }
        .btn { display: inline-block; padding: 14px 36px; background: #1E4752; color: #ffffff !important; text-decoration: none; font-size: 15px; font-weight: 600; border-radius: 10px; box-shadow: 0 4px 12px rgba(30, 71, 82, 0.35); }
        .link-fallback { background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px; font-size: 12px; color: #64748b; word-break: break-all; margin-top: 24px; }
        .footer { background-color: #f8fafc; padding: 24px 32px; text-align: center; font-size: 12px; color: #94a3b8; border-top: 1px solid #f1f5f9; }
        .footer p { margin: 4px 0; }
        .badge { display: inline-block; background-color: #fef3c7; color: #92400e; padding: 4px 10px; border-radius: 6px; font-size: 12px; font-weight: 600; margin-bottom: 12px; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>✈️ Traveleke</h1>
          <p>Nền tảng đặt phòng và du lịch trực tuyến hàng đầu</p>
        </div>
        <div class="content">
          <div class="badge">XÁC THỰC EMAIL BẮT BUỘC</div>
          <div class="greeting">Xin chào ${safeFullName},</div>
          <p>Cảm ơn bạn đã đăng ký tài khoản tại <strong>Traveleke</strong>! Tài khoản của bạn hiện đang ở trạng thái <strong>Chưa xác thực</strong>. Để kích hoạt tài khoản chính thức và đăng nhập sử dụng dịch vụ, vui lòng nhấn vào nút bên dưới:</p>
          
          <div class="btn-wrapper">
            <a href="${safeVerifyUrl}" class="btn" target="_blank" rel="noopener noreferrer">Xác Thực Tài Khoản Ngay</a>
          </div>

          <p style="font-size: 13px; color: #64748b;">
            ⚠️ <em>Liên kết xác thực dùng một lần và có hiệu lực trong vòng <strong>24 giờ</strong>. Nếu chưa nhấn xác thực, tài khoản sẽ chưa thể đăng nhập.</em>
          </p>

          <div class="link-fallback">
            Nếu nút bấm trên không hoạt động, bạn có thể sao chép và dán liên kết sau vào trình duyệt:<br>
            <a href="${safeVerifyUrl}" style="color: #1E4752;">${safeVerifyUrl}</a>
          </div>
        </div>
        <div class="footer">
          <p>Nếu bạn không thực hiện đăng ký tài khoản tại Traveleke, vui lòng bỏ qua email này.</p>
          <p>© 2026 Traveleke Inc. Mọi quyền được bảo lưu.</p>
        </div>
      </div>
    </body>
    </html>
    `;

    try {
      const info = await this.transporter.sendMail({
        from,
        to,
        subject: '✈️ [Traveleke] Kích hoạt và xác thực tài khoản khách hàng',
        html: htmlContent,
      });

      const rejectedList = Array.isArray(info?.rejected) ? info.rejected : [];
      if (rejectedList.length > 0) {
        throw new InvalidMailboxDeliveryError(
          `Địa chỉ Gmail "${to}" bị máy chủ thư từ chối tiếp nhận (hộp thư không tồn tại).`,
          true,
        );
      }

      this.logger.log(`Verification email sent to ${to}: ${info?.messageId}`);
      return true;
    } catch (error) {
      if (error instanceof InvalidMailboxDeliveryError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      const isPerm = isPermanentSmtpRejection(error);
      this.logger.error(`Failed to send verification email to ${to} (permanent=${isPerm}): ${msg}`);
      throw new InvalidMailboxDeliveryError(
        `Không thể gửi email xác thực tới "${to}": ${msg}`,
        isPerm,
      );
    }
  }

  /**
   * Section 37: Gửi email xác nhận thanh toán thành công (VNPay)
   */
  async sendPaymentSuccessEmail(
    to: string,
    data: {
      bookingCode: string;
      contactName: string;
      amount: number | string;
      vnpTransactionNo: string;
      checkInAt: Date | string;
      checkOutAt: Date | string;
      hotelName?: string;
      roomName?: string;
    },
  ): Promise<boolean> {
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const formattedAmount = escapeHtml(Number(data.amount).toLocaleString('vi-VN'));
    const safeContact = escapeHtml(data.contactName);
    const safeBookingCode = escapeHtml(data.bookingCode);
    const safeTxnNo = escapeHtml(data.vnpTransactionNo);

    const htmlContent = `
    <!DOCTYPE html>
    <html lang="vi">
    <head>
      <meta charset="UTF-8">
      <style>
        body { margin:0; padding:0; background:#f4f7fb; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; }
        .box { max-width:600px; margin:30px auto; background:#ffffff; border-radius:14px; overflow:hidden; box-shadow:0 4px 18px rgba(0,0,0,0.06); }
        .hdr { background:#0284c7; padding:28px 24px; text-align:center; color:#ffffff; }
        .content { padding:28px 24px; color:#334155; line-height:1.6; }
        .row { display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid #f1f5f9; font-size:14px; }
        .label { color:#64748b; }
        .val { font-weight:600; color:#0f172a; }
        .ftr { background:#f8fafc; padding:18px; text-align:center; font-size:12px; color:#94a3b8; }
      </style>
    </head>
    <body>
      <div class="box">
        <div class="hdr">
          <h2 style="margin:0;">✅ Thanh Toán Đặt Phòng Thành Công</h2>
          <p style="margin:6px 0 0 0; font-size:14px; opacity:0.9;">Cổng thanh toán VNPay</p>
        </div>
        <div class="content">
          <p>Xin chào <strong>${safeContact}</strong>,</p>
          <p>Traveleke đã nhận được khoản thanh toán cho đơn đặt phòng của bạn. Trạng thái hiện tại: <strong>Đã thanh toán - Đang chờ khách sạn xác nhận</strong>.</p>
          <div style="background:#f8fafc; border-radius:10px; padding:16px; margin:20px 0;">
            <div class="row"><span class="label">Mã đặt phòng:</span><span class="val">${safeBookingCode}</span></div>
            <div class="row"><span class="label">Số tiền:</span><span class="val" style="color:#0284c7;">${formattedAmount} VND</span></div>
            <div class="row"><span class="label">Mã giao dịch VNPay:</span><span class="val">${safeTxnNo}</span></div>
            <div class="row"><span class="label">Thời gian nhận phòng:</span><span class="val">${escapeHtml(new Date(data.checkInAt).toLocaleString('vi-VN'))}</span></div>
            <div class="row"><span class="label">Thời gian trả phòng:</span><span class="val">${escapeHtml(new Date(data.checkOutAt).toLocaleString('vi-VN'))}</span></div>
          </div>
          <p style="font-size:13px; color:#64748b;">Khách sạn sẽ hoàn tất tiếp nhận phòng và gửi thông báo xác nhận tới bạn sớm nhất.</p>
        </div>
        <div class="ftr">© 2026 Traveleke Inc. Mọi quyền được bảo lưu.</div>
      </div>
    </body>
    </html>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `✅ [Traveleke] Thanh toán thành công đơn đặt phòng #${data.bookingCode}`,
        html: htmlContent,
      });
      return true;
    } catch (err: any) {
      this.logger.error(`Lỗi gửi mail thanh toán thành công: ${err.message}`);
      return false;
    }
  }

  /**
   * Section 38: Gửi email khi Lễ tân / Quản lý xác nhận booking (PENDING -> CONFIRMED)
   */
  async sendBookingConfirmedEmail(
    to: string,
    data: {
      bookingCode: string;
      contactName: string;
      hotelName?: string;
      checkInAt: Date | string;
    },
  ): Promise<boolean> {
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const safeContact = escapeHtml(data.contactName);
    const safeBookingCode = escapeHtml(data.bookingCode);

    const htmlContent = `
    <!DOCTYPE html>
    <html lang="vi">
    <body>
      <div style="max-width:600px; margin:20px auto; font-family:sans-serif; background:#fff; border-radius:12px; border:1px solid #e2e8f0; padding:24px;">
        <h2 style="color:#16a34a; margin-top:0;">🎉 Khách Sạn Đã Xác Nhận Đơn Đặt Phòng</h2>
        <p>Xin chào <strong>${safeContact}</strong>,</p>
        <p>Đơn đặt phòng <strong>#${safeBookingCode}</strong> của bạn đã được khách sạn xác nhận giữ chỗ hoàn tất!</p>
        <p>Thời gian check-in: <strong>${escapeHtml(new Date(data.checkInAt).toLocaleString('vi-VN'))}</strong></p>
        <p>Chúc bạn có một chuyến đi tuyệt vời cùng Traveleke!</p>
      </div>
    </body>
    </html>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `🎉 [Traveleke] Khách sạn đã xác nhận đơn #${data.bookingCode}`,
        html: htmlContent,
      });
      return true;
    } catch (err: any) {
      this.logger.error(`Lỗi gửi mail xác nhận booking: ${err.message}`);
      return false;
    }
  }

  /**
   * Gửi email thông báo đơn hết hạn thanh toán
   */
  async sendPaymentExpiredEmail(
    to: string,
    data: {
      bookingCode: string;
      contactName: string;
    },
  ): Promise<boolean> {
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const safeContact = escapeHtml(data.contactName);
    const safeBookingCode = escapeHtml(data.bookingCode);

    const htmlContent = `
    <div style="font-family:sans-serif; padding:20px;">
      <h3>Đơn đặt phòng #${safeBookingCode} đã hết hạn thanh toán</h3>
      <p>Xin chào ${safeContact}, đơn hàng #${safeBookingCode} đã hết thời gian thanh toán 20 phút. Bạn có thể mở trang Lịch sử đặt phòng trên Traveleke để bấm "Thanh toán lại" bất cứ lúc nào khi phòng còn trống.</p>
    </div>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `⏰ [Traveleke] Đơn đặt phòng #${data.bookingCode} đã hết hạn thanh toán`,
        html: htmlContent,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Gửi email hoàn tiền thành công
   */
  async sendRefundSuccessEmail(
    to: string,
    data: {
      bookingCode: string;
      contactName: string;
      refundAmount: number | string;
    },
  ): Promise<boolean> {
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const safeContact = escapeHtml(data.contactName);
    const safeBookingCode = escapeHtml(data.bookingCode);
    const safeAmount = escapeHtml(Number(data.refundAmount).toLocaleString('vi-VN'));

    const htmlContent = `
    <div style="font-family:sans-serif; padding:20px;">
      <h3>Hoàn tiền thành công cho đơn đặt phòng #${safeBookingCode}</h3>
      <p>Xin chào ${safeContact}, số tiền ${safeAmount} VND đã được thực hiện lệnh hoàn tiền về phương thức thanh toán ban đầu của bạn.</p>
    </div>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `💳 [Traveleke] Thông báo hoàn tiền cho đơn #${data.bookingCode}`,
        html: htmlContent,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Gửi email thông báo sắp kết thúc thời gian lưu trú / chuẩn bị thủ tục trả phòng (Check-out Reminder)
   */
  async sendCheckoutReminderEmail(
    to: string,
    data: {
      bookingCode: string;
      contactName: string;
      hotelName?: string;
      checkOutAt: string | Date;
    },
  ): Promise<boolean> {
    if (!to) return false;
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const safeContact = escapeHtml(data.contactName || 'Quý khách');
    const safeBookingCode = escapeHtml(data.bookingCode);
    const safeHotel = escapeHtml(data.hotelName || 'Khách sạn');
    const safeCheckOut = escapeHtml(new Date(data.checkOutAt).toLocaleString('vi-VN'));

    const htmlContent = `
    <div style="max-width:600px; margin:20px auto; font-family:sans-serif; background:#fff; border-radius:12px; border:1px solid #e2e8f0; padding:24px;">
      <h2 style="color:#1E4752; margin-top:0;">⏰ Thông Báo Sắp Đến Giờ Trả Phòng</h2>
      <p>Xin chào <strong>${safeContact}</strong>,</p>
      <p>Kỳ lưu trú của bạn tại <strong>${safeHotel}</strong> (Mã đơn: <strong>#${safeBookingCode}</strong>) sắp kết thúc vào lúc <strong>${safeCheckOut}</strong>.</p>
      <p>Quý khách vui lòng kiểm tra tư trang hành lý và liên hệ quầy Lễ tân để được hỗ trợ hoàn tất thủ tục trả phòng nhanh chóng.</p>
      <p>Traveleke cảm ơn quý khách và hẹn gặp lại!</p>
    </div>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `⏰ [Traveleke] Nhắc lịch trả phòng đơn #${data.bookingCode}`,
        html: htmlContent,
      });
      return true;
    } catch {
      return false;
    }
  }
}
