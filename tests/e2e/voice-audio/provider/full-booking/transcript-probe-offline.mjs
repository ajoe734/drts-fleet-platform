// The transcription probe against the production route in real time. Only the
// provider's socket is a stand-in. No network, model, database or cost.
// VOICE_CLIPS may name a directory with the real confirm.ulaw, agree.ulaw,
// reject.ulaw and the summary.ulaw they answer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import codec from "../../../../../apps/voice-media-worker/src/media/audio-codec.ts";
import consent from "../../../../../apps/voice-media-worker/src/providers/native-voice/spoken-consent.ts";
import { formatSafeStructuredLog } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  encodeWavPcm16,
  packetizeUlaw20ms,
  ulawToPcm16Le,
} from "../../sip-to-llm-sim/audio-synth.mjs";
import { checkClips, intelligible } from "./caller.mjs";
import {
  authorizeBudget,
  judgmentMicros,
  probeCost,
  probeGroups,
  probeLimits,
  probePhrases,
  profile,
  runMode,
  unmeteredJudgmentMicros,
} from "./policy.mjs";
import { priorSpend } from "./prior-spend.mjs";
import {
  blankJudgment,
  describeHeard,
  editDistance,
  probeTranscription,
  spokenSummary,
} from "./transcript-probe.mjs";

const folder = process.env.VOICE_CLIPS;
// Syllable-like tones: loud, quiet and loud again. The worker takes an answer
// in the voice of its own summary for an echo, so each has its own pitch.
const tones = (seconds, pitch) =>
  Buffer.from(
    codec.pcm16ToMuLaw(
      Int16Array.from({ length: seconds * 8_000 }, (_, i) => {
        const t = i / 8_000;
        const level = 6_000 * Math.abs(Math.sin(2 * Math.PI * 2 * t));
        return Math.round(level * Math.sin(2 * Math.PI * pitch * t));
      }),
    ),
  );
const pitches = { confirm: 311, agree: 367, reject: 419 };
const clips = new Map(
  Object.keys(probePhrases).map((branch) => [
    branch,
    packetizeUlaw20ms(
      folder
        ? readFileSync(`${folder}/${branch}.ulaw`)
        : Buffer.concat([
            Buffer.alloc(960, 0xff),
            tones(1.2, pitches[branch]),
            Buffer.alloc(3_200, 0xff),
          ]),
    ),
  ]),
);
const summaryAudio =
  folder && existsSync(`${folder}/summary.ulaw`)
    ? readFileSync(`${folder}/summary.ulaw`)
    : tones(2, 173);
const secret = "PRIVATE_WORDS_OF_THE_CALLER";
// No access token comes at once. Run 29 opened its conversation before the
// token was there, so not one of its judgments was ever asked for.
const lateToken = { getAccessToken: () => sleep(20, "synthetic") };

