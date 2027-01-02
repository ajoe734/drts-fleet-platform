import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { chromium, expect as browserExpect } from "@playwright/test";
import * as ts from "typescript";
import {
  PASSENGER_FEE_DISCLOSURE_VERSION,
  PASSENGER_FEE_CONTENT_HASH,
  type SupplyDocumentRecord,
} from "@drts/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeDriverOnboardingEmail,
  normalizeDriverOnboardingMobile,
} from "../../apps/api/src/common/driver-onboarding-contact";
import { AuditNotificationService } from "../../apps/api/src/modules/audit-notification/audit-notification.service";
import { SupplySubmissionRepository } from "../../apps/api/src/modules/fleet-partner/supply-submission.repository";
import { SupplySubmissionService } from "../../apps/api/src/modules/fleet-partner/supply-submission.service";
import type { RegulatoryRegistryService } from "../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import {
  assertSafeOperationalDriverContactFixture,
  isOperationalDriverCreateSetup,
  materializeValue,
  materializeString,
  fetchOperationalSurface,
  operationalBrowserResponseTimeout,
  valueAtPath,
  operationalRequestHeaders,
  prepareOperationalReferralHandoff,
  observeOperationalReferralZeroOrders,
  OperationalReferralEvidenceError,
  requiredOrigin,
} from "../e2e/operational-document-upload";

describe("operational browser journeys manifest guard", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses Fleet proof for both original setup arrays while retaining Admin review authority", () => {
    const manifest = JSON.parse(
      readFileSync(
        path.join(
          process.cwd(),
          "tests/e2e/fixtures/operational-browser-journeys.json",
        ),
        "utf8",
      ),
    );
    expect(manifest.fleetApplicationSetup.fleetPartnerId).toBe(
      "fleet-demo-001",
    );
    const tenant = manifest.journeys.find(
      (item: { id: string }) => item.id === "tenant-ops-dispatch-intent",
    );
    expect(manifest.fleetApplicationSetup.tenantId).toBe(
      tenant.setup[0].headers["x-tenant-id"],
    );
    vi.stubEnv(
      "DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL",
      "https://fleet.example.invalid",
    );
    vi.stubEnv(
      "DRTS_DEV_FLEET_PARTNER_PORTAL_ID_TOKEN",
      "fleet-invocation-dummy",
    );
    vi.stubEnv(
      "DRTS_OPERATIONAL_FLEET_SESSION_TOKEN",
      "existing-partner-session-dummy",
    );
    vi.stubEnv(
      "DRTS_DEV_PLATFORM_ADMIN_BASE_URL",
      "https://admin.example.invalid",
    );
    vi.stubEnv("DRTS_DEV_PLATFORM_ADMIN_ID_TOKEN", "admin-invocation-dummy");
    for (const id of [
      "fleet-submit-read-withdraw-resubmit",
      "admin-review-approve-readback",
    ]) {
      const journey = manifest.journeys.find(
        (item: { id: string }) => item.id === id,
      );
      expect(journey).toBeDefined();
      expect(journey.setup).toHaveLength(
        id === "fleet-submit-read-withdraw-resubmit" ? 4 : 6,
      );
      for (const step of journey.setup) {
        const baseUrlEnv = step.baseUrlEnv ?? journey.baseUrlEnv;
        expect(baseUrlEnv).toBe("DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL");
        const headers = operationalRequestHeaders(
          baseUrlEnv,
          "https://fleet.example.invalid",
        );
        expect(headers.Authorization).toBe("Bearer fleet-invocation-dummy");
        expect(headers["x-drts-authorization"]).toBe(
          "Bearer existing-partner-session-dummy",
        );
      }
    }
    const admin = manifest.journeys.find(
      (item: { id: string }) => item.id === "admin-review-approve-readback",
    );
    expect(
      operationalRequestHeaders(
        admin.baseUrlEnv,
        "https://admin.example.invalid/supply-review",
      ),
    ).toEqual({
      Authorization: "Bearer admin-invocation-dummy",
    });
  });

  it("keeps the source evidence document independent of a candidate SHA", () => {
    const evidencePath = path.join(
      process.cwd(),
      "docs/04-uat/s1f-uix-001-cross-surface-acceptance-evidence.md",
    );
    const evidence = readFileSync(evidencePath, "utf8");

    expect(evidence).toContain(
      "Candidate SHA: recorded only by the post-deploy workflow artifact",
    );
    expect(evidence).not.toMatch(/Candidate SHA: `?[0-9a-f]{40}/);
    expect(evidence).not.toMatch(/operational-browser-evidence-[0-9a-f]{40}/);
  });

  it("conforms to the declared operation contract", () => {
    const manifestPath = path.join(
      process.cwd(),
      "tests/e2e/fixtures/operational-browser-journeys.json",
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

    const fleetJourney = manifest.journeys.find(
      (j: { id: string }) => j.id === "fleet-submit-read-withdraw-resubmit",
    );
    expect(fleetJourney).toBeDefined();
    expect(fleetJourney.route).toBe(
      "/supply/submissions/{{fleetSubmissionId}}",
    );
    expect(fleetJourney.setup).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "/control-plane-proxy/fleet-partner/supply-submissions/drivers",
          body: expect.objectContaining({
            supportedServiceProductCodes: ["business_dispatch"],
          }),
          capture: expect.objectContaining({
            fleetSubmissionId: "data.submission.submission_id",
          }),
        }),
        expect.objectContaining({
          kind: "document-upload",
          intentPath:
            "/control-plane-proxy/fleet-partner/supply-submissions/{{fleetSubmissionId}}/documents/upload-url",
          intentBody: expect.objectContaining({
            documentType: "professional_driver_license",
          }),
          confirmPath:
            "/control-plane-proxy/fleet-partner/supply-submissions/{{fleetSubmissionId}}/documents/confirm",
        }),
        expect.objectContaining({
          kind: "document-upload",
          intentPath:
            "/control-plane-proxy/fleet-partner/supply-submissions/{{fleetSubmissionId}}/documents/upload-url",
          intentBody: expect.objectContaining({
            documentType: "taxi_driver_registration",
          }),
          confirmPath:
            "/control-plane-proxy/fleet-partner/supply-submissions/{{fleetSubmissionId}}/documents/confirm",
        }),
      ]),
    );

    for (const op of fleetJourney.operations) {
      expect(op.kind).toBe("request");
      expect(op.responseKind).toBe("json");
      expect(op.resultIdPath).toBe("data.submission.submission_id");
      expect(op.readback.url).toBe(
        "/control-plane-proxy/fleet-partner/supply-submissions/{resultId}",
      );
      expect(op.readback.idPath).toBe("data.submission.submission_id");
      expect(op.readback.statePath).toBe("data.submission.status");
      expect(["submitted", "withdrawn"]).toContain(op.readback.expectedState);
    }

    const adminJourney = manifest.journeys.find(
      (j: { id: string }) => j.id === "admin-review-approve-readback",
    );
    expect(adminJourney).toBeDefined();
    expect(adminJourney.route).toBe("/supply-review/{{adminSubmissionId}}");
    expect(adminJourney.setup[0].body.supportedServiceProductCodes).toEqual([
      "business_dispatch",
    ]);
    expect(adminJourney.setup).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          baseUrlEnv: "DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL",
          kind: "document-upload",
          intentPath:
            "/control-plane-proxy/fleet-partner/supply-submissions/{{adminSubmissionId}}/documents/upload-url",
          intentBody: expect.objectContaining({
            documentType: "professional_driver_license",
          }),
          confirmPath:
            "/control-plane-proxy/fleet-partner/supply-submissions/{{adminSubmissionId}}/documents/confirm",
        }),
        expect.objectContaining({
          baseUrlEnv: "DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL",
          kind: "document-upload",
          intentPath:
            "/control-plane-proxy/fleet-partner/supply-submissions/{{adminSubmissionId}}/documents/upload-url",
          intentBody: expect.objectContaining({
            documentType: "taxi_driver_registration",
          }),
          confirmPath:
            "/control-plane-proxy/fleet-partner/supply-submissions/{{adminSubmissionId}}/documents/confirm",
        }),
      ]),
    );
    const approveOp = adminJourney.operations[0];
    expect(approveOp.kind).toBe("request");
    expect(approveOp.responseKind).toBe("json");
    expect(approveOp.resultIdPath).toBe("data.submission_id");
    expect(approveOp.before).toEqual([
      {
        kind: "click",
        control: "[data-drt-operation='admin-start-review']",
      },
      { kind: "click", control: "[data-drt-operation='admin-approve']" },
    ]);
    expect(approveOp.control).toBe(
      'button:has-text("確認核可"), button:has-text("Confirm approval")',
    );
    expect(approveOp.requestUrlIncludes).toBe(
      "/control-plane-proxy/admin/supply-review/submissions/{{adminSubmissionId}}/approve",
    );
    expect(approveOp.readback.url).toBe(
      "/control-plane-proxy/admin/supply-review/submissions/{resultId}",
    );
    expect(approveOp.readback.idPath).toBe("data.submission.submission_id");
    expect(approveOp.readback.statePath).toBe("data.submission.status");
    expect(approveOp.readback.expectedState).toBe("approved");

    const tenantJourney = manifest.journeys.find(
      (j: { id: string }) => j.id === "tenant-ops-dispatch-intent",
    );
    expect(tenantJourney?.route).toBe("/bookings?q={{tenantBookingId}}");
    expect(tenantJourney?.environmentVariables).toEqual({
      dispatchSessionToken: "DRTS_OPERATIONAL_DISPATCH_SESSION_TOKEN",
    });
    expect(tenantJourney?.browserSession).toEqual({
      cookieName: "drts_tenant_session",
      tokenEnv: "DRTS_OPERATIONAL_TENANT_SESSION_TOKEN",
      templateVariable: "tenantSessionToken",
    });
    expect(tenantJourney?.setup).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          baseUrlEnv: "DRTS_DEV_API_BASE_URL",
          path: "/api/tenant/bookings",
          method: "POST",
          body: expect.objectContaining({
            businessDispatchSubtype: "enterprise_dispatch",
            reservationWindowStart: "{{futureReservationWindowStart}}",
            reservationWindowEnd: "{{futureReservationWindowEnd}}",
          }),
          headers: expect.objectContaining({
            authorization: "Bearer {{tenantSessionToken}}",
            "x-tenant-id": "10000000-0000-0000-0000-000000000201",
            "idempotency-key": "operational-create-{{runId}}",
          }),
          capture: { tenantBookingId: "data.booking_id" },
        }),
        expect.objectContaining({
          baseUrlEnv: "DRTS_DEV_API_BASE_URL",
          path: expect.stringContaining("dispatch-timeout"),
          headers: expect.objectContaining({
            authorization: "Bearer {{dispatchSessionToken}}",
            "x-tenant-id": "10000000-0000-0000-0000-000000000201",
            "idempotency-key": "operational-dispatch-timeout-{{runId}}",
          }),
          body: {
            timeoutReasonCode: "matching_timeout",
          },
        }),
      ]),
    );
    expect(tenantJourney?.operations).toEqual([
      expect.objectContaining({
        kind: "intent",
        control: "[data-drt-intent='tenant-open-dispatch']",
        targetBaseUrlEnv: "DRTS_DEV_OPS_CONSOLE_BASE_URL",
        expectedPathPattern: "^/dispatch/[^/?#]+$",
      }),
    ]);

    const enterpriseJourney = manifest.journeys.find(
      (j: { id: string }) => j.id === "enterprise-create-read-update-cancel",
    );
    expect(enterpriseJourney).toBeDefined();
    expect(enterpriseJourney?.browserSession).toEqual({
      cookieName: "drts_tenant_session",
      tokenEnv: "DRTS_OPERATIONAL_TENANT_SESSION_TOKEN",
      templateVariable: "tenantSessionToken",
    });
    // The shared-dev acceptance tenant has no active cost center, so since
    // 2026-11-13 /bookings/new hides that field and the review link is enabled
    // without it. Filling `#enterprise-booking-cost-center` there would wait
    // for a control that is not rendered.
    for (const operation of enterpriseJourney.operations) {
      const steps: Array<{ kind: string; control?: string }> =
        operation.before ?? [];
      expect(
        steps.some(
          (step) => step.control === "#enterprise-booking-cost-center",
        ),
        `${operation.name} must not wait for the hidden cost-center field`,
      ).toBe(false);
    }

    const referralJourney = manifest.journeys.find(
      (journey: { id: string }) =>
        journey.id === "referral-create-read-cancel-receipt",
    );
    expect(referralJourney).toBeDefined();
    expect(
      manifest.journeys.filter(
        (j: { firstVisitConsentEvidence?: string }) =>
          j.firstVisitConsentEvidence,
      ),
    ).toEqual([referralJourney]);
    expect(referralJourney.firstVisitConsentEvidence).toBe(
      "privacy-fee-return-same-owner",
    );
    expect(referralJourney.firstVisitRefusalEvidence).toBe(
      "fallback-inactive-same-subject-zero-orders",
    );
    expect(referralJourney.setup).toEqual([
      expect.objectContaining({
        path: "/api/referral/session",
        method: "POST",
        body: {
          action: "demo-bootstrap",
          entrySlug: "yuhe-residence",
          entryHost: "{{referralEntryHost}}",
        },
      }),
    ]);
    expect(
      referralJourney.operations.flatMap(
        (operation: { readback?: { expectedState: string } }) =>
          operation.readback ? [operation.readback.expectedState] : [],
      ),
    ).toEqual(["created", "cancelled"]);
    expect(referralJourney.operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "request",
          name: "create",
          resultIdQueryParam: "orderId",
          resultPage: {
            screen: "trip",
            ready: "[data-drt-operation='referral-cancel']",
          },
        }),
        expect.objectContaining({
          kind: "request",
          name: "cancel",
          requestUrlIncludes: "/api/referral/cancel/{resultId}",
          resultIdQueryParam: "orderId",
          resultPage: { screen: "cancelled", ready: 'text="取消時間"' },
        }),
        expect.objectContaining({
          kind: "absence",
          name: "cancelled-trip-rating",
          control: "[data-drt-operation='referral-rate']",
        }),
        expect.objectContaining({
          kind: "absence",
          name: "receipt",
          control: "[data-drt-operation='referral-receipt']",
        }),
      ]),
    );

    for (const id of [
      "bank-statement-download",
      "channel-statement-download",
    ]) {
      const operation = manifest.journeys.find(
        (journey: { id: string }) => journey.id === id,
      )?.operations[0];
      expect(operation).toEqual(
        expect.objectContaining({ kind: "request", responseKind: "download" }),
      );
      expect(operation.expectedContentTypeIncludes).toBeTruthy();
    }
  });

  it("expects the content type the bank statement route actually returns", () => {
    // The hosted journey runs only after a shared-dev deployment. #3874 turned
    // this download from text into a signed PDF, and the stale expectation was
    // not noticed until the next deployment failed on it.
    const manifest = JSON.parse(
      readFileSync(
        path.join(
          process.cwd(),
          "tests/e2e/fixtures/operational-browser-journeys.json",
        ),
        "utf8",
      ),
    );
    const route = readFileSync(
      path.join(
        process.cwd(),
        "apps/bank-console-web/app/artifacts/statements/[id]/route.ts",
      ),
      "utf8",
    );
    const declared = [...route.matchAll(/"Content-Type": "([^";]+)/g)].map(
      (match) => match[1],
    );
    const operation = manifest.journeys.find(
      (journey: { id: string }) => journey.id === "bank-statement-download",
    )?.operations[0];

    expect(declared).toEqual([operation.expectedContentTypeIncludes]);
  });

  it("does not force statement download anchors through the native download attribute, which drops the per-origin identity-token header on a now-private Cloud Run service", () => {
    // Regression for channel-statement-download: Chromium's <a download> request
    // is issued outside the page navigation that carries
    // page.context().setExtraHTTPHeaders()'s Authorization bearer token, so the
    // now-IAM-gated channel-partner-portal-web origin rejects it and the
    // Playwright download event resolves as "canceled". The server already sets
    // Content-Disposition: attachment with a filename, so the attribute is not
    // needed; bank-console-web's working anchor (tested by
    // bank-statement-download) never carried one.
    const anchorAttributesFor = (filePath: string, marker: string) => {
      const source = readFileSync(path.join(process.cwd(), filePath), "utf8");
      const markerIndex = source.indexOf(marker);
      expect(
        markerIndex,
        `${marker} must exist in ${filePath}`,
      ).toBeGreaterThan(-1);
      const tagStart = source.lastIndexOf("<a", markerIndex);
      const tagEnd = source.indexOf(">", markerIndex);
      expect(tagStart).toBeGreaterThan(-1);
      expect(tagEnd).toBeGreaterThan(tagStart);
      return source.slice(tagStart, tagEnd);
    };

    expect(
      anchorAttributesFor(
        "apps/channel-partner-portal-web/app/statements/[period]/page.tsx",
        'data-drt-operation="channel-statement-download"',
      ),
    ).not.toMatch(/\bdownload=/);
    expect(
      anchorAttributesFor(
        "apps/channel-partner-portal-web/app/dashboard/page.tsx",
        'data-drt-operation="channel-overview-export"',
      ),
    ).not.toMatch(/\bdownload=/);
    expect(
      anchorAttributesFor(
        "apps/bank-console-web/app/statements/page.tsx",
        'data-drt-operation="bank-statement-download"',
      ),
    ).not.toMatch(/\bdownload=/);
  });
});

