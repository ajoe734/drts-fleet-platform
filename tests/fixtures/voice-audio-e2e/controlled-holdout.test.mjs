import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateControlledHoldout } from "./controlled-holdout.mjs";
import { proceduralNoiseWav } from "./sources.mjs";
import { sha256 } from "./validate.mjs";
import { transcodeWavToPcmu } from "./wav.mjs";

const bucket = "offline-test-corpus";
const generation = {
  json: "9007199254740993",
  wav: "9007199254740995",
  ulaw: "9007199254740997",
};
const minima = [
  ["cmn_tw_mandarin", 30, 6],
  ["nan_tw_taiwanese", 30, 6],
  ["code_switched_intra_sentential", 30, 6],
  ["cross_turn_language_switch", 20, 5],
  ["english_brand_and_place_mixed", 20, 5],
];
const checkedIn = () =>
  JSON.parse(readFileSync(new URL("manifest.json", import.meta.url), "utf8"));
const id = (type, serial) => type + "_" + sha256(String(serial)).slice(0, 32);
const sequence = ["json", "registry", "wav", "ulaw"];
const failure = (code) => ({ ok: false, code });

// Generated signals only. Substitute just the two remote boundaries. Keep
// assertions outside their callbacks so sanitized errors cannot hide failures.
function fixture(layout = [["cmn_tw_mandarin", 2, 1]]) {
  const objects = new Map();
  const events = [];
  const reads = [];
  const checks = [];
  const expectedChecks = [];
  function store(bytes, ext) {
    const hash = sha256(bytes);
    const key = `voice-audio-e2e/${hash}.${ext}`;
    const versionId = generation[ext];
    objects.set(key, { body: new Uint8Array(bytes), versionId });
    return { location: `gs://${bucket}/${key}#${versionId}`, sha256: hash };
  }

  let serial = 0;
  function signal(language_stratum, speaker, partition) {
    serial++;
    const wav = proceduralNoiseWav();
    for (let i = 44; i < wav.length; i += 2)
      wav.writeInt16LE(((i * (serial + 17)) % 32000) - 16000, i);
    const { bytes, originalFormat, transcodedFormat } = transcodeWavToPcmu(wav);
    const original = { ...originalFormat, ...store(wav, "wav") };
    const transcoded = { ...transcodedFormat, ...store(bytes, "ulaw") };
    const identity = {
      utterance_id: id("utt", serial),
      speaker_id: id("spk", speaker),
      script_family_id: id("script", serial),
      recording_session_id: id("rec", serial),
      language_stratum,
      partition,
      case_id: "VA-L01",
      turn_id: "utt_l01_01",
    };
    const license = "voice_e2e_internal_evaluation";
    const claims = {
      ...identity,
      original_sha256: original.sha256,
      transcoded_sha256: transcoded.sha256,
      status: "granted",
      license,
      scope: "voice_audio_e2e",
    };
    const consent_evidence = store(Buffer.from(JSON.stringify(claims)), "json");
    expectedChecks.push([consent_evidence, claims]);
    return {
      ...identity,
      original,
      transcoded,
      source_type: "human_consented",
      source_ref: "controlled_recording_registry",
      synthesis: null,
      rights: { status: "granted", license, consent_evidence },
      speech_rate: "normal",
      accent: "northern_tw",
      noise_profile: "quiet_indoor",
      scoring_only: { semantic_tags: ["pickup_clue"] },
    };
  }
  const rows = layout.flatMap(([language, count, speakers]) =>
    Array.from({ length: count }, (_, i) =>
      signal(language, language + (i % speakers), "final_holdout"),
    ),
  );
  rows.push(signal("cmn_tw_mandarin", "tuning", "dev_tuning"));
  const manifest = { schema_version: "1.0.0", utterances: rows };
  const dependencies = {
    bucket,
    async getObjectVersion(key, version) {
      reads.push([key, version]);
      events.push(key.split(".").at(-1));
      return objects.get(key);
    },
    async isConsentCurrent(ref, claims) {
      events.push("registry");
      checks.push([ref, claims]);
      return true;
    },
  };
  const run = (overrides) =>
    validateControlledHoldout(manifest, { ...dependencies, ...overrides });
  return {
    manifest,
    rows,
    objects,
    events,
    reads,
    checks,
    expectedChecks,
    dependencies,
    run,
  };
}

