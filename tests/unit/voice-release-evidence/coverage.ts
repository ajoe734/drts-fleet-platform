import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import { reconcileJourneyEvidence } from "../voice-journeyqa-evidence/reconcile";
import {
  reconcileLangGeoEvidence,
  type FrozenCandidate as LangPins,
} from "../voice-langgeoqa-evidence/reconcile";
import {
  reconcileReleaseEvidence,
  recordErrors,
  type ReleasePins,
} from "./reconcile";
import {
  reconcileEvidenceBatch,
  selectTelephonyCases,
  type Cases86File,
  type EvidenceArtifact,
  type EvidenceRecord,
  type EvidenceStatus,
  type ReconcileContext,
} from "../voice-telephony-evidence/reconcile";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import schema from "../../fixtures/voice-customer-service/evidence-record.schema.json";
import type {
  EvidenceClass,
  EvidenceLevel,
} from "../voice-telephony-evidence/reconcile";

const classes = {
  D1_contract_unit: "contract_unit",
  D1_real_db: "real_db",
  D2_formal_composition_live_provider: "live_provider",
  D3_live_telephony_pstn: "live_pstn_telephony",
  D3_human_audio_stratified: "human_audio_eval",
  D4_pilot_cutover: "pilot_cutover",
} satisfies Record<
  Exclude<EvidenceLevel, "D0_design">,
  NonNullable<EvidenceClass>
>;
type Level = keyof typeof classes;

// Keep the canonical order. A repeated case or level must never enlarge the denominator.
function requirements() {
  const cases = new Map<string, Level[]>();
  for (const spec of catalog.cases) {
    const levels = spec.required_evidence_levels;
    if (
      cases.has(spec.case_id) ||
      !levels.length ||
      new Set(levels).size !== levels.length ||
      levels.some(
        (level) =>
          !schema.$defs.evidence_level.enum.includes(level) ||
          !Object.hasOwn(classes, level),
      )
    )
      throw new Error("Invalid cases-86 requirements for " + spec.case_id);
    cases.set(spec.case_id, [...levels] as Level[]);
  }
  if (cases.size !== catalog.governance.total_cases)
    throw new Error("Incomplete cases-86 denominator");
  return cases;
}

const required = requirements();

export function releaseDenominator() {
  const byLevel: Record<string, number> = {};
  let items = 0;
  for (const levels of required.values()) {
    for (const level of levels) {
      byLevel[level] = (byLevel[level] ?? 0) + 1;
      items++;
    }
  }
  return { cases: required.size, items, byLevel };
}

type Ledger = Parameters<typeof reconcileJourneyEvidence>[0];
type Versions = Pick<
  ReleasePins,
  "product_sha256" | "config_version" | "data_version"
> &
  Pick<
    ReleasePins["scope"],
    "product_ref" | "provider_profile_version" | "prompt_version"
  >;

// The manifest freezes the actual merge as F. Keep the reviewed PR head
// separate even when both happen to have the same value.
export type Freeze = Versions & {
  pr_candidate_sha: string;
  merge_sha: string;
  manifest_ref: string;
};

type Deployment = {
  run_id: string;
  deployed_sha: string;
  deployed_product_sha256: string;
};

// Independently adjudicated, per-obligation results from the evidence reader.
// A run conclusion, case rollup or an unresolved reference supplies no receipt.
// The primary artifact is a unique case/level member. Shared attachments
// (e.g. the cutover workflow manifest) stay on the evidence record.
export type LevelReceipt = Versions & {
  case_id: string;
  level: Level;
  evidence_class: EvidenceClass;
  status: EvidenceStatus;
  execution: "measured" | "skipped" | "preflight" | "simulated";
  samples: number;
  pr_candidate_sha: string;
  candidate_sha: string;
  checkout_sha: string;
  run_id: string;
  artifact: Pick<EvidenceArtifact, "immutable_ref" | "kind" | "sha256">;
  environment: "isolated_hosted" | "deployed" | "offline";
  deployment?: Deployment;
  audio?: { scopeSha256: string; attemptedAt: string };
};

