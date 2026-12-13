import { EmbedFrame, EmbedGate } from "@/components/ent-embed-screens";
import { getServerLocale } from "@/lib/server-locale";
import { getEmbedAccess } from "../access.server";
import { EmbedReview } from "../booking-flow";

export default async function EmbedReviewPage() {
  const locale = await getServerLocale();
  const access = await getEmbedAccess();
  if (access.kind !== "handoff-ok")
    return <EmbedGate locale={locale} kind={access.kind} />;
  if (!access.canBook)
    return <EmbedGate locale={locale} kind="unsupported-host" />;
  const { session, host, binding } = access;
  return (
    <EmbedFrame
      locale={locale}
      host={host}
      tenant={session.tenantName ?? session.tenantId}
    >
      <EmbedReview key={binding} locale={locale} binding={binding} />
    </EmbedFrame>
  );
}
