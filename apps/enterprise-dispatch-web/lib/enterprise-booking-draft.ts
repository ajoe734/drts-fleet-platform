import type {
  BookingRecord,
  CreateTenantBookingCommand,
  MoneyAmount,
  TenantApprovalEvaluationResult,
  TenantBookingQuotaImpactPreview,
  TenantCostCenterQuotaSummary,
  UpdateTenantBookingCommand,
} from "@drts/contracts";
import { t as translate, type Locale } from "./translations";
export type { Locale };

export function resolveCopyByLocale(
  activeLang: Locale,
  zhString: string,
  enString: string,
): string {
  if (activeLang === "zh") {
    return zhString;
  }
  return enString;
}

function getSeedEnterpriseDraft(activeLang: Locale) {
  const costCenterName = translate(
    "fixture.costCenter.prd07",
    undefined,
    activeLang,
  );
  return {
    bookedBy: "林宜君",
    passenger: translate("fixture.passenger.guestSato", undefined, activeLang),
    pickup: translate("fixture.place.songshanT1Full", undefined, activeLang),
    dropoff: translate("fixture.place.grandHyattFull", undefined, activeLang),
    costCenterCode: "CC-PRD-07",
    costCenter: `CC-PRD-07 · ${costCenterName}`,
    vehicle: "business",
    flight: "JL809",
    terminal: "T1",
    luggage: "3 件",
    onsiteContact: translate("fixture.contact.zhou", undefined, activeLang),
    notes: translate("fixture.bookingDraft.notes", undefined, activeLang),
  };
}

export type EnterprisePassengerMode = "self" | "other";
export type EnterpriseAirportDirection = "pickup" | "dropoff";
export type EnterpriseVehiclePreference = "sedan" | "business" | "van";

export type EnterpriseBookingDraftForm = {
  passengerMode: EnterprisePassengerMode;
  passenger: string;
  passengerId?: string | undefined;
  pickupAddressId?: string | undefined;
  dropoffAddressId?: string | undefined;
  bookedBy: string;
  pickup: string;
  dropoff: string;
  reservationDate: string;
  reservationTime: string;
  onsiteContactPhone: string;
  costCenterCode: string;
  costCenterLabel: string;
  vehicle: EnterpriseVehiclePreference;
  notes: string;
  airportDirection: EnterpriseAirportDirection;
  terminal: string;
  flight: string;
  luggageCount: string;
  placard?: string;
};

type SearchParamRecord = Record<string, string | string[] | undefined>;

export const MIN_LEAD_TIME_MINUTES = 15;

const QUERY_KEYS = {
  passengerMode: "pm",
  passenger: "passenger",
  passengerId: "passengerId",
  pickupAddressId: "pickupAddressId",
  dropoffAddressId: "dropoffAddressId",
  bookedBy: "bookedBy",
  pickup: "pickup",
  dropoff: "dropoff",
  reservationDate: "date",
  reservationTime: "time",
  onsiteContact: "contact",
  costCenterCode: "cc",
  costCenterLabel: "ccLabel",
  vehicle: "vehicle",
  notes: "notes",
  airportDirection: "dir",
  terminal: "terminal",
  flight: "flight",
  luggageCount: "luggage",
  placard: "placard",
} as const;

const DEFAULT_TIMEZONE_OFFSET = "+08:00";
const DEFAULT_TIMEZONE_OFFSET_MS = 8 * 60 * 60 * 1000;

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function hasQueryKey(
  params: SearchParamRecord,
  key: (typeof QUERY_KEYS)[keyof typeof QUERY_KEYS],
) {
  return Object.hasOwn(params, key);
}

function parseEditableText(
  params: SearchParamRecord,
  key: (typeof QUERY_KEYS)[keyof typeof QUERY_KEYS],
  fallback: string,
) {
  if (!hasQueryKey(params, key)) {
    return fallback;
  }

  return firstParam(params[key])?.trim() ?? "";
}

export function formatDefaultPlacard(passenger: string): string {
  const trimmed = passenger.trim();
  if (!trimmed) return "";
  if (
    trimmed.endsWith("様") ||
    trimmed.endsWith("先生") ||
    trimmed.endsWith("女士") ||
    trimmed.endsWith("小姐")
  ) {
    return trimmed;
  }
  return `${trimmed} 様`;
}

export type ReservationTimeValidationResult = {
  isValid: boolean;
  isPast: boolean;
  isTooSoon: boolean;
  earliestAllowedIso: string;
  earliestAllowedDate: string;
  earliestAllowedTime: string;
  earliestAllowedDisplay: string;
  errorMessage?: string;
};

