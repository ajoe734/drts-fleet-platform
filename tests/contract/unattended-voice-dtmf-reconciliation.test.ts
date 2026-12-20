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
  scratch = mkdtempSync(join(tmpdir(), "uv-dtmf-"));
});
afterEach(() => rmSync(scratch, { force: true, recursive: true }));
function write(name: string, value: unknown) {
  const path = join(scratch, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

// Generate only the external artifacts. Run the unmodified hosted verifier
// over the repository's complete holdout, both ledgers and per-call receipts.
function fixture(outcome = "booked") {
  const authority = pair(),
    executor = pair(),
    trust = pair();
  const roles = ["carrier", "provider"] as const;
  const ledger = { carrier: pair(), provider: pair() };
  const sources = {
    carrier: pair(),
    provider: pair(),
    human: pair(),
    gcp: pair(),
  };
  const input = (name: string) =>
    readFileSync(join(root, "tests/fixtures/unattended-voice", name));
  const holdout = input("holdout.json");
  const ids = (
    JSON.parse(holdout.toString()).scenarios as { id: string }[]
  ).map((s) => s.id);
  const now = Date.now() - 60000;
  const at = (ms: number) => new Date(now + ms).toISOString();
  const run = {
    repository: "ajoe734/drts-fleet-platform",
    workflow_sha: "b".repeat(40),
    run_id: "123",
    run_attempt: 2,
  };
  const profile = {
    id: "twm_llm_twm",
    topology: "gateway_sip",
    runtime_profile_sha256: sha("runtime"),
  };
  const base = {
    schema_version: 2,
    candidate_sha: "a".repeat(40),
    environment: "isolated-pstn",
    run,
    holdout_sha256: sha(holdout),
    policy_sha256: sha(input("models-profiles.json")),
    load_multiplier: 1.5,
  };
  const audio = Object.fromEntries(ids.map((id) => [id, sha(id)]));
  const approval = {
    ...base,
    evidence_class: "hosted_pstn_authorization",
    authorization_ref: "AUTH-UV-LIVE-DTMF-FIXTURE",
    approved_at: at(-1000),
    expires_at: at(50000),
    currency: "TWD",
    profiles: [profile],
    scenario_audio_sha256: audio,
    carrier_approval_digest: sha("c"),
    provider_approval_digest: sha("p"),
    billing_approval_digest: sha("b"),
    privacy_approval_digest: sha("privacy"),
  };
  const authorization_sha256 = sha(JSON.stringify(approval));
  const calls = ids.map((scenario_id, i) => ({
    call_id: `call-${i}`,
    scenario_id,
    input_audio_sha256: audio[scenario_id],
  }));
  const drill = { succeeded: true, elapsed_ms: 100 };
  const measurements = {
    cases: calls.map(({ scenario_id, input_audio_sha256 }) => ({
      scenario_id,
      input_audio_sha256,
      outcome,
      first_audio_ms: 100,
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
    candidate_id: profile.id,
    runtime_profile_sha256: profile.runtime_profile_sha256,
    measurement_sha256: sha(JSON.stringify(measurements)),
  };
  const batch_id = "batch-a";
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
    batches: [{ ...binding, batch_id, calls }],
  };
  const billing: Record<string, unknown> = { currency: approval.currency };
  const records = roles.flatMap((role) => {
    const { identity, source } = registry.sources[role];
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
        evidence_sha256: sha(JSON.stringify(receipt)),
        amount_micros: calls.length,
      },
      ledger[role].privateKey,
    );
    return [
      `--${role}-records`,
      write(role, {
        schema_version: 1,
        receipts: [envelope(receipt, sources[role].privateKey)],
      }),
    ];
  });
  const report = {
    ...base,
    evidence_class: "live_pstn",
    authorization_sha256,
    started_at: at(0),
    finished_at: at(40000),
    profiles: [
      {
        candidate_id: profile.id,
        runtime_profile_sha256: profile.runtime_profile_sha256,
        ...measurements,
        billing,
      },
    ],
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
    "1.5",
    "--authorization-ref",
    approval.authorization_ref,
    "--hosted-authorization",
    write("authority", envelope(approval, authority.privateKey)),
    "--hosted-evidence",
    write("report", envelope(report, executor.privateKey)),
    ...records,
  ];
  const invoke = (script: string, params: string[]) =>
    spawnSync(process.execPath, [script, ...params], {
      env,
      encoding: "utf8",
      timeout: 8000,
    });
  return {
    args,
    invoke,
    report,
    executor,
    env,
    binding,
    batch_id,
    calls,
    at,
    sources,
  };
}

describe("UV-EXEC-028-DEV offline DTMF", () => {
  it("reproduces the gap: all three signed drills and both usage receipts need no DTMF event", () => {
    const { args, invoke, report } = fixture();
    const output = join(scratch, "verified");
    const result = invoke(verifier, [
      "--mode",
      "reconcile",
      "--dataset",
      "holdout",
      ...args,
      "--output",
      output,
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(Object.keys(report.profiles[0]!.drills)).toEqual([
      "barge_in",
      "reconnect",
      "handoff",
    ]);
    const verified = JSON.parse(readFileSync(output, "utf8"));
    expect(verified).toMatchObject({
      mode: "offline_reconciliation",
      synthetic_or_offline: true,
      scoring_status: "offline_sources_reconciled",
      verified_profile_ids: ["twm_llm_twm"],
    });
    expect(verified).not.toHaveProperty("dtmf");
  });
});
