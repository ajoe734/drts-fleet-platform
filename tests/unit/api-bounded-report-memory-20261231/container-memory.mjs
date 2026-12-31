// Memory check of the real API image under the shared-dev limit (512 MiB, no
// swap) against an isolated PostGIS that carries the real migrations.
//
//   node tests/unit/api-bounded-report-memory-20261231/container-memory.mjs \
//     --base <old ref> --candidate <new ref> [--rounds 3] [--windows 1]
//     [--split-effects] [--parallel 4] [--out <dir>] [--keep]
//
// It builds one API image per commit from `git archive`, fills one synthetic
// data set (order list over 19.1 MB on the wire, a trace-log sort that spills
// 3.73-5.25 MB) and replays the renewal acceptance order of requests. Every
// window is a fresh container with its own copy of that database. The images
// run with their own start command; this file never passes a node option to
// them. Each version runs in three conditions:
//
//   auto    Node sees the 512 MiB and caps its own heap.
//   lazy    The environment allows a 2 GB heap, so Node collects late. This
//           is how the kill was first reproduced. A heap limit in the start
//           command overrides it, so such an image runs here as in `auto`.
//   hidden  Node cannot read the limit at all and sizes its heap, the young
//           generation included, for the whole machine. A heap limit in the
//           start command still leaves 48 MiB more heap than in `auto`.
//
// Which of the three the hosted service resembles was not measured.
//
// --split-effects also runs each version with the start command of the other
// one, which tells the effect of the queries from the effect of the command.
//
// It exits 1 when the candidate restarts, is killed, runs out of heap, answers
// anything but 200, or answers something else than the base. Everything it
// creates is named `brm-*` and removed at the end (--keep leaves it). Nothing
// outside this VM is touched. Let nothing else fill the caller's memory limit
// meanwhile: a throttled sampler misses peaks.

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cpus, loadavg, release, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const MIB = 1024 * 1024;
const LIMIT_MIB = 512;
const PG_IMAGE = "postgis/postgis:16-3.4";
const NETWORK = "brm-net";
const PG = "brm-pg";
const TEMPLATE = "brm_template";
const MIN_FREE_DISK_BYTES = 20 * 1000 ** 3;
const PROFILES = {
  auto: {},
  lazy: { nodeOptions: "--max-old-space-size=2048" },
  hidden: { hideLimit: true },
};

const SERVICE_DATE = "2026-12-31";
const EMPTY_DATE = "2027-01-04";
const TENANT = "tenant-demo-001";
const PARTNER = "partner-brm-000";
const AGENCY = {
  agencyId: "brm-agency",
  principalId: "brm-agency-principal",
  membershipId: "brm-agency-membership",
};

// Shared dev on 2026-12-31 (run 52956880846): 19,103,265 bytes of orders,
// 10,363,091 bytes of report jobs, sort files of 3,727,360-5,251,072 bytes.
const COUNTS = { orders: 4600, vehicles: 40, complaints: 360, reportJobs: 60 };
const ORDER_LIST_MIN_BYTES = 19_100_000;
const SPILL_BYTES = [3_727_360, 5_251_072];

function parseArgs(argv) {
  const args = {
    rounds: 3,
    windows: 1,
    parallel: 4,
    base: null,
    candidate: null,
    out: null,
    splitEffects: false,
    keep: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i];
    if (name === "--keep") args.keep = true;
    else if (name === "--split-effects") args.splitEffects = true;
    else if (["--rounds", "--windows", "--parallel"].includes(name))
      args[name.slice(2)] = Number(argv[(i += 1)]);
    else if (name === "--base") args.base = argv[(i += 1)];
    else if (name === "--candidate") args.candidate = argv[(i += 1)];
    else if (name === "--out") args.out = resolve(argv[(i += 1)]);
    else throw new Error(`Unknown argument ${name}`);
  }
  if (!args.base || !args.candidate)
    throw new Error("--base <ref> and --candidate <ref> are required");
  for (const name of ["rounds", "windows", "parallel"])
    if (!Number.isInteger(args[name]) || args[name] < 1)
      throw new Error(`--${name} must be a positive integer`);
  return args;
}

const log = (message) =>
  console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const mib = (bytes) => Math.round((bytes / MIB) * 10) / 10;

async function docker(...args) {
  const { stdout } = await exec("docker", args, { maxBuffer: 64 * MIB });
  return stdout.trim();
}

/** Run a command with `input` on stdin; reject with its stderr. */
function pipe(command, args, input) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", fail);
    child.on("close", (code) =>
      code === 0
        ? done(stdout.trim())
        : fail(new Error(`${command} exited ${code}: ${stderr.slice(-2000)}`)),
    );
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

const psql = (database, sql) =>
  pipe(
    "docker",
    [
      "exec",
      "-i",
      PG,
      "psql",
      "-h",
      "127.0.0.1",
      "-U",
      "postgres",
      "-qAt",
    ].concat(["-v", "ON_ERROR_STOP=1", "-d", database]),
    sql,
  );

// ---------------------------------------------------------------- data set

const pad = (value, width) => String(value).padStart(width, "0");
const DAY = 86_400_000;
const FIRST_DAY = Date.parse("2026-04-05T00:00:00.000Z");
const LAST_DAY = Date.parse(`${SERVICE_DATE}T00:00:00.000Z`);
const at = (time, minutes = 0) =>
  new Date(time + minutes * 60_000).toISOString();

const address = (index, label) => ({
  address: `合成市測試區量測路${(index % 300) + 1}號${label}`,
  normalizedAddress: `合成市測試區量測路${(index % 300) + 1}號${label}`,
  lat: 24 + (index % 1000) / 10_000,
  lng: 121 + (index % 1000) / 10_000,
  geocodeProvider: "mock",
  geocodeConfidence: "high",
  coordinateSource: "geocoded",
  coordinateAccuracyM: 12,
  providerCandidateId: `brm-candidate-${index}-${label}`,
});

const auditStop = (kind, stop) => ({
  kind,
  addressText: stop.address,
  location: { lat: stop.lat, lng: stop.lng },
  coordinateProvenance: null,
  provenanceComplete: false,
  missingItems: [],
});

/**
 * One order with its jobs, assignments, tasks and trace logs. The mix covers
 * reservations, trips whose Taipei and UTC dates differ (every hour of the day
 * is used), reopened dispatches, reassignments and cancellations.
 */