it("keeps both original Referral cases on real first-version and per-order fee controls", () => {
  const manifest = JSON.parse(
    readFileSync(
      path.join(
        process.cwd(),
        "tests/e2e/fixtures/operational-browser-journeys.json",
      ),
      "utf8",
    ),
  );
  const referrals = manifest.journeys.filter(
    (item: { surface: string }) => item.surface === "referral",
  );
  expect(referrals).toHaveLength(1);
  const create = referrals[0].operations.find(
    (op: { name: string }) => op.name === "create",
  );
  expect(create.before[0]).toEqual({
    kind: "referral-fees",
    control: "[data-drt-operation='referral-fee-agree']",
  });
  expect(create.before.at(-1)).toEqual({
    kind: "click",
    control: "[data-drt-operation='referral-fee-confirm']",
  });
  expect(create.requestUrlIncludes).toBe("/api/referral/booking");
  expect(create.readback.expectedState).toBe("created");
});

type FeeResponse = {
  url(): string;
  request(): { method(): string };
  status(): number;
  headers(): Record<string, string>;
  json(): Promise<unknown>;
};
type FeeStep = { kind: "referral-fees"; control: string };
type FeePage = {
  request: {
    get(url: string, options: { maxRedirects: number }): Promise<FeeResponse>;
  };
  waitForResponse(
    match: (response: FeeResponse) => boolean,
  ): Promise<FeeResponse>;
  locator(control: string): { click(): Promise<void> };
};

