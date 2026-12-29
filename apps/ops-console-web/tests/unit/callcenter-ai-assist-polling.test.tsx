// @vitest-environment jsdom
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCanvasTheme, candidateToAddressPayload } from "@drts/ui-web";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";
import type {
  AssistDraftView,
  AssistFieldView,
  AuthoritativeReceiptView,
} from "../../app/callcenter/ai-assist";
import { AiAssistPanel } from "../../app/callcenter/ai-assist-panel";

// The root Vitest aliases point @ to another app and shadow ui-web/client.
const get = vi.fn();
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const load = createUiModuleLoader(root, {
  react: React,
  "@drts/ui-web/client": { candidateToAddressPayload },
  "@/lib/api-client": { getOpsClient: () => ({ get }) },
});
const { ASSIST_POLL_INTERVAL_MS, useCallcenterAiAssist } = load<
  typeof import("../../app/callcenter/use-ai-assist")
>(resolve(root, "app/callcenter/use-ai-assist.ts"));

const polls: Array<{
  path: string;
  resolve: (value: { draft: AssistDraftView | null }) => void;
  reject: (error: Error) => void;
}> = [];
const theme = buildCanvasTheme({ surface: "ops", dark: false });
const applyPassenger = vi.fn();
const assistRef = React.createRef<ReturnType<typeof useCallcenterAiAssist>>();

