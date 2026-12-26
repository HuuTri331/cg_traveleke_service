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
   * Section 37: Gửi email xác nhận đặt phòng & thanh toán thành công (VNPay — cả thanh toán lần đầu lẫn Thanh toán lại sau khi hết hạn/lỗi mạng)
   * Hiển thị chính xác loại phòng, dịch vụ mua kèm (nếu có), số tiền thực tế vừa thanh toán và:
   * - Chỉ hiển thị chương trình giảm giá & số tiền giảm khi đơn thực tế vừa thanh toán CÓ áp dụng khuyến mãi.
   * - Nếu Thanh toán lại khi chương trình giảm giá đã kết thúc (không còn khuyến mãi, 0đ giảm): ẩn hoàn toàn mục khuyến mãi, hiển thị đúng hóa đơn giá gốc vừa đặt thành công.
   */
  async sendPaymentSuccessEmail(
    to: string,
    data: {
      bookingCode: string;
      contactName: string;
      amount: number | string;
      /** Phần hóa đơn khách trả bằng số dư ví. */
      walletAmount?: number;
      vnpTransactionNo: string;
      checkInAt: Date | string;
      checkOutAt: Date | string;
      hotelName?: string;
      roomName?: string;
      roomLines?: Array<{
        roomName: string;
        quantity: number;
        nights: number;
        baseRatePerNight: number;
        baseSubtotal: number;
        netSubtotal: number;
      }>;
      paidServiceLines?: Array<{
        serviceName: string;
        quantity: number;
        unit: string;
        grossAmount: number;
        discountAmount: number;
        netAmount: number;
      }>;
      appliedPromotions?: Array<{
        code: string;
        name: string;
        discountAmount: number;
      }>;
      originalGrossTotal?: number;
      totalDiscountAmount?: number;
      isRetryPayment?: boolean;
    },
  ): Promise<boolean> {
    if (!to) return false;
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const paidAmountNum = Math.round(Number(data.amount || 0));
    const formattedAmount = escapeHtml(paidAmountNum.toLocaleString('vi-VN'));
    const walletAmountNum = Math.max(0, Math.round(Number(data.walletAmount || 0)));
    const walletRowsHtml =
      walletAmountNum > 0
        ? `<div class="row"><span class="label">Tổng hóa đơn:</span><span class="val">${escapeHtml((paidAmountNum + walletAmountNum).toLocaleString('vi-VN'))} ₫</span></div>
            <div class="row"><span class="label">Đã trừ số dư ví:</span><span class="val">-${escapeHtml(walletAmountNum.toLocaleString('vi-VN'))} ₫</span></div>`
        : '';
    const safeContact = escapeHtml(data.contactName || 'Quý khách');
    const safeBookingCode = escapeHtml(data.bookingCode);
    const safeTxnNo = escapeHtml(data.vnpTransactionNo || 'Đã đối soát');
    const safeHotelName = data.hotelName ? escapeHtml(data.hotelName) : '';

    const totalDiscountNum = Math.max(0, Math.round(Number(data.totalDiscountAmount || 0)));
    const validPromotions = Array.isArray(data.appliedPromotions)
      ? data.appliedPromotions.filter((p) => Number(p.discountAmount || 0) > 0)
      : [];
    const hasAppliedPromotion = totalDiscountNum > 0 && validPromotions.length > 0;

    const roomLinesHtml =
      Array.isArray(data.roomLines) && data.roomLines.length > 0
        ? data.roomLines
            .map((rl) => {
              const rName = escapeHtml(rl.roomName);
              const rSpec = escapeHtml(`${rl.quantity} phòng × ${rl.nights} đêm`);
              const rBase = escapeHtml(
                Math.round(Number(rl.baseSubtotal || 0)).toLocaleString('vi-VN'),
              );
              return `<div class="row"><span class="label">Loại phòng đặt:</span><span class="val">${rName} (${rSpec} • ${rBase} ₫)</span></div>`;
            })
            .join('')
        : data.roomName
          ? `<div class="row"><span class="label">Loại phòng đặt:</span><span class="val">${escapeHtml(data.roomName)}</span></div>`
          : '';

    const serviceLinesHtml =
      Array.isArray(data.paidServiceLines) && data.paidServiceLines.length > 0
        ? data.paidServiceLines
            .map((sl) => {
              const sName = escapeHtml(`${sl.serviceName} (×${sl.quantity} ${sl.unit})`);
              const sGross = escapeHtml(
                Math.round(Number(sl.grossAmount || 0)).toLocaleString('vi-VN'),
              );
              return `<div class="row"><span class="label">Dịch vụ trả phí đi kèm:</span><span class="val">${sName} • ${sGross} ₫</span></div>`;
            })
            .join('')
        : '';

    const promotionsHtml = hasAppliedPromotion
      ? `
        <div style="background:#ecfdf5; border:1px solid #a7f3d0; border-radius:10px; padding:12px 14px; margin:14px 0;">
          <div style="font-size:13px; font-weight:700; color:#065f46; margin-bottom:6px;">
            🎁 Chương trình giảm giá được áp dụng trên hóa đơn:
          </div>
          ${validPromotions
            .map(
              (p) => `
              <div style="display:flex; justify-content:space-between; font-size:13px; color:#047857; padding:3px 0;">
                <span>• ${escapeHtml(p.name || p.code)} (${escapeHtml(p.code)})</span>
                <strong>-${escapeHtml(Math.round(Number(p.discountAmount)).toLocaleString('vi-VN'))} ₫</strong>
              </div>`,
            )
            .join('')}
          <div style="display:flex; justify-content:space-between; font-size:13px; color:#065f46; padding-top:6px; margin-top:6px; border-top:1px dashed #6ee7b7;">
            <span>Tổng số tiền được giảm giá:</span>
            <strong>-${escapeHtml(totalDiscountNum.toLocaleString('vi-VN'))} ₫</strong>
          </div>
        </div>
      `
      : '';

    const originalGrossNum = Math.round(Number(data.originalGrossTotal || 0));
    const showGrossBeforeDiscount =
      hasAppliedPromotion && originalGrossNum > paidAmountNum + walletAmountNum;

    const htmlContent = `
    <!DOCTYPE html>
    <html lang="vi">
    <head>
      <meta charset="UTF-8">
      <style>
        body { margin:0; padding:0; background:#f4f7fb; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; }
        .box { max-width:620px; margin:30px auto; background:#ffffff; border-radius:14px; overflow:hidden; box-shadow:0 4px 18px rgba(0,0,0,0.06); }
        .hdr { background:linear-gradient(135deg,#1E4752 0%,#2a6270 100%); padding:28px 24px; text-align:center; color:#ffffff; }
        .content { padding:28px 24px; color:#334155; line-height:1.6; }
        .row { display:flex; justify-content:space-between; gap:12px; padding:8px 0; border-bottom:1px solid #f1f5f9; font-size:14px; }
        .label { color:#64748b; }
        .val { font-weight:600; color:#0f172a; text-align:right; }
        .ftr { background:#f8fafc; padding:18px; text-align:center; font-size:12px; color:#94a3b8; }
      </style>
    </head>
    <body>
      <div class="box">
        <div class="hdr">
          <h2 style="margin:0;">✅ Đặt Phòng &amp; Thanh Toán Thành Công</h2>
          <p style="margin:6px 0 0 0; font-size:14px; color:#f8dfa1;">Hóa đơn xác nhận thanh toán qua cổng VNPay</p>
        </div>
        <div class="content">
          <p>Xin chào <strong>${safeContact}</strong>,</p>
          <p>Cảm ơn quý khách đã đặt phòng trên <strong>Traveleke</strong>! Hệ thống đã ghi nhận thanh toán thành công cho đơn đặt phòng của quý khách. Trạng thái hiện tại: <strong>Đã thanh toán — Đang chờ khách sạn xác nhận đón tiếp</strong>.</p>
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:16px; margin:18px 0;">
            <div class="row"><span class="label">Mã đơn đặt phòng:</span><span class="val">#${safeBookingCode}</span></div>
            ${safeHotelName ? `<div class="row"><span class="label">Khách sạn lưu trú:</span><span class="val">${safeHotelName}</span></div>` : ''}
            ${roomLinesHtml}
            ${serviceLinesHtml}
            <div class="row"><span class="label">Thời gian nhận phòng:</span><span class="val">${escapeHtml(new Date(data.checkInAt).toLocaleString('vi-VN'))}</span></div>
            <div class="row"><span class="label">Thời gian trả phòng:</span><span class="val">${escapeHtml(new Date(data.checkOutAt).toLocaleString('vi-VN'))}</span></div>
            <div class="row"><span class="label">Mã giao dịch VNPay:</span><span class="val">${safeTxnNo}</span></div>
            ${
              showGrossBeforeDiscount
                ? `<div class="row"><span class="label">Tổng giá gốc trước giảm:</span><span class="val">${escapeHtml(originalGrossNum.toLocaleString('vi-VN'))} ₫</span></div>`
                : ''
            }
            ${walletRowsHtml}
            <div class="row" style="border-bottom:none; padding-top:10px;">
              <span class="label" style="font-weight:700; color:#0f172a;">${walletAmountNum > 0 ? 'Số tiền đã trả qua VNPay:' : 'Tổng số tiền đã thanh toán:'}</span>
              <span class="val" style="color:#0284c7; font-size:16px; font-weight:800;">${formattedAmount} ₫</span>
            </div>
          </div>
          ${promotionsHtml}
          <p style="font-size:13px; color:#64748b;">Nhân viên lễ tân khách sạn sẽ hoàn tất tiếp nhận phòng và đồng hành hỗ trợ quý khách trong suốt kỳ lưu trú.</p>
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
        subject: `✅ [Traveleke] Đặt phòng & Thanh toán thành công đơn #${data.bookingCode}`,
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
   * Gửi email thông báo hủy đơn đặt phòng chưa thanh toán thành công (0 ₫)
   */
  async sendUnpaidBookingCancelledEmail(
    to: string,
    data: {
      bookingCode: string;
      contactName: string;
      hotelName?: string;
      roomSummary?: string;
      cancelReason?: string;
      confirmedByName?: string;
      cancelledAt?: Date | string;
    },
  ): Promise<boolean> {
    if (!to) return false;
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const safeContact = escapeHtml(data.contactName || 'Quý khách');
    const safeBookingCode = escapeHtml(data.bookingCode);
    const safeHotel = data.hotelName ? escapeHtml(data.hotelName) : '';
    const safeRoom = data.roomSummary ? escapeHtml(data.roomSummary) : '';
    const safeReason = data.cancelReason ? escapeHtml(data.cancelReason) : '';
    const safeCancelledAt = escapeHtml(
      new Date(data.cancelledAt || new Date()).toLocaleString('vi-VN'),
    );

    const htmlContent = `
    <div style="max-width:600px; margin:24px auto; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; background:#ffffff; border-radius:14px; border:1px solid #e2e8f0; overflow:hidden;">
      <div style="background:#1E4752; padding:24px; text-align:center; color:#ffffff;">
        <h2 style="margin:0; font-size:20px;">✅ Xác Nhận Hủy Đơn Đặt Phòng Thành Công</h2>
      </div>
      <div style="padding:24px; color:#334155; line-height:1.6; font-size:14px;">
        <p>Xin chào <strong>${safeContact}</strong>,</p>
        <p>Yêu cầu hủy đơn đặt phòng chưa thanh toán <strong>#${safeBookingCode}</strong> của quý khách đã được nhân viên lễ tân khách sạn xác nhận hoàn tất.</p>
        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:14px 16px; margin:16px 0;">
          <div><strong>Mã đơn đặt phòng:</strong> #${safeBookingCode}</div>
          ${safeHotel ? `<div><strong>Khách sạn:</strong> ${safeHotel}</div>` : ''}
          ${safeRoom ? `<div><strong>Phòng đã chọn:</strong> ${safeRoom}</div>` : ''}
          ${safeReason ? `<div><strong>Lý do hủy:</strong> ${safeReason}</div>` : ''}
          <div><strong>Thời điểm xác nhận hủy:</strong> ${safeCancelledAt}</div>
          <div><strong>Trạng thái hóa đơn:</strong> Đã hủy bỏ (0 ₫ — Chưa phát sinh thu tiền)</div>
        </div>
        <p>Cảm ơn quý khách đã sử dụng Traveleke và hẹn được phục vụ quý khách trong các chuyến đi tiếp theo!</p>
      </div>
    </div>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `✅ [Traveleke] Đã hủy đơn đặt phòng #${data.bookingCode} thành công`,
        html: htmlContent,
      });
      return true;
    } catch (err: any) {
      this.logger.error(`Lỗi gửi mail hủy đơn chưa thanh toán #${data.bookingCode}: ${err?.message || err}`);
      return false;
    }
  }

  /**
   * Gửi email thông báo hủy đơn đặt phòng đã thanh toán & hoàn tiền VNPay thành công
   */
  async sendRefundSuccessEmail(
    to: string,
    data: {
      bookingCode: string;
      contactName: string;
      refundAmount: number | string;
      hotelName?: string;
      roomSummary?: string;
      vnpTransactionNo?: string;
      providerRef?: string;
      cancelReason?: string;
      refundedAt?: Date | string;
      /** FULL: hủy cả đơn · PARTIAL: hủy một số vé · PAYMENT_ONLY: hoàn khoản thu thừa, không hủy đơn */
      refundKind?: 'FULL' | 'PARTIAL' | 'PAYMENT_ONLY';
      cancelledTickets?: string[];
      keptTickets?: string[];
    },
  ): Promise<boolean> {
    if (!to) return false;
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const safeContact = escapeHtml(data.contactName || 'Quý khách');
    const safeBookingCode = escapeHtml(data.bookingCode);
    const safeAmount = escapeHtml(
      Math.round(Number(data.refundAmount || 0)).toLocaleString('vi-VN'),
    );
    const safeHotel = data.hotelName ? escapeHtml(data.hotelName) : '';
    const safeRoom = data.roomSummary ? escapeHtml(data.roomSummary) : '';
    const safeReason = data.cancelReason ? escapeHtml(data.cancelReason) : '';
    const safeRef = data.providerRef || data.vnpTransactionNo
      ? escapeHtml(data.providerRef || data.vnpTransactionNo)
      : '';
    const kind = data.refundKind || 'FULL';
    const safeCancelled = escapeHtml((data.cancelledTickets || []).join(', '));
    const safeKept = escapeHtml((data.keptTickets || []).join(', '));
    const title =
      kind === 'PARTIAL'
        ? 'Hủy Vé Đã Chọn &amp; Hoàn Tiền Thành Công'
        : kind === 'PAYMENT_ONLY'
          ? 'Hoàn Tiền Thành Công'
          : 'Hủy Đơn Đặt Phòng &amp; Hoàn Tiền Thành Công';
    const intro =
      kind === 'PARTIAL'
        ? `Các vé quý khách chọn hủy trong đơn đặt phòng <strong>#${safeBookingCode}</strong> đã được hoàn tiền. Các vé còn lại vẫn giữ nguyên hiệu lực nhận phòng.`
        : kind === 'PAYMENT_ONLY'
          ? `Khoản thanh toán của đơn đặt phòng <strong>#${safeBookingCode}</strong> đã được hoàn trả qua cổng VNPay.`
          : `Đơn đặt phòng <strong>#${safeBookingCode}</strong> của quý khách đã được hủy và tiền đã được hoàn trả qua cổng VNPay.`;
    const subject =
      kind === 'PARTIAL'
        ? `💳 [Traveleke] Đã hoàn tiền các vé đã hủy của đơn #${data.bookingCode}`
        : kind === 'PAYMENT_ONLY'
          ? `💳 [Traveleke] Đã hoàn tiền cho đơn #${data.bookingCode}`
          : `💳 [Traveleke] Hủy đơn & Hoàn tiền thành công cho đơn đặt phòng #${data.bookingCode}`;

    const htmlContent = `
    <div style="max-width:600px; margin:24px auto; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; background:#ffffff; border-radius:14px; border:1px solid #e2e8f0; overflow:hidden;">
      <div style="background:linear-gradient(135deg,#1E4752 0%,#0284c7 100%); padding:24px; text-align:center; color:#ffffff;">
        <h2 style="margin:0; font-size:20px;">💳 ${title}</h2>
      </div>
      <div style="padding:24px; color:#334155; line-height:1.6; font-size:14px;">
        <p>Xin chào <strong>${safeContact}</strong>,</p>
        <p>${intro}</p>
        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:14px 16px; margin:16px 0;">
          <div><strong>Mã đơn đặt phòng:</strong> #${safeBookingCode}</div>
          ${safeHotel ? `<div><strong>Khách sạn:</strong> ${safeHotel}</div>` : ''}
          ${safeCancelled ? `<div><strong>Vé đã hủy:</strong> ${safeCancelled}</div>` : ''}
          ${safeKept ? `<div><strong>Vé còn hiệu lực:</strong> ${safeKept}</div>` : ''}
          ${safeRoom && kind !== 'PARTIAL' ? `<div><strong>Hạng phòng:</strong> ${safeRoom}</div>` : ''}
          ${safeReason ? `<div><strong>Lý do:</strong> ${safeReason}</div>` : ''}
          ${safeRef ? `<div><strong>Mã đối soát hoàn tiền VNPay:</strong> #${safeRef}</div>` : ''}
          <div style="margin-top:8px; padding-top:8px; border-top:1px dashed #cbd5e1; color:#0284c7; font-size:15px;">
            <strong>Số tiền đã hoàn trả: ${safeAmount} ₫</strong>
          </div>
        </div>
        <p style="font-size:13px; color:#64748b;">Tiền được trả về đúng tài khoản / ví quý khách đã dùng để thanh toán.</p>
        <p>Traveleke cảm ơn quý khách và rất mong được phục vụ quý khách trong dịp gần nhất!</p>
      </div>
    </div>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject,
        html: htmlContent,
      });
      return true;
    } catch (err: any) {
      this.logger.error(`Lỗi gửi mail hoàn tiền đơn #${data.bookingCode}: ${err?.message || err}`);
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

  /** Phiếu phụ thu khách ở thêm: lúc lễ tân vừa lập, và lúc khách đã trả xong. */
  async sendExtraGuestInvoiceEmail(
    to: string,
    data: {
      isPaid: boolean;
      customerName: string;
      hotelName: string;
      bookingCode: string;
      invoiceCode: string;
      bookedGuestCount: number;
      arrivedGuestCount: number;
      extraGuestCount: number;
      baseRoomName: string;
      pricePerNight: number;
      nights: number;
      feePerGuest: number;
      totalAmount: number;
    },
  ): Promise<boolean> {
    if (!to) return false;
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const vnd = (value: number) => `${Number(value || 0).toLocaleString('vi-VN')} đ`;
    const payUrl = `${this.configService.get<string>('FRONTEND_URL', 'http://localhost:3000')}/booking-history`;
    const title = data.isPaid ? 'Đã nhận tiền phụ thu khách ở thêm' : 'Phiếu phụ thu khách ở thêm';
    const htmlContent = `
    <div style="max-width:600px; margin:20px auto; font-family:sans-serif; background:#fff; border-radius:12px; border:1px solid #e2e8f0; padding:24px; color:#1E4752;">
      <h2 style="margin-top:0;">${title}</h2>
      <p>Xin chào <strong>${escapeHtml(data.customerName || 'Quý khách')}</strong>,</p>
      <p>Đơn <strong>#${escapeHtml(data.bookingCode)}</strong> tại <strong>${escapeHtml(data.hotelName)}</strong> đặt ban đầu ${Number(data.bookedGuestCount)} người, lưu trú thực tế ${Number(data.arrivedGuestCount)} người.</p>
      <ul>
        <li>Mã phiếu: <strong>#${escapeHtml(data.invoiceCode)}</strong></li>
        <li>Phí 1 khách: ${vnd(data.pricePerNight)} (${escapeHtml(data.baseRoomName)}, 1 đêm) × ${Number(data.nights)} đêm ÷ 3 = ${vnd(data.feePerGuest)}</li>
        <li>Số khách phát sinh: ${Number(data.extraGuestCount)}</li>
        <li>Tổng tiền: <strong>${vnd(data.totalAmount)}</strong></li>
      </ul>
      ${
        data.isPaid
          ? '<p>Phiếu đã được đính kèm hóa đơn gốc của quý khách. Cảm ơn quý khách!</p>'
          : `<p>Vui lòng thanh toán để khách ở thêm được vào phòng: <a href="${escapeHtml(payUrl)}">mở Lịch sử đặt phòng</a>.</p>`
      }
    </div>`;
    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `[Traveleke] ${title} - đơn #${data.bookingCode}`,
        html: htmlContent,
      });
      return true;
    } catch (error: any) {
      if (isPermanentSmtpRejection(error)) {
        throw new InvalidMailboxDeliveryError(error?.message || 'Địa chỉ email không nhận thư.', true);
      }
      this.logger.warn(`Chưa gửi được email phiếu phụ thu: ${error?.message}`);
      return false;
    }
  }

  /**
   * Gửi Gmail thông báo đặt mua & thanh toán dịch vụ trả phí trong kỳ lưu trú thành công kèm lời cảm ơn
   */
  async sendInStayServiceOrderPaidEmail(
    to: string,
    data: {
      invoiceCode: string;
      bookingCode: string;
      contactName: string;
      hotelName?: string;
      roomLabel?: string;
      items: Array<{
        serviceName: string;
        quantity: number;
        unit: string;
        grossAmount: number;
        discountAmount: number;
        netAmount: number;
      }>;
      grossAmount: number;
      directDiscountAmount: number;
      benefitBalanceApplied?: number;
      paidAmount: number;
      vnpTransactionNo?: string | null;
      paidAt?: Date | string | null;
    },
  ): Promise<boolean> {
    if (!to) return false;
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const safeContact = escapeHtml(data.contactName || 'Quý khách');
    const safeInvoiceCode = escapeHtml(data.invoiceCode);
    const safeBookingCode = escapeHtml(data.bookingCode);
    const safeHotel = escapeHtml(data.hotelName || 'Khách sạn trên hệ thống Traveleke');
    const safeRoom = escapeHtml(data.roomLabel || 'Phòng đang lưu trú');
    const safeTxnNo = escapeHtml(data.vnpTransactionNo || 'Đã đối soát');
    const safePaidAt = escapeHtml(
      new Date(data.paidAt || new Date()).toLocaleString('vi-VN'),
    );

    const hasServicePromo = Number(data.directDiscountAmount || 0) > 0;
    const itemsRowsHtml = (data.items || [])
      .map((item) => {
        const sName = escapeHtml(item.serviceName);
        const sQty = escapeHtml(`${item.quantity} ${item.unit}`);
        const sGross = escapeHtml(Number(item.grossAmount || 0).toLocaleString('vi-VN'));
        const sDisc = Number(item.discountAmount || 0);
        const sNet = escapeHtml(Number(item.netAmount || 0).toLocaleString('vi-VN'));
        return `
          <tr>
            <td style="padding:8px 10px; border-bottom:1px solid #e2e8f0; color:#0f172a; font-weight:600;">${sName}</td>
            <td style="padding:8px 10px; border-bottom:1px solid #e2e8f0; text-align:center; color:#475569;">${sQty}</td>
            ${
              hasServicePromo
                ? `<td style="padding:8px 10px; border-bottom:1px solid #e2e8f0; text-align:right; color:#475569;">${sGross} ₫</td>
                   <td style="padding:8px 10px; border-bottom:1px solid #e2e8f0; text-align:right; color:#059669;">${sDisc > 0 ? `-${escapeHtml(sDisc.toLocaleString('vi-VN'))} ₫` : '—'}</td>`
                : ''
            }
            <td style="padding:8px 10px; border-bottom:1px solid #e2e8f0; text-align:right; color:#0f172a; font-weight:700;">${sNet} ₫</td>
          </tr>
        `;
      })
      .join('');

    const htmlContent = `
    <!DOCTYPE html>
    <html lang="vi">
    <head>
      <meta charset="UTF-8">
    </head>
    <body style="margin:0; padding:0; background:#f4f7fb; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
      <div style="max-width:640px; margin:28px auto; background:#ffffff; border-radius:16px; overflow:hidden; box-shadow:0 4px 18px rgba(0,0,0,0.06);">
        <div style="background:linear-gradient(135deg,#1E4752 0%,#2a6270 100%); padding:28px 24px; text-align:center; color:#ffffff;">
          <h2 style="margin:0; font-size:22px;">✅ Đặt Mua &amp; Thanh Toán Dịch Vụ Phòng Thành Công</h2>
          <p style="margin:6px 0 0 0; font-size:13px; color:#f8dfa1;">Cảm ơn quý khách đã sử dụng dịch vụ lưu trú tại ${safeHotel}</p>
        </div>
        <div style="padding:28px 24px; color:#334155; line-height:1.6; font-size:14px;">
          <p>Xin chào <strong>${safeContact}</strong>,</p>
          <p>Chân thành cảm ơn quý khách đã tin tưởng đặt mua dịch vụ trả phí trong kỳ lưu trú tại <strong>${safeHotel}</strong>! Hệ thống đã ghi nhận khoản thanh toán online qua cổng VNPay cho hóa đơn dịch vụ của quý khách.</p>

          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:16px; margin:18px 0;">
            <div style="display:flex; justify-content:space-between; padding:6px 0; border-bottom:1px solid #e2e8f0;">
              <span style="color:#64748b;">Mã hóa đơn dịch vụ:</span>
              <strong style="color:#0f172a;">#${safeInvoiceCode}</strong>
            </div>
            <div style="display:flex; justify-content:space-between; padding:6px 0; border-bottom:1px solid #e2e8f0;">
              <span style="color:#64748b;">Thuộc đợt lưu trú (Đơn phòng):</span>
              <strong style="color:#0f172a;">#${safeBookingCode} • ${safeRoom}</strong>
            </div>
            <div style="display:flex; justify-content:space-between; padding:6px 0; border-bottom:1px solid #e2e8f0;">
              <span style="color:#64748b;">Mã giao dịch VNPay:</span>
              <strong style="color:#0f172a;">${safeTxnNo}</strong>
            </div>
            <div style="display:flex; justify-content:space-between; padding:6px 0;">
              <span style="color:#64748b;">Thời gian thanh toán:</span>
              <strong style="color:#0f172a;">${safePaidAt}</strong>
            </div>
          </div>

          <table style="width:100%; border-collapse:collapse; font-size:13px; margin:16px 0;">
            <thead>
              <tr style="background:#f1f5f9; color:#475569;">
                <th style="padding:8px 10px; text-align:left;">Dịch vụ</th>
                <th style="padding:8px 10px; text-align:center;">SL</th>
                ${
                  hasServicePromo
                    ? `<th style="padding:8px 10px; text-align:right;">Tiền gốc</th>
                       <th style="padding:8px 10px; text-align:right;">Giảm KM</th>`
                    : ''
                }
                <th style="padding:8px 10px; text-align:right;">Thành tiền</th>
              </tr>
            </thead>
            <tbody>
              ${itemsRowsHtml}
            </tbody>
          </table>

          <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:10px; padding:14px 16px; margin:18px 0;">
            <div style="display:flex; justify-content:space-between; font-size:13px; margin-bottom:4px;">
              <span>Tổng tiền gốc dịch vụ:</span>
              <strong>${escapeHtml(Number(data.grossAmount || 0).toLocaleString('vi-VN'))} ₫</strong>
            </div>
            ${
              Number(data.directDiscountAmount || 0) > 0
                ? `<div style="display:flex; justify-content:space-between; font-size:13px; color:#059669; margin-bottom:4px;">
                    <span>Chương trình giảm giá dịch vụ:</span>
                    <strong>-${escapeHtml(Number(data.directDiscountAmount).toLocaleString('vi-VN'))} ₫</strong>
                  </div>`
                : ''
            }
            ${
              Number(data.benefitBalanceApplied || 0) > 0
                ? `<div style="display:flex; justify-content:space-between; font-size:13px; color:#0284c7; margin-bottom:4px;">
                    <span>Trừ từ số dư ưu đãi khả dụng:</span>
                    <strong>-${escapeHtml(Number(data.benefitBalanceApplied).toLocaleString('vi-VN'))} ₫</strong>
                  </div>`
                : ''
            }
            <div style="display:flex; justify-content:space-between; font-size:15px; color:#1E4752; padding-top:8px; border-top:1px dashed #86efac;">
              <strong>Tổng tiền đã thanh toán VNPay:</strong>
              <strong>${escapeHtml(Number(data.paidAmount || 0).toLocaleString('vi-VN'))} ₫</strong>
            </div>
          </div>

          <p style="background:#fffbeb; border:1px solid #fde68a; border-radius:10px; padding:12px 14px; color:#92400e; font-size:13px;">
            🛎️ <strong>Trạng thái hiện tại: Đã thanh toán — Chờ nhân viên lễ tân kiểm tra &amp; xác nhận.</strong><br/>
            Nhân viên lễ tân khách sạn đang kiểm tra đơn dịch vụ của quý khách và sẽ xác nhận chuyển sang trạng thái <strong>Sẵn sàng đáp ứng</strong> ngay trong giây lát.
          </p>

          <p style="margin-top:18px;">Một lần nữa xin chân thành cảm ơn quý khách và chúc quý khách có kỳ nghỉ thật trọn vẹn, thoải mái!</p>
        </div>
        <div style="background:#f8fafc; padding:16px; text-align:center; font-size:12px; color:#94a3b8; border-top:1px solid #f1f5f9;">
          © 2026 Traveleke Inc. Mọi quyền được bảo lưu.
        </div>
      </div>
    </body>
    </html>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `✅ [Traveleke] Đặt hàng dịch vụ trả phí thành công #${data.invoiceCode} — Cảm ơn quý khách!`,
        html: htmlContent,
      });
      return true;
    } catch (err: any) {
      this.logger.error(
        `Lỗi gửi Gmail thông báo thanh toán dịch vụ phòng #${data.invoiceCode}: ${err?.message || err}`,
      );
      return false;
    }
  }

  /**
   * Gửi Gmail khi Lễ tân đã kiểm tra & xác nhận dịch vụ chuyển sang trạng thái Sẵn sàng đáp ứng
   */
  async sendInStayServiceOrderReadyEmail(
    to: string,
    data: {
      invoiceCode: string;
      bookingCode: string;
      contactName: string;
      hotelName?: string;
      roomLabel?: string;
      itemsSummary: string;
      confirmedByName?: string;
    },
  ): Promise<boolean> {
    if (!to) return false;
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const safeContact = escapeHtml(data.contactName || 'Quý khách');
    const safeInvoiceCode = escapeHtml(data.invoiceCode);
    const safeBookingCode = escapeHtml(data.bookingCode);
    const safeHotel = escapeHtml(data.hotelName || 'Khách sạn');
    const safeRoom = escapeHtml(data.roomLabel || 'Phòng đang lưu trú');
    const safeItems = escapeHtml(data.itemsSummary);

    const htmlContent = `
    <div style="max-width:600px; margin:20px auto; font-family:sans-serif; background:#ffffff; border-radius:14px; border:1px solid #e2e8f0; padding:24px; color:#334155; line-height:1.6;">
      <h2 style="color:#059669; margin-top:0;">🛎️ Dịch Vụ Phòng Đã Sẵn Sàng Đáp Ứng</h2>
      <p>Xin chào <strong>${safeContact}</strong>,</p>
      <p>Nhân viên lễ tân tại <strong>${safeHotel}</strong> đã kiểm tra và xác nhận hóa đơn dịch vụ <strong>#${safeInvoiceCode}</strong> (thuộc đợt lưu trú <strong>#${safeBookingCode} • ${safeRoom}</strong>).</p>
      <p><strong>Dịch vụ xác nhận:</strong> ${safeItems}</p>
      <p><strong>Trạng thái:</strong> <span style="color:#059669; font-weight:700;">Sẵn sàng đáp ứng</span></p>
      <p>Cảm ơn quý khách đã sử dụng dịch vụ của khách sạn!</p>
    </div>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `🛎️ [Traveleke] Dịch vụ phòng #${data.invoiceCode} đã được xác nhận & sẵn sàng đáp ứng`,
        html: htmlContent,
      });
      return true;
    } catch (err: any) {
      this.logger.error(
        `Lỗi gửi Gmail xác nhận dịch vụ sẵn sàng đáp ứng #${data.invoiceCode}: ${err?.message || err}`,
      );
      return false;
    }
  }

  /**
   * Gửi Gmail thông báo hoàn tiền khi hóa đơn dịch vụ đã thanh toán bị hủy
   */
  async sendInStayServiceOrderRefundEmail(
    to: string,
    data: {
      invoiceCode: string;
      bookingCode: string;
      contactName: string;
      refundAmount: number;
      benefitBalanceRestored?: number;
      reason?: string;
    },
  ): Promise<boolean> {
    if (!to) return false;
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const safeContact = escapeHtml(data.contactName || 'Quý khách');
    const safeInvoiceCode = escapeHtml(data.invoiceCode);
    const safeBookingCode = escapeHtml(data.bookingCode);
    const safeRefund = escapeHtml(
      Number(data.refundAmount || 0).toLocaleString('vi-VN'),
    );
    const safeReason = escapeHtml(data.reason || 'Hủy hóa đơn dịch vụ lưu trú');

    const htmlContent = `
    <div style="max-width:600px; margin:20px auto; font-family:sans-serif; background:#ffffff; border-radius:14px; border:1px solid #e2e8f0; padding:24px; color:#334155; line-height:1.6;">
      <h2 style="color:#0284c7; margin-top:0;">💳 Thông Báo Hủy &amp; Hoàn Tiền Dịch Vụ Phòng</h2>
      <p>Xin chào <strong>${safeContact}</strong>,</p>
      <p>Hóa đơn dịch vụ phòng <strong>#${safeInvoiceCode}</strong> (thuộc đợt lưu trú <strong>#${safeBookingCode}</strong>) đã được hủy bỏ.</p>
      <p><strong>Số tiền hoàn lại qua cổng thanh toán VNPay:</strong> ${safeRefund} VND</p>
      ${
        Number(data.benefitBalanceRestored || 0) > 0
          ? `<p><strong>Số dư ưu đãi hoàn lại vào tài khoản:</strong> ${escapeHtml(Number(data.benefitBalanceRestored).toLocaleString('vi-VN'))} VND</p>`
          : ''
      }
      <p><strong>Lý do:</strong> ${safeReason}</p>
      <p>Cảm ơn quý khách đã đồng hành cùng Traveleke!</p>
    </div>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `💳 [Traveleke] Hoàn tiền hóa đơn dịch vụ phòng #${data.invoiceCode}`,
        html: htmlContent,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Gửi Gmail thông báo dịch vụ trả phí mua kèm lúc đặt thuê phòng đã được lễ tân xác nhận "Sẵn sàng phục vụ" sau khi khách Check-in
   */
  async sendPreBookedBundledServiceReadyEmail(
    to: string,
    data: {
      bookingCode: string;
      contactName: string;
      hotelName?: string;
      roomLabel?: string;
      itemsSummary: string;
      confirmedByName?: string;
    },
  ): Promise<boolean> {
    if (!to) return false;
    const from = this.configService.get<string>(
      'MAIL_FROM',
      '"Traveleke" <dangquangminhdn76@gmail.com>',
    );
    const safeContact = escapeHtml(data.contactName || 'Quý khách');
    const safeBookingCode = escapeHtml(data.bookingCode);
    const safeHotel = escapeHtml(data.hotelName || 'Khách sạn đối tác Traveleke');
    const safeRoom = escapeHtml(data.roomLabel || 'Phòng đang lưu trú');
    const safeItems = escapeHtml(data.itemsSummary);
    const safeStaff = escapeHtml(data.confirmedByName || 'Quầy Lễ tân');

    const htmlContent = `
    <div style="max-width:600px; margin:20px auto; font-family:sans-serif; background:#ffffff; border-radius:14px; border:1px solid #e2e8f0; overflow:hidden;">
      <div style="background:#059669; padding:22px; text-align:center; color:#ffffff;">
        <h2 style="margin:0; font-size:20px;">🛎️ Dịch Vụ Mua Kèm Đã Sẵn Sàng Phục Vụ</h2>
      </div>
      <div style="padding:24px; color:#334155; line-height:1.6; font-size:14px;">
        <p>Xin chào <strong>${safeContact}</strong>,</p>
        <p>Theo xác nhận của quý khách sau khi nhận phòng tại <strong>${safeHotel}</strong>, bộ phận lễ tân (<strong>${safeStaff}</strong>) đã kích hoạt trạng thái <strong>Sẵn sàng phục vụ</strong> cho gói dịch vụ trả phí đi kèm hóa đơn đặt phòng <strong>#${safeBookingCode}</strong>:</p>
        <div style="background:#ecfdf5; border:1px solid #a7f3d0; border-radius:10px; padding:14px; margin:16px 0;">
          <div><strong>Phòng lưu trú:</strong> ${safeRoom}</div>
          <div><strong>Dịch vụ sẵn sàng phục vụ:</strong> ${safeItems}</div>
          <div><strong>Trạng thái hiện tại:</strong> Sẵn sàng phục vụ</div>
        </div>
        <p>Chúc quý khách có những trải nghiệm thật trọn vẹn trong kỳ nghỉ!</p>
      </div>
    </div>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject: `🛎️ [Traveleke] Dịch vụ đi kèm đơn #${data.bookingCode} đã sẵn sàng phục vụ`,
        html: htmlContent,
      });
      return true;
    } catch {
      return false;
    }
  }
}
