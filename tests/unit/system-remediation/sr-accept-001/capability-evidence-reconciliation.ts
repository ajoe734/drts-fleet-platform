import fs from "node:fs";
import path from "node:path";

/** SR-ACCEPT-001-DEV-3: offline, read-only preflight for the parent acceptance.
 * Input contains only redacted references/identifiers; this never reads board secrets,
 * contacts a provider, or treats the historical readiness snapshot as live evidence.
 */
export type TaskSnapshot = {
  id: string;
  status: string;
  owner: string;
  reviewer: string;
  mutates_canonical: boolean;
  candidate_sha?: string;
  reviewed_sha?: string;
  ci_sha?: string;
  ci_status?: string;
  ci_run_url?: string;
  merge_sha?: string;
  /** Redacted PR/merge receipt explicitly binding the candidate to the merge. */
  merged_candidate_sha?: string;
  merge_evidence_ref?: string;
  acceptance_evidence?: Record<
    string,
    {
      evidence_ref: string;
      task_candidate_sha: string;
      merge_sha: string;
      system_sha: string;
    }
  >;
  required_acceptance?: readonly string[];
};
export type Receipt = {
  subject_id: string;
  task_id: string;
  /** Full-system candidate/deployment version, never the historical audit SHA. */
  system_sha: string;
  /** Version of the verification task whose evidence is cited. */
  task_candidate_sha: string;
  status: "passed" | "failed" | "skipped" | "not_applicable";
  sample_count: number;
  evidence_ref: string;
  /** An opaque, redacted canonical resource/readback locator, not credentials/PII. */
  readback_ref?: string | undefined;
  exclusion_reason?: string | undefined;
  exclusion_source?: string | undefined;
};
export type Inputs = {
  system_sha: string;
  tasks: TaskSnapshot[];
  receipts: Receipt[];
};
export type Row = {
  id: string;
  kind: "capability" | "issue";
  implementation_tasks: string[];
  verification_tasks: string[];
  source_refs: string[];
  missing: string[];
  passed: boolean;
};
export type Result = { rows: Row[]; invalid: string[]; passed: boolean };

type Capability = {
  ID: string;
  "能力／應完成工作": string;
  狀態: string;
  目前證據與限制: string;
  "缺口／下一個驗收條件": string;
  "需求／證據": string;
};
type Issue = { 編號?: string; ID?: string };
type Coverage = Record<
  string,
  {
    capability: string;
    state_at_audit: string;
    implementation_tasks: string[];
    verification_tasks: string[];
    source_refs: string[];
  }
>;
export type TaskAuthority = {
  /** Current canonical task record, projected without secrets or mutable receipt fields. */
  required_acceptance: readonly string[];
  mutates_canonical: boolean;
};
export type TaskAuthorityProjection = Readonly<Record<string, TaskAuthority>>;
export type Sources = {
  capabilities: Capability[];
  findings: Issue[];
  newGaps: Issue[];
  coverage: Coverage;
  /** Independently obtained current task projection; never derive from receipt snapshots or initial manifests. */
  taskAuthority: TaskAuthorityProjection;
  /** Immutable audit boundary from source/README.md, never an input receipt. */
  historicalAuditSha: string;
};

/** Caller supplies a fresh, read-only projection of canonical task records (including archived tasks).
 * No implicit manifest fallback: unknown tasks fail closed. Never pass input.tasks as authority.
 */
export function loadSources(
  taskAuthority: TaskAuthorityProjection,
  root = path.resolve(__dirname, "../../../.."),
): Sources {
  const base = path.join(root, "docs/04-uat/system-remediation-20260906");
  const read = (name: string) =>
    JSON.parse(fs.readFileSync(path.join(base, name), "utf8")) as unknown;
  const auditSource = fs.readFileSync(
    path.join(base, "source/README.md"),
    "utf8",
  );
  const historicalAuditSha = auditSource.match(
    /audit deployed SHA[：:]\s*([a-f0-9]{40})/i,
  )?.[1];
  if (!historicalAuditSha)
    throw new Error("historical audit boundary missing from source/README.md");
  return {
    capabilities: read("source/capabilities.json") as Capability[],
    findings: read("source/findings.json") as Issue[],
    newGaps: read("source/new-gaps.json") as Issue[],
    coverage: read("coverage.json") as Coverage,
    taskAuthority,
    historicalAuditSha,
  };
}

const sha = /^[a-f0-9]{40}$/;
const validSha = (value: unknown): value is string =>
  typeof value === "string" && sha.test(value) && value !== "0".repeat(40);