function actualBrowserFunction(
  name: string,
  dependencies: Record<string, unknown>,
) {
  const filename =
    process.env.DRTS_OPERATIONAL_BROWSER_UNIT_SOURCE_FILE ??
    path.join(
      process.cwd(),
      "tests/e2e/operational-browser-acceptance.spec.ts",
    );
  const source = ts.createSourceFile(
    filename,
    readFileSync(filename, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const declaration = source.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  if (!declaration) throw new Error(`Actual operational ${name} is missing`);
  const { outputText } = ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  return new Function(
    ...Object.keys(dependencies),
    `${outputText}\nreturn ${name};`,
  )(...Object.values(dependencies)) as (...args: any[]) => any;
}

function actualOperationalFeeSteps() {
  // Execute the actual runner body without registering Playwright tests or
  // starting a browser. Only its Page transport is controlled below.
  const candidateSha = "a".repeat(40);
  const records: Array<Record<string, unknown>> = [];
  const revision = (headers: Record<string, string>) =>
    expect(headers["x-drts-candidate-sha"]).toBe(candidateSha);
  const referralFee = process.env.DRTS_OPERATIONAL_BROWSER_UNIT_SOURCE_FILE
    ? () => {
        throw new Error("The old runner did not have fee projection");
      }
    : actualBrowserFunction("referralFee", {
        expect,
        PASSENGER_FEE_DISCLOSURE_VERSION,
        PASSENGER_FEE_CONTENT_HASH,
      });
  const run = actualBrowserFunction("runSteps", {
    expect: (value: unknown) =>
      value && typeof value === "object" && "click" in value
        ? { toBeVisible: async () => expect(value).toHaveProperty("click") }
        : expect(value),
    referralFee,
    PASSENGER_FEE_DISCLOSURE_VERSION,
    PASSENGER_FEE_CONTENT_HASH,
    expectCandidateRevision: revision,
    record: (entry: Record<string, unknown>) => records.push(entry),
  }) as (
    page: FeePage,
    origin: string,
    steps: FeeStep[],
    lastResultId: null,
    variables: Record<string, string>,
    visit: Record<string, unknown>,
  ) => Promise<void>;
  return { run, records, candidateSha };
}

describe("actual operational first-fee browser response URL", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    "https://referral.example.invalid",
    "https://referral.example.invalid/",
  ])(
    "matches the real browser POST and retains fee ACK readback for %s",
    async (configuredOrigin) => {
      vi.stubEnv("DRTS_DEV_REFERRAL_EMBED_BASE_URL", configuredOrigin);
      const origin = requiredOrigin("DRTS_DEV_REFERRAL_EMBED_BASE_URL");
      const browserUrl = new URL(
        "/api/referral/fees",
        configuredOrigin,
      ).toString();
      const serverTime = "2026-10-21T00:27:12.118Z";
      const { run, records, candidateSha } = actualOperationalFeeSteps();
      let acknowledgedAt: string | null = null;
      let matches: ((response: FeeResponse) => boolean) | undefined;
      let resolveResponse: ((response: FeeResponse) => void) | undefined;
      const response = (
        url: string,
        method: string,
        status: number,
        time: string | null,
      ): FeeResponse => ({
        url: () => url,
        request: () => ({ method: () => method }),
        status: () => status,
        headers: () => ({ "x-drts-candidate-sha": candidateSha }),
        json: async () => ({
          ok: true,
          data: {
            disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
            contentHash: PASSENGER_FEE_CONTENT_HASH,
            acknowledgedAt: time,
            unsafeNewField: "must-not-journal",
          },
        }),
      });
      const get = vi.fn(
        async (url: string, options: { maxRedirects: number }) => {
          expect(url).toBe(browserUrl);
          expect(options.maxRedirects).toBe(0);
          return response(url, "GET", 200, acknowledgedAt);
        },
      );
      const waitForResponse = vi.fn(
        (match: (response: FeeResponse) => boolean) => {
          matches = match;
          return new Promise<FeeResponse>((resolve) => {
            resolveResponse = resolve;
          });
        },
      );
      const click = vi.fn(async () => {
        if (!matches || !resolveResponse)
          throw new Error("Response observer must be installed before consent");
        expect(matches(response(browserUrl, "GET", 200, null))).toBe(false);
        expect(
          matches(response(`${browserUrl}/other`, "POST", 200, null)),
        ).toBe(false);
        const post = response(browserUrl, "POST", 200, serverTime);
        acknowledgedAt = serverTime;
        if (!matches(post))
          throw new Error("Actual fee observer did not match canonical POST");
        resolveResponse(post);
      });
      const locator = vi.fn(() => ({ click }));
      const visit = {
        visitKey: "safe-hash",
        recoveryScope: "ram-only",
        handoffId: "ram-only",
      };
      await run(
        { request: { get }, waitForResponse, locator },
        origin,
        [
          {
            kind: "referral-fees",
            control: "[data-drt-operation='referral-fee-agree']",
          },
        ],
        null,
        {},
        visit,
      );
      expect(get.mock.calls.map(([url]) => url)).toEqual([
        browserUrl,
        browserUrl,
      ]);
      expect(locator).toHaveBeenCalledWith(
        "[data-drt-operation='referral-fee-agree']",
      );
      expect(click).toHaveBeenCalledOnce();
      expect(waitForResponse).toHaveBeenCalledOnce();
      expect(visit).toMatchObject({
        fee: {
          disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
          contentHash: PASSENGER_FEE_CONTENT_HASH,
          acknowledgedAt: serverTime,
        },
      });
      expect(records.map(({ kind }) => kind)).toEqual([
        "referral-first-fee-initial",
        "referral-first-fee-post",
        "referral-first-fee-readback",
      ]);
      expect(JSON.stringify(records)).not.toMatch(
        /ram-only|unsafeNewField|cookie|token/i,
      );
    },
  );

  it.each([
    {
      label: "non-2xx POST",
      postStatus: 403,
      postSha: "a".repeat(40),
      postTime: "2026-10-26T00:00:00Z",
      readTime: "2026-10-26T00:00:00Z",
    },
    {
      label: "redirect POST",
      postStatus: 307,
      postSha: "a".repeat(40),
      postTime: "2026-10-26T00:00:00Z",
      readTime: "2026-10-26T00:00:00Z",
    },
    {
      label: "wrong POST SHA",
      postStatus: 200,
      postSha: "b".repeat(40),
      postTime: "2026-10-26T00:00:00Z",
      readTime: "2026-10-26T00:00:00Z",
    },
    {
      label: "bad POST time",
      postStatus: 200,
      postSha: "a".repeat(40),
      postTime: "invalid",
      readTime: "invalid",
    },
    {
      label: "readback time mismatch",
      postStatus: 200,
      postSha: "a".repeat(40),
      postTime: "2026-10-26T00:00:00Z",
      readTime: "2026-10-26T00:00:01Z",
    },
  ])(
    "rejects $label in the actual first fee UI chain",
    async ({ postStatus, postSha, postTime, readTime }) => {
      const { run, candidateSha, records } = actualOperationalFeeSteps();
      const url = "https://referral.example.invalid/api/referral/fees";
      let respond: ((response: FeeResponse) => void) | undefined;
      const packet = (
        method: string,
        status: number,
        sha: string,
        time: string | null,
      ): FeeResponse => ({
        url: () => url,
        request: () => ({ method: () => method }),
        status: () => status,
        headers: () => ({ "x-drts-candidate-sha": sha }),
        json: async () => ({
          ok: true,
          data: {
            disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
            contentHash: PASSENGER_FEE_CONTENT_HASH,
            acknowledgedAt: time,
          },
        }),
      });
      let reads = 0;
      const get = vi.fn(async () =>
        packet("GET", 200, candidateSha, reads++ === 0 ? null : readTime),
      );
      const page: FeePage = {
        request: { get },
        waitForResponse: () =>
          new Promise((resolve) => {
            respond = resolve;
          }),
        locator: () => ({
          click: async () => {
            if (!respond) throw new Error("POST observer missing");
            respond(packet("POST", postStatus, postSha, postTime));
          },
        }),
      };
      const visit = {
        visitKey: "safe-hash",
        recoveryScope: "RAM",
        handoffId: "RAM",
      };
      await expect(
        run(
          page,
          "https://referral.example.invalid",
          [{ kind: "referral-fees", control: "agree" }],
          null,
          {},
          visit,
        ),
      ).rejects.toThrow();
      expect(
        records.some(({ kind }) => kind === "referral-first-fee-readback"),
      ).toBe(false);
      expect(visit).not.toHaveProperty("fee");
    },
  );

  it.each([
    "https://referral.example.invalid",
    "https://referral.example.invalid/",
  ])(
    "rejects an existing ACK as returning-only, never labels it first for %s",
    async (configuredOrigin) => {
      vi.stubEnv("DRTS_DEV_REFERRAL_EMBED_BASE_URL", configuredOrigin);
      const browserUrl = new URL(
        "/api/referral/fees",
        configuredOrigin,
      ).toString();
      const { run, candidateSha, records } = actualOperationalFeeSteps();
      const get = vi.fn(
        async (url: string, options: { maxRedirects: number }) => ({
          url: () => {
            expect(options.maxRedirects).toBe(0);
            return url;
          },
          request: () => ({ method: () => "GET" }),
          status: () => 200,
          ok: () => true,
          headers: () => ({ "x-drts-candidate-sha": candidateSha }),
          json: async () => ({
            ok: true,
            data: {
              disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
              contentHash: PASSENGER_FEE_CONTENT_HASH,
              acknowledgedAt: "2026-10-21T00:27:12.118Z",
            },
          }),
        }),
      );
      const waitForResponse = vi.fn<FeePage["waitForResponse"]>();
      const locator = vi.fn<FeePage["locator"]>();
      await expect(
        run(
          { request: { get }, waitForResponse, locator },
          requiredOrigin("DRTS_DEV_REFERRAL_EMBED_BASE_URL"),
          [
            {
              kind: "referral-fees",
              control: "[data-drt-operation='referral-fee-agree']",
            },
          ],
          null,
          {},
          { visitKey: "safe" },
        ),
      ).rejects.toThrow();
      expect(get.mock.calls).toHaveLength(1);
      expect(get.mock.calls[0]?.[0]).toBe(browserUrl);
      expect(waitForResponse).not.toHaveBeenCalled();
      expect(locator).not.toHaveBeenCalled();
      expect(records).toEqual([]);
    },
  );

  it.each([
    {
      label: "non-2xx",
      status: 403,
      sha: "a".repeat(40),
      body: {
        ok: true,
        data: {
          disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
          contentHash: PASSENGER_FEE_CONTENT_HASH,
          acknowledgedAt: null,
        },
      },
    },
    {
      label: "redirect",
      status: 307,
      sha: "a".repeat(40),
      body: {
        ok: true,
        data: {
          disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
          contentHash: PASSENGER_FEE_CONTENT_HASH,
          acknowledgedAt: null,
        },
      },
    },
    {
      label: "wrong SHA",
      status: 200,
      sha: "b".repeat(40),
      body: {
        ok: true,
        data: {
          disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
          contentHash: PASSENGER_FEE_CONTENT_HASH,
          acknowledgedAt: null,
        },
      },
    },
    { label: "invalid body", status: 200, sha: "a".repeat(40), body: null },
    {
      label: "wrong version",
      status: 200,
      sha: "a".repeat(40),
      body: {
        ok: true,
        data: {
          disclosureVersion: "outdated",
          contentHash: PASSENGER_FEE_CONTENT_HASH,
          acknowledgedAt: null,
        },
      },
    },
    {
      label: "wrong hash",
      status: 200,
      sha: "a".repeat(40),
      body: {
        ok: true,
        data: {
          disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
          contentHash: "0".repeat(64),
          acknowledgedAt: null,
        },
      },
    },
    {
      label: "wrong time",
      status: 200,
      sha: "a".repeat(40),
      body: {
        ok: true,
        data: {
          disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
          contentHash: PASSENGER_FEE_CONTENT_HASH,
          acknowledgedAt: "invalid",
        },
      },
    },
  ])("fails closed on fee initial $label", async ({ status, sha, body }) => {
    const { run, records } = actualOperationalFeeSteps();
    const get = vi.fn(
      async (url: string, options: { maxRedirects: number }) => ({
        url: () => {
          expect(options.maxRedirects).toBe(0);
          return url;
        },
        request: () => ({ method: () => "GET" }),
        status: () => status,
        headers: () => ({ "x-drts-candidate-sha": sha }),
        json: async () => body,
      }),
    );
    const waitForResponse = vi.fn<FeePage["waitForResponse"]>();
    await expect(
      run(
        { request: { get }, waitForResponse, locator: vi.fn() },
        "https://referral.example.invalid",
        [{ kind: "referral-fees", control: "agree" }],
        null,
        {},
        { visitKey: "safe" },
      ),
    ).rejects.toThrow();
    expect(waitForResponse).not.toHaveBeenCalled();
    expect(records).toEqual([]);
  });
});

