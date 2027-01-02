#!/usr/bin/env node
// Read-only audit of the comparison ledger. No provider, consent or key inputs.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { assertSafeComparisonReport } from "../voice-provider-comparison/privacy-sanitizer.mjs";
import {
  isHardStopReason,
  resolveGlobalHardStop,
  validateLedgerState,
} from "../voice-provider-comparison/ledger-store.mjs";
import {
  computeGoogleMapsCostUsd,
  computeGoogleTtsCostUsd,
  UNMETERED_RESPONSE_UPPER_BOUND_USD,
} from "../voice-provider-comparison/pricing-and-budget.mjs";

function check(condition, code) {
  if (!condition) throw new Error(code);
}

function count(value) {
  check(Number.isSafeInteger(value) && value >= 0, "invalid_count");
  return value;
}

function micros(value) {
  const n = Math.round(value * 1_000_000);
  check(
    Number.isSafeInteger(n) && n >= 0 && n / 1_000_000 === value,
    "invalid_usd_precision",
  );
  return n;
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function checkHash(hash) {
  check(
    typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash),
    "invalid_sha256",
  );
}

// Validate the exact bytes we hashed. A second path-based load could validate
// another revision if a meter atomically replaced the file in between.
function readSource({ path, sha256 }) {
  checkHash(sha256);
  check(typeof path === "string" && path.trim(), "invalid_source_path");
  const bytes = readFileSync(path);
  check(digest(bytes) === sha256, "source_sha256_mismatch");
  const parsed = JSON.parse(bytes.toString("utf8"), (key, value, context) => {
    if (value !== null && /_usd(_total)?$/.test(key)) {
      // Ledger v1 writes decimal USD. Reject even amounts that JSON.parse
      // would silently round onto the micro-dollar grid.
      check(
        typeof value === "number" && /^\d+(\.\d{1,6})?$/.test(context.source),
        "invalid_usd_precision",
      );
      micros(value);
    }
    return value;
  });
  return validateLedgerState(parsed);
}

function stopReason(section, reason) {
  check(typeof section?.stopped === "boolean", "invalid_stop_state");
  if (!section.stopped) {
    check(reason === null, "inconsistent_stop_state");
    return null;
  }
  check(typeof reason === "string", "invalid_stop_reason");
  // The preload can wrap a meter stop when blocking a transcription.
  // Validate the underlying code but retain the entire original reason.
  const code = reason.replace(/^provider_egress_blocked:/, "");
  check(
    /^[a-z][a-z0-9_]{0,99}$/.test(code) ||
      code === "hangup_grace_exceeded:max_responses_per_call_reached" ||
      /^(?:provider_error|provider_transcription_failed):[A-Za-z0-9._:-]{1,96}$/.test(
        code,
      ) ||
      /^pricing_unavailable_for_transcription_model:[A-Za-z0-9._-]{1,96}(?::(?:duration|tokens))?$/.test(
        code,
      ),
    "invalid_stop_reason",
  );
  // These codes are the only free-form strings projected from the ledger.
  // File digests are validated separately (hex can contain phone-like runs).
  return assertSafeComparisonReport(reason);
}

function checkGoogleUsage(g) {
  check(
    micros(computeGoogleTtsCostUsd(count(g.tts_chars_total))) ===
      micros(g.tts_spent_usd),
    "tts_cost_mismatch",
  );
  check(
    g.maps_by_sku &&
      typeof g.maps_by_sku === "object" &&
      !Array.isArray(g.maps_by_sku),
    "invalid_maps_breakdown",
  );
  let requests = 0;
  let cost = 0;
  for (const [sku, n] of Object.entries(g.maps_by_sku)) {
    requests += count(n);
    cost += micros(computeGoogleMapsCostUsd(n, sku));
  }
  check(
    requests === count(g.maps_request_count) &&
      cost === micros(g.maps_spent_usd),
    "maps_breakdown_mismatch",
  );
  count(g.tts_request_count);
}

