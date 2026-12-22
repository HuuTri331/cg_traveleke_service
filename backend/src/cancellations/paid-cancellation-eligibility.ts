import { BookingStatus } from '../bookings/entities/booking.entity';
import { OrderTicketStatus } from '../bookings/entities/booking-order-ticket.entity';

/**
 * Ngưỡng khóa hủy đơn đặt phòng ĐÃ THANH TOÁN trước giờ Check-in: 2 tiếng (7.200.000 ms).
 * - Còn TRÊN 2 tiếng trước giờ Check-in (VD: còn 1 ngày) và chưa thực hiện thủ tục Check-in -> Cho phép gửi yêu cầu hủy.
 * - Chỉ còn TỪ 2 TIẾNG TRỞ XUỐNG trước giờ Check-in, đã tới/qua giờ Check-in, đang trong kỳ lưu trú,
 *   khách Check-in muộn, khách không chịu Check-in (No-show), hoặc hóa đơn đã Check-in -> CHẶN TUYỆT ĐỐI.
 */
export const PAID_CANCELLATION_CUTOFF_HOURS = 2;
export const PAID_CANCELLATION_CUTOFF_MS =
  PAID_CANCELLATION_CUTOFF_HOURS * 60 * 60 * 1000;

export type PaidCancellationBlockCode =
  | 'ALREADY_CANCELLED_OR_REJECTED'
  | 'COMPLETED_STAY'
  | 'LATE_CHECKED_IN'
  | 'ALREADY_CHECKED_IN'
  | 'NO_SHOW_UNARRIVED'
  | 'IN_STAY_PERIOD'
  | 'PAST_CHECKIN_OR_STAY'
  | 'WITHIN_2H_BEFORE_CHECKIN'
  | 'INVALID_PAID_STATUS';

export interface PaidCancellationTicketSnapshot {
  ticketStatus?: string | null;
  checkedInAt?: Date | string | null;
}

export interface PaidCancellationCheckInput {
  status: BookingStatus | string;
  checkInAt: Date | string;
  checkOutAt?: Date | string | null;
  actualCheckInAt?: Date | string | null;
  actualCheckOutAt?: Date | string | null;
  lateCheckInRecoveredAt?: Date | string | null;
  noShowAt?: Date | string | null;
  noShowClosedAt?: Date | string | null;
  tickets?: PaidCancellationTicketSnapshot[];
  now?: Date;
}

export interface PaidCancellationEligibilityResult {
  canCancel: boolean;
  blockCode: PaidCancellationBlockCode | null;
  message: string | null;
  cutoffAt: Date | null;
  msUntilCheckIn: number | null;
}

const CHECKED_IN_TICKET_STATUSES = new Set<string>([
  OrderTicketStatus.CHECKED_IN,
  OrderTicketStatus.ARRIVED_WAITING_CLEANING,
  OrderTicketStatus.CHECKED_OUT,
]);

/**
 * Kiểm tra điều kiện được phép hủy của ĐƠN ĐẶT PHÒNG ĐÃ THANH TOÁN (Luồng 2 độc lập).
 * Tuyệt đối KHÔNG áp dụng hàm này cho đơn nháp chưa thanh toán (Luồng 1).
 */
