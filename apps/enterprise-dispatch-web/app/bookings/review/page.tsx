import { cookies } from "next/headers";
import Link from "next/link";
import type {
  TenantCostCenterQuotaSummary,
  TenantCostCenterRecord,
} from "@drts/contracts";
import { BookingSubmitButton } from "./booking-submit-button";
import {
  EBanner,
  EBtnContent,
  ECard,
  EIcon,
  EPill,
  ERow,
  EStepper,
  entBtnStyle,
} from "../../../components/ent-kit";
import { EntParty, EntRoute } from "../../../components/ent-screen-bits";
import { EntPageHead } from "../../../components/enterprise-shell";
import {
  formatDefaultPlacard,
  getEnterpriseBookingPreview,
  getVehicleLabelFromDraft,
  isEnterpriseDraftComplete,
  parseEnterpriseBookingDraft,
  resolveCopyByLocale,
  resolveCostCenterMode,
  serializeEnterpriseBookingDraft,
  validateReservationWindow,
} from "../../../lib/enterprise-booking-draft";
import {
  createEnterpriseDispatchSessionClient,
  type EnterpriseDispatchTenantClient,
} from "../../../lib/api-client";
import {
  ENTERPRISE_TENANT_SESSION_COOKIE,
  verifyEnterpriseTenantSession,
} from "../../../lib/enterprise-session.server";
import { tenantEnterpriseTheme as t } from "../../../components/booking-form/theme";
import { getServerLocale } from "../../../lib/server-locale";
import { type TranslationKey, t as translate } from "../../../lib/translations";

type ReviewSearchParams = Record<string, string | string[] | undefined>;

function displayDraftValue(value: string) {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : "—";
}

function formatLuggageLabel(
  value: string,
  tr: (key: TranslationKey, params?: Record<string, string | number>) => string,
) {
  const trimmed = value.trim();
  if (!trimmed) {
    return "—";
  }

  return tr("review.luggage.count", { count: trimmed });
}

