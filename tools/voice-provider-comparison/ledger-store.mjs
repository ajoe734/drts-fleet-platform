import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  CostMeter,
  DEFAULT_PROVIDER_BUDGET_CAPS_USD,
  GoogleSharedBudgetLedger,
} from "./pricing-and-budget.mjs";
import { assertSafeComparisonReport } from "./privacy-sanitizer.mjs";

export const LEDGER_SCHEMA_VERSION = "1.0.0";
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function ceilUsdMicros(amount) {
  return Math.ceil(Math.round(amount * 1_000_000_000) / 1_000) / 1_000_000;
}

function isNonNegativeFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

/**
 * Acquires a synchronous cross-process exclusive file lock (`${ledgerPath}.lock`)
 * using O_CREAT | O_EXCL (`"wx"`). Safely reaps stale locks whose holder PID
 * is confirmed dead and >5s old. Fails closed on lock timeout.
 */
export function withLedgerLock(
  ledgerPath,
  fn,
  { timeoutMs = 10_000, retryMs = 10, staleMs = 5_000 } = {},
) {
  if (typeof ledgerPath !== "string" || !ledgerPath.trim()) {
    throw new Error("invalid_ledger_path");
  }
  const resolved = path.resolve(ledgerPath);
  const lockPath = `${resolved}.lock`;
  mkdirSync(path.dirname(resolved), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    let fd = null;
    try {
      fd = openSync(lockPath, "wx");
      writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, ts: Date.now() }) + "\n",
        "utf8",
      );
      closeSync(fd);
      fd = null;
      acquired = true;
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (!err || err.code !== "EEXIST") {
        throw err;
      }
      try {
        const meta = JSON.parse(readFileSync(lockPath, "utf8"));
        const ageMs = Date.now() - (Number(meta?.ts) || 0);
        if (ageMs > staleMs && !isProcessAlive(Number(meta?.pid))) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared or is being initialized; retry cleanly.
      }
      if (Date.now() >= deadline) {
        throw new Error(`ledger_lock_timeout:${resolved}`);
      }
      sleepSync(retryMs);
    }
  }

  try {
    return fn(resolved);
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore if already removed
    }
  }
}

export function createEmptyLedgerState({
  openaiCapUsd = DEFAULT_PROVIDER_BUDGET_CAPS_USD.openai_realtime,
  googleCapUsd = DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live,
} = {}) {
  if (
    !isPositiveFinite(openaiCapUsd) ||
    openaiCapUsd > DEFAULT_PROVIDER_BUDGET_CAPS_USD.openai_realtime
  ) {
    throw new Error("invalid_openai_ledger_cap_usd");
  }
  if (
    !isPositiveFinite(googleCapUsd) ||
    googleCapUsd > DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live
  ) {
    throw new Error("invalid_google_ledger_cap_usd");
  }
  return {
    schema_version: LEDGER_SCHEMA_VERSION,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    openai_realtime: {
      cap_usd: openaiCapUsd,
      spent_usd: 0,
      unsettled_reserved_usd: 0,
      calls_dialed: 0,
      secret_versions_used: [],
      stopped: false,
      stop_reason: null,
      trial_call: {
        completed: false,
        completed_at: null,
        call_id: null,
        secret_version: null,
        spent_usd: null,
        verified: false,
        verified_at: null,
        verified_by: null,
        verification_note: null,
      },
    },
    google_shared: {
      cap_usd: googleCapUsd,
      vertex_spent_usd: 0,
      tts_spent_usd: 0,
      maps_spent_usd: 0,
      unsettled_reserved_usd: 0,
      calls_dialed: 0,
      tts_chars_total: 0,
      tts_request_count: 0,
      maps_request_count: 0,
      maps_by_sku: {},
      stopped: false,
      stop_reason: null,
    },
    entries: [],
  };
}

