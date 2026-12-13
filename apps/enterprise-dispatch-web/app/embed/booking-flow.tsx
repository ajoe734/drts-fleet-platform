"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  createContext,
  useContext,
  useRef,
  useState,
  type ReactNode,
  type FormEvent,
} from "react";
import { ECard, ERow, entBtnStyle } from "@/components/ent-kit";
import { enterpriseThemeCompact as tc } from "@/lib/enterprise-theme";
import {
  getVehicleLabelFromDraft,
  validateReservationWindow,
} from "@/lib/enterprise-booking-draft";
import { t, type Locale, type TranslationKey } from "@/lib/translations";
import {
  reviewEmbedBooking,
  submitEmbedBooking,
  type EmbedReviewData,
  type RetryBooking,
} from "./actions";
import type { DirectoryOption } from "./directory";
import type { EmbedDenial } from "./access.server";

type PendingBooking = {
  binding: string;
  fields: FormData;
  review: EmbedReviewData;
  retry?: RetryBooking;
};
const DraftContext = createContext<{
  pending: PendingBooking | null;
  save: (pending: PendingBooking | null) => void;
} | null>(null);

// Keep personal information out of URLs, cookies and browser storage. A reload
// or different verified session must start with an empty form.
export function EmbedDraftProvider({ children }: { children: ReactNode }) {
  const [pending, save] = useState<PendingBooking | null>(null);
  return (
    <DraftContext.Provider value={{ pending, save }}>
      {children}
    </DraftContext.Provider>
  );
}

function useBooking(binding: string, locale: Locale) {
  const context = useContext(DraftContext);
  if (!context) throw new Error("Missing embed layout");
  const { pending, save } = context;
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState("");
  const tr = (key: TranslationKey) => t(key, undefined, locale);
  function deny(reason: Exclude<EmbedDenial, "degraded">) {
    save(null);
    router.replace(`/embed/${reason}`);
  }
  async function run(fields: FormData, confirmed?: EmbedReviewData) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const retry =
        confirmed && pending?.binding === binding ? pending.retry : undefined;
      const result = retry
        ? await retry()
        : confirmed
          ? await submitEmbedBooking(
              binding,
              fields,
              confirmed.version,
              confirmed.idempotencyKey,
            )
          : await reviewEmbedBooking(binding, fields);
      if (result.kind === "denied") {
        if (result.reason !== "degraded") return deny(result.reason);
        setError(tr("gate.degraded.title"));
      } else if (result.kind === "created") {
        save(null);
        const query = new URLSearchParams({
          bookingId: result.bookingId,
          orderId: result.orderId,
        });
        router.replace(`/embed/submitted?${query}`);
        return;
      } else if (result.kind === "review") {
        save({ binding, fields, review: result });
        if (!confirmed) return router.push("/embed/review");
        setError(
          tr(result.blocked ? "review.submit.policyBlocked" : "embed.changed"),
        );
      } else if (result.kind === "retry" && confirmed) {
        save({ binding, fields, review: confirmed, retry: result.retry });
        setError(tr("embed.retry"));
      } else {
        if (confirmed) save({ binding, fields, review: confirmed });
        setError(tr("embed.invalidDraft"));
      }
    } catch {
      setError(tr("gate.degraded.title"));
    }
    lock.current = false;
    setBusy(false);
  }
  return {
    pending: pending?.binding === binding ? pending : null,
    save,
    run,
    tr,
    busy,
    error,
    setError,
  };
}

const control = {
  width: "100%",
  minWidth: 0,
  marginTop: 5,
  padding: "11px 10px",
  borderRadius: tc.radiusSm,
  fontSize: 16,
  color: tc.ink,
  background: tc.surface,
  border: "1px solid " + tc.line,
};
const stack = { display: "grid", gap: tc.gap, fontSize: 14, minWidth: 0 };

