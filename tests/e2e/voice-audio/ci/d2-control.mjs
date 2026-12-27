import { scanObjectForDeniedPatterns } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { PINS, checkBuild } from "../asterisk/readiness.mjs";
import {
  PINNED_FIELDS,
  compareResourcePins,
} from "../compose/resource-pins.mjs";
import {
  LIVE,
  bool,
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

function checkPbx(bytes, build) {
  // Raw drts-build.json, never a re-serialized subset of the package manifest.
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const manifest = JSON.parse(text);
  need(scanObjectForDeniedPatterns({ text, manifest }).ok);
  need(
    text === JSON.stringify(manifest, null, 2) + "\n" ||
      bytes.equals(manifestBytes(manifest)),
  );
  shape({
    lock: supplied,
    asteriskVersion: oneOf(build.asteriskVersion),
    pjprojectVersion: oneOf(build.pjprojectVersion),
    srtpVersion: oneOf(build.srtpVersion),
    requiredTimingModule: oneOf(build.requiredTimingModule),
    runtimeExecuted: oneOf(false),
    catalog: supplied,
    buildoptSum: supplied,
    elf: list(
      shape({
        file: supplied,
        external: bool,
        sha256: hash,
        bytes: positive,
        soname: supplied,
        needed: supplied,
        versionNeeds: supplied,
      }),
      1,
    ),
  })(manifest, "manifest");
  need(manifest.lock.sourceCommit === build.sourceCommit);
  const files = new Map(manifest.elf.map((entry) => [entry.file, entry]));
  need(files.size === manifest.elf.length);
  for (const module of PINS.requiredModules.filter((name) =>
    name.endsWith(".so"),
  )) {
    need(
      files.get("opt/drts-pbx/lib/asterisk/modules/" + module)?.external ===
        false,
    );
  }
}

function materials(snapshot, plan, grant, deployment) {
  shape({
    readAt: timestamp,
    totalCount: nat,
    rows: list(shape({ reference: controlledArtifact, bytes: supplied }), 2),
  })(snapshot, "materials");
  need(snapshot.totalCount === snapshot.rows.length);
  const artifacts = new Map();
  let total = 0;
  for (const { reference, bytes } of snapshot.rows) {
    need(bytes instanceof Uint8Array && bytes.byteLength > 0);
    total += bytes.byteLength;
    need(total <= maxControlBytes && !artifacts.has(reference.uri));
    const copy = Buffer.from(bytes);
    verifyArtifactBytes(reference, copy);
    artifacts.set(reference.uri, copy);
  }
  const { executionAuthorization } = grant;
  const raw = artifacts.get(executionAuthorization.uri);
  const receipt = JSON.parse(raw.toString("utf8"));
  need(
    raw.equals(manifestBytes(receipt)) &&
      scanObjectForDeniedPatterns(receipt).ok,
  );
  const { run, output } = plan.provider;
  checkPbx(artifacts.get(run.scope.pbxModuleManifest.uri), deployment.build);
  // Only an already redacted trace projection can be staged. Opaque binary,
  // audio, free text and extra fields cannot hide behind a matching digest.
  for (const { trace, ...summary } of output) {
    need(artifacts.get(trace.uri).equals(manifestBytes(summary)));
  }
  need(artifacts.size === output.length + 2);
  return {
    candidateSha: plan.candidateSha,
    provider: { executionAuthorization, receipt },
    artifacts,
  };
}

function encode(map) {
  return Array.from(map, ([uri, bytes]) => [
    uri,
    Buffer.from(bytes).toString("base64"),
  ]);
}

function stage(provider, control) {
  const { hosted, spend } = control;
  const payload = {
    provider,
    control: {
      ...control,
      hosted: { ...hosted, artifacts: encode(hosted.artifacts) },
      spend: { ...spend, receipts: encode(spend.receipts) },
    },
  };
  const json = manifestBytes(payload);
  need(json.length <= maxControlBytes);
  const text = json.toString("utf8");
  need(scanObjectForDeniedPatterns({ payload, text }).ok);
  return text;
}

function denied(reason) {
  return { ok: false, reason, liveAuthorized: false, livePasses: 0 };
}

/** Protected controller only. No default transport, ambient env or staging sink. */
export async function preflightD2Control(workflow, sources) {
  let reason = "invalid_control";
  try {
    const env = structuredClone(workflow);
    const { clock = () => new Date().toISOString() } = sources;
    need(typeof sources.get === "function");
    const started = clock();
    timestamp(started, "started");
    let oldest = Date.parse(started);
    function observe(snapshot) {
      timestamp(snapshot.readAt, "readAt");
      const read = Date.parse(snapshot.readAt);
      const now = clock();
      timestamp(now, "now");
      need(read <= Date.parse(now));
      oldest = Math.min(oldest, read);
      return structuredClone(snapshot);
    }
    function fresh() {
      const now = clock();
      timestamp(now, "now");
      return (
        Date.parse(now) >= Date.parse(started) &&
        Date.parse(now) - oldest <= MAX_READBACK_AGE_SECONDS * 1000
      );
    }

    const plan = observe(await sources.readPlan());
    planShape(plan, "plan");
    checkWorkflow(env, plan);
    reason = "unverified_materials";
    const grant = observe(await sources.readGrant());
    grantShape(grant, "grant");
    const deployment = observe(await sources.readDeployment());
    deploymentShape(deployment, "deployment");
    const rates = observe(await sources.readRates());
    ratesShape(rates, "rates");
    checkBindings(plan, grant, deployment, rates);
    const hosted = materials(
      observe(await sources.readArtifacts()),
      plan,
      grant,
      deployment,
    );
    hosted.pricing = rates.pricing;
    if (!fresh()) return denied("stale_control");

    const { provider, run, candidateSha } = plan;
    const control = {
      hosted,
      run,
      approval: grant.approval,
      capabilities: deployment.capabilities,
    };
    const { result, spend } = await checkedLedger(
      { candidateSha, profile: LIVE, provider },
      {
        ...control,
        hosted: {
          ...hosted,
          event: env.GITHUB_EVENT_NAME,
          checkoutSha: env.CHECKOUT_SHA,
        },
      },
      sources,
      observe,
      started,
    );
    if (!result.ok) return result;
    // A receipt without a settlement is ignored for accounting by DEV-27.
    // Do not forward arbitrary bytes, even when the pin matches.
    for (const { settlementReceipt, ...record } of spend.records) {
      const bytes = spend.receipts.get(settlementReceipt?.uri);
      if (bytes) need(Buffer.from(bytes).equals(manifestBytes(record)));
    }

    reason = "unsafe_control";
    const D2_CONTROL = stage(provider, { ...control, spend });
    if (!fresh()) return denied("stale_control");
    const dispatch = await preflightD2Dispatch(
      { ...env, D2_CONTROL },
      sources.get,
      clock,
    );
    if (!dispatch.ok) return dispatch;
    if (!fresh()) return denied("stale_control");
    const summary = JSON.parse(dispatch.json);
    for (const field of [
      "spentUsdMicros",
      "holdUsdMicros",
      "remainingUsdMicros",
      "approvalSha256",
    ]) {
      need(summary[field] === result[field]);
    }
    return dispatch;
  } catch {
    return denied(reason);
  }
}
