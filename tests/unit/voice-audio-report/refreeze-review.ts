import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { compareRunCosts, type CostScope } from "./cost-consistency";
import {
  runCoverage,
  releaseCostsForReview,
} from "../voice-release-evidence/run-coverage";
import { compareD2Scopes, type AudioCase } from "./scope-consistency";

type Result = { status: number; stdout: string; stderr: string };
type Attempt = {
  candidateSha: string;
  profile: string;
  runIdHash: string;
  artifactsVerified: boolean;
  remediation: { fixTaskId: string } | null;
  retestEvidence?: {
    candidateSha: string;
    profile: string;
    fixTaskId: string;
  }[];
  gaps: string[];
};
type AudioReport = {
  scopeReports: CostScope[];
  cases: (AudioCase & { attempts: Attempt[] })[];
};

// Only the Supervisor's candidate history establishes succession. Ignore
// hashes in notes, deployment records and PR links. A changed format or
// conflicting current designation needs review, never a "latest SHA" guess.
function candidateHistory() {
  const text = readFileSync(
    new URL(
      "../../../docs/04-uat/voice-customer-service-release-candidate.md",
      import.meta.url,
    ),
    "utf8",
  );
  const sections = text.split(/^## 3\. 候選歷史\s*$/m);
  if (sections.length !== 2) return;
  const history = sections[1]!.split(/^## /m)[0]!;
  const superseded = new Set<string>();
  const names = new Set<string>();
  let successor: string | undefined;
  let active: { name: string; sha: string } | undefined;
  for (const line of history.split(/\r?\n/)) {
    if (!line.trim() || /^\| (候選 |--- )/.test(line)) continue;
    if (!line.startsWith("|")) return;
    const [, name, sha, status] = line.split("|").map((cell) =>
      cell
        .trim()
        .replace(/^\*\*(.*)\*\*$/, "$1")
        .replace(/^`(.*)`$/, "$1"),
    );
    if (
      active ||
      !name ||
      !/^F\d*$/.test(name) ||
      names.has(name) ||
      (successor && name !== successor) ||
      !sha ||
      !/^(?!0+$)[a-f0-9]{40}$/.test(sha) ||
      superseded.has(sha)
    )
      return;
    names.add(name);
    if (status === "已凍結（目前有效基線）") {
      active = { name, sha };
    } else {
      successor = /^已由 (F\d*) 取代$/.exec(status ?? "")?.[1];
      if (!successor) return;
      superseded.add(sha);
    }
  }
  // Cross-check the independently displayed current baseline (§2).
  const baselines = sections[0]!
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.startsWith("|") &&
        line.includes("merge_sha") &&
        line.includes("目前有效"),
    );
  if (!active || baselines.length !== 1) return;
  const [, field, value] = baselines[0]!.split("|");
  if (
    field?.match(/`(F\d*)`/)?.[1] !== active.name ||
    value?.match(/^\s*(?:\*\*)?`([a-f0-9]{40})`/)?.[1] !== active.sha
  )
    return;
  return { active: active.sha, superseded };
}

// Use the release reader's validated merge, never the PR head or a SHA
// copied from the audio run. Unmet QA obligations are not a freeze verdict.
function readFreeze(directory?: string) {
  const result = runCoverage([directory ?? "--initial"], { forReview: true });
  // Only this read's projection retains the private attempt bindings.
  // Input errors can still produce a partial report with a valid merge.
  const release = result.status === 2 ? null : (result.release ?? null);
  const merge = release?.merge_sha ?? null;
  let history;
  try {
    history = candidateHistory();
  } catch {
    // An unavailable registry must not erase the independent audio report.
  }
  const gaps: string[] = [];
  if (!history) gaps.push("candidate_history_unavailable");
  if (!release) gaps.push("release_input_error");
  if (!merge) gaps.push("missing_or_invalid_freeze");
  else if (history && merge !== history.active)
    gaps.push(
      history.superseded.has(merge)
        ? "superseded_freeze"
        : "unregistered_freeze",
    );
  return {
    release,
    history,
    merge,
    pr: release?.pr_candidate_sha ?? null,
    gaps,
    inputError: !release,
  };
}

function review(report: AudioReport, audioError: boolean, directory?: string) {
  const { release, history, merge, pr, gaps, inputError } =
    readFreeze(directory);
  if (audioError) gaps.push("audio_input_error");
  const findings = report.cases.flatMap(({ caseId, attempts }) =>
    attempts.flatMap((entry) => {
      // Only failed and blocked attempts carry this field. The formal
      // matcher already handles regressions, complete scope and chronology.
      if (!entry.retestEvidence) return [];
      const fixTaskId = entry.remediation?.fixTaskId ?? null;
      const missing = [...gaps, ...entry.gaps];
      if (!entry.artifactsVerified)
        missing.push("unverified_failure_artifacts");
      if (!fixTaskId) missing.push("missing_verified_remediation");
      if (history && !history.superseded.has(entry.candidateSha))
        missing.push(
          entry.candidateSha === history.active
            ? "no_new_freeze"
            : "unknown_failure_baseline",
        );
      const groups = entry.retestEvidence.map((match, index) => {
        const reasons = [...missing];
        if (match.fixTaskId !== fixTaskId || match.profile !== entry.profile)
          reasons.push("retest_binding_mismatch");
        if (history?.superseded.has(match.candidateSha))
          reasons.push("superseded_retest");
        else if (history && match.candidateSha !== history.active)
          reasons.push("unregistered_retest");
        if (merge && match.candidateSha !== merge)
          reasons.push("freeze_sha_mismatch");
        return { index, gaps: reasons };
      });
      const aligned = groups.some((group) => !group.gaps.length);
      if (!groups.length) missing.push("missing_complete_retest");
      else if (!aligned) missing.push("no_retest_on_active_freeze");
      return [
        {
          caseId,
          runIdHash: entry.runIdHash,
          fixTaskId,
          paired: groups.length > 0,
          versionStatus: aligned ? "aligned" : "unknown",
          gaps: missing,
          groups,
        },
      ];
    }),
  );
  if (!findings.length) gaps.push("no_failure_or_blocker");
  return {
    activeMergeSha: history?.active ?? null,
    releaseMergeSha: merge,
    prCandidateSha: pr,
    gaps,
    findings,
    costConsistency: compareRunCosts(
      report.scopeReports,
      release ? releaseCostsForReview(release) : undefined,
      audioError,
      Boolean(release?.audioRejected.length),
    ),
    scopeConsistency: compareD2Scopes(
      report.cases,
      release,
      audioError,
      inputError,
    ),
    pendingHumanReview: [
      "severity",
      "fix_inclusion",
      "affected_scope",
      "independent_review",
      "signoff",
    ],
    full_acceptance_pass_credit: false,
    inputError: inputError || audioError,
  };
}

export async function runRefreezeReview(args: string[]): Promise<Result> {
  if (
    args.length < 1 ||
    args.length > 2 ||
    args.some((arg) => !arg || arg.startsWith("-"))
  )
    return { status: 2, stdout: "", stderr: '{"error":"usage"}\n' };
  // run-report.mjs has top-level await. Load it as ESM even under tsx.
  const modulePath = "./run-report.mjs";
  const { runReport } = (await import(modulePath)) as {
    runReport(args: string[]): Promise<Result>;
  };
  const audio = await runReport([args[0]!]);
  if (!audio.stdout) return audio;
  const report = JSON.parse(audio.stdout) as AudioReport;
  const refreezeReview = review(report, audio.status !== 0, args[1]);
  const incomplete =
    refreezeReview.gaps.length ||
    refreezeReview.findings.some(
      (finding) => finding.versionStatus !== "aligned",
    );
  return {
    status: refreezeReview.inputError ? 2 : incomplete ? 1 : 0,
    stdout: JSON.stringify({ ...report, refreezeReview }) + "\n",
    stderr: "",
  };
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  runRefreezeReview(process.argv.slice(2)).then((result) => {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.status;
  });
}
