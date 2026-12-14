import Link from "next/link";
import { EmbedFrame, EmbedGate } from "@/components/ent-embed-screens";
import { entBtnStyle, ECard } from "@/components/ent-kit";
import { enterpriseThemeCompact as tc } from "@/lib/enterprise-theme";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import { getEmbedAccess } from "./access.server";

export default async function EmbedPage() {
  const locale = await getServerLocale();
  const access = await getEmbedAccess();
  if (access.kind !== "handoff-ok")
    return <EmbedGate locale={locale} kind={access.kind} />;
  const { session, host } = access;
  return (
    <EmbedFrame
      locale={locale}
      host={host}
      tenant={session.tenantName ?? session.tenantId}
    >
      <ECard t={tc} accent={tc.success}>
        <h1 style={{ fontSize: 20 }}>
          {t("embed.handoffOk.hero", undefined, locale)}
        </h1>
        <p>{session.displayName ?? session.actorId}</p>
        <Link
          href="/embed/home"
          style={entBtnStyle(tc, { variant: "primary", block: true })}
        >
          {t("embed.handoffOk.action.primary", undefined, locale)}
        </Link>
      </ECard>
    </EmbedFrame>
  );
}
