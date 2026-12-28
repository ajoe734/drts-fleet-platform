// Isolated COMPOSE pair only. The CLI runs the normal B01 and refusal steps.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  createComposeDispatchIsolationHook,
  assertDispatchIsolationAcceptance,
  assertDispatchIsolationPassed,
  expectedRunDatabaseName,
  DispatchIsolationError,
} from "../api-db/dispatch-isolation.mjs";
import { digestBytes } from "../evidence/format.mjs";
import { effectNames } from "./rejection-call.mjs";

const check = (ok, code = "cross_run") => {
  if (!ok) throw new DispatchIsolationError(code);
};
const key = (x) => typeof x === "string" && /^[0-9a-f]{64}$/u.test(x);
const id = (x) =>
  typeof x === "string" &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(x);

// A DNIS is PBX configuration. Derive it from the immutable revision,
// never from a second database's unmeasured UUID. Both the measurement
// and every cold replay still hash the actual rows and extensions.conf.
export function bookingLine(candidateSha) {
  check(
    typeof candidateSha === "string" && /^[0-9a-f]{40}$/u.test(candidateSha),
  );
  const seed = BigInt("0x" + digestBytes("compose-dnis/" + candidateSha));
  return "700" + String(10n ** 36n + (seed % (8n * 10n ** 36n)));
}

// The private database handle never crosses a subprocess boundary. A child
// can reopen only a run created on the same loopback sidecar. The parent
// holds the original connection, both allowlists and the DROP obligation.
export function bookingInput({
  source,
  expectedOutcome,
  candidateSha,
  namespace,
}) {
  const { callBinding, fixture, identity } = source;
  return JSON.stringify({
    candidateSha,
    namespace,
    expectedOutcome,
    fixture,
    callBinding,
    identity,
  });
}
export function readBookingInput(environment, namespace, revision) {
  const text = environment.VOICE_COMPOSE_DISPATCH_PAIR;
  if (!text) return null;
  const {
    candidateSha,
    namespace: bound,
    expectedOutcome,
    fixture,
    callBinding,
    identity,
  } = JSON.parse(text);
  check(
    environment.VOICE_AUDIO_HOSTED_PG === "1" &&
      !environment.VOICE_COMPOSE_FAULT &&
      key(namespace) &&
      namespace === bound &&
      /^[a-f0-9]{40}$/u.test(candidateSha) &&
      candidateSha === revision &&
      candidateSha === environment.VOICE_ISOLATED_CANDIDATE_SHA &&
      (expectedOutcome === "consent"
        ? !environment.VOICE_COMPOSE_REJECTION_DIAGNOSTIC
        : expectedOutcome === "refusal" &&
          environment.VOICE_COMPOSE_REJECTION_DIAGNOSTIC === "1"),
  );
  check(
    id(fixture?.runId) &&
      id(fixture.scopeId) &&
      fixture.providerAccountId === "spike-endpoint" &&
      fixture.scopeId === fixture.tenantId &&
      id(fixture.lineBindingId) &&
      typeof callBinding === "string" &&
      callBinding.endsWith("@compose") &&
      id(callBinding.slice(0, -8)) &&
      key(identity?.databaseOidSha256) &&
      identity.databaseNameSha256 ===
        digestBytes(expectedRunDatabaseName(fixture.runId)) &&
      identity.callBindingSha256 === digestBytes(callBinding),
  );
  const suffix = fixture.runId.replaceAll("-", "");
  check(
    fixture.brandId === "voice-audio-" + suffix &&
      fixture.driverId === "audio-driver-" + suffix &&
      fixture.vehicleId === "audio-vehicle-" + suffix &&
      fixture.dnis === bookingLine(candidateSha) &&
      /^700[1-9]\d{31,38}$/u.test(fixture.dnis),
  );
  return Object.freeze({
    fixture: Object.freeze(fixture),
    identity: Object.freeze(identity),
    callBinding,
  });
}

