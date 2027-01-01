import assert from "node:assert/strict";
import {
  copyFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createUaCaller } from "./ua-caller.mjs";
import { loadCaseMap } from "../case-map/case-map.mjs";
import {
  LISTENING_RULE,
  PACKET_BYTES,
  TIMEOUT_VARIANT,
  TRIGGER_ROWS,
  isTriggerPlan,
  loadTriggers,
  sha256,
  triggerRows,
  triggerText,
} from "./audio-triggers.mjs";
import {
  standInAudio,
  standInGrant,
  toneWav,
} from "./trigger-audio/stand-ins.mjs";

const fixture = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/voice-customer-service/cases-86.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const EVENT_ONLY =
  "C07 G08 G11 H06 H07 H09 H11 R01 R03 R06 R09 A01 A02 A04 A05 S05"
    .split(" ")
    .map((id) => `VA-${id}`)
    .sort();
const library = await loadTriggers({ env: {} });
const reasonsOf = (plan) =>
  Object.fromEntries(plan.missing.map(({ role, reason }) => [role, reason]));

test("the 16 cases without a caller turn and the variant are all here", () => {
  const map = loadCaseMap();
  const d2 = map.cases.filter(({ prerequisites }) => prerequisites.d2);
  assert.deepEqual([map.cases.length, d2.length], [86, 77]);
  const rows = triggerRows();
  assert.deepEqual(
    rows
      .filter(({ kind }) => kind === "case")
      .map(({ id }) => id)
      .sort(),
    EVENT_ONLY,
  );
  assert.deepEqual(
    rows.filter(({ kind }) => kind === "variant"),
    [{ id: TIMEOUT_VARIANT, kind: "variant", reference_case_id: "VA-R04" }],
  );

  // A case that gained or lost its own caller audio has to be decided here.
  for (const change of [
    (copy) => copy.cases.find(({ case_id }) => case_id === "VA-B01"),
    (copy) => copy.cases.find(({ case_id }) => case_id === "VA-R09"),
  ]) {
    const copy = structuredClone(map);
    const { audio_input: audio } = change(copy).prerequisites.d2;
    audio.needs_scenario_audio_trigger = !audio.needs_scenario_audio_trigger;
    assert.throws(() => triggerRows(copy), /trigger_catalog_out_of_date/u);
  }
});

test("R04 keeps its D1 duty, and no probe of any case is settled here", async () => {
  await assert.rejects(library.prepare("VA-R04"), /unknown_trigger_row/u);
  await assert.rejects(library.prepare("VA-B01"), /unknown_trigger_row/u);
  await assert.rejects(library.prepare("__proto__"), /unknown_trigger_row/u);
  for (const { id, reference_case_id: reference } of library.rows) {
    const plan = await library.prepare(id);
    const { reproducible_inputs: inputs, required_evidence_levels: levels } =
      fixture.cases.find(({ case_id }) => case_id === reference);
    assert.deepEqual(
      plan.probes.map(({ event_ref }) => event_ref),
      inputs.turns_or_steps.map(({ event_ref }) => event_ref),
    );
    assert.ok(plan.probes.every(({ status }) => status === "not_run"));
    assert.deepEqual(plan.reference_evidence_levels, levels);
  }
  const variant = await library.prepare(TIMEOUT_VARIANT);
  assert.deepEqual(variant.reference_evidence_levels, [
    "D1_contract_unit",
    "D1_real_db",
  ]);
});

test("every role names its source, its purpose and one clip of its own", async () => {
  for (const [id, { roles }] of Object.entries(TRIGGER_ROWS)) {
    assert.ok(roles.length > 0, id);
    for (const { source } of roles) {
      assert.ok(source.purpose, id);
      if (source.kind === "granted") continue;
      const text = triggerText(source);
      assert.ok(text && !/[（）]/u.test(text), `${id}: ${text}`);
    }
    const sources = roles.map(({ source: { case_id, turn } }) =>
      JSON.stringify([case_id, turn]),
    );
    assert.equal(new Set(sources).size, sources.length, id);
  }
  // A borrowed recording stays the one of its own case.
  const { turns } = await library.prepare("VA-R09", { transportOnly: true });
  for (const { source, wav_sha256: wav, pcmu_sha256: pcmu } of turns) {
    const { original, transcoded } = library.playbackAssets.find(
      ({ turn_id }) => turn_id === source.turn,
    );
    assert.equal(source.case_id, "VA-B01");
    assert.deepEqual([wav, pcmu], [original.sha256, transcoded.sha256]);
  }
  assert.deepEqual(
    turns.map(({ role, hear }) => [role, hear]),
    [
      ["request", null],
      ["confirm", "readback"],
    ],
  );
});

