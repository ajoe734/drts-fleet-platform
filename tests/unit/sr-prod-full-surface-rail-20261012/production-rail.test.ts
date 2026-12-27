import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DriverActivationLinksController } from "../../../apps/api/src/modules/auth/driver-activation-links.controller";
import {
  DEFAULT_MITAKE_API_URL,
  MitakeSmsAdapter,
  TwilioSmsAdapter,
  createSmsPortFromEnv,
  mitakeSmsConfigFromEnv,
} from "../../../apps/api/src/modules/passenger-app/otp/sms.port";

const require = createRequire(import.meta.url);
const {
  deployArgs,
  AUTH_FIELDS,
  buildPlan,
} = require("../../../operations/verification/production-release-rail/rail.cjs");
const {
  verifyPublicEntry,
} = require("../../../operations/verification/production-release-rail/public-entry.cjs");
const {
  preflight,
  validators,
  validateArtifactRuntime,
  validateRuntime,
  validateSmokeHeaders,
} = require("../../../operations/verification/production-release-rail/preflight.cjs");
const {
  imageManifest,
  deploy,
  migrate,
  assertRevision,
  assertProbe,
  verifyAgencyEntry,
  verify,
} = require("../../../operations/verification/production-release-rail/run.cjs");
const { fixture, SHA, TAG, DEPLOYER, STRONG } = require("./fixture.cjs");
// Hosted CI uses shallow checkouts. Preserve the exact original git blobs,
// including provenance and content hashes, rather than requiring old objects.
const history = JSON.parse(
  readFileSync(new URL("./historical-sources.json", import.meta.url), "utf8"),
);
function historicalSource(commit: string, file: string): string {
  const snapshot = history.snapshots.find(
    (item: any) => item.commit === commit && item.path === file,
  );
  if (
    !snapshot ||
    createHash("sha256").update(snapshot.source).digest("hex") !==
      snapshot.sha256
  )
    throw new Error(`Missing or corrupt historical source: ${commit}:${file}`);
  return snapshot.source;
}
const ids = [
  "api",
  "platform-admin-web",
  "ops-console-web",
  "fleet-partner-portal-web",
  "tenant-console-web",
  "bank-console-web",
  "referral-embed-web",
  "enterprise-dispatch-web",
  "channel-partner-portal-web",
  "passenger-app-web",
  "agency-portal-web",
];
const imagesFor = (plan: any) =>
  Object.fromEntries(
    plan.builds.map((b: any) => [
      b.id,
      `${plan.registry}/${b.id}@sha256:${"a".repeat(64)}`,
    ]),
  );
