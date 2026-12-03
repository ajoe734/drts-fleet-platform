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
}
