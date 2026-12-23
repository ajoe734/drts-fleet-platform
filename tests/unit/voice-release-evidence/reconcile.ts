import { createRequire } from "node:module";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  voiceOperationReceiptViewSchema,
  type VoiceOperationReceiptView,
} from "../../../packages/contracts/src/voice-agent-tools";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import schema from "../../fixtures/voice-customer-service/evidence-record.schema.json";

// Use the locked ajv-formats peer (Ajv 8). ESLint also installs Ajv 6.
const load = createRequire(import.meta.url);
const formats = load.resolve("ajv-formats", {
  paths: [resolve("node_modules/.pnpm")],
});
const Ajv2020 = createRequire(formats)("ajv/dist/2020").default;
const validate = load(formats)(
  new Ajv2020({ allErrors: true, strictTypes: false }),
).compile(schema);
// Reuse the voice evidence store's strict redacted shapes and UTC clock.
type Guard<T> = (value: T, path: string) => void;
const {
  artifactRef,
  digestBytes,
  shape,
  list,
  oneOf,
  hash,
  timestamp,
  commitSha,
  bool,
  EvidenceError,
} = load("../../e2e/voice-audio/evidence/format.mjs") as {
  artifactRef(hash: string): { uri: string };
  digestBytes(bytes: Uint8Array): string;
  shape<T>(fields: { [K in keyof T]: Guard<T[K]> }): Guard<T>;
  list<T>(item: Guard<T>, minimum?: number, maximum?: number): Guard<T[]>;
  oneOf<T extends string | boolean>(...values: T[]): Guard<T>;
  hash: Guard<string>;
  timestamp: Guard<string>;
  commitSha: Guard<string>;
  bool: Guard<boolean>;
  EvidenceError: new (
    path: string,
    code: string,
  ) => Error & { path: string; code: string };
};

const owner = "VCS-RELEASE-001";
const level = "D4_pilot_cutover";
const digest = /^(?!0+$)[a-f0-9]{64}$/;
const commit = /^(?!0+$)[a-f0-9]{40}$/;
const version =
  /^(?!unknown$|pending$|unset$|null$|n\/a$|not_applicable$)[a-z0-9][a-z0-9._:/+-]*$/i;

type Artifact = {
  kind: string;
  immutable_ref: string;
  sha256: string;
  storage_tier: string;
  pii_redacted: boolean;
};
type Evidence = {
  case_id: string;
  requirement_ids: string[];
  full_acceptance_owner: string;
  required_evidence_levels: string[];
  status: string;
  candidate_sha: string | null;
  executed_at: string | null;
  scope: Record<string, string | null>;
  evidence_levels: string[];
  evidence_class: string | null;
  artifacts: Artifact[];
  observed_effects: {
    discrepancies: string[];
    domain_receipts_verified: string[];
    media_and_handoff_verified: string | null;
    negative_assertions_checked: string[];
    dialogue_summary: string;
  } | null;
  reviewer: { reviewer_id: string; reviewed_at: string } | null;
};

export function recordErrors(record: unknown): string[] {
  if (validate(record)) return [];
  return validate.errors.map(
    (e: {
      instancePath: string;
      keyword: string;
      params: { missingProperty?: string };
    }) => `record${e.instancePath}/${e.params.missingProperty ?? e.keyword}`,
  );
}

type JsonObject = Record<string, unknown>;
function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type CatalogCase = (typeof catalog.cases)[number];

function negativeAssertionKeys(spec: CatalogCase) {
  return spec.negative_cases.map((_, index) => `negative_${index + 1}`);
}

function checkNegativeAssertions(
  entries: readonly string[],
  expectedKeys: readonly string[],
) {
  const expected = new Set(expectedKeys);
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") return false;
    const trimmed = entry.trim();
    if (!trimmed) return false;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return false;
    const key = trimmed.slice(0, eq);
    const value = trimmed.slice(eq + 1).trim();
    if (!expected.has(key) || seen.has(key) || value !== "pass") return false;
    seen.add(key);
  }
  return seen.size === expected.size;
}

