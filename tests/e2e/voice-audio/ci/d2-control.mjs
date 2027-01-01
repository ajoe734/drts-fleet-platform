import { isDeepStrictEqual } from "node:util";
import {
  ASTERISK_PILOT_CUSTOM_MODULES,
  ASTERISK_REQUIRED_MODULES,
} from "../../../../infra/gcp/voice-pbx/lib/constants.ts";
import pbxLock from "../../../../operations/verification/voice-pbx-release-build/inputs.lock.json" with { type: "json" };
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

// The protected in-process dispatch consumes JSON directly. Each budget
// covers a whole snapshot, including all previous attempts.
export const maxMaterialBytes = 96 * 1024;
export const maxReceiptBytes = 16 * 1024;
export const maxStagedBytes = 192 * 1024;
const maxAge = MAX_READBACK_AGE_SECONDS * 1000;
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

function workflowNumber(id) {
  positive(Number(id), "workflowId");
  need(String(Number(id)) === id);
}

const workflowFields = {
  GITHUB_REPOSITORY: oneOf("ajoe734/drts-fleet-platform"),
  GITHUB_EVENT_NAME: oneOf("workflow_dispatch"),
  GITHUB_REF: oneOf("refs/heads/main"),
  GITHUB_REF_PROTECTED: oneOf("true"),
  GITHUB_SHA: commitSha,
  GITHUB_RUN_ID: workflowNumber,
  GITHUB_RUN_ATTEMPT: oneOf("1"),
  CANDIDATE_SHA: commitSha,
  CHECKOUT_SHA: commitSha,
  PROFILE: oneOf(LIVE),
  GH_TOKEN: (token) =>
    need(typeof token === "string" && /^[!-~]+$/u.test(token)),
};

function checkWorkflow(env, fields = workflowFields) {
  shape(fields)(env, "workflow");
  need(env.CANDIDATE_SHA === env.CHECKOUT_SHA);
  need(![env.CANDIDATE_SHA, env.GITHUB_SHA].includes("0".repeat(40)));
}

// The protected reader validates the same eleven fields before the first GET.
function selectWorkflow(env, fields) {
  const workflow = Object.fromEntries(
    Object.keys(fields).map((key) => [key, env[key]]),
  );
  checkWorkflow(workflow, fields);
  return workflow;
}

export function selectD2Workflow(env) {
  return selectWorkflow(env, workflowFields);
}

// Recovery can run again, but its subject is always the first attempt.
// Keep this validator out of all approval, preflight and execution paths.
export function selectD2Recovery(env) {
  return selectWorkflow(env, {
    ...workflowFields,
    GITHUB_RUN_ATTEMPT: workflowNumber,
  });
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

// Charge the visible range before copying. structuredClone on a subarray
// would also copy the rest of the store's backing buffer.
function boundedCopy(remaining) {
  return (bytes) => {
    need(bytes instanceof Uint8Array && bytes.byteLength <= remaining);
    remaining -= bytes.byteLength;
    return Buffer.from(bytes);
  };
}

// DEV-27 deliberately returns only a verdict. Retain the very snapshots it
// verifies, never re-query storage or accept a caller's reconstruction of spend.
async function checkedLedger(request, control, sources, reads) {
  const { observe, started } = reads;
  const { readRecords, readPins, readReceipt, get, clock } = sources;
  need(readRecords !== readPins && typeof readReceipt === "function");
  let records, pins;
  const receipts = new Map();
  const copyReceipt = boundedCopy(maxReceiptBytes);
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
      const raw = await readReceipt(uri);
      shape({ readAt: timestamp, bytes: supplied })(raw, "receipt");
      const { readAt, bytes } = raw;
      reads.record(readAt);
      if (bytes === null) return { readAt, bytes: null };
      const copy = copyReceipt(bytes);
      receipts.set(uri, copy);
      return { readAt, bytes: copy };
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
  return { result, pins, spend: { readAt: started, runs, records, receipts } };
}

const catalog = { ASTERISK_REQUIRED_MODULES, ASTERISK_PILOT_CUSTOM_MODULES };
const library = (name) =>
  need(typeof name === "string" && /^[a-zA-Z0-9_.+-]{1,128}$/u.test(name));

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
    lock: (value) => need(isDeepStrictEqual(value, pbxLock)),
    asteriskVersion: oneOf(build.asteriskVersion),
    pjprojectVersion: oneOf(build.pjprojectVersion),
    srtpVersion: oneOf(build.srtpVersion),
    requiredTimingModule: oneOf(build.requiredTimingModule),
    runtimeExecuted: oneOf(false),
    catalog: (value) => need(isDeepStrictEqual(value, catalog)),
    buildoptSum: (value) =>
      need(typeof value === "string" && /^[a-f0-9]{32}$/u.test(value)),
    elf: list(
      shape({
        file: (path) => {
          need(typeof path === "string");
          for (const name of path.split("/")) {
            library(name);
            need(name !== "." && name !== "..");
          }
        },
        external: bool,
        sha256: hash,
        bytes: positive,
        soname: (name) => {
          if (name !== null) library(name);
        },
        needed: list(library),
        versionNeeds: list(list(library, 2, 2)),
      }),
      1,
    ),
  })(manifest, "manifest");
  const files = new Map(manifest.elf.map((entry) => [entry.file, entry]));
  need(files.size === manifest.elf.length);
  need(files.get("opt/drts-pbx/sbin/asterisk")?.external === false);
  for (const module of PINS.requiredModules.filter((name) =>
    name.endsWith(".so"),
  )) {
    need(
      files.get("opt/drts-pbx/lib/asterisk/modules/" + module)?.external ===
        false,
    );
  }
}