function orderBundle(index) {
  const orderId = `brm-order-${pad(index, 5)}`;
  // The last 60 orders belong to the previewed service date.
  const days = Math.round((LAST_DAY - FIRST_DAY) / DAY);
  const day =
    index >= COUNTS.orders - 60 ? LAST_DAY : FIRST_DAY + (index % days) * DAY;
  const created = day + ((index * 397) % 1440) * 60_000;
  const createdAt = at(created);
  const reservation = index % 3 === 0;
  const windowStart = reservation
    ? created + (index % 5) * 6 * 3_600_000
    : null;
  const cancelled = index % 11 < 5;
  const assigned = !cancelled || index % 2 === 0;
  const reopened = assigned && index % 10 === 0;
  const pickup = address(index, "上車");
  const dropoff = address(index + 7, "下車");
  const updatedAt = at(created, 75);
  const order = {
    orderId,
    orderNo: `BRM-${pad(index, 6)}`,
    orderSource: ["portal", "phone", "api", "concierge", "app"][index % 5],
    orderDomain: "owned",
    tenantId: index % 4 === 0 ? null : TENANT,
    partnerId: index % 4 === 1 ? PARTNER : null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    serviceBucket: index % 2 === 0 ? "business_dispatch" : "standard_taxi",
    dispatchSemantics: reservation ? "reservation" : "realtime",
    businessDispatchSubtype: index % 2 === 0 ? "enterprise_dispatch" : null,
    status: cancelled ? "cancelled" : "completed",
    pickup,
    dropoff,
    passenger: { name: `合成乘客 ${index}`, phone: "+886900000000" },
    bookingId: `brm-booking-${pad(index, 5)}`,
    bookingType: reservation ? "reservation" : "on_demand",
    etaSnapshot: { etaMinutes: 9, calculatedAt: createdAt },
    callId: null,
    recordingId: null,
    reservationWindowStart: windowStart === null ? null : at(windowStart),
    reservationWindowEnd: windowStart === null ? null : at(windowStart, 30),
    recurrenceRule: null,
    modifiableUntil: null,
    cancelableUntil: null,
    bookedBy: { name: "合成承辦", email: "synthetic@example.invalid" },
    onsiteContact: { name: "合成聯絡人", phone: "+886900000001" },
    costCenter: "BRM-CC",
    vehiclePreference: null,
    benefitReference: null,
    direction: null,
    flightNo: null,
    terminal: null,
    luggageCount: null,
    notes: `合成資料，僅供記憶體量測。${"備註".repeat(index % 24)}`,
    fixedPrice: false,
    quotedFare: { amountMinor: 32_000 + index, currency: "TWD" },
    quotedFareSource: null,
    quotedFareRuleVersion: "brm-v1",
    manualFareOverride: null,
    exceptionHold: null,
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    approvalState: "not_required",
    approvalRequestIds: [],
    complianceFlags: [],
    spatialAudit: {
      snapshotId: `brm-audit-${pad(index, 5)}`,
      snapshotVersion: 1,
      capturedAt: createdAt,
      capturedReason: "order_created",
      actorId: "brm-actor",
      actorType: "ops_user",
      surface: "ops_console",
      serviceProductType: null,
      decision: "allowed",
      stops: [auditStop("pickup", pickup), auditStop("dropoff", dropoff)],
      serviceAreaEvaluation: null,
      serviceAreaCodes: ["BRM-AREA"],
      geometryVersionRefs: ["brm-geometry-v1"],
      reasonCodes: [],
      reasonMessages: [],
      missingItems: [],
      auditEvents: [
        {
          auditId: `brm-event-${pad(index, 5)}`,
          actionName: "order_created",
          actorId: "brm-actor",
          actorType: "ops_user",
          createdAt,
        },
      ],
    },
    mapFallbackReview: null,
    cancelledAt: cancelled ? updatedAt : null,
    cancelReason: cancelled ? "synthetic_cancel" : null,
    reservationHoldStatus: "not_required",
    reservationHoldId: null,
    reservationHoldExpiresAt: null,
    dispatchAttemptCount: 1,
    lastDispatchFailureReason: null,
    noSupplyEscalation: null,
    dispatchTimeout: null,
    referralPassengerLifecycle: null,
    createdAt,
    updatedAt,
  };

  const bundle = { order, jobs: [], assignments: [], tasks: [], traces: [] };
  const trace = (eventType, minutes, details = {}) =>
    bundle.traces.push({
      traceId: `brm-trace-${pad(index, 5)}-${bundle.traces.length}`,
      orderId,
      eventType,
      message: `Synthetic ${eventType}`,
      createdAt: at(created, minutes),
      details: { actorId: "brm-actor", ...details },
    });
  trace("order.ready_for_dispatch", 0);
  const rounds = reopened ? 2 : 1;
  for (let round = 0; round < rounds; round += 1) {
    const start = 2 + round * 12;
    const last = round === rounds - 1;
    const dispatchJobId = `brm-job-${pad(index, 5)}-${round}`;
    bundle.jobs.push({
      dispatchJobId,
      orderId,
      status: assigned && last ? "assigned" : "cancelled",
      mode: "auto",
      latestEtaMinutes: 6 + (index % 9),
      createdAt: at(created, start),
      updatedAt: at(created, start + 3),
    });
    if (!assigned) continue;
    // Every seventh final round is reassigned once inside the same job.
    const offers = last && index % 7 === 0 ? 2 : 1;
    for (let offer = 0; offer < offers; offer += 1) {
      const key = `${pad(index, 5)}-${round}-${offer}`;
      const vehicle = (index + round + offer) % COUNTS.vehicles;
      const current = last && offer === offers - 1;
      const status = !current
        ? "rejected"
        : cancelled
          ? "cancelled"
          : "completed";
      const offeredAt = at(created, start + 1 + offer * 2);
      const taskId = `brm-task-${key}`;
      bundle.assignments.push({
        assignmentId: `brm-assignment-${key}`,
        dispatchJobId,
        orderId,
        taskId,
        vehicleId: `brm-vehicle-${pad(vehicle, 2)}`,
        driverId: `brm-driver-${pad(vehicle, 2)}`,
        assignmentType: "metered",
        status,
        acceptedAt: current ? offeredAt : null,
        rejectedAt: current ? null : offeredAt,
        rejectReasonCode: current ? null : "synthetic_reject",
        createdAt: offeredAt,
        updatedAt: at(created, start + 2 + offer * 2),
      });
      const finished = current && !cancelled;
      bundle.tasks.push({
        taskId,
        orderId,
        dispatchJobId,
        assignmentId: `brm-assignment-${key}`,
        driverId: `brm-driver-${pad(vehicle, 2)}`,
        vehicleId: `brm-vehicle-${pad(vehicle, 2)}`,
        sourcePlatform: null,
        routeProvided: false,
        waypoints: [
          { sequence: 1, label: "上車", ...point(pickup) },
          { sequence: 2, label: "下車", ...point(dropoff) },
        ],
        status,
        acceptedAt: current ? offeredAt : null,
        departedAt: null,
        arrivedPickupAt: finished ? at(created, 30) : null,
        startedAt: finished ? at(created, 34) : null,
        completedAt: current ? at(created, 70) : null,
        actualDistanceKm: finished ? 8.4 : null,
        actualDurationSec: finished ? 2160 : null,
        fare: finished ? { amountMinor: 32_000, currency: "TWD" } : null,
        proof: null,
      });
      trace("dispatch.assigned", start + 1 + offer * 2, { taskId });
      if (!current)
        trace("dispatch.redispatch_required", start + 2, { taskId });
      if (finished) {
        trace("driver.arrived_pickup", 30, { taskId });
        trace("driver.started_trip", 34, { taskId });
        trace("driver.completed_trip", 70, { taskId });
      }
    }
  }
  return bundle;
}

const point = ({ address: text, lat, lng }) => ({ address: text, lat, lng });

function vehicleRecord(index) {
  return {
    vehicleId: `brm-vehicle-${pad(index, 2)}`,
    plateNo: `BRM-${pad(index, 4)}`,
    createdAt: at(FIRST_DAY),
    operatingArea: `BRM-AREA-${index % 3}`,
    supportedServiceBuckets: ["standard_taxi", "business_dispatch"],
    dispatchableFlag: false,
    exclusivityApproved: true,
    insuranceStatus: "valid",
    updatedAt: at(FIRST_DAY),
  };
}

