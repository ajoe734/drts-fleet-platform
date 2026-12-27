import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveStandaloneFallbackEntry } from "../../../apps/referral-embed-web/lib/embed-fallback-entry";

const require = createRequire(import.meta.url);
const {
  preflight,
} = require("../../../operations/verification/production-release-rail/preflight.cjs");
const {
  deployArgs,
} = require("../../../operations/verification/production-release-rail/rail.cjs");
const variable = "REFERRAL_EMBED_STANDALONE_URL";
const wf = readFileSync(".github/workflows/deploy-dev.yml", "utf8");

function target(value: string | undefined, currentHost: string) {
  vi.stubEnv(variable, value);
  return resolveStandaloneFallbackEntry({
    entrySlug: "yuhe-residence",
    entryHost: "property.example.test",
    currentHost,
  });
}

function verifyEntry(value: string, origin: string, referring: string) {
  expect(value).toBe(origin + "/login");
  const actual = new URL(target(value, referring)!.url);
  expect(actual.origin + actual.pathname).toBe(value);
  expect(Object.fromEntries(actual.searchParams)).toEqual({
    ref_source: "referral_embed_fallback",
    ref_entry_slug: "yuhe-residence",
    ref_entry_host: "property.example.test",
  });
  expect(target(value, new URL(origin).host)).toBeNull();
}

function extractDevScript(exposure: string) {
  const stepStart = wf.indexOf(
    "- name: Resolve Referral standalone passenger entry",
  );
  const stepEnd = wf.indexOf("- name: Deploy — referral-embed-web", stepStart);
  expect(stepStart).toBeGreaterThan(-1);
  expect(stepEnd).toBeGreaterThan(stepStart);
  const step = wf.slice(stepStart, stepEnd);
  const begin = step.indexOf('referral_passenger_origin=""');
  expect(begin).toBeGreaterThan(
    step.indexOf('passenger_app_cloud_run_origin="$(gcloud'),
  );
  return step
    .slice(begin)
    .replace(
      "${{ needs.prepare.outputs.passenger_app_exposure_flag }}",
      exposure,
    )
    .replace(' >> "$GITHUB_OUTPUT"', "");
}

afterEach(() => vi.unstubAllEnvs());

describe("F06 referral to a passenger login in the same environment", () => {
  it.each(["production", "staging"])(
    "only the referral deployment gets the %s login",
    (tier) => {
      const name =
        tier === "production"
          ? "sr-prod-full-surface-rail-20261012"
          : "staging-release-rail-20261130";
      const { fixture, SHA, TAG, DEPLOYER } = require(
        "../" + name + "/fixture.cjs",
      );
      const f = fixture();
      const plan = preflight(f.vars, SHA, TAG, DEPLOYER, f.cloud, tier);
      const assigned: string[] = [];
      for (const service of plan.services) {
        const args = deployArgs(
          plan,
          service,
          plan.registry + "/" + service.id + "@sha256:" + "a".repeat(64),
        );
        const env = args[args.indexOf("--set-env-vars") + 1]
          .split("~DRTS~")
          .filter((s: string) => s.startsWith(variable + "="));
        if (env.length) assigned.push(service.id);
        if (service.id === "referral-embed-web") {
          const expected =
            f.vars[
              (tier === "production" ? "PROD" : "STAGING") +
                "_PASSENGER_APP_ORIGIN"
            ];
          expect(env).toEqual([variable + "=" + expected + "/login"]);
          expect(service.env.REFERRAL_EMBED_DEMO).toBe("false");
          verifyEntry(
            service.env[variable],
            expected,
            new URL(service.origin).host,
          );
        }
      }
      expect(assigned).toEqual(["referral-embed-web"]);
    },
  );

  it.each([
    [
      "--allow-unauthenticated",
      "https://passenger-a.run.app",
      "other.invalid",
      "https://passenger-a.run.app",
    ],
    [
      "--no-allow-unauthenticated",
      "https://passenger-a.run.app",
      "entry.dev.invalid",
      "https://entry.dev.invalid",
    ],
    ["--allow-unauthenticated", "", "", ""],
    ["--no-allow-unauthenticated", "https://passenger-a.run.app", "", ""],
  ])(
    "dev %s service '%s' and front door '%s'",
    (exposure, origin, front, expected) => {
      // Only the output calculation runs. No gcloud command or deployment wrapper.
      const script = extractDevScript(exposure);
      const output = execFileSync("bash", ["-eu", "-c", script], {
        encoding: "utf8",
        timeout: 5000,
        env: {
          passenger_app_cloud_run_origin: origin,
          DEV_PAX_BUREAU_ENTRY_HOST: front,
        },
      }).trim();
      const suffix = output.replace(/^env=/, "");
      const marker = "${{ steps.referral_standalone.outputs.env }}";
      const step = wf
        .split("- name: Deploy — referral-embed-web")[1]!
        .split("- name:")[0]!;
      expect(wf.split(marker)).toHaveLength(2);
      const arg = step
        .split('--set-env-vars "')[1]!
        .split('"')[0]!
        .replace(marker, suffix);
      const entries = arg
        .split("@")
        .filter((v) => v.startsWith(variable + "="));
      expect(entries).toEqual(
        expected ? [variable + "=" + expected + "/login"] : [],
      );
      if (expected)
        verifyEntry(
          entries[0]!.slice(variable.length + 1),
          expected,
          "embed.dev.invalid",
        );
      else expect(target(undefined, "embed.dev.invalid")).toBeNull();
    },
  );

  it.each(["https://entry.dev.invalid", "bad@host.invalid"])(
    "rejects invalid DEV_PAX_BUREAU_ENTRY_HOST '%s' instead of emitting malformed env vars",
    (invalidFront) => {
      const script = extractDevScript("--no-allow-unauthenticated");
      expect(() =>
        execFileSync("bash", ["-eu", "-c", script], {
          encoding: "utf8",
          timeout: 5000,
          env: {
            passenger_app_cloud_run_origin: "https://passenger-a.run.app",
            DEV_PAX_BUREAU_ENTRY_HOST: invalidFront,
          },
        }),
      ).toThrow();
    },
  );
});
