import { spawn } from "node:child_process";
import {
  hashOpaqueId,
  plannedProviderSessionsForCase,
} from "./budget-and-privacy.mjs";
import { hostedPgFixtureQuery } from "./g08-fixture.mjs";

/**
 * VA-R05 needs an operation that the product itself leaves open. apps/api
 * answers `respond_to_confirmation` with outcome "pending" in one place only
 * (voice-domain-tool-ports.ts, handleRespondToConfirmation): the replacement
 * booking of a rebooking is refused, and the database fails while the API
 * stores that refusal. The transaction rolls back, the replacement stays open
 * and its confirmation can be answered again.
 *
 * This fixture arranges those two conditions for the one call it was opened
 * for. It ages that call's own pickup evidence, so the API refuses, and it
 * cancels one statement: the one with which the API waits to store that
 * refusal, while it answers the confirmation of this very proposal. Nobody
 * else's statement is cancelled.
 * It writes no operation, receipt, confirmation or event: the pending answer
 * and the final result are the product's own.
 *
 * Mounting the service file is what lets a hosted run spend money on VA-R05.
 * Before doing that, the reservation in budget-and-privacy.mjs has to cover
 * the call. checkR05Readiness refuses too few connections, and job-runner.mjs
 * hangs up when the reserved conversation time is over.
 */
export const R05_PG_SERVICE = "voice_d2_r05";
export const R05_PG_SERVICE_FILE = "/var/run/drts-d2-r05/pg_service.conf";

// The caller answers four readbacks: the original trip, its cancellation, the
// replacement, and the replacement again. Gemini judges each answer on a
// connection of its own, next to the conversation.
const CONFIRMED_ANSWERS = 4;
export function requiredR05ProviderSessions(provider) {
  return provider === "gemini_live" ? 1 + CONFIRMED_ANSWERS : 1;
}

// The call holds its lock on one connection and queries on another. The server
// may still count a third, which was only just closed.
const CONNECTIONS = 3;

const THIS_CALL = `s.provider_account_id = :'account'
    AND s.provider_call_id = :'channel'`;

// has_table_privilege with a list is true as soon as one of them is granted,
// so every right is asked for on its own. pg_signal_backend does not reach the
// statements of a superuser, so the API must not be one. Its role is not known
// here: when others are connected, one of them has to be an ordinary role.
const readCapability = `
  SELECT jsonb_build_object(
    'writable', current_setting('transaction_read_only') = 'off',
    'api', (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
      OR (SELECT COALESCE(bool_or(NOT r.rolsuper), true)
          FROM pg_stat_activity a JOIN pg_roles r ON r.oid = a.usesysid
          WHERE a.datname = current_database() AND r.rolname <> current_user),
    'role', pg_has_role(current_user, 'pg_signal_backend', 'USAGE')
      AND has_function_privilege('pg_cancel_backend(integer)', 'EXECUTE')
      AND (SELECT bool_and(has_table_privilege(name, 'SELECT'))
           FROM unnest(ARRAY[
             'voice.session', 'voice.proposal', 'voice.intent',
             'voice.location_task', 'voice.command_receipt',
             'voice.application_event', 'ops.phase1_owned_orders']) name)
      AND (SELECT bool_and(has_table_privilege(name, 'UPDATE'))
           FROM unnest(ARRAY['voice.intent', 'voice.location_task']) name));
`;

// The product splits a change into cancel and rebook only once a vehicle is
// assigned to the order.
const readAssignedOriginal = `
  SELECT to_jsonb(count(*) = 1)
  FROM voice.session s
  JOIN voice.intent i USING (voice_session_id)
  JOIN ops.phase1_owned_orders o ON o.order_id = i.bound_order_id
  WHERE ${THIS_CALL} AND o.status IN ('assigned', 'driver_accepted');
`;

const findReplacement = `
  SELECT jsonb_build_object(
    'session', s.voice_session_id, 'proposal', p.proposal_ref,
    'operation', p.operation_ref, 'intent', p.intent_id,
    'pickup', l.location_task_ref, 'expires', l.expires_at,
    'aged', statement_timestamp() - interval '1 second')
  FROM voice.session s
  JOIN voice.proposal p USING (voice_session_id)
  JOIN voice.intent i USING (intent_id)
  JOIN voice.location_task l ON l.voice_session_id = s.voice_session_id
    AND l.field = 'pickup' AND p.location_evidence_refs ? l.location_ref
  WHERE ${THIS_CALL}
    AND p.effect = 'create_booking' AND p.payload ? 'rebook'
    AND p.status = 'awaiting_confirmation'
    AND p.expires_at > statement_timestamp()
    AND i.status = 'drafting' AND i.bound_order_id IS NULL
    AND l.expires_at > statement_timestamp();
`;

