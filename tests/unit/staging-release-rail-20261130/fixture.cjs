/* eslint-disable @typescript-eslint/no-require-imports -- executable CommonJS rail fixture */
// The production rail fixture converted to the STAGING_ tier. Fixture values
// only: *.invalid hosts, fixture service accounts and an invented project
// number. Nothing here names a real staging identity.
const {
  TOPOLOGY,
} = require("../../../operations/verification/production-release-rail/rail.cjs");
const {
  fixture: productionFixture,
  SHA,
  TAG,
  STRONG,
} = require("../sr-prod-full-surface-rail-20261012/fixture.cjs");

const DEPLOYER = "release@drts-staging-fixture.iam.gserviceaccount.com";
const PROJECT_NUMBER = "123456789012";
const IAP_IDS = ["platform-admin-web", "ops-console-web", "bank-console-web"];
const PUBLIC_IDS = [
  "fleet-partner-portal-web",
  "tenant-console-web",
  "referral-embed-web",
  "enterprise-dispatch-web",
  "channel-partner-portal-web",
  "passenger-app-web",
  "agency-portal-web",
];
// Fixture-only accessor list; supplied through the STAGING_IAP_AUTHORIZED_EMAILS
// secret path in the workflow, never through variables.
const IAP_EMAILS = "staff-one@drts.invalid; staff-two@drts.invalid";

function toStaging(text) {
  return text
    .replaceAll("PROD_", "STAGING_")
    .replace(/drts-prod(?![a-z])/g, "drts-staging")
    .replaceAll("https://api.drts.invalid", "https://api.staging.drts.invalid")
    .replace(
      /https:\/\/([a-z-]+-web)\.drts\.invalid/g,
      "https://$1.staging.drts.invalid",
    );
}

function fixture() {
  const prod = productionFixture();
  const vars = JSON.parse(toStaging(JSON.stringify(prod.vars)));
  const values = {};
  for (const [name, value] of Object.entries(prod.values))
    values[toStaging(name)] =
      name.endsWith("-key") || name.includes("signing") || name.endsWith("-id")
        ? value
        : toStaging(value);
  // Staging-only shape: no LB/IAP public entry, no per-console OAuth clients,
  // computed IAP audiences, and optional authenticated smoke fixtures.
  vars.STAGING_GCP_PROJECT_NUMBER = PROJECT_NUMBER;
  vars.STAGING_IAP_CLIENT_ID = "staging-api-audience";
  vars.STAGING_IAP_EXPECTED_AUDIENCE = `/projects/${PROJECT_NUMBER}/locations/us-central1/services/drts-staging-platform-admin-web`;
  delete vars.STAGING_BANK_IAP_AUDIENCE;
  delete vars.STAGING_AGENCY_PORTAL_ALLOW_UNAUTHENTICATED;
  delete vars.STAGING_RELEASE_SMOKE_CONFIG_JSON;
  delete vars.STAGING_GOOGLE_OAUTH_CLIENT_ID;
  delete vars.STAGING_GOOGLE_OAUTH_CLIENT_SECRET_SECRET;
  delete vars.STAGING_OAUTH_REDIRECT_ALLOWLIST;
  for (const [, key] of TOPOLOGY) delete vars[`STAGING_${key}_IAP_CLIENT_ID`];
  const referralHost = new URL(vars.STAGING_REFERRAL_EMBED_ORIGIN).host;
  vars.STAGING_REFERRAL_EMBED_ALLOWED_HOSTS = `${referralHost} partner-embed.drts.invalid`;
  vars.STAGING_PUBLIC_ENTRY_CONFIG_JSON = JSON.stringify({
    "passenger-app-web": { mode: "run-app-public", expectedProviders: [] },
    "referral-embed-web": {
      mode: "run-app-public",
      entrySlug: "entry-fixture",
      entryHost: referralHost,
    },
  });
  // The runtime registry entry must accept the api audience BFFs mint.
  const registry = "drts-staging-workload-identity-google-service-principals";
  values[registry] = JSON.stringify([
    {
      ...JSON.parse(values[registry])[0],
      allowedTokenAudiences: [vars.STAGING_IAP_CLIENT_ID],
    },
  ]);
  const calls = [];
  const policyRead = (args) => {
    if (args[2] === "get-iam-policy")
      return JSON.stringify({
        bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }],
      });
    if (args[2] === "describe")
      return JSON.stringify({
        metadata: {
          name: args[3],
          annotations: { "run.googleapis.com/ingress": "all" },
        },
      });
    throw new Error(`unexpected staging policy read ${args.join(" ")}`);
  };
  const cloud = {
    publicEntryRead(args) {
      calls.push(["public-policy", ...args]);
      return policyRead(args);
    },
    checkActAs(runtime, project) {
      calls.push(["actAs", runtime, project]);
    },
    readSecret(name, project) {
      calls.push(["read", name, project]);
      return { version: "7", value: values[name] ?? STRONG };
    },
    checkMap() {
      calls.push(["map-provider"]);
    },
  };
  return {
    vars,
    values,
    cloud,
    calls,
    policyRead,
    smoke: prod.smoke,
    headers: prod.headers,
  };
}
// Opt into the production smoke contract with staging programmatic IAP clients.
function withSmoke(f) {
  f.vars.STAGING_RELEASE_SMOKE_CONFIG_JSON = JSON.stringify(f.smoke);
  for (const id of IAP_IDS) {
    const key = TOPOLOGY.find(([topologyId]) => topologyId === id)[1];
    f.vars[`STAGING_${key}_IAP_CLIENT_ID`] = `${id}-programmatic-client`;
  }
  f.values["drts-staging-release-smoke-headers"] = JSON.stringify(f.headers);
  return f;
}
module.exports = {
  fixture,
  withSmoke,
  SHA,
  TAG,
  DEPLOYER,
  PROJECT_NUMBER,
  IAP_IDS,
  PUBLIC_IDS,
  IAP_EMAILS,
};