function sameMembers(left: string[], right: string[]) {
  return isDeepStrictEqual([...left].sort(), [...right].sort());
}

/**
 * Trusted inputs from the frozen manifest and the authorized run, obtained
 * independently of the records. product_sha256 covers frozen product bytes.
 * A different deployment commit needs the same product digest in the run.
 */
export type ReleasePins = {
  candidate_sha: string;
  product_sha256: string;
  deployed_sha: string;
  run_id: string;
  config_version: string;
  data_version: string;
  scope: {
    product_ref: string;
    line_ref: string;
    provider_profile_version: string;
    prompt_version: string;
    tool_schema_version: string;
    language_stratum: string;
  };
  workflow_sha256: string;
};

function compareSource(
  actual: unknown,
  expected: JsonObject,
  path: string,
  issues: string[],
) {
  if (!object(actual)) {
    issues.push(path);
    return;
  }
  for (const [key, value] of Object.entries(expected)) {
    if (!isDeepStrictEqual(actual[key], value)) issues.push(`${path}.${key}`);
  }
}

type Store = ReadonlyMap<string, Uint8Array>;

// Only read caller-supplied, content-addressed bytes. Never dereference a URL.
function readArtifacts(artifacts: Artifact[], store: Store, issues: string[]) {
  const verified = new Map<string, Uint8Array>();
  artifacts.forEach((item, i) => {
    const path = `artifacts[${i}]`;
    const uri = artifactRef(item.sha256).uri;
    if (
      item.storage_tier !== "controlled_external_evidence_store" ||
      !item.pii_redacted ||
      item.immutable_ref !== uri
    ) {
      issues.push(`${path}.controlled_ref`);
      return;
    }
    const bytes = store.get(uri);
    if (
      !bytes?.length ||
      digestBytes(bytes) !== item.sha256 ||
      verified.has(item.sha256)
    ) {
      issues.push(`${path}.sha256`);
      return;
    }
    verified.set(item.sha256, bytes);
  });
  return verified;
}

function readObject(bytes: Uint8Array | undefined): JsonObject | undefined {
  if (!bytes) return;
  try {
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (object(value)) return value;
  } catch {
    // Report the missing/invalid object by event path without echoing its contents.
  }
}

function readEvents(
  record: Evidence,
  pins: ReleasePins,
  store: Store,
  refs: string[],
  issues: string[],
) {
  const verified = readArtifacts(record.artifacts, store, issues);
  const workflow = readObject(verified.get(pins.workflow_sha256));
  const { workflow_sha256, product_sha256, ...release } = pins;
  const source = { ...release, deployed_product_sha256: product_sha256 };
  const runs = record.artifacts.filter((a) => a.kind === "hosted_workflow_run");
  if (!workflow || runs.length !== 1 || runs[0]?.sha256 !== workflow_sha256)
    issues.push("hosted_workflow_run");
  compareSource(workflow?.source, source, "workflow.source", issues);
  const hashes = workflow?.events;
  if (object(hashes)) {
    const bound = new Set([workflow_sha256, ...refs.map((ref) => hashes[ref])]);
    for (const sha of verified.keys())
      if (!bound.has(sha)) issues.push("artifacts.unbound." + sha);
  }
  return refs.map((ref) => {
    const hash = object(hashes) ? hashes[ref] : undefined;
    const event =
      typeof hash === "string" ? readObject(verified.get(hash)) : undefined;
    if (!event || event.event_ref !== ref || event.case_id !== record.case_id) {
      issues.push(`${ref}.artifact`);
      return;
    }
    compareSource(event.source, source, `${ref}.source`, issues);
    return event.observed;
  });
}

/**
 * VCS-RELEASE-001 intake only. The pinned hosted_workflow_run object contains
 * {source, events: {<fixture event_ref>: sha256}}. Each referenced controlled
 * JSON object is {case_id, event_ref, source, observed}. Keep the store private.
 * IDs use run-scoped HMACs. Normalize timestamps to UTC milliseconds and
 * executed_at to end of capture. The record's domain_receipts_verified lists
 * the receipt IDs in the controlled snapshot. Empty issues mean offline
 * consistency only. No ledger or acceptance output.
 */
