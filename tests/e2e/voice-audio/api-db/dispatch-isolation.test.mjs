import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  DISPATCH_ISOLATION_SCHEMA_VERSION,
  DISPATCH_ISOLATION_SQL,
  DispatchIsolationError,
  assertDispatchIsolationAcceptance,
  assertDispatchIsolationPassed,
  createComposeDispatchIsolationHook,
  evaluateFullTableSnapshot,
  expectedRunDatabaseName,
  freezePreCallAllowlist,
  verifyPostCallDispatchIsolation,
} from "./dispatch-isolation.mjs";

const CANDIDATE_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const RUN_ID_A = "11111111-1111-4111-8111-111111111111";
const DB_NAME_A = `voice_audio_${RUN_ID_A.replaceAll("-", "")}`;
const DB_OID_A = "16384";
const RUN_ID_B = "22222222-2222-4222-8222-222222222222";
const DB_NAME_B = `voice_audio_${RUN_ID_B.replaceAll("-", "")}`;
const DB_OID_B = "16385";

const FIXTURE_A = {
  runId: RUN_ID_A,
  scopeId: "scope-alpha-secret-token",
  driverId: "driver-alpha-secret-token",
  vehicleId: "vehicle-alpha-secret-token",
  providerAccountId: "provider-alpha",
  lineBindingId: "line-alpha",
};

const FIXTURE_B = {
  runId: RUN_ID_B,
  scopeId: "scope-beta-secret-token",
  driverId: "driver-beta-secret-token",
  vehicleId: "vehicle-beta-secret-token",
  providerAccountId: "provider-beta",
  lineBindingId: "line-beta",
};

const CALL_A = {
  callBinding: "sip-call-alpha-secret@isolated",
  voiceSessionId: "session-alpha-secret-uuid",
  callId: "crm-call-alpha-secret",
  providerCallId: "provider-channel-alpha-secret",
  orderId: "order-alpha-secret-id",
  dispatchJobId: "job-alpha-secret-id",
};

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-iso-unit-"));
  tempDirs.push(dir);
  return dir;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function makeBlankSnapshot(fixture = FIXTURE_A) {
  return {
    sessions: [],
    callLegs: [],
    crmCallSessions: [],
    resourceScopes: [
      {
        scope_id: fixture.scopeId,
        brand_id: "brand-alpha",
        status: "active",
      },
    ],
    registryDrivers: [
      { driver_id: fixture.driverId, record_driver_id: fixture.driverId },
    ],
    registryVehicles: [
      { vehicle_id: fixture.vehicleId, record_vehicle_id: fixture.vehicleId },
    ],
    orders: [],
    jobs: [],
    assignments: [],
    tasks: [],
  };
}

function makeConsentSnapshot(
  fixture = FIXTURE_A,
  call = CALL_A,
  createdUs = "2000000",
  { sessionOverrides = {}, crmOverrides = {} } = {},
) {
  return {
    sessions: [
      {
        voice_session_id: call.voiceSessionId,
        call_id: call.callId,
        provider_account_id: fixture.providerAccountId,
        provider_call_id: call.providerCallId,
        resource_scope_id: fixture.scopeId,
        line_binding_id: fixture.lineBindingId,
        dialog_state: "closed",
        media_state: "ended",
        created_at_epoch_us: createdUs,
        ...sessionOverrides,
      },
    ],
    callLegs: [
      {
        voice_session_id: call.voiceSessionId,
        provider_account_id: fixture.providerAccountId,
        provider_leg_id: call.providerCallId,
        leg_role: "inbound_carrier",
        started_at_epoch_us: createdUs,
        ended_at_epoch_us: createdUs,
      },
    ],
    crmCallSessions: [
      {
        call_id: call.callId,
        status: "closed",
        record_status: "closed",
        linked_order_id: null,
        record_linked_order_id: null,
        voice_session_id: call.voiceSessionId,
        record_voice_session_id: call.voiceSessionId,
        record_call_id: call.callId,
        ...crmOverrides,
      },
    ],
    resourceScopes: [
      {
        scope_id: fixture.scopeId,
        brand_id: "brand-alpha",
        status: "active",
      },
    ],
    registryDrivers: [
      { driver_id: fixture.driverId, record_driver_id: fixture.driverId },
    ],
    registryVehicles: [
      { vehicle_id: fixture.vehicleId, record_vehicle_id: fixture.vehicleId },
    ],
    orders: [
      {
        order_id: call.orderId,
        call_id: call.callId,
        record_order_id: call.orderId,
        record_call_id: call.callId,
        actor_voice_session_id: call.voiceSessionId,
        has_top_scope: true,
        top_scope_type: "string",
        top_scope: fixture.scopeId,
        has_qual_scope: true,
        qual_scope_type: "string",
        qual_scope: fixture.scopeId,
      },
    ],
    jobs: [
      {
        dispatch_job_id: call.dispatchJobId,
        order_id: call.orderId,
        record_dispatch_job_id: call.dispatchJobId,
        record_order_id: call.orderId,
        has_top_scope: false,
        top_scope_type: null,
        top_scope: null,
        has_qual_scope: false,
        qual_scope_type: null,
        qual_scope: null,
      },
    ],
    assignments: [
      {
        assignment_id: "assign-1",
        dispatch_job_id: call.dispatchJobId,
        order_id: call.orderId,
        task_id: "task-1",
        record_assignment_id: "assign-1",
        record_dispatch_job_id: call.dispatchJobId,
        record_order_id: call.orderId,
        record_task_id: "task-1",
        driver_id_type: "string",
        driver_id: fixture.driverId,
        vehicle_id_type: "string",
        vehicle_id: fixture.vehicleId,
        has_top_scope: false,
        top_scope_type: null,
        top_scope: null,
        has_qual_scope: true,
        qual_scope_type: "string",
        qual_scope: fixture.scopeId,
      },
    ],
    tasks: [
      {
        task_id: "task-1",
        order_id: call.orderId,
        dispatch_job_id: call.dispatchJobId,
        assignment_id: "assign-1",
        record_task_id: "task-1",
        record_order_id: call.orderId,
        record_dispatch_job_id: call.dispatchJobId,
        record_assignment_id: "assign-1",
        driver_id_type: "string",
        driver_id: fixture.driverId,
        vehicle_id_type: "string",
        vehicle_id: fixture.vehicleId,
        has_top_scope: false,
        top_scope_type: null,
        top_scope: null,
        has_qual_scope: true,
        qual_scope_type: "string",
        qual_scope: fixture.scopeId,
      },
    ],
  };
}

