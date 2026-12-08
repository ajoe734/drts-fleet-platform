import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildCanvasTheme } from "../../../packages/ui-web/src/canvas-tokens";
import { describe, expect, it } from "vitest";

import {
  acceptAssistOffer,
  applyAssistDraft,
  assistFieldStatus,
  collectSubmittedCaseIds,
  collectSubmittedOrderIds,
  editAssistField,
  emptyAssistForm,
  isMediaHandoffConfirmed,
  isReceiptConfirmedSuccess,
  resolveHandoffCallbackConflict,
  summarizeDraftTasks,
  type AssistDraftView,
  type AssistFieldView,
  type AuthoritativeReceiptView,
} from "../../../apps/ops-console-web/app/callcenter/ai-assist";
import {
  AiAssistPanel,
  HandoffQueueList,
} from "../../../apps/ops-console-web/app/callcenter/ai-assist-panel";
import { aiAssistCopy } from "../../../apps/ops-console-web/app/callcenter/translations";
import {
  canDispatchCallbackAction,
  newVoiceCallbackIntent,
  readVoiceCallbackIntent,
} from "../../../apps/ops-console-web/app/callcenter/voice-callbacks/intent";
import { voiceCallbackCopy } from "../../../apps/ops-console-web/app/callcenter/voice-callbacks/translations";

function makeField(
  value: string,
  status: AssistFieldView["status"] = "filled",
): AssistFieldView {
  return {
    value,
    rawText: value,
    confidence: status === "filled" ? 0.92 : 0.45,
    status,
    candidates: [],
    origin: "voice_dialogue",
  };
}

function makeDraft(overrides: Partial<AssistDraftView> = {}): AssistDraftView {
  return {
    callId: "call-vcs-ui-1",
    source: "agent_assist",
    handoffId: null,
    fields: {
      pickup: makeField("台北車站東三門"),
      dropoff: makeField("松山機場第一航廈"),
      passengerName: makeField("林小姐"),
      passengerPhone: makeField("0912345678"),
    },
    transcript: [],
    draftVersion: 1,
    extractor: "voice_dialogue",
    submittedOrderId: null,
    ...overrides,
  };
}

