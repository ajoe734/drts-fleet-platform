/* eslint-disable @typescript-eslint/no-require-imports -- executable CommonJS deployment rail */
const { publicEntryConfig } = require("./public-entry.cjs");
const { artifactConfig } = require("./artifact-config.cjs");
const { driverOnboardingConfig } = require("./driver-onboarding.cjs");
// This is the configuration/argument builder used by deploy-prod.yml.
// It performs no cloud calls. Plans contain names and pinned versions, never values.
const TOPOLOGY = [
  ["api", "API", 3001, "/api/identity/context"],
  [
    "platform-admin-web",
    "PLATFORM_ADMIN",
    3002,
    "/control-plane-proxy/identity/context",
  ],
  [
    "ops-console-web",
    "OPS_CONSOLE",
    3003,
    "/control-plane-proxy/identity/context",
  ],
  [
    "fleet-partner-portal-web",
    "FLEET_PARTNER_PORTAL",
    3007,
    "/control-plane-proxy/identity/context",
  ],
  [
    "tenant-console-web",
    "TENANT_CONSOLE",
    3004,
    "/control-plane-proxy/identity/context",
  ],
  ["bank-console-web", "BANK_CONSOLE", 3008, "/api/statements/"],
  ["referral-embed-web", "REFERRAL_EMBED", 3014, "/api/referral/active"],
  [
    "enterprise-dispatch-web",
    "ENTERPRISE_DISPATCH",
    3010,
    "/control-plane-proxy/tenant/bookings",
  ],
  [
    "channel-partner-portal-web",
    "CHANNEL_PARTNER_PORTAL",
    3013,
    "/control-plane-proxy/identity/context",
  ],
  ["passenger-app-web", "PASSENGER_APP", 3009, "/api/passenger-app/me"],
  ["agency-portal-web", "AGENCY_PORTAL", 3012, "/api/auth/session"],
];
const AUTH_FIELDS = [
  "AUTH_MODE",
  "JWT_ISSUER",
  "JWT_AUDIENCE",
  "JWT_ALGORITHMS",
  "OIDC_ISSUER",
  "OIDC_CLIENT_ID",
  "OIDC_TOKEN_ENDPOINT",
  "OIDC_AUTHORIZATION_ENDPOINT",
  "WORKLOAD_IDENTITY_ISSUER",
  "WORKLOAD_IDENTITY_AUDIENCE",
  "WORKLOAD_IDENTITY_JWT_ALGORITHMS",
];
const OPTIONAL_API_FIELDS = [
  "TENANT_OIDC_ISSUER",
  "TENANT_OIDC_AUDIENCE",
  "OIDC_JWKS_URI",
  "OIDC_USERINFO_ENDPOINT",
  "PSP_PROVIDER",
  "PSP_MERCHANT_ID",
  "PSP_SANDBOX",
  "PSP_RETURN_URL",
  "PSP_ORDER_RESULT_URL",
  "PSP_BINDING_AUTH_AMOUNT_TWD",
  "PAX_PAYMENT_CAPTURE_ENABLED",
  "PAX_PAYMENT_CAPTURE_POLICY",
  "PAX_PAYMENT_RECOVERY_NOTICE_EXPIRES_AT",
  "PASSENGER_OTP_IP_HOURLY_LIMIT",
  "PASSENGER_OTP_TRUSTED_PROXY_HOPS",
  "MITAKE_HTTP_TIMEOUT_MS",
  "TWILIO_HTTP_TIMEOUT_MS",
  "TWILIO_STATUS_CALLBACK_URL",
  "NOTIFICATION_FROM_EMAIL",
  "REMOTE_SMTP_HOST",
  "REMOTE_SMTP_PORT",
  "REMOTE_SMTP_FROM_EMAIL",
  "REMOTE_SMTP_RECIPIENT_ALLOWLIST",
  "NOTIFICATION_OUTBOX_TYPE",
  "OAUTH_REDIRECT_ALLOWLIST",
  "FACEBOOK_APP_ID",
  "GOOGLE_OAUTH_CLIENT_ID",
  "LINE_CHANNEL_ID",
  "FACEBOOK_DATA_DELETION_STATUS_ORIGIN",
  "AUTH_REQUIRE_ORDINARY_LOGIN_MFA",
];
const API_SECRETS = {
  DATABASE_URL: "db-url",
  API_KEY_SALT: "api-key-salt",
  JWT_SECRET: "jwt-secret",
  COOKIE_SECRET: "cookie-secret",
  CSRF_SECRET: "csrf-secret",
  CONTROLLED_DOWNLOAD_SIGNING_SECRET: "controlled-download-signing-secret",
  PASSENGER_SUBJECT_PEPPER: "passenger-subject-pepper",
  PASSENGER_RIDE_TOKEN_PEPPER: "passenger-ride-token-pepper",
  WORKLOAD_IDENTITY_JWT_SECRET_OR_PUBLIC_KEY:
    "workload-identity-jwt-public-key",
  WORKLOAD_IDENTITY_SERVICE_PRINCIPALS: "workload-identity-service-principals",
  WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS:
    "workload-identity-google-service-principals",
};
const OPTIONAL_SECRET_FIELDS = [
  "TENANT_OIDC_JWT_PUBLIC_KEY",
  "OIDC_CLIENT_SECRET",
  "PASSENGER_OTP_PEPPER",
  "PSP_API_KEY",
  "PSP_HASH_KEY",
  "PSP_HASH_IV",
  "MITAKE_USERNAME",
  "MITAKE_PASSWORD",
  "MITAKE_API_URL",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_API_KEY_SID",
  "TWILIO_API_KEY_SECRET",
  "TWILIO_FROM_NUMBER",
  "MITAKE_USERNAME",
  "MITAKE_PASSWORD",
  "MITAKE_API_URL",
  "PSP_TOKEN_ENCRYPTION_KEY_NAME",
  "REMOTE_SMTP_USERNAME",
  "REMOTE_SMTP_PASSWORD",
  "FACEBOOK_APP_SECRET",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "LINE_CHANNEL_SECRET",
];
// Release tiers share this builder and runtime contract. Each tier reads only
// its own variable prefix; production stays the default when none is named.
const TIERS = Object.freeze({ production: "PROD", staging: "STAGING" });
// Staging phase 1 has no load balancer or custom domains. Hosts that rely on
// an identity-aware front door use Cloud Run direct IAP: the employee
// consoles, and the channel partner portal, whose BFF injects partner identity
// without any user login of its own. The remaining web hosts authenticate
// their own users (or are anonymous by design: passenger, referral), and the
// api remains a private Cloud Run IAM target.
const STAGING_IAP_IDS = Object.freeze([
  "platform-admin-web",
  "ops-console-web",
  "bank-console-web",
  "channel-partner-portal-web",
]);
// Consoles that verify the IAP assertion themselves (control-plane-auth reads
// IAP_EXPECTED_AUDIENCE/ISSUER and CONTROL_PLANE_IAP_ENABLED). The bank reads
// BANK_IAP_AUDIENCE; the channel partner portal reads no IAP setting.
const STAGING_IAP_ASSERTION_VERIFIERS = Object.freeze([
  "platform-admin-web",
  "ops-console-web",
]);
// IAP hosts whose BFF forwards x-goog-iap-jwt-assertion to the api (the
// control-plane-auth workforce consoles). Without IAP of its own, the staging
// api must accept each of their audiences. The bank and channel partner BFFs
// never forward an assertion: the api would treat it as a workforce login.
const STAGING_API_ASSERTION_FORWARDERS = Object.freeze([
  "platform-admin-web",
  "ops-console-web",
]);
function reject(name) {
  throw new Error(`Missing or invalid production configuration: ${name}`);
}
function tierPrefix(tier) {
  if (!Object.prototype.hasOwnProperty.call(TIERS, tier))
    reject("RAIL_TIER (production or staging)");
  return TIERS[tier];
}
// CLI entry points pass process.env.RAIL_TIER. Unset means production; any
// other value, including an empty string, fails closed.
function railTier(value) {
  if (value === undefined) return "production";
  tierPrefix(value);
  return value;
}
function railFiles(tier) {
  tierPrefix(tier);
  return {
    plan: `${tier}-plan.json`,
    images: `${tier}-images`,
    evidence: `${tier}-evidence.json`,
  };
}
// Staging IAP accessors come from a GitHub secret (Actions logs of this
// public repository print variables). Never echo a value in a rejection.
function iapAuthorizedMembers(raw) {
  const control =
    "STAGING_IAP_AUTHORIZED_EMAILS (semicolon-separated email addresses; values withheld)";
  const emails = String(raw ?? "")
    .split(";")
    .map((email) => email.trim())
    .filter(Boolean);
  if (
    !emails.length ||
    emails.some(
      (email) =>
        email.length > 254 ||
        !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(email),
    ) ||
    new Set(emails.map((email) => email.toLowerCase())).size !== emails.length
  )
    reject(control);
  return emails.map((email) => `user:${email}`);
}
function https(value, name, originOnly = false) {
  try {
    const u = new URL(value);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      /localhost|127\.0\.0\.1|placeholder|example\.com/.test(u.hostname) ||
      (originOnly && u.origin !== value)
    )
      reject(name);
    return value;
  } catch {
    reject(name);
  }
}
function json(value, name) {
  try {
    return JSON.parse(value);
  } catch {
    reject(name);
  }
}
function buildPlan(vars, sha, tag, deployer, tier = "production") {
  const P = tierPrefix(tier);
  const staging = tier === "staging";
  const environmentName = staging ? "staging" : "production";
  if (!/^[a-f0-9]{40}$/.test(sha)) reject("source SHA");
  if (!/^prod\/v\d{4}\.\d{2}\.\d{2}\.\d+$/.test(tag)) reject("prod/v tag");
  for (const key of [
    "PRODUCT_WEB_ALLOW_UNAUTHENTICATED",
    "ALLOW_INSECURE_DEV_AUTH",
    "DRTS_DEV_MFA_WAIVED",
    "OIDC_MOCK_MODE",
    "WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED",
    "BANK_CONSOLE_DEMO_LOGIN",
    "REFERRAL_EMBED_DEMO",
  ].map((field) => `${P}_${field}`))
    if (vars[key] && vars[key] !== "false") reject(key);
  if (staging && vars.STAGING_IAP_AUTHORIZED_EMAILS !== undefined)
    reject(
      "STAGING_IAP_AUTHORIZED_EMAILS must be a GitHub environment secret, not a variable",
    );
  // Staging must never address production resources, even by a copied value.
  if (
    staging &&
    vars.PROD_GCP_PROJECT_ID !== undefined &&
    vars.STAGING_GCP_PROJECT_ID?.trim() === vars.PROD_GCP_PROJECT_ID.trim()
  )
    reject("STAGING_GCP_PROJECT_ID (must differ from PROD_GCP_PROJECT_ID)");
  const need = (key) => {
    const value = vars[key]?.trim();
    if (
      !value ||
      value.includes("\0") ||
      (!key.endsWith("_JSON") && /[\r\n]/.test(value))
    )
      reject(key);
    return value;
  };
  const project = need(`${P}_GCP_PROJECT_ID`),
    region = need(`${P}_GCP_REGION`);
  const runtime = need(`${P}_GCP_RUNTIME_SERVICE_ACCOUNT`);
  if (
    staging &&
    (project.startsWith("drts-prod") ||
      /@drts-prod[a-z0-9-]*\.iam\.gserviceaccount\.com$/.test(runtime) ||
      (vars.PROD_GCP_PROJECT_ID !== undefined &&
        runtime.endsWith(
          `@${vars.PROD_GCP_PROJECT_ID.trim()}.iam.gserviceaccount.com`,
        )))
  )
    reject(
      "STAGING_GCP_PROJECT_ID/STAGING_GCP_RUNTIME_SERVICE_ACCOUNT (production project)",
    );
  if (
    !deployer ||
    deployer === runtime ||
    !runtime.endsWith(`@${project}.iam.gserviceaccount.com`)
  )
    reject("separate runtime/deployer identities");
  if (
    !/^[a-z][a-z0-9-]{4,62}$/.test(project) ||
    !/^[a-z]+-[a-z]+[0-9]$/.test(region)
  )
    reject(`${P}_GCP_PROJECT_ID/${P}_GCP_REGION`);
  const registry =
    vars[`${P}_ARTIFACT_REGISTRY`] ||
    `${vars[`${P}_ARTIFACT_REGION`] || region}-docker.pkg.dev/${vars[`${P}_ARTIFACT_PROJECT_ID`] || project}/${vars[`${P}_ARTIFACT_REPOSITORY`] || "drts"}`;
  if (!/^[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9_-]+$/.test(registry))
    reject(`${P}_ARTIFACT_REGISTRY`);
  const cloudsql = need(`${P}_GCP_CLOUDSQL_INSTANCE`);
  if (
    !cloudsql.startsWith(`${project}:${region}:`) ||
    cloudsql.split(":").length !== 3
  )
    reject(`${P}_GCP_CLOUDSQL_INSTANCE`);
  // Optional fixed outbound IP for the api: Direct VPC egress into this
  // tier's subnet, whose Cloud NAT owns one reserved address. Providers that
  // allowlist caller IPs (Mitake SMS) need it. Short names only, so they
  // resolve inside this tier's project; set both or neither.
  const egressNetwork = vars[`${P}_GCP_EGRESS_NETWORK`]?.trim() || "";
  const egressSubnet = vars[`${P}_GCP_EGRESS_SUBNET`]?.trim() || "";
  if (Boolean(egressNetwork) !== Boolean(egressSubnet))
    reject(
      `${P}_GCP_EGRESS_NETWORK/${P}_GCP_EGRESS_SUBNET (set both or neither)`,
    );
  const gceName = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
  if (
    egressNetwork &&
    (!gceName.test(egressNetwork) || !gceName.test(egressSubnet))
  )
    reject(`${P}_GCP_EGRESS_NETWORK/${P}_GCP_EGRESS_SUBNET`);
  if (
    staging &&
    (egressNetwork.startsWith("drts-prod") ||
      egressSubnet.startsWith("drts-prod"))
  )
    reject(
      "STAGING_GCP_EGRESS_NETWORK/STAGING_GCP_EGRESS_SUBNET (production network)",
    );
  const egress = egressNetwork
    ? { network: egressNetwork, subnet: egressSubnet }
    : null;
  const prefix =
    vars[`${P}_SECRET_PREFIX`] || (staging ? "drts-staging" : "drts-prod");
  if (!/^[a-zA-Z0-9_-]+$/.test(prefix)) reject(`${P}_SECRET_PREFIX`);
  if (staging && prefix.startsWith("drts-prod"))
    reject("STAGING_SECRET_PREFIX (production secret prefix)");
  const apiOrigin = https(
    need(`${P}_CONTROL_PLANE_API_ORIGIN`),
    `${P}_CONTROL_PLANE_API_ORIGIN`,
    true,
  );
  const audience = need(`${P}_IAP_CLIENT_ID`);
  const projectNumber = staging ? need("STAGING_GCP_PROJECT_NUMBER") : null;
  if (staging && !/^[1-9][0-9]{5,19}$/.test(projectNumber))
    reject("STAGING_GCP_PROJECT_NUMBER (digits only)");
  // Cloud Run direct IAP signs this exact per-service resource audience.
  const runIapAudience = (name) =>
    `/projects/${projectNumber}/locations/${region}/services/${name}`;
  // Production names its api assertion audience. Staging derives the list of
  // every forwarding console's own audience; the api matches any one exactly.
  const derivedAssertionAudience = staging
    ? TOPOLOGY.filter(([id]) => STAGING_API_ASSERTION_FORWARDERS.includes(id))
        .map(([, key]) => runIapAudience(need(`STAGING_GCP_${key}_SERVICE`)))
        .join(",")
    : null;
  if (
    staging &&
    vars.STAGING_IAP_EXPECTED_AUDIENCE !== undefined &&
    vars.STAGING_IAP_EXPECTED_AUDIENCE.trim() !== derivedAssertionAudience
  )
    reject(
      "STAGING_IAP_EXPECTED_AUDIENCE (must be absent or equal the derived console audience list)",
    );
  const assertionAudience = staging
    ? derivedAssertionAudience
    : need(`${P}_IAP_EXPECTED_AUDIENCE`);
  if (assertionAudience === audience || assertionAudience === "*")
    reject(
      `${P}_IAP_EXPECTED_AUDIENCE (IAP assertion resource audience, separate from OAuth client ID)`,
    );
  if (audience === "*" || /\s/.test(audience)) reject(`${P}_IAP_CLIENT_ID`);
  // Staging's private api has no IAP. Cloud Run IAM accepts the BFF ID token
  // only through an exact custom audience, which gcloud takes as a list.
  if (staging && audience.includes(",")) reject("STAGING_IAP_CLIENT_ID");
  const apiEnv = {
    NODE_ENV: "production",
    APP_ENV: environmentName,
    DRTS_ENV: environmentName,
    API_PORT: "3001",
    DRTS_CANDIDATE_SHA: sha,
    SESSION_STORE_TYPE: "durable",
    AUDIT_STORE_TYPE: "durable",
    OIDC_ENABLED: "true",
    OIDC_MOCK_MODE: "false",
    STRICT_IAP_MODE: "true",
    IAP_EXPECTED_AUDIENCE: assertionAudience,
    IAP_EXPECTED_ISSUER: "https://cloud.google.com/iap",
  };
  for (const field of AUTH_FIELDS) apiEnv[field] = need(`${P}_${field}`);
  for (const field of [
    "JWT_ISSUER",
    "OIDC_ISSUER",
    "OIDC_TOKEN_ENDPOINT",
    "OIDC_AUTHORIZATION_ENDPOINT",
    "WORKLOAD_IDENTITY_ISSUER",
  ])
    https(apiEnv[field], `${P}_${field}`);
  for (const field of ["JWT_AUDIENCE", "WORKLOAD_IDENTITY_AUDIENCE"])
    if (["*", "all"].includes(apiEnv[field].toLowerCase()))
      reject(`${P}_${field}`);
  if (apiEnv.AUTH_MODE !== "production") reject(`${P}_AUTH_MODE`);
  // Current web authorities use the shared JWT_SECRET contract. Do not silently
  // select a different signing family that these callers cannot verify.
  if (apiEnv.JWT_ALGORITHMS !== "HS256")
    reject(`${P}_JWT_ALGORITHMS (supported rail: HS256)`);
  for (const field of OPTIONAL_API_FIELDS)
    if (vars[`${P}_${field}`]) apiEnv[field] = vars[`${P}_${field}`];
  const secretNames = Object.fromEntries(
    Object.entries(API_SECRETS).map(([key, suffix]) => [
      key,
      `${prefix}-${suffix}`,
    ]),
  );
  for (const field of OPTIONAL_SECRET_FIELDS)
    if (vars[`${P}_${field}_SECRET`]) {
      const name = vars[`${P}_${field}_SECRET`];
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) reject(`${P}_${field}_SECRET`);
      secretNames[field] = name;
    }
  if (
    Boolean(secretNames.MITAKE_USERNAME) !==
      Boolean(secretNames.MITAKE_PASSWORD) ||
    ((secretNames.MITAKE_API_URL || apiEnv.MITAKE_HTTP_TIMEOUT_MS) &&
      !secretNames.MITAKE_USERNAME)
  )
    reject(
      `${P}_MITAKE_USERNAME_SECRET/${P}_MITAKE_PASSWORD_SECRET (set both Mitake credential secrets)`,
    );
  // Password login (Argon2id pepper + TOTP envelope-encryption key) is
  // all-or-nothing (PWD-LOGIN-010, SA/SD portal-password-login-20261113
  // §10). Existence is checked by the workflow (a cloud call, which this
  // function never performs) before this runs; PROD_PASSWORD_LOGIN_SECRETS_PRESENT
  // only carries that already-established fact. When present, the two
  // secrets join the api service's secret set below and are frozen to
  // enabled numeric versions by the same preflight.cjs loop that freezes
  // every other service secret -- never a separate :latest mount.
  // PROD_PASSWORD_LOGIN_ENABLED is a distinct rollout input for staged
  // deploys (backend support first, frontend entry later): it never
  // substitutes for the all-or-nothing secret presence above, and it can
  // stay false while both secrets exist, so disabling it only hides the
  // entry/blocks new password creation without breaking existing logins.
  // Staging reads the same inputs under its STAGING_ prefix.
  const passwordLoginSecretsPresent =
    vars[`${P}_PASSWORD_LOGIN_SECRETS_PRESENT`] === "true";
  const passwordLoginEnabled =
    passwordLoginSecretsPresent &&
    (vars[`${P}_PASSWORD_LOGIN_ENABLED`] || "false") === "true";
  if (passwordLoginSecretsPresent)
    Object.assign(secretNames, {
      PASSWORD_PEPPER_SECRETS_JSON: `${prefix}-password-pepper`,
      TOTP_ENCRYPTION_KEYS_JSON: `${prefix}-totp-encryption-key`,
    });
  apiEnv.PASSWORD_LOGIN_ENABLED = String(passwordLoginEnabled);
  if (passwordLoginSecretsPresent)
    apiEnv.PASSWORD_PEPPER_CURRENT_VERSION = need(
      `${P}_PASSWORD_PEPPER_CURRENT_VERSION`,
    );
  driverOnboardingConfig(vars, apiEnv, secretNames, prefix, need, reject, P);
  artifactConfig(vars, apiEnv, secretNames, need, reject, https, P);
  const backend = need(`${P}_MAP_PROVIDER_BACKEND`);
  if (!["mock", "google"].includes(backend))
    reject(`${P}_MAP_PROVIDER_BACKEND`);
  Object.assign(apiEnv, {
    MAP_PROVIDER_BACKEND: backend,
    MAP_PROVIDER_MODE: backend === "google" ? "external" : "mock",
    MAP_PROVIDER_NAME: backend === "google" ? "google" : "mock",
  });
  if (backend === "google") {
    for (const field of [
      "MAP_PROVIDER_ALLOWED_ORIGINS",
      "MAP_PROVIDER_MONTHLY_BUDGET_USD",
      "MAP_PROVIDER_BUDGET_ALERT_PCT",
    ])
      apiEnv[field] = need(`${P}_${field}`);
    if (
      !apiEnv.MAP_PROVIDER_BUDGET_ALERT_PCT.split(";").every(
        (v) => Number(v) > 0 && Number(v) <= 100,
      )
    )
      reject(`${P}_MAP_PROVIDER_BUDGET_ALERT_PCT`);
    if (!(Number(apiEnv.MAP_PROVIDER_MONTHLY_BUDGET_USD) > 0))
      reject(`${P}_MAP_PROVIDER_MONTHLY_BUDGET_USD`);
    for (const o of apiEnv.MAP_PROVIDER_ALLOWED_ORIGINS.split(/[;,]/))
      https(o, `${P}_MAP_PROVIDER_ALLOWED_ORIGINS`, true);
    Object.assign(secretNames, {
      GOOGLE_MAPS_GEOCODING_API_KEY: `${prefix}-google-maps-geocoding-api-key`,
      GOOGLE_MAPS_ROUTES_API_KEY: `${prefix}-google-maps-routes-api-key`,
    });
  } else {
    const tile = need(`${P}_MAP_TILE_URL_TEMPLATE`);
    if (
      !tile.startsWith("https://") ||
      !["{x}", "{y}", "{z}"].every((t) => tile.includes(t))
    )
      reject(`${P}_MAP_TILE_URL_TEMPLATE`);
  }
  // Staging may run without authenticated smoke fixtures; verify then uses
  // anonymous boundary checks only. Once supplied, the production contract
  // below applies unchanged.
  const smokeKey = `${P}_RELEASE_SMOKE_CONFIG_JSON`;
  const smokeAbsent = staging && vars[smokeKey] === undefined;
  const smoke = smokeAbsent ? null : json(need(smokeKey), smokeKey);
  if (
    !smokeAbsent &&
    (!smoke || typeof smoke !== "object" || Array.isArray(smoke))
  )
    reject(smokeKey);
  const publicEntries = publicEntryConfig(
    vars[`${P}_PUBLIC_ENTRY_CONFIG_JSON`],
    tier,
  );
  for (const provider of publicEntries["passenger-app-web"].expectedProviders) {
    const fields = {
      google: ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET_SECRET"],
      facebook: ["FACEBOOK_APP_ID", "FACEBOOK_APP_SECRET_SECRET"],
      line: ["LINE_CHANNEL_ID", "LINE_CHANNEL_SECRET_SECRET"],
      email: [
        "PASSENGER_OTP_PEPPER_SECRET",
        "NOTIFICATION_FROM_EMAIL",
        "REMOTE_SMTP_HOST",
        "REMOTE_SMTP_USERNAME_SECRET",
        "REMOTE_SMTP_PASSWORD_SECRET",
        "NOTIFICATION_OUTBOX_TYPE",
      ],
      phone: ["PASSENGER_OTP_PEPPER_SECRET"],
    }[provider];
    for (const field of fields) need(`${P}_${field}`);
    if (
      provider === "email" &&
      vars[`${P}_NOTIFICATION_OUTBOX_TYPE`] !== "postgres"
    )
      reject(
        `F-PUBLIC-ENTRY deployment blocker: ${P}_NOTIFICATION_OUTBOX_TYPE=postgres required for ${environmentName} email OTP delivery`,
      );
    if (["google", "facebook", "line"].includes(provider)) {
      const callback = `${need(`${P}_PASSENGER_APP_ORIGIN`)}/auth/callback/${provider}`;
      if (
        !need(`${P}_OAUTH_REDIRECT_ALLOWLIST`)
          .split(",")
          .map((v) => v.trim())
          .includes(callback)
      )
        reject(
          `F-PUBLIC-ENTRY deployment blocker: ${P}_OAUTH_REDIRECT_ALLOWLIST (${provider} passenger callback)`,
        );
    }
  }
  const services = TOPOLOGY.map(([id, key, port, route]) => {
    const name = need(`${P}_GCP_${key}_SERVICE`);
    if (
      !/^[a-z][a-z0-9-]{0,62}$/.test(name) ||
      /partner-booking|passenger-web|concierge|assisted-entry/.test(name)
    )
      reject(`${P}_GCP_${key}_SERVICE`);
    const origin =
      id === "api"
        ? apiOrigin
        : https(need(`${P}_${key}_ORIGIN`), `${P}_${key}_ORIGIN`, true);
    const publicEntry = publicEntries[id];
    // Staging front door: "iap" consoles, "private" api, "public" app-auth hosts.
    const access = !staging
      ? undefined
      : id === "api"
        ? "private"
        : STAGING_IAP_IDS.includes(id)
          ? "iap"
          : "public";
    let transportAudience;
    if (!staging)
      transportAudience = publicEntry
        ? null
        : id === "api"
          ? audience
          : id === "agency-portal-web"
            ? null
            : need(`${P}_${key}_IAP_CLIENT_ID`);
    else if (access === "private") transportAudience = audience;
    else if (access === "public") transportAudience = null;
    else {
      // Only authenticated smoke needs a programmatic IAP client audience.
      const field = `STAGING_${key}_IAP_CLIENT_ID`;
      transportAudience =
        vars[field] !== undefined || smoke ? need(field) : null;
      if (
        transportAudience !== null &&
        (transportAudience === "*" || /\s/.test(transportAudience))
      )
        reject(field);
    }
    if (
      !staging &&
      !publicEntry &&
      (transportAudience === "*" || /\s/.test(transportAudience))
    )
      reject(`${P}_${key}_IAP_CLIENT_ID`);
    const exposureKey = `${P}_${key}_ALLOW_UNAUTHENTICATED`;
    const exposure = staging
      ? vars[exposureKey] || (access === "public" ? "true" : "false")
      : vars[exposureKey] || "false";
    if (staging) {
      if (exposure !== (access === "public" ? "true" : "false"))
        reject(
          `${exposureKey} (staging ${access} service exposure is fixed by the rail)`,
        );
    } else if (
      id === "agency-portal-web"
        ? !["false", "true"].includes(exposure)
        : exposure !== "false"
    )
      reject(
        `${P}_${key}_ALLOW_UNAUTHENTICATED (private backend; public entry requires verified LB policy)`,
      );
    const probe = smoke ? smoke[id] : null;
    if (smoke) {
      if (
        !probe ||
        typeof probe.path !== "string" ||
        (id === "bank-console-web"
          ? !/^\/api\/statements\/[0-9]{4}-[0-9]{2}\/export$/.test(probe.path)
          : probe.path !== route) ||
        !probe.expect ||
        typeof probe.expect !== "object" ||
        Array.isArray(probe.expect) ||
        !Object.keys(probe.expect).length ||
        Object.values(probe.expect).some(
          (v) => !["string", "number", "boolean"].includes(typeof v),
        )
      )
        reject(`${smokeKey}.${id}`);
      if (
        id === "bank-console-web" &&
        (typeof probe.expect.Period !== "string" ||
          typeof probe.expect.StatementNo !== "string" ||
          probe.path !== `/api/statements/${probe.expect.Period}/export` ||
          Object.keys(probe.expect).length !== 2)
      )
        reject(`${smokeKey}.bank-console-web CSV fixture`);
      if (
        id === "agency-portal-web" &&
        (probe.expect["data.active"] !== true ||
          probe.expect["data.identity.realm"] !== "agency" ||
          probe.expect["data.identity.actor_type"] !== "agency_user" ||
          typeof probe.expect["data.identity.agency_id"] !== "string" ||
          !probe.expect["data.identity.agency_id"].trim())
      )
        reject(
          `${smokeKey}.agency-portal-web authenticated agency session predicate`,
        );
      if (
        route.endsWith("identity/context") &&
        (typeof probe.expect["data.principalId"] !== "string" ||
          !probe.expect["data.principalId"].trim() ||
          probe.expect["data.authMode"] !== "jwt_bearer")
      )
        reject(`${smokeKey}.${id} authenticated principal predicate`);
    }
    let env = {
      NODE_ENV: "production",
      DRTS_ENV: environmentName,
      ...(staging ? { APP_ENV: environmentName } : {}),
      DRTS_CANDIDATE_SHA: sha,
      JWT_ISSUER: apiEnv.JWT_ISSUER,
      JWT_AUDIENCE: apiEnv.JWT_AUDIENCE,
      DRTS_API_URL: apiOrigin,
      DRTS_API_AUTH_AUDIENCE: audience,
      NEXT_PUBLIC_API_URL: "/control-plane-proxy",
    };
    let secrets = { JWT_SECRET: `${prefix}-jwt-secret` };
    if (id === "api") {
      env = apiEnv;
      secrets = secretNames;
    }
    if (staging && STAGING_IAP_ASSERTION_VERIFIERS.includes(id))
      Object.assign(env, {
        IAP_EXPECTED_AUDIENCE: runIapAudience(name),
        IAP_EXPECTED_ISSUER: "https://cloud.google.com/iap",
        CONTROL_PLANE_IAP_ENABLED: "true",
      });
    if (
      [
        "tenant-console-web",
        "enterprise-dispatch-web",
        "agency-portal-web",
      ].includes(id)
    )
      secrets.BFF_STATE_SECRET = `${prefix}-bff-state-secret`;
    if (id === "tenant-console-web")
      Object.assign(env, {
        NEXT_PUBLIC_PLATFORM_ADMIN_ORIGIN: need(`${P}_PLATFORM_ADMIN_ORIGIN`),
        NEXT_PUBLIC_OPS_CONSOLE_ORIGIN: need(`${P}_OPS_CONSOLE_ORIGIN`),
      });
    if (id === "fleet-partner-portal-web")
      env.DRTS_FLEET_PARTNER_ID = need(`${P}_DRTS_FLEET_PARTNER_ID`);
    if (id === "channel-partner-portal-web") {
      for (const field of [
        "DRTS_PARTNER_ID",
        "DRTS_TENANT_ID",
        "DRTS_PARTNER_PROGRAM_ID",
        "DRTS_PARTNER_ENTRY_SLUG",
      ])
        env[field] = need(`${P}_${field}`);
      if (
        env.DRTS_PARTNER_ID === "partner-referral-demo-001" ||
        env.DRTS_PARTNER_ENTRY_SLUG === "referral-demo-community"
      )
        reject(`${environmentName} channel partner identity`);
    }
    if (id === "enterprise-dispatch-web") {
      env.DRTS_ENTERPRISE_DISPATCH_TENANT_ID = need(
        `${P}_DRTS_ENTERPRISE_DISPATCH_TENANT_ID`,
      );
      env.DRTS_ENTERPRISE_DISPATCH_ACTOR_ID = need(
        `${P}_DRTS_ENTERPRISE_DISPATCH_ACTOR_ID`,
      );
    }
    if (id === "bank-console-web") {
      Object.assign(secrets, {
        BANK_SESSION_SECRET: `${prefix}-bank-session-secret`,
        BANK_IAP_JWT_SECRET: `${prefix}-bank-iap-jwt-public-key`,
        BANK_ARTIFACT_SIGNING_PRIVATE_KEY: `${prefix}-bank-artifact-signing-private-key`,
        BANK_ARTIFACT_SIGNING_PUBLIC_KEY: `${prefix}-bank-artifact-signing-public-key`,
        BANK_ARTIFACT_SIGNING_KEY_ID: `${prefix}-bank-artifact-signing-key-id`,
      });
      // Staging derives the Cloud Run IAP audience; a stale override fails.
      const bankAudience = staging ? runIapAudience(name) : null;
      if (
        staging &&
        vars.STAGING_BANK_IAP_AUDIENCE !== undefined &&
        vars.STAGING_BANK_IAP_AUDIENCE.trim() !== bankAudience
      )
        reject(
          "STAGING_BANK_IAP_AUDIENCE (must be absent or equal the computed Cloud Run IAP audience)",
        );
      Object.assign(env, {
        BANK_IAP_AUDIENCE: staging
          ? bankAudience
          : need(`${P}_BANK_IAP_AUDIENCE`),
        BANK_IAP_ISSUER: "https://cloud.google.com/iap",
        BANK_CONSOLE_DEMO_LOGIN: "false",
      });
      if (
        env.BANK_IAP_AUDIENCE === transportAudience ||
        env.BANK_IAP_AUDIENCE === "*"
      )
        reject(`${P}_BANK_IAP_AUDIENCE (IAP assertion resource audience)`);
    }
    if (id === "referral-embed-web") {
      secrets.REFERRAL_EMBED_SESSION_SECRET = `${prefix}-referral-embed-session-secret`;
      env.REFERRAL_EMBED_ALLOWED_HOSTS = need(
        `${P}_REFERRAL_EMBED_ALLOWED_HOSTS`,
      );
      if (
        !env.REFERRAL_EMBED_ALLOWED_HOSTS.split(/\s+/).every(
          (h) => /^[a-z0-9.-]+$/.test(h) && !h.includes("*"),
        )
      )
        reject(`${P}_REFERRAL_EMBED_ALLOWED_HOSTS`);
      if (
        !env.REFERRAL_EMBED_ALLOWED_HOSTS.split(/\s+/).includes(
          publicEntry.entryHost,
        )
      )
        reject(
          `${P}_PUBLIC_ENTRY_CONFIG_JSON.referral-embed-web.entryHost allowlist`,
        );
      // Without a custom domain the canonical entry is the service origin.
      if (staging && new URL(origin).host !== publicEntry.entryHost)
        reject(
          "STAGING_PUBLIC_ENTRY_CONFIG_JSON.referral-embed-web.entryHost (host of STAGING_REFERRAL_EMBED_ORIGIN)",
        );
      env.REFERRAL_EMBED_DEMO = "false";
    }
    if (id === "ops-console-web") {
      Object.assign(env, {
        MAP_PROVIDER_MODE: apiEnv.MAP_PROVIDER_MODE,
        MAP_PROVIDER_NAME: apiEnv.MAP_PROVIDER_NAME,
      });
      if (backend === "google") {
        secrets.GOOGLE_MAPS_BROWSER_KEY = `${prefix}-google-maps-browser-key`;
        env.MAP_PROVIDER_ALLOWED_ORIGINS = apiEnv.MAP_PROVIDER_ALLOWED_ORIGINS;
      }
    }
    if (id === "agency-portal-web") {
      // BUREAU-R13: this host owns the agency OIDC/session cookies and is not
      // an employee IAP console. Keep the API's existing workload transport.
      delete env.NEXT_PUBLIC_API_URL;
    }
    if (id === "passenger-app-web") {
      // Dedicated first-party BFF. Never inherit tenant IDs, JWT/client secrets,
      // generic proxy paths, or NEXT_PUBLIC_API_URL from the console config.
      env = {
        NODE_ENV: "production",
        DRTS_ENV: environmentName,
        ...(staging ? { APP_ENV: environmentName } : {}),
        DRTS_CANDIDATE_SHA: sha,
        DRTS_API_URL: apiOrigin,
        DRTS_API_AUTH_AUDIENCE: audience,
      };
      secrets = {};
    }
    return {
      id,
      name,
      port,
      origin,
      transportAudience,
      publicEntry,
      ...(access ? { access } : {}),
      ...(id === "agency-portal-web"
        ? { allowUnauthenticated: exposure === "true" }
        : {}),
      env,
      secrets,
      probe,
      dockerfile: `apps/${id}/Dockerfile`,
    };
  });
  if (
    new Set(services.map((s) => s.name)).size !== TOPOLOGY.length ||
    new Set(services.map((s) => s.origin)).size !== TOPOLOGY.length
  )
    reject("unique service names/origins");
  const origins = need(`${P}_AUTH_ALLOWED_ORIGINS`).split(/[;,]/);
  for (const o of origins) https(o, `${P}_AUTH_ALLOWED_ORIGINS`, true);
  if (
    !services
      .filter((s) => s.id !== "api")
      .every((s) => origins.includes(s.origin))
  )
    reject(`${P}_AUTH_ALLOWED_ORIGINS (all active browser origins)`);
  apiEnv.AUTH_ALLOWED_ORIGINS = origins.join(",");
  const passengerOrigin = services.find(
    (service) => service.id === "passenger-app-web",
  ).origin;
  const referral = services.find(
    (service) => service.id === "referral-embed-web",
  );
  referral.env.REFERRAL_EMBED_STANDALONE_URL = `${passengerOrigin}/login`;
  const tenantOrigin = services.find(
    (service) => service.id === "tenant-console-web",
  ).origin;
  const fleetOrigin = services.find(
    (service) => service.id === "fleet-partner-portal-web",
  ).origin;
  const agencyOrigin = services.find(
    (service) => service.id === "agency-portal-web",
  ).origin;
  apiEnv.TENANT_INVITATION_ACCEPT_URL_BASE = `${tenantOrigin}/invite`;
  apiEnv.FLEET_INVITATION_ACCEPT_URL_BASE = `${fleetOrigin}/invite`;
  apiEnv.AGENCY_INVITATION_ACCEPT_URL_BASE = `${agencyOrigin}/invite`;
  const migrationJob = need(`${P}_GCP_MIGRATION_JOB`);
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(migrationJob))
    reject(`${P}_GCP_MIGRATION_JOB`);
  if (
    apiEnv.PSP_PROVIDER?.trim() === "ecpay" &&
    apiEnv.PSP_SANDBOX?.trim() === "false"
  ) {
    if (!apiEnv.PSP_RETURN_URL?.trim())
      apiEnv.PSP_RETURN_URL = `${passengerOrigin}/api/passenger-app/payment-methods/ecpay/callback`;
    if (!apiEnv.PSP_ORDER_RESULT_URL?.trim())
      apiEnv.PSP_ORDER_RESULT_URL = `${passengerOrigin}/api/passenger-app/payment-methods/ecpay/order-result`;
  }
  return {
    schema: 1,
    tier,
    sha,
    tag,
    project,
    ...(staging ? { projectNumber } : {}),
    region,
    registry,
    runtime,
    cloudsql,
    ...(egress ? { egress } : {}),
    migrationJob,
    smokeSecret: smoke ? `${prefix}-release-smoke-headers` : null,
    services,
    builds: [
      ...services.map((s) => ({ id: s.id, dockerfile: s.dockerfile })),
      { id: "migrate", dockerfile: "Dockerfile.migrate" },
    ],
    tile: vars[`${P}_MAP_TILE_URL_TEMPLATE`] || "",
  };
}
// Without a plan entry nothing is passed, and `gcloud run deploy` keeps the
// network settings the service already has.
function egressArgs(plan) {
  if (!plan.egress) return [];
  return [
    "--network",
    plan.egress.network,
    "--subnet",
    plan.egress.subnet,
    "--vpc-egress",
    "all-traffic",
  ];
}
function envFlag(values) {
  if (Object.values(values).some((v) => String(v).includes("~DRTS~")))
    reject("environment delimiter");
  return `^~DRTS~^${Object.entries(values)
    .map(([k, v]) => `${k}=${v}`)
    .join("~DRTS~")}`;
}
function deployArgs(plan, service, image) {
  if (
    !image.startsWith(`${plan.registry}/${service.id}@sha256:`) ||
    !/@sha256:[a-f0-9]{64}$/.test(image)
  )
    reject(`immutable image ${service.id}`);
  const mounts = Object.entries(service.secrets).map(([key, ref]) => {
    if (!/^[a-zA-Z0-9_-]+:[1-9][0-9]*$/.test(ref))
      reject(`pinned secret ${key}`);
    return `${key}=${ref}`;
  });
  if (plan.tier === "staging")
    return stagingDeployArgs(plan, service, image, mounts);
  return [
    "run",
    "deploy",
    service.name,
    "--project",
    plan.project,
    "--region",
    plan.region,
    "--image",
    image,
    "--port",
    String(service.port),
    "--ingress",
    service.id === "agency-portal-web"
      ? "all"
      : "internal-and-cloud-load-balancing",
    "--service-account",
    plan.runtime,
    service.id === "agency-portal-web" && service.allowUnauthenticated
      ? "--allow-unauthenticated"
      : "--no-allow-unauthenticated",
    "--set-env-vars",
    envFlag(service.env),
    ...(mounts.length
      ? ["--set-secrets", mounts.join(",")]
      : ["--clear-secrets"]),
    ...(service.id === "api"
      ? ["--set-cloudsql-instances", plan.cloudsql, ...egressArgs(plan)]
      : []),
    "--min-instances",
    "1",
    "--max-instances",
    service.id === "api" ? "6" : "3",
    "--quiet",
  ];
}
// Staging phase 1 front door: run.app URLs with ingress all. Employee consoles
// use Cloud Run direct IAP, app-auth hosts are public, and the api is private
// Cloud Run IAM whose custom audience is the ID-token audience BFFs mint.
function stagingDeployArgs(plan, service, image, mounts) {
  if (!["private", "iap", "public"].includes(service.access))
    reject(`staging service access ${service.id}`);
  if (service.access === "private" && service.id !== "api")
    reject(`staging private service ${service.id}`);
  const api = service.id === "api";
  return [
    "run",
    "deploy",
    service.name,
    "--project",
    plan.project,
    "--region",
    plan.region,
    "--image",
    image,
    "--port",
    String(service.port),
    "--ingress",
    "all",
    "--service-account",
    plan.runtime,
    service.access === "public"
      ? "--allow-unauthenticated"
      : "--no-allow-unauthenticated",
    service.access === "iap" ? "--iap" : "--no-iap",
    ...(api ? ["--set-custom-audiences", service.transportAudience] : []),
    "--set-env-vars",
    envFlag(service.env),
    ...(mounts.length
      ? ["--set-secrets", mounts.join(",")]
      : ["--clear-secrets"]),
    ...(api
      ? ["--set-cloudsql-instances", plan.cloudsql, ...egressArgs(plan)]
      : []),
    "--min-instances",
    api ? "1" : "0",
    "--max-instances",
    api ? "2" : "1",
    "--quiet",
  ];
}
module.exports = {
  TOPOLOGY,
  AUTH_FIELDS,
  API_SECRETS,
  TIERS,
  STAGING_IAP_IDS,
  STAGING_IAP_ASSERTION_VERIFIERS,
  STAGING_API_ASSERTION_FORWARDERS,
  tierPrefix,
  railTier,
  railFiles,
  iapAuthorizedMembers,
  buildPlan,
  deployArgs,
  reject,
};
