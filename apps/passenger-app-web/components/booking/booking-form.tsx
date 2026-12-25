"use client";
import { localizePassengerText } from "../../lib/locale-presentation";
import { usePassengerMessages, usePassengerLocale } from "../../lib/i18n";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useRouter } from "next/navigation";
import type { PassengerBookingClient } from "@drts/passenger-client";
import type {
  PassengerBookingSettingsResponse,
  PassengerServiceSelection,
} from "@drts/contracts";
import { earliestBookingTime, PassengerApiError } from "@drts/passenger-client";
import {
  AddressMapPicker,
  buildCanvasTheme,
  type AddressMapRendererProps,
  type AddressPayload,
} from "@drts/ui-web";
import { REALM_COLORS } from "@drts/ui-tokens";
import { P5, P5Btn, P5Card } from "../auth/ui";
import { DEMO_ADDRESSES, isDemoMode } from "../../lib/demo/store";

import { PAX_REVIEW_STOPS } from "@drts/api-client";
import { useReviewDemo, useTrialMode } from "../review-demo/review-context";
import {
  googleMapsAuthFailed,
  onGoogleMapsAuthFailure,
} from "../../lib/map/google-maps-loader";
import { usePassengerMapConfig } from "../map/map-config-context";
import { BookingPlaceMap } from "./booking-place-map";
import { CurrentLocationButton } from "./current-location-button";
import { PLAN } from "./plan-screen";

export interface BookingDraft {
  origin: AddressPayload | null;
  destination: AddressPayload | null;
  reviewAddressMode?: "fixed" | "standard";
  /** Always datetime-local, never a UTC ISO value passed into that control. */
  localTime: string;
  /** The app proposed localTime and keeps it current until the passenger picks one. */
  localTimeAuto?: boolean;
  serviceSelection?: PassengerServiceSelection;
}
const realm = REALM_COLORS.passenger.light;
const baseTheme = {
  ...buildCanvasTheme({ surface: "platform", density: "comfy" }),
  accent: realm.fg,
  accentHi: realm.headerBg,
  accentBg: realm.bg,
  accentBorder: realm.bg,
};

