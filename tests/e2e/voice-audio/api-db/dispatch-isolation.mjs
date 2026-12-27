// Pre-call allowlist freeze and post-call unfiltered full-table PostGIS
// dispatch isolation verifier for UV-EXEC-028-DEV-11.
//
// Aligned with:
// - docs/04-uat/unattended-voice-live-telephony-evidence.md §10.6
// - PR #4719 (UV-EXEC-028-DEV-10 allowlist-trial/check.sql)
// - .local/voice-3502-continue-20261226/precall/observe.ts
//
// Pure ESM module with zero external runtime dependencies beyond Node built-ins.
// All SQL statements are strictly read-only and never pre-filter business,
// registry, or session tables. Public receipts contain only de-identified
// SHA-256 digests, timestamps, counts, anomaly counters, and reason slugs.

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

export const DISPATCH_ISOLATION_SCHEMA_VERSION = 1;

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const UUID_HEX_32_RE = /^[0-9a-f]{32}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const EPOCH_US_RE = /^[0-9]+$/;

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

/**
 * Error whose message is strictly a fixed machine-readable reason slug.
 * Never embeds raw IDs, database names, connection strings, SQL text, or PII.
 */
export class DispatchIsolationError extends Error {
  constructor(code, details) {
    const safeCode =
      typeof code === "string" && /^[a-z0-9_]+$/.test(code)
        ? code
        : "dispatch_isolation_error";
    super(safeCode);
    this.name = "DispatchIsolationError";
    this.code = safeCode;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export const DISPATCH_ISOLATION_SQL = deepFreeze({
  setReadOnlyTx: "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
  beginReadOnlyTx:
    "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
  databaseIdentity: `SELECT current_database() AS database_name,
       (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database_oid,
       (extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS db_epoch_us,
       to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS db_iso`,
  sessions: `SELECT voice_session_id::text AS voice_session_id,
       call_id,
       provider_account_id,
       provider_call_id,
       resource_scope_id::text AS resource_scope_id,
       line_binding_id::text AS line_binding_id,
       dialog_state,
       media_state,
       (extract(epoch FROM created_at) * 1000000)::bigint::text AS created_at_epoch_us
  FROM voice.session`,
  callLegs: `SELECT voice_session_id::text AS voice_session_id,
       provider_account_id, provider_leg_id, leg_role,
       (extract(epoch FROM started_at) * 1000000)::bigint::text AS started_at_epoch_us,
       (extract(epoch FROM ended_at) * 1000000)::bigint::text AS ended_at_epoch_us
  FROM voice.call_leg`,
  crmCallSessions: `SELECT call_id,
       status,
       record->>'status' AS record_status,
       linked_order_id,
       record->>'linkedOrderId' AS record_linked_order_id,
       voice_session_id::text AS voice_session_id,
       record->>'voiceSessionId' AS record_voice_session_id,
       record->>'callId' AS record_call_id
  FROM crm.phase1_call_sessions`,
  resourceScopes: `SELECT scope_id::text AS scope_id,
       brand_id,
       status
  FROM voice.resource_scope`,
  registryDrivers: `SELECT driver_id,
       record->>'driverId' AS record_driver_id
  FROM reg.phase1_registry_drivers`,
  registryVehicles: `SELECT vehicle_id,
       record->>'vehicleId' AS record_vehicle_id
  FROM reg.phase1_registry_vehicles`,
  orders: `SELECT order_id,
       call_id,
       record->>'orderId' AS record_order_id,
       record->>'callId' AS record_call_id,
       CASE WHEN jsonb_typeof(record->'bookingActor') = 'object' THEN record->'bookingActor'->>'voiceSessionId' ELSE NULL END AS actor_voice_session_id,
       (record ? 'resourceScopeId') AS has_top_scope,
       jsonb_typeof(record->'resourceScopeId') AS top_scope_type,
       record->>'resourceScopeId' AS top_scope,
       COALESCE(jsonb_typeof(record->'bookingQualification') = 'object' AND (record->'bookingQualification' ? 'resourceScopeId'), false) AS has_qual_scope,
       CASE WHEN jsonb_typeof(record->'bookingQualification') = 'object' THEN jsonb_typeof(record->'bookingQualification'->'resourceScopeId') ELSE NULL END AS qual_scope_type,
       CASE WHEN jsonb_typeof(record->'bookingQualification') = 'object' THEN record->'bookingQualification'->>'resourceScopeId' ELSE NULL END AS qual_scope
  FROM ops.phase1_owned_orders`,
  jobs: `SELECT dispatch_job_id,
       order_id,
       record->>'dispatchJobId' AS record_dispatch_job_id,
       record->>'orderId' AS record_order_id,
       (record ? 'resourceScopeId') AS has_top_scope,
       jsonb_typeof(record->'resourceScopeId') AS top_scope_type,
       record->>'resourceScopeId' AS top_scope,
       COALESCE(jsonb_typeof(record->'bookingQualification') = 'object' AND (record->'bookingQualification' ? 'resourceScopeId'), false) AS has_qual_scope,
       CASE WHEN jsonb_typeof(record->'bookingQualification') = 'object' THEN jsonb_typeof(record->'bookingQualification'->'resourceScopeId') ELSE NULL END AS qual_scope_type,
       CASE WHEN jsonb_typeof(record->'bookingQualification') = 'object' THEN record->'bookingQualification'->>'resourceScopeId' ELSE NULL END AS qual_scope
  FROM ops.phase1_dispatch_jobs`,
  assignments: `SELECT assignment_id,
       dispatch_job_id,
       order_id,
       task_id,
       record->>'assignmentId' AS record_assignment_id,
       record->>'dispatchJobId' AS record_dispatch_job_id,
       record->>'orderId' AS record_order_id,
       record->>'taskId' AS record_task_id,
       jsonb_typeof(record->'driverId') AS driver_id_type,
       record->>'driverId' AS driver_id,
       jsonb_typeof(record->'vehicleId') AS vehicle_id_type,
       record->>'vehicleId' AS vehicle_id,
       (record ? 'resourceScopeId') AS has_top_scope,
       jsonb_typeof(record->'resourceScopeId') AS top_scope_type,
       record->>'resourceScopeId' AS top_scope,
       COALESCE(jsonb_typeof(record->'bookingQualification') = 'object' AND (record->'bookingQualification' ? 'resourceScopeId'), false) AS has_qual_scope,
       CASE WHEN jsonb_typeof(record->'bookingQualification') = 'object' THEN jsonb_typeof(record->'bookingQualification'->'resourceScopeId') ELSE NULL END AS qual_scope_type,
       CASE WHEN jsonb_typeof(record->'bookingQualification') = 'object' THEN record->'bookingQualification'->>'resourceScopeId' ELSE NULL END AS qual_scope
  FROM ops.phase1_dispatch_assignments`,
  tasks: `SELECT task_id,
       order_id,
       dispatch_job_id,
       assignment_id,
       record->>'taskId' AS record_task_id,
       record->>'orderId' AS record_order_id,
       record->>'dispatchJobId' AS record_dispatch_job_id,
       record->>'assignmentId' AS record_assignment_id,
       jsonb_typeof(record->'driverId') AS driver_id_type,
       record->>'driverId' AS driver_id,
       jsonb_typeof(record->'vehicleId') AS vehicle_id_type,
       record->>'vehicleId' AS vehicle_id,
       (record ? 'resourceScopeId') AS has_top_scope,
       jsonb_typeof(record->'resourceScopeId') AS top_scope_type,
       record->>'resourceScopeId' AS top_scope,
       COALESCE(jsonb_typeof(record->'bookingQualification') = 'object' AND (record->'bookingQualification' ? 'resourceScopeId'), false) AS has_qual_scope,
       CASE WHEN jsonb_typeof(record->'bookingQualification') = 'object' THEN jsonb_typeof(record->'bookingQualification'->'resourceScopeId') ELSE NULL END AS qual_scope_type,
       CASE WHEN jsonb_typeof(record->'bookingQualification') = 'object' THEN record->'bookingQualification'->>'resourceScopeId' ELSE NULL END AS qual_scope
  FROM ops.phase1_driver_tasks`,
});

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isExactNonEmptyString(value) {
  return (
    typeof value === "string" && value.length > 0 && value.trim() === value
  );
}

function isValidCandidateSha(value) {
  return (
    typeof value === "string" &&
    COMMIT_SHA_RE.test(value) &&
    value !== "0".repeat(40)
  );
}

function isValidEpochUs(value) {
  return typeof value === "string" && EPOCH_US_RE.test(value);
}

function assertNonEmptyField(value, code) {
  if (!isExactNonEmptyString(value)) {
    throw new DispatchIsolationError(code);
  }
  return value;
}

/**
 * Derive the expected isolated database name from a run UUID.
 * Rejects any runId that does not normalize to 32 lowercase hex characters.
 */
export function expectedRunDatabaseName(runId) {
  if (typeof runId !== "string" || runId.length === 0) {
    throw new DispatchIsolationError("invalid_run_id");
  }
  const suffix = runId.replaceAll("-", "");
  if (!UUID_HEX_32_RE.test(suffix)) {
    throw new DispatchIsolationError("invalid_run_id");
  }
  return `voice_audio_${suffix}`;
}

function validateOptionalConnectionString(connectionString, expectedDbName) {
  if (connectionString === undefined || connectionString === null) return;
  if (typeof connectionString !== "string") {
    throw new DispatchIsolationError("invalid_connection_string");
  }
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new DispatchIsolationError("invalid_connection_string");
  }
  if (
    url.protocol !== "postgresql:" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== `/${expectedDbName}` ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new DispatchIsolationError("invalid_connection_string");
  }
}

/**
 * Execute `fn(tx)` inside a REPEATABLE READ, READ ONLY transaction.
 * Supports both NestJS `DatabaseService.withTransaction` and raw `pg.Pool.connect()`.
 */
export async function withReadOnlyTransaction(database, fn) {
  if (typeof fn !== "function") {
    throw new DispatchIsolationError("invalid_callback");
  }
  if (database && typeof database.withTransaction === "function") {
    return database.withTransaction(async (tx) => {
      if (!tx || typeof tx.query !== "function") {
        throw new DispatchIsolationError("invalid_database_handle");
      }
      await tx.query(DISPATCH_ISOLATION_SQL.setReadOnlyTx);
      return fn(tx);
    });
  }
  if (database && typeof database.connect === "function") {
    const client = await database.connect();
    if (
      !client ||
      typeof client.query !== "function" ||
      typeof client.release !== "function"
    ) {
      throw new DispatchIsolationError("invalid_database_handle");
    }
    let committed = false;
    try {
      await client.query(DISPATCH_ISOLATION_SQL.beginReadOnlyTx);
      const result = await fn(client);
      await client.query("COMMIT");
      committed = true;
      return result;
    } finally {
      if (!committed) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve original error; rollback failure is secondary on read-only tx.
        }
      }
      client.release();
    }
  }
  throw new DispatchIsolationError("invalid_database_handle");
}

