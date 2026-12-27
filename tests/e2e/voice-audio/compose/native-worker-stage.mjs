// VOICE-E2E-COMPOSE-001-DEV-33 under VOICE-E2E-COMPOSE-001. The `worker` stage
// for a call on a real provider: worker-stage.mjs, with what has to hold before
// a Worker may reach a provider, and with that Worker's own observation.
//
// Building the factory reads the approval, the budget and the settings and
// throws, so nothing at all has started. The platform, the PBX and the approved
// image are asked later, which is still before the Worker starts. This module
// grants nothing: run-harness.mjs refuses a live scope before it gets here.
// Usage, codes and limits are in native-readonly.md.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { ENTITY_ID } from "../asterisk/isolated/staging.mjs";
import { PINS } from "../asterisk/readiness.mjs";
import { hash, LIVE, manifestSha256 } from "../evidence/format.mjs";
import { preflightProvider } from "../provider/preflight.mjs";
import {
  isNativeProfile,
  isNativeProvider,
  listenNativeWorker,
  NATIVE_OBSERVER_PORT,
  NATIVE_OBSERVER_URL,
  OBSERVER_ENV,
  redirectsIn,
  workerIdentityProblem,
} from "./native-readonly.mjs";
import { REVISION_LABEL } from "./resource-readback.mjs";
import { createWorkerStageFactory } from "./worker-stage.mjs";

// Also starts the container of createWorkerProgramReader().
const DEFAULT_ENVIRONMENT_TIMEOUT_MS = 10_000;

export class NativeWorkerStageError extends Error {
  constructor(reason) {
    super("native_worker_refused");
    this.name = "NativeWorkerStageError";
    this.code = "native_worker_refused";
    this.reason = reason;
  }
}
function need(condition, reason) {
  if (!condition) throw new NativeWorkerStageError(reason);
}

// The one field per provider that worker-profile.ts cannot know beforehand.
// native-readonly.mjs compares it once the provider has acknowledged it.
const KNOWN_AFTER_CONNECTING = Object.freeze({
  openai_realtime: "region",
  gemini_live: "protocol",
});

/**
 * Throws unless this exact run is approved, paid for and still in time. The
 * window and the identity are fixed here: `authorizationProblem` compares later
 * inputs and the clock with them, and never reads the request again.
 */
function checkApproval(stageInput, approval, nowMs) {
  const { runId, candidateSha, approvedScope } = stageInput;
  const { executionAuthorization, budgetReservation, ...planned } =
    approvedScope;
  need(
    planned.evidenceClass === LIVE && isNativeProvider(planned.provider),
    "not_a_native_scope",
  );
  // As ../ci/hosted-plan.mjs. That run.mjs asks for this profile is not enough:
  // the approval below prices a scope without looking at its profile.
  need(isNativeProfile(stageInput), "invalid_profile");
  need(planned.candidateSha === candidateSha, "candidate_mismatch");
  need(executionAuthorization, "missing_execution_authorization");
  need(budgetReservation, "missing_budget_reservation");
  const { request, controller } = approval ?? {};
  // Also covers the digest of the receipt, the price list and the ceiling.
  const plan = preflightProvider(request, controller);
  need(plan.ok, plan.reason);
  const { run } = request;
  need(
    executionAuthorization.sha256 === controller.executionAuthorization.sha256,
    "authorization_digest_mismatch",
  );
  need(
    manifestSha256(planned) === manifestSha256(run.scope),
    "authorization_scope_mismatch",
  );
  const from = Date.parse(run.validFrom);
  const until = Date.parse(run.validUntil);
  const scopeSha256 = manifestSha256(approvedScope);

  /** Null, or why this is not the approved run, or not now. */
  function authorizationProblem(input) {
    if (
      input.runId !== runId ||
      input.candidateSha !== candidateSha ||
      manifestSha256(input.approvedScope) !== scopeSha256
    )
      return "foreign_authorization";
    // The preflight compares the window with the time that the caller gave it.
    const now = nowMs();
    return now >= from && now < until ? null : "outside_authorization_window";
  }
  const problem = authorizationProblem(stageInput);
  need(!problem, problem);
  return { sessions: plan.sessions, authorizationProblem };
}

