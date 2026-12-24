import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { isUint8Array } from "node:util/types";
import { FaultExecutionUnknown } from "./fault-execution.mjs";

const { Pool } = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
)("pg");

// The PostgreSQL adapter for bindFaultStore. Its tables live only in the
// database that withVoiceAudioDatabase creates and drops for one run.
const executions = "voice_audio_faults.executions";
const receipts = "voice_audio_faults.receipts";
const databaseName = /^voice_audio_[0-9a-f]{32}$/;
// Whole epoch milliseconds, read by the server while it runs the statement.
const clock = "floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint";

const ddl = `
CREATE SCHEMA voice_audio_faults;
CREATE TABLE ${executions} (
  execution_key text PRIMARY KEY,
  claim_id text NOT NULL UNIQUE,
  action text NOT NULL CHECK (action IN ('dispatch', 'cancelled', 'ineligible')),
  decided_at_ms bigint NOT NULL,
  trigger_snapshot json NOT NULL,
  claim_committed_at_ms bigint,
  completion json,
  completion_committed_at_ms bigint,
  CHECK (action <> 'dispatch' OR claim_committed_at_ms IS NULL),
  CHECK (action = 'dispatch' OR completion IS NULL),
  CHECK (completion IS NOT NULL OR completion_committed_at_ms IS NULL)
);
CREATE TABLE ${receipts} (
  claim_id text PRIMARY KEY REFERENCES ${executions} (claim_id),
  receipt json NOT NULL
);`;

const claimFields = ["action", "atMs", "claimId", "key", "trigger"];
const completionFields = ["claimId", "dispatchedAtMs", "settledAtMs", "status"];
const receiptFields = [
  "booking",
  "claimId",
  "dispatchedAtMs",
  "key",
  "observed",
  "settledAtMs",
  "status",
  "trigger",
];

function assertFields(value, fields, message) {
  if (!isDeepStrictEqual(Object.keys(value ?? {}).sort(), fields))
    throw new TypeError(message);
}

// RTP captures carry packet bytes, which JSON would turn into plain objects.
const bytes = "$voiceAudioBytes";

function decode(text) {
  return JSON.parse(text, (_name, item) =>
    typeof item?.[bytes] === "string"
      ? new Uint8Array(Buffer.from(item[bytes], "base64"))
      : item,
  );
}

// Reconciliation compares every field of the stored row with the original.
// Refuse a value that would come back different before anything is written.
function encode(value) {
  const text = JSON.stringify(value, function (name, item) {
    // Buffer.toJSON has already replaced `item`. Read the original instead.
    const raw = this[name];
    return isUint8Array(raw)
      ? { [bytes]: Buffer.from(raw).toString("base64") }
      : item;
  });
  if (!isDeepStrictEqual(decode(text), structuredClone(value)))
    throw new TypeError("fault_store_lossy_record");
  return text;
}

// A failed or timed-out statement may still have committed. Never retry it.
// Database errors can quote row values, so keep only the SQLSTATE.
function unconfirmed(operation, error) {
  const failure = new FaultExecutionUnknown(
    `fault_store_${operation}_unconfirmed`,
  );
  if (typeof error?.code === "string") failure.code = error.code;
  return failure;
}

async function connect({ runId, connectionString }, { timeoutMs = 5_000 }) {
  const name = `voice_audio_${String(runId).replaceAll("-", "")}`;
  if (!databaseName.test(name)) throw new TypeError("invalid_fault_store_run");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new RangeError("invalid_fault_store_timeout");
  const pool = new Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    statement_timeout: timeoutMs,
    options: "-c synchronous_commit=on",
  });
  // An idle connection can drop at any time. The next statement reports it.
  pool.on("error", () => {});
  let ended;
  const close = () => (ended ??= pool.end());
  const query = async (operation, text, values) => {
    try {
      return await pool.query(text, values);
    } catch (error) {
      throw unconfirmed(operation, error);
    }
  };
  try {
    // Ask the server. The connection string alone does not prove the target.
    const { rows } = await query("open", "SELECT current_database() AS name");
    if (rows[0]?.name !== name)
      throw new Error("fault_store_database_mismatch");
  } catch (error) {
    await close();
    throw error;
  }
  return { query, close };
}

/** Run once per isolated database. An existing schema is never replaced. */
export async function createFaultSchema(run, options = {}) {
  const { query, close } = await connect(run, options);
  try {
    // Several statements in one message are one transaction.
    await query("create", ddl);
  } finally {
    await close();
  }
}

/**
 * One executor's connection. It never creates missing tables: an empty store
 * after a restart would let an injected fault run again.
 */
