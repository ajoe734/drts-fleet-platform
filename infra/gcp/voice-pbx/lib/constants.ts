/**
 * Only PCMU/PCMA are validated carrier codecs per the provisioning runbook
 * (docs/03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md §4).
 * Asterisk codec names: ulaw = PCMU, alaw = PCMA.
 */
export const ALLOWED_CODECS: ReadonlySet<string> = new Set(["ulaw", "alaw"]);

/**
 * Broad/basic roles are never acceptable for the voice gateway service
 * account; runbook §6 requires minimal, explicit, non-default permissions.
 */
export const DISALLOWED_SERVICE_ACCOUNT_ROLES: ReadonlySet<string> = new Set([
  "roles/editor",
  "roles/owner",
  "roles/viewer",
  "roles/iam.serviceAccountTokenCreator",
  "roles/iam.serviceAccountKeyAdmin",
]);

/** Google's IAP TCP forwarding source range; the only acceptable admin SSH source. */
export const IAP_ADMIN_CIDR = "35.235.240.0/20";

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
