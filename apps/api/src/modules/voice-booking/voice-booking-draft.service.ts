import { assertAutonomousServiceArea } from "../service-area/autonomous-service-area";
import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import {
  voiceAbsoluteTimeSchema,
  voiceOrdinaryRuntimeMappingSchema,
} from "@drts/contracts";
import type {
  BookingQualification,
  BookingRequirements,
  VoiceResolvedLocation,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import {
  VoiceLocationService,
  type VoiceLocationSelection,
} from "../geo/voice-location.service";
import { ServiceAreaService } from "../service-area/service-area.service";
import { ServiceProductService } from "../service-product/service-product.service";
import { validateBookingRequirements } from "../vehicle-eligibility/booking-requirements";
import { VoiceBookingRepository } from "./voice-booking.repository";

export interface QualifyVoiceBookingCommand {
  pickup: VoiceLocationSelection;
  dropoff: VoiceLocationSelection;
  timingMode: "on_demand" | "scheduled";
  requestedAt: string;
  timeZone: "Asia/Taipei";
  requirements: Omit<
    BookingRequirements,
    "policyVersion" | "validationReference"
  >;
  /** Caller-stated product/vehicle preference (voice `product_preference`
   * arg). This runtime only ever serves the `ordinary_taxi` profile's
   * `taxi_realtime`/`taxi_reservation` products (SD §4.3 routes everything
   * else to its dedicated operator) -- an explicit preference for anything
   * else must not be silently coerced into ordinary_taxi. */
  productPreference?: string | null;
}

/** Already-resolved pickup/dropoff plus the rest of `qualify()`'s command,
 * for callers (the `create_booking`/`change_booking` confirmation effects)
 * that hold a location evidence snapshot from their own resolution path
 * instead of a `VoiceLocationSelection` for `VoiceLocationService.resolve()`
 * to re-resolve. */
export interface QualifyResolvedVoiceBookingCommand {
  pickup: VoiceResolvedLocation;
  dropoff: VoiceResolvedLocation;
  timingMode: "on_demand" | "scheduled";
  requestedAt: string;
  timeZone: "Asia/Taipei";
  requirements: Omit<
    BookingRequirements,
    "policyVersion" | "validationReference"
  >;
  productPreference?: string | null;
}

const ORDINARY_PRODUCT_PREFERENCE_ALIASES = new Set([
  "ordinary_taxi",
  "taxi_realtime",
  "taxi_reservation",
]);

/** Domain preparation only. The receipt/confirmation writer consumes this
 * snapshot and must re-run qualification at its commit boundary. No legacy
 * agentId is invented and this service cannot create an order. */
@Injectable()
export class VoiceBookingDraftService {
  constructor(
    private readonly repository: VoiceBookingRepository,
    private readonly locations: VoiceLocationService,
    private readonly areas: ServiceAreaService,
    private readonly products: ServiceProductService,
  ) {}

  async qualify(
    voiceSessionId: string,
    command: QualifyVoiceBookingCommand,
  ): Promise<{
    bookingRequirements: BookingRequirements;
    bookingQualification: BookingQualification;
  }> {
    const pickup = await this.locations.resolve(command.pickup);
    const dropoff = await this.locations.resolve(command.dropoff);
    return this.qualifyResolved(voiceSessionId, {
      pickup,
      dropoff,
      timingMode: command.timingMode,
      requestedAt: command.requestedAt,
      timeZone: command.timeZone,
      requirements: command.requirements,
      ...(command.productPreference != null
        ? { productPreference: command.productPreference }
        : {}),
    });
  }

  /** The formal qualification core shared by `qualify()` (which resolves
   * `pickup`/`dropoff` live through `VoiceLocationService` first) and
   * confirmation-effect callers that already hold a sealed/verified
   * location snapshot from their own resolution path (e.g. the active
   * `resolve_location` tool's `voice.location_task` evidence) and must not
   * re-resolve it through a different selection mechanism. Every check
   * here -- scope version, runtime mapping, product listing/timing,
   * policyVersion, product preference, and session/scope freshness -- runs
   * for both entry points; neither may hardcode scopeVersion/runtimeProfileCode
   * or skip a check the other performs. */
  async qualifyResolved(
    voiceSessionId: string,
    command: QualifyResolvedVoiceBookingCommand,
  ): Promise<{
    bookingRequirements: BookingRequirements;
    bookingQualification: BookingQualification;
  }> {
    const session = await this.repository.findSessionById(voiceSessionId);
    if (
      !session ||
      session.controlOwner !== "ai" ||
      session.dialogState === "closed"
    )
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        "An active AI session is required.",
      );
    const scope = await this.repository.findResourceScopeById(
      session.resourceScopeId,
    );
    const mapping = voiceOrdinaryRuntimeMappingSchema.safeParse(
      scope?.runtimeMapping,
    );
    // SD §4.3: multi_taxi_direct has its own authorization/acquisition/queue
    // semantics. v0.2 routes it to the operator, never the ordinary command.
    if (
      !scope ||
      scope.status !== "active" ||
      !mapping.success ||
      scope.runtimeMapping.operatingAuthorizationId != null
    )
      throw new ApiRequestError(
        409,
        "VOICE_PRODUCT_HANDOFF_REQUIRED",
        "This runtime requires its dedicated operator.",
      );
    const parsedTime = voiceAbsoluteTimeSchema.safeParse(command.requestedAt);
    const requestedMs = parsedTime.success ? Date.parse(parsedTime.data) : NaN;
    const now = Date.now();
    if (!Number.isFinite(requestedMs) || command.timeZone !== "Asia/Taipei") {
      throw new ApiRequestError(
        409,
        "VOICE_ABSOLUTE_TIME_REQUIRED",
        "Confirm an absolute pickup time in Asia/Taipei.",
      );
    }

    const isScheduled = command.timingMode === "scheduled";
    if (!isScheduled && Math.abs(requestedMs - now) > 120_000) {
      throw new ApiRequestError(
        409,
        "VOICE_ABSOLUTE_TIME_REQUIRED",
        "Confirm an absolute immediate pickup time in the operating timezone.",
      );
    }
    if (
      isScheduled &&
      (requestedMs <= now + 5 * 60_000 ||
        requestedMs > now + 30 * 24 * 60 * 60_000)
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_RESERVATION_WINDOW_INVALID",
        "Scheduled pickup time must be between 5 minutes and 30 days in the future.",
      );
    }

    const serviceProductCode: "taxi_realtime" | "taxi_reservation" =
      isScheduled ? "taxi_reservation" : "taxi_realtime";
    const normalizedPreference = command.productPreference?.trim();
    if (
      normalizedPreference &&
      !ORDINARY_PRODUCT_PREFERENCE_ALIASES.has(normalizedPreference) &&
      normalizedPreference !== serviceProductCode
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_PRODUCT_HANDOFF_REQUIRED",
        `The requested product preference "${normalizedPreference}" is not served by this runtime profile.`,
      );
    }
    const expectedTiming = isScheduled ? "reservation" : "realtime";
    const product =
      this.products.getRuntimeServiceProductByType(serviceProductCode);
    if (!product?.active || product.timing !== expectedTiming)
      throw new ApiRequestError(
        409,
        "VOICE_PRODUCT_HANDOFF_REQUIRED",
        `The ${serviceProductCode} product is not active.`,
      );
    const policy = this.products.assertRuntimeProfileServiceProductActive(
      "ordinary_taxi",
      serviceProductCode,
    );
    const bookingRequirements = validateBookingRequirements({
      ...command.requirements,
      policyVersion: `voice-v1:${scope.version}:${policy.updatedAt}:${product.updatedAt}`,
      validationReference: randomUUID(),
    });
    const { pickup, dropoff } = command;
    const requestedAt = new Date(requestedMs).toISOString();
    const serviceArea = this.areas.evaluate({
      serviceProductType: serviceProductCode,
      pickup: pickup.address,
      dropoff: dropoff.address,
      requestedAt,
    });
    assertAutonomousServiceArea(serviceArea);
    const validUntil = new Date(
      Math.min(
        Date.parse(pickup.validUntil),
        Date.parse(dropoff.validUntil),
        now + 120_000,
      ),
    ).toISOString();
    const currentSession =
      await this.repository.findSessionById(voiceSessionId);
    const currentScope = await this.repository.findResourceScopeById(
      scope.scopeId,
    );
    if (
      !currentSession ||
      currentSession.sessionVersion !== session.sessionVersion ||
      currentSession.inputEpoch !== session.inputEpoch ||
      currentSession.controlOwner !== "ai" ||
      !currentScope ||
      currentScope.status !== "active" ||
      currentScope.version !== scope.version ||
      Date.parse(validUntil) <= Date.now()
    )
      throw new ApiRequestError(
        409,
        "VOICE_QUALIFICATION_STALE",
        "Session or qualification changed during preparation.",
      );
    const bookingQualification: BookingQualification = {
      resourceScopeId: scope.scopeId,
      scopeVersion: scope.version,
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode,
      timingMode: command.timingMode as "on_demand" | "scheduled",
      requestedAt,
      timeZone: "Asia/Taipei",
      pickup,
      dropoff,
      serviceArea,
      validUntil,
      validatedAt: new Date().toISOString(),
    };
    return { bookingRequirements, bookingQualification };
  }
}
