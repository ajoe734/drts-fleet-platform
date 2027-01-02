import { spawn } from "node:child_process";
import { hashOpaqueId } from "./budget-and-privacy.mjs";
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
 * for. It ages that call's own pickup evidence, so the API refuses. And it
 * holds a shared lock on the replacement, as the API does while it answers.
 * When the API then waits to store its refusal, the fixture asks for the
 * stronger lock as well. Each now waits for the other, and PostgreSQL ends
 * that by failing the statement of whoever waited first, which is the API's.
 *
 * Nobody's statement is cancelled by the fixture, and it needs no right to do
 * so. PostgreSQL fails a transaction only for being part of such a circle, and
 * one that merely waits for the replacement, or for the answer, is not.
 * The fixture writes no operation, receipt, confirmation or event: the pending
 * answer and the final result are the product's own.
 *
 * Mounting the service file is what lets a hosted run spend money on VA-R05.
 * Before doing that, the reservation in budget-and-privacy.mjs has to cover
 * the call: job-runner.mjs hangs up when the reserved conversation time is
 * over.
 */
export const R05_PG_SERVICE = "voice_d2_r05";
export const R05_PG_SERVICE_FILE = "/var/run/drts-d2-r05/pg_service.conf";

// The call holds its lock on one connection and queries on another. The server
// may still count a third, which was only just closed.
const CONNECTIONS = 3;

const THIS_CALL = `s.provider_account_id = :'account'
    AND s.provider_call_id = :'channel'`;

// has_table_privilege with a list is true as soon as one of them is granted,
// so every right is asked for on its own.
// The API and the fixture have to notice their circle after the same time, or
// it may be the fixture that fails. Nobody can see what the API's connection
// has set, so the server's default has to hold for every role in this database.
const readCapability = `
  SELECT jsonb_build_object(
    'writable', current_setting('transaction_read_only') = 'off',
    'deadlock',
      current_setting('deadlock_timeout')::interval = interval '1 second'
      AND NOT EXISTS (
        SELECT 1 FROM pg_db_role_setting, unnest(setconfig) setting
        WHERE setting LIKE 'deadlock_timeout=%' AND setdatabase IN (
          0, (SELECT oid FROM pg_database
              WHERE datname = current_database()))),
    'role', (SELECT bool_and(has_table_privilege(name, 'SELECT'))
             FROM unnest(ARRAY[
               'voice.session', 'voice.proposal', 'voice.confirmation',
               'voice.intent', 'voice.location_task', 'voice.command_receipt',
               'voice.application_event', 'ops.phase1_owned_orders']) name)
      AND (SELECT bool_and(has_table_privilege(name, 'UPDATE'))
           FROM unnest(ARRAY['voice.intent', 'voice.location_task']) name));
`;

// Whether the API writes to this database shows in a call it just admitted.
const readAdmittedSession = `
  SELECT to_jsonb((SELECT s.voice_session_id FROM voice.session s
                   WHERE ${THIS_CALL}));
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

// The replacement's proposal, read aloud, and the call waiting for the answer.
const QUESTION = `voice.session s
      JOIN voice.proposal p USING (voice_session_id)
      JOIN voice.confirmation c ON c.proposal_id = p.proposal_id
        AND c.confirmation_id = s.active_confirmation_id`;
const THIS_QUESTION = `s.voice_session_id = :'session'::uuid
        AND p.proposal_ref = :'proposal'`;

// What the call looks like while nobody answers: how far after the fixture's
// own transaction the latest one that is under way was begun, and the marks
// that the last change left on the three rows. Asking also keeps the fixture's
// transaction from being closed as idle.
const readBaseline = `
  SELECT jsonb_build_object(
    'begun', (SELECT max(-age(l.transactionid)) FROM pg_locks l
              WHERE l.locktype = 'transactionid' AND l.granted),
    'session', session, 'proposal', proposal, 'confirmation', confirmation)
  FROM (VALUES (1)) always LEFT JOIN (
    SELECT s.cmax::text::bigint AS session, p.cmax::text::bigint AS proposal,
      c.cmax::text::bigint AS confirmation
    FROM ${QUESTION}
    WHERE ${THIS_QUESTION}) marks ON true;
