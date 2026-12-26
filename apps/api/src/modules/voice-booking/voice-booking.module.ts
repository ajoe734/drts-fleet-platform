import {
  createVoiceMediaRecordingAdapter,
  createVoiceMediaEvidenceReader,
  VOICE_RECORDING_FINALIZE_AUTHORITY,
  type VoiceRecordingFinalizeAuthority,
} from "./voice-media-recording.adapter";
import {
  VOICE_MEDIA_RECORDING_ADAPTER,
  VOICE_EVIDENCE_ACCESS,
  VOICE_EVIDENCE_READER,
  VOICE_COMMAND_CHECKPOINT_ACCESS,
  createVoiceEvidenceAccess,
} from "./voice-evidence.service";
import { ApiRequestError } from "../../common/api-envelope";
import { assertVoiceCapabilityScope } from "../../common/auth/voice-capability.service";
import {
  VoiceConfirmationService,
  VOICE_CONFIRMATION_ACCESS,
} from "./voice-confirmation.service";
import { GeoModule } from "../geo/geo.module";
import { ServiceAreaModule } from "../service-area/service-area.module";
import { ServiceProductModule } from "../service-product/service-product.module";
import { VoiceBookingDraftService } from "./voice-booking-draft.service";
import { Module, forwardRef } from "@nestjs/common";

import { DatabaseModule } from "../../common/db";
import { IdempotencyModule } from "../../common/idempotency";
import { VoiceBookingAuthorizationService } from "./voice-booking-authorization.service";
import { VoiceBookingRepository } from "./voice-booking.repository";
import { VoiceLineScopeService } from "./voice-line-scope.service";
import { VoicePbxAdmissionService } from "./voice-pbx-admission.service";
import { VoiceCheckpointRepository } from "./voice-checkpoint.repository";
import { VoiceEvidenceService } from "./voice-evidence.service";
import { VoiceDispatchProjectionService } from "./voice-dispatch-projection.service";
import {
  VoiceBookingCommandService,
  VOICE_COMMAND_ACCESS,
} from "./voice-booking-command.service";
import {
  createVoiceBookingCommandAccess,
  VoiceCommandCheckpointAuthority,
} from "./voice-booking-command-access";
import { VoiceCommandRunnerService } from "./voice-command-runner.service";
import {
  VOICE_BOOKING_RESULT_DELIVERY,
  createVoiceBookingResultDelivery,
} from "./voice-booking-result-delivery";
import { OwnedMobilityRepository } from "../owned-mobility/owned-mobility.repository";
import { OwnedMobilityModule } from "../owned-mobility/owned-mobility.module";
import {
  MASKED_CALL_PORT,
  UnavailableMaskedCallPort,
} from "../multi-taxi/masked-call.port";
import { AuditNotificationModule } from "../audit-notification/audit-notification.module";
import { VoicePassengerKnowledgeModule } from "../voice-passenger-knowledge/voice-passenger-knowledge.module";
import { VehicleEligibilityRepository } from "../vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityModule } from "../vehicle-eligibility/vehicle-eligibility.module";

import { VoiceHandoffService } from "./voice-handoff.service";
import { VoiceSessionService } from "./voice-session.service";
import { VoiceSessionRepository } from "./voice-session.repository";
import { CallcenterAssistModule } from "../callcenter-assist/callcenter-assist.module";
import { ComplaintModule } from "../complaint/complaint.module";
import { VoiceContactService } from "./voice-contact.service";
import { VoiceCallbackService } from "./voice-callback.service";
import { VoicePolicyService } from "./voice-policy.service";
import { VoiceRetentionService } from "./voice-retention.service";
import { VoiceUsageService } from "./voice-usage.service";
import { VoiceBookingMetricsService } from "../../observability/voice-booking-metrics.service";
import { VoiceBookingController } from "./voice-booking.controller";
import { VoiceCallbackController } from "./voice-callback.controller";
import { VoiceGovernanceController } from "./voice-governance.controller";
import {
  VoiceCapabilityService,
  VoiceCapabilityGuard,
} from "../../common/auth";

