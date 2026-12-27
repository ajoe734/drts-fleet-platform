"use client";

import {
  createFleetDocumentError,
  executeStagedFleetUpload,
  fleetMutationHeaders,
  putFleetDocument,
  type FleetDocumentUploadIntent,
  type FleetStagedUploadSession,
} from "../lib/fleet-document-upload";

import Link from "next/link";
import { useRouter } from "next/navigation";
import type {
  ComponentProps,
  Dispatch,
  InputHTMLAttributes,
  ReactNode,
  ReactElement,
  SelectHTMLAttributes,
  SetStateAction,
  TextareaHTMLAttributes,
} from "react";
import { cloneElement, useEffect, useMemo, useRef, useState } from "react";
import type {
  DriverSupplyDraft,
  FleetSupplyRenewalTargetDriver,
  FleetSupplyRenewalTargetVehicle,
  FleetSupplyRenewalTargetsResponse,
  ServiceProductType,
  SupplyDocumentRecord,
  SupplyReadinessReasonCode,
  SupplyRenewalSubmissionType,
  SupplySubmissionStatus,
  VehicleSupplyDraft,
} from "@drts/contracts";
import {
  ActionButton,
  CanvasBanner,
  CanvasCard,
  CanvasEmptyState,
  CanvasPageHeader,
  CanvasPill,
} from "@drts/ui-web";
import { buildFleetTheme } from "@/lib/fleet-portal-theme";
import { useTranslation } from "@/lib/i18n";
import type {
  SupplyDashboardView,
  SupplyDocumentsView,
  SupplySubmissionDetail,
} from "@/lib/fleet-portal-supply";
import {
  defaultDocumentTypeForSubmission,
  formatSupplySubject,
  isEditableStatus,
  isRenewalSubmissionType,
  isVehicleRenewalSubmissionType,
  RENEWAL_SUBMISSION_TYPES,
  DRAFT_GUARD_STRINGS,
  fieldId,
  restoreSupplyDraft,
  hasUnsavedDraftChanges,
  shouldConfirmDraftNavigation,
} from "@/lib/fleet-portal-supply";

type ApiEnvelope<T> = {
  data: T;
  meta: { requestId: string; timestamp: string };
};

type DriverDraftInput = Omit<DriverSupplyDraft, "submissionId">;
type VehicleDraftInput = Omit<VehicleSupplyDraft, "submissionId">;

const NEW_DRIVER_INITIAL_FORM: DriverDraftInput = {
  name: "",
  mobile: "",
  email: "",
  professionalDriverLicenseNo: "",
  professionalDriverLicenseExpiry: "",
  taxiDriverRegistrationNo: "",
  taxiDriverRegistrationArea: "",
  taxiDriverRegistrationExpiry: "",
  supportedServiceProductCodes: ["taxi_realtime"],
  preferredVehicleSubmissionId: null,
};

const NEW_VEHICLE_INITIAL_FORM: VehicleDraftInput = {
  plateNo: "",
  licenseType: "taxi",
  brand: "",
  model: "",
  modelYear: 2024,
  seatCount: 5,
  luggageCapacity: 2,
  businessArea: "台北市",
  supportedServiceProductCodes: ["taxi_realtime"],
  airportTransferEligible: false,
  fixedFareAllowed: false,
  currentDriverSubmissionId: null,
  doorCount: 4,
  color: "",
};

const DRIVER_DOC_TYPES = [
  "professional_driver_license",
  "taxi_driver_registration",
  "other",
] as const;
const VEHICLE_DOC_TYPES = [
  "vehicle_registration",
  "insurance_policy",
  "fleet_participation_contract",
  "driver_management_contract",
  "vehicle_management_contract",
  "other",
] as const;

const PRODUCT_OPTIONS = [
  { code: "taxi_realtime", key: "service.realtime" },
  { code: "business_dispatch", key: "service.business" },
  { code: "airport_transfer", key: "service.airport" },
  { code: "insurance_replacement", key: "service.insurance" },
  { code: "travel_partner", key: "service.travel" },
] as const;

// Existing drivers and vehicles may carry formal contract codes that are not
// among the options above. They are shown by name and submitted unchanged.
const SERVICE_PRODUCT_LABEL_KEYS: Record<ServiceProductType, string> = {
  taxi_realtime: "service.realtime",
  taxi_reservation: "service.taxiReservation",
  enterprise_dispatch: "service.enterpriseDispatch",
  credit_card_airport_transfer: "service.creditCardAirportTransfer",
  insurance_replacement_vehicle: "service.insuranceReplacementVehicle",
  travel_agency_transfer: "service.travelAgencyTransfer",
  third_party_forwarded_order: "service.thirdPartyForwardedOrder",
};

const DOCUMENT_LABEL_KEYS: Record<string, string> = {
  professional_driver_license: "supply.document.professional_driver_license",
  taxi_driver_registration: "supply.document.taxi_driver_registration",
  vehicle_registration: "supply.document.vehicle_registration",
  insurance_policy: "supply.document.insurance_policy",
  fleet_participation_contract: "supply.document.fleet_participation_contract",
  driver_management_contract: "supply.document.driver_management_contract",
  vehicle_management_contract: "supply.document.vehicle_management_contract",
  other: "supply.document.other",
};

const REASON_LABEL_KEYS: Record<SupplyReadinessReasonCode, string> = {
  DRIVER_LICENSE_MISSING: "supply.reason.driver_license_missing",
  DRIVER_LICENSE_EXPIRED: "supply.reason.driver_license_expired",
  DRIVER_REGISTRATION_MISSING: "supply.reason.driver_registration_missing",
  DRIVER_REGISTRATION_EXPIRED: "supply.reason.driver_registration_expired",
  VEHICLE_DOCUMENT_MISSING: "supply.reason.vehicle_document_missing",
  INSURANCE_MISSING: "supply.reason.insurance_missing",
  INSURANCE_EXPIRED: "supply.reason.insurance_expired",
  CONTRACT_MISSING: "supply.reason.contract_missing",
  CONTRACT_INACTIVE: "supply.reason.contract_inactive",
  DRIVER_REGISTRY_MISSING: "supply.reason.driver_registry_missing",
  VEHICLE_REGISTRY_MISSING: "supply.reason.vehicle_registry_missing",
  DRIVER_AFFILIATION_MISSING: "supply.reason.driver_affiliation_missing",
  VEHICLE_AFFILIATION_MISSING: "supply.reason.vehicle_affiliation_missing",
  SERVICE_PRODUCT_NOT_SUPPORTED: "supply.reason.service_product_not_supported",
  TRAINING_REQUIRED: "supply.reason.training_required",
  FLEET_PARTNER_INACTIVE: "supply.reason.fleet_partner_inactive",
  MANUALLY_SUSPENDED: "supply.reason.manually_suspended",
};

function sectionGrid() {
  return {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))",
    gap: 16,
  } as const;
}

function formatStatus(status: SupplySubmissionStatus) {
  return status.replace(/_/g, " ");
}

function statusTone(status: SupplySubmissionStatus) {
  switch (status) {
    case "approved":
      return "success";
    case "submitted":
    case "in_review":
      return "info";
    case "needs_revision":
      return "warn";
    case "rejected":
      return "danger";
    default:
      return "neutral";
  }
}

function documentTone(status: SupplyDocumentRecord["reviewStatus"]) {
  switch (status) {
    case "approved":
      return "success";
    case "pending":
      return "info";
    case "expired":
      return "warn";
    default:
      return "danger";
  }
}

function cardLinkStyle(theme: ReturnType<typeof buildFleetTheme>) {
  return {
    color: theme.accent,
    textDecoration: "none",
    fontWeight: 600,
    fontSize: 12,
  };
}

function toCamelCase(key: string) {
  return key.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase());
}

function camelizeDeep<T>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => camelizeDeep(item)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        toCamelCase(key),
        camelizeDeep(item),
      ]),
    ) as T;
  }
  return value as T;
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = fleetMutationHeaders(init ?? {});
  if (!headers.has("content-type"))
    headers.set("content-type", "application/json");
  const response = await fetch(`/control-plane-proxy/${path}`, {
    ...init,
    headers,
  });
  const payload = camelizeDeep<
    | ApiEnvelope<T>
    | {
        error: {
          code?: string;
          message: string;
          details?: Record<string, unknown>;
        };
      }
  >(await response.json());
  if (!response.ok || !("data" in payload)) {
    const error = createFleetDocumentError(
      "error" in payload ? payload.error.message : `HTTP ${response.status}`,
      response.status,
      "error" in payload ? payload.error.code : undefined,
    ) as ReturnType<typeof createFleetDocumentError> & {
      details?: Record<string, unknown>;
    };
    if ("error" in payload && payload.error.details) {
      error.details = payload.error.details;
    }
    throw error;
  }
  return payload.data;
}

function supplyRequestErrorMessage(
  error: unknown,
  t: ReturnType<typeof useTranslation>["t"],
) {
  if (error instanceof Error) {
    const code = (error as { code?: string }).code;
    if (code === "DRIVER_ONBOARDING_EMAIL_INVALID") {
      return t("supply.driverField.emailInvalid");
    }
    if (code === "DRIVER_ONBOARDING_MOBILE_INVALID") {
      return t("supply.driverField.mobileInvalid");
    }
    return error.message;
  }
  return String(error);
}

function FieldInput(
  props: InputHTMLAttributes<HTMLInputElement | HTMLTextAreaElement> & {
    multiline?: boolean;
  },
) {
  const theme = buildFleetTheme();
  const baseStyle = {
    width: "100%",
    boxSizing: "border-box" as const,
    border: `1px solid ${theme.border}`,
    borderRadius: 8,
    padding: "9px 10px",
    background: theme.surface,
    color: theme.text,
    fontSize: 12.5,
    fontFamily: theme.fontFamily,
    // Ensure focus ring is visible against the dark surface (R23 contrast).
    // We use `outline` rather than box-shadow so it respects forced-colors mode.
    outlineOffset: 2,
  };
  if (props.multiline) {
    return (
      <textarea
        {...(props as TextareaHTMLAttributes<HTMLTextAreaElement>)}
        style={{ ...baseStyle, minHeight: 92 }}
      />
    );
  }
  return (
    <input
      {...(props as InputHTMLAttributes<HTMLInputElement>)}
      style={baseStyle}
    />
  );
}

