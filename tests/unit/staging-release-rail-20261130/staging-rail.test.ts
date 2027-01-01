import { createRequire } from "node:module";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MITAKE_API_URL,
  MitakeSmsAdapter,
  TwilioSmsAdapter,
  createSmsPortFromEnv,
  mitakeSmsConfigFromEnv,
} from "../../../apps/api/src/modules/passenger-app/otp/sms.port";

// STAGING-RELEASE-RAIL-20261130: staging rehearses production on the same
// release rail. Only the phase-1 front door differs; production must not move.
const require = createRequire(import.meta.url);
const railDir = path.resolve(
  __dirname,
  "../../../operations/verification/production-release-rail",
);
const {
  TOPOLOGY,
  buildPlan,
  deployArgs,
  railTier,
  railFiles,
  iapAuthorizedMembers,
} = require(path.join(railDir, "rail.cjs"));
const { preflight } = require(path.join(railDir, "preflight.cjs"));
const { deploy, verify } = require(path.join(railDir, "run.cjs"));
const { checkPublicEntryPolicies } = require(
  path.join(railDir, "public-entry.cjs"),
);
const {
  fixture,
  withSmoke,
  SHA,
  TAG,
  DEPLOYER,
  PROJECT_NUMBER,
  IAP_IDS,
  PUBLIC_IDS,
  IAP_EMAILS,
} = require("./fixture.cjs");
const prod = require("../sr-prod-full-surface-rail-20261012/fixture.cjs");
const { productionOutputs } = require("./prod-outputs.cjs");

const ids = TOPOLOGY.map(([id]: [string]) => id);
const imagesFor = (plan: any) =>
  Object.fromEntries(
    plan.builds.map((b: any) => [
      b.id,
      `${plan.registry}/${b.id}@sha256:${"a".repeat(64)}`,
    ]),
  );
const stagingPlan = () => {
  const f = fixture();
  return {
    ...f,
    plan: preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud, "staging"),
  };
};
const argValue = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const envOf = (args: string[]) =>
  Object.fromEntries(
    argValue(args, "--set-env-vars")!
      .replace(/^\^~DRTS~\^/, "")
      .split("~DRTS~")
      .map((pair) => [
        pair.slice(0, pair.indexOf("=")),
        pair.slice(pair.indexOf("=") + 1),
      ]),
  );

describe("tier selection", () => {
  it("defaults to production and accepts only production or staging", () => {
    expect(railTier(undefined)).toBe("production");
    expect(railTier("production")).toBe("production");
    expect(railTier("staging")).toBe("staging");
    for (const bad of ["", "prod", "stage", "dev", "STAGING", " staging"])
      expect(() => railTier(bad)).toThrow("RAIL_TIER");
    const f = fixture();
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "stage")).toThrow(
      "RAIL_TIER",
    );
    expect(railFiles("production")).toEqual({
      plan: "production-plan.json",
      images: "production-images",
      evidence: "production-evidence.json",
    });
    expect(railFiles("staging").evidence).toBe("staging-evidence.json");
  });

  it.each([
    ["preflight.cjs", []],
    ["run.cjs", ["deploy"]],
  ])(
    "%s CLI rejects an invalid RAIL_TIER before reading any input",
    (file, args) => {
      const dir = mkdtempSync(path.join(tmpdir(), "staging-rail-tier-"));
      try {
        const result = spawnSync(
          process.execPath,
          [path.join(railDir, file), ...args],
          {
            cwd: dir,
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              RAIL_TIER: "qa",
              GITHUB_OUTPUT: path.join(dir, "output"),
            },
          },
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          "Missing or invalid production configuration: RAIL_TIER",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("records the tier in both plans", () => {
    const f = fixture();
    expect(buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging").tier).toBe(
      "staging",
    );
    const p = prod.fixture();
    expect(buildPlan(p.vars, prod.SHA, prod.TAG, prod.DEPLOYER).tier).toBe(
      "production",
    );
  });

  it("reads only STAGING_ variables in staging and only PROD_ in production", () => {
    const f = fixture();
    const both = { ...prod.fixture().vars, ...f.vars };
    const staged = buildPlan(both, SHA, TAG, DEPLOYER, "staging");
    expect(staged.project).toBe(f.vars.STAGING_GCP_PROJECT_ID);
    const produced = buildPlan(both, prod.SHA, prod.TAG, prod.DEPLOYER);
    expect(produced.project).toBe(prod.fixture().vars.PROD_GCP_PROJECT_ID);
    // A staging plan never needs PROD_ inputs.
    expect(Object.keys(f.vars).every((key) => key.startsWith("STAGING_"))).toBe(
      true,
    );
  });
});

describe("staging runtime identity is production-strict", () => {
  it("emits NODE_ENV=production and DRTS_ENV/APP_ENV=staging on api and every web service", () => {
    const { plan } = stagingPlan();
    expect(plan.services.map((s: any) => s.id)).toEqual(ids);
    for (const service of plan.services) {
      const env = envOf(deployArgs(plan, service, imagesFor(plan)[service.id]));
      expect(env.NODE_ENV).toBe("production");
      expect(env.DRTS_ENV).toBe("staging");
      expect(env.APP_ENV).toBe("staging");
      expect(env.DRTS_CANDIDATE_SHA).toBe(SHA);
    }
    const api = plan.services[0];
    expect(api.env).toMatchObject({
      AUTH_MODE: "production",
      OIDC_MOCK_MODE: "false",
      STRICT_IAP_MODE: "true",
      SESSION_STORE_TYPE: "durable",
    });
    const pax = plan.services.find((s: any) => s.id === "passenger-app-web");
    expect(pax.env).toEqual({
      NODE_ENV: "production",
      DRTS_ENV: "staging",
      APP_ENV: "staging",
      DRTS_CANDIDATE_SHA: SHA,
      DRTS_API_URL: api.origin,
      DRTS_API_AUTH_AUDIENCE: "staging-api-audience",
    });
    expect(pax.secrets).toEqual({});
  });

  it("passes the real strict auth startup validator as staging, and still requires AUTH_MODE=production", () => {
    const f = fixture();
    f.vars.STAGING_AUTH_MODE = "staging";
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      "STAGING_AUTH_MODE",
    );
    const g = fixture();
    const plan = preflight(g.vars, SHA, TAG, DEPLOYER, g.cloud, "staging");
    expect(plan.services[0].secrets.DATABASE_URL).toBe("drts-staging-db-url:7");
    // Same strict secret validation as production.
    g.values["drts-staging-cookie-secret"] = "weak";
    expect(() =>
      preflight(g.vars, SHA, TAG, DEPLOYER, g.cloud, "staging"),
    ).toThrow();
  });

  it.each([
    "PRODUCT_WEB_ALLOW_UNAUTHENTICATED",
    "ALLOW_INSECURE_DEV_AUTH",
    "DRTS_DEV_MFA_WAIVED",
    "OIDC_MOCK_MODE",
    "WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED",
    "BANK_CONSOLE_DEMO_LOGIN",
    "REFERRAL_EMBED_DEMO",
  ])("rejects forbidden STAGING_%s before any cloud call", (flag) => {
    const f = fixture();
    f.vars[`STAGING_${flag}`] = "true";
    expect(() =>
      preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud, "staging"),
    ).toThrow(`STAGING_${flag}`);
    expect(f.calls).toEqual([]);
    f.vars[`STAGING_${flag}`] = "false";
    expect(() =>
      buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging"),
    ).not.toThrow();
  });

  it("still rejects demo channel-partner identities in staging", () => {
    const f = fixture();
    f.vars.STAGING_DRTS_PARTNER_ID = "partner-referral-demo-001";
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      "staging channel partner identity",
    );
  });

  it.each([
    "STAGING_GCP_PROJECT_NUMBER",
    "STAGING_IAP_CLIENT_ID",
    "STAGING_PUBLIC_ENTRY_CONFIG_JSON",
    "STAGING_DRTS_FLEET_PARTNER_ID",
    "STAGING_DRTS_ENTERPRISE_DISPATCH_TENANT_ID",
    "STAGING_REFERRAL_EMBED_ALLOWED_HOSTS",
    "STAGING_GCP_MIGRATION_JOB",
  ])("requires %s", (key) => {
    const f = fixture();
    delete f.vars[key];
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      key === "STAGING_PUBLIC_ENTRY_CONFIG_JSON" ? "F-PUBLIC-ENTRY" : key,
    );
  });

  it.each(["12a", "0123456789", "-1", "1e9"])(
    "rejects a non-digit or malformed project number %s",
    (value) => {
      const f = fixture();
      f.vars.STAGING_GCP_PROJECT_NUMBER = value;
      expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
        "STAGING_GCP_PROJECT_NUMBER",
      );
    },
  );

  it.each([
    ["equal", "STAGING_GCP_PROJECT_ID", "drts-staging-fixture"],
    ["prod-named project", "STAGING_GCP_PROJECT_ID", "drts-prod-shadow"],
    [
      "prod runtime",
      "STAGING_GCP_RUNTIME_SERVICE_ACCOUNT",
      "runtime@drts-prod-fixture.iam.gserviceaccount.com",
    ],
    ["prod secret prefix", "STAGING_SECRET_PREFIX", "drts-prod"],
    ["prod-like secret prefix", "STAGING_SECRET_PREFIX", "drts-prod-copy"],
  ])("rejects a production crossover (%s)", (label, key, value) => {
    const f = fixture();
    if (label === "equal") f.vars.PROD_GCP_PROJECT_ID = value;
    else if (key === "STAGING_GCP_PROJECT_ID") {
      f.vars.STAGING_GCP_PROJECT_ID = value;
      f.vars.STAGING_GCP_RUNTIME_SERVICE_ACCOUNT = `runtime@${value}.iam.gserviceaccount.com`;
      f.vars.STAGING_GCP_CLOUDSQL_INSTANCE = `${value}:us-central1:database`;
    } else f.vars[key] = value;
    if (key === "STAGING_GCP_RUNTIME_SERVICE_ACCOUNT")
      f.vars.PROD_GCP_PROJECT_ID = "drts-prod-fixture";
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(key);
  });

  it("accepts a distinct production project alongside staging variables", () => {
    const f = fixture();
    f.vars.PROD_GCP_PROJECT_ID = "drts-prod-fixture";
    expect(() =>
      buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging"),
    ).not.toThrow();
  });

  it("rejects an api audience that would split into several custom audiences", () => {
    const f = fixture();
    f.vars.STAGING_IAP_CLIENT_ID = "one,two";
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      "STAGING_IAP_CLIENT_ID",
    );
  });
});

