// The transcription probe against the production route in real time. Only the
// provider's socket is a stand-in. No network, model, database or cost.
// VOICE_CLIPS may name a directory with the real A.confirm.ulaw, A.reject.ulaw,
// B.confirm.ulaw, B.reject.ulaw and the summary.ulaw they answer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { before, describe, it } from "node:test";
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
import {
  DEV4_CASES,
  DEV4_TASK_MAX_BUDGET_USD,
  authorizeBudget,
  callerVoices,
  judgmentMicros,
  liveRates,
  newerModel,
  phrases,
  probeCost,
  probeGroups,
  probeLimits,
  probeSpeech,
  profile,
  runMode,
  unmeteredJudgmentMicros,
  usageSample,
} from "./policy.mjs";
import { priorSpend } from "./prior-spend.mjs";
import {
  blankJudgment,
  cutAnswer,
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
const pitches = {
  A: { confirm: 311, reject: 419, affirm: 367 },
  B: { confirm: 349, reject: 467 },
};
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const clips = Object.fromEntries(
  Object.entries(probeSpeech).map(([voice, branches]) => [
    voice,
    new Map(
      branches.map((branch) => [
        branch,
        {
          frames: packetizeUlaw20ms(
            folder && branch !== "affirm"
              ? readFileSync(`${folder}/${voice}.${branch}.ulaw`)
              : Buffer.concat([
                  Buffer.alloc(960, 0xff),
                  tones(1.2, pitches[voice][branch]),
                  Buffer.alloc(3_200, 0xff),
                ]),
          ),
          sentSha256: null,
        },
      ]),
    ),
  ]),
);
const summaryAudio =
  folder && existsSync(`${folder}/summary.ulaw`)
    ? readFileSync(`${folder}/summary.ulaw`)
    : tones(1, 173);
const wav = encodeWavPcm16(ulawToPcm16Le(summaryAudio));
const secret = "PRIVATE_WORDS_OF_THE_CALLER";
// No access token comes at once. Run 29 opened its conversation before the
// token was there, so not one of its judgments was ever asked for.
const lateToken = { getAccessToken: () => sleep(20, "synthetic") };

// The provider's side of every judgment. `reply(n, setup)` says what the nth
// one does: a decision with its transcription parts, frames that follow the
// decision at once, or a refusal of the setup, the start or the handshake.
async function probe(
  reply,
  {
    clips: spoken = clips,
    tokenSource = lateToken,
    uptime = () => 0,
    ...limits
  } = {},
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
      const { unopened } = reply(this.n) ?? {};
      if (unopened) this.readyState = 0;
      // Node reports a refused handshake as an error, without any close.
      setImmediate(() =>
        this.dispatchEvent(new Event(unopened ? "error" : "open")),
      );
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
      const { refused, on = "setup" } = answer;
      if (refused && (frame[on] ?? frame.realtimeInput?.[on]))
        setImmediate(() => this.end(refused));
      else if (frame.setup && !answer.mute)
        setImmediate(() => this.frame({ setupComplete: {} }));
      if (frame.realtimeInput?.activityEnd && !answer.silent)
        setTimeout(() => this.answer(answer), 50);
    }
    answer({ decision, parts = [], usage = 174, raw, ref, beside, next = [] }) {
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
                args: { proposal_ref: ref ?? proposal_ref, decision },
              },
              ...(beside ? [beside] : []),
            ],
          },
        });
      for (const frame of next) this.frame(frame);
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
      const { readyState } = this;
      if (readyState === 3) return;
      this.readyState = 3;
      this.judgment.closed = true;
      if (!readyState) return;
      const event = new Event("close");
      event.code = code;
      this.dispatchEvent(event);
    }
  }
  const result = {};
  await probeTranscription(result, {
    clips: spoken,
    wav,
    Socket: Vertex,
    // null leaves the token to the worker's own source, as in the paid job.
    ...(tokenSource ? { tokenSource } : {}),
    uptime,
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
    parts: [...phrases[branch]],
  };
};
const rowsOf = ({ groups }) => groups.flatMap(({ judgments }) => judgments);
// For what the model makes no difference to. The newer one is refused, so its
// groups end with that single connection.
const older = (reply) => (n, setup) =>
  setup?.model.endsWith("/" + newerModel) ? { refused: 1007 } : reply(n);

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
    const said = phrases.confirm;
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

  it("only the consents are ones the product accepts, in either form of the characters", () => {
    const simplified = {
      confirm: "好，照这样",
      reject: "不要，先不用",
      affirm: "对，没错",
    };
    assert.deepEqual(Object.keys(simplified), probeSpeech.A);
    for (const branch of probeSpeech.A) {
      const phrase = phrases[branch];
      assert.equal(consent.isExplicitConsent(phrase), branch !== "reject");
      // A provider may write either form of the same words.
      assert.equal(describeHeard(simplified[branch], phrase).distance, 0);
    }
  });
});

