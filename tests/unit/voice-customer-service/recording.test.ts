import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  voiceUtteranceEvidenceSchema,
  type BookingQualification,
  type BookingRequirements,
  type OwnedOrderRecord,
  type VoiceRecordingContinuationEvent,
} from "@drts/contracts";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { newVoiceOrderDefaults } from "../../../apps/api/src/modules/owned-mobility/voice-order-preparation";
import { VoiceCommandRunnerService } from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { readVoiceRecordingContext } from "../../../apps/api/src/modules/voice-booking/voice-recording-context";
import { FirstPartyVoiceMediaRecordingAdapter } from "../../../apps/api/src/modules/voice-booking/voice-media-recording.adapter";
import { createVoiceRecordingContinuation } from "../../../apps/voice-media-worker/src/recording/recording-adapter-factory";
import { createPbxRecordingContinuationSource } from "../../../apps/voice-media-worker/src/recording/pbx-recording-source";
import {
  assertRecordingConsentPurpose,
  createNaturalRecordingConsentRecorder,
} from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import { RecordingContinuation } from "../../../apps/voice-media-worker/src/recording/recording-continuation";
import type { RecorderObjectStore } from "../../../apps/voice-media-worker/src/recording/sealed-recorder";

function wavForPcm(pcmByteLength: number): Uint8Array {
  const buf = new Uint8Array(44 + pcmByteLength);
  buf.set(Buffer.from("RIFF"), 0);
  const view = new DataView(buf.buffer);
  view.setUint32(4, 36 + pcmByteLength, true);
  buf.set(Buffer.from("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  buf.set(Buffer.from("data"), 36);
  view.setUint32(40, pcmByteLength, true);
  return buf;
}

describe("VCS-RECORDING-001: recording continuation, purpose-separated consent, and multi-resource closure", () => {
  it("VA-C04/VA-C05: keeps natural speech recording consent separate from order confirmation and rejects non-echo-filtered audio", async () => {
    expect(() => assertRecordingConsentPurpose("create_booking")).toThrow(
      /recording_consent_purpose_disallowed/,
    );
    expect(() => assertRecordingConsentPurpose("confirm_operation")).toThrow(
      /recording_consent_purpose_disallowed/,
    );

    const calls: Array<Record<string, unknown>> = [];
    const recordConsent = createNaturalRecordingConsentRecorder({
      recordPbxRecordingEvidence: async (_sessionId, _token, body) => {
        calls.push(body as unknown as Record<string, unknown>);
        return {
          gap: false,
          appliedThroughSequence: body.sequence,
          session: { voiceSessionId: "sess-rec-1", sessionVersion: 2 },
        } as never;
      },
    });

    await expect(
      recordConsent({
        voiceSessionId: "sess-rec-1",
        capabilityToken: "tok-1",
        purpose: "recording_disclosure",
        noticeSourceEventId: "notice-evt-1",
        granted: true,
        sequence: 3,
        mediaEpoch: 0,
        utterance: voiceUtteranceEvidenceSchema.parse({
          evidenceRef: "utt-1",
          voiceSessionId: "sess-rec-1",
          callerLegId: "leg-1",
          inputItemId: "item-1",
          inputSequence: 3,
          startedAfterPlaybackSeq: 2,
          echoFiltered: false,
          capturedAt: "2026-12-08T04:00:00.000Z",
        }),
      }),
    ).rejects.toThrow("recording_consent_utterance_not_echo_filtered");

    await recordConsent({
      voiceSessionId: "sess-rec-1",
      capabilityToken: "tok-1",
      purpose: "recording_disclosure",
      noticeSourceEventId: "notice-evt-1",
      granted: true,
      sequence: 3,
      mediaEpoch: 0,
      utterance: voiceUtteranceEvidenceSchema.parse({
        evidenceRef: "utt-2",
        voiceSessionId: "sess-rec-1",
        callerLegId: "leg-1",
        inputItemId: "item-2",
        inputSequence: 4,
        startedAfterPlaybackSeq: 2,
        echoFiltered: true,
        capturedAt: "2026-12-08T04:00:02.000Z",
      }),
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      sourceEventId: "speech-consent:utt-2",
      eventType: "recording_consent_received",
      payload: {
        method: "speech_llm",
        consentPurpose: "recording_disclosure",
        granted: true,
        sourceUtteranceRef: "utt-2",
        echoFiltered: true,
      },
    });
  });

  it("VA-C06/VA-C07/VA-C11/VA-R09: fails closed when unilateral track is missing and mints closure on paired + StasisEnd completion", async () => {
    const gateway = new EventEmitter() as EventEmitter & {
      off: (e: string, l: (...args: unknown[]) => void) => EventEmitter;
    };
    const events: VoiceRecordingContinuationEvent[] = [];
    const journal = {
      append: async (_id: string, ev: VoiceRecordingContinuationEvent) => {
        events.push(ev);
        return ev;
      },
      read: async () => events,
    };
    const objects = new Map<
      string,
      {
        bytes: Uint8Array;
        objectVersion: string;
        recordingMetadata?: Record<string, unknown>;
      }
    >();
    const store: RecorderObjectStore = {
      putRecordingImmutable: async (metadata, bytes) => {
        const objectVersion = `v-${objects.size + 1}`;
        const objectKey = `${metadata.brandId}/${metadata.callId}/${metadata.recordingId}/${metadata.channel}-${objectVersion}`;
        const durableAt = "2026-12-08T04:01:00.000Z";
        const copied = Uint8Array.from(bytes);
        objects.set(`${objectKey}:${objectVersion}`, {
          bytes: copied,
          objectVersion,
          recordingMetadata: {
            ...metadata,
            objectKey,
            objectVersion,
            durableAt,
          },
        });
        return { objectKey, objectVersion, durableAt };
      },
      putImmutable: async (recScope, bytes) => {
        const objectVersion = `v-${objects.size + 1}`;
        const objectKey = `${recScope.brandId}/${recScope.callId}/${recScope.recordingId}/manifest-${objectVersion}`;
        objects.set(`${objectKey}:${objectVersion}`, {
          bytes: Uint8Array.from(bytes),
          objectVersion,
        });
        return {
          objectKey,
          objectVersion,
          durableAt: "2026-12-08T04:01:00.000Z",
        };
      },
      readVersion: async (_recScope, objectKey, objectVersion) => {
        const found = objects.get(`${objectKey}:${objectVersion}`);
        if (!found) {
          throw new Error(`Missing object ${objectKey}:${objectVersion}`);
        }
        return {
          bytes: found.bytes,
          objectVersion: found.objectVersion,
          ...(found.recordingMetadata
            ? { recordingMetadata: found.recordingMetadata as never }
            : {}),
        };
      },
    };
    const source = createPbxRecordingContinuationSource(gateway, journal);
    const continuation = new RecordingContinuation(store, journal, source);
    const scope = {
      brandId: "brand-1",
      callId: "call-1",
      recordingId: "rec-1",
      legId: "leg-1",
    };

    const sub = continuation.attach("sess-rec-1", scope);
    const wav = wavForPcm(16_000); // 1000ms @ 8kHz 16-bit PCM

    gateway.emit("call.admitted", {
      channelId: "chan-1",
      sessionId: "sess-rec-1",
    });
    gateway.emit("call.recording_segment_ready", {
      sessionId: "sess-rec-1",
      channel: "in",
      bytes: wav,
      durationMs: 1000,
      recordingStartedAt: "2026-12-08T04:00:00.000Z",
      name: "rec-in",
    });
    gateway.emit("call.recording_call_ended", {
      sessionId: "sess-rec-1",
      endedAt: "2026-12-08T04:00:01.000Z",
    });
    gateway.emit("call.ended", {
      channelId: "chan-1",
      sessionId: "sess-rec-1",
    });

    await new Promise((r) => setTimeout(r, 20));
    // Unilateral track only must NOT forge bidirectional closure
    expect(events.some((e) => e.kind === "closure")).toBe(false);

    // Late arrival of outbound track completes bidirectional coverage and mints closure
    gateway.emit("call.recording_segment_ready", {
      sessionId: "sess-rec-1",
      channel: "out",
      bytes: wav,
      durationMs: 1000,
      recordingStartedAt: "2026-12-08T04:00:00.000Z",
      name: "rec-out",
    });

    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === "closure")).toBe(true);
    });
    sub.close();
    expect(events.filter((e) => e.kind === "segment")).toHaveLength(2);
  });

  it("VA-R07/VA-A05: readVoiceRecordingContext returns all multi-order and non-booking resource links in a single query and adapter fails closed without closure", async () => {
    const context = await readVoiceRecordingContext(
      {
        query: async (sql: string) => {
          expect(
            sql.trimStart().startsWith("SELECT s.call_id, scope.brand_id"),
          ).toBe(true);
          return {
            command: "SELECT",
            rowCount: 4,
            oid: 0,
            fields: [],
            rows: [
              {
                call_id: "call-1",
                brand_id: "brand-1",
                bound_order_id: "ord-1",
                resource_type: "order",
                resource_ref: "ord-2",
              },
              {
                call_id: "call-1",
                brand_id: "brand-1",
                bound_order_id: "ord-2",
                resource_type: "order",
                resource_ref: "ord-2",
              },
              {
                call_id: "call-1",
                brand_id: "brand-1",
                bound_order_id: "ord-1",
                resource_type: "customer_case",
                resource_ref: "case-1",
              },
              {
                call_id: "call-1",
                brand_id: "brand-1",
                bound_order_id: "ord-2",
                resource_type: "customer_case",
                resource_ref: "case-1",
              },
            ] as never[],
          };
        },
      },
      "sess-rec-2",
    );

    expect(context).toEqual({
      callId: "call-1",
      brandId: "brand-1",
      linkedOrderId: "ord-1",
      linkedOrderIds: ["ord-1", "ord-2"],
      linkedResources: [
        { resourceType: "order", resourceRef: "ord-2" },
        { resourceType: "customer_case", resourceRef: "case-1" },
      ],
    });

    const legacyContext = await readVoiceRecordingContext(
      {
        query: async () => ({
          command: "SELECT",
          rowCount: 1,
          oid: 0,
          fields: [],
          rows: [
            {
              call_id: "call-legacy",
              brand_id: "brand-1",
              bound_order_id: null,
            },
          ] as never[],
        }),
      },
      "sess-legacy",
    );
    expect(legacyContext).toEqual({
      callId: "call-legacy",
      brandId: "brand-1",
      linkedOrderId: null,
      linkedOrderIds: [],
      linkedResources: [],
    });

    const adapter = new FirstPartyVoiceMediaRecordingAdapter(
      {
        resolveRecordingContinuationScope: async () => ({
          brandId: "brand-1",
          callId: "call-1",
          recordingId: "rec-1",
          legId: "leg-1",
        }),
        readRecordingContinuation: async () => [],
      } as never,
      { resolve: vi.fn() },
      { baseUrl: "https://worker.internal", internalKey: "k" },
    );
    await expect(
      adapter.finalizeRecording({
        voiceSessionId: "sess-rec-2",
        scope: {
          brandId: "brand-1",
          callId: "call-1",
          recordingId: "rec-1",
          legId: "leg-1",
        },
      } as never),
    ).rejects.toThrow("voice_recording_closure_unavailable");
  });

  it("N14/N15: createVoiceRecordingContinuation fails closed without storage/source and factory removes stale test-only claim", () => {
    expect(
      createVoiceRecordingContinuation({}, undefined, undefined),
    ).toBeUndefined();
    const factorySource = readFileSync(
      resolve(
        __dirname,
        "../../../apps/voice-media-worker/src/recording/recording-adapter-factory.ts",
      ),
      "utf8",
    );
    expect(factorySource).not.toContain(
      "still only ever supplied by a test today",
    );
    expect(factorySource).toContain("createPbxRecordingContinuationSource");
  });
});