describe("staging network topology", () => {
  it("deploys every service with ingress all, Cloud Run IAP on the consoles and channel partner portal, a private api and public app-auth hosts", () => {
    const { plan } = stagingPlan();
    const images = imagesFor(plan);
    for (const service of plan.services) {
      const args = deployArgs(plan, service, images[service.id]);
      expect(argValue(args, "--ingress")).toBe("all");
      expect(args).toContain("--quiet");
      expect(argValue(args, "--set-secrets") ?? "").not.toContain(":latest");
      if (IAP_IDS.includes(service.id)) {
        expect(service.access).toBe("iap");
        expect(args).toContain("--iap");
        expect(args).toContain("--no-allow-unauthenticated");
        expect(args).not.toContain("--allow-unauthenticated");
      } else if (service.id === "api") {
        expect(service.access).toBe("private");
        expect(args).toContain("--no-allow-unauthenticated");
        expect(args).not.toContain("--iap");
        expect(args).toContain("--no-iap");
        expect(argValue(args, "--set-custom-audiences")).toBe(
          "staging-api-audience",
        );
        expect(argValue(args, "--set-cloudsql-instances")).toBe(plan.cloudsql);
      } else {
        expect(PUBLIC_IDS).toContain(service.id);
        expect(service.access).toBe("public");
        expect(service.transportAudience).toBeNull();
        expect(args).toContain("--allow-unauthenticated");
        expect(args).not.toContain("--iap");
      }
      expect(argValue(args, "--min-instances")).toBe(
        service.id === "api" ? "1" : "0",
      );
      expect(argValue(args, "--max-instances")).toBe(
        service.id === "api" ? "2" : "1",
      );
    }
    expect(IAP_IDS).toHaveLength(4);
    expect(PUBLIC_IDS).toHaveLength(6);
    expect(
      plan.services.find((s: any) => s.id === "channel-partner-portal-web")
        .access,
    ).toBe("iap");
  });

  it("gives each IAP host the computed Cloud Run IAP audience setting it actually reads, without per-console OAuth clients", () => {
    const { plan, vars } = stagingPlan();
    expect(Object.keys(vars).filter((k) => /_IAP_CLIENT_ID$/.test(k))).toEqual([
      "STAGING_IAP_CLIENT_ID",
    ]);
    const audienceOf = (id: string) =>
      `/projects/${PROJECT_NUMBER}/locations/us-central1/services/${
        plan.services.find((s: any) => s.id === id).name
      }`;
    for (const id of IAP_IDS) {
      const service = plan.services.find((s: any) => s.id === id);
      expect(service.transportAudience).toBeNull();
      if (["platform-admin-web", "ops-console-web"].includes(id))
        // control-plane-auth verifies the assertion in these BFFs.
        expect(service.env).toMatchObject({
          IAP_EXPECTED_AUDIENCE: audienceOf(id),
          IAP_EXPECTED_ISSUER: "https://cloud.google.com/iap",
          CONTROL_PLANE_IAP_ENABLED: "true",
        });
      else expect(service.env).not.toHaveProperty("IAP_EXPECTED_AUDIENCE");
    }
    const bank = plan.services.find((s: any) => s.id === "bank-console-web");
    expect(bank.env.BANK_IAP_AUDIENCE).toBe(audienceOf("bank-console-web"));
    const channel = plan.services.find(
      (s: any) => s.id === "channel-partner-portal-web",
    );
    expect(channel.env).not.toHaveProperty("CONTROL_PLANE_IAP_ENABLED");
    for (const service of plan.services.filter(
      (s: any) => !["platform-admin-web", "ops-console-web"].includes(s.id),
    ))
      expect(service.env).not.toHaveProperty("CONTROL_PLANE_IAP_ENABLED");
  });

  it("derives the api assertion audience list from every console that forwards its IAP assertion", () => {
    const { plan } = stagingPlan();
    const audienceOf = (id: string) =>
      `/projects/${PROJECT_NUMBER}/locations/us-central1/services/${
        plan.services.find((s: any) => s.id === id).name
      }`;
    const expected = ["platform-admin-web", "ops-console-web"]
      .map(audienceOf)
      .join(",");
    expect(plan.services[0].env.IAP_EXPECTED_AUDIENCE).toBe(expected);
    // The bank and channel partner BFFs never forward an assertion to the api.
    expect(expected).not.toContain("bank-console-web");
    expect(expected).not.toContain("channel-partner-portal-web");
    const f = fixture();
    f.vars.STAGING_IAP_EXPECTED_AUDIENCE = expected;
    expect(() =>
      buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging"),
    ).not.toThrow();
    f.vars.STAGING_IAP_EXPECTED_AUDIENCE = audienceOf("platform-admin-web");
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      "STAGING_IAP_EXPECTED_AUDIENCE",
    );
    // Production keeps its single required variable.
    const p = prod.fixture();
    delete p.vars.PROD_IAP_EXPECTED_AUDIENCE;
    expect(() => buildPlan(p.vars, prod.SHA, prod.TAG, prod.DEPLOYER)).toThrow(
      "PROD_IAP_EXPECTED_AUDIENCE",
    );
  });

  it("rejects a stale STAGING_BANK_IAP_AUDIENCE but accepts the computed one", () => {
    const f = fixture();
    f.vars.STAGING_BANK_IAP_AUDIENCE = "/projects/1/global/backendServices/2";
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      "STAGING_BANK_IAP_AUDIENCE",
    );
    f.vars.STAGING_BANK_IAP_AUDIENCE = `/projects/${PROJECT_NUMBER}/locations/us-central1/services/drts-staging-bank-console-web`;
    expect(() =>
      buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging"),
    ).not.toThrow();
  });

  it.each([
    ["TENANT_CONSOLE", "false"],
    ["AGENCY_PORTAL", "false"],
    ["PASSENGER_APP", "no"],
    ["PLATFORM_ADMIN", "true"],
    ["CHANNEL_PARTNER_PORTAL", "true"],
    ["API", "true"],
  ])(
    "rejects STAGING_%s_ALLOW_UNAUTHENTICATED=%s that contradicts the fixed exposure",
    (key, value) => {
      const f = fixture();
      f.vars[`STAGING_${key}_ALLOW_UNAUTHENTICATED`] = value;
      expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
        `STAGING_${key}_ALLOW_UNAUTHENTICATED`,
      );
    },
  );

  it("accepts redundant matching exposure settings", () => {
    const f = fixture();
    f.vars.STAGING_TENANT_CONSOLE_ALLOW_UNAUTHENTICATED = "true";
    f.vars.STAGING_OPS_CONSOLE_ALLOW_UNAUTHENTICATED = "false";
    const agency = buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging").services.at(
      -1,
    );
    expect(agency).toMatchObject({
      id: "agency-portal-web",
      allowUnauthenticated: true,
    });
  });
});