export function reconcileReleaseEvidence(
  records: readonly unknown[],
  pins: ReleasePins,
  store: Store,
) {
  return (["VA-A07", "VA-A08"] as const).map((case_id) => {
    const issues: string[] = [];
    const definitions = catalog.cases.filter((c) => c.case_id === case_id);
    const spec = definitions[0];
    const refs =
      spec?.reproducible_inputs.turns_or_steps.map((step) =>
        "event_ref" in step ? (step.event_ref ?? "") : "",
      ) ?? [];
    if (
      definitions.length !== 1 ||
      !spec ||
      spec.full_acceptance_owner !== owner ||
      !sameMembers(spec.required_evidence_levels, [level])
    )
      issues.push("cases-86.ownership_or_level");
    const matches = records.filter(
      (r): r is JsonObject => object(r) && r.case_id === case_id,
    );
    const raw = matches[0];
    const result = {
      case_id,
      required_event_refs: refs,
      source_status:
        matches.length === 1 &&
        typeof raw?.status === "string" &&
        schema.properties.status.enum.includes(raw.status)
          ? raw.status
          : null,
      issues,
      full_acceptance_pass_credit: false as const,
    };
    if (!raw || matches.length !== 1 || !spec) {
      issues.push(raw ? "duplicate_record" : "missing_record");
      return result;
    }
    const errors = recordErrors(raw);
    if (errors.length) {
      issues.push(...errors);
      return result;
    }
    const record = raw as Evidence;
    if (record.full_acceptance_owner !== owner)
      issues.push("full_acceptance_owner");
    if (!sameMembers(record.required_evidence_levels, [level]))
      issues.push("required_evidence_levels");
    if (!sameMembers(record.requirement_ids, spec.requirement_ids))
      issues.push("requirement_ids");
    const effects = record.observed_effects;
    if (effects?.discrepancies.length)
      issues.push("observed_effects.discrepancies");
    if (record.status !== "passed") {
      issues.push(`status.${record.status}`);
      return result;
    }
    if (
      record.evidence_class !== "pilot_cutover" ||
      !record.evidence_levels.includes(level)
    )
      issues.push("D4_pilot_cutover");
    if (
      !commit.test(pins.candidate_sha) ||
      record.candidate_sha !== pins.candidate_sha
    )
      issues.push("candidate_sha");
    if (
      typeof pins.deployed_sha !== "string" ||
      !commit.test(pins.deployed_sha)
    )
      issues.push("deployed_sha");
    if (
      typeof pins.product_sha256 !== "string" ||
      !digest.test(pins.product_sha256)
    )
      issues.push("product_sha256");
    if (typeof pins.run_id !== "string" || !/^[1-9]\d*$/.test(pins.run_id))
      issues.push("run_id");
    if (pins.scope?.tool_schema_version !== catalog.tool_contract_version)
      issues.push("scope.tool_schema_version");
    for (const key of ["config_version", "data_version"] as const) {
      if (typeof pins[key] !== "string" || !version.test(pins[key]))
        issues.push(key);
    }
    for (const [key, value] of Object.entries(record.scope)) {
      if (
        !value ||
        (key !== "language_stratum" && !version.test(value)) ||
        pins.scope?.[key as keyof ReleasePins["scope"]] !== value
      )
        issues.push(`scope.${key}`);
    }
    if (
      !record.reviewer?.reviewer_id.trim() ||
      !(
        Date.parse(record.reviewer.reviewed_at) >=
        Date.parse(record.executed_at!)
      )
    )
      issues.push("reviewer");
    if (
      !effects?.dialogue_summary.trim() ||
      !effects.media_and_handoff_verified?.trim()
    )
      issues.push("observed_effects");
    if (
      !effects ||
      !checkNegativeAssertions(
        effects.negative_assertions_checked,
        negativeAssertionKeys(spec),
      )
    )
      issues.push("observed_effects.negative_assertions_checked");
    const [first, second] = readEvents(record, pins, store, refs, issues);
    if (case_id === "VA-A07") {
      if (!isDeepStrictEqual(refs, ["evt_a07_drain", "evt_a07_deploy"]))
        issues.push("cases-86.events");
      cutover(first, second, record, pins, issues);
    } else {
      if (!isDeepStrictEqual(refs, ["evt_a08_drill", "evt_a08_audit"]))
        issues.push("cases-86.events");
      recovery(first, second, record, pins, issues);
    }
    return result;
  });
}

