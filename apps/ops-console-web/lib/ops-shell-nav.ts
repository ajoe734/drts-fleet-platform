import type { CanvasShellNavItem } from "@drts/ui-web";
import { t, type Locale } from "./translations";

const APPROVAL_QUEUE_ALLOWED_ROLES = new Set([
  "ops_approval_triage",
  "ops_manager",
  "ops_compliance",
]);

function compactNav(nav: CanvasShellNavItem[]): CanvasShellNavItem[] {
  const compacted: CanvasShellNavItem[] = [];
  for (const item of nav) {
    if ("divider" in item) {
      const previous = compacted[compacted.length - 1];
      if (!previous || "divider" in previous) {
        continue;
      }
    }
    compacted.push(item);
  }
  while (
    compacted.length > 0 &&
    "divider" in compacted[compacted.length - 1]!
  ) {
    compacted.pop();
  }
  return compacted;
}

export function buildOpsSosNav(locale: Locale): CanvasShellNavItem[] {
  return [
    {
      key: "sos-duty",
      divider: t("sos.nav.duty", locale, { appName: t("app.name", locale) }),
    },
    {
      key: "sos-board",
      href: "/sos/board",
      icon: "dispatch",
      label: t("sos.nav.board", locale),
    },
    {
      key: "sos",
      href: "/sos",
      icon: "incidents",
      label: t("sos.nav.sos", locale),
    },
    {
      key: "sos-trips",
      href: "/sos/trips",
      icon: "reports",
      label: t("sos.nav.trips", locale),
    },
    {
      key: "sos-records",
      href: "/sos/records",
      icon: "audit",
      label: t("sos.nav.records", locale),
    },
  ];
}

export function buildOpsShellNav(
  locale: Locale,
  roles: readonly string[] = [],
): CanvasShellNavItem[] {
  const canAccessApprovalQueue = roles.some((role) =>
    APPROVAL_QUEUE_ALLOWED_ROLES.has(role),
  );
  // DRTS_ENV is the deployment authority; an explicit unknown/empty value
  // must not fall back to a development NODE_ENV and expose demo navigation.
  const runtimeEnv = (process.env.DRTS_ENV ?? process.env.NODE_ENV ?? "")
    .trim()
    .toLowerCase();
  const showDemo = ["dev", "development", "demo"].includes(runtimeEnv);

  return compactNav([
    { divider: t("nav.group.workspaces", locale) },
    {
      key: "dashboard",
      href: "/dashboard",
      icon: "dashboard",
      label: t("nav.dashboard", locale),
    },
    ...(showDemo
      ? [
          {
            key: "external-service-demo",
            href: "/demo",
            icon: "reports",
            label: t("nav.externalServiceDemo", locale),
            matchPaths: ["/demo"],
          } satisfies CanvasShellNavItem,
        ]
      : []),
    { divider: t("nav.group.liveOps", locale) },
    {
      key: "dispatch",
      href: "/dispatch",
      icon: "dispatch",
      label: t("nav.dispatch", locale),
      matchPaths: ["/dispatch"],
    },
    {
      key: "callcenter",
      href: "/callcenter",
      icon: "callcenter",
      label: t("nav.callcenter", locale),
    },
    {
      key: "av-fallback",
      href: "/av-fallback",
      icon: "warn",
      label: t("nav.avFallback", locale),
      matchPaths: ["/av-fallback"],
    },
    ...buildOpsSosNav(locale),
    { divider: t("nav.group.casework", locale) },
    {
      key: "complaints",
      href: "/complaints",
      icon: "complaints",
      label: t("nav.complaints", locale),
    },
    {
      key: "incidents",
      href: "/incidents",
      icon: "incidents",
      label: t("nav.incidents", locale),
      matchPaths: ["/incidents"],
    },
    ...(canAccessApprovalQueue
      ? [
          {
            key: "approval-requests",
            href: "/approval-requests",
            icon: "audit",
            label: t("nav.approvalRequests", locale),
          } satisfies CanvasShellNavItem,
        ]
      : []),
    { divider: t("nav.group.monitoring", locale) },
    {
      key: "reports",
      href: "/reports",
      icon: "reports",
      label: t("nav.reports", locale),
    },
    {
      key: "revenue",
      href: "/revenue",
      icon: "revenue",
      label: t("nav.revenue", locale),
    },
    {
      key: "billing",
      href: "/billing",
      icon: "revenue",
      label: t("nav.billing", locale),
    },
    {
      key: "attendance",
      href: "/attendance",
      icon: "attendance",
      label: t("nav.attendance", locale),
    },
    {
      key: "leave",
      href: "/leave",
      icon: "attendance",
      label: t("nav.leave", locale),
    },
    {
      key: "maintenance",
      href: "/maintenance",
      icon: "maintenance",
      label: t("nav.maintenance", locale),
    },
    { divider: t("nav.group.registry", locale) },
    {
      key: "drivers",
      href: "/drivers",
      icon: "fleet",
      label: t("nav.drivers", locale),
    },
    {
      key: "vehicles",
      href: "/vehicles",
      icon: "vehicles",
      label: t("nav.vehicles", locale),
    },
    {
      key: "contracts",
      href: "/contracts",
      icon: "contracts",
      label: t("nav.contracts", locale),
    },
    {
      key: "feature-flags",
      href: "/feature-flags",
      icon: "flags",
      label: t("nav.featureFlags", locale),
    },
  ]);
}
