import {
  renderAriConf,
  renderAsteriskBuildManifest,
  renderAsteriskNodeOptions,
  renderExtensionsConf,
  renderFirewallRulesPlan,
  renderGceInstancePlan,
  renderHttpConf,
  renderMediaContractPlan,
  renderPjsipConf,
  renderReservedIpAndDnsPlan,
  renderRtpConf,
  renderSecretManagerPlan,
  renderServiceAccountPlan,
} from "./render";
import { validateVoicePbxPilotConfig } from "./validate";
import type { VoicePbxPilotConfig, VoicePbxRenderResult } from "./types";

export * from "./types";
export * from "./constants";
export * from "./validate";
export * from "./render";
export { planVoicePbxFailover, type VoicePbxFailoverNode } from "./failover";

/**
 * Validates the pilot config (fail closed on any violation) and, only if
 * valid, renders every Asterisk + GCE artifact from the checked-in
 * templates. Never touches the network, gcloud, or any GCP/Carrier
 * resource — this is a pure, offline render.
 */
export function renderVoicePbxPilot(
  config: VoicePbxPilotConfig,
): VoicePbxRenderResult {
  const errors = validateVoicePbxPilotConfig(config);
  if (errors.length > 0) {
    return { ok: false, errors, files: null };
  }

  const files: Record<string, string> = {
    "pjsip.conf": renderPjsipConf(config),
    "extensions.conf": renderExtensionsConf(config),
    "ari.conf": renderAriConf(config),
    "http.conf": renderHttpConf(config),
    "rtp.conf": renderRtpConf(config),
    "gce-instance.yaml": renderGceInstancePlan(config),
    "firewall-rules.yaml": renderFirewallRulesPlan(config),
    "service-account.yaml": renderServiceAccountPlan(config),
    "secret-manager-plan.yaml": renderSecretManagerPlan(config),
    "reserved-ip-and-dns.yaml": renderReservedIpAndDnsPlan(config),
    "asterisk-build-manifest.yaml": renderAsteriskBuildManifest(),
    "asterisk-node-options.conf": renderAsteriskNodeOptions(config),
    "media-contract.yaml": renderMediaContractPlan(config),
  };

  return { ok: true, errors: [], files };
}