export function evaluatePaidBookingCancellationEligibility(
  input: PaidCancellationCheckInput,
): PaidCancellationEligibilityResult {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const checkInDate = new Date(input.checkInAt);
  const checkInMs = checkInDate.getTime();
  const checkOutMs = input.checkOutAt ? new Date(input.checkOutAt).getTime() : NaN;
  const cutoffAt = Number.isNaN(checkInMs)
    ? null
    : new Date(checkInMs - PAID_CANCELLATION_CUTOFF_MS);
  const msUntilCheckIn = Number.isNaN(checkInMs) ? null : checkInMs - nowMs;

  if (
    input.status === BookingStatus.CANCELLED ||
    input.status === BookingStatus.REJECTED
  ) {
    return {
      canCancel: false,
      blockCode: 'ALREADY_CANCELLED_OR_REJECTED',
      message: 'Đơn đặt phòng này đã ở trạng thái hủy bỏ hoặc từ chối trước đó.',
      cutoffAt,
      msUntilCheckIn,
    };
  }

  if (
    input.status === BookingStatus.COMPLETED ||
    Boolean(input.actualCheckOutAt)
  ) {
    return {
      canCancel: false,
      blockCode: 'COMPLETED_STAY',
      message:
        'Đơn đặt phòng đã hoàn tất kỳ lưu trú và trả phòng nên không được phép hủy đơn.',
      cutoffAt,
      msUntilCheckIn,
    };
  }

  if (Boolean(input.lateCheckInRecoveredAt)) {
    return {
      canCancel: false,
      blockCode: 'LATE_CHECKED_IN',
      message:
        'Đơn đặt phòng đã thực hiện thủ tục Check-in muộn nên không được phép hủy đơn.',
      cutoffAt,
      msUntilCheckIn,
    };
  }

  const hasAnyCheckedInTicket = Array.isArray(input.tickets)
    ? input.tickets.some(
        (tk) =>
          Boolean(tk?.checkedInAt) ||
          (tk?.ticketStatus
            ? CHECKED_IN_TICKET_STATUSES.has(String(tk.ticketStatus))
            : false),
      )
    : false;

  if (
    input.status === BookingStatus.CHECKED_IN ||
    Boolean(input.actualCheckInAt) ||
    hasAnyCheckedInTicket
  ) {
    return {
      canCancel: false,
      blockCode: 'ALREADY_CHECKED_IN',
      message:
        'Hóa đơn đặt phòng này đã thực hiện thủ tục Check-in nhận phòng (đang trong trạng thái lưu trú) nên không được phép hủy đơn.',
      cutoffAt,
      msUntilCheckIn,
    };
  }

  if (
    input.status === BookingStatus.NO_SHOW ||
    input.status === BookingStatus.CLOSED_NO_SHOW ||
    Boolean(input.noShowAt) ||
    Boolean(input.noShowClosedAt)
  ) {
    return {
      canCancel: false,
      blockCode: 'NO_SHOW_UNARRIVED',
      message:
        'Đơn đặt phòng đã tới thời gian nhận phòng nhưng khách hàng không thực hiện Check-in (vắng mặt / chờ nhận phòng muộn) nên không được phép hủy đơn.',
      cutoffAt,
      msUntilCheckIn,
    };
  }

  if (!Number.isNaN(checkInMs)) {
    if (
      nowMs >= checkInMs &&
      (Number.isNaN(checkOutMs) || nowMs <= checkOutMs)
    ) {
      return {
        canCancel: false,
        blockCode: 'IN_STAY_PERIOD',
        message:
          'Đơn đặt phòng đã bước vào thời gian Check-in / đang trong kỳ lưu trú (kể cả trường hợp khách Check-in muộn hoặc chưa đến Check-in) nên không được phép hủy đơn.',
        cutoffAt,
        msUntilCheckIn,
      };
    }

    if (!Number.isNaN(checkOutMs) && nowMs > checkOutMs) {
      return {
        canCancel: false,
        blockCode: 'PAST_CHECKIN_OR_STAY',
        message:
          'Đơn đặt phòng đã quá thời gian nhận phòng và kết thúc kỳ lưu trú nên không được phép hủy đơn.',
        cutoffAt,
        msUntilCheckIn,
      };
    }

    if (checkInMs - nowMs <= PAID_CANCELLATION_CUTOFF_MS) {
      return {
        canCancel: false,
        blockCode: 'WITHIN_2H_BEFORE_CHECKIN',
        message: `Đã quá sát giờ nhận phòng (chỉ còn dưới hoặc bằng ${PAID_CANCELLATION_CUTOFF_HOURS} tiếng trước giờ Check-in) nên không được phép hủy đơn đặt phòng. Hệ thống chỉ hỗ trợ hủy đơn đã thanh toán khi còn trên ${PAID_CANCELLATION_CUTOFF_HOURS} tiếng trước giờ Check-in.`,
        cutoffAt,
        msUntilCheckIn,
      };
    }
  }

  if (
    input.status !== BookingStatus.PENDING &&
    input.status !== BookingStatus.CONFIRMED
  ) {
    return {
      canCancel: false,
      blockCode: 'INVALID_PAID_STATUS',
      message: `Trạng thái đơn đặt phòng "${input.status}" không thuộc diện được phép hủy và hoàn tiền.`,
      cutoffAt,
      msUntilCheckIn,
    };
  }

  return {
    canCancel: true,
    blockCode: null,
    message: null,
    cutoffAt,
    msUntilCheckIn,
  };
}

