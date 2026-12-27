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
import {
  scopeOwnerOf,
  VoiceBookingRepository,
  type VoiceQueryExecutor,
  type VoiceScopeOwner,
} from "./voice-booking.repository";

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
  /** Set only from the order read by the change handler, never from tool arguments. */
  committedStops?: { pickup: boolean; dropoff: boolean; hadArea: boolean };
  expectedScope?: { resourceScopeId: string; scopeVersion: number };
}

export interface QualifiedVoiceBooking {
  bookingRequirements: BookingRequirements;
  bookingQualification: BookingQualification;
  /** Whom the scope belonged to at qualification. The scope can be given to
   * others without a new `scopeVersion`, so the draft has to keep this. */
  scopeOwner: VoiceScopeOwner;
}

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
  ): Promise<QualifiedVoiceBooking> {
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
    executor?: VoiceQueryExecutor,
  ): Promise<QualifiedVoiceBooking> {
    return this.evaluateResolved(voiceSessionId, command, executor);
  }

  /** Preview has no commit authority. Discard its result and evaluate again
   * against the locked session when the caller confirms. */
  async previewChange(
    voiceSessionId: string,
    command: QualifyResolvedVoiceBookingCommand,
  ): Promise<void> {
    await this.evaluateResolved(voiceSessionId, command);
  }

  private async evaluateResolved(
    voiceSessionId: string,
    command: QualifyResolvedVoiceBookingCommand,
    executor?: VoiceQueryExecutor,
  ): Promise<QualifiedVoiceBooking> {
    const session = await this.repository.findSessionById(
      voiceSessionId,
      executor,
    );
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
    // Confirmation already owns the session lock. Keep its scope stable until
    // the order and receipt commit on the same transaction.
    if (executor)
      await executor.query(
        "SELECT scope_id FROM voice.resource_scope WHERE scope_id = $1 FOR SHARE",
        [session.resourceScopeId],
      );
    const scope = await this.repository.findResourceScopeById(
      session.resourceScopeId,
      executor,
    );
    if (
      command.expectedScope &&
      (command.expectedScope.resourceScopeId !== session.resourceScopeId ||
        command.expectedScope.scopeVersion !== scope?.version)
    )
      throw new ApiRequestError(
        409,
        "VOICE_QUALIFICATION_STALE",
        "Resource scope changed after preparation.",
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

    const serviceProductCode: "taxi_realtime" | "taxi_reservation" = isScheduled
      ? "taxi_reservation"
      : "taxi_realtime";
    const normalizedPreference = command.productPreference?.trim();
    if (
      normalizedPreference &&
      normalizedPreference !== mapping.data.runtimeProfileCode &&
      normalizedPreference !== serviceProductCode
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_PRODUCT_HANDOFF_REQUIRED",
        `The requested product preference "${normalizedPreference}" is not served by this runtime profile.`,
      );
    }
    await this.products.prepareRuntimeProfileServiceProduct(
      mapping.data.runtimeProfileCode,
      serviceProductCode,
    );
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
      mapping.data.runtimeProfileCode,
      serviceProductCode,
    );
    const bookingRequirements = validateBookingRequirements({
      ...command.requirements,
      policyVersion: `voice-v1:${scope.version}:${policy.updatedAt}:${product.updatedAt}`,
      validationReference: randomUUID(),
    });
    if (
      [command.pickup, command.dropoff].some(
        (location) =>
          !location ||
          !Number.isFinite(Date.parse(location.validUntil)) ||
          !Number.isFinite(location.address?.lat) ||
          !Number.isFinite(location.address?.lng),
      )
    )
      throw new ApiRequestError(
        409,
        "LOCATION_AMBIGUOUS",
        "Resolved location evidence is incomplete.",
      );
    // Only an unchanged stop from the committed order can be re-resolved.
    // A stale caller selection must still fail the final freshness check.
    const stop = (field: "pickup" | "dropoff") => {
      const location = command[field];
      return command.committedStops?.[field] &&
        Date.parse(location.validUntil) <= Date.now()
        ? this.locations.revalidateCommitted(location)
        : location;
    };
    const [pickup, dropoff] = await Promise.all([
      stop("pickup"),
      stop("dropoff"),
    ]);
    const requestedAt = new Date(requestedMs).toISOString();
    const serviceArea = this.areas.evaluate({
      serviceProductType: serviceProductCode,
      pickup: pickup.address,
      dropoff: dropoff.address,
      requestedAt,
    });
    assertAutonomousServiceArea(serviceArea);
    // The generic area evaluator permits unconfigured products. If the
    // original trip had coverage, retiring its last area cannot silently
    // remove that restriction from a change.
    if (command.committedStops?.hadArea && !serviceArea.serviceAreaCodes.length)
      throw new ApiRequestError(
        409,
        "VOICE_SERVICE_AREA_REVIEW_REQUIRED",
        "The original route no longer has service area coverage.",
      );
    const validUntil = new Date(
      Math.min(
        Date.parse(pickup.validUntil),
        Date.parse(dropoff.validUntil),
        now + 120_000,
      ),
    ).toISOString();
    const currentSession = await this.repository.findSessionById(
      voiceSessionId,
      executor,
    );
    const currentScope = await this.repository.findResourceScopeById(
      scope.scopeId,
      executor,
    );
    if (
      !currentSession ||
      currentSession.sessionVersion !== session.sessionVersion ||
      currentSession.inputEpoch !== session.inputEpoch ||
      currentSession.controlOwner !== "ai" ||
      currentSession.dialogState === "closed" ||
      currentSession.resourceScopeId !== session.resourceScopeId ||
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
      runtimeProfileCode: mapping.data.runtimeProfileCode,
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
    return {
      bookingRequirements,
      bookingQualification,
      scopeOwner: scopeOwnerOf(scope),
    };
  }
}