`;

// The only tables that a refused answer has written, once it comes to store
// the refusal. A booking that went through waits there too, but has written an
// order.
const REFUSAL_WRITES = [
  "voice.confirmation",
  "voice.intent",
  "voice.proposal",
  "voice.session",
];
// Where the product looks, and locks what it finds, before it takes a confirmed
// answer: the question, whose booking it is, whether the caller may change it,
// and whether bookings are switched off for this line.
const ANSWER_CHECKS = [
  "admin.feature_flags",
  "voice.call_resource_link",
  "voice.confirmation",
  "voice.identity_grant",
  "voice.intent",
  "voice.line_binding",
  "voice.session",
];
const listed = (tables) => `ARRAY['${tables.join("', '")}']`;
const tablesOfAnswer = (mode) => `ARRAY(
          SELECT n.nspname || '.' || t.relname
          FROM pg_locks used
          JOIN pg_class t ON t.oid = used.relation AND t.relkind = 'r'
          JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE used.pid = answer.pid AND used.mode = '${mode}'
          ORDER BY 1)`;

// Asks for the stronger lock only once the API waits to store its refusal.
//
// The API does that in one transaction. It locks the call, makes its checks,
// marks the confirmation, the proposal and the session as answered in three
// statements that follow each other, undoes the booking it tried, and then
// writes the replacement, where it meets this fixture's lock.
//
// So this looks at the rows of this one question. A lock on their tables would
// say little, since a statement that finds no row takes the same one. xmax
// names who changed a row, but also who only locked it. cmax tells them apart.
// It is the number of the statement that changed the row, and a lock leaves it
// as it was in the baseline. Whoever has not changed all three rows, one right
// after the other, is not the answer. Nor is whoever wrote or locked anything
// before the answer was under way, or wrote any other table, or left out one of
// the checks.
//
// Whoever did all of that may still not be the answer. But the answer locks the
// call before anything else, so then it waits for them. While anybody waits
// for them, they are left alone.
//
// What is left is a transaction that itself gives a complete answer to this
// very question, in the product's own steps, while the answer has not yet
// reached the database.
//
// The stronger lock has to wait for everybody who shares the replacement. If
// one of them comes to wait for the fixture as well, that is a circle too, and
// it outlasts the answer. So nobody else may share a row of that table. Those
// who only queue for the replacement hold nothing that the fixture waits for.
//
// The server looks for a circle once, when somebody has waited for a second,
// and fails whoever looked. That has to be the API, also on a busy server. So
// the fixture joins in only in the second half of that second, and not at its
// very end. It stops waiting before the server would look for it, or for
// anybody who shared the replacement after this was asked.
const contestRefusal = ({ begun, session, proposal, confirmation }) => `
  SET LOCAL statement_timeout = '900ms';
  SELECT to_jsonb(count(*)::int) FROM (
    SELECT 1 FROM voice.intent i
    WHERE i.intent_id = :'intent'::uuid AND EXISTS (
      SELECT 1
      FROM ${QUESTION}
      JOIN pg_locks answer ON answer.locktype = 'transactionid'
        AND answer.granted AND answer.mode = 'ExclusiveLock'
        AND answer.transactionid = s.xmax AND answer.transactionid = p.xmax
        AND answer.transactionid = c.xmax
      JOIN pg_locks waiting ON waiting.pid = answer.pid AND NOT waiting.granted
        AND waiting.transactionid = pg_current_xact_id_if_assigned()::xid
        AND clock_timestamp() - waiting.waitstart
          BETWEEN interval '500 milliseconds' AND interval '900 milliseconds'
      WHERE ${THIS_QUESTION}
        AND -age(answer.transactionid) > ${begun}
        AND s.cmax::text::bigint <> ${session}
        AND p.cmax::text::bigint <> ${proposal}
        AND c.cmax::text::bigint <> ${confirmation}
        AND s.cmax::text::bigint = p.cmax::text::bigint + 1
        AND p.cmax::text::bigint = c.cmax::text::bigint + 1
        AND ${tablesOfAnswer("RowExclusiveLock")} = ${listed(REFUSAL_WRITES)}
        AND ${tablesOfAnswer("RowShareLock")} @> ${listed(ANSWER_CHECKS)}
        AND NOT EXISTS (
          SELECT 1 FROM pg_locks held_up
          WHERE NOT held_up.granted
            AND answer.pid = ANY (pg_blocking_pids(held_up.pid)))
        AND NOT EXISTS (
          SELECT 1 FROM pg_locks sharing
          WHERE sharing.pid NOT IN (answer.pid, pg_backend_pid())
            AND sharing.mode = 'RowShareLock'
            AND sharing.relation = 'voice.intent'::regclass
            AND sharing.database = (
              SELECT oid FROM pg_database WHERE datname = current_database())))
    FOR NO KEY UPDATE) taken;
