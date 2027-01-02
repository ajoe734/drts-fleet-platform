/**
 * UV-EXEC-028-DEV-9 (development_for: UV-EXEC-028):
 * Real PostgreSQL integration tests for
 * `operations/verification/unattended-voice-order-readback-export.mjs`.
 *
 * Filename matches `.github/workflows/ci-integ.yml`'s
 * `tests/integration/voice-customer-service/*r03-*.integration.test.ts`
 * no-skip PostgreSQL gate.
 *
 * Applies official repository migrations in a dedicated isolated temporary
 * database per run (never connects to shared dev or production DBs, never
 * creates custom/fabricated schemas). Requires `UV_BOOKING_TEST_DATABASE_URL`.
 *
 * Cases covered (offline_voice_order_readback schema_version 2):
 *   1. Positive end-to-end: booked dispatched (2 rounds: round 1 rejected,
 *      round 2 assigned) + booked no_supply + non-booked handoff_human;
 *      excludes out-of-window orders, unrelated-scope orders, and non-`dispatch.*`
 *      trace logs; unsigned output mode 0600, de-identified stdout; after
 *      ephemeral signing, reconciler exits 0 (`consistent`, `passed`,
 *      `dispatched: 1, no_supply: 1, unknown: 0, inconsistent: 0`).
 *   2. Negative 1 (missing dispatch trace): booked dispatched call missing
 *      `dispatch.assigned` trace; exporter exports faithfully without
 *      fabricating traces; reconciler fails (`inconsistent`).
 *   3. Negative 2 (round gap): booked dispatched call with only `round: 2`
 *      (missing round 1); exporter preserves `round: 2` without renumbering;
 *      reconciler fails (`inconsistent`).
 *   4. Negative 3 (unapproved driver & vehicle): exported faithfully (with
 *      V0090/V0091 reservations and `dispatch.assigned` trace); reconciler
 *      fails with isolation violations.
 *   5. Negative 4 (out-of-scope order & unattributed order with callId=null):
 *      both faithfully included in `scope_orders`; reconciler fails with
 *      `scope_isolation_violations` / `unattributed_orders`.
 *   6. Negative 5 (duplicate orders for the same call, post-V0147): neither
 *      deduplicated in `scope_orders` nor `call.orderIds`; reconciler fails.
 *   7. Negative 6 (missing dispatch records for a booked call): empty arrays
 *      exported without defaults; reconciler fails (`dispatch_outcomes.unknown`).
 *   8. Negative 7 (missing required persisted field fail-closed): order row
 *      missing `resourceScopeId` exits 1 with `missing_persisted_fields` and
 *      does not create the output file.
 *   9. Negative 8 (concurrent write during export): `REPEATABLE READ READ ONLY`
 *      snapshot excludes post-snapshot committed order and trace rows, and
 *      rejects writes inside the exporter transaction with SQLSTATE 25006.
 *  10. Negative 9 (Finding #1 — in-window order missing `resourceScopeId`,
 *      unlinked to registered calls): fails closed with exit 1 listing
 *      `scope_orders[].resourceScopeId` without creating an output file.
 *  11. Negative 10 (Finding #2 — second registered call linked to first call's
 *      order via `voice.call_resource_link`): exports faithfully with both
 *      calls retaining the shared orderId in `orderIds`; reconciler fails with
 *      `shared_order_across_calls: 1`.
 *  12. Negative 11 (Finding #3 — surrounding whitespace, empty strings, and
 *      non-strings): exports raw persisted values verbatim without trimming or
 *      coercing to `null`; reconciler fails on every case.
 *  13. Negative 12 (Finding #4 — DB connection terminated mid-query): still emits
 *      de-identified JSON summary on stdout, keeps stderr empty, leaks no URL,
 *      creates no output file, and exits 1 with `database_query_failed`.
 *  14. Negative 13 (Finding #6 — in-scope order from unregistered voice call):
 *      resolves `voiceSessionId` via `voice.intent` and `voice.session` by
 *      `call_id`; reconciler fails with `unattributed_orders: 2`.
 *  15. Link matrix (Round 3 Finding A — table-driven single-link & P10 cases):
 *      for every included order-to-call link (`o.voice_intent_id`,
 *      `o.customer_confirmation_id` [P8], `o.record.voiceSessionId`,
 *      `o.record.bookingActor.voiceSessionId`, `o.record.commandId`,
 *      `voice.command_receipt.order_id`, `voice.intent.bound_order_id`,
 *      `voice.intent.target_resource_ref`, `voice.call_resource_link`,
 *      `crm.phase1_call_sessions.linked_order_id`,
 *      `voice.booking_audit_intent.order_id`, and P10), an unapproved-scope
 *      order with `callId = null` and ONLY that link is exported in
 *      `scope_orders` and rejected by the existing reconciler.
 *  16. Controls (Round 3 Finding A):
 *      - Multi-link deduplication: one order linked by ALL included links
 *        appears only once in `scope_orders` and `call.orderIds`.
 *      - Unrelated out-of-scope orders, malformed/empty JSON link fields, and
 *        non-order `target_resource_ref` values are excluded without error.
 */
import { execFile } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

const requireFromApi = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = requireFromApi("pg") as typeof import("pg");

const root = resolve(__dirname, "../../..");
const exporterCli = join(
  root,
  "operations/verification/unattended-voice-order-readback-export.mjs",
);
const reconcilerCli = join(
  root,
  "operations/verification/unattended-voice-order-reconciliation.mjs",
);

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;

const migration = (name: string) =>
  readFileSync(join(root, "infra/migrations", name), "utf8");

// Same official migration baseline as r03-confirm-tx-dispatch.integration.test.ts
// plus V0147 (multi-order per call, proposal/confirmation extensions, call_resource_link).
const VOICE_MIGRATIONS = [
  "V0014__feature_flags.sql",
  "V0031__feature_flags_tenant_override_constraint_fix.sql",
  "V0086__voice_persistence_domain_schema.sql",
  "V0087__dispatch_resource_reservations.sql",
  "V0088__voice_runtime_identity_linkage.sql",
  "V0089__owned_order_aggregate_version.sql",
  "V0090__dispatch_assignment_reservation_fence.sql",
  "V0091__dispatch_reservation_commit_invariant.sql",
  "V0092__voice_booking_command_proof.sql",
  "V0093__voice_retention_and_legal_hold.sql",
  "V0106__voice_dialogue_snapshot.sql",
  "V0120__voice_callback_attempt_details.sql",
  "V0121__voice_callback_create_receipt.sql",
  "V0122__voice_contact_role_revision.sql",
  "V0125__voice_recording_continuation_event.sql",
  "V0146__voice_pbx_admission_stop.sql",
  "V0147__voice_continuous_llm_multi_task.sql",
] as const;

async function applyOfficialMigrations(targetPool: InstanceType<typeof Pool>) {
  await targetPool.query(`CREATE SCHEMA ops; CREATE SCHEMA crm; CREATE SCHEMA admin;
    CREATE FUNCTION admin.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;`);
  await targetPool.query(migration("V0011__phase1_runtime_snapshots.sql"));
  const v0034 = migration(
    "V0034__phase1_delta_supply_eligibility_mobile_reporting.sql",
  );
  const v0034Start = v0034.indexOf("ALTER TABLE ops.phase1_owned_orders");
  const v0034End = v0034.indexOf("-- §4.8 Eligibility Decisions");
  await targetPool.query(v0034.slice(v0034Start, v0034End));

  const v0056 = migration("V0056__multi_taxi_runtime_compliance_closure.sql");
  await targetPool.query(
    v0056.slice(
      v0056.indexOf("ALTER TABLE ops.phase1_owned_orders"),
      v0056.indexOf("CREATE INDEX"),
    ),
  );
  await targetPool.query(
    v0056.slice(
      v0056.indexOf(
        "CREATE TABLE IF NOT EXISTS ops.passenger_dispatch_disclosure_snapshots",
      ),
      v0056.indexOf(
        "CREATE TABLE IF NOT EXISTS ops.passenger_ride_access_tokens",
      ),
    ),
  );
  for (const name of VOICE_MIGRATIONS) {
    await targetPool.query(migration(name));
  }
}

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

const holdoutRaw = readFileSync(
  join(root, "tests/fixtures/unattended-voice/holdout.json"),
);
interface HoldoutScenario {
  id: string;
  ground_truth: {
    pickup: { address: string; landmark: string; lat: number; lng: number };
    dropoff: { address: string; landmark: string; lat: number; lng: number };
    passenger_count: number;
    expected_outcome: string;
  };
}
const holdoutScenarios = JSON.parse(holdoutRaw.toString("utf8"))
  .scenarios as HoldoutScenario[];
const modelsRaw = readFileSync(
  join(root, "tests/fixtures/unattended-voice/models-profiles.json"),
);

const SCOPE_ALLOWED = "scope-sandbox-a";
const SCOPE_OTHER = "scope-other-unrelated";
const SCOPE_UNAPPROVED = "scope-prod-forbidden";
const DRIVER_APPROVED = "drv-sandbox-01";
const DRIVER_APPROVED_2 = "drv-sandbox-02";
const DRIVER_UNAPPROVED = "drv-prod-99";
const VEHICLE_APPROVED = "veh-sandbox-01";
const VEHICLE_APPROVED_2 = "veh-sandbox-02";
const VEHICLE_UNAPPROVED = "veh-prod-99";
const BRAND_ID = "brand-sandbox";

const durationMs = 40_000;
const origin = Date.now() - durationMs - 120_000;
const at = (ms: number) => new Date(origin + ms).toISOString();

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface ScenarioFixture {
  scratch: string;
  signers: Record<string, ReturnType<typeof pair>>;
  env: NodeJS.ProcessEnv;
  registryPath: string;
  reportPath: string;
  manifestPath: string;
  outputPath: string;
  windowStart: string;
  windowEnd: string;
  calls: Array<{ call_id: string; scenario_id: string; outcome: string }>;
  reconcileBaseArgs: string[];
  exportArgs: string[];
  runExporter: (dbUrl: string) => Promise<{
    code: number;
    stdout: string;
    stderr: string;
    json: Record<string, unknown>;
  }>;
  signAndReconcile: (readbackPath: string) => Promise<{
    code: number;
    stdout: string;
    stderr: string;
    json: Record<string, unknown>;
  }>;
}

