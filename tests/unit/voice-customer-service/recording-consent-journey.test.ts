import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { PbxCallAuthorityVerifier } from "../../../apps/voice-media-worker/src/pbx/pbx-call-authority-verifier";
import { attachAuthorizedPbxRecording } from "../../../apps/voice-media-worker/src/server/pbx-recording-attachment";
import { createNaturalRecordingConsentRecorder } from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { AriClient } from "../../../apps/voice-media-worker/src/pbx/ari-client";
import { MEDIA_WEBSOCKET_CONNECTION_ID_VAR } from "../../../apps/voice-media-worker/src/pbx/external-media-protocol";
import type { RecordingContinuation } from "../../../apps/voice-media-worker/src/recording/recording-continuation";

const sessionId = randomUUID();
const legId = randomUUID();
const scope = {
  brandId: "brand",
  callId: "call",
  legId,
  recordingId: "recording",
};
const noticeSourceEventId = "asterisk-recording-notice:notice";

function input(overrides: { granted?: boolean; echoFiltered?: boolean } = {}) {
  return {
    voiceSessionId: sessionId,
    capabilityToken: "line-capability",
    purpose: "recording_disclosure" as const,
    noticeSourceEventId,
    granted: overrides.granted ?? true,
    sequence: 2,
    mediaEpoch: 0,
    utterance: {
      voiceSessionId: sessionId,
      callerLegId: legId,
      evidenceRef: randomUUID(),
      inputItemId: randomUUID(),
      inputSequence: 2,
      startedAfterPlaybackSeq: 1,
      echoFiltered: overrides.echoFiltered ?? true,
      capturedAt: "2026-12-20T00:00:02.000Z",
    },
  };
}