/**
 * Kiểm tra tại thời điểm Quản lý bấm DUYỆT HỦY (APPROVE) đơn đã thanh toán:
 * - Chặn tuyệt đối nếu đơn đã Check-in (kể cả 1 mã vé trong đoàn), Check-in muộn, No-show,
 *   đã tới/qua giờ Check-in hoặc đang trong kỳ lưu trú, hoặc yêu cầu ban đầu được tạo sát dưới 2 tiếng trước Check-in.
 */
export function evaluatePaidCancellationApprovalEligibility(
  input: PaidCancellationCheckInput & { requestCreatedAt?: Date | string | null },
): PaidCancellationEligibilityResult {
  // 1. Kiểm tra toàn bộ trạng thái lưu trú, check-in, check-in muộn, no-show, đang trong kỳ lưu trú tại thời điểm duyệt
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const checkInMs = new Date(input.checkInAt).getTime();
  const checkOutMs = input.checkOutAt ? new Date(input.checkOutAt).getTime() : NaN;
  const cutoffAt = Number.isNaN(checkInMs)
    ? null
    : new Date(checkInMs - PAID_CANCELLATION_CUTOFF_MS);
  const msUntilCheckIn = Number.isNaN(checkInMs) ? null : checkInMs - nowMs;

  const baseCheck = evaluatePaidBookingCancellationEligibility({
    ...input,
    // Tạm dùng mốc hiện tại cho các điều kiện trạng thái/check-in/kỳ lưu trú, trừ mốc 2h sẽ xét theo thời điểm khách gửi yêu cầu hợp lệ
    now,
  });

  if (
    !baseCheck.canCancel &&
    baseCheck.blockCode !== 'WITHIN_2H_BEFORE_CHECKIN'
  ) {
    return baseCheck;
  }

  // Nếu tại thời điểm duyệt vẫn trước giờ check-in (chưa vào kỳ lưu trú, chưa check-in),
  // xác minh thời điểm gửi yêu cầu hủy ban đầu phải trước mốc 2 tiếng trước giờ check-in
  if (input.requestCreatedAt && !Number.isNaN(checkInMs)) {
    const reqCreatedMs = new Date(input.requestCreatedAt).getTime();
    if (
      !Number.isNaN(reqCreatedMs) &&
      checkInMs - reqCreatedMs <= PAID_CANCELLATION_CUTOFF_MS
    ) {
      return {
        canCancel: false,
        blockCode: 'WITHIN_2H_BEFORE_CHECKIN',
        message: `Yêu cầu hủy này được gửi khi chỉ còn từ ${PAID_CANCELLATION_CUTOFF_HOURS} tiếng trở xuống trước giờ Check-in nên không đủ điều kiện duyệt hủy.`,
        cutoffAt,
        msUntilCheckIn,
      };
    }
  }

  if (!Number.isNaN(checkInMs) && nowMs >= checkInMs) {
    return {
      canCancel: false,
      blockCode:
        !Number.isNaN(checkOutMs) && nowMs > checkOutMs
          ? 'PAST_CHECKIN_OR_STAY'
          : 'IN_STAY_PERIOD',
      message:
        'Đơn đặt phòng đã bước vào thời gian Check-in / kỳ lưu trú nên không thể duyệt hủy đơn.',
      cutoffAt,
      msUntilCheckIn,
    };
  }

  return {
    canCancel: true,
    blockCode: null,
    message: null,
    cutoffAt,
    msUntilCheckIn,
  };
}