function FieldSelect(
  props: SelectHTMLAttributes<HTMLSelectElement> & {
    options: { value: string; label: string }[];
  },
) {
  const theme = buildFleetTheme();
  return (
    <select
      {...props}
      style={{
        width: "100%",
        boxSizing: "border-box",
        border: `1px solid ${theme.border}`,
        borderRadius: 8,
        padding: "9px 10px",
        background: theme.surface,
        color: theme.text,
        fontSize: 12.5,
        outlineOffset: 2,
      }}
    >
      {props.options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

/**
 * Accessible form field wrapper for supply forms (R23).
 *
 * Unlike the shared `CanvasField` (which renders the label as a sibling of the
 * children, not a wrapping element), this component emits:
 *
 *   <div>
 *     <label htmlFor={id}>…</label>   ← explicit for/id linkage
 *     {children}                      ← must receive the same id
 *     <div role="alert">error</div>   ← live region for screen readers
 *   </div>
 *
 * The wrapping `<label>` with `htmlFor` satisfies WCAG 1.3.1 and 4.1.2
 * for assistive technology that relies on the label/control association.
 */
function FormField({
  id,
  label,
  required,
  error,
  hint,
  children,
}: {
  id: string;
  label: string;
  required?: boolean | undefined;
  error?: string | null | undefined;
  hint?: string | undefined;
  children: ReactNode;
}) {
  const theme = buildFleetTheme();
  return (
    <div style={{ marginBottom: 14 }}>
      <label
        htmlFor={id}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          fontSize: 11.5,
          fontWeight: 600,
          // Use theme.text (not textMuted) for sufficient contrast on dark
          // surface (#E5EAF3 on #141B2B ≈ 15.6:1 — well above WCAG AA 4.5:1).
          color: theme.text,
          marginBottom: 5,
        }}
      >
        {label}
        {required ? (
          <span style={{ color: theme.danger }} aria-hidden="true">
            *
          </span>
        ) : null}
      </label>
      {cloneElement(
        children as ReactElement<InputHTMLAttributes<HTMLInputElement>>,
        {
          required,
          "aria-invalid": error ? true : undefined,
          "aria-describedby": error
            ? `${id}-error`
            : hint
              ? `${id}-hint`
              : undefined,
        },
      )}
      {hint && !error ? (
        <div
          id={`${id}-hint`}
          style={{
            fontSize: 11,
            color: theme.textMuted,
            marginTop: 4,
            lineHeight: 1.35,
          }}
        >
          {hint}
        </div>
      ) : null}
      {error ? (
        <div
          id={`${id}-error`}
          role="alert"
          style={{
            fontSize: 11,
            color: theme.danger,
            marginTop: 4,
            lineHeight: 1.35,
          }}
        >
          {error}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Fires the browser's native beforeunload warning (R25) while the form is
 * dirty, intercepts same-tab in-app links (including the persistent shell
 * navigation), and exposes `confirmLeave()` for programmatic navigation.
 *
 * @param dirty - whether the form has unsaved changes
 * @returns `confirmLeave` — call before a programmatic router.push(); returns
 *          `true` if the user confirmed they want to leave.
 */
function useDraftGuard(dirty: boolean): { confirmLeave: () => boolean } {
  useEffect(() => {
    if (!dirty) return;
    function handleBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault();
      // Modern browsers use `returnValue` for the native dialog. The value
      // shown to the user is browser-controlled; we set it for legacy support.
      e.returnValue = DRAFT_GUARD_STRINGS.beforeUnload;
    }

    function handleDocumentClick(e: MouseEvent) {
      if (
        e.defaultPrevented ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey
      ) {
        return;
      }

      const target = e.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest<HTMLAnchorElement>("a[href]");
      if (
        !anchor ||
        anchor.target ||
        anchor.hasAttribute("download") ||
        anchor.getAttribute("href")?.startsWith("#") ||
        !shouldConfirmDraftNavigation(dirty, window.location.href, anchor.href)
      ) {
        return;
      }

      if (
        !window.confirm(
          `${DRAFT_GUARD_STRINGS.confirmLeaveTitle}\n\n${DRAFT_GUARD_STRINGS.confirmLeaveBody}`,
        )
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    }

    window.addEventListener("beforeunload", handleBeforeUnload);
    document.addEventListener("click", handleDocumentClick, true);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      document.removeEventListener("click", handleDocumentClick, true);
    };
  }, [dirty]);

  function confirmLeave(): boolean {
    if (!dirty) return true;
    return window.confirm(
      `${DRAFT_GUARD_STRINGS.confirmLeaveTitle}\n\n${DRAFT_GUARD_STRINGS.confirmLeaveBody}`,
    );
  }

  return { confirmLeave };
}

function ProductChecklist({
  selected,
  original = [],
  onChange,
}: {
  selected: string[];
  /** Codes on the record being edited; they stay listed after being unchecked. */
  original?: readonly string[] | undefined;
  onChange: (value: string[]) => void;
}) {
  const theme = buildFleetTheme();
  const { t } = useTranslation();
  const listedCodes = new Set<string>(PRODUCT_OPTIONS.map(({ code }) => code));
  const otherCodes = [...new Set([...original, ...selected])].filter(
    (code) => !listedCodes.has(code),
  );
  const options = [
    ...PRODUCT_OPTIONS.map(({ code, key }) => ({ code, label: t(key) })),
    ...otherCodes.map((code) => {
      const key = (SERVICE_PRODUCT_LABEL_KEYS as Record<string, string>)[code];
      return { code, label: key ? t(key) : code };
    }),
  ];
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
      {options.map((option) => {
        const checked = selected.includes(option.code);
        return (
          <label
            key={option.code}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "6px 10px",
              borderRadius: 999,
              border: `1px solid ${checked ? theme.accentBorder : theme.border}`,
              background: checked ? theme.accentBg : theme.surface,
              color: checked ? theme.accent : theme.text,
              fontSize: 12,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={checked}
              onChange={() =>
                onChange(
                  checked
                    ? selected.filter((item) => item !== option.code)
                    : [...selected, option.code],
                )
              }
            />
            {option.label}
          </label>
        );
      })}
    </div>
  );
}

export function SupplyDashboard({ data }: { data: SupplyDashboardView }) {
  const theme = buildFleetTheme();
  const { t } = useTranslation();
  const groups = [
    ["draft", t("supply.dashboard.group.draft")],
    ["review", t("supply.dashboard.group.review")],
    ["revision", t("supply.dashboard.group.revision")],
    ["approved", t("supply.dashboard.group.approved")],
    ["expiring", t("supply.dashboard.group.expiring")],
    ["not_ready", t("supply.dashboard.group.not_ready")],
  ] as const;

  return (
    <div className="fleet-supply-page">
      <CanvasPageHeader
        theme={theme}
        title={t("supply.dashboard.title")}
        subtitle={t("supply.dashboard.subtitle")}
        actions={
          <>
            <Link href="/documents" style={cardLinkStyle(theme)}>
              {t("supply.dashboard.documents")}
            </Link>
            <Link href="/supply/drivers/new" style={cardLinkStyle(theme)}>
              {t("supply.dashboard.addDriver")}
            </Link>
            <Link href="/supply/vehicles/new" style={cardLinkStyle(theme)}>
              {t("supply.dashboard.addVehicle")}
            </Link>
            <Link href="/supply/renewals/new" style={cardLinkStyle(theme)}>
              {t("supply.dashboard.renewSupply")}
            </Link>
          </>
        }
      />
      <div
        style={{
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        {data.source === "fallback" ? (
          <CanvasBanner
            theme={theme}
            tone="info"
            icon="info"
            body={t("supply.dashboard.fallback")}
          />
        ) : null}
        <div style={sectionGrid()}>
          {groups.map(([key, label]) => {
            const items = data.groups[key];
            return (
              <CanvasCard
                key={key}
                theme={theme}
                title={
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    {label}
                    <CanvasPill theme={theme} tone="neutral">
                      {items.length}
                    </CanvasPill>
                  </span>
                }
              >
                {items.length === 0 ? (
                  <CanvasEmptyState
                    theme={theme}
                    title={t("supply.empty.none")}
                    body={t("supply.dashboard.empty")}
                  />
                ) : (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
                    {items.map((item) => (
                      <div
                        key={item.id}
                        style={{
                          border: `1px solid ${theme.border}`,
                          borderRadius: 10,
                          padding: 12,
                          background: theme.surfaceLo,
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            justifyContent: "space-between",
                          }}
                        >
                          <div style={{ fontWeight: 600 }}>{item.title}</div>
                          {item.status ? (
                            <CanvasPill
                              theme={theme}
                              tone={statusTone(item.status)}
                              dot
                            >
                              {formatStatus(item.status)}
                            </CanvasPill>
                          ) : null}
                        </div>
                        <div
                          style={{
                            fontSize: 11.5,
                            color: theme.textMuted,
                            marginTop: 4,
                          }}
                        >
                          {item.subtitle}
                        </div>
                        {item.reasons?.length ? (
                          <div
                            style={{
                              display: "flex",
                              flexWrap: "wrap",
                              gap: 6,
                              marginTop: 8,
                            }}
                          >
                            {item.reasons.map((reason) => (
                              <CanvasPill
                                key={reason}
                                theme={theme}
                                tone="warn"
                              >
                                {t(REASON_LABEL_KEYS[reason])}
                              </CanvasPill>
                            ))}
                          </div>
                        ) : null}
                        <div style={{ marginTop: 10 }}>
                          <Link href={item.href} style={cardLinkStyle(theme)}>
                            {t("supply.action.open")}
                          </Link>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CanvasCard>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function SupplySubmissionList({
  rows,
  source,
}: {
  rows: SupplySubmissionDetail[];
  source: "live" | "fallback";
}) {
  const theme = buildFleetTheme();
  const { t } = useTranslation();
  return (
    <>
      <CanvasPageHeader
        theme={theme}
        title={t("supply.submissions.title")}
        subtitle={t("supply.submissions.subtitle")}
        actions={
          <>
            <Link href="/supply/renewals/new" style={cardLinkStyle(theme)}>
              {t("supply.dashboard.renewSupply")}
            </Link>
            <Link href="/supply" style={cardLinkStyle(theme)}>
              {t("supply.action.backDashboard")}
            </Link>
          </>
        }
      />
      <div style={{ padding: 24 }}>
        {source === "fallback" ? (
          <CanvasBanner
            theme={theme}
            tone="info"
            icon="info"
            body={t("supply.submissions.fallback")}
          />
        ) : null}
        <CanvasCard theme={theme} title={t("supply.submissions.all")}>
          <div style={{ overflowX: "auto" }}>
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                fontSize: 12.5,
              }}
            >
              <thead>
                <tr style={{ textAlign: "left", color: theme.textMuted }}>
                  <th style={{ padding: "0 0 10px" }}>
                    {t("supply.table.subject")}
                  </th>
                  <th style={{ padding: "0 0 10px" }}>
                    {t("supply.table.type")}
                  </th>
                  <th style={{ padding: "0 0 10px" }}>{t("table.status")}</th>
                  <th style={{ padding: "0 0 10px" }}>
                    {t("supply.table.revision")}
                  </th>
                  <th style={{ padding: "0 0 10px" }}>
                    {t("supply.table.reviewerNote")}
                  </th>
                  <th style={{ padding: "0 0 10px" }}>{t("table.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((detail) => {
                  const subject = formatSupplySubject(detail);
                  return (
                    <tr
                      key={detail.submission.submissionId}
                      style={{ borderTop: `1px solid ${theme.border}` }}
                    >
                      <td style={{ padding: "12px 0" }}>
                        <div style={{ fontWeight: 600 }}>{subject.title}</div>
                        <div style={{ fontSize: 11, color: theme.textMuted }}>
                          {subject.subtitle}
                        </div>
                      </td>
                      <td style={{ padding: "12px 0" }}>
                        {detail.submission.submissionType}
                      </td>
                      <td style={{ padding: "12px 0" }}>
                        <CanvasPill
                          theme={theme}
                          tone={statusTone(detail.submission.status)}
                          dot
                        >
                          {formatStatus(detail.submission.status)}
                        </CanvasPill>
                      </td>
                      <td
                        style={{
                          padding: "12px 0",
                          fontFamily: theme.monoFamily,
                        }}
                      >
                        {t("supply.revision", {
                          value: detail.submission.revisionNo,
                        })}
                      </td>
                      <td style={{ padding: "12px 0" }}>
                        {detail.submission.reviewComment || "—"}
                      </td>
                      <td style={{ padding: "12px 0" }}>
                        <Link
                          href={`/supply/submissions/${detail.submission.submissionId}`}
                          style={cardLinkStyle(theme)}
                        >
                          {t("supply.action.detail")}
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </CanvasCard>
      </div>
    </>
  );
}

export function SupplyDocumentsBoard({ data }: { data: SupplyDocumentsView }) {
  const theme = buildFleetTheme();
  const { t } = useTranslation();
  return (
    <>
      <CanvasPageHeader
        theme={theme}
        title={t("documents.title")}
        subtitle={t("supply.documents.subtitle")}
      />
      <div
        style={{
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <CanvasBanner
          theme={theme}
          tone="info"
          icon="info"
          title={t("supply.documents.uploadFlowTitle")}
          body={t("supply.documents.uploadFlowBody")}
        />
        {data.source === "fallback" ? (
          <CanvasBanner
            theme={theme}
            tone="warn"
            icon="warn"
            body={t("supply.documents.fallback")}
          />
        ) : null}
        <CanvasCard theme={theme} title={t("supply.documents.list")}>
          <div style={{ overflowX: "auto" }}>
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                fontSize: 12.5,
              }}
            >
              <thead>
                <tr style={{ textAlign: "left", color: theme.textMuted }}>
                  <th style={{ padding: "0 0 10px" }}>
                    {t("supply.table.documentType")}
                  </th>
                  <th style={{ padding: "0 0 10px" }}>
                    {t("supply.table.fileName")}
                  </th>
                  <th style={{ padding: "0 0 10px" }}>
                    {t("supply.table.subject")}
                  </th>
                  <th style={{ padding: "0 0 10px" }}>
                    {t("supply.table.effectiveWindow")}
                  </th>
                  <th style={{ padding: "0 0 10px" }}>
                    {t("supply.table.reviewStatus")}
                  </th>
                  <th style={{ padding: "0 0 10px" }}>
                    {t("nav.supplySubmissions")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row) => (
                  <tr
                    key={row.documentId}
                    style={{ borderTop: `1px solid ${theme.border}` }}
                  >
                    <td style={{ padding: "12px 0" }}>
                      {t(
                        DOCUMENT_LABEL_KEYS[row.documentType] ??
                          row.documentType,
                      )}
                    </td>
                    <td
                      style={{
                        padding: "12px 0",
                        fontFamily: theme.monoFamily,
                      }}
                    >
                      {row.originalFileName}
                    </td>
                    <td style={{ padding: "12px 0" }}>
                      <div style={{ fontWeight: 600 }}>{row.subject.title}</div>
                      <div style={{ fontSize: 11, color: theme.textMuted }}>
                        {row.subject.subtitle}
                      </div>
                    </td>
                    <td style={{ padding: "12px 0" }}>
                      {row.effectiveFrom || "—"} → {row.effectiveUntil || "—"}
                    </td>
                    <td style={{ padding: "12px 0" }}>
                      <CanvasPill
                        theme={theme}
                        tone={documentTone(row.reviewStatus)}
                        dot
                      >
                        {row.reviewStatus}
                      </CanvasPill>
                    </td>
                    <td style={{ padding: "12px 0" }}>
                      <Link
                        href={`/supply/submissions/${row.submissionId}`}
                        style={cardLinkStyle(theme)}
                      >
                        {t("supply.action.openSubmission")}
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </CanvasCard>
      </div>
    </>
  );
}

function restoreDriverOnboardingDraft(
  raw: string | null,
  initial: DriverDraftInput,
): DriverDraftInput {
  if (!raw) return initial;
  try {
    const saved: unknown = JSON.parse(raw);
    // Drafts saved before onboarding email was added still have valid input.
    // Only migrate the absent optional field; validate every other field below.
    if (
      saved &&
      typeof saved === "object" &&
      !Array.isArray(saved) &&
      !Object.hasOwn(saved, "email")
    ) {
      raw = JSON.stringify({ ...saved, email: "" });
    }
  } catch {
    return initial;
  }
  return restoreSupplyDraft(raw, initial);
}

// In-memory fallback retains drafts across SPA history navigation when storage is unavailable.
const supplyDraftMemory = new Map<string, string>();
function useSupplyDraft<T extends object>(
  key: string,
  initial: T,
  restoreDraft: (raw: string | null, initial: T) => T = restoreSupplyDraft,
) {
  const [form, updateForm] = useState(initial);
  const current = useRef(initial);
  const [restoreVersion, setRestoreVersion] = useState(0);
  useEffect(() => {
    function restore() {
      let raw = supplyDraftMemory.get(key) ?? null;
      try {
        // This document's latest edit wins even if a previous storage write failed.
        raw ??= window.sessionStorage.getItem(key);
      } catch {
        /* Memory fallback. */
      }
      current.current = restoreDraft(raw, initial);
      updateForm(current.current);
      setRestoreVersion((version) => version + 1);
    }
    restore();
    // BFCache restores a document without remounting React. Reapply the saved
    // draft when it becomes visible again, including after successful creation.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) restore();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [key, initial, restoreDraft]);
  const setForm: Dispatch<SetStateAction<T>> = (next) => {
    const value =
      typeof next === "function"
        ? (next as (value: T) => T)(current.current)
        : next;
    current.current = value;
    const raw = JSON.stringify(value);
    supplyDraftMemory.set(key, raw);
    try {
      window.sessionStorage.setItem(key, raw);
    } catch {
      /* beforeunload still protects reload. */
    }
    updateForm(value);
  };
  const clearDraft = () => {
    current.current = initial;
    updateForm(initial);
    // Retain an empty snapshot so failed removal cannot resurrect old input.
    supplyDraftMemory.set(key, JSON.stringify(initial));
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      /* Storage unavailable. */
    }
  };
  return { form, setForm, clearDraft, restoreVersion };
}

export function NewDriverSubmissionForm({
  draftScope,
}: {
  draftScope: string;
}) {
  const router = useRouter();
  const theme = buildFleetTheme();
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { form, setForm, clearDraft, restoreVersion } = useSupplyDraft(
    `supply-draft:v1:${draftScope}:driver`,
    NEW_DRIVER_INITIAL_FORM,
    restoreDriverOnboardingDraft,
  );

  // Every edited value is protected, including optional fields and product choices (R25).
  const dirty = hasUnsavedDraftChanges(form, NEW_DRIVER_INITIAL_FORM);

  const { confirmLeave } = useDraftGuard(dirty);

  async function onCreate() {
    setSaving(true);
    setError(null);
    try {
      const created = await apiRequest<SupplySubmissionDetail>(
        "fleet-partner/supply-submissions/drivers",
        { method: "POST", body: JSON.stringify(form) },
      );
      // Clear only after the API accepts creation. Reset fields as well so a
      // cached form can protect subsequent edits after browser Back.
      clearDraft();
      router.push(`/supply/submissions/${created.submission.submissionId}`);
      router.refresh();
    } catch (err) {
      setError(supplyRequestErrorMessage(err, t));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fleet-supply-page">
      <CanvasPageHeader
        theme={theme}
        title={t("supply.driverNew.title")}
        subtitle={t("supply.driverNew.subtitle")}
        actions={
          <button
            type="button"
            onClick={() => {
              if (confirmLeave()) router.back();
            }}
            style={{
              background: "transparent",
              border: "none",
              color: theme.accent,
              fontWeight: 600,
              fontSize: 12,
              cursor: "pointer",
              padding: 0,
            }}
          >
            {t("supply.action.backDashboard")}
          </button>
        }
      />
      <div style={{ padding: 24 }}>
        <DraftFormFrame
          key={restoreVersion}
          ready={restoreVersion > 0}
          title={t("supply.driverNew.cardTitle")}
          error={error}
          saving={saving}
          onSave={onCreate}
          saveLabel={t("supply.action.createDraft")}
        >
          <DriverDraftFields
            form={form}
            setForm={setForm}
            formKey="new-driver"
            showOnboardingEmail
          />
        </DraftFormFrame>
      </div>
    </div>
  );
}

export function NewVehicleSubmissionForm({
  draftScope,
}: {
  draftScope: string;
}) {
  const router = useRouter();
  const theme = buildFleetTheme();
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plateExistsRenewalPlate, setPlateExistsRenewalPlate] = useState<
    string | null
  >(null);
  const { form, setForm, clearDraft, restoreVersion } = useSupplyDraft(
    `supply-draft:v1:${draftScope}:vehicle`,
    NEW_VEHICLE_INITIAL_FORM,
  );

  // Every edited value is protected, including optional fields and product choices (R25).
  const dirty = hasUnsavedDraftChanges(form, NEW_VEHICLE_INITIAL_FORM);

  const { confirmLeave } = useDraftGuard(dirty);

  async function onCreate() {
    setSaving(true);
    setError(null);
    setPlateExistsRenewalPlate(null);
    try {
      const created = await apiRequest<SupplySubmissionDetail>(
        "fleet-partner/supply-submissions/vehicles",
        { method: "POST", body: JSON.stringify(form) },
      );
      // Clear only after the API accepts creation. Reset fields as well so a
      // cached form can protect subsequent edits after browser Back.
      clearDraft();
      router.push(`/supply/submissions/${created.submission.submissionId}`);
      router.refresh();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        code === "PLATE_ALREADY_EXISTS" ||
        msg.includes("already registered")
      ) {
        setPlateExistsRenewalPlate(form.plateNo.trim().toUpperCase());
      }
      setError(msg);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fleet-supply-page">
      <CanvasPageHeader
        theme={theme}
        title={t("supply.vehicleNew.title")}
        subtitle={t("supply.vehicleNew.subtitle")}
        actions={
          <>
            <Link href="/supply/renewals/new" style={cardLinkStyle(theme)}>
              {t("supply.dashboard.renewSupply")}
            </Link>
            <button
              type="button"
              onClick={() => {
                if (confirmLeave()) router.back();
              }}
              style={{
                background: "transparent",
                border: "none",
                color: theme.accent,
                fontWeight: 600,
                fontSize: 12,
                cursor: "pointer",
                padding: 0,
              }}
            >
              {t("supply.action.backDashboard")}
            </button>
          </>
        }
      />
      <div
        style={{
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        {plateExistsRenewalPlate ? (
          <div
            role="region"
            aria-label={t("supply.vehicleNew.plateExistsRenewalTitle")}
            style={{ display: "flex", flexDirection: "column", gap: 8 }}
          >
            <CanvasBanner
              theme={theme}
              tone="warn"
              icon="warn"
              title={t("supply.vehicleNew.plateExistsRenewalTitle")}
              body={t("supply.vehicleNew.plateExistsRenewalBody")}
            />
            <div>
              <Link
                href={`/supply/renewals/new?plateNo=${encodeURIComponent(plateExistsRenewalPlate)}`}
                style={cardLinkStyle(theme)}
              >
                {t("supply.vehicleNew.plateExistsRenewalAction")} (
                {plateExistsRenewalPlate})
              </Link>
            </div>
          </div>
        ) : null}
        <DraftFormFrame
          key={restoreVersion}
          ready={restoreVersion > 0}
          title={t("supply.vehicleNew.cardTitle")}
          error={error}
          saving={saving}
          onSave={onCreate}
          saveLabel={t("supply.action.createDraft")}
        >
          <VehicleDraftFields
            form={form}
            setForm={setForm}
            formKey="new-vehicle"
          />
        </DraftFormFrame>
      </div>
    </div>
  );
}

function mapTargetVehicleToForm(
  vehicle: FleetSupplyRenewalTargetVehicle | undefined,
): VehicleDraftInput {
  if (!vehicle) {
    return { ...NEW_VEHICLE_INITIAL_FORM };
  }
  return {
    plateNo: vehicle.plateNo,
    licenseType: vehicle.licenseType || "taxi",
    brand: vehicle.brand ?? "",
    model: vehicle.model ?? "",
    modelYear: vehicle.modelYear ?? 2024,
    seatCount: vehicle.seatCount ?? 4,
    luggageCapacity: vehicle.luggageCapacity ?? 2,
    businessArea: vehicle.businessArea || "台北市",
    supportedServiceProductCodes: vehicle.supportedServiceProductCodes?.length
      ? [...vehicle.supportedServiceProductCodes]
      : ["taxi_realtime"],
    airportTransferEligible: Boolean(vehicle.airportTransferEligible),
    fixedFareAllowed: Boolean(vehicle.fixedFareAllowed),
    currentDriverSubmissionId: null,
    doorCount: vehicle.doorCount ?? 4,
    color: vehicle.color ?? "White",
  };
}

function mapTargetDriverToForm(
  driver: FleetSupplyRenewalTargetDriver | undefined,
): DriverDraftInput {
  if (!driver) {
    return { ...NEW_DRIVER_INITIAL_FORM };
  }
  return {
    name: driver.name,
    mobile: driver.mobile || "0912345678",
    professionalDriverLicenseNo: driver.professionalDriverLicenseNo || "",
    professionalDriverLicenseExpiry:
      driver.professionalDriverLicenseExpiry || "",
    taxiDriverRegistrationNo: driver.taxiDriverRegistrationNo || "",
    taxiDriverRegistrationArea: driver.taxiDriverRegistrationArea || "台北市",
    taxiDriverRegistrationExpiry: driver.taxiDriverRegistrationExpiry || "",
    supportedServiceProductCodes: driver.supportedServiceProductCodes?.length
      ? [...driver.supportedServiceProductCodes]
      : ["taxi_realtime"],
    preferredVehicleSubmissionId: null,
  };
}

function buildRenewalCreateIdempotencyKey(
  draftScope: string,
  submissionType: SupplyRenewalSubmissionType,
  targetId: string,
  payloadJson: string,
): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const input = `${draftScope}|${submissionType}|${targetId}|${payloadJson}`;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  const safeScope =
    draftScope.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32) || "fleet";
  const safeTarget =
    targetId.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32) || "target";
  return `supply-renewal-${safeScope}-${submissionType}-${safeTarget}-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function NewSupplyRenewalForm({
  draftScope,
  initialTargets,
  source = "live",
  initialSubmissionType = "insurance_update",
  initialVehicleId,
  initialDriverId,
  initialPlateNo,
}: {
  draftScope: string;
  initialTargets: FleetSupplyRenewalTargetsResponse;
  source?: "live" | "fallback" | undefined;
  initialSubmissionType?: SupplyRenewalSubmissionType | undefined;
  initialVehicleId?: string | undefined;
  initialDriverId?: string | undefined;
  initialPlateNo?: string | undefined;
}) {
  const router = useRouter();
  const theme = buildFleetTheme();
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [existingSubmissionId, setExistingSubmissionId] = useState<
    string | null
  >(null);

  const normalizedInitialType: SupplyRenewalSubmissionType =
    RENEWAL_SUBMISSION_TYPES.includes(initialSubmissionType)
      ? initialSubmissionType
      : "insurance_update";

  const matchedVehicleByPlate = initialPlateNo
    ? initialTargets.vehicles.find(
        (v) =>
          v.plateNo.trim().toUpperCase() ===
          initialPlateNo.trim().toUpperCase(),
      )
    : undefined;
  const defaultVehicleId =
    initialVehicleId ??
    matchedVehicleByPlate?.vehicleId ??
    initialTargets.vehicles[0]?.vehicleId ??
    "";
  const defaultDriverId =
    initialDriverId ?? initialTargets.drivers[0]?.driverId ?? "";

  const [submissionType, setSubmissionType] =
    useState<SupplyRenewalSubmissionType>(normalizedInitialType);
  const [selectedVehicleId, setSelectedVehicleId] =
    useState<string>(defaultVehicleId);
  const [selectedDriverId, setSelectedDriverId] =
    useState<string>(defaultDriverId);

  const selectedVehicle = useMemo(
    () =>
      initialTargets.vehicles.find((v) => v.vehicleId === selectedVehicleId) ??
      initialTargets.vehicles[0],
    [initialTargets.vehicles, selectedVehicleId],
  );
  const selectedDriver = useMemo(
    () =>
      initialTargets.drivers.find((d) => d.driverId === selectedDriverId) ??
      initialTargets.drivers[0],
    [initialTargets.drivers, selectedDriverId],
  );

  const initialVehicleForm = useMemo(
    () => mapTargetVehicleToForm(selectedVehicle),
    [selectedVehicle],
  );
  const initialDriverForm = useMemo(
    () => mapTargetDriverToForm(selectedDriver),
    [selectedDriver],
  );

  const [vehicleForm, setVehicleForm] =
    useState<VehicleDraftInput>(initialVehicleForm);
  const [driverForm, setDriverForm] =
    useState<DriverDraftInput>(initialDriverForm);

  useEffect(() => {
    setVehicleForm(mapTargetVehicleToForm(selectedVehicle));
  }, [selectedVehicle]);

  useEffect(() => {
    setDriverForm(mapTargetDriverToForm(selectedDriver));
  }, [selectedDriver]);

  const isDriverRenewal = submissionType === "profile_correction";
  const dirty = isDriverRenewal
    ? hasUnsavedDraftChanges(driverForm, initialDriverForm)
    : hasUnsavedDraftChanges(vehicleForm, initialVehicleForm);
  const { confirmLeave } = useDraftGuard(dirty);

  async function onCreate() {
    setSaving(true);
    setError(null);
    setExistingSubmissionId(null);
    try {
      const targetId = isDriverRenewal
        ? (selectedDriver?.driverId ?? selectedDriverId)
        : (selectedVehicle?.vehicleId ?? selectedVehicleId);
      const payload = isDriverRenewal
        ? {
            submissionType,
            subjectDriverId: targetId,
            driverDraft: driverForm,
          }
        : {
            submissionType,
            subjectVehicleId: targetId,
            vehicleDraft: {
              ...vehicleForm,
              plateNo: selectedVehicle?.plateNo ?? vehicleForm.plateNo,
            },
          };
      const bodyJson = JSON.stringify(payload);
      const idempotencyKey = buildRenewalCreateIdempotencyKey(
        draftScope,
        submissionType,
        targetId,
        bodyJson,
      );
      const created = await apiRequest<SupplySubmissionDetail>(
        "fleet-partner/supply-submissions/renewals",
        {
          method: "POST",
          headers: {
            "idempotency-key": idempotencyKey,
          },
          body: bodyJson,
        },
      );
      router.push(`/supply/submissions/${created.submission.submissionId}`);
      router.refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errWithMeta = err as {
        code?: string;
        details?: { existingSubmissionId?: unknown };
      };
      const detailExistingId =
        typeof errWithMeta?.details?.existingSubmissionId === "string" &&
        errWithMeta.details.existingSubmissionId.trim().length > 0
          ? errWithMeta.details.existingSubmissionId.trim()
          : null;
      if (
        errWithMeta?.code === "ACTIVE_RENEWAL_SUBMISSION_EXISTS" &&
        detailExistingId
      ) {
        setExistingSubmissionId(detailExistingId);
        router.push(`/supply/submissions/${detailExistingId}`);
      }
      setError(msg);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fleet-supply-page">
      <CanvasPageHeader
        theme={theme}
        title={t("supply.renewalNew.title")}
        subtitle={t("supply.renewalNew.subtitle")}
        actions={
          <button
            type="button"
            onClick={() => {
              if (confirmLeave()) router.push("/supply");
            }}
            style={{
              background: "transparent",
              border: "none",
              color: theme.accent,
              fontWeight: 600,
              fontSize: 12,
              cursor: "pointer",
              padding: 0,
            }}
          >
            {t("supply.action.backDashboard")}
          </button>
        }
      />
      <div
        style={{
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        {source === "fallback" ? (
          <CanvasBanner
            theme={theme}
            tone="info"
            icon="info"
            body={t("supply.renewalNew.fallback")}
          />
        ) : null}
        <CanvasBanner
          theme={theme}
          tone="info"
          icon="info"
          body={t("supply.renewal.requiredDocsHint")}
        />
        {existingSubmissionId ? (
          <div>
            <Link
              href={`/supply/submissions/${existingSubmissionId}`}
              style={cardLinkStyle(theme)}
            >
              {t("supply.action.openSubmission")} ({existingSubmissionId})
            </Link>
          </div>
        ) : null}
        <DraftFormFrame
          ready={true}
          title={t("supply.renewalNew.cardTitle")}
          error={error}
          saving={saving}
          onSave={onCreate}
          saveLabel={t("supply.action.createDraft")}
        >
          <div style={sectionGrid()}>
            <FormField
              id={fieldId("new-renewal", "submissionType")}
              label={t("supply.renewal.typeLabel")}
              required
            >
              <FieldSelect
                id={fieldId("new-renewal", "submissionType")}
                value={submissionType}
                onChange={(e) =>
                  setSubmissionType(
                    e.currentTarget.value as SupplyRenewalSubmissionType,
                  )
                }
                options={RENEWAL_SUBMISSION_TYPES.map((typeCode) => ({
                  value: typeCode,
                  label: t(`supply.renewal.type.${typeCode}`),
                }))}
              />
            </FormField>
            {isDriverRenewal ? (
              <FormField
                id={fieldId("new-renewal", "subjectDriverId")}
                label={t("supply.renewal.targetDriverLabel")}
                required
              >
                <FieldSelect
                  id={fieldId("new-renewal", "subjectDriverId")}
                  value={selectedDriver?.driverId ?? selectedDriverId}
                  onChange={(e) => setSelectedDriverId(e.currentTarget.value)}
                  options={
                    initialTargets.drivers.length > 0
                      ? initialTargets.drivers.map((d) => ({
                          value: d.driverId,
                          label: `${d.name} · ${d.professionalDriverLicenseNo || d.driverId} (${d.driverId})`,
                        }))
                      : [
                          {
                            value: "",
                            label: t("supply.renewal.selectDriverPlaceholder"),
                          },
                        ]
                  }
                />
              </FormField>
            ) : (
              <FormField
                id={fieldId("new-renewal", "subjectVehicleId")}
                label={t("supply.renewal.targetVehicleLabel")}
                required
              >
                <FieldSelect
                  id={fieldId("new-renewal", "subjectVehicleId")}
                  value={selectedVehicle?.vehicleId ?? selectedVehicleId}
                  onChange={(e) => setSelectedVehicleId(e.currentTarget.value)}
                  options={
                    initialTargets.vehicles.length > 0
                      ? initialTargets.vehicles.map((v) => ({
                          value: v.vehicleId,
                          label: `${v.plateNo} · ${[v.brand, v.model].filter(Boolean).join(" ") || v.businessArea} (${v.vehicleId})`,
                        }))
                      : [
                          {
                            value: "",
                            label: t("supply.renewal.selectVehiclePlaceholder"),
                          },
                        ]
                  }
                />
              </FormField>
            )}
          </div>
          {isDriverRenewal && selectedDriver ? (
            <div
              style={{
                border: `1px solid ${theme.border}`,
                borderRadius: 8,
                padding: 12,
                marginBottom: 14,
                background: theme.surfaceLo,
                fontSize: 12,
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: 6 }}>
                {t("supply.renewal.currentCanonicalSummary")} (
                {selectedDriver.driverId})
              </div>
              <div style={{ color: theme.textMuted }}>
                {t("supply.driverField.licenseExpiry")}:{" "}
                {selectedDriver.professionalDriverLicenseExpiry || "—"} ·{" "}
                {t("supply.driverField.registrationExpiry")}:{" "}
                {selectedDriver.taxiDriverRegistrationExpiry || "—"}
              </div>
              {selectedDriver.reasonCodes.length > 0 ? (
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 6,
                    marginTop: 8,
                  }}
                >
                  {selectedDriver.reasonCodes.map((reason) => (
                    <CanvasPill key={reason} theme={theme} tone="warn">
                      {t(REASON_LABEL_KEYS[reason])}
                    </CanvasPill>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {!isDriverRenewal && selectedVehicle ? (
            <div
              style={{
                border: `1px solid ${theme.border}`,
                borderRadius: 8,
                padding: 12,
                marginBottom: 14,
                background: theme.surfaceLo,
                fontSize: 12,
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: 6 }}>
                {t("supply.renewal.currentCanonicalSummary")} (
                {selectedVehicle.vehicleId} · {selectedVehicle.plateNo})
              </div>
              <div style={{ color: theme.textMuted }}>
                Policy: {selectedVehicle.activePolicyId || "—"} (
                {selectedVehicle.activePolicyStatus || "—"} ·{" "}
                {selectedVehicle.activePolicyEndAt?.slice(0, 10) || "—"}) ·
                Contract: {selectedVehicle.activeContractId || "—"} (
                {selectedVehicle.activeContractStatus || "—"} ·{" "}
                {selectedVehicle.activeContractEndAt?.slice(0, 10) || "—"})
              </div>
              {selectedVehicle.reasonCodes.length > 0 ? (
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 6,
                    marginTop: 8,
                  }}
                >
                  {selectedVehicle.reasonCodes.map((reason) => (
                    <CanvasPill key={reason} theme={theme} tone="warn">
                      {t(REASON_LABEL_KEYS[reason])}
                    </CanvasPill>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {isDriverRenewal ? (
            <DriverDraftFields
              form={driverForm}
              setForm={setDriverForm}
              formKey="new-renewal-driver"
              originalProductCodes={
                initialDriverForm.supportedServiceProductCodes
              }
            />
          ) : (
            <VehicleDraftFields
              form={vehicleForm}
              setForm={setVehicleForm}
              formKey="new-renewal-vehicle"
              originalProductCodes={
                initialVehicleForm.supportedServiceProductCodes
              }
              plateReadOnly
            />
          )}
        </DraftFormFrame>
      </div>
    </div>
  );
}

function SupplyPrimaryAction(props: ComponentProps<typeof ActionButton>) {
  return (
    <div
      className="fleet-supply-primary"
      style={{ color: props.theme?.invert }}
    >
      <ActionButton {...props} variant="primary" />
    </div>
  );
}

function DraftFormFrame({
  title,
  error,
  saving,
  ready,
  onSave,
  saveLabel,
  children,
}: {
  title: string;
  error: string | null;
  saving: boolean;
  ready: boolean;
  onSave: () => void;
  saveLabel: string;
  children: ReactNode;
}) {
  const theme = buildFleetTheme();
  const { t } = useTranslation();
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!saving) onSave();
      }}
      aria-busy={saving}
      className="fleet-supply-layout"
    >
      <fieldset disabled={!ready || saving} style={{ display: "contents" }}>
        <CanvasCard theme={theme} title={title}>
          {children}
        </CanvasCard>
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <CanvasCard theme={theme} title={t("supply.draft.tipTitle")}>
            <div
              style={{ fontSize: 12, lineHeight: 1.5, color: theme.textMuted }}
            >
              {t("supply.draft.tipBody")}
            </div>
          </CanvasCard>
          {error ? (
            <div role="alert" aria-live="assertive">
              <CanvasBanner
                theme={theme}
                tone="danger"
                icon="warn"
                body={error}
              />
            </div>
          ) : null}
          <SupplyPrimaryAction
            theme={theme}
            label={saveLabel}
            helper={t("supply.draft.saveHelper")}
            busy={saving}
            type="submit"
          />
        </div>
      </fieldset>
    </form>
  );
}

// Read event values in the handler. React can run the updater after
// currentTarget has been cleared, so only close over the draft values.
function createDraftUpdater<T extends object>(
  setForm: Dispatch<SetStateAction<T>>,
) {
  return (fields: Partial<T>) =>
    setForm((current) => ({ ...current, ...fields }));
}

function DriverDraftFields({
  form,
  setForm,
  formKey = "detail",
  originalProductCodes,
  showOnboardingEmail = false,
  emailReadOnly = false,
}: {
  form: DriverDraftInput;
  setForm: Dispatch<SetStateAction<DriverDraftInput>>;
  /** Unique key for this form instance; used as prefix for stable field IDs (R23). */
  formKey?: string;
  originalProductCodes?: readonly string[] | undefined;
  showOnboardingEmail?: boolean;
  emailReadOnly?: boolean;
}) {
  const { t } = useTranslation();
  const theme = buildFleetTheme();
  const fid = (field: string) => fieldId(formKey, field);
  const updateDraft = createDraftUpdater(setForm);
  return (
    <>
      <div style={sectionGrid()}>
        <FormField
          id={fid("name")}
          label={t("supply.driverField.name")}
          required
        >
          <FieldInput
            id={fid("name")}
            value={form.name}
            autoComplete="name"
            inputMode="text"
            onChange={(e) => updateDraft({ name: e.currentTarget.value })}
          />
        </FormField>
        <FormField
          id={fid("mobile")}
          label={t("supply.driverField.mobile")}
          required
        >
          <FieldInput
            id={fid("mobile")}
            value={form.mobile}
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            onChange={(e) => updateDraft({ mobile: e.currentTarget.value })}
          />
        </FormField>
        {showOnboardingEmail ? (
          <FormField
            id={fid("email")}
            label={t("supply.driverField.email")}
            hint={t("supply.driverField.emailHint")}
          >
            <FieldInput
              id={fid("email")}
              type="email"
              autoComplete="email"
              maxLength={254}
              readOnly={emailReadOnly}
              value={form.email ?? ""}
              onChange={(e) => updateDraft({ email: e.currentTarget.value })}
            />
          </FormField>
        ) : null}
        <FormField
          id={fid("licenseNo")}
          label={t("supply.driverField.licenseNo")}
          required
        >
          <FieldInput
            id={fid("licenseNo")}
            value={form.professionalDriverLicenseNo}
            inputMode="text"
            autoComplete="off"
            onChange={(e) =>
              updateDraft({
                professionalDriverLicenseNo: e.currentTarget.value,
              })
            }
          />
        </FormField>
        <FormField
          id={fid("licenseExpiry")}
          label={t("supply.driverField.licenseExpiry")}
          required
        >
          <FieldInput
            id={fid("licenseExpiry")}
            type="date"
            value={form.professionalDriverLicenseExpiry}
            onChange={(e) => {
              const nextValue = e.currentTarget.value;
              updateDraft({ professionalDriverLicenseExpiry: nextValue });
            }}
          />
        </FormField>
        <FormField
          id={fid("registrationNo")}
          label={t("supply.driverField.registrationNo")}
          required
        >
          <FieldInput
            id={fid("registrationNo")}
            value={form.taxiDriverRegistrationNo}
            inputMode="text"
            autoComplete="off"
            onChange={(e) =>
              updateDraft({ taxiDriverRegistrationNo: e.currentTarget.value })
            }
          />
        </FormField>
        <FormField
          id={fid("registrationArea")}
          label={t("supply.driverField.registrationArea")}
          required
        >
          <FieldInput
            id={fid("registrationArea")}
            value={form.taxiDriverRegistrationArea}
            inputMode="text"
            autoComplete="address-level2"
            onChange={(e) =>
              updateDraft({ taxiDriverRegistrationArea: e.currentTarget.value })
            }
          />
        </FormField>
        <FormField
          id={fid("registrationExpiry")}
          label={t("supply.driverField.registrationExpiry")}
          required
        >
          <FieldInput
            id={fid("registrationExpiry")}
            type="date"
            value={form.taxiDriverRegistrationExpiry}
            onChange={(e) => {
              const nextValue = e.currentTarget.value;
              updateDraft({ taxiDriverRegistrationExpiry: nextValue });
            }}
          />
        </FormField>
        <FormField
          id={fid("preferredVehicle")}
          label={t("supply.driverField.preferredVehicleSubmissionId")}
        >
          <FieldInput
            id={fid("preferredVehicle")}
            value={form.preferredVehicleSubmissionId ?? ""}
            inputMode="text"
            autoComplete="off"
            onChange={(e) =>
              updateDraft({
                preferredVehicleSubmissionId: e.currentTarget.value || null,
              })
            }
          />
        </FormField>
      </div>
      {/* ProductChecklist renders its own <label> wrapping each <input type="checkbox">,
          so implicit association works correctly here. The group label is announced via
          the role="group" + aria-labelledby pattern below (R23). */}
      <div
        role="group"
        aria-labelledby={fid("products-label")}
        style={{ marginBottom: 14 }}
      >
        <div
          id={fid("products-label")}
          style={{
            fontSize: 11.5,
            fontWeight: 600,
            color: "inherit",
            marginBottom: 5,
          }}
        >
          {t("supply.field.supportedProducts")}
          <span aria-hidden="true" style={{ color: theme.danger }}>
            {" "}
            *
          </span>
          <span
            style={{
              position: "absolute",
              width: 1,
              height: 1,
              overflow: "hidden",
              clip: "rect(0,0,0,0)",
              whiteSpace: "nowrap",
            }}
          >
            *
          </span>
        </div>
        <ProductChecklist
          selected={form.supportedServiceProductCodes}
          original={originalProductCodes}
          onChange={(value) =>
            updateDraft({ supportedServiceProductCodes: value })
          }
        />
      </div>
    </>
  );
}

function VehicleDraftFields({
  form,
  setForm,
  formKey = "detail",
  originalProductCodes,
  plateReadOnly = false,
}: {
  form: VehicleDraftInput;
  setForm: Dispatch<SetStateAction<VehicleDraftInput>>;
  /** Unique key for this form instance; used as prefix for stable field IDs (R23). */
  formKey?: string;
  originalProductCodes?: readonly string[] | undefined;
  plateReadOnly?: boolean;
}) {
  const { t } = useTranslation();
  const theme = buildFleetTheme();
  const fid = (field: string) => fieldId(formKey, field);
  const updateDraft = createDraftUpdater(setForm);
  return (
    <>
      <div style={sectionGrid()}>
        <FormField
          id={fid("plateNo")}
          label={t("supply.vehicleField.plateNo")}
          required
          hint={
            plateReadOnly ? t("supply.renewal.plateImmutableNote") : undefined
          }
        >
          <FieldInput
            id={fid("plateNo")}
            value={form.plateNo}
            inputMode="text"
            autoComplete="off"
            readOnly={plateReadOnly}
            onChange={(e) => {
              if (plateReadOnly) return;
              updateDraft({ plateNo: e.currentTarget.value });
            }}
          />
        </FormField>
        <FormField
          id={fid("licenseType")}
          label={t("supply.vehicleField.licenseType")}
          required
        >
          <FieldSelect
            id={fid("licenseType")}
            value={form.licenseType}
            onChange={(e) =>
              updateDraft({ licenseType: e.currentTarget.value })
            }
            options={[
              {
                value: "taxi",
                label: t("supply.vehicleField.licenseTypeTaxi"),
              },
              {
                value: "rental",
                label: t("supply.vehicleField.licenseTypeRental"),
              },
            ]}
          />
        </FormField>
        <FormField id={fid("brand")} label={t("supply.vehicleField.brand")}>
          <FieldInput
            id={fid("brand")}
            value={form.brand ?? ""}
            inputMode="text"
            autoComplete="off"
            onChange={(e) => updateDraft({ brand: e.currentTarget.value })}
          />
        </FormField>
        <FormField id={fid("model")} label={t("supply.vehicleField.model")}>
          <FieldInput
            id={fid("model")}
            value={form.model ?? ""}
            inputMode="text"
            autoComplete="off"
            onChange={(e) => updateDraft({ model: e.currentTarget.value })}
          />
        </FormField>
        <FormField
          id={fid("modelYear")}
          label={t("supply.vehicleField.modelYear")}
        >
          <FieldInput
            id={fid("modelYear")}
            type="number"
            inputMode="numeric"
            value={String(form.modelYear ?? "")}
            onChange={(e) => {
              const value = e.currentTarget.value;
              updateDraft({ modelYear: value ? Number(value) : null });
            }}
          />
        </FormField>
        <FormField
          id={fid("seatCount")}
          label={t("supply.vehicleField.seatCount")}
          required
        >
          <FieldInput
            id={fid("seatCount")}
            type="number"
            inputMode="numeric"
            value={String(form.seatCount)}
            onChange={(e) =>
              updateDraft({ seatCount: Number(e.currentTarget.value) })
            }
          />
        </FormField>
        <FormField
          id={fid("luggageCapacity")}
          label={t("supply.vehicleField.luggageCapacity")}
          required
        >
          <FieldInput
            id={fid("luggageCapacity")}
            type="number"
            inputMode="numeric"
            value={String(form.luggageCapacity)}
            onChange={(e) =>
              updateDraft({ luggageCapacity: Number(e.currentTarget.value) })
            }
          />
        </FormField>
        <FormField
          id={fid("businessArea")}
          label={t("supply.vehicleField.businessArea")}
          required
        >
          <FieldInput
            id={fid("businessArea")}
            value={form.businessArea}
            inputMode="text"
            autoComplete="address-level2"
            onChange={(e) =>
              updateDraft({ businessArea: e.currentTarget.value })
            }
          />
        </FormField>
        <FormField
          id={fid("currentDriver")}
          label={t("supply.vehicleField.currentDriverSubmissionId")}
        >
          <FieldInput
            id={fid("currentDriver")}
            value={form.currentDriverSubmissionId ?? ""}
            inputMode="text"
            autoComplete="off"
            onChange={(e) =>
              updateDraft({
                currentDriverSubmissionId: e.currentTarget.value || null,
              })
            }
          />
        </FormField>
        <FormField
          id={fid("doorCount")}
          label={t("supply.vehicleField.doorCount")}
        >
          <FieldInput
            id={fid("doorCount")}
            type="number"
            inputMode="numeric"
            value={String(form.doorCount ?? "")}
            onChange={(e) => {
              const value = e.currentTarget.value;
              updateDraft({ doorCount: value ? Number(value) : null });
            }}
          />
        </FormField>
        <FormField id={fid("color")} label={t("supply.vehicleField.color")}>
          <FieldInput
            id={fid("color")}
            value={form.color ?? ""}
            inputMode="text"
            autoComplete="off"
            onChange={(e) => updateDraft({ color: e.currentTarget.value })}
          />
        </FormField>
      </div>
      {/* Checklist group with aria-labelledby (R23) */}
      <div
        role="group"
        aria-labelledby={fid("products-label")}
        style={{ marginBottom: 14 }}
      >
        <div
          id={fid("products-label")}
          style={{
            fontSize: 11.5,
            fontWeight: 600,
            color: "inherit",
            marginBottom: 5,
          }}
        >
          {t("supply.field.supportedProducts")}
          <span aria-hidden="true" style={{ color: theme.danger }}>
            {" "}
            *
          </span>
          <span
            style={{
              position: "absolute",
              width: 1,
              height: 1,
              overflow: "hidden",
              clip: "rect(0,0,0,0)",
              whiteSpace: "nowrap",
            }}
          >
            *
          </span>
        </div>
        <ProductChecklist
          selected={form.supportedServiceProductCodes}
          original={originalProductCodes}
          onChange={(value) =>
            updateDraft({ supportedServiceProductCodes: value })
          }
        />
      </div>
      {/* Boolean checkboxes — <label> wraps <input>, so implicit association is correct (no for/id needed). */}
      <div style={{ display: "flex", gap: 24 }}>
        <label>
          <input
            type="checkbox"
            checked={form.airportTransferEligible}
            onChange={(e) =>
              updateDraft({ airportTransferEligible: e.currentTarget.checked })
            }
          />{" "}
          {t("supply.vehicleField.airportTransferEligible")}
        </label>
        <label>
          <input
            type="checkbox"
            checked={form.fixedFareAllowed}
            onChange={(e) =>
              updateDraft({ fixedFareAllowed: e.currentTarget.checked })
            }
          />{" "}
          {t("supply.vehicleField.fixedFareAllowed")}
        </label>
      </div>
    </>
  );
}

export function SupplySubmissionDetailView({
  initialDetail,
  source,
}: {
  initialDetail: SupplySubmissionDetail;
  source: "live" | "fallback";
}) {
  const router = useRouter();
  const theme = buildFleetTheme();
  const { t } = useTranslation();
  const [detail, setDetail] = useState(initialDetail);
  const [hydrated, setHydrated] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  // A pending PUT can still be abandoned. Once confirmation can advance the
  // revision, keep its selection until the canonical detail has been applied.
  const [awaitingRevision, setAwaitingRevision] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [driverForm, setDriverForm] = useState<DriverDraftInput | null>(
    initialDetail.driverDraft
      ? {
          ...initialDetail.driverDraft,
          preferredVehicleSubmissionId:
            initialDetail.driverDraft.preferredVehicleSubmissionId ?? null,
        }
      : null,
  );
  const [vehicleForm, setVehicleForm] = useState<VehicleDraftInput | null>(
    initialDetail.vehicleDraft
      ? {
          ...initialDetail.vehicleDraft,
          currentDriverSubmissionId:
            initialDetail.vehicleDraft.currentDriverSubmissionId ?? null,
        }
      : null,
  );
  const [docType, setDocType] = useState<string>(
    defaultDocumentTypeForSubmission(initialDetail.submission.submissionType),
  );
  const [docFrom, setDocFrom] = useState("");
  const [docUntil, setDocUntil] = useState("");
  const [docFile, setDocFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const editable = isEditableStatus(detail.submission.status);
  const canChangeDraft = editable && hydrated && !busy && !awaitingRevision;
  const documentOptions = detail.driverDraft
    ? DRIVER_DOC_TYPES
    : VEHICLE_DOC_TYPES;
  const subject = useMemo(() => formatSupplySubject(detail), [detail]);

  const prevInitialDetailRef = useRef(initialDetail);
  const prevDetailRef = useRef(detail);
  const uploadSessionRef = useRef<
    | FleetStagedUploadSession<
        FleetDocumentUploadIntent & { submissionId: string; objectKey: string }
      >
    | undefined
  >(undefined);
  const uploadInFlightRef = useRef(false);
  const uploadEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const activeSubmissionIdRef = useRef(detail.submission.submissionId);
  const editableRef = useRef(editable);
  if (prevDetailRef.current !== detail) {
    prevDetailRef.current = detail;
    editableRef.current = editable;
  } else if (!editable) {
    editableRef.current = false;
  }
  const docFileRef = useRef<File | null>(docFile);
  docFileRef.current = docFile;
  const docTypeRef = useRef<string>(docType);
  docTypeRef.current = docType;

  // A router refresh for the previous attachment can trail a newer detail GET.
  if (
    prevInitialDetailRef.current !== initialDetail &&
    (initialDetail.submission.submissionId !== detail.submission.submissionId ||
      initialDetail.submission.revisionNo >= detail.submission.revisionNo)
  ) {
    const prevDetail = prevInitialDetailRef.current;
    prevInitialDetailRef.current = initialDetail;
    prevDetailRef.current = initialDetail;
    const switchedSubmission =
      prevDetail.submission.submissionId !==
        initialDetail.submission.submissionId ||
      activeSubmissionIdRef.current !== initialDetail.submission.submissionId;
    const nextEditable = isEditableStatus(initialDetail.submission.status);
    activeSubmissionIdRef.current = initialDetail.submission.submissionId;
    editableRef.current = nextEditable;
    setDetail(initialDetail);
    setDriverForm(
      initialDetail.driverDraft
        ? {
            ...initialDetail.driverDraft,
            preferredVehicleSubmissionId:
              initialDetail.driverDraft.preferredVehicleSubmissionId ?? null,
          }
        : null,
    );
    setVehicleForm(
      initialDetail.vehicleDraft
        ? {
            ...initialDetail.vehicleDraft,
            currentDriverSubmissionId:
              initialDetail.vehicleDraft.currentDriverSubmissionId ?? null,
          }
        : null,
    );
    if (switchedSubmission || !nextEditable) setAwaitingRevision(false);
    if (switchedSubmission) {
      const nextDocType = defaultDocumentTypeForSubmission(
        initialDetail.submission.submissionType,
      );
      uploadEpochRef.current += 1;
      uploadSessionRef.current = undefined;
      uploadInFlightRef.current = false;
      docTypeRef.current = nextDocType;
      docFileRef.current = null;
      setBusy(null);
      setError(null);
      setDocType(nextDocType);
      setDocFrom("");
      setDocUntil("");
      setDocFile(null);
    } else if (!nextEditable) {
      uploadEpochRef.current += 1;
      uploadSessionRef.current = undefined;
      uploadInFlightRef.current = false;
      setBusy((current) => (current === "upload" ? null : current));
    }
  }
  if (activeSubmissionIdRef.current !== detail.submission.submissionId) {
    activeSubmissionIdRef.current = detail.submission.submissionId;
    uploadEpochRef.current += 1;
    uploadSessionRef.current = undefined;
    uploadInFlightRef.current = false;
    if (busy === "upload") {
      setBusy(null);
    }
  }
  if (
    !editable &&
    (uploadInFlightRef.current ||
      uploadSessionRef.current !== undefined ||
      busy === "upload")
  ) {
    uploadEpochRef.current += 1;
    uploadSessionRef.current = undefined;
    uploadInFlightRef.current = false;
    if (busy === "upload") {
      setBusy(null);
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    setHydrated(true);
    return () => {
      mountedRef.current = false;
      uploadEpochRef.current += 1;
      uploadSessionRef.current = undefined;
      uploadInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!docFile && fileInputRef.current) fileInputRef.current.value = "";
  }, [docFile]);

  const setDriverDraftSafe: Dispatch<SetStateAction<DriverDraftInput>> = (
    next,
  ) => {
    setDriverForm((current) => {
      if (!current) {
        return current;
      }
      return typeof next === "function"
        ? (next as (value: DriverDraftInput) => DriverDraftInput)(current)
        : next;
    });
  };
  const setVehicleDraftSafe: Dispatch<SetStateAction<VehicleDraftInput>> = (
    next,
  ) => {
    setVehicleForm((current) => {
      if (!current) {
        return current;
      }
      return typeof next === "function"
        ? (next as (value: VehicleDraftInput) => VehicleDraftInput)(current)
        : next;
    });
  };

  async function refreshDetail() {
    const targetSubmissionId = activeSubmissionIdRef.current;
    const next = await apiRequest<SupplySubmissionDetail>(
      `fleet-partner/supply-submissions/${targetSubmissionId}`,
    );
    if (
      !mountedRef.current ||
      activeSubmissionIdRef.current !== targetSubmissionId
    ) {
      return;
    }
    setDetail(next);
    setDriverForm(next.driverDraft ? { ...next.driverDraft } : null);
    setVehicleForm(next.vehicleDraft ? { ...next.vehicleDraft } : null);
    router.refresh();
  }

  async function runAction(label: string, work: () => Promise<void>) {
    if (label === "upload") {
      if (uploadInFlightRef.current) return;
      uploadInFlightRef.current = true;
    }
    const startEpoch = uploadEpochRef.current;
    setBusy(label);
    setError(null);
    try {
      await work();
    } catch (err) {
      if (
        mountedRef.current &&
        (label !== "upload" || uploadEpochRef.current === startEpoch)
      ) {
        // A successful confirmation survives a readback error. Retry that
        // read on the existing session before accepting another document.
        if (
          label === "upload" &&
          uploadSessionRef.current?.stage !== "confirm_completed"
        ) {
          setAwaitingRevision(false);
        }
        setError(supplyRequestErrorMessage(err, t));
      }
    } finally {
      if (label === "upload" && uploadEpochRef.current === startEpoch) {
        uploadInFlightRef.current = false;
      }
      if (
        mountedRef.current &&
        (label !== "upload" || uploadEpochRef.current === startEpoch)
      ) {
        setBusy((current) => (current === label ? null : current));
      }
    }
  }

  async function saveDraft() {
    if (isRenewalSubmissionType(detail.submission.submissionType)) {
      await apiRequest<SupplySubmissionDetail>(
        `fleet-partner/supply-submissions/${detail.submission.submissionId}/renewal`,
        {
          method: "PUT",
          body: JSON.stringify({
            expectedRevisionNo: detail.submission.revisionNo,
            ...(driverForm ? { driverDraft: driverForm } : {}),
            ...(vehicleForm ? { vehicleDraft: vehicleForm } : {}),
          }),
        },
      );
    } else if (driverForm) {
      await apiRequest<SupplySubmissionDetail>(
        `fleet-partner/supply-submissions/${detail.submission.submissionId}/driver`,
        {
          method: "PUT",
          body: JSON.stringify({
            ...driverForm,
            expectedRevisionNo: detail.submission.revisionNo,
          }),
        },
      );
    } else if (vehicleForm) {
      await apiRequest<SupplySubmissionDetail>(
        `fleet-partner/supply-submissions/${detail.submission.submissionId}/vehicle`,
        {
          method: "PUT",
          body: JSON.stringify({
            ...vehicleForm,
            expectedRevisionNo: detail.submission.revisionNo,
          }),
        },
      );
    }
    await refreshDetail();
  }

  async function submitSubmission() {
    uploadEpochRef.current += 1;
    uploadSessionRef.current = undefined;
    uploadInFlightRef.current = false;
    await apiRequest<SupplySubmissionDetail>(
      `fleet-partner/supply-submissions/${detail.submission.submissionId}/submit`,
      {
        method: "POST",
        body: JSON.stringify({
          expectedRevisionNo: detail.submission.revisionNo,
        }),
      },
    );
    await refreshDetail();
  }

  async function withdrawSubmission() {
    uploadEpochRef.current += 1;
    uploadSessionRef.current = undefined;
    uploadInFlightRef.current = false;
    await apiRequest<SupplySubmissionDetail>(
      `fleet-partner/supply-submissions/${detail.submission.submissionId}/withdraw`,
      {
        method: "POST",
        body: JSON.stringify({
          expectedRevisionNo: detail.submission.revisionNo,
        }),
      },
    );
    await refreshDetail();
  }

  async function uploadDocument() {
    const currentFile = docFile;
    if (!currentFile) {
      throw new Error(t("supply.error.selectFile"));
    }
    const targetSubmissionId = detail.submission.submissionId;
    // Both writes use the revision shown when the user started this upload.
    const expectedRevisionNo = detail.submission.revisionNo;
    const targetDocType = docType;
    const targetFrom = docFrom || null;
    const targetUntil = docUntil || null;
    const contentType = currentFile.type || "application/octet-stream";
    const startEpoch = uploadEpochRef.current;

    const isOperationActive = () =>
      mountedRef.current &&
      editableRef.current &&
      activeSubmissionIdRef.current === targetSubmissionId &&
      uploadEpochRef.current === startEpoch &&
      docFileRef.current === currentFile &&
      docTypeRef.current === targetDocType;

    const scopeKey = `${targetSubmissionId}:${targetDocType}:${currentFile.name}:${currentFile.size}:${contentType}`;
    let verifiedDetail: SupplySubmissionDetail | null = null;

    await executeStagedFleetUpload({
      file: currentFile,
      scopeKey,
      getSession: () => uploadSessionRef.current,
      setSession: (nextSession) => {
        if (!isOperationActive()) return;
        uploadSessionRef.current = nextSession;
      },
      isActive: isOperationActive,
      createIntent: () =>
        apiRequest<
          FleetDocumentUploadIntent & {
            submissionId: string;
            objectKey: string;
          }
        >(
          `fleet-partner/supply-submissions/${targetSubmissionId}/documents/upload-url`,
          {
            method: "POST",
            body: JSON.stringify({
              expectedRevisionNo,
              documentType: targetDocType,
              originalFileName: currentFile.name,
              contentType,
            }),
          },
        ),
      putContent: (intent, file) => putFleetDocument(intent, file),
      readCanonical: async (intent) => {
        setAwaitingRevision(true);
        const next = await apiRequest<SupplySubmissionDetail>(
          `fleet-partner/supply-submissions/${targetSubmissionId}`,
        );
        if (!isOperationActive()) {
          return null;
        }
        const matched = next.documents.find(
          (doc) => doc.fileObjectKey === intent.objectKey,
        );
        if (matched) {
          verifiedDetail = next;
          return matched;
        }
        if (!isEditableStatus(next.submission.status)) {
          editableRef.current = false;
          setAwaitingRevision(false);
          uploadEpochRef.current += 1;
          uploadSessionRef.current = undefined;
          uploadInFlightRef.current = false;
          setBusy((current) => (current === "upload" ? null : current));
          setDetail(next);
          setDriverForm(next.driverDraft ? { ...next.driverDraft } : null);
          setVehicleForm(next.vehicleDraft ? { ...next.vehicleDraft } : null);
        }
        return null;
      },
      confirmUpload: async (intent) => {
        const checksumSha256 = await hashFile(currentFile);
        if (!isOperationActive()) {
          return {} as SupplyDocumentRecord;
        }
        setAwaitingRevision(true);
        return apiRequest<SupplyDocumentRecord>(
          `fleet-partner/supply-submissions/${targetSubmissionId}/documents/confirm`,
          {
            method: "POST",
            body: JSON.stringify({
              expectedRevisionNo,
              documentType: targetDocType,
              objectKey: intent.objectKey,
              originalFileName: currentFile.name,
              contentType,
              fileSize: currentFile.size,
              checksumSha256,
              effectiveFrom: targetFrom,
              effectiveUntil: targetUntil,
            }),
          },
        );
      },
      finalizeResult: async (_confirmedDoc, intent) => {
        const next =
          verifiedDetail ??
          (await apiRequest<SupplySubmissionDetail>(
            `fleet-partner/supply-submissions/${targetSubmissionId}`,
          ));
        if (!isOperationActive()) return;
        const matched = next.documents.some(
          (doc) => doc.fileObjectKey === intent.objectKey,
        );
        if (!matched) {
          throw createFleetDocumentError(
            "文件正本讀回尚未就緒，請重試確認",
            503,
            "DOCUMENT_READBACK_UNVERIFIED",
          );
        }
        setDetail(next);
        setDriverForm(next.driverDraft ? { ...next.driverDraft } : null);
        setVehicleForm(next.vehicleDraft ? { ...next.vehicleDraft } : null);
        setAwaitingRevision(false);
        uploadSessionRef.current = undefined;
        setDocFile(null);
        docFileRef.current = null;
        setDocFrom("");
        setDocUntil("");
        await Promise.resolve(router.refresh());
      },
    });
  }

  async function deleteDocument(documentId: string) {
    uploadEpochRef.current += 1;
    uploadSessionRef.current = undefined;
    uploadInFlightRef.current = false;
    await apiRequest<{ deleted: true }>(
      `fleet-partner/supply-submissions/${detail.submission.submissionId}/documents/${documentId}`,
      {
        method: "DELETE",
        body: JSON.stringify({
          expectedRevisionNo: detail.submission.revisionNo,
        }),
      },
    );
    await refreshDetail();
  }

  return (
    <div className="fleet-supply-page">
      <CanvasPageHeader
        theme={theme}
        title={`${subject.title} · ${t("supply.detail.titleSuffix")}`}
        subtitle={`${detail.submission.submissionType} · ${detail.submission.submissionId}`}
        actions={
          <>
            <CanvasPill
              theme={theme}
              tone={statusTone(detail.submission.status)}
              dot
            >
              {formatStatus(detail.submission.status)}
            </CanvasPill>
            <Link href="/supply/submissions" style={cardLinkStyle(theme)}>
              {t("supply.action.backSubmissions")}
            </Link>
          </>
        }
      />
      <div
        style={{
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        {source === "fallback" ? (
          <CanvasBanner
            theme={theme}
            tone="warn"
            icon="warn"
            body={t("supply.detail.fallback")}
          />
        ) : null}
        {error ? (
          <CanvasBanner theme={theme} tone="danger" icon="warn" body={error} />
        ) : null}
        <div className="fleet-supply-layout">
          <CanvasCard theme={theme} title={t("supply.detail.draftFields")}>
            {driverForm ? (
              <DriverDraftFields
                form={driverForm}
                setForm={setDriverDraftSafe}
                originalProductCodes={
                  detail.driverDraft?.supportedServiceProductCodes
                }
                showOnboardingEmail={
                  detail.submission.submissionType === "driver_onboarding"
                }
                emailReadOnly={!editable}
              />
            ) : vehicleForm ? (
              <VehicleDraftFields
                form={vehicleForm}
                setForm={setVehicleDraftSafe}
                originalProductCodes={
                  detail.vehicleDraft?.supportedServiceProductCodes
                }
                plateReadOnly={isVehicleRenewalSubmissionType(
                  detail.submission.submissionType,
                )}
              />
            ) : (
              <CanvasEmptyState
                theme={theme}
                title={t("supply.detail.noDraftTitle")}
                body={t("supply.detail.noDraftBody")}
              />
            )}
          </CanvasCard>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <CanvasCard theme={theme} title={t("supply.detail.stateTitle")}>
              <dl
                style={{
                  display: "grid",
                  gridTemplateColumns: "min(120px, 46%) minmax(0, 1fr)",
                  rowGap: 8,
                  fontSize: 12.5,
                  margin: 0,
                }}
              >
                <dt style={{ color: theme.textMuted }}>
                  {t("supply.table.revision")}
                </dt>
                <dd style={{ margin: 0, fontFamily: theme.monoFamily }}>
                  {detail.submission.revisionNo}
                </dd>
                <dt style={{ color: theme.textMuted }}>
                  {t("supply.detail.submittedAt")}
                </dt>
                <dd style={{ margin: 0 }}>
                  {detail.submission.submittedAt || "—"}
                </dd>
                <dt style={{ color: theme.textMuted }}>
                  {t("supply.table.reviewerNote")}
                </dt>
                <dd style={{ margin: 0 }}>
                  {detail.submission.reviewComment || "—"}
                </dd>
                <dt style={{ color: theme.textMuted }}>
                  {t("supply.detail.canonicalIds")}
                </dt>
                <dd style={{ margin: 0 }}>
                  {[
                    detail.submission.canonicalDriverId,
                    detail.submission.canonicalVehicleId,
                    detail.submission.canonicalContractId,
                    detail.submission.canonicalPolicyId,
                  ]
                    .filter(Boolean)
                    .join(" · ") || t("supply.detail.preApproval")}
                </dd>
              </dl>
            </CanvasCard>
            <ActionButton
              theme={theme}
              label={t("supply.action.saveDraft")}
              helper={t("supply.detail.saveHelper")}
              variant="secondary"
              busy={busy === "save"}
              disabled={!canChangeDraft}
              onClick={() => runAction("save", saveDraft)}
            />
            <SupplyPrimaryAction
              theme={theme}
              label={
                detail.submission.status === "needs_revision" ||
                detail.submission.status === "withdrawn"
                  ? t("supply.action.resubmit")
                  : t("supply.action.submit")
              }
              helper={t("supply.detail.submitHelper")}
              busy={busy === "submit"}
              disabled={!canChangeDraft}
              onClick={() => runAction("submit", submitSubmission)}
              data-drt-operation={
                detail.submission.status === "needs_revision" ||
                detail.submission.status === "withdrawn"
                  ? "fleet-resubmit"
                  : "fleet-submit"
              }
            />
            <ActionButton
              theme={theme}
              label={t("supply.action.withdraw")}
              helper={t("supply.detail.withdrawHelper")}
              variant="secondary"
              busy={busy === "withdraw"}
              disabled={!hydrated || detail.submission.status !== "submitted"}
              onClick={() => runAction("withdraw", withdrawSubmission)}
              data-drt-operation="fleet-withdraw"
            />
          </div>
        </div>
        <div className="fleet-supply-layout">
          <CanvasCard theme={theme} title={t("supply.detail.attachments")}>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {detail.documents.map((document) => (
                <div
                  key={document.documentId}
                  style={{
                    border: `1px solid ${theme.border}`,
                    borderRadius: 10,
                    padding: 12,
                    background: theme.surfaceLo,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 12,
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600 }}>
                        {t(
                          DOCUMENT_LABEL_KEYS[document.documentType] ??
                            document.documentType,
                        )}
                      </div>
                      <div
                        style={{
                          fontSize: 11,
                          color: theme.textMuted,
                          fontFamily: theme.monoFamily,
                        }}
                      >
                        <a
                          href={`/control-plane-proxy/fleet-partner/supply-submissions/${encodeURIComponent(detail.submission.submissionId)}/documents/${encodeURIComponent(document.documentId)}/download`}
                        >
                          {document.originalFileName}
                        </a>
                      </div>
                      <div style={{ fontSize: 11, color: theme.textMuted }}>
                        {document.effectiveFrom || "—"} →{" "}
                        {document.effectiveUntil || "—"}
                      </div>
                    </div>
                    <CanvasPill
                      theme={theme}
                      tone={documentTone(document.reviewStatus)}
                      dot
                    >
                      {document.reviewStatus}
                    </CanvasPill>
                  </div>
                  {editable ? (
                    <div style={{ marginTop: 10 }}>
                      <button
                        type="button"
                        disabled={!canChangeDraft}
                        onClick={() =>
                          runAction(`delete-${document.documentId}`, () =>
                            deleteDocument(document.documentId),
                          )
                        }
                        style={{
                          border: "none",
                          background: "transparent",
                          color: theme.danger,
                          padding: 0,
                          fontSize: 12,
                          cursor: "pointer",
                        }}
                      >
                        {t("supply.action.delete")}
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
              {detail.documents.length === 0 ? (
                <CanvasEmptyState
                  theme={theme}
                  title={t("supply.detail.noDocumentsTitle")}
                  body={t("supply.detail.noDocumentsBody")}
                />
              ) : null}
            </div>
          </CanvasCard>
          <CanvasCard theme={theme} title={t("supply.detail.uploadTitle")}>
            <FormField
              id="upload-doc-type"
              label={t("supply.table.documentType")}
              required
            >
              <FieldSelect
                id="upload-doc-type"
                disabled={awaitingRevision}
                value={docType}
                onChange={(e) => {
                  if (awaitingRevision) return;
                  const nextType = e.currentTarget.value;
                  if (nextType !== docTypeRef.current) {
                    docTypeRef.current = nextType;
                    uploadEpochRef.current += 1;
                    uploadSessionRef.current = undefined;
                    uploadInFlightRef.current = false;
                    setBusy((current) =>
                      current === "upload" ? null : current,
                    );
                  }
                  setDocType(nextType);
                }}
                options={documentOptions.map((value) => ({
                  value,
                  label: t(DOCUMENT_LABEL_KEYS[value] ?? value),
                }))}
              />
            </FormField>
            <FormField
              id="upload-file"
              label={t("supply.table.fileName")}
              required
            >
              <input
                id="upload-file"
                ref={fileInputRef}
                disabled={awaitingRevision}
                type="file"
                onChange={(e) => {
                  if (awaitingRevision) return;
                  const nextFile = e.currentTarget.files?.[0] ?? null;
                  if (nextFile !== docFileRef.current || nextFile === null) {
                    docFileRef.current = nextFile;
                    uploadEpochRef.current += 1;
                    uploadSessionRef.current = undefined;
                    uploadInFlightRef.current = false;
                    setBusy((current) =>
                      current === "upload" ? null : current,
                    );
                  }
                  setDocFile(nextFile);
                }}
              />
            </FormField>
            <FormField
              id="upload-effective-from"
              label={t("supply.detail.effectiveFrom")}
            >
              <FieldInput
                id="upload-effective-from"
                disabled={awaitingRevision}
                type="date"
                value={docFrom}
                onChange={(e) => setDocFrom(e.currentTarget.value)}
              />
            </FormField>
            <FormField
              id="upload-effective-until"
              label={t("supply.detail.effectiveUntil")}
            >
              <FieldInput
                id="upload-effective-until"
                disabled={awaitingRevision}
                type="date"
                value={docUntil}
                onChange={(e) => setDocUntil(e.currentTarget.value)}
              />
            </FormField>
            <SupplyPrimaryAction
              theme={theme}
              label={
                awaitingRevision && busy !== "upload"
                  ? t("actions.retry")
                  : t("supply.action.uploadConfirm")
              }
              helper={
                busy === "upload"
                  ? t("cases.reply.attachmentStateUploading")
                  : awaitingRevision
                    ? null
                    : t("supply.detail.uploadHelper")
              }
              busy={busy === "upload"}
              disabled={!editable || busy !== null}
              onClick={() => runAction("upload", uploadDocument)}
            />
          </CanvasCard>
        </div>
        <CanvasCard theme={theme} title={t("supply.detail.revisionHistory")}>
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {detail.reviewEvents.map((event) => (
              <div
                key={event.eventId}
                style={{
                  borderLeft: `2px solid ${theme.border}`,
                  paddingLeft: 12,
                }}
              >
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <CanvasPill theme={theme} tone="neutral">
                    {event.eventType}
                  </CanvasPill>
                  <span style={{ fontSize: 11.5, color: theme.textMuted }}>
                    {event.createdAt}
                  </span>
                </div>
                <div style={{ fontSize: 12, marginTop: 4 }}>
                  {event.reasonCode ? `${event.reasonCode} · ` : ""}
                  {event.comment || "—"}
                </div>
              </div>
            ))}
          </div>
        </CanvasCard>
      </div>
    </div>
  );
}

async function hashFile(file: File) {
  const bytes = await file.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
