import { EmbedGate } from "@/components/ent-embed-screens";
import { getServerLocale } from "@/lib/server-locale";

export default async function EmbedStatePage() {
  return <EmbedGate locale={await getServerLocale()} kind="consent-required" />;
}
