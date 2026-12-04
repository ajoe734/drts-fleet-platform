import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ASTERISK_PILOT_CUSTOM_MODULES,
  ASTERISK_PINNED_PACKAGE,
  ASTERISK_PINNED_VERSION,
  ASTERISK_REQUIRED_MODULES,
} from "./constants";
import { extractSipHost } from "./validate";
import type { VoicePbxPilotConfig } from "./types";

const TEMPLATES_DIR = join(__dirname, "..", "templates");

function readTemplate(fileName: string): string {
  return readFileSync(join(TEMPLATES_DIR, fileName), "utf8");
}

function substitute(template: string, tokens: Record<string, string>): string {
  let rendered = template;
  for (const [key, value] of Object.entries(tokens)) {
    rendered = rendered.split(`{{${key}}}`).join(value);
  }
  const unresolved = rendered.match(/\{\{[A-Z0-9_]+\}\}/g);
  if (unresolved) {
    throw new Error(`Unresolved template tokens: ${unresolved.join(", ")}`);
  }
  return rendered;
}

function toAsteriskList(values: string[]): string {
  return values.join(",");
}

function toYamlStringArray(values: readonly string[]): string {
  return JSON.stringify(values);
}

/**
 * Encodes a value as an explicit YAML double-quoted string scalar. Several
 * config fields (gce.instanceName, gce.staticIpName, gce.dnsManagedZone,
 * carrier.dtmfMode, ...) were previously substituted into the templates
 * unquoted; a value that happens to be a YAML reserved word parses back as
 * a different type entirely (instanceName="true" -> boolean true,
 * staticIpName="null" -> null, dnsManagedZone="false" -> boolean false),
 * silently corrupting the emitted resource plan (F6). JSON's string escaping
 * is a compatible subset of YAML's double-quoted scalar escaping, so
 * JSON.stringify produces a safe, unambiguous YAML string for any input.
 */
function toYamlString(value: string): string {
  return JSON.stringify(value);
}

/** Like toYamlString, but renders the literal (unquoted) YAML `null` for an absent optional field instead of the string "null". */
function toYamlStringOrNull(value: string | undefined): string {
  return value === undefined ? "null" : toYamlString(value);
}

function toPortRange(start: number, end: number): string {
  return `${start}-${end}`;
}

function renderAuthSection(config: VoicePbxPilotConfig): {
  authSection: string;
  endpointAuthField: string;
} {
  const { carrier } = config;
  if (carrier.authMode !== "register") {
    return {
      authSection:
        "; ip-auth: endpoint selection relies on the [carrier-identify] CIDR match above; no digest challenge in either direction.\n",
      endpointAuthField: "",
    };
  }
  // server_uri/client_uri must target the carrier's own registrar/SBC
  // (carrier.registrarUri), never this PBX's own externalSignalingAddress —
  // REGISTER is an outbound request to the carrier, not a loopback to
  // ourselves. See docs.asterisk.org/.../Configuring-Outbound-Registrations.
  const registrarUri = carrier.registrarUri!;
  const registrarHost = extractSipHost(registrarUri);
  const authSection = [
    "[carrier-auth]",
    "type = auth",
    "auth_type = userpass",
    `username = ${carrier.registerUsername}`,
    "password = ${SECRET:sipDigestPassword}",
    "",
    "[carrier-registration]",
    "type = registration",
    "transport = transport-carrier",
    "outbound_auth = carrier-auth",
    `client_uri = sip:${carrier.registerUsername}@${registrarHost}`,
    `server_uri = ${registrarUri}`,
    `contact_user = ${carrier.registerUsername}`,
    "",
  ].join("\n");
  // The endpoint field must be `outbound_auth`, not `auth`: `auth` on a
  // res_pjsip endpoint configures how *this* Asterisk challenges requests
  // arriving FROM that endpoint (i.e. it would require the carrier to
  // re-authenticate every inbound call using this PBX's own REGISTER
  // credentials — a different, unintended policy). `outbound_auth`
  // configures how this PBX answers a 401/407 challenge the carrier issues
  // against requests THIS PBX sends out (e.g. an outbound INVITE), reusing
  // the same registration credentials. The registration's own
  // outbound_auth above only covers the REGISTER transaction itself, not
  // subsequent call-signaling requests on the trunk — the two are
  // independent and both need to be modeled.
  // https://docs.asterisk.org/Asterisk_22_Documentation/API_Documentation/Module_Configuration/res_pjsip/
  return { authSection, endpointAuthField: "outbound_auth = carrier-auth" };
}