export function validateReservationWindow(
  dateStr: string,
  timeStr: string,
  now = new Date(),
  locale: Locale = "zh",
): ReservationTimeValidationResult {
  // Round earliest allowed time UP to the next whole minute to match minute-precision inputs (e.g. now 06:12:30 -> earliest 06:28:00 Taipei 14:28)
  const earliestAllowedMs =
    Math.ceil((now.getTime() + MIN_LEAD_TIME_MINUTES * 60 * 1000) / 60000) *
    60000;
  const earliestTaipei = new Date(
    earliestAllowedMs + DEFAULT_TIMEZONE_OFFSET_MS,
  ).toISOString();
  const earliestAllowedDate = earliestTaipei.slice(0, 10);
  const earliestAllowedTime = earliestTaipei.slice(11, 16);
  const earliestAllowedDisplay = `${earliestAllowedDate} ${earliestAllowedTime}`;

  if (!dateStr || !dateStr.trim() || !timeStr || !timeStr.trim()) {
    return {
      isValid: false,
      isPast: false,
      isTooSoon: false,
      earliestAllowedIso: new Date(earliestAllowedMs).toISOString(),
      earliestAllowedDate,
      earliestAllowedTime,
      earliestAllowedDisplay,
      errorMessage: resolveCopyByLocale(
        locale,
        "請填寫用車日期與時間。",
        "Please provide reservation date and time.",
      ),
    };
  }

  const normalizedDate = dateStr.trim();
  const normalizedTime = timeStr.trim();
  const reservationStart = new Date(
    `${normalizedDate}T${normalizedTime}:00${DEFAULT_TIMEZONE_OFFSET}`,
  );

  if (Number.isNaN(reservationStart.getTime())) {
    return {
      isValid: false,
      isPast: false,
      isTooSoon: false,
      earliestAllowedIso: new Date(earliestAllowedMs).toISOString(),
      earliestAllowedDate,
      earliestAllowedTime,
      earliestAllowedDisplay,
      errorMessage: resolveCopyByLocale(
        locale,
        "用車日期或時間格式無效。",
        "Invalid reservation date or time format.",
      ),
    };
  }

  const reservationStartMs = reservationStart.getTime();
  const nowMs = now.getTime();

  if (reservationStartMs < nowMs) {
    return {
      isValid: false,
      isPast: true,
      isTooSoon: false,
      earliestAllowedIso: new Date(earliestAllowedMs).toISOString(),
      earliestAllowedDate,
      earliestAllowedTime,
      earliestAllowedDisplay,
      errorMessage: resolveCopyByLocale(
        locale,
        `預約時間不能為過去時間。最早可預約時間為 ${earliestAllowedDisplay}（需至少提前 ${MIN_LEAD_TIME_MINUTES} 分鐘）。`,
        `Reservation time cannot be in the past. Earliest bookable time is ${earliestAllowedDisplay} (at least ${MIN_LEAD_TIME_MINUTES} min advance notice required).`,
      ),
    };
  }

  if (reservationStartMs < earliestAllowedMs) {
    return {
      isValid: false,
      isPast: false,
      isTooSoon: true,
      earliestAllowedIso: new Date(earliestAllowedMs).toISOString(),
      earliestAllowedDate,
      earliestAllowedTime,
      earliestAllowedDisplay,
      errorMessage: resolveCopyByLocale(
        locale,
        `預約需至少提前 ${MIN_LEAD_TIME_MINUTES} 分鐘。最早可預約時間為 ${earliestAllowedDisplay}。`,
        `Reservation requires at least ${MIN_LEAD_TIME_MINUTES} minutes advance notice. Earliest bookable time is ${earliestAllowedDisplay}.`,
      ),
    };
  }

  return {
    isValid: true,
    isPast: false,
    isTooSoon: false,
    earliestAllowedIso: new Date(earliestAllowedMs).toISOString(),
    earliestAllowedDate,
    earliestAllowedTime,
    earliestAllowedDisplay,
  };
}

function getReservationStart(date: string, time: string, now = new Date()) {
  const normalizedDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "2026-06-13";
  const normalizedTime = /^\d{2}:\d{2}$/.test(time) ? time : "15:20";
  const parsed = new Date(
    `${normalizedDate}T${normalizedTime}:00${DEFAULT_TIMEZONE_OFFSET}`,
  );

  return Number.isNaN(parsed.getTime()) ? now : parsed;
}

