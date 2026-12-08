import { isDeepStrictEqual } from "node:util";
import * as jwt from "jsonwebtoken";
import {
  voiceRecordingManifestRefSchema,
  voiceRecordingScopeSchema,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import {
  assertVoiceCapabilityScope,
  type VoiceCapabilityService,
} from "../../common/auth/voice-capability.service";
import type { VoiceCapabilityGuard } from "../../common/auth/voice-capability.guard";
import { SigningKeyRing } from "../../common/auth/signing-key-ring";
import type { VoiceBookingRepository } from "./voice-booking.repository";
import {
  voiceCommandPayloadHash,
  type VoiceBookingCommandProof,
  type VoiceCommandAccess,
} from "./voice-booking-command.service";
import type {
  EvidenceManifestRef,
  VoiceCommandCheckpointAccess,
} from "./voice-evidence.service";

const AUDIENCE = "voice-booking-checkpoint";
const ISSUER = "drts_voice_booking_command";
const TOKEN_PREFIX = "voice-command:";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function unauthorized() {
  return new ApiRequestError(
    403,
    "VOICE_SCOPE_FORBIDDEN",
    "Voice command authority is unavailable.",
  );
}

type SealedCommandRow = {
  intent_id: string;
  call_id: string;
  brand_id: string;
  payload_hash: string;
  confirmation_id: string;
  proof: VoiceBookingCommandProof;
};

export class VoiceCommandCheckpointAuthority implements VoiceCommandCheckpointAccess {
  constructor(
    private readonly repository: Pick<
      VoiceBookingRepository,
      "withTransaction" | "findRecordingCheckpointById"
    >,
    private readonly keys = () => new SigningKeyRing(),
  ) {}

  async issue(
    commandId: string,
    expected: VoiceBookingCommandProof,
  ): Promise<string> {
    const checkpointId = expected.checkpoint.checkpointId;
    const sealed = await this.read(commandId, checkpointId);
    if (!sealed || !isDeepStrictEqual(sealed.proof, expected))
      throw unauthorized();
    const key = this.keys().getActiveSigningKey();
    const token = jwt.sign({ commandId, checkpointId }, key.signKey, {
      algorithm: key.algorithm,
      keyid: key.kid,
      issuer: ISSUER,
      audience: AUDIENCE,
      expiresIn: 30,
    });
    return `Bearer ${TOKEN_PREFIX}${token}`;
  }

  async resolve(credential: string, ref: EvidenceManifestRef) {
    const token = /^Bearer\s+voice-command:(\S+)$/i.exec(
      credential.trim(),
    )?.[1];
    if (!token) return null;
    let decoded: string | jwt.JwtPayload;
    try {
      const header = jwt.decode(token, { complete: true })?.header;
      if (!header?.kid || !header.alg) return null;
      const key = this.keys().resolveVerifyKey(header.kid, header.alg);
      decoded = jwt.verify(token, key.verifyKey, {
        algorithms: [key.algorithm],
        audience: AUDIENCE,
        issuer: ISSUER,
      });
    } catch {
      return null;
    }
    if (
      typeof decoded === "string" ||
      typeof decoded.commandId !== "string" ||
      typeof decoded.checkpointId !== "string" ||
      typeof decoded.exp !== "number"
    )
      return null;
    const sealed = await this.read(decoded.commandId, decoded.checkpointId);
    if (!sealed || !isDeepStrictEqual(sealed.manifest, ref)) return null;
    return {
      checkpointId: decoded.checkpointId,
      voiceSessionId: sealed.proof.request.voiceSessionId,
      binding: sealed.binding,
      policyVersion: sealed.proof.checkpoint.policyVersion,
      confirmationReceipt: structuredClone(sealed.confirmationReceipt),
    };
  }

  private async read(commandId: string, checkpointId: string) {
    if (!UUID.test(commandId) || !UUID.test(checkpointId)) return null;
    return this.repository.withTransaction(async (tx) => {
      const result = await tx.query<SealedCommandRow>(
        `SELECT receipt.intent_id, receipt.call_id, receipt.brand_id, receipt.payload_hash,
                proof.confirmation_id, proof.proof
           FROM voice.command_receipt AS receipt
           JOIN voice.booking_command_proof AS proof USING (command_id)
          WHERE receipt.command_id = $1 AND receipt.status = 'pending'
            AND receipt.action = 'create_owned_order'`,
        [commandId],
      );
      const row = result.rows[0];
      const proof = row?.proof;
      const checkpoint = proof?.checkpoint;
      const request = proof?.request;
      if (
        !row ||
        !checkpoint ||
        !request ||
        checkpoint.checkpointId !== checkpointId ||
        !checkpoint.verifiedAt ||
        row.call_id !== proof.callId ||
        row.call_id !== checkpoint.callId ||
        row.brand_id !== proof.authority?.brandId ||
        row.intent_id !== request.intentId ||
        row.confirmation_id !== request.confirmationId ||
        row.payload_hash !== voiceCommandPayloadHash(request)
      )
        return null;
      const saved = await this.repository.findRecordingCheckpointById(
        checkpointId,
        tx,
      );
      if (!isDeepStrictEqual(saved, checkpoint)) return null;
      const coverage = checkpoint.coverage as Record<string, unknown> | null;
      const scope = voiceRecordingScopeSchema.safeParse(coverage?.scope);
      const manifest = voiceRecordingManifestRefSchema.safeParse(
        checkpoint.manifest,
      );
      const readbackPlaybackId = coverage?.readbackPlaybackId;
      const confirmationReceipt = coverage?.confirmationReceipt;
      if (
        !scope.success ||
        !manifest.success ||
        manifest.data.checksum !== checkpoint.manifestHash ||
        scope.data.brandId !== row.brand_id ||
        scope.data.callId !== row.call_id ||
        scope.data.recordingId !== checkpoint.recordingId ||
        coverage?.snapshotHash !== request.snapshotHash ||
        coverage?.mediaEpoch !== request.controlCutoff?.mediaEpoch ||
        typeof readbackPlaybackId !== "string" ||
        !readbackPlaybackId.trim() ||
        !confirmationReceipt ||
        typeof confirmationReceipt !== "object"
      )
        return null;
      const binding = {
        scope: scope.data,
        snapshotHash: request.snapshotHash,
        readbackPlaybackId,
        mediaEpoch: request.controlCutoff.mediaEpoch,
      };
      return { proof, binding, manifest: manifest.data, confirmationReceipt };
    });
  }
}

export function createVoiceBookingCommandAccess(
  capabilities: Pick<VoiceCapabilityService, "verify">,
  guard: Pick<VoiceCapabilityGuard, "authenticate">,
  repository: Pick<
    VoiceBookingRepository,
    "findSessionById" | "findResourceScopeById"
  >,
  checkpointAuthority: Pick<VoiceCommandCheckpointAuthority, "issue">,
): VoiceCommandAccess {
  const resolveScope = async (
    sessionId: string,
    claims: ReturnType<VoiceCapabilityService["verify"]>,
  ) => {
    const session = await repository.findSessionById(sessionId);
    if (
      !session ||
      session.voiceSessionId !== sessionId ||
      claims.voiceSessionId !== sessionId ||
      session.resourceScopeId !== claims.resourceScopeId ||
      session.routeProfileVersion !== claims.routeProfileVersion
    )
      throw unauthorized();
    const scope = await repository.findResourceScopeById(
      session.resourceScopeId,
    );
    if (scope?.status !== "active") throw unauthorized();
    return {
      brandId: scope.brandId,
      resourceScopeId: session.resourceScopeId,
      providerAccountId: session.providerAccountId,
    };
  };
  return {
    async authorizeRead(credential, sessionId) {
      const token = /^Bearer\s+(\S+)$/i.exec(credential.trim())?.[1];
      if (!token) throw unauthorized();
      const claims = capabilities.verify(token);
      if (!claims.scopes.includes("order_read_bound"))
        assertVoiceCapabilityScope(claims, "session_execute");
      return resolveScope(sessionId, claims);
    },
    async authorizeAccept(credential, sessionId) {
      const claims = await guard.authenticate({ authorization: credential });
      assertVoiceCapabilityScope(claims, "session_execute");
      return {
        ...(await resolveScope(sessionId, claims)),
        actorId: claims.servicePrincipalId,
        leaseEpoch: claims.leaseEpoch,
      };
    },
    credentialForCommand: (commandId, proof) =>
      checkpointAuthority.issue(commandId, proof),
  };
}
