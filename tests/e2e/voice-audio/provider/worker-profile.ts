/**
 * VOICE-E2E-LIVE-PROVIDER-001-DEV-2: compares the SIP precheck plan's
 * approved `provider`/`model`/`region`/`protocol` fields (`./preflight.mjs`
 * `scopeShape`) against what the real worker's own production resolvers
 * would currently compute from an explicitly supplied, synthetic
 * `NodeJS.ProcessEnv` -- never `process.env`, never a secret, never a live
 * session.
 *
 * `./preflight.mjs` only compares the *proposed* plan to an independently
 * pinned *approved* plan; neither side of that comparison ever calls the
 * worker's own config resolution, so an approved plan whose `provider`/
 * `model`/`region`/`protocol` no longer match what `apps/voice-media-worker/
 * src/server.ts` would actually resolve at `main()` time (env drift between
 * approval and dispatch) passes `preflightProvider` cleanly. This module
 * closes exactly that gap by reusing the same resolver functions
 * `server.ts` itself calls:
 * - `composeNativeVoiceRoute` (`../../../../apps/voice-media-worker/src/
 *   server/native-voice-route.ts`) -- the `VOICE_NATIVE_ROUTE_ENABLED` /
 *   strict-environment-credential gate.
 * - `resolveConfiguredNativeVoiceProvider` and `resolveGeminiLiveVertexConfig`
 *   (`../../../../apps/voice-media-worker/src/dialogue/
 *   dialogue-provider-composition.ts`) -- which provider (if any) credentials
 *   resolve to, and Gemini's project/location/model.
 * - `createRuntimeHostedNativeVoiceAccess` (same module) -- the separate
 *   `VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED` gate that can leave the native
 *   route "enabled" while still refusing to ever dial out.
 * - `DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE` (`../../../../apps/
 *   voice-media-worker/src/providers/native-voice/
 *   openai-realtime-duplex-session.ts`) -- the fixed OpenAI model/protocol
 *   the worker always uses once that provider is selected.
 *
 * No new provider-selection logic is added here: every field below is read
 * straight off the return value of one of those functions, called with the
 * caller's own synthetic `env`. This module never reads `process.env`,
 * performs no I/O, dials no provider, and never builds or returns anything
 * containing a credential, token, or raw environment value -- only the enum
 * values, fixed model/protocol literals and booleans those resolvers return.
 *
 * ## Usage (original card: before billing, before a SIP call, before
 * `main()`)
 *
 * ```ts
 * import { checkWorkerProfileConsistency } from "./worker-profile";
 *
 * const result = checkWorkerProfileConsistency(approvedScope, intendedEnv);
 * if (!result.consistent) throw new Error(result.reason ?? "profile_drift");
 * ```
 *
 * `approvedScope` is the same `{ provider, model, region, protocol }` the
 * hosted controller already pinned into the approved `run.scope`
 * (`./preflight.mjs`'s `receipt.run.scope`); `intendedEnv` is the exact
 * environment the controller intends to launch the worker with for this
 * run, decoded/assembled the same way the controller already assembles
 * every other precheck input -- never a value trusted from the proposed
 * request itself.
 *
 * `result.consistent` is `true` only when every field matches AND the
 * native route AND hosted transport are both actually enabled under that
 * env. **Neither `result.consistent` nor any individual field's `"match"`
 * status is live authorization, a budget reservation, or evidence** -- same
 * posture as `preflightProvider`'s `liveAuthorized: false`. A passing result
 * only means this specific drift class is absent; it says nothing about
 * SIP/Asterisk/RTP reachability, model tool-call behavior, or cost, which
 * remain the original card's own acceptance.
 *
 * ## Fields this worker cannot confirm
 *
 * Two fields have no resolver call that yields them for every provider:
 * - `region`: only `resolveGeminiLiveVertexConfig`'s `location` is resolved
 *   by the worker process itself. `openai_realtime` has no region concept in
 *   the worker's own config (the plan's `region` for that provider names the
 *   Cloud Run Job's deployment region instead, which is infrastructure the
 *   worker process never reads).
 * - `protocol`: `DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.protocolVersion`
 *   exposes OpenAI's fixed wire protocol ("ga"), but Gemini's wire API
 *   version ("v1beta1") is an inline literal inside
 *   `composeNativeVoiceDuplexSessionFactoryForProvider`'s own
 *   `HostedNativeVoiceTarget` construction, with no exported resolver or
 *   constant. Duplicating that literal here would recreate the exact kind of
 *   un-synchronized second copy this module exists to catch, so it is left
 *   unconfirmed instead.
 *
 * Per `compareWorkerProfileToApprovedScope`'s contract, an unconfirmable
 * field is reported `"unconfirmed"`, never silently treated as a match, and
 * `consistent` is `false` whenever any field is `"unconfirmed"`.
 */
import {
  createRuntimeHostedNativeVoiceAccess,
  resolveConfiguredNativeVoiceProvider,
  resolveGeminiLiveVertexConfig,
  type NativeVoiceProviderKind,
} from "../../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE } from "../../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { composeNativeVoiceRoute } from "../../../../apps/voice-media-worker/src/server/native-voice-route";

export interface ResolvedWorkerProfile {
  readonly routeEnabled: boolean;
  /** Static reason string from `composeNativeVoiceRoute`; `undefined` when enabled. */
  readonly routeDisabledReason: string | undefined;
  readonly hostedTransportConfigured: boolean;
  readonly provider: NativeVoiceProviderKind | undefined;
  readonly model: string | undefined;
  readonly region: string | undefined;
  readonly protocol: string | undefined;
}

