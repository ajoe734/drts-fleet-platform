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
    ["reject", ["inbound", "reject"], "provider-reject-state", "broadcasted"],
    [
      "platform_cancel",
      // Default case models the "task already active" UAT row: a verified
      // prior local accept, then the platform-initiated cancellation.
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
      ...(scenario === "platform_cancel"
        ? {}
        : { localActionRef: `local-action-${n}` }),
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
    // An uncontracted vendor value is still left unchecked, not rejected.
    expect(reconcile(fixture()).verdict).toBe("ready_for_external_review");
  });
  it("rejects an accept_complete readback that denies local fulfillment despite confirm/complete receipts", () => {
    const e = fixture();
    e.cases[0]!.readback.acceptedLocally = false;
    expect(codes(e)).toContain("accept_complete_missing_local_acceptance");
  });
  it("accepts a platform cancellation whether or not it had a prior verified local accept", () => {
    const withAccept = fixture();
    expect(reconcile(withAccept).verdict).toBe("ready_for_external_review");
    const withoutAccept = fixture();
    const acceptIndex = "receipt-2-1";
    withoutAccept.cases[2]!.receiptIndexes =
      withoutAccept.cases[2]!.receiptIndexes.filter((i) => i !== acceptIndex);
    withoutAccept.receipts = withoutAccept.receipts.filter(
      (r) => r.index !== acceptIndex,
    );
    withoutAccept.verifications = withoutAccept.verifications.filter(
      (v) => v.receiptIndex !== acceptIndex,
    );
    expect(reconcile(withoutAccept).verdict).toBe("ready_for_external_review");
  });
  it("rejects a platform-cancel accept leg borrowed from a different order instead of fabricating a cancel-egress protocol", () => {
    const e = fixture();
    const borrowed = e.receipts.find(
      (r) => r.action === "accept" && r.caseId === "case-0",
    )!;
    e.cases[2]!.receiptIndexes[1] = borrowed.index;
    expect(codes(e)).toContain("receipt_wrong_order");
  });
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
});
