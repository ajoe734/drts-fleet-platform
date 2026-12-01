import type { VoicePbxPilotConfig } from "../lib/types";

/**
 * Fully synthetic pilot configuration used for offline render/validation
 * tests only. Every IP/CIDR below is drawn from RFC 5737 (IPv4
 * documentation ranges, TEST-NET-1/2/3) or the GCP IAP forwarding range —
 * none of these values are, or point at, a real Carrier or GCP resource.
 */
export const validVoicePbxPilotConfig: VoicePbxPilotConfig = {
  stasisAppName: "drts-voice",
  ariUsername: "drts-voice-ari",
  ariBindAddress: "127.0.0.1",
  ariBindPort: 8088,
  websocketBindAddress: "127.0.0.1",
  carrier: {
    signalingCidrs: ["203.0.113.0/24"],
    mediaCidrs: ["198.51.100.0/24"],
    signalingTransport: "tls",
    tls: {
      certFile: "/etc/asterisk/keys/carrier-cert.pem",
      privKeyFile: "/etc/asterisk/keys/carrier-key.pem",
      caListFile: "/etc/asterisk/keys/carrier-ca-bundle.pem",
      certSecretRef:
        "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert/versions/latest",
      privKeySecretRef:
        "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key/versions/latest",
      verifyServer: true,
    },
    signalingPort: 5061,
    externalSignalingAddress: "192.0.2.10",
    externalMediaAddress: "192.0.2.10",
    localNet: "10.128.0.0/20",
    contactUri: "sip:carrier-trunk@203.0.113.5:5061",
    rtpPortRangeStart: 20000,
    rtpPortRangeEnd: 20999,
    codecs: ["ulaw", "alaw"],
    ptimeMs: 20,
    dtmfMode: "rfc4733",
    mediaEncryption: "sdes",
    authMode: "register",
    registerUsername: "drts-pilot-test",
    registrarUri: "sip:203.0.113.5:5061",
    optionsQualifySeconds: 30,
  },
  gce: {
    projectId: "example-voice-pbx-pilot",
    region: "us-central1",
    zone: "us-central1-a",
    instanceName: "drts-voice-pbx-test-01",
    machineType: "e2-medium",
    bootDiskSizeGb: 40,
    gpuCount: 0,
    vpcNetwork:
      "projects/example-voice-pbx-pilot/global/networks/drts-voice-pilot-vpc",
    subnetwork:
      "projects/example-voice-pbx-pilot/regions/us-central1/subnetworks/drts-voice-pilot-subnet",
    staticIpName: "drts-voice-pbx-test-ip",
    staticIpAddress: "192.0.2.10",
    serviceAccountEmail:
      "drts-voice-gateway@example-voice-pbx-pilot.iam.gserviceaccount.com",
    serviceAccountRoles: [
      "roles/secretmanager.secretAccessor",
      "roles/logging.logWriter",
      "roles/monitoring.metricWriter",
    ],
    adminAccessCidrs: ["35.235.240.0/20"],
    dnsRecordName: "voice-pbx-pilot.internal.example.com.",
    dnsManagedZone: "drts-voice-pilot-zone",
  },
  secrets: {
    ariPassword:
      "projects/example-voice-pbx-pilot/secrets/drts-voice-ari-password/versions/latest",
    sipDigestPassword:
      "projects/example-voice-pbx-pilot/secrets/drts-voice-sip-digest/versions/latest",
  },
};
