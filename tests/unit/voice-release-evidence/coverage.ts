import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import type { CostScope } from "../voice-audio-report/cost-consistency";
import type { StageFields } from "../voice-audio-report/stage-consistency";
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
  TELEPHONY_OWNER_TASK_ID,
  type Cases86File,
  type EvidenceArtifact,
  type EvidenceClass,
  type EvidenceLevel,
  type EvidenceRecord,
  type EvidenceStatus,
  type ReconcileContext,
} from "../voice-telephony-evidence/reconcile";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import schema from "../../fixtures/voice-customer-service/evidence-record.schema.json";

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

type Ledger = NonNullable<Parameters<typeof reconcileJourneyEvidence>[0]>;
type Versions = Pick<
  ReleasePins,
  "product_sha256" | "config_version" | "data_version"
> &
  Pick<ReleasePins["scope"], "provider_profile_version" | "prompt_version">;

// The manifest freezes the actual merge as F. Keep the reviewed PR head
// separate even when both happen to have the same value.
export type Freeze = Versions & {
  // Default for manifests using an opaque product identifier. Named
  // scenario scopes come from cases-86, not from a global version pin.
  product_ref: string;
  pr_candidate_sha: string;
  merge_sha: string;
  manifest_ref: string;
};

type Deployment = Partial<Freeze> & {
  candidate_sha?: string;
  run_id: string;
  deployed_sha: string;
  deployed_product_sha256: string;
};

// Independently adjudicated, per-obligation results from the evidence reader.
// A run conclusion, case rollup or an unresolved reference supplies no receipt.
// The primary artifact is a unique case/level member. Shared attachments
// (e.g. the cutover workflow manifest) stay on the evidence record.
export type LevelReceipt = Versions & {
  product_ref: string;
  case_id: string;
  level: Level;
  evidence_class: EvidenceClass;
  status: EvidenceStatus;
  execution: "measured" | "skipped" | "preflight" | "simulated";
  samples: number;
  pr_candidate_sha: string;
  merge_sha?: string;
  manifest_ref?: string;
  candidate_sha: string;
  checkout_sha: string;
  run_id: string;
  artifact: Pick<EvidenceArtifact, "immutable_ref" | "kind" | "sha256">;
  environment: "isolated_hosted" | "deployed" | "offline";
  deployment?: Deployment;
  // D2 must explicitly name the path. A missing audio scope must not
  // silently switch an Audio-SIP execution to a non-SIP provider probe.
  provider_path?: "formal_composition" | "audio_sip";
  audio?: { profile: string; scopeSha256: string; attemptedAt: string };
};

type NonPass = Pick<LevelReceipt, "case_id" | "level"> & {
  status: Exclude<EvidenceStatus, "passed">;
} & Partial<LevelReceipt>;

export interface CoverageInput {
  ledger: Ledger;
  frozen: Freeze | null;
  receipts: readonly (LevelReceipt | NonPass)[];
  store: ReadonlyMap<string, Uint8Array>;
  // Independent readbacks for each product scope of the workflow run.
  deployments?: readonly (Deployment &
    Omit<Versions, "product_sha256"> & {
      product_ref: string;
      candidate_sha: string;
    })[];
  cutover?: ReleasePins;
  langGeo?: Pick<LangPins, "isConsentCurrent" | "resolveArtifact">;
  calls?: ReconcileContext["callVerificationByCase"];
  audioAttempts?: readonly unknown[];
}

const commit = (v: string) =>
  typeof v === "string" && /^(?!0+$)[a-f0-9]{40}$/.test(v);
const digest = (v: string) =>
  typeof v === "string" && /^(?!0+$)[a-f0-9]{64}$/.test(v);
const positiveIntegerString = (v: string) =>
  typeof v === "string" && /^[1-9]\d*$/.test(v);
function known(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value === value.trim() &&
    !/^(?:|unknown|pending|unset|null|undefined|missing|none|absent|n\/a|not[ _-]?(?:set|available|provided|applicable))$/i.test(
      value,
    )
  );
}

// Compare the original reference verbatim. Parsing only establishes that
// it names a target, without fetching or normalizing a store key.
function hasTarget(ref: string) {
  if (!known(ref) || /\s/.test(ref) || !URL.canParse(ref)) return false;
  const uri = new URL(ref);
  if (uri.protocol === "voice-evidence:")
    return /^voice-evidence:\/\/controlled\/sha256\/[a-f0-9]{64}$/.test(ref);
  if (uri.protocol === "urn:")
    return /^[a-z0-9][a-z0-9-]*:[^/]/i.test(uri.pathname);
  if (ref.slice(uri.protocol.length).startsWith("//"))
    return !!uri.hostname && !ref.slice(uri.protocol.length).startsWith("///");
  return /[^/]/.test(uri.pathname);
}

function matchesFreeze(
  ledger: Ledger,
  frozen: Freeze | null,
): frozen is Freeze {
  return (
    !!frozen &&
    commit(frozen.pr_candidate_sha) &&
    commit(frozen.merge_sha) &&
    frozen.merge_sha === ledger.frozen_candidate_f_sha &&
    hasTarget(frozen.manifest_ref) &&
    frozen.manifest_ref === ledger.frozen_candidate_f_manifest_ref &&
    digest(frozen.product_sha256) &&
    [
      frozen.product_ref,
      frozen.config_version,
      frozen.data_version,
      frozen.prompt_version,
      frozen.provider_profile_version,
    ].every((value) => known(value) && !unmeasured.test(value))
  );
}

const versionKeys = [
  "product_sha256",
  "config_version",
  "data_version",
  "prompt_version",
  "provider_profile_version",
] as const satisfies readonly (keyof Versions)[];

function sameVersions(actual: Versions, expected: Freeze) {
  return versionKeys.every((key) => actual[key] === expected[key]);
}

const namedScopes = new Set(
  catalog.cases.map(
    (spec) => spec.reproducible_inputs.session_setup.product_scope,
  ),
);

function productScope(
  spec: (typeof catalog.cases)[number],
  frozen: Freeze | null,
  ref: string | null | undefined,
  cutover: ReleasePins | undefined,
) {
  if (!frozen) return;
  const expected = spec.reproducible_inputs.session_setup.product_scope;
  if (expected === "declared_release_scope")
    return cutover?.scope?.product_ref ?? frozen.product_ref;
  // A manifest-wide opaque ref can be shared. A named scenario from a
  // different case cannot serve as such an alias, even if repeated verbatim.
  if (!namedScopes.has(frozen.product_ref) && ref === frozen.product_ref)
    return frozen.product_ref;
  return expected;
}