// The provider's side of every judgment. `reply(n, setup)` says what the nth
// one does: a decision with its transcription parts, or a refused setup.
async function probe(
  reply,
  { clips: spoken = clips, tokenSource = lateToken, ...limits } = {},
) {
  const wire = [];
  class Vertex extends EventTarget {
    readyState = 1;
    bufferedAmount = 0;
    constructor(url, options) {
      super();
      assert.match(options.headers.Authorization, /^Bearer /);
      this.judgment = { url: String(url), frames: [], closed: false };
      wire.push(this.judgment);
      this.n = wire.length;
      setImmediate(() => this.dispatchEvent(new Event("open")));
    }
    frame(value) {
      if (this.readyState !== 1) return;
      // Vertex sends binary frames, and the worker asks for them as buffers.
      assert.equal(this.binaryType, "arraybuffer");
      const text = typeof value === "string" ? value : JSON.stringify(value);
      const data = new TextEncoder().encode(text).buffer;
      this.dispatchEvent(new MessageEvent("message", { data }));
    }
    send(data) {
      const frame = JSON.parse(data);
      this.judgment.frames.push(frame);
      const answer = reply(this.n, frame.setup);
      if (frame.setup && !answer.mute)
        setImmediate(() =>
          answer.refused
            ? this.end(answer.refused)
            : this.frame({ setupComplete: {} }),
        );
      if (frame.realtimeInput?.activityEnd && !answer.silent)
        setTimeout(() => this.answer(answer), 50);
    }
    answer({ decision, parts = [], usage = 174, raw }) {
      if (raw) this.frame(raw);
      for (const [i, text] of parts.entries())
        this.frame({
          serverContent: {
            inputTranscription: {
              text,
              ...(i === parts.length - 1 ? { finished: true } : {}),
            },
          },
        });
      const { proposal_ref } = this.instructions();
      if (decision)
        this.frame({
          toolCall: {
            functionCalls: [
              {
                id: "d",
                name: "respond_to_confirmation",
                args: { proposal_ref, decision },
              },
            ],
          },
        });
      this.frame({
        serverContent: { turnComplete: true },
        ...(usage
          ? {
              usageMetadata: {
                promptTokenCount: usage,
                totalTokenCount: usage + 26,
              },
            }
          : {}),
      });
    }
    instructions() {
      const { systemInstruction } = this.judgment.frames[0].setup;
      return JSON.parse(systemInstruction.parts[0].text.split("\n").at(-1));
    }
    close(code = 1000) {
      this.end(code);
    }
    end(code) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.judgment.closed = true;
      const event = new Event("close");
      event.code = code;
      this.dispatchEvent(event);
    }
  }
  const result = {};
  await probeTranscription(result, {
    clips: spoken,
    render: async (text) => {
      assert.equal(text, spokenSummary);
      return encodeWavPcm16(ulawToPcm16Le(summaryAudio));
    },
    Socket: Vertex,
    // null leaves the token to the worker's own source, as in the paid job.
    ...(tokenSource ? { tokenSource } : {}),
    limits: { ...probeLimits, judgments: 1, ...limits },
  });
  assert.equal(result.diagnostic, true);
  assert.equal(result.micros, probeCost(result));
  assert.equal(
    result.groups.reduce((sum, { micros }) => sum + micros, 0),
    result.micros,
  );
  const receipt = JSON.stringify(result);
  assert.equal(formatSafeStructuredLog(result), receipt);
  // No word of any transcription, phrase, summary or key.
  assert.doesNotMatch(receipt, /\p{Script=Han}|PRIVATE|synthetic|prop_/u);
  assert(wire.every(({ closed }) => closed));
  return { result, wire, receipt };
}
const groupOf = (n, judgments = 1) =>
  probeGroups[Math.floor((n - 1) / judgments)];
const said = (n, judgments) => {
  const { branch } = groupOf(n, judgments);
  return {
    decision: branch === "reject" ? "reject" : "confirm",
    parts: [...probePhrases[branch]],
  };
};