/**
 * Resolves what the real worker would compose for native voice given
 * `env`, by calling the same production functions `server.ts` calls at
 * `main()` time. Pure and synchronous: no network, no file I/O, no process
 * environment read other than the `env` passed in.
 */
export function resolveWorkerProfile(
  env: NodeJS.ProcessEnv,
): ResolvedWorkerProfile {
  const routeDecision = composeNativeVoiceRoute(env);
  const hostedTransportConfigured =
    createRuntimeHostedNativeVoiceAccess(env, new AbortController().signal) !==
    undefined;
  const provider = resolveConfiguredNativeVoiceProvider(env);
  const routeDisabledReason = routeDecision.enabled
    ? undefined
    : routeDecision.reason;

  if (provider === "gemini_live") {
    const geminiConfig = resolveGeminiLiveVertexConfig(env);
    return {
      routeEnabled: routeDecision.enabled,
      routeDisabledReason,
      hostedTransportConfigured,
      provider,
      model: geminiConfig.modelId,
      region: geminiConfig.location,
      protocol: undefined,
    };
  }

  if (provider === "openai_realtime") {
    return {
      routeEnabled: routeDecision.enabled,
      routeDisabledReason,
      hostedTransportConfigured,
      provider,
      model: DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.modelId,
      region: undefined,
      protocol: DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.protocolVersion,
    };
  }

  return {
    routeEnabled: routeDecision.enabled,
    routeDisabledReason,
    hostedTransportConfigured,
    provider: undefined,
    model: undefined,
    region: undefined,
    protocol: undefined,
  };
}

/** The precheck plan's non-sensitive provider fields (`./preflight.mjs`
 * `scopeShape`'s `provider`/`model`/`region`/`protocol`), already decoded
 * and validated by the caller -- this module trusts its shape, the same way
 * `preflightProvider` trusts its own already-`scopeShape`-validated `run`. */
export interface ApprovedLiveWorkerScope {
  readonly provider: "openai_realtime" | "gemini_live";
  readonly model: string;
  readonly region: string;
  readonly protocol: string;
}

export type WorkerProfileFieldName =
  | "provider"
  | "model"
  | "region"
  | "protocol";

export type WorkerProfileFieldResult =
  | { readonly status: "match" }
  | {
      readonly status: "mismatch";
      readonly approved: string;
      readonly resolved: string;
    }
  | { readonly status: "unconfirmed" };

export interface WorkerProfileConsistencyResult {
  readonly consistent: boolean;
  /** Always `false` -- see module doc. Never treat `consistent: true` as
   * authorization, a budget reservation, or acceptance evidence. */
  readonly liveAuthorized: false;
  readonly reason: string | null;
  readonly fields: Readonly<
    Record<WorkerProfileFieldName, WorkerProfileFieldResult>
  >;
  readonly routeEnabled: boolean;
  readonly routeDisabledReason: string | undefined;
  readonly hostedTransportConfigured: boolean;
}

function compareRequiredField(
  approvedValue: string,
  resolvedValue: string | undefined,
): WorkerProfileFieldResult {
  const resolved = resolvedValue ?? "none";
  return resolved === approvedValue
    ? { status: "match" }
    : { status: "mismatch", approved: approvedValue, resolved };
}

function compareConfirmableField(
  approvedValue: string,
  resolvedValue: string | undefined,
): WorkerProfileFieldResult {
  if (resolvedValue === undefined) return { status: "unconfirmed" };
  return resolvedValue === approvedValue
    ? { status: "match" }
    : { status: "mismatch", approved: approvedValue, resolved: resolvedValue };
}

/**
 * Compares an approved plan's provider scope to the worker's own resolved
 * profile, field by field. Never mutates either argument and never contacts
 * any provider, PBX, or network.
 */
export function compareWorkerProfileToApprovedScope(
  approved: ApprovedLiveWorkerScope,
  resolved: ResolvedWorkerProfile,
): WorkerProfileConsistencyResult {
  const fields: Record<WorkerProfileFieldName, WorkerProfileFieldResult> = {
    provider: compareRequiredField(approved.provider, resolved.provider),
    model: compareConfirmableField(approved.model, resolved.model),
    region: compareConfirmableField(approved.region, resolved.region),
    protocol: compareConfirmableField(approved.protocol, resolved.protocol),
  };

  const mismatched = (
    Object.entries(fields) as [
      WorkerProfileFieldName,
      WorkerProfileFieldResult,
    ][]
  ).find(([, result]) => result.status === "mismatch");
  const unconfirmed = (
    Object.entries(fields) as [
      WorkerProfileFieldName,
      WorkerProfileFieldResult,
    ][]
  ).find(([, result]) => result.status === "unconfirmed");

  let reason: string | null = null;
  if (mismatched) reason = `${mismatched[0]}_mismatch`;
  else if (!resolved.routeEnabled) reason = "route_disabled";
  else if (!resolved.hostedTransportConfigured)
    reason = "hosted_transport_not_configured";
  else if (unconfirmed) reason = `${unconfirmed[0]}_unconfirmed`;

  return {
    consistent: reason === null,
    liveAuthorized: false,
    reason,
    fields,
    routeEnabled: resolved.routeEnabled,
    routeDisabledReason: resolved.routeDisabledReason,
    hostedTransportConfigured: resolved.hostedTransportConfigured,
  };
}

/**
 * Convenience entry point for the original card: resolves the worker's own
 * profile from `env` and compares it to `approved` in one call. See the
 * module doc for the full usage contract.
 */
export function checkWorkerProfileConsistency(
  approved: ApprovedLiveWorkerScope,
  env: NodeJS.ProcessEnv,
): WorkerProfileConsistencyResult {
  return compareWorkerProfileToApprovedScope(
    approved,
    resolveWorkerProfile(env),
  );
}
