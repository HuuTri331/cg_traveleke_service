import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';

const PROMOTION_NAME_MAX_LENGTH = 200;
// Chữ cái Latin (gồm tiếng Việt có dấu), chữ số 0-9 và khoảng trắng.
const PROMOTION_NAME_PATTERN = /^(?:(?=\p{L})\p{Script=Latin}|[0-9 ])+$/u;

/** Tên chương trình chỉ gồm chữ và số; trả về tên đã gọn khoảng trắng. */
export function normalizePromotionName(rawName: string): string {
  const name = String(rawName ?? '')
    .normalize('NFC')
    .trim()
    .replace(/ {2,}/g, ' ');
  if (!name) {
    throw new BadRequestException('Vui lòng nhập tên chương trình giảm giá.');
  }
  if (name.length > PROMOTION_NAME_MAX_LENGTH) {
    throw new BadRequestException(
      `Tên chương trình giảm giá tối đa ${PROMOTION_NAME_MAX_LENGTH} ký tự.`,
    );
  }
  if (!PROMOTION_NAME_PATTERN.test(name) || !/\p{L}/u.test(name)) {
    throw new BadRequestException(
      'Tên chương trình giảm giá chỉ được gồm chữ và số (phải có ít nhất 1 chữ cái), không chứa ký tự đặc biệt.',
    );
  }
  return name;
}

/** Quản lý không phải nhập mã: hệ thống tự sinh từ tên chương trình. */
export function generatePromotionCode(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[đĐ]/g, 'D')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return `${slug || 'GIAM_GIA'}_${randomBytes(3).toString('hex').toUpperCase()}`;
}
