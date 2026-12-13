import {
  ALLOWED_CODECS,
  ALLOWED_DTMF_MODES,
  ALLOWED_PILOT_MACHINE_TYPES,
  ALLOWED_PTIME_MS,
  ALLOWED_SERVICE_ACCOUNT_ROLES,
  DISALLOWED_SERVICE_ACCOUNT_ROLES,
  GCE_RESOURCE_NAME_PATTERN,
  IAP_ADMIN_CIDR,
  LOCAL_BIND_ADDRESSES,
  MAX_OPTIONS_QUALIFY_SECONDS,
  MAX_PILOT_BOOT_DISK_GB,
  MAX_RTP_PORT,
  MIN_PILOT_BOOT_DISK_GB,
  MIN_RTP_PORT,
  RFC1918_BLOCKS,
  SECRET_MANAGER_REF_PATTERN,
  SERVICE_ACCOUNT_EMAIL_PATTERN,
  SIP_USER_TOKEN_PATTERN,
  SUBNETWORK_RESOURCE_PATTERN,
  VPC_NETWORK_RESOURCE_PATTERN,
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

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Extracts the host (no scheme, no userinfo, no port) from a "sip(s):[user@]host[:port]" URI. */
export function extractSipHost(uri: string): string {
  const withoutScheme = uri.replace(/^sips?:/i, "");
  const atIndex = withoutScheme.indexOf("@");
  const hostAndPort =
    atIndex >= 0 ? withoutScheme.slice(atIndex + 1) : withoutScheme;
  return hostAndPort.split(":")[0] ?? "";
}

interface ParsedCidr {
  /** Network start address as an unsigned 32-bit integer. */
  start: number;
  /** Last address covered by the block (inclusive), as an unsigned 32-bit integer. */
  end: number;
  prefix: number;
}

function ipv4ToInt(ip: string): number {
  return (
    ip
      .split(".")
      .map(Number)
      .reduce((acc, octet) => (acc << 8) + octet, 0) >>> 0
  );
}

/**
 * Parses an already-syntax-valid ("isValidCidr") CIDR into its address
 * range. A prefix of /0 always yields the full 0.0.0.0-255.255.255.255
 * range regardless of the IP part — "203.0.113.1/0" is exactly as
 * unrestricted as "0.0.0.0/0", so callers must treat any zero-length
 * prefix as a wildcard (see isZeroLengthPrefixCidr).
 */
export function parseCidrRange(value: string): ParsedCidr | null {
  if (!isValidCidr(value)) return null;
  const [ip, prefixStr] = value.split("/");
  if (!ip || prefixStr === undefined) return null;
  const prefix = Number(prefixStr);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const start = (ipv4ToInt(ip) & mask) >>> 0;
  const hostBits = 32 - prefix;
  const size = hostBits >= 32 ? 0xffffffff : 2 ** hostBits - 1;
  const end = (start + size) >>> 0;
  return { start, end, prefix };
}

/** True for any syntactically valid CIDR whose prefix is /0 — covers every address, so it is a wildcard no matter which IP literal is written before the slash. */
export function isZeroLengthPrefixCidr(value: string): boolean {
  const parsed = parseCidrRange(value);
  return parsed !== null && parsed.prefix === 0;
}

/**
 * True only if the entire address range covered by `value` falls inside a
 * single RFC1918 private block. Checking just the first IP octet (as the
 * previous implementation did) lets a wide prefix like "10.0.0.0/7" pass
 * because its network address looks private, even though that /7 actually
 * spans into the public 11.0.0.0/8 block.
 */
export function isCidrFullyWithinPrivateRange(value: string): boolean {
  const range = parseCidrRange(value);
  if (!range) return false;
  return RFC1918_BLOCKS.some((block) => {
    const blockRange = parseCidrRange(`${block.network}/${block.prefix}`);
    if (!blockRange) return false;
    return range.start >= blockRange.start && range.end <= blockRange.end;
  });
}

export function isPrivateOrLocalAddress(value: string): boolean {
  if (LOCAL_BIND_ADDRESSES.has(value)) return true;
  if (!isValidIpv4(value)) return false;
  const [a, b] = value.split(".").map(Number);
  if (a === undefined || b === undefined) return false;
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
      continue;
    }
    if (isZeroLengthPrefixCidr(cidr)) {
      errors.push(
        `${label} entry "${cidr}" has a zero-length prefix, which covers every address just like a wildcard (fail closed)`,
      );
    }
  }
}

