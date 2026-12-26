import {
  IsIn,
  IsNotEmpty,
  IsNumberString,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class ConfirmRefundOutcomeDto {
  /** RECEIVED: tiền đã về tài khoản khách · NOT_RECEIVED: VNPay không hoàn, cần gửi lại lệnh. */
  @IsIn(['RECEIVED', 'NOT_RECEIVED'])
  outcome!: 'RECEIVED' | 'NOT_RECEIVED';

  /** Lệnh hoàn cần chốt. Bắt buộc khi một yêu cầu có nhiều lệnh (đơn có nhiều lần thanh toán). */
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  refundOrderId?: string;

  /** Mã giao dịch hoàn tiền tra trên cổng quản trị VNPay, bắt buộc khi xác nhận tiền đã về. */
  @ValidateIf((o: ConfirmRefundOutcomeDto) => o.outcome === 'RECEIVED')
  @IsString()
  @IsNotEmpty({ message: 'Vui lòng nhập mã giao dịch hoàn tiền tra trên VNPay.' })
  @MaxLength(100)
  providerRef?: string;

  @IsOptional()
  @IsString()
  @MaxLength(400)
  note?: string;
}
