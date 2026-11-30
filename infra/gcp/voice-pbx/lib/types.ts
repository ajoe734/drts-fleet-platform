export type SignalingTransport = "tls" | "tcp" | "udp";
export type AuthMode = "ip-auth" | "register";
export type DtmfMode = "rfc4733" | "info";
export type MediaEncryption = "sdes" | "dtls" | "no";

export interface VoicePbxCarrierConfig {
  signalingCidrs: string[];
  mediaCidrs: string[];
  signalingTransport: SignalingTransport;
  /** Required and must be non-empty when signalingTransport !== "tls" (runbook §3 exception). */
  nonTlsExceptionReason?: string;
  signalingPort: number;
  externalSignalingAddress: string;
  externalMediaAddress: string;
  localNet: string;
  contactUri: string;
  rtpPortRangeStart: number;
  rtpPortRangeEnd: number;
  codecs: string[];
  dtmfMode: DtmfMode;
  mediaEncryption: MediaEncryption;
  authMode: AuthMode;
  /** Required when authMode === "register". */
  registerUsername?: string;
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
