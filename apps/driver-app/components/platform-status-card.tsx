import { driverMessage } from "@/lib/locale-presentation";
import type {
  PlatformPresenceAdapterStatusRecord,
  PlatformPresenceRecord,
} from "@drts/contracts";

// Platform health helpers used by the shift and onboarding screens.

type TokenExpiryInfo = {
  label: string;
  urgency: "expired" | "urgent" | "warning" | "safe";
};

export interface PlatformHealthAssessment {
  canReceiveOrders: boolean;
  blockers: string[];
  statusLabel: string;
  statusTone: "healthy" | "warning" | "danger" | "neutral";
  adapterLabel: string;
  adapterTone: "healthy" | "warning" | "danger" | "neutral";
  readinessLabel: string;
  tokenInfo: TokenExpiryInfo;
}

function getTokenExpiryInfo(tokenExpiresAt: string | null): TokenExpiryInfo {
  if (!tokenExpiresAt) {
    return { label: driverMessage("m0394"), urgency: "safe" };
  }

  const now = new Date().getTime();
  const expiresAt = new Date(tokenExpiresAt).getTime();
  const remainingMs = expiresAt - now;

  if (remainingMs <= 0) {
    return { label: driverMessage("m0138"), urgency: "expired" };
  }

  const remainingMinutes = Math.max(0, Math.floor(remainingMs / 60000));
  const remainingHours = Math.floor(remainingMinutes / 60);

  if (remainingHours < 1) {
    return {
      label: driverMessage("m1269", [remainingMinutes]),
      urgency: "urgent",
    };
  }

  if (remainingHours < 24) {
    return {
      label: driverMessage("m1268", [remainingHours, remainingMinutes % 60]),
      urgency: "warning",
    };
  }

  const remainingDays = Math.floor(remainingHours / 24);
  return {
    label: driverMessage("m1270", [remainingDays, remainingHours % 24]),
    urgency: "safe",
  };
}

function getAdapterLabel(
  adapterStatus?: PlatformPresenceAdapterStatusRecord | null,
) {
  if (!adapterStatus || adapterStatus.status === "unknown") {
    return driverMessage("m0854");
  }

  switch (adapterStatus.status) {
    case "healthy":
      return driverMessage("m1245");
    case "degraded":
      return adapterStatus.blockingReason ?? driverMessage("m0354");
    default:
      return adapterStatus.blockingReason ?? driverMessage("m0369");
  }
}

function getAdapterTone(
  adapterStatus?: PlatformPresenceAdapterStatusRecord | null,
): "healthy" | "warning" | "danger" | "neutral" {
  if (!adapterStatus || adapterStatus.status === "unknown") {
    return "neutral";
  }

  switch (adapterStatus.status) {
    case "healthy":
      return "healthy";
    case "degraded":
      return "warning";
    default:
      return "danger";
  }
}

export function assessPlatformHealth(
  record: PlatformPresenceRecord,
  adapterStatus?: PlatformPresenceAdapterStatusRecord | null,
): PlatformHealthAssessment {
  const tokenInfo = getTokenExpiryInfo(record.tokenExpiresAt);
  const blockers: string[] = [];

  if (!record.accountId) {
    blockers.push(driverMessage("m0872"));
  }
  if (record.status !== "online") {
    blockers.push(driverMessage("m0504"));
  }
  if (tokenInfo.urgency === "expired") {
    blockers.push(driverMessage("m0366"));
  }
  if (record.reauthRequired) {
    blockers.push(driverMessage("m1508"));
  }
  if (record.eligibility === "pending") {
    blockers.push(driverMessage("m1435"));
  }
  if (record.eligibility === "ineligible") {
    blockers.push(driverMessage("m1434"));
  }
  if (adapterStatus?.status === "degraded") {
    blockers.push(driverMessage("m0372"));
  }
  if (adapterStatus?.status === "down") {
    blockers.push(driverMessage("m0371"));
  }

  const canReceiveOrders = blockers.length === 0;
  const attentionOnly =
    !canReceiveOrders &&
    blockers.every((reason) =>
      [
        driverMessage("m1508"),
        driverMessage("m1435"),
        driverMessage("m0372"),
      ].includes(reason),
    );

  const statusTone = canReceiveOrders
    ? tokenInfo.urgency === "warning" || tokenInfo.urgency === "urgent"
      ? "warning"
      : "healthy"
    : attentionOnly
      ? "warning"
      : "danger";

  return {
    canReceiveOrders,
    blockers,
    statusLabel: canReceiveOrders
      ? driverMessage("m0260")
      : attentionOnly
        ? driverMessage("m1509")
        : driverMessage("m0198"),
    statusTone,
    adapterLabel: getAdapterLabel(adapterStatus),
    adapterTone: getAdapterTone(adapterStatus),
    readinessLabel: canReceiveOrders
      ? driverMessage("m0457")
      : driverMessage("m0515", [blockers.join(driverMessage("m1739"))]),
    tokenInfo,
  };
}

export function getPlatformHealthSeverity(
  assessment: PlatformHealthAssessment,
): number {
  switch (assessment.statusTone) {
    case "danger":
      return 3;
    case "warning":
      return 2;
    case "healthy":
      return 1;
    default:
      return 0;
  }
}