function openingBalance(entries) {
  const first = entries[0];
  if (first?.event !== "carry_forward_prior_spend") return null;
  checkHash(first.prior_ledger_sha256);
  return {
    sha256: first.prior_ledger_sha256,
    openai: micros(first.openai_spent_usd),
    google: micros(first.google_spent_usd),
  };
}

// Internal snapshot. Only the projection below can enter the audit. In
// particular, no operator notes, secret metadata or trial credentials do.
function readSnapshot(source) {
  const ledger = readSource(source);
  const {
    global_hard_stop: global,
    openai_realtime: oai,
    google_shared: g,
  } = ledger;
  checkGoogleUsage(g);
  stopReason(global, global?.reason);
  const hardStop = resolveGlobalHardStop(ledger);
  check(
    [null, "openai_realtime", "gemini_live"].includes(hardStop.source_provider),
    "invalid_stop_provider",
  );
  const trial = oai.trial_call;
  check(
    typeof trial?.completed === "boolean" &&
      typeof trial.verified === "boolean",
    "invalid_trial",
  );
  const opening = openingBalance(ledger.entries);
  const google = {
    cap: micros(g.cap_usd),
    vertex: micros(g.vertex_spent_usd),
    tts: micros(g.tts_spent_usd),
    maps: micros(g.maps_spent_usd),
    tts_chars: g.tts_chars_total,
    tts_requests: g.tts_request_count,
    maps_requests: g.maps_request_count,
    reserved: micros(g.unsettled_reserved_usd),
    calls: g.calls_dialed,
    stop_reason: stopReason(g, g.stop_reason),
  };
  google.spent = count(google.vertex + google.tts + google.maps);
  const openai = {
    cap: micros(oai.cap_usd),
    spent: micros(oai.spent_usd),
    reserved: micros(oai.unsettled_reserved_usd),
    calls: oai.calls_dialed,
    stop_reason: stopReason(oai, oai.stop_reason),
  };
  return {
    ledger,
    snapshot: {
      sha256: source.sha256,
      entry_count: ledger.entries.length,
      opening,
      openai,
      google,
      hard_stop: hardStop,
      historical_trial: {
        completed: trial.completed,
        verified: trial.verified,
      },
    },
  };
}

function id(value) {
  check(typeof value === "string" && value.trim(), "missing_event_id");
  return value;
}

// The meter persists the incremental charge before end_call. Ancillary commits
// during Gemini calls can therefore see part of the final Vertex charge.
function checkRunningTotal(pool, total, ancillary = 0) {
  const observed = micros(total) - ancillary;
  check(
    observed >= pool.observed &&
      observed >= pool.settled &&
      (pool.active.size > 0 || observed === pool.settled),
    "running_spend_mismatch",
  );
  pool.observed = observed;
}

function startPool(cap, opening = 0) {
  return {
    cap,
    peakAtReservation: 0,
    settled: opening,
    observed: opening,
    calls: 0,
    active: new Map(),
    reserved: 0,
  };
}

// Check each reservation while it is outstanding. A later release must not
// hide an overcommit. v1 does not journal every in-call adjustment, so do
// not assume any unrecorded release to make a reservation fit.
function reserve(pool, amount, ancillary = 0) {
  const projected = pool.observed + ancillary + pool.reserved + amount;
  check(
    amount > 0 && projected <= pool.cap,
    "invalid_reservation_or_cap_exceeded",
  );
  pool.peakAtReservation = Math.max(pool.peakAtReservation, projected);
  pool.reserved = count(pool.reserved + amount);
}

// IDs restart with each process, including between trial and full. Pair
// currently outstanding operations, never deduplicate by ID across stages.
function beginCall(pool, e, ancillary = 0) {
  const key = id(e.call_id);
  check(!pool.active.has(key), "duplicate_active_call");
  const reserved = micros(e.reserved_usd);
  reserve(pool, reserved, ancillary);
  pool.active.set(key, { reserved, upperBound: 0, ordinal: ++pool.calls });
}

