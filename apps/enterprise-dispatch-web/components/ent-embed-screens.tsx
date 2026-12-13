import Link from "next/link";
import type { ReactNode } from "react";
import type { EmbedDenial } from "@/app/embed/access.server";
import { ECard, EIcon, entBtnStyle } from "@/components/ent-kit";
import { enterpriseThemeCompact as tc } from "@/lib/enterprise-theme";
import {
  t as translate,
  type Locale,
  type TranslationKey,
} from "@/lib/translations";

export function EmbedFrame({
  locale,
  children,
  host,
  tenant,
}: {
  locale: Locale;
  children: ReactNode;
  host?: string;
  tenant?: string;
}) {
  return (
    <div
      style={{
        minHeight: "100dvh",
        color: tc.ink,
        background: tc.bg,
        fontFamily: tc.sans,
      }}
    >
      <div style={{ background: tc.primaryHi, color: "#fff" }}>
        <div
          style={{
            maxWidth: 480,
            margin: "auto",
            padding: "16px",
            display: "flex",
            alignItems: "center",
            gap: 10,
          }}
        >
          <EIcon name="building" size={20} />
          <div style={{ flex: 1 }}>
            <strong>{translate("shell.embed.title", undefined, locale)}</strong>
            <div style={{ fontSize: 12, marginTop: 3 }}>
              {host && tenant
                ? [tenant, host].join(" · ")
                : translate("embed.caption", undefined, locale)}
            </div>
          </div>
          <span style={{ fontFamily: tc.mono, fontSize: 11 }}>webview</span>
        </div>
      </div>
      <main
        style={{
          display: "grid",
          gap: tc.gap,
          maxWidth: 480,
          margin: "auto",
          padding: 16,
        }}
      >
        {children}
      </main>
    </div>
  );
}

const messages = {
  "fallback-to-web": [
    "embed.fallbackToWeb.hero",
    "embed.fallbackToWeb.nextBody",
  ],
  "reauth-required": [
    "embed.reauthRequired.hero",
    "embed.reauthRequired.banner",
  ],
  "unsupported-host": [
    "embed.unsupportedHost.hero",
    "embed.unsupportedHost.reasonBody",
  ],
  "consent-required": ["embed.consentRequired.heading", "embed.consentHelp"],
  degraded: ["gate.degraded.title", "gate.degraded.subtitle"],
} satisfies Record<EmbedDenial, [TranslationKey, TranslationKey]>;

export function EmbedGate({
  kind,
  locale,
}: {
  kind: EmbedDenial;
  locale: Locale;
}) {
  const [title, body] = messages[kind];
  return (
    <EmbedFrame locale={locale}>
      <ECard t={tc} accent={kind === "unsupported-host" ? tc.danger : tc.warn}>
        <div data-embed-state={kind}>
          <EIcon name="shield" size={26} style={{ color: tc.primary }} />
          <h1 style={{ fontSize: 20, margin: "12px 0 8px" }}>
            {translate(title, undefined, locale)}
          </h1>
          <p style={{ lineHeight: 1.6, fontSize: 14, color: tc.ink2 }}>
            {translate(body, undefined, locale)}
          </p>
          <Link
            href="/"
            style={entBtnStyle(tc, { variant: "primary", block: true })}
          >
            {translate("embed.fallbackToWeb.action.primary", undefined, locale)}
          </Link>
        </div>
      </ECard>
    </EmbedFrame>
  );
}
