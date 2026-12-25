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
 * Cases covered:
 *   1. Positive end-to-end: export unsigned readback (mode 0600, de-identified
 *      stdout, no addresses/call_ids/DB URL), sign with ephemeral key, verify
 *      `unattended-voice-order-reconciliation.mjs` exits 0 with consistent /
 *      isolation passed (while excluding out-of-window and unrelated-scope orders).
 *   2. Unpersisted DB fields (blocker proof): booked call with production-shape
 *      `ops.phase1_*` dispatch rows fails closed with exit 1 and explicitly lists
 *      `dispatchJobs[].resourceScopeId` and all 8 `dispatchResults.*` fields.
 *   3. Negative — unapproved driver & vehicle: exported faithfully (with V0090/
 *      V0091 reservations intact); reconciler fails with isolation violation.
 *   4. Negative — out-of-scope order & unattributed order (`callId = null`):
 *      both faithfully included in `scope_orders`; reconciler fails with
 *      `scope_isolation_violations` / `unattributed_orders`.
 *   5. Negative — duplicate orders for the same call (post-V0147): neither
 *      deduplicated in `scope_orders` nor `call.orderIds`; reconciler fails.
 *   6. Negative — missing dispatch records for a booked call: empty arrays
 *      exported without defaults; reconciler fails (`dispatch_outcomes.unknown`).
 *   7. Negative — concurrent write during export: `REPEATABLE READ READ ONLY`
 *      snapshot excludes post-snapshot committed rows across all tables, and
 *      rejects writes inside the exporter transaction with SQLSTATE 25006.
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
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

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

  const v0056 = migration(
    "V0056__multi_taxi_runtime_compliance_closure.sql",
  );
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
const DRIVER_UNAPPROVED = "drv-prod-99";
const VEHICLE_APPROVED = "veh-sandbox-01";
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
  runExporter: (
    dbUrl: string,
  ) => Promise<{
    code: number;
    stdout: string;
    stderr: string;
    json: Record<string, unknown>;
  }>;
  signAndReconcile: (
    readbackPath: string,
  ) => Promise<{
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
    allowed_driver_ids: [DRIVER_APPROVED],
    allowed_vehicle_ids: [VEHICLE_APPROVED],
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
  () => {
    const adminPool = new Pool({ connectionString });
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
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [dbName],
        );
        await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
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
      resourceScopeId: string;
      status: string;
      createdAt: string;
      pickupAddress?: string;
      dropoffAddress?: string;
      scenario?: HoldoutScenario;
    }) {
      const gt = params.scenario?.ground_truth ?? holdoutScenarios[0]!.ground_truth;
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

    it("positive: exports unsigned readback (mode 0600, de-identified stdout) that passes unattended-voice-order-reconciliation.mjs after ephemeral signing", async () => {
      const fx = createScenarioFixture();
      for (const call of fx.calls) {
        await seedVoiceSession(call.call_id);
      }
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
      expect(exp.json.signed).toBe(false);
      expect(exp.json.generates_isolation_manifest).toBe(false);
      expect(exp.json.valid_as_sandbox_dispatch_isolation_evidence).toBe(false);
      expect(exp.json.output_mode).toBe("0600");
      expect(exp.json.counts).toMatchObject({
        batches: 1,
        calls: fx.calls.length,
        scope_orders: 0,
        dispatch_results: 0,
      });

      // stdout must not leak sensitive values or DB URL.
      expect(exp.stdout).not.toContain(fx.calls[0]!.call_id);
      expect(exp.stdout).not.toContain("SECRET_OOW_PICKUP_ADDR");
      expect(exp.stdout).not.toContain("SECRET_OTHER_SCOPE_ADDR");
      expect(exp.stdout).not.toContain(dbName);
      expect(exp.stdout).not.toContain("postgresql://");

      // File mode must be strictly 0600 and content must be unsigned.
      const stat = lstatSync(fx.outputPath);
      expect(stat.mode & 0o777).toBe(0o600);
      const readback = JSON.parse(readFileSync(fx.outputPath, "utf8"));
      expect(readback.evidence_class).toBe("offline_voice_order_readback");
      expect(readback).not.toHaveProperty("signature");
      expect(readback.scope_orders).toEqual([]);

      // Sign exported unsigned readback with ephemeral test key and reconcile.
      const rec = await fx.signAndReconcile(fx.outputPath);
      expect(rec.code).toBe(0);
      expect(rec.json.status).toBe("consistent");
      expect(rec.json.isolation_status).toBe("passed");
    });

    it("blocker proof: fails closed and lists unpersisted dispatchJobs.resourceScopeId and dispatchResults.* for a dispatched booked call", async () => {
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

      const orderId = "ord-booked-dispatched";
      const jobId = "job-booked-001";
      const asgnId = "asgn-booked-001";
      const taskId = "task-booked-001";
      await seedBookedVoiceChain({
        callId: targetCallId,
        voiceSessionId: targetSessionId,
        orderId,
        resourceScopeId: SCOPE_ALLOWED,
        workStatus: "completed",
        orderStatus: "assigned",
        scenario: targetScenario,
      });

      // Production-shape DispatchJobRecord has NO resourceScopeId field.
      await pool.query(
        `INSERT INTO ops.phase1_dispatch_jobs (dispatch_job_id, order_id, status, created_at, updated_at, record)
         VALUES ($1, $2, 'assigned', $3, $3, $4::jsonb)`,
        [
          jobId,
          orderId,
          at(1200),
          JSON.stringify({
            dispatchJobId: jobId,
            orderId,
            status: "assigned",
            mode: "auto",
            latestEtaMinutes: 5,
            createdAt: at(1200),
            updatedAt: at(1200),
          }),
        ],
      );
      await pool.query(
        `INSERT INTO ops.phase1_dispatch_attempts (attempt_id, dispatch_job_id, order_id, sequence, outcome, created_at, record)
         VALUES ($1, $2, $3, 1, 'assigned', $4, $5::jsonb)`,
        [
          randomUUID(),
          jobId,
          orderId,
          at(1250),
          JSON.stringify({
            attemptId: "att-1",
            dispatchJobId: jobId,
            orderId,
            sequence: 1,
            outcome: "assigned",
            reasonCode: null,
            createdAt: at(1250),
          }),
        ],
      );

      // Insert active assignment + driver task + matching reservations inside one tx (V0090/V0091).
      const tx = await pool.connect();
      try {
        await tx.query("BEGIN");
        await tx.query(
          `INSERT INTO ops.phase1_dispatch_assignments (assignment_id, dispatch_job_id, order_id, task_id, status, created_at, updated_at, record)
           VALUES ($1, $2, $3, $4, 'assigned', $5, $5, $6::jsonb)`,
          [
            asgnId,
            jobId,
            orderId,
            taskId,
            at(1300),
            JSON.stringify({
              assignmentId: asgnId,
              dispatchJobId: jobId,
              orderId,
              taskId,
              driverId: DRIVER_APPROVED,
              vehicleId: VEHICLE_APPROVED,
              status: "assigned",
              bookingQualification: { resourceScopeId: SCOPE_ALLOWED },
            }),
          ],
        );
        const groupId = randomUUID();
        await tx.query(
          `INSERT INTO ops.dispatch_resource_reservations (resource_type, resource_id, order_id, assignment_id, reservation_group_id, status)
           VALUES ('driver', $1, $2, $3, $4, 'held'), ('vehicle', $5, $2, $3, $4, 'held')`,
          [DRIVER_APPROVED, orderId, asgnId, groupId, VEHICLE_APPROVED],
        );
        await tx.query(
          `INSERT INTO ops.phase1_driver_tasks (task_id, order_id, dispatch_job_id, assignment_id, status, created_at, updated_at, record)
           VALUES ($1, $2, $3, $4, 'pending_acceptance', $5, $5, $6::jsonb)`,
          [
            taskId,
            orderId,
            jobId,
            asgnId,
            at(1300),
            JSON.stringify({
              taskId,
              orderId,
              dispatchJobId: jobId,
              assignmentId: asgnId,
              driverId: DRIVER_APPROVED,
              vehicleId: VEHICLE_APPROVED,
              status: "pending_acceptance",
              bookingQualification: { resourceScopeId: SCOPE_ALLOWED },
            }),
          ],
        );
        await tx.query("COMMIT");
      } finally {
        tx.release();
      }

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(1);
      expect(exp.json.status).toBe("missing_persisted_fields");
      expect(exp.json.error).toBe("missing_persisted_fields");
      expect(exp.json.missing_persisted_fields).toEqual(
        expect.arrayContaining([
          "batches[].calls[].dispatchJobs[].resourceScopeId",
          "batches[].calls[].dispatchResults.assignmentId",
          "batches[].calls[].dispatchResults.dispatchJobId",
          "batches[].calls[].dispatchResults.driverId",
          "batches[].calls[].dispatchResults.orderId",
          "batches[].calls[].dispatchResults.round",
          "batches[].calls[].dispatchResults.status",
          "batches[].calls[].dispatchResults.taskId",
          "batches[].calls[].dispatchResults.vehicleId",
        ]),
      );
      expect(existsSync(fx.outputPath)).toBe(false);
      expect(exp.stdout).not.toContain(dbName);
    });

    it("negative 1 (unapproved driver/vehicle): exports rogue assignment and task faithfully and reconciler fails isolation", async () => {
      const fx = createScenarioFixture();
      for (const call of fx.calls) {
        await seedVoiceSession(call.call_id);
      }
      const targetCallId = fx.calls[0]!.call_id;
      const orderId = "ord-rogue-drv";
      const jobId = "job-rogue-drv";
      const asgnId = "asgn-rogue-drv";
      const taskId = "task-rogue-drv";

      await seedOrder({
        orderId,
        callId: targetCallId,
        voiceSessionId: null,
        voiceIntentId: null,
        customerConfirmationId: null,
        resourceScopeId: SCOPE_ALLOWED,
        status: "assigned",
        createdAt: at(1000),
      });

      const tx = await pool.connect();
      try {
        await tx.query("BEGIN");
        await tx.query(
          `INSERT INTO ops.phase1_dispatch_assignments (assignment_id, dispatch_job_id, order_id, task_id, status, created_at, updated_at, record)
           VALUES ($1, $2, $3, $4, 'assigned', $5, $5, $6::jsonb)`,
          [
            asgnId,
            jobId,
            orderId,
            taskId,
            at(1300),
            JSON.stringify({
              assignmentId: asgnId,
              dispatchJobId: jobId,
              orderId,
              taskId,
              driverId: DRIVER_UNAPPROVED,
              vehicleId: VEHICLE_UNAPPROVED,
              status: "assigned",
              bookingQualification: { resourceScopeId: SCOPE_ALLOWED },
            }),
          ],
        );
        const groupId = randomUUID();
        await tx.query(
          `INSERT INTO ops.dispatch_resource_reservations (resource_type, resource_id, order_id, assignment_id, reservation_group_id, status)
           VALUES ('driver', $1, $2, $3, $4, 'held'), ('vehicle', $5, $2, $3, $4, 'held')`,
          [DRIVER_UNAPPROVED, orderId, asgnId, groupId, VEHICLE_UNAPPROVED],
        );
        await tx.query(
          `INSERT INTO ops.phase1_driver_tasks (task_id, order_id, dispatch_job_id, assignment_id, status, created_at, updated_at, record)
           VALUES ($1, $2, $3, $4, 'pending_acceptance', $5, $5, $6::jsonb)`,
          [
            taskId,
            orderId,
            jobId,
            asgnId,
            at(1300),
            JSON.stringify({
              taskId,
              orderId,
              dispatchJobId: jobId,
              assignmentId: asgnId,
              driverId: DRIVER_UNAPPROVED,
              vehicleId: VEHICLE_UNAPPROVED,
              status: "pending_acceptance",
              bookingQualification: { resourceScopeId: SCOPE_ALLOWED },
            }),
          ],
        );
        await tx.query("COMMIT");
      } finally {
        tx.release();
      }

      const exp = await fx.runExporter(testDbUrl);
      expect(exp.code).toBe(0);
      expect(exp.json.counts).toMatchObject({
        dispatch_assignments: 1,
        driver_tasks: 1,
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

    it("negative 2 (out-of-scope order & unattributed order with callId=null): includes both in scope_orders and reconciler fails", async () => {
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

    it("negative 3 (duplicate orders for the same call): preserves both orders without deduplication and reconciler fails", async () => {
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

    it("negative 4 (missing dispatch records): exports empty dispatch arrays without defaults and reconciler fails", async () => {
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
        dispatch_results: 0,
        dispatch_assignments: 0,
        driver_tasks: 0,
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

    it("negative 5 (concurrent write during export): REPEATABLE READ READ ONLY snapshot excludes mid-export commits and blocks writes", async () => {
      const fx = createScenarioFixture();
      for (const call of fx.calls) {
        await seedVoiceSession(call.call_id);
      }

      // Dynamic URL import keeps root tsconfig tsc --noEmit happy without a .d.mts stub.
      const exporterUrl = pathToFileURL(exporterCli).href;
      const exporterMod = (await import(exporterUrl)) as {
        parseCli: (argv: string[]) => unknown;
        loadAndVerifyInputs: (
          cli: unknown,
          env: NodeJS.ProcessEnv,
        ) => unknown;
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

              // Commit a brand-new order on a SEPARATE connection strictly after snapshot anchor.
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
            },
          },
        },
      );

      expect(readOnlySqlState).toBe("25006");
      expect(readback.scope_orders).toEqual([]);
      expect(counts.scope_orders).toBe(0);

      // Confirm the concurrent write really committed and is visible to a subsequent snapshot.
      const afterExp = await fx.runExporter(testDbUrl);
      expect(afterExp.code).toBe(0);
      expect(afterExp.json.counts).toMatchObject({ scope_orders: 1 });
    });
  },
);
