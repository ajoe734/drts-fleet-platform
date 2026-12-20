/**
 * VCS-TELEPHONY-001 / C11. Call once per confirmed callback alongside
 * reconcileEvidenceBatch. Supply the confirmed deadline independently of the
 * readbacks (normalize an omitted request to null, never a missing observation).
 * Only structural discrepancies are returned. No ledger or acceptance writes.
 */
import {
  type VoiceCallbackTaskView,
  VoiceCallbackTaskIdSchema,
} from "../../../packages/contracts/src/voice-callback-operations";
import { VoiceCallbackStatusSchema } from "../../../packages/contracts/src/unattended-voice";
import { voiceDatetimeOffsetRegex } from "../../../packages/contracts/src/voice-datetime";
import {
  loadCases86,
  selectTelephonyCases,
  validateEvidenceRecord,
  type EvidenceRecord,
  type ReconcileContext,
  type Violation,
} from "./reconcile";

type Binding = Pick<EvidenceRecord, "case_id" | "candidate_sha"> & {
  manifest_ref: string;
};
type Due = string | null;
type VoiceRow = Pick<
  VoiceCallbackTaskView,
  "taskId" | "priority" | "createdAt"
> & {
  dueAt: Due;
};
type Status = VoiceCallbackTaskView["status"];
type Sla = Binding & {
  taskId: string;
  status: Status;
  dueAt: Due;
  checkedAt: string;
  breached: boolean;
};

/**
 * Redacted observations extracted from the frozen record's artifacts. Preserve
 * each source's own binding and observed order. displayedDueAt encodes the
 * rendered meaning (null = explicitly unset), never a copy of the API input.
 * The callcenter page uses callbackTaskId and a separate /callcenter/callbacks
 * feed. Only supply it when the same task can actually be traced there.
 */
export interface CallbackDueEvidence {
  persisted: Binding & {
    task_id: string;
    due_at: Date | Due;
    priority: VoiceRow["priority"] | null;
    created_at: Date | string;
    status: Status;
  };
  api: Binding & VoiceRow & { status: Status };
  voiceCallbacks: Binding & {
    taskId: string;
    displayedDueAt: Due;
    order: readonly (VoiceRow & Partial<Binding>)[];
  };
  callcenter: Binding & {
    callbackTaskId: string;
    // formatRelativeDeadline renders a direction and rounded minutes,
    // not an ISO timestamp. Null means the UI explicitly showed no deadline.
    observedAt: string;
    display: { kind: "dueIn" | "overdueBy"; minutes: number } | null;
    order: readonly ({
      callbackTaskId: string;
      dueAt: Due;
    } & Partial<Binding>)[];
  };
  serviceSla: Sla;
  callcenterSla: Sla;
}

// UTC whole seconds plus the exact fractional part. Date.parse alone silently
// truncates sub-millisecond changes; PG timestamptz can retain microseconds.
function instant(value: unknown): string | undefined {
  if (typeof value !== "string" || !voiceDatetimeOffsetRegex.test(value))
    return;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return;
  const utc = new Date(ms).toISOString();
  if (utc.length !== 24) return;
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? "";
  return utc.slice(0, 20) + fraction.replace(/0+$/, "");
}

function pgTime(value: Date | Due | undefined) {
  if (!(value instanceof Date)) return value;
  return Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
}

function due(value: unknown) {
  return value === null ? null : instant(value);
}

const epoch = instant(new Date(0).toISOString());
const priority = { emergency: 0, urgent: 1, normal: 2 };

function compare(a: string | null, b: string | null) {
  if (a === b) return 0;
  return a === null || (b !== null && a > b) ? 1 : -1;
}

function callbackUuid(value: unknown) {
  const parsed = VoiceCallbackTaskIdSchema.safeParse(value);
  return parsed.success ? parsed.data.toLowerCase() : undefined;
}

