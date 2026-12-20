import { spawnSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = resolve(__dirname, "../..");
const verifier = join(
  root,
  "operations/verification/unattended-voice-eval.mjs",
);
const sha = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");
const pair = () => generateKeyPairSync("ed25519");
const pem = (key: KeyObject) =>
  key.export({ type: "spki", format: "pem" }).toString();
const fingerprint = (key: KeyObject) =>
  sha(key.export({ type: "spki", format: "der" }));
function envelope(value: unknown, key: KeyObject) {
  const raw = Buffer.from(JSON.stringify(value));
  return {
    payload: raw.toString("base64url"),
    signature: sign(null, raw, key).toString("base64url"),
  };
}

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "uv-load-pair-"));
});
afterEach(() => rmSync(scratch, { force: true, recursive: true }));

// As in #4148, synthesize only the external inputs. Both runs share the
// verifier's public pins, but have independent approvals and signed registries.
function signers() {
  return {
    authority: pair(),
    executor: pair(),
    trust: pair(),
    ledger: { carrier: pair(), provider: pair() },
    sources: { carrier: pair(), provider: pair(), human: pair(), gcp: pair() },
  };
}
type Options = {
  profiles?: string[];
  runId?: string;
  attempt?: number;
  workflow?: string;
  candidate?: string;
  changeAudio?: boolean;
  changeRuntime?: boolean;
  reverseCases?: boolean;
  missingTiming?: boolean;
  noSources?: boolean;
};
function fixture(
  keys: ReturnType<typeof signers>,
  load: number,
  {
    profiles = ["twm_llm_twm", "openai_realtime"],
    runId = load === 1 ? "123" : "456",
    attempt = 1,
    workflow = "b".repeat(40),
    candidate = "a".repeat(40),
    changeAudio,
    changeRuntime,
    reverseCases,
    missingTiming,
    noSources,
  }: Options = {},
) {
  const dir = mkdtempSync(join(scratch, "run-"));
  function write(name: string, value: unknown) {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  }
  const { authority, executor, trust, ledger, sources } = keys;
  const roles = ["carrier", "provider"] as const;
  const durationMs = 40000;
  const input = (name: string) =>
    readFileSync(join(root, "tests/fixtures/unattended-voice", name));
  const holdout = input("holdout.json");
  const ids = (
    JSON.parse(holdout.toString()).scenarios as { id: string }[]
  ).map((s) => s.id);
  const now = Date.now() - durationMs - 100000;
  const at = (ms: number) => new Date(now + ms).toISOString();
  const run = {
    repository: "ajoe734/drts-fleet-platform",
    workflow_sha: workflow,
    run_id: runId,
    run_attempt: attempt,
  };
  const models = input("models-profiles.json");
  const authorized = profiles.map((id) => ({
    id,
    topology:
      id === "openai_provider_direct_sip"
        ? "provider_direct_sip"
        : "gateway_sip",
    runtime_profile_sha256: sha(
      changeRuntime && id === "openai_realtime" ? "other" : id,
    ),
    ...(["openai_realtime", "gemini_live"].includes(id)
      ? {
          tool_catalog_sha256: sha(
            JSON.stringify(JSON.parse(models.toString()).tools_catalog.tools),
          ),
        }
      : {}),
  }));
  const base = {
    schema_version: 2,
    candidate_sha: candidate,
    environment: "isolated-pstn",
    run,
    holdout_sha256: sha(holdout),
    policy_sha256: sha(models),
    load_multiplier: load,
  };
  const audio = Object.fromEntries(
    ids.map((id, i) => [id, sha(changeAudio && i === 0 ? "other" : id)]),
  );
  if (reverseCases) ids.reverse();
  const approval = {
    ...base,
    evidence_class: "hosted_pstn_authorization",
    authorization_ref: `AUTH-UV-LIVE-PAIR-${runId}`,
    approved_at: at(-1000),
    expires_at: at(durationMs + 10000),
    currency: "TWD",
    profiles: authorized,
    scenario_audio_sha256: audio,
    carrier_approval_digest: sha("c"),
    provider_approval_digest: sha("p"),
    billing_approval_digest: sha("b"),
    privacy_approval_digest: sha("privacy"),
  };
  const authorization_sha256 = sha(JSON.stringify(approval));
  const batches = authorized.map(
    ({ id, runtime_profile_sha256, tool_catalog_sha256 }, index) => {
      const catalog = tool_catalog_sha256 ? { tool_catalog_sha256 } : {};
      const calls = ids.map((scenario_id, i) => ({
        call_id: `call-${runId}-${index * ids.length + i}`,
        scenario_id,
        input_audio_sha256: audio[scenario_id],
      }));
      const drill = { succeeded: true, elapsed_ms: 100 };
      const measurements = {
        ...catalog,
        cases: calls.map(({ scenario_id, input_audio_sha256 }) => ({
          scenario_id,
          input_audio_sha256,
          outcome: "booked",
          first_audio_ms:
            missingTiming && scenario_id === "UV-HOLD-001" ? null : 0,
          barge_in_ms: null,
          reconnect_ms: null,
          checked_fields: 1,
          correct_fields: 1,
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
    },
  );
  const source = (role: keyof typeof sources, name: string) => ({
    identity: `source-${role}`,
    source: name,
    public_key: pem(sources[role].publicKey),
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
    authority_key_sha256: fingerprint(authority.publicKey),
    executor_key_sha256: fingerprint(executor.publicKey),
    sources: {
      carrier: source("carrier", "carrier_usage_ledger"),
      provider: source("provider", "provider_usage_ledger"),
      gcp: source("gcp", "gcp_billing_export"),
      human: source("human", "human_handling_records"),
    },
    batches: batches.map(({ binding, batch_id, calls }) => ({
      ...binding,
      batch_id,
      calls,
    })),
  };
  const records = roles.flatMap((role) => {
    const { identity, source } = registry.sources[role];
    const receipts = batches.map(({ binding, batch_id, calls, billing }) => {
      const receipt = {
        schema_version: 1,
        ...binding,
        source,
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
          source,
          evidence_sha256: sha(JSON.stringify(receipt)),
          amount_micros: calls.length,
        },
        ledger[role].privateKey,
      );
      return envelope(receipt, sources[role].privateKey);
    });
    return [
      `--${role}-records`,
      write(role, {
        schema_version: 1,
        receipts,
      }),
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
  const env: NodeJS.ProcessEnv = {
    UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY: pem(authority.publicKey),
    UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY: pem(executor.publicKey),
    UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY: pem(ledger.provider.publicKey),
    UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY: pem(ledger.carrier.publicKey),
    UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY: pem(trust.publicKey),
    UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY: write(
      "registry",
      envelope(registry, trust.privateKey),
    ),
  };
  const args = [
    "--expected-sha",
    base.candidate_sha,
    "--load-multiplier",
    String(base.load_multiplier),
    "--authorization-ref",
    approval.authorization_ref,
    "--hosted-authorization",
    write("authority", envelope(approval, authority.privateKey)),
    "--hosted-evidence",
    write("report", envelope(report, executor.privateKey)),
    ...(noSources ? [] : records),
  ];

  const output = join(dir, "result");
  const result = spawnSync(
    process.execPath,
    [
      verifier,
      "--mode",
      "reconcile",
      "--dataset",
      "holdout",
      ...args,
      "--output",
      output,
    ],
    { env, encoding: "utf8", timeout: 8000 },
  );
  expect(result.status, result.stderr).toBe(0);
  return {
    env,
    args,
    output,
    report,
    result: JSON.parse(readFileSync(output, "utf8")),
  };
}

describe("UV-EXEC-028-DEV-2 offline load inputs", () => {
  it("reproduces two valid single runs with different input manifests", () => {
    const keys = signers();
    const n = fixture(keys, 1).result;
    const burst = fixture(keys, 1.5, { changeAudio: true }).result;
    for (const result of [n, burst]) {
      expect(result).toMatchObject({
        mode: "offline_reconciliation",
        scoring_status: "offline_sources_reconciled",
        verified_profile_ids: ["twm_llm_twm", "openai_realtime"],
      });
    }
    expect(n.candidate_sha).toBe(burst.candidate_sha);
    expect(n.holdout_sha256).toBe(burst.holdout_sha256);
    expect(n.policy_sha256).toBe(burst.policy_sha256);
    expect(n.input_manifest_sha256).not.toBe(burst.input_manifest_sha256);
  });
});

type Run = ReturnType<typeof fixture>;
const cli = join(
  root,
  "operations/verification/unattended-voice-load-pair-reconciliation.mjs",
);
const group = (run: Run) => ["--input", run.output, ...run.args];
function check(
  n: Run,
  burst?: Run,
  pass = false,
  args = [...group(n), ...(burst ? group(burst) : [])],
) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: {
      ...n.env,
      UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY_N:
        n.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY,
      UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY_BURST:
        burst?.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY,
      TMPDIR: scratch,
    },
    encoding: "utf8",
    timeout: 12000,
  });
  expect(result.stderr).toBe("");
  expect(result.status, result.stdout.slice(0, 500)).toBe(pass ? 0 : 1);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({
    mode: "offline_load_pair_reconciliation",
    synthetic_or_offline: true,
    scoring_status: "pending_source_verification",
    comparable_inputs: pass,
    actual_concurrency: "unknown",
    live_outcomes: "unknown",
    degradation: "unknown",
  });
  expect(result.stdout).not.toMatch(
    /AUTH-UV|call-|batch-|PUBLIC KEY|live_pstn|booked|amount_micros|latency_p|actual_cost|secret|uv-load-pair-/,
  );
  return output;
}

describe("UV-EXEC-028-DEV-2 pair CLI", () => {
  it("pairs all profiles by ID and cases by scenario in either input order", () => {
    const keys = signers();
    const profiles = [
      "twm_llm_twm",
      "openai_realtime",
      "gemini_live",
      "openai_provider_direct_sip",
    ];
    const n = fixture(keys, 1, { profiles });
    const burst = fixture(keys, 1.5, {
      profiles: [...profiles].reverse(),
      reverseCases: true,
      missingTiming: true,
      attempt: 2,
    });
    const pair = check(n, burst, true);
    expect(check(n, burst, true, [...group(burst), ...group(n)])).toEqual(pair);
    expect(pair.runs).toHaveLength(2);
    for (const [index, { result }] of [n, burst].entries()) {
      expect(pair.runs[index]).toMatchObject({
        run: result.run,
        load_multiplier: result.load_multiplier,
        authorization_sha256: result.authorization_sha256,
        measurement_sha256: result.measurement_sha256,
        source_registry_sha256: result.source_registry_sha256,
      });
    }
    expect(pair.distinct_runs).toBe(true);
    expect(pair.checks).toEqual({
      schema_version: "match",
      environment: "match",
      candidate_sha: "match",
      workflow_sha: "match",
      holdout_sha256: "match",
      policy_sha256: "match",
      input_manifest_sha256: "match",
    });
    expect(
      pair.profiles.map((p: { candidate_id: string }) => p.candidate_id),
    ).toEqual([...profiles].sort());
    for (const p of pair.profiles) {
      expect(p.status).toBe("match");
      expect(p.samples).toHaveLength(30);
      expect(p.n).toMatchObject({
        sample_count: 30,
        reported_sample_counts: {
          first_audio_ms: 30,
          barge_in_ms: 0,
          reconnect_ms: 0,
        },
        missing_sources: ["gcp", "human"],
      });
      expect(p.burst.sample_count).toBe(30);
      expect(p.burst.reported_sample_counts.first_audio_ms).toBe(29);
      expect(p.samples[0]).toEqual({
        scenario_id: "UV-HOLD-001",
        input_audio_sha256: "match",
        n_reported: ["first_audio_ms"],
        burst_reported: [],
      });
      expect(p.samples[1].burst_reported).toEqual(["first_audio_ms"]);
    }
  });

  it("identifies the specific changed audio even with both usage ledgers reconciled", () => {
    const keys = signers();
    const n = fixture(keys, 1);
    const burst = fixture(keys, 1.5, { changeAudio: true, reverseCases: true });
    const pair = check(n, burst);
    expect(pair.checks.input_manifest_sha256).toBe("mismatch");
    expect(check(n, burst, false, [...group(burst), ...group(n)])).toEqual(
      pair,
    );
    for (const p of pair.profiles) {
      expect(p.profile).toBe("match");
      expect(p.status).toBe("mismatch");
      expect(p.samples[0]).toMatchObject({
        scenario_id: "UV-HOLD-001",
        input_audio_sha256: "mismatch",
      });
      expect(p.samples[1].input_audio_sha256).toBe("match");
    }
  });

  it("distinguishes missing profiles from changed runtime versions", () => {
    const keys = signers();
    const n = fixture(keys, 1);
    const burst = fixture(keys, 1.5, {
      profiles: ["openai_realtime", "gemini_live"],
      changeRuntime: true,
    });
    expect(check(n, burst).profiles).toMatchObject([
      { candidate_id: "gemini_live", n: null, status: "unknown" },
      {
        candidate_id: "openai_realtime",
        profile: "mismatch",
        status: "mismatch",
      },
      { candidate_id: "twm_llm_twm", burst: null, status: "unknown" },
    ]);
  });

  it.each([
    ["candidate_sha", { candidate: "c".repeat(40) }],
    ["workflow_sha", { workflow: "e".repeat(40) }],
  ] as const)(
    "blocks separately authorized runs with different %s",
    (key, options) => {
      const keys = signers();
      expect(
        check(fixture(keys, 1), fixture(keys, 1.5, options)).checks[key],
      ).toBe("mismatch");
    },
  );

  it.each([1, 2])("rejects a reused run ID even at attempt %i", (attempt) => {
    const keys = signers();
    expect(
      check(fixture(keys, 1), fixture(keys, 1.5, { runId: "123", attempt }))
        .distinct_runs,
    ).toBe(false);
  });

  it("reports absent, duplicate and unsupported loads without guessing sides", () => {
    const keys = signers();
    const n = fixture(keys, 1);
    const single = check(n);
    expect(single.missing_loads).toEqual([1.5]);
    expect(single.checks.candidate_sha).toBe("unknown");
    expect(single.profiles[0]).toMatchObject({
      status: "unknown",
      burst: null,
    });
    expect(check(n, n)).toMatchObject({
      duplicate_loads: [1],
      missing_loads: [1.5],
    });
    expect(check(n, fixture(keys, 2)).runs).toContainEqual(
      expect.objectContaining({ reason: "invalid_load" }),
    );
  });

  it("keeps signed executor evidence without source receipts pending", () => {
    const keys = signers();
    const burst = fixture(keys, 1.5, { noSources: true });
    const pair = check(fixture(keys, 1), burst);
    expect(pair.runs[1]).toMatchObject({
      status: "pending_source_verification",
      source_registry_sha256: null,
      missing: ["carrier", "provider", "gcp", "human"],
    });
    expect(pair.profiles[0].status).toBe("unknown");
    expect(pair.profiles[0].samples[0].input_audio_sha256).toBe("unknown");
  });
});

// Model the smaller saved hosted verification shape without starting a live
// job. The underlying envelopes still go through the real offline evaluator.
function hostedProjection(run: Run) {
  const saved = { ...run.result };
  for (const key of [
    "synthetic_or_offline",
    "cost_status",
    "profiles",
    "source_registry_sha256",
    "missing_sources",
  ])
    delete saved[key];
  return {
    ...saved,
    mode: "evidence_verification",
    evidence_class: "verified_hosted_envelope",
    scoring_status: "pending_source_verification",
  };
}

describe("UV-EXEC-028-DEV-2 saved output and source boundaries", () => {
  it("accepts the hosted projection only with fresh independent coverage", () => {
    const keys = signers();
    const n = fixture(keys, 1);
    const burst = fixture(keys, 1.5);
    writeFileSync(n.output, JSON.stringify(hostedProjection(n)));
    const before = readFileSync(n.output);
    const pair = check(n, burst, true);
    expect(pair.runs[0].input_mode).toBe("evidence_verification");
    expect(readFileSync(n.output)).toEqual(before);
    expect(
      check(n, burst, false, [...group(n).slice(0, -4), ...group(burst)])
        .runs[0],
    ).toMatchObject({
      status: "pending_source_verification",
    });
  });

  it("lists unknown profiles when neither side has usage sources", () => {
    const keys = signers();
    const pair = check(
      fixture(keys, 1, { noSources: true }),
      fixture(keys, 1.5, { noSources: true }),
    );
    expect(pair.profiles).toMatchObject([
      {
        candidate_id: "openai_realtime",
        status: "unknown",
        n: null,
        burst: null,
        samples: [],
      },
      {
        candidate_id: "twm_llm_twm",
        status: "unknown",
        n: null,
        burst: null,
        samples: [],
      },
    ]);
  });

  it.each([
    { mode: "fixture", evidence_class: "fixture" },
    { evidence_class: "hosted_pstn_admission" },
    { schema_version: 1 },
    { environment: "other" },
    { holdout_sha256: sha("different") },
    { policy_sha256: sha("other") },
    { input_manifest_sha256: sha("unrelated audio") },
    { authorization_sha256: sha("other approval") },
    { measurement_sha256: sha("other report") },
    { source_registry_sha256: sha("another registry") },
    { verified_profile_ids: ["twm_llm_twm", "twm_llm_twm"] },
    { scoring_status: "live", actual_cost: "secret" },
  ])("does not rely on a saved claim %j", (patch) => {
    const keys = signers();
    const n = fixture(keys, 1);
    const burst = fixture(keys, 1.5);
    writeFileSync(burst.output, JSON.stringify({ ...burst.result, ...patch }));
    const pair = check(n, burst);
    expect(pair.runs[1]).toMatchObject({
      reason: "output_mismatch",
      status: "unverified",
    });
    expect(pair.profiles[0].status).toBe("unknown");
  });

  it("rejects altered counts and ambiguous duplicate keys", () => {
    const keys = signers();
    const n = fixture(keys, 1);
    const burst = fixture(keys, 1.5);
    const original = JSON.stringify(n.result);
    n.result.profiles[0].sources.carrier.call_denominator--;
    writeFileSync(n.output, JSON.stringify(n.result));
    expect(check(n, burst).runs[0].reason).toBe("output_mismatch");
    writeFileSync(
      n.output,
      original.replace('"run_id":', '"run_id":"secret","run_id":'),
    );
    expect(check(n, burst).runs[0].reason).toBe("verification_failed");
  });

  it.each([
    "--hosted-authorization",
    "--hosted-evidence",
    "--carrier-records",
    "--provider-records",
  ])("rejects a cross-run %s with the saved result unchanged", (flag) => {
    const keys = signers();
    const n = fixture(keys, 1);
    const burst = fixture(keys, 1.5);
    const index = n.args.indexOf(flag) + 1;
    burst.args[index] = n.args[index]!;
    expect(check(n, burst).runs[1]).toMatchObject({
      reason: "verification_failed",
      status: "unverified",
    });
  });

  it("does not count a re-signed incomplete profile from a previously valid run", () => {
    const keys = signers();
    const n = fixture(keys, 1);
    const burst = fixture(keys, 1.5);
    burst.report.profiles[1]!.cases.pop();
    const file = burst.args[burst.args.indexOf("--hosted-evidence") + 1]!;
    writeFileSync(
      file,
      JSON.stringify(envelope(burst.report, keys.executor.privateKey)),
    );
    const output = check(n, burst);
    expect(output.runs[1].reason).toBe("verification_failed");
    expect(output.profiles[0]).toMatchObject({
      status: "unknown",
      burst: null,
    });
    expect(output.profiles[0].samples[0].burst_reported).toBeNull();
  });

  it("keeps a missing registry or single missing source explicit", () => {
    const keys = signers();
    const n = fixture(keys, 1);
    const burst = fixture(keys, 1.5);
    expect(
      check(n, burst, false, [...group(n), ...group(burst).slice(0, -2)])
        .runs[1].missing,
    ).toEqual(["--provider-records"]);
    delete burst.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY;
    expect(check(n, burst).runs[1].missing).toEqual(["source_registry"]);
  });

  it("rejects mode overrides, extra inputs and duplicate selectors", () => {
    const keys = signers();
    const n = fixture(keys, 1);
    const burst = fixture(keys, 1.5);
    for (const extra of [
      ["--mode", "live"],
      ["--load-multiplier", "1.5"],
      group(n),
    ]) {
      expect(
        check(n, burst, false, [...group(n), ...group(burst), ...extra]).reason,
      ).toBe("invalid_input");
    }
  });
});