export async function openBookingDatabase({
  input,
  environment,
  hostedControlUrl,
  DatabaseService,
  Pool,
}) {
  const url = hostedControlUrl(environment);
  const runId = input.fixture.runId;
  const name = expectedRunDatabaseName(runId);
  url.pathname = "/" + name;
  const connectionString = url.toString();
  const database = new DatabaseService(
    new Pool({
      connectionString,
      connectionTimeoutMillis: 5000,
      statement_timeout: 20000,
      lock_timeout: 5000,
    }),
  );
  try {
    const { rows } = await database.query(`SELECT current_database() AS name,
    (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,
    (SELECT count(*)::int FROM voice.session) AS sessions`);
    check(
      rows.length === 1 &&
        rows[0].name === name &&
        digestBytes(rows[0].oid) === input.identity.databaseOidSha256,
    );
    check(rows[0].sessions === 0, "precall_not_blank");
    return { database, runId, connectionString };
  } catch (error) {
    await database.onModuleDestroy();
    throw error;
  }
}

// Recover private identifiers for the ended carrier. Compare hashes from the UA,
// the ARI bridge, the observed session and the original dispatch receipt
// before submitting identifiers to the full-table verifier.
export async function readIsolatedCall({
  source,
  expectedOutcome,
  booking,
  dispatch,
}) {
  const { run, fixture, callBinding } = source;
  const consent = expectedOutcome === "consent";
  check(consent || expectedOutcome === "refusal");
  check(
    booking?.call === digestBytes(callBinding) &&
      booking.database === digestBytes(run.runId) &&
      booking.session === dispatch?.session &&
      booking.call === dispatch.call &&
      booking.run === dispatch.run &&
      booking.namespace === dispatch.namespace &&
      booking.candidateSha === dispatch.candidateSha &&
      booking.position?.driverIdSha256 === digestBytes(fixture.driverId) &&
      booking.position.inRadius === true &&
      booking.receivedFrames > 0 &&
      booking.decision === (consent ? "confirm" : "reject") &&
      booking.uaToPbx?.lostPackets === 0 &&
      booking.pbxToUa?.lostPackets === 0 &&
      key(booking.pcap) &&
      key(booking.session) &&
      key(booking.channel) &&
      key(booking.apiCall) &&
      key(booking.proposal) &&
      key(booking.confirmation),
  );
  const { rows } = await run.database.query(
    `
 SELECT s.voice_session_id::text AS session, s.call_id AS call, s.provider_call_id AS provider,
        c.confirmation_id::text AS confirmation, c.decision, c.state, p.proposal_ref AS proposal,
        r.order_id AS "order", r.command_id AS command, w.work_id AS work,
        j.dispatch_job_id AS job, a.assignment_id AS assignment, t.task_id AS task,
        s.dialog_state='closed' AND s.media_state='ended' AND crm.source_channel='voice_agent'
          AND crm.status='closed' AND crm.record->>'status'='closed'
          AND crm.record->>'endedAt'=to_char(l.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          AND (SELECT count(*) FROM jsonb_array_elements_text(crm.record->'flags') flag
               WHERE flag='closed')=1 AS closed,
        (SELECT count(*)::int FROM voice.call_resource_link WHERE resource_type='order') AS links,
        EXISTS (SELECT FROM voice.call_resource_link link WHERE link.resource_type='order'
          AND link.voice_session_id=s.voice_session_id AND link.call_id=s.call_id
          AND link.resource_ref=r.order_id AND link.intent_id=p.intent_id) AS linked
 FROM voice.session s
 JOIN crm.phase1_call_sessions crm ON crm.call_id=s.call_id AND crm.voice_session_id=s.voice_session_id
 JOIN voice.call_leg l ON l.voice_session_id=s.voice_session_id
  AND l.provider_account_id=s.provider_account_id AND l.provider_leg_id=s.provider_call_id
  AND l.leg_role='inbound_carrier' AND l.ended_at>=l.started_at
 JOIN voice.confirmation c ON c.voice_session_id=s.voice_session_id
  AND c.confirmation_method='speech_llm' AND c.confirmation_purpose='create_booking'
 JOIN voice.proposal p ON p.proposal_id=c.proposal_id AND p.voice_session_id=s.voice_session_id
  AND p.intent_id=c.intent_id
 LEFT JOIN voice.command_receipt r ON r.intent_id=p.intent_id AND r.call_id=s.call_id AND r.action='create_owned_order'
 LEFT JOIN voice.work_item w ON w.command_id=r.command_id AND w.voice_session_id=s.voice_session_id
  AND w.work_type='request_dispatch'
 LEFT JOIN ops.phase1_dispatch_jobs j ON j.order_id=r.order_id
 LEFT JOIN ops.phase1_dispatch_assignments a ON a.dispatch_job_id=j.dispatch_job_id
 LEFT JOIN ops.phase1_driver_tasks t ON t.assignment_id=a.assignment_id
 WHERE s.resource_scope_id=$1 AND s.provider_account_id=$2 AND s.line_binding_id=$3`,
    [fixture.scopeId, fixture.providerAccountId, fixture.lineBindingId],
  );
  check(rows.length === 1, "unbound_carrier");
  const row = rows[0];
  check(row.closed === true, "incomplete_call_close");
  check(
    row.links === Number(consent) && row.linked === consent,
    "invalid_order_link",
  );
  for (const [field, trace] of [
    ["session", "session"],
    ["call", "apiCall"],
    ["provider", "channel"],
    ["confirmation", "confirmation"],
    ["proposal", "proposal"],
  ]) {
    check(row[field] && digestBytes(row[field]) === booking[trace]);
  }
  const call = {
    callBinding,
    crmClosed: row.closed,
    orderLinks: row.links,
    voiceSessionId: row.session,
    callId: row.call,
    providerCallId: row.provider,
  };
  const offer = dispatch?.offer;
  if (consent) {
    check(
      booking.booking === "passed" &&
        booking.receipt === "succeeded" &&
        row.state === "consumed" &&
        row.decision === "confirm" &&
        row.order &&
        row.job &&
        row.assignment &&
        row.task &&
        row.command &&
        row.work &&
        booking.command === digestBytes(row.command) &&
        booking.work === digestBytes(row.work) &&
        offer?.assignment_sha256 === digestBytes(row.assignment) &&
        offer.task_sha256 === digestBytes(row.task) &&
        offer.driver_sha256 === digestBytes(fixture.driverId) &&
        offer.vehicle_sha256 === digestBytes(fixture.vehicleId) &&
        booking.order === digestBytes(row.order) &&
        key(booking.closure) &&
        booking.closure === dispatch?.closure &&
        dispatch.result?.status === "passed" &&
        offer?.order_sha256 === booking.order &&
        offer.job_sha256 === digestBytes(row.job) &&
        key(booking.command) &&
        key(booking.work) &&
        offer.receipt_sha256 === booking.command &&
        offer.work_sha256 === booking.work,
      "unbound_dispatch",
    );
    return {
      ...call,
      orderId: row.order,
      dispatchJobId: row.job,
      assignmentId: row.assignment,
      taskId: row.task,
    };
  }
  check(
    booking.booking === "blocked" &&
      booking.receipt === null &&
      row.state === "invalidated" &&
      row.decision === "reject" &&
      row.order === null &&
      row.job === null &&
      row.assignment === null &&
      row.task === null &&
      row.command === null &&
      row.work === null &&
      !booking.order &&
      !booking.command &&
      !booking.work &&
      !offer &&
      booking.rejected?.session === booking.session &&
      booking.rejected?.call === booking.apiCall &&
      booking.rejected?.confirmation === booking.confirmation &&
      booking.rejected?.proposal === booking.proposal &&
      booking.rejected?.decision === "reject" &&
      booking.rejected?.state === "invalidated" &&
      dispatch?.result?.status === "blocked" &&
      dispatch.result.reason === "missing_booking_receipt" &&
      isDeepStrictEqual(booking.rejected, dispatch.rejected),
    "unexpected_booking",
  );
  return call;
}

