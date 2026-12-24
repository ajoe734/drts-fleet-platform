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
}