export function validateLedgerState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new Error("ledger_invalid_object");
  }
  if (state.schema_version !== LEDGER_SCHEMA_VERSION) {
    throw new Error(
      `ledger_unsupported_schema:${String(state.schema_version)}`,
    );
  }
  const oai = state.openai_realtime;
  const g = state.google_shared;
  if (!oai || typeof oai !== "object" || !g || typeof g !== "object") {
    throw new Error("ledger_missing_provider_sections");
  }
  if (
    !isPositiveFinite(oai.cap_usd) ||
    oai.cap_usd > DEFAULT_PROVIDER_BUDGET_CAPS_USD.openai_realtime ||
    !isNonNegativeFinite(oai.spent_usd) ||
    !isNonNegativeFinite(oai.unsettled_reserved_usd) ||
    !isNonNegativeInt(oai.calls_dialed) ||
    !Array.isArray(oai.secret_versions_used)
  ) {
    throw new Error("ledger_invalid_openai_section");
  }
  if (
    !isPositiveFinite(g.cap_usd) ||
    g.cap_usd > DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live ||
    !isNonNegativeFinite(g.vertex_spent_usd) ||
    !isNonNegativeFinite(g.tts_spent_usd) ||
    !isNonNegativeFinite(g.maps_spent_usd) ||
    !isNonNegativeFinite(g.unsettled_reserved_usd) ||
    !isNonNegativeInt(g.calls_dialed)
  ) {
    throw new Error("ledger_invalid_google_section");
  }
  if (!Array.isArray(state.entries)) {
    throw new Error("ledger_invalid_entries");
  }
  return state;
}

export function saveLedgerFile(ledgerPath, state) {
  if (typeof ledgerPath !== "string" || !ledgerPath.trim()) {
    throw new Error("invalid_ledger_path");
  }
  const resolved = path.resolve(ledgerPath);
  const next = {
    ...state,
    updated_at: new Date().toISOString(),
  };
  validateLedgerState(next);
  assertSafeComparisonReport(next);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  renameSync(tmpPath, resolved);
  return next;
}

export function initLedgerFile(
  ledgerPath,
  {
    openaiCapUsd = DEFAULT_PROVIDER_BUDGET_CAPS_USD.openai_realtime,
    googleCapUsd = DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live,
    overwrite = false,
  } = {},
) {
  if (typeof ledgerPath !== "string" || !ledgerPath.trim()) {
    throw new Error("invalid_ledger_path");
  }
  const resolved = path.resolve(ledgerPath);
  return withLedgerLock(resolved, () => {
    if (!overwrite && existsSync(resolved)) {
      throw new Error(`ledger_already_exists:${resolved}`);
    }
    const state = createEmptyLedgerState({ openaiCapUsd, googleCapUsd });
    if (overwrite) {
      return saveLedgerFile(resolved, state);
    }
    writeFileSync(resolved, JSON.stringify(state, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx",
    });
    return state;
  });
}

