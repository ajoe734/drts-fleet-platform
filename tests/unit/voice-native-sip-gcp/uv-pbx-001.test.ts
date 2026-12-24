import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { BlockList } from "node:net";

import { describe, expect, it } from "vitest";

import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import {
  ALLOWED_CODECS,
  ASTERISK_PINNED_VERSION,
  ASTERISK_REQUIRED_MODULES,
  IAP_ADMIN_CIDR,
  assertAsteriskPinIsCompatible,
  isPrivateOrLocalAddress,
  isValidCidr,
  isWildcardCidr,
  renderVoicePbxPilot,
  validateVoicePbxPilotConfig,
} from "../../../infra/gcp/voice-pbx/lib/index";
import { invalidVoicePbxPilotConfigs } from "../../../infra/gcp/voice-pbx/fixtures/invalid-pilot-configs";
import { validVoicePbxPilotConfig } from "../../../infra/gcp/voice-pbx/fixtures/valid-pilot-config";

function cloneValidConfig(): typeof validVoicePbxPilotConfig {
  return structuredClone(validVoicePbxPilotConfig);
}

function ipAuthModeConfig(): typeof validVoicePbxPilotConfig {
  const config = cloneValidConfig();
  config.carrier.authMode = "ip-auth";
  delete config.carrier.registerUsername;
  delete config.carrier.registrarUri;
  delete config.secrets.sipDigestPassword;
  return config;
}

function rfc1918AriUdpSignalingConfig(): typeof validVoicePbxPilotConfig {
  const config = cloneValidConfig();
  config.ariBindAddress = "10.128.0.10";
  config.websocketBindAddress = "10.128.0.10";
  config.ariBindPort = 18088;
  config.carrier.signalingTransport = "udp";
  config.carrier.signalingPort = 5060;
  config.carrier.nonTlsExceptionReason = "offline render test over plain UDP";
  delete config.carrier.tls;
  return config;
}

interface FirewallRule {
  name: string;
  fields: Record<string, string>;
  allowed: Array<{ protocol: string; ports: string[] }>;
}

/**
 * Reads the rendered firewall plan rule by rule. A line outside the known
 * layout throws, so a rule written in another YAML style cannot skip the port
 * checks below.
 */
function parseFirewallRules(plan: string): FirewallRule[] {
  const rules: FirewallRule[] = [];
  for (const line of plan.split("\n")) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^(rules:|network: "[^"]*"|\w+: (true|false))$/.test(line)) continue;
    const name = /^ {2}- name: (\S+)$/.exec(line)?.[1];
    if (name) {
      rules.push({ name, fields: {}, allowed: [] });
      continue;
    }
    const rule = rules.at(-1);
    const field =
      /^ {4}(direction|network|targetServiceAccounts|sourceRanges): (.+)$/.exec(
        line,
      );
    if (rule && field) {
      rule.fields[field[1]!] = field[2]!;
      continue;
    }
    if (rule && line === "    allowed:") continue;
    const protocol = /^ {6}- protocol: (\S+)$/.exec(line)?.[1];
    if (rule && protocol) {
      rule.allowed.push({ protocol, ports: [] });
      continue;
    }
    const ports = /^ {8}ports: (\[.*\])$/.exec(line)?.[1];
    const allowed = rule?.allowed.at(-1);
    if (allowed && ports) {
      allowed.ports.push(...(JSON.parse(ports) as string[]));
      continue;
    }
    throw new Error(`unrecognised firewall plan line: ${line}`);
  }
  return rules;
}

/** A GCP "allowed" entry without ports opens every port of that protocol. */
function opensPort(ports: string[], port: number): boolean {
  if (ports.length === 0) return true;
  return ports.some((spec) => {
    const range = /^(\d+)(?:-(\d+))?$/.exec(spec);
    if (!range) throw new Error(`unrecognised firewall port: ${spec}`);
    const start = Number(range[1]);
    return start <= port && port <= Number(range[2] ?? start);
  });
}

interface AsteriskConfEntry {
  section: string;
  key: string;
  value: string;
}

/**
 * Reads a rendered Asterisk .conf file. Includes, section templates and block
 * comments throw, because each can add or hide settings the checks would miss.
 */