describe("staging public entry", () => {
  it("accepts run-app-public entries and an empty passenger provider list in staging only", () => {
    const { plan } = stagingPlan();
    const pax = plan.services.find((s: any) => s.id === "passenger-app-web");
    expect(pax.publicEntry).toEqual({
      mode: "run-app-public",
      expectedProviders: [],
    });
    const p = prod.fixture();
    const config = JSON.parse(p.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON);
    config["passenger-app-web"].expectedProviders = [];
    p.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON = JSON.stringify(config);
    expect(() => buildPlan(p.vars, prod.SHA, prod.TAG, prod.DEPLOYER)).toThrow(
      "expectedProviders",
    );
  });

  it("rejects run-app-public in production and the LB iap-public-entry mode in staging", () => {
    const p = prod.fixture();
    p.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON =
      fixture().vars.STAGING_PUBLIC_ENTRY_CONFIG_JSON;
    expect(() => buildPlan(p.vars, prod.SHA, prod.TAG, prod.DEPLOYER)).toThrow(
      "iap-public-entry",
    );
    const f = fixture();
    f.vars.STAGING_PUBLIC_ENTRY_CONFIG_JSON =
      prod.fixture().vars.PROD_PUBLIC_ENTRY_CONFIG_JSON;
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      "run-app-public",
    );
  });

  it.each([
    [
      "extra console entry",
      (c: any) => (c["ops-console-web"] = c["passenger-app-web"]),
    ],
    ["missing passenger", (c: any) => delete c["passenger-app-web"]],
    [
      "unknown provider",
      (c: any) => (c["passenger-app-web"].expectedProviders = ["fake"]),
    ],
    [
      "duplicate provider",
      (c: any) =>
        (c["passenger-app-web"].expectedProviders = ["google", "google"]),
    ],
    ["missing slug", (c: any) => delete c["referral-embed-web"].entrySlug],
    [
      "foreign entry host",
      (c: any) =>
        (c["referral-embed-web"].entryHost = "partner-embed.drts.invalid"),
    ],
  ])("rejects staging public entry with %s", (_label, mutate) => {
    const f = fixture();
    const config = JSON.parse(f.vars.STAGING_PUBLIC_ENTRY_CONFIG_JSON);
    mutate(config);
    f.vars.STAGING_PUBLIC_ENTRY_CONFIG_JSON = JSON.stringify(config);
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      /F-PUBLIC-ENTRY|STAGING_PUBLIC_ENTRY_CONFIG_JSON/,
    );
  });

  it("still requires the referral entry host in the embed allowlist", () => {
    const f = fixture();
    f.vars.STAGING_REFERRAL_EMBED_ALLOWED_HOSTS = "partner-embed.drts.invalid";
    expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      "entryHost allowlist",
    );
  });

  it("does not read LB/compute policy in staging preflight; verify reads only public Run IAM and IAP state", () => {
    const { plan, calls, policyRead } = stagingPlan();
    expect(calls.some((c: string[]) => c[0] === "public-policy")).toBe(false);
    const reads: string[][] = [];
    const records = checkPublicEntryPolicies(plan, (args: string[]) => {
      reads.push(args);
      return policyRead(args);
    });
    expect(records.map((r: any) => r.service)).toEqual(PUBLIC_IDS);
    expect(records.every((r: any) => r.mode === "run-app-public")).toBe(true);
    expect(reads.every((args) => args[0] === "run")).toBe(true);
    expect(
      reads.some((args) => ["compute", "projects", "iap"].includes(args[0]!)),
    ).toBe(false);
  });

  it.each([
    "no-public-member",
    "conditional",
    "iap-on",
    "wrong-service",
    "unavailable",
  ])("blocks staging public policy fault %s", (fault) => {
    const { plan, policyRead } = stagingPlan();
    expect(() =>
      checkPublicEntryPolicies(plan, (args: string[]) => {
        if (fault === "unavailable") throw new Error("denied");
        const value = JSON.parse(policyRead(args));
        if (args[2] === "get-iam-policy") {
          if (fault === "no-public-member")
            value.bindings[0].members = ["allAuthenticatedUsers"];
          if (fault === "conditional")
            value.bindings[0].condition = { expression: "true" };
        } else {
          if (fault === "iap-on")
            value.metadata.annotations["run.googleapis.com/iap-enabled"] =
              "true";
          if (fault === "wrong-service") value.metadata.name = "other";
        }
        return JSON.stringify(value);
      }),
    ).toThrow("F-PUBLIC-ENTRY");
  });
});