function candidate() {
  const f = fixture();
  return { ...f, plan: preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud) };
}
function driverOnboardingFixture() {
  const f = fixture();
  Object.assign(f.vars, {
    PROD_DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED: "true",
    PROD_DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS: Array(32)
      .fill("AB")
      .join(":"),
    PROD_DRIVER_ONBOARDING_IOS_APP_ID:
      "A1B2C3D4E5.com.cctechsupport.drts.driver",
    PROD_REMOTE_SMTP_HOST: "smtp.drts.invalid",
    PROD_REMOTE_SMTP_PORT: "587",
    PROD_REMOTE_SMTP_FROM_EMAIL: "drivers@drts.invalid",
    PROD_NOTIFICATION_FROM_EMAIL: "drivers@drts.invalid",
    PROD_REMOTE_SMTP_USERNAME_SECRET: "drts-prod-smtp-user",
    PROD_REMOTE_SMTP_PASSWORD_SECRET: "drts-prod-smtp-password",
  });
  Object.assign(f.values, {
    "drts-prod-twilio-account-sid": `AC${"a".repeat(32)}`,
    "drts-prod-twilio-api-key-sid": `SK${"b".repeat(32)}`,
    "drts-prod-twilio-from-number": "+15005550006",
  });
  return f;
}
describe("driver onboarding normal production release configuration", () => {
  it("projects explicit opt-in through the actual buildPlan, preflight and deployArgs", () => {
    const f = driverOnboardingFixture();
    const built = buildPlan(f.vars, SHA, TAG, DEPLOYER);
    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
    const api = plan.services[0];
    expect(api.env).toMatchObject({
      DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED: "true",
      DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS:
        f.vars.PROD_DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS,
      DRIVER_ONBOARDING_IOS_APP_ID: f.vars.PROD_DRIVER_ONBOARDING_IOS_APP_ID,
    });
    for (const [key, suffix] of [
      ["DRIVER_ONBOARDING_CODE_PEPPER", "driver-onboarding-code-pepper"],
      ["DRIVER_ONBOARDING_DELIVERY_KEY", "driver-onboarding-delivery-key"],
      ["TWILIO_ACCOUNT_SID", "twilio-account-sid"],
      ["TWILIO_API_KEY_SID", "twilio-api-key-sid"],
      ["TWILIO_API_KEY_SECRET", "twilio-api-key-secret"],
      ["TWILIO_FROM_NUMBER", "twilio-from-number"],
    ] as const) {
      expect(built.services[0].secrets[key]).toBe(`drts-prod-${suffix}`);
      expect(api.secrets[key]).toBe(`drts-prod-${suffix}:7`);
    }
    const args = deployArgs(plan, api, imagesFor(plan).api);
    const envArg = args[args.indexOf("--set-env-vars") + 1];
    expect(envArg).toContain("DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED=true");
    expect(envArg).toContain(
      `DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS=${f.vars.PROD_DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS}`,
    );
    expect(envArg).toContain(
      `DRIVER_ONBOARDING_IOS_APP_ID=${f.vars.PROD_DRIVER_ONBOARDING_IOS_APP_ID}`,
    );
    expect(args[args.indexOf("--set-secrets") + 1]).toContain(
      "DRIVER_ONBOARDING_DELIVERY_KEY=drts-prod-driver-onboarding-delivery-key:7",
    );
    expect(args[args.indexOf("--set-secrets") + 1]).toContain(
      "DRIVER_ONBOARDING_CODE_PEPPER=drts-prod-driver-onboarding-code-pepper:7",
    );
    expect(args[args.indexOf("--set-secrets") + 1]).not.toContain(":latest");
    expect(plan.services.slice(1)).toEqual(candidate().plan.services.slice(1));
    expect(api.env).not.toHaveProperty("NOTIFICATION_OUTBOX_TYPE");
  }, 15000);
  it.each([undefined, "false", "FALSE", ""])(
    "stays disabled without external configuration for %s",
    (enabled) => {
      const f = fixture();
      f.vars.PROD_DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED = enabled;
      const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
      expect(plan.services[0].env.DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED).toBe(
        "false",
      );
      expect(plan.services[0].env).not.toHaveProperty(
        "DRIVER_ONBOARDING_IOS_APP_ID",
      );
      expect(plan.services[0].env).not.toHaveProperty(
        "DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS",
      );
      expect(Object.keys(plan.services[0].secrets)).not.toContain(
        "DRIVER_ONBOARDING_CODE_PEPPER",
      );
      expect(
        f.calls
          .filter((call: string[]) => call[0] === "read")
          .flat()
          .join(" "),
      ).not.toMatch(/driver-onboarding|twilio|smtp/);
    },
  );
  it.each(["yes", "1", " true "])(
    "rejects invalid opt-in %s before cloud reads",
    (enabled) => {
      const f = fixture();
      f.vars.PROD_DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED = enabled;
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        "PROD_DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED",
      );
      expect(f.calls).toHaveLength(0);
    },
  );
  it.each([
    "DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS",
    "DRIVER_ONBOARDING_IOS_APP_ID",
    "REMOTE_SMTP_HOST",
    "REMOTE_SMTP_PORT",
    "REMOTE_SMTP_FROM_EMAIL",
    "NOTIFICATION_FROM_EMAIL",
    "REMOTE_SMTP_USERNAME_SECRET",
    "REMOTE_SMTP_PASSWORD_SECRET",
  ])("rejects enabled onboarding missing %s before cloud reads", (key) => {
    const f = driverOnboardingFixture();
    delete f.vars[`PROD_${key}`];
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
      `PROD_${key}`,
    );
    expect(f.calls).toHaveLength(0);
  });
  it.each([
    ["DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS", "AB:CD"],
    [
      "DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS",
      `${Array(32).fill("AB").join(":")},`,
    ],
    ["DRIVER_ONBOARDING_IOS_APP_ID", "A1B2C3D4E5.com.other.driver"],
  ])("rejects invalid association %s=%s", (key, value) => {
    const f = driverOnboardingFixture();
    f.vars[`PROD_${key}`] = value;
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
      `PROD_${key}`,
    );
    expect(f.calls).toHaveLength(0);
  });
  it.each([
    ["driver-onboarding-code-pepper", "short", "DRIVER_ONBOARDING_CODE_PEPPER"],
    [
      "driver-onboarding-delivery-key",
      "g".repeat(64),
      "DRIVER_ONBOARDING_DELIVERY_KEY",
    ],
    ["twilio-account-sid", "invalid", "Twilio SMS"],
    ["twilio-api-key-sid", "invalid", "Twilio SMS"],
    ["twilio-api-key-secret", "short", "Twilio SMS"],
    ["twilio-from-number", "+not-a-number", "Twilio SMS"],
  ])(
    "rejects unusable %s via the real runtime validation",
    (suffix, value, control) => {
      const f = driverOnboardingFixture();
      f.values[`drts-prod-${suffix}`] = value;
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        control,
      );
    },
  );
  it.each(["25", "invalid"])(
    "rejects unusable remote SMTP port %s via the real factory",
    (port) => {
      const f = driverOnboardingFixture();
      f.vars.PROD_REMOTE_SMTP_PORT = port;
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        "Remote SMTP transport",
      );
    },
  );
  it("preserves explicit provider references and notification mode, and freezes each resolved version", () => {
    const f = driverOnboardingFixture();
    f.vars.PROD_TWILIO_ACCOUNT_SID_SECRET = "operator-selected-twilio-sid";
    f.values["operator-selected-twilio-sid"] =
      f.values["drts-prod-twilio-account-sid"];
    f.vars.PROD_NOTIFICATION_OUTBOX_TYPE = "postgres";
    const readSecret = f.cloud.readSecret;
    f.cloud.readSecret = (name: string, project: string) => ({
      ...readSecret(name, project),
      version: name.endsWith("delivery-key")
        ? "19"
        : name.endsWith("code-pepper")
          ? "11"
          : "7",
    });
    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
    const api = plan.services[0];
    expect(api.env.NOTIFICATION_OUTBOX_TYPE).toBe("postgres");
    expect(api.env.REMOTE_SMTP_HOST).toBe(f.vars.PROD_REMOTE_SMTP_HOST);
    expect(api.secrets.REMOTE_SMTP_USERNAME).toBe("drts-prod-smtp-user:7");
    expect(api.secrets.TWILIO_ACCOUNT_SID).toBe(
      "operator-selected-twilio-sid:7",
    );
    expect(api.secrets.DRIVER_ONBOARDING_CODE_PEPPER).toBe(
      "drts-prod-driver-onboarding-code-pepper:11",
    );
    expect(api.secrets.DRIVER_ONBOARDING_DELIVERY_KEY).toBe(
      "drts-prod-driver-onboarding-delivery-key:19",
    );
    const serialized = JSON.stringify(plan);
    for (const value of Object.values(f.values))
      expect(serialized).not.toContain(value);
    expect(() =>
      deployArgs(
        plan,
        {
          ...api,
          secrets: {
            ...api.secrets,
            DRIVER_ONBOARDING_DELIVERY_KEY:
              "drts-prod-driver-onboarding-delivery-key:latest",
          },
        },
        imagesFor(plan).api,
      ),
    ).toThrow("pinned secret DRIVER_ONBOARDING_DELIVERY_KEY");
  });
  it.each([
    "driver-onboarding-code-pepper",
    "driver-onboarding-delivery-key",
    "twilio-account-sid",
  ])("fails on absent or unresolved %s without publishing a plan", (suffix) => {
    for (const mode of ["absent", "disabled-version"]) {
      const f = driverOnboardingFixture();
      const readSecret = f.cloud.readSecret;
      f.cloud.readSecret = (name: string, project: string) => {
        if (name === `drts-prod-${suffix}`) {
          if (mode === "absent") throw new Error("Secret Manager unavailable");
          return { version: "latest", value: "never-published" };
        }
        return readSecret(name, project);
      };
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow();
    }
  });
  it("normalizes multiple signed certificates and feeds the actual association controller", () => {
    const f = driverOnboardingFixture();
    const other = Array(32).fill("CD").join(":");
    const first = f.vars.PROD_DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS;
    f.vars.PROD_DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED = "TRUE";
    f.vars.PROD_DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS = ` ${first.toLowerCase()}, ${other.toLowerCase()} `;
    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
    const env = plan.services[0].env;
    const previous = { ...process.env };
    try {
      Object.assign(process.env, env);
      const controller = new DriverActivationLinksController();
      expect(
        controller.androidAssociation()[0]!.target.sha256_cert_fingerprints,
      ).toEqual([first, other]);
      expect(JSON.parse(controller.appleAssociation())).toMatchObject({
        applinks: {
          details: [{ appIDs: [f.vars.PROD_DRIVER_ONBOARDING_IOS_APP_ID] }],
        },
      });
    } finally {
      process.env = previous;
    }
  });
  it("uses the driver proof contract's UTF-8 byte minimum for the pinned pepper", () => {
    const f = driverOnboardingFixture();
    const pepper = "司機通知代碼雜湊密鑰甲乙丙丁";
    expect(pepper.length).toBeLessThan(32);
    expect(Buffer.byteLength(pepper)).toBeGreaterThanOrEqual(32);
    f.values["drts-prod-driver-onboarding-code-pepper"] = pepper;
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).not.toThrow();
  });
  it("uses the established secret prefix without adding feature secrets when switched off", () => {
    const f = driverOnboardingFixture();
    f.vars.PROD_SECRET_PREFIX = "release-selected";
    expect(
      buildPlan(f.vars, SHA, TAG, DEPLOYER).services[0].secrets
        .DRIVER_ONBOARDING_DELIVERY_KEY,
    ).toBe("release-selected-driver-onboarding-delivery-key");
    f.vars.PROD_DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED = "false";
    const api = buildPlan(f.vars, SHA, TAG, DEPLOYER).services[0];
    expect(api.env.DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED).toBe("false");
    expect(api.secrets).not.toHaveProperty("DRIVER_ONBOARDING_DELIVERY_KEY");
    expect(api.secrets).not.toHaveProperty("TWILIO_ACCOUNT_SID");
  });
});
function publicResponse(service: any, pathname: string) {
  if (pathname === "/login")
    return { status: 200, body: "<html>登入智行叫車</html>" };
  if (pathname.endsWith("auth/providers"))
    return {
      status: 200,
      body: JSON.stringify({ data: { providers: ["google"] } }),
    };
  if (pathname.startsWith("/embed/"))
    return {
      status: 200,
      body: `<html>/embed/${service.publicEntry.entrySlug} fallback_to_web</html>`,
    };
  return service.id === "referral-embed-web"
    ? {
        status: 400,
        body: JSON.stringify({
          ok: false,
          error: { message: "UNAUTHORIZED: Active referral session required" },
        }),
      }
    : {
        status: 401,
        body: JSON.stringify({
          error: {
            code: "unauthorized",
            message: "An active passenger session is required.",
          },
        }),
      };
}
describe("F-ARTIFACT-PROVIDERS actual preflight and production factories", () => {
  it("reproduces seven discarded fields on the rejected 012 candidate and selects durable adapters after repair", async () => {
    // Keep the old helper's relative production-source loader rooted in this
    // repo. Product factories are unchanged between the two candidates.
    const dir = mkdtempSync(
      path.resolve("operations/verification/old-artifact-"),
    );
    try {
      for (const file of ["rail.cjs", "preflight.cjs", "public-entry.cjs"])
        writeFileSync(
          path.join(dir, file),
          historicalSource(
            "012215320817c4cfb8ca442d5b46755e9e03cff3",
            `operations/verification/production-release-rail/${file}`,
          ),
        );
      const old = require(path.join(dir, "preflight.cjs")),
        f = fixture();
      const oldPlan = old.preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
      const oldEnv = oldPlan.services[0].env,
        checks = validators();
      const fields = Object.keys(f.vars).filter((key) =>
        /^PROD_(DOCUMENT_|REMITTANCE_)/.test(key),
      );
      expect(fields).toHaveLength(7);
      for (const key of fields) expect(oldEnv[key.slice(5)]).toBeUndefined();
      const oldDocument = checks.document(oldEnv),
        oldStorage = checks.proofStorage(oldEnv);
      expect(oldDocument.constructor.name).toBe(
        "UnprovisionedDocumentArtifactStore",
      );
      await expect(
        oldDocument.get("diagnostic-no-real-object"),
      ).rejects.toThrow("Durable document artifact storage is not configured");
      expect(oldStorage.availability().state).toBe("unavailable");
      expect(checks.proofScanner(oldStorage, oldEnv).constructor.name).toBe(
        "UnprovisionedRemittanceProofScannerAdapter",
      );
      const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud),
        env = plan.services[0].env;
      for (const key of fields) expect(env[key.slice(5)]).toBe(f.vars[key]);
      const adapters = validateArtifactRuntime(env);
      expect(adapters.document.constructor.name).toBe(
        "GcsDocumentArtifactStoreAdapter",
      );
      expect(adapters.storage.constructor.name).toBe(
        "GcsRemittanceProofStorageAdapter",
      );
      expect(adapters.scanner.constructor.name).toBe(
        "CloudRunRemittanceProofScannerAdapter",
      );
      const args = deployArgs(plan, plan.services[0], imagesFor(plan).api);
      for (const key of fields)
        expect(args.join(" ")).toContain(`${key.slice(5)}=${f.vars[key]}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const combinations = ["gcs", "s3"].flatMap((document) =>
    ["gcs", "s3"].flatMap((proof) =>
      ["cloud-run-clamd", "clamd"].map((scanner) => [document, proof, scanner]),
    ),
  );
  it.each(combinations)(
    "preserves actual %s document / %s proof / %s scanner settings and pinned secret mounts",
    (document, proof, scanner) => {
      const f = fixture();
      for (const key of Object.keys(f.vars))
        if (/^PROD_(DOCUMENT_|REMITTANCE_)/.test(key)) delete f.vars[key];
      for (const [prefix, provider] of [
        ["DOCUMENT_ARTIFACT", document],
        ["REMITTANCE_PROOF", proof],
      ] as const) {
        f.vars[`PROD_${prefix}_STORAGE_PROVIDER`] = provider;
        f.vars[`PROD_${prefix}_${provider.toUpperCase()}_BUCKET`] =
          "fixture-durable-bucket";
        if (provider === "s3") {
          f.vars[`PROD_${prefix}_S3_REGION`] = "us-east-1";
          f.vars[`PROD_${prefix}_S3_ENDPOINT`] = "https://storage.drts.invalid";
          f.vars[`PROD_${prefix}_S3_FORCE_PATH_STYLE`] = "true";
          for (const key of [
            "ACCESS_KEY_ID",
            "SECRET_ACCESS_KEY",
            "SESSION_TOKEN",
          ]) {
            const name = `${prefix.toLowerCase()}-${key.toLowerCase()}`;
            f.vars[`PROD_${prefix}_S3_${key}_SECRET`] = name;
            f.values[name] = `ephemeral-only-${name}-credential`;
          }
        }
      }
      f.vars.PROD_REMITTANCE_PROOF_SCANNER_PROVIDER = scanner;
      if (scanner === "cloud-run-clamd") {
        f.vars.PROD_REMITTANCE_PROOF_SCANNER_URL =
          "https://fixture-scanner.run.app";
        f.vars.PROD_REMITTANCE_PROOF_SCANNER_TIMEOUT_MS = "20000";
      } else {
        f.vars.PROD_REMITTANCE_PROOF_CLAMD_HOST = "scanner.internal";
        f.vars.PROD_REMITTANCE_PROOF_CLAMD_PORT = "3310";
        f.vars.PROD_REMITTANCE_PROOF_CLAMD_TIMEOUT_MS = "15000";
        f.vars.PROD_REMITTANCE_PROOF_CLAMD_TLS = "true";
      }
      const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud),
        api = plan.services[0];
      const env = {
        ...api.env,
        ...Object.fromEntries(
          Object.entries(api.secrets).map(([key, ref]) => [
            key,
            f.values[String(ref).replace(/:7$/, "")],
          ]),
        ),
      };
      const adapters = validateArtifactRuntime(env);
      expect(adapters.document.constructor.name).toBe(
        document === "gcs"
          ? "GcsDocumentArtifactStoreAdapter"
          : "S3DocumentArtifactStoreAdapter",
      );
      expect(adapters.storage.providerName).toBe(`${proof}-remittance-proof`);
      expect(adapters.scanner.providerName).toBe(
        scanner === "clamd" ? "clamd-instream" : scanner,
      );
      expect(adapters.storage.availability().state).toBe("available");
      expect(adapters.scanner.availability().state).toBe("available");
      const args = deployArgs(plan, api, imagesFor(plan).api).join(" ");
      for (const [key, value] of Object.entries(f.vars).filter(([key]) =>
        /^PROD_(DOCUMENT_|REMITTANCE_)/.test(key),
      )) {
        const field = key.slice(5);
        if (field.endsWith("_SECRET")) {
          expect(args).toContain(`${field.slice(0, -7)}=${value}:7`);
          expect(JSON.stringify(plan)).not.toContain(f.values[String(value)]);
        } else expect(args).toContain(`${field}=${value}`);
      }
    },
  );
  it.each([
    "PROD_DOCUMENT_ARTIFACT_STORAGE_PROVIDER",
    "PROD_DOCUMENT_ARTIFACT_GCS_BUCKET",
    "PROD_REMITTANCE_PROOF_STORAGE_PROVIDER",
    "PROD_REMITTANCE_PROOF_GCS_BUCKET",
    "PROD_REMITTANCE_PROOF_SCANNER_PROVIDER",
    "PROD_REMITTANCE_PROOF_SCANNER_URL",
    "PROD_REMITTANCE_PROOF_SCANNER_TIMEOUT_MS",
  ])(
    "rejects missing required artifact field %s before any cloud boundary",
    (key) => {
      const f = fixture();
      delete f.vars[key];
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(key);
      expect(f.calls).toEqual([]);
    },
  );
  it.each([
    ["PROD_DOCUMENT_ARTIFACT_STORAGE_PROVIDER", "memory"],
    ["PROD_DOCUMENT_ARTIFACT_STORAGE_PROVIDER", "unprovisioned"],
    ["PROD_REMITTANCE_PROOF_STORAGE_PROVIDER", "memory"],
    ["PROD_REMITTANCE_PROOF_STORAGE_PROVIDER", "unprovisioned"],
    ["PROD_REMITTANCE_PROOF_SCANNER_PROVIDER", "unprovisioned"],
    ["PROD_REMITTANCE_PROOF_SCANNER_PROVIDER", "eicar-signature"],
    ["PROD_REMITTANCE_PROOF_SCANNER_URL", "https://not-cloud-run.drts.invalid"],
    ["PROD_REMITTANCE_PROOF_SCANNER_TIMEOUT_MS", "60001"],
    ["PROD_REMITTANCE_PROOF_SCANNER_TIMEOUT_MS", "NaN"],
    ["PROD_DOCUMENT_ARTIFACT_GCS_BUCKET", "invalid/bucket"],
    [
      "PROD_DOCUMENT_ARTIFACT_S3_ACCESS_KEY_ID",
      "raw-credential-must-not-be-persisted",
    ],
    ["PROD_REMITTANCE_PROOF_CLAMD_HOST", "stale-unselected-scanner"],
  ])(
    "rejects unsafe or silently discarded artifact setting %s",
    (key, value) => {
      const f = fixture();
      f.vars[key] = value;
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(key);
      expect(f.calls).toEqual([]);
    },
  );
  it.each(["DOCUMENT_ARTIFACT", "REMITTANCE_PROOF"])(
    "rejects partial S3 %s settings including missing managed credential pairs",
    (prefix) => {
      const f = fixture();
      delete f.vars[`PROD_${prefix}_GCS_BUCKET`];
      const settings = {
        [`PROD_${prefix}_STORAGE_PROVIDER`]: "s3",
        [`PROD_${prefix}_S3_BUCKET`]: "durable-fixture",
        [`PROD_${prefix}_S3_REGION`]: "us-east-1",
        [`PROD_${prefix}_S3_FORCE_PATH_STYLE`]: "false",
        [`PROD_${prefix}_S3_ACCESS_KEY_ID_SECRET`]: "managed-access-key",
        [`PROD_${prefix}_S3_SECRET_ACCESS_KEY_SECRET`]: "managed-secret-key",
      };
      Object.assign(f.vars, settings);
      for (const key of Object.keys(settings).filter(
        (key) => !key.endsWith("STORAGE_PROVIDER"),
      )) {
        delete f.vars[key];
        expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
          key,
        );
        expect(f.calls).toEqual([]);
        f.vars[key] = settings[key];
      }
      f.vars[`PROD_${prefix}_S3_ENDPOINT`] = "http://insecure.drts.invalid";
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        `${prefix}_S3_ENDPOINT`,
      );
      expect(f.calls).toEqual([]);
    },
  );
  it.each(["HOST", "PORT", "TIMEOUT_MS", "TLS"])(
    "rejects a partial native scanner missing %s before external reads",
    (suffix) => {
      const f = fixture();
      delete f.vars.PROD_REMITTANCE_PROOF_SCANNER_URL;
      delete f.vars.PROD_REMITTANCE_PROOF_SCANNER_TIMEOUT_MS;
      Object.assign(f.vars, {
        PROD_REMITTANCE_PROOF_SCANNER_PROVIDER: "clamd",
        PROD_REMITTANCE_PROOF_CLAMD_HOST: "scanner.internal",
        PROD_REMITTANCE_PROOF_CLAMD_PORT: "3310",
        PROD_REMITTANCE_PROOF_CLAMD_TIMEOUT_MS: "15000",
        PROD_REMITTANCE_PROOF_CLAMD_TLS: "true",
      });
      const key = `PROD_REMITTANCE_PROOF_CLAMD_${suffix}`;
      delete f.vars[key];
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(key);
      expect(f.calls).toEqual([]);
    },
  );
  it.each(["DOCUMENT_ARTIFACT", "REMITTANCE_PROOF"])(
    "executes the real %s factory in preflight to reject invalid GCS config beyond the rail's generic bucket shape",
    (prefix) => {
      const f = fixture();
      f.vars[`PROD_${prefix}_GCS_BUCKET`] = "gcs.dot.bucket";
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        `${prefix}_ storage factory`,
      );
      expect(
        f.calls.every((call: string[]) =>
          ["public-policy", "actAs", "read"].includes(call[0] ?? ""),
        ),
      ).toBe(true);
    },
  );
  it.each([
    "DOCUMENT_ARTIFACT_STORAGE_PROVIDER",
    "REMITTANCE_PROOF_STORAGE_PROVIDER",
    "REMITTANCE_PROOF_SCANNER_PROVIDER",
  ])(
    "rejects unavailable real factory after removal of %s from a generated plan",
    (key) => {
      const f = candidate();
      delete f.plan.services[0].env[key];
      const values = Object.fromEntries(
        Object.entries(f.values).map(([name, value]) => [`${name}:7`, value]),
      );
      // Default values are cryptographic fixture inputs, not mocks of validators.
      for (const ref of Object.values(f.plan.services[0].secrets))
        values[String(ref)] ??= f.cloud.readSecret(
          String(ref).replace(/:7$/, ""),
          f.plan.project,
        ).value;
      expect(() => validateRuntime(f.plan, values)).toThrow(
        "adapter unavailable",
      );
    },
  );
});
describe("F-PUBLIC-ENTRY public customer boundary", () => {
  it("reproduces the rejected candidate's staff-only requirement using its actual builder", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "old-public-entry-"));
    try {
      const file = path.join(dir, "rail.cjs");
      writeFileSync(
        file,
        historicalSource(
          "d4dcd9d4acadf6dc8bb5fdda9a36c354047596da",
          "operations/verification/production-release-rail/rail.cjs",
        ),
      );
      const old = require(file),
        f = fixture();
      expect(() => old.buildPlan(f.vars, SHA, TAG, DEPLOYER)).toThrow(
        "PROD_REFERRAL_EMBED_IAP_CLIENT_ID",
      );
      expect(() => buildPlan(f.vars, SHA, TAG, DEPLOYER)).not.toThrow();
      const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
      expect(plan.publicEntryPolicies).toHaveLength(2);
      expect(
        plan.services
          .filter((s: any) => s.publicEntry)
          .every((s: any) => s.transportAudience === null),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each([undefined, "{}", "[]", "null", "invalid"])(
    "blocks missing/partial public policy evidence %s before cloud reads",
    (raw) => {
      const f = fixture();
      f.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON = raw;
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        "F-PUBLIC-ENTRY deployment blocker",
      );
      expect(f.calls).toEqual([]);
    },
  );
  it.each([
    ["mode", "staff-only"],
    ["mode", "public-run"],
    ["approvalRef", ""],
    ["backendService", ""],
    ["expectedProviders", []],
    ["expectedProviders", ["fake"]],
  ])("rejects unsafe customer entry setting %s", (key, value) => {
    const f = fixture(),
      config = JSON.parse(f.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON);
    config["passenger-app-web"][key] = value;
    f.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON = JSON.stringify(config);
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
      "F-PUBLIC-ENTRY",
    );
    expect(f.calls).toEqual([]);
  });
  it.each([
    "PROD_GOOGLE_OAUTH_CLIENT_ID",
    "PROD_GOOGLE_OAUTH_CLIENT_SECRET_SECRET",
    "PROD_OAUTH_REDIRECT_ALLOWLIST",
  ])("requires actual login wiring %s before builds", (key) => {
    const f = fixture();
    delete f.vars[key];
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(key);
    expect(f.calls).toEqual([]);
  });
  it("rejects public policy applied to a console and public Run IAM shortcut", () => {
    const f = fixture(),
      entries = JSON.parse(f.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON);
    entries["ops-console-web"] = entries["passenger-app-web"];
    f.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON = JSON.stringify(entries);
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
      "only referral and passenger",
    );
    const other = fixture();
    other.vars.PROD_PASSENGER_APP_ALLOW_UNAUTHENTICATED = "true";
    expect(() =>
      preflight(other.vars, SHA, TAG, DEPLOYER, other.cloud),
    ).toThrow("private backend");
    expect(other.calls).toEqual([]);
  });
  it("rejects a wrong passenger callback and mismatched referral host before external reads", () => {
    const f = fixture();
    f.vars.PROD_OAUTH_REDIRECT_ALLOWLIST =
      "https://tenant-console-web.drts.invalid/auth/callback/google";
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
      "passenger callback",
    );
    expect(f.calls).toEqual([]);
    const other = fixture();
    other.vars.PROD_REFERRAL_EMBED_ALLOWED_HOSTS = "other.drts.invalid";
    expect(() =>
      preflight(other.vars, SHA, TAG, DEPLOYER, other.cloud),
    ).toThrow("entryHost allowlist");
    expect(other.calls).toEqual([]);
  });
  it("rejects workload/operator headers as substitutes for signed customer session fixtures", () => {
    const { plan, headers } = candidate();
    for (const id of ["passenger-app-web", "referral-embed-web"]) {
      const changed = structuredClone(headers);
      changed[id] = { "x-drts-google-id-token": "operator-only" };
      expect(() => validateSmokeHeaders(plan, JSON.stringify(changed))).toThrow(
        `${id} header`,
      );
    }
  });
  it("blocks required phone login on the actual unconfigured production SMS adapter before rollout", () => {
    const f = fixture(),
      config = JSON.parse(f.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON);
    config["passenger-app-web"].expectedProviders = ["phone"];
    f.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON = JSON.stringify(config);
    f.vars.PROD_PASSENGER_OTP_PEPPER_SECRET = "drts-prod-otp-pepper";
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
      "SMS_PORT adapter unavailable",
    );
  });
  it.each([
    "unavailable",
    "staff-only",
    "google-users-only",
    "conditional",
    "iap-off",
    "wrong-backend",
    "tagged-backend",
    "public-run",
    "wrong-agent",
    "ingress-all",
    "iam-disabled",
  ])(
    "blocks external policy %s before secrets/build/migration/deploy",
    (fault) => {
      const f = fixture();
      f.cloud.publicEntryRead = (args: string[]) => {
        if (fault === "unavailable") throw Error("external read denied");
        const value = JSON.parse(f.policyRead(args));
        if (args[0] === "iap") {
          if (fault === "staff-only")
            value.bindings[0].members = ["group:staff@drts.invalid"];
          if (fault === "google-users-only")
            value.bindings[0].members = ["allAuthenticatedUsers"];
          if (fault === "conditional")
            value.bindings[0].condition = { expression: "true" };
        }
        if (fault === "iap-off" && value.iap) value.iap.enabled = false;
        if (fault === "wrong-backend" && value.cloudRun)
          value.cloudRun.service = "drts-prod-ops-console-web";
        if (fault === "tagged-backend" && value.cloudRun)
          value.cloudRun.tag = "old-release";
        if (args[0] === "run" && args[2] === "get-iam-policy") {
          if (fault === "public-run")
            value.bindings[0].members.push("allUsers");
          if (fault === "wrong-agent")
            value.bindings[0].members = ["serviceAccount:wrong@drts.invalid"];
        }
        if (value.metadata) {
          if (fault === "ingress-all")
            value.metadata.annotations["run.googleapis.com/ingress"] = "all";
          if (fault === "iam-disabled")
            value.metadata.annotations[
              "run.googleapis.com/invoker-iam-disabled"
            ] = "true";
        }
        return JSON.stringify(value);
      };
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        "F-PUBLIC-ENTRY deployment blocker",
      );
      expect(f.calls).toEqual([]);
    },
  );
  it.each(["passenger-app-web", "referral-embed-web"])(
    "probes anonymous entry and data denial for %s without employee tokens",
    async (id) => {
      const { plan } = candidate(),
        service = plan.services.find((s: any) => s.id === id),
        calls: any[] = [];
      const evidence = await verifyPublicEntry(
        service,
        async (url: string, options: any) => {
          calls.push(options);
          const value = publicResponse(service, new URL(url).pathname);
          return { status: value.status, text: async () => value.body };
        },
      );
      expect(evidence.map((r: any) => r.kind)).toContain(
        "anonymous-data-denied",
      );
      expect(evidence.map((r: any) => r.kind)).toContain(
        "invalid-session-denied",
      );
      expect(
        calls.slice(0, -1).every((o) => Object.keys(o.headers).length === 0),
      ).toBe(true);
      expect(calls.at(-1).headers.Cookie).toContain("pax_session=invalid");
      expect(
        calls.every(
          (o) =>
            o.redirect === "manual" &&
            !o.headers.Authorization &&
            !o.headers["x-drts-google-id-token"],
        ),
      ).toBe(true);
    },
  );
  it.each([
    "staff-login",
    "generic-login",
    "wrong-providers",
    "empty-providers",
    "personal-data",
    "edge-denial",
    "invalid-session-accepted",
  ])("rejects false public-entry success %s", async (fault) => {
    const { plan } = candidate(),
      service = plan.services.find((s: any) => s.id === "passenger-app-web");
    await expect(
      verifyPublicEntry(service, async (url: string, options: any) => {
        const pathname = new URL(url).pathname,
          value = publicResponse(service, pathname);
        if (fault === "staff-login" && pathname === "/login")
          value.status = 302;
        if (fault === "generic-login" && pathname === "/login")
          value.body = "<html>Google sign in</html>";
        if (
          ["wrong-providers", "empty-providers"].includes(fault) &&
          pathname.endsWith("providers")
        )
          value.body = JSON.stringify({
            data: {
              providers: fault === "empty-providers" ? [] : ["facebook"],
            },
          });
        if (fault === "personal-data" && pathname.endsWith("/me")) {
          value.status = 200;
          value.body = JSON.stringify({ data: { passengerId: "leaked" } });
        }
        if (fault === "edge-denial" && pathname.endsWith("/me")) {
          value.status = 403;
          value.body = "IAP forbidden";
        }
        if (
          fault === "invalid-session-accepted" &&
          pathname.endsWith("/me") &&
          options.headers.Cookie
        ) {
          value.status = 200;
          value.body = JSON.stringify({ data: { passengerId: "leaked" } });
        }
        return { status: value.status, text: async () => value.body };
      }),
    ).rejects.toThrow("F-PUBLIC-ENTRY");
  });
});
describe("production complete topology and strict startup rail", () => {
  it("executes the old deployment arguments and reproduces the three-service defect and strict startup failure", () => {
    const source = historicalSource(SHA, ".github/workflows/deploy-prod.yml");
    const jobs = JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          "import json,sys,yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())['jobs']))",
        ],
        { input: source, encoding: "utf8" },
      ),
    );
    const steps = jobs.deploy.steps.filter((s: any) =>
      s.name?.startsWith("Deploy —"),
    );
    const recorded: string[][] = [];
    for (const step of steps) {
      const script = step.run.replace(/\$\{\{[^}]+\}\}/g, "fixture");
      const output = execFileSync(
        "bash",
        [
          "-c",
          `gcloud() { python3 -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$@"; }; ${script}`,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PROJECT_ID: "fixture",
            REGION: "us-central1",
            API_SERVICE: "api",
            PLATFORM_ADMIN_SERVICE: "platform-admin-web",
            OPS_CONSOLE_SERVICE: "ops-console-web",
            SECRET_PREFIX: "fixture",
            CLOUDSQL: "fixture",
            MAP_PROVIDER_BACKEND: "mock",
          },
        },
      );
      recorded.push(JSON.parse(output.trim()));
    }
    expect(recorded.map((args) => args[2])).toEqual(ids.slice(0, 3));
    expect(recorded).toHaveLength(3);
    const apiArgs = recorded[0]!;
    const oldEnv = Object.fromEntries(
      apiArgs[apiArgs.indexOf("--set-env-vars") + 1]!.split(",").map((pair) =>
        pair.split("="),
      ),
    );
    const report = validators().auth(oldEnv);
    expect(report.valid).toBe(false);
    expect(report.issues.map((i: any) => i.control)).toEqual(
      expect.arrayContaining([
        "OIDC_CLIENT_ID",
        "COOKIE_SECRET",
        "CSRF_SECRET",
        "PASSENGER_SUBJECT_PEPPER",
      ]),
    );
  });
  it("executes the real preflight, deploy and migration builders with all eleven ports and immutable source", () => {
    const { plan, vars } = candidate();
    expect(plan.services.map((s: any) => s.id)).toEqual(ids);
    expect(plan.services.map((s: any) => s.port)).toEqual([
      3001, 3002, 3003, 3007, 3004, 3008, 3014, 3010, 3013, 3009, 3012,
    ]);
    expect(plan.services).toHaveLength(11);
    expect(plan.builds).toHaveLength(12);
    const commands: string[][] = [];
    const cloud = (args: string[]) => {
      commands.push(args);
      return "[]";
    };
    deploy(plan, imagesFor(plan), cloud);
    const deployments = commands.filter((args) => args[1] === "deploy");
    expect(deployments).toHaveLength(11);
    for (const args of deployments) {
      if (args[2] !== "drts-prod-agency-portal-web") {
        expect(args).toContain("--no-allow-unauthenticated");
        expect(args[args.indexOf("--ingress") + 1]).toBe(
          "internal-and-cloud-load-balancing",
        );
      }
      expect(args[args.indexOf("--image") + 1]).toMatch(
        /@sha256:[a-f0-9]{64}$/,
      );
      expect(args[args.indexOf("--set-env-vars") + 1]).toContain(
        `DRTS_CANDIDATE_SHA=${SHA}`,
      );
      if (args.includes("--set-secrets"))
        expect(args[args.indexOf("--set-secrets") + 1]).not.toContain(
          ":latest",
        );
    }
    const pax = plan.services.find((s: any) => s.id === "passenger-app-web");
    expect(pax.secrets).toEqual({});
    expect(pax.env.DRTS_API_AUTH_AUDIENCE).toBe(
      plan.services[0].transportAudience,
    );
    expect(pax.env).not.toHaveProperty("NEXT_PUBLIC_API_URL");
    expect(
      plan.services.find((s: any) => s.id === "referral-embed-web").secrets,
    ).toHaveProperty("REFERRAL_EMBED_SESSION_SECRET");
    expect(
      plan.services.find((s: any) => s.id === "bank-console-web").secrets,
    ).toHaveProperty("BANK_SESSION_SECRET");
    const agency = plan.services.find((s: any) => s.id === "agency-portal-web");
    expect(agency.port).toBe(3012);
    expect(agency.dockerfile).toBe("apps/agency-portal-web/Dockerfile");
    expect(agency.env.DRTS_API_URL).toBe(plan.services[0].origin);
    expect(agency.env.DRTS_API_AUTH_AUDIENCE).toBe(
      plan.services[0].transportAudience,
    );
    expect(agency.secrets.BFF_STATE_SECRET).toBe(
      "drts-prod-bff-state-secret:7",
    );
    expect(agency.probe).toEqual({
      path: "/api/auth/session",
      expect: {
        "data.active": true,
        "data.identity.realm": "agency",
        "data.identity.actor_type": "agency_user",
        "data.identity.agency_id": "agency-fixture",
      },
    });
    expect(plan.services[0].env.TENANT_INVITATION_ACCEPT_URL_BASE).toBe(
      `${vars.PROD_TENANT_CONSOLE_ORIGIN}/invite`,
    );
    expect(plan.services[0].env.FLEET_INVITATION_ACCEPT_URL_BASE).toBe(
      `${vars.PROD_FLEET_PARTNER_PORTAL_ORIGIN}/invite`,
    );
    expect(plan.services[0].env.AGENCY_INVITATION_ACCEPT_URL_BASE).toBe(
      `${vars.PROD_AGENCY_PORTAL_ORIGIN}/invite`,
    );
    const agencyArgs = deployArgs(plan, agency, imagesFor(plan)[agency.id]);
    expect(agencyArgs[agencyArgs.indexOf("--set-secrets") + 1]).toContain(
      "BFF_STATE_SECRET=drts-prod-bff-state-secret:7",
    );
    const apiDeployArgs = deployArgs(
      plan,
      plan.services[0],
      imagesFor(plan).api,
    ).join(" ");
    expect(apiDeployArgs).toContain(
      `TENANT_INVITATION_ACCEPT_URL_BASE=${vars.PROD_TENANT_CONSOLE_ORIGIN}/invite`,
    );
    expect(apiDeployArgs).toContain(
      `FLEET_INVITATION_ACCEPT_URL_BASE=${vars.PROD_FLEET_PARTNER_PORTAL_ORIGIN}/invite`,
    );
    expect(apiDeployArgs).toContain(
      `AGENCY_INVITATION_ACCEPT_URL_BASE=${vars.PROD_AGENCY_PORTAL_ORIGIN}/invite`,
    );
    commands.length = 0;
    migrate(plan, imagesFor(plan), cloud);
    expect(commands.filter((args) => args[2] === "execute")).toHaveLength(1);
    expect(commands.find((args) => args[2] === "create")).toContain(
      "--max-retries",
    );
  });
  it.each(AUTH_FIELDS as string[])(
    "rejects missing PROD_%s before any cloud boundary",
    (field: string) => {
      const f = fixture();
      delete f.vars[`PROD_${field}`];
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        `PROD_${field}`,
      );
      expect(f.calls).toEqual([]);
    },
  );
  it.each([
    ["PROD_GCP_PASSENGER_APP_SERVICE", ""],
    ["PROD_AUTH_MODE", "mock"],
    ["PROD_JWT_ALGORITHMS", "none"],
    ["PROD_OIDC_TOKEN_ENDPOINT", "http://localhost/token"],
    ["PROD_AUTH_ALLOWED_ORIGINS", "*"],
    ["PROD_OPS_CONSOLE_ALLOW_UNAUTHENTICATED", "true"],
    ["PROD_GCP_API_SERVICE", "drts-partner-booking-web"],
    ["PROD_GCP_RUNTIME_SERVICE_ACCOUNT", DEPLOYER],
    ["PROD_MAP_TILE_URL_TEMPLATE", "http://tiles/{x}/{y}/{z}"],
  ])("rejects unsafe/partial config %s before rollout", (key, value) => {
    const f = fixture();
    f.vars[key] = value;
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow();
    expect(f.calls).toEqual([]);
  });
  it.each([
    "jwt-secret",
    "cookie-secret",
    "csrf-secret",
    "passenger-subject-pepper",
    "passenger-ride-token-pepper",
    "workload-identity-service-principals",
    "workload-identity-google-service-principals",
  ])(
    "rejects absent/invalid secret %s through real production validation",
    (suffix) => {
      const f = fixture();
      f.values[`drts-prod-${suffix}`] = "";
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow();
      f.values[`drts-prod-${suffix}`] = "weak";
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow();
    },
  );
  it("rejects a mismatched Google runtime audience and route registry", () => {
    for (const patch of [
      {
        serviceAccountEmail: "other@drts-prod-fixture.iam.gserviceaccount.com",
      },
      { allowedTokenAudiences: ["wrong"] },
      { routeScopes: ["/api/unrelated"] },
    ]) {
      const f = fixture();
      const name = "drts-prod-workload-identity-google-service-principals";
      f.values[name] = JSON.stringify([
        { ...JSON.parse(f.values[name])[0], ...patch },
      ]);
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        /WORKLOAD_IDENTITY_GOOGLE/,
      );
    }
  });
  it("rejects a string masquerading as the custom registry audience array", () => {
    const f = fixture();
    f.vars.PROD_WORKLOAD_IDENTITY_AUDIENCE = "a";
    f.values["drts-prod-workload-identity-service-principals"] = JSON.stringify(
      [
        {
          principalId: "runtime",
          subject: "runtime",
          issuer: f.vars.PROD_WORKLOAD_IDENTITY_ISSUER,
          allowedTokenAudiences: "a",
        },
      ],
    );
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
      "WORKLOAD_IDENTITY_SERVICE_PRINCIPALS",
    );
  });
  it.each([
    "workload-identity-service-principals",
    "bank-iap-jwt-public-key",
    "bank-artifact-signing-private-key",
    "bank-artifact-signing-public-key",
    "bank-artifact-signing-key-id",
    "bank-session-secret",
    "bff-state-secret",
    "referral-embed-session-secret",
  ])("rejects incomplete or unusable managed %s before mutation", (suffix) => {
    const f = fixture();
    f.values[`drts-prod-${suffix}`] = "";
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow();
    if (suffix !== "bank-artifact-signing-key-id") {
      f.values[`drts-prod-${suffix}`] = "invalid-configured-value";
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow();
    }
  });
  it.each([
    "PROD_DRTS_FLEET_PARTNER_ID",
    "PROD_DRTS_PARTNER_ID",
    "PROD_DRTS_TENANT_ID",
    "PROD_DRTS_PARTNER_PROGRAM_ID",
    "PROD_DRTS_PARTNER_ENTRY_SLUG",
    "PROD_DRTS_ENTERPRISE_DISPATCH_TENANT_ID",
    "PROD_DRTS_ENTERPRISE_DISPATCH_ACTOR_ID",
    "PROD_IAP_EXPECTED_AUDIENCE",
    "PROD_BANK_IAP_AUDIENCE",
  ])("rejects missing actual caller setting %s", (key) => {
    const f = fixture();
    delete f.vars[key];
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(key);
    expect(f.calls).toEqual([]);
  });
  it("does not confuse IAP assertion audiences or anonymous context with authenticated smoke", () => {
    const f = fixture();
    f.vars.PROD_IAP_EXPECTED_AUDIENCE = f.vars.PROD_IAP_CLIENT_ID;
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
      "IAP_EXPECTED_AUDIENCE",
    );
    const g = fixture();
    g.smoke.api.expect = { "data.authMode": "bootstrap_headers" };
    g.vars.PROD_RELEASE_SMOKE_CONFIG_JSON = JSON.stringify(g.smoke);
    expect(() => preflight(g.vars, SHA, TAG, DEPLOYER, g.cloud)).toThrow(
      "authenticated principal predicate",
    );
  });
  it.each([
    { PROD_PSP_PROVIDER: "fake" },
    { PROD_PAX_PAYMENT_CAPTURE_ENABLED: "true" },
    { PROD_PAX_PAYMENT_CAPTURE_ENABLED: "arbitrary" },
    { PROD_PASSENGER_OTP_TRUSTED_PROXY_HOPS: "999" },
    { PROD_REMOTE_SMTP_HOST: "mail.drts.invalid" },
    { PROD_PAX_PAYMENT_RECOVERY_NOTICE_EXPIRES_AT: "2000-01-01" },
  ])(
    "uses actual passenger startup rejection without guessing payment policy: %j",
    (patch) => {
      const f = fixture();
      Object.assign(f.vars, patch);
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow();
    },
  );
  it("freezes versions without persisting secret values and keeps unavailable optional providers unavailable", () => {
    const { plan, values } = candidate();
    const text = JSON.stringify(plan);
    for (const value of Object.values(values))
      expect(text).not.toContain(value);
    expect(plan.services[0].env).not.toHaveProperty("PSP_PROVIDER");
    expect(plan.services[0].env).not.toHaveProperty(
      "PAX_PAYMENT_CAPTURE_POLICY",
    );
    expect(plan.services[0].env.SESSION_STORE_TYPE).toBe("durable");
    expect(plan.services[0].secrets.DATABASE_URL).toMatch(/:7$/);
  });
  it("calls the Google map gate before emitting a plan and rejects a failing live gate", () => {
    const f = fixture();
    Object.assign(f.vars, {
      PROD_MAP_PROVIDER_BACKEND: "google",
      PROD_MAP_PROVIDER_ALLOWED_ORIGINS: f.vars.PROD_OPS_CONSOLE_ORIGIN,
      PROD_MAP_PROVIDER_MONTHLY_BUDGET_USD: "100",
      PROD_MAP_PROVIDER_BUDGET_ALERT_PCT: "50;80;95",
    });
    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
    expect(f.calls.at(-1)).toEqual(["map-provider"]);
    expect(
      plan.services.find((s: any) => s.id === "ops-console-web").secrets
        .GOOGLE_MAPS_BROWSER_KEY,
    ).toMatch(/:7$/);
    f.cloud.checkMap = () => {
      throw new Error("provider gate rejected");
    };
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
      "provider gate rejected",
    );
  });
  it("does not turn missing IAM/secret reads into mutations", () => {
    const f = fixture();
    f.cloud.checkActAs = () => {
      throw Error("actAs denied");
    };
    expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
      "actAs denied",
    );
    expect(f.calls.every((call: any) => call[0] === "public-policy")).toBe(
      true,
    );
    const c = candidate();
    expect(() =>
      deployArgs(c.plan, c.plan.services[0], `${c.plan.registry}/api:${SHA}`),
    ).toThrow("immutable image");
    c.plan.services[0].secrets.JWT_SECRET = "drts-prod-jwt-secret:latest";
    expect(() =>
      deployArgs(c.plan, c.plan.services[0], imagesFor(c.plan).api),
    ).toThrow("pinned secret");
  });
  it("stops before deploying any web surface when the API runtime IAM binding fails", () => {
    const { plan } = candidate();
    const commands: string[][] = [];
    expect(() =>
      deploy(plan, imagesFor(plan), (args: string[]) => {
        commands.push(args);
        if (args.includes("add-iam-policy-binding"))
          throw new Error("IAM denied");
        return "";
      }),
    ).toThrow("IAM denied");
    expect(
      commands.filter((args) => args[1] === "deploy").map((args) => args[2]),
    ).toEqual([plan.services[0].name]);
  });
});