function parse<T>(
  guard: Guard<T>,
  value: unknown,
  path: string,
  issues: string[],
) {
  try {
    guard(value as T, path);
    return value as T;
  } catch (error) {
    if (!(error instanceof EvidenceError)) throw error;
    issues.push(`${error.path}.${error.code}`);
  }
}

// Only validated, opaque digests reach these diagnostics.
function indexBy<T>(
  rows: T[],
  key: (row: T) => string,
  path: string,
  issues: string[],
) {
  const index = new Map<string, T>();
  for (const row of rows) {
    const id = key(row);
    if (index.has(id)) issues.push(`${path}.duplicate.${id}`);
    index.set(id, row);
  }
  return index;
}

// Order is immaterial, but identity, cardinality and each row must survive.
function compareRows<T>(
  before: T[],
  after: T[],
  key: (row: T) => string,
  path: string,
  issues: string[],
) {
  const prior = indexBy(before, key, path + ".expected", issues);
  const current = indexBy(after, key, path, issues);
  for (const [id, row] of prior) {
    if (!current.has(id)) issues.push(path + ".missing." + id);
    else if (!isDeepStrictEqual(row, current.get(id)))
      issues.push(path + ".changed." + id);
  }
  for (const id of current.keys())
    if (!prior.has(id)) issues.push(path + ".unexpected." + id);
}

const outcome = oneOf("ended", "operations_connected");
const empty = list(hash, 0, 0);
const entry = {
  routes: list(
    oneOf("POST /callcenter/voice/sessions/:sessionId/tool-executions"),
    1,
    1,
  ),
  schemas: list(oneOf(catalog.tool_contract_version), 1, 1),
  legacy_classifier: oneOf(false),
};
const part = shape({
  sha: commitSha,
  schema: oneOf(catalog.tool_contract_version),
  at: timestamp,
});
const components = shape({
  api: part,
  worker: part,
  contracts: part,
  ui: part,
});

function rollout(
  parts: Parameters<typeof components>[0],
  sha: string,
  start: string,
  end: string,
  path: string,
  issues: string[],
) {
  for (const [name, part] of Object.entries(parts)) {
    if (part.sha !== sha || part.at <= start || part.at >= end)
      issues.push(path + "." + name);
  }
}

const terminal: Guard<VoiceOperationReceiptView> = (receipt, path) => {
  if (!voiceOperationReceiptViewSchema.safeParse(receipt).success)
    throw new EvidenceError(path, "invalid_receipt");
  oneOf<VoiceOperationReceiptView["state"]>(
    "succeeded",
    "rejected",
    "failed",
  )(receipt.state, path + ".state");
  hash(receipt.operationRef, path + ".operationRef");
  hash(receipt.taskRef, path + ".taskRef");
  hash(receipt.actionKey, path + ".actionKey");
};