function complaintRecord(index) {
  const created = FIRST_DAY + ((index * 13) % 265) * DAY + index * 60_000;
  return {
    caseNo: `BRM-CASE-${pad(index, 4)}`,
    caseSource: "ops",
    relatedOrderId:
      index % 9 === 0
        ? null
        : `brm-order-${pad((index * 37) % COUNTS.orders, 5)}`,
    relatedCallId: null,
    relatedIncidentId: null,
    category: ["driver_service", "fare_dispute", "late_arrival"][index % 3],
    severity: index % 4 === 0 ? "high" : "normal",
    description: "合成客訴，僅供記憶體量測。",
    assigneeId: null,
    status: index % 2 === 0 ? "closed" : "new",
    slaDueAt: at(created, 3 * 1440),
    slaBreach: false,
    reopenCount: 0,
    resolutionCode: null,
    closingNote: null,
    createdAt: at(created),
    updatedAt: at(created, 1440),
  };
}

/** Completed daily exports, as the shared environment keeps them. */
function reportJobRecord(index, rows) {
  const createdAt = at(FIRST_DAY + index * DAY);
  const jobId = `BRM-JOB-${pad(index, 4)}`;
  return {
    jobId,
    jobType: "daily_dispatch_record",
    format: "csv",
    status: "completed",
    filters: {},
    artifact: null,
    rows: Array.from({ length: rows }, (_, row) => ({
      serviceDate: "2026-11-20",
      orderId: `brm-history-${index}-${row}`,
      orderNo: `BRM-H-${index}-${row}`,
      orderSource: "tenant_portal",
      tenantId: TENANT,
      partnerId: PARTNER,
      serviceProductCode: "enterprise_dispatch",
      requestedAt: createdAt,
      reservationTime: createdAt,
      pickupAddressSnapshot: "合成市測試區量測路一號",
      dropoffAddressSnapshot: "合成市測試區量測路二號",
      firstDispatchAt: createdAt,
      firstAssignedAt: createdAt,
      finalDriverId: "brm-driver-00",
      finalVehicleId: "brm-vehicle-00",
      finalPlateNo: "BRM-0000",
      etaSecondsAtAssignment: 540,
      arrivedPickupAt: createdAt,
      tripStartedAt: createdAt,
      tripCompletedAt: createdAt,
      finalStatus: "completed",
      redispatchCount: 0,
      cancellationReason: null,
      complaintCount: 0,
      generatedAt: createdAt,
    })),
    partnerRevenueRows: [],
    settlementMatrix: [],
    createdAt,
    updatedAt: createdAt,
  };
}

/** COPY of JSON documents into `target`, columns taken from the document. */
const copyDocuments = (target, columns, documents) =>
  [
    "CREATE TEMP TABLE brm_in (record jsonb);",
    "COPY brm_in FROM STDIN WITH (FORMAT csv, DELIMITER E'\\x02', QUOTE E'\\x01');",
    ...documents.map((document) => `\x01${JSON.stringify(document)}\x01`),
    "\\.",
    `INSERT INTO ${target} (${Object.keys(columns).join(", ")}, record)`,
    `SELECT ${Object.values(columns).join(", ")}, record FROM brm_in;`,
    "DROP TABLE brm_in;",
  ].join("\n");

const field = (name) => `record->>'${name}'`;
const time = (...names) =>
  `(COALESCE(${names.map(field).join(", ")}))::timestamptz`;

/** The agency identity behind the twelve-month complaint statistics route. */
function agencyMembershipSql() {
  const createdAt = at(FIRST_DAY);
  const shared = { sourceRef: null, createdAt, updatedAt: createdAt };
  const principal = {
    ...shared,
    principalId: AGENCY.principalId,
    issuer: "brm",
    subject: "brm",
    principalType: "human",
    email: null,
    emailVerified: false,
    displayName: null,
    status: "active",
  };
  const membership = {
    ...shared,
    membershipId: AGENCY.membershipId,
    principalId: AGENCY.principalId,
    realm: "agency",
    scopeRef: `agency:${AGENCY.agencyId}`,
    tenantId: null,
    partnerId: null,
    status: "active",
    invitedByPrincipalId: null,
    invitationId: null,
  };
  const role = {
    ...shared,
    roleBindingId: "brm-agency-role",
    membershipId: AGENCY.membershipId,
    roleCode: "agency_viewer",
    grantedByPrincipalId: null,
    approvalId: null,
    validFrom: createdAt,
    validTo: "2036-01-01T00:00:00.000Z",
  };
  const stamps = {
    created_at: time("createdAt"),
    updated_at: time("updatedAt"),
  };
  return [
    copyDocuments(
      "iam.identity_principals",
      {
        principal_id: field("principalId"),
        issuer: field("issuer"),
        subject: field("subject"),
        principal_type: field("principalType"),
        account_status: field("status"),
        ...stamps,
      },
      [principal],
    ),
    copyDocuments(
      "iam.identity_memberships",
      {
        membership_id: field("membershipId"),
        principal_id: field("principalId"),
        realm: field("realm"),
        scope_ref: field("scopeRef"),
        membership_status: field("status"),
        ...stamps,
      },
      [membership],
    ),
    copyDocuments(
      "iam.identity_role_bindings",
      {
        role_binding_id: field("roleBindingId"),
        membership_id: field("membershipId"),
        role_code: field("roleCode"),
        valid_from: time("validFrom"),
        valid_to: time("validTo"),
        ...stamps,
      },
      [role],
    ),
  ];
}

