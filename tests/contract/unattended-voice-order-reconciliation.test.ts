import { execFile } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = resolve(__dirname, "../..");
const verification = join(root, "operations/verification");
const verifier = join(verification, "unattended-voice-eval.mjs");
const cli = join(verification, "unattended-voice-order-reconciliation.mjs");

const sha = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");
const pair = () => generateKeyPairSync("ed25519");
const pem = (key: KeyObject) =>
  key.export({ type: "spki", format: "pem" }).toString();
const fingerprint = (key: KeyObject) =>
  sha(key.export({ type: "spki", format: "der" }));
function signJson(json: string, key: KeyObject) {
  const raw = Buffer.from(json);
  return {
    payload: raw.toString("base64url"),
    signature: sign(null, raw, key).toString("base64url"),
  };
}
const envelope = (value: unknown, key: KeyObject) =>
  signJson(JSON.stringify(value), key);

const durationMs = 40_000;
const origin = Date.now() - durationMs - 100_000;
const at = (ms: number) => new Date(origin + ms).toISOString();

const directories: string[] = [];
afterAll(() => {
  for (const dir of directories) {
    rmSync(dir, { force: true, recursive: true });
  }
});

interface HoldoutScenario {
  id: string;
  ground_truth: {
    pickup: { address: string; landmark: string; lat: number; lng: number };
    dropoff: { address: string; landmark: string; lat: number; lng: number };
    passenger_count: number;
    passenger_phone: string;
    expected_outcome: string;
  };
}

const holdoutRaw = readFileSync(
  join(root, "tests/fixtures/unattended-voice/holdout.json"),
);
const holdoutScenarios = JSON.parse(holdoutRaw.toString("utf8"))
  .scenarios as HoldoutScenario[];
const modelsRaw = readFileSync(
  join(root, "tests/fixtures/unattended-voice/models-profiles.json"),
);
const modelsParsed = JSON.parse(modelsRaw.toString("utf8"));
const toolCatalogSha256 = sha(
  Buffer.from(JSON.stringify(modelsParsed.tools_catalog.tools)),
);

type CandidateId = "twm_llm_twm" | "openai_realtime";

const SCOPE_ALLOWED = "scope-sandbox-a";
const SCOPE_EXTRA = "scope-sandbox-b";
const SCOPE_UNAPPROVED = "scope-prod-forbidden";
const DRIVER_APPROVED_1 = "drv-sandbox-01";
const DRIVER_APPROVED_2 = "drv-sandbox-02";
const DRIVER_UNAPPROVED = "drv-prod-99";
const VEHICLE_APPROVED_1 = "veh-sandbox-01";
const VEHICLE_APPROVED_2 = "veh-sandbox-02";
const VEHICLE_UNAPPROVED = "veh-prod-99";

interface CallFixture {
  call_id: string;
  scenario_id: string;
  input_audio_sha256: string;
  voiceSessionId: string | null;
  confirmations: Array<Record<string, unknown>>;
  receipts: Array<Record<string, unknown>>;
  orderIds: string[];
  dispatchWorkItems: Array<Record<string, unknown>>;
  dispatchJobs: Array<Record<string, unknown>>;
  dispatchAssignments: Array<Record<string, unknown>>;
  driverTasks: Array<Record<string, unknown>>;
  dispatchTraces: Array<Record<string, unknown>>;
}

// One persisted ops.phase1_dispatch_trace_logs row; keys the writer leaves out
// of `details` are exported as null.
const dispatchTrace = (
  orderId: string,
  eventType: string,
  ms: number,
  details: Record<string, unknown> = {},
) => ({
  traceId: `trc-${orderId}-${eventType}-${ms}`,
  orderId,
  eventType,
  createdAt: at(ms),
  dispatchJobId: null,
  reasonCode: null,
  assignmentId: null,
  taskId: null,
  driverId: null,
  vehicleId: null,
  ...details,
});

interface FixtureOptions {
  profiles?: CandidateId[];
  outcomeByScenario?: Record<string, string>;
  noSupplyScenarios?: string[];
  retryScenarios?: string[];
}