describe("exact release evidence and protected smoke", () => {
  function metadata(plan: any, service: any, image: string) {
    const status = {
      conditions: [{ type: "Ready", status: "True" }],
      latestCreatedRevisionName: "candidate-revision",
      latestReadyRevisionName: "candidate-revision",
      traffic: [{ revisionName: "candidate-revision", percent: 100 }],
    };
    const revision = {
      metadata: { name: "candidate-revision" },
      spec: {
        serviceAccountName: plan.runtime,
        containers: [
          { image, env: [{ name: "DRTS_CANDIDATE_SHA", value: SHA }] },
        ],
      },
      status: {
        conditions: [{ type: "Ready", status: "True" }],
        imageDigest: image,
      },
    };
    if (service.id === "agency-portal-web")
      Object.assign(status, { url: "https://agency-cloud-run.drts.invalid" });
    return { description: { status }, revision };
  }
  it("rejects old, unhealthy, mixed-traffic or different-image revisions despite a healthy process", () => {
    const { plan } = candidate(),
      service = plan.services[0],
      image = imagesFor(plan).api;
    const m = metadata(plan, service, image);
    expect(
      assertRevision(plan, service, image, m.description, m.revision).sourceSha,
    ).toBe(SHA);
    for (const mutation of [
      (x: any) => {
        x.description.status.conditions[0].status = "False";
      },
      (x: any) => {
        x.description.status.latestCreatedRevisionName = "other";
      },
      (x: any) => {
        x.description.status.traffic[0].revisionName = "old";
      },
      (x: any) => {
        x.revision.status.imageDigest = "different";
      },
      (x: any) => {
        x.revision.spec.containers[0].env[0].value = "old";
      },
    ]) {
      const changed = structuredClone(m);
      mutation(changed);
      expect(() =>
        assertRevision(
          plan,
          service,
          image,
          changed.description,
          changed.revision,
        ),
      ).toThrow();
    }
  });
  it("requires a full same-SHA digest manifest", () => {
    const { plan } = candidate();
    const dir = mkdtempSync(path.join(tmpdir(), "production-images-"));
    try {
      for (const b of plan.builds)
        writeFileSync(
          path.join(dir, `${b.id}.json`),
          JSON.stringify({
            id: b.id,
            sha: SHA,
            digest: `sha256:${"a".repeat(64)}`,
          }),
        );
      expect(Object.keys(imageManifest(plan, dir))).toHaveLength(12);
      writeFileSync(
        path.join(dir, "api.json"),
        JSON.stringify({
          id: "api",
          sha: "f".repeat(40),
          digest: `sha256:${"a".repeat(64)}`,
        }),
      );
      expect(() => imageManifest(plan, dir)).toThrow("identity");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("checks protected JSON/CSV contracts and rejects login redirects, generic 200 pages and forbidden actor headers", () => {
    const { plan, headers } = candidate();
    expect(() =>
      assertProbe(plan.services[0], { status: 200 }, "<html>Login</html>"),
    ).toThrow("JSON");
    expect(() => assertProbe(plan.services[0], { status: 302 }, "{}")).toThrow(
      "status",
    );
    expect(() =>
      assertProbe(
        plan.services[0],
        { status: 200 },
        '{"data":{"fixture":false}}',
      ),
    ).toThrow("contract");
    const bank = plan.services.find((s: any) => s.id === "bank-console-web");
    expect(() =>
      assertProbe(
        bank,
        { status: 200 },
        "Period,StatementNo,TripID,OrderNo,\n2026-10,fixture-001,trip,order",
      ),
    ).not.toThrow();
    expect(() =>
      assertProbe(
        bank,
        { status: 200 },
        "Period,StatementNo,TripID,OrderNo,\n2026-10,other,trip,order",
      ),
    ).toThrow("fixture");
    headers.api = { "x-actor-id": "fabricated" };
    expect(() => validateSmokeHeaders(plan, JSON.stringify(headers))).toThrow(
      "header",
    );
  });
  it("executes every service verification and produces one complete SHA artifact without tokens or response data", async () => {
    const { plan, headers, policyRead } = candidate(),
      images = imagesFor(plan);
    const reads: any[] = [],
      probes: any[] = [];
    let currentService = plan.services[0];
    const cloud = (args: string[]) => {
      reads.push(args);
      if (
        ["projects", "compute", "iap"].includes(args[0]!) ||
        args[2] === "get-iam-policy"
      )
        return policyRead(args);
      if (args[0] === "secrets") return JSON.stringify(headers);
      if (args[0] === "auth") return "opaque-transport-token";
      const service =
        plan.services.find((s: any) => s.name === args[3]) || plan.services[0];
      if (args[1] === "services") currentService = service;
      const m = metadata(plan, service, images[service.id]);
      return JSON.stringify(
        args[1] === "services"
          ? {
              ...m.description,
              metadata: {
                annotations: {
                  "run.googleapis.com/ingress":
                    "internal-and-cloud-load-balancing",
                },
              },
            }
          : metadata(plan, currentService, images[currentService.id]).revision,
      );
    };
    const request = async (url: string, options: any) => {
      const service = plan.services.find(
        (s: any) => new URL(url).origin === s.origin,
      );
      if (
        service.id === "agency-portal-web" &&
        options.headers.cookie !== headers[service.id].cookie
      ) {
        return agencyEntryResponse(service, url);
      }
      if (
        service.publicEntry &&
        options.headers.cookie !== headers[service.id].cookie
      ) {
        const value = publicResponse(service, new URL(url).pathname);
        return { status: value.status, text: async () => value.body };
      }
      probes.push({ id: service.id, options });
      return {
        status: 200,
        text: async () =>
          service.id === "bank-console-web"
            ? "Period,StatementNo,TripID,OrderNo,\n2026-10,fixture-001,trip,order"
            : JSON.stringify(
                service.id === "agency-portal-web"
                  ? agencySessionBody()
                  : service.probe.path.endsWith("identity/context")
                    ? {
                        data: {
                          principalId: "principal-fixture",
                          authMode: "jwt_bearer",
                        },
                      }
                    : { data: { fixture: true } },
              ),
      };
    };
    const evidence = await verify(plan, images, {
      cloud,
      request,
      sleep: async () => {},
    });
    expect(evidence.services.map((s: any) => s.service)).toEqual(ids);
    expect(
      probes
        .filter((p) => p.id !== "agency-portal-web")
        .every(
          (p) =>
            p.options.redirect === "manual" &&
            (plan.services.find((s: any) => s.id === p.id).publicEntry
              ? !p.options.headers.Authorization
              : p.options.headers.Authorization ===
                "Bearer opaque-transport-token"),
        ),
    ).toBe(true);
    expect(reads.filter((r) => r[0] === "auth")).toHaveLength(8);
    expect(
      probes.find((p) => p.id === "agency-portal-web").options.headers,
    ).toEqual(headers["agency-portal-web"]);
    expect(
      evidence.services.find((s: any) => s.service === "agency-portal-web")
        .agencyEntry,
    ).toHaveLength(4);
    expect(evidence.publicEntryPolicies).toHaveLength(2);
    expect(
      evidence.services
        .filter((s: any) => s.publicEntry)
        .map((s: any) => s.service),
    ).toEqual(["referral-embed-web", "passenger-app-web"]);
    expect(JSON.stringify(evidence)).not.toContain("opaque-transport-token");
    expect(JSON.stringify(evidence)).not.toContain("fixture-signed-session");
    expect(evidence.sourceSha).toBe(SHA);
  });
  it("verifies the complete private Agency release using the actual Run audience and its own app session", async () => {
    const f = fixture();
    delete f.vars.PROD_AGENCY_PORTAL_ALLOW_UNAUTHENTICATED;
    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
    const images = imagesFor(plan);
    const reads: string[][] = [];
    const agencyProbes: any[] = [];
    let currentService = plan.services[0];
    const cloud = (args: string[]) => {
      reads.push(args);
      if (
        ["projects", "compute", "iap"].includes(args[0]!) ||
        args[2] === "get-iam-policy"
      )
        return f.policyRead(args);
      if (args[0] === "secrets") return JSON.stringify(f.headers);
      if (args[0] === "auth") return "fixture-private-invoker";
      const service =
        plan.services.find((s: any) => s.name === args[3]) || plan.services[0];
      if (args[1] === "services") currentService = service;
      const m = metadata(plan, service, images[service.id]);
      return JSON.stringify(
        args[1] === "services"
          ? {
              ...m.description,
              metadata: {
                annotations: {
                  "run.googleapis.com/ingress":
                    service.id === "agency-portal-web"
                      ? "all"
                      : "internal-and-cloud-load-balancing",
                },
              },
            }
          : metadata(plan, currentService, images[currentService.id]).revision,
      );
    };
    const request = async (url: string, options: any) => {
      const service = plan.services.find(
        (s: any) => new URL(url).origin === s.origin,
      );
      if (service.id === "agency-portal-web") {
        agencyProbes.push(options);
        if (options.headers.cookie !== f.headers[service.id].cookie)
          return agencyEntryResponse(service, url);
        return Response.json(agencySessionBody());
      }
      if (
        service.publicEntry &&
        options.headers.cookie !== f.headers[service.id].cookie
      ) {
        const response = publicResponse(service, new URL(url).pathname);
        return new Response(response.body, { status: response.status });
      }
      if (service.id === "bank-console-web")
        return new Response(
          "Period,StatementNo,TripID,OrderNo,\n2026-10,fixture-001,trip,order",
        );
      return Response.json(
        service.probe.path.endsWith("identity/context")
          ? {
              data: {
                principalId: "principal-fixture",
                authMode: "jwt_bearer",
              },
            }
          : { data: { fixture: true } },
      );
    };
    const result = await verify(plan, images, {
      cloud,
      request,
      sleep: async () => {},
    });
    expect(result.services.map((s: any) => s.service)).toEqual(ids);
    expect(reads.filter((args) => args[0] === "auth")).toHaveLength(9);
    expect(
      reads
        .filter((args) => args[0] === "auth")
        .some((args) =>
          args.includes("--audiences=https://agency-cloud-run.drts.invalid"),
        ),
    ).toBe(true);
    expect(agencyProbes).toHaveLength(5);
    expect(
      agencyProbes.every(
        (options) =>
          options.headers.Authorization === "Bearer fixture-private-invoker",
      ),
    ).toBe(true);
    expect(agencyProbes.at(-1).headers.cookie).toBe(
      f.headers["agency-portal-web"].cookie,
    );
    expect(JSON.stringify(result)).not.toContain("fixture-private-invoker");
    expect(JSON.stringify(result)).not.toContain("fixture-agency-session");
  });
  it("keeps every workflow/helper checkout pinned and all mutation jobs environment protected", () => {
    const workflow = JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          "import json,sys,yaml;print(json.dumps(yaml.safe_load(sys.stdin.read())))",
        ],
        {
          input: readFileSync(".github/workflows/deploy-prod.yml", "utf8"),
          encoding: "utf8",
        },
      ),
    );
    for (const [id, job] of Object.entries(workflow.jobs) as [string, any][]) {
      expect(job.environment).toBe("production");
      for (const step of job.steps.filter((s: any) =>
        s.uses?.startsWith("actions/checkout"),
      )) {
        expect(step.with.ref).toBe(
          id === "resolve-tag"
            ? "${{ github.sha }}"
            : id === "validate-config"
              ? "${{ needs.resolve-tag.outputs.source_sha }}"
              : "${{ needs.validate-config.outputs.source_sha }}",
        );
      }
    }
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
    expect(workflow.jobs.deploy.if).toContain(
      "needs.migrate.result == 'success'",
    );
  });
});

