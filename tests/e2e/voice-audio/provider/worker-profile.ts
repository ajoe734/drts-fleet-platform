/**
 * VOICE-E2E-LIVE-PROVIDER-001-DEV-2: compares the SIP precheck plan's
 * approved `provider`/`model`/`region`/`protocol` fields (`./preflight.mjs`
 * `scopeShape`) against what the real worker's own production resolvers
 * would currently compute from an explicitly supplied, synthetic
 * `NodeJS.ProcessEnv` -- never `process.env`, never a secret, never a live
 * session. Based on `origin/dev` at `9a6cd0688` (which includes `f6e880478`,
 * VOICE-E2E-LIVE-PROVIDER-001-DEV, PR #3893).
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
 * - `composeNativeVoiceDuplexSessionFactory` (same module) -- the exact
 *   factory builder `server.ts`'s `main()` also calls once `hostedAccess` is
 *   configured; building it (never invoking the function it returns) is
 *   what actually validates a Vertex target's `PROJECT_ID`/`VERTEX_LOCATION`/
 *   `MODEL_ID` format, so this module calls it the same way to catch the
 *   same fail-closed path `server.ts` hits, instead of declaring hosted
 *   transport "configured" on credential presence alone.
 * - `DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE` (`../../../../apps/
 *   voice-media-worker/src/providers/native-voice/
 *   openai-realtime-duplex-session.ts`) -- the fixed OpenAI model/protocol
 *   the worker always uses once that provider is selected.
 *
 * No new provider-selection logic is added here: every field below is read
 * straight off the return value of one of those functions, called with the
 * caller's own synthetic `env`. This module never reads `process.env`,
 * performs no I/O, dials no provider, and never constructs (let alone
 * invokes) a live transport, session, or socket.
 *
 * ## No raw environment values ever leave this module
 *
 * `resolveGeminiLiveVertexConfig(env)` returns whatever
 * `VOICE_NATIVE_GEMINI_MODEL_ID`/`VOICE_NATIVE_GEMINI_LOCATION` were set to,
 * completely unvalidated -- if a run's environment were ever misconfigured
 * to carry a credential-shaped or otherwise identifiable string in one of
 * those variables, naively returning that value here would leak it into
 * this module's output. So `ResolvedWorkerProfile` never stores those raw
 * strings in a plain, JSON-serializable property at all: `matchesModel` /
 * `matchesRegion` / `matchesProtocol` are closures that capture the
 * resolved value and expose only a boolean comparison against a caller-
 * supplied approved value. A function value is silently dropped by
 * `JSON.stringify` (and by any structured-clone/log pipeline that only
 * serializes plain data), so there is no property for a raw env string to
 * occupy in the first place -- this is a structural guarantee, not just a
 * coding convention. `WorkerProfileFieldResult`'s `"mismatch"` variant
 * likewise carries no value at all, only the fixed `status` tag; the
 * specific field that disagreed is still visible via
 * `WorkerProfileConsistencyResult.reason` (a fixed `"<field>_mismatch"` /
 * `"<field>_unconfirmed"` code), never the values themselves.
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
 * To run the already-merged `./preflight.mjs` plan check and this worker-
 * profile drift check together in one call, use
 * `checkPreflightAndWorkerProfile`, which dynamically (and lazily) imports
 * `./preflight.mjs`'s own `preflightProvider` -- that module stays plain
 * JavaScript (no `allowJs` needed for this TypeScript project) and this
 * module never duplicates any of its request/receipt/budget validation:
 *
 * ```ts
 * import { checkPreflightAndWorkerProfile } from "./worker-profile";
 *
 * const result = await checkPreflightAndWorkerProfile(
 *   request,
 *   controller,
 *   approvedScope,
 *   intendedEnv,
 * );
 * if (!result.ok) throw new Error(result.workerProfile.reason ?? result.preflight.reason ?? "rejected");
 * ```
 *
 * `result.consistent` (and `checkPreflightAndWorkerProfile`'s `result.ok`)
 * is `true` only when every confirmable field matches AND the native route
 * AND hosted transport are both actually enabled under that env. **Neither
 * of those, nor any individual field's `"match"` status, is live
 * authorization, a budget reservation, or evidence** -- same posture as
 * `preflightProvider`'s `liveAuthorized: false`. A passing result only
 * means this specific drift class is absent; it says nothing about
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
  composeNativeVoiceDuplexSessionFactory,
  createRuntimeHostedNativeVoiceAccess,
  resolveConfiguredNativeVoiceProvider,
  resolveGeminiLiveVertexConfig,
  type NativeVoiceProviderKind,
} from "../../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE } from "../../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { composeNativeVoiceRoute } from "../../../../apps/voice-media-worker/src/server/native-voice-route";

/** Compares a caller-supplied approved value against a value this module
 * resolved internally, without ever exposing that resolved value. */