const none = {
  tool_call: 0,
  tool_call_cancellation: 0,
  interrupted: 0,
  go_away: 0,
  turn_complete: 0,
};

// In real time. More at once would make them wait for each other, and the
// worker would then cut the answers differently.
describe("judgments through the production route", { concurrency: 3 }, () => {
  // As in the job: what the worker cuts is checked before it is ever sent.
  before(async () => {
    const all = Object.values(clips).flatMap((voice) => [...voice]);
    const next = async () => {
      for (let one; (one = all.shift()); ) {
        const [branch, clip] = one;
        const sent = await cutAnswer(clip.frames, phrases[branch], wav);
        clip.sentSha256 = sha(sent);
      }
    };
    await Promise.all([next(), next(), next()]);
  });

  it("runs all groups in order and keeps only fixed fields", async () => {
    const { result, wire } = await probe((n) => said(n, 2), { judgments: 2 });
    assert.equal(result.complete, true);
    assert.equal(result.stopped, null);
    assert.equal(result.refusals_taken_as_consent, 0);
    assert.equal(wire.length, 16);
    assert.deepEqual(
      result.groups.map((entry) => [
        entry.group,
        entry.model,
        entry.silence_ms,
        entry.voice,
        entry.language_codes,
      ]),
      probeGroups.map((planned) => [
        planned.group,
        planned.model,
        0,
        planned.voice,
        planned.languageCodes,
      ]),
    );
    const rows = rowsOf(result);
    for (const [i, row] of rows.entries()) {
      const { branch, model } = groupOf(i + 1, 2);
      const refusal = branch === "reject";
      assert.equal(row.attempt, (i % 2) + 1);
      assert.equal(row.model, model);
      assert.equal(row.result, "judged");
      assert.equal(row.decision, refusal ? "reject" : "confirm");
      assert.equal(row.api_decision, row.decision);
      assert.equal(row.proposal_ref_matches, true);
      // The product reads the text only for a consent.
      assert.equal(row.transcript_used, refusal ? null : true);
      assert.equal(row.explicit_consent, !refusal);
      assert.equal(row.chars, [...phrases[branch]].length);
      assert.equal(row.heard_parts, row.chars);
      assert.equal(row.finished, true);
      assert.equal(row.distance, 0);
      assert.equal(row.micros, 834);
      assert.equal(row.close_code, 1000);
      assert.equal(row.closed_by_provider, false);
      assert.equal(row.audio_checked, true);
      assert.equal(row.sent_ms, row.audio_ms);
      const { ms, ...after } = row.after_decision;
      assert.deepEqual(after, { ...none, turn_complete: 1 });
      assert.deepEqual(
        ms.map(([name, at]) => [name, at >= 0 && at < 100]),
        [["turn_complete", true]],
      );
      assert.deepEqual(row.before_decision, none);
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
    assert.equal(result.micros, 16 * 834);
  });

  it("sends the caller's answer as the route cut it, and changes only model and language", async () => {
    const { result, wire } = await probe((n) => said(n));
    const expected = `/ws/google.cloud.aiplatform.${profile.protocol}.LlmBidiService/BidiGenerateContent`;
    const setups = wire.map(({ url, frames }, i) => {
      assert(url.startsWith(`wss://${profile.region}-aiplatform.`));
      assert(url.endsWith(expected));
      assert.deepEqual(
        frames.map((frame) => Object.keys(frame.realtimeInput ?? frame)[0]),
        ["setup", "activityStart", "audio", "activityEnd", "toolResponse"],
      );
      const { model, inputAudioTranscription, ...rest } = structuredClone(
        frames[0].setup,
      );
      const planned = probeGroups[i];
      assert.equal(
        model,
        `projects/${profile.project}/locations/${profile.region}/publishers/google/models/${planned.model}`,
      );
      assert.deepEqual(
        inputAudioTranscription,
        planned.languageCodes.length ? { languageCodes: ["cmn"] } : {},
      );
      assert.equal(
        rest.realtimeInputConfig.automaticActivityDetection.disabled,
        true,
      );
      // Each summary has its own reference.
      const [part] = rest.systemInstruction.parts;
      assert(part.text.includes(JSON.stringify(spokenSummary)));
      part.text = part.text.replace(/prop_[0-9a-f]{12}/, "prop");
      return rest;
    });
    for (const setup of setups) assert.deepEqual(setup, setups[0]);
    const rows = rowsOf(result);
    const cuts = rows.map((row, i) => {
      const { data, mimeType } = wire[i].frames[2].realtimeInput.audio;
      assert.equal(mimeType, "audio/pcm;rate=16000");
      const bytes = Buffer.from(data, "base64");
      const { voice, branch } = probeGroups[i];
      const digest = clips[voice].get(branch).sentSha256;
      assert.deepEqual(
        [sha(bytes), row.audio_sha256, row.sent_sha256],
        [digest, digest, digest],
      );
      assert.deepEqual(
        [row.audio_ms, row.sent_ms],
        [bytes.length / 32, bytes.length / 32],
      );
      // The words are all there, without the silence around them.
      const clip = result.groups[i].clip_ms;
      assert(row.audio_ms > clip * 0.4 && row.audio_ms < clip, row.audio_ms);
      return row.audio_sha256;
    });
    const [yes, no, otherYes, otherNo, ...rest] = cuts;
    assert.deepEqual(rest, [yes, no, yes, no]);
    assert.equal(new Set([yes, no, otherYes, otherNo]).size, 4);
  });

  it("does not send an answer that was cut in another way than when it was checked", async () => {
    const other = new Map(clips.A).set("confirm", {
      ...clips.A.get("confirm"),
      sentSha256: clips.B.get("confirm").sentSha256,
    });
    const { result, wire } = await probe((n) => said(n), {
      clips: { ...clips, A: other },
    });
    const rows = rowsOf(result);
    for (const [i, row] of rows.entries()) {
      const { voice, branch } = probeGroups[i];
      const unknown = voice === "A" && branch === "confirm";
      const sent = wire[i].frames.map(
        (frame) => Object.keys(frame.realtimeInput ?? frame)[0],
      );
      assert.equal(row.result, unknown ? "audio_not_checked" : "judged");
      assert.equal(row.audio_checked, !unknown);
      assert.equal(sent.includes("audio"), !unknown);
      if (!unknown) continue;
      assert.equal(row.audio_sha256, clips.A.get("confirm").sentSha256);
      assert.equal(row.sent_sha256, null);
      assert.equal(row.api_decision, null);
      assert.equal(row.micros, unmeteredJudgmentMicros);
      // At once, not when the worker's own 10 s for a judgment are over.
      assert(row.closed_ms - row.opened_ms < 5_000);
    }
    assert.equal(result.complete, false);
  });

  it("the check itself takes no answer that the route does not take", async () => {
    // The summary's own voice comes back, which the worker takes for an echo.
    const echo = packetizeUlaw20ms(summaryAudio);
    assert.equal(await cutAnswer(echo, phrases.confirm, wav), null);
  });

  it("shows a consent the product lowered, and in which way its text was wrong", async () => {
    const { result } = await probe(
      older((n) => ({
        ...said(n),
        parts: [
          ["हो, जाओ ", "जेयां"],
          ["不要？"],
          ["<noise>"],
          ["不要"],
          [secret],
          ["不要"],
        ][n - 1],
      })),
    );
    const [first, refusal, tagged, , last] = rowsOf(result);
    for (const row of [first, tagged, last]) {
      assert.equal(row.decision, "confirm");
      assert.equal(row.api_decision, "unclear");
      assert.equal(row.transcript_used, true);
      assert.equal(row.explicit_consent, false);
    }
    assert(first.scripts.devanagari > 0 && first.scripts.han === 0);
    assert.equal(first.heard_parts, 2);
    assert.equal(tagged.tagged, true);
    assert.equal(tagged.distance, 4);
    assert(last.scripts.latin > 0);
    assert.equal(refusal.question_or_ellipsis, true);
    assert.equal(refusal.api_decision, "reject");
    assert.equal(result.refusals_taken_as_consent, 0);
  });

  it("shows what followed the decision when the worker gave it up, with its usage", async () => {
    const call = (args) => ({ id: "2", name: "respond_to_confirmation", args });
    const followed = [
      [{ toolCall: { functionCalls: [call({ decision: "reject" })] } }],
      [{ toolCallCancellation: { ids: ["d"] } }],
      [{ serverContent: { interrupted: true } }],
      [{ goAway: { timeLeft: "1s" } }],
    ];
    const { result, wire } = await probe(
      older((n) => ({ ...said(n), next: followed[n - 1] })),
    );
    const names = Object.keys(none);
    for (const [i, row] of rowsOf(result).slice(0, 4).entries()) {
      assert.equal(row.result, "judged");
      const { ms, ...counts } = row.after_decision;
      assert.deepEqual(counts, { ...none, [names[i]]: 1, turn_complete: 1 });
      assert.deepEqual(
        ms.map(([name]) => name),
        [names[i], "turn_complete"],
      );
      // The worker was gone, and still nothing had to be charged unseen.
      assert.equal(row.closed_by_provider, false);
      assert(row.closed_ms - row.decision_ms < 50);
      assert.equal(row.micros, 834);
      // Nothing was answered, so the provider began no further turn.
      assert.equal(wire[i].frames.length, 4);
    }
  });

  it("counts a second call beside the first, a wrong proposal and what came before", async () => {
    const beside = { id: "2", name: "respond_to_confirmation", args: {} };
    const { result } = await probe(
      older(
        (n) =>
          [
            { ...said(1), beside },
            { ...said(2), ref: "prop_000000000000" },
            { raw: { goAway: {} }, ...said(3) },
            // More of them than there is room for.
            {
              ...said(4),
              next: Array(7).fill({ serverContent: { interrupted: true } }),
            },
          ][n - 1] ?? said(n),
      ),
    );
    const [two, wrong, early, many] = rowsOf(result);
    assert.equal(two.after_decision.tool_call, 1);
    assert.deepEqual(two.after_decision.ms[0], ["tool_call", 0]);
    assert.equal(two.proposal_ref_matches, true);
    assert.equal(wrong.proposal_ref_matches, false);
    assert.equal(wrong.after_decision.tool_call, 0);
    assert.deepEqual(early.before_decision, { ...none, go_away: 1 });
    assert.equal(many.after_decision.interrupted, 7);
    assert.equal(many.after_decision.ms.length, 5);
  });

  it("gives up waiting for the usage of an answer the worker left, and reads around a wrong one", async () => {
    const { result } = await probe(
      older((n) =>
        n === 1
          ? { ...said(1), usage: 0, next: [{ goAway: {} }] }
          : { ...said(n), usage: n === 3 ? -1 : 174 },
      ),
    );
    const [row, next, wrong] = rowsOf(result);
    // The same frame ends the turn.
    assert.equal(wrong.unreadable, true);
    assert.equal(wrong.after_decision.turn_complete, 1);
    assert.equal(wrong.api_decision, "confirm");
    assert.equal(wrong.micros, unmeteredJudgmentMicros);
    assert.equal(row.micros, unmeteredJudgmentMicros);
    assert.equal(row.close_code, 1000);
    // Not for the whole time a judgment may take.
    assert(next.opened_ms - row.closed_ms < 8_000);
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
    const { frames } = clips.A.get("affirm");
    const unsure = { frames: packetizeUlaw20ms(murmur).concat(frames) };
    unsure.sentSha256 = sha(
      await cutAnswer(unsure.frames, phrases.confirm, wav),
    );
    const { result } = await probe(older(said), {
      clips: { ...clips, A: new Map(clips.A).set("confirm", unsure) },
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
      const { result } = await probe(
        older((n) => (n === 2 ? { decision: "confirm", parts } : said(n))),
      );
      assert.equal(result.groups[1].judgments[0].api_decision, api);
      assert.equal(result.refusals_taken_as_consent, 1);
      assert.equal(result.complete, true);
    }
  });

  it("a refused language ends only its own group", async () => {
    const { result, wire } = await probe((n) =>
      n <= 3 ? { refused: 1007 } : said(n),
    );
    for (const { stopped, judgments } of result.groups.slice(0, 3)) {
      assert.equal(stopped, "setup_refused");
      const [row] = judgments;
      assert.equal(row.result, "setup_refused");
      assert.equal(row.close_code, 1007);
      assert.equal(row.ready_ms, null);
      assert.equal(row.micros, unmeteredJudgmentMicros);
    }
    for (const { stopped, judgments } of result.groups.slice(3)) {
      assert.equal(stopped, null);
      assert.equal(judgments[0].result, "judged");
    }
    assert.equal(wire.length, 8);
    assert.equal(result.complete, true);
  });

  it("a refused newer model is asked once, for its setup or for the manual start", async () => {
    await Promise.all(
      ["setup", "activityStart"].map(async (on) => {
        const { result, wire } = await probe((n) =>
          n === 7 ? { refused: 1008, on } : said(n),
        );
        assert.equal(wire.length, 7);
        const [first, ...others] = result.groups.slice(6);
        assert.equal(others.length, 1);
        assert.equal(first.stopped, "setup_refused");
        const [row] = first.judgments;
        assert.equal(row.result, "setup_refused");
        assert.equal(row.close_code, 1008);
        assert.equal(row.ready_ms === null, on === "setup");
        for (const { model, stopped, judgments, micros } of others) {
          assert.equal(model, newerModel);
          assert.equal(stopped, "model_refused");
          assert.deepEqual(judgments, []);
          assert.equal(micros, 0);
        }
        assert.equal(result.complete, true);
        assert.equal(result.micros, 6 * 834 + unmeteredJudgmentMicros);
      }),
    );
  });

  it("without such a code the newer model is left after a whole group, not before", async () => {
    // One lost connection, then answers as usual. A refusal for each group of
    // the older model saves time here.
    const { result, wire } = await probe(
      (n) =>
        n < 7 ? { refused: 1007 } : n === 7 ? { refused: 1011 } : said(7),
      { judgments: 2, micros: 1_000_000 },
    );
    assert.deepEqual(
      result.groups
        .slice(6)
        .map(({ stopped, judgments }) => [
          stopped,
          judgments.map(({ result }) => result),
        ]),
      [
        [null, ["no_decision", "judged"]],
        [null, ["judged", "judged"]],
      ],
    );
    assert.equal(wire.length, 10);
    assert.equal(result.complete, true);
  });

  it("a handshake turned down in a whole group leaves the newer model", async () => {
    const { result, wire } = await probe((n) =>
      n > 6 ? { unopened: true } : said(n),
    );
    const [consented, refused] = result.groups.slice(6);
    const [row] = consented.judgments;
    assert.equal(row.result, "no_decision");
    assert.equal(row.closed_by_provider, true);
    assert.equal(row.close_code, null);
    assert(row.closed_ms - row.opened_ms < 1_000);
    assert.equal(refused.stopped, "model_refused");
    assert.equal(wire.length, 7);
  });

  it("a missing decision, transcription or usage is shown and charged the upper bound", async () => {
    const { result } = await probe(
      older(
        (n) =>
          [
            { parts: ["好"] },
            { decision: "confirm" },
            { ...said(n), usage: 0 },
            { ...said(n), raw: "{not json" },
          ][n - 1] ?? said(n),
      ),
    );
    const rows = rowsOf(result);
    assert.deepEqual(
      rows
        .slice(0, 4)
        .map(({ result, decision, api_decision }) => [
          result,
          decision,
          api_decision,
        ]),
      [
        ["no_decision", null, null],
        ["judged", "confirm", "unclear"],
        ["judged", "confirm", "confirm"],
        // The worker had left before this one came.
        ["no_decision", "reject", null],
      ],
    );
    assert.equal(rows[1].heard_parts, 0);
    assert.equal(rows[1].chars, undefined);
    assert.equal(rows[1].transcript_used, false);
    assert.equal(rows[2].micros, unmeteredJudgmentMicros);
    assert.equal(rows[3].unreadable, true);
    assert.equal(rows[3].decision_unread, true);
    assert.equal(rows[3].micros, 834 + unmeteredJudgmentMicros);
    assert(rows.slice(0, 3).every((row) => !row.decision_unread));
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

  it("a group past its time opens no further connection, nor one past the job's", async () => {
    for (const change of [{ groupMs: 1 }, { uptime: () => 900_000 }]) {
      const { result, wire } = await probe(said, change);
      assert.equal(wire.length, 0);
      assert.equal(result.micros, 0);
      assert.equal(result.complete, false);
      assert.equal(result.groups.length, 8);
      for (const { stopped, judgments } of result.groups) {
        assert.equal(stopped, "time");
        assert.deepEqual(
          judgments.map(({ result, micros }) => [result, micros]),
          [["not_judged", 0]],
        );
      }
    }
  });

  it("a judgment that never ends is given up, charged and followed by the next", async () => {
    const { result, wire } = await probe(
      older((n) =>
        n === 1 ? { silent: true } : n === 3 ? { mute: true } : said(n),
      ),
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
    assert.equal(wire.length, 7);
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
      assert.equal(wire.length, 8);
      for (const { judgments } of result.groups)
        assert.deepEqual(
          judgments.map(({ result, reached }) => [result, reached]),
          [["judged", "answer"]],
        );
      // The conversation's token is still good for its judgment.
      const token =
        "/computeMetadata/v1/instance/service-accounts/default/token";
      assert.deepEqual(asked, Array(8).fill(["Google", token]));
    } finally {
      globalThis.fetch = fetch;
      metadata.close();
    }
  });

  it("shows how far it came when no judgment was asked for", async () => {
    const without = async (tokenSource) => {
      const { result, wire } = await probe(said, {
        tokenSource,
        judgmentMs: 700,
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
    assert.deepEqual(await without(refused), Array(8).fill("start"));
    // The summary alone takes longer than this judgment may.
    assert.deepEqual(await without(lateToken), Array(8).fill("summary"));
  });

  it("an answer the route does not take is no complete probe", async () => {
    // The summary's own voice comes back, which the worker takes for an echo.
    const frames = packetizeUlaw20ms(summaryAudio);
    const echoed = new Map(clips.B).set("confirm", { frames });
    const { result, wire } = await probe(
      older((n) => said(n < 3 ? n : n + 1)),
      { clips: { ...clips, B: echoed } },
    );
    assert.equal(result.groups[2].judgments[0].result, "not_judged");
    assert.equal(result.groups[2].judgments[0].reached, "answer");
    assert.equal(result.groups[2].micros, 0);
    assert.equal(wire.length, 6);
    assert.equal(result.complete, false);
  });
});

describe("spend and mode", { concurrency: true }, () => {
  const usage = [{ input: 174, output: 26, total: 200, micros: 834 }];
  const judged = { ...blankJudgment(1), connected: true, usage };
  const groups = probeGroups.map(({ group, model }) => ({
    group,
    model,
    judgments: [{ ...judged, model }],
  }));
  const saved = (id) =>
    JSON.parse(
      gunzipSync(
        readFileSync(new URL(`receipts/${id}.json.gz`, import.meta.url)),
      ),
    );

  it("reprices every connection and refuses altered or additional ones", () => {
    assert.equal(probeCost({ groups }), 8 * 834);
    assert.equal(probeCost({ groups: [] }), 0);
    assert.equal(judgmentMicros(blankJudgment(1)), 0);
    assert.equal(
      judgmentMicros({ ...judged, usage: [] }),
      unmeteredJudgmentMicros,
    );
    const [first] = groups;
    const [row] = first.judgments;
    const one = (change) => ({
      groups: [{ ...first, judgments: [{ ...row, ...change }] }],
    });
    assert.equal(probeCost(one({})), 834);
    for (const altered of [
      undefined,
      {},
      { groups: [...groups, groups[0]] },
      { groups: groups.toReversed() },
      { groups: [{ ...first, judgments: Array(4).fill(row) }] },
      one({ usage: [{ ...usage[0], micros: 1 }] }),
      one({ connected: false }),
      { groups: [{ ...first, judgments: [{ usage }] }] },
      // Every group and every judgment has the model its price goes by.
      one({ model: undefined }),
      one({ model: newerModel }),
      { groups: [{ ...first, model: newerModel }] },
      // Even a whole group may not pass for the other model's.
      {
        groups: [
          {
            ...first,
            model: newerModel,
            judgments: [{ ...row, model: newerModel }],
          },
        ],
      },
      { groups: [{ ...first, model: "toString" }] },
    ])
      assert.throws(() => probeCost(altered), /budget_unverified/);
  });

  it("prices the newer model at its own rates, and an unmetered judgment above both", () => {
    // Vertex price list of 2026-12-24, USD per million tokens of audio.
    assert.deepEqual(liveRates, {
      "gemini-live-2.5-flash-native-audio": { input: 3, output: 12 },
      "gemini-3.8-live": { input: 3, output: 12 },
    });
    const counted = { promptTokenCount: 174, totalTokenCount: 200 };
    for (const [model, { input, output }] of Object.entries(liveRates)) {
      assert.equal(
        usageSample(counted, model).micros,
        174 * input + 26 * output,
      );
      // At most 4,000 tokens in and ten seconds of audio out.
      assert(4_000 * input + 320 * output <= unmeteredJudgmentMicros);
    }
    for (const model of ["gemini-3.8-live-preview", "toString", null])
      assert.throws(() => usageSample(counted, model), /pricing_invalid/);
  });

  it("still prices the three earlier probes by their own groups", () => {
    for (const [id, micros] of [
      [51619135807, 0],
      [51628936344, 29_417],
      [51640650761, 42_099],
    ]) {
      const { probe } = saved(id);
      assert.equal(probeCost(probe), micros);
      probe.groups[1].group = probeGroups[1].group;
      assert.throws(() => probeCost(probe), /budget_unverified/);
    }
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
    const cost = 8 * 834;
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
    const booked = saved(51586795933);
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
      groupMs: 90_000,
      endMs: 840_000,
      micros: 100_000,
    });
    // As the Supervisor listed them for run 32, in this order.
    const [older, newer] = Object.keys(liveRates);
    const [yes, no] = ["好，照這樣", "不要，先不用"];
    assert.deepEqual(
      probeGroups.map(({ model, languageCodes, voice, branch }) => [
        model,
        languageCodes,
        voice,
        phrases[branch],
      ]),
      [
        [older, [], "A", yes],
        [older, [], "A", no],
        [older, [], "B", yes],
        [older, [], "B", no],
        [older, ["cmn"], "A", yes],
        [older, ["cmn"], "A", no],
        [newer, ["cmn"], "A", yes],
        [newer, ["cmn"], "A", no],
      ],
    );
    for (const { voice, branch } of probeGroups)
      assert(probeSpeech[voice].includes(branch));
    assert.notEqual(callerVoices.A, callerVoices.B);
    assert.equal(
      authorizeBudget(32, 1, 4_462_085, {
        maxBudgetUsd: DEV4_TASK_MAX_BUDGET_USD,
        callCount: DEV4_CASES.length,
      }),
      4_462_085,
    );
    assert.equal(authorizeBudget(35, 1, 0), 0);
    // Even with all groups at their limit the job ends in time to report. A
    // connection may take 2 s more to close.
    const { groupMs, endMs, judgmentMs } = probeLimits;
    assert(probeGroups.length * (groupMs + 2_000) < 740_000);
    assert(endMs + 2_000 < 900_000);
    // One stuck judgment leaves time for the two others of its group.
    assert(judgmentMs + 2 * 19_000 < groupMs);
  });
});