function agencySessionBody() {
  return {
    data: {
      active: true,
      identity: {
        realm: "agency",
        actor_type: "agency_user",
        agency_id: "agency-fixture",
      },
    },
  };
}
function agencyEntryResponse(service: any, url: string) {
  const pathname = new URL(url).pathname;
  if (["/login", "/invite"].includes(pathname))
    return new Response(
      pathname === "/login"
        ? '<a href="/api/auth/agency/login">登入機關網站</a>'
        : "<h1>接受機關帳號邀請</h1>",
      {
        status: 200,
        headers: { "x-drts-candidate-sha": service.env.DRTS_CANDIDATE_SHA },
      },
    );
  return Response.json(
    { active: false, error: "AUTHENTICATION_REQUIRED" },
    { status: 401 },
  );
}

describe("Agency portal existing production release wiring", () => {
  it("builds the real Agency Dockerfile and connects normal BFF, OIDC and invitation origins", () => {
    const { plan, vars } = candidate();
    const agency = plan.services.find((s: any) => s.id === "agency-portal-web");
    expect(agency).toMatchObject({
      id: "agency-portal-web",
      port: 3012,
      origin: vars.PROD_AGENCY_PORTAL_ORIGIN,
      transportAudience: null,
      dockerfile: "apps/agency-portal-web/Dockerfile",
      probe: { path: "/api/auth/session" },
      secrets: {
        JWT_SECRET: "drts-prod-jwt-secret:7",
        BFF_STATE_SECRET: "drts-prod-bff-state-secret:7",
      },
      env: {
        DRTS_API_URL: vars.PROD_CONTROL_PLANE_API_ORIGIN,
        DRTS_API_AUTH_AUDIENCE: vars.PROD_IAP_CLIENT_ID,
        JWT_ISSUER: vars.PROD_JWT_ISSUER,
        JWT_AUDIENCE: vars.PROD_JWT_AUDIENCE,
      },
    });
    expect(agency.env).not.toHaveProperty("NEXT_PUBLIC_API_URL");
    expect(plan.builds).toContainEqual({
      id: "agency-portal-web",
      dockerfile: "apps/agency-portal-web/Dockerfile",
    });
    expect(plan.services[0].env.AUTH_ALLOWED_ORIGINS.split(",")).toContain(
      vars.PROD_AGENCY_PORTAL_ORIGIN,
    );
    expect(plan.services[0].env.AGENCY_INVITATION_ACCEPT_URL_BASE).toBe(
      `${vars.PROD_AGENCY_PORTAL_ORIGIN}/invite`,
    );
    expect(vars).not.toHaveProperty("PROD_AGENCY_PORTAL_IAP_CLIENT_ID");
  });

  it("keeps Agency exposure private by default and uses only its existing explicit public-host setting", () => {
    const f = fixture();
    delete f.vars.PROD_AGENCY_PORTAL_ALLOW_UNAUTHENTICATED;
    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
    const agency = plan.services.find((s: any) => s.id === "agency-portal-web");
    const args = deployArgs(plan, agency, imagesFor(plan)[agency.id]);
    expect(args).toContain("--no-allow-unauthenticated");
    expect(args[args.indexOf("--ingress") + 1]).toBe("all");
    const published = candidate().plan;
    const publicAgency = published.services.find(
      (s: any) => s.id === "agency-portal-web",
    );
    expect(
      deployArgs(
        published,
        publicAgency,
        imagesFor(published)[publicAgency.id],
      ),
    ).toContain("--allow-unauthenticated");
  });

  it("uses an origin-bound Cloud Run credential for private Agency probes without requiring staff IAP", async () => {
    const { plan } = candidate();
    const agency = plan.services.find((s: any) => s.id === "agency-portal-web");
    const calls: any[] = [];
    await verifyAgencyEntry(
      agency,
      async (url: string, options: any) => {
        calls.push(options);
        return agencyEntryResponse(agency, url);
      },
      "fixture-cloud-invoker",
    );
    expect(calls).toHaveLength(4);
    expect(
      calls.every(
        (options) =>
          options.headers.Authorization === "Bearer fixture-cloud-invoker",
      ),
    ).toBe(true);
  });

  it.each(["/login", "/invite"])(
    "does not claim a redirected or wrong-version %s entry is ready",
    async (path) => {
      const { plan } = candidate();
      const agency = plan.services.find(
        (s: any) => s.id === "agency-portal-web",
      );
      for (const fault of ["redirect", "version"]) {
        await expect(
          verifyAgencyEntry(
            agency,
            async (url: string) => {
              if (new URL(url).pathname === path)
                return new Response("not the app", {
                  status: fault === "redirect" ? 302 : 200,
                  headers: { "x-drts-candidate-sha": "old" },
                });
              return agencyEntryResponse(agency, url);
            },
            null,
          ),
        ).rejects.toThrow(`agency-portal-web ${path}`);
      }
    },
  );

  it("verifies real Agency application denial and its authenticated agency session contract", async () => {
    const { plan } = candidate();
    const agency = plan.services.find((s: any) => s.id === "agency-portal-web");
    const records = await verifyAgencyEntry(
      agency,
      async (url: string) => agencyEntryResponse(agency, url),
      null,
    );
    expect(records).toHaveLength(4);
    expect(() =>
      assertProbe(agency, { status: 200 }, JSON.stringify(agencySessionBody())),
    ).not.toThrow();
    await expect(
      verifyAgencyEntry(
        agency,
        async (url: string) =>
          new URL(url).pathname === "/api/auth/session"
            ? Response.json({ data: { active: true } })
            : agencyEntryResponse(agency, url),
        null,
      ),
    ).rejects.toThrow("session denial");
    expect(() =>
      assertProbe(
        agency,
        { status: 200 },
        JSON.stringify({ data: { active: false } }),
      ),
    ).toThrow("response contract");
  });
});

