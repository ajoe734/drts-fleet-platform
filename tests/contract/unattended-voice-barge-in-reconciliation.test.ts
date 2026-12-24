import { execFile } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = resolve(__dirname, "../..");
const verification = join(root, "operations/verification");
const verifier = join(verification, "unattended-voice-eval.mjs");
const cli = join(verification, "unattended-voice-barge-in-reconciliation.mjs");
const sha = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");
const pair = () => generateKeyPairSync("ed25519");
const pem = (key: KeyObject) =>
  key.export({ type: "spki", format: "pem" }).toString();
const fingerprint = (key: KeyObject) =>
  sha(key.export({ type: "spki", format: "der" }));
function signJson(json: string, key: KeyObject) {
  const raw = Buffer.from(json);
  return {
    payload: raw.toString("base64url"),
    signature: sign(null, raw, key).toString("base64url"),
  };
}
const envelope = (value: unknown, key: KeyObject) =>
  signJson(JSON.stringify(value), key);

const durationMs = 40_000;
const origin = Date.now() - durationMs - 100_000;
const at = (ms: number) => new Date(origin + ms).toISOString();

// Each scenario owns its directory, so the cases can run concurrently.
const directories: string[] = [];
afterAll(() => {
  for (const path of directories)
    rmSync(path, { force: true, recursive: true });
});

const gateway = "twm_llm_twm";
const direct = "openai_provider_direct_sip";
type Profile = typeof gateway | typeof direct;
type Drill = { succeeded: boolean; elapsed_ms: number | null };
type Measured = {
  profiles: Profile[];
  // The profile whose call is interrupted. Only it gets the results below.
  profile: Profile;
  drill: Drill;
  // Signed per-case barge_in_ms, by position in the holdout. Null elsewhere.
  bargeInMs: Record<number, number>;
};