it("rejects wrong owner, inactive returning session and unverified readback using actual projection", () => {
  const project = actualBrowserFunction("referralSession", { expect });
  const visit = {
    visitKey: "safe",
    handoffId: "ref_handoff_ram",
    recoveryScope: "owner-bound",
    entryHost: "host.example.invalid",
  };
  const body = {
    ok: true,
    session: {
      handoffId: visit.handoffId,
      recoveryScope: visit.recoveryScope,
      partnerEntrySlug: "yuhe-residence",
      entryHost: visit.entryHost,
      identityActive: true,
      consent: { grantedAt: "2026-10-26T01:02:03Z", bundleVersion: "v1" },
    },
    data: {
      active: true,
      session: { recoveryScope: visit.recoveryScope },
      identity: {
        recovery_scope: visit.recoveryScope,
        handoff_id: visit.handoffId,
        partner_entry_slug: "yuhe-residence",
        entry_host: visit.entryHost,
        identity_active: true,
      },
    },
  };
  expect(project(body, visit, true)).toMatchObject({
    identityActive: true,
    privacyGranted: true,
  });
  const initial = {
    ok: true,
    session: {
      ...body.session,
      identityActive: false,
      consent: { grantedAt: null, bundleVersion: null },
    },
  };
  expect(project(initial, visit, false)).toMatchObject({
    identityActive: false,
    privacyGranted: false,
  });
  expect(() => project(body, visit, false)).toThrow();
  expect(() =>
    project(
      { ...body, session: { ...body.session, entryHost: "wrong-host" } },
      visit,
      true,
    ),
  ).toThrow();
  expect(() =>
    project(
      { ...body, session: { ...body.session, recoveryScope: "other" } },
      visit,
      true,
    ),
  ).toThrow();
  expect(() =>
    project(
      {
        ...body,
        data: {
          ...body.data,
          identity: { ...body.data.identity, recovery_scope: "other" },
        },
      },
      visit,
      true,
    ),
  ).toThrow();
  expect(() =>
    project(
      { ...body, session: { ...body.session, identityActive: false } },
      visit,
      true,
    ),
  ).toThrow();
  expect(() =>
    project(
      {
        ...body,
        session: {
          ...body.session,
          consent: { ...body.session.consent, grantedAt: null },
        },
      },
      visit,
      true,
    ),
  ).toThrow();
});

describe("actual native privacy form and canonical session readback", () => {
  const origin = "https://referral.example.invalid";
  const visit = {
    visitKey: "safe-hash",
    recoveryScope: "RAM-scope",
    handoffId: "ref_handoff_RAM",
    entryHost: "host.example.invalid",
  };
  async function probe(
    change: {
      status?: number;
      sha?: string;
      readStatus?: number;
      owner?: string;
      active?: boolean;
      body?: unknown;
    } = {},
  ) {
    const records: Array<Record<string, unknown>> = [];
    const revision = (headers: Record<string, string>) =>
      expect(headers["x-drts-candidate-sha"]).toBe("a".repeat(40));
    const run = actualBrowserFunction("observeReferralPrivacyConsent", {
      expect,
      expectCandidateRevision: revision,
      referralSession: actualBrowserFunction("referralSession", { expect }),
      record: (entry: Record<string, unknown>) => records.push(entry),
    });
    const url = origin + "/api/referral/session";
    const read = vi.fn(
      async (path: string, options: { maxRedirects: number }) => {
        expect(path).toBe(url);
        expect(options.maxRedirects).toBe(0);
        return {
          status: () => change.readStatus ?? 200,
          headers: () => ({
            "x-drts-candidate-sha": change.sha ?? "a".repeat(40),
          }),
          json: async () =>
            change.body ?? {
              ok: true,
              session: {
                recoveryScope: change.owner ?? visit.recoveryScope,
                handoffId: visit.handoffId,
                entryHost: visit.entryHost,
                partnerEntrySlug: "yuhe-residence",
                identityActive: change.active ?? true,
                consent: {
                  grantedAt: "2026-10-26T01:02:03Z",
                  bundleVersion: "v1",
                },
              },
              data: {
                active: true,
                session: { recoveryScope: visit.recoveryScope },
                identity: {
                  recovery_scope: visit.recoveryScope,
                  handoff_id: visit.handoffId,
                  entry_host: visit.entryHost,
                  partner_entry_slug: "yuhe-residence",
                  identity_active: true,
                },
              },
            },
        };
      },
    );
    let observed: ((response: FeeResponse) => boolean) | undefined;
    let resolvePost: ((response: FeeResponse) => void) | undefined;
    const page = {
      request: { get: read },
      waitForResponse: (predicate: typeof observed) => {
        observed = predicate;
        return new Promise((resolve) => {
          resolvePost = resolve;
        });
      },
    };
    const control = {
      click: vi.fn(async () => {
        if (!observed || !resolvePost)
          throw new Error("form POST observer not installed");
        const response: FeeResponse = {
          url: () => url,
          request: () => ({ method: () => "POST" }),
          status: () => change.status ?? 303,
          headers: () => ({
            "x-drts-candidate-sha": change.sha ?? "a".repeat(40),
          }),
          json: async () => {
            throw new Error("native redirect is not JSON");
          },
        };
        expect(
          observed({ ...response, request: () => ({ method: () => "GET" }) }),
        ).toBe(false);
        expect(observed(response)).toBe(true);
        resolvePost(response);
      }),
    };
    return {
      result: run(
        page,
        origin,
        visit,
        control,
        Promise.resolve(),
      ) as Promise<void>,
      records,
      read,
      control,
    };
  }
  it("accepts POST 303 then authenticated owner-bound active readback", async () => {
    const { result, records, read, control } = await probe();
    await result;
    expect(control.click).toHaveBeenCalledWith({ noWaitAfter: true });
    expect(read).toHaveBeenCalledOnce();
    expect(records.map(({ kind }) => kind)).toEqual([
      "referral-first-privacy-post",
      "referral-first-privacy-readback",
    ]);
    expect(JSON.stringify(records)).not.toMatch(
      /RAM-|ref_handoff|cookie|token|body/i,
    );
  });
  it("rejects stale method-preserving POST 307 before canonical GET", async () => {
    const { result, records, read } = await probe({ status: 307 });
    await expect(result).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(records).toEqual([]);
  });
  it.each([
    { label: "non-redirect POST", status: 200 },
    { label: "POST failure", status: 403 },
    { label: "wrong SHA", sha: "b".repeat(40) },
    { label: "GET redirect", readStatus: 307 },
    { label: "wrong owner", owner: "other" },
    { label: "inactive readback", active: false },
    { label: "invalid GET body", body: { ok: true } },
  ])("rejects $label without recording privacy readback", async (change) => {
    const { result, records } = await probe(change);
    await expect(result).rejects.toThrow();
    expect(
      records.some(({ kind }) => kind === "referral-first-privacy-readback"),
    ).toBe(false);
  });
});

describe("actual same-owner referral return after first consent", () => {
  const origin = "https://referral.example.invalid";
  const now = "2026-10-26T01:02:03Z";
  const fee = {
    disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
    contentHash: PASSENGER_FEE_CONTENT_HASH,
    acknowledgedAt: now,
  };
  const visit = {
    visitKey: "safe-hash",
    recoveryScope: "RAM-only",
    handoffId: "ref_handoff_RAM-only",
    entryHost: "host.example.invalid",
    fee,
  };

  async function probe(
    change: {
      owner?: string;
      sha?: string;
      fee?: Partial<typeof fee>;
      sessionStatus?: number;
      feeStatus?: number;
      routeStatus?: number;
      returnPost?: string;
      inactive?: boolean;
    } = {},
  ) {
    const records: Array<Record<string, unknown>> = [];
    const revision = (headers: Record<string, string>) =>
      expect(headers["x-drts-candidate-sha"]).toBe("a".repeat(40));
    const run = actualBrowserFunction("observeReferralReturn", {
      expect,
      expectCandidateRevision: revision,
      referralSession: actualBrowserFunction("referralSession", { expect }),
      referralFee: actualBrowserFunction("referralFee", {
        expect,
        PASSENGER_FEE_DISCLOSURE_VERSION,
        PASSENGER_FEE_CONTENT_HASH,
      }),
      record: (entry: Record<string, unknown>) => records.push(entry),
      navigate: async (_page: unknown, _origin: string, route: string) => {
        expect(route).toContain("state=handoff");
        if (change.returnPost)
          handler?.({
            url: () => origin + change.returnPost,
            method: () => "POST",
          });
        return {
          status: () => change.routeStatus ?? 200,
          headers: () => ({
            "x-drts-candidate-sha": change.sha ?? "a".repeat(40),
          }),
        };
      },
    });
    let handler:
      | ((request: { url(): string; method(): string }) => void)
      | undefined;
    const off = vi.fn(() => {
      handler = undefined;
    });
    const get = vi.fn(
      async (url: string, options: { maxRedirects: number }) => {
        expect(options.maxRedirects).toBe(0);
        const session = url.endsWith("/session");
        return {
          status: () =>
            session ? (change.sessionStatus ?? 200) : (change.feeStatus ?? 200),
          headers: () => ({
            "x-drts-candidate-sha": change.sha ?? "a".repeat(40),
          }),
          json: async () =>
            session
              ? {
                  ok: true,
                  session: {
                    handoffId: visit.handoffId,
                    recoveryScope: change.owner ?? visit.recoveryScope,
                    partnerEntrySlug: "yuhe-residence",
                    entryHost: visit.entryHost,
                    identityActive: !change.inactive,
                    consent: { grantedAt: now, bundleVersion: "v1" },
                  },
                  data: {
                    active: true,
                    session: { recoveryScope: visit.recoveryScope },
                    identity: {
                      recovery_scope: visit.recoveryScope,
                      handoff_id: visit.handoffId,
                      partner_entry_slug: "yuhe-residence",
                      entry_host: visit.entryHost,
                      identity_active: true,
                    },
                  },
                }
              : { ok: true, data: { ...fee, ...change.fee } },
        };
      },
    );
    const page = {
      request: { get },
      on: vi.fn((_event: string, fn: typeof handler) => {
        handler = fn;
      }),
      off,
    };
    return {
      result: run(page, origin, visit) as Promise<void>,
      records,
      get,
      off,
    };
  }

  it("records exact returning GET only, without credentials", async () => {
    const { result, records, get, off } = await probe();
    await result;
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      origin + "/api/referral/session",
      origin + "/api/referral/fees",
    ]);
    expect(off).toHaveBeenCalledOnce();
    expect(records).toEqual([
      expect.objectContaining({
        kind: "referral-same-owner-return",
        visitKey: visit.visitKey,
        sessionStatus: 200,
        feeStatus: 200,
        ...fee,
      }),
    ]);
    expect(JSON.stringify(records)).not.toMatch(
      /RAM-only|ref_handoff|cookie|token/i,
    );
  });
  it.each([
    { label: "wrong owner", owner: "another" },
    { label: "missing active session", inactive: true },
    { label: "bad SHA", sha: "b".repeat(40) },
    { label: "route redirect", routeStatus: 307 },
    { label: "session redirect", sessionStatus: 307 },
    { label: "fee forbidden", feeStatus: 403 },
    { label: "version drift", fee: { disclosureVersion: "other" } },
    { label: "hash drift", fee: { contentHash: "0".repeat(64) } },
    { label: "time drift", fee: { acknowledgedAt: "2026-10-26T01:02:04Z" } },
    { label: "new fee POST", returnPost: "/api/referral/fees" },
    { label: "new bootstrap POST", returnPost: "/api/referral/session" },
  ])("refuses $label without a successful return record", async (change) => {
    const { result, records, off } = await probe(change);
    await expect(result).rejects.toThrow();
    expect(records).toEqual([]);
    expect(off).toHaveBeenCalledOnce();
  });
});

