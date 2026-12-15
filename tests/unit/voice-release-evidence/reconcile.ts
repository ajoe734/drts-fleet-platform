import { createRequire } from "node:module";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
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
const { artifactRef, digestBytes } = load(
  "../../e2e/voice-audio/evidence/format.mjs",
) as {
  artifactRef(hash: string): { uri: string };
  digestBytes(bytes: Uint8Array): string;
};

const owner = "VCS-RELEASE-001";
const level = "D4_pilot_cutover";
const digest = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const version =
  /^(?!unknown$|pending$|unset$|null$|n\/a$)[a-z0-9][a-z0-9._:/+-]*$/i;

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
  if (!object(actual)) return issues.push(path);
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
  const {
    candidate_sha,
    deployed_sha,
    run_id,
    config_version,
    data_version,
    scope,
  } = pins;
  const source = {
    candidate_sha,
    deployed_sha,
    run_id,
    config_version,
    data_version,
    scope,
    deployed_product_sha256: pins.product_sha256,
  };
  const runs = record.artifacts.filter((a) => a.kind === "hosted_workflow_run");
  if (
    !workflow ||
    runs.length !== 1 ||
    runs[0]?.sha256 !== pins.workflow_sha256
  )
    issues.push("hosted_workflow_run");
  compareSource(workflow?.source, source, "workflow.source", issues);
  const hashes = workflow?.events;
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
 * Empty issues mean offline consistency only. No ledger or acceptance output.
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
      source_status:
        matches.length === 1 &&
        schema.properties.status.enum.includes(String(raw?.status))
          ? String(raw?.status)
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
    if (!commit.test(pins.deployed_sha)) issues.push("deployed_sha");
    if (!digest.test(pins.product_sha256)) issues.push("product_sha256");
    if (!/^[1-9]\d*$/.test(pins.run_id)) issues.push("run_id");
    for (const key of ["config_version", "data_version"] as const) {
      if (typeof pins[key] !== "string" || !version.test(pins[key]))
        issues.push(key);
    }
    for (const [key, value] of Object.entries(record.scope)) {
      if (
        !value ||
        !version.test(value) ||
        pins.scope?.[key as keyof ReleasePins["scope"]] !== value
      )
        issues.push(`scope.${key}`);
    }
    if (
      !record.reviewer?.reviewer_id.trim() ||
      Date.parse(record.reviewer.reviewed_at) < Date.parse(record.executed_at!)
    )
      issues.push("reviewer");
    if (
      !effects?.dialogue_summary.trim() ||
      !effects.media_and_handoff_verified?.trim() ||
      !effects.negative_assertions_checked.every((item) => item.trim())
    )
      issues.push("observed_effects");
    readEvents(record, pins, store, refs, issues);
    return result;
  });
}