test("the seven roles of R06 are seven recordings", async (t) => {
  const roles = TRIGGER_ROWS["VA-R06"].roles.map(({ role }) => role);
  assert.deepEqual(roles, [
    "requestFirst",
    "confirmFirst",
    "requestSecond",
    "confirmSecondExpired",
    "resumeAfterReconnect",
    "confirmSecondRevalidated",
    "clarifyLocation",
  ]);
  const { turns, detour } = await (
    await loadTriggers({ audioRoot: standInAudio(t), env: {} })
  ).prepare("VA-R06", { transportOnly: true });
  const hashes = [...turns, detour].map(({ pcmu_sha256 }) => pcmu_sha256);
  assert.equal(new Set(hashes).size, 7);
  // Two of them have the same words. They still are not the same clip.
  const words = [...turns, detour].map(({ text_sha256 }) => text_sha256);
  assert.equal(new Set(words).size, 6);
});

test("the recordings of this module are what they say they are", async () => {
  const root = new URL("./trigger-audio/", import.meta.url);
  const { clips } = JSON.parse(
    readFileSync(new URL("manifest.json", root), "utf8"),
  );
  const played = new Set(
    library.playbackAssets.map(({ transcoded }) => transcoded.sha256),
  );
  for (const { wav, pcmu, listening, synthesis } of clips) {
    const bytes = readFileSync(new URL(pcmu.location, root));
    assert.equal(sha256(bytes), pcmu.sha256);
    assert.equal(bytes.length, pcmu.packets * PACKET_BYTES);
    assert.equal(sha256(readFileSync(new URL(wav.location, root))), wav.sha256);
    assert.ok(played.has(pcmu.sha256));
    for (const name of LISTENING_RULE.recognisers)
      assert.ok(listening[name] >= LISTENING_RULE.required, pcmu.location);
    assert.ok(synthesis.engine && Number.isSafeInteger(synthesis.voice));
  }
  // The UA finds each of them by its hash, whatever root it was given.
  for (const { transcoded } of library.playbackAssets)
    assert.equal(
      sha256(readFileSync(new URL(transcoded.location, "file:///nowhere/"))),
      transcoded.sha256,
    );
});

test("H11 borrows the original ANI caller span only from trigger-audio", async () => {
  const source = fixture.cases.find((c) => c.case_id === "VA-H10");
  const [step] = source.reproducible_inputs.turns_or_steps;
  assert.deepEqual(
    [step.actor_or_layer, step.modality, step.source_utterance_ref],
    ["caller", "audio_speech", "utt_h10_01"],
  );
  const { clips } = JSON.parse(
    readFileSync(new URL("./trigger-audio/manifest.json", import.meta.url)),
  );
  const matches = clips.filter((c) => c.turn === step.source_utterance_ref);
  assert.equal(matches.length, 1);
  const [clip] = matches;
  assert.equal(clip.licence, source.data_provenance.license_and_authorization);
  assert.equal(clip.text_sha256, sha256(step.content_or_event.slice(12, 36)));
  assert.equal(
    clip.synthesis.input_sha256,
    sha256("没关系，那你们下午两点到四点回拨我，这支电话就好。"),
  );
  assert.deepEqual(clip.listening, {
    paddings: 11,
    paraformer: 8,
    sense_voice: 11,
  });
  const { utterances } = JSON.parse(
    readFileSync(
      new URL(
        "../../../fixtures/voice-audio-e2e/manifest.json",
        import.meta.url,
      ),
    ),
  );
  assert.ok(
    !utterances.some(
      (u) =>
        u.transcoded.sha256 === clip.pcmu.sha256 ||
        u.original.sha256 === clip.wav.sha256,
    ),
  );
  const plan = await library.prepare("VA-H11");
  assert.deepEqual(plan.missing, []);
  assert.equal(plan.turns[1].pcmu_sha256, clip.pcmu.sha256);
});