export function BookingForm({
  client,
  settings,
  draft,
  onChange,
  onQuote,
  busy,
}: {
  client: PassengerBookingClient;
  settings: PassengerBookingSettingsResponse;
  draft: BookingDraft;
  onChange: Dispatch<SetStateAction<BookingDraft>>;
  onQuote: () => void;
  busy: boolean;
}) {
  const { locale } = usePassengerLocale();

  const { booking: T, demoLocal: DEMO_T } = usePassengerMessages();
  const theme = useMemo(
    () => ({ ...baseTheme, surfaceName: T.realmName }),
    [T.realmName],
  );
  // The pickers get translated labels but no `locale`: that value reaches the
  // map provider, which would then return an English address for the order.
  const labels = T.picker;

  // Optional provider health/evaluator operations are deliberately omitted.
  // Real search/resolve/reverse failures surface through the real shared picker.
  const router = useRouter();
  const review = useReviewDemo();
  const trial = useTrialMode();
  const [demo, setDemo] = useState<boolean | null>(null);
  useEffect(() => setDemo(isDemoMode()), []);
  const provider = useMemo(() => {
    async function authenticated<T>(operation: Promise<T>): Promise<T> {
      try {
        return await operation;
      } catch (reason) {
        if (reason instanceof PassengerApiError && reason.status === 401)
          router.push("/login");
        // The shared picker shows this message exactly as it receives it.
        if (reason instanceof PassengerApiError)
          throw new PassengerApiError(
            reason.status,
            reason.code,
            localizePassengerText(reason.message, locale),
            reason.details,
            reason.retryable,
          );
        throw reason;
      }
    }
    return {
      search: (query: Parameters<PassengerBookingClient["search"]>[0]) =>
        authenticated(client.search(query)),
      resolve: (command: Parameters<PassengerBookingClient["resolve"]>[0]) =>
        authenticated(client.resolve(command)),
      reverse: (command: Parameters<PassengerBookingClient["reverse"]>[0]) =>
        authenticated(client.reverse(command)),
    };
  }, [client, router, locale]);
  // A real Google map in the picker's map slot when this origin may use the
  // browser key; otherwise (or after any script/key failure) the picker keeps
  // its built-in grid.
  const mapConfig = usePassengerMapConfig();
  const [mapFailed, setMapFailed] = useState(googleMapsAuthFailed);
  useEffect(() => onGoogleMapsAuthFailure(() => setMapFailed(true)), []);
  const mapKey = mapConfig.enabled && !mapFailed ? mapConfig.browserKey : null;
  const renderMap = useCallback(
    (props: AddressMapRendererProps) =>
      mapKey ? (
        <BookingPlaceMap
          {...props}
          browserKey={mapKey}
          theme={theme}
          onUnavailable={() => setMapFailed(true)}
        />
      ) : null,
    [mapKey, theme],
  );
  const mapSlot = mapKey ? { renderMap } : {};
  if (demo === null)
    return (
      <p role="status" style={{ ...PLAN.muted, margin: "0 16px 12px" }}>
        {DEMO_T.addressLoading}
      </p>
    );
  // The self-serve trial books like the real app: address search, current
  // location and the map. Only the internal rehearsal keeps fixed stops.
  const fixedAddresses =
    demo || (review && !trial && draft.reviewAddressMode !== "standard");
  function patchDraft(update: Partial<BookingDraft>) {
    onChange((current) => ({ ...current, ...update }));
  }
  function demoAddress(field: "origin" | "destination") {
    const addresses: readonly AddressPayload[] = review
      ? PAX_REVIEW_STOPS
      : DEMO_ADDRESSES;
    return (
      <>
        <p style={{ ...PLAN.muted, margin: "0 0 8px" }}>
          {review
            ? localizePassengerText(
                "模擬新北選址；試算與建單仍呼叫真 API，費率與服務範圍由後端判定。",
                locale,
              )
            : DEMO_T.addressHint}
        </p>
        <select
          aria-label={field === "origin" ? DEMO_T.pickup : DEMO_T.dropoff}
          style={PLAN.field}
          disabled={busy}
          value={draft[field]?.addressId ?? ""}
          onChange={(event) =>
            patchDraft({
              [field]:
                addresses.find(
                  (address) => address.addressId === event.target.value,
                ) ?? null,
            })
          }
        >
          <option value="">{DEMO_T.selectAddress}</option>
          {addresses.map((address) => (
            <option key={address.addressId} value={address.addressId ?? ""}>
              {address.address}
            </option>
          ))}
        </select>
      </>
    );
  }
  return (
    <>
      {review && !trial && (
        <P5Card title={T.reviewAddressMode}>
          <select
            aria-label={T.reviewAddressMode}
            style={PLAN.field}
            value={draft.reviewAddressMode ?? "fixed"}
            disabled={busy}
            onChange={(event) => {
              const reviewAddressMode = event.target.value;
              if (
                reviewAddressMode !== "fixed" &&
                reviewAddressMode !== "standard"
              )
                return;
              patchDraft({
                origin: null,
                destination: null,
                reviewAddressMode,
              });
            }}
          >
            <option value="fixed">{T.reviewFixedAddresses}</option>
            <option value="standard">{T.reviewStandardAddresses}</option>
          </select>
          <p style={PLAN.muted}>{T.reviewAddressNotice}</p>
        </P5Card>
      )}
      <P5Card title={<StopTitle kind="pickup">{T.pickup}</StopTitle>}>
        {fixedAddresses ? (
          demoAddress("origin")
        ) : (
          <>
            <CurrentLocationButton
              value={draft.origin}
              reverse={provider.reverse}
              disabled={busy}
              onSelect={(origin) => patchDraft({ origin })}
            />
            <AddressMapPicker
              id="booking-origin"
              provider={provider}
              surface="passenger_entry"
              theme={theme}
              labels={labels}
              value={draft.origin}
              onChange={(change) =>
                patchDraft({
                  origin: change.dispatchReady ? change.address : null,
                })
              }
              enableServiceabilityPreview={false}
              technicalDetails={false}
              {...mapSlot}
            />
          </>
        )}
      </P5Card>
      <P5Card title={<StopTitle kind="dropoff">{T.dropoff}</StopTitle>}>
        {fixedAddresses ? (
          demoAddress("destination")
        ) : (
          <AddressMapPicker
            id="booking-destination"
            provider={provider}
            surface="passenger_entry"
            theme={theme}
            labels={labels}
            value={draft.destination}
            onChange={(change) =>
              patchDraft({
                destination: change.dispatchReady ? change.address : null,
              })
            }
            enableServiceabilityPreview={false}
            technicalDetails={false}
            {...mapSlot}
          />
        )}
      </P5Card>
      <P5Card title={T.time}>
        <input
          aria-label={T.time}
          type="datetime-local"
          style={PLAN.field}
          value={draft.localTime}
          min={earliestBookingTime(settings)}
          disabled={busy}
          onChange={(event) =>
            patchDraft({ localTime: event.target.value, localTimeAuto: false })
          }
        />
        <p style={PLAN.muted}>{T.lead(settings.minLeadTimeMinutes)}</p>
      </P5Card>
      <P5Card title={T.serviceRequirements}>
        <label>
          <input
            type="checkbox"
            aria-label={T.wheelchairRequirement}
            checked={draft.serviceSelection?.accessible === true}
            disabled={busy}
            onChange={(event) => {
              const accessible = event.target.checked;
              onChange((current) => {
                const next: BookingDraft = { ...current };
                if (accessible) next.serviceSelection = { accessible: true };
                else delete next.serviceSelection;
                return next;
              });
            }}
          />
          {T.wheelchairRequirement}
        </label>
        <p>{T.serviceRequirementsNotice}</p>
      </P5Card>
      <div style={{ margin: "4px 14px 8px" }}>
        <P5Btn
          kind="primary"
          disabled={
            busy || !draft.origin || !draft.destination || !draft.localTime
          }
          onClick={onQuote}
        >
          {busy ? T.quoting : T.quote}
        </P5Btn>
      </div>
    </>
  );
}

/** Card title with the route markers of the plan's 預估路線 card. */
function StopTitle({
  kind,
  children,
}: {
  kind: "pickup" | "dropoff";
  children: string;
}) {
  return (
    <>
      <span
        aria-hidden="true"
        style={{
          width: 8,
          height: 8,
          flexShrink: 0,
          boxSizing: "border-box",
          borderRadius: kind === "pickup" ? 4 : 2,
          border: `2px solid ${P5.brand}`,
          background: kind === "pickup" ? "transparent" : P5.brand,
        }}
      />
      {children}
    </>
  );
}
