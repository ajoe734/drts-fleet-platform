import { spawnSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = resolve(__dirname, "../..");
const verifier = join(
  root,
  "operations/verification/unattended-voice-eval.mjs",
);
const sha = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");
const pair = () => generateKeyPairSync("ed25519");
const pem = (key: KeyObject) =>
  key.export({ type: "spki", format: "pem" }).toString();
const fingerprint = (key: KeyObject) =>
  sha(key.export({ type: "spki", format: "der" }));
function envelope(value: unknown, key: KeyObject) {
  return signJson(JSON.stringify(value), key);
}
function signJson(json: string, key: KeyObject) {
  const raw = Buffer.from(json);
  return {
    payload: raw.toString("base64url"),
    signature: sign(null, raw, key).toString("base64url"),
  };
}

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "uv-dtmf-"));
});
afterEach(() => rmSync(scratch, { force: true, recursive: true }));
function write(name: string, value: unknown) {
  const path = join(scratch, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

// Generate only the external artifacts. Run the unmodified hosted verifier
// over the repository's complete holdout, both ledgers and per-call receipts.
const direct = "openai_provider_direct_sip";
type Profile =
  | "openai_realtime"
  | "gemini_live"
  | "twm_llm_twm"
  | typeof direct;
const nativeProfiles = new Set<Profile>(["openai_realtime", "gemini_live"]);
type FixtureOptions = {
  profiles?: Profile[];
  durationMs?: number;
};
function fixture(
  outcome = "booked",
  { profiles = ["twm_llm_twm"], durationMs = 40000 }: FixtureOptions = {},
) {
  const authority = pair(),
    executor = pair(),
    trust = pair();
  const roles = ["carrier", "provider"] as const;
  const ledger = { carrier: pair(), provider: pair() };
  const sources = {
    carrier: pair(),
    provider: pair(),
    human: pair(),
    gcp: pair(),
  };
  const input = (name: string) =>
    readFileSync(join(root, "tests/fixtures/unattended-voice", name));
  const holdout = input("holdout.json");
  const ids = (
    JSON.parse(holdout.toString()).scenarios as { id: string }[]
  ).map((s) => s.id);
  const now = Date.now() - durationMs - 100000;
  const at = (ms: number) => new Date(now + ms).toISOString();
  const run = {
    repository: "ajoe734/drts-fleet-platform",
    workflow_sha: "b".repeat(40),
    run_id: "123",
    run_attempt: 2,
  };
  const models = input("models-profiles.json");
  const authorized = profiles.map((id) => ({
    id,
    topology: id === direct ? "provider_direct_sip" : "gateway_sip",
    runtime_profile_sha256: sha(id),
    ...(nativeProfiles.has(id)
      ? {
          tool_catalog_sha256: sha(
            JSON.stringify(JSON.parse(models.toString()).tools_catalog.tools),
          ),
        }
      : {}),
  }));
  const base = {
    schema_version: 2,
    candidate_sha: "a".repeat(40),
    environment: "isolated-pstn",
    run,
    holdout_sha256: sha(holdout),
    policy_sha256: sha(models),
    load_multiplier: profiles.some((id) => nativeProfiles.has(id)) ? 1 : 1.5,
  };
  const audio = Object.fromEntries(ids.map((id) => [id, sha(id)]));
  const approval = {
    ...base,
    evidence_class: "hosted_pstn_authorization",
    authorization_ref: "AUTH-UV-LIVE-DTMF-FIXTURE",
    approved_at: at(-1000),
    expires_at: at(durationMs + 10000),
    currency: "TWD",
    profiles: authorized,
    scenario_audio_sha256: audio,
    carrier_approval_digest: sha("c"),
    provider_approval_digest: sha("p"),
    billing_approval_digest: sha("b"),
    privacy_approval_digest: sha("privacy"),
  };
  const authorization_sha256 = sha(JSON.stringify(approval));
  const batches = authorized.map(
    ({ id, runtime_profile_sha256, tool_catalog_sha256 }, index) => {
      const catalog = tool_catalog_sha256 ? { tool_catalog_sha256 } : {};
      const calls = ids.map((scenario_id, i) => ({
        call_id: `call-${index * ids.length + i}`,
        scenario_id,
        input_audio_sha256: audio[scenario_id],
      }));
      const drill = { succeeded: true, elapsed_ms: 100 };
      const measurements = {
        ...catalog,
        cases: calls.map(({ scenario_id, input_audio_sha256 }) => ({
          scenario_id,
          input_audio_sha256,
          outcome,
          first_audio_ms: 100,
          barge_in_ms: null,
          reconnect_ms: null,
          checked_fields: 1,
          correct_fields: 1,
        })),
        drills: { barge_in: drill, reconnect: drill, handoff: drill },
      };
      const binding = {
        run,
        candidate_sha: base.candidate_sha,
        authorization_sha256,
        candidate_id: id,
        runtime_profile_sha256,
        measurement_sha256: sha(JSON.stringify(measurements)),
      };
      return {
        binding,
        batch_id: `batch-${index}`,
        calls,
        measurements,
        billing: { currency: approval.currency } as Record<string, unknown>,
      };
    },
  );
  const source = (role: keyof typeof sources, name: string) => ({
    identity: `source-${role}`,
    source: name,
    public_key: pem(sources[role].publicKey),
    ledger_key_sha256:
      role === "carrier" || role === "provider"
        ? fingerprint(ledger[role].publicKey)
        : null,
  });
  const registry = {
    schema_version: 1,
    evidence_class: "offline_source_trust_registry",
    candidate_sha: base.candidate_sha,
    authorization_sha256,
    run,
    authority_key_sha256: fingerprint(authority.publicKey),
    executor_key_sha256: fingerprint(executor.publicKey),
    sources: {
      carrier: source("carrier", "carrier_usage_ledger"),
      provider: source("provider", "provider_usage_ledger"),
      gcp: source("gcp", "gcp_billing_export"),
      human: source("human", "human_handling_records"),
    },
    batches: batches.map(({ binding, batch_id, calls }) => ({
      ...binding,
      batch_id,
      calls,
    })),
  };
  const records = roles.flatMap((role) => {
    const { identity, source } = registry.sources[role];
    const receipts = batches.map(({ binding, batch_id, calls, billing }) => {
      const receipt = {
        schema_version: 1,
        ...binding,
        source,
        identity,
        batch_id,
        currency: approval.currency,
        period: { start: at(0), end: at(durationMs) },
        allocation: null,
        rows: calls.map(({ call_id }) => ({
          call_id,
          record_id: `${role}-${call_id}`,
          amount_micros: 1,
        })),
      };
      billing[role] = envelope(
        {
          ...binding,
          source,
          evidence_sha256: sha(JSON.stringify(receipt)),
          amount_micros: calls.length,
        },
        ledger[role].privateKey,
      );
      return envelope(receipt, sources[role].privateKey);
    });
    return [
      `--${role}-records`,
      write(role, {
        schema_version: 1,
        receipts,
      }),
    ];
  });
  const report = {
    ...base,
    evidence_class: "live_pstn",
    authorization_sha256,
    started_at: at(0),
    finished_at: at(durationMs),
    profiles: batches.map(({ binding, measurements, billing }) => ({
      candidate_id: binding.candidate_id,
      runtime_profile_sha256: binding.runtime_profile_sha256,
      ...measurements,
      billing,
    })),
  };
  const env: NodeJS.ProcessEnv = {
    UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY: pem(authority.publicKey),
    UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY: pem(executor.publicKey),
    UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY: pem(ledger.provider.publicKey),
    UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY: pem(ledger.carrier.publicKey),
    UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY: pem(trust.publicKey),
    UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY: write(
      "registry",
      envelope(registry, trust.privateKey),
    ),
  };
  const args = [
    "--expected-sha",
    base.candidate_sha,
    "--load-multiplier",
    String(base.load_multiplier),
    "--authorization-ref",
    approval.authorization_ref,
    "--hosted-authorization",
    write("authority", envelope(approval, authority.privateKey)),
    "--hosted-evidence",
    write("report", envelope(report, executor.privateKey)),
    ...records,
  ];
  const invoke = (script: string, params: string[]) =>
    spawnSync(process.execPath, [script, ...params], {
      env,
      encoding: "utf8",
      timeout: 8000,
    });
  return {
    args,
    invoke,
    report,
    executor,
    env,
    // Exercise lookup by identity when a report has more than one profile.
    ...batches.at(-1)!,
    at,
    sources,
  };
}

describe("UV-EXEC-028-DEV offline DTMF", () => {
  it("reproduces the gap: all three signed drills and both usage receipts need no DTMF event", () => {
    const { args, invoke, report } = fixture();
    const output = join(scratch, "verified");
    const result = invoke(verifier, [
      "--mode",
      "reconcile",
      "--dataset",
      "holdout",
      ...args,
      "--output",
      output,
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(Object.keys(report.profiles[0]!.drills)).toEqual([
      "barge_in",
      "reconnect",
      "handoff",
    ]);
    const verified = JSON.parse(readFileSync(output, "utf8"));
    expect(verified).toMatchObject({
      mode: "offline_reconciliation",
      synthetic_or_offline: true,
      scoring_status: "offline_sources_reconciled",
      verified_profile_ids: ["twm_llm_twm"],
    });
    expect(verified).not.toHaveProperty("dtmf");
  });
});

const cli = join(
  root,
  "operations/verification/unattended-voice-dtmf-reconciliation.mjs",
);
const stages = ["sent", "received", "operation"] as const;
type Stage = (typeof stages)[number];
const offline = {
  mode: "offline_dtmf_reconciliation",
  synthetic_or_offline: true,
  scoring_status: "pending_source_verification",
};

function scenario(
  expected = "booked",
  measured = expected,
  options: FixtureOptions = {},
) {
  const f = fixture(measured, options);
  const keys = { sent: pair(), received: pair(), operation: pair() };
  for (const stage of stages) {
    f.env[`UNATTENDED_VOICE_DTMF_${stage.toUpperCase()}_PUBLIC_KEY`] = pem(
      keys[stage].publicKey,
    );
  }
  const common = {
    ...f.binding,
    ...f.calls[0]!,
    batch_id: f.batch_id,
    report_sha256: sha(JSON.stringify(f.report)),
    load_multiplier: f.report.load_multiplier,
    expected_outcome: expected,
    sessionId: "synthetic-session",
    carrierChannelId: "synthetic-channel",
    carrierLegId: "synthetic-leg",
    asteriskId: "synthetic-pbx",
  };
  const prompt =
    expected === "booked"
      ? {
          readbackPlaybackId: "synthetic-playback",
          snapshotHash: sha("snapshot"),
          playbackCompletedAt: f.at(500),
        }
      : {};
  const sent = {
    ...common,
    stage: "sent",
    sourceEventId: "synthetic-send",
    occurredAt: f.at(1000),
  };
  const received = {
    ...common,
    ...prompt,
    stage: "received",
    sourceEventId: "asterisk-dtmf:" + sha("synthetic-receipt"),
    occurredAt: f.at(1250),
    sentEventId: sent.sourceEventId,
    matchesExpectedDigit: true,
    replay: false,
    durationMs: 100,
  };
  const operation = {
    ...common,
    ...prompt,
    stage: "operation",
    sourceEventId: "synthetic-application",
    occurredAt: f.at(1300),
    receivedEventId: received.sourceEventId,
    outcome: expected,
  };
  const events = { sent, received, operation };
  const signedJson = (stage: Stage, raw: string) => ({
    stage,
    ...signJson(raw, keys[stage].privateKey),
  });
  const signed = (stage: Stage) =>
    signedJson(stage, JSON.stringify(events[stage]));
  function check(
    items: ReturnType<typeof signed>[] | string = stages.map(signed),
    extra: string[] = [],
    exitCode = 1,
  ) {
    const file = join(scratch, "observations");
    writeFileSync(
      file,
      typeof items === "string"
        ? items
        : JSON.stringify({ schema_version: 1, events: items }),
    );
    const run = f.invoke(cli, [...f.args, "--observations", file, ...extra]);
    expect(run.stderr).toBe("");
    expect(run.status, run.stdout).toBe(exitCode);
    const result = JSON.parse(run.stdout);
    expect(result).toMatchObject({
      ...offline,
      status: exitCode === 0 ? "consistent" : "unverified",
    });
    expect(Object.keys(result).sort()).toEqual(
      [...Object.keys(offline), "status", ...stages].sort(),
    );
    expect(run.stdout).not.toMatch(
      /synthetic-|asterisk-dtmf|recording|digit|phone|AUTH-UV|live|acceptance/i,
    );
    return result;
  }
  return { ...f, keys, events, signed, signedJson, check };
}

describe("independently signed, de-identified operation projections", () => {
  it.each(["booked", "handoff_human"])(
    "checks one %s operation without scoring or disclosing the inputs",
    (expected) => {
      const f = scenario(expected);
      expect(f.check(stages.map(f.signed).reverse(), [], 0)).toEqual({
        ...offline,
        status: "consistent",
        sent: "observed",
        received: "observed",
        operation: "matched",
      });
    },
  );

  it("binds a native profile with the committed tool catalog at nominal load", () => {
    const f = scenario("booked", "booked", { profiles: ["openai_realtime"] });
    expect(
      f.check(undefined, ["--candidate", "openai_realtime"], 0).operation,
    ).toBe("matched");
  });

  it.each(["booked", "handoff_human"])(
    "rejects Asterisk receipts for direct SIP %s",
    (outcome) => {
      const f = scenario(outcome, outcome, { profiles: [direct] });
      const selection = ["--candidate", direct];
      const hosted = f.invoke(verifier, [
        "--mode",
        "reconcile",
        "--dataset",
        "holdout",
        ...f.args,
        ...selection,
        "--output",
        join(scratch, "verified"),
      ]);
      expect(hosted.status, hosted.stderr).toBe(0);
      expect(f.check(undefined, selection)).toMatchObject({
        sent: "observed",
        received: "unverified",
        operation: "unverified",
      });
    },
  );

  it("checks the selected Asterisk call in a mixed gateway and direct SIP report", () => {
    const f = scenario("booked", "booked", {
      profiles: [direct, "twm_llm_twm"],
    });
    expect(f.check(undefined, [], 0).operation).toBe("matched");
  });

  it("rejects a direct SIP receipt even alongside a verified gateway", () => {
    const f = scenario("booked", "booked", {
      profiles: ["twm_llm_twm", direct],
    });
    expect(f.check()).toMatchObject({
      sent: "observed",
      received: "unverified",
      operation: "unverified",
    });
  });

  it("keeps the unchanged three-drill report unverified without observations", () => {
    const f = scenario();
    const run = f.invoke(cli, f.args);
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("");
    expect(JSON.parse(run.stdout)).toEqual({
      ...offline,
      status: "unverified",
      sent: "unverified",
      received: "unverified",
      operation: "unverified",
    });
  });

  it.each(stages)("requires the %s event", (stage) => {
    const f = scenario();
    const result = f.check(stages.filter((s) => s !== stage).map(f.signed));
    expect(result[stage]).toBe("unverified");
    if (stage !== "sent") expect(result.sent).toBe("observed");
    if (stage === "operation") expect(result.received).toBe("observed");
  });

  const conflicts = [
    [
      "run",
      {
        repository: "ajoe734/drts-fleet-platform",
        workflow_sha: "b".repeat(40),
        run_id: "123",
        run_attempt: 3,
      },
    ],
    ["candidate_sha", "f".repeat(40)],
    ["authorization_sha256", sha("other")],
    ["load_multiplier", 1],
    ["candidate_id", "gemini_live"],
    ["runtime_profile_sha256", sha("other")],
    ["measurement_sha256", sha("other")],
    ["report_sha256", sha("other")],
    ["batch_id", "batch-b"],
    ["call_id", "unknown"],
    ["scenario_id", "UV-HOLD-099"],
    ["input_audio_sha256", sha("other")],
  ] as const;
  it.each([
    ...conflicts,
    ["sessionId", "other"],
    ["carrierChannelId", "other"],
    ["carrierLegId", "other"],
    ["asteriskId", "other"],
    ["sentEventId", "another-send"],
    ["sourceEventId", "voice-speech:synthetic"],
    ["expected_outcome", "handoff_human"],
    ["replay", true],
    ["durationMs", 0],
    ["durationMs", 251],
    ["occurredAt", "invalid"],
    ["carrierLegId", undefined],
    ["call_id", undefined],
    ["matchesExpectedDigit", undefined],
  ] as const)(
    "rejects a re-signed conflicting or missing %s",
    (name, value) => {
      const f = scenario();
      Object.assign(f.events.received, { [name]: value });
      f.check();
    },
  );

  it.each(["workflow_sha", "run_id", "run_attempt", "repository"])(
    "binds run.%s",
    (key) => {
      const f = scenario();
      f.events.operation.run = {
        ...f.binding.run,
        [key]: key === "run_attempt" ? 1 : "other",
      };
      f.check();
    },
  );

  it("rejects another actual approved call with its own correct scenario/audio", () => {
    const f = scenario();
    Object.assign(f.events.operation, f.calls[1]);
    f.check();
  });
  it.each(conflicts)(
    "checks a unanimous but unapproved %s against the actual hosted artifacts",
    (field, value) => {
      const f = scenario();
      for (const event of Object.values(f.events))
        Object.assign(event, { [field]: value });
      expect(f.check().sent).toBe("unverified");
    },
  );
  it("requires the received event even with the same call, result and timestamps", () => {
    const f = scenario();
    f.events.operation.receivedEventId = "asterisk-dtmf:" + sha("another");
    f.check();
  });
  it.each(["events", "ev\\u0065nts"])(
    "rejects duplicate observation keys (%s)",
    (key) => {
      const f = scenario();
      const events = JSON.stringify(stages.map(f.signed));
      const json = `{"schema_version":1,"${key}":${events},"events":${events}}`;
      expect(f.check(json).sent).toBe("unverified");
    },
  );

  it("rejects duplicate fields inside an observation envelope", () => {
    const f = scenario();
    const json = JSON.stringify({
      schema_version: 1,
      events: stages.map(f.signed),
    });
    expect(
      f.check(json.replace('"stage":', '"stage":"operation","stage":')).sent,
    ).toBe("unverified");
  });

  it.each([
    ["call_id", "{", '{"call_id":"call-1",'],
    ["escaped call_id", "{", '{"call\\u005fid":"call-1",'],
    ["nested run_id", '"run":{', '"run":{"run_id":"999",'],
    ["hidden field", "{", '{"sessionId":"synthetic-phone\\":{}",'],
  ])(
    "rejects duplicate signed fields (%s) after signature verification",
    (_, match, replacement) => {
      const f = scenario();
      const raw = JSON.stringify(f.events.received).replace(match, replacement);
      expect(JSON.parse(raw)).toEqual(f.events.received);
      const receipt = f.signedJson("received", raw);
      expect(
        f.check([f.signed("sent"), receipt, f.signed("operation")]),
      ).toMatchObject({
        sent: "observed",
        received: "unverified",
        operation: "unverified",
      });
    },
  );

  it("accepts unique escaped keys and repeated field names in separate objects", () => {
    const f = scenario();
    const raw = JSON.stringify(f.events.received, null, 2).replace(
      '"call_id"',
      '"call\\u005fid"',
    );
    const receipt = f.signedJson("received", raw);
    expect(
      f.check([f.signed("sent"), receipt, f.signed("operation")], [], 0)
        .operation,
    ).toBe("matched");
  });

  it("refuses duplicate stages even when event IDs differ", () => {
    const f = scenario();
    const first = f.signed("sent");
    f.events.sent.sourceEventId = "other-send";
    f.check([first, f.signed("sent"), f.signed("received")]);
  });
  it("refuses reused event IDs and replayed envelopes", () => {
    const f = scenario();
    f.events.operation.sourceEventId = f.events.sent.sourceEventId;
    f.check();
    f.check([...stages.map(f.signed), f.signed("received")]);
  });
  it("requires a readback completed before sending and a matching prompt at confirmation", () => {
    const f = scenario();
    Object.assign(f.events.operation, { snapshotHash: sha("other") });
    f.check();
    for (const event of [f.events.received, f.events.operation])
      Object.assign(event, {
        snapshotHash: sha("snapshot"),
        playbackCompletedAt: f.at(1000),
      });
    f.check();
  });
  describe("readback-to-receipt timing inside a long report", () => {
    function booking(profiles: Profile[], gap: number, playback = 500) {
      const f = scenario("booked", "booked", {
        profiles,
        durationMs: 1_000_000,
      });
      const answer = playback + gap;
      for (const event of [f.events.received, f.events.operation])
        event.playbackCompletedAt = f.at(playback);
      f.events.sent.occurredAt = f.at(answer - 250);
      f.events.received.occurredAt = f.at(answer);
      f.events.operation.occurredAt = f.at(answer + 50);
      return f;
    }

    it.each([
      45_000, 45_001, 60_000, 180_750, 600_750, 900_000, 900_001, 900_750,
    ])(
      "rejects a native answer %i ms after playback even with verified usage",
      (gap) => {
        const f = booking(["openai_realtime"], gap);
        expect(f.check()).toMatchObject({
          sent: "observed",
          received: "unverified",
          operation: "unverified",
        });
      },
    );

    it.each([750, 44_999])("allows a native gap of %i ms", (gap) => {
      const f = booking(["openai_realtime"], gap);
      expect(f.check(undefined, [], 0).operation).toBe("matched");
    });

    it("applies the native deadline to Gemini after a modular profile", () => {
      const native = booking(["twm_llm_twm", "gemini_live"], 45_000);
      expect(native.check()).toMatchObject({
        sent: "observed",
        received: "unverified",
        operation: "unverified",
      });
    });

    it("allows a modular answer after 60 s alongside a native profile", () => {
      const modular = booking(["gemini_live", "twm_llm_twm"], 60_000);
      expect(modular.check(undefined, [], 0).operation).toBe("matched");
    });

    it.each([180_000, 180_750, 600_750])(
      "rejects a modular gap of %i ms beyond the booking proposal lifetime",
      (gap) => {
        const f = booking(["twm_llm_twm"], gap);
        expect(f.check()).toMatchObject({
          sent: "observed",
          received: "unverified",
          operation: "unverified",
        });
      },
    );

    it("allows a timely answer after late playback", () => {
      const f = booking(["openai_realtime"], 750, 600_500);
      expect(f.check(undefined, [], 0).operation).toBe("matched");
    });

    it("allows a delayed booking receipt after timely input", () => {
      const f = booking(["gemini_live"], 750);
      f.events.operation.occurredAt = f.at(900_000);
      expect(f.check(undefined, [], 0).operation).toBe("matched");
    });

    it("does not apply the booking deadline to a human transfer", () => {
      const f = scenario("handoff_human", "handoff_human", {
        profiles: ["openai_realtime"],
        durationMs: 1_000_000,
      });
      f.events.received.occurredAt = f.at(600_750);
      f.events.operation.occurredAt = f.at(600_800);
      expect(f.check(undefined, [], 0).operation).toBe("matched");
    });
  });
  it.each([1200, 1250, 40001])(
    "rejects effect time %s outside causal order or report window",
    (ms) => {
      const f = scenario();
      f.events.operation.occurredAt = f.at(ms);
      f.check();
    },
  );
  it("distinguishes a different received key from an unobserved result", () => {
    const f = scenario();
    f.events.received.matchesExpectedDigit = false;
    expect(f.check()).toMatchObject({
      sent: "observed",
      received: "mismatch",
      operation: "unverified",
    });
  });
  it("requires the actual effect and the signed hosted outcome to match the expected operation", () => {
    const f = scenario();
    f.events.operation.outcome = "handoff_human";
    expect(f.check()).toMatchObject({
      sent: "observed",
      received: "observed",
      operation: "mismatch",
    });
    expect(scenario("booked", "safely_terminated").check().operation).toBe(
      "mismatch",
    );
  });

  it("cannot establish call identity from the report or matching event claims without the registry", () => {
    const f = scenario();
    delete f.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY;
    expect(f.check().sent).toBe("unverified");
  });

  it("does not trust caller assertions, unknown keys, or missing independent sources", () => {
    const f = scenario();
    f.keys.operation = pair();
    f.check();
    delete f.env.UNATTENDED_VOICE_DTMF_OPERATION_PUBLIC_KEY;
    expect(f.check()).toMatchObject({
      sent: "observed",
      received: "observed",
      operation: "unverified",
    });
  });
  it("rejects correctly signed events under a billing or shared stage identity", () => {
    const f = scenario();
    for (const key of [f.sources.carrier, f.keys.received, f.executor]) {
      f.keys.operation = key;
      f.env.UNATTENDED_VOICE_DTMF_OPERATION_PUBLIC_KEY = pem(key.publicKey);
      f.check();
    }
  });
  it("does not take live options or accept unverified reports or absent per-call sources", () => {
    const f = scenario();
    f.check(undefined, ["--mode", "live"]);
    f.check(undefined, ["--candidate", "gemini_live"]);
    f.check(undefined, ["--load-multiplier", "1"]);
    write("report", envelope(f.report, pair().privateKey));
    f.check();
    write("report", envelope(f.report, f.executor.privateKey));
    write("carrier", { schema_version: 1, receipts: [] });
    f.check();
  });
  it("rejects raw or unknown fields and keeps stdout and stderr redacted", () => {
    const f = scenario();
    Object.assign(f.events.received, {
      digit: "synthetic-digit",
      phone: "synthetic-phone",
      recording: "synthetic-recording",
    });
    f.check();
    write("report", "synthetic-bad-report");
    f.check();
  });
});