test("what cannot be spoken is named by case and role", async (t) => {
  // The real recordings with five sources removed. They are taken
  // out here, so that this keeps its meaning once they have been recorded.
  const absent = ["VA-R03/main", "VA-R06/requestFirst", "VA-R06/requestSecond"];
  const directory = mkdtempSync(join(tmpdir(), "voice-triggers-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const real = new URL("./trigger-audio/", import.meta.url);
  cpSync(fileURLToPath(real), directory, { recursive: true });
  const manifest = JSON.parse(readFileSync(new URL("manifest.json", real)));
  manifest.clips = manifest.clips.filter(
    ({ case_id, turn }) =>
      case_id !== "VA-H10" && !absent.includes(`${case_id}/${turn}`),
  );
  for (const [digest, { turn }] of Object.entries(manifest.corpus_listening))
    if (turn === "utt_b01_01") delete manifest.corpus_listening[digest];
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
  const { prepare } = await loadTriggers({
    audioRoot: pathToFileURL(`${directory}/`),
    env: {},
  });

  const expected = {
    "VA-H06": {},
    "VA-H07": {},
    "VA-C07": {
      first: "authorization_required",
      followUp: "authorization_required",
    },
    "VA-G08": {
      first: "authorization_required",
      followUp: "authorization_required",
    },
    "VA-G11": {
      first: "authorization_required",
      followUp: "authorization_required",
    },
    "VA-R01": {},
    "VA-R03": { main: "clip_missing" },
    "VA-R06": { requestFirst: "clip_missing", requestSecond: "clip_missing" },
    "VA-A01": {},
    "VA-A02": {},
    "VA-A04": {},
    "VA-A05": {},
  };
  for (const [id, reasons] of Object.entries(expected)) {
    const plan = await prepare(id);
    assert.deepEqual(reasonsOf(plan), reasons, id);
    for (const turn of plan.turns)
      assert.equal(turn.role in reasons, turn.media === undefined, id);
  }
  assert.deepEqual(reasonsOf(await prepare("VA-H11")), {
    requestCallback: "clip_missing",
  });
  // The first sentence of B01 stops a run with a real provider, and only an
  // isolated one may say that it does not matter whether anyone understands it.
  for (const id of ["VA-H09", "VA-R09", "VA-S05", TIMEOUT_VARIANT])
    assert.deepEqual(reasonsOf(await prepare(id)), {
      request: "clip_not_measured",
    });
  const isolated = await prepare("VA-R09", { transportOnly: true });
  assert.deepEqual(isolated.missing, []);
  assert.equal(isolated.transport_only, true);
  assert.equal(isolated.turns[0].recognisable, false);
});

test("a recording that differs from its approval in any way is not spoken", async (t) => {
  const file = (directory, name) => join(directory, name);
  const rewrite = (change) => (manifest, directory) => {
    const clip = manifest.clips.find(({ case_id }) => case_id === "VA-A01");
    return change(clip, directory, manifest);
  };
  for (const [reason, alter] of [
    // Another sentence under the same name.
    [
      "clip_hash_mismatch",
      rewrite((clip, dir) =>
        writeFileSync(file(dir, clip.wav.location), toneWav(9, 9)),
      ),
    ],
    [
      "clip_hash_mismatch",
      rewrite((clip, dir) => {
        const path = file(dir, clip.pcmu.location);
        writeFileSync(path, readFileSync(path).subarray(0, -PACKET_BYTES));
      }),
    ],
    // Hashes that were updated along with the change.
    [
      "clip_transcode_mismatch",
      rewrite((clip, dir) => {
        const path = file(dir, clip.pcmu.location);
        const bytes = readFileSync(path).subarray(0, -PACKET_BYTES);
        writeFileSync(path, bytes);
        clip.pcmu.sha256 = sha256(bytes);
      }),
    ],
    [
      "clip_truncated",
      rewrite((clip, dir) => {
        const path = file(dir, clip.pcmu.location);
        const bytes = readFileSync(path).subarray(0, -7);
        writeFileSync(path, bytes);
        clip.pcmu.sha256 = sha256(bytes);
      }),
    ],
    [
      "clip_wav_invalid",
      rewrite((clip, dir) => {
        const bytes = Buffer.from("not audio");
        writeFileSync(file(dir, clip.wav.location), bytes);
        clip.wav.sha256 = sha256(bytes);
      }),
    ],
    // The words of another role.
    [
      "clip_text_mismatch",
      rewrite((clip) => (clip.text_sha256 = sha256("我確認。"))),
    ],
    ["clip_licence_invalid", rewrite((clip) => (clip.licence = "unknown"))],
    [
      "clip_profile_invalid",
      rewrite((clip) => (clip.transcode_profile = "other")),
    ],
    [
      "clip_missing",
      rewrite((clip, dir) => unlinkSync(file(dir, clip.wav.location))),
    ],
    [
      "clip_location_invalid",
      rewrite((clip) => (clip.wav.location = "../outside.wav")),
    ],
    [
      "clip_missing",
      rewrite((clip, dir) => {
        const path = file(dir, clip.pcmu.location);
        renameSync(path, `${path}.moved`);
        symlinkSync(`${path}.moved`, path);
      }),
    ],
    ["clip_invalid", rewrite((clip) => delete clip.wav)],
  ]) {
    const { prepare, playbackAssets } = await loadTriggers({
      audioRoot: standInAudio(t, alter),
      env: {},
    });
    const plan = await prepare("VA-A01", { transportOnly: true });
    assert.deepEqual(reasonsOf(plan), { main: reason });
    assert.equal(plan.turns[0].media, undefined);
    assert.ok(playbackAssets.every(({ turn_id }) => turn_id !== "VA-A01/main"));
    // Its neighbours are not affected.
    assert.deepEqual(
      (await prepare("VA-A02", { transportOnly: true })).missing,
      [],
    );
  }
});

test("a manifest that lets one recording stand for two roles is refused", async (t) => {
  const clipOf = (manifest, turn) =>
    manifest.clips.find((clip) => clip.turn === turn);
  for (const alter of [
    (manifest) =>
      Object.assign(clipOf(manifest, "confirmSecondExpired"), {
        wav: clipOf(manifest, "confirmFirst").wav,
        pcmu: clipOf(manifest, "confirmFirst").pcmu,
      }),
    (manifest) => manifest.clips.push(manifest.clips[0]),
    (manifest) => (manifest.clips[0].turn = "unheard-of"),
    (manifest) => (manifest.clips[0].case_id = "VA-B01"),
    (manifest) => (manifest.catalog_version = "older"),
    (manifest) => (manifest.source_version = "older"),
    (manifest) => delete manifest.clips,
  ])
    await assert.rejects(
      loadTriggers({ audioRoot: standInAudio(t, alter), env: {} }),
      /trigger_manifest_invalid/u,
    );
});

test("only a measured, understandable recording goes to a real provider", async (t) => {
  const good = { paddings: 11, paraformer: 8, sense_voice: 11 };
  for (const [listening, reason] of [
    [good, undefined],
    [undefined, "clip_not_measured"],
    [{ ...good, paraformer: 7 }, "clip_not_recognisable"],
    [{ ...good, paraformer: 12 }, "clip_not_recognisable"],
    [{ ...good, sense_voice: "11" }, "clip_not_recognisable"],
    [{ ...good, paddings: 8 }, "clip_not_recognisable"],
    [{ paddings: 11, paraformer: 11 }, "clip_not_recognisable"],
  ]) {
    const audioRoot = standInAudio(t, ({ clips }) => {
      clips.find(({ case_id }) => case_id === "VA-A01").listening = listening;
    });
    const plan = await (
      await loadTriggers({ audioRoot, env: {} })
    ).prepare("VA-A01");
    assert.equal(reasonsOf(plan).main, reason);
    assert.equal(plan.turns[0].media === undefined, reason !== undefined);
  }
});

test("the three controlled cases stay shut without the preparer's own grant", async (t) => {
  for (const id of ["VA-C07", "VA-G08", "VA-G11"]) {
    const grant = standInGrant(t, id);
    const load = async (changes) =>
      reasonsOf(
        await (
          await loadTriggers({ ...grant, ...changes })
        ).prepare(id, { transportOnly: true }),
      );
    const shut = {
      first: "authorization_required",
      followUp: "authorization_required",
    };
    assert.deepEqual(await load({}), {});
    // A recording is no permission to use it, and a receipt has to be exact.
    assert.deepEqual(await load({ env: {} }), shut);
    assert.deepEqual(await load({ candidateSha: "a".repeat(40) }), shut);
    assert.deepEqual(await load({ grantCases: ["VA-C07", "VA-G11"] }), shut);
    const expired = standInGrant(t, id, { valid_until: "2021-01-01" });
    assert.deepEqual(await load({ env: expired.env }), shut);

    // The approved words have to be the recorded ones, turn by turn.
    const { root, clips } = grant.grantedClips;
    assert.deepEqual(await load({ grantedClips: undefined }), {
      first: "clip_missing",
      followUp: "clip_missing",
    });
    const [first, second] = clips;
    const swapped = [
      { ...first, turn: "follow_up" },
      { ...second, turn: "text" },
    ];
    assert.deepEqual(await load({ grantedClips: { root, clips: swapped } }), {
      first: "clip_text_mismatch",
      followUp: "clip_text_mismatch",
    });
  }
});

test("a plan cannot be edited or made by hand", async () => {
  const plan = await library.prepare("VA-A01");
  assert.ok(isTriggerPlan(plan));
  assert.throws(() => {
    plan.turns[0].media.transcoded_sha256 = "0".repeat(64);
  }, TypeError);
  assert.equal(isTriggerPlan(structuredClone(plan)), false);
  assert.equal(isTriggerPlan({ ...plan }), false);
  assert.ok(fileURLToPath(library.playbackAssets[0].transcoded.location));
});

test("prepared playback reaches the UA lookup for each authorized role", async (t) => {
  for (const id of ["VA-C07", "VA-G08", "VA-G11"]) {
    const grant = standInGrant(t, id);
    const { root, clips } = grant.grantedClips;
    const loaded = await loadTriggers(grant);
    const plan = await loaded.prepare(id, { transportOnly: true });
    assert.deepEqual(plan.missing, []);
    const directory = fileURLToPath(root);
    const python = join(directory, "observe");
    // Observe the UA's actual commands without loading SIP or dialing a number.
    writeFileSync(
      python,
      `#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    command = json.loads(line)
    if command["type"] == "hangup":
        break
    print(json.dumps({**command, "at_us": 0}), flush=True)
`,
      { mode: 0o700 },
    );
    const seen = [];
    const ua = createUaCaller({
      directory,
      playbackAssets: loaded.playbackAssets,
      assetRoot: root,
      python,
      clock: { fromMonotonicUs: () => 0 },
      onFrame: (frame) => {
        if (frame.type === "play") seen.push([frame.path, frame.sha256]);
      },
    });
    ua.dial("local-observation");
    try {
      for (const { media } of plan.turns) ua.play(media);
    } finally {
      ua.hangup();
      assert.equal((await ua.exited).code, 0);
    }
    assert.deepEqual(
      seen,
      clips.map(({ pcmu }) => [
        fileURLToPath(new URL(pcmu.location, root)),
        pcmu.sha256,
      ]),
    );
    assert.deepEqual(await loaded.prepare(id, { transportOnly: true }), plan);
    assert.ok(Object.isFrozen(loaded.playbackAssets));
    grant.env.D2_PREPARED_GRANT_BASE64 = "";
    assert.deepEqual(reasonsOf(await loaded.prepare(id)), {
      first: "authorization_required",
      followUp: "authorization_required",
    });
    assert.deepEqual(loaded.playbackAssets, library.playbackAssets);
  }
});

test("one receipt for all three cases lists the recordings of each", async (t) => {
  const cases = ["VA-C07", "VA-G08", "VA-G11"];
  const grants = cases.map((id) => standInGrant(t, id, { cases }));
  const { root } = grants[0].grantedClips;
  const clips = grants.flatMap(({ grantedClips }) => {
    for (const { wav, pcmu } of root === grantedClips.root
      ? []
      : grantedClips.clips)
      for (const { location } of [wav, pcmu])
        copyFileSync(
          new URL(location, grantedClips.root),
          new URL(location, root),
        );
    return grantedClips.clips;
  });
  const loaded = await loadTriggers({
    ...grants[0],
    grantCases: cases,
    grantedClips: { root, clips },
  });
  const plans = await Promise.all(
    cases.map((id) => loaded.prepare(id, { transportOnly: true })),
  );
  assert.deepEqual(
    plans.flatMap(({ missing }) => missing),
    [],
  );
  assert.deepEqual(
    loaded.playbackAssets
      .slice(library.playbackAssets.length)
      .map(({ transcoded }) => transcoded.sha256),
    plans.flatMap(({ turns }) => turns.map(({ pcmu_sha256 }) => pcmu_sha256)),
  );
});

test("prepared playback excludes malformed, unauthorized and unverified clips", async (t) => {
  const grant = standInGrant(t, "VA-C07");
  const { root, clips } = grant.grantedClips;
  for (const value of [undefined, null, {}, [null]]) {
    const loaded = await loadTriggers({
      ...grant,
      grantedClips: { root, clips: value },
    });
    assert.deepEqual(reasonsOf(await loaded.prepare("VA-C07")), {
      first: "clip_missing",
      followUp: "clip_missing",
    });
    assert.deepEqual(loaded.playbackAssets, library.playbackAssets);
  }
  for (const changes of [
    { env: {} },
    { candidateSha: "a".repeat(40) },
    {
      grantedClips: {
        root,
        clips: clips.map((clip) => ({ ...clip, text_sha256: "f".repeat(64) })),
      },
    },
  ]) {
    const loaded = await loadTriggers({ ...grant, ...changes });
    assert.deepEqual(loaded.playbackAssets, library.playbackAssets);
  }
});

test("prepared playback stops when the receipt approves other words after loading", async (t) => {
  const grant = standInGrant(t, "VA-G08");
  const loaded = await loadTriggers(grant);
  assert.deepEqual(
    reasonsOf(await loaded.prepare("VA-G08", { transportOnly: true })),
    {},
  );
  const { env } = standInGrant(t, "VA-G08", {
    geo_sandbox_search_description: "另一個測試地點",
  });
  Object.assign(grant.env, env);
  const reasons = reasonsOf(
    await loaded.prepare("VA-G08", { transportOnly: true }),
  );
  assert.equal(reasons.first, "clip_text_mismatch");
  assert.ok(
    loaded.playbackAssets.every(({ turn_id }) => turn_id !== "VA-G08/text"),
  );
});

test("prepared playback rejects ambiguous turns and PCMU reused for another role", async (t) => {
  const grant = standInGrant(t, "VA-C07");
  const { root, clips } = grant.grantedClips;
  const [first, second] = clips;
  const ofCorpus = library.playbackAssets[0].transcoded.sha256;
  for (const items of [
    [first, first, second],
    [first, { ...second, turn: first.turn }],
    [first, { ...second, wav: first.wav, pcmu: first.pcmu }],
    // Bytes that the corpus already keeps for a caller turn of its own.
    [{ ...first, pcmu: { ...first.pcmu, sha256: ofCorpus } }],
  ]) {
    await assert.rejects(
      loadTriggers({ ...grant, grantedClips: { root, clips: items } }),
      /trigger_manifest_invalid/u,
    );
  }
  const audioRoot = standInAudio(t);
  const {
    clips: [other],
  } = JSON.parse(readFileSync(new URL("manifest.json", audioRoot)));
  await assert.rejects(
    loadTriggers({
      ...grant,
      audioRoot,
      grantedClips: {
        root: audioRoot,
        clips: [{ ...first, wav: other.wav, pcmu: other.pcmu }],
      },
    }),
    /trigger_manifest_invalid/u,
  );
});