export interface CoverageInput {
  ledger: Ledger;
  frozen: Freeze | null;
  receipts: readonly LevelReceipt[];
  store: ReadonlyMap<string, Uint8Array>;
  // Independently verified deployment readbacks, keyed by the workflow run.
  deployments?: readonly Deployment[];
  cutover?: ReleasePins;
  langGeo?: Pick<LangPins, "isConsentCurrent" | "resolveArtifact">;
  calls?: ReconcileContext["callVerificationByCase"];
  audioAttempts?: readonly unknown[];
}

const commit = /^(?!0+$)[a-f0-9]{40}$/;
const digest = /^(?!0+$)[a-f0-9]{64}$/;
const run = /^[1-9]\d*$/;
function known(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value === value.trim() &&
    !/^(?:|unknown|pending|unset|null|n\/a|not_applicable)$/i.test(value)
  );
}

function matchesFreeze(
  ledger: Ledger,
  frozen: Freeze | null,
): frozen is Freeze {
  return (
    !!frozen &&
    commit.test(frozen.pr_candidate_sha) &&
    commit.test(frozen.merge_sha) &&
    frozen.merge_sha === ledger.frozen_candidate_f_sha &&
    known(frozen.manifest_ref) &&
    frozen.manifest_ref === ledger.frozen_candidate_f_manifest_ref &&
    digest.test(frozen.product_sha256) &&
    [
      frozen.product_ref,
      frozen.config_version,
      frozen.data_version,
      frozen.prompt_version,
      frozen.provider_profile_version,
    ].every(known)
  );
}

function sameVersions(actual: Versions, expected: Freeze) {
  return (
    actual.product_sha256 === expected.product_sha256 &&
    actual.config_version === expected.config_version &&
    actual.data_version === expected.data_version &&
    actual.product_ref === expected.product_ref &&
    actual.prompt_version === expected.prompt_version &&
    actual.provider_profile_version === expected.provider_profile_version
  );
}

function artifactHash(store: CoverageInput["store"], ref: string) {
  const bytes = store.get(ref);
  if (!bytes?.length) return;
  return createHash("sha256").update(bytes).digest("hex");
}

// Consume each owner's public result. These are additional vetoes only.
// In particular an empty violations/issues list is never a level receipt.
function ownerChecks(
  input: CoverageInput,
  frozen: Freeze | null,
  records: EvidenceRecord[],
) {
  const { ledger, store, cutover } = input;
  const pins = frozen && {
    sha: frozen.merge_sha,
    manifestRef: frozen.manifest_ref,
    providerProfileVersion: frozen.provider_profile_version,
    promptVersion: frozen.prompt_version,
  };
  const journey = reconcileJourneyEvidence(
    ledger,
    pins && {
      ...pins,
      artifactSha256: (_id, _kind, ref) => artifactHash(store, ref),
    },
  );
  const geo = reconcileLangGeoEvidence(
    ledger,
    pins && input.langGeo ? { ...pins, ...input.langGeo } : null,
  );
  const gaps = new Map<string, string[]>();
  for (const row of [...journey.cases, ...geo.cases]) {
    gaps.set(row.caseId, row.passed ? [] : row.gaps);
  }
  const phoneCases = selectTelephonyCases(catalog as Cases86File);
  const phoneIds = new Set(phoneCases.map((c) => c.case_id));
  const phone = reconcileEvidenceBatch(
    phoneCases,
    records.filter((r) => phoneIds.has(r.case_id)),
    {
      frozenCandidateSha: pins?.sha ?? null,
      frozenCandidateManifestRef: pins?.manifestRef ?? null,
      ...(input.calls && { callVerificationByCase: input.calls }),
    },
  );
  for (const id of phoneIds) {
    gaps.set(
      id,
      phone.byCaseId.get(id)?.map((v) => v.code) ?? [
        "missing_telephony_result",
      ],
    );
  }
  if (
    cutover &&
    frozen &&
    cutover.candidate_sha === frozen.merge_sha &&
    cutover.scope &&
    sameVersions({ ...cutover, ...cutover.scope }, frozen)
  ) {
    for (const row of reconcileReleaseEvidence(
      ledger.records,
      cutover,
      store,
    )) {
      gaps.set(row.case_id, row.issues);
    }
  }
  return gaps;
}

