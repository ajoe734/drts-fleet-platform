import easConfig from "../eas.json" with { type: "json" };

const { build } = easConfig;
const profile = process.env.EAS_BUILD_PROFILE;
const settings = build[profile];
const expectedMode =
  settings?.env?.EXPO_PUBLIC_PASSENGER_MODE ??
  build[settings?.extends]?.env?.EXPO_PUBLIC_PASSENGER_MODE;

if (!expectedMode || process.env.EXPO_PUBLIC_PASSENGER_MODE !== expectedMode) {
  throw new Error(
    `EXPO_PUBLIC_PASSENGER_MODE does not match the ${profile} build profile.`,
  );
}

if (expectedMode === "configured") {
  const requiredVariables = [
    "EXPO_PUBLIC_PASSENGER_API_BASE_URL",
    "EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI",
  ];
  const missing = requiredVariables.filter(
    (name) => !process.env[name]?.trim(),
  );
  if (missing.length > 0) {
    throw new Error(
      `Missing Passenger App build configuration: ${missing.join(", ")}`,
    );
  }

  // Keep in step with isApiBaseUrl in lib/config.ts; this runs before install,
  // so it cannot import TypeScript. The error must never include the value.
  const apiBaseUrl = process.env.EXPO_PUBLIC_PASSENGER_API_BASE_URL.trim();
  if (
    !/^https:\/\/[^\s\\/?#@]+(?:\/[^\s\\?#]*)?$/i.test(apiBaseUrl) ||
    !URL.canParse(apiBaseUrl)
  ) {
    throw new Error(
      "Invalid Passenger App build configuration: EXPO_PUBLIC_PASSENGER_API_BASE_URL must be an absolute https:// URL without credentials, query or fragment.",
    );
  }

  // Keep in step with isSupportedNativePassengerOAuthCallbackUri in the API's
  // oauth-provider.config.ts. The App trims the value too.
  const callbackUri =
    process.env.EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI.trim();
  if (!/^drtspassenger:\/\/(?:auth|oauth)(?:\/callback)?$/.test(callbackUri)) {
    throw new Error(
      "Invalid Passenger App build configuration: EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI is not a login callback that the App supports. The native release runbook lists them.",
    );
  }

  // Same names and order as configuredLegalPolicy in app.config.ts. The app
  // opens these links exactly as written, so their spelling is checked too.
  // Build logs are public: the message names variables and never shows a value.
  const legalSettings = [
    "TERMS_URL",
    "PRIVACY_URL",
    "TERMS_VERSION",
    "PRIVACY_VERSION",
  ].map((setting) => {
    const names = [
      "EXPO_PUBLIC_PASSENGER_",
      "EXPO_PUBLIC_",
      "NEXT_PUBLIC_",
    ].map((prefix) => prefix + setting);
    const name =
      names.find((candidate) => process.env[candidate]?.trim()) ?? names[0];
    return { name, value: process.env[name]?.trim() };
  });
  const missingLegal = legalSettings.filter(({ value }) => !value);
  const invalidLegal = legalSettings.filter(
    ({ name, value }) =>
      name.endsWith("_URL") &&
      value &&
      (!/^https:\/\/[^\s\\/?#@]+(?:[/?#]\S*)?$/i.test(value) ||
        !URL.canParse(value)),
  );
  const list = (entries) => entries.map(({ name }) => name).join(", ");
  const problems = [];
  if (missingLegal.length > 0) {
    problems.push(
      `Missing Passenger App legal policy configuration: ${list(missingLegal)}.`,
    );
  }
  if (invalidLegal.length > 0) {
    problems.push(
      `Invalid Passenger App legal policy configuration: ${list(invalidLegal)} must be an absolute https:// URL without credentials.`,
    );
  }
  if (problems.length > 0) {
    const message = problems.join(" ");
    if (profile === "production") throw new Error(message);
    console.warn(
      `Warning: ${message} A production build fails until this is fixed.`,
    );
  }

  if (profile === "production")
    await checkProductionApi(apiBaseUrl, callbackUri);
}

/**
 * The shared dev API answers the same requests with HTTP 200, so the status
 * cannot tell the two apart. Only the environment that /health reports can.
 */
async function checkProductionApi(apiBaseUrl, callbackUri) {
  // Joined the same way as PassengerNativeAuthClient in packages/passenger-client.
  const baseUrl = apiBaseUrl.replace(/\/+$/, "");
  // Build logs are public: a message never includes the address, the response
  // or the original error, which names the host.
  const failure = (reason) =>
    new Error(
      `EXPO_PUBLIC_PASSENGER_API_BASE_URL failed the production API check: ${reason}.`,
    );
  const readJson = async (path) => {
    let status;
    try {
      const response = await fetch(baseUrl + path, {
        credentials: "omit",
        redirect: "manual",
        // Covers the body too, and leaves time for a cold start.
        signal: AbortSignal.timeout(30_000),
      });
      status = response.status;
      if (status === 200) return await response.json();
    } catch (error) {
      if (error.name === "TimeoutError") throw failure(`${path} timed out`);
      if (error instanceof SyntaxError)
        throw failure(`${path} did not return JSON`);
      throw failure(`${path} could not be reached`);
    }
    throw failure(`${path} returned HTTP ${status} instead of 200`);
  };

  const environment = (await readJson("/health"))?.environment;
  if (!environment || environment === "unknown") {
    throw failure(
      "/health does not report an environment; deploy an API version that reports it, with DRTS_ENV set",
    );
  }
  if (environment !== "production") {
    throw failure("/health reports an environment other than production");
  }

  const providersPath = "/api/passenger-app/auth/providers";
  // The API sends its field names in snake_case.
  const { providers, native_callback_uris: nativeCallbackUris } =
    (await readJson(providersPath))?.data ?? {};
  if (!Array.isArray(providers) || providers.length === 0) {
    throw failure(`${providersPath} lists no login provider`);
  }

  // Email and phone logins never leave the App, so they need no callback.
  const needsCallback = ["google", "facebook", "line"].some((provider) =>
    providers.includes(provider),
  );
  if (!needsCallback) return;
  if (!Array.isArray(nativeCallbackUris)) {
    throw failure(
      `${providersPath} does not report the native login callbacks it accepts; deploy an API version that reports them first`,
    );
  }
  if (!nativeCallbackUris.includes(callbackUri)) {
    throw new Error(
      "EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI is not accepted by every Google, Facebook and LINE login of the production API. Add this callback to OAUTH_REDIRECT_ALLOWLIST on the API; Google also needs its HTTPS callback there.",
    );
  }
}