// listTasksForRead orders priority, due_at NULLS LAST, created_at, task_id.
// The voice page preserves that order. The callcenter page sorts only by
// deadline; apply the durable nulls-last semantics there without imposing
// voice priority or a tie-breaker on its separate feed.
function validOrder(
  page: CallbackDueEvidence["callcenter" | "voiceCallbacks"],
  voice: boolean,
  target: VoiceRow,
): boolean {
  const rows = page.order;
  if (!Array.isArray(rows) || rows.length < 2) return false;
  const targetId = callbackUuid(target.taskId);
  if (!targetId) return false;
  const targetTime = due(target.dueAt);
  const ids = new Set<string>();
  let comparablePeer = false;
  let previous:
    | { rank: number; time: Due; created: string; id: string }
    | undefined;
  for (const row of rows) {
    if (!row || typeof row !== "object") return false;
    // Rows inherit the frozen page binding only where they omit it.
    for (const key of ["case_id", "candidate_sha", "manifest_ref"] as const) {
      if (key in row && row[key] !== page[key]) return false;
    }
    const rawId = voice ? row.taskId : row.callbackTaskId;
    if (typeof rawId !== "string" || !rawId.trim()) return false;
    const uuid = callbackUuid(rawId);
    if (voice && !uuid) return false;
    // PG compares UUID values. Opaque callcenter IDs remain case-sensitive.
    const id = uuid ?? rawId;
    const time = due(row.dueAt);
    const rank = voice ? priority[row.priority as VoiceRow["priority"]] : 0;
    const created = voice ? instant(row.createdAt) : "";
    if (
      ids.has(id) ||
      time === undefined ||
      time === epoch ||
      created === undefined ||
      !Number.isInteger(rank)
    )
      return false;
    ids.add(id);
    if (id === targetId) {
      if (
        time !== targetTime ||
        (voice &&
          (row.priority !== target.priority ||
            created !== instant(target.createdAt)))
      )
        return false;
    } else if (
      (!voice || row.priority === target.priority) &&
      time !== targetTime
    ) {
      comparablePeer = true;
    }
    if (previous) {
      const order =
        previous.rank - rank ||
        compare(previous.time, time) ||
        (voice
          ? compare(previous.created, created) || compare(previous.id, id)
          : 0);
      if (order > 0) return false;
    }
    previous = { rank, time, created, id };
  }
  return ids.has(targetId) && comparablePeer;
}

/**
 * H10 durable receipt or H11 callback winner. Carry callback_task_id=<uuid>
 * in observed_effects.domain_receipts_verified with the existing key=value
 * receipts. Every schedule_callback callback_ref must match that UUID.
 * Do not infer identity from tool calls, contact data or list index.
 */