// Only from the value it is known to hold, so that evidence the product has
// replaced meanwhile is left alone. Answers with what the row holds now.
const movePickupExpiry = `
  WITH pickup AS (
    SELECT l.location_task_ref, l.voice_session_id, l.expires_at
    FROM voice.location_task l JOIN voice.session s USING (voice_session_id)
    WHERE ${THIS_CALL}
      AND l.voice_session_id = :'session'::uuid
      AND l.location_task_ref = :'pickup'
  ), moved AS (
    UPDATE voice.location_task l SET expires_at = :'to'::timestamptz
    FROM pickup
    WHERE l.voice_session_id = pickup.voice_session_id
      AND l.location_task_ref = pickup.location_task_ref
      AND l.expires_at = :'from'::timestamptz
    RETURNING l.expires_at
  )
  SELECT to_jsonb(COALESCE((SELECT expires_at FROM moved),
                           (SELECT expires_at FROM pickup)));
`;

// A shared row lock changes nothing. The product reads past it and waits only
// where it writes the replacement's state.
const holdReplacement = `
  SELECT to_jsonb(count(*)::int) FROM (
    SELECT 1 FROM voice.intent
    WHERE intent_id = :'intent'::uuid
      AND voice_session_id = :'session'::uuid
      AND operation_ref = :'operation'
      AND status = 'drafting' AND bound_order_id IS NULL
    FOR SHARE) held;
`;

// The API stores a refusal in one transaction: it marks this proposal and its
// confirmation as answered, frees the session, undoes the booking it tried, and
// then writes the intent, where it meets this fixture's lock. A row names in
// xmax who changed it, but also who only locked it. The table tells them apart:
// SELECT FOR UPDATE takes RowShareLock there, a write RowExclusiveLock. So all
// four tables must have been written to, and the orders must not: a booking
// that went through waits here too, and is not cancelled.
const cancelRefusalWrite = `
  SELECT to_jsonb(count(*) FILTER (WHERE pg_cancel_backend(pid))::int)
  FROM (
    SELECT waiting.pid
    FROM voice.session s
    JOIN voice.proposal p USING (voice_session_id)
    JOIN pg_locks answer ON answer.locktype = 'transactionid'
      AND answer.granted AND answer.mode = 'ExclusiveLock'
      AND answer.transactionid = s.xmax AND answer.transactionid = p.xmax
    JOIN pg_locks waiting ON waiting.pid = answer.pid AND NOT waiting.granted
      AND waiting.transactionid = pg_current_xact_id_if_assigned()::xid
    WHERE s.voice_session_id = :'session'::uuid
      AND p.proposal_ref = :'proposal'
      AND ARRAY(
        SELECT wrote.relation::regclass FROM pg_locks wrote
        WHERE wrote.pid = answer.pid AND wrote.granted
          AND wrote.mode = 'RowExclusiveLock'
          AND wrote.relation IN (
            'voice.session'::regclass, 'voice.proposal'::regclass,
            'voice.confirmation'::regclass, 'voice.intent'::regclass,
            'ops.phase1_owned_orders'::regclass)
        ORDER BY 1
      ) = ARRAY(
        SELECT unnest(ARRAY[
          'voice.session', 'voice.proposal', 'voice.confirmation',
          'voice.intent']::regclass[])
        ORDER BY 1)
  ) refusal;
`;

// Keeps the transaction from being closed as idle while nobody answers yet.
const stayOpen = "SELECT to_jsonb(0);";

const readPersisted = `
  SELECT jsonb_build_object(
    'session', s.voice_session_id, 'operation', i.operation_ref,
    'intent_status', i.status, 'booked', i.bound_order_id IS NOT NULL,
    'receipts', (SELECT COALESCE(jsonb_agg(r.status), '[]')
                 FROM voice.command_receipt r WHERE r.intent_id = i.intent_id),
    'results', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                    'state', e.public_projection->>'receipt_status',
                    'sequence', e.event_sequence)
                  ORDER BY e.event_sequence), '[]')
                FROM voice.application_event e
                WHERE e.voice_session_id = s.voice_session_id
                  AND e.operation_ref = i.operation_ref
                  AND e.event_type IN (
                    'create_booking_completed', 'create_booking_failed')),
    'last_sequence', (SELECT COALESCE(max(e.event_sequence), 0)
                      FROM voice.application_event e
                      WHERE e.voice_session_id = s.voice_session_id))
  FROM voice.session s
  JOIN voice.intent i USING (voice_session_id)
  WHERE ${THIS_CALL}
    AND s.voice_session_id = :'session'::uuid
    AND i.operation_ref = :'operation';
`;

/**
 * One transaction kept open over several statements. Every statement answers
 * with one JSON line. The server rolls back when psql goes away.
 */
