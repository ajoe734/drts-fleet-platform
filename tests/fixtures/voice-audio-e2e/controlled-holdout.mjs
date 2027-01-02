import { ttsSeeds } from "./sources.mjs";
import { validateCorpus } from "./validate.mjs";

// Only the reviewed synthetic pairs may reach validateCorpus's local reader.
// Its default root is the fixture directory. Never forward an assetRoot.
const seedPairs = new Map(
  [...ttsSeeds.map(({ name }) => name), "l01-procedural-noise"].map((name) => [
    `seeds/${name}.wav`,
    `seeds/${name}.ulaw`,
  ]),
);

const refused = (code) => ({ ok: false, code });

// Bound each dependency call separately. A late registry answer must never
// resume validation, even if it blocked the event loop past the deadline.
async function within(timeoutMs, operation) {
  const deadline = performance.now() + timeoutMs;
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(reject, timeoutMs);
    });
    const result = await Promise.race([timeout, operation()]);
    if (performance.now() >= deadline) throw new Error("timeout");
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function controlledStore(dependencies) {
  const {
    bucket,
    getObjectVersion,
    isConsentCurrent,
    timeoutMs = 10_000,
  } = dependencies;
  if (
    typeof bucket !== "string" ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucket) ||
    typeof getObjectVersion !== "function" ||
    typeof isConsentCurrent !== "function" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60_000
  ) {
    return null;
  }

  return {
    bucket,
    async read(location) {
      // checkSource already matched each digest and extension to its role
      // across the whole batch. Extract the literal generation without URL
      // normalization, numeric coercion or a fallback to the current version.
      const match =
        /^gs:\/\/([^/]+)\/(voice-audio-e2e\/[a-f0-9]{64}\.(?:json|wav|ulaw))#([1-9][0-9]{0,19})$/u.exec(
          location,
        );
      if (!match || match[1] !== bucket) throw new Error("invalid_reference");
      const [, , key, generation] = match;
      const { body, versionId } = await within(timeoutMs, () =>
        getObjectVersion(key, generation),
      );
      if (versionId !== generation || !(body instanceof Uint8Array)) {
        throw new Error("invalid_object_version");
      }
      return Buffer.from(body);
    },
    isConsentCurrent(evidenceRef, claims) {
      // checkConsent verifies the evidence bytes and all claims, freezes the
      // claims and requires literal true before either audio read.
      return within(timeoutMs, () =>
        isConsentCurrent(Object.freeze(evidenceRef), claims),
      );
    },
  };
}

/** One complete tuning + holdout manifest and separately trusted capabilities. */
export async function validateControlledHoldout(manifest, dependencies) {
  let store;
  try {
    store = controlledStore(dependencies);
  } catch {
    return refused("dependencies_required");
  }
  if (!store) return refused("dependencies_required");

  let batch;
  try {
    batch = structuredClone(manifest);
    const { utterances } = batch;
    if (!Array.isArray(utterances)) return refused("invalid_corpus");
    let hasTuning = false;
    for (const row of utterances) {
      if (
        row.source_type !== "human_consented" &&
        (!seedPairs.has(row.original.location) ||
          seedPairs.get(row.original.location) !== row.transcoded.location)
      ) {
        return refused("invalid_corpus");
      }
      if (row.partition === "dev_tuning" && row.source_type !== "noise_overlay")
        hasTuning = true;
    }
    if (!hasTuning) return refused("tuning_required");
  } catch {
    return refused("invalid_corpus");
  }

  try {
    const { humanHoldout } = await validateCorpus(batch, {
      controlledStore: store,
      requireHumanHoldout: true,
    });
    const { min_samples, human_samples, strata } = humanHoldout;
    return {
      ok: true,
      min_samples,
      human_samples,
      strata: strata.map((row) => ({
        stratum_id: row.stratum_id,
        min_samples: row.min_samples,
        min_distinct_speakers: row.min_distinct_speakers,
        human_samples: row.human_samples,
        distinct_speakers: row.distinct_speakers,
      })),
    };
  } catch (error) {
    // Only classify known validator failures. Never echo an index, path,
    // exception, or any part of the caller's input.
    const code = error.message.replace(/^utterances\[\d+\]: /u, "");
    switch (code) {
      case "human_holdout_minima_unmet":
      case "consent_registry_unavailable":
      case "human_consent_not_current":
      case "asset_unavailable":
        return refused(code);
      default:
        return refused("invalid_corpus");
    }
  }
}
