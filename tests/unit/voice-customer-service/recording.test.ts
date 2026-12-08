import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  voiceUtteranceEvidenceSchema,
  type VoiceRecordingContinuationEvent,
} from "@drts/contracts";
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

    gateway.emit("call.admitted", { channelId: "chan-1", sessionId: "sess-rec-1" });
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
    gateway.emit("call.ended", { channelId: "chan-1", sessionId: "sess-rec-1" });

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
          expect(sql.trimStart().startsWith("SELECT s.call_id, scope.brand_id")).toBe(true);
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
            { call_id: "call-legacy", brand_id: "brand-1", bound_order_id: null },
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
    expect(factorySource).not.toContain("still only ever supplied by a test today");
    expect(factorySource).toContain("createPbxRecordingContinuationSource");
  });
});
