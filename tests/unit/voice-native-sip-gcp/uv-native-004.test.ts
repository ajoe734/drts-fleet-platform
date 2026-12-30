import { execFileSync, spawnSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import {
  createHostedNativeVoiceTransportFactory,
  hostedNativeVoiceEndpoint,
  type HostedNativeVoiceTarget,
} from "../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket";
import {
  collectNativeVoiceComparison,
  NativeVoiceCollectorError,
  sha256Hex,
  validateHostedAdmissionPlanForCollector,
  type CollectorClock,
  type CollectorSessionContext,
  type ComparisonCandidateRunner,
  type ComparisonDrillAudio,
  type ComparisonHoldoutScenario,
  type HostedAdmissionPlanInput,
} from "../../../apps/voice-media-worker/src/providers/native-voice/comparison-collector";
import { getRealtimeVoiceTools } from "../../../apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const evaluator = "operations/verification/unattended-voice-eval.mjs";
const fixtureDir = "tests/fixtures/unattended-voice";
// The hosted policy's tool catalog pin (UV-NATIVE-004 R4) is verified
// against this exact value by a dedicated test below; compute it the same
// way the eval runner does, from the real adapter tool contract.
const toolCatalogSha256 = sha256Hex(JSON.stringify(getRealtimeVoiceTools()));

class OfflineHostedSocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  binaryType: "blob" | "arraybuffer" = "blob";
  readonly sent: Array<Uint8Array | string> = [];
  readonly closed: number[] = [];

  constructor(
    readonly endpoint: string,
    readonly options: { headers: { Authorization: string } },
  ) {
    super();
  }

  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  send(data: Uint8Array | string) {
    this.sent.push(data);
  }

  close(code = 1000) {
    this.closed.push(code);
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }

  receive(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

function hostedSocketFixture(
  target: HostedNativeVoiceTarget,
  initialGrant = true,
  windowMs = 30_000,
) {
  const created: OfflineHostedSocket[] = [];
  const socket = class extends OfflineHostedSocket {
    constructor(
      endpoint: string,
      options: { headers: { Authorization: string } },
    ) {
      super(endpoint, options);
      created.push(this);
    }
  };
  const revoke = new AbortController();
  const allowsTarget = vi.fn<(permit: HostedNativeVoiceTarget) => boolean>(
    () => initialGrant,
  );
  const factory = createHostedNativeVoiceTransportFactory(
    target,
    {
      expiresAt: Date.now() + windowMs,
      signal: revoke.signal,
      allowsTarget,
    },
    socket,
  );
  return {
    factory,
    created,
    allowsTarget,
    revoke,
    endpoint: hostedNativeVoiceEndpoint(target),
  };
}

const OPENAI_TARGET = {
  provider: "openai",
  modelId: "fixture-realtime",
} as const;
const VERTEX_TARGET = {
  provider: "gemini_vertex",
  project: "fixture-project",
  location: "us-central1",
  apiVersion: "v1beta1",
  modelId: "fixture-live",
} as const;
const OFFLINE_HEADERS = { Authorization: "Bearer synthetic-test-only" };

describe("UV-NATIVE-004 hosted WebSocket transport", () => {
  afterEach(() => vi.useRealTimers());

  it("requires a signed-run target decision for each new connection", () => {
    const { endpoint, factory, created, allowsTarget, revoke } =
      hostedSocketFixture(OPENAI_TARGET, false);
    expect(created).toHaveLength(0);
    expect(() => factory(endpoint, OFFLINE_HEADERS)).toThrow(
      "target is not authorized",
    );
    expect(allowsTarget).toHaveBeenCalledExactlyOnceWith(OPENAI_TARGET);
    expect(created).toHaveLength(0);
    allowsTarget.mockReturnValueOnce(true);
    const transport = factory(endpoint, OFFLINE_HEADERS);
    expect(created[0]).toMatchObject({
      endpoint,
      options: { headers: OFFLINE_HEADERS },
      binaryType: "arraybuffer",
    });
    transport.close();
    expect(() => factory(endpoint, OFFLINE_HEADERS)).toThrow(
      "target is not authorized",
    );
    revoke.abort();
    expect(created).toHaveLength(1);
    expect(allowsTarget).toHaveBeenCalledTimes(3);
  });

  it("redacts failures reported by the executor's authority check", () => {
    const { endpoint, factory, created, allowsTarget } =
      hostedSocketFixture(OPENAI_TARGET);
    allowsTarget.mockImplementationOnce(() => {
      throw new Error("synthetic unpublished authorization details");
    });
    expect(() => factory(endpoint, OFFLINE_HEADERS)).toThrow(
      /^Hosted voice target is not authorized\.$/,
    );
    expect(created).toHaveLength(0);
  });

  it("settles an OpenAI connection revoked while the socket is being created", async () => {
    const revoke = new AbortController();
    const socket = class extends OfflineHostedSocket {
      constructor(
        endpoint: string,
        options: { headers: { Authorization: string } },
      ) {
        super(endpoint, options);
        revoke.abort();
      }
    };
    const target = { provider: "openai", modelId: "gpt-realtime" } as const;
    const factory = createHostedNativeVoiceTransportFactory(
      target,
      {
        expiresAt: Date.now() + 30_000,
        signal: revoke.signal,
        allowsTarget: () => true,
      },
      socket,
    );
    const duplex = new OpenAiRealtimeDuplexSession(
      factory,
      hostedNativeVoiceEndpoint(target),
      "synthetic-test-only",
    );
    await expect(duplex.connect()).rejects.toThrow(
      "Native voice transport error.",
    );
    expect(duplex.isConnected()).toBe(false);
    duplex.terminate();
  });

  it("drives the real OpenAI duplex protocol through the approved fixture socket", async () => {
    const target = { provider: "openai", modelId: "gpt-realtime" } as const;
    const { endpoint, factory, created, revoke } = hostedSocketFixture(target);
    const duplex = new OpenAiRealtimeDuplexSession(
      factory,
      endpoint,
      "synthetic-test-only",
    );
    const events = vi.fn();
    duplex.onEvent(events);
    const connecting = duplex.connect();
    const socket = created[0]!;
    try {
      socket.open();
      await connecting;
      expect(JSON.parse(socket.sent[0] as string)).toMatchObject({
        type: "session.update",
        session: { type: "realtime" },
      });
      socket.receive(
        JSON.stringify({
          type: "session.created",
          event_id: "fixture-created",
          session: { id: "fixture", type: "realtime" },
        }),
      );
      expect(duplex.isConnected()).toBe(true);
      duplex.sendAudioFrame(Uint8Array.of(0x11, 0x22));
      expect(JSON.parse(socket.sent[1] as string)).toMatchObject({
        type: "input_audio_buffer.append",
        audio: "ESI=",
      });
      revoke.abort();
      expect(duplex.isConnected()).toBe(false);
      expect(events).toHaveBeenCalledWith({
        kind: "ended",
        reason: "transport_error",
      });
    } finally {
      duplex.terminate();
    }
  });

  it("rejects changed endpoints, malformed bearer credentials and revocation during approval", () => {
    const { endpoint, factory, created, allowsTarget, revoke } =
      hostedSocketFixture(OPENAI_TARGET);
    for (const url of [
      endpoint.replace("wss:", "ws:"),
      endpoint.replace("api.openai.com", "fixture.invalid"),
      endpoint + "&key=synthetic-test-only",
      endpoint.replace("fixture-realtime", "unsanctioned-model"),
    ])
      expect(() => factory(url, OFFLINE_HEADERS)).toThrow(
        "target is not authorized",
      );
    for (const headers of [
      { Authorization: "Bearer test\n" },
      { ...OFFLINE_HEADERS, Host: "fixture.invalid" },
      { Authorization: "Basic synthetic" },
    ])
      expect(() => factory(endpoint, headers)).toThrow(
        "bearer authorization header",
      );
    allowsTarget.mockImplementationOnce(() => {
      revoke.abort();
      return true;
    });
    expect(() => factory(endpoint, OFFLINE_HEADERS)).toThrow(
      "target is not authorized",
    );
    expect(created).toHaveLength(0);
    expect(() =>
      hostedNativeVoiceEndpoint({ ...OPENAI_TARGET, modelId: "unexpected\n" }),
    ).toThrow("Invalid hosted voice model");
  });

  it("delivers bounded UTF-8 in order and stops late audio when the run is revoked", () => {
    const { endpoint, factory, created, revoke } =
      hostedSocketFixture(OPENAI_TARGET);
    const transport = factory(endpoint, OFFLINE_HEADERS);
    const opened = vi.fn();
    const messages = vi.fn();
    const failed = vi.fn();
    const closed = vi.fn();
    transport.addEventListener("open", opened);
    transport.addEventListener("message", messages);
    transport.addEventListener("error", failed);
    transport.addEventListener("close", closed);
    const socket = created[0]!;
    expect(() => transport.send("{}")).toThrow("socket is not open");
    socket.open();
    expect(opened).toHaveBeenCalledOnce();
    transport.send('{"type":"session.update"}');
    socket.receive('{"type":"session.created"}');
    socket.receive(new TextEncoder().encode("完成").buffer);
    expect(messages.mock.calls).toEqual([
      [{ data: '{"type":"session.created"}' }],
      [{ data: "完成" }],
    ]);
    revoke.abort("synthetic-redacted-reason");
    socket.receive('{"type":"response.output_audio.delta"}');
    expect(messages).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenCalledExactlyOnceWith({});
    expect(closed).toHaveBeenCalledExactlyOnceWith({});
    expect(socket.closed).toEqual([1000]);
  });

  it.each([
    "handshake timeout",
    "validity end",
    "overflow",
    "invalid UTF-8",
    "oversized input",
  ] as const)(
    "closes the socket without returning provider error details on %s",
    async (scenario) => {
      vi.useFakeTimers();
      const { endpoint, factory, created } = hostedSocketFixture(
        OPENAI_TARGET,
        true,
        scenario === "validity end" ? 500 : 30_000,
      );
      const transport = factory(endpoint, OFFLINE_HEADERS);
      const failed = vi.fn();
      const messages = vi.fn();
      transport.addEventListener("error", failed);
      transport.addEventListener("message", messages);
      const socket = created[0]!;
      if (scenario === "handshake timeout") {
        await vi.advanceTimersByTimeAsync(10_000);
      } else {
        socket.open();
        if (scenario === "validity end") {
          await vi.advanceTimersByTimeAsync(500);
        } else if (scenario === "overflow") {
          socket.bufferedAmount = 256 * 1024;
          expect(() => transport.send("{}")).toThrow("outbound frame rejected");
        } else {
          socket.receive(
            scenario === "invalid UTF-8"
              ? Uint8Array.of(0xc0, 0xaf).buffer
              : new ArrayBuffer(1024 * 1024 + 1),
          );
        }
      }
      expect(failed).toHaveBeenCalledExactlyOnceWith({});
      expect(messages).not.toHaveBeenCalled();
      expect(socket.closed).toEqual([1000]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([true, false])(
    "bounds the Gemini setup to the approved Vertex model (%s)",
    async (matchingModel) => {
      const { endpoint, factory, created } = hostedSocketFixture(VERTEX_TARGET);
      expect(endpoint).toBe(
        "wss://us-central1-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent",
      );
      const model =
        "projects/fixture-project/locations/us-central1/publishers/google/models/fixture-live";
      const duplex = new GeminiLiveDuplexSession(factory, {
        url: endpoint,
        headers: OFFLINE_HEADERS,
        model: matchingModel
          ? model
          : model.replace("fixture-project", "different-project"),
        voice: "Aoede",
      });
      const connecting = duplex.connect();
      const rejected = matchingModel
        ? undefined
        : expect(connecting).rejects.toThrow(/transport|setup/i);
      const socket = created[0]!;
      try {
        socket.open();
        if (!matchingModel) {
          await rejected;
          expect(socket.sent).toEqual([]);
          expect(socket.closed).toEqual([1000]);
          return;
        }
        expect(JSON.parse(socket.sent[0] as string)).toMatchObject({
          setup: {
            model,
            tools: [
              {
                functionDeclarations: expect.arrayContaining([
                  expect.objectContaining({
                    name: "resolve_location",
                    parametersJsonSchema: expect.objectContaining({
                      type: "object",
                    }),
                  }),
                ]),
              },
            ],
          },
        });
        socket.receive(new TextEncoder().encode('{"setupComplete":{}}').buffer);
        await connecting;
        expect(duplex.isConnected()).toBe(true);
        expect(duplex.supportsInputTranscript).toBe(false);
      } finally {
        duplex.terminate();
      }
    },
  );
});

function run(root: string, ...args: string[]) {
  return runWithEnv(root, {}, ...args);
}

function runWithEnv(root: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  const result = spawnSync(process.execPath, [join(root, evaluator), ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.error) throw result.error;
  return result;
}

describe("UV-NATIVE-004 evaluation evidence", () => {
  let scratch: string;
  let artifact: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "uv-native-004-"));
    artifact = join(scratch, "result.json");
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("reports the same modeled holdout for all profiles with the scenario source", () => {
    const result = run(repo, "--dataset", "holdout", "--output", artifact);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Outcomes come from scenario expectations");
    expect(result.stdout).not.toContain("FIXTURE_ADAPTER_VERIFIED");
    const report = JSON.parse(readFileSync(artifact, "utf8"));
    expect(report).toMatchObject({
      mode: "fixture",
      metrics_source: "scenario_expectations",
      total_scenarios_evaluated: 30,
    });
    expect(Object.keys(report.candidates).sort()).toEqual([
      "gemini_live",
      "openai_realtime",
      "twm_llm_twm",
    ]);
    for (const candidate of Object.values(report.candidates)) {
      expect(candidate).toMatchObject({
        load_results: { "1x": { total_calls: 30 } },
      });
    }
  });

  it.each([
    { args: ["--mode"], message: "Missing value for --mode" },
    { args: ["--mode", "--help"], message: "Missing value for --mode" },
    { args: ["--dataset", "typo"], message: "Unknown dataset" },
    {
      args: ["--load-multipliers", "1,1.5x"],
      message: "positive finite numbers",
    },
    { args: ["--candidate", "constructor"], message: "Unknown candidate" },
    {
      args: ["--mode", "live"],
      message: "Missing or invalid --authorization-ref",
    },
  ])("rejects $args before writing an artifact", ({ args, message }) => {
    const result = run(repo, "--output", artifact, ...args);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(existsSync(artifact)).toBe(false);
  });

  it("rejects an empty selected holdout before reporting modeled metrics", () => {
    mkdirSync(join(scratch, "operations/verification"), { recursive: true });
    mkdirSync(join(scratch, fixtureDir), { recursive: true });
    copyFileSync(join(repo, evaluator), join(scratch, evaluator));
    for (const name of ["models-profiles.json", "rate-cards.json"]) {
      copyFileSync(
        join(repo, fixtureDir, name),
        join(scratch, fixtureDir, name),
      );
    }
    writeFileSync(
      join(scratch, fixtureDir, "holdout.json"),
      '{"scenarios":[]}',
    );

    const result = run(scratch, "--dataset", "holdout", "--output", artifact);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Dataset contains no scenarios: holdout.json",
    );
    expect(existsSync(artifact)).toBe(false);
  });
});

describe("UV-NATIVE-004 signed hosted PSTN evidence", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "uv-voice-hosted-"));
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function digest(bytes: Uint8Array) {
    return createHash("sha256").update(bytes).digest("hex");
  }

  function storeSigned(file: string, data: object, key: KeyObject) {
    const bytes = Buffer.from(JSON.stringify(data));
    writeFileSync(
      file,
      JSON.stringify({
        payload: bytes.toString("base64url"),
        signature: sign(null, bytes, key).toString("base64url"),
      }),
    );
    return digest(bytes);
  }

  function signLedgerEntry(data: object, key: KeyObject) {
    const bytes = Buffer.from(JSON.stringify(data));
    return {
      payload: bytes.toString("base64url"),
      signature: sign(null, bytes, key).toString("base64url"),
    };
  }

  // A fresh, independently committed git checkout bound to its own SHA --
  // the same pattern the admission test used -- so `assertHostedExecution`
  // (now required before scoring too, UV-NATIVE-004 R4) can be satisfied by
  // every fixture built from this helper, not just the admission-only path.
  function createIsolatedHostedCheckout() {
    const checkout = join(scratch, "checkout");
    mkdirSync(join(checkout, "operations/verification"), { recursive: true });
    mkdirSync(join(checkout, fixtureDir), { recursive: true });
    copyFileSync(join(repo, evaluator), join(checkout, evaluator));
    for (const file of ["holdout.json", "models-profiles.json"]) {
      copyFileSync(
        join(repo, fixtureDir, file),
        join(checkout, fixtureDir, file),
      );
    }
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: checkout,
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "hosted fixture",
    );
    const candidateSha = git("rev-parse", "HEAD");
    return { checkout, candidateSha };
  }

  it("pins the hosted policy tool catalog in models-profiles.json to the real 19-tool contract", () => {
    const models = JSON.parse(
      readFileSync(join(repo, fixtureDir, "models-profiles.json"), "utf8"),
    ) as {
      tools_catalog: { tools: unknown[] };
    };
    expect(models.tools_catalog.tools).toEqual(getRealtimeVoiceTools());
  });

  function fixtures() {
    const { checkout, candidateSha } = createIsolatedHostedCheckout();
    const authority = generateKeyPairSync("ed25519");
    const hosted = generateKeyPairSync("ed25519");
    // Distinct trusted signers for the provider/carrier billing ledgers
    // themselves -- neither the approval authority nor the hosted executor
    // may single-handedly attest billing (source-ledger binding).
    const providerLedger = generateKeyPairSync("ed25519");
    const carrierLedger = generateKeyPairSync("ed25519");
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const key = (pair: typeof authority) =>
      pair.publicKey.export({ type: "spki", format: "pem" }).toString();
    const holdout = readFileSync(join(checkout, fixtureDir, "holdout.json"));
    const models = readFileSync(
      join(checkout, fixtureDir, "models-profiles.json"),
    );
    const { scenarios } = JSON.parse(holdout.toString()) as {
      scenarios: { id: string; ground_truth: { expected_outcome: string } }[];
    };
    const profiles: Array<{
      id: string;
      topology: string;
      runtime_profile_sha256: string;
      tool_catalog_sha256?: string;
    }> = [
      {
        id: "openai_realtime",
        topology: "gateway_sip",
        runtime_profile_sha256: "b".repeat(64),
        tool_catalog_sha256: toolCatalogSha256,
      },
      {
        id: "gemini_live",
        topology: "gateway_sip",
        runtime_profile_sha256: "c".repeat(64),
        tool_catalog_sha256: toolCatalogSha256,
      },
      {
        id: "openai_provider_direct_sip",
        topology: "provider_direct_sip",
        runtime_profile_sha256: "d".repeat(64),
      },
    ];
    const scenarioAudio = Object.fromEntries(
      scenarios.map(({ id }) => [
        id,
        digest(Buffer.from(`synthetic source audio ${id}`)),
      ]),
    );
    const approval = {
      schema_version: 2,
      evidence_class: "hosted_pstn_authorization",
      authorization_ref: "AUTH-UV-LIVE-ISOLATED-FIXTURE",
      candidate_sha: candidateSha,
      environment: "isolated-pstn",
      run: {
        repository: "ajoe734/drts-fleet-platform",
        workflow_sha: "e".repeat(40),
        run_id: "14920",
        run_attempt: 2,
      },
      approved_at: at(-60_000),
      expires_at: at(60_000),
      carrier_approval_digest: "1".repeat(64),
      provider_approval_digest: "2".repeat(64),
      billing_approval_digest: "3".repeat(64),
      privacy_approval_digest: "4".repeat(64),
      currency: "TWD",
      holdout_sha256: digest(holdout),
      policy_sha256: digest(models),
      load_multiplier: 1.5,
      scenario_audio_sha256: scenarioAudio,
      profiles,
    };
    const authorizationPath = join(scratch, "approval.json");
    const evidencePath = join(scratch, "signed-results.json");
    const resultPath = join(scratch, "compared.json");
    const approvalDigest = storeSigned(
      authorizationPath,
      approval,
      authority.privateKey,
    );
    const report = {
      schema_version: 2,
      evidence_class: "live_pstn",
      candidate_sha: candidateSha,
      authorization_sha256: approvalDigest,
      environment: approval.environment,
      run: { ...approval.run },
      started_at: at(-30_000),
      finished_at: at(-5_000),
      holdout_sha256: approval.holdout_sha256,
      policy_sha256: approval.policy_sha256,
      load_multiplier: approval.load_multiplier,
      profiles: profiles.map((profile, index) => {
        const cases = scenarios.map((scenario) => ({
          scenario_id: scenario.id,
          input_audio_sha256: scenarioAudio[scenario.id],
          outcome: scenario.ground_truth.expected_outcome,
          first_audio_ms: 200 + index,
          barge_in_ms: null,
          reconnect_ms: null,
          checked_fields: 2,
          correct_fields: 2,
        }));
        const drills = {
          barge_in: { succeeded: true, elapsed_ms: 240 + index },
          reconnect: { succeeded: true, elapsed_ms: 900 + index },
          handoff: {
            succeeded: index !== 2,
            elapsed_ms: index === 2 ? null : 550,
          },
        };
        // Source-ledger binding (UV-NATIVE-004 R3, extended R4): each
        // attestation ties itself to this exact run/candidate/authorization,
        // this exact profile and its approved tool catalog, and a
        // deterministic digest of this exact ordered case/drill measurement
        // -- never reusable against a different comparison, candidate, or
        // tampered case set.
        const measurementSha256 = digest(
          Buffer.from(
            JSON.stringify({
              tool_catalog_sha256: profile.tool_catalog_sha256,
              cases,
              drills,
            }),
          ),
        );
        const ledgerBinding = {
          run: approval.run,
          candidate_sha: candidateSha,
          authorization_sha256: approvalDigest,
          candidate_id: profile.id,
          runtime_profile_sha256: profile.runtime_profile_sha256,
          measurement_sha256: measurementSha256,
        };
        return {
          candidate_id: profile.id,
          runtime_profile_sha256: profile.runtime_profile_sha256,
          ...(profile.tool_catalog_sha256
            ? { tool_catalog_sha256: profile.tool_catalog_sha256 }
            : {}),
          cases,
          drills,
          billing: {
            currency: approval.currency,
            provider: signLedgerEntry(
              {
                source: "provider_usage_ledger",
                evidence_sha256: "5".repeat(64),
                amount_micros: 10_000,
                ...ledgerBinding,
              },
              providerLedger.privateKey,
            ),
            carrier: signLedgerEntry(
              {
                source: "carrier_usage_ledger",
                evidence_sha256: "6".repeat(64),
                amount_micros: 50_000,
                ...ledgerBinding,
              },
              carrierLedger.privateKey,
            ),
          },
        };
      }),
    };
    const env = {
      UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY: key(authority),
      UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY: key(hosted),
      UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY: key(providerLedger),
      UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY: key(carrierLedger),
      UNATTENDED_VOICE_LIVE_AUTH_KEY: "",
      UNATTENDED_VOICE_LIVE_TRUNK_ENDPOINT: "",
      // Hosted execution binding (UV-NATIVE-004 R4): both admission and
      // scoring now require proof this process is running inside the
      // approved isolated GitHub-hosted job on the exact approved candidate
      // checkout -- not merely a self-consistent set of signatures.
      GITHUB_ACTIONS: "true",
      RUNNER_ENVIRONMENT: "github-hosted",
      UNATTENDED_VOICE_RUN_ENVIRONMENT: "isolated-pstn",
      GITHUB_SHA: candidateSha,
      GITHUB_REPOSITORY: approval.run.repository,
      GITHUB_WORKFLOW_SHA: approval.run.workflow_sha,
      GITHUB_RUN_ID: approval.run.run_id,
      GITHUB_RUN_ATTEMPT: approval.run.run_attempt.toString(),
    };
    const args = [
      "--mode",
      "live",
      "--dataset",
      "holdout",
      "--load-multiplier",
      "1.5",
      "--authorization-ref",
      approval.authorization_ref,
      "--expected-sha",
      candidateSha,
      "--hosted-authorization",
      authorizationPath,
      "--output",
      resultPath,
    ];
    return {
      authority,
      hosted,
      providerLedger,
      carrierLedger,
      checkout,
      candidateSha,
      approval,
      report,
      env,
      args,
      authorizationPath,
      evidencePath,
      resultPath,
    };
  }

  it("rejects signed legacy results that only identify the holdout by scenario ID", () => {
    const f = fixtures();
    f.approval.schema_version = 1;
    Reflect.deleteProperty(f.approval, "scenario_audio_sha256");
    f.report.schema_version = 1;
    for (const profile of f.report.profiles) {
      for (const measured of profile.cases)
        Reflect.deleteProperty(measured, "input_audio_sha256");
    }
    f.report.authorization_sha256 = storeSigned(
      f.authorizationPath,
      f.approval,
      f.authority.privateKey,
    );
    storeSigned(f.evidencePath, f.report, f.hosted.privateKey);
    const result = runWithEnv(
      f.checkout,
      f.env,
      ...f.args,
      "--hosted-evidence",
      f.evidencePath,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("[FAIL_CLOSED]");
    expect(existsSync(f.resultPath)).toBe(false);
  });

  it("rejects a fully self-signed synthetic measurement that never ran inside the approved hosted job", () => {
    // UV-NATIVE-004 R4 regression: previously the scoring path never called
    // `assertHostedExecution`, so a report signed entirely offline -- with
    // no real GitHub-hosted job, no matching checkout, nothing but
    // internally-consistent signatures the test itself controls both ends
    // of -- was verified and scored as `mode: "live"` with a real
    // `actual_cost`. This fixture is otherwise identical to the
    // "verifies signed hosted envelopes..." case below; only the hosted
    // execution environment binding is withheld.
    const f = fixtures();
    storeSigned(f.evidencePath, f.report, f.hosted.privateKey);
    const offlineEnv = { ...f.env };
    for (const key of [
      "GITHUB_ACTIONS",
      "RUNNER_ENVIRONMENT",
      "UNATTENDED_VOICE_RUN_ENVIRONMENT",
      "GITHUB_SHA",
      "GITHUB_REPOSITORY",
      "GITHUB_WORKFLOW_SHA",
      "GITHUB_RUN_ID",
      "GITHUB_RUN_ATTEMPT",
    ]) {
      delete (offlineEnv as Record<string, string | undefined>)[key];
    }
    const result = runWithEnv(
      f.checkout,
      offlineEnv,
      ...f.args,
      "--hosted-evidence",
      f.evidencePath,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("[FAIL_CLOSED]");
    expect(existsSync(f.resultPath)).toBe(false);
  });

  it("verifies signed hosted envelopes but withholds a live score because it cannot independently confirm the source records", () => {
    // UV-NATIVE-004 R4 (Supervisor provenance decision 2026-12-04T22:35Z):
    // this CLI, run offline/CI-adjacent, can confirm every signature and
    // cross-field binding on the evidence, but has no independent channel
    // to real carrier/provider source records -- only the hosted
    // executor's own signed self-report, which a fully offline synthetic
    // fixture (as below) is structurally indistinguishable from. So it
    // never emits mode: "live" / actual_cost / per-case metrics from this
    // path, only which approved profiles passed full verification.
    const f = fixtures();
    storeSigned(f.evidencePath, f.report, f.hosted.privateKey);
    const result = runWithEnv(
      f.checkout,
      f.env,
      ...f.args,
      "--hosted-evidence",
      f.evidencePath,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Scoring awaits independently verified provider and carrier source records",
    );
    const output = readFileSync(f.resultPath, "utf8");
    const compared = JSON.parse(output);
    expect(compared).toMatchObject({
      schema_version: 2,
      mode: "evidence_verification",
      evidence_class: "verified_hosted_envelope",
      scoring_status: "pending_source_verification",
      candidate_sha: f.approval.candidate_sha,
      input_manifest_sha256: digest(
        Buffer.from(JSON.stringify(f.approval.scenario_audio_sha256)),
      ),
      verified_profile_ids: [
        "openai_realtime",
        "gemini_live",
        "openai_provider_direct_sip",
      ],
    });
    expect(compared).not.toHaveProperty("candidates");
    expect(compared).not.toHaveProperty("metrics_source");
    expect(output).not.toContain("actual_cost");
    expect(output).not.toContain("live_pstn");
    expect(output).not.toContain("UV-HOLD-001");
    expect(compared).not.toHaveProperty("scenario_audio_sha256");
    expect(output).not.toContain("0988000201");
    const overwrite = runWithEnv(
      f.checkout,
      f.env,
      ...f.args,
      "--hosted-evidence",
      f.evidencePath,
    );
    expect(overwrite.status).not.toBe(0);
    expect(readFileSync(f.resultPath, "utf8")).toBe(output);
  });

  it.each([
    "different SHA",
    "different run",
    "different load",
    "expired window",
    "fixture class",
    "missing holdout",
    "modeled billing",
    "transcript",
    "missing drill",
    "wrong signer",
    "same signer",
    "tampered approval",
    "different audio for one profile",
    "the same unapproved audio for all profiles",
    "missing case audio",
    "missing approved audio",
    "unexpected approved scenario",
    "malformed approved audio",
    "unsigned provider ledger",
    "provider and carrier ledger share a signer",
    "provider ledger signed by the hosted executor",
    "missing ledger public keys",
    "provider ledger attestation for a different profile",
    "provider ledger attestation for a different run",
    "provider ledger attestation with a stale measurement digest",
    "measurement pins a different tool catalog",
    "approval pins a different tool catalog",
  ])("rejects %s without writing a live score", (problem) => {
    const f = fixtures();
    let signer = f.hosted.privateKey;
    const ledgerBinding = (profileIndex = 0) => ({
      run: f.approval.run,
      candidate_sha: f.report.candidate_sha,
      authorization_sha256: f.report.authorization_sha256,
      candidate_id: f.report.profiles[profileIndex]!.candidate_id,
      runtime_profile_sha256:
        f.report.profiles[profileIndex]!.runtime_profile_sha256,
      measurement_sha256: digest(
        Buffer.from(
          JSON.stringify({
            tool_catalog_sha256:
              f.report.profiles[profileIndex]!.tool_catalog_sha256,
            cases: f.report.profiles[profileIndex]!.cases,
            drills: f.report.profiles[profileIndex]!.drills,
          }),
        ),
      ),
    });
    switch (problem) {
      case "different SHA":
        f.report.candidate_sha = "f".repeat(40);
        break;
      case "different run":
        f.report.run.run_attempt++;
        break;
      case "different load":
        f.report.load_multiplier = 1;
        break;
      case "expired window":
        f.report.started_at = "2020-01-01T00:00:00.000Z";
        break;
      case "fixture class":
        f.report.evidence_class = "fixture";
        break;
      case "missing holdout":
        f.report.profiles[0]!.cases.pop();
        break;
      case "different audio for one profile":
        f.report.profiles[1]!.cases[0]!.input_audio_sha256 =
          f.report.profiles[1]!.cases[1]!.input_audio_sha256;
        break;
      case "the same unapproved audio for all profiles":
        for (const profile of f.report.profiles)
          profile.cases[0]!.input_audio_sha256 = "7".repeat(64);
        break;
      case "missing case audio":
        Reflect.deleteProperty(
          f.report.profiles[0]!.cases[0]!,
          "input_audio_sha256",
        );
        break;
      case "missing approved audio":
        delete f.approval.scenario_audio_sha256["UV-HOLD-001"];
        f.report.authorization_sha256 = storeSigned(
          f.authorizationPath,
          f.approval,
          f.authority.privateKey,
        );
        break;
      case "unexpected approved scenario":
        f.approval.scenario_audio_sha256["UV-HOLD-999"] = "7".repeat(64);
        f.report.authorization_sha256 = storeSigned(
          f.authorizationPath,
          f.approval,
          f.authority.privateKey,
        );
        break;
      case "malformed approved audio":
        f.approval.scenario_audio_sha256["UV-HOLD-001"] = "invalid";
        f.report.authorization_sha256 = storeSigned(
          f.authorizationPath,
          f.approval,
          f.authority.privateKey,
        );
        break;
      case "modeled billing":
        f.report.profiles[0]!.billing.provider = signLedgerEntry(
          {
            source: "model_rate_card",
            evidence_sha256: "5".repeat(64),
            amount_micros: 10_000,
            ...ledgerBinding(),
          },
          f.providerLedger.privateKey,
        );
        break;
      case "unsigned provider ledger":
        f.report.profiles[0]!.billing.provider = {
          source: "provider_usage_ledger",
          evidence_sha256: "5".repeat(64),
          amount_micros: 10_000,
          ...ledgerBinding(),
        } as unknown as ReturnType<typeof signLedgerEntry>;
        break;
      case "provider and carrier ledger share a signer":
        f.report.profiles[0]!.billing.carrier = signLedgerEntry(
          {
            source: "carrier_usage_ledger",
            evidence_sha256: "6".repeat(64),
            amount_micros: 50_000,
            ...ledgerBinding(),
          },
          f.providerLedger.privateKey,
        );
        break;
      case "provider ledger signed by the hosted executor":
        f.report.profiles[0]!.billing.provider = signLedgerEntry(
          {
            source: "provider_usage_ledger",
            evidence_sha256: "5".repeat(64),
            amount_micros: 10_000,
            ...ledgerBinding(),
          },
          f.hosted.privateKey,
        );
        break;
      case "missing ledger public keys":
        f.env.UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY = "";
        f.env.UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY = "";
        break;
      case "provider ledger attestation for a different profile":
        f.report.profiles[0]!.billing.provider = signLedgerEntry(
          {
            source: "provider_usage_ledger",
            evidence_sha256: "5".repeat(64),
            amount_micros: 10_000,
            ...ledgerBinding(1),
          },
          f.providerLedger.privateKey,
        );
        break;
      case "provider ledger attestation for a different run":
        f.report.profiles[0]!.billing.provider = signLedgerEntry(
          {
            source: "provider_usage_ledger",
            evidence_sha256: "5".repeat(64),
            amount_micros: 10_000,
            ...ledgerBinding(),
            run: {
              ...f.approval.run,
              run_attempt: f.approval.run.run_attempt + 1,
            },
          },
          f.providerLedger.privateKey,
        );
        break;
      case "provider ledger attestation with a stale measurement digest":
        // Signed before this profile's cases/drills were tampered with --
        // reusing (replaying) an attestation against changed measurement
        // content must be rejected even though every other bound field
        // still matches.
        f.report.profiles[0]!.billing.provider = signLedgerEntry(
          {
            source: "provider_usage_ledger",
            evidence_sha256: "5".repeat(64),
            amount_micros: 10_000,
            ...ledgerBinding(),
          },
          f.providerLedger.privateKey,
        );
        f.report.profiles[0]!.cases[0]!.correct_fields = 0;
        break;
      case "transcript":
        Object.assign(f.report.profiles[0]!.cases[0]!, {
          caller_phone: "0999888777",
        });
        break;
      case "missing drill":
        Reflect.deleteProperty(f.report.profiles[0]!.drills, "handoff");
        break;
      case "wrong signer":
        signer = generateKeyPairSync("ed25519").privateKey;
        break;
      case "same signer":
        signer = f.authority.privateKey;
        f.env.UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY =
          f.env.UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY;
        break;
      case "tampered approval": {
        const file = join(scratch, "approval.json");
        const saved = JSON.parse(readFileSync(file, "utf8"));
        saved.payload = Buffer.from(
          JSON.stringify({ ...f.approval, environment: "production" }),
        ).toString("base64url");
        writeFileSync(file, JSON.stringify(saved));
        break;
      }
      case "measurement pins a different tool catalog":
        // openai_realtime's report entry (index 0) claims an unrelated
        // tool catalog instead of the one its own approval authorized.
        f.report.profiles[0]!.tool_catalog_sha256 = "f".repeat(64);
        break;
      case "approval pins a different tool catalog":
        f.approval.profiles[0]!.tool_catalog_sha256 = "f".repeat(64);
        f.report.authorization_sha256 = storeSigned(
          f.authorizationPath,
          f.approval,
          f.authority.privateKey,
        );
        break;
    }
    storeSigned(f.evidencePath, f.report, signer);
    const result = runWithEnv(
      f.checkout,
      f.env,
      ...f.args,
      "--hosted-evidence",
      f.evidencePath,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("[FAIL_CLOSED]");
    expect(result.stderr).not.toContain("0999888777");
    expect(existsSync(f.resultPath)).toBe(false);
  });

  it("admits only the signed hosted run on its clean candidate and emits a plan without metrics", () => {
    const f = fixtures();
    const rejected = runWithEnv(
      f.checkout,
      { ...f.env, RUNNER_ENVIRONMENT: "self-hosted" },
      ...f.args,
    );
    expect(rejected.status).not.toBe(0);
    expect(existsSync(f.resultPath)).toBe(false);
    const admitted = runWithEnv(f.checkout, f.env, ...f.args);
    expect(admitted.status, admitted.stderr).toBe(0);
    const plan = JSON.parse(readFileSync(f.resultPath, "utf8"));
    expect(plan).toMatchObject({
      schema_version: 2,
      evidence_class: "hosted_pstn_admission",
      scenario_ids: expect.arrayContaining(["UV-HOLD-001"]),
      scenario_audio_sha256: f.approval.scenario_audio_sha256,
      input_manifest_sha256: digest(
        Buffer.from(JSON.stringify(f.approval.scenario_audio_sha256)),
      ),
      required_drills: ["barge_in", "reconnect", "handoff"],
    });
    expect(plan).not.toHaveProperty("candidates");
    expect(statSync(f.resultPath).mode & 0o077).toBe(0);
    expect(admitted.stdout).toContain("No measurement or provider traffic");
    writeFileSync(
      join(f.checkout, evaluator),
      readFileSync(join(f.checkout, evaluator), "utf8") + "\n",
    );
    const dirty = runWithEnv(f.checkout, f.env, ...f.args);
    expect(dirty.status).not.toBe(0);
    expect(dirty.stderr).toContain("clean tracked checkout");
  });
});

type LiveMessageHandler = Parameters<
  NativeVoiceTransportLike["addEventListener"]
>[1];

class FixtureGeminiSocket implements NativeVoiceTransportLike {
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  private readonly listeners = new Map<string, LiveMessageHandler>();

  addEventListener(type: string, listener: LiveMessageHandler): void {
    this.listeners.set(type, listener);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(JSON.parse(data.toString()));
  }

  close(): void {
    this.closed = true;
    this.listeners.get("close")?.({});
  }

  open(): void {
    this.listeners.get("open")?.({});
  }

  message(data: object): void {
    this.listeners.get("message")?.({
      data: Buffer.from(JSON.stringify(data)),
    });
  }
}

function createGeminiSession() {
  const sockets: FixtureGeminiSocket[] = [];
  const session = new GeminiLiveDuplexSession(
    () => {
      const socket = new FixtureGeminiSocket();
      sockets.push(socket);
      return socket;
    },
    {
      url: "wss://gemini.fixture.invalid",
      headers: {},
      model: "models/fixture-gemini-live",
      voice: "Aoede",
    },
  );
  const events: NativeVoiceDuplexEvent[] = [];
  session.onEvent((event) => events.push(event));
  return { session, sockets, events };
}

function audioPart(samples: number[]) {
  const bytes = Buffer.alloc(samples.length * 2);
  for (const [index, sample] of samples.entries()) {
    bytes.writeInt16LE(sample, index * 2);
  }
  return {
    inlineData: {
      mimeType: "audio/pcm;rate=24000",
      data: bytes.toString("base64"),
    },
  };
}

function geminiAudio(socket: FixtureGeminiSocket, samples: number[]) {
  socket.message({
    serverContent: { modelTurn: { parts: [audioPart(samples)] } },
  });
}

const CALLER_SPEECH_ULAW = pcm16ToMuLaw(
  Int16Array.from({ length: 160 }, (_, i) => (i % 2 === 0 ? 4_000 : -4_000)),
);

function unlockImmediateBooking(
  session: ReturnType<typeof createGeminiSession>["session"],
  socket: FixtureGeminiSocket,
  events: NativeVoiceDuplexEvent[],
  args: object,
  prefix: string,
) {
  const beforeProposals = events.filter(
    (event) => event.kind === "tool_proposal",
  ).length;
  const beforeErrors = events.filter((event) => event.kind === "error").length;
  socket.message({
    toolCall: {
      functionCalls: [{ id: `${prefix}-ask`, name: "prepare_booking", args }],
    },
  });
  expect(events.filter((event) => event.kind === "tool_proposal")).toHaveLength(
    beforeProposals,
  );
  expect(events.filter((event) => event.kind === "error")).toHaveLength(
    beforeErrors,
  );
  expect(socket.sent.at(-1)).toMatchObject({
    toolResponse: {
      functionResponses: [
        {
          id: `${prefix}-ask`,
          name: "prepare_booking",
          response: {
            tool: "prepare_booking",
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch" },
          },
        },
      ],
    },
  });

  geminiAudio(socket, [150, 150, 150]);
  socket.message({
    toolCall: {
      functionCalls: [
        { id: `${prefix}-no-caller`, name: "prepare_booking", args },
      ],
    },
  });
  expect(events.filter((event) => event.kind === "tool_proposal")).toHaveLength(
    beforeProposals,
  );
  expect(socket.sent.at(-1)).toMatchObject({
    toolResponse: {
      functionResponses: [
        {
          id: `${prefix}-no-caller`,
          name: "prepare_booking",
          response: {
            tool: "prepare_booking",
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch" },
          },
        },
      ],
    },
  });

  geminiAudio(socket, [150, 150, 150]);
  session.sendAudioFrame(CALLER_SPEECH_ULAW);
}

describe("UV-NATIVE-004 Gemini Live BidiGenerateContent replay", () => {
  it("waits for provider setup, bridges both sample rates, and tracks the exact turn", async () => {
    const { session, sockets, events } = createGeminiSession();
    try {
      const ready = session.connect();
      const socket = sockets[0]!;
      socket.open();
      expect(socket.sent[0]).toMatchObject({
        setup: {
          model: "models/fixture-gemini-live",
          generationConfig: { responseModalities: ["AUDIO"] },
          tools: [
            {
              functionDeclarations: expect.arrayContaining([
                expect.objectContaining({ name: "present_confirmation" }),
              ]),
            },
          ],
        },
      });
      expect(session.isConnected()).toBe(false);
      expect(() => session.sendAudioFrame(Uint8Array.of(0))).toThrow(
        "setup is not complete",
      );
      socket.message({ setupComplete: {} });
      await ready;
      expect(session.isConnected()).toBe(true);

      session.sendAudioFrame(Uint8Array.of(0xff, 0xff));
      expect(socket.sent[1]).toEqual({
        realtimeInput: {
          audio: { mimeType: "audio/pcm;rate=16000", data: "AAAAAAAAAAA=" },
        },
      });
      session.commitInput();
      expect(socket.sent[2]).toEqual({
        realtimeInput: { audioStreamEnd: true },
      });

      geminiAudio(socket, [0, 0]);
      expect(
        events.filter((event) => event.kind === "audio_output"),
      ).toHaveLength(0);
      geminiAudio(socket, [0, 600, 600, 600]);
      socket.message({
        usageMetadata: {
          totalTokenCount: 7,
          promptTokenCount: 4,
          candidatesTokenCount: 3,
        },
        serverContent: { generationComplete: true, turnComplete: true },
      });
      const pcmOutput = events.find((event) => event.kind === "audio_output");
      expect(pcmOutput).toMatchObject({
        kind: "audio_output",
        sequence: 1,
        audio: pcm16ToMuLaw(Int16Array.of(0, 600)),
      });
      expect(events.filter((event) => event.kind === "usage")).toEqual([
        expect.objectContaining({
          responseId: pcmOutput?.responseId,
          totalTokens: 7,
        }),
      ]);
      expect(events.at(-1)).toEqual({
        kind: "response_terminal",
        responseId: pcmOutput?.responseId,
        status: "completed",
      });
    } finally {
      session.terminate();
    }
  });

  it("passes typed tool proposals, rejects canceled IDs, and returns only matching responses", async () => {
    const { session, sockets, events } = createGeminiSession();
    try {
      const ready = session.connect();
      const socket = sockets[0]!;
      socket.open();
      socket.message({ setupComplete: {} });
      await ready;

      const onDemandArgs = {
        pickup_location_ref: "loc-1",
        dropoff_location_ref: "loc-2",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      };
      unlockImmediateBooking(
        session,
        socket,
        events,
        onDemandArgs,
        "eligibility",
      );

      const call = {
        id: "readback-1",
        name: "present_confirmation",
        args: { proposal_ref: "prop-1" },
      };
      socket.message({
        toolCall: {
          functionCalls: [
            call,
            call,
            { id: "direct-order", name: "create_booking_receipt", args: {} },
            {
              id: "eligibility-1",
              name: "prepare_booking",
              args: onDemandArgs,
            },
          ],
        },
      });
      expect(
        events
          .filter((event) => event.kind === "tool_proposal")
          .map((event) => event.callId),
      ).toEqual(["1:readback-1", "1:eligibility-1"]);
      expect(events.filter((event) => event.kind === "error")).toHaveLength(1);
      socket.message({ toolCallCancellation: { ids: ["readback-1"] } });
      expect(() =>
        session.sendToolResponse("1:readback-1", { accepted: true }),
      ).toThrow("no longer active");
      expect(() =>
        session.sendToolResponse("1:direct-order", { accepted: true }),
      ).toThrow("no longer active");
      session.sendToolResponse("1:eligibility-1", { eligible: false });
      expect(socket.sent.at(-1)).toEqual({
        toolResponse: {
          functionResponses: [
            {
              id: "eligibility-1",
              name: "prepare_booking",
              response: { eligible: false },
            },
          ],
        },
      });
      expect(() =>
        session.sendToolResponse("1:eligibility-1", { eligible: true }),
      ).toThrow("no longer active");
    } finally {
      session.terminate();
    }
  });

  it("fences cancellation and reconnect, rejecting stale responses and buffered audio", async () => {
    const { session, sockets, events } = createGeminiSession();
    try {
      const ready = session.connect();
      const socket = sockets[0]!;
      socket.open();
      socket.message({ setupComplete: {} });
      await ready;
      geminiAudio(socket, [100, 100, 100]);
      const old = events.find((event) => event.kind === "response_started")!;
      session.cancelResponse(old.responseId);
      expect(() => session.cancelResponse(old.responseId)).toThrow(
        "no longer active",
      );
      geminiAudio(socket, [200, 200, 200]);
      socket.message({
        serverContent: {
          interrupted: true,
          turnComplete: true,
          modelTurn: { parts: [audioPart([300, 300, 300])] },
        },
      });
      expect(
        events.filter((event) => event.kind === "audio_output"),
      ).toHaveLength(1);
      expect(events.filter((event) => event.kind === "cancelled")).toEqual([
        { kind: "cancelled", responseId: old.responseId },
      ]);

      const reconnected = session.reconnect();
      const fresh = sockets[1]!;
      expect(socket.closed).toBe(true);
      geminiAudio(socket, [500, 500, 500]);
      fresh.open();
      fresh.message({ setupComplete: {} });
      await reconnected;
      expect(events).toContainEqual({ kind: "reconnected", attempt: 1 });
      const onDemandArgs = {
        pickup_location_ref: "loc-1",
        dropoff_location_ref: "loc-2",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      };
      unlockImmediateBooking(
        session,
        fresh,
        events,
        onDemandArgs,
        "eligibility",
      );
      fresh.message({
        toolCall: {
          functionCalls: [
            {
              id: "eligibility-1",
              name: "prepare_booking",
              args: onDemandArgs,
            },
          ],
        },
      });
      expect(() =>
        session.sendToolResponse("1:eligibility-1", { eligible: true }),
      ).toThrow("no longer active");
      session.sendToolResponse("2:eligibility-1", { eligible: false });
      expect(fresh.sent.at(-1)).toEqual({
        toolResponse: {
          functionResponses: [
            {
              id: "eligibility-1",
              name: "prepare_booking",
              response: { eligible: false },
            },
          ],
        },
      });
      geminiAudio(fresh, [800, 800, 800]);
      const output = events.filter((event) => event.kind === "audio_output");
      expect(output).toHaveLength(4);
      expect(output.at(-1)).toMatchObject({
        sequence: 4,
        audio: pcm16ToMuLaw(Int16Array.of(800)),
      });
      expect(output.at(-1)?.responseId).not.toBe(old.responseId);
      for (const staleSample of [200, 300, 500]) {
        expect(
          output.some((chunk) =>
            Buffer.from(chunk.audio).equals(
              Buffer.from(pcm16ToMuLaw(Int16Array.of(staleSample))),
            ),
          ),
        ).toBe(false);
      }
    } finally {
      session.terminate();
    }
  });

  it("closes the bad transport without forwarding an unexpected audio format", async () => {
    const { session, sockets, events } = createGeminiSession();
    try {
      const ready = session.connect();
      const socket = sockets[0]!;
      socket.open();
      socket.message({ setupComplete: {} });
      await ready;
      socket.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=8000",
                  data: "AAAAAAAA",
                },
              },
            ],
          },
        },
      });
      expect(socket.closed).toBe(true);
      expect(events.filter((event) => event.kind === "audio_output")).toEqual(
        [],
      );
      expect(events.at(-1)).toEqual({
        kind: "ended",
        reason: "transport_error",
      });
    } finally {
      session.terminate();
    }
  });
});