function seedSql() {
  const bundles = Array.from({ length: COUNTS.orders }, (_, i) =>
    orderBundle(i),
  );
  const flat = (name) => bundles.flatMap((bundle) => bundle[name]);
  const both = { created_at: time("createdAt"), updated_at: time("updatedAt") };
  const complaints = Array.from({ length: COUNTS.complaints }, (_, i) =>
    complaintRecord(i),
  );
  return [
    copyDocuments(
      "ops.phase1_owned_orders",
      {
        order_id: field("orderId"),
        order_no: field("orderNo"),
        status: field("status"),
        order_source: field("orderSource"),
        service_bucket: field("serviceBucket"),
        dispatch_semantics: field("dispatchSemantics"),
        ...both,
      },
      bundles.map((bundle) => bundle.order),
    ),
    copyDocuments(
      "ops.phase1_dispatch_jobs",
      {
        dispatch_job_id: field("dispatchJobId"),
        order_id: field("orderId"),
        status: field("status"),
        ...both,
      },
      flat("jobs"),
    ),
    copyDocuments(
      "ops.phase1_dispatch_assignments",
      {
        assignment_id: field("assignmentId"),
        dispatch_job_id: field("dispatchJobId"),
        order_id: field("orderId"),
        task_id: field("taskId"),
        status: field("status"),
        ...both,
      },
      flat("assignments"),
    ),
    copyDocuments(
      "ops.phase1_driver_tasks",
      {
        task_id: field("taskId"),
        order_id: field("orderId"),
        dispatch_job_id: field("dispatchJobId"),
        assignment_id: field("assignmentId"),
        status: field("status"),
        created_at: `COALESCE(${time("acceptedAt")}, now())`,
        updated_at: `COALESCE(${time("completedAt", "acceptedAt")}, now())`,
      },
      flat("tasks"),
    ),
    copyDocuments(
      "ops.phase1_dispatch_trace_logs",
      {
        trace_id: field("traceId"),
        order_id: field("orderId"),
        event_type: field("eventType"),
        created_at: time("createdAt"),
      },
      flat("traces"),
    ),
    copyDocuments(
      "crm.phase1_complaint_cases",
      {
        case_no: field("caseNo"),
        status: field("status"),
        sla_due_at: time("slaDueAt"),
        ...both,
      },
      complaints,
    ),
    copyDocuments(
      "crm.phase1_complaint_timelines",
      {
        entry_id: field("entryId"),
        case_no: field("caseNo"),
        action: field("action"),
        created_at: time("createdAt"),
      },
      complaints
        .filter((item) => item.status === "closed")
        .map((item) => ({
          entryId: `tl-${item.caseNo}`,
          caseNo: item.caseNo,
          action: "case_closed",
          note: "synthetic",
          createdAt: item.updatedAt,
        })),
    ),
    copyDocuments(
      "reg.phase1_registry_vehicles",
      {
        vehicle_id: field("vehicleId"),
        plate_no: field("plateNo"),
        operating_area: field("operatingArea"),
        dispatchable_flag: "false",
        insurance_status: field("insuranceStatus"),
        updated_at: time("updatedAt"),
      },
      Array.from({ length: COUNTS.vehicles }, (_, i) => vehicleRecord(i)),
    ),
    copyDocuments(
      "admin.phase1_report_jobs",
      {
        job_id: field("jobId"),
        job_type: field("jobType"),
        status: field("status"),
        ...both,
      },
      Array.from({ length: COUNTS.reportJobs }, (_, i) =>
        reportJobRecord(i, 185),
      ),
    ),
    // Every six hours, three areas, two products: the supply half of R09/R10.
    `INSERT INTO reporting.dispatchable_supply_snapshots
       (snapshot_at, business_area, service_product_code,
        dispatchable_vehicle_count, available_driver_count, source_health,
        generated_at)
     SELECT snapshot_at, 'BRM-AREA-' || area, product, 3 + area, 3 + area,
       CASE WHEN extract(hour FROM snapshot_at) = 12 THEN 'location_stale'
         ELSE 'complete' END, snapshot_at
     FROM generate_series('${at(FIRST_DAY)}'::timestamptz,
         '${at(LAST_DAY)}'::timestamptz, interval '6 hours') AS snapshot_at,
       generate_series(0, 2) AS area,
       unnest(ARRAY['taxi_realtime', 'enterprise_dispatch']) AS product;`,
    `INSERT INTO core.regulatory_agencies
       (agency_id, agency_code, display_name, status, created_at, updated_at)
     VALUES ('${AGENCY.agencyId}', 'BRM', '合成機關', 'active', now(), now());`,
    ...agencyMembershipSql(),
    "ANALYZE;",
  ].join("\n");
}

// ------------------------------------------------------------ environment

async function buildImage(sha) {
  const tag = `brm-api:${sha.slice(0, 12)}`;
  const present = await docker("images", "-q", tag);
  if (present) return tag;
  log(`building ${tag}`);
  await exec(
    "bash",
    [
      "-c",
      `set -o pipefail; git archive ${sha} package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json patches packages apps/api | docker build -q -t ${tag} -f apps/api/Dockerfile -`,
    ],
    { cwd: ROOT, maxBuffer: 64 * MIB },
  );
  return tag;
}

/** The image's own start command, as Docker runs it. */
const startCommand = async (image) =>
  JSON.parse(await docker("inspect", "-f", "{{json .Config.Cmd}}", image));

/** `image` with the start command of `other` and nothing else changed. */
async function withCommandOf(image, other) {
  const tag = `${image}-swapped`;
  await pipe(
    "docker",
    ["build", "-q", "-t", tag, "-"],
    `FROM ${image}\nCMD ${JSON.stringify(await startCommand(other))}\n`,
  );
  return tag;
}

async function startDatabase() {
  await docker("rm", "-fv", PG).catch(() => undefined);
  await docker("network", "create", NETWORK).catch(() => undefined);
  await docker(
    ...["run", "-d", "--name", PG, "--network", NETWORK],
    ...["-e", "POSTGRES_PASSWORD=postgres", "-v", `${ROOT}:/repo:ro`],
    ...[PG_IMAGE, "-c", "fsync=off", "-c", "synchronous_commit=off"],
    ...["-c", "full_page_writes=off", "-c", "log_temp_files=0"],
    ...["-c", "max_connections=200"],
  );
  for (let attempt = 0; ; attempt += 1) {
    const ready = await psql("postgres", "SELECT 1").catch(() => null);
    if (ready === "1") break;
    if (attempt > 60) throw new Error("PostgreSQL did not start");
    await sleep(1000);
  }
  await psql("postgres", `CREATE DATABASE ${TEMPLATE}`);
  log("applying the repository migrations");
  await docker(
    ...["exec", "-e"],
    `DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/${TEMPLATE}`,
    ...[PG, "bash", "/repo/operations/database/db-apply.sh"],
  );
  log("loading the synthetic data set");
  await psql(TEMPLATE, seedSql());
}

/** Bytes of the temp files the whole-table trace sort spills, as shared dev logs. */
async function measureTraceSpill() {
  await psql(
    TEMPLATE,
    "\\o /dev/null\nSELECT record FROM ops.phase1_dispatch_trace_logs ORDER BY created_at DESC;",
  );
  const { stderr } = await exec("docker", ["logs", PG], {
    maxBuffer: 64 * MIB,
  });
  const files = [...stderr.matchAll(/temporary file:.*size (\d+)/g)];
  return files.map((match) => Number(match[1]));
}

const API_ENV = {
  NODE_ENV: "production",
  DRTS_ENV: "development",
  AUTH_MODE: "explicit",
  API_PORT: "3001",
  DATABASE_POOL_MAX: "6",
  JWT_ISSUER: "drts-local",
  JWT_AUDIENCE: "drts-api",
  JWT_SECRET: randomBytes(24).toString("hex"),
  CONTROLLED_DOWNLOAD_SIGNING_SECRET: randomBytes(24).toString("hex"),
  MAP_PROVIDER_MODE: "mock",
  MAP_PROVIDER_BACKEND: "mock",
  MAP_PROVIDER_NAME: "mock",
  // The five-minute snapshot writer would change R09/R10 between two runs;
  // the data set carries fixed snapshots instead.
  REPORTING_SNAPSHOT_SCHEDULER_ENABLED: "false",
};

// Mounted over /sys/fs/cgroup, it leaves Node no limit to read. The kernel
// enforces the limit all the same.
const EMPTY_DIRECTORY = mkdtempSync(join(tmpdir(), "brm-no-cgroup-"));

