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
import { afterAll, describe, expect, it } from "vitest";
import { ObjectStoreRecorderObjectStore } from "../../apps/voice-media-worker/src/recording/object-store-recorder";

const root = resolve(__dirname, "../..");
const verification = join(root, "operations/verification");
const cli = join(verification, "unattended-voice-recording-reconciliation.mjs");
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
const origin = Math.floor((Date.now() - durationMs - 100_000) / 1000) * 1000;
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
  const scratch = mkdtempSync(join(tmpdir(), "uv-recording-"));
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

const stages = ["recording_archive", "carrier_end", "track_speech"] as const;
type Stage = (typeof stages)[number];
const pinNames: Record<Stage, string> = {
  recording_archive: "ARCHIVE",
  carrier_end: "CARRIER_END",
  track_speech: "TRACK_SPEECH",
};
const pin = (stage: Stage) =>
  `UNATTENDED_VOICE_RECORDING_${pinNames[stage]}_PUBLIC_KEY`;
const unverified = {
  mode: "offline_recording_reconciliation",
  synthetic_or_offline: true,
  scoring_status: "pending_source_verification",
  live_bidirectional_recording_evidence: "pending",
  status: "unverified",
  reason: "unverified_chain",
  recording_archive: "unverified",
  carrier_end: "unverified",
  track_speech: "unverified",
  inbound: "unverified",
  outbound: "unverified",
  precision_ms: 20,
  unrecorded_before_recording_ms: null,
};
const endMs = 30_000;
const answeredMs = 1000;
// Recording offset 0 comes after the answer, as in the production flow.
const unrecordedMs = 300;
const startMs = answeredMs + unrecordedMs;
const endedMs = startMs + endMs;

// The key comes from the production writer, never from a hand-made string.
const scope = {
  brandId: "synthetic-brand",
  callId: sha("synthetic-pbx-call"),
  recordingId: "synthetic-recording",
  legId: "synthetic-leg",
};
const writer = (callId = scope.callId) =>
  new ObjectStoreRecorderObjectStore({
    putObjectVersion: async () => ({
      versionId: "synthetic-version-1",
      storedAt: at(endedMs + 1000),
    }),
    getObjectVersion: async () => {
      throw new Error("not used");
    },
  }).putImmutable({ ...scope, callId }, Buffer.from("synthetic-manifest"));
const objectKey = (await writer()).objectKey;
const spans = [{ startMs: 500, endMs: 4000 }];

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object"
    ? Object.values(value).flatMap(strings)
    : [];
}