type FieldMatcher = (approvedValue: string) => boolean;

export interface ResolvedWorkerProfile {
  readonly routeEnabled: boolean;
  /** Static reason string from `composeNativeVoiceRoute`; `undefined` when enabled. */
  readonly routeDisabledReason: string | undefined;
  /** `false` when the hosted-transport gate is off, credentials are absent,
   * OR (see module doc) the resolved Vertex target's `PROJECT_ID`/
   * `VERTEX_LOCATION`/`MODEL_ID` fails the same format check
   * `composeNativeVoiceDuplexSessionFactory` enforces in `server.ts`. */
  readonly hostedTransportConfigured: boolean;
  readonly provider: NativeVoiceProviderKind | undefined;
  readonly matchesModel: FieldMatcher | undefined;
  readonly matchesRegion: FieldMatcher | undefined;
  readonly matchesProtocol: FieldMatcher | undefined;
}

/**
 * Resolves what the real worker would compose for native voice given
 * `env`, by calling the same production functions `server.ts` calls at
 * `main()` time. Pure and synchronous: no network, no file I/O, no process
 * environment read other than the `env` passed in, and no live transport,
 * session, or socket is ever constructed -- only the inert factory builder
 * `server.ts` itself calls to validate a hosted Vertex target's shape.
 */
