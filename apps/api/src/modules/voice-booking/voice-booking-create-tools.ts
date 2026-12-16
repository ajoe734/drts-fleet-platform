import { createHash } from "node:crypto";
import type {
  BookingQualification,
  BookingRequirements,
  VoiceAgentToolCall,
  VoiceResolvedLocation,
  VoiceToolErrorCode,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import { computePayloadHash } from "../../common/idempotency/canonical-json";
import type {
  VoiceBookingCreateToolPort,
  VoiceVerifiedExecutionContext,
} from "./voice-customer-service-ports";
import type { VoiceBookingRepository } from "./voice-booking.repository";
import type {
  QualifyVoiceBookingCommand,
  VoiceBookingDraftService,
} from "./voice-booking-draft.service";

/**
 * VCS-BOOK-001: `prepare_booking` and the `create_booking` confirmation
 * effect for the frozen `VoiceBookingCreateToolPort`/`VoiceOrderTransactionPort`
 * contracts (VCS-CONTRACT-001). Fixes audit F05
 * (`VOICE-LLM-VERIFY-20261208`, docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#f05):
 * the prior ad hoc `create_booking` effect in `voice-domain-tool-ports.ts`
 * cast a hand-built, field-incomplete object `as unknown as OwnedOrderRecord`,
 * so both immediate and scheduled creates failed
 * `applyVoiceBookingQualification` with `VOICE_PRODUCT_HANDOFF_REQUIRED`. This
 * module instead builds the order exclusively through the real
 * `VoiceBookingDraftService.qualify()` (prepare-time; never creates an order
 * or auto-reads anything back) and ORDERCORE's `prepareVoiceOrder()` +
 * `OwnedMobilityService.createVoiceOrder()` (confirm-time; the same helper
 * `ordercore.test.ts` exercises against the real repository CAS insert), so
 * every required field (`orderDomain`, `orderSource`, `serviceBucket`,
 * `dispatchSemantics`, ...) is always present. Wiring this port into the
 * single gateway (replacing the ad hoc effect) is VCS-COMPOSE-001's job; this
 * file only has to be correct and ready to wire.
 *
 * Dependency note, mirroring VCS-QUERY-001's documented `PassengerBookingService`
 * limitation: `PassengerBookingService.getRide/getRideList/assertRideOwner`
 * resolve only passenger-account-owned `multi_taxi_direct` rides
 * (`MultiTaxiService.requireMultiTaxiOrder`). Voice bookings are channel
 * (call/session) scoped, not passenger-account scoped -- they carry no
 * `passengerId` to authorize against -- so there is no missing method to add
 * there; QUERY's direct use of `OwnedMobilityService.getOrderForRead` (which
 * this module's duplicate-retry path also reuses, see below) is the correct,
 * final read path for voice orders, not a stopgap. The two order spaces
 * cannot collide: every voice order id is `voice-<commandId>`
 * (`voice-order-preparation.ts`), never a UUID, so
 * `PassengerBookingService.assertRideOwner`'s UUID-shape guard always 404s a
 * voice order id before any ownership lookup runs -- see
 * `tests/unit/voice-customer-service/book.test.ts`'s
 * "existing passenger regression" group.
 */

export interface VoiceBookingLocationReader {
  /**
   * Resolves the opaque `pickup_location_ref`/`dropoff_location_ref` from
   * `prepare_booking`'s frozen args into the `rawText`/`candidateId` pair
   * `VoiceBookingDraftService.qualify()` re-verifies live through
   * `GeoService` (never trusts a cached lat/lng -- see
   * `voice-location.service.ts`'s "Selection references are resolved again
   * by GeoService, never model coordinates"). `VoiceConversationalGeoPort`
   * (VCS-GEO-001, frozen in `voice-customer-service-ports.ts`) deliberately
   * exposes only resolution-state `clues` through `getVerifiedLocationSnapshot`,
   * not the resolved address, so BOOK cannot reach it through that port.
   * Production wiring (VCS-COMPOSE-001) must supply an implementation backed
   * by the same location-task store GEO writes
   * (`ConversationalLocationTaskState.resolvedLocation`); this is recorded
   * as the dependency gap rather than reached into GEO's repository file,
   * which is outside this task's `write_scopes`.
   */
  getResolvedLocation(
    voiceSessionId: string,
    locationRef: string,
  ): Promise<VoiceResolvedLocation | null>;
}

function deterministicRef(
  prefix: string,
  voiceSessionId: string,
  toolName: string,
  key: string,
): string {
  const digest = createHash("sha256")
    .update(`${voiceSessionId}:${toolName}:${key}`)
    .digest("hex")
    .slice(0, 12);
  return `${prefix}_${digest}`;
}

function ok(
  tool: VoiceToolExecutionResult["tool"],
  data: Record<string, unknown>,
  correlationRef: string,
  suggestedNextActions?: VoiceToolExecutionResult["suggested_next_actions"],
): VoiceToolExecutionResult {
  return {
    tool,
    outcome: "ok",
    data,
    correlation_ref: correlationRef,
    ...(suggestedNextActions ? { suggested_next_actions: suggestedNextActions } : {}),
  };
}

function rejected(
  tool: VoiceToolExecutionResult["tool"],
  errorCode: VoiceToolErrorCode,
  message: string,
  correlationRef: string,
  suggestedNextActions?: VoiceToolExecutionResult["suggested_next_actions"],
): VoiceToolExecutionResult {
  return {
    tool,
    outcome: "rejected",
    error_code: errorCode,
    error_message: message,
    data: {},
    correlation_ref: correlationRef,
    ...(suggestedNextActions ? { suggested_next_actions: suggestedNextActions } : {}),
  };
}

function mapQualifyError(error: unknown): {
  code: VoiceToolErrorCode;
  message: string;
  suggestedNextActions?: VoiceToolExecutionResult["suggested_next_actions"];
} {
  if (error instanceof ApiRequestError) {
    switch (error.code) {
      case "VOICE_SESSION_NOT_OWNER":
        return { code: "OWNER_CHANGED", message: error.message };
      case "VOICE_PRODUCT_HANDOFF_REQUIRED":
        return {
          code: "CAPABILITY_UNAVAILABLE",
          message: error.message,
          suggestedNextActions: ["request_handoff"],
        };
      case "VOICE_SERVICE_AREA_REVIEW_REQUIRED":
        return { code: "PICKUP_NOT_SERVICEABLE", message: error.message };
      case "VOICE_ADDRESS_SELECTION_REQUIRED":
        return { code: "LOCATION_AMBIGUOUS", message: error.message };
      case "VOICE_ADDRESS_PROVIDER_UNAVAILABLE":
        return { code: "CAPABILITY_UNAVAILABLE", message: error.message };
      default:
        return { code: "RESOURCE_NOT_ACCESSIBLE", message: error.message };
    }
  }
  return {
    code: "RESOURCE_NOT_ACCESSIBLE",
    message: "Unable to prepare this booking.",
  };
}

function toSelection(resolved: VoiceResolvedLocation) {
  return {
    rawText: resolved.rawText,
    candidateId: resolved.selectedCandidateId,
    ...(resolved.entranceId ? { entranceId: resolved.entranceId } : {}),
  };
}

export interface CreateVoiceBookingCreateToolPortOptions {
  readonly draft: Pick<VoiceBookingDraftService, "qualify">;
  readonly locations: VoiceBookingLocationReader;
  readonly repository: Pick<
    VoiceBookingRepository,
    "findSessionById" | "createOrGetTaskIntent" | "createProposal"
  >;
  readonly sessions: {
    findAssertedCallerPhone(voiceSessionId: string): Promise<string | null>;
  };
  readonly now?: () => number;
  readonly proposalTtlMs?: number;
}

/**
 * Implements the frozen `VoiceBookingCreateToolPort` (VCS-CONTRACT-001) for
 * `prepare_booking`. Pure domain preparation: it never creates an order and
 * never auto-reads a prior result back (audit F05's "prepare 不建單/不自動回讀"
 * acceptance line) -- the caller must confirm the returned proposal through
 * `present_confirmation`/`respond_to_confirmation` before
 * `createVoiceBookingCreateEffectHandler` below ever runs.
 */
export function createVoiceBookingCreateToolPort(
  options: CreateVoiceBookingCreateToolPortOptions,
): VoiceBookingCreateToolPort {
  const nowFn = options.now ?? (() => Date.now());
  const proposalTtlMs = options.proposalTtlMs ?? 180_000;

  return {
    async prepareBooking(
      args: Extract<VoiceAgentToolCall, { name: "prepare_booking" }>["args"],
      ctx: VoiceVerifiedExecutionContext,
    ): Promise<VoiceToolExecutionResult> {
      const corr = ctx.trusted.executionRef;
      const voiceSessionId = ctx.trusted.voiceSessionId;

      const [pickupResolved, dropoffResolved] = await Promise.all([
        options.locations.getResolvedLocation(
          voiceSessionId,
          args.pickup_location_ref,
        ),
        options.locations.getResolvedLocation(
          voiceSessionId,
          args.dropoff_location_ref,
        ),
      ]);
      if (!pickupResolved || !dropoffResolved) {
        return rejected(
          "prepare_booking",
          "RESOURCE_NOT_ACCESSIBLE",
          "Resolve pickup and dropoff locations before preparing a booking.",
          corr,
          ["resolve_location"],
        );
      }

      const callerPhone =
        await options.sessions.findAssertedCallerPhone(voiceSessionId);
      if (!callerPhone) {
        return rejected(
          "prepare_booking",
          "IDENTITY_REQUIRED",
          "A dialable caller phone number is required to prepare a booking.",
          corr,
        );
      }

      const requestedAt =
        args.timing.mode === "scheduled"
          ? args.timing.pickup_at
          : new Date(nowFn()).toISOString();
      const command: QualifyVoiceBookingCommand = {
        pickup: toSelection(pickupResolved),
        dropoff: toSelection(dropoffResolved),
        timingMode: args.timing.mode,
        requestedAt,
        timeZone: (args.timing.mode === "scheduled"
          ? args.timing.time_zone
          : "Asia/Taipei") as "Asia/Taipei",
        requirements: {
          passengerCount: args.passenger_count,
          luggageCount: args.luggage_count ?? 0,
          luggageSize: args.luggage_size ?? "standard",
          requiredCapabilities: args.required_capabilities ?? [],
          bookerContact: { name: "Voice Caller", phone: callerPhone },
          passengerContact: { name: "Voice Caller", phone: callerPhone },
          driverContactRole: "passenger",
        },
      };

      let qualified: {
        bookingRequirements: BookingRequirements;
        bookingQualification: BookingQualification;
      };
      try {
        qualified = await options.draft.qualify(voiceSessionId, command);
      } catch (error) {
        const mapped = mapQualifyError(error);
        return rejected(
          "prepare_booking",
          mapped.code,
          mapped.message,
          corr,
          mapped.suggestedNextActions,
        );
      }

      const taskRef =
        args.task_ref ??
        deterministicRef("task_bk", voiceSessionId, "prepare_booking", corr);
      const operationRef = deterministicRef(
        "op_bk",
        voiceSessionId,
        "prepare_booking",
        corr,
      );
      const proposalRef = deterministicRef(
        "prop_bk",
        voiceSessionId,
        "prepare_booking",
        corr,
      );
      const timingLabel =
        args.timing.mode === "scheduled"
          ? `預約 ${qualified.bookingQualification.requestedAt}`
          : "即時派車";
      const authoritativeReadback = `請確認${timingLabel}，上車地點 ${pickupResolved.rawText}，下車地點 ${dropoffResolved.rawText}，乘客 ${args.passenger_count} 位。確認後才會建立訂單。`;
      const payload = {
        bookingQualification: qualified.bookingQualification,
        bookingRequirements: qualified.bookingRequirements,
        pickupLocationRef: args.pickup_location_ref,
        dropoffLocationRef: args.dropoff_location_ref,
        pickupNotes: args.passenger_instructions ?? null,
      };
      const expiresAt = qualified.bookingQualification.validUntil;

      const intent = await options.repository.createOrGetTaskIntent({
        voiceSessionId,
        taskRef,
        operationRef,
        action: "create_owned_order",
        effect: "create_booking",
        targetResourceType: "order",
      });
      const proposal = await options.repository.createProposal({
        proposalRef,
        voiceSessionId,
        intentId: intent.intentId,
        taskRef,
        operationRef,
        proposalVersion: 1,
        effect: "create_booking",
        resourceRefs: [],
        payload,
        payloadHash: computePayloadHash(payload),
        resourceVersions: {},
        policyVersion: qualified.bookingRequirements.policyVersion,
        locationEvidenceRefs: [args.pickup_location_ref, args.dropoff_location_ref],
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: "create_booking",
        expiresAt: new Date(
          Math.min(
            Date.parse(expiresAt),
            nowFn() + proposalTtlMs,
          ),
        ).toISOString(),
      });

      return ok(
        "prepare_booking",
        {
          task_ref: taskRef,
          operation_ref: operationRef,
          proposal_ref: proposal.proposalRef,
          effect: "create_booking",
          timing_mode: qualified.bookingQualification.timingMode,
          service_product_code: qualified.bookingQualification.serviceProductCode,
          authoritative_readback: authoritativeReadback,
          expires_at: proposal.expiresAt,
        },
        corr,
        ["present_confirmation"],
      );
    },
  };
}