/** API container under the shared-dev limits, on its own copy of the data. */
async function startApi({ name, image, memoryMib, nodeOptions, hideLimit }) {
  const database = name.replaceAll("-", "_");
  await docker("rm", "-fv", name).catch(() => undefined);
  await psql("postgres", `DROP DATABASE IF EXISTS ${database}`);
  await psql("postgres", `CREATE DATABASE ${database} TEMPLATE ${TEMPLATE}`);
  const env = {
    ...API_ENV,
    DATABASE_URL: `postgresql://postgres:postgres@${PG}:5432/${database}`,
    ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}),
  };
  await docker(
    ...["run", "-d", "--name", name, "--network", NETWORK],
    ...["-p", "127.0.0.1::3001", "--cpus", "1", "--restart", "always"],
    // memory-swap equal to memory leaves no swap to the container.
    ...["--memory", `${memoryMib}m`, "--memory-swap", `${memoryMib}m`],
    ...(hideLimit ? ["-v", `${EMPTY_DIRECTORY}:/sys/fs/cgroup:ro`] : []),
    ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    image,
  );
  return { name, database };
}

async function inspect(name) {
  const [state] = JSON.parse(await docker("inspect", name));
  return {
    id: state.Id,
    restartCount: state.RestartCount,
    oomKilled: state.State.OOMKilled,
    running: state.State.Running,
    exitCode: state.State.ExitCode,
    memory: state.HostConfig.Memory,
    memorySwap: state.HostConfig.MemorySwap,
    port: state.NetworkSettings.Ports["3001/tcp"]?.[0]?.HostPort ?? null,
  };
}

// Making an export file keeps the API busy for up to seven seconds here. It
// then drops connections that were idle for six, with the request already sent
// on them, and that looks like a crash. So no connection is used twice.
const ONCE = { connection: "close" };

async function waitHealthy(name, timeoutMs = 90_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const { port } = await inspect(name);
    if (port) {
      const ok = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: ONCE,
        signal: AbortSignal.timeout(2000),
      })
        .then((response) => response.ok)
        .catch(() => false);
      if (ok) return `http://127.0.0.1:${port}`;
    }
    await sleep(250);
  }
  throw new Error(`${name} did not become healthy`);
}

/**
 * Runs inside the container and asks the API process itself (process 1): a
 * second `node` would not carry the options of the start command.
 */
const HEAP_SCRIPT = String.raw`
process.kill(1, "SIGUSR1");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
(async () => {
  let targets;
  for (let attempt = 0; !targets; attempt += 1) {
    targets = await fetch("http://127.0.0.1:9229/json/list")
      .then((response) => response.json())
      .catch(() => null);
    if (attempt > 100) throw new Error("the inspector did not open");
    await wait(100);
  }
  const socket = new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.onopen = done;
    socket.onerror = fail;
  });
  const reply = new Promise((done) => {
    socket.onmessage = (message) => done(JSON.parse(message.data));
  });
  const expression = "(" + (() => {
    const load = process.getBuiltinModule;
    setTimeout(() => load("inspector").close(), 200);
    return {
      pid: process.pid,
      nodeArguments: process.execArgv,
      visibleLimitMiB: Math.round(process.constrainedMemory() / 1048576),
      heapLimitMiB: Math.round(
        load("v8").getHeapStatistics().heap_size_limit / 1048576,
      ),
    };
  }) + ")()";
  const params = { expression, returnByValue: true };
  socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params }));
  console.log(JSON.stringify((await reply).result.result.value));
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
`;

const readHeapLimit = async (name) =>
  JSON.parse(
    await pipe("docker", ["exec", "-i", name, "node", "-"], HEAP_SCRIPT),
  );

/** Container memory every 20 ms, straight from its cgroup. */
function sampleMemory(id) {
  const directory = `/sys/fs/cgroup/system.slice/docker-${id}.scope`;
  const read = () => {
    try {
      const current = Number(
        readFileSync(join(directory, "memory.current"), "utf8"),
      );
      const stat = readFileSync(join(directory, "memory.stat"), "utf8");
      return { current, anon: Number(/^anon (\d+)/m.exec(stat)?.[1] ?? 0) };
    } catch {
      return null; // The cgroup is gone while the container restarts.
    }
  };
  let peak = { current: 0, anon: 0 };
  const timer = setInterval(() => {
    const now = read();
    if (!now) return;
    peak = {
      current: Math.max(peak.current, now.current),
      anon: Math.max(peak.anon, now.anon),
    };
  }, 20);
  return {
    read,
    /** Peak since the last call. */
    take() {
      const seen = peak;
      peak = read() ?? { current: 0, anon: 0 };
      return { currentMiB: mib(seen.current), anonMiB: mib(seen.anon) };
    },
    stop: () => clearInterval(timer),
  };
}

/** `die` and `oom` events of one container; docker clears OOMKilled on restart. */
function watchEvents(name) {
  let output = "";
  const child = spawn("docker", [
    ...[
      "events",
      "--format",
      '{{.Time}} {{.Action}} {{index .Actor.Attributes "exitCode"}}',
    ],
    ...["--filter", `container=${name}`],
    ...["--filter", "event=oom", "--filter", "event=die"],
  ]);
  child.stdout.on("data", (chunk) => (output += chunk));
  return {
    events: () =>
      output
        .split("\n")
        .filter(Boolean)
        .map((line) => line.trim()),
    stop: () => child.kill(),
  };
}

// --------------------------------------------------------------- requests

const OPS = {
  "x-actor-type": "ops_user",
  "x-actor-id": "brm-ops",
  "x-realm": "ops",
};
const AGENCY_HEADERS = {
  "x-actor-type": "agency_user",
  "x-realm": "agency",
  "x-actor-id": AGENCY.principalId,
  "x-agency-id": AGENCY.agencyId,
  "x-membership-id": AGENCY.membershipId,
  "x-scopes": "agency:reports:read",
};

const DAILY = "/api/reports/daily-dispatch-records";
const WINDOW_6 = "periodMonthFrom=2026-07&periodMonthTo=2026-12";
const WINDOW_12 = "periodMonthFrom=2026-01&periodMonthTo=2026-12";