/** Throws unless main() would dial the approved provider with these settings. */
function checkSettings(approvedScope, env, checkWorkerProfileConsistency) {
  need(
    redirectsIn(env).length === 0 &&
      Object.values(OBSERVER_ENV).every((name) => !Object.hasOwn(env, name)),
    "redirected_worker",
  );
  const { reason, fields, routeEnabled, hostedTransportConfigured } =
    checkWorkerProfileConsistency(approvedScope, env);
  const having = (status) =>
    Object.keys(fields).filter((name) => fields[name].status === status);
  need(having("mismatch").length === 0, reason);
  need(routeEnabled && hostedTransportConfigured, reason);
  need(
    having("unconfirmed").every(
      (name) => name === KNOWN_AFTER_CONNECTING[approvedScope.provider],
    ),
    reason,
  );
}

/** The real, pinned PBX. An emulated ARI has neither its version nor its ID. */
async function checkPbx(asterisk, readAsteriskInfo, signal) {
  need(
    asterisk?.build?.asteriskVersion === PINS.asteriskVersion,
    "unsupported_pbx",
  );
  const info = await readAsteriskInfo({ ari: asterisk.ari, signal });
  need(
    info?.system?.version === PINS.asteriskVersion &&
      info.system.entity_id === ENTITY_ID,
    "unsupported_pbx",
  );
}

/**
 * What the approved image holds. No answer of the Worker that is to be judged
 * can take the place of this one.
 */
async function checkProgram(
  { candidateSha, workerImageDigest },
  readWorkerProgram,
  signal,
) {
  const program = await readWorkerProgram({ signal });
  need(
    program.candidateSha === candidateSha &&
      program.workerImageDigest === workerImageDigest,
    "unverified_worker_program",
  );
  const { entrySha256, programSha256 } = program;
  hash(entrySha256, "entrySha256");
  hash(programSha256, "programSha256");
  return Object.freeze({ entrySha256, programSha256 });
}

/**
 * A `readWorkerProgram` for an image that is pinned by its digest. Node of the
 * image itself reads the files, in a container of its own that never runs
 * main() and gets nothing from the run but native-readonly.mjs.
 *
 * @param image `<name>@sha256:<digest>`, as the Worker is started from.
 * @param observerSource Where Docker finds native-readonly.mjs on its host.
 * @param command `(file, args, options)`: `command` of isolated-wiring.mjs.
 */
export function createWorkerProgramReader({ image, observerSource, command }) {
  const [, workerImageDigest] = /@(sha256:[a-f0-9]{64})$/u.exec(image) ?? [];
  if (!workerImageDigest) throw new TypeError("image must have a digest");
  const script = `import { readProgram } from "/native-readonly.mjs";
    console.log(JSON.stringify(readProgram("dist/server.js")));`;

  return async function readWorkerProgram({ signal }) {
    const docker = async (...args) =>
      JSON.parse((await command("docker", args, { signal })).stdout);
    const [[{ Config }], program] = await Promise.all([
      docker("image", "inspect", image),
      docker(
        ...["run", "--rm", "--pull", "never", "--network", "none"],
        ...["--read-only", "--cap-drop", "ALL"],
        ...["--security-opt", "no-new-privileges"],
        ...["--volume", `${observerSource}:/native-readonly.mjs:ro`],
        ...["--entrypoint", "node", image],
        ...["--input-type=module", "--eval", script],
      ),
    ]);
    return {
      candidateSha: Config.Labels[REVISION_LABEL],
      workerImageDigest,
      ...program,
    };
  };
}

/** `node` as the Worker's own process, with exactly the given environment. */
export const spawnNativeWorker = ({ nodeArgs, entry, cwd, env, stdio }) =>
  spawn(process.execPath, [...nodeArgs, entry], {
    cwd,
    env,
    stdio: stdio ?? ["ignore", "inherit", "inherit"],
  });

/**
 * Builds the `worker` factory of a native run. Every option that is not listed
 * here belongs to createWorkerStageFactory() and means the same there.
 *
 * @param approval `{ request, controller }` of ../provider/preflight.mjs.
 * @param env The Worker's settings, checked and then passed on unchanged.
 * @param checkWorkerProfileConsistency From ../provider/worker-profile.ts.
 * @param readPlatformRegion `({ signal })`: createCloudRunRegionReader().
 * @param readAsteriskInfo `({ ari, signal })`: GET /ari/asterisk/info.
 * @param readWorkerProgram `({ signal })`: createWorkerProgramReader(), or
 *   another source of the approved build that is not the Worker to be started.
 * @param startWorker As in worker-stage.mjs, with `nodeArgs` added. It has to
 *   run `node <nodeArgs> dist/server.js` and nothing else.
 * @param observerUrl Where the Worker finds native-readonly.mjs.
 */
