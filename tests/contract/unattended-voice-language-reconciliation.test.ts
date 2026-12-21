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
const fixtureFile = (name: string) =>
  readFileSync(join(root, "tests/fixtures/unattended-voice", name));
const holdout = fixtureFile("holdout.json");
const scenarios: { id: string; language: string }[] = JSON.parse(
  holdout.toString(),
).scenarios;
const models = fixtureFile("models-profiles.json");
const sha = (raw: Buffer | string) =>
  createHash("sha256").update(raw).digest("hex");
const digest = (value: unknown) => sha(JSON.stringify(value));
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

const twm = "twm_llm_twm";
const native = "openai_realtime";
const direct = "openai_provider_direct_sip";
let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "uv-language-test-"));
});
afterEach(() => rmSync(scratch, { force: true, recursive: true }));

type Options = {
  profiles?: string[];
  reverse?: boolean;
  defect?: "duplicate" | "omission" | "audio" | "holdout" | "batch" | "profile";
  noSources?: boolean;
};

// Only the external artifacts are synthetic. As in #4207, sign the complete
// chain including the defect, so unrelated stale signatures cannot mask it.
function fixture({
  profiles = [twm, native],
  reverse,
  defect,
  noSources,
}: Options = {}) {
  const dir = mkdtempSync(join(scratch, "run-"));
  function write(name: string, value: unknown) {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  }
  const authority = pair(),
    executor = pair(),
    trust = pair();
  const ledger = { carrier: pair(), provider: pair() };
  const sources = {
    carrier: pair(),
    provider: pair(),
    gcp: pair(),
    human: pair(),
  };
  const now = Date.now() - 60000;
  const at = (ms: number) => new Date(now + ms).toISOString();
  const run = {
    repository: "ajoe734/drts-fleet-platform",
    workflow_sha: "b".repeat(40),
    run_id: "123",
    run_attempt: 1,
  };
  const authorized = profiles.map((id) => ({
    id,
    topology: id === direct ? "provider_direct_sip" : "gateway_sip",
    runtime_profile_sha256: sha(id),
    ...([native, "gemini_live"].includes(id)
      ? {
          tool_catalog_sha256: digest(
            JSON.parse(models.toString()).tools_catalog.tools,
          ),
        }
      : {}),
  }));
  const base = {
    schema_version: 2,
    candidate_sha: "a".repeat(40),
    environment: "isolated-pstn",
    run,
    holdout_sha256: defect === "holdout" ? sha("stale") : sha(holdout),
    policy_sha256: sha(models),
    load_multiplier: 1,
  };
  const audio = Object.fromEntries(scenarios.map(({ id }) => [id, sha(id)]));
  const approval = {
    ...base,
    evidence_class: "hosted_pstn_authorization",
    authorization_ref: "AUTH-UV-LIVE-LANGUAGE-TEST",
    approved_at: at(-1000),
    expires_at: at(50000),
    currency: "TWD",
    profiles: authorized,
    scenario_audio_sha256: audio,
    carrier_approval_digest: sha("c"),
    provider_approval_digest: sha("p"),
    billing_approval_digest: sha("b"),
    privacy_approval_digest: sha("privacy"),
  };
  const authorization_sha256 = digest(approval);
  const batches = authorized.map(
    ({ id, runtime_profile_sha256, tool_catalog_sha256 }) => {
      const calls = scenarios.map(({ id: scenario_id }, i) => ({
        call_id: `call-${id}-${i}`,
        scenario_id,
        input_audio_sha256: audio[scenario_id]!,
      }));
      if (id === native) {
        if (defect === "duplicate") {
          const hakka = calls.filter(
            (_, i) => scenarios[i]!.language === "hak-TW",
          );
          hakka[1]!.scenario_id = hakka[0]!.scenario_id;
          hakka[1]!.input_audio_sha256 = hakka[0]!.input_audio_sha256;
        }
        if (defect === "omission") calls.pop();
        if (defect === "audio")
          calls[0]!.input_audio_sha256 = sha("substitute");
      }
      const drill = { succeeded: true, elapsed_ms: 100 };
      const measurements = {
        tool_catalog_sha256,
        cases: calls.map(({ scenario_id, input_audio_sha256 }) => ({
          scenario_id,
          input_audio_sha256,
          outcome: "booked",
          first_audio_ms: null,
          barge_in_ms: null,
          reconnect_ms: null,
          checked_fields: 1,
          correct_fields: 1,
        })),
        drills: { barge_in: drill, reconnect: drill, handoff: drill },
      };
      if (reverse && id !== twm) measurements.cases.reverse();
      if (defect === "batch" && id === native)
        calls[0]!.input_audio_sha256 = sha("wrong-batch-audio");
      const binding = {
        run,
        candidate_sha: base.candidate_sha,
        authorization_sha256,
        candidate_id: id,
        runtime_profile_sha256,
        measurement_sha256: digest(measurements),
      };
      return {
        binding,
        batch_id: `batch-${id}`,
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
  const records = (["carrier", "provider"] as const).flatMap((role) => {
    const { identity, source } = registry.sources[role];
    const receipts = batches.map(({ binding, batch_id, calls, billing }) => {
      const receipt = {
        schema_version: 1,
        ...binding,
        source,
        identity,
        batch_id,
        currency: approval.currency,
        period: { start: at(0), end: at(40000) },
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
          evidence_sha256: digest(receipt),
          amount_micros: calls.length,
        },
        ledger[role].privateKey,
      );
      return envelope(receipt, sources[role].privateKey);
    });
    return [`--${role}-records`, write(role, { schema_version: 1, receipts })];
  });
  const report = {
    ...base,
    evidence_class: "live_pstn",
    authorization_sha256,
    started_at: at(0),
    finished_at: at(40000),
    profiles: batches.map(({ binding, measurements, billing }) => ({
      candidate_id: binding.candidate_id,
      runtime_profile_sha256: binding.runtime_profile_sha256,
      ...measurements,
      billing,
    })),
  };
  if (reverse) report.profiles.reverse();
  if (defect === "profile") report.profiles.pop();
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
    TMPDIR: scratch,
  };
  const args = [
    "--expected-sha",
    base.candidate_sha,
    "--load-multiplier",
    "1",
    "--authorization-ref",
    approval.authorization_ref,
    "--hosted-authorization",
    write("authority", envelope(approval, authority.privateKey)),
    "--hosted-evidence",
    write("report", envelope(report, executor.privateKey)),
    ...(noSources ? [] : records),
  ];
  return { env, args, report, output: join(dir, "result") };
}

type Run = ReturnType<typeof fixture>;
function evaluate({ args, env, output }: Run) {
  return spawnSync(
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
}

describe("UV-EXEC-028-DEV-3 hosted evidence boundary", () => {
  it("rejects equal totals and equal language counts with a duplicated native Hakka case", () => {
    const run = fixture({ defect: "duplicate" });
    const hakka = new Set(
      scenarios.filter((s) => s.language === "hak-TW").map((s) => s.id),
    );
    const counts = run.report.profiles.map(({ cases }) => {
      const ids = cases.map((c) => c.scenario_id).filter((id) => hakka.has(id));
      return [cases.length, ids.length, new Set(ids).size];
    });
    expect(counts).toEqual([
      [30, 8, 8],
      [30, 8, 7],
    ]);
    const result = evaluate(run);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Hosted case metrics are malformed, duplicated",
    );
  });

  it("reproduces a reconciled run without any native comparison", () => {
    const run = fixture({ profiles: [twm, direct] });
    const result = evaluate(run);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(run.output, "utf8"))).toMatchObject({
      scoring_status: "offline_sources_reconciled",
      verified_profile_ids: [twm, direct],
    });
  });
});
