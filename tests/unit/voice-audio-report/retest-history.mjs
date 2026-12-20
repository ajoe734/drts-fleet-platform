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
          passedAt: new Map(),
        });
      }
      rememberLatest(groups.get(key).passedAt, caseId, attemptedAt);
    }
  }
  return [...groups.values()];
}

export function remediationFulfilled(entry, retestGroups) {
  if (!entry.remediation) return false;
  const { fixTaskId, retestScope } = entry.remediation;
  return retestGroups.some(
    (group) =>
      group.fixTaskId === fixTaskId &&
      group.profile === entry.profile &&
      group.candidateSha !== entry.candidateSha &&
      retestScope.every((caseId) => {
        const passedAt = group.passedAt.get(caseId);
        return passedAt !== undefined && passedAt > entry.attemptedAt;
      }),
  );
}