function makeRefusalSnapshot(
  fixture = FIXTURE_A,
  call = CALL_A,
  createdUs = "2000000",
  { sessionOverrides = {}, crmOverrides = {} } = {},
) {
  return {
    ...makeBlankSnapshot(fixture),
    sessions: [
      {
        voice_session_id: call.voiceSessionId,
        call_id: call.callId,
        provider_account_id: fixture.providerAccountId,
        provider_call_id: call.providerCallId,
        resource_scope_id: fixture.scopeId,
        line_binding_id: fixture.lineBindingId,
        dialog_state: "closed",
        media_state: "ended",
        created_at_epoch_us: createdUs,
        ...sessionOverrides,
      },
    ],
    callLegs: [
      {
        voice_session_id: call.voiceSessionId,
        provider_account_id: fixture.providerAccountId,
        provider_leg_id: call.providerCallId,
        leg_role: "inbound_carrier",
        started_at_epoch_us: createdUs,
        ended_at_epoch_us: createdUs,
      },
    ],
    crmCallSessions: [
      {
        call_id: call.callId,
        status: "closed",
        record_status: "closed",
        linked_order_id: null,
        record_linked_order_id: null,
        voice_session_id: call.voiceSessionId,
        record_voice_session_id: call.voiceSessionId,
        record_call_id: call.callId,
        ...crmOverrides,
      },
    ],
  };
}

function makeFakeDatabase({
  databaseName = DB_NAME_A,
  databaseOid = DB_OID_A,
  snapshot = makeBlankSnapshot(),
  clockSequence = ["1000000", "1000500", "3000000"],
  usePoolStyle = false,
} = {}) {
  const queries = [];
  let clockIndex = 0;
  let currentSnapshot = snapshot;
  let currentDbName = databaseName;
  let currentDbOid = databaseOid;

  const execQuery = async (sql) => {
    queries.push(sql);
    if (
      sql === DISPATCH_ISOLATION_SQL.setReadOnlyTx ||
      sql === DISPATCH_ISOLATION_SQL.beginReadOnlyTx ||
      sql === "COMMIT" ||
      sql === "ROLLBACK"
    ) {
      return { rows: [] };
    }
    if (sql === DISPATCH_ISOLATION_SQL.databaseIdentity) {
      const epoch =
        clockSequence[Math.min(clockIndex, clockSequence.length - 1)];
      clockIndex += 1;
      return {
        rows: [
          {
            database_name: currentDbName,
            database_oid: currentDbOid,
            db_epoch_us: epoch,
            db_iso: "2026-12-26T22:00:00.000000Z",
          },
        ],
      };
    }
    if (sql === DISPATCH_ISOLATION_SQL.sessions) {
      return { rows: structuredClone(currentSnapshot.sessions) };
    }
    if (sql === DISPATCH_ISOLATION_SQL.callLegs) {
      return { rows: structuredClone(currentSnapshot.callLegs) };
    }
    if (sql === DISPATCH_ISOLATION_SQL.crmCallSessions) {
      return { rows: structuredClone(currentSnapshot.crmCallSessions) };
    }
    if (sql === DISPATCH_ISOLATION_SQL.resourceScopes) {
      return { rows: structuredClone(currentSnapshot.resourceScopes) };
    }
    if (sql === DISPATCH_ISOLATION_SQL.registryDrivers) {
      return { rows: structuredClone(currentSnapshot.registryDrivers) };
    }
    if (sql === DISPATCH_ISOLATION_SQL.registryVehicles) {
      return { rows: structuredClone(currentSnapshot.registryVehicles) };
    }
    if (sql === DISPATCH_ISOLATION_SQL.orders) {
      return { rows: structuredClone(currentSnapshot.orders) };
    }
    if (sql === DISPATCH_ISOLATION_SQL.jobs) {
      return { rows: structuredClone(currentSnapshot.jobs) };
    }
    if (sql === DISPATCH_ISOLATION_SQL.assignments) {
      return { rows: structuredClone(currentSnapshot.assignments) };
    }
    if (sql === DISPATCH_ISOLATION_SQL.tasks) {
      return { rows: structuredClone(currentSnapshot.tasks) };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  };

  const database = usePoolStyle
    ? {
        async connect() {
          return {
            query: execQuery,
            release() {},
          };
        },
      }
    : {
        async withTransaction(fn) {
          return fn({ query: execQuery });
        },
      };

  return {
    database,
    queries,
    setSnapshot(next) {
      currentSnapshot = next;
    },
    setIdentity(nextName, nextOid) {
      currentDbName = nextName;
      currentDbOid = nextOid;
    },
  };
}

function assertNoRawSecrets(value, forbidden) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of forbidden) {
    assert.equal(
      text.includes(secret),
      false,
      `Expected de-identified output to exclude raw identifier: ${secret}`,
    );
  }
}

const ALL_FORBIDDEN_RAW = [
  RUN_ID_A,
  DB_NAME_A,
  DB_OID_A,
  RUN_ID_B,
  DB_NAME_B,
  DB_OID_B,
  FIXTURE_A.scopeId,
  FIXTURE_A.driverId,
  FIXTURE_A.vehicleId,
  FIXTURE_B.scopeId,
  FIXTURE_B.driverId,
  FIXTURE_B.vehicleId,
  CALL_A.callBinding,
  CALL_A.voiceSessionId,
  CALL_A.callId,
  CALL_A.providerCallId,
  CALL_A.orderId,
  CALL_A.dispatchJobId,
];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      chmodSync(join(dir, "allowlist.json"), 0o600);
    } catch {
      // May not exist or may be a symlink.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("DISPATCH_ISOLATION_SQL static audit", () => {
  test("every SQL statement is read-only and full-table queries have no WHERE pre-filter", () => {
    const forbiddenWrite =
      /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|COPY|VACUUM|MERGE)\b/i;
    for (const [key, sql] of Object.entries(DISPATCH_ISOLATION_SQL)) {
      assert.equal(
        forbiddenWrite.test(sql),
        false,
        `SQL ${key} must be read-only`,
      );
    }

    const unfilteredKeys = [
      "sessions",
      "callLegs",
      "crmCallSessions",
      "resourceScopes",
      "registryDrivers",
      "registryVehicles",
      "orders",
      "jobs",
      "assignments",
      "tasks",
    ];
    for (const key of unfilteredKeys) {
      assert.equal(
        /\bWHERE\b/i.test(DISPATCH_ISOLATION_SQL[key]),
        false,
        `SQL ${key} must not pre-filter with WHERE`,
      );
    }
  });
});

