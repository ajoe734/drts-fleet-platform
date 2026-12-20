import type {
  EmptyReason,
  TenantIntegrationReadinessItem,
} from "@drts/contracts";
import type { CanvasTone } from "@drts/ui-web";
import { type Locale, t } from "@/lib/translations";

/**
 * Pure readiness-display logic shared by `page.tsx` (JSX). Kept in a
 * dedicated `.ts` module so it can be unit-tested directly: this app's
 * vitest project has no JSX/TSX transform wired up (tsconfig `jsx:
 * "preserve"`, no React vite plugin), so any `.tsx` file fails to import
 * under vitest even for non-JSX exports.
 */

export const subsystemOrder: TenantIntegrationReadinessItem["subSystem"][] = [
  "api_keys",
  "webhooks",
  "notifications",
  "sla",
  "reports",
  "modules",
  "partner_entries",
];

export const subSystemMeta: Record<
  TenantIntegrationReadinessItem["subSystem"],
  {
    labelKey: string;
    code: string;
    href: string;
    fallbackDetailKey: string;
    emptyReason?: EmptyReason;
    emptyBodyKey?: string;
  }
> = {
  api_keys: {
    labelKey: "integrationGovernance.subsystem.apiKeys.label",
    code: "api_keys",
    href: "/api-keys",
    fallbackDetailKey: "integrationGovernance.subsystem.apiKeys.fallback",
  },
  webhooks: {
    labelKey: "integrationGovernance.subsystem.webhooks.label",
    code: "webhooks",
    href: "/webhooks",
    fallbackDetailKey: "integrationGovernance.subsystem.webhooks.fallback",
  },
  notifications: {
    labelKey: "integrationGovernance.subsystem.notifications.label",
    code: "notifications",
    href: "/settings#notifications",
    fallbackDetailKey: "integrationGovernance.subsystem.notifications.fallback",
  },
  sla: {
    labelKey: "integrationGovernance.subsystem.sla.label",
    code: "sla_profile",
    href: "/settings#sla",
    fallbackDetailKey: "integrationGovernance.subsystem.sla.fallback",
  },
  reports: {
    labelKey: "integrationGovernance.subsystem.reports.label",
    code: "reports",
    href: "/reports",
    fallbackDetailKey: "integrationGovernance.subsystem.reports.fallback",
  },
  modules: {
    labelKey: "integrationGovernance.subsystem.modules.label",
    code: "modules",
    href: "/settings",
    fallbackDetailKey: "integrationGovernance.subsystem.modules.fallback",
  },
  partner_entries: {
    labelKey: "integrationGovernance.subsystem.partnerEntries.label",
    code: "partner_entries",
    href: "/partner",
    fallbackDetailKey:
      "integrationGovernance.subsystem.partnerEntries.fallback",
    emptyReason: "not_provisioned",
    emptyBodyKey: "integrationGovernance.subsystem.partnerEntries.emptyBody",
  },
};

export function getSubSystemMeta(
  subSystem: TenantIntegrationReadinessItem["subSystem"],
) {
  return subSystemMeta[subSystem]!;
}

export function buildDisplayItems(
  items: TenantIntegrationReadinessItem[],
  locale: Locale,
) {
  const itemMap = new Map(items.map((item) => [item.subSystem, item]));

  return subsystemOrder.map((subSystem) => {
    const item = itemMap.get(subSystem);
    if (item) {
      return item;
    }

    const meta = getSubSystemMeta(subSystem);
    return {
      subSystem,
      status:
        meta.emptyReason === "not_provisioned" ? "not_provisioned" : "blocked",
      detail:
        meta.emptyReason === "not_provisioned"
          ? t(
              meta.emptyBodyKey ??
                "integrationGovernance.missing.notProvisioned",
              locale,
            )
          : t("integrationGovernance.missing.payload", locale),
    } satisfies TenantIntegrationReadinessItem;
  });
}

export function getStateVariant(
  items: TenantIntegrationReadinessItem[],
  locale: Locale,
) {
  if (items.every((item) => item.status === "ready")) {
    return {
      label: t("integrationGovernance.state.ready.label", locale),
      tone: "success" as CanvasTone,
      body: t("integrationGovernance.state.ready.body", locale),
    };
  }

  if (items.every((item) => item.status === "not_provisioned")) {
    return {
      label: t("integrationGovernance.state.firstSetup.label", locale),
      tone: "warn" as CanvasTone,
      body: t("integrationGovernance.state.firstSetup.body", locale),
    };
  }

  return {
    label: t("integrationGovernance.state.partial.label", locale),
    tone: "info" as CanvasTone,
    body: t("integrationGovernance.state.partial.body", locale),
  };
}