async function readAllTables(tx) {
  const identityResult = await tx.query(
    DISPATCH_ISOLATION_SQL.databaseIdentity,
  );
  if (
    !Array.isArray(identityResult?.rows) ||
    identityResult.rows.length !== 1
  ) {
    throw new DispatchIsolationError("database_identity_unavailable");
  }
  const identity = identityResult.rows[0];
  const [
    sessions,
    callLegs,
    crmCallSessions,
    resourceScopes,
    registryDrivers,
    registryVehicles,
    orders,
    jobs,
    assignments,
    tasks,
  ] = await Promise.all([
    tx.query(DISPATCH_ISOLATION_SQL.sessions),
    tx.query(DISPATCH_ISOLATION_SQL.callLegs),
    tx.query(DISPATCH_ISOLATION_SQL.crmCallSessions),
    tx.query(DISPATCH_ISOLATION_SQL.resourceScopes),
    tx.query(DISPATCH_ISOLATION_SQL.registryDrivers),
    tx.query(DISPATCH_ISOLATION_SQL.registryVehicles),
    tx.query(DISPATCH_ISOLATION_SQL.orders),
    tx.query(DISPATCH_ISOLATION_SQL.jobs),
    tx.query(DISPATCH_ISOLATION_SQL.assignments),
    tx.query(DISPATCH_ISOLATION_SQL.tasks),
  ]);
  return {
    identity,
    snapshot: {
      sessions: sessions.rows,
      callLegs: callLegs.rows,
      crmCallSessions: crmCallSessions.rows,
      resourceScopes: resourceScopes.rows,
      registryDrivers: registryDrivers.rows,
      registryVehicles: registryVehicles.rows,
      orders: orders.rows,
      jobs: jobs.rows,
      assignments: assignments.rows,
      tasks: tasks.rows,
    },
  };
}

function validateScopeField(present, jsonType, value) {
  if (!present) return { present: false, valid: false, value: null };
  if (jsonType !== "string" || !isExactNonEmptyString(value)) {
    return { present: true, valid: false, value: null };
  }
  return { present: true, valid: true, value };
}

function resolveRowScope(row) {
  const top = validateScopeField(
    Boolean(row?.has_top_scope),
    row?.top_scope_type,
    row?.top_scope,
  );
  const qual = validateScopeField(
    Boolean(row?.has_qual_scope),
    row?.qual_scope_type,
    row?.qual_scope,
  );
  if (!top.present && !qual.present) {
    return { effectiveScope: null, missing: true, conflicting: false };
  }
  if (top.present && qual.present) {
    if (!top.valid || !qual.valid || top.value !== qual.value) {
      return { effectiveScope: null, missing: false, conflicting: true };
    }
    return { effectiveScope: top.value, missing: false, conflicting: false };
  }
  const single = top.present ? top : qual;
  if (!single.valid) {
    return { effectiveScope: null, missing: true, conflicting: false };
  }
  return { effectiveScope: single.value, missing: false, conflicting: false };
}

function validateTypedStringValue(jsonType, value) {
  if (jsonType !== "string" || !isExactNonEmptyString(value)) {
    return null;
  }
  return value;
}

function zeroAnomalies() {
  return {
    missingOrderScope: 0,
    conflictingOrderFields: 0,
    duplicateOrderIds: 0,
    orphanJobs: 0,
    conflictingJobFields: 0,
    duplicateJobIds: 0,
    orphanAssignments: 0,
    missingAssignmentScope: 0,
    missingAssignmentDriver: 0,
    missingAssignmentVehicle: 0,
    conflictingAssignmentFields: 0,
    duplicateAssignmentIds: 0,
    duplicateAssignmentTaskLinks: 0,
    orphanTasks: 0,
    missingTaskScope: 0,
    missingTaskDriver: 0,
    missingTaskVehicle: 0,
    conflictingTaskFields: 0,
    duplicateTaskIds: 0,
    duplicateTaskAssignmentLinks: 0,
    inactiveScopes: 0,
    duplicateScopeIds: 0,
    conflictingDriverRows: 0,
    duplicateDriverIds: 0,
    conflictingVehicleRows: 0,
    duplicateVehicleIds: 0,
    unlinkedOrderRows: 0,
    unlinkedJobRows: 0,
    unlinkedAssignmentRows: 0,
    unlinkedTaskRows: 0,
  };
}

function sumAnomalyValues(anomalies) {
  let total = 0;
  for (const key of Object.keys(anomalies)) {
    total += anomalies[key];
  }
  return total;
}

/**
 * Pure, deterministic row-by-row evaluator over an unfiltered full-table
 * snapshot compared against `{ scopeId, driverId, vehicleId }`.
 * No row is filtered out before counting.
 */
