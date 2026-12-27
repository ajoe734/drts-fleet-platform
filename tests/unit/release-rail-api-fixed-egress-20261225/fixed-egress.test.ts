// The api's fixed outbound IP (Direct VPC egress through the tier's Cloud
// NAT) is wired by two optional variables per tier. Unset keeps today's
// commands byte-for-byte; set adds the flags to the api only and the
// post-deploy check requires the new revision to carry them.
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  buildPlan,
  deployArgs,
} = require("../../../operations/verification/production-release-rail/rail.cjs");
const {
  preflight,
} = require("../../../operations/verification/production-release-rail/preflight.cjs");
const {
  assertRevision,
} = require("../../../operations/verification/production-release-rail/run.cjs");
const prod = require("../sr-prod-full-surface-rail-20261012/fixture.cjs");
const staging = require("../staging-release-rail-20261130/fixture.cjs");

const imagesFor = (plan: any) =>
  Object.fromEntries(
    plan.builds.map((b: any) => [
      b.id,
      `${plan.registry}/${b.id}@sha256:${"a".repeat(64)}`,
    ]),
  );
const EGRESS_FLAGS = ["--network", "--subnet", "--vpc-egress"];
const hasEgressFlag = (args: string[]) =>
  args.some((a) => EGRESS_FLAGS.includes(a));
const flagValue = (args: string[], flag: string) =>
  args[args.indexOf(flag) + 1];

// buildPlan validates inputs; preflight resolves the pinned secret versions
// deployArgs requires, exactly as the rail's plan job does.
function prodPlan(extra: Record<string, string> = {}) {
  const f = prod.fixture();
  Object.assign(f.vars, extra);
  buildPlan(f.vars, prod.SHA, prod.TAG, prod.DEPLOYER);
  return preflight(f.vars, prod.SHA, prod.TAG, prod.DEPLOYER, f.cloud);
}
function stagingPlan(extra: Record<string, string> = {}) {
  const f = staging.fixture();
  Object.assign(f.vars, extra);
  buildPlan(f.vars, staging.SHA, staging.TAG, staging.DEPLOYER, "staging");
  return preflight(
    f.vars,
    staging.SHA,
    staging.TAG,
    staging.DEPLOYER,
    f.cloud,
    "staging",
  );
}
const PROD_EGRESS = {
  PROD_GCP_EGRESS_NETWORK: "drts-prod-egress-vpc",
  PROD_GCP_EGRESS_SUBNET: "drts-prod-egress-us-central1",
};
const STAGING_EGRESS = {
  STAGING_GCP_EGRESS_NETWORK: "drts-stg-egress-vpc",
  STAGING_GCP_EGRESS_SUBNET: "drts-stg-egress-us-central1",
};

