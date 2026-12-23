import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan, loadSmokePlan } from "./smoke-plan.mjs";

const scopeError = {
  message: "invalid_provider_fault_scope:provider_api_fault",
};
const formal = loadCaseMap();

test("the formal D2 environment selects ten ordered not_run steps", () => {
  const plan = buildSmokePlan(formal);
  assert.equal(plan.length, 10);
  assert.deepEqual(plan, loadSmokePlan());
  for (const [index, step] of plan.entries()) {
    assert.equal(step.order, index + 1);
    assert.equal(step.id, formal.smoke[index].id);
    assert.equal(step.execution_status, "not_run");
  }
});

function rejects(reason, change) {
  test(`D2 environment rejects ${reason}`, () => {
    const input = loadCaseMap();
    change(input.d2_profile, input);
    assert.throws(() => buildSmokePlan(input), scopeError);
  });
}

function inheritField(object, key) {
  Object.setPrototypeOf(object, { [key]: object[key] });
  delete object[key];
}

rejects("a missing profile", (_, input) => {
  delete input.d2_profile;
});
rejects("an inherited profile", (_, input) => {
  inheritField(input, "d2_profile");
});
rejects("an array carrying the profile", (profile, input) => {
  input.d2_profile = Object.assign([], profile);
});

for (const field of Object.keys(formal.d2_profile)) {
  rejects(`missing ${field}`, (profile) => {
    delete profile[field];
  });
  rejects(`inherited ${field}`, (profile) => {
    inheritField(profile, field);
  });
  rejects(`null ${field}`, (profile) => {
    profile[field] = null;
  });
  rejects(`array-wrapped ${field}`, (profile) => {
    profile[field] = [profile[field]];
  });
}

for (const [field, value] of [
  ["evidence_class", "D2_deterministic_media_only"],
  ["input", "unapproved_wav"],
  ["sip", "synthetic_peer"],
  ["capture", "mixed_rtp_wav"],
  ["worker", "test_worker"],
  ["provider", "deterministic_provider"],
  ["database", "in_memory"],
  ["carrier_pstn_required", true],
  ["carrier_pstn_required", "false"],
  ["carrier_pstn_required", 0],
  ["dispatch_supply_when_needed", "shared_drivers_and_vehicles"],
  ["transcoding_evidence", formal.d2_profile.transcoding_evidence.join(",")],
]) {
  rejects(`${field} set to ${JSON.stringify(value)}`, (profile) => {
    profile[field] = value;
  });
}

rejects("an array carrying the RTP fields", (profile) => {
  profile.rtp = Object.assign([], profile.rtp);
});
for (const [field, wrong] of [
  ["codec", "PCMA"],
  ["clock_hz", 16000],
  ["channels", 2],
  ["packetization_ms", 40],
]) {
  rejects(`missing rtp.${field}`, ({ rtp }) => {
    delete rtp[field];
  });
  rejects(`inherited rtp.${field}`, ({ rtp }) => {
    inheritField(rtp, field);
  });
  rejects(`mistyped rtp.${field}`, ({ rtp }) => {
    rtp[field] = field === "codec" ? [rtp[field]] : String(rtp[field]);
  });
  rejects(`rtp.${field} set to ${wrong}`, ({ rtp }) => {
    rtp[field] = wrong;
  });
}

const evidence = formal.d2_profile.transcoding_evidence;
for (const [index, name] of evidence.entries()) {
  rejects(`removing ${name}`, ({ transcoding_evidence }) => {
    transcoding_evidence.splice(index, 1);
  });
  rejects(`replacing ${name} with a duplicate`, ({ transcoding_evidence }) => {
    transcoding_evidence[index] = evidence[(index + 1) % evidence.length];
  });
  rejects(`a hole at ${name}`, ({ transcoding_evidence }) => {
    delete transcoding_evidence[index];
  });
}
rejects("an inherited evidence item", ({ transcoding_evidence }) => {
  inheritField(transcoding_evidence, 0);
});
rejects("unknown evidence", ({ transcoding_evidence }) => {
  transcoding_evidence[0] = "other_format";
});
rejects("extra evidence", ({ transcoding_evidence }) => {
  transcoding_evidence.push(evidence[0]);
});

test("equivalent evidence order leaves the input and the plan unchanged", () => {
  const input = loadCaseMap();
  input.d2_profile.transcoding_evidence.reverse();
  const before = structuredClone(input.d2_profile);
  assert.deepEqual(buildSmokePlan(input), buildSmokePlan(formal));
  assert.deepEqual(input.d2_profile, before);
});

test("editing a previous input cannot redefine the formal D2 requirements", () => {
  const input = loadCaseMap();
  const plan = buildSmokePlan(input);
  const profile = input.d2_profile;
  profile.rtp.channels = 2;
  assert.throws(() => buildSmokePlan(input), scopeError);
  profile.rtp.channels = formal.d2_profile.rtp.channels;
  profile.transcoding_evidence.pop();
  assert.throws(() => buildSmokePlan(input), scopeError);
  assert.deepEqual(loadCaseMap().d2_profile, formal.d2_profile);
  assert.deepEqual(loadSmokePlan(), plan);
});
