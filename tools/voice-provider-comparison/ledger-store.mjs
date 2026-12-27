import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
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

function ceilUsdMicros(amount) {
  return Math.ceil(amount * 1_000_000) / 1_000_000;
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
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.tmp`;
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
  if (!overwrite && existsSync(resolved)) {
    throw new Error(`ledger_already_exists:${resolved}`);
  }
  const state = createEmptyLedgerState({ openaiCapUsd, googleCapUsd });
  mkdirSync(path.dirname(resolved), { recursive: true });
  if (overwrite) {
    return saveLedgerFile(resolved, state);
  }
  writeFileSync(resolved, JSON.stringify(state, null, 2) + "\n", {
    encoding: "utf8",
    flag: "wx",
  });
  return state;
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
  const state = loadLedgerFile(ledgerPath);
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
  return saveLedgerFile(ledgerPath, state);
}

export function createPersistentLedgerHandle(ledgerPath) {
  const resolved = path.resolve(ledgerPath);
  let state = loadLedgerFile(resolved);

  const persist = () => {
    state = saveLedgerFile(resolved, state);
  };

  return {
    ledgerPath: resolved,
    getState() {
      return JSON.parse(JSON.stringify(state));
    },
    isOpenAiTrialVerified() {
      return Boolean(
        state.openai_realtime.trial_call?.completed &&
        state.openai_realtime.trial_call?.verified,
      );
    },
    createGoogleSharedLedger() {
      const g = state.google_shared;
      const ledger = new GoogleSharedBudgetLedger({
        capUsd: g.cap_usd,
        priorVertexSpentUsd: g.vertex_spent_usd,
        priorTtsSpentUsd: g.tts_spent_usd,
        priorMapsSpentUsd: g.maps_spent_usd,
        priorUnsettledReservedUsd: g.unsettled_reserved_usd,
        priorTtsCharsTotal: g.tts_chars_total,
        priorTtsRequestCount: g.tts_request_count,
        priorMapsRequestCount: g.maps_request_count,
        onMutation: ({ event, summary }) => {
          state.google_shared = {
            ...state.google_shared,
            vertex_spent_usd: summary.vertex_spent_usd,
            tts_spent_usd: summary.tts_spent_usd,
            maps_spent_usd: summary.maps_spent_usd,
            unsettled_reserved_usd: ceilUsdMicros(
              summary.unsettled_reserved_usd + summary.active_reserved_usd,
            ),
            tts_chars_total: summary.tts_chars_total,
            tts_request_count: summary.tts_request_count,
            maps_request_count: summary.maps_request_count,
            stopped: summary.stopped,
            stop_reason: summary.stop_reason,
          };
          if (event !== "reserve_vertex") {
            state.entries.push({
              ts: new Date().toISOString(),
              event: `google:${event}`,
              total_spent_usd: summary.total_spent_usd,
              stopped: summary.stopped,
            });
          }
          persist();
        },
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
      maxCallDurationMs,
      maxResponsesPerCall,
      maxCalls = null,
      openaiSecretVersion = null,
      googleLedger = null,
      requireKnownModelPricing = true,
      nextCallUpperBoundUsd,
      midCallHeadroomUsd,
    }) {
      if (provider === "openai_realtime") {
        const section = state.openai_realtime;
        const secretVersion =
          openaiSecretVersion !== null && openaiSecretVersion !== undefined
            ? String(openaiSecretVersion).trim()
            : null;
        if (secretVersion && !/^[1-9]\d*$/.test(secretVersion)) {
          throw new Error("invalid_openai_secret_version");
        }
        const meter = new CostMeter({
          provider,
          modelId,
          capUsd: section.cap_usd,
          maxCallDurationMs,
          maxResponsesPerCall,
          maxCalls,
          nextCallUpperBoundUsd,
          midCallHeadroomUsd,
          priorSpentUsd: section.spent_usd,
          priorUnsettledReservedUsd: section.unsettled_reserved_usd,
          priorCallsDialed: section.calls_dialed,
          requireKnownModelPricing,
          googleLedger,
          onLedgerMutation: (evt) => {
            if (evt.event === "begin_call") {
              section.calls_dialed += 1;
              section.unsettled_reserved_usd = ceilUsdMicros(
                section.unsettled_reserved_usd + evt.reservedUsd,
              );
              if (
                secretVersion &&
                !section.secret_versions_used.includes(secretVersion)
              ) {
                section.secret_versions_used.push(secretVersion);
              }
              state.entries.push({
                ts: new Date().toISOString(),
                event: "openai:begin_call",
                call_id: evt.callId,
                secret_version: secretVersion,
                reserved_usd: evt.reservedUsd,
              });
              persist();
            } else if (evt.event === "end_call") {
              section.unsettled_reserved_usd = Math.max(
                0,
                ceilUsdMicros(section.unsettled_reserved_usd - evt.reservedUsd),
              );
              section.spent_usd = ceilUsdMicros(
                section.spent_usd + evt.chargedUsd,
              );
              if (evt.stopped) {
                section.stopped = true;
                section.stop_reason = evt.stopReason;
              }
              if (
                !section.trial_call.completed &&
                section.calls_dialed === 1 &&
                evt.usageStatus === "reported"
              ) {
                section.trial_call = {
                  ...section.trial_call,
                  completed: true,
                  completed_at: new Date().toISOString(),
                  call_id: evt.callId,
                  secret_version: secretVersion,
                  spent_usd: evt.chargedUsd,
                };
              }
              state.entries.push({
                ts: new Date().toISOString(),
                event: "openai:end_call",
                call_id: evt.callId,
                secret_version: secretVersion,
                charged_usd: evt.chargedUsd,
                usage_status: evt.usageStatus,
                spent_usd_total: section.spent_usd,
                stopped: section.stopped,
                stop_reason: section.stop_reason,
              });
              persist();
            }
          },
        });
        if (section.stopped) {
          meter.stopped = true;
          meter.stopReason =
            section.stop_reason ?? "openai_ledger_previously_stopped";
        }
        return meter;
      }

      if (provider === "gemini_live") {
        const section = state.google_shared;
        const sharedGoogle = googleLedger ?? this.createGoogleSharedLedger();
        const meter = new CostMeter({
          provider,
          modelId,
          capUsd: section.cap_usd,
          maxCallDurationMs,
          maxResponsesPerCall,
          maxCalls,
          nextCallUpperBoundUsd,
          midCallHeadroomUsd,
          priorSpentUsd: ceilUsdMicros(
            section.vertex_spent_usd +
              section.tts_spent_usd +
              section.maps_spent_usd,
          ),
          priorUnsettledReservedUsd: section.unsettled_reserved_usd,
          priorCallsDialed: section.calls_dialed,
          requireKnownModelPricing,
          googleLedger: sharedGoogle,
          onLedgerMutation: (evt) => {
            if (evt.event === "begin_call") {
              section.calls_dialed += 1;
              state.entries.push({
                ts: new Date().toISOString(),
                event: "gemini:begin_call",
                call_id: evt.callId,
                reserved_usd: evt.reservedUsd,
              });
              persist();
            } else if (evt.event === "end_call") {
              const gSum = sharedGoogle.getSummary();
              section.vertex_spent_usd = gSum.vertex_spent_usd;
              section.tts_spent_usd = gSum.tts_spent_usd;
              section.maps_spent_usd = gSum.maps_spent_usd;
              section.unsettled_reserved_usd = ceilUsdMicros(
                gSum.unsettled_reserved_usd + gSum.active_reserved_usd,
              );
              section.stopped = evt.stopped || gSum.stopped;
              section.stop_reason = evt.stopReason ?? gSum.stop_reason;
              state.entries.push({
                ts: new Date().toISOString(),
                event: "gemini:end_call",
                call_id: evt.callId,
                charged_usd: evt.chargedUsd,
                usage_status: evt.usageStatus,
                google_total_spent_usd: gSum.total_spent_usd,
                stopped: section.stopped,
                stop_reason: section.stop_reason,
              });
              persist();
            }
          },
        });
        if (section.stopped) {
          meter.stopped = true;
          meter.stopReason =
            section.stop_reason ?? "google_ledger_previously_stopped";
        }
        return meter;
      }

      throw new Error(`unsupported_provider:${String(provider)}`);
    },
  };
}