export function loadLedgerFile(ledgerPath) {
  if (typeof ledgerPath !== "string" || !ledgerPath.trim()) {
    throw new Error("ledger_unreadable_or_missing:empty_path");
  }
  const resolved = path.resolve(ledgerPath);
  if (!existsSync(resolved)) {
    throw new Error(`ledger_unreadable_or_missing:${resolved}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolved, "utf8"));
  } catch (err) {
    throw new Error(
      `ledger_unreadable_or_missing:${err instanceof Error ? err.message : "parse_error"}`,
    );
  }
  return validateLedgerState(parsed);
}

export function recordOpenAiTrialVerification(
  ledgerPath,
  { verifiedBy, note = "" } = {},
) {
  if (typeof verifiedBy !== "string" || !verifiedBy.trim()) {
    throw new Error("invalid_trial_verifier");
  }
  return withLedgerLock(ledgerPath, (resolved) => {
    const state = loadLedgerFile(resolved);
    if (!state.openai_realtime.trial_call?.completed) {
      throw new Error("openai_trial_call_not_completed");
    }
    state.openai_realtime.trial_call = {
      ...state.openai_realtime.trial_call,
      verified: true,
      verified_at: new Date().toISOString(),
      verified_by: verifiedBy.trim(),
      verification_note: String(note ?? "").slice(0, 200),
    };
    state.entries.push({
      ts: new Date().toISOString(),
      event: "openai_trial_verified",
      verified_by: verifiedBy.trim(),
    });
    return saveLedgerFile(resolved, state);
  });
}

/**
 * Creates a handle bound to a persistent ledger file. Never caches mutable
 * snapshots or section references across calls: every read re-reads disk and
 * every reservation/settlement/stop runs atomically under `withLedgerLock`.
 */
export function createPersistentLedgerHandle(ledgerPath) {
  const resolved = path.resolve(ledgerPath);
  // Fail closed immediately if the ledger file is missing or corrupt.
  loadLedgerFile(resolved);

  const googlePersistentAdapter = {
    readGoogleState() {
      return loadLedgerFile(resolved).google_shared;
    },
    mutateGoogleState(mutatorFn) {
      return withLedgerLock(resolved, () => {
        const fresh = loadLedgerFile(resolved);
        const result = mutatorFn(fresh.google_shared, fresh);
        saveLedgerFile(resolved, fresh);
        return { result, googleState: fresh.google_shared };
      });
    },
  };

  const meterPersistentAdapter = {
    syncState() {
      const fresh = loadLedgerFile(resolved);
      return {
        openai_realtime: fresh.openai_realtime,
        google_shared: fresh.google_shared,
      };
    },
    acquireCallReservation({
      provider,
      callId,
      reservedUsd,
      effectiveCapUsd,
      maxCalls,
      secretVersion,
    }) {
      return withLedgerLock(resolved, () => {
        const fresh = loadLedgerFile(resolved);
        const g = fresh.google_shared;
        if (g.stopped) {
          return {
            ok: false,
            reason: g.stop_reason ?? "google_ledger_previously_stopped",
            state: fresh,
          };
        }

        if (provider === "openai_realtime") {
          const oai = fresh.openai_realtime;
          const cap = Math.min(effectiveCapUsd, oai.cap_usd);
          if (oai.stopped) {
            return {
              ok: false,
              reason: oai.stop_reason ?? "openai_ledger_previously_stopped",
              state: fresh,
            };
          }
          if (maxCalls !== null && oai.calls_dialed >= maxCalls) {
            // Do NOT permanently persist stopped=true for call-count limit so a
            // later approved stage (e.g. full after 1-call trial) may proceed.
            return {
              ok: false,
              reason: "approved_call_limit_reached",
              state: fresh,
            };
          }
          const committed = ceilUsdMicros(
            oai.spent_usd + oai.unsettled_reserved_usd,
          );
          if (
            committed >= cap ||
            ceilUsdMicros(committed + reservedUsd) > cap
          ) {
            if (
              committed >= oai.cap_usd ||
              ceilUsdMicros(committed + reservedUsd) > oai.cap_usd
            ) {
              oai.stopped = true;
              oai.stop_reason =
                oai.stop_reason ?? "budget_exhausted_before_call";
              fresh.entries.push({
                ts: new Date().toISOString(),
                event: "openai:budget_stop",
                call_id: callId,
                reason: oai.stop_reason,
              });
              saveLedgerFile(resolved, fresh);
            }
            return {
              ok: false,
              reason: "budget_exhausted_before_call",
              state: fresh,
            };
          }
          oai.calls_dialed += 1;
          oai.unsettled_reserved_usd = ceilUsdMicros(
            oai.unsettled_reserved_usd + reservedUsd,
          );
          if (
            secretVersion &&
            !oai.secret_versions_used.includes(secretVersion)
          ) {
            oai.secret_versions_used.push(secretVersion);
          }
          fresh.entries.push({
            ts: new Date().toISOString(),
            event: "openai:begin_call",
            call_id: callId,
            secret_version: secretVersion,
            reserved_usd: reservedUsd,
          });
          saveLedgerFile(resolved, fresh);
          return { ok: true, reason: null, state: fresh };
        }

        if (provider === "gemini_live") {
          const cap = Math.min(effectiveCapUsd, g.cap_usd);
          if (maxCalls !== null && g.calls_dialed >= maxCalls) {
            return {
              ok: false,
              reason: "approved_call_limit_reached",
              state: fresh,
            };
          }
          const committed = ceilUsdMicros(
            g.vertex_spent_usd +
              g.tts_spent_usd +
              g.maps_spent_usd +
              g.unsettled_reserved_usd,
          );
          if (
            committed >= cap ||
            ceilUsdMicros(committed + reservedUsd) > cap
          ) {
            if (
              committed >= g.cap_usd ||
              ceilUsdMicros(committed + reservedUsd) > g.cap_usd
            ) {
              g.stopped = true;
              g.stop_reason = g.stop_reason ?? "budget_exhausted_before_call";
              fresh.entries.push({
                ts: new Date().toISOString(),
                event: "gemini:budget_stop",
                call_id: callId,
                reason: g.stop_reason,
              });
              saveLedgerFile(resolved, fresh);
            }
            return {
              ok: false,
              reason: "budget_exhausted_before_call",
              state: fresh,
            };
          }
          g.calls_dialed += 1;
          g.unsettled_reserved_usd = ceilUsdMicros(
            g.unsettled_reserved_usd + reservedUsd,
          );
          fresh.entries.push({
            ts: new Date().toISOString(),
            event: "gemini:begin_call",
            call_id: callId,
            reserved_usd: reservedUsd,
          });
          saveLedgerFile(resolved, fresh);
          return { ok: true, reason: null, state: fresh };
        }

        throw new Error(`unsupported_provider:${String(provider)}`);
      });
    },
    recordVertexIncrementalSpend({ deltaUsd, reservationReleaseUsd = 0 }) {
      return withLedgerLock(resolved, () => {
        const fresh = loadLedgerFile(resolved);
        const g = fresh.google_shared;
        if (isPositiveFinite(deltaUsd)) {
          g.vertex_spent_usd = ceilUsdMicros(g.vertex_spent_usd + deltaUsd);
        }
        if (isPositiveFinite(reservationReleaseUsd)) {
          g.unsettled_reserved_usd = Math.max(
            0,
            ceilUsdMicros(g.unsettled_reserved_usd - reservationReleaseUsd),
          );
        }
        const totalSpent = ceilUsdMicros(
          g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd,
        );
        if (totalSpent >= g.cap_usd && !g.stopped) {
          g.stopped = true;
          g.stop_reason = "budget_cap_exceeded_mid_call";
        }
        saveLedgerFile(resolved, fresh);
        return fresh;
      });
    },
    persistStop({ provider, reason }) {
      return withLedgerLock(resolved, () => {
        const fresh = loadLedgerFile(resolved);
        if (provider === "openai_realtime") {
          fresh.openai_realtime.stopped = true;
          fresh.openai_realtime.stop_reason =
            fresh.openai_realtime.stop_reason ?? reason;
        } else if (provider === "gemini_live") {
          fresh.google_shared.stopped = true;
          fresh.google_shared.stop_reason =
            fresh.google_shared.stop_reason ?? reason;
        }
        saveLedgerFile(resolved, fresh);
        return fresh;
      });
    },
    settleCall({
      provider,
      callId,
      reservedUsd,
      remainingReservedOnDisk = reservedUsd,
      chargedUsd,
      deltaSpendNotYetPersisted = 0,
      usageStatus,
      stopped,
      stopReason,
      secretVersion,
    }) {
      return withLedgerLock(resolved, () => {
        const fresh = loadLedgerFile(resolved);
        if (provider === "openai_realtime") {
          const oai = fresh.openai_realtime;
          oai.unsettled_reserved_usd = Math.max(
            0,
            ceilUsdMicros(oai.unsettled_reserved_usd - reservedUsd),
          );
          oai.spent_usd = ceilUsdMicros(oai.spent_usd + chargedUsd);
          if (stopped) {
            oai.stopped = true;
            oai.stop_reason = oai.stop_reason ?? stopReason;
          }
          if (
            !oai.trial_call.completed &&
            oai.calls_dialed === 1 &&
            usageStatus === "reported"
          ) {
            oai.trial_call = {
              ...oai.trial_call,
              completed: true,
              completed_at: new Date().toISOString(),
              call_id: callId,
              secret_version: secretVersion,
              spent_usd: chargedUsd,
            };
          }
          fresh.entries.push({
            ts: new Date().toISOString(),
            event: "openai:end_call",
            call_id: callId,
            secret_version: secretVersion,
            charged_usd: chargedUsd,
            usage_status: usageStatus,
            spent_usd_total: oai.spent_usd,
            stopped: oai.stopped,
            stop_reason: oai.stop_reason,
          });
          saveLedgerFile(resolved, fresh);
          return { state: fresh };
        }

        if (provider === "gemini_live") {
          const g = fresh.google_shared;
          g.unsettled_reserved_usd = Math.max(
            0,
            ceilUsdMicros(g.unsettled_reserved_usd - remainingReservedOnDisk),
          );
          if (isPositiveFinite(deltaSpendNotYetPersisted)) {
            g.vertex_spent_usd = ceilUsdMicros(
              g.vertex_spent_usd + deltaSpendNotYetPersisted,
            );
          }
          const totalSpent = ceilUsdMicros(
            g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd,
          );
          if (totalSpent >= g.cap_usd && !g.stopped) {
            g.stopped = true;
            g.stop_reason = "google_budget_exhausted_after_call";
          }
          if (stopped || g.stopped) {
            g.stopped = true;
            g.stop_reason = g.stop_reason ?? stopReason;
          }
          fresh.entries.push({
            ts: new Date().toISOString(),
            event: "gemini:end_call",
            call_id: callId,
            charged_usd: chargedUsd,
            usage_status: usageStatus,
            google_total_spent_usd: totalSpent,
            stopped: g.stopped,
            stop_reason: g.stop_reason,
          });
          saveLedgerFile(resolved, fresh);
          return { state: fresh };
        }

        throw new Error(`unsupported_provider:${String(provider)}`);
      });
    },
  };

  return {
    ledgerPath: resolved,
    getState() {
      return loadLedgerFile(resolved);
    },
    isOpenAiTrialVerified() {
      const fresh = loadLedgerFile(resolved);
      return Boolean(
        fresh.openai_realtime.trial_call?.completed &&
        fresh.openai_realtime.trial_call?.verified,
      );
    },
    createGoogleSharedLedger({ capUsd = null } = {}) {
      const fresh = loadLedgerFile(resolved);
      const g = fresh.google_shared;
      if (
        capUsd !== null &&
        (!isPositiveFinite(capUsd) ||
          capUsd > DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live)
      ) {
        throw new Error("invalid_google_ledger_cap_usd");
      }
      const effectiveCapUsd =
        capUsd !== null ? Math.min(g.cap_usd, capUsd) : g.cap_usd;
      const ledger = new GoogleSharedBudgetLedger({
        capUsd: effectiveCapUsd,
        priorVertexSpentUsd: g.vertex_spent_usd,
        priorTtsSpentUsd: g.tts_spent_usd,
        priorMapsSpentUsd: g.maps_spent_usd,
        priorUnsettledReservedUsd: g.unsettled_reserved_usd,
        priorTtsCharsTotal: g.tts_chars_total,
        priorTtsRequestCount: g.tts_request_count,
        priorMapsRequestCount: g.maps_request_count,
        persistentAdapter: googlePersistentAdapter,
      });
      if (g.stopped) {
        ledger.stopped = true;
        ledger.stopReason = g.stop_reason ?? "google_ledger_previously_stopped";
      }
      return ledger;
    },
    createProviderCostMeter({
      provider,
      modelId,
      capUsd = null,
      maxCallDurationMs,
      maxResponsesPerCall,
      maxCalls = null,
      openaiSecretVersion = null,
      googleLedger = null,
      requireKnownModelPricing = true,
      nextCallUpperBoundUsd,
      midCallHeadroomUsd,
    }) {
      if (provider !== "openai_realtime" && provider !== "gemini_live") {
        throw new Error(`unsupported_provider:${String(provider)}`);
      }
      if (
        capUsd !== null &&
        (!isPositiveFinite(capUsd) ||
          capUsd > DEFAULT_PROVIDER_BUDGET_CAPS_USD[provider])
      ) {
        throw new Error(`invalid_${provider}_cap_usd`);
      }

      const fresh = loadLedgerFile(resolved);
      const secretVersion =
        provider === "openai_realtime" &&
        openaiSecretVersion !== null &&
        openaiSecretVersion !== undefined
          ? String(openaiSecretVersion).trim()
          : null;
      if (secretVersion && !/^[1-9]\d*$/.test(secretVersion)) {
        throw new Error("invalid_openai_secret_version");
      }

      const sharedGoogle =
        googleLedger ??
        this.createGoogleSharedLedger({
          capUsd: provider === "gemini_live" && capUsd !== null ? capUsd : null,
        });

      const section =
        provider === "openai_realtime"
          ? fresh.openai_realtime
          : fresh.google_shared;
      const effectiveCapUsd =
        capUsd !== null ? Math.min(section.cap_usd, capUsd) : section.cap_usd;
      if (provider === "gemini_live") {
        sharedGoogle.applyCapCeiling(effectiveCapUsd);
      }

      const priorSpentUsd =
        provider === "openai_realtime"
          ? section.spent_usd
          : ceilUsdMicros(
              section.vertex_spent_usd +
                section.tts_spent_usd +
                section.maps_spent_usd,
            );

      const meter = new CostMeter({
        provider,
        modelId,
        capUsd: effectiveCapUsd,
        maxCallDurationMs,
        maxResponsesPerCall,
        maxCalls,
        nextCallUpperBoundUsd,
        midCallHeadroomUsd,
        priorSpentUsd,
        priorUnsettledReservedUsd: section.unsettled_reserved_usd,
        priorCallsDialed: section.calls_dialed,
        requireKnownModelPricing,
        googleLedger: sharedGoogle,
        secretVersion,
        persistentAdapter: meterPersistentAdapter,
      });
      if (section.stopped) {
        meter.stopped = true;
        meter.stopReason =
          section.stop_reason ??
          (provider === "openai_realtime"
            ? "openai_ledger_previously_stopped"
            : "google_ledger_previously_stopped");
      } else if (fresh.google_shared.stopped) {
        meter.stopped = true;
        meter.stopReason =
          fresh.google_shared.stop_reason ?? "google_ledger_previously_stopped";
      }
      return meter;
    },
  };
}
