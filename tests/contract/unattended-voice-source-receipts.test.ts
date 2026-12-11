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
const evaluator = join(
  root,
  "operations/verification/unattended-voice-eval.mjs",
);
const roles = ["carrier", "provider", "gcp", "human"] as const;
type Role = (typeof roles)[number];
const sha = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const pair = () => generateKeyPairSync("ed25519");
const pem = (key: KeyObject) =>
  key.export({ type: "spki", format: "pem" }).toString();
const fingerprint = (key: KeyObject) =>
  sha(key.export({ type: "spki", format: "der" }));
const envelope = (data: object, key: KeyObject) => {
  const bytes = Buffer.from(JSON.stringify(data));
  return {
    payload: bytes.toString("base64url"),
    signature: sign(null, bytes, key).toString("base64url"),
  };
};
type Row = {
  record_id: string;
  amount_micros: number;
  call_id?: string;
  handled?: boolean;
  handling_seconds?: number;
};
type Allocation = {
  method: string;
  scope_id: string;
  candidate_sha: string;
  candidate_id: string;
  denominator_call_ids: string[];
  allocated_call_ids: string[];
};

describe("UV-EVAL-RECEIPTS-20261211 official CLI offline reconciliation", () => {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "uv-source-receipts-"));
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function fixtures(noHuman = false) {
    const keys = {
      authority: pair(),
      executor: pair(),
      root: pair(),
      carrierLedger: pair(),
      providerLedger: pair(),
      carrier: pair(),
      provider: pair(),
      gcp: pair(),
      human: pair(),
    };
    const candidate = "a".repeat(40);
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const holdout = readFileSync(
      join(root, "tests/fixtures/unattended-voice/holdout.json"),
    );
    const models = readFileSync(
      join(root, "tests/fixtures/unattended-voice/models-profiles.json"),
    );
    const scenarios = (
      JSON.parse(holdout.toString()) as {
        scenarios: { id: string; ground_truth: { expected_outcome: string } }[];
      }
    ).scenarios;
    const toolDigest = sha(
      JSON.stringify(JSON.parse(models.toString()).tools_catalog.tools),
    );
    const approvedProfiles = ["openai_realtime", "gemini_live"].map(
      (id, i) => ({
        id,
        topology: "gateway_sip",
        runtime_profile_sha256: String(i + 1).repeat(64),
        tool_catalog_sha256: toolDigest,
      }),
    );
    const audio = Object.fromEntries(
      scenarios.map((scenario) => [
        scenario.id,
        sha(`synthetic-${scenario.id}`),
      ]),
    );
    const approval = {
      schema_version: 2,
      evidence_class: "hosted_pstn_authorization",
      authorization_ref: "AUTH-UV-LIVE-OFFLINE-RECEIPT-TEST",
      candidate_sha: candidate,
      environment: "isolated-pstn",
      run: {
        repository: "ajoe734/drts-fleet-platform",
        workflow_sha: "b".repeat(40),
        run_id: "321",
        run_attempt: 1,
      },
      approved_at: at(-60000),
      expires_at: at(60000),
      carrier_approval_digest: "1".repeat(64),
      provider_approval_digest: "2".repeat(64),
      billing_approval_digest: "3".repeat(64),
      privacy_approval_digest: "4".repeat(64),
      currency: "TWD",
      holdout_sha256: sha(holdout),
      policy_sha256: sha(models),
      scenario_audio_sha256: audio,
      load_multiplier: 1,
      profiles: approvedProfiles,
    };
    const authorizationSha = sha(JSON.stringify(approval));
    const profiles = approvedProfiles.map((profile) => ({
      candidate_id: profile.id,
      runtime_profile_sha256: profile.runtime_profile_sha256,
      tool_catalog_sha256: toolDigest,
      cases: scenarios.map((scenario) => ({
        scenario_id: scenario.id,
        input_audio_sha256: audio[scenario.id],
        outcome: noHuman
          ? "booked"
          : scenario === scenarios[0]
            ? "handoff_human"
            : scenario.ground_truth.expected_outcome,
        first_audio_ms: 100,
        barge_in_ms: null,
        reconnect_ms: null,
        checked_fields: 1,
        correct_fields: 1,
      })),
      drills: {
        barge_in: { succeeded: true, elapsed_ms: 100 },
        reconnect: { succeeded: true, elapsed_ms: 100 },
        handoff: { succeeded: true, elapsed_ms: 100 },
      },
      billing: {
        currency: "TWD",
        carrier: envelope({}, keys.carrierLedger.privateKey),
        provider: envelope({}, keys.providerLedger.privateKey),
      },
    }));
    const report = {
      schema_version: 2,
      evidence_class: "live_pstn",
      candidate_sha: candidate,
      authorization_sha256: authorizationSha,
      environment: approval.environment,
      run: { ...approval.run },
      started_at: at(-30000),
      finished_at: at(-1000),
      holdout_sha256: approval.holdout_sha256,
      policy_sha256: approval.policy_sha256,
      load_multiplier: 1,
      profiles,
    };
    const bindings = profiles.map((profile) => ({
      run: { ...approval.run },
      candidate_sha: candidate,
      authorization_sha256: authorizationSha,
      candidate_id: profile.candidate_id,
      runtime_profile_sha256: profile.runtime_profile_sha256,
      measurement_sha256: sha(
        JSON.stringify({
          tool_catalog_sha256: profile.tool_catalog_sha256,
          cases: profile.cases,
          drills: profile.drills,
        }),
      ),
    }));
    const batches = profiles.map((profile, i) => ({
      ...bindings[i],
      batch_id: `batch-${i}`,
      calls: profile.cases.map((item, n) => ({
        call_id: `call-${i}-${n}`,
        scenario_id: item.scenario_id,
        input_audio_sha256: item.input_audio_sha256,
      })),
    }));
    const sourceNames = {
      carrier: "carrier_usage_ledger",
      provider: "provider_usage_ledger",
      gcp: "gcp_billing_export",
      human: "human_handling_records",
    };
    const sources = Object.fromEntries(
      roles.map((role) => [
        role,
        {
          identity: `independent-${role}`,
          source: sourceNames[role],
          public_key: pem(keys[role].publicKey),
          ledger_key_sha256:
            role === "carrier"
              ? fingerprint(keys.carrierLedger.publicKey)
              : role === "provider"
                ? fingerprint(keys.providerLedger.publicKey)
                : null,
        },
      ]),
    ) as Record<
      Role,
      {
        identity: string;
        source: string;
        public_key: string;
        ledger_key_sha256: string | null;
      }
    >;
    const registry = {
      schema_version: 1,
      evidence_class: "offline_source_trust_registry",
      candidate_sha: candidate,
      authorization_sha256: authorizationSha,
      run: { ...approval.run },
      authority_key_sha256: fingerprint(keys.authority.publicKey),
      executor_key_sha256: fingerprint(keys.executor.publicKey),
      sources,
      batches,
    };
    const records = Object.fromEntries(
      roles.map((role) => [
        role,
        profiles.map((profile, i) => {
          const calls = batches[i].calls;
          const rows: Row[] =
            role === "gcp"
              ? [{ record_id: `gcp-${i}`, amount_micros: calls.length * 1000 }]
              : calls.map((call, n) => {
                  const handled =
                    role === "human" &&
                    profile.cases[n].outcome === "handoff_human";
                  return {
                    record_id: `${role}-${i}-${n}`,
                    call_id: call.call_id,
                    amount_micros:
                      role === "human"
                        ? handled
                          ? 2000
                          : 0
                        : role === "carrier"
                          ? 100
                          : 200,
                    ...(role === "human"
                      ? { handled, handling_seconds: handled ? 60 : 0 }
                      : {}),
                  };
                });
          const allocation: Allocation | null =
            role === "gcp"
              ? {
                  method: "equal_per_call",
                  scope_id: `cloud-scope-${i}`,
                  candidate_sha: candidate,
                  candidate_id: profile.candidate_id,
                  denominator_call_ids: [
                    ...calls.map((call) => call.call_id),
                    ...calls.map((call) => `other-${call.call_id}`),
                  ],
                  allocated_call_ids: calls.map((call) => call.call_id),
                }
              : null;
          return {
            schema_version: 1,
            ...structuredClone(bindings[i]),
            source: sourceNames[role],
            identity: sources[role].identity,
            batch_id: batches[i].batch_id,
            currency: "TWD",
            period: { start: at(-40000), end: at(0) },
            allocation,
            rows,
          };
        }),
      ]),
    ) as Record<
      Role,
      {
        schema_version: number;
        run: typeof approval.run;
        candidate_sha: string;
        authorization_sha256: string;
        candidate_id: string;
        runtime_profile_sha256: string;
        measurement_sha256: string;
        source: string;
        identity: string;
        batch_id: string;
        currency: string;
        period: { start: string; end: string };
        allocation: Allocation | null;
        rows: Row[];
      }[]
    >;
    const env = {
      ...process.env,
      GITHUB_ACTIONS: "",
      RUNNER_ENVIRONMENT: "",
      GITHUB_SHA: "",
      UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY: pem(keys.authority.publicKey),
      UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY: pem(keys.executor.publicKey),
      UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY: pem(
        keys.carrierLedger.publicKey,
      ),
      UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY: pem(
        keys.providerLedger.publicKey,
      ),
      UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY: pem(keys.root.publicKey),
      UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY: join(scratch, "trust.json"),
    };
    const paths = Object.fromEntries(
      roles.map((role) => [role, join(scratch, `${role}.json`)]),
    ) as Record<Role, string>;
    const output = join(scratch, "result.json");
    const args = [
      "--mode",
      "reconcile",
      "--dataset",
      "holdout",
      "--authorization-ref",
      approval.authorization_ref,
      "--expected-sha",
      candidate,
      "--hosted-authorization",
      join(scratch, "approval.json"),
      "--hosted-evidence",
      join(scratch, "report.json"),
      "--output",
      output,
    ];
    function write() {
      for (const [i, profile] of profiles.entries()) {
        for (const role of ["carrier", "provider"] as const) {
          const item = records[role][i];
          profile.billing[role] = envelope(
            {
              source: item.source,
              evidence_sha256: sha(JSON.stringify(item)),
              amount_micros: item.rows.reduce(
                (total, row) => total + row.amount_micros,
                0,
              ),
              ...bindings[i],
            },
            keys[role === "carrier" ? "carrierLedger" : "providerLedger"]
              .privateKey,
          );
        }
      }
      writeFileSync(
        join(scratch, "approval.json"),
        JSON.stringify(envelope(approval, keys.authority.privateKey)),
      );
      writeFileSync(
        join(scratch, "report.json"),
        JSON.stringify(envelope(report, keys.executor.privateKey)),
      );
      writeFileSync(
        env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY,
        JSON.stringify(envelope(registry, keys.root.privateKey)),
      );
      for (const role of roles)
        writeFileSync(
          paths[role],
          JSON.stringify({
            schema_version: 1,
            receipts: records[role].map((item) =>
              envelope(item, keys[role].privateKey),
            ),
          }),
        );
    }
    function run(include: readonly Role[] = roles, extra: string[] = []) {
      return spawnSync(
        process.execPath,
        [
          evaluator,
          ...args,
          ...include.flatMap((role) => [`--${role}-records`, paths[role]]),
          ...extra,
        ],
        { cwd: root, env, encoding: "utf8", timeout: 10000 },
      );
    }
    write();
    return {
      keys,
      approval,
      report,
      profiles,
      bindings,
      batches,
      records,
      registry,
      env,
      paths,
      args,
      output,
      write,
      run,
    };
  }

  it("computes four-source offline costs with actual human handling and shared cloud allocation", () => {
    const f = fixtures();
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(readFileSync(f.output, "utf8"));
    expect(output).toMatchObject({
      mode: "offline_reconciliation",
      evidence_class: "offline_source_receipt_reconciliation",
      synthetic_or_offline: true,
      scoring_status: "offline_sources_reconciled",
      cost_status: "complete",
    });
    const calls = f.batches[0].calls.length;
    const labor = f.records.human[0].rows.reduce(
      (sum, row) => sum + row.amount_micros,
      0,
    );
    expect(labor).toBeGreaterThan(0);
    expect(output.profiles[0]).toMatchObject({
      reconciled_usage_subtotal_micros: calls * 300,
      offline_full_cost_micros: calls * 800 + labor,
      offline_full_cost_per_call: {
        numerator_micros: calls * 800 + labor,
        denominator_calls: calls,
      },
      sources: {
        gcp: { amount_micros: calls * 500 },
        human: { amount_micros: labor },
      },
    });
    expect(readFileSync(f.output, "utf8")).not.toMatch(
      /live_pstn|actual_cost|first_audio_ms|success_rate|completion_rate/,
    );
  });

  it("accepts independently evidenced zero human cost for every call", () => {
    const f = fixtures(true);
    expect(f.run().status).toBe(0);
    expect(
      JSON.parse(readFileSync(f.output, "utf8")).profiles[0].sources.human,
    ).toMatchObject({ status: "reconciled", amount_micros: 0 });
  });

  it("labels two sources as only a partial reconciled subtotal", () => {
    const f = fixtures();
    expect(f.run(["carrier", "provider"]).status).toBe(0);
    const output = JSON.parse(readFileSync(f.output, "utf8"));
    expect(output.cost_status).toBe("partial");
    expect(output.profiles[0]).toMatchObject({
      cost_status: "partial",
      offline_full_cost_micros: null,
      offline_full_cost_per_call: null,
      sources: {
        gcp: { status: "missing", amount_micros: null },
        human: { status: "missing", amount_micros: null },
      },
    });
  });

  it("retains pending_source_verification when there are no independent records", () => {
    const f = fixtures();
    expect(f.run([]).status).toBe(0);
    expect(JSON.parse(readFileSync(f.output, "utf8"))).toMatchObject({
      scoring_status: "pending_source_verification",
      cost_status: "missing",
      missing_sources: roles,
    });
  });

  it.each([
    "missing allocation",
    "empty denominator",
    "wrong denominator",
    "fractional micros",
  ])("keeps unallocatable cloud evidence partial: %s", (problem) => {
    const f = fixtures();
    const cloud = f.records.gcp[0];
    if (problem === "missing allocation") cloud.allocation = null;
    else if (problem === "empty denominator")
      cloud.allocation!.denominator_call_ids = [];
    else if (problem === "wrong denominator")
      cloud.allocation!.allocated_call_ids.pop();
    else cloud.rows[0].amount_micros = 1;
    f.write();
    expect(f.run().status).toBe(0);
    expect(
      JSON.parse(readFileSync(f.output, "utf8")).profiles[0],
    ).toMatchObject({
      cost_status: "partial",
      offline_full_cost_micros: null,
      sources: { gcp: { status: "unallocatable", amount_micros: null } },
    });
  });

  it.each([
    "digest tamper",
    "signature tamper",
    "amount mismatch",
    "currency mismatch",
    "duplicate row",
    "duplicate call",
    "missing call",
    "missing profile",
    "cross batch",
    "cross candidate",
    "cross run",
    "cross profile",
    "measurement mismatch",
    "source role mix",
    "unsafe micros",
    "sum overflow",
    "empty human",
    "fake zero human",
    "missing trust root",
    "self-signed registry",
    "self-signed receipt",
    "shared source signer",
    "executor source signer",
    "shared source identity",
    "wrong ledger key",
    "stale registry",
    "bad period",
    "cloud cross candidate",
    "cloud cross batch",
    "cloud duplicate pricing",
    "four source overflow",
    "source key mix",
    "fractional source micros",
    "registry signature tamper",
    "duplicate approved call",
    "unapproved audio",
  ])("rejects %s through the official CLI", (problem) => {
    const f = fixtures();
    const source = f.records.provider[0];
    switch (problem) {
      case "currency mismatch":
        source.currency = "USD";
        break;
      case "duplicate row":
        source.rows.push({ ...source.rows[0] });
        break;
      case "duplicate call":
        source.rows[1].call_id = source.rows[0].call_id;
        break;
      case "missing call":
        source.rows.pop();
        break;
      case "missing profile":
        f.records.provider.pop();
        break;
      case "cross batch":
        source.batch_id = "other-batch";
        break;
      case "cross candidate":
        source.candidate_sha = "f".repeat(40);
        break;
      case "cross run":
        source.run.run_id = "999";
        break;
      case "cross profile":
        source.candidate_id = f.profiles[1].candidate_id;
        break;
      case "measurement mismatch":
        source.measurement_sha256 = "f".repeat(64);
        break;
      case "source role mix":
        source.source = "carrier_usage_ledger";
        break;
      case "unsafe micros":
        source.rows[0].amount_micros = Number.MAX_SAFE_INTEGER + 1;
        break;
      case "sum overflow":
        source.rows.forEach((row) => {
          row.amount_micros = Number.MAX_SAFE_INTEGER;
        });
        break;
      case "empty human":
        f.records.human[0].rows = [];
        break;
      case "fake zero human":
        f.records.human[0].rows.forEach((row) => {
          row.handled = false;
          row.amount_micros = 0;
          row.handling_seconds = 0;
        });
        break;
      case "missing trust root":
        f.env.UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY = "";
        break;
      case "shared source signer":
        f.registry.sources.provider.public_key =
          f.registry.sources.carrier.public_key;
        break;
      case "executor source signer":
        f.registry.sources.provider.public_key = pem(f.keys.executor.publicKey);
        break;
      case "shared source identity":
        f.registry.sources.provider.identity =
          f.registry.sources.carrier.identity;
        break;
      case "wrong ledger key":
        f.registry.sources.provider.ledger_key_sha256 =
          f.registry.sources.carrier.ledger_key_sha256;
        break;
      case "stale registry":
        f.registry.candidate_sha = "f".repeat(40);
        break;
      case "bad period":
        source.period.end = source.period.start;
        break;
      case "cloud cross candidate":
        f.records.gcp[0].allocation!.candidate_sha = "f".repeat(40);
        break;
      case "cloud cross batch":
        f.records.gcp[0].allocation!.denominator_call_ids.push(
          f.batches[1].calls[0].call_id,
        );
        break;
      case "cloud duplicate pricing":
        f.records.gcp[1].rows[0].record_id = f.records.gcp[0].rows[0].record_id;
        break;
      case "four source overflow":
        f.records.gcp[0].rows[0].amount_micros = Number.MAX_SAFE_INTEGER - 1;
        f.records.gcp[0].allocation!.denominator_call_ids = [
          ...f.records.gcp[0].allocation!.allocated_call_ids,
        ];
        break;
      case "fractional source micros":
        f.records.human[0].rows[0].amount_micros = 0.5;
        break;
      case "duplicate approved call":
        f.registry.batches[0].calls[1].call_id =
          f.registry.batches[0].calls[0].call_id;
        break;
      case "unapproved audio":
        f.registry.batches[0].calls[0].input_audio_sha256 = "f".repeat(64);
        break;
    }
    // Missing profile must still produce a valid hosted ledger so the tested
    // failure is the independent bundle coverage, not fixture construction.
    if (problem !== "missing profile") f.write();
    else
      writeFileSync(
        f.paths.provider,
        JSON.stringify({
          schema_version: 1,
          receipts: f.records.provider.map((item) =>
            envelope(item, f.keys.provider.privateKey),
          ),
        }),
      );
    if (problem === "digest tamper") {
      const changed = {
        ...source,
        rows: source.rows.map((row, i) => ({
          ...row,
          record_id: i === 0 ? "changed-id" : row.record_id,
        })),
      };
      writeFileSync(
        f.paths.provider,
        JSON.stringify({
          schema_version: 1,
          receipts: [
            envelope(changed, f.keys.provider.privateKey),
            envelope(f.records.provider[1], f.keys.provider.privateKey),
          ],
        }),
      );
    }
    if (problem === "signature tamper" || problem === "self-signed receipt") {
      const signed = envelope(source, pair().privateKey);
      if (problem === "signature tamper")
        signed.signature = Buffer.alloc(64).toString("base64url");
      writeFileSync(
        f.paths.provider,
        JSON.stringify({
          schema_version: 1,
          receipts: [
            signed,
            envelope(f.records.provider[1], f.keys.provider.privateKey),
          ],
        }),
      );
    }
    if (problem === "amount mismatch") {
      const signed = envelope(
        {
          ...source,
          rows: source.rows.map((row) => ({
            ...row,
            amount_micros: row.amount_micros + 1,
          })),
        },
        f.keys.provider.privateKey,
      );
      writeFileSync(
        f.paths.provider,
        JSON.stringify({
          schema_version: 1,
          receipts: [
            signed,
            envelope(f.records.provider[1], f.keys.provider.privateKey),
          ],
        }),
      );
    }
    if (problem === "source key mix")
      writeFileSync(
        f.paths.provider,
        JSON.stringify({
          schema_version: 1,
          receipts: f.records.provider.map((item) =>
            envelope(item, f.keys.carrier.privateKey),
          ),
        }),
      );
    if (problem === "registry signature tamper") {
      const signed = envelope(f.registry, f.keys.root.privateKey);
      signed.signature = Buffer.alloc(64).toString("base64url");
      writeFileSync(
        f.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY,
        JSON.stringify(signed),
      );
    }
    if (problem === "self-signed registry")
      writeFileSync(
        f.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY,
        JSON.stringify(envelope(f.registry, pair().privateKey)),
      );
    const result = f.run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("FAIL_CLOSED");
    expect(() => readFileSync(f.output)).toThrow();
  });

  it.each([
    { include: ["carrier"] },
    { include: ["provider"] },
    { include: ["gcp", "human"] },
  ] as { include: Role[] }[])(
    "rejects an incomplete usage pair $include",
    ({ include }) => {
      const f = fixtures();
      expect(f.run(include).status).toBe(1);
    },
  );

  it("never turns a self-signed offline fixture into hosted/live evidence", () => {
    const f = fixtures();
    const result = f.run([], ["--mode", "live"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("approved isolated GitHub-hosted job");
  });

  it("refuses to overwrite existing output and rejects source flags outside reconciliation", () => {
    const f = fixtures();
    writeFileSync(f.output, "preserve");
    expect(f.run().status).toBe(1);
    expect(readFileSync(f.output, "utf8")).toBe("preserve");
    expect(f.run(roles, ["--mode", "fixture"]).status).toBe(1);
  });
});