export default async function ReviewBookingPage({
  searchParams,
}: {
  searchParams?: Promise<ReviewSearchParams>;
}) {
  const locale = await getServerLocale();
  const tr = (key: TranslationKey, params?: Record<string, string | number>) =>
    translate(key, params, locale);
  let verifiedTenantId: string | undefined;
  let tenantClient: EnterpriseDispatchTenantClient | undefined;
  // Creation still requires a cost center when its directory cannot be read.
  // Existing-booking edits preserve their original optional value.
  let activeCostCenters: TenantCostCenterRecord[] | null = null;
  try {
    const cookieStore = await cookies();
    const verified = await verifyEnterpriseTenantSession(
      cookieStore.get(ENTERPRISE_TENANT_SESSION_COOKIE)?.value,
    );
    verifiedTenantId = verified.session?.tenantId;
    if (verified.session) {
      tenantClient = createEnterpriseDispatchSessionClient(verified.session);
      activeCostCenters = (await tenantClient.listActiveCostCenters()).filter(
        (row) => row.activeFlag,
      );
    }
  } catch {
    // A failed cost-center read must not unset an already verified tenant.
    activeCostCenters = null;
  }
  const resolvedSearchParams = (await searchParams) ?? {};
  const draft = parseEnterpriseBookingDraft(resolvedSearchParams, locale);
  const bookingId = Array.isArray(resolvedSearchParams.bookingId)
    ? resolvedSearchParams.bookingId[0]
    : resolvedSearchParams.bookingId;
  const costCenterMode = bookingId
    ? "optional"
    : resolveCostCenterMode(activeCostCenters?.length ?? null);
  const costCenterCode = draft.costCenterCode.trim();
  const costCenter = activeCostCenters?.find(
    (row) => row.code === costCenterCode.toUpperCase(),
  );
  const costCenterUsed =
    costCenterMode === "required" || costCenterCode.length > 0;
  let costCenterLabel = costCenterCode;
  let costCenterStatus: TranslationKey = "new.check.pending";
  if (costCenter) {
    costCenterLabel = `${costCenter.code} · ${costCenter.name}`;
    costCenterStatus = "new.check.valid";
  } else if (costCenterCode) {
    if (activeCostCenters) {
      costCenterStatus = "review.costCenter.noActiveMatch";
    } else {
      costCenterLabel = draft.costCenterLabel || costCenterCode;
      costCenterStatus = "review.costCenter.unverified";
    }
  }

  const hasQuotaCode =
    costCenterCode.length > 0 &&
    (costCenter !== undefined || activeCostCenters === null);
  let quota: TenantCostCenterQuotaSummary | undefined;
  if (tenantClient && hasQuotaCode) {
    quota = await tenantClient
      .getCostCenterQuota(costCenter?.code ?? costCenterCode)
      .catch(() => undefined);
  }

  let costCenterBalance: string | undefined;
  if (costCenterCode && quota) {
    const remaining = quota.usage.amountMinorRemaining;
    const amount =
      remaining === null
        ? tr("review.quota.noAmountLimit")
        : new Intl.NumberFormat(locale === "en" ? "en-TW" : "zh-TW", {
            style: "currency",
            currency: quota.limit.currency,
            minimumFractionDigits: 0,
            maximumFractionDigits: 2,
          }).format(remaining / 100);
    costCenterBalance = tr("review.quota.currentBalance", {
      period: quota.periodKey,
      amount,
    });
  } else if (hasQuotaCode) {
    costCenterBalance = tr("review.quota.unavailable");
  }

  const preview = getEnterpriseBookingPreview(draft, locale);
  const vehicleLabel = getVehicleLabelFromDraft(draft, locale);
  const airportParts = [draft.flight.trim(), draft.terminal.trim()].filter(
    Boolean,
  );
  const airportLabel =
    airportParts.length > 0 ? airportParts.join(" · ") : undefined;

  const now = new Date();
  const timeValidation = validateReservationWindow(
    draft.reservationDate,
    draft.reservationTime,
    now,
    locale,
  );
  const canSubmit =
    timeValidation.isValid &&
    isEnterpriseDraftComplete(draft, now, costCenterMode);

  const effectivePassenger =
    draft.passengerMode === "self" ? draft.bookedBy : draft.passenger;
  const effectivePlacard =
    draft.placard?.trim() || formatDefaultPlacard(effectivePassenger);

  return (
    <>
      <EntPageHead
        back={tr("review.back")}
        title={tr("review.title")}
        sub={tr("review.subtitle")}
      />
      <div style={{ marginBottom: 20 }}>
        <EStepper
          t={t}
          steps={[
            tr("new.step.fill"),
            tr("new.step.confirm"),
            tr("new.step.submit"),
          ]}
          active={1}
        />
      </div>

      {!timeValidation.isValid ? (
        <div style={{ marginBottom: 16 }}>
          <EBanner
            t={t}
            tone="danger"
            icon="alert"
            title={
              timeValidation.isPast
                ? resolveCopyByLocale(
                    locale,
                    "用車時間無效：預約時間不能為過去時間",
                    "Invalid Reservation: Time In Past",
                  )
                : resolveCopyByLocale(
                    locale,
                    "用車時間無效：未達最短提前時間（15分鐘）",
                    "Invalid Reservation: Advance Lead Time Not Met",
                  )
            }
            body={
              timeValidation.errorMessage ??
              resolveCopyByLocale(
                locale,
                `最早可預約時間為 ${timeValidation.earliestAllowedDisplay}，請返回修改用車時間。`,
                `Earliest bookable time is ${timeValidation.earliestAllowedDisplay}. Please return and modify the reservation time.`,
              )
            }
          />
        </div>
      ) : null}

      <div className="ent-review-layout">
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <ECard
            t={t}
            accent={t.primary}
            title={tr("review.card.approval")}
            sub={tr("card.sub.costOwnershipApproval")}
          >
            {costCenterUsed ? (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  padding: "12px 14px",
                  background: t.primaryBg,
                  border: "1px solid " + t.primaryBd,
                  borderRadius: 12,
                  marginBottom: 14,
                }}
              >
                <span style={{ color: t.primary }}>
                  <EIcon name="building" size={22} />
                </span>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 14, fontWeight: 700 }}>
                    {displayDraftValue(costCenterLabel)}
                  </div>
                  {costCenterBalance ? (
                    <div style={{ fontSize: 12, color: t.muted, marginTop: 1 }}>
                      {costCenterBalance}
                    </div>
                  ) : null}
                </div>
                <EPill t={t} tone={costCenter ? "success" : "warn"} dot>
                  {tr(costCenterStatus)}
                </EPill>
              </div>
            ) : null}
            <ERow
              t={t}
              k={tr("new.check.fare")}
              v={preview.estimatedFareLabel}
              mono
            />
            <ERow
              t={t}
              k={tr("review.approval.quotaImpact")}
              v={preview.quotaImpactLabel}
            />
            <ERow
              t={t}
              k={tr("new.policy.approval")}
              v={
                <EPill
                  t={t}
                  tone={preview.approvalRequired ? "warn" : "success"}
                  dot
                >
                  {preview.approvalLabel}
                </EPill>
              }
              last
            />
            <div style={{ marginTop: 12 }}>
              <EBanner
                t={t}
                tone={preview.bannerTone}
                icon={preview.approvalRequired ? "shield" : "check"}
                title={
                  preview.approvalRequired
                    ? tr("review.banner.title")
                    : tr("new.check.title")
                }
                body={preview.bannerBody}
              />
            </div>
          </ECard>

          <ECard
            t={t}
            title={tr("review.card.summary")}
            sub={tr("card.sub.passengerVsBookedBy")}
          >
            <EntParty
              t={t}
              passenger={effectivePassenger}
              passengerLabel={tr("party.passenger")}
              subline={
                draft.passengerMode === "self" ? (
                  <div style={{ fontSize: 12, color: t.muted, marginTop: 1 }}>
                    {tr("party.self")}
                  </div>
                ) : (
                  <div
                    style={{
                      fontSize: 12,
                      color: t.warn,
                      marginTop: 1,
                      display: "flex",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <EIcon name="users" size={13} />
                    {tr("party.delegate", { name: draft.bookedBy })}
                  </div>
                )
              }
            />
            <div
              style={{
                marginTop: 14,
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 12,
              }}
            >
              <div
                style={{
                  background: t.surfaceLo,
                  border: "1px solid " + t.line,
                  borderRadius: 10,
                  padding: 12,
                }}
              >
                <div style={{ fontSize: 11, color: t.muted, marginBottom: 3 }}>
                  {tr("review.summary.contact")}
                </div>
                <div
                  style={{ fontSize: 13, fontWeight: 600, fontFamily: t.mono }}
                >
                  {displayDraftValue(draft.onsiteContactPhone)}
                </div>
              </div>
              <div
                style={{
                  background: t.surfaceLo,
                  border: "1px solid " + t.line,
                  borderRadius: 10,
                  padding: 12,
                }}
              >
                <div style={{ fontSize: 11, color: t.muted, marginBottom: 3 }}>
                  {tr("review.summary.placard")}
                </div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  {effectivePlacard}
                </div>
              </div>
            </div>
          </ECard>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <ECard t={t} title={tr("detail.card.trip")} sub={tr("card.sub.trip")}>
            <EntRoute
              t={t}
              from={draft.pickup}
              to={draft.dropoff}
              win={preview.reservationWindowLabel}
              airportLabel={airportLabel}
            />
            <div style={{ marginTop: 16 }}>
              <ERow t={t} k={tr("new.policy.vehicle")} v={vehicleLabel} />
              <ERow
                t={t}
                k={tr("new.airport.luggage")}
                v={formatLuggageLabel(draft.luggageCount, tr)}
              />
              <ERow
                t={t}
                k={tr("new.field.notes")}
                v={displayDraftValue(draft.notes)}
                last
              />
            </div>
          </ECard>
          <ECard
            t={t}
            title={tr("new.card.policy")}
            sub={tr("card.sub.enterprisePolicy")}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div
                style={{
                  display: "flex",
                  gap: 9,
                  fontSize: 12.5,
                  color: t.ink2,
                  lineHeight: 1.5,
                }}
              >
                <EIcon
                  name="clock"
                  size={15}
                  style={{ color: t.muted, flexShrink: 0 }}
                />
                {tr("review.policy.cancel")}
              </div>
              <div
                style={{
                  display: "flex",
                  gap: 9,
                  fontSize: 12.5,
                  color: t.ink2,
                  lineHeight: 1.5,
                }}
              >
                <EIcon
                  name="info"
                  size={15}
                  style={{ color: t.muted, flexShrink: 0 }}
                />
                {tr("review.policy.command")}
              </div>
            </div>
          </ECard>
          <div style={{ display: "flex", gap: 12 }}>
            <Link
              href={`/bookings/new?${serializeEnterpriseBookingDraft(draft).toString()}${bookingId ? `&bookingId=${encodeURIComponent(bookingId)}` : ""}`}
              style={entBtnStyle(t, { variant: "default", block: true })}
            >
              <EBtnContent>{tr("review.back")}</EBtnContent>
            </Link>
            {canSubmit ? (
              <BookingSubmitButton
                draft={draft}
                locale={locale}
                approvalRequired={preview.approvalRequired}
                {...(verifiedTenantId ? { tenantId: verifiedTenantId } : {})}
                {...(bookingId ? { bookingId } : {})}
              />
            ) : (
              <button
                type="button"
                disabled
                style={entBtnStyle(t, {
                  variant: "primary",
                  block: true,
                  disabled: true,
                })}
                title={timeValidation.errorMessage}
              >
                <EBtnContent icon="check">
                  {preview.approvalRequired
                    ? resolveCopyByLocale(
                        locale,
                        "送出並送審（時間無效）",
                        "Submit for Approval (Invalid Time)",
                      )
                    : resolveCopyByLocale(
                        locale,
                        "確認送出（時間無效）",
                        "Confirm and Submit (Invalid Time)",
                      )}
                </EBtnContent>
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
