import type { PlatformTenantModule } from "@drts/contracts";
import type { CanvasTone } from "@drts/ui-web";
import { t as defaultTranslate } from "@/lib/translations";

export const TENANT_CONSOLE_BRAND = "DRTS";
export const TENANT_CONSOLE_VERSION = "v0.1.0";

type Translate = (key: string) => string;

type TenantNavIcon =
  | "home"
  | "bookings"
  | "bell"
  | "plus"
  | "passengers"
  | "addresses"
  | "billing"
  | "flags"
  | "reports"
  | "apiKeys"
  | "webhooks"
  | "integrationGov"
  | "sla"
  | "audit"
  | "users";

type TenantNavDivider = {
  divider: string;
};

export type TenantNavItem = {
  key: string;
  href: string;
  label: string;
  icon: TenantNavIcon;
  badge?: string;
  badgeTone?: CanvasTone;
  matchPaths?: string[];
  requiredModule?: PlatformTenantModule;
};

export type TenantNavEntry = TenantNavDivider | TenantNavItem;

export type TenantNavOptions = {
  pendingBookingsCount?: number | null | undefined;
  enabledModules?: readonly PlatformTenantModule[] | null | undefined;
};

export function isNavItemEnabledForModules(
  item: TenantNavItem,
  enabledModules: readonly PlatformTenantModule[] | null | undefined,
): boolean {
  if (!item.requiredModule || enabledModules == null) {
    return true;
  }
  return enabledModules.includes(item.requiredModule);
}

function formatPendingBookingsBadge(
  count: number | null | undefined,
): string | undefined {
  if (typeof count !== "number" || !Number.isFinite(count)) {
    return undefined;
  }
  const normalized = Math.floor(count);
  return normalized > 0 ? String(normalized) : undefined;
}

export function createTenantNavEntries(
  t: Translate,
  options?: TenantNavOptions,
): TenantNavEntry[] {
  const bookingsBadge = formatPendingBookingsBadge(
    options?.pendingBookingsCount,
  );
  const enabledModules = options?.enabledModules;
  const sections: Array<{ divider: string; items: TenantNavItem[] }> = [
    {
      divider: t("shell.nav.workspace"),
      items: [
        { key: "home", href: "/", icon: "home", label: t("nav.home") },
        {
          key: "bookings",
          href: "/bookings",
          icon: "bookings",
          label: t("nav.bookings"),
          ...(bookingsBadge
            ? { badge: bookingsBadge, badgeTone: "accent" as const }
            : {}),
          matchPaths: ["/bookings"],
          requiredModule: "enterprise_dispatch",
        },
        {
          key: "newbooking",
          href: "/bookings/new",
          icon: "plus",
          label: t("nav.newBooking"),
          requiredModule: "enterprise_dispatch",
        },
      ],
    },
    {
      divider: t("shell.nav.directory"),
      items: [
        {
          key: "passengers",
          href: "/passengers",
          icon: "passengers",
          label: t("nav.passengers"),
          requiredModule: "enterprise_dispatch",
        },
        {
          key: "addresses",
          href: "/addresses",
          icon: "addresses",
          label: t("nav.addresses"),
          requiredModule: "enterprise_dispatch",
        },
        {
          key: "costcenter",
          href: "/cost-centers",
          icon: "billing",
          label: t("nav.costCenters"),
          requiredModule: "enterprise_dispatch",
        },
        {
          key: "rules",
          href: "/rules",
          icon: "flags",
          label: t("nav.rules"),
          matchPaths: ["/approval-requests"],
          requiredModule: "enterprise_dispatch",
        },
      ],
    },
    {
      divider: t("shell.nav.access"),
      items: [
        {
          key: "users",
          href: "/users",
          icon: "users",
          label: t("nav.users"),
        },
        {
          key: "sessions",
          href: "/sessions",
          icon: "users",
          label: t("nav.sessions"),
        },
      ],
    },
    {
      divider: t("shell.nav.notifications"),
      items: [
        {
          key: "notifications",
          href: "/notifications",
          icon: "bell",
          label: t("nav.notifications"),
        },
        {
          key: "sla",
          href: "/sla",
          icon: "sla",
          label: t("nav.sla"),
        },
      ],
    },
    {
      divider: t("shell.nav.finance"),
      items: [
        {
          key: "billing",
          href: "/billing",
          icon: "billing",
          label: t("nav.billing"),
          requiredModule: "billing",
        },
        {
          key: "invoices",
          href: "/invoices",
          icon: "billing",
          label: t("nav.invoices"),
          requiredModule: "billing",
        },
        {
          key: "reports",
          href: "/reports",
          icon: "reports",
          label: t("nav.reports"),
          requiredModule: "reporting",
        },
      ],
    },
    {
      divider: t("shell.nav.integration"),
      items: [
        {
          key: "apikeys",
          href: "/api-keys",
          icon: "apiKeys",
          label: t("nav.apiKeys"),
        },
        {
          key: "webhooks",
          href: "/webhooks",
          icon: "webhooks",
          label: t("nav.webhooks"),
          requiredModule: "webhooks",
        },
        {
          key: "integration-governance",
          href: "/integration-governance",
          icon: "integrationGov",
          label: t("nav.integrationGovernance"),
        },
      ],
    },
    {
      divider: t("shell.nav.system"),
      items: [
        {
          key: "featureflags",
          href: "/feature-flags",
          icon: "flags",
          label: t("nav.featureFlags"),
        },
        {
          key: "settings",
          href: "/settings",
          icon: "flags",
          label: t("nav.settings"),
        },
        {
          key: "audit",
          href: "/audit",
          icon: "audit",
          label: t("nav.audit"),
        },
      ],
    },
  ];

  const entries: TenantNavEntry[] = [];
  for (const section of sections) {
    const visibleItems = section.items.filter((item) =>
      isNavItemEnabledForModules(item, enabledModules),
    );
    if (visibleItems.length === 0) {
      continue;
    }
    entries.push({ divider: section.divider }, ...visibleItems);
  }
  return entries;
}

export const tenantNavEntries = createTenantNavEntries(defaultTranslate);

export const tenantNavItems = tenantNavEntries.filter(
  (entry): entry is TenantNavItem => "href" in entry,
);

export function isNavItemActive(pathname: string, item: TenantNavItem) {
  const matches = [item.href, ...(item.matchPaths ?? [])];
  return matches.some(
    (match) => pathname === match || pathname.startsWith(`${match}/`),
  );
}

export function findNavItem(
  pathname: string,
  entries: TenantNavEntry[] = tenantNavEntries,
) {
  const items = entries.filter(
    (entry): entry is TenantNavItem => "href" in entry,
  );
  const itemsBySpecificity = [...items].sort((left, right) => {
    return right.href.length - left.href.length;
  });

  for (const item of itemsBySpecificity) {
    if (isNavItemActive(pathname, item)) {
      return item;
    }
  }

  return items[0] ?? null;
}
