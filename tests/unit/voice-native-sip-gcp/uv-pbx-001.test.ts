import { describe, expect, it } from "vitest";

import {
  ALLOWED_CODECS,
  IAP_ADMIN_CIDR,
  isPrivateOrLocalAddress,
  isValidCidr,
  isWildcardCidr,
  renderVoicePbxPilot,
  validateVoicePbxPilotConfig,
} from "../../../infra/gcp/voice-pbx/lib/index";
import { invalidVoicePbxPilotConfigs } from "../../../infra/gcp/voice-pbx/fixtures/invalid-pilot-configs";
import { validVoicePbxPilotConfig } from "../../../infra/gcp/voice-pbx/fixtures/valid-pilot-config";

describe("UV-PBX-001 fail-closed CIDR/address helpers", () => {
  it("rejects the IPv4 and IPv6 wildcard CIDRs", () => {
    expect(isWildcardCidr("0.0.0.0/0")).toBe(true);
    expect(isWildcardCidr("::/0")).toBe(true);
    expect(isWildcardCidr("203.0.113.0/24")).toBe(false);
  });

  it("validates well-formed CIDRs and rejects malformed ones", () => {
    expect(isValidCidr("203.0.113.0/24")).toBe(true);
    expect(isValidCidr("203.0.113.0/33")).toBe(false);
    expect(isValidCidr("not-a-cidr")).toBe(false);
    expect(isValidCidr("203.0.113.0")).toBe(false);
  });

  it("only treats localhost and RFC1918 ranges as private", () => {
    expect(isPrivateOrLocalAddress("127.0.0.1")).toBe(true);
    expect(isPrivateOrLocalAddress("10.1.2.3")).toBe(true);
    expect(isPrivateOrLocalAddress("172.20.0.5")).toBe(true);
    expect(isPrivateOrLocalAddress("192.168.1.1")).toBe(true);
    expect(isPrivateOrLocalAddress("203.0.113.5")).toBe(false);
    expect(isPrivateOrLocalAddress("0.0.0.0")).toBe(false);
  });
});