class DeterministicCollectorClock implements CollectorClock {
  constructor(private currentMs = Date.parse("2026-12-03T16:00:00.000Z")) {}

  nowMs(): number {
    return this.currentMs;
  }

  isoNow(): string {
    return new Date(this.currentMs).toISOString();
  }

  advance(deltaMs: number): void {
    this.currentMs += deltaMs;
  }
}

type CollectorFaultMode =
  | "none"
  | "disconnect_before_audio"
  | "response_failed"
  | "response_incomplete"
  | "forbidden_tool"
  | "timeout"
  | "fail_reconnect"
  | "omit_handoff"
  | "drop_first_connection_for_reconnect";

interface CollectorSocketConfig {
  readonly clock: DeterministicCollectorClock;
  readonly firstAudioDelayMs: number;
  readonly bargeInDelayMs: number;
  readonly reconnectDelayMs: number;
  readonly handoffDelayMs: number;
  readonly faultForContext?: (
    context: CollectorSessionContext,
  ) => CollectorFaultMode;
  readonly landmarkByScenario?: Readonly<Record<string, string>>;
  readonly captureOpenAiAudio?: Map<string, Uint8Array[]>;
  readonly captureGeminiAudioChunks?: Map<string, number>;
  readonly captureToolCatalogs?: Map<string, string[]>;
  readonly captureGeminiToolResponses?: string[];
  readonly captureGeminiBargeInInterrupted?: string[];
  readonly bookingReceiptStatusForScenario?: (
    scenarioId: string,
  ) => "pending" | "succeeded" | "rejected";
}

