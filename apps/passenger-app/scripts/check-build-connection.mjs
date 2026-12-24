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
}