export function validateCallbackDueEvidence(
  record: EvidenceRecord,
  context: ReconcileContext,
  expected: { taskId: string; dueAt: Due },
  evidence: Partial<CallbackDueEvidence> = {},
): Violation[] {
  const cid = record.case_id;
  const violations: Violation[] = [];
  function report(code: string, message: string) {
    violations.push({ case_id: cid, code, message });
  }
  const definition = selectTelephonyCases(loadCases86()).find(
    (c) => c.case_id === cid,
  );
  if (!definition || (cid !== "VA-H10" && cid !== "VA-H11")) {
    report(
      "CALLBACK_CASE_MISMATCH",
      "Expected VA-H10 or a VA-H11 callback winner",
    );
  } else {
    violations.push(...validateEvidenceRecord(definition, record, context));
  }
  if (record.status !== "passed")
    report("CALLBACK_RECORD_NOT_PASSED", "Record has not passed");
  const snapshots = Array.isArray(record.artifacts)
    ? record.artifacts.filter((a) => a?.kind === "db_receipt_snapshot")
    : [];
  if (!snapshots.length)
    report("MISSING_DB_SNAPSHOT", "Missing durable callback snapshot");
  // Any artifact can bind the record to F. Check each DB reference separately
  // when it names a case or manifest. Content-addressed refs carry neither.
  for (const { immutable_ref: ref } of snapshots) {
    if (typeof ref !== "string") continue; // reported by validateEvidenceRecord
    const manifest = context.frozenCandidateManifestRef;
    if (
      ref.startsWith("manifest://") &&
      manifest &&
      ref !== manifest &&
      !ref.startsWith(manifest + "/")
    )
      report("MANIFEST_REF_MISMATCH", "DB snapshot names another manifest");
    const segments = ref.split(/[/?#]/);
    if (segments.some((s) => /^VA-[A-Z]\d{2}$/.test(s) && s !== cid))
      report("CROSS_CASE_ARTIFACT_REF", "DB snapshot names another case");
  }
  const receipts = record.observed_effects?.domain_receipts_verified;
  function confirms(
    key: string,
    accepts: (value: string) => boolean,
    required = true,
  ) {
    if (!Array.isArray(receipts)) return false;
    const prefix = key + "=";
    let found = false;
    for (const entry of receipts) {
      if (typeof entry !== "string") continue;
      if (entry === key) return false;
      if (!entry.startsWith(prefix)) continue;
      if (!accepts(entry.slice(prefix.length))) return false;
      found = true;
    }
    return found || !required;
  }
  const expectedId = callbackUuid(expected.taskId);
  function sameCallback(id: unknown) {
    return expectedId !== undefined && callbackUuid(id) === expectedId;
  }
  if (
    !confirms("callback_task_id", sameCallback) ||
    !confirms("callback_ref", sameCallback, false)
  ) {
    report(
      "CALLBACK_TASK_MISMATCH",
      "Missing callback_task_id or conflicting callback_task_id / callback_ref",
    );
  }
  // Each case requires its own outcome. If both are present they must
  // agree on the same callback winning, regardless of receipt order.
  if (
    !confirms(
      "db_durable_callback_receipt",
      (value) => value === "succeeded",
      cid === "VA-H10",
    ) ||
    !confirms(
      "callback_receipt_or_rejection",
      (value) => ["received", "scheduled", "succeeded"].includes(value),
      cid === "VA-H11",
    )
  ) {
    report("CALLBACK_NOT_COMMITTED", "A durable callback must have won");
  } else if (
    cid === "VA-H11" &&
    // reconcile.ts reads the last state. A single race cannot have an
    // earlier takeover win hidden by a later withdrawal receipt.
    !confirms("handoff_attempt_final_state", (value) =>
      [
        "cancelled",
        "cancelled_handoff",
        "rejected",
        "rejected_handoff",
      ].includes(value),
    ) &&
    !violations.some((v) => v.code === "CALLBACK_RACE_AMBIGUOUS")
  ) {
    report(
      "CALLBACK_RACE_AMBIGUOUS",
      "Every VA-H11 handoff final state must confirm withdrawal for a callback win",
    );
  }

  const deadline = due(expected.dueAt);
  if (deadline === undefined || deadline === epoch)
    report(
      "INVALID_EXPECTED_DUE",
      "Expected explicit null or a valid non-epoch deadline",
    );
  function checkBinding(
    layer: string,
    source: Binding | undefined,
    id: unknown,
  ) {
    if (!source) return;
    if (
      source.case_id !== cid ||
      source.candidate_sha !== context.frozenCandidateSha ||
      source.candidate_sha !== record.candidate_sha ||
      typeof source.manifest_ref !== "string" ||
      !source.manifest_ref.trim() ||
      source.manifest_ref !== context.frozenCandidateManifestRef
    )
      report(
        "CALLBACK_CANDIDATE_MISMATCH",
        layer + " is outside the frozen case, SHA or manifest",
      );
    if (!sameCallback(id))
      report("CALLBACK_TASK_MISMATCH", layer + " identifies another callback");
  }
  function checkDue(layer: string, value: unknown) {
    const observed = due(value);
    if (value === undefined) report("MISSING_" + layer, "Missing " + layer);
    else if (observed === epoch)
      report("EPOCH_DEADLINE", layer + " projected a Unix epoch deadline");
    else if (observed === undefined || observed !== deadline)
      report("DUE_MISMATCH", layer + " lost, invented or changed the deadline");
  }

  const { persisted, api, voiceCallbacks, callcenter } = evidence;
  const createdAt = instant(pgTime(persisted?.created_at));
  function observationTime(layer: string, value: unknown) {
    const observed = instant(value);
    if (createdAt && observed && observed < createdAt)
      report(
        "OBSERVATION_BEFORE_CREATION",
        layer + " was observed before the callback was created",
      );
    return observed;
  }

  checkBinding("persisted", persisted, persisted?.task_id);
  checkBinding("api", api, api?.taskId);
  checkBinding("voiceCallbacks", voiceCallbacks, voiceCallbacks?.taskId);
  checkBinding("callcenter", callcenter, callcenter?.callbackTaskId);
  checkDue("PERSISTED_DUE", pgTime(persisted?.due_at));
  checkDue("API_DUE", api?.dueAt);
  checkDue("VOICE_CALLBACKS_DISPLAY", voiceCallbacks?.displayedDueAt);
  const display = callcenter?.display;
  const displayedAt = observationTime(
    "Callcenter display",
    callcenter?.observedAt,
  );
  if (display === undefined || !displayedAt) {
    report(
      "MISSING_CALLCENTER_DISPLAY",
      "Missing callcenter relative deadline observation",
    );
  } else if (expected.dueAt === null) {
    if (display !== null) {
      report(
        display?.kind === "overdueBy" ? "FALSE_OVERDUE" : "DUE_MISMATCH",
        "Callcenter rendered a relative deadline for an unspecified time",
      );
    }
  } else if (deadline && callcenter) {
    const minutes = Math.round(
      (Date.parse(expected.dueAt) - Date.parse(callcenter.observedAt)) / 60_000,
    );
    if (
      display?.kind !== (minutes < 0 ? "overdueBy" : "dueIn") ||
      display.minutes !== Math.abs(minutes)
    ) {
      report(
        "DUE_MISMATCH",
        "Callcenter relative deadline does not match its observation time",
      );
    }
  }
  if (
    persisted &&
    api &&
    (!VoiceCallbackStatusSchema.safeParse(persisted.status).success ||
      persisted.status !== api.status ||
      (persisted.priority === null ? "normal" : persisted.priority) !==
        api.priority ||
      !createdAt ||
      createdAt !== instant(api.createdAt))
  ) {
    report(
      "CALLBACK_ROW_MISMATCH",
      "Status, priority or creation time differs between PG and API",
    );
  }

  for (const [name, page] of [
    ["VOICE_CALLBACKS", voiceCallbacks],
    ["CALLCENTER", callcenter],
  ] as const) {
    if (!page?.order?.length)
      report(
        "MISSING_" + name + "_ORDER",
        "Missing " + name + " observed order",
      );
    else if (!api || !validOrder(page, name === "VOICE_CALLBACKS", api))
      report(
        "INVALID_" + name + "_ORDER",
        name +
          " must show the same callback and a comparable peer in queue order",
      );
  }

  for (const [name, sla] of [
    ["SERVICE", evidence.serviceSla],
    ["CALLCENTER", evidence.callcenterSla],
  ] as const) {
    checkBinding(name, sla, sla?.taskId);
    const now = observationTime(name + " SLA", sla?.checkedAt);
    if (
      !sla ||
      !now ||
      typeof sla.breached !== "boolean" ||
      sla.dueAt === undefined ||
      !sla.status
    ) {
      report(
        "MISSING_" + name + "_SLA",
        "Missing " + name + " SLA inputs or decision",
      );
      continue;
    }
    checkDue(name + "_SLA_DUE", sla.dueAt);
    // isSlaBreached excludes completed/cancelled. The callcenter summary
    // counts only pending callbacks. Both use a strict past-deadline test.
    const eligible =
      name === "SERVICE"
        ? sla.status !== "completed" && sla.status !== "cancelled"
        : sla.status === "pending";
    const past =
      deadline != null &&
      expected.dueAt !== null &&
      Date.parse(sla.checkedAt) > Date.parse(expected.dueAt);
    if (sla.status !== persisted?.status || sla.breached !== (eligible && past))
      report(
        "INVALID_" + name + "_SLA",
        name + " SLA decision conflicts with status or confirmed deadline",
      );
  }
  return violations;
}
