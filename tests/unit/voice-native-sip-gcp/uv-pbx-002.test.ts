import { createHook } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, it, expect, beforeAll, vi } from "vitest";

import type {
  VoiceAgentToolCall,
  VoiceCapabilityTokenEnvelope,
} from "@drts/contracts";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { VoiceCapabilityService } from "../../../apps/api/src/common/auth/voice-capability.service";
import { CallcenterFrequentPlacesService } from "../../../apps/api/src/modules/callcenter-assist/frequent-places.service";
import type { ResolveLocationToolInput } from "../../../apps/api/src/modules/geo/voice-location.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import {
  buildTrustedExecutionContext,
  VoiceApiClient,
} from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { VoiceLineScopeService } from "../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import type {
  VoiceBookingRepository,
  VoiceLineBindingRecord,
  VoiceResourceScopeRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoicePbxAdmissionService } from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";

import type {
  AriChannel,
  AriChannelDtmfReceivedEvent,
  AriChannelHangupRequestEvent,
  AriStasisEndEvent,
  AriStasisStartEvent,
} from "../../../apps/voice-media-worker/src/pbx/ari-events";
import type {
  AriClient,
  CreateExternalMediaChannelParams,
} from "../../../apps/voice-media-worker/src/pbx/ari-client";
import {
  ALLOWED_CARRIER_CODECS,
  ALLOWED_CARRIER_PTIME_MS,
  MEDIA_WEBSOCKET_CONNECTION_ID_VAR,
  buildStartMediaBufferingCommand,
  buildStopMediaBufferingCommand,
  isMediaXoff,
  isMediaXon,
  parseMediaStartFrame,
  validateMediaStartAgainstCarrierContract,
} from "../../../apps/voice-media-worker/src/pbx/external-media-protocol";
import {
  StasisCallController,
  type PbxAdmissionPort,
  type PbxCallAdmission,
  type PbxRecordingNoticeAsset,
} from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import { PbxCallAuthorityVerifier } from "../../../apps/voice-media-worker/src/pbx/pbx-call-authority-verifier";
import { VoiceCallAuthorityError } from "../../../apps/voice-media-worker/src/server/call-authority";
import type { AriEvent } from "../../../apps/voice-media-worker/src/pbx/ari-events";
import { AriEventStreamClient } from "../../../apps/voice-media-worker/src/pbx/ari-event-stream";
import {
  AriHttpClient,
  AriHttpError,
} from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import { MediaWorkerServer } from "../../../apps/voice-media-worker/src/server/media-worker-server";
import {
  attachNativeVoiceCallBridge,
  createPbxNativeAttachGate,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import {
  attachPbxRecordingConsent,
  type SpokenRecordingConsentFactory,
} from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import {
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
  OpenAiRealtimeDuplexSession,
} from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import type { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import type { GetSessionResult } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import type {
  PbxWebSocketEvent,
  PbxWebSocketFactory,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";

/**
 * UV-PBX-002: ARI / ExternalMedia authentication, call binding and
 * bidirectional media. All ARI/WS frames here are synthetic fixtures --
 * no PBX, API, or DB process is started. The chan_websocket wire format
 * (`MEDIA_START`/`MEDIA_XON`/`MEDIA_XOFF`) is the pinned Asterisk 22.12.0
 * plain-text protocol read directly from
 * https://github.com/asterisk/asterisk/blob/22.12.0/channels/chan_websocket.c;
 * the ExternalMedia creation contract is `connection_type: "server"`, which
 * https://github.com/asterisk/asterisk/blob/22.12.0/res/ari/resource_channels.c#L2631-L2660
 * dials as an `INCOMING` channel, so chan_websocket generates the id and
 * publishes it as `MEDIA_WEBSOCKET_CONNECTION_ID`.
 */

const CARRIER_CODEC_PTIME_MATRIX: ReadonlyArray<{
  codec: "ulaw" | "alaw";
  ptimeMs: 10 | 20 | 30;
  dtmfMode: "rfc4733" | "info";
}> = [
  { codec: "ulaw", ptimeMs: 10, dtmfMode: "rfc4733" },
  { codec: "ulaw", ptimeMs: 10, dtmfMode: "info" },
  { codec: "ulaw", ptimeMs: 20, dtmfMode: "rfc4733" },
  { codec: "ulaw", ptimeMs: 20, dtmfMode: "info" },
  { codec: "ulaw", ptimeMs: 30, dtmfMode: "rfc4733" },
  { codec: "ulaw", ptimeMs: 30, dtmfMode: "info" },
  { codec: "alaw", ptimeMs: 10, dtmfMode: "rfc4733" },
  { codec: "alaw", ptimeMs: 10, dtmfMode: "info" },
  { codec: "alaw", ptimeMs: 20, dtmfMode: "rfc4733" },
  { codec: "alaw", ptimeMs: 20, dtmfMode: "info" },
  { codec: "alaw", ptimeMs: 30, dtmfMode: "rfc4733" },
  { codec: "alaw", ptimeMs: 30, dtmfMode: "info" },
];

function buildMediaStartText(params: {
  connectionId: string;
  channel: string;
  format: string;
  optimalFrameSize: number;
  ptimeMs: number;
}): string {
  return `MEDIA_START connection_id:${params.connectionId} channel:${params.channel} channel_id:1798052089.1 format:${params.format} optimal_frame_size:${params.optimalFrameSize} ptime:${params.ptimeMs} passthrough:false unbuffered:false`;
}

describe("UV-PBX-002: chan_websocket plain-text frame contract", () => {
  it.each(CARRIER_CODEC_PTIME_MATRIX)(
    "accepts the pinned MEDIA_START greeting for codec=$codec ptime=$ptimeMs (dtmfMode=$dtmfMode is a PJSIP-layer concern and does not affect this parse)",
    ({ codec, ptimeMs }) => {
      const text = buildMediaStartText({
        connectionId: "11111111-1111-1111-1111-111111111111",
        channel: "WebSocket/11111111-1111-1111-1111-111111111111/1",
        format: codec,
        optimalFrameSize:
          codec === "ulaw" || codec === "alaw" ? ptimeMs * 8 : 160,
        ptimeMs,
      });

      const parsed = parseMediaStartFrame(text);
      expect(parsed).not.toBeNull();
      expect(parsed?.format).toBe(codec);
      expect(parsed?.ptimeMs).toBe(ptimeMs);
      expect(validateMediaStartAgainstCarrierContract(parsed!)).toEqual([]);
    },
  );

  it("round-trips every allowed codec/ptime pair through parse -> validate with zero errors", () => {
    for (const codec of ALLOWED_CARRIER_CODECS) {
      for (const ptimeMs of ALLOWED_CARRIER_PTIME_MS) {
        const parsed = parseMediaStartFrame(
          buildMediaStartText({
            connectionId: "c1",
            channel: "WebSocket/c1/1",
            format: codec,
            optimalFrameSize: ptimeMs * 8,
            ptimeMs,
          }),
        );
        expect(validateMediaStartAgainstCarrierContract(parsed!)).toEqual([]);
      }
    }
  });

  it("rejects an incompatible codec (e.g. opus) -- fail closed, mirrors UV-PBX-001's carrier.codecs rejection", () => {
    const parsed = parseMediaStartFrame(
      buildMediaStartText({
        connectionId: "c1",
        channel: "WebSocket/c1/1",
        format: "opus",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    );
    expect(parsed).not.toBeNull();
    const errors = validateMediaStartAgainstCarrierContract(parsed!);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/not an allowed carrier codec/);
  });

  it("rejects a disallowed ptime (e.g. 15ms) -- mirrors UV-PBX-001's carrier.ptimeMs rejection", () => {
    const parsed = parseMediaStartFrame(
      buildMediaStartText({
        connectionId: "c1",
        channel: "WebSocket/c1/1",
        format: "ulaw",
        optimalFrameSize: 120,
        ptimeMs: 15,
      }),
    );
    expect(parsed).not.toBeNull();
    const errors = validateMediaStartAgainstCarrierContract(parsed!);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/not an allowed carrier ptime/);
  });

  it("rejects a malformed greeting (missing ptime field) instead of guessing its meaning -- the third bad-config case; dtmfMode (rfc4733 vs info) is validated at the PJSIP/carrier config layer (UV-PBX-001), not in this plain-text frame", () => {
    const malformed =
      "MEDIA_START connection_id:c1 channel:WebSocket/c1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 passthrough:false unbuffered:false";
    expect(parseMediaStartFrame(malformed)).toBeNull();
  });

  it("recognizes bare MEDIA_XOFF/MEDIA_XON flow-control frames and nothing else as such", () => {
    expect(isMediaXoff("MEDIA_XOFF")).toBe(true);
    expect(isMediaXon("MEDIA_XON")).toBe(true);
    expect(isMediaXoff("MEDIA_XON")).toBe(false);
    expect(
      isMediaXon(
        "MEDIA_START connection_id:c1 channel:x channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
      ),
    ).toBe(false);
  });

  it("builds START_MEDIA_BUFFERING / STOP_MEDIA_BUFFERING <id> exactly per the pinned command vocabulary", () => {
    expect(buildStartMediaBufferingCommand()).toBe("START_MEDIA_BUFFERING");
    expect(buildStopMediaBufferingCommand("tts-42")).toBe(
      "STOP_MEDIA_BUFFERING tts-42",
    );
  });
});

function systemIdentity(
  principalId: string,
  scopes: string[] = ["voice:capability:issue"],
): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: "system",
    actorId: principalId,
    principalId,
    realm: "system",
    tenantId: null,
    roleFamilies: [],
    roles: [],
    scopes,
    requestId: null,
  };
}

type FakeLedgerRow = {
  admission_id: string;
  provider_account_id: string;
  provider_call_id: string;
  line_binding_id: string | null;
  brand_id: string | null;
  outcome: "admitted" | "overflow" | "failed";
  voice_session_id: string | null;
};

type FakeSessionRow = {
  voice_session_id: string;
  call_id: string;
  provider_account_id: string;
  provider_call_id: string;
  resource_scope_id: string;
  line_binding_id: string;
  route_profile_id: string;
  route_profile_version: number;
  lease_epoch: number;
};

/** The same (profileId, version) pair `VoicePbxAdmissionService`'s own
 * `DEFAULT_ROUTE_PROFILE_ID`/`DEFAULT_ROUTE_PROFILE_VERSION` fall back to
 * when no env override is set -- `createFakeVoiceDb` pre-seeds exactly
 * this pair as "already durably published" so every test below that does
 * not care about route-profile publication specifically keeps working
 * unchanged; `ensureRouteProfile` now only ever READS this table (SD
 * §9.1), it never auto-publishes a missing version. */
const DEFAULT_ROUTE_PROFILE_ID = "00000000-0000-4000-8000-000000000001";
const DEFAULT_ROUTE_PROFILE_VERSION = 1;

/**
 * An in-memory double of the exact tables/queries
 * `VoicePbxAdmissionService.admitWithinTransaction` issues through
 * `VoiceBookingRepository.withTransaction`'s raw `VoiceQueryExecutor` --
 * dispatched by matching each query's leading SQL keywords/table name,
 * mirroring the same pattern `tests/unit/uv-exec-014.test.ts` already uses
 * for `voice.session`/`voice.confirmation` writes. Lets a test pre-seed the
 * durable `voice.call_admission` ledger (e.g. an existing `overflow` row)
 * and read back the real `voice.session` row a call resolved to, without
 * starting a PBX, API, or DB process.
 */
function createFakeVoiceDb() {
  const routeProfiles = new Map<
    string,
    {
      profileId: string;
      version: number;
      recordingPolicy?: unknown;
    }
  >();
  routeProfiles.set(
    `${DEFAULT_ROUTE_PROFILE_ID}:${DEFAULT_ROUTE_PROFILE_VERSION}`,
    {
      profileId: DEFAULT_ROUTE_PROFILE_ID,
      version: DEFAULT_ROUTE_PROFILE_VERSION,
    },
  );
  const crmCalls = new Map<string, Record<string, unknown>>();
  const sessions = new Map<string, FakeSessionRow>();
  const ledger = new Map<string, FakeLedgerRow>();
  const scopedFlags = new Map<string, boolean>();
  const legs = new Map<
    string,
    {
      leg_id: string;
      voice_session_id: string;
      active: boolean;
    }
  >();
  const pairKey = (a: string, b: string) => `${a}:${b}`;

  const query = async (sql: string, values: unknown[] = []) => {
    const text = sql.replace(/\s+/g, " ").trim();

    if (text.startsWith("SELECT profile.recording_policy")) {
      const [sessionId] = values;
      const session = [...sessions.values()].find(
        (row) => row.voice_session_id === sessionId,
      );
      const row =
        session &&
        routeProfiles.get(
          `${session.route_profile_id}:${session.route_profile_version}`,
        );
      return {
        rows: row ? [{ recording_policy: row.recordingPolicy }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    // Existing admission cases explicitly use an authorized shared no-stop
    // fixture. Supports independent global (`voice.admissionStopped`) and
    // scoped brand/line (`voice.killSwitch.*`) FOR SHARE queries.
    if (
      text.startsWith("SELECT") &&
      text.includes("FROM admin.feature_flags")
    ) {
      expect(text).toContain("tenant_id IS NULL FOR SHARE");
      if (text.includes("flag_key = ANY($1::text[])")) {
        expect(values).toHaveLength(1);
        expect(Array.isArray(values[0])).toBe(true);
        const keys = values[0] as string[];
        for (const key of keys) {
          expect(key.startsWith("voice.killSwitch.")).toBe(true);
        }
        const rows = keys
          .filter((key) => scopedFlags.has(key))
          .map((key) => ({ flag_key: key, enabled: scopedFlags.get(key)! }));
        return { rows, rowCount: rows.length };
      }
      expect(values).toEqual(["voice.admissionStopped"]);
      return { rows: [{ enabled: false }], rowCount: 1 };
    }

    if (
      text.startsWith("SELECT") &&
      text.includes("FROM voice.route_profile")
    ) {
      const [profileId, version] = values as [string, number];
      const row = routeProfiles.get(`${profileId}:${version}`);
      return {
        rows: row ? [{ profile_id: row.profileId, version: row.version }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (text.startsWith("SELECT c.record FROM crm.phase1_call_sessions")) {
      const record = [...crmCalls.values()].find(
        (row) => row.voiceSessionId === values[0],
      );
      return { rows: record ? [{ record }] : [], rowCount: record ? 1 : 0 };
    }

    if (text.startsWith("INSERT INTO crm.phase1_call_sessions")) {
      const [callId, recordJson] = values as [string, string];
      if (crmCalls.has(callId)) {
        return { rows: [], rowCount: 0 };
      }
      crmCalls.set(callId, JSON.parse(recordJson));
      return { rows: [{ call_id: callId }], rowCount: 1 };
    }

    if (text.startsWith("UPDATE crm.phase1_call_sessions")) {
      const [callId, sessionId] = values as [string, string];
      const record = crmCalls.get(callId);
      if (record) record.voiceSessionId = sessionId;
      return { rows: [], rowCount: record ? 1 : 0 };
    }

    if (text.startsWith("DELETE FROM crm.phase1_call_sessions")) {
      const [callId] = values as [string];
      const existed = crmCalls.delete(callId);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }

    if (
      text.startsWith("SELECT") &&
      text.includes("FROM voice.call_admission")
    ) {
      const [providerAccountId, providerCallId] = values as [string, string];
      const row = ledger.get(pairKey(providerAccountId, providerCallId));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    if (text.startsWith("INSERT INTO voice.session")) {
      const [
        voiceSessionId,
        callId,
        providerAccountId,
        providerCallId,
        resourceScopeId,
        lineBindingId,
        routeProfileId,
        routeProfileVersion,
      ] = values as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        number,
      ];
      const key = pairKey(providerAccountId, providerCallId);
      if (sessions.has(key)) return { rows: [], rowCount: 0 };
      const row: FakeSessionRow = {
        voice_session_id: voiceSessionId,
        call_id: callId,
        provider_account_id: providerAccountId,
        provider_call_id: providerCallId,
        resource_scope_id: resourceScopeId,
        line_binding_id: lineBindingId,
        route_profile_id: routeProfileId,
        route_profile_version: routeProfileVersion,
        lease_epoch: 0,
      };
      sessions.set(key, row);
      return { rows: [row], rowCount: 1 };
    }

    if (text.startsWith("SELECT") && text.includes("FROM voice.session")) {
      const [providerAccountId, providerCallId] = values as [string, string];
      const row = sessions.get(pairKey(providerAccountId, providerCallId));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    if (text.startsWith("UPDATE voice.call_admission")) {
      const [providerAccountId, providerCallId, voiceSessionId] = values as [
        string,
        string,
        string,
      ];
      const row = ledger.get(pairKey(providerAccountId, providerCallId));
      if (row) row.voice_session_id = voiceSessionId;
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    if (text.startsWith("INSERT INTO voice.call_leg")) {
      const [accountId, providerLegId, sessionId] = values as [
        string,
        string,
        string,
      ];
      const key = pairKey(accountId, providerLegId);
      if (legs.has(key)) return { rows: [], rowCount: 0 };
      const leg = {
        leg_id: randomUUID(),
        voice_session_id: sessionId,
        active: true,
      };
      legs.set(key, leg);
      return { rows: [{ leg_id: leg.leg_id }], rowCount: 1 };
    }

    if (text.startsWith("SELECT leg_id FROM voice.call_leg")) {
      const [accountId, providerLegId, sessionId] = values as [
        string,
        string,
        string,
      ];
      const leg = legs.get(pairKey(accountId, providerLegId));
      return leg?.active && leg.voice_session_id === sessionId
        ? { rows: [{ leg_id: leg.leg_id }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (text.startsWith("INSERT INTO voice.call_admission")) {
      const [
        admissionId,
        providerAccountId,
        providerCallId,
        lineBindingId,
        brandId,
        voiceSessionId,
      ] = values as [string, string, string, string, string, string];
      const key = pairKey(providerAccountId, providerCallId);
      if (ledger.has(key)) return { rows: [], rowCount: 0 };
      ledger.set(key, {
        admission_id: admissionId,
        provider_account_id: providerAccountId,
        provider_call_id: providerCallId,
        line_binding_id: lineBindingId,
        brand_id: brandId,
        outcome: "admitted",
        voice_session_id: voiceSessionId,
      });
      return { rows: [{ admission_id: admissionId }], rowCount: 1 };
    }

    throw new Error(`createFakeVoiceDb: unhandled SQL: ${text}`);
  };

  return {
    query,
    routeProfiles,
    crmCalls,
    sessions,
    ledger,
    legs,
    scopedFlags,
  };
}

type FakeVoiceDb = ReturnType<typeof createFakeVoiceDb>;

function fakeRepository(overrides: {
  bindings?: VoiceLineBindingRecord[];
  resourceScope?: VoiceResourceScopeRecord | null;
  db?: FakeVoiceDb;
}): Pick<
  VoiceBookingRepository,
  | "findEnabledLineBindings"
  | "findActiveResourceScopeForBrand"
  | "withTransaction"
> & { db: FakeVoiceDb } {
  const db = overrides.db ?? createFakeVoiceDb();
  return {
    db,
    findEnabledLineBindings: vi.fn(async () => overrides.bindings ?? []),
    findActiveResourceScopeForBrand: vi.fn(
      async () => overrides.resourceScope ?? null,
    ),
    withTransaction: (async (
      work: (tx: { query: typeof db.query }) => Promise<unknown>,
    ) =>
      work({ query: db.query })) as VoiceBookingRepository["withTransaction"],
  };
}

/** Real `VoiceCapabilityService` (not a fake) -- `VoicePbxAdmissionService`
 * must leave admission holding a capability the existing issuer/guard pair
 * actually verifies, so the issuer under test here must be the real one,
 * not a stand-in. It has no DB/constructor dependency of its own. */
const capabilityIssuer = new VoiceCapabilityService();

const LINE_BINDING: VoiceLineBindingRecord = {
  lineBindingId: "lb-1",
  providerAccountId: "carrier-trunk",
  dnis: "0288001000",
  brandId: "brand-1",
  operatingProfileId: "profile-1",
  queueId: null,
  enabled: true,
  version: 1,
};

const RESOURCE_SCOPE: VoiceResourceScopeRecord = {
  scopeId: "22222222-2222-4222-8222-222222222222",
  brandId: "brand-1",
  operatingUnitId: null,
  runtimeMapping: {},
  grantedBy: "ops",
  status: "active",
  version: 1,
};

describe("UV-PBX-002: VoicePbxAdmissionService (API-side admission + call-authority issuance)", () => {
  beforeAll(() => {
    process.env.JWT_SECRET = "uv-pbx-002-unit-test-secret-at-least-32-chars!";
  });

  function stasisFixture(caller: string) {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const repo = repository as unknown as VoiceBookingRepository;
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repo),
      repo,
      capabilityIssuer,
    );
    const api = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      capabilityIssuer,
      undefined,
      undefined,
      repo,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      service,
    );
    const client = new VoiceApiClient(
      {
        baseUrl: "https://voice.invalid",
        fetchImpl: async (url, init) => {
          const headers = new Headers(init?.headers);
          const result = await api.admitPbxCall(
            systemIdentity("ari-controller-1"),
            JSON.parse(String(init?.body)),
            undefined,
            headers.get("idempotency-key") ?? undefined,
          );
          expect(
            [String(url), ...headers.values(), JSON.stringify(result)].some(
              (value) => value.includes(caller),
            ),
          ).toBe(false);
          return Response.json(result);
        },
      },
      { getToken: async () => "fixture-workload" },
    );
    const ari = new FakeAriClient();
    const controller = new StasisCallController(
      ari,
      { admitCall: (request) => client.admitPbxCall(request) },
      CONTROLLER_OPTIONS,
    );
    const sessions = new VoiceSessionRepository({
      isEnabled: () => true,
      query: repository.db.query,
    } as never);
    return { repository, sessions, ari, controller };
  }

  it("carries the Stasis caller through PBX admission to a confirmed booking", async () => {
    const caller = "+12025550123";
    const { repository, sessions, ari, controller } = stasisFixture(caller);
    const start = inboundStasisStart("chan-book", LINE_BINDING.dnis, caller);
    start.channel.caller = { number: "+12025550124" };
    await controller.handleEvent(start);
    expect(ari.calls).toContain("answer:chan-book");
    const session = repository.db.sessions.get("carrier-trunk:chan-book")!;
    // Exercise the caller-number check in the formal domain, which runs when
    // the booking is confirmed. Location, qualification and storage are
    // doubles; r03-caller-number-admission covers them against PostgreSQL.
    const stop = { address: { address: "fixture", lat: 25, lng: 121 } };
    const qualifyResolved = vi.fn(async (_sessionId, input) => ({
      bookingRequirements: input.requirements,
      bookingQualification: {
        pickup: stop,
        dropoff: stop,
        timingMode: "on_demand",
        serviceProductCode: "taxi_realtime",
      },
    }));
    const createVoiceOrder = vi.fn(async (order) => order);
    const proposals = new Map<string, Record<string, unknown>>();
    const ports = new VoiceDomainToolPorts(
      {} as never,
      undefined,
      undefined,
      {
        sessions: {} as never,
        sessionRepository: sessions,
        contacts: {} as never,
        repository: {
          findSessionById: async (id: string) => ({ voiceSessionId: id }),
          findResourceScopeById: async () => RESOURCE_SCOPE,
          findResolvedLocationByRef: async () => stop,
          createOrGetTaskIntent: async (input: object) => ({
            ...input,
            intentId: "intent",
            status: "open",
          }),
          createProposal: async (input: { proposalRef: string }) => {
            proposals.set(input.proposalRef, input);
            return input;
          },
          findProposalByRef: async (ref: string) => proposals.get(ref) ?? null,
          bindIntentResource: async () => undefined,
          upsertCallResourceLink: async () => undefined,
          appendApplicationEvent: async () => undefined,
        } as never,
        drafts: { qualifyResolved } as never,
        confirmation: {
          respondToProposalConfirmation: async (input: {
            proposalRef: string;
            onConfirmed: (
              tx: unknown,
              proposal: unknown,
              confirmationId: string,
            ) => Promise<unknown>;
          }) => {
            const proposal = proposals.get(input.proposalRef);
            await input.onConfirmed(
              { query: async () => ({ rows: [], rowCount: 0 }) },
              proposal,
              "confirmation",
            );
            return { ok: true, status: "accepted", proposal };
          },
        } as never,
        credential: "fixture",
        commands: { enqueue: async () => undefined } as never,
      },
      undefined,
      undefined,
      { ownedMobility: { createVoiceOrder } as never },
    );
    const book = async (session: FakeSessionRow) => {
      const execute = (toolCall: VoiceAgentToolCall) =>
        ports.executeToolCall(toolCall, {
          claims: {
            voiceSessionId: session.voice_session_id,
            resourceScopeId: session.resource_scope_id,
          } as never,
          trustedContext: buildTrustedExecutionContext({
            voiceSessionId: session.voice_session_id,
            resourceScopeId: session.resource_scope_id,
            leaseEpoch: session.lease_epoch,
            routeProfileVersion: session.route_profile_version,
            providerCallId: session.provider_call_id,
            sessionVersion: 1,
            executionRef: randomUUID(),
          }),
          authorizedOrderIds: [],
          signal: new AbortController().signal,
        });
      const prepared = await execute({
        name: "prepare_booking",
        args: {
          pickup_location_ref: "pickup",
          dropoff_location_ref: "dropoff",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      });
      expect(prepared.outcome, prepared.error_code).toBe("ok");
      const confirmed = await execute({
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(prepared.data.proposal_ref),
          decision: "confirm",
        },
      });
      expect(JSON.stringify([prepared, confirmed]).includes(caller)).toBe(
        false,
      );
      return confirmed;
    };
    const result = await book(session);
    expect(result.outcome, result.error_code).toBe("ok");
    expect(createVoiceOrder).toHaveBeenCalledOnce();
    expect(createVoiceOrder.mock.calls[0]![0].passenger.phone === caller).toBe(
      true,
    );

    const hidden = inboundStasisStart(
      "chan-hidden",
      LINE_BINDING.dnis,
      "anonymous",
    );
    hidden.channel.caller = { number: caller };
    await controller.handleEvent(hidden);
    expect(ari.calls).toContain("answer:chan-hidden");
    const withoutPhone = await book(
      repository.db.sessions.get("carrier-trunk:chan-hidden")!,
    );
    expect(withoutPhone.error_code).toBe("IDENTITY_REQUIRED");
    expect(qualifyResolved).toHaveBeenCalledOnce();
    expect(createVoiceOrder).toHaveBeenCalledOnce();
  });

  const address = (suffix: string) => `測試路${suffix}號`;

  async function admitLocationCall({
    hidden,
    history,
    unrelatedGrant = false,
  }: {
    hidden: boolean;
    history: string;
    unrelatedGrant?: boolean;
  }) {
    const caller = "0900000001";
    const { repository, sessions, ari, controller } = stasisFixture(caller);
    await controller.handleEvent(
      inboundStasisStart(
        "chan-geo",
        LINE_BINDING.dnis,
        hidden ? "anonymous" : caller,
      ),
    );
    expect(ari.calls).toContain("answer:chan-geo");
    const row = repository.db.sessions.get("carrier-trunk:chan-geo")!;
    const session = {
      lineBindingId: row.line_binding_id,
      callId: row.call_id,
      voiceSessionId: row.voice_session_id,
      resourceScopeId: row.resource_scope_id,
      routeProfileVersion: row.route_profile_version,
      leaseEpoch: row.lease_epoch,
      providerCallId: row.provider_call_id,
      sessionVersion: 1,
      controlOwner: "ai" as const,
      dialogState: "active",
    };
    const { voiceSessionId } = session;
    expect(
      (await sessions.findAssertedCallerPhone(voiceSessionId)) ===
        (hidden ? null : caller),
    ).toBe(true);

    // Keep real authorization, aggregation and candidate selection. Only
    // substitute storage and the five same-district provider results.
    type LocationWrite = Parameters<
      VoiceBookingRepository["upsertLocationTask"]
    >[0];
    const tasks = new Map<
      string,
      LocationWrite & { resolutionVersion: number }
    >();
    const repo = {
      findSessionById: async (id: string) =>
        id === voiceSessionId ? session : null,
      findResourceScopeById: async () => RESOURCE_SCOPE,
      listCallResourceLinks: async () => [],
      listActiveIdentityGrants: async () =>
        unrelatedGrant
          ? [
              {
                voiceSessionId,
                purpose: "booking_access",
                accountVerified: true,
                allowedResourceRefs: ["another-booking"],
                revokedAt: null,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
            ]
          : [],
      findLocationTaskByRef: async (ref: string) => tasks.get(ref) ?? null,
      upsertLocationTask: async (input: LocationWrite) => {
        const saved = {
          ...input,
          resolutionVersion: (input.expectedVersion ?? 0) + 1,
        };
        tasks.set(input.locationTaskRef, saved);
        return saved;
      },
      invalidateProposalsForTask: async () => 0,
    } as unknown as VoiceBookingRepository;
    const findRecentPickupsByPhone = vi.fn(async (variants: string[]) =>
      variants.includes(caller)
        ? [
            {
              pickup: { address: address(history), lat: 25, lng: 121 },
              createdAt: new Date().toISOString(),
            },
          ]
        : [],
    );
    const geo = {
      health: () => ({
        status: "healthy",
        mode: "external",
        failClosed: false,
      }),
      search: vi.fn(async () => ({
        degraded: false,
        candidates: [..."甲乙丙丁戊"].map((suffix) => ({
          candidateId: suffix,
          displayName: address(suffix),
          address: address(suffix),
          district: "測試區",
        })),
      })),
    };
    const api = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      capabilityIssuer,
      new VoiceCapabilityGuard(capabilityIssuer, repo),
      {} as never,
      repo,
      new VoiceBookingAuthorizationService(repo),
      {} as never,
      undefined,
      geo as never,
      undefined,
      {} as never,
      sessions,
      {} as never,
      {} as never,
      new CallcenterFrequentPlacesService({
        findRecentPickupsByPhone,
      } as never),
    );
    const capability = capabilityIssuer.issue(
      systemIdentity("ari-controller-1"),
      {
        voiceSessionId,
        resourceScopeId: session.resourceScopeId,
        routeProfileVersion: session.routeProfileVersion,
        leaseEpoch: session.leaseEpoch,
        scopes: ["session_execute", "address_resolve"],
      },
    );
    async function resolve(args: ResolveLocationToolInput) {
      const { data: result } = await api.executeToolCall(
        voiceSessionId,
        { authorization: "Bearer " + capability.token },
        {
          toolCall: { name: "resolve_location", args },
          trustedContext: buildTrustedExecutionContext({
            ...session,
            executionRef: randomUUID(),
          }),
        },
      );
      expect(result.outcome, result.error_code).toBe("needs_input");
      expect(JSON.stringify(result).includes(caller)).toBe(false);
      return result.data;
    }
    return { resolve, geo, findRecentPickupsByPhone };
  }

  describe.each(["pickup", "dropoff"] as const)(
    "%s location hints after admission",
    (field) => {
      it.each([
        { scenario: "anonymous", hidden: true, history: "丁" },
        { scenario: "unmatched history", hidden: false, history: "己" },
        { scenario: "fourth candidate", hidden: false, history: "丁" },
        { scenario: "fifth candidate", hidden: false, history: "戊" },
        {
          scenario: "a grant for another booking",
          hidden: false,
          history: "丁",
          unrelatedGrant: true,
        },
      ])(
        "uses only current search and refine clues with $scenario",
        async (scenario) => {
          const { resolve, geo, findRecentPickupsByPhone } =
            await admitLocationCall(scenario);
          const description = "測試路";
          const search = await resolve({ mode: "search", field, description });
          const refine = await resolve({
            mode: "refine",
            field,
            description,
            location_task_ref: String(search.location_task_ref),
            expected_resolution_version: Number(search.resolution_version),
            clue_updates: [{ op: "set", field: "locality", value: "測試區" }],
          });
          for (const [mode, result] of Object.entries({ search, refine })) {
            expect
              .soft(result.candidates, mode)
              .toMatchObject(
                [..."甲乙丙"].map((suffix) => ({ label: address(suffix) })),
              );
            expect
              .soft(result.discriminating_questions, mode)
              .toEqual([
                expect.stringContaining("測試路甲號／測試路乙號／測試路丙號"),
              ]);
            expect
              .soft(/測試路[丁戊]號/.test(JSON.stringify(result)), mode)
              .toBe(false);
          }
          // A caller can still identify a lower-ranked result on this call.
          const explicit = await resolve({
            mode: "refine",
            field,
            description,
            location_task_ref: String(refine.location_task_ref),
            expected_resolution_version: Number(refine.resolution_version),
            clue_updates: [
              {
                op: "set",
                field: "entrance_description",
                value: address("戊"),
              },
            ],
          });
          expect(explicit.candidates).toMatchObject([
            { label: address("戊") },
            { label: address("甲") },
            { label: address("乙") },
          ]);
          expect(geo.search).toHaveBeenCalledTimes(3);
          expect(findRecentPickupsByPhone.mock.calls.length).toBe(0);
        },
      );
    },
  );

  it("keeps the first caller assertion, including unknown, across replicas and changed retries", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const repo = repository as unknown as VoiceBookingRepository;
    const scope = new VoiceLineScopeService(repo);
    const resolve = vi.spyOn(scope, "resolveLineScope");
    const replica = () =>
      new VoicePbxAdmissionService(scope, repo, capabilityIssuer);
    const sessions = new VoiceSessionRepository({
      isEnabled: () => true,
      query: repository.db.query,
    } as never);
    const line = {
      providerAccountId: LINE_BINDING.providerAccountId,
      dnis: LINE_BINDING.dnis,
    };
    const first = "0900000001";
    const second = "+12025550123";
    const invalid = [
      undefined,
      null,
      12345678,
      [first],
      { number: first },
      "",
      "   ",
      "anonymous",
      "withheld",
      "private",
      "unknown",
      "0000000000",
      "+0123456789",
      "1".repeat(7),
      "1".repeat(16),
      "12-345678",
      "12345678\n",
      "tel:" + first,
    ];
    for (const phone of [...invalid, first, second]) {
      const call = { ...line, providerCallId: randomUUID() };
      // A missing property is the original worker wire shape. Other JSON
      // types exercise the API independently of the worker's validation.
      const input =
        phone === undefined ? call : { ...call, assertedCallerPhone: phone };
      const admitted = await replica().admitCall(
        systemIdentity("ari-controller-1"),
        input as Parameters<VoicePbxAdmissionService["admitCall"]>[1],
      );
      const expected = phone === first || phone === second ? phone : null;
      const retry = await replica().admitCall(
        systemIdentity("ari-controller-2"),
        {
          ...call,
          assertedCallerPhone: phone === second ? first : second,
        },
      );
      expect(retry.sessionId).toBe(admitted.sessionId);
      expect(retry.brandId).toBe(LINE_BINDING.brandId);
      expect(retry.lineBindingId).toBe(LINE_BINDING.lineBindingId);
      expect(
        (await sessions.findAssertedCallerPhone(retry.sessionId)) === expected,
      ).toBe(true);
    }
    expect(resolve).toHaveBeenCalledTimes((invalid.length + 2) * 2);
    expect(
      resolve.mock.calls.every(
        ([arg]) =>
          Object.keys(arg).length === 2 &&
          arg.dnis === line.dnis &&
          arg.providerAccountId === line.providerAccountId,
      ),
    ).toBe(true);
    expect(repository.db.sessions.size).toBe(invalid.length + 2);
    expect(repository.db.crmCalls.size).toBe(repository.db.sessions.size);
    expect(repository.db.ledger.size).toBe(repository.db.sessions.size);
  });

  it("admits a normal inbound call entry point: resolves line scope and mints an 'admit' token that verifies back to the same session", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    const result = await service.admitCall(systemIdentity("ari-controller-1"), {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-1",
    });

    expect(result.sessionId).toBeTruthy();
    expect(result.callAuthorityToken).toBeTruthy();
    expect(result.epoch).toBe(1);
    expect(result.lineBindingId).toBe("lb-1");
    expect(result.brandId).toBe("brand-1");

    const claims = service.verifyCallAuthorityToken(
      result.callAuthorityToken,
      "admit",
    );
    expect(claims.sessionId).toBe(result.sessionId);
    expect(claims.principalId).toBe("ari-controller-1");
    expect(claims.epoch).toBe(1);

    // The returned sessionId must be the real, durable `voice.session` row
    // id -- never the internal `voice.call_admission` ledger row's own
    // `admissionId`, which `VoiceSessionService` rejects as
    // `VOICE_SESSION_NOT_OWNER` the moment anything tries to read a real
    // session by it (Codex review 788828cc3210, finding 1).
    const ledgerRow = repository.db.ledger.get("carrier-trunk:chan-1");
    expect(ledgerRow).toBeTruthy();
    expect(ledgerRow!.voice_session_id).toBe(result.sessionId);
    expect(ledgerRow!.admission_id).not.toBe(result.sessionId);

    const sessionRow = repository.db.sessions.get("carrier-trunk:chan-1");
    expect(sessionRow).toBeTruthy();
    expect(sessionRow!.voice_session_id).toBe(result.sessionId);
    expect(sessionRow!.resource_scope_id).toBe(
      "22222222-2222-4222-8222-222222222222",
    );
    expect(sessionRow!.line_binding_id).toBe("lb-1");

    // `deriveCallId` hashes the whole (providerAccountId, providerCallId)
    // tuple (Codex review f057a2b93ef5, finding 2) -- never a truncated
    // concatenation two legally distinct tuples could collide on.
    const expectedCallId = createHash("sha256")
      .update("carrier-trunk\u0000chan-1")
      .digest("hex");
    const crmCall = repository.db.crmCalls.get(expectedCallId);
    expect(crmCall).toBeTruthy();
    expect((crmCall as any).voiceSessionId).toBe(result.sessionId);

    // SD §4.2 stage 2: a normal PBX call must leave admission holding the
    // same `voice-tool-gateway` capability the existing issuer/guard pair
    // actually verifies, bound to this call's real canonical session/scope
    // (Codex review f057a2b93ef5, finding 3).
    expect(result.lineCapability?.token).toBeTruthy();
    const capabilityClaims = capabilityIssuer.verify(
      result.lineCapability.token,
    );
    expect(capabilityClaims.voiceSessionId).toBe(result.sessionId);
    expect(capabilityClaims.resourceScopeId).toBe(
      "22222222-2222-4222-8222-222222222222",
    );
    expect(capabilityClaims.routeProfileVersion).toBe(
      DEFAULT_ROUTE_PROFILE_VERSION,
    );
    expect(capabilityClaims.leaseEpoch).toBe(0);
    expect(capabilityClaims.scopes).toContain("session_execute");
  });

  it("enforces independent scoped brand/line kill-switch deny, revocation, and re-allow with FOR SHARE reads", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    repository.db.scopedFlags.set("voice.killSwitch.brand.brand-1", true);
    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-scoped-denied",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_STOPPED" });
    expect(repository.db.sessions.size).toBe(0);

    repository.db.scopedFlags.set("voice.killSwitch.brand.brand-1", false);
    const admitted = await service.admitCall(
      systemIdentity("ari-controller-1"),
      {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-scoped-restored",
      },
    );
    expect(admitted.sessionId).toBeTruthy();
    expect(admitted.brandId).toBe("brand-1");
  });

  it("fails closed on an unbound DID (fake/unknown DID) -- never mints a token", async () => {
    const repository = fakeRepository({ bindings: [] });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0000000000",
        providerCallId: "chan-1",
        assertedCallerPhone: "+12025550123",
      }),
    ).rejects.toMatchObject({ code: "VOICE_LINE_NOT_BOUND" });
  });

  it("fails closed on a cross-tenant DID (binding resolves but no active resource scope for that brand)", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: null,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-1",
        assertedCallerPhone: "+12025550123",
      }),
    ).rejects.toMatchObject({ code: "VOICE_SCOPE_DENIED" });
  });

  it("fails closed on an ambiguous DID (more than one active binding) rather than guessing", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING, { ...LINE_BINDING, lineBindingId: "lb-2" }],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-1",
        assertedCallerPhone: "+12025550123",
      }),
    ).rejects.toMatchObject({ code: "VOICE_LINE_NOT_BOUND" });
  });

  it("rejects a non-system (unknown peer) actor outright, without ever calling line-scope resolution", async () => {
    const findEnabledLineBindings = vi.fn(async () => [LINE_BINDING]);
    const repository = {
      findEnabledLineBindings,
      findActiveResourceScopeForBrand: vi.fn(async () => RESOURCE_SCOPE),
    };
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    await expect(
      service.admitCall(
        {
          ...systemIdentity("someone"),
          actorType: "driver",
        } as unknown as BootstrapRequestIdentity,
        {
          providerAccountId: "carrier-trunk",
          dnis: "0288001000",
          providerCallId: "chan-1",
        },
      ),
    ).rejects.toMatchObject({ code: "VOICE_PBX_INVALID_ACTOR" });
    expect(findEnabledLineBindings).not.toHaveBeenCalled();
  });

  it("rejects a token presented for the wrong operation, even though it is genuine and unexpired (operation-scoping)", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );
    const result = await service.admitCall(systemIdentity("ari-controller-1"), {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-1",
    });

    expect(() =>
      service.verifyCallAuthorityToken(result.callAuthorityToken, "finalize"),
    ).toThrow(ApiRequestError);
    try {
      service.verifyCallAuthorityToken(result.callAuthorityToken, "finalize");
      throw new Error("expected rejection");
    } catch (err) {
      expect((err as ApiRequestError).code).toBe(
        "VOICE_PBX_CALL_AUTHORITY_OPERATION_MISMATCH",
      );
    }
  });

  it("rejects a tampered token (bit-flipped signature) and a replayed-but-garbage string", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );
    const result = await service.admitCall(systemIdentity("ari-controller-1"), {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-1",
    });

    const tampered = result.callAuthorityToken.slice(0, -2) + "zz";
    expect(() => service.verifyCallAuthorityToken(tampered, "admit")).toThrow(
      ApiRequestError,
    );
    expect(() =>
      service.verifyCallAuthorityToken("not-a-jwt-at-all", "admit"),
    ).toThrow(ApiRequestError);
  });

  it("resolves a retried admission of the exact same provider call to the SAME session id, even across two separate service instances", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const repo = repository as unknown as VoiceBookingRepository;
    const first = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repo),
      repo,
      capabilityIssuer,
    );
    const second = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repo),
      repo,
      capabilityIssuer,
    );

    const admission = {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-same-call",
    };
    const firstResult = await first.admitCall(
      systemIdentity("ari-controller-1"),
      admission,
    );
    const secondResult = await second.admitCall(
      systemIdentity("ari-controller-1"),
      admission,
    );

    expect(secondResult.sessionId).toBe(firstResult.sessionId);
    expect(firstResult.carrierLegId).toBeTruthy();
    expect(secondResult.carrierLegId).toBe(firstResult.carrierLegId);
  });

  it.each(["foreign session", "retired leg"])(
    "preserves ordinary admission without using a %s recording leg",
    async (conflict) => {
      const db = createFakeVoiceDb();
      const repository = fakeRepository({
        bindings: [LINE_BINDING],
        resourceScope: RESOURCE_SCOPE,
        db,
      });
      const service = new VoicePbxAdmissionService(
        new VoiceLineScopeService(
          repository as unknown as VoiceBookingRepository,
        ),
        repository as unknown as VoiceBookingRepository,
        capabilityIssuer,
      );
      const request = {
        providerAccountId: "carrier-trunk",
        providerCallId: "leg-conflict",
        dnis: "0288001000",
      };
      const first = await service.admitCall(
        systemIdentity("ari-controller-1"),
        request,
      );
      const leg = db.legs.get("carrier-trunk:leg-conflict")!;
      if (conflict === "foreign session")
        leg.voice_session_id = "unrelated-session";
      else leg.active = false;
      const retried = await service.admitCall(
        systemIdentity("ari-controller-1"),
        request,
      );

      expect(retried.sessionId).toBe(first.sessionId);
      expect(retried.carrierLegId).toBeUndefined();
      expect(db.legs.get("carrier-trunk:leg-conflict")).toBe(leg);
      expect(
        service.verifyCallAuthorityToken(retried.callAuthorityToken, "admit")
          .scope,
      ).toBeUndefined();
    },
  );

  it("fails closed on an existing ledger row that already recorded a non-admitted outcome (e.g. a kill-switch/queue 'overflow') for this exact call -- never mints a token", async () => {
    const db = createFakeVoiceDb();
    db.ledger.set("carrier-trunk:chan-overflowed", {
      admission_id: "admission-preexisting",
      provider_account_id: "carrier-trunk",
      provider_call_id: "chan-overflowed",
      line_binding_id: "lb-1",
      brand_id: "brand-1",
      outcome: "overflow",
      voice_session_id: null,
    });
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
      db,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-overflowed",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_NOT_ADMITTED" });

    // Never minted a session for a call the ledger already said was not admitted.
    expect(db.sessions.size).toBe(0);
  });

  it("fails closed on an existing 'admitted' ledger row recorded under a DIFFERENT line/tenant scope than the one currently resolved -- a stale/mismatched ledger record is never reinterpreted as authority", async () => {
    const db = createFakeVoiceDb();
    db.ledger.set("carrier-trunk:chan-rebound", {
      admission_id: "admission-preexisting",
      provider_account_id: "carrier-trunk",
      provider_call_id: "chan-rebound",
      line_binding_id: "lb-stale",
      brand_id: "brand-stale",
      outcome: "admitted",
      voice_session_id: null,
    });
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
      db,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-rebound",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_SCOPE_MISMATCH" });

    expect(db.sessions.size).toBe(0);
  });

  it("fails closed when a concurrent writer (e.g. a kill-switch/queue 'overflow' decision) commits the admission ledger row for this exact call AFTER this admission's own ledger lookup found nothing -- never issues authority just because this call's own ledger insert lost that race (Codex review f057a2b93ef5, finding 1)", async () => {
    const db = createFakeVoiceDb();
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
      db,
    });
    const realQuery = db.query;
    let ledgerInsertAttempted = false;
    db.query = async (sql: string, values: unknown[] = []) => {
      const text = sql.replace(/\s+/g, " ").trim();
      if (
        text.startsWith("INSERT INTO voice.call_admission") &&
        !ledgerInsertAttempted
      ) {
        ledgerInsertAttempted = true;
        // Simulates `VoicePolicyService`'s own kill-switch/queue-admission
        // path writing this exact ledger row directly, outside this
        // transaction, in the window between this admission's own
        // `lockLedgerRow` (which found nothing) and this insert.
        db.ledger.set("carrier-trunk:chan-race", {
          admission_id: "admission-race-winner",
          provider_account_id: "carrier-trunk",
          provider_call_id: "chan-race",
          line_binding_id: "lb-1",
          brand_id: "brand-1",
          outcome: "overflow",
          voice_session_id: null,
        });
      }
      return realQuery(sql, values);
    };
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-race",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ADMISSION_NOT_ADMITTED" });

    expect(ledgerInsertAttempted).toBe(true);
    // The winning row's own outcome must govern, completely unmutated --
    // this service must never flip it to 'admitted' or attach a session.
    expect(db.ledger.get("carrier-trunk:chan-race")).toMatchObject({
      outcome: "overflow",
      voice_session_id: null,
    });
  });

  it("fails closed when the configured route profile (profileId, version) was never durably published -- never auto-publishes an empty placeholder to admit a new call (Codex review f057a2b93ef5, finding 4)", async () => {
    const db = createFakeVoiceDb();
    db.routeProfiles.clear();
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
      db,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-no-profile",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_ROUTE_PROFILE_NOT_PUBLISHED" });

    expect(db.routeProfiles.size).toBe(0);
    expect(db.sessions.size).toBe(0);
  });

  it("keeps the original profile's policy on replay and gives neither policy a recording grant", async () => {
    const db = createFakeVoiceDb();
    const nextProfileId = "00000000-0000-4000-8000-000000000002";
    db.routeProfiles.set(`${nextProfileId}:${DEFAULT_ROUTE_PROFILE_VERSION}`, {
      profileId: nextProfileId,
      version: DEFAULT_ROUTE_PROFILE_VERSION,
      recordingPolicy: {
        enabled: true,
        consentEvidenceRef: "fixture-policy-approval",
        disclosureTextVersion: "fixture-v1",
        scope: {
          brandIds: ["brand-1"],
          providerAccountIds: ["carrier-trunk"],
          lineBindingIds: ["lb-1"],
        },
        effectiveFrom: "2020-01-01T00:00:00.000Z",
        expiresAt: null,
      },
    });
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
      db,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );
    const identity = systemIdentity("ari-controller-1");
    const call = {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-pinned",
    };
    const previous = await service.admitCall(identity, call);
    vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", nextProfileId);
    try {
      const replayed = await service.admitCall(identity, call);
      const next = await service.admitCall(identity, {
        ...call,
        providerCallId: "chan-new-profile",
      });
      expect(replayed).toMatchObject({
        sessionId: previous.sessionId,
        recordingEligible: false,
      });
      expect(next.recordingEligible).toBe(true);
      expect(
        service.verifyCallAuthorityToken(replayed.callAuthorityToken, "admit")
          .scope,
      ).toBeUndefined();
      expect(
        service.verifyCallAuthorityToken(next.callAuthorityToken, "admit")
          .scope,
      ).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("recovers an older ledger row (admitted, no session link yet) by reusing its ALREADY-EXISTING voice.session row's own call_id/route profile/lease exactly as they are -- never derives or links a second CRM call to the same session (Codex review 778541e446c8, finding 1)", async () => {
    const db = createFakeVoiceDb();
    const existingSessionId = "11111111-1111-4111-8111-111111111111";
    const legacyCallId = "legacy-crm-call-pre-ledger-link";
    // A `voice.session` row already exists for this call (e.g. created by
    // an earlier candidate before this service linked the ledger to it),
    // pinned to a route profile version/lease epoch that must survive
    // untouched -- never silently reset to whatever is configured now.
    db.sessions.set("carrier-trunk:chan-legacy", {
      voice_session_id: existingSessionId,
      call_id: legacyCallId,
      provider_account_id: "carrier-trunk",
      provider_call_id: "chan-legacy",
      resource_scope_id: "22222222-2222-4222-8222-222222222222",
      line_binding_id: "lb-1",
      route_profile_id: DEFAULT_ROUTE_PROFILE_ID,
      route_profile_version: 7,
      lease_epoch: 3,
    });
    db.crmCalls.set(legacyCallId, {
      callId: legacyCallId,
      voiceSessionId: null,
    });
    db.ledger.set("carrier-trunk:chan-legacy", {
      admission_id: "admission-legacy",
      provider_account_id: "carrier-trunk",
      provider_call_id: "chan-legacy",
      line_binding_id: "lb-1",
      brand_id: "brand-1",
      outcome: "admitted",
      voice_session_id: null,
    });
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
      db,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    const result = await service.admitCall(systemIdentity("ari-controller-1"), {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-legacy",
    });

    expect(result.sessionId).toBe(existingSessionId);
    // Never derived a fresh call_id and inserted a second, competing CRM
    // call row for this session -- only the original row is touched.
    expect(db.crmCalls.size).toBe(1);
    expect((db.crmCalls.get(legacyCallId) as any)?.voiceSessionId).toBe(
      existingSessionId,
    );
    expect(db.ledger.get("carrier-trunk:chan-legacy")?.voice_session_id).toBe(
      existingSessionId,
    );

    // The already-pinned route profile version/lease epoch must survive
    // unchanged in the capability this call leaves admission holding.
    const capabilityClaims = capabilityIssuer.verify(
      result.lineCapability.token,
    );
    expect(capabilityClaims.routeProfileVersion).toBe(7);
    expect(capabilityClaims.leaseEpoch).toBe(3);
  });

  it("cleans up the provisional CRM row it speculatively created when a concurrent voice.session insert loses the race to an already-existing row created under a DIFFERENT call_id (e.g. an older call-id derivation scheme) -- never leaves two CRM rows competing over one session (Codex review c94a1144f follow-up)", async () => {
    const db = createFakeVoiceDb();
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
      db,
    });
    const realQuery = db.query;
    const winningSessionId = "33333333-3333-4333-8333-333333333333";
    const winningCallId = "legacy-call-id-scheme-call-id";
    let sessionInsertAttempted = false;
    db.query = async (sql: string, values: unknown[] = []) => {
      const text = sql.replace(/\s+/g, " ").trim();
      if (
        text.startsWith("INSERT INTO voice.session") &&
        !sessionInsertAttempted
      ) {
        sessionInsertAttempted = true;
        // Simulates a concurrent admission for this exact tuple winning
        // the voice.session insert first, under a call_id this process's
        // own `deriveCallId` does not compute right now.
        db.sessions.set("carrier-trunk:chan-concurrent", {
          voice_session_id: winningSessionId,
          call_id: winningCallId,
          provider_account_id: "carrier-trunk",
          provider_call_id: "chan-concurrent",
          resource_scope_id: "22222222-2222-4222-8222-222222222222",
          line_binding_id: "lb-1",
          route_profile_id: DEFAULT_ROUTE_PROFILE_ID,
          route_profile_version: DEFAULT_ROUTE_PROFILE_VERSION,
          lease_epoch: 0,
        });
        db.crmCalls.set(winningCallId, {
          callId: winningCallId,
          voiceSessionId: winningSessionId,
        });
      }
      return realQuery(sql, values);
    };
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    const result = await service.admitCall(systemIdentity("ari-controller-1"), {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-concurrent",
    });

    expect(result.sessionId).toBe(winningSessionId);
    expect(sessionInsertAttempted).toBe(true);
    // The provisional CRM row `ensureCrmCallRow` created for OUR
    // `deriveCallId` output before discovering the conflict must be
    // removed -- only the real winner's own call_id row survives.
    expect(db.crmCalls.size).toBe(1);
    expect(db.crmCalls.has(winningCallId)).toBe(true);
  });

  it("never deletes a pre-existing CRM row at the derived call_id that this transaction did not itself create, even when the voice.session insert then loses its own race to a different call_id (Codex review aa58eeac9ecd, finding 1 follow-up)", async () => {
    const db = createFakeVoiceDb();
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
      db,
    });
    const derivedCallId = createHash("sha256")
      .update("carrier-trunk\u0000chan-preexisting-crm")
      .digest("hex");
    // A CRM row at the EXACT call_id this admission will derive already
    // exists before this transaction starts, for some unrelated reason --
    // `ensureCrmCallRow`'s own INSERT therefore hits ON CONFLICT DO
    // NOTHING, never creating it itself.
    db.crmCalls.set(derivedCallId, {
      callId: derivedCallId,
      voiceSessionId: null,
      preexisting: true,
    });
    const winningSessionId = "44444444-4444-4444-8444-444444444444";
    const winningCallId = "legacy-call-id-scheme-call-id-2";
    const realQuery = db.query;
    let sessionInsertAttempted = false;
    db.query = async (sql: string, values: unknown[] = []) => {
      const text = sql.replace(/\s+/g, " ").trim();
      if (
        text.startsWith("INSERT INTO voice.session") &&
        !sessionInsertAttempted
      ) {
        sessionInsertAttempted = true;
        db.sessions.set("carrier-trunk:chan-preexisting-crm", {
          voice_session_id: winningSessionId,
          call_id: winningCallId,
          provider_account_id: "carrier-trunk",
          provider_call_id: "chan-preexisting-crm",
          resource_scope_id: "22222222-2222-4222-8222-222222222222",
          line_binding_id: "lb-1",
          route_profile_id: DEFAULT_ROUTE_PROFILE_ID,
          route_profile_version: DEFAULT_ROUTE_PROFILE_VERSION,
          lease_epoch: 0,
        });
        db.crmCalls.set(winningCallId, {
          callId: winningCallId,
          voiceSessionId: winningSessionId,
        });
      }
      return realQuery(sql, values);
    };
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    const result = await service.admitCall(systemIdentity("ari-controller-1"), {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-preexisting-crm",
    });

    expect(result.sessionId).toBe(winningSessionId);
    expect(sessionInsertAttempted).toBe(true);
    // The pre-existing row this transaction never created must survive
    // untouched, alongside the real winner's own CRM row.
    expect(db.crmCalls.has(derivedCallId)).toBe(true);
    expect((db.crmCalls.get(derivedCallId) as any)?.preexisting).toBe(true);
    expect(db.crmCalls.has(winningCallId)).toBe(true);
  });

  it("rejects a system workload that lacks the voice:capability:issue scope, without ever calling line-scope resolution", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(
        repository as unknown as VoiceBookingRepository,
      ),
      repository as unknown as VoiceBookingRepository,
      capabilityIssuer,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1", []), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-1",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_INVALID_ACTOR" });
    expect(repository.findEnabledLineBindings).not.toHaveBeenCalled();
  });
});

/** Minimal fake ARI backend. Every call is recorded in order so tests can
 * assert the exact Stasis/bridge/ExternalMedia lifecycle sequence a
 * synthetic event stream should drive -- this is the only thing standing
 * in for a real Asterisk HTTP server here. */
class FakeAriClient implements AriClient {
  readonly calls: string[] = [];
  readonly hungUp: string[] = [];
  readonly bridgeMembership = new Map<string, Set<string>>();
  private nextExternalMediaChannelId = 1;
  failExternalMediaCreation = false;
  omitConnectionIdVar = false;
  /** Fired synchronously with the about-to-be-returned channel, before
   * `createExternalMediaChannel` itself resolves -- lets a test simulate
   * an ARI event arriving while this call is still in flight. */
  onBeforeExternalMediaResponds?: (channel: AriChannel) => void;

  /** Lets a test hold `answerChannel` open for a specific channel id until
   * it resolves this gate -- simulates a hangup/StasisEnd racing in while
   * this call's own `answerChannel` is still pending. Consumed (cleared)
   * the first time it matches, so a later, unrelated call reusing the
   * same channel id is never gated by a stale test setup. */
  answerChannelGate?: { channelId: string; promise: Promise<void> };

  async answerChannel(channelId: string): Promise<void> {
    this.calls.push(`answer:${channelId}`);
    if (this.answerChannelGate?.channelId === channelId) {
      const gate = this.answerChannelGate;
      delete this.answerChannelGate;
      await gate.promise;
    }
  }

  async hangupChannel(channelId: string): Promise<void> {
    this.calls.push(`hangup:${channelId}`);
    this.hungUp.push(channelId);
  }

  /** Same gating as `answerChannelGate`, for `createBridge` -- simulates a
   * hangup/StasisEnd racing in while this call's own `createBridge` is
   * still pending. Keyed by bridge id (unique per sessionId), one-shot. */
  createBridgeGate?: { bridgeId: string; promise: Promise<void> };

  async createBridge(bridgeId: string): Promise<{ id: string }> {
    this.calls.push(`createBridge:${bridgeId}`);
    this.bridgeMembership.set(bridgeId, new Set());
    if (this.createBridgeGate?.bridgeId === bridgeId) {
      const gate = this.createBridgeGate;
      delete this.createBridgeGate;
      await gate.promise;
    }
    return { id: bridgeId };
  }

  /** Lets a test hold `addChannelToBridge` open for a specific channel id
   * until it resolves (or rejects) this gate -- simulates two
   * concurrently-delivered `StasisStart` events for the same leg racing
   * ahead of the first delivery's own outstanding ARI call, or a stale
   * reservation's own join failing after it has already been superseded.
   * Consumed (cleared) the first time it matches, so a later call reusing
   * the same channel id (e.g. a brand new reservation after the first was
   * torn down) is never gated by a stale test setup. */
  addToBridgeGate?: { channelId: string; promise: Promise<void> };

  async addChannelToBridge(bridgeId: string, channelId: string): Promise<void> {
    this.calls.push(`addToBridge:${bridgeId}:${channelId}`);
    if (this.addToBridgeGate?.channelId === channelId) {
      const gate = this.addToBridgeGate;
      delete this.addToBridgeGate;
      await gate.promise;
    }
    this.bridgeMembership.get(bridgeId)?.add(channelId);
  }

  async removeChannelFromBridge(
    bridgeId: string,
    channelId: string,
  ): Promise<void> {
    this.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
    this.bridgeMembership.get(bridgeId)?.delete(channelId);
  }

  async destroyBridge(bridgeId: string): Promise<void> {
    this.calls.push(`destroyBridge:${bridgeId}`);
    this.bridgeMembership.delete(bridgeId);
  }

  async createExternalMediaChannel(
    params: CreateExternalMediaChannelParams,
  ): Promise<AriChannel> {
    this.calls.push(`createExternalMedia:${params.data}:${params.format}`);
    if (this.failExternalMediaCreation) {
      throw new Error("ARI createExternalMedia failed (synthetic)");
    }
    const id = `em-${this.nextExternalMediaChannelId++}`;
    const connectionId = `conn-${id}`;
    const channel: AriChannel = {
      id,
      name: `WebSocket/${connectionId}/1`,
      channelvars: this.omitConnectionIdVar
        ? {}
        : { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: connectionId },
    };
    this.onBeforeExternalMediaResponds?.(channel);
    await Promise.resolve();
    return channel;
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function inboundStasisStart(
  channelId: string,
  dnis: string,
  ani: string,
  endpoint = "carrier-trunk",
): AriStasisStartEvent {
  return {
    type: "StasisStart",
    application: "drts-voice",
    args: [dnis, ani],
    channel: { id: channelId, name: `PJSIP/${endpoint}-${channelId}` },
  };
}

function externalMediaStasisStart(
  emChannel: AriChannel,
  sessionId: string,
): AriStasisStartEvent {
  return {
    type: "StasisStart",
    application: "drts-voice",
    args: [sessionId],
    channel: emChannel,
  };
}

function fakeAdmissionPort(
  impl: (dnis: string) => Promise<PbxCallAdmission> | PbxCallAdmission,
): PbxAdmissionPort & { admitCall: ReturnType<typeof vi.fn> } {
  return {
    admitCall: vi.fn(async ({ dnis }: { dnis: string }) => impl(dnis)),
  };
}

const CONTROLLER_OPTIONS = {
  stasisAppName: "drts-voice",
  carrierEndpointName: "carrier-trunk",
  negotiatedFormat: "ulaw",
};

/** A normal-shaped `voice-tool-gateway` line capability envelope -- these
 * ARI/bridge lifecycle tests care about Stasis/ExternalMedia behavior, not
 * capability issuance itself, so a fixed fixture stands in for whatever
 * `VoicePbxAdmissionService.admitCall` actually minted. Its absence is
 * covered separately below ("never answers/bridges a carrier leg whose
 * admission response is missing its required line capability"). */
const FIXTURE_LINE_CAPABILITY: VoiceCapabilityTokenEnvelope = {
  token: "fixture-line-capability-token",
  tokenType: "Bearer" as const,
  expiresIn: 120,
  claims: {
    iss: "fixture-issuer",
    aud: "voice-tool-gateway" as const,
    exp: 2100000000,
    iat: 1700000000,
    servicePrincipalId: "fixture-admitter",
    voiceSessionId: "session-1",
    resourceScopeId: "22222222-2222-4222-8222-222222222222",
    routeProfileVersion: 1,
    leaseEpoch: 0,
    scopes: ["session_execute"],
  },
};

describe("UV-PBX-002: StasisCallController (ARI event / Stasis / bridge lifecycle)", () => {
  it("routes a normal inbound carrier entry point through to admission, answer, bridge, and ExternalMedia creation", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const admitted = vi.fn();
    controller.on("call.admitted", admitted);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );

    const { assertedCallerPhone, ...route } =
      admission.admitCall.mock.calls[0]![0];
    expect(assertedCallerPhone === "0912345678").toBe(true);
    expect(route).toEqual({
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-1",
    });
    expect(ari.calls).toEqual([
      "answer:chan-1",
      "createBridge:bridge-session-1",
      "addToBridge:bridge-session-1:chan-1",
      "createExternalMedia:session-1:ulaw",
    ]);
    expect(admitted).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
    });
  });

  it("answers hidden or malformed calls without inferring ANI from another channel field", async () => {
    for (const ani of [
      undefined,
      "anonymous",
      "",
      "  ",
      "hidden",
      "1".repeat(100_000),
      "1234#5678",
    ]) {
      const ari = new FakeAriClient();
      const admission = fakeAdmissionPort(() => ({
        sessionId: "session-1",
        callAuthorityToken: "token-1",
        lineCapability: FIXTURE_LINE_CAPABILITY,
      }));
      const controller = new StasisCallController(
        ari,
        admission,
        CONTROLLER_OPTIONS,
      );
      const event = inboundStasisStart("chan-1", LINE_BINDING.dnis, ani ?? "");
      if (ani === undefined) event.args.pop();
      event.channel.caller = { number: "+12025550123" };
      event.channel.channelvars = { CALLERID: "+12025550124" };
      await controller.handleEvent(event);
      expect(ari.calls).toContain("answer:chan-1");
      expect(
        Object.hasOwn(
          admission.admitCall.mock.calls[0]![0],
          "assertedCallerPhone",
        ),
      ).toBe(false);
    }
  });

  it("does not publish echoed caller information in admission errors", async () => {
    const ari = new FakeAriClient();
    const caller = "+12025550123";
    const controller = new StasisCallController(
      ari,
      fakeAdmissionPort(() => {
        throw new Error("upstream echoed " + caller);
      }),
      CONTROLLER_OPTIONS,
    );
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);
    await controller.handleEvent(
      inboundStasisStart("chan-1", LINE_BINDING.dnis, caller),
    );
    expect(rejected).toHaveBeenCalledOnce();
    expect(JSON.stringify(rejected.mock.calls).includes(caller)).toBe(false);
  });

  it("completes paired-channel correlation: the ExternalMedia leg's own StasisStart is bridged only after matching the sessionId correlator and channel id this controller itself created", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const attached = vi.fn();
    controller.on("call.media_attached", attached);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
    };
    await controller.handleEvent(
      externalMediaStasisStart(emChannel, "session-1"),
    );

    expect(ari.calls).toContain("addToBridge:bridge-session-1:em-1");
    expect(attached).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
    });
  });

  it("forwards DTMF only for an already-admitted channel, correlated to its sessionId", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const dtmf = vi.fn();
    controller.on("call.dtmf", dtmf);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    const event: AriChannelDtmfReceivedEvent = {
      type: "ChannelDtmfReceived",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      digit: "0",
    };
    await controller.handleEvent(event);

    expect(dtmf).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      digit: "0",
    });

    // DTMF for a channel never admitted is never forwarded.
    const unknown: AriChannelDtmfReceivedEvent = {
      type: "ChannelDtmfReceived",
      application: "drts-voice",
      channel: { id: "chan-unknown", name: "PJSIP/carrier-trunk-chan-unknown" },
      digit: "5",
    };
    dtmf.mockClear();
    await controller.handleEvent(unknown);
    expect(dtmf).not.toHaveBeenCalled();
  });

  it("tears down the bridge and both legs on hangup, in dependency order, and tolerates the already-gone ExternalMedia StasisEnd that follows", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const ended = vi.fn();
    controller.on("call.ended", ended);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
    };
    await controller.handleEvent(
      externalMediaStasisStart(emChannel, "session-1"),
    );
    ari.calls.length = 0;

    const hangup: AriChannelHangupRequestEvent = {
      type: "ChannelHangupRequest",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    };
    await controller.handleEvent(hangup);

    expect(ari.calls).toEqual([
      "removeFromBridge:bridge-session-1:chan-1",
      "removeFromBridge:bridge-session-1:em-1",
      "destroyBridge:bridge-session-1",
      "hangup:em-1",
      "hangup:chan-1",
    ]);
    expect(ended).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      reason: "hangup_request",
    });

    // Out-of-order: the ExternalMedia leg's own StasisEnd arrives after this
    // controller already tore everything down -- must be a no-op, not a crash.
    ari.calls.length = 0;
    const emEnd: AriStasisEndEvent = {
      type: "StasisEnd",
      application: "drts-voice",
      channel: emChannel,
    };
    await expect(controller.handleEvent(emEnd)).resolves.toBeUndefined();
    expect(ari.calls).toEqual([]);
  });

  it("fails closed on an unknown peer: a channel name never matched to the configured carrier trunk is hung up without ever calling admission", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => {
      throw new Error("must never be called");
    });
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    await controller.handleEvent({
      type: "StasisStart",
      application: "drts-voice",
      args: ["0288001000", "0912345678"],
      channel: { id: "chan-x", name: "PJSIP/some-other-endpoint-chan-x" },
    });

    expect(admission.admitCall).not.toHaveBeenCalled();
    expect(ari.hungUp).toEqual(["chan-x"]);
    expect(rejected).toHaveBeenCalledWith({
      channelId: "chan-x",
      reason: "unknown_peer",
    });
  });

  it("fails closed on a cross-tenant/fake DID: admission denial hangs up the channel and never creates a bridge or ExternalMedia leg", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => {
      throw new ApiRequestError(403, "VOICE_LINE_NOT_BOUND", "no binding");
    });
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0000000000", "0912345678"),
    );

    expect(ari.hungUp).toEqual(["chan-1"]);
    expect(ari.calls.some((c) => c.startsWith("createBridge"))).toBe(false);
    expect(ari.calls.some((c) => c.startsWith("createExternalMedia"))).toBe(
      false,
    );
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "chan-1",
        reason: "admission_denied",
      }),
    );
  });

  it("fails closed when a successful admission response is missing its line capability: never answers the carrier leg, creates a bridge, or allocates ExternalMedia (Codex review 778541e446c8, finding 2)", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      // Deliberately no `lineCapability` -- e.g. an API build mid-rollout
      // that still returns a structurally successful admission response.
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const rejected = vi.fn();
    const admitted = vi.fn();
    controller.on("call.rejected", rejected);
    controller.on("call.admitted", admitted);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );

    expect(ari.hungUp).toEqual(["chan-1"]);
    expect(ari.calls.some((c) => c.startsWith("answer:"))).toBe(false);
    expect(ari.calls.some((c) => c.startsWith("createBridge"))).toBe(false);
    expect(ari.calls.some((c) => c.startsWith("createExternalMedia"))).toBe(
      false,
    );
    expect(admitted).not.toHaveBeenCalled();
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "chan-1",
        reason: "admission_denied",
      }),
    );
  });

  it("fails closed on a duplicate/replayed StasisStart for the same channel id: admission is called exactly once", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const replayed = vi.fn();
    controller.on("call.replay_ignored", replayed);

    const event = inboundStasisStart("chan-1", "0288001000", "0912345678");
    await controller.handleEvent(event);
    await controller.handleEvent(event);

    expect(admission.admitCall).toHaveBeenCalledTimes(1);
    expect(replayed).toHaveBeenCalledWith({ channelId: "chan-1" });
  });

  it("fails closed on an unpaired ExternalMedia StasisStart (a leg this controller never created) without touching any other call's bridge", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    ari.calls.length = 0;

    const foreignEm: AriChannel = {
      id: "em-foreign",
      name: "WebSocket/conn-foreign/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-foreign" },
    };
    await controller.handleEvent(
      externalMediaStasisStart(foreignEm, "session-totally-unknown"),
    );

    expect(ari.hungUp).toEqual(["em-foreign"]);
    expect(ari.calls.some((c) => c.includes("bridge-session-1"))).toBe(false);
    expect(rejected).toHaveBeenCalledWith({
      channelId: "em-foreign",
      reason: "unpaired_external_media",
    });
  });

  it("fails closed on a cross-tenant ExternalMedia correlator: the right channel id but the WRONG sessionId in args[0] is rejected, and the real pairing is left intact for the actual leg", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
    };
    // Same channel id Asterisk actually created for this call, but a
    // spoofed/foreign sessionId correlator.
    await controller.handleEvent(
      externalMediaStasisStart(emChannel, "session-OTHER-TENANT"),
    );

    expect(ari.hungUp).toEqual(["em-1"]);
    expect(rejected).toHaveBeenCalledWith({
      channelId: "em-1",
      reason: "stale_external_media_correlation",
    });
  });

  it("idempotently ignores a replayed ExternalMedia StasisStart after the pairing already succeeded, without hanging up the live leg", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const replayed = vi.fn();
    controller.on("call.replay_ignored", replayed);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
    };
    const event = externalMediaStasisStart(emChannel, "session-1");
    await controller.handleEvent(event);
    await controller.handleEvent(event);

    expect(ari.hungUp).toEqual([]);
    expect(replayed).toHaveBeenCalledWith({ channelId: "em-1" });
  });

  it("treats a concurrently-delivered duplicate StasisStart for the same leg as idempotent while its own bridge-attach is still in flight, never issuing a second addChannelToBridge or a second call.media_attached", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const attached = vi.fn();
    const replayed = vi.fn();
    controller.on("call.media_attached", attached);
    controller.on("call.replay_ignored", replayed);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
    };
    const event = externalMediaStasisStart(emChannel, "session-1");

    const gate = deferred<void>();
    ari.addToBridgeGate = { channelId: "em-1", promise: gate.promise };

    // Both delivered without awaiting the first -- the second reaches
    // `handleExternalMediaStasisStart` while the first's own
    // `addChannelToBridge` call for "em-1" is still outstanding.
    const first = controller.handleEvent(event);
    const duplicate = controller.handleEvent(event);
    gate.resolve();
    await Promise.all([first, duplicate]);

    const addCalls = ari.calls.filter(
      (c) => c === "addToBridge:bridge-session-1:em-1",
    );
    expect(addCalls).toHaveLength(1);
    expect(attached).toHaveBeenCalledTimes(1);
    expect(replayed).toHaveBeenCalledWith({ channelId: "em-1" });
  });

  it("fails closed and tears down cleanly when ARI's ExternalMedia response omits MEDIA_WEBSOCKET_CONNECTION_ID", async () => {
    const ari = new FakeAriClient();
    ari.omitConnectionIdVar = true;
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );

    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "chan-1",
        reason: "media_setup_failed",
      }),
    );
    // The orphaned ExternalMedia channel ("em-1") must be hung up too --
    // it is never left dangling just because it was never registered as
    // this call's confirmed media leg.
    expect(ari.hungUp).toEqual(["em-1", "chan-1"]);
    expect(ari.bridgeMembership.has("bridge-session-1")).toBe(false);
  });

  it("destroys the bridge and never allocates a late ExternalMedia channel when StasisEnd races in while the carrier leg's own addChannelToBridge is still pending (Codex review e3f5e5e17a12, finding 1)", async () => {
    const ari = new FakeAriClient();
    const gate = deferred<void>();
    ari.addToBridgeGate = { channelId: "chan-1", promise: gate.promise };
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const admitted = vi.fn();
    const ended = vi.fn();
    controller.on("call.admitted", admitted);
    controller.on("call.ended", ended);

    const started = controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );

    // Wait until this call's own addChannelToBridge for "chan-1" is
    // actually in flight (blocked on the gate) before delivering StasisEnd
    // -- the bug only reproduces when the race lands inside that specific
    // window, before `call.bridgeId` would otherwise have been recorded.
    await vi.waitFor(() => {
      expect(ari.calls).toContain("addToBridge:bridge-session-1:chan-1");
    });

    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    });
    gate.resolve();
    await started;

    expect(ended).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      reason: "inbound_stasis_end",
    });
    // FIX: the bridge created for this call must be destroyed -- not
    // leaked just because StasisEnd arrived before `addChannelToBridge`
    // itself had resolved.
    expect(
      ari.calls.filter((c) => c === "destroyBridge:bridge-session-1"),
    ).toHaveLength(1);
    expect(ari.bridgeMembership.has("bridge-session-1")).toBe(false);
    // FIX: must never resurrect the sessionId correlator or allocate
    // ExternalMedia for a call that already ended.
    expect(ari.calls.some((c) => c.startsWith("createExternalMedia:"))).toBe(
      false,
    );
    expect(admitted).not.toHaveBeenCalled();
    const internalSessionIdToCall = (
      controller as unknown as { sessionIdToCall: Map<string, string> }
    ).sessionIdToCall;
    expect(internalSessionIdToCall.has("session-1")).toBe(false);
  });

  it("hangs up the carrier channel and never creates a bridge when StasisEnd races in while this call's own answerChannel is still pending (Codex review dd68d284d58c follow-up, finding 1)", async () => {
    const ari = new FakeAriClient();
    const gate = deferred<void>();
    ari.answerChannelGate = { channelId: "chan-1", promise: gate.promise };
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const admitted = vi.fn();
    const ended = vi.fn();
    controller.on("call.admitted", admitted);
    controller.on("call.ended", ended);

    const started = controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    await vi.waitFor(() => {
      expect(ari.calls).toContain("answer:chan-1");
    });

    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    });
    gate.resolve();
    await started;

    expect(ended).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      reason: "inbound_stasis_end",
    });
    // FIX: the already-ended call must never go on to create a bridge
    // just because `answerChannel` itself had not yet resolved.
    expect(ari.calls.some((c) => c.startsWith("createBridge:"))).toBe(false);
    expect(ari.hungUp).toEqual(["chan-1"]);
    expect(admitted).not.toHaveBeenCalled();
  });

  it("destroys the bridge and never joins it when StasisEnd races in while this call's own createBridge is still pending (Codex review dd68d284d58c follow-up, finding 2)", async () => {
    const ari = new FakeAriClient();
    const gate = deferred<void>();
    ari.createBridgeGate = {
      bridgeId: "bridge-session-1",
      promise: gate.promise,
    };
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const admitted = vi.fn();
    const ended = vi.fn();
    controller.on("call.admitted", admitted);
    controller.on("call.ended", ended);

    const started = controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    await vi.waitFor(() => {
      expect(ari.calls).toContain("createBridge:bridge-session-1");
    });

    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    });
    gate.resolve();
    await started;

    expect(ended).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      reason: "inbound_stasis_end",
    });
    // FIX: a bridge created for an already-superseded reservation must be
    // destroyed -- not leaked just because `createBridge` itself had not
    // yet resolved when the call ended -- and the ended call must never
    // go on to join it.
    expect(ari.calls.some((c) => c.startsWith("addToBridge:"))).toBe(false);
    expect(
      ari.calls.filter((c) => c === "destroyBridge:bridge-session-1"),
    ).toHaveLength(1);
    expect(ari.bridgeMembership.has("bridge-session-1")).toBe(false);
    expect(admitted).not.toHaveBeenCalled();
  });

  it("drops a stale reservation's own rejected addChannelToBridge without touching the brand new call that has since reused the same channel id (Codex review dd68d284d58c follow-up, finding 3)", async () => {
    const ari = new FakeAriClient();
    let rejectOldJoin!: (err: Error) => void;
    const oldJoinGate = new Promise<void>((_resolve, reject) => {
      rejectOldJoin = reject;
    });
    ari.addToBridgeGate = { channelId: "chan-1", promise: oldJoinGate };
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const dtmf = vi.fn();
    controller.on("call.dtmf", dtmf);

    const oldStarted = controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    // Wait until the OLD reservation's own addChannelToBridge for "chan-1"
    // is actually in flight (blocked on the gate) before ending it.
    await vi.waitFor(() => {
      expect(
        ari.calls.filter((c) => c === "addToBridge:bridge-session-1:chan-1"),
      ).toHaveLength(1);
    });

    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    });
    // A brand new StasisStart reuses the exact same channel id -- its own
    // admission, answer, bridge creation, and join all complete normally
    // (the gate above was already consumed by the OLD reservation's own
    // addChannelToBridge call, so this one is never gated).
    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    const checkpoint = ari.calls.length;

    // Only now does the OLD (already-superseded) reservation's own join
    // attempt reject.
    rejectOldJoin(new Error("already-ended first bridge add"));
    await oldStarted;

    // FIX: the stale rejection must never destroy or otherwise touch the
    // brand new call's own bridge/channels -- proven by (a) no further ARI
    // calls at all, and (b) the new call's own session still forwards DTMF.
    expect(ari.calls.slice(checkpoint)).toEqual([]);
    await controller.handleEvent({
      type: "ChannelDtmfReceived",
      application: "drts-voice-stasis",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      digit: "1",
      duration_ms: 75,
    });
    expect(dtmf).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      digit: "1",
    });
  });

  it("never reports call.media_attached for a bridge-attach that was still in flight when the inbound leg's own StasisEnd arrived (Codex review dd68d284d58c follow-up, finding 4)", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const attached = vi.fn();
    const ended = vi.fn();
    controller.on("call.media_attached", attached);
    controller.on("call.ended", ended);

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );

    const gate = deferred<void>();
    ari.addToBridgeGate = { channelId: "em-1", promise: gate.promise };
    const mediaStarted = controller.handleEvent(
      externalMediaStasisStart(
        { id: "em-1", name: "WebSocket/conn-em-1/1" },
        "session-1",
      ),
    );
    await vi.waitFor(() => {
      expect(ari.calls).toContain("addToBridge:bridge-session-1:em-1");
    });

    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    });
    gate.resolve();
    await mediaStarted;

    expect(ended).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      reason: "inbound_stasis_end",
    });
    // FIX: must never report media attached for a call that already
    // ended, even though ARI itself went on to accept the bridge join.
    expect(attached).not.toHaveBeenCalled();
    expect(ari.hungUp).toEqual(["em-1", "chan-1"]);
    expect(ari.bridgeMembership.has("bridge-session-1")).toBe(false);
  });

  it("validates negotiatedFormat against the carrier codec allowlist at construction time", () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "s",
      callAuthorityToken: "t",
    }));
    expect(
      () =>
        new StasisCallController(ari, admission, {
          ...CONTROLLER_OPTIONS,
          negotiatedFormat: "opus",
        }),
    ).toThrow(/not an allowed carrier codec/);
  });

  it("confirms a legitimately early ExternalMedia StasisStart (arriving before createExternalMediaChannel's own HTTP response) and attaches it exactly once", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const attached = vi.fn();
    controller.on("call.media_attached", attached);

    let early: Promise<void> | undefined;
    ari.onBeforeExternalMediaResponds = (channel) => {
      early = controller.handleEvent(
        externalMediaStasisStart(channel, "session-1"),
      );
    };

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    await early;

    const addCalls = ari.calls.filter((c) => c.includes(":em-1"));
    expect(addCalls).toEqual(["addToBridge:bridge-session-1:em-1"]);
    expect(ari.hungUp).toEqual([]);
    expect(attached).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
    });
  });

  it("refutes an early ExternalMedia StasisStart whose channel id does NOT match the one ARI actually created, then still attaches the real one when it arrives", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    let early: Promise<void> | undefined;
    let realChannel: AriChannel | undefined;
    ari.onBeforeExternalMediaResponds = (channel) => {
      realChannel = channel;
      early = controller.handleEvent(
        externalMediaStasisStart(
          { ...channel, id: "unreserved-fake-leg" },
          "session-1",
        ),
      );
    };

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    await early;

    expect(ari.hungUp).toEqual(["unreserved-fake-leg"]);
    expect(
      ari.calls.some(
        (c) => c === "addToBridge:bridge-session-1:unreserved-fake-leg",
      ),
    ).toBe(false);
    expect(rejected).toHaveBeenCalledWith({
      channelId: "unreserved-fake-leg",
      reason: "stale_external_media_correlation",
    });

    // The real leg's own StasisStart, arriving afterwards exactly as a
    // normal (non-early) delivery, must still attach successfully.
    const mediaAttached = vi.fn();
    controller.on("call.media_attached", mediaAttached);
    await controller.handleEvent(
      externalMediaStasisStart(realChannel!, "session-1"),
    );
    expect(
      ari.calls.some(
        (c) => c === `addToBridge:bridge-session-1:${realChannel!.id}`,
      ),
    ).toBe(true);
    expect(mediaAttached).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
    });
  });

  it("confirms the legitimate early event and rejects an unrelated early event arriving in the SAME window, regardless of which was delivered first -- neither displaces the other", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const attached = vi.fn();
    const rejected = vi.fn();
    controller.on("call.media_attached", attached);
    controller.on("call.rejected", rejected);

    let early: Promise<void> | undefined;
    ari.onBeforeExternalMediaResponds = (channel) => {
      // The bogus/unrelated candidate is delivered FIRST, then the
      // legitimate one for the real channel -- order must not matter.
      const bogus = controller.handleEvent(
        externalMediaStasisStart(
          { ...channel, id: "unrelated-early-leg" },
          "session-1",
        ),
      );
      const legit = controller.handleEvent(
        externalMediaStasisStart(channel, "session-1"),
      );
      early = Promise.all([bogus, legit]).then(() => undefined);
    };

    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    await early;

    expect(ari.hungUp).toEqual(["unrelated-early-leg"]);
    expect(
      ari.calls.some(
        (c) => c === "addToBridge:bridge-session-1:unrelated-early-leg",
      ),
    ).toBe(false);
    expect(
      ari.calls.some((c) => c === "addToBridge:bridge-session-1:em-1"),
    ).toBe(true);
    expect(rejected).toHaveBeenCalledWith({
      channelId: "unrelated-early-leg",
      reason: "stale_external_media_correlation",
    });
    expect(attached).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
    });
  });

  it("fails closed when a hangup/StasisEnd races ahead of a still-pending admission: never answers, bridges, or allocates ExternalMedia for the already-ended call, and never reports call.admitted", async () => {
    const ari = new FakeAriClient();
    const gate = deferred<PbxCallAdmission>();
    const admission: PbxAdmissionPort = {
      admitCall: vi.fn(async () => gate.promise),
    };
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const admitted = vi.fn();
    const rejected = vi.fn();
    controller.on("call.admitted", admitted);
    controller.on("call.rejected", rejected);

    const started = controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    });
    gate.resolve({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    });
    await started;

    expect(
      ari.calls.some(
        (c) =>
          c.startsWith("answer:") ||
          c.startsWith("createBridge:") ||
          c.startsWith("createExternalMedia:"),
      ),
    ).toBe(false);
    expect(admitted).not.toHaveBeenCalled();
    expect(rejected).toHaveBeenCalledWith({
      channelId: "chan-1",
      reason: "admission_superseded",
    });
  });

  async function runSupersededLateAdmissionFailure(
    resolution: "port_rejection" | "incomplete_result",
  ) {
    const ari = new FakeAriClient();
    const gate = deferred<void>();
    let starts = 0;
    const admission: PbxAdmissionPort = {
      admitCall: vi.fn(async () => {
        starts += 1;
        if (starts === 2) {
          // The brand new StasisStart below reuses this same channel id
          // and admits normally -- its admission must never be touched by
          // the stale, now-superseded FIRST attempt's own late failure.
          return {
            sessionId: "session-new",
            callAuthorityToken: "token-new",
            lineCapability: FIXTURE_LINE_CAPABILITY,
          };
        }
        await gate.promise;
        if (resolution === "port_rejection") {
          throw new Error("synthetic late admission rejection");
        }
        // "incomplete_result": resolves (does not throw) but is missing
        // its required line capability.
        return { sessionId: "session-old", callAuthorityToken: "token-old" };
      }),
    };
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const admitted = vi.fn();
    controller.on("call.admitted", admitted);

    const old = controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    });
    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    expect(admitted).toHaveBeenCalledTimes(1);
    const ariCallsBeforeLateFailure = ari.calls.length;

    gate.resolve();
    await old;

    // Neither a late port rejection nor a late incomplete result for the
    // stale FIRST attempt may issue any ARI action against whatever
    // channel id it used to own -- that id now belongs to the NEW,
    // already-admitted call.
    expect(ari.calls.slice(ariCallsBeforeLateFailure)).toEqual([]);
    const internalCalls = (
      controller as unknown as {
        calls: Map<string, { sessionId?: string }>;
      }
    ).calls;
    expect(internalCalls.has("chan-1")).toBe(true);
    expect(internalCalls.get("chan-1")?.sessionId).toBe("session-new");
  }

  it("preserves a brand new reservation on the same channel id when a stale, superseded admission attempt's own PORT REJECTION resolves late (Codex review c94a1144f, finding 2)", async () => {
    await runSupersededLateAdmissionFailure("port_rejection");
  });

  it("preserves a brand new reservation on the same channel id when a stale, superseded admission attempt's own INCOMPLETE (missing line capability) result resolves late (Codex review c94a1144f, finding 2)", async () => {
    await runSupersededLateAdmissionFailure("incomplete_result");
  });

  describe("handleExternalMediaTextFrame (the chan_websocket WS transport, independent of ARI events)", () => {
    async function admittedControllerWithMediaConnection() {
      const ari = new FakeAriClient();
      const admission = fakeAdmissionPort(() => ({
        sessionId: "session-1",
        callAuthorityToken: "token-1",
        lineCapability: FIXTURE_LINE_CAPABILITY,
      }));
      const controller = new StasisCallController(
        ari,
        admission,
        CONTROLLER_OPTIONS,
      );
      await controller.handleEvent(
        inboundStasisStart("chan-1", "0288001000", "0912345678"),
      );
      // The connection id this controller itself registered from ARI's own
      // createExternalMediaChannel response (em-1 -> conn-em-1, see
      // FakeAriClient.createExternalMediaChannel).
      return { controller, connectionId: "conn-em-1" };
    }

    it("accepts a MEDIA_START frame whose connection_id matches the registered ExternalMedia connection and returns the correlated sessionId", async () => {
      const { controller, connectionId } =
        await admittedControllerWithMediaConnection();
      const result = controller.handleExternalMediaTextFrame(
        connectionId,
        buildMediaStartText({
          connectionId,
          channel: `WebSocket/${connectionId}/1`,
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      );
      expect(result).toEqual({
        kind: "media_start",
        sessionId: "session-1",
        optimalFrameSize: 160,
      });
    });

    it("rejects a replayed MEDIA_START on the same connection", async () => {
      const { controller, connectionId } =
        await admittedControllerWithMediaConnection();
      const text = buildMediaStartText({
        connectionId,
        channel: `WebSocket/${connectionId}/1`,
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      });
      controller.handleExternalMediaTextFrame(connectionId, text);
      const replay = controller.handleExternalMediaTextFrame(
        connectionId,
        text,
      );
      expect(replay).toEqual({
        kind: "rejected",
        reason: "replayed_media_start",
      });
    });

    it("rejects a MEDIA_START whose embedded connection_id does not match the transport-provided one (cross-tenant/fake header guard)", async () => {
      const { controller, connectionId } =
        await admittedControllerWithMediaConnection();
      const result = controller.handleExternalMediaTextFrame(
        connectionId,
        buildMediaStartText({
          connectionId: "someone-elses-connection",
          channel: "WebSocket/someone-elses-connection/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      );
      expect(result).toEqual({
        kind: "rejected",
        reason: "connection_id_mismatch",
      });
    });

    it("rejects a MEDIA_START on a connection id this controller never registered (unknown peer)", () => {
      const ari = new FakeAriClient();
      const admission = fakeAdmissionPort(() => ({
        sessionId: "session-1",
        callAuthorityToken: "token-1",
        lineCapability: FIXTURE_LINE_CAPABILITY,
      }));
      const controller = new StasisCallController(
        ari,
        admission,
        CONTROLLER_OPTIONS,
      );
      const result = controller.handleExternalMediaTextFrame(
        "never-registered",
        buildMediaStartText({
          connectionId: "never-registered",
          channel: "WebSocket/never-registered/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      );
      expect(result).toEqual({
        kind: "rejected",
        reason: "unknown_connection_id",
      });
    });

    it("recognizes XOFF/XON flow-control frames on the registered connection and emits them as media events", async () => {
      const { controller, connectionId } =
        await admittedControllerWithMediaConnection();
      const xoff = vi.fn();
      const xon = vi.fn();
      controller.on("media.xoff", xoff);
      controller.on("media.xon", xon);

      expect(
        controller.handleExternalMediaTextFrame(connectionId, "MEDIA_XOFF"),
      ).toEqual({
        kind: "xoff",
      });
      expect(
        controller.handleExternalMediaTextFrame(connectionId, "MEDIA_XON"),
      ).toEqual({
        kind: "xon",
      });
      expect(xoff).toHaveBeenCalledWith({ connectionId });
      expect(xon).toHaveBeenCalledWith({ connectionId });
    });

    it("rejects an unrecognized text frame rather than guessing", async () => {
      const { controller, connectionId } =
        await admittedControllerWithMediaConnection();
      const result = controller.handleExternalMediaTextFrame(
        connectionId,
        "SOMETHING_ELSE",
      );
      expect(result).toEqual({
        kind: "rejected",
        reason: "unrecognized_text_frame",
      });
    });
  });
});

describe("UV-PBX-002: PbxCallAuthorityVerifier (VoiceCallAuthorityVerifier production wiring)", () => {
  it("delegates a well-formed token to the injected verify function and returns its claims", async () => {
    const verify = vi.fn(async () => ({
      principalId: "p1",
      sessionId: "s1",
      epoch: 1,
      scope: undefined,
    }));
    const verifier = new PbxCallAuthorityVerifier(verify as any);
    const claims = await verifier.verifySessionAuthority("tok-1", "admit");
    expect(verify).toHaveBeenCalledWith("tok-1", "admit");
    expect(claims.sessionId).toBe("s1");
  });

  it("fails closed on a missing token without ever calling the injected verify function", async () => {
    const verify = vi.fn();
    const verifier = new PbxCallAuthorityVerifier(verify as any);
    await expect(verifier.verifySessionAuthority("", "admit")).rejects.toThrow(
      VoiceCallAuthorityError,
    );
    expect(verify).not.toHaveBeenCalled();
  });

  it("wraps a non-VoiceCallAuthorityError rejection from the verify function into VoiceCallAuthorityError", async () => {
    const verify = vi.fn(async () => {
      throw new Error("network boom");
    });
    const verifier = new PbxCallAuthorityVerifier(verify as any);
    await expect(
      verifier.verifySessionAuthority("tok-1", "admit"),
    ).rejects.toThrow(VoiceCallAuthorityError);
  });

  it("propagates a VoiceCallAuthorityError from the verify function unchanged", async () => {
    const original = new VoiceCallAuthorityError(
      "VOICE_PBX_CALL_AUTHORITY_OPERATION_MISMATCH",
      "wrong operation",
    );
    const verify = vi.fn(async () => {
      throw original;
    });
    const verifier = new PbxCallAuthorityVerifier(verify as any);
    await expect(
      verifier.verifySessionAuthority("tok-1", "finalize"),
    ).rejects.toBe(original);
  });
});

/** Synthetic double for the real ARI-event/ExternalMedia WebSocket
 * transport (`PbxWebSocketLike`) -- the only network boundary
 * `AriEventStreamClient`/`ExternalMediaSocket`/`PbxGateway` have. Records
 * every outbound `send`/`close` and lets a test fire inbound events
 * exactly like the real socket would. */
class FakePbxWebSocket implements PbxWebSocketLike {
  readonly sent: (string | Uint8Array)[] = [];
  closed = false;
  closeCode: number | undefined;
  closeReason: string | undefined;
  url = "";
  private readonly listeners: Record<
    string,
    Array<(event: PbxWebSocketEvent) => void>
  > = {};

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.fire("close", { code, reason });
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: PbxWebSocketEvent) => void,
  ): void {
    (this.listeners[type] ??= []).push(listener);
  }

  fire(
    type: "open" | "message" | "close" | "error",
    event: PbxWebSocketEvent = {},
  ): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }
}

function fakePbxWebSocketFactory(
  created: FakePbxWebSocket[],
): PbxWebSocketFactory {
  return (url: string) => {
    const socket = new FakePbxWebSocket();
    socket.url = url;
    created.push(socket);
    return socket;
  };
}

/** Flushes the microtask (and one macrotask) queue -- enough for the
 * promise chains `AriEventStreamClient`/`StasisCallController`/
 * `FakeAriClient` all build through several `await`s in a row to settle,
 * without depending on real timers or IO. */
function flushAsync(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("UV-PBX-002: AriEventStreamClient (the real ARI event WebSocket entry point)", () => {
  const config = {
    wsBaseUrl: "ws://pbx.local:8088",
    ariUsername: "ari-user",
    ariPassword: "ari-pass",
    appName: "drts-voice",
  };

  it("connects to the documented ARI events URL and forwards a recognized, well-formed event to the handler", () => {
    const sockets: FakePbxWebSocket[] = [];
    const received: AriEvent[] = [];
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      (event) => {
        received.push(event);
      },
    );

    client.connect();
    expect(sockets).toHaveLength(1);
    sockets[0]!.fire("open", {});
    expect(sockets[0]!.url).toContain("/ari/events");
    expect(sockets[0]!.url).toContain("app=drts-voice");

    sockets[0]!.fire("message", {
      data: JSON.stringify({
        type: "StasisStart",
        application: "drts-voice",
        args: ["0288001000"],
        channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      }),
    });

    expect(received).toHaveLength(1);
    expect(received[0]!.type).toBe("StasisStart");
  });

  it("reports malformed JSON via onError without forwarding anything or crashing", () => {
    const sockets: FakePbxWebSocket[] = [];
    const received: AriEvent[] = [];
    const errors: Error[] = [];
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      (event) => {
        received.push(event);
      },
      (error) => errors.push(error),
    );
    client.connect();
    sockets[0]!.fire("open", {});

    expect(() =>
      sockets[0]!.fire("message", { data: "{not valid json" }),
    ).not.toThrow();

    expect(received).toHaveLength(0);
    expect(errors).toHaveLength(1);
  });

  it("silently ignores a well-formed ARI event of a type this worker does not model", () => {
    const sockets: FakePbxWebSocket[] = [];
    const received: AriEvent[] = [];
    const errors: Error[] = [];
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      (event) => {
        received.push(event);
      },
      (error) => errors.push(error),
    );
    client.connect();
    sockets[0]!.fire("open", {});

    sockets[0]!.fire("message", {
      data: JSON.stringify({
        type: "ChannelStateChange",
        application: config.appName,
        channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      }),
    });

    expect(received).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it("does not forward a well-formed, modeled ARI event tagged for an unrelated Stasis application, even though this connection subscribes with subscribeAll=true", () => {
    const sockets: FakePbxWebSocket[] = [];
    const received: AriEvent[] = [];
    const errors: Error[] = [];
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      (event) => {
        received.push(event);
      },
      (error) => errors.push(error),
    );
    client.connect();
    sockets[0]!.fire("open", {});

    sockets[0]!.fire("message", {
      data: JSON.stringify({
        type: "StasisStart",
        application: "some-other-app",
        args: ["0288001000"],
        channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      }),
    });

    expect(received).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it("fences messages before opening and after a retired ARI transport errors", () => {
    const sockets: FakePbxWebSocket[] = [];
    const handled = vi.fn();
    const errors = vi.fn();
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      handled,
      errors,
    );
    const valid = {
      data: JSON.stringify({
        type: "StasisStart",
        application: config.appName,
        args: ["fixture-did"],
        channel: { id: "fixture-channel", name: "PJSIP/carrier-trunk-fixture" },
      }),
    };
    try {
      client.connect();
      const stale = sockets[0]!;
      stale.fire("message", valid);
      expect(handled).not.toHaveBeenCalled();
      stale.fire("open", {});
      stale.fire("message", valid);
      expect(handled).toHaveBeenCalledOnce();
      stale.fire("error", { data: "fixture-sensitive" });
      expect(stale.closed).toBe(true);
      expect(errors).toHaveBeenCalledExactlyOnceWith(
        new Error("ARI event stream connection error"),
      );
      stale.fire("open", {});
      stale.fire("message", valid);
      expect(client.connected).toBe(false);
      expect(handled).toHaveBeenCalledOnce();

      client.connect();
      const fresh = sockets[1]!;
      fresh.fire("open", {});
      stale.fire("close", {});
      stale.fire("message", valid);
      expect(client.connected).toBe(true);
      expect(handled).toHaveBeenCalledOnce();
      fresh.fire("message", valid);
      expect(handled).toHaveBeenCalledTimes(2);
    } finally {
      client.close();
    }
  });

  it("closes the underlying socket on close()", () => {
    const sockets: FakePbxWebSocket[] = [];
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      () => {},
    );
    client.connect();
    client.close();
    expect(sockets[0]!.closed).toBe(true);
  });

  it("reconnects after transient error/close with capped backoff and resets wait after open", () => {
    vi.useFakeTimers();
    const sockets: FakePbxWebSocket[] = [];
    const received: AriEvent[] = [];
    const errors: Error[] = [];
    const client = new AriEventStreamClient(
      {
        ...config,
        reconnect: { initialDelayMs: 100, maxDelayMs: 400 },
      },
      fakePbxWebSocketFactory(sockets),
      (event) => {
        received.push(event);
      },
      (error) => {
        errors.push(error);
      },
    );
    try {
      client.connect();
      expect(sockets).toHaveLength(1);
      sockets[0]!.fire("open", {});
      expect(client.connected).toBe(true);

      // Transient error retires socket 0 and waits initialDelayMs (100ms).
      sockets[0]!.fire("error", {});
      expect(client.connected).toBe(false);
      expect(sockets[0]!.closed).toBe(true);
      expect(errors).toHaveLength(1);
      expect(sockets).toHaveLength(1);

      vi.advanceTimersByTime(99);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(2);
      expect(client.connected).toBe(false);

      // Backoff doubles while subsequent attempts fail before open: 200ms -> 400ms -> 400ms (cap).
      sockets[1]!.fire("close", {});
      vi.advanceTimersByTime(199);
      expect(sockets).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(3);

      sockets[2]!.fire("error", {});
      vi.advanceTimersByTime(399);
      expect(sockets).toHaveLength(3);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(4);

      sockets[3]!.fire("close", {});
      vi.advanceTimersByTime(399);
      expect(sockets).toHaveLength(4);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(5);

      // Successful open resets the backoff delay back to initialDelayMs (100ms).
      sockets[4]!.fire("open", {});
      expect(client.connected).toBe(true);

      sockets[4]!.fire("close", {});
      expect(client.connected).toBe(false);
      vi.advanceTimersByTime(99);
      expect(sockets).toHaveLength(5);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(6);

      sockets[5]!.fire("open", {});
      expect(client.connected).toBe(true);
      sockets[5]!.fire("message", {
        data: JSON.stringify({
          type: "StasisStart",
          application: config.appName,
          args: ["fixture-did"],
          channel: {
            id: "chan-reconnected",
            name: "PJSIP/carrier-trunk-reconnected",
          },
        }),
      });
      expect(received).toHaveLength(1);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it("keeps at most one active socket, isolates stale socket events, and honors optional maxAttempts", () => {
    vi.useFakeTimers();
    const sockets: FakePbxWebSocket[] = [];
    const handled = vi.fn();
    const errors = vi.fn();
    const client = new AriEventStreamClient(
      {
        ...config,
        reconnect: { initialDelayMs: 100, maxDelayMs: 400, maxAttempts: 2 },
      },
      fakePbxWebSocketFactory(sockets),
      handled,
      errors,
    );
    const valid = {
      data: JSON.stringify({
        type: "StasisStart",
        application: config.appName,
        args: ["fixture-did"],
        channel: { id: "chan-stale-check", name: "PJSIP/carrier-trunk-stale" },
      }),
    };
    try {
      client.connect();
      client.connect();
      expect(sockets).toHaveLength(1);

      const first = sockets[0]!;
      first.fire("open", {});
      first.fire("error", {});
      // Duplicate failure signals on the retired socket must not double-report or double-schedule.
      first.fire("close", {});
      first.fire("error", {});
      expect(errors).toHaveBeenCalledTimes(1);

      // Stale events while waiting for reconnect must stay fenced.
      vi.advanceTimersByTime(50);
      first.fire("open", {});
      first.fire("message", valid);
      expect(client.connected).toBe(false);
      expect(handled).not.toHaveBeenCalled();

      vi.advanceTimersByTime(50);
      expect(sockets).toHaveLength(2);
      client.connect();
      expect(sockets).toHaveLength(2);

      const second = sockets[1]!;
      second.fire("open", {});
      expect(client.connected).toBe(true);

      // Late events from the retired first socket cannot disturb the live replacement socket.
      first.fire("close", {});
      first.fire("error", {});
      first.fire("message", valid);
      expect(client.connected).toBe(true);
      expect(second.closed).toBe(false);
      expect(handled).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1_000);
      expect(sockets).toHaveLength(2);

      // Exhaust maxAttempts (2 consecutive reconnects without open) and verify retry stops.
      second.fire("close", {});
      vi.advanceTimersByTime(100);
      expect(sockets).toHaveLength(3);
      sockets[2]!.fire("close", {});
      vi.advanceTimersByTime(200);
      expect(sockets).toHaveLength(4);
      sockets[3]!.fire("close", {});
      vi.advanceTimersByTime(10_000);
      expect(sockets).toHaveLength(4);
      expect(client.connected).toBe(false);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it("cancels scheduled reconnect on manual connect() or close() and sanitizes synchronous wsFactory throws", () => {
    vi.useFakeTimers();
    const sockets: FakePbxWebSocket[] = [];
    const errors: Error[] = [];
    let failFirstConnect = true;
    const baseFactory = fakePbxWebSocketFactory(sockets);
    const client = new AriEventStreamClient(
      {
        ...config,
        reconnect: { initialDelayMs: 100, maxDelayMs: 400 },
      },
      (url) => {
        if (failFirstConnect) {
          failFirstConnect = false;
          throw new Error(`connect ECONNREFUSED ${url}`);
        }
        return baseFactory(url);
      },
      () => {},
      (error) => errors.push(error),
    );
    try {
      client.connect();
      expect(sockets).toHaveLength(0);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toBe("ARI event stream connection error");
      expect(errors[0]!.message).not.toMatch(/ari-pass|ari-user|api_key/);

      // Backoff reconnect succeeds on attempt 2.
      vi.advanceTimersByTime(100);
      expect(sockets).toHaveLength(1);
      sockets[0]!.fire("open", {});
      expect(client.connected).toBe(true);

      // Manual connect() during backoff cancels the pending timer so only one socket is opened.
      sockets[0]!.fire("close", {});
      vi.advanceTimersByTime(50);
      client.connect();
      expect(sockets).toHaveLength(2);
      vi.advanceTimersByTime(1_000);
      expect(sockets).toHaveLength(2);

      // close() during backoff permanently cancels reconnect and blocks subsequent connect().
      sockets[1]!.fire("close", {});
      vi.advanceTimersByTime(50);
      client.close();
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(2);
      client.connect();
      expect(sockets).toHaveLength(2);
      expect(client.connected).toBe(false);

      // Synchronous close() inside onError must also suppress any scheduled reconnect.
      const errorCloseSockets: FakePbxWebSocket[] = [];
      const closingClient: AriEventStreamClient = new AriEventStreamClient(
        {
          ...config,
          reconnect: { initialDelayMs: 50, maxDelayMs: 200 },
        },
        fakePbxWebSocketFactory(errorCloseSockets),
        () => {},
        () => {
          closingClient.close();
        },
      );
      closingClient.connect();
      errorCloseSockets[0]!.fire("open", {});
      errorCloseSockets[0]!.fire("error", {});
      vi.advanceTimersByTime(60_000);
      expect(errorCloseSockets).toHaveLength(1);
      expect(closingClient.connected).toBe(false);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });
});

describe("UV-PBX-002: chan_websocket DTMF_END on the ExternalMedia leg", () => {
  const connectionId = "conn-em-1";
  const notice = "DTMF_END digit:1 channel_id:em-1";
  const media = {
    id: "em-1",
    name: "WebSocket/conn-em-1/1",
    creationtime: "2026-12-27T00:00:00.100Z",
  };
  const greeting = buildMediaStartText({
    connectionId,
    channel: media.name,
    format: "ulaw",
    optimalFrameSize: 160,
    ptimeMs: 20,
  }).replace("channel_id:1798052089.1", "channel_id:em-1");

  async function openCarrier() {
    const ari = new FakeAriClient();
    ari.onBeforeExternalMediaResponds = (channel) => {
      channel.creationtime = media.creationtime;
    };
    let admissions = 0;
    const controller = new StasisCallController(
      ari,
      fakeAdmissionPort(() => {
        const n = ++admissions;
        return {
          sessionId: `session-${n}`,
          carrierLegId: `leg-${n}`,
          callAuthorityToken: `token-${n}`,
          lineCapability: {
            ...FIXTURE_LINE_CAPABILITY,
            claims: {
              ...FIXTURE_LINE_CAPABILITY.claims,
              voiceSessionId: `session-${n}`,
            },
          },
        };
      }),
      CONTROLLER_OPTIONS,
    );
    const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
    inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
    await controller.handleEvent(inbound);
    const attach = () =>
      controller.handleEvent(externalMediaStasisStart(media, "session-1"));
    const receive = (data: string) =>
      controller.handleExternalMediaTextFrame(connectionId, data);
    return { ari, controller, carrier: inbound.channel, attach, receive };
  }

  function tone(channel: AriChannel): AriChannelDtmfReceivedEvent {
    return {
      type: "ChannelDtmfReceived",
      application: CONTROLLER_OPTIONS.stasisAppName,
      channel,
      asterisk_id: "pbx-1",
      timestamp: "2026-12-27T00:00:01.000Z",
      duration_ms: 160,
      digit: "1",
    };
  }

  it("keeps the socket and its pending playback marker intact and leaves consent evidence to carrier ARI", async () => {
    const { controller, carrier, attach } = await openCarrier();
    await attach();
    const dtmf = vi.fn();
    const evidence = vi.fn();
    controller.on("call.dtmf", dtmf);
    controller.on("call.carrier_dtmf", evidence);
    const ws = new FakePbxWebSocket();
    const onClosed = vi.fn();
    const onInboundAudio = vi.fn();
    const socket = new ExternalMediaSocket(connectionId, ws, controller, {
      onClosed,
      onInboundAudio,
    });
    ws.fire("message", { data: greeting });
    const fence = socket.capturePlaybackFence();
    socket.sendAudio(new Uint8Array(160));
    const done = vi.fn();
    const boundary = socket
      .awaitPlaybackBoundary(fence, AbortSignal.timeout(2000))
      .then(done, done);
    const sent = [...ws.sent];
    const marker = /^STOP_MEDIA_BUFFERING (\S+)$/.exec(
      String(sent.at(-1)),
    )?.[1];
    expect(marker).toBeTruthy();

    ws.fire("message", { data: notice });
    await flushAsync();
    expect(ws.closed).toBe(false);
    expect(onClosed).not.toHaveBeenCalled();
    expect(ws.sent).toEqual(sent);
    expect(onInboundAudio).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    expect(socket.isPlaybackFenceCurrent(fence)).toBe(true);
    expect(dtmf).not.toHaveBeenCalled();
    expect(evidence).not.toHaveBeenCalled();

    ws.fire("message", { data: `MEDIA_BUFFERING_COMPLETED ${marker}` });
    await boundary;
    expect(done).toHaveBeenCalledExactlyOnceWith({
      connectionId,
      sessionId: "session-1",
      markerId: marker,
    });
    await controller.handleEvent(tone(carrier));
    // The PBX can also deliver its media notification after carrier ARI.
    ws.fire("message", { data: notice });
    expect(ws.closed).toBe(false);
    expect(dtmf).toHaveBeenCalledOnce();
    expect(evidence).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionId: "session-1",
        carrierChannelId: carrier.id,
        carrierLegId: "leg-1",
        digit: "1",
        durationMs: 160,
        sourceEventId: expect.stringMatching(/^asterisk-dtmf:[a-f0-9]{64}$/),
      }),
    );
  });

  it("keeps audio paused and records only the carrier key when ARI arrives first", async () => {
    const { controller, carrier, attach } = await openCarrier();
    await attach();
    const evidence = vi.fn();
    const dtmf = vi.fn();
    controller.on("call.carrier_dtmf", evidence);
    controller.on("call.dtmf", dtmf);
    const ws = new FakePbxWebSocket();
    const socket = new ExternalMediaSocket(connectionId, ws, controller);
    ws.fire("message", { data: greeting });
    ws.fire("message", { data: "MEDIA_XOFF" });
    const audio = new Uint8Array(160);
    expect(socket.sendAudio(audio)).toBe("queued");

    await controller.handleEvent(tone(media));
    expect(evidence).not.toHaveBeenCalled();
    await controller.handleEvent(tone(carrier));
    expect(evidence).toHaveBeenCalledOnce();
    ws.fire("message", { data: notice });
    expect(ws.closed).toBe(false);
    expect(dtmf).toHaveBeenCalledOnce();
    expect(evidence).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ carrierChannelId: carrier.id, digit: "1" }),
    );
    expect(ws.sent).toEqual([]);
    ws.fire("message", { data: "MEDIA_XON" });
    expect(ws.sent).toEqual([audio]);
  });

  it("rejects a second socket that has not received its own MEDIA_START", async () => {
    const { controller, attach } = await openCarrier();
    await attach();
    const original = new FakePbxWebSocket();
    new ExternalMediaSocket(connectionId, original, controller);
    original.fire("message", { data: greeting });
    const other = new FakePbxWebSocket();
    new ExternalMediaSocket(connectionId, other, controller);
    other.fire("message", { data: notice });
    expect(other.closed).toBe(true);
    original.fire("message", { data: notice });
    expect(original.closed).toBe(false);
  });

  it.each(["greeting", "attachment"])(
    "requires both media gates when %s arrives first and rejects late frames after StasisEnd",
    async (first) => {
      const { controller, carrier, attach, receive } = await openCarrier();
      const greet = () => expect(receive(greeting).kind).toBe("media_start");
      if (first === "greeting") greet();
      else await attach();
      expect(receive(notice).kind).toBe("rejected");
      if (first === "greeting") await attach();
      else greet();
      expect(receive(notice)).toEqual({ kind: "dtmf_end" });
      await controller.handleEvent({
        type: "StasisEnd",
        application: CONTROLLER_OPTIONS.stasisAppName,
        channel: carrier,
      });
      expect(receive(notice).kind).toBe("rejected");
    },
  );

  function destroyed(channel: AriChannel) {
    return {
      type: "ChannelDestroyed" as const,
      application: CONTROLLER_OPTIONS.stasisAppName,
      channel,
      timestamp: "2026-12-27T00:00:02.000Z",
      cause: 16,
    };
  }

  it.each([
    { leg: "carrier", hangup: false },
    { leg: "media", hangup: false },
    { leg: "media", hangup: true },
  ])(
    "rejects late DTMF_END between $leg destruction and StasisEnd (hangup request $hangup)",
    async ({ leg, hangup }) => {
      const { controller, carrier, attach, receive } = await openCarrier();
      await attach();
      const ws = new FakePbxWebSocket();
      new ExternalMediaSocket(connectionId, ws, controller);
      const input = vi.fn();
      const ended = vi.fn();
      controller.on("call.dtmf", input);
      controller.on("call.carrier_dtmf", input);
      controller.on("call.ended", ended);
      controller.on("call.recording_call_ended", ended);
      ws.fire("message", { data: greeting });
      ws.fire("message", { data: notice });
      expect(ws.closed).toBe(false);

      const channel = leg === "carrier" ? carrier : media;
      if (hangup) {
        await controller.handleEvent({
          type: "ChannelHangupRequest",
          application: CONTROLLER_OPTIONS.stasisAppName,
          channel,
          cause: 16,
        });
      }
      await controller.handleEvent(destroyed(channel));
      expect(ended).not.toHaveBeenCalled();
      expect(ws.closed).toBe(false);
      expect(receive(notice).kind).toBe("rejected");
      ws.fire("message", { data: notice });
      expect(ws.closed).toBe(true);
      expect(input).not.toHaveBeenCalled();
      expect(ended).not.toHaveBeenCalled();

      await controller.handleEvent({
        type: "StasisEnd",
        application: CONTROLLER_OPTIONS.stasisAppName,
        channel: carrier,
        timestamp: "2026-12-27T00:00:03.000Z",
      });
      expect(ended).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId: "session-1" }),
      );
      expect(receive(notice).kind).toBe("rejected");
    },
  );

  it.each(["carrier", "media"])(
    "rejects late carrier ARI input after the %s leg is destroyed",
    async (leg) => {
      const { controller, carrier, attach, receive } = await openCarrier();
      await attach();
      expect(receive(greeting).kind).toBe("media_start");
      const dtmf = vi.fn();
      const evidence = vi.fn();
      controller.on("call.dtmf", dtmf);
      controller.on("call.carrier_dtmf", evidence);
      await controller.handleEvent(tone(carrier));
      expect(dtmf).toHaveBeenCalledOnce();
      expect(evidence).toHaveBeenCalledOnce();
      await controller.handleEvent(
        destroyed(leg === "carrier" ? carrier : media),
      );
      await controller.handleEvent({
        ...tone(carrier),
        digit: "2",
        timestamp: "2026-12-27T00:00:02.500Z",
      });
      expect([dtmf.mock.calls.length, evidence.mock.calls.length]).toEqual([
        1, 1,
      ]);
    },
  );

  it.each(["carrier", "media"])(
    "isolates the destroyed %s leg from another call on the same controller",
    async (leg) => {
      const { controller, carrier, attach, receive } = await openCarrier();
      await attach();
      expect(receive(greeting).kind).toBe("media_start");
      const second = inboundStasisStart("chan-2", LINE_BINDING.dnis, "");
      second.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await controller.handleEvent(second);
      const other = { ...media, id: "em-2", name: "WebSocket/conn-em-2/1" };
      await controller.handleEvent(
        externalMediaStasisStart(other, "session-2"),
      );
      const receiveOther = (data: string) =>
        controller.handleExternalMediaTextFrame("conn-em-2", data);
      const otherNotice = notice.replace("em-1", "em-2");
      expect(receiveOther(greeting.replaceAll("em-1", "em-2")).kind).toBe(
        "media_start",
      );
      expect(receiveOther(notice).kind).toBe("rejected");
      expect(receive(otherNotice).kind).toBe("rejected");
      expect(receiveOther(otherNotice).kind).toBe("dtmf_end");
      const target = leg === "carrier" ? carrier : media;
      const foreign = leg === "carrier" ? second.channel : other;
      await controller.handleEvent(
        destroyed({ ...target, name: foreign.name }),
      );
      expect(receive(notice).kind).toBe("dtmf_end");
      await controller.handleEvent(destroyed(target));
      expect(receiveOther(otherNotice).kind).toBe("dtmf_end");
      expect(receive(notice).kind).toBe("rejected");
    },
  );

  it("ignores old destruction events after both channel IDs and names have been reused", async () => {
    const { ari, controller, carrier, attach, receive } = await openCarrier();
    await attach();
    expect(receive(greeting).kind).toBe("media_start");
    await controller.handleEvent({
      type: "StasisEnd",
      application: CONTROLLER_OPTIONS.stasisAppName,
      channel: carrier,
      timestamp: "2026-12-27T00:00:01.000Z",
    });

    const next = inboundStasisStart(carrier.id, LINE_BINDING.dnis, "");
    next.channel.creationtime = "2026-12-27T00:00:01.100Z";
    const nextMedia = { ...media, creationtime: "2026-12-27T00:00:01.200Z" };
    // Keep the new ARI connection ID while recycling the channel identity.
    ari.onBeforeExternalMediaResponds = (channel) => {
      Object.assign(channel, nextMedia);
    };
    await controller.handleEvent(next);
    await controller.handleEvent(
      externalMediaStasisStart(nextMedia, "session-2"),
    );
    const rx = (data: string) =>
      controller.handleExternalMediaTextFrame("conn-em-2", data);
    const renewed = greeting.replace(
      "connection_id:conn-em-1",
      "connection_id:conn-em-2",
    );
    expect(rx(renewed).kind).toBe("media_start");
    expect(receive(notice).kind).toBe("rejected");
    for (const prior of [carrier, media]) {
      await controller.handleEvent(destroyed(prior));
      expect(rx(notice).kind).toBe("dtmf_end");
    }
    await controller.handleEvent(destroyed(nextMedia));
    expect(rx(notice).kind).toBe("rejected");
  });

  it("rejects an unknown connection, carrier ID, foreign media ID and malformed control frames", async () => {
    const { controller, attach, receive } = await openCarrier();
    await attach();
    expect(receive(greeting).kind).toBe("media_start");
    expect(
      controller.handleExternalMediaTextFrame("conn-other", notice).kind,
    ).toBe("rejected");
    for (const frame of [
      "DTMF_END digit:1 channel_id:chan-1",
      "DTMF_END digit:1 channel_id:em-2",
      "DTMF_END digit:1",
      "DTMF_END digit: channel_id:em-1",
      "DTMF_END digit:11 channel_id:em-1",
      "DTMF_END digit:E channel_id:em-1",
      "DTMF_END digit:X channel_id:em-1",
      "DTMF_END  digit:1 channel_id:em-1",
      "DTMF_END channel_id:em-1 digit:1",
      "DTMF_BEGIN digit:1 channel_id:em-1",
      notice + " digit:1",
      notice + "\n",
    ])
      expect(receive(frame).kind, frame).toBe("rejected");
  });
});

describe("UV-PBX-002: ExternalMediaSocket (the real chan_websocket media transport entry point)", () => {
  async function admittedControllerAndConnection() {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    return { controller, connectionId: "conn-em-1" };
  }

  it("forwards a valid MEDIA_START through the controller and fires onReady with the correlated sessionId", async () => {
    const { controller, connectionId } =
      await admittedControllerAndConnection();
    const ws = new FakePbxWebSocket();
    const ready = vi.fn();
    new ExternalMediaSocket(connectionId, ws, controller, { onReady: ready });

    ws.fire("message", {
      data: buildMediaStartText({
        connectionId,
        channel: `WebSocket/${connectionId}/1`,
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    });

    expect(ready).toHaveBeenCalledWith("session-1");
  });

  it("never forwards inbound binary audio before MEDIA_START is confirmed, and forwards it correctly afterward", async () => {
    const { controller, connectionId } =
      await admittedControllerAndConnection();
    const ws = new FakePbxWebSocket();
    const inbound = vi.fn();
    new ExternalMediaSocket(connectionId, ws, controller, {
      onInboundAudio: inbound,
    });

    const chunk = new Uint8Array([1, 2, 3]);
    ws.fire("message", { data: chunk });
    expect(inbound).not.toHaveBeenCalled();

    ws.fire("message", {
      data: buildMediaStartText({
        connectionId,
        channel: `WebSocket/${connectionId}/1`,
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    });
    ws.fire("message", { data: chunk });
    expect(inbound).toHaveBeenCalledWith("session-1", chunk);
  });

  it("queues outbound audio while MEDIA_XOFF is asserted and flushes it in order on MEDIA_XON (backpressure)", async () => {
    const { controller, connectionId } =
      await admittedControllerAndConnection();
    const ws = new FakePbxWebSocket();
    const mediaSocket = new ExternalMediaSocket(connectionId, ws, controller);
    ws.fire("message", {
      data: buildMediaStartText({
        connectionId,
        channel: `WebSocket/${connectionId}/1`,
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    });

    ws.fire("message", { data: "MEDIA_XOFF" });
    const first = new Uint8Array([1]);
    const second = new Uint8Array([2]);
    mediaSocket.sendAudio(first);
    mediaSocket.sendAudio(second);
    expect(ws.sent).toEqual([]);

    ws.fire("message", { data: "MEDIA_XON" });
    expect(ws.sent).toEqual([first, second]);
  });

  it("closes the socket, sending HANGUP first, when the controller rejects a text frame", async () => {
    const { controller } = await admittedControllerAndConnection();
    const ws = new FakePbxWebSocket();
    const closed = vi.fn();
    new ExternalMediaSocket("never-registered-connection", ws, controller, {
      onClosed: closed,
    });

    ws.fire("message", { data: "SOMETHING_ELSE" });

    expect(ws.sent).toEqual(["HANGUP"]);
    expect(ws.closed).toBe(true);
  });
});

describe("UV-PBX-002: PbxGateway (admission, media correlation, audio relay and DTMF through the real composed entry points)", () => {
  it("drives a full call -- ARI admission, ExternalMedia pairing, bidirectional audio and DTMF -- through the actual composition, doubling only the ARI/WS transports and the admission port", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    }));
    const ariSockets: FakePbxWebSocket[] = [];
    const mediaSockets: FakePbxWebSocket[] = [];
    const gateway = new PbxGateway(
      {
        stasisAppName: "drts-voice",
        carrierEndpointName: "carrier-trunk",
        negotiatedFormat: "ulaw",
        ariHttpBaseUrl: "http://pbx.local:8088",
        ariWsBaseUrl: "ws://pbx.local:8088",
        ariUsername: "ari-user",
        ariPassword: "ari-pass",
      },
      ari,
      admission,
      fakePbxWebSocketFactory(mediaSockets),
      fakePbxWebSocketFactory(ariSockets),
    );

    const ready = vi.fn();
    const audioInbound = vi.fn();
    const dtmf = vi.fn();
    gateway.on("media.ready", ready);
    gateway.on("audio.inbound", audioInbound);
    gateway.controller.on("call.dtmf", dtmf);

    gateway.start();
    expect(ariSockets).toHaveLength(1);
    ariSockets[0]!.fire("open", {});

    // The inbound call arrives entirely through the real ARI event-stream
    // entry point (a JSON text frame), not a direct call into the
    // controller.
    ariSockets[0]!.fire("message", {
      data: JSON.stringify({
        type: "StasisStart",
        application: "drts-voice",
        args: ["0288001000", "0912345678"],
        channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      }),
    });
    await flushAsync();
    await flushAsync();

    expect(mediaSockets).toHaveLength(1);
    expect(mediaSockets[0]!.url).toContain("/media/conn-em-1");

    mediaSockets[0]!.fire("message", {
      data: buildMediaStartText({
        connectionId: "conn-em-1",
        channel: "WebSocket/conn-em-1/1",
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    });
    expect(ready).toHaveBeenCalledWith({ sessionId: "session-1" });

    const inboundChunk = new Uint8Array([9, 9, 9]);
    mediaSockets[0]!.fire("message", { data: inboundChunk });
    expect(audioInbound).toHaveBeenCalledWith({
      sessionId: "session-1",
      chunk: inboundChunk,
    });

    const outboundChunk = new Uint8Array([1, 2]);
    gateway.sendAudio("session-1", outboundChunk);
    expect(mediaSockets[0]!.sent).toContainEqual(outboundChunk);

    // DTMF, also entirely through the real ARI event-stream entry point.
    ariSockets[0]!.fire("message", {
      data: JSON.stringify({
        type: "ChannelDtmfReceived",
        application: "drts-voice",
        channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
        digit: "5",
      }),
    });
    expect(dtmf).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      digit: "5",
    });

    await expect(gateway.drain(10, () => false)).resolves.toBe(true);
    expect(ariSockets[0]!.closed).toBe(false);
    expect(mediaSockets[0]!.closed).toBe(false);

    gateway.stop();
    expect(ariSockets[0]!.closed).toBe(true);
    expect(mediaSockets[0]!.closed).toBe(true);
  });
});

describe("paired carrier media start phase", () => {
  function open(
    paired = true,
    eligible = true,
    options?: {
      carrierLegId?: string | undefined;
      failPairedBridge?: boolean;
      admitImpl?: (dnis: string) => PbxCallAdmission;
    },
  ) {
    const baseAri = new FakeAriClient();
    const ari = Object.assign(baseAri, {
      verifyPairedRecordingBridge: async () => {},
      armPairedRecording: async () => {},
      readPairedRecording: async () => {
        throw new Error("unexpected read");
      },
      readFinalPairedRecording: async () => {
        throw new Error("unexpected final");
      },
    });
    if (options?.failPairedBridge) {
      const originalCreateBridge =
        FakeAriClient.prototype.createBridge.bind(ari);
      ari.createBridge = async (bridgeId: string, bridgeType?: string) => {
        if (bridgeType === "drts_paired") {
          ari.calls.push(`createBridge:${bridgeId}:drts_paired_failed`);
          throw new Error("paired bridge unavailable");
        }
        return originalCreateBridge(bridgeId);
      };
    }
    const carrierLegId =
      options && "carrierLegId" in options
        ? options.carrierLegId
        : "carrier-leg";
    const controller = new StasisCallController(
      ari,
      fakeAdmissionPort(
        options?.admitImpl ??
          (() => ({
            sessionId: "session-1",
            ...(carrierLegId !== undefined ? { carrierLegId } : {}),
            recordingEligible: eligible,
            callAuthorityToken: "token-1",
            lineCapability: FIXTURE_LINE_CAPABILITY,
          })),
      ),
      { ...CONTROLLER_OPTIONS, pairedRecording: paired },
    );
    const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
    inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
    const pending = controller.handleEvent(inbound);
    const created = () =>
      ari.calls.filter((c) => c.startsWith("createExternalMedia:"));
    return { ari, controller, inbound, pending, created };
  }

  it.each([0, 4, 12, 19])(
    "requests a paired leg early in the next period from offset %i",
    async (offset) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z") + offset,
      });
      try {
        const { ari, pending, created } = open();
        await vi.advanceTimersByTimeAsync(23 - offset);
        expect(
          ari.calls.some((c) =>
            c.startsWith("addToBridge:bridge-session-1-paired-"),
          ),
        ).toBe(true);
        expect(created()).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        await pending;
        expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const)(
    "does not allocate media after %s during the paired wait",
    async (type) => {
      vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:01.000Z") });
      try {
        const { ari, inbound, controller, pending, created } = open();
        const admitted = vi.fn();
        controller.on("call.admitted", admitted);
        await vi.advanceTimersByTimeAsync(3);
        expect(ari.bridgeMembership.size).toBe(1);
        expect(vi.getTimerCount()).toBe(1);
        const event = {
          application: inbound.application,
          channel: inbound.channel,
        };
        if (type === "ChannelDestroyed") {
          await controller.handleEvent({
            ...event,
            type,
            cause: 16,
            timestamp: "2026-12-27T00:00:01.003Z",
          });
        } else if (type === "StasisEnd") {
          await controller.handleEvent({ ...event, type });
        } else {
          await controller.handleEvent({ ...event, type });
        }
        expect(vi.getTimerCount()).toBe(0);
        await pending;
        expect(created()).toEqual([]);
        expect(admitted).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(25);
        expect(created()).toEqual([]);
        if (type === "ChannelDestroyed") {
          await controller.handleEvent({ ...event, type: "StasisEnd" });
        }
        expect(ari.bridgeMembership.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    [true, false],
    [false, true],
  ])(
    "keeps the ordinary bridge immediate (paired %s, eligible %s)",
    async (paired, eligible) => {
      vi.useFakeTimers();
      try {
        const { pending, created } = open(paired, eligible);
        await vi.advanceTimersByTimeAsync(0);
        expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);
        expect(vi.getTimerCount()).toBe(0);
        await pending;
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps fallback bridge immediate when paired bridge creation fails", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:01.000Z") });
    try {
      const { ari, pending, created } = open(true, true, {
        failPairedBridge: true,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        ari.calls.some((c) => c.startsWith("addToBridge:bridge-session-1:")),
      ).toBe(true);
      expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);
      expect(vi.getTimerCount()).toBe(0);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps ordinary bridge immediate when carrierLegId is missing", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:01.000Z") });
    try {
      const { pending, created } = open(true, true, {
        carrierLegId: undefined,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);
      expect(vi.getTimerCount()).toBe(0);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a premature ExternalMedia StasisStart during paired wait without breaking the call", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:01.000Z") });
    try {
      const { ari, controller, pending, created } = open();
      const rejected = vi.fn();
      const attached = vi.fn();
      controller.on("call.rejected", rejected);
      controller.on("call.media_attached", attached);

      await vi.advanceTimersByTimeAsync(3);
      expect(created()).toEqual([]);
      await controller.handleEvent(
        externalMediaStasisStart(
          { id: "em-premature", name: "WebSocket/premature/1" },
          "session-1",
        ),
      );
      expect(rejected).toHaveBeenCalledWith({
        channelId: "em-premature",
        reason: "stale_external_media_correlation",
      });
      expect(ari.hungUp).toContain("em-premature");

      await vi.advanceTimersByTimeAsync(21);
      await pending;
      expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);

      await controller.handleEvent(
        externalMediaStasisStart(
          { id: "em-1", name: "WebSocket/conn-em-1/1" },
          "session-1",
        ),
      );
      expect(attached).toHaveBeenCalledWith({
        channelId: "chan-1",
        sessionId: "session-1",
        carrierLegId: "carrier-leg",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("attaches a legitimate early ExternalMedia StasisStart arriving after paired wait", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:01.000Z") });
    try {
      const { ari, controller, pending } = open();
      const attached = vi.fn();
      controller.on("call.media_attached", attached);
      let early: Promise<void> | undefined;
      ari.onBeforeExternalMediaResponds = (channel) => {
        early = controller.handleEvent(
          externalMediaStasisStart(channel, "session-1"),
        );
      };

      await vi.advanceTimersByTimeAsync(24);
      await pending;
      await early;
      expect(
        ari.calls.some(
          (c) =>
            c.startsWith("addToBridge:bridge-session-1-paired-") &&
            c.endsWith(":em-1"),
        ),
      ).toBe(true);
      expect(attached).toHaveBeenCalledWith({
        channelId: "chan-1",
        sessionId: "session-1",
        carrierLegId: "carrier-leg",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores duplicate inbound StasisStart replay during paired wait", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:01.000Z") });
    try {
      const { controller, inbound, pending, created } = open();
      const replayed = vi.fn();
      controller.on("call.replay_ignored", replayed);

      await vi.advanceTimersByTimeAsync(3);
      expect(vi.getTimerCount()).toBe(1);
      await controller.handleEvent(inbound);
      expect(replayed).toHaveBeenCalledWith({ channelId: "chan-1" });
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(21);
      await pending;
      expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles hangup and immediate channelId/sessionId re-entry during paired wait", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:01.000Z") });
    try {
      const { controller, inbound, pending, created } = open();
      await vi.advanceTimersByTimeAsync(3);
      expect(vi.getTimerCount()).toBe(1);

      await controller.handleEvent({
        type: "StasisEnd",
        application: inbound.application,
        channel: inbound.channel,
      });
      expect(vi.getTimerCount()).toBe(0);

      const second = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      second.channel.creationtime = "2026-12-27T00:00:01.003Z";
      const secondPending = controller.handleEvent(second);
      await pending;
      expect(created()).toEqual([]);

      await vi.advanceTimersByTimeAsync(20);
      expect(created()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await secondPending;
      expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let a superseded call allocate media or clear the newer session binding", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:01.000Z") });
    try {
      const { ari, controller, inbound, pending, created } = open(true, true, {
        admitImpl: (dnis) => ({
          sessionId: "session-1",
          carrierLegId:
            dnis === LINE_BINDING.dnis ? "carrier-leg-1" : "carrier-leg-2",
          recordingEligible: dnis === LINE_BINDING.dnis,
          callAuthorityToken: "token-1",
          lineCapability: FIXTURE_LINE_CAPABILITY,
        }),
      });
      await vi.advanceTimersByTimeAsync(5);
      expect(created()).toEqual([]);

      const second = inboundStasisStart("chan-2", "0288001001", "");
      second.channel.creationtime = "2026-12-27T00:00:01.005Z";
      await controller.handleEvent(second);
      expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(25);
      await pending;
      expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);
      expect(vi.getTimerCount()).toBe(0);

      await controller.handleEvent({
        type: "StasisEnd",
        application: inbound.application,
        channel: inbound.channel,
      });
      const attached = vi.fn();
      controller.on("call.media_attached", attached);
      await controller.handleEvent(
        externalMediaStasisStart(
          { id: "em-1", name: "WebSocket/conn-em-1/1" },
          "session-1",
        ),
      );
      expect(attached).toHaveBeenCalledWith({
        channelId: "chan-2",
        sessionId: "session-1",
        carrierLegId: "carrier-leg-2",
      });
      expect(
        ari.calls.some((c) => c === "addToBridge:bridge-session-1:em-1"),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores spoofed or pre-creation ChannelDestroyed during paired wait", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:01.000Z") });
    try {
      const { controller, inbound, pending, created } = open();
      await vi.advanceTimersByTimeAsync(3);
      expect(vi.getTimerCount()).toBe(1);

      await controller.handleEvent({
        type: "ChannelDestroyed",
        application: inbound.application,
        channel: { ...inbound.channel, name: "PJSIP/carrier-trunk-other" },
        cause: 16,
        timestamp: "2026-12-27T00:00:01.003Z",
      });
      await controller.handleEvent({
        type: "ChannelDestroyed",
        application: inbound.application,
        channel: inbound.channel,
        cause: 16,
        timestamp: "2026-12-26T23:59:59.000Z",
      });
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(21);
      await pending;
      expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hangs up freshly created ExternalMedia when carrier ChannelDestroyed arrives in flight after paired wait", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:01.000Z") });
    try {
      const { ari, controller, inbound, pending, created } = open();
      const gate = deferred<AriChannel>();
      const ready = vi.fn();
      const admitted = vi.fn();
      controller.on("media.connection_ready", ready);
      controller.on("call.admitted", admitted);
      ari.createExternalMediaChannel = async (params) => {
        ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
        return gate.promise;
      };

      await vi.advanceTimersByTimeAsync(24);
      expect(created()).toEqual(["createExternalMedia:session-1:ulaw"]);

      const earlyCandidate = controller.handleEvent(
        externalMediaStasisStart(
          { id: "em-early", name: "WebSocket/early/1" },
          "session-1",
        ),
      );
      await controller.handleEvent({
        type: "ChannelDestroyed",
        application: inbound.application,
        channel: inbound.channel,
        cause: 16,
        timestamp: "2026-12-27T00:00:01.025Z",
      });
      await earlyCandidate;

      gate.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await pending;

      expect(ari.hungUp).toContain("em-1");
      expect(ari.hungUp).toContain("em-early");
      expect(ready).not.toHaveBeenCalled();
      expect(admitted).not.toHaveBeenCalled();

      await controller.handleEvent({
        type: "StasisEnd",
        application: inbound.application,
        channel: inbound.channel,
      });
      expect(ari.bridgeMembership.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  function createPairedGatewayFixture(options?: {
    paired?: boolean;
    deferSocketClose?: boolean;
    admitImpl?: (dnis: string, providerCallId: string) => PbxCallAdmission;
  }) {
    const baseAri = new FakeAriClient();
    const ari = Object.assign(baseAri, {
      verifyPairedRecordingBridge: async () => {},
      armPairedRecording: async () => {},
      readPairedRecording: async () => {
        throw new Error("unexpected read");
      },
      readFinalPairedRecording: async () => {
        throw new Error("unexpected final");
      },
    });
    const mediaSockets: FakePbxWebSocket[] = [];
    const ariSockets: FakePbxWebSocket[] = [];
    const mediaSocketFactory: PbxWebSocketFactory = options?.deferSocketClose
      ? (url: string) => {
          class DeferredCloseWebSocket extends FakePbxWebSocket {
            override close(code?: number, reason?: string): void {
              this.closed = true;
              this.closeCode = code;
              this.closeReason = reason;
            }
          }
          const socket = new DeferredCloseWebSocket();
          socket.url = url;
          mediaSockets.push(socket);
          return socket;
        }
      : fakePbxWebSocketFactory(mediaSockets);
    const admission: PbxAdmissionPort = {
      async admitCall(input) {
        if (options?.admitImpl) {
          return options.admitImpl(input.dnis, input.providerCallId);
        }
        return {
          sessionId: "session-1",
          carrierLegId:
            input.dnis === LINE_BINDING.dnis
              ? "carrier-leg-1"
              : "carrier-leg-2",
          recordingEligible: input.dnis === LINE_BINDING.dnis,
          callAuthorityToken: "token-1",
          lineCapability: FIXTURE_LINE_CAPABILITY,
        };
      },
    };
    const gateway = new PbxGateway(
      {
        stasisAppName: "drts-voice",
        carrierEndpointName: "carrier-trunk",
        negotiatedFormat: "ulaw",
        pairedRecording: options?.paired ?? true,
        ariHttpBaseUrl: "http://pbx.local:8088",
        ariWsBaseUrl: "ws://pbx.local:8088",
        ariUsername: "ari-user",
        ariPassword: "ari-pass",
      },
      ari,
      admission,
      mediaSocketFactory,
      fakePbxWebSocketFactory(ariSockets),
    );
    gateway.start();
    ariSockets[0]!.fire("open", {});
    const fireAri = async (event: unknown) => {
      ariSockets[0]!.fire("message", { data: JSON.stringify(event) });
      await flushAsync();
      await flushAsync();
    };
    const sendMediaStart = (socket: FakePbxWebSocket, connectionId: string) => {
      socket.fire("message", {
        data: buildMediaStartText({
          connectionId,
          channel: `WebSocket/${connectionId}/1`,
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
    };
    const countBinaryFrames = (socket: FakePbxWebSocket) =>
      socket.sent.filter((frame) => frame instanceof Uint8Array).length;
    return {
      ari,
      gateway,
      mediaSockets,
      ariSockets,
      fireAri,
      sendMediaStart,
      countBinaryFrames,
    };
  }

  // Finding 1: carrier ChannelDestroyed before sessionIdToCall binding
  it("prevents media scheduling and creation when verified carrier ChannelDestroyed arrives before addChannelToBridge resolves", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const gate = deferred<void>();
      ari.addToBridgeGate = { channelId: "chan-1", promise: gate.promise };
      const ready = vi.fn();
      const admitted = vi.fn();
      const ended = vi.fn();
      gateway.controller.on("media.connection_ready", ready);
      gateway.controller.on("call.admitted", admitted);
      gateway.controller.on("call.ended", ended);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(inbound);
      expect(
        ari.calls.some((c) =>
          c.startsWith("addToBridge:bridge-session-1-paired-"),
        ),
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      await fireAri({
        type: "ChannelDestroyed",
        application: inbound.application,
        channel: inbound.channel,
        cause: 16,
        timestamp: "2026-12-27T00:00:01.001Z",
      });

      gate.resolve();
      await vi.advanceTimersByTimeAsync(25);
      await flushAsync();

      expect(
        ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
      ).toEqual([]);
      expect(ready).not.toHaveBeenCalled();
      expect(admitted).not.toHaveBeenCalled();
      expect(mediaSockets).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(ari.bridgeMembership.size).toBe(0);

      await fireAri({
        type: "StasisEnd",
        application: inbound.application,
        channel: inbound.channel,
        timestamp: "2026-12-27T00:00:01.026Z",
      });
      expect(ended).toHaveBeenCalledTimes(1);
      expect(ari.bridgeMembership.size).toBe(0);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["StasisEnd", "ChannelHangupRequest"] as const)(
    "prevents media creation when %s arrives before addChannelToBridge resolves (Finding 1 control)",
    async (type) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const gate = deferred<void>();
        ari.addToBridgeGate = { channelId: "chan-1", promise: gate.promise };
        const ready = vi.fn();
        const admitted = vi.fn();
        gateway.controller.on("media.connection_ready", ready);
        gateway.controller.on("call.admitted", admitted);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(1);
        await fireAri({
          type,
          application: inbound.application,
          channel: inbound.channel,
          timestamp: "2026-12-27T00:00:01.001Z",
        });

        gate.resolve();
        await vi.advanceTimersByTimeAsync(25);
        await flushAsync();

        expect(
          ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
        ).toEqual([]);
        expect(ready).not.toHaveBeenCalled();
        expect(admitted).not.toHaveBeenCalled();
        expect(mediaSockets).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(ari.bridgeMembership.size).toBe(0);
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("ignores spoofed, wrong-creationtime, and pre-creation ChannelDestroyed before addChannelToBridge resolves (Finding 1 control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const gate = deferred<void>();
      ari.addToBridgeGate = { channelId: "chan-1", promise: gate.promise };
      const ready = vi.fn();
      const admitted = vi.fn();
      gateway.controller.on("media.connection_ready", ready);
      gateway.controller.on("call.admitted", admitted);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(1);

      await fireAri({
        type: "ChannelDestroyed",
        application: inbound.application,
        channel: { ...inbound.channel, name: "PJSIP/carrier-trunk-other" },
        cause: 16,
        timestamp: "2026-12-27T00:00:01.001Z",
      });
      await fireAri({
        type: "ChannelDestroyed",
        application: inbound.application,
        channel: {
          ...inbound.channel,
          creationtime: "2026-12-26T23:59:58.000Z",
        },
        cause: 16,
        timestamp: "2026-12-27T00:00:01.001Z",
      });
      await fireAri({
        type: "ChannelDestroyed",
        application: inbound.application,
        channel: inbound.channel,
        cause: 16,
        timestamp: "2026-12-26T23:59:59.000Z",
      });

      gate.resolve();
      await vi.advanceTimersByTimeAsync(25);
      await flushAsync();

      expect(
        ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
      ).toEqual(["createExternalMedia:session-1:ulaw"]);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(admitted).toHaveBeenCalledTimes(1);
      expect(mediaSockets).toHaveLength(1);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Finding 2: old call teardown / endCall must not kill re-entered call on PbxGateway
  it("does not close the replacement chan-2 media socket when superseded chan-1 StasisEnd completes", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const {
        ari,
        gateway,
        mediaSockets,
        fireAri,
        sendMediaStart,
        countBinaryFrames,
      } = createPairedGatewayFixture();
      const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      first.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(first);
      await vi.advanceTimersByTimeAsync(3);
      expect(
        ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
      ).toEqual([]);

      const second = inboundStasisStart("chan-2", "0288001001", "");
      second.channel.creationtime = "2026-12-27T00:00:01.003Z";
      await fireAri(second);
      expect(mediaSockets).toHaveLength(1);

      await fireAri(
        externalMediaStasisStart(
          { id: "em-1", name: "WebSocket/conn-em-1/1" },
          "session-1",
        ),
      );
      sendMediaStart(mediaSockets[0]!, "conn-em-1");
      const discarded = vi.fn();
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(1),
          undefined,
          discarded,
        ),
      ).toBeUndefined();
      expect(discarded).not.toHaveBeenCalled();
      expect(countBinaryFrames(mediaSockets[0]!)).toBe(1);

      await fireAri({
        type: "StasisEnd",
        application: first.application,
        channel: first.channel,
        timestamp: "2026-12-27T00:00:01.004Z",
      });

      expect(
        ari.calls.some((c) =>
          c.startsWith("destroyBridge:bridge-session-1-paired-"),
        ),
      ).toBe(true);
      expect(ari.hungUp).toContain("chan-1");
      expect(mediaSockets[0]!.closed).toBe(false);
      expect(
        gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-1"),
      ).toBe(true);
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(2),
          undefined,
          discarded,
        ),
      ).toBeUndefined();
      expect(discarded).not.toHaveBeenCalled();
      expect(countBinaryFrames(mediaSockets[0]!)).toBe(2);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not close the new socket or hang up reused chan-1 when an older StasisEnd finishes after same-ID re-entry", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const {
        ari,
        gateway,
        mediaSockets,
        fireAri,
        sendMediaStart,
        countBinaryFrames,
      } = createPairedGatewayFixture();
      const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      first.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(first);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();
      expect(mediaSockets).toHaveLength(1);
      await fireAri(
        externalMediaStasisStart(
          { id: "em-1", name: "WebSocket/conn-em-1/1" },
          "session-1",
        ),
      );
      sendMediaStart(mediaSockets[0]!, "conn-em-1");

      const removeGate = deferred<void>();
      const origRemove =
        FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
      let gated = true;
      ari.removeChannelFromBridge = async (bridgeId, channelId) => {
        if (gated && channelId === "chan-1") {
          gated = false;
          ari.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
          await removeGate.promise;
          ari.bridgeMembership.get(bridgeId)?.delete(channelId);
          return;
        }
        return origRemove(bridgeId, channelId);
      };

      await fireAri({
        type: "StasisEnd",
        application: first.application,
        channel: first.channel,
        timestamp: "2026-12-27T00:00:01.030Z",
      });

      const second = inboundStasisStart("chan-1", "0288001001", "");
      second.channel.creationtime = "2026-12-27T00:00:01.031Z";
      await fireAri(second);
      expect(mediaSockets).toHaveLength(2);
      await fireAri(
        externalMediaStasisStart(
          { id: "em-2", name: "WebSocket/conn-em-2/1" },
          "session-1",
        ),
      );
      sendMediaStart(mediaSockets[1]!, "conn-em-2");

      const discarded = vi.fn();
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(3),
          undefined,
          discarded,
        ),
      ).toBeUndefined();
      expect(discarded).not.toHaveBeenCalled();
      expect(countBinaryFrames(mediaSockets[1]!)).toBe(1);

      removeGate.resolve();
      await flushAsync();
      await flushAsync();

      expect(ari.hungUp).not.toContain("chan-1");
      expect(ari.hungUp).toContain("em-1");
      expect(
        ari.calls.some((c) =>
          c.startsWith("destroyBridge:bridge-session-1-paired-"),
        ),
      ).toBe(true);
      expect(mediaSockets[1]!.closed).toBe(false);
      expect(
        gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
      ).toBe(true);
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(4),
          undefined,
          discarded,
        ),
      ).toBeUndefined();
      expect(discarded).not.toHaveBeenCalled();
      expect(countBinaryFrames(mediaSockets[1]!)).toBe(2);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers both frames when the previous chan-1 teardown finishes before same-ID re-entry (Finding 2 control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const {
        ari,
        gateway,
        mediaSockets,
        fireAri,
        sendMediaStart,
        countBinaryFrames,
      } = createPairedGatewayFixture();
      const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      first.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(first);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();
      await fireAri(
        externalMediaStasisStart(
          { id: "em-1", name: "WebSocket/conn-em-1/1" },
          "session-1",
        ),
      );
      sendMediaStart(mediaSockets[0]!, "conn-em-1");

      await fireAri({
        type: "StasisEnd",
        application: first.application,
        channel: first.channel,
        timestamp: "2026-12-27T00:00:01.030Z",
      });
      expect(ari.hungUp).toContain("chan-1");

      const second = inboundStasisStart("chan-1", "0288001001", "");
      second.channel.creationtime = "2026-12-27T00:00:01.031Z";
      await fireAri(second);
      await fireAri(
        externalMediaStasisStart(
          { id: "em-2", name: "WebSocket/conn-em-2/1" },
          "session-1",
        ),
      );
      sendMediaStart(mediaSockets[1]!, "conn-em-2");

      const discarded = vi.fn();
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(5),
          undefined,
          discarded,
        ),
      ).toBeUndefined();
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(6),
          undefined,
          discarded,
        ),
      ).toBeUndefined();
      expect(discarded).not.toHaveBeenCalled();
      expect(countBinaryFrames(mediaSockets[1]!)).toBe(2);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Reopen Finding 2 (DEV-41 integrated): late close/error/binary on superseded socket
  it.each([
    { trigger: "close" as const, deferSocketClose: false },
    { trigger: "close" as const, deferSocketClose: true },
    { trigger: "error" as const, deferSocketClose: false },
    { trigger: "error" as const, deferSocketClose: true },
  ])(
    "isolates late socket $trigger (deferSocketClose=$deferSocketClose) after same-ID paired re-entry without closing replacement or emitting media.closed",
    async ({ trigger, deferSocketClose }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const {
          ari,
          gateway,
          mediaSockets,
          fireAri,
          sendMediaStart,
          countBinaryFrames,
        } = createPairedGatewayFixture({ deferSocketClose });
        const mediaClosed = vi.fn();
        gateway.on("media.closed", mediaClosed);

        const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        first.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(first);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        expect(mediaSockets).toHaveLength(1);
        await fireAri(
          externalMediaStasisStart(
            { id: "em-1", name: "WebSocket/conn-em-1/1" },
            "session-1",
          ),
        );
        sendMediaStart(mediaSockets[0]!, "conn-em-1");

        const removeGate = deferred<void>();
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        let gated = true;
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (gated && channelId === "chan-1") {
            gated = false;
            ari.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };

        await vi.advanceTimersByTimeAsync(6);
        await fireAri({
          type: "StasisEnd",
          application: first.application,
          channel: first.channel,
          timestamp: "2026-12-27T00:00:01.030Z",
        });

        await vi.advanceTimersByTimeAsync(1);
        const second = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        second.channel.creationtime = "2026-12-27T00:00:01.031Z";
        await fireAri(second);
        await vi.advanceTimersByTimeAsync(13);
        await flushAsync();
        expect(mediaSockets).toHaveLength(2);
        await fireAri(
          externalMediaStasisStart(
            { id: "em-2", name: "WebSocket/conn-em-2/1" },
            "session-1",
          ),
        );
        sendMediaStart(mediaSockets[1]!, "conn-em-2");

        const discarded = vi.fn();
        expect(
          gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(1),
            undefined,
            discarded,
          ),
        ).toBeUndefined();
        expect(discarded).not.toHaveBeenCalled();
        expect(countBinaryFrames(mediaSockets[1]!)).toBe(1);

        removeGate.resolve();
        await flushAsync();
        await flushAsync();

        if (trigger === "close") {
          mediaSockets[0]!.close(1000);
          if (deferSocketClose) {
            mediaSockets[0]!.fire("close", { code: 1000 });
          }
        } else {
          mediaSockets[0]!.fire("error");
        }

        expect(mediaClosed).not.toHaveBeenCalled();
        expect(mediaSockets[0]!.closed).toBe(true);
        expect(mediaSockets[0]!.sent).toContain("HANGUP");
        expect(mediaSockets[1]!.closed).toBe(false);
        expect(
          gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
        ).toBe(true);
        expect(
          gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(2),
            undefined,
            discarded,
          ),
        ).toBeUndefined();
        expect(discarded).not.toHaveBeenCalled();
        expect(countBinaryFrames(mediaSockets[1]!)).toBe(2);
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([false, true] as const)(
    "drops late binary audio from superseded socket (deferSocketClose=%s) after same-ID paired re-entry",
    async (deferSocketClose) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const {
          ari,
          gateway,
          mediaSockets,
          fireAri,
          sendMediaStart,
          countBinaryFrames,
        } = createPairedGatewayFixture({ deferSocketClose });
        const inboundAudio = vi.fn();
        const mediaClosed = vi.fn();
        gateway.on("audio.inbound", inboundAudio);
        gateway.on("media.closed", mediaClosed);

        const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        first.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(first);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        await fireAri(
          externalMediaStasisStart(
            { id: "em-1", name: "WebSocket/conn-em-1/1" },
            "session-1",
          ),
        );
        sendMediaStart(mediaSockets[0]!, "conn-em-1");

        const removeGate = deferred<void>();
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        let gated = true;
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (gated && channelId === "chan-1") {
            gated = false;
            ari.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };

        await vi.advanceTimersByTimeAsync(6);
        await fireAri({
          type: "StasisEnd",
          application: first.application,
          channel: first.channel,
          timestamp: "2026-12-27T00:00:01.030Z",
        });

        await vi.advanceTimersByTimeAsync(1);
        const second = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        second.channel.creationtime = "2026-12-27T00:00:01.031Z";
        await fireAri(second);
        await vi.advanceTimersByTimeAsync(13);
        await flushAsync();
        await fireAri(
          externalMediaStasisStart(
            { id: "em-2", name: "WebSocket/conn-em-2/1" },
            "session-1",
          ),
        );
        sendMediaStart(mediaSockets[1]!, "conn-em-2");

        const discarded = vi.fn();
        expect(
          gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(1),
            undefined,
            discarded,
          ),
        ).toBeUndefined();
        expect(countBinaryFrames(mediaSockets[1]!)).toBe(1);

        removeGate.resolve();
        await flushAsync();
        await flushAsync();

        mediaSockets[0]!.fire("message", {
          data: new Uint8Array(160).fill(0xaa),
        });
        mediaSockets[1]!.fire("message", {
          data: new Uint8Array(160).fill(0x55),
        });

        expect(mediaClosed).not.toHaveBeenCalled();
        expect(inboundAudio).toHaveBeenCalledTimes(1);
        expect(inboundAudio).toHaveBeenCalledWith({
          sessionId: "session-1",
          chunk: new Uint8Array(160).fill(0x55),
        });
        expect(
          gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(2),
            undefined,
            discarded,
          ),
        ).toBeUndefined();
        expect(discarded).not.toHaveBeenCalled();
        expect(countBinaryFrames(mediaSockets[1]!)).toBe(2);
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("delivers both frames on replacement socket when prior socket closes before re-entry (Finding 2 control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const {
        gateway,
        mediaSockets,
        fireAri,
        sendMediaStart,
        countBinaryFrames,
      } = createPairedGatewayFixture();
      const mediaClosed = vi.fn();
      gateway.on("media.closed", mediaClosed);

      const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      first.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(first);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();
      await fireAri(
        externalMediaStasisStart(
          { id: "em-1", name: "WebSocket/conn-em-1/1" },
          "session-1",
        ),
      );
      sendMediaStart(mediaSockets[0]!, "conn-em-1");

      await vi.advanceTimersByTimeAsync(6);
      mediaSockets[0]!.close(1000);
      await fireAri({
        type: "StasisEnd",
        application: first.application,
        channel: first.channel,
        timestamp: "2026-12-27T00:00:01.030Z",
      });
      const priorClosedCount = mediaClosed.mock.calls.length;

      await vi.advanceTimersByTimeAsync(1);
      const second = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      second.channel.creationtime = "2026-12-27T00:00:01.031Z";
      await fireAri(second);
      await vi.advanceTimersByTimeAsync(13);
      await flushAsync();
      await fireAri(
        externalMediaStasisStart(
          { id: "em-2", name: "WebSocket/conn-em-2/1" },
          "session-1",
        ),
      );
      sendMediaStart(mediaSockets[1]!, "conn-em-2");

      const discarded = vi.fn();
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(7),
          undefined,
          discarded,
        ),
      ).toBeUndefined();
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(8),
          undefined,
          discarded,
        ),
      ).toBeUndefined();
      expect(discarded).not.toHaveBeenCalled();
      expect(mediaClosed).toHaveBeenCalledTimes(priorClosedCount);
      expect(countBinaryFrames(mediaSockets[1]!)).toBe(2);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Finding 3: early ExternalMedia leg terminated before createExternalMediaChannel responds
  it.each(["StasisEnd", "ChannelDestroyed"] as const)(
    "does not open a media socket or attach when an early ExternalMedia leg emits matching %s before create responds",
    async (type) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const createGate = deferred<AriChannel>();
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return createGate.promise;
        };
        const ready = vi.fn();
        const attached = vi.fn();
        const admitted = vi.fn();
        gateway.controller.on("media.connection_ready", ready);
        gateway.controller.on("call.media_attached", attached);
        gateway.controller.on("call.admitted", admitted);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);
        expect(
          ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
        ).toEqual(["createExternalMedia:session-1:ulaw"]);

        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        await fireAri(externalMediaStasisStart(emChannel, "session-1"));
        await fireAri({
          type,
          application: inbound.application,
          channel: emChannel,
          ...(type === "ChannelDestroyed" ? { cause: 16 } : {}),
          timestamp: "2026-12-27T00:00:01.025Z",
        });

        createGate.resolve({
          ...emChannel,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await flushAsync();
        await flushAsync();

        expect(ready).not.toHaveBeenCalled();
        expect(mediaSockets).toHaveLength(0);
        expect(
          ari.calls.filter(
            (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
          ),
        ).toEqual([]);
        expect(attached).not.toHaveBeenCalled();
        expect(admitted).not.toHaveBeenCalled();
        if (type === "ChannelDestroyed") {
          expect(ari.hungUp).not.toContain("em-1");
        } else {
          expect(ari.hungUp).toContain("em-1");
        }

        await fireAri({
          type: "StasisEnd",
          application: inbound.application,
          channel: inbound.channel,
          timestamp: "2026-12-27T00:00:01.030Z",
        });
        expect(ari.bridgeMembership.size).toBe(0);
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["StasisEnd", "ChannelDestroyed", "none"] as const)(
    "still attaches early ExternalMedia for %s termination control",
    async (mode) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const createGate = deferred<AriChannel>();
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return createGate.promise;
        };
        const ready = vi.fn();
        const attached = vi.fn();
        const admitted = vi.fn();
        gateway.controller.on("media.connection_ready", ready);
        gateway.controller.on("call.media_attached", attached);
        gateway.controller.on("call.admitted", admitted);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);

        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        await fireAri(externalMediaStasisStart(emChannel, "session-1"));
        if (mode !== "none") {
          await fireAri({
            type: mode,
            application: inbound.application,
            channel: {
              ...emChannel,
              creationtime: "2026-12-27T00:00:00.500Z",
            },
            ...(mode === "ChannelDestroyed" ? { cause: 16 } : {}),
            timestamp: "2026-12-27T00:00:01.025Z",
          });
        }

        createGate.resolve({
          ...emChannel,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await flushAsync();
        await flushAsync();

        expect(ready).toHaveBeenCalledTimes(1);
        expect(mediaSockets).toHaveLength(1);
        expect(
          ari.calls.filter(
            (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
          ),
        ).toHaveLength(1);
        expect(attached).toHaveBeenCalledTimes(1);
        expect(admitted).toHaveBeenCalledTimes(1);
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Finding 4: multiple early candidates paused at hangupChannel("other-1")
  it.each(["ChannelDestroyed", "StasisEnd"] as const)(
    "hangs up all remaining early ExternalMedia candidates when carrier %s arrives while hangupChannel(other-1) is pending",
    async (type) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, fireAri } = createPairedGatewayFixture();
        const createGate = deferred<AriChannel>();
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return createGate.promise;
        };
        const hangupOther1Gate = deferred<void>();
        const origHangup = FakeAriClient.prototype.hangupChannel.bind(ari);
        ari.hangupChannel = async (channelId) => {
          if (channelId === "other-1") {
            ari.calls.push(`hangup:${channelId}`);
            ari.hungUp.push(channelId);
            await hangupOther1Gate.promise;
            return;
          }
          return origHangup(channelId);
        };
        const attached = vi.fn();
        const admitted = vi.fn();
        gateway.controller.on("call.media_attached", attached);
        gateway.controller.on("call.admitted", admitted);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);

        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        await fireAri(externalMediaStasisStart(emChannel, "session-1"));
        await fireAri(
          externalMediaStasisStart(
            { id: "other-1", name: "WebSocket/other-1/1" },
            "session-1",
          ),
        );
        await fireAri(
          externalMediaStasisStart(
            { id: "other-2", name: "WebSocket/other-2/1" },
            "session-1",
          ),
        );

        createGate.resolve({
          ...emChannel,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await flushAsync();
        expect(ari.hungUp).toContain("other-1");

        await fireAri({
          type,
          application: inbound.application,
          channel: inbound.channel,
          ...(type === "ChannelDestroyed" ? { cause: 16 } : {}),
          timestamp: "2026-12-27T00:00:01.026Z",
        });

        hangupOther1Gate.resolve();
        await flushAsync();
        await flushAsync();

        if (type === "ChannelDestroyed") {
          await fireAri({
            type: "StasisEnd",
            application: inbound.application,
            channel: inbound.channel,
            timestamp: "2026-12-27T00:00:01.027Z",
          });
        }

        expect(ari.hungUp).toContain("other-1");
        expect(ari.hungUp).toContain("other-2");
        expect(ari.hungUp.filter((id) => id === "other-2")).toHaveLength(1);
        expect(ari.hungUp).toContain("em-1");
        // PBX already destroyed the caller in one case.
        expect(ari.hungUp.includes("chan-1")).toBe(type === "StasisEnd");
        expect(
          ari.calls.filter(
            (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
          ),
        ).toEqual([]);
        expect(attached).not.toHaveBeenCalled();
        expect(admitted).not.toHaveBeenCalled();
        expect(ari.bridgeMembership.size).toBe(0);
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([true, false])(
    "attaches confirmed early em-1 at most once while hanging up other early candidates (redelivery %s)",
    async (redeliver) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, fireAri } = createPairedGatewayFixture();
        const createGate = deferred<AriChannel>();
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return createGate.promise;
        };
        const hangupOther1Gate = deferred<void>();
        const origHangup = FakeAriClient.prototype.hangupChannel.bind(ari);
        ari.hangupChannel = async (channelId) => {
          if (channelId === "other-1") {
            ari.calls.push(`hangup:${channelId}`);
            ari.hungUp.push(channelId);
            await hangupOther1Gate.promise;
            return;
          }
          return origHangup(channelId);
        };
        const attached = vi.fn();
        const admitted = vi.fn();
        const replayed = vi.fn();
        gateway.controller.on("call.media_attached", attached);
        gateway.controller.on("call.admitted", admitted);
        gateway.controller.on("call.replay_ignored", replayed);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);

        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        await fireAri(externalMediaStasisStart(emChannel, "session-1"));
        await fireAri(
          externalMediaStasisStart(
            { id: "other-1", name: "WebSocket/other-1/1" },
            "session-1",
          ),
        );
        await fireAri(
          externalMediaStasisStart(
            { id: "other-2", name: "WebSocket/other-2/1" },
            "session-1",
          ),
        );

        createGate.resolve({
          ...emChannel,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await flushAsync();
        expect(ari.hungUp).toContain("other-1");

        if (redeliver) {
          await fireAri(externalMediaStasisStart(emChannel, "session-1"));
        }

        hangupOther1Gate.resolve();
        await flushAsync();
        await flushAsync();

        expect(
          ari.calls.filter(
            (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
          ),
        ).toHaveLength(1);
        expect(attached).toHaveBeenCalledTimes(1);
        expect(admitted).toHaveBeenCalledTimes(1);
        if (redeliver) {
          expect(replayed).toHaveBeenCalledWith({ channelId: "em-1" });
        }
        expect(ari.hungUp).toContain("other-1");
        expect(ari.hungUp).toContain("other-2");
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Reopen Finding 1A: early ExternalMedia termination before createExternalMediaChannel responds
  it.each(["StasisEnd", "ChannelDestroyed", "ChannelHangupRequest"] as const)(
    "fails media setup and tears down the carrier when early em-1 emits matching %s before create responds (no carrier StasisEnd)",
    async (type) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const createGate = deferred<AriChannel>();
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return createGate.promise;
        };
        const ready = vi.fn();
        const attached = vi.fn();
        const admitted = vi.fn();
        const rejected = vi.fn();
        gateway.controller.on("media.connection_ready", ready);
        gateway.controller.on("call.media_attached", attached);
        gateway.controller.on("call.admitted", admitted);
        gateway.controller.on("call.rejected", rejected);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);
        expect(
          ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
        ).toEqual(["createExternalMedia:session-1:ulaw"]);

        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        await fireAri(externalMediaStasisStart(emChannel, "session-1"));
        await fireAri({
          type,
          application: inbound.application,
          channel: emChannel,
          ...(type === "ChannelDestroyed" ? { cause: 16 } : {}),
          timestamp: "2026-12-27T00:00:01.025Z",
        });

        createGate.resolve({
          ...emChannel,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await vi.advanceTimersByTimeAsync(60_000);
        await flushAsync();
        await flushAsync();

        expect(ready).not.toHaveBeenCalled();
        expect(mediaSockets).toHaveLength(0);
        expect(attached).not.toHaveBeenCalled();
        expect(admitted).not.toHaveBeenCalled();
        expect(rejected).toHaveBeenCalledTimes(1);
        expect(rejected).toHaveBeenCalledWith(
          expect.objectContaining({
            channelId: "chan-1",
            sessionId: "session-1",
            reason: "media_setup_failed",
          }),
        );
        expect(gateway.controller.activeCarrierCalls).toBe(0);
        expect(ari.bridgeMembership.size).toBe(0);
        expect(gateway.controller.hasPendingDrainWork).toBe(false);
        if (type === "ChannelDestroyed") {
          expect(ari.hungUp).not.toContain("em-1");
        } else {
          expect(ari.hungUp).toContain("em-1");
        }
        expect(ari.hungUp).toContain("chan-1");
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Reopen Finding 1B: ExternalMedia termination while addChannelToBridge(em-1) is paused, then ARI rejects
  it.each(["StasisEnd", "ChannelDestroyed", "ChannelHangupRequest"] as const)(
    "fails and tears down the call when em-1 emits %s while addChannelToBridge(em-1) is pending and ARI rejects",
    async (type) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const createGate = deferred<AriChannel>();
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return createGate.promise;
        };
        const bridgeGate = (() => {
          let reject!: (reason?: unknown) => void;
          const promise = new Promise<void>((_, rej) => {
            reject = rej;
          });
          return { promise, reject };
        })();
        ari.addToBridgeGate = {
          channelId: "em-1",
          promise: bridgeGate.promise,
        };
        const attached = vi.fn();
        const admitted = vi.fn();
        const rejected = vi.fn();
        gateway.controller.on("call.media_attached", attached);
        gateway.controller.on("call.admitted", admitted);
        gateway.controller.on("call.rejected", rejected);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);

        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        await fireAri(externalMediaStasisStart(emChannel, "session-1"));
        createGate.resolve({
          ...emChannel,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await flushAsync();
        await flushAsync();
        expect(mediaSockets).toHaveLength(1);
        expect(
          ari.calls.some(
            (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
          ),
        ).toBe(true);

        await vi.advanceTimersByTimeAsync(2);
        await fireAri({
          type,
          application: inbound.application,
          channel: emChannel,
          ...(type === "ChannelDestroyed" ? { cause: 16 } : {}),
          timestamp: "2026-12-27T00:00:01.026Z",
        });

        bridgeGate.reject(
          new Error("ARI addChannelToBridge failed (synthetic)"),
        );
        await flushAsync();
        await flushAsync();

        expect(attached).not.toHaveBeenCalled();
        expect(admitted).not.toHaveBeenCalled();
        expect(rejected).toHaveBeenCalledTimes(1);
        expect(rejected).toHaveBeenCalledWith(
          expect.objectContaining({
            channelId: "em-1",
            reason: "bridge_attach_failed",
          }),
        );
        expect(gateway.controller.activeCarrierCalls).toBe(0);
        expect(ari.bridgeMembership.size).toBe(0);
        expect(gateway.controller.hasPendingDrainWork).toBe(false);
        expect(mediaSockets[0]!.closed).toBe(true);
        if (type === "ChannelDestroyed") {
          expect(ari.hungUp).not.toContain("em-1");
        } else {
          expect(ari.hungUp).toContain("em-1");
        }
        expect(ari.hungUp).toContain("chan-1");
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("cleans up both legs, bridge, and socket when addChannelToBridge(em-1) rejects without a termination event (Finding 1B control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const createGate = deferred<AriChannel>();
      ari.createExternalMediaChannel = async (params) => {
        ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
        return createGate.promise;
      };
      const bridgeGate = (() => {
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<void>((_, rej) => {
          reject = rej;
        });
        return { promise, reject };
      })();
      ari.addToBridgeGate = { channelId: "em-1", promise: bridgeGate.promise };
      const attached = vi.fn();
      const admitted = vi.fn();
      const rejected = vi.fn();
      gateway.controller.on("call.media_attached", attached);
      gateway.controller.on("call.admitted", admitted);
      gateway.controller.on("call.rejected", rejected);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);

      const emChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: "2026-12-27T00:00:01.024Z",
      };
      await fireAri(externalMediaStasisStart(emChannel, "session-1"));
      createGate.resolve({
        ...emChannel,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await flushAsync();
      await flushAsync();
      expect(mediaSockets).toHaveLength(1);
      expect(
        ari.calls.some(
          (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
        ),
      ).toBe(true);

      bridgeGate.reject(new Error("ARI addChannelToBridge failed (synthetic)"));
      await flushAsync();
      await flushAsync();

      expect(attached).not.toHaveBeenCalled();
      expect(admitted).not.toHaveBeenCalled();
      expect(rejected).toHaveBeenCalledTimes(1);
      expect(gateway.controller.activeCarrierCalls).toBe(0);
      expect(ari.bridgeMembership.size).toBe(0);
      expect(gateway.controller.hasPendingDrainWork).toBe(false);
      expect(mediaSockets[0]!.closed).toBe(true);
      expect(ari.hungUp).toContain("em-1");
      expect(ari.hungUp).toContain("chan-1");
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Reopen Finding 1C: EM termination during awaiting_media after create resolves, plus controls
  it.each(["StasisEnd", "ChannelDestroyed", "ChannelHangupRequest"] as const)(
    "fails media setup when em-1 emits %s during awaiting_media after create resolves before em-1 StasisStart",
    async (type) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return {
            ...emChannel,
            channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
          };
        };
        const attached = vi.fn();
        const rejected = vi.fn();
        gateway.controller.on("call.media_attached", attached);
        gateway.controller.on("call.rejected", rejected);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        expect(mediaSockets).toHaveLength(1);

        await fireAri({
          type,
          application: inbound.application,
          channel: emChannel,
          ...(type === "ChannelDestroyed" ? { cause: 16 } : {}),
          timestamp: "2026-12-27T00:00:01.025Z",
        });

        expect(attached).not.toHaveBeenCalled();
        expect(rejected).toHaveBeenCalledTimes(1);
        expect(rejected).toHaveBeenCalledWith(
          expect.objectContaining({
            channelId: "em-1",
            sessionId: "session-1",
            reason: "media_setup_failed",
          }),
        );
        expect(gateway.controller.activeCarrierCalls).toBe(0);
        expect(ari.bridgeMembership.size).toBe(0);
        expect(gateway.controller.hasPendingDrainWork).toBe(false);
        expect(mediaSockets[0]!.closed).toBe(true);
        if (type === "ChannelDestroyed") {
          expect(ari.hungUp).not.toContain("em-1");
        } else {
          expect(ari.hungUp).toContain("em-1");
        }
        expect(ari.hungUp).toContain("chan-1");
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("ignores stale creationtime ChannelHangupRequest on early em-1 before create responds (Finding 1C control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const createGate = deferred<AriChannel>();
      ari.createExternalMediaChannel = async (params) => {
        ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
        return createGate.promise;
      };
      const attached = vi.fn();
      const admitted = vi.fn();
      gateway.controller.on("call.media_attached", attached);
      gateway.controller.on("call.admitted", admitted);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);

      const emChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: "2026-12-27T00:00:01.024Z",
      };
      await fireAri(externalMediaStasisStart(emChannel, "session-1"));
      await fireAri({
        type: "ChannelHangupRequest",
        application: inbound.application,
        channel: {
          ...emChannel,
          creationtime: "2026-12-27T00:00:00.500Z",
        },
        timestamp: "2026-12-27T00:00:01.025Z",
      });

      createGate.resolve({
        ...emChannel,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await flushAsync();
      await flushAsync();

      expect(mediaSockets).toHaveLength(1);
      expect(attached).toHaveBeenCalledTimes(1);
      expect(admitted).toHaveBeenCalledTimes(1);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains established call for carrier StasisEnd cutoff when em-1 emits ChannelDestroyed after media_attached (Finding 1C control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri, sendMediaStart } =
        createPairedGatewayFixture();
      const emChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: "2026-12-27T00:00:01.024Z",
      };
      ari.createExternalMediaChannel = async (params) => {
        ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
        return {
          ...emChannel,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        };
      };
      const ended = vi.fn();
      const rejected = vi.fn();
      gateway.controller.on("call.ended", ended);
      gateway.controller.on("call.rejected", rejected);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();
      await fireAri(externalMediaStasisStart(emChannel, "session-1"));
      sendMediaStart(mediaSockets[0]!, "conn-em-1");
      expect(
        gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-1"),
      ).toBe(true);

      await fireAri({
        type: "ChannelDestroyed",
        application: inbound.application,
        channel: emChannel,
        cause: 16,
        timestamp: "2026-12-27T00:00:01.030Z",
      });

      expect(rejected).not.toHaveBeenCalled();
      expect(ended).not.toHaveBeenCalled();
      expect(gateway.controller.activeCarrierCalls).toBe(1);
      expect(
        gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-1"),
      ).toBe(false);

      await fireAri({
        type: "StasisEnd",
        application: inbound.application,
        channel: inbound.channel,
        timestamp: "2026-12-27T00:00:01.035Z",
      });
      expect(ended).toHaveBeenCalledTimes(1);
      expect(gateway.controller.activeCarrierCalls).toBe(0);
      expect(ari.bridgeMembership.size).toBe(0);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Reopen Finding 3A: late addChannelToBridge(chan-1) must not rebind session-1 after chan-2 connects
  it("does not let delayed addChannelToBridge(chan-1) overwrite chan-2 session ownership or steal outbound audio", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const {
        ari,
        gateway,
        mediaSockets,
        fireAri,
        sendMediaStart,
        countBinaryFrames,
      } = createPairedGatewayFixture();
      const chan1AddGate = deferred<void>();
      ari.addToBridgeGate = {
        channelId: "chan-1",
        promise: chan1AddGate.promise,
      };

      const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      first.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(first);

      const second = inboundStasisStart("chan-2", "0288001001", "");
      second.channel.creationtime = "2026-12-27T00:00:01.005Z";
      await fireAri(second);
      expect(mediaSockets).toHaveLength(1);
      await fireAri(
        externalMediaStasisStart(
          { id: "em-1", name: "WebSocket/conn-em-1/1" },
          "session-1",
        ),
      );
      sendMediaStart(mediaSockets[0]!, "conn-em-1");

      const discarded = vi.fn();
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(1),
          undefined,
          discarded,
        ),
      ).toBeUndefined();
      expect(discarded).not.toHaveBeenCalled();
      expect(countBinaryFrames(mediaSockets[0]!)).toBe(1);

      chan1AddGate.resolve();
      await vi.advanceTimersByTimeAsync(30);
      await flushAsync();
      await flushAsync();

      expect(
        ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
      ).toHaveLength(1);
      expect(mediaSockets).toHaveLength(1);
      expect(
        gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-1"),
      ).toBe(true);
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(2),
          undefined,
          discarded,
        ),
      ).toBeUndefined();
      expect(discarded).not.toHaveBeenCalled();
      expect(countBinaryFrames(mediaSockets[0]!)).toBe(2);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Reopen Finding 3B: old em-1 delayed StasisStart / addToBridge + MEDIA_START after chan-2/em-2 connects
  it.each(["delayed_stasis_start", "delayed_add_to_bridge"] as const)(
    "blocks superseded chan-1 em-1 (%s) from attaching or emitting media.ready after chan-2/em-2 connects",
    async (mode) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const {
          ari,
          gateway,
          mediaSockets,
          fireAri,
          sendMediaStart,
          countBinaryFrames,
        } = createPairedGatewayFixture();
        const em1BridgeGate = deferred<void>();
        if (mode === "delayed_add_to_bridge") {
          ari.addToBridgeGate = {
            channelId: "em-1",
            promise: em1BridgeGate.promise,
          };
        }
        const attached = vi.fn();
        const mediaStarted = vi.fn();
        const mediaReady = vi.fn();
        const mediaClosed = vi.fn();
        gateway.on("call.media_attached", attached);
        gateway.on("media.started", mediaStarted);
        gateway.on("media.ready", mediaReady);
        gateway.on("media.closed", mediaClosed);

        const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        first.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(first);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        expect(mediaSockets).toHaveLength(1);

        const em1: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        if (mode === "delayed_add_to_bridge") {
          await fireAri(externalMediaStasisStart(em1, "session-1"));
          expect(
            ari.calls.some(
              (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
            ),
          ).toBe(true);
        }

        const second = inboundStasisStart("chan-2", "0288001001", "");
        second.channel.creationtime = "2026-12-27T00:00:01.025Z";
        await fireAri(second);
        expect(mediaSockets).toHaveLength(2);
        const em2: AriChannel = {
          id: "em-2",
          name: "WebSocket/conn-em-2/1",
          creationtime: "2026-12-27T00:00:01.025Z",
        };
        await fireAri(externalMediaStasisStart(em2, "session-1"));
        sendMediaStart(mediaSockets[1]!, "conn-em-2");

        expect(attached).toHaveBeenCalledTimes(1);
        expect(attached).toHaveBeenCalledWith(
          expect.objectContaining({
            channelId: "chan-2",
            sessionId: "session-1",
          }),
        );
        expect(mediaStarted).toHaveBeenCalledTimes(1);
        expect(mediaReady).toHaveBeenCalledTimes(1);

        if (mode === "delayed_stasis_start") {
          await fireAri(externalMediaStasisStart(em1, "session-1"));
        } else {
          em1BridgeGate.resolve();
          await flushAsync();
          await flushAsync();
        }
        // Exercise full socket-level late MEDIA_START as well as direct controller check.
        sendMediaStart(mediaSockets[0]!, "conn-em-1");
        expect(
          gateway.controller.handleExternalMediaTextFrame(
            "conn-em-1",
            buildMediaStartText({
              connectionId: "conn-em-1",
              channel: em1.name,
              format: "ulaw",
              optimalFrameSize: 160,
              ptimeMs: 20,
            }),
          ),
        ).toEqual({ kind: "rejected", reason: "unknown_connection_id" });

        expect(mediaClosed).not.toHaveBeenCalled();
        expect(attached).toHaveBeenCalledTimes(1);
        expect(mediaStarted).toHaveBeenCalledTimes(1);
        expect(mediaReady).toHaveBeenCalledTimes(1);
        expect(
          gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
        ).toBe(true);
        const discarded = vi.fn();
        expect(
          gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(3),
            undefined,
            discarded,
          ),
        ).toBeUndefined();
        expect(discarded).not.toHaveBeenCalled();
        expect(countBinaryFrames(mediaSockets[1]!)).toBe(1);
        expect(ari.hungUp).toContain("em-1");
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("attaches chan-2 cleanly when chan-1 finishes StasisEnd before chan-2 enters (Finding 3B control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri, sendMediaStart } =
        createPairedGatewayFixture();
      const attached = vi.fn();
      const mediaReady = vi.fn();
      gateway.on("call.media_attached", attached);
      gateway.on("media.ready", mediaReady);

      const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      first.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(first);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();
      await fireAri({
        type: "StasisEnd",
        application: first.application,
        channel: first.channel,
        timestamp: "2026-12-27T00:00:01.025Z",
      });
      expect(ari.hungUp).toContain("em-1");

      const second = inboundStasisStart("chan-2", "0288001001", "");
      second.channel.creationtime = "2026-12-27T00:00:01.026Z";
      await fireAri(second);
      await fireAri(
        externalMediaStasisStart(
          { id: "em-2", name: "WebSocket/conn-em-2/1" },
          "session-1",
        ),
      );
      sendMediaStart(mediaSockets[1]!, "conn-em-2");

      expect(attached).toHaveBeenCalledTimes(1);
      expect(attached).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: "chan-2",
          sessionId: "session-1",
        }),
      );
      expect(mediaReady).toHaveBeenCalledTimes(1);
      expect(
        gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
      ).toBe(true);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Reopen Finding 4A (DEV-41 integrated): gateway.stop() cancels paired wait and reclaims late create response
  it("cancels paired wait and never creates ExternalMedia after gateway.stop()", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const admitted = vi.fn();
      gateway.controller.on("call.admitted", admitted);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(3);
      expect(vi.getTimerCount()).toBe(1);

      const timedOut = await gateway.drain(0, () => false);
      expect(timedOut).toBe(true);
      gateway.stop();
      expect(gateway.status.ariConnected).toBe(false);
      expect(gateway.controller.isStopped).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(30);
      await flushAsync();
      await flushAsync();

      expect(
        ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
      ).toEqual([]);
      expect(mediaSockets).toHaveLength(0);
      expect(admitted).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reclaims late createExternalMediaChannel response without opening a socket after gateway.stop()", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const createGate = deferred<AriChannel>();
      ari.createExternalMediaChannel = async (params) => {
        ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
        return createGate.promise;
      };
      const admitted = vi.fn();
      gateway.controller.on("call.admitted", admitted);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);
      expect(
        ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
      ).toEqual(["createExternalMedia:session-1:ulaw"]);

      const timedOut = await gateway.drain(0, () => false);
      expect(timedOut).toBe(true);
      gateway.stop();
      expect(gateway.status.ariConnected).toBe(false);
      expect(gateway.controller.isStopped).toBe(true);

      createGate.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await vi.advanceTimersByTimeAsync(30);
      await flushAsync();
      await flushAsync();

      expect(mediaSockets).toHaveLength(0);
      expect(admitted).not.toHaveBeenCalled();
      expect(ari.hungUp).toContain("em-1");
    } finally {
      vi.useRealTimers();
    }
  });

  // Reopen Finding 4B (real timers, DEV-41 integrated): drain(25) times out -> gateway.stop() -> release gate
  it.each(["carrier_add", "create_external_media"] as const)(
    "blocks orphan media under real timers when drain(25) times out and gateway.stop() runs before %s resolves",
    async (pauseAt) => {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture({
          paired: pauseAt === "create_external_media",
        });
      const addGate = deferred<void>();
      const createGate = deferred<AriChannel>();
      if (pauseAt === "carrier_add") {
        ari.addToBridgeGate = { channelId: "chan-1", promise: addGate.promise };
      } else {
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return createGate.promise;
        };
      }
      const admitted = vi.fn();
      gateway.controller.on("call.admitted", admitted);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
      await fireAri(inbound);
      if (pauseAt === "create_external_media") {
        await new Promise((resolve) => setTimeout(resolve, 35));
        await flushAsync();
      }

      const timedOut = await gateway.drain(25, () => false);
      expect(timedOut).toBe(true);
      gateway.stop();
      expect(gateway.status.ariConnected).toBe(false);
      expect(gateway.controller.isStopped).toBe(true);

      if (pauseAt === "carrier_add") {
        addGate.resolve();
      } else {
        createGate.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 35));
      await flushAsync();
      await flushAsync();

      expect(mediaSockets).toHaveLength(0);
      expect(admitted).not.toHaveBeenCalled();
      if (pauseAt === "carrier_add") {
        expect(
          ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
        ).toEqual([]);
      } else {
        expect(ari.hungUp).toContain("em-1");
      }
    },
  );

  // Reopen Finding 4C: normal drain without stop() still lets existing call finish
  it("allows an existing call in paired wait to complete during drain while rejecting new calls (Finding 4 control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const attached = vi.fn();
      const admitted = vi.fn();
      const rejected = vi.fn();
      gateway.controller.on("call.media_attached", attached);
      gateway.controller.on("call.admitted", admitted);
      gateway.controller.on("call.rejected", rejected);

      const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      first.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(first);
      await vi.advanceTimersByTimeAsync(3);

      gateway.controller.beginDrain();

      const second = inboundStasisStart("chan-2", LINE_BINDING.dnis, "");
      second.channel.creationtime = "2026-12-27T00:00:01.003Z";
      await fireAri(second);
      expect(rejected).toHaveBeenCalledWith({
        channelId: "chan-2",
        reason: "worker_draining",
      });

      await vi.advanceTimersByTimeAsync(21);
      await flushAsync();
      expect(mediaSockets).toHaveLength(1);
      await fireAri(
        externalMediaStasisStart(
          { id: "em-1", name: "WebSocket/conn-em-1/1" },
          "session-1",
        ),
      );
      expect(attached).toHaveBeenCalledTimes(1);
      expect(admitted).toHaveBeenCalledTimes(1);
      expect(ari.hungUp).toContain("chan-2");
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Codex2 reopen on 3509b84b4e, Finding 1: early em-1 StasisEnd without prior StasisStart
  it("fails media setup and tears down without opening a socket when ARI reconnect drops em-1 StasisStart before em-1 StasisEnd and create responds", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, ariSockets, fireAri } =
        createPairedGatewayFixture();
      const createGate = deferred<AriChannel>();
      ari.createExternalMediaChannel = async (params) => {
        ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
        return createGate.promise;
      };
      const ready = vi.fn();
      const attached = vi.fn();
      const admitted = vi.fn();
      const rejected = vi.fn();
      gateway.controller.on("media.connection_ready", ready);
      gateway.controller.on("call.media_attached", attached);
      gateway.controller.on("call.admitted", admitted);
      gateway.controller.on("call.rejected", rejected);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);
      expect(
        ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
      ).toEqual(["createExternalMedia:session-1:ulaw"]);

      ariSockets[0]!.fire("close", { code: 1006 });
      await vi.advanceTimersByTimeAsync(250);
      expect(ariSockets.length).toBeGreaterThanOrEqual(2);
      ariSockets[1]!.fire("open", {});

      const emChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: "2026-12-27T00:00:01.024Z",
      };
      // +25 ms em-1 StasisStart was lost with ariSockets[0]; +274 ms StasisEnd arrives on ariSockets[1]
      ariSockets[1]!.fire("message", {
        data: JSON.stringify({
          type: "StasisEnd",
          application: inbound.application,
          channel: emChannel,
          timestamp: "2026-12-27T00:00:01.274Z",
        }),
      });
      await flushAsync();
      await flushAsync();

      await vi.advanceTimersByTimeAsync(1);
      createGate.resolve({
        ...emChannel,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await flushAsync();
      await flushAsync();

      expect(ready).not.toHaveBeenCalled();
      expect(mediaSockets).toHaveLength(0);
      expect(attached).not.toHaveBeenCalled();
      expect(admitted).not.toHaveBeenCalled();
      expect(rejected).toHaveBeenCalledTimes(1);
      expect(rejected).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: "chan-1",
          sessionId: "session-1",
          reason: "media_setup_failed",
        }),
      );
      expect(gateway.controller.activeCarrierCalls).toBe(0);
      expect(ari.bridgeMembership.size).toBe(0);
      expect(gateway.status.pendingCarrierWork).toBe(false);
      expect(ari.hungUp).toContain("em-1");
      expect(ari.hungUp).toContain("chan-1");
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks bridge attach and tears down when em-1 StasisEnd arrives before delayed em-1 StasisStart and create responds", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const createGate = deferred<AriChannel>();
      ari.createExternalMediaChannel = async (params) => {
        ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
        return createGate.promise;
      };
      const attached = vi.fn();
      const admitted = vi.fn();
      const rejected = vi.fn();
      gateway.controller.on("call.media_attached", attached);
      gateway.controller.on("call.admitted", admitted);
      gateway.controller.on("call.rejected", rejected);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);

      const emChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: "2026-12-27T00:00:01.024Z",
      };
      await fireAri({
        type: "StasisEnd",
        application: inbound.application,
        channel: emChannel,
        timestamp: "2026-12-27T00:00:01.025Z",
      });
      await fireAri(externalMediaStasisStart(emChannel, "session-1"));

      createGate.resolve({
        ...emChannel,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await flushAsync();
      await flushAsync();

      expect(mediaSockets).toHaveLength(0);
      expect(
        ari.calls.some(
          (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
        ),
      ).toBe(false);
      expect(attached).not.toHaveBeenCalled();
      expect(admitted).not.toHaveBeenCalled();
      expect(rejected).toHaveBeenCalledTimes(1);
      expect(gateway.controller.activeCarrierCalls).toBe(0);
      expect(ari.bridgeMembership.size).toBe(0);
      expect(gateway.status.pendingCarrierWork).toBe(false);
      expect(ari.hungUp).toContain("em-1");
      expect(ari.hungUp).toContain("chan-1");
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["different_creationtime", "none"] as const)(
    "admits em-1 normally when early StasisEnd without prior StasisStart is %s (Finding 1 control)",
    async (variant) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const createGate = deferred<AriChannel>();
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return createGate.promise;
        };
        const attached = vi.fn();
        const admitted = vi.fn();
        gateway.controller.on("call.media_attached", attached);
        gateway.controller.on("call.admitted", admitted);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);

        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        if (variant === "different_creationtime") {
          await fireAri({
            type: "StasisEnd",
            application: inbound.application,
            channel: {
              ...emChannel,
              creationtime: "2026-12-27T00:00:00.500Z",
            },
            timestamp: "2026-12-27T00:00:01.025Z",
          });
        }
        createGate.resolve({
          ...emChannel,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await flushAsync();
        await flushAsync();
        await fireAri(externalMediaStasisStart(emChannel, "session-1"));

        expect(mediaSockets).toHaveLength(1);
        expect(attached).toHaveBeenCalledTimes(1);
        expect(admitted).toHaveBeenCalledTimes(1);
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Codex2 reopen on 3509b84b4e, Finding 2: final stop() cleans up in-flight setup, bridges, and media
  function deferredWithReject<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it.each([
    { outcome: "reject", withEarlyStart: true },
    { outcome: "resolve", withEarlyStart: true },
    { outcome: "resolve", withEarlyStart: false },
  ] as const)(
    "releases carrier, bridge, and em-1 under real timers when drain(25) times out -> gateway.stop() -> create %s (earlyStart=$withEarlyStart)",
    async ({ outcome, withEarlyStart }) => {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const createGate = deferredWithReject<AriChannel>();
      ari.createExternalMediaChannel = async (params) => {
        ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
        return createGate.promise;
      };
      const admitted = vi.fn();
      gateway.controller.on("call.admitted", admitted);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
      await fireAri(inbound);
      await new Promise((resolve) => setTimeout(resolve, 35));
      await flushAsync();
      expect(
        ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
      ).toEqual(["createExternalMedia:session-1:ulaw"]);

      if (withEarlyStart) {
        await fireAri(
          externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              creationtime: new Date().toISOString(),
            },
            "session-1",
          ),
        );
      }

      const timedOut = await gateway.drain(25, () => false);
      expect(timedOut).toBe(true);
      gateway.stop();
      expect(gateway.status.ariConnected).toBe(false);
      expect(gateway.controller.isStopped).toBe(true);

      if (outcome === "reject") {
        createGate.reject(new Error("ARI createExternalMedia failed"));
      } else {
        createGate.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 35));
      await flushAsync();
      await flushAsync();

      expect(mediaSockets).toHaveLength(0);
      expect(admitted).not.toHaveBeenCalled();
      expect(gateway.controller.activeCarrierCalls).toBe(0);
      expect(ari.bridgeMembership.size).toBe(0);
      expect(gateway.status.pendingCarrierWork).toBe(false);
      expect(ari.hungUp).toContain("chan-1");
      if (withEarlyStart || outcome === "resolve") {
        expect(ari.hungUp).toContain("em-1");
      }
    },
  );

  it.each([
    { phase: "paired_wait", outcome: "none" },
    { phase: "carrier_add", outcome: "resolve" },
    { phase: "carrier_add", outcome: "reject" },
    { phase: "create_external_media", outcome: "resolve" },
    { phase: "create_external_media", outcome: "reject" },
    { phase: "em_add", outcome: "resolve" },
    { phase: "em_add", outcome: "reject" },
  ] as const)(
    "releases carrier, bridge, and known/pending media on gateway.stop() during $phase ($outcome)",
    async ({ phase, outcome }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const carrierAddGate = deferredWithReject<void>();
        const createGate = deferredWithReject<AriChannel>();
        const emAddGate = deferredWithReject<void>();

        if (phase === "carrier_add") {
          ari.addToBridgeGate = {
            channelId: "chan-1",
            promise: carrierAddGate.promise,
          };
        } else if (phase === "create_external_media") {
          ari.createExternalMediaChannel = async (params) => {
            ari.calls.push(
              `createExternalMedia:${params.data}:${params.format}`,
            );
            return createGate.promise;
          };
        } else if (phase === "em_add") {
          ari.addToBridgeGate = {
            channelId: "em-1",
            promise: emAddGate.promise,
          };
        }
        const admitted = vi.fn();
        const attached = vi.fn();
        gateway.controller.on("call.admitted", admitted);
        gateway.controller.on("call.media_attached", attached);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);

        if (phase === "paired_wait") {
          await vi.advanceTimersByTimeAsync(3);
        } else if (phase === "create_external_media" || phase === "em_add") {
          await vi.advanceTimersByTimeAsync(24);
          await flushAsync();
          await fireAri(
            externalMediaStasisStart(
              {
                id: "em-1",
                name: "WebSocket/conn-em-1/1",
                creationtime: "2026-12-27T00:00:01.024Z",
              },
              "session-1",
            ),
          );
        }

        const timedOut = await gateway.drain(0, () => false);
        expect(timedOut).toBe(true);
        const admittedBeforeStop = admitted.mock.calls.length;
        gateway.stop();
        expect(gateway.controller.isStopped).toBe(true);
        expect(vi.getTimerCount()).toBe(0);

        if (phase === "carrier_add") {
          if (outcome === "resolve") carrierAddGate.resolve();
          else carrierAddGate.reject(new Error("carrier add failed"));
        } else if (phase === "create_external_media") {
          if (outcome === "resolve") {
            createGate.resolve({
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
            });
          } else {
            createGate.reject(new Error("create em failed"));
          }
        } else if (phase === "em_add") {
          if (outcome === "resolve") emAddGate.resolve();
          else emAddGate.reject(new Error("em add failed"));
        }

        await vi.advanceTimersByTimeAsync(30);
        await flushAsync();
        await flushAsync();

        expect(attached).not.toHaveBeenCalled();
        if (phase === "em_add") {
          expect(admitted).toHaveBeenCalledTimes(admittedBeforeStop);
        } else {
          expect(admitted).not.toHaveBeenCalled();
        }
        expect(gateway.controller.activeCarrierCalls).toBe(0);
        expect(ari.bridgeMembership.size).toBe(0);
        expect(gateway.status.pendingCarrierWork).toBe(false);
        expect(ari.hungUp).toContain("chan-1");
        if (phase === "create_external_media" || phase === "em_add") {
          expect(ari.hungUp).toContain("em-1");
        }
        if (phase === "paired_wait" || phase === "carrier_add") {
          expect(mediaSockets).toHaveLength(0);
        } else if (phase === "create_external_media") {
          expect(mediaSockets).toHaveLength(0);
        } else {
          expect(mediaSockets[0]!.closed).toBe(true);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Codex2 reopen on 3509b84b4e, Finding 3: superseded same-session setup cleanup
  it.each([
    { phase: "paired_wait", outcome: "none" },
    { phase: "create_external_media", outcome: "resolve" },
    { phase: "create_external_media", outcome: "reject" },
    { phase: "em_add", outcome: "resolve" },
    { phase: "em_add", outcome: "reject" },
  ] as const)(
    "reclaims superseded chan-1 exclusive resources during $phase ($outcome) without closing chan-2 media",
    async ({ phase, outcome }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const {
          ari,
          gateway,
          mediaSockets,
          fireAri,
          sendMediaStart,
          countBinaryFrames,
        } = createPairedGatewayFixture();
        const createGate = deferredWithReject<AriChannel>();
        const em1BridgeGate = deferredWithReject<void>();
        const origCreate =
          FakeAriClient.prototype.createExternalMediaChannel.bind(ari);
        let gateFirstCreate = phase === "create_external_media";
        ari.createExternalMediaChannel = async (params) => {
          if (gateFirstCreate) {
            gateFirstCreate = false;
            ari.calls.push(
              `createExternalMedia:${params.data}:${params.format}`,
            );
            return createGate.promise;
          }
          return origCreate(params);
        };
        if (phase === "em_add") {
          ari.addToBridgeGate = {
            channelId: "em-1",
            promise: em1BridgeGate.promise,
          };
        }
        const mediaClosed = vi.fn();
        gateway.on("media.closed", mediaClosed);

        const first = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        first.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(first);

        if (phase === "paired_wait") {
          await vi.advanceTimersByTimeAsync(3);
        } else {
          await vi.advanceTimersByTimeAsync(24);
          await flushAsync();
          await fireAri(
            externalMediaStasisStart(
              {
                id: "em-1",
                name: "WebSocket/conn-em-1/1",
                creationtime: "2026-12-27T00:00:01.024Z",
              },
              "session-1",
            ),
          );
        }

        await vi.advanceTimersByTimeAsync(1);
        const second = inboundStasisStart("chan-2", "0288001001", "");
        second.channel.creationtime =
          phase === "paired_wait"
            ? "2026-12-27T00:00:01.004Z"
            : "2026-12-27T00:00:01.025Z";
        await fireAri(second);

        const newSocket = mediaSockets[mediaSockets.length - 1]!;
        const newEmId = phase === "em_add" ? "em-2" : "em-1";
        const newConnId = `conn-${newEmId}`;
        await fireAri(
          externalMediaStasisStart(
            {
              id: newEmId,
              name: `WebSocket/${newConnId}/1`,
              creationtime: second.channel.creationtime,
            },
            "session-1",
          ),
        );
        sendMediaStart(newSocket, newConnId);

        if (phase === "create_external_media") {
          if (outcome === "resolve") {
            createGate.resolve({
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
            });
          } else {
            createGate.reject(new Error("superseded create failed"));
          }
        } else if (phase === "em_add") {
          if (outcome === "resolve") em1BridgeGate.resolve();
          else em1BridgeGate.reject(new Error("superseded em add failed"));
        }
        await flushAsync();
        await flushAsync();

        const discarded = vi.fn();
        expect(
          gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(1),
            undefined,
            discarded,
          ),
        ).toBeUndefined();
        expect(
          gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(2),
            undefined,
            discarded,
          ),
        ).toBeUndefined();
        expect(discarded).not.toHaveBeenCalled();
        expect(countBinaryFrames(newSocket)).toBe(2);
        expect(mediaClosed).not.toHaveBeenCalled();

        await fireAri({
          type: "StasisEnd",
          application: second.application,
          channel: second.channel,
          timestamp: "2026-12-27T00:00:01.030Z",
        });
        await vi.advanceTimersByTimeAsync(60_000);
        await flushAsync();
        await flushAsync();

        expect(gateway.controller.activeCarrierCalls).toBe(0);
        expect(ari.bridgeMembership.size).toBe(0);
        expect(gateway.status.pendingCarrierWork).toBe(false);
        expect(ari.hungUp).toContain("chan-1");
        expect(ari.hungUp).toContain("chan-2");
        if (phase !== "paired_wait") {
          expect(ari.hungUp).toContain("em-1");
          expect(ari.hungUp).toContain(newEmId);
        }
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Codex2 reopen on 3509b84b4e, Finding 4: replay of original inbound StasisStart after termination
  it.each([
    { termType: "StasisEnd", timing: "after_cleanup" },
    { termType: "ChannelHangupRequest", timing: "after_cleanup" },
    { termType: "StasisEnd", timing: "during_remove_from_bridge" },
    { termType: "ChannelHangupRequest", timing: "during_remove_from_bridge" },
  ] as const)(
    "blocks original inbound StasisStart replay after $termType ($timing) without answering twice or skipping old hangup",
    async ({ termType, timing }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const replayed = vi.fn();
        const admitted = vi.fn();
        gateway.controller.on("call.replay_ignored", replayed);
        gateway.controller.on("call.admitted", admitted);

        const inbound: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:01.000Z",
        };
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(3);

        const removeGate = deferred<void>();
        if (timing === "during_remove_from_bridge") {
          const origRemove =
            FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
          let gated = true;
          ari.removeChannelFromBridge = async (bridgeId, channelId) => {
            if (gated && channelId === "chan-1") {
              gated = false;
              ari.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
              await removeGate.promise;
              ari.bridgeMembership.get(bridgeId)?.delete(channelId);
              return;
            }
            return origRemove(bridgeId, channelId);
          };
        }

        await fireAri({
          type: termType,
          application: inbound.application,
          asterisk_id: "node-1",
          channel: inbound.channel,
          timestamp: "2026-12-27T00:00:01.003Z",
        });

        await vi.advanceTimersByTimeAsync(1);
        await fireAri(inbound);

        if (timing === "during_remove_from_bridge") {
          removeGate.resolve();
        }
        await vi.advanceTimersByTimeAsync(30);
        await flushAsync();
        await flushAsync();

        expect(replayed).toHaveBeenCalledWith({ channelId: "chan-1" });
        expect(ari.calls.filter((c) => c === "answer:chan-1")).toHaveLength(1);
        expect(
          ari.calls.filter((c) => c.startsWith("createExternalMedia:")),
        ).toHaveLength(0);
        expect(mediaSockets).toHaveLength(0);
        expect(admitted).not.toHaveBeenCalled();
        expect(ari.hungUp).toContain("chan-1");
        expect(gateway.controller.activeCarrierCalls).toBe(0);
        expect(ari.bridgeMembership.size).toBe(0);
        expect(gateway.status.pendingCarrierWork).toBe(false);
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["after_cleanup", "during_remove_from_bridge"] as const)(
    "allows legitimate same-channelId re-entry with new creationtime (%s) (Finding 4 control)",
    async (timing) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const admitted = vi.fn();
        gateway.controller.on("call.admitted", admitted);

        const first: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:01.000Z",
        };
        first.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(first);
        await vi.advanceTimersByTimeAsync(3);

        const removeGate = deferred<void>();
        if (timing === "during_remove_from_bridge") {
          const origRemove =
            FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
          let gated = true;
          ari.removeChannelFromBridge = async (bridgeId, channelId) => {
            if (gated && channelId === "chan-1") {
              gated = false;
              ari.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
              await removeGate.promise;
              ari.bridgeMembership.get(bridgeId)?.delete(channelId);
              return;
            }
            return origRemove(bridgeId, channelId);
          };
        }

        await fireAri({
          type: "StasisEnd",
          application: first.application,
          asterisk_id: "node-1",
          channel: first.channel,
          timestamp: "2026-12-27T00:00:01.003Z",
        });

        await vi.advanceTimersByTimeAsync(1);
        const second: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:01.004Z",
        };
        second.channel.creationtime = "2026-12-27T00:00:01.004Z";
        await fireAri(second);

        if (timing === "during_remove_from_bridge") {
          removeGate.resolve();
        }
        await vi.advanceTimersByTimeAsync(30);
        await flushAsync();
        await flushAsync();

        expect(ari.calls.filter((c) => c === "answer:chan-1")).toHaveLength(2);
        expect(mediaSockets).toHaveLength(1);
        expect(admitted).toHaveBeenCalledTimes(1);
        if (timing === "during_remove_from_bridge") {
          expect(ari.hungUp).not.toContain("chan-1");
        }
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("cleans up cleanly with no replay and keeps endedCarrierChannels bounded (Finding 4 control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, fireAri } = createPairedGatewayFixture({
        paired: false,
      });
      for (let i = 0; i < 1_050; i += 1) {
        const inbound = inboundStasisStart(`chan-${i}`, "0288001001", "");
        inbound.channel.creationtime = new Date(
          Date.parse("2026-12-27T00:00:01.000Z") + i,
        ).toISOString();
        await fireAri(inbound);
        await fireAri({
          type: "StasisEnd",
          application: inbound.application,
          channel: inbound.channel,
          timestamp: new Date(
            Date.parse("2026-12-27T00:00:01.001Z") + i,
          ).toISOString(),
        });
      }
      expect(gateway.controller.activeCarrierCalls).toBe(0);
      expect(ari.bridgeMembership.size).toBe(0);
      expect(gateway.controller.hasPendingDrainWork).toBe(false);
      const endedCache = (
        gateway.controller as unknown as {
          endedCarrierChannels: Map<string, unknown>;
        }
      ).endedCarrierChannels;
      expect(endedCache.size).toBeLessThanOrEqual(1_024);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  /** Answers `GET /ari/channels/:id` as PBX would: with the ExternalMedia
   * channel or the caller that holds the id now, learned from the fixture's own
   * events and responses. A replayed event never brings a removed channel back. */
  function trackPbxMediaChannels() {
    const live = new Map<string, AriChannel>();
    const callers = new Map<string, AriChannel>();
    const removed = new Set<string>();
    const key = (channel: AriChannel) =>
      JSON.stringify([channel.id, channel.name, channel.creationtime]);
    const mapOf = (channel: AriChannel) =>
      channel.name.startsWith("WebSocket/") ? live : callers;
    // Only a response tells of a second media leg under the name of the first.
    const create = (channel: AriChannel, response = false) => {
      const current = mapOf(channel).get(channel.id);
      if (
        removed.has(key(channel)) ||
        (mapOf(channel) === live &&
          current?.name === channel.name &&
          (!response || channel.creationtime === undefined)) ||
        (current?.creationtime ?? "") > (channel.creationtime ?? "")
      ) {
        return;
      }
      mapOf(channel).set(channel.id, channel);
    };
    const remove = (channel: AriChannel | undefined) => {
      if (!channel) return;
      removed.add(key(channel));
      const holders = mapOf(channel);
      const current = holders.get(channel.id);
      if (current && key(current) === key(channel)) holders.delete(channel.id);
    };
    return {
      live,
      callers,
      /** An event will name this channel, but PBX does not have it. */
      neverHas: (channel: AriChannel) => removed.add(key(channel)),
      sockets:
        (factory: PbxWebSocketFactory): PbxWebSocketFactory =>
        (url) => {
          const socket = factory(url);
          socket.addEventListener("message", (message) => {
            const event = JSON.parse(String(message.data)) as {
              type: string;
              asterisk_id?: string;
              channel?: AriChannel;
            };
            if (!event.channel || event.asterisk_id === "node-other") return;
            if (event.type === "StasisStart") create(event.channel);
            if (event.type === "ChannelDestroyed") remove(event.channel);
          });
          return socket;
        },
      fetch:
        (fetchImpl: typeof fetch, answersGet = true): typeof fetch =>
        async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          const id = /^\/ari\/channels\/([^/]+)$/.exec(url.pathname)?.[1];
          const held = id
            ? (live.get(decodeURIComponent(id)) ??
              callers.get(decodeURIComponent(id)))
            : undefined;
          const response = await fetchImpl(input, init);
          if (answersGet && method === "GET" && held) {
            return Response.json(held);
          }
          if (method === "DELETE" && response.ok) remove(held);
          if (response.ok && url.pathname === "/ari/channels/externalMedia") {
            create((await response.clone().json()) as AriChannel, true);
          }
          return response;
        },
    };
  }

  // Codex2 reopen on 8895b9cfcc, Finding 1A: setupInFlight counted in hasPendingDrainWork
  function createHttpDrainWorkerFixture(options: {
    pauseAt: "externalMedia" | "bridges" | "none";
    releaseDelayMs: number;
  }) {
    const requests: string[] = [];
    const bridgeMembers = new Map<string, Set<string>>();
    let createdBridgeId: string | undefined;
    const response = (status: number, body?: unknown) =>
      body === undefined
        ? new Response(null, { status })
        : new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          });
    const pbxMedia = trackPbxMediaChannels();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push(`${method} ${url.pathname}`);
      if (method === "POST" && url.pathname === "/ari/bridges") {
        const bridgeId = url.searchParams.get("bridgeId") ?? "bridge-unknown";
        const type = url.searchParams.get("type");
        if (options.pauseAt === "bridges") {
          await new Promise((resolve) =>
            setTimeout(resolve, options.releaseDelayMs),
          );
        }
        createdBridgeId = bridgeId;
        bridgeMembers.set(bridgeId, new Set());
        return response(
          200,
          type === "drts_paired"
            ? { id: bridgeId, technology: "softmix", bridge_type: "mixing" }
            : { id: bridgeId },
        );
      }
      if (
        method === "POST" &&
        /^\/ari\/bridges\/[^/]+\/addChannel$/.test(url.pathname)
      ) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        const channelId = url.searchParams.get("channel") ?? "";
        bridgeMembers.get(bridgeId)?.add(channelId);
        return response(204);
      }
      if (
        method === "POST" &&
        /^\/ari\/bridges\/[^/]+\/removeChannel$/.test(url.pathname)
      ) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        const channelId = url.searchParams.get("channel") ?? "";
        await new Promise((resolve) => setTimeout(resolve, 3));
        bridgeMembers.get(bridgeId)?.delete(channelId);
        return response(204);
      }
      if (method === "DELETE" && /^\/ari\/bridges\/[^/]+$/.test(url.pathname)) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        bridgeMembers.delete(bridgeId);
        return response(204);
      }
      if (method === "POST" && url.pathname === "/ari/channels/externalMedia") {
        if (options.pauseAt === "externalMedia") {
          await new Promise((resolve) =>
            setTimeout(resolve, options.releaseDelayMs),
          );
        }
        return response(200, {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: new Date().toISOString(),
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
      }
      if (
        method === "POST" &&
        /^\/ari\/channels\/[^/]+\/answer$/.test(url.pathname)
      ) {
        return response(204);
      }
      if (
        method === "DELETE" &&
        /^\/ari\/channels\/[^/]+$/.test(url.pathname)
      ) {
        return response(204);
      }
      return response(404, { message: `unexpected ${method} ${url.pathname}` });
    };
    const ari = new AriHttpClient({
      baseUrl: "http://pbx.local:8088",
      ariUsername: "ari-user",
      ariPassword: "ari-pass",
      fetchImpl: pbxMedia.fetch(fetchImpl),
    });
    const mediaSockets: FakePbxWebSocket[] = [];
    const ariSockets: FakePbxWebSocket[] = [];
    const admission: PbxAdmissionPort = {
      async admitCall() {
        return {
          sessionId: "session-1",
          carrierLegId: "carrier-leg-1",
          recordingEligible: true,
          callAuthorityToken: "token-1",
          lineCapability: FIXTURE_LINE_CAPABILITY,
        };
      },
    };
    const gateway = new PbxGateway(
      {
        stasisAppName: "drts-voice",
        carrierEndpointName: "carrier-trunk",
        negotiatedFormat: "ulaw",
        pairedRecording: true,
        ariHttpBaseUrl: "http://pbx.local:8088",
        ariWsBaseUrl: "ws://pbx.local:8088",
        ariUsername: "ari-user",
        ariPassword: "ari-pass",
      },
      ari,
      admission,
      fakePbxWebSocketFactory(mediaSockets),
      pbxMedia.sockets(fakePbxWebSocketFactory(ariSockets)),
    );
    const worker = new MediaWorkerServer({
      voiceRuntimeProductionCapable: true,
      internalKey: "fixture-worker-key",
      pbxStatus: () => gateway.status,
      drainPbx: async (timeoutMs) => {
        const timedOut = await gateway.drain(timeoutMs, () => false);
        gateway.stop();
        return timedOut;
      },
    });
    gateway.start();
    ariSockets[0]!.fire("open", {});
    const fireAri = async (event: unknown) => {
      ariSockets[0]!.fire("message", { data: JSON.stringify(event) });
      await flushAsync();
      await flushAsync();
    };
    const waitForRequest = async (expected: string) => {
      const deadline = Date.now() + 200;
      while (!requests.includes(expected) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(requests).toContain(expected);
    };
    return {
      gateway,
      worker,
      requests,
      bridgeMembers,
      getCreatedBridgeId: () => createdBridgeId,
      fireAri,
      waitForRequest,
    };
  }

  it.each([
    {
      label: "externalMedia paused + StasisEnd before drain(250)",
      pauseAt: "externalMedia" as const,
      termType: "StasisEnd" as const,
      drainFirst: false,
      expectedDelete: (): string => "DELETE /ari/channels/em-1",
    },
    {
      label: "externalMedia paused + ChannelHangupRequest before drain(250)",
      pauseAt: "externalMedia" as const,
      termType: "ChannelHangupRequest" as const,
      drainFirst: false,
      expectedDelete: (): string => "DELETE /ari/channels/em-1",
    },
    {
      label: "externalMedia paused + drain(250) before StasisEnd",
      pauseAt: "externalMedia" as const,
      termType: "StasisEnd" as const,
      drainFirst: true,
      expectedDelete: (): string => "DELETE /ari/channels/em-1",
    },
    {
      label: "bridges paused + StasisEnd before drain(250)",
      pauseAt: "bridges" as const,
      termType: "StasisEnd" as const,
      drainFirst: false,
      expectedDelete: (bridgeId: string): string =>
        `DELETE /ari/bridges/${bridgeId}`,
    },
  ])(
    "waits for in-flight setup cleanup within worker.drain(250) budget ($label)",
    async ({ pauseAt, termType, drainFirst, expectedDelete }) => {
      const fixture = createHttpDrainWorkerFixture({
        pauseAt,
        releaseDelayMs: 67,
      });
      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
      await fixture.fireAri(inbound);
      await fixture.waitForRequest(
        pauseAt === "externalMedia"
          ? "POST /ari/channels/externalMedia"
          : "POST /ari/bridges",
      );

      let drainPromise:
        | Promise<{ drainedSessions: number; timedOut: boolean }>
        | undefined;
      if (drainFirst) {
        drainPromise = fixture.worker.drain(250);
        await new Promise((resolve) => setTimeout(resolve, 12));
        await fixture.fireAri({
          type: termType,
          application: inbound.application,
          channel: inbound.channel,
          timestamp: new Date().toISOString(),
        });
      } else {
        await fixture.fireAri({
          type: termType,
          application: inbound.application,
          channel: inbound.channel,
          timestamp: new Date().toISOString(),
        });
        await new Promise((resolve) => setTimeout(resolve, 12));
        drainPromise = fixture.worker.drain(250);
      }

      const result = await drainPromise;
      expect(result.timedOut).toBe(false);
      expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
      const target =
        pauseAt === "bridges"
          ? expectedDelete(
              fixture.requests.find((r) => r.startsWith("POST /ari/bridges"))
                ? (fixture.getCreatedBridgeId() ??
                    (() => {
                      throw new Error("bridgeId not captured");
                    })())
                : "missing-bridge",
            )
          : "DELETE /ari/channels/em-1";
      expect(fixture.requests).toContain(target);
      expect(fixture.bridgeMembers.size).toBe(0);
    },
  );

  it("cleans up bridge and both legs cleanly when setup finishes before StasisEnd and worker.drain(250) (Finding 1A control)", async () => {
    const fixture = createHttpDrainWorkerFixture({
      pauseAt: "none",
      releaseDelayMs: 0,
    });
    const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
    inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
    await fixture.fireAri(inbound);
    await fixture.waitForRequest("POST /ari/channels/externalMedia");
    await fixture.fireAri(
      externalMediaStasisStart(
        {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: new Date().toISOString(),
        },
        "session-1",
      ),
    );
    await fixture.fireAri({
      type: "StasisEnd",
      application: inbound.application,
      channel: inbound.channel,
      timestamp: new Date().toISOString(),
    });
    const result = await fixture.worker.drain(250);
    const bridgeId = fixture.getCreatedBridgeId();
    expect(bridgeId).toBeTruthy();
    expect(result.timedOut).toBe(false);
    expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
    expect(fixture.requests).toContain(`DELETE /ari/bridges/${bridgeId}`);
    expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
    expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
    expect(fixture.bridgeMembers.size).toBe(0);
  });

  // Codex2 reopen on 8895b9cfcc, Finding 3: contradictory early/late EM StasisStart
  const STALE_EM_START_CASES = [
    { timing: "before_http", mutation: "creationtime" },
    { timing: "before_http", mutation: "name" },
    { timing: "before_http", mutation: "timestamp" },
    { timing: "before_http", mutation: "asterisk_id" },
    { timing: "after_http", mutation: "creationtime" },
    { timing: "after_http", mutation: "name" },
    { timing: "after_http", mutation: "timestamp" },
    { timing: "after_http", mutation: "asterisk_id" },
  ] as const;

  function buildStaleEmStart(
    mutation: (typeof STALE_EM_START_CASES)[number]["mutation"],
    baseCreatedAt: string,
  ): AriStasisStartEvent & { timestamp: string; asterisk_id: string } {
    return {
      ...externalMediaStasisStart(
        {
          id: "em-1",
          name:
            mutation === "name"
              ? "WebSocket/conn-old/1"
              : "WebSocket/conn-em-1/1",
          creationtime:
            mutation === "creationtime"
              ? "2026-12-27T00:00:00.524Z"
              : baseCreatedAt,
        },
        "session-1",
      ),
      timestamp:
        mutation === "timestamp"
          ? "2026-12-27T00:00:01.023Z"
          : "2026-12-27T00:00:01.025Z",
      asterisk_id: mutation === "asterisk_id" ? "node-other" : "node-1",
    };
  }

  it.each(STALE_EM_START_CASES)(
    "isolates contradictory EM StasisStart ($timing, $mutation) when ARI allows bridge add",
    async ({ timing, mutation }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, fireAri } = createPairedGatewayFixture();
        const createGate = deferred<AriChannel>();
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return createGate.promise;
        };
        const attached = vi.fn();
        const rejected = vi.fn();
        gateway.controller.on("call.media_attached", attached);
        gateway.controller.on("call.rejected", rejected);

        const inbound: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:01.000Z",
        };
        inbound.channel.creationtime = "2026-12-27T00:00:01.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        const realEmCreatedAt = "2026-12-27T00:00:01.024Z";
        const realEm: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: realEmCreatedAt,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        };

        if (timing === "before_http") {
          await vi.advanceTimersByTimeAsync(1);
          await fireAri(buildStaleEmStart(mutation, realEmCreatedAt));
          createGate.resolve(realEm);
          await flushAsync();
          await flushAsync();
        } else {
          createGate.resolve(realEm);
          await flushAsync();
          await flushAsync();
          await vi.advanceTimersByTimeAsync(1);
          await fireAri(buildStaleEmStart(mutation, realEmCreatedAt));
        }

        expect(ari.calls.filter((c) => c.endsWith(":em-1"))).toEqual([]);
        expect(attached).not.toHaveBeenCalled();
        expect(ari.hungUp).not.toContain("em-1");
        expect(ari.hungUp).not.toContain("chan-1");

        await vi.advanceTimersByTimeAsync(1);
        await fireAri({
          ...externalMediaStasisStart(realEm, "session-1"),
          timestamp: "2026-12-27T00:00:01.026Z",
          asterisk_id: "node-1",
        });

        expect(
          ari.calls.filter(
            (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
          ),
        ).toHaveLength(1);
        expect(attached).toHaveBeenCalledTimes(1);
        expect(rejected).not.toHaveBeenCalled();
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(STALE_EM_START_CASES)(
    "isolates contradictory EM StasisStart ($timing, $mutation) without bridge_attach_failed when ARI rejects early add",
    async ({ timing, mutation }) => {
      const startMs = Date.parse("2026-12-27T00:00:01.000Z");
      vi.useFakeTimers({
        now: startMs,
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, fireAri } = createPairedGatewayFixture();
        const createGate = deferred<AriChannel>();
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return createGate.promise;
        };
        const origAdd = FakeAriClient.prototype.addChannelToBridge.bind(ari);
        ari.addChannelToBridge = async (bridgeId, channelId) => {
          if (channelId === "em-1" && Date.now() < startMs + 26) {
            ari.calls.push(`addToBridge:${bridgeId}:${channelId}`);
            throw new Error("channel not ready");
          }
          return origAdd(bridgeId, channelId);
        };
        const attached = vi.fn();
        const rejected = vi.fn();
        gateway.controller.on("call.media_attached", attached);
        gateway.controller.on("call.rejected", rejected);

        const inbound: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:01.000Z",
        };
        inbound.channel.creationtime = "2026-12-27T00:00:01.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        const realEmCreatedAt = "2026-12-27T00:00:01.024Z";
        const realEm: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: realEmCreatedAt,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        };

        if (timing === "before_http") {
          await vi.advanceTimersByTimeAsync(1);
          await fireAri(buildStaleEmStart(mutation, realEmCreatedAt));
          createGate.resolve(realEm);
          await flushAsync();
          await flushAsync();
        } else {
          createGate.resolve(realEm);
          await flushAsync();
          await flushAsync();
          await vi.advanceTimersByTimeAsync(1);
          await fireAri(buildStaleEmStart(mutation, realEmCreatedAt));
        }

        expect(rejected).not.toHaveBeenCalled();
        expect(ari.hungUp).not.toContain("chan-1");
        expect(attached).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await fireAri({
          ...externalMediaStasisStart(realEm, "session-1"),
          timestamp: "2026-12-27T00:00:01.026Z",
          asterisk_id: "node-1",
        });

        expect(
          ari.calls.filter(
            (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
          ),
        ).toHaveLength(1);
        expect(attached).toHaveBeenCalledTimes(1);
        expect(rejected).not.toHaveBeenCalled();
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("attaches valid early EM StasisStart once and ignores valid duplicate (Finding 3 control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, fireAri } = createPairedGatewayFixture();
      const createGate = deferred<AriChannel>();
      ari.createExternalMediaChannel = async (params) => {
        ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
        return createGate.promise;
      };
      const attached = vi.fn();
      const replayed = vi.fn();
      gateway.controller.on("call.media_attached", attached);
      gateway.controller.on("call.replay_ignored", replayed);

      const inbound = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.000Z",
      };
      inbound.channel.creationtime = "2026-12-27T00:00:01.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();

      const realEm: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: "2026-12-27T00:00:01.024Z",
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      };
      const validStart = {
        ...externalMediaStasisStart(realEm, "session-1"),
        timestamp: "2026-12-27T00:00:01.025Z",
        asterisk_id: "node-1",
      };
      await vi.advanceTimersByTimeAsync(1);
      await fireAri(validStart);
      createGate.resolve(realEm);
      await flushAsync();
      await flushAsync();
      await fireAri(validStart);

      expect(
        ari.calls.filter(
          (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
        ),
      ).toHaveLength(1);
      expect(attached).toHaveBeenCalledTimes(1);
      expect(replayed).toHaveBeenCalledWith({ channelId: "em-1" });
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("attaches valid post-HTTP EM StasisStart once and ignores valid duplicate (Finding 3 control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, fireAri } = createPairedGatewayFixture();
      const attached = vi.fn();
      const replayed = vi.fn();
      gateway.controller.on("call.media_attached", attached);
      gateway.controller.on("call.replay_ignored", replayed);

      const inbound = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.000Z",
      };
      inbound.channel.creationtime = "2026-12-27T00:00:01.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();

      const validStart = {
        ...externalMediaStasisStart(
          { id: "em-1", name: "WebSocket/conn-em-1/1" },
          "session-1",
        ),
        timestamp: "2026-12-27T00:00:01.025Z",
        asterisk_id: "node-1",
      };
      await vi.advanceTimersByTimeAsync(1);
      await fireAri(validStart);
      await fireAri(validStart);

      expect(
        ari.calls.filter(
          (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
        ),
      ).toHaveLength(1);
      expect(attached).toHaveBeenCalledTimes(1);
      expect(replayed).toHaveBeenCalledWith({ channelId: "em-1" });
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let a stale early EM StasisStart displace a valid early EM StasisStart (Finding 3 control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, fireAri } = createPairedGatewayFixture();
      const createGate = deferred<AriChannel>();
      ari.createExternalMediaChannel = async (params) => {
        ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
        return createGate.promise;
      };
      const attached = vi.fn();
      const rejected = vi.fn();
      gateway.controller.on("call.media_attached", attached);
      gateway.controller.on("call.rejected", rejected);

      const inbound = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.000Z",
      };
      inbound.channel.creationtime = "2026-12-27T00:00:01.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();

      const realEmCreatedAt = "2026-12-27T00:00:01.024Z";
      const realEm: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: realEmCreatedAt,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      };
      await vi.advanceTimersByTimeAsync(1);
      await fireAri(buildStaleEmStart("name", realEmCreatedAt));
      await fireAri({
        ...externalMediaStasisStart(realEm, "session-1"),
        timestamp: "2026-12-27T00:00:01.025Z",
        asterisk_id: "node-1",
      });
      createGate.resolve(realEm);
      await flushAsync();
      await flushAsync();

      expect(
        ari.calls.filter(
          (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
        ),
      ).toHaveLength(1);
      expect(attached).toHaveBeenCalledTimes(1);
      expect(rejected).not.toHaveBeenCalled();
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("attaches EM StasisStart when optional creationtime, timestamp, and asterisk_id are omitted (Finding 3 control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, fireAri } = createPairedGatewayFixture();
      const attached = vi.fn();
      gateway.controller.on("call.media_attached", attached);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = "2026-12-27T00:00:01.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();

      await fireAri(
        externalMediaStasisStart(
          { id: "em-1", name: "WebSocket/conn-em-1/1" },
          "session-1",
        ),
      );

      expect(
        ari.calls.filter(
          (c) => c.startsWith("addToBridge:") && c.endsWith(":em-1"),
        ),
      ).toHaveLength(1);
      expect(attached).toHaveBeenCalledTimes(1);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Codex2 reopen on 8895b9cfcc, Finding 1B: drain(timeoutMs) timeout cleanup before return
  function createHttpDrainTimeoutFixture(options: {
    pauseExternalMedia?: boolean;
  }) {
    const requests: string[] = [];
    const bridgeMembers = new Map<string, Set<string>>();
    const mediaSockets: FakePbxWebSocket[] = [];
    const ariSockets: FakePbxWebSocket[] = [];
    const createGate = deferredWithReject<AriChannel>();
    let createdBridgeId: string | undefined;
    let createdEmTime: string | undefined;
    const response = (status: number, body?: unknown) =>
      body === undefined
        ? new Response(null, { status })
        : new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          });
    const pbxMedia = trackPbxMediaChannels();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push(`${method} ${url.pathname}`);
      if (method === "POST" && url.pathname === "/ari/bridges") {
        const bridgeId = url.searchParams.get("bridgeId") ?? "bridge-unknown";
        const type = url.searchParams.get("type");
        createdBridgeId = bridgeId;
        bridgeMembers.set(bridgeId, new Set());
        return response(
          200,
          type === "drts_paired"
            ? { id: bridgeId, technology: "softmix", bridge_type: "mixing" }
            : { id: bridgeId },
        );
      }
      if (
        method === "POST" &&
        /^\/ari\/bridges\/[^/]+\/addChannel$/.test(url.pathname)
      ) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        const channelId = url.searchParams.get("channel") ?? "";
        bridgeMembers.get(bridgeId)?.add(channelId);
        return response(204);
      }
      if (
        method === "POST" &&
        /^\/ari\/bridges\/[^/]+\/removeChannel$/.test(url.pathname)
      ) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        const channelId = url.searchParams.get("channel") ?? "";
        await new Promise((resolve) => setTimeout(resolve, 3));
        bridgeMembers.get(bridgeId)?.delete(channelId);
        return response(204);
      }
      if (method === "DELETE" && /^\/ari\/bridges\/[^/]+$/.test(url.pathname)) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        bridgeMembers.delete(bridgeId);
        return response(204);
      }
      if (method === "POST" && url.pathname === "/ari/channels/externalMedia") {
        if (options.pauseExternalMedia) {
          const channel = await createGate.promise;
          return response(200, channel);
        }
        createdEmTime = new Date().toISOString();
        return response(200, {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: createdEmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
      }
      if (
        method === "POST" &&
        /^\/ari\/channels\/[^/]+\/answer$/.test(url.pathname)
      ) {
        return response(204);
      }
      if (
        method === "DELETE" &&
        /^\/ari\/channels\/[^/]+$/.test(url.pathname)
      ) {
        return response(204);
      }
      return response(404, { message: `unexpected ${method} ${url.pathname}` });
    };
    const ari = new AriHttpClient({
      baseUrl: "http://pbx.local:8088",
      ariUsername: "ari-user",
      ariPassword: "ari-pass",
      fetchImpl: pbxMedia.fetch(fetchImpl),
    });
    const admission: PbxAdmissionPort = {
      async admitCall() {
        return {
          sessionId: "session-1",
          carrierLegId: "carrier-leg-1",
          recordingEligible: true,
          callAuthorityToken: "token-1",
          lineCapability: FIXTURE_LINE_CAPABILITY,
        };
      },
    };
    const gateway = new PbxGateway(
      {
        stasisAppName: "drts-voice",
        carrierEndpointName: "carrier-trunk",
        negotiatedFormat: "ulaw",
        pairedRecording: true,
        ariHttpBaseUrl: "http://pbx.local:8088",
        ariWsBaseUrl: "ws://pbx.local:8088",
        ariUsername: "ari-user",
        ariPassword: "ari-pass",
      },
      ari,
      admission,
      fakePbxWebSocketFactory(mediaSockets),
      pbxMedia.sockets(fakePbxWebSocketFactory(ariSockets)),
    );
    const worker = new MediaWorkerServer({
      voiceRuntimeProductionCapable: true,
      internalKey: "fixture-worker-key",
      pbxStatus: () => gateway.status,
      drainPbx: async (timeoutMs) => {
        const timedOut = await gateway.drain(timeoutMs, () => false);
        gateway.stop();
        return timedOut;
      },
    });
    gateway.start();
    ariSockets[0]!.fire("open", {});
    const fireAri = async (event: unknown) => {
      ariSockets[0]!.fire("message", { data: JSON.stringify(event) });
      await flushAsync();
      await flushAsync();
    };
    const waitForRequest = async (expected: string) => {
      const deadline = Date.now() + 200;
      while (!requests.includes(expected) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(requests).toContain(expected);
    };
    return {
      gateway,
      worker,
      requests,
      bridgeMembers,
      pbxMedia,
      mediaSockets,
      createGate,
      getCreatedBridgeId: () => createdBridgeId,
      getCreatedEmTime: () => createdEmTime,
      fireAri,
      waitForRequest,
    };
  }

  it.each(["reject", "resolve"] as const)(
    "completes DELETE bridge/chan-1/em-1 before worker.drain(25) returns when externalMedia is paused with early em-1 StasisStart (%s)",
    async (outcome) => {
      const fixture = createHttpDrainTimeoutFixture({
        pauseExternalMedia: true,
      });
      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
      await fixture.fireAri(inbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");

      await fixture.fireAri(
        externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: new Date().toISOString(),
          },
          "session-1",
        ),
      );

      const bridgeId = fixture.getCreatedBridgeId();
      expect(bridgeId).toBeTruthy();

      const result = await fixture.worker.drain(25);
      // Assert IMMEDIATELY upon worker.drain(25) returning (no post-drain wait).
      expect(result.timedOut).toBe(true);
      expect(fixture.gateway.status.ariConnected).toBe(false);
      expect(fixture.gateway.controller.activeCarrierCalls).toBe(0);
      expect(fixture.requests).toContain(`DELETE /ari/bridges/${bridgeId}`);
      expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
      expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
      expect(fixture.bridgeMembers.size).toBe(0);

      if (outcome === "reject") {
        fixture.createGate.reject(new Error("ARI createExternalMedia failed"));
      } else {
        fixture.createGate.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: new Date().toISOString(),
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
      }
      await flushAsync();
      await flushAsync();
      expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
      expect(fixture.mediaSockets).toHaveLength(0);
    },
  );

  it("completes DELETE bridge/chan-1/em-1 and clears pendingCarrierWork before worker.drain(25) returns when externalMedia already responded without StasisStart", async () => {
    const fixture = createHttpDrainTimeoutFixture({
      pauseExternalMedia: false,
    });
    const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
    inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
    await fixture.fireAri(inbound);
    await fixture.waitForRequest("POST /ari/channels/externalMedia");
    await flushAsync();
    await flushAsync();

    const bridgeId = fixture.getCreatedBridgeId();
    expect(bridgeId).toBeTruthy();

    const result = await fixture.worker.drain(25);
    // Assert IMMEDIATELY upon worker.drain(25) returning (no post-drain wait).
    expect(result.timedOut).toBe(true);
    expect(fixture.gateway.status.ariConnected).toBe(false);
    expect(fixture.gateway.controller.activeCarrierCalls).toBe(0);
    expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
    expect(fixture.requests).toContain(`DELETE /ari/bridges/${bridgeId}`);
    expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
    expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
    expect(fixture.bridgeMembers.size).toBe(0);
  });

  it("lets an awaiting_media call attach and complete normally during worker.drain(250) (Finding 1B control)", async () => {
    const fixture = createHttpDrainTimeoutFixture({
      pauseExternalMedia: false,
    });
    const attached = vi.fn();
    fixture.gateway.controller.on("call.media_attached", attached);

    const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
    inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
    await fixture.fireAri(inbound);
    await fixture.waitForRequest("POST /ari/channels/externalMedia");
    await flushAsync();
    await flushAsync();

    const bridgeId = fixture.getCreatedBridgeId();
    expect(bridgeId).toBeTruthy();

    const drainPromise = fixture.worker.drain(250);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await fixture.fireAri(
      externalMediaStasisStart(
        {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: fixture.getCreatedEmTime() ?? new Date().toISOString(),
        },
        "session-1",
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    await fixture.fireAri({
      type: "StasisEnd",
      application: inbound.application,
      channel: inbound.channel,
      timestamp: new Date().toISOString(),
    });

    const result = await drainPromise;
    expect(result.timedOut).toBe(false);
    expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
    expect(attached).toHaveBeenCalledTimes(1);
    expect(fixture.requests).toContain(`DELETE /ari/bridges/${bridgeId}`);
    expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
    expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
    expect(fixture.bridgeMembers.size).toBe(0);
  });

  // Codex2 reopen on 8895b9cfcc, Finding 2A: isolate stale MEDIA_START / pending state across legs
  class MinimalFakeDuplexTransport implements NativeVoiceTransportLike {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 3;

    readyState: number = MinimalFakeDuplexTransport.CONNECTING;
    readonly sent: Array<Uint8Array | string> = [];
    private readonly listeners: Record<
      string,
      Array<(event: NativeVoiceTransportEvent) => void>
    > = {};

    constructor(
      readonly url: string,
      readonly headers: Readonly<Record<string, string>>,
    ) {}

    send(data: Uint8Array | string): void {
      this.sent.push(data);
    }

    close(): void {
      if (this.readyState === MinimalFakeDuplexTransport.CLOSED) return;
      this.readyState = MinimalFakeDuplexTransport.CLOSED;
      for (const listener of this.listeners.close ?? []) listener({});
    }

    addEventListener(
      type: "open" | "message" | "close" | "error",
      listener: (event: NativeVoiceTransportEvent) => void,
    ): void {
      (this.listeners[type] ??= []).push(listener);
    }
  }

  function attachSyntheticNativeBridge(
    gateway: PbxGateway,
    options?: { controlOwner?: "ai" | "human" },
  ) {
    const transports: MinimalFakeDuplexTransport[] = [];
    const controlOwner = options?.controlOwner ?? "ai";
    const getSession = vi.fn(
      async (sessionId: string): Promise<GetSessionResult> => ({
        session: {
          voiceSessionId: sessionId,
          resourceScopeId: "scope-1",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          sessionVersion: 1,
          controlOwner,
          dialogState: "collecting",
          mediaState: "active",
        },
      }),
    );
    const factory = (
      _sessionId: string,
      fence: VoiceMediaOutputFence,
    ): OpenAiRealtimeDuplexSession => {
      const transportFactory: NativeVoiceTransportFactory = (url, headers) => {
        const transport = new MinimalFakeDuplexTransport(url, headers);
        transports.push(transport);
        return transport;
      };
      return new OpenAiRealtimeDuplexSession(
        transportFactory,
        "wss://api.openai.test/v1/realtime?model=test",
        "test-token",
        DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
        { fence },
      );
    };
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "offline-test" },
      beforeAttach: createPbxNativeAttachGate({ getSession }),
      createDuplexSession: factory,
    });
    return {
      bridge,
      getSession,
      transports,
      cleanup: () => {
        bridge.close();
        gateway.stop();
      },
    };
  }

  it.each(["StasisEnd", "ChannelHangupRequest"] as const)(
    "isolates leg 1 stale MEDIA_START and buffered audio across same-ID re-entry (%s while removeChannelFromBridge paused)",
    async (termType) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const native = attachSyntheticNativeBridge(gateway);
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        const removeGate = deferred<void>();
        let pauseLeg1Remove = false;
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (pauseLeg1Remove && channelId === "chan-1") {
            ari.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };

        const leg1Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg1Inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(leg1Inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        expect(mediaSockets).toHaveLength(1);

        // +24ms: Leg 1 sends MEDIA_START + 1 inbound binary frame without em-1 StasisStart.
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        mediaSockets[0]!.fire("message", {
          data: new Uint8Array(160).fill(0x11),
        });
        await flushAsync();

        // +25ms: Leg 1 terminates with removeChannelFromBridge paused.
        await vi.advanceTimersByTimeAsync(1);
        pauseLeg1Remove = true;
        await fireAri({
          type: termType,
          application: leg1Inbound.application,
          channel: leg1Inbound.channel,
          timestamp: new Date().toISOString(),
        });

        // +26ms: same chan-1/session-1 re-enters with new creationtime.
        await vi.advanceTimersByTimeAsync(1);
        const leg2Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg2Inbound.channel.creationtime = "2026-12-27T00:00:01.026Z";
        await fireAri(leg2Inbound);

        // +44ms: em-2 HTTP returns and em-2 StasisStart fires (NO second MEDIA_START yet).
        await vi.advanceTimersByTimeAsync(18);
        await flushAsync();
        expect(mediaSockets).toHaveLength(2);
        await fireAri(
          externalMediaStasisStart(
            { id: "em-2", name: "WebSocket/conn-em-2/1" },
            "session-1",
          ),
        );
        await flushAsync();
        await flushAsync();

        expect(
          gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
        ).toBe(false);
        expect(native.getSession).not.toHaveBeenCalled();
        expect(native.bridge.get("session-1")).toBeUndefined();
        expect(native.transports).toHaveLength(0);

        // Release paused Leg 1 removeChannelFromBridge -- must NOT kill Leg 2.
        removeGate.resolve();
        await flushAsync();
        await flushAsync();
        expect(gateway.controller.activeCarrierCalls).toBe(1);
        expect(mediaSockets[1]!.closed).toBe(false);

        // Now Leg 2 sends its own MEDIA_START.
        mediaSockets[1]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-2",
            channel: "WebSocket/conn-em-2/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
        await flushAsync();

        expect(
          gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
        ).toBe(true);
        expect(native.getSession).toHaveBeenCalledTimes(1);
        expect(native.bridge.get("session-1")).toBeDefined();
        expect(native.transports).toHaveLength(1);
        const leg1PayloadBase64 = Buffer.from(
          new Uint8Array(160).fill(0x11),
        ).toString("base64");
        expect(
          native.transports[0]!.sent.some(
            (frame) =>
              typeof frame === "string" && frame.includes(leg1PayloadBase64),
          ),
        ).toBe(false);

        native.cleanup();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("isolates chan-1 stale MEDIA_START and buffered audio when chan-2 directly supersedes same session-1", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { gateway, mediaSockets, fireAri } = createPairedGatewayFixture({
        paired: false,
        admitImpl: (_dnis, providerCallId) => ({
          sessionId: "session-1",
          carrierLegId:
            providerCallId === "chan-1" ? "carrier-leg-1" : "carrier-leg-2",
          recordingEligible: false,
          callAuthorityToken: "token-1",
          lineCapability: FIXTURE_LINE_CAPABILITY,
        }),
      });
      const native = attachSyntheticNativeBridge(gateway);

      const leg1Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      leg1Inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(leg1Inbound);
      await flushAsync();
      expect(mediaSockets).toHaveLength(1);

      mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      mediaSockets[0]!.fire("message", {
        data: new Uint8Array(160).fill(0x11),
      });
      await flushAsync();

      const leg2Inbound = inboundStasisStart("chan-2", LINE_BINDING.dnis, "");
      leg2Inbound.channel.creationtime = "2026-12-27T00:00:01.025Z";
      await fireAri(leg2Inbound);
      await flushAsync();
      expect(mediaSockets).toHaveLength(2);

      await fireAri(
        externalMediaStasisStart(
          { id: "em-2", name: "WebSocket/conn-em-2/1" },
          "session-1",
        ),
      );
      await flushAsync();
      await flushAsync();

      expect(
        gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
      ).toBe(false);
      expect(native.getSession).not.toHaveBeenCalled();
      expect(native.bridge.get("session-1")).toBeUndefined();
      expect(native.transports).toHaveLength(0);

      mediaSockets[1]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-2",
          channel: "WebSocket/conn-em-2/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();
      await flushAsync();

      expect(
        gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
      ).toBe(true);
      expect(native.getSession).toHaveBeenCalledTimes(1);
      expect(native.bridge.get("session-1")).toBeDefined();
      expect(native.transports).toHaveLength(1);
      const leg1PayloadBase64 = Buffer.from(
        new Uint8Array(160).fill(0x11),
      ).toString("base64");
      expect(
        native.transports[0]!.sent.some(
          (frame) =>
            typeof frame === "string" && frame.includes(leg1PayloadBase64),
        ),
      ).toBe(false);

      native.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["ai", "human"] as const)(
    "preserves reverse event order and controlOwner=%s consent gate on leg 2 after leg 1 stale MEDIA_START (Finding 2A control)",
    async (controlOwner) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const native = attachSyntheticNativeBridge(gateway, { controlOwner });
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        const removeGate = deferred<void>();
        let pauseLeg1Remove = false;
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (pauseLeg1Remove && channelId === "chan-1") {
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };

        const leg1Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg1Inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(leg1Inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();

        await vi.advanceTimersByTimeAsync(1);
        pauseLeg1Remove = true;
        await fireAri({
          type: "StasisEnd",
          application: leg1Inbound.application,
          channel: leg1Inbound.channel,
          timestamp: new Date().toISOString(),
        });

        await vi.advanceTimersByTimeAsync(1);
        const leg2Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg2Inbound.channel.creationtime = "2026-12-27T00:00:01.026Z";
        await fireAri(leg2Inbound);
        await vi.advanceTimersByTimeAsync(18);
        await flushAsync();
        expect(mediaSockets).toHaveLength(2);

        // Leg 2 MEDIA_START FIRST (before em-2 StasisStart).
        mediaSockets[1]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-2",
            channel: "WebSocket/conn-em-2/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
        expect(native.getSession).not.toHaveBeenCalled();
        expect(native.bridge.get("session-1")).toBeUndefined();

        // Now Leg 2 em-2 StasisStart.
        await fireAri(
          externalMediaStasisStart(
            { id: "em-2", name: "WebSocket/conn-em-2/1" },
            "session-1",
          ),
        );
        await flushAsync();
        await flushAsync();
        removeGate.resolve();
        await flushAsync();

        expect(native.getSession).toHaveBeenCalledTimes(1);
        if (controlOwner === "ai") {
          expect(native.bridge.get("session-1")).toBeDefined();
          expect(native.transports).toHaveLength(1);
        } else {
          expect(native.bridge.get("session-1")).toBeUndefined();
          expect(native.transports).toHaveLength(0);
        }
        native.cleanup();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "completed_cleanup",
    "old_socket_closed",
    "no_old_handshake",
  ] as const)(
    "waits for leg 2 MEDIA_START before calling getSession (%s, Finding 2A control)",
    async (mode) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const native = attachSyntheticNativeBridge(gateway);
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        const removeGate = deferred<void>();
        let pauseLeg1Remove = false;
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (pauseLeg1Remove && channelId === "chan-1") {
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };

        const leg1Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg1Inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(leg1Inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        if (mode !== "no_old_handshake") {
          mediaSockets[0]!.fire("message", {
            data: buildMediaStartText({
              connectionId: "conn-em-1",
              channel: "WebSocket/conn-em-1/1",
              format: "ulaw",
              optimalFrameSize: 160,
              ptimeMs: 20,
            }),
          });
          await flushAsync();
        }
        if (mode === "old_socket_closed") {
          mediaSockets[0]!.close(1000, "old_closed");
          await flushAsync();
        }

        await vi.advanceTimersByTimeAsync(1);
        if (mode !== "completed_cleanup") pauseLeg1Remove = true;
        await fireAri({
          type: "StasisEnd",
          application: leg1Inbound.application,
          channel: leg1Inbound.channel,
          timestamp: new Date().toISOString(),
        });
        await flushAsync();

        await vi.advanceTimersByTimeAsync(1);
        const leg2Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg2Inbound.channel.creationtime = "2026-12-27T00:00:01.026Z";
        await fireAri(leg2Inbound);
        await vi.advanceTimersByTimeAsync(18);
        await flushAsync();
        expect(mediaSockets).toHaveLength(2);
        await fireAri(
          externalMediaStasisStart(
            { id: "em-2", name: "WebSocket/conn-em-2/1" },
            "session-1",
          ),
        );
        await flushAsync();

        expect(native.getSession).not.toHaveBeenCalled();
        expect(native.bridge.get("session-1")).toBeUndefined();
        expect(native.transports).toHaveLength(0);

        removeGate.resolve();
        mediaSockets[1]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-2",
            channel: "WebSocket/conn-em-2/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
        await flushAsync();

        expect(native.getSession).toHaveBeenCalledTimes(1);
        expect(native.bridge.get("session-1")).toBeDefined();
        expect(native.transports).toHaveLength(1);
        native.cleanup();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Codex2 reopen on 8895b9cfcc, Finding 2B: block bidirectional audio on invalidated unbound socket
  it.each(["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const)(
    "blocks inbound and outbound audio immediately after %s on an unbound media socket",
    async (termType) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const audioInbound = vi.fn();
        gateway.on("audio.inbound", audioInbound);
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        const removeGate = deferred<void>();
        let pauseRemove = false;
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (pauseRemove && channelId === "chan-1") {
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        expect(mediaSockets).toHaveLength(1);
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();

        await vi.advanceTimersByTimeAsync(1);
        pauseRemove = termType !== "ChannelDestroyed";
        await fireAri({
          type: termType,
          application: inbound.application,
          channel: inbound.channel,
          timestamp: new Date().toISOString(),
        });

        expect(
          gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-1"),
        ).toBe(false);
        const sentBefore = mediaSockets[0]!.sent.filter(
          (entry) => entry instanceof Uint8Array,
        ).length;
        mediaSockets[0]!.fire("message", {
          data: new Uint8Array(160).fill(0x22),
        });
        const onTransmitted = vi.fn();
        const onDiscarded = vi.fn();
        const sendResult = gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(0x55),
          onTransmitted,
          onDiscarded,
        );
        const sentAfter = mediaSockets[0]!.sent.filter(
          (entry) => entry instanceof Uint8Array,
        ).length;

        expect(audioInbound).toHaveBeenCalledTimes(0);
        expect(sendResult).toBe("queued");
        expect(sentAfter - sentBefore).toBe(0);
        expect(onTransmitted).toHaveBeenCalledTimes(0);
        expect(onDiscarded).toHaveBeenCalledTimes(1);

        removeGate.resolve();
        await flushAsync();
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "bridge_attached_before_end",
    "completed_cleanup",
    "live_pre_attach",
  ] as const)(
    "preserves unbound/attached audio contract (%s, Finding 2B control)",
    async (mode) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const audioInbound = vi.fn();
        gateway.on("audio.inbound", audioInbound);
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        const removeGate = deferred<void>();
        let pauseRemove = false;
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (pauseRemove && channelId === "chan-1") {
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        if (mode === "bridge_attached_before_end") {
          await fireAri(
            externalMediaStasisStart(
              { id: "em-1", name: "WebSocket/conn-em-1/1" },
              "session-1",
            ),
          );
        }
        await flushAsync();

        if (mode !== "live_pre_attach") {
          await vi.advanceTimersByTimeAsync(1);
          pauseRemove = mode === "bridge_attached_before_end";
          await fireAri({
            type: "StasisEnd",
            application: inbound.application,
            channel: inbound.channel,
            timestamp: new Date().toISOString(),
          });
          await flushAsync();
        }

        const sentBefore = mediaSockets[0]!.sent.filter(
          (entry) => entry instanceof Uint8Array,
        ).length;
        mediaSockets[0]!.fire("message", {
          data: new Uint8Array(160).fill(0x22),
        });
        const onTransmitted = vi.fn();
        const onDiscarded = vi.fn();
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(0x55),
          onTransmitted,
          onDiscarded,
        );
        const sentAfter = mediaSockets[0]!.sent.filter(
          (entry) => entry instanceof Uint8Array,
        ).length;

        if (mode === "live_pre_attach") {
          expect(audioInbound).toHaveBeenCalledTimes(1);
          expect(sentAfter - sentBefore).toBe(1);
          expect(onTransmitted).toHaveBeenCalledTimes(1);
          expect(onDiscarded).toHaveBeenCalledTimes(0);
        } else {
          expect(audioInbound).toHaveBeenCalledTimes(0);
          expect(sentAfter - sentBefore).toBe(0);
          expect(onTransmitted).toHaveBeenCalledTimes(0);
          expect(onDiscarded).toHaveBeenCalledTimes(1);
        }

        removeGate.resolve();
        await flushAsync();
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Codex2 reopen on a849816e6c: Finding 1 (route/blocked/providerRecovery/consent across legs)
  // & Finding 2 (pre-handshake EM termination & real-clock drain cleanup).
  class InteractiveFakeDuplexTransport implements NativeVoiceTransportLike {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 3;

    readyState: number = InteractiveFakeDuplexTransport.CONNECTING;
    readonly sent: Array<Uint8Array | string> = [];
    private readonly listeners: Record<
      string,
      Array<(event: NativeVoiceTransportEvent) => void>
    > = {};

    constructor(
      readonly url: string,
      readonly headers: Readonly<Record<string, string>>,
    ) {}

    send(data: Uint8Array | string): void {
      this.sent.push(data);
    }

    fireOpen(): void {
      if (this.readyState === InteractiveFakeDuplexTransport.CLOSED) return;
      this.readyState = InteractiveFakeDuplexTransport.OPEN;
      for (const listener of this.listeners.open ?? []) listener({});
    }

    fireSessionCreated(sessionId = "rt-sess-1"): void {
      if (this.readyState !== InteractiveFakeDuplexTransport.OPEN) {
        this.fireOpen();
      }
      const data = JSON.stringify({
        type: "session.created",
        session: { id: sessionId },
      });
      for (const listener of this.listeners.message ?? []) listener({ data });
    }

    close(): void {
      if (this.readyState === InteractiveFakeDuplexTransport.CLOSED) return;
      this.readyState = InteractiveFakeDuplexTransport.CLOSED;
      for (const listener of this.listeners.close ?? []) listener({});
    }

    addEventListener(
      type: "open" | "message" | "close" | "error",
      listener: (event: NativeVoiceTransportEvent) => void,
    ): void {
      (this.listeners[type] ??= []).push(listener);
    }
  }

  function hasAppendedAudioByte(
    transport: InteractiveFakeDuplexTransport,
    byte: number,
  ): boolean {
    const encoded = Buffer.from(new Uint8Array(160).fill(byte)).toString(
      "base64",
    );
    return transport.sent.some((frame) => {
      if (typeof frame !== "string") return false;
      try {
        const parsed = JSON.parse(frame) as {
          type?: string;
          audio?: string;
        };
        return (
          parsed.type === "input_audio_buffer.append" &&
          parsed.audio === encoded
        );
      } catch {
        return false;
      }
    });
  }

  function attachInteractiveNativeBridge(
    gateway: PbxGateway,
    options?: {
      initialOwner?: "ai" | "human";
      withProviderRecovery?: boolean;
      recordingNotice?: (sessionId: string) => Promise<void> | undefined;
    },
  ) {
    const transports: InteractiveFakeDuplexTransport[] = [];
    const hostedAccessAbort = new AbortController();
    let controlOwner: "ai" | "human" = options?.initialOwner ?? "ai";
    let sessionVersion = 1;
    const getSession = vi.fn(
      async (sessionId: string): Promise<GetSessionResult> => ({
        session: {
          voiceSessionId: sessionId,
          resourceScopeId: FIXTURE_LINE_CAPABILITY.claims.resourceScopeId,
          routeProfileVersion:
            FIXTURE_LINE_CAPABILITY.claims.routeProfileVersion,
          leaseEpoch: FIXTURE_LINE_CAPABILITY.claims.leaseEpoch,
          sessionVersion,
          lastAppliedControlSequence: 0,
          controlOwner,
          dialogState: "collecting",
          mediaState: "active",
        },
      }),
    );
    const recoveryApi = {
      getSession,
      issueCapability: vi.fn(async () => FIXTURE_LINE_CAPABILITY),
      getDialogueSnapshotRestoration: vi.fn(async () => {
        throw new Error("unexpected getDialogueSnapshotRestoration");
      }),
      resolveInput: vi.fn(async () => {
        throw new Error("unexpected resolveInput");
      }),
      persistDialogueSnapshot: vi.fn(async () => {
        throw new Error("unexpected persistDialogueSnapshot");
      }),
      executeToolCall: vi.fn(async () => {
        throw new Error("unexpected executeToolCall");
      }),
    };
    const factory = (
      _sessionId: string,
      fence: VoiceMediaOutputFence,
    ): OpenAiRealtimeDuplexSession => {
      const transportFactory: NativeVoiceTransportFactory = (url, headers) => {
        const transport = new InteractiveFakeDuplexTransport(url, headers);
        transports.push(transport);
        return transport;
      };
      return new OpenAiRealtimeDuplexSession(
        transportFactory,
        "wss://api.openai.test/v1/realtime?model=test",
        "test-token",
        DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
        { fence },
      );
    };
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "offline-test" },
      ...(options?.withProviderRecovery
        ? {
            providerRecovery: {
              api: recoveryApi,
              signal: hostedAccessAbort.signal,
            },
          }
        : {}),
      beforeAttach: createPbxNativeAttachGate(
        { getSession },
        options?.recordingNotice,
      ),
      createDuplexSession: factory,
    });
    return {
      bridge,
      getSession,
      transports,
      setControlOwner: (owner: "ai" | "human") => {
        controlOwner = owner;
        sessionVersion++;
      },
      cleanup: () => {
        hostedAccessAbort.abort();
        bridge.close();
        gateway.stop();
      },
    };
  }

  /** Real time: the notice is read from disk, however busy the machine is. */
  async function waitWithImmediate(
    predicate: () => boolean,
    label: string,
  ): Promise<void> {
    const startedAt = process.hrtime.bigint();
    while (!predicate()) {
      if (process.hrtime.bigint() - startedAt > 2_000_000_000n) {
        throw new Error(`Timed out waiting for ${label}`);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  it.each([
    { termType: "StasisEnd", leg2Order: "attach_first" },
    { termType: "StasisEnd", leg2Order: "media_start_first" },
    { termType: "ChannelHangupRequest", leg2Order: "attach_first" },
    { termType: "ChannelHangupRequest", leg2Order: "media_start_first" },
  ] as const)(
    "retires established route on same-ID re-entry ($termType, $leg2Order) while removeChannelFromBridge is paused",
    async ({ termType, leg2Order }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const native = attachInteractiveNativeBridge(gateway);
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        const removeGate = deferred<void>();
        let pauseLeg1Remove = false;
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (pauseLeg1Remove && channelId === "chan-1") {
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };

        const leg1Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg1Inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(leg1Inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        await fireAri(
          externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              creationtime: "2026-12-27T00:00:01.024Z",
            },
            "session-1",
          ),
        );
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
        await flushAsync();

        expect(native.transports).toHaveLength(1);
        native.transports[0]!.fireSessionCreated("rt-leg-1");
        mediaSockets[0]!.fire("message", {
          data: new Uint8Array(160).fill(0x22),
        });
        await flushAsync();
        expect(hasAppendedAudioByte(native.transports[0]!, 0x22)).toBe(true);

        // +25ms: Leg 1 terminates with removeChannelFromBridge paused.
        await vi.advanceTimersByTimeAsync(1);
        pauseLeg1Remove = true;
        await fireAri({
          type: termType,
          application: leg1Inbound.application,
          channel: leg1Inbound.channel,
          timestamp: new Date().toISOString(),
        });

        // +26ms: same chan-1/session-1 re-enters with new creationtime.
        await vi.advanceTimersByTimeAsync(1);
        const leg2Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg2Inbound.channel.creationtime = "2026-12-27T00:00:01.026Z";
        await fireAri(leg2Inbound);

        // +44ms: em-2 bridges and handshakes in requested order.
        await vi.advanceTimersByTimeAsync(18);
        await flushAsync();
        expect(mediaSockets).toHaveLength(2);
        const em2Start = externalMediaStasisStart(
          {
            id: "em-2",
            name: "WebSocket/conn-em-2/1",
            creationtime: "2026-12-27T00:00:01.044Z",
          },
          "session-1",
        );
        const sendLeg2MediaStart = () => {
          mediaSockets[1]!.fire("message", {
            data: buildMediaStartText({
              connectionId: "conn-em-2",
              channel: "WebSocket/conn-em-2/1",
              format: "ulaw",
              optimalFrameSize: 160,
              ptimeMs: 20,
            }),
          });
        };
        if (leg2Order === "attach_first") {
          await fireAri(em2Start);
          sendLeg2MediaStart();
        } else {
          sendLeg2MediaStart();
          await fireAri(em2Start);
        }
        await flushAsync();
        await flushAsync();

        expect(
          gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
        ).toBe(true);
        expect(native.getSession).toHaveBeenCalledTimes(2);
        expect(native.transports).toHaveLength(2);
        expect(native.transports[0]!.readyState).toBe(
          InteractiveFakeDuplexTransport.CLOSED,
        );
        native.transports[1]!.fireSessionCreated("rt-leg-2");

        // Send 0x44 before releasing old removeChannelFromBridge.
        mediaSockets[1]!.fire("message", {
          data: new Uint8Array(160).fill(0x44),
        });
        await flushAsync();

        // Release old remove and fire late close/error on old socket.
        removeGate.resolve();
        await flushAsync();
        await flushAsync();
        mediaSockets[0]!.fire("error", {});
        mediaSockets[0]!.fire("close", { code: 1000 });

        // Send 0x55 after old remove resolves.
        mediaSockets[1]!.fire("message", {
          data: new Uint8Array(160).fill(0x55),
        });
        await flushAsync();

        expect(hasAppendedAudioByte(native.transports[0]!, 0x44)).toBe(false);
        expect(hasAppendedAudioByte(native.transports[0]!, 0x55)).toBe(false);
        expect(hasAppendedAudioByte(native.transports[1]!, 0x44)).toBe(true);
        expect(hasAppendedAudioByte(native.transports[1]!, 0x55)).toBe(true);
        expect(native.transports[1]!.readyState).toBe(
          InteractiveFakeDuplexTransport.OPEN,
        );
        expect(mediaSockets[1]!.closed).toBe(false);

        native.cleanup();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("re-checks controlOwner on leg 2 with providerRecovery and blocks old AI route when leg 2 is human", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const native = attachInteractiveNativeBridge(gateway, {
        initialOwner: "ai",
        withProviderRecovery: true,
      });
      const origRemove =
        FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
      const removeGate = deferred<void>();
      let pauseLeg1Remove = false;
      ari.removeChannelFromBridge = async (bridgeId, channelId) => {
        if (pauseLeg1Remove && channelId === "chan-1") {
          await removeGate.promise;
          ari.bridgeMembership.get(bridgeId)?.delete(channelId);
          return;
        }
        return origRemove(bridgeId, channelId);
      };

      const leg1Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      leg1Inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(leg1Inbound);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();
      await fireAri(
        externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: "2026-12-27T00:00:01.024Z",
          },
          "session-1",
        ),
      );
      mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();
      await flushAsync();
      native.transports[0]!.fireSessionCreated("rt-leg-1");
      mediaSockets[0]!.fire("message", {
        data: new Uint8Array(160).fill(0x22),
      });
      await flushAsync();
      expect(hasAppendedAudioByte(native.transports[0]!, 0x22)).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      pauseLeg1Remove = true;
      await fireAri({
        type: "StasisEnd",
        application: leg1Inbound.application,
        channel: leg1Inbound.channel,
        timestamp: new Date().toISOString(),
      });

      await vi.advanceTimersByTimeAsync(1);
      native.setControlOwner("human");
      const leg2Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      leg2Inbound.channel.creationtime = "2026-12-27T00:00:01.026Z";
      await fireAri(leg2Inbound);
      await vi.advanceTimersByTimeAsync(18);
      await flushAsync();
      await fireAri(
        externalMediaStasisStart(
          {
            id: "em-2",
            name: "WebSocket/conn-em-2/1",
            creationtime: "2026-12-27T00:00:01.044Z",
          },
          "session-1",
        ),
      );
      mediaSockets[1]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-2",
          channel: "WebSocket/conn-em-2/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();
      await flushAsync();

      mediaSockets[1]!.fire("message", {
        data: new Uint8Array(160).fill(0x44),
      });
      removeGate.resolve();
      await flushAsync();
      await flushAsync();
      mediaSockets[1]!.fire("message", {
        data: new Uint8Array(160).fill(0x55),
      });
      await flushAsync();

      expect(native.getSession).toHaveBeenCalledTimes(2);
      expect(native.transports).toHaveLength(1);
      expect(native.transports[0]!.readyState).toBe(
        InteractiveFakeDuplexTransport.CLOSED,
      );
      expect(hasAppendedAudioByte(native.transports[0]!, 0x44)).toBe(false);
      expect(hasAppendedAudioByte(native.transports[0]!, 0x55)).toBe(false);
      expect(native.bridge.get("session-1")).toBeUndefined();

      native.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["leg1_blocked_human", "leg1_socket_closed_before_end"] as const)(
    "does not let leg 1 blocked state (%s) block legitimate leg 2",
    async (mode) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const native = attachInteractiveNativeBridge(gateway, {
          initialOwner: mode === "leg1_blocked_human" ? "human" : "ai",
        });
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        const removeGate = deferred<void>();
        let pauseLeg1Remove = false;
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (pauseLeg1Remove && channelId === "chan-1") {
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };

        const leg1Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg1Inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(leg1Inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        await fireAri(
          externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              creationtime: "2026-12-27T00:00:01.024Z",
            },
            "session-1",
          ),
        );
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
        await flushAsync();

        if (mode === "leg1_socket_closed_before_end") {
          expect(native.transports).toHaveLength(1);
          mediaSockets[0]!.close(1000);
          await flushAsync();
        } else {
          expect(native.transports).toHaveLength(0);
          expect(native.bridge.get("session-1")).toBeUndefined();
        }

        await vi.advanceTimersByTimeAsync(1);
        pauseLeg1Remove = true;
        await fireAri({
          type: "StasisEnd",
          application: leg1Inbound.application,
          channel: leg1Inbound.channel,
          timestamp: new Date().toISOString(),
        });

        await vi.advanceTimersByTimeAsync(1);
        native.setControlOwner("ai");
        const leg2Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg2Inbound.channel.creationtime = "2026-12-27T00:00:01.026Z";
        await fireAri(leg2Inbound);
        await vi.advanceTimersByTimeAsync(18);
        await flushAsync();
        await fireAri(
          externalMediaStasisStart(
            {
              id: "em-2",
              name: "WebSocket/conn-em-2/1",
              creationtime: "2026-12-27T00:00:01.044Z",
            },
            "session-1",
          ),
        );
        mediaSockets[1]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-2",
            channel: "WebSocket/conn-em-2/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
        await flushAsync();

        expect(native.getSession).toHaveBeenCalledTimes(2);
        const leg2Transport = native.transports[native.transports.length - 1]!;
        expect(native.bridge.get("session-1")).toBeDefined();
        leg2Transport.fireSessionCreated("rt-leg-2");
        mediaSockets[1]!.fire("message", {
          data: new Uint8Array(160).fill(0x44),
        });
        removeGate.resolve();
        await flushAsync();
        await flushAsync();
        mediaSockets[1]!.fire("message", {
          data: new Uint8Array(160).fill(0x55),
        });
        await flushAsync();
        expect(hasAppendedAudioByte(leg2Transport, 0x44)).toBe(true);
        expect(hasAppendedAudioByte(leg2Transport, 0x55)).toBe(true);

        native.cleanup();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps same-leg duplicate readiness events idempotent and supports cleanup-before-reentry control", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { gateway, mediaSockets, fireAri } = createPairedGatewayFixture();
      const native = attachInteractiveNativeBridge(gateway);

      const leg1Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      leg1Inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(leg1Inbound);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();
      await fireAri(
        externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: "2026-12-27T00:00:01.024Z",
          },
          "session-1",
        ),
      );
      mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();
      await flushAsync();

      const firstRoute = native.bridge.get("session-1");
      expect(firstRoute).toBeDefined();
      expect(native.getSession).toHaveBeenCalledTimes(1);

      // Duplicate readiness signals on the SAME leg must be ignored.
      gateway.emit("media.ready", { sessionId: "session-1" });
      gateway.emit("call.media_attached", {
        channelId: "chan-1",
        sessionId: "session-1",
      });
      await flushAsync();
      expect(native.bridge.get("session-1")).toBe(firstRoute);
      expect(native.getSession).toHaveBeenCalledTimes(1);
      expect(native.transports).toHaveLength(1);

      // Cleanup finishes cleanly before re-entry.
      await vi.advanceTimersByTimeAsync(1);
      await fireAri({
        type: "StasisEnd",
        application: leg1Inbound.application,
        channel: leg1Inbound.channel,
        timestamp: new Date().toISOString(),
      });
      await flushAsync();
      await vi.advanceTimersByTimeAsync(1);
      const leg2Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      leg2Inbound.channel.creationtime = "2026-12-27T00:00:01.026Z";
      await fireAri(leg2Inbound);
      await vi.advanceTimersByTimeAsync(18);
      await flushAsync();
      await fireAri(
        externalMediaStasisStart(
          {
            id: "em-2",
            name: "WebSocket/conn-em-2/1",
            creationtime: "2026-12-27T00:00:01.044Z",
          },
          "session-1",
        ),
      );
      mediaSockets[1]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-2",
          channel: "WebSocket/conn-em-2/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();
      await flushAsync();
      expect(native.getSession).toHaveBeenCalledTimes(2);
      expect(native.transports).toHaveLength(2);
      expect(native.bridge.get("session-1")).not.toBe(firstRoute);

      native.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "StasisEnd_paused_remove",
    "ChannelHangupRequest_paused_remove",
    "cleanup_finished_control",
    "socket_closed_first_control",
  ] as const)(
    "retires active recording consent notice and speech window across same-ID re-entry (%s)",
    async (scenario) => {
      const noticeDir = await mkdtemp(join(tmpdir(), "dev42-notice-"));
      const noticeAudio = Buffer.alloc(160, 0x42);
      const audioSha256 = createHash("sha256")
        .update(noticeAudio)
        .digest("hex");
      await writeFile(join(noticeDir, `${audioSha256}.ulaw`), noticeAudio);
      const noticeAsset: PbxRecordingNoticeAsset = {
        audioSha256,
        format: "ulaw",
        expectedDigit: "1",
        consentEvidenceRef: "dev42-notice",
        disclosureTextVersion: "v1",
      };
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const activeChannelName = "PJSIP/carrier-trunk-chan-1";
        let activeCreationTime = "2026-12-27T00:00:00.000Z";
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture({
            paired: false,
            admitImpl: () => ({
              sessionId: "session-1",
              carrierLegId: "carrier-leg-1",
              recordingEligible: true,
              recordingNotice: noticeAsset,
              callAuthorityToken: "token-1",
              lineCapability: FIXTURE_LINE_CAPABILITY,
            }),
          });
        const ariWithVars: AriClient = ari;
        ariWithVars.setChannelVariable = async (
          channelId: string,
          variable: string,
          value: string,
        ) => {
          await gateway.controller.handleEvent({
            type: "ChannelVarset",
            application: "drts-voice",
            asterisk_id: "pbx-1",
            channel: {
              id: channelId,
              name: activeChannelName,
              creationtime: activeCreationTime,
            },
            timestamp: new Date().toISOString(),
            variable,
            value,
          });
        };
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        const removeGate = deferred<void>();
        let pauseLeg1Remove = false;
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (pauseLeg1Remove && channelId === "chan-1") {
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };

        let seq = 0;
        let version = 1;
        const receiptCount = { value: 0 };
        const sessionState = {
          voiceSessionId: "session-1",
          resourceScopeId: FIXTURE_LINE_CAPABILITY.claims.resourceScopeId,
          routeProfileVersion:
            FIXTURE_LINE_CAPABILITY.claims.routeProfileVersion,
          leaseEpoch: FIXTURE_LINE_CAPABILITY.claims.leaseEpoch,
          sessionVersion: version,
          lastAppliedControlSequence: seq,
          inputEpoch: 0,
          pendingInput: false,
          controlOwner: "ai" as const,
          dialogState: "collecting" as const,
          mediaState: "active" as const,
        };
        const noticeApi = {
          getSession: vi.fn(
            async (): Promise<GetSessionResult> => ({
              session: { ...sessionState },
            }),
          ),
          recordPbxRecordingEvidence: vi.fn(
            async (
              _sid: string,
              _token: string,
              command: Parameters<
                VoiceApiClient["recordPbxRecordingEvidence"]
              >[2],
            ) => {
              receiptCount.value++;
              seq = command.sequence;
              version++;
              sessionState.lastAppliedControlSequence = seq;
              sessionState.sessionVersion = version;
              return {
                applied: true,
                deduped: false,
                gap: false,
                appliedThroughSequence: command.sequence,
                session: { ...sessionState },
              };
            },
          ),
          recordPbxRecordedDisclosure: vi.fn(async () => {
            throw new Error("unexpected recordPbxRecordedDisclosure");
          }),
        };
        const speechWindows: Array<{
          signal: AbortSignal;
          chunks: Uint8Array[];
        }> = [];
        const speechConsent: SpokenRecordingConsentFactory = (
          _window,
          signal,
        ) => {
          const entry = { signal, chunks: [] as Uint8Array[] };
          speechWindows.push(entry);
          return {
            feedAudio: (chunk) => {
              entry.chunks.push(new Uint8Array(chunk));
            },
            result: new Promise(() => {}),
          };
        };
        const notice = attachPbxRecordingConsent(
          gateway,
          noticeApi,
          noticeDir,
          speechConsent,
        );
        const replyMarker = async (socket: FakePbxWebSocket, label: string) => {
          let markerFrame: string | undefined;
          await waitWithImmediate(() => {
            markerFrame = socket.sent.find(
              (frame): frame is string =>
                typeof frame === "string" &&
                frame.startsWith("STOP_MEDIA_BUFFERING "),
            );
            return markerFrame !== undefined;
          }, label);
          const markerId = markerFrame!.split(" ")[1]!;
          socket.fire("message", {
            data: `MEDIA_BUFFERING_COMPLETED ${markerId}`,
          });
        };

        const leg1Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg1Inbound.channel.creationtime = activeCreationTime;
        await fireAri(leg1Inbound);
        await flushAsync();
        await fireAri(
          externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              creationtime: "2026-12-27T00:00:01.000Z",
            },
            "session-1",
          ),
        );
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await replyMarker(mediaSockets[0]!, "leg 1 notice marker");
        await waitWithImmediate(
          () => speechWindows.length === 1,
          "leg 1 speechConsent window",
        );
        expect(receiptCount.value).toBe(1);
        expect(speechWindows[0]!.signal.aborted).toBe(false);
        const p1 = notice("session-1");
        expect(p1).toBeDefined();

        // Terminate leg 1 according to scenario.
        await vi.advanceTimersByTimeAsync(25);
        if (scenario === "socket_closed_first_control") {
          mediaSockets[0]!.close(1000);
          await flushAsync();
        }
        pauseLeg1Remove =
          scenario === "StasisEnd_paused_remove" ||
          scenario === "ChannelHangupRequest_paused_remove";
        await fireAri({
          type:
            scenario === "ChannelHangupRequest_paused_remove"
              ? "ChannelHangupRequest"
              : "StasisEnd",
          application: leg1Inbound.application,
          channel: leg1Inbound.channel,
          timestamp: new Date().toISOString(),
        });
        await flushAsync();

        // Re-enter leg 2 with same chan-1/session-1 and new creationtime.
        await vi.advanceTimersByTimeAsync(1);
        activeCreationTime = "2026-12-27T00:00:01.026Z";
        const leg2Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        leg2Inbound.channel.creationtime = activeCreationTime;
        await fireAri(leg2Inbound);
        await flushAsync();
        await fireAri(
          externalMediaStasisStart(
            {
              id: "em-2",
              name: "WebSocket/conn-em-2/1",
              creationtime: "2026-12-27T00:00:01.026Z",
            },
            "session-1",
          ),
        );
        mediaSockets[1]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-2",
            channel: "WebSocket/conn-em-2/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await replyMarker(mediaSockets[1]!, "leg 2 notice marker");
        await waitWithImmediate(
          () => speechWindows.length === 2,
          "leg 2 speechConsent window",
        );

        const p2 = notice("session-1");
        expect(p2).toBeDefined();
        expect(p2).not.toBe(p1);
        expect(speechWindows[0]!.signal.aborted).toBe(true);
        expect(speechWindows[1]!.signal.aborted).toBe(false);
        expect(receiptCount.value).toBe(2);

        mediaSockets[1]!.fire("message", {
          data: new Uint8Array(160).fill(0x55),
        });
        await flushAsync();

        expect(
          speechWindows[0]!.chunks.some((chunk) => chunk[0] === 0x55),
        ).toBe(false);
        expect(
          speechWindows[1]!.chunks.some((chunk) => chunk[0] === 0x55),
        ).toBe(true);

        // Release old remove and fire late close/error on old socket; leg 2 stays alive.
        removeGate.resolve();
        await flushAsync();
        await flushAsync();
        mediaSockets[0]!.fire("error", {});
        mediaSockets[0]!.fire("close", { code: 1000 });
        expect(speechWindows[1]!.signal.aborted).toBe(false);

        gateway.stop();
        await flushAsync();
      } finally {
        vi.useRealTimers();
        await rm(noticeDir, { recursive: true, force: true });
      }
    },
  );

  // Codex2 reopen on a849816e6c, Finding 2: pre-handshake EM termination & real-clock drain cleanup
  it.each(["ChannelHangupRequest", "StasisEnd", "ChannelDestroyed"] as const)(
    "blocks late MEDIA_START and cleans up call when verified em-1 %s arrives after bridge attach before handshake",
    async (termType) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const native = attachInteractiveNativeBridge(gateway);
        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return {
            ...emChannel,
            channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
          };
        };
        const mediaReady = vi.fn();
        const rejected = vi.fn();
        gateway.on("media.ready", mediaReady);
        gateway.controller.on("call.rejected", rejected);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        await fireAri(externalMediaStasisStart(emChannel, "session-1"));
        expect(mediaSockets).toHaveLength(1);

        // +25ms: EM leg terminates before MEDIA_START handshake (no carrier StasisEnd).
        await vi.advanceTimersByTimeAsync(1);
        await fireAri({
          type: termType,
          application: inbound.application,
          channel: emChannel,
          ...(termType === "ChannelDestroyed" ? { cause: 16 } : {}),
          timestamp: "2026-12-27T00:00:01.025Z",
        });

        // +26ms: late MEDIA_START and bidirectional audio must be rejected/discarded.
        await vi.advanceTimersByTimeAsync(1);
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        mediaSockets[0]!.fire("message", {
          data: new Uint8Array(160).fill(0x22),
        });
        const onDiscarded = vi.fn();
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(0x55),
          undefined,
          onDiscarded,
        );
        await vi.advanceTimersByTimeAsync(60_000);
        await flushAsync();
        await flushAsync();

        expect(mediaReady).not.toHaveBeenCalled();
        expect(native.getSession).not.toHaveBeenCalled();
        expect(native.transports).toHaveLength(0);
        expect(onDiscarded).toHaveBeenCalledTimes(1);
        expect(
          mediaSockets[0]!.sent.filter((frame) => frame instanceof Uint8Array),
        ).toHaveLength(0);
        expect(rejected).toHaveBeenCalledTimes(1);
        expect(gateway.controller.activeCarrierCalls).toBe(0);
        expect(ari.bridgeMembership.size).toBe(0);
        expect(gateway.status.pendingCarrierWork).toBe(false);
        if (termType === "ChannelDestroyed") {
          expect(ari.hungUp).not.toContain("em-1");
        } else {
          expect(ari.hungUp).toContain("em-1");
        }
        expect(ari.hungUp).toContain("chan-1");

        native.cleanup();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "wrong_creationtime_hangup",
    "wrong_creationtime_end",
    "wrong_creationtime_destroyed",
    "no_terminal_control",
  ] as const)(
    "allows pre-handshake call to establish on %s (Finding 2 control)",
    async (mode) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const native = attachInteractiveNativeBridge(gateway);
        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return {
            ...emChannel,
            channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
          };
        };
        const mediaReady = vi.fn();
        gateway.on("media.ready", mediaReady);

        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        await fireAri(externalMediaStasisStart(emChannel, "session-1"));

        if (mode !== "no_terminal_control") {
          await vi.advanceTimersByTimeAsync(1);
          const type =
            mode === "wrong_creationtime_hangup"
              ? "ChannelHangupRequest"
              : mode === "wrong_creationtime_end"
                ? "StasisEnd"
                : "ChannelDestroyed";
          await fireAri({
            type,
            application: inbound.application,
            channel: {
              ...emChannel,
              creationtime: "2026-12-27T00:00:00.999Z",
            },
            ...(type === "ChannelDestroyed" ? { cause: 16 } : {}),
            timestamp: "2026-12-27T00:00:01.025Z",
          });
        }

        await vi.advanceTimersByTimeAsync(1);
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
        await flushAsync();

        expect(mediaReady).toHaveBeenCalledTimes(1);
        expect(native.getSession).toHaveBeenCalledTimes(1);
        expect(native.transports).toHaveLength(1);
        native.transports[0]!.fireSessionCreated("rt-control");
        mediaSockets[0]!.fire("message", {
          data: new Uint8Array(160).fill(0x22),
        });
        const onDiscarded = vi.fn();
        expect(
          gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(0x55),
            undefined,
            onDiscarded,
          ),
        ).toBeUndefined();
        expect(onDiscarded).not.toHaveBeenCalled();
        expect(hasAppendedAudioByte(native.transports[0]!, 0x22)).toBe(true);

        native.cleanup();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "waiting_handshake",
    "em_hangup_request",
    "em_stasis_end",
    "em_channel_destroyed",
    "socket_1006_then_em_stasis_end",
  ] as const)(
    "cleans up bridged pre-handshake call before worker.drain(100) returns (%s)",
    async (mode) => {
      const fixture = createHttpDrainTimeoutFixture({
        pauseExternalMedia: false,
      });
      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
      await fixture.fireAri(inbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");
      await flushAsync();
      await flushAsync();

      const emChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: fixture.getCreatedEmTime() ?? new Date().toISOString(),
      };
      await fixture.fireAri(externalMediaStasisStart(emChannel, "session-1"));
      const bridgeId = fixture.getCreatedBridgeId();
      expect(bridgeId).toBeTruthy();

      if (mode === "em_hangup_request") {
        await fixture.fireAri({
          type: "ChannelHangupRequest",
          application: inbound.application,
          channel: emChannel,
          timestamp: new Date().toISOString(),
        });
      } else if (mode === "em_stasis_end") {
        await fixture.fireAri({
          type: "StasisEnd",
          application: inbound.application,
          channel: emChannel,
          timestamp: new Date().toISOString(),
        });
      } else if (mode === "em_channel_destroyed") {
        await fixture.fireAri({
          type: "ChannelDestroyed",
          application: inbound.application,
          channel: emChannel,
          cause: 16,
          timestamp: new Date().toISOString(),
        });
      } else if (mode === "socket_1006_then_em_stasis_end") {
        fixture.mediaSockets[0]!.close(1006);
        await fixture.fireAri({
          type: "StasisEnd",
          application: inbound.application,
          channel: emChannel,
          timestamp: new Date().toISOString(),
        });
      }

      const result = await fixture.worker.drain(100);
      // Assert immediately upon drain return (no extra post-drain delay).
      if (mode === "waiting_handshake") {
        expect(result.timedOut).toBe(true);
      }
      expect(fixture.gateway.status.ariConnected).toBe(false);
      expect(fixture.gateway.controller.activeCarrierCalls).toBe(0);
      expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
      expect(fixture.bridgeMembers.size).toBe(0);
      expect(fixture.requests).toContain(`DELETE /ari/bridges/${bridgeId}`);
      expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
      if (mode === "em_channel_destroyed") {
        expect(fixture.requests).not.toContain("DELETE /ari/channels/em-1");
      } else {
        expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
      }
    },
  );

  it("lets a fully established call finish cleanly during worker.drain(250) (Finding 2 real-clock control)", async () => {
    const fixture = createHttpDrainTimeoutFixture({
      pauseExternalMedia: false,
    });
    const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
    inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
    await fixture.fireAri(inbound);
    await fixture.waitForRequest("POST /ari/channels/externalMedia");
    await flushAsync();
    await flushAsync();

    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      creationtime: fixture.getCreatedEmTime() ?? new Date().toISOString(),
    };
    await fixture.fireAri(externalMediaStasisStart(emChannel, "session-1"));
    fixture.mediaSockets[0]!.fire("message", {
      data: buildMediaStartText({
        connectionId: "conn-em-1",
        channel: "WebSocket/conn-em-1/1",
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    });
    await flushAsync();
    const bridgeId = fixture.getCreatedBridgeId();
    expect(bridgeId).toBeTruthy();

    const drainPromise = fixture.worker.drain(250);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await fixture.fireAri({
      type: "StasisEnd",
      application: inbound.application,
      channel: inbound.channel,
      timestamp: new Date().toISOString(),
    });

    const result = await drainPromise;
    expect(result.timedOut).toBe(false);
    expect(fixture.gateway.status.activeCarrierCalls).toBe(0);
    expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
    expect(fixture.bridgeMembers.size).toBe(0);
    expect(fixture.requests).toContain(`DELETE /ari/bridges/${bridgeId}`);
    expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
    expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
  });

  // Codex2 reopen on 472aa348e9, Finding 1: superseded consent notice & speech window on rejected re-entry with deferred close
  async function runSupersededConsentReentryScenario(options: {
    paired: boolean;
    deferSocketClose: boolean;
    leg1End: "StasisEnd" | "ChannelHangupRequest";
    leg2Fail: "none" | "createExternalMedia" | "answerChannel";
    pauseLeg1Remove: boolean;
    closeOldSocketBeforeLeg2: boolean;
  }) {
    const noticeDir = await mkdtemp(join(tmpdir(), "dev42-notice-reopen-"));
    const noticeAudio = Buffer.alloc(160, 0x42);
    const audioSha256 = createHash("sha256").update(noticeAudio).digest("hex");
    await writeFile(join(noticeDir, `${audioSha256}.ulaw`), noticeAudio);
    const noticeAsset: PbxRecordingNoticeAsset = {
      audioSha256,
      format: "ulaw",
      expectedDigit: "1",
      consentEvidenceRef: "dev42-notice-reopen",
      disclosureTextVersion: "v1",
    };
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const activeChannelName = "PJSIP/carrier-trunk-chan-1";
      let activeCreationTime = "2026-12-27T00:00:00.000Z";
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture({
          paired: options.paired,
          deferSocketClose: options.deferSocketClose,
          admitImpl: () => ({
            sessionId: "session-1",
            carrierLegId: "carrier-leg-1",
            recordingEligible: true,
            recordingNotice: noticeAsset,
            callAuthorityToken: "token-1",
            lineCapability: FIXTURE_LINE_CAPABILITY,
          }),
        });
      const ariWithVars: AriClient = ari;
      ariWithVars.setChannelVariable = async (
        channelId: string,
        variable: string,
        value: string,
      ) => {
        await gateway.controller.handleEvent({
          type: "ChannelVarset",
          application: "drts-voice",
          asterisk_id: "pbx-1",
          channel: {
            id: channelId,
            name: activeChannelName,
            creationtime: activeCreationTime,
          },
          timestamp: new Date().toISOString(),
          variable,
          value,
        });
      };
      const origRemove =
        FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
      const origAnswer = FakeAriClient.prototype.answerChannel.bind(ari);
      const removeGate = deferred<void>();
      let pauseLeg1Remove = false;
      ari.removeChannelFromBridge = async (bridgeId, channelId) => {
        if (pauseLeg1Remove && channelId === "chan-1") {
          pauseLeg1Remove = false;
          ari.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
          await removeGate.promise;
          ari.bridgeMembership.get(bridgeId)?.delete(channelId);
          return;
        }
        return origRemove(bridgeId, channelId);
      };
      const rejectedEvents: Array<{
        channelId: string;
        sessionId?: string;
        reason: string;
      }> = [];
      gateway.on(
        "call.rejected",
        (payload: {
          channelId: string;
          sessionId?: string;
          reason: string;
        }) => {
          rejectedEvents.push(payload);
        },
      );

      let seq = 0;
      let version = 1;
      const receiptCount = { value: 0 };
      const sessionState = {
        voiceSessionId: "session-1",
        resourceScopeId: FIXTURE_LINE_CAPABILITY.claims.resourceScopeId,
        routeProfileVersion: FIXTURE_LINE_CAPABILITY.claims.routeProfileVersion,
        leaseEpoch: FIXTURE_LINE_CAPABILITY.claims.leaseEpoch,
        sessionVersion: version,
        lastAppliedControlSequence: seq,
        inputEpoch: 0,
        pendingInput: false,
        controlOwner: "ai" as const,
        dialogState: "collecting" as const,
        mediaState: "active" as const,
      };
      const noticeApi = {
        getSession: vi.fn(
          async (): Promise<GetSessionResult> => ({
            session: { ...sessionState },
          }),
        ),
        recordPbxRecordingEvidence: vi.fn(
          async (
            _sid: string,
            _token: string,
            command: Parameters<
              VoiceApiClient["recordPbxRecordingEvidence"]
            >[2],
          ) => {
            receiptCount.value++;
            seq = command.sequence;
            version++;
            sessionState.lastAppliedControlSequence = seq;
            sessionState.sessionVersion = version;
            return {
              applied: true,
              deduped: false,
              gap: false,
              appliedThroughSequence: command.sequence,
              session: { ...sessionState },
            };
          },
        ),
        recordPbxRecordedDisclosure: vi.fn(async () => {
          throw new Error("unexpected recordPbxRecordedDisclosure");
        }),
      };
      const speechWindows: Array<{
        signal: AbortSignal;
        chunks: Uint8Array[];
      }> = [];
      const speechConsent: SpokenRecordingConsentFactory = (
        _window,
        signal,
      ) => {
        const entry = { signal, chunks: [] as Uint8Array[] };
        speechWindows.push(entry);
        return {
          feedAudio: (chunk) => {
            entry.chunks.push(new Uint8Array(chunk));
          },
          result: new Promise(() => {}),
        };
      };
      const notice = attachPbxRecordingConsent(
        gateway,
        noticeApi,
        noticeDir,
        speechConsent,
      );
      const native = attachInteractiveNativeBridge(gateway, {
        recordingNotice: notice,
      });
      const replyMarker = async (socket: FakePbxWebSocket, label: string) => {
        let markerFrame: string | undefined;
        await waitWithImmediate(() => {
          markerFrame = socket.sent.find(
            (frame): frame is string =>
              typeof frame === "string" &&
              frame.startsWith("STOP_MEDIA_BUFFERING "),
          );
          return markerFrame !== undefined;
        }, label);
        const markerId = markerFrame!.split(" ")[1]!;
        socket.fire("message", {
          data: `MEDIA_BUFFERING_COMPLETED ${markerId}`,
        });
      };

      // Leg 1 opens em-1 and establishes consent notice window #1.
      const leg1Inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      leg1Inbound.channel.creationtime = activeCreationTime;
      await fireAri(leg1Inbound);
      if (options.paired) {
        await vi.advanceTimersByTimeAsync(24);
      }
      await flushAsync();
      await fireAri(
        externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: new Date().toISOString(),
          },
          "session-1",
        ),
      );
      mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await replyMarker(mediaSockets[0]!, "leg 1 notice marker");
      await waitWithImmediate(
        () => speechWindows.length === 1,
        "leg 1 speechConsent window",
      );
      expect(receiptCount.value).toBe(1);
      expect(speechWindows[0]!.signal.aborted).toBe(false);
      expect(native.transports).toHaveLength(0);
      const p1 = notice("session-1");
      expect(p1).toBeDefined();

      // Terminate leg 1.
      await vi.advanceTimersByTimeAsync(25);
      if (options.closeOldSocketBeforeLeg2) {
        mediaSockets[0]!.fire("close", { code: 1000 });
        await flushAsync();
      }
      pauseLeg1Remove = options.pauseLeg1Remove;
      await fireAri({
        type: options.leg1End,
        application: leg1Inbound.application,
        channel: leg1Inbound.channel,
        timestamp: new Date().toISOString(),
      });
      await flushAsync();

      // Optional intermediate leg 2 that fails before connection_ready.
      if (options.leg2Fail !== "none") {
        await vi.advanceTimersByTimeAsync(1);
        activeCreationTime = new Date().toISOString();
        const leg2FailInbound = inboundStasisStart(
          "chan-1",
          LINE_BINDING.dnis,
          "",
        );
        leg2FailInbound.channel.creationtime = activeCreationTime;
        if (options.leg2Fail === "createExternalMedia") {
          ari.failExternalMediaCreation = true;
        } else {
          let failOnce = true;
          ari.answerChannel = async (channelId) => {
            if (failOnce) {
              failOnce = false;
              ari.calls.push(`answer:${channelId}`);
              throw new Error("answer_failed_synthetic");
            }
            return origAnswer(channelId);
          };
        }
        await fireAri(leg2FailInbound);
        if (options.paired && options.leg2Fail === "createExternalMedia") {
          await vi.advanceTimersByTimeAsync(25);
        }
        await waitWithImmediate(
          () =>
            rejectedEvents.some(
              (event) => event.reason === "media_setup_failed",
            ) && gateway.controller.activeCarrierCalls === 0,
          "intermediate rejected re-entry",
        );
        ari.failExternalMediaCreation = false;
        ari.answerChannel = origAnswer;
      }

      // Release old remove and close old deferred socket (if not already closed).
      removeGate.resolve();
      await flushAsync();
      await flushAsync();
      if (options.deferSocketClose && !options.closeOldSocketBeforeLeg2) {
        mediaSockets[0]!.fire("close", { code: 1000 });
        await flushAsync();
      }

      // Final leg re-enters with same chan-1/session-1/carrier-leg-1 and new creationtime.
      await vi.advanceTimersByTimeAsync(1);
      activeCreationTime = new Date().toISOString();
      const finalInbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      finalInbound.channel.creationtime = activeCreationTime;
      await fireAri(finalInbound);
      if (options.paired) {
        await vi.advanceTimersByTimeAsync(24);
      }
      await flushAsync();
      expect(mediaSockets).toHaveLength(2);
      await fireAri(
        externalMediaStasisStart(
          {
            id: "em-2",
            name: "WebSocket/conn-em-2/1",
            creationtime: new Date().toISOString(),
          },
          "session-1",
        ),
      );
      mediaSockets[1]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-2",
          channel: "WebSocket/conn-em-2/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await replyMarker(mediaSockets[1]!, "final leg notice marker");
      await waitWithImmediate(
        () => speechWindows.length === 2,
        "final leg speechConsent window",
      );

      const p2 = notice("session-1");
      expect(p2).toBeDefined();
      expect(p2).not.toBe(p1);
      expect(speechWindows[0]!.signal.aborted).toBe(true);
      expect(speechWindows[1]!.signal.aborted).toBe(false);
      expect(receiptCount.value).toBe(2);

      mediaSockets[1]!.fire("message", {
        data: new Uint8Array(160).fill(0x55),
      });
      await flushAsync();

      expect(
        speechWindows[0]!.chunks.filter((chunk) => chunk[0] === 0x55),
      ).toHaveLength(0);
      expect(
        speechWindows[1]!.chunks.filter((chunk) => chunk[0] === 0x55),
      ).toHaveLength(1);
      expect(native.transports).toHaveLength(0);

      // Expire final leg consent answer window without any consent write; native route attaches cleanly.
      await vi.advanceTimersByTimeAsync(12_000);
      await waitWithImmediate(
        () => native.transports.length === 1,
        "final leg native bridge attach after notice timeout",
      );
      expect(native.bridge.get("session-1")).toBeDefined();
      expect(noticeApi.recordPbxRecordedDisclosure).not.toHaveBeenCalled();

      native.cleanup();
      gateway.stop();
      await flushAsync();
    } finally {
      vi.useRealTimers();
      await rm(noticeDir, { recursive: true, force: true });
    }
  }

  it.each([
    {
      paired: false,
      leg1End: "StasisEnd" as const,
      leg2Fail: "createExternalMedia" as const,
    },
    {
      paired: false,
      leg1End: "ChannelHangupRequest" as const,
      leg2Fail: "createExternalMedia" as const,
    },
    {
      paired: false,
      leg1End: "StasisEnd" as const,
      leg2Fail: "answerChannel" as const,
    },
    {
      paired: true,
      leg1End: "StasisEnd" as const,
      leg2Fail: "createExternalMedia" as const,
    },
    {
      paired: true,
      leg1End: "ChannelHangupRequest" as const,
      leg2Fail: "answerChannel" as const,
    },
  ])(
    "retires old consent notice and speech window on rejected re-entry with deferred close (paired=$paired leg1End=$leg1End leg2Fail=$leg2Fail)",
    async ({ paired, leg1End, leg2Fail }) => {
      await runSupersededConsentReentryScenario({
        paired,
        deferSocketClose: true,
        leg1End,
        leg2Fail,
        pauseLeg1Remove: true,
        closeOldSocketBeforeLeg2: false,
      });
    },
  );

  it.each([
    {
      label: "no_intermediate_failure",
      deferSocketClose: true,
      leg2Fail: "none" as const,
      pauseLeg1Remove: true,
      closeOldSocketBeforeLeg2: false,
    },
    {
      label: "sync_close_control",
      deferSocketClose: false,
      leg2Fail: "createExternalMedia" as const,
      pauseLeg1Remove: true,
      closeOldSocketBeforeLeg2: false,
    },
    {
      label: "cleanup_finished_first_control",
      deferSocketClose: true,
      leg2Fail: "createExternalMedia" as const,
      pauseLeg1Remove: false,
      closeOldSocketBeforeLeg2: false,
    },
    {
      label: "old_socket_closed_first_control",
      deferSocketClose: true,
      leg2Fail: "createExternalMedia" as const,
      pauseLeg1Remove: true,
      closeOldSocketBeforeLeg2: true,
    },
  ])(
    "retires old consent notice and speech window in control (%s)",
    async ({
      deferSocketClose,
      leg2Fail,
      pauseLeg1Remove,
      closeOldSocketBeforeLeg2,
    }) => {
      await runSupersededConsentReentryScenario({
        paired: false,
        deferSocketClose,
        leg1End: "StasisEnd",
        leg2Fail,
        pauseLeg1Remove,
        closeOldSocketBeforeLeg2,
      });
    },
  );

  // Codex2 reopen on 472aa348e9, Finding 2: WebSocket drop/error/reject before full establishment (fake clock)
  const FAKE_PRE_ESTABLISH_ORDERINGS = [
    "delayed_em_start",
    "normal_start_paused_bridge",
    "early_start_paused_bridge",
  ] as const;
  const FAKE_PRE_ESTABLISH_INJECTIONS = [
    "handshake_then_close",
    "handshake_then_error",
    "handshake_then_replay",
    "no_handshake_close",
    "wrong_connection_id",
  ] as const;

  async function setupFakePreEstablishOrder(
    ordering: (typeof FAKE_PRE_ESTABLISH_ORDERINGS)[number],
    deferSocketClose: boolean,
  ) {
    const { ari, gateway, mediaSockets, fireAri, sendMediaStart } =
      createPairedGatewayFixture({ deferSocketClose });
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      creationtime: "2026-12-27T00:00:01.024Z",
    };
    const createGate = deferred<AriChannel>();
    const bridgeGate = deferred<void>();
    ari.createExternalMediaChannel = async (params) => {
      ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
      if (ordering === "early_start_paused_bridge") {
        return createGate.promise;
      }
      return {
        ...emChannel,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      };
    };
    const attached = vi.fn();
    const ended = vi.fn();
    const rejected = vi.fn();
    gateway.on("call.media_attached", attached);
    gateway.on("call.ended", ended);
    gateway.on("call.rejected", rejected);

    const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
    inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
    await fireAri(inbound);
    await vi.advanceTimersByTimeAsync(24);
    await flushAsync();

    if (ordering === "normal_start_paused_bridge") {
      ari.addToBridgeGate = {
        channelId: "em-1",
        promise: bridgeGate.promise,
      };
      await fireAri(externalMediaStasisStart(emChannel, "session-1"));
    } else if (ordering === "early_start_paused_bridge") {
      await fireAri(externalMediaStasisStart(emChannel, "session-1"));
      ari.addToBridgeGate = {
        channelId: "em-1",
        promise: bridgeGate.promise,
      };
      createGate.resolve({
        ...emChannel,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await flushAsync();
      await flushAsync();
    }
    expect(mediaSockets).toHaveLength(1);

    const completeOrdering = async () => {
      if (ordering === "delayed_em_start") {
        await fireAri(externalMediaStasisStart(emChannel, "session-1"));
      } else {
        bridgeGate.resolve();
        await flushAsync();
        await flushAsync();
      }
    };
    return {
      ari,
      gateway,
      mediaSockets,
      fireAri,
      sendMediaStart,
      inbound,
      emChannel,
      attached,
      ended,
      rejected,
      completeOrdering,
    };
  }

  const fakePreEstablishCases = FAKE_PRE_ESTABLISH_ORDERINGS.flatMap(
    (ordering) =>
      FAKE_PRE_ESTABLISH_INJECTIONS.map((injection) => ({
        ordering,
        injection,
        deferSocketClose: false,
      })),
  );
  fakePreEstablishCases.push(
    {
      ordering: "delayed_em_start",
      injection: "handshake_then_replay",
      deferSocketClose: true,
    },
    {
      ordering: "delayed_em_start",
      injection: "wrong_connection_id",
      deferSocketClose: true,
    },
  );

  it.each(fakePreEstablishCases)(
    "fails closed and cleans up pre-establishment socket drop (ordering=$ordering injection=$injection deferSocketClose=$deferSocketClose)",
    async ({ ordering, injection, deferSocketClose }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const ctx = await setupFakePreEstablishOrder(
          ordering,
          deferSocketClose,
        );
        const socket = ctx.mediaSockets[0]!;
        if (injection === "handshake_then_close") {
          ctx.sendMediaStart(socket, "conn-em-1");
          socket.close(1006);
        } else if (injection === "handshake_then_error") {
          ctx.sendMediaStart(socket, "conn-em-1");
          socket.fire("error", {});
        } else if (injection === "handshake_then_replay") {
          ctx.sendMediaStart(socket, "conn-em-1");
          ctx.sendMediaStart(socket, "conn-em-1");
        } else if (injection === "no_handshake_close") {
          socket.close(1006);
        } else {
          socket.fire("message", {
            data: buildMediaStartText({
              connectionId: "conn-wrong",
              channel: "WebSocket/conn-wrong/1",
              format: "ulaw",
              optimalFrameSize: 160,
              ptimeMs: 20,
            }),
          });
        }
        await flushAsync();
        await ctx.completeOrdering();
        await vi.advanceTimersByTimeAsync(60_000);
        await flushAsync();
        await flushAsync();

        expect(ctx.attached).not.toHaveBeenCalled();
        expect(
          ctx.gateway.controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          ),
        ).toBe(false);
        expect(ctx.gateway.controller.activeCarrierCalls).toBe(0);
        expect(ctx.ari.bridgeMembership.size).toBe(0);
        expect(ctx.gateway.status.pendingCarrierWork).toBe(false);
        expect(ctx.ari.hungUp).toContain("chan-1");
        expect(ctx.ari.hungUp).toContain("em-1");

        ctx.gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(
    FAKE_PRE_ESTABLISH_ORDERINGS.flatMap((ordering) => [
      { ordering, mode: "normal_establish" as const },
      { ordering, mode: "post_establish_socket_close" as const },
    ]),
  )(
    "preserves normal establishment and post-establishment carrier cutoff (ordering=$ordering mode=$mode)",
    async ({ ordering, mode }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const ctx = await setupFakePreEstablishOrder(ordering, false);
        await ctx.completeOrdering();
        ctx.sendMediaStart(ctx.mediaSockets[0]!, "conn-em-1");
        await flushAsync();

        expect(ctx.attached).toHaveBeenCalledTimes(1);
        expect(
          ctx.gateway.controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          ),
        ).toBe(true);
        expect(ctx.gateway.controller.activeCarrierCalls).toBe(1);
        expect(ctx.ari.bridgeMembership.size).toBe(1);

        if (mode === "post_establish_socket_close") {
          ctx.mediaSockets[0]!.close(1006);
          await vi.advanceTimersByTimeAsync(60_000);
          await flushAsync();
          expect(ctx.rejected).not.toHaveBeenCalled();
          expect(ctx.ended).not.toHaveBeenCalled();
          expect(ctx.gateway.controller.activeCarrierCalls).toBe(1);
          expect(ctx.ari.bridgeMembership.size).toBe(1);
          expect(ctx.gateway.status.pendingCarrierWork).toBe(true);

          await ctx.fireAri({
            type: "StasisEnd",
            application: ctx.inbound.application,
            channel: ctx.inbound.channel,
            timestamp: new Date().toISOString(),
          });
          expect(ctx.ended).toHaveBeenCalledTimes(1);
          expect(ctx.gateway.controller.activeCarrierCalls).toBe(0);
          expect(ctx.ari.bridgeMembership.size).toBe(0);
        }

        ctx.gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Codex2 reopen on 472aa348e9, Finding 2 (real clock): handshake -> close/error -> late EM StasisStart -> drain(100)
  it.each([
    "close_1006_direct",
    "error_direct",
    "close_1006_then_em_stasis_end",
    "close_1006_then_em_channel_destroyed",
    "close_1006_then_em_hangup_request",
  ] as const)(
    "cleans up real-clock orphan call when socket drops after handshake before late EM Start (%s)",
    async (mode) => {
      const fixture = createHttpDrainTimeoutFixture({});
      const ready = vi.fn();
      const closed = vi.fn();
      const attached = vi.fn();
      fixture.gateway.on("media.ready", ready);
      fixture.gateway.on("media.closed", closed);
      fixture.gateway.on("call.media_attached", attached);

      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
      await fixture.fireAri(inbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");
      await flushAsync();
      await flushAsync();

      fixture.mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      if (mode === "error_direct") {
        fixture.mediaSockets[0]!.fire("error", {});
      } else {
        fixture.mediaSockets[0]!.close(1006);
      }
      await flushAsync();

      const emChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: fixture.getCreatedEmTime() ?? new Date().toISOString(),
      };
      await fixture.fireAri(externalMediaStasisStart(emChannel, "session-1"));
      const bridgeId = fixture.getCreatedBridgeId();
      expect(bridgeId).toBeTruthy();

      if (mode === "close_1006_then_em_stasis_end") {
        await fixture.fireAri({
          type: "StasisEnd",
          application: inbound.application,
          channel: emChannel,
          timestamp: new Date().toISOString(),
        });
      } else if (mode === "close_1006_then_em_channel_destroyed") {
        await fixture.fireAri({
          type: "ChannelDestroyed",
          application: inbound.application,
          channel: emChannel,
          cause: 16,
          timestamp: new Date().toISOString(),
        });
      } else if (mode === "close_1006_then_em_hangup_request") {
        await fixture.fireAri({
          type: "ChannelHangupRequest",
          application: inbound.application,
          channel: emChannel,
          timestamp: new Date().toISOString(),
        });
      }

      const result = await fixture.worker.drain(100);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(closed).toHaveBeenCalledTimes(1);
      expect(attached).not.toHaveBeenCalled();
      expect(
        fixture.gateway.controller.isMediaConnectionCurrent(
          "session-1",
          "conn-em-1",
        ),
      ).toBe(false);
      expect(result.timedOut).toBe(false);
      expect(fixture.gateway.controller.activeCarrierCalls).toBe(0);
      expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
      expect(fixture.bridgeMembers.size).toBe(0);
      expect(fixture.requests).toContain(`DELETE /ari/bridges/${bridgeId}`);
      expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
      if (mode === "close_1006_then_em_channel_destroyed") {
        expect(fixture.requests).not.toContain("DELETE /ari/channels/em-1");
      } else {
        expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
      }
    },
  );

  it.each([
    "no_handshake_close_1006_then_start",
    "normal_establish_then_carrier_hangup",
  ] as const)("cleans up real-clock control cleanly (%s)", async (mode) => {
    const fixture = createHttpDrainTimeoutFixture({});
    const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
    inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
    await fixture.fireAri(inbound);
    await fixture.waitForRequest("POST /ari/channels/externalMedia");
    await flushAsync();
    await flushAsync();

    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      creationtime: fixture.getCreatedEmTime() ?? new Date().toISOString(),
    };
    if (mode === "no_handshake_close_1006_then_start") {
      fixture.mediaSockets[0]!.close(1006);
      await fixture.fireAri(externalMediaStasisStart(emChannel, "session-1"));
      const result = await fixture.worker.drain(100);
      const bridgeId = fixture.getCreatedBridgeId();
      expect(bridgeId).toBeTruthy();
      expect(result.timedOut).toBe(false);
      expect(fixture.gateway.controller.activeCarrierCalls).toBe(0);
      expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
      expect(fixture.bridgeMembers.size).toBe(0);
      expect(fixture.requests).toContain(`DELETE /ari/bridges/${bridgeId}`);
      expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
      expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
    } else {
      await fixture.fireAri(externalMediaStasisStart(emChannel, "session-1"));
      fixture.mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();
      const bridgeId = fixture.getCreatedBridgeId();
      expect(bridgeId).toBeTruthy();
      const drainPromise = fixture.worker.drain(250);
      await new Promise((resolve) => setTimeout(resolve, 15));
      await fixture.fireAri({
        type: "StasisEnd",
        application: inbound.application,
        channel: inbound.channel,
        timestamp: new Date().toISOString(),
      });
      const result = await drainPromise;
      expect(result.timedOut).toBe(false);
      expect(fixture.gateway.controller.activeCarrierCalls).toBe(0);
      expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
      expect(fixture.bridgeMembers.size).toBe(0);
      expect(fixture.requests).toContain(`DELETE /ari/bridges/${bridgeId}`);
      expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
      expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
    }
  });

  // Codex2 reopen on 472aa348e9, Finding 3: cancel drain deadline timer when cleanup wins Promise.race
  it.each([
    "waiting_em_start",
    "bridged_waiting_handshake",
    "established_clean_hangup_drain_250",
  ] as const)(
    "leaves zero active ref'd Timeout handles after worker.drain returns (%s)",
    async (mode) => {
      const fixture = createHttpDrainTimeoutFixture({});
      const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      inbound.channel.creationtime = new Date(Date.now() - 1_000).toISOString();
      await fixture.fireAri(inbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");
      await flushAsync();
      await flushAsync();

      const emChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: fixture.getCreatedEmTime() ?? new Date().toISOString(),
      };
      if (mode !== "waiting_em_start") {
        await fixture.fireAri(externalMediaStasisStart(emChannel, "session-1"));
      }
      if (mode === "established_clean_hangup_drain_250") {
        fixture.mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
      }
      const bridgeId = fixture.getCreatedBridgeId();
      expect(bridgeId).toBeTruthy();

      const activeRefdTimeouts = new Map<number, { hasRef: () => boolean }>();
      const hook = createHook({
        init(asyncId, type, _triggerAsyncId, resource) {
          if (
            type === "Timeout" &&
            resource !== null &&
            typeof resource === "object" &&
            "hasRef" in resource &&
            typeof (resource as { hasRef?: unknown }).hasRef === "function"
          ) {
            activeRefdTimeouts.set(
              asyncId,
              resource as { hasRef: () => boolean },
            );
          }
        },
        destroy(asyncId) {
          activeRefdTimeouts.delete(asyncId);
        },
      });
      hook.enable();
      try {
        if (mode === "established_clean_hangup_drain_250") {
          const drainPromise = fixture.worker.drain(250);
          await new Promise((resolve) => setTimeout(resolve, 15));
          await fixture.fireAri({
            type: "StasisEnd",
            application: inbound.application,
            channel: inbound.channel,
            timestamp: new Date().toISOString(),
          });
          const result = await drainPromise;
          expect(result.timedOut).toBe(false);
        } else {
          const result = await fixture.worker.drain(100);
          expect(result.timedOut).toBe(true);
        }
        await flushAsync();
        const remainingRefd = [...activeRefdTimeouts.values()].filter((timer) =>
          timer.hasRef(),
        );
        expect(remainingRefd).toHaveLength(0);
      } finally {
        hook.disable();
      }

      expect(fixture.gateway.controller.activeCarrierCalls).toBe(0);
      expect(fixture.gateway.status.pendingCarrierWork).toBe(false);
      expect(fixture.bridgeMembers.size).toBe(0);
      expect(fixture.requests).toContain(`DELETE /ari/bridges/${bridgeId}`);
      expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
      expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
    },
  );

  // Codex2 reopen on 74c6f980da, Finding 1A: real-clock carrier ChannelDestroyed re-entry
  const waitForRequestCount = async (
    requests: string[],
    expected: string,
    count: number,
  ) => {
    const deadline = Date.now() + 500;
    while (
      requests.filter((entry) => entry === expected).length < count &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(requests.filter((entry) => entry === expected).length).toBe(count);
  };

  it.each(
    (
      ["media_start_only", "em_start_only", "established_both"] as const
    ).flatMap((preDestroyState) =>
      (["old_end_after_reentry", "old_end_dropped"] as const).map(
        (oldEndDelivery) => ({ preDestroyState, oldEndDelivery }),
      ),
    ),
  )(
    "allows trusted new-creationtime re-entry after verified carrier ChannelDestroyed (real clock: $preDestroyState, $oldEndDelivery)",
    async ({ preDestroyState, oldEndDelivery }) => {
      const fixture = createHttpDrainTimeoutFixture({});
      const replayIgnored = vi.fn();
      fixture.gateway.controller.on("call.replay_ignored", replayIgnored);

      const oldCreatedAt = new Date(Date.now() - 1_000).toISOString();
      const oldInbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: oldCreatedAt,
      };
      oldInbound.channel.creationtime = oldCreatedAt;

      await fixture.fireAri(oldInbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");
      await flushAsync();
      await flushAsync();

      const oldEmTime = fixture.getCreatedEmTime() ?? new Date().toISOString();
      const oldEmChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: oldEmTime,
      };
      if (
        preDestroyState === "em_start_only" ||
        preDestroyState === "established_both"
      ) {
        await fixture.fireAri({
          ...externalMediaStasisStart(oldEmChannel, "session-1"),
          asterisk_id: "node-1",
          timestamp: new Date().toISOString(),
        });
      }
      if (
        preDestroyState === "media_start_only" ||
        preDestroyState === "established_both"
      ) {
        fixture.mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
      }

      const oldStasisEnd = {
        type: "StasisEnd" as const,
        application: oldInbound.application,
        channel: oldInbound.channel,
        asterisk_id: "node-1",
        timestamp: new Date().toISOString(),
      };

      await new Promise((resolve) => setTimeout(resolve, 3));
      const destroyedAt = new Date().toISOString();
      await fixture.fireAri({
        type: "ChannelDestroyed",
        application: oldInbound.application,
        channel: oldInbound.channel,
        cause: 16,
        asterisk_id: "node-1",
        timestamp: destroyedAt,
      });

      await new Promise((resolve) => setTimeout(resolve, 3));
      const requestsBeforeReentry = fixture.requests.length;
      const newCreatedAt = new Date().toISOString();
      const newInbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: newCreatedAt,
      };
      newInbound.channel.creationtime = newCreatedAt;
      await fixture.fireAri(newInbound);

      if (oldEndDelivery === "old_end_after_reentry") {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await fixture.fireAri({
          ...oldStasisEnd,
          timestamp: new Date().toISOString(),
        });
      }

      await waitForRequestCount(
        fixture.requests,
        "POST /ari/channels/chan-1/answer",
        2,
      );
      await waitForRequestCount(
        fixture.requests,
        "POST /ari/channels/externalMedia",
        2,
      );
      await flushAsync();
      await flushAsync();

      const newEmTime = fixture.getCreatedEmTime() ?? new Date().toISOString();
      const newEmChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: newEmTime,
      };
      await fixture.fireAri({
        ...externalMediaStasisStart(newEmChannel, "session-1"),
        asterisk_id: "node-1",
        timestamp: new Date().toISOString(),
      });
      const latestSocket =
        fixture.mediaSockets[fixture.mediaSockets.length - 1]!;
      latestSocket.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await new Promise((resolve) => setTimeout(resolve, 45));
      await flushAsync();
      await flushAsync();

      const requestsAfterReentry = fixture.requests.slice(
        requestsBeforeReentry,
      );
      expect(replayIgnored).not.toHaveBeenCalled();
      expect(
        fixture.requests.filter(
          (entry) => entry === "POST /ari/channels/chan-1/answer",
        ),
      ).toHaveLength(2);
      expect(requestsAfterReentry).not.toContain("DELETE /ari/channels/chan-1");
      expect(fixture.gateway.controller.activeCarrierCalls).toBe(1);

      const sentBefore = latestSocket.sent.filter(
        (frame) => frame instanceof Uint8Array,
      ).length;
      const onTransmitted = vi.fn();
      const onDiscarded = vi.fn();
      const sendResult = fixture.gateway.sendAudio(
        "session-1",
        new Uint8Array(160).fill(0x55),
        onTransmitted,
        onDiscarded,
      );
      const sentAfter = latestSocket.sent.filter(
        (frame) => frame instanceof Uint8Array,
      ).length;
      expect(sendResult).toBeUndefined();
      expect(onDiscarded).not.toHaveBeenCalled();
      expect(sentAfter - sentBefore).toBe(1);
      fixture.gateway.stop();
    },
  );

  it.each([
    "exact_old_replay",
    "different_node",
    "missing_node",
    "backdated_creationtime",
    "before_destroyed_timestamp",
    "em_only_destroyed",
  ] as const)(
    "ignores untrusted or replay re-entry after ChannelDestroyed (%s, Finding 1A control)",
    async (mode) => {
      const fixture = createHttpDrainTimeoutFixture({});
      const replayIgnored = vi.fn();
      fixture.gateway.controller.on("call.replay_ignored", replayIgnored);

      const oldCreatedAt = new Date(Date.now() - 1_000).toISOString();
      const oldInbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: oldCreatedAt,
      };
      oldInbound.channel.creationtime = oldCreatedAt;

      await fixture.fireAri(oldInbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");
      await flushAsync();
      await flushAsync();

      const oldEmTime = fixture.getCreatedEmTime() ?? new Date().toISOString();
      const oldEmChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: oldEmTime,
      };
      await fixture.fireAri({
        ...externalMediaStasisStart(oldEmChannel, "session-1"),
        asterisk_id: "node-1",
        timestamp: new Date().toISOString(),
      });
      fixture.mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();

      await new Promise((resolve) => setTimeout(resolve, 10));
      const destroyedAtMs = Date.now();
      const destroyedAt = new Date(destroyedAtMs).toISOString();
      if (mode === "em_only_destroyed") {
        await fixture.fireAri({
          type: "ChannelDestroyed",
          application: oldInbound.application,
          channel: oldEmChannel,
          cause: 16,
          asterisk_id: "node-1",
          timestamp: destroyedAt,
        });
      } else {
        await fixture.fireAri({
          type: "ChannelDestroyed",
          application: oldInbound.application,
          channel: oldInbound.channel,
          cause: 16,
          asterisk_id: "node-1",
          timestamp: destroyedAt,
        });
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
      const attemptCreatedAt =
        mode === "exact_old_replay"
          ? oldCreatedAt
          : mode === "backdated_creationtime"
            ? new Date(Date.parse(oldCreatedAt) - 100).toISOString()
            : mode === "before_destroyed_timestamp"
              ? new Date(destroyedAtMs - 5).toISOString()
              : new Date().toISOString();
      const attempt: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        timestamp:
          mode === "exact_old_replay" ? oldCreatedAt : new Date().toISOString(),
      };
      attempt.channel.creationtime = attemptCreatedAt;
      if (mode === "different_node") {
        attempt.asterisk_id = "node-2";
      } else if (mode !== "missing_node") {
        attempt.asterisk_id = "node-1";
      }

      // Nothing ended the first caller, so PBX still has it under this id.
      if (mode === "em_only_destroyed") {
        fixture.pbxMedia.neverHas(attempt.channel);
      }
      await fixture.fireAri(attempt);
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(replayIgnored).toHaveBeenCalledTimes(1);
      expect(
        fixture.requests.filter(
          (entry) => entry === "POST /ari/channels/chan-1/answer",
        ),
      ).toHaveLength(1);
      expect(fixture.gateway.controller.activeCarrierCalls).toBe(1);
      fixture.gateway.stop();
    },
  );

  it.each(["old_end_before_reentry", "only_old_end_before_reentry"] as const)(
    "connects and sends audio after prior call ended before re-entry (%s, Finding 1A control)",
    async (mode) => {
      const fixture = createHttpDrainTimeoutFixture({});
      const oldCreatedAt = new Date(Date.now() - 1_000).toISOString();
      const oldInbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: oldCreatedAt,
      };
      oldInbound.channel.creationtime = oldCreatedAt;

      await fixture.fireAri(oldInbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");
      await flushAsync();
      await flushAsync();

      const readsBefore = fixture.requests.filter(
        (entry) => entry === "GET /ari/channels/chan-1",
      ).length;
      if (mode === "old_end_before_reentry") {
        await fixture.fireAri({
          type: "ChannelDestroyed",
          application: oldInbound.application,
          channel: oldInbound.channel,
          cause: 16,
          asterisk_id: "node-1",
          timestamp: new Date().toISOString(),
        });
      }
      await fixture.fireAri({
        type: "StasisEnd",
        application: oldInbound.application,
        channel: oldInbound.channel,
        asterisk_id: "node-1",
        timestamp: new Date().toISOString(),
      });
      await waitForRequestCount(
        fixture.requests,
        "GET /ari/channels/chan-1",
        readsBefore + (mode === "old_end_before_reentry" ? 0 : 1),
      );
      // PBX no longer has a caller it already destroyed.
      await waitForRequestCount(
        fixture.requests,
        "DELETE /ari/channels/chan-1",
        mode === "old_end_before_reentry" ? 0 : 1,
      );

      await new Promise((resolve) => setTimeout(resolve, 3));
      const newCreatedAt = new Date().toISOString();
      const newInbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: newCreatedAt,
      };
      newInbound.channel.creationtime = newCreatedAt;
      await fixture.fireAri(newInbound);
      await waitForRequestCount(
        fixture.requests,
        "POST /ari/channels/chan-1/answer",
        2,
      );
      await waitForRequestCount(
        fixture.requests,
        "POST /ari/channels/externalMedia",
        2,
      );
      await flushAsync();
      await flushAsync();

      const newEmChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: fixture.getCreatedEmTime() ?? new Date().toISOString(),
      };
      await fixture.fireAri({
        ...externalMediaStasisStart(newEmChannel, "session-1"),
        asterisk_id: "node-1",
        timestamp: new Date().toISOString(),
      });
      const latestSocket =
        fixture.mediaSockets[fixture.mediaSockets.length - 1]!;
      latestSocket.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();

      const onDiscarded = vi.fn();
      expect(
        fixture.gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(0x55),
          undefined,
          onDiscarded,
        ),
      ).toBeUndefined();
      expect(onDiscarded).not.toHaveBeenCalled();
      expect(fixture.gateway.controller.activeCarrierCalls).toBe(1);
      fixture.gateway.stop();
    },
  );

  it("preserves old paired recording StasisEnd cutoff without terminating the new re-entered call (Finding 1A control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const baseAri = new FakeAriClient();
      let armedCaptureId = "";
      let nextEmSeq = 0;
      const ari = Object.assign(baseAri, {
        verifyPairedRecordingBridge: async () => {},
        armPairedRecording: async (_channelId: string, captureId: string) => {
          armedCaptureId = captureId;
        },
        readPairedRecording: async () => {
          throw new Error("unexpected read");
        },
        readFinalPairedRecording: async (
          channelId: string,
          captureId: string,
          stasisEndAt: string,
        ) => ({
          carrierChannelId: channelId,
          captureId,
          stasisEndAt,
          startMs: 0,
          utcStart: "2026-12-27T00:00:01.024Z",
          utcEnd: "2026-12-27T00:00:01.064Z",
          endMs: 40,
          inbound: Buffer.alloc(320),
          outbound: Buffer.alloc(320),
        }),
      });
      const origCreateEm =
        FakeAriClient.prototype.createExternalMediaChannel.bind(ari);
      ari.createExternalMediaChannel = async (params) => {
        nextEmSeq += 1;
        const em = await origCreateEm(params);
        return {
          ...em,
          id: "em-1",
          name: `WebSocket/conn-em-${nextEmSeq}/1`,
          creationtime: new Date().toISOString(),
          channelvars: {
            [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: `conn-em-${nextEmSeq}`,
          },
        };
      };
      const mediaSockets: FakePbxWebSocket[] = [];
      const ariSockets: FakePbxWebSocket[] = [];
      const admission: PbxAdmissionPort = {
        async admitCall() {
          return {
            sessionId: "session-1",
            carrierLegId: "carrier-leg-1",
            recordingEligible: true,
            callAuthorityToken: "token-1",
            lineCapability: FIXTURE_LINE_CAPABILITY,
          };
        },
      };
      const gateway = new PbxGateway(
        {
          stasisAppName: "drts-voice",
          carrierEndpointName: "carrier-trunk",
          negotiatedFormat: "ulaw",
          pairedRecording: true,
          ariHttpBaseUrl: "http://pbx.local:8088",
          ariWsBaseUrl: "ws://pbx.local:8088",
          ariUsername: "ari-user",
          ariPassword: "ari-pass",
        },
        ari,
        admission,
        fakePbxWebSocketFactory(mediaSockets),
        fakePbxWebSocketFactory(ariSockets),
        async () => ({ close: vi.fn() }),
      );
      gateway.start();
      ariSockets[0]!.fire("open", {});
      const fireAri = async (event: unknown) => {
        ariSockets[0]!.fire("message", { data: JSON.stringify(event) });
        await flushAsync();
        await flushAsync();
      };
      const recordingEnded = vi.fn();
      const replayIgnored = vi.fn();
      gateway.controller.on("call.recording_call_ended", recordingEnded);
      gateway.controller.on("call.replay_ignored", replayIgnored);

      const oldInbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:00.000Z",
      };
      oldInbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(oldInbound);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();
      await fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: "2026-12-27T00:00:01.024Z",
          },
          "session-1",
        ),
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.024Z",
      });
      mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();

      await gateway.activateAuthorizedRecording("session-1", "consented");
      expect(armedCaptureId).not.toBe("");

      await vi.advanceTimersByTimeAsync(3);
      await fireAri({
        type: "ChannelDestroyed",
        application: oldInbound.application,
        channel: oldInbound.channel,
        cause: 16,
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.027Z",
      });
      // ChannelDestroyed alone must NOT emit recording cutoff.
      expect(recordingEnded).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(3);
      const hungUpBeforeReentry = ari.hungUp.length;
      const newInbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.030Z",
      };
      newInbound.channel.creationtime = "2026-12-27T00:00:01.030Z";
      await fireAri(newInbound);

      await vi.advanceTimersByTimeAsync(5);
      await fireAri({
        type: "StasisEnd",
        application: oldInbound.application,
        channel: oldInbound.channel,
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.064Z",
      });
      await flushAsync();
      await flushAsync();

      expect(replayIgnored).not.toHaveBeenCalled();
      expect(recordingEnded).toHaveBeenCalledTimes(1);
      expect(recordingEnded).toHaveBeenCalledWith({
        sessionId: "session-1",
        endedAt: "2026-12-27T00:00:01.064Z",
      });
      expect(ari.hungUp.slice(hungUpBeforeReentry)).not.toContain("chan-1");

      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();
      await fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-2/1",
            creationtime: "2026-12-27T00:00:01.044Z",
          },
          "session-1",
        ),
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.044Z",
      });
      const newSocket = mediaSockets[mediaSockets.length - 1]!;
      newSocket.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-2",
          channel: "WebSocket/conn-em-2/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();
      expect(gateway.controller.activeCarrierCalls).toBe(1);
      const onDiscarded = vi.fn();
      expect(
        gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(0x55),
          undefined,
          onDiscarded,
        ),
      ).toBeUndefined();
      expect(onDiscarded).not.toHaveBeenCalled();
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Codex2 reopen on 74c6f980da, Finding 1A: fake-clock re-entry during setup
  it.each(
    (["paired_wait", "pause_create", "pause_add_em"] as const).flatMap(
      (stage) =>
        (["old_end_after_reentry", "old_end_dropped"] as const).map(
          (oldEndDelivery) => ({ stage, oldEndDelivery }),
        ),
    ),
  )(
    "allows trusted new-creationtime re-entry after verified carrier ChannelDestroyed during setup (fake clock: $stage, $oldEndDelivery)",
    async ({ stage, oldEndDelivery }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture();
        const replayIgnored = vi.fn();
        gateway.controller.on("call.replay_ignored", replayIgnored);

        const createGate = deferred<AriChannel>();
        const addEmGate = deferred<void>();
        let createCount = 0;
        const origAdd = FakeAriClient.prototype.addChannelToBridge.bind(ari);
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          createCount += 1;
          if (stage === "pause_create" && createCount === 1) {
            return createGate.promise;
          }
          return {
            id: `em-${createCount}`,
            name: `WebSocket/conn-em-${createCount}/1`,
            creationtime: new Date().toISOString(),
            channelvars: {
              [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: `conn-em-${createCount}`,
            },
          };
        };
        ari.addChannelToBridge = async (bridgeId, channelId) => {
          if (stage === "pause_add_em" && channelId === "em-1") {
            ari.calls.push(`addToBridge:${bridgeId}:${channelId}`);
            await addEmGate.promise;
            ari.bridgeMembership.get(bridgeId)?.add(channelId);
            return;
          }
          return origAdd(bridgeId, channelId);
        };

        const oldInbound: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:00.000Z",
        };
        oldInbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(oldInbound);

        if (stage === "paired_wait") {
          await vi.advanceTimersByTimeAsync(3);
        } else {
          await vi.advanceTimersByTimeAsync(24);
          await flushAsync();
          if (stage === "pause_add_em") {
            await fireAri({
              ...externalMediaStasisStart(
                {
                  id: "em-1",
                  name: "WebSocket/conn-em-1/1",
                  creationtime: "2026-12-27T00:00:01.024Z",
                },
                "session-1",
              ),
              asterisk_id: "node-1",
              timestamp: "2026-12-27T00:00:01.024Z",
            });
          }
        }

        const oldBridgeId = [...ari.bridgeMembership.keys()][0]!;
        await fireAri({
          type: "ChannelDestroyed",
          application: oldInbound.application,
          channel: oldInbound.channel,
          cause: 16,
          asterisk_id: "node-1",
          timestamp: new Date().toISOString(),
        });

        await vi.advanceTimersByTimeAsync(3);
        const callsBeforeReentry = ari.calls.length;
        const newCreatedAt = new Date().toISOString();
        const newInbound: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: newCreatedAt,
        };
        newInbound.channel.creationtime = newCreatedAt;
        await fireAri(newInbound);

        if (oldEndDelivery === "old_end_after_reentry") {
          await vi.advanceTimersByTimeAsync(5);
          await fireAri({
            type: "StasisEnd",
            application: oldInbound.application,
            channel: oldInbound.channel,
            asterisk_id: "node-1",
            timestamp: new Date().toISOString(),
          });
        }

        if (stage === "pause_create") {
          createGate.resolve({
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: "2026-12-27T00:00:01.024Z",
            channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
          });
        } else if (stage === "pause_add_em") {
          addEmGate.resolve();
        }
        await vi.advanceTimersByTimeAsync(30);
        await flushAsync();
        await flushAsync();

        const newEmId = stage === "paired_wait" ? "em-1" : "em-2";
        const newConnId = `conn-${newEmId}`;
        await fireAri({
          ...externalMediaStasisStart(
            {
              id: newEmId,
              name: `WebSocket/${newConnId}/1`,
              creationtime: new Date().toISOString(),
            },
            "session-1",
          ),
          asterisk_id: "node-1",
          timestamp: new Date().toISOString(),
        });
        const newSocket = mediaSockets[mediaSockets.length - 1]!;
        newSocket.fire("message", {
          data: buildMediaStartText({
            connectionId: newConnId,
            channel: `WebSocket/${newConnId}/1`,
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();

        expect(replayIgnored).not.toHaveBeenCalled();
        expect(ari.calls.slice(callsBeforeReentry)).not.toContain(
          "hangup:chan-1",
        );
        expect(
          ari.calls.filter((entry) => entry === "answer:chan-1"),
        ).toHaveLength(2);
        expect(ari.bridgeMembership.has(oldBridgeId)).toBe(false);
        if (stage !== "paired_wait") {
          expect(ari.hungUp).toContain("em-1");
        }
        expect(gateway.controller.activeCarrierCalls).toBe(1);
        const onDiscarded = vi.fn();
        expect(
          gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(0x55),
            undefined,
            onDiscarded,
          ),
        ).toBeUndefined();
        expect(onDiscarded).not.toHaveBeenCalled();
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Codex2 reopen on 74c6f980da, Finding 1B: setup-phase cleanup when ARI reconnect drops carrier StasisEnd
  it.each([
    { stage: "handshake_only", extraMediaDropAndEnd: false },
    { stage: "bridge_only", extraMediaDropAndEnd: false },
    { stage: "handshake_paused_em_add", extraMediaDropAndEnd: false },
    { stage: "handshake_paused_em_add", extraMediaDropAndEnd: true },
    { stage: "paired_wait_before_drop", extraMediaDropAndEnd: false },
  ] as const)(
    "cleans up setup-phase call on verified carrier ChannelDestroyed without StasisEnd ($stage, extraMediaDrop=$extraMediaDropAndEnd)",
    async ({ stage, extraMediaDropAndEnd }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, ariSockets, fireAri } =
          createPairedGatewayFixture();
        const addEmGate = deferred<void>();
        const origAdd = FakeAriClient.prototype.addChannelToBridge.bind(ari);
        ari.createExternalMediaChannel = async (params) => {
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          return {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: new Date().toISOString(),
            channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
          };
        };
        ari.addChannelToBridge = async (bridgeId, channelId) => {
          if (stage === "handshake_paused_em_add" && channelId === "em-1") {
            ari.calls.push(`addToBridge:${bridgeId}:${channelId}`);
            await addEmGate.promise;
            ari.bridgeMembership.get(bridgeId)?.add(channelId);
            return;
          }
          return origAdd(bridgeId, channelId);
        };
        const recordingEnded = vi.fn();
        gateway.controller.on("call.recording_call_ended", recordingEnded);

        const inbound: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:00.000Z",
        };
        inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(inbound);

        const emChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: "2026-12-27T00:00:01.024Z",
        };

        if (stage === "paired_wait_before_drop") {
          await vi.advanceTimersByTimeAsync(3);
          await fireAri({
            type: "ChannelDestroyed",
            application: inbound.application,
            channel: inbound.channel,
            cause: 16,
            asterisk_id: "node-1",
            timestamp: new Date().toISOString(),
          });
          ariSockets[0]!.fire("close", { code: 1006 });
          await vi.advanceTimersByTimeAsync(250);
          ariSockets[1]!.fire("open", {});
        } else {
          await vi.advanceTimersByTimeAsync(24);
          await flushAsync();
          if (stage === "bridge_only" || stage === "handshake_paused_em_add") {
            await fireAri({
              ...externalMediaStasisStart(emChannel, "session-1"),
              asterisk_id: "node-1",
              timestamp: "2026-12-27T00:00:01.024Z",
            });
          }
          if (
            stage === "handshake_only" ||
            stage === "handshake_paused_em_add"
          ) {
            mediaSockets[0]!.fire("message", {
              data: buildMediaStartText({
                connectionId: "conn-em-1",
                channel: "WebSocket/conn-em-1/1",
                format: "ulaw",
                optimalFrameSize: 160,
                ptimeMs: 20,
              }),
            });
            await flushAsync();
          }
          await vi.advanceTimersByTimeAsync(1);
          ariSockets[0]!.fire("close", { code: 1006 });
          await vi.advanceTimersByTimeAsync(250);
          expect(ariSockets.length).toBeGreaterThanOrEqual(2);
          ariSockets[1]!.fire("open", {});
          ariSockets[1]!.fire("message", {
            data: JSON.stringify({
              type: "ChannelDestroyed",
              application: inbound.application,
              channel: inbound.channel,
              cause: 16,
              asterisk_id: "node-1",
              timestamp: new Date().toISOString(),
            }),
          });
          await flushAsync();
          await flushAsync();
          if (extraMediaDropAndEnd) {
            mediaSockets[0]!.close(1006);
            ariSockets[1]!.fire("message", {
              data: JSON.stringify({
                type: "StasisEnd",
                application: inbound.application,
                channel: emChannel,
                asterisk_id: "node-1",
                timestamp: new Date().toISOString(),
              }),
            });
            await flushAsync();
            await flushAsync();
          }
          if (stage === "handshake_paused_em_add") {
            addEmGate.resolve();
          }
        }

        await vi.advanceTimersByTimeAsync(60_000);
        await flushAsync();
        await flushAsync();

        expect(recordingEnded).not.toHaveBeenCalled();
        expect(gateway.controller.activeCarrierCalls).toBe(0);
        expect(ari.bridgeMembership.size).toBe(0);
        expect(gateway.status.pendingCarrierWork).toBe(false);
        if (stage !== "paired_wait_before_drop") {
          expect(ari.hungUp).toContain("em-1");
          expect(mediaSockets[0]!.closed).toBe(true);
        }
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("retains established call and recording context on carrier ChannelDestroyed until StasisEnd (Finding 1B control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, mediaSockets, fireAri } =
        createPairedGatewayFixture();
      const recordingEnded = vi.fn();
      gateway.controller.on("call.recording_call_ended", recordingEnded);

      const inbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:00.000Z",
      };
      inbound.channel.creationtime = "2026-12-27T00:00:00.000Z";
      await fireAri(inbound);
      await vi.advanceTimersByTimeAsync(24);
      await flushAsync();
      await fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: "2026-12-27T00:00:01.024Z",
          },
          "session-1",
        ),
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.024Z",
      });
      mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();

      await vi.advanceTimersByTimeAsync(1);
      await fireAri({
        type: "ChannelDestroyed",
        application: inbound.application,
        channel: inbound.channel,
        cause: 16,
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.025Z",
      });

      expect(recordingEnded).not.toHaveBeenCalled();
      expect(gateway.controller.activeCarrierCalls).toBe(1);
      expect(ari.bridgeMembership.size).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await fireAri({
        type: "StasisEnd",
        application: inbound.application,
        channel: inbound.channel,
        asterisk_id: "node-1",
        timestamp: "2026-12-27T00:00:01.026Z",
      });
      expect(gateway.controller.activeCarrierCalls).toBe(0);
      expect(ari.bridgeMembership.size).toBe(0);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Codex2 reopen on 74c6f980da, Finding 2: isolate stale contradictory EM StasisStart before wrong-session hangup
  it.each(["before_real_start", "after_attached"] as const)(
    "does not hang up reused em-1 when Call 1 original StasisStart arrives during Call 2 (fake clock: %s)",
    async (timing) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture({
            admitImpl: (_dnis, providerCallId) => ({
              sessionId:
                providerCallId === "chan-1" ? "session-1" : "session-2",
              carrierLegId:
                providerCallId === "chan-1" ? "carrier-leg-1" : "carrier-leg-2",
              recordingEligible: true,
              callAuthorityToken: "token-1",
              lineCapability: FIXTURE_LINE_CAPABILITY,
            }),
          });
        let createSeq = 0;
        ari.createExternalMediaChannel = async (params) => {
          createSeq += 1;
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          const connId = `conn-em-${createSeq}`;
          return {
            id: "em-1",
            name: `WebSocket/${connId}/1`,
            creationtime: new Date().toISOString(),
            channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: connId },
          };
        };
        const rejected = vi.fn();
        gateway.controller.on("call.rejected", rejected);

        const inbound1: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:01.000Z",
        };
        inbound1.channel.creationtime = "2026-12-27T00:00:01.000Z";
        await fireAri(inbound1);
        await vi.advanceTimersByTimeAsync(24);
        await flushAsync();
        const call1EmStart = {
          ...externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              creationtime: "2026-12-27T00:00:01.024Z",
            },
            "session-1",
          ),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:01.024Z",
        };
        await fireAri(call1EmStart);
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();

        await vi.advanceTimersByTimeAsync(1);
        await fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:01.025Z",
        });

        await vi.advanceTimersByTimeAsync(1);
        const hungUpBeforeCall2 = ari.hungUp.length;
        const inbound2: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-2", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:01.026Z",
        };
        inbound2.channel.creationtime = "2026-12-27T00:00:01.026Z";
        await fireAri(inbound2);
        await vi.advanceTimersByTimeAsync(18);
        await flushAsync();
        const call2EmTime = new Date().toISOString();
        const call2EmStart = {
          ...externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-2/1",
              creationtime: call2EmTime,
            },
            "session-2",
          ),
          asterisk_id: "node-1",
          timestamp: call2EmTime,
        };

        if (timing === "before_real_start") {
          await fireAri(call1EmStart);
          expect(ari.hungUp.slice(hungUpBeforeCall2)).not.toContain("em-1");
          await fireAri(call2EmStart);
        } else {
          await fireAri(call2EmStart);
          await fireAri(call1EmStart);
        }

        const socket2 = mediaSockets[mediaSockets.length - 1]!;
        socket2.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-2",
            channel: "WebSocket/conn-em-2/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();

        expect(ari.hungUp.slice(hungUpBeforeCall2)).not.toContain("em-1");
        expect(rejected).not.toHaveBeenCalled();
        const onDiscarded = vi.fn();
        expect(
          gateway.sendAudio(
            "session-2",
            new Uint8Array(160).fill(0x55),
            undefined,
            onDiscarded,
          ),
        ).toBeUndefined();
        expect(onDiscarded).not.toHaveBeenCalled();
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(
    (["before_real_start", "after_attached"] as const).flatMap((timing) =>
      (
        [
          "old_name_and_creationtime",
          "old_creationtime_only",
          "old_name_only",
          "different_asterisk_id",
          "pre_creation_timestamp",
        ] as const
      ).map((mutation) => ({ timing, mutation })),
    ),
  )(
    "isolates foreign-session contradictory em-1 StasisStart without DELETE (real clock: $timing, $mutation)",
    async ({ timing, mutation }) => {
      const fixture = createHttpDrainTimeoutFixture({});
      const rejected = vi.fn();
      fixture.gateway.controller.on("call.rejected", rejected);

      const inboundCreatedAt = new Date(Date.now() - 1_000).toISOString();
      const inbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: inboundCreatedAt,
      };
      inbound.channel.creationtime = inboundCreatedAt;
      await fixture.fireAri(inbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");
      await flushAsync();
      await flushAsync();

      const emCreatedAt =
        fixture.getCreatedEmTime() ?? new Date().toISOString();
      const oldTime = new Date(Date.parse(emCreatedAt) - 500).toISOString();
      const realEmStart = {
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: emCreatedAt,
          },
          "session-1",
        ),
        asterisk_id: "node-1",
        timestamp: emCreatedAt,
      };
      const contradictoryEmStart = {
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name:
              mutation === "old_name_and_creationtime" ||
              mutation === "old_name_only"
                ? "WebSocket/conn-em-old/1"
                : "WebSocket/conn-em-1/1",
            creationtime:
              mutation === "old_name_and_creationtime" ||
              mutation === "old_creationtime_only"
                ? oldTime
                : emCreatedAt,
          },
          "session-old",
        ),
        asterisk_id:
          mutation === "different_asterisk_id" ? "node-other" : "node-1",
        timestamp:
          mutation === "pre_creation_timestamp" ? oldTime : emCreatedAt,
      };
      // PBX itself still says that em-1 is this call's channel.
      if (mutation === "old_name_only")
        fixture.pbxMedia.neverHas(contradictoryEmStart.channel);

      if (timing === "before_real_start") {
        await fixture.fireAri(contradictoryEmStart);
        await fixture.fireAri(realEmStart);
      } else {
        await fixture.fireAri(realEmStart);
        await fixture.fireAri(contradictoryEmStart);
      }
      fixture.mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();

      expect(fixture.requests).not.toContain("DELETE /ari/channels/em-1");
      expect(rejected).not.toHaveBeenCalled();
      const onDiscarded = vi.fn();
      expect(
        fixture.gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(0x55),
          undefined,
          onDiscarded,
        ),
      ).toBeUndefined();
      expect(onDiscarded).not.toHaveBeenCalled();
      fixture.gateway.stop();
    },
  );

  it.each([
    "same_session_contradictory",
    "exact_identity_wrong_session",
  ] as const)("preserves Finding 2 boundary controls (%s)", async (mode) => {
    const fixture = createHttpDrainTimeoutFixture({});
    const rejected = vi.fn();
    fixture.gateway.controller.on("call.rejected", rejected);

    const inboundCreatedAt = new Date(Date.now() - 1_000).toISOString();
    const inbound: AriStasisStartEvent & {
      asterisk_id?: string;
      timestamp?: string;
    } = {
      ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
      asterisk_id: "node-1",
      timestamp: inboundCreatedAt,
    };
    inbound.channel.creationtime = inboundCreatedAt;
    await fixture.fireAri(inbound);
    await fixture.waitForRequest("POST /ari/channels/externalMedia");
    await flushAsync();
    await flushAsync();

    const emCreatedAt = fixture.getCreatedEmTime() ?? new Date().toISOString();
    const oldTime = new Date(Date.parse(emCreatedAt) - 500).toISOString();
    if (mode === "same_session_contradictory") {
      await fixture.fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-old/1",
            creationtime: oldTime,
          },
          "session-1",
        ),
        asterisk_id: "node-1",
        timestamp: emCreatedAt,
      });
      expect(fixture.requests).not.toContain("DELETE /ari/channels/em-1");
      expect(rejected).not.toHaveBeenCalled();
    } else {
      await fixture.fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: emCreatedAt,
          },
          "session-OTHER-TENANT",
        ),
        asterisk_id: "node-1",
        timestamp: emCreatedAt,
      });
      expect(
        fixture.requests.filter(
          (entry) => entry === "DELETE /ari/channels/em-1",
        ),
      ).toHaveLength(1);
      expect(rejected).toHaveBeenCalledWith({
        channelId: "em-1",
        reason: "stale_external_media_correlation",
      });
    }
    fixture.gateway.stop();
  });

  // Codex2 reopen on cb94e454c5, Finding 1: untrusted or stale re-entry after setup-phase ChannelDestroyed
  it.each([
    ...(["media_start_only", "em_start_only"] as const).flatMap(
      (preDestroyState) =>
        (
          [
            "backdated_creationtime",
            "before_destroyed_timestamp",
            "different_node",
            "missing_node",
          ] as const
        ).map((untrustedMode) => ({
          preDestroyState,
          untrustedMode,
          group: "regression" as const,
        })),
    ),
    ...(["media_start_only", "em_start_only", "established_both"] as const).map(
      (preDestroyState) => ({
        preDestroyState,
        untrustedMode: "no_inserted_untrusted" as const,
        group: "control" as const,
      }),
    ),
    ...(["media_start_only", "em_start_only", "established_both"] as const).map(
      (preDestroyState) => ({
        preDestroyState,
        untrustedMode: "exact_old_replay" as const,
        group: "control" as const,
      }),
    ),
    ...(
      [
        "backdated_creationtime",
        "before_destroyed_timestamp",
        "different_node",
        "missing_node",
      ] as const
    ).map((untrustedMode) => ({
      preDestroyState: "established_both" as const,
      untrustedMode,
      group: "control" as const,
    })),
  ])(
    "isolates untrusted/replay re-entry after ChannelDestroyed and lets valid new leg connect and clean up ($group: $preDestroyState, $untrustedMode)",
    async ({ preDestroyState, untrustedMode }) => {
      const fixture = createHttpDrainTimeoutFixture({});
      const replayIgnored = vi.fn();
      const recordingEnded = vi.fn();
      fixture.gateway.controller.on("call.replay_ignored", replayIgnored);
      fixture.gateway.controller.on(
        "call.recording_call_ended",
        recordingEnded,
      );

      const oldCreatedAtMs = Date.now() - 1_000;
      const oldCreatedAt = new Date(oldCreatedAtMs).toISOString();
      const oldInbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: oldCreatedAt,
      };
      oldInbound.channel.creationtime = oldCreatedAt;

      await fixture.fireAri(oldInbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");
      await flushAsync();
      await flushAsync();

      const oldEmTime = fixture.getCreatedEmTime() ?? new Date().toISOString();
      const oldEmChannel: AriChannel = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: oldEmTime,
      };
      if (
        preDestroyState === "em_start_only" ||
        preDestroyState === "established_both"
      ) {
        await fixture.fireAri({
          ...externalMediaStasisStart(oldEmChannel, "session-1"),
          asterisk_id: "node-1",
          timestamp: new Date().toISOString(),
        });
      }
      if (
        preDestroyState === "media_start_only" ||
        preDestroyState === "established_both"
      ) {
        fixture.mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
      }

      const destroyedAtMs = Date.now();
      const destroyedAt = new Date(destroyedAtMs).toISOString();
      await fixture.fireAri({
        type: "ChannelDestroyed",
        application: oldInbound.application,
        channel: oldInbound.channel,
        cause: 16,
        asterisk_id: "node-1",
        timestamp: destroyedAt,
      });

      if (untrustedMode !== "no_inserted_untrusted") {
        await new Promise((resolve) => setTimeout(resolve, 12));
        const attemptNowIso = new Date().toISOString();
        const attemptCreatedAt =
          untrustedMode === "exact_old_replay"
            ? oldCreatedAt
            : untrustedMode === "backdated_creationtime"
              ? new Date(oldCreatedAtMs - 100).toISOString()
              : untrustedMode === "before_destroyed_timestamp"
                ? new Date(destroyedAtMs - 5).toISOString()
                : attemptNowIso;
        const attempt: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          timestamp:
            untrustedMode === "exact_old_replay" ? oldCreatedAt : attemptNowIso,
        };
        attempt.channel.creationtime = attemptCreatedAt;
        if (untrustedMode === "different_node") {
          attempt.asterisk_id = "node-2";
        } else if (untrustedMode !== "missing_node") {
          attempt.asterisk_id = "node-1";
        }
        await fixture.fireAri(attempt);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(replayIgnored).toHaveBeenCalledTimes(1);
        expect(
          fixture.requests.filter(
            (entry) => entry === "POST /ari/channels/chan-1/answer",
          ),
        ).toHaveLength(1);
        expect(
          fixture.requests.filter(
            (entry) => entry === "POST /ari/channels/externalMedia",
          ),
        ).toHaveLength(1);
      }

      expect(recordingEnded).not.toHaveBeenCalled();

      await new Promise((resolve) => setTimeout(resolve, 3));
      const newCreatedAt = new Date().toISOString();
      const newInbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: newCreatedAt,
      };
      newInbound.channel.creationtime = newCreatedAt;
      await fixture.fireAri(newInbound);

      await new Promise((resolve) => setTimeout(resolve, 55));
      await waitForRequestCount(
        fixture.requests,
        "POST /ari/channels/chan-1/answer",
        2,
      );
      await waitForRequestCount(
        fixture.requests,
        "POST /ari/channels/externalMedia",
        2,
      );
      await flushAsync();
      await flushAsync();

      const newEmTime = fixture.getCreatedEmTime() ?? new Date().toISOString();
      await fixture.fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: newEmTime,
          },
          "session-1",
        ),
        asterisk_id: "node-1",
        timestamp: new Date().toISOString(),
      });
      const latestSocket =
        fixture.mediaSockets[fixture.mediaSockets.length - 1]!;
      latestSocket.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();

      expect(fixture.gateway.controller.activeCarrierCalls).toBe(1);
      const onDiscarded = vi.fn();
      expect(
        fixture.gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(0x55),
          undefined,
          onDiscarded,
        ),
      ).toBeUndefined();
      expect(onDiscarded).not.toHaveBeenCalled();

      await fixture.fireAri({
        type: "StasisEnd",
        application: newInbound.application,
        channel: newInbound.channel,
        asterisk_id: "node-1",
        timestamp: new Date().toISOString(),
      });
      await vi.waitFor(() =>
        expect(fixture.gateway.controller.hasPendingDrainWork).toBe(false),
      );
      expect(fixture.gateway.controller.activeCarrierCalls).toBe(0);
      expect(fixture.bridgeMembers.size).toBe(0);
      expect(recordingEnded).not.toHaveBeenCalled();
      fixture.gateway.stop();
    },
  );

  it("keeps destroyedCarrierChannels bounded and excluded from hasPendingDrainWork (Finding 1 control)", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-27T00:00:01.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    try {
      const { ari, gateway, fireAri } = createPairedGatewayFixture({
        paired: false,
      });
      for (let i = 0; i < 1_050; i += 1) {
        const createdAt = new Date(
          Date.parse("2026-12-27T00:00:01.000Z") + i,
        ).toISOString();
        const inbound: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart(`chan-d-${i}`, "0288001001", ""),
          asterisk_id: "node-1",
          timestamp: createdAt,
        };
        inbound.channel.creationtime = createdAt;
        await fireAri(inbound);
        await fireAri({
          type: "ChannelDestroyed",
          application: inbound.application,
          channel: inbound.channel,
          cause: 16,
          asterisk_id: "node-1",
          timestamp: new Date(
            Date.parse("2026-12-27T00:00:01.001Z") + i,
          ).toISOString(),
        });
      }
      expect(gateway.controller.activeCarrierCalls).toBe(0);
      expect(ari.bridgeMembership.size).toBe(0);
      expect(gateway.controller.hasPendingDrainWork).toBe(false);
      const destroyedCache = (
        gateway.controller as unknown as {
          destroyedCarrierChannels: Map<string, unknown>;
        }
      ).destroyedCarrierChannels;
      expect(destroyedCache.size).toBeLessThanOrEqual(1_024);
      gateway.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Codex2 reopen on cb94e454c5, Finding 2A: pre-HTTP replay of ended reused em-1 must not hang up new leg
  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "old_before_new_before_http",
          "new_before_old_before_http",
          "old_before_http_new_after_http",
          "no_old_event",
          "old_after_http",
          "old_after_attached",
        ] as const
      ).map((timing) => ({ paired, timing })),
    ),
  )(
    "protects reused em-1 from Call 1 original StasisStart across paused HTTP create (paired=$paired, timing=$timing)",
    async ({ paired, timing }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture({
            paired,
            admitImpl: (_dnis, providerCallId) => ({
              sessionId:
                providerCallId === "chan-1" ? "session-1" : "session-2",
              carrierLegId:
                providerCallId === "chan-1" ? "carrier-leg-1" : "carrier-leg-2",
              recordingEligible: paired,
              callAuthorityToken: "token-1",
              lineCapability: FIXTURE_LINE_CAPABILITY,
            }),
          });
        const call2CreateGate = deferred<AriChannel>();
        let createSeq = 0;
        let call2EmTime = "";
        let call2EmHangups = 0;
        let call2DestroyedFired = false;
        const origHangup = FakeAriClient.prototype.hangupChannel.bind(ari);
        ari.hangupChannel = async (channelId) => {
          await origHangup(channelId);
          if (createSeq >= 2 && channelId === "em-1") {
            call2EmHangups += 1;
            if (!call2DestroyedFired) {
              call2DestroyedFired = true;
              await fireAri({
                type: "ChannelDestroyed",
                application: "drts-voice",
                channel: {
                  id: "em-1",
                  name: "WebSocket/conn-em-2/1",
                  creationtime: call2EmTime || new Date().toISOString(),
                },
                cause: 16,
                asterisk_id: "node-1",
                timestamp: new Date().toISOString(),
              });
            }
          }
        };
        ari.createExternalMediaChannel = async (params) => {
          createSeq += 1;
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          if (createSeq === 1) {
            return {
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              creationtime: new Date().toISOString(),
              channelvars: {
                [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1",
              },
            };
          }
          call2EmTime = new Date().toISOString();
          return call2CreateGate.promise;
        };
        const rejected = vi.fn();
        gateway.controller.on("call.rejected", rejected);

        const inbound1: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:01.000Z",
        };
        inbound1.channel.creationtime = "2026-12-27T00:00:01.000Z";
        await fireAri(inbound1);
        await vi.advanceTimersByTimeAsync(paired ? 24 : 0);
        await flushAsync();
        const call1EmTime = new Date().toISOString();
        const call1EmStart = {
          ...externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              creationtime: call1EmTime,
            },
            "session-1",
          ),
          asterisk_id: "node-1",
          timestamp: call1EmTime,
        };
        await fireAri(call1EmStart);
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();

        await vi.advanceTimersByTimeAsync(1);
        await fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: new Date().toISOString(),
        });

        await vi.advanceTimersByTimeAsync(1);
        const inbound2CreatedAt = new Date().toISOString();
        const inbound2: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-2", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: inbound2CreatedAt,
        };
        inbound2.channel.creationtime = inbound2CreatedAt;
        await fireAri(inbound2);
        await vi.advanceTimersByTimeAsync(paired ? 24 : 0);
        await flushAsync();
        expect(createSeq).toBe(2);

        const call2EmStart = {
          ...externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-2/1",
              creationtime: call2EmTime,
            },
            "session-2",
          ),
          asterisk_id: "node-1",
          timestamp: call2EmTime,
        };
        const resolveCall2Http = async () => {
          call2CreateGate.resolve({
            id: "em-1",
            name: "WebSocket/conn-em-2/1",
            creationtime: call2EmTime,
            channelvars: {
              [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2",
            },
          });
          await flushAsync();
          await flushAsync();
        };

        if (timing === "old_before_new_before_http") {
          await fireAri(call1EmStart);
          await fireAri(call2EmStart);
          await resolveCall2Http();
        } else if (timing === "new_before_old_before_http") {
          await fireAri(call2EmStart);
          await fireAri(call1EmStart);
          await resolveCall2Http();
        } else if (timing === "old_before_http_new_after_http") {
          await fireAri(call1EmStart);
          await resolveCall2Http();
          await fireAri(call2EmStart);
        } else if (timing === "no_old_event") {
          await resolveCall2Http();
          await fireAri(call2EmStart);
        } else if (timing === "old_after_http") {
          await resolveCall2Http();
          await fireAri(call1EmStart);
          await fireAri(call2EmStart);
        } else {
          await resolveCall2Http();
          await fireAri(call2EmStart);
          await fireAri(call1EmStart);
        }

        const socket2 = mediaSockets[mediaSockets.length - 1]!;
        socket2.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-2",
            channel: "WebSocket/conn-em-2/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();

        expect(call2EmHangups).toBe(0);
        expect(rejected).not.toHaveBeenCalled();
        expect(gateway.controller.activeCarrierCalls).toBe(1);
        const sentBefore = socket2.sent.filter(
          (frame) => frame instanceof Uint8Array,
        ).length;
        const onDiscarded = vi.fn();
        expect(
          gateway.sendAudio(
            "session-2",
            new Uint8Array(160).fill(0x55),
            undefined,
            onDiscarded,
          ),
        ).toBeUndefined();
        expect(onDiscarded).not.toHaveBeenCalled();
        const sentAfter = socket2.sent.filter(
          (frame) => frame instanceof Uint8Array,
        ).length;
        expect(sentAfter - sentBefore).toBe(1);
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Codex2 reopen on cb94e454c5, Finding 2B: pre-HTTP foreign-session contradictory EM StasisStart
  it.each([
    "old_name_and_creationtime",
    "old_creationtime_only",
    "old_name_only",
    "different_asterisk_id",
    "pre_creation_timestamp",
  ] as const)(
    "does not DELETE parked em-1 on foreign-session contradictory StasisStart before HTTP responds (%s)",
    async (mutation) => {
      const fixture = createHttpDrainTimeoutFixture({
        pauseExternalMedia: true,
      });
      const rejected = vi.fn();
      fixture.gateway.controller.on("call.rejected", rejected);

      const inboundCreatedAt = new Date(Date.now() - 1_000).toISOString();
      const inbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: inboundCreatedAt,
      };
      inbound.channel.creationtime = inboundCreatedAt;
      await fixture.fireAri(inbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");

      const emCreatedAt = new Date().toISOString();
      const oldTime = new Date(Date.parse(emCreatedAt) - 500).toISOString();
      await fixture.fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: emCreatedAt,
          },
          "session-1",
        ),
        asterisk_id: "node-1",
        timestamp: emCreatedAt,
      });
      await fixture.fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name:
              mutation === "old_name_and_creationtime" ||
              mutation === "old_name_only"
                ? "WebSocket/conn-em-old/1"
                : "WebSocket/conn-em-1/1",
            creationtime:
              mutation === "old_name_and_creationtime" ||
              mutation === "old_creationtime_only"
                ? oldTime
                : emCreatedAt,
          },
          "session-old",
        ),
        asterisk_id:
          mutation === "different_asterisk_id" ? "node-other" : "node-1",
        timestamp:
          mutation === "pre_creation_timestamp" ? oldTime : emCreatedAt,
      });

      expect(fixture.requests).not.toContain("DELETE /ari/channels/em-1");
      expect(rejected).not.toHaveBeenCalled();

      fixture.createGate.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: emCreatedAt,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await flushAsync();
      await flushAsync();
      fixture.mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();

      expect(fixture.requests).not.toContain("DELETE /ari/channels/em-1");
      expect(rejected).not.toHaveBeenCalled();
      const onDiscarded = vi.fn();
      expect(
        fixture.gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(0x55),
          undefined,
          onDiscarded,
        ),
      ).toBeUndefined();
      expect(onDiscarded).not.toHaveBeenCalled();
      fixture.gateway.stop();
    },
  );

  it.each([
    "same_session_contradictory_before_http",
    "exact_identity_wrong_session_before_http",
    "true_orphan_em_foreign_before_http",
    "pre_http_cancel_cleans_parked_em",
  ] as const)(
    "preserves pre-HTTP ExternalMedia controls (%s)",
    async (control) => {
      const fixture = createHttpDrainTimeoutFixture({
        pauseExternalMedia: true,
      });
      const rejected = vi.fn();
      fixture.gateway.controller.on("call.rejected", rejected);

      const inboundCreatedAt = new Date(Date.now() - 1_000).toISOString();
      const inbound: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: inboundCreatedAt,
      };
      inbound.channel.creationtime = inboundCreatedAt;
      await fixture.fireAri(inbound);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");

      const emCreatedAt = new Date().toISOString();
      const oldTime = new Date(Date.parse(emCreatedAt) - 500).toISOString();
      await fixture.fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: emCreatedAt,
          },
          "session-1",
        ),
        asterisk_id: "node-1",
        timestamp: emCreatedAt,
      });

      if (control === "same_session_contradictory_before_http") {
        await fixture.fireAri({
          ...externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-old/1",
              creationtime: oldTime,
            },
            "session-1",
          ),
          asterisk_id: "node-1",
          timestamp: emCreatedAt,
        });
        expect(fixture.requests).not.toContain("DELETE /ari/channels/em-1");
        expect(rejected).not.toHaveBeenCalled();
      } else if (control === "exact_identity_wrong_session_before_http") {
        await fixture.fireAri({
          ...externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              creationtime: emCreatedAt,
            },
            "session-OTHER-TENANT",
          ),
          asterisk_id: "node-1",
          timestamp: emCreatedAt,
        });
        expect(
          fixture.requests.filter(
            (entry) => entry === "DELETE /ari/channels/em-1",
          ),
        ).toHaveLength(1);
        expect(rejected).toHaveBeenCalledWith({
          channelId: "em-1",
          reason: "unpaired_external_media",
        });
        fixture.createGate.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: emCreatedAt,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await flushAsync();
        fixture.gateway.stop();
        return;
      } else if (control === "true_orphan_em_foreign_before_http") {
        await fixture.fireAri({
          ...externalMediaStasisStart(
            {
              id: "em-foreign",
              name: "WebSocket/conn-foreign/1",
              creationtime: emCreatedAt,
            },
            "session-unknown",
          ),
          asterisk_id: "node-1",
          timestamp: emCreatedAt,
        });
        expect(
          fixture.requests.filter(
            (entry) => entry === "DELETE /ari/channels/em-foreign",
          ),
        ).toHaveLength(1);
        expect(rejected).toHaveBeenCalledWith({
          channelId: "em-foreign",
          reason: "unpaired_external_media",
        });
      } else {
        await fixture.fireAri({
          type: "StasisEnd",
          application: inbound.application,
          channel: inbound.channel,
          asterisk_id: "node-1",
          timestamp: new Date().toISOString(),
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        await flushAsync();
        expect(fixture.requests).toContain("DELETE /ari/channels/em-1");
        expect(fixture.gateway.controller.activeCarrierCalls).toBe(0);
        expect(fixture.bridgeMembers.size).toBe(0);
        fixture.createGate.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: emCreatedAt,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        await flushAsync();
        expect(fixture.gateway.controller.hasPendingDrainWork).toBe(false);
        fixture.gateway.stop();
        return;
      }

      fixture.createGate.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: emCreatedAt,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await flushAsync();
      await flushAsync();
      fixture.mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();

      const onDiscarded = vi.fn();
      expect(
        fixture.gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(0x55),
          undefined,
          onDiscarded,
        ),
      ).toBeUndefined();
      expect(onDiscarded).not.toHaveBeenCalled();
      fixture.gateway.stop();
    },
  );

  // Codex2 reopen on cb94e454c5, Finding 3: intermediate missing-DNIS re-entry must not hang up subsequent valid leg
  function createHttpPausedRemoveFixture(pauseFirstCarrierRemove: boolean) {
    const requests: string[] = [];
    const bridgeMembers = new Map<string, Set<string>>();
    const mediaSockets: FakePbxWebSocket[] = [];
    const ariSockets: FakePbxWebSocket[] = [];
    const removeGate = deferred<void>();
    let pausedOnce = false;
    let createdEmTime: string | undefined;
    const response = (status: number, body?: unknown) =>
      body === undefined
        ? new Response(null, { status })
        : new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          });
    const pbxMedia = trackPbxMediaChannels();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push(`${method} ${url.pathname}`);
      if (method === "POST" && url.pathname === "/ari/bridges") {
        const bridgeId = url.searchParams.get("bridgeId") ?? "bridge-unknown";
        const type = url.searchParams.get("type");
        bridgeMembers.set(bridgeId, new Set());
        return response(
          200,
          type === "drts_paired"
            ? { id: bridgeId, technology: "softmix", bridge_type: "mixing" }
            : { id: bridgeId },
        );
      }
      if (
        method === "POST" &&
        /^\/ari\/bridges\/[^/]+\/addChannel$/.test(url.pathname)
      ) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        const channelId = url.searchParams.get("channel") ?? "";
        bridgeMembers.get(bridgeId)?.add(channelId);
        return response(204);
      }
      if (
        method === "POST" &&
        /^\/ari\/bridges\/[^/]+\/removeChannel$/.test(url.pathname)
      ) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        const channelId = url.searchParams.get("channel") ?? "";
        if (pauseFirstCarrierRemove && !pausedOnce && channelId === "chan-1") {
          pausedOnce = true;
          await removeGate.promise;
        } else {
          await new Promise((resolve) => setTimeout(resolve, 3));
        }
        bridgeMembers.get(bridgeId)?.delete(channelId);
        return response(204);
      }
      if (method === "DELETE" && /^\/ari\/bridges\/[^/]+$/.test(url.pathname)) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        bridgeMembers.delete(bridgeId);
        return response(204);
      }
      if (method === "POST" && url.pathname === "/ari/channels/externalMedia") {
        createdEmTime = new Date().toISOString();
        return response(200, {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: createdEmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
      }
      if (
        method === "POST" &&
        /^\/ari\/channels\/[^/]+\/answer$/.test(url.pathname)
      ) {
        return response(204);
      }
      if (
        method === "DELETE" &&
        /^\/ari\/channels\/[^/]+$/.test(url.pathname)
      ) {
        return response(204);
      }
      return response(404, { message: `unexpected ${method} ${url.pathname}` });
    };
    const ari = new AriHttpClient({
      baseUrl: "http://pbx.local:8088",
      ariUsername: "ari-user",
      ariPassword: "ari-pass",
      fetchImpl: pbxMedia.fetch(fetchImpl),
    });
    const admission: PbxAdmissionPort = {
      async admitCall() {
        return {
          sessionId: "session-1",
          carrierLegId: "carrier-leg-1",
          recordingEligible: true,
          callAuthorityToken: "token-1",
          lineCapability: FIXTURE_LINE_CAPABILITY,
        };
      },
    };
    const gateway = new PbxGateway(
      {
        stasisAppName: "drts-voice",
        carrierEndpointName: "carrier-trunk",
        negotiatedFormat: "ulaw",
        pairedRecording: true,
        ariHttpBaseUrl: "http://pbx.local:8088",
        ariWsBaseUrl: "ws://pbx.local:8088",
        ariUsername: "ari-user",
        ariPassword: "ari-pass",
      },
      ari,
      admission,
      fakePbxWebSocketFactory(mediaSockets),
      pbxMedia.sockets(fakePbxWebSocketFactory(ariSockets)),
    );
    gateway.start();
    ariSockets[0]!.fire("open", {});
    const fireAri = async (event: unknown) => {
      ariSockets[0]!.fire("message", { data: JSON.stringify(event) });
      await flushAsync();
      await flushAsync();
    };
    const waitForRequest = async (expected: string) => {
      const deadline = Date.now() + 200;
      while (!requests.includes(expected) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(requests).toContain(expected);
    };
    return {
      gateway,
      requests,
      bridgeMembers,
      mediaSockets,
      removeGate,
      getCreatedEmTime: () => createdEmTime,
      fireAri,
      waitForRequest,
    };
  }

  it.each([
    "paused_with_reentry",
    "cleanup_first",
    "no_intermediate_leg",
    "no_final_reentry",
  ] as const)(
    "scopes missing_dnis rejection cleanup to its own identity across await (real-clock HTTP: %s)",
    async (mode) => {
      const fixture = createHttpPausedRemoveFixture(
        mode === "paused_with_reentry" || mode === "no_final_reentry",
      );
      const rejected = vi.fn();
      fixture.gateway.controller.on("call.rejected", rejected);

      const call1CreatedAt = new Date(Date.now() - 1_000).toISOString();
      const call1: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: call1CreatedAt,
      };
      call1.channel.creationtime = call1CreatedAt;
      await fixture.fireAri(call1);
      await fixture.waitForRequest("POST /ari/channels/externalMedia");
      await flushAsync();
      await flushAsync();
      const em1Time = fixture.getCreatedEmTime() ?? new Date().toISOString();
      await fixture.fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: em1Time,
          },
          "session-1",
        ),
        asterisk_id: "node-1",
        timestamp: em1Time,
      });
      fixture.mediaSockets[0]!.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();

      await fixture.fireAri({
        type: "ChannelDestroyed",
        application: call1.application,
        channel: call1.channel,
        cause: 16,
        asterisk_id: "node-1",
        timestamp: new Date().toISOString(),
      });

      if (mode !== "no_intermediate_leg") {
        await new Promise((resolve) => setTimeout(resolve, 3));
        const midCreatedAt = new Date().toISOString();
        const mid: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", "", ""),
          args: [],
          asterisk_id: "node-1",
          timestamp: midCreatedAt,
        };
        mid.channel.creationtime = midCreatedAt;
        await fixture.fireAri(mid);
        if (mode === "cleanup_first") {
          await waitForRequestCount(
            fixture.requests,
            "DELETE /ari/channels/chan-1",
            1,
          );
          expect(rejected).toHaveBeenCalledWith({
            channelId: "chan-1",
            reason: "missing_dnis",
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 6));
        await fixture.fireAri({
          type: "StasisEnd",
          application: mid.application,
          channel: mid.channel,
          asterisk_id: "node-1",
          timestamp: new Date().toISOString(),
        });
      }

      if (mode === "no_final_reentry") {
        fixture.removeGate.resolve();
        await new Promise((resolve) => setTimeout(resolve, 25));
        await flushAsync();
        expect(rejected).toHaveBeenCalledWith({
          channelId: "chan-1",
          reason: "missing_dnis",
        });
        expect(fixture.requests).toContain("DELETE /ari/channels/chan-1");
        expect(fixture.gateway.controller.activeCarrierCalls).toBe(0);
        expect(fixture.bridgeMembers.size).toBe(0);
        expect(fixture.gateway.controller.hasPendingDrainWork).toBe(false);
        fixture.gateway.stop();
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 3));
      const requestsBeforeCall3 = fixture.requests.length;
      const call3CreatedAt = new Date().toISOString();
      const call3: AriStasisStartEvent & {
        asterisk_id?: string;
        timestamp?: string;
      } = {
        ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: call3CreatedAt,
      };
      call3.channel.creationtime = call3CreatedAt;
      await fixture.fireAri(call3);
      await new Promise((resolve) => setTimeout(resolve, 55));
      await waitForRequestCount(
        fixture.requests,
        "POST /ari/channels/chan-1/answer",
        2,
      );
      await waitForRequestCount(
        fixture.requests,
        "POST /ari/channels/externalMedia",
        2,
      );
      await flushAsync();
      await flushAsync();
      const em3Time = fixture.getCreatedEmTime() ?? new Date().toISOString();
      await fixture.fireAri({
        ...externalMediaStasisStart(
          {
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: em3Time,
          },
          "session-1",
        ),
        asterisk_id: "node-1",
        timestamp: em3Time,
      });
      const latestSocket =
        fixture.mediaSockets[fixture.mediaSockets.length - 1]!;
      latestSocket.fire("message", {
        data: buildMediaStartText({
          connectionId: "conn-em-1",
          channel: "WebSocket/conn-em-1/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
      await flushAsync();
      expect(
        fixture.gateway.controller.isMediaConnectionCurrent(
          "session-1",
          "conn-em-1",
        ),
      ).toBe(true);

      if (mode === "paused_with_reentry") {
        fixture.removeGate.resolve();
        await new Promise((resolve) => setTimeout(resolve, 25));
        await flushAsync();
        await flushAsync();
        expect(rejected).not.toHaveBeenCalledWith({
          channelId: "chan-1",
          reason: "missing_dnis",
        });
      }

      expect(fixture.requests.slice(requestsBeforeCall3)).not.toContain(
        "DELETE /ari/channels/chan-1",
      );
      expect(fixture.gateway.controller.activeCarrierCalls).toBe(1);
      expect(
        fixture.gateway.controller.isMediaConnectionCurrent(
          "session-1",
          "conn-em-1",
        ),
      ).toBe(true);
      const onDiscarded = vi.fn();
      expect(
        fixture.gateway.sendAudio(
          "session-1",
          new Uint8Array(160).fill(0x55),
          undefined,
          onDiscarded,
        ),
      ).toBeUndefined();
      expect(onDiscarded).not.toHaveBeenCalled();
      fixture.gateway.stop();
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "paused_with_reentry",
          "cleanup_first",
          "no_intermediate_leg",
          "no_final_reentry",
        ] as const
      ).map((mode) => ({ paired, mode })),
    ),
  )(
    "scopes missing_dnis rejection cleanup to its own identity across await (paired=$paired, mode=$mode)",
    async ({ paired, mode }) => {
      vi.useFakeTimers({
        now: Date.parse("2026-12-27T00:00:01.000Z"),
        toFake: ["Date", "setTimeout", "clearTimeout"],
      });
      try {
        const { ari, gateway, mediaSockets, fireAri } =
          createPairedGatewayFixture({ paired });
        const rejected = vi.fn();
        gateway.controller.on("call.rejected", rejected);

        const removeGate = deferred<void>();
        let pausedOnce = false;
        const origRemove =
          FakeAriClient.prototype.removeChannelFromBridge.bind(ari);
        ari.removeChannelFromBridge = async (bridgeId, channelId) => {
          if (
            (mode === "paused_with_reentry" || mode === "no_final_reentry") &&
            !pausedOnce &&
            channelId === "chan-1"
          ) {
            pausedOnce = true;
            ari.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
            await removeGate.promise;
            ari.bridgeMembership.get(bridgeId)?.delete(channelId);
            return;
          }
          return origRemove(bridgeId, channelId);
        };
        let createSeq = 0;
        let lastCreatedEmTime = "";
        ari.createExternalMediaChannel = async (params) => {
          createSeq += 1;
          ari.calls.push(`createExternalMedia:${params.data}:${params.format}`);
          const emId = createSeq === 1 ? "em-1" : "em-2";
          const connId = `conn-${emId}`;
          lastCreatedEmTime = new Date().toISOString();
          return {
            id: emId,
            name: `WebSocket/${connId}/1`,
            creationtime: lastCreatedEmTime,
            channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: connId },
          };
        };

        const call1: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: "2026-12-27T00:00:00.000Z",
        };
        call1.channel.creationtime = "2026-12-27T00:00:00.000Z";
        await fireAri(call1);
        await vi.advanceTimersByTimeAsync(paired ? 24 : 0);
        await flushAsync();
        const em1Time = lastCreatedEmTime || new Date().toISOString();
        await fireAri({
          ...externalMediaStasisStart(
            {
              id: "em-1",
              name: "WebSocket/conn-em-1/1",
              creationtime: em1Time,
            },
            "session-1",
          ),
          asterisk_id: "node-1",
          timestamp: em1Time,
        });
        mediaSockets[0]!.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-1",
            channel: "WebSocket/conn-em-1/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();

        await vi.advanceTimersByTimeAsync(1);
        await fireAri({
          type: "ChannelDestroyed",
          application: call1.application,
          channel: call1.channel,
          cause: 16,
          asterisk_id: "node-1",
          timestamp: new Date().toISOString(),
        });

        if (mode !== "no_intermediate_leg") {
          await vi.advanceTimersByTimeAsync(3);
          const midCreatedAt = new Date().toISOString();
          const mid: AriStasisStartEvent & {
            asterisk_id?: string;
            timestamp?: string;
          } = {
            ...inboundStasisStart("chan-1", "", ""),
            args: [],
            asterisk_id: "node-1",
            timestamp: midCreatedAt,
          };
          mid.channel.creationtime = midCreatedAt;
          await fireAri(mid);
          if (mode === "cleanup_first") {
            expect(rejected).toHaveBeenCalledWith({
              channelId: "chan-1",
              reason: "missing_dnis",
            });
            expect(ari.hungUp).toContain("chan-1");
          }
          await vi.advanceTimersByTimeAsync(6);
          await fireAri({
            type: "StasisEnd",
            application: mid.application,
            channel: mid.channel,
            asterisk_id: "node-1",
            timestamp: new Date().toISOString(),
          });
        }

        if (mode === "no_final_reentry") {
          removeGate.resolve();
          await flushAsync();
          await flushAsync();
          expect(rejected).toHaveBeenCalledWith({
            channelId: "chan-1",
            reason: "missing_dnis",
          });
          expect(ari.hungUp).toContain("chan-1");
          expect(gateway.controller.activeCarrierCalls).toBe(0);
          expect(ari.bridgeMembership.size).toBe(0);
          expect(gateway.controller.hasPendingDrainWork).toBe(false);
          gateway.stop();
          return;
        }

        await vi.advanceTimersByTimeAsync(3);
        const callsBeforeCall3 = ari.calls.length;
        const call3CreatedAt = new Date().toISOString();
        const call3: AriStasisStartEvent & {
          asterisk_id?: string;
          timestamp?: string;
        } = {
          ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
          asterisk_id: "node-1",
          timestamp: call3CreatedAt,
        };
        call3.channel.creationtime = call3CreatedAt;
        await fireAri(call3);
        await vi.advanceTimersByTimeAsync(paired ? 24 : 0);
        await flushAsync();
        await flushAsync();
        const em2Time = lastCreatedEmTime || new Date().toISOString();
        await fireAri({
          ...externalMediaStasisStart(
            {
              id: "em-2",
              name: "WebSocket/conn-em-2/1",
              creationtime: em2Time,
            },
            "session-1",
          ),
          asterisk_id: "node-1",
          timestamp: em2Time,
        });
        const socket2 = mediaSockets[mediaSockets.length - 1]!;
        socket2.fire("message", {
          data: buildMediaStartText({
            connectionId: "conn-em-2",
            channel: "WebSocket/conn-em-2/1",
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        });
        await flushAsync();
        expect(
          gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
        ).toBe(true);

        if (mode === "paused_with_reentry") {
          removeGate.resolve();
          await flushAsync();
          await flushAsync();
          expect(rejected).not.toHaveBeenCalledWith({
            channelId: "chan-1",
            reason: "missing_dnis",
          });
        }

        expect(ari.calls.slice(callsBeforeCall3)).not.toContain(
          "hangup:chan-1",
        );
        expect(gateway.controller.activeCarrierCalls).toBe(1);
        expect(
          gateway.controller.isMediaConnectionCurrent("session-1", "conn-em-2"),
        ).toBe(true);
        const onDiscarded = vi.fn();
        expect(
          gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(0x55),
            undefined,
            onDiscarded,
          ),
        ).toBeUndefined();
        expect(onDiscarded).not.toHaveBeenCalled();
        gateway.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("still rejects and hangs up worker_draining re-entry after ChannelDestroyed when no newer leg arrives (Finding 3 guard)", async () => {
    const { ari, gateway, fireAri } = createPairedGatewayFixture({
      paired: false,
    });
    const rejected = vi.fn();
    gateway.controller.on("call.rejected", rejected);

    const call1CreatedAt = new Date(Date.now() - 1_000).toISOString();
    const call1: AriStasisStartEvent & {
      asterisk_id?: string;
      timestamp?: string;
    } = {
      ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
      asterisk_id: "node-1",
      timestamp: call1CreatedAt,
    };
    call1.channel.creationtime = call1CreatedAt;
    await fireAri(call1);
    await fireAri({
      type: "ChannelDestroyed",
      application: call1.application,
      channel: call1.channel,
      cause: 16,
      asterisk_id: "node-1",
      timestamp: new Date().toISOString(),
    });
    gateway.controller.beginDrain();

    const drainReentryCreatedAt = new Date(Date.now() + 10).toISOString();
    const drainReentry: AriStasisStartEvent & {
      asterisk_id?: string;
      timestamp?: string;
    } = {
      ...inboundStasisStart("chan-1", LINE_BINDING.dnis, ""),
      asterisk_id: "node-1",
      timestamp: drainReentryCreatedAt,
    };
    drainReentry.channel.creationtime = drainReentryCreatedAt;
    await fireAri(drainReentry);
    await flushAsync();

    expect(rejected).toHaveBeenCalledWith({
      channelId: "chan-1",
      reason: "worker_draining",
    });
    expect(ari.hungUp).toContain("chan-1");
    expect(gateway.controller.activeCarrierCalls).toBe(0);
    expect(ari.bridgeMembership.size).toBe(0);
    gateway.stop();
  });

  // Codex2 reopen on fd98ffd2d9, Findings #1 and #2: real-clock reused EM fixture
  function createReusedEmHttpFixture(options: {
    paired: boolean;
    recordingEligible?: boolean;
    withPairedRecordingMethods?: boolean;
    attachRecording?: () => Promise<{ close(): void }>;
    handoffAgentEndpointName?: string;
    handleRequest?: (method: string, url: URL) => Promise<Response> | undefined;
    sessionOf?: (carrierChannelId: string) => string;
    beforeAdmit?: (carrierChannelId: string) => Promise<void> | undefined;
    onDeleteEmAfterCall2Post?: (info: {
      deleteCount: number;
      em2Time: string;
    }) => void;
    onDeleteEmHook?: (deleteCount: number) => void;
    beforeAddChannel?: (bridgeId: string, channelId: string) => void;
    beforeRemoveChannel?: (
      bridgeId: string,
      channelId: string,
    ) => Promise<void> | void;
    handleGetChannel?: (
      channelId: string,
    ) => Response | undefined | Promise<Response | undefined>;
    handleDeleteChannel?: (
      channelId: string,
      deleteEmCount: number,
    ) => Response | Promise<Response> | undefined;
  }) {
    const requests: string[] = [];
    const bridgeMembers = new Map<string, Set<string>>();
    const mediaSockets: FakePbxWebSocket[] = [];
    const ariSockets: FakePbxWebSocket[] = [];
    const createGates: Array<
      ReturnType<typeof deferredWithReject<AriChannel>>
    > = [];
    const callBridgeIds = new Map<number, string>();
    const addEmCounts = new Map<string, number>();
    let createSeq = 0;
    let deleteEmCount = 0;
    let call2PostSent = false;
    let call2EmTime = "";
    let call1EmTime = "";
    let call2DestroyedFired = false;
    let armedCaptureId = "";
    let lastTimestampMs = Date.now() - 10_000;

    const nextIso = (stepMs = 1): string => {
      const nowMs = Date.now();
      lastTimestampMs = Math.max(lastTimestampMs + stepMs, nowMs);
      return new Date(lastTimestampMs).toISOString();
    };

    const jsonResponse = (status: number, body?: unknown) =>
      body === undefined
        ? new Response(null, { status })
        : new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          });

    const fireAri = async (event: unknown) => {
      ariSockets.at(-1)!.fire("message", { data: JSON.stringify(event) });
      await flushAsync();
      await flushAsync();
    };

    const pbxMedia = trackPbxMediaChannels();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push(`${method} ${url.pathname}`);
      const own = options.handleRequest?.(method, url);
      if (own) return own;
      if (method === "POST" && url.pathname === "/ari/bridges") {
        const bridgeId = url.searchParams.get("bridgeId") ?? "bridge-unknown";
        const type = url.searchParams.get("type");
        const callIndex = bridgeId.includes("session-2") ? 2 : 1;
        callBridgeIds.set(callIndex, bridgeId);
        bridgeMembers.set(bridgeId, new Set());
        return jsonResponse(
          200,
          type === "drts_paired"
            ? { id: bridgeId, technology: "softmix", bridge_type: "mixing" }
            : { id: bridgeId },
        );
      }
      if (
        method === "POST" &&
        /^\/ari\/bridges\/[^/]+\/addChannel$/.test(url.pathname)
      ) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        const channelId = url.searchParams.get("channel") ?? "";
        options.beforeAddChannel?.(bridgeId, channelId);
        bridgeMembers.get(bridgeId)?.add(channelId);
        if (channelId === "em-1") {
          addEmCounts.set(bridgeId, (addEmCounts.get(bridgeId) ?? 0) + 1);
        }
        return jsonResponse(204);
      }
      if (
        method === "POST" &&
        /^\/ari\/bridges\/[^/]+\/removeChannel$/.test(url.pathname)
      ) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        const channelId = url.searchParams.get("channel") ?? "";
        await options.beforeRemoveChannel?.(bridgeId, channelId);
        bridgeMembers.get(bridgeId)?.delete(channelId);
        return jsonResponse(204);
      }
      if (method === "GET" && /^\/ari\/channels\/[^/]+$/.test(url.pathname)) {
        const channelId = decodeURIComponent(url.pathname.split("/")[3]!);
        const handled = await options.handleGetChannel?.(channelId);
        if (handled) return handled;
        const caller = pbxMedia.callers.get(channelId);
        if (caller) return jsonResponse(200, caller);
        return jsonResponse(404, {
          message: `channel not found: ${channelId}`,
        });
      }
      if (method === "DELETE" && /^\/ari\/bridges\/[^/]+$/.test(url.pathname)) {
        const bridgeId = decodeURIComponent(url.pathname.split("/")[3]!);
        bridgeMembers.delete(bridgeId);
        return jsonResponse(204);
      }
      if (method === "POST" && url.pathname === "/ari/channels/externalMedia") {
        createSeq += 1;
        const gate = deferredWithReject<AriChannel>();
        createGates.push(gate);
        if (createSeq === 1) {
          call1EmTime = nextIso(1);
        } else if (createSeq === 2) {
          call2PostSent = true;
          call2EmTime = nextIso(1);
        }
        const channel = await gate.promise;
        return jsonResponse(200, channel);
      }
      if (
        method === "POST" &&
        /^\/ari\/channels\/[^/]+\/answer$/.test(url.pathname)
      ) {
        return jsonResponse(204);
      }
      if (
        method === "DELETE" &&
        /^\/ari\/channels\/[^/]+$/.test(url.pathname)
      ) {
        const channelId = decodeURIComponent(url.pathname.split("/")[3]!);
        if (channelId === "em-1") {
          deleteEmCount += 1;
          options.onDeleteEmHook?.(deleteEmCount);
        }
        const handled = await options.handleDeleteChannel?.(
          channelId,
          deleteEmCount,
        );
        if (handled) return handled;
        if (channelId === "em-1") {
          if (call2PostSent && !call2DestroyedFired) {
            options.onDeleteEmAfterCall2Post?.({
              deleteCount: deleteEmCount,
              em2Time: call2EmTime,
            });
            call2DestroyedFired = true;
            const destroyedAt = nextIso(1);
            await fireAri({
              type: "ChannelDestroyed",
              application: "drts-voice",
              channel: {
                id: "em-1",
                name: "WebSocket/conn-em-2/1",
                creationtime: call2EmTime,
              },
              cause: 16,
              asterisk_id: "node-1",
              timestamp: destroyedAt,
            });
          }
        }
        return jsonResponse(204);
      }
      return jsonResponse(404, {
        message: `unexpected ${method} ${url.pathname}`,
      });
    };

    const baseAri = new AriHttpClient({
      baseUrl: "http://pbx.local:8088",
      ariUsername: "ari-user",
      ariPassword: "ari-pass",
      fetchImpl: pbxMedia.fetch(fetchImpl, !options.handleGetChannel),
    });
    const ari = options.withPairedRecordingMethods
      ? Object.assign(baseAri, {
          verifyPairedRecordingBridge: async () => {},
          armPairedRecording: async (_channelId: string, captureId: string) => {
            armedCaptureId = captureId;
          },
          readPairedRecording: async () => {
            throw new Error("unexpected readPairedRecording");
          },
          readFinalPairedRecording: async (
            channelId: string,
            captureId: string,
            stasisEndAt: string,
          ) => {
            const endMs = Date.parse(stasisEndAt);
            const utcStart = new Date(endMs - 40).toISOString();
            const utcEnd = new Date(endMs).toISOString();
            return {
              carrierChannelId: channelId,
              captureId,
              stasisEndAt,
              startMs: 0,
              utcStart,
              utcEnd,
              endMs: 40,
              inbound: Buffer.alloc(320),
              outbound: Buffer.alloc(320),
            };
          },
        })
      : baseAri;

    const admission: PbxAdmissionPort = {
      async admitCall(input) {
        const isFirst = input.providerCallId === "chan-1";
        await options.beforeAdmit?.(input.providerCallId);
        return {
          sessionId:
            options.sessionOf?.(input.providerCallId) ??
            (isFirst ? "session-1" : "session-2"),
          carrierLegId: isFirst ? "carrier-leg-1" : "carrier-leg-2",
          recordingEligible: options.recordingEligible ?? options.paired,
          callAuthorityToken: isFirst ? "token-1" : "token-2",
          lineCapability: FIXTURE_LINE_CAPABILITY,
        };
      },
    };

    const gateway = new PbxGateway(
      {
        stasisAppName: "drts-voice",
        carrierEndpointName: "carrier-trunk",
        negotiatedFormat: "ulaw",
        pairedRecording: options.paired,
        handoffAgentEndpointName: options.handoffAgentEndpointName,
        ariHttpBaseUrl: "http://pbx.local:8088",
        ariWsBaseUrl: "ws://pbx.local:8088",
        ariUsername: "ari-user",
        ariPassword: "ari-pass",
      },
      ari,
      admission,
      fakePbxWebSocketFactory(mediaSockets),
      pbxMedia.sockets(fakePbxWebSocketFactory(ariSockets)),
      ...(options.attachRecording
        ? [options.attachRecording]
        : options.withPairedRecordingMethods
          ? [async () => ({ close: vi.fn() })]
          : []),
    );
    const native = attachSyntheticNativeBridge(gateway);
    const mediaAttachedEvents: Array<{
      channelId: string;
      sessionId?: string;
    }> = [];
    const rejectedEvents: Array<{ channelId: string; reason: string }> = [];
    const endedEvents: Array<{
      channelId: string;
      sessionId?: string;
      reason: string;
    }> = [];
    const recordingEndedEvents: Array<Record<string, unknown>> = [];
    const cleanupFailedEvents: Array<Record<string, unknown>> = [];
    const gatewayCleanupFailedEvents: Array<Record<string, unknown>> = [];
    gateway.controller.on("call.media_attached", (payload) => {
      mediaAttachedEvents.push(payload);
    });
    gateway.controller.on("call.rejected", (payload) => {
      rejectedEvents.push(payload);
    });
    gateway.controller.on("call.ended", (payload) => {
      endedEvents.push(payload);
    });
    gateway.controller.on("call.recording_call_ended", (payload) => {
      recordingEndedEvents.push(payload);
    });
    gateway.controller.on(
      "call.external_media_cleanup_failed",
      (payload: Record<string, unknown>) => {
        cleanupFailedEvents.push(payload);
      },
    );
    gateway.on(
      "call.external_media_cleanup_failed",
      (payload: Record<string, unknown>) => {
        gatewayCleanupFailedEvents.push(payload);
      },
    );
    gateway.start();
    ariSockets[0]!.fire("open", {});

    const waitForCreateCount = async (expected: number) => {
      const deadline = Date.now() + 250;
      while (createSeq < expected && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(createSeq).toBe(expected);
    };

    const makeInbound = (channelId: "chan-1" | "chan-2") => {
      const createdAt = nextIso(1);
      const event: AriStasisStartEvent & {
        asterisk_id: string;
        timestamp: string;
      } = {
        ...inboundStasisStart(channelId, LINE_BINDING.dnis, ""),
        asterisk_id: "node-1",
        timestamp: createdAt,
      };
      event.channel.creationtime = createdAt;
      return event;
    };

    const makeEmStart = (
      id: string,
      connId: string,
      sessionId: string,
      creationtime: string,
    ): AriStasisStartEvent & { asterisk_id: string; timestamp: string } => {
      const startAt = nextIso(1);
      return {
        ...externalMediaStasisStart(
          { id, name: `WebSocket/${connId}/1`, creationtime },
          sessionId,
        ),
        asterisk_id: "node-1",
        timestamp: startAt,
      };
    };

    const sendMediaStart = (socketIndex: number, connId: string) => {
      mediaSockets[socketIndex]!.fire("message", {
        data: buildMediaStartText({
          connectionId: connId,
          channel: `WebSocket/${connId}/1`,
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      });
    };

    const waitForMediaSocket = async (expectedCount: number) => {
      const deadline = Date.now() + 250;
      while (mediaSockets.length < expectedCount && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(mediaSockets.length).toBeGreaterThanOrEqual(expectedCount);
    };

    const waitForCondition = async (
      predicate: () => boolean,
      timeoutMs = 250,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(predicate()).toBe(true);
    };

    return {
      ari,
      ariSockets,
      pbxMedia: pbxMedia.live,
      gateway,
      native,
      requests,
      bridgeMembers,
      mediaSockets,
      createGates,
      callBridgeIds,
      addEmCounts,
      mediaAttachedEvents,
      rejectedEvents,
      endedEvents,
      recordingEndedEvents,
      cleanupFailedEvents,
      gatewayCleanupFailedEvents,
      jsonResponse,
      nextIso,
      fireAri,
      waitForCreateCount,
      waitForMediaSocket,
      waitForCondition,
      makeInbound,
      makeEmStart,
      sendMediaStart,
      getCreateSeq: () => createSeq,
      getDeleteEmCount: () => deleteEmCount,
      getCall1EmTime: () => call1EmTime,
      getCall2EmTime: () => call2EmTime,
      getArmedCaptureId: () => armedCaptureId,
      cleanup: () => {
        native.cleanup();
      },
    };
  }

  // Codex2 reopen on fd98ffd2d9, Finding #1: pre-HTTP parked EM cleanup dedup across A/B/C/D replay and C late HTTP
  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "A_http_reject",
          "B_carrier_end_then_reject",
          "C_carrier_end_http_pending_replay",
          "D_em_end_carrier_end_reject",
          "C_carrier_end_late_http_resolve",
        ] as const
      ).map((mode) => ({ paired, mode })),
    ),
  )(
    "deduplicates pre-HTTP parked em-1 cleanup across replay and late HTTP (paired=$paired, mode=$mode)",
    async ({ paired, mode }) => {
      const f = createReusedEmHttpFixture({ paired });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const call1EmStart = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          f.getCall1EmTime(),
        );
        await f.fireAri(call1EmStart);

        if (mode === "A_http_reject") {
          f.createGates[0]!.reject(new Error("HTTP response lost"));
          await f.waitForCondition(
            () => f.gateway.controller.activeCarrierCalls === 0,
          );
        } else if (mode === "B_carrier_end_then_reject") {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: inbound1.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          f.createGates[0]!.reject(new Error("HTTP response lost"));
          await f.waitForCondition(
            () => f.gateway.controller.activeCarrierCalls === 0,
          );
        } else if (
          mode === "C_carrier_end_http_pending_replay" ||
          mode === "C_carrier_end_late_http_resolve"
        ) {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: inbound1.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          await f.waitForCondition(
            () => f.gateway.controller.activeCarrierCalls === 0,
          );
        } else if (mode === "D_em_end_carrier_end_reject") {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: call1EmStart.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: inbound1.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          f.createGates[0]!.reject(new Error("HTTP response lost"));
          await f.waitForCondition(
            () => f.gateway.controller.activeCarrierCalls === 0,
          );
        }

        await f.waitForCondition(() => f.getDeleteEmCount() === 1);
        expect(f.callBridgeIds.get(1)).toBeDefined();
        expect(f.bridgeMembers.has(f.callBridgeIds.get(1)!)).toBe(false);
        expect(f.gateway.controller.activeCarrierCalls).toBe(0);

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);

        if (mode === "C_carrier_end_late_http_resolve") {
          f.createGates[0]!.resolve({
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: f.getCall1EmTime(),
            channelvars: {
              [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1",
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 10));
          await flushAsync();
        } else {
          await f.fireAri(call1EmStart);
        }

        expect(f.getDeleteEmCount()).toBe(1);

        const call2EmStart = f.makeEmStart(
          "em-1",
          "conn-em-2",
          "session-2",
          f.getCall2EmTime(),
        );
        await f.fireAri(call2EmStart);
        f.createGates[1]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-2/1",
          creationtime: f.getCall2EmTime(),
          channelvars: {
            [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2",
          },
        });
        await f.waitForMediaSocket(1);
        f.sendMediaStart(0, "conn-em-2");
        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-2")
              .length === 1,
        );
        await flushAsync();

        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-2",
            "conn-em-2",
          ),
        ).toBe(true);
        await f.waitForCondition(
          () => f.native.bridge.get("session-2") !== undefined,
        );
        expect(f.callBridgeIds.get(2)).toBeDefined();
        expect(f.bridgeMembers.get(f.callBridgeIds.get(2)!)).toEqual(
          new Set(["chan-2", "em-1"]),
        );
        f.mediaSockets[0]!.fire("message", {
          data: Buffer.from([0x55, 0x55, 0x55, 0x55]),
        });
        await flushAsync();
        expect(f.native.transports.length).toBeGreaterThanOrEqual(1);

        await f.fireAri({
          type: "StasisEnd",
          application: inbound2.application,
          channel: inbound2.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await f.waitForCondition(
          () => f.gateway.controller.activeCarrierCalls === 0,
        );
        expect(f.bridgeMembers.size).toBe(0);
        if (mode === "C_carrier_end_http_pending_replay") {
          f.createGates[0]!.reject(new Error("cleanup pending HTTP"));
          await flushAsync();
        }
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on fd98ffd2d9, Finding #1 controls
  it("reclaims genuine uncleaned late HTTP orphan when no early Start arrived, and ignores later replay (Finding #1 control)", async () => {
    const f = createReusedEmHttpFixture({ paired: true });
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      await f.fireAri({
        type: "StasisEnd",
        application: inbound1.application,
        channel: inbound1.channel,
        asterisk_id: "node-1",
        timestamp: f.nextIso(1),
      });
      await f.waitForCondition(
        () => f.gateway.controller.activeCarrierCalls === 0,
      );
      expect(f.getDeleteEmCount()).toBe(0);

      const t1 = f.getCall1EmTime();
      f.createGates[0]!.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: t1,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await f.waitForCondition(() => f.getDeleteEmCount() === 1);

      await f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", t1));
      await flushAsync();
      expect(f.getDeleteEmCount()).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it("reclaims real late HTTP orphan even if a spoofed early Start arrived with a different name/creationtime (Finding #1 control)", async () => {
    const f = createReusedEmHttpFixture({ paired: false });
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      const spoofedTime = f.nextIso(1);
      await f.fireAri(
        f.makeEmStart("em-1", "conn-spoofed", "session-1", spoofedTime),
      );
      await f.fireAri({
        type: "StasisEnd",
        application: inbound1.application,
        channel: inbound1.channel,
        asterisk_id: "node-1",
        timestamp: f.nextIso(1),
      });
      await f.waitForCondition(() => f.getDeleteEmCount() === 1);

      f.createGates[0]!.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: f.getCall1EmTime(),
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await f.waitForCondition(() => f.getDeleteEmCount() === 2);
      expect(f.mediaAttachedEvents.length).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it("still rejects unpaired foreign EM and same-identity wrong-session EM (Finding #1 control)", async () => {
    const f = createReusedEmHttpFixture({ paired: false });
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      const t1 = f.getCall1EmTime();
      f.createGates[0]!.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: t1,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await f.waitForMediaSocket(1);

      await f.fireAri(
        f.makeEmStart("em-foreign", "conn-foreign", "session-unknown", t1),
      );
      expect(f.rejectedEvents).toContainEqual({
        channelId: "em-foreign",
        reason: "unpaired_external_media",
      });
      expect(f.requests).toContain("DELETE /ari/channels/em-foreign");

      await f.fireAri(
        f.makeEmStart("em-1", "conn-em-1", "session-OTHER-TENANT", t1),
      );
      expect(f.rejectedEvents).toContainEqual({
        channelId: "em-1",
        reason: "stale_external_media_correlation",
      });
      expect(f.getDeleteEmCount()).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it("bounds the ExternalMedia release records at 1024 without holding hasPendingDrainWork (Finding #1 control)", async () => {
    const f = createReusedEmHttpFixture({ paired: false });
    try {
      const { controller } = f.gateway;
      const { externalMediaReleases } = controller as unknown as {
        externalMediaReleases: Map<string, unknown>;
      };
      const timestamp = new Date().toISOString();
      for (let i = 0; i < 1_050; i += 1) {
        await f.fireAri({
          type: "ChannelDestroyed",
          application: "drts-voice",
          channel: {
            id: `em-${i}`,
            name: `WebSocket/conn-${i}/1`,
            creationtime: timestamp,
          },
          cause: 16,
          asterisk_id: "node-1",
          timestamp,
        });
      }
      expect(externalMediaReleases.size).toBe(1_024);
      expect(controller.hasPendingDrainWork).toBe(false);
    } finally {
      f.cleanup();
    }
  });

  // Codex2 reopen on fd98ffd2d9, Finding #2A: established Call 1 em-1 destroyed, Call 2 early em-1 Start
  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "old_em_end_after_new_http",
          "old_em_end_before_new_http",
          "old_carrier_end_before_new_http",
        ] as const
      ).map((timing) => ({ paired, timing })),
    ),
  )(
    "attaches reused em-1 for Call 2 when Call 1 em-1 was destroyed while Call 1 carrier remained (paired=$paired, timing=$timing)",
    async ({ paired, timing }) => {
      const f = createReusedEmHttpFixture({ paired });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const call1EmTime = f.getCall1EmTime();
        const call1EmStart = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          call1EmTime,
        );
        f.createGates[0]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: call1EmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await f.waitForMediaSocket(1);
        await f.fireAri(call1EmStart);
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-1")
              .length === 1,
        );

        await new Promise((resolve) => setTimeout(resolve, 3));
        await f.fireAri({
          type: "ChannelDestroyed",
          application: inbound1.application,
          channel: call1EmStart.channel,
          cause: 16,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        expect(f.gateway.controller.activeCarrierCalls).toBe(1);

        await new Promise((resolve) => setTimeout(resolve, 3));
        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const call2EmTime = f.getCall2EmTime();
        const call2EmStart = f.makeEmStart(
          "em-1",
          "conn-em-2",
          "session-2",
          call2EmTime,
        );
        await f.fireAri(call2EmStart);

        const resolveCall2 = async () => {
          f.createGates[1]!.resolve({
            id: "em-1",
            name: "WebSocket/conn-em-2/1",
            creationtime: call2EmTime,
            channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
          });
          await f.waitForMediaSocket(2);
          f.sendMediaStart(1, "conn-em-2");
        };

        if (timing === "old_em_end_after_new_http") {
          await resolveCall2();
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: call1EmStart.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
        } else if (timing === "old_em_end_before_new_http") {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: call1EmStart.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          await resolveCall2();
        } else {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: inbound1.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          await new Promise((resolve) => setTimeout(resolve, 22));
          await resolveCall2();
        }

        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-2")
              .length === 1,
        );
        await new Promise((resolve) => setTimeout(resolve, 35));
        await flushAsync();

        expect(
          f.mediaAttachedEvents.filter((e) => e.channelId === "chan-2").length,
        ).toBe(1);
        expect(f.callBridgeIds.get(2)).toBeDefined();
        const bridge2Id = f.callBridgeIds.get(2)!;
        expect(f.bridgeMembers.get(bridge2Id)).toEqual(
          new Set(["chan-2", "em-1"]),
        );
        expect(f.addEmCounts.get(bridge2Id)).toBe(1);
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-2",
            "conn-em-2",
          ),
        ).toBe(true);
        await f.waitForCondition(
          () => f.native.bridge.get("session-2") !== undefined,
        );
        f.mediaSockets[1]!.fire("message", {
          data: Buffer.from([0x55, 0x55, 0x55, 0x55]),
        });
        await flushAsync();
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on fd98ffd2d9, Finding #2B: old carrier StasisEnd must not DELETE Call 2 reused em-1
  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "em_end_only",
          "em_destroyed_only",
          "em_end_then_destroyed",
          "em_destroyed_with_new_start_early",
        ] as const
      ).map((emTerm) => ({ paired, emTerm })),
    ),
  )(
    "does not DELETE Call 2 reused em-1 when Call 1 carrier ends after Call 1 em-1 terminated (paired=$paired, emTerm=$emTerm)",
    async ({ paired, emTerm }) => {
      const f = createReusedEmHttpFixture({ paired });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const call1EmTime = f.getCall1EmTime();
        const call1EmStart = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          call1EmTime,
        );
        f.createGates[0]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: call1EmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await f.waitForMediaSocket(1);
        await f.fireAri(call1EmStart);
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-1")
              .length === 1,
        );

        if (emTerm === "em_end_only" || emTerm === "em_end_then_destroyed") {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: call1EmStart.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
        }
        if (
          emTerm === "em_destroyed_only" ||
          emTerm === "em_end_then_destroyed" ||
          emTerm === "em_destroyed_with_new_start_early"
        ) {
          await f.fireAri({
            type: "ChannelDestroyed",
            application: inbound1.application,
            channel: call1EmStart.channel,
            cause: 16,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
        }

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const call2EmTime = f.getCall2EmTime();
        const call2EmStart = f.makeEmStart(
          "em-1",
          "conn-em-2",
          "session-2",
          call2EmTime,
        );
        // PBX already gave the id to Call 2's channel.
        f.pbxMedia.set("em-1", call2EmStart.channel);
        if (emTerm === "em_destroyed_with_new_start_early") {
          await f.fireAri(call2EmStart);
        }

        await f.fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await f.waitForCondition(
          () =>
            f.callBridgeIds.get(1) !== undefined &&
            !f.bridgeMembers.has(f.callBridgeIds.get(1)!),
        );
        expect(f.getDeleteEmCount()).toBe(0);

        if (emTerm !== "em_destroyed_with_new_start_early") {
          await f.fireAri(call2EmStart);
        }
        f.createGates[1]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-2/1",
          creationtime: call2EmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
        });
        await f.waitForMediaSocket(2);
        f.sendMediaStart(1, "conn-em-2");
        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-2")
              .length === 1,
        );

        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-2",
            "conn-em-2",
          ),
        ).toBe(true);
        await f.waitForCondition(
          () => f.native.bridge.get("session-2") !== undefined,
        );
        expect(f.callBridgeIds.get(2)).toBeDefined();
        expect(f.bridgeMembers.get(f.callBridgeIds.get(2)!)).toEqual(
          new Set(["chan-2", "em-1"]),
        );
        f.mediaSockets[1]!.fire("message", {
          data: Buffer.from([0x55, 0x55, 0x55, 0x55]),
        });
        await flushAsync();
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on fd98ffd2d9, Finding #2C: Call 2 failure immediately DELETEs its em-1 even while Call 1 carrier is retained
  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        ["em_end_only", "em_destroyed_only", "em_end_then_destroyed"] as const
      ).flatMap((emTerm) =>
        (
          [
            "http_reject",
            "carrier_cancel_then_reject",
            "http_missing_connection_id",
          ] as const
        ).map((failMode) => ({ paired, emTerm, failMode })),
      ),
    ),
  )(
    "immediately DELETEs Call 2 em-1 on setup failure while Call 1 carrier remains retained (paired=$paired, emTerm=$emTerm, failMode=$failMode)",
    async ({ paired, emTerm, failMode }) => {
      const f = createReusedEmHttpFixture({ paired });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const call1EmTime = f.getCall1EmTime();
        const call1EmStart = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          call1EmTime,
        );
        f.createGates[0]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: call1EmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await f.waitForMediaSocket(1);
        await f.fireAri(call1EmStart);
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-1")
              .length === 1,
        );

        if (emTerm === "em_end_only" || emTerm === "em_end_then_destroyed") {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: call1EmStart.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
        }
        if (
          emTerm === "em_destroyed_only" ||
          emTerm === "em_end_then_destroyed"
        ) {
          await f.fireAri({
            type: "ChannelDestroyed",
            application: inbound1.application,
            channel: call1EmStart.channel,
            cause: 16,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
        }

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const call2EmTime = f.getCall2EmTime();
        const call2EmStart = f.makeEmStart(
          "em-1",
          "conn-em-2",
          "session-2",
          call2EmTime,
        );
        await f.fireAri(call2EmStart);

        if (failMode === "http_reject") {
          f.createGates[1]!.reject(new Error("Call 2 HTTP failed"));
        } else if (failMode === "carrier_cancel_then_reject") {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound2.application,
            channel: inbound2.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          f.createGates[1]!.reject(
            new Error("Call 2 HTTP failed after cancel"),
          );
        } else {
          f.createGates[1]!.resolve({
            id: "em-1",
            name: "WebSocket/conn-em-2/1",
            creationtime: call2EmTime,
            channelvars: {},
          });
        }

        await f.waitForCondition(
          () =>
            f.gateway.controller.activeCarrierCalls === 1 &&
            !f.bridgeMembers.has(f.callBridgeIds.get(2)!),
          2_000,
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        await flushAsync();

        expect(f.callBridgeIds.get(2)).toBeDefined();
        expect(f.bridgeMembers.has(f.callBridgeIds.get(2)!)).toBe(false);
        expect(f.gateway.controller.activeCarrierCalls).toBe(1);
        expect(f.getDeleteEmCount()).toBe(1);

        await f.fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await f.waitForCondition(
          () => f.gateway.controller.activeCarrierCalls === 0,
        );
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.getDeleteEmCount()).toBe(1);
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on fd98ffd2d9, Finding #2D control: recording cutoff and consent preserved across reused em-1
  it.each(["ChannelDestroyed", "StasisEnd"] as const)(
    "preserves Call 1 paired recording cutoff and consent gating when em-1 terminates (%s) and Call 2 reuses em-1 (Finding #2D control)",
    async (emTermType) => {
      const f = createReusedEmHttpFixture({
        paired: true,
        recordingEligible: true,
        withPairedRecordingMethods: true,
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const call1EmTime = f.getCall1EmTime();
        const call1EmStart = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          call1EmTime,
        );
        f.createGates[0]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: call1EmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await f.waitForMediaSocket(1);
        await f.fireAri(call1EmStart);
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-1")
              .length === 1,
        );

        await f.gateway.controller.activateAuthorizedRecording(
          "session-1",
          "token-1",
          () =>
            f.gateway.controller.isMediaConnectionCurrent(
              "session-1",
              "conn-em-1",
            ),
        );
        expect(f.getArmedCaptureId()).toBeTruthy();

        const dtmf = vi.fn();
        f.gateway.controller.on("call.carrier_dtmf", dtmf);

        await f.fireAri({
          type: emTermType,
          application: inbound1.application,
          channel: call1EmStart.channel,
          ...(emTermType === "ChannelDestroyed" ? { cause: 16 } : {}),
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        expect(f.gateway.controller.recordingNoticeContext("session-1")).toBe(
          undefined,
        );
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          ),
        ).toBe(false);
        await f.fireAri({
          type: "ChannelDtmfReceived",
          application: inbound1.application,
          channel: inbound1.channel,
          digit: "1",
          duration_ms: 100,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        expect(dtmf).not.toHaveBeenCalled();

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const call2EmTime = f.getCall2EmTime();
        const call2EmStart = f.makeEmStart(
          "em-1",
          "conn-em-2",
          "session-2",
          call2EmTime,
        );
        await f.fireAri(call2EmStart);
        f.createGates[1]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-2/1",
          creationtime: call2EmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
        });
        await f.waitForMediaSocket(2);
        f.sendMediaStart(1, "conn-em-2");
        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-2")
              .length === 1,
        );

        await f.fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await f.waitForCondition(
          () =>
            f.endedEvents.filter(
              (e) => e.channelId === "chan-1" && e.sessionId === "session-1",
            ).length === 1 && f.recordingEndedEvents.length === 1,
        );
        expect(f.recordingEndedEvents[0]).toMatchObject({
          sessionId: "session-1",
        });
        expect(f.gateway.controller.activeCarrierCalls).toBe(1);
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-2",
            "conn-em-2",
          ),
        ).toBe(true);
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on 9ca135e977, Finding #1: post-cancel/post-reject unpaired EM Start cleanup idempotency
  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "carrier_end_then_em_start_replay",
          "carrier_end_then_em_start_late_http",
          "carrier_end_then_em_start_with_em_end_destroyed_replay",
          "carrier_end_then_em_start_with_em_end_destroyed_late_http",
          "http_reject_then_em_start_replay",
        ] as const
      ).map((mode) => ({ paired, mode })),
    ),
  )(
    "deduplicates post-cancel unpaired em-1 cleanup across replay and late HTTP (paired=$paired, mode=$mode)",
    async ({ paired, mode }) => {
      const f = createReusedEmHttpFixture({ paired });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const call1EmTime = f.getCall1EmTime();
        const call1EmStart = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          call1EmTime,
        );

        if (mode === "http_reject_then_em_start_replay") {
          f.createGates[0]!.reject(new Error("Call 1 HTTP rejected"));
        } else {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: inbound1.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
        }
        await f.waitForCondition(
          () =>
            f.gateway.controller.activeCarrierCalls === 0 &&
            f.callBridgeIds.get(1) !== undefined &&
            !f.bridgeMembers.has(f.callBridgeIds.get(1)!),
        );
        expect(f.getDeleteEmCount()).toBe(0);

        await f.fireAri(call1EmStart);
        await f.waitForCondition(() => f.getDeleteEmCount() === 1);

        if (
          mode === "carrier_end_then_em_start_with_em_end_destroyed_replay" ||
          mode === "carrier_end_then_em_start_with_em_end_destroyed_late_http"
        ) {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: call1EmStart.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          await f.fireAri({
            type: "ChannelDestroyed",
            application: inbound1.application,
            channel: call1EmStart.channel,
            cause: 16,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
        }

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);

        if (
          mode === "carrier_end_then_em_start_late_http" ||
          mode === "carrier_end_then_em_start_with_em_end_destroyed_late_http"
        ) {
          f.createGates[0]!.resolve({
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: call1EmTime,
            channelvars: {
              [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1",
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 10));
          await flushAsync();
        } else {
          await f.fireAri(call1EmStart);
        }

        expect(f.getDeleteEmCount()).toBe(1);

        const call2EmTime = f.getCall2EmTime();
        const call2EmStart = f.makeEmStart(
          "em-1",
          "conn-em-2",
          "session-2",
          call2EmTime,
        );
        await f.fireAri(call2EmStart);
        f.createGates[1]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-2/1",
          creationtime: call2EmTime,
          channelvars: {
            [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2",
          },
        });
        await f.waitForMediaSocket(1);
        f.sendMediaStart(0, "conn-em-2");
        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-2")
              .length === 1,
        );
        await flushAsync();

        expect(f.getDeleteEmCount()).toBe(1);
        const bridge2Id = f.callBridgeIds.get(2)!;
        expect(bridge2Id).toBeDefined();
        expect(f.addEmCounts.get(bridge2Id)).toBe(1);
        expect(f.bridgeMembers.get(bridge2Id)).toEqual(
          new Set(["chan-2", "em-1"]),
        );
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-2",
            "conn-em-2",
          ),
        ).toBe(true);
        await f.waitForCondition(
          () => f.native.bridge.get("session-2") !== undefined,
        );
        f.mediaSockets[0]!.fire("message", {
          data: Buffer.from([0x55, 0x55, 0x55, 0x55]),
        });
        await flushAsync();
        expect(f.native.transports.length).toBeGreaterThanOrEqual(1);

        await f.fireAri({
          type: "StasisEnd",
          application: inbound2.application,
          channel: inbound2.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await f.waitForCondition(
          () => f.gateway.controller.activeCarrierCalls === 0,
        );
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it("still reclaims genuine orphan, rejects wrong session, rejects impersonation by different identity, and never attaches pre-HTTP Start (Finding #1 controls)", async () => {
    const f = createReusedEmHttpFixture({ paired: true });
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      const call1EmTime = f.getCall1EmTime();
      await f.fireAri({
        type: "StasisEnd",
        application: inbound1.application,
        channel: inbound1.channel,
        asterisk_id: "node-1",
        timestamp: f.nextIso(1),
      });
      await f.waitForCondition(
        () => f.gateway.controller.activeCarrierCalls === 0,
      );

      // Genuine first-time orphan reclaimed once.
      const firstOrphan = f.makeEmStart(
        "em-1",
        "conn-em-1",
        "session-1",
        call1EmTime,
      );
      await f.fireAri(firstOrphan);
      await f.waitForCondition(() => f.getDeleteEmCount() === 1);
      expect(f.rejectedEvents).toContainEqual({
        channelId: "em-1",
        reason: "unpaired_external_media",
      });

      // Different identity reusing id em-1 cannot impersonate the cleaned orphan.
      const impersonator = f.makeEmStart(
        "em-1",
        "conn-impersonator",
        "session-1",
        f.nextIso(1),
      );
      await f.fireAri(impersonator);
      await f.waitForCondition(() => f.getDeleteEmCount() === 2);

      // Foreign channel id is rejected and hung up once.
      await f.fireAri(
        f.makeEmStart(
          "em-foreign",
          "conn-foreign",
          "session-unknown",
          f.nextIso(1),
        ),
      );
      expect(f.requests).toContain("DELETE /ari/channels/em-foreign");

      // Call 2: unconfirmed pre-HTTP Start never attaches; wrong session rejected.
      const inbound2 = f.makeInbound("chan-2");
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      const call2EmTime = f.getCall2EmTime();
      await f.fireAri(
        f.makeEmStart("em-2", "conn-em-2", "session-2", call2EmTime),
      );
      expect(f.mediaAttachedEvents).toHaveLength(0);
      expect(f.addEmCounts.size).toBe(0);

      f.createGates[1]!.resolve({
        id: "em-2",
        name: "WebSocket/conn-em-2/1",
        creationtime: call2EmTime,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
      });
      await f.waitForMediaSocket(1);
      await f.fireAri(
        f.makeEmStart("em-2", "conn-em-2", "session-WRONG", call2EmTime),
      );
      expect(f.rejectedEvents).toContainEqual({
        channelId: "em-2",
        reason: "stale_external_media_correlation",
      });
    } finally {
      f.cleanup();
    }
  });

  // Codex2 reopen on 9ca135e977, Finding #2: old EM confirmed ChannelDestroyed during removeChannel(chan-1) await or before carrier End
  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        ["A_established", "B_http_pending", "C_bridged_no_media_start"] as const
      ).flatMap((stage) =>
        (
          [
            "destroyed_during_remove_chan1",
            "em_end_then_destroyed_during_remove_chan1",
            "destroyed_before_carrier_end",
          ] as const
        ).map((order) => ({ paired, stage, order })),
      ),
    ),
  )(
    "does not DELETE Call 2 reused em-1 when old em-1 is confirmed ChannelDestroyed (paired=$paired, stage=$stage, order=$order)",
    async ({ paired, stage, order }) => {
      const removeEntered = deferredWithReject<void>();
      const removeGate = deferredWithReject<void>();
      let pausedOnce = false;
      const f = createReusedEmHttpFixture({
        paired,
        beforeRemoveChannel: async (_bridgeId, channelId) => {
          if (!pausedOnce && channelId === "chan-1") {
            pausedOnce = true;
            removeEntered.resolve();
            await removeGate.promise;
          }
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const call1EmTime = f.getCall1EmTime();
        const call1EmStart = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          call1EmTime,
        );
        await f.fireAri(call1EmStart);

        if (stage === "A_established" || stage === "C_bridged_no_media_start") {
          f.createGates[0]!.resolve({
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: call1EmTime,
            channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
          });
          await f.waitForMediaSocket(1);
          if (stage === "A_established") {
            f.sendMediaStart(0, "conn-em-1");
          }
          await f.waitForCondition(
            () =>
              f.mediaAttachedEvents.filter((e) => e.channelId === "chan-1")
                .length === 1,
          );
        }

        const fireOldEmDestroyed = async (withEmEnd: boolean) => {
          if (withEmEnd) {
            await f.fireAri({
              type: "StasisEnd",
              application: inbound1.application,
              channel: call1EmStart.channel,
              asterisk_id: "node-1",
              timestamp: f.nextIso(1),
            });
          }
          await f.fireAri({
            type: "ChannelDestroyed",
            application: inbound1.application,
            channel: call1EmStart.channel,
            cause: 16,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
        };

        if (order === "destroyed_before_carrier_end") {
          await fireOldEmDestroyed(false);
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: inbound1.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          await removeEntered.promise;
        } else {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: inbound1.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          await removeEntered.promise;
          await fireOldEmDestroyed(
            order === "em_end_then_destroyed_during_remove_chan1",
          );
        }

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);

        removeGate.resolve();
        if (stage === "B_http_pending") {
          f.createGates[0]!.reject(new Error("Call 1 HTTP aborted"));
        }
        await f.waitForCondition(
          () =>
            f.callBridgeIds.get(1) !== undefined &&
            !f.bridgeMembers.has(f.callBridgeIds.get(1)!),
        );
        await flushAsync();
        expect(f.getDeleteEmCount()).toBe(0);

        const call2EmTime = f.getCall2EmTime();
        const call2EmStart = f.makeEmStart(
          "em-1",
          "conn-em-2",
          "session-2",
          call2EmTime,
        );
        await f.fireAri(call2EmStart);
        f.createGates[1]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-2/1",
          creationtime: call2EmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
        });
        const expectedSockets = stage === "B_http_pending" ? 1 : 2;
        await f.waitForMediaSocket(expectedSockets);
        f.sendMediaStart(expectedSockets - 1, "conn-em-2");
        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-2")
              .length === 1,
        );
        await flushAsync();

        expect(f.getDeleteEmCount()).toBe(0);
        const bridge2Id = f.callBridgeIds.get(2)!;
        expect(bridge2Id).toBeDefined();
        expect(f.addEmCounts.get(bridge2Id)).toBe(1);
        expect(f.bridgeMembers.get(bridge2Id)).toEqual(
          new Set(["chan-2", "em-1"]),
        );
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-2",
            "conn-em-2",
          ),
        ).toBe(true);
        await f.waitForCondition(
          () => f.native.bridge.get("session-2") !== undefined,
        );
        f.mediaSockets[expectedSockets - 1]!.fire("message", {
          data: Buffer.from([0x55, 0x55, 0x55, 0x55]),
        });
        await flushAsync();
        expect(f.native.transports.length).toBeGreaterThanOrEqual(1);

        await f.fireAri({
          type: "StasisEnd",
          application: inbound2.application,
          channel: inbound2.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await f.waitForCondition(
          () => f.gateway.controller.activeCarrierCalls === 0,
        );
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        removeGate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(["none", "wrong_name", "wrong_creationtime", "wrong_node"] as const)(
    "still DELETEs uncleaned em-1 when no matching ChannelDestroyed arrives during removeChannel pause (%s, Finding #2 control)",
    async (destroyVariant) => {
      const removeEntered = deferredWithReject<void>();
      const removeGate = deferredWithReject<void>();
      let pausedOnce = false;
      const f = createReusedEmHttpFixture({
        paired: true,
        beforeRemoveChannel: async (_bridgeId, channelId) => {
          if (!pausedOnce && channelId === "chan-1") {
            pausedOnce = true;
            removeEntered.resolve();
            await removeGate.promise;
          }
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const call1EmTime = f.getCall1EmTime();
        const call1EmStart = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          call1EmTime,
        );
        await f.fireAri(call1EmStart);
        f.createGates[0]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: call1EmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await f.waitForMediaSocket(1);
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(
          () =>
            f.mediaAttachedEvents.filter((e) => e.channelId === "chan-1")
              .length === 1,
        );

        await f.fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await removeEntered.promise;

        if (destroyVariant !== "none") {
          await f.fireAri({
            type: "ChannelDestroyed",
            application: inbound1.application,
            channel: {
              id: "em-1",
              name:
                destroyVariant === "wrong_name"
                  ? "WebSocket/conn-SPOOF/1"
                  : call1EmStart.channel.name,
              creationtime:
                destroyVariant === "wrong_creationtime"
                  ? f.nextIso(1)
                  : call1EmTime,
            },
            cause: 16,
            asterisk_id:
              destroyVariant === "wrong_node" ? "node-other" : "node-1",
            timestamp: f.nextIso(1),
          });
        }

        removeGate.resolve();
        await f.waitForCondition(() => f.getDeleteEmCount() === 1);
        expect(f.gateway.controller.activeCarrierCalls).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        removeGate.resolve();
        f.cleanup();
      }
    },
  );

  it("does not hang up Call 2's em-1 when its HTTP response beats Call 1's own ChannelDestroyed (Finding #2)", async () => {
    const removeEntered = deferredWithReject<void>();
    const removeGate = deferredWithReject<void>();
    const f = createReusedEmHttpFixture({
      paired: false,
      beforeRemoveChannel: async (_bridgeId, channelId) => {
        if (channelId !== "chan-1") return;
        removeEntered.resolve();
        await removeGate.promise;
      },
    });
    const connect = async (call: 1 | 2, creationtime: string) => {
      f.createGates[call - 1]!.resolve({
        id: "em-1",
        name: `WebSocket/conn-em-${call}/1`,
        creationtime,
        channelvars: {
          [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: `conn-em-${call}`,
        },
      });
      await f.waitForMediaSocket(call);
      f.sendMediaStart(call - 1, `conn-em-${call}`);
    };
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      const em1 = f.makeEmStart(
        "em-1",
        "conn-em-1",
        "session-1",
        f.getCall1EmTime(),
      );
      await connect(1, f.getCall1EmTime());
      await f.fireAri(em1);
      await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);

      const inbound2 = f.makeInbound("chan-2");
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      const end1 = {
        application: inbound1.application,
        asterisk_id: "node-1",
      };
      await f.fireAri({
        ...end1,
        type: "StasisEnd",
        channel: inbound1.channel,
        timestamp: f.nextIso(1),
      });
      await removeEntered.promise;
      await connect(2, f.getCall2EmTime());
      removeGate.resolve();
      await f.waitForCondition(() =>
        f.endedEvents.some((e) => e.channelId === "chan-1"),
      );
      expect(f.getDeleteEmCount()).toBe(0);

      await f.fireAri({
        ...end1,
        type: "ChannelDestroyed",
        channel: em1.channel,
        cause: 16,
        timestamp: f.nextIso(1),
      });
      await f.fireAri(
        f.makeEmStart("em-1", "conn-em-2", "session-2", f.getCall2EmTime()),
      );
      await f.waitForCondition(() =>
        f.gateway.controller.isMediaConnectionCurrent("session-2", "conn-em-2"),
      );
      expect(f.getDeleteEmCount()).toBe(0);
    } finally {
      removeGate.resolve();
      f.cleanup();
    }
  });

  it("hangs up Call 2's em-1 although Call 1 still waits with a destroyed em-1 candidate", async () => {
    const f = createReusedEmHttpFixture({ paired: false });
    try {
      await f.fireAri(f.makeInbound("chan-1"));
      await f.waitForCreateCount(1);
      const em1 = f.makeEmStart(
        "em-1",
        "conn-em-1",
        "session-1",
        f.getCall1EmTime(),
      );
      await f.fireAri(em1);
      await f.fireAri({
        type: "ChannelDestroyed",
        application: em1.application,
        channel: em1.channel,
        cause: 16,
        asterisk_id: "node-1",
        timestamp: f.nextIso(1),
      });

      const inbound2 = f.makeInbound("chan-2");
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      f.createGates[1]!.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-2/1",
        creationtime: f.getCall2EmTime(),
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
      });
      await f.waitForMediaSocket(1);
      await f.fireAri({
        type: "StasisEnd",
        application: inbound2.application,
        channel: inbound2.channel,
        asterisk_id: "node-1",
        timestamp: f.nextIso(1),
      });
      await f.waitForCondition(() =>
        f.endedEvents.some((e) => e.channelId === "chan-2"),
      );
      expect(f.getDeleteEmCount()).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it("keeps Call 2's em-1 when Call 1's late response names an em-1 that was already destroyed", async () => {
    const f = createReusedEmHttpFixture({ paired: false });
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      const em1 = {
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: f.getCall1EmTime(),
      };
      await f.fireAri(f.makeInbound("chan-2"));
      await f.waitForCreateCount(2);
      f.createGates[1]!.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-2/1",
        creationtime: f.getCall2EmTime(),
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
      });
      await f.waitForMediaSocket(1);
      await f.fireAri({
        type: "ChannelDestroyed",
        application: inbound1.application,
        channel: em1,
        cause: 16,
        asterisk_id: "node-1",
        timestamp: f.nextIso(1),
      });
      f.createGates[0]!.resolve({
        ...em1,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await f.waitForCondition(() =>
        f.rejectedEvents.some(
          (e) => e.channelId === "chan-1" && e.reason === "media_setup_failed",
        ),
      );
      f.sendMediaStart(0, "conn-em-2");
      await f.fireAri(
        f.makeEmStart("em-1", "conn-em-2", "session-2", f.getCall2EmTime()),
      );
      await f.waitForCondition(() =>
        f.gateway.controller.isMediaConnectionCurrent("session-2", "conn-em-2"),
      );
      expect(f.getDeleteEmCount()).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it("preserves Call 1 paired recording cutoff and consent gating when old em-1 is destroyed during removeChannel pause (Finding #2 control)", async () => {
    const removeEntered = deferredWithReject<void>();
    const removeGate = deferredWithReject<void>();
    let pausedOnce = false;
    const f = createReusedEmHttpFixture({
      paired: true,
      recordingEligible: true,
      withPairedRecordingMethods: true,
      beforeRemoveChannel: async (_bridgeId, channelId) => {
        if (!pausedOnce && channelId === "chan-1") {
          pausedOnce = true;
          removeEntered.resolve();
          await removeGate.promise;
        }
      },
    });
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      const call1EmTime = f.getCall1EmTime();
      const call1EmStart = f.makeEmStart(
        "em-1",
        "conn-em-1",
        "session-1",
        call1EmTime,
      );
      f.createGates[0]!.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-1/1",
        creationtime: call1EmTime,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
      });
      await f.waitForMediaSocket(1);
      await f.fireAri(call1EmStart);
      f.sendMediaStart(0, "conn-em-1");
      await f.waitForCondition(
        () =>
          f.mediaAttachedEvents.filter((e) => e.channelId === "chan-1")
            .length === 1,
      );
      await f.gateway.controller.activateAuthorizedRecording(
        "session-1",
        "token-1",
        () =>
          f.gateway.controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          ),
      );
      expect(f.getArmedCaptureId()).toBeTruthy();

      await f.fireAri({
        type: "StasisEnd",
        application: inbound1.application,
        channel: inbound1.channel,
        asterisk_id: "node-1",
        timestamp: f.nextIso(1),
      });
      await removeEntered.promise;
      await f.fireAri({
        type: "ChannelDestroyed",
        application: inbound1.application,
        channel: call1EmStart.channel,
        cause: 16,
        asterisk_id: "node-1",
        timestamp: f.nextIso(1),
      });

      const inbound2 = f.makeInbound("chan-2");
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      removeGate.resolve();

      await f.waitForCondition(
        () =>
          f.endedEvents.filter(
            (e) => e.channelId === "chan-1" && e.sessionId === "session-1",
          ).length === 1 && f.recordingEndedEvents.length === 1,
      );
      expect(f.recordingEndedEvents[0]).toMatchObject({
        sessionId: "session-1",
      });
      expect(f.getDeleteEmCount()).toBe(0);

      const call2EmTime = f.getCall2EmTime();
      await f.fireAri(
        f.makeEmStart("em-1", "conn-em-2", "session-2", call2EmTime),
      );
      f.createGates[1]!.resolve({
        id: "em-1",
        name: "WebSocket/conn-em-2/1",
        creationtime: call2EmTime,
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
      });
      await f.waitForMediaSocket(2);
      f.sendMediaStart(1, "conn-em-2");
      await f.waitForCondition(
        () =>
          f.mediaAttachedEvents.filter((e) => e.channelId === "chan-2")
            .length === 1,
      );
      expect(
        f.gateway.controller.isMediaConnectionCurrent("session-2", "conn-em-2"),
      ).toBe(true);
      expect(f.gateway.controller.recordingNoticeContext("session-2")).toBe(
        undefined,
      );
    } finally {
      removeGate.resolve();
      f.cleanup();
    }
  });

  // Codex2 reopen on 9ca135e977, Finding #3: DELETE failures must not permanently mark EM hungUp
  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["http_503", "network_throw"] as const).flatMap((failureKind) =>
        (
          [
            "em_start_carrier_end_late_http_no_replay",
            "em_start_carrier_end_late_http_with_replay",
            "carrier_end_late_http_then_start",
            "two_failures_then_success",
          ] as const
        ).map((seq) => ({ paired, failureKind, seq })),
      ),
    ),
  )(
    "remediates failed DELETE em-1 with identity check and visible error (paired=$paired, failureKind=$failureKind, seq=$seq)",
    async ({ paired, failureKind, seq }) => {
      const channels = new Map<string, AriChannel>();
      const failFirst = seq === "two_failures_then_success" ? 2 : 1;
      const f = createReusedEmHttpFixture({
        paired,
        handleGetChannel: (channelId) => {
          const ch = channels.get(channelId);
          return ch && f.jsonResponse(200, ch);
        },
        handleDeleteChannel: (channelId, deleteCount) => {
          if (channelId !== "em-1") {
            return f.jsonResponse(204);
          }
          if (deleteCount <= failFirst) {
            if (failureKind === "http_503") {
              return f.jsonResponse(503, { message: "service unavailable" });
            }
            throw new Error("ECONNRESET");
          }
          channels.delete("em-1");
          return f.jsonResponse(204);
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const call1EmTime = f.getCall1EmTime();
        const call1EmChannel: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: call1EmTime,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        };
        channels.set("em-1", call1EmChannel);
        const call1EmStart = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          call1EmTime,
        );

        if (seq === "carrier_end_late_http_then_start") {
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: inbound1.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          await f.waitForCondition(
            () => f.gateway.controller.activeCarrierCalls === 0,
          );
          f.createGates[0]!.resolve(call1EmChannel);
          await f.waitForCondition(() => f.getDeleteEmCount() >= 2);
          await f.fireAri(call1EmStart);
        } else {
          await f.fireAri(call1EmStart);
          await f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel: inbound1.channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          await f.waitForCondition(
            () =>
              f.gateway.controller.activeCarrierCalls === 0 &&
              f.cleanupFailedEvents.length === failFirst,
          );
          f.createGates[0]!.resolve(call1EmChannel);
          if (seq === "em_start_carrier_end_late_http_with_replay") {
            await f.fireAri(call1EmStart);
          }
        }

        await f.waitForCondition(
          () =>
            !channels.has("em-1") && !f.gateway.controller.hasPendingDrainWork,
        );
        await expect(
          f.ari.getChannel("em-1", new AbortController().signal),
        ).rejects.toMatchObject({ status: 404 });
        expect(f.cleanupFailedEvents).toHaveLength(failFirst);
        expect(f.gatewayCleanupFailedEvents.length).toBe(
          f.cleanupFailedEvents.length,
        );
        expect(f.getDeleteEmCount()).toBe(failFirst + 1);
      } finally {
        f.cleanup();
      }
    },
  );

  it("caps permanent 503 retries, aborts retry on reused ID, handles lost-response 404, and preserves 204/404 controls (Finding #3 controls)", async () => {
    // 1. Permanent 503: bounded max 3 attempts, exhausted=true, hasPendingDrainWork=false
    {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const channels = new Map<string, AriChannel>();
      const f = createReusedEmHttpFixture({
        paired: true,
        handleGetChannel: (id) =>
          channels.has(id) ? f.jsonResponse(200, channels.get(id)) : undefined,
        handleDeleteChannel: (id) =>
          id === "em-1"
            ? f.jsonResponse(503, { message: "always down" })
            : f.jsonResponse(204),
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const t1 = f.getCall1EmTime();
        const ch1: AriChannel = {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: t1,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        };
        channels.set("em-1", ch1);
        const em1Start = f.makeEmStart("em-1", "conn-em-1", "session-1", t1);
        await f.fireAri(em1Start);
        await f.fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await f.waitForCondition(
          () =>
            f.gateway.controller.activeCarrierCalls === 0 &&
            f.getDeleteEmCount() === 3,
        );
        f.createGates[0]!.resolve(ch1);
        await f.waitForCondition(
          () => !f.gateway.controller.hasPendingDrainWork,
        );
        await f.fireAri(em1Start);
        await flushAsync();
        expect(f.getDeleteEmCount()).toBe(3);
        expect(f.gateway.controller.hasPendingDrainWork).toBe(false);
        expect(f.cleanupFailedEvents.map((e) => e.exhausted)).toEqual([
          false,
          false,
          true,
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]![0]).toContain("em-1 could not be hung up");
      } finally {
        warn.mockRestore();
        f.cleanup();
      }
    }

    // 2. Reused ID protection: 1st DELETE fails 503 and ID is reused before retry GET -> abort without 2nd DELETE
    {
      const channels = new Map<string, AriChannel>();
      const f = createReusedEmHttpFixture({
        paired: true,
        handleGetChannel: (id) =>
          channels.has(id) ? f.jsonResponse(200, channels.get(id)) : undefined,
        handleDeleteChannel: (id, deleteCount) => {
          if (id === "em-1" && deleteCount === 1) {
            channels.set("em-1", {
              id: "em-1",
              name: "WebSocket/conn-em-2/1",
              creationtime: f.nextIso(5),
            });
            return f.jsonResponse(503, { message: "transient" });
          }
          channels.delete(id);
          return f.jsonResponse(204);
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const t1 = f.getCall1EmTime();
        channels.set("em-1", {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: t1,
        });
        await f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", t1));
        await f.fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        f.createGates[0]!.reject(new Error("aborted"));
        await f.waitForCondition(
          () => !f.gateway.controller.hasPendingDrainWork,
        );
        expect(f.getDeleteEmCount()).toBe(1);
        expect(channels.get("em-1")?.name).toBe("WebSocket/conn-em-2/1");
      } finally {
        f.cleanup();
      }
    }

    // 3. Lost-response 404: 1st DELETE removed channel then threw -> retry GET returns 404 -> no 2nd DELETE
    {
      const channels = new Map<string, AriChannel>();
      const f = createReusedEmHttpFixture({
        paired: false,
        handleGetChannel: (id) =>
          channels.has(id) ? f.jsonResponse(200, channels.get(id)) : undefined,
        handleDeleteChannel: (id, deleteCount) => {
          if (id === "em-1" && deleteCount === 1) {
            channels.delete("em-1");
            throw new Error("socket hang up after delete");
          }
          return f.jsonResponse(204);
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const t1 = f.getCall1EmTime();
        channels.set("em-1", {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: t1,
        });
        await f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", t1));
        await f.fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        f.createGates[0]!.reject(new Error("aborted"));
        await f.waitForCondition(
          () => !f.gateway.controller.hasPendingDrainWork,
        );
        expect(f.getDeleteEmCount()).toBe(1);
        expect(channels.has("em-1")).toBe(false);
        expect(f.cleanupFailedEvents).toHaveLength(1);
      } finally {
        f.cleanup();
      }
    }

    // 4. First-attempt 204 and 404 controls: single DELETE, GET 404, zero failure events
    for (const status of [204, 404] as const) {
      const channels = new Map<string, AriChannel>();
      const f = createReusedEmHttpFixture({
        paired: true,
        handleGetChannel: (id) =>
          channels.has(id) ? f.jsonResponse(200, channels.get(id)) : undefined,
        handleDeleteChannel: (id) => {
          if (id === "em-1") {
            channels.delete("em-1");
            return status === 204
              ? f.jsonResponse(204)
              : f.jsonResponse(404, { message: "already gone" });
          }
          return f.jsonResponse(204);
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const t1 = f.getCall1EmTime();
        channels.set("em-1", {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: t1,
        });
        await f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", t1));
        await f.fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        f.createGates[0]!.reject(new Error("aborted"));
        await f.waitForCondition(
          () => !f.gateway.controller.hasPendingDrainWork,
        );
        expect(f.getDeleteEmCount()).toBe(1);
        expect(f.cleanupFailedEvents).toHaveLength(0);
        await expect(
          f.ari.getChannel("em-1", new AbortController().signal),
        ).rejects.toMatchObject({ status: 404 });
      } finally {
        f.cleanup();
      }
    }
  });

  // Codex2 reopen on 33b201571f, Finding #1: the event that ends the old em-1 can be lost, so the first hangup must know who holds the id
  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        ["A_established", "B_http_pending", "C_bridged_no_media_start"] as const
      ).flatMap((stage) =>
        (
          [
            "no_event",
            "em_end_during_remove",
            "em_end_during_remove_then_ari_reconnect",
            "em_end_before_carrier_end",
          ] as const
        ).flatMap((order) =>
          ([true, false] as const).map((reused) => ({
            paired,
            stage,
            order,
            reused,
          })),
        ),
      ),
    ),
  )(
    "hangs up em-1 only while it is still Call 1's channel (paired=$paired, stage=$stage, order=$order, reused=$reused)",
    async ({ paired, stage, order, reused }) => {
      const removeEntered = deferredWithReject<void>();
      const removeGate = deferredWithReject<void>();
      const f = createReusedEmHttpFixture({
        paired,
        beforeRemoveChannel: async (_bridgeId, channelId) => {
          if (channelId !== "chan-1") return;
          removeEntered.resolve();
          await removeGate.promise;
        },
      });
      const respond = (call: 1 | 2, creationtime: string) =>
        f.createGates[call - 1]!.resolve({
          id: "em-1",
          name: `WebSocket/conn-em-${call}/1`,
          creationtime,
          channelvars: {
            [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: `conn-em-${call}`,
          },
        });
      const attachedTo = (channelId: string) =>
        f.mediaAttachedEvents.filter((e) => e.channelId === channelId).length;
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const em1Start = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          f.getCall1EmTime(),
        );
        await f.fireAri(em1Start);
        if (stage !== "B_http_pending") {
          respond(1, f.getCall1EmTime());
          await f.waitForMediaSocket(1);
          if (stage === "A_established") f.sendMediaStart(0, "conn-em-1");
          await f.waitForCondition(() => attachedTo("chan-1") === 1);
        }

        const end = async (channel: AriChannel) =>
          f.fireAri({
            type: "StasisEnd",
            application: inbound1.application,
            channel,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
        if (order === "em_end_before_carrier_end") await end(em1Start.channel);
        await end(inbound1.channel);
        await removeEntered.promise;
        if (order.startsWith("em_end_during_remove")) {
          await end(em1Start.channel);
        }
        if (order === "em_end_during_remove_then_ari_reconnect") {
          f.ariSockets[0]!.fire("close", { code: 1006 });
          await f.waitForCondition(() => f.ariSockets.length === 2, 1_000);
          f.ariSockets[1]!.fire("open", {});
        }

        if (!reused) {
          removeGate.resolve();
          if (stage === "B_http_pending") {
            f.createGates[0]!.reject(new Error("Call 1 HTTP aborted"));
          }
          await f.waitForCondition(
            () => !f.gateway.controller.hasPendingDrainWork,
          );
          expect(f.getDeleteEmCount()).toBe(1);
          expect(f.pbxMedia.has("em-1")).toBe(false);
          expect(f.cleanupFailedEvents).toHaveLength(0);
          expect(f.bridgeMembers.size).toBe(0);
          return;
        }

        // PBX already gave em-1 to Call 2, but neither its StasisStart nor its
        // HTTP response has arrived.
        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const em2Time = f.getCall2EmTime();
        const em2 = {
          id: "em-1",
          name: "WebSocket/conn-em-2/1",
          creationtime: em2Time,
        };
        f.pbxMedia.set("em-1", em2);
        removeGate.resolve();
        if (stage === "B_http_pending") {
          f.createGates[0]!.reject(new Error("Call 1 HTTP aborted"));
        }
        await f.waitForCondition(() =>
          f.requests.includes("DELETE /ari/channels/chan-1"),
        );
        expect(f.getDeleteEmCount()).toBe(0);
        expect(f.pbxMedia.get("em-1")).toEqual(em2);

        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-2", "session-2", em2Time),
        );
        respond(2, em2Time);
        const sockets = stage === "B_http_pending" ? 1 : 2;
        await f.waitForMediaSocket(sockets);
        f.sendMediaStart(sockets - 1, "conn-em-2");
        await f.waitForCondition(() => attachedTo("chan-2") === 1);
        expect(f.addEmCounts.get(f.callBridgeIds.get(2)!)).toBe(1);
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-2",
            "conn-em-2",
          ),
        ).toBe(true);
        await f.waitForCondition(
          () => f.native.bridge.get("session-2") !== undefined,
        );
        expect(f.getDeleteEmCount()).toBe(0);

        await end(inbound2.channel);
        await f.waitForCondition(
          () => !f.gateway.controller.hasPendingDrainWork,
        );
        expect(f.getDeleteEmCount()).toBe(1);
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        removeGate.resolve();
        f.cleanup();
      }
    },
  );

  it.each([
    { readback: "fails_once", deletes: 1, exhausted: [false] },
    { readback: "always_fails", deletes: 0, exhausted: [false, false, true] },
  ] as const)(
    "never hangs up em-1 without reading it back, and reports it (readback $readback)",
    async ({ readback, deletes, exhausted }) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let reads = 0;
      const f = createReusedEmHttpFixture({
        paired: false,
        handleGetChannel: (channelId) => {
          if (channelId === "em-1") reads += 1;
          if (
            channelId === "em-1" &&
            (readback === "always_fails" || reads === 1)
          ) {
            return f.jsonResponse(503, { message: "service unavailable" });
          }
          const held = f.pbxMedia.get(channelId);
          return held && f.jsonResponse(200, held);
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", f.getCall1EmTime()),
        );
        f.createGates[0]!.reject(new Error("Call 1 HTTP aborted"));
        await f.waitForCondition(
          () => !f.gateway.controller.hasPendingDrainWork,
        );
        expect(f.getDeleteEmCount()).toBe(deletes);
        expect(f.requests).toContain("DELETE /ari/channels/chan-1");
        expect(
          f.gatewayCleanupFailedEvents.map((e) => [
            e.phase,
            e.status,
            e.exhausted,
          ]),
        ).toEqual(exhausted.map((last) => ["verify", 503, last]));
        expect(warn).toHaveBeenCalledTimes(exhausted.filter(Boolean).length);
      } finally {
        warn.mockRestore();
        f.cleanup();
      }
    },
  );

  it.each(["conn-em-1", "conn-em-other"])(
    "hangs up em-1 once when two candidates claimed it and PBX holds %s",
    async (heldBy) => {
      const f = createReusedEmHttpFixture({ paired: false });
      try {
        await f.fireAri(f.makeInbound("chan-1"));
        await f.waitForCreateCount(1);
        const starts = ["conn-em-1", "conn-em-other"].map((conn) =>
          f.makeEmStart("em-1", conn, "session-1", f.nextIso(1)),
        );
        for (const start of starts) await f.fireAri(start);
        f.pbxMedia.set(
          "em-1",
          starts.find((start) => start.channel.name.includes(`${heldBy}/`))!
            .channel,
        );
        f.createGates[0]!.reject(new Error("Call 1 HTTP aborted"));
        await f.waitForCondition(
          () => !f.gateway.controller.hasPendingDrainWork,
        );
        expect(f.getDeleteEmCount()).toBe(1);
        expect(f.pbxMedia.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(["parked", "attached"] as const)(
    "does not take over Call 2's em-1 when Call 1's late response names the channel that had the id before (Call 2 %s)",
    async (call2) => {
      const f = createReusedEmHttpFixture({ paired: false });
      const respond = (call: 1 | 2, creationtime: string) =>
        f.createGates[call - 1]!.resolve({
          id: "em-1",
          name: `WebSocket/conn-em-${call}/1`,
          creationtime,
          channelvars: {
            [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: `conn-em-${call}`,
          },
        });
      try {
        await f.fireAri(f.makeInbound("chan-1"));
        await f.waitForCreateCount(1);
        await f.fireAri(f.makeInbound("chan-2"));
        await f.waitForCreateCount(2);
        // Call 1's em-1 already ended, but the events that say so were lost.
        const em2Time = f.getCall2EmTime();
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-2", "session-2", em2Time),
        );
        if (call2 === "attached") {
          respond(2, em2Time);
          await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        }
        respond(1, f.getCall1EmTime());
        await f.waitForCondition(() =>
          f.rejectedEvents.some(
            (e) =>
              e.channelId === "chan-1" && e.reason === "media_setup_failed",
          ),
        );
        if (call2 === "parked") respond(2, em2Time);
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        f.sendMediaStart(0, "conn-em-2");
        expect(f.mediaSockets).toHaveLength(1);
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-2",
            "conn-em-2",
          ),
        ).toBe(true);
        await f.waitForCondition(() => f.bridgeMembers.size === 1);
        expect(f.bridgeMembers.get(f.callBridgeIds.get(2)!)).toEqual(
          new Set(["chan-2", "em-1"]),
        );
        expect(f.getDeleteEmCount()).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([
    { heldBy: "conn-em-1", deletes: 1 },
    { heldBy: "conn-em-2", deletes: 0 },
  ])(
    "tells em-1 apart by name when its response had no creation time (PBX holds $heldBy)",
    async ({ heldBy, deletes }) => {
      const f = createReusedEmHttpFixture({ paired: false });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        f.createGates[0]!.resolve({
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
        });
        await f.waitForMediaSocket(1);
        f.pbxMedia.set("em-1", {
          id: "em-1",
          name: `WebSocket/${heldBy}/1`,
          creationtime: f.nextIso(1),
        });
        await f.fireAri({
          type: "StasisEnd",
          application: inbound1.application,
          channel: inbound1.channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await f.waitForCondition(
          () => !f.gateway.controller.hasPendingDrainWork,
        );
        expect(f.getDeleteEmCount()).toBe(deletes);
        expect(f.pbxMedia.has("em-1")).toBe(deletes === 0);
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on 33b201571f, Finding #2: the same session re-enters while the first request still has to answer
  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        ["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const
      ).flatMap((termType) =>
        (
          [
            "new_start_before_response",
            "new_start_after_response",
            "new_response_before_old_response",
            "new_media_reuses_em_1",
            "new_post_fails",
            "new_call_cancelled_then_post_fails",
          ] as const
        ).map((mode) => ({ paired, termType, mode })),
      ),
    ),
  )(
    "hangs up the first request's em-1 once after the same session re-entered (paired=$paired, $termType, $mode)",
    async ({ paired, termType, mode }) => {
      const f = createReusedEmHttpFixture({ paired });
      const terminate = async (channel: AriChannel) =>
        f.fireAri({
          type: termType,
          application: "drts-voice",
          channel,
          cause: 16,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
      const respond = (call: 1 | 2, id: string, creationtime: string) =>
        f.createGates[call - 1]!.resolve({
          id,
          name: `WebSocket/conn-em-${call}/1`,
          creationtime,
          channelvars: {
            [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: `conn-em-${call}`,
          },
        });
      const em1Deletes = () => f.getDeleteEmCount();
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        await terminate(inbound1.channel);
        await f.waitForCondition(() => f.bridgeMembers.size === 0);

        const inbound2 = f.makeInbound("chan-1");
        inbound2.channel.name = "PJSIP/carrier-trunk-00000002";
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);

        // PBX only now allocates the first request's channel.
        const em1Time = f.nextIso(1);
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
        );
        expect(em1Deletes()).toBe(0);
        if (mode !== "new_response_before_old_response") {
          respond(1, "em-1", em1Time);
          await f.waitForCondition(() => !f.pbxMedia.has("em-1"));
          expect(em1Deletes()).toBe(1);
        }

        if (mode === "new_post_fails") {
          f.createGates[1]!.reject(new Error("Call 2 HTTP aborted"));
        } else if (mode === "new_call_cancelled_then_post_fails") {
          await terminate(inbound2.channel);
          f.createGates[1]!.reject(new Error("Call 2 HTTP aborted"));
        } else {
          const id = mode === "new_media_reuses_em_1" ? "em-1" : "em-2";
          const em2Time = f.nextIso(1);
          const em2Start = f.makeEmStart(id, "conn-em-2", "session-1", em2Time);
          if (mode === "new_start_after_response") {
            respond(2, id, em2Time);
            await f.waitForMediaSocket(1);
            await f.fireAri(em2Start);
          } else {
            await f.fireAri(em2Start);
            respond(2, id, em2Time);
            await f.waitForMediaSocket(1);
          }
          f.sendMediaStart(0, "conn-em-2");
          await f.waitForCondition(() =>
            f.gateway.controller.isMediaConnectionCurrent(
              "session-1",
              "conn-em-2",
            ),
          );
          if (mode === "new_response_before_old_response") {
            respond(1, "em-1", em1Time);
            await flushAsync();
          }
          expect(em1Deletes()).toBe(1);
          expect(f.pbxMedia.get(id)?.name).toBe("WebSocket/conn-em-2/1");
          expect(f.mediaAttachedEvents).toHaveLength(1);
          expect([...f.bridgeMembers.values()]).toEqual([
            new Set(["chan-1", id]),
          ]);
          await f.waitForCondition(
            () => f.native.bridge.get("session-1") !== undefined,
          );
          await terminate(inbound2.channel);
          if (termType === "ChannelDestroyed") {
            await f.fireAri({
              type: "StasisEnd",
              application: "drts-voice",
              channel: inbound2.channel,
              asterisk_id: "node-1",
              timestamp: f.nextIso(1),
            });
          }
        }

        await f.waitForCondition(
          () =>
            f.gateway.controller.activeCarrierCalls === 0 &&
            !f.gateway.controller.hasPendingDrainWork,
        );
        await expect(
          f.ari.getChannel("em-1", new AbortController().signal),
        ).rejects.toMatchObject({ status: 404 });
        expect(em1Deletes()).toBe(mode === "new_media_reuses_em_1" ? 2 : 1);
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.cleanupFailedEvents).toHaveLength(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(["new_bridge_created", "new_bridge_fails"] as const)(
    "keeps the bridge a re-entered call is still creating when the first call's response arrives late (%s)",
    async (outcome) => {
      const f = createReusedEmHttpFixture({ paired: false });
      const createBridge = f.ari.createBridge.bind(f.ari);
      const responses: Array<ReturnType<typeof deferredWithReject<void>>> = [];
      f.ari.createBridge = async (...args) => {
        const created = await createBridge(...args);
        const response = deferredWithReject<void>();
        responses.push(response);
        await response.promise;
        return created;
      };
      const end = async (channel: AriChannel) =>
        f.fireAri({
          type: "StasisEnd",
          application: "drts-voice",
          channel,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCondition(() => responses.length === 1);
        await end(inbound1.channel);
        const inbound2 = f.makeInbound("chan-1");
        inbound2.channel.name = "PJSIP/carrier-trunk-00000002";
        await f.fireAri(inbound2);
        await f.waitForCondition(() => responses.length === 2);

        responses[0]!.resolve();
        await flushAsync();
        await flushAsync();
        expect([...f.bridgeMembers.keys()]).toEqual(["bridge-session-1"]);

        if (outcome === "new_bridge_created") {
          responses[1]!.resolve();
          await f.waitForCreateCount(1);
          const emTime = f.getCall1EmTime();
          f.createGates[0]!.resolve({
            id: "em-1",
            name: "WebSocket/conn-em-1/1",
            creationtime: emTime,
            channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
          });
          await f.waitForMediaSocket(1);
          await f.fireAri(
            f.makeEmStart("em-1", "conn-em-1", "session-1", emTime),
          );
          await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
          expect(f.bridgeMembers.get("bridge-session-1")).toEqual(
            new Set(["chan-1", "em-1"]),
          );
          await end(inbound2.channel);
        } else {
          responses[1]!.reject(new Error("Call 2 bridge response lost"));
        }
        await f.waitForCondition(
          () =>
            f.gateway.controller.activeCarrierCalls === 0 &&
            !f.gateway.controller.hasPendingDrainWork,
        );
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.pbxMedia.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on 59c87ada15: a channel id says nothing about whose channel it is
  const respondEm = (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    call: number,
    id: string,
    creationtime: string | undefined,
  ) =>
    f.createGates[call - 1]!.resolve({
      id,
      name: `WebSocket/conn-em-${call}/1`,
      ...(creationtime === undefined ? {} : { creationtime }),
      channelvars: {
        [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: `conn-em-${call}`,
      },
    });
  const endLeg = (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    channel: AriChannel,
    type:
      | "StasisEnd"
      | "ChannelHangupRequest"
      | "ChannelDestroyed" = "StasisEnd",
  ) =>
    f.fireAri({
      type,
      application: "drts-voice",
      channel,
      cause: 16,
      asterisk_id: "node-1",
      timestamp: f.nextIso(1),
    });
  const reconnectAri = async (
    f: ReturnType<typeof createReusedEmHttpFixture>,
  ) => {
    const sockets = f.ariSockets.length;
    f.ariSockets.at(-1)!.fire("close", { code: 1006 });
    await f.waitForCondition(() => f.ariSockets.length > sockets, 1_000);
    f.ariSockets.at(-1)!.fire("open", {});
  };
  const deletesOf = (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    id: string,
  ) => f.requests.filter((r) => r === `DELETE /ari/channels/${id}`).length;
  const secondFrameIsSent = (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    sessionId: string,
  ) => {
    const onDiscarded = vi.fn();
    const queued = f.gateway.sendAudio(
      sessionId,
      new Uint8Array(160).fill(0x55),
      undefined,
      onDiscarded,
    );
    return queued === undefined && onDiscarded.mock.calls.length === 0;
  };
  const settled = (f: ReturnType<typeof createReusedEmHttpFixture>) =>
    f.waitForCondition(
      () =>
        f.gateway.controller.activeCarrierCalls === 0 &&
        !f.gateway.controller.hasPendingDrainWork,
    );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        ["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const
      ).flatMap((termType) =>
        (["start_then_lost", "lost_then_start"] as const).flatMap((order) =>
          (["new_call_completes", "new_call_cancelled"] as const).map(
            (outcome) => ({ paired, termType, order, outcome }),
          ),
        ),
      ),
    ),
  )(
    "hangs up the first request's em-1 once when its response is lost after the same session re-entered (paired=$paired, $termType, $order, $outcome)",
    async ({ paired, termType, order, outcome }) => {
      const f = createReusedEmHttpFixture({ paired });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        // PBX has em-1 already. Its StasisStart is only delivered later.
        const em1Time = f.getCall1EmTime();
        f.pbxMedia.set("em-1", {
          id: "em-1",
          name: "WebSocket/conn-em-1/1",
          creationtime: em1Time,
        });
        await endLeg(f, inbound1.channel, termType);
        await f.waitForCondition(() => f.bridgeMembers.size === 0);

        const inbound2 = f.makeInbound("chan-1");
        inbound2.channel.name = "PJSIP/carrier-trunk-00000002";
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const lose = async () => {
          f.createGates[0]!.reject(new Error("Call 1 HTTP response lost"));
          await flushAsync();
        };
        if (order === "lost_then_start") await lose();
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
        );
        if (order === "start_then_lost") {
          expect(deletesOf(f, "em-1")).toBe(0);
          await lose();
        }
        await f.waitForCondition(() => !f.pbxMedia.has("em-1"));

        if (outcome === "new_call_cancelled") {
          await endLeg(f, inbound2.channel, termType);
          f.createGates[1]!.reject(new Error("Call 2 HTTP aborted"));
        } else {
          const em2Time = f.nextIso(1);
          await f.fireAri(
            f.makeEmStart("em-2", "conn-em-2", "session-1", em2Time),
          );
          respondEm(f, 2, "em-2", em2Time);
          await f.waitForMediaSocket(1);
          f.sendMediaStart(0, "conn-em-2");
          await f.waitForCondition(() =>
            f.gateway.controller.isMediaConnectionCurrent(
              "session-1",
              "conn-em-2",
            ),
          );
          expect([...f.bridgeMembers.values()]).toEqual([
            new Set(["chan-1", "em-2"]),
          ]);
          await endLeg(f, inbound2.channel);
        }
        await settled(f);
        expect(f.addEmCounts.size).toBe(0);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(f.requests).toContain("GET /ari/channels/em-1");
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.cleanupFailedEvents).toHaveLength(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([
    { other: "same_window", answer: "names_em_1", em1: 1, reported: 0 },
    { other: "same_window", answer: "lost", em1: 0, reported: 2 },
    { other: "same_window", answer: "refused", em1: 0, reported: 0 },
    { other: "other_node", answer: "lost", em1: 1, reported: 0 },
    { other: "before_first_call", answer: "lost", em1: 1, reported: 0 },
    { other: "after_em_1_gone", answer: "lost", em1: 1, reported: 0 },
  ] as const)(
    "never hangs up another channel that only claims the same session ($other, first response $answer)",
    async ({ other, answer, em1, reported }) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const f = createReusedEmHttpFixture({ paired: false });
      try {
        const beforeCall1 = f.nextIso(1);
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        const otherTime =
          other === "before_first_call" ? beforeCall1 : f.nextIso(1);
        await endLeg(f, inbound1.channel);
        await f.waitForCondition(() => f.bridgeMembers.size === 0);
        const inbound2 = f.makeInbound("chan-1");
        inbound2.channel.name = "PJSIP/carrier-trunk-00000002";
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);

        const claimOther = () =>
          f.fireAri({
            ...f.makeEmStart("em-9", "conn-em-9", "session-1", otherTime),
            ...(other === "other_node" ? { asterisk_id: "node-other" } : {}),
          });
        const answerFirst = async () => {
          if (answer === "names_em_1") respondEm(f, 1, "em-1", em1Time);
          else
            f.createGates[0]!.reject(
              answer === "lost"
                ? new Error("Call 1 HTTP response lost")
                : new AriHttpError(400, "refused"),
            );
          await flushAsync();
          await flushAsync();
        };
        const claimEm1 = () =>
          f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time));
        if (other === "after_em_1_gone") {
          await claimEm1();
          await answerFirst();
          await claimOther();
        } else {
          await claimOther();
          await claimEm1();
          await answerFirst();
        }
        await endLeg(f, inbound2.channel);
        f.createGates[1]!.reject(new Error("Call 2 HTTP aborted"));
        await settled(f);
        expect(deletesOf(f, "em-9")).toBe(0);
        expect(deletesOf(f, "em-1")).toBe(em1);
        expect(f.cleanupFailedEvents).toHaveLength(reported);
        expect(warn).toHaveBeenCalledTimes(reported);
      } finally {
        warn.mockRestore();
        f.cleanup();
      }
    },
  );

  it.each(["oldest_lost_first", "newest_lost_first"] as const)(
    "hangs up both channels once when the same session re-entered twice and both responses are lost (%s)",
    async (order) => {
      const f = createReusedEmHttpFixture({ paired: false });
      try {
        const times: string[] = [];
        let inbound = f.makeInbound("chan-1");
        for (const call of [1, 2, 3]) {
          await f.fireAri(inbound);
          await f.waitForCreateCount(call);
          if (call === 3) break;
          times.push(f.nextIso(1));
          await endLeg(f, inbound.channel);
          await f.waitForCondition(() => f.bridgeMembers.size === 0);
          inbound = f.makeInbound("chan-1");
          inbound.channel.name = `PJSIP/carrier-trunk-0000000${call + 1}`;
        }
        for (const call of [1, 2]) {
          await f.fireAri(
            f.makeEmStart(
              `em-${call}`,
              `conn-em-${call}`,
              "session-1",
              times[call - 1]!,
            ),
          );
        }
        for (const call of order === "oldest_lost_first" ? [1, 2] : [2, 1]) {
          f.createGates[call - 1]!.reject(new Error("HTTP response lost"));
          await flushAsync();
        }
        const em3Time = f.nextIso(1);
        await f.fireAri(
          f.makeEmStart("em-3", "conn-em-3", "session-1", em3Time),
        );
        respondEm(f, 3, "em-3", em3Time);
        await f.waitForMediaSocket(1);
        f.sendMediaStart(0, "conn-em-3");
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        await f.waitForCondition(
          () => !f.pbxMedia.has("em-1") && !f.pbxMedia.has("em-2"),
        );
        expect(f.pbxMedia.has("em-3")).toBe(true);
        // A redelivered event must not make em-3 look like a lost channel.
        await f.fireAri(
          f.makeEmStart("em-3", "conn-em-3", "session-1", em3Time),
        );
        await endLeg(f, inbound.channel);
        await settled(f);
        for (const id of ["em-1", "em-2", "em-3"]) {
          expect(deletesOf(f, id)).toBe(1);
        }
        expect(f.pbxMedia.size).toBe(0);
        expect(f.cleanupFailedEvents).toHaveLength(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["none", "first", "second", "both"] as const).flatMap((noTime) =>
        (["bridges", "refuses"] as const).map((pbx) => ({
          paired,
          noTime,
          pbx,
        })),
      ),
    ),
  )(
    "keeps sending Call 2's audio when Call 1's late response names the reused em-1 (paired=$paired, response without creation time: $noTime, PBX $pbx)",
    async ({ paired, noTime, pbx }) => {
      const f = createReusedEmHttpFixture({
        paired,
        beforeAddChannel: (bridgeId, channelId) => {
          if (
            pbx === "refuses" &&
            channelId === "em-1" &&
            bridgeId === f.callBridgeIds.get(1)
          ) {
            throw new Error("Call 1 bridge refused em-1");
          }
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
        );
        await reconnectAri(f);

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const em2Time = f.getCall2EmTime();
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-2", "session-2", em2Time),
        );
        respondEm(
          f,
          2,
          "em-1",
          noTime === "second" || noTime === "both" ? undefined : em2Time,
        );
        await f.waitForMediaSocket(1);
        f.sendMediaStart(0, "conn-em-2");
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        expect(secondFrameIsSent(f, "session-2")).toBe(true);

        respondEm(
          f,
          1,
          "em-1",
          noTime === "first" || noTime === "both" ? undefined : em1Time,
        );
        await f.waitForCondition(() =>
          f.rejectedEvents.some((e) => e.channelId === "chan-1"),
        );
        expect(f.addEmCounts).toEqual(new Map([[f.callBridgeIds.get(2)!, 1]]));
        expect(f.mediaSockets).toHaveLength(1);
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-2",
            "conn-em-2",
          ),
        ).toBe(true);
        expect(secondFrameIsSent(f, "session-2")).toBe(true);
        expect(deletesOf(f, "em-1")).toBe(0);

        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "late_response",
          "late_response_unreadable",
          "late_start_after_response",
        ] as const
      ).map((late) => ({ paired, late })),
    ),
  )(
    "does not bridge em-1 for Call 1 when PBX already gave it to Call 2 without any event (paired=$paired, $late)",
    async ({ paired, late }) => {
      let unreadable = false;
      const f = createReusedEmHttpFixture({
        paired,
        handleGetChannel: (channelId) => {
          const held = f.pbxMedia.get(channelId);
          if (unreadable) return f.jsonResponse(503, { message: "busy" });
          return held && f.jsonResponse(200, held);
        },
      });
      try {
        await f.fireAri(f.makeInbound("chan-1"));
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        const em1Start = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          em1Time,
        );
        if (late === "late_start_after_response") {
          respondEm(f, 1, "em-1", em1Time);
          await f.waitForMediaSocket(1);
        } else {
          await f.fireAri(em1Start);
        }
        await reconnectAri(f);

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const em2Time = f.getCall2EmTime();
        const em2 = {
          id: "em-1",
          name: "WebSocket/conn-em-2/1",
          creationtime: em2Time,
        };
        f.pbxMedia.set("em-1", em2);

        unreadable = late === "late_response_unreadable";
        if (late === "late_start_after_response") await f.fireAri(em1Start);
        else respondEm(f, 1, "em-1", em1Time);
        await f.waitForCondition(() =>
          f.requests.includes("DELETE /ari/channels/chan-1"),
        );
        unreadable = false;
        expect(f.addEmCounts.size).toBe(0);
        expect(deletesOf(f, "em-1")).toBe(0);
        const sockets = late === "late_start_after_response" ? 1 : 0;
        expect(f.mediaSockets).toHaveLength(sockets);

        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-2", "session-2", em2Time),
        );
        respondEm(f, 2, "em-1", em2Time);
        await f.waitForMediaSocket(sockets + 1);
        f.sendMediaStart(sockets, "conn-em-2");
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        await f.waitForCondition(
          () => f.native.bridge.get("session-2") !== undefined,
        );
        expect(secondFrameIsSent(f, "session-2")).toBe(true);
        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["call_cleanup_first", "response_cleanup_first"] as const).map(
        (first) => ({ paired, first }),
      ),
    ),
  )(
    "hangs up em-1 once when its call ended before a response without creation time (paired=$paired, $first)",
    async ({ paired, first }) => {
      const readbacks: ReturnType<typeof deferredWithReject<void>>[] = [];
      const f = createReusedEmHttpFixture({
        paired,
        handleGetChannel: async (channelId) => {
          if (channelId !== "em-1") return undefined;
          const gate = deferredWithReject<void>();
          readbacks.push(gate);
          await gate.promise;
          const held = f.pbxMedia.get(channelId);
          return held && f.jsonResponse(200, held);
        },
      });
      try {
        const inbound = f.makeInbound("chan-1");
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", f.getCall1EmTime()),
        );
        await endLeg(f, inbound.channel);
        await f.waitForCondition(() => readbacks.length === 1);
        respondEm(f, 1, "em-1", undefined);
        await f.waitForCondition(() => readbacks.length === 2);
        // Both cleanups learn that em-1 is still there before either hangs up.
        for (const at of first === "call_cleanup_first" ? [0, 1] : [1, 0]) {
          readbacks[at]!.resolve();
        }
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.cleanupFailedEvents).toHaveLength(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "cleanup_waits",
          "cleanup_waits_without_creation_time",
          "cleanup_waits_unreadable",
          "cleanup_failed",
        ] as const
      ).flatMap((ended) =>
        ([true, false] as const).map((withTime) => ({
          paired,
          ended,
          withTime,
        })),
      ),
    ),
  )(
    "does not bridge em-1 for Call 1 while the ended Call 2 still has a leg under that id (paired=$paired, $ended, Call 1 response with creation time: $withTime)",
    async ({ paired, ended, withTime }) => {
      const removal = deferredWithReject<void>();
      let readable = true;
      const f = createReusedEmHttpFixture({
        paired,
        beforeRemoveChannel: (_bridgeId, channelId) =>
          channelId === "chan-2" && ended !== "cleanup_failed"
            ? removal.promise
            : undefined,
        handleGetChannel: (channelId) => {
          if (!readable) return f.jsonResponse(503, { message: "busy" });
          const held = f.pbxMedia.get(channelId);
          return held && f.jsonResponse(200, held);
        },
        handleDeleteChannel: (channelId) =>
          channelId === "em-1" && ended === "cleanup_failed"
            ? f.jsonResponse(503, { message: "busy" })
            : undefined,
      });
      try {
        await f.fireAri(f.makeInbound("chan-1"));
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        await reconnectAri(f);

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const em2Time = f.getCall2EmTime();
        if (ended === "cleanup_waits_without_creation_time") {
          f.pbxMedia.set("em-1", {
            id: "em-1",
            name: "WebSocket/conn-em-2/1",
            creationtime: em2Time,
          });
          respondEm(f, 2, "em-1", undefined);
          await f.waitForMediaSocket(1);
        } else {
          await f.fireAri(
            f.makeEmStart("em-1", "conn-em-2", "session-2", em2Time),
          );
          respondEm(f, 2, "em-1", em2Time);
          await f.waitForMediaSocket(1);
          f.sendMediaStart(0, "conn-em-2");
          await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        }
        const bridged = new Map(f.addEmCounts);
        await endLeg(f, inbound2.channel);
        await f.waitForCondition(() =>
          ended === "cleanup_failed"
            ? f.cleanupFailedEvents.some((e) => e.exhausted === true)
            : f.requests.some((r) =>
                r.endsWith(`${f.callBridgeIds.get(2)}/removeChannel`),
              ),
        );
        const deletes = deletesOf(f, "em-1");

        readable = ended !== "cleanup_waits_unreadable";
        respondEm(f, 1, "em-1", withTime ? em1Time : undefined);
        await f.waitForCondition(() =>
          f.rejectedEvents.some((e) => e.channelId === "chan-1"),
        );
        expect(f.addEmCounts).toEqual(bridged);
        expect(f.mediaSockets).toHaveLength(1);
        expect(deletesOf(f, "em-1")).toBe(deletes);

        readable = true;
        removal.resolve();
        await settled(f);
        if (ended === "cleanup_failed") {
          expect(deletesOf(f, "em-1")).toBe(deletes);
        } else {
          expect(deletesOf(f, "em-1")).toBe(1);
          expect(f.pbxMedia.size).toBe(0);
          // Call 1's own leg could not be read back either.
          expect(f.cleanupFailedEvents).toHaveLength(
            ended === "cleanup_waits_unreadable" ? 3 : 0,
          );
        }
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["other_session", "same_session"] as const).flatMap((session) =>
        (
          [
            "end_event_lost",
            "lost_with_ari_socket",
            "destroyed_between_start_and_response",
            "destroyed_after_response",
          ] as const
        ).map((end) => ({ paired, session, end })),
      ),
    ),
  )(
    "bridges em-1 once for Call 2 while Call 1 still lists it (paired=$paired, $session, $end)",
    async ({ paired, session, end }) => {
      const f = createReusedEmHttpFixture({
        paired,
        ...(session === "same_session" ? { sessionOf: () => "session-1" } : {}),
      });
      const session2 = session === "same_session" ? "session-1" : "session-2";
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const em1Start = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          f.getCall1EmTime(),
        );
        await f.fireAri(em1Start);
        respondEm(f, 1, "em-1", f.getCall1EmTime());
        await f.waitForMediaSocket(1);
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(
          () => f.native.bridge.get("session-1") !== undefined,
        );
        f.mediaSockets[0]!.fire("close", { code: 1006 });
        if (end === "lost_with_ari_socket") await reconnectAri(f);

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const em2Time = f.getCall2EmTime();
        await f.fireAri(f.makeEmStart("em-1", "conn-em-2", session2, em2Time));
        if (end === "destroyed_between_start_and_response") {
          await endLeg(f, em1Start.channel, "ChannelDestroyed");
        }
        expect(f.pbxMedia.get("em-1")?.name).toBe("WebSocket/conn-em-2/1");
        respondEm(f, 2, "em-1", em2Time);
        await f.waitForMediaSocket(2);
        f.sendMediaStart(1, "conn-em-2");
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 2);
        if (end === "destroyed_after_response") {
          await endLeg(f, em1Start.channel, "ChannelDestroyed");
        }
        expect(f.rejectedEvents).toEqual([]);
        await f.waitForCondition(
          () => f.native.bridge.get(session2) !== undefined,
        );

        const requestsFor2 = () =>
          f.requests.filter((r) => r.endsWith("/ari/channels/chan-2")).length;
        const before = requestsFor2();
        await endLeg(f, inbound1.channel);
        await f.waitForCondition(
          () =>
            f.gateway.controller.activeCarrierCalls === 1 &&
            f.requests.includes("DELETE /ari/channels/chan-1"),
        );
        // PBX is asked about Call 2's caller only before hanging it up.
        expect(requestsFor2()).toBe(before);
        expect(deletesOf(f, "em-1")).toBe(0);
        expect(
          f.gateway.controller.isMediaConnectionCurrent(session2, "conn-em-2"),
        ).toBe(true);
        expect(secondFrameIsSent(f, session2)).toBe(true);
        // Both unpaired calls of one session use the same bridge name.
        expect(
          [...f.addEmCounts.values()].reduce((sum, count) => sum + count, 0),
        ).toBe(2);

        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const)(
    "does not bridge Call 2's em-1 when it ended while Call 1 still listed the id (%s)",
    async (termType) => {
      const f = createReusedEmHttpFixture({ paired: false });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", f.getCall1EmTime()),
        );
        respondEm(f, 1, "em-1", f.getCall1EmTime());
        await f.waitForMediaSocket(1);
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);

        await f.fireAri(f.makeInbound("chan-2"));
        await f.waitForCreateCount(2);
        const em2Start = f.makeEmStart(
          "em-1",
          "conn-em-2",
          "session-2",
          f.getCall2EmTime(),
        );
        await f.fireAri(em2Start);
        await endLeg(f, em2Start.channel, termType);
        respondEm(f, 2, "em-1", f.getCall2EmTime());
        await f.waitForCondition(() =>
          f.rejectedEvents.some(
            (e) =>
              e.channelId === "chan-2" && e.reason === "media_setup_failed",
          ),
        );
        expect(f.mediaSockets).toHaveLength(1);
        expect(f.addEmCounts.size).toBe(1);
        await endLeg(f, inbound1.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(
          termType === "ChannelDestroyed" ? 0 : 1,
        );
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(["new_call_bound", "end_event_arrived"] as const)(
    "does not trust a readback of em-1 that is older than what happened meanwhile (%s)",
    async (meanwhile) => {
      const readbacks: Array<{
        held: AriChannel | undefined;
        gate: ReturnType<typeof deferredWithReject<void>>;
      }> = [];
      const f = createReusedEmHttpFixture({
        paired: false,
        handleGetChannel: async (channelId) => {
          if (channelId !== "em-1") return undefined;
          // PBX looks the channel up at once, but its answer is slow.
          const held = f.pbxMedia.get(channelId);
          const gate = deferredWithReject<void>();
          readbacks.push({ held, gate });
          if (readbacks.length > 1) gate.resolve();
          await gate.promise;
          return held && f.jsonResponse(200, held);
        },
      });
      try {
        await f.fireAri(f.makeInbound("chan-1"));
        await f.waitForCreateCount(1);
        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const em1Time = f.nextIso(1);
        const em1Start = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          em1Time,
        );
        await f.fireAri(em1Start);
        respondEm(f, 1, "em-1", em1Time);
        await f.waitForCondition(() => readbacks.length === 1);
        expect(readbacks[0]!.held?.name).toBe("WebSocket/conn-em-1/1");

        const em2Time = f.nextIso(1);
        const bindCall2 = async () => {
          await f.fireAri(
            f.makeEmStart("em-1", "conn-em-2", "session-2", em2Time),
          );
          respondEm(f, 2, "em-1", em2Time);
          await f.waitForMediaSocket(1);
          f.sendMediaStart(0, "conn-em-2");
          await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        };
        if (meanwhile === "end_event_arrived") {
          await endLeg(f, em1Start.channel, "ChannelDestroyed");
        } else {
          await bindCall2();
        }
        readbacks[0]!.gate.resolve();
        await f.waitForCondition(() =>
          f.rejectedEvents.some((e) => e.channelId === "chan-1"),
        );
        expect(f.addEmCounts.has(f.callBridgeIds.get(1)!)).toBe(false);
        if (meanwhile === "end_event_arrived") await bindCall2();
        expect(f.mediaSockets).toHaveLength(1);
        expect(secondFrameIsSent(f, "session-2")).toBe(true);
        expect(deletesOf(f, "em-1")).toBe(0);
        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        for (const { gate } of readbacks) gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(["oldest_first", "newest_first"] as const)(
    "keeps the re-entered call's own channel when an earlier request of the session lost its response (%s)",
    async (order) => {
      let release: (() => void) | undefined;
      const f = createReusedEmHttpFixture({
        paired: false,
        handleGetChannel: async (channelId) => {
          const held = f.pbxMedia.get(channelId);
          if (order === "newest_first" && channelId === "em-2" && !release) {
            await new Promise<void>((resolve) => (release = resolve));
          }
          return held && f.jsonResponse(200, held);
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        await endLeg(f, inbound1.channel);
        await f.waitForCondition(() => f.bridgeMembers.size === 0);
        f.createGates[0]!.reject(new Error("Call 1 HTTP response lost"));
        const inbound2 = f.makeInbound("chan-1");
        inbound2.channel.name = "PJSIP/carrier-trunk-00000002";
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);

        // em-2's StasisStart arrives while its readback is still pending.
        const em2Time = f.nextIso(1);
        const startEm1 = () =>
          f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time));
        if (order === "oldest_first") await startEm1();
        respondEm(f, 2, "em-2", em2Time);
        if (order === "newest_first") {
          await f.waitForCondition(() => release !== undefined);
        }
        await f.fireAri(
          f.makeEmStart("em-2", "conn-em-2", "session-1", em2Time),
        );
        release?.();
        if (order === "newest_first") await startEm1();
        await f.waitForMediaSocket(1);
        f.sendMediaStart(0, "conn-em-2");
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        await f.waitForCondition(() => !f.pbxMedia.has("em-1"));
        expect(f.pbxMedia.has("em-2")).toBe(true);
        expect(secondFrameIsSent(f, "session-1")).toBe(true);
        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(deletesOf(f, "em-2")).toBe(1);
        expect(f.pbxMedia.size).toBe(0);
        expect(f.cleanupFailedEvents).toHaveLength(0);
      } finally {
        release?.();
        f.cleanup();
      }
    },
  );

  it("hangs up Call 2's em-1 when its response had no creation time and Call 1 still lists the id", async () => {
    const f = createReusedEmHttpFixture({ paired: false });
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      await f.fireAri(
        f.makeEmStart("em-1", "conn-em-1", "session-1", f.getCall1EmTime()),
      );
      respondEm(f, 1, "em-1", f.getCall1EmTime());
      await f.waitForMediaSocket(1);
      f.sendMediaStart(0, "conn-em-1");
      await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
      const inbound2 = f.makeInbound("chan-2");
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      await f.fireAri(
        f.makeEmStart("em-1", "conn-em-2", "session-2", f.getCall2EmTime()),
      );
      respondEm(f, 2, "em-1", undefined);
      await f.waitForMediaSocket(2);
      f.sendMediaStart(1, "conn-em-2");
      await f.waitForCondition(() => f.mediaAttachedEvents.length === 2);
      await endLeg(f, inbound2.channel);
      await f.waitForCondition(() => !f.pbxMedia.has("em-1"));
      expect(deletesOf(f, "em-1")).toBe(1);
      await endLeg(f, inbound1.channel);
      await settled(f);
      expect(deletesOf(f, "em-1")).toBe(1);
      expect(f.bridgeMembers.size).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it("still finds the oldest lost request when its channel shows up last", async () => {
    const f = createReusedEmHttpFixture({ paired: false });
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      const em1Time = f.getCall1EmTime();
      await endLeg(f, inbound1.channel);
      const inbound2 = f.makeInbound("chan-1");
      inbound2.channel.name = "PJSIP/carrier-trunk-00000002";
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      // Call 2's own channel fits both requests, em-1 only the first one.
      await f.fireAri(
        f.makeEmStart("em-2", "conn-em-2", "session-1", f.getCall2EmTime()),
      );
      await endLeg(f, inbound2.channel);
      const inbound3 = f.makeInbound("chan-1");
      inbound3.channel.name = "PJSIP/carrier-trunk-00000003";
      await f.fireAri(inbound3);
      await f.waitForCreateCount(3);
      for (const call of [1, 2]) {
        f.createGates[call - 1]!.reject(new Error("HTTP response lost"));
        await flushAsync();
      }
      await f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time));
      await f.waitForCondition(() => f.pbxMedia.size === 0);
      await endLeg(f, inbound3.channel);
      f.createGates[2]!.reject(new Error("Call 3 HTTP aborted"));
      await settled(f);
      expect(deletesOf(f, "em-1")).toBe(1);
      expect(deletesOf(f, "em-2")).toBe(1);
      expect(f.cleanupFailedEvents).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  });

  it("hangs up Call 1's em-1 when it ends, also after a redelivered StasisStart that came once another call held the session", async () => {
    const f = createReusedEmHttpFixture({
      paired: true,
      sessionOf: () => "session-1",
    });
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      const em1Start = f.makeEmStart(
        "em-1",
        "conn-em-1",
        "session-1",
        f.getCall1EmTime(),
      );
      await f.fireAri(em1Start);
      respondEm(f, 1, "em-1", f.getCall1EmTime());
      await f.waitForMediaSocket(1);
      f.sendMediaStart(0, "conn-em-1");
      await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);

      const inbound2 = f.makeInbound("chan-2");
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      await f.fireAri(em1Start);
      expect(deletesOf(f, "em-1")).toBe(0);
      await endLeg(f, inbound1.channel);
      await f.waitForCondition(() => !f.pbxMedia.has("em-1"));
      expect(deletesOf(f, "em-1")).toBe(1);

      const em2Time = f.nextIso(1);
      await f.fireAri(f.makeEmStart("em-2", "conn-em-2", "session-1", em2Time));
      respondEm(f, 2, "em-2", em2Time);
      await f.waitForMediaSocket(2);
      f.sendMediaStart(1, "conn-em-2");
      await f.waitForCondition(() => f.mediaAttachedEvents.length === 2);
      expect(secondFrameIsSent(f, "session-1")).toBe(true);
      await endLeg(f, inbound2.channel);
      await settled(f);
      expect(f.pbxMedia.size).toBe(0);
      expect(f.bridgeMembers.size).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  // Codex2 reopen on 21434dbde8: a missing creation time or a used id proves nothing about a channel
  const emLeg = (call: number, creationtime?: string): AriChannel => ({
    id: "em-1",
    name: `WebSocket/conn-em-${call}/1`,
    ...(creationtime === undefined ? {} : { creationtime }),
  });
  const attachCall = async (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    call: 1 | 2,
    creationtime: string | undefined,
  ) => {
    const sockets = f.mediaSockets.length;
    const attached = f.mediaAttachedEvents.length;
    const start = f.makeEmStart(
      "em-1",
      `conn-em-${call}`,
      `session-${call}`,
      creationtime ?? "",
    );
    start.channel = emLeg(call, creationtime);
    await f.fireAri(start);
    respondEm(f, call, "em-1", creationtime);
    await f.waitForMediaSocket(sockets + 1);
    f.sendMediaStart(sockets, `conn-em-${call}`);
    await f.waitForCondition(() => f.mediaAttachedEvents.length > attached);
    await f.waitForCondition(
      () => f.native.bridge.get(`session-${call}`) !== undefined,
    );
  };

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        ["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const
      ).flatMap((termType) =>
        (
          [
            "events_first",
            "events_first_bridge_refuses",
            "end_first_then_start",
            "end_only_first",
            "response_first",
            "response_first_untimed_end",
            "timed_response_first_untimed_end",
          ] as const
        ).flatMap((order) =>
          ([true, false] as const).map((pbxKnows) => ({
            paired,
            termType,
            order,
            pbxKnows,
          })),
        ),
      ),
    ),
  )(
    "never bridges em-1 after it ended when a message had no creation time (paired=$paired, $termType, $order, PBX tells the time: $pbxKnows)",
    async ({ paired, termType, order, pbxKnows }) => {
      const asked: string[] = [];
      let held: AriChannel | undefined;
      const f = createReusedEmHttpFixture({
        paired,
        beforeAddChannel: (_bridgeId, channelId) => {
          if (channelId === "em-1") asked.push(channelId);
          if (channelId === "em-1" && order === "events_first_bridge_refuses")
            throw new Error("bridge refused em-1");
        },
        handleGetChannel: (channelId) =>
          channelId === "em-1" && held ? f.jsonResponse(200, held) : undefined,
        handleDeleteChannel: (channelId) => {
          if (channelId === "em-1") held = undefined;
          return undefined;
        },
      });
      try {
        await f.fireAri(f.makeInbound("chan-1"));
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        held = emLeg(1, pbxKnows ? em1Time : undefined);
        const end = async (channel: AriChannel) => {
          if (termType === "ChannelDestroyed") held = undefined;
          await endLeg(f, channel, termType);
        };
        const start = f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time);
        const responseFirst = order.includes("response_first");
        if (responseFirst) {
          respondEm(
            f,
            1,
            "em-1",
            order.startsWith("timed") ? em1Time : undefined,
          );
          await f.waitForMediaSocket(1);
          await end(emLeg(1, order === "response_first" ? em1Time : undefined));
        } else {
          if (order.startsWith("events_first")) await f.fireAri(start);
          await end(start.channel);
          if (order === "end_first_then_start") await f.fireAri(start);
          respondEm(f, 1, "em-1", undefined);
        }
        await settled(f);
        expect(asked).toEqual([]);
        expect(f.mediaAttachedEvents).toEqual([]);
        expect(f.mediaSockets).toHaveLength(responseFirst ? 1 : 0);
        expect(f.rejectedEvents).toContainEqual(
          expect.objectContaining({ reason: "media_setup_failed" }),
        );
        expect(deletesOf(f, "em-1")).toBe(
          termType === "ChannelDestroyed" ? 0 : 1,
        );
        expect(f.bridgeMembers.size).toBe(0);
        if (responseFirst) {
          await f.fireAri(start);
          await settled(f);
          expect(asked).toEqual([]);
          expect(deletesOf(f, "em-1")).toBeLessThanOrEqual(1);
        }
        expect(held).toBeUndefined();
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        ["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const
      ).flatMap((termType) =>
        (["events_first", "response_first"] as const).flatMap((order) =>
          (
            [
              "none",
              "before_carrier",
              "before_carrier_pbx_silent",
              "same_name_shortly_before",
              "other_name",
              "other_node",
            ] as const
          ).map((end) => ({ paired, termType, order, end })),
        ),
      ),
    ),
  )(
    "still bridges em-1 when its response had no creation time and only another channel ended (paired=$paired, $termType, $order, $end)",
    async ({ paired, termType, order, end }) => {
      const f = createReusedEmHttpFixture({ paired });
      try {
        const longAgo = new Date(Date.now() - 5_000).toISOString();
        await f.fireAri(f.makeInbound("chan-1"));
        await new Promise((resolve) => setTimeout(resolve, 5));
        await f.waitForCreateCount(1);
        const shortlyBefore = f.nextIso(1);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const em1Time = f.nextIso(1);
        f.pbxMedia.set(
          "em-1",
          emLeg(1, end === "before_carrier_pbx_silent" ? undefined : em1Time),
        );
        const start = f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time);
        const endOther = async () => {
          if (end === "none") return;
          await f.fireAri({
            type: termType,
            application: "drts-voice",
            channel:
              end === "other_name"
                ? emLeg(9, shortlyBefore)
                : emLeg(
                    1,
                    end.startsWith("before_carrier")
                      ? longAgo
                      : end === "other_node"
                        ? em1Time
                        : shortlyBefore,
                  ),
            cause: 16,
            asterisk_id: end === "other_node" ? "node-other" : "node-1",
            timestamp: f.nextIso(1),
          });
        };
        if (order === "events_first") {
          await f.fireAri(start);
          await endOther();
          respondEm(f, 1, "em-1", undefined);
          await f.waitForMediaSocket(1);
        } else {
          respondEm(f, 1, "em-1", undefined);
          await f.waitForMediaSocket(1);
          await endOther();
          await f.fireAri(start);
        }
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(
          () => f.native.bridge.get("session-1") !== undefined,
        );
        expect(f.rejectedEvents).toEqual([]);
        expect(secondFrameIsSent(f, "session-1")).toBe(true);
        expect(f.addEmCounts).toEqual(new Map([[f.callBridgeIds.get(1)!, 1]]));
        expect(deletesOf(f, "em-1")).toBe(0);

        await endLeg(f, start.channel);
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          ),
        ).toBe(false);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "attached_untimed",
          "untimed_response_only",
          "untimed_start_only",
        ] as const
      ).flatMap((call1) =>
        (["call_2_first", "call_1_first"] as const).map((ends) => ({
          paired,
          call1,
          ends,
        })),
      ),
    ),
  )(
    "hangs up Call 2's em-1 once while Call 1 lists that id without a creation time (paired=$paired, Call 1 $call1, $ends)",
    async ({ paired, call1, ends }) => {
      let held: AriChannel | undefined;
      const f = createReusedEmHttpFixture({
        paired,
        handleGetChannel: (channelId) =>
          channelId === "em-1" && held ? f.jsonResponse(200, held) : undefined,
        handleDeleteChannel: (channelId) => {
          if (channelId === "em-1") held = undefined;
          return undefined;
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        // PBX never tells when it created Call 1's leg.
        held = emLeg(1);
        if (call1 === "attached_untimed") {
          await attachCall(f, 1, undefined);
          f.mediaSockets[0]!.fire("close", { code: 1006 });
        } else if (call1 === "untimed_response_only") {
          respondEm(f, 1, "em-1", undefined);
          await f.waitForMediaSocket(1);
        } else {
          await f.fireAri({
            ...f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
            channel: emLeg(1),
          });
        }
        held = undefined;
        await reconnectAri(f);

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        held = emLeg(2, f.getCall2EmTime());
        await attachCall(f, 2, f.getCall2EmTime());
        expect(secondFrameIsSent(f, "session-2")).toBe(true);

        const ending =
          ends === "call_2_first" ? [inbound2, inbound1] : [inbound1, inbound2];
        for (const [at, inbound] of ending.entries()) {
          await endLeg(f, inbound.channel);
          await f.waitForCondition(() =>
            f.requests.includes(`DELETE /ari/channels/${inbound.channel.id}`),
          );
          if (at === 0 && ends === "call_1_first") {
            expect(held?.name).toBe("WebSocket/conn-em-2/1");
            expect(secondFrameIsSent(f, "session-2")).toBe(true);
          }
        }
        if (call1 === "untimed_start_only") respondEm(f, 1, "em-1", em1Time);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(held).toBeUndefined();
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.cleanupFailedEvents).toEqual([]);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["setup", "attached"] as const).flatMap((stage) =>
        ([true, false] as const).flatMap((withTime) =>
          (
            [
              "call_2_has_the_id",
              "still_there",
              "unreadable",
              "hangup_refused",
              "ends_meanwhile",
              "ends_during_hangup",
            ] as const
          ).map((pbx) => ({ paired, stage, withTime, pbx })),
        ),
      ),
    ),
  )(
    "rejects Call 1's leg that names another session but only hangs up that very leg (paired=$paired, $stage, response with creation time: $withTime, $pbx)",
    async ({ paired, stage, withTime, pbx }) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let held: AriChannel | undefined;
      let busy = false;
      let onRead: (() => Promise<void>) | undefined;
      const deletion = deferredWithReject<void>();
      const f = createReusedEmHttpFixture({
        paired,
        handleGetChannel: async (channelId) => {
          if (channelId !== "em-1") return undefined;
          if (busy && pbx === "unreadable")
            return f.jsonResponse(503, { message: "busy" });
          const answer = held && f.jsonResponse(200, held);
          await onRead?.();
          return answer;
        },
        handleDeleteChannel: (channelId) => {
          if (channelId !== "em-1") return undefined;
          if (busy) return f.jsonResponse(503, { message: "busy" });
          if (pbx === "ends_during_hangup") {
            return deletion.promise.then(() => {
              held = undefined;
              return f.jsonResponse(204);
            });
          }
          held = undefined;
          return undefined;
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        held = emLeg(1, em1Time);
        const start = f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time);
        if (stage === "attached") await f.fireAri(start);
        respondEm(f, 1, "em-1", withTime ? em1Time : undefined);
        await f.waitForMediaSocket(1);
        if (stage === "attached") {
          f.sendMediaStart(0, "conn-em-1");
          await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        }
        const wrong = {
          ...f.makeEmStart(
            "em-1",
            "conn-em-1",
            "session-OTHER-TENANT",
            em1Time,
          ),
        };
        const rejected = () =>
          f.rejectedEvents.filter(
            (e) =>
              e.channelId === "em-1" &&
              e.reason === "stale_external_media_correlation",
          ).length;

        if (pbx === "call_2_has_the_id") {
          const inbound2 = f.makeInbound("chan-2");
          await f.fireAri(inbound2);
          await f.waitForCreateCount(2);
          held = emLeg(2, f.getCall2EmTime());
          await f.fireAri(wrong);
          await flushAsync();
          expect(rejected()).toBe(1);
          expect(deletesOf(f, "em-1")).toBe(0);
          expect(held?.name).toBe("WebSocket/conn-em-2/1");
          await attachCall(f, 2, f.getCall2EmTime());
          expect(secondFrameIsSent(f, "session-2")).toBe(true);
          // Call 1 has no media leg left. It must not wait for one.
          if (stage === "setup") {
            await f.waitForCondition(
              () => f.gateway.controller.activeCarrierCalls === 1,
            );
          }
          await endLeg(f, inbound1.channel);
          await f.waitForCondition(() =>
            f.requests.includes("DELETE /ari/channels/chan-1"),
          );
          expect(deletesOf(f, "em-1")).toBe(0);
          expect(secondFrameIsSent(f, "session-2")).toBe(true);
          await endLeg(f, inbound2.channel);
          await settled(f);
          expect(deletesOf(f, "em-1")).toBe(1);
        } else if (pbx === "still_there") {
          await f.fireAri(wrong);
          await f.waitForCondition(() => held === undefined);
          expect(rejected()).toBe(1);
          await endLeg(f, start.channel);
          await endLeg(f, start.channel, "ChannelDestroyed");
          await endLeg(f, inbound1.channel);
          await settled(f);
          expect(deletesOf(f, "em-1")).toBe(1);
        } else if (pbx === "ends_meanwhile") {
          onRead = async () => {
            onRead = undefined;
            await endLeg(f, start.channel);
            await endLeg(f, inbound1.channel);
          };
          await f.fireAri(wrong);
          await settled(f);
          expect(rejected()).toBe(1);
          expect(deletesOf(f, "em-1")).toBe(1);
        } else if (pbx === "ends_during_hangup") {
          await f.fireAri(wrong);
          await f.waitForCondition(() => deletesOf(f, "em-1") === 1);
          await endLeg(f, start.channel);
          await endLeg(f, inbound1.channel);
          await f.waitForCondition(() =>
            f.requests.includes("DELETE /ari/channels/chan-1"),
          );
          deletion.resolve();
          await settled(f);
          expect(deletesOf(f, "em-1")).toBe(1);
        } else {
          busy = true;
          await f.fireAri(wrong);
          await f.waitForCondition(() =>
            f.cleanupFailedEvents.some((e) => e.exhausted === true),
          );
          expect(rejected()).toBe(1);
          expect(held?.name).toBe("WebSocket/conn-em-1/1");
          const refused = deletesOf(f, "em-1");
          expect(refused).toBe(pbx === "unreadable" ? 0 : 3);
          busy = false;
          // The rejected leg is never bridged. The call hangs it up when it ends.
          const bridged = [...f.addEmCounts.values()];
          await f.fireAri(start);
          await endLeg(f, inbound1.channel);
          await settled(f);
          expect([...f.addEmCounts.values()]).toEqual(bridged);
          expect(deletesOf(f, "em-1")).toBe(refused + 1);
        }
        expect(held).toBeUndefined();
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        deletion.resolve();
        warn.mockRestore();
        f.cleanup();
      }
    },
  );

  it.each(
    (["call_2_answered", "call_2_ended"] as const).flatMap((outcome) =>
      ([true, false] as const).map((timed) => ({ outcome, timed })),
    ),
  )(
    "keeps Call 1's leg whose StasisStart first claimed Call 2's session ($outcome, creation time known: $timed)",
    async ({ outcome, timed }) => {
      const f = createReusedEmHttpFixture({ paired: false });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const em1Time = timed ? f.nextIso(1) : undefined;
        const start = {
          ...f.makeEmStart("em-1", "conn-em-1", "session-2", em1Time ?? ""),
          channel: emLeg(1, em1Time),
        };
        await f.fireAri(start);
        respondEm(f, 1, "em-1", em1Time);
        await f.waitForMediaSocket(1);
        await f.fireAri({ ...start, args: ["session-1"] });
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(
          () => f.native.bridge.get("session-1") !== undefined,
        );

        if (outcome === "call_2_answered") {
          respondEm(f, 2, "em-2", f.nextIso(1));
          await f.waitForMediaSocket(2);
        }
        await endLeg(f, inbound2.channel);
        if (outcome === "call_2_ended") {
          f.createGates[1]!.reject(new AriHttpError(400, "refused"));
        }
        await f.waitForCondition(() =>
          f.requests.includes("DELETE /ari/channels/chan-2"),
        );
        expect(deletesOf(f, "em-1")).toBe(0);
        expect(secondFrameIsSent(f, "session-1")).toBe(true);

        await endLeg(f, inbound1.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    (
      ["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const
    ).flatMap((termType) =>
      ([true, false] as const).map((withTime) => ({ termType, withTime })),
    ),
  )(
    "ends Call 1's setup when its leg's end arrives after Call 2 got the id ($termType, Call 1 response with creation time: $withTime)",
    async ({ termType, withTime }) => {
      const f = createReusedEmHttpFixture({ paired: false });
      try {
        await f.fireAri(f.makeInbound("chan-1"));
        await f.waitForCreateCount(1);
        const em1 = emLeg(1, f.getCall1EmTime());
        respondEm(f, 1, "em-1", withTime ? em1.creationtime : undefined);
        await f.waitForMediaSocket(1);
        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const em2Time = f.getCall2EmTime();
        f.pbxMedia.set("em-1", emLeg(2, em2Time));
        await attachCall(f, 2, em2Time);

        await endLeg(f, em1, termType);
        await f.waitForCondition(
          () => f.gateway.controller.activeCarrierCalls === 1,
        );
        expect(deletesOf(f, "em-1")).toBe(0);
        expect(secondFrameIsSent(f, "session-2")).toBe(true);
        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(f.pbxMedia.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([
    "known_time_then_event_without",
    "unknown_time_then_event_with",
  ] as const)(
    "hangs up em-1 once when a redelivered StasisStart arrives during its hangup (%s)",
    async (times) => {
      let held: AriChannel | undefined;
      let answers = 0;
      const deletion = deferredWithReject<void>();
      const f = createReusedEmHttpFixture({
        paired: false,
        // PBX tells the creation time in its first answer at most.
        handleGetChannel: (channelId) =>
          channelId === "em-1" && held
            ? f.jsonResponse(
                200,
                answers++ === 0 && times === "known_time_then_event_without"
                  ? held
                  : emLeg(1),
              )
            : undefined,
        handleDeleteChannel: (channelId) =>
          channelId === "em-1"
            ? deletion.promise.then(() => f.jsonResponse(204))
            : undefined,
      });
      try {
        const inbound = f.makeInbound("chan-1");
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        held = emLeg(1, em1Time);
        respondEm(f, 1, "em-1", undefined);
        await f.waitForMediaSocket(1);
        await endLeg(f, inbound.channel);
        await f.waitForCondition(() => deletesOf(f, "em-1") === 1);
        await f.fireAri({
          ...f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
          channel: emLeg(
            1,
            times === "unknown_time_then_event_with" ? em1Time : undefined,
          ),
        });
        await flushAsync();
        await flushAsync();
        deletion.resolve();
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        deletion.resolve();
        f.cleanup();
      }
    },
  );

  it("bridges Call 2's em-1 by the creation time in its StasisStart when PBX cannot be read and Call 1 still lists the id", async () => {
    const f = createReusedEmHttpFixture({
      paired: false,
      handleGetChannel: (channelId) =>
        channelId === "em-1"
          ? f.jsonResponse(503, { message: "busy" })
          : undefined,
    });
    try {
      await f.fireAri(f.makeInbound("chan-1"));
      await f.waitForCreateCount(1);
      await attachCall(f, 1, f.getCall1EmTime());
      f.mediaSockets[0]!.fire("close", { code: 1006 });
      await f.fireAri(f.makeInbound("chan-2"));
      await f.waitForCreateCount(2);
      await f.fireAri(
        f.makeEmStart("em-1", "conn-em-2", "session-2", f.getCall2EmTime()),
      );
      respondEm(f, 2, "em-1", undefined);
      await f.waitForMediaSocket(2);
      f.sendMediaStart(1, "conn-em-2");
      await f.waitForCondition(
        () => f.native.bridge.get("session-2") !== undefined,
      );
      expect(secondFrameIsSent(f, "session-2")).toBe(true);
      expect(f.rejectedEvents).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  it.each(["older_first", "older_last"] as const)(
    "asks PBX which em-1 it is when two StasisStarts disagree and the response had no creation time (%s)",
    async (order) => {
      let held: AriChannel | undefined;
      const f = createReusedEmHttpFixture({
        paired: false,
        handleGetChannel: (channelId) =>
          channelId === "em-1" && held ? f.jsonResponse(200, held) : undefined,
        handleDeleteChannel: (channelId) => {
          if (channelId === "em-1") held = undefined;
          return undefined;
        },
      });
      try {
        const inbound = f.makeInbound("chan-1");
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const older = f.nextIso(1);
        const em1Time = f.nextIso(5);
        held = emLeg(1, em1Time);
        for (const time of order === "older_first"
          ? [older, em1Time]
          : [em1Time, older]) {
          await f.fireAri(
            f.makeEmStart("em-1", "conn-em-1", "session-1", time),
          );
        }
        respondEm(f, 1, "em-1", undefined);
        await f.waitForMediaSocket(1);
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(
          () => f.native.bridge.get("session-1") !== undefined,
        );
        expect(secondFrameIsSent(f, "session-1")).toBe(true);
        await endLeg(f, inbound.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(held).toBeUndefined();
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(["with", "without"] as const)(
    "keeps Call 2's em-1 in the bridge both calls of one session share when Call 1 ends (Call 1 response %s creation time)",
    async (time) => {
      let held: AriChannel | undefined;
      const f = createReusedEmHttpFixture({
        paired: false,
        sessionOf: () => "session-1",
        handleGetChannel: (channelId) =>
          channelId === "em-1" && held ? f.jsonResponse(200, held) : undefined,
        handleDeleteChannel: (channelId) => {
          if (channelId === "em-1") held = undefined;
          return undefined;
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const em1Time = time === "with" ? f.getCall1EmTime() : undefined;
        held = emLeg(1, em1Time);
        await attachCall(f, 1, em1Time);
        f.mediaSockets[0]!.fire("close", { code: 1006 });
        await reconnectAri(f);

        const inbound2 = f.makeInbound("chan-2");
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const em2Time = f.getCall2EmTime();
        held = emLeg(2, em2Time);
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-2", "session-1", em2Time),
        );
        respondEm(f, 2, "em-1", em2Time);
        await f.waitForMediaSocket(2);
        f.sendMediaStart(1, "conn-em-2");
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 2);
        const both = new Set(["chan-2", "em-1"]);
        expect(f.bridgeMembers.get("bridge-session-1")).toEqual(both);

        await endLeg(f, inbound1.channel);
        await f.waitForCondition(() =>
          f.requests.includes("DELETE /ari/channels/chan-1"),
        );
        expect(f.bridgeMembers.get("bridge-session-1")).toEqual(both);
        expect(held?.name).toBe("WebSocket/conn-em-2/1");
        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it("hangs up Call 1's em-1 although a newer em-1 exists on another node", async () => {
    let held: AriChannel | undefined;
    let caller2: AriChannel | undefined;
    const f = createReusedEmHttpFixture({
      paired: false,
      handleGetChannel: (channelId) => {
        const channel =
          channelId === "em-1"
            ? held
            : channelId === "chan-2"
              ? caller2
              : undefined;
        return channel && f.jsonResponse(200, channel);
      },
      handleDeleteChannel: (channelId) => {
        if (channelId === "em-1") held = undefined;
        return undefined;
      },
    });
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      held = emLeg(1, f.getCall1EmTime());
      await attachCall(f, 1, f.getCall1EmTime());
      const inbound2 = {
        ...f.makeInbound("chan-2"),
        asterisk_id: "node-other",
      };
      caller2 = inbound2.channel;
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      // ARI answers for the node that was asked.
      const onNode1 = held;
      held = emLeg(2, f.getCall2EmTime());
      respondEm(f, 2, "em-1", f.getCall2EmTime());
      await f.waitForMediaSocket(2);

      held = onNode1;
      await endLeg(f, inbound1.channel);
      await f.waitForCondition(() => held === undefined);
      expect(deletesOf(f, "em-1")).toBe(1);
      await f.fireAri({
        type: "StasisEnd",
        application: "drts-voice",
        channel: inbound2.channel,
        asterisk_id: "node-other",
        timestamp: f.nextIso(1),
      });
      await settled(f);
      expect(deletesOf(f, "em-1")).toBe(1);
      expect(f.bridgeMembers.size).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  // Codex2 reopen on ebcd766a94: PBX can give the id of an ended channel to a channel of any kind
  const pbxHolds = () => {
    const held = new Map<string, AriChannel>();
    let readable = true;
    return {
      held,
      setReadable: (value: boolean) => {
        readable = value;
      },
      options: {
        handleGetChannel: (channelId: string) => {
          if (!readable) return Response.json({}, { status: 503 });
          const channel = held.get(channelId);
          return channel
            ? Response.json(channel)
            : Response.json({ message: "Channel not found" }, { status: 404 });
        },
        handleDeleteChannel: (channelId: string) =>
          new Response(null, { status: held.delete(channelId) ? 204 : 404 }),
      },
    };
  };
  type HeldPbx = Omit<ReturnType<typeof pbxHolds>, "options">;
  const mediaLeg = (
    call: 1 | 2,
    id: string,
    creationtime?: string,
  ): AriChannel => ({ ...emLeg(call, creationtime), id });
  const addsTo = (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    asked: string[],
    call: 1 | 2,
    id: string,
  ) => asked.filter((entry) => entry === `${f.callBridgeIds.get(call)} ${id}`);
  /** Call 2 completes its media under `id`. */
  const attachCall2 = async (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    pbx: HeldPbx,
    id: string,
    stage: "start_only" | "response_only" | "attached" = "attached",
  ) => {
    const em2Time = f.getCall2EmTime();
    pbx.held.set(id, mediaLeg(2, id, em2Time));
    const sockets = f.mediaSockets.length;
    const start = f.makeEmStart(id, "conn-em-2", "session-2", em2Time);
    const finish = async (from: typeof stage) => {
      if (from === "response_only") await f.fireAri(start);
      else respondEm(f, 2, id, em2Time);
      await f.waitForMediaSocket(sockets + 1);
      f.sendMediaStart(sockets, "conn-em-2");
      await f.waitForCondition(
        () => f.native.bridge.get("session-2") !== undefined,
      );
    };
    if (stage !== "response_only") await f.fireAri(start);
    if (stage === "response_only") {
      respondEm(f, 2, id, em2Time);
      await f.waitForMediaSocket(sockets + 1);
    }
    if (stage === "attached") await finish("start_only");
    return { finish: () => finish(stage) };
  };

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["absent", "another_channel", "same_channel"] as const).flatMap((pbx) =>
        (["start_first", "response_first", "no_start"] as const).flatMap(
          (order) =>
            ([true, false] as const).map((timed) => ({
              paired,
              pbx,
              order,
              timed,
            })),
        ),
      ),
    ),
  )(
    "opens a socket and a bridge for em-1 only if PBX still has it when its end event was lost (paired=$paired, PBX: $pbx, $order, response with creation time: $timed)",
    async ({ paired, pbx: holder, order, timed }) => {
      const pbx = pbxHolds();
      const asked: string[] = [];
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
      });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        const start = {
          ...f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
          channel: emLeg(1, order === "start_first" ? undefined : em1Time),
        };
        if (order === "start_first") await f.fireAri(start);
        if (paired) await reconnectAri(f);
        if (holder !== "absent") {
          pbx.held.set(
            "em-1",
            holder === "same_channel"
              ? emLeg(1, em1Time)
              : emLeg(2, f.nextIso(1)),
          );
        }
        const other = holder === "another_channel" && pbx.held.get("em-1");
        respondEm(f, 1, "em-1", timed ? em1Time : undefined);
        if (holder === "same_channel") {
          await f.waitForMediaSocket(1);
          if (order === "response_first") await f.fireAri(start);
          if (order !== "no_start") {
            f.sendMediaStart(0, "conn-em-1");
            await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
          }
          expect(addsTo(f, asked, 1, "em-1")).toHaveLength(
            order === "no_start" ? 0 : 1,
          );
          expect(f.rejectedEvents).toEqual([]);
          await endLeg(f, inbound.channel);
          await settled(f);
          expect(deletesOf(f, "em-1")).toBe(1);
        } else {
          await settled(f);
          if (order === "response_first") await f.fireAri(start);
          await settled(f);
          expect(f.mediaSockets).toHaveLength(0);
          expect(addsTo(f, asked, 1, "em-1")).toEqual([]);
          expect(f.mediaAttachedEvents).toEqual([]);
          expect(f.rejectedEvents).toContainEqual(
            expect.objectContaining({ reason: "media_setup_failed" }),
          );
          expect(deletesOf(f, "em-1")).toBe(0);
          if (other) expect(pbx.held.get("em-1")).toBe(other);
        }
        // The caller itself is still there, so it is hung up.
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.cleanupFailedEvents).toEqual([]);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "call_2_live",
          "call_2_live_unreadable",
          "call_2_ended",
          "call_2_ended_unreadable",
        ] as const
      ).flatMap((state) =>
        ([true, false] as const).flatMap((timed) =>
          ([true, false] as const).map((started) => ({
            paired,
            state,
            timed,
            started,
          })),
        ),
      ),
    ),
  )(
    "never bridges em-1 for Call 1 after PBX gave that id to the caller of Call 2 (paired=$paired, $state, response with creation time: $timed, StasisStart: $started)",
    async ({ paired, state, timed, started }) => {
      const ended = state.startsWith("call_2_ended");
      const pbx = pbxHolds();
      const asked: string[] = [];
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound1.channel);
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        if (started) {
          await f.fireAri(
            f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
          );
        }
        await reconnectAri(f);

        const inbound2 = f.makeInbound("chan-2");
        inbound2.channel = { ...inbound2.channel, id: "em-1" };
        pbx.held.set("em-1", inbound2.channel);
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        await attachCall2(f, pbx, "em-2");
        if (ended) {
          pbx.held.delete("em-1");
          await endLeg(f, inbound2.channel);
          await endLeg(f, inbound2.channel, "ChannelDestroyed");
          await f.waitForCondition(
            () => f.gateway.controller.activeCarrierCalls === 1,
          );
        }
        pbx.setReadable(!state.endsWith("unreadable"));

        respondEm(f, 1, "em-1", timed ? em1Time : undefined);
        await f.waitForCondition(
          () => f.gateway.controller.activeCarrierCalls === (ended ? 0 : 1),
        );
        expect(addsTo(f, asked, 1, "em-1")).toEqual([]);
        expect(f.mediaSockets).toHaveLength(1);
        expect(f.mediaAttachedEvents).toHaveLength(1);
        pbx.setReadable(true);
        expect(deletesOf(f, "em-1")).toBe(0);
        if (!ended) {
          expect(secondFrameIsSent(f, "session-2")).toBe(true);
          await endLeg(f, inbound2.channel);
        }
        await settled(f);
        // Only the end of Call 2 hangs up its caller.
        expect(deletesOf(f, "em-1")).toBe(ended ? 0 : 1);
        expect(deletesOf(f, "em-2")).toBe(1);
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it("ends the caller em-1 when PBX destroyed it while Call 1 still lists that id as its media leg", async () => {
    const pbx = pbxHolds();
    const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
    try {
      const inbound1 = f.makeInbound("chan-1");
      pbx.held.set("chan-1", inbound1.channel);
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      pbx.held.set("em-1", emLeg(1, f.getCall1EmTime()));
      await attachCall(f, 1, f.getCall1EmTime());
      await reconnectAri(f);

      const inbound2 = f.makeInbound("chan-2");
      inbound2.channel = { ...inbound2.channel, id: "em-1" };
      pbx.held.set("em-1", inbound2.channel);
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      pbx.held.delete("em-1");
      await endLeg(f, inbound2.channel, "ChannelDestroyed");
      await f.waitForCondition(
        () => f.gateway.controller.activeCarrierCalls === 1,
      );
      f.createGates[1]!.reject(new AriHttpError(400, "caller gone"));
      await endLeg(f, inbound1.channel);
      await settled(f);
      expect(deletesOf(f, "em-1")).toBe(0);
      expect(pbx.held.size).toBe(0);
      expect(f.bridgeMembers.size).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["after_start", "after_response", "after_media_start"] as const).flatMap(
        (when) =>
          (
            [
              "stale",
              "stale_untimed_start",
              "stale_unreadable",
              "without_any_time",
              "real",
            ] as const
          ).flatMap((end) =>
            ([true, false] as const).map((timed) => ({
              paired,
              when,
              end,
              timed,
            })),
          ),
      ),
    ),
  )(
    "judges a ChannelDestroyed without a creation time by when PBX sent it (paired=$paired, $when, $end, response with creation time: $timed)",
    async ({ paired, when, end, timed }) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const pbx = pbxHolds();
      const asked: string[] = [];
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
      });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        pbx.held.set("em-1", emLeg(1, em1Time));
        const isStale = end.startsWith("stale");
        if (end === "stale_unreadable") pbx.setReadable(false);
        const destroyed = async () => {
          if (end === "real") pbx.held.delete("em-1");
          await f.fireAri({
            type: "ChannelDestroyed",
            application: "drts-voice",
            channel: emLeg(1),
            cause: 16,
            asterisk_id: "node-1",
            ...(end === "without_any_time"
              ? {}
              : {
                  timestamp: isStale
                    ? new Date(
                        Date.parse(inbound.channel.creationtime!) - 1_000,
                      ).toISOString()
                    : f.nextIso(1),
                }),
          });
        };
        const start = f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time);
        if (end === "stale_untimed_start") start.channel = emLeg(1);
        const steps = [
          async () => {
            if (when !== "after_response") await f.fireAri(start);
            if (when === "after_start") await destroyed();
          },
          async () => {
            respondEm(f, 1, "em-1", timed ? em1Time : undefined);
            if (when !== "after_start" || isStale)
              await f.waitForMediaSocket(1);
            if (when === "after_response") {
              await destroyed();
              await f.fireAri(start);
            }
          },
          async () => {
            if (when !== "after_media_start" && !isStale) return;
            f.sendMediaStart(0, "conn-em-1");
            await f.waitForCondition(
              () => f.native.bridge.get("session-1") !== undefined,
            );
            if (when === "after_media_start") await destroyed();
          },
        ];
        for (const step of steps) await step();
        if (isStale) {
          expect(f.rejectedEvents).toEqual([]);
          expect(secondFrameIsSent(f, "session-1")).toBe(true);
          expect(addsTo(f, asked, 1, "em-1")).toHaveLength(1);
          pbx.setReadable(true);
        } else {
          expect(
            f.gateway.controller.isMediaConnectionCurrent(
              "session-1",
              "conn-em-1",
            ),
          ).toBe(false);
        }
        await endLeg(f, inbound.channel);
        await settled(f);
        // Without any time PBX is asked before the leg counts as gone.
        expect(deletesOf(f, "em-1")).toBe(end === "real" ? 0 : 1);
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.cleanupFailedEvents).toEqual([]);
      } finally {
        warn.mockRestore();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        ["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const
      ).flatMap((endType) =>
        (["start_only", "response_only", "attached"] as const).flatMap(
          (stage) =>
            (["reused", "reused_unreadable", "caller_still_there"] as const)
              // PBX no longer has a caller it destroyed.
              .filter(
                (pbxSays) =>
                  pbxSays !== "caller_still_there" ||
                  endType !== "ChannelDestroyed",
              )
              .map((pbxSays) => ({ paired, endType, stage, pbxSays })),
        ),
      ),
    ),
  )(
    "does not hang up Call 2's media leg that got the id of Call 1's caller (paired=$paired, $endType, $stage, $pbxSays)",
    async ({ paired, endType, stage, pbxSays }) => {
      const pbx = pbxHolds();
      const removal = deferredWithReject<void>();
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeRemoveChannel: (_bridgeId, channelId) =>
          channelId === "chan-1" ? removal.promise : undefined,
      });
      const reused = pbxSays !== "caller_still_there";
      const media2 = reused ? "chan-1" : "em-2";
      try {
        const inbound1 = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound1.channel);
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        pbx.held.set("em-1", emLeg(1, f.getCall1EmTime()));
        await attachCall(f, 1, f.getCall1EmTime());

        if (reused) pbx.held.delete("chan-1");
        await endLeg(f, inbound1.channel, endType);
        if (endType === "ChannelDestroyed") await endLeg(f, inbound1.channel);
        await f.waitForCondition(() =>
          f.requests.some((request) => request.endsWith("/removeChannel")),
        );
        const inbound2 = f.makeInbound("chan-2");
        pbx.held.set("chan-2", inbound2.channel);
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        const call2 = await attachCall2(f, pbx, media2, stage);
        const leg2 = pbx.held.get(media2);

        pbx.setReadable(pbxSays !== "reused_unreadable");
        removal.resolve();
        await f.waitForCondition(() =>
          f.endedEvents.some((event) => event.channelId === "chan-1"),
        );
        pbx.setReadable(true);
        expect(deletesOf(f, "chan-1")).toBe(reused ? 0 : 1);
        expect(pbx.held.get(media2)).toBe(leg2);
        if (stage !== "attached") await call2.finish();
        expect(secondFrameIsSent(f, "session-2")).toBe(true);

        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, media2)).toBe(1);
        expect(deletesOf(f, "chan-2")).toBe(1);
        if (pbxSays !== "reused_unreadable")
          expect([...pbx.held.keys()]).toEqual([]);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        removal.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["chan-1", "em-1"] as const).flatMap((id) =>
        (["destroyed_event", "media_start", "media_response"] as const).flatMap(
          (news) =>
            ([true, false] as const).map((timed) => ({
              paired,
              id,
              news,
              timed,
            })),
        ),
      ),
    ),
  )(
    "asks PBX again before it hangs up $id of Call 1 when Call 2's media leg got that id while the answer was on its way (paired=$paired, $news, Call 2's leg with creation time: $timed)",
    async ({ paired, id, news, timed }) => {
      const pbx = pbxHolds();
      const answer = deferredWithReject<void>();
      let asked: "not_yet" | "next" | "waiting" = "not_yet";
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: async (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          if (channelId === id && asked === "next") {
            asked = "waiting";
            await answer.promise;
          }
          return held;
        },
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound1.channel);
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        pbx.held.set("em-1", emLeg(1, f.getCall1EmTime()));
        await attachCall(f, 1, f.getCall1EmTime());
        const inbound2 = f.makeInbound("chan-2");
        pbx.held.set("chan-2", inbound2.channel);
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);

        asked = "next";
        await endLeg(f, inbound1.channel);
        await f.waitForCondition(() => asked === "waiting");
        const ended = pbx.held.get(id)!;
        const em2Time = f.getCall2EmTime();
        const leg2 = mediaLeg(2, id, timed ? em2Time : undefined);
        pbx.held.set(id, leg2);
        const start = {
          ...f.makeEmStart(id, "conn-em-2", "session-2", em2Time),
          channel: leg2,
        };
        const respond = () => respondEm(f, 2, id, leg2.creationtime);
        if (news === "destroyed_event") {
          await endLeg(f, ended, "ChannelDestroyed");
        } else if (news === "media_start") {
          await f.fireAri(start);
        } else {
          respond();
          await f.waitForMediaSocket(2);
        }
        answer.resolve();
        await f.waitForCondition(() =>
          f.endedEvents.some((event) => event.channelId === "chan-1"),
        );
        expect(deletesOf(f, id)).toBe(0);
        expect(pbx.held.get(id)).toBe(leg2);

        if (news !== "media_start") await f.fireAri(start);
        if (news !== "media_response") respond();
        await f.waitForMediaSocket(2);
        f.sendMediaStart(1, "conn-em-2");
        await f.waitForCondition(
          () => f.native.bridge.get("session-2") !== undefined,
        );
        expect(secondFrameIsSent(f, "session-2")).toBe(true);
        await endLeg(f, inbound2.channel);
        await settled(f);
        for (const channelId of ["chan-1", "em-1", "chan-2"]) {
          expect(deletesOf(f, channelId)).toBe(1);
        }
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.cleanupFailedEvents).toEqual([]);
      } finally {
        answer.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const).map(
        (endType) => ({ paired, endType }),
      ),
    ),
  )(
    "ends the setup of Call 2 when its media leg ends while Call 1 still lists that id as its caller (paired=$paired, $endType)",
    async ({ paired, endType }) => {
      const pbx = pbxHolds();
      const f = createReusedEmHttpFixture({ paired, ...pbx.options });
      try {
        const inbound1 = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound1.channel);
        await f.fireAri(inbound1);
        await f.waitForCreateCount(1);
        pbx.held.set("em-1", emLeg(1, f.getCall1EmTime()));
        await attachCall(f, 1, f.getCall1EmTime());
        await reconnectAri(f);

        const inbound2 = f.makeInbound("chan-2");
        pbx.held.set("chan-2", inbound2.channel);
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        await attachCall2(f, pbx, "chan-1", "response_only");
        const leg2 = pbx.held.get("chan-1")!;
        if (endType === "ChannelDestroyed") pbx.held.delete("chan-1");
        await endLeg(f, leg2, endType);
        await f.waitForCondition(() =>
          f.rejectedEvents.some(
            (event) =>
              // The rejection names the media leg.
              event.channelId === "chan-1" &&
              event.reason === "media_setup_failed",
          ),
        );
        // That end tells that PBX gave the id of Call 1's caller away, too.
        await f.waitForCondition(() => f.endedEvents.length === 1);
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          ),
        ).toBe(false);

        await endLeg(f, inbound1.channel);
        await settled(f);
        expect(deletesOf(f, "chan-1")).toBe(
          endType === "ChannelDestroyed" ? 0 : 1,
        );
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(deletesOf(f, "chan-2")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it("hangs up Call 1's caller when PBX cannot be read and only a media leg on another node has its id", async () => {
    const pbx = pbxHolds();
    const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
    try {
      const inbound1 = f.makeInbound("chan-1");
      pbx.held.set("chan-1", inbound1.channel);
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      pbx.held.set("em-1", emLeg(1, f.getCall1EmTime()));
      await attachCall(f, 1, f.getCall1EmTime());
      const inbound2 = { ...f.makeInbound("chan-2"), asterisk_id: "node-2" };
      pbx.held.set("chan-2", inbound2.channel);
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      await f.fireAri({
        ...f.makeEmStart(
          "chan-1",
          "conn-em-2",
          "session-2",
          f.getCall2EmTime(),
        ),
        asterisk_id: "node-2",
      });

      pbx.setReadable(false);
      await endLeg(f, inbound1.channel);
      await f.waitForCondition(() =>
        f.endedEvents.some((event) => event.channelId === "chan-1"),
      );
      expect(deletesOf(f, "chan-1")).toBe(1);
      expect(pbx.held.has("chan-1")).toBe(false);
      pbx.setReadable(true);
      f.createGates[1]!.reject(new AriHttpError(400, "refused"));
      await settled(f);
      expect(deletesOf(f, "chan-1")).toBe(1);
      expect(f.bridgeMembers.size).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it.each([
    { timed: true, leaves: "while PBX is asked" },
    { timed: true, leaves: "later" },
    { timed: false, leaves: "later" },
  ] as const)(
    "bridges a caller that got the id of an ended media leg only while its call goes on (creation time: $timed, caller leaves $leaves)",
    async ({ timed, leaves }) => {
      const pbx = pbxHolds();
      const added: string[] = [];
      const answer = deferredWithReject<void>();
      const hangup = deferredWithReject<void>();
      let asked: "not_yet" | "next" | "waiting" = "not_yet";
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        beforeAddChannel: (_bridgeId, id) => added.push(id),
        handleGetChannel: async (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          if (channelId === "chan-1" && asked === "next") {
            asked = "waiting";
            await answer.promise;
          }
          return held;
        },
        handleDeleteChannel: async (channelId) => {
          // PBX still lists the caller until its hangup is through.
          if (asked === "waiting" && leaves !== "later") await hangup.promise;
          return pbx.options.handleDeleteChannel(channelId);
        },
      });
      try {
        // Call 2 comes first here. Its media leg has the id chan-1.
        const inbound2 = f.makeInbound("chan-2");
        pbx.held.set("chan-2", inbound2.channel);
        await f.fireAri(inbound2);
        await f.waitForCreateCount(1);
        const leg = mediaLeg(2, "chan-1", f.getCall1EmTime());
        pbx.held.set("chan-1", leg);
        f.createGates[0]!.resolve({
          ...leg,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
        });
        await f.waitForMediaSocket(1);
        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, "chan-1")).toBe(1);

        asked = "next";
        const inbound1 = f.makeInbound("chan-1");
        pbx.held.set("chan-1", { ...inbound1.channel });
        if (!timed) delete inbound1.channel.creationtime;
        await f.fireAri(inbound1);
        await f.waitForCondition(() => asked === "waiting");
        if (leaves === "later") {
          answer.resolve();
          await f.waitForCreateCount(2);
          expect(added.filter((id) => id === "chan-1")).toHaveLength(1);
          // What PBX told about the caller must not hide that it ends.
          await endLeg(f, inbound1.channel);
          await f.waitForCondition(() =>
            f.endedEvents.some((event) => event.channelId === "chan-1"),
          );
          f.createGates[1]!.reject(new AriHttpError(400, "refused"));
        } else {
          await endLeg(f, inbound1.channel);
          await f.waitForCondition(() => deletesOf(f, "chan-1") === 2);
          answer.resolve();
          await flushAsync();
          await flushAsync();
          expect(added).not.toContain("chan-1");
          hangup.resolve();
        }
        await settled(f);
        expect(f.gateway.controller.activeCarrierCalls).toBe(0);
        expect(deletesOf(f, "chan-1")).toBe(2);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        answer.resolve();
        hangup.resolve();
        f.cleanup();
      }
    },
  );

  it("does not hang up Call 2's media leg that got the id of a caller refused after the earlier call was cleaned up", async () => {
    const pbx = pbxHolds();
    const removal = deferredWithReject<void>();
    const f = createReusedEmHttpFixture({
      paired: false,
      ...pbx.options,
      beforeRemoveChannel: (_bridgeId, channelId) =>
        channelId === "chan-1" ? removal.promise : undefined,
    });
    try {
      const inbound1 = f.makeInbound("chan-1");
      pbx.held.set("chan-1", inbound1.channel);
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      pbx.held.set("em-1", emLeg(1, f.getCall1EmTime()));
      await attachCall(f, 1, f.getCall1EmTime());
      const inbound2 = f.makeInbound("chan-2");
      pbx.held.set("chan-2", inbound2.channel);
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);

      pbx.held.delete("chan-1");
      await endLeg(f, inbound1.channel, "ChannelDestroyed");
      const refused = f.makeInbound("chan-1");
      refused.channel.name = "PJSIP/carrier-trunk-00000003";
      refused.args = ["", ""];
      await f.fireAri(refused);
      await f.waitForCondition(() =>
        f.requests.some((request) => request.endsWith("/removeChannel")),
      );
      // The refused caller hangs up by itself. Its end event is lost.
      pbx.held.set("chan-1", mediaLeg(2, "chan-1", f.nextIso(1)));
      const leg2 = pbx.held.get("chan-1")!;
      await f.fireAri(
        f.makeEmStart("chan-1", "conn-em-2", "session-2", leg2.creationtime!),
      );
      removal.resolve();
      await f.waitForCondition(() =>
        f.rejectedEvents.some((event) => event.reason === "missing_dnis"),
      );
      await flushAsync();
      await flushAsync();
      expect(deletesOf(f, "chan-1")).toBe(0);
      expect(pbx.held.get("chan-1")).toBe(leg2);

      respondEm(f, 2, "chan-1", leg2.creationtime);
      await f.waitForMediaSocket(2);
      await endLeg(f, inbound2.channel);
      await settled(f);
      expect(deletesOf(f, "chan-1")).toBe(1);
      expect(pbx.held.size).toBe(0);
      expect(f.bridgeMembers.size).toBe(0);
    } finally {
      removal.resolve();
      f.cleanup();
    }
  });

  it.each([true, false])(
    "neither opens a socket nor bridges em-1 that left Stasis while PBX was asked for it (paired=%s)",
    async (paired) => {
      const pbx = pbxHolds();
      const answer = deferredWithReject<void>();
      let asked = 0;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: async (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          if (channelId === "em-1" && ++asked === 1) await answer.promise;
          return held;
        },
      });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1 = emLeg(1, f.getCall1EmTime());
        pbx.held.set("em-1", em1);
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", em1.creationtime!),
        );
        respondEm(f, 1, "em-1", em1.creationtime);
        await f.waitForCondition(() => asked === 1);
        // The channel itself still exists, so PBX goes on naming it.
        await endLeg(f, em1);
        answer.resolve();
        await settled(f);
        expect(f.rejectedEvents).toContainEqual(
          expect.objectContaining({ reason: "media_setup_failed" }),
        );
        expect(f.mediaSockets).toHaveLength(0);
        expect(f.addEmCounts.size).toBe(0);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        answer.resolve();
        f.cleanup();
      }
    },
  );

  it("connects a call that re-enters its session while the request to destroy the earlier bridge is on its way", async () => {
    const f = createReusedEmHttpFixture({ paired: false });
    const destroyBridge = f.ari.destroyBridge.bind(f.ari);
    const sent = deferredWithReject<void>();
    const destroyed: string[] = [];
    f.ari.destroyBridge = async (bridgeId) => {
      destroyed.push(bridgeId);
      if (destroyed.length === 1) await sent.promise;
      return destroyBridge(bridgeId);
    };
    try {
      const inbound1 = f.makeInbound("chan-1");
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      await attachCall(f, 1, f.getCall1EmTime());
      await endLeg(f, inbound1.channel);
      await f.waitForCondition(() => destroyed.length === 1);
      const inbound2 = f.makeInbound("chan-1");
      inbound2.channel.name = "PJSIP/carrier-trunk-00000002";
      await f.fireAri(inbound2);
      sent.resolve();

      await f.waitForCreateCount(2);
      const em2Time = f.nextIso(1);
      f.createGates[1]!.resolve({
        ...mediaLeg(2, "em-2", em2Time),
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
      });
      await f.waitForMediaSocket(2);
      await f.fireAri(f.makeEmStart("em-2", "conn-em-2", "session-1", em2Time));
      f.sendMediaStart(1, "conn-em-2");
      await f.waitForCondition(() => f.mediaAttachedEvents.length === 2);
      expect([...f.bridgeMembers]).toEqual([
        ["bridge-session-1", new Set(["chan-1", "em-2"])],
      ]);
      expect(f.rejectedEvents).toEqual([]);
      await endLeg(f, inbound2.channel);
      await settled(f);
      expect(destroyed).toEqual(["bridge-session-1", "bridge-session-1"]);
      expect(f.bridgeMembers.size).toBe(0);
      expect(f.pbxMedia.size).toBe(0);
    } finally {
      sent.resolve();
      f.cleanup();
    }
  });

  it.each([[1, 2] as const, [2, 1] as const])(
    "connects a call that re-enters its session only after both requests to destroy the earlier bridge have ended (request %i first, then %i)",
    async (first, second) => {
      const f = createReusedEmHttpFixture({ paired: false });
      const createBridge = f.ari.createBridge.bind(f.ari);
      const destroyBridge = f.ari.destroyBridge.bind(f.ari);
      const created = deferredWithReject<void>();
      const sent = [deferredWithReject<void>(), deferredWithReject<void>()];
      let creations = 0;
      let destructions = 0;
      f.ari.createBridge = async (bridgeId) => {
        if (++creations === 1) await created.promise;
        return createBridge(bridgeId);
      };
      f.ari.destroyBridge = async (bridgeId) => {
        await sent[destructions++]?.promise;
        return destroyBridge(bridgeId);
      };
      const enter = async (n: number) => {
        const inbound = f.makeInbound("chan-1");
        inbound.channel.name = `PJSIP/carrier-trunk-0000000${n}`;
        await f.fireAri(inbound);
        return inbound;
      };
      try {
        // Call 1 ends while PBX creates its bridge. Call 2 gets it and ends
        // too. Then the answer for Call 1 arrives.
        const inbound1 = await enter(1);
        await f.waitForCondition(() => creations === 1);
        await endLeg(f, inbound1.channel);
        const inbound2 = await enter(2);
        await f.waitForCreateCount(1);
        await endLeg(f, inbound2.channel);
        await f.waitForCondition(() => destructions === 1);
        respondEm(f, 1, "em-1", f.nextIso(1));
        created.resolve();
        await f.waitForCondition(() => destructions === 2);

        sent[first - 1]!.resolve();
        await flushAsync();
        const inbound3 = await enter(3);
        await flushAsync();
        expect(creations).toBe(2);
        sent[second - 1]!.resolve();
        await f.waitForCreateCount(2);
        const em2Time = f.nextIso(1);
        f.createGates[1]!.resolve({
          ...mediaLeg(2, "em-2", em2Time),
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
        });
        await f.waitForMediaSocket(1);
        await f.fireAri(
          f.makeEmStart("em-2", "conn-em-2", "session-1", em2Time),
        );
        f.sendMediaStart(0, "conn-em-2");
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        expect([...f.bridgeMembers]).toEqual([
          ["bridge-session-1", new Set(["chan-1", "em-2"])],
        ]);
        expect(f.rejectedEvents).toEqual([]);
        await endLeg(f, inbound3.channel);
        await settled(f);
        expect(destructions).toBe(3);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        created.resolve();
        for (const request of sent) request.resolve();
        f.cleanup();
      }
    },
  );

  it("keeps Call 2's media leg in the bridge that both calls of one session use when it got the id of Call 1's caller", async () => {
    const pbx = pbxHolds();
    const f = createReusedEmHttpFixture({
      paired: false,
      ...pbx.options,
      sessionOf: () => "session-1",
    });
    try {
      const inbound1 = f.makeInbound("chan-1");
      pbx.held.set("chan-1", inbound1.channel);
      await f.fireAri(inbound1);
      await f.waitForCreateCount(1);
      pbx.held.set("em-1", emLeg(1, f.getCall1EmTime()));
      await attachCall(f, 1, f.getCall1EmTime());

      const inbound2 = f.makeInbound("chan-2");
      pbx.held.set("chan-2", inbound2.channel);
      await f.fireAri(inbound2);
      await f.waitForCreateCount(2);
      const em2Time = f.getCall2EmTime();
      pbx.held.set("chan-1", mediaLeg(2, "chan-1", em2Time));
      await f.fireAri(
        f.makeEmStart("chan-1", "conn-em-2", "session-1", em2Time),
      );
      respondEm(f, 2, "chan-1", em2Time);
      await f.waitForMediaSocket(2);
      f.sendMediaStart(1, "conn-em-2");
      await f.waitForCondition(() => f.mediaAttachedEvents.length === 2);

      await endLeg(f, inbound1.channel);
      await f.waitForCondition(() =>
        f.endedEvents.some((event) => event.channelId === "chan-1"),
      );
      expect(deletesOf(f, "chan-1")).toBe(0);
      expect(
        [...f.bridgeMembers.values()].map((members) => [...members].sort()),
      ).toEqual([["chan-1", "chan-2"]]);
      expect(secondFrameIsSent(f, "session-1")).toBe(true);
      await endLeg(f, inbound2.channel);
      await settled(f);
      expect(deletesOf(f, "chan-1")).toBe(1);
      expect(pbx.held.size).toBe(0);
      expect(f.bridgeMembers.size).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["admitted", "refused"] as const).map((admission) => ({
        paired,
        admission,
      })),
    ),
  )(
    "leaves Call 2's media leg alone when it got the id of a caller that still waits for admission (paired=$paired, $admission)",
    async ({ paired, admission }) => {
      const pbx = pbxHolds();
      const asked: string[] = [];
      const admit = deferredWithReject<void>();
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
        beforeAdmit: (id) => (id === "chan-1" ? admit.promise : undefined),
      });
      try {
        const inbound1 = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound1.channel);
        await f.fireAri(inbound1);
        await reconnectAri(f);
        // The check after the reconnect still finds this caller. It leaves
        // later, and the event that says so is lost.
        await flushAsync();
        expect(f.gateway.controller.activeCarrierCalls).toBe(1);
        const inbound2 = f.makeInbound("chan-2");
        pbx.held.set("chan-2", inbound2.channel);
        await f.fireAri(inbound2);
        await f.waitForCreateCount(1);
        const em2Time = f.getCall1EmTime();
        const leg2 = mediaLeg(2, "chan-1", em2Time);
        pbx.held.set("chan-1", leg2);
        await f.fireAri(
          f.makeEmStart("chan-1", "conn-em-2", "session-2", em2Time),
        );
        f.createGates[0]!.resolve({
          ...leg2,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
        });
        await f.waitForMediaSocket(1);
        f.sendMediaStart(0, "conn-em-2");
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);

        if (admission === "admitted") admit.resolve();
        else admit.reject(new Error("refused"));
        await f.waitForCondition(
          () => f.gateway.controller.activeCarrierCalls === 1,
        );
        await flushAsync();
        expect(addsTo(f, asked, 1, "chan-1")).toEqual([]);
        expect(deletesOf(f, "chan-1")).toBe(0);
        expect(pbx.held.get("chan-1")).toBe(leg2);
        expect(secondFrameIsSent(f, "session-2")).toBe(true);
        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        admit.resolve();
        f.cleanup();
      }
    },
  );

  // DEV-42 self-check after Codex2's reopen on ebcd766a94: every other request by channel id
  /** Call 1 is up and PBX holds both of its channels. */
  const openHeldCall1 = async (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    pbx: HeldPbx,
    inbound = f.makeInbound("chan-1"),
  ) => {
    pbx.held.set("chan-1", inbound.channel);
    await f.fireAri(inbound);
    await f.waitForCreateCount(1);
    const em1 = emLeg(1, f.getCall1EmTime());
    pbx.held.set("em-1", em1);
    await attachCall(f, 1, em1.creationtime);
    return { inbound, em1 };
  };

  it.each(
    (["chan-1", "em-1"] as const).flatMap((id) =>
      (["unknown_peer", "missing_dnis", "worker_draining"] as const)
        .filter((reason) => id === "em-1" || reason === "unknown_peer")
        .flatMap((reason) =>
          (["later_channel", "unreadable", "itself"] as const).map(
            (pbxHas) => ({ id, reason, pbxHas }),
          ),
        ),
    ),
  )(
    "refuses a late StasisStart under the id $id of a live call without hanging up that call's channel ($reason, PBX: $pbxHas)",
    async ({ id, reason, pbxHas }) => {
      const pbx = pbxHolds();
      const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
      try {
        const refused = f.makeInbound("chan-2");
        refused.channel.name =
          reason === "unknown_peer"
            ? "PJSIP/other-trunk-00000009"
            : "PJSIP/carrier-trunk-00000009";
        if (reason === "missing_dnis") refused.args = ["", ""];
        const refusedId = pbxHas === "itself" ? "chan-9" : id;
        refused.channel.id = refusedId;
        const { inbound } = await openHeldCall1(f, pbx);
        if (pbxHas === "itself") pbx.held.set(refusedId, refused.channel);
        if (pbxHas === "unreadable") pbx.setReadable(false);
        if (reason === "worker_draining") f.gateway.controller.beginDrain();

        await f.fireAri(refused);
        await f.waitForCondition(() =>
          f.rejectedEvents.some((event) => event.reason === reason),
        );
        await flushAsync();
        await flushAsync();
        expect(deletesOf(f, refusedId)).toBe(pbxHas === "itself" ? 1 : 0);
        expect([...pbx.held.keys()].sort()).toEqual(["chan-1", "em-1"]);
        expect(secondFrameIsSent(f, "session-1")).toBe(true);

        pbx.setReadable(true);
        await endLeg(f, inbound.channel);
        await settled(f);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  const nextCaller = (f: ReturnType<typeof createReusedEmHttpFixture>) => {
    const inbound = f.makeInbound("chan-1");
    inbound.channel.name = "PJSIP/carrier-trunk-00000003";
    return inbound;
  };

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["attached", "media_requested", "admitting"] as const).flatMap((stage) =>
        (["session-1", "session-2"] as const).map((session) => ({
          paired,
          stage,
          session,
        })),
      ),
    ),
  )(
    "serves the next caller chan-1 when the event that ended the first one was lost (paired=$paired, first call $stage, next call $session)",
    async ({ paired, stage, session }) => {
      const pbx = pbxHolds();
      const asked: string[] = [];
      const admit = deferredWithReject<void>();
      let admissions = 0;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
        beforeAdmit: () =>
          ++admissions === 1 && stage === "admitting"
            ? admit.promise
            : undefined,
        sessionOf: () => (admissions > 1 ? session : "session-1"),
      });
      const replayed = vi.fn();
      f.gateway.controller.on("call.replay_ignored", replayed);
      try {
        const first = f.makeInbound("chan-1");
        if (stage === "attached") await openHeldCall1(f, pbx, first);
        else {
          pbx.held.set("chan-1", first.channel);
          await f.fireAri(first);
          if (stage === "media_requested") await f.waitForCreateCount(1);
        }
        const requested = f.getCreateSeq();
        await reconnectAri(f);
        // The first caller is still there when PBX is asked about it.
        await flushAsync();
        await flushAsync();
        expect(f.gateway.controller.activeCarrierCalls).toBe(1);

        const second = nextCaller(f);
        pbx.held.set("chan-1", second.channel);
        asked.length = 0;
        await f.fireAri(second);
        await f.fireAri(second);
        await f.waitForCreateCount(requested + 1);
        expect(admissions).toBe(2);
        expect(replayed).toHaveBeenCalledTimes(1);
        expect(f.gateway.controller.activeCarrierCalls).toBe(1);
        expect(asked).toHaveLength(1);
        admit.resolve();
        if (stage === "media_requested") {
          pbx.held.set("em-1", emLeg(1, f.getCall1EmTime()));
          respondEm(f, 1, "em-1", f.getCall1EmTime());
        }

        const sockets = f.mediaSockets.length;
        const em2: AriChannel = {
          id: "em-2",
          name: "WebSocket/conn-em-2/1",
          creationtime: f.nextIso(1),
        };
        pbx.held.set("em-2", em2);
        await f.fireAri(
          f.makeEmStart("em-2", "conn-em-2", session, em2.creationtime!),
        );
        f.createGates[requested]!.resolve({
          ...em2,
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-2" },
        });
        await f.waitForMediaSocket(sockets + 1);
        f.sendMediaStart(sockets, "conn-em-2");
        await f.waitForCondition(
          () =>
            f.gateway.controller.isMediaConnectionCurrent(
              session,
              "conn-em-2",
            ) && !pbx.held.has("em-1"),
        );
        expect(secondFrameIsSent(f, session)).toBe(true);
        expect(pbx.held.get("chan-1")).toBe(second.channel);
        expect(deletesOf(f, "chan-1")).toBe(0);
        expect(deletesOf(f, "em-1")).toBe(stage === "admitting" ? 0 : 1);

        await endLeg(f, second.channel);
        await settled(f);
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        admit.resolve();
        f.cleanup();
      }
    },
  );

  it.each([
    { pbxSays: "first_still_held", call1: "goes_on" },
    { pbxSays: "unreadable", call1: "goes_on" },
    { pbxSays: "older_start", call1: "goes_on" },
    { pbxSays: "nobody_holds_it", call1: "ends" },
    { pbxSays: "next_already_left", call1: "ends" },
    { pbxSays: "next_left_stasis_only", call1: "ends" },
  ] as const)(
    "does not serve a StasisStart that only claims chan-1, the id of Call 1 ($pbxSays, Call 1 $call1)",
    async ({ pbxSays, call1 }) => {
      const pbx = pbxHolds();
      const answer = deferredWithReject<void>();
      let holdAnswer = false;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: async (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          if (holdAnswer && channelId === "chan-1") {
            holdAnswer = false;
            await answer.promise;
          }
          return held;
        },
      });
      const replayed = vi.fn();
      f.gateway.controller.on("call.replay_ignored", replayed);
      try {
        const older = nextCaller(f);
        const { inbound } = await openHeldCall1(f, pbx);
        const claim = pbxSays === "older_start" ? older : nextCaller(f);
        const nextLeaves =
          pbxSays === "next_already_left" ||
          pbxSays === "next_left_stasis_only";
        if (pbxSays === "nobody_holds_it") pbx.held.delete("chan-1");
        if (pbxSays === "unreadable") pbx.setReadable(false);
        if (nextLeaves) pbx.held.set("chan-1", claim.channel);
        holdAnswer = nextLeaves;
        const readsBefore = f.requests.filter((r) =>
          r.startsWith("GET "),
        ).length;
        await f.fireAri(claim);
        if (nextLeaves) {
          if (pbxSays === "next_already_left") pbx.held.delete("chan-1");
          await endLeg(f, claim.channel);
          answer.resolve();
        }
        await f.waitForCondition(() => replayed.mock.calls.length === 1);
        expect(f.getCreateSeq()).toBe(1);
        if (pbxSays === "older_start") {
          expect(f.requests.filter((r) => r.startsWith("GET "))).toHaveLength(
            readsBefore,
          );
        }
        if (call1 === "goes_on") {
          expect(deletesOf(f, "chan-1")).toBe(0);
          expect(f.gateway.controller.activeCarrierCalls).toBe(1);
          expect(secondFrameIsSent(f, "session-1")).toBe(true);
          pbx.setReadable(true);
          await endLeg(f, inbound.channel);
        }
        await settled(f);
        expect(f.endedEvents).toEqual([
          expect.objectContaining({
            channelId: "chan-1",
            sessionId: "session-1",
          }),
        ]);
        expect(deletesOf(f, "chan-1")).toBe(
          call1 === "goes_on" || pbxSays === "next_left_stasis_only" ? 1 : 0,
        );
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        answer.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) => [
      { paired, pbxHas: "next_caller" as const, since: "admission" as const },
      { paired, pbxHas: "next_caller" as const, since: "answer" as const },
      { paired, pbxHas: "nobody" as const, since: "admission" as const },
      { paired, pbxHas: "nobody" as const, since: "answer" as const },
      { paired, pbxHas: "unreadable" as const, since: "admission" as const },
    ]),
  )(
    "asks PBX who chan-1 is before it answers it and before it goes into Call 1's bridge (paired=$paired, PBX: $pbxHas since the $since)",
    async ({ paired, pbxHas, since }) => {
      const pbx = pbxHolds();
      const asked: string[] = [];
      const admit = deferredWithReject<void>();
      let reads = 0;
      let second: AriChannel | undefined;
      // PBX ended the first caller. Nothing has told this worker.
      const handOver = () => {
        if (pbxHas === "next_caller") pbx.held.set("chan-1", second!);
        else pbx.held.delete("chan-1");
      };
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          if (channelId === "chan-1" && ++reads === 1 && since === "answer") {
            handOver();
          }
          return held;
        },
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
        beforeAdmit: () => admit.promise,
      });
      try {
        const first = f.makeInbound("chan-1");
        second = nextCaller(f).channel;
        pbx.held.set("chan-1", first.channel);
        await f.fireAri(first);
        if (pbxHas === "unreadable") pbx.setReadable(false);
        else if (since === "admission") handOver();
        admit.resolve();
        await f.waitForCondition(() =>
          f.rejectedEvents.some(
            (event) => event.reason === "media_setup_failed",
          ),
        );
        await settled(f);
        expect(
          f.requests.filter((r) => r === "POST /ari/channels/chan-1/answer"),
        ).toHaveLength(since === "admission" ? 0 : 1);
        expect(asked).toEqual([]);
        expect(f.getCreateSeq()).toBe(0);
        // Nothing says that another channel has the id. The caller is not left
        // on a line nobody serves.
        expect(deletesOf(f, "chan-1")).toBe(pbxHas === "unreadable" ? 1 : 0);
        expect(pbx.held.get("chan-1")).toBe(
          pbxHas === "next_caller" ? second : undefined,
        );
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        admit.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["attached", "media_requested", "admitting"] as const).flatMap((stage) =>
        (["nobody", "next_caller", "first_caller", "unreadable"] as const).map(
          (pbxHas) => ({ paired, stage, pbxHas }),
        ),
      ),
    ),
  )(
    "ends a call whose caller left while the ARI socket was down (paired=$paired, call $stage, PBX: $pbxHas)",
    async ({ paired, stage, pbxHas }) => {
      const pbx = pbxHolds();
      const admit = deferredWithReject<void>();
      let admissions = 0;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAdmit: () => {
          admissions += 1;
          return stage === "admitting" ? admit.promise : undefined;
        },
      });
      try {
        const older = nextCaller(f);
        const inbound = f.makeInbound("chan-1");
        if (stage === "attached") await openHeldCall1(f, pbx, inbound);
        else {
          pbx.held.set("chan-1", inbound.channel);
          await f.fireAri(inbound);
          if (stage === "media_requested") {
            await f.waitForCreateCount(1);
            pbx.held.set("em-1", emLeg(1, f.getCall1EmTime()));
          }
        }
        // The next caller's StasisStart is lost as well.
        const next = nextCaller(f).channel;
        if (pbxHas === "nobody") pbx.held.delete("chan-1");
        if (pbxHas === "next_caller") pbx.held.set("chan-1", next);
        if (pbxHas === "unreadable") pbx.setReadable(false);
        const goesOn = pbxHas === "first_caller" || pbxHas === "unreadable";
        await reconnectAri(f);
        await flushAsync();
        await flushAsync();
        if (goesOn) {
          expect(f.gateway.controller.activeCarrierCalls).toBe(1);
          expect(f.endedEvents).toEqual([]);
          expect(deletesOf(f, "chan-1")).toBe(0);
          if (stage === "attached") {
            expect(secondFrameIsSent(f, "session-1")).toBe(true);
          }
          pbx.setReadable(true);
          await endLeg(f, inbound.channel);
        }
        admit.resolve();
        if (stage === "media_requested") {
          respondEm(f, 1, "em-1", f.getCall1EmTime());
        }
        await settled(f);
        expect(f.endedEvents).toHaveLength(1);
        expect(f.mediaSockets.every((socket) => socket.closed)).toBe(true);
        expect(deletesOf(f, "chan-1")).toBe(goesOn ? 1 : 0);
        expect(deletesOf(f, "em-1")).toBe(stage === "admitting" ? 0 : 1);
        expect([...pbx.held.values()]).toEqual(
          pbxHas === "next_caller" ? [next] : [],
        );
        expect(f.bridgeMembers.size).toBe(0);

        // PBX destroyed that caller, so an event about one before it admits
        // nobody. After a StasisEnd alone, nothing says it was destroyed.
        if (!goesOn) {
          await f.fireAri(older);
          expect(admissions).toBe(1);
        }
      } finally {
        admit.resolve();
        f.cleanup();
      }
    },
  );

  it.each(["caller_end_arrives", "stopped"] as const)(
    "does nothing more for a call that is over when PBX answers after the ARI socket was down (%s)",
    async (meanwhile) => {
      const pbx = pbxHolds();
      const answer = deferredWithReject<void>();
      let holdAnswer = false;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: async (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          if (holdAnswer && channelId === "chan-1") {
            holdAnswer = false;
            await answer.promise;
          }
          return held;
        },
      });
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        pbx.held.delete("chan-1");
        holdAnswer = true;
        await reconnectAri(f);
        await f.waitForCondition(() => !holdAnswer);
        if (meanwhile === "stopped") f.gateway.stop();
        else await endLeg(f, inbound.channel);
        const requests = f.requests.length;
        answer.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(f.requests).toHaveLength(requests);
        expect(f.endedEvents).toHaveLength(meanwhile === "stopped" ? 0 : 1);
      } finally {
        answer.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["answer", "bridge"] as const).map((before) => ({ paired, before })),
    ),
  )(
    "does nothing more for a caller who leaves while PBX is asked about it (paired=$paired, before the $before)",
    async ({ paired, before }) => {
      const pbx = pbxHolds();
      const asked: string[] = [];
      let reads = 0;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: async (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          if (
            channelId === "chan-1" &&
            ++reads === (before === "answer" ? 1 : 2)
          ) {
            await endLeg(f, inbound.channel);
          }
          return held;
        },
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
      });
      const inbound = f.makeInbound("chan-1");
      try {
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await settled(f);
        expect(
          f.requests.filter((r) => r === "POST /ari/channels/chan-1/answer"),
        ).toHaveLength(before === "answer" ? 0 : 1);
        expect(asked).toEqual([]);
        expect(f.getCreateSeq()).toBe(0);
        expect(f.rejectedEvents).toEqual([]);
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it("neither admits nor refuses the next caller once stopped while PBX is asked who has chan-1", async () => {
    const pbx = pbxHolds();
    const answer = deferredWithReject<void>();
    let admissions = 0;
    let holdAnswer = false;
    const f = createReusedEmHttpFixture({
      paired: false,
      ...pbx.options,
      beforeAdmit: () => {
        admissions += 1;
        return undefined;
      },
      handleGetChannel: async (channelId) => {
        const held = pbx.options.handleGetChannel(channelId);
        if (holdAnswer) await answer.promise;
        return held;
      },
    });
    try {
      const first = f.makeInbound("chan-1");
      pbx.held.set("chan-1", first.channel);
      await f.fireAri(first);
      await f.waitForCreateCount(1);
      const second = nextCaller(f);
      pbx.held.set("chan-1", second.channel);
      holdAnswer = true;
      await f.fireAri(second);
      f.gateway.stop();
      answer.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(admissions).toBe(1);
      expect(f.rejectedEvents).toEqual([]);
      expect(f.getCreateSeq()).toBe(1);
      expect(pbx.held.get("chan-1")).toBe(second.channel);
    } finally {
      answer.resolve();
      f.cleanup();
    }
  });

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "next_caller",
          "nobody",
          "first_caller",
          "unreadable",
          "first_caller_until_asked",
        ] as const
      ).map((pbxHas) => ({ paired, pbxHas })),
    ),
  )(
    "records and takes keys from Call 1's caller only, not from whoever has chan-1 now (paired=$paired, PBX: $pbxHas)",
    async ({ paired, pbxHas }) => {
      const held = new Map<string, AriChannel>();
      const recorded: (string | undefined)[] = [];
      let readable = true;
      let leaves = false;
      const record = async (channelId: string) => {
        recorded.push(held.get(channelId)?.name);
      };
      const unused = async () => {
        throw new Error("unexpected read");
      };
      const ari = Object.assign(new FakeAriClient(), {
        getChannel: async (channelId: string) => {
          if (!readable) throw new AriHttpError(503, "busy");
          if (leaves) {
            leaves = false;
            held.delete("chan-1");
            await controller.handleEvent({
              type: "StasisEnd",
              application: "drts-voice",
              channel: first.channel,
            });
          }
          const channel = held.get(channelId);
          if (!channel) throw new AriHttpError(404, "Channel not found");
          return channel;
        },
        verifyPairedRecordingBridge: async () => {},
        armPairedRecording: record,
        readPairedRecording: unused,
        readFinalPairedRecording: unused,
        createSnoopChannel: async (params: {
          sourceChannelId: string;
          snoopId: string;
        }) => {
          await record(params.sourceChannelId);
          const tap = {
            id: params.snoopId,
            name: `Snoop/${params.snoopId}`,
            creationtime: new Date().toISOString(),
          };
          held.set(tap.id, tap);
          return tap;
        },
        recordChannel: async (_id: string, params: { name: string }) => ({
          name: params.name,
          format: "wav",
          state: "recording",
        }),
      });
      const [first, second] = [1, 2].map((call) => {
        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.name = `PJSIP/carrier-trunk-0000000${call}`;
        inbound.channel.creationtime = new Date(
          Date.now() + call,
        ).toISOString();
        return inbound;
      }) as [AriStasisStartEvent, AriStasisStartEvent];
      const controller = new StasisCallController(
        ari,
        fakeAdmissionPort(() => ({
          sessionId: "session-1",
          carrierLegId: "carrier-leg-1",
          recordingEligible: true,
          callAuthorityToken: "token-1",
          lineCapability: FIXTURE_LINE_CAPABILITY,
        })),
        {
          ...CONTROLLER_OPTIONS,
          pairedRecording: paired,
          attachRecording: async () => {
            // PBX ended the first caller. Nothing has told this worker.
            if (pbxHas === "next_caller") held.set("chan-1", second.channel);
            if (pbxHas === "nobody") held.delete("chan-1");
            if (pbxHas === "unreadable") readable = false;
            leaves = pbxHas === "first_caller_until_asked";
            return { close: vi.fn() };
          },
        },
      );
      const setupFailed = vi.fn();
      const keys = vi.fn();
      controller.on("call.recording_setup_failed", setupFailed);
      controller.on("call.dtmf", keys);
      held.set("chan-1", first.channel);
      ari.onBeforeExternalMediaResponds = (channel) => {
        held.set(channel.id, channel);
      };
      await controller.handleEvent(first);
      const media = held.get("em-1")!;
      await controller.handleEvent(
        externalMediaStasisStart(media, "session-1"),
      );
      controller.handleExternalMediaTextFrame(
        "conn-em-1",
        buildMediaStartText({
          connectionId: "conn-em-1",
          channel: media.name,
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      );
      expect(
        controller.isMediaConnectionCurrent("session-1", "conn-em-1"),
      ).toBe(true);
      await controller.activateAuthorizedRecording(
        "session-1",
        "token-1",
        () => true,
      );
      const isFirst = pbxHas === "first_caller";
      const times = paired ? 1 : 2;
      expect(recorded).toEqual(
        isFirst ? Array(times).fill(first.channel.name) : [],
      );
      const hasEnded = !isFirst && pbxHas !== "unreadable";
      expect(setupFailed).toHaveBeenCalledTimes(
        isFirst || hasEnded ? 0 : times,
      );

      for (const { channel } of [second, first]) {
        await controller.handleEvent({
          type: "ChannelDtmfReceived",
          application: "drts-voice",
          channel,
          digit: channel === first.channel ? "1" : "2",
          duration_ms: 100,
          timestamp: new Date(Date.now() + 500).toISOString(),
        });
      }
      expect(keys.mock.calls).toEqual(
        hasEnded
          ? []
          : [[{ channelId: "chan-1", sessionId: "session-1", digit: "1" }]],
      );
      controller.stop();
    },
  );

  it.each([
    "next_call_records",
    "next_call_records_unreadable",
    "next_call_starts_to_record_unreadable",
    "first_still_held",
    "first_still_held_unreadable",
  ] as const)(
    "stops Call 1's recording taps without hanging up those a re-entered call made under the same ids (%s)",
    async (pbxSays) => {
      const nextRecords = pbxSays.startsWith("next_call");
      const starting = pbxSays.startsWith("next_call_starts");
      const held = new Map<string, AriChannel>();
      const stops: ReturnType<typeof deferredWithReject<void>>[] = [];
      let readable = true;
      let taps = 0;
      let recordAnswered = Promise.resolve();
      let answerRecord = () => {};
      class RecordingAri extends FakeAriClient {
        async getChannel(channelId: string): Promise<AriChannel> {
          if (!readable) throw new AriHttpError(503, "busy");
          const channel = held.get(channelId);
          if (!channel) throw new AriHttpError(404, "Channel not found");
          return channel;
        }
        override async hangupChannel(channelId: string): Promise<void> {
          await super.hangupChannel(channelId);
          held.delete(channelId);
        }
        override async createExternalMediaChannel(
          params: CreateExternalMediaChannelParams,
        ): Promise<AriChannel> {
          const channel = await super.createExternalMediaChannel(params);
          held.set(channel.id, channel);
          return channel;
        }
        async createSnoopChannel(params: {
          sourceChannelId: string;
          snoopId: string;
        }): Promise<AriChannel> {
          const channel: AriChannel = {
            id: params.snoopId,
            name: `Snoop/${params.sourceChannelId}-0000000${++taps}`,
            creationtime: new Date(Date.now() + taps).toISOString(),
          };
          held.set(channel.id, channel);
          return channel;
        }
        async recordChannel(
          _channelId: string,
          params: { name: string },
        ): Promise<{ name: string; format: string; state: string }> {
          await recordAnswered;
          return { name: params.name, format: "wav", state: "recording" };
        }
        async stopRecording(): Promise<void> {
          const gate = deferredWithReject<void>();
          stops.push(gate);
          await gate.promise;
        }
      }
      const ari = new RecordingAri();
      const controller = new StasisCallController(
        ari,
        fakeAdmissionPort(() => ({
          sessionId: "session-1",
          carrierLegId: "carrier-leg-1",
          recordingEligible: true,
          callAuthorityToken: "token-1",
          lineCapability: FIXTURE_LINE_CAPABILITY,
        })),
        {
          ...CONTROLLER_OPTIONS,
          attachRecording: async () => ({ close: vi.fn() }),
        },
      );
      const recordCall = async (call: number) => {
        const inbound = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
        inbound.channel.name = `PJSIP/carrier-trunk-0000000${call}`;
        inbound.channel.creationtime = new Date(
          Date.now() + call,
        ).toISOString();
        held.set("chan-1", inbound.channel);
        await controller.handleEvent(inbound);
        const media = held.get(`em-${call}`)!;
        await controller.handleEvent(
          externalMediaStasisStart(media, "session-1"),
        );
        controller.handleExternalMediaTextFrame(
          `conn-em-${call}`,
          buildMediaStartText({
            connectionId: `conn-em-${call}`,
            channel: media.name,
            format: "ulaw",
            optimalFrameSize: 160,
            ptimeMs: 20,
          }),
        );
        await controller.activateAuthorizedRecording(
          "session-1",
          "token-1",
          () => true,
        );
        return inbound.channel;
      };
      const ids = ["snoop-in-session-1", "snoop-out-session-1"];
      const tapsHeld = () => ids.map((id) => held.get(id));
      const caller1 = await recordCall(1);
      const first = tapsHeld();
      expect(first).not.toContain(undefined);
      let nextRecording: Promise<unknown> | undefined;

      const ended = controller.handleEvent({
        type: "StasisEnd",
        application: "drts-voice",
        channel: caller1,
      });
      await vi.waitFor(() => expect(stops).toHaveLength(2));
      if (nextRecords) {
        // PBX ends a tap together with the caller it listens to.
        for (const id of ids) held.delete(id);
        if (starting)
          recordAnswered = new Promise((resolve) => (answerRecord = resolve));
        nextRecording = recordCall(2);
        if (starting)
          await vi.waitFor(() => expect(held.has(ids[0]!)).toBe(true));
        else await nextRecording;
      }
      const current = tapsHeld();
      expect(current.includes(undefined)).toBe(starting);
      expect(current[0] === first[0]).toBe(!nextRecords);
      readable = !pbxSays.endsWith("unreadable");
      for (const stop of stops) stop.resolve();
      await ended;
      // Nobody has the outgoing tap's id yet, so that DELETE finds nothing.
      const vacant = starting ? [ids[1]] : [];
      expect(ari.hungUp.filter((id) => ids.includes(id)).sort()).toEqual(
        nextRecords ? vacant : ids,
      );
      expect(tapsHeld()).toEqual(
        nextRecords ? current : [undefined, undefined],
      );
      // The next call records both ways once PBX answers again.
      readable = true;
      answerRecord();
      await nextRecording;
      expect(tapsHeld().includes(undefined)).toBe(!nextRecords);
    },
  );

  // Codex2 reopen on a76392190d: what PBX said about an id is not forgotten, and no answer is no permission
  type Answer = (held: Response) => Response | Promise<Response>;
  const asHeld: Answer = (held) => held;
  const isBusy: Answer = () =>
    Response.json({ message: "busy" }, { status: 503 });
  const isCutOff: Answer = () => {
    throw new TypeError("fetch failed");
  };
  const failures = { http_503: isBusy, network_throw: isCutOff } as const;
  const failureKinds = ["http_503", "network_throw"] as const;
  /** PBX tells what it held when it was asked, but only after `gate`. */
  const once =
    (gate: Promise<void>, then = asHeld): Answer =>
    async (held) => {
      await gate;
      return then(held);
    };
  /** `pbxHolds`, with a script for the coming answers about chan-1. */
  const scriptedPbx = () => {
    const pbx = pbxHolds();
    const script = { next: [] as Answer[], rest: asHeld, reads: 0 };
    return {
      ...pbx,
      script,
      options: {
        ...pbx.options,
        handleGetChannel: (channelId: string) => {
          const held = pbx.options.handleGetChannel(channelId);
          if (channelId !== "chan-1") return held;
          script.reads += 1;
          return (script.next.shift() ?? script.rest)(held);
        },
      },
    };
  };
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
  const answersOf = (f: ReturnType<typeof createReusedEmHttpFixture>) =>
    f.requests.filter((r) => r === "POST /ari/channels/chan-1/answer").length;
  /** Connects the media that request number `n` asked for. */
  const connect = async (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    pbx: HeldPbx,
    n: number,
    sessionId: string,
  ) => {
    await f.waitForCreateCount(n);
    const id = `em-${n}`;
    const conn = `conn-em-${n}`;
    const creationtime = f.nextIso(1);
    pbx.held.set(id, { id, name: `WebSocket/${conn}/1`, creationtime });
    const sockets = f.mediaSockets.length;
    await f.fireAri(f.makeEmStart(id, conn, sessionId, creationtime));
    respondEm(f, n, id, creationtime);
    await f.waitForMediaSocket(sockets + 1);
    f.sendMediaStart(sockets, conn);
    await f.waitForCondition(
      () => f.native.bridge.get(sessionId) !== undefined,
    );
    expect(secondFrameIsSent(f, sessionId)).toBe(true);
  };

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["answer", "bridge", "refusal", "media"] as const).flatMap((before) =>
        failureKinds.map((then) => ({ paired, before, then })),
      ),
    ),
  )(
    "does nothing to the next caller chan-1 in the name of Call 1 once PBX said that it has the id (paired=$paired, before the $before, then PBX: $then)",
    async ({ paired, before, then }) => {
      const pbx = scriptedPbx();
      const { script } = pbx;
      const asked: string[] = [];
      const admit = deferredWithReject<void>();
      const ownAnswer = deferredWithReject<void>();
      const nextAnswer = deferredWithReject<void>();
      let admissions = 0;
      const isAdmitted = before === "bridge" || before === "media";
      const isMedia = before === "media";
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
        beforeAdmit: () =>
          ++admissions === 1 && !isAdmitted ? admit.promise : undefined,
        sessionOf: () => `session-${admissions}`,
      });
      try {
        const first = f.makeInbound("chan-1");
        pbx.held.set("chan-1", first.channel);
        if (before === "bridge") {
          script.next = [asHeld, once(ownAnswer.promise, failures[then])];
        }
        await f.fireAri(first);
        if (before === "bridge") {
          await f.waitForCondition(() => script.reads === 2);
        }
        if (isMedia) await f.waitForCreateCount(1);

        // PBX ended the first caller. Its end events are lost.
        const second = nextCaller(f);
        pbx.held.set("chan-1", second.channel);
        const fails = failures[then];
        script.next.push(
          asHeld,
          ...(isMedia
            ? [once(nextAnswer.promise, fails), fails, fails]
            : [once(nextAnswer.promise)]),
        );
        script.rest = failures[then];
        const reads = script.reads;
        await f.fireAri(second);
        await f.waitForCondition(() => script.reads === reads + 2);
        if (before === "refusal") admit.reject(new Error("refused"));
        else admit.resolve();
        ownAnswer.resolve();
        if (isMedia) {
          const em1Time = f.getCall1EmTime();
          pbx.held.set("em-1", emLeg(1, em1Time));
          await f.fireAri(
            f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
          );
          respondEm(f, 1, "em-1", em1Time);
        }
        await pause();
        expect(answersOf(f)).toBe(isAdmitted ? 1 : 0);
        expect(asked).toHaveLength(isMedia ? 1 : 0);
        expect(f.getCreateSeq()).toBe(isMedia ? 1 : 0);
        expect(f.mediaSockets).toEqual([]);
        expect(admissions).toBe(1);
        expect(deletesOf(f, "chan-1")).toBe(0);

        script.rest = asHeld;
        nextAnswer.resolve();
        await connect(f, pbx, isMedia ? 2 : 1, "session-2");
        expect(admissions).toBe(2);
        expect(answersOf(f)).toBe(isAdmitted ? 2 : 1);
        expect(f.bridgeMembers.size).toBe(1);
        expect(pbx.held.get("chan-1")).toBe(second.channel);
        await endLeg(f, second.channel);
        await settled(f);
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        for (const gate of [admit, ownAnswer, nextAnswer]) gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["answer", "bridge"] as const).flatMap((before) =>
        failureKinds.flatMap((failure) =>
          (
            [
              "next_caller",
              "next_caller_told_by_each_event",
              "first_caller",
              "first_caller_despite_old_events",
              "first_caller_too_late",
            ] as const
          ).map((pbxHas) => ({ paired, before, failure, pbxHas })),
        ),
      ),
    ),
  )(
    "goes on with chan-1 only after PBX confirmed the caller, within three looks (paired=$paired, before the $before, $failure, PBX has the $pbxHas)",
    async ({ paired, before, failure, pbxHas }) => {
      const pbx = scriptedPbx();
      const { script } = pbx;
      const asked: string[] = [];
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
      });
      try {
        const first = f.makeInbound("chan-1");
        const next = nextCaller(f);
        const second = next.channel;
        pbx.held.set("chan-1", first.channel);
        const isNext = pbxHas.startsWith("next_caller");
        /** The next caller presses a key before PBX's older answer arrives. */
        const overtaken: Answer = async () => {
          await f.fireAri({
            ...next,
            type: "ChannelDtmfReceived",
            args: undefined,
            digit: "1",
          });
          return Response.json(first.channel);
        };
        const older = {
          id: "chan-1",
          name: "PJSIP/carrier-trunk-000000ff",
          creationtime: new Date(
            Date.parse(first.channel.creationtime!) - 1_000,
          ).toISOString(),
        };
        /** Events about earlier times are delivered before PBX's answer. */
        const despiteOldEvents: Answer = async (held) => {
          await endLeg(f, older);
          await f.fireAri({ ...first, channel: older });
          await f.fireAri({
            type: "ChannelDestroyed",
            application: "drts-voice",
            channel: { id: "chan-1", name: first.channel.name },
            asterisk_id: "node-1",
            timestamp: older.creationtime,
          });
          return held;
        };
        const fails =
          pbxHas === "next_caller_told_by_each_event"
            ? overtaken
            : pbxHas === "first_caller_despite_old_events"
              ? despiteOldEvents
              : failures[failure];
        const confirmed =
          pbxHas === "first_caller" ||
          pbxHas === "first_caller_despite_old_events";
        // Nothing tells the worker that PBX gave the id away.
        const swap: Answer = (held) => {
          if (isNext) pbx.held.set("chan-1", second);
          return held;
        };
        if (before === "answer") swap(Response.json({}));
        script.next = [
          ...(before === "bridge" ? [swap] : []),
          fails,
          fails,
          ...(pbxHas === "first_caller" ? [] : [fails]),
        ];
        await f.fireAri(first);
        if (confirmed) {
          await connect(f, pbx, 1, "session-1");
          script.next = [];
          expect(addsTo(f, asked, 1, "chan-1")).toHaveLength(1);
          await endLeg(f, first.channel);
        } else {
          await f.waitForCondition(() =>
            f.rejectedEvents.some((e) => e.reason === "media_setup_failed"),
          );
          expect(asked).toEqual([]);
          expect(f.getCreateSeq()).toBe(0);
        }
        await settled(f);
        expect(answersOf(f)).toBe(confirmed || before === "bridge" ? 1 : 0);
        expect(deletesOf(f, "chan-1")).toBe(isNext ? 0 : 1);
        expect([...pbx.held.values()]).toEqual(isNext ? [second] : []);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["answer", "bridge"] as const).flatMap((before) =>
        (["next_caller", "nobody"] as const).flatMap((pbxHas) =>
          failureKinds.map((then) => ({ paired, before, pbxHas, then })),
        ),
      ),
    ),
  )(
    "does not hang up chan-1 after PBX said that it is no longer Call 1's caller (paired=$paired, before the $before, PBX has: $pbxHas, then PBX: $then)",
    async ({ paired, before, pbxHas, then }) => {
      const pbx = scriptedPbx();
      const { script } = pbx;
      const f = createReusedEmHttpFixture({ paired, ...pbx.options });
      try {
        const first = f.makeInbound("chan-1");
        const second = nextCaller(f).channel;
        const handOver = () => {
          if (pbxHas === "nobody") pbx.held.delete("chan-1");
          else pbx.held.set("chan-1", second);
        };
        pbx.held.set("chan-1", first.channel);
        if (before === "answer") handOver();
        else {
          script.next.push((held) => {
            handOver();
            return held;
          });
        }
        script.next.push(asHeld);
        script.rest = failures[then];
        await f.fireAri(first);
        await f.waitForCondition(() =>
          f.rejectedEvents.some((e) => e.reason === "media_setup_failed"),
        );
        await settled(f);
        expect(answersOf(f)).toBe(before === "bridge" ? 1 : 0);
        expect(deletesOf(f, "chan-1")).toBe(0);
        expect(pbx.held.get("chan-1")).toBe(
          pbxHas === "nobody" ? undefined : second,
        );
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(failureKinds)(
    "does not hang up chan-1 for a next caller who no longer has the id either (then PBX: %s)",
    async (then) => {
      const pbx = scriptedPbx();
      const { script } = pbx;
      const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
      try {
        await openHeldCall1(f, pbx);
        const second = nextCaller(f);
        const third = nextCaller(f).channel;
        third.name = "PJSIP/carrier-trunk-00000004";
        pbx.held.set("chan-1", third);
        script.next = [asHeld, asHeld];
        script.rest = failures[then];
        await f.fireAri(second);
        await settled(f);
        expect(f.endedEvents).toHaveLength(1);
        expect(f.getCreateSeq()).toBe(1);
        expect(deletesOf(f, "chan-1")).toBe(0);
        expect([...pbx.held.values()]).toEqual([third]);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      ([1, 2, 3, "3_events_lost", "never"] as const).map((swapAt) => ({
        paired,
        swapAt,
      })),
    ),
  )(
    "does not hang up Call 2's media leg by an answer older than the news about chan-1 (paired=$paired, id given away during wait $swapAt)",
    async ({ paired, swapAt }) => {
      const pbx = scriptedPbx();
      const { script } = pbx;
      const gates = [1, 2, 3].map(() => deferredWithReject<void>());
      const f = createReusedEmHttpFixture({ paired, ...pbx.options });
      try {
        const { inbound: first } = await openHeldCall1(f, pbx);
        const inbound2 = f.makeInbound("chan-2");
        pbx.held.set("chan-2", inbound2.channel);
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);

        script.next = gates.map((gate) => once(gate.promise));
        const before = script.reads;
        const third = nextCaller(f).channel;
        await endLeg(f, first.channel, "ChannelHangupRequest");
        for (const [index, gate] of gates.entries()) {
          await f.waitForCondition(() => script.reads === before + index + 1);
          if (swapAt === index + 1) {
            pbx.held.delete("chan-1");
            await endLeg(f, first.channel, "ChannelDestroyed");
            script.next = [];
            await attachCall2(f, pbx, "chan-1");
            expect(secondFrameIsSent(f, "session-2")).toBe(true);
            gate.resolve();
            break;
          }
          if (index < 2 || swapAt !== "never") {
            await endLeg(
              f,
              first.channel,
              index === 0 ? "ChannelHangupRequest" : "StasisEnd",
            );
          }
          // PBX is ending the caller. Who has the id now is not announced.
          if (index === 2 && swapAt === "3_events_lost") {
            pbx.held.set("chan-1", third);
          }
          gate.resolve();
        }
        await f.waitForCondition(() =>
          f.endedEvents.some((event) => event.channelId === "chan-1"),
        );
        await pause();
        const isLeg = typeof swapAt === "number";
        expect(deletesOf(f, "chan-1")).toBe(swapAt === "never" ? 1 : 0);
        expect(pbx.held.has("chan-1")).toBe(swapAt !== "never");
        if (swapAt === "3_events_lost") {
          expect(pbx.held.get("chan-1")).toBe(third);
          pbx.held.delete("chan-1");
        }
        if (isLeg) expect(secondFrameIsSent(f, "session-2")).toBe(true);
        else await attachCall2(f, pbx, "em-2");
        await endLeg(f, inbound2.channel);
        await settled(f);
        expect(deletesOf(f, isLeg ? "chan-1" : "em-2")).toBe(1);
        expect(deletesOf(f, "chan-2")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.cleanupFailedEvents).toEqual([]);
      } finally {
        for (const gate of gates) gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each([
    { news: "StasisStart", then: "call_ends", deletes: 0 },
    { news: "StasisStart", then: "ari_reconnects", deletes: 0 },
    { news: "ChannelDtmfReceived", then: "call_ends", deletes: 0 },
    {
      news: "StasisStart",
      then: "pbx_still_has_the_first_caller",
      deletes: 1,
    },
  ] as const)(
    "remembers a later caller under chan-1 whose $news came while PBX could not be read ($then)",
    async ({ news, then, deletes }) => {
      const pbx = scriptedPbx();
      const { script } = pbx;
      const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
      try {
        const { inbound: first } = await openHeldCall1(f, pbx);
        const second = nextCaller(f);
        const isRefuted = then === "pbx_still_has_the_first_caller";
        if (!isRefuted) pbx.held.set("chan-1", second.channel);
        script.rest = isBusy;
        await f.fireAri(
          news === "StasisStart"
            ? second
            : { ...second, type: news, args: undefined, digit: "1" },
        );
        await pause();
        expect(f.gateway.controller.activeCarrierCalls).toBe(1);
        expect(f.getCreateSeq()).toBe(1);
        if (isRefuted) {
          script.rest = asHeld;
          await reconnectAri(f);
          await pause();
          script.rest = isBusy;
          expect(secondFrameIsSent(f, "session-1")).toBe(true);
        }
        if (then === "ari_reconnects") await reconnectAri(f);
        else await endLeg(f, first.channel);
        await settled(f);
        expect(f.endedEvents).toHaveLength(1);
        expect(deletesOf(f, "chan-1")).toBe(deletes);
        expect([...pbx.held.values()]).toEqual(
          isRefuted ? [] : [second.channel],
        );
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([
    "another_node",
    "an_older_channel",
    "a_channel_without_creation_time",
  ] as const)(
    "hangs up chan-1 for its caller after a ChannelDestroyed about %s",
    async (about) => {
      const pbx = scriptedPbx();
      const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        const { id, name, creationtime } = inbound.channel;
        const older = {
          name: "PJSIP/carrier-trunk-000000ff",
          creationtime: new Date(Date.parse(creationtime!) - 5).toISOString(),
        };
        await f.fireAri({
          type: "ChannelDestroyed",
          application: "drts-voice",
          channel: {
            id,
            ...(about === "an_older_channel"
              ? older
              : about === "a_channel_without_creation_time"
                ? { name }
                : { name, creationtime }),
          },
          cause: 16,
          asterisk_id: about === "another_node" ? "node-other" : "node-1",
          timestamp: f.nextIso(1),
        });
        if (about !== "a_channel_without_creation_time") {
          // Nothing says that another channel has the id.
          pbx.script.rest = isBusy;
        }
        await endLeg(f, inbound.channel);
        await settled(f);
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.endedEvents).toHaveLength(1);
      } finally {
        f.cleanup();
      }
    },
  );

  it("does not hang up chan-1 for its first caller when the client cannot ask PBX and a later caller was named", async () => {
    const ari = new FakeAriClient();
    const controller = new StasisCallController(
      ari,
      fakeAdmissionPort(() => ({
        sessionId: "session-1",
        carrierLegId: "carrier-leg-1",
        recordingEligible: false,
        callAuthorityToken: "token-1",
        lineCapability: FIXTURE_LINE_CAPABILITY,
      })),
      CONTROLLER_OPTIONS,
    );
    const [first, second] = [1, 2].map((call) => {
      const start = inboundStasisStart("chan-1", LINE_BINDING.dnis, "");
      start.channel.name = `PJSIP/carrier-trunk-0000000${call}`;
      start.channel.creationtime = new Date(Date.now() + call).toISOString();
      return start;
    });
    await controller.handleEvent(first!);
    await controller.handleEvent(second!);
    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: first!.channel,
    });
    expect(controller.activeCarrierCalls).toBe(0);
    expect(ari.hungUp).toEqual(["em-1"]);
    controller.stop();
  });

  it.each(["next_caller", "nobody"] as const)(
    "keeps what the handoff check learned about chan-1 (PBX has: %s)",
    async (pbxHas) => {
      const pbx = scriptedPbx();
      const attachRecording = vi.fn(async () => ({ close: vi.fn() }));
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        handoffAgentEndpointName: "agent",
        attachRecording,
        ...pbx.options,
      });
      try {
        const { inbound: first } = await openHeldCall1(f, pbx);
        const second = nextCaller(f).channel;
        if (pbxHas === "nobody") pbx.held.delete("chan-1");
        else pbx.held.set("chan-1", second);
        const isConnected = () =>
          f.gateway.controller.verifyHandoffCarrierConnected(
            "session-1",
            "chan-1",
            AbortSignal.timeout(1_000),
          );
        expect(await isConnected()).toBe(false);
        const { reads } = pbx.script;
        expect(await isConnected()).toBe(false);
        const signal = new AbortController().signal;
        await f.gateway.activateAuthorizedRecording(
          "session-1",
          "token-1",
          signal,
        );
        expect(attachRecording).not.toHaveBeenCalled();
        expect(await f.gateway.dialHumanHandoff("session-1", signal)).toEqual({
          status: "caller_ended",
        });
        pbx.script.rest = isBusy;
        await endLeg(f, first.channel);
        await settled(f);
        expect(pbx.script.reads).toBe(reads);
        expect(deletesOf(f, "chan-1")).toBe(0);
        expect([...pbx.held.values()]).toEqual(
          pbxHas === "nobody" ? [] : [second],
        );
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([
    "first",
    "first_while_pbx_is_asked",
    "first_not_admitted_while_pbx_is_asked",
    "refused",
  ] as const)(
    "does not hang up chan-1 for a caller whom PBX destroyed while Call 1 was being cleaned up (%s)",
    async (destroyed) => {
      const pbx = scriptedPbx();
      const removal = deferredWithReject<void>();
      const answer = deferredWithReject<void>();
      const isRefused = destroyed === "refused";
      const isAdmitted = destroyed !== "first_not_admitted_while_pbx_is_asked";
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        beforeAdmit: () =>
          isAdmitted ? undefined : Promise.reject(new Error("refused")),
        beforeRemoveChannel: (_bridgeId, channelId) =>
          channelId === "chan-1" ? removal.promise : undefined,
      });
      try {
        const first = f.makeInbound("chan-1");
        if (isAdmitted) {
          await openHeldCall1(f, pbx, first);
          await endLeg(
            f,
            first.channel,
            isRefused ? "ChannelDestroyed" : "StasisEnd",
          );
        }
        if (isRefused) {
          f.gateway.controller.beginDrain();
          const second = nextCaller(f);
          pbx.held.set("chan-1", second.channel);
          await f.fireAri(second);
          await endLeg(f, second.channel, "ChannelDestroyed");
        } else {
          if (destroyed !== "first") {
            const { reads } = pbx.script;
            pbx.script.next = [once(answer.promise, isBusy)];
            removal.resolve();
            if (!isAdmitted) {
              pbx.held.set("chan-1", first.channel);
              await f.fireAri(first);
            }
            await f.waitForCondition(() => pbx.script.reads > reads);
          }
          await endLeg(f, first.channel, "ChannelDestroyed");
        }
        // Nothing tells the worker who gets the id now.
        const next = nextCaller(f).channel;
        pbx.held.set("chan-1", next);
        pbx.script.rest = isBusy;
        removal.resolve();
        answer.resolve();
        await settled(f);
        expect(f.rejectedEvents.map((e) => e.reason)).toEqual(
          isRefused
            ? ["worker_draining"]
            : isAdmitted
              ? []
              : ["admission_denied"],
        );
        expect(deletesOf(f, "chan-1")).toBe(0);
        expect([...pbx.held.values()]).toEqual([next]);
      } finally {
        removal.resolve();
        answer.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["response", "bridge"] as const).flatMap((before) =>
        (
          [
            "itself_after_two_failures",
            "unreadable",
            "nobody_then_unreadable",
            "next_channel_then_unreadable",
            "itself_older_than_the_news",
          ] as const
        ).map((answers) => ({ paired, before, answers })),
      ),
    ),
  )(
    "opens a socket and a bridge for em-1 unless PBX or the news say that the leg lost its id (paired=$paired, before the $before, PBX has under em-1: $answers)",
    async ({ paired, before, answers }) => {
      const pbx = pbxHolds();
      const asked: string[] = [];
      let next: Answer[] = [];
      let rest = asHeld;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          return channelId === "em-1" ? (next.shift() ?? rest)(held) : held;
        },
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
      });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        pbx.held.set("em-1", emLeg(1, em1Time));
        const other = {
          id: "em-1",
          name: "Local/other@drts-00000001;1",
          creationtime: new Date(Date.parse(em1Time) + 5).toISOString(),
        };
        const script = () => {
          if (answers === "itself_after_two_failures") {
            next = [isBusy, isCutOff];
          } else if (answers === "itself_older_than_the_news") {
            // PBX gives the id away while each answer is on its way.
            next = Array.from({ length: 3 }, () => async () => {
              pbx.held.set("em-1", other);
              await endLeg(f, other, "ChannelHangupRequest");
              return Response.json(emLeg(1, em1Time));
            });
          } else {
            if (answers !== "unreadable") {
              if (answers === "nobody_then_unreadable") pbx.held.delete("em-1");
              else pbx.held.set("em-1", other);
              next = [asHeld];
            }
            rest = isBusy;
          }
        };
        if (before === "response") script();
        respondEm(f, 1, "em-1", em1Time);
        if (before === "bridge") {
          await f.waitForMediaSocket(1);
          script();
        }
        const isOurs =
          answers === "itself_after_two_failures" || answers === "unreadable";
        if (isOurs) await f.waitForMediaSocket(1);
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
        );
        if (isOurs) {
          f.sendMediaStart(0, "conn-em-1");
          await f.waitForCondition(
            () => f.native.bridge.get("session-1") !== undefined,
          );
          expect(secondFrameIsSent(f, "session-1")).toBe(true);
          rest = asHeld;
          await endLeg(f, inbound.channel);
        }
        await settled(f);
        expect(f.mediaSockets).toHaveLength(
          isOurs || before === "bridge" ? 1 : 0,
        );
        expect(addsTo(f, asked, 1, "em-1")).toHaveLength(isOurs ? 1 : 0);
        expect(f.mediaAttachedEvents).toHaveLength(isOurs ? 1 : 0);
        expect(f.rejectedEvents.length > 0).toBe(!isOurs);
        expect(deletesOf(f, "em-1")).toBe(isOurs ? 1 : 0);
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      ([2, 3] as const).map((fails) => ({ paired, fails })),
    ),
  )(
    "bridges em-1 while another call asks for media only if PBX can be read within three looks (paired=$paired, fails: $fails)",
    async ({ paired, fails }) => {
      const pbx = pbxHolds();
      const asked: string[] = [];
      let left = 0;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          return channelId === "em-1" && left-- > 0 ? isBusy(held) : held;
        },
        beforeAddChannel: (bridgeId, id) => asked.push(`${bridgeId} ${id}`),
      });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        pbx.held.set("em-1", emLeg(1, em1Time));
        respondEm(f, 1, "em-1", em1Time);
        await f.waitForMediaSocket(1);
        const inbound2 = f.makeInbound("chan-2");
        pbx.held.set("chan-2", inbound2.channel);
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        left = fails;
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
        );
        f.createGates[1]!.reject(new Error("refused"));
        if (fails === 2) await endLeg(f, inbound.channel);
        await settled(f);
        expect(addsTo(f, asked, 1, "em-1")).toHaveLength(fails === 2 ? 1 : 0);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "itself",
          "itself_after_two_failures",
          "itself_with_a_stale_end_event",
          "itself_unreadable",
          "next_caller_starts_then_unreadable",
          "next_caller_unannounced_then_unreadable",
          "next_caller_seen_once_then_unreadable",
          "next_caller_starts_while_recording_starts",
          "next_caller_unannounced_while_recording_starts",
        ] as const
      ).map((pbxHas) => ({ paired, pbxHas })),
    ),
  )(
    "sends recording requests only for the caller who agreed (paired=$paired, PBX has under chan-1: $pbxHas)",
    async ({ paired, pbxHas }) => {
      const pbx = scriptedPbx();
      const { script } = pbx;
      const nextAnswer = deferredWithReject<void>();
      const recorded: string[] = [];
      const taps = new Map<string, string>();
      let attached = 0;
      const during = pbxHas.endsWith("while_recording_starts");
      const announced = pbxHas.startsWith("next_caller_starts");
      /** PBX ended the first caller and gave the id to the second. */
      const handOver = async () => {
        pbx.held.set("chan-1", second.channel);
        if (!announced) return;
        script.next.push(asHeld, once(nextAnswer.promise));
        await f.fireAri(second);
      };
      const f = createReusedEmHttpFixture({
        paired,
        recordingEligible: true,
        handoffAgentEndpointName: "agent",
        ...pbx.options,
        attachRecording: async () => {
          attached += 1;
          if (pbxHas === "itself_after_two_failures")
            script.next = [isBusy, isCutOff];
          if (pbxHas.startsWith("next_caller") && !during) await handOver();
          if (pbxHas.includes("seen_once")) script.next = [asHeld];
          if (pbxHas.endsWith("unreadable")) script.rest = isBusy;
          return { close: vi.fn() };
        },
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, id, action] = url.pathname.split("/");
          if (method === "GET" && kind === "bridges") {
            return Promise.resolve(
              Response.json({
                id,
                technology: "softmix",
                bridge_type: "mixing",
                channels: [...(f.bridgeMembers.get(id!) ?? [])],
              }),
            );
          }
          // No recording is stored here.
          if (kind === "recordings")
            return Promise.resolve(isBusy(Response.json({})));
          if (method !== "POST" || !action) return undefined;
          if (!["variable", "snoop", "record"].includes(action))
            return undefined;
          return (async () => {
            const of =
              taps.get(id!) ?? pbx.held.get(id!)?.name ?? "no such channel";
            const what =
              url.searchParams.get("variable") ??
              `${action} ${url.searchParams.get("spy") ?? id}`;
            recorded.push(`${of} ${what}`);
            const isFirst = recorded.length === 1;
            if (isFirst && during) await handOver();
            if (isFirst && pbxHas === "itself_with_a_stale_end_event") {
              await f.fireAri({
                type: "ChannelDestroyed",
                application: "drts-voice",
                channel: { id: "chan-1", name: first.channel.name },
                cause: 16,
                asterisk_id: "node-1",
                timestamp: new Date(
                  Date.parse(first.channel.creationtime!) - 1_000,
                ).toISOString(),
              });
            }
            if (action === "variable")
              return new Response(null, { status: 204 });
            if (action === "record")
              return Response.json({ name: url.searchParams.get("name") });
            const tap = url.searchParams.get("snoopId")!;
            taps.set(tap, of);
            const channel = {
              id: tap,
              name: `Snoop/chan-1-${taps.size}`,
              creationtime: f.nextIso(1),
            };
            pbx.held.set(tap, channel);
            return Response.json(channel);
          })();
        },
      });
      const first = f.makeInbound("chan-1");
      const second = nextCaller(f);
      const setupFailed = vi.fn();
      f.gateway.controller.on("call.recording_setup_failed", setupFailed);
      const activate = () =>
        f.gateway.activateAuthorizedRecording(
          "session-1",
          "token-1",
          new AbortController().signal,
        );
      try {
        await openHeldCall1(f, pbx, first);
        await activate();
        const all = paired
          ? ["DRTS_RECORDING_CONSENT", "DRTS_PAIRED_RECORDING()"]
          : ["in", "out"].flatMap((direction) => [
              `snoop ${direction}`,
              `record snoop-${direction}-session-1`,
            ]);
        const isRecorded =
          pbxHas.startsWith("itself") && pbxHas !== "itself_unreadable";
        // PBX itself refuses to arm a channel that has no consent mark, so an
        // unannounced change between the two requests is not recorded either.
        const isLate = paired && during && !announced;
        const isLost =
          pbxHas.includes("seen_once") || (!paired && during && !announced);
        const expected = isRecorded ? all : during ? all.slice(0, 1) : [];
        expect(recorded.slice(0, expected.length)).toEqual(
          expected.map((what) => `${first.channel.name} ${what}`),
        );
        expect(recorded).toHaveLength(isLate ? 2 : expected.length);
        expect(attached).toBe(1);
        // A call that is being ended does not report its recording.
        if (!announced) {
          expect(setupFailed.mock.calls.length > 0).toBe(
            !isRecorded && !isLate && !isLost,
          );
        }
        if (!isRecorded && !paired) {
          expect([...pbx.held.keys()].filter((id) => taps.has(id))).toEqual([]);
        }

        if (pbxHas.includes("seen_once")) {
          // The call has ended, and nothing more is asked for its caller.
          await f.waitForCondition(() => f.endedEvents.length === 1);
          const signal = AbortSignal.timeout(1_000);
          const requests = f.requests.length;
          await expect(
            f.gateway.controller.observeRecordingNoticeTime(
              "session-1",
              "carrier-leg-1",
              signal,
            ),
          ).rejects.toThrow("pbx_notice_clock_unavailable");
          expect(await f.gateway.dialHumanHandoff("session-1", signal)).toEqual(
            { status: "caller_ended" },
          );
          await activate();
          expect(f.requests).toHaveLength(requests);
          expect(attached).toBe(1);
        }
        script.rest = asHeld;
        nextAnswer.resolve();
        if (announced) await connect(f, pbx, 2, "session-1");
        const isFirstCaller = pbxHas.startsWith("itself");
        await endLeg(f, announced ? second.channel : first.channel);
        await f.waitForCondition(
          () => f.endedEvents.length === (announced ? 2 : 1),
        );
        expect(deletesOf(f, "chan-1")).toBe(isFirstCaller || announced ? 1 : 0);
        expect([...pbx.held.values()]).toEqual(
          isFirstCaller || announced ? [] : [second.channel],
        );
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        nextAnswer.resolve();
        f.cleanup();
      }
    },
  );

  it.each([
    "refuses_to_record",
    "records_under_another_name",
    "gives_the_tap_id_away_and_refuses",
    "ends_the_caller_while_it_taps",
    "ends_the_caller_while_recording_starts",
  ] as const)(
    "leaves no recording tap of its own behind, and no other channel touched, when PBX %s",
    async (pbxDoes) => {
      const pbx = pbxHolds();
      const taps: string[] = [];
      const other = {
        id: "snoop-in-session-1",
        name: "PJSIP/other-00000009",
        creationtime: new Date(Date.now() + 5_000).toISOString(),
      };
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, id, action] = url.pathname.split("/");
          if (kind === "recordings")
            return Promise.resolve(new Response(null, { status: 204 }));
          if (method !== "POST" || kind !== "channels") return undefined;
          if (action === "snoop") {
            return (async () => {
              const tap = {
                id: url.searchParams.get("snoopId")!,
                name: `Snoop/chan-1-${taps.length}`,
                creationtime: f.nextIso(1),
              };
              taps.push(tap.id);
              pbx.held.set(tap.id, tap);
              if (pbxDoes === "ends_the_caller_while_it_taps")
                await endLeg(f, inbound.channel);
              return Response.json(tap);
            })();
          }
          if (action !== "record") return undefined;
          return (async () => {
            const name = url.searchParams.get("name")!;
            if (pbxDoes === "ends_the_caller_while_recording_starts") {
              await endLeg(f, inbound.channel);
              return Response.json({ name });
            }
            if (pbxDoes === "records_under_another_name")
              return Response.json({ name: `${name}-2` });
            if (pbxDoes.startsWith("gives") && id === other.id)
              pbx.held.set(id, other);
            return Response.json({ message: "refused" }, { status: 409 });
          })();
        },
      });
      const inbound = f.makeInbound("chan-1");
      const setupFailed = vi.fn();
      f.gateway.controller.on("call.recording_setup_failed", setupFailed);
      try {
        await openHeldCall1(f, pbx, inbound);
        await f.gateway.activateAuthorizedRecording(
          "session-1",
          "token-1",
          new AbortController().signal,
        );
        const hasEnded = pbxDoes.startsWith("ends");
        if (hasEnded) await settled(f);
        expect(taps).toEqual(
          hasEnded
            ? ["snoop-in-session-1"]
            : ["snoop-in-session-1", "snoop-out-session-1"],
        );
        expect(setupFailed).toHaveBeenCalledTimes(hasEnded ? 0 : 2);
        const isReplaced = pbxDoes.startsWith("gives");
        expect(taps.map((id) => deletesOf(f, id))).toEqual(
          taps.map((id) => (isReplaced && id === other.id ? 0 : 1)),
        );
        if (!hasEnded) {
          expect(secondFrameIsSent(f, "session-1")).toBe(true);
          await endLeg(f, inbound.channel);
          await f.waitForCondition(() => f.endedEvents.length === 1);
        }
        await settled(f);
        expect([...pbx.held.values()]).toEqual(isReplaced ? [other] : []);
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on 26808ae569: what PBX said once decides, for every channel and until PBX refutes it
  /** The next caller got this id after the channel that had it ended. */
  const callerUnder = (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    id: string,
    creationtime = f.nextIso(1),
  ) => {
    const inbound = f.makeInbound("chan-1");
    inbound.channel = {
      ...inbound.channel,
      id,
      name: "PJSIP/carrier-trunk-00000009",
      creationtime,
    };
    return inbound;
  };
  const pressKey = (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    channel: AriChannel,
    digit = "2",
    named = channel,
  ) =>
    f.fireAri({
      type: "ChannelDtmfReceived",
      application: "drts-voice",
      channel: named,
      digit,
      duration_ms: 60,
      asterisk_id: "node-1",
      timestamp: new Date(
        Date.parse(channel.creationtime!) + 1_000,
      ).toISOString(),
    });

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["response", "socket", "bridge", "bridged"] as const).flatMap((before) =>
        (
          [
            "later_key",
            "later_hangup",
            "later_key_untimed",
            "older_key",
            "later_key_then_itself",
          ] as const
        ).flatMap((news) =>
          (["answers_once", "never_answers"] as const).map((pbxThen) => ({
            paired,
            before,
            news,
            pbxThen,
          })),
        ),
      ),
    ),
  )(
    "does not forget that PBX named another channel under em-1 (paired=$paired, before the $before, $news, PBX $pbxThen)",
    async ({ paired, before, news, pbxThen }) => {
      const pbx = pbxHolds();
      const asked: string[] = [];
      let reads = 0;
      let gate: ReturnType<typeof deferredWithReject<void>> | undefined;
      let isReadable = true;
      let isAdding: (() => void) | undefined;
      const added = deferredWithReject<void>();
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: async (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          if (channelId !== "em-1") return held;
          reads += 1;
          const isFirst = gate !== undefined;
          const first = gate;
          gate = undefined;
          await first?.promise;
          return isReadable || (isFirst && pbxThen === "answers_once")
            ? held
            : isBusy(held);
        },
        handleRequest: (method, url) => {
          const id = url.searchParams.get("channel");
          if (!url.pathname.endsWith("/addChannel") || id !== "em-1")
            return undefined;
          asked.push(pbx.held.get("em-1")?.name ?? "nobody");
          isAdding?.();
          return added.promise.then(() => new Response(null, { status: 204 }));
        },
      });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        const em1 = emLeg(1, em1Time);
        pbx.held.set("em-1", em1);
        const start = f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time);
        const isOurs = news === "older_key" || news === "later_key_then_itself";
        /** Nothing but this event says who has the id now. */
        const announce = async () => {
          const other = callerUnder(
            f,
            "em-1",
            news === "older_key"
              ? new Date(Date.parse(em1Time) - 1).toISOString()
              : f.nextIso(1),
          ).channel;
          if (!isOurs) pbx.held.set("em-1", other);
          if (news === "later_hangup")
            await endLeg(f, other, "ChannelHangupRequest");
          else if (news === "later_key_untimed") {
            await f.fireAri({
              type: "ChannelDtmfReceived",
              application: "drts-voice",
              channel: { id: "em-1", name: other.name },
              digit: "2",
              duration_ms: 60,
              asterisk_id: "node-1",
              timestamp: f.nextIso(1),
            });
          } else if (news === "older_key") {
            await f.fireAri({
              type: "ChannelDtmfReceived",
              application: "drts-voice",
              channel: other,
              digit: "2",
              duration_ms: 60,
              asterisk_id: "node-1",
              timestamp: other.creationtime,
            });
          } else await pressKey(f, other);
        };
        const hold = () => (gate = deferredWithReject<void>());
        const isRead = () => {
          const before = reads;
          return () => f.waitForCondition(() => reads > before);
        };
        if (before !== "bridged") added.resolve();

        if (before === "response") {
          // The id is known only from the response that is still on its way.
          await announce();
          isReadable = news === "later_key_then_itself";
          respondEm(f, 1, "em-1", em1Time);
        } else if (before === "socket") {
          const answer = hold();
          const read = isRead();
          respondEm(f, 1, "em-1", em1Time);
          await read();
          await announce();
          isReadable = news === "later_key_then_itself";
          answer.resolve();
        } else {
          respondEm(f, 1, "em-1", em1Time);
          await f.waitForMediaSocket(1);
          if (before === "bridge") {
            const answer = hold();
            const read = isRead();
            await f.fireAri(start);
            await read();
            await announce();
            isReadable = news === "later_key_then_itself";
            answer.resolve();
          } else {
            const adding = new Promise<void>((resolve) => (isAdding = resolve));
            await f.fireAri(start);
            await adding;
            await announce();
            isReadable = news === "later_key_then_itself";
            added.resolve();
          }
        }
        if (before === "response" || before === "socket") {
          await pause();
          await f.fireAri(start);
        }
        await pause();
        if (isOurs)
          await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        const isAsked = isOurs || before === "bridged";
        expect(asked).toEqual(isAsked ? [em1.name] : []);
        expect(f.mediaAttachedEvents).toHaveLength(isOurs ? 1 : 0);
        expect(f.mediaSockets).toHaveLength(
          isOurs || before === "bridge" || before === "bridged" ? 1 : 0,
        );
        if (isOurs) {
          f.sendMediaStart(0, "conn-em-1");
          await f.waitForCondition(
            () => f.native.bridge.get("session-1") !== undefined,
          );
          expect(secondFrameIsSent(f, "session-1")).toBe(true);
          isReadable = true;
          await endLeg(f, inbound.channel);
        }
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(isOurs ? 1 : 0);
        expect(deletesOf(f, "chan-1")).toBe(1);
        expect([...pbx.held.values()].map(({ name }) => name)).toEqual(
          isOurs ? [] : ["PJSIP/carrier-trunk-00000009"],
        );
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        added.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "an earlier channel",
          "an earlier time",
          "another PBX",
          "another id",
          "a claim that PBX refuted",
        ] as const
      ).map((news) => ({ paired, news })),
    ),
  )(
    "bridges em-1 while PBX cannot be read when the only news is about $news (paired=$paired)",
    async ({ paired, news }) => {
      const pbx = pbxHolds();
      let isReadable = true;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: async (channelId) => {
          const held = pbx.options.handleGetChannel(channelId);
          return isReadable || channelId !== "em-1" ? held : isBusy(held);
        },
      });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        pbx.held.set("em-1", emLeg(1, em1Time));
        const earlier = new Date(Date.parse(em1Time) - 1).toISOString();
        const announce = async () => {
          const { name } = callerUnder(f, "em-1").channel;
          const later = f.nextIso(1);
          await f.fireAri({
            type: "ChannelDtmfReceived",
            application: "drts-voice",
            channel: {
              id: news === "another id" ? "em-9" : "em-1",
              name,
              ...(news === "an earlier time"
                ? {}
                : {
                    creationtime:
                      news === "an earlier channel" ? earlier : later,
                  }),
            },
            digit: "2",
            duration_ms: 60,
            asterisk_id: news === "another PBX" ? "node-2" : "node-1",
            ...(news === "an earlier channel"
              ? {}
              : { timestamp: news === "an earlier time" ? earlier : later }),
          });
        };
        // PBX refutes the claim before it opens the media socket.
        if (news === "a claim that PBX refuted") await announce();
        respondEm(f, 1, "em-1", em1Time);
        await f.waitForMediaSocket(1);
        if (news !== "a claim that PBX refuted") await announce();
        isReadable = false;
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
        );
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        isReadable = true;
        await endLeg(f, inbound.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(1);
        expect([...pbx.held.keys()]).toEqual([]);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    (["start_window", "em_response", "em_bridge"] as const).flatMap((during) =>
      (
        ["next_caller", "unreadable", "first_caller", "caller_leaving"] as const
      ).map((pbxHas) => ({ during, pbxHas })),
    ),
  )(
    "sets up no media for a caller whose id PBX gave to the next one (named during the $during, then PBX has: $pbxHas)",
    async ({ during, pbxHas }) => {
      const pbx = scriptedPbx();
      const isFirst = pbxHas === "first_caller";
      const f = createReusedEmHttpFixture({
        paired: true,
        ...pbx.options,
        handleRequest: (_method, url) => {
          if (!url.pathname.endsWith("/addChannel")) return undefined;
          const isCaller = url.searchParams.get("channel") === "chan-1";
          return (async () => {
            // The caller is in the bridge. PBX is asked for media within 24 ms.
            if (isCaller && during === "start_window")
              setTimeout(() => void handOver(), 0);
            if (!isCaller && during === "em_bridge") await handOver();
            return new Response(null, { status: 204 });
          })();
        },
      });
      const handOver = async () => {
        const second = nextCaller(f).channel;
        const first = pbx.held.get("chan-1")!;
        if (pbxHas === "unreadable") pbx.script.rest = isBusy;
        if (pbxHas === "caller_leaving")
          pbx.script.rest = async (held) => {
            pbx.script.rest = asHeld;
            pbx.held.set("chan-1", second);
            await endLeg(f, first, "ChannelDestroyed");
            return held;
          };
        else if (!isFirst) pbx.held.set("chan-1", second);
        await pressKey(f, second);
      };
      try {
        const first = f.makeInbound("chan-1");
        pbx.held.set("chan-1", first.channel);
        await f.fireAri(first);
        if (during !== "start_window" || isFirst) {
          await f.waitForCreateCount(1);
          if (during === "em_response") await handOver();
          const em1Time = f.getCall1EmTime();
          pbx.held.set("em-1", emLeg(1, em1Time));
          respondEm(f, 1, "em-1", em1Time);
          await pause();
          await f.fireAri(
            f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
          );
        }
        await f.waitForCondition(() =>
          isFirst
            ? f.mediaAttachedEvents.length === 1
            : f.gateway.controller.activeCarrierCalls === 0,
        );
        expect(f.mediaAttachedEvents).toHaveLength(isFirst ? 1 : 0);
        expect(f.getCreateSeq()).toBe(
          during !== "start_window" || isFirst ? 1 : 0,
        );
        if (isFirst) await endLeg(f, first.channel);
        await settled(f);
        expect(deletesOf(f, "chan-1")).toBe(isFirst ? 1 : 0);
        expect([...pbx.held.keys()]).toEqual(isFirst ? [] : ["chan-1"]);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["next_caller", "unreadable", "first_caller"] as const).map(
        (pbxHas) => ({ paired, pbxHas }),
      ),
    ),
  )(
    "asks for no media when PBX named the next caller while it added chan-1 to the bridge (paired=$paired, then PBX has: $pbxHas)",
    async ({ paired, pbxHas }) => {
      const pbx = scriptedPbx();
      let first: AriStasisStartEvent | undefined;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleRequest: (_method, url) => {
          if (
            !url.pathname.endsWith("/addChannel") ||
            url.searchParams.get("channel") !== "chan-1"
          )
            return undefined;
          return (async () => {
            const second = nextCaller(f).channel;
            if (pbxHas !== "first_caller") pbx.held.set("chan-1", second);
            if (pbxHas === "unreadable") pbx.script.rest = isBusy;
            await pressKey(f, second);
            return new Response(null, { status: 204 });
          })();
        },
      });
      try {
        first = f.makeInbound("chan-1");
        pbx.held.set("chan-1", first.channel);
        await f.fireAri(first);
        if (pbxHas === "first_caller") {
          await f.waitForCreateCount(1);
          expect(f.rejectedEvents).toEqual([]);
          f.createGates[0]!.reject(new Error("refused"));
        }
        await settled(f);
        expect(f.getCreateSeq()).toBe(pbxHas === "first_caller" ? 1 : 0);
        expect(f.rejectedEvents).toHaveLength(1);
        expect(deletesOf(f, "chan-1")).toBe(pbxHas === "first_caller" ? 1 : 0);
        expect(pbx.held.has("chan-1")).toBe(pbxHas !== "first_caller");
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    (["in", "out"] as const).flatMap((direction) => [
      ...(["before_the_request", "during_the_request"] as const).flatMap(
        (when) =>
          (["destroyed_and_started", "started", "nothing"] as const).flatMap(
            (told) =>
              (["answers", "fails"] as const).map((pbxThen) => ({
                direction,
                now: "next_tap" as const,
                when,
                told,
                pbxThen,
              })),
          ),
      ),
      ...(["nobody", "itself_left_stasis", "itself"] as const).map((now) => ({
        direction,
        now,
        when: "before_the_request" as const,
        told: "destroyed_and_started" as const,
        pbxThen: "answers" as const,
      })),
      {
        direction,
        now: "itself" as const,
        when: "before_the_request" as const,
        told: "started" as const,
        pbxThen: "answers" as const,
      },
      {
        direction,
        now: "itself_left_stasis" as const,
        when: "during_the_request" as const,
        told: "destroyed_and_started" as const,
        pbxThen: "answers" as const,
      },
      {
        direction,
        now: "nobody" as const,
        when: "after_the_request" as const,
        told: "nothing" as const,
        pbxThen: "answers" as const,
      },
    ]),
  )(
    "records only the $direction tap on the caller who agreed (PBX has $now under its id $when, told: $told, then PBX $pbxThen)",
    async ({ direction, now, when, told, pbxThen }) => {
      const pbx = scriptedPbx();
      const tapId = `snoop-${direction}-session-1`;
      const recorded: string[] = [];
      let isTapReadable = true;
      let own: AriChannel | undefined;
      const later = {
        id: tapId,
        name: "Snoop/chan-2-99",
        creationtime: "",
      };
      const fromStasis = (type: string, channel: AriChannel) =>
        f.fireAri({
          type,
          application: "drts-voice",
          channel,
          args: [],
          cause: 16,
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
      const change = async () => {
        if (now === "itself") {
          // An end event about an earlier tap under this id, or its own start.
          if (told === "started") await fromStasis("StasisStart", own!);
          else {
            const creationtime = new Date(
              Date.parse(own!.creationtime!) - 1_000,
            ).toISOString();
            await f.fireAri({
              type: "ChannelDestroyed",
              application: "drts-voice",
              channel: { id: tapId, name: "Snoop/chan-1-old", creationtime },
              cause: 16,
              asterisk_id: "node-1",
              timestamp: own!.creationtime,
            });
          }
          return;
        }
        if (now === "itself_left_stasis") {
          await fromStasis("StasisEnd", own!);
          return;
        }
        pbx.held.delete(tapId);
        if (told === "destroyed_and_started")
          await fromStasis("ChannelDestroyed", own!);
        if (now === "nobody") return;
        later.creationtime = f.nextIso(1);
        pbx.held.set(tapId, later);
        if (told !== "nothing") await fromStasis("StasisStart", later);
        isTapReadable = pbxThen === "answers";
      };
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        handleGetChannel: (id) =>
          id === tapId && !isTapReadable
            ? isBusy(Response.json({}))
            : pbx.options.handleGetChannel(id),
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, id, action] = url.pathname.split("/");
          if (kind === "recordings")
            return Promise.resolve(new Response(null, { status: 204 }));
          if (method !== "POST" || kind !== "channels") return undefined;
          if (action === "snoop") {
            const spy = url.searchParams.get("spy");
            const tap = {
              id: url.searchParams.get("snoopId")!,
              name: `Snoop/chan-1-${spy}`,
              creationtime: f.nextIso(1),
            };
            pbx.held.set(tap.id, tap);
            if (tap.id === tapId) {
              own = tap;
              if (when === "before_the_request") {
                // The caller itself is still there.
                pbx.script.next = [
                  async (held) => {
                    await change();
                    return held;
                  },
                ];
              }
            }
            return Promise.resolve(Response.json(tap));
          }
          if (action !== "record") return undefined;
          return (async () => {
            if (id === tapId && when === "during_the_request") await change();
            const holder = pbx.held.get(id!);
            if (!holder)
              return Response.json({ message: "not found" }, { status: 404 });
            recorded.push(holder.name);
            if (id === tapId && when === "after_the_request") await change();
            return Response.json({ name: url.searchParams.get("name") });
          })();
        },
      });
      const armed = vi.fn();
      const setupFailed = vi.fn();
      f.gateway.on("call.recording_armed", armed);
      f.gateway.on("call.recording_setup_failed", setupFailed);
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        await f.gateway.activateAuthorizedRecording(
          "session-1",
          "token-1",
          new AbortController().signal,
        );
        const other = direction === "in" ? "out" : "in";
        const isOurs = now === "itself";
        const isLate = when !== "before_the_request";
        expect(recorded.sort()).toEqual(
          [
            `Snoop/chan-1-${other}`,
            ...(isOurs
              ? [`Snoop/chan-1-${direction}`]
              : isLate
                ? [now === "next_tap" ? later.name : own!.name]
                : []),
          ].sort(),
        );
        expect(
          armed.mock.calls.map(([event]) => event.direction).sort(),
        ).toEqual(isOurs ? ["in", "out"] : [other]);
        expect(
          setupFailed.mock.calls.map(([event]) => event.direction),
        ).toEqual(isOurs ? [] : [direction]);
        // What PBX recorded under this name is stopped and never accepted.
        const stop = `POST /ari/recordings/live/rec-${direction}-session-1/stop`;
        expect(f.requests.filter((r) => r === stop)).toHaveLength(
          isLate ? 1 : 0,
        );
        const segments = vi.fn();
        f.gateway.on("call.recording_segment_ready", segments);
        f.gateway.on("call.recording_segment_failed", segments);
        if (!isOurs) {
          await f.fireAri({
            type: "RecordingFinished",
            application: "drts-voice",
            recording: {
              name: `rec-${direction}-session-1`,
              format: "wav",
              state: "done",
              target_uri: `channel:${tapId}`,
            },
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
          expect(segments).not.toHaveBeenCalled();
        }
        expect(deletesOf(f, tapId)).toBe(now === "itself_left_stasis" ? 1 : 0);
        expect(secondFrameIsSent(f, "session-1")).toBe(true);
        isTapReadable = true;
        await endLeg(f, inbound.channel);
        await f.waitForCondition(() => f.endedEvents.length === 1);
        await f.waitForCondition(
          () => pbx.held.size === (now === "next_tap" ? 1 : 0),
        );
        expect([...pbx.held.values()]).toEqual(
          now === "next_tap" ? [later] : [],
        );
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    (["in", "out"] as const).flatMap((direction) =>
      (
        [
          "next_caller_presses_key",
          "next_caller_presses_key_unreadable",
          "call_ends",
          "call_ends_with_its_tap",
          "untimed_news_overtakes_each_answer",
        ] as const
      ).map((meanwhile) => ({ direction, meanwhile })),
    ),
  )(
    "accepts a $direction recording only of Call 1's caller ($meanwhile)",
    async ({ direction, meanwhile }) => {
      const pbx = scriptedPbx();
      const tapId = `snoop-${direction}-session-1`;
      const recorded: string[] = [];
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        handleGetChannel: async (id) => {
          const held = pbx.options.handleGetChannel(id);
          // The tap is still there when its caller's id has a new holder.
          if (
            id === tapId &&
            meanwhile === "untimed_news_overtakes_each_answer" &&
            recorded.includes(`Snoop/chan-1-${direction}`)
          ) {
            await f.fireAri({
              type: "StasisStart",
              application: "drts-voice",
              channel: { id: tapId, name: "Snoop/chan-2-99" },
              args: [],
              asterisk_id: "node-1",
              timestamp: f.nextIso(1),
            });
          }
          if (
            id === tapId &&
            meanwhile.startsWith("next_caller") &&
            pbx.held.get("chan-1")?.name === inbound?.channel.name
          ) {
            const next = callerUnder(f, "chan-1").channel;
            pbx.held.set("chan-1", next);
            if (meanwhile === "next_caller_presses_key_unreadable")
              pbx.script.rest = isBusy;
            void pressKey(f, next);
          }
          return held;
        },
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, id, action] = url.pathname.split("/");
          if (kind === "recordings")
            return Promise.resolve(new Response(null, { status: 204 }));
          if (method !== "POST" || kind !== "channels") return undefined;
          if (action === "snoop") {
            const tap = {
              id: url.searchParams.get("snoopId")!,
              name: `Snoop/chan-1-${url.searchParams.get("spy")}`,
              creationtime: f.nextIso(1),
            };
            pbx.held.set(tap.id, tap);
            return Promise.resolve(Response.json(tap));
          }
          if (action !== "record") return undefined;
          return (async () => {
            if (id === tapId && meanwhile === "call_ends_with_its_tap") {
              recorded.push(pbx.held.get(tapId)!.name!);
              pbx.held.delete(tapId);
              await endLeg(f, inbound!.channel);
              return Response.json({ name: url.searchParams.get("name") });
            }
            if (id === tapId && meanwhile === "call_ends") {
              // Nothing says that PBX gave the id of the tap away.
              pbx.held.set(tapId, {
                id: tapId,
                name: "Snoop/chan-2-99",
                creationtime: f.nextIso(1),
              });
              await endLeg(f, inbound!.channel);
            }
            recorded.push(pbx.held.get(id!)!.name!);
            return Response.json({ name: url.searchParams.get("name") });
          })();
        },
      });
      let inbound: ReturnType<typeof f.makeInbound> | undefined;
      const armed = vi.fn();
      const segments = vi.fn();
      f.gateway.on("call.recording_armed", armed);
      f.gateway.on("call.recording_segment_ready", segments);
      f.gateway.on("call.recording_segment_failed", segments);
      try {
        ({ inbound } = await openHeldCall1(f, pbx));
        await f.gateway.activateAuthorizedRecording(
          "session-1",
          "token-1",
          new AbortController().signal,
        );
        const isOurs = meanwhile === "call_ends_with_its_tap";
        const isOvertaken = meanwhile === "untimed_news_overtakes_each_answer";
        const earlier = direction === "in" ? [] : ["in"];
        const other = direction === "in" && isOvertaken ? ["out"] : [];
        expect(recorded).toEqual([
          ...earlier.map((d) => `Snoop/chan-1-${d}`),
          ...(meanwhile === "call_ends" ? ["Snoop/chan-2-99"] : []),
          ...(isOurs || isOvertaken ? [`Snoop/chan-1-${direction}`] : []),
          ...other.map((d) => `Snoop/chan-1-${d}`),
        ]);
        expect(armed.mock.calls.map(([event]) => event.direction)).toEqual([
          ...earlier,
          ...other,
        ]);
        await f.fireAri({
          type: "RecordingFinished",
          application: "drts-voice",
          recording: {
            name: `rec-${direction}-session-1`,
            format: "wav",
            state: "done",
            target_uri: `channel:${tapId}`,
          },
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        if (meanwhile === "next_caller_presses_key_unreadable" || isOvertaken)
          await endLeg(f, inbound.channel);
        await f.waitForCondition(() => f.endedEvents.length === 1);
        await f.waitForCondition(
          () => segments.mock.calls.length === (isOurs ? 1 : 0),
        );
        expect(deletesOf(f, tapId)).toBe(
          meanwhile.startsWith("next_caller") ? 1 : 0,
        );
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "handoff_check",
          "gone_check",
          "recording",
          "later_key",
          "later_key_untimed",
          "later_hangup",
          "later_start_untimed",
        ] as const
      ).flatMap((asks) =>
        (["next_caller", "nobody", "unreadable", "first_caller"] as const).map(
          (pbxHas) => ({ paired, asks, pbxHas }),
        ),
      ),
    ),
  )(
    "ends Call 1 as soon as PBX says that its caller is gone, and only then (paired=$paired, $asks, PBX has: $pbxHas)",
    async ({ paired, asks, pbxHas }) => {
      const pbx = scriptedPbx();
      const { script } = pbx;
      const isGone = pbxHas === "next_caller" || pbxHas === "nobody";
      const handOver = () => {
        if (pbxHas === "next_caller") pbx.held.set("chan-1", second.channel);
        if (pbxHas === "nobody") pbx.held.delete("chan-1");
        if (pbxHas === "unreadable") script.rest = isBusy;
      };
      let admissions = 0;
      const f = createReusedEmHttpFixture({
        paired,
        recordingEligible: true,
        ...pbx.options,
        beforeAdmit: () => void (admissions += 1),
        sessionOf: () => `session-${admissions}`,
        attachRecording: async () => {
          handOver();
          return { close: vi.fn() };
        },
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, id, action] = url.pathname.split("/");
          if (method === "GET" && kind === "bridges") {
            return Promise.resolve(
              Response.json({
                id,
                technology: "softmix",
                bridge_type: "mixing",
                channels: [...(f.bridgeMembers.get(id!) ?? [])],
              }),
            );
          }
          if (kind === "recordings")
            return Promise.resolve(isBusy(Response.json({})));
          if (action === "variable")
            return Promise.resolve(new Response(null, { status: 204 }));
          if (action === "record")
            return Promise.resolve(
              Response.json({ name: url.searchParams.get("name") }),
            );
          if (action !== "snoop") return undefined;
          const tap = {
            id: url.searchParams.get("snoopId")!,
            name: `Snoop/chan-1-${url.searchParams.get("spy")}`,
            creationtime: f.nextIso(1),
          };
          pbx.held.set(tap.id, tap);
          return Promise.resolve(Response.json(tap));
        },
      });
      const keys = vi.fn();
      const audio = vi.fn();
      const carrierEnded = vi.fn();
      f.gateway.on("call.carrier_dtmf", keys);
      f.gateway.on("audio.inbound", audio);
      f.gateway.controller.on("call.handoff_carrier_ended", carrierEnded);
      const first = f.makeInbound("chan-1");
      const second = nextCaller(f);
      try {
        await openHeldCall1(f, pbx, first);
        const signal = AbortSignal.timeout(1_000);
        if (asks !== "recording") handOver();
        if (asks === "handoff_check") {
          // Up is not told here, so the answer is no either way.
          const isUp = f.gateway.controller.verifyHandoffCarrierConnected(
            "session-1",
            "chan-1",
            signal,
          );
          expect(await isUp).toBe(false);
        } else if (asks === "gone_check") {
          const leg = { carrierChannelId: "chan-1" } as Parameters<
            typeof f.gateway.controller.verifyHandoffCarrierGone
          >[0];
          expect(
            await f.gateway.controller.verifyHandoffCarrierGone(leg, signal),
          ).toBe(pbxHas === "nobody");
        } else if (asks !== "recording") {
          // PBX names the next caller, and no other event follows.
          const { channel } = second;
          if (asks === "later_hangup")
            await endLeg(f, channel, "ChannelHangupRequest");
          else if (asks === "later_start_untimed")
            await f.fireAri({
              ...second,
              channel: { id: channel.id, name: channel.name },
            });
          else if (asks === "later_key") await pressKey(f, channel, "3");
          else
            await f.fireAri({
              type: "ChannelDtmfReceived",
              application: "drts-voice",
              channel: { id: channel.id, name: channel.name },
              digit: "3",
              duration_ms: 60,
              asterisk_id: "node-1",
              timestamp: f.nextIso(1),
            });
          await pause();
        } else {
          await f.gateway.activateAuthorizedRecording(
            "session-1",
            "token-1",
            signal,
          );
        }
        const [socket] = f.mediaSockets;
        const isCurrent = () =>
          f.gateway.controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          );
        // Neither a reconnect nor an event is needed.
        expect(isCurrent()).toBe(!isGone);
        await pause();
        expect(isCurrent()).toBe(!isGone);
        expect(f.native.bridge.get("session-1") !== undefined).toBe(!isGone);
        expect(f.gateway.controller.activeCarrierCalls).toBe(isGone ? 0 : 1);
        expect(f.bridgeMembers.size).toBe(isGone ? 0 : 1);
        expect(f.endedEvents).toHaveLength(isGone ? 1 : 0);
        expect(deletesOf(f, "em-1")).toBe(isGone ? 1 : 0);
        expect(deletesOf(f, "chan-1")).toBe(0);

        await pressKey(f, first.channel, "1");
        socket!.fire("message", { data: Buffer.alloc(160, 0x55) });
        expect(secondFrameIsSent(f, "session-1")).toBe(!isGone);
        expect(keys).toHaveBeenCalledTimes(isGone ? 0 : 1);
        expect(audio).toHaveBeenCalledTimes(isGone ? 0 : 1);

        if (pbxHas === "next_caller") {
          await f.fireAri(second);
          await connect(f, pbx, 2, "session-2");
        }
        script.rest = asHeld;
        // The event that tells when the caller left still counts, once.
        const leftAt = f.nextIso(1);
        await f.fireAri({
          type: "ChannelHangupRequest",
          application: "drts-voice",
          channel: first.channel,
          cause: 16,
          asterisk_id: "node-1",
          timestamp: leftAt,
        });
        await pause();
        await endLeg(f, first.channel);
        await endLeg(f, first.channel, "ChannelDestroyed");
        await f.waitForCondition(() => f.endedEvents.length === 1);
        expect(carrierEnded.mock.calls).toEqual([
          [
            expect.objectContaining({
              sessionId: "session-1",
              carrierChannelId: "chan-1",
              occurredAt: leftAt,
            }),
          ],
        ]);
        if (asks === "recording" && !paired) {
          expect(f.recordingEndedEvents).toEqual([
            expect.objectContaining({ sessionId: "session-1" }),
          ]);
        }
        if (pbxHas === "next_caller") {
          expect(secondFrameIsSent(f, "session-2")).toBe(true);
          expect(pbx.held.get("chan-1")).toBe(second.channel);
          await endLeg(f, second.channel);
          await f.waitForCondition(() => f.endedEvents.length === 2);
        }
        await f.waitForCondition(() => pbx.held.size === 0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([
    "in_time",
    "in_time_after_next_start",
    "after_30_s",
    "session_has_next_caller",
  ] as const)(
    "tells the late end of a lost call only while it matters (%s)",
    async (when) => {
      const pbx = scriptedPbx();
      let session = "session-1";
      const f = createReusedEmHttpFixture({
        paired: true,
        ...pbx.options,
        sessionOf: () => session,
      });
      const carrierEnded = vi.fn();
      f.gateway.controller.on("call.handoff_carrier_ended", carrierEnded);
      const clock = vi.spyOn(Date, "now");
      try {
        const { inbound: first } = await openHeldCall1(f, pbx);
        const second = nextCaller(f);
        pbx.held.set("chan-1", second.channel);
        const hasNext =
          when === "session_has_next_caller" ||
          when === "in_time_after_next_start";
        // Without a key, the start of the next caller ends the call.
        if (when !== "in_time_after_next_start") {
          await pressKey(f, second.channel);
          await f.waitForCondition(() => f.endedEvents.length === 1);
        } else session = "session-2";
        if (hasNext) {
          await f.fireAri(second);
          await connect(f, pbx, 2, session);
        }
        if (when === "after_30_s") {
          const now = Date.now();
          clock.mockReturnValue(now + 30_000);
        }
        await endLeg(f, first.channel);
        expect(
          carrierEnded.mock.calls.map(([event]) => event.sessionId),
        ).toEqual(when.startsWith("in_time") ? ["session-1"] : []);
        clock.mockRestore();
        if (hasNext) {
          expect(secondFrameIsSent(f, session)).toBe(true);
          await endLeg(f, second.channel);
        }
        await settled(f);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        clock.mockRestore();
        f.cleanup();
      }
    },
  );

  it.each(["unreadable", "next_caller", "first_caller"] as const)(
    "sets the notice clock on chan-1 only if PBX still has Call 1's caller there after it named a later one (PBX has: %s)",
    async (pbxHas) => {
      const pbx = scriptedPbx();
      const marked: (string | undefined)[] = [];
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleRequest: (_method, url) => {
          if (!url.pathname.endsWith("/variable")) return undefined;
          marked.push(pbx.held.get("chan-1")?.name);
          return Promise.resolve(
            isBusy(Response.json({})),
          ) as Promise<Response>;
        },
      });
      try {
        const { inbound: first } = await openHeldCall1(f, pbx);
        const second = nextCaller(f).channel;
        if (pbxHas !== "first_caller") pbx.held.set("chan-1", second);
        if (pbxHas === "unreadable") pbx.script.rest = isBusy;
        await pressKey(f, second);
        await expect(
          f.gateway.controller.observeRecordingNoticeTime(
            "session-1",
            "carrier-leg-1",
            AbortSignal.timeout(100),
          ),
        ).rejects.toThrow();
        const isFirst = pbxHas === "first_caller";
        expect(marked).toEqual(isFirst ? [first.channel.name] : []);
        await pause();
        expect(f.gateway.controller.activeCarrierCalls).toBe(
          pbxHas === "next_caller" ? 0 : 1,
        );
        await endLeg(f, first.channel);
        await settled(f);
        expect(deletesOf(f, "chan-1")).toBe(isFirst ? 1 : 0);
        expect([...pbx.held.values()]).toEqual(isFirst ? [] : [second]);
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on 7d93629f2f: one rule tells for every channel, at every moment, that its id has a later holder
  const later80ms = (timestamp: string) =>
    new Date(Date.parse(timestamp) + 80).toISOString();
  const untimed = ({ id, name }: AriChannel): AriChannel => ({ id, name });
  /** What PBX stores for 20 ms: 8 kHz, mono, 16-bit PCM. */
  const wavOf20Ms = () => {
    const wav = Buffer.alloc(44 + 320, 1);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8_000, 24);
    wav.writeUInt32LE(16_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(320, 40);
    return new Uint8Array(wav);
  };

  it.each(
    (["in", "out"] as const).flatMap((direction) =>
      (["before", "during"] as const).flatMap((when) =>
        (
          [
            "later start without its creation time",
            "later start, own creation time unknown",
            "later start in the same millisecond",
            "later start",
            "later start, PBX answers",
            "nothing",
            "nothing, itself",
            "nothing, itself, PBX answers",
          ] as const
        ).map((told) => ({ direction, when, told })),
      ),
    ),
  )(
    "accepts no recording and hangs up no tap unless PBX confirms that the $direction tap is still the one on Call 1's caller ($when the record request: $told)",
    async ({ direction, when, told }) => {
      const pbx = pbxHolds();
      const tapId = `snoop-${direction}-session-1`;
      const name = `rec-${direction}-session-1`;
      const isItself = told.includes("itself");
      const isAnswering = told.endsWith("PBX answers");
      const isOurs = isItself && isAnswering;
      let isTapReadable = true;
      let later: AriChannel | undefined;
      const recorded: string[] = [];
      const change = async () => {
        const own = pbx.held.get(tapId)!;
        isTapReadable = isAnswering;
        if (isItself) return;
        later = {
          id: tapId,
          name: "Snoop/chan-2-99",
          creationtime:
            told === "later start in the same millisecond"
              ? own.creationtime!
              : f.nextIso(1),
        };
        pbx.held.set(tapId, later);
        if (told === "nothing") return;
        await f.fireAri({
          type: "StasisStart",
          application: "drts-voice",
          channel:
            told === "later start without its creation time"
              ? untimed(later)
              : later,
          args: [],
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
      };
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        handleGetChannel: (id) =>
          id === tapId && !isTapReadable
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id),
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, id, action] = url.pathname.split("/");
          if (kind === "recordings")
            return Promise.resolve(
              method === "GET"
                ? new Response(wavOf20Ms())
                : new Response(null, { status: 204 }),
            );
          if (method !== "POST" || kind !== "channels") return undefined;
          if (action === "snoop") {
            const spy = url.searchParams.get("spy");
            const tap: AriChannel = {
              id: url.searchParams.get("snoopId")!,
              name: `Snoop/chan-1-${spy}`,
              creationtime: f.nextIso(1),
            };
            if (told === "later start, own creation time unknown")
              delete tap.creationtime;
            pbx.held.set(tap.id, tap);
            return (async () => {
              if (tap.id === tapId && when === "before") await change();
              return Response.json(tap);
            })();
          }
          if (action !== "record") return undefined;
          return (async () => {
            if (id === tapId && when === "during") await change();
            recorded.push(pbx.held.get(id!)!.name);
            return Response.json({ name: url.searchParams.get("name") });
          })();
        },
      });
      const armed = vi.fn();
      const segments = vi.fn();
      f.gateway.on("call.recording_armed", armed);
      f.gateway.on("call.recording_segment_ready", segments);
      f.gateway.on("call.recording_segment_failed", segments);
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        await f.gateway.activateAuthorizedRecording(
          "session-1",
          "token-1",
          new AbortController().signal,
        );
        const other = direction === "in" ? "out" : "in";
        expect(recorded).toHaveLength(when === "during" || isOurs ? 2 : 1);
        expect(
          armed.mock.calls.map(([event]) => event.direction).sort(),
        ).toEqual(isOurs ? ["in", "out"] : [other]);
        const stop = `POST /ari/recordings/live/${name}/stop`;
        expect(f.requests.filter((r) => r === stop)).toHaveLength(
          when === "during" && !isOurs ? 1 : 0,
        );
        await f.fireAri({
          type: "RecordingFinished",
          application: "drts-voice",
          recording: {
            name,
            format: "wav",
            state: "done",
            target_uri: `channel:${tapId}`,
          },
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await pause();
        expect(segments.mock.calls).toEqual(
          isOurs
            ? [
                [
                  expect.objectContaining({
                    sessionId: "session-1",
                    channel: direction,
                    durationMs: 20,
                  }),
                ],
              ]
            : [],
        );
        expect(secondFrameIsSent(f, "session-1")).toBe(true);
        expect(deletesOf(f, tapId)).toBe(0);
        // PBX can tell again who has the id. Until then nobody is hung up.
        if (told === "nothing, itself") isTapReadable = true;
        await endLeg(f, inbound.channel);
        await f.waitForCondition(() => f.endedEvents.length === 1);
        await f.waitForCondition(() => pbx.held.size === (later ? 1 : 0));
        await pause();
        expect([...pbx.held.values()]).toEqual(later ? [later] : []);
        expect(deletesOf(f, tapId)).toBe(isItself ? 1 : 0);
        expect(deletesOf(f, `snoop-${other}-session-1`)).toBe(1);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "a key without its creation time",
          "a key, own creation time unknown",
          "a key in the same millisecond",
          "a later key",
          "an earlier key",
          "its own end without the creation time",
          "its own hangup without the creation time",
        ] as const
      ).flatMap((news) =>
        (["next_caller", "unreadable", "first_caller"] as const)
          // Nothing says that another channel has the id then.
          .filter(
            (pbxHas) =>
              pbxHas !== "unreadable" ||
              news !== "its own hangup without the creation time",
          )
          .map((pbxHas) => ({ paired, news, pbxHas })),
      ),
    ),
  )(
    "asks for media only for the caller who is still there when PBX told $news while it added chan-1 to the bridge (paired=$paired, then PBX has: $pbxHas)",
    async ({ paired, news, pbxHas }) => {
      const pbx = scriptedPbx();
      const isFirst = pbxHas === "first_caller";
      const isOwnEnd = news.startsWith("its own");
      // That channel had the id before this caller.
      const isOld = news === "an earlier key";
      const goesOn = isFirst || (isOld && pbxHas === "unreadable");
      let admissions = 0;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAdmit: () => void (admissions += 1),
        sessionOf: () => `session-${admissions}`,
        beforeAddChannel: (_bridgeId, id) => {
          if (id !== "chan-1" || admissions > 1) return;
          if (!isFirst && !isOld) pbx.held.set("chan-1", second.channel);
          if (pbxHas === "unreadable") pbx.script.rest = isBusy;
          const timestamp = isOld
            ? new Date(Date.parse(startedAt) - 1).toISOString()
            : later80ms(startedAt);
          if (isOwnEnd) {
            void f.fireAri({
              type:
                news === "its own hangup without the creation time"
                  ? "ChannelHangupRequest"
                  : "ChannelDestroyed",
              application: "drts-voice",
              channel: untimed(first.channel),
              cause: 16,
              asterisk_id: "node-1",
              timestamp,
            });
            return;
          }
          void f.fireAri({
            type: "ChannelDtmfReceived",
            application: "drts-voice",
            channel:
              isOld || news === "a key without its creation time"
                ? untimed(second.channel)
                : second.channel,
            digit: "2",
            duration_ms: 60,
            asterisk_id: "node-1",
            timestamp,
          });
        },
      });
      const first = f.makeInbound("chan-1");
      const startedAt = first.channel.creationtime!;
      const second = nextCaller(f);
      if (news === "a key, own creation time unknown")
        delete first.channel.creationtime;
      if (news === "a key in the same millisecond")
        second.channel.creationtime = startedAt;
      try {
        pbx.held.set("chan-1", first.channel);
        await f.fireAri(first);
        if (goesOn || (isOld && pbxHas === "next_caller")) {
          await f.waitForCreateCount(1);
          const em1Time = f.getCall1EmTime();
          pbx.held.set("em-1", emLeg(1, em1Time));
          await attachCall(f, 1, em1Time);
          expect(secondFrameIsSent(f, "session-1")).toBe(true);
          pbx.script.rest = asHeld;
          await endLeg(f, first.channel);
          await settled(f);
          expect(pbx.held.size).toBe(0);
          return;
        }
        await f.waitForCondition(
          () => f.gateway.controller.activeCarrierCalls === 0,
        );
        expect(f.getCreateSeq()).toBe(0);
        expect(f.mediaAttachedEvents).toEqual([]);
        await endLeg(f, first.channel);
        await settled(f);
        expect(deletesOf(f, "chan-1")).toBe(0);
        expect([...pbx.held.values()]).toEqual([second.channel]);
        expect(f.bridgeMembers.size).toBe(0);

        pbx.script.rest = asHeld;
        await f.fireAri(second);
        await connect(f, pbx, 1, "session-2");
        await endLeg(f, second.channel);
        await settled(f);
        expect(pbx.held.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["no_start", "no_handshake", "attached"] as const).flatMap((stage) =>
        (
          [
            "key",
            "key_untimed",
            "start",
            "start_and_connect",
            "nothing_reconnect",
            "own_ChannelDestroyed",
          ] as const
        ).flatMap((told) =>
          (["next_caller", "nobody", "unreadable", "itself"] as const)
            .filter(
              (pbxHas) =>
                pbxHas === "next_caller" ||
                (pbxHas === "nobody"
                  ? told === "nothing_reconnect" ||
                    told === "own_ChannelDestroyed"
                  : !told.startsWith("start") &&
                    told !== "own_ChannelDestroyed"),
            )
            .map((pbxHas) => ({ paired, stage, told, pbxHas })),
        ),
      ),
    ),
  )(
    "ends the media of Call 1 as soon as PBX no longer has em-1 for it (paired=$paired, $stage, told: $told, PBX has: $pbxHas)",
    async ({ paired, stage, told, pbxHas }) => {
      const pbx = pbxHolds();
      const isUp = stage === "attached";
      // PBX still cannot tell when the handshake asks.
      const isRefused = stage === "no_handshake" && pbxHas === "unreadable";
      const isKept =
        (pbxHas === "unreadable" || pbxHas === "itself") && !isRefused;
      let isReadable = true;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        withPairedRecordingMethods: paired,
        handleGetChannel: (id) =>
          id === "em-1" && !isReadable
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id),
      });
      const audio = vi.fn();
      f.gateway.on("audio.inbound", audio);
      const segments = vi.fn();
      f.gateway.on("call.recording_segment_ready", segments);
      const { controller } = f.gateway;
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        const em1 = emLeg(1, em1Time);
        pbx.held.set("em-1", em1);
        respondEm(f, 1, "em-1", em1Time);
        await f.waitForMediaSocket(1);
        const start = f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time);
        if (stage !== "no_start") {
          await f.fireAri(start);
          await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        }
        if (isUp) {
          f.sendMediaStart(0, "conn-em-1");
          await f.waitForCondition(
            () => f.native.bridge.get("session-1") !== undefined,
          );
          expect(secondFrameIsSent(f, "session-1")).toBe(true);
          if (paired)
            await f.gateway.activateAuthorizedRecording("session-1", "token-1");
        }
        const [socket] = f.mediaSockets;
        // Audio that waits is given up at once, not when more is sent.
        const waiting = vi.fn();
        if (isUp) {
          socket!.fire("message", { data: "MEDIA_XOFF" });
          f.gateway.sendAudio(
            "session-1",
            new Uint8Array(160).fill(0x55),
            undefined,
            waiting,
          );
        }
        const binaries = () =>
          socket!.sent.filter((data) => typeof data !== "string").length;

        // PBX ended em-1. The event that says so is lost, unless it is `told`.
        const next = callerUnder(f, "em-1");
        next.timestamp = f.nextIso(1);
        if (pbxHas === "next_caller") pbx.held.set("em-1", next.channel);
        if (pbxHas === "nobody") pbx.held.delete("em-1");
        if (pbxHas === "unreadable") isReadable = false;
        if (told === "key") await pressKey(f, next.channel);
        else if (told === "key_untimed") {
          await f.fireAri({
            type: "ChannelDtmfReceived",
            application: "drts-voice",
            channel: untimed(next.channel),
            digit: "2",
            duration_ms: 60,
            asterisk_id: "node-1",
            timestamp: f.nextIso(1),
          });
        } else if (told === "own_ChannelDestroyed")
          await endLeg(f, em1, "ChannelDestroyed");
        else if (told === "nothing_reconnect") await reconnectAri(f);
        else {
          await f.fireAri(next);
          if (told === "start_and_connect")
            await connect(f, pbx, 2, "session-2");
        }
        await pause();
        const hasNext = told.startsWith("start");
        const isLive = () =>
          controller.isMediaConnectionLive("session-1", "conn-em-1");
        expect(isLive()).toBe(isKept || isRefused);
        expect(waiting).toHaveBeenCalledTimes(isUp && !isKept ? 1 : 0);
        if (isUp) socket!.fire("message", { data: "MEDIA_XON" });
        if (stage === "no_start" && isKept) {
          isReadable = true;
          await f.fireAri(start);
          await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        }
        if (!isUp) f.sendMediaStart(0, "conn-em-1");
        await pause();
        expect(
          controller.isMediaConnectionCurrent("session-1", "conn-em-1"),
        ).toBe(isKept);
        const sentBefore = binaries();
        audio.mockClear();
        socket!.fire("message", { data: Buffer.alloc(160, 0x55) });
        expect(audio).toHaveBeenCalledTimes(isKept ? 1 : 0);
        const isSent = secondFrameIsSent(f, "session-1");
        expect(isSent).toBe(isKept);
        if (!isKept) expect(binaries()).toBe(sentBefore);
        // Before the handshake the whole setup is taken back.
        const isOver = !isUp && !isKept;
        expect(controller.activeCarrierCalls).toBe(
          (isOver ? 0 : 1) + (hasNext ? 1 : 0),
        );
        expect(f.rejectedEvents).toHaveLength(isOver ? 1 : 0);
        expect(deletesOf(f, "chan-1")).toBe(isOver ? 1 : 0);

        isReadable = true;
        await endLeg(f, inbound.channel);
        await f.waitForCondition(
          () => controller.activeCarrierCalls === (hasNext ? 1 : 0),
        );
        if (isUp && paired) {
          // The caller's own end still closes the recording.
          await f.waitForCondition(() => segments.mock.calls.length === 2);
          expect(f.recordingEndedEvents).toEqual([
            expect.objectContaining({ sessionId: "session-1" }),
          ]);
        }
        expect(f.requests).not.toContain("DELETE /ari/channels/em-9");
        expect(deletesOf(f, "em-1")).toBe(isKept ? 1 : 0);
        if (told === "start_and_connect") {
          expect(secondFrameIsSent(f, "session-2")).toBe(true);
          await endLeg(f, next.channel);
        } else if (told === "start") {
          f.createGates[1]!.reject(new Error("refused"));
        }
        await settled(f);
        expect([...pbx.held.values()]).toEqual(
          pbxHas === "next_caller" && !hasNext
            ? [next.channel]
            : // Its socket was closed. PBX never told whose this is.
              isRefused
              ? [em1]
              : [],
        );
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["later_key", "later_key_untimed"] as const).map((told) => ({
        paired,
        told,
      })),
    ),
  )(
    "keeps the media of Call 1 while PBX cannot tell who has em-1, and asks again at the next event (paired=$paired, $told)",
    async ({ paired, told }) => {
      const pbx = pbxHolds();
      let isReadable = true;
      let reads = 0;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: (id) => {
          if (id === "em-1") reads += 1;
          return id === "em-1" && !isReadable
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id);
        },
      });
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        const { channel } = callerUnder(f, "em-1");
        pbx.held.set("em-1", channel);
        const press = () =>
          pressKey(
            f,
            channel,
            "2",
            told === "later_key" ? channel : untimed(channel),
          );
        isReadable = false;
        reads = 0;
        await press();
        await pause();
        expect(reads).toBe(3);
        expect(secondFrameIsSent(f, "session-1")).toBe(true);
        isReadable = true;
        await press();
        await pause();
        expect(reads).toBe(4);
        expect(secondFrameIsSent(f, "session-1")).toBe(false);
        await endLeg(f, inbound.channel);
        await settled(f);
        expect([...pbx.held.values()]).toEqual([channel]);
        expect(deletesOf(f, "em-1")).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    (["handoff_check", "next_start"] as const).flatMap((learned) =>
      (
        [
          "own_end_first",
          "next_hangup_first",
          "next_end_first",
          "StasisEnd_of_another_PBX_first",
          "ChannelHangupRequest_of_another_PBX_first",
        ] as const
      ).map((order) => ({ learned, order })),
    ),
  )(
    "tells the end of each call under chan-1 once, at its own time (Call 1 lost by the $learned, $order)",
    async ({ learned, order }) => {
      const pbx = pbxHolds();
      let session = "session-1";
      const f = createReusedEmHttpFixture({
        paired: true,
        ...pbx.options,
        withPairedRecordingMethods: true,
        sessionOf: () => session,
      });
      const { controller } = f.gateway;
      const carrierEnded = vi.fn();
      const segments = vi.fn();
      controller.on("call.handoff_carrier_ended", carrierEnded);
      f.gateway.on("call.recording_segment_ready", segments);
      try {
        const { inbound: first } = await openHeldCall1(f, pbx);
        await f.gateway.activateAuthorizedRecording("session-1", "token-1");
        const t0 = f.nextIso(100);
        const t1 = f.nextIso(50);
        const endAt = (
          channel: AriChannel,
          type: "StasisEnd" | "ChannelHangupRequest",
          timestamp: string,
          asterisk_id = "node-1",
        ) =>
          f.fireAri({
            type,
            application: "drts-voice",
            channel,
            asterisk_id,
            timestamp,
          });
        const second = nextCaller(f);
        pbx.held.set("chan-1", second.channel);
        session = "session-2";
        if (learned === "handoff_check") {
          expect(
            await controller.verifyHandoffCarrierConnected(
              "session-1",
              "chan-1",
              AbortSignal.timeout(1_000),
            ),
          ).toBe(false);
        }
        await f.fireAri(second);
        await connect(f, pbx, 2, "session-2");
        await f.gateway.activateAuthorizedRecording("session-2", "token-2");
        const t2 = f.nextIso(50);

        if (order === "next_hangup_first")
          await endAt(second.channel, "ChannelHangupRequest", t2);
        if (order === "next_end_first")
          await endAt(second.channel, "StasisEnd", t2);
        if (order.endsWith("of_another_PBX_first")) {
          await endAt(
            first.channel,
            order.startsWith("StasisEnd")
              ? "StasisEnd"
              : "ChannelHangupRequest",
            t0,
            "node-other",
          );
          expect(carrierEnded).not.toHaveBeenCalled();
        }
        await endAt(first.channel, "StasisEnd", t1);
        await endAt(first.channel, "StasisEnd", t2);
        if (order !== "next_end_first")
          await endAt(second.channel, "StasisEnd", t2);
        await f.waitForCondition(() => segments.mock.calls.length === 4);
        await settled(f);
        const ends = (calls: unknown[][]) =>
          (calls as [{ sessionId: string; occurredAt?: string }][])
            .map(([event]) => [event.sessionId, event.occurredAt])
            .sort();
        expect(ends(carrierEnded.mock.calls)).toEqual([
          ["session-1", t1],
          ["session-2", t2],
        ]);
        expect(
          f.recordingEndedEvents
            .map(({ sessionId, endedAt }) => [sessionId, endedAt])
            .sort(),
        ).toEqual([
          ["session-1", t1],
          ["session-2", t2],
        ]);
        expect(
          segments.mock.calls
            .map(([event]) => `${event.sessionId} ${event.channel}`)
            .sort(),
        ).toEqual([
          "session-1 in",
          "session-1 out",
          "session-2 in",
          "session-2 out",
        ]);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          "StasisEnd",
          "ChannelHangupRequest",
          "ChannelDestroyed",
          "key",
        ] as const
      ).map((type) => ({ paired, type })),
    ),
  )(
    "takes no $type of another PBX for one of Call 1's caller (paired=$paired)",
    async ({ paired, type }) => {
      const pbx = pbxHolds();
      const f = createReusedEmHttpFixture({ paired, ...pbx.options });
      const keys = vi.fn();
      f.gateway.on("call.carrier_dtmf", keys);
      f.gateway.controller.on("call.dtmf", keys);
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        await f.fireAri({
          type: type === "key" ? "ChannelDtmfReceived" : type,
          application: "drts-voice",
          channel: inbound.channel,
          digit: "1",
          duration_ms: 60,
          cause: 16,
          asterisk_id: "node-other",
          timestamp: f.nextIso(100),
        });
        await pause();
        expect(keys).not.toHaveBeenCalled();
        expect(f.endedEvents).toEqual([]);
        expect(secondFrameIsSent(f, "session-1")).toBe(true);
        await pressKey(f, inbound.channel);
        expect(keys).toHaveBeenCalledTimes(2);
        await endLeg(f, inbound.channel);
        await settled(f);
        expect(pbx.held.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["caller", "media"] as const).map((next) => ({ paired, next })),
    ),
  )(
    "ends the media of Call 1 once PBX confirms that em-1 is the $next of Call 2, although it could not tell at first (paired=$paired)",
    async ({ paired, next }) => {
      const pbx = pbxHolds();
      let isReadable = true;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: (id) =>
          id === "em-1" && !isReadable
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id),
      });
      const { controller } = f.gateway;
      const isCurrent = () =>
        controller.isMediaConnectionCurrent("session-1", "conn-em-1");
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        const later = callerUnder(f, "em-1");
        const second = next === "caller" ? later : f.makeInbound("chan-2");
        pbx.held.set(second.channel.id, second.channel);
        if (next === "caller") {
          isReadable = false;
          await pressKey(f, later.channel);
          await pause();
          expect(isCurrent()).toBe(true);
          isReadable = true;
          // Reads who has em-1 before it answers.
          await f.fireAri(second);
          await f.waitForCondition(() => !isCurrent());
          await connect(f, pbx, 2, "session-2");
        } else {
          await f.fireAri(second);
          await f.waitForCreateCount(2);
          const em2 = emLeg(2, f.getCall2EmTime());
          pbx.held.set("em-1", em2);
          // No event has named the new leg yet, only the response does.
          respondEm(f, 2, "em-1", em2.creationtime);
          await f.waitForMediaSocket(2);
          await f.waitForCondition(() => !isCurrent());
          await f.fireAri(
            f.makeEmStart("em-1", "conn-em-2", "session-2", em2.creationtime!),
          );
          f.sendMediaStart(1, "conn-em-2");
          await f.waitForCondition(
            () => f.native.bridge.get("session-2") !== undefined,
          );
        }
        expect(secondFrameIsSent(f, "session-1")).toBe(false);
        expect(secondFrameIsSent(f, "session-2")).toBe(true);
        expect(deletesOf(f, "em-1")).toBe(0);
        await endLeg(f, inbound.channel);
        await f.waitForCondition(() => controller.activeCarrierCalls === 1);
        expect(deletesOf(f, "em-1")).toBe(0);
        await endLeg(f, second.channel);
        await settled(f);
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    (["first", "second"] as const).flatMap((request) =>
      (
        [
          "next_caller",
          "unreadable",
          "unreadable_next_caller",
          "first_caller",
        ] as const
      ).map((pbxHas) => ({ request, pbxHas })),
    ),
  )(
    "arms the paired recording only if PBX still has Call 1's caller afterwards (changed during the $request request, then PBX has: $pbxHas)",
    async ({ request, pbxHas }) => {
      const pbx = scriptedPbx();
      const setupFailed = vi.fn();
      let variables = 0;
      const f = createReusedEmHttpFixture({
        paired: true,
        ...pbx.options,
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, id, action] = url.pathname.split("/");
          if (method === "GET" && kind === "bridges")
            return Promise.resolve(
              Response.json({
                id,
                technology: "softmix",
                bridge_type: "mixing",
                channels: [...(f.bridgeMembers.get(id!) ?? [])],
              }),
            );
          if (action !== "variable") return undefined;
          variables += 1;
          if (variables === (request === "first" ? 1 : 2)) {
            // Nothing but a readback can tell.
            if (pbxHas.endsWith("next_caller"))
              pbx.held.set("chan-1", nextCaller(f).channel);
            if (pbxHas.startsWith("unreadable")) pbx.script.rest = isBusy;
          }
          return Promise.resolve(new Response(null, { status: 204 }));
        },
      });
      f.gateway.on("call.recording_setup_failed", setupFailed);
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        await f.gateway.activateAuthorizedRecording("session-1", "token-1");
        await pause();
        const isUnreadable = pbxHas.startsWith("unreadable");
        expect(f.gateway.controller.activeCarrierCalls).toBe(
          pbxHas === "next_caller" ? 0 : 1,
        );
        expect(setupFailed).toHaveBeenCalledTimes(isUnreadable ? 1 : 0);
        // Whoever has the id now is asked for the recording made under it.
        const read = async () => {
          const before = f.requests.length;
          await expect(
            f.gateway.controller.readActivePairedRecording(
              "session-1",
              "carrier-leg-1",
              AbortSignal.timeout(1_000),
            ),
          ).rejects.toThrow();
          return f.requests.slice(before);
        };
        const reading = "GET /ari/channels/chan-1/variable";
        // A confirmed caller is not asked about again.
        if (pbxHas === "first_caller") expect(await read()).toEqual([reading]);
        else expect(await read()).not.toContain(reading);
        pbx.script.rest = asHeld;
        const isGone = pbxHas.endsWith("next_caller");
        expect((await read()).includes(reading)).toBe(!isGone);
        if (!isGone) await endLeg(f, inbound.channel);
        await f.waitForCondition(() => f.endedEvents.length === 1);
        expect(deletesOf(f, "chan-1")).toBe(isGone ? 0 : 1);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    (["response lost", "status 500", "status 409"] as const).flatMap((answer) =>
      (["readable", "unreadable"] as const).map((tap) => ({ answer, tap })),
    ),
  )(
    "stops what PBX may be recording after a failed record request ($answer, tap $tap)",
    async ({ answer, tap }) => {
      const pbx = pbxHolds();
      const tapId = "snoop-in-session-1";
      let isTapReadable = true;
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        handleGetChannel: (id) =>
          id === tapId && !isTapReadable
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id),
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, id, action] = url.pathname.split("/");
          if (kind === "recordings")
            return Promise.resolve(new Response(null, { status: 204 }));
          if (method !== "POST" || kind !== "channels") return undefined;
          if (action === "snoop") {
            const created = {
              id: url.searchParams.get("snoopId")!,
              name: `Snoop/chan-1-${url.searchParams.get("spy")}`,
              creationtime: f.nextIso(1),
            };
            pbx.held.set(created.id, created);
            return Promise.resolve(Response.json(created));
          }
          if (action !== "record") return undefined;
          if (id !== tapId)
            return Promise.resolve(
              Response.json({ name: url.searchParams.get("name") }),
            );
          if (tap === "unreadable") isTapReadable = false;
          return answer === "response lost"
            ? Promise.reject(new TypeError("fetch failed"))
            : Promise.resolve(
                Response.json(
                  { message: "no" },
                  { status: Number(answer.slice(-3)) },
                ),
              );
        },
      });
      const armed = vi.fn();
      f.gateway.on("call.recording_armed", armed);
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        await f.gateway.activateAuthorizedRecording("session-1", "token-1");
        expect(armed.mock.calls.map(([event]) => event.direction)).toEqual([
          "out",
        ]);
        expect(
          f.requests.filter(
            (r) => r === "POST /ari/recordings/live/rec-in-session-1/stop",
          ),
        ).toHaveLength(answer === "status 409" ? 0 : 1);
        expect(deletesOf(f, tapId)).toBe(tap === "readable" ? 1 : 0);
        isTapReadable = true;
        await endLeg(f, inbound.channel);
        await f.waitForCondition(() => pbx.held.size === 0);
        expect(deletesOf(f, tapId)).toBe(1);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(["before", "during", "accepted_but_unconfirmed"] as const)(
    "publishes under Call 1's name only what was recorded for it when Call 2 of its session asks for the same name (%s)",
    async (when) => {
      const pbx = pbxHolds();
      const isUnconfirmed = when === "accepted_but_unconfirmed";
      let isTapReadable = true;
      let records = 0;
      const finish = (asterisk_id: string) =>
        f.fireAri({
          type: "RecordingFinished",
          application: "drts-voice",
          recording: {
            name: "rec-in-session-1",
            format: "wav",
            state: "done",
            target_uri: "channel:snoop-in-session-1",
          },
          asterisk_id,
          timestamp: f.nextIso(1),
        });
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        handleGetChannel: (id) =>
          id === "snoop-in-session-1" && !isTapReadable
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id),
        sessionOf: () => "session-1",
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, , action] = url.pathname.split("/");
          if (kind === "recordings")
            return Promise.resolve(
              method === "GET"
                ? new Response(wavOf20Ms())
                : new Response(null, { status: 204 }),
            );
          if (method !== "POST" || kind !== "channels") return undefined;
          if (action === "snoop") {
            const created = {
              id: url.searchParams.get("snoopId")!,
              name: `Snoop/${records}-${url.searchParams.get("spy")}`,
              creationtime: f.nextIso(1),
            };
            pbx.held.set(created.id, created);
            return Promise.resolve(Response.json(created));
          }
          if (action !== "record") return undefined;
          records += 1;
          if (isUnconfirmed && records === 3) isTapReadable = false;
          if (records <= 2 || isUnconfirmed)
            return Promise.resolve(
              Response.json({ name: url.searchParams.get("name") }),
            );
          return (async () => {
            if (records === 3 && when === "during") await finish("node-1");
            return Response.json({ message: "exists" }, { status: 409 });
          })();
        },
      });
      const segments = vi.fn();
      f.gateway.on("call.recording_segment_ready", segments);
      f.gateway.on("call.recording_segment_failed", segments);
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        await f.gateway.activateAuthorizedRecording("session-1", "token-1");
        await endLeg(f, inbound.channel);
        await f.waitForCondition(() => pbx.held.size === 0);
        const second = nextCaller(f);
        pbx.held.set("chan-1", second.channel);
        await f.fireAri(second);
        await connect(f, pbx, 2, "session-1");
        await f.gateway.activateAuthorizedRecording("session-1", "token-2");
        expect(records).toBe(4);
        isTapReadable = true;
        if (when === "before") {
          await finish("node-other");
          await pause();
          expect(segments).not.toHaveBeenCalled();
          await finish("node-1");
        }
        if (isUnconfirmed) await finish("node-1");
        await pause();
        // PBX may have recorded another channel under that name.
        expect(segments.mock.calls).toEqual(
          isUnconfirmed
            ? []
            : [
                [
                  expect.objectContaining({
                    sessionId: "session-1",
                    channel: "in",
                    durationMs: 20,
                  }),
                ],
              ],
        );
        await endLeg(f, second.channel);
        await f.waitForCondition(() => pbx.held.size === 0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    (["in", "out"] as const).flatMap((direction) =>
      (["snoop", "record"] as const).map((request) => ({
        direction,
        request,
      })),
    ),
  )(
    "hangs up no $direction tap that PBX cannot confirm and accepts no recording of it when Call 1 ends during the $request request",
    async ({ direction, request }) => {
      const pbx = pbxHolds();
      const tapId = `snoop-${direction}-session-1`;
      const name = `rec-${direction}-session-1`;
      let isTapReadable = true;
      let later: AriChannel | undefined;
      let inbound: ReturnType<typeof f.makeInbound> | undefined;
      const endCall = async () => {
        // Nothing says that PBX gave the id of the tap away.
        later = {
          id: tapId,
          name: "Snoop/chan-2-99",
          creationtime: f.nextIso(1),
        };
        pbx.held.set(tapId, later);
        isTapReadable = false;
        pbx.held.delete("chan-1");
        await endLeg(f, inbound!.channel);
      };
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        handleGetChannel: (id) =>
          id === tapId && !isTapReadable
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id),
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, id, action] = url.pathname.split("/");
          if (kind === "recordings")
            return Promise.resolve(
              method === "GET"
                ? new Response(wavOf20Ms())
                : new Response(null, { status: 204 }),
            );
          if (method !== "POST" || kind !== "channels") return undefined;
          if (action !== "snoop" && action !== "record") return undefined;
          const spy = url.searchParams.get("spy");
          const answer =
            action === "snoop"
              ? {
                  id: url.searchParams.get("snoopId")!,
                  name: `Snoop/chan-1-${spy}`,
                  creationtime: f.nextIso(1),
                }
              : { name: url.searchParams.get("name") };
          if (action === "snoop")
            pbx.held.set(answer.id!, answer as AriChannel);
          return (async () => {
            if (action === request && (answer.id ?? id) === tapId)
              await endCall();
            return Response.json(answer);
          })();
        },
      });
      const segments = vi.fn();
      f.gateway.on("call.recording_segment_ready", segments);
      try {
        ({ inbound } = await openHeldCall1(f, pbx));
        await f.gateway.activateAuthorizedRecording("session-1", "token-1");
        await f.fireAri({
          type: "RecordingFinished",
          application: "drts-voice",
          recording: {
            name,
            format: "wav",
            state: "done",
            target_uri: `channel:${tapId}`,
          },
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
        await f.waitForCondition(() => f.endedEvents.length === 1);
        await f.waitForCondition(() => pbx.held.size === 1);
        await pause();
        expect(segments).not.toHaveBeenCalled();
        expect(deletesOf(f, tapId)).toBe(0);
        expect([...pbx.held.values()]).toEqual([later]);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(["next_call", "another_pbx"] as const)(
    "hangs up Call 1's tap while PBX cannot tell who has its id unless the %s named another one",
    async (who) => {
      const pbx = pbxHolds();
      const tapId = "snoop-in-session-1";
      const isNext = who === "next_call";
      const firstRead = deferredWithReject<Response>();
      const callerRead = deferredWithReject<void>();
      let phase: "open" | "ending" | "asking" | "named" = "open";
      let tapped = 0;
      const isBusyNow = () =>
        Response.json({ message: "busy" }, { status: 503 });
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        sessionOf: () => "session-1",
        handleGetChannel: async (id) => {
          if (id === tapId && phase === "ending") {
            phase = "asking";
            return firstRead.promise;
          }
          if (id === tapId && phase === "named") return isBusyNow();
          if (id === "chan-2" && phase === "named") await callerRead.promise;
          return pbx.options.handleGetChannel(id);
        },
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, , action] = url.pathname.split("/");
          if (kind === "recordings")
            return Promise.resolve(new Response(null, { status: 204 }));
          if (method !== "POST" || kind !== "channels") return undefined;
          if (action === "snoop") {
            const tap = {
              id: url.searchParams.get("snoopId")!,
              name: `Snoop/${++tapped}`,
              creationtime: f.nextIso(1),
            };
            pbx.held.set(tap.id, tap);
            if (tapped === 3) phase = "named";
            return Promise.resolve(Response.json(tap));
          }
          return action === "record"
            ? Promise.resolve(
                Response.json({ name: url.searchParams.get("name") }),
              )
            : undefined;
        },
      });
      const armed = vi.fn();
      f.gateway.on("call.recording_armed", armed);
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        await f.gateway.activateAuthorizedRecording("session-1", "token-1");
        expect(armed).toHaveBeenCalledTimes(2);
        phase = "ending";
        if (!isNext) {
          await f.fireAri({
            type: "StasisStart",
            application: "drts-voice",
            channel: {
              id: tapId,
              name: "Snoop/chan-2-99",
              creationtime: f.nextIso(1),
            },
            args: [],
            asterisk_id: "node-other",
            timestamp: f.nextIso(1),
          });
          phase = "named";
          pbx.held.delete("chan-1");
          await endLeg(f, inbound.channel);
          await f.waitForCondition(() => pbx.held.size === 0);
          expect(deletesOf(f, tapId)).toBe(1);
          return;
        }
        // PBX ended Call 1's tap without an event. Call 2 has the same session,
        // and its own tap gets the id while Call 1's is looked up.
        pbx.held.delete(tapId);
        const second = f.makeInbound("chan-2");
        pbx.held.set("chan-2", second.channel);
        await f.fireAri(second);
        await connect(f, pbx, 2, "session-1");
        pbx.held.delete("chan-1");
        await endLeg(f, inbound.channel);
        await f.waitForCondition(() => phase === "asking");
        const activated = f.gateway.activateAuthorizedRecording(
          "session-1",
          "token-2",
        );
        await f.waitForCondition(() => phase === "named");
        firstRead.resolve(isBusyNow());
        await pause();
        expect(deletesOf(f, tapId)).toBe(0);
        phase = "open";
        callerRead.resolve();
        await activated;
        expect(armed).toHaveBeenCalledTimes(4);
        await endLeg(f, second.channel);
        await f.waitForCondition(() => pbx.held.size === 0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([true, false] as const)(
    "sets up Call 1 although another PBX tells the end of a channel like its caller at each readback (paired=%s)",
    async (paired) => {
      const pbx = pbxHolds();
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: async (id) => {
          const channel = pbx.held.get(id);
          if (channel)
            await f.fireAri({
              type: "StasisEnd",
              application: "drts-voice",
              channel,
              asterisk_id: "node-other",
              timestamp: f.nextIso(100),
            });
          return pbx.options.handleGetChannel(id);
        },
      });
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        const reads = f.requests.filter(
          (r) => r === "GET /ari/channels/chan-1",
        ).length;
        const answers = f.requests.indexOf("POST /ari/channels/chan-1/answer");
        // Each look is good at once.
        expect(
          f.requests
            .slice(0, answers)
            .filter((r) => r === "GET /ari/channels/chan-1"),
        ).toHaveLength(1);
        expect(reads).toBe(2);
        await endLeg(f, inbound.channel);
        await settled(f);
        expect(pbx.held.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(Array.from({ length: 9 }, (_, failing) => ({ failing })))(
    "stops Call 1's media before Call 2 is served by the same em-1, whenever PBX can tell again (after $failing failed readbacks)",
    async ({ failing }) => {
      const pbx = pbxHolds();
      let left = 0;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: (id) =>
          id === "em-1" && left > 0 && left--
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id),
      });
      const { controller } = f.gateway;
      const isCurrent = (call: 1 | 2) =>
        controller.isMediaConnectionCurrent(
          `session-${call}`,
          `conn-em-${call}`,
        );
      try {
        await openHeldCall1(f, pbx);
        const second = f.makeInbound("chan-2");
        pbx.held.set("chan-2", second.channel);
        await f.fireAri(second);
        await f.waitForCreateCount(2);
        const em2 = emLeg(2, f.getCall2EmTime());
        pbx.held.set("em-1", em2);
        const start = f.makeEmStart(
          "em-1",
          "conn-em-2",
          "session-2",
          em2.creationtime!,
        );
        start.channel = em2;
        left = failing;
        await f.fireAri(start);
        respondEm(f, 2, "em-1", em2.creationtime);
        await pause();
        const [isFirst, isSecond] = [isCurrent(1), isCurrent(2)];
        expect(isFirst && isSecond).toBe(false);
        if (left === 0) expect(isFirst).toBe(false);
        await endLeg(f, second.channel);
        await f.waitForCondition(() => f.endedEvents.length >= 1);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (
        [
          ["caller", "itself"],
          ["media", "itself"],
          ["both", "itself"],
          ["caller", "next_caller"],
          ["caller", "unreadable"],
          ["media", "next_caller"],
          ["media", "unreadable"],
          ["media_while_asking_about_caller", "itself"],
          ["media_while_asking_about_caller", "next_caller"],
          ["caller_while_asking_about_media", "itself"],
          ["caller_while_asking_about_media", "next_caller"],
          ["ended_caller", "itself"],
          ["ended_caller", "next_caller"],
          ["ended_caller", "unreadable"],
        ] as const
      ).flatMap(([doubt, pbxHas]) =>
        (["before", "after"] as const).map((answers) => ({
          paired,
          doubt,
          pbxHas,
          answers,
        })),
      ),
    ),
  )(
    "serves Call 1 only if PBX confirms both ends once em-1 was added (paired=$paired, told about: $doubt, PBX has: $pbxHas and tells it $answers it added em-1)",
    async ({ paired, doubt, pbxHas, answers }) => {
      const pbx = pbxHolds();
      const added = deferredWithReject<void>();
      let isAdding = false;
      let busyId: string | undefined;
      let onRead: { id: string; tell: () => Promise<void> } | undefined;
      let inbound: ReturnType<typeof f.makeInbound> | undefined;
      /** Another channel under this id. Only PBX can tell which one has it. */
      const tell = async (id: "chan-1" | "em-1", isLast = true) => {
        const other = callerUnder(f, id).channel;
        if (isLast && pbxHas === "next_caller") pbx.held.set(id, other);
        if (isLast && pbxHas === "unreadable") busyId = id;
        await pressKey(f, other, "2", untimed(other));
      };
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: async (id) => {
          if (isAdding && answers === "after") {
            await added.promise;
            // Longer than em-1, so that nothing else ends the call first.
            if (id === "chan-1")
              await new Promise((resolve) => setTimeout(resolve, 3));
          }
          const answer =
            id === busyId
              ? Response.json({ message: "busy" }, { status: 503 })
              : pbx.options.handleGetChannel(id);
          if (onRead?.id === id) {
            const { tell: tellNow } = onRead;
            onRead = undefined;
            await tellNow();
          }
          return answer;
        },
        handleRequest: (method, url) => {
          if (
            !url.pathname.endsWith("/addChannel") ||
            url.searchParams.get("channel") !== "em-1"
          )
            return undefined;
          isAdding = true;
          const news = (async () => {
            if (doubt === "caller" || doubt === "both") await tell("chan-1");
            if (doubt === "media" || doubt === "both") await tell("em-1");
            if (doubt === "media_while_asking_about_caller") {
              onRead = { id: "chan-1", tell: () => tell("em-1") };
              await tell("chan-1", false);
            }
            if (doubt === "caller_while_asking_about_media") {
              onRead = { id: "em-1", tell: () => tell("chan-1") };
              await tell("em-1", false);
            }
            if (doubt === "ended_caller") {
              // Without a creation time it can be about an earlier channel.
              if (pbxHas === "unreadable") busyId = "chan-1";
              if (pbxHas === "next_caller")
                pbx.held.set("chan-1", callerUnder(f, "chan-1").channel);
              await endLeg(
                f,
                untimed(inbound!.channel),
                "ChannelHangupRequest",
              );
            }
          })();
          return (answers === "before" ? news : Promise.resolve()).then(() => {
            setTimeout(() => added.resolve(), 2);
            return new Response(null, { status: 204 });
          });
        },
      });
      try {
        inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1 = emLeg(1, f.getCall1EmTime());
        pbx.held.set("em-1", em1);
        const start = f.makeEmStart(
          "em-1",
          "conn-em-1",
          "session-1",
          em1.creationtime!,
        );
        start.channel = em1;
        await f.fireAri(start);
        respondEm(f, 1, "em-1", em1.creationtime);
        await f.waitForMediaSocket(1);
        for (let i = 0; i < 6; i++) await pause();
        const isServed = pbxHas === "itself";
        expect(f.mediaAttachedEvents).toHaveLength(isServed ? 1 : 0);
        expect(f.gateway.controller.activeCarrierCalls).toBe(isServed ? 1 : 0);
        busyId = undefined;
        if (isServed) {
          f.sendMediaStart(0, "conn-em-1");
          await f.waitForCondition(
            () => f.native.bridge.get("session-1") !== undefined,
          );
          expect(secondFrameIsSent(f, "session-1")).toBe(true);
          await endLeg(f, inbound.channel);
        }
        await settled(f);
        // Nobody hangs up a channel that PBX could not confirm.
        const left = {
          itself: [],
          next_caller: ["PJSIP/carrier-trunk-00000009"],
          // Nothing says that somebody else has the id of an ended caller.
          unreadable:
            doubt === "ended_caller"
              ? []
              : [doubt === "media" ? em1.name : inbound.channel.name],
        }[pbxHas];
        expect([...pbx.held.values()].map(({ name }) => name)).toEqual(left);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    (
      ["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const
    ).flatMap((type) =>
      (["itself", "nobody", "next_caller", "unreadable"] as const).map(
        (pbxHas) => ({ type, pbxHas }),
      ),
    ),
  )(
    "asks PBX at once who has chan-1 when a $type without a creation time is about Call 1's caller, and marks nobody until it tells (PBX has: $pbxHas)",
    async ({ type, pbxHas }) => {
      const pbx = pbxHolds();
      const marked: (string | undefined)[] = [];
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleRequest: (_method, url) => {
          if (!url.pathname.endsWith("/variable")) return undefined;
          marked.push(pbx.held.get("chan-1")?.name);
          return Promise.resolve(Response.json({}, { status: 503 }));
        },
      });
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        const second = nextCaller(f).channel;
        if (pbxHas === "nobody") pbx.held.delete("chan-1");
        if (pbxHas === "next_caller") pbx.held.set("chan-1", second);
        if (pbxHas === "unreadable") pbx.setReadable(false);
        await endLeg(f, untimed(inbound.channel), type);
        await pause();
        const isLive = pbxHas === "itself" || pbxHas === "unreadable";
        expect(f.gateway.controller.activeCarrierCalls).toBe(isLive ? 1 : 0);
        expect(secondFrameIsSent(f, "session-1")).toBe(isLive);
        await expect(
          f.gateway.controller.observeRecordingNoticeTime(
            "session-1",
            "carrier-leg-1",
            AbortSignal.timeout(100),
          ),
        ).rejects.toThrow();
        expect(marked).toEqual(
          pbxHas === "itself" ? [inbound.channel.name] : [],
        );
        pbx.setReadable(true);
        if (isLive) await endLeg(f, inbound.channel);
        await settled(f);
        expect([...pbx.held.values()]).toEqual(
          pbxHas === "next_caller" ? [second] : [],
        );
      } finally {
        f.cleanup();
      }
    },
  );

  it("has no doubt about a caller and a tap without a creation time when a late event is about an earlier channel", async () => {
    const pbx = pbxHolds();
    const tapId = "snoop-in-session-1";
    let isBusyNow = false;
    const f = createReusedEmHttpFixture({
      paired: false,
      recordingEligible: true,
      ...pbx.options,
      handleGetChannel: (id) =>
        isBusyNow && id !== "em-1"
          ? Response.json({ message: "busy" }, { status: 503 })
          : pbx.options.handleGetChannel(id),
      attachRecording: async () => ({ close: vi.fn() }),
      handleRequest: (method, url): Promise<Response> | undefined => {
        const [, , kind, , action] = url.pathname.split("/");
        if (kind === "recordings")
          return Promise.resolve(new Response(null, { status: 204 }));
        if (method !== "POST" || kind !== "channels") return undefined;
        if (action === "snoop") {
          const tap = {
            id: url.searchParams.get("snoopId")!,
            name: `Snoop/chan-1-${url.searchParams.get("spy")}`,
          };
          pbx.held.set(tap.id, tap);
          return Promise.resolve(Response.json(tap));
        }
        return action === "record"
          ? Promise.resolve(
              Response.json({ name: url.searchParams.get("name") }),
            )
          : undefined;
      },
    });
    const armed = vi.fn();
    f.gateway.on("call.recording_armed", armed);
    try {
      const before = f.nextIso(1);
      const inbound = f.makeInbound("chan-1");
      const { creationtime } = inbound.channel;
      inbound.channel = untimed(inbound.channel);
      await openHeldCall1(f, pbx, inbound);
      await f.gateway.activateAuthorizedRecording("session-1", "token-1");
      expect(armed).toHaveBeenCalledTimes(2);
      expect(Date.parse(before)).toBeLessThan(Date.parse(creationtime!));
      const asked = f.requests.length;
      for (const id of ["chan-1", tapId])
        await f.fireAri({
          type: "ChannelDtmfReceived",
          application: "drts-voice",
          channel: { id, name: "PJSIP/carrier-trunk-00000009" },
          digit: "2",
          duration_ms: 60,
          asterisk_id: "node-1",
          timestamp: before,
        });
      await pause();
      expect(f.requests).toHaveLength(asked);
      // So both are hung up although PBX cannot tell who has the ids.
      isBusyNow = true;
      await endLeg(f, inbound.channel);
      await f.waitForCondition(() => pbx.held.size === 0);
      expect(deletesOf(f, "chan-1")).toBe(1);
      expect(deletesOf(f, tapId)).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it.each(["the end of em-1", "the end of the caller"] as const)(
    "ends the media of Call 1 once when PBX tells %s while it is asked who has em-1",
    async (told) => {
      const pbx = pbxHolds();
      const asked = deferredWithReject<void>();
      const answer = deferredWithReject<void>();
      let isGated = false;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: async (id) => {
          if (id === "em-1" && isGated) {
            isGated = false;
            asked.resolve();
            await answer.promise;
          }
          return pbx.options.handleGetChannel(id);
        },
      });
      const legEnded = vi.fn();
      f.gateway.controller.on("media.leg_ended", legEnded);
      try {
        const { inbound, em1 } = await openHeldCall1(f, pbx);
        const { channel } = callerUnder(f, "em-1");
        pbx.held.set("em-1", channel);
        isGated = true;
        await pressKey(f, channel);
        await asked.promise;
        const isLeg = told === "the end of em-1";
        await endLeg(
          f,
          isLeg ? em1 : inbound.channel,
          isLeg ? "ChannelDestroyed" : "StasisEnd",
        );
        answer.resolve();
        await pause();
        expect(legEnded).toHaveBeenCalledTimes(isLeg ? 1 : 0);
        if (isLeg) await endLeg(f, inbound.channel);
        await settled(f);
        expect(f.endedEvents).toHaveLength(1);
        expect(deletesOf(f, "em-1")).toBe(0);
        expect([...pbx.held.values()]).toEqual([channel]);
      } finally {
        f.cleanup();
      }
    },
  );

  it("takes the notice time only from the PBX of Call 1's caller", async () => {
    const pbx = pbxHolds();
    const f = createReusedEmHttpFixture({
      paired: false,
      ...pbx.options,
      handleRequest: (_method, url) => {
        if (!url.pathname.endsWith("/variable")) return undefined;
        const observe = (asterisk_id: string, timestamp: string) =>
          f.fireAri({
            type: "ChannelVarset",
            application: "drts-voice",
            channel: inbound!.channel,
            variable: url.searchParams.get("variable")!,
            value: url.searchParams.get("value")!,
            asterisk_id,
            timestamp,
          });
        return (async () => {
          await observe("node-other", f.nextIso(1));
          await observe("node-1", (noticedAt = f.nextIso(50)));
          return new Response(null, { status: 204 });
        })();
      },
    });
    let inbound: ReturnType<typeof f.makeInbound> | undefined;
    let noticedAt: string | undefined;
    try {
      ({ inbound } = await openHeldCall1(f, pbx));
      const observed = await f.gateway.controller.observeRecordingNoticeTime(
        "session-1",
        "carrier-leg-1",
        AbortSignal.timeout(1_000),
      );
      expect(observed.occurredAt).toBe(noticedAt);
      await endLeg(f, inbound.channel);
      await settled(f);
    } finally {
      f.cleanup();
    }
  });

  it.each(Array.from({ length: 6 }, (_, failing) => failing))(
    "ends Call 1 whenever PBX confirms that a refused caller has its id (after %s failed readbacks)",
    async (failing) => {
      const pbx = pbxHolds();
      let left = 0;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: (id) =>
          id === "chan-1" && left > 0 && left--
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id),
      });
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        const refused = callerUnder(f, "chan-1");
        refused.channel.name = "PJSIP/other-trunk-00000009";
        pbx.held.set("chan-1", refused.channel);
        left = failing;
        await f.fireAri(refused);
        await pause();
        expect(pbx.held.has("chan-1")).toBe(false);
        expect(f.gateway.controller.activeCarrierCalls).toBe(0);
        await endLeg(f, inbound.channel);
        await settled(f);
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on 3a76738981: the end of a tap does not tell whom PBX recorded, and no handshake opens what PBX has not confirmed
  it.each(
    (["in", "out"] as const).flatMap((direction) =>
      (["before", "after"] as const).flatMap((finished) =>
        (
          [
            "nobody, own end told",
            "nobody, own end not told",
            "itself, left Stasis",
            "a later tap",
            "a later tap that starts late",
            "a later tap that starts late, unreadable",
            "nobody, unreadable",
            "nobody, a later tap started before the answer",
            "nobody, a later tap starts late",
            "nobody, ARI reconnected before the answer",
            "nobody, ARI reconnects after the answer",
            "nobody, ARI is cut off only after the answer",
          ] as const
        )
          // PBX tells of a tap before it tells that its recording ended, and
          // tells nothing while ARI is cut off.
          .filter(
            (now) =>
              finished === "after" ||
              (now !== "nobody, a later tap starts late" &&
                !now.endsWith(" after the answer")),
          )
          .map((now) => ({ direction, finished, now })),
      ),
    ),
  )(
    "accepts the $direction recording of a tap that ended with Call 1 only if PBX recorded no later one (RecordingFinished $finished the answer, PBX then has: $now)",
    async ({ direction, finished, now }) => {
      const pbx = pbxHolds();
      const tapId = `snoop-${direction}-session-1`;
      const name = `rec-${direction}-session-1`;
      const isOurs =
        now.startsWith("nobody, own end") || now.startsWith("itself");
      let isTapReadable = true;
      let inbound: ReturnType<typeof f.makeInbound> | undefined;
      let later: AriChannel | undefined;
      const recorded: string[] = [];
      const start = () =>
        f.fireAri({
          type: "StasisStart",
          application: "drts-voice",
          channel: later,
          args: [],
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
      const finish = () =>
        f.fireAri({
          type: "RecordingFinished",
          application: "drts-voice",
          recording: {
            name,
            format: "wav",
            state: "done",
            target_uri: `channel:${tapId}`,
          },
          asterisk_id: "node-1",
          timestamp: f.nextIso(1),
        });
      /** What happens at the PBX while the record request is on its way. */
      const endCall = async () => {
        const own = pbx.held.get(tapId)!;
        if (now.startsWith("itself")) await endLeg(f, own);
        else {
          pbx.held.delete(tapId);
          if (now !== "nobody, own end not told")
            await endLeg(f, own, "ChannelDestroyed");
        }
        pbx.held.delete("chan-1");
        await endLeg(f, inbound!.channel);
        if (!isOurs) {
          later = {
            id: tapId,
            name: "Snoop/chan-2-99",
            creationtime: f.nextIso(1),
          };
          pbx.held.set(tapId, later);
        }
        recorded.push((later ?? own).name);
        if (now.startsWith("nobody")) pbx.held.delete(tapId);
        if (now.endsWith("started before the answer")) await start();
        // Then nothing ever tells of the later tap.
        if (now.endsWith("reconnected before the answer"))
          await reconnectAri(f);
        if (now.endsWith("reconnects after the answer"))
          f.ariSockets.at(-1)!.fire("close", { code: 1006 });
        isTapReadable = !now.endsWith("unreadable");
        if (finished === "before") await finish();
      };
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        handleGetChannel: (id) =>
          id === tapId && !isTapReadable
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id),
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, id, action] = url.pathname.split("/");
          if (kind === "recordings")
            return Promise.resolve(
              method === "GET"
                ? new Response(wavOf20Ms())
                : new Response(null, { status: 204 }),
            );
          if (method !== "POST" || kind !== "channels") return undefined;
          if (action === "snoop") {
            const tap = {
              id: url.searchParams.get("snoopId")!,
              name: `Snoop/chan-1-${url.searchParams.get("spy")}`,
              creationtime: f.nextIso(1),
            };
            pbx.held.set(tap.id, tap);
            return Promise.resolve(Response.json(tap));
          }
          if (action !== "record") return undefined;
          return (async () => {
            if (id === tapId) await endCall();
            return Response.json({ name: url.searchParams.get("name") });
          })();
        },
      });
      const segments = vi.fn();
      f.gateway.on("call.recording_segment_ready", segments);
      try {
        ({ inbound } = await openHeldCall1(f, pbx));
        await f.gateway.activateAuthorizedRecording("session-1", "token-1");
        expect(recorded).toEqual([
          (later ?? { name: `Snoop/chan-1-${direction}` }).name,
        ]);
        if (now.includes("starts late")) await start();
        if (now.endsWith("only after the answer")) await reconnectAri(f);
        if (now.endsWith("reconnects after the answer")) {
          await f.waitForCondition(() => f.ariSockets.length === 2, 1_000);
          f.ariSockets.at(-1)!.fire("open", {});
        }
        if (finished === "after") await finish();
        await f.waitForCondition(() => f.endedEvents.length === 1);
        await pause();
        const count = (request: string) =>
          f.requests.filter((r) => r === request).length;
        expect(segments.mock.calls.map(([event]) => event)).toEqual(
          isOurs
            ? [
                expect.objectContaining({
                  sessionId: "session-1",
                  channel: direction,
                  durationMs: 20,
                }),
              ]
            : [],
        );
        expect(count(`GET /ari/recordings/stored/${name}/file`)).toBe(
          isOurs ? 1 : 0,
        );
        expect(count(`POST /ari/recordings/live/${name}/stop`)).toBe(1);
        expect(deletesOf(f, tapId)).toBe(now.startsWith("itself") ? 1 : 0);
        expect(pbx.held.get(tapId)).toEqual(
          now.startsWith("a later tap") ? later : undefined,
        );
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["late", "after three failures", "never"] as const).flatMap((answers) =>
        (
          [
            "the next caller has em-1",
            "the next caller has chan-1",
            "StasisEnd",
            "ChannelDestroyed",
            "ChannelHangupRequest",
            "ARI reconnects, em-1 is gone",
            "ARI reconnects, chan-1 is gone",
            "ARI is cut off, em-1 is gone",
            "ARI is cut off, chan-1 is gone",
            "em-1 is still Call 1's",
            "chan-1 is still Call 1's",
            "ARI reconnects, both are still Call 1's",
          ] as const
        ).flatMap((now) =>
          (["handshake", "bridged", "bridged, handshake first"] as const)
            // Nothing tells of the bridged leg while ARI is cut off.
            .filter(
              (last) =>
                last === "handshake" || !now.startsWith("ARI is cut off"),
            )
            .map((last) => ({ paired, answers, now, last })),
        ),
      ),
    ),
  )(
    "opens the media of Call 1 only after PBX confirmed both ends (paired=$paired, $now, PBX answers: $answers, last step: $last)",
    async ({ paired, answers, now, last }) => {
      const pbx = pbxHolds();
      const isKept = now.endsWith("still Call 1's") && answers !== "never";
      const isReconnect = now.startsWith("ARI reconnects");
      const lostId = now.includes("em-1")
        ? "em-1"
        : now === "ARI reconnects, both are still Call 1's"
          ? undefined
          : "chan-1";
      const gate = deferred<void>();
      let isChanged = false;
      let left = 0;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: async (id) => {
          if (isChanged && (!lostId || id === lostId)) {
            if (left > 0) {
              left -= 1;
              return Response.json({ message: "busy" }, { status: 503 });
            }
            if (answers === "late") await gate.promise;
          }
          return pbx.options.handleGetChannel(id);
        },
      });
      const { controller } = f.gateway;
      const ready = vi.fn();
      const audio = vi.fn();
      f.gateway.on("media.ready", ready);
      f.gateway.on("audio.inbound", audio);
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        const em1 = emLeg(1, em1Time);
        pbx.held.set("em-1", em1);
        respondEm(f, 1, "em-1", em1Time);
        await f.waitForMediaSocket(1);
        const startEm1 = () =>
          f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time));
        if (last === "handshake") {
          await startEm1();
          await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        }
        const [socket] = f.mediaSockets;
        const binaries = () =>
          socket!.sent.filter((data) => typeof data !== "string").length;
        const isEarly = last === "bridged, handshake first";
        if (isEarly) f.sendMediaStart(0, "conn-em-1");

        isChanged = true;
        // Each look asks three times. PBX answers the next one.
        left =
          answers === "never"
            ? Number.POSITIVE_INFINITY
            : answers === "late"
              ? 0
              : lostId
                ? 3
                : 6;
        const next = callerUnder(f, lostId ?? "chan-1").channel;
        if (now.startsWith("the next caller")) pbx.held.set(lostId!, next);
        else if (!now.endsWith("still Call 1's")) pbx.held.delete(lostId!);
        const held = [...pbx.held.values()];
        if (isReconnect) void reconnectAri(f);
        else if (now.startsWith("ARI is cut off")) {
          const [ari] = f.ariSockets;
          // The real one closes only later after an error.
          if (paired) ari!.close = () => {};
          ari!.fire(paired ? "error" : "close", {});
        } else if (now.includes("ChannelHangup") || now.startsWith("Stasis"))
          await endLeg(f, untimed(inbound.channel), now as "StasisEnd");
        else if (now === "ChannelDestroyed")
          await endLeg(f, untimed(inbound.channel), now);
        else await pressKey(f, next);
        if (isReconnect)
          await f.waitForCondition(() => f.ariSockets.length === 2, 1_000);
        await pause();
        if (!isEarly) f.sendMediaStart(0, "conn-em-1");
        if (last !== "handshake" && f.gateway.controller.activeCarrierCalls)
          await startEm1();
        await pause();
        const isOpen = () => ({
          ready: ready.mock.calls.length,
          route: f.native.bridge.get("session-1") !== undefined,
          current: controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          ),
          audio: audio.mock.calls.length,
          sent: binaries(),
        });
        const closed = {
          ready: isEarly ? 1 : 0,
          route: false,
          current: false,
          audio: 0,
          sent: 0,
        };
        const speak = () =>
          socket!.fire("message", { data: Buffer.alloc(160, 0x44) });
        if (answers === "late" || !isKept) {
          speak();
          expect(secondFrameIsSent(f, "session-1")).toBe(false);
          await pause();
          expect(isOpen()).toEqual(closed);
        }
        gate.resolve();
        await pause();
        if (isKept) {
          await f.waitForCondition(
            () => f.native.bridge.get("session-1") !== undefined,
          );
          // A frame that waited for the handshake is sent first.
          expect(binaries()).toBe(answers === "late" && !isEarly ? 1 : 0);
          speak();
          expect(audio).toHaveBeenCalledTimes(1);
          expect(secondFrameIsSent(f, "session-1")).toBe(true);
          expect(ready).toHaveBeenCalledTimes(1);
          await endLeg(f, inbound.channel);
          await settled(f);
          expect(pbx.held.size).toBe(0);
          expect(f.bridgeMembers.size).toBe(0);
          return;
        }
        speak();
        expect(secondFrameIsSent(f, "session-1")).toBe(false);
        expect(isOpen()).toEqual(closed);
        // The setup is taken back at once, not when the Worker drains.
        await settled(f);
        // Nobody else can tell this. The caller left if PBX said so.
        if (now === "ARI is cut off, chan-1 is gone")
          expect(f.rejectedEvents).toHaveLength(answers === "late" ? 0 : 1);
        expect(f.bridgeMembers.size).toBe(0);
        expect(await f.gateway.drain(100, () => false)).toBe(false);
        // Whoever has the id now is not hung up.
        expect([...pbx.held.values()]).toEqual(
          held.filter(
            (channel) =>
              (channel.id === lostId && channel.name === next.name) ||
              // PBX never told whose this is.
              (answers === "never" && channel.id === (lostId ?? channel.id)),
          ),
        );
      } finally {
        gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    (["em-1", "chan-1"] as const).flatMap((id) =>
      (["stays down", "is open again"] as const).flatMap((then) =>
        (["the news", "the handshake"] as const).map((askedBy) => ({
          id,
          then,
          askedBy,
        })),
      ),
    ),
  )(
    "asks PBX again for $id after $askedBy of Call 1 if its answer is older than the outage of the ARI socket, which $then",
    async ({ id, then, askedBy }) => {
      const pbx = pbxHolds();
      const gates = [deferred<void>(), deferred<void>()];
      const isHandshakeFirst = askedBy === "the handshake";
      let asked = -1;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: async (channelId) => {
          const answer = pbx.options.handleGetChannel(channelId);
          if (channelId === id && asked >= 0) {
            asked += 1;
            await gates[asked > (isHandshakeFirst ? 2 : 1) ? 1 : 0]!.promise;
          }
          return answer;
        },
      });
      const ready = vi.fn();
      f.gateway.on("media.ready", ready);
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        pbx.held.set("em-1", emLeg(1, em1Time));
        respondEm(f, 1, "em-1", em1Time);
        await f.waitForMediaSocket(1);
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
        );
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        asked = 0;
        await pressKey(f, callerUnder(f, id).channel);
        await f.waitForCondition(() => asked === 1);
        if (isHandshakeFirst) {
          f.sendMediaStart(0, "conn-em-1");
          await f.waitForCondition(() => asked === 2);
        }
        // Nothing tells that it ends now.
        const isOpenAgain = then === "is open again";
        const reconnected = isOpenAgain ? reconnectAri(f) : undefined;
        if (!isOpenAgain) f.ariSockets.at(-1)!.fire("close", { code: 1006 });
        pbx.held.delete(id);
        await reconnected;
        gates[0]!.resolve();
        await pause();
        if (!isHandshakeFirst) f.sendMediaStart(0, "conn-em-1");
        await pause();
        expect(ready).not.toHaveBeenCalled();
        expect(f.native.bridge.get("session-1")).toBeUndefined();
        gates[1]!.resolve();
        await settled(f);
        expect(ready).not.toHaveBeenCalled();
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        for (const gate of gates) gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    (["em-1", "chan-1"] as const).flatMap((id) =>
      (["stays down", "is open again"] as const).flatMap((then) =>
        (["nobody", "unreadable"] as const).map((pbxHas) => ({
          id,
          then,
          pbxHas,
        })),
      ),
    ),
  )(
    "opens no media if PBX confirmed both ends of Call 1 only while the ARI socket was down, which $then (PBX then has for $id: $pbxHas)",
    async ({ id, then, pbxHas }) => {
      const pbx = pbxHolds();
      const gate = deferred<void>();
      let isAsked: boolean | undefined;
      let isReadable = true;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: async (asked) => {
          if (asked === "em-1" && isAsked !== undefined) {
            isAsked = true;
            await gate.promise;
          }
          if (asked === id && !isReadable)
            return Response.json({ message: "busy" }, { status: 503 });
          return pbx.options.handleGetChannel(asked);
        },
      });
      const ready = vi.fn();
      f.gateway.on("media.ready", ready);
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        pbx.held.set("em-1", emLeg(1, em1Time));
        respondEm(f, 1, "em-1", em1Time);
        await f.waitForMediaSocket(1);
        isAsked = false;
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
        );
        await f.waitForCondition(() => isAsked === true);
        f.ariSockets.at(-1)!.fire("close", { code: 1006 });
        gate.resolve();
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        // Nothing tells that it ends now.
        if (pbxHas === "nobody") pbx.held.delete(id);
        else isReadable = false;
        if (then === "is open again") {
          await f.waitForCondition(() => f.ariSockets.length === 2, 1_000);
          f.ariSockets.at(-1)!.fire("open", {});
        }
        f.sendMediaStart(0, "conn-em-1");
        await settled(f);
        expect(ready).not.toHaveBeenCalled();
        expect(f.native.bridge.get("session-1")).toBeUndefined();
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        gate.resolve();
        f.cleanup();
      }
    },
  );

  it("opens the media of Call 1 even if PBX cannot be read when an ARI socket that was replaced closes only now", async () => {
    const pbx = pbxHolds();
    let isReadable = true;
    const f = createReusedEmHttpFixture({
      paired: false,
      ...pbx.options,
      handleGetChannel: (id) =>
        isReadable
          ? pbx.options.handleGetChannel(id)
          : Response.json({ message: "busy" }, { status: 503 }),
    });
    try {
      const inbound = f.makeInbound("chan-1");
      pbx.held.set("chan-1", inbound.channel);
      await f.fireAri(inbound);
      await f.waitForCreateCount(1);
      const em1Time = f.getCall1EmTime();
      pbx.held.set("em-1", emLeg(1, em1Time));
      respondEm(f, 1, "em-1", em1Time);
      await f.waitForMediaSocket(1);
      await f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time));
      await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
      await reconnectAri(f);
      await pause();
      f.ariSockets[0]!.fire("close", { code: 1006 });
      isReadable = false;
      f.sendMediaStart(0, "conn-em-1");
      await f.waitForCondition(
        () => f.native.bridge.get("session-1") !== undefined,
      );
      isReadable = true;
      await endLeg(f, inbound.channel);
      await settled(f);
      expect(pbx.held.size).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it.each(["em-1", "chan-1"] as const)(
    "passes on what followed Call 1's handshake in order, once PBX confirmed that %s is still its own",
    async (id) => {
      const pbx = pbxHolds();
      const gate = deferred<void>();
      let isChanged = false;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: async (asked) => {
          if (isChanged) await gate.promise;
          return pbx.options.handleGetChannel(asked);
        },
      });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        pbx.held.set("em-1", emLeg(1, em1Time));
        respondEm(f, 1, "em-1", em1Time);
        await f.waitForMediaSocket(1);
        await f.fireAri(
          f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time),
        );
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        isChanged = true;
        await pressKey(f, callerUnder(f, id).channel);
        const [socket] = f.mediaSockets;
        f.sendMediaStart(0, "conn-em-1");
        // Before the handshake this one would close the socket.
        socket!.fire("message", { data: "DTMF_END digit:2 channel_id:em-1" });
        socket!.fire("message", { data: "MEDIA_XOFF" });
        await pause();
        expect(socket!.closed).toBe(false);
        expect(f.native.bridge.get("session-1")).toBeUndefined();
        gate.resolve();
        await f.waitForCondition(
          () => f.native.bridge.get("session-1") !== undefined,
        );
        expect(socket!.closed).toBe(false);
        expect(secondFrameIsSent(f, "session-1")).toBe(false);
        socket!.fire("message", { data: "MEDIA_XON" });
        expect(
          socket!.sent.filter((data) => typeof data !== "string"),
        ).toHaveLength(1);
        await endLeg(f, inbound.channel);
        await settled(f);
        expect(pbx.held.size).toBe(0);
      } finally {
        gate.resolve();
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on 1c72429923: an end that is told while PBX is asked, and answers older than an outage of the ARI socket
  /** PBX holds both channels of Call 1 and has bridged them. The handshake is
   * still to come. */
  const attachHeldCall1 = async (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    pbx: HeldPbx,
    beforeStart?: () => void,
  ) => {
    const inbound = f.makeInbound("chan-1");
    pbx.held.set("chan-1", inbound.channel);
    await f.fireAri(inbound);
    await f.waitForCreateCount(1);
    const em1Time = f.getCall1EmTime();
    const em1 = emLeg(1, em1Time);
    pbx.held.set("em-1", em1);
    respondEm(f, 1, "em-1", em1Time);
    await f.waitForMediaSocket(1);
    beforeStart?.();
    await f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time));
    return { inbound, em1 };
  };

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["ARI reconnected", "a key named em-1"] as const).flatMap((doubt) =>
        (["handshake", "bridged, handshake first"] as const)
          // The reconnect cannot be told apart from the setup's own readback.
          .filter((last) => last === "handshake" || doubt !== "ARI reconnected")
          .flatMap((last) =>
            (["StasisEnd", "ChannelHangupRequest"] as const).flatMap((type) =>
              (
                [
                  "nobody",
                  "nobody, after three failures",
                  "nobody, unreadable",
                  "a later caller, after three failures",
                  "Call 1's caller",
                  "Call 1's caller, after its end was told twice more",
                ] as const
              ).map((pbxHas) => ({ paired, doubt, last, type, pbxHas })),
            ),
          ),
      ),
    ),
  )(
    "opens no media on what PBX said of chan-1 before it told its end (paired=$paired, $type while PBX is asked about em-1 because $doubt, last step: $last, PBX then has for chan-1: $pbxHas)",
    async ({ paired, doubt, last, type, pbxHas }) => {
      const pbx = pbxHolds();
      const gates = { "em-1": deferred<void>(), "chan-1": deferred<void>() };
      const asked = { "em-1": 0, "chan-1": 0 };
      let isEm1Held = false;
      let isEndTold = false;
      let failures = 0;
      const isKept = pbxHas.startsWith("Call 1's");
      const isHandshakeFirst = last !== "handshake";
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAddChannel: (_bridgeId, id) => {
          if (id !== "em-1" || !isHandshakeFirst) return;
          isEm1Held = true;
          void pressKey(f, callerUnder(f, "em-1").channel);
        },
        handleGetChannel: async (id) => {
          if (id === "em-1" && isEm1Held) {
            asked[id] += 1;
            await gates[id].promise;
          }
          if (id === "chan-1" && isEndTold) {
            asked[id] += 1;
            await gates[id].promise;
            if (failures > 0) {
              failures -= 1;
              return Response.json({ message: "busy" }, { status: 503 });
            }
          }
          return pbx.options.handleGetChannel(id);
        },
      });
      const ready = vi.fn();
      const audio = vi.fn();
      f.gateway.on("media.ready", ready);
      f.gateway.on("audio.inbound", audio);
      try {
        const { inbound } = await attachHeldCall1(f, pbx, () => {
          if (isHandshakeFirst) f.sendMediaStart(0, "conn-em-1");
        });
        const [socket] = f.mediaSockets;
        const isOpen = () => {
          const before = audio.mock.calls.length;
          socket!.fire("message", { data: Buffer.alloc(160, 0x44) });
          return {
            route: f.native.bridge.get("session-1") !== undefined,
            current: f.gateway.controller.isMediaConnectionCurrent(
              "session-1",
              "conn-em-1",
            ),
            heard: audio.mock.calls.length - before,
            sent: secondFrameIsSent(f, "session-1"),
          };
        };
        const closed = { route: false, current: false, heard: 0, sent: false };
        if (!isHandshakeFirst) {
          await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
          isEm1Held = true;
          if (doubt === "ARI reconnected") await reconnectAri(f);
          else await pressKey(f, callerUnder(f, "em-1").channel);
          await f.waitForCondition(() => asked["em-1"] === 1);
          f.sendMediaStart(0, "conn-em-1");
        }
        // Once for the news and once for the setup.
        await f.waitForCondition(() => asked["em-1"] === 2);

        // PBX does not say when it created the channel that ends.
        isEndTold = true;
        if (pbxHas.includes("three failures")) failures = 6;
        if (pbxHas.endsWith("unreadable")) failures = Number.POSITIVE_INFINITY;
        if (!isKept) pbx.held.delete("chan-1");
        const later = callerUnder(f, "chan-1").channel;
        if (pbxHas.startsWith("a later")) pbx.held.set("chan-1", later);
        const tellEnd = () => endLeg(f, untimed(inbound.channel), type);
        await tellEnd();
        await f.waitForCondition(() => asked["chan-1"] === 1);
        gates["em-1"].resolve();
        await pause();
        expect(isOpen()).toEqual(closed);
        expect(ready).toHaveBeenCalledTimes(isHandshakeFirst ? 1 : 0);
        expect(f.gateway.controller.activeCarrierCalls).toBe(1);
        if (pbxHas.includes("twice more")) {
          await tellEnd();
          await tellEnd();
          await pause();
          expect(isOpen()).toEqual(closed);
        }
        gates["chan-1"].resolve();
        if (isKept) {
          await f.waitForCondition(() => isOpen().sent);
          expect(isOpen()).toEqual({
            route: true,
            current: true,
            heard: 1,
            sent: true,
          });
          expect(ready).toHaveBeenCalledTimes(1);
          expect(f.rejectedEvents).toEqual([]);
          await endLeg(f, inbound.channel);
          await settled(f);
          expect(pbx.held.size).toBe(0);
          return;
        }
        // The setup is taken back at once, not when the Worker drains.
        await settled(f);
        expect(isOpen()).toEqual(closed);
        expect(ready).toHaveBeenCalledTimes(isHandshakeFirst ? 1 : 0);
        expect(f.mediaAttachedEvents).toHaveLength(isHandshakeFirst ? 0 : 1);
        expect(f.bridgeMembers.size).toBe(0);
        expect(await f.gateway.drain(100, () => false)).toBe(false);
        expect([...pbx.held.values()]).toEqual(
          pbxHas.startsWith("a later") ? [later] : [],
        );
      } finally {
        for (const gate of Object.values(gates)) gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["StasisEnd", "ChannelHangupRequest", "ChannelDestroyed"] as const).map(
        (type) => ({ paired, type }),
      ),
    ),
  )(
    "opens no media if PBX tells the end of em-1 while it is asked about chan-1 (paired=$paired, $type)",
    async ({ paired, type }) => {
      const pbx = pbxHolds();
      const gate = deferred<void>();
      let asked = -1;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: async (id) => {
          if (id === "chan-1" && asked >= 0) {
            asked += 1;
            await gate.promise;
          }
          return pbx.options.handleGetChannel(id);
        },
      });
      const ready = vi.fn();
      f.gateway.on("media.ready", ready);
      try {
        const { em1 } = await attachHeldCall1(f, pbx);
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        asked = 0;
        await pressKey(f, callerUnder(f, "chan-1").channel);
        f.sendMediaStart(0, "conn-em-1");
        await f.waitForCondition(() => asked === 2);
        pbx.held.delete("em-1");
        await endLeg(f, untimed(em1), type);
        gate.resolve();
        await settled(f);
        expect(ready).not.toHaveBeenCalled();
        expect(f.native.bridge.get("session-1")).toBeUndefined();
        expect(pbx.held.size).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["chan-1", "em-1"] as const).flatMap((id) =>
        (["is down", "is open again"] as const).flatMap((ariSocket) =>
          ([0, 2] as const).flatMap((failures) =>
            (["a later caller", "Call 1's channel"] as const).map((pbxHas) => ({
              paired,
              id,
              ariSocket,
              failures,
              pbxHas,
            })),
          ),
        ),
      ),
    ),
  )(
    "hangs up $id after Call 1 only on an answer newer than the outage of the ARI socket (paired=$paired, the socket $ariSocket when the old answer comes, after $failures failed readbacks, PBX has: $pbxHas)",
    async ({ paired, id, ariSocket, failures, pbxHas }) => {
      const pbx = pbxHolds();
      const gate = deferred<void>();
      let isEnding = false;
      let left = failures;
      let asked = 0;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: async (askedId) => {
          const answer = pbx.options.handleGetChannel(askedId);
          if (askedId !== id || !isEnding) return answer;
          if (left > 0) {
            left -= 1;
            return Response.json({ message: "busy" }, { status: 503 });
          }
          asked += 1;
          if (asked === 1) await gate.promise;
          return answer;
        },
      });
      try {
        const { inbound } = await attachHeldCall1(f, pbx);
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        isEnding = true;
        await endLeg(f, inbound.channel, "ChannelHangupRequest");
        await f.waitForCondition(() => asked === 1);
        if (ariSocket === "is open again") await reconnectAri(f);
        else f.ariSockets.at(-1)!.fire("close", { code: 1006 });
        // Nothing tells that the id was given away.
        const later = callerUnder(f, id).channel;
        if (pbxHas === "a later caller") pbx.held.set(id, later);
        await pause();
        gate.resolve();
        await settled(f);
        expect(deletesOf(f, id)).toBe(pbxHas === "a later caller" ? 0 : 1);
        expect([...pbx.held.values()]).toEqual(
          pbxHas === "a later caller" ? [later] : [],
        );
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.mediaSockets[0]!.closed).toBe(true);
      } finally {
        gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["chan-1", "em-1"] as const).flatMap((id) =>
        (
          [
            "handshake while the socket is down",
            "handshake after it is open again",
            "caller hangs up, and the socket goes down during the cleanup",
            "caller hangs up, and ARI reconnects during the cleanup",
          ] as const
        ).flatMap((ends) =>
          (
            [
              "a later caller, unreadable",
              "a later caller",
              "a later caller, after three failures",
              "Call 1's channel",
            ] as const
          ).map((pbxHas) => ({ paired, id, ends, pbxHas })),
        ),
      ),
    ),
  )(
    "hangs up $id after Call 1 only if PBX confirms it after the outage of the ARI socket (paired=$paired, $ends, PBX has: $pbxHas)",
    async ({ paired, id, ends, pbxHas }) => {
      const pbx = pbxHolds();
      const gate = deferred<void>();
      const other = id === "em-1" ? "chan-1" : "em-1";
      const isCleanupFirst = ends.startsWith("caller hangs up");
      let left = 0;
      let isRemoving = false;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeRemoveChannel: async () => {
          isRemoving = true;
          if (isCleanupFirst) await gate.promise;
        },
        handleGetChannel: (askedId) => {
          if (askedId === id && left > 0) {
            left -= 1;
            return Response.json({ message: "busy" }, { status: 503 });
          }
          return pbx.options.handleGetChannel(askedId);
        },
      });
      const ready = vi.fn();
      f.gateway.on("media.ready", ready);
      try {
        const { inbound } = await attachHeldCall1(f, pbx);
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        if (isCleanupFirst) {
          await endLeg(f, inbound.channel, "ChannelHangupRequest");
          await f.waitForCondition(() => isRemoving);
        }
        const later = callerUnder(f, id).channel;
        const isLater = pbxHas.startsWith("a later caller");
        if (isLater) pbx.held.set(id, later);
        if (pbxHas.endsWith("unreadable")) left = Number.POSITIVE_INFINITY;
        if (pbxHas.endsWith("three failures")) left = 3;
        if (
          ends === "handshake after it is open again" ||
          ends.endsWith("ARI reconnects during the cleanup")
        )
          await reconnectAri(f);
        else f.ariSockets.at(-1)!.fire("close", { code: 1006 });
        await pause();
        gate.resolve();
        if (!isCleanupFirst) f.sendMediaStart(0, "conn-em-1");
        if (!isLater && !isCleanupFirst) {
          // PBX still has both.
          await f.waitForCondition(() => ready.mock.calls.length === 1);
          await endLeg(f, inbound.channel, "ChannelHangupRequest");
          return;
        }
        await settled(f);
        expect(ready).not.toHaveBeenCalled();
        expect(deletesOf(f, id)).toBe(isLater ? 0 : 1);
        expect(deletesOf(f, other)).toBe(1);
        expect([...pbx.held.values()]).toEqual(isLater ? [later] : []);
        expect(f.bridgeMembers.size).toBe(0);
        expect(f.mediaSockets[0]!.closed).toBe(true);
        // The media leg that could not be read is still reported.
        expect(f.gatewayCleanupFailedEvents.map((e) => e.exhausted)).toEqual(
          id === "em-1" &&
            (pbxHas.endsWith("unreadable") ||
              (isCleanupFirst && pbxHas.endsWith("three failures")))
            ? [false, false, true]
            : [],
        );
      } finally {
        gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    (["answer", "bridge", "record"] as const).flatMap((step) =>
      (["is down", "is open again"] as const).flatMap((ariSocket) =>
        ([0, 2] as const).flatMap((failures) =>
          (["a later caller", "Call 1's caller"] as const).map((pbxHas) => ({
            step,
            ariSocket,
            failures,
            pbxHas,
          })),
        ),
      ),
    ),
  )(
    "asks PBX to $step chan-1 only on an answer newer than the outage of the ARI socket (the socket $ariSocket when the old answer comes, after $failures failed readbacks, PBX has: $pbxHas)",
    async ({ step, ariSocket, failures, pbxHas }) => {
      const pbx = pbxHolds();
      const gate = deferred<void>();
      // The setup reads chan-1 back before it answers and before it bridges it.
      let skip = step === "bridge" ? 1 : 0;
      let left = failures;
      let isAsking = step !== "record";
      let isHeld = false;
      const asked: string[] = [];
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        beforeAddChannel: (_bridgeId, id) => asked.push(`bridge ${id}`),
        handleGetChannel: async (id) => {
          const answer = pbx.options.handleGetChannel(id);
          if (id !== "chan-1" || !isAsking || skip-- > 0) return answer;
          if (left > 0) {
            left -= 1;
            return Response.json({ message: "busy" }, { status: 503 });
          }
          isAsking = false;
          isHeld = true;
          await gate.promise;
          return answer;
        },
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url) => {
          const [, , , id, action] = url.pathname.split("/");
          if (method !== "POST") return undefined;
          if (action === "answer") asked.push(`answer ${id}`);
          if (action !== "snoop") return undefined;
          asked.push(`record ${id}`);
          return Promise.resolve(Response.json({}, { status: 500 }));
        },
      });
      try {
        const inbound = f.makeInbound("chan-1");
        let recording: Promise<unknown> | undefined;
        if (step === "record") {
          await openHeldCall1(f, pbx, inbound);
          isAsking = true;
          recording = f.gateway
            .activateAuthorizedRecording("session-1", "token-1")
            .catch(() => undefined);
        } else {
          pbx.held.set("chan-1", inbound.channel);
          await f.fireAri(inbound);
        }
        await f.waitForCondition(() => isHeld);
        expect(asked).not.toContain(`${step} chan-1`);
        if (ariSocket === "is open again") await reconnectAri(f);
        else f.ariSockets.at(-1)!.fire("close", { code: 1006 });
        // Nothing tells that the id was given away.
        const later = callerUnder(f, "chan-1").channel;
        const isLater = pbxHas === "a later caller";
        if (isLater) pbx.held.set("chan-1", later);
        gate.resolve();
        await recording;
        await pause();
        expect(asked.filter((entry) => entry === `${step} chan-1`)).toEqual(
          isLater
            ? []
            : Array(step === "record" ? 2 : 1).fill(`${step} chan-1`),
        );
        if (isLater) {
          await f.waitForCondition(
            () => f.gateway.controller.activeCarrierCalls === 0,
          );
          expect(pbx.held.get("chan-1")).toEqual(later);
          return;
        }
        expect(f.rejectedEvents).toEqual([]);
        expect(f.gateway.controller.activeCarrierCalls).toBe(1);
      } finally {
        gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each([true, false])(
    "does not hang up chan-1 if PBX confirmed it only earlier in the same outage of the ARI socket (paired=%s)",
    async (paired) => {
      const pbx = pbxHolds();
      const later: AriChannel[] = [];
      let isDown = false;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: (id) => {
          if (isDown && id === "chan-1" && later.length > 0)
            return Response.json({ message: "busy" }, { status: 503 });
          const answer = pbx.options.handleGetChannel(id);
          if (isDown && id === "chan-1") {
            // Nothing tells that the id is given away now.
            later.push(callerUnder(f, id).channel);
            pbx.held.set(id, later[0]!);
            pbx.held.delete("em-1");
          }
          return answer;
        },
      });
      try {
        await attachHeldCall1(f, pbx);
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        isDown = true;
        f.ariSockets.at(-1)!.fire("close", { code: 1006 });
        f.sendMediaStart(0, "conn-em-1");
        await settled(f);
        expect(later).toHaveLength(1);
        expect(deletesOf(f, "chan-1")).toBe(0);
        expect([...pbx.held.values()]).toEqual(later);
        expect(f.native.bridge.get("session-1")).toBeUndefined();
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["start first", "response first"] as const).flatMap((order) =>
        (["unreadable", "after three failures", "readable"] as const).map(
          (pbxIs) => ({ paired, order, pbxIs }),
        ),
      ),
    ),
  )(
    "bridges no em-1 that PBX does not confirm if ARI reconnected while em-1 was being created (paired=$paired, $order, PBX is $pbxIs)",
    async ({ paired, order, pbxIs }) => {
      const pbx = pbxHolds();
      const asked: string[] = [];
      let left = 0;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAddChannel: (_bridgeId, id) => asked.push(id),
        handleGetChannel: (id) => {
          if (id === "em-1" && left > 0) {
            left -= 1;
            return Response.json({ message: "busy" }, { status: 503 });
          }
          return pbx.options.handleGetChannel(id);
        },
      });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const em1Time = f.getCall1EmTime();
        const start = f.makeEmStart("em-1", "conn-em-1", "session-1", em1Time);
        if (order === "start first") await f.fireAri(start);
        // PBX created em-1, and it ends before the answer comes. Nothing tells.
        const isReadable = pbxIs === "readable";
        const later = callerUnder(f, "em-1").channel;
        pbx.held.set("em-1", isReadable ? emLeg(1, em1Time) : later);
        await reconnectAri(f);
        await pause();
        if (pbxIs === "unreadable") left = Number.POSITIVE_INFINITY;
        if (pbxIs === "after three failures") left = 3;
        respondEm(f, 1, "em-1", em1Time);
        if (isReadable) {
          await f.waitForMediaSocket(1);
          if (order === "response first") await f.fireAri(start);
          f.sendMediaStart(0, "conn-em-1");
          await f.waitForCondition(
            () => f.native.bridge.get("session-1") !== undefined,
          );
          expect(asked).toEqual(["chan-1", "em-1"]);
          return;
        }
        await settled(f);
        expect(asked).toEqual(["chan-1"]);
        expect(f.mediaSockets).toHaveLength(0);
        expect(f.bridgeMembers.size).toBe(0);
        expect([...pbx.held.values()]).toEqual([later]);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(
    (["is served", "is refused while the Worker drains"] as const).flatMap(
      (second) =>
        (
          [
            "the ARI socket goes down",
            "the ARI socket goes down and is open again",
            "a key names the third caller",
          ] as const
        ).flatMap((meanwhile) =>
          (["unreadable", "readable"] as const).map((pbxIs) => ({
            second,
            meanwhile,
            pbxIs,
          })),
        ),
    ),
  )(
    "does not hang up the third caller under chan-1 for the second one, who $second, if $meanwhile while PBX is asked about the first one (PBX is $pbxIs)",
    async ({ second, meanwhile, pbxIs }) => {
      const pbx = pbxHolds();
      const gate = deferred<void>();
      let isHeld = false;
      let isAsked = false;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        sessionOf: () => (isHeld ? "session-2" : "session-1"),
        handleGetChannel: async (id) => {
          if (id === "chan-1" && isHeld && !isAsked) {
            const answer = pbx.options.handleGetChannel(id);
            isAsked = true;
            await gate.promise;
            return answer;
          }
          return pbx.options.handleGetChannel(id);
        },
      });
      try {
        await openHeldCall1(f, pbx);
        if (second !== "is served") f.gateway.controller.beginDrain();
        // Nothing told that Call 1's caller left.
        const inbound2 = callerUnder(f, "chan-1");
        pbx.held.set("chan-1", inbound2.channel);
        isHeld = true;
        await f.fireAri(inbound2);
        await f.waitForCondition(() => isAsked);
        const third = callerUnder(f, "chan-1").channel;
        third.name = "PJSIP/carrier-trunk-00000010";
        pbx.held.set("chan-1", third);
        if (meanwhile === "a key names the third caller")
          await pressKey(f, third);
        else if (meanwhile.endsWith("open again")) await reconnectAri(f);
        else f.ariSockets.at(-1)!.fire("close", { code: 1006 });
        pbx.setReadable(pbxIs === "readable");
        gate.resolve();
        await pause();
        await f.waitForCondition(
          () => f.gateway.controller.activeCarrierCalls === 0,
        );
        await pause();
        expect(deletesOf(f, "chan-1")).toBe(0);
        expect(pbx.held.get("chan-1")).toEqual(third);
      } finally {
        gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    (["in", "out"] as const).flatMap((direction) =>
      (
        [
          "ARI reconnects while Call 1 is live",
          "ARI reconnects during the cleanup",
          "the ARI socket goes down during the cleanup",
        ] as const
      ).flatMap((after) =>
        (
          [
            "a later channel, unreadable",
            "a later channel",
            "Call 1's tap",
          ] as const
        ).map((pbxHas) => ({ direction, after, pbxHas })),
      ),
    ),
  )(
    "hangs up the $direction tap of Call 1 only if PBX confirms it after the outage of the ARI socket ($after, PBX has: $pbxHas)",
    async ({ direction, after, pbxHas }) => {
      const pbx = pbxHolds();
      const gate = deferred<void>();
      const tapId = `snoop-${direction}-session-1`;
      const isStopping = after.endsWith("during the cleanup");
      let isStopAsked = false;
      let isUnreadable = false;
      const f = createReusedEmHttpFixture({
        paired: false,
        recordingEligible: true,
        ...pbx.options,
        handleGetChannel: (id) =>
          isUnreadable && id === tapId
            ? Response.json({ message: "busy" }, { status: 503 })
            : pbx.options.handleGetChannel(id),
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url): Promise<Response> | undefined => {
          const [, , kind, , action] = url.pathname.split("/");
          if (kind === "recordings") {
            isStopAsked = true;
            return gate.promise.then(() => new Response(null, { status: 204 }));
          }
          if (method !== "POST" || kind !== "channels") return undefined;
          if (action === "snoop") {
            const tap = {
              id: url.searchParams.get("snoopId")!,
              name: `Snoop/chan-1-${url.searchParams.get("spy")}`,
              creationtime: f.nextIso(),
            };
            pbx.held.set(tap.id, tap);
            return Promise.resolve(Response.json(tap));
          }
          return action === "record"
            ? Promise.resolve(
                Response.json({ name: url.searchParams.get("name") }),
              )
            : undefined;
        },
      });
      const armed = vi.fn();
      f.gateway.on("call.recording_armed", armed);
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        await f.gateway.activateAuthorizedRecording("session-1", "token-1");
        expect(armed).toHaveBeenCalledTimes(2);
        if (isStopping) {
          await endLeg(f, inbound.channel);
          await f.waitForCondition(() => isStopAsked);
        }
        const later = callerUnder(f, tapId).channel;
        const isLater = pbxHas.startsWith("a later channel");
        if (isLater) pbx.held.set(tapId, later);
        isUnreadable = pbxHas.endsWith("unreadable");
        if (after.startsWith("ARI reconnects")) await reconnectAri(f);
        else f.ariSockets.at(-1)!.fire("close", { code: 1006 });
        if (!isStopping) await endLeg(f, inbound.channel);
        await f.waitForCondition(() => isStopAsked);
        gate.resolve();
        await f.waitForCondition(
          () => f.gateway.controller.activeCarrierCalls === 0,
        );
        await pause();
        expect(deletesOf(f, tapId)).toBe(isLater ? 0 : 1);
        expect([...pbx.held.values()]).toEqual(isLater ? [later] : []);
      } finally {
        gate.resolve();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["a key names em-1", "ARI reconnects"] as const).map((doubt) => ({
        paired,
        doubt,
      })),
    ),
  )(
    "opens the media of Call 1 at once if PBX confirmed em-1 after $doubt while it was created (paired=$paired)",
    async ({ paired, doubt }) => {
      const pbx = pbxHolds();
      const f = createReusedEmHttpFixture({ paired, ...pbx.options });
      const ready = vi.fn();
      f.gateway.on("media.ready", ready);
      const asked = () =>
        f.requests.filter((r) => r === "GET /ari/channels/em-1").length;
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const time = f.getCall1EmTime();
        pbx.held.set("em-1", emLeg(1, time));
        if (doubt === "ARI reconnects") await reconnectAri(f);
        else await pressKey(f, callerUnder(f, "em-1").channel);
        respondEm(f, 1, "em-1", time);
        await f.waitForMediaSocket(1);
        await f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", time));
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        await pause();
        const before = asked();
        expect(before).toBeGreaterThan(0);
        f.sendMediaStart(0, "conn-em-1");
        expect(ready).toHaveBeenCalledTimes(1);
        await pause();
        expect(asked()).toBe(before);
        await endLeg(f, inbound.channel);
        await settled(f);
        expect(pbx.held.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on 80b35be39b: what PBX already told of a media leg holds against answers that are still on their way
  /** PBX looks up who has an id at once. While the id is in `slow`, that answer
   * arrives only when the test releases it: `answers[id][n]()`. */
  const slowAnswers = (pbx: Pick<ReturnType<typeof pbxHolds>, "options">) => {
    const slow = new Set<string>();
    const answers: Record<string, (() => void)[]> = {};
    return {
      slow,
      answers,
      asked: (id: string) => answers[id]?.length ?? 0,
      releaseAll: () => {
        slow.clear();
        for (const release of Object.values(answers).flat()) release();
      },
      handleGetChannel: async (id: string) => {
        const answer = pbx.options.handleGetChannel(id);
        if (slow.has(id)) {
          const gate = deferred<void>();
          (answers[id] ??= []).push(gate.resolve);
          await gate.promise;
        }
        return answer;
      },
    };
  };

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["in one outage", "in two outages"] as const).flatMap((asked) =>
        (["a later caller", "nobody", "Call 1's leg"] as const).map(
          (pbxHas) => ({ paired, asked, pbxHas }),
        ),
      ),
    ),
  )(
    "hangs up em-1 after Call 1 only if no other answer said that PBX no longer has it (paired=$paired, asked $asked, PBX has: $pbxHas)",
    async ({ paired, asked, pbxHas }) => {
      const pbx = pbxHolds();
      const slow = slowAnswers(pbx);
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        handleGetChannel: slow.handleGetChannel,
      });
      const later = callerUnder(f, "em-1").channel;
      const change = () => {
        if (pbxHas !== "Call 1's leg") pbx.held.delete("em-1");
        if (pbxHas === "a later caller") pbx.held.set("em-1", later);
      };
      const isAsked = (count: number) =>
        f.waitForCondition(() => slow.asked("em-1") === count);
      try {
        const { inbound } = await attachHeldCall1(f, pbx);
        await f.waitForCondition(() => f.mediaAttachedEvents.length === 1);
        if (asked === "in two outages") {
          slow.slow.add("em-1");
          await reconnectAri(f);
          await isAsked(1);
          await endLeg(f, inbound.channel, "ChannelHangupRequest");
          await isAsked(2);
          // The answers on their way count no more, so both are asked again.
          f.ariSockets.at(-1)!.fire("close", { code: 1006 });
          slow.answers["em-1"]![1]!();
          await isAsked(3);
          change();
          slow.answers["em-1"]![0]!();
          await isAsked(4);
          slow.answers["em-1"]![3]!();
          await pause();
          slow.answers["em-1"]![2]!();
        } else {
          // The reconnect asks about em-1 only once it knows of chan-1.
          slow.slow.add("chan-1");
          await reconnectAri(f);
          await f.waitForCondition(() => slow.asked("chan-1") === 1);
          slow.slow.delete("chan-1");
          slow.slow.add("em-1");
          await endLeg(f, inbound.channel, "ChannelHangupRequest");
          await isAsked(1);
          change();
          slow.answers["chan-1"]![0]!();
          await isAsked(2);
          slow.answers["em-1"]![1]!();
          await pause();
          slow.answers["em-1"]![0]!();
        }
        await pause();
        slow.releaseAll();
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(pbxHas === "Call 1's leg" ? 1 : 0);
        expect([...pbx.held.values()]).toEqual(
          pbxHas === "a later caller" ? [later] : [],
        );
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        slow.releaseAll();
        f.cleanup();
      }
    },
  );

  it.each(
    ([true, false] as const).flatMap((paired) =>
      (["start sent", "start not sent"] as const).flatMap((start) =>
        (
          [
            "a later caller",
            "a later caller, and the end of em-1 is told",
            "nobody",
            "Call 1's leg",
          ] as const
        ).flatMap((pbxHas) =>
          (["unreadable", "readable"] as const).map((pbxIs) => ({
            paired,
            start,
            pbxHas,
            pbxIs,
          })),
        ),
      ),
    ),
  )(
    "opens a socket and a bridge for em-1 only if no other answer said that PBX no longer has it (paired=$paired, $start, PBX has: $pbxHas, and is $pbxIs from then on)",
    async ({ paired, start, pbxHas, pbxIs }) => {
      const pbx = pbxHolds();
      const slow = slowAnswers(pbx);
      const added: string[] = [];
      let isUnreadable = false;
      const f = createReusedEmHttpFixture({
        paired,
        ...pbx.options,
        beforeAddChannel: (_bridgeId, id) => added.push(id),
        handleGetChannel: (id) =>
          isUnreadable && id === "em-1"
            ? Response.json({ message: "busy" }, { status: 503 })
            : slow.handleGetChannel(id),
      });
      const isKept = pbxHas === "Call 1's leg";
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const time = f.getCall1EmTime();
        const em1 = emLeg(1, time);
        pbx.held.set("em-1", em1);
        const started = f.makeEmStart("em-1", "conn-em-1", "session-1", time);
        if (start === "start sent") await f.fireAri(started);
        slow.slow.add("chan-1");
        await reconnectAri(f);
        await f.waitForCondition(() => slow.asked("chan-1") === 1);
        slow.slow.add("em-1");
        respondEm(f, 1, "em-1", time);
        await f.waitForCondition(() => slow.asked("em-1") === 1);
        const later = callerUnder(f, "em-1").channel;
        if (!isKept) pbx.held.delete("em-1");
        if (pbxHas.startsWith("a later caller")) pbx.held.set("em-1", later);
        slow.slow.delete("chan-1");
        slow.answers["chan-1"]![0]!();
        await f.waitForCondition(() => slow.asked("em-1") === 2);
        slow.answers["em-1"]![1]!();
        await pause();
        isUnreadable = pbxIs === "unreadable";
        slow.slow.clear();
        if (pbxHas.endsWith("is told")) await endLeg(f, em1);
        slow.answers["em-1"]![0]!();
        if (isKept) {
          await f.waitForMediaSocket(1);
          if (start !== "start sent") await f.fireAri(started);
          f.sendMediaStart(0, "conn-em-1");
          await f.waitForCondition(
            () => f.native.bridge.get("session-1") !== undefined,
          );
          expect(added).toEqual(["chan-1", "em-1"]);
          isUnreadable = false;
          await endLeg(f, inbound.channel);
          await settled(f);
          expect(pbx.held.size).toBe(0);
          return;
        }
        await settled(f);
        expect(f.mediaSockets).toHaveLength(0);
        expect(added).toEqual(["chan-1"]);
        expect(f.mediaAttachedEvents).toEqual([]);
        expect(f.rejectedEvents.map(({ reason }) => reason)).toEqual([
          "media_setup_failed",
        ]);
        expect(deletesOf(f, "em-1")).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
        expect([...pbx.held.values()]).toEqual(
          pbxHas === "nobody" ? [] : [later],
        );
      } finally {
        slow.releaseAll();
        f.cleanup();
      }
    },
  );

  // Codex2 reopen on 80b35be39b: the only StasisStart of em-1 was lost with the ARI socket
  const responses = [
    "before the outage",
    "during the outage",
    "after the outage",
    "1.5 s after the outage",
  ] as const;
  /** Call 1 waits for the StasisStart of em-1, which the ARI socket may have
   * lost. From here on the test moves the timers. */
  const loseStartOfEm1 = async (
    f: ReturnType<typeof createReusedEmHttpFixture>,
    pbx: HeldPbx,
    response: (typeof responses)[number],
    beforeOpen: () => Promise<void> = async () => {},
  ) => {
    const inbound = f.makeInbound("chan-1");
    pbx.held.set("chan-1", inbound.channel);
    await f.fireAri(inbound);
    await f.waitForCreateCount(1);
    const time = f.getCall1EmTime();
    const em1 = emLeg(1, time);
    pbx.held.set("em-1", em1);
    const start = f.makeEmStart("em-1", "conn-em-1", "session-1", time);
    const respond = async (when: typeof response) => {
      if (when === response) {
        respondEm(f, 1, "em-1", time);
        await vi.advanceTimersByTimeAsync(0);
      }
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await respond("before the outage");
    const [old] = f.ariSockets;
    old!.fire("close", { code: 1006 });
    // PBX sent it to a socket that is not there any more.
    old!.fire("message", { data: JSON.stringify(start) });
    await respond("during the outage");
    await beforeOpen();
    await vi.advanceTimersByTimeAsync(250);
    f.ariSockets.at(-1)!.fire("open", {});
    await vi.advanceTimersByTimeAsync(0);
    await respond("after the outage");
    if (response === "1.5 s after the outage")
      await vi.advanceTimersByTimeAsync(1_500);
    await respond("1.5 s after the outage");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.mediaSockets).toHaveLength(1);
    f.sendMediaStart(0, "conn-em-1");
    return { inbound, em1, start };
  };
  const reopenAri = async (f: ReturnType<typeof createReusedEmHttpFixture>) => {
    f.ariSockets.at(-1)!.fire("close", { code: 1006 });
    await vi.advanceTimersByTimeAsync(250);
    f.ariSockets.at(-1)!.fire("open", {});
    await vi.advanceTimersByTimeAsync(0);
  };
  const isOver = (f: ReturnType<typeof createReusedEmHttpFixture>) => ({
    calls: f.gateway.controller.activeCarrierCalls,
    pending: f.gateway.controller.hasPendingDrainWork,
    bridges: f.bridgeMembers.size,
    sockets: f.mediaSockets.filter(({ closed }) => !closed).length,
  });
  const nothingLeft = { calls: 0, pending: false, bridges: 0, sockets: 0 };

  it.each(
    ([true, false] as const).flatMap((paired) =>
      responses.map((response) => ({ paired, response })),
    ),
  )(
    "gives up the setup of Call 1 within 2 s if the StasisStart of em-1 was lost in an outage of the ARI socket (paired=$paired, PBX answers the request $response)",
    async ({ paired, response }) => {
      const pbx = pbxHolds();
      const f = createReusedEmHttpFixture({ paired, ...pbx.options });
      try {
        await loseStartOfEm1(f, pbx, response);
        await vi.advanceTimersByTimeAsync(1_990);
        expect(isOver(f)).toMatchObject({ calls: 1, bridges: 1, sockets: 1 });
        expect(f.rejectedEvents).toEqual([]);
        // Neither the handshake nor the readback stands in for the event.
        expect(f.mediaAttachedEvents).toEqual([]);
        await vi.advanceTimersByTimeAsync(20);
        expect(isOver(f)).toEqual(nothingLeft);
        expect(f.rejectedEvents).toEqual([
          expect.objectContaining({
            sessionId: "session-1",
            reason: "media_setup_failed",
          }),
        ]);
        expect(f.mediaAttachedEvents).toEqual([]);
        expect(f.native.bridge.get("session-1")).toBeUndefined();
        expect([deletesOf(f, "chan-1"), deletesOf(f, "em-1")]).toEqual([1, 1]);
        expect(pbx.held.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
        f.cleanup();
      }
    },
  );

  const expectEm1Attached = (
    f: ReturnType<typeof createReusedEmHttpFixture>,
  ) => {
    expect(f.rejectedEvents).toEqual([]);
    expect(f.mediaAttachedEvents).toHaveLength(1);
    expect(f.native.bridge.get("session-1")).toBeDefined();
    expect(isOver(f)).toMatchObject({ calls: 1, bridges: 1, sockets: 1 });
  };

  it.each(
    ([true, false] as const).flatMap((paired) =>
      responses.flatMap((response) =>
        ([0, 1_000, 1_990] as const).map((lateMs) => ({
          paired,
          response,
          lateMs,
        })),
      ),
    ),
  )(
    "still opens the media of Call 1 if the StasisStart of em-1 comes $lateMs ms after an outage of the ARI socket (paired=$paired, PBX answers the request $response)",
    async ({ paired, response, lateMs }) => {
      const pbx = pbxHolds();
      const f = createReusedEmHttpFixture({ paired, ...pbx.options });
      try {
        const { inbound, start } = await loseStartOfEm1(f, pbx, response);
        await vi.advanceTimersByTimeAsync(lateMs);
        void f.fireAri(start);
        await vi.advanceTimersByTimeAsync(5);
        expectEm1Attached(f);
        expect(vi.getTimerCount()).toBe(0);
        // The limit ends with the wait. The next outage does not start it.
        await reopenAri(f);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expectEm1Attached(f);
        void endLeg(f, inbound.channel);
        await vi.advanceTimersByTimeAsync(5);
        expect(isOver(f)).toEqual(nothingLeft);
        expect(pbx.held.size).toBe(0);
      } finally {
        vi.useRealTimers();
        f.cleanup();
      }
    },
  );

  it.each(
    (
      [
        "PBX tells the end of em-1",
        "Call 1's caller hangs up",
        "the Worker drains",
        "the gateway stops",
      ] as const
    ).map((what) => ({ what })),
  )(
    "leaves no timer behind if $what while Call 1 waits for a StasisStart that was lost",
    async ({ what }) => {
      const pbx = pbxHolds();
      const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
      try {
        const { inbound, em1 } = await loseStartOfEm1(
          f,
          pbx,
          "before the outage",
        );
        expect(vi.getTimerCount()).toBe(1);
        if (what.startsWith("PBX")) void endLeg(f, em1);
        else if (what.startsWith("Call 1")) void endLeg(f, inbound.channel);
        else if (what === "the gateway stops") f.gateway.stop();
        else {
          await f.gateway.drain(100, () => false);
          f.gateway.stop();
        }
        await vi.advanceTimersByTimeAsync(5);
        expect(vi.getTimerCount()).toBe(0);
        expect(isOver(f)).toEqual(nothingLeft);
        expect([deletesOf(f, "chan-1"), deletesOf(f, "em-1")]).toEqual([1, 1]);
        expect(pbx.held.size).toBe(0);
        const rejected = f.rejectedEvents.length;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(f.rejectedEvents).toHaveLength(rejected);
      } finally {
        vi.useRealTimers();
        f.cleanup();
      }
    },
  );

  it("sets no limit if the StasisStart of em-1 came before the outage and PBX answers the request after it", async () => {
    const pbx = pbxHolds();
    const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
    try {
      const inbound = f.makeInbound("chan-1");
      pbx.held.set("chan-1", inbound.channel);
      await f.fireAri(inbound);
      await f.waitForCreateCount(1);
      const time = f.getCall1EmTime();
      pbx.held.set("em-1", emLeg(1, time));
      await f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", time));
      await reconnectAri(f);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      respondEm(f, 1, "em-1", time);
      await vi.advanceTimersByTimeAsync(0);
      f.sendMediaStart(0, "conn-em-1");
      await vi.advanceTimersByTimeAsync(0);
      expectEm1Attached(f);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      f.cleanup();
    }
  });

  it("waits for the StasisStart of em-1 as long as before if the ARI socket stayed open", async () => {
    const pbx = pbxHolds();
    const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
    try {
      const inbound = f.makeInbound("chan-1");
      pbx.held.set("chan-1", inbound.channel);
      // An outage that is over before PBX is asked for em-1 loses nothing.
      await reconnectAri(f);
      await f.fireAri(inbound);
      await f.waitForCreateCount(1);
      const time = f.getCall1EmTime();
      pbx.held.set("em-1", emLeg(1, time));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      respondEm(f, 1, "em-1", time);
      await vi.advanceTimersByTimeAsync(5);
      f.sendMediaStart(0, "conn-em-1");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(isOver(f)).toMatchObject({ calls: 1, bridges: 1, sockets: 1 });
      void f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", time));
      await vi.advanceTimersByTimeAsync(5);
      expectEm1Attached(f);
    } finally {
      vi.useRealTimers();
      f.cleanup();
    }
  });

  it("does not wait longer for a StasisStart that was lost if the ARI socket goes down again and again", async () => {
    const pbx = pbxHolds();
    const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
    try {
      await loseStartOfEm1(f, pbx, "before the outage");
      for (let ms = 0; ms < 1_800; ms += 300) {
        await reopenAri(f);
        await vi.advanceTimersByTimeAsync(50);
      }
      expect(isOver(f)).toMatchObject({ calls: 1, bridges: 1, sockets: 1 });
      f.ariSockets.at(-1)!.fire("close", { code: 1006 });
      await vi.advanceTimersByTimeAsync(210);
      expect(isOver(f)).toEqual(nothingLeft);
      expect(pbx.held.size).toBe(0);
    } finally {
      vi.useRealTimers();
      f.cleanup();
    }
  });

  it.each(
    (["before the outage", "during the outage"] as const).flatMap((asked) =>
      (["readable", "unreadable"] as const).flatMap((pbxIs) =>
        (["stays there", "leaves"] as const).map((caller) => ({
          asked,
          pbxIs,
          caller,
        })),
      ),
    ),
  )(
    "gives up the setup of Call 1 while the ARI socket stays down only if PBX can be asked (em-1 was asked for $asked, PBX is $pbxIs, Call 1's caller $caller)",
    async ({ asked, pbxIs, caller }) => {
      const pbx = pbxHolds();
      const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        if (asked === "during the outage") {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          void f.fireAri(inbound);
          f.ariSockets[0]!.fire("close", { code: 1006 });
          await vi.advanceTimersByTimeAsync(5);
        } else {
          await f.fireAri(inbound);
          await f.waitForCreateCount(1);
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        }
        expect(f.getCreateSeq()).toBe(1);
        const time = f.getCall1EmTime();
        pbx.held.set("em-1", emLeg(1, time));
        respondEm(f, 1, "em-1", time);
        await vi.advanceTimersByTimeAsync(0);
        if (asked === "before the outage")
          f.ariSockets[0]!.fire("close", { code: 1006 });
        if (caller === "leaves") pbx.held.delete("chan-1");
        if (pbxIs === "unreadable") pbx.setReadable(false);
        // The next socket does not open.
        await vi.advanceTimersByTimeAsync(1_990);
        expect(isOver(f)).toMatchObject({ calls: 1, bridges: 1 });
        await vi.advanceTimersByTimeAsync(20);
        if (pbxIs === "unreadable") {
          await vi.advanceTimersByTimeAsync(60_000);
          expect(isOver(f)).toMatchObject({ calls: 1, bridges: 1 });
          pbx.setReadable(true);
          f.ariSockets.at(-1)!.fire("open", {});
          await vi.advanceTimersByTimeAsync(caller === "leaves" ? 10 : 1_990);
          if (caller !== "leaves") {
            expect(isOver(f)).toMatchObject({ calls: 1, bridges: 1 });
            await vi.advanceTimersByTimeAsync(20);
          }
        }
        expect(isOver(f)).toEqual(nothingLeft);
        expect(f.mediaAttachedEvents).toEqual([]);
        // A caller who left is not one who was refused.
        expect([f.endedEvents.length, f.rejectedEvents.length]).toEqual(
          caller === "leaves" ? [1, 0] : [0, 1],
        );
        expect(deletesOf(f, "chan-1")).toBe(caller === "leaves" ? 0 : 1);
        expect(pbx.held.size).toBe(0);
      } finally {
        vi.useRealTimers();
        f.cleanup();
      }
    },
  );

  it.each([{ start: "early" }, { start: "late" }, { start: "never" }] as const)(
    "starts the limit again if the ARI socket opens while PBX is asked about Call 1's caller because the limit had passed (the StasisStart comes: $start)",
    async ({ start }) => {
      const pbx = pbxHolds();
      const slow = slowAnswers(pbx);
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: slow.handleGetChannel,
      });
      try {
        const inbound = f.makeInbound("chan-1");
        pbx.held.set("chan-1", inbound.channel);
        await f.fireAri(inbound);
        await f.waitForCreateCount(1);
        const time = f.getCall1EmTime();
        pbx.held.set("em-1", emLeg(1, time));
        const em1Start = f.makeEmStart("em-1", "conn-em-1", "session-1", time);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        respondEm(f, 1, "em-1", time);
        await vi.advanceTimersByTimeAsync(0);
        f.ariSockets[0]!.fire("close", { code: 1006 });
        slow.slow.add("chan-1");
        await vi.advanceTimersByTimeAsync(2_010);
        expect(slow.asked("chan-1")).toBe(1);
        slow.slow.clear();
        f.ariSockets.at(-1)!.fire("open", {});
        await vi.advanceTimersByTimeAsync(0);
        if (start === "early") {
          void f.fireAri(em1Start);
          await vi.advanceTimersByTimeAsync(0);
        }
        slow.releaseAll();
        await vi.advanceTimersByTimeAsync(1_980);
        expect(f.rejectedEvents).toEqual([]);
        expect(isOver(f)).toMatchObject({ calls: 1, bridges: 1, sockets: 1 });
        if (start === "late") void f.fireAri(em1Start);
        await vi.advanceTimersByTimeAsync(30);
        if (start === "never") {
          expect(isOver(f)).toEqual(nothingLeft);
          expect(pbx.held.size).toBe(0);
        } else {
          f.sendMediaStart(0, "conn-em-1");
          await vi.advanceTimersByTimeAsync(0);
          expectEm1Attached(f);
          expect(vi.getTimerCount()).toBe(0);
        }
      } finally {
        slow.releaseAll();
        vi.useRealTimers();
        f.cleanup();
      }
    },
  );

  it.each([{ since: "the outage" }, { since: "the handshake" }] as const)(
    "gives up the setup of Call 1 if PBX cannot be read since $since that came with a lost StasisStart",
    async ({ since }) => {
      const pbx = pbxHolds();
      const f = createReusedEmHttpFixture({ paired: false, ...pbx.options });
      try {
        await loseStartOfEm1(f, pbx, "before the outage", async () => {
          if (since === "the outage") pbx.setReadable(false);
        });
        await vi.advanceTimersByTimeAsync(0);
        pbx.setReadable(false);
        await vi.advanceTimersByTimeAsync(2_010);
        expect(isOver(f)).toEqual(nothingLeft);
        // The caller is hung up only if PBX confirmed it after the outage.
        expect([deletesOf(f, "chan-1"), deletesOf(f, "em-1")]).toEqual([
          since === "the outage" ? 0 : 1,
          0,
        ]);
      } finally {
        vi.useRealTimers();
        f.cleanup();
      }
    },
  );

  // The same rule for every channel that had the id, whoever asked
  it.each(
    (["a later caller", "nobody", "the refused caller"] as const).map(
      (pbxHas) => ({ pbxHas }),
    ),
  )(
    "hangs up a refused caller under em-1 only if the readback of Call 1's leg did not say that PBX no longer has that caller (PBX has: $pbxHas)",
    async ({ pbxHas }) => {
      const pbx = pbxHolds();
      const slow = slowAnswers(pbx);
      let looks = 0;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: (id) => {
          // PBX fails the three looks for Call 1's leg, not the one between.
          if (id === "em-1" && isRefused && [1, 3, 4].includes((looks += 1)))
            return Response.json({ message: "busy" }, { status: 503 });
          return slow.handleGetChannel(id);
        },
      });
      let isRefused = false;
      try {
        await openHeldCall1(f, pbx);
        f.gateway.controller.beginDrain();
        const refused = callerUnder(f, "em-1");
        pbx.held.set("em-1", refused.channel);
        slow.slow.add("em-1");
        isRefused = true;
        await f.fireAri(refused);
        await f.waitForCondition(() => looks === 4);
        expect(slow.asked("em-1")).toBe(1);
        const later = callerUnder(f, "em-1").channel;
        later.name = "PJSIP/carrier-trunk-00000010";
        if (pbxHas !== "the refused caller") pbx.held.delete("em-1");
        if (pbxHas === "a later caller") pbx.held.set("em-1", later);
        // A late event of the refused caller makes Call 1 ask again.
        await pressKey(f, refused.channel);
        await f.waitForCondition(() => slow.asked("em-1") === 2);
        slow.answers["em-1"]![1]!();
        await pause();
        slow.answers["em-1"]![0]!();
        await pause();
        expect(deletesOf(f, "em-1")).toBe(
          pbxHas === "the refused caller" ? 1 : 0,
        );
        expect(pbx.held.get("em-1")).toEqual(
          pbxHas === "a later caller" ? later : undefined,
        );
      } finally {
        slow.releaseAll();
        f.cleanup();
      }
    },
  );

  it.each(
    (["chan-1", "em-1"] as const).flatMap((id) =>
      (["taken back", "still there"] as const).map((leg2) => ({ id, leg2 })),
    ),
  )(
    "ends what Call 1 had under $id as soon as PBX confirms Call 2's media leg there, although PBX cannot be read for Call 1 (leg of Call 2 later: $leg2)",
    async ({ id, leg2 }) => {
      const pbx = pbxHolds();
      let isFailing = false;
      let looks = 0;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: (asked) => {
          // The second look is the one of Call 2's setup.
          if (asked === id && isFailing && (looks += 1) !== 2)
            return Response.json({ message: "busy" }, { status: 503 });
          return pbx.options.handleGetChannel(asked);
        },
      });
      const legEnded = vi.fn();
      f.gateway.controller.on("media.leg_ended", legEnded);
      try {
        await openHeldCall1(f, pbx);
        const inbound2 = f.makeInbound("chan-2");
        pbx.held.set("chan-2", inbound2.channel);
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        // Nothing told that PBX ended Call 1's channel.
        const time = f.getCall2EmTime();
        pbx.held.set(id, mediaLeg(2, id, time));
        isFailing = true;
        respondEm(f, 2, id, time);
        await f.waitForMediaSocket(2);
        await pause();
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          ),
        ).toBe(false);
        expect(f.endedEvents.map(({ channelId }) => channelId)).toEqual(
          id === "chan-1" ? ["chan-1"] : [],
        );
        expect(legEnded).toHaveBeenCalledTimes(id === "em-1" ? 1 : 0);
        expect(deletesOf(f, id)).toBe(0);
        isFailing = false;
        if (leg2 === "still there") {
          await f.fireAri(f.makeEmStart(id, "conn-em-2", "session-2", time));
          f.sendMediaStart(1, "conn-em-2");
          await f.waitForCondition(
            () => f.native.bridge.get("session-2") !== undefined,
          );
        }
        await endLeg(f, inbound2.channel);
        await pause();
        expect(deletesOf(f, id)).toBe(1);
        expect(pbx.held.has(id)).toBe(false);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([{ id: "chan-1" }, { id: "em-1" }] as const)(
    "ends what Call 1 had under $id as soon as PBX tells Call 2 that nobody has that id, although PBX could not be read for Call 1",
    async ({ id }) => {
      const pbx = pbxHolds();
      let looks = 0;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: async (asked) => {
          if (asked !== id || createdLeg2 === undefined)
            return pbx.options.handleGetChannel(asked);
          // The second look is the one of Call 2's setup. Its answer comes when
          // the three for Call 1 have failed.
          if ((looks += 1) !== 2)
            return Response.json({ message: "busy" }, { status: 503 });
          await f.waitForCondition(() => looks === 4);
          await pause();
          return pbx.options.handleGetChannel(asked);
        },
      });
      let createdLeg2: string | undefined;
      const legEnded = vi.fn();
      f.gateway.controller.on("media.leg_ended", legEnded);
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        const inbound2 = f.makeInbound("chan-2");
        pbx.held.set("chan-2", inbound2.channel);
        await f.fireAri(inbound2);
        await f.waitForCreateCount(2);
        // PBX ended Call 1's channel and Call 2's leg. Nothing told of it.
        createdLeg2 = f.getCall2EmTime();
        pbx.held.delete(id);
        respondEm(f, 2, id, createdLeg2);
        await f.waitForCondition(() => f.rejectedEvents.length === 1);
        await pause();
        expect(looks).toBe(4);
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          ),
        ).toBe(false);
        expect(f.endedEvents.map(({ channelId }) => channelId)).toEqual(
          id === "chan-1" ? ["chan-1"] : [],
        );
        expect(legEnded).toHaveBeenCalledTimes(id === "em-1" ? 1 : 0);
        expect(deletesOf(f, id)).toBe(0);
        if (id === "em-1") await endLeg(f, inbound.channel);
        await settled(f);
        expect(pbx.held.size).toBe(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([{ pbxHas: "nobody" }, { pbxHas: "Call 1" }] as const)(
    "arms the recording of Call 1 no further once PBX says that its caller is gone (PBX has: $pbxHas)",
    async ({ pbxHas }) => {
      const pbx = pbxHolds();
      const marked = deferred<void>();
      const marks: string[] = [];
      const f = createReusedEmHttpFixture({
        paired: true,
        recordingEligible: true,
        handoffAgentEndpointName: "agent",
        ...pbx.options,
        attachRecording: async () => ({ close: vi.fn() }),
        handleRequest: (method, url) => {
          const [, , kind, id] = url.pathname.split("/");
          if (method === "GET" && kind === "bridges")
            return Promise.resolve(
              Response.json({
                id,
                technology: "softmix",
                bridge_type: "mixing",
                channels: [...(f.bridgeMembers.get(id!) ?? [])],
              }),
            );
          if (method !== "POST" || !url.pathname.endsWith("/variable"))
            return undefined;
          marks.push(url.searchParams.get("variable")!);
          return marked.promise.then(() => new Response(null, { status: 204 }));
        },
      });
      try {
        await openHeldCall1(f, pbx);
        const activated = f.gateway.activateAuthorizedRecording(
          "session-1",
          "token-1",
          new AbortController().signal,
        );
        await f.waitForCondition(() => marks.length === 1);
        if (pbxHas === "nobody") pbx.held.delete("chan-1");
        await reconnectAri(f);
        await pause();
        marked.resolve();
        await activated;
        await pause();
        expect(marks).toEqual([
          "DRTS_RECORDING_CONSENT",
          ...(pbxHas === "nobody" ? [] : ["DRTS_PAIRED_RECORDING()"]),
        ]);
      } finally {
        marked.resolve();
        f.cleanup();
      }
    },
  );

  it.each([{ node: "node-1" }, { node: "node-2" }] as const)(
    "keeps Call 1's media leg on node-1 if PBX says that nobody has em-1 on another node (asked for a refused caller on $node)",
    async ({ node }) => {
      const pbx = pbxHolds();
      let isRefused = false;
      let looks = 0;
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: async (id) => {
          if (id !== "em-1" || !isRefused)
            return pbx.options.handleGetChannel(id);
          // On node-1 the refused caller makes Call 1 ask, too: in vain.
          looks += 1;
          if (node === "node-1" && looks !== 2)
            return Response.json({ message: "busy" }, { status: 503 });
          if (node === "node-1") await f.waitForCondition(() => looks === 4);
          return Response.json({ message: "not found" }, { status: 404 });
        },
      });
      const legEnded = vi.fn();
      f.gateway.controller.on("media.leg_ended", legEnded);
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        f.gateway.controller.beginDrain();
        isRefused = true;
        await f.fireAri({ ...callerUnder(f, "em-1"), asterisk_id: node });
        await pause();
        expect(looks).toBe(node === "node-1" ? 4 : 1);
        expect(legEnded).toHaveBeenCalledTimes(node === "node-1" ? 1 : 0);
        expect(
          f.gateway.controller.isMediaConnectionCurrent(
            "session-1",
            "conn-em-1",
          ),
        ).toBe(node === "node-2");
        expect(deletesOf(f, "em-1")).toBe(0);
        isRefused = false;
        await endLeg(f, inbound.channel);
        await settled(f);
        expect(deletesOf(f, "em-1")).toBe(node === "node-2" ? 1 : 0);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([{ at: "admitted" }, { at: "answered" }, { at: "bridged" }] as const)(
    "asks for no media for a next caller under chan-1 who PBX said, when asked about the earlier one, is gone while being $at",
    async ({ at }) => {
      const pbx = pbxHolds();
      const answered = deferred<void>();
      const failed = deferred<void>();
      let isNext = false;
      let looks = 0;
      // The next caller leaves now, and nothing tells it. The cleanup asks again
      // before this step is done.
      const leave = async () => {
        pbx.held.delete("chan-1");
        const before = looks;
        failed.resolve();
        await f.waitForCondition(() => looks === before + 1);
        await pause();
        answered.resolve();
      };
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: async (id) => {
          if (id !== "chan-1" || !isLeaving)
            return pbx.options.handleGetChannel(id);
          // The first look is the one of the earlier caller's cleanup.
          if ((looks += 1) > 1) return pbx.options.handleGetChannel(id);
          await failed.promise;
          return Response.json({ message: "busy" }, { status: 503 });
        },
        handleRequest: (method, url) => {
          const step = url.pathname.split("/").at(-1);
          if (!isNext || method !== "POST") return undefined;
          if (
            step !==
            { admitted: "", answered: "answer", bridged: "addChannel" }[at]
          )
            return undefined;
          return leave().then(() => new Response(null, { status: 204 }));
        },
        beforeAdmit: () => (isNext && at === "admitted" ? leave() : undefined),
      });
      let isLeaving = false;
      try {
        const { inbound } = await openHeldCall1(f, pbx);
        isLeaving = true;
        await endLeg(f, inbound.channel, "ChannelHangupRequest");
        await f.waitForCondition(() => looks === 1);
        const next = nextCaller(f);
        pbx.held.set("chan-1", next.channel);
        isNext = true;
        await f.fireAri(next);
        await answered.promise;
        await f.waitForCondition(() => f.rejectedEvents.length === 1);
        await settled(f);
        expect(f.getCreateSeq()).toBe(1);
        expect(f.rejectedEvents[0]).toMatchObject({ channelId: "chan-1" });
        expect(f.endedEvents).toHaveLength(1);
        expect(deletesOf(f, "chan-1")).toBe(0);
        expect(f.bridgeMembers.size).toBe(0);
      } finally {
        failed.resolve();
        f.cleanup();
      }
    },
  );

  it.each([{ pbxHad: "nobody" }, { pbxHad: "Call 1's leg" }] as const)(
    "keeps serving a caller under em-1 who came after PBX was asked about Call 1's leg, although the answer comes later (PBX had then: $pbxHad)",
    async ({ pbxHad }) => {
      const pbx = pbxHolds();
      const slow = slowAnswers(pbx);
      const f = createReusedEmHttpFixture({
        paired: false,
        ...pbx.options,
        handleGetChannel: slow.handleGetChannel,
      });
      try {
        await openHeldCall1(f, pbx);
        if (pbxHad === "nobody") pbx.held.delete("em-1");
        slow.slow.add("em-1");
        await reconnectAri(f);
        await f.waitForCondition(() => slow.asked("em-1") === 1);
        slow.slow.clear();
        const next = callerUnder(f, "em-1");
        pbx.held.set("em-1", next.channel);
        await f.fireAri(next);
        await connect(f, pbx, 2, "session-2");
        slow.answers["em-1"]![0]!();
        await pause();
        expect(f.endedEvents.map((e) => e.sessionId)).not.toContain(
          "session-2",
        );
        expect(f.native.bridge.get("session-2")).toBeDefined();
        expect(secondFrameIsSent(f, "session-2")).toBe(true);
        expect(pbx.held.get("em-1")).toBe(next.channel);
      } finally {
        slow.releaseAll();
        f.cleanup();
      }
    },
  );

  /** Whether the controller itself can know that PBX no longer has a channel. */
  const watchGone = (f: ReturnType<typeof createReusedEmHttpFixture>) => {
    let isTold = false;
    const ask = f.ari.getChannel.bind(f.ari);
    f.ari.getChannel = (...asked) => {
      const answer = ask(...asked);
      answer.catch(() => (isTold = true));
      return answer;
    };
    return () => isTold;
  };

  it.each([{ first: "is there" }, { first: "is gone" }] as const)(
    "ends the setup of Call 1 at once however closely PBX's two answers about em-1 follow each other (the first one: em-1 $first)",
    async ({ first }) => {
      const run = async (between: number) => {
        const pbx = pbxHolds();
        const slow = slowAnswers(pbx);
        const f = createReusedEmHttpFixture({
          paired: false,
          ...pbx.options,
          handleGetChannel: slow.handleGetChannel,
        });
        const isToldGone = watchGone(f);
        let openedLate = 0;
        f.gateway.controller.on("media.connection_ready", () => {
          if (isToldGone()) openedLate++;
        });
        try {
          const inbound = f.makeInbound("chan-1");
          pbx.held.set("chan-1", inbound.channel);
          await f.fireAri(inbound);
          await f.waitForCreateCount(1);
          const time = f.getCall1EmTime();
          pbx.held.set("em-1", emLeg(1, time));
          slow.slow.add("chan-1");
          await reconnectAri(f);
          await f.waitForCondition(() => slow.asked("chan-1") === 1);
          slow.slow.add("em-1");
          respondEm(f, 1, "em-1", time);
          await f.waitForCondition(() => slow.asked("em-1") === 1);
          pbx.held.delete("em-1");
          slow.slow.delete("chan-1");
          slow.answers["chan-1"]![0]!();
          await f.waitForCondition(() => slow.asked("em-1") === 2);
          slow.slow.clear();
          const [isThere, isGone] = slow.answers["em-1"]!;
          (first === "is there" ? isThere : isGone)!();
          for (let n = 0; n < between; n++) await Promise.resolve();
          (first === "is there" ? isGone : isThere)!();
          await settled(f);
          return [
            openedLate,
            f.rejectedEvents.length,
            f.bridgeMembers.size,
            pbx.held.size,
          ];
        } finally {
          slow.releaseAll();
          f.cleanup();
        }
      };
      const gaps = Array.from({ length: 48 }, (_, between) => between);
      expect(await Promise.all(gaps.map(run))).toEqual(
        gaps.map(() => [0, 1, 0, 0]),
      );
    },
  );

  it.each(
    (
      [
        { id: "chan-1", before: "the handshake" },
        { id: "em-1", before: "the handshake" },
        { id: "em-1", before: "the bridge" },
      ] as const
    ).flatMap((lost) =>
      ([true, false] as const).map((isLast) => ({ ...lost, isLast })),
    ),
  )(
    "attaches no media for Call 1 however closely PBX's answer that $id is gone and the last answer before $before follow each other (gone comes last=$isLast)",
    async ({ id, before, isLast }) => {
      const run = async (between: number) => {
        let isToldGone = () => false;
        let late = 0;
        const countLate = () => {
          if (isToldGone()) late++;
        };
        const pbx = pbxHolds();
        const slow = slowAnswers(pbx);
        const f = createReusedEmHttpFixture({
          paired: false,
          ...pbx.options,
          handleGetChannel: slow.handleGetChannel,
          beforeAddChannel: countLate,
        });
        isToldGone = watchGone(f);
        f.gateway.controller.on("call.media_attached", countLate);
        try {
          const inbound = f.makeInbound("chan-1");
          pbx.held.set("chan-1", inbound.channel);
          await f.fireAri(inbound);
          await f.waitForCreateCount(1);
          const time = f.getCall1EmTime();
          pbx.held.set("em-1", emLeg(1, time));
          respondEm(f, 1, "em-1", time);
          await f.waitForMediaSocket(1);
          slow.slow.add("chan-1");
          await reconnectAri(f);
          await f.waitForCondition(() => slow.asked("chan-1") === 1);
          // The setup asks about em-1, bridges it and asks about the caller.
          // So does the check after the outage, but the caller first, or the
          // handshake.
          const last = before === "the bridge" ? "em-1" : "chan-1";
          slow.slow.add(last);
          const asked = slow.asked(last);
          void f.fireAri(f.makeEmStart("em-1", "conn-em-1", "session-1", time));
          await f.waitForCondition(() => slow.asked(last) === asked + 1);
          const answers = [slow.answers[last]!.at(-1)!];
          slow.slow.add("em-1");
          pbx.held.delete(id);
          const others = slow.asked(id);
          if (id === "chan-1") f.sendMediaStart(0, "conn-em-1");
          else slow.answers["chan-1"]![0]!();
          await f.waitForCondition(() => slow.asked(id) === others + 1);
          answers.push(slow.answers[id]!.at(-1)!);
          slow.slow.clear();
          if (!isLast) answers.reverse();
          answers[0]!();
          for (let n = 0; n < between; n++) await Promise.resolve();
          answers[1]!();
          await settled(f);
          return [late, f.bridgeMembers.size, pbx.held.size];
        } finally {
          slow.releaseAll();
          f.cleanup();
        }
      };
      const gaps = Array.from({ length: 48 }, (_, between) => between);
      expect(await Promise.all(gaps.map(run))).toEqual(
        gaps.map(() => [0, 0, 0]),
      );
    },
  );
});