/**
 * The carrier may route an inbound call to the exact Contact "user" this
 * PBX registered (carrier.registerUsername) rather than to a numeric DID —
 * some carriers echo the registered Contact as the Request-URI user for
 * calls destined to this specific trunk instance. That user is often
 * alphabetic (e.g. a pilot label), and extensions.conf's digit-only `_X.`
 * pattern never matches it, so without an explicit literal route those
 * calls would hit "no matching extension" and never reach Stasis (F7).
 * This is rendered separately from the numeric DID route so the two can
 * vary independently; it is empty in ip-auth mode, where there is no
 * registered Contact to route on.
 */
function renderContactExtensionDialplan(config: VoicePbxPilotConfig): string {
  const { carrier, stasisAppName } = config;
  if (carrier.authMode !== "register") {
    return "";
  }
  const contactUser = carrier.registerUsername!;
  return [
    "",
    `exten => ${contactUser},1,NoOp(DRTS inbound carrier call on registered Contact user -> Stasis ${stasisAppName})`,
    " same => n,Answer()",
    ` same => n,Stasis(${stasisAppName},\${EXTEN},\${CALLERID(num)})`,
    " same => n,Hangup()",
  ].join("\n");
}

function renderTlsTransportFields(config: VoicePbxPilotConfig): string {
  const { carrier } = config;
  if (carrier.signalingTransport !== "tls") {
    return "";
  }
  const tls = carrier.tls!;
  return [
    `cert_file = ${tls.certFile}`,
    `priv_key_file = ${tls.privKeyFile}`,
    `ca_list_file = ${tls.caListFile}`,
    `verify_server = ${tls.verifyServer ? "yes" : "no"}`,
    "method = tlsv1_2",
    "",
  ].join("\n");
}

export function renderPjsipConf(config: VoicePbxPilotConfig): string {
  const { carrier } = config;
  const { authSection, endpointAuthField } = renderAuthSection(config);
  return substitute(readTemplate("pjsip.conf.template"), {
    SIGNALING_TRANSPORT: carrier.signalingTransport,
    SIGNALING_PORT: String(carrier.signalingPort),
    TLS_TRANSPORT_FIELDS: renderTlsTransportFields(config),
    EXTERNAL_SIGNALING_ADDRESS: carrier.externalSignalingAddress,
    EXTERNAL_MEDIA_ADDRESS: carrier.externalMediaAddress,
    LOCAL_NET: carrier.localNet,
    CARRIER_SIGNALING_CIDR_LIST: toAsteriskList(carrier.signalingCidrs),
    CARRIER_CONTACT_URI: carrier.contactUri,
    OPTIONS_QUALIFY_SECONDS: String(carrier.optionsQualifySeconds),
    AUTH_SECTION: authSection,
    CODEC_ALLOW_LIST: toAsteriskList(carrier.codecs),
    DTMF_MODE: carrier.dtmfMode,
    MEDIA_ENCRYPTION: carrier.mediaEncryption,
    ENDPOINT_AUTH_FIELD: endpointAuthField,
  });
}

export function renderExtensionsConf(config: VoicePbxPilotConfig): string {
  return substitute(readTemplate("extensions.conf.template"), {
    STASIS_APP_NAME: config.stasisAppName,
    CONTACT_EXTENSION_DIALPLAN: renderContactExtensionDialplan(config),
  });
}

export function renderAriConf(config: VoicePbxPilotConfig): string {
  return substitute(readTemplate("ari.conf.template"), {
    ARI_USERNAME: config.ariUsername,
  });
}

export function renderHttpConf(config: VoicePbxPilotConfig): string {
  return substitute(readTemplate("http.conf.template"), {
    ARI_BIND_ADDRESS: config.ariBindAddress,
    ARI_BIND_PORT: String(config.ariBindPort),
  });
}

export function renderRtpConf(config: VoicePbxPilotConfig): string {
  return substitute(readTemplate("rtp.conf.template"), {
    RTP_PORT_RANGE_START: String(config.carrier.rtpPortRangeStart),
    RTP_PORT_RANGE_END: String(config.carrier.rtpPortRangeEnd),
  });
}

