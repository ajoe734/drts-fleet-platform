import type { VoicePbxPilotConfig } from "../lib/types";
import { validVoicePbxPilotConfig } from "./valid-pilot-config";

export interface InvalidPilotFixture {
  name: string;
  config: VoicePbxPilotConfig;
  expectedErrorSubstring: string;
}

function clone(): VoicePbxPilotConfig {
  return structuredClone(validVoicePbxPilotConfig);
}

export const invalidVoicePbxPilotConfigs: InvalidPilotFixture[] = [
  {
    name: "empty static IP",
    config: { ...clone(), gce: { ...clone().gce, staticIpAddress: "" } },
    expectedErrorSubstring:
      "gce.staticIpAddress must be a fixed, valid IPv4 address",
  },
  {
    name: "wildcard carrier signaling CIDR",
    config: {
      ...clone(),
      carrier: { ...clone().carrier, signalingCidrs: ["0.0.0.0/0"] },
    },
    expectedErrorSubstring:
      "carrier.signalingCidrs must not contain a wildcard CIDR",
  },
  {
    name: "empty carrier media CIDR list",
    config: { ...clone(), carrier: { ...clone().carrier, mediaCidrs: [] } },
    expectedErrorSubstring: "carrier.mediaCidrs must be a non-empty CIDR list",
  },
  {
    name: "public ARI bind address",
    config: { ...clone(), ariBindAddress: "0.0.0.0" },
    expectedErrorSubstring:
      "ariBindAddress must be localhost or a private RFC1918 address",
  },
  {
    name: "public websocket bind address",
    config: { ...clone(), websocketBindAddress: "203.0.113.5" },
    expectedErrorSubstring:
      "websocketBindAddress must be localhost or a private RFC1918 address",
  },
  {
    name: "incompatible codec",
    config: { ...clone(), carrier: { ...clone().carrier, codecs: ["g729"] } },
    expectedErrorSubstring: 'incompatible codec "g729"',
  },
  {
    name: "empty codec list",
    config: { ...clone(), carrier: { ...clone().carrier, codecs: [] } },
    expectedErrorSubstring: "carrier.codecs must be a non-empty list",
  },
  {
    name: "disallowed broad service account role",
    config: {
      ...clone(),
      gce: { ...clone().gce, serviceAccountRoles: ["roles/editor"] },
    },
    expectedErrorSubstring: 'must not include broad role "roles/editor"',
  },
  {
    name: "empty service account roles",
    config: { ...clone(), gce: { ...clone().gce, serviceAccountRoles: [] } },
    expectedErrorSubstring:
      "gce.serviceAccountRoles must be a non-empty, explicit role list",
  },
  {
    name: "wildcard admin access CIDR",
    config: {
      ...clone(),
      gce: { ...clone().gce, adminAccessCidrs: ["0.0.0.0/0"] },
    },
    expectedErrorSubstring:
      "gce.adminAccessCidrs must not contain a wildcard CIDR",
  },
  {
    name: "admin access CIDR outside IAP/private range",
    config: {
      ...clone(),
      gce: { ...clone().gce, adminAccessCidrs: ["203.0.113.0/24"] },
    },
    expectedErrorSubstring: "must be the IAP range",
  },
  {
    name: "inline secret instead of Secret Manager reference",
    config: {
      ...clone(),
      secrets: { ...clone().secrets, ariPassword: "hunter2-not-a-secret-ref" },
    },
    expectedErrorSubstring:
      "secrets.ariPassword must be a Secret Manager resource reference",
  },
  {
    name: "missing SIP digest secret in register auth mode",
    config: {
      ...clone(),
      secrets: { ariPassword: clone().secrets.ariPassword },
    },
    expectedErrorSubstring:
      "secrets.sipDigestPassword must reference a Secret Manager secret",
  },
  {
    name: "RTP port range start >= end",
    config: {
      ...clone(),
      carrier: {
        ...clone().carrier,
        rtpPortRangeStart: 21000,
        rtpPortRangeEnd: 20000,
      },
    },
    expectedErrorSubstring: "carrier.rtpPortRangeStart/End must satisfy",
  },
  {
    name: "RTP port range below reserved floor",
    config: {
      ...clone(),
      carrier: {
        ...clone().carrier,
        rtpPortRangeStart: 80,
        rtpPortRangeEnd: 1000,
      },
    },
    expectedErrorSubstring: "carrier.rtpPortRangeStart/End must satisfy",
  },
  {
    name: "unencrypted media",
    config: {
      ...clone(),
      carrier: { ...clone().carrier, mediaEncryption: "no" },
    },
    expectedErrorSubstring: "carrier.mediaEncryption must be sdes",
  },
  {
    name: "DTLS media encryption is not supported by this pilot (F8)",
    config: {
      ...clone(),
      carrier: { ...clone().carrier, mediaEncryption: "dtls" },
    },
    expectedErrorSubstring: "dtls is not supported by this pilot",
  },
  {
    name: "non-TLS transport without a documented exception",
    config: {
      ...clone(),
      carrier: {
        ...clone().carrier,
        signalingTransport: "udp",
      },
    },
    expectedErrorSubstring: "carrier.nonTlsExceptionReason must document why",
  },
  {
    name: "GPU attached to pilot instance",
    config: { ...clone(), gce: { ...clone().gce, gpuCount: 1 } },
    expectedErrorSubstring: "gce.gpuCount must be 0",
  },
  {
    name: "boot disk size outside pilot sizing assumption",
    config: { ...clone(), gce: { ...clone().gce, bootDiskSizeGb: 500 } },
    expectedErrorSubstring:
      "gce.bootDiskSizeGb must stay within the pilot sizing assumption",
  },
  {
    name: "OPTIONS qualify interval is zero",
    config: {
      ...clone(),
      carrier: { ...clone().carrier, optionsQualifySeconds: 0 },
    },
    expectedErrorSubstring:
      "carrier.optionsQualifySeconds must be an integer in",
  },
  {
    name: "register auth mode missing username",
    config: registerAuthModeMissingUsername(),
    expectedErrorSubstring:
      "carrier.registerUsername must be set when authMode is register",
  },
  {
    name: "zero-length prefix carrier signaling CIDR",
    config: {
      ...clone(),
      carrier: { ...clone().carrier, signalingCidrs: ["203.0.113.1/0"] },
    },
    expectedErrorSubstring: "carrier.signalingCidrs entry",
  },
  {
    name: "zero-length prefix carrier media CIDR (non-canonical IP before the slash)",
    config: {
      ...clone(),
      carrier: { ...clone().carrier, mediaCidrs: ["198.51.100.1/00"] },
    },
    expectedErrorSubstring: "carrier.mediaCidrs entry",
  },
  {
    name: "zero-length prefix admin access CIDR",
    config: {
      ...clone(),
      gce: { ...clone().gce, adminAccessCidrs: ["10.0.0.1/0"] },
    },
    expectedErrorSubstring: "zero-length prefix",
  },
  {
    name: "admin access CIDR prefix spans outside a single RFC1918 block",
    config: {
      ...clone(),
      gce: { ...clone().gce, adminAccessCidrs: ["10.0.0.0/7"] },
    },
    expectedErrorSubstring: "must be the IAP range",
  },
  {
    name: "admin access CIDR has a malformed prefix",
    config: {
      ...clone(),
      gce: { ...clone().gce, adminAccessCidrs: ["10.0.0.1/garbage"] },
    },
    expectedErrorSubstring: "gce.adminAccessCidrs contains an invalid CIDR",
  },
  {
    name: "privileged service account role not on the allowlist",
    config: {
      ...clone(),
      gce: {
        ...clone().gce,
        serviceAccountRoles: ["roles/resourcemanager.projectIamAdmin"],
      },
    },
    expectedErrorSubstring: "not an approved minimal-permission role",
  },
  {
    // roles/secretmanager.secretAccessor must fail closed here: it is
    // granted only per-secret (render.ts renderSecretIamBindingYaml), and
    // a project-wide grant would be strictly broader than, and redundant
    // with, that scoped binding (F6).
    name: "project-wide secretAccessor is not an approved service account role",
    config: {
      ...clone(),
      gce: {
        ...clone().gce,
        serviceAccountRoles: ["roles/secretmanager.secretAccessor"],
      },
    },
    expectedErrorSubstring: "not an approved minimal-permission role",
  },
  {
    name: "register auth mode missing registrarUri",
    config: registerAuthModeMissingRegistrarUri(),
    expectedErrorSubstring:
      "carrier.registrarUri must be set when authMode is register",
  },
  {
    name: "register auth mode registrarUri points at this PBX's own address",
    config: {
      ...clone(),
      carrier: {
        ...clone().carrier,
        registrarUri: "sip:192.0.2.10:5061",
      },
    },
    expectedErrorSubstring: "must not point at this PBX's own",
  },
  {
    name: "TLS transport missing certificate/key/trust configuration",
    config: tlsTransportMissingTlsConfig(),
    expectedErrorSubstring:
      "carrier.tls must be set when signalingTransport is tls",
  },
  {
    name: "TLS transport with an inline secret instead of a Secret Manager reference",
    config: {
      ...clone(),
      carrier: {
        ...clone().carrier,
        tls: {
          ...clone().carrier.tls!,
          certSecretRef: "hunter2-not-a-secret-ref",
        },
      },
    },
    expectedErrorSubstring:
      "carrier.tls.certSecretRef must be a Secret Manager resource reference",
  },
  {
    name: "unapproved ptimeMs value",
    config: { ...clone(), carrier: { ...clone().carrier, ptimeMs: 40 } },
    expectedErrorSubstring: "carrier.ptimeMs must be one of",
  },
  {
    name: "invalid DTMF mode",
    config: {
      ...clone(),
      carrier: {
        ...clone().carrier,
        dtmfMode: "sip-info" as unknown as VoicePbxPilotConfig["carrier"]["dtmfMode"],
      },
    },
    expectedErrorSubstring: "carrier.dtmfMode must be one of",
  },
  {
    name: "websocketBindAddress diverges from ariBindAddress",
    config: { ...clone(), websocketBindAddress: "10.0.0.5" },
    expectedErrorSubstring: "must equal ariBindAddress",
  },
  {
    name: "missing dedicated pilot VPC network",
    config: { ...clone(), gce: { ...clone().gce, vpcNetwork: "" } },
    expectedErrorSubstring: "gce.vpcNetwork must be set",
  },
  {
    name: "missing dedicated pilot subnetwork",
    config: { ...clone(), gce: { ...clone().gce, subnetwork: "" } },
    expectedErrorSubstring: "gce.subnetwork must be set",
  },
  {
    name: "DNS record name set without a managed zone",
    config: dnsRecordNameWithoutManagedZone(),
    expectedErrorSubstring:
      "gce.dnsRecordName and gce.dnsManagedZone must be set together",
  },
  {
    name: "vpcNetwork is not a GCP network resource path",
    config: { ...clone(), gce: { ...clone().gce, vpcNetwork: "garbage" } },
    expectedErrorSubstring:
      "gce.vpcNetwork must be a full GCP network resource path",
  },
  {
    name: "subnetwork is not a GCP subnetwork resource path",
    config: { ...clone(), gce: { ...clone().gce, subnetwork: "garbage" } },
    expectedErrorSubstring:
      "gce.subnetwork must be a full GCP subnetwork resource path",
  },
  {
    name: "subnetwork region diverges from gce.region",
    config: {
      ...clone(),
      gce: {
        ...clone().gce,
        subnetwork:
          "projects/example-voice-pbx-pilot/regions/us-west1/subnetworks/drts-voice-pilot-subnet",
      },
    },
    expectedErrorSubstring: "gce.subnetwork region",
  },
  {
    name: "vpcNetwork project diverges from gce.projectId",
    config: {
      ...clone(),
      gce: {
        ...clone().gce,
        vpcNetwork:
          "projects/some-other-project/global/networks/drts-voice-pilot-vpc",
      },
    },
    expectedErrorSubstring: "gce.vpcNetwork project",
  },
  {
    name: "staticIpAddress diverges from carrier's advertised signaling address (F6)",
    config: { ...clone(), gce: { ...clone().gce, staticIpAddress: "192.0.2.99" } },
    expectedErrorSubstring: "must match carrier.externalSignalingAddress",
  },
  {
    name: "zone is in a different region than gce.region (F6)",
    config: { ...clone(), gce: { ...clone().gce, zone: "europe-west1-b" } },
    expectedErrorSubstring: "must be a zone within gce.region",
  },
  {
    name: "machineType is not a recognized GCE machine type (F6)",
    config: { ...clone(), gce: { ...clone().gce, machineType: "garbage" } },
    expectedErrorSubstring: "is not an approved pilot machine type",
  },
  {
    name: "machineType is an accelerator-optimized family (F6)",
    config: { ...clone(), gce: { ...clone().gce, machineType: "a2-highgpu-1g" } },
    expectedErrorSubstring: "is not an approved pilot machine type",
  },
  {
    // Matches the regex's family-standard-\d{1,3} shape but no GCE
    // predefined machine type is ever sold with 0 vCPUs (reviewer repro).
    name: "machineType has a nonexistent zero vCPU count (F6)",
    config: { ...clone(), gce: { ...clone().gce, machineType: "e2-standard-0" } },
    expectedErrorSubstring: "is not an approved pilot machine type",
  },
  {
    // Matches the same shape but no GCE predefined machine type is ever
    // sold with 999 vCPUs (reviewer repro).
    name: "machineType has a nonexistent, oversized vCPU count (F6)",
    config: { ...clone(), gce: { ...clone().gce, machineType: "n2-standard-999" } },
    expectedErrorSubstring: "is not an approved pilot machine type",
  },
  {
    // t2a is Ampere Altra Arm64; gce-instance.yaml.template always renders
    // image: ubuntu-2404-lts-amd64, so this pairing could never actually be
    // created even though the type string itself is real (reviewer repro).
    name: "machineType is an Arm family incompatible with the fixed amd64 image (F6)",
    config: { ...clone(), gce: { ...clone().gce, machineType: "t2a-standard-2" } },
    expectedErrorSubstring: "is not an approved pilot machine type",
  },
  {
    name: "serviceAccountEmail is not a GCP service account email (F6)",
    config: { ...clone(), gce: { ...clone().gce, serviceAccountEmail: "garbage" } },
    expectedErrorSubstring:
      "must be a GCP IAM service account email",
  },
  {
    name: "serviceAccountEmail project diverges from gce.projectId (F6)",
    config: {
      ...clone(),
      gce: {
        ...clone().gce,
        serviceAccountEmail:
          "drts-voice-gateway@some-other-project.iam.gserviceaccount.com",
      },
    },
    expectedErrorSubstring: "gce.serviceAccountEmail project",
  },
  {
    name: "registerUsername contains a character unsafe for a dialplan extension (F7)",
    config: {
      ...clone(),
      carrier: { ...clone().carrier, registerUsername: "drts,pilot test" },
    },
    expectedErrorSubstring:
      "must contain only letters, digits",
  },
  {
    name: "signalingPort exceeds the valid TCP/UDP port range (F6)",
    config: {
      ...clone(),
      carrier: { ...clone().carrier, signalingPort: 65536 },
    },
    expectedErrorSubstring:
      "carrier.signalingPort must be a valid TCP/UDP port (1-65535)",
  },
  {
    name: "signalingPort is far outside the valid TCP/UDP port range (F6)",
    config: {
      ...clone(),
      carrier: { ...clone().carrier, signalingPort: 70000 },
    },
    expectedErrorSubstring:
      "carrier.signalingPort must be a valid TCP/UDP port (1-65535)",
  },
  {
    // GCE resource names reject uppercase letters and underscores
    // regardless of length (reviewer repro, F6).
    name: "staticIpName contains uppercase letters and an underscore, which GCE resource names reject (F6)",
    config: { ...clone(), gce: { ...clone().gce, staticIpName: "PBX_INVALID" } },
    expectedErrorSubstring: "gce.staticIpName must be a valid GCE resource name",
  },
  {
    name: "instanceName contains uppercase letters and an underscore, which GCE resource names reject (F6)",
    config: { ...clone(), gce: { ...clone().gce, instanceName: "PBX_INVALID" } },
    expectedErrorSubstring: "gce.instanceName must be a valid GCE resource name",
  },
  {
    name: "instanceName ends with a hyphen, which GCE resource names disallow (F6)",
    config: { ...clone(), gce: { ...clone().gce, instanceName: "drts-voice-pbx-" } },
    expectedErrorSubstring: "gce.instanceName must be a valid GCE resource name",
  },
  {
    name: "instanceName contains a space, which GCE resource names disallow (F6)",
    config: { ...clone(), gce: { ...clone().gce, instanceName: "Voice Pilot" } },
    expectedErrorSubstring: "gce.instanceName must be a valid GCE resource name",
  },
  {
    name: "instanceName exceeds the 63-character GCE resource-name limit (F6)",
    config: {
      ...clone(),
      gce: { ...clone().gce, instanceName: `drts-${"a".repeat(60)}` },
    },
    expectedErrorSubstring: "gce.instanceName must be a valid GCE resource name",
  },
  {
    // Cloud DNS managed zone names follow the same RFC1035-label schema as
    // GCE resource names; an unquotable identifier like "PBX_INVALID" would
    // previously render successfully into reserved-ip-and-dns.yaml without
    // ever referencing a real Cloud DNS zone (F6 residual, reviewer repro).
    name: "dnsManagedZone contains uppercase letters and an underscore, which Cloud DNS managed zone names reject (F6)",
    config: {
      ...clone(),
      gce: { ...clone().gce, dnsManagedZone: "PBX_INVALID" },
    },
    expectedErrorSubstring:
      "gce.dnsManagedZone must be a valid Cloud DNS managed zone name",
  },
  {
    name: "dnsManagedZone contains a space and uppercase letters, which Cloud DNS managed zone names reject (F6)",
    config: {
      ...clone(),
      gce: { ...clone().gce, dnsManagedZone: "Voice Pilot" },
    },
    expectedErrorSubstring:
      "gce.dnsManagedZone must be a valid Cloud DNS managed zone name",
  },
  {
    name: "dnsManagedZone exceeds the 63-character Cloud DNS managed-zone-name limit (F6)",
    config: {
      ...clone(),
      gce: { ...clone().gce, dnsManagedZone: "a".repeat(64) },
    },
    expectedErrorSubstring:
      "gce.dnsManagedZone must be a valid Cloud DNS managed zone name",
  },
];

function dnsRecordNameWithoutManagedZone(): VoicePbxPilotConfig {
  const config = clone();
  delete config.gce.dnsManagedZone;
  return config;
}

function registerAuthModeMissingUsername(): VoicePbxPilotConfig {
  const config = clone();
  delete config.carrier.registerUsername;
  return config;
}

function registerAuthModeMissingRegistrarUri(): VoicePbxPilotConfig {
  const config = clone();
  delete config.carrier.registrarUri;
  return config;
}

function tlsTransportMissingTlsConfig(): VoicePbxPilotConfig {
  const config = clone();
  delete config.carrier.tls;
  return config;
}
