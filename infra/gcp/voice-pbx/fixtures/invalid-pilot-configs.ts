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
    expectedErrorSubstring: "carrier.mediaEncryption must be sdes or dtls",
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
];

function registerAuthModeMissingUsername(): VoicePbxPilotConfig {
  const config = clone();
  delete config.carrier.registerUsername;
  return config;
}