function getReservationWallClockFields(reservationWindowStart: string) {
  const reservationStart = new Date(reservationWindowStart);

  if (Number.isNaN(reservationStart.getTime())) {
    return { date: "", time: "" };
  }

  // Booking commands interpret the form's date/time as +08:00 wall-clock
  // values. Shift the UTC instant before ISO formatting so an Edit → Update
  // cycle preserves the original instant rather than applying the offset twice.
  const localWallClock = new Date(
    reservationStart.getTime() + DEFAULT_TIMEZONE_OFFSET_MS,
  ).toISOString();

  return {
    date: localWallClock.slice(0, 10),
    time: localWallClock.slice(11, 16),
  };
}

export function formatReservationWindowLabel(
  draft: Pick<
    EnterpriseBookingDraftForm,
    "reservationDate" | "reservationTime"
  >,
) {
  const date = draft.reservationDate;
  const time = draft.reservationTime;

  if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}$/.test(time)) {
    return `${date.slice(5).replace("-", "/")} ${time}`;
  }

  return `${date} ${time}`.trim();
}

export type CreateEnterpriseBookingDraftOptions = {
  mode?: EnterprisePassengerMode | "delegate" | undefined;
  entry?: "self" | "other" | "airport" | "delegate" | string | undefined;
};

export function createEnterpriseBookingDraft(
  locale: Locale,
  optionsOrNow?: CreateEnterpriseBookingDraftOptions | Date,
  maybeNow = new Date(),
): EnterpriseBookingDraftForm {
  const isDate = optionsOrNow instanceof Date;
  const options = isDate ? undefined : optionsOrNow;
  const now = isDate ? optionsOrNow : maybeNow;

  const seed = getSeedEnterpriseDraft(locale);
  const vehicle = normalizeVehicle(seed.vehicle, "business");
  const defaultReservation = new Date(
    now.getTime() + 2 * 24 * 60 * 60 * 1000 + DEFAULT_TIMEZONE_OFFSET_MS,
  )
    .toISOString()
    .slice(0, 10);

  const entry = options?.entry?.toLowerCase();
  const mode = options?.mode?.toLowerCase();

  const isSelf = mode === "self" || entry === "self";
  const isAirport = entry === "airport" || mode === "airport";
  const passengerMode: EnterprisePassengerMode = isSelf ? "self" : "other";

  const passenger = isSelf ? seed.bookedBy : seed.passenger;
  const defaultPlacard = formatDefaultPlacard(passenger);

  const hasExplicitEntry = Boolean(options && options.entry !== undefined);

  return {
    passengerMode,
    passenger,
    bookedBy: seed.bookedBy,
    pickup: isAirport ? seed.pickup : isSelf ? seed.dropoff : seed.pickup,
    dropoff: isAirport ? seed.dropoff : isSelf ? seed.pickup : seed.dropoff,
    reservationDate: defaultReservation,
    reservationTime: "10:00",
    onsiteContactPhone: seed.onsiteContact,
    costCenterCode: seed.costCenterCode,
    costCenterLabel: seed.costCenter,
    vehicle,
    notes: seed.notes,
    airportDirection: "pickup",
    terminal: isAirport ? seed.terminal : "",
    flight: isAirport ? seed.flight : "",
    luggageCount: isAirport ? "3" : "",
    ...(hasExplicitEntry ? { placard: defaultPlacard } : {}),
  } satisfies EnterpriseBookingDraftForm;
}

