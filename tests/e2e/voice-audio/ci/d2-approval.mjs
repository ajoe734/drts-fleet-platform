import { readFileSync } from "node:fs";
import {
  EvidenceError,
  LIVE,
  bool,
  check,
  commitSha,
  controlledArtifact,
  hash,
  integer,
  list,
  manifestSha256,
  nat,
  oneOf,
  positive,
  shape,
  slug,
  timestamp,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import { preflightHostedPlan } from "./hosted-plan.mjs";

const account = { login: slug, id: positive };
const approvalFile = shape({
  version: oneOf(1),
  taskId: slug,
  profile: oneOf(LIVE),
  environment: slug,
  approver: shape(account),
  perRunUsdMicros: positive,
  totalUsdMicros: positive,
  excluded: list(slug, 1),
  source: shape({
    taskId: slug,
    recordedAt: (value, path) =>
      timestamp(String(value).replace(/Z$/u, ".000Z"), path),
    kind: oneOf("relayed_user_decision"),
    note: (value, path) =>
      check(typeof value === "string" && value !== "", path, "missing_note"),
  }),
});

// The user's decision lives in this one file. It is never a function input, so
// no caller can raise a limit or name another approver.
const approved = JSON.parse(
  readFileSync(new URL("./d2-approval.json", import.meta.url), "utf8"),
);
approvalFile(approved, "d2-approval");

// Settings and the run list must be read again shortly before each run.
export const MAX_READBACK_AGE_SECONDS = 300;

const supplied = (value, path) =>
  check(value !== undefined, path, "missing_input");
const controlShape = shape({
  hosted: supplied,
  run: shape({ runId: positive, attempt: positive }),
  approval: supplied,
  environment: supplied,
  capabilities: supplied,
  spend: supplied,
});
const approvalShape = shape({
  taskId: oneOf(approved.taskId),
  approverIdHash: hash,
  authorizationSha256: hash,
  history: list(supplied),
});
const environmentShape = shape({ readAt: timestamp, settings: supplied });
const capabilitiesShape = shape(
  Object.fromEntries(approved.excluded.map((name) => [name, oneOf(false)])),
);
const spendShape = shape({
  readAt: timestamp,
  runs: list(
    shape({ runId: positive, attempt: positive }, { recordSha256: hash }),
    1,
  ),
  records: list(
    shape(
      {
        version: oneOf(1),
        taskId: slug,
        runId: positive,
        attempt: positive,
        candidateSha: commitSha,
        reservedUsdMicros: integer(1, approved.perRunUsdMicros),
      },
      { settledUsdMicros: nat, settlementReceipt: controlledArtifact },
    ),
  ),
  receipts: (value, path) =>
    check(value instanceof Map, path, "expected_receipt_map"),
});

const REFUSED = "refused";
const demand = (condition, reason) => check(condition, REFUSED, reason);
const isApprover = (user) =>
  user?.login === approved.approver.login && user.id === approved.approver.id;
const runKey = ({ runId, attempt }) => `${runId}/${attempt}`;

function denied(reason) {
  return { ok: false, liveAuthorized: false, livePasses: 0, reason };
}

function checkFresh(readAt, now, reason) {
  const age = Date.parse(now) - Date.parse(readAt);
  demand(age >= 0 && age <= MAX_READBACK_AGE_SECONDS * 1000, reason);
}

// The provider receipt always names the card that owns its format. This record
// is what ties the exact receipt to the card the user approved.
function checkApproval(approval, { receipt, executionAuthorization }) {
  approvalShape(approval, "approval");
  demand(
    approval.authorizationSha256 === executionAuthorization.sha256 &&
      approval.approverIdHash === receipt.approverIdHash,
    "approval_unverified",
  );
  // As returned by GET /actions/runs/{id}/approvals.
  const reviews = approval.history.filter((review) =>
    review.environments.some(({ name }) => name === approved.environment),
  );
  demand(reviews.length > 0, "approval_missing");
  demand(
    reviews.every(({ user }) => isApprover(user)),
    "approver_mismatch",
  );
  demand(
    reviews.every(({ state }) => state === "approved"),
    "approval_missing",
  );
}

// `settings` is the body of GET /environments/{name}, or null for a 404.
// GitHub may add fields to it, so only the ones used here are checked.
function checkEnvironment(environment, now) {
  environmentShape(environment, "environment");
  const { readAt, settings } = environment;
  checkFresh(readAt, now, "environment_stale");
  demand(settings?.name !== undefined, "environment_missing");
  demand(settings.name === approved.environment, "environment_mismatch");
  bool(settings.can_admins_bypass, "environment.can_admins_bypass");
  list(supplied)(settings.protection_rules, "environment.protection_rules");
  const rules = settings.protection_rules.filter(
    ({ type }) => type === "required_reviewers",
  );
  const reviewers = rules.flatMap((rule) => {
    bool(rule.prevent_self_review, "environment.prevent_self_review");
    list(supplied)(rule.reviewers, "environment.reviewers");
    return rule.reviewers;
  });
  demand(reviewers.length > 0, "reviewer_missing");
  // GitHub needs only one of the listed reviewers, so nobody else may be listed.
  demand(
    reviewers.every(
      ({ type, reviewer }) => type === "User" && isApprover(reviewer),
    ),
    "approver_mismatch",
  );
  const limits = [];
  if (settings.can_admins_bypass) limits.push("admins_can_bypass");
  if (!rules.every((rule) => rule.prevent_self_review))
    limits.push("self_review_allowed");
  if (!settings.deployment_branch_policy) limits.push("any_branch_allowed");
  return limits;
}

// A cost below the reservation counts only when its own receipt proves it.
function recordCost(record, receipts) {
  const { settlementReceipt: receipt, ...settlement } = record;
  const { reservedUsdMicros, settledUsdMicros } = settlement;
  demand(!(settledUsdMicros > reservedUsdMicros), "ledger_overrun");
  const bytes = receipt && receipts.get(receipt.uri);
  if (settledUsdMicros === undefined || bytes === undefined)
    return reservedUsdMicros;
  demand(receipt.sha256 === manifestSha256(settlement), "ledger_altered");
  try {
    verifyArtifactBytes(receipt, bytes);
  } catch {
    demand(false, "ledger_altered");
  }
  return settledUsdMicros;
}

function priorSpend(spend, current, now) {
  spendShape(spend, "spend");
  checkFresh(spend.readAt, now, "ledger_stale");
  const { runs, records, receipts } = spend;
  const listed = new Map(runs.map((run) => [runKey(run), run]));
  demand(listed.size === runs.length, "ledger_duplicate");
  // GitHub's run list shows only the latest attempt. Earlier ones cost money too.
  for (const { runId, attempt } of runs) {
    demand(
      attempt === 1 || listed.has(runKey({ runId, attempt: attempt - 1 })),
      "ledger_missing",
    );
  }
  const currentKey = runKey(current);
  demand(listed.has(currentKey), "ledger_missing");

  const recorded = new Map(records.map((record) => [runKey(record), record]));
  demand(
    recorded.size === records.length &&
      !recorded.has(currentKey) &&
      listed.get(currentKey).recordSha256 === undefined,
    "ledger_duplicate",
  );
  for (const [key, record] of recorded) {
    demand(record.taskId === approved.taskId, "ledger_foreign");
    demand(listed.has(key), "ledger_unknown");
  }
  const referenced = new Set(records.map((row) => row.settlementReceipt?.uri));
  for (const uri of receipts.keys())
    demand(referenced.has(uri), "ledger_unknown");

  let spent = 0;
  for (const [key, { recordSha256 }] of listed) {
    if (key === currentKey) continue;
    const record = recorded.get(key);
    demand(record && recordSha256, "ledger_missing");
    demand(recordSha256 === manifestSha256(record), "ledger_altered");
    spent += recordCost(record, receipts);
  }
  return spent;
}

/**
 * Offline comparison of one D2 run with the user's approval. The controller
 * supplies every input. A match never reserves money, grants access or counts
 * as a live pass. The user still approves each run in the GitHub environment.
 */
export function preflightApprovedD2(request, control) {
  const plan = preflightHostedPlan(request, control?.hosted);
  if (!plan.ok) return plan;
  let reason = "invalid_control";
  try {
    demand(plan.profile === approved.profile, "invalid_profile");
    controlShape(control, "control");
    const { hosted, run, approval, environment, capabilities, spend } = control;
    const { now } = hosted.provider;
    // GitHub's approval history does not say which attempt was approved.
    demand(run.attempt === 1, "rerun_not_allowed");

    reason = "excluded_scope";
    capabilitiesShape(capabilities, "capabilities");
    reason = "environment_unverified";
    const knownLimits = checkEnvironment(environment, now);
    reason = "approval_unverified";
    checkApproval(approval, hosted.provider);

    // The approved ceiling is what the run may spend. The estimate is lower
    // and covers only the priced items.
    const holdUsdMicros = request.provider.run.scope.costCeilingUsdMicros;
    demand(
      holdUsdMicros <= approved.perRunUsdMicros,
      "per_run_budget_exceeded",
    );
    reason = "ledger_invalid";
    const spentUsdMicros = priorSpend(spend, run, now);
    const remainingUsdMicros =
      approved.totalUsdMicros - spentUsdMicros - holdUsdMicros;
    demand(remainingUsdMicros >= 0, "total_budget_exhausted");
    return {
      ...plan,
      taskId: approved.taskId,
      environment: approved.environment,
      runId: run.runId,
      approvalSha256: manifestSha256(approved),
      spentUsdMicros,
      holdUsdMicros,
      remainingUsdMicros,
      knownLimits,
    };
  } catch (error) {
    // Only the fixed codes above leave this function.
    return denied(
      error instanceof EvidenceError && error.path === REFUSED
        ? error.code
        : reason,
    );
  }
}