function activeCall(pool, e) {
  const call = pool.active.get(id(e.call_id));
  check(call, "unmatched_call");
  return call;
}

function settleCall(pool, e, stopped) {
  const call = activeCall(pool, e);
  const charge = micros(e.charged_usd);
  check(charge >= call.upperBound, "missing_upper_bound_charge");
  if (e.usage_status === "not_applicable_no_provider_connection") {
    check(charge === 0, "disconnected_call_charge");
  } else if (e.usage_status !== "reported") {
    check(
      ["missing", "partial_missing", "interrupted_unreconciled"].includes(
        e.usage_status,
      ) &&
        e.stopped &&
        stopped,
      "unresolved_usage",
    );
  }
  pool.active.delete(e.call_id);
  pool.reserved -= call.reserved;
  pool.settled += charge;
  return call.ordinal;
}

function reserveService(pending, google, e, kind, ancillary) {
  const key = id(e.reservation_id);
  check(!pending.has(key), "duplicate_active_reservation");
  const amount = micros(e.amount_usd);
  if (kind === "tts") {
    check(
      amount === micros(computeGoogleTtsCostUsd(count(e.chars))),
      "tts_reservation_mismatch",
    );
  } else {
    const requests = count(e.request_count);
    // v1 records the request count but not the individual SKUs until commit.
    check(
      amount >= micros(computeGoogleMapsCostUsd(requests, "geocode")) &&
        amount <= micros(computeGoogleMapsCostUsd(requests, "default")),
      "maps_reservation_mismatch",
    );
  }
  pending.set(key, { kind, amount, requests: e.request_count });
  reserve(google, amount, ancillary);
}

function finishService(pending, google, delta, e) {
  const key = id(e.reservation_id);
  const res = pending.get(key);
  check(res, "unmatched_google_reservation");
  pending.delete(key);
  if (e.event === "google:retain_uncertain_reservation") {
    check(micros(e.retained_usd) === res.amount, "retained_amount_mismatch");
    return;
  }
  google.reserved -= res.amount;
  if (e.event === "google:release_reservation") {
    check(micros(e.released_usd) === res.amount, "released_amount_mismatch");
    return;
  }
  const cost = micros(e.cost_usd);
  check(
    e.event === `google:commit_${res.kind}` &&
      typeof e.stopped === "boolean" &&
      cost <= res.amount,
    "bad_google_commit",
  );
  if (res.kind === "maps") {
    check(count(e.request_count) <= res.requests, "maps_request_mismatch");
    delta.maps_requests += e.request_count;
  } else {
    delta.tts_requests++;
  }
  delta[res.kind] += cost;
  checkRunningTotal(google, e.total_spent_usd, delta.maps + delta.tts);
}