function createScenarioFixture(
  outcomes: Record<string, string> = {},
): ScenarioFixture {
  const scratch = mkdtempSync(join(tmpdir(), "uv-r03-export-"));
  tempDirs.push(scratch);

  const write = (name: string, value: unknown) => {
    const file = join(scratch, name);
    writeFileSync(file, JSON.stringify(value));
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
    run_id: "888001",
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
  const audio = Object.fromEntries(scenarioIds.map((id) => [id, sha(id)]));
  const runtimeProfileSha = sha("twm_llm_twm");
  const approval = {
    ...base,
    evidence_class: "hosted_pstn_authorization",
    authorization_ref: "AUTH-UV-LIVE-R03-EXPORT-FIXTURE",
    approved_at: at(-2000),
    expires_at: at(durationMs + 20_000),
    currency: "TWD",
    profiles: [
      {
        id: "twm_llm_twm",
        topology: "gateway_sip",
        runtime_profile_sha256: runtimeProfileSha,
      },
    ],
    scenario_audio_sha256: audio,
    carrier_approval_digest: sha("carrier-approval"),
    provider_approval_digest: sha("provider-approval"),
    billing_approval_digest: sha("billing-approval"),
    privacy_approval_digest: sha("privacy-approval"),
  };
  const authorization_sha256 = sha(JSON.stringify(approval));

  const calls = scenarioIds.map((scenario_id, i) => ({
    call_id: `call-r03-${i}`,
    scenario_id,
    input_audio_sha256: audio[scenario_id]!,
  }));
  const drill = { succeeded: true, elapsed_ms: 100 };
  const measurements = {
    cases: calls.map(({ scenario_id, input_audio_sha256 }) => ({
      scenario_id,
      input_audio_sha256,
      outcome: outcomes[scenario_id] ?? "handoff_human",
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
    candidate_id: "twm_llm_twm",
    runtime_profile_sha256: runtimeProfileSha,
    measurement_sha256: sha(JSON.stringify(measurements)),
  };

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
    batches: [{ ...binding, batch_id: "batch-r03-0", calls }],
  };

  const billing: Record<string, unknown> = { currency: approval.currency };
  const recordArgs = (["carrier", "provider"] as const).flatMap((role) => {
    const { identity, source: sourceName } = registry.sources[role];
    const receipt = {
      schema_version: 1,
      ...binding,
      source: sourceName,
      identity,
      batch_id: "batch-r03-0",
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
    return [
      `--${role}-records`,
      write(`${role}.json`, {
        schema_version: 1,
        receipts: [envelope(receipt, signers[role].privateKey)],
      }),
    ];
  });

  const report = {
    ...base,
    evidence_class: "live_pstn",
    authorization_sha256,
    started_at: at(0),
    finished_at: at(durationMs),
    profiles: [
      {
        candidate_id: binding.candidate_id,
        runtime_profile_sha256: binding.runtime_profile_sha256,
        ...measurements,
        billing,
      },
    ],
  };

  const manifest = {
    schema_version: 1,
    evidence_class: "sandbox_dispatch_isolation_manifest",
    manifest_id: "manifest-r03-001",
    candidate_sha: base.candidate_sha,
    authorization_sha256,
    run,
    load_multiplier: base.load_multiplier,
    issued_at: at(-1000),
    allowed_resource_scope_ids: [SCOPE_ALLOWED],
    allowed_driver_ids: [DRIVER_APPROVED, DRIVER_APPROVED_2],
    allowed_vehicle_ids: [VEHICLE_APPROVED, VEHICLE_APPROVED_2],
  };

  const hostedAuthPath = write(
    "auth.json",
    envelope(approval, signers.authority.privateKey),
  );
  const reportPath = write(
    "report.json",
    envelope(report, signers.executor.privateKey),
  );
  const registryPath = write(
    "registry.json",
    envelope(registry, signers.trust.privateKey),
  );
  const manifestPath = write(
    "manifest.json",
    envelope(manifest, signers.isolation.privateKey),
  );
  const outputPath = join(scratch, "unsigned-readback.json");
  const windowStart = at(-500);
  const windowEnd = at(durationMs + 1000);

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

  const exportArgs = [
    "--source-trust-registry",
    registryPath,
    "--hosted-evidence",
    reportPath,
    "--isolation-manifest",
    manifestPath,
    "--window-start",
    windowStart,
    "--window-end",
    windowEnd,
    "--output",
    outputPath,
  ];

  const reconcileBaseArgs = [
    "--expected-sha",
    base.candidate_sha,
    "--authorization-ref",
    approval.authorization_ref,
    "--load-multiplier",
    String(base.load_multiplier),
    "--hosted-authorization",
    hostedAuthPath,
    "--hosted-evidence",
    reportPath,
    ...recordArgs,
    "--isolation-manifest",
    manifestPath,
  ];

  const execJson = (
    script: string,
    args: string[],
    execEnv: NodeJS.ProcessEnv,
  ) =>
    new Promise<{
      code: number;
      stdout: string;
      stderr: string;
      json: Record<string, unknown>;
    }>((res) => {
      execFile(
        process.execPath,
        [script, ...args],
        { env: execEnv, timeout: 20_000 },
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
    env,
    registryPath,
    reportPath,
    manifestPath,
    outputPath,
    windowStart,
    windowEnd,
    calls: calls.map((c) => ({
      call_id: c.call_id,
      scenario_id: c.scenario_id,
      outcome: outcomes[c.scenario_id] ?? "handoff_human",
    })),
    reconcileBaseArgs,
    exportArgs,
    runExporter: (dbUrl: string) =>
      execJson(exporterCli, exportArgs, {
        ...env,
        UNATTENDED_VOICE_READBACK_DATABASE_URL: dbUrl,
      }),
    signAndReconcile: (readbackPath: string) => {
      const unsignedRaw = readFileSync(readbackPath, "utf8");
      const signedPath = write(
        `signed-${randomUUID()}.json`,
        signJson(unsignedRaw, signers.readback.privateKey),
      );
      return execJson(
        reconcilerCli,
        [...reconcileBaseArgs, "--order-readback", signedPath],
        env,
      );
    },
  };
}

describe.skipIf(!connectionString)(
  "UV-EXEC-028-DEV-9 r03 real PostgreSQL order readback exporter",
  { timeout: 60_000 },
  () => {
    const adminPool = new Pool({ connectionString });
    adminPool.on("error", () => {});
    adminPool.on("connect", (client) => {
      client.on("error", () => {});
    });
    let dbName: string;
    let testDbUrl: string;
    let pool: InstanceType<typeof Pool>;
    let created = false;
    let lineBindingId: string;
    let routeProfileId: string;
    let resourceScopeUuid: string;

    afterAll(async () => {
      await adminPool.end();
    });

    beforeEach(async () => {
      dbName = `uv_r03_readback_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      created = false;
      await adminPool.query(`CREATE DATABASE "${dbName}"`);
      created = true;

      const parsed = new URL(connectionString!);
      parsed.pathname = `/${dbName}`;
      testDbUrl = parsed.toString();
      pool = new Pool({ connectionString: testDbUrl });
      pool.on("error", () => {});
      pool.on("connect", (client) => {
        client.on("error", () => {});
      });
      await applyOfficialMigrations(pool);

      routeProfileId = randomUUID();
      await pool.query(
        `INSERT INTO voice.route_profile (profile_id, version, models, languages)
         VALUES ($1, 1, '{}'::jsonb, '["zh-TW"]'::jsonb)`,
        [routeProfileId],
      );
      const lb = await pool.query<{ line_binding_id: string }>(
        `INSERT INTO voice.line_binding (provider_account_id, dnis, brand_id, operating_profile_id)
         VALUES ('prov-r03', '+886200000001', $1, 'ordinary_taxi')
         RETURNING line_binding_id`,
        [BRAND_ID],
      );
      lineBindingId = lb.rows[0]!.line_binding_id;

      const sc = await pool.query<{ scope_id: string }>(
        `INSERT INTO voice.resource_scope (brand_id, operating_unit_id, granted_by)
         VALUES ($1, 'unit-sandbox', 'test-suite')
         RETURNING scope_id`,
        [BRAND_ID],
      );
      resourceScopeUuid = sc.rows[0]!.scope_id;
    }, 60_000);

    afterEach(async () => {
      if (pool) {
        await pool.end();
      }
      if (created) {
        let lastError: unknown = null;
        for (let attempt = 0; attempt < 20; attempt++) {
          try {
            await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
            lastError = null;
            break;
          } catch (err) {
            lastError = err;
            if ((err as { code?: string })?.code !== "55006") {
              throw err;
            }
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        if (lastError) {
          throw lastError;
        }
        created = false;
      }
    });

    async function seedVoiceSession(callId: string) {
      const voiceSessionId = randomUUID();
      await pool.query(
        `INSERT INTO crm.phase1_call_sessions (call_id, status, started_at, updated_at, record)
         VALUES ($1, 'closed', $2, $3, $4::jsonb)`,
        [
          callId,
          at(0),
          at(1000),
          JSON.stringify({ sourceChannel: "voice_agent" }),
        ],
      );
      await pool.query(
        `INSERT INTO voice.session (
           voice_session_id, call_id, provider_account_id, provider_call_id,
           resource_scope_id, line_binding_id, route_profile_id, route_profile_version
         ) VALUES ($1, $2, 'prov-r03', $3, $4, $5, $6, 1)`,
        [
          voiceSessionId,
          callId,
          `prov-call-${callId}`,
          resourceScopeUuid,
          lineBindingId,
          routeProfileId,
        ],
      );
      return voiceSessionId;
    }

    async function seedOrder(params: {
      orderId: string;
      callId: string | null;
      voiceSessionId: string | null;
      voiceIntentId: string | null;
      customerConfirmationId: string | null;
      bookingActor?: Record<string, unknown> | string | null;
      commandId?: string | null;
      resourceScopeId: string;
      status: string;
      createdAt: string;
      pickupAddress?: string;
      dropoffAddress?: string;
      scenario?: HoldoutScenario;
    }) {
      const gt =
        params.scenario?.ground_truth ?? holdoutScenarios[0]!.ground_truth;
      const record: Record<string, unknown> = {
        orderId: params.orderId,
        orderNo: `VOICE-${params.orderId}`,
        status: params.status,
        resourceScopeId: params.resourceScopeId,
        aggregateVersion: 1,
        pickup: {
          address: params.pickupAddress ?? gt.pickup.address,
          addressName: gt.pickup.landmark,
          lat: gt.pickup.lat,
          lng: gt.pickup.lng,
        },
        dropoff: {
          address: params.dropoffAddress ?? gt.dropoff.address,
          addressName: gt.dropoff.landmark,
          lat: gt.dropoff.lat,
          lng: gt.dropoff.lng,
        },
        bookingRequirements: {
          passengerCount: gt.passenger_count,
        },
        bookingQualification: {
          resourceScopeId: params.resourceScopeId,
        },
      };
      if (params.callId !== null) record.callId = params.callId;
      if (params.voiceSessionId !== null)
        record.voiceSessionId = params.voiceSessionId;
      if (params.voiceIntentId !== null)
        record.voiceIntentId = params.voiceIntentId;
      if (params.customerConfirmationId !== null)
        record.customerConfirmationId = params.customerConfirmationId;
      if (params.bookingActor !== undefined)
        record.bookingActor = params.bookingActor;
      if (params.commandId !== undefined && params.commandId !== null)
        record.commandId = params.commandId;

      await pool.query(
        `INSERT INTO ops.phase1_owned_orders (
           order_id, order_no, status, order_source, service_bucket,
           dispatch_semantics, created_at, updated_at, record
         ) VALUES ($1, $2, $3, 'phone', 'standard_taxi', 'realtime', $4, $4, $5::jsonb)`,
        [
          params.orderId,
          `VOICE-${params.orderId}`,
          params.status,
          params.createdAt,
          JSON.stringify(record),
        ],
      );
    }

    async function seedBookedVoiceChain(params: {
      callId: string;
      voiceSessionId: string;
      orderId: string;
      resourceScopeId: string;
      workStatus: "pending" | "completed";
      orderStatus: string;
      scenario: HoldoutScenario;
    }) {
      const intentId = randomUUID();
      const confirmationId = randomUUID();
      const commandId = randomUUID();
      const workId = randomUUID();
      const payloadHash = sha(commandId);

      await pool.query(
        `INSERT INTO voice.intent (intent_id, voice_session_id, action, current_draft_version, status)
         VALUES ($1, $2, 'create_owned_order', 1, 'committed')`,
        [intentId, params.voiceSessionId],
      );
      await pool.query(
        `INSERT INTO voice.draft_revision (intent_id, draft_version, slots, snapshot_hash)
         VALUES ($1, 1, '{}'::jsonb, $2)`,
        [intentId, payloadHash],
      );
      await pool.query(
        `INSERT INTO voice.confirmation (
           confirmation_id, voice_session_id, intent_id, draft_version, action,
           confirmation_method, snapshot_hash, readback_playback_id, input_epoch,
           media_epoch, control_sequence, lease_epoch, evidence, state,
           consumed_command_id, confirmed_at, expires_at, confirmation_purpose, decision
         ) VALUES (
           $1, $2, $3, 1, 'create_booking',
           'speech_llm', $4, $5, 1,
           0, 1, 1, '{}'::jsonb, 'consumed',
           $6, $7, $8, 'create_booking', 'confirm'
         )`,
        [
          confirmationId,
          params.voiceSessionId,
          intentId,
          payloadHash,
          randomUUID(),
          commandId,
          at(500),
          at(durationMs + 5000),
        ],
      );
      await seedOrder({
        orderId: params.orderId,
        callId: params.callId,
        voiceSessionId: params.voiceSessionId,
        voiceIntentId: intentId,
        customerConfirmationId: confirmationId,
        resourceScopeId: params.resourceScopeId,
        status: params.orderStatus,
        createdAt: at(1000),
        scenario: params.scenario,
      });
      await pool.query(
        `UPDATE voice.intent SET bound_order_id = $2 WHERE intent_id = $1`,
        [intentId, params.orderId],
      );
      await pool.query(
        `INSERT INTO voice.command_receipt (
           command_id, intent_id, brand_id, call_id, action, payload_hash,
           status, order_id, result_version, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, 'create_owned_order', $5, 'succeeded', $6, 1, $7, $7)`,
        [
          commandId,
          intentId,
          BRAND_ID,
          params.callId,
          payloadHash,
          params.orderId,
          at(1100),
        ],
      );
      await pool.query(
        `INSERT INTO voice.work_item (
           work_id, command_id, voice_session_id, work_type, dedupe_key, payload_ref, status
         ) VALUES ($1, $2, $3, 'request_dispatch', $4, $5, $6)`,
        [
          workId,
          commandId,
          params.voiceSessionId,
          `${commandId}:request_dispatch`,
          commandId,
          params.workStatus,
        ],
      );
      return { intentId, confirmationId, commandId, workId };
    }

    async function seedDispatchJob(params: {
      dispatchJobId: string;
      orderId: string;
      status: string;
      createdAt: string;
    }) {
      // Production-shape DispatchJobRecord has NO resourceScopeId field.
      await pool.query(
        `INSERT INTO ops.phase1_dispatch_jobs (dispatch_job_id, order_id, status, created_at, updated_at, record)
         VALUES ($1, $2, $3, $4, $4, $5::jsonb)`,
        [
          params.dispatchJobId,
          params.orderId,
          params.status,
          params.createdAt,
          JSON.stringify({
            dispatchJobId: params.dispatchJobId,
            orderId: params.orderId,
            status: params.status,
            mode: "auto",
            latestEtaMinutes: params.status === "assigned" ? 5 : null,
            createdAt: params.createdAt,
            updatedAt: params.createdAt,
          }),
        ],
      );
    }

    async function seedAssignmentAndTask(params: {
      assignmentId: string;
      dispatchJobId: string;
      orderId: string;
      taskId: string;
      resourceScopeId: string;
      driverId: string;
      vehicleId: string;
      assignmentStatus: string;
      taskStatus: string;
      assignmentVersion?: number | null;
      createdAt: string;
    }) {
      const reserve =
        params.assignmentStatus === "assigned" ||
        params.assignmentStatus === "accepted";
      const assignmentRecord: Record<string, unknown> = {
        assignmentId: params.assignmentId,
        dispatchJobId: params.dispatchJobId,
        orderId: params.orderId,
        taskId: params.taskId,
        driverId: params.driverId,
        vehicleId: params.vehicleId,
        status: params.assignmentStatus,
        bookingQualification: { resourceScopeId: params.resourceScopeId },
      };
      if (
        params.assignmentVersion !== undefined &&
        params.assignmentVersion !== null
      ) {
        assignmentRecord.assignmentVersion = params.assignmentVersion;
      }

      const tx = await pool.connect();
      try {
        await tx.query("BEGIN");
        await tx.query(
          `INSERT INTO ops.phase1_dispatch_assignments (assignment_id, dispatch_job_id, order_id, task_id, status, created_at, updated_at, record)
           VALUES ($1, $2, $3, $4, $5, $6, $6, $7::jsonb)`,
          [
            params.assignmentId,
            params.dispatchJobId,
            params.orderId,
            params.taskId,
            params.assignmentStatus,
            params.createdAt,
            JSON.stringify(assignmentRecord),
          ],
        );
        if (reserve) {
          const groupId = randomUUID();
          await tx.query(
            `INSERT INTO ops.dispatch_resource_reservations (resource_type, resource_id, order_id, assignment_id, reservation_group_id, status)
             VALUES ('driver', $1, $2, $3, $4, 'held'), ('vehicle', $5, $2, $3, $4, 'held')`,
            [
              params.driverId,
              params.orderId,
              params.assignmentId,
              groupId,
              params.vehicleId,
            ],
          );
        }
        await tx.query(
          `INSERT INTO ops.phase1_driver_tasks (task_id, order_id, dispatch_job_id, assignment_id, status, created_at, updated_at, record)
           VALUES ($1, $2, $3, $4, $5, $6, $6, $7::jsonb)`,
          [
            params.taskId,
            params.orderId,
            params.dispatchJobId,
            params.assignmentId,
            params.taskStatus,
            params.createdAt,
            JSON.stringify({
              taskId: params.taskId,
              orderId: params.orderId,
              dispatchJobId: params.dispatchJobId,
              assignmentId: params.assignmentId,
              driverId: params.driverId,
              vehicleId: params.vehicleId,
              status: params.taskStatus,
              bookingQualification: { resourceScopeId: params.resourceScopeId },
            }),
          ],
        );
        await tx.query("COMMIT");
      } finally {
        tx.release();
      }
    }

    async function seedTraceLog(params: {
      traceId?: string;
      orderId: string;
      eventType: string;
      createdAt: string;
      details?: Record<string, unknown>;
    }) {
      const traceId = params.traceId ?? randomUUID();
      const record: Record<string, unknown> = {
        traceId,
        orderId: params.orderId,
        eventType: params.eventType,
        message: params.eventType,
        createdAt: params.createdAt,
      };
      if (params.details) {
        record.details = params.details;
      }
      await pool.query(
        `INSERT INTO ops.phase1_dispatch_trace_logs (trace_id, order_id, event_type, created_at, record)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          traceId,
          params.orderId,
          params.eventType,
          params.createdAt,
          JSON.stringify(record),
        ],
      );
      return traceId;
    }

    it("positive: exports v2 unsigned readback covering dispatched (2 rounds) and no_supply that passes reconciler after ephemeral signing", async () => {
      const dispatchedScenario = holdoutScenarios[0]!;
      const noSupplyScenario = holdoutScenarios[1]!;
      const fx = createScenarioFixture({
        [dispatchedScenario.id]: "booked",
        [noSupplyScenario.id]: "booked",
      });

      const sessionsByScenario = new Map<
        string,
        { callId: string; sessionId: string }
      >();
      for (const call of fx.calls) {
        const sessionId = await seedVoiceSession(call.call_id);
        sessionsByScenario.set(call.scenario_id, {
          callId: call.call_id,
          sessionId,
        });
      }

      // (1) Booked & dispatched call with 2 offer rounds (round 1 rejected, round 2 active).
      const dCall = sessionsByScenario.get(dispatchedScenario.id)!;
      const dOrderId = "ord-booked-dispatched";
      const dJobId = "job-booked-001";
      await seedBookedVoiceChain({
        callId: dCall.callId,
        voiceSessionId: dCall.sessionId,
        orderId: dOrderId,
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "completed",
        orderStatus: "assigned",
        scenario: dispatchedScenario,
      });
      await seedDispatchJob({
        dispatchJobId: dJobId,
        orderId: dOrderId,
        status: "assigned",
        createdAt: at(1200),
      });
      await seedTraceLog({
        traceId: "trc-non-dispatch-ready",
        orderId: dOrderId,
        eventType: "multi_taxi.order.ready_for_dispatch",
        createdAt: at(1150),
      });
      await seedTraceLog({
        traceId: "trc-d-matching",
        orderId: dOrderId,
        eventType: "dispatch.matching",
        createdAt: at(1200),
        details: { dispatchJobId: dJobId, candidateCount: 2 },
      });
      await seedAssignmentAndTask({
        assignmentId: "asgn-d-r1",
        dispatchJobId: dJobId,
        orderId: dOrderId,
        taskId: "task-d-r1",
        resourceScopeId: SCOPE_ALLOWED,
        driverId: DRIVER_APPROVED_2,
        vehicleId: VEHICLE_APPROVED_2,
        assignmentStatus: "rejected",
        taskStatus: "rejected",
        assignmentVersion: 1,
        createdAt: at(1300),
      });
      await seedTraceLog({
        traceId: "trc-d-assigned-r1",
        orderId: dOrderId,
        eventType: "dispatch.assigned",
        createdAt: at(1300),
        details: {
          dispatchJobId: dJobId,
          assignmentId: "asgn-d-r1",
          taskId: "task-d-r1",
          driverId: DRIVER_APPROVED_2,
          vehicleId: VEHICLE_APPROVED_2,
        },
      });
      await seedAssignmentAndTask({
        assignmentId: "asgn-d-r2",
        dispatchJobId: dJobId,
        orderId: dOrderId,
        taskId: "task-d-r2",
        resourceScopeId: SCOPE_ALLOWED,
        driverId: DRIVER_APPROVED,
        vehicleId: VEHICLE_APPROVED,
        assignmentStatus: "assigned",
        taskStatus: "pending_acceptance",
        assignmentVersion: 2,
        createdAt: at(1400),
      });
      await seedTraceLog({
        traceId: "trc-d-assigned-r2",
        orderId: dOrderId,
        eventType: "dispatch.assigned",
        createdAt: at(1400),
        details: {
          dispatchJobId: dJobId,
          assignmentId: "asgn-d-r2",
          taskId: "task-d-r2",
          driverId: DRIVER_APPROVED,
          vehicleId: VEHICLE_APPROVED,
        },
      });

      // (2) Booked & no_supply call (no assignments or tasks).
      const nsCall = sessionsByScenario.get(noSupplyScenario.id)!;
      const nsOrderId = "ord-booked-nosupply";
      const nsJobId = "job-nosupply-001";
      await seedBookedVoiceChain({
        callId: nsCall.callId,
        voiceSessionId: nsCall.sessionId,
        orderId: nsOrderId,
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "completed",
        orderStatus: "no_supply",
        scenario: noSupplyScenario,
      });
      await seedDispatchJob({
        dispatchJobId: nsJobId,
        orderId: nsOrderId,
        status: "no_supply",
        createdAt: at(1200),
      });
      await seedTraceLog({
        traceId: "trc-ns-matching",
        orderId: nsOrderId,
        eventType: "dispatch.matching",
        createdAt: at(1200),
        details: { dispatchJobId: nsJobId, candidateCount: 0 },
      });
      await seedTraceLog({
        traceId: "trc-ns-escalated",
        orderId: nsOrderId,
        eventType: "dispatch.no_supply_escalated",
        createdAt: at(1300),
        details: {
          dispatchJobId: nsJobId,
          reasonCode: "no_eligible_supply",
          escalationAction: "escalate_to_ops",
          attemptCount: 1,
        },
      });
      await seedTraceLog({
        traceId: "trc-ns-non-dispatch",
        orderId: nsOrderId,
        eventType: "order.exception_hold",
        createdAt: at(1310),
      });

      // Seed out-of-window order in covered scope and an order in another scope; neither should appear.
      await seedOrder({
        orderId: "ord-out-of-window",
        callId: null,
        voiceSessionId: null,
        voiceIntentId: null,
        customerConfirmationId: null,
        resourceScopeId: SCOPE_ALLOWED,
        status: "created",
        createdAt: at(-10_000),
        pickupAddress: "SECRET_OOW_PICKUP_ADDR",
      });
      await seedOrder({
        orderId: "ord-other-scope",
        callId: null,
        voiceSessionId: null,
        voiceIntentId: null,
        customerConfirmationId: null,
        resourceScopeId: SCOPE_OTHER,
        status: "created",
        createdAt: at(1000),
        pickupAddress: "SECRET_OTHER_SCOPE_ADDR",
      });

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.stderr).toBe("");
      expect(exp.json.status).toBe("exported_unsigned");
      expect(exp.json.readback_schema_version).toBe(2);
      expect(exp.json.signed).toBe(false);
      expect(exp.json.generates_isolation_manifest).toBe(false);
      expect(exp.json.valid_as_sandbox_dispatch_isolation_evidence).toBe(false);
      expect(exp.json.output_mode).toBe("0600");
      expect(exp.json.counts).toMatchObject({
        batches: 1,
        calls: fx.calls.length,
        scope_orders: 2,
        dispatch_jobs: 2,
        dispatch_assignments: 2,
        driver_tasks: 2,
        dispatch_traces: 5,
      });
      expect(exp.json.counts).not.toHaveProperty("dispatch_results");

      // stdout must not leak sensitive values or DB URL.
      expect(exp.stdout).not.toContain(dCall.callId);
      expect(exp.stdout).not.toContain(nsCall.callId);
      expect(exp.stdout).not.toContain(
        dispatchedScenario.ground_truth.pickup.address,
      );
      expect(exp.stdout).not.toContain("SECRET_OOW_PICKUP_ADDR");
      expect(exp.stdout).not.toContain("SECRET_OTHER_SCOPE_ADDR");
      expect(exp.stdout).not.toContain(dbName);
      expect(exp.stdout).not.toContain("postgresql://");

      // File mode must be strictly 0600 and content must be unsigned v2.
      const stat = lstatSync(fx.outputPath);
      expect(stat.mode & 0o777).toBe(0o600);
      const readback = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      expect(readback.schema_version).toBe(2);
      expect(readback.evidence_class).toBe("offline_voice_order_readback");
      expect(readback).not.toHaveProperty("signature");
      expect(
        readback.scope_orders.map((o: { orderId: string }) => o.orderId).sort(),
      ).toEqual([dOrderId, nsOrderId]);

      const exportedDispatched = readback.batches[0].calls.find(
        (c: { call_id: string }) => c.call_id === dCall.callId,
      );
      expect(exportedDispatched).not.toHaveProperty("dispatchResults");
      expect(exportedDispatched.dispatchJobs).toEqual([
        {
          dispatchJobId: dJobId,
          orderId: dOrderId,
          status: "assigned",
        },
      ]);
      expect(
        exportedDispatched.dispatchAssignments.map(
          (a: { round: number }) => a.round,
        ),
      ).toEqual([1, 2]);
      expect(
        exportedDispatched.dispatchTraces.map(
          (t: { traceId: string }) => t.traceId,
        ),
      ).toEqual(["trc-d-matching", "trc-d-assigned-r1", "trc-d-assigned-r2"]);

      const exportedNoSupply = readback.batches[0].calls.find(
        (c: { call_id: string }) => c.call_id === nsCall.callId,
      );
      expect(exportedNoSupply.dispatchAssignments).toEqual([]);
      expect(exportedNoSupply.driverTasks).toEqual([]);
      expect(exportedNoSupply.dispatchTraces).toEqual([
        expect.objectContaining({
          traceId: "trc-ns-matching",
          eventType: "dispatch.matching",
          dispatchJobId: nsJobId,
          reasonCode: null,
        }),
        expect.objectContaining({
          traceId: "trc-ns-escalated",
          eventType: "dispatch.no_supply_escalated",
          dispatchJobId: nsJobId,
          reasonCode: "no_eligible_supply",
        }),
      ]);

      // Sign exported unsigned readback with ephemeral test key and reconcile.
      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(0);
      expect(rec.json.status).toBe("consistent");
      expect(rec.json.isolation_status).toBe("passed");
      const profile = (
        rec.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!;
      expect(profile.dispatch_outcomes).toEqual({
        dispatched: 1,
        no_supply: 1,
        unknown: 0,
        inconsistent: 0,
      });
    });

    it("negative 1 (missing dispatch trace): exports without fabricating dispatch.assigned trace and reconciler fails", async () => {
      const targetScenario = holdoutScenarios[0]!;
      const fx = createScenarioFixture({ [targetScenario.id]: "booked" });
      let targetSessionId = "";
      let targetCallId = "";
      for (const call of fx.calls) {
        const sid = await seedVoiceSession(call.call_id);
        if (call.scenario_id === targetScenario.id) {
          targetSessionId = sid;
          targetCallId = call.call_id;
        }
      }

      const orderId = "ord-missing-trace";
      const jobId = "job-missing-trace";
      await seedBookedVoiceChain({
        callId: targetCallId,
        voiceSessionId: targetSessionId,
        orderId,
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "completed",
        orderStatus: "assigned",
        scenario: targetScenario,
      });
      await seedDispatchJob({
        dispatchJobId: jobId,
        orderId,
        status: "assigned",
        createdAt: at(1200),
      });
      await seedAssignmentAndTask({
        assignmentId: "asgn-mt-1",
        dispatchJobId: jobId,
        orderId,
        taskId: "task-mt-1",
        resourceScopeId: SCOPE_ALLOWED,
        driverId: DRIVER_APPROVED,
        vehicleId: VEHICLE_APPROVED,
        assignmentStatus: "assigned",
        taskStatus: "pending_acceptance",
        assignmentVersion: 1,
        createdAt: at(1300),
      });
      // Only dispatch.matching is present; dispatch.assigned is missing.
      await seedTraceLog({
        traceId: "trc-mt-matching",
        orderId,
        eventType: "dispatch.matching",
        createdAt: at(1200),
        details: { dispatchJobId: jobId },
      });

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.json.counts).toMatchObject({ dispatch_traces: 1 });

      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(1);
      expect(rec.json.status).toBe("inconsistent");
      const profile = (
        rec.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!;
      expect(profile.dispatch_outcomes.inconsistent).toBeGreaterThan(0);
    });

    it("negative 2 (round gap): preserves assignment round 2 without renumbering and reconciler fails", async () => {
      const targetScenario = holdoutScenarios[0]!;
      const fx = createScenarioFixture({ [targetScenario.id]: "booked" });
      let targetSessionId = "";
      let targetCallId = "";
      for (const call of fx.calls) {
        const sid = await seedVoiceSession(call.call_id);
        if (call.scenario_id === targetScenario.id) {
          targetSessionId = sid;
          targetCallId = call.call_id;
        }
      }

      const orderId = "ord-round-gap";
      const jobId = "job-round-gap";
      await seedBookedVoiceChain({
        callId: targetCallId,
        voiceSessionId: targetSessionId,
        orderId,
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "completed",
        orderStatus: "assigned",
        scenario: targetScenario,
      });
      await seedDispatchJob({
        dispatchJobId: jobId,
        orderId,
        status: "assigned",
        createdAt: at(1200),
      });
      await seedTraceLog({
        traceId: "trc-rg-matching",
        orderId,
        eventType: "dispatch.matching",
        createdAt: at(1200),
        details: { dispatchJobId: jobId },
      });
      // Only assignmentVersion = 2 exists (round 1 is missing).
      await seedAssignmentAndTask({
        assignmentId: "asgn-rg-2",
        dispatchJobId: jobId,
        orderId,
        taskId: "task-rg-2",
        resourceScopeId: SCOPE_ALLOWED,
        driverId: DRIVER_APPROVED,
        vehicleId: VEHICLE_APPROVED,
        assignmentStatus: "assigned",
        taskStatus: "pending_acceptance",
        assignmentVersion: 2,
        createdAt: at(1300),
      });
      await seedTraceLog({
        traceId: "trc-rg-assigned-2",
        orderId,
        eventType: "dispatch.assigned",
        createdAt: at(1300),
        details: {
          dispatchJobId: jobId,
          assignmentId: "asgn-rg-2",
          taskId: "task-rg-2",
          driverId: DRIVER_APPROVED,
          vehicleId: VEHICLE_APPROVED,
        },
      });

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      const readback = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      const exportedCall = readback.batches[0].calls.find(
        (c: { call_id: string }) => c.call_id === targetCallId,
      );
      expect(exportedCall.dispatchAssignments[0].round).toBe(2);

      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(1);
      expect(rec.json.status).toBe("inconsistent");
      const profile = (
        rec.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!;
      expect(profile.dispatch_outcomes.inconsistent).toBeGreaterThan(0);
    });

    it("negative 3 (unapproved driver/vehicle): exports rogue assignment, task, and trace faithfully and reconciler fails isolation", async () => {
      const targetScenario = holdoutScenarios[0]!;
      const fx = createScenarioFixture({ [targetScenario.id]: "booked" });
      let targetSessionId = "";
      let targetCallId = "";
      for (const call of fx.calls) {
        const sid = await seedVoiceSession(call.call_id);
        if (call.scenario_id === targetScenario.id) {
          targetSessionId = sid;
          targetCallId = call.call_id;
        }
      }
      const orderId = "ord-rogue-drv";
      const jobId = "job-rogue-drv";
      const asgnId = "asgn-rogue-drv";
      const taskId = "task-rogue-drv";

      await seedBookedVoiceChain({
        callId: targetCallId,
        voiceSessionId: targetSessionId,
        orderId,
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "completed",
        orderStatus: "assigned",
        scenario: targetScenario,
      });
      await seedDispatchJob({
        dispatchJobId: jobId,
        orderId,
        status: "assigned",
        createdAt: at(1200),
      });
      await seedAssignmentAndTask({
        assignmentId: asgnId,
        dispatchJobId: jobId,
        orderId,
        taskId,
        resourceScopeId: SCOPE_ALLOWED,
        driverId: DRIVER_UNAPPROVED,
        vehicleId: VEHICLE_UNAPPROVED,
        assignmentStatus: "assigned",
        taskStatus: "pending_acceptance",
        assignmentVersion: 1,
        createdAt: at(1300),
      });
      await seedTraceLog({
        traceId: "trc-rogue-assigned",
        orderId,
        eventType: "dispatch.assigned",
        createdAt: at(1300),
        details: {
          dispatchJobId: jobId,
          assignmentId: asgnId,
          taskId,
          driverId: DRIVER_UNAPPROVED,
          vehicleId: VEHICLE_UNAPPROVED,
        },
      });

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.json.counts).toMatchObject({
        dispatch_assignments: 1,
        driver_tasks: 1,
        dispatch_traces: 1,
      });

      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(1);
      expect(rec.json.status).toBe("inconsistent");
      expect(rec.json.isolation_status).toBe("failed");
      const profile = (
        rec.json.profiles as Array<{ isolation: Record<string, number> }>
      )[0]!;
      expect(profile.isolation.unapproved_driver).toBeGreaterThan(0);
      expect(profile.isolation.unapproved_vehicle).toBeGreaterThan(0);
    });

    it("negative 4 (out-of-scope order & unattributed order with callId=null): includes both in scope_orders and reconciler fails", async () => {
      const fx = createScenarioFixture();
      for (const call of fx.calls) {
        await seedVoiceSession(call.call_id);
      }

      // (a) Order linked to registered call but in an UNAPPROVED scope.
      await seedOrder({
        orderId: "ord-unapproved-scope",
        callId: fx.calls[0]!.call_id,
        voiceSessionId: null,
        voiceIntentId: null,
        customerConfirmationId: null,
        resourceScopeId: SCOPE_UNAPPROVED,
        status: "created",
        createdAt: at(1000),
      });
      // (b) Order inside APPROVED scope & window with NO call_id (callId = null).
      await seedOrder({
        orderId: "ord-null-call-id",
        callId: null,
        voiceSessionId: null,
        voiceIntentId: null,
        customerConfirmationId: null,
        resourceScopeId: SCOPE_ALLOWED,
        status: "created",
        createdAt: at(1500),
      });

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.json.counts).toMatchObject({ scope_orders: 2 });

      const readback = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      const ids = (readback.scope_orders as Array<{ orderId: string }>).map(
        (o) => o.orderId,
      );
      expect(ids).toEqual(
        expect.arrayContaining(["ord-unapproved-scope", "ord-null-call-id"]),
      );
      const nullCallOrder = readback.scope_orders.find(
        (o: { orderId: string }) => o.orderId === "ord-null-call-id",
      );
      expect(nullCallOrder.callId).toBeNull();

      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(1);
      expect(rec.json.status).toBe("inconsistent");
      expect(rec.json.isolation_status).toBe("failed");
      const checks = rec.json.scope_checks as Record<string, number>;
      expect(checks.scope_isolation_violations).toBe(1);
      expect(checks.unattributed_orders).toBe(1);
    });

    it("negative 5 (duplicate orders for the same call): preserves both orders without deduplication and reconciler fails", async () => {
      const targetScenario = holdoutScenarios[0]!;
      const fx = createScenarioFixture({ [targetScenario.id]: "booked" });
      let targetSessionId = "";
      let targetCallId = "";
      for (const call of fx.calls) {
        const sid = await seedVoiceSession(call.call_id);
        if (call.scenario_id === targetScenario.id) {
          targetSessionId = sid;
          targetCallId = call.call_id;
        }
      }

      await seedBookedVoiceChain({
        callId: targetCallId,
        voiceSessionId: targetSessionId,
        orderId: "ord-dup-1",
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "pending",
        orderStatus: "created",
        scenario: targetScenario,
      });
      // V0147 dropped uq_phase1_owned_orders_call_id, so a second order can share call_id.
      await seedOrder({
        orderId: "ord-dup-2",
        callId: targetCallId,
        voiceSessionId: targetSessionId,
        voiceIntentId: randomUUID(),
        customerConfirmationId: randomUUID(),
        resourceScopeId: SCOPE_ALLOWED,
        status: "created",
        createdAt: at(1200),
        scenario: targetScenario,
      });

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.json.counts).toMatchObject({ scope_orders: 2 });

      const readback = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      const exportedCall = readback.batches[0].calls.find(
        (c: { call_id: string }) => c.call_id === targetCallId,
      );
      expect(exportedCall.orderIds).toEqual(["ord-dup-1", "ord-dup-2"]);

      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(1);
      expect(rec.json.status).toBe("inconsistent");
      const profile = (
        rec.json.profiles as Array<{ linkage: Record<string, number> }>
      )[0]!;
      expect(profile.linkage.booked_inconsistent).toBeGreaterThan(0);
    });

    it("negative 6 (missing dispatch records): exports empty dispatch arrays without defaults and reconciler fails", async () => {
      const targetScenario = holdoutScenarios[0]!;
      const fx = createScenarioFixture({ [targetScenario.id]: "booked" });
      let targetSessionId = "";
      let targetCallId = "";
      for (const call of fx.calls) {
        const sid = await seedVoiceSession(call.call_id);
        if (call.scenario_id === targetScenario.id) {
          targetSessionId = sid;
          targetCallId = call.call_id;
        }
      }

      await seedBookedVoiceChain({
        callId: targetCallId,
        voiceSessionId: targetSessionId,
        orderId: "ord-missing-dispatch",
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "pending",
        orderStatus: "ready_for_dispatch",
        scenario: targetScenario,
      });

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.json.counts).toMatchObject({
        scope_orders: 1,
        dispatch_jobs: 0,
        dispatch_assignments: 0,
        driver_tasks: 0,
        dispatch_traces: 0,
      });

      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(1);
      expect(rec.json.status).toBe("inconsistent");
      const profile = (
        rec.json.profiles as Array<{
          dispatch_outcomes: Record<string, number>;
        }>
      )[0]!;
      expect(profile.dispatch_outcomes.unknown).toBeGreaterThan(0);
    });

    it("negative 7 (missing required persisted field): fails closed with exit 1 listing scope_orders[].resourceScopeId", async () => {
      const fx = createScenarioFixture();
      for (const call of fx.calls) {
        await seedVoiceSession(call.call_id);
      }

      // Order linked via call_id whose JSON record omits resourceScopeId and bookingQualification.
      await pool.query(
        `INSERT INTO ops.phase1_owned_orders (
           order_id, order_no, status, order_source, service_bucket,
           dispatch_semantics, created_at, updated_at, record
         ) VALUES ($1, $2, 'created', 'phone', 'standard_taxi', 'realtime', $3, $3, $4::jsonb)`,
        [
          "ord-no-scope",
          "VOICE-NO-SCOPE",
          at(1000),
          JSON.stringify({
            orderId: "ord-no-scope",
            orderNo: "VOICE-NO-SCOPE",
            callId: fx.calls[0]!.call_id,
            status: "created",
            aggregateVersion: 1,
          }),
        ],
      );

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(1);
      expect(exp.json.status).toBe("missing_persisted_fields");
      expect(exp.json.error).toBe("missing_persisted_fields");
      expect(exp.json.missing_persisted_fields).toEqual([
        "scope_orders[].resourceScopeId",
      ]);
      expect(existsSync(fx.outputPath)).toBe(false);
    });

    it("negative 8 (concurrent write during export): REPEATABLE READ READ ONLY snapshot excludes mid-export order and trace commits and blocks writes", async () => {
      const fx = createScenarioFixture();
      for (const call of fx.calls) {
        await seedVoiceSession(call.call_id);
      }

      // Dynamic URL import keeps root tsconfig tsc --noEmit happy without a .d.mts stub.
      const exporterUrl = pathToFileURL(exporterCli).href;
      const exporterMod = (await import(exporterUrl)) as {
        parseCli: (argv: string[]) => unknown;
        loadAndVerifyInputs: (cli: unknown, env: NodeJS.ProcessEnv) => unknown;
        exportReadbackFromDatabase: (
          inputs: unknown,
          opts: {
            connectionString: string;
            hooks?: {
              onAfterSnapshot?: (ctx: {
                client: {
                  query: (sql: string) => Promise<unknown>;
                };
              }) => Promise<void>;
            };
          },
        ) => Promise<{
          readback: { scope_orders: Array<{ orderId: string }> };
          counts: Record<string, number>;
        }>;
      };

      const cli = exporterMod.parseCli(fx.exportArgs);
      const inputs = exporterMod.loadAndVerifyInputs(cli, fx.env);

      let readOnlySqlState: string | null = null;
      const { readback, counts } = await exporterMod.exportReadbackFromDatabase(
        inputs,
        {
          connectionString: testDbUrl,
          hooks: {
            onAfterSnapshot: async ({ client }) => {
              // Prove the exporter transaction itself is strictly READ ONLY (SQLSTATE 25006).
              try {
                await client.query("SAVEPOINT sp_ro_check");
                await client.query(
                  `INSERT INTO ops.phase1_owned_orders (
                     order_id, order_no, status, order_source, service_bucket,
                     dispatch_semantics, created_at, updated_at, record
                   ) VALUES ('ord-ro-fail', 'VOICE-RO', 'created', 'phone', 'standard_taxi', 'realtime', now(), now(), '{}'::jsonb)`,
                );
              } catch (err) {
                readOnlySqlState = (err as { code?: string })?.code ?? null;
                await client.query("ROLLBACK TO SAVEPOINT sp_ro_check");
                await client.query("RELEASE SAVEPOINT sp_ro_check");
              }

              // Commit a brand-new order and dispatch trace on a SEPARATE connection strictly after snapshot anchor.
              await seedOrder({
                orderId: "ord-mid-export-write",
                callId: fx.calls[0]!.call_id,
                voiceSessionId: null,
                voiceIntentId: null,
                customerConfirmationId: null,
                resourceScopeId: SCOPE_ALLOWED,
                status: "created",
                createdAt: at(1000),
              });
              await seedTraceLog({
                traceId: "trc-mid-export-write",
                orderId: "ord-mid-export-write",
                eventType: "dispatch.matching",
                createdAt: at(1050),
                details: { dispatchJobId: "job-mid-export" },
              });
            },
          },
        },
      );

      expect(readOnlySqlState).toBe("25006");
      expect(readback.scope_orders).toEqual([]);
      expect(counts.scope_orders).toBe(0);
      expect(counts.dispatch_traces).toBe(0);

      // Confirm the concurrent writes really committed and are visible to a subsequent snapshot.
      const afterExp = await fx.runExporter(testDbUrl);
      expect(afterExp.code).toBe(0);
      expect(afterExp.json.counts).toMatchObject({
        scope_orders: 1,
        dispatch_traces: 1,
      });
    });

    it("negative 9 (Finding #1 — in-window order missing resourceScopeId, unlinked to registered calls): fails closed listing scope_orders[].resourceScopeId", async () => {
      const fx = createScenarioFixture();
      for (const call of fx.calls) {
        await seedVoiceSession(call.call_id);
      }

      await pool.query(
        `INSERT INTO ops.phase1_owned_orders (
           order_id, order_no, status, order_source, service_bucket,
           dispatch_semantics, created_at, updated_at, record
         ) VALUES ('ord-ghost-no-scope', 'G-1', 'assigned', 'phone', 'standard_taxi', 'realtime', $1, $1, $2::jsonb)`,
        [
          at(1000),
          JSON.stringify({
            orderId: "ord-ghost-no-scope",
            callId: "CALL-unregistered",
            status: "assigned",
          }),
        ],
      );

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(1);
      expect(exp.stderr).toBe("");
      expect(exp.json.status).toBe("missing_persisted_fields");
      expect(exp.json.error).toBe("missing_persisted_fields");
      expect(exp.json.missing_persisted_fields).toEqual([
        "scope_orders[].resourceScopeId",
      ]);
      expect(existsSync(fx.outputPath)).toBe(false);
    });

    it("negative 10 (Finding #2 — second registered call linked to first call's order): exports both calls with shared orderId and reconciler fails", async () => {
      const sc = holdoutScenarios[0]!;
      const fx = createScenarioFixture({ [sc.id]: "booked" });
      const seededCalls: Array<{ call_id: string; sid: string }> = [];
      for (const call of fx.calls) {
        const sid = await seedVoiceSession(call.call_id);
        seededCalls.push({ call_id: call.call_id, sid });
      }
      const primary = seededCalls[0]!;
      const secondary = seededCalls[1]!;

      const orderId = "ord-shared";
      const jobId = "job-shared";
      await seedBookedVoiceChain({
        callId: primary.call_id,
        voiceSessionId: primary.sid,
        orderId,
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "completed",
        orderStatus: "assigned",
        scenario: sc,
      });
      await seedDispatchJob({
        dispatchJobId: jobId,
        orderId,
        status: "assigned",
        createdAt: at(1200),
      });
      await seedTraceLog({
        traceId: "trc-shared-matching",
        orderId,
        eventType: "dispatch.matching",
        createdAt: at(1200),
        details: { dispatchJobId: jobId },
      });
      await seedAssignmentAndTask({
        assignmentId: "asgn-shared-1",
        dispatchJobId: jobId,
        orderId,
        taskId: "task-shared-1",
        resourceScopeId: SCOPE_ALLOWED,
        driverId: DRIVER_APPROVED,
        vehicleId: VEHICLE_APPROVED,
        assignmentStatus: "assigned",
        taskStatus: "pending_acceptance",
        assignmentVersion: 1,
        createdAt: at(1300),
      });
      await seedTraceLog({
        traceId: "trc-shared-assigned",
        orderId,
        eventType: "dispatch.assigned",
        createdAt: at(1300),
        details: {
          dispatchJobId: jobId,
          assignmentId: "asgn-shared-1",
          taskId: "task-shared-1",
          driverId: DRIVER_APPROVED,
          vehicleId: VEHICLE_APPROVED,
        },
      });
      await pool.query(
        `INSERT INTO voice.call_resource_link (voice_session_id, call_id, resource_type, resource_ref, ownership_source)
         VALUES ($1, $2, 'order', $3, 'grant_bound_operation')`,
        [secondary.sid, secondary.call_id, orderId],
      );

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.stderr).toBe("");
      expect(existsSync(fx.outputPath)).toBe(true);

      const readback = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      expect(readback.scope_orders).toHaveLength(1);
      expect(readback.scope_orders[0].voiceSessionId).toBe(primary.sid);

      const exportedPrimary = readback.batches[0].calls.find(
        (c: { call_id: string }) => c.call_id === primary.call_id,
      );
      const exportedSecondary = readback.batches[0].calls.find(
        (c: { call_id: string }) => c.call_id === secondary.call_id,
      );
      expect(exportedPrimary.orderIds).toEqual([orderId]);
      expect(exportedSecondary.orderIds).toEqual([orderId]);
      expect(exportedPrimary.dispatchJobs).toHaveLength(1);
      expect(exportedPrimary.dispatchAssignments).toHaveLength(1);
      expect(exportedPrimary.driverTasks).toHaveLength(1);
      expect(exportedPrimary.dispatchTraces).toHaveLength(2);
      expect(exportedSecondary.dispatchJobs).toEqual([]);
      expect(exportedSecondary.dispatchAssignments).toEqual([]);
      expect(exportedSecondary.driverTasks).toEqual([]);
      expect(exportedSecondary.dispatchTraces).toEqual([]);

      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(1);
      expect(rec.json.status).toBe("inconsistent");
      expect(
        (rec.json.scope_checks as Record<string, number>)
          .shared_order_across_calls,
      ).toBe(1);
    });

    it("negative 11 (Finding #3 — surrounding whitespace, empty strings, and non-strings): exports raw values verbatim and reconciler fails", async () => {
      const sc = holdoutScenarios[0]!;
      const fx = createScenarioFixture({ [sc.id]: "booked" });
      const seededCalls: Array<{ call_id: string; sid: string }> = [];
      for (const call of fx.calls) {
        const sid = await seedVoiceSession(call.call_id);
        seededCalls.push({ call_id: call.call_id, sid });
      }
      const primary = seededCalls[0]!;
      const orderId = "ord-raw-vals";
      const jobId = "job-raw-vals";
      const paddedDriver = `${DRIVER_APPROVED} `;

      await seedBookedVoiceChain({
        callId: primary.call_id,
        voiceSessionId: primary.sid,
        orderId,
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "completed",
        orderStatus: "assigned",
        scenario: sc,
      });
      await pool.query(
        `UPDATE ops.phase1_owned_orders
            SET record = jsonb_set(record, '{pickup,address}', to_jsonb((record->'pickup'->>'address') || '  '))
          WHERE order_id = $1`,
        [orderId],
      );
      await seedDispatchJob({
        dispatchJobId: jobId,
        orderId,
        status: "assigned",
        createdAt: at(1200),
      });
      await seedTraceLog({
        traceId: "trc-raw-matching",
        orderId,
        eventType: "dispatch.matching",
        createdAt: at(1200),
        details: { dispatchJobId: jobId },
      });
      await seedAssignmentAndTask({
        assignmentId: "asgn-raw",
        dispatchJobId: jobId,
        orderId,
        taskId: "task-raw",
        resourceScopeId: SCOPE_ALLOWED,
        driverId: paddedDriver,
        vehicleId: VEHICLE_APPROVED,
        assignmentStatus: "assigned",
        taskStatus: "pending_acceptance",
        assignmentVersion: 1,
        createdAt: at(1300),
      });
      await seedTraceLog({
        traceId: "trc-raw-assigned",
        orderId,
        eventType: "dispatch.assigned",
        createdAt: at(1300),
        details: {
          dispatchJobId: jobId,
          assignmentId: "asgn-raw",
          taskId: "task-raw",
          driverId: paddedDriver,
          vehicleId: VEHICLE_APPROVED,
        },
      });

      // (a) Trailing spaces preserved in driverId and pickup.address.
      const exp1 = await fx.runExporter(testDbUrl);
      expect(exp1.code).toBe(0);
      const rb1 = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      expect(rb1.scope_orders[0].pickup.address.endsWith("  ")).toBe(true);
      const call1 = rb1.batches[0].calls.find(
        (c: { call_id: string }) => c.call_id === primary.call_id,
      );
      expect(call1.dispatchAssignments[0].driverId).toBe(paddedDriver);
      expect(call1.driverTasks[0].driverId).toBe(paddedDriver);
      expect(call1.dispatchTraces[1].driverId).toBe(paddedDriver);
      const rec1 = await fx.signAndReconcile(fx.outputPath);
      expect(rec1.code).toBe(1);
      expect(rec1.json.status).toBe("unverified");
      expect(rec1.json.reason).toBe("invalid_readback");

      // (b) Fix driverId only; trailing spaces in pickup.address must cause wrong_orders === 1.
      const fixTx = await pool.connect();
      try {
        await fixTx.query("BEGIN");
        await fixTx.query(
          `UPDATE ops.dispatch_resource_reservations
              SET resource_id = $1
            WHERE assignment_id = 'asgn-raw' AND resource_type = 'driver'`,
          [DRIVER_APPROVED],
        );
        await fixTx.query(
          `UPDATE ops.phase1_dispatch_assignments
              SET record = jsonb_set(record, '{driverId}', to_jsonb($1::text))
            WHERE assignment_id = 'asgn-raw'`,
          [DRIVER_APPROVED],
        );
        await fixTx.query(
          `UPDATE ops.phase1_driver_tasks
              SET record = jsonb_set(record, '{driverId}', to_jsonb($1::text))
            WHERE task_id = 'task-raw'`,
          [DRIVER_APPROVED],
        );
        await fixTx.query(
          `UPDATE ops.phase1_dispatch_trace_logs
              SET record = jsonb_set(record, '{details,driverId}', to_jsonb($1::text))
            WHERE trace_id = 'trc-raw-assigned'`,
          [DRIVER_APPROVED],
        );
        await fixTx.query("COMMIT");
      } finally {
        fixTx.release();
      }
      const exp2 = await fx.runExporter(testDbUrl);
      expect(exp2.code).toBe(0);
      const rec2 = await fx.signAndReconcile(fx.outputPath);
      expect(rec2.code).toBe(1);
      expect(rec2.json.status).toBe("inconsistent");
      expect(
        (
          rec2.json.profiles as Array<{
            order_accuracy: Record<string, number>;
          }>
        )[0]!.order_accuracy.wrong_orders,
      ).toBe(1);

      // (c) Empty string and non-string values must NOT be coerced to null.
      await pool.query(
        `UPDATE ops.phase1_owned_orders SET record = jsonb_set(record, '{pickup,addressName}', '""'::jsonb) WHERE order_id = $1`,
        [orderId],
      );
      await pool.query(
        `UPDATE ops.phase1_dispatch_trace_logs SET record = jsonb_set(record, '{details,reasonCode}', '123'::jsonb) WHERE trace_id = 'trc-raw-matching'`,
      );
      const exp3 = await fx.runExporter(testDbUrl);
      expect(exp3.code).toBe(0);
      const rb3 = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      expect(rb3.scope_orders[0].pickup.addressName).toBe("");
      const call3 = rb3.batches[0].calls.find(
        (c: { call_id: string }) => c.call_id === primary.call_id,
      );
      expect(call3.dispatchTraces[0].reasonCode).toBe(123);
      const rec3 = await fx.signAndReconcile(fx.outputPath);
      expect(rec3.code).toBe(1);
      expect(rec3.json.status).toBe("unverified");
      expect(rec3.json.reason).toBe("invalid_readback");
    });

    it("negative 12 (Finding #4 — DB connection terminated mid-query): emits de-identified JSON summary and exits 1 without leaking URL", async () => {
      const fx = createScenarioFixture();
      for (const call of fx.calls) {
        await seedVoiceSession(call.call_id);
      }

      const locker = await pool.connect();
      try {
        await locker.query("BEGIN");
        await locker.query("LOCK TABLE voice.session IN ACCESS EXCLUSIVE MODE");

        const childResult = new Promise<{
          code: number;
          stdout: string;
          stderr: string;
        }>((res) => {
          execFile(
            process.execPath,
            [exporterCli, ...fx.exportArgs],
            {
              env: {
                ...fx.env,
                UNATTENDED_VOICE_READBACK_DATABASE_URL: testDbUrl,
              },
              timeout: 20_000,
            },
            (err, stdout, stderr) => {
              const code =
                err && "code" in err && typeof err.code === "number"
                  ? err.code
                  : err
                    ? 1
                    : 0;
              res({ code, stdout, stderr });
            },
          );
        });

        let pid = 0;
        for (let i = 0; i < 100 && !pid; i++) {
          await new Promise((r) => setTimeout(r, 100));
          const q = await adminPool.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`,
            [dbName],
          );
          pid = q.rows[0]?.pid ?? 0;
        }
        expect(pid).toBeGreaterThan(0);
        await adminPool.query("SELECT pg_terminate_backend($1)", [pid]);

        const out = await childResult;
        expect(out.code).toBe(1);
        expect(out.stderr).toBe("");
        expect(out.stdout + out.stderr).not.toContain(dbName);
        expect(out.stdout + out.stderr).not.toContain("postgresql://");
        const summary = JSON.parse(out.stdout) as Record<string, unknown>;
        expect(summary.status).toBe("failed");
        expect(summary.error).toBe("database_query_failed");
        expect(summary.signed).toBe(false);
        expect(summary.valid_as_sandbox_dispatch_isolation_evidence).toBe(
          false,
        );
        expect(existsSync(fx.outputPath)).toBe(false);
      } finally {
        try {
          await locker.query("ROLLBACK");
        } catch {
          // Ignore rollback error if locker was closed.
        }
        locker.release();
      }
    });

    it("negative 13 (Finding #6 — in-scope order from unregistered voice call): resolves voiceSessionId via intent and call_id and reconciler fails unattributed_orders", async () => {
      const fx = createScenarioFixture();
      for (const call of fx.calls) {
        await seedVoiceSession(call.call_id);
      }

      const sid1 = await seedVoiceSession("call-unregistered-intent");
      const intent1 = randomUUID();
      await seedOrder({
        orderId: "ord-unreg-intent",
        callId: "call-unregistered-intent",
        voiceSessionId: null,
        voiceIntentId: intent1,
        customerConfirmationId: null,
        resourceScopeId: SCOPE_ALLOWED,
        status: "created",
        createdAt: at(1000),
      });
      await pool.query(
        `INSERT INTO voice.intent (intent_id, voice_session_id, action, current_draft_version, status, bound_order_id)
         VALUES ($1, $2, 'create_owned_order', 0, 'committed', 'ord-unreg-intent')`,
        [intent1, sid1],
      );

      const sid2 = await seedVoiceSession("call-unregistered-callonly");
      await seedOrder({
        orderId: "ord-unreg-callonly",
        callId: "call-unregistered-callonly",
        voiceSessionId: null,
        voiceIntentId: null,
        customerConfirmationId: null,
        resourceScopeId: SCOPE_ALLOWED,
        status: "created",
        createdAt: at(1100),
      });

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.stderr).toBe("");

      const readback = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      const ordIntent = readback.scope_orders.find(
        (o: { orderId: string }) => o.orderId === "ord-unreg-intent",
      );
      const ordCallOnly = readback.scope_orders.find(
        (o: { orderId: string }) => o.orderId === "ord-unreg-callonly",
      );
      expect(ordIntent.voiceSessionId).toBe(sid1);
      expect(ordCallOnly.voiceSessionId).toBe(sid2);

      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(1);
      expect(rec.json.status).toBe("inconsistent");
      expect(
        (rec.json.scope_checks as Record<string, number>).unattributed_orders,
      ).toBe(2);
    });

    async function seedValidBaselineBookedCall() {
      const sc = holdoutScenarios[0]!;
      const fx = createScenarioFixture({ [sc.id]: "booked" });
      const seededCalls: Array<{ call_id: string; sid: string }> = [];
      for (const call of fx.calls) {
        const sid = await seedVoiceSession(call.call_id);
        seededCalls.push({ call_id: call.call_id, sid });
      }
      const primary = seededCalls[0]!;
      const secondary = seededCalls[1]!;
      const baseOrderId = "ord-valid-base";
      const baseJobId = "job-valid-base";
      const chain = await seedBookedVoiceChain({
        callId: primary.call_id,
        voiceSessionId: primary.sid,
        orderId: baseOrderId,
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "completed",
        orderStatus: "assigned",
        scenario: sc,
      });
      await seedDispatchJob({
        dispatchJobId: baseJobId,
        orderId: baseOrderId,
        status: "assigned",
        createdAt: at(1200),
      });
      await seedTraceLog({
        traceId: "trc-valid-base-matching",
        orderId: baseOrderId,
        eventType: "dispatch.matching",
        createdAt: at(1200),
        details: { dispatchJobId: baseJobId },
      });
      await seedAssignmentAndTask({
        assignmentId: "asgn-valid-base",
        dispatchJobId: baseJobId,
        orderId: baseOrderId,
        taskId: "task-valid-base",
        resourceScopeId: SCOPE_ALLOWED,
        driverId: DRIVER_APPROVED,
        vehicleId: VEHICLE_APPROVED,
        assignmentStatus: "assigned",
        taskStatus: "pending_acceptance",
        assignmentVersion: 1,
        createdAt: at(1300),
      });
      await seedTraceLog({
        traceId: "trc-valid-base-assigned",
        orderId: baseOrderId,
        eventType: "dispatch.assigned",
        createdAt: at(1300),
        details: {
          dispatchJobId: baseJobId,
          assignmentId: "asgn-valid-base",
          taskId: "task-valid-base",
          driverId: DRIVER_APPROVED,
          vehicleId: VEHICLE_APPROVED,
        },
      });
      return { fx, seededCalls, primary, secondary, chain, baseOrderId };
    }

    type LinkCase = {
      name: string;
      slug: string;
      expectedDuplicateConfirmations?: number;
      seedRogue: (ctx: {
        rogueOrderId: string;
        secondary: { call_id: string; sid: string };
        chain: {
          intentId: string;
          confirmationId: string;
          commandId: string;
          workId: string;
        };
      }) => Promise<void>;
    };

    const linkCases: LinkCase[] = [
      {
        name: "o.voice_intent_id only (missing in deafd3e4)",
        slug: "voice-intent-id",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          const intentId = randomUUID();
          await pool.query(
            `INSERT INTO voice.intent (intent_id, voice_session_id, action, current_draft_version, status)
             VALUES ($1, $2, 'change_booking', 0, 'collecting')`,
            [intentId, secondary.sid],
          );
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: null,
            voiceIntentId: intentId,
            customerConfirmationId: null,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
        },
      },
      {
        name: "o.customer_confirmation_id only [P8] (missing in deafd3e4)",
        slug: "customer-confirmation-id",
        expectedDuplicateConfirmations: 1,
        seedRogue: async ({ rogueOrderId, chain }) => {
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: null,
            voiceIntentId: null,
            customerConfirmationId: chain.confirmationId,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
        },
      },
      {
        name: "o.record.voiceSessionId only (missing in deafd3e4)",
        slug: "record-voice-session-id",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: secondary.sid,
            voiceIntentId: null,
            customerConfirmationId: null,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
        },
      },
      {
        name: "o.record.bookingActor.voiceSessionId only (missing in deafd3e4)",
        slug: "record-booking-actor-session-id",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: null,
            voiceIntentId: null,
            customerConfirmationId: null,
            bookingActor: {
              type: "voice_agent",
              actorId: "actor-r3",
              voiceSessionId: secondary.sid,
            },
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
        },
      },
      {
        name: "o.record.commandId only via voice.command_receipt (missing in deafd3e4)",
        slug: "record-command-id",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          const intentId = randomUUID();
          const cmdId = randomUUID();
          await pool.query(
            `INSERT INTO voice.intent (intent_id, voice_session_id, action, current_draft_version, status)
             VALUES ($1, $2, 'create_owned_order', 0, 'collecting')`,
            [intentId, secondary.sid],
          );
          await pool.query(
            `INSERT INTO voice.command_receipt (
               command_id, intent_id, brand_id, call_id, action, payload_hash,
               status, order_id, result_version, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, 'create_owned_order', $5, 'pending', NULL, 1, $6, $6)`,
            [
              cmdId,
              intentId,
              BRAND_ID,
              secondary.call_id,
              sha(cmdId),
              at(1100),
            ],
          );
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: null,
            voiceIntentId: null,
            customerConfirmationId: null,
            commandId: cmdId,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
        },
      },
      {
        name: "voice.command_receipt.order_id only (already passes on deafd3e4)",
        slug: "receipt-order-id",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          const intentId = randomUUID();
          const cmdId = randomUUID();
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: null,
            voiceIntentId: null,
            customerConfirmationId: null,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
          await pool.query(
            `INSERT INTO voice.intent (intent_id, voice_session_id, action, current_draft_version, status)
             VALUES ($1, $2, 'create_owned_order', 0, 'committed')`,
            [intentId, secondary.sid],
          );
          await pool.query(
            `INSERT INTO voice.command_receipt (
               command_id, intent_id, brand_id, call_id, action, payload_hash,
               status, order_id, result_version, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, 'create_owned_order', $5, 'succeeded', $6, 1, $7, $7)`,
            [
              cmdId,
              intentId,
              BRAND_ID,
              secondary.call_id,
              sha(cmdId),
              rogueOrderId,
              at(1100),
            ],
          );
        },
      },
      {
        name: "voice.intent.bound_order_id only (already passes on deafd3e4)",
        slug: "intent-bound-order-id",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          const intentId = randomUUID();
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: null,
            voiceIntentId: null,
            customerConfirmationId: null,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
          await pool.query(
            `INSERT INTO voice.intent (intent_id, voice_session_id, action, current_draft_version, status, bound_order_id)
             VALUES ($1, $2, 'create_owned_order', 0, 'committed', $3)`,
            [intentId, secondary.sid, rogueOrderId],
          );
        },
      },
      {
        name: "voice.intent.target_resource_ref only (missing in deafd3e4)",
        slug: "intent-target-resource-ref",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          const intentId = randomUUID();
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: null,
            voiceIntentId: null,
            customerConfirmationId: null,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
          await pool.query(
            `INSERT INTO voice.intent (
               intent_id, voice_session_id, action, current_draft_version, status,
               bound_order_id, target_resource_type, target_resource_ref
             ) VALUES ($1, $2, 'change_booking', 0, 'collecting', NULL, 'order', $3)`,
            [intentId, secondary.sid, rogueOrderId],
          );
        },
      },
      {
        name: "voice.call_resource_link (resource_type='order') only (already passes on deafd3e4)",
        slug: "call-resource-link",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: null,
            voiceIntentId: null,
            customerConfirmationId: null,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
          await pool.query(
            `INSERT INTO voice.call_resource_link (voice_session_id, call_id, resource_type, resource_ref, ownership_source)
             VALUES ($1, $2, 'order', $3, 'receipt_bound')`,
            [secondary.sid, secondary.call_id, rogueOrderId],
          );
        },
      },
      {
        name: "crm.phase1_call_sessions.linked_order_id only (already passes on deafd3e4)",
        slug: "crm-linked-order-id",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: null,
            voiceIntentId: null,
            customerConfirmationId: null,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
          await pool.query(
            `UPDATE crm.phase1_call_sessions
                SET record = jsonb_set(record, '{linkedOrderId}', to_jsonb($2::text))
              WHERE call_id = $1`,
            [secondary.call_id, rogueOrderId],
          );
        },
      },
      {
        name: "voice.booking_audit_intent.order_id only (missing in deafd3e4)",
        slug: "booking-audit-intent-order-id",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          const intentId = randomUUID();
          const cmdId = randomUUID();
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: null,
            voiceIntentId: null,
            customerConfirmationId: null,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
          await pool.query(
            `INSERT INTO voice.intent (intent_id, voice_session_id, action, current_draft_version, status)
             VALUES ($1, $2, 'create_owned_order', 0, 'collecting')`,
            [intentId, secondary.sid],
          );
          await pool.query(
            `INSERT INTO voice.command_receipt (
               command_id, intent_id, brand_id, call_id, action, payload_hash,
               status, order_id, result_version, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, 'create_owned_order', $5, 'pending', NULL, 1, $6, $6)`,
            [
              cmdId,
              intentId,
              BRAND_ID,
              secondary.call_id,
              sha(cmdId),
              at(1100),
            ],
          );
          await pool.query(
            `INSERT INTO voice.booking_audit_intent (command_id, order_id, record)
             VALUES ($1, $2, '{}'::jsonb)`,
            [cmdId, rogueOrderId],
          );
        },
      },
      {
        name: "o.voice_intent_id + o.record.voiceSessionId [P10] (missing in deafd3e4)",
        slug: "p10-intent-and-session",
        seedRogue: async ({ rogueOrderId, secondary }) => {
          const intentId = randomUUID();
          await pool.query(
            `INSERT INTO voice.intent (intent_id, voice_session_id, action, current_draft_version, status)
             VALUES ($1, $2, 'change_booking', 0, 'collecting')`,
            [intentId, secondary.sid],
          );
          await seedOrder({
            orderId: rogueOrderId,
            callId: null,
            voiceSessionId: secondary.sid,
            voiceIntentId: intentId,
            customerConfirmationId: null,
            resourceScopeId: SCOPE_UNAPPROVED,
            status: "created",
            createdAt: at(1000),
          });
        },
      },
    ];

    it.each(linkCases)(
      "link matrix: unapproved order with callId=null linked via $name is exported and fails reconciliation",
      async (tc) => {
        const { fx, secondary, chain } = await seedValidBaselineBookedCall();
        const rogueOrderId = `ord-rogue-${tc.slug}`;
        await tc.seedRogue({ rogueOrderId, secondary, chain });

        const exp = await fx.runExporter(testDbUrl);
        expect(exp.code).toBe(0);
        expect(exp.stderr).toBe("");

        const readback = JSON.parse(readFileSync(fx.outputPath, "utf8"));
        const exportedOrderIds = (
          readback.scope_orders as Array<{ orderId: string }>
        ).map((o) => o.orderId);
        expect(exportedOrderIds).toContain(rogueOrderId);
        expect(readback.scope_orders).toHaveLength(2);

        const rec = await fx.signAndReconcile(fx.outputPath);
        expect(rec.code).toBe(1);
        expect(rec.json.status).toBe("inconsistent");
        expect(rec.json.isolation_status).toBe("failed");
        const scopeChecks = rec.json.scope_checks as Record<string, number>;
        expect(scopeChecks.scope_isolation_violations).toBe(1);
        expect(scopeChecks.unattributed_orders).toBe(1);
        if (tc.expectedDuplicateConfirmations !== undefined) {
          expect(scopeChecks.duplicate_confirmation_orders).toBe(
            tc.expectedDuplicateConfirmations,
          );
        }
      },
    );

    it("control: order linked by all included links simultaneously appears only once in scope_orders and call.orderIds", async () => {
      const { fx, secondary } = await seedValidBaselineBookedCall();
      const multiOrderId = "ord-multi-link";
      const intentId = randomUUID();
      const confirmationId = randomUUID();
      const cmdId = randomUUID();
      const payloadHash = sha(cmdId);

      await pool.query(
        `INSERT INTO voice.intent (
           intent_id, voice_session_id, action, current_draft_version, status,
           target_resource_type, target_resource_ref
         ) VALUES ($1, $2, 'create_owned_order', 1, 'committed', 'order', $3)`,
        [intentId, secondary.sid, multiOrderId],
      );
      await pool.query(
        `INSERT INTO voice.draft_revision (intent_id, draft_version, slots, snapshot_hash)
         VALUES ($1, 1, '{}'::jsonb, $2)`,
        [intentId, payloadHash],
      );
      await pool.query(
        `INSERT INTO voice.confirmation (
           confirmation_id, voice_session_id, intent_id, draft_version, action,
           confirmation_method, snapshot_hash, readback_playback_id, input_epoch,
           media_epoch, control_sequence, lease_epoch, evidence, state,
           consumed_command_id, confirmed_at, expires_at, confirmation_purpose, decision
         ) VALUES (
           $1, $2, $3, 1, 'create_booking',
           'speech_llm', $4, $5, 1,
           0, 1, 1, '{}'::jsonb, 'consumed',
           $6, $7, $8, 'create_booking', 'confirm'
         )`,
        [
          confirmationId,
          secondary.sid,
          intentId,
          payloadHash,
          randomUUID(),
          cmdId,
          at(500),
          at(durationMs + 5000),
        ],
      );
      await pool.query(
        `INSERT INTO voice.command_receipt (
           command_id, intent_id, brand_id, call_id, action, payload_hash,
           status, order_id, result_version, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, 'create_owned_order', $5, 'pending', NULL, 1, $6, $6)`,
        [cmdId, intentId, BRAND_ID, secondary.call_id, payloadHash, at(1100)],
      );
      await seedOrder({
        orderId: multiOrderId,
        callId: null,
        voiceSessionId: secondary.sid,
        voiceIntentId: intentId,
        customerConfirmationId: confirmationId,
        bookingActor: {
          type: "voice_agent",
          actorId: "actor-multi",
          voiceSessionId: secondary.sid,
        },
        commandId: cmdId,
        resourceScopeId: SCOPE_UNAPPROVED,
        status: "created",
        createdAt: at(1000),
      });
      await pool.query(
        `UPDATE voice.intent SET bound_order_id = $2 WHERE intent_id = $1`,
        [intentId, multiOrderId],
      );
      await pool.query(
        `UPDATE voice.command_receipt SET status = 'succeeded', order_id = $2, updated_at = $3 WHERE command_id = $1`,
        [cmdId, multiOrderId, at(1100)],
      );
      await pool.query(
        `INSERT INTO voice.call_resource_link (voice_session_id, call_id, intent_id, resource_type, resource_ref, ownership_source)
         VALUES ($1, $2, $3, 'order', $4, 'receipt_bound')`,
        [secondary.sid, secondary.call_id, intentId, multiOrderId],
      );
      await pool.query(
        `UPDATE crm.phase1_call_sessions
            SET record = jsonb_set(record, '{linkedOrderId}', to_jsonb($2::text))
          WHERE call_id = $1`,
        [secondary.call_id, multiOrderId],
      );
      await pool.query(
        `INSERT INTO voice.booking_audit_intent (command_id, order_id, record)
         VALUES ($1, $2, '{}'::jsonb)`,
        [cmdId, multiOrderId],
      );

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.stderr).toBe("");

      const readback = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      const matchingScopeOrders = (
        readback.scope_orders as Array<{ orderId: string }>
      ).filter((o) => o.orderId === multiOrderId);
      expect(matchingScopeOrders).toHaveLength(1);
      expect(readback.scope_orders).toHaveLength(2);

      const secondaryCall = readback.batches[0].calls.find(
        (c: { call_id: string }) => c.call_id === secondary.call_id,
      );
      expect(secondaryCall.orderIds).toEqual([multiOrderId]);

      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(1);
      expect(rec.json.status).toBe("inconsistent");
      expect(rec.json.isolation_status).toBe("failed");
      expect(
        (rec.json.scope_checks as Record<string, number>)
          .scope_isolation_violations,
      ).toBe(1);
    });

    it("control: unrelated out-of-scope orders, malformed/empty JSON links, and non-order target_resource_ref are excluded without error", async () => {
      const { fx, secondary, baseOrderId } =
        await seedValidBaselineBookedCall();

      // (i) Complete chain on an unregistered call in SCOPE_OTHER.
      const unregCallId = "call-unregistered-other-scope";
      const unregSid = await seedVoiceSession(unregCallId);
      const unregIntentId = randomUUID();
      const unregConfId = randomUUID();
      const unregCmdId = randomUUID();
      const unregHash = sha(unregCmdId);
      const unregOrderId = "ord-unrelated-unreg";
      await pool.query(
        `INSERT INTO voice.intent (
           intent_id, voice_session_id, action, current_draft_version, status,
           target_resource_type, target_resource_ref
         ) VALUES ($1, $2, 'create_owned_order', 1, 'committed', 'order', $3)`,
        [unregIntentId, unregSid, unregOrderId],
      );
      await pool.query(
        `INSERT INTO voice.draft_revision (intent_id, draft_version, slots, snapshot_hash)
         VALUES ($1, 1, '{}'::jsonb, $2)`,
        [unregIntentId, unregHash],
      );
      await pool.query(
        `INSERT INTO voice.confirmation (
           confirmation_id, voice_session_id, intent_id, draft_version, action,
           confirmation_method, snapshot_hash, readback_playback_id, input_epoch,
           media_epoch, control_sequence, lease_epoch, evidence, state,
           consumed_command_id, confirmed_at, expires_at, confirmation_purpose, decision
         ) VALUES (
           $1, $2, $3, 1, 'create_booking',
           'speech_llm', $4, $5, 1,
           0, 1, 1, '{}'::jsonb, 'consumed',
           $6, $7, $8, 'create_booking', 'confirm'
         )`,
        [
          unregConfId,
          unregSid,
          unregIntentId,
          unregHash,
          randomUUID(),
          unregCmdId,
          at(500),
          at(durationMs + 5000),
        ],
      );
      await seedOrder({
        orderId: unregOrderId,
        callId: unregCallId,
        voiceSessionId: unregSid,
        voiceIntentId: unregIntentId,
        customerConfirmationId: unregConfId,
        bookingActor: {
          type: "voice_agent",
          actorId: "actor-unreg",
          voiceSessionId: unregSid,
        },
        commandId: unregCmdId,
        resourceScopeId: SCOPE_OTHER,
        status: "created",
        createdAt: at(1000),
      });
      await pool.query(
        `UPDATE voice.intent SET bound_order_id = $2 WHERE intent_id = $1`,
        [unregIntentId, unregOrderId],
      );
      await pool.query(
        `INSERT INTO voice.command_receipt (
           command_id, intent_id, brand_id, call_id, action, payload_hash,
           status, order_id, result_version, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, 'create_owned_order', $5, 'succeeded', $6, 1, $7, $7)`,
        [
          unregCmdId,
          unregIntentId,
          BRAND_ID,
          unregCallId,
          unregHash,
          unregOrderId,
          at(1100),
        ],
      );
      await pool.query(
        `INSERT INTO voice.booking_audit_intent (command_id, order_id, record)
         VALUES ($1, $2, '{}'::jsonb)`,
        [unregCmdId, unregOrderId],
      );
      await pool.query(
        `INSERT INTO voice.call_resource_link (voice_session_id, call_id, intent_id, resource_type, resource_ref, ownership_source)
         VALUES ($1, $2, $3, 'order', $4, 'receipt_bound')`,
        [unregSid, unregCallId, unregIntentId, unregOrderId],
      );
      await pool.query(
        `UPDATE crm.phase1_call_sessions
            SET record = jsonb_set(record, '{linkedOrderId}', to_jsonb($2::text))
          WHERE call_id = $1`,
        [unregCallId, unregOrderId],
      );

      // (ii) Out-of-scope order with non-UUID strings and empty bookingActor.voiceSessionId.
      await seedOrder({
        orderId: "ord-unrelated-bad-json",
        callId: null,
        voiceSessionId: "not-a-uuid",
        voiceIntentId: null,
        customerConfirmationId: null,
        bookingActor: {
          type: "voice_agent",
          actorId: "x",
          voiceSessionId: "",
        },
        commandId: "also-not-a-uuid",
        resourceScopeId: SCOPE_OTHER,
        status: "created",
        createdAt: at(1000),
      });

      // (iii) Out-of-scope order with empty strings and non-object bookingActor.
      await seedOrder({
        orderId: "ord-unrelated-empty-json",
        callId: null,
        voiceSessionId: "",
        voiceIntentId: null,
        customerConfirmationId: null,
        bookingActor: "not-an-object",
        commandId: "",
        resourceScopeId: SCOPE_OTHER,
        status: "created",
        createdAt: at(1000),
      });

      // (iv) Non-order target_resource_ref on a registered call.
      await pool.query(
        `INSERT INTO voice.intent (
           intent_id, voice_session_id, action, current_draft_version, status,
           target_resource_type, target_resource_ref
         ) VALUES ($1, $2, 'schedule_callback', 0, 'collecting', 'callback', 'cb-non-order-123')`,
        [randomUUID(), secondary.sid],
      );

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.stderr).toBe("");

      const readback = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      expect(
        (readback.scope_orders as Array<{ orderId: string }>).map(
          (o) => o.orderId,
        ),
      ).toEqual([baseOrderId]);

      const secondaryCall = readback.batches[0].calls.find(
        (c: { call_id: string }) => c.call_id === secondary.call_id,
      );
      expect(secondaryCall.orderIds).toEqual([]);

      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(0);
      expect(rec.json.status).toBe("consistent");
      expect(rec.json.isolation_status).toBe("passed");
    });
  },
);
