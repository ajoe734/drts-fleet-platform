import { describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ComplaintRepository } from "../../../apps/api/src/modules/complaint/complaint.repository";
import { ComplaintService } from "../../../apps/api/src/modules/complaint/complaint.service";

// VCS-CASE-001 scope: real ComplaintService + ComplaintRepository (unmodified
// production code), backed by a hand-written fake Postgres boundary that
// implements the exact SQL this module issues (crm.phase1_complaint_cases,
// crm.phase1_complaint_timelines, crm.phase1_complaint_pending_commits). This
// is NOT a PostgreSQL simulator: only the client/pool I/O boundary is a
// double; every case/ownership/persistence decision below runs the real
// ComplaintService logic that apps/api/src/modules/voice-booking/
// voice-domain-tool-ports.ts calls for prepare_customer_case/get_customer_case
// and submit_refund_review (F10/F11 of docs/04-uat/
// voice-llm-redesign-completion-audit-20261208.md). The tool-port layer
// itself (session ownership via isCaseAuthorizedForSession, and the
// passenger-safe field allowlist in handleGetCustomerCase) is out of this
// task's write_scopes and already covered by
// tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts; this
// file instead proves the ComplaintService-level behaviors that fix depends
// on and that a no-repository ComplaintService (as used by that test) cannot
// exercise: real commit-gated persistence timing, and case data honesty.

type FakeRow = Record<string, unknown>;