function withProdTwilio(f: any) {
  Object.assign(f.vars, {
    PROD_TWILIO_ACCOUNT_SID_SECRET: "fixture-prod-twilio-account-sid",
    PROD_TWILIO_API_KEY_SID_SECRET: "fixture-prod-twilio-api-key-sid",
    PROD_TWILIO_API_KEY_SECRET_SECRET: "fixture-prod-twilio-api-key-secret",
    PROD_TWILIO_FROM_NUMBER_SECRET: "fixture-prod-twilio-from-number",
  });
  Object.assign(f.values, {
    "fixture-prod-twilio-account-sid": `AC${"a".repeat(32)}`,
    "fixture-prod-twilio-api-key-sid": `SK${"b".repeat(32)}`,
    "fixture-prod-twilio-api-key-secret": STRONG,
    "fixture-prod-twilio-from-number": "+15005550006",
  });
  return f;
}

function mitakePhoneFixture() {
  const f = fixture();
  const config = JSON.parse(f.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON);
  config["passenger-app-web"].expectedProviders = ["phone"];
  f.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON = JSON.stringify(config);
  Object.assign(f.vars, {
    PROD_PASSENGER_OTP_PEPPER_SECRET: "fixture-prod-otp-pepper",
    PROD_MITAKE_USERNAME_SECRET: "fixture-prod-mitake-username",
    PROD_MITAKE_PASSWORD_SECRET: "fixture-prod-mitake-password",
    PROD_MITAKE_API_URL_SECRET: "fixture-prod-mitake-api-url",
    PROD_MITAKE_HTTP_TIMEOUT_MS: "8500",
  });
  Object.assign(f.values, {
    "fixture-prod-otp-pepper": STRONG,
    "fixture-prod-mitake-username": "offline-mitake-user",
    "fixture-prod-mitake-password": "offline-mitake-password",
    "fixture-prod-mitake-api-url": "https://sms.drts.invalid/api/mtk/SmSend",
  });
  return f;
}

