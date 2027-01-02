import { afterEach, expect, it, vi } from "vitest";
import {
  w7PostgresTarget,
  w7Version,
} from "../../integration/voice-customer-service/w7-local-postgres";
import {
  hostedPaymentEnabled,
  PaymentPostgresHarness,
} from "../pax-qa-20261009/payment-postgres-harness";

const base = "postgresql://postgres@127.0.0.1:5432/";
const url = base + "w7_test_0123456789abcdef0123456789abcdef";
const generic = {
  DATABASE_URL: "postgresql://shared.invalid/passenger",
  PASSENGER_APP_TEST_DATABASE_URL: "postgresql://shared.invalid/qa",
};
const local = { W7_LOCAL_POSTGRES: "1", UV_BOOKING_TEST_DATABASE_URL: url };

afterEach(() => vi.unstubAllEnvs());

it("pins the explicit W7 database and records only checkout provenance locally", () => {
  const target = w7PostgresTarget({ ...generic, ...local });
  expect(target).toEqual({ source: "local-postgres", url });
  expect(w7Version(target)).toEqual({
    source: "local-postgres",
    sourceSha: expect.stringMatching(/^[0-9a-f]{40}$/),
    workflowSha: null,
    runId: null,
  });
});

it.each([{}, generic, { UV_BOOKING_TEST_DATABASE_URL: url }])(
  "does not infer local opt-in from ordinary configuration %j",
  (env) => {
    expect(w7PostgresTarget(env)).toBeUndefined();
  },
);

it.each([
  undefined,
  "",
  base + "postgres",
  base + "drts_fleet_platform",
  base + "w7_test_shared",
  url.replace("127.0.0.1", "db.example.invalid"),
  url.replace("127.0.0.1", "127.0.0.1@db.example.invalid"),
  url.replace("127.0.0.1", "localhost"),
  url.replace("5432", "6432"),
  url.replace("w7_test_", "shared/../w7_test_"),
  url + "?host=db.example.invalid",
  url + "?dbname=shared",
  url + "#fragment",
])("rejects missing, remote or ambiguous bootstrap URL %s", (value) => {
  expect(() =>
    w7PostgresTarget({
      ...generic,
      ...local,
      UV_BOOKING_TEST_DATABASE_URL: value,
    }),
  ).toThrow(/isolated loopback/);
});

it.each([
  { W7_LOCAL_POSTGRES: "true" },
  { W7_LOCAL_POSTGRES: "0" },
  { PGHOSTADDR: "192.0.2.1" },
  { PGSERVICE: "shared" },
])("rejects conflicting environment settings %j", (env) => {
  expect(() => w7PostgresTarget({ ...local, ...env })).toThrow(
    /isolated loopback/,
  );
});

it("fails an explicit CI run outside the hosted workflow even with local opt-in", () => {
  for (const config of [{ UV_BOOKING_TEST_DATABASE_URL: url }, local])
    expect(() => w7PostgresTarget({ ...config, CI: "true" })).toThrow(
      /hosted workflow/,
    );
});

it("the W7 payment entry never falls back to either generic URL", async () => {
  vi.stubEnv("UV_BOOKING_TEST_DATABASE_URL", undefined);
  vi.stubEnv("W7_LOCAL_POSTGRES", "1");
  for (const [name, value] of Object.entries(generic)) vi.stubEnv(name, value);
  const payment = new PaymentPostgresHarness();
  await expect(payment.openForW7()).rejects.toThrow(/W7/);
  expect(payment.pool).toBeUndefined();
  await payment.close();
});

it("the default payment entry retains its own hosted guard", async () => {
  expect(hostedPaymentEnabled).toBe(process.env.GITHUB_ACTIONS === "true");
  if (!hostedPaymentEnabled) {
    for (const [name, value] of Object.entries({ ...generic, ...local }))
      vi.stubEnv(name, value);
    await expect(new PaymentPostgresHarness().open()).rejects.toThrow(
      /GitHub-hosted only/,
    );
  }
});