export function parseEnterpriseBookingDraft(
  searchParams: SearchParamRecord | undefined,
  locale: Locale,
  now = new Date(),
): EnterpriseBookingDraftForm {
  const params = searchParams ?? {};
  const rawMode =
    firstParam(params[QUERY_KEYS.passengerMode]) ||
    firstParam(params["mode"]) ||
    firstParam(params["entry"]);
  const entry = firstParam(params["entry"])?.toLowerCase();

  const resolvedMode =
    rawMode === "self"
      ? "self"
      : rawMode === "other" || rawMode === "delegate"
        ? "other"
        : undefined;

  const options: CreateEnterpriseBookingDraftOptions = {
    mode: resolvedMode,
    entry: entry || (rawMode === "airport" ? "airport" : undefined),
  };

  const fallback = createEnterpriseBookingDraft(locale, options, now);
  const passengerMode: EnterprisePassengerMode =
    rawMode === "self" || entry === "self"
      ? "self"
      : rawMode === "other" ||
          rawMode === "delegate" ||
          entry === "other" ||
          entry === "delegate"
        ? "other"
        : fallback.passengerMode;

  const bookedBy = parseEditableText(
    params,
    QUERY_KEYS.bookedBy,
    fallback.bookedBy,
  );
  let passenger = parseEditableText(
    params,
    QUERY_KEYS.passenger,
    fallback.passenger,
  );

  if (passengerMode === "self" && !hasQueryKey(params, QUERY_KEYS.passenger)) {
    passenger = bookedBy;
  }

  const defaultPlacard = formatDefaultPlacard(passenger);
  const placard = hasQueryKey(params, QUERY_KEYS.placard)
    ? parseEditableText(params, QUERY_KEYS.placard, defaultPlacard) ||
      defaultPlacard
    : entry
      ? fallback.placard
      : undefined;

  const passengerId = firstParam(params[QUERY_KEYS.passengerId])?.trim();
  const pickupAddressId = firstParam(
    params[QUERY_KEYS.pickupAddressId],
  )?.trim();
  const dropoffAddressId = firstParam(
    params[QUERY_KEYS.dropoffAddressId],
  )?.trim();
  const draft: EnterpriseBookingDraftForm = {
    passengerMode,
    ...(passengerId ? { passengerId } : {}),
    ...(pickupAddressId ? { pickupAddressId } : {}),
    ...(dropoffAddressId ? { dropoffAddressId } : {}),
    passenger,
    bookedBy,
    pickup: parseEditableText(params, QUERY_KEYS.pickup, fallback.pickup),
    dropoff: parseEditableText(params, QUERY_KEYS.dropoff, fallback.dropoff),
    reservationDate: parseEditableText(
      params,
      QUERY_KEYS.reservationDate,
      fallback.reservationDate,
    ),
    reservationTime: parseEditableText(
      params,
      QUERY_KEYS.reservationTime,
      fallback.reservationTime,
    ),
    onsiteContactPhone: parseEditableText(
      params,
      QUERY_KEYS.onsiteContact,
      fallback.onsiteContactPhone,
    ),
    costCenterCode: parseEditableText(
      params,
      QUERY_KEYS.costCenterCode,
      fallback.costCenterCode,
    ),
    costCenterLabel: parseEditableText(
      params,
      QUERY_KEYS.costCenterLabel,
      fallback.costCenterLabel,
    ),
    vehicle: normalizeVehicle(
      firstParam(params[QUERY_KEYS.vehicle]),
      fallback.vehicle,
    ),
    notes: parseEditableText(params, QUERY_KEYS.notes, fallback.notes),
    airportDirection:
      firstParam(params[QUERY_KEYS.airportDirection]) === "dropoff"
        ? "dropoff"
        : "pickup",
    terminal: parseEditableText(params, QUERY_KEYS.terminal, fallback.terminal),
    flight: parseEditableText(params, QUERY_KEYS.flight, fallback.flight),
    luggageCount: parseEditableText(
      params,
      QUERY_KEYS.luggageCount,
      fallback.luggageCount,
    ),
    ...(placard ? { placard } : {}),
  };

  return draft;
}

function normalizeVehicle(
  value: string | undefined,
  fallback: EnterpriseVehiclePreference,
): EnterpriseVehiclePreference {
  return value === "sedan" || value === "business" || value === "van"
    ? value
    : fallback;
}

export function serializeEnterpriseBookingDraft(
  draft: EnterpriseBookingDraftForm,
) {
  const params = new URLSearchParams();

  params.set(QUERY_KEYS.passengerMode, draft.passengerMode);
  params.set(QUERY_KEYS.passenger, draft.passenger);
  for (const key of [
    "passengerId",
    "pickupAddressId",
    "dropoffAddressId",
  ] as const) {
    if (draft[key]) params.set(QUERY_KEYS[key], draft[key]);
  }
  params.set(QUERY_KEYS.bookedBy, draft.bookedBy);
  params.set(QUERY_KEYS.pickup, draft.pickup);
  params.set(QUERY_KEYS.dropoff, draft.dropoff);
  params.set(QUERY_KEYS.reservationDate, draft.reservationDate);
  params.set(QUERY_KEYS.reservationTime, draft.reservationTime);
  params.set(QUERY_KEYS.onsiteContact, draft.onsiteContactPhone);
  params.set(QUERY_KEYS.costCenterCode, draft.costCenterCode);
  params.set(QUERY_KEYS.costCenterLabel, draft.costCenterLabel);
  params.set(QUERY_KEYS.vehicle, draft.vehicle);
  params.set(QUERY_KEYS.notes, draft.notes);
  params.set(QUERY_KEYS.airportDirection, draft.airportDirection);
  params.set(QUERY_KEYS.terminal, draft.terminal);
  params.set(QUERY_KEYS.flight, draft.flight);
  params.set(QUERY_KEYS.luggageCount, draft.luggageCount);
  if (draft.placard) {
    params.set(QUERY_KEYS.placard, draft.placard);
  }

  return params;
}