function normalizeSql(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** Minimal durable store for the three tables ComplaintRepository writes to,
 * matched on real SQL text/positional values exactly as production issues
 * them. `commit` is gated so a test can prove a captureAudit caller's
 * promise cannot resolve before the COMMIT round trip the real pg driver
 * would require actually returns. */
function createFakeComplaintDatabase() {
  const cases = new Map<string, FakeRow>();
  const timelines = new Map<string, FakeRow>();
  const pendingCommits = new Map<string, FakeRow>();
  let commitGate: Promise<void> = Promise.resolve();
  let releaseGate: () => void = () => {};

  function armCommitGate() {
    commitGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
  }

  function dispatch(rawText: string, values: readonly unknown[] = []) {
    const text = normalizeSql(rawText);

    if (text.startsWith("INSERT INTO crm.phase1_complaint_pending_commits")) {
      const [
        commandKey,
        caseNo,
        action,
        commandPayload,
        caseSnapshot,
        timelineSnapshot,
        previousCaseSnapshot,
        status,
      ] = values as [
        string,
        string,
        string,
        string | null,
        string,
        string,
        string | null,
        string,
      ];
      if (!pendingCommits.has(commandKey)) {
        pendingCommits.set(commandKey, {
          command_key: commandKey,
          case_no: caseNo,
          action,
          command_payload: commandPayload ? JSON.parse(commandPayload) : null,
          case_snapshot: JSON.parse(caseSnapshot),
          timeline_snapshot: JSON.parse(timelineSnapshot),
          previous_case_snapshot: previousCaseSnapshot
            ? JSON.parse(previousCaseSnapshot)
            : null,
          status,
        });
      }
      return { rows: [pendingCommits.get(commandKey)!] };
    }

    if (
      text.startsWith(
        "SELECT status, case_no, previous_case_snapshot, timeline_snapshot FROM crm.phase1_complaint_pending_commits",
      )
    ) {
      const [commandKey] = values as [string];
      const row = pendingCommits.get(commandKey);
      return { rows: row ? [row] : [] };
    }

    if (
      text.startsWith(
        "UPDATE crm.phase1_complaint_pending_commits SET status = 'confirmed'",
      )
    ) {
      const [commandKey] = values as [string];
      const row = pendingCommits.get(commandKey);
      if (row) row.status = "confirmed";
      return { rows: [] };
    }

    if (text.startsWith("SELECT record = $2::jsonb AS matches_prepared")) {
      const [caseNo, previousSnapshotJson] = values as [
        string,
        string | null,
      ];
      const existing = cases.get(caseNo);
      if (previousSnapshotJson === null) {
        return { rows: existing ? [{ matches_prepared: false }] : [] };
      }
      const matches = existing
        ? JSON.stringify(existing.record) === previousSnapshotJson
        : false;
      return { rows: [{ matches_prepared: matches }] };
    }

    if (text.startsWith("INSERT INTO crm.phase1_complaint_cases")) {
      const [caseNo, status, slaDueAt, createdAt, updatedAt, recordJson] =
        values as [string, string, string, string, string, string];
      cases.set(caseNo, {
        case_no: caseNo,
        status,
        sla_due_at: slaDueAt,
        created_at: createdAt,
        updated_at: updatedAt,
        record: JSON.parse(recordJson),
      });
      return { rows: [] };
    }

    if (text.startsWith("INSERT INTO crm.phase1_complaint_timelines")) {
      const [entryId, caseNo, action, createdAt, recordJson] = values as [
        string,
        string,
        string,
        string,
        string,
      ];
      timelines.set(entryId, {
        entry_id: entryId,
        case_no: caseNo,
        action,
        created_at: createdAt,
        record: JSON.parse(recordJson),
      });
      return { rows: [] };
    }

    if (text.startsWith("SELECT record FROM crm.phase1_complaint_cases")) {
      return { rows: [...cases.values()].map((row) => ({ record: row.record })) };
    }

    if (text.startsWith("SELECT record FROM crm.phase1_complaint_timelines")) {
      return {
        rows: [...timelines.values()].map((row) => ({ record: row.record })),
      };
    }

    if (text.startsWith("DELETE FROM crm.phase1_complaint_pending_commits")) {
      const [commandKey] = values as [string];
      pendingCommits.delete(commandKey);
      return { rows: [] };
    }

    if (
      text.startsWith(
        "UPDATE crm.phase1_complaint_pending_commits SET status = 'failed'",
      )
    ) {
      return { rows: [] };
    }

    return { rows: [] };
  }

  const client = {
    query: async (rawText: string, values?: readonly unknown[]) => {
      const text = normalizeSql(rawText);
      if (text === "BEGIN" || text === "ROLLBACK") return { rows: [] };
      if (text === "COMMIT") {
        await commitGate;
        return { rows: [] };
      }
      return dispatch(rawText, values);
    },
    release: vi.fn(),
  };

  const db = {
    isEnabled: () => true,
    connect: async () => client,
    query: async (rawText: string, values?: readonly unknown[]) =>
      dispatch(rawText, values),
  } as unknown as DatabaseService;

  return { db, armCommitGate, releaseGate: () => releaseGate(), client };
}

function makeHarness() {
  const fakeDb = createFakeComplaintDatabase();
  const repository = new ComplaintRepository(fakeDb.db);
  const complaints = new ComplaintService(
    new AuditNotificationService(),
    repository,
  );
  return { complaints, repository, ...fakeDb };
}

/** Flushes pending microtasks so a still-unresolved promise can be observed
 * before its gate is released. */
async function flushMicrotasks(times = 10) {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

describe("VCS-CASE-001: ComplaintService persistence timing and case honesty", () => {
  it("F10: createComplaintCase with captureAudit:true does not resolve before the DB commit acknowledges", async () => {
    const h = makeHarness();
    h.armCommitGate();

    let resolved = false;
    const resultPromise = Promise.resolve(
      h.complaints.createComplaintCase(
        {
          caseSource: "phone",
          relatedOrderId: "ord_case_test_1",
          relatedCallId: "call_case_test_1",
          category: "lost_and_found",
          severity: "normal",
          description: "乘客於電話中補充遺失物案件",
        },
        "op_case_test_1",
        { captureAudit: true },
      ),
    ).then((result) => {
      resolved = true;
      return result;
    });

    await flushMicrotasks();
    expect(resolved).toBe(false);

    h.releaseGate();
    const { data, auditLog } = await resultPromise;
    expect(resolved).toBe(true);
    expect(data.status).toBe("new");
    expect(data.category).toBe("lost_and_found");
    expect(auditLog.actionName).toBe("create_complaint_case");
  });

  it("F10: addComplaintCaseNote (append) with captureAudit:true does not resolve before the DB commit acknowledges", async () => {
    const h = makeHarness();
    // Create the case first with the gate open (no timing assertion needed).
    const created = await Promise.resolve(
      h.complaints.createComplaintCase(
        {
          caseSource: "phone",
          relatedOrderId: "ord_case_test_2",
          relatedCallId: "call_case_test_2",
          category: "driver_service",
          severity: "normal",
          description: "原始客訴",
        },
        "op_case_test_2",
      ),
    );

    h.armCommitGate();
    let resolved = false;
    const resultPromise = Promise.resolve(
      h.complaints.addComplaintCaseNote(
        created.caseNo,
        { note: "補充：司機已聯繫乘客" },
        "op_case_test_2_append",
        { captureAudit: true },
      ),
    ).then((result) => {
      resolved = true;
      return result;
    });

    await flushMicrotasks();
    expect(resolved).toBe(false);

    h.releaseGate();
    const { data } = await resultPromise;
    expect(resolved).toBe(true);
    expect(data.status).toBe("under_investigation");

    const timeline = h.complaints.getComplaintTimeline(created.caseNo);
    expect(timeline.some((entry) => entry.note.includes("司機已聯繫乘客"))).toBe(
      true,
    );
  });

  it("case creation success never implies the underlying problem is resolved or the lost item is found; category is exactly the caller-supplied type", async () => {
    const h = makeHarness();
    const lostCase = await Promise.resolve(
      h.complaints.createComplaintCase({
        caseSource: "phone",
        relatedOrderId: "ord_case_test_3",
        relatedCallId: "call_case_test_3",
        category: "lost_and_found",
        severity: "normal",
        description: "遺失物協尋",
      }),
    );
    const disputeCase = await Promise.resolve(
      h.complaints.createComplaintCase({
        caseSource: "phone",
        relatedOrderId: "ord_case_test_3",
        relatedCallId: "call_case_test_3",
        category: "fare_dispute",
        severity: "normal",
        description: "退款審核申請：乘客對費用有異議",
      }),
    );

    for (const created of [lostCase, disputeCase]) {
      expect(created.status).toBe("new");
      expect(created.resolutionCode).toBeNull();
      expect(created.closingNote).toBeNull();
    }
    expect(lostCase.category).toBe("lost_and_found");
    expect(disputeCase.category).toBe("fare_dispute");
  });

  it("append is scoped to an existing case: an unknown case_ref is rejected, not silently created", () => {
    const h = makeHarness();
    expect(() =>
      h.complaints.addComplaintCaseNote("does-not-exist", {
        note: "嘗試補件到不存在的案件",
      }),
    ).toThrow(
      expect.objectContaining({ code: "NOT_FOUND" }) as unknown as Error,
    );
  });

  it("the full ops case record (consumed by voice get_customer_case) still carries relatedOrderId, which the voice tool layer's isCaseAuthorizedForSession ownership fallback relies on", async () => {
    const h = makeHarness();
    const created = await Promise.resolve(
      h.complaints.createComplaintCase({
        caseSource: "phone",
        relatedOrderId: "ord_case_test_ownership",
        relatedCallId: "call_case_test_ownership",
        category: "driver_service",
        severity: "normal",
        description: "ownership regression guard",
      }),
    );
    const readBack = h.complaints.getComplaintCase(created.caseNo);
    expect(readBack.relatedOrderId).toBe("ord_case_test_ownership");
  });
});
