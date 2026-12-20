import type { VoiceOperationReceiptView } from "@drts/contracts";
import type {
  RebookFollowupEventResult,
  RebookFollowupProgressResult,
} from "./followup-events";

type FollowupResult = RebookFollowupEventResult | RebookFollowupProgressResult;
type ReceiptMessages = Record<VoiceOperationReceiptView["state"], string>;

const cancellationMessages: ReceiptMessages = {
  accepted: "已收到取消原訂單的請求，結果待確認。",
  pending: "原訂單的取消仍在處理中。",
  succeeded: "原訂單已取消。",
  rejected: "取消原訂單的請求被拒絕。",
  failed: "原訂單取消失敗。",
  unknown: "原訂單的取消結果待確認。",
};

const creationMessages: ReceiptMessages = {
  accepted: "已收到建立新訂單的請求，結果待確認。",
  pending: "新訂單仍在建立中。",
  succeeded: "新訂單已建立。",
  rejected: "建立新訂單的請求被拒絕。",
  failed: "新訂單建立失敗。",
  unknown: "新訂單的建立結果待確認。",
};

function followupMessage(result: FollowupResult): string {
  // Readback can see a change in the receipts before its event is persisted.
  switch (result.kind) {
    case "pending":
      return result.pendingEvent
        ? "已登記後續追蹤。"
        : "是否已登記後續追蹤仍待確認。";
    case "resolved":
      return result.resolvedEvent
        ? "後續追蹤已完成。"
        : "已有追蹤紀錄，是否完成追蹤仍待確認。";
    case "not_needed":
      return "無需後續追蹤。";
    case "undetermined":
      return "後續追蹤狀態待確認。";
  }
}

/**
 * VOICE-W7-REBOOK-FOLLOWUP-20261212: call after the independent
 * syncRebookFollowupEvents transaction commits, or on readRebookFollowupProgress.
 * Only render receipts retained by the policy, even for undetermined results.
 * Neither a consumed proposal nor an application event proves case intake.
 */
export function buildRebookFollowupResponse(result: FollowupResult) {
  const cancellation =
    cancellationMessages[result.cancellation?.state ?? "unknown"];
  const creation = creationMessages[result.creation?.state ?? "unknown"];
  const followup = followupMessage(result);
  return {
    cancellation,
    creation,
    followup,
    message: cancellation + creation + followup,
  };
}