describe("staging smoke configuration", () => {
  it("without smoke fixtures: null probes, no smoke secret frozen or read", () => {
    const { plan, calls } = stagingPlan();
    expect(plan.smokeSecret).toBeNull();
    expect(plan.services.every((s: any) => s.probe === null)).toBe(true);
    expect(
      calls.filter((c: string[]) => c[0] === "read").map((c: string[]) => c[1]),
    ).not.toContain("drts-staging-release-smoke-headers");
  });

  it("with smoke fixtures: the production probe contract, frozen headers and per-console programmatic IAP clients", () => {
    const f = withSmoke(fixture());
    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud, "staging");
    expect(plan.smokeSecret).toBe("drts-staging-release-smoke-headers:7");
    expect(plan.services.every((s: any) => s.probe?.path)).toBe(true);
    expect(
      plan.services.find((s: any) => s.id === "ops-console-web")
        .transportAudience,
    ).toBe("ops-console-web-programmatic-client");
    const g = withSmoke(fixture());
    delete g.vars.STAGING_OPS_CONSOLE_IAP_CLIENT_ID;
    expect(() => buildPlan(g.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      "STAGING_OPS_CONSOLE_IAP_CLIENT_ID",
    );
    const h = withSmoke(fixture());
    h.smoke.api.expect = { "data.authMode": "bootstrap_headers" };
    h.vars.STAGING_RELEASE_SMOKE_CONFIG_JSON = JSON.stringify(h.smoke);
    expect(() => buildPlan(h.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
      "STAGING_RELEASE_SMOKE_CONFIG_JSON.api authenticated principal predicate",
    );
    for (const raw of ["null", "[]", "invalid"]) {
      const k = fixture();
      k.vars.STAGING_RELEASE_SMOKE_CONFIG_JSON = raw;
      expect(() => buildPlan(k.vars, SHA, TAG, DEPLOYER, "staging")).toThrow(
        "STAGING_RELEASE_SMOKE_CONFIG_JSON",
      );
    }
  });

  it("production still requires its smoke configuration", () => {
    const p = prod.fixture();
    delete p.vars.PROD_RELEASE_SMOKE_CONFIG_JSON;
    expect(() => buildPlan(p.vars, prod.SHA, prod.TAG, prod.DEPLOYER)).toThrow(
      "PROD_RELEASE_SMOKE_CONFIG_JSON",
    );
  });
});

describe("staging IAP accessors", () => {
  it("validates semicolon-separated emails without echoing them", () => {
    expect(iapAuthorizedMembers(IAP_EMAILS)).toEqual([
      "user:staff-one@drts.invalid",
      "user:staff-two@drts.invalid",
    ]);
    for (const raw of [
      undefined,
      "",
      " ; ",
      "not-an-email",
      "staff-one@drts.invalid;staff-one@DRTS.invalid",
      "group:staff@drts.invalid",
      "staff@drts.invalid,other@drts.invalid",
    ]) {
      let message = "";
      try {
        iapAuthorizedMembers(raw);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("STAGING_IAP_AUTHORIZED_EMAILS");
      if (raw)
        expect(message).not.toContain(raw.split(/[;,]/)[0]!.trim() || "@@");
    }
  });

  it("refuses the accessor list as a printed GitHub variable", () => {
    const f = fixture();
    f.vars.STAGING_IAP_AUTHORIZED_EMAILS = IAP_EMAILS;
    let message = "";
    try {
      buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("must be a GitHub environment secret");
    expect(message).not.toContain("staff-one");
  });
});

describe("staging deploy and IAM grants", () => {
  const ACCESSOR = "roles/iap.httpsResourceAccessor";
  const agent = `serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-iap.iam.gserviceaccount.com`;
  // Fake Cloud boundary: IAP policies per service, mutations recorded.
  function fakeCloud(policies: Record<string, any> = {}) {
    const commands: string[][] = [];
    const cloud = (args: string[]) => {
      commands.push(args);
      if (args[0] === "iap" && args[2] === "get-iam-policy") {
        const service = args
          .find((a) => a.startsWith("--service="))!
          .slice("--service=".length);
        return JSON.stringify(policies[service] ?? {});
      }
      return "";
    };
    return { cloud, commands };
  }
  const changes = (commands: string[][], verb: string, name: string) =>
    commands
      .filter(
        (a) =>
          a[0] === "iap" && a[2] === verb && a.includes(`--service=${name}`),
      )
      .map((a) => argValue(a, "--member"));

  it("deploys all eleven services, grants the IAP agent invoker and exactly the listed IAP accessors on the four IAP hosts, and skips the api IAP binding", () => {
    const { plan } = stagingPlan();
    const { cloud, commands } = fakeCloud();
    deploy(plan, imagesFor(plan), cloud, { iapMembers: IAP_EMAILS });
    expect(commands.filter((a) => a[1] === "deploy").map((a) => a[2])).toEqual(
      plan.services.map((s: any) => s.name),
    );
    const invoker = commands.filter(
      (a) => a[2] === "add-iam-policy-binding" && a[0] === "run",
    );
    expect(invoker.map((a) => [a[3], argValue(a, "--member")])).toEqual([
      ["drts-staging-api", `serviceAccount:${plan.runtime}`],
      ["drts-staging-platform-admin-web", agent],
      ["drts-staging-ops-console-web", agent],
      ["drts-staging-bank-console-web", agent],
      ["drts-staging-channel-partner-portal-web", agent],
    ]);
    expect(
      invoker.every((a) => argValue(a, "--role") === "roles/run.invoker"),
    ).toBe(true);
    for (const id of IAP_IDS) {
      const name = plan.services.find((s: any) => s.id === id).name;
      expect(changes(commands, "add-iam-policy-binding", name)).toEqual([
        "user:staff-one@drts.invalid",
        "user:staff-two@drts.invalid",
      ]);
      expect(changes(commands, "remove-iam-policy-binding", name)).toEqual([]);
    }
    const iapMutations = commands.filter(
      (a) => a[0] === "iap" && a[2] !== "get-iam-policy",
    );
    expect(iapMutations).toHaveLength(8);
    expect(
      iapMutations.every(
        (a) =>
          a.includes("--resource-type=cloud-run") &&
          a.includes("--condition=None") &&
          argValue(a, "--role") === ACCESSOR,
      ),
    ).toBe(true);
    expect(
      commands.some(
        (a) => a[0] === "iap" && a.includes("--service=drts-staging-api"),
      ),
    ).toBe(false);
    // Each IAP host's grants follow its own deploy.
    const opsDeploy = commands.findIndex(
      (a) => a[2] === "drts-staging-ops-console-web",
    );
    expect(commands[opsDeploy + 1]![3]).toBe("drts-staging-ops-console-web");
  });

  it("revokes accessors no longer listed and leaves agents, groups and other roles alone", () => {
    const { plan } = stagingPlan();
    const { cloud, commands } = fakeCloud({
      "drts-staging-ops-console-web": {
        bindings: [
          {
            role: ACCESSOR,
            members: [
              "user:STAFF-ONE@drts.invalid",
              "user:former-staff@drts.invalid",
              "group:ops-staff@drts.invalid",
              agent,
            ],
          },
          { role: "roles/iap.admin", members: ["user:owner@drts.invalid"] },
          {
            role: ACCESSOR,
            members: [
              "serviceAccount:probe@drts-staging-fixture.iam.gserviceaccount.com",
            ],
            condition: { expression: "true", title: "fixture" },
          },
        ],
      },
    });
    deploy(plan, imagesFor(plan), cloud, { iapMembers: IAP_EMAILS });
    const name = "drts-staging-ops-console-web";
    expect(changes(commands, "add-iam-policy-binding", name)).toEqual([
      "user:staff-two@drts.invalid",
    ]);
    expect(changes(commands, "remove-iam-policy-binding", name)).toEqual([
      "user:former-staff@drts.invalid",
    ]);
    const touched = commands
      .filter((a) => a[0] === "iap" && a[2] !== "get-iam-policy")
      .map((a) => [argValue(a, "--member"), argValue(a, "--role")]);
    for (const [member, role] of touched) {
      expect(member).toMatch(/^user:/);
      expect(role).toBe(ACCESSOR);
    }
  });

  it("fails closed on a conditional user accessor binding without revealing members", () => {
    const { plan } = stagingPlan();
    const { cloud, commands } = fakeCloud({
      "drts-staging-bank-console-web": {
        bindings: [
          {
            role: ACCESSOR,
            members: ["user:temporary@drts.invalid"],
            condition: {
              expression: "request.time < timestamp('2030-01-01T00:00:00Z')",
            },
          },
        ],
      },
    });
    let message = "";
    try {
      deploy(plan, imagesFor(plan), cloud, { iapMembers: IAP_EMAILS });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(
      "bank-console-web conditional IAP accessor binding",
    );
    expect(message).not.toContain("temporary");
    expect(
      commands.some(
        (a) =>
          a[0] === "iap" &&
          a[2] !== "get-iam-policy" &&
          a.includes("--service=drts-staging-bank-console-web"),
      ),
    ).toBe(false);
  });

  it("refuses to mutate anything without valid accessors", () => {
    const { plan } = stagingPlan();
    const { cloud, commands } = fakeCloud();
    for (const options of [{}, { iapMembers: "nobody" }])
      expect(() => deploy(plan, imagesFor(plan), cloud, options)).toThrow(
        "STAGING_IAP_AUTHORIZED_EMAILS",
      );
    expect(commands).toEqual([]);
  });
});

describe("staging verify", () => {
  function cloudFor(plan: any, overrides: Record<string, any> = {}) {
    const images = imagesFor(plan);
    const reads: string[][] = [];
    let current = plan.services[0];
    const cloud = (args: string[]) => {
      reads.push(args);
      if (args[2] === "get-iam-policy")
        return JSON.stringify({
          bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }],
        });
      const service =
        plan.services.find((s: any) => s.name === args[3]) || current;
      if (args[1] === "services") {
        current = service;
        return JSON.stringify({
          metadata: {
            name: service.name,
            annotations: {
              "run.googleapis.com/ingress": "all",
              ...(service.access === "iap"
                ? { "run.googleapis.com/iap-enabled": "true" }
                : {}),
              ...(overrides.annotations?.[service.id] ?? {}),
            },
          },
          status: {
            conditions: [{ type: "Ready", status: "True" }],
            latestCreatedRevisionName: `${service.name}-candidate`,
            latestReadyRevisionName: `${service.name}-candidate`,
            traffic: [
              { revisionName: `${service.name}-candidate`, percent: 100 },
            ],
            url: `https://${service.name}-${PROJECT_NUMBER}.us-central1.run.app`,
          },
        });
      }
      return JSON.stringify({
        metadata: { name: `${current.name}-candidate` },
        spec: {
          serviceAccountName: plan.runtime,
          containers: [
            {
              image: images[current.id],
              env: [{ name: "DRTS_CANDIDATE_SHA", value: SHA }],
            },
          ],
        },
        status: {
          conditions: [{ type: "Ready", status: "True" }],
          imageDigest: images[current.id],
        },
      });
    };
    return { cloud, reads, images };
  }
  function requestFor(plan: any, overrides: Record<string, any> = {}) {
    const requests: any[] = [];
    const request = async (url: string, options: any) => {
      requests.push({ url, options });
      const { origin, pathname } = new URL(url);
      const service = plan.services.find((s: any) => s.origin === origin);
      const sha = { "x-drts-candidate-sha": SHA };
      if (overrides[service.id]) return overrides[service.id](pathname);
      if (service.access === "private")
        return new Response("Forbidden", { status: 403 });
      if (service.access === "iap")
        return new Response("", {
          status: 302,
          headers: { location: "https://accounts.google.com/o/oauth2/v2/auth" },
        });
      if (service.id === "agency-portal-web") {
        if (pathname === "/login")
          return new Response('<a href="/api/auth/agency/login">登入</a>', {
            headers: sha,
          });
        if (pathname === "/invite")
          return new Response("<h1>接受機關帳號邀請</h1>", { headers: sha });
        if (pathname === "/api/auth/session")
          return Response.json(
            { active: false, error: "AUTHENTICATION_REQUIRED" },
            { status: 401 },
          );
      }
      // A redirect from the app may come without the header.
      if (service.id === "tenant-console-web")
        return new Response("", {
          status: 307,
          headers: { location: "/login" },
        });
      return new Response("<html></html>", { headers: sha });
    };
    return { request, requests };
  }

  it("checks exact revisions, IAP state and anonymous boundaries for every service without any credential", async () => {
    const { plan } = stagingPlan();
    const { cloud, reads, images } = cloudFor(plan);
    const { request, requests } = requestFor(plan);
    const evidence = await verify(plan, images, {
      cloud,
      request,
      sleep: async () => {},
    });
    expect(evidence.tier).toBe("staging");
    expect(evidence.sourceSha).toBe(SHA);
    expect(evidence.services.map((s: any) => s.service)).toEqual(ids);
    expect(evidence.publicEntryPolicies).toHaveLength(6);
    const kinds = Object.fromEntries(
      evidence.services.map((s: any) => [s.service, s.anonymous.kind]),
    );
    expect(kinds.api).toBe("anonymous-invoker-denied");
    for (const id of IAP_IDS) expect(kinds[id]).toBe("anonymous-iap-denied");
    for (const id of PUBLIC_IDS)
      expect(kinds[id]).toBe("anonymous-public-entry");
    expect(
      evidence.services.find((s: any) => s.service === "agency-portal-web")
        .agencyEntry,
    ).toHaveLength(4);
    // No secret read, no identity token, no real credential: the only cookie
    // is the Agency contract's deliberately invalid session fixture.
    expect(reads.some((args) => ["secrets", "auth"].includes(args[0]!))).toBe(
      false,
    );
    expect(
      requests.every(
        ({ options }) =>
          options.redirect === "manual" &&
          !options.headers.Authorization &&
          [undefined, "drts_agency_session=invalid"].includes(
            options.headers.Cookie,
          ) &&
          !options.headers.cookie,
      ),
    ).toBe(true);
  });

  it.each([
    ["api", (status: number) => new Response("ok", { status })],
    [
      "platform-admin-web",
      (status: number) => new Response("console", { status }),
    ],
  ])("rejects an anonymous 200 from %s", async (id, response) => {
    const { plan } = stagingPlan();
    const { cloud, images } = cloudFor(plan);
    const { request } = requestFor(plan, { [id]: () => response(200) });
    await expect(
      verify(plan, images, { cloud, request, sleep: async () => {} }),
    ).rejects.toThrow(id);
  });

  it.each([
    [
      "wrong SHA header",
      () => new Response("", { headers: { "x-drts-candidate-sha": "old" } }),
    ],
    ["200 without SHA header", () => new Response("<html></html>")],
    ["server error", () => new Response("", { status: 502 })],
  ])("rejects a public entry with %s", async (_label, response) => {
    const { plan } = stagingPlan();
    const { cloud, images } = cloudFor(plan);
    const { request } = requestFor(plan, { "passenger-app-web": response });
    await expect(
      verify(plan, images, { cloud, request, sleep: async () => {} }),
    ).rejects.toThrow("passenger-app-web anonymous public entry");
  });

  it.each([
    ["ops-console-web", { "run.googleapis.com/iap-enabled": "false" }],
    ["tenant-console-web", { "run.googleapis.com/iap-enabled": "true" }],
  ])(
    "rejects a revision whose IAP state contradicts the plan (%s)",
    async (id, annotations) => {
      const { plan } = stagingPlan();
      const { cloud, images } = cloudFor(plan, {
        annotations: { [id]: annotations },
      });
      const { request } = requestFor(plan);
      await expect(
        verify(plan, images, { cloud, request, sleep: async () => {} }),
      ).rejects.toThrow(/staging IAP state|must not use IAP/);
    },
  );

  it("with smoke fixtures runs the production smoke flow: tokens only for the private api and IAP consoles", async () => {
    const f = withSmoke(fixture());
    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud, "staging");
    const base = cloudFor(plan);
    const tokens: string[][] = [];
    const cloud = (args: string[]) => {
      if (args[0] === "secrets") return JSON.stringify(f.headers);
      if (args[0] === "auth") {
        tokens.push(args);
        return "opaque-staging-token";
      }
      return base.cloud(args);
    };
    const probes: any[] = [];
    const request = async (url: string, options: any) => {
      const { origin, pathname } = new URL(url);
      const service = plan.services.find((s: any) => s.origin === origin);
      const smoke = options.headers.cookie === f.headers[service.id]?.cookie;
      if (!smoke && service.id === "passenger-app-web") {
        if (pathname === "/login")
          return new Response("<html>登入智行叫車</html>");
        if (pathname.endsWith("/auth/providers"))
          return Response.json({ data: { providers: [] } });
        return Response.json(
          {
            error: {
              code: "unauthorized",
              message: "An active passenger session is required.",
            },
          },
          { status: 401 },
        );
      }
      if (!smoke && service.id === "referral-embed-web") {
        if (pathname.startsWith("/embed/"))
          return new Response(
            `<html>/embed/${service.publicEntry.entrySlug} fallback_to_web</html>`,
          );
        return Response.json(
          {
            ok: false,
            error: {
              message: "UNAUTHORIZED: Active referral session required",
            },
          },
          { status: 400 },
        );
      }
      if (!smoke && service.id === "agency-portal-web") {
        const sha = { "x-drts-candidate-sha": SHA };
        if (pathname === "/login")
          return new Response('<a href="/api/auth/agency/login">登入</a>', {
            headers: sha,
          });
        if (pathname === "/invite")
          return new Response("<h1>接受機關帳號邀請</h1>", { headers: sha });
        return Response.json(
          { active: false, error: "AUTHENTICATION_REQUIRED" },
          { status: 401 },
        );
      }
      probes.push({ id: service.id, options });
      if (service.id === "bank-console-web")
        return new Response(
          "Period,StatementNo,TripID,OrderNo,\n2026-10,fixture-001,trip,order",
        );
      return Response.json(
        service.id === "agency-portal-web"
          ? {
              data: {
                active: true,
                identity: {
                  realm: "agency",
                  actor_type: "agency_user",
                  agency_id: "agency-fixture",
                },
              },
            }
          : service.probe.path.endsWith("identity/context")
            ? {
                data: {
                  principalId: "principal-fixture",
                  authMode: "jwt_bearer",
                },
              }
            : { data: { fixture: true } },
      );
    };
    const evidence = await verify(plan, base.images, {
      cloud,
      request,
      sleep: async () => {},
    });
    expect(evidence.services.map((s: any) => s.smoke.result)).toEqual(
      ids.map(() => "pass"),
    );
    const audiences = tokens.map((args) =>
      args.find((a) => a.startsWith("--audiences=")),
    );
    expect(audiences).toEqual([
      "--audiences=staging-api-audience",
      "--audiences=platform-admin-web-programmatic-client",
      "--audiences=ops-console-web-programmatic-client",
      "--audiences=bank-console-web-programmatic-client",
      "--audiences=channel-partner-portal-web-programmatic-client",
    ]);
    const tokened = probes
      .filter((p) => p.options.headers.Authorization)
      .map((p) => p.id);
    expect(tokened).toEqual(["api", ...IAP_IDS]);
    expect(JSON.stringify(evidence)).not.toContain("opaque-staging-token");
  });

  it("production verify still refuses a plan without smoke configuration", async () => {
    const p = prod.fixture();
    const plan = preflight(p.vars, prod.SHA, prod.TAG, prod.DEPLOYER, p.cloud);
    plan.smokeSecret = null;
    await expect(
      verify(plan, imagesFor(plan), {
        cloud: () => "{}",
        request: async () => new Response(""),
        sleep: async () => {},
      }),
    ).rejects.toThrow("release smoke configuration");
  });
});

describe("production stays on its existing front door", () => {
  it("reproduces the expected production outputs for all three configurations", () => {
    // prod-outputs.golden.json came from the same collector run against the
    // origin/dev 99cbd71fd rail sources: frozen plans, cloud reads, every
    // deploy/IAM/migrate command and 84 rejection messages, for the base,
    // driver-onboarding and Google-maps/password-login fixtures. The driver
    // variant now expects the two Mitake secret mounts and their cloud reads.
    const golden = JSON.parse(
      readFileSync(path.join(__dirname, "prod-outputs.golden.json"), "utf8"),
    );
    const actual = productionOutputs(railDir);
    expect(actual.rejections).toHaveLength(84);
    expect(actual).toEqual(golden);
  }, 60000);

  it("keeps production deploy arguments, environment and IAM calls unchanged", () => {
    const p = prod.fixture();
    const plan = preflight(p.vars, prod.SHA, prod.TAG, prod.DEPLOYER, p.cloud);
    expect(plan.tier).toBe("production");
    expect(plan).not.toHaveProperty("projectNumber");
    expect(plan.smokeSecret).toBe("drts-prod-release-smoke-headers:7");
    expect(plan.publicEntryPolicies).toHaveLength(2);
    const images = imagesFor(plan);
    for (const service of plan.services) {
      expect(service).not.toHaveProperty("access");
      const args = deployArgs(plan, service, images[service.id]);
      const env = envOf(args);
      expect(env.DRTS_ENV).toBe("production");
      expect(env).not.toHaveProperty("CONTROL_PLANE_IAP_ENABLED");
      if (service.id === "api") expect(env.APP_ENV).toBe("production");
      else expect(env).not.toHaveProperty("APP_ENV");
      expect(args).not.toContain("--iap");
      expect(args).not.toContain("--no-iap");
      expect(args).not.toContain("--set-custom-audiences");
      expect(argValue(args, "--ingress")).toBe(
        service.id === "agency-portal-web"
          ? "all"
          : "internal-and-cloud-load-balancing",
      );
      expect(argValue(args, "--min-instances")).toBe("1");
      expect(argValue(args, "--max-instances")).toBe(
        service.id === "api" ? "6" : "3",
      );
    }
    const commands: string[][] = [];
    deploy(plan, images, (args: string[]) => {
      commands.push(args);
      return "";
    });
    expect(commands.filter((a) => a[1] !== "deploy")).toEqual([
      expect.arrayContaining([
        "run",
        "add-iam-policy-binding",
        "roles/run.invoker",
      ]),
      expect.arrayContaining([
        "iap",
        "--resource-type=cloud-run",
        "roles/iap.httpsResourceAccessor",
      ]),
    ]);
    expect(commands).toHaveLength(13);
  });

  it("builds the same production plan whether the tier is omitted or explicit", () => {
    const p = prod.fixture();
    expect(
      buildPlan(p.vars, prod.SHA, prod.TAG, prod.DEPLOYER, "production"),
    ).toEqual(buildPlan(p.vars, prod.SHA, prod.TAG, prod.DEPLOYER));
  });
});

describe("deploy-staging.yml clones the production job graph", () => {
  const read = (file: string) =>
    JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          "import json,sys,yaml;print(json.dumps(yaml.safe_load(sys.stdin.read())))",
        ],
        { input: readFileSync(file, "utf8"), encoding: "utf8" },
      ),
    );
  const staging = read(".github/workflows/deploy-staging.yml");
  const production = read(".github/workflows/deploy-prod.yml");
  const text = readFileSync(".github/workflows/deploy-staging.yml", "utf8");

  it("has the same jobs, dependencies and pinned checkouts, all in the staging environment", () => {
    expect(staging.name).toBe("Deploy — Staging");
    expect(Object.keys(staging.jobs)).toEqual(Object.keys(production.jobs));
    for (const [id, job] of Object.entries(staging.jobs) as [string, any][]) {
      expect(job.environment).toBe("staging");
      expect(job.needs).toEqual(production.jobs[id].needs);
      expect(job.if).toEqual(production.jobs[id].if);
      expect(job.steps.map((s: any) => s.uses ?? "run")).toEqual(
        production.jobs[id].steps.map((s: any) => s.uses ?? "run"),
      );
      for (const step of job.steps.filter((s: any) =>
        s.uses?.startsWith("actions/checkout"),
      ))
        expect(step.with.ref).toBe(
          production.jobs[id].steps.find((s: any) =>
            s.uses?.startsWith("actions/checkout"),
          ).with.ref,
        );
    }
    expect(staging.concurrency).toEqual({
      group: "deploy-staging",
      "cancel-in-progress": false,
    });
    // PyYAML reads the bare `on:` key as boolean true.
    const trigger = staging.on ?? staging["true"];
    expect(Object.keys(trigger)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(trigger.workflow_dispatch.inputs)).toEqual([
      "tag",
      "skip_migration",
    ]);
    expect(trigger.workflow_dispatch.inputs.tag.required).toBe(true);
  });

  it("reads only STAGING_ inputs, selects the staging rail tier and keeps IAP accessors in a secret", () => {
    expect(staging.env.RAIL_TIER).toBe("staging");
    expect(staging.env.SECRET_PREFIX).toBe(
      "${{ vars.STAGING_SECRET_PREFIX || 'drts-staging' }}",
    );
    expect(staging.env.IAP_CLIENT_ID_ENV).toBe(
      "${{ vars.STAGING_IAP_CLIENT_ID }}",
    );
    expect(text).not.toMatch(/PROD_|secrets\.PROD|vars\.PROD/);
    expect(text).not.toMatch(/vars\.STAGING_IAP_AUTHORIZED_EMAILS/);
    expect(staging.jobs.deploy.env.STAGING_IAP_AUTHORIZED_EMAILS).toBe(
      "${{ secrets.STAGING_IAP_AUTHORIZED_EMAILS }}",
    );
    expect(staging.jobs["validate-config"].env.STAGING_VARIABLES_JSON).toBe(
      "${{ toJSON(vars) }}",
    );
    for (const name of [
      "staging-plan-${{ env.SOURCE_SHA }}",
      "staging-image-${{ matrix.id }}-${{ env.SOURCE_SHA }}",
      "staging-release-evidence-${{ env.SOURCE_SHA }}",
      "scope=staging-${{ matrix.id }}",
    ])
      expect(text).toContain(name);
    expect(text).not.toMatch(
      /production-(plan|image|evidence|release-evidence)/,
    );
  });

  it("fails the password-login gate on partial secrets and on rollout before secrets", () => {
    const block = text.slice(
      text.indexOf("      - name: Resolve API secret mounts\n"),
      text.indexOf(
        "      - name: Validate public-entry policies and strict startup; freeze secret versions\n",
      ),
    );
    const script = block
      .split("        run: |\n")[1]!
      .split("\n")
      .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
      .join("\n");
    const run = (pepper: boolean, totp: boolean, rollout?: string) => {
      const dir = mkdtempSync(path.join(tmpdir(), "staging-password-gate-"));
      try {
        const result = spawnSync(
          "bash",
          [
            "-c",
            `set -euo pipefail
gcloud() {
  case "$*" in
    *workload-identity-google-service-principals*) return 0 ;;
    *password-pepper*) [[ "${pepper}" == true ]] ;;
    *totp-encryption-key*) [[ "${totp}" == true ]] ;;
    *) return 99 ;;
  esac
}
SECRET_PREFIX=drts-staging
PROJECT_ID=fixture-project
${script}`,
          ],
          {
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              GITHUB_OUTPUT: path.join(dir, "output"),
              GITHUB_ENV: path.join(dir, "env"),
              ...(rollout === undefined
                ? {}
                : { STAGING_PASSWORD_LOGIN_ENABLED: rollout }),
            },
          },
        );
        return {
          result,
          output:
            result.status === 0
              ? readFileSync(path.join(dir, "output"), "utf8")
              : "",
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    expect(run(true, false).result.status).toBe(1);
    expect(run(false, true).result.stdout).toContain(
      "Password login configuration is partial",
    );
    const rollout = run(false, false, "true");
    expect(rollout.result.status).toBe(1);
    expect(rollout.result.stdout).toContain(
      "STAGING_PASSWORD_LOGIN_ENABLED=true requires drts-staging-password-pepper",
    );
    expect(run(true, true, "true").output).toContain(
      "password_login_secrets_present=true",
    );
    expect(run(false, false).output).toContain(
      "password_login_secrets_present=false",
    );
  });

  it("merges the password-login fact under the STAGING_ prefix the rail reads", () => {
    expect(text).toContain(
      "vars.STAGING_PASSWORD_LOGIN_SECRETS_PRESENT = process.env.PASSWORD_LOGIN_SECRETS_PRESENT;",
    );
    const f = fixture();
    f.vars.STAGING_PASSWORD_LOGIN_SECRETS_PRESENT = "true";
    f.vars.STAGING_PASSWORD_PEPPER_CURRENT_VERSION = "v1";
    f.vars.STAGING_PASSWORD_LOGIN_ENABLED = "true";
    const api = buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging").services[0];
    expect(api.secrets.PASSWORD_PEPPER_SECRETS_JSON).toBe(
      "drts-staging-password-pepper",
    );
    expect(api.env.PASSWORD_LOGIN_ENABLED).toBe("true");
  });
});

