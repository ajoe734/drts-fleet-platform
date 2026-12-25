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
 *
 * roles/secretmanager.secretAccessor is deliberately excluded: granting it
 * here would bind it project-wide, which is strictly broader than — and
 * redundant with — the per-secret secretAccessor bindings already rendered
 * in secret-manager-plan.yaml (render.ts renderSecretIamBindingYaml, F6).
 * Allowing it in this list would silently reintroduce the unscoped grant
 * F6 removed.
 */
export const ALLOWED_SERVICE_ACCOUNT_ROLES: ReadonlySet<string> = new Set([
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

/**
 * GCE resource-name constraint (applies to instance names, reserved
 * external address names, and most other GCE resource names): RFC1035
 * label syntax — starts with a lowercase letter, followed by up to 62
 * lowercase letters, digits, or hyphens, and must not end with a hyphen
 * (1-63 characters total). Uppercase letters, underscores, and spaces
 * (e.g. a literal "PBX_INVALID" or "Voice Pilot") are never valid
 * regardless of length.
 * https://docs.cloud.google.com/compute/docs/naming-resources
 */
export const GCE_RESOURCE_NAME_PATTERN = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * GCP IAM service account email: "<name>@<project>.iam.gserviceaccount.com".
 * The captured `project` group must also match gce.projectId — a service
 * account from a different project can never actually be attached to this
 * instance, even though the email string itself is well-formed (F6).
 */
export const SERVICE_ACCOUNT_EMAIL_PATTERN =
  /^[a-z][a-z0-9-]{4,28}[a-z0-9]@(?<project>[a-z][a-z0-9-]{4,28}[a-z0-9])\.iam\.gserviceaccount\.com$/;

/**
 * Explicit, offline allowlist of real GCE predefined machine types approved
 * for this pilot's sizing assumption (no GPU, modest boot disk — see
 * MIN/MAX_PILOT_BOOT_DISK_GB). A regex like "family-standard-\d+" previously
 * matched impossible sizes (e2-standard-0, n2-standard-999 — no such vCPU
 * count is ever sold) and Arm-only families (t2a-*), which can never be
 * paired with this template's fixed `image: ubuntu-2404-lts-amd64` in
 * gce-instance.yaml.template — GCE itself would reject that combination at
 * creation time (F6). Every entry below is a real x86/amd64 predefined type
 * at or below the pilot's modest capacity assumption; accelerator-optimized
 * families (a2, a3, g2, ...) are excluded since gce.gpuCount must be 0, and
 * memory-optimized families (m1, m2, ...) are excluded as oversized for a
 * pilot. An offline allowlist suffices here since adding a genuinely new
 * approved pilot size is a deliberate, reviewed change, not a runtime value.
 * https://docs.cloud.google.com/compute/docs/general-purpose-machines
 * https://docs.cloud.google.com/compute/docs/instances/arm-on-compute
 */
export const ALLOWED_PILOT_MACHINE_TYPES: ReadonlySet<string> = new Set([
  "e2-micro",
  "e2-small",
  "e2-medium",
  "e2-standard-2",
  "e2-standard-4",
  "e2-standard-8",
  "n2-standard-2",
  "n2-standard-4",
  "n2-standard-8",
  "n1-standard-1",
  "n1-standard-2",
  "n1-standard-4",
]);

/**
 * Full GCP network resource path, e.g.
 * "projects/<project>/global/networks/<name>" — a bare name or a
 * malformed string (such as "garbage") can never resolve to any real VPC,
 * so it must fail validation rather than render a plan that silently
 * references nothing.
 */
export const VPC_NETWORK_RESOURCE_PATTERN =
  /^projects\/(?<project>[a-z][a-z0-9-]{4,28}[a-z0-9])\/global\/networks\/[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * Full GCP subnetwork resource path, e.g.
 * "projects/<project>/regions/<region>/subnetworks/<name>". The captured
 * project/region must also match gce.projectId/gce.region — a subnetwork
 * resource path in the wrong region is a dangling reference even though
 * the string itself is well-formed.
 */
export const SUBNETWORK_RESOURCE_PATTERN =
  /^projects\/(?<project>[a-z][a-z0-9-]{4,28}[a-z0-9])\/regions\/(?<region>[a-z][a-z0-9-]*[a-z0-9])\/subnetworks\/[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * Safe characters for a SIP digest username that is also rendered as a
 * literal Asterisk dialplan extension (see render.ts's contact-extension
 * route for F7) — anything outside this set (e.g. a comma or space) would
 * corrupt the generated extensions.conf syntax.
 */
export const SIP_USER_TOKEN_PATTERN = /^[A-Za-z0-9._-]+$/;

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
 *
 * The list includes the loadable dependencies declared by the pinned
 * Asterisk modules plus the ARI event stream, PJSIP audio SDP handler,
 * SRTP, carrier authentication, dialplan loading, and media bridges used by the pilot.
 *
 * func_callerid.so provides the CALLERID() function the inbound dialplan
 * passes to Stasis as the caller number. res_ari_asterisk.so serves
 * GET /ari/asterisk/info, which the Worker reads to identify the PBX instance.
 * bridge_holding.so is the only bridge technology with the holding capability;
 * ARI /channels/{id}/dial parks the agent channel there before sending INVITE.
 * res_pjsip_caller_id.so copies the caller number from the inbound INVITE to
 * the channel. Without it CALLERID(num) stays empty. The API needs its dialogue
 * snapshot key before a PBX with this module is deployed (see README.md).
 *
 * chan_websocket.so (the WebSocket *channel* driver the runbook's
 * chan_websocket configuration depends on) is only available starting
 * Asterisk 20.16.0 / 22.6.0 — res_http_websocket.so is merely the
 * underlying HTTP/WebSocket transport (used by ARI's event stream too) and
 * does not by itself provide that channel driver.
 * https://docs.asterisk.org/Configuration/Channel-Drivers/WebSocket/
 */
export const ASTERISK_PINNED_VERSION = "22.12.0";
export const ASTERISK_PINNED_PACKAGE = "asterisk-22.12.0.tar.gz";
export const ASTERISK_REQUIRED_MODULES: ReadonlyArray<string> = [
  "res_pjsip.so",
  "res_pjsip_session.so",
  "res_pjsip_outbound_registration.so",
  "res_pjsip_authenticator_digest.so",
  "res_pjsip_caller_id.so",
  "res_pjsip_dtmf_info.so",
  "res_stasis.so",
  "app_stasis.so",
  "res_ari.so",
  "res_ari_applications.so",
  "res_ari_asterisk.so",
  "res_ari_channels.so",
  "res_ari_bridges.so",
  "res_ari_recordings.so",
  "res_http_websocket.so",
  "chan_websocket.so",
  "res_rtp_asterisk.so",
  "chan_pjsip.so",
  "bridge_holding.so",
  "bridge_simple.so",
  "bridge_softmix.so",
  "codec_alaw.so",
  "codec_ulaw.so",
  "format_sln.so",
  "func_callerid.so",
  "pbx_config.so",
  "res_ari_events.so",
  "res_ari_model.so",
  "res_pjproject.so",
  "res_pjsip_endpoint_identifier_ip.so",
  "res_pjsip_outbound_authenticator_digest.so",
  "res_pjsip_pubsub.so",
  "res_pjsip_sdp_rtp.so",
  "res_sorcery_astdb.so",
  "res_sorcery_config.so",
  "res_sorcery_memory.so",
  "res_srtp.so",
  "res_stasis_answer.so",
  "res_stasis_playback.so",
  "res_stasis_recording.so",
  "res_stasis_snoop.so",
  "res_websocket_client.so",
];

/**
 * Custom DRTS modules this pilot builds and installs from
 * `asterisk-modules/` (see that directory's own README/Makefile) rather
 * than from the pinned Asterisk release package itself. Kept separate from
 * ASTERISK_REQUIRED_MODULES above, which is specifically "modules the
 * pinned Asterisk source ships" — mixing a never-upstream module name into
 * that list would make assertAsteriskPinIsCompatible's version/module
 * compatibility check meaningless for it (there is no Asterisk version
 * that "ships" a DRTS-authored module).
 *
 * UV-REC-002-PBX-PAIRED-SOURCE: `func_drts_paired_recording.so` provides
 * the `DRTS_PAIRED_RECORDING()` dialplan function
 * (apps/voice-media-worker/src/pbx/ari-http-client.ts's armPairedRecording/
 * readPairedRecording call this by name). The raw PCM and cursor sidecar
 * use the built-in `format_sln.so` registration for ".raw", served by
 * `res_ari_recordings.so`. `format_drts_paired.so` registers the separate
 * paired recording extensions.
 */
export const ASTERISK_PILOT_CUSTOM_MODULES: ReadonlyArray<string> = [
  "func_drts_paired_recording.so",
  "format_drts_paired.so",
];

/**
 * Modules that chan_websocket.so's minimum-version requirement below
 * depends on being present; kept separate from ASTERISK_REQUIRED_MODULES
 * above so a future edit to that list can't silently drop the invariant
 * this file asserts at load time.
 */
const MODULES_REQUIRING_WEBSOCKET_CHANNEL_MIN_VERSION: ReadonlyArray<string> =
  ["chan_websocket.so"];

/** Minimum Asterisk version, per major branch, that ships chan_websocket.so. */
const CHAN_WEBSOCKET_MIN_VERSION_BY_MAJOR: ReadonlyMap<
  number,
  readonly [number, number, number]
> = new Map([
  [20, [20, 16, 0]],
  [22, [22, 6, 0]],
]);

function parseAsteriskVersion(
  version: string,
): readonly [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) {
    throw new Error(
      `ASTERISK_PINNED_VERSION is not a parseable "major.minor.patch" version: "${version}"`,
    );
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(
  version: readonly [number, number, number],
  min: readonly [number, number, number],
): boolean {
  const [vMajor, vMinor, vPatch] = version;
  const [mMajor, mMinor, mPatch] = min;
  if (vMajor !== mMajor) return vMajor > mMajor;
  if (vMinor !== mMinor) return vMinor > mMinor;
  return vPatch >= mPatch;
}

/**
 * Offline (no network, no gcloud) invariant check: the pinned Asterisk
 * version actually supports every module this pilot requires. In
 * particular, chan_websocket.so was only introduced in Asterisk
 * 20.16.0/22.6.0 — pinning an older build while still listing it as a
 * required module would render a manifest that can never be satisfied.
 * Exported so the test suite can exercise both the passing and failing
 * cases without mutating the real pinned constants.
 */
export function assertAsteriskPinIsCompatible(
  version: string,
  modules: readonly string[],
): void {
  const parsed = parseAsteriskVersion(version);
  const [major] = parsed;
  const needsWebsocketChannel = MODULES_REQUIRING_WEBSOCKET_CHANNEL_MIN_VERSION.some(
    (module) => modules.includes(module),
  );
  if (!needsWebsocketChannel) return;
  const min = CHAN_WEBSOCKET_MIN_VERSION_BY_MAJOR.get(major);
  if (!min || !isVersionAtLeast(parsed, min)) {
    const supported = [...CHAN_WEBSOCKET_MIN_VERSION_BY_MAJOR.values()]
      .map((v) => v.join("."))
      .join(" or ");
    throw new Error(
      `Asterisk version "${version}" does not support chan_websocket.so (minimum ${supported}); see docs.asterisk.org/Configuration/Channel-Drivers/WebSocket/`,
    );
  }
}

assertAsteriskPinIsCompatible(ASTERISK_PINNED_VERSION, ASTERISK_REQUIRED_MODULES);
