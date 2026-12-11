/**
 * Copy and translations dictionary for Ops Console leave review workspace.
 * Kept in translations.ts to comply with repository i18n-guard and modular architecture.
 */

import type { Locale } from "@/lib/translations";

const LEAVE_OPS_COPY_ZH = {
  // Page titles & headers
  pageTitle: "請假審核 · Leave Requests",
  emptyRequestsTitle: "查無請假申請",
  emptyRequestsSubtitle: "目前選取的篩選條件下沒有待處理的請假紀錄。",
  loadingTitle: "載入中",
  errorTitle: "暫時無法讀取",
  loadError: "無法取得請假資料，請重新讀取。",
  reviewError: "審核未完成，請重新讀取最新狀態後再試。",
  eligibilityNotEvaluated: "派工時即時檢查",
  leavePeriod: "請假時段",
  loadingSubtitle: "正在讀取請假資料…",
  unitRecords: "筆",
  detailsAction: "詳情",

  // Filters
  filterTypeAll: "假別：全部",
  filterTypeAnnual: "假別：特休",
  filterTypeSick: "假別：病假",
  filterTypePersonal: "假別：事假",
  filterTypeFuneral: "假別：喪假",
  filterTypeEmergency: "假別：緊急事假",
  searchPlaceholder: "司機姓名 / driverId",

  // Detail View
  requestContentTitle: "申請內容",
  reviewNotesPlaceholder: "輸入核准／駁回原因（選填）…",
  shiftOverlapTitle: "班次重疊預覽",
  noShiftOverlapTitle: "無重疊班次",
  reassignNotice: "將標記調離",
  backToQueue: "返回佇列",

  // Conflict View
  conflictTitle: "伺服器衝突狀態 · Server Conflict",
  reloadLatestState: "重新讀取最新狀態",

  // History View
  historyTitle: "請假審核歷史",
  noHistoryTitle: "無歷史紀錄",
  withdrawnByDriver: "—（司機自行撤回）",
  timeRangeAll: "時間區間：全部",
  timeRangeMonth: "時間區間：本月",
  timeRangeWeek: "時間區間：本週",
  decisionAll: "決策：全部",
  decisionApproved: "決策：已核准",
  decisionRejected: "決策：已駁回",
  decisionWithdrawn: "決策：已撤回",

  // Shift Impact View
  shiftReassigned: "請假調離",
  pendingReview: "待審核中",
  regularShift: "正常排班",
  ineligibleStatus: "不合格 · ineligible",
  eligibleStatus: "合格 · eligible",
  shiftSuppressionTitle: "班表連動與派單資格壓制",
  autoSyncNotice: "即時連動 · 無需人工同步",
} as const;

const LEAVE_OPS_COPY_EN: Record<keyof typeof LEAVE_OPS_COPY_ZH, string> = {
  // Page titles & headers
  pageTitle: "Leave Requests",
  emptyRequestsTitle: "No leave requests found",
  emptyRequestsSubtitle:
    "There are no pending leave records under the selected filters.",
  loadingTitle: "Loading",
  errorTitle: "Temporarily unavailable",
  loadError: "Could not load leave data. Please reload.",
  reviewError: "Review did not complete. Reload the latest state and retry.",
  eligibilityNotEvaluated: "Checked live at dispatch time",
  leavePeriod: "Leave period",
  loadingSubtitle: "Loading leave data…",
  unitRecords: "record(s)",
  detailsAction: "Details",

  // Filters
  filterTypeAll: "Type: All",
  filterTypeAnnual: "Type: Annual",
  filterTypeSick: "Type: Sick",
  filterTypePersonal: "Type: Personal",
  filterTypeFuneral: "Type: Bereavement",
  filterTypeEmergency: "Type: Emergency personal",
  searchPlaceholder: "Driver name / driverId",

  // Detail View
  requestContentTitle: "Request details",
  reviewNotesPlaceholder: "Enter approval/rejection reason (optional)…",
  shiftOverlapTitle: "Shift overlap preview",
  noShiftOverlapTitle: "No overlapping shifts",
  reassignNotice: "Will be marked for reassignment",
  backToQueue: "Back to queue",

  // Conflict View
  conflictTitle: "Server Conflict",
  reloadLatestState: "Reload latest state",

  // History View
  historyTitle: "Leave review history",
  noHistoryTitle: "No history records",
  withdrawnByDriver: "— (withdrawn by driver)",
  timeRangeAll: "Range: All",
  timeRangeMonth: "Range: This month",
  timeRangeWeek: "Range: This week",
  decisionAll: "Decision: All",
  decisionApproved: "Decision: Approved",
  decisionRejected: "Decision: Rejected",
  decisionWithdrawn: "Decision: Withdrawn",

  // Shift Impact View
  shiftReassigned: "Leave reassigned",
  pendingReview: "Pending review",
  regularShift: "Regular shift",
  ineligibleStatus: "Ineligible",
  eligibleStatus: "Eligible",
  shiftSuppressionTitle: "Shift linkage & dispatch eligibility suppression",
  autoSyncNotice: "Live-linked · No manual sync required",
};

export const LEAVE_OPS_TRANSLATIONS: Record<
  Locale,
  Record<keyof typeof LEAVE_OPS_COPY_ZH, string>
> = {
  zh: LEAVE_OPS_COPY_ZH,
  en: LEAVE_OPS_COPY_EN,
};

/**
 * Backward-compatible default locale. Existing call sites in this module
 * (page.tsx, leave-detail-view.tsx, leave-history-view.tsx,
 * leave-conflict-view.tsx, leave-shift-impact-view.tsx) call `tLeave(key)`
 * / read `LEAVE_OPS_COPY.*` without a locale argument and are not in this
 * task's write_scopes, so the default must keep producing the existing
 * Traditional-Chinese copy until those call sites are updated to pass the
 * active `locale` from `useTranslation()`.
 */
export const LEAVE_OPS_COPY = LEAVE_OPS_COPY_ZH;

export type LeaveOpsCopyKey = keyof typeof LEAVE_OPS_COPY_ZH;

export function tLeave(key: LeaveOpsCopyKey, locale: Locale = "zh"): string {
  return LEAVE_OPS_TRANSLATIONS[locale][key];
}