function parseAsteriskConf(content: string): {
  sections: string[];
  entries: AsteriskConfEntry[];
} {
  const sections: string[] = [];
  const entries: AsteriskConfEntry[] = [];
  for (const line of content.split("\n")) {
    if (/^\s*(;(?!--).*)?$/.test(line)) continue;
    const name = /^\[([^\]]+)\]$/.exec(line)?.[1];
    if (name) {
      sections.push(name);
      continue;
    }
    const section = sections.at(-1);
    const entry = /^(\w+) *= *([^;]*)$/.exec(line);
    if (!section || !entry)
      throw new Error(`unrecognised Asterisk config line: ${line}`);
    entries.push({
      section,
      key: entry[1]!.toLowerCase(),
      value: entry[2]!.trim(),
    });
  }
  return { sections, entries };
}

/** Built here, not from the validator's helpers, so a loosened validator is caught. */
const LOCAL_OR_RFC1918 = new BlockList();
LOCAL_OR_RFC1918.addAddress("127.0.0.1");
LOCAL_OR_RFC1918.addSubnet("10.0.0.0", 8);
LOCAL_OR_RFC1918.addSubnet("172.16.0.0", 12);
LOCAL_OR_RFC1918.addSubnet("192.168.0.0", 16);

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

  it.each(["127.0.0.1", "10.128.0.10", "169.254.1.1"])(
    "rejects %s as the fixed external address even if SIP and RTP advertise it",
    (address) => {
      const config = cloneValidConfig();
      config.gce.staticIpAddress = address;
      config.carrier.externalSignalingAddress = address;
      config.carrier.externalMediaAddress = address;

      const result = renderVoicePbxPilot(config);

      expect(result.ok).toBe(false);
      expect(result.files).toBeNull();
      expect(result.errors).toEqual([
        "gce.staticIpAddress must not use a private, loopback, or link-local address for the EXTERNAL pilot",
      ]);
    },
  );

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

  it("answers carrier-issued challenges on outbound requests via outbound_auth, never via inbound auth (F3b)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const pjsip = result.files["pjsip.conf"];

    // Registration auth and endpoint auth are independent: the
    // registration's own outbound_auth only covers the REGISTER
    // transaction; the endpoint itself needs its own outbound_auth to
    // answer a challenge the carrier issues against this PBX's outbound
    // call-signaling requests (e.g. an outbound INVITE).
    expect(pjsip).toContain("outbound_auth = carrier-auth");
    // `auth = carrier-auth` would instead require the carrier to
    // authenticate every INBOUND request using this PBX's own REGISTER
    // credentials, which is a different (and unintended) policy.
    expect(pjsip).not.toMatch(/^auth = carrier-auth$/m);
  });

  it("renders no digest challenge in either direction for ip-auth mode", () => {
    const result = renderVoicePbxPilot(ipAuthModeConfig());
    if (!result.ok) throw new Error("expected ok render result");
    const pjsip = result.files["pjsip.conf"];

    expect(pjsip).not.toContain("outbound_auth = carrier-auth");
    expect(pjsip).not.toMatch(/^auth = carrier-auth$/m);
    expect(pjsip).not.toContain("[carrier-registration]");
  });

  it("renders extensions.conf routing inbound calls into the Stasis app", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    expect(result.files["extensions.conf"]).toContain(
      "Stasis(drts-voice,${EXTEN},${CALLERID(num)})",
    );
  });

  it("routes an inbound call to the registered (alphabetic) Contact user into Stasis, not just numeric DIDs (F7)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const extensions = result.files["extensions.conf"];

    // Numeric DID path (digit-only _X. pattern).
    expect(extensions).toContain("exten => _X.,1,");
    // Literal route for the registered Contact user, which the digit-only
    // pattern above can never match since it is alphabetic.
    expect(extensions).toContain("exten => drts-pilot-test,1,");
    expect(extensions).toContain(
      "exten => drts-pilot-test,1,NoOp(DRTS inbound carrier call on registered Contact user -> Stasis drts-voice)",
    );
    // The literal contact-user route must itself reach Stasis, not just
    // the numeric DID route elsewhere in the file.
    expect(extensions).toContain(
      [
        "exten => drts-pilot-test,1,NoOp(DRTS inbound carrier call on registered Contact user -> Stasis drts-voice)",
        " same => n,Answer()",
        " same => n,Stasis(drts-voice,${EXTEN},${CALLERID(num)})",
        " same => n,Hangup()",
      ].join("\n"),
    );
  });

  it("omits the registered-Contact-user route in ip-auth mode (no Contact to route on)", () => {
    const result = renderVoicePbxPilot(ipAuthModeConfig());
    if (!result.ok) throw new Error("expected ok render result");
    expect(result.files["extensions.conf"]).not.toContain(
      "registered Contact user",
    );
    expect(result.files["extensions.conf"]).toContain("exten => _X.,1,");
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
    expect(instance).toContain('natIP: "192.0.2.10"');
    expect(instance).toContain("bootDiskSizeGb: 40");
    expect(instance).toContain("gpuCount: 0");
    expect(instance).toContain("guestAccelerators: []");
    expect(instance).toContain("singleZonePilotOnly: true");
    expect(instance).toContain(
      'network: "projects/example-voice-pbx-pilot/global/networks/drts-voice-pilot-vpc"',
    );
    expect(instance).toContain(
      'subnetwork: "projects/example-voice-pbx-pilot/regions/us-central1/subnetworks/drts-voice-pilot-subnet"',
    );
  });

  it("accepts legal GCE resource names at their boundaries: single letter, trailing digit, hyphens, and exactly 63 characters (F6)", () => {
    const singleLetter = cloneValidConfig();
    singleLetter.gce.instanceName = "a";
    singleLetter.gce.staticIpName = "a";
    expect(renderVoicePbxPilot(singleLetter).ok).toBe(true);

    const trailingDigit = cloneValidConfig();
    trailingDigit.gce.instanceName = "drts-voice-pbx-test-01";
    expect(renderVoicePbxPilot(trailingDigit).ok).toBe(true);

    const maxLength = cloneValidConfig();
    const name63 = `a${"b".repeat(61)}c`;
    expect(name63).toHaveLength(63);
    maxLength.gce.instanceName = name63;
    maxLength.gce.staticIpName = name63;
    expect(renderVoicePbxPilot(maxLength).ok).toBe(true);
  });

  it("renders gce.instanceName/staticIpName/dnsManagedZone as explicit YAML string scalars, even when the value is itself a YAML reserved word (F6)", () => {
    // "true"/"null"/"false" are all syntactically legal GCE resource names
    // (lowercase letters only) — but substituted unquoted into YAML they
    // previously parsed back as a boolean/null of the *wrong type* instead
    // of the configured string, silently corrupting the emitted plan.
    const reservedWordNames = cloneValidConfig();
    reservedWordNames.gce.instanceName = "true";
    reservedWordNames.gce.staticIpName = "null";
    reservedWordNames.gce.dnsManagedZone = "false";
    const result = renderVoicePbxPilot(reservedWordNames);
    if (!result.ok) throw new Error("expected ok render result");

    expect(result.files["gce-instance.yaml"]).toContain('name: "true"');
    expect(result.files["gce-instance.yaml"]).not.toMatch(/name: true(?!")/);

    expect(result.files["reserved-ip-and-dns.yaml"]).toContain('name: "null"');
    expect(result.files["reserved-ip-and-dns.yaml"]).not.toMatch(
      /name: null(?!")/,
    );
    expect(result.files["reserved-ip-and-dns.yaml"]).toContain(
      'managedZone: "false"',
    );
    expect(result.files["reserved-ip-and-dns.yaml"]).not.toMatch(
      /managedZone: false(?!")/,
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
      'network: "projects/example-voice-pbx-pilot/global/networks/drts-voice-pilot-vpc"',
    );
  });

  it("renders a reserved external IP and DNS plan tied to the GCE static IP (F6)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const plan = result.files["reserved-ip-and-dns.yaml"];
    expect(plan).toContain('name: "drts-voice-pbx-test-ip"');
    expect(plan).toContain('address: "192.0.2.10"');
    expect(plan).toContain("addressType: EXTERNAL");
    // GCE_ENDPOINT (and every other compute addresses --purpose value) is
    // valid only for INTERNAL addresses; an EXTERNAL reserved address must
    // not carry it, or the plan cannot be applied as specified.
    expect(plan).not.toContain("purpose:");
    expect(plan).toContain("present: true");
    expect(plan).toContain('name: "voice-pbx-pilot.internal.example.com."');
    expect(plan).toContain('managedZone: "drts-voice-pilot-zone"');
    expect(plan).toContain('rrdatas: ["192.0.2.10"]');
  });

  it("renders a pinned, maintained Asterisk version with the media/Stasis/websocket-channel module set (F5)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const manifest = result.files["asterisk-build-manifest.yaml"];
    expect(manifest).toContain(`pinnedVersion: "${ASTERISK_PINNED_VERSION}"`);
    expect(manifest).toContain('pinnedVersion: "22.12.0"');
    expect(manifest).toContain('pinnedPackage: "asterisk-22.12.0.tar.gz"');
    expect(manifest).toContain(
      'upstreamArchiveSha256: "f8b2ba98aac6c4ff3376bc0a2868bea6ed577ca684efb7ec739ae6e8ce6e35e2"',
    );
    expect(manifest).toContain("res_pjsip.so");
    expect(manifest).toContain("res_stasis.so");
    expect(manifest).toContain("res_http_websocket.so");
    // chan_websocket.so is the actual WebSocket media channel driver;
    // res_http_websocket.so above is only the underlying transport and
    // does not provide it on its own.
    expect(manifest).toContain("chan_websocket.so");
    expect(manifest).toContain("app_stasis.so");
    expect(manifest).toContain("res_rtp_asterisk.so");
    expect(manifest).toContain("res_ari_bridges.so");
    expect(manifest).toContain("installFromUnpinnedLatest: false");
  });

  it("includes the pinned modules needed for ARI events, ExternalMedia and encrypted SIP audio", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");

    const manifest = result.files["asterisk-build-manifest.yaml"];
    if (!manifest) throw new Error("expected rendered Asterisk manifest");
    const prefix = "requiredModules:";
    const modulesLine = manifest
      .split("\n")
      .map((line) => line.trimStart())
      .find((line) => line.startsWith(prefix));
    if (!modulesLine)
      throw new Error("expected requiredModules in Asterisk manifest");
    const modules = JSON.parse(modulesLine.slice(prefix.length));
    expect(modules).toEqual(
      expect.arrayContaining([
        "bridge_simple.so",
        "bridge_softmix.so",
        "res_ari_events.so",
        "res_ari_model.so",
        "res_pjsip_sdp_rtp.so",
        "res_srtp.so",
        "res_websocket_client.so",
        "res_pjsip_endpoint_identifier_ip.so",
        "res_pjsip_outbound_authenticator_digest.so",
        "pbx_config.so",
      ]),
    );
    expect(new Set(modules).size).toBe(modules.length);
  });

  it("ships func_callerid.so whenever the rendered dialplan reads CALLERID", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");

    // Without the module Asterisk substitutes an empty string, so the Worker
    // receives a Stasis start without the caller number.
    expect(result.files["extensions.conf"]).toContain("${CALLERID(num)}");
    expect(ASTERISK_REQUIRED_MODULES).toContain("func_callerid.so");
    expect(result.files["asterisk-build-manifest.yaml"]).toContain(
      '"func_callerid.so"',
    );
  });

  it("ships res_ari_asterisk.so because the Worker reads /asterisk/info", async () => {
    const requests: string[] = [];
    const client = new AriHttpClient({
      baseUrl: "http://127.0.0.1:8088",
      ariUsername: "synthetic",
      ariPassword: "synthetic",
      fetchImpl: async (input) => {
        requests.push(new URL(String(input)).pathname);
        return Response.json({
          system: { entity_id: "02:00:00:00:00:01" },
          status: { startup_time: "2026-12-23T00:00:00.000Z" },
        });
      },
    });
    await client.getInstanceIdentity(new AbortController().signal);
    expect(requests).toEqual(["/ari/asterisk/info"]);

    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    expect(ASTERISK_REQUIRED_MODULES).toContain("res_ari_asterisk.so");
    expect(result.files["asterisk-build-manifest.yaml"]).toContain(
      '"res_ari_asterisk.so"',
    );
  });

  it("ships bridge_holding.so because the Worker dials agents through /channels/{id}/dial", async () => {
    const requests: string[] = [];
    const client = new AriHttpClient({
      baseUrl: "http://127.0.0.1:8088",
      ariUsername: "synthetic",
      ariPassword: "synthetic",
      fetchImpl: async (input, init) => {
        requests.push(`${init?.method} ${new URL(String(input)).pathname}`);
        return new Response(null, { status: 204 });
      },
    });
    await client.dialHandoffChannel(
      "agent-leg",
      "caller-leg",
      20,
      new AbortController().signal,
    );
    expect(requests).toEqual(["POST /ari/channels/agent-leg/dial"]);

    // Asterisk parks the unbridged agent channel in a "holding" bridge before
    // ast_call (22.12.0 res/stasis/control.c:1711-1719). Without this module
    // ARI still answers 204, but no INVITE is sent to the agent.
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const manifest = result.files["asterisk-build-manifest.yaml"] ?? "";
    expect(
      ASTERISK_REQUIRED_MODULES.filter((name) => name === "bridge_holding.so"),
    ).toHaveLength(1);
    expect(manifest.match(/"bridge_holding\.so"/g)).toHaveLength(1);
  });

  it("ships res_pjsip_caller_id.so because CALLERID(num) is empty without it", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");

    // func_callerid.so only reads the channel. For an inbound PJSIP call this
    // module is what copies the number there from the INVITE (22.12.0
    // res/res_pjsip_caller_id.c:227, channels/chan_pjsip.c:662,735).
    expect(result.files["extensions.conf"]).toContain("${CALLERID(num)}");
    const manifest = result.files["asterisk-build-manifest.yaml"] ?? "";
    expect(
      ASTERISK_REQUIRED_MODULES.filter(
        (name) => name === "res_pjsip_caller_id.so",
      ),
    ).toHaveLength(1);
    expect(manifest.match(/"res_pjsip_caller_id\.so"/g)).toHaveLength(1);
    // Its .requires (res_pjsip_caller_id.c:638) must be in the list as well.
    expect(ASTERISK_REQUIRED_MODULES).toEqual(
      expect.arrayContaining(["res_pjsip.so", "res_pjsip_session.so"]),
    );
  });

  it("keeps the release build lock in step with every reviewed source file", () => {
    const root = new URL("../../../", import.meta.url);
    const lock = JSON.parse(
      readFileSync(
        new URL(
          "operations/verification/voice-pbx-release-build/inputs.lock.json",
          root,
        ),
        "utf8",
      ),
    ) as { sourceBytes: number; sourceFileSha256: Record<string, string> };
    const files = Object.keys(lock.sourceFileSha256).map(
      (path) => [path, readFileSync(new URL(path, root))] as const,
    );
    expect(
      Object.fromEntries(
        files.map(([path, bytes]) => [
          path,
          createHash("sha256").update(bytes).digest("hex"),
        ]),
      ),
    ).toEqual(lock.sourceFileSha256);
    expect(files.reduce((total, [, bytes]) => total + bytes.length, 0)).toBe(
      lock.sourceBytes,
    );
  });

  it("pins an Asterisk version that actually supports every required module (F5)", () => {
    // chan_websocket.so requires >= 20.16.0 or >= 22.6.0; the real pinned
    // constants must satisfy this (module load already asserted it once —
    // this re-checks it explicitly against the exported values).
    expect(() =>
      assertAsteriskPinIsCompatible(
        ASTERISK_PINNED_VERSION,
        ASTERISK_REQUIRED_MODULES,
      ),
    ).not.toThrow();

    // An older pin that still claims to ship chan_websocket.so must fail
    // closed instead of silently rendering an unsatisfiable manifest.
    expect(() =>
      assertAsteriskPinIsCompatible("20.11.1", ["chan_websocket.so"]),
    ).toThrow(/does not support chan_websocket\.so/);
    expect(() =>
      assertAsteriskPinIsCompatible("22.5.9", ["chan_websocket.so"]),
    ).toThrow(/does not support chan_websocket\.so/);

    // A pin that never claims chan_websocket.so has nothing to check.
    expect(() =>
      assertAsteriskPinIsCompatible("20.11.1", ["res_pjsip.so"]),
    ).not.toThrow();
  });

  it("renders an explicit media contract documenting codec/ptime/DTMF (F5)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const contract = result.files["media-contract.yaml"];
    expect(contract).toContain('allowedCodecs: ["ulaw","alaw"]');
    expect(contract).toContain("ptimeMs: 20");
    expect(contract).toContain('dtmfMode: "rfc4733"');
    expect(contract).toContain('mediaEncryption: "sdes"');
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
    // secretAccessor must never appear in the project-wide service-account
    // role list: it is granted only per-secret in secret-manager-plan.yaml
    // (see the F6 scoping test below), and allowing it here would silently
    // reintroduce the unscoped grant that per-secret binding replaced.
    expect(serviceAccount).not.toContain("secretmanager.secretAccessor");
  });

  it("renders the secret manager plan with resource references, never secret material", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const secretPlan = result.files["secret-manager-plan.yaml"];
    expect(secretPlan).toContain(
      'ariPassword: "projects/example-voice-pbx-pilot/secrets/drts-voice-ari-password/versions/latest"',
    );
    expect(secretPlan).toContain(
      'sipDigestPassword: "projects/example-voice-pbx-pilot/secrets/drts-voice-sip-digest/versions/latest"',
    );
  });

  it("materializes carrier.tls's cert/privKey Secret Manager refs to their pjsip.conf destinations (F4/F6)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const secretPlan = result.files["secret-manager-plan.yaml"];
    expect(secretPlan).toContain(
      'secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert',
    );
    expect(secretPlan).toContain(
      'destination: "/etc/asterisk/keys/carrier-cert.pem"',
    );
    expect(secretPlan).toContain(
      'secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key',
    );
    expect(secretPlan).toContain(
      'destination: "/etc/asterisk/keys/carrier-key.pem"',
    );
  });

  it("grants per-secret IAM bindings for the TLS cert/privKey secrets too, not just the password secrets (F4/F6)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const secretPlan = result.files["secret-manager-plan.yaml"];
    expect(secretPlan).toContain(
      '- secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert"\n    role: roles/secretmanager.secretAccessor\n    member: "serviceAccount:drts-voice-gateway@example-voice-pbx-pilot.iam.gserviceaccount.com"',
    );
    expect(secretPlan).toContain(
      '- secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key"\n    role: roles/secretmanager.secretAccessor\n    member: "serviceAccount:drts-voice-gateway@example-voice-pbx-pilot.iam.gserviceaccount.com"',
    );
    // TLS bindings must never carry a /versions/... suffix, same invariant
    // as the password-secret bindings above.
    expect(secretPlan).not.toMatch(/- secret: .*tls-(?:cert|key)\/versions\//);
  });

  it("changes the rendered secret-manager-plan output when carrier.tls's secret refs change — they are not discarded (F4/F6)", () => {
    const baseline = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!baseline.ok) throw new Error("expected ok render result");

    const alternate = cloneValidConfig();
    alternate.carrier.tls!.certSecretRef =
      "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert-alt/versions/latest";
    alternate.carrier.tls!.privKeySecretRef =
      "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key-alt/versions/latest";
    const changed = renderVoicePbxPilot(alternate);
    if (!changed.ok) throw new Error("expected ok render result");

    expect(changed.files["secret-manager-plan.yaml"]).not.toEqual(
      baseline.files["secret-manager-plan.yaml"],
    );
    expect(changed.files["secret-manager-plan.yaml"]).toContain(
      'secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert-alt',
    );
    expect(changed.files["secret-manager-plan.yaml"]).toContain(
      'secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key-alt',
    );
    // Every other rendered artifact is untouched by a Secret Manager
    // reference change — only the plan that actually links secrets changes.
    expect(changed.files["pjsip.conf"]).toEqual(baseline.files["pjsip.conf"]);
  });

  it("preserves the exact Secret Manager version of carrier.tls.certSecretRef in the materialization mapping — a version-only change renders differently (F4/F6)", () => {
    const v1 = cloneValidConfig();
    v1.carrier.tls!.certSecretRef =
      "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert/versions/1";
    const v2 = cloneValidConfig();
    v2.carrier.tls!.certSecretRef =
      "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert/versions/2";

    const renderedV1 = renderVoicePbxPilot(v1);
    const renderedV2 = renderVoicePbxPilot(v2);
    if (!renderedV1.ok || !renderedV2.ok) {
      throw new Error("expected ok render result");
    }

    expect(renderedV1.files["secret-manager-plan.yaml"]).toContain(
      'secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert/versions/1"',
    );
    expect(renderedV2.files["secret-manager-plan.yaml"]).toContain(
      'secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert/versions/2"',
    );
    expect(renderedV1.files["secret-manager-plan.yaml"]).not.toEqual(
      renderedV2.files["secret-manager-plan.yaml"],
    );
    // The IAM binding stays resource-scoped (no version) regardless.
    expect(renderedV1.files["secret-manager-plan.yaml"]).not.toMatch(
      /- secret: .*tls-cert\/versions\//,
    );
  });

  it("preserves the exact Secret Manager version of carrier.tls.privKeySecretRef in the materialization mapping — a version-only change renders differently (F4/F6)", () => {
    const v1 = cloneValidConfig();
    v1.carrier.tls!.privKeySecretRef =
      "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key/versions/1";
    const v2 = cloneValidConfig();
    v2.carrier.tls!.privKeySecretRef =
      "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key/versions/2";

    const renderedV1 = renderVoicePbxPilot(v1);
    const renderedV2 = renderVoicePbxPilot(v2);
    if (!renderedV1.ok || !renderedV2.ok) {
      throw new Error("expected ok render result");
    }

    expect(renderedV1.files["secret-manager-plan.yaml"]).toContain(
      'secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key/versions/1"',
    );
    expect(renderedV2.files["secret-manager-plan.yaml"]).toContain(
      'secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key/versions/2"',
    );
    expect(renderedV1.files["secret-manager-plan.yaml"]).not.toEqual(
      renderedV2.files["secret-manager-plan.yaml"],
    );
    expect(renderedV1.files["secret-manager-plan.yaml"]).not.toMatch(
      /- secret: .*tls-key\/versions\//,
    );
  });

  it("preserves TLS secret versions in the materialization mapping under TLS+ip-auth too (F4/F6)", () => {
    const v1 = ipAuthModeConfig();
    v1.carrier.tls!.certSecretRef =
      "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert/versions/1";
    v1.carrier.tls!.privKeySecretRef =
      "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key/versions/1";
    const v2 = ipAuthModeConfig();
    v2.carrier.tls!.certSecretRef =
      "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert/versions/2";
    v2.carrier.tls!.privKeySecretRef =
      "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key/versions/2";

    const renderedV1 = renderVoicePbxPilot(v1);
    const renderedV2 = renderVoicePbxPilot(v2);
    if (!renderedV1.ok || !renderedV2.ok) {
      throw new Error("expected ok render result");
    }

    expect(renderedV1.files["secret-manager-plan.yaml"]).toContain(
      "versions/1",
    );
    expect(renderedV2.files["secret-manager-plan.yaml"]).toContain(
      "versions/2",
    );
    expect(renderedV1.files["secret-manager-plan.yaml"]).not.toEqual(
      renderedV2.files["secret-manager-plan.yaml"],
    );
  });

  it("renders TLS secret materialization/bindings independently of authMode — TLS+ip-auth is not an unsupported combination (F4/F6)", () => {
    const result = renderVoicePbxPilot(ipAuthModeConfig());
    if (!result.ok) throw new Error("expected ok render result");
    const secretPlan = result.files["secret-manager-plan.yaml"];
    expect(secretPlan).toContain(
      'secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-cert',
    );
    expect(secretPlan).toContain(
      'secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-tls-key',
    );
    // ip-auth mode has no registered Contact, so no SIP digest secret.
    expect(secretPlan).not.toContain("drts-voice-sip-digest");
  });

  it("materializes nothing for TLS in non-TLS transport mode (no certSecretRef/privKeySecretRef to link)", () => {
    const config = cloneValidConfig();
    config.carrier.signalingTransport = "udp";
    config.carrier.nonTlsExceptionReason = "pilot bench test over plain UDP";
    delete config.carrier.tls;
    const result = renderVoicePbxPilot(config);
    if (!result.ok) throw new Error("expected ok render result");
    expect(result.files["secret-manager-plan.yaml"]).toContain("tls:\n  null");
    expect(result.files["secret-manager-plan.yaml"]).not.toContain(
      "drts-voice-tls",
    );
  });

  it("scopes each Secret Manager IAM binding to its own secret resource, not an unscoped project-wide grant (F6)", () => {
    const result = renderVoicePbxPilot(validVoicePbxPilotConfig);
    if (!result.ok) throw new Error("expected ok render result");
    const secretPlan = result.files["secret-manager-plan.yaml"];
    expect(secretPlan).toContain(
      '- secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-ari-password"',
    );
    expect(secretPlan).toContain(
      '- secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-sip-digest"',
    );
    expect(secretPlan).toContain(
      'member: "serviceAccount:drts-voice-gateway@example-voice-pbx-pilot.iam.gserviceaccount.com"',
    );
    expect(secretPlan).toContain("role: roles/secretmanager.secretAccessor");
    // Neither binding carries a /versions/... suffix: an IAM binding is
    // scoped to the secret resource, not to one specific version of it.
    expect(secretPlan).not.toMatch(/- secret: .*\/versions\//);
  });

  it("omits the sipDigestPassword IAM binding in ip-auth mode (no such secret to bind)", () => {
    const result = renderVoicePbxPilot(ipAuthModeConfig());
    if (!result.ok) throw new Error("expected ok render result");
    const secretPlan = result.files["secret-manager-plan.yaml"];
    expect(secretPlan).toContain(
      '- secret: "projects/example-voice-pbx-pilot/secrets/drts-voice-ari-password"',
    );
    expect(secretPlan).not.toContain("drts-voice-sip-digest");
  });

  it("only allows the Carrier-validated PCMU/PCMA codec pair", () => {
    expect(ALLOWED_CODECS).toEqual(new Set(["ulaw", "alaw"]));
  });
});

