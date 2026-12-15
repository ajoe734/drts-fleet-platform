import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseReconciliationEvidence,
  reconcile,
  type ReconciliationEvidence,
} from "../../../e2e/system-remediation/sr-live-forward-001/receipt-reconciliation";

// Synthetic controlled references. Not provider receipts, signatures, PG or live proof.
const A = "a".repeat(40),
  B = "b".repeat(40);
function fixture(): ReconciliationEvidence {
  const cases: ReconciliationEvidence["cases"] = [];
  const receipts: ReconciliationEvidence["receipts"] = [];
  const verifications: ReconciliationEvidence["verifications"] = [];
  const specs = [
    [
      "accept_complete",
      ["inbound", "accept", "confirm", "complete"],
      "completed",
      "completed_synced",
    ],
    ["reject", ["inbound", "reject"], "received", "broadcasted"],
    [
      "platform_cancel",
      // Default case is awaiting platform: accept alone does not activate a task.
      ["inbound", "accept", "cancel"],
      "cancelled_by_platform",
      "cancelled_by_platform",
    ],
    ["lost_race", ["inbound", "accept", "lost_race"], "lost_race", "lost_race"],
  ] as const;
  specs.forEach(([scenario, actions, nativeStatus, mirrorStatus], n) => {
    const caseId = `case-${n}`,
      orderRef = `order-${n}`,
      platformRef = "platform-A";
    cases.push({
      caseId,
      scenario,
      orderRef,
      platformRef,
      resourceRef: "resource-controlled",
      contractVersion: "contract-v1",
      localActionRef: `local-action-${n}`,
      receiptIndexes: actions.map((_, i) => `receipt-${n}-${i}`),
      readback: {
        orderRef,
        platformRef,
        contractVersion: "contract-v1",
        nativeStatus,
        mirrorStatus,
        persistedStatus: mirrorStatus,
        acceptedLocally: scenario === "accept_complete",
        ownedTripCount: 0,
        ownedAssignmentReadRef: `assignment-read-${n}`,
        ownedAssignmentCount: 0,
        ...(scenario === "platform_cancel"
          ? {
              ownedCancellationPolicyReadRef: `policy-read-${n}`,
              ownedCancellationPolicyApplied: false,
            }
          : {}),
        activeTaskCount: 0,
        candidateRetained: false,
        authorityRef: `authority-${n}`,
        persistenceRef: `persistence-${n}`,
        taskReadRef: `taskread-${n}`,
        ...(scenario === "platform_cancel"
          ? { cancellationReasonRef: "reason-1" }
          : {}),
        ...(scenario === "lost_race"
          ? { externalWinnerRef: "winner-pseudonym" }
          : {}),
      },
    });
    actions.forEach((action, i) => {
      const index = `receipt-${n}-${i}`;
      receipts.push({
        index,
        caseId,
        orderRef,
        platformRef,
        contractVersion: "contract-v1",
        action,
        direction: ["accept", "complete", "reject"].includes(action)
          ? "egress"
          : "ingress",
        observedAt: `2026-01-01T00:00:${String(i + 1).padStart(2, "0")}.000Z`,
        verificationIndex: `verify-${n}-${i}`,
        providerEventRef: `event-${n}-${i}`,
        providerSequence: i + 1,
      });
      verifications.push({
        index: `verify-${n}-${i}`,
        receiptIndex: index,
        result: "verified",
        verifierRecordRef: `verifier-controlled-${n}-${i}`,
        checkedAt: "2026-01-01T00:01:00.000Z",
      });
    });
  });
  return {
    baselineSha: A,
    candidateSha: B,
    deployedSha: B,
    authorizedResourceRef: "resource-controlled",
    authorizationRecordRef: "permit-controlled",
    providerContractRef: "contract-controlled",
    adapterProductionStatus: "production_ready",
    contractVersion: "contract-v1",
    cases,
    receipts,
    verifications,
  };
}
function codes(e: ReconciliationEvidence) {
  return reconcile(e).findings.map((f) => f.code);
}

