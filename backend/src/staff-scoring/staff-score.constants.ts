/**
 * 4 tiêu chí DUY NHẤT dùng để chấm công lễ tân.
 * Điểm cộng dồn theo việc đã làm thật: không có điểm sàn, không có trần 100.
 */
export const STAFF_SCORE_CRITERIA = [
  'ONLINE_BOOKING_SUPPORT',
  'CHECK_IN',
  'IN_STAY_SERVICE',
  'CHECK_OUT',
] as const;

export type StaffScoreCriterion = (typeof STAFF_SCORE_CRITERIA)[number];

/** Điểm cho mỗi đơn đặt phòng mà nhân viên hoàn thành ở từng tiêu chí. */
export const STAFF_SCORE_POINTS: Readonly<Record<StaffScoreCriterion, number>> = {
  ONLINE_BOOKING_SUPPORT: 8,
  CHECK_IN: 10,
  IN_STAY_SERVICE: 10,
  CHECK_OUT: 10,
};

export const STAFF_SCORE_LABELS: Readonly<Record<StaffScoreCriterion, string>> = {
  ONLINE_BOOKING_SUPPORT: 'Hỗ trợ khách đặt phòng online thành công',
  CHECK_IN: 'Hỗ trợ khách thực hiện check-in',
  IN_STAY_SERVICE: 'Phục vụ khách trong thời gian lưu trú',
  CHECK_OUT: 'Làm thủ tục check-out cho khách',
};

/** Một lượt ghi công: mỗi nhân viên chỉ được tính 1 lần cho mỗi đơn ở mỗi tiêu chí. */
export interface StaffScoreCredit {
  criterion: StaffScoreCriterion;
  staffId: string;
  bookingId: string;
  occurredAt: Date;
  points: number;
  actions: string[];
}

export interface StaffScoreCriterionSummary {
  criterion: StaffScoreCriterion;
  label: string;
  pointsPerCase: number;
  casesCount: number;
  points: number;
}

export interface StaffScoreSummary {
  criteria: StaffScoreCriterionSummary[];
  totalCases: number;
  totalPoints: number;
}

/** Tổng điểm = tổng (số ca × điểm mỗi ca) của 4 tiêu chí. */
export function summarizeStaffCredits(
  credits: ReadonlyArray<Pick<StaffScoreCredit, 'criterion' | 'points'>>,
): StaffScoreSummary {
  const criteria = STAFF_SCORE_CRITERIA.map((criterion) => {
    const owned = credits.filter((c) => c.criterion === criterion);
    return {
      criterion,
      label: STAFF_SCORE_LABELS[criterion],
      pointsPerCase: STAFF_SCORE_POINTS[criterion],
      casesCount: owned.length,
      points: owned.reduce((sum, c) => sum + c.points, 0),
    };
  });
  return {
    criteria,
    totalCases: criteria.reduce((sum, c) => sum + c.casesCount, 0),
    totalPoints: criteria.reduce((sum, c) => sum + c.points, 0),
  };
}
