"use server";

import { createHash } from "node:crypto";
import { ApiClientError, createIdempotencyKey } from "@drts/api-client";
import { createEnterpriseDispatchSessionClient } from "@/lib/api-client";
import {
  buildEnterpriseBookingCommand,
  buildEnterpriseBookingPreviewCommand,
  formatEnterpriseBookingPolicyPreview,
  isEnterpriseDraftComplete,
  resolveCostCenterMode,
  validateReservationWindow,
  type EnterpriseBookingDraftForm,
} from "@/lib/enterprise-booking-draft";
import { getServerLocale } from "@/lib/server-locale";
import { embedDirectory } from "./directory";
import { getEmbedAccess, type EmbedDenial } from "./access.server";

type Failure = { kind: "denied"; reason: EmbedDenial } | { kind: "invalid" };
export type EmbedReviewData = {
  kind: "review";
  draft: EnterpriseBookingDraftForm;
  policy: ReturnType<typeof formatEnterpriseBookingPolicyPreview>;
  passengerLabel: string;
  blocked: boolean;
  version: string;
  idempotencyKey: string;
};
export type PostResult =
  | Failure
  | { kind: "retry" }
  | { kind: "created"; bookingId: string; orderId: string };

type BookingResult =
  | Failure
  | EmbedReviewData
  | { kind: "ready"; post: () => Promise<PostResult> };

function readDraft(
  fields: FormData,
  displayName: string | undefined,
): EnterpriseBookingDraftForm | null {
  const text = (key: string) => {
    const value = fields.get(key);
    return typeof value === "string" ? value.trim() : "";
  };
  const passengerMode = text("passengerMode");
  const vehicle = text("vehicle");
  const airportDirection = text("airportDirection") || "pickup";
  const reservationDate = text("reservationDate");
  const reservationTime = text("reservationTime");
  const luggageCount = text("luggageCount");
  const bookedBy = displayName || text("bookedBy");
  const costCenterCode = text("costCenterCode").toUpperCase();
  if (
    (passengerMode !== "self" && passengerMode !== "other") ||
    (vehicle !== "sedan" && vehicle !== "van" && vehicle !== "business") ||
    (airportDirection !== "pickup" && airportDirection !== "dropoff") ||
    !/^\d{4}-\d{2}-\d{2}$/.test(reservationDate) ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(reservationTime) ||
    (luggageCount && !/^\d{1,2}$/.test(luggageCount))
  )
    return null;
  const date = new Date(reservationDate);
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== reservationDate
  )
    return null;

  // Never parse an absent field through S1's demo-seeded query defaults.
  return {
    passengerMode,
    vehicle,
    bookedBy,
    reservationDate,
    reservationTime,
    passenger: passengerMode === "self" ? bookedBy : text("passenger"),
    passengerId: text("passengerId") || undefined,
    pickupAddressId: text("pickupAddressId") || undefined,
    dropoffAddressId: text("dropoffAddressId") || undefined,
    pickup: text("pickup"),
    dropoff: text("dropoff"),
    onsiteContactPhone: text("onsiteContactPhone"),
    costCenterCode,
    costCenterLabel: costCenterCode,
    notes: text("notes"),
    airportDirection,
    luggageCount,
    terminal: text("terminal"),
    flight: text("flight"),
    placard: text("placard"),
  };
}