describe("SR-LIVE-FORWARD-001-DEV-4 controlled index (offline only)", () => {
  it("parses JSON and returns review-ready, never live acceptance, for a complete synthetic chain", () => {
    const result = reconcile(
      parseReconciliationEvidence(JSON.parse(JSON.stringify(fixture()))),
    );
    expect(result).toEqual({
      verdict: "ready_for_external_review",
      findings: [],
      liveAcceptance: false,
    });
  });
  it("runs the standalone Node CLI and fails closed without echoing evidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-forward-index-"));
    const file = join(dir, "synthetic.json");
    const cli = resolve(
      "tests/e2e/system-remediation/sr-live-forward-001/receipt-reconciliation.ts",
    );
    try {
      writeFileSync(file, JSON.stringify(fixture()));
      const ready = spawnSync(
        process.execPath,
        [
          "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
          "--experimental-strip-types",
          cli,
          file,
        ],
        { encoding: "utf8" },
      );
      expect(ready.status).toBe(0);
      expect(JSON.parse(ready.stdout)).toMatchObject({
        verdict: "ready_for_external_review",
        liveAcceptance: false,
      });
      const invalid = {
        ...fixture(),
        rawHeaders: { authorization: "never-print-this" },
      };
      writeFileSync(file, JSON.stringify(invalid));
      const blocked = spawnSync(
        process.execPath,
        [
          "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
          "--experimental-strip-types",
          cli,
          file,
        ],
        { encoding: "utf8" },
      );
      expect(blocked.status).toBe(1);
      expect(blocked.stdout + blocked.stderr).not.toContain("never-print-this");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("CLI returns nonzero on semantic gaps, not just invalid JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-forward-semantic-"));
    const file = join(dir, "synthetic.json");
    const cli = resolve(
      "tests/e2e/system-remediation/sr-live-forward-001/receipt-reconciliation.ts",
    );
    try {
      const invalid = fixture();
      invalid.cases[1]!.readback.nativeStatus = "confirmed_by_platform";
      writeFileSync(file, JSON.stringify(invalid));
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", cli, file],
        { encoding: "utf8", timeout: 10_000 },
      );
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        verdict: "rejected",
        liveAcceptance: false,
      });
      const missing = fixture();
      missing.cases[2]!.receiptIndexes.splice(1, 1);
      missing.receipts.splice(7, 1);
      missing.verifications.splice(7, 1);
      writeFileSync(file, JSON.stringify(missing));
      const pending = spawnSync(
        process.execPath,
        ["--experimental-strip-types", cli, file],
        { encoding: "utf8", timeout: 10_000 },
      );
      expect(pending.status).toBe(1);
      expect(JSON.parse(pending.stdout)).toMatchObject({
        verdict: "pending",
        liveAcceptance: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("rejects extra raw fields and malformed hashes without echoing content", () => {
    expect(() =>
      parseReconciliationEvidence({
        ...fixture(),
        rawHeaders: { authorization: "secret" },
      }),
    ).toThrow("unexpected or missing field");
    expect(() =>
      parseReconciliationEvidence({ ...fixture(), deployedSha: "short" }),
    ).toThrow("invalid controlled reference");
    expect(() =>
      parseReconciliationEvidence({
        ...fixture(),
        receipts: [{ ...fixture().receipts[0], signature: "secret" }],
      }),
    ).toThrow("unexpected or missing field");
  });
  it("does not allow mismatched candidate deployment or disabled adapter to pass", () => {
    const e = fixture();
    e.deployedSha = A;
    e.adapterProductionStatus = "stub";
    e.cases[0]!.resourceRef = "resource-other";
    expect(codes(e)).toEqual(
      expect.arrayContaining([
        "sha_lineage_mismatch",
        "adapter_not_authorized_for_live",
        "unauthorized_resource",
      ]),
    );
  });
  it("leaves an unspecified provider contract and unsigned/missing indexes pending", () => {
    const e = fixture();
    delete e.providerContractRef;
    e.cases[0]!.receiptIndexes.splice(2, 1);
    e.verifications[0]!.result = "unavailable";
    expect(codes(e)).toEqual(
      expect.arrayContaining([
        "provider_contract_reference_missing",
        "required_receipt_chain_missing_or_out_of_order",
        "verification_unavailable",
        "unbound_receipt",
      ]),
    );
    expect(reconcile(e).verdict).toBe("rejected"); // orphaned index is not silently dropped
  });
  it("refuses local rejection passed off as a provider reject", () => {
    const e = fixture();
    e.cases[1]!.receiptIndexes.pop();
    e.receipts = e.receipts.filter((r) => r.action !== "reject");
    e.verifications = e.verifications.filter(
      (v) => !v.index.startsWith("verify-1-1"),
    );
    expect(codes(e)).toContain(
      "required_receipt_chain_missing_or_out_of_order",
    );
    expect(reconcile(e).verdict).toBe("pending");
    e.cases[1]!.readback.candidateRetained = true;
    expect(codes(e)).toContain("local_reject_candidate_not_removed");
    delete e.cases[1]!.localActionRef;
    expect(codes(e)).toContain("local_action_index_missing");
  });
  it("does not treat accept_pending as confirmed or completed", () => {
    const e = fixture();
    e.cases[0]!.readback.nativeStatus = "accept_pending";
    e.cases[0]!.readback.persistedStatus = "accept_pending";
    expect(codes(e)).toContain("authority_or_persistence_mismatch");
  });
  it("rejects wrong-order, cross-version, duplicate and mismatched verification references", () => {
    const e = fixture();
    e.receipts[0]!.orderRef = "other-order";
    e.receipts[3]!.contractVersion = "contract-v2";
    e.receipts[2]!.index = e.receipts[1]!.index;
    e.verifications[0]!.receiptIndex = "other-receipt";
    expect(codes(e)).toEqual(
      expect.arrayContaining([
        "receipt_wrong_order",
        "receipt_contract_version_mismatch",
        "duplicate_receipt_index",
        "verification_binding_mismatch",
      ]),
    );
  });
  it.each([
    ["accept_complete", 0],
    ["reject", 1],
    ["platform_cancel", 2],
    ["lost_race", 3],
  ] as const)(
    "rejects unclosed tasks after %s despite otherwise valid terminal receipts",
    (_scenario, index) => {
      const e = fixture();
      e.cases[index]!.readback.activeTaskCount = 1;
      expect(reconcile(e)).toEqual({
        verdict: "rejected",
        findings: [
          {
            caseId: `case-${index}`,
            disposition: "rejected",
            code: "terminal_task_still_active",
          },
        ],
        liveAcceptance: false,
      });
    },
  );
  it("checks wrong direction, rejected verification and active terminal tasks", () => {
    const e = fixture();
    e.receipts.find((r) => r.action === "cancel")!.direction = "egress";
    e.verifications.at(-1)!.result = "rejected";
    e.cases[3]!.readback.activeTaskCount = 1;
    e.cases[3]!.readback.acceptedLocally = true;
    expect(codes(e)).toEqual(
      expect.arrayContaining([
        "receipt_wrong_direction",
        "verification_rejected",
        "terminal_task_still_active",
        "terminal_misidentified_as_local_success",
      ]),
    );
  });
  it("detects inverse order and terminal overwrite rather than accepting a stale final read", () => {
    const e = fixture();
    const last = e.receipts.find((r) => r.action === "lost_race")!;
    last.providerSequence = 1;
    last.observedAt = "2026-01-01T00:00:01.000Z";
    e.cases[2]!.readback.persistedStatus = "completed_synced";
    expect(codes(e)).toEqual(
      expect.arrayContaining([
        "provider_event_order_invalid",
        "observed_event_order_invalid",
        "authority_or_persistence_mismatch",
      ]),
    );
  });
  it("accepts provider event time as the documented alternative to a provider sequence", () => {
    const e = fixture();
    for (const r of e.receipts) {
      delete r.providerSequence;
      if (r.direction === "ingress") r.providerOccurredAt = r.observedAt;
    }
    expect(reconcile(e).verdict).toBe("ready_for_external_review");
    const cancel = e.receipts.find((r) => r.action === "cancel")!;
    cancel.providerOccurredAt = e.receipts.find(
      (r) => r.action === "inbound" && r.caseId === cancel.caseId,
    )!.observedAt;
    expect(codes(e)).toContain("provider_event_order_invalid");
  });
  it("preserves valid sub-millisecond UTC provider-only ordering", () => {
    const e = fixture();
    const inbound = e.receipts.find(
      (r) => r.caseId === "case-2" && r.action === "inbound",
    )!;
    const cancel = e.receipts.find((r) => r.action === "cancel")!;
    for (const r of [inbound, cancel]) delete r.providerSequence;
    inbound.providerOccurredAt = "2026-01-01T00:00:00.000000001Z";
    cancel.providerOccurredAt = "2026-01-01T00:00:00.000000002Z";
    expect(reconcile(parseReconciliationEvidence(e)).verdict).toBe(
      "ready_for_external_review",
    );
    cancel.providerOccurredAt = "2026-01-01T00:00:00.000000000Z";
    expect(codes(e)).toContain("provider_event_order_invalid");
  });
  it("refuses duplicate provider events and a late complete after platform cancellation", () => {
    const e = fixture();
    const cancel = e.receipts.find((r) => r.action === "cancel")!;
    const completion = e.receipts.find((r) => r.action === "complete")!;
    completion.providerEventRef = cancel.providerEventRef!;
    e.cases[2]!.receiptIndexes.push(completion.index);
    expect(codes(e)).toEqual(
      expect.arrayContaining([
        "duplicate_provider_event_index",
        "receipt_wrong_order",
        "unexpected_receipt_event",
      ]),
    );
  });
  it("requires provider ordering, cancellation reason, winner and durable cleanup readbacks", () => {
    const e = fixture();
    delete e.receipts.find((r) => r.action === "cancel")!.providerSequence;
    delete e.receipts.find((r) => r.action === "confirm")!.providerEventRef;
    delete e.cases[2]!.readback.cancellationReasonRef;
    delete e.cases[3]!.readback.externalWinnerRef;
    e.cases[2]!.readback.activeTaskCount = 2;
    expect(codes(e)).toEqual(
      expect.arrayContaining([
        "provider_terminal_order_contract_gap",
        "provider_event_reference_missing",
        "cancellation_reason_missing",
        "winner_reference_missing",
        "terminal_task_still_active",
      ]),
    );
  });
  it("requires all scenarios, unique order binding and no owned trip", () => {
    const e = fixture();
    e.cases[1]!.orderRef = e.cases[0]!.orderRef;
    e.cases[3]!.readback.ownedTripCount = 1;
    e.cases.pop();
    expect(codes(e)).toEqual(
      expect.arrayContaining([
        "scenario_set_incomplete",
        "duplicate_order_index",
      ]),
    );
    e.cases.push(fixture().cases[3]!);
    e.cases[3]!.readback.ownedTripCount = 1;
    expect(codes(e)).toContain("owned_trip_created");
  });
  it("rejects a local reject whose native status shows a known contradictory platform state", () => {
    const cancelled = fixture();
    cancelled.cases[1]!.readback.nativeStatus = "cancelled_by_platform";
    expect(codes(cancelled)).toContain("authority_or_persistence_mismatch");
    const completed = fixture();
    completed.cases[1]!.readback.nativeStatus = "completed";
    expect(codes(completed)).toContain("authority_or_persistence_mismatch");
    const confirmed = fixture();
    confirmed.cases[1]!.readback.nativeStatus = "confirmed_by_platform";
    expect(codes(confirmed)).toContain("authority_or_persistence_mismatch");
    const unknown = fixture();
    unknown.cases[1]!.readback.nativeStatus = "unrecognized-state";
    expect(reconcile(unknown).verdict).toBe("pending");
    expect(codes(unknown)).toContain("native_status_contract_gap");
    unknown.cases[1]!.readback.nativeStatus = "provider-reject-state";
    expect(codes(unknown)).toContain("native_status_contract_gap");
    // Only received is an established native status; broadcasted is local.
    const broadcast = fixture();
    broadcast.cases[1]!.readback.nativeStatus = "broadcasted";
    expect(codes(broadcast)).toContain("native_status_contract_gap");
    expect(reconcile(fixture()).verdict).toBe("ready_for_external_review");
  });
  it("rejects an accept_complete readback that denies local fulfillment despite confirm/complete receipts", () => {
    const e = fixture();
    e.cases[0]!.readback.acceptedLocally = false;
    expect(codes(e)).toContain("accept_complete_missing_local_acceptance");
  });
  it("requires same-order local action for a verified accept on platform cancellation", () => {
    const withAccept = fixture();
    delete withAccept.cases[2]!.localActionRef;
    expect(codes(withAccept)).toContain("local_action_index_missing");
    withAccept.cases[2]!.localActionRef = "local-action-2";
    expect(reconcile(withAccept).verdict).toBe("ready_for_external_review");
  });
  it("leaves a cancellation without outbound evidence pending, not inferred never sent", () => {
    const withoutAccept = fixture();
    delete withoutAccept.cases[2]!.localActionRef;
    withoutAccept.cases[1]!.readback.nativeStatus = "received";
    const acceptIndex = "receipt-2-1";
    withoutAccept.cases[2]!.receiptIndexes.splice(1, 1);
    withoutAccept.receipts = withoutAccept.receipts.filter(
      (r) => r.index !== acceptIndex,
    );
    withoutAccept.verifications = withoutAccept.verifications.filter(
      (v) => v.receiptIndex !== acceptIndex,
    );
    expect(reconcile(withoutAccept).verdict).toBe("pending");
    expect(codes(withoutAccept)).toContain("cancel_egress_or_contract_gap");
    withoutAccept.cases[2]!.localActionRef = "local-action-2";
    expect(reconcile(withoutAccept).verdict).toBe("pending");
    expect(codes(withoutAccept)).toContain("local_action_receipt_missing");
  });
  it("allows a verified confirm before cancel only with active visibility and final closure readbacks", () => {
    const e = fixture();
    e.cases[2]!.localActionRef = "local-action-2";
    const cancel = e.receipts.find((r) => r.action === "cancel")!;
    const confirm = {
      ...cancel,
      action: "confirm" as const,
      index: "confirm-2",
      verificationIndex: "vc2",
      providerEventRef: "event-2-confirm",
    };
    cancel.providerSequence = 4;
    cancel.observedAt = "2026-01-01T00:00:04.000Z";
    e.receipts.push(confirm);
    e.verifications.push({
      ...e.verifications.find((v) => v.receiptIndex === cancel.index)!,
      index: "vc2",
      receiptIndex: confirm.index,
      verifierRecordRef: "verifier-c2",
    });
    e.cases[2]!.receiptIndexes.splice(2, 0, confirm.index);
    expect(codes(e)).not.toContain("unexpected_receipt_event");
    expect(codes(e)).toContain("active_task_visibility_missing");
    e.cases[2]!.readback.activeTaskReadRef = "active-task-2";
    e.cases[2]!.readback.activeTaskVisible = true;
    e.cases[2]!.readback.cancellationTaskReadRef = "cancel-task-2";
    e.cases[2]!.readback.cancellationVisible = true;
    e.cases[2]!.readback.cancellationTaskState = "read_only";
    e.cases[2]!.readback.cancellationTaskStatus = "cancelled_by_platform";
    expect(reconcile(e).verdict).toBe("ready_for_external_review");
    e.cases[2]!.readback.activeTaskCount = 1;
    expect(codes(e)).toContain("terminal_task_still_active");
    e.cases[2]!.readback.activeTaskCount = 0;
    e.cases[2]!.readback.activeTaskVisible = false;
    expect(codes(e)).toContain("active_task_visibility_mismatch");
    e.cases[2]!.readback.activeTaskVisible = true;
    e.cases[2]!.readback.activeTaskReadRef = e.cases[2]!.readback.taskReadRef;
    expect(codes(e)).toContain("duplicate_task_read_index");
    // Reversing from a proven active cancellation must not silently downgrade
    // to awaiting_platform merely because the confirm index was removed.
    e.cases[2]!.readback.activeTaskReadRef = "active-task-2";
    e.cases[2]!.receiptIndexes.splice(2, 1);
    e.receipts.pop();
    e.verifications.pop();
    expect(codes(e)).toContain("active_task_confirmation_missing");
  });
  it("rejects a platform-cancel accept leg borrowed from a different order instead of fabricating a cancel-egress protocol", () => {
    const e = fixture();
    const borrowed = e.receipts.find(
      (r) => r.action === "accept" && r.caseId === "case-0",
    )!;
    e.cases[2]!.receiptIndexes[1] = borrowed.index;
    expect(codes(e)).toContain("receipt_wrong_order");
  });
  it("does not allow a same-order confirm after cancellation or completion to pass as an active cancel chain", () => {
    const e = fixture();
    const cancel = e.receipts.find((r) => r.action === "cancel")!;
    const confirm = {
      ...cancel,
      action: "confirm" as const,
      index: "late-confirm-2",
      verificationIndex: "late-vc2",
      providerEventRef: "late-event-2",
      observedAt: "2026-01-01T00:00:04.000Z",
      providerSequence: 4,
    };
    e.receipts.push(confirm);
    e.verifications.push({
      ...e.verifications.find((v) => v.receiptIndex === cancel.index)!,
      index: "late-vc2",
      receiptIndex: confirm.index,
      verifierRecordRef: "late-verifier-c2",
    });
    e.cases[2]!.receiptIndexes.push(confirm.index);
    expect(codes(e)).toContain(
      "required_receipt_chain_missing_or_out_of_order",
    );
    expect(reconcile(e).verdict).toBe("pending");
    e.cases[2]!.receiptIndexes.pop();
    const complete = e.receipts.find((r) => r.action === "complete")!;
    e.cases[2]!.receiptIndexes.push(complete.index);
    expect(codes(e)).toContain("unexpected_receipt_event");
  });
  it("requires confirmation for claimed pre-cancel active visibility, not just an accept", () => {
    const e = fixture();
    e.cases[2]!.readback.activeTaskVisible = true;
    e.cases[2]!.readback.activeTaskReadRef = "active-task-2";
    expect(codes(e)).toContain("active_task_confirmation_missing");
    expect(reconcile(e).verdict).not.toBe("ready_for_external_review");
  });
  it("requires driver-visible cancellation and closed state for confirmed tasks", () => {
    const e = fixture();
    const cancel = e.receipts.find((r) => r.action === "cancel")!;
    const confirm = {
      ...cancel,
      index: "confirmed-2",
      action: "confirm" as const,
      verificationIndex: "verified-confirm-2",
      providerEventRef: "event-confirm-2",
    };
    cancel.providerSequence = 4;
    cancel.observedAt = "2026-01-01T00:00:04.000Z";
    e.receipts.push(confirm);
    e.verifications.push({
      ...e.verifications.find((v) => v.receiptIndex === cancel.index)!,
      index: "verified-confirm-2",
      receiptIndex: confirm.index,
      verifierRecordRef: "verifier-confirm-2",
    });
    e.cases[2]!.receiptIndexes.splice(2, 0, confirm.index);
    const b = e.cases[2]!.readback;
    b.activeTaskReadRef = "active-task-2";
    b.activeTaskVisible = true;
    expect(codes(e)).toContain("cancellation_driver_readback_missing");
    b.cancellationTaskReadRef = "cancel-task-2";
    b.cancellationVisible = false;
    b.cancellationTaskState = "read_only";
    b.cancellationTaskStatus = "cancelled_by_platform";
    expect(codes(e)).toContain("cancellation_driver_readback_mismatch");
    b.cancellationVisible = true;
    expect(reconcile(e).verdict).toBe("ready_for_external_review");
  });
  it("excludes all-zero Git placeholders and invalid UTC calendar timestamps", () => {
    for (const key of ["baselineSha", "candidateSha", "deployedSha"] as const) {
      const e = fixture();
      e[key] = "0".repeat(40);
      expect(() => parseReconciliationEvidence(e)).toThrow();
    }
    for (const value of [
      "1Z",
      "2025-02-30T00:00:00Z",
      "2026-01-01T24:00:00Z",
    ]) {
      const e = fixture();
      e.receipts[6]!.providerOccurredAt = value;
      expect(() => parseReconciliationEvidence(e)).toThrow();
      delete e.receipts[6]!.providerOccurredAt;
      e.verifications[6]!.checkedAt = value;
      expect(() => parseReconciliationEvidence(e)).toThrow();
    }
  });
  it("uses unambiguous platform/order and platform/provider-event pairs", () => {
    const e = fixture();
    for (const [i, p, o] of [
      [0, "vendor:A", "ord-000"],
      [1, "vendor", "A:ord-000"],
    ] as const) {
      const c = e.cases[i]!;
      for (const x of [
        c,
        c.readback,
        ...e.receipts.filter((r) => r.caseId === c.caseId),
      ]) {
        x.platformRef = p;
        x.orderRef = o;
      }
    }
    expect(codes(e)).not.toContain("duplicate_order_index");
    e.receipts[0]!.platformRef = "vendor:A";
    e.receipts[0]!.providerEventRef = "event-0-0";
    e.receipts[4]!.platformRef = "vendor";
    e.receipts[4]!.providerEventRef = "A:event-0-0";
    expect(codes(e)).not.toContain("duplicate_provider_event_index");
    e.cases[1]!.platformRef = e.cases[0]!.platformRef;
    e.cases[1]!.orderRef = e.cases[0]!.orderRef;
    expect(codes(e)).toContain("duplicate_order_index");
  });
  it("requires distinct owned assignment and cancellation policy readbacks, not only no trip", () => {
    const e = fixture();
    delete e.cases[2]!.readback.ownedAssignmentReadRef;
    delete e.cases[2]!.readback.ownedCancellationPolicyReadRef;
    expect(codes(e)).toContain("owned_assignment_readback_missing");
    expect(codes(e)).toContain("owned_cancellation_policy_readback_missing");
    e.cases[2]!.readback.ownedAssignmentReadRef = "assignment-read-2";
    e.cases[2]!.readback.ownedCancellationPolicyReadRef = "policy-read-2";
    expect(reconcile(e).verdict).toBe("ready_for_external_review");
    e.cases[2]!.readback.ownedAssignmentCount = 1;
    e.cases[2]!.readback.ownedCancellationPolicyApplied = true;
    expect(codes(e)).toContain("owned_assignment_created");
    expect(codes(e)).toContain("owned_cancellation_policy_applied");
    e.cases[2]!.readback.ownedAssignmentReadRef =
      e.cases[0]!.readback.ownedAssignmentReadRef!;
    expect(codes(e)).toContain("duplicate_owned_assignment_read_index");
  });
  it.each([0, 1, 3] as const)(
    "does not accept cancellation readback on non-cancellation scenario %i",
    (index) => {
      const e = fixture();
      Object.assign(e.cases[index]!.readback, {
        cancellationTaskReadRef: `cancel-task-${index}`,
        cancellationVisible: true,
        cancellationTaskState: "read_only",
        cancellationTaskStatus: "cancelled_by_platform",
      });
      expect(codes(e)).toContain("cancellation_readback_scenario_mismatch");
      expect(reconcile(e).verdict).toBe("rejected");
      expect(reconcile(fixture()).verdict).toBe("ready_for_external_review");
    },
  );
  it.each([0, 1, 3] as const)(
    "checks cross-scenario policy, active task and incomplete cancellation evidence %i",
    (index) => {
      const policy = fixture();
      policy.cases[index]!.readback.ownedCancellationPolicyApplied = true;
      policy.cases[index]!.readback.ownedCancellationPolicyReadRef =
        `policy-${index}`;
      expect(codes(policy)).toContain("owned_cancellation_policy_applied");
      const active = fixture();
      active.cases[index]!.readback.activeTaskVisible = true;
      active.cases[index]!.readback.activeTaskReadRef = `active-${index}`;
      if (index !== 0)
        expect(codes(active)).toContain("active_task_confirmation_missing");
      const incomplete = fixture();
      incomplete.cases[index]!.readback.cancellationVisible = true;
      expect(reconcile(incomplete).verdict).toBe("pending");
      expect(codes(incomplete)).toContain("cancellation_readback_unattributed");
    },
  );
  it("validates the public verdict entry identically to CLI, including malformed input", () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-forward-entries-"));
    const file = join(dir, "synthetic.json");
    const cli = resolve(
      "tests/e2e/system-remediation/sr-live-forward-001/receipt-reconciliation.ts",
    );
    try {
      const variants: Array<[string, (e: ReconciliationEvidence) => void]> = [
        [
          "empty authorization",
          (e) => {
            e.authorizationRecordRef = "";
          },
        ],
        [
          "short SHA",
          (e) => {
            e.candidateSha = e.deployedSha = "short";
          },
        ],
        [
          "zero baseline",
          (e) => {
            e.baselineSha = "0".repeat(40);
          },
        ],
        [
          "partial UTC",
          (e) => {
            for (const i of [6, 8]) {
              delete e.receipts[i]!.providerSequence;
              e.receipts[i]!.providerOccurredAt = i === 6 ? "1Z" : "2Z";
            }
          },
        ],
      ];
      for (const [label, mutate] of variants) {
        const e = fixture();
        mutate(e);
        expect(() => reconcile(e), label).toThrow();
        writeFileSync(file, JSON.stringify(e));
        const result = spawnSync(
          process.execPath,
          ["--experimental-strip-types", cli, file],
          { encoding: "utf8", timeout: 10_000 },
        );
        expect(result.status, label).toBe(1);
        expect(result.stdout + result.stderr).not.toContain("short");
      }
      const semantic: Array<[string, (e: ReconciliationEvidence) => void]> = [
        [
          "cancel on completed",
          (e) => {
            e.cases[0]!.readback.cancellationTaskStatus =
              "cancelled_by_platform";
          },
        ],
        [
          "cancel on reject",
          (e) => {
            e.cases[1]!.readback.cancellationTaskStatus =
              "cancelled_by_platform";
          },
        ],
        [
          "cancel on lost race",
          (e) => {
            e.cases[3]!.readback.cancellationTaskStatus =
              "cancelled_by_platform";
          },
        ],
        [
          "own policy on lost race",
          (e) => {
            e.cases[3]!.readback.ownedCancellationPolicyApplied = true;
          },
        ],
        [
          "unconfirmed active task",
          (e) => {
            e.cases[3]!.readback.activeTaskVisible = true;
          },
        ],
        [
          "unattributed cancellation",
          (e) => {
            e.cases[1]!.readback.cancellationTaskReadRef = "cancel-task-1";
          },
        ],
      ];
      for (const [label, mutate] of semantic) {
        const e = fixture();
        mutate(e);
        const direct = reconcile(e);
        writeFileSync(file, JSON.stringify(e));
        const result = spawnSync(
          process.execPath,
          ["--experimental-strip-types", cli, file],
          { encoding: "utf8", timeout: 10_000 },
        );
        expect(result.status, label).toBe(1);
        expect(JSON.parse(result.stdout), label).toEqual(direct);
        expect(direct.liveAcceptance).toBe(false);
      }
      const valid = fixture();
      expect(reconcile(valid).verdict).toBe("ready_for_external_review");
      writeFileSync(file, JSON.stringify(valid));
      const ready = spawnSync(
        process.execPath,
        ["--experimental-strip-types", cli, file],
        { encoding: "utf8", timeout: 10_000 },
      );
      expect(ready.status).toBe(0);
      expect(JSON.parse(ready.stdout)).toEqual(reconcile(valid));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
  it("rejects reused local-action and persistence references across different cases", () => {
    const sharedAction = fixture();
    sharedAction.cases[1]!.localActionRef =
      sharedAction.cases[0]!.localActionRef!;
    expect(codes(sharedAction)).toContain("duplicate_local_action_index");
    const sharedPersistence = fixture();
    sharedPersistence.cases[3]!.readback.persistenceRef =
      sharedPersistence.cases[2]!.readback.persistenceRef;
    expect(codes(sharedPersistence)).toContain("duplicate_persistence_index");
  });
  it.each(["other-fleet", "winner-pseudonym"] as const)(
    "rejects completed local fulfillment with an external winner (%s), even if another order has the same winner reference",
    (winner) => {
      const e = fixture();
      e.cases[0]!.readback.externalWinnerRef = winner;
      expect(reconcile(e)).toMatchObject({
        verdict: "rejected",
        liveAcceptance: false,
      });
    },
  );
  it.each([1, 2] as const)(
    "does not silently ignore an unattributed winner reference on scenario %i",
    (index) => {
      const e = fixture();
      e.cases[index]!.readback.externalWinnerRef = "other-fleet";
      expect(reconcile(e).verdict).toBe("pending");
      expect(codes(e)).toContain("external_winner_unattributed");
    },
  );
  it.each([
    ["providerSequence goes backward", 20, 10],
    ["providerSequence is a duplicate", 20, 20],
  ] as const)(
    "rejects same-case egress receipts out of provider order: %s",
    (_label, acceptSeq, completeSeq) => {
      const e = fixture();
      const accept = e.receipts.find(
        (r) => r.caseId === "case-0" && r.action === "accept",
      )!;
      const complete = e.receipts.find(
        (r) => r.caseId === "case-0" && r.action === "complete",
      )!;
      accept.providerSequence = acceptSeq;
      complete.providerSequence = completeSeq;
      expect(reconcile(e)).toMatchObject({
        verdict: "rejected",
        liveAcceptance: false,
      });
      expect(codes(e)).toContain("provider_event_order_invalid");
    },
  );
  it("rejects same-case egress receipts with provider event time reversed instead of accepting it as sequence-equivalent", () => {
    const e = fixture();
    const accept = e.receipts.find(
      (r) => r.caseId === "case-0" && r.action === "accept",
    )!;
    const complete = e.receipts.find(
      (r) => r.caseId === "case-0" && r.action === "complete",
    )!;
    delete accept.providerSequence;
    delete complete.providerSequence;
    accept.providerOccurredAt = "2026-01-01T00:00:01.900Z";
    complete.providerOccurredAt = "2026-01-01T00:00:01.500Z";
    expect(reconcile(e)).toMatchObject({
      verdict: "rejected",
      liveAcceptance: false,
    });
    expect(codes(e)).toContain("provider_event_order_invalid");
  });
  it("leaves a case pending, not ready, when only some same-direction egress receipts carry comparable provider order", () => {
    const e = fixture();
    delete e.receipts.find(
      (r) => r.caseId === "case-0" && r.action === "complete",
    )!.providerSequence;
    expect(reconcile(e).verdict).toBe("pending");
    expect(codes(e)).toContain("provider_order_contract_gap");
  });
  it("accepts egress receipts with a forward-only order, no egress order at all, or an egress numbering independent of ingress", () => {
    const forward = fixture();
    const acceptF = forward.receipts.find(
      (r) => r.caseId === "case-0" && r.action === "accept",
    )!;
    const completeF = forward.receipts.find(
      (r) => r.caseId === "case-0" && r.action === "complete",
    )!;
    acceptF.providerSequence = 10;
    completeF.providerSequence = 20;
    expect(reconcile(forward).verdict).toBe("ready_for_external_review");

    const absent = fixture();
    delete absent.receipts.find(
      (r) => r.caseId === "case-0" && r.action === "accept",
    )!.providerSequence;
    delete absent.receipts.find(
      (r) => r.caseId === "case-0" && r.action === "complete",
    )!.providerSequence;
    expect(reconcile(absent).verdict).toBe("ready_for_external_review");

    const independent = fixture();
    const acceptI = independent.receipts.find(
      (r) => r.caseId === "case-0" && r.action === "accept",
    )!;
    const completeI = independent.receipts.find(
      (r) => r.caseId === "case-0" && r.action === "complete",
    )!;
    acceptI.providerSequence = 100;
    completeI.providerSequence = 200;
    expect(reconcile(independent).verdict).toBe("ready_for_external_review");
  });
});