`;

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

// Everything that could end a transaction early, or have it look at the
// database as it was before. The role that was mounted may have set any of it.
// In here, only the time limits of this transaction count.
const BEGIN = `
  BEGIN ISOLATION LEVEL READ COMMITTED;
  SET LOCAL lock_timeout = 0;
  SET LOCAL statement_timeout = '2s';
  SET LOCAL idle_in_transaction_session_timeout = '5s';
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
  child.stdin.write(BEGIN);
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
    readBaseline,
    contestRefusal({ begun: 0, session: 0, proposal: 0, confirmation: 0 }),
    readAdmittedSession,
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

/** Null when the database lets this role do all that the call will ask for. */
async function checkDatabase(database) {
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
    if (capable.deadlock !== true) {
      return "fixture_database_deadlock_timeout_changed";
    }
    if ((await ask(session, rehearsal.sql)) !== true) {
      return "fixture_database_statement_refused";
    }
    while (sessions.length < CONNECTIONS) {
      if (!(await ask(openSession(), readBaseline))) {
        return "fixture_database_connections_too_few";
      }
    }
    return null;
  } finally {
    await Promise.all(sessions.map((session) => session.rollback()));
  }
}

/**
 * Null when VA-R05 may start; otherwise what is missing. Runs before anything
 * that costs money.
 *
 * `reservationGap` is what the reservation lacks for the call, or null.
 * `checkReadback` resolves to what keeps the worker from reading a
 * confirmation aloud, or to null.
 *
 * `admitCall` has the target API admit the call that is about to be placed,
 * and resolves to its `{ account, channel, session }`, or to null. The API
 * keeps one session per provider call, so the call itself gets that same one.
 * It is asked last: until then, nothing is written anywhere.
 */
export async function checkR05Readiness({
  database,
  provider,
  reservationGap,
  checkReadback,
  admitCall,
}) {
  if (!database) return "fixture_database_not_mounted";
  // Old output that comes back can only be told from the provider's new answer
  // where the provider names its responses. Gemini does not.
  if (provider !== "openai_realtime") return "provider_responses_not_named";
  if (reservationGap) return reservationGap;
  const missing = (await checkReadback()) ?? (await checkDatabase(database));
  if (missing) return missing;
  const admitted = await admitCall().catch(() => null);
  if (!admitted) return "fixture_call_not_admitted";
  const { account, channel, session } = admitted;
  const stored = await database
    .query(readAdmittedSession, { account, channel })
    .catch(() => null);
  return stored === session ? null : "fixture_database_not_used_by_api";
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
  // It has told what became of that.
  let answered = false;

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
    let baseline;
    try {
      if ((await pgSession.ask(holdReplacement)) === 1) {
        baseline = await pgSession.ask(readBaseline);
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
    const failOneStatement = async () => {
      while (!disposed && !answered && Date.now() < deadline) {
        if (answering) {
          if ((await pgSession.ask(contestRefusal(baseline))) > 0) return;
        } else {
          const now = await pgSession.ask(readBaseline);
          // The answer may have begun before the server read this.
          if (!answering) baseline = now;
        }
        await wait();
      }
    };
    // The lock must not outlive the one statement it is for.
    released = failOneStatement()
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
      if (isAnswer(row)) answered = true;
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