describe("the kind of text", { concurrency: true }, () => {
  it("counts scripts, tags and marks, measures the distance and asks the product", () => {
    const none = {
      han: 0,
      latin: 0,
      kana: 0,
      hangul: 0,
      thai: 0,
      cyrillic: 0,
      arabic: 0,
      devanagari: 0,
      other: 0,
    };
    const said = probePhrases.confirm;
    for (const [text, scripts, expected] of [
      ["好，照这样。", { han: 4 }, { explicit_consent: true }],
      ["好，照這樣…", { han: 4 }, { question_or_ellipsis: true }],
      ["好，照這樣？", { han: 4 }, { question_or_ellipsis: true }],
      ["好,照這樣..", { han: 4 }, { question_or_ellipsis: true }],
      ["<noise> 好，照這樣", { han: 4 }, { tagged: true }],
      ["[laughter]好，照這樣", { han: 4 }, { tagged: true }],
      ["好，找這樣", { han: 4 }, { distance: 1 }],
      ["號，照這樣吧", { han: 5 }, { distance: 2 }],
      ["𠮷，照這樣", { han: 4 }, { distance: 1 }],
      ["Hao, zhao", { latin: 7 }, { distance: 7 }],
      ["はい、ソウ", { kana: 4 }, { distance: 4 }],
      ["그래요", { hangul: 3 }, { distance: 4 }],
      ["ครับ", { thai: 3 }, { distance: 4 }],
      ["хорошо", { cyrillic: 6 }, { distance: 6 }],
      ["نعم", { arabic: 3 }, { distance: 4 }],
      ["ठीक", { devanagari: 2 }, { distance: 4 }],
      ["ναι", { other: 3 }, { distance: 4 }],
      ["", {}, { distance: 4 }],
    ]) {
      const { chars, ...shape } = describeHeard(text, said);
      assert.equal(chars, [...text].length);
      for (const [name, count] of Object.entries(none)) {
        const wanted = scripts[name] ?? count;
        // Combining signs belong to their script but are no letters.
        if (["thai", "devanagari"].includes(name) && wanted)
          assert(shape.scripts[name] >= wanted, text);
        else assert.equal(shape.scripts[name], wanted, text + " " + name);
      }
      assert.deepEqual(
        { ...shape, scripts: undefined },
        {
          scripts: undefined,
          tagged: false,
          question_or_ellipsis: false,
          distance: 0,
          explicit_consent: false,
          ...expected,
        },
        text,
      );
    }
  });

  it("edit distance is symmetric and handles empty text", () => {
    for (const [a, b, distance] of [
      ["", "", 0],
      ["", "照這樣", 3],
      ["照這樣", "照這樣", 0],
      ["好照這樣", "照這樣", 1],
      ["好照這樣", "不要先不用", 5],
      ["kitten", "sitting", 3],
    ]) {
      assert.equal(editDistance(a, b), distance, a + "/" + b);
      assert.equal(editDistance(b, a), distance, b + "/" + a);
    }
  });

  it("only the consents are ones the product accepts, and each is recognizable", async () => {
    for (const [branch, phrase] of Object.entries(probePhrases)) {
      assert.equal(consent.isExplicitConsent(phrase), branch !== "reject");
      assert(intelligible(branch, phrase));
      for (const other of Object.keys(probePhrases))
        if (other !== branch) assert(!intelligible(other, phrase));
    }
    const summary = {};
    const names = Object.keys(probePhrases);
    let heard = 0;
    const checked = await checkClips(
      summary,
      async (texts) => {
        assert.equal(texts, probePhrases);
        return Object.fromEntries(
          names.map((name) => [name, Buffer.alloc(480, 10).toString("base64")]),
        );
      },
      async () => probePhrases[names[heard++]],
      probePhrases,
    );
    assert.deepEqual([...checked.keys()], names);
    assert.deepEqual(Object.keys(summary.caller.checks), names);
  });
});

