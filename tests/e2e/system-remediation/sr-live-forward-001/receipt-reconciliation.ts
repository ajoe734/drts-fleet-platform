/**
 * SR-LIVE-FORWARD-001-DEV-4: OFFLINE index reconciliation, NOT a signature
 * verifier, provider client, PG read, or live acceptance. Only controlled,
 * pseudonymous references belong in this JSON; never include payloads, keys,
 * headers, signatures, driver identities or raw provider responses.
 *
 * Entry (Node >=22): node --experimental-strip-types tests/e2e/system-remediation/sr-live-forward-001/receipt-reconciliation.ts <evidence.json>
 * Exit 0 means ready_for_external_review ONLY. Exit 1 means pending or rejected.
 * The original SR-LIVE-FORWARD-001 retains all four live gates; Claude must
 * retrieve the referenced receipts and independently verify their provenance.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
// Canonical eight statuses: packages/contracts/src/index.ts FORWARDED_ORDER_STATUSES;
// completed -> completed_synced: ForwarderService.FORWARDER_SYNC_STATUS_MAP.
// Deliberately no runtime package import: the evidence CLI must run offline.
const forwardedStatuses = new Set([
  "received",
  "broadcasted",
  "accept_pending",
  "confirmed_by_platform",
  "completed_synced",
  "lost_race",
  "cancelled_by_platform",
  "sync_failed",
]);

type Scenario = "accept_complete" | "reject" | "platform_cancel" | "lost_race";
type Action =
  | "inbound"
  | "accept"
  | "confirm"
  | "complete"
  | "reject"
  | "cancel"
  | "lost_race";
type Direction = "ingress" | "egress";
type Finding = {
  caseId: string;
  disposition: "pending" | "rejected";
  code: string;
};
type Receipt = {
  index: string;
  caseId: string;
  orderRef: string;
  platformRef: string;
  contractVersion: string;
  action: Action;
  direction: Direction;
  observedAt: string;
  verificationIndex: string;
  /** Only populate when the approved provider contract defines comparable order. */
  providerSequence?: number;
  /** Provider event time (not locally observedAt), if approved contract defines it. */
  providerOccurredAt?: string;
  providerEventRef?: string;
};
type Verification = {
  index: string;
  receiptIndex: string;
  result: "verified" | "rejected" | "unavailable";
  verifierRecordRef: string;
  checkedAt: string;
};
type Readback = {
  orderRef: string;
  platformRef: string;
  contractVersion: string;
  nativeStatus: string;
  mirrorStatus: string;
  persistedStatus: string;
  /** Final successful local fulfillment, NOT a pending accept attempt or stale acceptedDriverId. */
  acceptedLocally: boolean;
  ownedTripCount: number;
  ownedAssignmentReadRef?: string;
  ownedAssignmentCount?: number;
  ownedCancellationPolicyReadRef?: string;
  ownedCancellationPolicyApplied?: boolean;
  activeTaskCount: number;
  candidateRetained: boolean;
  /** Controlled references to provider authority, not provider payloads. */
  authorityRef: string;
  persistenceRef: string;
  taskReadRef: string;
  /** Pre-cancel platform-confirmed visibility; final closure is separate. */
  activeTaskReadRef?: string;
  activeTaskVisible?: boolean;
  /** Post-cancel driver-visible read-only state, not a provider ACK. */
  cancellationTaskReadRef?: string;
  cancellationVisible?: boolean;
  cancellationTaskState?: "read_only";
  cancellationTaskStatus?: "cancelled_by_platform";
  cancellationReasonRef?: string;
  externalWinnerRef?: string;
};
type Case = {
  caseId: string;
  scenario: Scenario;
  orderRef: string;
  platformRef: string;
  resourceRef: string;
  contractVersion: string;
  /** Controlled record of the local accept/reject attempt (not a provider ACK). */
  localActionRef?: string;
  receiptIndexes: string[];
  readback: Readback;
};
export type ReconciliationEvidence = {
  baselineSha: string;
  candidateSha: string;
  deployedSha: string;
  authorizedResourceRef: string;
  authorizationRecordRef: string;
  contractVersion: string;
  adapterProductionStatus:
    | "production_ready"
    | "configuration_required"
    | "stub";
  /** Controlled index to approved provider's action/event/sequence contract. */
  providerContractRef?: string;
  cases: Case[];
  receipts: Receipt[];
  verifications: Verification[];
};
export type ReconciliationResult = {
  verdict: "ready_for_external_review" | "pending" | "rejected";
  findings: Finding[];
  liveAcceptance: false;
};