function assertSilent(t) {
  const logs = ["log", "info", "warn", "error", "debug"].map((key) =>
    t.mock.method(console, key, () => {}),
  );
  t.after(() => assert.ok(logs.every((log) => log.mock.callCount() === 0)));
}

test("one batch checks each exact generation and complete grant, releasing only five aggregate rows", async (t) => {
  assertSilent(t);
  const f = fixture(minima);
  const result = await f.run();
  assert.deepEqual(result, {
    ok: true,
    min_samples: 130,
    human_samples: 130,
    strata: minima.map(([stratum_id, count, speakers]) => ({
      stratum_id,
      min_samples: count,
      min_distinct_speakers: speakers,
      human_samples: count,
      distinct_speakers: speakers,
    })),
  });
  assert.deepEqual(
    f.events,
    f.rows.flatMap(() => sequence),
  );
  assert.deepEqual(
    f.reads,
    f.rows.flatMap((row) =>
      [row.rights.consent_evidence, row.original, row.transcoded].map((asset) =>
        asset.location.slice(`gs://${bucket}/`.length).split("#"),
      ),
    ),
  );
  assert.deepEqual(f.checks, f.expectedChecks);
  assert.ok(
    f.checks.every(
      ([ref, claims]) => Object.isFrozen(ref) && Object.isFrozen(claims),
    ),
  );
});

test("a missing or invalid trusted dependency never falls back to manifest configuration or local I/O", async () => {
  const f = fixture();
  const expected = failure("dependencies_required");
  assert.deepEqual(await validateControlledHoldout(f.manifest), expected);
  for (const patch of [
    { bucket: "" },
    { bucket: bucket + "/extra" },
    { getObjectVersion: undefined },
    { isConsentCurrent: null },
    { timeoutMs: 0 },
    { timeoutMs: Infinity },
  ])
    assert.deepEqual(await f.run(patch), expected);
  assert.deepEqual(
    await validateControlledHoldout(f.manifest, {
      get bucket() {
        throw new Error("private configuration");
      },
    }),
    expected,
  );
  for (const key of [
    "bucket",
    "endpoint",
    "module",
    "assetRoot",
    "timeoutMs",
    "requireHumanHoldout",
  ]) {
    assert.deepEqual(
      await validateControlledHoldout(
        { ...f.manifest, [key]: "private" },
        f.dependencies,
      ),
      failure("invalid_corpus"),
    );
  }
  assert.deepEqual(
    await validateControlledHoldout(
      {
        get utterances() {
          throw null;
        },
      },
      f.dependencies,
    ),
    failure("invalid_corpus"),
  );
  assert.deepEqual(f.events, []);
});

