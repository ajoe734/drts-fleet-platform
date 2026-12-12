"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { EnterpriseShell } from "@/components/enterprise-shell";
import type { EnterpriseShellSessionContext } from "@/lib/api-client";

export function EnterpriseAppFrame({
  children,
  env,
  sessionContext,
}: {
  children: ReactNode;
  env?: string | undefined;
  sessionContext?: EnterpriseShellSessionContext | null | undefined;
}) {
  const pathname = usePathname() ?? "";

  if (pathname.startsWith("/embed")) {
    return children;
  }

  return (
    <EnterpriseShell env={env} sessionContext={sessionContext}>
      {children}
    </EnterpriseShell>
  );
}
