import type { ReactNode } from "react";
import {
  resolveBankDemoTenant,
  resolveLocale,
  type BankDemoTenant,
} from "@/lib/demo-tenants";
import {
  formatDateTime,
  metricTarget,
  metricValue,
} from "@/lib/contracts-data";
import {
  getTaipeiDateString,
  loadBankHomeSnapshot,
} from "@/lib/bank-dev-read-models";
import {
  bankConsoleHref,
  getBankConsoleSession,
  toHomeRole,
} from "@/lib/session";
import { tenantDisplayText, tenantIssuerVars } from "@/lib/tenant-display";
import { t, type Locale } from "@/lib/translations";
import {
  quotaPct,
  roleView,
  type ExceptionKind,
  type ExceptionTone,
  type QuotaRow,
} from "@/lib/home-data";
import type {
  IssuerContractExceptionRecord,
  IssuerContractSlaMetric,
  IssuerContractStatusRecord,
  TenantProgramUsageRecord,
} from "@drts/contracts";

// Only the exception preview is shortened. Totals, categories and the badge
// always count the complete list.
const EXCEPTION_PREVIEW_LIMIT = 3;
const UPCOMING_PREVIEW_LIMIT = 6;

function Card({
  title,
  subtitle,
  actions,
  accent,
  children,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  accent?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={`bank-card${accent ? " is-accent" : ""}`}>
      <div className="bank-card-head">
        <div>
          <h3>{title}</h3>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
        {actions ? <div className="bank-card-actions">{actions}</div> : null}
      </div>
      <div className="bank-card-body">{children}</div>
    </section>
  );
}

function Kpi({
  label,
  value,
  sub,
  delta,
}: {
  label: string;
  value: string;
  sub?: string;
  delta?: string;
}) {
  return (
    <article className="bank-kpi">
      <span className="bank-kpi-label">{label}</span>
      <span className="bank-kpi-value">{value}</span>
      {sub ? <span className="bank-kpi-sub">{sub}</span> : null}
      {delta ? <span className="bank-kpi-delta">{delta}</span> : null}
    </article>
  );
}

function EmptyNote({ children }: { children: ReactNode }) {
  return (
    <div className="empty-state">
      <p>{children}</p>
    </div>
  );
}

function DlItem({
  label,
  value,
  mono,
}: {
  label: string;
  value: ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="dl-item">
      <span className="dl-key">{label}</span>
      <span className={mono ? "dl-val mono-cell" : "dl-val"}>{value}</span>
    </div>
  );
}

function QuotaBar({
  row,
  label,
  locale,
}: {
  row: QuotaRow;
  label: string;
  locale: Locale;
}) {
  const pct = quotaPct(row);
  const remaining = (row.total - row.used).toLocaleString();
  return (
    <div className="quota-row">
      <span className="quota-label">{label}</span>
      <div className="quota-figures">
        <span className="quota-used">{row.used.toLocaleString()}</span>
        <span className="quota-total">
          {t("home.quota.totalUnit", locale, {
            total: row.total.toLocaleString(),
          })}
        </span>
        <span className="quota-pct">
          {pct !== null ? t("home.quota.used", locale, { pct }) : "—"}
        </span>
      </div>
      <div className="quota-track">
        <div
          className="quota-fill"
          style={{ width: pct !== null ? `${pct}%` : "0%" }}
        />
      </div>
      <span className="quota-remaining">
        {row.total > 0 ? t("home.quota.remaining", locale, { remaining }) : "—"}
      </span>
    </div>
  );
}

function SlaRow({
  labelKey,
  value,
  target,
  breached,
  unit,
  locale,
}: {
  labelKey: "onTime" | "completion" | "response";
  value: number | null;
  target: string | null;
  breached: boolean;
  unit: "%" | "s";
  locale: Locale;
}) {
  const verdict = breached
    ? { tone: "danger", label: t("home.sla.breach", locale) }
    : value !== null && target !== null
      ? { tone: "success", label: t("home.sla.met", locale) }
      : { tone: "neutral", label: "N/A" };
  return (
    <div className="sla-row">
      <span className="sla-label">{t(`home.sla.${labelKey}`, locale)}</span>
      <div className="sla-values">
        <span className={breached ? "sla-value is-breach" : "sla-value"}>
          {value === null ? "N/A" : `${value}${unit}`}
        </span>
        <span className="sla-target">
          {target === null
            ? "API"
            : t("home.sla.target", locale, { target, unit })}
        </span>
      </div>
      <span className={`pill dot tone-${verdict.tone}`}>{verdict.label}</span>
    </div>
  );
}