const load = createRequire(import.meta.url);
const { loadCaseMap } = load("../../e2e/voice-audio/case-map/case-map.mjs");
const { reconcileMilestoneEvidence } = load(
  "../voice-audio-report/reconcile.mjs",
) as {
  reconcileMilestoneEvidence(
    map: unknown,
    attempts: readonly unknown[],
  ): {
    rejected: unknown[];
    cases: {
      caseId: string;
      byScope: {
        candidateSha: string;
        profile: string;
        scopeSha256: string;
        latestFormalStatus: EvidenceStatus;
        fullyAccepted: boolean;
        gaps: string[];
        attempts: { attemptedAt: string }[];
      }[];
    }[];
  };
};

// D2-Audio-SIP is optional for D2. When selected, use the formal report
// (including its private artifact attestation), never the harness outcome.
function audioChecks(attempts: readonly unknown[]) {
  const report = reconcileMilestoneEvidence(loadCaseMap(), attempts);
  return (receipt: LevelReceipt) => {
    const audio = receipt.audio;
    const scope = report.cases
      .find((c) => c.caseId === receipt.case_id)
      ?.byScope.find(
        (s) =>
          s.candidateSha === receipt.candidate_sha &&
          s.profile === receipt.provider_profile_version &&
          s.scopeSha256 === audio?.scopeSha256,
      );
    if (
      !audio ||
      !scope ||
      scope.attempts.at(-1)?.attemptedAt !== audio.attemptedAt ||
      report.rejected.length
    )
      return ["audio.unresolved"];
    return scope.fullyAccepted &&
      scope.latestFormalStatus === "passed" &&
      !scope.gaps.length
      ? []
      : ["audio." + scope.latestFormalStatus, ...scope.gaps];
  };
}

function validArtifact(a: EvidenceArtifact, store: CoverageInput["store"]) {
  const ref = a.immutable_ref;
  return (
    /^[a-z][a-z0-9+.-]*:\S+$/i.test(ref) &&
    (!ref.startsWith("voice-evidence://") ||
      ref === "voice-evidence://controlled/sha256/" + a.sha256) &&
    (a.storage_tier !== "repo_redacted_summary" || a.pii_redacted) &&
    (a.kind !== "controlled_audio_recording" ||
      a.storage_tier === "controlled_external_evidence_store") &&
    artifactHash(store, ref) === a.sha256
  );
}

function recordGaps(
  spec: (typeof catalog.cases)[number],
  record: EvidenceRecord,
  frozen: Freeze | null,
  store: CoverageInput["store"],
) {
  const gaps: string[] = [];
  const requiredLevels = required.get(spec.case_id)!;
  const sameSet = (actual: string[], expected: string[]) =>
    actual.length === expected.length &&
    expected.every((k) => actual.includes(k));
  if (record.full_acceptance_owner !== spec.full_acceptance_owner)
    gaps.push("owner");
  if (!sameSet(record.requirement_ids, spec.requirement_ids))
    gaps.push("requirement_ids");
  if (!sameSet(record.required_evidence_levels, requiredLevels))
    gaps.push("required_evidence_levels");
  if (record.status !== "passed") return [...gaps, "status." + record.status];
  if (!frozen || record.candidate_sha !== frozen.merge_sha)
    gaps.push("candidate_sha");
  const { scope, reviewer, observed_effects: effects } = record;
  if (
    scope.product_ref !== frozen?.product_ref ||
    scope.tool_schema_version !== catalog.tool_contract_version ||
    scope.provider_profile_version !== frozen?.provider_profile_version ||
    scope.prompt_version !== frozen?.prompt_version
  )
    gaps.push("scope");
  if (
    !reviewer ||
    !known(reviewer.reviewer_id) ||
    Date.parse(reviewer.reviewed_at) < Date.parse(record.executed_at!)
  )
    gaps.push("reviewer");
  if (
    !effects?.dialogue_summary.trim() ||
    effects.discrepancies.length ||
    effects.negative_assertions_checked.some((v) => !v.trim())
  )
    gaps.push("observed_effects");
  if (!sameSet(record.evidence_levels, requiredLevels))
    gaps.push("evidence_levels");
  if (record.evidence_class !== classes[requiredLevels.at(-1)!])
    gaps.push("evidence_class");
  if (
    new Set(record.artifacts.map((a) => a.immutable_ref)).size !==
      record.artifacts.length ||
    record.artifacts.some((a) => !validArtifact(a, store))
  )
    gaps.push("artifacts");
  return gaps;
}

