#!/usr/bin/env node
// Read-only audit of the comparison ledger. No provider, consent or key inputs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  isHardStopReason,
  resolveGlobalHardStop,
  validateLedgerState,
} from "../voice-provider-comparison/ledger-store.mjs";
import {
  computeGoogleMapsCostUsd,
  computeGoogleTtsCostUsd,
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
  check(
    typeof reason === "string" && /^[a-z][a-z0-9_]{0,99}$/.test(reason),
    "invalid_stop_reason",
  );
  return reason;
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