/**
 * UV-EXEC-003 built VoiceBookingRepository/VoiceBookingAuthorizationService/
 * VoiceLineScopeService as free-standing injectables with no module wiring
 * ("legacy controller wiring is out of scope"). UV-EXEC-005 is that wiring:
 * legacy callcenter/multi-taxi/owned-mobility writers need
 * VoiceBookingRepository to fence against an already-bound voice intent
 * (SD §7.4/§7.5).
 */
@Module({
  imports: [
    DatabaseModule,
    GeoModule,
    ServiceAreaModule,
    ServiceProductModule,
    IdempotencyModule,
    forwardRef(() => OwnedMobilityModule),
    AuditNotificationModule,
    CallcenterAssistModule,
    ComplaintModule,
    // UV-RAG-002: makes `PassengerKnowledgeRetrievalService` available for
    // `@Optional()` constructor injection into `VoiceBookingController`,
    // which builds `VoiceDomainToolPorts` by hand for the 19-tool gateway.
    VoicePassengerKnowledgeModule,
    VehicleEligibilityModule,
  ],
  controllers: [
    VoiceBookingController,
    VoiceCallbackController,
    VoiceGovernanceController,
  ],
  providers: [
    VoiceCapabilityService,
    VoiceCapabilityGuard,
    OwnedMobilityRepository,
    // Read the entire persisted matrix independently of dispatch's
    // vehicle-specific cache. This repository uses the same DatabaseModule.
    VehicleEligibilityRepository,
    VoiceBookingCommandService,
    VoiceCommandRunnerService,
    {
      provide: VOICE_COMMAND_CHECKPOINT_ACCESS,
      inject: [VoiceBookingRepository],
      useFactory: (repository: VoiceBookingRepository) =>
        new VoiceCommandCheckpointAuthority(repository),
    },
    {
      provide: VOICE_COMMAND_ACCESS,
      inject: [
        VoiceCapabilityService,
        VoiceCapabilityGuard,
        VoiceBookingRepository,
        VOICE_COMMAND_CHECKPOINT_ACCESS,
      ],
      useFactory: createVoiceBookingCommandAccess,
    },
    {
      provide: VOICE_BOOKING_RESULT_DELIVERY,
      inject: [VoiceSessionRepository, OwnedMobilityRepository],
      useFactory: (
        sessions: VoiceSessionRepository,
        orders: OwnedMobilityRepository,
      ) =>
        createVoiceBookingResultDelivery(process.env, {
          findCallerPhone: (voiceSessionId) =>
            sessions.findAssertedCallerPhone(voiceSessionId),
          findOrderById: (orderId) => orders.findOrderById(orderId),
        }),
    },
    VoiceBookingDraftService,
    VoiceConfirmationService,
    {
      provide: VOICE_CONFIRMATION_ACCESS,
      inject: [VoiceCapabilityGuard, VoiceBookingRepository],
      useFactory: (
        guard: VoiceCapabilityGuard,
        repository: VoiceBookingRepository,
      ) => ({
        authorize: async (credential: string, sessionId: string) => {
          const claims = await guard.authenticate({
            authorization: credential,
          });
          assertVoiceCapabilityScope(claims, "session_execute");
          const session = await repository.findSessionById(sessionId);
          if (
            !session ||
            claims.voiceSessionId !== sessionId ||
            session.resourceScopeId !== claims.resourceScopeId ||
            session.routeProfileVersion !== claims.routeProfileVersion ||
            session.leaseEpoch !== claims.leaseEpoch
          )
            throw new ApiRequestError(
              403,
              "VOICE_SESSION_NOT_OWNER",
              "Confirmation authority is stale.",
            );
          return {
            leaseEpoch: claims.leaseEpoch,
            resourceScopeId: claims.resourceScopeId,
            providerAccountId: session.providerAccountId,
          };
        },
      }),
    },
    VoiceCheckpointRepository,
    VoiceEvidenceService,
    /**
     * UV-REC-002: resolves the deployment/line-independent evidence-chain
     * caller (`VoiceEvidenceService.checkpoint`/`requireCheckpoint`'s own
     * `verify()` boundary) -- the same `session_execute` capability pattern
     * `VOICE_CONFIRMATION_ACCESS` above already uses, never a caller-
     * declared binding. Resolves the real recording scope from this
     * session's own durable `voice.recording_continuation_event` journal
     * (`readRecordingContinuation`, never guessed/derived from the request)
     * and the real confirmation-evidence identity (`snapshotHash`/
     * `readbackPlaybackId`/`mediaEpoch`) from this session's own active
     * `create_owned_order` intent/confirmation row -- the same
     * `VoiceBookingRepository.findActiveCreateIntent`/`findActiveConfirmation`
     * pair `VoiceConfirmationService` itself already reads, reused here
     * rather than duplicated. Resolving `null` (never throwing) for any
     * unauthenticated/mismatched/missing-evidence case leaves
     * `VoiceEvidenceService.verify`'s own existing fail-closed behavior
     * unchanged.
     */
    {
      provide: VOICE_EVIDENCE_ACCESS,
      inject: [VoiceCapabilityGuard, VoiceBookingRepository],
      useFactory: createVoiceEvidenceAccess,
    },
    {
      provide: VOICE_EVIDENCE_READER,
      useFactory: () => createVoiceMediaEvidenceReader(),
    },
    /**
     * UV-REC-002: the production `VOICE_RECORDING_FINALIZE_AUTHORITY` --
     * `VoicePbxAdmissionService.issueFinalizeAuthority` mints the real,
     * narrower `finalize`-operation call-authority token (distinct from
     * the `admit`-operation token a normal PBX admission holds, which
     * `MediaWorkerServer`'s own `/recording/finalize` route already rejects
     * via `VOICE_PBX_CALL_AUTHORITY_OPERATION_MISMATCH`). Without this
     * provider, `createVoiceMediaRecordingAdapter` above always received
     * `authority: undefined` and therefore always returned `undefined`
     * itself -- `VOICE_MEDIA_RECORDING_ADAPTER` was never actually
     * constructed in any real deployment.
     */
    {
      provide: VOICE_RECORDING_FINALIZE_AUTHORITY,
      inject: [VoicePbxAdmissionService],
      useFactory: (
        admissionService: VoicePbxAdmissionService,
      ): VoiceRecordingFinalizeAuthority => ({
        resolve: (params) => {
          const { brandId, callId, recordingId, legId } = params.scope;
          if (
            !params.voiceSessionId ||
            !brandId.trim() ||
            !callId.trim() ||
            !recordingId.trim() ||
            !legId?.trim()
          ) {
            throw new ApiRequestError(
              400,
              "VOICE_PBX_RECORDING_SCOPE_INCOMPLETE",
              "A complete recording scope and voiceSessionId are required to issue finalize authority.",
            );
          }
          return admissionService.issueFinalizeAuthority(
            params.voiceSessionId,
            { brandId, callId, recordingId, legId },
          );
        },
      }),
    },
    {
      provide: VOICE_MEDIA_RECORDING_ADAPTER,
      inject: [
        VoiceBookingRepository,
        { token: VOICE_RECORDING_FINALIZE_AUTHORITY, optional: true },
      ],
      useFactory: (
        repository: VoiceBookingRepository,
        authority?: VoiceRecordingFinalizeAuthority,
      ) => createVoiceMediaRecordingAdapter(repository, authority),
    },
    VoiceBookingRepository,
    VoiceBookingAuthorizationService,
    VoiceLineScopeService,
    VoicePbxAdmissionService,
    VoiceDispatchProjectionService,
    VoiceSessionRepository,
    VoiceSessionService,
    VoiceHandoffService,
    VoiceContactService,
    VoiceCallbackService,
    VoicePolicyService,
    VoiceRetentionService,
    VoiceUsageService,
    VoiceBookingMetricsService,
    { provide: MASKED_CALL_PORT, useClass: UnavailableMaskedCallPort },
  ],
  exports: [
    VoiceBookingCommandService,
    VoiceCommandRunnerService,
    VoiceBookingDraftService,
    VoiceConfirmationService,
    VoiceEvidenceService,
    VoiceBookingRepository,
    VoiceBookingAuthorizationService,
    VoiceLineScopeService,
    VoiceDispatchProjectionService,
    VoiceSessionRepository,
    VoiceSessionService,
    CallcenterAssistModule,
    VoiceHandoffService,
    VoiceContactService,
    VoiceCallbackService,
    VoicePolicyService,
    VoiceRetentionService,
    VoiceUsageService,
    VoiceBookingMetricsService,
    { provide: MASKED_CALL_PORT, useClass: UnavailableMaskedCallPort },
  ],
})
export class VoiceBookingModule {}