function openPgSession({ service, serviceFile, bindings }) {
  const child = spawn(
    "psql",
    [
      "-XAtq",
      "-w",
      "-v",
      "ON_ERROR_STOP=1",
      ...Object.entries(bindings).flatMap(([key, value]) => [
        "-v",
        `${key}=${value}`,
      ]),
    ],
    {
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: process.env.PATH,
        PGSERVICE: service,
        PGSERVICEFILE: serviceFile,
        PGCONNECT_TIMEOUT: "2",
        PGOPTIONS:
          "-c statement_timeout=2000 -c idle_in_transaction_session_timeout=5000",
      },
    },
  );
  let buffered = "";
  let waiter = null;
  let closed = false;
  const settle = (line) => {
    const pending = waiter;
    waiter = null;
    if (!pending) return;
    if (line === null) pending.reject(new Error("fixture_database_lost"));
    else pending.resolve(JSON.parse(line));
  };
  const onClosed = () => {
    closed = true;
    settle(null);
  };
  child.on("error", onClosed);
  child.on("close", onClosed);
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffered += chunk;
    for (;;) {
      const end = buffered.indexOf("\n");
      if (end < 0) return;
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (line) settle(line);
    }
  });
  child.stdin.write("BEGIN;\n");
  return {
    ask: (sql) =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error("fixture_database_lost"));
          return;
        }
        waiter = { resolve, reject };
        child.stdin.write(`${sql}\n`);
      }),
    rollback: () =>
      new Promise((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        child.once("close", () => resolve());
        child.stdin.end("ROLLBACK;\n");
        setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
      }),
  };
}

// Everything the call will ask for, about a call that does not exist. Whatever
// this role may not do is refused all the same, and no row is changed.
const NOBODY = "00000000-0000-0000-0000-000000000000";
const rehearsal = {
  bindings: {
    account: "",
    channel: "",
    session: NOBODY,
    intent: NOBODY,
    proposal: "",
    operation: "",
    pickup: "",
    from: "epoch",
    to: "epoch",
  },
  sql: [
    "\\o /dev/null",
    readAssignedOriginal,
    findReplacement,
    movePickupExpiry,
    holdReplacement,
    cancelRefusalWrite,
    readPersisted,
    "\\o",
    "SELECT to_jsonb(true);",
  ].join("\n"),
};

/** Null when the job has no service file for this fixture. */
export function hostedR05Database({
  service = R05_PG_SERVICE,
  serviceFile = process.env.D2_R05_PGSERVICE_FILE || R05_PG_SERVICE_FILE,
} = {}) {
  const query = hostedPgFixtureQuery(service, serviceFile);
  return (
    query && {
      query,
      openSession: (bindings) =>
        openPgSession({ service, serviceFile, bindings }),
    }
  );
}

/**
 * Null when VA-R05 may start; otherwise what is missing. Changes nothing, and
 * runs before anything that costs money.
 */
export async function checkR05Readiness({ database, provider }) {
  if (!database) return "fixture_database_not_mounted";
  if (
    plannedProviderSessionsForCase("VA-R05", provider) <
    requiredR05ProviderSessions(provider)
  ) {
    return "reserved_provider_sessions_too_few";
  }
  const sessions = [];
  const openSession = () => {
    const session = database.openSession(rehearsal.bindings);
    sessions.push(session);
    return session;
  };
  const ask = (session, sql) => session.ask(sql).catch(() => null);
  try {
    const session = openSession();
    const capable = await ask(session, readCapability);
    if (!capable) return "fixture_database_unavailable";
    if (capable.writable !== true) return "fixture_database_read_only";
    if (capable.role !== true) return "fixture_database_role_not_allowed";
    if (capable.api !== true) return "fixture_database_api_not_cancellable";
    if ((await ask(session, rehearsal.sql)) !== true) {
      return "fixture_database_statement_refused";
    }
    while (sessions.length < CONNECTIONS) {
      if ((await ask(openSession(), stayOpen)) !== 0) {
        return "fixture_database_connections_too_few";
      }
    }
    return null;
  } finally {
    await Promise.all(sessions.map((session) => session.rollback()));
  }
}

