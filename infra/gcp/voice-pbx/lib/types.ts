export type SignalingTransport = "tls" | "tcp" | "udp";
export type AuthMode = "ip-auth" | "register";
export type DtmfMode = "rfc4733" | "info";
/** "dtls" is a documented future value; lib/validate.ts fails closed on it today because this pilot does not yet model/render DTLS certificate/key material (F8). Only "sdes" currently validates. */
export type MediaEncryption = "sdes" | "dtls" | "no";

/**
 * TLS material for the carrier signaling transport. All fields are
 * deploy-time filesystem paths materialized from Secret Manager by the
 * (not-yet-authorized) deploy automation; the *SecretRef fields are the
 * Secret Manager resource references that automation reads from. Required
 * whenever carrier.signalingTransport === "tls" (fail closed otherwise).
 */
export interface VoicePbxTlsConfig {
  certFile: string;
  privKeyFile: string;
  caListFile: string;
  certSecretRef: string;
  privKeySecretRef: string;
  verifyServer: boolean;
  /** Required and non-empty when verifyServer === false (documented exception, mirrors nonTlsExceptionReason). */
  verifyServerExceptionReason?: string;
}

export interface VoicePbxCarrierConfig {
  signalingCidrs: string[];
  mediaCidrs: string[];
  signalingTransport: SignalingTransport;
  /** Required and must be non-empty when signalingTransport !== "tls" (runbook §3 exception). */
  nonTlsExceptionReason?: string;
  /** Required when signalingTransport === "tls" (fail closed on missing TLS material). */
  tls?: VoicePbxTlsConfig;
  signalingPort: number;
  externalSignalingAddress: string;
  externalMediaAddress: string;
  localNet: string;
  contactUri: string;
  rtpPortRangeStart: number;
  rtpPortRangeEnd: number;
  codecs: string[];
  /** Negotiated RTP packetization interval in ms; see ALLOWED_PTIME_MS. */
  ptimeMs: number;
  dtmfMode: DtmfMode;
  mediaEncryption: MediaEncryption;
  authMode: AuthMode;
  /** Required when authMode === "register". */
  registerUsername?: string;
  /**
   * Required when authMode === "register". The carrier's own registrar/SBC
   * URI (e.g. "sip:203.0.113.5:5061") that the outbound REGISTER targets.
   * Must never equal this PBX's own externalSignalingAddress — this field
   * exists specifically so this PBX never registers against itself.
   */
  registrarUri?: string;
  optionsQualifySeconds: number;
}

export interface VoicePbxGceConfig {
  projectId: string;
  region: string;
  zone: string;
  instanceName: string;
  machineType: string;
  bootDiskSizeGb: number;
  gpuCount: number;
  staticIpName: string;
  staticIpAddress: string;
  serviceAccountEmail: string;
  serviceAccountRoles: string[];
  adminAccessCidrs: string[];
  /** Full self-link or resource path of the dedicated pilot VPC network. */
  vpcNetwork: string;
  /** Full self-link or resource path of the dedicated pilot subnetwork. */
  subnetwork: string;
  /** Optional FQDN pointed at gce.staticIpAddress; required together with dnsManagedZone. */
  dnsRecordName?: string;
  /** Optional Cloud DNS managed zone name backing dnsRecordName; required together with dnsRecordName. */
  dnsManagedZone?: string;
}

export interface VoicePbxSecretsConfig {
  ariPassword: string;
  /** Required when carrier.authMode === "register". */
  sipDigestPassword?: string;
}

export interface VoicePbxPilotConfig {
  stasisAppName: string;
  ariUsername: string;
  ariBindAddress: string;
  ariBindPort: number;
  websocketBindAddress: string;
  carrier: VoicePbxCarrierConfig;
  gce: VoicePbxGceConfig;
  secrets: VoicePbxSecretsConfig;
}

export interface VoicePbxRenderSuccess {
  ok: true;
  errors: [];
  files: Record<string, string>;
}

export interface VoicePbxRenderFailure {
  ok: false;
  errors: string[];
  files: null;
}

export type VoicePbxRenderResult =
  | VoicePbxRenderSuccess
  | VoicePbxRenderFailure;