// Only exact explicit markers are invalid: opaque redacted references remain valid.
const placeholderRefs = new Set([
  "todo",
  "tbd",
  "tba",
  "pending",
  "none",
  "n/a",
  "na",
  "not_applicable",
  "not applicable",
  "readiness-report",
  "unconfirmed",
  "placeholder",
  "待補",
  "待定",
  "待驗",
]);
const evidenceRef = (value: unknown): value is string =>
  nonempty(value) && !placeholderRefs.has(value.trim().toLowerCase());
// Match the orchestrator's known agents; reject nonstandard names rather than
// treating unrecognized spellings/legacy aliases as distinct reviewers.
const knownAgents = new Set([
  "claude",
  "claude2",
  "gemini",
  "gemini2",
  "codex",
  "codex2",
  "copilot",
  "pi",
]);
const agentIdentity = (name: unknown) =>
  typeof name === "string" && knownAgents.has(name.trim().toLowerCase())
    ? name.trim().toLowerCase()
    : null;
const nonempty = (s: unknown): s is string =>
  typeof s === "string" && s.trim().length > 0;
const unique = (ids: readonly string[], label: string, invalid: string[]) => {
  for (const id of new Set(ids.filter((x, i) => ids.indexOf(x) !== i)))
    invalid.push(`${label}:duplicate:${id}`);
};

