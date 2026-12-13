/* eslint-disable @typescript-eslint/no-require-imports -- executable CommonJS rail fixture */
// Production rail outputs that define deploy behaviour for the existing prod
// fixture: frozen plan, read-only cloud calls, every deploy/IAM/migrate
// command and the rejection message for each removed or unsafe input.
// prod-outputs.golden.json was produced by this collector against the
// origin/dev 99cbd71fd rail sources (before the staging tier existed), so a
// match proves production behaviour did not move.
const path = require("node:path");
const {
  fixture,
  SHA,
  TAG,
  DEPLOYER,
} = require("../sr-prod-full-surface-rail-20261012/fixture.cjs");

const VARIANTS = {
  base: () => {},
  "driver-onboarding": (f) => {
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
  },
  "google-maps-password-login": (f) => {
    Object.assign(f.vars, {
      PROD_MAP_PROVIDER_BACKEND: "google",
      PROD_MAP_PROVIDER_ALLOWED_ORIGINS: f.vars.PROD_OPS_CONSOLE_ORIGIN,
      PROD_MAP_PROVIDER_MONTHLY_BUDGET_USD: "100",
      PROD_MAP_PROVIDER_BUDGET_ALERT_PCT: "50;80;95",
      PROD_PASSWORD_LOGIN_SECRETS_PRESENT: "true",
      PROD_PASSWORD_LOGIN_ENABLED: "true",
      PROD_PASSWORD_PEPPER_CURRENT_VERSION: "v1",
    });
  },
};
const UNSAFE = [
  ["PROD_AUTH_MODE", "mock"],
  ["PROD_OPS_CONSOLE_ALLOW_UNAUTHENTICATED", "true"],
  ["PROD_DOCUMENT_ARTIFACT_TYPO", "x"],
  ["PROD_PUBLIC_ENTRY_CONFIG_JSON", "{}"],
  ["PROD_RELEASE_SMOKE_CONFIG_JSON", "[]"],
  ["PROD_GCP_REGION", "bad"],
  ["PROD_DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED", "yes"],
  ["PROD_REMITTANCE_PROOF_SCANNER_PROVIDER", "none"],
  ["PROD_JWT_ALGORITHMS", "RS256"],
  ["PROD_IAP_EXPECTED_AUDIENCE", "api-iap-client"],
  ["PROD_ALLOW_INSECURE_DEV_AUTH", "true"],
];

function productionOutputs(railDir) {
  const rail = require(path.join(railDir, "rail.cjs"));
  const { preflight } = require(path.join(railDir, "preflight.cjs"));
  const run = require(path.join(railDir, "run.cjs"));
  const outputs = {};
  for (const [variant, apply] of Object.entries(VARIANTS)) {
    const f = fixture();
    apply(f);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- tier is the staging-era plan label
    const { tier, ...plan } = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud);
    const images = Object.fromEntries(
      plan.builds.map((b) => [
        b.id,
        `${plan.registry}/${b.id}@sha256:${"a".repeat(64)}`,
      ]),
    );
    const deploy = [];
    run.deploy(plan, images, (args) => {
      deploy.push(args);
      return "[]";
    });
    const migrate = [];
    run.migrate(plan, images, (args) => {
      migrate.push(args);
      return "[]";
    });
    // One line per command; service env and secret mounts appear verbatim in
    // the deploy arguments, so the plan keeps only its other fields.
    outputs[variant] = {
      plan: {
        ...plan,
        services: plan.services.map(
          // eslint-disable-next-line @typescript-eslint/no-unused-vars -- covered by deploy args
          ({ env, secrets, ...service }) => service,
        ),
      },
      cloudCalls: f.calls.map((call) => call.join(" ")),
      deploy: deploy.map((args) => JSON.stringify(args)),
      migrate: migrate.map((args) => JSON.stringify(args)),
    };
  }
  const rejection = (mutate) => {
    const f = fixture();
    mutate(f.vars);
    try {
      rail.buildPlan(f.vars, SHA, TAG, DEPLOYER);
      return "accepted";
    } catch (error) {
      return error.message;
    }
  };
  outputs.rejections = [
    ...Object.keys(fixture().vars)
      .sort()
      .map((key) => [`-${key}`, rejection((vars) => delete vars[key])]),
    ...UNSAFE.map(([key, value]) => [
      `${key}=${value}`,
      rejection((vars) => (vars[key] = value)),
    ]),
  ];
  return outputs;
}
module.exports = { productionOutputs };