export async function openFaultStore(run, options = {}) {
  const { query, close } = await connect(run, options);

  // executeFault and cancelFault read `now` synchronously, so extend the last
  // database reading with this process's monotonic clock. A reading is already
  // in the past when it arrives, so `now` does not run ahead of the database:
  // a decision is not later than its commit. It is also never below a reading
  // already seen, so a row that was read back is not in the future.
  let reading;
  let floor = 0;
  const observe = (value) => {
    reading = { databaseMs: Number(value), localMs: performance.now() };
    floor = Math.max(floor, reading.databaseMs);
  };
  const now = () => {
    const elapsedMs = performance.now() - reading.localMs;
    floor = Math.max(floor, Math.floor(reading.databaseMs + elapsedMs));
    return floor;
  };

  // Sampled after the write has committed, so a write that only became durable
  // after a deadline cannot carry a time from before it.
  const stamp = async (operation, column, key, claimId) => {
    const { rows } = await query(
      operation,
      `UPDATE ${executions} SET ${column} = ${clock}
        WHERE execution_key = $1 AND claim_id = $2 AND ${column} IS NULL
        RETURNING ${column} AS now_ms`,
      [key, claimId],
    );
    if (rows.length !== 1) throw unconfirmed(operation);
    observe(rows[0].now_ms);
  };

  try {
    const { rows } = await query(
      "open",
      `SELECT ${clock} AS now_ms,
              to_regclass('${executions}') IS NOT NULL
                AND to_regclass('${receipts}') IS NOT NULL AS ready`,
    );
    if (rows[0].ready !== true) throw new Error("fault_store_schema_missing");
    observe(rows[0].now_ms);
  } catch (error) {
    await close();
    throw error;
  }

  return Object.freeze({
    now,
    close,

    async read(key) {
      const { rows } = await query(
        "read",
        `SELECT ${clock} AS now_ms, e.claim_id, e.action, e.decided_at_ms,
                e.trigger_snapshot::text AS trigger_snapshot,
                e.claim_committed_at_ms, e.completion::text AS completion,
                e.completion_committed_at_ms, r.receipt::text AS receipt
           FROM (SELECT 1) AS one
           LEFT JOIN ${executions} AS e ON e.execution_key = $1
           LEFT JOIN ${receipts} AS r ON r.claim_id = e.claim_id`,
        [key],
      );
      if (rows.length !== 1) throw unconfirmed("read");
      const [row] = rows;
      observe(row.now_ms);
      if (row.claim_id === null) return null;
      // A process can die between a write and its stamp. This read still
      // proves that the write committed no later than now.
      const committedAtMs = (value) => Number(value ?? row.now_ms);
      return {
        key,
        claimId: row.claim_id,
        trigger: decode(row.trigger_snapshot),
        atMs: Number(row.decided_at_ms),
        action: row.action,
        ...(row.action !== "dispatch" && {
          committedAtMs: committedAtMs(row.claim_committed_at_ms),
        }),
        ...(row.completion !== null && {
          completion: {
            ...decode(row.completion),
            committedAtMs: committedAtMs(row.completion_committed_at_ms),
          },
        }),
        ...(row.receipt !== null && { receipt: decode(row.receipt) }),
      };
    },

    // The unique key decides the winner inside this one INSERT.
    async claim(claim) {
      assertFields(claim, claimFields, "invalid_fault_claim");
      const { key, claimId, trigger, atMs, action } = claim;
      const { rowCount } = await query(
        "claim",
        `INSERT INTO ${executions}
           (execution_key, claim_id, action, decided_at_ms, trigger_snapshot)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (execution_key) DO NOTHING`,
        [key, claimId, action, atMs, encode(trigger)],
      );
      if (rowCount !== 1) return false;
      if (action !== "dispatch")
        await stamp("claim", "claim_committed_at_ms", key, claimId);
      return true;
    },

    async finish(key, completion) {
      assertFields(completion, completionFields, "invalid_fault_completion");
      const { rowCount } = await query(
        "finish",
        `UPDATE ${executions} SET completion = $3
          WHERE execution_key = $1 AND claim_id = $2
            AND action = 'dispatch' AND completion IS NULL`,
        [key, completion.claimId, encode(completion)],
      );
      if (rowCount !== 1) return false;
      await stamp(
        "finish",
        "completion_committed_at_ms",
        key,
        completion.claimId,
      );
      return true;
    },
  });
}

/**
 * The independent observer's connection, never handed to the executor. It adds
 * one receipt to an existing dispatch claim and cannot change the claim or its
 * completion. reconcileFault still decides whether the receipt is sufficient.
 */
export async function openFaultReceiptRecorder(run, options = {}) {
  const { query, close } = await connect(run, options);
  return Object.freeze({
    close,
    async record(receipt) {
      assertFields(receipt, receiptFields, "invalid_fault_receipt");
      const { rowCount } = await query(
        "receipt",
        `INSERT INTO ${receipts} (claim_id, receipt)
         SELECT claim_id, $3::json FROM ${executions}
          WHERE execution_key = $1 AND claim_id = $2 AND action = 'dispatch'
         ON CONFLICT (claim_id) DO NOTHING`,
        [receipt.key, receipt.claimId, encode(receipt)],
      );
      return rowCount === 1;
    },
  });
}