function DirectoryField({
  name,
  options,
  initialId,
  initialText,
  locale,
}: {
  name: "passenger" | "pickup" | "dropoff";
  options: DirectoryOption[];
  initialId?: string | undefined;
  initialText?: string | undefined;
  locale: Locale;
}) {
  const [id, setId] = useState(initialId ?? "");
  const [text, setText] = useState(initialText ?? "");
  const tr = (key: TranslationKey) => t(key, undefined, locale);
  const label = tr(`new.field.${name}`);
  return (
    <div>
      {(options.length > 0 || id) && (
        <label>
          {name === "passenger"
            ? tr("new.passenger.choose")
            : label + " · " + tr("new.saved.addresses")}
          <select
            style={control}
            name={name === "passenger" ? "passengerId" : name + "AddressId"}
            value={id}
            onChange={(event) => {
              const choice = options.find(
                (item) => item.id === event.target.value,
              );
              setId(choice?.id ?? "");
              setText(choice?.text ?? "");
            }}
          >
            <option value="">{tr("embed.manual")}</option>
            {id && !options.some((item) => item.id === id) && (
              <option value={id}>{tr("embed.stale")}</option>
            )}
            {options.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        {label}
        <input
          required
          name={name}
          value={text}
          style={control}
          onChange={(event) => {
            setId("");
            setText(event.target.value);
          }}
        />
      </label>
    </div>
  );
}

export function EmbedNew({
  locale,
  binding,
  bookedBy,
  passengers,
  addresses,
  centers,
}: {
  locale: Locale;
  binding: string;
  bookedBy: string;
  passengers: DirectoryOption[];
  addresses: DirectoryOption[];
  centers: { code: string; name: string }[];
}) {
  const { pending, save, run, busy, tr, error, setError } = useBooking(
    binding,
    locale,
  );
  const draft = pending?.review.draft;
  const [other, setOther] = useState(draft?.passengerMode === "other");
  if (pending?.retry) return <EmbedReview binding={binding} locale={locale} />;
  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const time = validateReservationWindow(
      String(fields.get("reservationDate")),
      String(fields.get("reservationTime")),
      new Date(),
      locale,
    );
    if (!time.isValid)
      return setError(time.errorMessage ?? tr("review.submit.invalidTime"));
    void run(fields);
  }
  return (
    <form method="post" onSubmit={review} style={stack}>
      <h1 style={{ fontSize: 21, margin: "2px 0" }}>{tr("new.title")}</h1>
      <fieldset
        disabled={busy}
        style={{ ...stack, border: 0, padding: 0, margin: 0 }}
      >
        <ECard t={tc} title={tr("card.sub.passengerVsBookedBy")}>
          <div style={stack}>
            <label>
              {tr("new.field.bookedBy")}
              <input
                name="bookedBy"
                required
                readOnly={Boolean(bookedBy)}
                defaultValue={bookedBy || draft?.bookedBy}
                style={control}
              />
            </label>
            <label>
              {tr("new.field.passenger")}
              <select
                name="passengerMode"
                style={control}
                value={other ? "other" : "self"}
                onChange={(e) => setOther(e.target.value === "other")}
              >
                <option value="self">{tr("new.passenger.self")}</option>
                <option value="other">{tr("new.passenger.other")}</option>
              </select>
            </label>
            {other && (
              <DirectoryField
                name="passenger"
                locale={locale}
                options={passengers}
                initialId={draft?.passengerId}
                initialText={
                  draft?.passengerMode === "other" ? draft.passenger : ""
                }
              />
            )}
            <label>
              {tr("new.field.contact")}
              <input
                type="tel"
                required
                name="onsiteContactPhone"
                defaultValue={draft?.onsiteContactPhone}
                style={control}
              />
            </label>
          </div>
        </ECard>
        <ECard t={tc} title={tr("new.card.booking")}>
          <div style={stack}>
            {(["pickup", "dropoff"] as const).map((field) => (
              <DirectoryField
                key={field}
                name={field}
                locale={locale}
                options={addresses}
                initialId={
                  draft?.[
                    field === "pickup" ? "pickupAddressId" : "dropoffAddressId"
                  ]
                }
                initialText={draft?.[field]}
              />
            ))}
            <label>
              {tr("embed.date")}
              <input
                required
                type="date"
                name="reservationDate"
                defaultValue={draft?.reservationDate}
                style={control}
              />
            </label>
            <label>
              {tr("new.field.time")}
              <input
                required
                type="time"
                name="reservationTime"
                defaultValue={draft?.reservationTime}
                style={control}
              />
            </label>
            <label>
              {tr("new.policy.vehicle")}
              <select
                name="vehicle"
                defaultValue={draft?.vehicle}
                style={control}
              >
                {(["sedan", "business", "van"] as const).map((vehicle) => (
                  <option key={vehicle} value={vehicle}>
                    {getVehicleLabelFromDraft({ vehicle }, locale)}
                  </option>
                ))}
              </select>
            </label>
            {centers.length > 0 && (
              <label>
                {tr("new.field.costCenter")}
                <select
                  required
                  name="costCenterCode"
                  defaultValue={
                    draft?.costCenterCode ||
                    (centers.length === 1 ? centers[0]?.code : "")
                  }
                  style={control}
                >
                  <option value="">{tr("new.costCenter.hint")}</option>
                  {centers.map((center) => (
                    <option key={center.code} value={center.code}>
                      {center.code} · {center.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <details
              open={Boolean(
                draft?.flight ||
                draft?.terminal ||
                draft?.luggageCount ||
                draft?.placard ||
                draft?.airportDirection === "dropoff",
              )}
            >
              <summary>
                {tr("new.field.airport")} · {tr("new.airport.optional")}
              </summary>
              <div style={stack}>
                <label>
                  {tr("new.airport.direction")}
                  <select
                    style={control}
                    name="airportDirection"
                    defaultValue={draft?.airportDirection}
                  >
                    <option value="pickup">{tr("new.airport.inbound")}</option>
                    <option value="dropoff">
                      {tr("new.airport.outbound")}
                    </option>
                  </select>
                </label>
                <label>
                  {tr("new.airport.flight")}
                  <input
                    name="flight"
                    defaultValue={draft?.flight}
                    style={control}
                  />
                </label>
                <label>
                  {tr("new.airport.terminal")}
                  <input
                    name="terminal"
                    defaultValue={draft?.terminal}
                    style={control}
                  />
                </label>
                <label>
                  {tr("new.airport.luggage")}
                  <input
                    name="luggageCount"
                    type="number"
                    min="0"
                    max="99"
                    defaultValue={draft?.luggageCount}
                    style={control}
                  />
                </label>
                <label>
                  {tr("review.summary.placard")}
                  <input
                    name="placard"
                    defaultValue={draft?.placard}
                    style={control}
                  />
                </label>
              </div>
            </details>
            <label>
              {tr("new.field.notes")}
              <textarea
                name="notes"
                defaultValue={draft?.notes}
                style={control}
              />
            </label>
          </div>
        </ECard>
        {error && (
          <div role="alert" style={{ color: tc.danger }}>
            {error}
          </div>
        )}
        <button
          type="submit"
          style={entBtnStyle(tc, {
            variant: "primary",
            block: true,
            disabled: busy,
          })}
        >
          {tr(busy ? "review.preview.loading" : "new.review")}
        </button>
      </fieldset>
      <Link
        href="/embed/home"
        onClick={() => save(null)}
        style={entBtnStyle(tc, { block: true })}
      >
        {tr("new.next.cancel")}
      </Link>
    </form>
  );
}

export function EmbedReview({
  binding,
  locale,
}: {
  binding: string;
  locale: Locale;
}) {
  const { pending, tr, busy, run, error } = useBooking(binding, locale);
  const edit = (
    <Link href="/embed/new" style={entBtnStyle(tc, { block: true })}>
      {tr(pending ? "review.back" : "home.cta.create")}
    </Link>
  );
  if (!pending)
    return (
      <>
        <p>{tr("embed.missingDraft")}</p>
        {edit}
      </>
    );
  const { fields, review } = pending;
  const { draft, policy, blocked } = review;
  return (
    <>
      <h1 style={{ fontSize: 21, margin: "2px 0" }}>{tr("review.title")}</h1>
      <ECard
        t={tc}
        title={tr("review.card.approval")}
        accent={blocked ? tc.danger : tc.primary}
      >
        <ERow
          t={tc}
          k={tr("new.field.costCenter")}
          v={draft.costCenterLabel || "—"}
          strong
        />
        <ERow t={tc} k={tr("new.check.fare")} v={policy.fare} />
        {draft.costCenterCode && (
          <ERow t={tc} k={tr("new.check.quota")} v={policy.balance} />
        )}
        <ERow t={tc} k={tr("new.check.impact")} v={policy.quotaImpact} />
        <ERow
          t={tc}
          k={tr("detail.approval")}
          v={policy.approval}
          strong
          last
        />
      </ECard>
      <ECard t={tc} title={tr("review.card.summary")}>
        <ERow
          t={tc}
          k={tr("new.field.passenger")}
          v={review.passengerLabel}
          strong
        />
        <ERow t={tc} k={tr("new.field.bookedBy")} v={draft.bookedBy} />
        <ERow t={tc} k={tr("new.field.contact")} v={draft.onsiteContactPhone} />
        <ERow t={tc} k={tr("new.field.pickup")} v={draft.pickup} />
        <ERow t={tc} k={tr("new.field.dropoff")} v={draft.dropoff} />
        <ERow
          t={tc}
          k={tr("embed.date")}
          v={draft.reservationDate + " " + draft.reservationTime}
        />
        <ERow
          t={tc}
          k={tr("new.policy.vehicle")}
          v={getVehicleLabelFromDraft(draft, locale)}
        />
        {(draft.flight ||
          draft.terminal ||
          draft.airportDirection === "dropoff") && (
          <ERow
            t={tc}
            k={tr("new.field.airport")}
            v={[
              tr(
                draft.airportDirection === "pickup"
                  ? "new.airport.inbound"
                  : "new.airport.outbound",
              ),
              draft.flight,
              draft.terminal,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
        )}
        {draft.luggageCount && (
          <ERow t={tc} k={tr("new.airport.luggage")} v={draft.luggageCount} />
        )}
        {draft.placard && (
          <ERow t={tc} k={tr("review.summary.placard")} v={draft.placard} />
        )}
        <ERow t={tc} k={tr("new.field.notes")} v={draft.notes || "—"} last />
      </ECard>
      <small>{tr("embed.cancellationNote")}</small>
      {error && (
        <div role="alert" style={{ color: tc.danger }}>
          {error}
        </div>
      )}
      <button
        type="button"
        data-drt-operation="enterprise-create"
        disabled={busy || blocked}
        style={entBtnStyle(tc, {
          variant: "primary",
          block: true,
          disabled: busy || blocked,
        })}
        onClick={() => void run(fields, review)}
      >
        {tr(
          blocked
            ? "review.submit.policyBlocked"
            : busy
              ? "review.submit.submitting"
              : pending.retry
                ? "embed.retryAction"
                : "review.submit",
        )}
      </button>
      {!busy && !pending.retry && edit}
    </>
  );
}