function scenario() {
  const f = fixture({
    profiles: [gateway],
    profile: gateway,
    drill: { succeeded: true, elapsed_ms: 100 },
    bargeInMs: {},
  });
  const batch = f.batches[0]!;
  const keys = {
    recording_archive: pair(),
    carrier_end: pair(),
    track_speech: pair(),
  };
  for (const stage of stages) f.env[pin(stage)] = pem(keys[stage].publicKey);

  const checksum = sha("synthetic-manifest");
  const common = (stage: Stage, point: string) => ({
    ...structuredClone(batch.binding),
    ...batch.calls[0]!,
    stage,
    sourceEventId: `synthetic-${stage}`,
    occurredAt: at(endedMs + 2000),
    observationPoint: point,
    batch_id: batch.batch_id,
    report_sha256: sha(JSON.stringify(f.report)),
    load_multiplier: f.report.load_multiplier,
    recordingId: "synthetic-recording",
    sessionId: "synthetic-session",
    carrierChannelId: "1766491200.42",
    carrierLegId: "synthetic-leg",
    asteriskId: "synthetic-pbx",
  });
  const track = () => ({
    speech: structuredClone(spans),
    gaps: [] as { startMs: number; endMs: number }[],
  });
  const events = {
    recording_archive: {
      ...common("recording_archive", "object_store_readback"),
      manifestRef: {
        objectKey,
        objectVersion: "synthetic-version-1",
        checksum,
        byteLength: 4096,
        durableAt: at(endedMs + 1000),
      },
      coverage: {
        startMs: 0,
        endMs,
        channels: ["inbound", "outbound"],
        closedEventId: "synthetic-closed-event",
        endedAt: at(endedMs),
      },
      recordingStartedAt: at(startMs),
      readback: {
        objectVersion: "synthetic-version-1",
        checksum,
        byteLength: 4096,
      },
    },
    carrier_end: {
      ...common("carrier_end", "carrier_signalling"),
      answeredAt: at(answeredMs),
      endedAt: at(endedMs),
      closedEventId: "synthetic-closed-event",
    },
    track_speech: {
      ...common("track_speech", "recording_content"),
      measuredObject: {
        objectKey,
        objectVersion: "synthetic-version-1",
        checksum,
      },
      analyzedStartMs: 0,
      analyzedEndMs: endMs,
      precisionMs: 20,
      determinable: true,
      tracks: { inbound: track(), outbound: track() } as Record<
        string,
        unknown
      >,
    },
  };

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
  const signed = (stage: Stage) => ({
    stage: stage as string,
    ...signJson(JSON.stringify(events[stage]), keys[stage].privateKey),
  });
  async function check(items: unknown = stages.map(signed)) {
    const file = join(f.scratch, "observations");
    writeFileSync(
      file,
      typeof items === "string"
        ? items
        : JSON.stringify({ schema_version: 1, events: items }),
    );
    const run = await f.invoke(cli, [...f.args, "--observations", file]);
    expect(run.stderr).toBe("");
    const inputs = [
      ...strings(events),
      ...strings(f.env),
      ...f.args,
      f.scratch,
    ];
    for (const text of inputs)
      if (text && ![...stages, "inbound", "outbound"].includes(text as never))
        expect(run.stdout).not.toContain(text);
    expect(run.stdout).not.toMatch(
      /synthetic-|AUTH-UV|PUBLIC KEY|transcript|\+?\d{8,}|accept|pass|p95/i,
    );
    return { exit: run.status, output: JSON.parse(run.stdout) };
  }
  async function accepts(items?: unknown) {
    expect(await check(items)).toEqual({
      exit: 0,
      output: {
        ...unverified,
        status: "consistent",
        reason: null,
        recording_archive: "observed",
        carrier_end: "observed",
        track_speech: "observed",
        inbound: "audible",
        outbound: "audible",
        unrecorded_before_recording_ms: unrecordedMs,
      },
    });
  }
  async function refuses(
    status: "mismatch" | "unverified",
    reason: string,
    expected: Partial<typeof unverified> = {},
    items?: unknown,
  ) {
    expect(await check(items)).toEqual({
      exit: 1,
      output: { ...unverified, status, reason, ...expected },
    });
  }
  return { ...f, batch, keys, events, edit, signed, check, accepts, refuses };
}

async function counterexample() {
  const f = scenario();
  await f.accepts();
  return f;
}

const archived = { recording_archive: "observed" };
const ended = { ...archived, carrier_end: "observed" };
const measuredAll = {
  ...ended,
  track_speech: "observed",
  inbound: "audible",
  outbound: "audible",
};

