/**
 * Copy and translations dictionary for Ops Console leave review workspace.
 * Kept in translations.ts to comply with repository i18n-guard and modular architecture.
 */

import type { Locale } from "@/lib/translations";

const LEAVE_OPS_COPY_ZH = {
  historyTab: "歷史紀錄",
  shiftImpactTab: "班表連動",
  driver: "司機",
  request: "申請單",
  type: "假別",
  periodTaipei: "時段（UTC+8）",
  reason: "事由",
  affectedShifts: "班次連動",
  submittedAt: "提交時間（UTC+8）",
  actions: "操作",
  approve: "核准",
  reject: "駁回",
  processing: "處理中…",
  submitted: "提交於",
  pageSubtitle:
    "N01 / C052 · driver:write + dispatch:write · tenant boundary 內司機假單",
  notesHint:
    "選填，核准／駁回皆可填寫；會寫入 ReviewDriverLeaveCommand.reviewNotes（契約未強制駁回必填）",
  reviewNotes: "審核備註 · reviewNotes",
  overlapHint: "核准後才會寫入 DriverLeaveRecord.impactedShiftIds",
  noOverlapBody: "此區間目前無重疊班次。",
  dispatchSuppression:
    "核准後同步壓制該司機此區間之派單資格（driver_matching_suppressions），司機端自動下線。",
  historySubtitle:
    "已決定 / 已終態假單稽核紀錄 — approved / rejected / withdrawn",
  emptyHistoryBody: "此篩選條件下沒有歷史紀錄。",
  result: "結果",
  reviewer: "審核人",
  reviewedAt: "審核時間（UTC+8）",
  notes: "備註",
  shiftId: "班次 ID",
  reassignment: "調離標記",
  dispatchEligibility: "派單資格",
  autoSyncBody:
    "核准請假起始時間到達時，調度核心自動於 driver_matching_suppressions 建立紀錄（reason: DRIVER_ON_LEAVE），已上線司機立即被排除於候選名單並下線；毋須主管手動下架班表。",
  conflictSubtitle: "決策動作被拒絕，無 override；需重新讀取最新資料後再處理",
  conflictInstructions:
    "無 override / force-approve 控制項；衝突必須依最新伺服器狀態重新決策。",
  invalidStateTitle: "此假單已被其他主管處理",
  invalidStateBody: "審核期間假單狀態已變更。請重新讀取最新決策。",
  overlapTitle: "司機於此區間已有生效假單",
  overlapBody: "該司機已有待審核或已核准的假單與此時段重疊。",
  pending: "待審核",
  approved: "已核准",
  rejected: "已駁回",
  withdrawn: "已撤回",
  annual: "特休",
  sick: "病假",
  personal: "事假",
  bereavement: "喪假",
  emergency: "緊急事假",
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
  historyTab: "History",
  shiftImpactTab: "Shift impact",
  driver: "Driver",
  request: "Request",
  type: "Leave type",
  periodTaipei: "Period (UTC+8)",
  reason: "Reason",
  affectedShifts: "Affected shifts",
  submittedAt: "Submitted (UTC+8)",
  actions: "Actions",
  approve: "Approve",
  reject: "Reject",
  processing: "Processing…",
  submitted: "Submitted",
  pageSubtitle:
    "N01 / C052 · driver:write + dispatch:write · Driver leave within this tenant",
  notesHint:
    "Optional for approval or rejection. Saved with the review decision.",
  reviewNotes: "Review notes",
  overlapHint: "Affected shifts are recorded when the request is approved.",
  noOverlapBody: "No shifts overlap this period.",
  dispatchSuppression:
    "Approval suspends dispatch eligibility during leave and takes the driver offline.",
  historySubtitle: "Audit trail of approved, rejected and withdrawn requests",
  emptyHistoryBody: "No history matches the selected filters.",
  result: "Outcome",
  reviewer: "Reviewer",
  reviewedAt: "Reviewed (UTC+8)",
  notes: "Notes",
  shiftId: "Shift ID",
  reassignment: "Reassignment",
  dispatchEligibility: "Dispatch eligibility",
  autoSyncBody:
    "At the start of approved leave, dispatch automatically removes the driver from matching and takes them offline.",
  conflictSubtitle:
    "The server rejected this decision. Reload the request before continuing.",
  conflictInstructions:
    "Review the latest server state before making another decision.",
  invalidStateTitle: "Another supervisor processed this request",
  invalidStateBody:
    "The request changed while you were reviewing it. Reload to see the latest decision.",
  overlapTitle: "The driver already has leave in this period",
  overlapBody:
    "Another pending or approved request for this driver overlaps this period.",
  pending: "Pending",
  approved: "Approved",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
  annual: "Annual leave",
  sick: "Sick leave",
  personal: "Personal leave",
  bereavement: "Bereavement leave",
  emergency: "Emergency leave",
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

export const LEAVE_OPS_COPY = LEAVE_OPS_COPY_ZH;

export type LeaveOpsCopyKey = keyof typeof LEAVE_OPS_COPY_ZH;

export function tLeave(key: LeaveOpsCopyKey, locale: Locale = "zh"): string {
  return LEAVE_OPS_TRANSLATIONS[locale][key];
}
