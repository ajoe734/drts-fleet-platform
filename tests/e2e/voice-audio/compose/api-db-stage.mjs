// VOICE-E2E-COMPOSE-001-DEV-23 under VOICE-E2E-COMPOSE-001. Stage factory for
// the `api_db` resource, wrapping `withVoiceAudioDatabase` from
// `../api-db/postgres-run.ts` (injected via options so offline tests never
// touch PostgreSQL, API servers, Docker, or the network).
//
// Contract: compose/README.md, "Stage factories".
// - Synchronous outer constructor and returned factory: nothing starts until
//   `acquireResource(ctx)` runs.
// - Never retains `approvedScope` in closures, so readback cannot copy from it.
// - Release always stops the API first, ends the database callback, and awaits
//   the outer `withDatabase` promise before reporting success.

import { commitSha, positive, scopeShape, slug } from "../evidence/format.mjs";

export const DEFAULT_API_DB_TIMEOUT_MS = 180_000;

export class ApiDbStageError extends Error {
  constructor(code, reason = code) {
    super(code);
    this.name = "ApiDbStageError";
    this.code = code;
    this.reason = reason;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isEnvObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  if (value === process.env) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateFunction(value, name) {
  if (typeof value !== "function") {
    throw new TypeError(`${name} must be a function`);
  }
}

function validateStageInput(stageInput) {
  if (!isPlainObject(stageInput)) {
    throw new TypeError("api_db stage factory requires a plain input object");
  }
  const { runId, candidateSha, profile, approvedScope } = stageInput;
  if (typeof runId !== "string" || runId.length === 0) {
    throw new TypeError("api_db stage factory requires a non-empty runId");
  }
  commitSha(candidateSha, "candidateSha");
  slug(profile, "profile");
  scopeShape(approvedScope, "approvedScope");
  return { runId, candidateSha, profile };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Builds the synchronous `api_db` stage factory expected by `runHarness`.
 * All I/O boundaries (`withDatabase`, `startApi`, `stopApi`, `observeResources`,
 * `env`) are injected and never invoked during construction or factory call.
 */
export function createApiDbStageFactory(options) {
  if (!isPlainObject(options)) {
    throw new TypeError("createApiDbStageFactory requires an options object");
  }
  const {
    withDatabase,
    startApi,
    stopApi,
    observeResources: readObserved,
    env,
    timeoutMs = DEFAULT_API_DB_TIMEOUT_MS,
  } = options;

  validateFunction(withDatabase, "withDatabase");
  validateFunction(startApi, "startApi");
  validateFunction(stopApi, "stopApi");
  validateFunction(readObserved, "observeResources");
  if (typeof env !== "function" && !isEnvObject(env)) {
    throw new TypeError("env must be an environment object or a function");
  }
  positive(timeoutMs, "timeoutMs");

  return function apiDbStageFactory(stageInput) {
    const { runId, candidateSha, profile } = validateStageInput(stageInput);
    const teardowns = new WeakMap();

    async function acquireResource(ctx) {
      if (ctx?.cancelled?.()) {
        throw new ApiDbStageError("api_db_cancelled", "cancelled");
      }

      let rawEnv;
      try {
        rawEnv =
          typeof env === "function"
            ? env({ runId, candidateSha, profile })
            : env;
      } catch {
        throw new ApiDbStageError("api_db_env_failed", "env_failed");
      }
      if (!isEnvObject(rawEnv)) {
        throw new ApiDbStageError("api_db_env_failed", "invalid_env");
      }
      const resolvedEnv = { ...rawEnv };

      const ready = createDeferred();
      const holdDb = createDeferred();
      let handedOut = false;
      let abortedDuringAcquire = false;
      let abortError = null;
      let dbOuterSettled;

      const dbOuterPromise = Promise.resolve().then(() =>
        withDatabase(resolvedEnv, async (dbRun) => {
          if (
            dbRun === null ||
            typeof dbRun !== "object" ||
            !isPlainObject(dbRun.schema)
          ) {
            abortedDuringAcquire = true;
            abortError = new ApiDbStageError(
              "api_db_invalid_run",
              "invalid_db_run",
            );
            return;
          }

          if (ctx?.cancelled?.()) {
            abortedDuringAcquire = true;
            abortError = new ApiDbStageError("api_db_cancelled", "cancelled");
            return;
          }

          const schema = Object.freeze({ ...dbRun.schema });
          let apiHandle;
          try {
            apiHandle = await startApi({
              runId,
              candidateSha,
              profile,
              dbRunId: dbRun.runId,
              database: dbRun.database,
              connectionString: dbRun.connectionString,
              schema,
              ctx,
            });
          } catch {
            abortedDuringAcquire = true;
            abortError = new ApiDbStageError(
              "api_db_start_api_failed",
              "api_start_failed",
            );
            return;
          }

          if (ctx?.cancelled?.()) {
            abortedDuringAcquire = true;
            try {
              await stopApi(apiHandle, { lateArrival: false });
              abortError = new ApiDbStageError("api_db_cancelled", "cancelled");
            } catch {
              abortError = new ApiDbStageError(
                "api_db_stop_api_failed",
                "api_stop_failed",
              );
            }
            return;
          }

          const resource = Object.freeze({
            dbRunId: dbRun.runId,
            database: dbRun.database,
            schema,
            api: apiHandle,
          });
          teardowns.set(resource, {
            apiHandle,
            releaseDb: holdDb.resolve,
            getDbOuterSettled: () => dbOuterSettled,
            releasePromise: null,
          });
          handedOut = true;
          ready.resolve(resource);
          await holdDb.promise;
        }),
      );

      dbOuterSettled = dbOuterPromise.then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error }),
      );

      dbOuterSettled.then((outcome) => {
        if (handedOut) return;
        if (!outcome.ok) {
          ready.reject(
            new ApiDbStageError(
              abortedDuringAcquire
                ? "api_db_cleanup_failed"
                : "api_db_acquire_failed",
              abortedDuringAcquire ? "db_cleanup_failed" : "db_acquire_failed",
            ),
          );
          return;
        }
        if (abortedDuringAcquire) {
          ready.reject(abortError);
          return;
        }
        ready.reject(
          new ApiDbStageError(
            "api_db_callback_not_invoked",
            "db_acquire_failed",
          ),
        );
      });

      return await ready.promise;
    }

    async function observeResources(resource, ctx) {
      let observed;
      try {
        observed = await readObserved(resource, ctx);
      } catch {
        throw new ApiDbStageError("api_db_readback_failed", "readback_failed");
      }
      if (!isPlainObject(observed)) {
        throw new ApiDbStageError("api_db_readback_failed", "no_observation");
      }
      return {
        ...observed,
        migrationSha256: resource?.schema?.migrationSha256,
      };
    }

    async function releaseResource(resource, info) {
      const state = teardowns.get(resource);
      if (!state) {
        throw new ApiDbStageError(
          "api_db_unknown_resource",
          "unknown_resource",
        );
      }
      if (!state.releasePromise) {
        state.releasePromise = (async () => {
          let apiStopFailed = false;
          try {
            await stopApi(state.apiHandle, {
              lateArrival: Boolean(info?.lateArrival),
            });
          } catch {
            apiStopFailed = true;
          }
          state.releaseDb();
          const dbOutcome = await state.getDbOuterSettled();
          if (!dbOutcome.ok) {
            throw new ApiDbStageError(
              "api_db_cleanup_failed",
              "db_cleanup_failed",
            );
          }
          if (apiStopFailed) {
            throw new ApiDbStageError(
              "api_db_stop_api_failed",
              "api_stop_failed",
            );
          }
        })();
      }
      return state.releasePromise;
    }

    return {
      timeoutMs,
      acquireResource,
      observeResources,
      releaseResource,
    };
  };
}
