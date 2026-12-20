// recordAttempt validates attemptedAt as a canonical UTC timestamp. Histories
// can interleave pinned scopes in any order, so compare times, not positions.
function rememberLatest(times, key, attemptedAt) {
  const previous = times.get(key);
  if (previous === undefined || attemptedAt > previous) {
    times.set(key, attemptedAt);
  }
}

function candidateProfileKey(entry) {
  return JSON.stringify([entry.candidateSha, entry.profile]);
}

// A regression invalidates older passes for this case across all scopes and
// fix tags on the same candidate/profile. A D2 pass without verified bytes
// also breaks the chain of valid evidence.
function lastRegressions(history, requiresD2) {
  const regressions = new Map();
  for (const entry of history) {
    if (
      entry.formalStatus !== "passed" ||
      (requiresD2 && entry.artifactsVerified !== true)
    ) {
      rememberLatest(
        regressions,
        candidateProfileKey(entry),
        entry.attemptedAt,
      );
    }
  }
  return regressions;
}

export function buildRetestIndex(caseHistories, requiresD2Report) {
  const groups = new Map();
  for (const [caseId, history] of caseHistories) {
    const regressions = lastRegressions(history, requiresD2Report(caseId));
    for (const entry of history) {
      const {
        candidateSha,
        profile,
        scopeSha256,
        retestOfFixTaskId: fixTaskId,
        attemptedAt,
        runIdHash,
      } = entry;
      if (!fixTaskId) continue;
      const lastRegression = regressions.get(candidateProfileKey(entry));
      if (lastRegression !== undefined && attemptedAt <= lastRegression)
        continue;

      // Only tagged passes survive. UAT §7 requires the entire retest scope
      // to pass under one pinned scope, even when the runs are separate.
      const key = JSON.stringify([
        candidateSha,
        profile,
        fixTaskId,
        scopeSha256,
      ]);
      if (!groups.has(key)) {
        groups.set(key, {
          candidateSha,
          profile,
          fixTaskId,
          scopeSha256,
          passes: new Map(),
        });
      }
      const { passes } = groups.get(key);
      const previous = passes.get(caseId);
      if (!previous || attemptedAt > previous.attemptedAt) {
        passes.set(caseId, { caseId, runIdHash, attemptedAt });
      }
    }
  }
  return [...groups.values()];
}

// Report all complete groups, but only the cases named by this claim.
// A newer tagged pass replaces the time and run hash together within its group.
export function matchRetestEvidence(entry, retestGroups) {
  if (!entry.remediation) return [];
  const { fixTaskId, retestScope } = entry.remediation;
  const required = new Set(retestScope);
  const matches = [];
  for (const group of retestGroups) {
    const { candidateSha, profile, scopeSha256, passes } = group;
    if (
      group.fixTaskId !== fixTaskId ||
      profile !== entry.profile ||
      candidateSha === entry.candidateSha
    )
      continue;

    const cases = [];
    for (const caseId of required) {
      const pass = passes.get(caseId);
      if (!pass || pass.attemptedAt <= entry.attemptedAt) break;
      cases.push({ ...pass });
    }
    if (cases.length === required.size) {
      matches.push({ fixTaskId, candidateSha, profile, scopeSha256, cases });
    }
  }
  return matches.sort(
    (a, b) =>
      a.candidateSha.localeCompare(b.candidateSha) ||
      a.scopeSha256.localeCompare(b.scopeSha256),
  );
}