describe.concurrent(
  "UV-EXEC-028-DEV-6 offline two-track recording reconciliation",
  { timeout: 30_000 },
  () => {
    it("does not reconcile without observations", async () => {
      const f = scenario();
      const run = await f.invoke(cli, f.args);
      expect(run.status).toBe(1);
      expect(JSON.parse(run.stdout)).toEqual(unverified);
    });

    it("accepts one consistent call in either input order and states what it is not", async () => {
      const f = scenario();
      await f.accepts();
      await f.accepts(stages.map(f.signed).reverse());
      const { output } = await f.check();
      expect(output).toMatchObject({
        synthetic_or_offline: true,
        live_bidirectional_recording_evidence: "pending",
      });
    });

    it("tolerates one frame at the carrier end and reports the unrecorded start", async () => {
      const f = scenario();
      expect((await f.check()).output.unrecorded_before_recording_ms).toBe(
        unrecordedMs,
      );
      f.edit("carrier_end.endedAt", at(endedMs + 20));
      await f.accepts();
      f.edit("carrier_end.endedAt", at(endedMs - 20));
      await f.accepts();
      f.edit("carrier_end.endedAt", at(endedMs + 21));
      await f.refuses("mismatch", "coverage_end_mismatch", ended);
      f.edit("carrier_end.endedAt", at(endedMs - 21));
      await f.refuses("mismatch", "coverage_end_mismatch", ended);
    });

    it("accepts a recording that starts 21 ms or 5 s after answer and lists the gap", async () => {
      for (const late of [21, 5000]) {
        const f = scenario();
        f.edit("recording_archive.recordingStartedAt", at(answeredMs + late));
        f.edit("recording_archive.coverage.endMs", endedMs - answeredMs - late);
        f.edit("track_speech.analyzedEndMs", endedMs - answeredMs - late);
        expect((await f.check()).output).toMatchObject({
          status: "consistent",
          unrecorded_before_recording_ms: late,
        });
      }
    });

    it("refuses a recording that starts before the call was answered", async () => {
      const f = scenario();
      f.edit("recording_archive.recordingStartedAt", at(answeredMs - 1));
      f.edit("recording_archive.coverage.endMs", endedMs - answeredMs + 1);
      await f.refuses("mismatch", "recording_before_answer", ended);
    });

    it("refuses a start plus coverage that is not the signed end", async () => {
      const f = scenario();
      f.edit("recording_archive.recordingStartedAt", at(startMs + 1));
      await f.refuses("mismatch", "coverage_end_mismatch", ended);
    });

    describe("production object key", () => {
      it("is longer than the old limit yet accepted", () => {
        expect(objectKey.length).toBeGreaterThan(128);
        expect(objectKey.length).toBeLessThanOrEqual(500);
      });

      it("accepts a UUID-style call id key and a 500 character key", async () => {
        const f = scenario();
        const key = (await writer("11111111-1111-4111-8111-111111111111"))
          .objectKey;
        f.edit("recording_archive.manifestRef.objectKey", key);
        f.edit("track_speech.measuredObject.objectKey", key);
        await f.accepts();
        const long = key.replace(
          "synthetic-brand",
          "b".repeat(500 - key.length + "synthetic-brand".length),
        );
        expect(long.length).toBe(500);
        f.edit("recording_archive.manifestRef.objectKey", long);
        f.edit("track_speech.measuredObject.objectKey", long);
        await f.accepts();
      });

      it.each([
        ["another content", (k: string) => k.replace(/[^/]+$/, "x")],
        [
          "another content hash",
          (k: string) => k.replace(/[^/]+$/, sha("another-manifest")),
        ],
        [
          "another leg",
          (k: string) => k.replace("/synthetic-leg/", "/synthetic-other-leg/"),
        ],
        ["fewer segments", (k: string) => k.replace("voice-recording/", "")],
        [
          "more segments",
          (k: string) => k.replace("/manifest/", "/manifest/extra/"),
        ],
        [
          "another prefix",
          (k: string) => k.replace("voice-recording", "other"),
        ],
        [
          "a space",
          (k: string) => k.replace("synthetic-brand", "synthetic brand"),
        ],
        ["a dot segment", (k: string) => k.replace("synthetic-brand", "..")],
      ])("refuses a key with %s", async (_, change) => {
        const f = scenario();
        const key = change(objectKey);
        f.edit("recording_archive.manifestRef.objectKey", key);
        f.edit("track_speech.measuredObject.objectKey", key);
        await f.refuses("unverified", "unverified_chain");
      });

      it("accepts S3-style object versions with + and /", async () => {
        const f = scenario();
        f.edit(
          "recording_archive.manifestRef.objectVersion recording_archive.readback.objectVersion track_speech.measuredObject.objectVersion",
          "a+b/c=d".padEnd(500, "z"),
        );
        await f.accepts();
      });

      it("refuses a key over 500 characters, another recording or a wrong shape", async () => {
        const f = scenario();
        const tooLong = objectKey.replace("synthetic-brand", "b".repeat(400));
        for (const key of [
          tooLong,
          objectKey.replace("synthetic-recording", "synthetic-other"),
          objectKey.replace("/manifest/", "/segment/"),
          "brand/call/recording/object",
        ]) {
          f.edit("recording_archive.manifestRef.objectKey", key);
          f.edit("track_speech.measuredObject.objectKey", key);
          await f.refuses("unverified", "unverified_chain");
        }
      });
    });

    describe("object integrity", () => {
      it.each([
        ["objectVersion", "synthetic-version-2"],
        ["checksum", sha("other")],
        ["byteLength", 4095],
      ])(
        "refuses a readback %s that differs from the sealed ref",
        async (field, value) => {
          const f = await counterexample();
          f.edit(`recording_archive.readback.${field}`, value);
          await f.refuses("mismatch", "object_integrity_mismatch");
        },
      );

      it("refuses a sealed ref that is malformed", async () => {
        const f = await counterexample();
        f.edit("recording_archive.manifestRef.checksum", "abc");
        f.edit("recording_archive.readback.checksum", "abc");
        await f.refuses("unverified", "unverified_chain");
      });
    });

    describe("coverage from 0 to the signed call end", () => {
      it.each([
        ["recording_archive.coverage.startMs", 20, "coverage_not_from_zero"],
        [
          "recording_archive.coverage.closedEventId",
          "synthetic-other-event",
          "coverage_end_mismatch",
        ],
        [
          "carrier_end.closedEventId",
          "synthetic-other-event",
          "coverage_end_mismatch",
        ],
        [
          "recording_archive.coverage.endMs",
          endMs - 21,
          "coverage_end_mismatch",
        ],
        [
          "recording_archive.coverage.endMs",
          endMs + 21,
          "coverage_end_mismatch",
        ],
      ])("refuses %s of %s", async (path, value, reason) => {
        const f = await counterexample();
        f.edit(path, value);
        await f.refuses("mismatch", reason, {
          recording_archive: "observed",
          ...(path.startsWith("recording_archive.coverage.startMs")
            ? {}
            : { carrier_end: "observed" }),
        });
      });

      it("refuses an end time that is not the signed carrier end", async () => {
        const f = await counterexample();
        f.edit("recording_archive.coverage.endedAt", at(endedMs - 1000));
        await f.refuses("mismatch", "coverage_end_mismatch", {
          recording_archive: "observed",
          carrier_end: "observed",
        });
      });

      it("refuses a coverage that ends at zero", async () => {
        const f = scenario();
        f.edit("recording_archive.coverage.endMs", 0);
        f.edit("recording_archive.recordingStartedAt", at(endedMs));
        await f.refuses("unverified", "unverified_chain", archived);
      });

      it("refuses signed times that contradict each other", async () => {
        const f = scenario();
        // Object read back before it was durable.
        f.edit("recording_archive.occurredAt", at(endedMs + 999));
        await f.refuses("unverified", "unverified_chain");
        f.edit("recording_archive.occurredAt", at(endedMs + 1000));
        await f.accepts();
        // Carrier end observed before the call ended.
        f.edit("carrier_end.occurredAt", at(endedMs - 1));
        await f.refuses("unverified", "unverified_chain", archived);
        f.edit("carrier_end.occurredAt", at(endedMs));
        await f.accepts();
        // Speech measured before the object was read back.
        f.edit("track_speech.occurredAt", at(endedMs + 999));
        await f.refuses("unverified", "unverified_chain", ended);
        f.edit("track_speech.occurredAt", at(endedMs + 1000));
        await f.accepts();
        // Call answered before the signed report began.
        f.edit("carrier_end.answeredAt", at(-1));
        await f.refuses("unverified", "unverified_chain", archived);
      });

      it("refuses a manifest sealed before the call ended", async () => {
        const f = await counterexample();
        f.edit("recording_archive.manifestRef.durableAt", at(endedMs - 1));
        await f.refuses("unverified", "unverified_chain");
      });

      describe("whole-second durableAt precision", () => {
        const endedSecMs = Math.floor(endedMs / 1000) * 1000;
        const setTiming = (
          f: ReturnType<typeof scenario>,
          endOffsetMs: number,
          durableOffsetMs: number,
        ) => {
          const startedValue = at(answeredMs + endOffsetMs);
          if (f.events.recording_archive.recordingStartedAt !== startedValue)
            f.edit("recording_archive.recordingStartedAt", startedValue);
          const endedValue = at(endedSecMs + endOffsetMs);
          if (f.events.recording_archive.coverage.endedAt !== endedValue)
            f.edit("recording_archive.coverage.endedAt", endedValue);
          if (f.events.carrier_end.endedAt !== endedValue)
            f.edit("carrier_end.endedAt", endedValue);
          const durableValue = at(endedSecMs + durableOffsetMs);
          if (f.events.recording_archive.manifestRef.durableAt !== durableValue)
            f.edit("recording_archive.manifestRef.durableAt", durableValue);
        };

        it("accepts a whole-second durableAt in the same second as a millisecond endedAt without rewriting it", async () => {
          const f = scenario();
          setTiming(f, 300, 0);
          expect(f.events.recording_archive.manifestRef.durableAt).toMatch(
            /\.000Z$/,
          );
          expect(f.events.recording_archive.coverage.endedAt).toMatch(
            /\.300Z$/,
          );
          await f.accepts();
          const bundle = JSON.parse(
            readFileSync(join(f.scratch, "observations"), "utf8"),
          ) as { events: { stage: string; payload: string }[] };
          const archiveItem = bundle.events.find(
            (item) => item.stage === "recording_archive",
          )!;
          const archivePayload = JSON.parse(
            Buffer.from(archiveItem.payload, "base64url").toString("utf8"),
          ) as { manifestRef: { durableAt: string } };
          expect(archivePayload.manifestRef.durableAt).toBe(at(endedSecMs));

          // archivedAt >= durableAt still compares against the original whole-second durableAt.
          f.edit("recording_archive.occurredAt", at(endedSecMs + 500));
          f.edit("track_speech.occurredAt", at(endedSecMs + 600));
          await f.accepts();
          f.edit("recording_archive.occurredAt", at(endedSecMs - 1));
          await f.refuses("unverified", "unverified_chain");
        });

        it.each([0, 1, 999])(
          "accepts endedAt +%i ms with whole-second durableAt in the same second",
          async (endOffsetMs) => {
            const f = scenario();
            setTiming(f, endOffsetMs, 0);
            expect(f.events.recording_archive.manifestRef.durableAt).toMatch(
              /\.000Z$/,
            );
            expect(await f.check()).toEqual({
              exit: 0,
              output: {
                ...unverified,
                status: "consistent",
                reason: null,
                recording_archive: "observed",
                carrier_end: "observed",
                track_speech: "observed",
                inbound: "audible",
                outbound: "audible",
                unrecorded_before_recording_ms: endOffsetMs,
              },
            });
          },
        );

        it.each([
          [1000, 0],
          [1001, 0],
          [300, -1000],
        ])(
          "refuses endedAt +%i ms with whole-second durableAt +%i ms from an earlier second",
          async (endOffsetMs, durableOffsetMs) => {
            const f = scenario();
            setTiming(f, endOffsetMs, durableOffsetMs);
            expect(f.events.recording_archive.manifestRef.durableAt).toMatch(
              /\.000Z$/,
            );
            await f.refuses("unverified", "unverified_chain");
          },
        );

        it("keeps exact comparison when durableAt carries milliseconds", async () => {
          const f = scenario();
          setTiming(f, 300, 299);
          expect(f.events.recording_archive.manifestRef.durableAt).toMatch(
            /\.299Z$/,
          );
          await f.refuses("unverified", "unverified_chain");
          setTiming(f, 300, 1);
          expect(f.events.recording_archive.manifestRef.durableAt).toMatch(
            /\.001Z$/,
          );
          await f.refuses("unverified", "unverified_chain");
          setTiming(f, 300, 300);
          expect(f.events.recording_archive.manifestRef.durableAt).toMatch(
            /\.300Z$/,
          );
          await f.accepts();
        });
      });
    });

    describe("two audible tracks", () => {
      it("refuses a recording whose channels lack a track", async () => {
        const f = await counterexample();
        f.edit("recording_archive.coverage.channels", ["inbound"]);
        await f.refuses("mismatch", "channel_missing", archived);
        f.edit("recording_archive.coverage.channels", [
          "inbound",
          "outbound",
          "mix",
        ]);
        await f.refuses("mismatch", "channel_missing", archived);
        f.edit("recording_archive.coverage.channels", [
          "inbound",
          "inbound",
          "outbound",
        ]);
        await f.refuses("mismatch", "channel_missing", archived);
      });

      it("refuses overlapping speech intervals", async () => {
        const f = await counterexample();
        f.edit("track_speech.tracks.inbound.speech", [
          { startMs: 500, endMs: 4000 },
          { startMs: 3999, endMs: 5000 },
        ]);
        await f.refuses("unverified", "unverified_chain", {
          ...ended,
          track_speech: "observed",
        });
      });

      it("refuses a gap inside the inbound track", async () => {
        const f = await counterexample();
        f.edit("track_speech.tracks.inbound.gaps", [
          { startMs: 5000, endMs: 5200 },
        ]);
        await f.refuses("mismatch", "recording_gap", measuredAll);
      });

      it.each(["inbound", "outbound"])(
        "refuses a missing %s track measurement",
        async (name) => {
          const f = await counterexample();
          const tracks = { ...f.events.track_speech.tracks };
          delete tracks[name];
          f.edit("track_speech.tracks", tracks);
          await f.refuses("mismatch", "track_missing", {
            ...ended,
            track_speech: "observed",
            inbound: name === "inbound" ? "unverified" : "audible",
            outbound: name === "outbound" ? "unverified" : "audible",
          });
        },
      );

      it.each(["inbound", "outbound"])(
        "refuses a silent %s track",
        async (name) => {
          const f = await counterexample();
          f.edit(`track_speech.tracks.${name}.speech`, []);
          await f.refuses("mismatch", "track_silent", {
            ...measuredAll,
            [name]: "silent",
          });
        },
      );

      it("refuses speech shorter than the audible minimum as silence", async () => {
        const f = await counterexample();
        f.edit("track_speech.tracks.inbound.speech", [
          { startMs: 500, endMs: 599 },
        ]);
        await f.refuses("mismatch", "track_silent", {
          ...measuredAll,
          inbound: "silent",
        });
        f.edit("track_speech.tracks.inbound.speech", [
          { startMs: 500, endMs: 600 },
        ]);
        await f.accepts();
      });

      it("refuses all-silent audio even when the object is intact", async () => {
        const f = await counterexample();
        f.edit("track_speech.tracks", {
          inbound: { speech: [], gaps: [] },
          outbound: { speech: [], gaps: [] },
        });
        await f.refuses("mismatch", "all_tracks_silent", {
          ...ended,
          track_speech: "observed",
          inbound: "silent",
          outbound: "silent",
        });
      });

      it.each([
        [
          "a gap inside a track",
          "track_speech.tracks.outbound.gaps",
          [{ startMs: 5000, endMs: 5200 }],
        ],
        ["analysis that stops short", "track_speech.analyzedEndMs", endMs - 21],
        [
          "analysis that does not start at 0",
          "track_speech.analyzedStartMs",
          20,
        ],
      ])("refuses %s", async (_, path, value) => {
        const f = await counterexample();
        f.edit(path, value);
        await f.refuses("mismatch", "recording_gap", measuredAll);
      });

      it("refuses an analyzed range longer than coverage by over one frame", async () => {
        const f = await counterexample();
        f.edit("track_speech.analyzedEndMs", endMs + 21);
        await f.refuses("mismatch", "recording_gap", measuredAll);
      });

      it("refuses a non-integer analyzed end", async () => {
        const f = await counterexample();
        f.edit("track_speech.analyzedEndMs", endMs + 0.5);
        await f.refuses("mismatch", "recording_gap", measuredAll);
      });

      it("refuses speech reported beyond the call end", async () => {
        const f = await counterexample();
        f.edit("track_speech.tracks.inbound.speech", [
          { startMs: 500, endMs: endMs + 1 },
        ]);
        await f.refuses("unverified", "unverified_chain", {
          ...ended,
          track_speech: "observed",
        });
      });

      it("reports an undeterminable analysis and does not pass it", async () => {
        const f = await counterexample();
        f.edit("track_speech.determinable", false);
        await f.refuses("unverified", "speech_undeterminable", {
          ...ended,
          track_speech: "observed",
        });
      });

      it.each([19, 21, 1000, null])(
        "refuses a declared precision of %s ms",
        async (value) => {
          const f = await counterexample();
          f.edit("track_speech.precisionMs", value);
          await f.refuses("unverified", "unverified_chain", ended);
        },
      );

      it.each([
        ["application state", "applicationState", "synthetic-recording-state"],
        ["a byte count", "byteCount", 4096],
        ["a callback arrival time", "callbackArrivedAt", at(endedMs)],
      ])(
        "refuses %s offered as a substitute for audible speech",
        async (_, name, value) => {
          const f = await counterexample();
          Object.assign(f.events.track_speech, { [name]: value });
          await f.refuses("unverified", "unverified_chain", ended);
        },
      );
    });

    describe("one call, one object", () => {
      it.each([
        ["objectKey", "brand/other/recording/object"],
        ["objectVersion", "synthetic-version-0"],
        ["checksum", sha("another recording")],
      ])(
        "refuses speech measured on another object %s (splice)",
        async (field, value) => {
          const f = await counterexample();
          f.edit(`track_speech.measuredObject.${field}`, value);
          await f.refuses("mismatch", "measured_object_mismatch", ended);
        },
      );

      it.each([
        ["call_id", "call-999"],
        ["recordingId", "synthetic-other-recording"],
        ["sessionId", "synthetic-other-session"],
        ["carrierChannelId", "1766491200.99"],
        ["carrierLegId", "synthetic-other-leg"],
        ["asteriskId", "synthetic-other-pbx"],
      ])("refuses a carrier end of another %s", async (field, value) => {
        const f = await counterexample();
        f.edit(`carrier_end.${field}`, value);
        await f.refuses("unverified", "binding_mismatch", archived);
      });

      it.each([
        ["call_id", "call-1"],
        ["recordingId", "synthetic-other-recording"],
        ["carrierLegId", "synthetic-other-leg"],
      ])("refuses speech of another %s", async (field, value) => {
        const f = await counterexample();
        f.edit(`track_speech.${field}`, value);
        // call-1 is registered but is another call of the same holdout.
        await f.refuses("unverified", "binding_mismatch", ended);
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
        ["scenario_id", "UV-HOLD-999"],
        ["input_audio_sha256", sha("other")],
      ] as const;
      it.each(unapproved)(
        "refuses a unanimous %s of %s that was not approved",
        async (field, value) => {
          const f = await counterexample();
          for (const stage of stages) f.edit(`${stage}.${field}`, value);
          await f.refuses("unverified", "binding_mismatch");
        },
      );

      it.each(["repository", "workflow_sha", "run_id", "run_attempt"])(
        "binds run.%s",
        async (field) => {
          const f = await counterexample();
          f.edit(`carrier_end.run.${field}`, 9);
          await f.refuses("unverified", "binding_mismatch", archived);
        },
      );
    });

    describe("independent signers", () => {
      it.each(stages)("refuses a missing %s observation", async (missing) => {
        const f = await counterexample();
        const index = stages.indexOf(missing);
        await f.refuses(
          "unverified",
          "unverified_chain",
          Object.fromEntries(
            stages.slice(0, index).map((s) => [s, "observed"]),
          ),
          stages.filter((s) => s !== missing).map(f.signed),
        );
      });

      it.each([
        [0, 1],
        [0, 2],
        [1, 2],
      ])(
        "refuses duplicate source keys between signers %s and %s",
        async (a, b) => {
          const f = await counterexample();
          const [first, second] = [stages[a]!, stages[b]!];
          f.keys[second] = f.keys[first];
          f.env[pin(second)] = pem(f.keys[first].publicKey);
          const index = Math.max(a, b);
          // The repeated key is found when the later signer is read, in causal order.
          const order = stages.indexOf(second);
          await f.refuses(
            "unverified",
            "duplicate_source_key",
            Object.fromEntries(
              stages
                .slice(0, Math.min(order, index))
                .map((s) => [s, "observed"]),
            ),
          );
        },
      );

      it.each([
        "authority",
        "executor",
        "carrierLedger",
        "providerLedger",
        "trust",
        "carrier",
        "provider",
        "human",
        "gcp",
      ] as const)(
        "refuses a recording signer that is the %s key",
        async (signer) => {
          const f = await counterexample();
          f.keys.recording_archive = f.signers[signer];
          f.env[pin("recording_archive")] = pem(f.signers[signer].publicKey);
          await f.refuses("unverified", "duplicate_source_key");
        },
      );

      it("refuses a key that is another configured unattended-voice observer", async () => {
        const f = await counterexample();
        f.env.UNATTENDED_VOICE_TRANSFER_REQUEST_PUBLIC_KEY = pem(
          f.keys.carrier_end.publicKey,
        );
        await f.refuses("unverified", "duplicate_source_key", archived);
      });

      it("refuses a bad signature and a non-Ed25519 key", async () => {
        const f = await counterexample();
        const forged = stages.map(f.signed);
        forged[0] = {
          ...forged[0]!,
          signature: signJson("x", pair().privateKey).signature,
        };
        await f.refuses("unverified", "unverified_chain", {}, forged);
        f.keys.recording_archive = generateKeyPairSync("ed448") as never;
        f.env[pin("recording_archive")] = pem(
          f.keys.recording_archive.publicKey,
        );
        await f.refuses("unverified", "unverified_chain");
      });

      it("refuses duplicate or unknown bundle members and reused event ids", async () => {
        const f = await counterexample();
        const all = stages.map(f.signed);
        await f.refuses("unverified", "unverified_chain", {}, [...all, all[0]]);
        await f.refuses("unverified", "unverified_chain", {}, [
          ...all,
          { ...all[0], stage: "transfer_request" },
        ]);
        f.edit("carrier_end.sourceEventId", "synthetic-recording_archive");
        await f.refuses("unverified", "unverified_chain", archived);
      });

      it("refuses an observation point other than the source's own", async () => {
        const f = await counterexample();
        f.edit("track_speech.observationPoint", "application_state");
        await f.refuses("unverified", "unverified_chain", ended);
      });
    });

    describe("input hygiene", () => {
      it("refuses timestamps outside the report window and non-canonical ones", async () => {
        const f = await counterexample();
        f.edit("carrier_end.occurredAt", at(durationMs + 1000));
        await f.refuses("unverified", "unverified_chain", archived);
        f.edit("carrier_end.occurredAt", "2026-12-24");
        await f.refuses("unverified", "unverified_chain", archived);
      });

      it("refuses duplicate JSON members inside a signed payload", async () => {
        const f = await counterexample();
        const json = JSON.stringify(f.events.carrier_end).replace(
          "{",
          `{"stage":"carrier_end",`,
        );
        const items = stages.map((stage) =>
          stage === "carrier_end"
            ? { stage, ...signJson(json, f.keys.carrier_end.privateKey) }
            : f.signed(stage),
        );
        await f.refuses("unverified", "unverified_chain", archived, items);
      });

      it("refuses an unknown extra field such as a transcript or a number", async () => {
        const f = await counterexample();
        Object.assign(f.events.track_speech, { transcript: "synthetic-words" });
        await f.refuses("unverified", "unverified_chain", ended);
      });

      it("refuses unreadable observation files", async () => {
        const f = await counterexample();
        await f.refuses("unverified", "unverified_chain", {}, "not json");
        await f.refuses("unverified", "unverified_chain", {}, "{}");
      });
    });
  },
);