function actualClosedPdfFailureFacts() {
  const filename = path.join(
    process.cwd(),
    "tests/e2e/owned-referral-business-journey/owned-business.spec.ts",
  );
  const source = ts.createSourceFile(
    filename,
    readFileSync(filename, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const declaration = source.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) &&
      node.name?.text === "closedPdfFailureFacts",
  );
  if (!declaration) throw new Error("Actual PDF failure classifier is missing");
  const { outputText } = ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  const classify: (error: unknown) => {
    nativeFailureClass: string;
    nativeCauseCode: string;
  } = new Function(`${outputText}\nreturn closedPdfFailureFacts;`)();
  return classify;
}

describe("actual hosted PDF closed failure facts", () => {
  it("retains standard classes and known codes without reading message or stack", () => {
    const classify = actualClosedPdfFailureFacts();
    const sensitive = vi.fn(() => {
      throw new Error("must not inspect");
    });
    for (const name of [
      "Error",
      "ReferenceError",
      "TypeError",
      "RangeError",
      "SyntaxError",
      "TimeoutError",
      "AbortError",
    ]) {
      const error = Object.defineProperties(
        { name, cause: { code: "ERR_REQUIRE_ASYNC_MODULE" } },
        {
          message: { get: sensitive },
          stack: { get: sensitive },
        },
      );
      expect(classify(error)).toEqual({
        nativeFailureClass: name,
        nativeCauseCode: "ERR_REQUIRE_ASYNC_MODULE",
      });
    }
    expect(sensitive).not.toHaveBeenCalled();
    expect(classify({ name: "Error", code: "ENOENT" })).toEqual({
      nativeFailureClass: "Error",
      nativeCauseCode: "ENOENT",
    });
  });

  it("does not serialize unknown names, codes, messages or nested causes", () => {
    expect(
      actualClosedPdfFailureFacts()({
        name: "nonstandard private name",
        code: "nonstandard private code",
        message: "private message",
        stack: "private stack",
        cause: {
          code: "nonstandard private cause",
          message: "private cause message",
        },
      }),
    ).toEqual({ nativeFailureClass: "UNKNOWN", nativeCauseCode: "UNKNOWN" });
  });

  it("keeps throwing metadata accessors unknown without replacing the error", () => {
    const accessor = () => {
      throw new Error("private accessor failure");
    };
    const error = Object.defineProperties(
      {},
      {
        name: { get: accessor },
        code: { get: accessor },
        cause: { get: accessor },
      },
    );
    expect(actualClosedPdfFailureFacts()(error)).toEqual({
      nativeFailureClass: "UNKNOWN",
      nativeCauseCode: "UNKNOWN",
    });
  });
});