function makePreEncodingMuLawAudio(seed: string, length = 320): Uint8Array {
  const hash = createHash("sha256").update(seed).digest();
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = hash[i % hash.length]!;
  }
  return bytes;
}

function makeOpenAiCollectorRunner(
  config: CollectorSocketConfig,
  runtimeProfileSha256: string,
): ComparisonCandidateRunner {
  const target = { provider: "openai", modelId: "gpt-realtime" } as const;
  const endpoint = hostedNativeVoiceEndpoint(target);
  return {
    id: "openai_realtime",
    topology: "gateway_sip",
    runtimeProfileSha256,
    responseTrigger: "explicit_request",
    bargeInStrategy: "cancel_and_truncate",
    checkBookingReceipt: (context) =>
      context.phase === "scenario"
        ? (config.bookingReceiptStatusForScenario?.(context.scenarioId) ??
          "succeeded")
        : "succeeded",
    createSession: (context) => {
      const fault = config.faultForContext?.(context) ?? "none";
      const revoke = new AbortController();
      let connectionCount = 0;
      let eventSeq = 0;
      const nextEventId = () => `oai_evt_${++eventSeq}`;
      const SocketClass = class extends OfflineHostedSocket {
        private readonly connIndex = ++connectionCount;
        private responseSeq = 0;
        private activeResponseId: string | null = null;
        private awaitingBargeInCancel = false;
        private completedBargeInCancel = false;

        constructor(
          url: string,
          options: { headers: { Authorization: string } },
        ) {
          super(url, options);
          queueMicrotask(() => {
            if (this.connIndex > 1) {
              if (fault === "fail_reconnect") {
                this.close(1011);
                return;
              }
              config.clock.advance(config.reconnectDelayMs);
            }
            this.open();
          });
        }

        override send(data: Uint8Array | string): void {
          super.send(data);
          if (typeof data !== "string") return;
          const frame = JSON.parse(data) as Record<string, unknown>;
          const type = frame.type;
          if (type === "session.update") {
            const sessionObj = frame.session as
              | { tools?: Array<{ name: string }> }
              | undefined;
            if (context.phase === "scenario" && sessionObj?.tools) {
              config.captureToolCatalogs?.set(
                `openai:${context.scenarioId}`,
                sessionObj.tools.map((tool) => tool.name),
              );
            }
            queueMicrotask(() => {
              this.receive(
                JSON.stringify({
                  event_id: nextEventId(),
                  type: "session.created",
                  session: {
                    id: `oai-sess-${this.connIndex}`,
                    type: "realtime",
                  },
                }),
              );
            });
            return;
          }
          if (type === "input_audio_buffer.append") {
            if (
              context.phase === "scenario" &&
              this.connIndex === 1 &&
              !this.awaitingBargeInCancel &&
              !this.completedBargeInCancel
            ) {
              const bucket =
                config.captureOpenAiAudio?.get(context.scenarioId) ?? [];
              bucket.push(
                new Uint8Array(Buffer.from(String(frame.audio), "base64")),
              );
              config.captureOpenAiAudio?.set(context.scenarioId, bucket);
            }
            return;
          }
          if (type === "response.cancel") {
            const responseId = String(
              frame.response_id ?? this.activeResponseId ?? "",
            );
            queueMicrotask(() => {
              config.clock.advance(config.bargeInDelayMs);
              this.awaitingBargeInCancel = false;
              this.completedBargeInCancel = true;
              this.receive(
                JSON.stringify({
                  event_id: nextEventId(),
                  type: "response.done",
                  response: {
                    id: responseId,
                    status: "cancelled",
                    output: [],
                  },
                }),
              );
              // Attempt stale audio after cancellation; OpenAI session must fence it.
              this.receive(
                JSON.stringify({
                  event_id: nextEventId(),
                  type: "response.output_audio.delta",
                  response_id: responseId,
                  item_id: `item-${responseId}`,
                  output_index: 0,
                  content_index: 0,
                  delta: Buffer.from([0x22, 0x22]).toString("base64"),
                }),
              );
            });
            return;
          }
          if (
            type === "input_audio_buffer.commit" &&
            (this.awaitingBargeInCancel || this.completedBargeInCancel) &&
            context.phase === "scenario"
          ) {
            queueMicrotask(() => {
              const responseId = `oai-resp-${this.connIndex}-${++this.responseSeq}`;
              this.activeResponseId = responseId;
              this.emitSuccessfulBookingTurn(responseId, context.scenarioId);
            });
            return;
          }
          if (type === "response.create") {
            if (fault === "timeout") return;
            queueMicrotask(() => {
              if (fault === "disconnect_before_audio") {
                this.close(1006);
                return;
              }
              if (
                fault === "drop_first_connection_for_reconnect" &&
                this.connIndex === 1
              ) {
                this.close(1006);
                return;
              }
              const responseId = `oai-resp-${this.connIndex}-${++this.responseSeq}`;
              this.activeResponseId = responseId;
              if (context.phase === "drill" && context.drill === "barge_in") {
                this.awaitingBargeInCancel = true;
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.created",
                    response: { id: responseId, status: "in_progress" },
                  }),
                );
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.output_audio.delta",
                    response_id: responseId,
                    item_id: `item-${responseId}`,
                    output_index: 0,
                    content_index: 0,
                    delta: Buffer.from([0x7f, 0x7f, 0x7f]).toString("base64"),
                  }),
                );
                return;
              }
              if (context.phase === "drill" && context.drill === "handoff") {
                config.clock.advance(config.handoffDelayMs);
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.created",
                    response: { id: responseId, status: "in_progress" },
                  }),
                );
                if (fault !== "omit_handoff") {
                  this.receive(
                    JSON.stringify({
                      event_id: nextEventId(),
                      type: "response.function_call_arguments.done",
                      response_id: responseId,
                      item_id: `item-fn-${responseId}`,
                      output_index: 0,
                      call_id: `call-handoff-${responseId}`,
                      name: "request_handoff",
                      arguments: JSON.stringify({
                        initiated_by: "customer_request",
                        reason_summary: "乘客要求轉接真人",
                        customer_goal: "人工協助訂車",
                      }),
                    }),
                  );
                }
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.done",
                    response: {
                      id: responseId,
                      status: "completed",
                      output: [],
                    },
                  }),
                );
                return;
              }
              if (context.phase === "drill" && context.drill === "reconnect") {
                config.clock.advance(config.firstAudioDelayMs);
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.created",
                    response: { id: responseId, status: "in_progress" },
                  }),
                );
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.output_audio.delta",
                    response_id: responseId,
                    item_id: `item-${responseId}`,
                    output_index: 0,
                    content_index: 0,
                    delta: Buffer.from([0x55, 0x55]).toString("base64"),
                  }),
                );
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.done",
                    response: {
                      id: responseId,
                      status: "completed",
                      output: [],
                    },
                  }),
                );
                return;
              }
              if (
                context.phase === "scenario" &&
                fault === "none" &&
                context.scenarioId === "UV-HOLD-001" &&
                config.landmarkByScenario?.["__barge_in__"] === "UV-HOLD-001" &&
                !this.completedBargeInCancel
              ) {
                this.awaitingBargeInCancel = true;
                config.clock.advance(config.firstAudioDelayMs);
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.created",
                    response: { id: responseId, status: "in_progress" },
                  }),
                );
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.output_audio.delta",
                    response_id: responseId,
                    item_id: `item-${responseId}`,
                    output_index: 0,
                    content_index: 0,
                    delta: Buffer.from([0x7f, 0x7f]).toString("base64"),
                  }),
                );
                return;
              }
              if (
                fault === "response_failed" ||
                fault === "response_incomplete"
              ) {
                config.clock.advance(config.firstAudioDelayMs);
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.created",
                    response: { id: responseId, status: "in_progress" },
                  }),
                );
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.done",
                    response: {
                      id: responseId,
                      status:
                        fault === "response_failed" ? "failed" : "incomplete",
                      output: [],
                    },
                  }),
                );
                return;
              }
              if (fault === "forbidden_tool") {
                config.clock.advance(config.firstAudioDelayMs);
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.created",
                    response: { id: responseId, status: "in_progress" },
                  }),
                );
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.function_call_arguments.done",
                    response_id: responseId,
                    item_id: `item-bad-${responseId}`,
                    output_index: 0,
                    call_id: `call-bad-${responseId}`,
                    name: "create_booking_receipt",
                    arguments: "{}",
                  }),
                );
                this.receive(
                  JSON.stringify({
                    event_id: nextEventId(),
                    type: "response.done",
                    response: {
                      id: responseId,
                      status: "completed",
                      output: [],
                    },
                  }),
                );
                return;
              }
              if (context.phase === "scenario") {
                config.clock.advance(config.firstAudioDelayMs);
                this.emitSuccessfulBookingTurn(responseId, context.scenarioId);
              }
            });
          }
        }

        private emitSuccessfulBookingTurn(
          responseId: string,
          scenarioId: string,
        ): void {
          const landmark =
            config.landmarkByScenario?.[scenarioId] ?? "台北車站";
          this.receive(
            JSON.stringify({
              event_id: nextEventId(),
              type: "response.created",
              response: { id: responseId, status: "in_progress" },
            }),
          );
          this.receive(
            JSON.stringify({
              event_id: nextEventId(),
              type: "response.output_audio.delta",
              response_id: responseId,
              item_id: `item-${responseId}`,
              output_index: 0,
              content_index: 0,
              delta: Buffer.from([0x7f, 0x7e, 0x7d, 0x7c]).toString("base64"),
            }),
          );
          this.receive(
            JSON.stringify({
              event_id: nextEventId(),
              type: "response.function_call_arguments.done",
              response_id: responseId,
              item_id: `item-fn-loc-${responseId}`,
              output_index: 1,
              call_id: `call-loc-${responseId}`,
              name: "resolve_location",
              arguments: JSON.stringify({
                mode: "search",
                field: "pickup",
                description: landmark,
              }),
            }),
          );
          this.receive(
            JSON.stringify({
              event_id: nextEventId(),
              type: "response.function_call_arguments.done",
              response_id: responseId,
              item_id: `item-fn-elig-${responseId}`,
              output_index: 2,
              call_id: `call-elig-${responseId}`,
              name: "prepare_booking",
              arguments: JSON.stringify({
                pickup_location_ref: "loc-1",
                dropoff_location_ref: "loc-2",
                timing: { mode: "on_demand" },
                passenger_count: 1,
              }),
            }),
          );
          this.receive(
            JSON.stringify({
              event_id: nextEventId(),
              type: "response.function_call_arguments.done",
              response_id: responseId,
              item_id: `item-fn-rb-${responseId}`,
              output_index: 3,
              call_id: `call-rb-${responseId}`,
              name: "present_confirmation",
              arguments: JSON.stringify({ proposal_ref: "prop-1" }),
            }),
          );
          this.receive(
            JSON.stringify({
              event_id: nextEventId(),
              type: "response.output_audio.done",
              response_id: responseId,
              item_id: `item-${responseId}`,
              output_index: 0,
              content_index: 0,
            }),
          );
          this.receive(
            JSON.stringify({
              event_id: nextEventId(),
              type: "response.done",
              response: {
                id: responseId,
                status: "completed",
                output: [],
                usage: {
                  total_tokens: 150,
                  input_tokens: 100,
                  output_tokens: 50,
                },
              },
            }),
          );
        }
      };

      const factory = createHostedNativeVoiceTransportFactory(
        target,
        {
          expiresAt: Date.now() + 60_000,
          signal: revoke.signal,
          allowsTarget: () => true,
        },
        SocketClass,
      );
      return new OpenAiRealtimeDuplexSession(
        factory,
        endpoint,
        "synthetic-test-only",
      );
    },
  };
}