const drainShape = shape({
  stopped_at: timestamp,
  admitted_during_pause: empty,
  active: list(hash, 1),
  sessions: list(shape({ session_id: hash, at: timestamp, outcome }), 1),
  drained_at: timestamp,
  accepted: list(
    shape({
      session_id: hash,
      accepted_at: timestamp,
      effect: oneOf(...voiceOperationReceiptViewSchema.shape.effect.options),
      operation_ref: hash,
      task_ref: hash,
      action_key: hash,
    }),
    1,
  ),
  receipts: list(
    shape({ session_id: hash, receipt_id: hash, receipt: terminal }),
    1,
  ),
  reconciled_at: timestamp,
});
const deployShape = shape({
  components,
  ...entry,
  active_session_versions: list(commitSha),
  audited_at: timestamp,
  resumed_at: timestamp,
  first_call: shape({
    at: timestamp,
    session_id: hash,
    sha: commitSha,
    connected: oneOf(true),
  }),
});

function cutover(
  first: unknown,
  second: unknown,
  record: Evidence,
  pins: ReleasePins,
  issues: string[],
) {
  const drain = parse(drainShape, first, "evt_a07_drain", issues);
  const deploy = parse(deployShape, second, "evt_a07_deploy", issues);
  if (!drain || !deploy) return;
  compareRows(
    drain.active,
    drain.sessions.map((s) => s.session_id),
    (id) => id,
    "evt_a07_drain.sessions",
    issues,
  );
  for (const session of drain.sessions) {
    if (session.at <= drain.stopped_at || session.at > drain.drained_at)
      issues.push("evt_a07_drain.sessions.at." + session.session_id);
  }
  if (drain.reconciled_at < drain.drained_at)
    issues.push("evt_a07_drain.reconciled_at");

  // V0147 scopes operation_ref to the session. A different task or action
  // cannot settle an accepted operation, even if the receipt count matches.
  const receipts = indexBy(
    drain.receipts,
    (r) => r.session_id + "." + r.receipt.operationRef,
    "evt_a07_drain.receipts",
    issues,
  );
  const accepted = indexBy(
    drain.accepted,
    (a) => a.session_id + "." + a.operation_ref,
    "evt_a07_drain.accepted",
    issues,
  );
  const closed = new Map(drain.sessions.map((s) => [s.session_id, s.at]));
  for (const [key, op] of accepted) {
    const r = receipts.get(key)?.receipt;
    const end = closed.get(op.session_id);
    if (
      !end ||
      op.accepted_at > end ||
      !r ||
      r.effect !== op.effect ||
      r.taskRef !== op.task_ref ||
      r.actionKey !== op.action_key ||
      Date.parse(r.updatedAt) < Date.parse(op.accepted_at) ||
      Date.parse(r.updatedAt) > Date.parse(drain.reconciled_at)
    )
      issues.push("evt_a07_drain.unreconciled." + key);
  }
  for (const key of receipts.keys())
    if (!accepted.has(key)) issues.push("evt_a07_drain.unexpected." + key);
  const ids = drain.receipts.map((r) => r.receipt_id);
  if (
    new Set(ids).size !== ids.length ||
    !sameMembers(ids, record.observed_effects!.domain_receipts_verified)
  )
    issues.push("evt_a07_drain.receipt_ids");

  rollout(
    deploy.components,
    pins.deployed_sha,
    drain.reconciled_at,
    deploy.audited_at,
    "evt_a07_deploy.components",
    issues,
  );
  if (deploy.active_session_versions.some((sha) => sha !== pins.deployed_sha))
    issues.push("evt_a07_deploy.active_session_versions");
  if (deploy.resumed_at <= deploy.audited_at)
    issues.push("evt_a07_deploy.resumed_at");
  const call = deploy.first_call;
  if (
    call.at <= deploy.resumed_at ||
    call.sha !== pins.deployed_sha ||
    drain.active.includes(call.session_id) ||
    Date.parse(call.at) > Date.parse(record.executed_at!)
  )
    issues.push("evt_a07_deploy.first_call");
}

