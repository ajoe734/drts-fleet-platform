import type { VoicePbxPilotConfig } from "./types";
import { validateVoicePbxPilotConfig } from "./validate";

export interface VoicePbxFailoverNode {
  config: VoicePbxPilotConfig;
  gatewayImage: string;
  rollbackImage: string;
}

const digestImage = /^[a-z0-9][a-z0-9./_-]+@sha256:[a-f0-9]{64}$/;

function summarize(node: VoicePbxFailoverNode) {
  return {
    instance: node.config.gce.instanceName,
    zone: node.config.gce.zone,
    sipAddress: node.config.carrier.externalSignalingAddress,
    sipPort: node.config.carrier.signalingPort,
    gatewayImage: node.gatewayImage,
    rollbackImage: node.rollbackImage,
  };
}

/** Validate both targets before publishing a carrier cutover plan. The
 * operator still verifies line scope, connectivity and the actual route. */
export function planVoicePbxFailover(primary: VoicePbxFailoverNode, secondary: VoicePbxFailoverNode) {
  const errors = [
    ...validateVoicePbxPilotConfig(primary.config).map((error) => `primary: ${error}`),
    ...validateVoicePbxPilotConfig(secondary.config).map((error) => `secondary: ${error}`),
  ];
  for (const [role, node] of [["primary", primary], ["secondary", secondary]] as const) {
    if (!digestImage.test(node.gatewayImage) || !digestImage.test(node.rollbackImage)) {
      errors.push(`${role}: gateway and rollback images must be pinned by sha256 digest`);
    }
  }
  const first = primary.config;
  const second = secondary.config;
  if (first.gce.zone === second.gce.zone || first.gce.instanceName === second.gce.instanceName) {
    errors.push("secondary: use a different instance and zone");
  }
  const firstDns = first.gce.dnsRecordName?.toLowerCase().replace(/\.$/, "");
  const secondDns = second.gce.dnsRecordName?.toLowerCase().replace(/\.$/, "");
  if (first.gce.staticIpName === second.gce.staticIpName ||
      (firstDns !== undefined && firstDns === secondDns)) {
    errors.push("secondary: use distinct static address and DNS resource names");
  }
  const firstAddresses = new Set([
    first.gce.staticIpAddress, first.carrier.externalSignalingAddress, first.carrier.externalMediaAddress,
  ]);
  if ([
    second.gce.staticIpAddress, second.carrier.externalSignalingAddress, second.carrier.externalMediaAddress,
  ].some((address) => firstAddresses.has(address))) {
    errors.push("secondary: do not reuse the primary signaling or media address");
  }
  if (
    first.carrier.signalingTransport !== second.carrier.signalingTransport ||
    first.carrier.mediaEncryption !== second.carrier.mediaEncryption ||
    first.carrier.ptimeMs !== second.carrier.ptimeMs ||
    first.carrier.dtmfMode !== second.carrier.dtmfMode ||
    [...first.carrier.codecs].sort().join(",") !== [...second.carrier.codecs].sort().join(",")
  ) {
    errors.push("secondary: signaling transport, media security, codecs, ptime and DTMF must match");
  }
  return errors.length > 0
    ? { ok: false as const, errors }
    : { ok: true as const, primary: summarize(primary), secondary: summarize(secondary) };
}