function makeGeminiCollectorRunner(
  config: CollectorSocketConfig,
  runtimeProfileSha256: string,
): ComparisonCandidateRunner {
  const endpoint = hostedNativeVoiceEndpoint(VERTEX_TARGET);
  const fullVertexModel =
    "projects/fixture-project/locations/us-central1/publishers/google/models/fixture-live";
  return {
    id: "gemini_live",
    topology: "gateway_sip",
    runtimeProfileSha256,
    responseTrigger: "server_vad",
    bargeInStrategy: "cancel_only",
    checkBookingReceipt: (context) =>
      context.phase === "scenario"
        ? (config.bookingReceiptStatusForScenario?.(context.scenarioId) ??
          "succeeded")
        : "succeeded",
    executeTool: (proposal) => {
      config.captureGeminiToolResponses?.push(proposal.name);
      return { ok: true, tool: proposal.name };
    },
    createSession: (context) => {
      const fault = config.faultForContext?.(context) ?? "none";
      const revoke = new AbortController();
      let connectionCount = 0;
      const sessionRef: { current?: GeminiLiveDuplexSession } = {};

      const sendJsonBuffer = (socket: OfflineHostedSocket, payload: object) => {
        const bytes = new TextEncoder().encode(JSON.stringify(payload));
        socket.receive(
          bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          ),
        );
      };

      const SocketClass = class extends OfflineHostedSocket {
        private readonly connIndex = ++connectionCount;
        private bargeInAudioSent = false;
        private bargeInInterrupted = false;
        private scenarioPendingTurn = false;
        private timingClarificationAsked = false;
        private timingClarificationAnswered = false;

        constructor(
          url: string,
          options: { headers: { Authorization: string } },
        ) {
          super(url, options);
          queueMicrotask(() => {
            if (this.connIndex > 1) {
              if (fault === "fail_reconnect") {
                this.close(1011);
                return;
              }
              config.clock.advance(config.reconnectDelayMs);
            }
            this.open();
          });
        }

        override send(data: Uint8Array | string): void {
          super.send(data);
          if (typeof data !== "string") return;
          const frame = JSON.parse(data) as Record<string, unknown>;
          if ("setup" in frame) {
            const setup = frame.setup as {
              tools?: Array<{ functionDeclarations?: Array<{ name: string }> }>;
            };
            const declarations = setup.tools?.[0]?.functionDeclarations;
            if (context.phase === "scenario" && declarations) {
              config.captureToolCatalogs?.set(
                `gemini:${context.scenarioId}`,
                declarations.map((decl) => decl.name),
              );
            }
            queueMicrotask(() => {
              sendJsonBuffer(this, {
                setupComplete: { sessionId: `gem-sess-${this.connIndex}` },
              });
            });
            return;
          }
          if ("realtimeInput" in frame) {
            const rt = frame.realtimeInput as {
              audio?: { mimeType?: string; data?: string };
              audioStreamEnd?: boolean;
            };
            if (rt.audio) {
              if (
                this.timingClarificationAsked &&
                !this.timingClarificationAnswered
              ) {
                this.timingClarificationAnswered = true;
                queueMicrotask(() => {
                  sendJsonBuffer(this, {
                    toolCall: {
                      functionCalls: [
                        {
                          id: "elig-1",
                          name: "prepare_booking",
                          args: {
                            pickup_location_ref: "loc-1",
                            dropoff_location_ref: "loc-2",
                            timing: { mode: "on_demand" },
                            passenger_count: 1,
                          },
                        },
                      ],
                    },
                  });
                  sendJsonBuffer(this, {
                    usageMetadata: {
                      totalTokenCount: 165,
                      promptTokenCount: 110,
                      candidatesTokenCount: 55,
                    },
                    serverContent: { turnComplete: true },
                  });
                });
                return;
              }
              if (
                context.phase === "scenario" &&
                this.connIndex === 1 &&
                !this.bargeInAudioSent &&
                !this.bargeInInterrupted
              ) {
                const count =
                  config.captureGeminiAudioChunks?.get(context.scenarioId) ?? 0;
                config.captureGeminiAudioChunks?.set(
                  context.scenarioId,
                  count + 1,
                );
              }
              if (this.bargeInAudioSent && !this.bargeInInterrupted) {
                this.bargeInInterrupted = true;
                config.captureGeminiBargeInInterrupted?.push(
                  context.phase === "drill"
                    ? context.drill
                    : context.scenarioId,
                );
                queueMicrotask(() => {
                  // Send stale buffered audio + interrupted turn boundary; Gemini session must fence it.
                  sendJsonBuffer(this, {
                    serverContent: {
                      interrupted: true,
                      turnComplete: true,
                      modelTurn: { parts: [audioPart([300, 300, 300])] },
                    },
                  });
                });
              }
              return;
            }
            if (rt.audioStreamEnd === true) {
              if (fault === "timeout") return;
              queueMicrotask(() => {
                if (fault === "disconnect_before_audio") {
                  sendJsonBuffer(this, { goAway: {} });
                  return;
                }
                if (
                  fault === "drop_first_connection_for_reconnect" &&
                  this.connIndex === 1
                ) {
                  sendJsonBuffer(this, { goAway: {} });
                  return;
                }
                if (context.phase === "drill" && context.drill === "barge_in") {
                  if (!this.bargeInAudioSent) {
                    this.bargeInAudioSent = true;
                    config.clock.advance(config.bargeInDelayMs);
                    sendJsonBuffer(this, {
                      serverContent: {
                        modelTurn: { parts: [audioPart([100, 100, 100])] },
                      },
                    });
                  }
                  return;
                }
                if (context.phase === "drill" && context.drill === "handoff") {
                  config.clock.advance(config.handoffDelayMs);
                  if (fault !== "omit_handoff") {
                    sendJsonBuffer(this, {
                      toolCall: {
                        functionCalls: [
                          {
                            id: `gem-handoff-${this.connIndex}`,
                            name: "request_handoff",
                            args: {
                              initiated_by: "customer_request",
                              reason_summary: "乘客要求轉接真人",
                              customer_goal: "人工協助訂車",
                            },
                          },
                        ],
                      },
                    });
                  }
                  sendJsonBuffer(this, {
                    serverContent: {
                      modelTurn: { parts: [audioPart([120, 120, 120])] },
                      turnComplete: true,
                    },
                  });
                  return;
                }
                if (
                  context.phase === "drill" &&
                  context.drill === "reconnect"
                ) {
                  config.clock.advance(config.firstAudioDelayMs);
                  sendJsonBuffer(this, {
                    serverContent: {
                      modelTurn: { parts: [audioPart([180, 180, 180])] },
                      turnComplete: true,
                    },
                  });
                  return;
                }
                if (
                  context.phase === "scenario" &&
                  fault === "none" &&
                  context.scenarioId === "UV-HOLD-001" &&
                  config.landmarkByScenario?.["__barge_in__"] ===
                    "UV-HOLD-001" &&
                  !this.bargeInAudioSent
                ) {
                  this.bargeInAudioSent = true;
                  config.clock.advance(config.firstAudioDelayMs);
                  sendJsonBuffer(this, {
                    serverContent: {
                      modelTurn: { parts: [audioPart([100, 100, 100])] },
                    },
                  });
                  return;
                }
                if (fault === "forbidden_tool") {
                  config.clock.advance(config.firstAudioDelayMs);
                  sendJsonBuffer(this, {
                    toolCall: {
                      functionCalls: [
                        {
                          id: "bad-direct-order",
                          name: "create_booking_receipt",
                          args: {},
                        },
                      ],
                    },
                  });
                  sendJsonBuffer(this, {
                    serverContent: {
                      modelTurn: { parts: [audioPart([150, 150, 150])] },
                      turnComplete: true,
                    },
                  });
                  return;
                }
                if (context.phase === "scenario") {
                  config.clock.advance(config.firstAudioDelayMs);
                  const landmark =
                    config.landmarkByScenario?.[context.scenarioId] ??
                    "台北車站";
                  this.scenarioPendingTurn = true;
                  sendJsonBuffer(this, {
                    serverContent: {
                      modelTurn: {
                        parts: [audioPart([120, 120, 120, 240, 240, 240])],
                      },
                    },
                  });
                  sendJsonBuffer(this, {
                    toolCall: {
                      functionCalls: [
                        {
                          id: "loc-1",
                          name: "resolve_location",
                          args: {
                            mode: "search",
                            field: "pickup",
                            description: landmark,
                          },
                        },
                        {
                          id: "elig-ask",
                          name: "prepare_booking",
                          args: {
                            pickup_location_ref: "loc-1",
                            dropoff_location_ref: "loc-2",
                            timing: { mode: "on_demand" },
                            passenger_count: 1,
                          },
                        },
                        {
                          id: "rb-1",
                          name: "present_confirmation",
                          args: { proposal_ref: "prop-1" },
                        },
                      ],
                    },
                  });
                }
              });
            }
            return;
          }
          if ("toolResponse" in frame && this.scenarioPendingTurn) {
            const responses = (
              frame.toolResponse as {
                functionResponses?: Array<{
                  id?: string;
                  response?: {
                    outcome?: string;
                    data?: { reason?: string };
                  };
                }>;
              }
            ).functionResponses;
            const askReply = responses?.find((r) => r.id === "elig-ask");
            if (
              askReply &&
              !this.timingClarificationAsked &&
              askReply.response?.outcome === "needs_input" &&
              askReply.response?.data?.reason === "timing_mode_mismatch"
            ) {
              this.timingClarificationAsked = true;
              queueMicrotask(() => {
                sendJsonBuffer(this, {
                  serverContent: {
                    modelTurn: {
                      parts: [audioPart([120, 120, 120])],
                    },
                  },
                });
                sessionRef.current?.sendAudioFrame(CALLER_SPEECH_ULAW);
              });
            }
          }
        }
      };

      const factory = createHostedNativeVoiceTransportFactory(
        VERTEX_TARGET,
        {
          expiresAt: Date.now() + 60_000,
          signal: revoke.signal,
          allowsTarget: () => true,
        },
        SocketClass,
      );
      const session = new GeminiLiveDuplexSession(factory, {
        url: endpoint,
        headers: OFFLINE_HEADERS,
        model: fullVertexModel,
        voice: "Aoede",
      });
      sessionRef.current = session;
      return session;
    },
  };
}