/**
 * Validates a value that is substituted verbatim into a rendered GCE
 * resource-name field (e.g. the instance name in gce-instance.yaml, the
 * reserved address name in reserved-ip-and-dns.yaml). Presence alone is
 * not enough: a provider-invalid name like "PBX_INVALID" would still
 * render successfully and could never actually be created (F6 — GCE
 * names reject uppercase letters, underscores, and spaces, and are
 * capped at 63 RFC1035-label characters).
 */
function validateGceResourceName(
  errors: string[],
  value: string | undefined,
  label: string,
): void {
  if (!isNonEmptyString(value)) {
    errors.push(`${label} must be set`);
    return;
  }
  if (!GCE_RESOURCE_NAME_PATTERN.test(value)) {
    errors.push(
      `${label} must be a valid GCE resource name (lowercase letters, digits, hyphens; must start with a letter and not end with a hyphen; 1-63 characters), got "${value}"`,
    );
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
  } else if (config.websocketBindAddress !== config.ariBindAddress) {
    // Asterisk's res_http_websocket (chan_websocket) rides on the same
    // built-in HTTP server as ARI (http.conf) — there is no independent
    // bind address for it in real Asterisk. Treating this as a separate,
    // independently valid field would validate a configuration that could
    // never actually be rendered into a working Asterisk deployment.
    errors.push(
      `websocketBindAddress ("${config.websocketBindAddress}") must equal ariBindAddress ("${config.ariBindAddress}"); chan_websocket and ARI share the same Asterisk HTTP server bind address and are not independently configurable`,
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

  // --- TLS material (required whenever signalingTransport === "tls") ---
  if (carrier?.signalingTransport === "tls") {
    const tls = carrier.tls;
    if (!tls) {
      errors.push(
        "carrier.tls must be set when signalingTransport is tls (fail closed on missing certificate/key/trust configuration)",
      );
    } else {
      pushIfMissing(
        errors,
        tls.certFile,
        "carrier.tls.certFile must be set when signalingTransport is tls",
      );
      pushIfMissing(
        errors,
        tls.privKeyFile,
        "carrier.tls.privKeyFile must be set when signalingTransport is tls",
      );
      pushIfMissing(
        errors,
        tls.caListFile,
        "carrier.tls.caListFile must be set when signalingTransport is tls",
      );
      validateSecretRef(
        errors,
        tls.certSecretRef,
        "carrier.tls.certSecretRef",
        true,
      );
      validateSecretRef(
        errors,
        tls.privKeySecretRef,
        "carrier.tls.privKeySecretRef",
        true,
      );
      if (
        tls.verifyServer !== true &&
        !isNonEmptyString(tls.verifyServerExceptionReason)
      ) {
        errors.push(
          "carrier.tls.verifyServerExceptionReason must document why verifyServer is not true (fail closed on undocumented exception)",
        );
      }
    }
  }

  // --- media encryption (SRTP) ---
  // Only SDES is modeled/rendered by this pilot. "dtls" is a real,
  // documented MediaEncryption value, but Asterisk's media_encryption=dtls
  // path requires a DTLS certificate/key (an ephemeral cert or an explicit
  // certfile) — res_rtp_asterisk.c fails setup with neither configured
  // (pinned 22.6.0 res/res_rtp_asterisk.c:2196-2205) — and this pilot does
  // not yet model, validate, or render that certificate/key/peer policy.
  // Fail closed on "dtls" rather than silently render a config that can
  // never actually negotiate DTLS-SRTP (F8); "no" (unencrypted) is never
  // allowed either.
  if (carrier?.mediaEncryption !== "sdes") {
    errors.push(
      `carrier.mediaEncryption must be sdes, got "${carrier?.mediaEncryption}"; dtls is not supported by this pilot (no DTLS certificate/key modeling) and unencrypted media ("no") is never allowed`,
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

  // --- ptime (negotiated packetization interval) ---
  if (!carrier?.ptimeMs || !ALLOWED_PTIME_MS.has(carrier.ptimeMs)) {
    errors.push(
      `carrier.ptimeMs must be one of ${[...ALLOWED_PTIME_MS].join(", ")} ms, got ${carrier?.ptimeMs}`,
    );
  }

  // --- DTMF mode ---
  if (!carrier?.dtmfMode || !ALLOWED_DTMF_MODES.has(carrier.dtmfMode)) {
    errors.push(
      `carrier.dtmfMode must be one of ${[...ALLOWED_DTMF_MODES].join(", ")}, got "${carrier?.dtmfMode}"`,
    );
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
  if (carrier?.authMode === "register") {
    if (!isNonEmptyString(carrier?.registerUsername)) {
      errors.push(
        "carrier.registerUsername must be set when authMode is register",
      );
    } else if (!SIP_USER_TOKEN_PATTERN.test(carrier.registerUsername)) {
      errors.push(
        `carrier.registerUsername "${carrier.registerUsername}" must contain only letters, digits, ".", "_", or "-": it is rendered as a literal Asterisk dialplan extension for the registered Contact user, and any other character would corrupt extensions.conf`,
      );
    }
    if (!isNonEmptyString(carrier?.registrarUri)) {
      errors.push(
        "carrier.registrarUri must be set when authMode is register (the carrier's registrar/SBC URI that the outbound REGISTER targets)",
      );
    } else {
      const registrarHost = extractSipHost(carrier.registrarUri);
      if (
        isNonEmptyString(carrier?.externalSignalingAddress) &&
        registrarHost === carrier.externalSignalingAddress
      ) {
        errors.push(
          `carrier.registrarUri ("${carrier.registrarUri}") must not point at this PBX's own externalSignalingAddress ("${carrier.externalSignalingAddress}") — REGISTER must target the carrier's registrar, not this PBX itself`,
        );
      }
    }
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
    carrier!.signalingPort <= 0 ||
    carrier!.signalingPort > 65535
  ) {
    errors.push(
      `carrier.signalingPort must be a valid TCP/UDP port (1-65535), got ${carrier?.signalingPort}`,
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
  } else if (
    isPrivateOrLocalAddress(gce.staticIpAddress) ||
    gce.staticIpAddress.startsWith("127.") ||
    gce.staticIpAddress.startsWith("169.254.")
  ) {
    errors.push(
      "gce.staticIpAddress must not use a private, loopback, or link-local address for the EXTERNAL pilot",
    );
  } else {
    // The reserved external IP (rendered as the GCE instance's NAT IP) must
    // be the same address PJSIP tells the carrier to reach for signaling
    // and media; otherwise the deployed instance's actual reachable
    // address would silently diverge from what pjsip.conf advertises, and
    // the carrier's RTP/signaling would never arrive at this instance.
    if (
      isNonEmptyString(carrier?.externalSignalingAddress) &&
      gce.staticIpAddress !== carrier.externalSignalingAddress
    ) {
      errors.push(
        `gce.staticIpAddress ("${gce.staticIpAddress}") must match carrier.externalSignalingAddress ("${carrier.externalSignalingAddress}") — the reserved external IP is the address this GCE instance actually answers on, so it must be the same address advertised to the carrier for signaling`,
      );
    }
    if (
      isNonEmptyString(carrier?.externalMediaAddress) &&
      gce.staticIpAddress !== carrier.externalMediaAddress
    ) {
      errors.push(
        `gce.staticIpAddress ("${gce.staticIpAddress}") must match carrier.externalMediaAddress ("${carrier.externalMediaAddress}") — the reserved external IP is the address this GCE instance actually answers on, so it must be the same address advertised to the carrier for media`,
      );
    }
  }
  validateGceResourceName(errors, gce?.staticIpName, "gce.staticIpName");
  pushIfMissing(errors, gce?.projectId, "gce.projectId must be set");
  pushIfMissing(errors, gce?.region, "gce.region must be set");
  pushIfMissing(errors, gce?.zone, "gce.zone must be set");
  validateGceResourceName(errors, gce?.instanceName, "gce.instanceName");
  pushIfMissing(errors, gce?.machineType, "gce.machineType must be set");

  // --- GCE: zone must actually be a zone within region (no provider schema
  // previously checked this, so a zone from an unrelated region silently
  // rendered an instance that could never attach to its own regional
  // subnetwork) ---
  if (isNonEmptyString(gce?.zone) && isNonEmptyString(gce?.region)) {
    const zoneWithinRegion = new RegExp(
      `^${escapeRegExpLiteral(gce.region)}-[a-z]$`,
    );
    if (!zoneWithinRegion.test(gce.zone)) {
      errors.push(
        `gce.zone ("${gce.zone}") must be a zone within gce.region ("${gce.region}") — a GCE zone is always "<region>-<letter>"; an instance cannot be created in a zone from a different region than its regional subnetwork (F6)`,
      );
    }
  }

  // --- GCE: machine type must be on the explicit pilot allowlist (a regex
  // like "family-standard-\d+" previously accepted impossible vCPU counts
  // such as e2-standard-0/n2-standard-999, and Arm-only families like t2a
  // that can never pair with this template's fixed amd64 image) (F6) ---
  if (
    isNonEmptyString(gce?.machineType) &&
    !ALLOWED_PILOT_MACHINE_TYPES.has(gce.machineType)
  ) {
    errors.push(
      `gce.machineType "${gce.machineType}" is not an approved pilot machine type (allowed: ${[...ALLOWED_PILOT_MACHINE_TYPES].join(", ")}); every entry is a real x86/amd64 predefined type compatible with this template's fixed amd64 image and the pilot's no-GPU sizing assumption (F6)`,
    );
  }

  // --- GCE: dedicated pilot network (never the implicit default VPC) ---
  pushIfMissing(errors, gce?.vpcNetwork, "gce.vpcNetwork must be set");
  pushIfMissing(errors, gce?.subnetwork, "gce.subnetwork must be set");
  if (isNonEmptyString(gce?.vpcNetwork)) {
    const vpcMatch = VPC_NETWORK_RESOURCE_PATTERN.exec(gce.vpcNetwork);
    if (!vpcMatch) {
      errors.push(
        `gce.vpcNetwork must be a full GCP network resource path ("projects/<project>/global/networks/<name>"), got "${gce.vpcNetwork}"`,
      );
    } else if (vpcMatch.groups!.project !== gce.projectId) {
      errors.push(
        `gce.vpcNetwork project "${vpcMatch.groups!.project}" must match gce.projectId "${gce.projectId}"`,
      );
    }
  }
  if (isNonEmptyString(gce?.subnetwork)) {
    const subnetMatch = SUBNETWORK_RESOURCE_PATTERN.exec(gce.subnetwork);
    if (!subnetMatch) {
      errors.push(
        `gce.subnetwork must be a full GCP subnetwork resource path ("projects/<project>/regions/<region>/subnetworks/<name>"), got "${gce.subnetwork}"`,
      );
    } else {
      if (subnetMatch.groups!.project !== gce.projectId) {
        errors.push(
          `gce.subnetwork project "${subnetMatch.groups!.project}" must match gce.projectId "${gce.projectId}"`,
        );
      }
      if (subnetMatch.groups!.region !== gce.region) {
        errors.push(
          `gce.subnetwork region "${subnetMatch.groups!.region}" must match gce.region "${gce.region}" (a subnetwork in the wrong region is a dangling reference even though the path is well-formed)`,
        );
      }
    }
  }

  // --- GCE: DNS record (both fields required together, or neither) ---
  const hasDnsRecordName = isNonEmptyString(gce?.dnsRecordName);
  const hasDnsManagedZone = isNonEmptyString(gce?.dnsManagedZone);
  if (hasDnsRecordName !== hasDnsManagedZone) {
    errors.push(
      "gce.dnsRecordName and gce.dnsManagedZone must be set together or not at all (fail closed on a dangling DNS reference)",
    );
  } else if (hasDnsRecordName && hasDnsManagedZone) {
    if (!/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}\.?$/i.test(gce!.dnsRecordName!)) {
      errors.push(
        `gce.dnsRecordName must be a fully-qualified domain name, got "${gce?.dnsRecordName}"`,
      );
    }
    // Cloud DNS managed zone names follow the same RFC1035-label schema as
    // GCE resource names (1-63 chars, lowercase letter first, letter/digit
    // last, lowercase letters/digits/hyphens only); a quoted-but-invalid
    // name like "PBX_INVALID" would render into reserved-ip-and-dns.yaml
    // successfully but could never reference a real Cloud DNS zone (F6).
    if (!GCE_RESOURCE_NAME_PATTERN.test(gce!.dnsManagedZone!)) {
      errors.push(
        `gce.dnsManagedZone must be a valid Cloud DNS managed zone name (lowercase letters, digits, hyphens; must start with a letter and not end with a hyphen; 1-63 characters), got "${gce.dnsManagedZone}"`,
      );
    }
  }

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
  if (isNonEmptyString(gce?.serviceAccountEmail)) {
    const saMatch = SERVICE_ACCOUNT_EMAIL_PATTERN.exec(
      gce.serviceAccountEmail,
    );
    if (!saMatch) {
      errors.push(
        `gce.serviceAccountEmail "${gce.serviceAccountEmail}" must be a GCP IAM service account email ("<name>@<project>.iam.gserviceaccount.com"), not an arbitrary string (F6)`,
      );
    } else if (saMatch.groups!.project !== gce.projectId) {
      errors.push(
        `gce.serviceAccountEmail project "${saMatch.groups!.project}" must match gce.projectId "${gce.projectId}" — a service account from another project can never be attached to this instance (F6)`,
      );
    }
  }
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
      } else if (!ALLOWED_SERVICE_ACCOUNT_ROLES.has(role)) {
        // A denylist alone cannot reject a role it was never told about
        // (e.g. roles/resourcemanager.projectIamAdmin); the allowlist is
        // the actual fail-closed gate.
        errors.push(
          `gce.serviceAccountRoles contains "${role}", which is not an approved minimal-permission role (allowed: ${[...ALLOWED_SERVICE_ACCOUNT_ROLES].join(", ")})`,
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
      if (!isNonEmptyString(cidr)) {
        errors.push(
          "gce.adminAccessCidrs contains an empty CIDR entry (fail closed)",
        );
        continue;
      }
      if (isWildcardCidr(cidr)) {
        errors.push(
          `gce.adminAccessCidrs must not contain a wildcard CIDR "${cidr}" (admin must be private/IAP only)`,
        );
        continue;
      }
      if (cidr === IAP_ADMIN_CIDR) {
        continue;
      }
      if (!isValidCidr(cidr)) {
        errors.push(`gce.adminAccessCidrs contains an invalid CIDR "${cidr}"`);
        continue;
      }
      if (isZeroLengthPrefixCidr(cidr)) {
        errors.push(
          `gce.adminAccessCidrs entry "${cidr}" has a zero-length prefix, which covers every address just like a wildcard (fail closed)`,
        );
        continue;
      }
      // Checking only the first octet (e.g. "10.x") previously let a wide
      // prefix like "10.0.0.0/7" pass even though that /7 actually spans
      // into the public 11.0.0.0/8 block; require the whole range to be
      // contained within a single RFC1918 block instead.
      if (!isCidrFullyWithinPrivateRange(cidr)) {
        errors.push(
          `gce.adminAccessCidrs entry "${cidr}" must be the IAP range (${IAP_ADMIN_CIDR}) or fully contained within a single RFC1918 private block (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16)`,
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