describe("C125 full document family, Case attachment, and cross-role manifest contract", () => {
  it("declares driver/vehicle supply families, contracts, PNG/JPEG photos via other, canonical Case resolution, and cross-role denial probes", () => {
    const manifestPath = path.join(
      process.cwd(),
      "tests/e2e/fixtures/operational-browser-journeys.json",
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const acceptance = manifest.documentAcceptance;
    expect(acceptance).toBeDefined();
    expect(acceptance.id).toBe(
      "c125-document-storage-scan-readback-role-matrix",
    );
    expect(acceptance.baseUrlEnv).toBe(
      "DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL",
    );

    const setup = acceptance.setup as Array<Record<string, any>>;
    expect(setup.length).toBe(69);
    const docUploads = setup.filter((item) => item.kind === "document-upload");
    expect(docUploads.length).toBe(15);

    for (const upload of docUploads) {
      expect(upload.reviewerBaseUrlEnv).toBe(
        "DRTS_DEV_PLATFORM_ADMIN_BASE_URL",
      );
      expect(upload.intentBody?.documentType).not.toBe("photo");
      expect(upload.confirmBody?.documentType).not.toBe("photo");
    }

    const driverUploads = docUploads.filter((item) =>
      String(item.intentPath).includes("{{c125DriverSubmissionId}}"),
    );
    expect(driverUploads.map((item) => item.intentBody.documentType)).toEqual([
      "professional_driver_license",
      "taxi_driver_registration",
      "fleet_participation_contract",
      "driver_management_contract",
      "other",
      "other",
    ]);
    expect(driverUploads.map((item) => item.intentBody.contentType)).toEqual([
      "application/pdf",
      "application/pdf",
      "application/pdf",
      "application/pdf",
      "image/png",
      "image/jpeg",
    ]);

    const vehicleUploads = docUploads.filter((item) =>
      String(item.intentPath).includes("{{c125VehicleSubmissionId}}"),
    );
    expect(vehicleUploads.map((item) => item.intentBody.documentType)).toEqual([
      "vehicle_registration",
      "insurance_policy",
      "fleet_participation_contract",
      "vehicle_management_contract",
      "other",
      "other",
    ]);
    expect(vehicleUploads.map((item) => item.intentBody.contentType)).toEqual([
      "application/pdf",
      "application/pdf",
      "application/pdf",
      "application/pdf",
      "image/png",
      "image/jpeg",
    ]);

    const caseResolution = setup.find(
      (item) => item.kind === "fleet-editable-case",
    );
    expect(caseResolution).toEqual({
      kind: "fleet-editable-case",
      expectedFleetPartnerId: "fleet-demo-001",
      periodMonths: ["2026-03", "2026-06"],
      capture: {
        c125CaseId: "caseId",
        c125CaseFleetId: "fleetPartnerId",
      },
    });
    expect(JSON.stringify(acceptance)).not.toContain("CASE-CP-20260301-001");
    expect(JSON.stringify(acceptance)).not.toContain("METRO_FLEET");

    const caseUploads = docUploads.filter((item) =>
      String(item.intentPath).includes("/cases/{{c125CaseId}}/attachments/"),
    );
    expect(caseUploads.map((item) => item.intentBody.contentType)).toEqual([
      "application/pdf",
      "image/png",
      "image/jpeg",
    ]);

    const roleProbes = setup.filter(
      (item) => item.kind === "role-access-probe",
    );
    expect(roleProbes.length).toBe(37);
    const ownFleetUploadUrlProbes = roleProbes.filter(
      (item) =>
        item.role === "own_fleet" &&
        String(item.path).endsWith("/documents/upload-url"),
    );
    expect(ownFleetUploadUrlProbes.length).toBe(2);
    for (const probe of ownFleetUploadUrlProbes) {
      expect(probe.expectedStatus).toEqual([400, 422]);
      expect(String(probe.body?.originalFileName ?? "").trim()).toBe("");
    }
    const probedRoles = new Set(roleProbes.map((item) => item.role));
    expect(probedRoles).toEqual(
      new Set([
        "own_fleet",
        "foreign_fleet",
        "tenant_admin",
        "tenant_ops",
        "driver",
        "ops_non_reviewer",
        "system",
        "unauthenticated",
        "invalid_session",
      ]),
    );
    const adminReviewerProbes = roleProbes.filter((item) =>
      String(item.path).startsWith(
        "/control-plane-proxy/admin/fleet-partners/",
      ),
    );
    expect(adminReviewerProbes.length).toBeGreaterThanOrEqual(14);
    expect(
      adminReviewerProbes.every(
        (item) => item.baseUrlEnv === "DRTS_DEV_PLATFORM_ADMIN_BASE_URL",
      ),
    ).toBe(true);
  });
});

// Execute the actual first-visit runner functions and actual API helpers. Only
// external Page/HTTP ports are controlled, with the canonical wire contracts.
describe("actual original first-visit refusal chain", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  const origin = "https://referral.example.invalid";
  const host = "host.example.invalid";
  const api = "https://api.example.invalid";
  const sha = "a".repeat(40);
  const handoffId = "ref_handoff_00000000-0000-4000-8000-000000000001";
  const scope = "c".repeat(64);
  async function probe(change: Record<string, any> = {}) {
    vi.stubEnv("DRTS_CANDIDATE_SHA", sha);
    vi.stubEnv("DRTS_DEV_API_BASE_URL", api);
    vi.stubEnv(
      "DRTS_OPERATIONAL_REFERRAL_FIRST_VISIT_API_ID_TOKEN",
      "private-WIF",
    );
    vi.stubEnv(
      "DRTS_OPERATIONAL_OPS_NON_REVIEWER_SESSION_TOKEN",
      "private-Ops",
    );
    const records: Array<Record<string, unknown>> = [];
    const sequence: string[] = [];
    let sessionEstablished = false;
    let requests:
      | ((r: { url(): string; method(): string }) => void)
      | undefined;
    let orderReads = 0;
    vi.stubGlobal(
      "fetch",
      async (input: string | URL, options: RequestInit) => {
        const url = new URL(input);
        expect(url.origin).toBe(api);
        const reply = (data: unknown, status = 200) =>
          new Response(JSON.stringify({ data }), {
            status,
            headers: { "x-drts-candidate-sha": sha },
          });
        if (url.pathname.endsWith("/entries/yuhe-residence")) {
          expect(options.headers).toEqual({});
          return reply({
            entry_slug: "yuhe-residence",
            entry_host: host,
            tenant_id: "private-tenant",
            partner_id: "private-partner",
            program_id: "private-program",
          });
        }
        if (url.pathname.endsWith("referral-embed-handoff")) {
          expect(options.headers).toEqual({
            "content-type": "application/json",
            "x-drts-google-id-token": "private-WIF",
          });
          sequence.push("issue");
          expect(JSON.parse(String(options.body)).consentBundle).toBeNull();
          return reply(
            {
              handoff_id: handoffId,
              artifact: "x".repeat(32),
              token_type: "SingleUse",
              expires_in: "120s",
              expires_at: "2099-01-01T00:00:00Z",
              partner_entry_slug: "yuhe-residence",
              entry_host: host,
              drts_passenger_id: "private-passenger",
              consent_required: true,
              consent_bundle_version: null,
            },
            change.issueStatus ?? 201,
          );
        }
        if (url.pathname === "/api/auth/session") {
          sequence.push("ops-session");
          return reply({
            active: true,
            identity: {
              realm: "ops",
              actor_type: "ops_user",
              roles: ["ops_user"],
              scopes: ["owned:read"],
            },
          });
        }
        if (url.pathname === "/api/orders") {
          sequence.push("orders");
          orderReads++;
          return reply({
            items:
              change.afterOrder && orderReads === 2
                ? [
                    {
                      order_id: "private-order",
                      passenger: { passenger_id: "private-passenger" },
                      tenant_id: "private-tenant",
                      partner_id: "private-partner",
                      partner_program_id: "private-program",
                      partner_entry_slug: "yuhe-residence",
                    },
                  ]
                : [],
          });
        }
        throw new Error("unexpected external request");
      },
    );
    const body = (fields: Record<string, unknown> = {}) => ({
      ok: true,
      nextPath:
        "/embed/yuhe-residence?state=consent&entryHost=" +
        encodeURIComponent(host),
      session: {
        handoffId,
        recoveryScope: scope,
        partnerEntrySlug: "yuhe-residence",
        entryHost: host,
        identityActive: false,
        consent: { grantedAt: null, bundleVersion: null },
        ...fields,
      },
    });
    const response = (payload: unknown, status = 200, revision = sha) => ({
      status: () => status,
      headers: () => ({ "x-drts-candidate-sha": revision }),
      json: async () => payload,
    });
    const post = vi.fn(async (url: string, options: any) => {
      expect(url).toBe(origin + "/api/referral/session");
      expect(options.maxRedirects).toBe(0);
      expect(options.data.entrySlug).toBe("yuhe-residence");
      expect(options.data.entryHost).toBe(host);
      if (options.data.action === "exchange") {
        expect(sessionEstablished).toBe(false);
        expect(options.data.artifact).toBe("x".repeat(32));
        sequence.push("exchange");
        sessionEstablished = true;
        return response(
          body(change.exchangeFields),
          change.exchangeStatus,
          change.exchangeSha,
        );
      }
      expect(options.data).toEqual({
        action: "demo-bootstrap",
        entrySlug: "yuhe-residence",
        entryHost: host,
      });
      expect(sessionEstablished).toBe(true);
      expect(page.context()).toBe(context);
      sequence.push("same-context-readback");
      if (change.readPost)
        requests?.({
          url: () => origin + change.readPost,
          method: () => "POST",
        });
      return response(
        change.readBody ?? body(change.readFields),
        change.readStatus,
        change.readSha,
      );
    });
    const activeGet = vi.fn(async (url: string, options: any) => {
      expect(sessionEstablished).toBe(true);
      if (new URL(url).pathname === "/embed/yuhe-residence") {
        sequence.push("fallback-read");
        return response({}, change.fallbackStatus, change.fallbackSha);
      }
      expect(url).toBe(origin + "/api/referral/active");
      expect(options.maxRedirects).toBe(0);
      sequence.push("active-rejection");
      return response(
        {
          ok: false,
          error: { code: change.activeCode ?? "REFERRAL_SESSION_REQUIRED" },
        },
        change.activeStatus ?? 401,
        change.activeSha,
      );
    });
    const visible = { isControl: true };
    const control = {
      ...visible,
      click: vi.fn(async () => {
        expect(requests).toBeDefined();
        expect(sequence.slice(-2)).toEqual(["ops-session", "orders"]);
        sequence.push("click-refuse");
        if (change.clickPost)
          requests?.({
            url: () => origin + change.clickPost,
            method: () => "POST",
          });
      }),
    };
    const fallbackUrl = new URL(
      `/embed/yuhe-residence?state=${change.fallbackState ?? "fallback"}&entryHost=${host}`,
      origin,
    );
    const off = vi.fn(() => {
      requests = undefined;
    });
    const context: any = { request: { post } };
    const page = {
      context: () => context,
      url: () => fallbackUrl.toString(),
      request: { get: activeGet },
      on: (event: string, observer: typeof requests) => {
        expect(event).toBe("request");
        requests = observer;
      },
      off,
      getByRole: (role: string, options: any) => {
        expect(role).toBe("link");
        expect(options).toEqual({ name: "暫不使用", exact: true });
        return control;
      },
      locator: () => visible,
      waitForURL: async (matches: (url: URL) => boolean) => {
        expect(matches(fallbackUrl)).toBe(true);
      },
    };
    const browserExpect = (value: any, message?: string) =>
      value?.isControl
        ? { toBeVisible: async () => {} }
        : expect(value, message);
    const deps = {
      expect: browserExpect,
      createHash,
      interactionTimeoutMs: 10,
      prepareOperationalReferralHandoff,
      observeOperationalReferralZeroOrders,
      OperationalReferralEvidenceError,
      referralSession: actualBrowserFunction("referralSession", { expect }),
      record: (entry: Record<string, unknown>) => records.push(entry),
      expectCandidateRevision: (headers: Record<string, string>) =>
        expect(headers["x-drts-candidate-sha"]).toBe(sha),
      navigate: async (_page: unknown, _origin: string, route: string) => {
        expect(route).toContain("state=consent");
        sequence.push("return-consent");
        if (change.returnPost)
          requests?.({
            url: () => origin + change.returnPost,
            method: () => "POST",
          });
        return response({}, change.returnStatus, change.returnSha);
      },
    };
    const prepare = actualBrowserFunction("prepareFirstReferralVisit", deps);
    const refuse = actualBrowserFunction("observeReferralRefusal", deps);
    const result = (async () => {
      const visit = await prepare(page, origin, host);
      await refuse(page, origin, visit);
    })();
    return { result, records, sequence, post, activeGet, control, off };
  }
  it("executes one issuer/exchange, visible refusal, same-session inactive readback, before0/after0 then preserves consent continuation", async () => {
    const { result, records, sequence, post, off } = await probe();
    await result;
    expect(sequence).toEqual([
      "issue",
      "exchange",
      "ops-session",
      "orders",
      "click-refuse",
      "fallback-read",
      "active-rejection",
      "same-context-readback",
      "ops-session",
      "orders",
      "return-consent",
    ]);
    expect(post).toHaveBeenCalledTimes(2);
    expect(off).toHaveBeenCalledOnce();
    expect(
      records
        .filter((r) => r.kind === "referral-first-refusal-zero-orders")
        .map((r) => [r.phase, r.count]),
    ).toEqual([
      ["before-refusal", 0],
      ["after-refusal", 0],
    ]);
    expect(records.at(-1)).toMatchObject({
      state: "fallback",
      grantConsentPosts: 0,
      bookingPosts: 0,
      activeStatus: 401,
    });
    expect(new Set(records.map((r) => r.visitKey)).size).toBe(1);
    expect(JSON.stringify(records)).not.toMatch(
      /private-|ref_handoff_|xxxx|cccc|cookie|artifact/i,
    );
  });
  it("keeps route-scope 403 actionable without recording a refusal pass or leaking issuer payload", async () => {
    const { result, records } = await probe({ issueStatus: 403 });
    await expect(result).rejects.toThrow(
      /^Referral evidence POST \/api\/partner\/ingress\/referral-embed-handoff failed: HTTP 403$/,
    );
    expect(records).toEqual([]);
  });
  it.each([
    { label: "exchange non-200", exchangeStatus: 403 },
    { label: "exchange wrong SHA", exchangeSha: "b".repeat(40) },
    { label: "exchange wrong handoff", exchangeFields: { handoffId: "other" } },
    { label: "fallback mismatch", fallbackState: "consent" },
    { label: "fallback non-200", fallbackStatus: 503 },
    { label: "fallback wrong SHA", fallbackSha: "b".repeat(40) },
    { label: "grant consent on click", clickPost: "/api/referral/session" },
    { label: "booking during readback", readPost: "/api/referral/booking" },
    { label: "grant consent on return", returnPost: "/api/referral/session" },
    { label: "read non-200", readStatus: 401 },
    { label: "read wrong SHA", readSha: "b".repeat(40) },
    { label: "missing readback", readBody: { ok: true } },
    { label: "changed subject scope", readFields: { recoveryScope: "other" } },
    {
      label: "missing subject scope",
      readFields: { recoveryScope: undefined },
    },
    { label: "changed handoff", readFields: { handoffId: "other" } },
    { label: "changed entry", readFields: { partnerEntrySlug: "other" } },
    { label: "changed host", readFields: { entryHost: "other" } },
    { label: "active identity", readFields: { identityActive: true } },
    {
      label: "consent already granted",
      readFields: { consent: { grantedAt: "2026-10-27T01:00:00Z" } },
    },
    {
      label: "inactive bundle",
      readFields: {
        consent: { grantedAt: null, bundleVersion: "private-value" },
      },
    },
    { label: "after nonzero", afterOrder: true },
    { label: "active access accepted", activeStatus: 200 },
    { label: "wrong active rejection", activeCode: "UPSTREAM_UNAVAILABLE" },
    { label: "active wrong SHA", activeSha: "b".repeat(40) },
    { label: "return non-200", returnStatus: 503 },
    { label: "return wrong SHA", returnSha: "b".repeat(40) },
  ])("rejects $label without publishing successful refusal", async (change) => {
    const { result, records } = await probe(change);
    await expect(result).rejects.toThrow();
    expect(records.some((r) => r.kind === "referral-first-refusal")).toBe(
      false,
    );
  });
});