// Only HTTP and ARI ACK are simulated: the recorder, worker HTTP client,
// scoped attachment and authority verifier are their production implementations.
describe("recording consent transport -> attachment gate", () => {
  it.each([
    ["accepted PBX start ACK", "grant", true],
    ["API denies refused consent", "no-grant", false],
    ["assistant echo", "no-grant", false],
    ["provider start failure", "grant", false],
  ] as const)(
    "%s never starts without a formal scope and ACK",
    async (reason, authority, ack) => {
      const arm = vi.fn(async () => {
        if (!ack) throw new Error("pbx_start_unavailable");
        return { name: "rec-in", state: "recording" };
      });
      const journal = {
        recordAdmission: vi.fn(async () => {}),
        attach: vi.fn(() => ({ close: vi.fn() })),
      };
      const verified = new PbxCallAuthorityVerifier(
        async (token, operation) => {
          expect(operation).toBe("admit");
          if (token !== "grant") throw new Error("invalid grant");
          return { sessionId, principalId: "worker", epoch: 1, scope };
        },
      );
      const onPbxRecordingAuthority = vi.fn(
        async (id: string, token: string) => {
          const attached = await attachAuthorizedPbxRecording(
            verified,
            journal,
            id,
            legId,
            token,
            () => true,
          );
          if (!attached) return;
          try {
            await arm();
          } finally {
            attached.close();
          }
        },
      );
      const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const command = JSON.parse(String(init?.body)) as {
          eventType: string;
          payload: { granted: boolean };
        };
        expect(command.eventType).toBe("recording_consent_received");
        // API grant eligibility is covered by the PG test; this fixture only
        // exercises transport behavior when the API returns no authority.
        const eligible = command.payload.granted === true;
        return Response.json({
          data: {
            applied: true,
            gap: false,
            deduped: false,
            appliedThroughSequence: 2,
            session: { voiceSessionId: sessionId },
            ...(eligible ? { recordingAuthorityToken: authority } : {}),
          },
        });
      });
      const client = new VoiceApiClient(
        {
          baseUrl: "https://fixture.invalid",
          fetchImpl,
          onPbxRecordingAuthority,
        },
        { getToken: async () => "workload" },
      );
      const record = createNaturalRecordingConsentRecorder(client);
      const answer = input({
        granted: reason !== "API denies refused consent",
        echoFiltered: reason !== "assistant echo",
      });
      if (reason === "assistant echo") {
        await expect(record(answer)).rejects.toThrow(
          "recording_consent_utterance_not_echo_filtered",
        );
        expect(fetchImpl).not.toHaveBeenCalled();
      } else if (reason === "provider start failure") {
        await expect(record(answer)).rejects.toThrow("pbx_start_unavailable");
      } else {
        const receipt = await record(answer);
        expect(receipt.recordingAuthorityToken).toBe(
          authority === "grant" ? authority : undefined,
        );
      }
      expect(onPbxRecordingAuthority).toHaveBeenCalledTimes(
        authority === "grant" ? 1 : 0,
      );
      expect(arm).toHaveBeenCalledTimes(authority === "grant" ? 1 : 0);
      expect(journal.recordAdmission).toHaveBeenCalledTimes(
        authority === "grant" ? 2 : 0,
      );
    },
  );

  it.each(["ack", "provider-failure", "caller-hangup"] as const)(
    "real Stasis recorder %s: only a scoped grant can reach ARI and only ACK arms it",
    async (outcome) => {
      const channelId = `carrier-${outcome}`;
      const id = `session-${channelId}`;
      const leg = `leg-${channelId}`;
      const commands: string[] = [];
      const hangups: string[] = [];
      const journal = {
        recordAdmission: vi.fn<RecordingContinuation["recordAdmission"]>(
          async () => {},
        ),
        attach: vi.fn(() => ({ close: vi.fn() })),
      };
      const verifier = new PbxCallAuthorityVerifier(
        async (token, operation) => {
          expect(operation).toBe("admit");
          if (token !== "scoped-grant") throw new Error("unscoped admission");
          return {
            sessionId: id,
            epoch: 1,
            principalId: "worker",
            scope: { ...scope, legId: leg },
          };
        },
      );
      const ari = {
        answerChannel: async () => {},
        hangupChannel: async (id: string) => {
          hangups.push(id);
        },
        createBridge: async (bridgeId: string) => ({ id: bridgeId }),
        addChannelToBridge: async () => {},
        removeChannelFromBridge: async () => {},
        destroyBridge: async () => {},
        createExternalMediaChannel: async () => ({
          id: "external",
          name: "WebSocket/conn-1/1",
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-1" },
        }),
        createSnoopChannel: async ({ snoopId }: { snoopId: string }) => {
          commands.push(`snoop:${snoopId}`);
          return { id: snoopId, name: `Snoop/${snoopId}` };
        },
        recordChannel: async (_channel: string, { name }: { name: string }) => {
          commands.push(`record:${name}`);
          if (outcome === "provider-failure")
            throw new Error("ari_start_failed");
          return { name };
        },
      } as AriClient;
      const gateway = new PbxGateway(
        {
          stasisAppName: "drts-voice",
          carrierEndpointName: "carrier-trunk",
          negotiatedFormat: "ulaw",
          ariHttpBaseUrl: "https://pbx.invalid",
          ariWsBaseUrl: "wss://pbx.invalid",
          ariUsername: "fixture",
          ariPassword: "fixture",
        },
        ari,
        {
          admitCall: async () => ({
            sessionId: id,
            carrierLegId: leg,
            callAuthorityToken: "unscoped",
            lineCapability: { token: "line", claims: {} } as never,
            recordingEligible: true,
          }),
        },
        () => ({ send() {}, close() {}, addEventListener() {} }),
        () => ({ send() {}, close() {}, addEventListener() {} }),
        (sid, carrierLeg, token, current) =>
          attachAuthorizedPbxRecording(
            verifier,
            journal,
            sid,
            carrierLeg,
            token,
            current,
          ),
      );
      const armed: string[] = [];
      const setupFailures: { direction: string; reason: string }[] = [];
      gateway.controller.on(
        "call.recording_setup_failed",
        (event: { direction: string; reason: string }) =>
          setupFailures.push({
            direction: event.direction,
            reason: event.reason,
          }),
      );
      gateway.controller.on(
        "call.recording_armed",
        (event: { direction: string }) => armed.push(event.direction),
      );
      try {
        await gateway.controller.handleEvent({
          type: "StasisStart",
          application: "drts-voice",
          args: ["1001", "0900000000"],
          channel: { id: channelId, name: `PJSIP/carrier-trunk-${channelId}` },
        });
        await vi.waitFor(() =>
          expect(gateway.controller.recordingNoticeContext).toBeDefined(),
        );
        await gateway.controller.handleEvent({
          type: "StasisStart",
          application: "drts-voice",
          args: [id],
          channel: { id: "external", name: "WebSocket/conn-1/1" },
        });
        expect(
          gateway.controller.handleExternalMediaTextFrame(
            "conn-1",
            "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
          ),
        ).toMatchObject({ kind: "media_start", sessionId: id });
        // Before the API grant, even the ordinary admission cannot start recording.
        expect(commands).toEqual([]);
        if (outcome === "caller-hangup") {
          await gateway.controller.handleEvent({
            type: "StasisEnd",
            application: "drts-voice",
            channel: {
              id: channelId,
              name: `PJSIP/carrier-trunk-${channelId}`,
            },
          });
        }
        const client = new VoiceApiClient(
          {
            baseUrl: "https://api.invalid",
            fetchImpl: async () =>
              Response.json({
                data: {
                  gap: false,
                  applied: true,
                  appliedThroughSequence: 2,
                  session: { voiceSessionId: id },
                  recordingAuthorityToken: "scoped-grant",
                },
              }),
            onPbxRecordingAuthority: (sid, token) =>
              gateway.controller.activateAuthorizedRecording(
                sid,
                token,
                () => true,
              ),
          },
          { getToken: async () => "workload" },
        );
        await client.recordPbxRecordingEvidence(id, "line", {
          sourceEventId: "speech-consent:caller",
          occurredAt: "2026-12-20T00:00:02Z",
          sequence: 2,
          mediaEpoch: 0,
          eventType: "recording_consent_received",
        });
        if (outcome === "ack") {
          expect(commands).toEqual([
            `snoop:snoop-in-${id}`,
            `record:rec-in-${id}`,
            `snoop:snoop-out-${id}`,
            `record:rec-out-${id}`,
          ]);
          expect(armed).toEqual(["in", "out"]);
          expect(setupFailures).toEqual([]);
          expect(hangups).toEqual([]);
          // Replayed authority cannot create a second pair of ARI recordings.
          await gateway.controller.activateAuthorizedRecording(
            id,
            "scoped-grant",
            () => true,
          );
          expect(commands).toHaveLength(4);
          expect(armed).toEqual(["in", "out"]);
          expect(journal.recordAdmission).toHaveBeenCalledTimes(2);
          expect(journal.recordAdmission.mock.calls[0]?.[1]).toEqual({
            ...scope,
            legId: leg,
          });
        } else if (outcome === "provider-failure") {
          expect(commands.filter((c) => c.startsWith("record:"))).toHaveLength(
            2,
          );
          expect(armed).toEqual([]);
          expect(setupFailures).toEqual([
            { direction: "in", reason: "ari_start_failed" },
            { direction: "out", reason: "ari_start_failed" },
          ]);
          expect(hangups).toEqual([`snoop-in-${id}`, `snoop-out-${id}`]);
          expect(journal.attach).toHaveBeenCalledTimes(1);
        } else {
          expect(commands).toEqual([]);
          expect(armed).toEqual([]);
          expect(setupFailures).toEqual([]);
          expect(journal.recordAdmission).not.toHaveBeenCalled();
        }
      } finally {
        gateway.stop();
      }
    },
  );

  it.each(["wrong session", "wrong carrier leg", "verifier unavailable"])(
    "rejects %s before attachment or ARI start",
    async (reason) => {
      const journal = {
        recordAdmission: vi.fn(async () => {}),
        attach: vi.fn(() => ({ close() {} })),
      };
      const verifier = new PbxCallAuthorityVerifier(async () => {
        if (reason === "verifier unavailable")
          throw new Error("provider unavailable");
        return {
          sessionId: reason === "wrong session" ? randomUUID() : sessionId,
          principalId: "worker",
          epoch: 1,
          scope: {
            ...scope,
            legId: reason === "wrong carrier leg" ? randomUUID() : legId,
          },
        };
      });
      if (reason === "verifier unavailable") {
        await expect(
          attachAuthorizedPbxRecording(
            verifier,
            journal,
            sessionId,
            legId,
            "grant",
            () => true,
          ),
        ).rejects.toMatchObject({ code: "VOICE_PBX_CALL_AUTHORITY_DENIED" });
      } else {
        expect(
          await attachAuthorizedPbxRecording(
            verifier,
            journal,
            sessionId,
            legId,
            "grant",
            () => true,
          ),
        ).toBeUndefined();
      }
      expect(journal.recordAdmission).not.toHaveBeenCalled();
      expect(journal.attach).not.toHaveBeenCalled();
    },
  );
});