describe("UV-PBX-001 synthetic valid pilot config", () => {
  it("passes validation with zero errors", () => {
    expect(validateVoicePbxPilotConfig(validVoicePbxPilotConfig)).toEqual([]);
  });

  it("renders every Asterisk + GCE artifact without leaving unresolved tokens", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok render result");

    for (const content of Object.values(result.files)) {
      expect(content).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    }
  });

  it("renders pjsip.conf with TLS transport, fail-closed codec allowlist, and OPTIONS qualify", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const pjsip = result.files["pjsip.conf"];

    expect(pjsip).toContain("protocol = tls");
    expect(pjsip).toContain("allow = ulaw,alaw");
    expect(pjsip).toContain("media_encryption = sdes");
    expect(pjsip).toContain("qualify_frequency = 30");
    expect(pjsip).toContain("direct_media = no");
    expect(pjsip).toContain("match = 203.0.113.0/24");
    // Secrets are never inlined — only a deploy-time injection marker.
    expect(pjsip).toContain("password = ${SECRET:sipDigestPassword}");
    expect(pjsip).not.toMatch(/password = projects\//);
  });

  it("renders the TLS transport's certificate/key/trust configuration (F4)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const pjsip = result.files["pjsip.conf"];

    expect(pjsip).toContain("cert_file = /etc/asterisk/keys/carrier-cert.pem");
    expect(pjsip).toContain(
      "priv_key_file = /etc/asterisk/keys/carrier-key.pem",
    );
    expect(pjsip).toContain(
      "ca_list_file = /etc/asterisk/keys/carrier-ca-bundle.pem",
    );
    expect(pjsip).toContain("verify_server = yes");
  });

  it("targets the outbound REGISTER at the carrier's registrar, never at this PBX itself (F3)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const pjsip = result.files["pjsip.conf"];

    expect(pjsip).toContain("server_uri = sip:203.0.113.5:5061");
    expect(pjsip).toContain("client_uri = sip:drts-pilot-test@203.0.113.5");
    // The PBX's own public IP must never appear as the REGISTER target.
    expect(pjsip).not.toContain("server_uri = sip:192.0.2.10");
    expect(pjsip).not.toContain("client_uri = sip:drts-pilot-test@192.0.2.10");
  });

  it("renders extensions.conf routing inbound calls into the Stasis app", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    expect(result.files["extensions.conf"]).toContain(
      "Stasis(drts-voice,${EXTEN},${CALLERID(num)})",
    );
  });

  it("binds ARI/chan_websocket to a private address only, never publicly", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    expect(result.files["ari.conf"]).toContain(
      "password = ${SECRET:ariPassword}",
    );
    expect(result.files["http.conf"]).toContain("bindaddr = 127.0.0.1");
    expect(result.files["http.conf"]).not.toContain("bindaddr = 0.0.0.0");
  });

  it("keeps rtp.conf and the firewall media rule on the same RTP range", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    expect(result.files["rtp.conf"]).toContain("rtpstart = 20000");
    expect(result.files["rtp.conf"]).toContain("rtpend = 20999");
    expect(result.files["firewall-rules.yaml"]).toContain(
      'ports: ["20000-20999"]',
    );
  });

  it("renders the GCE plan with a fixed IP, dedicated VPC/subnet, no GPU, and pilot sizing assumptions", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const instance = result.files["gce-instance.yaml"];
    expect(instance).toContain("natIP: 192.0.2.10");
    expect(instance).toContain("bootDiskSizeGb: 40");
    expect(instance).toContain("gpuCount: 0");
    expect(instance).toContain("guestAccelerators: []");
    expect(instance).toContain("singleZonePilotOnly: true");
    expect(instance).toContain(
      "network: projects/example-voice-pbx-pilot/global/networks/drts-voice-pilot-vpc",
    );
    expect(instance).toContain(
      "subnetwork: projects/example-voice-pbx-pilot/regions/us-central1/subnetworks/drts-voice-pilot-subnet",
    );
  });

  it("restricts the firewall plan to carrier CIDRs, the IAP admin range, and the voice gateway service account (F6)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const firewall = result.files["firewall-rules.yaml"];
    expect(firewall).toContain('sourceRanges: ["203.0.113.0/24"]');
    expect(firewall).toContain('sourceRanges: ["198.51.100.0/24"]');
    expect(firewall).toContain(`sourceRanges: ["${IAP_ADMIN_CIDR}"]`);
    expect(firewall).toContain("ariAndWebsocketExposedToInternet: false");
    expect(firewall).toContain("denyByDefault: true");
    // Without a target binding, a GCP firewall rule applies to every
    // instance on the VPC, not just the voice gateway.
    expect(firewall).toContain(
      'targetServiceAccounts: ["drts-voice-gateway@example-voice-pbx-pilot.iam.gserviceaccount.com"]',
    );
    expect(firewall).toContain(
      "network: projects/example-voice-pbx-pilot/global/networks/drts-voice-pilot-vpc",
    );
  });

  it("renders a reserved external IP and DNS plan tied to the GCE static IP (F6)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const plan = result.files["reserved-ip-and-dns.yaml"];
    expect(plan).toContain("name: drts-voice-pbx-test-ip");
    expect(plan).toContain("address: 192.0.2.10");
    expect(plan).toContain("addressType: EXTERNAL");
    expect(plan).toContain("present: true");
    expect(plan).toContain("name: voice-pbx-pilot.internal.example.com.");
    expect(plan).toContain("managedZone: drts-voice-pilot-zone");
    expect(plan).toContain("rrdatas: [192.0.2.10]");
  });

  it("renders a pinned Asterisk version/module manifest (F5)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const manifest = result.files["asterisk-build-manifest.yaml"];
    expect(manifest).toContain("pinnedVersion: 20.11.1");
    expect(manifest).toContain("res_pjsip.so");
    expect(manifest).toContain("res_stasis.so");
    expect(manifest).toContain("res_http_websocket.so");
    expect(manifest).toContain("installFromUnpinnedLatest: false");
  });

  it("renders an explicit media contract documenting codec/ptime/DTMF (F5)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const contract = result.files["media-contract.yaml"];
    expect(contract).toContain('allowedCodecs: ["ulaw","alaw"]');
    expect(contract).toContain("ptimeMs: 20");
    expect(contract).toContain("dtmfMode: rfc4733");
    expect(contract).toContain("mediaEncryption: sdes");
    expect(contract).toContain('rtpPortRange: "20000-20999"');
  });

  it("renders a minimal, explicit service-account role plan with no default Editor role", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const serviceAccount = result.files["service-account.yaml"];
    expect(serviceAccount).toContain("usesDefaultEditorRole: false");
    expect(serviceAccount).toContain("keyFileInRepoOrImage: false");
    expect(serviceAccount).not.toContain("roles/editor");
    expect(serviceAccount).not.toContain("roles/owner");
  });

  it("renders the secret manager plan with resource references, never secret material", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const secretPlan = result.files["secret-manager-plan.yaml"];
    expect(secretPlan).toContain(
      "ariPassword: projects/example-voice-pbx-pilot/secrets/drts-voice-ari-password/versions/latest",
    );
    expect(secretPlan).toContain(
      "sipDigestPassword: projects/example-voice-pbx-pilot/secrets/drts-voice-sip-digest/versions/latest",
    );
  });

  it("only allows the Carrier-validated PCMU/PCMA codec pair", () => {
    expect(ALLOWED_CODECS).toEqual(new Set(["ulaw", "alaw"]));
  });
});

describe("UV-PBX-001 negative fixtures fail closed and never render", () => {
  for (const fixture of invalidVoicePbxPilotConfigs) {
    it(`rejects: ${fixture.name}`, () => {
      const errors = validateVoicePbxPilotConfig(fixture.config);
      expect(errors.length).toBeGreaterThan(0);
      expect(
        errors.some((error) => error.includes(fixture.expectedErrorSubstring)),
      ).toBe(true);

      const result = renderVoicePbxPilot(fixture.config);
      expect(result.ok).toBe(false);
      expect(result.files).toBeNull();
      if (!result.ok) {
        expect(result.errors).toEqual(errors);
      }
    });
  }

  it("covers every documented fail-closed surface from the task acceptance criteria", () => {
    const names = invalidVoicePbxPilotConfigs.map((fixture) => fixture.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "empty static IP",
        "wildcard carrier signaling CIDR",
        "empty carrier media CIDR list",
        "public ARI bind address",
        "public websocket bind address",
        "incompatible codec",
        "disallowed broad service account role",
        "wildcard admin access CIDR",
        "inline secret instead of Secret Manager reference",
        "RTP port range start >= end",
        "unencrypted media",
        "non-TLS transport without a documented exception",
        "GPU attached to pilot instance",
        "boot disk size outside pilot sizing assumption",
      ]),
    );
  });
});