// res_ari_asterisk.so adds module and configuration endpoints to ARI, so the
// credential, bind address and firewall that guard ARI are checked together.
describe.each([
  { label: "localhost ARI with TLS signalling", config: cloneValidConfig() },
  {
    label: "RFC1918 ARI with UDP signalling",
    config: rfc1918AriUdpSignalingConfig(),
  },
])("UV-PBX-001 ARI exposure: $label", ({ config }) => {
  function renderFile(name: string): string {
    const result = renderVoicePbxPilot(config);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    const content = result.files[name];
    if (content === undefined) throw new Error(`expected rendered ${name}`);
    return content;
  }

  it("opens only the SIP, RTP and IAP SSH ports in the firewall plan", () => {
    const { carrier } = config;
    expect(
      parseFirewallRules(renderFile("firewall-rules.yaml")).map((rule) => ({
        name: rule.name,
        direction: rule.fields.direction,
        sourceRanges: rule.fields.sourceRanges,
        allowed: rule.allowed,
      })),
    ).toEqual([
      {
        name: "allow-carrier-sip-signaling",
        direction: "INGRESS",
        sourceRanges: JSON.stringify(carrier.signalingCidrs),
        allowed: [
          {
            protocol: carrier.signalingTransport === "udp" ? "udp" : "tcp",
            ports: [String(carrier.signalingPort)],
          },
        ],
      },
      {
        name: "allow-carrier-rtp-media",
        direction: "INGRESS",
        sourceRanges: JSON.stringify(carrier.mediaCidrs),
        allowed: [
          {
            protocol: "udp",
            ports: [`${carrier.rtpPortRangeStart}-${carrier.rtpPortRangeEnd}`],
          },
        ],
      },
      {
        name: "allow-iap-admin-ssh",
        direction: "INGRESS",
        sourceRanges: JSON.stringify([IAP_ADMIN_CIDR]),
        allowed: [{ protocol: "tcp", ports: ["22"] }],
      },
    ]);
  });

  it("never opens the ARI port, alone or inside a port range", () => {
    const rules = parseFirewallRules(renderFile("firewall-rules.yaml"));
    expect(rules.length).toBeGreaterThan(0);
    expect(
      rules
        .filter(({ allowed }) =>
          allowed.some(({ ports }) => opensPort(ports, config.ariBindPort)),
        )
        .map(({ name }) => name),
    ).toEqual([]);
  });

  it("defines a single ARI user whose password comes from Secret Manager", () => {
    const { sections, entries } = parseAsteriskConf(renderFile("ari.conf"));
    expect(sections).toEqual(["general", config.ariUsername]);
    expect(entries.filter(({ key }) => key === "type")).toEqual([
      { section: config.ariUsername, key: "type", value: "user" },
    ]);
    expect(entries.filter(({ key }) => key === "password")).toEqual([
      {
        section: config.ariUsername,
        key: "password",
        value: "${SECRET:ariPassword}",
      },
    ]);
    expect(renderFile("secret-manager-plan.yaml")).toContain(
      `\n  ariPassword: ${JSON.stringify(config.secrets.ariPassword)}\n`,
    );
  });

  it("binds the ARI HTTP server to localhost or an RFC1918 address only", () => {
    const { entries } = parseAsteriskConf(renderFile("http.conf"));
    // Also matches tlsbindaddr, which would open a second listener.
    const binds = entries.filter(({ key }) => key.endsWith("bindaddr"));
    expect(
      binds.filter(
        ({ value }) => value !== "localhost" && !LOCAL_OR_RFC1918.check(value),
      ),
    ).toEqual([]);
    expect(binds).toEqual([
      { section: "general", key: "bindaddr", value: config.ariBindAddress },
    ]);
    // The firewall check above is only meaningful for the port ARI listens on.
    expect(entries.filter(({ key }) => key === "bindport")).toEqual([
      {
        section: "general",
        key: "bindport",
        value: String(config.ariBindPort),
      },
    ]);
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