/** Requires explicit receipts for *each* verification task, even without an implementation task. */
export function reconcileEvidence(sources: Sources, input: Inputs): Result {
  const invalid: string[] = [];
  const validSystem =
    validSha(input.system_sha) &&
    validSha(sources.historicalAuditSha) &&
    input.system_sha !== sources.historicalAuditSha;
  if (!validSystem) invalid.push("system:invalid_sha");
  const capIds = sources.capabilities.map((c) => c.ID);
  const issues = [...sources.findings, ...sources.newGaps];
  const issueIds = issues.map((i) => i.編號 ?? i.ID ?? "");
  unique(capIds, "capability", invalid);
  unique(issueIds, "issue", invalid);
  if (
    capIds.length !== 134 ||
    capIds.some((id, i) => id !== `C${String(i + 1).padStart(3, "0")}`)
  )
    invalid.push("capability:incomplete_source");
  if (
    sources.findings.length !== 30 ||
    sources.newGaps.length !== 14 ||
    issueIds.some(
      (id, i) =>
        id !==
        `${i < 30 ? "R" : "N"}${String(i < 30 ? i + 1 : i - 29).padStart(2, "0")}`,
    )
  )
    invalid.push("issue:incomplete_source");
  const coverageIds = Object.keys(sources.coverage);
  if (
    coverageIds.length !== 134 ||
    coverageIds.some((id) => !capIds.includes(id))
  )
    invalid.push("coverage:incomplete_or_unknown");
  const taskMap = new Map<string, TaskSnapshot>();
  const duplicateTasks = new Set<string>();
  for (const t of input.tasks) {
    if (taskMap.has(t.id)) {
      invalid.push(`task:duplicate:${t.id}`);
      duplicateTasks.add(t.id);
    }
    taskMap.set(t.id, t);
  }
  const receipts = new Map<string, Receipt>();
  const duplicateReceipts = new Set<string>();
  const subjectIds = new Set([...capIds, ...issueIds]);
  for (const r of input.receipts) {
    const key = `${r.subject_id}/${r.task_id}`;
    if (receipts.has(key)) {
      invalid.push(`receipt:duplicate:${key}`);
      duplicateReceipts.add(key);
    }
    receipts.set(key, r);
    if (!subjectIds.has(r.subject_id))
      invalid.push(`receipt:unknown_subject:${key}`);
  }
  const issueSet = new Set(issueIds);
  const issueLinks = new Map(
    issueIds.map((id) => [
      id,
      {
        impl: new Set<string>(),
        verify: new Set<string>(),
        caps: new Set<string>(),
      },
    ]),
  );
  const rows: Row[] = [];
  const taskMissing = (id: string, missing: string[]) => {
    const t = taskMap.get(id);
    const authority =
      sources.taskAuthority && Object.hasOwn(sources.taskAuthority, id)
        ? sources.taskAuthority[id]
        : undefined;
    const validAuthority =
      authority &&
      typeof authority.mutates_canonical === "boolean" &&
      Array.isArray(authority.required_acceptance) &&
      authority.required_acceptance.every(nonempty) &&
      new Set(authority.required_acceptance).size ===
        authority.required_acceptance.length;
    if (!validAuthority) missing.push(`task:${id}:authority_unknown`);
    if (!t) {
      missing.push(`task:${id}:missing`);
      if (validAuthority)
        for (const key of authority.required_acceptance)
          missing.push(`task:${id}:acceptance:${key}:missing`);
      return;
    }
    if (duplicateTasks.has(id)) missing.push(`task:${id}:duplicate`);
    if (t.status !== "done") missing.push(`task:${id}:not_done`);
    if (
      !agentIdentity(t.owner) ||
      !agentIdentity(t.reviewer) ||
      agentIdentity(t.owner) === agentIdentity(t.reviewer) ||
      !nonempty(t.reviewed_sha)
    )
      missing.push(`task:${id}:independent_review_missing`);
    // A snapshot cannot grant itself a canonical-candidate exemption.
    if (authority && t.mutates_canonical !== authority.mutates_canonical)
      missing.push(`task:${id}:canonical_mismatch`);
    const na =
      validAuthority &&
      authority.mutates_canonical === false &&
      t.mutates_canonical === false;
    const required = validAuthority ? authority.required_acceptance : undefined;
    if (!Array.isArray(required))
      missing.push(`task:${id}:requirements_unknown`);
    else {
      if (
        (required.length > 0 && !Array.isArray(t.required_acceptance)) ||
        (Array.isArray(t.required_acceptance) &&
          required.length !== t.required_acceptance.length) ||
        required.some((key) => !t.required_acceptance?.includes(key))
      )
        missing.push(`task:${id}:requirements_mismatch`);
      for (const key of required) {
        const evidence = t.acceptance_evidence?.[key];
        if (!evidence || !evidenceRef(evidence.evidence_ref)) {
          missing.push(`task:${id}:acceptance:${key}:missing`);
        } else if (
          evidence.task_candidate_sha !== t.candidate_sha ||
          evidence.merge_sha !== t.merge_sha ||
          !validSystem ||
          !validSha(evidence.system_sha) ||
          evidence.system_sha !== input.system_sha ||
          // UV-EXEC-028 locks its own independently reviewed task candidate;
          // SR-LIVE-* keys identify the full-system live deployment instead.
          // Neither identity substitutes for the other or for real-check receipts.
          (key === "live_acceptance_candidate_sha" &&
            (!validSha(t.candidate_sha) ||
              evidence.evidence_ref !== t.candidate_sha)) ||
          (key === "live_candidate_sha" &&
            evidence.evidence_ref !== input.system_sha)
        ) {
          missing.push(`task:${id}:acceptance:${key}:version_mismatch`);
        }
      }
    }
    if (na) {
      if (
        t.candidate_sha !== "not_applicable" ||
        t.reviewed_sha !== "not_applicable" ||
        t.merge_sha !== "not_applicable"
      )
        missing.push(`task:${id}:invalid_not_applicable`);
    } else {
      if (!validSha(t.candidate_sha) || t.reviewed_sha !== t.candidate_sha)
        missing.push(`task:${id}:candidate_review_mismatch`);
      if (
        t.ci_sha !== t.candidate_sha ||
        t.ci_status !== "success" ||
        !evidenceRef(t.ci_run_url)
      )
        missing.push(`task:${id}:ci_missing_or_mismatch`);
      // A merge field is necessary but not an ancestry proof: the parent must check
      // Git history for the exact candidate before final acceptance.
      if (
        !validSha(t.merge_sha) ||
        t.merged_candidate_sha !== t.candidate_sha ||
        !evidenceRef(t.merge_evidence_ref)
      )
        missing.push(`task:${id}:merge_missing`);
    }
  };
  for (const cap of sources.capabilities) {
    const id = cap.ID;
    const cov = sources.coverage[id];
    const missing: string[] = validSystem ? [] : ["system:invalid_sha"];
    if (!cov) {
      rows.push({
        id,
        kind: "capability",
        implementation_tasks: [],
        verification_tasks: [],
        source_refs: [],
        missing: [...missing, "coverage:missing"],
        passed: false,
      });
      continue;
    }
    const impl = cov.implementation_tasks;
    const verify = cov.verification_tasks;
    const refs = cov.source_refs;
    for (const [name, values] of [
      ["implementation", impl],
      ["verification", verify],
      ["source", refs],
    ] as const) {
      if (!Array.isArray(values)) {
        missing.push(`${name}:invalid`);
        continue;
      }
      unique(values, `${id}:${name}`, missing);
    }
    if (
      cov.capability !== cap["能力／應完成工作"] ||
      cov.state_at_audit !== cap.狀態
    )
      missing.push("coverage:source_mismatch");
    const declaration = cap["需求／證據"];
    if (typeof declaration !== "string")
      missing.push("source:declaration_invalid");
    const declared =
      typeof declaration === "string"
        ? declaration.split(/[,，\s]+/).filter((ref) => /^[RN]\d+$/.test(ref))
        : [];
    unique(declared, `${id}:declared_issue`, missing);
    for (const ref of declared)
      if (!issueSet.has(ref)) missing.push(`source:unknown_declared:${ref}`);
    if (
      Array.isArray(refs) &&
      (declared.length !== refs.length ||
        declared.some((ref) => !refs.includes(ref)) ||
        refs.some((ref) => !declared.includes(ref)))
    )
      missing.push("source:reference_mismatch");
    for (const ref of Array.isArray(refs) ? refs : []) {
      if (!issueSet.has(ref)) {
        missing.push(`source:unknown:${ref}`);
        continue;
      }
      const link = issueLinks.get(ref)!;
      link.caps.add(id);
      if (Array.isArray(impl)) impl.forEach((t) => link.impl.add(t));
      if (Array.isArray(verify)) verify.forEach((t) => link.verify.add(t));
    }
    const excluded = cap.狀態 === "範圍排除";
    if (!Array.isArray(verify) || !verify.length)
      missing.push("verification:missing_tasks");
    if (excluded && Array.isArray(impl) && impl.length)
      missing.push("exclusion:implementation_present");
    for (const tid of new Set([
      ...(Array.isArray(impl) ? impl : []),
      ...(Array.isArray(verify) ? verify : []),
    ]))
      taskMissing(tid, missing);
    for (const tid of Array.isArray(verify) ? verify : []) {
      if (duplicateReceipts.has(`${id}/${tid}`))
        missing.push(`receipt:${tid}:duplicate`);
      const r = receipts.get(`${id}/${tid}`);
      if (!r) {
        missing.push(`receipt:${tid}:missing`);
        continue;
      }
      const t = taskMap.get(tid);
      if (
        !validSystem ||
        !validSha(r.system_sha) ||
        r.system_sha !== input.system_sha ||
        r.task_candidate_sha !== t?.candidate_sha
      )
        missing.push(`receipt:${tid}:version_mismatch`);
      if (!evidenceRef(r.evidence_ref))
        missing.push(`receipt:${tid}:evidence_missing`);
      if (excluded) {
        if (
          r.status !== "not_applicable" ||
          !nonempty(r.exclusion_reason) ||
          r.exclusion_reason !== cap["缺口／下一個驗收條件"] ||
          r.exclusion_source !== cap["目前證據與限制"] ||
          !nonempty(r.exclusion_source)
        )
          missing.push(`receipt:${tid}:exclusion_unsubstantiated`);
      } else if (
        r.status !== "passed" ||
        !Number.isInteger(r.sample_count) ||
        r.sample_count < 1 ||
        !evidenceRef(r.readback_ref)
      ) {
        missing.push(`receipt:${tid}:real_check_missing`);
      }
    }
    rows.push({
      id,
      kind: "capability",
      implementation_tasks: Array.isArray(impl) ? [...impl] : [],
      verification_tasks: Array.isArray(verify) ? [...verify] : [],
      source_refs: Array.isArray(refs) ? [...refs] : [],
      missing,
      passed: !missing.length,
    });
  }
  for (const id of issueIds) {
    const link = issueLinks.get(id)!;
    const impl = [...link.impl].sort();
    const verify = [...link.verify].sort();
    const missing: string[] = validSystem ? [] : ["system:invalid_sha"];
    if (!link.caps.size) missing.push("source:unlinked_issue");
    if (!verify.length) missing.push("verification:missing_tasks");
    for (const tid of new Set([...impl, ...verify])) taskMissing(tid, missing);
    // Issues have their own reproduction/readback receipt, not merely a capability's pass.
    for (const tid of verify) {
      if (duplicateReceipts.has(`${id}/${tid}`))
        missing.push(`receipt:${tid}:duplicate`);
      const r = receipts.get(`${id}/${tid}`);
      if (!r) {
        missing.push(`receipt:${tid}:missing`);
        continue;
      }
      if (
        !validSystem ||
        !validSha(r.system_sha) ||
        r.system_sha !== input.system_sha ||
        r.task_candidate_sha !== taskMap.get(tid)?.candidate_sha
      )
        missing.push(`receipt:${tid}:version_mismatch`);
      if (
        r.status !== "passed" ||
        !Number.isInteger(r.sample_count) ||
        r.sample_count < 1 ||
        !evidenceRef(r.evidence_ref) ||
        !evidenceRef(r.readback_ref)
      )
        missing.push(`receipt:${tid}:real_check_missing`);
    }
    rows.push({
      id,
      kind: "issue",
      implementation_tasks: impl,
      verification_tasks: verify,
      source_refs: [...link.caps].sort(),
      missing,
      passed: !missing.length,
    });
  }
  for (const r of input.receipts) {
    const row = rows.find((x) => x.id === r.subject_id);
    if (row && !row.verification_tasks.includes(r.task_id))
      invalid.push(`receipt:unknown_task:${r.subject_id}/${r.task_id}`);
  }
  return {
    rows,
    invalid,
    passed:
      !invalid.length && rows.length === 178 && rows.every((r) => r.passed),
  };
}