function formatDateLabel(value?: string) {
  if (!value) return "—";
  const datePart = value.slice(0, 10);
  const match = datePart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match || !match[1] || !match[2] || !match[3]) return value;
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10) - 1;
  const day = parseInt(match[3], 10);
  const utcDate = new Date(Date.UTC(year, month, day, 12, 0, 0));
  const weekdays = ["週日", "週一", "週二", "週三", "週四", "週五", "週六"];
  return `${datePart} (${weekdays[utcDate.getUTCDay()]})`;
}

function formatCompactMoney(amount: number, locale: Locale) {
  if (amount >= 1_000_000) {
    const compact = (amount / 1_000_000).toFixed(amount >= 10_000_000 ? 0 : 2);
    return locale === "zh" ? `NT$ ${compact}M` : `NT$ ${compact}M`;
  }
  return formatMoney(amount, locale);
}

function formatMoney(amount: number, locale: Locale) {
  return new Intl.NumberFormat(locale === "zh" ? "zh-TW" : "en-US", {
    style: "currency",
    currency: "TWD",
    maximumFractionDigits: 0,
  }).format(amount);
}

// An open case that is neither a manual review nor a supply shortage (for
// example a dispatch timeout) belongs to the SLA group, but it is not a breach:
// only the metrics the API lists in breachedTargets are.
type HomeExceptionKind = ExceptionKind | "sla_exception";

type HomeException = {
  kind: HomeExceptionKind;
  tone: ExceptionTone;
  entity: string;
  href: string;
  params: Record<string, string>;
};

const isSlaKind = (kind: HomeExceptionKind) =>
  kind === "sla_breach" || kind === "sla_exception";

function mapExceptionKind(reasonCode: string): HomeExceptionKind {
  const normalized = (reasonCode ?? "").toLowerCase();
  if (normalized.includes("supply")) return "no_supply";
  if (normalized.includes("manual") || normalized.includes("review")) {
    return "manual_review";
  }
  return "sla_exception";
}

function buildOpenCase(
  contract: IssuerContractStatusRecord,
  item: IssuerContractExceptionRecord,
  program: string,
): HomeException {
  const kind = mapExceptionKind(item.reasonCode);
  const isSla = isSlaKind(kind);
  const entity = isSla ? contract.contractId : item.orderId;
  return {
    kind,
    tone: kind === "no_supply" ? "danger" : "warning",
    entity,
    href: isSla ? `/contracts/${entity}` : `/bookings/${entity}`,
    params: {
      program,
      entity,
      reason: item.reasonCode || "—",
      occurredAt: formatDateTime(item.occurredAt),
    },
  };
}

function buildConfirmedBreach(
  contract: IssuerContractStatusRecord,
  program: string,
  locale: Locale,
): HomeException {
  const attainment = contract.periodAttainment;
  const percent = (value: number | null) =>
    value === null ? t("home.ex.noData", locale) : `${value}%`;
  const metrics = (attainment?.breachedTargets ?? [])
    .map((metric) =>
      t("home.ex.sla_breach.metric", locale, {
        metric: t(`contracts.metric.${metric}`, locale),
        value: percent(metricValue(attainment, metric)),
        target: percent(metricTarget(contract, metric)),
      }),
    )
    .join(locale === "zh" ? "；" : "; ");
  return {
    kind: "sla_breach",
    tone: "warning",
    entity: contract.contractId,
    href: `/contracts/${contract.contractId}`,
    params: {
      program,
      entity: contract.contractId,
      period: attainment?.period || "—",
      metrics: metrics || t("home.ex.noData", locale),
      evaluatedAt: formatDateTime(attainment?.evaluatedAt),
    },
  };
}

