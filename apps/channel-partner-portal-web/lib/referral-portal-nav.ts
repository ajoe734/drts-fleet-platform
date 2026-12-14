import type { CanvasShellNavItem } from "@drts/ui-web";
import { t, type Locale } from "./translations";

export function buildReferralPortalNav(locale: Locale): CanvasShellNavItem[] {
  return [
    { divider: t("referral.nav.workspace", locale) },
    {
      key: "ref-dashboard",
      href: "/dashboard",
      icon: "dashboard",
      label: t("referral.nav.dashboard", locale),
    },
    {
      key: "ref-usage",
      href: "/usage",
      icon: "reports",
      label: t("referral.nav.usage", locale),
    },
    {
      key: "ref-entry-preview",
      href: "/entry-preview",
      icon: "adapters",
      label: t("referral.nav.entryPreview", locale),
    },
    { divider: t("referral.nav.revenue", locale) },
    {
      key: "ref-statements",
      href: "/statements",
      icon: "billing",
      label: t("referral.nav.statements", locale),
    },
  ];
}
