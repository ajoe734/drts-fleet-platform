// Which service category a submitted service code is approved into, and whether
// the parts that read the result agree with it. Runs the real rule, the real
// service definitions and the real contract view; nothing here uses a database.
import { describe, expect, it, vi } from "vitest";
import {
  BUSINESS_DISPATCH_SUBTYPES,
  SERVICE_PRODUCT_TYPES,
  mapServiceProductCodesToBuckets,
  type Phase1ServiceBucket,
} from "@drts/contracts";
import { ContractOperationalViewService } from "../../src/modules/regulatory-registry/contract-operational-view.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";
import { VehicleEligibilityService } from "../../src/modules/vehicle-eligibility/vehicle-eligibility.service";

const TAXI: Phase1ServiceBucket[] = ["standard_taxi"];
const BUSINESS: Phase1ServiceBucket[] = ["business_dispatch"];
const BOTH: Phase1ServiceBucket[] = ["standard_taxi", "business_dispatch"];

function createRegistry() {
  return new RegulatoryRegistryService(
    { publishSupplyLifecycleUpdated: vi.fn() } as never,
    null as never,
    null as never,
  );
}

describe("service category of a submitted service code", () => {
  it.each([...BUSINESS_DISPATCH_SUBTYPES])(
    "approves the business dispatch service %s as business_dispatch",
    (code) => {
      expect(mapServiceProductCodesToBuckets([code])).toEqual(BUSINESS);
    },
  );

  it("agrees with the service definitions dispatch uses, for every formal code", () => {
    const definitions = new VehicleEligibilityService(createRegistry());
    expect(
      SERVICE_PRODUCT_TYPES.map((code) => [
        code,
        mapServiceProductCodesToBuckets([code]),
      ]),
    ).toEqual(
      SERVICE_PRODUCT_TYPES.map((code) => [
        code,
        [definitions.getRuntimeServiceProductDefinition(code)!.serviceBucket],
      ]),
    );
  });

  // Every code found in the fleet portal's options, review seeds and existing
  // fixtures that is not a formal code. Stored drafts may still carry them.
  it.each<[source: string, code: string, buckets: Phase1ServiceBucket[]]>([
    ["portal option 商務派車", "business_dispatch", BUSINESS],
    ["portal option 機場接送", "airport_transfer", BUSINESS],
    ["portal option 保險代步", "insurance_replacement", BUSINESS],
    ["portal option 旅行社接送", "travel_partner", BUSINESS],
    ["review seed", "business", BUSINESS],
    ["review seed", "airport", BUSINESS],
    ["review seed", "realtime", TAXI],
    ["review seed", "standard_taxi", TAXI],
    ["test fixture", "taxi", TAXI],
    ["named by the earlier rule", "premium", BUSINESS],
    ["named by the earlier rule", "premium_taxi", BUSINESS],
  ])("approves the older code from a %s: %s", (_source, code, buckets) => {
    expect(mapServiceProductCodesToBuckets([code])).toEqual(buckets);
    expect(
      mapServiceProductCodesToBuckets([` ${code.toUpperCase()} `]),
    ).toEqual(buckets);
  });

  it.each<[codes: string[], buckets: Phase1ServiceBucket[]]>([
    [["taxi_realtime", "enterprise_dispatch"], BOTH],
    [["enterprise_dispatch", "taxi_realtime"], BOTH],
    [["taxi_reservation", "insurance_replacement_vehicle"], BOTH],
    [["taxi_realtime", "business_dispatch"], BOTH],
    [["realtime", "business", "airport"], BOTH],
    [["enterprise_dispatch", "travel_agency_transfer"], BUSINESS],
    [["taxi_realtime", "third_party_forwarded_order"], TAXI],
  ])("keeps every category chosen in %j", (codes, buckets) => {
    expect(mapServiceProductCodesToBuckets(codes)).toEqual(buckets);
  });

  it("lets an unlisted code add no category to the ones that are listed", () => {
    for (const unlisted of ["future_service", "constructor", ""]) {
      expect(mapServiceProductCodesToBuckets([unlisted])).toEqual(TAXI);
      expect(
        mapServiceProductCodesToBuckets(["enterprise_dispatch", unlisted]),
      ).toEqual(BUSINESS);
    }
    expect(mapServiceProductCodesToBuckets([])).toEqual(TAXI);
  });
});