const sha = /^(?!0{40}$)[a-f0-9]{40}$/;
const ref = /^[A-Za-z0-9_.:-]{3,128}$/;
// Date.parse accepts rollover days and partial UTC strings: validate calendar
// components before comparing provider order or verification timestamps.
function timestamp(s: string): boolean {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/.exec(s);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year!, month! - 1, day!);
  date.setUTCHours(hour!, minute!, second!, 0);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month! - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  );
}
// Fixed-width ISO-UTC comparison preserves provider sub-millisecond order;
// Date.parse truncates fractional seconds beyond three digits.
function timeKey(s: string): string {
  const [whole, fractional = ""] = s.slice(0, -1).split(".");
  return `${whole}.${fractional.padEnd(9, "0")}Z`;
}
const scenarios: Scenario[] = [
  "accept_complete",
  "reject",
  "platform_cancel",
  "lost_race",
];
const actions: Action[] = [
  "inbound",
  "accept",
  "confirm",
  "complete",
  "reject",
  "cancel",
  "lost_race",
];
// Each scenario's contractually valid receipt chain(s). Platform cancellation
// may arrive before a local accept, after an accept still awaiting platform,
// or after confirmation (UAT: "若任務已活躍，核對司機可見性及任務關閉").
// The short ingress-only chain is structurally valid but not sufficient to
// prove no outbound action occurred: reconcile leaves it pending below.
const expected: Record<Scenario, Action[][]> = {
  accept_complete: [["inbound", "accept", "confirm", "complete"]],
  reject: [["inbound", "reject"]],
  platform_cancel: [
    ["inbound", "cancel"],
    ["inbound", "accept", "cancel"],
    ["inbound", "accept", "confirm", "cancel"],
  ],
  lost_race: [["inbound", "accept", "lost_race"]],
};
const direction: Record<Action, Direction> = {
  inbound: "ingress",
  accept: "egress",
  confirm: "ingress",
  complete: "egress",
  reject: "egress",
  cancel: "ingress",
  lost_race: "ingress",
};
const terminal: Record<Scenario, [string | null, string]> = {
  accept_complete: ["completed", "completed_synced"],
  // A local reject leaves broadcasted; no provider-native reject state is
  // defined by the present adapter contract, so never assert one here.
  reject: [null, "broadcasted"],
  platform_cancel: ["cancelled_by_platform", "cancelled_by_platform"],
  lost_race: ["lost_race", "lost_race"],
};
// Explicit ForwarderService.FORWARDER_SYNC_STATUS_MAP (including the
// non-terminal confirmation omitted by scenario-derived terminal mappings).
// Ingest sets native "received"; broadcast is a local transition, NOT a
// provider-native mapping. Other values need approved contract interpretation.
const mappedNativeAuthorityStatuses = new Set([
  "confirmed_by_platform",
  "completed",
  "lost_race",
  "cancelled_by_platform",
]);
const rejectCompatibleNativeStatuses = new Set(["received"]);