function materials(snapshot, plan, grant, deployment, pricing) {
  shape({
    readAt: timestamp,
    totalCount: nat,
    rows: list(shape({ reference: controlledArtifact, bytes: supplied }), 2),
  })(snapshot, "materials");
  need(snapshot.totalCount === snapshot.rows.length);
  const artifacts = new Map();
  const copyMaterial = boundedCopy(maxMaterialBytes);
  for (const { reference, bytes } of snapshot.rows) {
    need(!artifacts.has(reference.uri) && bytes.byteLength > 0);
    const copy = copyMaterial(bytes);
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
  list(supplied)(output, "output");
  for (const { trace, ...summary } of output) {
    need(artifacts.get(trace.uri).equals(manifestBytes(summary)));
  }
  need(artifacts.size === output.length + 2);
  return {
    candidateSha: plan.candidateSha,
    provider: { executionAuthorization, receipt },
    pricing,
    artifacts,
  };
}

function stage(provider, control) {
  const { hosted, spend } = control;
  // Count the exact JSON envelope (including URI keys and empty string
  // quotes) before allocating the base64 strings. Padding is per entry.
  let encodedBytes = 0;
  function slots(map) {
    return Array.from(map, ([uri, bytes]) => {
      encodedBytes += 4 * Math.ceil(bytes.length / 3);
      return [uri, ""];
    });
  }
  const artifacts = slots(hosted.artifacts);
  const receipts = slots(spend.receipts);
  const payload = {
    provider,
    control: {
      ...control,
      hosted: { ...hosted, artifacts },
      spend: { ...spend, receipts },
    },
  };
  const size = manifestBytes(payload).length + encodedBytes;
  need(size <= maxStagedBytes);
  for (const [map, entries] of [
    [hosted.artifacts, artifacts],
    [spend.receipts, receipts],
  ]) {
    for (const entry of entries)
      entry[1] = map.get(entry[0]).toString("base64");
  }
  const json = manifestBytes(payload);
  need(json.length === size);
  const text = json.toString("utf8");
  need(scanObjectForDeniedPatterns({ payload, text }).ok);
  return text;
}

function denied(reason) {
  return { ok: false, reason, liveAuthorized: false, livePasses: 0 };
}

// Keep one age bound across both preflights, including the time spent
// waiting for responses. A new request must not renew a cached response.
function readbacks(time) {
  let latest = 0;
  function clock() {
    const value = time();
    timestamp(value, "now");
    need(Date.parse(value) >= latest);
    latest = Date.parse(value);
    return value;
  }
  const started = clock();
  let oldest = latest;
  function record(readAt) {
    const read = Date.parse(readAt);
    need(read <= Date.parse(clock()));
    oldest = Math.min(oldest, read);
  }
  function observe(snapshot) {
    const copy = structuredClone(snapshot);
    timestamp(copy.readAt, "readAt");
    record(copy.readAt);
    return copy;
  }
  const fresh = () => Date.parse(clock()) - oldest <= maxAge;
  return { started, clock, record, observe, fresh };
}

// DEV-27 binds each job to its run. Also bind the current workflow revision
// to the measured controller, distinct from the candidate checkout.
function githubReader(transport, plan, reads) {
  return async (url, options) => {
    const response = await transport(url, {
      ...options,
      headers: { ...options.headers, "Cache-Control": "no-cache" },
    });
    const { headers, status, redirected } = response;
    need(!redirected);
    const date = headers.get("date");
    if (date !== null) {
      reads.record(date);
      need(Date.parse(reads.clock()) - Date.parse(date) <= maxAge);
    }
    if (!url.includes("/actions/workflows/")) return response;
    return {
      headers,
      status,
      redirected,
      async json() {
        const body = await response.json();
        for (const row of body.workflow_runs) {
          if (row.id === plan.run.runId)
            need(row.head_sha === plan.controllerSha);
        }
        return body;
      },
    };
  };
}

/** Protected controller only. No default transport, ambient env or staging sink. */
export async function preflightD2Control(workflow, sources, capture) {
  let reason = "invalid_control";
  try {
    const env = structuredClone(workflow);
    checkWorkflow(env);
    const { clock: time = () => new Date().toISOString(), get: transport } =
      sources;
    need(typeof transport === "function");
    const reads = readbacks(time);
    const { observe, fresh, clock } = reads;
    const plan = observe(await sources.readPlan());
    planShape(plan, "plan");
    need(
      plan.candidateSha === env.CANDIDATE_SHA &&
        plan.controllerSha === env.GITHUB_SHA &&
        String(plan.run.runId) === env.GITHUB_RUN_ID,
    );
    reason = "unverified_materials";
    const grant = observe(await sources.readGrant());
    grantShape(grant, "grant");
    const deployment = observe(await sources.readDeployment());
    deploymentShape(deployment, "deployment");
    const rates = observe(await sources.readRates());
    ratesShape(rates, "rates");
    checkBindings(plan, grant, deployment, rates);
    // Check sizes before copying bytes out of the store.
    const snapshot = await sources.readArtifacts();
    const hosted = materials(snapshot, plan, grant, deployment, rates.pricing);
    reads.record(snapshot.readAt);
    const get = githubReader(transport, plan, reads);
    if (!fresh()) return denied("stale_control");

    const { provider, run, candidateSha } = plan;
    const control = {
      hosted,
      run,
      approval: grant.approval,
      capabilities: deployment.capabilities,
    };
    const { result, spend, pins } = await checkedLedger(
      { candidateSha, profile: LIVE, provider },
      {
        ...control,
        hosted: {
          ...hosted,
          event: env.GITHUB_EVENT_NAME,
          checkoutSha: env.CHECKOUT_SHA,
        },
      },
      { ...sources, get, clock },
      reads,
    );
    if (!result.ok) return result;
    // A receipt without a settlement is ignored for accounting by DEV-27.
    // Do not forward arbitrary bytes, even when the pin matches.
    for (const { settlementReceipt, ...record } of spend.records) {
      const bytes = spend.receipts.get(settlementReceipt?.uri);
      if (bytes) need(bytes.equals(manifestBytes(record)));
    }

    // The ledger walk can take many requests. Recheck the grant before the
    // final dispatch measures the remaining authorization and price windows.
    reason = "grant_changed";
    const current = observe(await sources.readGrant());
    grantShape(current, "grant");
    need(isDeepStrictEqual(current, { ...grant, readAt: current.readAt }));

    reason = "unsafe_control";
    const D2_CONTROL = stage(provider, { ...control, spend });
    if (!fresh()) return denied("stale_control");
    let verified;
    const dispatch = await preflightD2Dispatch(
      { ...env, D2_CONTROL },
      get,
      clock,
      capture &&
        ((snapshot) => {
          verified = snapshot;
        }),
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
    // Both independent verdicts and the common freshness bound must agree.
    // Keep the job IDs from the independent inventory for the journal CAS.
    // They are private and are not part of the v1 spend or public summary.
    capture?.({ ...verified, pins });
    return dispatch;
  } catch {
    return denied(reason);
  }
}