describe("VCS-UI-001 callcenter multi-task, receipt, queue, and callback UI", () => {
  const theme = buildCanvasTheme({ surface: "ops", dark: false });

  it("projects and renders multiple tasks, orders, and cases/refunds for a single call (VA-L04, VA-L05)", () => {
    const draft = makeDraft({
      submittedOrderId: "ORD-1001",
      submittedOrderIds: ["ORD-1001", "ORD-1002"],
      submittedCaseIds: ["CASE-2001"],
      tasks: [
        {
          taskRef: "task-book-1",
          kind: "order_create",
          status: "completed",
          focused: false,
          resourceRef: "ORD-1001",
        },
        {
          taskRef: "task-refund-2",
          kind: "refund_request",
          status: "paused",
          focused: false,
          resourceRef: "REF-3001",
        },
        {
          taskRef: "task-book-3",
          kind: "order_create",
          status: "in_progress",
          focused: true,
          resourceRef: "ORD-1002",
        },
      ],
      authoritativeReceipts: [
        {
          operationRef: "op-1",
          taskRef: "task-book-1",
          effect: "order_create",
          status: "succeeded",
          resourceType: "order",
          resourceRef: "ORD-1001",
        },
        {
          operationRef: "op-2",
          taskRef: "task-book-3",
          effect: "order_create",
          status: "succeeded",
          resourceType: "order",
          resourceRef: "ORD-1003",
        },
        {
          operationRef: "op-3",
          taskRef: "task-refund-2",
          effect: "refund_request",
          status: "succeeded",
          resourceType: "refund",
          resourceRef: "REF-3001",
        },
      ],
    });

    expect(collectSubmittedOrderIds(draft)).toEqual([
      "ORD-1001",
      "ORD-1002",
      "ORD-1003",
    ]);
    expect(collectSubmittedCaseIds(draft)).toEqual(["CASE-2001", "REF-3001"]);
    expect(summarizeDraftTasks(draft)).toHaveLength(3);

    const applied = applyAssistDraft(emptyAssistForm(draft.callId), draft);
    const html = renderToStaticMarkup(
      createElement(AiAssistPanel, {
        theme,
        locale: "zh",
        draft,
        loadState: "ready",
        form: applied.state,
        addressStatus: { pickup: "applied", dropoff: "applied" },
        blocking: [],
        onEdit: () => undefined,
        onConfirm: () => undefined,
        onAcceptOffer: () => undefined,
      }),
    );

    expect(html).toContain("data-callcenter-tasks");
    expect(html).toContain("data-callcenter-task-ref=\"task-book-1\"");
    expect(html).toContain("data-callcenter-task-ref=\"task-refund-2\"");
    expect(html).toContain("data-callcenter-task-ref=\"task-book-3\"");
    expect(html).toContain(aiAssistCopy.zh.taskFocused);
    expect(html).toContain(aiAssistCopy.zh.taskPaused);
    expect(html).toContain("data-callcenter-linked-orders");
    expect(html).toContain("ORD-1001");
    expect(html).toContain("ORD-1002");
    expect(html).toContain("ORD-1003");
    expect(html).toContain("data-callcenter-linked-cases");
    expect(html).toContain("CASE-2001");
    expect(html).toContain("REF-3001");
    expect(html).toContain("data-callcenter-authoritative-receipts");
  });

  it("preserves human edits and treats unreceipted model drafts as non-authoritative (VA-R08)", () => {
    const pendingReceipts: AuthoritativeReceiptView[] = [
      {
        operationRef: "op-pending",
        taskRef: "task-order-pending",
        effect: "order_create",
        status: "pending",
        resourceType: "order",
        resourceRef: "ORD-UNCONFIRMED",
      },
    ];
    const initialDraft = makeDraft({
      draftVersion: 1,
      fields: {
        pickup: makeField("台北車站北一門"),
        dropoff: makeField("南港展覽館"),
      },
      authoritativeReceipts: pendingReceipts,
    });

    const first = applyAssistDraft(
      emptyAssistForm(initialDraft.callId),
      initialDraft,
    );
    const edited = editAssistField(first.state, "pickup", "台北車站西三門");
    const newerDraft = makeDraft({
      draftVersion: 2,
      fields: {
        pickup: makeField("台北車站東一門"),
        dropoff: makeField("南港軟體園區"),
      },
      authoritativeReceipts: pendingReceipts,
    });
    const merged = applyAssistDraft(edited, newerDraft);

    expect(merged.state.values.pickup).toBe("台北車站西三門");
    expect(merged.state.offers.pickup).toBe("台北車站東一門");
    expect(merged.state.values.dropoff).toBe("南港軟體園區");
    expect(assistFieldStatus(merged.state, newerDraft, "pickup")).toBe(
      "agent_edited",
    );

    const accepted = acceptAssistOffer(merged.state, "pickup");
    expect(accepted.values.pickup).toBe("台北車站東一門");

    const [firstReceipt] = pendingReceipts;
    expect(firstReceipt).toBeDefined();
    if (!firstReceipt) {
      throw new Error("Expected pending receipt fixture");
    }
    expect(isReceiptConfirmedSuccess(firstReceipt)).toBe(false);
    expect(collectSubmittedOrderIds(initialDraft)).toEqual([]);
    expect(collectSubmittedCaseIds(initialDraft)).toEqual([]);
  });

  it("renders conversationMode badge once and gates connected media confirmation on handoffMediaAcked (VA-H04, VA-H07, VA-H08, VA-H09)", () => {
    expect(isMediaHandoffConfirmed("connected", false)).toBe(false);
    expect(isMediaHandoffConfirmed("connected", undefined)).toBe(false);
    expect(isMediaHandoffConfirmed("handoff_wait", true)).toBe(false);
    expect(isMediaHandoffConfirmed("connected", true)).toBe(true);

    const unackedDraft = makeDraft({
      source: "voice_handoff",
      handoffId: "ho-1",
      conversationMode: "connected",
      handoffMediaAcked: false,
    });
    const applied = applyAssistDraft(
      emptyAssistForm(unackedDraft.callId),
      unackedDraft,
    );

    const unackedHtml = renderToStaticMarkup(
      createElement(AiAssistPanel, {
        theme,
        locale: "en",
        draft: unackedDraft,
        loadState: "ready",
        form: applied.state,
        addressStatus: { pickup: "idle", dropoff: "idle" },
        blocking: [],
        onEdit: () => undefined,
        onConfirm: () => undefined,
        onAcceptOffer: () => undefined,
      }),
    );

    const modeOccurrences = unackedHtml.match(/connected \(/g) ?? [];
    expect(modeOccurrences).toHaveLength(1);
    expect(unackedHtml).toContain(aiAssistCopy.en.mediaUnacked);
    expect(unackedHtml).not.toContain(aiAssistCopy.en.mediaAcked);

    const ackedDraft = makeDraft({
      ...unackedDraft,
      handoffMediaAcked: true,
    });
    const ackedHtml = renderToStaticMarkup(
      createElement(AiAssistPanel, {
        theme,
        locale: "en",
        draft: ackedDraft,
        loadState: "ready",
        form: applied.state,
        addressStatus: { pickup: "idle", dropoff: "idle" },
        blocking: [],
        onEdit: () => undefined,
        onConfirm: () => undefined,
        onAcceptOffer: () => undefined,
      }),
    );

    expect(ackedHtml.match(/connected \(/g) ?? []).toHaveLength(1);
    expect(ackedHtml).toContain(aiAssistCopy.en.mediaAcked);

    const queueHtml = renderToStaticMarkup(
      createElement(HandoffQueueList, {
        theme,
        locale: "en",
        selectedCallId: unackedDraft.callId,
        onOpen: () => undefined,
        items: [
          {
            handoffId: "ho-1",
            callId: "call-1",
            priority: "urgent",
            reason: "customer_requested",
            status: "connected",
            mediaAcked: false,
            assignedAgentId: "agent-1",
            enqueuedAt: new Date(Date.now() - 120_000).toISOString(),
          },
          {
            handoffId: "ho-2",
            callId: "call-2",
            priority: "emergency",
            reason: "urgent_safety",
            status: "connected",
            mediaAcked: true,
            assignedAgentId: "agent-2",
            enqueuedAt: new Date(Date.now() - 60_000).toISOString(),
          },
        ],
      }),
    );

    expect(queueHtml).toContain(aiAssistCopy.en.mediaUnacked);
    expect(queueHtml).toContain(aiAssistCopy.en.mediaAcked);
  });

  it("enforces mutual exclusion between live handoff and callback actions (VA-H10, VA-H11)", () => {
    const conflictDraft = makeDraft({
      source: "voice_handoff",
      handoffId: "ho-conflict",
      conversationMode: "handoff_wait",
      callbackState: {
        callbackId: "cb-99",
        status: "scheduled",
        reason: "customer_requested",
      },
    });
    const resolution = resolveHandoffCallbackConflict(conflictDraft);
    expect(resolution).toEqual({
      liveHandoffActive: true,
      callbackActive: true,
      mutuallyExclusiveConflict: true,
      activeChannel: "conflict",
    });

    const callbackOnlyDraft = makeDraft({
      conversationMode: "closed",
      callbackState: {
        callbackId: "cb-100",
        status: "claimed",
      },
    });
    expect(resolveHandoffCallbackConflict(callbackOnlyDraft)).toEqual({
      liveHandoffActive: false,
      callbackActive: true,
      mutuallyExclusiveConflict: false,
      activeChannel: "callback",
    });

    const appliedConflict = applyAssistDraft(
      emptyAssistForm(conflictDraft.callId),
      conflictDraft,
    );
    const conflictHtml = renderToStaticMarkup(
      createElement(AiAssistPanel, {
        theme,
        locale: "zh",
        draft: conflictDraft,
        loadState: "ready",
        form: appliedConflict.state,
        addressStatus: { pickup: "idle", dropoff: "idle" },
        blocking: [],
        onEdit: () => undefined,
        onConfirm: () => undefined,
        onAcceptOffer: () => undefined,
      }),
    );
    expect(conflictHtml).toContain("data-callcenter-handoff-callback-conflict");
    expect(conflictHtml).toContain(
      aiAssistCopy.zh.handoffCallbackConflictTitle,
    );

    const appliedCallbackOnly = applyAssistDraft(
      emptyAssistForm(callbackOnlyDraft.callId),
      callbackOnlyDraft,
    );
    const callbackOnlyHtml = renderToStaticMarkup(
      createElement(AiAssistPanel, {
        theme,
        locale: "zh",
        draft: callbackOnlyDraft,
        loadState: "ready",
        form: appliedCallbackOnly.state,
        addressStatus: { pickup: "idle", dropoff: "idle" },
        blocking: [],
        onEdit: () => undefined,
        onConfirm: () => undefined,
        onAcceptOffer: () => undefined,
      }),
    );
    expect(callbackOnlyHtml).toContain(
      'data-callcenter-callback-status="active"',
    );
    expect(callbackOnlyHtml).toContain(aiAssistCopy.zh.callbackActive);

    expect(canDispatchCallbackAction(true, "claim")).toBe(false);
    expect(canDispatchCallbackAction(true, "attempt")).toBe(false);
    expect(canDispatchCallbackAction(true, "complete")).toBe(false);
    expect(canDispatchCallbackAction(true, "transfer")).toBe(false);
    expect(canDispatchCallbackAction(true, "cancel")).toBe(true);
    expect(canDispatchCallbackAction(false, "claim")).toBe(true);
    expect(voiceCallbackCopy.zh.liveHandoffBlocksCallback.length).toBeGreaterThan(
      0,
    );
    expect(voiceCallbackCopy.en.liveHandoffBlocksCallback.length).toBeGreaterThan(
      0,
    );

    const intent = newVoiceCallbackIntent("task-cb-1", "cancel", {
      expectedVersion: 2,
      reason: "switched to live handoff",
    });
    const parsed = readVoiceCallbackIntent(JSON.stringify(intent));
    expect(parsed).toEqual(intent);
    expect(readVoiceCallbackIntent("{bad json")).toBeNull();
  });
});