// Every open case plus every breach the API has confirmed. "at_risk" alone is
// not listed: the API also reports it for a contract without a single trip.
function buildHomeExceptions(
  contracts: IssuerContractStatusRecord[],
  tenant: BankDemoTenant,
  locale: Locale,
): HomeException[] {
  return contracts.flatMap((contract) => {
    const program = tenantDisplayText(contract.displayName, tenant);
    const items = (contract.exceptions ?? [])
      .filter((item) => item.status === "open")
      .map((item) => buildOpenCase(contract, item, program));
    if (
      contract.status === "breached" ||
      (contract.periodAttainment?.breachedTargets ?? []).length > 0
    ) {
      items.push(buildConfirmedBreach(contract, program, locale));
    }
    return items;
  });
}

function buildQuotaRows(usage: TenantProgramUsageRecord[] = []): QuotaRow[] {
  return (usage ?? []).map((record) => ({
    program: record.programCode?.toLowerCase().includes("we")
      ? "worldElite"
      : "signature",
    used: record.tripsConsumed ?? 0,
    total: record.quotaTotal ?? 0,
  }));
}

function buildOverallQuota(rows: QuotaRow[]): QuotaRow {
  return {
    program: "all",
    used: rows.reduce((sum, row) => sum + row.used, 0),
    total: rows.reduce((sum, row) => sum + row.total, 0),
  };
}