function artifactHash(store: CoverageInput["store"], ref: string) {
  const bytes = store.get(ref);
  if (!(bytes instanceof Uint8Array) || !bytes.length) return;
  return createHash("sha256").update(bytes).digest("hex");
}

function projectionKey(id: string, kind: string, ref: string) {
  return JSON.stringify([id, kind, ref]);
}

// Consume each owner's public result. These are additional vetoes only.
// In particular an empty violations/issues list is never a level receipt.
function ownerChecks(input: CoverageInput, frozen: Freeze | null) {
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
  // Keep the very same projections checked by LangGeoQA. Its D1 proof
  // is the tool trace, while release requires a separate audit primary.
  const geoLevels = new Map<string, readonly string[]>();
  const reader = input.langGeo;
  const geo = reconcileLangGeoEvidence(
    ledger,
    pins && typeof reader?.resolveArtifact === "function"
      ? {
          ...pins,
          isConsentCurrent(id, digest, license) {
            return (
              typeof reader.isConsentCurrent === "function" &&
              reader.isConsentCurrent(id, digest, license)
            );
          },
          resolveArtifact(id, kind, ref) {
            const projection = reader.resolveArtifact(id, kind, ref);
            if (Array.isArray(projection?.evidence_levels))
              geoLevels.set(
                projectionKey(id, kind, ref),
                projection.evidence_levels,
              );
            return projection;
          },
        }
      : null,
  );
  const gaps = new Map<string, string[]>();
  for (const row of [...journey.cases, ...geo.cases]) {
    gaps.set(row.caseId, row.passed ? [] : row.gaps);
  }
  const phoneCases = selectTelephonyCases(catalog as Cases86File);
  const phoneIds = new Set(phoneCases.map((c) => c.case_id));
  // The batch validator checks the schema itself. Keep malformed siblings
  // for duplicate, scope and reference checks. Its cross-record loop needs
  // an iterable artifacts field. The original row still goes to recordErrors.
  const phoneRecords = ledger.records.flatMap((raw) => {
    const row = raw as EvidenceRecord | null;
    if (!row || !phoneIds.has(row.case_id)) return [];
    return [Array.isArray(row.artifacts) ? row : { ...row, artifacts: [] }];
  });
  const phone = reconcileEvidenceBatch(phoneCases, phoneRecords, {
    frozenCandidateSha: pins?.sha ?? null,
    frozenCandidateManifestRef: pins?.manifestRef ?? null,
    ...(input.calls && { callVerificationByCase: input.calls }),
  });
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
  return { gaps, geoLevels };
}

type AudioScope = {
  candidateSha: string;
  profile: string;
  scopeSha256: string;
  latestFormalStatus: EvidenceStatus;
  fullyAccepted: boolean;
  gaps: string[];
  attempts: (StageFields & {
    runIdHash: string;
    correlation: unknown;
    semanticReview: unknown;
    remediation?: unknown;
    attemptedAt: string;
    formalStatus: EvidenceStatus;
    harnessOutcome?: unknown;
    gaps: string[];
  })[];
};

const load = createRequire(import.meta.url);
const { loadCaseMap } = load("../../e2e/voice-audio/case-map/case-map.mjs");
const { reconcileMilestoneEvidence } = load(
  "../voice-audio-report/reconcile.mjs",
) as {
  reconcileMilestoneEvidence(
    map: unknown,
    attempts: readonly unknown[],
  ): {
    rejected: { index: number; path: string; code: string }[];
    cases: { caseId: string; byScope: AudioScope[] }[];
    scopeReports: CostScope[];
  };
};

// D2-Audio-SIP is optional for D2. When selected, use the formal report
// (including its private artifact attestation), never the harness outcome.
function audioChecks(
  scopes: readonly AudioScope[],
  receipt: Partial<LevelReceipt>,
) {
  const audio = receipt.audio;
  const scope = scopes.find(
    (s) =>
      s.candidateSha === receipt.candidate_sha &&
      s.profile === audio?.profile &&
      s.scopeSha256 === audio?.scopeSha256,
  );
  if (
    !audio ||
    !scope ||
    scope.attempts.at(-1)?.attemptedAt !== audio.attemptedAt
  )
    return { status: null, gaps: ["audio.unresolved"] };
  const gaps =
    scope.fullyAccepted &&
    scope.latestFormalStatus === "passed" &&
    !scope.gaps.length
      ? []
      : ["audio." + scope.latestFormalStatus, ...scope.gaps];
  return { status: scope.latestFormalStatus, gaps };
}

function validArtifact(a: EvidenceArtifact, store: CoverageInput["store"]) {
  const ref = a.immutable_ref;
  return (
    hasTarget(ref) &&
    (!ref.startsWith("voice-evidence://") ||
      ref === "voice-evidence://controlled/sha256/" + a.sha256) &&
    (a.storage_tier !== "repo_redacted_summary" || a.pii_redacted) &&
    (a.kind !== "controlled_audio_recording" ||
      a.storage_tier === "controlled_external_evidence_store") &&
    artifactHash(store, ref) === a.sha256
  );
}

// The telephony receipt channel uses exact key=value entries. Keep all
// claims for fixed identifiers and the last value for append-only updates.
function receiptValues(record: Partial<EvidenceRecord>, key: string): string[] {
  const entries = record.observed_effects?.domain_receipts_verified;
  if (!Array.isArray(entries)) return [];
  const prefix = key + "=";
  return entries
    .filter((entry) => typeof entry === "string" && entry.startsWith(prefix))
    .map((entry) => entry.slice(prefix.length));
}

// A checkout observes the frozen merge, not the separately reviewed PR head.
// Use the same keys to identify metadata and to check its value.
function sourcePins(frozen: Freeze | null) {
  const pins = new Map<string, string | undefined>([
    ["candidate_version", frozen?.merge_sha],
    ["candidate_sha", frozen?.merge_sha],
    ["checkout_sha", frozen?.merge_sha],
    ["merge_sha", frozen?.merge_sha],
    ["pr_candidate_sha", frozen?.pr_candidate_sha],
    ["manifest_ref", frozen?.manifest_ref],
    ["frozen_candidate_f_manifest_ref", frozen?.manifest_ref],
    ["frozen_candidate_f_sha", frozen?.merge_sha],
    ["deployed_product_sha256", frozen?.product_sha256],
    ["deployment.deployed_product_sha256", frozen?.product_sha256],
    ["tool_schema_version", catalog.tool_contract_version],
  ]);
  for (const key of versionKeys) pins.set(key, frozen?.[key]);
  return pins;
}