export function evaluateFullTableSnapshot(snapshot, allowlist, options = {}) {
  if (!isPlainObject(snapshot) || !isPlainObject(allowlist)) {
    throw new DispatchIsolationError("invalid_snapshot_or_allowlist");
  }
  const scopeId = assertNonEmptyField(allowlist.scopeId, "invalid_allowlist");
  const driverId = assertNonEmptyField(allowlist.driverId, "invalid_allowlist");
  const vehicleId = assertNonEmptyField(
    allowlist.vehicleId,
    "invalid_allowlist",
  );

  const orders = Array.isArray(snapshot.orders) ? snapshot.orders : [];
  const jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
  const assignments = Array.isArray(snapshot.assignments)
    ? snapshot.assignments
    : [];
  const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
  const resourceScopes = Array.isArray(snapshot.resourceScopes)
    ? snapshot.resourceScopes
    : [];
  const registryDrivers = Array.isArray(snapshot.registryDrivers)
    ? snapshot.registryDrivers
    : [];
  const registryVehicles = Array.isArray(snapshot.registryVehicles)
    ? snapshot.registryVehicles
    : [];
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const callLegs = Array.isArray(snapshot.callLegs) ? snapshot.callLegs : [];
  const crmCallSessions = Array.isArray(snapshot.crmCallSessions)
    ? snapshot.crmCallSessions
    : [];

  const anomalies = zeroAnomalies();
  let outsideScope = 0;
  let outsideDriver = 0;
  let outsideVehicle = 0;

  // 1. Orders
  const ordersById = new Map();
  const orderScopeById = new Map();
  for (const order of orders) {
    const orderKey = order?.order_id;
    const recordOrderId = order?.record_order_id;
    let conflicted = false;

    if (!isExactNonEmptyString(orderKey)) {
      conflicted = true;
    } else if (ordersById.has(orderKey)) {
      anomalies.duplicateOrderIds += 1;
    } else {
      ordersById.set(orderKey, order);
    }

    if (
      !isExactNonEmptyString(recordOrderId) ||
      orderKey !== recordOrderId ||
      (order?.call_id ?? null) !== (order?.record_call_id ?? null)
    ) {
      conflicted = true;
    }

    const scopeInfo = resolveRowScope(order);
    if (scopeInfo.missing) anomalies.missingOrderScope += 1;
    if (scopeInfo.conflicting) conflicted = true;
    if (conflicted) anomalies.conflictingOrderFields += 1;

    if (isExactNonEmptyString(orderKey) && !orderScopeById.has(orderKey)) {
      orderScopeById.set(orderKey, scopeInfo.effectiveScope);
    }

    if (scopeInfo.effectiveScope !== scopeId) {
      outsideScope += 1;
    }
  }

  // 2. Dispatch jobs (scope derived via linked order)
  const jobsById = new Map();
  for (const job of jobs) {
    const jobKey = job?.dispatch_job_id;
    const orderKey = job?.order_id;
    let conflicted = false;

    if (!isExactNonEmptyString(jobKey)) {
      conflicted = true;
    } else if (jobsById.has(jobKey)) {
      anomalies.duplicateJobIds += 1;
    } else {
      jobsById.set(jobKey, job);
    }

    if (
      !isExactNonEmptyString(job?.record_dispatch_job_id) ||
      jobKey !== job?.record_dispatch_job_id ||
      !isExactNonEmptyString(orderKey) ||
      orderKey !== job?.record_order_id
    ) {
      conflicted = true;
    }

    const hasOrder =
      isExactNonEmptyString(orderKey) && ordersById.has(orderKey);
    let effectiveScope = null;
    if (!hasOrder) {
      anomalies.orphanJobs += 1;
    } else {
      const orderScope = orderScopeById.get(orderKey) ?? null;
      const hasJobScopeField =
        Boolean(job?.has_top_scope) || Boolean(job?.has_qual_scope);
      if (hasJobScopeField) {
        const jobScopeInfo = resolveRowScope(job);
        if (
          jobScopeInfo.missing ||
          jobScopeInfo.conflicting ||
          jobScopeInfo.effectiveScope !== orderScope
        ) {
          conflicted = true;
          effectiveScope = null;
        } else {
          effectiveScope = jobScopeInfo.effectiveScope;
        }
      } else {
        effectiveScope = orderScope;
      }
    }

    if (conflicted) anomalies.conflictingJobFields += 1;
    if (effectiveScope !== scopeId) {
      outsideScope += 1;
    }
  }

  // Index valid unique keys for cross-referencing assignments and tasks.
  const assignmentsById = new Map();
  const assignmentTaskCounts = new Map();
  for (const assignment of assignments) {
    const assignmentKey = assignment?.assignment_id;
    if (isExactNonEmptyString(assignmentKey)) {
      if (assignmentsById.has(assignmentKey)) {
        anomalies.duplicateAssignmentIds += 1;
      } else {
        assignmentsById.set(assignmentKey, assignment);
      }
    }
    const taskKey = assignment?.task_id;
    if (isExactNonEmptyString(taskKey)) {
      const count = (assignmentTaskCounts.get(taskKey) ?? 0) + 1;
      assignmentTaskCounts.set(taskKey, count);
      if (count > 1) anomalies.duplicateAssignmentTaskLinks += 1;
    }
  }

  const tasksById = new Map();
  const taskAssignmentCounts = new Map();
  for (const task of tasks) {
    const taskKey = task?.task_id;
    if (isExactNonEmptyString(taskKey)) {
      if (tasksById.has(taskKey)) {
        anomalies.duplicateTaskIds += 1;
      } else {
        tasksById.set(taskKey, task);
      }
    }
    const assignmentKey = task?.assignment_id;
    if (isExactNonEmptyString(assignmentKey)) {
      const count = (taskAssignmentCounts.get(assignmentKey) ?? 0) + 1;
      taskAssignmentCounts.set(assignmentKey, count);
      if (count > 1) anomalies.duplicateTaskAssignmentLinks += 1;
    }
  }

  // 3. Dispatch assignments
  for (const assignment of assignments) {
    const assignmentKey = assignment?.assignment_id;
    const jobKey = assignment?.dispatch_job_id;
    const orderKey = assignment?.order_id;
    const taskKey = assignment?.task_id;
    let conflicted = false;

    if (
      !isExactNonEmptyString(assignmentKey) ||
      assignmentKey !== assignment?.record_assignment_id ||
      !isExactNonEmptyString(jobKey) ||
      jobKey !== assignment?.record_dispatch_job_id ||
      !isExactNonEmptyString(orderKey) ||
      orderKey !== assignment?.record_order_id ||
      !isExactNonEmptyString(taskKey) ||
      taskKey !== assignment?.record_task_id
    ) {
      conflicted = true;
    }

    const orderExists =
      isExactNonEmptyString(orderKey) && ordersById.has(orderKey);
    const job = isExactNonEmptyString(jobKey)
      ? jobsById.get(jobKey)
      : undefined;
    const task = isExactNonEmptyString(taskKey)
      ? tasksById.get(taskKey)
      : undefined;
    if (!orderExists || !job || job.order_id !== orderKey || !task) {
      anomalies.orphanAssignments += 1;
    } else if (
      task.assignment_id !== assignmentKey ||
      task.order_id !== orderKey ||
      task.dispatch_job_id !== jobKey ||
      validateTypedStringValue(task.driver_id_type, task.driver_id) !==
        validateTypedStringValue(
          assignment.driver_id_type,
          assignment.driver_id,
        ) ||
      validateTypedStringValue(task.vehicle_id_type, task.vehicle_id) !==
        validateTypedStringValue(
          assignment.vehicle_id_type,
          assignment.vehicle_id,
        )
    ) {
      conflicted = true;
    }

    const scopeInfo = resolveRowScope(assignment);
    if (scopeInfo.missing) anomalies.missingAssignmentScope += 1;
    if (scopeInfo.conflicting) conflicted = true;

    const rowDriver = validateTypedStringValue(
      assignment?.driver_id_type,
      assignment?.driver_id,
    );
    const rowVehicle = validateTypedStringValue(
      assignment?.vehicle_id_type,
      assignment?.vehicle_id,
    );
    if (!rowDriver) anomalies.missingAssignmentDriver += 1;
    if (!rowVehicle) anomalies.missingAssignmentVehicle += 1;

    if (conflicted) anomalies.conflictingAssignmentFields += 1;

    if (scopeInfo.effectiveScope !== scopeId) outsideScope += 1;
    if (rowDriver !== driverId) outsideDriver += 1;
    if (rowVehicle !== vehicleId) outsideVehicle += 1;
  }

  // 4. Driver tasks
  for (const task of tasks) {
    const taskKey = task?.task_id;
    const orderKey = task?.order_id;
    const jobKey = task?.dispatch_job_id;
    const assignmentKey = task?.assignment_id;
    let conflicted = false;

    if (
      !isExactNonEmptyString(taskKey) ||
      taskKey !== task?.record_task_id ||
      !isExactNonEmptyString(orderKey) ||
      orderKey !== task?.record_order_id ||
      !isExactNonEmptyString(jobKey) ||
      jobKey !== task?.record_dispatch_job_id ||
      !isExactNonEmptyString(assignmentKey) ||
      assignmentKey !== task?.record_assignment_id
    ) {
      conflicted = true;
    }

    const orderExists =
      isExactNonEmptyString(orderKey) && ordersById.has(orderKey);
    const job = isExactNonEmptyString(jobKey)
      ? jobsById.get(jobKey)
      : undefined;
    const assignment = isExactNonEmptyString(assignmentKey)
      ? assignmentsById.get(assignmentKey)
      : undefined;
    if (!orderExists || !job || job.order_id !== orderKey || !assignment) {
      anomalies.orphanTasks += 1;
    } else if (
      assignment.task_id !== taskKey ||
      assignment.order_id !== orderKey ||
      assignment.dispatch_job_id !== jobKey ||
      validateTypedStringValue(
        assignment.driver_id_type,
        assignment.driver_id,
      ) !== validateTypedStringValue(task.driver_id_type, task.driver_id) ||
      validateTypedStringValue(
        assignment.vehicle_id_type,
        assignment.vehicle_id,
      ) !== validateTypedStringValue(task.vehicle_id_type, task.vehicle_id)
    ) {
      conflicted = true;
    }

    const scopeInfo = resolveRowScope(task);
    if (scopeInfo.missing) anomalies.missingTaskScope += 1;
    if (scopeInfo.conflicting) conflicted = true;

    const rowDriver = validateTypedStringValue(
      task?.driver_id_type,
      task?.driver_id,
    );
    const rowVehicle = validateTypedStringValue(
      task?.vehicle_id_type,
      task?.vehicle_id,
    );
    if (!rowDriver) anomalies.missingTaskDriver += 1;
    if (!rowVehicle) anomalies.missingTaskVehicle += 1;

    if (conflicted) anomalies.conflictingTaskFields += 1;

    if (scopeInfo.effectiveScope !== scopeId) outsideScope += 1;
    if (rowDriver !== driverId) outsideDriver += 1;
    if (rowVehicle !== vehicleId) outsideVehicle += 1;
  }

  // 5. Three registry tables (unfiltered)
  const seenScopes = new Set();
  let otherScopes = 0;
  for (const row of resourceScopes) {
    const id = row?.scope_id;
    if (!isExactNonEmptyString(id)) {
      otherScopes += 1;
      anomalies.inactiveScopes += 1;
      continue;
    }
    if (seenScopes.has(id)) {
      anomalies.duplicateScopeIds += 1;
    } else {
      seenScopes.add(id);
    }
    if (row?.status !== "active") {
      anomalies.inactiveScopes += 1;
    }
    if (id !== scopeId) {
      otherScopes += 1;
    }
  }

  const seenDrivers = new Set();
  let otherDrivers = 0;
  for (const row of registryDrivers) {
    const id = row?.driver_id;
    if (!isExactNonEmptyString(id)) {
      otherDrivers += 1;
      anomalies.conflictingDriverRows += 1;
      continue;
    }
    if (seenDrivers.has(id)) {
      anomalies.duplicateDriverIds += 1;
    } else {
      seenDrivers.add(id);
    }
    if (row?.record_driver_id !== id) {
      anomalies.conflictingDriverRows += 1;
    }
    if (id !== driverId) {
      otherDrivers += 1;
    }
  }

  const seenVehicles = new Set();
  let otherVehicles = 0;
  for (const row of registryVehicles) {
    const id = row?.vehicle_id;
    if (!isExactNonEmptyString(id)) {
      otherVehicles += 1;
      anomalies.conflictingVehicleRows += 1;
      continue;
    }
    if (seenVehicles.has(id)) {
      anomalies.duplicateVehicleIds += 1;
    } else {
      seenVehicles.add(id);
    }
    if (row?.record_vehicle_id !== id) {
      anomalies.conflictingVehicleRows += 1;
    }
    if (id !== vehicleId) {
      otherVehicles += 1;
    }
  }

  // Optional call-linkage checks (used in post-call consent verification)
  if (isPlainObject(options.callLinkage)) {
    const link = options.callLinkage;
    for (const order of orders) {
      if (
        order?.order_id !== link.orderId ||
        order?.call_id !== link.callId ||
        order?.actor_voice_session_id !== link.voiceSessionId
      ) {
        anomalies.unlinkedOrderRows += 1;
      }
    }
    for (const job of jobs) {
      if (
        job?.order_id !== link.orderId ||
        job?.dispatch_job_id !== link.dispatchJobId
      ) {
        anomalies.unlinkedJobRows += 1;
      }
    }
    for (const assignment of assignments) {
      if (
        assignment?.order_id !== link.orderId ||
        assignment?.dispatch_job_id !== link.dispatchJobId ||
        (link.assignmentId !== undefined &&
          assignment?.assignment_id !== link.assignmentId)
      ) {
        anomalies.unlinkedAssignmentRows += 1;
      }
    }
    for (const task of tasks) {
      if (
        task?.order_id !== link.orderId ||
        task?.dispatch_job_id !== link.dispatchJobId ||
        (link.taskId !== undefined && task?.task_id !== link.taskId)
      ) {
        anomalies.unlinkedTaskRows += 1;
      }
    }
  }

  const counts = {
    sessions: sessions.length,
    callLegs: callLegs.length,
    crmCallSessions: crmCallSessions.length,
    orders: orders.length,
    jobs: jobs.length,
    assignments: assignments.length,
    tasks: tasks.length,
    outsideScope,
    outsideDriver,
    outsideVehicle,
    totalScopes: resourceScopes.length,
    otherScopes,
    totalDrivers: registryDrivers.length,
    otherDrivers,
    totalVehicles: registryVehicles.length,
    otherVehicles,
  };

  return {
    counts,
    anomalies,
    anomalyTotal: sumAnomalyValues(anomalies),
  };
}