function withStagingTwilio(f: any) {
  Object.assign(f.vars, {
    STAGING_TWILIO_ACCOUNT_SID_SECRET: "fixture-staging-twilio-account-sid",
    STAGING_TWILIO_API_KEY_SID_SECRET: "fixture-staging-twilio-api-key-sid",
    STAGING_TWILIO_API_KEY_SECRET_SECRET:
      "fixture-staging-twilio-api-key-secret",
    STAGING_TWILIO_FROM_NUMBER_SECRET: "fixture-staging-twilio-from-number",
  });
  Object.assign(f.values, {
    "fixture-staging-twilio-account-sid": `AC${"a".repeat(32)}`,
    "fixture-staging-twilio-api-key-sid": `SK${"b".repeat(32)}`,
    "fixture-staging-twilio-api-key-secret": prod.STRONG,
    "fixture-staging-twilio-from-number": "+15005550006",
  });
  return f;
}

function stagingMitakePhoneFixture() {
  const f = fixture();
  const config = JSON.parse(f.vars.STAGING_PUBLIC_ENTRY_CONFIG_JSON);
  config["passenger-app-web"].expectedProviders = ["phone"];
  f.vars.STAGING_PUBLIC_ENTRY_CONFIG_JSON = JSON.stringify(config);
  Object.assign(f.vars, {
    STAGING_PASSENGER_OTP_PEPPER_SECRET: "fixture-staging-otp-pepper",
    STAGING_MITAKE_USERNAME_SECRET: "fixture-staging-mitake-username",
    STAGING_MITAKE_PASSWORD_SECRET: "fixture-staging-mitake-password",
    STAGING_MITAKE_API_URL_SECRET: "fixture-staging-mitake-api-url",
    STAGING_MITAKE_HTTP_TIMEOUT_MS: "7500",
  });
  Object.assign(f.values, {
    "fixture-staging-otp-pepper": prod.STRONG,
    "fixture-staging-mitake-username": "offline-staging-mitake-user",
    "fixture-staging-mitake-password": "offline-staging-mitake-password",
    "fixture-staging-mitake-api-url":
      "https://sms.staging.drts.invalid/api/mtk/SmSend",
  });
  return f;
}