export function createNativeWorkerStageFactory({
  approval,
  env,
  checkWorkerProfileConsistency,
  readPlatformRegion,
  readAsteriskInfo,
  readWorkerProgram,
  startWorker = spawnNativeWorker,
  probeReady,
  observerPort = NATIVE_OBSERVER_PORT,
  observerUrl = NATIVE_OBSERVER_URL,
  environmentTimeoutMs = DEFAULT_ENVIRONMENT_TIMEOUT_MS,
  nowMs = Date.now,
  ...options
}) {
  for (const [name, value] of Object.entries({
    checkWorkerProfileConsistency,
    readPlatformRegion,
    readAsteriskInfo,
    readWorkerProgram,
    startWorker,
    probeReady,
  })) {
    if (typeof value !== "function")
      throw new TypeError(`${name} must be a function`);
  }

  return function nativeWorkerStageFactory(stageInput) {
    const { runId, candidateSha, approvedScope } = stageInput;
    const settings = Object.freeze({ ...env });
    const { sessions, authorizationProblem } = checkApproval(
      stageInput,
      approval,
      nowMs,
    );
    checkSettings(approvedScope, settings, checkWorkerProfileConsistency);
    const { region, workerImageDigest } = approvedScope;

    const key = randomBytes(32).toString("hex");
    const nodeArgs = Object.freeze(["--import", observerUrl]);
    let listener;
    let started = false;
    let refusal = null;
    const reported = () => listener.observation.worker !== null;
    const inner = createWorkerStageFactory({
      ...options,
      env: () => ({
        ...settings,
        [OBSERVER_ENV.key]: key,
        [OBSERVER_ENV.port]: String(listener.port),
      }),
      startWorker(request) {
        // The earlier stages and the checks below took their time.
        refusal = authorizationProblem(stageInput);
        need(!refusal, refusal);
        return startWorker({ ...request, nodeArgs });
      },
      // main() is ready only if it runs under the observation.
      probeReady: async (request) =>
        reported() ? probeReady(request) : undefined,
    })(stageInput);
    // The resource of worker-stage.mjs knows its own state by identity.
    const inners = new WeakMap();

    /** Resolves with the program that the Worker has to be. */
    async function checkEnvironment(resources) {
      const signal = AbortSignal.timeout(environmentTimeoutMs);
      const expired = new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
      expired.catch(() => {});
      const answered = (work, reason) =>
        Promise.race([work, expired]).catch((error) => {
          throw error instanceof NativeWorkerStageError
            ? error
            : new NativeWorkerStageError(reason);
        });
      const [program] = await Promise.all([
        answered(
          checkProgram(
            { candidateSha, workerImageDigest },
            readWorkerProgram,
            signal,
          ),
          "unverified_worker_program",
        ),
        answered(
          checkPbx(resources?.get("asterisk"), readAsteriskInfo, signal),
          "unsupported_pbx",
        ),
        answered(
          (async () =>
            need(
              (await readPlatformRegion({ signal })) === region,
              "unsupported_platform",
            ))(),
          "unsupported_platform",
        ),
      ]);
      return program;
    }

    async function acquireResource(ctx) {
      need(!ctx?.cancelled?.(), "cancelled");
      // Another Worker would count the approved connections from zero again.
      need(!started, "worker_already_started");
      started = true;
      const program = await checkEnvironment(ctx?.resources);
      listener = await listenNativeWorker({ key, port: observerPort });
      try {
        const resource = await inner.acquireResource(ctx);
        const problem = workerIdentityProblem(listener.observation, {
          observerUrl,
          program,
        });
        if (problem) {
          await inner.releaseResource(resource);
          need(false, problem);
        }
        const outer = Object.freeze({
          ...resource,
          native: Object.freeze({
            runId,
            candidateSha,
            approvedSessions: sessions,
            authorizationProblem,
            observation: listener.observation,
          }),
        });
        inners.set(outer, resource);
        return outer;
      } catch (error) {
        await listener.close();
        // worker-stage.mjs reports a refused start as `start_threw`.
        need(!refusal, refusal);
        throw error;
      }
    }

    return {
      timeoutMs: inner.timeoutMs + environmentTimeoutMs,
      acquireResource,
      observeResources: (resource, ctx) =>
        inner.observeResources(inners.get(resource), ctx),
      async releaseResource(resource, info) {
        try {
          await inner.releaseResource(inners.get(resource), info);
        } finally {
          await listener.close();
        }
      },
    };
  };
}