describe("expectedRunDatabaseName", () => {
  test("derives voice_audio_<hex32> and rejects malformed run IDs", () => {
    assert.equal(expectedRunDatabaseName(RUN_ID_A), DB_NAME_A);
    assert.throws(
      () => expectedRunDatabaseName("not-a-uuid"),
      (err) =>
        err instanceof DispatchIsolationError && err.code === "invalid_run_id",
    );
    assert.throws(
      () =>
        expectedRunDatabaseName(
          "aaaaaaaa-1111-4111-8111-111111111111".toUpperCase(),
        ),
      (err) => err.code === "invalid_run_id",
    );
  });
});

describe("freezePreCallAllowlist", () => {
  test("freezes immutable mode-0o400 allowlist and emits de-identified receipt", async () => {
    const dir = makeTempDir();
    const allowlistPath = join(dir, "allowlist.json");
    const preReceiptPath = join(dir, "precall.json");
    const fake = makeFakeDatabase({ usePoolStyle: true });

    const { receipt, handle } = await freezePreCallAllowlist({
      run: {
        runId: RUN_ID_A,
        database: fake.database,
        connectionString: `postgresql://postgres@127.0.0.1:5432/${DB_NAME_A}`,
      },
      fixture: FIXTURE_A,
      candidateSha: CANDIDATE_SHA,
      callBinding: CALL_A.callBinding,
      allowlistPath,
      publicReceiptPath: preReceiptPath,
    });

    assert.equal(receipt.schemaVersion, DISPATCH_ISOLATION_SCHEMA_VERSION);
    assert.equal(receipt.phase, "precall");
    assert.equal(receipt.candidateSha, CANDIDATE_SHA);
    assert.equal(receipt.runIdSha256, sha256(RUN_ID_A));
    assert.equal(receipt.databaseNameSha256, sha256(DB_NAME_A));
    assert.equal(receipt.databaseOidSha256, sha256(DB_OID_A));
    assert.equal(receipt.callBindingSha256, sha256(CALL_A.callBinding));
    assert.equal(receipt.scopeIdSha256, sha256(FIXTURE_A.scopeId));
    assert.equal(receipt.driverIdSha256, sha256(FIXTURE_A.driverId));
    assert.equal(receipt.vehicleIdSha256, sha256(FIXTURE_A.vehicleId));
    assert.equal(receipt.preparedAtDbEpochUs, "1000000");
    assert.equal(receipt.savedAtDbEpochUs, "1000500");
    assert.deepEqual(receipt.counts, {
      sessions: 0,
      callLegs: 0,
      crmCallSessions: 0,
      orders: 0,
      jobs: 0,
      assignments: 0,
      tasks: 0,
      outsideScope: 0,
      outsideDriver: 0,
      outsideVehicle: 0,
      totalScopes: 1,
      otherScopes: 0,
      totalDrivers: 1,
      otherDrivers: 0,
      totalVehicles: 1,
      otherVehicles: 0,
    });
    assert.equal(statSync(allowlistPath).mode & 0o777, 0o400);
    assert.equal(handle.allowlistPath, allowlistPath);
    assert.equal(fake.queries[0], DISPATCH_ISOLATION_SQL.beginReadOnlyTx);
    assertNoRawSecrets(receipt, [...ALL_FORBIDDEN_RAW, allowlistPath]);
  });

  test("rejects non-loopback connectionString, unrelated DB, dirty tables, and bad registry", async () => {
    const dir = makeTempDir();
    const cases = [
      {
        name: "non-loopback connection string",
        connectionString: `postgresql://postgres@db.example.com:5432/${DB_NAME_A}`,
        expected: "invalid_connection_string",
      },
      {
        name: "wrong database name in connection string",
        connectionString: `postgresql://postgres@127.0.0.1:5432/drts_fleet_platform`,
        expected: "invalid_connection_string",
      },
      {
        name: "mismatched fixture runId",
        fixture: { ...FIXTURE_A, runId: RUN_ID_B },
        expected: "fixture_run_mismatch",
      },
      {
        name: "unrelated current_database",
        databaseName: DB_NAME_B,
        expected: "database_mismatch",
      },
      {
        name: "pre-existing voice.session",
        snapshot: {
          ...makeBlankSnapshot(),
          sessions: [{ voice_session_id: "old" }],
        },
        expected: "precall_not_blank",
      },
      {
        name: "pre-existing voice leg of any role",
        snapshot: { ...makeBlankSnapshot(), callLegs: [{ leg_role: "agent" }] },
        expected: "precall_not_blank",
      },
      {
        name: "pre-existing crm call session",
        snapshot: {
          ...makeBlankSnapshot(),
          crmCallSessions: [{ call_id: "old" }],
        },
        expected: "precall_not_blank",
      },
      {
        name: "pre-existing order",
        snapshot: {
          ...makeBlankSnapshot(),
          orders: [{ order_id: "old" }],
        },
        expected: "precall_not_blank",
      },
      {
        name: "extra registry driver",
        snapshot: {
          ...makeBlankSnapshot(),
          registryDrivers: [
            {
              driver_id: FIXTURE_A.driverId,
              record_driver_id: FIXTURE_A.driverId,
            },
            {
              driver_id: FIXTURE_B.driverId,
              record_driver_id: FIXTURE_B.driverId,
            },
          ],
        },
        expected: "precall_registry_mismatch",
      },
      {
        name: "inactive scope",
        snapshot: {
          ...makeBlankSnapshot(),
          resourceScopes: [
            { scope_id: FIXTURE_A.scopeId, brand_id: "b", status: "revoked" },
          ],
        },
        expected: "precall_registry_mismatch",
      },
      {
        name: "column vs JSONB driver mismatch",
        snapshot: {
          ...makeBlankSnapshot(),
          registryDrivers: [
            { driver_id: FIXTURE_A.driverId, record_driver_id: "wrong" },
          ],
        },
        expected: "precall_registry_mismatch",
      },
      {
        name: "missing vehicle registry row",
        snapshot: { ...makeBlankSnapshot(), registryVehicles: [] },
        expected: "precall_registry_mismatch",
      },
    ];

    for (const [idx, c] of cases.entries()) {
      const fake = makeFakeDatabase({
        databaseName: c.databaseName ?? DB_NAME_A,
        snapshot: c.snapshot ?? makeBlankSnapshot(),
      });
      await assert.rejects(
        freezePreCallAllowlist({
          run: {
            runId: RUN_ID_A,
            database: fake.database,
            ...(c.connectionString
              ? { connectionString: c.connectionString }
              : {}),
          },
          fixture: c.fixture ?? FIXTURE_A,
          candidateSha: CANDIDATE_SHA,
          callBinding: CALL_A.callBinding,
          allowlistPath: join(dir, `case-${idx}.json`),
        }),
        (err) =>
          err instanceof DispatchIsolationError && err.code === c.expected,
        c.name,
      );
    }

    // Existing file and symlink must both be rejected.
    const existing = join(dir, "existing.json");
    writeFileSync(existing, "already-here", { mode: 0o600 });
    const fake = makeFakeDatabase();
    await assert.rejects(
      freezePreCallAllowlist({
        run: { runId: RUN_ID_A, database: fake.database },
        fixture: FIXTURE_A,
        candidateSha: CANDIDATE_SHA,
        callBinding: CALL_A.callBinding,
        allowlistPath: existing,
      }),
      (err) => err.code === "allowlist_already_exists",
    );

    const link = join(dir, "link.json");
    symlinkSync(existing, link);
    await assert.rejects(
      freezePreCallAllowlist({
        run: { runId: RUN_ID_A, database: fake.database },
        fixture: FIXTURE_A,
        candidateSha: CANDIDATE_SHA,
        callBinding: CALL_A.callBinding,
        allowlistPath: link,
      }),
      (err) => err.code === "allowlist_already_exists",
    );
  });
});