describe("contract of a vehicle approved for both categories", () => {
  const BOTH_SCOPES = BOTH.join(",");
  type Scope = NonNullable<
    Parameters<ContractOperationalViewService["getOperationalView"]>[1]
  >;

  async function setup() {
    const registry = createRegistry();
    const views = new ContractOperationalViewService(
      registry,
      new TenantPartnerService(null as never),
    );
    const create = async (
      serviceScope: string,
      partner: { partnerId: string; partnerType: string } = {
        partnerId: "fleet-without-channel",
        partnerType: "fleet_partner",
      },
    ) => {
      const contract = await registry.createContract({
        vehicleId: "veh-demo-001",
        contractType: "fleet_participation_contract",
        operatingAreaId: "taichung-port",
        serviceScope,
        startAt: "2026-01-01T00:00:00.000Z",
        endAt: "2031-12-31T23:59:59.000Z",
        ...partner,
      });
      return contract.contractId;
    };
    return { views, create };
  }

  /** Every way to read a contract. Without a database all use the same data. */
  const READERS: Array<
    [
      name: string,
      read: (
        views: ContractOperationalViewService,
        id: string,
        scope: Scope,
      ) => unknown,
    ]
  > = [
    ["contract", (v, id, scope) => v.validateContractScope(id, scope)],
    ["view", (v, id, scope) => v.getOperationalView(id, scope)],
    ["terms", (v, id, scope) => v.getOperationalTerms(id, scope)],
    [
      "contract served by the API",
      (v, id, scope) => v.validateContractScopeFromPersistence(id, scope),
    ],
    [
      "view served by the API",
      (v, id, scope) => v.getOperationalViewFromPersistence(id, scope),
    ],
    [
      "terms served by the API",
      (v, id, scope) => v.getOperationalTermsFromPersistence(id, scope),
    ],
    [
      "list",
      (v, id, scope) => {
        const listed = v
          .listOperationalViews(scope)
          .find((row) => row.contractId === id);
        if (!listed) throw { status: 403 };
        return listed;
      },
    ],
  ];

  describe.each(READERS)("reading the %s", (_name, read) => {
    const outcome = async (
      views: ContractOperationalViewService,
      id: string,
      scope: Scope,
    ) => {
      try {
        return ((await read(views, id, scope)) as { contractId: string })
          .contractId;
      } catch (error) {
        return (error as { status?: number }).status;
      }
    };

    it("is open to a caller limited to services the contract covers", async () => {
      const { views, create } = await setup();
      const id = await create(BOTH_SCOPES);
      for (const serviceScope of [
        "standard_taxi",
        "business_dispatch",
        BOTH_SCOPES,
        "business_dispatch, standard_taxi",
      ]) {
        expect([
          serviceScope,
          await outcome(views, id, { serviceScope }),
        ]).toEqual([serviceScope, id]);
      }
    });

    it("is refused for a service the contract does not cover", async () => {
      const { views, create } = await setup();
      const both = await create(BOTH_SCOPES);
      const taxi = await create("standard_taxi");
      for (const [id, serviceScope] of [
        [both, "credit_card_airport_transfer"],
        [both, "standard_taxi,credit_card_airport_transfer"],
        [both, "standard"],
        [both, " "],
        [both, ","],
        [taxi, "business_dispatch"],
        [taxi, BOTH_SCOPES],
      ] as const) {
        expect([
          serviceScope,
          await outcome(views, id, { serviceScope }),
        ]).toEqual([serviceScope, 403]);
      }
    });

    it("still checks the partner and the tenant when the service is covered", async () => {
      const { views, create } = await setup();
      const partnerId = "partner-bank-demo-001";
      const id = await create(BOTH_SCOPES, {
        partnerId,
        partnerType: "bank_partner",
      });
      const tenantId = "tenant-demo-001";
      for (const serviceScope of BOTH) {
        const scope = { serviceScope, partnerId, tenantId };
        expect(await outcome(views, id, scope)).toBe(id);
        expect(
          await outcome(views, id, { ...scope, partnerId: "partner-other" }),
        ).toBe(403);
        expect(
          await outcome(views, id, { ...scope, tenantId: "tenant-other" }),
        ).toBe(403);
      }
    });
  });

  // The two categories differ in every one of these terms and the contract has
  // room for one value each, so each choice is written out here.
  it("takes every term from business dispatch, whichever service the caller names", async () => {
    const { views, create } = await setup();
    const id = await create(BOTH_SCOPES);
    const expected = {
      modifiableWindow: { leadTimeMinutes: 120, cutoffMinutes: 30 },
      proofRequirements: {
        requiredDocuments: ["photo", "booking_confirmation"],
        signatureRequired: true,
      },
      waitingRule: { gracePeriodMinutes: 15, chargeableIntervalMinutes: 5 },
      noShowRule: { thresholdMinutes: 20, feeApplicable: true },
      slaProfile: {
        targetResponseMinutes: 5,
        pickupWindowMinutes: 15,
        businessDispatchSubtype: "business_dispatch",
      },
    };
    for (const scope of [
      undefined,
      ...BOTH.map((serviceScope) => ({ serviceScope })),
    ]) {
      expect(views.getOperationalView(id, scope)).toMatchObject(expected);
    }

    // The same terms as while only business dispatch was stored for them.
    const businessId = await create("business_dispatch");
    expect(views.getOperationalView(id)).toEqual({
      ...views.getOperationalView(businessId),
      contractId: id,
    });

    const taxi = views.getOperationalView(await create("standard_taxi"));
    for (const term of Object.keys(expected) as Array<keyof typeof expected>) {
      expect([term, taxi[term]]).not.toEqual([
        term,
        expect.objectContaining(expected[term]),
      ]);
    }
  });

  it("leaves the SLA of a contract linked to a partner channel to the tenant's own setting", async () => {
    const { views, create } = await setup();
    const linked = {
      partnerId: "fleet-demo-001",
      partnerType: "fleet_partner",
    };
    const [taxi, business, both] = await Promise.all(
      ["standard_taxi", "business_dispatch", BOTH_SCOPES].map(
        async (scope) =>
          views.getOperationalView(await create(scope, linked)).slaProfile,
      ),
    );
    expect(both).toMatchObject({
      targetResponseMinutes: 10,
      businessDispatchSubtype: "enterprise_dispatch",
    });
    expect([taxi, business]).toEqual([both, both]);
  });

  it("gives no terms for a combination nobody has set terms for", async () => {
    const { views, create } = await setup();
    for (const scope of [
      "business_dispatch,credit_card_airport_transfer",
      "standard_taxi,credit_card_airport_transfer",
      "standard_taxi,unconfigured_scope",
    ]) {
      const view = views.getOperationalView(await create(scope));
      expect([scope, view.waitingRule, view.dataStatus.waitingRule]).toEqual([
        scope,
        null,
        "missing_data",
      ]);
    }
  });
});
