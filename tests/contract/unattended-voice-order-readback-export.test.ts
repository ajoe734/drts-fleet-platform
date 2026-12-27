import { execFile } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = resolve(__dirname, "../..");
const exporterCli = join(
  root,
  "operations/verification/unattended-voice-order-readback-export.mjs",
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

const durationMs = 40_000;
const origin = Date.now() - durationMs - 100_000;
const at = (ms: number) => new Date(origin + ms).toISOString();

const holdoutRaw = readFileSync(
  join(root, "tests/fixtures/unattended-voice/holdout.json"),
);
const holdoutScenarios = JSON.parse(holdoutRaw.toString("utf8"))
  .scenarios as Array<{ id: string }>;
const modelsRaw = readFileSync(
  join(root, "tests/fixtures/unattended-voice/models-profiles.json"),
);
const modelsParsed = JSON.parse(modelsRaw.toString("utf8"));
const toolCatalogSha256 = sha(
  Buffer.from(JSON.stringify(modelsParsed.tools_catalog.tools)),
);

const directories: string[] = [];
afterAll(() => {
  for (const dir of directories) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function createExportFixture() {
  const scratch = mkdtempSync(join(tmpdir(), "uv-readback-export-"));
  directories.push(scratch);

  const write = (name: string, value: unknown) => {
    const file = join(scratch, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const writeRaw = (name: string, raw: string) => {
    const file = join(scratch, name);
    writeFileSync(file, raw);
    return file;
  };

  const signers = {
    authority: pair(),
    executor: pair(),
    trust: pair(),
    carrierLedger: pair(),
    providerLedger: pair(),
    carrier: pair(),
    provider: pair(),
    gcp: pair(),
    human: pair(),
    isolation: pair(),
    readback: pair(),
  };

  const run = {
    repository: "ajoe734/drts-fleet-platform",
    workflow_sha: "b".repeat(40),
    run_id: "777001",
    run_attempt: 1,
  };
  const candidate_sha = "a".repeat(40);
  const load_multiplier = 1;
  const scenarioIds = holdoutScenarios.slice(0, 2).map((s) => s.id);
  const audio = Object.fromEntries(scenarioIds.map((id) => [id, sha(id)]));
  const approval = {
    schema_version: 2,
    evidence_class: "hosted_pstn_authorization",
    candidate_sha,
    environment: "isolated-pstn",
    run,
    holdout_sha256: sha(holdoutRaw),
    policy_sha256: sha(modelsRaw),
    load_multiplier,
    currency: "TWD",
  };
  const authorization_sha256 = sha(JSON.stringify(approval));

  const drill = { succeeded: true, elapsed_ms: 100 };
  const makeBatch = (id: "twm_llm_twm" | "openai_realtime", idx: number) => {
    const runtime_profile_sha256 = sha(id);
    const calls = scenarioIds.map((scenario_id, cIdx) => ({
      call_id: `call-${idx}-${cIdx}`,
      scenario_id,
      input_audio_sha256: audio[scenario_id]!,
    }));
    const measurements = {
      ...(id === "openai_realtime"
        ? { tool_catalog_sha256: toolCatalogSha256 }
        : {}),
      cases: calls.map(({ scenario_id, input_audio_sha256 }) => ({
        scenario_id,
        input_audio_sha256,
        outcome: "handoff_human",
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
      candidate_sha,
      authorization_sha256,
      candidate_id: id,
      runtime_profile_sha256,
      measurement_sha256: sha(JSON.stringify(measurements)),
    };
    return {
      binding,
      batch_id: `batch-${idx}`,
      calls,
      measurements,
      billing: { currency: "TWD" },
    };
  };

  const batches = [
    makeBatch("twm_llm_twm", 0),
    makeBatch("openai_realtime", 1),
  ];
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
    candidate_sha,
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

  const report = {
    schema_version: 2,
    evidence_class: "live_pstn",
    candidate_sha,
    authorization_sha256,
    environment: "isolated-pstn",
    run,
    started_at: at(0),
    finished_at: at(durationMs),
    holdout_sha256: sha(holdoutRaw),
    policy_sha256: sha(modelsRaw),
    load_multiplier,
    profiles: batches.map(({ binding, measurements, billing }) => ({
      candidate_id: binding.candidate_id,
      runtime_profile_sha256: binding.runtime_profile_sha256,
      ...measurements,
      billing,
    })),
  };

  const manifest = {
    schema_version: 1,
    evidence_class: "sandbox_dispatch_isolation_manifest",
    manifest_id: "manifest-export-001",
    candidate_sha,
    authorization_sha256,
    run,
    load_multiplier,
    issued_at: at(-1000),
    allowed_resource_scope_ids: ["scope-sandbox-a"],
    allowed_driver_ids: ["drv-sandbox-01"],
    allowed_vehicle_ids: ["veh-sandbox-01"],
  };

  const registryPath = write(
    "registry.json",
    envelope(registry, signers.trust.privateKey),
  );
  const reportPath = write(
    "report.json",
    envelope(report, signers.executor.privateKey),
  );
  const manifestPath = write(
    "manifest.json",
    envelope(manifest, signers.isolation.privateKey),
  );
  const outputPath = join(scratch, "readback-out.json");

  const env: NodeJS.ProcessEnv = {
    UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY: pem(signers.trust.publicKey),
    UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY: pem(
      signers.executor.publicKey,
    ),
    UNATTENDED_VOICE_ISOLATION_MANIFEST_PUBLIC_KEY: pem(
      signers.isolation.publicKey,
    ),
  };

  const baseArgs = [
    "--source-trust-registry",
    registryPath,
    "--hosted-evidence",
    reportPath,
    "--isolation-manifest",
    manifestPath,
    "--window-start",
    at(-500),
    "--window-end",
    at(durationMs + 1000),
    "--output",
    outputPath,
  ];

  const runCli = (
    args: string[] = baseArgs,
    extraEnv: NodeJS.ProcessEnv = {},
  ) =>
    new Promise<{
      code: number;
      stdout: string;
      stderr: string;
      json: Record<string, unknown>;
    }>((res) => {
      execFile(
        process.execPath,
        [exporterCli, ...args],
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
            json: JSON.parse(stdout) as Record<string, unknown>,
          });
        },
      );
    });

  return {
    scratch,
    signers,
    registry,
    report,
    manifest,
    registryPath,
    reportPath,
    manifestPath,
    outputPath,
    env,
    baseArgs,
    write,
    writeRaw,
    runCli,
  };
}

describe("unattended-voice-order-readback-export contract", () => {
  it("documents the baseline SHAs, v2 column-by-column DB mapping, and resolution of both prior gaps in the file header", () => {
    const source = readFileSync(exporterCli, "utf8");
    expect(source).toContain("b90c9cad6a487ee05959a01d69b4ed8999927281");
    expect(source).toContain("7bd3d8251fdece9cc03d592d79dc5ed3891e2d93");
    expect(source).toContain("4d7805185e905b7f19e48a7197e6ba7869fd634b");
    expect(source).toContain("`offline_voice_order_readback` v2");
    expect(source).toContain("ops.phase1_owned_orders");
    expect(source).toContain("ops.phase1_dispatch_jobs");
    expect(source).toContain("ops.phase1_dispatch_assignments");
    expect(source).toContain("ops.phase1_driver_tasks");
    expect(source).toContain("ops.phase1_dispatch_trace_logs");
    expect(source).toContain("dispatchTraces");
    expect(source).toContain("assignmentVersion");
    expect(source).toContain("voice.confirmation");
    expect(source).toContain("voice.command_receipt");
    expect(source).toContain("voice.booking_audit_intent");
    expect(source).toContain("voice.passenger_proof");
    expect(source).toContain("target_resource_ref");
    expect(source).toContain("record.commandId");
    expect(source).toContain("record.bookingActor.voiceSessionId");
    expect(source).toContain("voice.work_item");
    expect(source).toContain(
      "Prior Persistence Gaps — Verified Resolution (v2 Contract)",
    );
    expect(source).toContain("dispatchResults");
    expect(source).toContain("dispatchJobs[].resourceScopeId");
    expect(source).toContain("DEV-FIX-42B616105B5429B3");
    expect(source).toContain("REPEATABLE READ READ ONLY");
    expect(source).toContain("sandbox_dispatch_isolation_evidence");
    expect(source).not.toContain("DISPATCH_RESULT_MISSING_FIELDS");
    expect(source).not.toContain("ops.phase1_dispatch_results");
    expect(source).not.toContain("--schema-version");
  });

  it("rejects every manual override flag, version switch flag, and signing/database CLI flag with exit 1", async () => {
    const fx = createExportFixture();
    const forbiddenFlags = [
      ["--candidate-sha", "c".repeat(40)],
      ["--authorization-sha256", "d".repeat(64)],
      ["--run", "override"],
      ["--load-multiplier", "2"],
      ["--report-sha256", "e".repeat(64)],
      ["--source-registry-sha256", "f".repeat(64)],
      ["--isolation-manifest-sha256", "1".repeat(64)],
      ["--schema-version", "1"],
      ["--format", "v1"],
      ["--database-url", "postgresql://secret:pw@localhost:5432/db"],
      ["--sign", "true"],
      ["--private-key", "/tmp/key.pem"],
    ];

    for (const [flag, val] of forbiddenFlags) {
      const res = await fx.runCli([...fx.baseArgs, flag!, val!]);
      expect(res.code).toBe(1);
      expect(res.json.error).toBe("invalid_input");
      expect(res.json.signed).toBe(false);
      expect(res.json.generates_isolation_manifest).toBe(false);
      expect(res.json.valid_as_sandbox_dispatch_isolation_evidence).toBe(false);
      expect(res.stdout).not.toContain("secret:pw");
      expect(res.stderr).toBe("");
      expect(existsSync(fx.outputPath)).toBe(false);
    }
  });

  it("rejects duplicate flags, missing required flags, and invalid readback-id", async () => {
    const fx = createExportFixture();

    const dup = await fx.runCli([...fx.baseArgs, "--window-start", at(-400)]);
    expect(dup.code).toBe(1);
    expect(dup.json.error).toBe("invalid_input");

    const missing = await fx.runCli(
      fx.baseArgs.slice(0, fx.baseArgs.length - 2),
    );
    expect(missing.code).toBe(1);
    expect(missing.json.error).toBe("invalid_input");

    const badId = await fx.runCli([
      ...fx.baseArgs,
      "--readback-id",
      "bad id with spaces!",
    ]);
    expect(badId.code).toBe(1);
    expect(badId.json.error).toBe("invalid_input");
  });

  it("rejects forged signatures, duplicate JSON keys, and reused isolation manifest keys", async () => {
    const fx = createExportFixture();

    // Forged manifest signature
    const wrongSignerManifest = fx.write(
      "bad-manifest.json",
      envelope(fx.manifest, fx.signers.executor.privateKey),
    );
    const forgedRes = await fx.runCli(
      fx.baseArgs.map((arg, i) =>
        fx.baseArgs[i - 1] === "--isolation-manifest"
          ? wrongSignerManifest
          : arg,
      ),
    );
    expect(forgedRes.code).toBe(1);
    expect(forgedRes.json.error).toBe("invalid_manifest_signature");

    // Duplicate JSON key inside signed payload
    const rawWithDup = `{"schema_version":1,"schema_version":1,"evidence_class":"sandbox_dispatch_isolation_manifest"}`;
    const dupKeyManifest = fx.write(
      "dup-key-manifest.json",
      signJson(rawWithDup, fx.signers.isolation.privateKey),
    );
    const dupRes = await fx.runCli(
      fx.baseArgs.map((arg, i) =>
        fx.baseArgs[i - 1] === "--isolation-manifest" ? dupKeyManifest : arg,
      ),
    );
    expect(dupRes.code).toBe(1);
    expect(dupRes.json.error).toBe("duplicate_json_key");

    // Isolation key colliding with another UNATTENDED_VOICE_*_PUBLIC_KEY env var
    const dupKeyEnvRes = await fx.runCli(fx.baseArgs, {
      UNATTENDED_VOICE_ORDER_READBACK_PUBLIC_KEY: pem(
        fx.signers.isolation.publicKey,
      ),
    });
    expect(dupKeyEnvRes.code).toBe(1);
    expect(dupKeyEnvRes.json.error).toBe("duplicate_source_key");

    // Missing trust root public key
    const missingKeyRes = await fx.runCli(fx.baseArgs, {
      UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY: "",
    });
    expect(missingKeyRes.code).toBe(1);
    expect(missingKeyRes.json.error).toBe("missing_key");
  });

  it("rejects cross-artifact binding mismatches and post-start manifest issuance", async () => {
    const fx = createExportFixture();

    // Candidate SHA mismatch in manifest
    const wrongCandidateManifest = fx.write(
      "wrong-candidate-manifest.json",
      envelope(
        { ...fx.manifest, candidate_sha: "c".repeat(40) },
        fx.signers.isolation.privateKey,
      ),
    );
    const candRes = await fx.runCli(
      fx.baseArgs.map((arg, i) =>
        fx.baseArgs[i - 1] === "--isolation-manifest"
          ? wrongCandidateManifest
          : arg,
      ),
    );
    expect(candRes.code).toBe(1);
    expect(candRes.json.error).toBe("binding_mismatch");

    // Load multiplier mismatch in manifest
    const wrongLoadManifest = fx.write(
      "wrong-load-manifest.json",
      envelope(
        { ...fx.manifest, load_multiplier: 1.5 },
        fx.signers.isolation.privateKey,
      ),
    );
    const loadRes = await fx.runCli(
      fx.baseArgs.map((arg, i) =>
        fx.baseArgs[i - 1] === "--isolation-manifest" ? wrongLoadManifest : arg,
      ),
    );
    expect(loadRes.code).toBe(1);
    expect(loadRes.json.error).toBe("binding_mismatch");

    // Manifest issued at/after run started_at
    const lateManifest = fx.write(
      "late-manifest.json",
      envelope(
        { ...fx.manifest, issued_at: at(0) },
        fx.signers.isolation.privateKey,
      ),
    );
    const lateRes = await fx.runCli(
      fx.baseArgs.map((arg, i) =>
        fx.baseArgs[i - 1] === "--isolation-manifest" ? lateManifest : arg,
      ),
    );
    expect(lateRes.code).toBe(1);
    expect(lateRes.json.error).toBe("manifest_issued_after_run_start");

    // Tampered measurement_sha256 in registry
    const badMeasurementRegistry = fx.write(
      "bad-measurement-registry.json",
      envelope(
        {
          ...fx.registry,
          batches: fx.registry.batches.map((b, i) =>
            i === 0 ? { ...b, measurement_sha256: "9".repeat(64) } : b,
          ),
        },
        fx.signers.trust.privateKey,
      ),
    );
    const measRes = await fx.runCli(
      fx.baseArgs.map((arg, i) =>
        fx.baseArgs[i - 1] === "--source-trust-registry"
          ? badMeasurementRegistry
          : arg,
      ),
    );
    expect(measRes.code).toBe(1);
    expect(measRes.json.error).toBe("binding_mismatch");
  });

  it("rejects invalid window bounds and non-canonical timestamps", async () => {
    const fx = createExportFixture();

    const cases: Array<[string, string, string]> = [
      // windowStart after runStartedAt
      [at(100), at(durationMs + 1000), "invalid_readback_window"],
      // windowEnd before runFinishedAt
      [at(-500), at(durationMs - 100), "invalid_readback_window"],
      // windowStart >= windowEnd
      [at(durationMs + 1000), at(-500), "invalid_readback_window"],
      // windowEnd in the future
      [
        at(-500),
        new Date(Date.now() + 60_000).toISOString(),
        "invalid_readback_window",
      ],
      // non-canonical timestamp (missing .000)
      [
        at(-500).replace(/\.\d{3}Z$/, "Z"),
        at(durationMs + 1000),
        "invalid_timestamp",
      ],
    ];

    for (const [start, end, expectedError] of cases) {
      const args = fx.baseArgs.map((arg, i) => {
        if (fx.baseArgs[i - 1] === "--window-start") return start;
        if (fx.baseArgs[i - 1] === "--window-end") return end;
        return arg;
      });
      const res = await fx.runCli(args);
      expect(res.code).toBe(1);
      expect(res.json.error).toBe(expectedError);
    }
  });

  it("fails closed when database env var is missing or unreachable without leaking the connection string", async () => {
    const fx = createExportFixture();

    const missingDb = await fx.runCli(fx.baseArgs, {
      UNATTENDED_VOICE_READBACK_DATABASE_URL: "",
    });
    expect(missingDb.code).toBe(1);
    expect(missingDb.json.error).toBe("missing_database_url");
    expect(missingDb.stderr).toBe("");

    const secretUrl =
      "postgresql://ultra_secret_user:top_secret_pw_12345@127.0.0.1:1/nonexistent_db";
    const unreachableDb = await fx.runCli(fx.baseArgs, {
      UNATTENDED_VOICE_READBACK_DATABASE_URL: secretUrl,
    });
    expect(unreachableDb.code).toBe(1);
    expect(unreachableDb.json.error).toBe("database_connection_failed");
    expect(unreachableDb.stdout).not.toContain("ultra_secret_user");
    expect(unreachableDb.stdout).not.toContain("top_secret_pw_12345");
    expect(unreachableDb.stdout).not.toContain("nonexistent_db");
    expect(unreachableDb.stderr).not.toContain("top_secret_pw_12345");
    expect(existsSync(fx.outputPath)).toBe(false);
  });
});
