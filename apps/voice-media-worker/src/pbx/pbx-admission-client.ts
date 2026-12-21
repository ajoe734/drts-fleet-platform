import type { PbxAdmissionPort, PbxCallAdmission } from "./stasis-call-controller";
import { createVoiceApiClient } from "../server/voice-api-client-factory";

/**
 * The real network wiring for `PbxAdmissionPort`: delegates to
 * `VoiceApiClient.admitPbxCall`, authenticated with this worker's own
 * Google-signed workload identity token (the same `createVoiceApiClient`
 * composition every other worker-to-API call in this app already uses).
 * `StasisCallController` never holds this directly -- only the narrow
 * `admitCall` port -- so its own tests stay on a synthetic double.
 */
export function createPbxAdmissionPortFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): PbxAdmissionPort | undefined {
  const apiClient = createVoiceApiClient(env);
  if (!apiClient) return undefined;

  return {
    async admitCall(admission): Promise<PbxCallAdmission> {
      const result = await apiClient.admitPbxCall(admission);
      if (!result.lineCapability) {
        // A 2xx admission response that is still missing the real
        // voice-tool-gateway line capability (e.g. an old apps/api build
        // mid-rollout) must never be treated as a successful admission --
        // `StasisCallController` only ever answers/bridges a call whose
        // admission resolved without throwing.
        throw new Error(
          "PBX call admission response is missing a line capability",
        );
      }
      return {
        sessionId: result.sessionId,
        ...(result.carrierLegId ? { carrierLegId: result.carrierLegId } : {}),
        callAuthorityToken: result.callAuthorityToken,
        lineCapability: result.lineCapability,
        recordingEligible: result.recordingEligible === true,
        ...(result.recordingNotice ? { recordingNotice: result.recordingNotice } : {}),
        availableVerificationMethods: result.availableVerificationMethods,
      };
    },
  };
}
