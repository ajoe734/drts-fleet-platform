import { scanObjectForDeniedPatterns } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { checkBuild } from "../asterisk/readiness.mjs";
import {
  PINNED_FIELDS,
  compareResourcePins,
} from "../compose/resource-pins.mjs";
import {
  LIVE,
  check,
  commitSha,
  controlledArtifact,
  hash,
  list,
  manifestBytes,
  nat,
  oneOf,
  positive,
  shape,
  timestamp,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import {
  MAX_READBACK_AGE_SECONDS,
  preflightD2Dispatch,
} from "./d2-approval.mjs";
import { preflightD2Ledger } from "./d2-ledger.mjs";

const maxControlBytes = 48 * 1024;
const need = (ok) => check(ok, "controller", "unverified");
const supplied = (value) => need(value !== undefined);
const currentRun = shape({ runId: positive, attempt: oneOf(1) });
const identity = {
  readAt: timestamp,
  run: currentRun,
  candidateSha: commitSha,
};
const planShape = shape({
  ...identity,
  controllerSha: commitSha,
  provider: supplied,
});
const grantShape = shape({
  ...identity,
  runNamespaceHash: hash,
  costCeilingUsdMicros: positive,
  approverVerified: oneOf(true),
  revoked: oneOf(false),
  executionAuthorization: controlledArtifact,
  approval: shape({
    taskId: oneOf("VOICE-E2E-CI-001"),
    approverIdHash: hash,
    authorizationSha256: hash,
  }),
});
const deploymentShape = shape({
  readAt: timestamp,
  run: currentRun,
  resources: shape(
    Object.fromEntries(PINNED_FIELDS.map((name) => [name, supplied])),
  ),
  projectIdHash: hash,
  runnerIdHash: hash,
  runtimePrincipalHash: hash,
  build: supplied,
  capabilities: supplied,
});
const ratesShape = shape({
  readAt: timestamp,
  provider: supplied,
  model: supplied,
  region: supplied,
  protocol: supplied,
  pricing: shape({ sha256: hash, validFrom: timestamp, validUntil: timestamp }),
});

function checkWorkflow(env, { candidateSha, controllerSha, run }) {
  shape({
    GITHUB_REPOSITORY: oneOf("ajoe734/drts-fleet-platform"),
    GITHUB_EVENT_NAME: oneOf("workflow_dispatch"),
    GITHUB_REF: oneOf("refs/heads/main"),
    GITHUB_REF_PROTECTED: oneOf("true"),
    GITHUB_SHA: oneOf(controllerSha),
    GITHUB_RUN_ID: oneOf(String(run.runId)),
    GITHUB_RUN_ATTEMPT: oneOf(String(run.attempt)),
    CANDIDATE_SHA: oneOf(candidateSha),
    CHECKOUT_SHA: oneOf(candidateSha),
    PROFILE: oneOf(LIVE),
    GH_TOKEN: (token) => need(typeof token === "string" && token.trim() !== ""),
  })(env, "workflow");
  need(![candidateSha, controllerSha].includes("0".repeat(40)));
}

function checkBindings(plan, grant, deployment, rates) {
  const { scope, projectIdHash, runnerIdHash, runtimePrincipalHash } =
    plan.provider.run;
  for (const { run } of [grant, deployment]) {
    need(run.runId === plan.run.runId && run.attempt === plan.run.attempt);
  }
  need(
    grant.candidateSha === plan.candidateSha &&
      scope.candidateSha === plan.candidateSha &&
      grant.runNamespaceHash === scope.runNamespaceHash &&
      grant.costCeilingUsdMicros === scope.costCeilingUsdMicros &&
      grant.approval.authorizationSha256 ===
        grant.executionAuthorization.sha256,
  );
  need(
    projectIdHash === deployment.projectIdHash &&
      runnerIdHash === deployment.runnerIdHash &&
      runtimePrincipalHash === deployment.runtimePrincipalHash &&
      compareResourcePins(scope, deployment.resources).consistent &&
      checkBuild(deployment.build, "build", scope.runNamespaceHash).status ===
        "pass",
  );
  for (const field of ["provider", "model", "region", "protocol"]) {
    need(rates[field] === scope[field]);
  }
  need(rates.pricing.sha256 === scope.pricingSha256);
}

// DEV-27 deliberately returns only a verdict. Retain the very snapshots it
// verifies, never re-query storage or accept a caller's reconstruction of spend.
async function checkedLedger(request, control, sources, observe, readAt) {
  const { readRecords, readPins, readReceipt, get, clock } = sources;
  need(readRecords !== readPins && typeof readReceipt === "function");
  let records, pins;
  const receipts = new Map();
  const result = await preflightD2Ledger(request, control, {
    get,
    clock,
    async readRecords() {
      const snapshot = observe(await readRecords());
      records = snapshot.rows;
      return snapshot;
    },
    async readPins() {
      const snapshot = observe(await readPins());
      pins = snapshot.rows;
      return snapshot;
    },
    async readReceipt(uri) {
      const snapshot = observe(await readReceipt(uri));
      if (snapshot.bytes !== null) receipts.set(uri, snapshot.bytes);
      return snapshot;
    },
  });
  if (!result.ok) return { result };
  const runs = [
    control.run,
    ...pins.map(({ runId, attempt, recordSha256 }) => ({
      runId,
      attempt,
      recordSha256,
    })),
  ];
  return { result, spend: { readAt, runs, records, receipts } };
}