export function renderGceInstancePlan(config: VoicePbxPilotConfig): string {
  const { gce } = config;
  return substitute(readTemplate("gce-instance.yaml.template"), {
    INSTANCE_NAME: toYamlString(gce.instanceName),
    PROJECT_ID: toYamlString(gce.projectId),
    ZONE: toYamlString(gce.zone),
    MACHINE_TYPE: toYamlString(gce.machineType),
    BOOT_DISK_SIZE_GB: String(gce.bootDiskSizeGb),
    VPC_NETWORK: toYamlString(gce.vpcNetwork),
    SUBNETWORK: toYamlString(gce.subnetwork),
    STATIC_IP_ADDRESS: toYamlString(gce.staticIpAddress),
    STATIC_IP_NAME: toYamlString(gce.staticIpName),
    SERVICE_ACCOUNT_EMAIL: toYamlString(gce.serviceAccountEmail),
    GPU_COUNT: String(gce.gpuCount),
  });
}

export function renderFirewallRulesPlan(config: VoicePbxPilotConfig): string {
  const { carrier, gce } = config;
  return substitute(readTemplate("firewall-rules.yaml.template"), {
    VPC_NETWORK: toYamlString(gce.vpcNetwork),
    SERVICE_ACCOUNT_EMAIL_YAML_LIST: toYamlStringArray([
      gce.serviceAccountEmail,
    ]),
    CARRIER_SIGNALING_CIDR_YAML_LIST: toYamlStringArray(carrier.signalingCidrs),
    SIGNALING_PROTOCOL: carrier.signalingTransport === "udp" ? "udp" : "tcp",
    SIGNALING_PORT: String(carrier.signalingPort),
    CARRIER_MEDIA_CIDR_YAML_LIST: toYamlStringArray(carrier.mediaCidrs),
    RTP_PORT_RANGE: toPortRange(
      carrier.rtpPortRangeStart,
      carrier.rtpPortRangeEnd,
    ),
    ADMIN_ACCESS_CIDR_YAML_LIST: toYamlStringArray(gce.adminAccessCidrs),
  });
}

export function renderReservedIpAndDnsPlan(config: VoicePbxPilotConfig): string {
  const { gce } = config;
  const hasDns = Boolean(gce.dnsRecordName && gce.dnsManagedZone);
  return substitute(readTemplate("reserved-ip-and-dns.yaml.template"), {
    STATIC_IP_NAME: toYamlString(gce.staticIpName),
    STATIC_IP_ADDRESS: toYamlString(gce.staticIpAddress),
    PROJECT_ID: toYamlString(gce.projectId),
    REGION: toYamlString(gce.region),
    DNS_RECORD_PRESENT: String(hasDns),
    DNS_RECORD_NAME: toYamlStringOrNull(gce.dnsRecordName),
    DNS_MANAGED_ZONE: toYamlStringOrNull(gce.dnsManagedZone),
  });
}

export function renderAsteriskNodeOptions(config: VoicePbxPilotConfig): string {
  const { projectId, zone, instanceName } = config.gce;
  const suffix = createHash("sha256").update(JSON.stringify([projectId, zone, instanceName])).digest("hex").slice(0, 10);
  return substitute(readTemplate("asterisk-node-options.conf.template"), { PBX_SYSTEM_NAME: `drts-pbx-${suffix}` });
}

export function renderAsteriskBuildManifest(): string {
  return substitute(readTemplate("asterisk-build-manifest.yaml.template"), {
    ASTERISK_PINNED_VERSION: toYamlString(ASTERISK_PINNED_VERSION),
    ASTERISK_PINNED_PACKAGE: toYamlString(ASTERISK_PINNED_PACKAGE),
    ASTERISK_REQUIRED_MODULES_YAML_LIST: toYamlStringArray(
      ASTERISK_REQUIRED_MODULES,
    ),
    ASTERISK_PILOT_CUSTOM_MODULES_YAML_LIST: toYamlStringArray(
      ASTERISK_PILOT_CUSTOM_MODULES,
    ),
  });
}

export function renderMediaContractPlan(config: VoicePbxPilotConfig): string {
  const { carrier } = config;
  return substitute(readTemplate("media-contract.yaml.template"), {
    CODEC_ALLOW_YAML_LIST: toYamlStringArray(carrier.codecs),
    PTIME_MS: String(carrier.ptimeMs),
    DTMF_MODE: toYamlString(carrier.dtmfMode),
    MEDIA_ENCRYPTION: toYamlString(carrier.mediaEncryption),
    RTP_PORT_RANGE: toPortRange(
      carrier.rtpPortRangeStart,
      carrier.rtpPortRangeEnd,
    ),
  });
}