function checkDeployment(input: CoverageInput, receipt: LevelReceipt) {
  const { level, environment, deployment } = receipt;
  if (environment !== "deployed")
    return (
      !deployment &&
      !level.startsWith("D3") &&
      !level.startsWith("D4") &&
      (environment === "isolated_hosted" ||
        (environment === "offline" && level === "D1_contract_unit"))
    );
  if (
    !deployment ||
    !run.test(deployment.run_id) ||
    !commit.test(deployment.deployed_sha) ||
    deployment.deployed_product_sha256 !== input.frozen?.product_sha256
  )
    return false;
  const matches = input.deployments?.filter(
    (d) => d.run_id === deployment.run_id,
  );
  if (
    matches?.length !== 1 ||
    matches[0]?.deployed_sha !== deployment.deployed_sha ||
    matches[0].deployed_product_sha256 !== deployment.deployed_product_sha256
  )
    return false;
  return (
    level !== "D4_pilot_cutover" ||
    (input.cutover?.run_id === deployment.run_id &&
      input.cutover.deployed_sha === deployment.deployed_sha)
  );
}

const kinds: Record<Level, EvidenceArtifact["kind"][]> = {
  D1_contract_unit: [
    "static_audit_report",
    "hosted_workflow_run",
    "tool_execution_trace",
  ],
  D1_real_db: ["db_receipt_snapshot"],
  D2_formal_composition_live_provider: [
    "tool_execution_trace",
    "hosted_workflow_run",
  ],
  D3_live_telephony_pstn: ["controlled_audio_recording", "media_handoff_proof"],
  D3_human_audio_stratified: ["human_rater_sheet"],
  D4_pilot_cutover: ["static_audit_report"],
};

function receiptGaps(
  input: CoverageInput,
  r: LevelReceipt,
  record: EvidenceRecord | undefined,
) {
  const gaps: string[] = [];
  const { frozen } = input;
  if (
    !frozen ||
    r.candidate_sha !== frozen.merge_sha ||
    r.pr_candidate_sha !== frozen.pr_candidate_sha ||
    r.checkout_sha !== frozen.merge_sha ||
    !sameVersions(r, frozen) ||
    !run.test(r.run_id)
  )
    gaps.push("source");
  if (r.status !== "passed") gaps.push("receipt." + r.status);
  if (
    r.execution !== "measured" ||
    !Number.isSafeInteger(r.samples) ||
    r.samples <= 0
  )
    gaps.push("execution");
  if (r.evidence_class !== classes[r.level]) gaps.push("class");
  if (!checkDeployment(input, r)) gaps.push("deployment");
  const a = r.artifact;
  const member = record?.artifacts.find(
    (item) => item.immutable_ref === a?.immutable_ref,
  );
  if (
    !a ||
    !member ||
    member.sha256 !== a.sha256 ||
    member.kind !== a.kind ||
    !kinds[r.level].includes(a.kind) ||
    (r.level.startsWith("D3") &&
      member.storage_tier !== "controlled_external_evidence_store")
  )
    gaps.push("artifact_binding");
  return gaps;
}

function statusOf(value: unknown) {
  return typeof value === "string" &&
    schema.properties.status.enum.includes(value)
    ? (value as EvidenceStatus)
    : null;
}

function indexBy<T>(items: readonly T[], key: (item: T) => string) {
  const index = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const bucket = index.get(id) ?? [];
    bucket.push(item);
    index.set(id, bucket);
  }
  return index;
}

/**
 * VCS-RELEASE-001 read-only intake after freeze and QA, before operator review.
 * Pass the entire ledger and independent receipts, including unsuccessful runs.
 * Unknown means insufficient evidence. No result grants release acceptance.
 */