function resolvedStagingApiEnv(api: any, values: Record<string, string>) {
  return {
    ...api.env,
    ...Object.fromEntries(
      Object.entries(api.secrets).map(([key, ref]) => [
        key,
        values[String(ref).replace(/:7$/, "")],
      ]),
    ),
  };
}

describe("staging Mitake SMS release configuration", () => {
  it("projects full Mitake secrets and timeout only to staging api, freezes versions, validates deployArgs, and isolates PROD_ vars", () => {
    const f = stagingMitakePhoneFixture();
    f.vars.PROD_MITAKE_USERNAME_SECRET = "ignored-prod-mitake-username";
    f.vars.PROD_MITAKE_HTTP_TIMEOUT_MS = "1999";

    const built = buildPlan(f.vars, SHA, TAG, DEPLOYER, "staging");
    const builtApi = built.services[0];
    expect(builtApi.secrets).toMatchObject({
      MITAKE_USERNAME: "fixture-staging-mitake-username",
      MITAKE_PASSWORD: "fixture-staging-mitake-password",
      MITAKE_API_URL: "fixture-staging-mitake-api-url",
      PASSENGER_OTP_PEPPER: "fixture-staging-otp-pepper",
    });
    expect(builtApi.env.MITAKE_HTTP_TIMEOUT_MS).toBe("7500");
    for (const svc of built.services.slice(1)) {
      expect(
        Object.keys({ ...svc.env, ...svc.secrets }).some((k) =>
          k.startsWith("MITAKE_"),
        ),
      ).toBe(false);
    }

    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud, "staging");
    const api = plan.services[0];
    expect(api.secrets).toMatchObject({
      MITAKE_USERNAME: "fixture-staging-mitake-username:7",
      MITAKE_PASSWORD: "fixture-staging-mitake-password:7",
      MITAKE_API_URL: "fixture-staging-mitake-api-url:7",
      PASSENGER_OTP_PEPPER: "fixture-staging-otp-pepper:7",
    });
    const serialized = JSON.stringify(plan);
    for (const key of [
      "fixture-staging-otp-pepper",
      "fixture-staging-mitake-username",
      "fixture-staging-mitake-password",
      "fixture-staging-mitake-api-url",
    ]) {
      expect(serialized).not.toContain(f.values[key]);
    }
    expect(serialized).not.toContain("ignored-prod-mitake-username");

    const env = resolvedStagingApiEnv(api, f.values);
    expect(mitakeSmsConfigFromEnv(env)).toMatchObject({
      apiUrl: "https://sms.staging.drts.invalid/api/mtk/SmSend",
      timeoutMs: 7500,
    });
    const adapter = createSmsPortFromEnv(env);
    expect(adapter).toBeInstanceOf(MitakeSmsAdapter);
    expect(adapter.availability()).toBe("available");

    const images = imagesFor(plan);
    const args = deployArgs(plan, api, images.api);
    const mounts = argValue(args, "--set-secrets")!;
    const envVars = envOf(args);
    for (const [k, ref] of [
      ["MITAKE_USERNAME", "fixture-staging-mitake-username:7"],
      ["MITAKE_PASSWORD", "fixture-staging-mitake-password:7"],
      ["MITAKE_API_URL", "fixture-staging-mitake-api-url:7"],
      ["PASSENGER_OTP_PEPPER", "fixture-staging-otp-pepper:7"],
    ]) {
      expect(mounts).toContain(`${k}=${ref}`);
    }
    expect(mounts).not.toContain(":latest");
    expect(envVars.MITAKE_HTTP_TIMEOUT_MS).toBe("7500");

    for (const svc of plan.services.slice(1)) {
      expect(deployArgs(plan, svc, images[svc.id]).join(" ")).not.toContain(
        "MITAKE_",
      );
    }
  });

  it("uses adapter defaults when optional STAGING_MITAKE_API_URL_SECRET and STAGING_MITAKE_HTTP_TIMEOUT_MS are omitted", () => {
    const f = stagingMitakePhoneFixture();
    delete f.vars.STAGING_MITAKE_API_URL_SECRET;
    delete f.vars.STAGING_MITAKE_HTTP_TIMEOUT_MS;
    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud, "staging");
    const api = plan.services[0];
    expect(api.secrets).not.toHaveProperty("MITAKE_API_URL");
    expect(api.env).not.toHaveProperty("MITAKE_HTTP_TIMEOUT_MS");

    const env = resolvedStagingApiEnv(api, f.values);
    expect(mitakeSmsConfigFromEnv(env)).toMatchObject({
      apiUrl: DEFAULT_MITAKE_API_URL,
      timeoutMs: 10_000,
    });
    const adapter = createSmsPortFromEnv(env);
    expect(adapter).toBeInstanceOf(MitakeSmsAdapter);
    expect(adapter.availability()).toBe("available");

    const args = deployArgs(plan, api, imagesFor(plan).api).join(" ");
    expect(args).not.toContain("MITAKE_API_URL=");
    expect(args).not.toContain("MITAKE_HTTP_TIMEOUT_MS=");
  });

  it.each([
    [
      "missing password secret",
      (f: any) => delete f.vars.STAGING_MITAKE_PASSWORD_SECRET,
    ],
    [
      "missing username secret",
      (f: any) => delete f.vars.STAGING_MITAKE_USERNAME_SECRET,
    ],
    [
      "orphan api url secret",
      (f: any) => {
        delete f.vars.STAGING_MITAKE_USERNAME_SECRET;
        delete f.vars.STAGING_MITAKE_PASSWORD_SECRET;
        delete f.vars.STAGING_MITAKE_HTTP_TIMEOUT_MS;
      },
    ],
    [
      "orphan http timeout env",
      (f: any) => {
        delete f.vars.STAGING_MITAKE_USERNAME_SECRET;
        delete f.vars.STAGING_MITAKE_PASSWORD_SECRET;
        delete f.vars.STAGING_MITAKE_API_URL_SECRET;
      },
    ],
  ])(
    "rejects %s in staging before cloud reads without falling back to Twilio",
    (_label, mutate) => {
      const f = withStagingTwilio(stagingMitakePhoneFixture());
      mutate(f);
      expect(() =>
        preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud, "staging"),
      ).toThrow(
        "STAGING_MITAKE_USERNAME_SECRET/STAGING_MITAKE_PASSWORD_SECRET",
      );
      expect(f.calls).toEqual([]);
    },
  );

  it.each([
    [
      "insecure STAGING MITAKE_API_URL",
      (f: any) => {
        f.values["fixture-staging-mitake-api-url"] =
          "http://insecure.staging.drts.invalid/SmSend";
      },
    ],
    [
      "out-of-range STAGING_MITAKE_HTTP_TIMEOUT_MS",
      (f: any) => {
        f.vars.STAGING_MITAKE_HTTP_TIMEOUT_MS = "100";
      },
    ],
  ])(
    "fails closed on %s in staging without falling back to valid Twilio",
    (_label, mutate) => {
      const f = withStagingTwilio(stagingMitakePhoneFixture());
      mutate(f);
      expect(() =>
        preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud, "staging"),
      ).toThrow("SMS_PORT adapter unavailable");
    },
  );

  it("requires STAGING_PASSENGER_OTP_PEPPER_SECRET when phone provider is enabled", () => {
    const f = stagingMitakePhoneFixture();
    delete f.vars.STAGING_PASSENGER_OTP_PEPPER_SECRET;
    expect(() =>
      preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud, "staging"),
    ).toThrow("STAGING_PASSENGER_OTP_PEPPER_SECRET");
    expect(f.calls).toEqual([]);
  });

  it("preserves standalone Twilio and default non-phone staging compatibility", () => {
    const twilio = withStagingTwilio(fixture());
    const config = JSON.parse(twilio.vars.STAGING_PUBLIC_ENTRY_CONFIG_JSON);
    config["passenger-app-web"].expectedProviders = ["phone"];
    twilio.vars.STAGING_PUBLIC_ENTRY_CONFIG_JSON = JSON.stringify(config);
    twilio.vars.STAGING_PASSENGER_OTP_PEPPER_SECRET =
      "fixture-staging-otp-pepper";
    twilio.values["fixture-staging-otp-pepper"] = prod.STRONG;
    const twilioPlan = preflight(
      twilio.vars,
      SHA,
      TAG,
      DEPLOYER,
      twilio.cloud,
      "staging",
    );
    const twilioApi = twilioPlan.services[0];
    const adapter = createSmsPortFromEnv(
      resolvedStagingApiEnv(twilioApi, twilio.values),
    );
    expect(adapter).toBeInstanceOf(TwilioSmsAdapter);
    expect(adapter.availability()).toBe("available");
    expect(
      Object.keys({ ...twilioApi.env, ...twilioApi.secrets }).some((k) =>
        k.startsWith("MITAKE_"),
      ),
    ).toBe(false);
    expect(
      deployArgs(twilioPlan, twilioApi, imagesFor(twilioPlan).api).join(" "),
    ).not.toContain("MITAKE_");

    const base = fixture();
    const basePlan = preflight(
      base.vars,
      SHA,
      TAG,
      DEPLOYER,
      base.cloud,
      "staging",
    );
    const baseApi = basePlan.services[0];
    expect(
      Object.keys({ ...baseApi.env, ...baseApi.secrets }).some((k) =>
        k.startsWith("MITAKE_"),
      ),
    ).toBe(false);
    expect(
      base.calls
        .filter((call: string[]) => call[0] === "read")
        .flat()
        .join(" "),
    ).not.toMatch(/mitake/i);
  });
});
