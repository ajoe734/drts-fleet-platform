import type { ReactNode } from "react";
import { EmbedDraftProvider } from "./booking-flow";

export default function EmbedLayout({ children }: { children: ReactNode }) {
  return <EmbedDraftProvider>{children}</EmbedDraftProvider>;
}
