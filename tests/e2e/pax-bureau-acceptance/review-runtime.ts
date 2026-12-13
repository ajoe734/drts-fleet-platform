type Environment = Record<string, string | undefined>;
export type ReviewRole = "pax" | "ops" | "driver";

/** Cloud Run credentials and app sessions have separate authorities. */
export function roleHeaders(
  role: ReviewRole,
  env: Environment = process.env,
): Record<string, string> {
  const shared = env.PAX_REVIEW_SHARED_DEV_SMOKE === "true";
  if (role === "pax" && env.PAX_REVIEW_PUBLIC_PASSENGER === "true") return {};
  const token =
    role === "ops"
      ? env.PAX_REVIEW_OPS_ID_TOKEN
      : role === "driver" && shared
        ? env.PAX_REVIEW_DRIVER_ID_TOKEN
        : env.PAX_REVIEW_PASSENGER_ID_TOKEN;
  if (shared && !token)
    throw new Error(`Missing existing private-service credential for ${role}`);
  return token ? { "X-Serverless-Authorization": `Bearer ${token}` } : {};
}

export function driverOrigin(env: Environment = process.env) {
  if (env.PAX_REVIEW_SHARED_DEV_SMOKE !== "true")
    return "http://127.0.0.1:3101";
  const origin = env.PAX_REVIEW_DRIVER_ORIGIN?.replace(/\/$/, "");
  if (!origin) throw new Error("Missing configured private Driver origin");
  return `${origin}/review-driver`;
}

const disposablePhones = {
  consent: "0900000110",
  wrong: "0900000111",
  resend: "0900000112",
  expiry: "0900000114",
  returning: "0900000115",
  trip: "0900000116",
  reliability: "0900000117",
  matching: "0900000118",
  crossAccount: "0900000119",
} as const;
export type PhoneCase = keyof typeof disposablePhones;

/** Bureau-shared-run-reserved block: 0900000100-0900000999 (PAX-BUREAU-
 * SYNTHETIC-POOL-20261209). deploy-dev rehearsal specs
 * (rehearsal-passenger.ts's rehearsalPhones) only ever draw from
 * 0900000000-0900000099, so restricting bureau allocation to this disjoint
 * block means a bureau run can never collide with a concurrent rehearsal.
 * See docs/04-uat/passenger-app-20261009/PAX-BUREAU-JOURNEY-COVERAGE-20261018.md
 * for the allocation rule and the list of blocks already consumed.
 */
const BUREAU_RESERVED_PHONE = /^0900000[1-9][0-9]{2}$/;

/** Shared runs must explicitly allocate existing rehearsal-pool identities.
 * The real observed consent prompt still proves first consent; this declaration
 * never clears an account or bypasses the ordinary OTP/account flow.
 */
export function bureauPhone(name: PhoneCase, env: Environment = process.env) {
  if (env.PAX_REVIEW_SHARED_DEV_SMOKE !== "true") return disposablePhones[name];
  const allocated: Record<string, unknown> = JSON.parse(
    env.PAX_BUREAU_PHONES || "{}",
  );
  const phone = allocated[name];
  if (typeof phone !== "string" || !BUREAU_RESERVED_PHONE.test(phone))
    throw new Error(
      `Allocate a rehearsal phone for ${name} in PAX_BUREAU_PHONES, from the bureau-reserved 0900000100-0900000999 block`,
    );
  const phones = Object.values(allocated);
  if (new Set(phones).size !== phones.length)
    throw new Error("Each bureau case needs its own allocated rehearsal phone");
  return phone;
}
