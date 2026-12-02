import {
  createVoiceMediaRecordingAdapter,
  VOICE_RECORDING_FINALIZE_AUTHORITY,
  type VoiceRecordingFinalizeAuthority,
} from "./voice-media-recording.adapter";
import { VOICE_MEDIA_RECORDING_ADAPTER } from "./voice-evidence.service";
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
import { VoiceBookingCommandService } from "./voice-booking-command.service";
import { VoiceCommandRunnerService } from "./voice-command-runner.service";
import {
  VOICE_BOOKING_RESULT_DELIVERY,
  createVoiceBookingResultDelivery,
} from "./voice-booking-result-delivery";
import { OwnedMobilityRepository } from "../owned-mobility/owned-mobility.repository";
import { OwnedMobilityModule } from "../owned-mobility/owned-mobility.module";
import { AuditNotificationModule } from "../audit-notification/audit-notification.module";
import { VoicePassengerKnowledgeModule } from "../voice-passenger-knowledge/voice-passenger-knowledge.module";
import { PassengerKnowledgeRetrievalService } from "../voice-passenger-knowledge/passenger-knowledge-retrieval.service";

import { VoiceHandoffService } from "./voice-handoff.service";
import { VoiceSessionService } from "./voice-session.service";
import { VoiceSessionRepository } from "./voice-session.repository";
import { CallcenterAssistModule } from "../callcenter-assist/callcenter-assist.module";
import { VoiceOperationPolicyService } from "./voice-operation-policy.service";
import { VoiceContactService } from "./voice-contact.service";
import { VoiceCallbackService } from "./voice-callback.service";
import { VoicePolicyService } from "./voice-policy.service";
import { VoiceRetentionService } from "./voice-retention.service";
import { VoiceUsageService } from "./voice-usage.service";
import { VoiceBookingMetricsService } from "../../observability/voice-booking-metrics.service";
import { VoiceBookingController } from "./voice-booking.controller";
import { VoiceCallbackController } from "./voice-callback.controller";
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
    // UV-RAG-002: makes `PassengerKnowledgeRetrievalService` available for
    // DI in this module. `VoiceBookingController` still builds
    // `VoiceDomainToolPorts` by hand with its own `@Optional()` constructor
    // parameters (see that controller's `requestHandoff`); wiring this
    // service into that constructor call is a separate, smaller change
    // tracked for the next scope once this import is available to it.
    VoicePassengerKnowledgeModule,
  ],
  controllers: [VoiceBookingController, VoiceCallbackController],
  providers: [
    VoiceCapabilityService,
    VoiceCapabilityGuard,
    OwnedMobilityRepository,
    VoiceBookingCommandService,
    VoiceCommandRunnerService,
    {
      provide: VOICE_BOOKING_RESULT_DELIVERY,
      useFactory: createVoiceBookingResultDelivery,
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
    VoiceOperationPolicyService,
    VoiceContactService,
    VoiceCallbackService,
    VoicePolicyService,
    VoiceRetentionService,
    VoiceUsageService,
    VoiceBookingMetricsService,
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
    VoiceOperationPolicyService,
    VoiceContactService,
    VoiceCallbackService,
    VoicePolicyService,
    VoiceRetentionService,
    VoiceUsageService,
    VoiceBookingMetricsService,
    PassengerKnowledgeRetrievalService,
  ],
})
export class VoiceBookingModule {}