describe("operational driver onboarding contact fixture contract", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function createSupplySubmissionService() {
    const repository = new SupplySubmissionRepository();
    const regulatoryRegistryService = {
      listVehicles: () => [],
      listDrivers: () => [],
    } as unknown as RegulatoryRegistryService;
    const auditNotificationService = new AuditNotificationService();
    const service = new SupplySubmissionService(
      repository,
      regulatoryRegistryService,
      auditNotificationService,
    );
    return { service, repository, auditNotificationService };
  }

  async function seedDriverRequiredDocuments(
    repository: SupplySubmissionRepository,
    fleetPartnerId: string,
    submissionId: string,
  ) {
    const documents: SupplyDocumentRecord[] = (
      ["professional_driver_license", "taxi_driver_registration"] as const
    ).map((documentType) => ({
      documentId: randomUUID(),
      fleetPartnerId,
      submissionId,
      documentType,
      fileObjectKey: `unit-test/${submissionId}/${documentType}.pdf`,
      originalFileName: `${documentType}.pdf`,
      contentType: "application/pdf",
      fileSize: 1,
      checksumSha256: "a".repeat(64),
      effectiveFrom: null,
      effectiveUntil: null,
      reviewStatus: "pending",
      reviewComment: null,
      uploadedBy: "fleet-operational-unit",
      uploadedAt: "2026-12-04T05:00:00.000Z",
    }));
    await repository.persistChanges({ documents });
  }

  it("proves all three manifest driver fixture paths satisfy the enabled onboarding contact contract, reproduce 409 without email, and use reserved non-routable contacts", async () => {
    vi.stubEnv("DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED", "true");
    const manifest = JSON.parse(
      readFileSync(
        path.join(
          process.cwd(),
          "tests/e2e/fixtures/operational-browser-journeys.json",
        ),
        "utf8",
      ),
    );

    const driverPaths = [
      {
        id: manifest.journeys[2].id as string,
        expectedEmail: "operational-fleet-driver@reserved.invalid",
        expectedMobile: "+886900000001",
        step: manifest.journeys[2].setup[0],
        exerciseWithdrawResubmit: true,
      },
      {
        id: manifest.journeys[3].id as string,
        expectedEmail: "operational-admin-driver@reserved.invalid",
        expectedMobile: "+886900000002",
        step: manifest.journeys[3].setup[0],
        exerciseWithdrawResubmit: false,
      },
      {
        id: manifest.documentAcceptance.id as string,
        expectedEmail: "operational-c125-driver@reserved.invalid",
        expectedMobile: "+886900000003",
        step: manifest.documentAcceptance.setup[0],
        exerciseWithdrawResubmit: false,
      },
    ];

    expect(driverPaths.map((p) => p.id)).toEqual([
      "fleet-submit-read-withdraw-resubmit",
      "admin-review-approve-readback",
      "c125-document-storage-scan-readback-role-matrix",
    ]);

    for (const entry of driverPaths) {
      expect(
        isOperationalDriverCreateSetup(entry.step.method, entry.step.path),
      ).toBe(true);
      const runId = `${entry.id}-${Date.now().toString(36)}`;
      const materializedBody = materializeValue(entry.step.body, {
        runId,
      }) as Record<string, unknown>;

      // Safe fixture contract matches production API normalizers and reserved conventions.
      const safeContact = assertSafeOperationalDriverContactFixture(
        materializedBody,
        `${entry.id} manifest fixture`,
      );
      expect(safeContact).toEqual({
        email: entry.expectedEmail,
        mobile: entry.expectedMobile,
      });
      expect(safeContact.email.endsWith("@reserved.invalid")).toBe(true);
      expect(safeContact.mobile).toMatch(/^\+8869000000[0-9]{2}$/);
      expect(normalizeDriverOnboardingEmail(materializedBody.email)).toBe(
        entry.expectedEmail,
      );
      expect(normalizeDriverOnboardingMobile(materializedBody.mobile)).toBe(
        entry.expectedMobile,
      );

      // Source-derived pre-fix defect reproduction: omitting email creates a
      // draft with email=null and fails submit with HTTP 409 DRIVER_ONBOARDING_EMAIL_INVALID.
      const preFixBody = { ...materializedBody };
      delete preFixBody.email;
      const before = createSupplySubmissionService();
      const createdBefore = await before.service.createDriverDraft(
        "fleet-demo-001",
        "fleet-operational-unit",
        preFixBody as never,
      );
      expect(createdBefore.driverDraft?.email).toBeNull();
      await seedDriverRequiredDocuments(
        before.repository,
        "fleet-demo-001",
        createdBefore.submission.submissionId,
      );
      await expect(
        before.service.submitSupplySubmission(
          "fleet-demo-001",
          createdBefore.submission.submissionId,
          "fleet-operational-unit",
          { expectedRevisionNo: 1 },
        ),
      ).rejects.toMatchObject({
        status: 409,
        code: "DRIVER_ONBOARDING_EMAIL_INVALID",
      });

      // Repaired manifest payload succeeds under the enabled contract.
      const after = createSupplySubmissionService();
      const createdAfter = await after.service.createDriverDraft(
        "fleet-demo-001",
        "fleet-operational-unit",
        materializedBody as never,
      );
      expect(createdAfter.driverDraft).toMatchObject({
        email: entry.expectedEmail,
        mobile: entry.expectedMobile,
      });
      await seedDriverRequiredDocuments(
        after.repository,
        "fleet-demo-001",
        createdAfter.submission.submissionId,
      );
      const submitted = await after.service.submitSupplySubmission(
        "fleet-demo-001",
        createdAfter.submission.submissionId,
        "fleet-operational-unit",
        { expectedRevisionNo: 1 },
      );
      expect(submitted.submission.status).toBe("submitted");

      if (entry.exerciseWithdrawResubmit) {
        const withdrawn = await after.service.withdrawSupplySubmission(
          "fleet-demo-001",
          createdAfter.submission.submissionId,
          "fleet-operational-unit",
          { expectedRevisionNo: submitted.submission.revisionNo },
        );
        expect(withdrawn.submission.status).toBe("withdrawn");
        const resubmitted = await after.service.submitSupplySubmission(
          "fleet-demo-001",
          createdAfter.submission.submissionId,
          "fleet-operational-unit",
          { expectedRevisionNo: withdrawn.submission.revisionNo },
        );
        expect(resubmitted.submission.status).toBe("submitted");
      }

      const auditSnapshot = JSON.stringify(
        after.auditNotificationService.getAuditLogsSnapshot(),
      );
      expect(auditSnapshot).not.toContain(entry.expectedEmail);
      expect(auditSnapshot).not.toContain(entry.expectedMobile);
    }
  });

  it.each([
    {
      label: "missing body",
      body: undefined,
      pattern: /missing required driver onboarding fixture body/i,
      forbidden: "",
    },
    {
      label: "omitted email",
      body: { mobile: "0900000001" },
      pattern: /missing required safe driver onboarding fixture email/i,
      forbidden: "",
    },
    {
      label: "blank email",
      body: { mobile: "0900000001", email: "   " },
      pattern: /missing required safe driver onboarding fixture email/i,
      forbidden: "",
    },
    {
      label: "malformed email",
      body: { mobile: "0900000001", email: "bad@@reserved.invalid" },
      pattern: /non-routable RFC 2606 \*\.invalid/i,
      forbidden: "bad@@reserved.invalid",
    },
    {
      label: "real routable email domain",
      body: { mobile: "0900000001", email: "private-person@example.com" },
      pattern: /non-routable RFC 2606 \*\.invalid/i,
      forbidden: "private-person@example.com",
    },
    {
      label: "omitted mobile",
      body: { email: "operational-fleet-driver@reserved.invalid" },
      pattern: /missing required safe driver onboarding fixture mobile/i,
      forbidden: "",
    },
    {
      label: "non-synthetic Taiwan mobile",
      body: {
        email: "operational-fleet-driver@reserved.invalid",
        mobile: "0912345678",
      },
      pattern: /authorized synthetic 09000000xx Taiwan mobile pool/i,
      forbidden: "0912345678",
    },
    {
      label: "non-Taiwan phone",
      body: {
        email: "operational-fleet-driver@reserved.invalid",
        mobile: "+15005550006",
      },
      pattern: /authorized synthetic 09000000xx Taiwan mobile pool/i,
      forbidden: "+15005550006",
    },
  ])(
    "fails closed explicitly on $label without echoing raw input",
    ({ body, pattern, forbidden }) => {
      let caught: Error | undefined;
      try {
        assertSafeOperationalDriverContactFixture(body, "unit-probe");
      } catch (error) {
        caught = error as Error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught!.message).toMatch(pattern);
      if (forbidden) {
        expect(caught!.message).not.toContain(forbidden);
      }
    },
  );

  it("enforces driver contact fixture validation in operational-browser-acceptance.spec.ts manifest preflight", () => {
    const specSource = readFileSync(
      path.join(
        process.cwd(),
        "tests/e2e/operational-browser-acceptance.spec.ts",
      ),
      "utf8",
    );
    expect(specSource).toContain("assertSafeOperationalDriverContactFixture");
    expect(specSource).toContain("isOperationalDriverCreateSetup");
  });
});