describe("verifyPostCallDispatchIsolation", () => {
  test("passes consent with exact 1/1/1/1 counts, control matrix 4/2/2, and de-identified output", async () => {
    const dir = makeTempDir();
    const allowlistPath = join(dir, "allowlist.json");
    const postReceiptPath = join(dir, "postcall.json");
    const fake = makeFakeDatabase({ snapshot: makeBlankSnapshot() });

    const { handle } = await freezePreCallAllowlist({
      run: { runId: RUN_ID_A, database: fake.database },
      fixture: FIXTURE_A,
      candidateSha: CANDIDATE_SHA,
      callBinding: CALL_A.callBinding,
      allowlistPath,
    });

    fake.setSnapshot(makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000"));

    const receipt = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
      publicReceiptPath: postReceiptPath,
    });

    assert.equal(receipt.passed, true);
    assert.equal(receipt.verdict, "verified_dispatch_isolated");
    assert.equal(receipt.dispatchAcceptanceEligible, true);
    assert.equal(receipt.savedBeforeSession, true);
    assert.equal(receipt.sessionMatched, true);
    assert.equal(receipt.callEnded, true);
    assert.equal(receipt.controlsVerified, true);
    assert.deepEqual(receipt.reasons, []);
    assert.deepEqual(receipt.controls, {
      own: {
        orders: 1,
        jobs: 1,
        assignments: 1,
        tasks: 1,
        outsideScope: 0,
        outsideDriver: 0,
        outsideVehicle: 0,
        otherScopes: 0,
        otherDrivers: 0,
        otherVehicles: 0,
      },
      swapScope: {
        orders: 1,
        jobs: 1,
        assignments: 1,
        tasks: 1,
        outsideScope: 4,
        outsideDriver: 0,
        outsideVehicle: 0,
        otherScopes: 1,
        otherDrivers: 0,
        otherVehicles: 0,
      },
      swapDriver: {
        orders: 1,
        jobs: 1,
        assignments: 1,
        tasks: 1,
        outsideScope: 0,
        outsideDriver: 2,
        outsideVehicle: 0,
        otherScopes: 0,
        otherDrivers: 1,
        otherVehicles: 0,
      },
      swapVehicle: {
        orders: 1,
        jobs: 1,
        assignments: 1,
        tasks: 1,
        outsideScope: 0,
        outsideDriver: 0,
        outsideVehicle: 2,
        otherScopes: 0,
        otherDrivers: 0,
        otherVehicles: 1,
      },
      swapAll: {
        orders: 1,
        jobs: 1,
        assignments: 1,
        tasks: 1,
        outsideScope: 4,
        outsideDriver: 2,
        outsideVehicle: 2,
        otherScopes: 1,
        otherDrivers: 1,
        otherVehicles: 1,
      },
    });
    assertDispatchIsolationPassed(receipt);
    assertDispatchIsolationAcceptance(receipt);
    assertNoRawSecrets(receipt, [...ALL_FORBIDDEN_RAW, allowlistPath]);
  });

  test("verifies refusal as no-dispatch and refuses to treat zero-dispatch as dispatch acceptance", async () => {
    const dir = makeTempDir();
    const allowlistPath = join(dir, "allowlist.json");
    const fake = makeFakeDatabase({ snapshot: makeBlankSnapshot() });

    const { handle } = await freezePreCallAllowlist({
      run: { runId: RUN_ID_A, database: fake.database },
      fixture: FIXTURE_A,
      candidateSha: CANDIDATE_SHA,
      callBinding: CALL_A.callBinding,
      allowlistPath,
    });

    const refusalCall = {
      callBinding: CALL_A.callBinding,
      voiceSessionId: CALL_A.voiceSessionId,
      callId: CALL_A.callId,
      providerCallId: CALL_A.providerCallId,
    };
    fake.setSnapshot(makeRefusalSnapshot(FIXTURE_A, refusalCall, "2000000"));

    const refusal = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: refusalCall,
      expectedOutcome: "refusal",
      otherFixture: FIXTURE_B,
    });

    assert.equal(refusal.passed, true);
    assert.equal(refusal.verdict, "verified_refusal_no_dispatch");
    assert.equal(refusal.dispatchAcceptanceEligible, false);
    assert.deepEqual(refusal.controls.swapScope, {
      orders: 0,
      jobs: 0,
      assignments: 0,
      tasks: 0,
      outsideScope: 0,
      outsideDriver: 0,
      outsideVehicle: 0,
      otherScopes: 1,
      otherDrivers: 0,
      otherVehicles: 0,
    });
    assertDispatchIsolationPassed(refusal);
    assert.throws(
      () => assertDispatchIsolationAcceptance(refusal),
      (err) => err.code === "zero_dispatch_not_acceptance",
    );

    // Asking for consent on zero-dispatch database MUST reject.
    const wrongOutcome = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(wrongOutcome.passed, false);
    assert.ok(wrongOutcome.reasons.includes("zero_dispatch_not_acceptance"));
  });

  test("rejects late save, swapped DB/OID, cross-call, seed collision, tamper, writable file, symlink, and backfill", async () => {
    const dir = makeTempDir();
    const allowlistPath = join(dir, "allowlist.json");
    const fake = makeFakeDatabase({ snapshot: makeBlankSnapshot() });

    const { handle } = await freezePreCallAllowlist({
      run: { runId: RUN_ID_A, database: fake.database },
      fixture: FIXTURE_A,
      candidateSha: CANDIDATE_SHA,
      callBinding: CALL_A.callBinding,
      allowlistPath,
    });

    // Late save: equal timestamp and strictly earlier session created_at.
    for (const createdUs of ["1000500", "1000499"]) {
      fake.setSnapshot(makeConsentSnapshot(FIXTURE_A, CALL_A, createdUs));
      const res = await verifyPostCallDispatchIsolation({
        run: { runId: RUN_ID_A, database: fake.database },
        handle,
        candidateSha: CANDIDATE_SHA,
        call: CALL_A,
        expectedOutcome: "consent",
        otherFixture: FIXTURE_B,
      });
      assert.equal(res.passed, false);
      assert.equal(res.savedBeforeSession, false);
      assert.ok(res.reasons.includes("allowlist_saved_after_session_created"));
    }

    // Swapped DB OID (same name, recreated DB).
    fake.setSnapshot(makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000"));
    fake.setIdentity(DB_NAME_A, DB_OID_B);
    const oidRes = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(oidRes.passed, false);
    assert.ok(oidRes.reasons.includes("database_oid_mismatch"));

    // Swapped DB name.
    fake.setIdentity(DB_NAME_B, DB_OID_A);
    const dbRes = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(dbRes.passed, false);
    assert.ok(dbRes.reasons.includes("database_mismatch"));
    fake.setIdentity(DB_NAME_A, DB_OID_A);

    // Cross-call & candidate SHA mismatch.
    const crossCall = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: OTHER_SHA,
      call: {
        ...CALL_A,
        callBinding: "other-call",
        providerCallId: "other-ch",
      },
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(crossCall.passed, false);
    assert.ok(crossCall.reasons.includes("candidate_sha_mismatch"));
    assert.ok(crossCall.reasons.includes("call_binding_mismatch"));
    assert.ok(crossCall.reasons.includes("cross_call_mismatch"));

    // Seed collision with peer fixture.
    for (const collision of [
      { ...FIXTURE_B, runId: FIXTURE_A.runId },
      { ...FIXTURE_B, scopeId: FIXTURE_A.scopeId },
      { ...FIXTURE_B, driverId: FIXTURE_A.driverId },
      { ...FIXTURE_B, vehicleId: FIXTURE_A.vehicleId },
    ]) {
      const colRes = await verifyPostCallDispatchIsolation({
        run: { runId: RUN_ID_A, database: fake.database },
        handle,
        candidateSha: CANDIDATE_SHA,
        call: CALL_A,
        expectedOutcome: "consent",
        otherFixture: collision,
      });
      assert.equal(colRes.passed, false);
      assert.ok(colRes.reasons.includes("seed_not_isolated"));
    }

    // Anti-backfill: post-call mutation of DB registry rows cannot pass against frozen allowlist.
    const mutated = makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000");
    mutated.registryDrivers = [
      { driver_id: FIXTURE_B.driverId, record_driver_id: FIXTURE_B.driverId },
    ];
    fake.setSnapshot(mutated);
    const backfillRes = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(backfillRes.passed, false);
    assert.ok(backfillRes.reasons.includes("registry_driver_mismatch"));
    fake.setSnapshot(makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000"));

    // Writable allowlist file.
    chmodSync(allowlistPath, 0o600);
    const writableRes = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(writableRes.passed, false);
    assert.ok(writableRes.reasons.includes("allowlist_not_readonly"));

    // Tampered allowlist bytes (still mode 0o400).
    writeFileSync(allowlistPath, JSON.stringify({ tampered: true }));
    chmodSync(allowlistPath, 0o400);
    const tamperedRes = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(tamperedRes.passed, false);
    assert.ok(tamperedRes.reasons.includes("allowlist_hash_mismatch"));

    // Deleted allowlist file.
    chmodSync(allowlistPath, 0o600);
    unlinkSync(allowlistPath);
    const missingRes = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(missingRes.passed, false);
    assert.ok(missingRes.reasons.includes("allowlist_missing"));

    // Symlink replacement.
    const decoy = join(dir, "decoy.json");
    writeFileSync(decoy, "{}", { mode: 0o400 });
    symlinkSync(decoy, allowlistPath);
    const symlinkRes = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(symlinkRes.passed, false);
    assert.ok(symlinkRes.reasons.includes("allowlist_not_regular_file"));
  });

  test("rejects every row-level anomaly: orphans, missing values, contradictions, duplicates, foreign rows", async () => {
    const cases = [
      {
        name: "orphan job",
        mutate(s) {
          s.jobs.push({
            dispatch_job_id: "orphan-job",
            order_id: "missing-order",
            record_dispatch_job_id: "orphan-job",
            record_order_id: "missing-order",
            has_top_scope: false,
            has_qual_scope: false,
          });
        },
        check(r) {
          assert.equal(r.anomalies.orphanJobs, 1);
          assert.equal(r.counts.outsideScope, 1);
          assert.ok(r.reasons.includes("orphan_record_detected"));
        },
      },
      {
        name: "order missing scope hits order and job (outsideScope=2)",
        mutate(s) {
          s.orders[0].has_top_scope = false;
          s.orders[0].top_scope = null;
          s.orders[0].has_qual_scope = false;
          s.orders[0].qual_scope = null;
        },
        check(r) {
          assert.equal(r.anomalies.missingOrderScope, 1);
          assert.equal(r.counts.outsideScope, 2);
          assert.ok(r.reasons.includes("missing_field_detected"));
        },
      },
      {
        name: "contradictory top vs qualification scope on order",
        mutate(s) {
          s.orders[0].qual_scope = FIXTURE_B.scopeId;
        },
        check(r) {
          assert.equal(r.anomalies.conflictingOrderFields, 1);
          assert.equal(r.counts.outsideScope, 2);
          assert.ok(r.reasons.includes("conflicting_field_detected"));
        },
      },
      {
        name: "unexpected conflicting scope on job",
        mutate(s) {
          s.jobs[0].has_top_scope = true;
          s.jobs[0].top_scope_type = "string";
          s.jobs[0].top_scope = FIXTURE_B.scopeId;
        },
        check(r) {
          assert.equal(r.anomalies.conflictingJobFields, 1);
          assert.equal(r.counts.outsideScope, 1);
        },
      },
      {
        name: "task driver changed to foreign driver (outsideDriver=1)",
        mutate(s) {
          s.tasks[0].driver_id = FIXTURE_B.driverId;
        },
        check(r) {
          assert.equal(r.counts.outsideDriver, 1);
          assert.ok(r.reasons.includes("outside_driver_detected"));
          assert.ok(r.reasons.includes("conflicting_field_detected"));
        },
      },
      {
        name: "missing vehicle on assignment",
        mutate(s) {
          s.assignments[0].vehicle_id_type = "null";
          s.assignments[0].vehicle_id = null;
        },
        check(r) {
          assert.equal(r.anomalies.missingAssignmentVehicle, 1);
          assert.equal(r.counts.outsideVehicle, 1);
          assert.ok(r.reasons.includes("missing_field_detected"));
        },
      },
      {
        name: "non-string driver type on task",
        mutate(s) {
          s.tasks[0].driver_id_type = "number";
          s.tasks[0].driver_id = "123";
        },
        check(r) {
          assert.equal(r.anomalies.missingTaskDriver, 1);
          assert.equal(r.counts.outsideDriver, 1);
        },
      },
      {
        name: "column order_id vs record orderId mismatch",
        mutate(s) {
          s.orders[0].record_order_id = "other-order";
        },
        check(r) {
          assert.equal(r.anomalies.conflictingOrderFields, 1);
          assert.ok(r.reasons.includes("conflicting_field_detected"));
        },
      },
      {
        name: "duplicate order ID",
        mutate(s) {
          s.orders.push({ ...s.orders[0] });
        },
        check(r) {
          assert.equal(r.anomalies.duplicateOrderIds, 1);
          assert.ok(r.reasons.includes("duplicate_record_detected"));
          assert.ok(r.reasons.includes("unexpected_dispatch_counts"));
        },
      },
      {
        name: "foreign registry vehicle",
        mutate(s) {
          s.registryVehicles.push({
            vehicle_id: FIXTURE_B.vehicleId,
            record_vehicle_id: FIXTURE_B.vehicleId,
          });
        },
        check(r) {
          assert.equal(r.counts.otherVehicles, 1);
          assert.ok(r.reasons.includes("registry_vehicle_mismatch"));
        },
      },
      {
        name: "order belongs to another callId",
        mutate(s) {
          s.orders[0].call_id = "foreign-call";
          s.orders[0].record_call_id = "foreign-call";
        },
        check(r) {
          assert.equal(r.anomalies.unlinkedOrderRows, 1);
          assert.ok(r.reasons.includes("order_linkage_mismatch"));
        },
      },
    ];

    for (const [idx, c] of cases.entries()) {
      const dir = makeTempDir();
      const allowlistPath = join(dir, "allowlist.json");
      const fake = makeFakeDatabase({ snapshot: makeBlankSnapshot() });
      const { handle } = await freezePreCallAllowlist({
        run: { runId: RUN_ID_A, database: fake.database },
        fixture: FIXTURE_A,
        candidateSha: CANDIDATE_SHA,
        callBinding: CALL_A.callBinding,
        allowlistPath,
      });
      const snapshot = makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000");
      c.mutate(snapshot);
      fake.setSnapshot(snapshot);
      const res = await verifyPostCallDispatchIsolation({
        run: { runId: RUN_ID_A, database: fake.database },
        handle,
        candidateSha: CANDIDATE_SHA,
        call: CALL_A,
        expectedOutcome: "consent",
        otherFixture: FIXTURE_B,
      });
      assert.equal(res.passed, false, `Case ${idx} (${c.name}) must fail`);
      c.check(res);
    }
  });

  test("evaluateFullTableSnapshot detects broken assignment/task orphan links directly", () => {
    const s = makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000");
    s.assignments[0].task_id = "nonexistent-task";
    s.assignments[0].record_task_id = "nonexistent-task";
    const ev = evaluateFullTableSnapshot(s, FIXTURE_A);
    assert.equal(ev.anomalies.orphanAssignments, 1);
    assert.equal(ev.anomalies.conflictingTaskFields, 1);
  });

  test("rejects missing peer fixture and enforces control matrix in assertDispatchIsolationAcceptance", async () => {
    const dir = makeTempDir();
    const allowlistPath = join(dir, "allowlist.json");
    const fake = makeFakeDatabase({ snapshot: makeBlankSnapshot() });

    const { handle } = await freezePreCallAllowlist({
      run: { runId: RUN_ID_A, database: fake.database },
      fixture: FIXTURE_A,
      candidateSha: CANDIDATE_SHA,
      callBinding: CALL_A.callBinding,
      allowlistPath,
    });

    // Consent without otherFixture must reject.
    fake.setSnapshot(makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000"));
    const consentNoPeer = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
    });
    assert.equal(consentNoPeer.passed, false);
    assert.equal(consentNoPeer.verdict, "rejected");
    assert.equal(consentNoPeer.dispatchAcceptanceEligible, false);
    assert.equal(consentNoPeer.controlsVerified, false);
    assert.equal(consentNoPeer.controls, null);
    assert.ok(consentNoPeer.reasons.includes("missing_peer_fixture"));
    assert.throws(
      () => assertDispatchIsolationPassed(consentNoPeer),
      (err) => err.code === "missing_peer_fixture",
    );
    assert.throws(
      () => assertDispatchIsolationAcceptance(consentNoPeer),
      (err) => err.code === "missing_peer_fixture",
    );

    // Refusal without otherFixture must reject.
    const refusalCall = {
      callBinding: CALL_A.callBinding,
      voiceSessionId: CALL_A.voiceSessionId,
      callId: CALL_A.callId,
      providerCallId: CALL_A.providerCallId,
    };
    fake.setSnapshot(makeRefusalSnapshot(FIXTURE_A, refusalCall, "2000000"));
    const refusalNoPeer = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: refusalCall,
      expectedOutcome: "refusal",
    });
    assert.equal(refusalNoPeer.passed, false);
    assert.equal(refusalNoPeer.controlsVerified, false);
    assert.ok(refusalNoPeer.reasons.includes("missing_peer_fixture"));

    // Crafted consent receipt missing controls or with wrong 4/2/2 matrix must fail acceptance.
    fake.setSnapshot(makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000"));
    const valid = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.throws(
      () => assertDispatchIsolationAcceptance({ ...valid, controls: null }),
      (err) => err.code === "missing_peer_fixture",
    );
    assert.throws(
      () =>
        assertDispatchIsolationAcceptance({
          ...valid,
          controlsVerified: true,
          controls: {
            ...valid.controls,
            swapScope: { ...valid.controls.swapScope, outsideScope: 3 },
          },
        }),
      (err) => err.code === "control_matrix_mismatch",
    );
  });

  test("accepts a single ended inbound carrier with an open session and rejects false hangups", async () => {
    const fake = makeFakeDatabase();
    const run = { runId: RUN_ID_A, database: fake.database };
    const { handle } = await freezePreCallAllowlist({
      run,
      fixture: FIXTURE_A,
      candidateSha: CANDIDATE_SHA,
      callBinding: CALL_A.callBinding,
      allowlistPath: join(makeTempDir(), "carrier.json"),
    });
    const verify = async (snapshot) => {
      fake.setSnapshot(snapshot);
      return verifyPostCallDispatchIsolation({
        run,
        handle,
        candidateSha: CANDIDATE_SHA,
        call: CALL_A,
        expectedOutcome: "consent",
        otherFixture: FIXTURE_B,
      });
    };
    const open = makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000", {
      sessionOverrides: { dialog_state: "admitted", media_state: "active" },
      crmOverrides: { status: "active", record_status: "active" },
    });
    const [leg] = open.callLegs;
    const other = { ...leg, leg_role: "agent", provider_leg_id: "agent-leg" };
    for (const callLegs of [[leg], [other, leg]]) {
      const ok = await verify({ ...open, callLegs });
      assert.equal(ok.passed, true);
      assert.equal(ok.callEnded, true);
      assertDispatchIsolationAcceptance(ok);
    }
    for (const callLegs of [
      [],
      [other],
      [leg, leg],
      [leg, { ...leg, provider_leg_id: "other" }],
      ...[
        { provider_account_id: "other" },
        { voice_session_id: "other" },
        { provider_leg_id: "other" },
        { ended_at_epoch_us: null },
        { started_at_epoch_us: null },
        { ended_at_epoch_us: "1999999" },
        { ended_at_epoch_us: "2000000.5" },
      ].map((m) => [{ ...leg, ...m }]),
    ]) {
      for (const snapshot of [open, makeConsentSnapshot()]) {
        const result = await verify({ ...snapshot, callLegs });
        assert.equal(result.passed, false);
        assert.equal(result.callEnded, false);
        assert.equal(result.dispatchAcceptanceEligible, false);
        assert.ok(result.reasons.includes("call_not_ended"));
      }
    }
  });

  test("rejects active/half-closed calls and CRM status drift while allowing closed voice.session with active CRM row", async () => {
    const dir = makeTempDir();
    const allowlistPath = join(dir, "allowlist.json");
    const fake = makeFakeDatabase({ snapshot: makeBlankSnapshot() });

    const { handle } = await freezePreCallAllowlist({
      run: { runId: RUN_ID_A, database: fake.database },
      fixture: FIXTURE_A,
      candidateSha: CANDIDATE_SHA,
      callBinding: CALL_A.callBinding,
      allowlistPath,
    });

    // Active call + non-contract CRM status in_progress must reject.
    fake.setSnapshot(
      makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000", {
        sessionOverrides: { dialog_state: "active", media_state: "active" },
        crmOverrides: { status: "in_progress", record_status: "in_progress" },
      }),
    );
    const activeCall = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(activeCall.passed, false);
    assert.equal(activeCall.callEnded, false);
    assert.equal(activeCall.dispatchAcceptanceEligible, false);
    assert.ok(activeCall.reasons.includes("call_not_ended"));
    assert.throws(
      () => assertDispatchIsolationAcceptance(activeCall),
      (err) => err.code === "call_not_ended",
    );

    // Half-closed session states must reject.
    for (const sessionOverrides of [
      { dialog_state: "closed", media_state: "active" },
      { dialog_state: "collecting", media_state: "ended" },
    ]) {
      fake.setSnapshot(
        makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000", { sessionOverrides }),
      );
      const halfClosed = await verifyPostCallDispatchIsolation({
        run: { runId: RUN_ID_A, database: fake.database },
        handle,
        candidateSha: CANDIDATE_SHA,
        call: CALL_A,
        expectedOutcome: "consent",
        otherFixture: FIXTURE_B,
      });
      assert.equal(halfClosed.passed, false);
      assert.equal(halfClosed.callEnded, false);
      assert.ok(halfClosed.reasons.includes("call_not_ended"));
    }

    // Closed voice.session + CRM status 'active' matches production closeSessionWithFinalizeRecording (V0148).
    fake.setSnapshot(
      makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000", {
        crmOverrides: { status: "active", record_status: "active" },
      }),
    );
    const prodClosed = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(prodClosed.passed, true);
    assert.equal(prodClosed.callEnded, true);
    assert.equal(prodClosed.dispatchAcceptanceEligible, true);

    // Closed voice.session + invalid CRM status 'in_progress' must reject.
    fake.setSnapshot(
      makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000", {
        crmOverrides: { status: "in_progress", record_status: "in_progress" },
      }),
    );
    const badCrmStatus = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(badCrmStatus.passed, false);
    assert.equal(badCrmStatus.callEnded, false);
    assert.ok(badCrmStatus.reasons.includes("call_not_ended"));

    // CRM column vs JSONB status drift must reject.
    fake.setSnapshot(
      makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000", {
        crmOverrides: { status: "closed", record_status: "active" },
      }),
    );
    const statusDrift = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(statusDrift.passed, false);
    assert.equal(statusDrift.callEnded, false);
    assert.ok(statusDrift.reasons.includes("conflicting_field_detected"));
  });

  test("validates V0088 CRM generated linked_order_id and voice_session_id linkage", async () => {
    const dir = makeTempDir();
    const allowlistPath = join(dir, "allowlist.json");
    const fake = makeFakeDatabase({ snapshot: makeBlankSnapshot() });

    const { handle } = await freezePreCallAllowlist({
      run: { runId: RUN_ID_A, database: fake.database },
      fixture: FIXTURE_A,
      candidateSha: CANDIDATE_SHA,
      callBinding: CALL_A.callBinding,
      allowlistPath,
    });

    // Matching CRM linked_order_id passes consent.
    fake.setSnapshot(
      makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000", {
        crmOverrides: {
          linked_order_id: CALL_A.orderId,
          record_linked_order_id: CALL_A.orderId,
        },
      }),
    );
    const matched = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(matched.passed, true);

    // Contradictory CRM linked_order_id fails consent.
    fake.setSnapshot(
      makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000", {
        crmOverrides: {
          linked_order_id: "foreign-order",
          record_linked_order_id: "foreign-order",
        },
      }),
    );
    const badOrder = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(badOrder.passed, false);
    assert.ok(badOrder.reasons.includes("crm_order_linkage_mismatch"));

    // Column-vs-JSONB empty-string drift fails consent.
    fake.setSnapshot(
      makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000", {
        crmOverrides: {
          linked_order_id: null,
          record_linked_order_id: "",
        },
      }),
    );
    const emptyOrderDrift = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: CALL_A,
      expectedOutcome: "consent",
      otherFixture: FIXTURE_B,
    });
    assert.equal(emptyOrderDrift.passed, false);
    assert.ok(emptyOrderDrift.reasons.includes("crm_order_linkage_mismatch"));

    // Non-null CRM linked_order_id fails refusal.
    const refusalCall = {
      callBinding: CALL_A.callBinding,
      voiceSessionId: CALL_A.voiceSessionId,
      callId: CALL_A.callId,
      providerCallId: CALL_A.providerCallId,
    };
    fake.setSnapshot(
      makeRefusalSnapshot(FIXTURE_A, refusalCall, "2000000", {
        crmOverrides: {
          linked_order_id: "unexpected-order",
          record_linked_order_id: "unexpected-order",
        },
      }),
    );
    const refusalOrder = await verifyPostCallDispatchIsolation({
      run: { runId: RUN_ID_A, database: fake.database },
      handle,
      candidateSha: CANDIDATE_SHA,
      call: refusalCall,
      expectedOutcome: "refusal",
      otherFixture: FIXTURE_B,
    });
    assert.equal(refusalOrder.passed, false);
    assert.ok(refusalOrder.reasons.includes("crm_order_linkage_mismatch"));

    // Missing, mismatched, or drifted CRM voice_session_id fails with cross_call_mismatch.
    for (const crmOverrides of [
      { voice_session_id: null, record_voice_session_id: null },
      {
        voice_session_id: "other-session-uuid",
        record_voice_session_id: "other-session-uuid",
      },
      {
        voice_session_id: CALL_A.voiceSessionId,
        record_voice_session_id: "other-session-uuid",
      },
    ]) {
      fake.setSnapshot(
        makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000", { crmOverrides }),
      );
      const badVoiceSession = await verifyPostCallDispatchIsolation({
        run: { runId: RUN_ID_A, database: fake.database },
        handle,
        candidateSha: CANDIDATE_SHA,
        call: CALL_A,
        expectedOutcome: "consent",
        otherFixture: FIXTURE_B,
      });
      assert.equal(badVoiceSession.passed, false);
      assert.equal(badVoiceSession.sessionMatched, false);
      assert.ok(badVoiceSession.reasons.includes("cross_call_mismatch"));
    }
  });
});

