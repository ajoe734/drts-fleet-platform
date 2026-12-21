import {
  profileSha256,
  type ReleaseReport,
} from "../voice-release-evidence/run-coverage";
import { compareBoundAcceptance } from "./acceptance-consistency";
import { compareBoundExecutions } from "./correlation-consistency";
import { compareBoundOutcomes } from "./outcome-consistency";
import { compareBoundRemediation } from "./remediation-consistency";
import { compareBoundSemantics } from "./semantic-consistency";
import { compareBoundStages, type StageFields } from "./stage-consistency";

type History = {
  candidateSha: string;
  scopeSha256: string;
  latestFormalStatus: string;
  fullyAccepted: boolean;
  gaps?: string[];
  attempts: (StageFields & {
    runIdHash: string | null;
    attemptedAt: string;
    formalStatus: string;
    harnessOutcome?: unknown;
    correlation?: unknown;
    semanticReview?: unknown;
    remediation?: unknown;
    gaps: string[];
  })[];
};
export type AudioCase = {
  caseId: string;
  requiresD2Report: boolean;
  formalStatus: string;
  byScope: (History & { profile: string })[];
};
type Scope = History & { profileSha256: string };
type Group = {
  candidateSha: string;
  profileSha256: string;
  scopeSha256: string;
  audio: Scope[];
  release: Scope[];
};

function summarize(scope: Scope) {
  return {
    attemptCount: scope.attempts.length,
    formalStatuses: scope.attempts.map((a) => a.formalStatus),
    latestFormalStatus: scope.latestFormalStatus,
    fullyAccepted: scope.fullyAccepted,
  };
}

// Both readers guarantee increasing attemptedAt within a case and scope.
// Compare in that order. Equal verdicts (even with equal times) are not IDs.
function compareGroup(group: Group, incomplete: boolean, caseId: string) {
  const { audio, release, ...identity } = group;
  const gaps: string[] = [];
  for (const side of ["audio", "release"] as const) {
    const scopes = group[side];
    if (!scopes.length) gaps.push("missing_" + side + "_scope");
    else if (scopes.length > 1) gaps.push("duplicate_" + side + "_scope");
  }
  const a = audio.length === 1 ? audio[0] : undefined;
  const r = release.length === 1 ? release[0] : undefined;
  let status = "unknown";
  let runBinding = "unknown";
  if (a && r) {
    const left = a.attempts;
    const right = r.attempts;
    const sameCount = left.length === right.length;
    if (!sameCount) gaps.push("attempt_count_mismatch");
    if (
      !sameCount ||
      left.some((entry, i) => entry.formalStatus !== right[i]!.formalStatus)
    )
      gaps.push("formal_history_mismatch");
    if (a.latestFormalStatus !== r.latestFormalStatus)
      gaps.push("latest_formal_status_mismatch");
    if (
      sameCount &&
      left.some((entry, i) => entry.attemptedAt !== right[i]!.attemptedAt)
    )
      gaps.push("attempt_time_mismatch");

    const unique = [left, right].every(
      (entries) =>
        entries.length > 0 &&
        entries.every((entry) => entry.runIdHash) &&
        new Set(entries.map((entry) => entry.runIdHash)).size ===
          entries.length,
    );
    if (!unique) gaps.push("missing_or_duplicate_run_id");
    else if (
      sameCount &&
      left.some((entry, i) => entry.runIdHash !== right[i]!.runIdHash)
    )
      gaps.push("run_id_mismatch");
    else if (sameCount && !incomplete) runBinding = "matched";

    if (!incomplete && unique) status = gaps.length ? "mismatch" : "matched";
  }
  const bound =
    runBinding === "matched" && a && r ? { audio: a, release: r } : null;
  const execution = compareBoundExecutions(bound);
  return {
    ...identity,
    status,
    runBinding,
    acceptance: compareBoundAcceptance(bound),
    outcome: compareBoundOutcomes(bound),
    stage: compareBoundStages(bound),
    execution,
    semantic: compareBoundSemantics(
      status === "matched" && execution.status === "matched" ? bound : null,
    ),
    remediation: compareBoundRemediation(bound, caseId),
    gaps,
    audio: a ? summarize(a) : null,
    release: r ? summarize(r) : null,
    ...(audio.length > 1 && { duplicateAudio: audio.map(summarize) }),
    ...(release.length > 1 && { duplicateRelease: release.map(summarize) }),
  };
}