// Inspect one round in USD micros. This checks entries against the declared
// opening. Only writeCarryForwardAudit verifies the full chain of sources.
export function inspectLedgerSource(source) {
  const { ledger, snapshot } = readSnapshot(source);
  const { opening, hard_stop: stop } = snapshot;
  const openai = startPool(snapshot.openai.cap, opening?.openai);
  const google = startPool(snapshot.google.cap, opening?.google);
  const pending = new Map();
  const delta = { tts: 0, maps: 0, tts_requests: 0, maps_requests: 0 };
  let trialEnd;
  let verified = false;
  for (const [index, e] of ledger.entries.entries()) {
    try {
      switch (e?.event) {
        case "carry_forward_prior_spend":
          check(index === 0, "duplicate_or_misplaced_carry");
          break;
        case "openai:begin_call":
          beginCall(openai, e);
          break;
        case "gemini:begin_call":
          beginCall(google, e, delta.maps + delta.tts);
          break;
        case "openai:transcription_reserve": {
          const call = activeCall(openai, e);
          const amount = micros(e.reserved_usd);
          call.reserved += amount;
          reserve(openai, amount);
          break;
        }
        case "gemini:invalid_usage_report":
          // The diagnostic is already part of the end_call charge.
          check(
            e.charged_upper_bound_usd ===
              UNMETERED_RESPONSE_UPPER_BOUND_USD.gemini_live,
            "invalid_upper_bound_charge",
          );
          activeCall(google, e).upperBound += micros(e.charged_upper_bound_usd);
          check(stop.stopped, "missing_usage_hard_stop");
          break;
        case "openai:end_call":
        case "gemini:end_call":
          if (e.event === "openai:end_call") {
            if (settleCall(openai, e, stop.stopped) === 1) trialEnd = e;
            checkRunningTotal(openai, e.spent_usd_total);
          } else {
            settleCall(google, e, stop.stopped);
            checkRunningTotal(
              google,
              e.google_total_spent_usd,
              delta.maps + delta.tts,
            );
          }
          check(
            !isHardStopReason(stopReason(e, e.stop_reason)) || stop.stopped,
            "missing_call_hard_stop",
          );
          break;
        case "openai_trial_verified":
          check(
            trialEnd && trialEnd.usage_status === "reported",
            "missing_trial_call",
          );
          verified = true;
          break;
        case "google:reserve_maps":
        case "google:reserve_tts":
          reserveService(
            pending,
            google,
            e,
            e.event === "google:reserve_tts" ? "tts" : "maps",
            delta.maps + delta.tts,
          );
          break;
        case "google:commit_tts":
        case "google:commit_maps":
        case "google:release_reservation":
        case "google:retain_uncertain_reservation":
          finishService(pending, google, delta, e);
          if (e.stopped || e.event === "google:retain_uncertain_reservation") {
            check(stop.stopped, "missing_google_hard_stop");
          }
          break;
        case "openai:budget_stop":
        case "openai:transcription_budget_stop":
        case "gemini:budget_stop":
        case "google:budget_stop":
          check(stop.stopped, "missing_budget_hard_stop");
          break;
        default:
          throw new Error("unsupported_ledger_event");
      }
    } catch (error) {
      throw new Error(`entry[${index}]:${error.message}`);
    }
  }

  const trial = ledger.openai_realtime.trial_call;
  check(
    trial.verified === verified && (!verified || trial.completed),
    "trial_verification_mismatch",
  );
  if (trial.completed) {
    check(
      trialEnd?.usage_status === "reported" &&
        trial.call_id === trialEnd.call_id &&
        trial.spent_usd === trialEnd.charged_usd,
      "trial_settlement_mismatch",
    );
  }

  check(
    openai.settled === snapshot.openai.spent &&
      google.settled + delta.maps + delta.tts === snapshot.google.spent,
    "settled_spend_mismatch",
  );
  for (const [pool, saved] of [
    [openai, snapshot.openai],
    [google, snapshot.google],
  ]) {
    check(pool.calls === saved.calls, "call_count_mismatch");
    check(pool.observed === pool.settled, "unsettled_incremental_spend");
    check(pool.reserved === saved.reserved, "unsettled_reservation_mismatch");
    saved.peak_at_reservation = pool.peakAtReservation;
  }
  delta.vertex = google.settled - (opening?.google ?? 0);
  return { ...snapshot, google_delta: delta };
}

// Legacy OpenAI openings can include an additional conservative charge.
// The round's closing balance already includes it. Report the difference
// without adding it again or allowing a decrease in either pool.
function checkLink(previous, round) {
  const { opening } = round;
  let openaiDifference = 0;
  if (previous) {
    check(opening?.sha256 === previous.sha256, "prior_ledger_sha256_mismatch");
    openaiDifference = opening.openai - previous.openai.spent;
    check(
      openaiDifference >= 0 && opening.google === previous.google.spent,
      "prior_spend_mismatch",
    );
    check(
      round.openai.cap <= previous.openai.cap &&
        round.google.cap <= previous.google.cap,
      "cap_increase",
    );
  } else {
    check(!opening, "prior_ledger_required");
  }
  for (const [name, amount] of Object.entries(round.google_delta)) {
    check(
      (previous?.google[name] ?? 0) + amount === round.google[name],
      "google_breakdown_mismatch",
    );
  }
  return openaiDifference;
}