const get = (path, headers = OPS) => ({ method: "GET", path, headers });
const post = (path, body, extra = {}) => ({
  method: "POST",
  path,
  headers: { ...OPS, "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
});

async function send(base, request, timeoutMs = 60_000) {
  const startedAt = performance.now();
  try {
    const response = await fetch(base + request.path, {
      method: request.method,
      headers: { ...request.headers, ...ONCE },
      ...(request.body === undefined ? {} : { body: request.body }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      contentLength: response.headers.get("content-length"),
      body,
      ms: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    return {
      status: 0,
      error: error.cause?.code ?? error.name,
      body: Buffer.alloc(0),
      ms: Math.round(performance.now() - startedAt),
    };
  }
}

// Clock readings and generated identifiers; everything else must be equal.
const CLOCK_KEYS = new Set([
  "timestamp",
  "request_id",
  "trace_id",
  "generated_at",
  "complaint_statistics_as_of",
  "statistics_as_of",
]);
const withoutClock = (value) =>
  JSON.stringify(value, (key, item) =>
    CLOCK_KEYS.has(key) ? undefined : item,
  );

/** Create one export per format, wait for it and download it. */
async function exportDaily(base, round) {
  const formats = ["csv", "xlsx", "pdf"];
  const results = await Promise.all(
    formats.map(async (format) => {
      const created = await send(
        base,
        post(
          "/api/reports/jobs",
          {
            jobType: "daily_dispatch_record",
            format,
            filters: { serviceDate: SERVICE_DATE },
          },
          { "idempotency-key": `brm-${round}-${format}` },
        ),
      );
      if (created.status !== 201)
        return { format, status: created.status, error: created.error };
      const jobId = JSON.parse(created.body).data.job_id;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const job = await send(base, get(`/api/reports/${jobId}`));
        const status =
          job.status === 200 ? JSON.parse(job.body).data.status : job.status;
        if (status === "completed") {
          const artifact = await send(
            base,
            get(`/api/reports/${jobId}/artifact`),
          );
          return {
            format,
            status: artifact.status,
            bytes: artifact.body.length,
            rows: withoutClock(JSON.parse(job.body).data.rows),
          };
        }
        if (job.status !== 200 || status === "failed")
          return { format, status, error: job.error };
        // The API refuses a caller for five minutes after 60 reads of a route
        // within one minute, and all three formats share that budget.
        await sleep(2000);
      }
      return { format, status: "timeout" };
    }),
  );
  return {
    status: results.every((item) => item.status === 200) ? 200 : 0,
    detail: results.map((item) => ({ ...item, rows: undefined })),
    // Artifacts carry their creation time; the exported rows are compared.
    body: Buffer.from(JSON.stringify(results.map((item) => item.rows ?? null))),
    ms: null,
  };
}

const single = (request) => (base) => send(base, request);

/** The renewal acceptance order: preview, rebuild, export, orders, next day. */
const STEPS = [
  ["daily preview", single(get(`${DAILY}?serviceDate=${SERVICE_DATE}`))],
  [
    "daily rebuild",
    single(post(`${DAILY}/rebuild`, { serviceDate: SERVICE_DATE })),
  ],
  [
    "daily preview after rebuild",
    single(get(`${DAILY}?serviceDate=${SERVICE_DATE}`)),
  ],
  ["daily export csv+xlsx+pdf", exportDaily],
  ["report job list", single(get("/api/reports/jobs"))],
  ["order list", single(get("/api/orders"))],
  [
    "empty day preview + incidents + health x2",
    async (base) => {
      const answers = await Promise.all([
        send(base, get(`${DAILY}?serviceDate=${EMPTY_DATE}`)),
        send(base, get("/api/incidents")),
        send(base, get("/api/health")),
        send(base, get("/api/health")),
      ]);
      return {
        status: answers.every((item) => item.status === 200) ? 200 : 0,
        detail: answers.map(({ status, ms }) => ({ status, ms })),
        body: answers[0].body,
        ms: Math.max(...answers.map((item) => item.ms)),
      };
    },
  ],
  [
    "six-month operations summary",
    single(get(`/api/reports/operations-summary/preview?${WINDOW_6}`)),
  ],
  [
    "twelve-month complaint statistics",
    single(
      get(
        `/api/agency/reports/complaint-monthly-statistics?${WINDOW_12}`,
        AGENCY_HEADERS,
      ),
    ),
  ],
];

const answered = (step) => step.status === 200 || step.status === 201;

const canonical = (body) => {
  try {
    return withoutClock(JSON.parse(body));
  } catch {
    return body.toString("latin1");
  }
};

/** Fingerprints of the two report tables, without the time they were written. */
async function storedReportTables(database) {
  const output = await psql(
    database,
    `SELECT md5(COALESCE(string_agg((to_jsonb(r) - 'generated_at')::text, '|' ORDER BY r.service_date, r.order_id), '')) || ' ' || count(*) FROM reporting.dispatch_daily_records r;
     SELECT md5(COALESCE(string_agg((to_jsonb(m) - 'generated_at')::text, '|' ORDER BY m.period_month, m.business_area, m.service_product_code), '')) || ' ' || count(*) FROM reporting.monthly_operations_summaries m;`,
  );
  return output.split("\n");
}

/** The acceptance order, `rounds` times, in one container. */
async function runRounds({ rounds, ...options }) {
  const { name, image } = options;
  const container = await startApi(options);
  const watcher = watchEvents(name);
  let base = await waitHealthy(name);
  const { id, memory, memorySwap } = await inspect(name);
  const sampler = sampleMemory(id);
  await sleep(4000); // Start-up work (outbox, first sweeps) settles.
  const startPeak = sampler.take();
  const idle = sampler.read();
  const heap = await readHeapLimit(name);
  const steps = [];
  const answers = new Map();
  for (let round = 1; round <= rounds; round += 1) {
    for (const [step, run] of STEPS) {
      const before = await inspect(name);
      if (
        !before.running ||
        before.restartCount !== (steps.at(-1)?.restarts ?? 0)
      )
        base = await waitHealthy(name);
      sampler.take();
      const answer = await run(base, round);
      await sleep(300); // Shared dev died about 2 s after the answer was sent.
      const peak = sampler.take();
      const { restartCount } = await inspect(name);
      const text = canonical(answer.body);
      answers.set(`${round}/${step}`, text);
      steps.push({
        round,
        step,
        status: answer.status,
        ...(answer.error ? { error: answer.error } : {}),
        ...(answer.detail ? { detail: answer.detail } : {}),
        ms: answer.ms,
        bytes: answer.body.length,
        peakMiB: peak.currentMiB,
        peakAnonMiB: peak.anonMiB,
        restarts: restartCount,
        contentSha256: sha256(text),
      });
      if (restartCount > before.restartCount || answer.status === 0)
        await waitHealthy(name).then((next) => (base = next));
    }
  }
  await sleep(2500);
  const end = await inspect(name);
  const tail = sampler.take();
  sampler.stop();
  const events = watcher.events();
  watcher.stop();
  const stored = await storedReportTables(container.database);
  const { stdout, stderr } = await exec(
    "docker",
    ["logs", "--tail", "40", name],
    { maxBuffer: 64 * MIB },
  );
  const { stdout: heapMessages } = await exec("bash", [
    "-c",
    'docker logs "$0" 2>&1 | grep -c "JavaScript heap out of memory" || true',
    name,
  ]);
  await docker("stop", "-t", "20", name);
  const stopped = await inspect(name);
  return {
    answers,
    report: {
      container: name,
      image,
      command: await startCommand(image),
      limits: { memory, memorySwap, cpus: 1 },
      nodeOptions: options.nodeOptions ?? null,
      ...heap,
      startPeakMiB: startPeak.currentMiB,
      idleMiB: mib(idle.current),
      idleAnonMiB: mib(idle.anon),
      restartCount: end.restartCount,
      // docker clears OOMKilled when it restarts the container.
      oomKilled: end.oomKilled || events.some((event) => /\boom$/.test(event)),
      heapOutOfMemory: Number(heapMessages) > 0,
      // Of every process that ended by itself, and of the final docker stop.
      exitCodes: events
        .map((event) => /\bdie (\d+)$/.exec(event)?.[1])
        .filter(Boolean)
        .map(Number),
      stopExitCode: stopped.exitCode,
      ...(steps.every(answered)
        ? {}
        : { logTail: `${stdout}${stderr}`.split("\n") }),
      events,
      settledMiB: tail.currentMiB,
      storedTables: stored,
      steps,
    },
  };
}

// ------------------------------------------------------------- comparison

/**
 * Every answer of both versions, step by step. A step the old version died in
 * has no answer in that round; each step must still have one from each side.
 */
function compareRounds(runs) {
  return STEPS.map(([step]) => step)
    .filter((step) => step !== "report job list") // Random ids, wall-clock times.
    .map((step) => {
      const hashes = (version) =>
        runs
          .filter((run) => run.version === version)
          .flatMap((run) => run.steps)
          .filter((item) => item.step === step && answered(item))
          .map((item) => item.contentSha256);
      const base = hashes("base");
      const candidate = hashes("candidate");
      return {
        step,
        baseAnswers: base.length,
        candidateAnswers: candidate.length,
        same:
          base.length > 0 &&
          candidate.length > 0 &&
          new Set([...base, ...candidate]).size === 1,
        contentSha256: [...new Set([...base, ...candidate])],
      };
    });
}

/** Requests outside the acceptance order, answered with memory to spare. */
async function compareOtherRequests(images) {
  const names = {
    base: "brm-compare-base",
    candidate: "brm-compare-candidate",
  };
  const bases = {};
  for (const [version, image] of Object.entries(images)) {
    await startApi({ name: names[version], image, memoryMib: 2048 });
    bases[version] = await waitHealthy(names[version]);
  }
  const day = await send(
    bases.base,
    get(`${DAILY}?serviceDate=${SERVICE_DATE}`),
  );
  const rows = Object.values(JSON.parse(day.body).data).find(Array.isArray);
  const filters = ["order_id", "order_source", "tenant_id", "partner_id"]
    .concat(["service_product_code", "final_status"])
    .map((field) => [field, rows.find((row) => row[field])?.[field]])
    .filter(([, value]) => value)
    .map(([field, value]) => [
      field.replace(/_(\w)/g, (_, letter) => letter.toUpperCase()),
      encodeURIComponent(value),
    ]);
  const requests = [
    get(`${DAILY}?serviceDate=2026-12-30`),
    get(`${DAILY}?serviceDate=2026-11-30`),
    get(`${DAILY}?serviceDateFrom=2026-12-01&serviceDateTo=2026-12-31`),
    get(`${DAILY}?serviceDateFrom=2026-12-20`),
    get(`${DAILY}?serviceDateTo=2026-05-10`),
    get(DAILY),
    ...filters.map(([name, value]) => get(`${DAILY}?${name}=${value}`)),
    ...filters.map(([name, value]) =>
      get(`${DAILY}?serviceDate=${SERVICE_DATE}&${name}=${value}`),
    ),
    post(`${DAILY}/rebuild`, {
      serviceDateFrom: "2026-12-29",
      serviceDateTo: "2026-12-31",
    }),
    post(`${DAILY}/rebuild`, {}),
    get(DAILY),
    get("/api/orders"),
    get("/api/orders?recentDays=1"),
    get("/api/orders?recentDays=30"),
    get("/api/orders?recentDays=0"),
    get(
      "/api/reports/operations-summary/preview?periodMonthFrom=2026-04&periodMonthTo=2026-09",
    ),
    get(
      "/api/agency/reports/complaint-monthly-statistics?periodMonthFrom=2026-05&periodMonthTo=2026-10",
      AGENCY_HEADERS,
    ),
  ];
  const results = [];
  for (const request of requests) {
    const [base, candidate] = await Promise.all([
      send(bases.base, request),
      send(bases.candidate, request),
    ]);
    const texts = [canonical(base.body), canonical(candidate.body)];
    results.push({
      request: `${request.method} ${request.path}${request.body ? ` ${request.body}` : ""}`,
      status: [base.status, candidate.status],
      contentType: [base.contentType, candidate.contentType],
      bytes: [base.body.length, candidate.body.length],
      ms: [base.ms, candidate.ms],
      contentSha256: sha256(texts[0]),
      same:
        base.status !== 0 &&
        base.status === candidate.status &&
        base.contentType === candidate.contentType &&
        texts[0] === texts[1],
    });
  }
  const stored = await Promise.all(
    Object.values(names).map((name) =>
      storedReportTables(name.replaceAll("-", "_")),
    ),
  );
  for (const name of Object.values(names)) await docker("rm", "-fv", name);
  return {
    requests: results,
    storedTables: { base: stored[0], candidate: stored[1] },
    storedSame: stored[0].join() === stored[1].join(),
  };
}

// ---------------------------------------------------------- order list stages

/**
 * Runs inside the image: live heap after a forced collection while each form
 * of the complete order list is held. The old route held every form for all
 * orders; the new one holds the finished reply and one small batch.
 */
const STAGE_SCRIPT = String.raw`
require("reflect-metadata");
const { DatabaseService } = require("/app/dist/common/db");
const { OwnedMobilityRepository } = require("/app/dist/modules/owned-mobility/owned-mobility.repository.js");
const { OwnedMobilityService } = require("/app/dist/modules/owned-mobility/owned-mobility.service.js");
const { OwnedMobilityController } = require("/app/dist/modules/owned-mobility/owned-mobility.controller.js");
const { deepToSnakeCase } = require("/app/dist/common/snake-case.interceptor.js");
const live = () => {
  gc(); gc();
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
};
(async () => {
  const database = new DatabaseService();
  const repository = new OwnedMobilityRepository(database);
  const service = new OwnedMobilityService({}, {}, {}, {}, undefined, repository);
  const stages = {};
  const mib = (bytes) => Math.round((bytes / 1048576) * 10) / 10;
  await repository.listOrdersForRead([]);
  await database.query("SELECT 1");
  let before = live();
  if (process.argv[2] === "base") {
    const held = {};
    const step = async (name, make) => {
      held[name] = await make();
      const now = live();
      stages[name] = mib(now - before);
      before = now;
    };
    const start = before;
    await step("read", () => repository.listOrdersForRead());
    await step("clone", () => held.read.map((order) => service.cloneOrder(order)));
    await step("snakeCase", () => deepToSnakeCase({ data: { items: held.clone } }));
    await step("json", () => JSON.stringify(held.snakeCase));
    await step("body", () => Buffer.from(held.json));
    stages.allForms = mib(before - start);
    stages.bytes = held.body.length;
  } else {
    const controller = new OwnedMobilityController(service, {});
    const clone = service.cloneOrder.bind(service);
    let count = 0;
    let peak = 0;
    service.cloneOrder = (order) => {
      const copy = clone(order);
      count += 1;
      if (count % 230 === 0) peak = Math.max(peak, live() - before);
      return copy;
    };
    const reply = await controller.listOrders();
    stages.reply = mib(live() - before);
    stages.peakWhileReading = mib(Math.max(peak, live() - before));
    stages.bytes = reply.options.length;
    stages.orders = count;
  }
  console.log(JSON.stringify(stages));
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
`;

async function measureStages(version, image) {
  const output = await pipe(
    "docker",
    [
      ...["run", "--rm", "-i", "--name", `brm-stages-${version}`],
      ...["--network", NETWORK, "-e", "DATABASE_POOL_MAX=6", "-e"],
      `DATABASE_URL=postgresql://postgres:postgres@${PG}:5432/${TEMPLATE}`,
      ...[image, "node", "--expose-gc", "-", version],
    ],
    STAGE_SCRIPT,
  );
  return JSON.parse(output.split("\n").at(-1));
}

// ------------------------------------------------------------------- main

const passed = (run) =>
  run.restartCount === 0 &&
  run.exitCodes.length === 0 &&
  !run.oomKilled &&
  !run.heapOutOfMemory &&
  run.steps.every(answered);

/** Run `jobs` with at most `size` at a time; results keep the job order. */
async function pool(jobs, size) {
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const index = next;
      next += 1;
      results[index] = await jobs[index]();
    }
  };
  await Promise.all(Array.from({ length: size }, worker));
  return results;
}

const highest = (runs, pick) => Math.max(...runs.flatMap(pick));

/** One row per version, start command and condition. */
function summarize(runs) {
  const groups = new Map();
  for (const run of runs) {
    const key = `${run.version}, ${run.start} command, ${run.profile}`;
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  return [...groups].map(([group, members]) => {
    const rounds = [...new Set(members[0].steps.map((step) => step.round))];
    const peaks = (wanted) =>
      rounds.map((round) =>
        highest(members, (run) =>
          run.steps
            .filter((item) => item.round === round && wanted(item))
            .map((item) => item.peakMiB),
        ),
      );
    return {
      group,
      command: members[0].command.join(" "),
      heapLimitMiB: [...new Set(members.map((run) => run.heapLimitMiB))],
      containers: members.length,
      containersPassed: members.filter(passed).length,
      restarts: members.reduce((sum, run) => sum + run.restartCount, 0),
      oomKilled: members.filter((run) => run.oomKilled).length,
      heapOutOfMemory: members.filter((run) => run.heapOutOfMemory).length,
      exitCodes: members.flatMap((run) => run.exitCodes),
      idleMiB: highest(members, (run) => [run.idleMiB]),
      peakPerRoundMiB: peaks(() => true),
      peakPerStepMiB: Object.fromEntries(
        STEPS.map(([step]) => [step, peaks((item) => item.step === step)]),
      ),
    };
  });
}

function printRuns(runs, summary) {
  for (const row of summary) {
    log(`${row.group}: ${row.command}, heap limit ${row.heapLimitMiB} MiB`);
    console.log(
      `  containers passed ${row.containersPassed}/${row.containers}, restarts ${row.restarts}, OOMKilled ${row.oomKilled}, out of heap ${row.heapOutOfMemory}, exit codes [${row.exitCodes}], idle ${row.idleMiB} MiB`,
    );
    for (const [step, peaks] of Object.entries(row.peakPerStepMiB))
      console.log(`  ${step.padEnd(42)} ${peaks.join("  ")}`);
  }
  for (const run of runs) {
    for (const item of run.steps.filter((step) => !answered(step)))
      console.log(
        `  ${run.container} round ${item.round}, ${item.step}: ${item.status || item.error || "failed"} at ${item.peakMiB} MiB`,
      );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const disk = statfsSync("/");
  const freeBytes = disk.bavail * disk.bsize;
  if (freeBytes < MIN_FREE_DISK_BYTES)
    throw new Error(`Only ${mib(freeBytes)} MiB of disk is free; 20 GB needed`);
  if (await docker("ps", "-aq", "--filter", "name=^brm-"))
    throw new Error(
      "brm-* containers exist: another run is active or was kept",
    );
  const git = async (...argv) =>
    (await exec("git", argv, { cwd: ROOT })).stdout.trim();
  const commits = {
    base: await git("rev-parse", `${args.base}^{commit}`),
    candidate: await git("rev-parse", `${args.candidate}^{commit}`),
  };
  const startedAt = new Date().toISOString();
  const images = {};
  const derived = [];
  try {
    for (const [version, sha] of Object.entries(commits))
      images[version] = await buildImage(sha);
    await startDatabase();
    const spill = await measureTraceSpill();

    const variants = Object.keys(images).map((version) => ({
      version,
      start: "own",
      image: images[version],
    }));
    if (args.splitEffects) {
      const swapped = {
        base: await withCommandOf(images.base, images.candidate),
        candidate: await withCommandOf(images.candidate, images.base),
      };
      derived.push(...Object.values(swapped));
      for (const [version, image] of Object.entries(swapped))
        variants.push({ version, start: "swapped", image });
    }

    const jobs = Object.entries(PROFILES).flatMap(([profile, condition]) =>
      Array.from({ length: args.windows }, (_, index) => index + 1).flatMap(
        (window) =>
          variants.map(({ version, start, image }) => async () => {
            const name = `brm-${version}-${start}-${profile}-${window}`;
            const { report } = await runRounds({
              name,
              image,
              rounds: args.rounds,
              memoryMib: LIMIT_MIB,
              ...condition,
            });
            await docker("rm", "-fv", name);
            await psql(
              "postgres",
              `DROP DATABASE ${name.replaceAll("-", "_")}`,
            );
            log(
              `${name}: restarts ${report.restartCount}, exit codes [${report.exitCodes}], highest ${highest([report], (run) => run.steps.map((step) => step.peakMiB))} MiB`,
            );
            const commit = commits[version];
            return { version, start, profile, window, commit, ...report };
          }),
      ),
    );
    log(`${jobs.length} containers, ${args.rounds} rounds each`);
    const runs = await pool(jobs, args.parallel);

    log("comparing other requests and measuring the order list stages");
    const others = await compareOtherRequests(images);
    const stages = {
      base: await measureStages("base", images.base),
      candidate: await measureStages("candidate", images.candidate),
    };

    const orderListBytes = Math.max(
      ...runs
        .flatMap((run) => run.steps)
        .filter((step) => step.step === "order list")
        .map((step) => step.bytes),
    );
    const rounds = compareRounds(runs);
    const summary = summarize(runs);
    const candidateRuns = runs.filter(
      (run) => run.version === "candidate" && run.start === "own",
    );
    const checks = {
      orderListLargeEnough: orderListBytes >= ORDER_LIST_MIN_BYTES,
      traceSortSpillInRange:
        spill.length > 0 &&
        spill.every((size) => size >= SPILL_BYTES[0] && size <= SPILL_BYTES[1]),
      candidateSurvivesEveryRound: candidateRuns.every(passed),
      sameAnswersInRounds: rounds.every((item) => item.same),
      sameAnswersToOtherRequests: others.requests.every((item) => item.same),
      sameStoredReportTables:
        others.storedSame &&
        new Set(runs.map((run) => run.storedTables.join())).size === 1,
    };
    const result = {
      startedAt,
      finishedAt: new Date().toISOString(),
      commits,
      environment: {
        docker: await docker("version", "--format", "{{.Server.Version}}"),
        kernel: release(),
        cpus: cpus().length,
        loadAverage: loadavg(),
        node: await docker(
          ...["run", "--rm", images.candidate, "node", "--version"],
        ),
      },
      dataSet: { ...COUNTS, orderListBytes, traceSortSpillBytes: spill },
      checks,
      summary,
      runs,
      rounds,
      others,
      orderListStagesMiB: stages,
    };
    if (args.out) {
      mkdirSync(args.out, { recursive: true });
      writeFileSync(
        join(args.out, "container-memory.json"),
        `${JSON.stringify(result, null, 2)}\n`,
      );
    }
    printRuns(runs, summary);
    for (const item of [...rounds, ...others.requests].filter((x) => !x.same))
      console.log(`  DIFFERENT ${item.step ?? item.request}`);
    console.log(JSON.stringify({ dataSet: result.dataSet, stages, checks }));
    if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
  } finally {
    if (!args.keep) {
      const left = await docker("ps", "-aq", "--filter", "name=^brm-");
      if (left) await docker("rm", "-fv", ...left.split("\n"));
      await docker("network", "rm", NETWORK).catch(() => undefined);
      for (const image of [...derived, ...Object.values(images)])
        await docker("rmi", image).catch(() => undefined);
    }
    rmSync(EMPTY_DIRECTORY, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
