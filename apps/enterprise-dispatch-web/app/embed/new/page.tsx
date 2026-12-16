import { EmbedFrame, EmbedGate } from "@/components/ent-embed-screens";
import { createEnterpriseDispatchSessionClient } from "@/lib/api-client";
import { getServerLocale } from "@/lib/server-locale";
import { embedFailure, getEmbedAccess } from "../access.server";
import { embedDirectory } from "../directory";
import { EmbedNew } from "../booking-flow";

export default async function EmbedNewPage() {
  const locale = await getServerLocale();
  const access = await getEmbedAccess();
  if (access.kind !== "handoff-ok")
    return <EmbedGate locale={locale} kind={access.kind} />;
  if (!access.canBook)
    return <EmbedGate locale={locale} kind="unsupported-host" />;
  const { session, binding, host } = access;
  let directory;
  try {
    directory = embedDirectory(
      await createEnterpriseDispatchSessionClient(
        session,
      ).getBookingDirectory(),
      session.tenantId,
    );
  } catch (error) {
    return <EmbedGate locale={locale} kind={embedFailure(error)} />;
  }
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
        {...directory}
      />
    </EmbedFrame>
  );
}