function compareScopes(row: AudioCase, scopes: Scope[], incomplete: boolean) {
  const groups = new Map<string, Group>();
  function add(side: "audio" | "release", scope: Scope) {
    const { candidateSha, profileSha256, scopeSha256 } = scope;
    const key = JSON.stringify([candidateSha, profileSha256, scopeSha256]);
    const group = groups.get(key) ?? {
      candidateSha,
      profileSha256,
      scopeSha256,
      audio: [],
      release: [],
    };
    group[side].push(scope);
    groups.set(key, group);
  }
  for (const scope of row.byScope)
    add("audio", { ...scope, profileSha256: profileSha256(scope.profile) });
  for (const scope of scopes) add("release", scope);
  return [...groups.values()].map((group) =>
    compareGroup(group, incomplete, row.caseId),
  );
}

function caseStatus(required: boolean, statuses: string[]) {
  if (
    !required ||
    (statuses.length && statuses.every((status) => status === "not_applicable"))
  )
    return "not_applicable";
  if (statuses.includes("mismatch")) return "mismatch";
  return statuses.length && statuses.every((status) => status === "matched")
    ? "matched"
    : "unknown";
}

// Only accept the two formal reader projections. The audio case map supplies
// the canonical denominator even if the release directory could not be read.
export function compareD2Scopes(
  audioCases: AudioCase[],
  release: ReleaseReport | null,
  audioError: boolean,
  releaseError: boolean,
) {
  const gaps: string[] = [];
  if (audioError) gaps.push("audio_input_error");
  if (releaseError || !release) gaps.push("release_input_error");
  // Rejected rows have no trustworthy case binding. A surviving prefix
  // cannot establish that any submitted history is complete.
  if (release?.audioRejected.length) gaps.push("release_audio_rejected");
  const byCase = new Map(release?.cases.map((row) => [row.case_id, row]));
  const cases = audioCases.map((row) => {
    const { caseId, formalStatus: audioStatus } = row;
    const item = byCase
      .get(caseId)
      ?.items.find(
        (item) => item.level === "D2_formal_composition_live_provider",
      );
    const reasons: string[] = [];
    if (row.requiresD2Report) {
      if (!item) reasons.push("missing_release_d2");
      else {
        for (const code of [
          "missing_record",
          "duplicate_record",
          "duplicate_receipt",
          "audio.unresolved",
        ])
          if (item.gaps.includes(code)) reasons.push(code);
        if (!row.byScope.length && !item.audioScopes.length)
          reasons.push("no_audio_history");
      }
    }
    const groups = row.requiresD2Report
      ? compareScopes(
          row,
          item?.audioScopes ?? [],
          gaps.length + reasons.length > 0,
        )
      : [];
    return {
      caseId,
      status: caseStatus(
        row.requiresD2Report,
        groups.map((g) => g.status),
      ),
      acceptanceStatus: caseStatus(
        row.requiresD2Report,
        groups.map((g) => g.acceptance.status),
      ),
      outcomeStatus: caseStatus(
        row.requiresD2Report,
        groups.map((g) => g.outcome.status),
      ),
      stageStatus: caseStatus(
        row.requiresD2Report,
        groups.map((g) => g.stage.status),
      ),
      executionStatus: caseStatus(
        row.requiresD2Report,
        groups.map((g) => g.execution.status),
      ),
      semanticStatus: caseStatus(
        row.requiresD2Report,
        groups.map((g) => g.semantic.status),
      ),
      remediationStatus: caseStatus(
        row.requiresD2Report,
        groups.map((g) => g.remediation.status),
      ),
      audioStatus,
      releaseD2: item
        ? {
            status: item.status,
            verified: item.verified,
            unexecuted: item.unexecuted,
            providerPath: item.providerPath,
            audioStatus: item.audioStatus,
            receiptStatuses: item.receiptStatuses,
          }
        : null,
      gaps: reasons,
      groups,
    };
  });
  return {
    denominator: cases.length,
    gaps,
    releaseRejected: release?.audioRejected ?? [],
    cases,
  };
}