// Both snapshots cover the same drill cohort. Keep order links separate
// from receipt contents so a move to another call is visible on either side.
const operation = { session_id: hash, operation_ref: hash };
const order = shape({ ...operation, order_id: hash });
const receipt = shape({ ...operation, receipt_id: hash, content_sha256: hash });
const stop = shape({
  kind: oneOf("stop"),
  stopped_at: timestamp,
  operations_connected: oneOf(true),
  admitted_after_stop: empty,
});
const restore = shape({
  kind: oneOf("restore"),
  verified_sha: commitSha,
  verified_at: timestamp,
  readable_data_version: (value: string, path: string) => {
    if (typeof value !== "string" || !version.test(value))
      throw new EvidenceError(path, "version");
  },
  components,
});
type Strategy = Parameters<typeof stop>[0] | Parameters<typeof restore>[0];
const strategy: Guard<Strategy> = (value, path) => {
  if (value?.kind === "stop") stop(value, path);
  else restore(value, path);
};
const drillShape = shape({
  at: timestamp,
  in_flight: list(hash, 1),
  orders: list(order, 2),
  receipts: list(receipt, 1),
  strategy,
});
const auditShape = shape({
  at: timestamp,
  ...entry,
  orders: list(order),
  receipts: list(receipt),
  unique_call_index: oneOf(false),
  destructive_migration: oneOf(false),
  sessions: list(
    shape({
      session_id: hash,
      outcome,
      engine: oneOf("none"),
      engine_history: list(commitSha, 1),
    }),
    1,
  ),
  open_media: empty,
  pending_transactions: empty,
  admissions_stopped: bool,
});

function recovery(
  first: unknown,
  second: unknown,
  record: Evidence,
  pins: ReleasePins,
  issues: string[],
) {
  const drill = parse(drillShape, first, "evt_a08_drill", issues);
  const audit = parse(auditShape, second, "evt_a08_audit", issues);
  if (!drill || !audit) return;
  const plan = drill.strategy;
  if (
    audit.at <= drill.at ||
    Date.parse(audit.at) > Date.parse(record.executed_at!)
  )
    issues.push("evt_a08_audit.at");
  if (plan.kind === "stop") {
    if (
      !audit.admissions_stopped ||
      plan.stopped_at < drill.at ||
      plan.stopped_at >= audit.at
    )
      issues.push("evt_a08_drill.stop");
  } else {
    if (plan.readable_data_version !== pins.data_version)
      issues.push("evt_a08_drill.readable_data_version");
    rollout(
      plan.components,
      plan.verified_sha,
      plan.verified_at > drill.at ? plan.verified_at : drill.at,
      audit.at,
      "evt_a08_drill.components",
      issues,
    );
  }
  compareRows(
    drill.in_flight,
    audit.sessions.map((s) => s.session_id),
    (id) => id,
    "evt_a08_audit.sessions",
    issues,
  );
  // The final owner alone cannot rule out a transient legacy takeover.
  for (const session of audit.sessions) {
    if (session.engine_history.some((sha) => sha !== pins.deployed_sha))
      issues.push("evt_a08_audit.engine_history." + session.session_id);
  }
  const sessions = drill.orders.map((row) => row.session_id);
  if (new Set(sessions).size === sessions.length)
    issues.push("evt_a08_drill.multiple_orders_per_call");

  const key = (row: { session_id: string; operation_ref: string }) =>
    row.session_id + "." + row.operation_ref;
  const byOperation = indexBy(
    drill.receipts,
    key,
    "evt_a08_drill.receipt_operations",
    issues,
  );
  const orders = indexBy(
    drill.orders,
    key,
    "evt_a08_drill.order_operations",
    issues,
  );
  for (const id of orders.keys())
    if (!byOperation.has(id))
      issues.push("evt_a08_drill.missing_receipt." + id);
  if (
    !sameMembers(
      drill.receipts.map((r) => r.receipt_id),
      record.observed_effects!.domain_receipts_verified,
    )
  )
    issues.push("evt_a08_drill.receipt_ids");
  compareRows(
    drill.orders,
    audit.orders,
    (r) => r.order_id,
    "evt_a08_audit.orders",
    issues,
  );
  compareRows(
    drill.receipts,
    audit.receipts,
    (r) => r.receipt_id,
    "evt_a08_audit.receipts",
    issues,
  );
}