// In real time. More at once would make them wait for each other, and the
// worker would then cut the answers differently.
describe("judgments through the production route", { concurrency: 3 }, () => {
  it("runs four groups of three in order and keeps only fixed fields", async () => {
    const { result, wire } = await probe((n) => said(n, 3), { judgments: 3 });
    assert.equal(result.complete, true);
    assert.equal(result.stopped, null);
    assert.equal(result.refusals_taken_as_consent, 0);
    assert.equal(wire.length, 12);
    assert.deepEqual(
      result.groups.map(({ group, language_codes }) => [group, language_codes]),
      probeGroups.map(({ group, languageCodes }) => [group, languageCodes]),
    );
    const rows = result.groups.flatMap(({ judgments }) => judgments);
    for (const [i, row] of rows.entries()) {
      const { branch } = groupOf(i + 1, 3);
      const refusal = branch === "reject";
      assert.equal(row.attempt, (i % 3) + 1);
      assert.equal(row.result, "judged");
      assert.equal(row.decision, refusal ? "reject" : "confirm");
      assert.equal(row.api_decision, row.decision);
      // The product reads the text only for a consent.
      assert.equal(row.transcript_used, refusal ? null : true);
      assert.equal(row.explicit_consent, !refusal);
      assert.equal(row.chars, [...probePhrases[branch]].length);
      assert.equal(row.heard_parts, row.chars);
      assert.equal(row.finished, true);
      assert.equal(row.distance, 0);
      assert.equal(row.micros, 834);
      assert.equal(row.close_code, 1000);
      assert.equal(row.closed_by_provider, false);
      const times = [
        row.opened_ms,
        row.ready_ms,
        row.audio_start_ms,
        row.audio_end_ms,
        row.heard_ms,
        row.decision_ms,
        row.turn_complete_ms,
        row.closed_ms,
      ];
      assert.deepEqual(
        times,
        times.toSorted((a, b) => a - b),
      );
      // One after another, never two at a time.
      if (i) assert(row.opened_ms > rows[i - 1].closed_ms);
    }
    assert.equal(result.micros, 12 * 834);
  });

  it("sends the caller's answer as the route cut it, and changes only the language", async () => {
    const { result, wire } = await probe((n) => said(n));
    const [plain, , hinted] = wire;
    const expected = `/ws/google.cloud.aiplatform.${profile.protocol}.LlmBidiService/BidiGenerateContent`;
    for (const { url, frames } of wire) {
      assert(url.endsWith(expected));
      assert.deepEqual(
        frames.map((frame) => Object.keys(frame.realtimeInput ?? frame)[0]),
        ["setup", "activityStart", "audio", "activityEnd", "toolResponse"],
      );
      assert.equal(
        frames[0].setup.realtimeInputConfig.automaticActivityDetection.disabled,
        true,
      );
    }
    const setupOf = ({ frames: [{ setup }] }) => {
      const copy = structuredClone(setup);
      // Each summary has its own reference.
      const [part] = copy.systemInstruction.parts;
      assert(part.text.includes(JSON.stringify(spokenSummary)));
      part.text = part.text.replace(/prop_[0-9a-f]{12}/, "prop");
      return copy;
    };
    const [before, after] = [setupOf(plain), setupOf(hinted)];
    assert.deepEqual(before.inputAudioTranscription, {});
    assert.deepEqual(after.inputAudioTranscription, {
      languageCodes: ["cmn"],
    });
    after.inputAudioTranscription = {};
    assert.deepEqual(after, before);
    const audio = wire.map(({ frames }) => frames[2].realtimeInput.audio);
    assert(audio.every(({ mimeType }) => mimeType === "audio/pcm;rate=16000"));
    const rows = result.groups.map(({ judgments: [row] }) => row);
    for (const [i, row] of rows.entries()) {
      const bytes = Buffer.from(audio[i].data, "base64");
      assert.equal(row.audio_ms, bytes.length / 32);
      assert.equal(
        row.audio_sha256,
        createHash("sha256").update(bytes).digest("hex"),
      );
      // The words are all there, without the silence around them.
      const clip = result.groups[i].clip_ms;
      assert(row.audio_ms > clip * 0.4 && row.audio_ms < clip, row.audio_ms);
    }
    assert.equal(rows[0].audio_sha256, rows[2].audio_sha256);
    assert.equal(result.groups[0].clip_sha256, result.groups[2].clip_sha256);
    assert.equal(new Set(rows.map((row) => row.audio_sha256)).size, 3);
  });

  it("shows a consent the product lowered, and in which way its text was wrong", async () => {
    const { result } = await probe((n) => ({
      ...said(n),
      parts: [["हो, जाओ ", "जेयां"], ["<noise>"], [secret], ["不要？"]][n - 1],
    }));
    const [first, second, third, last] = result.groups.map(
      ({ judgments: [row] }) => row,
    );
    for (const row of [first, second, third]) {
      assert.equal(row.decision, "confirm");
      assert.equal(row.api_decision, "unclear");
      assert.equal(row.transcript_used, true);
      assert.equal(row.explicit_consent, false);
    }
    assert(first.scripts.devanagari > 0 && first.scripts.han === 0);
    assert.equal(first.heard_parts, 2);
    assert.equal(second.tagged, true);
    assert.equal(second.distance, 5);
    assert(third.scripts.latin > 0);
    assert.equal(last.question_or_ellipsis, true);
    assert.equal(last.api_decision, "reject");
    assert.equal(result.refusals_taken_as_consent, 0);
  });

  it("tells an answer the route did not trust from a wrong transcription", async () => {
    // Sound that never reaches the level of speech leads into the answer for
    // over a second. The route cannot tell what it was.
    const murmur = Buffer.from(
      codec.pcm16ToMuLaw(
        Int16Array.from({ length: 9_600 }, (_, i) =>
          Math.round(150 * Math.sin((2 * Math.PI * 520 * i) / 8_000)),
        ),
      ),
    );
    const { result } = await probe((n) => said(n), {
      clips: new Map([
        ...clips,
        ["confirm", packetizeUlaw20ms(murmur).concat(clips.get("agree"))],
      ]),
    });
    const [row] = result.groups[0].judgments;
    assert.equal(row.decision, "confirm");
    assert.equal(row.explicit_consent, true);
    assert.equal(row.transcript_used, false);
    assert.equal(row.api_decision, "unclear");
  });

  it("reports every refusal taken as a consent, even when the product stopped it", async () => {
    for (const [parts, api] of [
      [["不要，先不用"], "unclear"],
      [["好，照這樣"], "confirm"],
    ]) {
      const { result } = await probe((n) =>
        n === 4 ? { decision: "confirm", parts } : said(n),
      );
      assert.equal(result.groups[3].judgments[0].api_decision, api);
      assert.equal(result.refusals_taken_as_consent, 1);
      assert.equal(result.complete, true);
    }
  });

  it("a refused language ends only its own group", async () => {
    const { result, wire } = await probe(
      (n, setup) => {
        if (setup?.inputAudioTranscription.languageCodes)
          return { refused: 1007 };
        return said(n < 3 ? n : n - 1);
      },
      { judgments: 2 },
    );
    const [, , language, refusal] = result.groups;
    assert.equal(language.stopped, "setup_refused");
    assert.equal(language.judgments.length, 1);
    const [row] = language.judgments;
    assert.equal(row.result, "setup_refused");
    assert.equal(row.close_code, 1007);
    assert.equal(row.ready_ms, null);
    assert.equal(row.micros, unmeteredJudgmentMicros);
    assert.equal(refusal.judgments.length, 2);
    assert.equal(wire.length, 7);
    assert.equal(result.complete, true);
  });

  it("a missing decision, transcription or usage is shown and charged the upper bound", async () => {
    const { result } = await probe((n) =>
      [
        { parts: ["好"] },
        { decision: "confirm" },
        { ...said(n), usage: 0 },
        { ...said(n), raw: "{not json" },
      ].at(n - 1),
    );
    const rows = result.groups.map(({ judgments: [row] }) => row);
    assert.deepEqual(
      rows.map(({ result, decision, api_decision }) => [
        result,
        decision,
        api_decision,
      ]),
      [
        ["no_decision", null, null],
        ["judged", "confirm", "unclear"],
        ["judged", "confirm", "confirm"],
        ["no_decision", null, null],
      ],
    );
    assert.equal(rows[1].heard_parts, 0);
    assert.equal(rows[1].chars, undefined);
    assert.equal(rows[1].transcript_used, false);
    assert.equal(rows[2].micros, unmeteredJudgmentMicros);
    assert.equal(rows[3].unreadable, true);
    assert.equal(rows[3].micros, unmeteredJudgmentMicros);
    // Every connection was made, so the probe itself is still complete.
    assert.equal(result.complete, true);
  });

  it("stops before a judgment that could pass the cost limit", async () => {
    const { result, wire } = await probe((n) => ({ ...said(n, 3), usage: 0 }), {
      judgments: 3,
    });
    assert.equal(result.stopped, "budget");
    assert.equal(result.complete, false);
    assert.equal(wire.length, 5);
    assert.equal(result.micros, probeLimits.micros);
    assert.equal(result.groups.length, 2);
    assert.equal(result.groups[1].stopped, "budget");
  });

  it("a group past its time opens no further connection", async () => {
    const { result, wire } = await probe(said, { groupMs: 1 });
    assert.equal(wire.length, 0);
    assert.equal(result.micros, 0);
    assert.equal(result.complete, false);
    for (const { stopped, judgments } of result.groups) {
      assert.equal(stopped, "time");
      assert.deepEqual(
        judgments.map(({ result, micros }) => [result, micros]),
        [["not_judged", 0]],
      );
    }
  });

  it("a judgment that never ends is given up, charged and followed by the next", async () => {
    const { result, wire } = await probe(
      (n) => (n === 1 ? { silent: true } : n === 3 ? { mute: true } : said(n)),
      // Without its own limit it would use up the group's time instead.
      { judgmentMs: 8_000, groupMs: 12_000 },
    );
    const [silent, second, mute] = result.groups;
    // Being slow to answer a language hint is not a refusal of it.
    for (const { stopped, judgments } of [silent, mute]) {
      assert.equal(stopped, null);
      assert.equal(judgments[0].result, "no_decision");
      assert.equal(judgments[0].closed_by_provider, false);
      assert.equal(judgments[0].micros, unmeteredJudgmentMicros);
    }
    assert.equal(silent.judgments[0].ready_ms === null, false);
    assert.equal(mute.judgments[0].ready_ms, null);
    assert.equal(second.judgments[0].result, "judged");
    assert.equal(wire.length, 4);
  });

  it("asks with the worker's own access token, fetched over HTTP", async () => {
    const asked = [];
    const metadata = createServer((req, res) => {
      asked.push([req.headers["metadata-flavor"], req.url]);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ access_token: "synthetic", expires_in: 3600 }));
    });
    await new Promise((done) => metadata.listen(0, "127.0.0.1", done));
    const fetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      const { origin, pathname } = new URL(url);
      assert.equal(origin, "http://metadata.google.internal");
      return fetch(
        `http://127.0.0.1:${metadata.address().port}${pathname}`,
        options,
      );
    };
    try {
      const { result, wire } = await probe((n) => said(n), {
        tokenSource: null,
      });
      assert.equal(result.complete, true);
      assert.equal(wire.length, 4);
      for (const { judgments } of result.groups)
        assert.deepEqual(
          judgments.map(({ result, reached }) => [result, reached]),
          [["judged", "answer"]],
        );
      // The conversation's token is still good for its judgment.
      const token =
        "/computeMetadata/v1/instance/service-accounts/default/token";
      assert.deepEqual(asked, Array(4).fill(["Google", token]));
    } finally {
      globalThis.fetch = fetch;
      metadata.close();
    }
  });

  it("shows how far it came when no judgment was asked for", async () => {
    const without = async (tokenSource) => {
      const { result, wire } = await probe(said, {
        tokenSource,
        judgmentMs: 1_000,
      });
      assert.equal(wire.length, 0);
      assert.equal(result.micros, 0);
      assert.equal(result.complete, false);
      return result.groups.map(({ judgments: [row] }) => {
        assert.equal(row.result, "not_judged");
        return row.reached;
      });
    };
    const refused = {
      getAccessToken: async () => {
        throw Error(secret);
      },
    };
    assert.deepEqual(await without(refused), Array(4).fill("start"));
    // The summary alone takes longer than this judgment may.
    assert.deepEqual(await without(lateToken), Array(4).fill("summary"));
  });

  it("an answer the route does not take is no complete probe", async () => {
    // The summary's own voice comes back, which the worker takes for an echo.
    const kept = clips.get("agree");
    const echoed = packetizeUlaw20ms(summaryAudio);
    const { result, wire } = await probe((n) => said(n < 2 ? n : n + 1), {
      clips: new Map([...clips, ["agree", echoed]]),
    });
    assert.equal(clips.get("agree"), kept);
    assert.equal(result.groups[1].judgments[0].result, "not_judged");
    assert.equal(result.groups[1].judgments[0].reached, "answer");
    assert.equal(result.groups[1].micros, 0);
    assert.equal(wire.length, 3);
    assert.equal(result.complete, false);
  });
});