async function processBooking(
  binding: string,
  fields: FormData,
  confirmation?: { version: string; idempotencyKey: string },
): Promise<BookingResult> {
  const access = await getEmbedAccess();
  if (access.kind !== "handoff-ok")
    return { kind: "denied", reason: access.kind };
  if (!access.canBook || access.binding !== binding)
    return { kind: "denied", reason: "unsupported-host" };
  const { session } = access;
  const draft =
    fields instanceof FormData && readDraft(fields, session.displayName);
  if (!draft) return { kind: "invalid" };
  const client = createEnterpriseDispatchSessionClient(session);
  const locale = await getServerLocale();
  try {
    const { passengers, addresses, centers } = embedDirectory(
      await client.getBookingDirectory(),
      session.tenantId,
    );
    const passenger = passengers.find((row) => row.id === draft.passengerId);
    if (
      (draft.passengerId &&
        (draft.passengerMode !== "other" ||
          passenger?.text !== draft.passenger)) ||
      (draft.pickupAddressId &&
        !addresses.some(
          (row) =>
            row.id === draft.pickupAddressId && row.text === draft.pickup,
        )) ||
      (draft.dropoffAddressId &&
        !addresses.some(
          (row) =>
            row.id === draft.dropoffAddressId && row.text === draft.dropoff,
        ))
    )
      return { kind: "invalid" };
    const passengerLabel = passenger?.label ?? draft.passenger;
    const center = centers.find((row) => row.code === draft.costCenterCode);
    if (draft.costCenterCode && !center) return { kind: "invalid" };
    if (center) draft.costCenterLabel = `${center.code} · ${center.name}`;
    if (
      !isEnterpriseDraftComplete(
        draft,
        new Date(),
        resolveCostCenterMode(centers.length),
      )
    )
      return { kind: "invalid" };
    const policy = await client.getBookingPolicyPreview({
      command: buildEnterpriseBookingPreviewCommand(draft),
      costCenterCode: center?.code ?? null,
    });
    const preview = formatEnterpriseBookingPolicyPreview(policy, locale);
    const blocked =
      policy.decision === "block" ||
      policy.impact?.combinedTriggered === "block";
    // A first submission always rechecks the directory and policy. A
    // change, including a different key, requires fresh confirmation.
    const idempotencyKey =
      confirmation?.idempotencyKey ?? createIdempotencyKey("enterprise-embed");
    const version = createHash("sha256")
      .update(
        JSON.stringify([
          binding,
          idempotencyKey,
          draft,
          passengerLabel,
          preview,
          blocked,
        ]),
      )
      .digest("hex");
    if (!confirmation || blocked || confirmation.version !== version) {
      return {
        kind: "review",
        draft,
        policy: preview,
        passengerLabel,
        blocked,
        version,
        idempotencyKey,
      };
    }
    if (
      !validateReservationWindow(draft.reservationDate, draft.reservationTime)
        .isValid
    )
      return { kind: "invalid" };
    const command = buildEnterpriseBookingCommand(draft);

    // Next binds the reviewed command, key and session binding into this
    // Server Action. No client-controlled retry flag or replacement payload.
    // The API resolves replays before it evaluates quota for a new booking.
    async function post(): Promise<PostResult> {
      "use server";
      const latest = await getEmbedAccess();
      if (latest.kind !== "handoff-ok")
        return { kind: "denied", reason: latest.kind };
      if (!latest.canBook || latest.binding !== binding)
        return { kind: "denied", reason: "unsupported-host" };
      try {
        const result = await createEnterpriseDispatchSessionClient(
          latest.session,
        ).createBooking(command, { idempotencyKey });
        if (
          !result.bookingId?.trim() ||
          !result.orderId?.trim() ||
          result.serviceBucket !== "business_dispatch" ||
          result.businessDispatchSubtype !== "enterprise_dispatch"
        )
          return { kind: "retry" };
        return {
          kind: "created",
          bookingId: result.bookingId,
          orderId: result.orderId,
        };
      } catch (error) {
        const status =
          error instanceof ApiClientError ? error.statusCode : undefined;
        if (status === 401 || status === 403)
          return {
            kind: "denied",
            reason: status === 401 ? "reauth-required" : "unsupported-host",
          };
        if (
          error instanceof ApiClientError &&
          !error.retryable &&
          status &&
          status >= 400 &&
          status < 500 &&
          status !== 408 &&
          status !== 429
        )
          return { kind: "invalid" };
        return { kind: "retry" };
      }
    }
    return { kind: "ready", post };
  } catch (error) {
    const status = (error as { statusCode?: number } | null)?.statusCode;
    return {
      kind: "denied",
      reason:
        status === 401
          ? "reauth-required"
          : status === 403
            ? "unsupported-host"
            : "degraded",
    };
  }
}

export async function reviewEmbedBooking(binding: string, fields: FormData) {
  return processBooking(binding, fields);
}

export async function prepareEmbedBooking(
  binding: string,
  fields: FormData,
  version: string,
  idempotencyKey: string,
) {
  if (
    typeof idempotencyKey !== "string" ||
    !/^enterprise-embed-[a-zA-Z0-9.-]{8,100}$/.test(idempotencyKey)
  )
    return { kind: "invalid" } as const;
  return processBooking(binding, fields, { version, idempotencyKey });
}