// Exercise the registered journey's functions without bootstrapping a deployed
// session or preparing any fleet data. Only the network and Next shell are local.
describe("referral result screens", () => {
  const journey = JSON.parse(
    readFileSync(
      "tests/e2e/fixtures/operational-browser-journeys.json",
      "utf8",
    ),
  ).journeys[0];
  const [, create, cancel, rating, receipt] = journey.operations;
  const host = "partner.example.test";
  const variables = { referralEntryHost: host };
  const orderId = "owned-trip";
  const route =
    "/embed/yuhe-residence?entryHost=" + host + "&state=handoff&screen=";
  const matches = actualBrowserFunction("matchesResultPage", {});
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["create", create, "trip"],
    ["cancel", cancel, "cancelled"],
  ] as const)(
    "%s requires the canonical screen and exactly one matching order",
    (_label, operation, screen) => {
      const origin = "https://example.test";
      const target = origin + route + screen + "&orderId=" + orderId;
      const check = (value: string) =>
        matches(new URL(value), origin, journey, operation, orderId, variables);
      expect(check(target)).toBe(true);
      for (const value of [
        target.replace(
          "screen=" + screen,
          "screen=" + (screen === "trip" ? "book" : "trip"),
        ),
        target.replace(origin, "https://wrong.example.test"),
        target.replace("yuhe-residence", "another-entry"),
        target.replace(host, "other.example.test"),
        target.replace("handoff", "consent"),
        target.replace(orderId, ""),
        ...(screen === "cancelled" ? [target.replace(orderId, "other")] : []),
        target + "&orderId=other",
        target + "&screen=book",
      ])
        expect(check(value)).toBe(false);
    },
  );

  // DRTS_ISOLATED_BROWSER=1 pnpm exec vitest run tests/unit/operational-browser-manifest.test.ts
  it
    .runIf(process.env.DRTS_ISOLATED_BROWSER === "1")
    .each([
      "immediate",
      "delayed",
      "wrong quote",
      "wrong order",
      "missing trip",
      "refused",
      "stale history",
    ])(
    "uses PassengerEmbed through one booking and at most one cancellation (%s)",
    async (mode) => {
      const load = createRequire(import.meta.url);
      const { buildSync } = createRequire(load.resolve("tsx"))("esbuild");
      const bundle = buildSync({
        stdin: {
          resolveDir: path.resolve("apps/referral-embed-web"),
          loader: "tsx",
          contents: `
          import {createRoot} from "react-dom/client";
          import {PassengerEmbed} from "./components/passenger-embed";
          const query=new URLSearchParams(location.search);
          const screen=query.get("screen"), entryHost=query.get("entryHost");
          const session={identityActive:true,handoffId:"local",recoveryScope:"local-owner",
            partnerEntrySlug:"yuhe-residence",entryHost};
          const context={screen,requestedScreen:screen,state:"handoff",session,
            decision:{requestedEntryHost:entryHost},handoff:{},accent:"#123456",
            entry:{entrySlug:session.partnerEntrySlug,entryHost,displayName:"Local",brandingMetadata:{}},
            strings:{appName:"Local",displayName:"Local"},issues:[],demoTrip:false};
          const at=new Date().toISOString();
          const trip={orderId:"owned-trip",orderNo:"T-1",status:"created",createdAt:at,updatedAt:at,
            pickupAddress:"Origin",dropoffAddress:"Destination",vehicleType:"standard",
            cancellationWindow:{asOf:at,canCancel:true,cancelableUntil:null}};
          const liveData={selectedOrderId:query.get("orderId"),
            activeTrip:screen==="trip"?{active:true,trip}:null,
            history:{items:screen==="cancelled"?[{...trip,status:"cancelled",cancelledAt:at}]:[]}};
          createRoot(document.getElementById("app")).render(<PassengerEmbed context={context} liveData={liveData}/>);
        `,
        },
        bundle: true,
        write: false,
        jsx: "automatic",
        define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
      }).outputFiles[0].contents;
      const sha = "a".repeat(40);
      const records: Record<string, unknown>[] = [];
      const visit = {
        handoffId: "local",
        recoveryScope: "local-owner",
        entryHost: host,
        visitKey: "local-visit",
      };
      const now = new Date().toISOString();
      const fee = {
        disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
        contentHash: PASSENGER_FEE_CONTENT_HASH,
        acknowledgedAt: null as string | null,
      };
      const quote = {
        quoteId: "quote",
        feeDisclosureVersion: fee.disclosureVersion,
        feeContentHash: fee.contentHash,
        fixedPrice: false,
        isGuaranteed: false,
        estimatedMin: 85,
        estimatedMax: 105,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      };
      const writes: string[] = [];
      const reads: string[] = [];
      let status = "created";
      let readsBeforeRelease: string[] | undefined;
      const server = createServer(async (request, response) => {
        const url = new URL(request.url!, "http://localhost");
        const endpoint = url.pathname;
        const post = request.method === "POST";
        if (post) writes.push(endpoint);
        response.setHeader("x-drts-candidate-sha", sha);
        if (endpoint === "/embed/yuhe-residence") {
          if (url.searchParams.get("screen") === "cancelled") {
            if (
              mode === "wrong order" &&
              url.searchParams.get("orderId") === orderId
            ) {
              url.searchParams.set("orderId", "other");
              response.writeHead(302, { location: url.pathname + url.search });
              response.end();
              return;
            }
            if (mode === "delayed") {
              // Longer than the original absence check's 5s deadline.
              await new Promise((resolve) => setTimeout(resolve, 5200));
              readsBeforeRelease = reads.slice();
            }
            if (mode === "missing trip") {
              response.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
              });
              response.end("<main>行程已取消</main>");
              return;
            }
          }
          response.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
          });
          response.end('<main id="app"></main><script src="/ui.js"></script>');
          return;
        }
        if (endpoint === "/ui.js") {
          response.writeHead(200, { "content-type": "text/javascript" });
          response.end(bundle);
          return;
        }
        response.setHeader("content-type", "application/json");
        const send = (data: unknown) => {
          response.end(JSON.stringify({ ok: true, data }));
        };
        if (endpoint === "/api/referral/fees") {
          if (post) fee.acknowledgedAt = now;
          return send(fee);
        }
        if (endpoint === "/api/referral/quote") return send(quote);
        if (endpoint === "/api/referral/booking" && post)
          return send({
            orderId,
            quote,
            confirmedAt: now,
            feeConfirmation: {
              orderId,
              quoteId: quote.quoteId,
              disclosureVersion: fee.disclosureVersion,
              contentHash: fee.contentHash,
              feeConfirmedAt: now,
            },
          });
        if (endpoint === "/api/referral/cancel/" + orderId && post) {
          if (mode === "refused") {
            response.writeHead(409);
            response.end(
              JSON.stringify({
                ok: false,
                error: { code: "ORDER_NOT_CANCELABLE" },
              }),
            );
            return;
          }
          status = "cancelled";
          return send({ orderId, status, cancelledAt: now });
        }
        if (endpoint === "/api/referral/history/" + orderId) {
          reads.push(status);
          return send({
            orderId,
            status: mode === "stale history" ? "created" : status,
            quote:
              mode === "wrong quote"
                ? { ...quote, quoteId: "another-quote" }
                : quote,
          });
        }
        if (endpoint === "/api/referral/history") return send({ items: [] });
        if (endpoint === "/api/referral/session") {
          response.end(
            JSON.stringify({
              ok: true,
              session: {
                ...visit,
                partnerEntrySlug: "yuhe-residence",
                identityActive: true,
                consent: { grantedAt: now },
              },
              data: {
                active: true,
                session: { recoveryScope: visit.recoveryScope },
                identity: {
                  identity_active: true,
                  entry_host: host,
                  partner_entry_slug: "yuhe-residence",
                  handoff_id: visit.handoffId,
                  recovery_scope: visit.recoveryScope,
                },
              },
            }),
          );
          return;
        }
        response.writeHead(404);
        response.end();
      });
      const browser = await chromium.launch({
        args: [
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
          "--no-proxy-server",
        ],
      });
      try {
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        const origin =
          "http://127.0.0.1:" +
          (server.address() as import("node:net").AddressInfo).port;
        const local = { ...journey, baseUrlEnv: "LOCAL_REFERRAL_TEST_ORIGIN" };
        vi.stubEnv(local.baseUrlEnv, origin);
        const page = await browser.newPage();
        page.setDefaultTimeout(5000);
        const deps: Record<string, unknown> = {
          expect: browserExpect,
          candidateSha: sha,
          interactionTimeoutMs: mode === "delayed" ? 10000 : 2500,
          hydrationTimeoutMs: 2000,
          PASSENGER_FEE_DISCLOSURE_VERSION,
          PASSENGER_FEE_CONTENT_HASH,
          materializeString,
          operationalRequestHeaders,
          fetchOperationalSurface,
          operationalBrowserResponseTimeout,
          matchesResultPage: matches,
          valueAtPath,
          record: (entry: Record<string, unknown>) => records.push(entry),
        };
        for (const name of [
          "expectCandidateRevision",
          "interpolatePath",
          "navigate",
          "referralSession",
          "referralFee",
          "waitForHydration",
          "assertReadback",
        ])
          deps[name] = actualBrowserFunction(name, deps);
        const mutate = actualBrowserFunction("runMutation", deps);
        const absent = actualBrowserFunction("assertControlAbsent", deps);
        await page.goto(origin + route + "book&orderId=stale");
        await actualBrowserFunction("runSteps", deps)(
          page,
          origin,
          create.before,
          null,
          variables,
          visit,
        );
        const booking = mutate(
          page,
          origin,
          local,
          create,
          page.locator(create.control),
          null,
          variables,
        );
        if (mode === "wrong quote") {
          await expect(booking).rejects.toThrow(/Received: false/);
          expect(writes.filter((p) => p.endsWith("/booking"))).toHaveLength(1);
          expect(records.some((r) => r.kind === "mutation-readback")).toBe(
            false,
          );
          return;
        }
        const id = await booking;
        expect(id).toBe(orderId);
        expect(new URL(page.url()).searchParams.get("orderId")).toBe(id);
        const pending = mutate(
          page,
          origin,
          local,
          cancel,
          page.locator(cancel.control),
          id,
          variables,
        );
        const failure = new Map([
          ["refused", /toBeTruthy/],
          ["wrong order", /waitForURL/],
          ["missing trip", /取消時間/],
          ["stale history", /Expected: "cancelled"/],
        ]).get(mode);
        if (failure) {
          await expect(pending).rejects.toThrow(failure);
          expect(writes.filter((p) => p.includes("/cancel/"))).toEqual([
            "/api/referral/cancel/" + id,
          ]);
          expect(
            records
              .filter((r) => r.kind === "mutation-readback")
              .map((r) => r.operation),
          ).toEqual(["create"]);
          expect(reads).toHaveLength(mode === "stale history" ? 2 : 1);
          return;
        }
        expect(await pending).toBe(id);
        if (mode === "delayed") expect(readsBeforeRelease).toEqual(["created"]);
        await absent(page, local, rating);
        await absent(page, local, receipt);
        await actualBrowserFunction("observeReferralReturn", deps)(
          page,
          origin,
          visit,
        );
        expect(writes).toEqual([
          "/api/referral/fees",
          "/api/referral/quote",
          "/api/referral/booking",
          "/api/referral/cancel/" + id,
        ]);
        expect(reads).toEqual(["created", "cancelled"]);
        expect(records.slice(-4).map((r) => [r.kind, r.operation])).toEqual([
          ["mutation-readback", "cancel"],
          ["control-absence", "cancelled-trip-rating"],
          ["control-absence", "receipt"],
          ["referral-same-owner-return", undefined],
        ]);
      } finally {
        await browser.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    30000,
  );
});