function createFixture(options: FixtureOptions = {}) {
  const profiles: CandidateId[] = options.profiles ?? [
    "twm_llm_twm",
    "openai_realtime",
  ];
  const outcomeByScenario = options.outcomeByScenario ?? {};
  const noSupplySet = new Set(options.noSupplyScenarios ?? []);
  const retrySet = new Set(options.retryScenarios ?? []);

  const scratch = mkdtempSync(join(tmpdir(), "uv-order-"));
  directories.push(scratch);
  const write = (name: string, value: unknown) => {
    const path = join(scratch, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const writeRaw = (name: string, raw: string) => {
    const path = join(scratch, name);
    writeFileSync(path, raw);
    return path;
  };

  const signers = {
    authority: pair(),
    executor: pair(),
    trust: pair(),
    carrierLedger: pair(),
    providerLedger: pair(),
    carrier: pair(),
    provider: pair(),
    human: pair(),
    gcp: pair(),
    isolation: pair(),
    readback: pair(),
  };

  const run = {
    repository: "ajoe734/drts-fleet-platform",
    workflow_sha: "b".repeat(40),
    run_id: "555001",
    run_attempt: 1,
  };
  const base = {
    schema_version: 2,
    candidate_sha: "a".repeat(40),
    environment: "isolated-pstn",
    run,
    holdout_sha256: sha(holdoutRaw),
    policy_sha256: sha(modelsRaw),
    load_multiplier: 1,
  };

  const scenarioIds = holdoutScenarios.map((s) => s.id);
  const scenariosById = new Map(holdoutScenarios.map((s) => [s.id, s]));
  const audio = Object.fromEntries(scenarioIds.map((id) => [id, sha(id)]));
  const authorized = profiles.map((id) =>
    id === "openai_realtime"
      ? {
          id,
          topology: "gateway_sip",
          runtime_profile_sha256: sha(id),
          tool_catalog_sha256: toolCatalogSha256,
        }
      : {
          id,
          topology: "gateway_sip",
          runtime_profile_sha256: sha(id),
        },
  );
  const approval = {
    ...base,
    evidence_class: "hosted_pstn_authorization",
    authorization_ref: "AUTH-UV-LIVE-ORDER-FIXTURE",
    approved_at: at(-2000),
    expires_at: at(durationMs + 20_000),
    currency: "TWD",
    profiles: authorized,
    scenario_audio_sha256: audio,
    carrier_approval_digest: sha("carrier-approval"),
    provider_approval_digest: sha("provider-approval"),
    billing_approval_digest: sha("billing-approval"),
    privacy_approval_digest: sha("privacy-approval"),
  };
  const authorization_sha256 = sha(JSON.stringify(approval));

  const batches = authorized.map(({ id, runtime_profile_sha256 }, index) => {
    const calls = scenarioIds.map((scenario_id, i) => ({
      call_id: `call-${index}-${i}`,
      scenario_id,
      input_audio_sha256: audio[scenario_id]!,
    }));
    const drill = { succeeded: true, elapsed_ms: 100 };
    const measurements: Record<string, unknown> = {
      ...(id === "openai_realtime"
        ? { tool_catalog_sha256: toolCatalogSha256 }
        : {}),
      cases: calls.map(({ scenario_id, input_audio_sha256 }) => ({
        scenario_id,
        input_audio_sha256,
        outcome: outcomeByScenario[scenario_id] ?? "booked",
        first_audio_ms: 100,
        barge_in_ms: null,
        reconnect_ms: null,
        checked_fields: 5,
        correct_fields: 5,
      })),
      drills: { barge_in: drill, reconnect: drill, handoff: drill },
    };
    const binding = {
      run,
      candidate_sha: base.candidate_sha,
      authorization_sha256,
      candidate_id: id,
      runtime_profile_sha256,
      measurement_sha256: sha(JSON.stringify(measurements)),
    };
    const billing: Record<string, unknown> = { currency: approval.currency };
    return {
      binding,
      batch_id: `batch-${index}`,
      calls,
      measurements,
      billing,
      isNative: id === "openai_realtime",
    };
  });

  const ledger = {
    carrier: signers.carrierLedger,
    provider: signers.providerLedger,
  };
  const source = (role: "carrier" | "provider" | "gcp" | "human") => ({
    identity: `source-${role}`,
    source: {
      carrier: "carrier_usage_ledger",
      provider: "provider_usage_ledger",
      gcp: "gcp_billing_export",
      human: "human_handling_records",
    }[role],
    public_key: pem(signers[role].publicKey),
    ledger_key_sha256:
      role === "carrier" || role === "provider"
        ? fingerprint(ledger[role].publicKey)
        : null,
  });

  const registry = {
    schema_version: 1,
    evidence_class: "offline_source_trust_registry",
    candidate_sha: base.candidate_sha,
    authorization_sha256,
    run,
    authority_key_sha256: fingerprint(signers.authority.publicKey),
    executor_key_sha256: fingerprint(signers.executor.publicKey),
    sources: {
      carrier: source("carrier"),
      provider: source("provider"),
      gcp: source("gcp"),
      human: source("human"),
    },
    batches: batches.map(({ binding, batch_id, calls }) => ({
      ...binding,
      batch_id,
      calls,
    })),
  };

  const recordArgs = (["carrier", "provider"] as const).flatMap((role) => {
    const { identity, source: sourceName } = registry.sources[role];
    const receipts = batches.map(({ binding, batch_id, calls, billing }) => {
      const receipt = {
        schema_version: 1,
        ...binding,
        source: sourceName,
        identity,
        batch_id,
        currency: approval.currency,
        period: { start: at(0), end: at(durationMs) },
        allocation: null,
        rows: calls.map(({ call_id }) => ({
          call_id,
          record_id: `${role}-${call_id}`,
          amount_micros: 1,
        })),
      };
      billing[role] = envelope(
        {
          ...binding,
          source: sourceName,
          evidence_sha256: sha(JSON.stringify(receipt)),
          amount_micros: calls.length,
        },
        ledger[role].privateKey,
      );
      return envelope(receipt, signers[role].privateKey);
    });
    return [`--${role}-records`, write(role, { schema_version: 1, receipts })];
  });

  const report = {
    ...base,
    evidence_class: "live_pstn",
    authorization_sha256,
    started_at: at(0),
    finished_at: at(durationMs),
    profiles: batches.map(({ binding, measurements, billing }) => ({
      candidate_id: binding.candidate_id,
      runtime_profile_sha256: binding.runtime_profile_sha256,
      ...measurements,
      billing,
    })),
  };
  const reportEnvelope = envelope(report, signers.executor.privateKey);
  const reportSha256 = sha(JSON.stringify(report));
  const registryEnvelope = envelope(registry, signers.trust.privateKey);
  const registrySha256 = sha(JSON.stringify(registry));

  const hostedAuthPath = write(
    "auth.json",
    envelope(approval, signers.authority.privateKey),
  );
  const hostedEvidencePath = write("evidence.json", reportEnvelope);
  const registryPath = write("registry.json", registryEnvelope);

  const isolationManifest: Record<string, unknown> = {
    schema_version: 1,
    evidence_class: "sandbox_dispatch_isolation_manifest",
    manifest_id: "manifest-uv-001",
    candidate_sha: base.candidate_sha,
    authorization_sha256,
    run,
    load_multiplier: base.load_multiplier,
    issued_at: at(-1000),
    allowed_resource_scope_ids: [SCOPE_ALLOWED, SCOPE_EXTRA],
    allowed_driver_ids: [DRIVER_APPROVED_1, DRIVER_APPROVED_2],
    allowed_vehicle_ids: [VEHICLE_APPROVED_1, VEHICLE_APPROVED_2],
  };

  const scopeOrders: Array<Record<string, unknown>> = [];
  const readbackBatches = batches.map(({ binding, batch_id, calls }, pIdx) => {
    const readbackCalls: CallFixture[] = calls.map(
      ({ call_id, scenario_id, input_audio_sha256 }, cIdx) => {
        const outcome = outcomeByScenario[scenario_id] ?? "booked";
        const gt = scenariosById.get(scenario_id)!.ground_truth;
        const voiceSessionId = `sess-${pIdx}-${cIdx}`;
        if (outcome !== "booked") {
          return {
            call_id,
            scenario_id,
            input_audio_sha256,
            voiceSessionId,
            confirmations: [],
            receipts: [],
            orderIds: [],
            dispatchWorkItems: [],
            dispatchJobs: [],
            dispatchAssignments: [],
            driverTasks: [],
            dispatchTraces: [],
          };
        }
        const intentId = `int-${pIdx}-${cIdx}`;
        const confirmationId = `conf-${pIdx}-${cIdx}`;
        const commandId = `cmd-${pIdx}-${cIdx}`;
        const orderId = `ord-${pIdx}-${cIdx}`;
        const workId = `wrk-${pIdx}-${cIdx}`;
        const jobId = `job-${pIdx}-${cIdx}`;
        const isNoSupply = noSupplySet.has(scenario_id);
        const isRetry = retrySet.has(scenario_id);
        const scopeId = cIdx % 2 === 0 ? SCOPE_ALLOWED : SCOPE_EXTRA;

        scopeOrders.push({
          orderId,
          callId: call_id,
          voiceSessionId,
          voiceIntentId: intentId,
          customerConfirmationId: confirmationId,
          resourceScopeId: scopeId,
          status: isNoSupply ? "no_supply" : "assigned",
          aggregateVersion: 2,
          createdAt: at(1000 + cIdx * 10),
          pickup: {
            address: gt.pickup.address,
            addressName: gt.pickup.landmark,
            lat: gt.pickup.lat,
            lng: gt.pickup.lng,
          },
          dropoff: {
            address: gt.dropoff.address,
            addressName: gt.dropoff.landmark,
            lat: gt.dropoff.lat,
            lng: gt.dropoff.lng,
          },
          bookingRequirements: {
            passengerCount: gt.passenger_count,
          },
        });

        const dispatchAssignments: Array<Record<string, unknown>> = [];
        const driverTasks: Array<Record<string, unknown>> = [];
        const tracedAt = 2000 + cIdx * 10;
        const dispatchTraces: Array<Record<string, unknown>> = [];

        if (isNoSupply) {
          dispatchTraces.push(
            dispatchTrace(orderId, "dispatch.no_supply_escalated", tracedAt, {
              dispatchJobId: jobId,
              reasonCode: "no_eligible_supply",
            }),
          );
        } else {
          dispatchTraces.push(
            dispatchTrace(orderId, "dispatch.matching", tracedAt, {
              dispatchJobId: jobId,
            }),
          );
          const offers = isRetry
            ? [
                [DRIVER_APPROVED_2, VEHICLE_APPROVED_2, "rejected", "rejected"],
                [
                  DRIVER_APPROVED_1,
                  VEHICLE_APPROVED_1,
                  "assigned",
                  "pending_acceptance",
                ],
              ]
            : [
                [
                  DRIVER_APPROVED_1,
                  VEHICLE_APPROVED_1,
                  "assigned",
                  "pending_acceptance",
                ],
              ];
          offers.forEach(
            ([driverId, vehicleId, status, taskStatus], offerIndex) => {
              const round = offerIndex + 1;
              const offer = {
                assignmentId: `asgn-${pIdx}-${cIdx}-r${round}`,
                dispatchJobId: jobId,
                taskId: `task-${pIdx}-${cIdx}-r${round}`,
                driverId,
                vehicleId,
              };
              dispatchAssignments.push({
                ...offer,
                orderId,
                resourceScopeId: scopeId,
                round,
                status,
              });
              driverTasks.push({
                ...offer,
                orderId,
                resourceScopeId: scopeId,
                status: taskStatus,
              });
              dispatchTraces.push(
                dispatchTrace(
                  orderId,
                  "dispatch.assigned",
                  tracedAt + round * 1000,
                  offer,
                ),
              );
            },
          );
        }

        return {
          call_id,
          scenario_id,
          input_audio_sha256,
          voiceSessionId,
          confirmations: [
            {
              confirmationId,
              voiceSessionId,
              intentId,
              action: "create_booking",
              confirmationPurpose: "create_booking",
              state: "consumed",
              decision: "confirm",
              consumedCommandId: commandId,
              confirmedAt: at(900 + cIdx * 10),
            },
          ],
          receipts: [
            {
              commandId,
              brandId: "brand-sandbox",
              callId: call_id,
              intentId,
              action: "create_owned_order",
              payloadHash: sha(commandId),
              status: "succeeded",
              orderId,
              resultVersion: 1,
              updatedAt: at(1050 + cIdx * 10),
            },
          ],
          orderIds: [orderId],
          dispatchWorkItems: [
            {
              workId,
              commandId,
              voiceSessionId,
              workType: "request_dispatch",
              dedupeKey: `${commandId}:request_dispatch`,
              payloadRef: commandId,
              status: "completed",
            },
          ],
          dispatchJobs: [
            {
              dispatchJobId: jobId,
              orderId,
              status: isNoSupply ? "no_supply" : "assigned",
            },
          ],
          dispatchAssignments,
          driverTasks,
          dispatchTraces,
        };
      },
    );
    return {
      candidate_id: binding.candidate_id,
      batch_id,
      runtime_profile_sha256: binding.runtime_profile_sha256,
      measurement_sha256: binding.measurement_sha256,
      calls: readbackCalls,
    };
  });

  const makeReadback = (manifestObj: Record<string, unknown>) => ({
    schema_version: 2,
    evidence_class: "offline_voice_order_readback",
    readback_id: "readback-uv-001",
    candidate_sha: base.candidate_sha,
    authorization_sha256,
    run,
    load_multiplier: base.load_multiplier,
    report_sha256: reportSha256,
    source_registry_sha256: registrySha256,
    isolation_manifest_sha256: sha(JSON.stringify(manifestObj)),
    captured_at: at(durationMs + 5000),
    window: { start: at(-500), end: at(durationMs + 1000) },
    covered_resource_scope_ids: [SCOPE_ALLOWED, SCOPE_EXTRA],
    scope_orders: scopeOrders,
    batches: readbackBatches,
  });

  const env: NodeJS.ProcessEnv = {
    UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY: pem(
      signers.authority.publicKey,
    ),
    UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY: pem(
      signers.executor.publicKey,
    ),
    UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY: pem(
      signers.providerLedger.publicKey,
    ),
    UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY: pem(
      signers.carrierLedger.publicKey,
    ),
    UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY: pem(signers.trust.publicKey),
    UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY: registryPath,
    UNATTENDED_VOICE_ISOLATION_MANIFEST_PUBLIC_KEY: pem(
      signers.isolation.publicKey,
    ),
    UNATTENDED_VOICE_ORDER_READBACK_PUBLIC_KEY: pem(signers.readback.publicKey),
  };

  const baseArgs = [
    "--expected-sha",
    base.candidate_sha,
    "--authorization-ref",
    approval.authorization_ref,
    "--load-multiplier",
    String(base.load_multiplier),
    "--hosted-authorization",
    hostedAuthPath,
    "--hosted-evidence",
    hostedEvidencePath,
    ...recordArgs,
  ];

  const runCli = async (
    manifestObj: Record<string, unknown>,
    readbackObj: Record<string, unknown>,
    extraEnv: NodeJS.ProcessEnv = {},
    opts: {
      manifestEnvelope?: Record<string, unknown>;
      readbackEnvelope?: Record<string, unknown>;
      omitFlags?: string[];
    } = {},
  ) => {
    const manifestPath = write(
      `manifest-${Math.random().toString(36).slice(2)}.json`,
      opts.manifestEnvelope ??
        envelope(manifestObj, signers.isolation.privateKey),
    );
    const readbackPath = write(
      `readback-${Math.random().toString(36).slice(2)}.json`,
      opts.readbackEnvelope ??
        envelope(readbackObj, signers.readback.privateKey),
    );
    const args = [...baseArgs];
    if (!opts.omitFlags?.includes("--isolation-manifest")) {
      args.push("--isolation-manifest", manifestPath);
    }
    if (!opts.omitFlags?.includes("--order-readback")) {
      args.push("--order-readback", readbackPath);
    }
    return new Promise<{
      code: number;
      stdout: string;
      stderr: string;
      json: Record<string, unknown>;
      manifestPath: string;
      readbackPath: string;
    }>((res) => {
      execFile(
        process.execPath,
        [cli, ...args],
        { env: { ...env, ...extraEnv }, timeout: 15_000 },
        (error, stdout, stderr) => {
          const code =
            error && "code" in error && typeof error.code === "number"
              ? error.code
              : error
                ? 1
                : 0;
          res({
            code,
            stdout,
            stderr,
            json: JSON.parse(stdout),
            manifestPath,
            readbackPath,
          });
        },
      );
    });
  };

  const runEvalReconcile = async () => {
    const evalOut = join(
      scratch,
      `eval-${Math.random().toString(36).slice(2)}.json`,
    );
    return new Promise<{ code: number; output: Record<string, unknown> }>(
      (res) => {
        execFile(
          process.execPath,
          [
            verifier,
            "--mode",
            "reconcile",
            "--dataset",
            "holdout",
            ...baseArgs,
            "--output",
            evalOut,
          ],
          { env, timeout: 15_000 },
          (error) => {
            const code = error ? 1 : 0;
            res({
              code,
              output: JSON.parse(readFileSync(evalOut, "utf8")),
            });
          },
        );
      },
    );
  };

  return {
    scratch,
    signers,
    env,
    base,
    baseArgs,
    isolationManifest,
    scopeOrders,
    readbackBatches,
    makeReadback,
    runCli,
    runEvalReconcile,
    write,
    writeRaw,
    signJson,
    envelope,
  };
}

describe("unattended-voice-order-reconciliation", () => {
  it("reproduces the pre-fix gap: eval --mode reconcile accepts self-reported booked calls with zero order evidence", async () => {
    const fx = createFixture({ profiles: ["twm_llm_twm"] });
    const evalRes = await fx.runEvalReconcile();
    expect(evalRes.code).toBe(0);
    expect(evalRes.output.scoring_status).toBe("offline_sources_reconciled");

    // Without the new signed inputs, the order reconciler stays unverified.
    const missingInputs = await fx.runCli(
      fx.isolationManifest,
      fx.makeReadback(fx.isolationManifest),
      {},
      { omitFlags: ["--isolation-manifest", "--order-readback"] },
    );
    expect(missingInputs.code).toBe(1);
    expect(missingInputs.json.status).toBe("unverified");

    // With signed inputs containing zero orders for 30 self-reported booked calls, it flags inconsistent.
    const emptyReadback = fx.makeReadback(fx.isolationManifest);
    emptyReadback.scope_orders = [];
    for (const batch of emptyReadback.batches) {
      for (const call of batch.calls) {
        call.confirmations = [];
        call.receipts = [];
        call.orderIds = [];
        call.dispatchWorkItems = [];
        call.dispatchJobs = [];
        call.dispatchAssignments = [];
        call.driverTasks = [];
        call.dispatchTraces = [];
      }
    }
    const orderRes = await fx.runCli(fx.isolationManifest, emptyReadback);
    expect(orderRes.code).toBe(1);
    expect(orderRes.json.status).toBe("inconsistent");
    const profiles = orderRes.json.profiles as Array<Record<string, unknown>>;
    expect(
      (profiles[0]!.linkage as Record<string, unknown>).booked_inconsistent,
    ).toBe(30);
  });

  it("passes with exit 0 for two candidates with dispatched, multi-round retry, legitimate no_supply, and non-booked calls without leaking sensitive data", async () => {
    const fx = createFixture({
      profiles: ["twm_llm_twm", "openai_realtime"],
      outcomeByScenario: {
        "UV-HOLD-003": "handoff_human",
        "UV-HOLD-004": "safely_terminated",
        "UV-HOLD-005": "callback_created",
      },
      noSupplyScenarios: ["UV-HOLD-002"],
      retryScenarios: ["UV-HOLD-001"],
    });
    const readback = fx.makeReadback(fx.isolationManifest);
    const res = await fx.runCli(fx.isolationManifest, readback);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.json.mode).toBe("offline_order_reconciliation");
    expect(res.json.synthetic_or_offline).toBe(true);
    expect(res.json.live_acceptance_granted).toBe(false);
    expect(res.json.evidence_class).toBe(
      "offline_order_dispatch_isolation_reconciliation",
    );
    expect(res.json.scoring_status).toBe("pending_live_telephony_verification");
    expect(res.json.notice).toBe(
      "Offline reconciliation only; must not be treated as live telephony acceptance or sandbox_dispatch_isolation_evidence.",
    );
    expect(res.json.status).toBe("consistent");
    expect(res.json.isolation_status).toBe("passed");
    expect(res.json.coordinate_comparison_policy).toBe(
      "exact_match_only_unmatched_reported_unknown",
    );

    const profiles = res.json.profiles as Array<{
      candidate_id: string;
      call_denominator: number;
      status: string;
      linkage: Record<string, number>;
      order_accuracy: Record<string, number>;
      dispatch_outcomes: Record<string, number>;
      isolation: Record<string, number>;
    }>;
    expect(profiles.map((p) => p.candidate_id)).toEqual([
      "openai_realtime",
      "twm_llm_twm",
    ]);
    for (const p of profiles) {
      expect(p.call_denominator).toBe(30);
      expect(p.status).toBe("consistent");
      expect(p.linkage.self_reported_booked).toBe(27);
      expect(p.linkage.booked_consistent).toBe(27);
      expect(p.linkage.booked_inconsistent).toBe(0);
      expect(p.linkage.self_reported_non_booked).toBe(3);
      expect(p.linkage.non_booked_consistent).toBe(3);
      expect(p.order_accuracy.matched).toBe(27);
      expect(p.order_accuracy.wrong_orders).toBe(0);
      expect(p.order_accuracy.unknown).toBe(0);
      // no_supply MUST be separated and never counted as dispatched.
      expect(p.dispatch_outcomes.dispatched).toBe(26);
      expect(p.dispatch_outcomes.no_supply).toBe(1);
      expect(p.dispatch_outcomes.unknown).toBe(0);
      expect(p.dispatch_outcomes.inconsistent).toBe(0);
      expect(p.isolation.violations).toBe(0);
    }

    // Verify zero sensitive data, keys, or paths in stdout.
    const out = res.stdout;
    expect(out).not.toContain("0988000201");
    expect(out).not.toContain("台北市信義區");
    expect(out).not.toContain("台北101世貿捷運站四號出口");
    expect(out).not.toContain("BEGIN PUBLIC KEY");
    expect(out).not.toContain(fx.scratch);
    expect(out).not.toContain("call-0-0");
    expect(out).not.toContain("ord-0-0");
    expect(out).not.toContain(DRIVER_APPROVED_1);
    expect(out).not.toContain(VEHICLE_APPROVED_1);
    expect(out).not.toContain(SCOPE_ALLOWED);
    expect(out).not.toContain("Voice Caller");
  });

  it("accepts a readback that carries only fields the dispatch writers persist", async () => {
    const fx = createFixture({ profiles: ["twm_llm_twm"] });
    const rb = fx.makeReadback(fx.isolationManifest);
    for (const call of rb.batches[0]!.calls) {
      // Executor receipts live in process memory only, and DispatchJobRecord
      // has no resource scope, so a real export can supply neither.
      expect(
        Object.keys(call).filter((key) => key.startsWith("dispatch")),
      ).toEqual([
        "dispatchWorkItems",
        "dispatchJobs",
        "dispatchAssignments",
        "dispatchTraces",
      ]);
      expect(Object.keys(call.dispatchJobs[0]!)).toEqual([
        "dispatchJobId",
        "orderId",
        "status",
      ]);
    }
    const res = await fx.runCli(fx.isolationManifest, rb);
    expect(res.json.reason).toBeUndefined();
    expect(res.json.status).toBe("consistent");
    expect(res.code).toBe(0);
  });

  it("keeps result unverified when call denominator is missing a call, has an extra call, duplicates a call, or drops a batch", async () => {
    const fx = createFixture({ profiles: ["twm_llm_twm", "openai_realtime"] });

    // Missing one call
    const missingCall = fx.makeReadback(fx.isolationManifest);
    missingCall.batches[0]!.calls = missingCall.batches[0]!.calls.slice(1);
    const r1 = await fx.runCli(fx.isolationManifest, missingCall);
    expect(r1.code).toBe(1);
    expect(r1.json.status).toBe("unverified");
    expect(r1.json.reason).toBe("call_denominator_mismatch");

    // Extra unregistered call
    const extraCall = fx.makeReadback(fx.isolationManifest);
    extraCall.batches[0]!.calls.push({
      ...extraCall.batches[0]!.calls[0]!,
      call_id: "call-extra-unregistered",
    });
    const r2 = await fx.runCli(fx.isolationManifest, extraCall);
    expect(r2.code).toBe(1);
    expect(r2.json.status).toBe("unverified");
    expect(r2.json.reason).toBe("call_denominator_mismatch");

    // Duplicate call_id replacing another call
    const dupCall = fx.makeReadback(fx.isolationManifest);
    dupCall.batches[0]!.calls[1] = {
      ...dupCall.batches[0]!.calls[1]!,
      call_id: dupCall.batches[0]!.calls[0]!.call_id,
    };
    const r3 = await fx.runCli(fx.isolationManifest, dupCall);
    expect(r3.code).toBe(1);
    expect(r3.json.status).toBe("unverified");
    expect(r3.json.reason).toBe("call_denominator_mismatch");

    // Missing one candidate batch
    const missingBatch = fx.makeReadback(fx.isolationManifest);
    missingBatch.batches = missingBatch.batches.slice(0, 1);
    const r4 = await fx.runCli(fx.isolationManifest, missingBatch);
    expect(r4.code).toBe(1);
    expect(r4.json.status).toBe("unverified");
    expect(r4.json.reason).toBe("call_denominator_mismatch");
  });

  describe("booked call 1:1 linkage", () => {
    it.each<
      [
        string,
        (
          rb: ReturnType<ReturnType<typeof createFixture>["makeReadback"]>,
        ) => void,
      ]
    >([
      [
        "pending receipt",
        (rb) => {
          rb.batches[0]!.calls[0]!.receipts[0]!.status = "pending";
        },
      ],
      [
        "rejected receipt",
        (rb) => {
          rb.batches[0]!.calls[0]!.receipts[0]!.status = "rejected";
        },
      ],
      [
        "duplicate receipt",
        (rb) => {
          rb.batches[0]!.calls[0]!.receipts.push({
            ...rb.batches[0]!.calls[0]!.receipts[0]!,
            commandId: "cmd-duplicate-extra",
          });
        },
      ],
      [
        "unconsumed confirmation",
        (rb) => {
          rb.batches[0]!.calls[0]!.confirmations[0]!.state = "accepted";
        },
      ],
      [
        "receipt pointing to wrong orderId",
        (rb) => {
          rb.batches[0]!.calls[0]!.receipts[0]!.orderId = "ord-wrong-target";
        },
      ],
      [
        "mismatched consumedCommandId",
        (rb) => {
          rb.batches[0]!.calls[0]!.confirmations[0]!.consumedCommandId =
            "cmd-other";
        },
      ],
      [
        "missing request_dispatch work item",
        (rb) => {
          rb.batches[0]!.calls[0]!.dispatchWorkItems = [];
        },
      ],
      [
        "receipt pointing to a different callId",
        (rb) => {
          rb.batches[0]!.calls[0]!.receipts[0]!.callId = "call-other";
        },
      ],
      [
        "order pointing to a different customerConfirmationId",
        (rb) => {
          rb.scope_orders[0]!.customerConfirmationId = "conf-other";
        },
      ],
      [
        "receipt with mismatched intentId",
        (rb) => {
          rb.batches[0]!.calls[0]!.receipts[0]!.intentId = "int-other";
        },
      ],
      [
        "confirmation with mismatched voiceSessionId",
        (rb) => {
          rb.batches[0]!.calls[0]!.confirmations[0]!.voiceSessionId =
            "sess-other";
        },
      ],
      [
        "confirmation with non-confirm decision",
        (rb) => {
          rb.batches[0]!.calls[0]!.confirmations[0]!.decision = "reject";
        },
      ],
      [
        "order with mismatched voiceSessionId",
        (rb) => {
          rb.scope_orders[0]!.voiceSessionId = "sess-other";
        },
      ],
      [
        "order with mismatched voiceIntentId",
        (rb) => {
          rb.scope_orders[0]!.voiceIntentId = "int-other";
        },
      ],
      [
        "cancelled order",
        (rb) => {
          rb.scope_orders[0]!.status = "cancelled";
        },
      ],
    ])("rejects booked call with %s", async (_label, mutate) => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      mutate(rb);
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.booked_inconsistent).toBe(1);
    });
  });

  describe("production no_supply status pairs (applyDispatchNoSupplyPolicy)", () => {
    it.each<[string, string, string]>([
      ["no_supply", "no_supply", "dispatch.no_supply_escalated"],
      ["no_supply", "delayed_queue", "dispatch.no_supply_delayed"],
      ["queued", "redispatch_required", "dispatch.failed"],
      ["failed", "exception_hold", "dispatch.failed"],
    ])(
      "accepts legitimate no_supply pair job=%s order=%s with trace %s",
      async (jobStatus, orderStatus, eventType) => {
        const fx = createFixture({
          profiles: ["twm_llm_twm"],
          noSupplyScenarios: ["UV-HOLD-001"],
        });
        const rb = fx.makeReadback(fx.isolationManifest);
        rb.batches[0]!.calls[0]!.dispatchJobs[0]!.status = jobStatus;
        rb.batches[0]!.calls[0]!.dispatchTraces[0]!.eventType = eventType;
        rb.scope_orders[0]!.status = orderStatus;
        const res = await fx.runCli(fx.isolationManifest, rb);
        expect(res.code).toBe(0);
        expect(res.json.status).toBe("consistent");
        const d = (
          res.json.profiles as Array<{
            dispatch_outcomes: Record<string, number>;
          }>
        )[0]!.dispatch_outcomes;
        expect(d.no_supply).toBe(1);
        expect(d.dispatched).toBe(29);
        expect(d.unknown).toBe(0);
        expect(d.inconsistent).toBe(0);
      },
    );

    it.each<[string, string, string]>([
      ["failed", "dispatch_failed", "dispatch.failed"],
      ["queued", "no_supply", "dispatch.no_supply_escalated"],
      ["no_supply", "delayed_queue", "dispatch.no_supply_escalated"],
    ])(
      "flags invalid no_supply combination job=%s order=%s trace=%s as inconsistent",
      async (jobStatus, orderStatus, eventType) => {
        const fx = createFixture({
          profiles: ["twm_llm_twm"],
          noSupplyScenarios: ["UV-HOLD-001"],
        });
        const rb = fx.makeReadback(fx.isolationManifest);
        rb.batches[0]!.calls[0]!.dispatchJobs[0]!.status = jobStatus;
        rb.batches[0]!.calls[0]!.dispatchTraces[0]!.eventType = eventType;
        rb.scope_orders[0]!.status = orderStatus;
        const res = await fx.runCli(fx.isolationManifest, rb);
        expect(res.code).toBe(1);
        expect(res.json.status).toBe("inconsistent");
        const d = (
          res.json.profiles as Array<{
            dispatch_outcomes: Record<string, number>;
          }>
        )[0]!.dispatch_outcomes;
        expect(d.no_supply).toBe(0);
        expect(d.unknown).toBe(1);
        expect(d.inconsistent).toBe(1);
      },
    );
  });

  describe("historical invalidated confirmations and rejected receipts", () => {
    it("accepts an invalidated confirmation with confirmedAt null alongside a consumed confirmation", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const call = rb.batches[0]!.calls[0]!;
      call.confirmations.unshift({
        ...call.confirmations[0],
        confirmationId: "conf-old-null",
        state: "invalidated",
        decision: null,
        consumedCommandId: null,
        confirmedAt: null,
      });
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(0);
      expect(res.json.status).toBe("consistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.booked_consistent).toBe(30);
      expect(p.linkage.booked_inconsistent).toBe(0);
    });

    it("accepts an invalidated confirmation with decision=correct and non-null confirmedAt alongside a consumed confirmation", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const call = rb.batches[0]!.calls[0]!;
      call.confirmations.unshift({
        ...call.confirmations[0],
        confirmationId: "conf-old-correct",
        state: "invalidated",
        decision: "correct",
        consumedCommandId: null,
      });
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(0);
      expect(res.json.status).toBe("consistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.booked_consistent).toBe(30);
      expect(p.linkage.booked_inconsistent).toBe(0);
    });

    it("accepts a rejected receipt from an older intent alongside a succeeded create_owned_order receipt", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const call = rb.batches[0]!.calls[0]!;
      call.receipts.unshift({
        ...call.receipts[0],
        commandId: "cmd-old-rej",
        intentId: "int-old",
        status: "rejected",
        orderId: null,
      });
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(0);
      expect(res.json.status).toBe("consistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.booked_consistent).toBe(30);
      expect(p.linkage.booked_inconsistent).toBe(0);
    });

    it.each<
      [
        string,
        (
          rb: ReturnType<ReturnType<typeof createFixture>["makeReadback"]>,
        ) => void,
      ]
    >([
      [
        "consumed confirmation with confirmedAt null",
        (rb) => {
          rb.batches[0]!.calls[0]!.confirmations[0]!.confirmedAt = null;
        },
      ],
      [
        "two consumed confirmations for create_booking",
        (rb) => {
          const call = rb.batches[0]!.calls[0]!;
          call.confirmations.push({
            ...call.confirmations[0],
            confirmationId: "conf-second-consumed",
          });
        },
      ],
      [
        "accepted confirmation alongside consumed confirmation",
        (rb) => {
          const call = rb.batches[0]!.calls[0]!;
          call.confirmations.unshift({
            ...call.confirmations[0],
            confirmationId: "conf-extra-accepted",
            state: "accepted",
            consumedCommandId: null,
          });
        },
      ],
      [
        "awaiting_answer confirmation alongside consumed confirmation",
        (rb) => {
          const call = rb.batches[0]!.calls[0]!;
          call.confirmations.unshift({
            ...call.confirmations[0],
            confirmationId: "conf-extra-awaiting",
            state: "awaiting_answer",
            decision: null,
            consumedCommandId: null,
            confirmedAt: null,
          });
        },
      ],
      [
        "pending create_owned_order receipt alongside succeeded receipt",
        (rb) => {
          const call = rb.batches[0]!.calls[0]!;
          call.receipts.unshift({
            ...call.receipts[0],
            commandId: "cmd-extra-pending",
            status: "pending",
            orderId: null,
          });
        },
      ],
    ])("still rejects %s", async (_label, mutate) => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      mutate(rb);
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.booked_inconsistent).toBe(1);
    });
  });

  describe("receipt orderId evidence", () => {
    it.each<[string, Record<string, unknown>]>([
      [
        "succeeded create_booking receipt carrying unlisted orderId",
        {
          status: "succeeded",
          action: "create_booking",
          orderId: "ord-hidden",
        },
      ],
      [
        "succeeded change_booking receipt carrying unlisted orderId",
        {
          status: "succeeded",
          action: "change_booking",
          orderId: "ord-hidden",
        },
      ],
      [
        "pending receipt carrying unlisted orderId",
        {
          status: "pending",
          action: "create_owned_order",
          orderId: "ord-hidden",
        },
      ],
      [
        "pending receipt pointing at another call's real orderId",
        { status: "pending", action: "create_owned_order", orderId: "ord-0-1" },
      ],
    ])("flags non-booked call with %s", async (_label, patch) => {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        outcomeByScenario: { "UV-HOLD-001": "handoff_human" },
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      const nonBookedCall = rb.batches[0]!.calls[0]!;
      const templateReceipt = rb.batches[0]!.calls[1]!.receipts[0]!;
      nonBookedCall.receipts = [
        {
          ...templateReceipt,
          commandId: "cmd-nb-evidence",
          intentId: "int-nb-evidence",
          callId: nonBookedCall.call_id,
          ...patch,
        },
      ];
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.non_booked_inconsistent).toBe(1);
      expect(p.linkage.non_booked_consistent).toBe(0);
    });

    it("flags booked call with extra succeeded receipt pointing to a second unlisted orderId", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const call = rb.batches[0]!.calls[0]!;
      call.receipts.push({
        ...call.receipts[0],
        commandId: "cmd-extra-ord",
        action: "create_booking",
        orderId: "ord-hidden",
      });
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.booked_inconsistent).toBe(1);
    });
  });

  describe("relational contradictions", () => {
    it("flags two calls sharing the same voiceSessionId", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const a = rb.batches[0]!.calls[0]!;
      const b = rb.batches[0]!.calls[1]!;
      b.voiceSessionId = a.voiceSessionId;
      b.confirmations[0]!.voiceSessionId = a.voiceSessionId;
      b.dispatchWorkItems[0]!.voiceSessionId = a.voiceSessionId;
      rb.scope_orders[1]!.voiceSessionId = a.voiceSessionId;

      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.booked_inconsistent).toBe(2);
    });

    it("flags two active assignments on one order", async () => {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        retryScenarios: ["UV-HOLD-001"],
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      const call = rb.batches[0]!.calls[0]!;
      call.dispatchAssignments[0]!.status = "accepted";
      call.driverTasks[0]!.status = "accepted";

      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const d = (
        res.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!.dispatch_outcomes;
      expect(d.unknown).toBe(1);
      expect(d.inconsistent).toBe(1);
      expect(d.dispatched).toBe(29);
    });

    it("flags an active assignment that has no dispatch.assigned trace", async () => {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        retryScenarios: ["UV-HOLD-001"],
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      const call = rb.batches[0]!.calls[0]!;
      call.dispatchAssignments[0]!.status = "accepted";
      call.driverTasks[0]!.status = "accepted";
      call.dispatchTraces = call.dispatchTraces.filter(
        (t) => t.assignmentId !== call.dispatchAssignments[0]!.assignmentId,
      );

      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const d = (
        res.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!.dispatch_outcomes;
      expect(d.unknown).toBe(1);
      expect(d.inconsistent).toBe(1);
      expect(d.dispatched).toBe(29);
    });

    it("flags no_supply when assignment is cancelled but driver task is on_trip", async () => {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        retryScenarios: ["UV-HOLD-001"],
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      const call = rb.batches[0]!.calls[0]!;
      call.dispatchAssignments.pop();
      call.driverTasks.pop();
      call.dispatchAssignments[0]!.status = "cancelled";
      call.driverTasks[0]!.status = "on_trip";
      call.dispatchTraces.pop();
      call.dispatchTraces.push(
        dispatchTrace(call.orderIds[0]!, "dispatch.no_supply_escalated", 4000, {
          dispatchJobId: call.dispatchJobs[0]!.dispatchJobId,
          reasonCode: "no_eligible_supply",
        }),
      );
      call.dispatchJobs[0]!.status = "no_supply";
      rb.scope_orders[0]!.status = "no_supply";

      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const d = (
        res.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!.dispatch_outcomes;
      expect(d.no_supply).toBe(0);
      expect(d.unknown).toBe(1);
      expect(d.inconsistent).toBe(1);
    });

    it("flags an order created earlier than its confirmation", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      rb.scope_orders[0]!.createdAt = at(1);
      rb.batches[0]!.calls[0]!.confirmations[0]!.confirmedAt = at(30_000);

      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.booked_inconsistent).toBe(1);
    });

    it("flags an extra assigned dispatchJob without an active assignment on a dispatched call", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const call = rb.batches[0]!.calls[0]!;
      call.dispatchJobs.push({
        ...call.dispatchJobs[0]!,
        dispatchJobId: "job-extra-assigned",
        status: "assigned",
      });

      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      expect(res.json.isolation_status).toBe("passed");
      const d = (
        res.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!.dispatch_outcomes;
      expect(d.unknown).toBe(1);
      expect(d.inconsistent).toBe(1);
      expect(d.dispatched).toBe(29);
    });

    it("flags an extra assigned dispatchJob without an active assignment on a no_supply call", async () => {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        noSupplyScenarios: ["UV-HOLD-001"],
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      const call = rb.batches[0]!.calls[0]!;
      call.dispatchJobs.push({
        ...call.dispatchJobs[0]!,
        dispatchJobId: "job-extra-assigned",
        status: "assigned",
      });

      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      expect(res.json.isolation_status).toBe("passed");
      const d = (
        res.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!.dispatch_outcomes;
      expect(d.no_supply).toBe(0);
      expect(d.unknown).toBe(1);
      expect(d.inconsistent).toBe(1);
      expect(d.dispatched).toBe(29);
    });

    it("flags two non-booked calls sharing the same voiceSessionId", async () => {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        outcomeByScenario: {
          "UV-HOLD-001": "handoff_human",
          "UV-HOLD-002": "handoff_human",
        },
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      rb.batches[0]!.calls[1]!.voiceSessionId =
        rb.batches[0]!.calls[0]!.voiceSessionId;

      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.non_booked_inconsistent).toBe(2);
      expect(p.linkage.non_booked_consistent).toBe(0);
    });

    it("flags no_supply when assignment is accepted and driver task is cancelled", async () => {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        noSupplyScenarios: ["UV-HOLD-001"],
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      const call = rb.batches[0]!.calls[0]!;
      const job = call.dispatchJobs[0]!;
      const base = {
        dispatchJobId: job.dispatchJobId,
        orderId: job.orderId,
        resourceScopeId: SCOPE_ALLOWED,
        driverId: DRIVER_APPROVED_1,
        vehicleId: VEHICLE_APPROVED_1,
        assignmentId: "asgn-ns-accepted",
        taskId: "task-ns-cancelled",
      };
      call.dispatchAssignments = [{ ...base, round: 1, status: "accepted" }];
      call.driverTasks = [{ ...base, status: "cancelled" }];
      call.dispatchTraces.unshift(
        dispatchTrace(call.orderIds[0]!, "dispatch.assigned", 1500, {
          dispatchJobId: base.dispatchJobId,
          assignmentId: base.assignmentId,
          taskId: base.taskId,
          driverId: base.driverId,
          vehicleId: base.vehicleId,
        }),
      );

      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const d = (
        res.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!.dispatch_outcomes;
      expect(d.no_supply).toBe(0);
      expect(d.unknown).toBe(1);
      expect(d.inconsistent).toBe(1);
    });
  });

  it("flags self-reported non-booked calls that produced an order", async () => {
    const fx = createFixture({
      profiles: ["twm_llm_twm"],
      outcomeByScenario: { "UV-HOLD-001": "handoff_human" },
    });
    const rb = fx.makeReadback(fx.isolationManifest);
    const nonBookedCall = rb.batches[0]!.calls[0]!;
    rb.scope_orders.push({
      orderId: "ord-unexpected-non-booked",
      callId: nonBookedCall.call_id,
      voiceSessionId: nonBookedCall.voiceSessionId,
      voiceIntentId: "int-unexpected",
      customerConfirmationId: "conf-unexpected",
      resourceScopeId: SCOPE_ALLOWED,
      status: "created",
      aggregateVersion: 1,
      createdAt: at(1500),
      pickup: null,
      dropoff: null,
      bookingRequirements: null,
    });
    nonBookedCall.orderIds = ["ord-unexpected-non-booked"];

    const res = await fx.runCli(fx.isolationManifest, rb);
    expect(res.code).toBe(1);
    expect(res.json.status).toBe("inconsistent");
    const p = (
      res.json.profiles as Array<{ linkage: Record<string, number> }>
    )[0]!;
    expect(p.linkage.unexpected_orders_for_non_booked).toBe(1);
  });

  it("flags non-booked calls with only a receipt, only dispatch activity, or an order only in scope_orders", async () => {
    // 1. Only a succeeded create_owned_order receipt (orderId null, no order)
    {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        outcomeByScenario: { "UV-HOLD-001": "handoff_human" },
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      const nonBookedCall = rb.batches[0]!.calls[0]!;
      const templateReceipt = rb.batches[0]!.calls[1]!.receipts[0]!;
      nonBookedCall.receipts = [
        {
          ...templateReceipt,
          commandId: "cmd-nb-only-receipt",
          intentId: "int-nb-only-receipt",
          callId: nonBookedCall.call_id,
          orderId: null,
        },
      ];
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.non_booked_inconsistent).toBe(1);
      expect(p.linkage.unexpected_orders_for_non_booked).toBe(0);
    }

    // 2. Only dispatch work item (no order, no receipt)
    {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        outcomeByScenario: { "UV-HOLD-001": "handoff_human" },
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      const nonBookedCall = rb.batches[0]!.calls[0]!;
      nonBookedCall.dispatchWorkItems = [
        {
          workId: "wrk-nb-only",
          commandId: "cmd-nb-only",
          voiceSessionId: nonBookedCall.voiceSessionId,
          workType: "request_dispatch",
          dedupeKey: "cmd-nb-only:request_dispatch",
          payloadRef: "cmd-nb-only",
          status: "pending",
        },
      ];
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.non_booked_inconsistent).toBe(1);
      expect(p.linkage.unexpected_orders_for_non_booked).toBe(0);
    }

    // 3. Only dispatch job (no order, no receipt)
    {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        outcomeByScenario: { "UV-HOLD-001": "handoff_human" },
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      const nonBookedCall = rb.batches[0]!.calls[0]!;
      nonBookedCall.dispatchJobs = [
        {
          dispatchJobId: "job-nb-only",
          orderId: "ord-nb-ghost",
          status: "queued",
        },
      ];
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      expect(res.json.isolation_status).toBe("failed");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.non_booked_inconsistent).toBe(1);
      expect(p.linkage.unexpected_orders_for_non_booked).toBe(0);
    }

    // 4. Only a dispatch trace (no order, no receipt, no job)
    {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        outcomeByScenario: { "UV-HOLD-001": "handoff_human" },
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      rb.batches[0]!.calls[0]!.dispatchTraces = [
        dispatchTrace("ord-nb-ghost", "dispatch.redispatch_required", 2000),
      ];
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.non_booked_inconsistent).toBe(1);
      expect(p.linkage.unexpected_orders_for_non_booked).toBe(0);
    }

    // 5. Order appears only in scope_orders (not in call.orderIds, voiceSessionId null)
    {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        outcomeByScenario: { "UV-HOLD-001": "handoff_human" },
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      const nonBookedCall = rb.batches[0]!.calls[0]!;
      rb.scope_orders.push({
        orderId: "ord-nb-scope-only",
        callId: nonBookedCall.call_id,
        voiceSessionId: null,
        voiceIntentId: "int-nb-scope-only",
        customerConfirmationId: "conf-nb-scope-only",
        resourceScopeId: SCOPE_ALLOWED,
        status: "created",
        aggregateVersion: 1,
        createdAt: at(1500),
        pickup: null,
        dropoff: null,
        bookingRequirements: null,
      });
      nonBookedCall.orderIds = [];
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.unexpected_orders_for_non_booked).toBe(1);
    }
  });

  it("blocks duplicate confirmation orders, one order shared across two calls, and unattributed scope orders", async () => {
    // 1. One confirmation mapped to two orders
    {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const orig = rb.scope_orders[0];
      rb.scope_orders.push({
        ...orig,
        orderId: "ord-dup-confirmation-2",
        voiceIntentId: "int-dup-other",
      });
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const sc = res.json.scope_checks as Record<string, number>;
      expect(sc.duplicate_confirmation_orders).toBe(1);
    }

    // 2. One order referenced by two calls
    {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      rb.batches[0]!.calls[1]!.orderIds = [
        rb.batches[0]!.calls[0]!.orderIds[0]!,
      ];
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const sc = res.json.scope_checks as Record<string, number>;
      expect(sc.shared_order_across_calls).toBe(1);
    }

    // 3. Unattributed order in the isolated scope
    {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      rb.scope_orders.push({
        orderId: "ord-unattributed",
        callId: null,
        voiceSessionId: null,
        voiceIntentId: null,
        customerConfirmationId: null,
        resourceScopeId: SCOPE_ALLOWED,
        status: "created",
        aggregateVersion: 1,
        createdAt: at(2000),
        pickup: null,
        dropoff: null,
        bookingRequirements: null,
      });
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const sc = res.json.scope_checks as Record<string, number>;
      expect(sc.unattributed_orders).toBe(1);
    }

    // 4. Duplicate voiceIntentId across two orders
    {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const sharedIntent = rb.scope_orders[0]!.voiceIntentId;
      rb.scope_orders[1]!.voiceIntentId = sharedIntent;
      rb.batches[0]!.calls[1]!.confirmations[0]!.intentId = sharedIntent;
      rb.batches[0]!.calls[1]!.receipts[0]!.intentId = sharedIntent;
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      const sc = res.json.scope_checks as Record<string, number>;
      expect(sc.duplicate_intent_orders).toBe(1);
      const p = (
        res.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(p.linkage.booked_inconsistent).toBe(2);
    }
  });

  it("classifies wrong orders, missing comparison fields as unknown, and non-identical coordinates as unknown (exact match only)", async () => {
    const fx = createFixture({ profiles: ["twm_llm_twm"] });
    const rb = fx.makeReadback(fx.isolationManifest);
    // Wrong pickup address
    (rb.scope_orders[0]!.pickup as Record<string, unknown>).address =
      "錯誤地址";
    // Wrong dropoff landmark
    (rb.scope_orders[1]!.dropoff as Record<string, unknown>).addressName =
      "錯誤地標";
    // Wrong passenger count
    (
      rb.scope_orders[2]!.bookingRequirements as Record<string, unknown>
    ).passengerCount = 3;
    // Missing comparison field (passengerCount null)
    (
      rb.scope_orders[3]!.bookingRequirements as Record<string, unknown>
    ).passengerCount = null;
    // Non-identical coordinates with matching address/landmark -> unknown (no invented tolerance)
    (rb.scope_orders[4]!.pickup as Record<string, unknown>).lat =
      ((rb.scope_orders[4]!.pickup as Record<string, unknown>).lat as number) +
      0.0001;

    const res = await fx.runCli(fx.isolationManifest, rb);
    expect(res.code).toBe(1);
    expect(res.json.status).toBe("inconsistent");
    const acc = (
      res.json.profiles as Array<{ order_accuracy: Record<string, number> }>
    )[0]!.order_accuracy;
    expect(acc.wrong_orders).toBe(3);
    expect(acc.missing_comparison_fields).toBe(1);
    expect(acc.coordinate_mismatch_unknown).toBe(1);
    expect(acc.unknown).toBe(2);
    expect(acc.matched).toBe(25);
  });

  it("reports dropoff lat/lng mismatches as coordinate_mismatch_unknown", async () => {
    const fx = createFixture({ profiles: ["twm_llm_twm"] });
    const rb = fx.makeReadback(fx.isolationManifest);
    (rb.scope_orders[0]!.dropoff as Record<string, unknown>).lat =
      ((rb.scope_orders[0]!.dropoff as Record<string, unknown>).lat as number) +
      0.0001;
    (rb.scope_orders[1]!.dropoff as Record<string, unknown>).lng =
      ((rb.scope_orders[1]!.dropoff as Record<string, unknown>).lng as number) +
      0.0001;
    const res = await fx.runCli(fx.isolationManifest, rb);
    expect(res.code).toBe(1);
    expect(res.json.status).toBe("inconsistent");
    const acc = (
      res.json.profiles as Array<{ order_accuracy: Record<string, number> }>
    )[0]!.order_accuracy;
    expect(acc.coordinate_mismatch_unknown).toBe(2);
    expect(acc.unknown).toBe(2);
    expect(acc.wrong_orders).toBe(0);
    expect(acc.matched).toBe(28);
  });

  it("separates dispatched, no_supply, and unknown dispatch outcomes and flags contradictions", async () => {
    const fx = createFixture({
      profiles: ["twm_llm_twm"],
      noSupplyScenarios: ["UV-HOLD-001", "UV-HOLD-002"],
    });
    const rb = fx.makeReadback(fx.isolationManifest);

    // UV-HOLD-002 (index 1): contradictory no_supply trace while order status is assigned
    rb.scope_orders[1]!.status = "assigned";
    // UV-HOLD-003 (index 2): offer timed out, next round not issued -> unknown
    const timedOut = rb.batches[0]!.calls[2]!;
    timedOut.dispatchAssignments[0]!.status = "cancelled";
    timedOut.driverTasks[0]!.status = "cancelled";
    timedOut.dispatchJobs[0]!.status = "matching";
    timedOut.dispatchTraces.push(
      dispatchTrace(timedOut.orderIds[0]!, "dispatch.timeout", 9000, {
        dispatchJobId: timedOut.dispatchJobs[0]!.dispatchJobId,
      }),
    );
    rb.scope_orders[2]!.status = "redispatch_required";
    // UV-HOLD-004 (index 3): work item still pending -> unknown
    rb.batches[0]!.calls[3]!.dispatchWorkItems[0]!.status = "pending";

    const res = await fx.runCli(fx.isolationManifest, rb);
    expect(res.code).toBe(1);
    expect(res.json.status).toBe("inconsistent");
    const d = (
      res.json.profiles as Array<{ dispatch_outcomes: Record<string, number> }>
    )[0]!.dispatch_outcomes;
    expect(d.no_supply).toBe(1);
    expect(d.dispatched).toBe(26);
    expect(d.unknown).toBe(3);
    expect(d.inconsistent).toBe(1);
  });

  it.each<
    [
      string,
      (
        rb: ReturnType<ReturnType<typeof createFixture>["makeReadback"]>,
      ) => void,
    ]
  >([
    [
      "driverId mismatch",
      (rb) => {
        rb.batches[0]!.calls[0]!.driverTasks[0]!.driverId = DRIVER_APPROVED_2;
      },
    ],
    [
      "vehicleId mismatch",
      (rb) => {
        rb.batches[0]!.calls[0]!.driverTasks[0]!.vehicleId = VEHICLE_APPROVED_2;
      },
    ],
    [
      "resourceScopeId mismatch",
      (rb) => {
        rb.batches[0]!.calls[0]!.dispatchAssignments[0]!.resourceScopeId =
          SCOPE_ALLOWED;
        rb.batches[0]!.calls[0]!.driverTasks[0]!.resourceScopeId = SCOPE_EXTRA;
      },
    ],
  ])(
    "flags dispatch assignment vs driver task %s as inconsistent without failing isolation",
    async (_label, mutate) => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      mutate(rb);
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("inconsistent");
      expect(res.json.isolation_status).toBe("passed");
      const d = (
        res.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!.dispatch_outcomes;
      expect(d.inconsistent).toBe(1);
      expect(d.unknown).toBe(1);
    },
  );

  describe("persisted dispatch evidence", () => {
    type Readback = ReturnType<
      ReturnType<typeof createFixture>["makeReadback"]
    >;
    type Outcomes = {
      dispatched: number;
      no_supply: number;
      unknown: number;
      inconsistent: number;
    };
    const firstCall = (rb: Readback) => rb.batches[0]!.calls[0]!;
    const trace = (
      rb: Readback,
      eventType: string,
      ms: number,
      details: Record<string, unknown> = {},
    ) => dispatchTrace(firstCall(rb).orderIds[0]!, eventType, ms, details);

    // Every other call in the fixture is valid, so only the first call can
    // move the counters away from 30 dispatched.
    const expectFirstCall = async (
      options: FixtureOptions,
      mutate: (rb: Readback) => void,
      expected: Outcomes,
      bookedConsistent = 30,
    ) => {
      const fx = createFixture({ profiles: ["twm_llm_twm"], ...options });
      const rb = fx.makeReadback(fx.isolationManifest);
      mutate(rb);
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.json.reason).toBeUndefined();
      const p = (
        res.json.profiles as Array<{
          linkage: Record<string, number>;
          dispatch_outcomes: Outcomes;
        }>
      )[0]!;
      expect(p.dispatch_outcomes).toEqual(expected);
      expect(p.linkage.booked_consistent).toBe(bookedConsistent);
      expect(res.json.isolation_status).toBe("passed");
      const consistent = expected.unknown === 0 && expected.inconsistent === 0;
      expect(res.json.status).toBe(consistent ? "consistent" : "inconsistent");
      expect(res.code).toBe(consistent ? 0 : 1);
    };
    const DISPATCHED = {
      dispatched: 30,
      no_supply: 0,
      unknown: 0,
      inconsistent: 0,
    };
    const NO_SUPPLY = {
      dispatched: 29,
      no_supply: 1,
      unknown: 0,
      inconsistent: 0,
    };
    const UNKNOWN = {
      dispatched: 29,
      no_supply: 0,
      unknown: 1,
      inconsistent: 0,
    };
    const CONTRADICTORY = { ...UNKNOWN, inconsistent: 1 };
    const RETRY = { retryScenarios: ["UV-HOLD-001"] };
    const NONE = { noSupplyScenarios: ["UV-HOLD-001"] };

    // A second job for the same order, as customer support redispatch opens it.
    const redispatch = (rb: Readback, round: number | null) => {
      const call = firstCall(rb);
      const job = call.dispatchJobs[0]!;
      job.status = "closed";
      call.dispatchAssignments[0]!.status = "cancelled";
      call.driverTasks[0]!.status = "cancelled";
      const next = {
        assignmentId: "asgn-redispatched",
        dispatchJobId: "job-redispatched",
        taskId: "task-redispatched",
        driverId: DRIVER_APPROVED_2,
        vehicleId: VEHICLE_APPROVED_2,
      };
      const { orderId, resourceScopeId } = call.dispatchAssignments[0]!;
      call.dispatchJobs.push({
        dispatchJobId: next.dispatchJobId,
        orderId,
        status: "assigned",
      });
      call.dispatchAssignments.push({
        ...next,
        orderId,
        resourceScopeId,
        round,
        status: "assigned",
      });
      call.driverTasks.push({
        ...next,
        orderId,
        resourceScopeId,
        status: "pending_acceptance",
      });
      call.dispatchTraces.push(
        trace(rb, "dispatch.redispatch_required", 5000, {
          reasonCode: "customer_support",
        }),
        trace(rb, "dispatch.matching", 5100, {
          dispatchJobId: next.dispatchJobId,
        }),
        trace(rb, "dispatch.assigned", 5200, next),
      );
    };

    // First call: job and order as saved with the no-supply trace at 2000 ms.
    const noSupply = (
      rb: Readback,
      jobStatus: string,
      orderStatus: string,
      eventType: string,
    ) => {
      firstCall(rb).dispatchJobs[0]!.status = jobStatus;
      firstCall(rb).dispatchTraces[0]!.eventType = eventType;
      rb.scope_orders[0]!.status = orderStatus;
    };
    const addJob = (rb: Readback, status: string) =>
      firstCall(rb).dispatchJobs.push({
        dispatchJobId: "job-next",
        orderId: firstCall(rb).orderIds[0]!,
        status,
      });
    // Round 1 on the given job, rejected by the driver.
    const addRejectedOffer = (
      rb: Readback,
      dispatchJobId: unknown,
      ms: number,
    ) => {
      const call = firstCall(rb);
      const offer = {
        assignmentId: "asgn-next",
        dispatchJobId,
        taskId: "task-next",
        driverId: DRIVER_APPROVED_1,
        vehicleId: VEHICLE_APPROVED_1,
      };
      const row = {
        ...offer,
        orderId: call.orderIds[0]!,
        resourceScopeId: rb.scope_orders[0]!.resourceScopeId,
        status: "rejected",
      };
      call.dispatchAssignments.push({ ...row, round: 1 });
      call.driverTasks.push(row);
      call.dispatchTraces.push(trace(rb, "dispatch.assigned", ms, offer));
    };
    // redispatchOrderDurably closes the open job, opens "job-next", finds no
    // supply, and only then stamps its own dispatch.redispatch_required trace.
    const redispatchWithoutSupply = (rb: Readback) => {
      const call = firstCall(rb);
      call.dispatchJobs[0]!.status = "closed";
      call.dispatchTraces[0]!.eventType = "dispatch.matching";
      addJob(rb, "no_supply");
      call.dispatchTraces.push(
        trace(rb, "dispatch.no_supply_escalated", 3000, {
          dispatchJobId: "job-next",
          reasonCode: "no_eligible_supply",
        }),
        trace(rb, "dispatch.redispatch_required", 3001, {
          reasonCode: "customer_support",
        }),
      );
    };
    const NO_SUPPLY_STATES = [
      ["no_supply", "no_supply", "dispatch.no_supply_escalated"],
      ["no_supply", "delayed_queue", "dispatch.no_supply_delayed"],
      ["queued", "redispatch_required", "dispatch.failed"],
      ["failed", "exception_hold", "dispatch.failed"],
    ] as const;
    const SUPERSEDING_EVENTS = [
      "dispatch.no_supply_resolved",
      "dispatch.redispatch_required",
      "dispatch.timeout",
    ] as const;

    it.concurrent.each<[string, FixtureOptions, (rb: Readback) => void]>([
      ["the first round", {}, () => {}],
      ["a second round after the driver rejected the first", RETRY, () => {}],
      [
        "a second round after the first offer timed out",
        RETRY,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchAssignments[0]!.status = "cancelled";
          call.driverTasks[0]!.status = "cancelled";
          call.dispatchTraces.push(
            trace(rb, "dispatch.timeout", 3500, {
              dispatchJobId: call.dispatchJobs[0]!.dispatchJobId,
            }),
          );
        },
      ],
      [
        "traces listed in reverse order",
        RETRY,
        (rb) => {
          firstCall(rb).dispatchTraces.reverse();
          firstCall(rb).dispatchAssignments.reverse();
        },
      ],
    ])("accepts dispatch in %s", async (_label, options, mutate) => {
      await expectFirstCall(options, mutate, DISPATCHED);
    });

    it.concurrent.each<[string, string, string]>([
      ["assigned", "assigned", "pending_acceptance"],
      ["driver_accepted", "accepted", "accepted"],
      ["enroute_pickup", "accepted", "enroute_pickup"],
      ["arrived_pickup", "accepted", "arrived_pickup"],
      ["on_trip", "accepted", "on_trip"],
      ["proof_pending", "accepted", "proof_pending"],
      ["completed", "completed", "completed"],
    ])(
      "accepts the persisted trip state order=%s assignment=%s task=%s",
      async (order, assignment, task) => {
        await expectFirstCall(
          {},
          (rb) => {
            rb.scope_orders[0]!.status = order;
            firstCall(rb).dispatchAssignments[0]!.status = assignment;
            firstCall(rb).driverTasks[0]!.status = task;
          },
          DISPATCHED,
        );
      },
    );

    it.concurrent.each<[string, FixtureOptions, (rb: Readback) => void]>([
      [
        "no supply on the round after a rejected offer",
        RETRY,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchAssignments.pop();
          call.driverTasks.pop();
          call.dispatchTraces.pop();
          call.dispatchTraces.push(
            trace(rb, "dispatch.no_supply_delayed", 4000, {
              dispatchJobId: call.dispatchJobs[0]!.dispatchJobId,
              reasonCode: "no_eligible_supply",
            }),
          );
          call.dispatchJobs[0]!.status = "no_supply";
          rb.scope_orders[0]!.status = "delayed_queue";
        },
      ],
      [
        "no supply again on a new job after customer support retried",
        NONE,
        (rb) => {
          const call = firstCall(rb);
          const job = call.dispatchJobs[0]!;
          call.dispatchTraces[0]!.eventType = "dispatch.no_supply_delayed";
          call.dispatchJobs.push({ ...job, dispatchJobId: "job-retried" });
          call.dispatchTraces.push(
            trace(rb, "dispatch.no_supply_resolved", 3000),
            trace(rb, "dispatch.no_supply_escalated", 4000, {
              dispatchJobId: "job-retried",
              reasonCode: "no_eligible_supply",
            }),
          );
        },
      ],
      [
        "no supply saved in the same millisecond its own job began matching",
        NONE,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchTraces.push(
            trace(rb, "dispatch.matching", 2000, {
              dispatchJobId: call.dispatchJobs[0]!.dispatchJobId,
            }),
          );
        },
      ],
      [
        "no supply on a redispatched job after its own redispatch trace",
        NONE,
        (rb) => {
          redispatchWithoutSupply(rb);
          firstCall(rb).dispatchTraces[1]!.createdAt = at(4000);
        },
      ],
    ])("accepts %s", async (_label, options, mutate) => {
      await expectFirstCall(options, mutate, NO_SUPPLY);
    });

    // Legitimate or undecidable records: never accepted, never called wrong.
    it.concurrent.each<[string, FixtureOptions, (rb: Readback) => void]>([
      [
        "a no-supply state without any trace",
        NONE,
        (rb) => {
          firstCall(rb).dispatchTraces = [];
        },
      ],
      [
        "a manual assignment without a persisted round",
        {},
        (rb) => {
          firstCall(rb).dispatchAssignments[0]!.round = null;
        },
      ],
      [
        "a manual assignment after a rejected automatic round",
        RETRY,
        (rb) => {
          firstCall(rb).dispatchAssignments[1]!.round = null;
        },
      ],
      [
        "a dispatch.reassigned trace beside numbered rounds",
        RETRY,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchTraces.push(
            trace(rb, "dispatch.reassigned", 3500, {
              dispatchJobId: call.dispatchJobs[0]!.dispatchJobId,
              reasonCode: "driver_unavailable",
            }),
          );
        },
      ],
      [
        "round numbering restarted at 1 on a redispatched job",
        {},
        (rb) => redispatch(rb, 1),
      ],
      [
        "round numbering restarted at 1 on the same job",
        RETRY,
        (rb) => {
          firstCall(rb).dispatchAssignments[1]!.round = 1;
        },
      ],
      [
        "a no-supply trace at the same time as the last offer",
        RETRY,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchAssignments[1]!.status = "rejected";
          call.driverTasks[1]!.status = "rejected";
          call.dispatchTraces.push(
            trace(rb, "dispatch.no_supply_escalated", 4000, {
              dispatchJobId: call.dispatchJobs[0]!.dispatchJobId,
              reasonCode: "no_eligible_supply",
            }),
          );
          call.dispatchJobs[0]!.status = "no_supply";
          rb.scope_orders[0]!.status = "no_supply";
        },
      ],
      [
        "two last no-supply traces at the same time",
        NONE,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchTraces.push({
            ...call.dispatchTraces[0]!,
            traceId: "trc-tied",
          });
        },
      ],
      [
        "a timeout trace at the same time as the active offer",
        {},
        (rb) => {
          const call = firstCall(rb);
          call.dispatchTraces.push(
            trace(rb, "dispatch.timeout", 3000, {
              dispatchJobId: call.dispatchJobs[0]!.dispatchJobId,
            }),
          );
        },
      ],
      [
        "an offer the driver rejected before the next round",
        {},
        (rb) => {
          // Rejection leaves the job "assigned" until the next round is issued.
          firstCall(rb).dispatchAssignments[0]!.status = "rejected";
          firstCall(rb).driverTasks[0]!.status = "rejected";
          rb.scope_orders[0]!.status = "redispatch_required";
        },
      ],
      [
        "an offer that timed out before the next round",
        {},
        (rb) => {
          const call = firstCall(rb);
          call.dispatchAssignments[0]!.status = "cancelled";
          call.driverTasks[0]!.status = "cancelled";
          call.dispatchJobs[0]!.status = "matching";
          rb.scope_orders[0]!.status = "redispatch_required";
        },
      ],
      ...SUPERSEDING_EVENTS.map(
        (eventType): [string, FixtureOptions, (rb: Readback) => void] => [
          `a ${eventType} trace at the same time as the no-supply one`,
          NONE,
          (rb) => {
            firstCall(rb).dispatchTraces.push(trace(rb, eventType, 2000));
          },
        ],
      ),
      [
        "another job that began matching at the same time as the no-supply trace",
        NONE,
        (rb) => {
          addJob(rb, "closed");
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.matching", 2000, { dispatchJobId: "job-next" }),
          );
        },
      ],
      [
        "a delayed order released for retry but not dispatched again yet",
        NONE,
        (rb) => {
          noSupply(
            rb,
            "no_supply",
            "ready_for_dispatch",
            "dispatch.no_supply_delayed",
          );
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.no_supply_resolved", 3000),
          );
        },
      ],
      [
        "a delayed order whose retry is matching",
        NONE,
        (rb) => {
          noSupply(
            rb,
            "no_supply",
            "ready_for_dispatch",
            "dispatch.no_supply_delayed",
          );
          addJob(rb, "matching");
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.no_supply_resolved", 3000),
            trace(rb, "dispatch.matching", 3000, { dispatchJobId: "job-next" }),
          );
        },
      ],
      [
        "a delayed order whose retry was rejected by the driver",
        NONE,
        (rb) => {
          noSupply(
            rb,
            "no_supply",
            "redispatch_required",
            "dispatch.no_supply_delayed",
          );
          addJob(rb, "assigned");
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.no_supply_resolved", 3000),
            trace(rb, "dispatch.matching", 3000, { dispatchJobId: "job-next" }),
          );
          addRejectedOffer(rb, "job-next", 4000);
        },
      ],
      [
        "a delayed order that then timed out",
        NONE,
        (rb) => {
          noSupply(
            rb,
            "no_supply",
            "dispatch_timeout",
            "dispatch.no_supply_delayed",
          );
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.timeout", 3000),
          );
        },
      ],
      [
        "a queued reservation whose next job was rejected by the driver",
        NONE,
        (rb) => {
          noSupply(rb, "queued", "redispatch_required", "dispatch.failed");
          addJob(rb, "assigned");
          addRejectedOffer(rb, "job-next", 3000);
        },
      ],
      [
        "a queued reservation reserved on its next job",
        NONE,
        (rb) => {
          noSupply(rb, "queued", "preassigned", "dispatch.failed");
          addJob(rb, "reserved");
        },
      ],
      [
        "an exception hold released to dispatch",
        NONE,
        (rb) => {
          noSupply(rb, "failed", "ready_for_dispatch", "dispatch.failed");
        },
      ],
      [
        "a redispatch without supply whose own trace was stamped last",
        NONE,
        redispatchWithoutSupply,
      ],
      [
        "a redispatched reservation queued again before its redispatch trace",
        NONE,
        (rb) => {
          redispatchWithoutSupply(rb);
          const call = firstCall(rb);
          call.dispatchTraces[0]!.eventType = "dispatch.failed";
          call.dispatchTraces[1]!.eventType = "dispatch.failed";
          call.dispatchJobs[1]!.status = "queued";
          rb.scope_orders[0]!.status = "redispatch_required";
        },
      ],
    ])("reports unknown for %s", async (_label, options, mutate) => {
      await expectFirstCall(options, mutate, UNKNOWN);
    });

    // A cancelled order is never a consistent booking, but its dispatch
    // records do not contradict each other.
    it.concurrent.each(["no_supply", "closed"])(
      "reports unknown for a no-supply order cancelled with its job left %s",
      async (jobStatus) => {
        await expectFirstCall(
          NONE,
          (rb) => {
            noSupply(rb, jobStatus, "cancelled", "dispatch.no_supply_delayed");
          },
          UNKNOWN,
          29,
        );
      },
    );

    it.concurrent.each<[string, FixtureOptions, (rb: Readback) => void]>([
      [
        "an assignment without a dispatch.assigned trace",
        {},
        (rb) => {
          firstCall(rb).dispatchTraces.pop();
        },
      ],
      [
        "an assignment without a driver task",
        {},
        (rb) => {
          firstCall(rb).driverTasks = [];
        },
      ],
      [
        "a driver task without an assignment",
        {},
        (rb) => {
          firstCall(rb).driverTasks.push({
            ...firstCall(rb).driverTasks[0]!,
            taskId: "task-unlisted",
            status: "cancelled",
          });
        },
      ],
      [
        "a driver task that names another assignment",
        {},
        (rb) => {
          firstCall(rb).driverTasks[0]!.assignmentId = "asgn-other";
        },
      ],
      ...(["driverTasks", "dispatchTraces"] as const).map(
        (list): [string, FixtureOptions, (rb: Readback) => void] => [
          `${list} that name another job of the same order`,
          {},
          (rb) => {
            const call = firstCall(rb);
            call.dispatchJobs.push({
              ...call.dispatchJobs[0]!,
              dispatchJobId: "job-closed",
              status: "closed",
            });
            call[list].at(-1)!.dispatchJobId = "job-closed";
          },
        ],
      ),
      [
        "two active assignments, latest listed first",
        RETRY,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchAssignments[0]!.status = "accepted";
          call.driverTasks[0]!.status = "accepted";
          call.dispatchAssignments.reverse();
        },
      ],
      [
        "a dispatch.assigned trace without an assignment",
        {},
        (rb) => {
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.assigned", 3500, {
              dispatchJobId: firstCall(rb).dispatchJobs[0]!.dispatchJobId,
              assignmentId: "asgn-unlisted",
              taskId: "task-unlisted",
              driverId: DRIVER_APPROVED_1,
              vehicleId: VEHICLE_APPROVED_1,
            }),
          );
        },
      ],
      [
        "a duplicated dispatch.assigned trace",
        {},
        (rb) => {
          const call = firstCall(rb);
          call.dispatchTraces.push({
            ...call.dispatchTraces[1]!,
            traceId: "trc-duplicate",
          });
        },
      ],
      [
        "a duplicated trace covering for a missing one",
        RETRY,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchTraces[1] = {
            ...call.dispatchTraces[2]!,
            traceId: "trc-duplicate",
          };
        },
      ],
      ...(
        [
          ["dispatchJobId", null],
          ["taskId", "task-other"],
          ["driverId", DRIVER_APPROVED_2],
          ["vehicleId", VEHICLE_APPROVED_2],
        ] as const
      ).map(
        ([field, value]): [string, FixtureOptions, (rb: Readback) => void] => [
          `a dispatch.assigned trace with another ${field}`,
          {},
          (rb) => {
            firstCall(rb).dispatchTraces[1]![field] = value;
          },
        ],
      ),
      [
        "a trace that names an unlisted job",
        {},
        (rb) => {
          firstCall(rb).dispatchTraces[0]!.dispatchJobId = "job-unlisted";
        },
      ],
      [
        "a trace that belongs to another order",
        {},
        (rb) => {
          firstCall(rb).dispatchTraces[0]!.orderId = "ord-0-1";
        },
      ],
      [
        "a trace older than its order",
        {},
        (rb) => {
          firstCall(rb).dispatchTraces[0]!.createdAt = at(999);
        },
      ],
      ...(
        [
          ["assignmentId", "asgn-other"],
          ["taskId", "task-other"],
          ["driverId", DRIVER_APPROVED_1],
          ["vehicleId", VEHICLE_APPROVED_1],
        ] as const
      ).map(
        ([field, value]): [string, FixtureOptions, (rb: Readback) => void] => [
          `a no-supply trace that carries a ${field}`,
          NONE,
          (rb) => {
            firstCall(rb).dispatchTraces[0]![field] = value;
          },
        ],
      ),
      [
        "no supply after a round 2 whose round 1 is missing",
        {},
        (rb) => {
          const call = firstCall(rb);
          call.dispatchAssignments[0]!.round = 2;
          call.dispatchAssignments[0]!.status = "rejected";
          call.driverTasks[0]!.status = "rejected";
          call.dispatchJobs[0]!.status = "no_supply";
          call.dispatchTraces.push(
            trace(rb, "dispatch.no_supply_escalated", 4000, {
              dispatchJobId: call.dispatchJobs[0]!.dispatchJobId,
              reasonCode: "no_eligible_supply",
            }),
          );
          rb.scope_orders[0]!.status = "no_supply";
        },
      ],
      [
        "a missing first round",
        {},
        (rb) => {
          firstCall(rb).dispatchAssignments[0]!.round = 2;
        },
      ],
      [
        "a gap between rounds",
        RETRY,
        (rb) => {
          firstCall(rb).dispatchAssignments[1]!.round = 3;
        },
      ],
      [
        "a later round offered before an earlier one",
        RETRY,
        (rb) => {
          firstCall(rb).dispatchTraces[2]!.createdAt = at(2500);
        },
      ],
      [
        "an active earlier round beside a closed later one",
        RETRY,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchAssignments[0]!.round = 2;
          call.dispatchAssignments[1]!.round = 1;
          call.dispatchTraces[1]!.createdAt = at(4000);
          call.dispatchTraces[2]!.createdAt = at(3000);
        },
      ],
      [
        "a timeout trace after the active offer",
        {},
        (rb) => {
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.timeout", 3001),
          );
        },
      ],
      [
        "a no-supply trace after the active offer",
        {},
        (rb) => {
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.failed", 3001, {
              dispatchJobId: firstCall(rb).dispatchJobs[0]!.dispatchJobId,
              reasonCode: "no_eligible_supply",
            }),
          );
        },
      ],
      [
        "a completed order whose driver task is still pending",
        {},
        (rb) => {
          rb.scope_orders[0]!.status = "completed";
        },
      ],
      [
        "an active assignment on a closed job",
        {},
        (rb) => {
          firstCall(rb).dispatchJobs[0]!.status = "closed";
        },
      ],
      [
        "an assigned order whose only offer was rejected",
        {},
        (rb) => {
          const call = firstCall(rb);
          call.dispatchAssignments[0]!.status = "rejected";
          call.driverTasks[0]!.status = "rejected";
          call.dispatchJobs[0]!.status = "matching";
        },
      ],
      [
        "an assignment in another approved scope than its order",
        {},
        (rb) => {
          firstCall(rb).dispatchAssignments[0]!.resourceScopeId = SCOPE_EXTRA;
          firstCall(rb).driverTasks[0]!.resourceScopeId = SCOPE_EXTRA;
        },
      ],
      [
        "a no-supply trace older than the last offer",
        RETRY,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchAssignments[1]!.status = "rejected";
          call.driverTasks[1]!.status = "rejected";
          call.dispatchTraces.push(
            trace(rb, "dispatch.no_supply_escalated", 3999, {
              dispatchJobId: call.dispatchJobs[0]!.dispatchJobId,
              reasonCode: "no_eligible_supply",
            }),
          );
          call.dispatchJobs[0]!.status = "no_supply";
          rb.scope_orders[0]!.status = "no_supply";
        },
      ],
      [
        "a no-supply trace that names another job than the no-supply one",
        NONE,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchJobs.push({
            ...call.dispatchJobs[0]!,
            dispatchJobId: "job-closed",
            status: "closed",
          });
          call.dispatchTraces[0]!.dispatchJobId = "job-closed";
        },
      ],
      [
        "a no-supply trace without its job",
        NONE,
        (rb) => {
          firstCall(rb).dispatchTraces[0]!.dispatchJobId = null;
        },
      ],
      [
        "a no-supply result while another job is still matching",
        NONE,
        (rb) => {
          const call = firstCall(rb);
          call.dispatchJobs.push({
            ...call.dispatchJobs[0]!,
            dispatchJobId: "job-matching",
            status: "matching",
          });
        },
      ],
      [
        "a second open job beside the assigned one",
        {},
        (rb) => {
          const call = firstCall(rb);
          call.dispatchJobs.push({
            ...call.dispatchJobs[0]!,
            dispatchJobId: "job-matching",
            status: "matching",
          });
        },
      ],
      ...NO_SUPPLY_STATES.flatMap(([jobStatus, orderStatus, noSupplyEvent]) =>
        SUPERSEDING_EVENTS.map(
          (eventType): [string, FixtureOptions, (rb: Readback) => void] => [
            `a ${eventType} trace after no supply on a job still ${jobStatus} and an order still ${orderStatus}`,
            NONE,
            (rb) => {
              noSupply(rb, jobStatus, orderStatus, noSupplyEvent);
              firstCall(rb).dispatchTraces.push(trace(rb, eventType, 3000));
            },
          ],
        ),
      ),
      ...(["its own", "another"] as const).map(
        (owner): [string, FixtureOptions, (rb: Readback) => void] => [
          `a no-supply order after ${owner} job began matching`,
          NONE,
          (rb) => {
            addJob(rb, "closed");
            firstCall(rb).dispatchTraces.push(
              trace(rb, "dispatch.matching", 2001, {
                dispatchJobId:
                  owner === "another"
                    ? "job-next"
                    : firstCall(rb).dispatchJobs[0]!.dispatchJobId,
              }),
            );
          },
        ],
      ),
      [
        "an assigned order without an offer after its no supply was resolved",
        NONE,
        (rb) => {
          rb.scope_orders[0]!.status = "assigned";
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.no_supply_resolved", 3000),
          );
        },
      ],
      ...NO_SUPPLY_STATES.filter(
        ([, orderStatus]) => orderStatus !== "redispatch_required",
      ).map(
        ([, orderStatus, noSupplyEvent]): [
          string,
          FixtureOptions,
          (rb: Readback) => void,
        ] => [
          `an order still ${orderStatus} after a redispatch closed its only job`,
          NONE,
          (rb) => {
            noSupply(rb, "closed", orderStatus, noSupplyEvent);
            firstCall(rb).dispatchTraces.push(
              trace(rb, "dispatch.redispatch_required", 3000),
            );
          },
        ],
      ),
      [
        "an order still delayed after its next job was offered",
        NONE,
        (rb) => {
          noSupply(
            rb,
            "no_supply",
            "delayed_queue",
            "dispatch.no_supply_delayed",
          );
          addJob(rb, "assigned");
          addRejectedOffer(rb, "job-next", 3000);
        },
      ],
      [
        "a dispatch_failed order after a timeout",
        NONE,
        (rb) => {
          noSupply(rb, "failed", "dispatch_failed", "dispatch.failed");
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.timeout", 3000),
          );
        },
      ],
      [
        "a job still queued after its own later offer was rejected",
        NONE,
        (rb) => {
          noSupply(rb, "queued", "redispatch_required", "dispatch.failed");
          addRejectedOffer(
            rb,
            firstCall(rb).dispatchJobs[0]!.dispatchJobId,
            3000,
          );
        },
      ],
      ...(["ready_for_dispatch", "preassigned"] as const).map(
        (orderStatus): [string, FixtureOptions, (rb: Readback) => void] => [
          `a delayed order moved to ${orderStatus} without a trace`,
          NONE,
          (rb) => {
            noSupply(
              rb,
              "no_supply",
              orderStatus,
              "dispatch.no_supply_delayed",
            );
          },
        ],
      ),
      [
        "a redispatch that left the earlier job open",
        NONE,
        (rb) => {
          redispatchWithoutSupply(rb);
          firstCall(rb).dispatchJobs[0]!.status = "no_supply";
        },
      ],
      [
        "a redispatch after the no-supply job had been matching",
        NONE,
        (rb) => {
          redispatchWithoutSupply(rb);
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.matching", 2500, { dispatchJobId: "job-next" }),
          );
        },
      ],
      [
        "a second redispatch after the no-supply job",
        NONE,
        (rb) => {
          redispatchWithoutSupply(rb);
          firstCall(rb).dispatchTraces.push(
            trace(rb, "dispatch.redispatch_required", 4000),
          );
        },
      ],
      [
        "a timeout after a redispatched job found no supply",
        NONE,
        (rb) => {
          redispatchWithoutSupply(rb);
          firstCall(rb).dispatchTraces[2]!.eventType = "dispatch.timeout";
        },
      ],
      [
        "a redispatched job whose no-supply trace does not match its order",
        NONE,
        (rb) => {
          redispatchWithoutSupply(rb);
          rb.scope_orders[0]!.status = "delayed_queue";
        },
      ],
    ])("reports %s as contradictory", async (_label, options, mutate) => {
      await expectFirstCall(options, mutate, CONTRADICTORY);
    });

    it.concurrent.each<[string, string, (rb: Readback) => void]>([
      [
        "schema version 1",
        "binding_mismatch",
        (rb) => {
          rb.schema_version = 1;
        },
      ],
      [
        "executor receipts, which no table stores",
        "invalid_readback",
        (rb) => {
          Object.assign(firstCall(rb), { executorReceipts: [] });
        },
      ],
      [
        "a dispatch job that still carries resourceScopeId",
        "invalid_readback",
        (rb) => {
          firstCall(rb).dispatchJobs[0]!.resourceScopeId = SCOPE_ALLOWED;
        },
      ],
      [
        "an assignment without the round field",
        "invalid_readback",
        (rb) => {
          delete firstCall(rb).dispatchAssignments[0]!.round;
        },
      ],
      [
        "round 0",
        "invalid_readback",
        (rb) => {
          firstCall(rb).dispatchAssignments[0]!.round = 0;
        },
      ],
      [
        "a trace that omits an empty field instead of sending null",
        "invalid_readback",
        (rb) => {
          delete firstCall(rb).dispatchTraces[0]!.reasonCode;
        },
      ],
      [
        "a repeated traceId",
        "invalid_readback",
        (rb) => {
          rb.batches[0]!.calls[1]!.dispatchTraces[0]!.traceId =
            firstCall(rb).dispatchTraces[0]!.traceId;
        },
      ],
      [
        "an unknown dispatch event type",
        "unknown_dispatch_event_type",
        (rb) => {
          firstCall(rb).dispatchTraces[0]!.eventType = "dispatch.offered";
        },
      ],
      [
        "an event type outside dispatch.*",
        "unknown_dispatch_event_type",
        (rb) => {
          firstCall(rb).dispatchTraces[0]!.eventType = "driver.rejected";
        },
      ],
      [
        "a trace newer than the readback itself",
        "invalid_readback_window",
        (rb) => {
          firstCall(rb).dispatchTraces[0]!.createdAt = at(durationMs + 5001);
        },
      ],
    ])("refuses %s", async (_label, reason, mutate) => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      mutate(rb);
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("unverified");
      expect(res.json.isolation_status).toBe("unverified");
      expect(res.json.reason).toBe(reason);
    });

    it("knows every dispatch event type the dispatch writer can persist", async () => {
      const writer = readFileSync(
        join(
          root,
          "apps/api/src/modules/owned-mobility/owned-mobility.service.ts",
        ),
        "utf8",
      );
      const written = new Set(
        [
          ...writer.matchAll(
            /this\.(?:buildTraceLog|appendTrace)\(\s*[^,]+,\s*"(dispatch\.[^"]+)"/g,
          ),
        ].map((match) => match[1]!),
      );
      expect(written.size).toBeGreaterThanOrEqual(9);
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      firstCall(rb).dispatchTraces.push(
        ...[...written].map((eventType) => trace(rb, eventType, 6000)),
      );
      const res = await fx.runCli(fx.isolationManifest, rb);
      // Accepted by the schema, then judged: a new writer event must be
      // classified here before live readbacks can carry it.
      expect(res.json.reason).toBeUndefined();
      expect(res.json.status).toBe("inconsistent");
    });
  });

  describe("sandbox fleet isolation", () => {
    it("fails isolation for unapproved driver on an earlier rejected round without leaking driver ID", async () => {
      const fx = createFixture({
        profiles: ["twm_llm_twm"],
        retryScenarios: ["UV-HOLD-001"],
      });
      const rb = fx.makeReadback(fx.isolationManifest);
      rb.batches[0]!.calls[0]!.dispatchAssignments[0]!.driverId =
        DRIVER_UNAPPROVED;
      rb.batches[0]!.calls[0]!.driverTasks[0]!.driverId = DRIVER_UNAPPROVED;
      rb.batches[0]!.calls[0]!.dispatchTraces[1]!.driverId = DRIVER_UNAPPROVED;
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.isolation_status).toBe("failed");
      const iso = (
        res.json.profiles as Array<{ isolation: Record<string, number> }>
      )[0]!.isolation;
      expect(iso.unapproved_driver).toBeGreaterThanOrEqual(1);
      expect(res.stdout).not.toContain(DRIVER_UNAPPROVED);
    });

    it("fails isolation for unapproved vehicle", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      rb.batches[0]!.calls[0]!.dispatchAssignments[0]!.vehicleId =
        VEHICLE_UNAPPROVED;
      rb.batches[0]!.calls[0]!.driverTasks[0]!.vehicleId = VEHICLE_UNAPPROVED;
      rb.batches[0]!.calls[0]!.dispatchTraces[1]!.vehicleId =
        VEHICLE_UNAPPROVED;
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.isolation_status).toBe("failed");
      const iso = (
        res.json.profiles as Array<{ isolation: Record<string, number> }>
      )[0]!.isolation;
      expect(iso.unapproved_vehicle).toBeGreaterThanOrEqual(1);
    });

    it.each([
      ["driverId", DRIVER_UNAPPROVED, "unapproved_driver"],
      ["vehicleId", VEHICLE_UNAPPROVED, "unapproved_vehicle"],
    ] as const)(
      "fails isolation when an unapproved %s appears only in a dispatch trace",
      async (field, value, counter) => {
        const fx = createFixture({ profiles: ["twm_llm_twm"] });
        const rb = fx.makeReadback(fx.isolationManifest);
        rb.batches[0]!.calls[0]!.dispatchTraces[1]![field] = value;
        const res = await fx.runCli(fx.isolationManifest, rb);
        expect(res.code).toBe(1);
        expect(res.json.isolation_status).toBe("failed");
        const iso = (
          res.json.profiles as Array<{ isolation: Record<string, number> }>
        )[0]!.isolation;
        expect(iso).toEqual({
          violations: 1,
          unapproved_driver: 0,
          unapproved_vehicle: 0,
          unapproved_scope: 0,
          [counter]: 1,
        });
        expect(res.stdout).not.toContain(value);
      },
    );

    it("fails isolation for unapproved resource scope", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      rb.scope_orders[0]!.resourceScopeId = SCOPE_UNAPPROVED;
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.isolation_status).toBe("failed");
      const sc = res.json.scope_checks as Record<string, number>;
      expect(sc.scope_isolation_violations).toBe(1);
      const iso = (
        res.json.profiles as Array<{ isolation: Record<string, number> }>
      )[0]!.isolation;
      // Once for the order itself and once for the job that inherits its scope.
      expect(iso.unapproved_scope).toBe(2);
    });

    it.each<
      [
        string,
        (
          rb: ReturnType<ReturnType<typeof createFixture>["makeReadback"]>,
        ) => void,
      ]
    >([
      [
        "dispatchJobs (owning order missing from scope_orders)",
        (rb) => {
          rb.batches[0]!.calls[0]!.dispatchJobs[0]!.orderId =
            "ord-not-exported";
        },
      ],
      [
        "dispatchAssignments",
        (rb) => {
          rb.batches[0]!.calls[0]!.dispatchAssignments[0]!.resourceScopeId =
            SCOPE_UNAPPROVED;
        },
      ],
      [
        "driverTasks",
        (rb) => {
          rb.batches[0]!.calls[0]!.driverTasks[0]!.resourceScopeId =
            SCOPE_UNAPPROVED;
        },
      ],
    ])(
      "fails isolation when only %s lacks an approved resourceScopeId",
      async (_entity, mutate) => {
        const fx = createFixture({ profiles: ["twm_llm_twm"] });
        const rb = fx.makeReadback(fx.isolationManifest);
        mutate(rb);
        const res = await fx.runCli(fx.isolationManifest, rb);
        expect(res.code).toBe(1);
        expect(res.json.isolation_status).toBe("failed");
        const sc = res.json.scope_checks as Record<string, number>;
        expect(sc.scope_isolation_violations).toBe(0);
        const iso = (
          res.json.profiles as Array<{ isolation: Record<string, number> }>
        )[0]!.isolation;
        expect(iso.unapproved_scope).toBe(1);
      },
    );

    it("keeps result unverified when isolation manifest is issued at or after run start", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const lateManifest = { ...fx.isolationManifest, issued_at: at(0) };
      const rb = fx.makeReadback(lateManifest);
      const res = await fx.runCli(lateManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("unverified");
      expect(res.json.reason).toBe("manifest_issued_after_run_start");
    });

    it("keeps result unverified when readback omits an approved scope", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      rb.covered_resource_scope_ids = [SCOPE_ALLOWED];
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("unverified");
      expect(res.json.reason).toBe("binding_mismatch");
    });
  });

  describe("independent signing keys", () => {
    it("rejects manifest and readback sharing the same signing key", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const rSame = await fx.runCli(
        fx.isolationManifest,
        rb,
        {
          UNATTENDED_VOICE_ORDER_READBACK_PUBLIC_KEY: pem(
            fx.signers.isolation.publicKey,
          ),
        },
        {
          readbackEnvelope: fx.envelope(rb, fx.signers.isolation.privateKey),
        },
      );
      expect(rSame.code).toBe(1);
      expect(rSame.json.status).toBe("unverified");
      expect(rSame.json.reason).toBe("duplicate_source_key");
    });

    it.each([
      "authority",
      "executor",
      "trust",
      "carrierLedger",
      "providerLedger",
      "carrier",
      "provider",
      "human",
      "gcp",
    ] as const)(
      "rejects %s key reused for isolation manifest or order readback",
      async (role) => {
        const fx = createFixture({ profiles: ["twm_llm_twm"] });
        const rb = fx.makeReadback(fx.isolationManifest);
        const signer = fx.signers[role];

        const r1 = await fx.runCli(
          fx.isolationManifest,
          rb,
          {
            UNATTENDED_VOICE_ISOLATION_MANIFEST_PUBLIC_KEY: pem(
              signer.publicKey,
            ),
          },
          {
            manifestEnvelope: fx.envelope(
              fx.isolationManifest,
              signer.privateKey,
            ),
          },
        );
        expect(r1.code).toBe(1);
        expect(r1.json.status).toBe("unverified");
        expect(r1.json.reason).toBe("duplicate_source_key");

        const r2 = await fx.runCli(
          fx.isolationManifest,
          rb,
          {
            UNATTENDED_VOICE_ORDER_READBACK_PUBLIC_KEY: pem(signer.publicKey),
          },
          {
            readbackEnvelope: fx.envelope(rb, signer.privateKey),
          },
        );
        expect(r2.code).toBe(1);
        expect(r2.json.status).toBe("unverified");
        expect(r2.json.reason).toBe("duplicate_source_key");
      },
    );

    it("rejects another configured UNATTENDED_VOICE_*_PUBLIC_KEY env var reused for isolation manifest or order readback", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const otherSigner = pair();
      const otherEnv = {
        UNATTENDED_VOICE_TRANSFER_REQUEST_PUBLIC_KEY: pem(
          otherSigner.publicKey,
        ),
      };

      const r1 = await fx.runCli(
        fx.isolationManifest,
        rb,
        {
          ...otherEnv,
          UNATTENDED_VOICE_ISOLATION_MANIFEST_PUBLIC_KEY: pem(
            otherSigner.publicKey,
          ),
        },
        {
          manifestEnvelope: fx.envelope(
            fx.isolationManifest,
            otherSigner.privateKey,
          ),
        },
      );
      expect(r1.code).toBe(1);
      expect(r1.json.status).toBe("unverified");
      expect(r1.json.reason).toBe("duplicate_source_key");

      const r2 = await fx.runCli(
        fx.isolationManifest,
        rb,
        {
          ...otherEnv,
          UNATTENDED_VOICE_ORDER_READBACK_PUBLIC_KEY: pem(
            otherSigner.publicKey,
          ),
        },
        {
          readbackEnvelope: fx.envelope(rb, otherSigner.privateKey),
        },
      );
      expect(r2.code).toBe(1);
      expect(r2.json.status).toBe("unverified");
      expect(r2.json.reason).toBe("duplicate_source_key");
    });
  });

  describe("tampering, replay, duplicate JSON keys, and binding mismatches", () => {
    it("rejects tampered manifest payload without re-signing", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const tampered = {
        ...fx.isolationManifest,
        manifest_id: "manifest-tampered",
      };
      // Bind readback to the tampered manifest digest so signature verification
      // is the sole guard under test.
      const rb = fx.makeReadback(tampered);
      const origEnv = fx.envelope(
        fx.isolationManifest,
        fx.signers.isolation.privateKey,
      );
      const rTamper = await fx.runCli(
        tampered,
        rb,
        {},
        {
          manifestEnvelope: {
            payload: Buffer.from(JSON.stringify(tampered)).toString(
              "base64url",
            ),
            signature: origEnv.signature,
          },
        },
      );
      expect(rTamper.code).toBe(1);
      expect(rTamper.json.status).toBe("unverified");
      expect(rTamper.json.reason).toBe("invalid_manifest_signature");
      expect(rTamper.stdout).not.toContain("manifest-tampered");
    });

    it("rejects tampered readback payload without re-signing", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const forged = {
        ...rb,
        readback_id: "readback-forged",
      };
      const origEnv = fx.envelope(rb, fx.signers.readback.privateKey);
      const rTamper = await fx.runCli(
        fx.isolationManifest,
        rb,
        {},
        {
          readbackEnvelope: {
            payload: Buffer.from(JSON.stringify(forged)).toString("base64url"),
            signature: origEnv.signature,
          },
        },
      );
      expect(rTamper.code).toBe(1);
      expect(rTamper.json.status).toBe("unverified");
      expect(rTamper.json.reason).toBe("invalid_readback_signature");
      expect(rTamper.stdout).not.toContain("readback-forged");
    });

    it("rejects replayed readback pinned to a different isolation manifest digest", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const replayedRb = {
        ...rb,
        isolation_manifest_sha256: sha("old-manifest"),
      };
      const rReplay = await fx.runCli(fx.isolationManifest, replayedRb);
      expect(rReplay.code).toBe(1);
      expect(rReplay.json.status).toBe("unverified");
      expect(rReplay.json.reason).toBe("binding_mismatch");
    });

    it.each<[string, Record<string, unknown>]>([
      ["readback candidate_sha mismatch", { candidate_sha: "c".repeat(40) }],
      [
        "readback report_sha256 mismatch",
        { report_sha256: sha("other-report") },
      ],
      [
        "readback source_registry_sha256 mismatch",
        { source_registry_sha256: sha("other-registry") },
      ],
      [
        "readback authorization_sha256 mismatch",
        { authorization_sha256: sha("other-auth") },
      ],
    ])("rejects %s", async (_label, patch) => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = { ...fx.makeReadback(fx.isolationManifest), ...patch };
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("unverified");
      expect(res.json.reason).toBe("binding_mismatch");
    });

    it("rejects manifest authorization_sha256 mismatch", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const badAuthManifest = {
        ...fx.isolationManifest,
        authorization_sha256: sha("other-auth"),
      };
      const res = await fx.runCli(
        badAuthManifest,
        fx.makeReadback(badAuthManifest),
      );
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("unverified");
      expect(res.json.reason).toBe("binding_mismatch");
    });

    it.each<
      [
        string,
        (
          rb: ReturnType<ReturnType<typeof createFixture>["makeReadback"]>,
        ) => void,
      ]
    >([
      [
        "window.start after runStartedAt",
        (rb) => {
          (rb.window as Record<string, unknown>).start = at(1);
        },
      ],
      [
        "window.end before runFinishedAt",
        (rb) => {
          (rb.window as Record<string, unknown>).end = at(durationMs - 1);
        },
      ],
      [
        "captured_at before window.end",
        (rb) => {
          rb.captured_at = at(durationMs + 500);
        },
      ],
      [
        "captured_at in the future",
        (rb) => {
          rb.captured_at = new Date(Date.now() + 60_000).toISOString();
        },
      ],
    ])("rejects readback with %s", async (_label, mutate) => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      mutate(rb);
      const res = await fx.runCli(fx.isolationManifest, rb);
      expect(res.code).toBe(1);
      expect(res.json.status).toBe("unverified");
      expect(res.json.reason).toBe("invalid_readback_window");
    });

    it("rejects duplicate JSON key inside signed manifest payload", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const dupManifestJson = JSON.stringify(fx.isolationManifest).replace(
        `"manifest_id":"manifest-uv-001"`,
        `"manifest_id":"manifest-old","manifest_id":"manifest-uv-001"`,
      );
      const rDupManifest = await fx.runCli(
        fx.isolationManifest,
        rb,
        {},
        {
          manifestEnvelope: fx.signJson(
            dupManifestJson,
            fx.signers.isolation.privateKey,
          ),
        },
      );
      expect(rDupManifest.code).toBe(1);
      expect(rDupManifest.json.status).toBe("unverified");
      expect(rDupManifest.json.reason).toBe("duplicate_json_key");
    });

    it("rejects duplicate JSON key inside signed readback payload", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const dupRbJson = JSON.stringify(rb).replace(
        `"readback_id":"readback-uv-001"`,
        `"readback_id":"readback-old","readback_id":"readback-uv-001"`,
      );
      const rDupRb = await fx.runCli(
        fx.isolationManifest,
        rb,
        {},
        {
          readbackEnvelope: fx.signJson(
            dupRbJson,
            fx.signers.readback.privateKey,
          ),
        },
      );
      expect(rDupRb.code).toBe(1);
      expect(rDupRb.json.status).toBe("unverified");
      expect(rDupRb.json.reason).toBe("duplicate_json_key");
    });

    it("rejects candidate SHA mismatch", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const badShaManifest = {
        ...fx.isolationManifest,
        candidate_sha: "c".repeat(40),
      };
      const rSha = await fx.runCli(
        badShaManifest,
        fx.makeReadback(badShaManifest),
      );
      expect(rSha.code).toBe(1);
      expect(rSha.json.status).toBe("unverified");
      expect(rSha.json.reason).toBe("binding_mismatch");
    });

    it("rejects run ID mismatch", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const badRunManifest = {
        ...fx.isolationManifest,
        run: {
          ...(fx.isolationManifest.run as Record<string, unknown>),
          run_id: "999999",
        },
      };
      const rRunId = await fx.runCli(
        badRunManifest,
        fx.makeReadback(badRunManifest),
      );
      expect(rRunId.code).toBe(1);
      expect(rRunId.json.status).toBe("unverified");
      expect(rRunId.json.reason).toBe("binding_mismatch");
    });

    it("rejects run attempt mismatch", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const badAttemptRb = {
        ...rb,
        run: { ...(rb.run as Record<string, unknown>), run_attempt: 9 },
      };
      const rAttempt = await fx.runCli(fx.isolationManifest, badAttemptRb);
      expect(rAttempt.code).toBe(1);
      expect(rAttempt.json.status).toBe("unverified");
      expect(rAttempt.json.reason).toBe("binding_mismatch");
    });

    it("never leaks sensitive input content on error paths", async () => {
      const fx = createFixture({ profiles: ["twm_llm_twm"] });
      const rb = fx.makeReadback(fx.isolationManifest);
      const canary = "CANARY_SECRET_PHONE_0911222333_王小明";
      const rCanary = await fx.runCli(
        { ...fx.isolationManifest, manifest_id: canary },
        rb,
      );
      expect(rCanary.code).toBe(1);
      expect(rCanary.stdout).not.toContain(canary);
      expect(rCanary.stderr).toBe("");
    });
  });
});
