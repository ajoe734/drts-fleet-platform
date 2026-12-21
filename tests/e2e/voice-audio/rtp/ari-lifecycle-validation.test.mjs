import assert from "node:assert/strict";
import { test } from "node:test";
import { manifestSha256 } from "../evidence/format.mjs";
import { fixture } from "./capture-window-validation.test.mjs";
import { buildTrackEvidence } from "./track-evidence.mjs";

// Keep the seven-packet capture, counters and controlled objects fixed.
// The SIP call ends at 900 ms, with bridge join at 12 and ExternalMedia at 11.
for (const [name, ari, inviteMs = 0] of [
  ["channel ends before hangup", { channelEndedMs: 899 }],
  ["ExternalMedia starts at hangup", { externalMediaStartedMs: 900 }],
  ["bridge joins at hangup", { bridgeJoinedMs: 900 }],
  ["channel starts before INVITE", { channelStartedMs: 5 }, 6],
  ["channel starts after both events", { channelStartedMs: 14 }],
  ["only ExternalMedia precedes channel start", { channelStartedMs: 12 }],
  [
    "only bridge join precedes channel start",
    { channelStartedMs: 13, externalMediaStartedMs: 13 },
  ],
]) {
  test(`rejects invalid ARI timing when ${name}`, () => {
    const input = fixture();
    input.sip.inviteMs = inviteMs;
    Object.assign(input.ari, ari);
    assert.throws(() => buildTrackEvidence(input), {
      path: "ari",
      code: "invalid_ari_lifecycle",
    });
  });
}

test("ARI timing precedes WAV projection and interrupt selection", () => {
  const input = fixture();
  input.ari.channelEndedMs = 899;
  input.media.caller.wav = input.media.assistant.wav;
  assert.throws(() => buildTrackEvidence({ ...input, interruptSelector: {} }), {
    path: "ari",
    code: "invalid_ari_lifecycle",
  });
});

test("SIP timing errors still take precedence over ARI timing", () => {
  const input = fixture();
  input.sip.inviteMs = input.sip.answeredMs + 1;
  assert.throws(() => buildTrackEvidence(input), {
    path: "sip",
    code: "invalid_sip_lifecycle",
  });
});

for (const [name, ari, inviteMs = 0] of [
  ["channel ends at hangup", { channelEndedMs: 900 }],
  ["ExternalMedia starts after bridge join", { externalMediaStartedMs: 899 }],
  ["ExternalMedia starts before bridge join", { channelStartedMs: 11 }],
  [
    "INVITE, answer, channel start, bridge join and ExternalMedia coincide",
    { channelStartedMs: 10, bridgeJoinedMs: 10, externalMediaStartedMs: 10 },
    10,
  ],
]) {
  test(`preserves the full media digest when ${name}`, () => {
    const input = fixture();
    input.sip.inviteMs = inviteMs;
    Object.assign(input.ari, ari);
    assert.equal(
      manifestSha256(buildTrackEvidence(input)),
      "6088e27c89a0303acd602fed49db6ea8b37fc5775cc066cc3d4f57f3b7771bf2",
    );
  });
}