// Reject unknown keys everywhere: prevents accidentally persisting raw headers,
// signatures or PII alongside an otherwise valid controlled-reference index.
function object(
  value: unknown,
  keys: string[],
  required: string[],
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label}: expected object`);
  const v = value as Record<string, unknown>;
  if (
    Object.keys(v).some((key) => !keys.includes(key)) ||
    required.some((key) => !(key in v))
  )
    throw new Error(`${label}: unexpected or missing field`);
  return v;
}
function string(v: unknown, label: string, pattern = ref): void {
  if (typeof v !== "string" || !pattern.test(v))
    throw new Error(`${label}: invalid controlled reference`);
}
function list(v: unknown, label: string): unknown[] {
  if (!Array.isArray(v)) throw new Error(`${label}: expected array`);
  return v;
}
function fields(
  v: Record<string, unknown>,
  names: string[],
  label: string,
  pattern = ref,
) {
  for (const name of names) string(v[name], `${label}.${name}`, pattern);
}
/** Reject malformed evidence before any comparisons; do not echo input on errors. */
export function parseReconciliationEvidence(
  input: unknown,
): ReconciliationEvidence {
  const root = object(
    input,
    [
      "baselineSha",
      "candidateSha",
      "deployedSha",
      "authorizedResourceRef",
      "authorizationRecordRef",
      "contractVersion",
      "adapterProductionStatus",
      "providerContractRef",
      "cases",
      "receipts",
      "verifications",
    ],
    [
      "baselineSha",
      "candidateSha",
      "deployedSha",
      "authorizedResourceRef",
      "authorizationRecordRef",
      "contractVersion",
      "adapterProductionStatus",
      "cases",
      "receipts",
      "verifications",
    ],
    "evidence",
  );
  fields(root, ["baselineSha", "candidateSha", "deployedSha"], "evidence", sha);
  fields(
    root,
    ["authorizedResourceRef", "authorizationRecordRef", "contractVersion"],
    "evidence",
  );
  if (root.providerContractRef !== undefined)
    string(root.providerContractRef, "providerContractRef");
  if (
    !["production_ready", "configuration_required", "stub"].includes(
      root.adapterProductionStatus as string,
    )
  )
    throw new Error("invalid adapter production status");
  for (const [i, item] of list(root.receipts, "receipts").entries()) {
    const r = object(
      item,
      [
        "index",
        "caseId",
        "orderRef",
        "platformRef",
        "contractVersion",
        "action",
        "direction",
        "observedAt",
        "verificationIndex",
        "providerSequence",
        "providerOccurredAt",
        "providerEventRef",
      ],
      [
        "index",
        "caseId",
        "orderRef",
        "platformRef",
        "contractVersion",
        "action",
        "direction",
        "observedAt",
        "verificationIndex",
      ],
      `receipt ${i}`,
    );
    fields(
      r,
      [
        "index",
        "caseId",
        "orderRef",
        "platformRef",
        "contractVersion",
        "verificationIndex",
      ],
      `receipt ${i}`,
    );
    string(r.observedAt, "observedAt", /.+/);
    if (!timestamp(r.observedAt as string))
      throw new Error("invalid receipt time");
    if (
      !actions.includes(r.action as Action) ||
      !["ingress", "egress"].includes(r.direction as string)
    )
      throw new Error("invalid receipt action/direction");
    if (
      r.providerSequence !== undefined &&
      (!Number.isSafeInteger(r.providerSequence) ||
        (r.providerSequence as number) < 0)
    )
      throw new Error("invalid provider sequence");
    if (
      r.providerOccurredAt !== undefined &&
      (typeof r.providerOccurredAt !== "string" ||
        !timestamp(r.providerOccurredAt))
    )
      throw new Error("invalid provider event time");
    if (r.providerEventRef !== undefined)
      string(r.providerEventRef, "providerEventRef");
  }
  for (const [i, item] of list(root.verifications, "verifications").entries()) {
    const v = object(
      item,
      ["index", "receiptIndex", "result", "verifierRecordRef", "checkedAt"],
      ["index", "receiptIndex", "result", "verifierRecordRef", "checkedAt"],
      `verification ${i}`,
    );
    fields(
      v,
      ["index", "receiptIndex", "verifierRecordRef"],
      `verification ${i}`,
    );
    if (
      !["verified", "rejected", "unavailable"].includes(v.result as string) ||
      typeof v.checkedAt !== "string" ||
      !timestamp(v.checkedAt)
    )
      throw new Error("invalid verification");
  }
  for (const [i, item] of list(root.cases, "cases").entries()) {
    const c = object(
      item,
      [
        "caseId",
        "scenario",
        "orderRef",
        "platformRef",
        "resourceRef",
        "contractVersion",
        "localActionRef",
        "receiptIndexes",
        "readback",
      ],
      [
        "caseId",
        "scenario",
        "orderRef",
        "platformRef",
        "resourceRef",
        "contractVersion",
        "receiptIndexes",
        "readback",
      ],
      `case ${i}`,
    );
    fields(
      c,
      ["caseId", "orderRef", "platformRef", "resourceRef", "contractVersion"],
      `case ${i}`,
    );
    if (!scenarios.includes(c.scenario as Scenario))
      throw new Error("invalid scenario");
    if (c.localActionRef !== undefined)
      string(c.localActionRef, "localActionRef");
    list(c.receiptIndexes, "receiptIndexes").forEach((r) =>
      string(r, "receiptIndex"),
    );
    const b = object(
      c.readback,
      [
        "orderRef",
        "platformRef",
        "contractVersion",
        "nativeStatus",
        "mirrorStatus",
        "persistedStatus",
        "acceptedLocally",
        "ownedTripCount",
        "ownedAssignmentReadRef",
        "ownedAssignmentCount",
        "ownedCancellationPolicyReadRef",
        "ownedCancellationPolicyApplied",
        "activeTaskCount",
        "candidateRetained",
        "authorityRef",
        "persistenceRef",
        "taskReadRef",
        "activeTaskReadRef",
        "activeTaskVisible",
        "cancellationTaskReadRef",
        "cancellationVisible",
        "cancellationTaskState",
        "cancellationTaskStatus",
        "cancellationReasonRef",
        "externalWinnerRef",
      ],
      [
        "orderRef",
        "platformRef",
        "contractVersion",
        "nativeStatus",
        "mirrorStatus",
        "persistedStatus",
        "acceptedLocally",
        "ownedTripCount",
        "activeTaskCount",
        "candidateRetained",
        "authorityRef",
        "persistenceRef",
        "taskReadRef",
      ],
      `readback ${i}`,
    );
    fields(
      b,
      [
        "orderRef",
        "platformRef",
        "contractVersion",
        "nativeStatus",
        "mirrorStatus",
        "persistedStatus",
        "authorityRef",
        "persistenceRef",
        "taskReadRef",
      ],
      `readback ${i}`,
    );
    for (const key of [
      "cancellationReasonRef",
      "externalWinnerRef",
      "activeTaskReadRef",
      "cancellationTaskReadRef",
      "ownedAssignmentReadRef",
      "ownedCancellationPolicyReadRef",
    ])
      if (b[key] !== undefined) string(b[key], key);
    for (const key of [
      "activeTaskVisible",
      "cancellationVisible",
      "ownedCancellationPolicyApplied",
    ])
      if (b[key] !== undefined && typeof b[key] !== "boolean")
        throw new Error(`invalid ${key}`);
    if (
      b.cancellationTaskState !== undefined &&
      b.cancellationTaskState !== "read_only"
    )
      throw new Error("invalid cancellationTaskState");
    if (
      b.cancellationTaskStatus !== undefined &&
      b.cancellationTaskStatus !== "cancelled_by_platform"
    )
      throw new Error("invalid cancellationTaskStatus");
    if (
      b.ownedAssignmentCount !== undefined &&
      (!Number.isSafeInteger(b.ownedAssignmentCount) ||
        (b.ownedAssignmentCount as number) < 0)
    )
      throw new Error("invalid ownedAssignmentCount");
    for (const key of ["acceptedLocally", "candidateRetained"])
      if (typeof b[key] !== "boolean") throw new Error(`invalid ${key}`);
    for (const key of ["ownedTripCount", "activeTaskCount"])
      if (!Number.isSafeInteger(b[key]) || (b[key] as number) < 0)
        throw new Error(`invalid ${key}`);
  }
  return root as ReconciliationEvidence;
}

// The sole public verdict entry validates even programmatic callers. Parsing
// alone remains public for callers that only need to inspect a controlled index.
export function reconcile(input: unknown): ReconciliationResult {
  const e = parseReconciliationEvidence(input);
  const findings: Finding[] = [];
  const add = (
    caseId: string,
    disposition: Finding["disposition"],
    code: string,
  ) => findings.push({ caseId, disposition, code });
  const global = "manifest";
  if (e.baselineSha === e.candidateSha || e.deployedSha !== e.candidateSha)
    add(global, "rejected", "sha_lineage_mismatch");
  if (e.adapterProductionStatus !== "production_ready")
    add(global, "pending", "adapter_not_authorized_for_live");
  if (!e.providerContractRef)
    add(global, "pending", "provider_contract_reference_missing");
  if (scenarios.some((s) => !e.cases.some((c) => c.scenario === s)))
    add(global, "pending", "scenario_set_incomplete");
  for (const [name, ids] of [
    ["case", e.cases.map((c) => c.caseId)],
    ["order", e.cases.map((c) => JSON.stringify([c.platformRef, c.orderRef]))],
    ["receipt", e.receipts.map((r) => r.index)],
    ["verification", e.verifications.map((v) => v.index)],
    ["verifier_record", e.verifications.map((v) => v.verifierRecordRef)],
    [
      "provider_event",
      e.receipts
        .filter((r) => r.providerEventRef)
        .map((r) => JSON.stringify([r.platformRef, r.providerEventRef])),
    ],
    // A case's own local action and its authority/persistence/cleanup
    // readback indexes must each belong to exactly one order; reusing one
    // across cases means two different orders' outcomes can't be told apart.
    [
      "local_action",
      e.cases
        .map((c) => c.localActionRef)
        .filter((v): v is string => v !== undefined),
    ],
    ["authority", e.cases.map((c) => c.readback.authorityRef)],
    ["persistence", e.cases.map((c) => c.readback.persistenceRef)],
    [
      "owned_assignment_read",
      e.cases.flatMap((c) =>
        c.readback.ownedAssignmentReadRef
          ? [c.readback.ownedAssignmentReadRef]
          : [],
      ),
    ],
    [
      "owned_cancellation_policy_read",
      e.cases.flatMap((c) =>
        c.readback.ownedCancellationPolicyReadRef
          ? [c.readback.ownedCancellationPolicyReadRef]
          : [],
      ),
    ],
    [
      "task_read",
      e.cases.flatMap((c) => [
        c.readback.taskReadRef,
        ...(c.readback.activeTaskReadRef ? [c.readback.activeTaskReadRef] : []),
        ...(c.readback.cancellationTaskReadRef
          ? [c.readback.cancellationTaskReadRef]
          : []),
      ]),
    ],
  ] as const) {
    if (new Set(ids).size !== ids.length)
      add(global, "rejected", `duplicate_${name}_index`);
  }
  const receipts = new Map(e.receipts.map((r) => [r.index, r]));
  const verifications = new Map(e.verifications.map((v) => [v.index, v]));
  const used = new Set<string>();
  const checked = new Set<string>();
  for (const c of e.cases) {
    const id = c.caseId;
    if (c.contractVersion !== e.contractVersion)
      add(id, "rejected", "case_contract_version_mismatch");
    if (c.resourceRef !== e.authorizedResourceRef)
      add(id, "rejected", "unauthorized_resource");
    if (c.scenario !== "platform_cancel" && !c.localActionRef)
      add(id, "pending", "local_action_index_missing");
    const b = c.readback;
    if (
      b.orderRef !== c.orderRef ||
      b.platformRef !== c.platformRef ||
      b.contractVersion !== c.contractVersion
    )
      add(id, "rejected", "readback_identity_mismatch");
    const events = c.receiptIndexes
      .map((index) => {
        used.add(index);
        const r = receipts.get(index);
        if (!r) add(id, "pending", "receipt_missing");
        else {
          if (
            r.caseId !== id ||
            r.orderRef !== c.orderRef ||
            r.platformRef !== c.platformRef
          )
            add(id, "rejected", "receipt_wrong_order");
          if (
            r.contractVersion !== e.contractVersion ||
            r.contractVersion !== c.contractVersion
          )
            add(id, "rejected", "receipt_contract_version_mismatch");
          const v = verifications.get(r.verificationIndex);
          if (!v) add(id, "pending", "verification_index_missing");
          else {
            checked.add(v.index);
            if (
              v.receiptIndex !== r.index ||
              timeKey(v.checkedAt) < timeKey(r.observedAt)
            )
              add(id, "rejected", "verification_binding_mismatch");
            if (v.result === "rejected")
              add(id, "rejected", "verification_rejected");
            if (v.result === "unavailable")
              add(id, "pending", "verification_unavailable");
          }
          if (r.direction !== direction[r.action])
            add(id, "rejected", "receipt_wrong_direction");
        }
        return r;
      })
      .filter((r): r is Receipt => !!r);
    if (new Set(c.receiptIndexes).size !== c.receiptIndexes.length)
      add(id, "rejected", "duplicate_case_receipt");
    if (c.scenario === "platform_cancel") {
      const hasAccept = events.some((r) => r.action === "accept");
      const hasConfirm = events.some((r) => r.action === "confirm");
      if (!hasConfirm && (b.activeTaskVisible === true || b.activeTaskReadRef))
        add(id, "pending", "active_task_confirmation_missing");
      if (hasAccept && !c.localActionRef)
        add(id, "pending", "local_action_index_missing");
      if (!hasAccept) {
        // A short chain alone cannot establish that no local attempt or
        // outbound receipt was omitted, even with an otherwise valid cancel.
        add(id, "pending", "cancel_egress_or_contract_gap");
        if (c.localActionRef)
          add(id, "pending", "local_action_receipt_missing");
      }
      if (hasConfirm) {
        if (!b.activeTaskReadRef || b.activeTaskVisible === undefined)
          add(id, "pending", "active_task_visibility_missing");
        else if (!b.activeTaskVisible)
          add(id, "rejected", "active_task_visibility_mismatch");
        // SC-017 requires cancelled status visible to the confirmed driver
        // after callback, separately from pre-cancel and closure reads.
        if (
          !b.cancellationTaskReadRef ||
          b.cancellationVisible === undefined ||
          b.cancellationTaskState === undefined ||
          b.cancellationTaskStatus === undefined
        )
          add(id, "pending", "cancellation_driver_readback_missing");
        else if (
          !b.cancellationVisible ||
          b.cancellationTaskState !== "read_only"
        )
          add(id, "rejected", "cancellation_driver_readback_mismatch");
      }
    }
    if (c.scenario !== "platform_cancel") {
      // A driver-visible cancellation cannot belong to a completed, rejected
      // or lost-race outcome. Partial references alone cannot establish which
      // order's terminal readback they describe.
      if (b.cancellationTaskStatus !== undefined)
        add(id, "rejected", "cancellation_readback_scenario_mismatch");
      else if (
        b.cancellationTaskReadRef !== undefined ||
        b.cancellationVisible !== undefined ||
        b.cancellationTaskState !== undefined ||
        b.cancellationReasonRef !== undefined
      )
        add(id, "pending", "cancellation_readback_unattributed");
      if (b.activeTaskVisible && !events.some((r) => r.action === "confirm"))
        add(id, "rejected", "active_task_confirmation_missing");
      else if (
        (b.activeTaskVisible !== undefined ||
          b.activeTaskReadRef !== undefined) &&
        (!b.activeTaskReadRef || b.activeTaskVisible === undefined)
      )
        add(id, "pending", "active_task_readback_incomplete");
    }
    const required =
      expected[c.scenario].find((chain) => chain.length === events.length) ??
      expected[c.scenario][0]!;
    if (required.some((action, i) => events[i]?.action !== action))
      add(id, "pending", "required_receipt_chain_missing_or_out_of_order");
    if (
      events.length > required.length ||
      events.some((r) => !required.includes(r.action))
    )
      add(id, "rejected", "unexpected_receipt_event");
    if (
      events.some(
        (r, i) =>
          i > 0 && timeKey(events[i - 1]!.observedAt) >= timeKey(r.observedAt),
      )
    )
      add(id, "rejected", "observed_event_order_invalid");
    // Only compare provider-side inbound events against each other, and
    // outbound events against each other: egress receipt clocks and
    // numbering need not share the provider webhook's sequence domain.
    const inbound = events.filter((r) => r.direction === "ingress");
    const sequenced = inbound.filter((r) => r.providerSequence !== undefined);
    const timed = inbound.filter((r) => r.providerOccurredAt !== undefined);
    if (
      sequenced.some(
        (r, i) =>
          i > 0 && r.providerSequence! <= sequenced[i - 1]!.providerSequence!,
      )
    )
      add(id, "rejected", "provider_event_order_invalid");
    if (
      timed.some(
        (r, i) =>
          i > 0 &&
          timeKey(r.providerOccurredAt!) <=
            timeKey(timed[i - 1]!.providerOccurredAt!),
      )
    )
      add(id, "rejected", "provider_event_order_invalid");
    if (sequenced.length !== inbound.length && timed.length !== inbound.length)
      add(id, "pending", "provider_order_contract_gap");
    // The approved contract may leave outbound (egress) order undefined
    // entirely (no finding below in that case), but once it IS populated
    // for some egress receipts in this case, every egress receipt must
    // carry comparable order and that order must be non-decreasing;
    // partial coverage can hide a real conflict behind the missing values.
    const outbound = events.filter((r) => r.direction === "egress");
    const outSequenced = outbound.filter(
      (r) => r.providerSequence !== undefined,
    );
    const outTimed = outbound.filter((r) => r.providerOccurredAt !== undefined);
    if (
      outSequenced.some(
        (r, i) =>
          i > 0 &&
          r.providerSequence! <= outSequenced[i - 1]!.providerSequence!,
      )
    )
      add(id, "rejected", "provider_event_order_invalid");
    if (
      outTimed.some(
        (r, i) =>
          i > 0 &&
          timeKey(r.providerOccurredAt!) <=
            timeKey(outTimed[i - 1]!.providerOccurredAt!),
      )
    )
      add(id, "rejected", "provider_event_order_invalid");
    if (
      (outSequenced.length > 0 || outTimed.length > 0) &&
      outSequenced.length !== outbound.length &&
      outTimed.length !== outbound.length
    )
      add(id, "pending", "provider_order_contract_gap");
    if (events.some((r) => r.direction === "ingress" && !r.providerEventRef))
      add(id, "pending", "provider_event_reference_missing");
    if (c.scenario === "platform_cancel" || c.scenario === "lost_race") {
      if (
        !events.at(-1)?.providerEventRef ||
        (events.at(-1)?.providerSequence === undefined &&
          !events.at(-1)?.providerOccurredAt)
      )
        add(id, "pending", "provider_terminal_order_contract_gap");
    }
    // Every scenario's final readback must show task cleanup, including local
    // rejection and successful completion (not only cancellation/lost_race).
    if (b.activeTaskCount !== 0)
      add(id, "rejected", "terminal_task_still_active");
    if (c.scenario === "platform_cancel" && !b.cancellationReasonRef)
      add(id, "pending", "cancellation_reason_missing");
    if (c.scenario === "lost_race") {
      if (!b.externalWinnerRef) add(id, "pending", "winner_reference_missing");
    } else if (b.externalWinnerRef !== undefined) {
      // A completed local fulfillment directly contradicts evidence that
      // another party won the race; any other scenario can't attribute a
      // winner reference to a contract-defined outcome at all, so at least
      // leave it pending rather than silently accepting stale/foreign data.
      if (c.scenario === "accept_complete")
        add(id, "rejected", "accept_complete_external_winner_conflict");
      else add(id, "pending", "external_winner_unattributed");
    }
    if (
      c.scenario === "accept_complete" &&
      (events[1]?.action !== "accept" || events[2]?.action !== "confirm")
    )
      add(id, "pending", "pending_is_not_platform_confirmation");
    if (c.scenario === "reject" && b.candidateRetained)
      add(id, "rejected", "local_reject_candidate_not_removed");
    if (c.scenario === "reject" && b.acceptedLocally)
      add(id, "rejected", "local_reject_misidentified_as_accept");
    if (
      (c.scenario === "platform_cancel" || c.scenario === "lost_race") &&
      b.acceptedLocally
    )
      add(id, "rejected", "terminal_misidentified_as_local_success");
    // The reverse direction: platform confirmation and completion receipts
    // without a matching local-fulfillment readback is just as invalid as
    // the failure/cancel/reject cases above misreporting local success.
    if (c.scenario === "accept_complete" && !b.acceptedLocally)
      add(id, "rejected", "accept_complete_missing_local_acceptance");
    if (b.ownedTripCount !== 0) add(id, "rejected", "owned_trip_created");
    if (!b.ownedAssignmentReadRef || b.ownedAssignmentCount === undefined)
      add(id, "pending", "owned_assignment_readback_missing");
    else if (b.ownedAssignmentCount !== 0)
      add(id, "rejected", "owned_assignment_created");
    if (b.ownedCancellationPolicyApplied === true)
      add(id, "rejected", "owned_cancellation_policy_applied");
    if (
      c.scenario === "platform_cancel" ||
      b.ownedCancellationPolicyReadRef !== undefined ||
      b.ownedCancellationPolicyApplied !== undefined
    ) {
      if (
        !b.ownedCancellationPolicyReadRef ||
        b.ownedCancellationPolicyApplied === undefined
      )
        add(id, "pending", "owned_cancellation_policy_readback_missing");
    }
    const [native, mirror] = terminal[c.scenario];
    if (
      (native !== null && b.nativeStatus !== native) ||
      (native === null && mappedNativeAuthorityStatuses.has(b.nativeStatus)) ||
      b.mirrorStatus !== mirror ||
      b.persistedStatus !== mirror ||
      !forwardedStatuses.has(b.mirrorStatus)
    )
      add(id, "rejected", "authority_or_persistence_mismatch");
    if (
      native === null &&
      !mappedNativeAuthorityStatuses.has(b.nativeStatus) &&
      !rejectCompatibleNativeStatuses.has(b.nativeStatus)
    )
      add(id, "pending", "native_status_contract_gap");
  }
  for (const r of e.receipts)
    if (!used.has(r.index)) add(r.caseId, "rejected", "unbound_receipt");
  for (const v of e.verifications)
    if (!checked.has(v.index)) add(global, "rejected", "unbound_verification");
  return {
    verdict: findings.some((f) => f.disposition === "rejected")
      ? "rejected"
      : findings.length
        ? "pending"
        : "ready_for_external_review",
    findings,
    liveAcceptance: false,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (process.argv.length !== 3)
      throw new Error("usage: one local JSON evidence path required");
    const result = reconcile(
      JSON.parse(readFileSync(process.argv[2]!, "utf8")),
    );
    console.log(JSON.stringify(result)); // only codes, never the source evidence
    if (result.verdict !== "ready_for_external_review") process.exitCode = 1;
  } catch {
    console.error(
      "Invalid controlled-reference evidence (schema/JSON); no input echoed.",
    );
    process.exitCode = 1;
  }
}