function resolvedApiEnv(api: any, values: Record<string, string>) {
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

describe("Mitake SMS production release configuration", () => {
  it("projects full Mitake secrets and timeout only to api, freezes versions, and validates deployArgs", () => {
    const f = mitakePhoneFixture();
    const built = buildPlan(f.vars, SHA, TAG, DEPLOYER);
    const builtApi = built.services[0];
    expect(builtApi.secrets).toMatchObject({
      MITAKE_USERNAME: "fixture-prod-mitake-username",
      MITAKE_PASSWORD: "fixture-prod-mitake-password",
      MITAKE_API_URL: "fixture-prod-mitake-api-url",
      PASSENGER_OTP_PEPPER: "fixture-prod-otp-pepper",
    });
    expect(builtApi.env.MITAKE_HTTP_TIMEOUT_MS).toBe("8500");
    for (const svc of built.services.slice(1)) {
      expect(
        Object.keys({ ...svc.env, ...svc.secrets }).some((k) =>
          k.startsWith("MITAKE_"),
        ),
      ).toBe(false);
    }

    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
    const api = plan.services[0];
    expect(api.secrets).toMatchObject({
      MITAKE_USERNAME: "fixture-prod-mitake-username:7",
      MITAKE_PASSWORD: "fixture-prod-mitake-password:7",
      MITAKE_API_URL: "fixture-prod-mitake-api-url:7",
      PASSENGER_OTP_PEPPER: "fixture-prod-otp-pepper:7",
    });
    const serialized = JSON.stringify(plan);
    for (const key of [
      "fixture-prod-otp-pepper",
      "fixture-prod-mitake-username",
      "fixture-prod-mitake-password",
      "fixture-prod-mitake-api-url",
    ]) {
      expect(serialized).not.toContain(f.values[key]);
    }

    const env = resolvedApiEnv(api, f.values);
    expect(mitakeSmsConfigFromEnv(env)).toMatchObject({
      apiUrl: "https://sms.drts.invalid/api/mtk/SmSend",
      timeoutMs: 8500,
    });
    const adapter = createSmsPortFromEnv(env);
    expect(adapter).toBeInstanceOf(MitakeSmsAdapter);
    expect(adapter.availability()).toBe("available");

    const images = imagesFor(plan);
    const args = deployArgs(plan, api, images.api);
    const mounts = args[args.indexOf("--set-secrets") + 1];
    const envArg = args[args.indexOf("--set-env-vars") + 1];
    for (const [k, ref] of [
      ["MITAKE_USERNAME", "fixture-prod-mitake-username:7"],
      ["MITAKE_PASSWORD", "fixture-prod-mitake-password:7"],
      ["MITAKE_API_URL", "fixture-prod-mitake-api-url:7"],
      ["PASSENGER_OTP_PEPPER", "fixture-prod-otp-pepper:7"],
    ]) {
      expect(mounts).toContain(`${k}=${ref}`);
    }
    expect(mounts).not.toContain(":latest");
    expect(envArg).toContain("MITAKE_HTTP_TIMEOUT_MS=8500");

    for (const svc of plan.services.slice(1)) {
      const otherArgs = deployArgs(plan, svc, images[svc.id]).join(" ");
      expect(otherArgs).not.toContain("MITAKE_");
    }

    expect(() =>
      deployArgs(
        plan,
        {
          ...api,
          secrets: {
            ...api.secrets,
            MITAKE_PASSWORD: "fixture-prod-mitake-password:latest",
          },
        },
        images.api,
      ),
    ).toThrow("pinned secret MITAKE_PASSWORD");
  });

  it("uses adapter defaults when optional MITAKE_API_URL_SECRET and MITAKE_HTTP_TIMEOUT_MS are omitted", () => {
    const f = mitakePhoneFixture();
    delete f.vars.PROD_MITAKE_API_URL_SECRET;
    delete f.vars.PROD_MITAKE_HTTP_TIMEOUT_MS;
    const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
    const api = plan.services[0];
    expect(api.secrets).not.toHaveProperty("MITAKE_API_URL");
    expect(api.env).not.toHaveProperty("MITAKE_HTTP_TIMEOUT_MS");

    const env = resolvedApiEnv(api, f.values);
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
      (f: any) => delete f.vars.PROD_MITAKE_PASSWORD_SECRET,
    ],
    [
      "missing username secret",
      (f: any) => delete f.vars.PROD_MITAKE_USERNAME_SECRET,
    ],
    [
      "orphan api url secret",
      (f: any) => {
        delete f.vars.PROD_MITAKE_USERNAME_SECRET;
        delete f.vars.PROD_MITAKE_PASSWORD_SECRET;
        delete f.vars.PROD_MITAKE_HTTP_TIMEOUT_MS;
      },
    ],
    [
      "orphan http timeout env",
      (f: any) => {
        delete f.vars.PROD_MITAKE_USERNAME_SECRET;
        delete f.vars.PROD_MITAKE_PASSWORD_SECRET;
        delete f.vars.PROD_MITAKE_API_URL_SECRET;
      },
    ],
  ])(
    "rejects %s before cloud reads without falling back to Twilio",
    (_label, mutate) => {
      const f = withProdTwilio(mitakePhoneFixture());
      mutate(f);
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        "PROD_MITAKE_USERNAME_SECRET/PROD_MITAKE_PASSWORD_SECRET",
      );
      expect(f.calls).toEqual([]);
    },
  );

  it.each([
    [
      "insecure MITAKE_API_URL",
      (f: any) => {
        f.values["fixture-prod-mitake-api-url"] =
          "http://insecure.drts.invalid/SmSend";
      },
    ],
    [
      "out-of-range MITAKE_HTTP_TIMEOUT_MS",
      (f: any) => {
        f.vars.PROD_MITAKE_HTTP_TIMEOUT_MS = "100";
      },
    ],
    [
      "newline in MITAKE_PASSWORD",
      (f: any) => {
        f.values["fixture-prod-mitake-password"] = "offline-pass\nline";
      },
    ],
  ])(
    "fails closed on %s without falling back to valid Twilio",
    (_label, mutate) => {
      const f = withProdTwilio(mitakePhoneFixture());
      mutate(f);
      expect(() => preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud)).toThrow(
        "SMS_PORT adapter unavailable",
      );
    },
  );

  it("rejects invalid Mitake secret reference format and missing OTP pepper before cloud reads", () => {
    const badRef = mitakePhoneFixture();
    badRef.vars.PROD_MITAKE_USERNAME_SECRET =
      "drts-prod-mitake-username:latest";
    expect(() =>
      preflight(badRef.vars, SHA, TAG, DEPLOYER, badRef.cloud),
    ).toThrow("PROD_MITAKE_USERNAME_SECRET");
    expect(badRef.calls).toEqual([]);

    const noPepper = mitakePhoneFixture();
    delete noPepper.vars.PROD_PASSENGER_OTP_PEPPER_SECRET;
    expect(() =>
      preflight(noPepper.vars, SHA, TAG, DEPLOYER, noPepper.cloud),
    ).toThrow("PROD_PASSENGER_OTP_PEPPER_SECRET");
    expect(noPepper.calls).toEqual([]);
  });

  it("preserves standalone Twilio and non-phone production compatibility", () => {
    const twilio = withProdTwilio(fixture());
    const config = JSON.parse(twilio.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON);
    config["passenger-app-web"].expectedProviders = ["phone"];
    twilio.vars.PROD_PUBLIC_ENTRY_CONFIG_JSON = JSON.stringify(config);
    twilio.vars.PROD_PASSENGER_OTP_PEPPER_SECRET = "fixture-prod-otp-pepper";
    twilio.values["fixture-prod-otp-pepper"] = STRONG;
    const twilioPlan = preflight(twilio.vars, SHA, TAG, DEPLOYER, twilio.cloud);
    const twilioApi = twilioPlan.services[0];
    const adapter = createSmsPortFromEnv(
      resolvedApiEnv(twilioApi, twilio.values),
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
    const basePlan = preflight(base.vars, SHA, TAG, DEPLOYER, base.cloud);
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
