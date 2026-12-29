import type { CallSessionRecord } from "@drts/contracts";

import type { CallcenterAssistDraft } from "../callcenter-assist/assist-fields";
import type { VoiceBookingRepository } from "../voice-booking/voice-booking.repository";

const VALID_CALL_SESSION_CONVERSATION_MODES = new Set<
  NonNullable<CallSessionRecord["conversationMode"]>
>(["active", "handoff_wait", "connecting", "human", "closing", "closed"]);

export interface VoiceCallResourcesProjection {
  voiceSessionId: string;
  conversationMode?: CallSessionRecord["conversationMode"];
  linkedOrderIds: string[];
  linkedCaseNos: string[];
  voiceTaskReceipts: Array<
    NonNullable<CallSessionRecord["voiceTaskReceipts"]>[number] & {
      receiptVersion?: number;
    }
  >;
}

/** Deduplicate non-empty trimmed strings while preserving first-seen order. */
export function mergeUniqueStrings(
  values: ReadonlyArray<string | null | undefined>,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/** Map voice-session conversation modes onto the ops-console assist union. */
export function mapVoiceConversationModeToAssist(
  mode?: string | null,
): CallcenterAssistDraft["conversationMode"] | undefined {
  switch (mode) {
    case "active":
      return "assistant";
    case "handoff_wait":
      return "handoff_wait";
    case "connecting":
      return "connecting";
    case "human":
      return "connected";
    case "closing":
    case "closed":
      return "closed";
    default:
      return undefined;
  }
}

function normalizeCallSessionConversationMode(
  mode?: string | null,
): CallSessionRecord["conversationMode"] | undefined {
  if (
    mode &&
    VALID_CALL_SESSION_CONVERSATION_MODES.has(
      mode as NonNullable<CallSessionRecord["conversationMode"]>,
    )
  ) {
    return mode as NonNullable<CallSessionRecord["conversationMode"]>;
  }
  return undefined;
}

/**
 * Load all authoritative voice-session resources (multi-order/case links,
 * operation receipts, and conversation mode) for a given `callId`.
 */
export async function loadVoiceCallResources(
  repository: VoiceBookingRepository | undefined,
  callId: string,
): Promise<VoiceCallResourcesProjection | null> {
  if (!repository?.isEnabled()) {
    return null;
  }

  const voiceSession = await repository.findSessionByCallId(callId);
  if (!voiceSession) {
    return null;
  }

  const [resourceLinks, intents] = await Promise.all([
    typeof repository.listCallResourceLinks === "function"
      ? repository.listCallResourceLinks(voiceSession.voiceSessionId)
      : Promise.resolve([]),
    typeof repository.listSessionIntents === "function"
      ? repository.listSessionIntents(voiceSession.voiceSessionId)
      : Promise.resolve([]),
  ]);

  const rawReceipts: VoiceCallResourcesProjection["voiceTaskReceipts"] = [];
  const seenOperationRefs = new Set<string>();
  for (const intent of intents) {
    if (!intent.operationRef || seenOperationRefs.has(intent.operationRef)) {
      continue;
    }
    const receipt =
      typeof repository.findOperationReceiptByExecutionRef === "function"
        ? await repository.findOperationReceiptByExecutionRef(
            voiceSession.voiceSessionId,
            intent.operationRef,
          )
        : null;
    if (!receipt) {
      continue;
    }
    seenOperationRefs.add(receipt.operationRef);
    rawReceipts.push({
      taskRef: receipt.taskRef,
      operationRef: receipt.operationRef,
      ...(Number.isSafeInteger(receipt.receiptVersion) &&
      receipt.receiptVersion > 0
        ? { receiptVersion: receipt.receiptVersion }
        : {}),
      effect: receipt.effect,
      status: receipt.state === "unknown" ? "pending" : receipt.state,
      resourceType: receipt.resourceType,
      resourceRef: receipt.resourceRef,
    });
  }

  const orderRefsFromLinks = resourceLinks
    .filter((link) => link.resourceType === "order")
    .map((link) => link.resourceRef);
  const orderRefsFromIntents = intents.map((intent) => intent.boundOrderId);
  const orderRefsFromReceipts = rawReceipts
    .filter(
      (receipt) =>
        receipt.status === "succeeded" && receipt.resourceType === "order",
    )
    .map((receipt) => receipt.resourceRef);

  const caseRefsFromLinks = resourceLinks
    .filter((link) => link.resourceType === "customer_case")
    .map((link) => link.resourceRef);
  const caseRefsFromReceipts = rawReceipts
    .filter(
      (receipt) =>
        receipt.status === "succeeded" &&
        receipt.resourceType === "customer_case",
    )
    .map((receipt) => receipt.resourceRef);

  const conversationMode = normalizeCallSessionConversationMode(
    voiceSession.conversationMode,
  );

  return {
    voiceSessionId: voiceSession.voiceSessionId,
    ...(conversationMode ? { conversationMode } : {}),
    linkedOrderIds: mergeUniqueStrings([
      ...orderRefsFromLinks,
      ...orderRefsFromIntents,
      ...orderRefsFromReceipts,
    ]),
    linkedCaseNos: mergeUniqueStrings([
      ...caseRefsFromLinks,
      ...caseRefsFromReceipts,
    ]),
    voiceTaskReceipts: rawReceipts,
  };
}