// Start the two independent migrations together and retain both leases
// through the last verification. A failure opening or releasing either
// database must not make the other one's cleanup optional.
export async function withPairDatabases(create, environment, use) {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const stop = Promise.withResolvers();
  const tasks = gates.map(async (gate) => {
    let acquired = false;
    try {
      await create(environment, async (run) => {
        check(!acquired, "duplicate_acquisition");
        acquired = true;
        gate.resolve(run);
        await stop.promise;
      });
      check(acquired, "missing_database");
    } catch (error) {
      gate.reject(error);
      throw error;
    }
  });
  const finished = Promise.allSettled(tasks);
  let result, owners;
  try {
    result = await use(
      ...(await Promise.all(gates.map((gate) => gate.promise))),
    );
  } finally {
    stop.resolve();
    owners = await finished;
  }
  const bad = owners.find((item) => item.status === "rejected");
  if (bad) throw bad.reason;
  return result;
}

// The two SIP basic checks keep their own databases. Their completed smoke
// sessions must never be filtered out of a booking database to make it blank.
export async function withBookingPair(
  { candidateSha, product, environment, policy, root },
  use,
) {
  const { withVoiceAudioDatabase, seedVoiceAudioRun } = product;
  const { effects } = product.loadCallModules();
  const prepare = async (run) => ({
    run,
    fixture: Object.freeze(
      await seedVoiceAudioRun(run, policy(), {
        providerAccountId: "spike-endpoint",
        isolatedDnis: bookingLine(candidateSha),
      }),
    ),
    callBinding: randomUUID() + "@compose",
  });
  return withPairDatabases(
    withVoiceAudioDatabase,
    environment,
    async (left, right) => {
      const directory = mkdtempSync(join(root, ".dispatch-"));
      try {
        const sources = {
          consent: await prepare(left),
          refusal: await prepare(right),
        };
        const outcomes = ["consent", "refusal"];
        const counts = async (source, expected) => {
          const actual = await effects(source.run);
          check(
            effectNames.every((key) => actual?.[key] === expected),
            "unexpected_booking",
          );
          return actual;
        };
        for (const outcome of outcomes) {
          const source = sources[outcome];
          const peer = sources[outcome === "consent" ? "refusal" : "consent"];
          await counts(source, 0);
          source.hook = createComposeDispatchIsolationHook({
            candidateSha,
            run: source.run,
            fixture: source.fixture,
            otherFixture: peer.fixture,
            allowlistPath: join(directory, outcome + ".json"),
          });
          source.preCall = await source.hook.beforeCall({
            callBinding: source.callBinding,
          });
        }
        for (const field of [
          "databaseNameSha256",
          "databaseOidSha256",
          "runIdSha256",
          "callBindingSha256",
          "scopeIdSha256",
          "driverIdSha256",
          "vehicleIdSha256",
          "allowlistSha256",
        ]) {
          check(
            sources.consent.preCall[field] !== sources.refusal.preCall[field],
          );
        }

        // A descriptor is single use and never contains a connection string.
        const started = new Map();
        const input = (expectedOutcome, namespace) => {
          check(
            outcomes.includes(expectedOutcome) &&
              !started.has(expectedOutcome) &&
              key(namespace) &&
              !Array.from(started.values()).includes(namespace),
          );
          started.set(expectedOutcome, namespace);
          const source = sources[expectedOutcome];
          const { databaseNameSha256, databaseOidSha256, callBindingSha256 } =
            source.preCall;
          return bookingInput({
            source: {
              ...source,
              identity: {
                databaseNameSha256,
                databaseOidSha256,
                callBindingSha256,
              },
            },
            candidateSha,
            namespace,
            expectedOutcome,
          });
        };

        // Read only after both CLI runs have settled and stopped their APIs.
        // A late write or a prematurely released database must fail the pair.
        const traces = await use(input);
        const result = { candidateSha, livePasses: 0, liveAuthorized: false };
        for (const expectedOutcome of outcomes) {
          const source = sources[expectedOutcome];
          const { booking, dispatch, entry, bytes } =
            traces?.[expectedOutcome] ?? {};
          check(
            started.has(expectedOutcome) &&
              booking?.candidateSha === candidateSha &&
              booking.namespace === started.get(expectedOutcome) &&
              entry?.candidateSha === candidateSha &&
              entry.runId &&
              booking.run === digestBytes(entry.runId) &&
              bytes &&
              dispatch?.bookingSha256 === digestBytes(bytes) &&
              isDeepStrictEqual(JSON.parse(bytes), booking),
            "missing_or_mixed_trace",
          );
          const call = await readIsolatedCall({
            source,
            expectedOutcome,
            booking,
            dispatch,
          });
          const postCall = await source.hook.afterHangup({
            call,
            expectedOutcome,
            throwOnFailure: true,
          });
          if (expectedOutcome === "consent")
            assertDispatchIsolationAcceptance(postCall);
          else assertDispatchIsolationPassed(postCall);
          check(
            postCall.callEnded &&
              postCall.sessionMatched &&
              postCall.savedBeforeSession &&
              postCall.controlsVerified &&
              postCall.counts.callLegs === 1 &&
              postCall.dispatchAcceptanceEligible ===
                (expectedOutcome === "consent"),
            "invalid_postcall_receipt",
          );
          result[expectedOutcome] = {
            preCall: source.preCall,
            postCall,
            effects: await counts(
              source,
              Number(expectedOutcome === "consent"),
            ),
            runSha256: booking.run,
            namespace: booking.namespace,
            bookingSha256: dispatch.bookingSha256,
            crmClosed: call.crmClosed,
            orderLinks: call.orderLinks,
          };
        }
        for (const field of [
          "voiceSessionIdSha256",
          "callIdSha256",
          "providerCallIdSha256",
        ]) {
          check(
            result.consent.postCall[field] !== result.refusal.postCall[field],
          );
        }
        check(result.consent.runSha256 !== result.refusal.runSha256);
        return result;
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
}

// A stationary synthetic driver still has to report a fresh position.
// Opening independent databases can take longer than an entire location
// validity window. Never alter the time source or the eligibility policy.
// Send one normal update on this run's isolated supply before SIP INVITE.
export async function positionBeforeCall({ run, fixture, store }) {
  const { registry, withinRadius } = store.stationaryDriver(run.database);
  const { driverId, pickup } = fixture;
  check(
    id(run.runId) &&
      run.runId === fixture.runId &&
      driverId === "audio-driver-" + run.runId.replaceAll("-", "") &&
      fixture.providerAccountId === "spike-endpoint" &&
      pickup?.lat === 24.92 &&
      pickup?.lng === 121.23,
    "unexpected_supply",
  );
  const read = async () => {
    const pos = await registry.findLatestDriverLocation(driverId);
    const now = Date.now();
    check(
      pos?.driverId === driverId &&
        pos.lat === pickup.lat &&
        pos.lng === pickup.lng &&
        pos.accuracyM === 5 &&
        Date.parse(pos.recordedAt) <= now &&
        Date.parse(pos.updatedAt) <= now,
      "unexpected_position",
    );
    return {
      pos,
      ageMs: now - Date.parse(pos.recordedAt),
      inRange: withinRadius(pickup, { driverId, currentLocation: pos }),
    };
  };
  const start = await read();
  const { rows } = await run.database.query(
    "SELECT count(*)::int AS sessions FROM voice.session",
  );
  check(rows?.length === 1 && rows[0].sessions === 0, "precall_not_blank");
  const recordedAt = new Date().toISOString();
  check(
    Date.parse(recordedAt) > Date.parse(start.pos.recordedAt) &&
      (await registry.upsertDriverLocation({
        driverId,
        lat: pickup.lat,
        lng: pickup.lng,
        accuracyM: 5,
        recordedAt,
      })),
    "position_not_updated",
  );
  const end = await read();
  check(
    end.pos.recordedAt === recordedAt &&
      Date.parse(end.pos.updatedAt) >= Date.parse(start.pos.updatedAt) &&
      end.inRange === true,
    "position_not_verified",
  );
  return Object.freeze({
    driverIdSha256: digestBytes(driverId),
    startAgeMs: start.ageMs,
    wasInRadius: start.inRange,
    updatedAgeMs: end.ageMs,
    inRadius: end.inRange,
  });
}