export function reconcileReleaseCoverage(
  input: CoverageInput = {
    ledger: initial,
    frozen: null,
    receipts: [],
    store: new Map(),
  },
) {
  const issues: string[] = [];
  const { ledger, receipts } = input;
  const frozen = matchesFreeze(ledger, input.frozen) ? input.frozen : null;
  if (!frozen) issues.push("freeze");
  const rows = indexBy(ledger.records, (raw) => {
    const id = (raw as { case_id?: unknown } | null)?.case_id;
    if (typeof id === "string" && required.has(id)) return id;
    issues.push("unexpected_record");
    return "";
  });
  const valid = ledger.records.filter(
    (raw): raw is EvidenceRecord => !recordErrors(raw).length,
  );
  const checks = ownerChecks(input, frozen, valid);
  const audio = audioChecks(input.audioAttempts ?? []);
  const groups = indexBy(receipts, (r) => {
    if (!r || !required.get(r.case_id)?.includes(r.level)) {
      issues.push("unexpected_receipt");
      return "";
    }
    return r.case_id + "/" + r.level;
  });
  const refs = indexBy(receipts, (r) => r?.artifact?.immutable_ref);
  const hashes = indexBy(receipts, (r) => r?.artifact?.sha256);

  const cases = catalog.cases.map((spec) => {
    const { case_id, full_acceptance_owner: owner } = spec;
    const matches = rows.get(case_id) ?? [];
    const statuses = matches.map((r) => statusOf((r as EvidenceRecord).status));
    const row = matches.length === 1 ? matches[0] : undefined;
    const gaps = row
      ? recordErrors(row)
      : [matches.length ? "duplicate_record" : "missing_record"];
    const record = gaps.length ? undefined : (row as EvidenceRecord);
    if (record) gaps.push(...recordGaps(spec, record, frozen, input.store));
    const ownerGaps =
      checks.get(case_id) ??
      (owner === "VCS-RELEASE-001" ? ["cutover_pins"] : []);
    const items = required.get(case_id)!.map((level) => {
      const id = case_id + "/" + level;
      const entries = groups.get(id) ?? [];
      const receiptStatuses = entries.map((e) => statusOf(e.status));
      const source = entries.length === 1 ? entries[0] : undefined;
      const missing = [...gaps, ...ownerGaps];
      if (!record?.evidence_levels.includes(level))
        missing.push("missing_level");
      if (!source)
        missing.push(entries.length ? "duplicate_receipt" : "missing_receipt");
      else {
        missing.push(...receiptGaps(input, source, record));
        if (
          refs.get(source.artifact?.immutable_ref)?.length !== 1 ||
          hashes.get(source.artifact?.sha256)?.length !== 1
        )
          missing.push("reused_artifact");
        if (source.audio !== undefined)
          missing.push(
            ...(level === "D2_formal_composition_live_provider"
              ? audio(source)
              : ["audio.level"]),
          );
      }
      const verified = !missing.length;
      return {
        id,
        level,
        receiptStatuses,
        verified,
        gaps: missing,
        status: verified
          ? "verified"
          : ([...statuses, ...receiptStatuses].find(
              (s) => s && s !== "passed",
            ) ?? "unknown"),
        checkout_sha: source?.checkout_sha ?? null,
        candidate_sha: source?.candidate_sha ?? null,
        run_id: source?.run_id ?? null,
        deployed_sha: source?.deployment?.deployed_sha ?? null,
        deployment_run_id: source?.deployment?.run_id ?? null,
        artifact_sha256: source?.artifact?.sha256 ?? null,
      };
    });
    return { case_id, owner, statuses, gaps, ownerGaps, items };
  });
  const items = cases.flatMap((c) => c.items);
  const unresolved = items.filter((i) => !i.verified).map((i) => i.id);
  return {
    denominator: releaseDenominator(),
    pr_candidate_sha: frozen?.pr_candidate_sha ?? null,
    merge_sha: frozen?.merge_sha ?? null,
    cases,
    issues,
    unresolved,
    verified: items.length - unresolved.length,
    unexecuted: cases.flatMap((c) =>
      c.items
        .filter(
          (i) =>
            c.statuses.includes("not_run") ||
            i.receiptStatuses.includes("not_run"),
        )
        .map((i) => i.id),
    ),
    full_acceptance_pass_credit: false as const,
    full_service_still_unverified: true as const,
  };
}
