import { readFileSync } from "node:fs";
import { join } from "node:path";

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

function toYamlStringArray(values: string[]): string {
  return JSON.stringify(values);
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
        "; ip-auth: endpoint selection relies on the [carrier-identify] CIDR match above.\n",
      endpointAuthField: "",
    };
  }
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
    `client_uri = sip:${carrier.registerUsername}@${carrier.externalSignalingAddress}`,
    `server_uri = sip:${carrier.externalSignalingAddress}`,
    `contact_user = ${carrier.registerUsername}`,
    "",
  ].join("\n");
  return { authSection, endpointAuthField: "auth = carrier-auth" };
}

export function renderPjsipConf(config: VoicePbxPilotConfig): string {
  const { carrier } = config;
  const { authSection, endpointAuthField } = renderAuthSection(config);
  return substitute(readTemplate("pjsip.conf.template"), {
    SIGNALING_TRANSPORT: carrier.signalingTransport,
    SIGNALING_PORT: String(carrier.signalingPort),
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
    INSTANCE_NAME: gce.instanceName,
    PROJECT_ID: gce.projectId,
    ZONE: gce.zone,
    MACHINE_TYPE: gce.machineType,
    BOOT_DISK_SIZE_GB: String(gce.bootDiskSizeGb),
    STATIC_IP_ADDRESS: gce.staticIpAddress,
    STATIC_IP_NAME: gce.staticIpName,
    SERVICE_ACCOUNT_EMAIL: gce.serviceAccountEmail,
    GPU_COUNT: String(gce.gpuCount),
  });
}

export function renderFirewallRulesPlan(config: VoicePbxPilotConfig): string {
  const { carrier, gce } = config;
  return substitute(readTemplate("firewall-rules.yaml.template"), {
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

export function renderServiceAccountPlan(config: VoicePbxPilotConfig): string {
  const { gce } = config;
  return substitute(readTemplate("service-account.yaml.template"), {
    SERVICE_ACCOUNT_EMAIL: gce.serviceAccountEmail,
    SERVICE_ACCOUNT_ROLES_YAML_LIST: toYamlStringArray(gce.serviceAccountRoles),
  });
}

export function renderSecretManagerPlan(config: VoicePbxPilotConfig): string {
  const { secrets } = config;
  return substitute(readTemplate("secret-manager-plan.yaml.template"), {
    SECRET_REF_ARI_PASSWORD: secrets.ariPassword,
    SECRET_REF_SIP_DIGEST_PASSWORD: secrets.sipDigestPassword ?? "null",
  });
}