// Runs and artifacts belong to individual levels. A case may span several
// of them, so only the receipt and deployment checks can bind those IDs.
const sourceFields = new Set([
  ...sourcePins(null).keys(),
  "product_ref",
  "line_ref",
  "language_stratum",
  "repository",
  "execution",
  "executed_at",
  "environment",
  "provider_path",
  "samples",
  "case_id",
  "level",
  "evidence_class",
]);

// Only parse standalone assignments. In particular the colon in a URL
// and the equals sign inside a tool call do not introduce source claims.
function claim(entry: string) {
  const text = literal(entry.trim());
  const match = /^([a-z][\w.-]*)\s*[:=]\s*(.*)$/i.exec(text);
  if (!match || /^[a-z][\w+.-]*:\/\//i.test(text)) return;
  return { key: match[1]!.toLowerCase(), value: literal(match[2]!) };
}

function sourceField(key: string) {
  if (sourceFields.has(key)) return true;
  if (!/^[a-z][\w.-]*$/.test(key)) return false;
  return (
    /^(?:ci|workflow|pipeline|job|run|deploy(?:ed|ment)?|artifact|manifest|checkout)(?:[_.-]|$)/.test(
      key,
    ) ||
    /(?:^|[_.-])(?:ref|url|sha|sha256|id|manifest|conclusion|run|run_attempt)$/.test(
      key,
    ) ||
    /[_.-](?:workflow|pipeline|job|run)[_.-](?:number|attempt|status|result|outcome)$/.test(
      key,
    )
  );
}

// A standalone reference or CI verdict has no measured subject. Keep
// business results such as domain_workflow_trace=verified and tool calls
// intact, including their arguments and any nested results.
const workflowVerdict =
  /^(?:pass(?:ed)?|success|succeeded|completed|cancelled|neutral|timed_out|action_required|stale)$/i;
const workflowLink = /^(?:https?:\/\/|\/)?(?:[\w.-]+\/)*actions\/runs\/\S+$/i;
const reference =
  /^(?:[a-z][\w+.-]*:\/\/\S*|urn:\S+|\d+\/\d+|[a-f\d]{40}|[a-f\d]{64})$/i;

// Unwrap whole literals only. Neither a URL in a tool argument nor a
// business observation followed by a link is a standalone reference.
function literal(value: string) {
  return /^(`{1,3}|\*{1,3}|_{1,3})(.+)\1$/.exec(value)?.[2] ?? value;
}

function linkTarget(value: string) {
  const text = literal(value);
  const link = /^!?\[[^\]]*\]\((\S+?)(?:\s+"[^"]*")?\)$/.exec(text);
  const target = link?.[1] ?? text;
  return /^<([^<>]+)>$/.exec(target)?.[1] ?? target;
}

// A run and job can be cited together. Consume only a complete list of
// references and workflow conclusions. Never search prose for a verdict.
function sourceList(value: string, allowVerdict: boolean) {
  const tokens = value
    .replace(/!?\[[^\]]*\]\(\S+?(?:\s+"[^"]*")?\)/g, linkTarget)
    .replace(/\b(status|result|outcome)\s*[:=]\s*/gi, "$1=")
    .split(/\s+(?:\/|\+|->)\s+|[\s,;|→]+/)
    .filter(Boolean);
  return (
    tokens.length > 0 &&
    tokens.every((raw, index) => {
      const token = literal(raw);
      const target = linkTarget(token);
      if (reference.test(target) || workflowLink.test(target)) return true;
      if (/^#?\d+$/.test(token))
        return /^(?:run|job)$/i.test(tokens[index - 1] ?? "");
      if (/^(?:run|job)$/i.test(token)) return true;
      const field = claim(token);
      if (field && sourceField(field.key)) return true;
      return (
        allowVerdict &&
        (field
          ? /^(?:status|result|outcome)$/.test(field.key) &&
            workflowVerdict.test(field.value)
          : workflowVerdict.test(token))
      );
    })
  );
}

function sourceOnly(value: string) {
  const entry = literal(value);
  if (reference.test(entry)) return true;
  const field = claim(entry);
  if (!field)
    return sourceField(entry.toLowerCase()) || sourceList(entry, true);
  return (
    sourceField(field.key) ||
    sourceList(field.value, /^(?:status|result|outcome)$/.test(field.key))
  );
}

// A line is already an identifier. Only an explicit assignment to another
// source field can be classified by its key, never a prefix or suffix of the ID.
function validLine(value: unknown) {
  if (!known(value) || !observed(value)) return false;
  if (claim(value)) return !sourceOnly(value);
  return (
    !workflowLink.test(linkTarget(value)) &&
    !(/\s/.test(value) && sourceList(value, true))
  );
}

function allowsEnvironment(level: Level, environment: unknown) {
  if (environment === "offline") return level === "D1_contract_unit";
  if (environment === "isolated_hosted")
    return !level.startsWith("D3") && !level.startsWith("D4");
  return environment === "deployed";
}

// A shared record can describe several measurements. An explicit claim
// must be possible for this case, without binding every layer to one run.
function consistentClaim(
  key: string,
  value: string,
  record: Partial<EvidenceRecord>,
  spec: (typeof catalog.cases)[number],
) {
  const levels = required.get(spec.case_id)!;
  switch (key) {
    case "case_id":
      return value === spec.case_id;
    case "level":
      return levels.some((level) => level === value);
    case "evidence_class":
      return levels.some((level) => classes[level] === value);
    case "language_stratum":
      return value === spec.stratification.language_stratum;
    case "line_ref":
      return value === record.scope?.line_ref;
    case "environment":
      return levels.some((level) => allowsEnvironment(level, value));
    case "provider_path":
      return (
        levels.includes("D2_formal_composition_live_provider") &&
        (value === "formal_composition" || value === "audio_sip")
      );
    case "execution":
      return record.status !== "passed" || value === "measured";
    case "samples":
      return (
        record.status !== "passed" ||
        (positiveIntegerString(value) && Number.isSafeInteger(Number(value)))
      );
    default:
      return true;
  }
}

type Claim = NonNullable<ReturnType<typeof claim>>;

type Measurement = {
  field: keyof NonNullable<EvidenceRecord["observed_effects"]>;
  entries: string[];
  claims: Claim[];
  levels: Set<Level>;
  // Undefined means no primary was claimed. An empty intersection means
  // no single ledger artifact satisfies all the supplied identifiers.
  matchingArtifacts?: EvidenceArtifact[];
};

function primaryKey(key: string) {
  if (key === "artifact.sha256" || key === "artifact_sha256") return "sha256";
  if (key === "artifact.immutable_ref" || key === "artifact_ref")
    return "immutable_ref";
}

// A level or class opens a section within one observation array. Entries
// before the first header can describe the whole case. Adjacent headers
// describe one measurement, even if they contradict each other. After a
// primary, either header starts a new measurement.
function measurementClaims(
  record: Partial<EvidenceRecord>,
  levels: Level[],
  receipts: CoverageInput["receipts"],
) {
  const groups: Measurement[] = [];
  for (const field of [
    "domain_receipts_verified",
    "tool_calls_observed",
    "negative_assertions_checked",
    "dialogue_summary",
    "media_and_handoff_verified",
  ] as const) {
    const values = record.observed_effects?.[field];
    let group: Measurement | undefined;
    let inHeader = false;
    for (const entry of Array.isArray(values) ? values : [values]) {
      if (typeof entry !== "string") continue;
      const parsed = claim(entry);
      const header =
        parsed?.key === "level" || parsed?.key === "evidence_class";
      // A run between complementary headers is not a second primary.
      if (
        header &&
        !inHeader &&
        group &&
        (!group.levels.size ||
          group.claims.some(({ key }) => key === parsed.key || primaryKey(key)))
      )
        group = undefined;
      inHeader = header;
      if (!group) {
        group = { field, entries: [], claims: [], levels: new Set() };
        groups.push(group);
      }
      group.entries.push(entry);
      if (!parsed) continue;
      group.claims.push(parsed);
      const { key, value } = parsed;
      if (header) {
        for (const level of levels)
          if ((key === "level" ? level : classes[level]) === value)
            group.levels.add(level);
      }
      const part = primaryKey(key);
      if (!part) continue;
      const artifacts = Array.isArray(record.artifacts) ? record.artifacts : [];
      group.matchingArtifacts = (group.matchingArtifacts ?? artifacts).filter(
        (artifact) => artifact?.[part] === value,
      );
      for (const receipt of receipts)
        if (receipt.artifact?.[part] === value) group.levels.add(receipt.level);
      // Dropping a receipt cannot erase a uniquely attributable ledger
      // artifact. Only explicit primary keys participate, never raw audio
      // or other attachment fields.
      for (const artifact of artifacts) {
        if (artifact?.[part] !== value) continue;
        const possible = levels.filter((level) =>
          kinds[level].includes(artifact.kind),
        );
        if (possible.length === 1) group.levels.add(possible[0]!);
      }
    }
  }
  return groups;
}

// A matching ref or digest binds the whole section, including conflicting
// claims. Only a resolved alternative primary, a distinct D2 path or a
// different test run can separate an unfamiliar primary from this attempt.
function appliesToAttempt(group: Measurement, receipt: LevelReceipt | NonPass) {
  const { levels, claims, matchingArtifacts } = group;
  if (levels.size && !levels.has(receipt.level)) return false;
  if (levels.size && matchingArtifacts) {
    if (
      claims.some(({ key, value }) => {
        const part = primaryKey(key);
        return part && receipt.artifact?.[part] === value;
      })
    )
      return true;
    if (matchingArtifacts.some((a) => kinds[receipt.level].includes(a.kind)))
      return false;
    if (
      receipt.level === "D2_formal_composition_live_provider" &&
      receipt.provider_path
    ) {
      const paths = claims.filter(({ key }) => key === "provider_path");
      if (
        paths.length &&
        paths.every(
          ({ value }) =>
            (value === "audio_sip" || value === "formal_composition") &&
            value !== receipt.provider_path,
        )
      )
        return false;
    }
  }
  const runs = claims.filter(({ key }) => key === "run_id");
  return (
    !runs.length ||
    runs.some(
      ({ value }) => !positiveIntegerString(value) || value === receipt.run_id,
    )
  );
}

function measurementGaps(
  groups: Measurement[],
  receipt: LevelReceipt | NonPass,
  pins: ReadonlyMap<string, string | undefined>,
) {
  const gaps: string[] = [];
  const resultGaps: string[] = [];
  const verdicts: EvidenceStatus[] = [];
  const unique = required.get(receipt.case_id)!.length === 1;
  for (const group of groups) {
    const { claims, levels } = group;
    const bound = levels.has(receipt.level);
    // All declared selectors must agree. Reject both sides of a cross-use
    // even when one receipt's ref and the other's digest each exist.
    if (bound && levels.size > 1) gaps.push("artifact_binding");
    if (!appliesToAttempt(group, receipt)) continue;
    const primary = bound && group.matchingArtifacts !== undefined;
    const deploymentBound =
      bound ||
      unique ||
      claims.some(
        ({ key, value }) =>
          (key === "deployment.run_id" || key === "deployment_run_id") &&
          value === receipt.deployment?.run_id,
      );
    for (const { key, value } of claims) {
      // A business operation may legitimately fail. Only interpret explicit
      // measurement verdicts, never an embedded tool or handoff outcome.
      if (
        (key === "human_rater_verdict" &&
          receipt.level === "D3_human_audio_stratified") ||
        ((bound || unique) &&
          (key === "status" ||
            key === "result" ||
            key === "outcome" ||
            key === "execution"))
      ) {
        if (
          /^(?:not[ _-]?(?:run|executed|checked|verified)|skip(?:ped)?|preflight)$/i.test(
            value,
          )
        )
          verdicts.push("not_run");
        else if (/^blocked$/i.test(value)) verdicts.push("blocked");
        else if (/^(?:fail(?:ed|ure)?|false)$/i.test(value))
          verdicts.push("failed");
        else if (!observed(value)) resultGaps.push(key);
      }
      if (
        key === "environment" &&
        (bound || unique) &&
        receipt.environment !== undefined &&
        value !== receipt.environment
      )
        gaps.push(key);
      // Optional deployment versions are pinned even when the short
      // receipt omits them. checkDeployment checks the readback against F.
      if (deploymentBound && key.startsWith("deployment.")) {
        const name = key.slice("deployment.".length);
        if (
          !receipt.deployment ||
          (pins.has(name) && value !== pins.get(name)) ||
          (name === "product_ref" && value !== receipt.product_ref)
        )
          gaps.push("deployment");
      }
      // checkDeployment verifies these two receipt values against the
      // independent product-scoped readback, separately from F and test run.
      if (
        deploymentBound &&
        (((key === "deployment.run_id" || key === "deployment_run_id") &&
          value !== receipt.deployment?.run_id) ||
          ((key === "deployed_sha" || key === "deployment.deployed_sha") &&
            value !== receipt.deployment?.deployed_sha))
      )
        gaps.push("deployment");
      if (!bound) continue;
      const part = primaryKey(key);
      if (
        (part && receipt.artifact?.[part] !== value) ||
        ((key === "artifact.kind" || key === "artifact_kind") &&
          receipt.artifact?.kind !== value)
      )
        // An unresolved primary blocks credit, but does not change the
        // frozen source of an explicitly scoped non-run or failure.
        resultGaps.push("artifact_binding");
      // A layer count may aggregate several runs. A primary's count may not.
      if (
        key === "samples" &&
        (!positiveIntegerString(value) ||
          !Number.isSafeInteger(Number(value)) ||
          (primary && Number(value) !== receipt.samples))
      )
        resultGaps.push(key);
      if (
        key === "execution" &&
        value !== receipt.execution &&
        !unmeasured.test(value)
      )
        resultGaps.push(key);
      if (key === "provider_path" && value !== receipt.provider_path)
        gaps.push(key);
      if (key === "run_id" && value !== receipt.run_id) gaps.push(key);
    }
  }
  return { gaps, resultGaps, verdicts };
}

function recordSourceGaps(
  record: Partial<EvidenceRecord>,
  groups: Measurement[],
  frozen: Freeze | null,
  pins: ReadonlyMap<string, string | undefined>,
  productRef: string | undefined,
  spec: (typeof catalog.cases)[number],
) {
  const gaps: string[] = [];
  const executed =
    record.status === "passed" ||
    record.status === "failed" ||
    record.executed_at != null ||
    record.observed_effects != null ||
    !!record.artifacts?.length ||
    !!record.evidence_levels?.length;
  const matches = (
    value: string | null | undefined,
    expected: string | undefined,
  ) =>
    (!executed && value == null) ||
    (expected !== undefined && value === expected);
  if (!matches(record.candidate_sha, frozen?.merge_sha))
    gaps.push("candidate_sha");
  for (const { claims, levels } of groups) {
    for (const { key, value } of claims) {
      if (
        levels.size &&
        (key.startsWith("deployment.") ||
          ["samples", "environment", "execution", "provider_path"].includes(
            key,
          ))
      )
        continue;
      if (
        (pins.has(key) && value !== pins.get(key)) ||
        (key === "product_ref" && value !== productRef) ||
        !consistentClaim(key, value, record, spec)
      )
        gaps.push(key);
    }
  }
  const scope = record.scope;
  if (
    !matches(scope?.language_stratum, spec.stratification.language_stratum) ||
    !matches(scope?.product_ref, productRef) ||
    !matches(scope?.tool_schema_version, catalog.tool_contract_version) ||
    !matches(
      scope?.provider_profile_version,
      frozen?.provider_profile_version,
    ) ||
    !matches(scope?.prompt_version, frozen?.prompt_version)
  )
    gaps.push("scope");
  return gaps;
}

function recordGaps(
  spec: (typeof catalog.cases)[number],
  record: EvidenceRecord,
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
  const { reviewer, observed_effects: effects } = record;
  if (
    !reviewer ||
    !known(reviewer.reviewer_id) ||
    !(Date.parse(reviewer.reviewed_at) >= Date.parse(record.executed_at!))
  )
    gaps.push("reviewer");
  if (
    !observedEffect(effects?.dialogue_summary) ||
    effects?.discrepancies.length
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

const unmeasured =
  /^(?:not[ _-]?(?:run|executed|checked|verified|required)|skip(?:ped)?|preflight|simulated|dry[ _-]?run|mock(?:ed)?|in_memory_only)$/i;

// A simple key=value verdict may contain nested business outcomes
// (e.g. one loser in a CAS race). Only inspect the top-level result.
function observed(value: unknown) {
  if (!known(value)) return false;
  const result = claim(value)?.value ?? literal(value);
  return (
    known(result) &&
    !unmeasured.test(result) &&
    !/^(?:blocked|fail(?:ed|ure)?|false)$/i.test(result)
  );
}

function observedTool(entry: string) {
  // A tool can genuinely return a denial or a failed business operation.
  // Only an explicit non-execution invalidates that call here.
  const call = /^([\w.-]+)\(.*\)\s*=\s*(.*)$/.exec(literal(entry));
  if (!call) return observed(entry);
  if (!known(entry)) return false;
  const outcome = literal(call[2]!);
  // voiceOperationReceiptViewSchema permits these intermediate states.
  // The terminal receipt is adjudicated separately by the owner.
  if (
    call[1] === "get_operation_status" &&
    (outcome === "pending" || outcome === "unknown")
  )
    return true;
  return known(outcome) && !unmeasured.test(outcome);
}

// Source pins are checked separately. They cannot establish that a tool,
// negative assertion or business effect was observed.
function observedEffect(value: unknown) {
  return typeof value === "string" && !sourceOnly(value) && observed(value);
}

function observations(
  values: string[] | undefined,
  check: (entry: string) => boolean = observed,
) {
  return !!values?.some((entry) => !sourceOnly(entry)) && values.every(check);
}

// These fields describe business outcomes, not test verdicts. Leave their
// validity to reconcileEvidenceBatch, whose veto applies to every level.
const callOutcomes = new Set([
  "operation_terminal_receipt",
  "preserved_late_receipt_in_agent_ui",
  "scope_escalation_denial",
  "callback_receipt_or_rejection",
]);

function ownerAdjudicatesOutcome(
  spec: (typeof catalog.cases)[number],
  entry: string,
) {
  if (spec.full_acceptance_owner !== TELEPHONY_OWNER_TASK_ID) return false;
  if (/^real_media_activation_ack=\s*false\s*$/.test(entry))
    return spec.critical_evidence_keys.includes("missing_activation_ack_log");
  const key = /^(\w+)=\s*(?:failed|blocked)\s*$/.exec(entry)?.[1];
  return (
    !!key && callOutcomes.has(key) && spec.critical_evidence_keys.includes(key)
  );
}

// The schema allows empty arrays on e.g. a cleanup audit. Require actual
// observations on the layer exercising the tool or checking its effects.
function effectGaps(
  spec: (typeof catalog.cases)[number],
  level: Level,
  receipt: LevelReceipt | NonPass | undefined,
  groups: Measurement[],
  media: string | null | undefined,
) {
  // Share only unscoped observations. A section of source pins alone
  // cannot borrow another layer's result or spread its non-execution.
  const entriesFor = (field: Measurement["field"]) =>
    groups.flatMap((group) =>
      group.field === field &&
      (receipt ? appliesToAttempt(group, receipt) : !group.levels.size)
        ? group.entries
        : [],
    );
  const db = level === "D1_real_db";
  const provider = level === "D2_formal_composition_live_provider";
  // Both D3 measurements share the cohort's tool trace and sample receipts.
  // LangGeoQA still decides strata, audio provenance, consent and ratings.
  const cohort =
    level.startsWith("D3_") &&
    spec.stratification.language_stratum === "multi_stratum_cohort";
  const { expected_tools, expected_proposal_effects } =
    spec.reproducible_inputs;
  const gaps: string[] = [];
  if (!observations(entriesFor("negative_assertions_checked")))
    gaps.push("observed_effects.negative_assertions_checked");
  const tools = entriesFor("tool_calls_observed");
  if (
    (db || provider || cohort) &&
    expected_tools.length &&
    (!observations(tools, observedTool) ||
      (cohort &&
        !expected_tools.every((name) =>
          tools.some(
            (entry) => literal(entry).split(/[(:=]/, 1)[0]!.trim() === name,
          ),
        )))
  )
    gaps.push("observed_effects.tool_calls_observed");
  const keys = spec.critical_evidence_keys;
  // When the required hosted DB has no separate D1 audit, D2 must
  // account for its observation, even for an unchanged order or empty
  // queue. A dedicated D1 does not replace a D2 confirmation receipt.
  const needsReceipt =
    db ||
    cohort ||
    (provider &&
      spec.required_environment.database.startsWith("hosted_postgres") &&
      !spec.required_evidence_levels.includes("D1_real_db")) ||
    (provider &&
      (keys.includes("domain_service_invocation_proof") ||
        keys.includes("restored_snapshot_and_receipts") ||
        (expected_proposal_effects.length > 0 &&
          expected_tools.includes("respond_to_confirmation"))));
  // A hosted migration rehearsal is itself the DB scenario. Its label
  // neither invalidates nor replaces the measured reconciliation results.
  const domain = entriesFor("domain_receipts_verified").filter(
    (entry) =>
      level === "D3_human_audio_stratified" ||
      claim(entry)?.key !== "human_rater_verdict",
  );
  const receipts =
    db &&
    spec.stratification.task_types.includes("db_migration_dry_run_and_backfill")
      ? domain.filter((entry) => {
          const field = claim(entry);
          return (
            field?.key !== "migration" || !/^dry[ _-]?run$/i.test(field.value)
          );
        })
      : domain;
  if (
    needsReceipt &&
    !observations(
      receipts,
      // A zero receipt is absent. A zero count (e.g. no duplicates) can
      // still be a valid observation.
      (entry) => {
        const field = claim(entry);
        if (
          literal(entry) === "0" ||
          (field?.value === "0" &&
            /^(?:(?:\w+_)?receipt|domain_service_invocation_proof)$/.test(
              field.key,
            ))
        )
          return false;
        return observed(entry) || ownerAdjudicatesOutcome(spec, entry);
      },
    )
  )
    gaps.push("observed_effects.domain_receipts_verified");
  const needsMedia =
    level === "D3_live_telephony_pstn" ||
    level === "D4_pilot_cutover" ||
    (provider &&
      (keys.includes("barge_in_and_playback_timeline") ||
        keys.includes("connection_generation_transition")));
  // In the telephony schema this is the withdrawn handoff state. The
  // owner still vetoes incompatible bridge, takeover or callback evidence.
  const withdrawn =
    spec.full_acceptance_owner === TELEPHONY_OWNER_TASK_ID &&
    media === "status=cancelled";
  if (needsMedia && !withdrawn && !observedEffect(media))
    gaps.push("observed_effects.media_and_handoff_verified");
  return gaps;
}

// The deploy commit may differ from F for identical product bytes. Any
// separately reported build and freeze identities must still agree with F.
function deploymentMatchesFreeze(source: Deployment, frozen: Freeze) {
  return (
    source.deployed_product_sha256 === frozen.product_sha256 &&
    (source.product_sha256 === undefined ||
      source.product_sha256 === frozen.product_sha256) &&
    (source.merge_sha === undefined || source.merge_sha === frozen.merge_sha) &&
    (source.pr_candidate_sha === undefined ||
      source.pr_candidate_sha === frozen.pr_candidate_sha) &&
    (source.manifest_ref === undefined ||
      source.manifest_ref === frozen.manifest_ref)
  );
}

function checkDeployment(
  input: CoverageInput,
  receipt: LevelReceipt | NonPass,
) {
  const { level, environment, deployment } = receipt;
  const { frozen } = input;
  if (environment !== "deployed")
    return !deployment && allowsEnvironment(level, environment);
  if (
    !deployment ||
    !positiveIntegerString(deployment.run_id) ||
    !commit(deployment.deployed_sha) ||
    !frozen ||
    !deploymentMatchesFreeze(deployment, frozen)
  )
    return false;
  const matches = input.deployments?.filter(
    (d) =>
      d.run_id === deployment.run_id && d.product_ref === receipt.product_ref,
  );
  const readback = matches?.length === 1 ? matches[0] : undefined;
  if (
    !readback ||
    !deploymentMatchesFreeze(readback, frozen) ||
    readback.candidate_sha !== frozen.merge_sha ||
    readback.deployed_sha !== deployment.deployed_sha ||
    (deployment.candidate_sha !== undefined &&
      deployment.candidate_sha !== readback.candidate_sha) ||
    (deployment.product_ref !== undefined &&
      deployment.product_ref !== readback.product_ref) ||
    versionKeys.some(
      (key) =>
        key !== "product_sha256" &&
        (readback[key] !== frozen[key] ||
          (deployment[key] !== undefined && deployment[key] !== readback[key])),
    )
  )
    return false;
  return (
    level !== "D4_pilot_cutover" ||
    (input.cutover?.run_id === deployment.run_id &&
      input.cutover.deployed_sha === deployment.deployed_sha)
  );
}

// Primary evidence only. A workflow summary may accompany a provider trace,
// but cannot supply the trace or the DB readback. Other attachments remain
// available to the owner validators (including the shared A07/A08 workflow).
const kinds: Record<Level, EvidenceArtifact["kind"][]> = {
  D1_contract_unit: ["static_audit_report", "hosted_workflow_run"],
  D1_real_db: ["db_receipt_snapshot"],
  D2_formal_composition_live_provider: ["tool_execution_trace"],
  D3_live_telephony_pstn: ["controlled_audio_recording", "media_handoff_proof"],
  D3_human_audio_stratified: ["human_rater_sheet"],
  D4_pilot_cutover: ["static_audit_report"],
};

// A non-run need not have a checkout, workflow or deployment. If supplied,
// its provenance is still binding, including on conflicting submissions.
function receiptSourceGaps(
  input: CoverageInput,
  r: LevelReceipt | NonPass,
  frozen: Freeze | null,
  productRef: string | undefined,
) {
  const gaps: string[] = [];
  const executed =
    r.status === "passed" ||
    r.status === "failed" ||
    r.execution === "measured" ||
    r.run_id !== undefined ||
    r.artifact !== undefined ||
    r.audio !== undefined ||
    r.deployment !== undefined;
  const matches = (value: string | undefined, expected: string | undefined) =>
    (!executed && value === undefined) ||
    (expected !== undefined && value === expected);
  if (
    !matches(r.candidate_sha, frozen?.merge_sha) ||
    !matches(r.pr_candidate_sha, frozen?.pr_candidate_sha) ||
    (r.merge_sha !== undefined && r.merge_sha !== frozen?.merge_sha) ||
    (r.manifest_ref !== undefined && r.manifest_ref !== frozen?.manifest_ref) ||
    !matches(r.checkout_sha, frozen?.merge_sha) ||
    !matches(r.product_ref, productRef) ||
    !versionKeys.every((key) => matches(r[key], frozen?.[key])) ||
    // readEvents verifies each D4 event and workflow against this run.
    (r.level === "D4_pilot_cutover" &&
      !matches(r.run_id, input.cutover?.run_id)) ||
    (executed && !positiveIntegerString(r.run_id ?? ""))
  )
    gaps.push("source");
  if (executed && !checkDeployment(input, r)) gaps.push("deployment");
  return gaps;
}

// Language QA binds the PSTN measurement to media, while recordings are
// inputs or rated outputs. The call verifier pins the actual bridge bytes.
// Without a pin, a choice among multiple recordings is unresolved.
function phonePrimary(
  record: EvidenceRecord,
  member: EvidenceArtifact,
  calls: CoverageInput["calls"],
) {
  if (record.full_acceptance_owner === "VCS-LANGGEOQA-001")
    return member.kind === "media_handoff_proof";
  const telephony = record.full_acceptance_owner === TELEPHONY_OWNER_TASK_ID;
  // A bridge may have its own bidirectional recording. Before that,
  // the retained raw recording is the one named by the queue evidence.
  const call = telephony ? calls?.[record.case_id] : undefined;
  if (telephony) {
    // Only a connected status invokes the owner's bridge checks by itself.
    // An extra receipt on a queued call cannot change the primary.
    const ref =
      record.observed_effects?.media_and_handoff_verified === "status=connected"
        ? receiptValues(record, "bidirectional_audio_recording_ref").at(-1)
        : receiptValues(record, "raw_audio_ref").at(-1);
    if (
      ref !== undefined &&
      (member.kind !== "controlled_audio_recording" ||
        (ref !== member.immutable_ref &&
          ref !== "voice-evidence://controlled/sha256/" + member.sha256))
    )
      return false;
  }
  if (call)
    return (
      member.kind === "controlled_audio_recording" &&
      call.tier === "D3_live_telephony_pstn" &&
      // The owner checks bridge and lease requirements when connected.
      // A queued call still needs an attributable independent digest.
      call.sameCase === true &&
      call.sameCandidateSha === true &&
      call.sameAttempt === true &&
      call.independentlyReviewed === true &&
      call.recordingDigestMatches === true &&
      member.sha256 === call.expectedRecordingSha256
    );
  return record.artifacts.filter((a) => a.kind === member.kind).length === 1;
}

function receiptGaps(
  r: LevelReceipt,
  record: EvidenceRecord | undefined,
  calls: CoverageInput["calls"],
  geoLevels: ReadonlyMap<string, readonly string[]>,
) {
  const gaps: string[] = [];
  if (
    r.execution !== "measured" ||
    !Number.isSafeInteger(r.samples) ||
    r.samples <= 0
  )
    gaps.push("execution");
  if (r.evidence_class !== classes[r.level]) gaps.push("class");
  const a = r.artifact;
  const member = record?.artifacts.find(
    (item) => item.immutable_ref === a?.immutable_ref,
  );
  if (
    !a ||
    !record ||
    !member ||
    member.sha256 !== a.sha256 ||
    member.kind !== a.kind ||
    !kinds[r.level].includes(a.kind) ||
    (record.full_acceptance_owner === "VCS-LANGGEOQA-001" &&
      !geoLevels
        .get(projectionKey(r.case_id, a.kind, a.immutable_ref))
        ?.includes(r.level)) ||
    (r.level === "D3_live_telephony_pstn" &&
      !phonePrimary(record, member, calls)) ||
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

function indexBy<T>(items: readonly T[], key: (item: T) => string | undefined) {
  const index = new Map<string | undefined, T[]>();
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
  const pins = sourcePins(frozen);
  if (!frozen) issues.push("freeze");
  const rows = indexBy(ledger.records, (raw) => {
    const id = (raw as { case_id?: unknown } | null)?.case_id;
    if (typeof id === "string" && required.has(id)) return id;
    issues.push("unexpected_record");
    return "";
  });
  // A shared workflow attachment is legitimate only with one digest.
  // A malformed row can still contradict an otherwise valid claim.
  const artifacts = ledger.records.flatMap((raw) => {
    const claims = (raw as Partial<EvidenceRecord> | null)?.artifacts;
    return Array.isArray(claims)
      ? claims.filter(
          (a) =>
            typeof a?.immutable_ref === "string" &&
            typeof a.sha256 === "string",
        )
      : [];
  });
  const attachments = indexBy(artifacts, (a) => a.immutable_ref);
  // Only a primary must be unique. Index the ledger independently so
  // omitting a receipt cannot free its bytes for a different obligation.
  const ledgerHashes = indexBy(artifacts, (a) => a.sha256);
  const conflicts = new Set<string>();
  for (const [ref, group] of attachments)
    if (ref && new Set(group.map((a) => a.sha256)).size > 1) conflicts.add(ref);
  const { gaps: checks, geoLevels } = ownerChecks(input, frozen);
  const audio = reconcileMilestoneEvidence(
    loadCaseMap(),
    input.audioAttempts ?? [],
  );
  const audioByCase = new Map(audio.cases.map((c) => [c.caseId, c.byScope]));
  const audioRejected = audio.rejected.map(({ index, path, code }) => ({
    index,
    path,
    code,
  }));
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
    const productFor = (ref: string | null | undefined) =>
      productScope(spec, frozen, ref, input.cutover);
    const levels = required.get(case_id)!;
    const caseReceipts = levels.flatMap(
      (level) => groups.get(case_id + "/" + level) ?? [],
    );
    const observations = matches.map((raw) => {
      const r = raw as Partial<EvidenceRecord>;
      const claims = measurementClaims(r, levels, caseReceipts);
      return {
        claims,
        status: statusOf(r.status),
        levels: Array.isArray(r.evidence_levels) ? r.evidence_levels : [],
        gaps: recordSourceGaps(
          r,
          claims,
          frozen,
          pins,
          productFor(r.scope?.product_ref),
          spec,
        ),
      };
    });
    const statuses = observations.map((o) => o.status);
    const row = matches.length === 1 ? matches[0] : undefined;
    const gaps = row
      ? recordErrors(row)
      : [matches.length ? "duplicate_record" : "missing_record"];
    const record = gaps.length ? undefined : (row as EvidenceRecord);
    gaps.push(...new Set(observations.flatMap((o) => o.gaps)));
    if (record) gaps.push(...recordGaps(spec, record, input.store));
    if (record?.artifacts.some((a) => conflicts.has(a.immutable_ref)))
      gaps.push("conflicting_ref");
    const ownerGaps =
      checks.get(case_id) ??
      (owner === "VCS-RELEASE-001" ? ["cutover_pins"] : []);
    const items = levels.map((level) => {
      const id = case_id + "/" + level;
      const entries = groups.get(id) ?? [];
      const receiptStatuses = entries.map((e) => statusOf(e.status));
      const source = entries.length === 1 ? entries[0] : undefined;
      const missing = [...gaps, ...ownerGaps];
      if (record?.status === "passed") {
        if (
          level === "D3_live_telephony_pstn" &&
          !validLine(record.scope.line_ref)
        )
          missing.push("scope.line_ref");
        missing.push(
          ...effectGaps(
            spec,
            level,
            source,
            observations[0]!.claims,
            record.observed_effects?.media_and_handoff_verified,
          ),
        );
      }
      if (!record?.evidence_levels.includes(level))
        missing.push("missing_level");
      // Keep every formal attempt under its own SHA/profile/scope, even
      // without a receipt. Only a matching latest attempt can adjudicate
      // an Audio-SIP submission. History cannot veto a separate D2 path.
      const audioScopes =
        level === "D2_formal_composition_live_provider"
          ? (audioByCase.get(case_id) ?? [])
          : [];
      const matchedAudio = new Set<EvidenceStatus>();
      const measurementStatuses: EvidenceStatus[] = [];
      // A case verdict vetoes credit globally, but a failure is attributable
      // to a particular layer only when the ledger singles it out. An empty
      // initial not_run record explicitly covers the entire case.
      const levelStatuses = observations.filter(({ levels, status }) =>
        status === "not_run"
          ? !levels.length || levels.includes(level)
          : levels.length === 1 && levels[0] === level,
      );
      const reported = levelStatuses
        .filter((o) => !o.gaps.length)
        .map((o) => o.status);
      let skipped = false;
      for (const entry of entries) {
        const productRef = productFor(
          record?.scope.product_ref ?? entry.product_ref,
        );
        const sourceGaps = receiptSourceGaps(input, entry, frozen, productRef);
        if (record) {
          const measurement = measurementGaps(
            observations[0]!.claims,
            entry,
            pins,
          );
          sourceGaps.push(...measurement.gaps);
          // A bad sample count vetoes credit without changing which
          // execution reported a failure or non-run.
          missing.push(...measurement.resultGaps);
          measurementStatuses.push(...measurement.verdicts);
          for (const verdict of measurement.verdicts) {
            missing.push("measurement." + verdict);
            if (!sourceGaps.length && !observations[0]!.gaps.length)
              reported.push(verdict);
          }
        }
        missing.push(...sourceGaps);
        const current = !sourceGaps.length;
        if (current) {
          reported.push(statusOf(entry.status));
          skipped ||=
            entry.execution === "skipped" || entry.execution === "preflight";
        }
        if (
          level === "D2_formal_composition_live_provider" &&
          entry.provider_path === "audio_sip"
        ) {
          const check = audioChecks(audioScopes, entry);
          if (check.status) matchedAudio.add(check.status);
          if (current) reported.push(check.status);
          missing.push(...check.gaps);
          if (audioRejected.length) missing.push("audio.rejected");
        }
      }
      const audioStatus =
        matchedAudio.size === 1 ? [...matchedAudio][0]! : null;
      if (!source)
        missing.push(entries.length ? "duplicate_receipt" : "missing_receipt");
      else if (source.status !== "passed")
        missing.push("receipt." + (statusOf(source.status) ?? "invalid"));
      else {
        missing.push(...receiptGaps(source, record, input.calls, geoLevels));
        if (
          refs.get(source.artifact?.immutable_ref)?.length !== 1 ||
          hashes.get(source.artifact?.sha256)?.length !== 1 ||
          (ledgerHashes.get(source.artifact?.sha256)?.length ?? 0) > 1
        )
          missing.push("reused_artifact");
        if (level === "D2_formal_composition_live_provider") {
          if (
            source.provider_path !== "audio_sip" &&
            (source.provider_path !== "formal_composition" ||
              source.audio !== undefined)
          )
            missing.push("provider_path");
        } else if (
          source.audio !== undefined ||
          source.provider_path !== undefined
        )
          missing.push("audio.level");
      }
      const verified = !missing.length;
      const unexecuted = skipped || reported.includes("not_run");
      // An aggregate pass cannot overrule a measured negative. Conflicting
      // peer submissions or different negative verdicts have no winner.
      const negative = new Set(reported.filter((s) => s && s !== "passed"));
      const conflict =
        new Set(levelStatuses.map((o) => o.status)).size > 1 ||
        new Set(receiptStatuses).size > 1 ||
        matchedAudio.size > 1 ||
        negative.size > 1;
      return {
        id,
        level,
        receiptStatuses,
        measurementStatuses,
        audioStatus,
        audioScopes,
        audioStatuses: audioScopes.flatMap((scope) =>
          scope.attempts.map((a) => a.formalStatus),
        ),
        unexecuted,
        verified,
        gaps: [...new Set(missing)],
        status: verified
          ? "verified"
          : conflict
            ? "unknown"
            : ([...negative][0] ?? "unknown"),
        pr_candidate_sha: source?.pr_candidate_sha ?? null,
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
    audioRejected,
    // Preserve the run-level projection separately from the D2 case fan-out.
    audioCostScopes: audio.scopeReports.map(
      ({ candidateSha, profile, scopeSha256, runCosts }) => ({
        candidateSha,
        profile,
        scopeSha256,
        runCosts,
      }),
    ),
    unresolved,
    verified: items.length - unresolved.length,
    unexecuted: items.filter((i) => i.unexecuted).map((i) => i.id),
    full_acceptance_pass_credit: false as const,
    full_service_still_unverified: true as const,
  };
}