function poolTotals(rounds, name, blockers) {
  // Calls and unpaid reservations are round-local in the legacy carry format.
  // A later zero cannot release an earlier reservation or reset a call count.
  const { cap, spent } = rounds.at(-1)[name];
  let reserved = 0;
  let calls = 0;
  for (const round of rounds) {
    const peak = round[name].peak_at_reservation;
    check(
      !peak || reserved + peak <= round[name].cap,
      "prior_hold_exceeds_cap",
    );
    calls += round[name].calls;
    reserved += round[name].reserved;
    if (round[name].stop_reason) blockers.add(round[name].stop_reason);
  }
  const committed = count(spent + reserved);
  if (reserved) blockers.add(`${name}_unsettled_reservation`);
  if (committed >= cap) blockers.add(`${name}_cap_reached`);
  return {
    cap,
    spent,
    reserved,
    committed,
    remaining: Math.max(0, cap - committed),
    calls: count(calls),
  };
}

/**
 * Oldest first. Every source needs an independently pinned file SHA-256.
 * The report has no executable ledger sections and accepts no new approvals.
 * CLI example (repeat --source for each linked round)
 * node tools/voice-comparison-ledger/carry-forward.mjs \
 *   --source=<sha256>:<ledger-path> --output=<new-audit-path>
 */
export function writeCarryForwardAudit({ sources, output }) {
  check(typeof output === "string" && output.trim(), "missing_output");
  check(Array.isArray(sources) && sources.length, "missing_sources");
  const seen = new Set();
  const rounds = [];
  const openingAdjustments = [];
  const blockers = new Set([
    "fresh_approval_required",
    "new_trial_verification_required",
  ]);
  for (const source of sources) {
    check(!seen.has(source.sha256), "duplicate_source");
    seen.add(source.sha256);
    const round = inspectLedgerSource(source);
    const difference = checkLink(rounds.at(-1), round);
    rounds.push(round);
    if (difference > 0) {
      openingAdjustments.push({
        round: rounds.length,
        pool: "openai",
        difference,
      });
      blockers.add("openai_opening_exceeds_prior_spend");
    }
    if (round.hard_stop.stopped) blockers.add(round.hard_stop.reason);
  }
  const openai = poolTotals(rounds, "openai", blockers);
  const google = poolTotals(rounds, "google", blockers);
  const { vertex, tts, maps } = rounds.at(-1).google;
  const report = {
    schema_version: "voice-comparison-carry-forward-audit/v1",
    monetary_unit: "USD_micros",
    paid_execution_blocked: true,
    approval_inherited: false,
    blocked_reasons: [...blockers],
    opening_adjustments: openingAdjustments,
    global_hard_stop: (
      rounds.find((round) => round.hard_stop.stopped) ?? rounds[0]
    ).hard_stop,
    pools: { openai, google: { ...google, vertex, tts, maps } },
    rounds,
  };
  // Refuse a changed source during a multi-file audit. Never take a ledger
  // lock or overwrite any existing file, including symlinks to a receipt.
  for (const source of sources) {
    check(
      digest(readFileSync(source.path)) === source.sha256,
      "source_changed",
    );
  }
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return report;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const { values } = parseArgs({
      options: {
        source: { type: "string", multiple: true },
        output: { type: "string", multiple: true },
      },
    });
    check(values.output?.length === 1, "one_output_required");
    const sources = values.source?.map((arg) => {
      check(arg[64] === ":", "expected_sha256_and_path");
      return { sha256: arg.slice(0, 64), path: arg.slice(65) };
    });
    writeCarryForwardAudit({ sources, output: values.output[0] });
  } catch (error) {
    // No paths, parser excerpts, or raw ledger fields in diagnostics.
    const code = error.code ?? error.message;
    process.stderr.write(
      (/^(entry\[\d+\]:)?[a-zA-Z_0-9]+$/.test(code) ? code : "audit_failed") +
        "\n",
    );
    process.exitCode = 1;
  }
}
