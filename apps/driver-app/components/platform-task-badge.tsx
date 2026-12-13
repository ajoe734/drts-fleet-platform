import React from "react";
import { AuthorityBanner, PlatformBadge } from "@/components/ui";
import { useDriverLocale } from "@/lib/driver-locale-context";
import { driverMessage } from "@/lib/locale-presentation";

const PLATFORM_LABELS: Record<string, string> = {
  direct: "車隊派單",
  owned: "車隊派單",
  uber: "Uber",
  lyft: "Lyft",
  grab: "Grab",
  gojek: "Gojek",
  bolt: "Bolt",
  didi: "DiDi",
};

function humanizePlatformCode(platformCode: string) {
  return platformCode
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function normalizePlatformCode(platformCode: string | null | undefined) {
  const normalizedCode = platformCode?.trim().toLowerCase() ?? "owned";
  return normalizedCode.length > 0 ? normalizedCode : "owned";
}

export function isOwnedPlatformCode(code: string) {
  return code === "owned" || code === "direct";
}

export function getPlatformDisplayLabel(
  platformCode: string | null | undefined,
) {
  const code = normalizePlatformCode(platformCode);
  if (code === "direct" || code === "owned") {
    return driverMessage("m1740");
  }
  return PLATFORM_LABELS[code] ?? humanizePlatformCode(code);
}

export function PlatformTaskBadge({
  platformCode,
}: {
  platformCode: string | null;
}) {
  useDriverLocale();
  const code = normalizePlatformCode(platformCode);
  const label = getPlatformDisplayLabel(code);

  return (
    <PlatformBadge
      code={code}
      name={label}
      forwarded={!isOwnedPlatformCode(code)}
      size="sm"
    />
  );
}

export function PlatformAuthorityBanner({
  platformCode,
  description,
}: {
  platformCode: string | null;
  description: string;
}) {
  useDriverLocale();
  const code = normalizePlatformCode(platformCode);
  const label = getPlatformDisplayLabel(code);

  if (isOwnedPlatformCode(code)) {
    return (
      <AuthorityBanner
        title={driverMessage("m1740")}
        authorityLabel={driverMessage("m0409")}
        description={description}
        tone="owned"
        icon="shield-checkmark"
      />
    );
  }

  return (
    <AuthorityBanner
      title={driverMessage("m0321", [label])}
      authorityLabel={driverMessage("m0814")}
      description={description}
      tone="platform"
      icon="swap-horizontal"
    />
  );
}

export default PlatformTaskBadge;