export function createR05PendingFixture({
  database,
  account,
  pollMs = 25,
  holdTimeoutMs = 20_000,
  assignmentTimeoutMs = 15_000,
  restoreAttempts = 3,
}) {
  let channel = null;
  let replacement = null;
  // Set before the pickup is touched, and until it is known to be put back.
  let aged = false;
  let staging = null;
  let released = null;
  let disposed = false;
  // The API is working on the caller's answer to the replacement.
  let answering = false;

  const wait = () => new Promise((resolve) => setTimeout(resolve, pollMs));
  const callBindings = () => ({ account, channel });
  const isAnswer = (row) =>
    replacement !== null &&
    row.tool_name === "respond_to_confirmation" &&
    row.session_sha256 === hashOpaqueId(replacement.session) &&
    row.proposal_ref_sha256 === hashOpaqueId(replacement.proposal);

  /** The expiry the pickup holds afterwards; rejects when that is unknown. */
  const movePickup = (from, to) =>
    database.query(movePickupExpiry, {
      ...callBindings(),
      session: replacement.session,
      pickup: replacement.pickup,
      from,
      to,
    });

  async function restoreEvidence() {
    if (!aged) return false;
    const { aged: past, expires } = replacement;
    const now = await movePickup(past, expires).catch(() => past);
    if (now === past) return false;
    aged = false;
    return now === expires;
  }

  async function arrangePending(proposalSha256) {
    const found = await database
      .query(findReplacement, callBindings())
      .catch(() => null);
    if (!found || hashOpaqueId(found.proposal) !== proposalSha256) {
      return false;
    }
    replacement = found;
    const { session, proposal, operation, intent, expires } = found;
    const pgSession = database.openSession({
      session,
      proposal,
      operation,
      intent,
    });
    let arranged = false;
    try {
      if ((await pgSession.ask(holdReplacement)) === 1) {
        aged = true;
        arranged = (await movePickup(expires, found.aged)) === found.aged;
      }
    } catch {
      // Whether the pickup was aged is unknown. `aged` stays set for that.
    }
    if (!arranged) {
      await pgSession.rollback();
      return false;
    }
    const deadline = Date.now() + holdTimeoutMs;
    const cancelOneStatement = async () => {
      while (!disposed && Date.now() < deadline) {
        const statement = answering ? cancelRefusalWrite : stayOpen;
        if ((await pgSession.ask(statement)) > 0) return;
        await wait();
      }
    };
    // The lock must not outlive the one statement it is for.
    released = cancelOneStatement()
      .catch(() => {})
      .then(() => pgSession.rollback());
    return true;
  }

  return {
    bindChannel(channelId) {
      channel = channelId;
    },

    async waitForAssignedOriginal() {
      const deadline = Date.now() + assignmentTimeoutMs;
      while (channel && !disposed && Date.now() < deadline) {
        const assigned = await database
          .query(readAssignedOriginal, callBindings())
          .catch(() => null);
        if (assigned === true) return true;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return false;
    },

    /**
     * Call while the replacement's readback is waiting for its answer, before
     * the caller speaks. True once the next confirmation of that proposal, and
     * of no other, will be left open. For that, the API's traffic has to be
     * reported to the three methods below.
     */
    async stagePending(proposalSha256) {
      if (!channel || disposed || replacement || staging) return false;
      staging = arrangePending(proposalSha256);
      const arranged = await staging;
      staging = null;
      return arranged;
    },

    onApiRequest(row) {
      if (isAnswer(row) && row.confirmation_decision === "confirm") {
        answering = true;
      }
    },
    onApiObservation(row) {
      if (isAnswer(row)) answering = false;
    },
    /** Does not say which answer it was. */
    onApiFailure(row) {
      if (row.tool_name === "respond_to_confirmation") answering = false;
    },

    restoreEvidence,

    /**
     * What the database holds for the replacement right now, read on another
     * connection than the API's. Only hashes, states and counts leave it.
     */
    async readPersistedOperation() {
      if (!replacement) return null;
      const row = await database
        .query(readPersisted, {
          ...callBindings(),
          session: replacement.session,
          operation: replacement.operation,
        })
        .catch(() => null);
      if (!row) return null;
      const [result] = row.results;
      const open =
        row.intent_status === "drafting" &&
        !row.booked &&
        row.receipts.length === 0 &&
        row.results.length === 0;
      const booked =
        row.booked &&
        row.receipts.length === 1 &&
        row.receipts[0] === "succeeded" &&
        row.results.length === 1 &&
        result.state === "succeeded";
      return {
        session_sha256: hashOpaqueId(row.session),
        operation_ref_sha256: hashOpaqueId(row.operation),
        state: open ? "open" : booked ? "succeeded" : "other",
        receipt_count: row.receipts.length,
        result_event_count: row.results.length,
        ...(result ? { result_event_sequence: result.sequence } : {}),
        last_event_sequence: row.last_sequence,
      };
    },

    /**
     * Lets go of the lock and gives the call its evidence back. False when the
     * pickup may still be expired; calling it again tries again.
     */
    async dispose() {
      disposed = true;
      await staging;
      await released;
      for (let left = restoreAttempts; aged && left > 0; left -= 1) {
        await restoreEvidence();
        if (aged) await wait();
      }
      return !aged;
    },
  };
}