describe("release rail api fixed egress", () => {
  it("leaves the plan and every deploy command unchanged when unset", () => {
    for (const plan of [prodPlan(), stagingPlan()]) {
      expect(plan).not.toHaveProperty("egress");
      const images = imagesFor(plan);
      for (const service of plan.services)
        expect(
          hasEgressFlag(deployArgs(plan, service, images[service.id])),
        ).toBe(false);
    }
  });

  it("routes only the api through the tier's egress subnet when set", () => {
    for (const [plan, network, subnet] of [
      [
        prodPlan(PROD_EGRESS),
        "drts-prod-egress-vpc",
        "drts-prod-egress-us-central1",
      ],
      [
        stagingPlan(STAGING_EGRESS),
        "drts-stg-egress-vpc",
        "drts-stg-egress-us-central1",
      ],
    ] as const) {
      expect(plan.egress).toEqual({ network, subnet });
      const images = imagesFor(plan);
      for (const service of plan.services) {
        const args = deployArgs(plan, service, images[service.id]);
        if (service.id !== "api") {
          expect(hasEgressFlag(args)).toBe(false);
          continue;
        }
        expect(flagValue(args, "--network")).toBe(network);
        expect(flagValue(args, "--subnet")).toBe(subnet);
        expect(flagValue(args, "--vpc-egress")).toBe("all-traffic");
        expect(flagValue(args, "--set-cloudsql-instances")).toBe(plan.cloudsql);
      }
    }
  });

  it("survives the plan file round trip between rail jobs", () => {
    const plan = JSON.parse(JSON.stringify(prodPlan(PROD_EGRESS)));
    const api = plan.services.find((s: any) => s.id === "api");
    expect(
      flagValue(deployArgs(plan, api, imagesFor(plan).api), "--network"),
    ).toBe("drts-prod-egress-vpc");
  });

  it("rejects half, malformed or cross-project egress names", () => {
    expect(() =>
      prodPlan({ PROD_GCP_EGRESS_NETWORK: "drts-prod-egress-vpc" }),
    ).toThrow(/set both or neither/);
    expect(() =>
      prodPlan({ PROD_GCP_EGRESS_SUBNET: "drts-prod-egress-us-central1" }),
    ).toThrow(/set both or neither/);
    for (const network of [
      "projects/other/global/networks/vpc",
      "Drts-Prod-Vpc",
      "drts prod",
      "-drts",
      "x".repeat(64),
    ])
      expect(() =>
        prodPlan({ ...PROD_EGRESS, PROD_GCP_EGRESS_NETWORK: network }),
      ).toThrow(/PROD_GCP_EGRESS_NETWORK/);
    expect(() =>
      stagingPlan({
        STAGING_GCP_EGRESS_NETWORK: "drts-prod-egress-vpc",
        STAGING_GCP_EGRESS_SUBNET: "drts-stg-egress-us-central1",
      }),
    ).toThrow(/production network/);
    // Whitespace-only counts as unset, like the other optional inputs.
    expect(
      prodPlan({ PROD_GCP_EGRESS_NETWORK: " ", PROD_GCP_EGRESS_SUBNET: "" }),
    ).not.toHaveProperty("egress");
  });

  it("requires the deployed api revision to carry the egress settings", () => {
    const plan = prodPlan(PROD_EGRESS);
    const api = plan.services.find((s: any) => s.id === "api");
    const image = imagesFor(plan).api;
    const ready = [{ type: "Ready", status: "True" }];
    const description = {
      status: {
        conditions: ready,
        latestCreatedRevisionName: "candidate-revision",
        latestReadyRevisionName: "candidate-revision",
        traffic: [{ revisionName: "candidate-revision", percent: 100 }],
      },
    };
    const revision = (annotations?: Record<string, string>) => ({
      metadata: { name: "candidate-revision", annotations },
      spec: {
        serviceAccountName: plan.runtime,
        containers: [
          { image, env: [{ name: "DRTS_CANDIDATE_SHA", value: prod.SHA }] },
        ],
      },
      status: { conditions: ready, imageDigest: image },
    });
    const interfaces = (network: string, subnetwork: string) =>
      JSON.stringify([{ network, subnetwork }]);
    const good = {
      "run.googleapis.com/network-interfaces": interfaces(
        "drts-prod-egress-vpc",
        "drts-prod-egress-us-central1",
      ),
      "run.googleapis.com/vpc-access-egress": "all-traffic",
    };
    expect(
      assertRevision(plan, api, image, description, revision(good)).revision,
    ).toBe("candidate-revision");
    for (const bad of [
      undefined,
      {
        ...good,
        "run.googleapis.com/vpc-access-egress": "private-ranges-only",
      },
      {
        ...good,
        "run.googleapis.com/network-interfaces": interfaces(
          "default",
          "default",
        ),
      },
      { ...good, "run.googleapis.com/network-interfaces": "not json" },
    ])
      expect(() =>
        assertRevision(plan, api, image, description, revision(bad)),
      ).toThrow(/api fixed egress network/);
    // Without the plan entry the check is not applied (today's behaviour).
    const unset = prodPlan();
    const unsetApi = unset.services.find((s: any) => s.id === "api");
    expect(
      assertRevision(unset, unsetApi, imagesFor(unset).api, description, {
        ...revision(),
        spec: { ...revision().spec, serviceAccountName: unset.runtime },
      }).revision,
    ).toBe("candidate-revision");
  });
});
