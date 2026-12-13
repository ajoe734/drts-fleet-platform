import { randomUUID } from "node:crypto";

import {
  voiceRecordingAdmissionSchema,
  voiceRecordingScopeSchema,
} from "@drts/contracts";

import type { PbxRecordingAttachment } from "../pbx/stasis-call-controller";
import type { RecordingContinuation } from "../recording/recording-continuation";
import type { VoiceCallAuthorityVerifier } from "./call-authority";

/** Redeem recording authority on the normal ARI session attachment before
 * creating either direction's snoop. The API's verified, scoped admit
 * claim must attest the call is eligible to record. Ordinary call admission
 * omits that scope. */
export async function attachAuthorizedPbxRecording(
  verifier: VoiceCallAuthorityVerifier,
  continuation: Pick<RecordingContinuation, "recordAdmission" | "attach">,
  sessionId: string,
  carrierLegId: string,
  token: string,
  isCurrent: () => boolean,
): Promise<PbxRecordingAttachment | undefined> {
  const claims = await verifier.verifySessionAuthority(token, "admit");
  if (
    !isCurrent() ||
    claims.sessionId !== sessionId ||
    !Number.isSafeInteger(claims.epoch) ||
    claims.epoch <= 0 ||
    claims.scope?.legId !== carrierLegId
  ) {
    return undefined;
  }
  const scope = voiceRecordingScopeSchema.parse(claims.scope);
  if (Object.values(scope).some((value) => !value.trim())) return undefined;
  const admission = voiceRecordingAdmissionSchema.parse({
    admissionId: randomUUID(),
    principalId: claims.principalId,
    epoch: claims.epoch,
  });
  // The journal rejects a different reservation at the same epoch. Only
  // this reservation can be consumed, including response-loss retries in
  // recordAdmission, so another attach cannot start a second recording.
  await continuation.recordAdmission(sessionId, scope, admission, "admission");
  if (!isCurrent()) return undefined;
  await continuation.recordAdmission(sessionId, scope, admission, "attachment");
  if (!isCurrent()) return undefined;
  const attachment = continuation.attach(sessionId, scope);
  return { scope: Object.freeze(scope), close: () => attachment.close() };
}