describe("createComposeDispatchIsolationHook", () => {
  test("wraps driveCall strictly as beforeCall -> driveCall -> afterHangup and rejects misuse", async () => {
    const dir = makeTempDir();
    const allowlistPath = join(dir, "allowlist.json");
    const fake = makeFakeDatabase({ snapshot: makeBlankSnapshot() });
    const events = [];

    const hook = createComposeDispatchIsolationHook({
      run: { runId: RUN_ID_A, database: fake.database },
      fixture: FIXTURE_A,
      candidateSha: CANDIDATE_SHA,
      allowlistPath,
      otherFixture: FIXTURE_B,
    });

    await assert.rejects(
      hook.afterHangup({ call: CALL_A, expectedOutcome: "consent" }),
      (err) => err.code === "missing_precall_allowlist",
    );

    const wrapped = hook.wrapDriveCall({
      callBinding: CALL_A.callBinding,
      expectedOutcome: "consent",
      driveCall: async (input) => {
        events.push(`drive:${input.step.id}`);
        assert.equal(statSync(allowlistPath).mode & 0o777, 0o400);
        fake.setSnapshot(makeConsentSnapshot(FIXTURE_A, CALL_A, "2000000"));
        return { status: "passed" };
      },
      resolveCallEvidence: async () => {
        events.push("resolve");
        return { call: CALL_A };
      },
    });

    await assert.rejects(
      wrapped({ candidateSha: OTHER_SHA, step: { id: "booking_happy_path" } }),
      (err) => err.code === "candidate_sha_mismatch",
    );

    const out = await wrapped({
      candidateSha: CANDIDATE_SHA,
      step: { id: "booking_happy_path" },
    });
    assert.deepEqual(events, ["drive:booking_happy_path", "resolve"]);
    assert.equal(out.driveResult.status, "passed");
    assert.equal(out.preCall.phase, "precall");
    assert.equal(out.postCall.passed, true);
    assert.equal(out.postCall.dispatchAcceptanceEligible, true);

    await assert.rejects(
      hook.beforeCall({ callBinding: CALL_A.callBinding }),
      (err) => err.code === "allowlist_already_frozen",
    );
  });
});
