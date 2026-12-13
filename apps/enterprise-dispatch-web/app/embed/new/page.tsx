import { EmbedFrame, EmbedGate } from "@/components/ent-embed-screens";
import { createEnterpriseDispatchSessionClient } from "@/lib/api-client";
import { getServerLocale } from "@/lib/server-locale";
import { getEmbedAccess } from "../access.server";
import { EmbedNew } from "../booking-flow";

export default async function EmbedNewPage() {
  const locale = await getServerLocale();
  const access = await getEmbedAccess();
  if (access.kind !== "handoff-ok")
    return <EmbedGate locale={locale} kind={access.kind} />;
  if (!access.canBook)
    return <EmbedGate locale={locale} kind="unsupported-host" />;
  const { session, binding, host } = access;
  const directory = await createEnterpriseDispatchSessionClient(session)
    .getBookingDirectory()
    .catch(() => null);
  if (!directory) return <EmbedGate locale={locale} kind="degraded" />;
  const active = (row: { tenantId: string; activeFlag: boolean }) =>
    row.activeFlag && row.tenantId === session.tenantId;
  return (
    <EmbedFrame
      locale={locale}
      host={host}
      tenant={session.tenantName ?? session.tenantId}
    >
      <EmbedNew
        key={binding}
        locale={locale}
        binding={binding}
        bookedBy={session.displayName ?? ""}
        passengers={directory.passengers
          .filter(active)
          .map((row) => row.fullName)}
        addresses={directory.addresses
          .filter(active)
          .map((row) => row.addressText)}
        centers={directory.costCenters
          .filter(active)
          .map(({ code, name }) => ({ code, name }))}
      />
    </EmbedFrame>
  );
}