// Generate only the external artifacts. Run the unmodified hosted verifier
// over the repository's complete holdout, both ledgers and per-call receipts.
function fixture({ profiles, profile, drill, bargeInMs }: Measured) {
  const scratch = mkdtempSync(join(tmpdir(), "uv-barge-in-"));
  directories.push(scratch);
  const write = (name: string, value: unknown) => {
    const path = join(scratch, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const signers = {
    authority: pair(),
    executor: pair(),
    trust: pair(),
    carrierLedger: pair(),
    providerLedger: pair(),
    carrier: pair(),
    provider: pair(),
    human: pair(),
    gcp: pair(),
  };
  const ledger = {
    carrier: signers.carrierLedger,
    provider: signers.providerLedger,
  };
  const roles = ["carrier", "provider"] as const;
  const input = (name: string) =>
    readFileSync(join(root, "tests/fixtures/unattended-voice", name));
  const holdout = input("holdout.json");
  const ids = (
    JSON.parse(holdout.toString()).scenarios as { id: string }[]
  ).map((s) => s.id);
  const run = {
    repository: "ajoe734/drts-fleet-platform",
    workflow_sha: "b".repeat(40),
    run_id: "123",
    run_attempt: 2,
  };
  const base = {
    schema_version: 2,
    candidate_sha: "a".repeat(40),
    environment: "isolated-pstn",
    run,
    holdout_sha256: sha(holdout),
    policy_sha256: sha(input("models-profiles.json")),
    load_multiplier: 1.5,
  };
  const audio = Object.fromEntries(ids.map((id) => [id, sha(id)]));
  const authorized = profiles.map((id) => ({
    id,
    topology: id === direct ? "provider_direct_sip" : "gateway_sip",
    runtime_profile_sha256: sha(id),
  }));
  const approval = {
    ...base,
    evidence_class: "hosted_pstn_authorization",
    authorization_ref: "AUTH-UV-LIVE-BARGE-IN-FIXTURE",
    approved_at: at(-1000),
    expires_at: at(durationMs + 10_000),
    currency: "TWD",
    profiles: authorized,
    scenario_audio_sha256: audio,
    carrier_approval_digest: sha("c"),
    provider_approval_digest: sha("p"),
    billing_approval_digest: sha("b"),
    privacy_approval_digest: sha("privacy"),
  };
  const authorization_sha256 = sha(JSON.stringify(approval));
  const batches = authorized.map(({ id, runtime_profile_sha256 }, index) => {
    const calls = ids.map((scenario_id, i) => ({
      call_id: `call-${index * ids.length + i}`,
      scenario_id,
      input_audio_sha256: audio[scenario_id],
    }));
    const other = { succeeded: true, elapsed_ms: 7000 };
    const measurements = {
      cases: calls.map(({ scenario_id, input_audio_sha256 }, i) => ({
        scenario_id,
        input_audio_sha256,
        outcome: "booked",
        first_audio_ms: 100,
        barge_in_ms: id === profile ? (bargeInMs[i] ?? null) : null,
        reconnect_ms: null,
        checked_fields: 1,
        correct_fields: 1,
      })),
      drills: {
        barge_in: id === profile ? drill : other,
        reconnect: other,
        handoff: other,
      },
    };
    const binding = {
      run,
      candidate_sha: base.candidate_sha,
      authorization_sha256,
      candidate_id: id,
      runtime_profile_sha256,
      measurement_sha256: sha(JSON.stringify(measurements)),
    };
    const billing: Record<string, unknown> = { currency: approval.currency };
    return {
      binding,
      batch_id: `batch-${index}`,
      calls,
      measurements,
      billing,
    };
  });
  const source = (role: "carrier" | "provider" | "gcp" | "human") => ({
    identity: `source-${role}`,
    source: {
      carrier: "carrier_usage_ledger",
      provider: "provider_usage_ledger",
      gcp: "gcp_billing_export",
      human: "human_handling_records",
    }[role],
    public_key: pem(signers[role].publicKey),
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
    authority_key_sha256: fingerprint(signers.authority.publicKey),
    executor_key_sha256: fingerprint(signers.executor.publicKey),
    sources: {
      carrier: source("carrier"),
      provider: source("provider"),
      gcp: source("gcp"),
      human: source("human"),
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
      return envelope(receipt, signers[role].privateKey);
    });
    return [`--${role}-records`, write(role, { schema_version: 1, receipts })];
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
    UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY: pem(
      signers.authority.publicKey,
    ),
    UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY: pem(
      signers.executor.publicKey,
    ),
    UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY: pem(ledger.provider.publicKey),
    UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY: pem(ledger.carrier.publicKey),
    UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY: pem(signers.trust.publicKey),
    UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY: write(
      "registry",
      envelope(registry, signers.trust.privateKey),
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
    write("authority", envelope(approval, signers.authority.privateKey)),
    "--hosted-evidence",
    write("report", envelope(report, signers.executor.privateKey)),
    ...records,
  ];
  type Run = { status: unknown; stdout: string; stderr: string };
  const invoke = (script: string, params: string[]) =>
    new Promise<Run>((done) => {
      execFile(
        process.execPath,
        [script, ...params],
        { env, encoding: "utf8", timeout: 20_000 },
        (error, stdout, stderr) =>
          done({ status: error ? error.code : 0, stdout, stderr }),
      );
    });
  return { args, invoke, report, signers, env, batches, scratch, write };
}

// The two modules have no declaration files. Importing them by variable keeps
// TypeScript from resolving them, as interrupt-cutoff-measurement.test.ts does.
type Cutoff = {
  bargeInCutoffMs: number | null;
  precisionMs: number;
  determinable: boolean;
};
type Packet = Record<string, unknown> & { arrivalMs: number };
let rtp: {
  measurePlaybackCutoff: (packets: Packet[], selector: object) => Cutoff;
};
let track: {
  PCMU_TRACK_PROFILE: { packetizationMs: number; samplesPerPacket: number };
};
beforeAll(async () => {
  const load = (name: string) =>
    import(join(root, "tests/e2e/voice-audio/rtp", name));
  [rtp, track] = await Promise.all([
    load("playback-cutoff.mjs"),
    load("track-analysis.mjs"),
  ]);
});

// Synthetic two-way RTP in which the last old frame ends stopMs after the
// caller starts speaking, measured by the unmodified playback-cutoff module.
function measureCutoff(stopMs: number, unattributed = false): Cutoff {
  const { packetizationMs, samplesPerPacket } = track.PCMU_TRACK_PROFILE;
  const callIdHash = sha("synthetic-call");
  const packet = (
    direction: string,
    sequenceNumber: number,
    arrivalMs: number,
    extra: object,
  ): Packet => ({
    direction,
    ssrc: direction === "caller" ? 1 : 2,
    callIdHash,
    payloadType: 0,
    sequenceNumber,
    timestamp: sequenceNumber * samplesPerPacket,
    arrivalMs,
    payload: new Uint8Array(samplesPerPacket).fill(0x3c),
    ...extra,
  });
  const oldFrames = 50;
  const callee = Array.from({ length: oldFrames + 5 }, (_, i) => {
    const playbackGeneration = i < oldFrames ? 1 : 2;
    const attribution = {
      callIdHash,
      playbackIdHash: sha(`playback-${playbackGeneration}`),
      playbackGeneration,
    };
    return packet("callee", i, i * packetizationMs, {
      attribution: unattributed && i === oldFrames ? null : attribution,
    });
  });
  const caller = packet("caller", 0, oldFrames * packetizationMs - stopMs, {
    speech: { speechCandidate: true, likelyEcho: false, echoChecked: true },
  });
  const { bargeInCutoffMs, precisionMs, determinable } =
    rtp.measurePlaybackCutoff(
      [...callee, caller].sort((a, b) => a.arrivalMs - b.arrivalMs),
      {
        callIdHash,
        oldPlaybackGeneration: 1,
        oldPlaybackIdHash: sha("playback-1"),
        newPlaybackGeneration: 2,
        newPlaybackIdHash: sha("playback-2"),
      },
    );
  return { bargeInCutoffMs, precisionMs, determinable };
}

const stages = ["caller_speech", "remote_stop"] as const;
type Stage = (typeof stages)[number];
const unverified = {
  mode: "offline_barge_in_reconciliation",
  synthetic_or_offline: true,
  scoring_status: "pending_source_verification",
  status: "unverified",
  caller_speech: "unverified",
  remote_stop: "unverified",
  latency_ms: null,
  precision_ms: 20,
  under_150_ms: null,
};
const pin = (stage: Stage) =>
  `UNATTENDED_VOICE_BARGE_IN_${stage.toUpperCase()}_PUBLIC_KEY`;
const spokeAt = 5000;

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object"
    ? Object.values(value).flatMap(strings)
    : [];
}

type Options = Partial<Measured> & {
  // Actual delay until the old playback stops at the caller's endpoint.
  stopMs?: number;
};
function scenario({
  stopMs = 120,
  drill = { succeeded: true, elapsed_ms: stopMs },
  bargeInMs = {},
  profiles = [gateway],
  profile = gateway,
}: Options = {}) {
  const f = fixture({ profiles, profile, drill, bargeInMs });
  const batch = f.batches.find((b) => b.binding.candidate_id === profile)!;
  const keys = { caller_speech: pair(), remote_stop: pair() };
  for (const stage of stages) f.env[pin(stage)] = pem(keys[stage].publicKey);

  const common = () => ({
    ...structuredClone(batch.binding),
    ...batch.calls[0]!,
    drill: "barge_in",
    observationPoint: "remote_endpoint",
    batch_id: batch.batch_id,
    report_sha256: sha(JSON.stringify(f.report)),
    load_multiplier: f.report.load_multiplier,
    sessionId: "synthetic-session",
    carrierChannelId: "1766491200.42",
    carrierLegId: "synthetic-leg",
    asteriskId: "synthetic-pbx",
  });
  const events = {
    caller_speech: {
      ...common(),
      stage: "caller_speech",
      sourceEventId: "synthetic-speech-event",
      occurredAt: at(spokeAt),
    },
    remote_stop: {
      ...common(),
      stage: "remote_stop",
      sourceEventId: "synthetic-stop-event",
      occurredAt: at(spokeAt + stopMs),
      speechEventId: "synthetic-speech-event",
      cutoff: measureCutoff(stopMs),
    },
  };

  // One edit is one condition: the same new value at every listed path.
  function edit(paths: string, value: unknown) {
    for (const path of paths.split(" ")) {
      const names = path.split(".");
      const last = names.pop()!;
      const target = names.reduce(
        (object, name) => object[name] as Record<string, unknown>,
        events as Record<string, unknown>,
      );
      expect(target).toHaveProperty(last);
      expect(target[last]).not.toEqual(value);
      if (value === undefined) delete target[last];
      else target[last] = value;
    }
  }
  const signedJson = (stage: Stage, raw: string) => ({
    stage: stage as string,
    ...signJson(raw, keys[stage].privateKey),
  });
  const signed = (stage: Stage) =>
    signedJson(stage, JSON.stringify(events[stage]));

  type Bundle = ReturnType<typeof signed>[] | string;
  type Input = { items?: Bundle; extra?: string[] };
  async function check({ items = stages.map(signed), extra = [] }: Input = {}) {
    const file = join(f.scratch, "observations");
    writeFileSync(
      file,
      typeof items === "string"
        ? items
        : JSON.stringify({ schema_version: 1, events: items }),
    );
    const run = await f.invoke(cli, [
      ...f.args,
      "--observations",
      file,
      ...extra,
    ]);
    expect(run.stderr).toBe("");
    // Neither the observations, file names nor keys, and no claim beyond one
    // offline comparison.
    const inputs = [
      ...strings(events),
      ...strings(f.env),
      ...f.args,
      f.scratch,
    ];
    for (const text of inputs)
      if (text && ![...stages, "barge_in"].includes(text))
        expect(run.stdout).not.toContain(text);
    expect(run.stdout).not.toMatch(
      /synthetic-|AUTH-UV|PUBLIC KEY|live|accept|pass|p95/i,
    );
    return { exit: run.status, output: JSON.parse(run.stdout) };
  }
  async function accepts(latency_ms = stopMs, input?: Input) {
    expect(await check(input)).toEqual({
      exit: 0,
      output: {
        ...unverified,
        status: "consistent",
        caller_speech: "observed",
        remote_stop: "observed",
        latency_ms,
        under_150_ms: latency_ms < 150,
      },
    });
  }
  // Both observations stand, but no latency is given for a contradicted or
  // unsuccessful drill.
  async function withholds(status: "mismatch" | "unverified") {
    expect(await check()).toEqual({
      exit: 1,
      output: {
        ...unverified,
        status,
        caller_speech: "observed",
        remote_stop: "observed",
      },
    });
  }
  // The refused stage and everything after it carry no positive result.
  async function refuses(stage: Stage, input?: Input) {
    expect(await check(input)).toEqual({
      exit: 1,
      output: {
        ...unverified,
        caller_speech: stage === "remote_stop" ? "observed" : "unverified",
      },
    });
  }
  return {
    ...f,
    batch,
    keys,
    events,
    edit,
    signed,
    signedJson,
    accepts,
    withholds,
    refuses,
  };
}

// Prove the unchanged pair first, so that only the edit explains a refusal.
async function counterexample(options?: Options) {
  const f = scenario(options);
  await f.accepts();
  return f;
}

const both = (field: string) =>
  stages.map((stage) => `${stage}.${field}`).join(" ");

describe.concurrent(
  "UV-EXEC-028-DEV-5 offline remote playback stop on barge-in",
  { timeout: 30_000 },
  () => {
    it.each([0, 1, 149, 900_000])(
      "reproduces the gap: a self-reported drill of %s ms reconciles without any remote observation",
      async (elapsed_ms) => {
        const f = fixture({
          profiles: [gateway],
          profile: gateway,
          drill: { succeeded: true, elapsed_ms },
          bargeInMs: {},
        });
        const output = join(f.scratch, "verified");
        const hosted = await f.invoke(verifier, [
          "--mode",
          "reconcile",
          "--dataset",
          "holdout",
          ...f.args,
          "--output",
          output,
        ]);
        expect(hosted.status, hosted.stderr).toBe(0);
        expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({
          scoring_status: "offline_sources_reconciled",
          verified_profile_ids: [gateway],
        });
        const run = await f.invoke(cli, f.args);
        expect(run.status).toBe(1);
        expect(run.stderr).toBe("");
        expect(JSON.parse(run.stdout)).toEqual(unverified);
      },
    );

    it("uses the precision and cutoff definition of the playback-cutoff module", () => {
      expect(track.PCMU_TRACK_PROFILE.packetizationMs).toBe(
        unverified.precision_ms,
      );
      expect(measureCutoff(120)).toEqual({
        bargeInCutoffMs: 120,
        precisionMs: unverified.precision_ms,
        determinable: true,
      });
    });

    describe("one consistent barge-in", () => {
      it("accepts the two observations in either input order", async () => {
        const f = scenario();
        await f.accepts();
        await f.accepts(120, { items: stages.map(f.signed).reverse() });
      });

      it.each([1, 149, 150, 151, 400])(
        "reports a stop after %s ms and whether it is under 150 ms",
        async (stopMs) => {
          await scenario({ stopMs }).accepts(stopMs);
        },
      );

      it("accepts events on the limits of the report window", async () => {
        const f = scenario({ stopMs: 400 });
        f.edit("caller_speech.occurredAt", at(0));
        f.edit("remote_stop.occurredAt", at(400));
        await f.accepts();
        f.edit("caller_speech.occurredAt", at(durationMs - 400));
        f.edit("remote_stop.occurredAt", at(durationMs));
        await f.accepts();
      });
    });

    describe("the signed drill", () => {
      it.each([100, 100.5, 139.5, 140])(
        "accepts a reported %s ms within one frame of 120 ms",
        async (elapsed_ms) => {
          await scenario({ drill: { succeeded: true, elapsed_ms } }).accepts();
        },
      );

      it.each([0, 1, 99.9, 140.1, 149, 900_000])(
        "reports a self-reported %s ms as a mismatch with 120 ms",
        async (elapsed_ms) => {
          await scenario({ drill: { succeeded: true, elapsed_ms } }).withholds(
            "mismatch",
          );
        },
      );

      it("does not let a compliant report hide a late remote stop", async () => {
        await scenario({
          stopMs: 400,
          drill: { succeeded: true, elapsed_ms: 100 },
        }).withholds("mismatch");
      });

      it.each([null, 120])(
        "leaves an unsuccessful drill of %s ms unverified",
        async (elapsed_ms) => {
          await scenario({
            drill: { succeeded: false, elapsed_ms },
          }).withholds("unverified");
        },
      );

      it("also compares the call's own barge_in_ms when the report has one", async () => {
        for (const value of [100, 140])
          await scenario({ bargeInMs: { 0: value } }).accepts();
        for (const value of [0, 99, 141])
          await scenario({ bargeInMs: { 0: value } }).withholds("mismatch");
        // Another case's measurement belongs to another call.
        await scenario({ bargeInMs: { 1: 900 } }).accepts();
      });
    });

    describe("what counts as the remote stop", () => {
      it.each(stages)("requires the %s observation", async (missing) => {
        const f = await counterexample();
        await f.refuses(missing, {
          items: stages.filter((stage) => stage !== missing).map(f.signed),
        });
      });

      it.each(["local_stop_command", "media_gateway", null])(
        "refuses a time observed at %s",
        async (point) => {
          const f = await counterexample();
          f.edit("remote_stop.observationPoint", point);
          await f.refuses("remote_stop");
          f.edit("caller_speech.observationPoint", point);
          await f.refuses("caller_speech");
        },
      );

      it("refuses the stop command time even when the drill reported it", async () => {
        const f = scenario({
          stopMs: 120,
          drill: { succeeded: true, elapsed_ms: 30 },
        });
        await f.withholds("mismatch");
        f.edit("remote_stop.occurredAt", at(spokeAt + 30));
        await f.refuses("remote_stop");
      });

      it("refuses a separate or additional stop command", async () => {
        const f = await counterexample();
        const command = { ...f.signed("remote_stop"), stage: "stop_command" };
        await f.refuses("caller_speech", {
          items: [f.signed("caller_speech"), command],
        });
        Object.assign(f.events.remote_stop, {
          commandSentAt: at(spokeAt + 30),
        });
        await f.refuses("remote_stop");
      });

      it("refuses a cutoff that the playback-cutoff module cannot determine", async () => {
        const f = await counterexample();
        const cutoff = measureCutoff(120, true);
        expect(cutoff).toMatchObject({
          bargeInCutoffMs: 120,
          determinable: false,
        });
        f.edit("remote_stop.cutoff", cutoff);
        await f.refuses("remote_stop");
      });

      it("refuses playback that had already ended when the caller spoke", async () => {
        const f = await counterexample({ stopMs: 10 });
        const cutoff = measureCutoff(0);
        expect(cutoff).toMatchObject({
          bargeInCutoffMs: 0,
          determinable: true,
        });
        f.edit("remote_stop.cutoff", cutoff);
        await f.refuses("remote_stop");
      });

      const cutoffs: [string, unknown][] = [
        ["determinable", "yes"],
        ["determinable", 1],
        ["determinable", undefined],
        ["precisionMs", 19],
        ["precisionMs", 1000],
        ["precisionMs", null],
        ["bargeInCutoffMs", null],
        ["bargeInCutoffMs", "120"],
        ["bargeInCutoffMs", 119.5],
        ["bargeInCutoffMs", 99],
        ["bargeInCutoffMs", 141],
      ];
      it.each(cutoffs)("refuses a cutoff with %s %s", async (field, value) => {
        const f = await counterexample();
        f.edit(`remote_stop.cutoff.${field}`, value);
        await f.refuses("remote_stop");
      });

      it("allows the two observers one frame of difference", async () => {
        const f = scenario();
        for (const value of [100, 140]) {
          f.edit("remote_stop.cutoff.bargeInCutoffMs", value);
          await f.accepts();
        }
      });

      it("refuses a missing cutoff or one with other content", async () => {
        const f = await counterexample();
        const { cutoff } = f.events.remote_stop;
        f.edit("remote_stop.cutoff", { ...cutoff, reasons: [] });
        await f.refuses("remote_stop");
        f.edit("remote_stop.cutoff", null);
        await f.refuses("remote_stop");
      });
    });

    const unapproved = [
      ["candidate_sha", "f".repeat(40)],
      ["authorization_sha256", sha("other")],
      ["load_multiplier", 1],
      ["candidate_id", direct],
      ["runtime_profile_sha256", sha("other")],
      ["measurement_sha256", sha("other")],
      ["report_sha256", sha("other")],
      ["batch_id", "batch-9"],
      ["call_id", "call-999"],
      ["scenario_id", "UV-HOLD-999"],
      ["input_audio_sha256", sha("other")],
      ["drill", "reconnect"],
      ["drill", null],
    ] as const;
    const legs = [
      "sessionId",
      "carrierChannelId",
      "carrierLegId",
      "asteriskId",
    ];

    describe("one run, candidate, call and leg", () => {
      it.each(unapproved)(
        "refuses a unanimous %s of %s that was not approved",
        async (field, value) => {
          const f = await counterexample();
          f.edit(both(field), value);
          await f.refuses("caller_speech");
        },
      );

      it.each(["repository", "workflow_sha", "run_id", "run_attempt"])(
        "binds run.%s",
        async (field) => {
          const f = await counterexample();
          f.edit(`remote_stop.run.${field}`, 9);
          await f.refuses("remote_stop");
          f.edit(`caller_speech.run.${field}`, 9);
          await f.refuses("caller_speech");
        },
      );

      it.each(legs)("requires an opaque %s", async (field) => {
        const f = await counterexample();
        for (const value of ["", "synthetic leg", 7]) {
          f.edit(both(field), value);
          await f.refuses("caller_speech");
        }
      });

      it("refuses a stop spliced from another run, candidate or leg", async () => {
        await counterexample();
        const changes = [
          ...unapproved,
          ...legs.map((name) => [name, "synthetic-other"] as const),
        ];
        await Promise.all(
          changes.map(async ([field, value]) => {
            const other = scenario();
            other.edit(`remote_stop.${field}`, value);
            await other.refuses("remote_stop");
          }),
        );
      });

      it("refuses either half spliced from another approved call", async () => {
        const f = await counterexample();
        Object.assign(f.events.remote_stop, f.batch.calls[1]);
        await f.refuses("remote_stop");
        // The same call throughout is one barge-in again.
        Object.assign(f.events.caller_speech, f.batch.calls[1]);
        await f.accepts();
        Object.assign(f.events.remote_stop, f.batch.calls[0]);
        await f.refuses("remote_stop");
      });

      it("leaves a direct SIP call unverified beside a consistent gateway call", async () => {
        const profiles: Profile[] = [gateway, direct];
        await scenario({ profiles, profile: gateway }).accepts();
        const f = scenario({ profiles, profile: direct });
        await f.refuses("caller_speech");
      });
    });

    type Row = [string, Stage, string, unknown];
    const rows: Row[] = [
      [
        "a stop for other speech",
        "remote_stop",
        "remote_stop.speechEventId",
        "synthetic-other",
      ],
      [
        "one event ID for both events",
        "remote_stop",
        "remote_stop.sourceEventId",
        "synthetic-speech-event",
      ],
      [
        "a private event ID",
        "caller_speech",
        "caller_speech.sourceEventId",
        "+",
      ],
      ["a moved stage", "remote_stop", "remote_stop.stage", "caller_speech"],
      [
        "speech before the report",
        "caller_speech",
        "caller_speech.occurredAt",
        at(-1),
      ],
      [
        "speech after the report",
        "caller_speech",
        "caller_speech.occurredAt",
        at(durationMs + 1),
      ],
      [
        "speech after the stop",
        "remote_stop",
        "caller_speech.occurredAt",
        at(spokeAt + 121),
      ],
      [
        "a time that is not canonical UTC",
        "remote_stop",
        "remote_stop.occurredAt",
        at(spokeAt + 120).replace("Z", "+00:00"),
      ],
    ];
    it.each(rows)("refuses %s", async (_, stage, paths, value) => {
      const f = await counterexample();
      f.edit(paths, value);
      await f.refuses(stage);
    });

    describe("order and the report window", () => {
      // A stop of 1 ms keeps the cutoff within one frame of every time below.
      it.each([0, -1, -19])(
        "refuses a stop %s ms after the speech",
        async (offset) => {
          const f = await counterexample({ stopMs: 1 });
          f.edit("remote_stop.occurredAt", at(spokeAt + offset));
          await f.refuses("remote_stop");
        },
      );

      it("refuses a stop after the report", async () => {
        const f = await counterexample();
        f.edit("caller_speech.occurredAt", at(durationMs - 119));
        f.edit("remote_stop.occurredAt", at(durationMs + 1));
        await f.refuses("remote_stop");
      });
    });

    describe("independent signers", () => {
      const approvals = [
        "authority",
        "executor",
        "trust",
        "carrierLedger",
        "providerLedger",
        "carrier",
        "provider",
        "human",
        "gcp",
      ] as const;
      it.each(stages)(
        "refuses a %s signed with an approval, execution, billing or source key",
        async (stage) => {
          const f = await counterexample();
          for (const role of approvals) {
            f.keys[stage] = f.signers[role];
            f.env[pin(stage)] = pem(f.signers[role].publicKey);
            await f.refuses(stage);
          }
        },
      );

      it("refuses one key for both observations", async () => {
        const f = await counterexample();
        f.keys.remote_stop = f.keys.caller_speech;
        f.env[pin("remote_stop")] = f.env[pin("caller_speech")];
        await f.refuses("remote_stop");
      });

      it.each(["DTMF_OPERATION", "TRANSFER_ACKNOWLEDGEMENT"])(
        "refuses the key configured for %s",
        async (name) => {
          const f = await counterexample();
          const other = `UNATTENDED_VOICE_${name}_PUBLIC_KEY`;
          f.env[other] = pem(pair().publicKey);
          await f.accepts();
          for (const stage of [...stages].reverse()) {
            f.env[other] = f.env[pin(stage)];
            await f.refuses(stage);
          }
        },
      );

      it.each(stages)(
        "refuses a %s with an unknown, missing or non-Ed25519 key",
        async (stage) => {
          const f = await counterexample();
          const known = f.keys[stage];
          f.keys[stage] = pair();
          await f.refuses(stage);
          f.keys[stage] = generateKeyPairSync("ed448");
          f.env[pin(stage)] = pem(f.keys[stage].publicKey);
          await f.refuses(stage);
          f.keys[stage] = known;
          delete f.env[pin(stage)];
          await f.refuses(stage);
        },
      );
    });

    describe("untrusted input", () => {
      it.each(stages)("refuses a tampered %s", async (stage) => {
        const f = await counterexample();
        const forged = (change: object) => ({
          items: stages.map((name) => ({
            ...f.signed(name),
            ...(name === stage ? change : {}),
          })),
        });
        const { signature } = f.signed(stage);
        const flipped = Buffer.from(signature, "base64url");
        flipped[0]! ^= 1;
        await f.refuses(
          stage,
          forged({ signature: flipped.toString("base64url") }),
        );
        await f.refuses(stage, forged({ signature: `${signature}==` }));
        const later = { ...f.events[stage], occurredAt: at(spokeAt + 110) };
        await f.refuses(
          stage,
          forged({
            payload: Buffer.from(JSON.stringify(later)).toString("base64url"),
          }),
        );
      });

      it("refuses a repeated stage or a replayed envelope", async () => {
        const f = await counterexample();
        const pairOfEvents = stages.map(f.signed);
        for (const stage of stages)
          await f.refuses("caller_speech", {
            items: [...pairOfEvents, f.signed(stage)],
          });
      });

      it("refuses a signed payload moved to the other stage", async () => {
        const f = await counterexample();
        f.env[pin("remote_stop")] = f.env[pin("caller_speech")];
        delete f.env[pin("caller_speech")];
        const moved = { ...f.signed("caller_speech"), stage: "remote_stop" };
        await f.refuses("caller_speech", { items: [moved] });
      });

      it.each([
        ["call_id", "{", '{"call_id":"call-1",'],
        ["escaped call_id", "{", '{"call\\u005fid":"call-1",'],
        ["occurredAt", "{", `{"occurredAt":"${at(spokeAt)}",`],
        ["nested cutoff", '"cutoff":{', '"cutoff":{"determinable":false,'],
      ])("refuses a duplicate signed %s", async (_, match, replacement) => {
        const f = await counterexample();
        const raw = JSON.stringify(f.events.remote_stop).replace(
          match,
          replacement,
        );
        expect(JSON.parse(raw)).toEqual(f.events.remote_stop);
        await f.refuses("remote_stop", {
          items: [f.signed("caller_speech"), f.signedJson("remote_stop", raw)],
        });
      });

      it("refuses duplicate or unknown bundle members", async () => {
        const f = await counterexample();
        const events = JSON.stringify(stages.map(f.signed));
        for (const extra of ['"events":[],', '"note":1,'])
          await f.refuses("caller_speech", {
            items: `{"schema_version":1,${extra}"events":${events}}`,
          });
        await f.refuses("caller_speech", {
          items: `{"schema_version":2,"events":${events}}`,
        });
        await f.refuses("caller_speech", { items: "synthetic-not-json" });
      });

      it.each(stages)(
        "refuses call content or a missing field in the %s and keeps it private",
        async (stage) => {
          const f = await counterexample();
          Object.assign(f.events[stage], {
            transcript: "synthetic-transcript",
            phone: "+886900000000",
          });
          await f.refuses(stage);
          Object.assign(f.events[stage], {
            transcript: undefined,
            phone: undefined,
          });
          await f.accepts();
          f.edit(`${stage}.asteriskId`, undefined);
          await f.refuses(stage);
        },
      );

      it("rechecks the approval, report and source receipts themselves", async () => {
        const f = await counterexample();
        for (const extra of [
          ["--mode", "live"],
          ["--candidate", "gemini_live"],
          ["--load-multiplier", "1"],
          ["--observations", "synthetic-other"],
        ])
          await f.refuses("caller_speech", { extra });
        f.write("report", envelope(f.report, pair().privateKey));
        await f.refuses("caller_speech");
        f.write("report", envelope(f.report, f.signers.executor.privateKey));
        await f.accepts();
        f.write("carrier", { schema_version: 1, receipts: [] });
        await f.refuses("caller_speech");
      });

      it("cannot establish call identity without the source registry", async () => {
        const f = await counterexample();
        delete f.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY;
        await f.refuses("caller_speech");
      });
    });
  },
);