test("validate every reference before I/O including later tuning rows", async () => {
  const f = fixture();
  const row = f.rows.at(-1);
  for (const asset of [
    row.original,
    row.transcoded,
    row.rights.consent_evidence,
  ]) {
    const original = asset.location;
    for (const location of [
      original.replace(bucket, bucket + "-other"),
      original.replace("voice-audio-e2e/", "other/../voice-audio-e2e/"),
      original.replace(asset.sha256, "f".repeat(64)),
      original.replace(
        /\.[a-z]+#/u,
        original.includes(".wav#") ? ".json#" : ".wav#",
      ),
      original.split("#")[0],
      original.replace(/#.*/u, "#01"),
      original + "?alt=media",
      "seeds/private.wav",
      "file:///private",
      "/private",
    ]) {
      asset.location = location;
      assert.deepEqual(await f.run(), failure("invalid_corpus"));
    }
    asset.location = original;
  }
  assert.deepEqual(f.events, []);
});

for (const ext of ["json", "wav", "ulaw"]) {
  test(`refuse mismatched, missing or numeric ${ext} version and invalid bodies without a latest read`, async () => {
    for (const patch of [
      { versionId: String(BigInt(generation[ext]) - 1n) },
      { versionId: undefined },
      { versionId: Number(generation[ext]) },
      { body: [] },
      { body: null },
    ]) {
      const f = fixture();
      const object = [...f.objects.values()].find(
        (o) => o.versionId === generation[ext],
      );
      Object.assign(object, patch);
      assert.deepEqual(await f.run(), failure("asset_unavailable"));
      assert.deepEqual(f.events, sequence.slice(0, sequence.indexOf(ext) + 1));
    }
  });

  test(`tampered ${ext} bytes stop at the digest check`, async () => {
    const f = fixture();
    const object = [...f.objects.values()].find(
      (o) => o.versionId === generation[ext],
    );
    object.body[0] ^= 1;
    assert.deepEqual(await f.run(), failure("invalid_corpus"));
    assert.deepEqual(f.events, sequence.slice(0, sequence.indexOf(ext) + 1));
  });
}

test("an intact receipt with the wrong claims cannot reach the registry or audio", async () => {
  const f = fixture();
  f.rows[0].rights.consent_evidence = f.rows[1].rights.consent_evidence;
  assert.deepEqual(await f.run(), failure("invalid_corpus"));
  assert.deepEqual(f.events, ["json"]);
});

test("missing proof or withdrawn manifest rights reject the whole batch before I/O", async () => {
  for (const change of [{ consent_evidence: null }, { status: "withdrawn" }]) {
    const f = fixture();
    Object.assign(f.rows.at(-1).rights, change);
    assert.deepEqual(await f.run(), failure("invalid_corpus"));
    assert.deepEqual(f.events, []);
  }
});

test("revocation and non-boolean registry replies authorize zero audio reads", async () => {
  for (const reply of [false, undefined, null, "true", 1, { granted: true }]) {
    const f = fixture();
    assert.deepEqual(
      await f.run({
        isConsentCurrent: async (...args) => {
          await f.dependencies.isConsentCurrent(...args);
          return reply;
        },
      }),
      failure("human_consent_not_current"),
    );
    assert.deepEqual(f.events, ["json", "registry"]);
  }
});

test("recheck even the same speaker on the next segment, with no partial result on withdrawal", async () => {
  const f = fixture();
  assert.equal(f.rows[0].speaker_id, f.rows[1].speaker_id);
  assert.deepEqual(
    await f.run({
      isConsentCurrent: async (...args) => {
        await f.dependencies.isConsentCurrent(...args);
        return f.checks.length === 1;
      },
    }),
    failure("human_consent_not_current"),
  );
  assert.deepEqual(f.events, [...sequence, "json", "registry"]);
  assert.deepEqual(f.checks, f.expectedChecks.slice(0, 2));
});

test("a revoked tuning grant after 130 valid holdout grants still discards all counts", async (t) => {
  assertSilent(t);
  const f = fixture(minima);
  const result = await f.run({
    isConsentCurrent: async (ref, claims) => {
      await f.dependencies.isConsentCurrent(ref, claims);
      return claims.partition !== "dev_tuning";
    },
  });
  assert.deepEqual(result, failure("human_consent_not_current"));
  assert.deepEqual(f.checks, f.expectedChecks);
  assert.deepEqual(f.events, [
    ...f.rows.slice(0, 130).flatMap(() => sequence),
    "json",
    "registry",
  ]);
});

for (const [method, code, expectedEvents] of [
  ["getObjectVersion", "asset_unavailable", ["json"]],
  ["isConsentCurrent", "consent_registry_unavailable", ["json", "registry"]],
]) {
  test(
    `${method} timeout fails closed and a late answer cannot start another read`,
    { timeout: 5000 },
    async () => {
      const f = fixture();
      const { promise, resolve } = Promise.withResolvers();
      let pending;
      const result = await f.run({
        timeoutMs: 100,
        [method]: (...args) => {
          pending = f.dependencies[method](...args);
          return promise;
        },
      });
      assert.deepEqual(result, failure(code));
      assert.deepEqual(f.events, expectedEvents);
      resolve(await pending);
      await new Promise((done) => setImmediate(done));
      assert.deepEqual(f.events, expectedEvents);
    },
  );
  test(`${method} errors are neither returned nor logged`, async (t) => {
    assertSilent(t);
    const f = fixture();
    const error = new Error(JSON.stringify(f.rows[0]));
    for (const fail of [
      () => {
        throw error;
      },
      () => Promise.reject(error),
    ]) {
      const result = await f.run({
        [method]: (...args) => {
          f.dependencies[method](...args);
          return fail();
        },
      });
      assert.deepEqual(result, failure(code));
      assert.deepEqual(f.events.splice(0), expectedEvents);
    }
  });
}

test("130 holdout rows cannot hide a missing sample in one language or too few speakers", async () => {
  for (const [count, speakers, extra] of [
    [19, 5, 0],
    [19, 5, 1],
    [20, 4, 0],
  ]) {
    const layout = structuredClone(minima);
    layout[0][1] += extra;
    layout[4][1] = count;
    layout[4][2] = speakers;
    const f = fixture(layout);
    assert.equal(f.rows.length - 1, 110 + count + extra);
    assert.deepEqual(
      await f.run({ requireHumanHoldout: false }),
      failure("human_holdout_minima_unmet"),
    );
    assert.equal(f.checks.length, f.rows.length);
  }
});

test("holdout alone cannot establish isolation and tuning alone cannot qualify", async () => {
  const f = fixture(minima);
  const tuning = f.rows.pop();
  assert.deepEqual(await f.run(), failure("tuning_required"));
  assert.deepEqual(f.events, []);
  f.rows.splice(0, f.rows.length, tuning);
  assert.deepEqual(await f.run(), failure("human_holdout_minima_unmet"));
});

test("speaker, family, recording session and either audio digest must be disjoint across partitions", async () => {
  for (const key of [
    "speaker_id",
    "script_family_id",
    "recording_session_id",
    "original",
    "transcoded",
  ]) {
    const f = fixture();
    f.rows.at(-1)[key] = f.rows[0][key];
    assert.deepEqual(await f.run(), failure("invalid_corpus"));
    assert.deepEqual(f.events, []);
  }
});

test("registered synthetic speech and noise can coexist but cannot supply sample 130", async () => {
  const f = fixture(minima);
  const seeds = checkedIn().utterances;
  const speech = seeds.find((row) => row.source_type === "synthetic_tts");
  const noise = seeds.find((row) => row.source_type === "noise_overlay");
  f.rows.push({ ...speech, partition: "final_holdout" }, noise);
  const result = await f.run({ assetRoot: "/private" });
  assert.equal(result.ok, true);
  assert.equal(result.human_samples, 130);
  assert.equal(f.checks.length, 131);
  f.rows.splice(0, 1);
  assert.deepEqual(await f.run(), failure("human_holdout_minima_unmet"));
});

test("reject unregistered local seeds and known synthetic audio relabeled as human before reading", async () => {
  const seed = checkedIn().utterances[0];
  const f = fixture();
  f.rows.push({
    ...seed,
    original: { ...seed.original, location: "seeds/private.wav" },
  });
  assert.deepEqual(await f.run(), failure("invalid_corpus"));
  f.rows.pop();
  for (const [key, ext] of [
    ["original", "wav"],
    ["transcoded", "ulaw"],
  ]) {
    const previous = f.rows[0][key];
    const digest = seed[key].sha256;
    f.rows[0][key] = {
      ...seed[key],
      location: `gs://${bucket}/voice-audio-e2e/${digest}.${ext}#1`,
    };
    assert.deepEqual(await f.run(), failure("invalid_corpus"));
    f.rows[0][key] = previous;
  }
  assert.deepEqual(f.events, []);
});