function writeReadOnlyExclusive(path, bytes) {
  let fd;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o400,
    );
    writeFileSync(fd, bytes);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new DispatchIsolationError("allowlist_already_exists");
    }
    if (error?.code === "ELOOP") {
      throw new DispatchIsolationError("allowlist_not_regular_file");
    }
    throw new DispatchIsolationError("allowlist_write_failed");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writePublicReceiptExclusive(path, receipt) {
  let fd;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    writeFileSync(fd, `${JSON.stringify(receipt, null, 2)}\n`);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new DispatchIsolationError("public_receipt_already_exists");
    }
    throw new DispatchIsolationError("public_receipt_write_failed");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readImmutableAllowlistFile(path) {
  let lstat;
  try {
    lstat = lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { ok: false, reason: "allowlist_missing" };
    }
    return { ok: false, reason: "allowlist_unreadable" };
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { ok: false, reason: "allowlist_not_regular_file" };
  }
  if ((lstat.mode & 0o222) !== 0) {
    return { ok: false, reason: "allowlist_not_readonly" };
  }
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || (fstat.mode & 0o222) !== 0) {
      return { ok: false, reason: "allowlist_not_readonly" };
    }
    const bytes = readFileSync(fd);
    return { ok: true, bytes, sha256: sha256(bytes) };
  } catch (error) {
    if (error?.code === "ELOOP") {
      return { ok: false, reason: "allowlist_not_regular_file" };
    }
    return { ok: false, reason: "allowlist_unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function validateFrozenAllowlistPayload(parsed) {
  if (!isPlainObject(parsed)) return false;
  if (parsed.schemaVersion !== DISPATCH_ISOLATION_SCHEMA_VERSION) return false;
  if (!isValidCandidateSha(parsed.candidateSha)) return false;
  try {
    const expectedDb = expectedRunDatabaseName(parsed.runId);
    if (parsed.databaseName !== expectedDb) return false;
  } catch {
    return false;
  }
  if (!isExactNonEmptyString(parsed.databaseOid)) return false;
  if (!isExactNonEmptyString(parsed.callBinding)) return false;
  if (
    parsed.providerAccountId !== null &&
    !isExactNonEmptyString(parsed.providerAccountId)
  ) {
    return false;
  }
  if (
    parsed.lineBindingId !== null &&
    !isExactNonEmptyString(parsed.lineBindingId)
  ) {
    return false;
  }
  if (!isPlainObject(parsed.allowlist)) return false;
  if (
    !isExactNonEmptyString(parsed.allowlist.scopeId) ||
    !isExactNonEmptyString(parsed.allowlist.driverId) ||
    !isExactNonEmptyString(parsed.allowlist.vehicleId)
  ) {
    return false;
  }
  if (!isValidEpochUs(parsed.preparedAtDbEpochUs)) return false;
  if (!isExactNonEmptyString(parsed.preparedAtIso)) return false;
  return true;
}

/**
 * Freeze the pre-call dispatch allowlist for one blank, run-owned synthetic
 * database after `seedVoiceAudioRun` and strictly before dialing.
 *
 * Always throws `DispatchIsolationError` if the database is not blank, does
 * not belong to `run.runId`, disagrees with the three registries, or if the
 * immutable allowlist cannot be safely persisted.
 */
export async function freezePreCallAllowlist({
  run,
  fixture,
  candidateSha,
  callBinding,
  allowlistPath,
  publicReceiptPath,
} = {}) {
  if (!isPlainObject(run) || !isPlainObject(fixture)) {
    throw new DispatchIsolationError("invalid_precall_input");
  }
  if (!isValidCandidateSha(candidateSha)) {
    throw new DispatchIsolationError("invalid_candidate_sha");
  }
  const expectedDbName = expectedRunDatabaseName(run.runId);
  validateOptionalConnectionString(run.connectionString, expectedDbName);
  if (fixture.runId !== run.runId) {
    throw new DispatchIsolationError("fixture_run_mismatch");
  }
  const scopeId = assertNonEmptyField(fixture.scopeId, "invalid_fixture");
  const driverId = assertNonEmptyField(fixture.driverId, "invalid_fixture");
  const vehicleId = assertNonEmptyField(fixture.vehicleId, "invalid_fixture");
  const providerAccountId =
    fixture.providerAccountId === undefined ||
    fixture.providerAccountId === null
      ? null
      : assertNonEmptyField(fixture.providerAccountId, "invalid_fixture");
  const lineBindingId =
    fixture.lineBindingId === undefined || fixture.lineBindingId === null
      ? null
      : assertNonEmptyField(fixture.lineBindingId, "invalid_fixture");
  const safeCallBinding = assertNonEmptyField(
    callBinding,
    "invalid_call_binding",
  );
  const safeAllowlistPath = assertNonEmptyField(
    allowlistPath,
    "invalid_allowlist_path",
  );
  if (publicReceiptPath !== undefined) {
    assertNonEmptyField(publicReceiptPath, "invalid_public_receipt_path");
  }

  // 1. Inspect blankness, ownership, and exact 1/1/1 registry match before saving.
  const preCheck = await withReadOnlyTransaction(run.database, async (tx) => {
    return readAllTables(tx);
  });
  const databaseName = preCheck.identity?.database_name;
  const databaseOid = preCheck.identity?.database_oid;
  const preparedAtDbEpochUs = preCheck.identity?.db_epoch_us;
  const preparedAtIso = preCheck.identity?.db_iso;

  if (databaseName !== expectedDbName) {
    throw new DispatchIsolationError("database_mismatch");
  }
  if (
    !isExactNonEmptyString(databaseOid) ||
    !isValidEpochUs(preparedAtDbEpochUs) ||
    !isExactNonEmptyString(preparedAtIso)
  ) {
    throw new DispatchIsolationError("database_identity_unavailable");
  }

  const evaluation = evaluateFullTableSnapshot(preCheck.snapshot, {
    scopeId,
    driverId,
    vehicleId,
  });
  const { counts, anomalies } = evaluation;

  if (
    counts.sessions !== 0 ||
    counts.callLegs !== 0 ||
    counts.crmCallSessions !== 0 ||
    counts.orders !== 0 ||
    counts.jobs !== 0 ||
    counts.assignments !== 0 ||
    counts.tasks !== 0
  ) {
    throw new DispatchIsolationError("precall_not_blank");
  }

  if (
    counts.totalScopes !== 1 ||
    counts.otherScopes !== 0 ||
    anomalies.inactiveScopes !== 0 ||
    anomalies.duplicateScopeIds !== 0 ||
    counts.totalDrivers !== 1 ||
    counts.otherDrivers !== 0 ||
    anomalies.conflictingDriverRows !== 0 ||
    anomalies.duplicateDriverIds !== 0 ||
    counts.totalVehicles !== 1 ||
    counts.otherVehicles !== 0 ||
    anomalies.conflictingVehicleRows !== 0 ||
    anomalies.duplicateVehicleIds !== 0
  ) {
    throw new DispatchIsolationError("precall_registry_mismatch");
  }

  // 2. Write immutable restricted allowlist file (0o400, exclusive, nofollow).
  const payload = {
    schemaVersion: DISPATCH_ISOLATION_SCHEMA_VERSION,
    candidateSha,
    runId: run.runId,
    databaseName,
    databaseOid,
    callBinding: safeCallBinding,
    providerAccountId,
    lineBindingId,
    allowlist: {
      scopeId,
      driverId,
      vehicleId,
    },
    preparedAtDbEpochUs,
    preparedAtIso,
  };
  const writtenBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const writtenSha256 = sha256(writtenBytes);
  writeReadOnlyExclusive(safeAllowlistPath, writtenBytes);

  // 3. Re-read from disk to confirm mode 0o400 and byte-exact SHA-256.
  const readBack = readImmutableAllowlistFile(safeAllowlistPath);
  if (!readBack.ok || readBack.sha256 !== writtenSha256) {
    throw new DispatchIsolationError(
      readBack.ok ? "allowlist_hash_mismatch" : readBack.reason,
    );
  }

  // 4. Stamp post-save DB clock so `savedAtDbEpochUs` is guaranteed >= file write.
  const postSave = await withReadOnlyTransaction(run.database, async (tx) => {
    const res = await tx.query(DISPATCH_ISOLATION_SQL.databaseIdentity);
    if (!Array.isArray(res?.rows) || res.rows.length !== 1) {
      throw new DispatchIsolationError("database_identity_unavailable");
    }
    return res.rows[0];
  });
  if (
    postSave?.database_name !== databaseName ||
    postSave?.database_oid !== databaseOid
  ) {
    throw new DispatchIsolationError("database_identity_changed");
  }
  const savedAtDbEpochUs = postSave?.db_epoch_us;
  const savedAtIso = postSave?.db_iso;
  if (
    !isValidEpochUs(savedAtDbEpochUs) ||
    !isExactNonEmptyString(savedAtIso) ||
    BigInt(savedAtDbEpochUs) < BigInt(preparedAtDbEpochUs)
  ) {
    throw new DispatchIsolationError("invalid_save_timestamp");
  }

  const receipt = deepFreeze({
    schemaVersion: DISPATCH_ISOLATION_SCHEMA_VERSION,
    phase: "precall",
    candidateSha,
    runIdSha256: sha256(run.runId),
    databaseNameSha256: sha256(databaseName),
    databaseOidSha256: sha256(databaseOid),
    callBindingSha256: sha256(safeCallBinding),
    scopeIdSha256: sha256(scopeId),
    driverIdSha256: sha256(driverId),
    vehicleIdSha256: sha256(vehicleId),
    allowlistSha256: readBack.sha256,
    preparedAtDbEpochUs,
    preparedAtIso,
    savedAtDbEpochUs,
    savedAtIso,
    counts,
    anomalies,
  });

  if (publicReceiptPath !== undefined) {
    writePublicReceiptExclusive(publicReceiptPath, receipt);
  }

  const handle = Object.freeze({
    allowlistPath: safeAllowlistPath,
    receipt,
  });
  return Object.freeze({ receipt, handle });
}

function summarizeControl(evaluation) {
  return {
    orders: evaluation.counts.orders,
    jobs: evaluation.counts.jobs,
    assignments: evaluation.counts.assignments,
    tasks: evaluation.counts.tasks,
    outsideScope: evaluation.counts.outsideScope,
    outsideDriver: evaluation.counts.outsideDriver,
    outsideVehicle: evaluation.counts.outsideVehicle,
    otherScopes: evaluation.counts.otherScopes,
    otherDrivers: evaluation.counts.otherDrivers,
    otherVehicles: evaluation.counts.otherVehicles,
  };
}

function matchesControlExpected(actual, expected) {
  return (
    isPlainObject(actual) &&
    actual.orders === expected.orders &&
    actual.jobs === expected.jobs &&
    actual.assignments === expected.assignments &&
    actual.tasks === expected.tasks &&
    actual.outsideScope === expected.outsideScope &&
    actual.outsideDriver === expected.outsideDriver &&
    actual.outsideVehicle === expected.outsideVehicle &&
    actual.otherScopes === expected.otherScopes &&
    actual.otherDrivers === expected.otherDrivers &&
    actual.otherVehicles === expected.otherVehicles
  );
}

function normalizeOptionalCrmField(columnValue, recordValue) {
  const colPresent = columnValue !== null && columnValue !== undefined;
  const recPresent = recordValue !== null && recordValue !== undefined;
  if (!colPresent && !recPresent) {
    return { present: false, valid: true, value: null };
  }
  if (
    colPresent !== recPresent ||
    !isExactNonEmptyString(columnValue) ||
    columnValue !== recordValue
  ) {
    return { present: true, valid: false, value: null };
  }
  return { present: true, valid: true, value: columnValue };
}

function matchesFullControlMatrix(controls, expectedOutcome) {
  if (!isPlainObject(controls)) return false;
  const base =
    expectedOutcome === "consent"
      ? {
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
        }
      : {
          orders: 0,
          jobs: 0,
          assignments: 0,
          tasks: 0,
          outsideScope: 0,
          outsideDriver: 0,
          outsideVehicle: 0,
          otherScopes: 0,
          otherDrivers: 0,
          otherVehicles: 0,
        };
  const dScope = expectedOutcome === "consent" ? 4 : 0;
  const dPair = expectedOutcome === "consent" ? 2 : 0;
  return (
    matchesControlExpected(controls.own, base) &&
    matchesControlExpected(controls.swapScope, {
      ...base,
      outsideScope: dScope,
      otherScopes: 1,
    }) &&
    matchesControlExpected(controls.swapDriver, {
      ...base,
      outsideDriver: dPair,
      otherDrivers: 1,
    }) &&
    matchesControlExpected(controls.swapVehicle, {
      ...base,
      outsideVehicle: dPair,
      otherVehicles: 1,
    }) &&
    matchesControlExpected(controls.swapAll, {
      ...base,
      outsideScope: dScope,
      outsideDriver: dPair,
      outsideVehicle: dPair,
      otherScopes: 1,
      otherDrivers: 1,
      otherVehicles: 1,
    })
  );
}

/**
 * Verify post-hangup unfiltered full-table isolation against the immutable
 * pre-call allowlist. Returns a de-identified receipt describing pass/reject
 * verdict, counts, anomalies, control matrix results, and fixed reason slugs.
 *
 * When `throwOnFailure: true`, throws `DispatchIsolationError(reasons[0])`
 * after optionally writing `publicReceiptPath`.
 */
export async function verifyPostCallDispatchIsolation({
  run,
  handle,
  candidateSha,
  call,
  expectedOutcome,
  otherFixture,
  publicReceiptPath,
  throwOnFailure = false,
} = {}) {
  if (!isPlainObject(run) || !isPlainObject(handle) || !isPlainObject(call)) {
    throw new DispatchIsolationError("invalid_postcall_input");
  }
  if (!isValidCandidateSha(candidateSha)) {
    throw new DispatchIsolationError("invalid_candidate_sha");
  }
  if (expectedOutcome !== "consent" && expectedOutcome !== "refusal") {
    throw new DispatchIsolationError("invalid_expected_outcome");
  }
  if (!isPlainObject(handle.receipt)) {
    throw new DispatchIsolationError("invalid_precall_handle");
  }
  const allowlistPath = assertNonEmptyField(
    handle.allowlistPath,
    "invalid_precall_handle",
  );
  const preReceipt = handle.receipt;
  if (
    typeof preReceipt.allowlistSha256 !== "string" ||
    !SHA256_HEX_RE.test(preReceipt.allowlistSha256) ||
    !isValidEpochUs(preReceipt.savedAtDbEpochUs)
  ) {
    throw new DispatchIsolationError("invalid_precall_handle");
  }
  if (publicReceiptPath !== undefined) {
    assertNonEmptyField(publicReceiptPath, "invalid_public_receipt_path");
  }

  const expectedDbName = expectedRunDatabaseName(run.runId);
  const reasonSet = new Set();
  const addReason = (code) => {
    reasonSet.add(code);
  };

  if (run.connectionString !== undefined && run.connectionString !== null) {
    try {
      validateOptionalConnectionString(run.connectionString, expectedDbName);
    } catch {
      addReason("invalid_connection_string");
    }
  }

  // 1. Verify immutable allowlist file integrity before trusting any field.
  const fileCheck = readImmutableAllowlistFile(allowlistPath);
  let frozen = null;
  if (!fileCheck.ok) {
    addReason(fileCheck.reason);
  } else {
    if (fileCheck.sha256 !== preReceipt.allowlistSha256) {
      addReason("allowlist_hash_mismatch");
    }
    try {
      const parsed = JSON.parse(fileCheck.bytes.toString("utf8"));
      if (!validateFrozenAllowlistPayload(parsed)) {
        addReason("allowlist_invalid");
      } else {
        frozen = parsed;
      }
    } catch {
      addReason("allowlist_invalid");
    }
  }

  // Cross-check frozen fields against pre-call receipt digests.
  if (frozen) {
    if (
      frozen.candidateSha !== preReceipt.candidateSha ||
      sha256(frozen.runId) !== preReceipt.runIdSha256 ||
      sha256(frozen.databaseName) !== preReceipt.databaseNameSha256 ||
      sha256(frozen.databaseOid) !== preReceipt.databaseOidSha256 ||
      sha256(frozen.callBinding) !== preReceipt.callBindingSha256 ||
      sha256(frozen.allowlist.scopeId) !== preReceipt.scopeIdSha256 ||
      sha256(frozen.allowlist.driverId) !== preReceipt.driverIdSha256 ||
      sha256(frozen.allowlist.vehicleId) !== preReceipt.vehicleIdSha256 ||
      BigInt(frozen.preparedAtDbEpochUs) > BigInt(preReceipt.savedAtDbEpochUs)
    ) {
      addReason("allowlist_receipt_mismatch");
    }
    if (frozen.candidateSha !== candidateSha) {
      addReason("candidate_sha_mismatch");
    }
    if (frozen.runId !== run.runId) {
      addReason("run_id_mismatch");
    }
    if (call.callBinding !== frozen.callBinding) {
      addReason("call_binding_mismatch");
    }
  } else if (preReceipt.candidateSha !== candidateSha) {
    addReason("candidate_sha_mismatch");
  }

  // 2. Single repeatable-read, read-only full-table snapshot.
  const { identity, snapshot } = await withReadOnlyTransaction(
    run.database,
    async (tx) => readAllTables(tx),
  );
  const actualDbName = identity?.database_name;
  const actualDbOid = identity?.database_oid;

  if (actualDbName !== expectedDbName) {
    addReason("database_mismatch");
  }
  if (frozen && actualDbName !== frozen.databaseName) {
    addReason("database_mismatch");
  }
  if (
    !isExactNonEmptyString(actualDbOid) ||
    (frozen && actualDbOid !== frozen.databaseOid)
  ) {
    addReason("database_oid_mismatch");
  }
  if (
    !frozen &&
    (!isExactNonEmptyString(actualDbOid) ||
      sha256(actualDbOid) !== preReceipt.databaseOidSha256)
  ) {
    addReason("database_oid_mismatch");
  }

  let savedBeforeSession = false;
  let sessionCreatedAtEpochUs = null;
  let sessionMatched = false;
  let callEnded = false;
  let controlsVerified = false;

  // 3. Session & CRM call identity + strict timing & post-hangup checks.
  if (snapshot.sessions.length !== 1) {
    addReason("unexpected_session_count");
  }
  if (snapshot.crmCallSessions.length !== 1) {
    addReason("unexpected_crm_call_count");
  }
  if (snapshot.sessions.length === 1) {
    const session = snapshot.sessions[0];
    sessionCreatedAtEpochUs = isValidEpochUs(session?.created_at_epoch_us)
      ? session.created_at_epoch_us
      : null;
    if (sessionCreatedAtEpochUs === null) {
      addReason("invalid_session_created_at");
    } else if (
      BigInt(sessionCreatedAtEpochUs) > BigInt(preReceipt.savedAtDbEpochUs)
    ) {
      savedBeforeSession = true;
    } else {
      addReason("allowlist_saved_after_session_created");
    }

    const crm = snapshot.crmCallSessions[0];
    const hasSingleCrm = snapshot.crmCallSessions.length === 1;
    // Ordinary hangup ends only the inbound carrier. The API can keep
    // the session open for a late handoff. A half-closed pair is invalid.
    const legs = (
      Array.isArray(snapshot.callLegs) ? snapshot.callLegs : []
    ).filter((row) => row?.leg_role === "inbound_carrier");
    const [leg] = legs;
    const coherentSession =
      isExactNonEmptyString(session?.dialog_state) &&
      isExactNonEmptyString(session?.media_state) &&
      (session.dialog_state === "closed") === (session.media_state === "ended");
    const carrierEnded =
      legs.length === 1 &&
      isExactNonEmptyString(leg.voice_session_id) &&
      leg.voice_session_id === session?.voice_session_id &&
      leg.voice_session_id === call.voiceSessionId &&
      isExactNonEmptyString(leg.provider_account_id) &&
      leg.provider_account_id === session.provider_account_id &&
      isExactNonEmptyString(leg.provider_leg_id) &&
      leg.provider_leg_id === session.provider_call_id &&
      leg.provider_leg_id === call.providerCallId &&
      isValidEpochUs(leg.started_at_epoch_us) &&
      isValidEpochUs(leg.ended_at_epoch_us) &&
      BigInt(leg.ended_at_epoch_us) >= BigInt(leg.started_at_epoch_us);
    const crmStatusAllowed =
      hasSingleCrm && (crm?.status === "closed" || crm?.status === "active");
    const crmStatusConsistent =
      crmStatusAllowed && crm?.record_status === crm?.status;
    callEnded = coherentSession && carrierEnded && crmStatusConsistent;
    if (
      !coherentSession ||
      !carrierEnded ||
      (hasSingleCrm && !crmStatusAllowed)
    ) {
      addReason("call_not_ended");
    }
    if (
      hasSingleCrm &&
      crmStatusAllowed &&
      crm?.record_status !== crm?.status
    ) {
      addReason("conflicting_field_detected");
    }

    const callFieldsOk =
      isExactNonEmptyString(call.voiceSessionId) &&
      isExactNonEmptyString(call.callId) &&
      isExactNonEmptyString(call.providerCallId);
    const crmVoiceSession = normalizeOptionalCrmField(
      crm?.voice_session_id,
      crm?.record_voice_session_id,
    );
    const crmVoiceSessionOk =
      crmVoiceSession.present &&
      crmVoiceSession.valid &&
      crmVoiceSession.value === call.voiceSessionId;
    const crmOk =
      hasSingleCrm &&
      crm?.call_id === call.callId &&
      crm?.record_call_id === call.callId &&
      crmVoiceSessionOk;

    if (hasSingleCrm) {
      const crmLinkedOrder = normalizeOptionalCrmField(
        crm?.linked_order_id,
        crm?.record_linked_order_id,
      );
      const crmLinkedOrderOk =
        expectedOutcome === "consent"
          ? !crmLinkedOrder.present ||
            (crmLinkedOrder.valid &&
              isExactNonEmptyString(call.orderId) &&
              crmLinkedOrder.value === call.orderId)
          : !crmLinkedOrder.present;
      if (!crmLinkedOrderOk) {
        addReason("crm_order_linkage_mismatch");
      }
    }

    const providerOk =
      !frozen ||
      ((frozen.providerAccountId === null ||
        session?.provider_account_id === frozen.providerAccountId) &&
        (frozen.lineBindingId === null ||
          session?.line_binding_id === frozen.lineBindingId) &&
        session?.resource_scope_id === frozen.allowlist.scopeId);

    sessionMatched =
      callFieldsOk &&
      crmOk &&
      providerOk &&
      session?.voice_session_id === call.voiceSessionId &&
      session?.call_id === call.callId &&
      session?.provider_call_id === call.providerCallId;

    if (!sessionMatched) {
      addReason("cross_call_mismatch");
    }
  }

  if (otherFixture === undefined || otherFixture === null) {
    addReason("missing_peer_fixture");
  }

  // 4. Full-table unfiltered evaluation against frozen pre-call allowlist.
  let counts = null;
  let anomalies = zeroAnomalies();
  let controls = null;

  if (frozen) {
    const hasConsentIds =
      expectedOutcome === "consent" &&
      isExactNonEmptyString(call.orderId) &&
      isExactNonEmptyString(call.dispatchJobId) &&
      isExactNonEmptyString(call.callId) &&
      isExactNonEmptyString(call.voiceSessionId);

    if (expectedOutcome === "consent" && !hasConsentIds) {
      addReason("missing_call_order_linkage");
    }
    if (
      expectedOutcome === "refusal" &&
      (call.orderId !== undefined && call.orderId !== null
        ? true
        : call.dispatchJobId !== undefined && call.dispatchJobId !== null)
    ) {
      addReason("unexpected_refusal_order_reference");
    }

    const ownEval = evaluateFullTableSnapshot(snapshot, frozen.allowlist, {
      callLinkage:
        expectedOutcome === "consent" && hasConsentIds
          ? {
              orderId: call.orderId,
              dispatchJobId: call.dispatchJobId,
              callId: call.callId,
              voiceSessionId: call.voiceSessionId,
              ...(call.assignmentId !== undefined
                ? { assignmentId: call.assignmentId }
                : {}),
              ...(call.taskId !== undefined ? { taskId: call.taskId } : {}),
            }
          : undefined,
    });
    counts = ownEval.counts;
    anomalies = ownEval.anomalies;

    if (expectedOutcome === "consent") {
      if (
        counts.orders === 0 &&
        counts.jobs === 0 &&
        counts.assignments === 0 &&
        counts.tasks === 0
      ) {
        addReason("zero_dispatch_not_acceptance");
      } else if (
        counts.orders !== 1 ||
        counts.jobs !== 1 ||
        counts.assignments !== 1 ||
        counts.tasks !== 1
      ) {
        addReason("unexpected_dispatch_counts");
      }
    } else if (
      counts.orders !== 0 ||
      counts.jobs !== 0 ||
      counts.assignments !== 0 ||
      counts.tasks !== 0
    ) {
      addReason("refusal_produced_records");
    }

    if (counts.outsideScope > 0) addReason("outside_scope_detected");
    if (counts.outsideDriver > 0) addReason("outside_driver_detected");
    if (counts.outsideVehicle > 0) addReason("outside_vehicle_detected");
    if (counts.totalScopes !== 1 || counts.otherScopes > 0) {
      addReason("registry_scope_mismatch");
    }
    if (counts.totalDrivers !== 1 || counts.otherDrivers > 0) {
      addReason("registry_driver_mismatch");
    }
    if (counts.totalVehicles !== 1 || counts.otherVehicles > 0) {
      addReason("registry_vehicle_mismatch");
    }

    if (
      anomalies.orphanJobs > 0 ||
      anomalies.orphanAssignments > 0 ||
      anomalies.orphanTasks > 0
    ) {
      addReason("orphan_record_detected");
    }
    if (
      anomalies.missingOrderScope > 0 ||
      anomalies.missingAssignmentScope > 0 ||
      anomalies.missingAssignmentDriver > 0 ||
      anomalies.missingAssignmentVehicle > 0 ||
      anomalies.missingTaskScope > 0 ||
      anomalies.missingTaskDriver > 0 ||
      anomalies.missingTaskVehicle > 0
    ) {
      addReason("missing_field_detected");
    }
    if (
      anomalies.conflictingOrderFields > 0 ||
      anomalies.conflictingJobFields > 0 ||
      anomalies.conflictingAssignmentFields > 0 ||
      anomalies.conflictingTaskFields > 0 ||
      anomalies.inactiveScopes > 0 ||
      anomalies.conflictingDriverRows > 0 ||
      anomalies.conflictingVehicleRows > 0
    ) {
      addReason("conflicting_field_detected");
    }
    if (
      anomalies.duplicateOrderIds > 0 ||
      anomalies.duplicateJobIds > 0 ||
      anomalies.duplicateAssignmentIds > 0 ||
      anomalies.duplicateAssignmentTaskLinks > 0 ||
      anomalies.duplicateTaskIds > 0 ||
      anomalies.duplicateTaskAssignmentLinks > 0 ||
      anomalies.duplicateScopeIds > 0 ||
      anomalies.duplicateDriverIds > 0 ||
      anomalies.duplicateVehicleIds > 0
    ) {
      addReason("duplicate_record_detected");
    }
    if (
      anomalies.unlinkedOrderRows > 0 ||
      anomalies.unlinkedJobRows > 0 ||
      anomalies.unlinkedAssignmentRows > 0 ||
      anomalies.unlinkedTaskRows > 0
    ) {
      addReason("order_linkage_mismatch");
    }

    // 5. Mandatory control matrix with a strictly disjoint peer seed.
    if (otherFixture !== undefined && otherFixture !== null) {
      const otherValid =
        isPlainObject(otherFixture) &&
        isExactNonEmptyString(otherFixture.runId) &&
        isExactNonEmptyString(otherFixture.scopeId) &&
        isExactNonEmptyString(otherFixture.driverId) &&
        isExactNonEmptyString(otherFixture.vehicleId);
      const disjoint =
        otherValid &&
        otherFixture.runId !== frozen.runId &&
        otherFixture.scopeId !== frozen.allowlist.scopeId &&
        otherFixture.driverId !== frozen.allowlist.driverId &&
        otherFixture.vehicleId !== frozen.allowlist.vehicleId;

      if (!disjoint) {
        addReason("seed_not_isolated");
      } else {
        const own = summarizeControl(ownEval);
        const swapScope = summarizeControl(
          evaluateFullTableSnapshot(snapshot, {
            ...frozen.allowlist,
            scopeId: otherFixture.scopeId,
          }),
        );
        const swapDriver = summarizeControl(
          evaluateFullTableSnapshot(snapshot, {
            ...frozen.allowlist,
            driverId: otherFixture.driverId,
          }),
        );
        const swapVehicle = summarizeControl(
          evaluateFullTableSnapshot(snapshot, {
            ...frozen.allowlist,
            vehicleId: otherFixture.vehicleId,
          }),
        );
        const swapAll = summarizeControl(
          evaluateFullTableSnapshot(snapshot, {
            scopeId: otherFixture.scopeId,
            driverId: otherFixture.driverId,
            vehicleId: otherFixture.vehicleId,
          }),
        );
        controls = { own, swapScope, swapDriver, swapVehicle, swapAll };

        if (matchesFullControlMatrix(controls, expectedOutcome)) {
          controlsVerified = true;
        } else {
          addReason("control_matrix_mismatch");
        }
      }
    }

    // 6. Re-verify immutable allowlist hash after control evaluation.
    const postControlCheck = readImmutableAllowlistFile(allowlistPath);
    if (
      !postControlCheck.ok ||
      postControlCheck.sha256 !== preReceipt.allowlistSha256
    ) {
      addReason("allowlist_mutated_during_control");
    }
  }

  const reasons = [...reasonSet].sort();
  const passed = reasons.length === 0;
  const verdict = !passed
    ? "rejected"
    : expectedOutcome === "consent"
      ? "verified_dispatch_isolated"
      : "verified_refusal_no_dispatch";
  const dispatchAcceptanceEligible =
    passed && expectedOutcome === "consent" && controlsVerified && callEnded;

  const receipt = deepFreeze({
    schemaVersion: DISPATCH_ISOLATION_SCHEMA_VERSION,
    phase: "postcall",
    candidateSha,
    expectedOutcome,
    passed,
    verdict,
    dispatchAcceptanceEligible,
    reasons,
    allowlistSha256: preReceipt.allowlistSha256,
    runIdSha256: sha256(run.runId),
    databaseNameSha256: isNonEmptyString(actualDbName)
      ? sha256(actualDbName)
      : null,
    databaseOidSha256: isNonEmptyString(actualDbOid)
      ? sha256(actualDbOid)
      : null,
    callBindingSha256: isNonEmptyString(call.callBinding)
      ? sha256(call.callBinding)
      : null,
    voiceSessionIdSha256: isNonEmptyString(call.voiceSessionId)
      ? sha256(call.voiceSessionId)
      : null,
    callIdSha256: isNonEmptyString(call.callId) ? sha256(call.callId) : null,
    providerCallIdSha256: isNonEmptyString(call.providerCallId)
      ? sha256(call.providerCallId)
      : null,
    orderIdSha256: isNonEmptyString(call.orderId) ? sha256(call.orderId) : null,
    dispatchJobIdSha256: isNonEmptyString(call.dispatchJobId)
      ? sha256(call.dispatchJobId)
      : null,
    savedAtDbEpochUs: preReceipt.savedAtDbEpochUs,
    sessionCreatedAtEpochUs,
    savedBeforeSession,
    sessionMatched,
    callEnded,
    controlsVerified,
    counts,
    anomalies,
    controls,
  });

  if (publicReceiptPath !== undefined) {
    writePublicReceiptExclusive(publicReceiptPath, receipt);
  }

  if (throwOnFailure && !passed) {
    throw new DispatchIsolationError(reasons[0], { reasons });
  }

  return receipt;
}

/**
 * Throws `DispatchIsolationError` unless the receipt passed all checks
 * (accepts either a verified consent call or a verified refusal no-dispatch call).
 */
export function assertDispatchIsolationPassed(receipt) {
  if (!isPlainObject(receipt) || receipt.phase !== "postcall") {
    throw new DispatchIsolationError("invalid_postcall_receipt");
  }
  if (!receipt.passed) {
    const first =
      Array.isArray(receipt.reasons) && receipt.reasons.length > 0
        ? receipt.reasons[0]
        : "dispatch_isolation_rejected";
    throw new DispatchIsolationError(first);
  }
  return receipt;
}

/**
 * Throws `DispatchIsolationError` unless the receipt passed AND actually
 * proved isolated dispatch (never allows refusal / zero-dispatch to count
 * as dispatch acceptance).
 */
export function assertDispatchIsolationAcceptance(receipt) {
  assertDispatchIsolationPassed(receipt);
  if (
    receipt.expectedOutcome !== "consent" ||
    receipt.verdict !== "verified_dispatch_isolated" ||
    receipt.dispatchAcceptanceEligible !== true ||
    !receipt.counts ||
    receipt.counts.orders !== 1 ||
    receipt.counts.jobs !== 1 ||
    receipt.counts.assignments !== 1 ||
    receipt.counts.tasks !== 1
  ) {
    throw new DispatchIsolationError("zero_dispatch_not_acceptance");
  }
  if (receipt.callEnded !== true) {
    throw new DispatchIsolationError("call_not_ended");
  }
  if (!receipt.controls) {
    throw new DispatchIsolationError("missing_peer_fixture");
  }
  if (
    receipt.controlsVerified !== true ||
    !matchesFullControlMatrix(receipt.controls, "consent")
  ) {
    throw new DispatchIsolationError("control_matrix_mismatch");
  }
  return receipt;
}

/**
 * Thin adapter wiring `withVoiceAudioDatabase` + `seedVoiceAudioRun` +
 * COMPOSE's `driveCall` without creating a second runner.
 */
export function createComposeDispatchIsolationHook({
  run,
  fixture,
  candidateSha,
  allowlistPath,
  preCallReceiptPath,
  postCallReceiptPath,
  otherFixture,
} = {}) {
  let frozen = null;

  async function beforeCall({ callBinding } = {}) {
    if (frozen !== null) {
      throw new DispatchIsolationError("allowlist_already_frozen");
    }
    frozen = await freezePreCallAllowlist({
      run,
      fixture,
      candidateSha,
      callBinding,
      allowlistPath,
      publicReceiptPath: preCallReceiptPath,
    });
    return frozen.receipt;
  }

  async function afterHangup({
    call,
    expectedOutcome,
    otherFixture: peerFixture = otherFixture,
    throwOnFailure = false,
  } = {}) {
    if (frozen === null) {
      throw new DispatchIsolationError("missing_precall_allowlist");
    }
    return verifyPostCallDispatchIsolation({
      run,
      handle: frozen.handle,
      candidateSha,
      call,
      expectedOutcome,
      otherFixture: peerFixture,
      publicReceiptPath: postCallReceiptPath,
      throwOnFailure,
    });
  }

  function wrapDriveCall({
    driveCall,
    callBinding,
    expectedOutcome,
    resolveCallEvidence,
    otherFixture: peerFixture = otherFixture,
    throwOnFailure = false,
  } = {}) {
    if (typeof driveCall !== "function") {
      throw new DispatchIsolationError("invalid_drive_call");
    }
    if (typeof resolveCallEvidence !== "function") {
      throw new DispatchIsolationError("invalid_call_evidence_resolver");
    }
    return async function isolatedDriveCall(input) {
      if (
        isPlainObject(input) &&
        input.candidateSha !== undefined &&
        input.candidateSha !== candidateSha
      ) {
        throw new DispatchIsolationError("candidate_sha_mismatch");
      }
      const preCall = await beforeCall({ callBinding });
      const driveResult = await driveCall(input);
      const resolved = await resolveCallEvidence(driveResult);
      if (!isPlainObject(resolved) || !isPlainObject(resolved.call)) {
        throw new DispatchIsolationError("invalid_call_evidence");
      }
      const postCall = await afterHangup({
        call: resolved.call,
        expectedOutcome: resolved.expectedOutcome ?? expectedOutcome,
        otherFixture: peerFixture,
        throwOnFailure,
      });
      return { driveResult, preCall, postCall };
    };
  }

  return Object.freeze({
    beforeCall,
    afterHangup,
    wrapDriveCall,
  });
}