export function resolveWorkerProfile(
  env: NodeJS.ProcessEnv,
): ResolvedWorkerProfile {
  const routeDecision = composeNativeVoiceRoute(env);
  const routeDisabledReason = routeDecision.enabled
    ? undefined
    : routeDecision.reason;
  const hostedAccess = createRuntimeHostedNativeVoiceAccess(
    env,
    new AbortController().signal,
  );
  const provider = resolveConfiguredNativeVoiceProvider(env);

  // server.ts's main() also calls composeNativeVoiceDuplexSessionFactory
  // once hostedAccess is configured; that synchronously builds (but never
  // invokes) the real transport factory and throws on a malformed Vertex
  // target. Replicate that exact fail-closed gate instead of treating
  // credential presence alone as "hosted transport configured".
  let hostedTransportConfigured = hostedAccess !== undefined;
  if (hostedAccess !== undefined) {
    try {
      composeNativeVoiceDuplexSessionFactory({ env, hostedAccess });
    } catch {
      // Fixed, non-sensitive downgrade -- never reflect the exception
      // message or any raw env value here.
      hostedTransportConfigured = false;
    }
  }

  if (provider === "gemini_live") {
    const geminiConfig = resolveGeminiLiveVertexConfig(env);
    return {
      routeEnabled: routeDecision.enabled,
      routeDisabledReason,
      hostedTransportConfigured,
      provider,
      matchesModel: (approvedModel) => geminiConfig.modelId === approvedModel,
      matchesRegion: (approvedRegion) =>
        geminiConfig.location === approvedRegion,
      matchesProtocol: undefined, // unconfirmable -- see module doc
    };
  }

  if (provider === "openai_realtime") {
    return {
      routeEnabled: routeDecision.enabled,
      routeDisabledReason,
      hostedTransportConfigured,
      provider,
      matchesModel: (approvedModel) =>
        DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.modelId === approvedModel,
      matchesRegion: undefined, // unconfirmable -- see module doc
      matchesProtocol: (approvedProtocol) =>
        DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.protocolVersion ===
        approvedProtocol,
    };
  }

  return {
    routeEnabled: routeDecision.enabled,
    routeDisabledReason,
    hostedTransportConfigured,
    provider: undefined,
    matchesModel: undefined,
    matchesRegion: undefined,
    matchesProtocol: undefined,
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

// No variant carries a value: a raw env string (model/region) must never be
// able to reach this type, and the matching approved value is already known
// to the caller, so there is nothing safe to add by echoing either side.
export type WorkerProfileFieldResult =
  | { readonly status: "match" }
  | { readonly status: "mismatch" }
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

const APPROVED_PROVIDER_KINDS: ReadonlySet<string> = new Set([
  "openai_realtime",
  "gemini_live",
]);

/** Fails closed on any approved scope whose fields are not exactly the
 * shape this module requires -- including a loosely-typed JS caller passing
 * a `provider` outside the real enum (e.g. the sentinel string `"none"`,
 * which must never be treated as a legitimate approved value). */
function isValidApprovedScope(approved: ApprovedLiveWorkerScope): boolean {
  return (
    APPROVED_PROVIDER_KINDS.has(approved?.provider) &&
    typeof approved.model === "string" &&
    approved.model.trim().length > 0 &&
    typeof approved.region === "string" &&
    approved.region.trim().length > 0 &&
    typeof approved.protocol === "string" &&
    approved.protocol.trim().length > 0
  );
}

function compareProviderField(
  approvedValue: string,
  resolvedValue: NativeVoiceProviderKind | undefined,
): WorkerProfileFieldResult {
  // No "resolvedValue ?? <sentinel string>" coercion: an unresolved
  // provider must never be able to equal any caller-supplied approved
  // string, no matter what that string is.
  if (resolvedValue === undefined) return { status: "mismatch" };
  return resolvedValue === approvedValue
    ? { status: "match" }
    : { status: "mismatch" };
}

function compareConfirmableField(
  approvedValue: string,
  matches: FieldMatcher | undefined,
): WorkerProfileFieldResult {
  if (!matches) return { status: "unconfirmed" };
  return matches(approvedValue) ? { status: "match" } : { status: "mismatch" };
}

function unconfirmedFields(): Record<
  WorkerProfileFieldName,
  WorkerProfileFieldResult
> {
  // A fresh object per call -- never a shared module-level singleton -- so
  // nothing a caller does to one result's `fields` can ever leak into
  // another call's result.
  return {
    provider: { status: "unconfirmed" },
    model: { status: "unconfirmed" },
    region: { status: "unconfirmed" },
    protocol: { status: "unconfirmed" },
  };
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
  if (!isValidApprovedScope(approved)) {
    return {
      consistent: false,
      liveAuthorized: false,
      reason: "invalid_approved_scope",
      fields: unconfirmedFields(),
      routeEnabled: resolved.routeEnabled,
      routeDisabledReason: resolved.routeDisabledReason,
      hostedTransportConfigured: resolved.hostedTransportConfigured,
    };
  }

  const fields: Record<WorkerProfileFieldName, WorkerProfileFieldResult> = {
    provider: compareProviderField(approved.provider, resolved.provider),
    model: compareConfirmableField(approved.model, resolved.matchesModel),
    region: compareConfirmableField(approved.region, resolved.matchesRegion),
    protocol: compareConfirmableField(
      approved.protocol,
      resolved.matchesProtocol,
    ),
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

// `./preflight.mjs` is plain JavaScript on purpose (see its own doc) so the
// root TS project's `allowJs: false` stays untouched. A typed dynamic
// import -- matching tests/unit/agency-portal-business/
// shared-agency-daily-dispatch.test.ts's own pattern -- lets this module
// call the real, already-merged `preflightProvider` without re-implementing
// any of its request/receipt/budget validation here.
export type PreflightProviderResult =
  | {
      readonly ok: false;
      readonly liveAuthorized: false;
      readonly reason: string;
    }
  | {
      readonly ok: true;
      readonly liveAuthorized: false;
      readonly reason: null;
      readonly sessions: number;
      readonly reservedUsdMicros: number;
    };

type PreflightProviderFn = (
  request: unknown,
  controller: unknown,
) => PreflightProviderResult;

// A non-literal specifier keeps this a type-opaque dynamic import (`any`)
// instead of tsc trying -- and, with `allowJs: false`, failing -- to resolve
// declaration types for a plain-JS module from a literal import() argument.
const PREFLIGHT_MODULE_PATH = "./preflight.mjs";

let preflightProviderPromise: Promise<PreflightProviderFn> | undefined;

function loadPreflightProvider(): Promise<PreflightProviderFn> {
  preflightProviderPromise ??= import(PREFLIGHT_MODULE_PATH).then(
    (mod) =>
      (mod as { preflightProvider: PreflightProviderFn }).preflightProvider,
  );
  return preflightProviderPromise;
}

export interface PreflightAndWorkerProfileResult {
  /** `true` only when `preflight.ok` AND `workerProfile.consistent`. */
  readonly ok: boolean;
  readonly liveAuthorized: false;
  readonly preflight: PreflightProviderResult;
  readonly workerProfile: WorkerProfileConsistencyResult;
}

/**
 * The original card's single entry point: runs the already-merged SIP
 * precheck contract (`./preflight.mjs`'s `preflightProvider`) AND this
 * module's own worker-profile drift check, and is `ok` only when both
 * agree. `preflightProvider` alone has no signal for worker-side env drift
 * (see module doc); this function exists so the original card never has to
 * call the two checks separately and risk skipping one.
 */
export async function checkPreflightAndWorkerProfile(
  request: unknown,
  controller: unknown,
  approved: ApprovedLiveWorkerScope,
  env: NodeJS.ProcessEnv,
): Promise<PreflightAndWorkerProfileResult> {
  const preflightProvider = await loadPreflightProvider();
  const preflight = preflightProvider(request, controller);
  const workerProfile = checkWorkerProfileConsistency(approved, env);
  return {
    ok: preflight.ok && workerProfile.consistent,
    liveAuthorized: false,
    preflight,
    workerProfile,
  };
}