/** Fallback for the legacy form renderer, which has no authenticated preview. */
export function getEnterpriseBookingPreview(
  draft: EnterpriseBookingDraftForm,
  locale: Locale,
) {
  return {
    estimatedFare: null,
    estimatedFareLabel: translate(
      "review.preview.fareUnavailable",
      undefined,
      locale,
    ),
    remainingBudgetLabel: translate(
      "review.quota.unavailable",
      undefined,
      locale,
    ),
    quotaImpactLabel: translate(
      "review.preview.quotaUnavailable",
      undefined,
      locale,
    ),
    approvalRequired: false,
    approvalLabel: translate(
      "review.preview.approvalUnavailable",
      undefined,
      locale,
    ),
    bannerTone: "warn" as const,
    bannerBody: translate(
      "review.preview.approvalUnavailable",
      undefined,
      locale,
    ),
    reservationWindowLabel: formatReservationWindowLabel(draft),
  };
}

export function formatEnterpriseMoney(money: MoneyAmount, locale: "en" | "zh") {
  return new Intl.NumberFormat(locale === "en" ? "en-TW" : "zh-TW", {
    style: "currency",
    currency: money.currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(money.amountMinor / 100);
}

export type EnterpriseBookingPreviewRequest = {
  costCenterCode: string | null;
  command: CreateTenantBookingCommand | null;
};

export type EnterpriseBookingPolicyPreview = {
  quota: TenantCostCenterQuotaSummary | null;
  fare: MoneyAmount | null;
  impact: TenantBookingQuotaImpactPreview | null;
  decision:
    | NonNullable<TenantApprovalEvaluationResult["outcome"]>["decision"]
    | null;
};

export function formatEnterpriseBookingPolicyPreview(
  preview: EnterpriseBookingPolicyPreview | null | undefined,
  locale: Locale,
) {
  const { quota, fare, impact, decision } = preview ?? {};
  const tr = (
    key: Parameters<typeof translate>[0],
    params?: Record<string, string | number>,
  ) => translate(key, params, locale);
  const balance = quota
    ? tr("review.quota.currentBalance", {
        period: quota.periodKey,
        amount:
          quota.usage.amountMinorRemaining === null
            ? tr("review.quota.noAmountLimit")
            : formatEnterpriseMoney(
                {
                  currency: quota.limit.currency,
                  amountMinor: quota.usage.amountMinorRemaining,
                },
                locale,
              ),
      })
    : tr("review.quota.unavailable");

  const scope = impact?.impacts.some((row) => row.scope === "cost_center")
    ? "cost_center"
    : "tenant";
  const amount = impact?.impacts.find(
    (row) => row.scope === scope && row.dimension === "amount_minor",
  );
  const rides = impact?.impacts.find(
    (row) => row.scope === scope && row.dimension === "booking_count",
  );
  const quotaImpact =
    fare && impact && amount && rides
      ? tr("review.preview.quotaImpact", {
          period: impact.periodKey,
          amount:
            amount.remainingAfter === null
              ? tr("review.quota.noAmountLimit")
              : formatEnterpriseMoney(
                  {
                    currency: fare.currency,
                    amountMinor: amount.remainingAfter,
                  },
                  locale,
                ),
          rides:
            rides.remainingAfter === null
              ? tr("review.preview.noRideLimit")
              : rides.remainingAfter,
        })
      : tr("review.preview.quotaUnavailable");
  return {
    balance,
    fare: fare
      ? formatEnterpriseMoney(fare, locale)
      : tr("review.preview.fareUnavailable"),
    quotaImpact,
    approval: decision
      ? tr(`review.preview.decision.${decision}`)
      : tr("review.preview.approvalUnavailable"),
    approvalTone:
      decision === "allow"
        ? ("success" as const)
        : decision === "block"
          ? ("danger" as const)
          : ("warn" as const),
  };
}

export function formatBookingNotesWithPlacard(
  userNotes?: string,
  placard?: string,
): string | undefined {
  const cleanNotes = userNotes?.trim() ?? "";
  const cleanPlacard = placard?.trim() ?? "";

  if (!cleanPlacard) {
    return cleanNotes || undefined;
  }

  const placardText = `需舉牌「${cleanPlacard}」`;
  if (cleanNotes && cleanNotes.includes(placardText)) {
    return cleanNotes;
  }

  if (!cleanNotes) {
    return placardText;
  }

  return `${cleanNotes} · ${placardText}`;
}

function splitStoredBookingNotes(storedNotes: string | null | undefined) {
  // The API stores a custom placard as a trailing instruction in the notes.
  const match = /^(?:(.*) · )?需舉牌「(.+)」$/s.exec(storedNotes?.trim() ?? "");
  const placard = match?.[2]?.trim();
  return {
    notes: placard ? (match?.[1] ?? "") : (storedNotes ?? ""),
    placard,
  };
}

export function formatBookingNotesForDisplay(
  storedNotes: string | null | undefined,
  locale: Locale,
): string | undefined {
  const notes = storedNotes?.trim();
  if (!notes || locale === "zh") return notes;

  const { notes: userNotes, placard } = splitStoredBookingNotes(notes);
  if (!placard) return notes;

  const instruction = translate(
    "submitted.notes.placardInstruction",
    { placard },
    locale,
  );
  return userNotes ? `${userNotes} · ${instruction}` : instruction;
}

export function isCustomPlacard(draft: EnterpriseBookingDraftForm): boolean {
  if (!draft.placard || !draft.placard.trim()) {
    return false;
  }
  const effectivePassenger =
    draft.passengerMode === "self"
      ? draft.bookedBy.trim()
      : draft.passenger.trim();
  const defaultPlacard = formatDefaultPlacard(effectivePassenger);
  const trimmed = draft.placard.trim();

  return trimmed !== defaultPlacard;
}

export function buildEnterpriseBookingCommand(
  draft: EnterpriseBookingDraftForm,
  now = new Date(),
  options?: { validateTime?: boolean },
): CreateTenantBookingCommand {
  const shouldValidateTime = options?.validateTime ?? true;
  if (shouldValidateTime) {
    const timeValidation = validateReservationWindow(
      draft.reservationDate,
      draft.reservationTime,
      now,
    );
    if (!timeValidation.isValid) {
      throw new Error(
        timeValidation.errorMessage ??
          "Reservation time is invalid or has expired.",
      );
    }
  }

  const reservationWindowStart = getReservationStart(
    draft.reservationDate,
    draft.reservationTime,
    now,
  );
  const reservationWindowEnd = new Date(
    reservationWindowStart.getTime() + 30 * 60 * 1000,
  );
  const luggageCount = Number.parseInt(draft.luggageCount, 10);
  const passengerName =
    draft.passengerMode === "self"
      ? draft.bookedBy.trim()
      : draft.passenger.trim();
  const onsiteContactPhone = draft.onsiteContactPhone.trim();
  const customPlacard = isCustomPlacard(draft)
    ? draft.placard?.trim()
    : undefined;
  const finalNotes = formatBookingNotesWithPlacard(draft.notes, customPlacard);

  return {
    businessDispatchSubtype: "enterprise_dispatch",
    ...(draft.passengerId ? { passengerId: draft.passengerId } : {}),
    ...(draft.pickupAddressId
      ? { pickupAddressId: draft.pickupAddressId }
      : {}),
    ...(draft.dropoffAddressId
      ? { dropoffAddressId: draft.dropoffAddressId }
      : {}),
    pickup: {
      address: draft.pickup,
      addressName: inferAddressName(draft.pickup),
    },
    dropoff: {
      address: draft.dropoff,
      addressName: inferAddressName(draft.dropoff),
    },
    reservationWindowStart: reservationWindowStart.toISOString(),
    reservationWindowEnd: reservationWindowEnd.toISOString(),
    passenger: {
      name: passengerName,
      phone: onsiteContactPhone,
    },
    bookedBy: {
      name: draft.bookedBy.trim(),
      // The enterprise UI only collects the coordinator display name. The
      // authenticated actor remains authoritative; this address is a stable
      // command contact required by the tenant contract, not user-entered data.
      email: "enterprise-dispatch-web@drts.local",
    },
    onsiteContact: {
      name: passengerName,
      phone: onsiteContactPhone,
    },
    costCenter: draft.costCenterCode,
    vehiclePreference: draft.vehicle,
    direction: draft.airportDirection,
    ...(draft.flight.trim() ? { flightNo: draft.flight.trim() } : {}),
    ...(draft.terminal.trim() ? { terminal: draft.terminal.trim() } : {}),
    ...(!Number.isNaN(luggageCount) ? { luggageCount } : {}),
    ...(finalNotes ? { notes: finalNotes } : {}),
  };
}

export function buildEnterpriseBookingPreviewCommand(
  draft: EnterpriseBookingDraftForm,
  now = new Date(),
): CreateTenantBookingCommand {
  const command = buildEnterpriseBookingCommand(draft, now, {
    validateTime: false,
  });
  return {
    businessDispatchSubtype: command.businessDispatchSubtype,
    pickup: command.pickup,
    dropoff: command.dropoff,
    ...(command.pickupAddressId
      ? { pickupAddressId: command.pickupAddressId }
      : {}),
    ...(command.dropoffAddressId
      ? { dropoffAddressId: command.dropoffAddressId }
      : {}),
    passenger: command.passenger,
    ...(command.passengerId ? { passengerId: command.passengerId } : {}),
    reservationWindowStart: command.reservationWindowStart,
    reservationWindowEnd: command.reservationWindowEnd,
    ...(command.costCenter ? { costCenter: command.costCenter } : {}),
    ...(command.vehiclePreference
      ? { vehiclePreference: command.vehiclePreference }
      : {}),
    ...(command.signoffRequired ? { signoffRequired: true } : {}),
    ...(command.expenseProofRequired ? { expenseProofRequired: true } : {}),
  };
}

export function buildEnterpriseBookingUpdateCommand(
  draft: EnterpriseBookingDraftForm,
  now = new Date(),
  options?: { validateTime?: boolean; originalBooking?: BookingRecord },
): UpdateTenantBookingCommand {
  if (options?.originalBooking) {
    const original = options.originalBooking;
    const previous = createEnterpriseBookingDraftFromRecord(original, {
      separatePlacard: true,
    });
    const update: UpdateTenantBookingCommand = {};
    // This editor has no service/program selector. In particular, its create
    // defaults must never turn an existing Partner booking into enterprise.
    for (const endpoint of ["pickup", "dropoff"] as const) {
      const id = endpoint === "pickup" ? "pickupAddressId" : "dropoffAddressId";
      const textChanged = draft[endpoint].trim() !== previous[endpoint].trim();
      if (textChanged || draft[id] !== previous[id]) {
        update[endpoint] = {
          address: draft[endpoint],
          addressName: inferAddressName(draft[endpoint]),
        };
        // The real form clears IDs on text edits. Keep the same semantics if
        // an existing review URL still carries the previous master ID.
        update[id] =
          textChanged && draft[id] === previous[id]
            ? null
            : (draft[id] ?? null);
      }
    }
    if (
      draft.reservationDate !== previous.reservationDate ||
      draft.reservationTime !== previous.reservationTime
    ) {
      const duration =
        Date.parse(original.reservationWindowEnd) -
        Date.parse(original.reservationWindowStart);
      if (options.validateTime) {
        const validation = validateReservationWindow(
          draft.reservationDate,
          draft.reservationTime,
          now,
        );
        if (!validation.isValid)
          throw new Error(
            validation.errorMessage ?? "Reservation time is invalid.",
          );
      }
      update.reservationWindowStart = getReservationStart(
        draft.reservationDate,
        draft.reservationTime,
        now,
      ).toISOString();
      update.reservationWindowEnd = new Date(
        Date.parse(update.reservationWindowStart) + duration,
      ).toISOString();
    }
    const passengerName =
      draft.passengerMode === "self"
        ? draft.bookedBy.trim()
        : draft.passenger.trim();
    if (
      passengerName !== original.passenger.name ||
      draft.passengerId !== previous.passengerId
    ) {
      update.passengerId = draft.passengerId ?? null;
      update.passenger = {
        name: passengerName,
        phone: original.passenger.phone,
      };
    }
    if (draft.bookedBy.trim() !== previous.bookedBy.trim()) {
      update.bookedBy = {
        name: draft.bookedBy.trim(),
        email: original.bookedBy?.email ?? "enterprise-dispatch-web@drts.local",
      };
    }
    if (
      draft.onsiteContactPhone.trim() !== previous.onsiteContactPhone.trim()
    ) {
      update.onsiteContact = {
        name: original.onsiteContact?.name ?? original.passenger.name,
        phone: draft.onsiteContactPhone.trim(),
      };
    }
    if (draft.costCenterCode.trim() !== previous.costCenterCode.trim())
      update.costCenter = draft.costCenterCode.trim() || null;
    if (draft.vehicle !== previous.vehicle)
      update.vehiclePreference = draft.vehicle;
    if (draft.airportDirection !== previous.airportDirection)
      update.direction = draft.airportDirection;
    if (draft.flight.trim() !== previous.flight.trim())
      update.flightNo = draft.flight.trim() || null;
    if (draft.terminal.trim() !== previous.terminal.trim())
      update.terminal = draft.terminal.trim() || null;
    if (draft.luggageCount.trim() !== previous.luggageCount.trim()) {
      const luggageCount = Number.parseInt(draft.luggageCount, 10);
      update.luggageCount = Number.isNaN(luggageCount) ? null : luggageCount;
    }
    const placardChanged = draft.placard?.trim() !== previous.placard;
    if (draft.notes.trim() !== previous.notes.trim() || placardChanged) {
      const placard = placardChanged
        ? isCustomPlacard(draft)
          ? draft.placard
          : undefined
        : splitStoredBookingNotes(original.notes).placard;
      const notes = formatBookingNotesWithPlacard(draft.notes, placard);
      if ((notes ?? "") !== (original.notes?.trim() ?? "")) {
        update.notes = notes ?? null;
      }
    }
    return update;
  }
  const command = buildEnterpriseBookingCommand(draft, now, {
    validateTime: options?.validateTime ?? false,
  });
  return {
    ...command,
    ...(draft.flight.trim() === "" ? { flightNo: null } : {}),
    ...(draft.terminal.trim() === "" ? { terminal: null } : {}),
    ...(draft.luggageCount.trim() === "" ? { luggageCount: null } : {}),
    ...(draft.notes.trim() === "" && command.notes === undefined
      ? { notes: null }
      : {}),
  };
}

export function createEnterpriseBookingDraftFromRecord(
  record: BookingRecord,
  options?: { separatePlacard?: boolean },
): EnterpriseBookingDraftForm {
  const { date, time } = getReservationWallClockFields(
    record.reservationWindowStart,
  );

  const passengerMode =
    record.bookedBy?.name === record.passenger.name ? "self" : "other";
  const { notes, placard } = options?.separatePlacard
    ? splitStoredBookingNotes(record.notes)
    : { notes: record.notes ?? "", placard: undefined };

  return {
    passengerMode,
    passenger: record.passenger.name,
    ...(record.passenger.passengerId
      ? { passengerId: record.passenger.passengerId }
      : {}),
    ...(record.pickup.addressId
      ? { pickupAddressId: record.pickup.addressId }
      : {}),
    ...(record.dropoff.addressId
      ? { dropoffAddressId: record.dropoff.addressId }
      : {}),
    bookedBy: record.bookedBy?.name ?? record.passenger.name,
    pickup: record.pickup.address,
    dropoff: record.dropoff.address,
    reservationDate: date,
    reservationTime: time,
    onsiteContactPhone: record.onsiteContact?.phone ?? record.passenger.phone,
    costCenterCode: record.costCenter ?? "",
    costCenterLabel: record.costCenter ?? "",
    vehicle: normalizeVehicle(
      record.vehiclePreference ?? undefined,
      "business",
    ),
    notes,
    airportDirection: record.direction === "dropoff" ? "dropoff" : "pickup",
    terminal: record.terminal ?? "",
    flight: record.flightNo ?? "",
    luggageCount: record.luggageCount?.toString() ?? "",
    placard: placard ?? formatDefaultPlacard(record.passenger.name),
  };
}

function inferAddressName(address: string) {
  const trimmed = address.trim();
  const [head] = trimmed.split("·");
  return head?.trim() || trimmed;
}

/**
 * How the booking form treats the cost center for the signed-in tenant
 * (product decision 2026-11-13):
 * - `not_used`: the tenant has no active cost center. The field is hidden
 *   and not required; the API accepts a booking without one.
 * - `optional`: editing an existing booking preserves an empty cost center;
 *   the field remains available without imposing a creation requirement.
 * - `required`: the tenant has active cost centers (a single one is
 *   preselected), or the directory could not be read, so the form cannot
 *   tell and keeps asking.
 */
export type EnterpriseCostCenterMode = "required" | "not_used" | "optional";

export function resolveCostCenterMode(
  activeCostCenterCount: number | null,
): EnterpriseCostCenterMode {
  return activeCostCenterCount === 0 ? "not_used" : "required";
}

export function isEnterpriseDraftComplete(
  draft: EnterpriseBookingDraftForm,
  now = new Date(),
  costCenterMode: EnterpriseCostCenterMode = "required",
) {
  const basicFieldsValid = [
    draft.passengerMode === "self" ? draft.bookedBy : draft.passenger,
    draft.bookedBy,
    draft.pickup,
    draft.dropoff,
    draft.reservationDate,
    draft.reservationTime,
    draft.onsiteContactPhone,
    ...(costCenterMode === "required"
      ? [draft.costCenterCode, draft.costCenterLabel]
      : []),
  ].every((value) => Boolean(value && value.trim().length > 0));

  if (!basicFieldsValid) {
    return false;
  }

  const timeValidation = validateReservationWindow(
    draft.reservationDate,
    draft.reservationTime,
    now,
  );

  return timeValidation.isValid;
}

export function getVehicleLabelFromDraft(
  draft: Pick<EnterpriseBookingDraftForm, "vehicle">,
  locale: Locale,
) {
  if (draft.vehicle === "sedan") {
    return translate("fixture.vehicle.standard", undefined, locale);
  }

  if (draft.vehicle === "van") {
    return translate("fixture.vehicle.van", undefined, locale);
  }

  return translate("fixture.vehicle.business", undefined, locale);
}
