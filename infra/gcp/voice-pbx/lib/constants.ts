/**
 * Only PCMU/PCMA are validated carrier codecs per the provisioning runbook
 * (docs/03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md §4).
 * Asterisk codec names: ulaw = PCMU, alaw = PCMA.
 */
export const ALLOWED_CODECS: ReadonlySet<string> = new Set(["ulaw", "alaw"]);

/**
 * Broad/basic roles are never acceptable for the voice gateway service
 * account; runbook §6 requires minimal, explicit, non-default permissions.
 * Kept as a denylist purely to give a specific, named error message for the
 * best-known offenders; ALLOWED_SERVICE_ACCOUNT_ROLES below is the actual
 * fail-closed gate (an allowlist), since a denylist alone cannot reject
 * unknown/privileged roles it was never told about.
 */
export const DISALLOWED_SERVICE_ACCOUNT_ROLES: ReadonlySet<string> = new Set([
  "roles/editor",
  "roles/owner",
  "roles/viewer",
  "roles/iam.serviceAccountTokenCreator",
  "roles/iam.serviceAccountKeyAdmin",
]);

/**
 * The only roles the voice gateway service account may ever hold. Any role
 * not in this set is rejected (fail closed), regardless of whether it also
 * appears in DISALLOWED_SERVICE_ACCOUNT_ROLES above.
 */
export const ALLOWED_SERVICE_ACCOUNT_ROLES: ReadonlySet<string> = new Set([
  "roles/secretmanager.secretAccessor",
  "roles/logging.logWriter",
  "roles/monitoring.metricWriter",
]);

/** Google's IAP TCP forwarding source range; the only acceptable admin SSH source. */
export const IAP_ADMIN_CIDR = "35.235.240.0/20";

/**
 * RFC1918 private address blocks, as [network, prefix] pairs. An
 * admin-access CIDR is acceptable only if it is the exact IAP_ADMIN_CIDR or
 * fully contained within one of these blocks (not merely "starts with a
 * private-looking address" — see isCidrFullyWithinPrivateRange).
 */
export const RFC1918_BLOCKS: ReadonlyArray<{ network: string; prefix: number }> =
  [
    { network: "10.0.0.0", prefix: 8 },
    { network: "172.16.0.0", prefix: 12 },
    { network: "192.168.0.0", prefix: 16 },
  ];

export const SECRET_MANAGER_REF_PATTERN =
  /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/secrets\/[A-Za-z0-9_-]+\/versions\/(latest|[1-9][0-9]*)$/;

export const LOCAL_BIND_ADDRESSES: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
]);

export const MIN_RTP_PORT = 1024;
export const MAX_RTP_PORT = 65535;
export const MIN_PILOT_BOOT_DISK_GB = 30;
export const MAX_PILOT_BOOT_DISK_GB = 50;
export const MAX_OPTIONS_QUALIFY_SECONDS = 120;
export const WILDCARD_CIDRS: ReadonlySet<string> = new Set([
  "0.0.0.0/0",
  "::/0",
]);

/** Allowed negotiated packetization intervals (ms) for the carrier media contract. */
export const ALLOWED_PTIME_MS: ReadonlySet<number> = new Set([10, 20, 30]);

/** Allowed DTMF signaling modes; anything else is rejected (fail closed). */
export const ALLOWED_DTMF_MODES: ReadonlySet<string> = new Set([
  "rfc4733",
  "info",
]);

/**
 * Pinned Asterisk release and required module set for this pilot. A fixed,
 * named version keeps the deploy reproducible instead of tracking whatever
 * "latest" happens to resolve to at build time (runbook §2).
 */
export const ASTERISK_PINNED_VERSION = "20.11.1";
export const ASTERISK_PINNED_PACKAGE =
  "asterisk-20.11.1-cert2-GCP-pilot.tar.gz";
export const ASTERISK_REQUIRED_MODULES: ReadonlyArray<string> = [
  "res_pjsip.so",
  "res_pjsip_session.so",
  "res_pjsip_outbound_registration.so",
  "res_pjsip_authenticator_digest.so",
  "res_pjsip_dtmf_info.so",
  "res_stasis.so",
  "res_ari.so",
  "res_ari_applications.so",
  "res_ari_channels.so",
  "res_http_websocket.so",
  "chan_pjsip.so",
];