function Harness({
  callId = "a",
  open = true,
}: {
  callId?: string;
  open?: boolean;
}) {
  const assist = useCallcenterAiAssist({
    callId,
    callOpen: open,
    actorId: "operator",
    locale: "zh",
    provider: { search: vi.fn() },
    onApplyPassenger: applyPassenger,
    onApplyAddress: vi.fn(),
  });
  React.useImperativeHandle(assistRef, () => assist);
  return (
    <AiAssistPanel
      theme={theme}
      locale="zh"
      draft={assist.draft}
      loadState={assist.loadState}
      form={assist.form}
      addressStatus={assist.addressStatus}
      blocking={assist.blocking}
      onEdit={assist.edit}
      onConfirm={assist.confirm}
      onAcceptOffer={assist.acceptOffer}
    />
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  polls.length = 0;
  applyPassenger.mockClear();
  get.mockImplementation((path: string) =>
    path.endsWith("/assist")
      ? new Promise<{ draft: AssistDraftView | null }>((resolve, reject) =>
          polls.push({ path, resolve, reject }),
        )
      : Promise.resolve({ items: [] }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function receipt(
  status: string,
  receiptVersion?: number,
  operationRef = "op",
): AuthoritativeReceiptView {
  return {
    operationRef,
    taskRef: "task",
    effect: "create_booking",
    status,
    ...(receiptVersion === undefined ? {} : { receiptVersion }),
    resourceRef: status === "succeeded" ? "order-" + operationRef : null,
  };
}

function draft(
  draftVersion: number,
  ...receipts: AuthoritativeReceiptView[]
): AssistDraftView {
  const field: AssistFieldView = {
    value: "synthetic-" + draftVersion,
    rawText: null,
    confidence: 0.95,
    status: "filled",
    candidates: [],
    origin: "voice_dialogue",
  };
  return {
    callId: "a",
    source: "voice_handoff",
    handoffId: "handoff",
    draftVersion,
    fields: { passengerName: field, notes: field },
    submittedOrderId: null,
    transcript: [],
    extractor: "voice_dialogue",
    authoritativeReceipts: receipts,
  };
}

async function nextPoll() {
  const n = polls.length;
  await act(async () => {
    vi.advanceTimersByTime(ASSIST_POLL_INTERVAL_MS);
  });
  expect(polls).toHaveLength(n + 1);
}

async function deliver(index: number, draft: AssistDraftView | null) {
  await act(async () => {
    polls[index]!.resolve({ draft });
  });
}

function expectSuccess(version: number, receiptVersion?: number) {
  expect(assistRef.current?.form.draftVersion).toBe(version);
  expect(
    document
      .querySelector("[data-draft-version]")
      ?.getAttribute("data-draft-version"),
  ).toBe(String(version));
  expect(assistRef.current?.draft?.authoritativeReceipts).toStrictEqual([
    receipt("succeeded", receiptVersion),
  ]);
  expect(
    document.querySelector("[data-callcenter-authoritative-receipts]")
      ?.textContent,
  ).toContain("succeeded");
  expect(
    document.querySelector("[data-callcenter-linked-orders]")?.textContent,
  ).toContain("order-op");
}

it.each([1, 2])(
  "keeps v2, the final receipt and agent edits after a late v%i poll",
  async (version) => {
    render(<Harness />);
    await deliver(0, draft(1, receipt("pending")));
    await nextPoll();
    const notes = screen.getByRole("textbox", {
      name: "其他備註",
    }) as HTMLInputElement;
    fireEvent.change(notes, { target: { value: "manual note" } });
    act(() => assistRef.current!.edit("passengerName", "manual name"));
    await nextPoll();
    await deliver(2, draft(2, receipt("succeeded")));
    expectSuccess(2);
    await deliver(1, draft(version, receipt("pending")));
    expectSuccess(2);
    expect(notes.value).toBe("manual note");
    expect(screen.getByText("manual name")).toBeTruthy();
    expect(applyPassenger).toHaveBeenCalledTimes(1);
  },
);

it("accepts a final receipt without a new draft version", async () => {
  render(<Harness />);
  await deliver(0, draft(2, receipt("pending")));
  expect(document.querySelector("[data-callcenter-linked-orders]")).toBeNull();
  await nextPoll();
  await deliver(1, draft(2, receipt("succeeded")));
  expectSuccess(2);
  await nextPoll();
  await deliver(2, draft(2, receipt("succeeded", 7)));
  expectSuccess(2, 7);
});

it("advances to a higher draft version from an earlier poll", async () => {
  render(<Harness />);
  await nextPoll();
  await deliver(1, draft(1, receipt("pending")));
  await deliver(0, draft(2, receipt("succeeded")));
  expectSuccess(2);
  expect(applyPassenger).toHaveBeenLastCalledWith(
    "passengerName",
    "synthetic-2",
  );
});

it("starts the next call at v1 even with a reused operation ref and ignores the old call", async () => {
  const view = render(<Harness />);
  await deliver(0, draft(2, receipt("succeeded", 7)));
  await nextPoll();
  view.rerender(<Harness callId="b" />);
  expect(polls[2]?.path).toBe("/api/callcenter/sessions/b/assist");
  await deliver(2, { ...draft(1, receipt("pending", 1)), callId: "b" });
  await deliver(1, draft(3, receipt("succeeded", 8)));
  expect(assistRef.current?.draft?.callId).toBe("b");
  expect(assistRef.current?.form.draftVersion).toBe(1);
  expect(document.querySelector("[data-callcenter-linked-orders]")).toBeNull();
  expect(
    screen.getByText("create_booking: pending", {
      selector: "[data-callcenter-authoritative-receipts] *",
    }),
  ).toBeTruthy();
});

it.each([
  ["pending", 4, 5, true],
  ["pending", 1, 1, true],
  ["accepted", 1, 1, true],
  ["pending", 2, 3, true],
  ["pending", 2, 1, false],
  ["pending", undefined, undefined, false],
] as const)(
  "keeps the connected snapshot after %s v%s when an earlier GET returns success v%s (advance: %s)",
  async (status, before, after, advance) => {
    render(<Harness />);
    await nextPoll();
    const initial = receipt(status, before);
    await deliver(1, {
      ...draft(2, initial),
      conversationMode: "connected",
    });
    expect(
      document.querySelector("[data-callcenter-linked-orders]"),
    ).toBeNull();
    await deliver(0, {
      ...draft(2, receipt("succeeded", after)),
      conversationMode: "assistant",
    });
    expect(assistRef.current?.draft?.conversationMode).toBe("connected");
    expect(screen.getByText(/^connected\b/)).toBeTruthy();
    if (advance) {
      expectSuccess(2, after);
    } else {
      expect(assistRef.current?.draft?.authoritativeReceipts).toStrictEqual([
        initial,
      ]);
      expect(
        document.querySelector("[data-callcenter-authoritative-receipts]")
          ?.textContent,
      ).toContain("create_booking: pending");
      expect(
        document.querySelector("[data-callcenter-linked-orders]"),
      ).toBeNull();
    }
  },
);

it.each([
  [undefined, undefined],
  [undefined, 1],
  [7, undefined],
  [7, 6],
  [7, 7],
  [7, 8],
] as const)(
  "does not undo a final receipt (v%s) on a later same-draft pending snapshot (v%s)",
  async (finalVersion, staleVersion) => {
    render(<Harness />);
    await deliver(0, draft(2, receipt("succeeded", finalVersion)));
    await nextPoll();
    await deliver(1, {
      ...draft(2, receipt("pending", staleVersion)),
      conversationMode: "connected",
    });
    expectSuccess(2, finalVersion);
    expect(assistRef.current?.draft?.conversationMode).toBe("connected");
  },
);

it("compares receipt versions within each operation independently of draft version and array order", async () => {
  render(<Harness />);
  const first = receipt("succeeded", 7);
  const other = receipt("pending", 1, "other");
  await deliver(0, draft(2, first));
  await nextPoll();
  await deliver(1, draft(3, other, receipt("rejected", 6)));
  expect(assistRef.current?.draft?.authoritativeReceipts).toStrictEqual([
    other,
    first,
  ]);
  expect(assistRef.current?.form.draftVersion).toBe(3);
  expect(screen.getByText("synthetic-3")).toBeTruthy();
  await nextPoll();
  const completed = receipt("succeeded", 1, "other");
  await deliver(2, draft(3, completed, receipt("succeeded", 8)));
  expect(assistRef.current?.draft?.authoritativeReceipts).toStrictEqual([
    completed,
    receipt("succeeded", 8),
  ]);
  expect(
    document.querySelector("[data-callcenter-linked-orders]")?.textContent,
  ).toContain("order-other");
});

it("rejects an older receipt even if it claims success and accepts a later final result", async () => {
  render(<Harness />);
  await deliver(0, draft(2, receipt("pending", 5)));
  await nextPoll();
  await deliver(1, draft(2, receipt("succeeded", 4)));
  expect(document.querySelector("[data-callcenter-linked-orders]")).toBeNull();
  await nextPoll();
  await deliver(2, draft(2, receipt("succeeded", 6)));
  expectSuccess(2, 6);
});

it("keeps a final receipt through an empty read without assigning it to a different operation", async () => {
  render(<Harness />);
  await deliver(0, draft(2, receipt("succeeded", 7)));
  await nextPoll();
  await deliver(1, draft(2));
  expectSuccess(2, 7);
  await nextPoll();
  const other = receipt("pending", 1, "other");
  await deliver(2, draft(2, other));
  expect(assistRef.current?.draft?.authoritativeReceipts).toStrictEqual([
    other,
  ]);
  expect(document.querySelector("[data-callcenter-linked-orders]")).toBeNull();
  await nextPoll();
  await deliver(3, draft(2, receipt("pending", 6)));
  expectSuccess(2, 7);
});

it("keeps a rejected receipt when a later poll contains an old accepted state", async () => {
  render(<Harness />);
  const rejected = receipt("rejected", 3);
  await deliver(0, draft(2, rejected));
  await nextPoll();
  await deliver(1, draft(2, receipt("accepted")));
  expect(assistRef.current?.draft?.authoritativeReceipts).toStrictEqual([
    rejected,
  ]);
  expect(document.querySelector("[data-callcenter-linked-orders]")).toBeNull();
});

it("keeps the selected call's draft and receipt across close and reopen, cancelling outstanding polls", async () => {
  const view = render(<Harness />);
  await deliver(0, draft(2, receipt("succeeded", 7)));
  await nextPoll();
  view.rerender(<Harness open={false} />);
  await deliver(1, draft(3, receipt("succeeded", 8)));
  await deliver(2, draft(1, receipt("pending")));
  expectSuccess(2, 7);
  await act(async () => {
    vi.advanceTimersByTime(ASSIST_POLL_INTERVAL_MS);
  });
  expect(polls).toHaveLength(3);
  view.rerender(<Harness />);
  await deliver(3, draft(2, receipt("pending", 7)));
  expectSuccess(2, 7);
  expect(applyPassenger).toHaveBeenCalledTimes(1);
});

it("ignores late errors but displays a current error and recovers on the next successful GET", async () => {
  render(<Harness />);
  await nextPoll();
  await deliver(1, null);
  await act(async () => {
    polls[0]!.reject(new Error("late"));
  });
  expect(assistRef.current?.loadState).toBe("ready");
  await nextPoll();
  await act(async () => {
    polls[2]!.reject(new Error("current"));
  });
  expect(screen.getByText(/AI 填單資料暫時讀不到/)).toBeTruthy();
  await nextPoll();
  await deliver(3, draft(2, receipt("succeeded", 7)));
  expect(assistRef.current?.loadState).toBe("ready");
  expectSuccess(2, 7);
});

it("does not update the order form or keep polling after unmount", async () => {
  const view = render(<Harness />);
  view.unmount();
  await deliver(0, draft(1, receipt("succeeded")));
  await act(async () => {
    vi.advanceTimersByTime(ASSIST_POLL_INTERVAL_MS);
  });
  expect(polls).toHaveLength(1);
  expect(applyPassenger).not.toHaveBeenCalled();
});
