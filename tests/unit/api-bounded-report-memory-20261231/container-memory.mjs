// Memory check of the real API image under the shared-dev limit (512 MiB, no
// swap) against an isolated PostGIS that carries the real migrations.
//
//   node tests/unit/api-bounded-report-memory-20261231/container-memory.mjs \
//     --base <old ref> --candidate <new ref> [--rounds 3] [--out <dir>] [--keep]
//
// It builds one API image per commit from `git archive`, fills one synthetic
// data set (order list over 19.1 MB on the wire, a trace-log sort that spills
// 3.73-5.25 MB), gives every run its own copy of the database, replays the
// renewal acceptance order of requests and compares what both versions answer.
//
// Every container, network and image it creates is named `brm-*`; containers
// and the network are removed at the end. Nothing outside this VM is touched.

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
  const args = { rounds: 3, base: null, candidate: null, out: null, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i];
    if (name === "--keep") args.keep = true;
    else if (name === "--rounds") args.rounds = Number(argv[(i += 1)]);
    else if (name === "--base") args.base = argv[(i += 1)];
    else if (name === "--candidate") args.candidate = argv[(i += 1)];
    else if (name === "--out") args.out = resolve(argv[(i += 1)]);
    else throw new Error(`Unknown argument ${name}`);
  }
  if (!args.base || !args.candidate)
    throw new Error("--base <ref> and --candidate <ref> are required");
  if (!Number.isInteger(args.rounds) || args.rounds < 1)
    throw new Error("--rounds must be a positive integer");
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
    ["exec", "-i", PG, "psql", "-h", "127.0.0.1", "-U", "postgres", "-qAt"]
      .concat(["-v", "ON_ERROR_STOP=1", "-d", database]),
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
  const windowStart = reservation ? created + (index % 5) * 6 * 3_600_000 : null;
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
      if (!current) trace("dispatch.redispatch_required", start + 2, { taskId });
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
  const { stderr } = await exec("docker", ["logs", PG], { maxBuffer: 64 * MIB });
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

/** API container under the shared-dev limits, on its own copy of the data. */
async function startApi({ name, image, memoryMib, nodeOptions }) {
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
    memory: state.HostConfig.Memory,
    memorySwap: state.HostConfig.MemorySwap,
    port: state.NetworkSettings.Ports["3001/tcp"]?.[0]?.HostPort ?? null,
  };
}

async function waitHealthy(name, timeoutMs = 90_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const { port } = await inspect(name);
    if (port) {
      const ok = await fetch(`http://127.0.0.1:${port}/health`, {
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
  const events = [];
  const child = spawn("docker", [
    ...["events", "--format", "{{.Time}} {{.Action}} {{index .Actor.Attributes \"exitCode\"}}"],
    ...["--filter", `container=${name}`],
    ...["--filter", "event=oom", "--filter", "event=die"],
  ]);
  child.stdout.on("data", (chunk) =>
    events.push(...String(chunk).trim().split("\n")),
  );
  return { events, stop: () => child.kill() };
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
      headers: request.headers,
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
  "generated_at",
  "complaint_statistics_as_of",
  "statistics_as_of",
]);
const withoutClock = (value) =>
  JSON.stringify(value, (key, item) => (CLOCK_KEYS.has(key) ? undefined : item));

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
      if (created.status !== 201) return { format, status: created.status };
      const jobId = JSON.parse(created.body).data.job_id;
      for (let attempt = 0; attempt < 120; attempt += 1) {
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
        if (status === "failed" || status === 0) return { format, status };
        await sleep(250);
      }
      return { format, status: "timeout" };
    }),
  );
  return {
    status: results.every((item) => item.status === 200) ? 200 : 0,
    detail: results.map(({ rows: _rows, ...item }) => item),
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

const canonical = (body) => {
  try {
    return withoutClock(JSON.parse(body));
  } catch {
    return body.toString("latin1");
  }
};

/** The acceptance order, `rounds` times, in one container. */
async function runRounds({ name, image, rounds, memoryMib, nodeOptions }) {
  const container = await startApi({ name, image, memoryMib, nodeOptions });
  const watcher = watchEvents(name);
  let base = await waitHealthy(name);
  const { id, memory, memorySwap } = await inspect(name);
  const sampler = sampleMemory(id);
  await sleep(4000); // Start-up work (outbox, first sweeps) settles.
  const startPeak = sampler.take();
  const idle = sampler.read();
  const heapLimitMiB = Number(
    await docker(
      ...["exec", name, "node", "-p"],
      "Math.round(require('v8').getHeapStatistics().heap_size_limit/1048576)",
    ),
  );
  const steps = [];
  const answers = new Map();
  for (let round = 1; round <= rounds; round += 1) {
    for (const [step, run] of STEPS) {
      const before = await inspect(name);
      if (!before.running || before.restartCount !== (steps.at(-1)?.restarts ?? 0))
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
  watcher.stop();
  const stored = await psql(
    container.database,
    `SELECT md5(COALESCE(string_agg((to_jsonb(r) - 'generated_at')::text, '|' ORDER BY r.service_date, r.order_id), '')) || ' ' || count(*) FROM reporting.dispatch_daily_records r;
     SELECT md5(COALESCE(string_agg((to_jsonb(m) - 'generated_at')::text, '|' ORDER BY m.period_month, m.business_area, m.service_product_code), '')) || ' ' || count(*) FROM reporting.monthly_operations_summaries m;`,
  );
  return {
    answers,
    report: {
      container: name,
      image,
      limits: { memory, memorySwap, cpus: 1, nodeOptions: nodeOptions ?? null },
      heapLimitMiB,
      startPeakMiB: startPeak.currentMiB,
      idleMiB: mib(idle.current),
      idleAnonMiB: mib(idle.anon),
      restartCount: end.restartCount,
      oomKilled: end.oomKilled,
      events: watcher.events,
      settledMiB: tail.currentMiB,
      storedTables: stored.split("\n"),
      steps,
    },
  };
}

export {
  AGENCY_HEADERS,
  COUNTS,
  NETWORK,
  ORDER_LIST_MIN_BYTES,
  PG,
  SERVICE_DATE,
  SPILL_BYTES,
  TEMPLATE,
  buildImage,
  docker,
  get,
  measureTraceSpill,
  orderBundle,
  psql,
  runRounds,
  seedSql,
  send,
  startApi,
  startDatabase,
  waitHealthy,
  withoutClock,
};
