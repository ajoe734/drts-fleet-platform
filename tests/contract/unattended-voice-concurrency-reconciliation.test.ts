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
const cli = join(
  verification,
  "unattended-voice-concurrency-reconciliation.mjs",
);
const loadPairCli = join(
  verification,
  "unattended-voice-load-pair-reconciliation.mjs",
);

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

const durationMs = 60_000;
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
type AnswerOutcome = "answered" | "no_answer" | "busy" | "rejected" | "failed";

interface Signers {
  authority: ReturnType<typeof pair>;
  executor: ReturnType<typeof pair>;
  trust: ReturnType<typeof pair>;
  carrierLedger: ReturnType<typeof pair>;
  providerLedger: ReturnType<typeof pair>;
  carrier: ReturnType<typeof pair>;
  provider: ReturnType<typeof pair>;
  human: ReturnType<typeof pair>;
  gcp: ReturnType<typeof pair>;
  loadPlan: ReturnType<typeof pair>;
  carrierIntervals: ReturnType<typeof pair>;
}

function createSigners(): Signers {
  return {
    authority: pair(),
    executor: pair(),
    trust: pair(),
    carrierLedger: pair(),
    providerLedger: pair(),
    carrier: pair(),
    provider: pair(),
    human: pair(),
    gcp: pair(),
    loadPlan: pair(),
    carrierIntervals: pair(),
  };
}

interface CallTiming {
  answer_outcome: AnswerOutcome;
  offered_at: string;
  answered_at: string | null;
  ended_at: string;
  timestamp_precision_ms: number;
}

interface CallRecord extends CallTiming {
  call_id: string;
  scenario_id: string;
}

interface BatchRecord {
  candidate_id: CandidateId;
  batch_id: string;
  runtime_profile_sha256: string;
  measurement_sha256: string;
  calls: CallRecord[];
}

interface LoadPlanPayload {
  schema_version: number;
  evidence_class: string;
  plan_id: string;
  candidate_sha: string;
  authorization_sha256: string;
  run: {
    repository: string;
    workflow_sha: string;
    run_id: string;
    run_attempt: number;
  };
  load_multiplier: number;
  baseline_concurrency_n: number;
  signed_at: string;
}

interface CarrierIntervalsPayload {
  schema_version: number;
  evidence_class: string;
  export_id: string;
  candidate_sha: string;
  authorization_sha256: string;
  run: {
    repository: string;
    workflow_sha: string;
    run_id: string;
    run_attempt: number;
  };
  load_multiplier: number;
  report_sha256: string;
  source_registry_sha256: string;
  captured_at: string;
  batches: BatchRecord[];
}

interface FixtureOptions {
  signers?: Signers;
  profiles?: CandidateId[];
  loadMultiplier?: 1 | 1.5;
  baselineN?: number;
  runId?: string;
  signedAtOffsetMs?: number;
  outcomeByCandidate?: Partial<Record<CandidateId, Record<string, string>>>;
  buildCall?: (ctx: {
    candidateId: CandidateId;
    index: number;
    scenarioId: string;
  }) => Partial<CallTiming>;
}

function concurrentTiming(
  index: number,
  peak: number,
  precisionMs = 0,
  overlapMs = 1000,
  startOffsetMs = 1000,
): CallTiming {
  if (index < peak) {
    return {
      answer_outcome: "answered",
      offered_at: at(startOffsetMs - 100),
      answered_at: at(startOffsetMs),
      ended_at: at(startOffsetMs + overlapMs),
      timestamp_precision_ms: precisionMs,
    };
  }
  const base = startOffsetMs + overlapMs + 1000 + (index - peak) * 1000;
  return {
    answer_outcome: "answered",
    offered_at: at(base),
    answered_at: at(base + 100),
    ended_at: at(base + 600),
    timestamp_precision_ms: precisionMs,
  };
}

function sequentialTiming(
  index: number,
  gapMs = 100,
  callDurationMs = 500,
  precisionMs = 0,
  startOffsetMs = 1000,
): CallTiming {
  const start = startOffsetMs + index * (callDurationMs + gapMs);
  return {
    answer_outcome: "answered",
    offered_at: at(start),
    answered_at: at(start),
    ended_at: at(start + callDurationMs),
    timestamp_precision_ms: precisionMs,
  };
}