type StoredOwnedOrderRow = {
  order_id: string;
  status: string;
  updated_at: string;
  record: OwnedOrderRecord & { recordingEvidenceRef?: string };
};

const TEST_RESOURCE_SCOPE_ID = "33333333-3333-4333-8333-333333333333";

function buildQualifiedVoiceOrder(
  overrides: Partial<OwnedOrderRecord & { recordingEvidenceRef?: string }> = {},
): OwnedOrderRecord & { recordingEvidenceRef?: string } {
  const now = "2026-12-12T01:00:00.000Z";
  const timingMode = overrides.timingMode ?? "on_demand";
  const serviceProductCode: BookingQualification["serviceProductCode"] =
    overrides.serviceProductCode === "taxi_reservation" ||
    timingMode === "scheduled"
      ? "taxi_reservation"
      : "taxi_realtime";
  const qualification: BookingQualification = {
    resourceScopeId: TEST_RESOURCE_SCOPE_ID,
    scopeVersion: 1,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode,
    requestedAt: now,
    timeZone: "Asia/Taipei",
    timingMode,
    pickup: {
      address: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    } as BookingQualification["pickup"],
    dropoff: {
      address: {
        address: "台北市信義區市府路1號",
        lat: 25.0375,
        lng: 121.5637,
      },
    } as BookingQualification["dropoff"],
    serviceArea: {
      decision: "serviceable",
      serviceProductType: serviceProductCode,
      evaluatedAt: now,
      stops: [],
      serviceAreaCodes: ["taipei-metro"],
      geometryVersionRefs: ["v1"],
      reasonCodes: [],
      reasonMessages: [],
    } as BookingQualification["serviceArea"],
    validatedAt: now,
    validUntil: "2026-12-12T01:10:00.000Z",
  };
  const requirements: BookingRequirements = {
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard",
    requiredCapabilities: [],
    bookerContact: { name: "Voice Caller", phone: "0912345678" },
    passengerContact: { name: "Voice Caller", phone: "0912345678" },
    driverContactRole: "passenger",
    policyVersion: "scope-v1",
    validationReference: "prop-late-finalize",
  };
  return {
    ...newVoiceOrderDefaults(),
    orderId: "ord-late-1",
    orderNo: "VOICE-ord-late-1",
    orderDomain: "owned",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    dispatchSemantics: timingMode === "scheduled" ? "reservation" : "realtime",
    businessDispatchSubtype: null,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode,
    timingMode,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    operatingAuthorizationId: null,
    callId: "call-late-1",
    voiceIntentId: "intent-late-1",
    aggregateVersion: 1,
    recordingId: null,
    pickup: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    dropoff: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    passenger: requirements.passengerContact,
    luggageCount: 0,
    notes: null,
    bookingQualification: qualification,
    bookingRequirements: requirements,
    complianceFlags: ["recording_pending"],
    status: "recording_pending",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function buildVerifiedRecordingResult(scope: {
  brandId: string;
  callId: string;
  recordingId: string;
  legId: string;
}) {
  return {
    scope,
    coverage: {
      startMs: 0,
      endMs: 2500,
      channels: ["inbound", "outbound"],
      closedEventId: `close-${scope.recordingId}`,
      endedAt: "2026-12-12T01:02:00.000Z",
    },
    recordingId: scope.recordingId,
    manifestRef: {
      objectKey: `${scope.brandId}/${scope.callId}/${scope.recordingId}/manifest-v1`,
      objectVersion: "v-1",
      checksum: "b".repeat(64),
      byteLength: 8192,
      durableAt: "2026-12-12T01:02:01.000Z",
    },
    recordingUrl: `https://media.internal/${scope.recordingId}`,
    verifiedAt: "2026-12-12T01:02:02.000Z",
  };
}

function createLateFinalizeHarness(options: {
  voiceSessionId: string | null;
  callId: string;
  brandId: string;
  recordingId: string;
  legId?: string;
  linkedOrderIds: string[];
  crmRecord?: Record<string, unknown> | null;
  orders: Array<OwnedOrderRecord & { recordingEvidenceRef?: string }>;
  workPayload?: Record<string, unknown>;
  canonicalScope?: {
    brandId: string;
    callId: string;
    recordingId: string;
    legId: string;
  };
  finalizeResultOverride?: Record<string, unknown>;
}) {
  const legId = options.legId ?? "leg-late-1";
  const canonicalScope = options.canonicalScope ?? {
    brandId: options.brandId,
    callId: options.callId,
    recordingId: options.recordingId,
    legId,
  };
  const orderStore = new Map<string, StoredOwnedOrderRow>();
  for (const order of options.orders) {
    orderStore.set(order.orderId, {
      order_id: order.orderId,
      status: order.status,
      updated_at: order.updatedAt,
      record: structuredClone(order),
    });
  }
  const crmStore = new Map<string, Record<string, unknown>>();
  if (options.crmRecord !== null) {
    crmStore.set(
      options.callId,
      structuredClone(
        options.crmRecord ?? {
          callId: options.callId,
          recordingState: "pending",
          flags: ["recording_pending", "crm_keep_flag"],
        },
      ),
    );
  }
  let sessionRecordingState = "pending";
  let sessionVersion = 1;
  let workLeased = false;
  const txExecutedSql: string[] = [];
  const orderUpdates: Array<{
    orderId: string;
    patch: Record<string, unknown>;
  }> = [];
  let transactionCount = 0;

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    txExecutedSql.push(sql);
    if (sql.includes("WITH candidate AS")) {
      if (workLeased) return { rows: [], rowCount: 0 };
      workLeased = true;
      return {
        rows: [
          {
            work_id: "work-late-1",
            voice_session_id: options.voiceSessionId,
            work_type: "finalize_recording",
            dedupe_key: options.voiceSessionId
              ? `finalize_recording:ai:${options.voiceSessionId}`
              : `finalize_recording:call:${options.callId}`,
            lease_epoch: 1,
            attempt: 1,
            payload_ref: JSON.stringify(options.workPayload ?? {}),
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("SELECT s.call_id, scope.brand_id")) {
      const rows =
        options.linkedOrderIds.length > 0
          ? options.linkedOrderIds.map((oid) => ({
              call_id: options.callId,
              brand_id: options.brandId,
              bound_order_id: null,
              resource_type: "order",
              resource_ref: oid,
            }))
          : [
              {
                call_id: options.callId,
                brand_id: options.brandId,
                bound_order_id: null,
                resource_type: null,
                resource_ref: null,
              },
            ];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("SELECT record FROM crm.phase1_call_sessions")) {
      const cid = String(params[0]);
      const rec = crmStore.get(cid);
      return rec
        ? { rows: [{ record: structuredClone(rec) }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes("UPDATE crm.phase1_call_sessions")) {
      const cid = String(params[0]);
      crmStore.set(cid, JSON.parse(String(params[1])));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE voice.session")) {
      sessionRecordingState = "finalized";
      sessionVersion += 1;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SELECT order_id FROM ops.phase1_owned_orders")) {
      const orderId = String(params[0]);
      const row = orderStore.get(orderId);
      return row
        ? { rows: [{ order_id: row.order_id }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (
      sql.includes(
        "SELECT record, aggregate_version FROM ops.phase1_owned_orders",
      )
    ) {
      const orderId = String(params[0]);
      const expectedCallId = params[1] as string | null;
      const crmLinkedOrderId = params[2] as string | null;
      const row = orderStore.get(orderId);
      if (!row) return { rows: [], rowCount: 0 };
      const generatedCallId =
        typeof row.record.callId === "string" && row.record.callId.length > 0
          ? row.record.callId
          : null;
      const matchesOriginatingCall =
        (expectedCallId !== null && generatedCallId === expectedCallId) ||
        (generatedCallId === null &&
          crmLinkedOrderId !== null &&
          row.order_id === crmLinkedOrderId);
      if (!matchesOriginatingCall) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            record: structuredClone(row.record),
            aggregate_version: row.record.aggregateVersion ?? 1,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("UPDATE ops.phase1_owned_orders")) {
      const orderId = String(params[0]);
      const patch = JSON.parse(String(params[1])) as Record<string, unknown>;
      const row = orderStore.get(orderId);
      if (!row) return { rows: [], rowCount: 0 };
      const merged = { ...row.record, ...patch } as OwnedOrderRecord & {
        recordingEvidenceRef?: string;
      };
      row.record = merged;
      row.status = typeof patch.status === "string" ? patch.status : row.status;
      row.updated_at =
        typeof patch.updatedAt === "string" ? patch.updatedAt : row.updated_at;
      orderUpdates.push({ orderId, patch });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE voice.work_item")) {
      return { rows: [{ work_id: "work-late-1" }], rowCount: 1 };
    }
    if (sql.includes("to_regclass")) {
      return { rows: [{ exists: false }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  });

  const repository = {
    isEnabled: () => true,
    resolveRecordingContinuationScope: vi.fn(async () => canonicalScope),
    withTransaction: async <T>(
      fn: (tx: { query: typeof query }) => Promise<T>,
    ): Promise<T> => {
      transactionCount += 1;
      const orderSnapshot = new Map(
        [...orderStore.entries()].map(([k, v]) => [k, structuredClone(v)]),
      );
      const crmSnapshot = new Map(
        [...crmStore.entries()].map(([k, v]) => [k, structuredClone(v)]),
      );
      const prevSessionState = sessionRecordingState;
      const prevSessionVersion = sessionVersion;
      const prevUpdateCount = orderUpdates.length;
      try {
        return await fn({ query });
      } catch (err) {
        orderStore.clear();
        for (const [k, v] of orderSnapshot) orderStore.set(k, v);
        crmStore.clear();
        for (const [k, v] of crmSnapshot) crmStore.set(k, v);
        sessionRecordingState = prevSessionState;
        sessionVersion = prevSessionVersion;
        orderUpdates.length = prevUpdateCount;
        throw err;
      }
    },
  };

  const finalizeRecording = vi.fn(
    async (params: { scope: typeof canonicalScope }) => {
      if (options.finalizeResultOverride) return options.finalizeResultOverride;
      return buildVerifiedRecordingResult(params.scope);
    },
  );

  const runner = new VoiceCommandRunnerService(
    { repository } as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    { finalizeRecording } as never,
  );

  const auditService = new AuditNotificationService();
  const ownedMobility = new OwnedMobilityService(
    new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      auditService,
      new DriverProfileService(auditService),
    ),
    auditService,
    new CallcenterService(auditService),
    new OwnedMobilityTaskEventsService(new EventEmitter() as never),
    new OpsDispatchEventsService(new EventEmitter() as never),
    {
      isEnabled: () => true,
      findOrderById: async (orderId: string) => {
        const row = orderStore.get(orderId);
        return row ? structuredClone(row.record) : null;
      },
    } as never,
    undefined,
  );

  return {
    runner,
    ownedMobility,
    orderStore,
    crmStore,
    orderUpdates,
    txExecutedSql,
    query,
    repository,
    finalizeRecording,
    getSessionState: () => ({
      recordingState: sessionRecordingState,
      sessionVersion,
    }),
    getTransactionCount: () => transactionCount,
  };
}

describe("VOICE-R03-CONFIRM-ORDER-RECORD-20261211: late finalize_recording order binding", () => {
  it("atomically publishes recordingId/evidence and recording_bound, removes stale markers, preserves unrelated flags, and clears recording_gate_queue on qualified dispatch readback", async () => {
    const pendingOrder = buildQualifiedVoiceOrder({
      orderId: "ord-pending-1",
      callId: "call-late-1",
      status: "recording_pending",
      timingMode: "on_demand",
      serviceProductCode: "taxi_realtime",
      recordingId: null,
      complianceFlags: [
        "vip_priority",
        "recording_pending",
        "recording_missing",
        "wheelchair_accessible",
      ],
      aggregateVersion: 1,
    });
    const createdOrder = buildQualifiedVoiceOrder({
      orderId: "ord-created-2",
      callId: "call-late-1",
      status: "created",
      timingMode: "scheduled",
      serviceProductCode: "taxi_reservation",
      recordingId: null,
      complianceFlags: [
        "recording_pending",
        "recording_pending_callback",
        "quiet_ride",
      ],
      aggregateVersion: 1,
    });

    const h = createLateFinalizeHarness({
      voiceSessionId: "sess-late-1",
      callId: "call-late-1",
      brandId: "brand-1",
      recordingId: "rec-late-1",
      linkedOrderIds: ["ord-created-2", "ord-pending-1"],
      orders: [pendingOrder, createdOrder],
    });

    // Before finalize: real OwnedMobilityService readback gates both orders in recording_gate_queue.
    const beforePending =
      await h.ownedMobility.getOrderForRead("ord-pending-1");
    expect(beforePending.queueFamily).toBe("recording_gate_queue");
    expect(beforePending.queueEntryReason).toBe(
      "recording_missing_for_dispatch",
    );
    expect(beforePending.recordingId).toBeNull();

    const beforeCreated =
      await h.ownedMobility.getOrderForRead("ord-created-2");
    expect(beforeCreated.queueFamily).toBe("recording_gate_queue");
    expect(beforeCreated.queueEntryReason).toBe(
      "recording_missing_for_dispatch",
    );
    expect(beforeCreated.recordingId).toBeNull();

    const runResult = await h.runner.runOnce({
      supportedTypes: ["finalize_recording"],
    });
    expect(runResult).toMatchObject({
      success: true,
      workType: "finalize_recording",
    });

    // Single atomic UPDATE per originating order with validated evidence, flags, and version bump.
    expect(h.orderUpdates).toHaveLength(2);
    expect(h.orderUpdates.map((u) => u.orderId)).toEqual([
      "ord-created-2",
      "ord-pending-1",
    ]);

    const expectedEvidenceRef = "brand-1/call-late-1/rec-late-1/manifest-v1";
    expect(h.orderStore.get("ord-pending-1")!.status).toBe(
      "ready_for_dispatch",
    );
    expect(h.orderStore.get("ord-pending-1")!.record).toMatchObject({
      recordingId: "rec-late-1",
      recordingEvidenceRef: expectedEvidenceRef,
      status: "ready_for_dispatch",
      aggregateVersion: 2,
      complianceFlags: [
        "vip_priority",
        "wheelchair_accessible",
        "recording_bound",
      ],
    });

    expect(h.orderStore.get("ord-created-2")!.status).toBe("created");
    expect(h.orderStore.get("ord-created-2")!.record).toMatchObject({
      recordingId: "rec-late-1",
      recordingEvidenceRef: expectedEvidenceRef,
      status: "created",
      aggregateVersion: 2,
      complianceFlags: ["quiet_ride", "recording_bound"],
    });

    // Call session and voice.session also finalized atomically.
    expect(h.getSessionState()).toEqual({
      recordingState: "finalized",
      sessionVersion: 2,
    });
    expect(h.crmStore.get("call-late-1")).toMatchObject({
      recordingId: "rec-late-1",
      recordingEvidenceRef: expectedEvidenceRef,
      recordingState: "bound",
      flags: ["crm_keep_flag", "recording_bound"],
    });

    // Qualified dispatch readback via real OwnedMobilityService clears recording_gate_queue.
    const afterPending = await h.ownedMobility.getOrderForRead("ord-pending-1");
    expect(afterPending.status).toBe("ready_for_dispatch");
    expect(afterPending.recordingId).toBe("rec-late-1");
    expect(afterPending.complianceFlags).toEqual([
      "vip_priority",
      "wheelchair_accessible",
      "recording_bound",
    ]);
    expect(afterPending.queueFamily).toBe("realtime_ready_queue");
    expect(afterPending.queueEntryReason).toBe("realtime_ready_for_dispatch");
    expect(afterPending.bookingQualification?.resourceScopeId).toBe(
      TEST_RESOURCE_SCOPE_ID,
    );
    expect(afterPending.bookingQualification?.serviceProductCode).toBe(
      "taxi_realtime",
    );

    const afterCreated = await h.ownedMobility.getOrderForRead("ord-created-2");
    expect(afterCreated.status).toBe("created");
    expect(afterCreated.recordingId).toBe("rec-late-1");
    expect(afterCreated.complianceFlags).toEqual([
      "quiet_ride",
      "recording_bound",
    ]);
    expect(afterCreated.queueFamily).toBeNull();
    expect(afterCreated.queueEntryReason).toBeNull();
    expect(afterCreated.bookingQualification?.resourceScopeId).toBe(
      TEST_RESOURCE_SCOPE_ID,
    );
    expect(afterCreated.bookingQualification?.serviceProductCode).toBe(
      "taxi_reservation",
    );
  });

  it("is idempotent on repeat finalize_recording completion and avoids redundant order writes", async () => {
    const orderPending = buildQualifiedVoiceOrder({
      orderId: "ord-idem-1",
      callId: "call-idem-1",
      status: "recording_pending",
      complianceFlags: ["recording_pending", "vip_priority"],
      aggregateVersion: 1,
    });
    const orderAlreadyBound = buildQualifiedVoiceOrder({
      orderId: "ord-idem-2",
      callId: "call-idem-1",
      status: "ready_for_dispatch",
      recordingId: "rec-idem-1",
      recordingEvidenceRef: "brand-1/call-idem-1/rec-idem-1/manifest-v1",
      complianceFlags: ["recording_bound", "custom_flag"],
      aggregateVersion: 3,
      updatedAt: "2026-12-12T01:01:00.000Z",
    });

    const h = createLateFinalizeHarness({
      voiceSessionId: "sess-idem-1",
      callId: "call-idem-1",
      brandId: "brand-1",
      recordingId: "rec-idem-1",
      linkedOrderIds: ["ord-idem-1", "ord-idem-2"],
      orders: [orderPending, orderAlreadyBound],
    });

    const verifiedResult = buildVerifiedRecordingResult({
      brandId: "brand-1",
      callId: "call-idem-1",
      recordingId: "rec-idem-1",
      legId: "leg-late-1",
    });
    const workRecord = {
      workId: "work-idem-1",
      voiceSessionId: "sess-idem-1",
      workType: "finalize_recording",
      dedupeKey: "finalize_recording:ai:sess-idem-1",
      leaseEpoch: 1,
      attempt: 1,
      payloadRef: "{}",
    };

    // First completion binds ord-idem-1 and skips already-bound ord-idem-2.
    await h.repository.withTransaction((tx) =>
      h.runner.completeWorkItemWithDomainState(
        tx as never,
        workRecord as never,
        verifiedResult,
      ),
    );
    expect(h.orderUpdates).toHaveLength(1);
    expect(h.orderUpdates[0]!.orderId).toBe("ord-idem-1");
    expect(h.orderStore.get("ord-idem-1")!.record.aggregateVersion).toBe(2);
    expect(h.orderStore.get("ord-idem-2")!.record.aggregateVersion).toBe(3);
    expect(h.orderStore.get("ord-idem-2")!.record.complianceFlags).toEqual([
      "recording_bound",
      "custom_flag",
    ]);
    const updatedAtAfterFirst =
      h.orderStore.get("ord-idem-1")!.record.updatedAt;

    // Second completion with the same verified result performs zero order UPDATEs.
    await h.repository.withTransaction((tx) =>
      h.runner.completeWorkItemWithDomainState(
        tx as never,
        workRecord as never,
        verifiedResult,
      ),
    );
    expect(h.orderUpdates).toHaveLength(1);
    expect(h.orderStore.get("ord-idem-1")!.record.aggregateVersion).toBe(2);
    expect(h.orderStore.get("ord-idem-1")!.record.updatedAt).toBe(
      updatedAtAfterFirst,
    );
    expect(h.orderStore.get("ord-idem-1")!.record.complianceFlags).toEqual([
      "vip_priority",
      "recording_bound",
    ]);
  });

  it("never binds a different call's original order via its later change/cancel link while binding this call's own orders", async () => {
    const origBoundOrder = buildQualifiedVoiceOrder({
      orderId: "ord-orig-bound",
      callId: "call-orig-1",
      status: "ready_for_dispatch",
      recordingId: "rec-orig-1",
      recordingEvidenceRef: "brand-1/call-orig-1/rec-orig-1/manifest-v1",
      complianceFlags: ["orig_flag", "recording_bound"],
      aggregateVersion: 2,
    });
    const origPendingOrder = buildQualifiedVoiceOrder({
      orderId: "ord-orig-pending",
      callId: "call-orig-1",
      status: "recording_pending",
      recordingId: null,
      complianceFlags: ["recording_pending", "orig_pending_flag"],
      aggregateVersion: 1,
    });
    const unrelatedLegacyOrder = buildQualifiedVoiceOrder({
      orderId: "ord-legacy-other",
      callId: null,
      status: "recording_pending",
      recordingId: null,
      complianceFlags: ["recording_pending"],
      aggregateVersion: 1,
    });
    const call2OwnOrder = buildQualifiedVoiceOrder({
      orderId: "ord-call2-own",
      callId: "call-change-2",
      status: "recording_pending",
      recordingId: null,
      complianceFlags: ["recording_pending", "new_order_flag"],
      aggregateVersion: 1,
    });

    const h = createLateFinalizeHarness({
      voiceSessionId: "sess-change-2",
      callId: "call-change-2",
      brandId: "brand-1",
      recordingId: "rec-change-2",
      linkedOrderIds: [
        "ord-orig-bound",
        "ord-orig-pending",
        "ord-legacy-other",
        "ord-call2-own",
      ],
      crmRecord: {
        callId: "call-change-2",
        linkedOrderId: null,
        recordingState: "pending",
        flags: ["recording_pending"],
      },
      orders: [
        origBoundOrder,
        origPendingOrder,
        unrelatedLegacyOrder,
        call2OwnOrder,
      ],
    });

    const res = await h.runner.runOnce({
      supportedTypes: ["finalize_recording"],
    });
    expect(res).toMatchObject({ success: true });

    // Only call-change-2's own order is bound; Call 1's orders & unrelated legacy order stay untouched.
    expect(h.orderUpdates.map((u) => u.orderId)).toEqual(["ord-call2-own"]);
    expect(h.orderStore.get("ord-call2-own")!.record).toMatchObject({
      recordingId: "rec-change-2",
      recordingEvidenceRef: "brand-1/call-change-2/rec-change-2/manifest-v1",
      complianceFlags: ["new_order_flag", "recording_bound"],
      status: "ready_for_dispatch",
      aggregateVersion: 2,
    });

    expect(h.orderStore.get("ord-orig-bound")!.record).toMatchObject({
      recordingId: "rec-orig-1",
      recordingEvidenceRef: "brand-1/call-orig-1/rec-orig-1/manifest-v1",
      complianceFlags: ["orig_flag", "recording_bound"],
      aggregateVersion: 2,
    });
    expect(h.orderStore.get("ord-orig-pending")!.record).toMatchObject({
      recordingId: null,
      complianceFlags: ["recording_pending", "orig_pending_flag"],
      status: "recording_pending",
      aggregateVersion: 1,
    });
    expect(
      h.orderStore.get("ord-orig-pending")!.record.recordingEvidenceRef,
    ).toBeUndefined();
    expect(h.orderStore.get("ord-legacy-other")!.record).toMatchObject({
      recordingId: null,
      complianceFlags: ["recording_pending"],
      status: "recording_pending",
      aggregateVersion: 1,
    });

    // Explicit legacy CRM link (call_id IS NULL AND order_id = crmLinkedOrderId) is still bound.
    const legacyOwnOrder = buildQualifiedVoiceOrder({
      orderId: "ord-legacy-own",
      callId: null,
      status: "recording_pending",
      recordingId: null,
      complianceFlags: ["recording_pending", "legacy_flag"],
      aggregateVersion: 1,
    });
    const hLegacy = createLateFinalizeHarness({
      voiceSessionId: null,
      callId: "call-legacy-3",
      brandId: "brand-1",
      recordingId: "rec-legacy-3",
      linkedOrderIds: ["ord-legacy-own"],
      workPayload: {
        callId: "call-legacy-3",
        brandId: "brand-1",
        recordingId: "rec-legacy-3",
        legId: "leg-late-1",
        linkedOrderId: "ord-legacy-own",
      },
      crmRecord: {
        callId: "call-legacy-3",
        linkedOrderId: "ord-legacy-own",
        recordingState: "pending",
        flags: ["recording_pending"],
      },
      orders: [legacyOwnOrder],
    });
    const legacyRes = await hLegacy.runner.runOnce({
      supportedTypes: ["finalize_recording"],
    });
    expect(legacyRes).toMatchObject({ success: true });
    expect(hLegacy.orderUpdates.map((u) => u.orderId)).toEqual([
      "ord-legacy-own",
    ]);
    expect(hLegacy.orderStore.get("ord-legacy-own")!.record).toMatchObject({
      recordingId: "rec-legacy-3",
      recordingEvidenceRef: "brand-1/call-legacy-3/rec-legacy-3/manifest-v1",
      complianceFlags: ["legacy_flag", "recording_bound"],
      status: "ready_for_dispatch",
      aggregateVersion: 2,
    });
  });

  it("preserves verified media, session, and scope validation and leaves pending order untouched on rejection", async () => {
    const baseOrder = buildQualifiedVoiceOrder({
      orderId: "ord-val-1",
      callId: "call-val-1",
      status: "recording_pending",
      complianceFlags: ["recording_pending", "keep_me"],
      aggregateVersion: 1,
    });
    const workRecord = {
      workId: "work-val-1",
      voiceSessionId: "sess-val-1",
      workType: "finalize_recording",
      dedupeKey: "finalize_recording:ai:sess-val-1",
      leaseEpoch: 1,
      attempt: 1,
      payloadRef: "{}",
    };

    // 1. Unverified manifest (missing checksum)
    const hManifest = createLateFinalizeHarness({
      voiceSessionId: "sess-val-1",
      callId: "call-val-1",
      brandId: "brand-1",
      recordingId: "rec-val-1",
      linkedOrderIds: ["ord-val-1"],
      orders: [baseOrder],
    });
    const badManifest = buildVerifiedRecordingResult({
      brandId: "brand-1",
      callId: "call-val-1",
      recordingId: "rec-val-1",
      legId: "leg-late-1",
    });
    badManifest.manifestRef.checksum = "";
    await expect(
      hManifest.repository.withTransaction((tx) =>
        hManifest.runner.completeWorkItemWithDomainState(
          tx as never,
          workRecord as never,
          badManifest,
        ),
      ),
    ).rejects.toThrow(/voice_recording_manifest_unverified/);
    expect(hManifest.orderUpdates).toHaveLength(0);
    expect(
      hManifest.orderStore.get("ord-val-1")!.record.complianceFlags,
    ).toEqual(["recording_pending", "keep_me"]);

    // 2. Original session scope mismatch (wrong brandId/callId)
    const hSessionMismatch = createLateFinalizeHarness({
      voiceSessionId: "sess-val-1",
      callId: "call-val-1",
      brandId: "brand-1",
      recordingId: "rec-val-1",
      linkedOrderIds: ["ord-val-1"],
      orders: [baseOrder],
    });
    const wrongCallResult = buildVerifiedRecordingResult({
      brandId: "brand-1",
      callId: "call-other-999",
      recordingId: "rec-val-1",
      legId: "leg-late-1",
    });
    await expect(
      hSessionMismatch.repository.withTransaction((tx) =>
        hSessionMismatch.runner.completeWorkItemWithDomainState(
          tx as never,
          workRecord as never,
          wrongCallResult,
        ),
      ),
    ).rejects.toThrow(/original session scope mismatch/);
    expect(hSessionMismatch.orderUpdates).toHaveLength(0);
    expect(
      (await hSessionMismatch.ownedMobility.getOrderForRead("ord-val-1"))
        .queueFamily,
    ).toBe("recording_gate_queue");

    // 3. Durable recording continuation identity mismatch
    const hDurableMismatch = createLateFinalizeHarness({
      voiceSessionId: "sess-val-1",
      callId: "call-val-1",
      brandId: "brand-1",
      recordingId: "rec-val-1",
      linkedOrderIds: ["ord-val-1"],
      canonicalScope: {
        brandId: "brand-1",
        callId: "call-val-1",
        recordingId: "rec-canonical-different",
        legId: "leg-late-1",
      },
      orders: [baseOrder],
    });
    const nonCanonicalResult = buildVerifiedRecordingResult({
      brandId: "brand-1",
      callId: "call-val-1",
      recordingId: "rec-val-1",
      legId: "leg-late-1",
    });
    await expect(
      hDurableMismatch.repository.withTransaction((tx) =>
        hDurableMismatch.runner.completeWorkItemWithDomainState(
          tx as never,
          workRecord as never,
          nonCanonicalResult,
        ),
      ),
    ).rejects.toThrow(/durable recording identity mismatch/);
    expect(hDurableMismatch.orderUpdates).toHaveLength(0);
    expect(
      hDurableMismatch.orderStore.get("ord-val-1")!.record.recordingId,
    ).toBeNull();
  });
});