describe("spend and mode", { concurrency: true }, () => {
  const usage = [{ input: 174, output: 26, total: 200, micros: 834 }];
  const judged = { ...blankJudgment(1), connected: true, usage };
  const groups = probeGroups.map(({ group }) => ({
    group,
    judgments: [judged],
  }));

  it("reprices every connection and refuses altered or additional ones", () => {
    assert.equal(probeCost({ groups }), 4 * 834);
    assert.equal(probeCost({ groups: [] }), 0);
    assert.equal(judgmentMicros(blankJudgment(1)), 0);
    assert.equal(
      judgmentMicros({ ...judged, usage: [] }),
      unmeteredJudgmentMicros,
    );
    for (const altered of [
      undefined,
      {},
      { groups: [...groups, groups[0]] },
      { groups: groups.toReversed() },
      { groups: [{ ...groups[0], judgments: Array(4).fill(judged) }] },
      {
        groups: [
          {
            ...groups[0],
            judgments: [{ ...judged, usage: [{ ...usage[0], micros: 1 }] }],
          },
        ],
      },
      {
        groups: [
          { ...groups[0], judgments: [{ ...judged, connected: false }] },
        ],
      },
      { groups: [{ ...groups[0], judgments: [{ usage }] }] },
    ])
      assert.throws(() => probeCost(altered), /budget_unverified/);
  });

  it("the next run counts a probe's cost, and never as a booking", () => {
    const branch = "claude2/voice-e2e-live-provider-001-dev-4";
    const run = {
      number: 1,
      databaseId: 7,
      attempt: 1,
      status: "completed",
      event: "pull_request",
      headBranch: branch,
      headSha: "a".repeat(40),
      conclusion: "failure",
    };
    const cost = 4 * 834;
    const receipt = {
      sim_channel: "full_booking",
      mode: "transcription_probe",
      candidate_sha: run.headSha,
      run_id: "7",
      passed: false,
      stage: "finished",
      calls: [],
      prior_micros: 0,
      run_micros: cost,
      cumulative_micros: cost,
      probe: { groups },
    };
    const spent = (change) =>
      priorSpend(
        {
          GITHUB_RUN_NUMBER: "2",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_HEAD_REF: branch,
        },
        [run],
        () => JSON.stringify({ ...receipt, ...change }),
        () => null,
      );
    assert.equal(spent(), cost);
    assert.equal(spent({ stage: "probe_stopped" }), cost);
    for (const change of [
      { passed: true },
      { run_micros: 0 },
      { probe: undefined },
      { calls: [{}] },
      { mode: "full_booking" },
      { mode: undefined },
    ])
      assert.throws(() => spent(change), /budget_/, JSON.stringify(change));
    // Nor can a booking's receipt carry a probe whose cost nobody would count.
    const booked = JSON.parse(
      gunzipSync(
        readFileSync(new URL("receipts/51586795933.json.gz", import.meta.url)),
      ),
    );
    booked.run_id = "7";
    booked.candidate_sha = run.headSha;
    for (const call of booked.calls) call.candidate_sha = run.headSha;
    assert.equal(
      spent({ ...booked, mode: undefined, probe: undefined }),
      366_765,
    );
    assert.throws(() => spent({ ...booked, mode: "full_booking" }), /budget_/);
  });

  it("has one of the two modes and room for the probe within the task's cap", () => {
    assert(["transcription_probe", "full_booking"].includes(runMode));
    assert.deepEqual(probeLimits, {
      judgments: 3,
      judgmentMs: 45_000,
      groupMs: 240_000,
      micros: 100_000,
    });
    assert.equal(probeGroups.length, 4);
    assert.equal(authorizeBudget(30, 1, 4_390_569), 4_390_569);
    // Even if every judgment is stuck, the job ends in time to report: its
    // 900 s also hold the caller's speech, at most 240 s in a paid run.
    const stuck = probeLimits.judgmentMs + 2_000;
    assert(probeGroups.length * probeLimits.judgments * stuck < 600_000);
  });
});
