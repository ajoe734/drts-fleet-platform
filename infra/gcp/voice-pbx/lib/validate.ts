import {
  ALLOWED_CODECS,
  DISALLOWED_SERVICE_ACCOUNT_ROLES,
  IAP_ADMIN_CIDR,
  LOCAL_BIND_ADDRESSES,
  MAX_OPTIONS_QUALIFY_SECONDS,
  MAX_PILOT_BOOT_DISK_GB,
  MAX_RTP_PORT,
  MIN_PILOT_BOOT_DISK_GB,
  MIN_RTP_PORT,
  SECRET_MANAGER_REF_PATTERN,
  WILDCARD_CIDRS,
} from "./constants";
import type { VoicePbxPilotConfig } from "./types";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isValidIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

export function isValidCidr(value: string): boolean {
  const [ip, prefix] = value.split("/");
  if (!ip || prefix === undefined) return false;
  if (!isValidIpv4(ip)) return false;
  if (!/^\d{1,2}$/.test(prefix)) return false;
  const prefixNum = Number(prefix);
  return prefixNum >= 0 && prefixNum <= 32;
}

export function isWildcardCidr(value: string): boolean {
  return WILDCARD_CIDRS.has(value);
}

export function isPrivateOrLocalAddress(value: string): boolean {
  if (LOCAL_BIND_ADDRESSES.has(value)) return true;
  if (!isValidIpv4(value)) return false;
  const [a, b] = value.split(".").map(Number);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function pushIfMissing(
  errors: string[],
  value: unknown,
  message: string,
): void {
  if (!isNonEmptyString(value)) errors.push(message);
}

function validateCidrList(
  errors: string[],
  values: string[] | undefined,
  label: string,
): void {
  if (!values || values.length === 0) {
    errors.push(
      `${label} must be a non-empty CIDR list (fail closed on empty value)`,
    );
    return;
  }
  for (const cidr of values) {
    if (!isNonEmptyString(cidr)) {
      errors.push(`${label} contains an empty CIDR entry (fail closed)`);
      continue;
    }
    if (isWildcardCidr(cidr)) {
      errors.push(
        `${label} must not contain a wildcard CIDR "${cidr}" (fail closed)`,
      );
      continue;
    }
    if (!isValidCidr(cidr)) {
      errors.push(`${label} contains an invalid CIDR "${cidr}"`);
    }
  }
}

function validateSecretRef(
  errors: string[],
  value: string | undefined,
  label: string,
  required: boolean,
): void {
  if (!isNonEmptyString(value)) {
    if (required) {
      errors.push(
        `${label} must reference a Secret Manager secret (fail closed on empty value)`,
      );
    }
    return;
  }
  if (!SECRET_MANAGER_REF_PATTERN.test(value)) {
    errors.push(
      `${label} must be a Secret Manager resource reference (projects/<id>/secrets/<name>/versions/<latest|N>), not an inline value`,
    );
  }
}

export function validateVoicePbxPilotConfig(
  config: VoicePbxPilotConfig,
): string[] {
  const errors: string[] = [];
  const { carrier, gce, secrets } = config;

  pushIfMissing(errors, config.stasisAppName, "stasisAppName must be set");
  pushIfMissing(errors, config.ariUsername, "ariUsername must be set");

  if (
    !isNonEmptyString(config.ariBindAddress) ||
    !isPrivateOrLocalAddress(config.ariBindAddress)
  ) {
    errors.push(
      `ariBindAddress must be localhost or a private RFC1918 address, got "${config.ariBindAddress}" (ARI must never be public)`,
    );
  }
  if (
    !isNonEmptyString(config.websocketBindAddress) ||
    !isPrivateOrLocalAddress(config.websocketBindAddress)
  ) {
    errors.push(
      `websocketBindAddress must be localhost or a private RFC1918 address, got "${config.websocketBindAddress}" (chan_websocket must never be public)`,
    );
  }
  if (
    !Number.isInteger(config.ariBindPort) ||
    config.ariBindPort <= 0 ||
    config.ariBindPort > 65535
  ) {
    errors.push(
      `ariBindPort must be a valid TCP port, got ${config.ariBindPort}`,
    );
  }

  // --- carrier signaling/media CIDRs ---
  validateCidrList(errors, carrier?.signalingCidrs, "carrier.signalingCidrs");
  validateCidrList(errors, carrier?.mediaCidrs, "carrier.mediaCidrs");

  // --- transport / TLS exception ---
  if (
    carrier?.signalingTransport !== "tls" &&
    !isNonEmptyString(carrier?.nonTlsExceptionReason)
  ) {
    errors.push(
      "carrier.nonTlsExceptionReason must document why signalingTransport is not tls (fail closed on undocumented exception)",
    );
  }

  // --- media encryption (SRTP) ---
  if (
    carrier?.mediaEncryption === "no" ||
    !isNonEmptyString(carrier?.mediaEncryption)
  ) {
    errors.push(
      "carrier.mediaEncryption must be sdes or dtls; media must not be unencrypted",
    );
  }

  // --- codecs ---
  if (!carrier?.codecs || carrier.codecs.length === 0) {
    errors.push(
      "carrier.codecs must be a non-empty list (fail closed on empty value)",
    );
  } else {
    for (const codec of carrier.codecs) {
      if (!ALLOWED_CODECS.has(codec)) {
        errors.push(
          `carrier.codecs contains an incompatible codec "${codec}" (allowed: ulaw, alaw)`,
        );
      }
    }
  }

  // --- RTP port range ---
  const { rtpPortRangeStart, rtpPortRangeEnd } = carrier ?? {};
  if (
    !Number.isInteger(rtpPortRangeStart) ||
    !Number.isInteger(rtpPortRangeEnd) ||
    rtpPortRangeStart! < MIN_RTP_PORT ||
    rtpPortRangeEnd! > MAX_RTP_PORT ||
    rtpPortRangeStart! >= rtpPortRangeEnd!
  ) {
    errors.push(
      `carrier.rtpPortRangeStart/End must satisfy ${MIN_RTP_PORT} <= start < end <= ${MAX_RTP_PORT}, got ${rtpPortRangeStart}-${rtpPortRangeEnd}`,
    );
  }

  // --- auth mode ---
  if (
    carrier?.authMode === "register" &&
    !isNonEmptyString(carrier?.registerUsername)
  ) {
    errors.push(
      "carrier.registerUsername must be set when authMode is register",
    );
  }

  // --- OPTIONS qualify ---
  if (
    !Number.isInteger(carrier?.optionsQualifySeconds) ||
    carrier!.optionsQualifySeconds <= 0 ||
    carrier!.optionsQualifySeconds > MAX_OPTIONS_QUALIFY_SECONDS
  ) {
    errors.push(
      `carrier.optionsQualifySeconds must be an integer in (0, ${MAX_OPTIONS_QUALIFY_SECONDS}], got ${carrier?.optionsQualifySeconds}`,
    );
  }

  pushIfMissing(
    errors,
    carrier?.externalSignalingAddress,
    "carrier.externalSignalingAddress must be set",
  );
  pushIfMissing(
    errors,
    carrier?.externalMediaAddress,
    "carrier.externalMediaAddress must be set",
  );
  pushIfMissing(errors, carrier?.localNet, "carrier.localNet must be set");
  pushIfMissing(errors, carrier?.contactUri, "carrier.contactUri must be set");
  if (
    !Number.isInteger(carrier?.signalingPort) ||
    carrier!.signalingPort <= 0
  ) {
    errors.push(
      `carrier.signalingPort must be a positive integer, got ${carrier?.signalingPort}`,
    );
  }

  // --- GCE: static IP ---
  if (
    !isNonEmptyString(gce?.staticIpAddress) ||
    !isValidIpv4(gce.staticIpAddress)
  ) {
    errors.push(
      `gce.staticIpAddress must be a fixed, valid IPv4 address (fail closed on empty value), got "${gce?.staticIpAddress}"`,
    );
  } else if (gce.staticIpAddress === "0.0.0.0") {
    errors.push("gce.staticIpAddress must not be 0.0.0.0");
  }
  pushIfMissing(errors, gce?.staticIpName, "gce.staticIpName must be set");
  pushIfMissing(errors, gce?.projectId, "gce.projectId must be set");
  pushIfMissing(errors, gce?.region, "gce.region must be set");
  pushIfMissing(errors, gce?.zone, "gce.zone must be set");
  pushIfMissing(errors, gce?.instanceName, "gce.instanceName must be set");
  pushIfMissing(errors, gce?.machineType, "gce.machineType must be set");

  // --- GCE: pilot sizing assumptions ---
  if (
    !Number.isInteger(gce?.bootDiskSizeGb) ||
    gce!.bootDiskSizeGb < MIN_PILOT_BOOT_DISK_GB ||
    gce!.bootDiskSizeGb > MAX_PILOT_BOOT_DISK_GB
  ) {
    errors.push(
      `gce.bootDiskSizeGb must stay within the pilot sizing assumption [${MIN_PILOT_BOOT_DISK_GB}, ${MAX_PILOT_BOOT_DISK_GB}] GB, got ${gce?.bootDiskSizeGb}`,
    );
  }
  if (gce?.gpuCount !== 0) {
    errors.push(
      `gce.gpuCount must be 0; this pilot has no GPU assumption, got ${gce?.gpuCount}`,
    );
  }

  // --- GCE: minimal service account ---
  pushIfMissing(
    errors,
    gce?.serviceAccountEmail,
    "gce.serviceAccountEmail must be set",
  );
  if (!gce?.serviceAccountRoles || gce.serviceAccountRoles.length === 0) {
    errors.push(
      "gce.serviceAccountRoles must be a non-empty, explicit role list (fail closed on empty value)",
    );
  } else {
    for (const role of gce.serviceAccountRoles) {
      if (DISALLOWED_SERVICE_ACCOUNT_ROLES.has(role)) {
        errors.push(
          `gce.serviceAccountRoles must not include broad role "${role}" (minimal permissions only)`,
        );
      }
    }
  }

  // --- GCE: admin access restricted to IAP ---
  if (!gce?.adminAccessCidrs || gce.adminAccessCidrs.length === 0) {
    errors.push(
      "gce.adminAccessCidrs must be a non-empty list (fail closed on empty value)",
    );
  } else {
    for (const cidr of gce.adminAccessCidrs) {
      if (isWildcardCidr(cidr)) {
        errors.push(
          `gce.adminAccessCidrs must not contain a wildcard CIDR "${cidr}" (admin must be private/IAP only)`,
        );
      } else if (
        cidr !== IAP_ADMIN_CIDR &&
        !isPrivateOrLocalAddress(cidr.split("/")[0] ?? "")
      ) {
        errors.push(
          `gce.adminAccessCidrs entry "${cidr}" must be the IAP range (${IAP_ADMIN_CIDR}) or a private address`,
        );
      }
    }
  }

  // --- Secrets ---
  validateSecretRef(errors, secrets?.ariPassword, "secrets.ariPassword", true);
  validateSecretRef(
    errors,
    secrets?.sipDigestPassword,
    "secrets.sipDigestPassword",
    carrier?.authMode === "register",
  );

  return errors;
}