// Both API rates are measured over the total trips of a contract, so that is
// also the weight across contracts. Contracts without a measured value are left
// out, and the target and the verdict always come from the contracts.
function buildSlaMetric(
  contracts: IssuerContractStatusRecord[],
  metric: IssuerContractSlaMetric,
) {
  let trips = 0;
  let weighted = 0;
  const targets = new Set<number>();
  for (const contract of contracts) {
    const value = metricValue(contract.periodAttainment, metric);
    const totalTrips = contract.periodAttainment?.totalTrips ?? 0;
    if (value === null || totalTrips <= 0) continue;
    trips += totalTrips;
    weighted += value * totalTrips;
    const target = metricTarget(contract, metric);
    if (target !== null) targets.add(target);
  }
  const low = Math.min(...targets);
  const high = Math.max(...targets);
  return {
    value: trips > 0 ? Number((weighted / trips).toFixed(1)) : null,
    target:
      targets.size === 0 ? null : low === high ? `${low}` : `${low}–${high}`,
    breached: contracts.some((contract) =>
      contract.periodAttainment?.breachedTargets?.includes(metric),
    ),
  };
}

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{
    bank?: string | string[];
    locale?: string | string[];
    role?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const locale = resolveLocale(params.locale);
  const tenant = resolveBankDemoTenant(params.bank);
  const session = getBankConsoleSession(tenant, locale, params.role);
  const view = roleView(toHomeRole(session.role));
  const bankQuery = bankConsoleHref("/", tenant, locale, session.role).split(
    "?",
  )[1];
  const snapshot = await loadBankHomeSnapshot(tenant.tenantId, session.role);
  const quotaPrograms = buildQuotaRows(snapshot.data.usage);
  const quotaAll = buildOverallQuota(quotaPrograms);
  const {
    ordersAvailable,
    contractsAvailable,
    usageAvailable,
    statementsAvailable,
  } = snapshot.data;
  // Finance does not see orders, so it counts and lists the SLA group only.
  const exceptions = buildHomeExceptions(
    snapshot.data.contracts,
    tenant,
    locale,
  ).filter((item) => view.seeOrders || isSlaKind(item.kind));
  const currentStatement =
    snapshot.data.statements && snapshot.data.statements.length > 0
      ? [...snapshot.data.statements].sort((left, right) =>
          (right.period ?? "").localeCompare(left.period ?? ""),
        )[0]
      : undefined;
  const onTimeSla = buildSlaMetric(
    snapshot.data.contracts,
    "pickup_punctuality",
  );
  const completionSla = buildSlaMetric(
    snapshot.data.contracts,
    "completion_rate",
  );
  const upcomingOrders = snapshot.data.orders.filter(
    (order) => order.state === "assigned" || order.state === "en_route",
  );
  const tallies = snapshot.data.tallies;
  // A figure from a source that did not answer is unknown, not zero.
  const orderFigure = (value: number) =>
    ordersAvailable ? value.toLocaleString() : "—";
  const exceptionFigure = (matches: (kind: HomeExceptionKind) => boolean) =>
    contractsAvailable
      ? String(exceptions.filter((item) => matches(item.kind)).length)
      : "—";

  return (
    <div className="page-shell bank-home" style={tenantIssuerVars(tenant)}>
      <header className="bank-home-head">
        <span className="eyebrow">{t("home.eyebrow", locale)}</span>
        <h1 className="bank-home-greeting">
          {t("home.greeting", locale, { name: session.actorName })}
          <span className="issuer-badge">{tenant.issuerCode}</span>
        </h1>
        <p className="bank-home-subtitle">
          {t("home.subtitle", locale, {
            date: formatDateLabel(snapshot.data.todayLabel),
            period: snapshot.data.period,
          })}
        </p>
        <div className="bank-home-meta">
          <span className="pill tone-issuer">{session.roleLabel}</span>
          <span className="bank-home-readonly">
            {t("home.readonly", locale)}
          </span>
        </div>
      </header>

      {snapshot.degradedMessage ? (
        <section className="bank-card">
          <div className="bank-card-body">{snapshot.degradedMessage}</div>
        </section>
      ) : null}

      <section className="bank-home-kpis">
        <Kpi
          label={t("home.kpi.orders", locale)}
          value={orderFigure(tallies.total)}
          sub={t("home.kpi.orders.sub", locale, {
            reserved: orderFigure(tallies.reserved),
            live: orderFigure(tallies.live),
            done: orderFigure(tallies.completed),
            cancelled: orderFigure(tallies.cancelled),
          })}
        />
        <Kpi
          label={t("home.kpi.quota", locale)}
          value={quotaPct(quotaAll) !== null ? `${quotaPct(quotaAll)}%` : "—"}
          sub={
            quotaAll.total > 0
              ? t("home.kpi.quota.sub", locale, {
                  used: quotaAll.used.toLocaleString(),
                  total: quotaAll.total.toLocaleString(),
                })
              : "—"
          }
        />
        <Kpi
          label={t("home.kpi.onTime", locale)}
          value={onTimeSla.value !== null ? `${onTimeSla.value}%` : "—"}
          delta={
            onTimeSla.target !== null
              ? t("home.kpi.onTime.delta", locale, {
                  target: onTimeSla.target,
                })
              : "—"
          }
        />
        {view.seeFinance ? (
          <Kpi
            label={t("home.kpi.statement", locale)}
            value={
              currentStatement
                ? formatCompactMoney(
                    currentStatement.totalIssuerPayableAmount ?? 0,
                    locale,
                  )
                : "—"
            }
            {...(currentStatement
              ? {
                  delta: t("home.kpi.statement.delta", locale, {
                    period: currentStatement.period,
                    due: currentStatement.dueAt
                      ? getTaipeiDateString(currentStatement.dueAt).slice(5, 10)
                      : "—",
                  }),
                }
              : {
                  delta: "—",
                })}
          />
        ) : (
          <Kpi
            label={t("home.kpi.exceptions", locale)}
            value={exceptionFigure(() => true)}
            delta={t("home.kpi.exceptions.delta", locale, {
              manual: exceptionFigure((kind) => kind === "manual_review"),
              supply: exceptionFigure((kind) => kind === "no_supply"),
              sla: exceptionFigure(isSlaKind),
            })}
          />
        )}
      </section>

      <div className="bank-home-grid">
        <div className="bank-home-col">
          {view.seeOrders ? (
            <Card
              title={t("home.upcoming.title", locale)}
              subtitle={
                ordersAvailable
                  ? t("home.upcoming.subtitle", locale, {
                      n: upcomingOrders.length,
                    })
                  : t("home.source.unavailable", locale)
              }
              actions={
                <a className="card-link" href={`/bookings?${bankQuery}`}>
                  {t("home.upcoming.cta", locale)} →
                </a>
              }
            >
              {upcomingOrders.length === 0 ? (
                <EmptyNote>
                  {t(
                    ordersAvailable
                      ? "home.upcoming.empty"
                      : "home.source.unavailableBody",
                    locale,
                  )}
                </EmptyNote>
              ) : (
                <div className="bank-table-scroll">
                  <table className="bank-table">
                    <thead>
                      <tr>
                        <th>{t("home.col.id", locale)}</th>
                        <th>{t("home.col.direction", locale)}</th>
                        <th>{t("home.col.flight", locale)}</th>
                        <th>{t("home.col.window", locale)}</th>
                        <th>{t("home.col.cardholder", locale)}</th>
                        <th>{t("home.col.state", locale)}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {upcomingOrders
                        .slice(0, UPCOMING_PREVIEW_LIMIT)
                        .map((order) => (
                          <tr key={order.orderId}>
                            <td className="bank-id">{order.orderNo}</td>
                            <td>
                              <span
                                className={`pill tone-${
                                  order.direction === "outbound"
                                    ? "info"
                                    : "neutral"
                                }`}
                              >
                                {t(`home.direction.${order.direction}`, locale)}
                              </span>
                            </td>
                            <td className="mono-cell">
                              {order.flightNo} · {order.terminal}
                            </td>
                            <td className="mono-cell">
                              {order.scheduledAt
                                ? order.scheduledAt
                                    .slice(5, 16)
                                    .replace("T", " ")
                                : "—"}
                            </td>
                            <td className="mono-cell muted">
                              {order.cardholderRefMasked}
                            </td>
                            <td>
                              <span className="pill dot tone-accent">
                                {order.state === "en_route"
                                  ? t("home.state.live", locale)
                                  : t("home.state.reserved", locale)}
                              </span>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          ) : null}

          {!view.seeOrders && view.seeFinance ? (
            currentStatement ? (
              <Card
                title={t("home.statement.title", locale, {
                  period: currentStatement.period,
                })}
                subtitle={t("home.statement.subtitle", locale)}
                actions={
                  <a className="card-link" href={`/statements?${bankQuery}`}>
                    {t("home.settlement.cta", locale)} →
                  </a>
                }
              >
                <div className="bank-dl cols-2">
                  <DlItem
                    label={t("home.settlement.period", locale)}
                    value={currentStatement.period}
                    mono
                  />
                  <DlItem
                    label={t("home.settlement.status", locale)}
                    value={
                      <span className="pill dot tone-warning">
                        {t("home.settlement.dueBadge", locale)}
                      </span>
                    }
                  />
                  <DlItem
                    label={t("home.settlement.trips", locale)}
                    value={t("home.settlement.tripsUnit", locale, {
                      trips: currentStatement.totalTrips,
                    })}
                    mono
                  />
                  <DlItem
                    label={t("home.settlement.total", locale)}
                    value={formatMoney(
                      currentStatement.totalIssuerPayableAmount,
                      locale,
                    )}
                    mono
                  />
                  <DlItem
                    label={t("home.settlement.issued", locale)}
                    value={
                      currentStatement.issuedAt
                        ? getTaipeiDateString(currentStatement.issuedAt)
                        : "—"
                    }
                    mono
                  />
                  <DlItem
                    label={t("home.settlement.due", locale)}
                    value={
                      currentStatement.dueAt
                        ? getTaipeiDateString(currentStatement.dueAt)
                        : "—"
                    }
                    mono
                  />
                </div>
              </Card>
            ) : (
              <Card
                title={t("home.settlement.title", locale)}
                subtitle={t("home.settlement.subtitle", locale)}
                actions={
                  <a className="card-link" href={`/statements?${bankQuery}`}>
                    {t("home.settlement.cta", locale)} →
                  </a>
                }
              >
                <EmptyNote>
                  {t(
                    statementsAvailable
                      ? "statements.empty"
                      : "home.source.unavailableBody",
                    locale,
                  )}
                </EmptyNote>
              </Card>
            )
          ) : null}

          <Card
            title={t("home.exceptions.title", locale)}
            subtitle={t("home.exceptions.subtitle", locale)}
            actions={
              <span className="pill tone-warning">
                {contractsAvailable
                  ? t("home.exceptions.badge", locale, { n: exceptions.length })
                  : t("home.source.unavailable", locale)}
              </span>
            }
          >
            {exceptions.length === 0 ? (
              <EmptyNote>
                {t(
                  contractsAvailable
                    ? "home.exceptions.empty"
                    : "home.source.unavailableBody",
                  locale,
                )}
              </EmptyNote>
            ) : null}
            <div className="exception-list">
              {exceptions
                .slice(0, EXCEPTION_PREVIEW_LIMIT)
                .map((exception, index) => (
                  <div
                    key={`${exception.entity}-${index}`}
                    className={`exception is-${exception.tone}`}
                  >
                    <div className="exception-head">
                      <strong>
                        {t(
                          `home.ex.${exception.kind}.title`,
                          locale,
                          exception.params,
                        )}
                      </strong>
                      <span className="exception-code">{exception.kind}</span>
                    </div>
                    <p>
                      {t(
                        `home.ex.${exception.kind}.body`,
                        locale,
                        exception.params,
                      )}
                    </p>
                    <a
                      className="card-link"
                      href={`${exception.href}?bank=${tenant.code}&locale=${locale}&role=${session.role}`}
                    >
                      {exception.entity} →
                    </a>
                  </div>
                ))}
            </div>
          </Card>
        </div>

        <div className="bank-home-col">
          {view.seeQuota ? (
            <Card
              title={t("home.quota.title", locale)}
              subtitle={t("home.quota.subtitle", locale)}
              accent
            >
              {usageAvailable ? (
                <QuotaBar
                  row={quotaAll}
                  label={t("home.program.all", locale)}
                  locale={locale}
                />
              ) : (
                <EmptyNote>
                  {t("home.source.unavailableBody", locale)}
                </EmptyNote>
              )}
              {quotaPrograms.map((row) => (
                <QuotaBar
                  key={`${row.program}-${row.total}`}
                  row={row}
                  label={t(`home.program.${row.program}`, locale)}
                  locale={locale}
                />
              ))}
            </Card>
          ) : null}

          {view.seeSla ? (
            <Card
              title={t("home.sla.title", locale)}
              subtitle={t("home.sla.subtitle", locale)}
            >
              <SlaRow
                labelKey="onTime"
                {...onTimeSla}
                unit="%"
                locale={locale}
              />
              <SlaRow
                labelKey="completion"
                {...completionSla}
                unit="%"
                locale={locale}
              />
              <SlaRow
                labelKey="response"
                value={null}
                target={null}
                breached={false}
                unit="s"
                locale={locale}
              />
              <p className="sla-note">{t("home.sla.note", locale)}</p>
            </Card>
          ) : null}

          {view.seeFinance && view.seeOrders ? (
            currentStatement ? (
              <Card
                title={t("home.settlement.title", locale)}
                subtitle={t("home.settlement.subtitle", locale)}
              >
                <div className="bank-dl cols-2">
                  <DlItem
                    label={t("home.settlement.period", locale)}
                    value={currentStatement.period}
                    mono
                  />
                  <DlItem
                    label={t("home.settlement.status", locale)}
                    value={
                      <span className="pill dot tone-warning">
                        {t("home.settlement.dueBadge", locale)}
                      </span>
                    }
                  />
                  <DlItem
                    label={t("home.settlement.total", locale)}
                    value={formatCompactMoney(
                      currentStatement.totalIssuerPayableAmount,
                      locale,
                    )}
                    mono
                  />
                  <DlItem
                    label={t("home.settlement.due", locale)}
                    value={
                      currentStatement.dueAt
                        ? getTaipeiDateString(currentStatement.dueAt).slice(
                            5,
                            10,
                          )
                        : "—"
                    }
                    mono
                  />
                </div>
              </Card>
            ) : (
              <Card
                title={t("home.settlement.title", locale)}
                subtitle={t("home.settlement.subtitle", locale)}
              >
                <EmptyNote>
                  {t(
                    statementsAvailable
                      ? "statements.empty"
                      : "home.source.unavailableBody",
                    locale,
                  )}
                </EmptyNote>
              </Card>
            )
          ) : null}

          {!view.seeFinance ? (
            <Card title={t("home.settlement.title", locale)}>
              <div className="empty-state">
                <span className="lock-dot" aria-hidden="true" />
                <p>{t("home.settlement.denied", locale)}</p>
              </div>
            </Card>
          ) : null}
        </div>
      </div>
    </div>
  );
}
