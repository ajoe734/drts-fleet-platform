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
import {
  PBX_DIAL_FAILURES,
  type PbxHandoffBridgeProof,
} from "../../apps/api/src/modules/voice-booking/voice-handoff.service";

const root = resolve(__dirname, "../..");
const verification = join(root, "operations/verification");
const verifier = join(verification, "unattended-voice-eval.mjs");
const cli = join(verification, "unattended-voice-transfer-reconciliation.mjs");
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
const created = (n: number) =>
  `${sha(String(n)).slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, "0")}`;

// Each scenario owns its directory, so the cases can run concurrently.
const directories: string[] = [];
afterAll(() => {
  for (const path of directories)
    rmSync(path, { force: true, recursive: true });
});

// Generate only the external artifacts. Run the unmodified hosted verifier
// over the repository's complete holdout, both ledgers and per-call receipts.
const gateway = "twm_llm_twm";
const direct = "openai_provider_direct_sip";
type Profile = typeof gateway | typeof direct;
function fixture(outcome: string, profiles: Profile[]) {
  const scratch = mkdtempSync(join(tmpdir(), "uv-transfer-"));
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
    authorization_ref: "AUTH-UV-LIVE-TRANSFER-FIXTURE",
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
    const drill = { succeeded: true, elapsed_ms: 100 };
    const measurements = {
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

const stages = ["request", "bridge", "acknowledgement", "agent_audio"] as const;
type Stage = (typeof stages)[number];
const offline = {
  mode: "offline_transfer_reconciliation",
  synthetic_or_offline: true,
  scoring_status: "pending_source_verification",
};
// structuredClone would keep one proof shared by two observations.
const separate = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
const pin = (stage: Stage) =>
  `UNATTENDED_VOICE_TRANSFER_${stage.toUpperCase()}_PUBLIC_KEY`;

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object"
    ? Object.values(value).flatMap(strings)
    : [];
}

type Options = {
  outcome?: string;
  profiles?: Profile[];
  // Which of the approved profiles the transferred call belongs to.
  profile?: Profile;
};
function scenario({
  outcome = "handoff_human",
  profiles = [gateway],
  profile = gateway,
}: Options = {}) {
  const f = fixture(outcome, profiles);
  const batch = f.batches.find((b) => b.binding.candidate_id === profile)!;
  const keys = {
    request: pair(),
    bridge: pair(),
    acknowledgement: pair(),
    agent_audio: pair(),
  };
  for (const stage of stages) f.env[pin(stage)] = pem(keys[stage].publicKey);

  // The type keeps this fixture on the production proof's exact five fields.
  const proof: PbxHandoffBridgeProof = {
    carrierChannelId: created(1),
    agentChannelId: created(2),
    relayChannelId: created(3),
    bridgeId: created(4),
    endpointName: "synthetic-endpoint",
  };
  const common = {
    ...batch.binding,
    ...batch.calls[0]!,
    batch_id: batch.batch_id,
    report_sha256: sha(JSON.stringify(f.report)),
    load_multiplier: f.report.load_multiplier,
    sessionId: "synthetic-session",
    carrierChannelId: proof.carrierChannelId,
    carrierLegId: "synthetic-leg",
    asteriskId: "synthetic-pbx",
  };
  const attempt = {
    handoffId: "synthetic-handoff",
    agentId: "synthetic-agent",
    expectedBridgeAttempt: 1,
  };
  const events = separate({
    request: {
      ...common,
      ...attempt,
      stage: "request",
      sourceEventId: "synthetic-request-event",
      occurredAt: at(1000),
      endpointName: proof.endpointName,
      expectedSessionVersion: 7,
      leaseEpoch: 3,
    },
    bridge: {
      ...common,
      ...attempt,
      stage: "bridge",
      sourceEventId: "synthetic-bridge-event",
      occurredAt: at(5000),
      requestEventId: "synthetic-request-event",
      outcome: "bridged",
      proof,
    },
    acknowledgement: {
      ...common,
      ...attempt,
      stage: "acknowledgement",
      sourceEventId: "synthetic-ack-event",
      occurredAt: at(5600),
      bridgeEventId: "synthetic-bridge-event",
      completion: { leaseEpoch: 4, sessionVersion: 8 },
      proof,
      controlOwner: "human",
      dialogState: "human_controlled",
      mediaState: "active",
      conversationMode: "human",
      leaseEpoch: 4,
      sessionVersion: 9,
      mediaAckVersion: 1,
    },
    agent_audio: {
      ...common,
      stage: "agent_audio",
      sourceEventId: "synthetic-audio-event",
      occurredAt: at(9200),
      bridgeEventId: "synthetic-bridge-event",
      agentChannelId: proof.agentChannelId,
      bridgeId: proof.bridgeId,
      callerToAgent: { firstAt: at(5500), lastAt: at(9000) },
      agentToCaller: { firstAt: at(5550), lastAt: at(9100) },
    },
  });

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
    stage,
    ...signJson(raw, keys[stage].privateKey),
  });
  const signed = (stage: Stage) =>
    signedJson(stage, JSON.stringify(events[stage]));

  type Bundle = ReturnType<typeof signed>[] | string;
  async function check(
    items: Bundle = stages.map(signed),
    extra: string[] = [],
  ) {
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
    // Neither the observations, file names, keys nor claims of live evidence.
    const inputs = [
      ...strings(events),
      ...strings(f.env),
      ...f.args,
      f.scratch,
    ];
    for (const text of inputs)
      if (!stages.includes(text as Stage))
        expect(run.stdout).not.toContain(text);
    expect(run.stdout).not.toMatch(
      /synthetic-|AUTH-UV|PUBLIC KEY|live|accept/i,
    );
    return { exit: run.status, output: JSON.parse(run.stdout) };
  }
  async function accepts(items?: Bundle, extra?: string[]) {
    expect(await check(items, extra)).toEqual({
      exit: 0,
      output: {
        ...offline,
        status: "consistent",
        request: "observed",
        bridge: "observed",
        acknowledgement: "observed",
        agent_audio: "observed",
      },
    });
  }
  // The refused stage and everything after it carry no positive result.
  async function refuses(
    stage: Stage,
    {
      items,
      extra,
      result = "unverified",
    }: {
      items?: Bundle;
      extra?: string[];
      result?: string;
    } = {},
  ) {
    const refused = stages.indexOf(stage);
    expect(await check(items, extra)).toEqual({
      exit: 1,
      output: {
        ...offline,
        status: "unverified",
        ...Object.fromEntries(
          stages.map((name, i) => [
            name,
            i < refused ? "observed" : i === refused ? result : "unverified",
          ]),
        ),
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
    refuses,
  };
}

// Prove the unchanged chain first, so that only the edit explains a refusal.
async function counterexample(options?: Options) {
  const f = scenario(options);
  await f.accepts();
  return f;
}

const everywhere = (field: string) =>
  stages.map((stage) => `${stage}.${field}`).join(" ");
const everyProof = (field: string) =>
  `bridge.proof.${field} acknowledgement.proof.${field}`;

describe.concurrent(
  "UV-EXEC-028-DEV-4 offline transfer to a human agent",
  { timeout: 30_000 },
  () => {
    it("reproduces the gap: signed handoff drills and usage receipts reconcile without any transfer observation", async () => {
      const f = scenario();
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
      expect(JSON.parse(run.stdout)).toEqual({
        ...offline,
        status: "unverified",
        request: "unverified",
        bridge: "unverified",
        acknowledgement: "unverified",
        agent_audio: "unverified",
      });
    });

    describe("consistent chains", () => {
      it("accepts four matching observations in any input order", async () => {
        const f = scenario();
        await f.accepts();
        await f.accepts(stages.map(f.signed).reverse());
      });

      it("accepts the higher session versions that recovery readback can return", async () => {
        const f = scenario();
        f.edit("acknowledgement.completion.sessionVersion", 12);
        f.edit("acknowledgement.sessionVersion", 15);
        await f.accepts();
      });

      it("accepts an Asterisk carrier channel ID and a first lease of zero", async () => {
        const f = scenario();
        f.edit(
          `${everywhere("carrierChannelId")} ${everyProof("carrierChannelId")}`,
          "1766491200.42",
        );
        f.edit("request.leaseEpoch", 0);
        f.edit("acknowledgement.completion.leaseEpoch", 1);
        f.edit("acknowledgement.leaseEpoch", 1);
        await f.accepts();
      });

      it("accepts speech first heard after the acknowledgement", async () => {
        const f = scenario();
        f.edit("agent_audio.callerToAgent.firstAt", at(6000));
        f.edit("agent_audio.agentToCaller.firstAt", at(6500));
        await f.accepts();
      });
    });

    describe("incomplete transfers", () => {
      it.each(stages)("requires the %s observation", async (missing) => {
        const f = await counterexample();
        await f.refuses(missing, {
          items: stages.filter((stage) => stage !== missing).map(f.signed),
        });
      });

      it("does not treat a queued handoff as a transfer", async () => {
        const f = await counterexample();
        await f.refuses("bridge", { items: [f.signed("request")] });
        f.edit(
          everywhere("expectedBridgeAttempt").replace(/ agent_audio.*/, ""),
          0,
        );
        await f.refuses("request");
      });

      // Read from the production list, so a new failure type fails here.
      it.each(PBX_DIAL_FAILURES)(
        "reports a %s dial as failed",
        async (reason) => {
          const f = await counterexample();
          f.edit("bridge.outcome", reason);
          await f.refuses("bridge", { result: "failed" });
          f.edit("bridge.proof", null);
          await f.refuses("bridge", { result: "failed" });
        },
      );

      it.each(["callerToAgent", "agentToCaller"])(
        "refuses one-way audio without %s",
        async (direction) => {
          const f = await counterexample();
          f.edit(`agent_audio.${direction}`, null);
          await f.refuses("agent_audio");
        },
      );
    });

    const otherRun = {
      repository: "ajoe734/drts-fleet-platform",
      workflow_sha: "b".repeat(40),
      run_id: "124",
      run_attempt: 2,
    };
    const unapproved = [
      ["run", otherRun],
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
    ] as const;
    const legs = [
      "sessionId",
      "carrierLegId",
      "asteriskId",
      "carrierChannelId",
    ];

    describe("one run, candidate and call", () => {
      it.each(unapproved)(
        "refuses a unanimous %s that the approval does not contain",
        async (field, value) => {
          const f = await counterexample();
          f.edit(everywhere(field), value);
          await f.refuses("request");
        },
      );

      it.each(["bridge", "acknowledgement", "agent_audio"] as const)(
        "refuses a %s from another run, candidate, call or leg",
        async (stage) => {
          const f = await counterexample();
          const original = separate(f.events[stage]);
          const changes = [
            ...unapproved,
            ...legs.map((name) => [name, "synthetic-other"] as const),
          ];
          for (const [field, value] of changes) {
            f.edit(`${stage}.${field}`, value);
            await f.refuses(stage);
            Object.assign(f.events[stage], original);
          }
          // Another approved call with its own correct scenario and audio.
          Object.assign(f.events[stage], f.batch.calls[1]);
          await f.refuses(stage);
          Object.assign(f.events[stage], original);
          await f.accepts();
        },
      );

      it.each(["repository", "workflow_sha", "run_id", "run_attempt"])(
        "binds run.%s",
        async (field) => {
          const f = await counterexample();
          f.edit(`acknowledgement.run.${field}`, 9);
          await f.refuses("acknowledgement");
        },
      );
    });

    type Row = [string, Stage, string, unknown];
    const rows: Row[] = [
      // Handoff identity
      ["another handoff", "bridge", "bridge.handoffId", "synthetic-other"],
      ["another agent", "bridge", "bridge.agentId", "synthetic-other"],
      ["another attempt", "bridge", "bridge.expectedBridgeAttempt", 2],
      [
        "an acknowledged earlier handoff",
        "acknowledgement",
        "acknowledgement.handoffId",
        "synthetic-other",
      ],
      [
        "an acknowledged other agent",
        "acknowledgement",
        "acknowledgement.agentId",
        "synthetic-other",
      ],
      [
        "an acknowledged other attempt",
        "acknowledgement",
        "acknowledgement.expectedBridgeAttempt",
        2,
      ],
      ["an unlinked bridge", "bridge", "bridge.requestEventId", "synthetic-x"],
      [
        "an unlinked acknowledgement",
        "acknowledgement",
        "acknowledgement.bridgeEventId",
        "synthetic-x",
      ],
      [
        "unlinked agent audio",
        "agent_audio",
        "agent_audio.bridgeEventId",
        "synthetic-x",
      ],
      ["an unknown dial result", "bridge", "bridge.outcome", "queued"],
      ["a missing bridge proof", "bridge", "bridge.proof", null],

      // Lease and session version
      [
        "a completion on the old lease",
        "acknowledgement",
        "acknowledgement.completion.leaseEpoch",
        3,
      ],
      [
        "a completion that skips a lease",
        "acknowledgement",
        "acknowledgement.completion.leaseEpoch",
        5,
      ],
      [
        "a request from an older lease",
        "acknowledgement",
        "request.leaseEpoch",
        2,
      ],
      [
        "an acknowledgement on the old lease",
        "acknowledgement",
        "acknowledgement.leaseEpoch",
        3,
      ],
      [
        "an acknowledgement on a later lease",
        "acknowledgement",
        "acknowledgement.leaseEpoch",
        5,
      ],
      [
        "a completion without a new session version",
        "acknowledgement",
        "acknowledgement.completion.sessionVersion",
        7,
      ],
      [
        "a completion receipt presented as the acknowledgement",
        "acknowledgement",
        "acknowledgement.sessionVersion",
        8,
      ],

      // Application state that is not yet, or no longer, a connected human
      [
        "a completion still connecting its media",
        "acknowledgement",
        "acknowledgement.conversationMode",
        "connecting",
      ],
      [
        "a coordinator that still owns the call",
        "acknowledgement",
        "acknowledgement.controlOwner",
        "coordinator",
      ],
      [
        "a pending handoff",
        "acknowledgement",
        "acknowledgement.dialogState",
        "handoff_pending",
      ],
      ["ended media", "acknowledgement", "acknowledgement.mediaState", "ended"],
      [
        "an acknowledgement without a version",
        "acknowledgement",
        "acknowledgement.mediaAckVersion",
        0,
      ],

      // Bridge and channels
      [
        "another acknowledged bridge",
        "acknowledgement",
        "acknowledgement.proof.bridgeId",
        created(9),
      ],
      [
        "another acknowledged relay",
        "acknowledgement",
        "acknowledgement.proof.relayChannelId",
        created(9),
      ],
      [
        "audio on another bridge",
        "agent_audio",
        "agent_audio.bridgeId",
        created(9),
      ],
      [
        "audio on another agent channel",
        "agent_audio",
        "agent_audio.agentChannelId",
        created(9),
      ],
      [
        "a proof for another carrier channel",
        "bridge",
        everyProof("carrierChannelId"),
        created(9),
      ],
      [
        "a proof for another endpoint",
        "bridge",
        everyProof("endpointName"),
        "synthetic-other",
      ],
      [
        "an unreserved bridge ID",
        "bridge",
        `${everyProof("bridgeId")} agent_audio.bridgeId`,
        "synthetic-bridge",
      ],
      ["relay = agent", "bridge", everyProof("relayChannelId"), created(2)],
      ["relay = carrier", "bridge", everyProof("relayChannelId"), created(1)],
      ["relay = bridge", "bridge", everyProof("relayChannelId"), created(4)],
      [
        "agent = carrier",
        "bridge",
        `${everyProof("agentChannelId")} agent_audio.agentChannelId`,
        created(1),
      ],

      // Causal order and the report window
      [
        "a bridge as early as its request",
        "bridge",
        "bridge.occurredAt",
        at(1000),
      ],
      ["a bridge before its request", "bridge", "bridge.occurredAt", at(999)],
      ["a request after its bridge", "bridge", "request.occurredAt", at(5001)],
      [
        "an acknowledgement as early as its bridge",
        "acknowledgement",
        "acknowledgement.occurredAt",
        at(5000),
      ],
      [
        "an acknowledgement before its bridge",
        "acknowledgement",
        "acknowledgement.occurredAt",
        at(4999),
      ],
      [
        "caller audio before the bridge",
        "agent_audio",
        "agent_audio.callerToAgent.firstAt",
        at(5000),
      ],
      [
        "agent audio before the bridge",
        "agent_audio",
        "agent_audio.agentToCaller.firstAt",
        at(4999),
      ],
      [
        "caller audio that stops by the acknowledgement",
        "agent_audio",
        "agent_audio.callerToAgent.lastAt",
        at(5600),
      ],
      [
        "agent audio that stops by the acknowledgement",
        "agent_audio",
        "agent_audio.agentToCaller.lastAt",
        at(5600),
      ],
      [
        "caller audio that ends before it starts",
        "agent_audio",
        "agent_audio.callerToAgent.firstAt",
        at(9001),
      ],
      [
        "audio heard after it was attested",
        "agent_audio",
        "agent_audio.occurredAt",
        at(9099),
      ],
      ["a request before the report", "request", "request.occurredAt", at(-1)],
      [
        "audio attested after the report",
        "agent_audio",
        "agent_audio.occurredAt",
        at(durationMs + 1),
      ],
      ["an ambiguous time", "bridge", "bridge.occurredAt", "2026-12-01"],

      // Reused event identifiers
      [
        "the request event ID on the acknowledgement",
        "acknowledgement",
        "acknowledgement.sourceEventId",
        "synthetic-request-event",
      ],
      [
        "the bridge event ID on the acknowledgement",
        "acknowledgement",
        "acknowledgement.sourceEventId",
        "synthetic-bridge-event",
      ],
      [
        "the request event ID on the audio",
        "agent_audio",
        "agent_audio.sourceEventId",
        "synthetic-request-event",
      ],
      [
        "the acknowledgement event ID on the audio",
        "agent_audio",
        "agent_audio.sourceEventId",
        "synthetic-ack-event",
      ],
      [
        "the request event ID on the bridge",
        "bridge",
        "bridge.sourceEventId acknowledgement.bridgeEventId agent_audio.bridgeEventId",
        "synthetic-request-event",
      ],
    ];
    it.each(rows)("refuses %s", async (_, stage, paths, value) => {
      const f = await counterexample();
      f.edit(paths, value);
      await f.refuses(stage);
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

      it.each([
        ["bridge", "request"],
        ["acknowledgement", "request"],
        ["acknowledgement", "bridge"],
        ["agent_audio", "request"],
        ["agent_audio", "bridge"],
        ["agent_audio", "acknowledgement"],
      ] as const)(
        "refuses a %s signed with the %s key",
        async (stage, reused) => {
          const f = await counterexample();
          f.keys[stage] = f.keys[reused];
          f.env[pin(stage)] = pem(f.keys[reused].publicKey);
          await f.refuses(stage);
        },
      );

      it.each(stages)(
        "refuses a %s with an unknown or unpinned key",
        async (stage) => {
          const f = await counterexample();
          const known = f.keys[stage];
          f.keys[stage] = pair();
          await f.refuses(stage);
          f.keys[stage] = known;
          delete f.env[pin(stage)];
          await f.refuses(stage);
        },
      );
    });

    describe("topology and measured outcome", () => {
      const mixed: Profile[] = [gateway, direct];
      it("leaves a direct SIP call unverified beside a consistent gateway call", async () => {
        await scenario({ profiles: mixed, profile: gateway }).accepts();
        const f = scenario({ profiles: mixed, profile: direct });
        await f.refuses("request");
        await f.refuses("request", { extra: ["--candidate", direct] });
      });

      it("refuses a transfer that the signed report measured as another outcome", async () => {
        await scenario({ outcome: "handoff_human" }).accepts();
        await scenario({ outcome: "booked" }).refuses("request");
      });
    });

    describe("untrusted input", () => {
      it("refuses a repeated stage or a replayed envelope", async () => {
        const f = await counterexample();
        const chain = stages.map(f.signed);
        await f.refuses("request", { items: [...chain, f.signed("bridge")] });
        await f.refuses("request", {
          items: [chain[0]!, chain[1]!, chain[1]!],
        });
      });

      it("refuses a signed payload moved to another stage", async () => {
        const f = await counterexample();
        f.env[pin("bridge")] = pem(f.keys.acknowledgement.publicKey);
        await f.refuses("bridge", {
          items: [
            f.signed("request"),
            { ...f.signed("acknowledgement"), stage: "bridge" },
            f.signed("agent_audio"),
          ],
        });
      });

      it.each([
        ["call_id", "{", '{"call_id":"call-1",'],
        ["escaped call_id", "{", '{"call\\u005fid":"call-1",'],
        ["nested bridgeId", '"proof":{', '"proof":{"bridgeId":"other",'],
      ])("refuses a duplicate signed %s", async (_, match, replacement) => {
        const f = await counterexample();
        const raw = JSON.stringify(f.events.bridge).replace(match, replacement);
        expect(JSON.parse(raw)).toEqual(f.events.bridge);
        const items = stages.map((stage) =>
          stage === "bridge" ? f.signedJson(stage, raw) : f.signed(stage),
        );
        await f.refuses("bridge", { items });
      });

      it("refuses duplicate or unknown bundle members", async () => {
        const f = await counterexample();
        const events = JSON.stringify(stages.map(f.signed));
        for (const extra of ['"events":[]', '"note":1'])
          await f.refuses("request", {
            items: `{"schema_version":1,${extra},"events":${events}}`,
          });
        await f.refuses("request", { items: "synthetic-not-json" });
      });

      it.each(stages)(
        "refuses call content or a missing field in the %s and keeps it private",
        async (stage) => {
          const f = await counterexample();
          Object.assign(f.events[stage], {
            transcript: "synthetic-transcript",
            phone: "synthetic-phone",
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
        await f.refuses("request", { extra: ["--mode", "live"] });
        await f.refuses("request", { extra: ["--candidate", "gemini_live"] });
        await f.refuses("request", { extra: ["--load-multiplier", "1"] });
        f.write("report", envelope(f.report, pair().privateKey));
        await f.refuses("request");
        f.write("report", envelope(f.report, f.signers.executor.privateKey));
        await f.accepts();
        f.write("carrier", { schema_version: 1, receipts: [] });
        await f.refuses("request");
      });

      it("cannot establish call identity without the source registry", async () => {
        const f = await counterexample();
        delete f.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY;
        await f.refuses("request");
      });
    });
  },
);