export function renderServiceAccountPlan(config: VoicePbxPilotConfig): string {
  const { gce } = config;
  return substitute(readTemplate("service-account.yaml.template"), {
    SERVICE_ACCOUNT_EMAIL: toYamlString(gce.serviceAccountEmail),
    SERVICE_ACCOUNT_ROLES_YAML_LIST: toYamlStringArray(gce.serviceAccountRoles),
  });
}

/** Strips the "/versions/<latest|N>" suffix off a Secret Manager secret version reference, leaving the secret *resource* path an IAM binding is actually scoped to. */
function secretManagerResourcePath(secretRef: string): string {
  return secretRef.replace(/\/versions\/(?:latest|[1-9][0-9]*)$/, "");
}

/**
 * One IAM binding scoped to a single Secret Manager secret resource,
 * granting only the voice gateway service account secretAccessor on that
 * one secret — not the unscoped, project-wide role list in
 * service-account.yaml, which cannot express which identity may read which
 * specific secret (F6).
 */
function renderSecretIamBindingYaml(
  secretRef: string,
  serviceAccountEmail: string,
): string {
  return [
    `  - secret: ${toYamlString(secretManagerResourcePath(secretRef))}`,
    "    role: roles/secretmanager.secretAccessor",
    `    member: ${toYamlString(`serviceAccount:${serviceAccountEmail}`)}`,
  ].join("\n");
}

/**
 * Maps carrier.tls's two Secret Manager refs to the filesystem destination
 * pjsip.conf's transport-carrier section reads them from (see
 * renderTlsTransportFields), so the deploy-time secret materializer knows
 * which secret *version* to write to which path. Empty when
 * signalingTransport is not tls, since there is no TLS material to
 * materialize in that case (F4/F6).
 *
 * Uses the full secretRef — including its /versions/<latest|N> suffix —
 * unlike renderSecretIamBindingYaml's IAM binding, which is intentionally
 * resource-scoped (a role grant targets the secret, not one version of it).
 * Accessing a Secret Manager secret's payload requires a version identifier
 * (docs.cloud.google.com/secret-manager/docs/access-secret-version), so
 * stripping it here — as the IAM path does — would make the materializer
 * unable to honor the operator's chosen version for rotation/rollback.
 */
function renderTlsSecretMaterializationYaml(
  config: VoicePbxPilotConfig,
): string {
  const { carrier } = config;
  if (carrier.signalingTransport !== "tls") {
    return "  null";
  }
  const tls = carrier.tls!;
  return [
    "  cert:",
    `    secret: ${toYamlString(tls.certSecretRef)}`,
    `    destination: ${toYamlString(tls.certFile)}`,
    "  privKey:",
    `    secret: ${toYamlString(tls.privKeySecretRef)}`,
    `    destination: ${toYamlString(tls.privKeyFile)}`,
  ].join("\n");
}

export function renderSecretManagerPlan(config: VoicePbxPilotConfig): string {
  const { secrets, gce, carrier } = config;
  const bindings = [
    renderSecretIamBindingYaml(secrets.ariPassword, gce.serviceAccountEmail),
  ];
  if (secrets.sipDigestPassword) {
    bindings.push(
      renderSecretIamBindingYaml(
        secrets.sipDigestPassword,
        gce.serviceAccountEmail,
      ),
    );
  }
  if (carrier.signalingTransport === "tls") {
    const tls = carrier.tls!;
    bindings.push(
      renderSecretIamBindingYaml(tls.certSecretRef, gce.serviceAccountEmail),
    );
    bindings.push(
      renderSecretIamBindingYaml(
        tls.privKeySecretRef,
        gce.serviceAccountEmail,
      ),
    );
  }
  return substitute(readTemplate("secret-manager-plan.yaml.template"), {
    SECRET_REF_ARI_PASSWORD: toYamlString(secrets.ariPassword),
    SECRET_REF_SIP_DIGEST_PASSWORD: toYamlStringOrNull(
      secrets.sipDigestPassword,
    ),
    TLS_SECRET_MATERIALIZATION: renderTlsSecretMaterializationYaml(config),
    SECRET_IAM_BINDINGS: bindings.join("\n"),
  });
}