function createFixture(options: FixtureOptions = {}) {
  const signers = options.signers ?? createSigners();
  const profiles: CandidateId[] = options.profiles ?? [
    "twm_llm_twm",
    "openai_realtime",
  ];
  const loadMultiplier = options.loadMultiplier ?? 1;
  const baselineN = options.baselineN ?? 5;
  const runId = options.runId ?? (loadMultiplier === 1 ? "777001" : "777002");
  const signedAtOffsetMs = options.signedAtOffsetMs ?? -1000;
  const outcomeByCandidate = options.outcomeByCandidate ?? {};

  const scratch = mkdtempSync(join(tmpdir(), "uv-concurrency-"));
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

  const run = {
    repository: "ajoe734/drts-fleet-platform",
    workflow_sha: "b".repeat(40),
    run_id: runId,
    run_attempt: 1,
  };
  const base = {
    schema_version: 2,
    candidate_sha: "a".repeat(40),
    environment: "isolated-pstn",
    run,
    holdout_sha256: sha(holdoutRaw),
    policy_sha256: sha(modelsRaw),
    load_multiplier: loadMultiplier,
  };

  const scenarioIds = holdoutScenarios.map((s) => s.id);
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
    authorization_ref: `AUTH-UV-LIVE-CONC-${runId}`,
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
      call_id: `call-${runId}-${index}-${i}`,
      scenario_id,
      input_audio_sha256: audio[scenario_id]!,
    }));
    const drill = { succeeded: true, elapsed_ms: 100 };
    const candidateOutcomes = outcomeByCandidate[id] ?? {};
    const measurements: Record<string, unknown> = {
      ...(id === "openai_realtime"
        ? { tool_catalog_sha256: toolCatalogSha256 }
        : {}),
      cases: calls.map(({ scenario_id, input_audio_sha256 }) => ({
        scenario_id,
        input_audio_sha256,
        outcome: candidateOutcomes[scenario_id] ?? "booked",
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
    return {
      binding,
      batch_id: `batch-${runId}-${index}`,
      calls,
      measurements,
      billing: { currency: approval.currency } as Record<string, unknown>,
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

  const roles = ["carrier", "provider"] as const;
  const recordArgs = roles.flatMap((role) => {
    const meta = registry.sources[role];
    const receipts = batches.map(({ binding, batch_id, calls, billing }) => {
      const receipt = {
        schema_version: 1,
        ...binding,
        source: meta.source,
        identity: meta.identity,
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
          source: meta.source,
          evidence_sha256: sha(JSON.stringify(receipt)),
          amount_micros: calls.length,
        },
        ledger[role].privateKey,
      );
      return envelope(receipt, signers[role].privateKey);
    });
    return [
      `--${role}-records`,
      write(`${role}.json`, { schema_version: 1, receipts }),
    ];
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
  const reportSha256 = sha(JSON.stringify(report));
  const registrySha256 = sha(JSON.stringify(registry));

  const hostedAuthPath = write(
    "auth.json",
    envelope(approval, signers.authority.privateKey),
  );
  const hostedEvidencePath = write(
    "report.json",
    envelope(report, signers.executor.privateKey),
  );
  const registryPath = write(
    "registry.json",
    envelope(registry, signers.trust.privateKey),
  );

  const loadPlan: LoadPlanPayload = {
    schema_version: 1,
    evidence_class: "offline_concurrency_load_plan",
    plan_id: `plan-${runId}`,
    candidate_sha: base.candidate_sha,
    authorization_sha256,
    run,
    load_multiplier: loadMultiplier,
    baseline_concurrency_n: baselineN,
    signed_at: at(signedAtOffsetMs),
  };

  const defaultTarget =
    loadMultiplier === 1 ? baselineN : Math.floor((baselineN * 3 + 1) / 2);
  const intervalBatches: BatchRecord[] = batches.map(
    ({ binding, batch_id, calls }) => ({
      candidate_id: binding.candidate_id,
      batch_id,
      runtime_profile_sha256: binding.runtime_profile_sha256,
      measurement_sha256: binding.measurement_sha256,
      calls: calls.map((call, i) => {
        const baseTiming = concurrentTiming(i, Math.min(defaultTarget, 30));
        const override = options.buildCall?.({
          candidateId: binding.candidate_id,
          index: i,
          scenarioId: call.scenario_id,
        });
        return {
          call_id: call.call_id,
          scenario_id: call.scenario_id,
          ...baseTiming,
          ...override,
        };
      }),
    }),
  );

  const carrierIntervals: CarrierIntervalsPayload = {
    schema_version: 1,
    evidence_class: "offline_carrier_call_intervals",
    export_id: `intervals-${runId}`,
    candidate_sha: base.candidate_sha,
    authorization_sha256,
    run,
    load_multiplier: loadMultiplier,
    report_sha256: reportSha256,
    source_registry_sha256: registrySha256,
    captured_at: at(durationMs + 5_000),
    batches: intervalBatches,
  };

  const loadPlanPath = write(
    "load-plan.json",
    envelope(loadPlan, signers.loadPlan.privateKey),
  );
  const carrierIntervalsPath = write(
    "carrier-intervals.json",
    envelope(carrierIntervals, signers.carrierIntervals.privateKey),
  );

  const baseArgs = [
    "--expected-sha",
    base.candidate_sha,
    "--authorization-ref",
    approval.authorization_ref,
    "--load-multiplier",
    String(loadMultiplier),
    "--hosted-authorization",
    hostedAuthPath,
    "--hosted-evidence",
    hostedEvidencePath,
    ...recordArgs,
  ];
  const args = [
    ...baseArgs,
    "--load-plan",
    loadPlanPath,
    "--carrier-intervals",
    carrierIntervalsPath,
  ];

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY: pem(
      signers.authority.publicKey,
    ),
    UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY: pem(
      signers.executor.publicKey,
    ),
    UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY: pem(
      signers.carrierLedger.publicKey,
    ),
    UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY: pem(
      signers.providerLedger.publicKey,
    ),
    UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY: pem(signers.trust.publicKey),
    UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY: registryPath,
    UNATTENDED_VOICE_LOAD_PLAN_PUBLIC_KEY: pem(signers.loadPlan.publicKey),
    UNATTENDED_VOICE_CARRIER_INTERVALS_PUBLIC_KEY: pem(
      signers.carrierIntervals.publicKey,
    ),
  };

  const allCallIds = batches.flatMap((b) => b.calls.map((c) => c.call_id));

  return {
    scratch,
    signers,
    baseArgs,
    args,
    env,
    registryPath,
    loadPlan,
    carrierIntervals,
    loadPlanPath,
    carrierIntervalsPath,
    allCallIds,
    write,
    writeRaw,
    resignPlan(
      mutated: LoadPlanPayload | string,
      key: KeyObject = signers.loadPlan.privateKey,
      name = "load-plan-mut.json",
    ) {
      const signed =
        typeof mutated === "string"
          ? signJson(mutated, key)
          : envelope(mutated, key);
      return write(name, signed);
    },
    resignIntervals(
      mutated: CarrierIntervalsPayload | string,
      key: KeyObject = signers.carrierIntervals.privateKey,
      name = "carrier-intervals-mut.json",
    ) {
      const signed =
        typeof mutated === "string"
          ? signJson(mutated, key)
          : envelope(mutated, key);
      return write(name, signed);
    },
    withReplacedArg(flag: string, value: string) {
      const next = [...args];
      const idx = next.indexOf(flag);
      if (idx === -1) throw new Error(`Missing flag ${flag}`);
      next[idx + 1] = value;
      return next;
    },
  };
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown>;
}

function runNode(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [script, ...args],
      { env, timeout: 15_000 },
      (error, stdout, stderr) => {
        const code =
          error && typeof error.code === "number" ? error.code : error ? 1 : 0;
        resolvePromise({
          code,
          stdout,
          stderr,
          json: JSON.parse(stdout) as Record<string, unknown>,
        });
      },
    );
  });
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return runNode(cli, args, env);
}

function assertNoLeak(
  result: CliResult,
  fixture: ReturnType<typeof createFixture>,
) {
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain(fixture.scratch);
  expect(result.stdout).not.toContain(tmpdir());
  for (const callId of fixture.allCallIds) {
    expect(result.stdout).not.toContain(callId);
  }
}

async function generateSavedEval(fixture: ReturnType<typeof createFixture>) {
  const outputPath = join(fixture.scratch, "eval-reconcile.json");
  await new Promise<void>((resolvePromise, reject) => {
    execFile(
      process.execPath,
      [
        verifier,
        "--mode",
        "reconcile",
        "--dataset",
        "holdout",
        ...fixture.baseArgs,
        "--output",
        outputPath,
      ],
      { env: fixture.env, timeout: 15_000 },
      (error) => {
        if (error) reject(error);
        else resolvePromise();
      },
    );
  });
  return outputPath;
}

describe(
  "unattended-voice-concurrency-reconciliation",
  { timeout: 30_000 },
  () => {
    it("passes 1x load target met with offline-only metadata and no identifier leak", async () => {
      const f = createFixture({ loadMultiplier: 1, baselineN: 5 });
      const res = await runCli(f.args, f.env);
      expect(res.code).toBe(0);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        mode: "offline_concurrency_reconciliation",
        evidence_class: "offline_carrier_concurrency_reconciliation",
        synthetic_or_offline: true,
        live_acceptance_granted: false,
        registers_acceptance_keys: [],
        n_and_1_5n_load_results: "pending",
        target_rounding_policy: "conservative_ceil_1_5n",
        interval_semantics: "half_open_answered_to_ended",
        precision_bound_policy: "symmetric_plus_minus_declared_precision_ms",
        minimum_sustained_duration_policy: "unspecified_no_threshold_applied",
        holdout_single_batch_max_calls: 30,
        status: "consistent",
        concurrency_verdict: "met",
        reason: null,
        load_multiplier: 1,
        baseline_concurrency_n: 5,
        target_concurrency: 5,
      });
      const profiles = res.json.profiles as Array<Record<string, unknown>>;
      expect(profiles).toHaveLength(2);
      for (const p of profiles) {
        expect(p).toMatchObject({
          call_denominator: 30,
          target_concurrency: 5,
          sample_sufficient: true,
          answered_count: 30,
          peak_concurrency_lower: 5,
          peak_concurrency_upper: 5,
          duration_at_target_lower_ms: 1000,
          duration_at_target_upper_ms: 1000,
          minimum_sustained_duration_rule: "unspecified",
          booked_unanswered_inconsistencies: 0,
          concurrency_verdict: "met",
          status: "consistent",
        });
      }
    });

    it("enforces conservative ceil(1.5 * N) target: N=5 -> target=8", async () => {
      const fFail = createFixture({
        loadMultiplier: 1.5,
        baselineN: 5,
        buildCall: ({ index }) => concurrentTiming(index, 7),
      });
      const resFail = await runCli(fFail.args, fFail.env);
      expect(resFail.code).toBe(1);
      assertNoLeak(resFail, fFail);
      expect(resFail.json).toMatchObject({
        status: "inconsistent",
        concurrency_verdict: "not_met",
        reason: "concurrency_target_not_met",
        baseline_concurrency_n: 5,
        target_concurrency: 8,
      });

      const fPass = createFixture({
        loadMultiplier: 1.5,
        baselineN: 5,
        buildCall: ({ index }) => concurrentTiming(index, 8),
      });
      const resPass = await runCli(fPass.args, fPass.env);
      expect(resPass.code).toBe(0);
      assertNoLeak(resPass, fPass);
      expect(resPass.json).toMatchObject({
        status: "consistent",
        concurrency_verdict: "met",
        reason: null,
        baseline_concurrency_n: 5,
        target_concurrency: 8,
      });
    });

    it("rejects sequential calls while existing load-pair tool reports actual_concurrency: unknown", async () => {
      const sharedSigners = createSigners();
      const fN = createFixture({
        signers: sharedSigners,
        loadMultiplier: 1,
        baselineN: 5,
        runId: "888001",
        buildCall: ({ index }) => sequentialTiming(index, 100, 500, 0),
      });
      const fBurst = createFixture({
        signers: sharedSigners,
        loadMultiplier: 1.5,
        baselineN: 5,
        runId: "888002",
        buildCall: ({ index }) => sequentialTiming(index, 100, 500, 0),
      });

      const savedN = await generateSavedEval(fN);
      const savedBurst = await generateSavedEval(fBurst);
      const loadPairRes = await runNode(
        loadPairCli,
        [
          "--input",
          savedN,
          ...fN.baseArgs,
          "--input",
          savedBurst,
          ...fBurst.baseArgs,
        ],
        {
          PATH: process.env.PATH,
          UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY: pem(
            sharedSigners.authority.publicKey,
          ),
          UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY: pem(
            sharedSigners.executor.publicKey,
          ),
          UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY: pem(
            sharedSigners.carrierLedger.publicKey,
          ),
          UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY: pem(
            sharedSigners.providerLedger.publicKey,
          ),
          UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY: pem(
            sharedSigners.trust.publicKey,
          ),
          UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY_N: fN.registryPath,
          UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY_BURST: fBurst.registryPath,
        },
      );
      expect(loadPairRes.code).toBe(0);
      expect(loadPairRes.json).toMatchObject({
        comparable_inputs: true,
        actual_concurrency: "unknown",
      });

      for (const [f, expectedTarget] of [
        [fN, 5],
        [fBurst, 8],
      ] as const) {
        const res = await runCli(f.args, f.env);
        expect(res.code).toBe(1);
        assertNoLeak(res, f);
        expect(res.json).toMatchObject({
          status: "inconsistent",
          concurrency_verdict: "not_met",
          reason: "concurrency_target_not_met",
          target_concurrency: expectedTarget,
        });
        const profiles = res.json.profiles as Array<Record<string, unknown>>;
        for (const p of profiles) {
          expect(p.peak_concurrency_lower).toBe(1);
          expect(p.peak_concurrency_upper).toBe(1);
        }
      }
    });

    it("treats exact touching boundary (ended_at === next.answered_at) as non-overlapping", async () => {
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 2,
        buildCall: ({ index }) => sequentialTiming(index, 0, 500, 0),
      });
      const res = await runCli(f.args, f.env);
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        status: "inconsistent",
        concurrency_verdict: "not_met",
        target_concurrency: 2,
      });
      const profiles = res.json.profiles as Array<Record<string, unknown>>;
      for (const p of profiles) {
        expect(p.peak_concurrency_lower).toBe(1);
        expect(p.peak_concurrency_upper).toBe(1);
      }
    });

    it("reports exact duration for brief 50ms overlap with unspecified sustained duration rule", async () => {
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 5,
        buildCall: ({ index }) => concurrentTiming(index, 5, 0, 50, 2000),
      });
      const res = await runCli(f.args, f.env);
      expect(res.code).toBe(0);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        status: "consistent",
        concurrency_verdict: "met",
        minimum_sustained_duration_policy: "unspecified_no_threshold_applied",
      });
      const profiles = res.json.profiles as Array<Record<string, unknown>>;
      for (const p of profiles) {
        expect(p.duration_at_target_lower_ms).toBe(50);
        expect(p.duration_at_target_upper_ms).toBe(50);
        expect(p.minimum_sustained_duration_rule).toBe("unspecified");
      }
    });

    it("reports unknown when precision blurs overlap and widening precision never helps pass", async () => {
      const fOverlap0 = createFixture({
        loadMultiplier: 1,
        baselineN: 5,
        buildCall: ({ index }) => concurrentTiming(index, 5, 0, 100, 2000),
      });
      expect((await runCli(fOverlap0.args, fOverlap0.env)).code).toBe(0);

      const fOverlap100 = createFixture({
        loadMultiplier: 1,
        baselineN: 5,
        buildCall: ({ index }) => concurrentTiming(index, 5, 100, 100, 2000),
      });
      const resUnknown = await runCli(fOverlap100.args, fOverlap100.env);
      expect(resUnknown.code).toBe(1);
      assertNoLeak(resUnknown, fOverlap100);
      expect(resUnknown.json).toMatchObject({
        status: "unknown",
        concurrency_verdict: "unknown",
        reason: "precision_insufficient_for_target",
      });

      // Sequential calls separated by 200ms are not_met at precision 0.
      // Widening precision to 500ms must NEVER turn them into "met".
      const fSeq0 = createFixture({
        loadMultiplier: 1,
        baselineN: 2,
        buildCall: ({ index }) => sequentialTiming(index, 200, 500, 0, 2000),
      });
      expect(
        (await runCli(fSeq0.args, fSeq0.env)).json.concurrency_verdict,
      ).toBe("not_met");

      const fSeqWide = createFixture({
        loadMultiplier: 1,
        baselineN: 2,
        buildCall: ({ index }) => sequentialTiming(index, 200, 500, 500, 2000),
      });
      const resWide = await runCli(fSeqWide.args, fSeqWide.env);
      expect(resWide.code).toBe(1);
      assertNoLeak(resWide, fSeqWide);
      expect(resWide.json).toMatchObject({
        status: "unknown",
        concurrency_verdict: "unknown",
        reason: "precision_insufficient_for_target",
      });
      const wideProfiles = resWide.json.profiles as Array<
        Record<string, unknown>
      >;
      for (const p of wideProfiles) {
        expect(p.peak_concurrency_lower).toBe(0);
        expect(p.concurrency_verdict).not.toBe("met");
      }
    });

    it("keeps no_answer, busy, rejected, and failed in the denominator and counts them separately", async () => {
      const unanswered: Array<{ idx: number; outcome: AnswerOutcome }> = [
        { idx: 24, outcome: "no_answer" },
        { idx: 25, outcome: "no_answer" },
        { idx: 26, outcome: "busy" },
        { idx: 27, outcome: "busy" },
        { idx: 28, outcome: "rejected" },
        { idx: 29, outcome: "failed" },
      ];
      const scenarioIds = holdoutScenarios.map((s) => s.id);
      const nonBooked: Record<string, string> = {};
      for (const { idx } of unanswered) {
        nonBooked[scenarioIds[idx]!] = "safely_terminated";
      }
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 5,
        outcomeByCandidate: {
          twm_llm_twm: nonBooked,
          openai_realtime: nonBooked,
        },
        buildCall: ({ index }) => {
          const entry = unanswered.find((u) => u.idx === index);
          if (entry) {
            return {
              answer_outcome: entry.outcome,
              offered_at: at(30_000 + index * 100),
              answered_at: null,
              ended_at: at(30_050 + index * 100),
              timestamp_precision_ms: 0,
            };
          }
          return concurrentTiming(index, 5, 0, 1000, 1000);
        },
      });
      const res = await runCli(f.args, f.env);
      expect(res.code).toBe(0);
      assertNoLeak(res, f);
      const profiles = res.json.profiles as Array<Record<string, unknown>>;
      for (const p of profiles) {
        expect(p.call_denominator).toBe(30);
        expect(p.answered_count).toBe(24);
        expect(p.unanswered_counts).toEqual({
          no_answer: 2,
          busy: 2,
          rejected: 1,
          failed: 1,
          total: 6,
        });
      }
    });

    it.each(["busy", "no_answer", "rejected", "failed"] as const)(
      "flags inconsistency when carrier reports unanswered (%s) but report says booked",
      async (outcome) => {
        const f = createFixture({
          loadMultiplier: 1,
          baselineN: 5,
          buildCall: ({ index }) => {
            if (index === 29) {
              return {
                answer_outcome: outcome,
                offered_at: at(40_000),
                answered_at: null,
                ended_at: at(40_500),
                timestamp_precision_ms: 0,
              };
            }
            return concurrentTiming(index, 5, 0, 1000, 1000);
          },
        });
        const res = await runCli(f.args, f.env);
        expect(res.code).toBe(1);
        assertNoLeak(res, f);
        expect(res.json).toMatchObject({
          status: "inconsistent",
          concurrency_verdict: "met",
          reason: "unanswered_call_booked",
        });
        const profiles = res.json.profiles as Array<Record<string, unknown>>;
        for (const p of profiles) {
          expect(p.booked_unanswered_inconsistencies).toBe(1);
          expect(p.status).toBe("inconsistent");
        }
      },
    );

    it("does not pool cross-candidate overlap toward the target", async () => {
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 6,
        buildCall: ({ candidateId, index }) => {
          if (index < 4) {
            return {
              answer_outcome: "answered",
              offered_at: at(4900),
              answered_at: at(5000),
              ended_at: at(10_000),
              timestamp_precision_ms: 0,
            };
          }
          const seqStart =
            candidateId === "twm_llm_twm"
              ? 11_000 + (index - 4) * 500
              : 30_000 + (index - 4) * 500;
          return {
            answer_outcome: "answered",
            offered_at: at(seqStart),
            answered_at: at(seqStart + 50),
            ended_at: at(seqStart + 450),
            timestamp_precision_ms: 0,
          };
        },
      });
      const res = await runCli(f.args, f.env);
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        status: "inconsistent",
        concurrency_verdict: "not_met",
        target_concurrency: 6,
      });
      const profiles = res.json.profiles as Array<Record<string, unknown>>;
      for (const p of profiles) {
        expect(p.peak_concurrency_lower).toBe(4);
        expect(p.peak_concurrency_upper).toBe(4);
        expect(p.concurrency_verdict).toBe("not_met");
      }
      expect(res.json.cross_candidate_overlap_reference).toEqual({
        counted_toward_target: false,
        candidate_count: 2,
        combined_peak_concurrency_lower: 8,
        combined_peak_concurrency_upper: 8,
        cross_candidate_simultaneous_lower_ms: 5000,
        cross_candidate_simultaneous_upper_ms: 5000,
      });
    });

    it("reports insufficient_sample_size and stays unverified when target exceeds batch call count", async () => {
      for (const [loadMultiplier, baselineN, target] of [
        [1.5, 21, 32],
        [1, 31, 31],
      ] as const) {
        const f = createFixture({ loadMultiplier, baselineN });
        const res = await runCli(f.args, f.env);
        expect(res.code).toBe(1);
        assertNoLeak(res, f);
        expect(res.json).toMatchObject({
          status: "unverified",
          concurrency_verdict: "insufficient_sample_size",
          reason: "insufficient_sample_size",
          target_concurrency: target,
        });
        const profiles = res.json.profiles as Array<Record<string, unknown>>;
        for (const p of profiles) {
          expect(p.sample_sufficient).toBe(false);
        }
      }
    });

    it("refuses missing or post-start signed load plans", async () => {
      const f = createFixture({ loadMultiplier: 1, baselineN: 5 });
      const withoutPlan = [...f.args];
      const idx = withoutPlan.indexOf("--load-plan");
      withoutPlan.splice(idx, 2);
      const resMissing = await runCli(withoutPlan, f.env);
      expect(resMissing.code).toBe(1);
      assertNoLeak(resMissing, f);
      expect(resMissing.json).toMatchObject({
        status: "unverified",
        reason: "missing_load_plan",
      });

      for (const offset of [0, 500]) {
        const mutated = { ...f.loadPlan, signed_at: at(offset) };
        const path = f.resignPlan(mutated);
        const resLate = await runCli(
          f.withReplacedArg("--load-plan", path),
          f.env,
        );
        expect(resLate.code).toBe(1);
        assertNoLeak(resLate, f);
        expect(resLate.json).toMatchObject({
          status: "unverified",
          reason: "load_plan_signed_after_run_start",
        });
      }
    });

    it("refuses missing, extra, duplicate, or scenario-mismatched call records", async () => {
      const f = createFixture({ loadMultiplier: 1, baselineN: 5 });

      const missing = structuredClone(f.carrierIntervals);
      missing.batches[0]!.calls.pop();
      const resMissing = await runCli(
        f.withReplacedArg("--carrier-intervals", f.resignIntervals(missing)),
        f.env,
      );
      expect(resMissing.code).toBe(1);
      assertNoLeak(resMissing, f);
      expect(resMissing.json.reason).toBe("call_denominator_mismatch");

      const extra = structuredClone(f.carrierIntervals);
      extra.batches[0]!.calls.push({
        ...extra.batches[0]!.calls[0]!,
        call_id: "call-extra-forbidden",
      });
      const resExtra = await runCli(
        f.withReplacedArg("--carrier-intervals", f.resignIntervals(extra)),
        f.env,
      );
      expect(resExtra.code).toBe(1);
      assertNoLeak(resExtra, f);
      expect(resExtra.stdout).not.toContain("call-extra-forbidden");
      expect(resExtra.json.reason).toBe("call_denominator_mismatch");

      const dup = structuredClone(f.carrierIntervals);
      dup.batches[0]!.calls[1] = { ...dup.batches[0]!.calls[0]! };
      const resDup = await runCli(
        f.withReplacedArg("--carrier-intervals", f.resignIntervals(dup)),
        f.env,
      );
      expect(resDup.code).toBe(1);
      assertNoLeak(resDup, f);
      expect(resDup.json.reason).toBe("call_denominator_mismatch");

      const wrongScenario = structuredClone(f.carrierIntervals);
      wrongScenario.batches[0]!.calls[0]!.scenario_id =
        wrongScenario.batches[0]!.calls[1]!.scenario_id;
      const resScenario = await runCli(
        f.withReplacedArg(
          "--carrier-intervals",
          f.resignIntervals(wrongScenario),
        ),
        f.env,
      );
      expect(resScenario.code).toBe(1);
      assertNoLeak(resScenario, f);
      expect(resScenario.json.reason).toBe("call_denominator_mismatch");
    });

    it("refuses inverted timestamps and timestamps outside the report window", async () => {
      const f = createFixture({ loadMultiplier: 1, baselineN: 5 });

      const invalidCases: Array<(call: CallRecord) => void> = [
        (c) => {
          c.offered_at = at(2000);
          c.answered_at = at(2500);
          c.ended_at = at(2400);
        },
        (c) => {
          c.offered_at = at(2000);
          c.answered_at = at(2500);
          c.ended_at = at(2500);
        },
        (c) => {
          c.offered_at = at(2600);
          c.answered_at = at(2500);
          c.ended_at = at(3000);
        },
        (c) => {
          c.answer_outcome = "busy";
          c.offered_at = at(2000);
          c.answered_at = at(2100);
          c.ended_at = at(2500);
        },
        (c) => {
          c.answer_outcome = "no_answer";
          c.offered_at = at(2500);
          c.answered_at = null;
          c.ended_at = at(2400);
        },
      ];
      for (const mutate of invalidCases) {
        const data = structuredClone(f.carrierIntervals);
        mutate(data.batches[0]!.calls[0]!);
        const res = await runCli(
          f.withReplacedArg("--carrier-intervals", f.resignIntervals(data)),
          f.env,
        );
        expect(res.code).toBe(1);
        assertNoLeak(res, f);
        expect(res.json.reason).toBe("invalid_call_timestamps");
      }

      const beforeWindow = structuredClone(f.carrierIntervals);
      beforeWindow.batches[0]!.calls[0]!.offered_at = at(-10);
      const resBefore = await runCli(
        f.withReplacedArg(
          "--carrier-intervals",
          f.resignIntervals(beforeWindow),
        ),
        f.env,
      );
      expect(resBefore.code).toBe(1);
      assertNoLeak(resBefore, f);
      expect(resBefore.json.reason).toBe("call_outside_report_window");

      const afterWindow = structuredClone(f.carrierIntervals);
      afterWindow.batches[0]!.calls[0]!.ended_at = at(durationMs + 10);
      const resAfter = await runCli(
        f.withReplacedArg(
          "--carrier-intervals",
          f.resignIntervals(afterWindow),
        ),
        f.env,
      );
      expect(resAfter.code).toBe(1);
      assertNoLeak(resAfter, f);
      expect(resAfter.json.reason).toBe("call_outside_report_window");
    });

    it("refuses tampered signatures, duplicate keys, binding mismatches, and duplicate JSON keys", async () => {
      const f = createFixture({ loadMultiplier: 1, baselineN: 5 });

      // Tampered load plan signature.
      const planEnv = JSON.parse(readFileSync(f.loadPlanPath, "utf8")) as {
        payload: string;
        signature: string;
      };
      const tamperedPlan = f.write("tampered-plan.json", {
        payload: planEnv.payload,
        signature: Buffer.from(
          Buffer.from(planEnv.signature, "base64url").map((b, i) =>
            i === 0 ? b ^ 1 : b,
          ),
        ).toString("base64url"),
      });
      const resTamperedPlan = await runCli(
        f.withReplacedArg("--load-plan", tamperedPlan),
        f.env,
      );
      expect(resTamperedPlan.code).toBe(1);
      assertNoLeak(resTamperedPlan, f);
      expect(resTamperedPlan.json.reason).toBe("invalid_signature");

      // Tampered carrier intervals signature.
      const intEnv = JSON.parse(
        readFileSync(f.carrierIntervalsPath, "utf8"),
      ) as {
        payload: string;
        signature: string;
      };
      const tamperedInt = f.write("tampered-int.json", {
        payload: intEnv.payload,
        signature: Buffer.from(
          Buffer.from(intEnv.signature, "base64url").map((b, i) =>
            i === 0 ? b ^ 1 : b,
          ),
        ).toString("base64url"),
      });
      const resTamperedInt = await runCli(
        f.withReplacedArg("--carrier-intervals", tamperedInt),
        f.env,
      );
      expect(resTamperedInt.code).toBe(1);
      assertNoLeak(resTamperedInt, f);
      expect(resTamperedInt.json.reason).toBe("invalid_signature");

      // Duplicate keys: load plan == carrier intervals.
      const resDupPair = await runCli(f.args, {
        ...f.env,
        UNATTENDED_VOICE_CARRIER_INTERVALS_PUBLIC_KEY: pem(
          f.signers.loadPlan.publicKey,
        ),
      });
      expect(resDupPair.code).toBe(1);
      assertNoLeak(resDupPair, f);
      expect(resDupPair.json.reason).toBe("duplicate_source_key");

      // Duplicate keys: load plan == live authority.
      const resDupAuth = await runCli(f.args, {
        ...f.env,
        UNATTENDED_VOICE_LOAD_PLAN_PUBLIC_KEY: pem(
          f.signers.authority.publicKey,
        ),
      });
      expect(resDupAuth.code).toBe(1);
      assertNoLeak(resDupAuth, f);
      expect(resDupAuth.json.reason).toBe("duplicate_source_key");

      // Duplicate keys: carrier intervals == registry carrier source key.
      const resDupSource = await runCli(f.args, {
        ...f.env,
        UNATTENDED_VOICE_CARRIER_INTERVALS_PUBLIC_KEY: pem(
          f.signers.carrier.publicKey,
        ),
      });
      expect(resDupSource.code).toBe(1);
      assertNoLeak(resDupSource, f);
      expect(resDupSource.json.reason).toBe("duplicate_source_key");

      // Duplicate keys: carrier intervals == another UNATTENDED_VOICE_*_PUBLIC_KEY env var.
      const resDupEnv = await runCli(f.args, {
        ...f.env,
        UNATTENDED_VOICE_RECORDING_ARCHIVE_PUBLIC_KEY: pem(
          f.signers.carrierIntervals.publicKey,
        ),
      });
      expect(resDupEnv.code).toBe(1);
      assertNoLeak(resDupEnv, f);
      expect(resDupEnv.json.reason).toBe("duplicate_source_key");

      // Binding mismatch: candidate SHA & run ID in load plan and carrier intervals.
      const badPlanSha = f.resignPlan({
        ...f.loadPlan,
        candidate_sha: "c".repeat(40),
      });
      expect(
        (await runCli(f.withReplacedArg("--load-plan", badPlanSha), f.env)).json
          .reason,
      ).toBe("binding_mismatch");

      const badPlanRun = f.resignPlan({
        ...f.loadPlan,
        run: { ...f.loadPlan.run, run_id: "999999" },
      });
      expect(
        (await runCli(f.withReplacedArg("--load-plan", badPlanRun), f.env)).json
          .reason,
      ).toBe("binding_mismatch");

      const badIntSha = f.resignIntervals({
        ...f.carrierIntervals,
        candidate_sha: "c".repeat(40),
      });
      expect(
        (
          await runCli(
            f.withReplacedArg("--carrier-intervals", badIntSha),
            f.env,
          )
        ).json.reason,
      ).toBe("binding_mismatch");

      const badIntRun = f.resignIntervals({
        ...f.carrierIntervals,
        run: { ...f.carrierIntervals.run, run_id: "999999" },
      });
      expect(
        (
          await runCli(
            f.withReplacedArg("--carrier-intervals", badIntRun),
            f.env,
          )
        ).json.reason,
      ).toBe("binding_mismatch");

      // Duplicate JSON key in signed payload.
      const dupJsonText = JSON.stringify(f.loadPlan).replace(
        /\}$/,
        ',"baseline_concurrency_n":5}',
      );
      const dupJsonPath = f.resignPlan(dupJsonText);
      const resDupJson = await runCli(
        f.withReplacedArg("--load-plan", dupJsonPath),
        f.env,
      );
      expect(resDupJson.code).toBe(1);
      assertNoLeak(resDupJson, f);
      expect(resDupJson.json.reason).toBe("duplicate_json_key");
    });

    // Group A: Candidate isolation (items 1, 2, 3)
    it("fails overall as inconsistent when one candidate meets target and the other runs sequentially", async () => {
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 5,
        buildCall: ({ candidateId, index }) =>
          candidateId === "openai_realtime" ? sequentialTiming(index) : {},
      });
      const res = await runCli(f.args, f.env);
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        status: "inconsistent",
        concurrency_verdict: "not_met",
        reason: "concurrency_target_not_met",
      });
      const profiles = res.json.profiles as Array<Record<string, unknown>>;
      const byId = new Map(profiles.map((p) => [p.candidate_id, p]));
      expect(byId.get("twm_llm_twm")).toMatchObject({
        concurrency_verdict: "met",
        status: "consistent",
      });
      expect(byId.get("openai_realtime")).toMatchObject({
        concurrency_verdict: "not_met",
        status: "inconsistent",
      });
    });

    it("reports overall unknown when one candidate meets target and the other is precision-limited unknown", async () => {
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 5,
        buildCall: ({ candidateId, index }) =>
          candidateId === "openai_realtime"
            ? concurrentTiming(index, 5, 100, 100, 2000)
            : {},
      });
      const res = await runCli(f.args, f.env);
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        status: "unknown",
        concurrency_verdict: "unknown",
        reason: "precision_insufficient_for_target",
      });
      const profiles = res.json.profiles as Array<Record<string, unknown>>;
      const byId = new Map(profiles.map((p) => [p.candidate_id, p]));
      expect(byId.get("twm_llm_twm")).toMatchObject({
        concurrency_verdict: "met",
        status: "consistent",
      });
      expect(byId.get("openai_realtime")).toMatchObject({
        concurrency_verdict: "unknown",
        status: "unknown",
      });
    });

    it("refuses carrier intervals that omit one candidate's batch", async () => {
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 5,
        buildCall: ({ candidateId, index }) =>
          candidateId === "openai_realtime" ? sequentialTiming(index) : {},
      });
      const omitted = structuredClone(f.carrierIntervals);
      omitted.batches = omitted.batches.filter(
        (b) => b.candidate_id !== "openai_realtime",
      );
      const res = await runCli(
        f.withReplacedArg("--carrier-intervals", f.resignIntervals(omitted)),
        f.env,
      );
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        status: "unverified",
        concurrency_verdict: "unverified",
        reason: "call_denominator_mismatch",
      });
    });

    // Group B: Timestamp precision bounds & validation (items 4, 5, 6)
    it("reports unknown when 5 calls overlap by 150ms with 100ms precision (both ends must shrink)", async () => {
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 5,
        buildCall: ({ index }) => concurrentTiming(index, 5, 100, 150, 2000),
      });
      const res = await runCli(f.args, f.env);
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        status: "unknown",
        concurrency_verdict: "unknown",
        reason: "precision_insufficient_for_target",
      });
      const profiles = res.json.profiles as Array<Record<string, unknown>>;
      for (const p of profiles) {
        // The 5 overlapping calls shrink to empty [2100, 2050), while trailing
        // sequential calls (500ms duration, 100ms precision) have peak lower 1.
        expect(p.peak_concurrency_lower).toBe(1);
        expect(p.peak_concurrency_upper).toBe(5);
      }
    });

    it("reports unknown when sequential calls have a 150ms gap with 100ms precision (both ends must expand)", async () => {
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 2,
        buildCall: ({ index }) => sequentialTiming(index, 150, 500, 100),
      });
      const res = await runCli(f.args, f.env);
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        status: "unknown",
        concurrency_verdict: "unknown",
        reason: "precision_insufficient_for_target",
      });
      const profiles = res.json.profiles as Array<Record<string, unknown>>;
      for (const p of profiles) {
        expect(p.peak_concurrency_lower).toBe(1);
        expect(p.peak_concurrency_upper).toBe(2);
      }
    });

    it.each([
      {
        label: "negative (-5000 on sequential calls)",
        precision: -5000,
        sequential: true,
      },
      { label: "non-integer (0.5)", precision: 0.5, sequential: false },
      {
        label: "exceeding max (86_400_001)",
        precision: 86_400_001,
        sequential: false,
      },
    ])(
      "refuses invalid timestamp_precision_ms: $label",
      async ({ precision, sequential }) => {
        const f = createFixture({
          loadMultiplier: 1,
          baselineN: 5,
          ...(sequential
            ? {
                buildCall: ({ index }: { index: number }) =>
                  sequentialTiming(index),
              }
            : {}),
        });
        const data = structuredClone(f.carrierIntervals);
        for (const batch of data.batches) {
          for (const call of batch.calls) {
            call.timestamp_precision_ms = precision;
          }
        }
        const res = await runCli(
          f.withReplacedArg("--carrier-intervals", f.resignIntervals(data)),
          f.env,
        );
        expect(res.code).toBe(1);
        assertNoLeak(res, f);
        expect(res.json).toMatchObject({
          status: "unverified",
          concurrency_verdict: "unverified",
          reason: "invalid_precision",
        });
      },
    );

    // Group C: Load plan binding & validation (items 7, 8)
    it.each<[string, (plan: LoadPlanPayload) => void]>([
      [
        "authorization_sha256",
        (plan) => {
          plan.authorization_sha256 = "f".repeat(64);
        },
      ],
      [
        "load_multiplier",
        (plan) => {
          plan.load_multiplier = 1.5;
        },
      ],
    ])("refuses load plan binding mismatch on %s", async (_field, mutate) => {
      const f = createFixture({ loadMultiplier: 1, baselineN: 5 });
      const plan = structuredClone(f.loadPlan);
      mutate(plan);
      const res = await runCli(
        f.withReplacedArg("--load-plan", f.resignPlan(plan)),
        f.env,
      );
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        status: "unverified",
        concurrency_verdict: "unverified",
        reason: "binding_mismatch",
      });
    });

    it.each([
      { label: "N = 0 (sequential calls)", n: 0, sequential: true },
      { label: "fractional N = 4.5", n: 4.5, sequential: false },
    ])(
      "refuses invalid baseline_concurrency_n: $label",
      async ({ n, sequential }) => {
        const f = createFixture({
          loadMultiplier: 1,
          baselineN: 5,
          ...(sequential
            ? {
                buildCall: ({ index }: { index: number }) =>
                  sequentialTiming(index),
              }
            : {}),
        });
        const plan = structuredClone(f.loadPlan);
        plan.baseline_concurrency_n = n;
        const res = await runCli(
          f.withReplacedArg("--load-plan", f.resignPlan(plan)),
          f.env,
        );
        expect(res.code).toBe(1);
        assertNoLeak(res, f);
        expect(res.json).toMatchObject({
          status: "unverified",
          concurrency_verdict: "unverified",
          reason: "invalid_load_plan",
        });
      },
    );

    // Group D: Carrier intervals binding, batch binding & capture window (items 9, 10, 11)
    it.each<[string, (data: CarrierIntervalsPayload) => void]>([
      [
        "authorization_sha256",
        (d) => {
          d.authorization_sha256 = "f".repeat(64);
        },
      ],
      [
        "load_multiplier",
        (d) => {
          d.load_multiplier = 1.5;
        },
      ],
      [
        "report_sha256",
        (d) => {
          d.report_sha256 = "f".repeat(64);
        },
      ],
      [
        "source_registry_sha256",
        (d) => {
          d.source_registry_sha256 = "f".repeat(64);
        },
      ],
      [
        "batch.batch_id",
        (d) => {
          d.batches[0]!.batch_id = "batch-tampered-id";
        },
      ],
      [
        "batch.runtime_profile_sha256",
        (d) => {
          d.batches[0]!.runtime_profile_sha256 = "f".repeat(64);
        },
      ],
      [
        "batch.measurement_sha256",
        (d) => {
          d.batches[0]!.measurement_sha256 = "f".repeat(64);
        },
      ],
    ])(
      "refuses carrier intervals binding mismatch on %s",
      async (_field, mutate) => {
        const f = createFixture({ loadMultiplier: 1, baselineN: 5 });
        const data = structuredClone(f.carrierIntervals);
        mutate(data);
        const res = await runCli(
          f.withReplacedArg("--carrier-intervals", f.resignIntervals(data)),
          f.env,
        );
        expect(res.code).toBe(1);
        assertNoLeak(res, f);
        expect(res.stdout).not.toContain("batch-tampered-id");
        expect(res.json).toMatchObject({
          status: "unverified",
          concurrency_verdict: "unverified",
          reason: "binding_mismatch",
        });
      },
    );

    it.each<[string, () => string]>([
      ["captured_at before finished_at", () => at(durationMs - 1)],
      [
        "captured_at in the future",
        () => new Date(Date.now() + 60_000).toISOString(),
      ],
    ])("refuses invalid capture window: %s", async (_label, makeCapturedAt) => {
      const f = createFixture({ loadMultiplier: 1, baselineN: 5 });
      const data = structuredClone(f.carrierIntervals);
      data.captured_at = makeCapturedAt();
      const res = await runCli(
        f.withReplacedArg("--carrier-intervals", f.resignIntervals(data)),
        f.env,
      );
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.json).toMatchObject({
        status: "unverified",
        concurrency_verdict: "unverified",
        reason: "invalid_capture_window",
      });
    });

    it("reports separate lower and upper durations when precision is above zero", async () => {
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 5,
        buildCall: ({ index }) => concurrentTiming(index, 5, 100, 1000, 2000),
      });
      const res = await runCli(f.args, f.env);
      expect(res.code).toBe(0);
      const profiles = res.json.profiles as Array<Record<string, unknown>>;
      for (const p of profiles) {
        expect(p.max_declared_precision_ms).toBe(100);
        expect(p.duration_at_target_lower_ms).toBe(800);
        expect(p.duration_at_target_upper_ms).toBe(1200);
      }
    });

    it.each(["--load-plan", "--carrier-intervals"])(
      "hides the file path when %s cannot be read",
      async (flag) => {
        const f = createFixture({ loadMultiplier: 1, baselineN: 5 });
        const res = await runCli(
          f.withReplacedArg(flag, join(f.scratch, "missing.json")),
          f.env,
        );
        expect(res.code).toBe(1);
        assertNoLeak(res, f);
        expect(res.json.reason).toBe("verification_failed");
      },
    );

    it("refuses call timestamps without a time zone", async () => {
      const f = createFixture({ loadMultiplier: 1, baselineN: 5 });
      const data = structuredClone(f.carrierIntervals);
      for (const batch of data.batches) {
        for (const call of batch.calls) {
          call.offered_at = call.offered_at.replace("Z", "");
        }
      }
      const res = await runCli(
        f.withReplacedArg("--carrier-intervals", f.resignIntervals(data)),
        f.env,
      );
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.json.reason).toBe("invalid_timestamp");
    });

    // Group E: Answer outcome enum (item 12)
    it("refuses answer_outcome outside the allowed enum", async () => {
      const f = createFixture({
        loadMultiplier: 1,
        baselineN: 5,
        outcomeByCandidate: {
          twm_llm_twm: { [holdoutScenarios[29]!.id]: "handoff_human" },
        },
      });
      const data = structuredClone(f.carrierIntervals);
      const targetCall = data.batches[0]!.calls[29]!;
      targetCall.answer_outcome = "voicemail" as unknown as AnswerOutcome;
      targetCall.answered_at = null;
      const res = await runCli(
        f.withReplacedArg("--carrier-intervals", f.resignIntervals(data)),
        f.env,
      );
      expect(res.code).toBe(1);
      assertNoLeak(res, f);
      expect(res.stdout).not.toContain("voicemail");
      expect(res.json).toMatchObject({
        status: "unverified",
        concurrency_verdict: "unverified",
        reason: "invalid_carrier_intervals",
      });
    });
  },
);