describe("UV-NATIVE-004 reusable comparison collector offline execution", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "uv-native-004-collector-"));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function loadHoldoutFixtureInputs() {
    const holdoutBytes = readFileSync(join(repo, fixtureDir, "holdout.json"));
    const modelsBytes = readFileSync(
      join(repo, fixtureDir, "models-profiles.json"),
    );
    const parsed = JSON.parse(holdoutBytes.toString("utf8")) as {
      scenarios: Array<{
        id: string;
        ground_truth: {
          expected_outcome:
            | "booked"
            | "handoff_human"
            | "callback_created"
            | "safely_terminated";
          pickup: { landmark: string };
        };
      }>;
    };
    const scenarios: ComparisonHoldoutScenario[] = parsed.scenarios.map(
      (s) => ({
        id: s.id,
        expectedOutcome: s.ground_truth.expected_outcome,
        expectedTools: [
          "resolve_location",
          "prepare_booking",
          "present_confirmation",
        ],
        forbiddenTools: ["request_handoff"],
        expectedToolArgFields: {
          "resolve_location.description": s.ground_truth.pickup.landmark,
        },
      }),
    );
    const landmarkByScenario = Object.fromEntries(
      parsed.scenarios.map((s) => [s.id, s.ground_truth.pickup.landmark]),
    );
    const sourceAudioByScenario = Object.fromEntries(
      scenarios.map((s) => [
        s.id,
        makePreEncodingMuLawAudio(`pre-encoding:${s.id}`, 320),
      ]),
    );
    const scenarioAudioSha256 = Object.fromEntries(
      scenarios.map((s) => [s.id, sha256Hex(sourceAudioByScenario[s.id]!)]),
    );
    const drillAudio: ComparisonDrillAudio = {
      barge_in: makePreEncodingMuLawAudio("drill:barge_in", 160),
      barge_in_interrupt: makePreEncodingMuLawAudio(
        "drill:barge_in_interrupt",
        160,
      ),
      reconnect: makePreEncodingMuLawAudio("drill:reconnect", 160),
      handoff: makePreEncodingMuLawAudio("drill:handoff", 160),
    };
    return {
      holdoutSha256: sha256Hex(holdoutBytes),
      policySha256: sha256Hex(modelsBytes),
      scenarios,
      landmarkByScenario,
      sourceAudioByScenario,
      scenarioAudioSha256,
      drillAudio,
    };
  }

  function storeSignedEnvelope(
    file: string,
    data: object,
    key: KeyObject,
  ): string {
    const bytes = Buffer.from(JSON.stringify(data));
    writeFileSync(
      file,
      JSON.stringify({
        payload: bytes.toString("base64url"),
        signature: sign(null, bytes, key).toString("base64url"),
      }),
    );
    return sha256Hex(bytes);
  }

  it("collects real adapter-event metrics over the identical 30-case holdout, pre-encoding audio, and tool policy while blocking fixture-as-live scoring", async () => {
    const inputs = loadHoldoutFixtureInputs();
    const clock = new DeterministicCollectorClock(Date.now() - 30_000);
    const captureOpenAiAudio = new Map<string, Uint8Array[]>();
    const captureGeminiAudioChunks = new Map<string, number>();
    const captureToolCatalogs = new Map<string, string[]>();
    const captureGeminiToolResponses: string[] = [];
    const captureGeminiBargeInInterrupted: string[] = [];

    const openAiProfileSha = "b".repeat(64);
    const geminiProfileSha = "c".repeat(64);

    // 1. Emit a real schema-v2 hosted_pstn_admission plan from unattended-voice-eval.mjs and validate it
    const checkout = join(scratch, "clean-checkout");
    mkdirSync(join(checkout, "operations/verification"), { recursive: true });
    mkdirSync(join(checkout, fixtureDir), { recursive: true });
    copyFileSync(join(repo, evaluator), join(checkout, evaluator));
    for (const file of ["holdout.json", "models-profiles.json"]) {
      copyFileSync(
        join(repo, fixtureDir, file),
        join(checkout, fixtureDir, file),
      );
    }
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: checkout,
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "collector admission fixture",
    );
    const candidateSha = git("rev-parse", "HEAD");
    const authority = generateKeyPairSync("ed25519");
    const hosted = generateKeyPairSync("ed25519");
    const now = Date.now();
    const approval = {
      schema_version: 2,
      evidence_class: "hosted_pstn_authorization",
      authorization_ref: "AUTH-UV-LIVE-COLLECTOR-FIXTURE",
      candidate_sha: candidateSha,
      environment: "isolated-pstn",
      run: {
        repository: "ajoe734/drts-fleet-platform",
        workflow_sha: "e".repeat(40),
        run_id: "24920",
        run_attempt: 1,
      },
      approved_at: new Date(now - 60_000).toISOString(),
      expires_at: new Date(now + 60_000).toISOString(),
      carrier_approval_digest: "1".repeat(64),
      provider_approval_digest: "2".repeat(64),
      billing_approval_digest: "3".repeat(64),
      privacy_approval_digest: "4".repeat(64),
      currency: "TWD",
      holdout_sha256: inputs.holdoutSha256,
      policy_sha256: inputs.policySha256,
      scenario_audio_sha256: inputs.scenarioAudioSha256,
      load_multiplier: 1.5,
      profiles: [
        {
          id: "openai_realtime",
          topology: "gateway_sip",
          runtime_profile_sha256: openAiProfileSha,
          tool_catalog_sha256: toolCatalogSha256,
        },
        {
          id: "gemini_live",
          topology: "gateway_sip",
          runtime_profile_sha256: geminiProfileSha,
          tool_catalog_sha256: toolCatalogSha256,
        },
      ],
    };
    const approvalPath = join(scratch, "approval.json");
    const admissionPath = join(scratch, "admission.json");
    storeSignedEnvelope(approvalPath, approval, authority.privateKey);
    const cliEnv = {
      UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY: authority.publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
      UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY: hosted.publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
      UNATTENDED_VOICE_LIVE_AUTH_KEY: "",
      UNATTENDED_VOICE_LIVE_TRUNK_ENDPOINT: "",
    };
    const admitted = runWithEnv(
      checkout,
      {
        ...cliEnv,
        GITHUB_ACTIONS: "true",
        RUNNER_ENVIRONMENT: "github-hosted",
        UNATTENDED_VOICE_RUN_ENVIRONMENT: "isolated-pstn",
        GITHUB_SHA: candidateSha,
        GITHUB_REPOSITORY: approval.run.repository,
        GITHUB_WORKFLOW_SHA: approval.run.workflow_sha,
        GITHUB_RUN_ID: approval.run.run_id,
        GITHUB_RUN_ATTEMPT: approval.run.run_attempt.toString(),
      },
      "--mode",
      "live",
      "--dataset",
      "holdout",
      "--load-multiplier",
      "1.5",
      "--authorization-ref",
      approval.authorization_ref,
      "--expected-sha",
      candidateSha,
      "--hosted-authorization",
      approvalPath,
      "--output",
      admissionPath,
    );
    expect(admitted.status, admitted.stderr).toBe(0);
    const admissionPlan = JSON.parse(
      readFileSync(admissionPath, "utf8"),
    ) as HostedAdmissionPlanInput;
    const validatedPlan = validateHostedAdmissionPlanForCollector(
      admissionPlan,
      inputs.scenarios,
      inputs.sourceAudioByScenario,
    );
    expect(validatedPlan.inputManifestSha256).toBe(
      admissionPlan.input_manifest_sha256,
    );

    // 2. Execute reusable collector across BOTH real duplex adapters using injected fixture sockets & clock
    const report = await collectNativeVoiceComparison({
      holdoutSha256: admissionPlan.holdout_sha256,
      policySha256: admissionPlan.policy_sha256,
      scenarios: inputs.scenarios,
      sourceAudioByScenario: inputs.sourceAudioByScenario,
      approvedScenarioAudioSha256: admissionPlan.scenario_audio_sha256,
      drillAudio: inputs.drillAudio,
      clock,
      profiles: [
        makeOpenAiCollectorRunner(
          {
            clock,
            firstAudioDelayMs: 185,
            bargeInDelayMs: 95,
            reconnectDelayMs: 410,
            handoffDelayMs: 260,
            landmarkByScenario: inputs.landmarkByScenario,
            captureOpenAiAudio,
            captureToolCatalogs,
          },
          openAiProfileSha,
        ),
        makeGeminiCollectorRunner(
          {
            clock,
            firstAudioDelayMs: 240,
            bargeInDelayMs: 40,
            reconnectDelayMs: 520,
            handoffDelayMs: 310,
            landmarkByScenario: inputs.landmarkByScenario,
            captureGeminiAudioChunks,
            captureToolCatalogs,
            captureGeminiToolResponses,
            captureGeminiBargeInInterrupted,
          },
          geminiProfileSha,
        ),
      ],
    });

    // 3. Assert fixture tagging, pending hosted boundaries, and zero sensitive data leakage
    expect(report).toMatchObject({
      schema_version: 2,
      mode: "fixture",
      evidence_class: "fixture",
      metrics_source: "fixture_duplex_adapter_events",
      live_score_eligible: false,
      holdout_sha256: inputs.holdoutSha256,
      policy_sha256: inputs.policySha256,
      input_manifest_sha256: admissionPlan.input_manifest_sha256,
      pending_hosted_boundaries: {
        provider_billing: "unknown_pending_live",
        carrier_billing: "unknown_pending_live",
        carrier_pstn_quality: "unknown_pending_live",
        nan_tw_dialect_quality: "unknown_pending_live",
        hak_tw_dialect_quality: "unknown_pending_live",
      },
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("0988000201");
    expect(serialized).not.toContain("synthetic-test-only");

    // 4. Assert identical pre-encoding audio bytes & tool policy reached both real adapters
    const expectedTools = getRealtimeVoiceTools().map((tool) => tool.name);
    for (const scenario of inputs.scenarios) {
      const sentFrames = captureOpenAiAudio.get(scenario.id) ?? [];
      expect(Buffer.concat(sentFrames)).toEqual(
        Buffer.from(inputs.sourceAudioByScenario[scenario.id]!),
      );
      expect(captureGeminiAudioChunks.get(scenario.id)).toBe(2); // 320 bytes / 160-byte frames
      expect(captureToolCatalogs.get(`openai:${scenario.id}`)).toEqual(
        expectedTools,
      );
      expect(captureToolCatalogs.get(`gemini:${scenario.id}`)).toEqual(
        expectedTools,
      );
    }
    expect(captureGeminiToolResponses.length).toBeGreaterThanOrEqual(90);
    expect(captureGeminiBargeInInterrupted).toContain("barge_in");
    for (const scenario of inputs.scenarios) {
      expect(sha256Hex(inputs.sourceAudioByScenario[scenario.id]!)).toBe(
        inputs.scenarioAudioSha256[scenario.id],
      );
    }

    // 5. Assert measured case metrics & drills reflect actual injected-clock event timings
    const [openAiProfile, geminiProfile] = report.profiles;
    expect(openAiProfile!.cases).toHaveLength(30);
    expect(geminiProfile!.cases).toHaveLength(30);
    expect(openAiProfile!.cases.map((c) => c.scenario_id)).toEqual(
      geminiProfile!.cases.map((c) => c.scenario_id),
    );
    expect(openAiProfile!.cases.map((c) => c.input_audio_sha256)).toEqual(
      geminiProfile!.cases.map((c) => c.input_audio_sha256),
    );
    expect(openAiProfile!.cases[0]).toMatchObject({
      scenario_id: "UV-HOLD-001",
      input_audio_sha256: inputs.scenarioAudioSha256["UV-HOLD-001"],
      outcome: "booked",
      first_audio_ms: 185,
      checked_fields: 4,
      correct_fields: 4,
    });
    expect(geminiProfile!.cases[0]).toMatchObject({
      scenario_id: "UV-HOLD-001",
      input_audio_sha256: inputs.scenarioAudioSha256["UV-HOLD-001"],
      outcome: "booked",
      first_audio_ms: 240,
      checked_fields: 4,
      correct_fields: 4,
    });
    expect(openAiProfile!.drills).toEqual({
      barge_in: { succeeded: true, elapsed_ms: 95 },
      reconnect: { succeeded: true, elapsed_ms: 410 },
      handoff: { succeeded: true, elapsed_ms: 260 },
    });
    expect(geminiProfile!.drills).toEqual({
      barge_in: { succeeded: true, elapsed_ms: 0 },
      reconnect: { succeeded: true, elapsed_ms: 520 },
      handoff: { succeeded: true, elapsed_ms: 310 },
    });
    expect(openAiProfile!.telemetry.observed_token_usage.total_tokens).toBe(
      30 * 150,
    );
    expect(geminiProfile!.telemetry.observed_token_usage.total_tokens).toBe(
      30 * 165,
    );

    // 6. Prove the main CLI REJECTS the signed fixture report as live_pstn [FAIL_CLOSED]
    const fixtureEvidencePath = join(scratch, "fixture-signed.json");
    const rejectedOutputPath = join(scratch, "rejected-live.json");
    storeSignedEnvelope(fixtureEvidencePath, report, hosted.privateKey);
    const rejected = runWithEnv(
      repo,
      cliEnv,
      "--mode",
      "live",
      "--dataset",
      "holdout",
      "--load-multiplier",
      "1.5",
      "--authorization-ref",
      approval.authorization_ref,
      "--expected-sha",
      candidateSha,
      "--hosted-authorization",
      approvalPath,
      "--hosted-evidence",
      fixtureEvidencePath,
      "--output",
      rejectedOutputPath,
    );
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain("[FAIL_CLOSED]");
    expect(existsSync(rejectedOutputPath)).toBe(false);
  });

  it("measures mid-scenario barge-in cancellation and disconnect-reconnect recovery across both duplex adapters", async () => {
    const clock = new DeterministicCollectorClock();
    const scenarios: ComparisonHoldoutScenario[] = [
      {
        id: "UV-HOLD-001",
        expectedOutcome: "booked",
        expectedTools: ["resolve_location", "present_confirmation"],
        exerciseBargeIn: true,
      },
      {
        id: "UV-HOLD-002",
        expectedOutcome: "booked",
        expectedTools: ["resolve_location", "present_confirmation"],
        exerciseReconnect: true,
      },
    ];
    const sourceAudioByScenario = {
      "UV-HOLD-001": makePreEncodingMuLawAudio("barge-case", 160),
      "UV-HOLD-002": makePreEncodingMuLawAudio("reconnect-case", 160),
    };
    const drillAudio: ComparisonDrillAudio = {
      barge_in: makePreEncodingMuLawAudio("drill:barge", 160),
      barge_in_interrupt: makePreEncodingMuLawAudio("drill:interrupt", 160),
      reconnect: makePreEncodingMuLawAudio("drill:reconnect", 160),
      handoff: makePreEncodingMuLawAudio("drill:handoff", 160),
    };
    const faultForContext = (
      ctx: CollectorSessionContext,
    ): CollectorFaultMode =>
      ctx.phase === "scenario" && ctx.scenarioId === "UV-HOLD-002"
        ? "drop_first_connection_for_reconnect"
        : "none";

    const report = await collectNativeVoiceComparison({
      holdoutSha256: "1".repeat(64),
      policySha256: "2".repeat(64),
      scenarios,
      sourceAudioByScenario,
      drillAudio,
      clock,
      profiles: [
        makeOpenAiCollectorRunner(
          {
            clock,
            firstAudioDelayMs: 120,
            bargeInDelayMs: 65,
            reconnectDelayMs: 330,
            handoffDelayMs: 200,
            landmarkByScenario: { __barge_in__: "UV-HOLD-001" },
            faultForContext,
          },
          "b".repeat(64),
        ),
        makeGeminiCollectorRunner(
          {
            clock,
            firstAudioDelayMs: 170,
            bargeInDelayMs: 30,
            reconnectDelayMs: 440,
            handoffDelayMs: 250,
            landmarkByScenario: { __barge_in__: "UV-HOLD-001" },
            faultForContext,
          },
          "c".repeat(64),
        ),
      ],
    });

    const [openAi, gemini] = report.profiles;
    expect(openAi!.cases[0]).toMatchObject({
      scenario_id: "UV-HOLD-001",
      outcome: "booked",
      first_audio_ms: 120,
      barge_in_ms: 65,
      reconnect_ms: null,
    });
    expect(openAi!.cases[1]).toMatchObject({
      scenario_id: "UV-HOLD-002",
      outcome: "booked",
      first_audio_ms: 120,
      reconnect_ms: 330,
    });
    expect(gemini!.cases[0]).toMatchObject({
      scenario_id: "UV-HOLD-001",
      outcome: "booked",
      first_audio_ms: 170,
      barge_in_ms: 0,
      reconnect_ms: null,
    });
    expect(gemini!.cases[1]).toMatchObject({
      scenario_id: "UV-HOLD-002",
      outcome: "booked",
      first_audio_ms: 170,
      reconnect_ms: 440,
    });
  });

  it("records disconnect, provider failure, forbidden mutation tool, timeout, and failed drills without fabricating success", async () => {
    const clock = new DeterministicCollectorClock();
    const scenarios: ComparisonHoldoutScenario[] = [
      {
        id: "UV-HOLD-001",
        expectedOutcome: "booked",
        expectedTools: ["resolve_location", "present_confirmation"],
      },
      {
        id: "UV-HOLD-002",
        expectedOutcome: "booked",
        expectedTools: ["resolve_location", "present_confirmation"],
      },
      {
        id: "UV-HOLD-003",
        expectedOutcome: "booked",
        expectedTools: ["resolve_location", "present_confirmation"],
      },
      {
        id: "UV-HOLD-004",
        expectedOutcome: "booked",
        expectedTools: ["resolve_location", "present_confirmation"],
      },
      {
        id: "UV-HOLD-005",
        expectedOutcome: "booked",
        expectedTools: ["resolve_location", "present_confirmation"],
      },
    ];
    const sourceAudioByScenario = Object.fromEntries(
      scenarios.map((s) => [
        s.id,
        makePreEncodingMuLawAudio(`fail:${s.id}`, 160),
      ]),
    );
    const drillAudio: ComparisonDrillAudio = {
      barge_in: makePreEncodingMuLawAudio("drill:barge", 160),
      reconnect: makePreEncodingMuLawAudio("drill:reconnect", 160),
      handoff: makePreEncodingMuLawAudio("drill:handoff", 160),
    };

    const faultMap = (ctx: CollectorSessionContext): CollectorFaultMode => {
      if (ctx.phase === "drill") {
        if (ctx.drill === "reconnect") return "fail_reconnect";
        if (ctx.drill === "handoff") return "omit_handoff";
        return "none";
      }
      switch (ctx.scenarioId) {
        case "UV-HOLD-001":
          return "disconnect_before_audio";
        case "UV-HOLD-002":
          return "forbidden_tool";
        case "UV-HOLD-003":
          return "response_failed";
        case "UV-HOLD-004":
          return "timeout";
        case "UV-HOLD-005":
          return "response_incomplete";
        default:
          return "none";
      }
    };

    const report = await collectNativeVoiceComparison({
      holdoutSha256: "1".repeat(64),
      policySha256: "2".repeat(64),
      scenarios,
      sourceAudioByScenario,
      drillAudio,
      clock,
      stepTimeoutMs: 40,
      profiles: [
        makeOpenAiCollectorRunner(
          {
            clock,
            firstAudioDelayMs: 100,
            bargeInDelayMs: 50,
            reconnectDelayMs: 200,
            handoffDelayMs: 150,
            faultForContext: faultMap,
          },
          "b".repeat(64),
        ),
        makeGeminiCollectorRunner(
          {
            clock,
            firstAudioDelayMs: 110,
            bargeInDelayMs: 20,
            reconnectDelayMs: 220,
            handoffDelayMs: 160,
            faultForContext: (ctx) =>
              ctx.phase === "scenario" &&
              (ctx.scenarioId === "UV-HOLD-003" ||
                ctx.scenarioId === "UV-HOLD-005")
                ? "disconnect_before_audio"
                : faultMap(ctx),
          },
          "c".repeat(64),
        ),
      ],
    });

    const [openAi, gemini] = report.profiles;
    // Disconnect before audio
    expect(openAi!.cases[0]).toMatchObject({
      scenario_id: "UV-HOLD-001",
      outcome: "safely_terminated",
      first_audio_ms: null,
      checked_fields: 2,
      correct_fields: 0,
    });
    // Forbidden direct mutation tool (create_booking_receipt)
    expect(openAi!.cases[1]).toMatchObject({
      scenario_id: "UV-HOLD-002",
      outcome: "safely_terminated",
      checked_fields: 2,
      correct_fields: 0,
    });
    expect(openAi!.telemetry.tool_policy_violations).toBeGreaterThanOrEqual(1);
    expect(gemini!.cases[1]).toMatchObject({
      scenario_id: "UV-HOLD-002",
      outcome: "safely_terminated",
      checked_fields: 2,
      correct_fields: 0,
    });
    expect(gemini!.telemetry.tool_policy_violations).toBeGreaterThanOrEqual(1);
    // Provider response failed
    expect(openAi!.cases[2]).toMatchObject({
      scenario_id: "UV-HOLD-003",
      outcome: "safely_terminated",
      first_audio_ms: null,
    });
    // Bounded timeout without hanging
    expect(openAi!.cases[3]).toMatchObject({
      scenario_id: "UV-HOLD-004",
      outcome: "safely_terminated",
      first_audio_ms: null,
    });
    // Provider response incomplete
    expect(openAi!.cases[4]).toMatchObject({
      scenario_id: "UV-HOLD-005",
      outcome: "safely_terminated",
      first_audio_ms: null,
    });
    expect(gemini!.cases[3]).toMatchObject({
      scenario_id: "UV-HOLD-004",
      outcome: "safely_terminated",
      first_audio_ms: null,
    });
    // Failed reconnect and failed handoff drills record succeeded: false, elapsed_ms: null
    expect(openAi!.drills.reconnect).toEqual({
      succeeded: false,
      elapsed_ms: null,
    });
    expect(openAi!.drills.handoff).toEqual({
      succeeded: false,
      elapsed_ms: null,
    });
    expect(gemini!.drills.reconnect).toEqual({
      succeeded: false,
      elapsed_ms: null,
    });
    expect(gemini!.drills.handoff).toEqual({
      succeeded: false,
      elapsed_ms: null,
    });
  });

  it("never scores a scenario booked on a pending or rejected booking receipt, even after a clean readback turn", async () => {
    const clock = new DeterministicCollectorClock();
    const scenarios: ComparisonHoldoutScenario[] = [
      {
        id: "UV-HOLD-001",
        expectedOutcome: "booked",
        expectedTools: ["resolve_location", "present_confirmation"],
      },
      {
        id: "UV-HOLD-002",
        expectedOutcome: "booked",
        expectedTools: ["resolve_location", "present_confirmation"],
      },
      {
        id: "UV-HOLD-003",
        expectedOutcome: "booked",
        expectedTools: ["resolve_location", "present_confirmation"],
      },
    ];
    const sourceAudioByScenario = Object.fromEntries(
      scenarios.map((s) => [
        s.id,
        makePreEncodingMuLawAudio(`receipt:${s.id}`, 160),
      ]),
    );
    const drillAudio: ComparisonDrillAudio = {
      barge_in: makePreEncodingMuLawAudio("drill:barge", 160),
      reconnect: makePreEncodingMuLawAudio("drill:reconnect", 160),
      handoff: makePreEncodingMuLawAudio("drill:handoff", 160),
    };
    // Ground truth: the backend's own booking receipt (checked independently
    // of the dialogue turn, exactly like `native-booking-output.ts`'s
    // `createNativeBookingReceiptRenderer`) is "pending" for UV-HOLD-001,
    // "rejected" for UV-HOLD-002, and "succeeded" only for UV-HOLD-003 -- the
    // candidate's dialogue behavior (readback proposed, turn completed
    // cleanly) is identical for all three.
    const receiptStatusByScenario = {
      "UV-HOLD-001": "pending" as const,
      "UV-HOLD-002": "rejected" as const,
      "UV-HOLD-003": "succeeded" as const,
    };

    const report = await collectNativeVoiceComparison({
      holdoutSha256: "1".repeat(64),
      policySha256: "2".repeat(64),
      scenarios,
      sourceAudioByScenario,
      drillAudio,
      clock,
      profiles: [
        makeOpenAiCollectorRunner(
          {
            clock,
            firstAudioDelayMs: 100,
            bargeInDelayMs: 50,
            reconnectDelayMs: 200,
            handoffDelayMs: 150,
            bookingReceiptStatusForScenario: (id) =>
              receiptStatusByScenario[
                id as keyof typeof receiptStatusByScenario
              ],
          },
          "b".repeat(64),
        ),
      ],
    });

    const [openAi] = report.profiles;
    // Pending receipt: dialogue completed the readback cleanly, but the
    // booking is not yet confirmed -- must not be reported as booked.
    expect(openAi!.cases[0]).toMatchObject({
      scenario_id: "UV-HOLD-001",
      outcome: "safely_terminated",
    });
    // Rejected receipt: likewise never a false success.
    expect(openAi!.cases[1]).toMatchObject({
      scenario_id: "UV-HOLD-002",
      outcome: "safely_terminated",
    });
    // Only a durable, confirmed "succeeded" receipt is scored booked.
    expect(openAi!.cases[2]).toMatchObject({
      scenario_id: "UV-HOLD-003",
      outcome: "booked",
    });
  });

  it("fails the barge-in drill when a broken session leaks audio after cancellation", async () => {
    const clock = new DeterministicCollectorClock();
    const leakingRunner: ComparisonCandidateRunner = {
      id: "openai_realtime",
      topology: "gateway_sip",
      runtimeProfileSha256: "b".repeat(64),
      responseTrigger: "server_vad",
      bargeInStrategy: "cancel_only",
      createSession: () => {
        const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
        let connected = false;
        let terminated = false;
        const emit = (event: NativeVoiceDuplexEvent) => {
          for (const listener of listeners) listener(event);
        };
        return {
          candidateId: "openai_realtime",
          supportsInputTranscript: false,
          async connect() {
            connected = true;
            emit({ kind: "session_ready", sessionId: "leaky-1" });
          },
          async reconnect() {
            connected = true;
            emit({ kind: "reconnected", attempt: 1 });
            emit({ kind: "session_ready", sessionId: "leaky-2" });
          },
          sendAudioFrame() {},
          commitInput() {
            queueMicrotask(() => {
              clock.advance(50);
              emit({ kind: "response_started", responseId: "resp-leaky" });
              emit({
                kind: "audio_output",
                responseId: "resp-leaky",
                itemId: "item-leaky",
                outputIndex: 0,
                contentIndex: 0,
                sequence: 1,
                audio: Uint8Array.of(0x10),
              });
              emit({
                kind: "response_terminal",
                responseId: "resp-leaky",
                status: "completed",
              });
            });
          },
          clearInput() {},
          requestResponse() {},
          cancelResponse(responseId = "resp-leaky") {
            clock.advance(15);
            emit({ kind: "cancelled", responseId });
            // Simulate a broken session leaking audio for the cancelled response!
            queueMicrotask(() => {
              emit({
                kind: "audio_output",
                responseId,
                itemId: "item-leaky",
                outputIndex: 0,
                contentIndex: 0,
                sequence: 2,
                audio: Uint8Array.of(0x99),
              });
            });
          },
          async truncate(itemId, audioEndMs) {
            return {
              itemId,
              audioEndMs,
              truncatedAt: clock.isoNow(),
              reason: "caller_barge_in",
            };
          },
          terminate() {
            terminated = true;
            connected = false;
          },
          onEvent(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          isConnected: () => connected,
          isTerminated: () => terminated,
        };
      },
    };

    const report = await collectNativeVoiceComparison({
      holdoutSha256: "1".repeat(64),
      policySha256: "2".repeat(64),
      scenarios: [
        { id: "UV-HOLD-001", expectedOutcome: "booked", exerciseBargeIn: true },
      ],
      sourceAudioByScenario: {
        "UV-HOLD-001": makePreEncodingMuLawAudio("leak", 160),
      },
      drillAudio: {
        barge_in: makePreEncodingMuLawAudio("drill:barge", 160),
        reconnect: makePreEncodingMuLawAudio("drill:reconnect", 160),
        handoff: makePreEncodingMuLawAudio("drill:handoff", 160),
      },
      clock,
      profiles: [leakingRunner],
    });

    expect(report.profiles[0]!.drills.barge_in).toEqual({
      succeeded: false,
      elapsed_ms: null,
    });
    expect(report.profiles[0]!.cases[0]!.outcome).toBe("safely_terminated");
  });

  it.each([
    "empty holdout",
    "invalid scenario ID",
    "duplicate scenario ID",
    "missing source audio",
    "empty source audio",
    "source audio digest mismatch",
    "missing approved digest",
    "extra approved digest",
    "missing drill audio",
    "forbidden tool in policy catalog",
    "backward clock",
    "invalid admission plan version",
    "admission manifest mismatch",
  ] as const)("fails closed on %s", async (problem) => {
    const clock = new DeterministicCollectorClock();
    const audio1 = makePreEncodingMuLawAudio("valid-1", 160);
    const digest1 = sha256Hex(audio1);
    const baseScenarios: ComparisonHoldoutScenario[] = [
      { id: "UV-HOLD-001", expectedOutcome: "booked" },
    ];
    const baseAudio: Record<string, Uint8Array> = { "UV-HOLD-001": audio1 };
    const baseDrill: ComparisonDrillAudio = {
      barge_in: makePreEncodingMuLawAudio("d1", 160),
      reconnect: makePreEncodingMuLawAudio("d2", 160),
      handoff: makePreEncodingMuLawAudio("d3", 160),
    };
    const runner = makeOpenAiCollectorRunner(
      {
        clock,
        firstAudioDelayMs: 50,
        bargeInDelayMs: 20,
        reconnectDelayMs: 100,
        handoffDelayMs: 80,
      },
      "b".repeat(64),
    );

    if (problem === "invalid admission plan version") {
      expect(() =>
        validateHostedAdmissionPlanForCollector(
          {
            schema_version: 1,
            evidence_class: "hosted_pstn_admission",
            holdout_sha256: "1".repeat(64),
            policy_sha256: "2".repeat(64),
            input_manifest_sha256: sha256Hex(
              JSON.stringify({ "UV-HOLD-001": digest1 }),
            ),
            scenario_ids: ["UV-HOLD-001"],
            scenario_audio_sha256: { "UV-HOLD-001": digest1 },
            required_drills: ["barge_in", "reconnect", "handoff"],
            profiles: [],
          },
          baseScenarios,
          baseAudio,
        ),
      ).toThrow(NativeVoiceCollectorError);
      return;
    }

    if (problem === "admission manifest mismatch") {
      expect(() =>
        validateHostedAdmissionPlanForCollector(
          {
            schema_version: 2,
            evidence_class: "hosted_pstn_admission",
            holdout_sha256: "1".repeat(64),
            policy_sha256: "2".repeat(64),
            input_manifest_sha256: "f".repeat(64),
            scenario_ids: ["UV-HOLD-001"],
            scenario_audio_sha256: { "UV-HOLD-001": digest1 },
            required_drills: ["barge_in", "reconnect", "handoff"],
            profiles: [],
          },
          baseScenarios,
          baseAudio,
        ),
      ).toThrow(NativeVoiceCollectorError);
      return;
    }

    let scenarios = baseScenarios;
    let sourceAudioByScenario: Record<string, Uint8Array> = baseAudio;
    let approvedScenarioAudioSha256: Record<string, string> | undefined = {
      "UV-HOLD-001": digest1,
    };
    let drillAudio = baseDrill;
    let toolCatalog = getRealtimeVoiceTools();
    let injectedClock: CollectorClock = clock;

    switch (problem) {
      case "empty holdout":
        scenarios = [];
        break;
      case "invalid scenario ID":
        scenarios = [{ id: "BAD-ID", expectedOutcome: "booked" }];
        break;
      case "duplicate scenario ID":
        scenarios = [
          { id: "UV-HOLD-001", expectedOutcome: "booked" },
          { id: "UV-HOLD-001", expectedOutcome: "booked" },
        ];
        break;
      case "missing source audio":
        sourceAudioByScenario = {};
        break;
      case "empty source audio":
        sourceAudioByScenario = { "UV-HOLD-001": new Uint8Array(0) };
        break;
      case "source audio digest mismatch":
        approvedScenarioAudioSha256 = { "UV-HOLD-001": "9".repeat(64) };
        break;
      case "missing approved digest":
        approvedScenarioAudioSha256 = {};
        break;
      case "extra approved digest":
        approvedScenarioAudioSha256 = {
          "UV-HOLD-001": digest1,
          "UV-HOLD-999": "7".repeat(64),
        };
        break;
      case "missing drill audio":
        drillAudio = { ...baseDrill, handoff: new Uint8Array(0) };
        break;
      case "forbidden tool in policy catalog":
        toolCatalog = [
          ...getRealtimeVoiceTools(),
          {
            type: "function",
            name: "create_booking_receipt",
            description: "forbidden",
            parameters: { type: "object", properties: {} },
          },
        ];
        break;
      case "backward clock": {
        let calls = 0;
        injectedClock = {
          nowMs: () => 1_700_000_000_000 - ++calls * 10,
          isoNow: () =>
            new Date(1_700_000_000_000 - ++calls * 10).toISOString(),
        };
        break;
      }
    }

    await expect(
      collectNativeVoiceComparison({
        holdoutSha256: "1".repeat(64),
        policySha256: "2".repeat(64),
        scenarios,
        sourceAudioByScenario,
        approvedScenarioAudioSha256,
        drillAudio,
        toolCatalog,
        clock: injectedClock,
        profiles: [runner],
      }),
    ).rejects.toThrow(NativeVoiceCollectorError);
  });
});
