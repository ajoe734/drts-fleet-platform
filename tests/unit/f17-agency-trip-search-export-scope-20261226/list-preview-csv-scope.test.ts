import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";

import type {
  AgencyTripExportScope,
  AgencyTripRecordQuery,
} from "@drts/contracts";

import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { InMemoryDocumentArtifactStore } from "../../../apps/api/src/common/document-artifacts";
import { AgencyAccessAuditService } from "../../../apps/api/src/modules/agency-access/agency-access-audit.service";
import { AgencyAccessLogRepository } from "../../../apps/api/src/modules/agency-access/agency-access-log.repository";
import { AgencyPortalController } from "../../../apps/api/src/modules/agency-access/agency-portal.controller";
import { AgencyPortalService } from "../../../apps/api/src/modules/agency-access/agency-portal.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ControlledDownloadController } from "../../../apps/api/src/modules/controlled-download/controlled-download.controller";
import { MultiTaxiRepository } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.repository";
import { MultiTaxiService } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.service";
import { ReportingFilingService } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.service";

// F17: one agency query must give the same trips in the list, the preview, the
// export job and the downloaded CSV. The controllers, services, export worker
// and signed download are the real ones with their in-memory stores. Only the
// agency membership lookup and the legal holds are stand-ins. Synthetic data.
const agency = {
  authMode: "jwt_bearer",
  actorType: "agency_user",
  actorId: "principal_f17",
  principalId: "principal_f17",
  membershipId: "membership_f17",
  realm: "agency",
  tenantId: null,
  agencyId: "agency_f17",
  sessionId: "session_f17",
  roleFamilies: ["agency"],
  roles: ["agency_exporter"],
  scopes: ["agency:trip_records:read", "agency:trip_records:export"],
  requestId: null,
} as unknown as BootstrapRequestIdentity;

const FUTURE = "2099-01-01T00:00:00.000Z";
const TRIPS: Array<{
  id: string;
  reservedAt: string;
  plateNo: string;
  retainUntil?: string;
}> = [
  // Taipei 10-31 23:59:59, 11-01 00:00:00, 07:59:59 and 08:00:00.
  { id: "a", reservedAt: "2026-10-31T15:59:59.000Z", plateNo: "TIME-1" },
  { id: "b", reservedAt: "2026-10-31T16:00:00.000Z", plateNo: "TIME-1" },
  { id: "c", reservedAt: "2026-10-31T23:59:59.000Z", plateNo: "TIME-1" },
  { id: "d", reservedAt: "2026-11-01T00:00:00.000Z", plateNo: "TIME-1" },
  // The same instant as b, stored with the Taipei offset.
  { id: "e", reservedAt: "2026-11-01T00:00:00+08:00", plateNo: "TIME-1" },
  // Taipei 12-31 23:59:59 and 01-01 00:00:00.
  { id: "f", reservedAt: "2026-12-31T15:59:59.000Z", plateNo: "TIME-1" },
  { id: "g", reservedAt: "2026-12-31T16:00:00.000Z", plateNo: "TIME-1" },
  // One trip on legal hold and one without, in the same Taipei month.
  { id: "h", reservedAt: "2026-11-03T02:00:00.000Z", plateNo: "HOLD-1" },
  { id: "i", reservedAt: "2026-11-03T03:00:00.000Z", plateNo: "HOLD-1" },
  // Outside the retention window: never visible to an agency.
  {
    id: "z",
    reservedAt: "2020-10-31T16:00:00.000Z",
    plateNo: "TIME-1",
    retainUntil: "2022-11-01T00:00:00.000Z",
  },
];

let portal: AgencyPortalController;
let downloads: ControlledDownloadController;

beforeAll(async () => {
  const trips = new MultiTaxiRepository();
  for (const trip of TRIPS) {
    await trips.upsertTripOperationalRecord({
      recordId: `mtr-${trip.id}`,
      orderId: `order-${trip.id}`,
      orderNo: `F17-SECRET-${trip.id}`,
      tripId: `trip-${trip.id}`,
      assignmentId: null,
      vehicleId: "vehicle-f17",
      plateNo: trip.plateNo,
      reservedAt: trip.reservedAt,
      pickupAt: null,
      dropoffAt: null,
      route: {
        encodedPolyline: null,
        pointCount: 0,
        distanceMeters: null,
        durationSeconds: null,
        source: "unavailable",
        routeSummary: null,
      },
      payableFareMinor: 32000,
      actualFareMinor: 32000,
      collectedFareMinor: null,
      paymentStatus: "authorized",
      tollMinor: null,
      tollSource: "unavailable",
      currency: "TWD",
      farePolicyVersion: "multi-taxi-v1",
      chargingMode: "meter",
      generatedAt: new Date(trip.reservedAt).toISOString(),
      retainUntil: trip.retainUntil ?? FUTURE,
    });
  }
  const store = new InMemoryDocumentArtifactStore();
  portal = new AgencyPortalController(
    new AgencyPortalService(
      new AgencyAccessAuditService(new AgencyAccessLogRepository()),
      {
        resolveActiveAccess: async () => ({
          agency: { agencyId: "agency_f17" },
          roleCode: "agency_exporter",
        }),
      } as never,
      new MultiTaxiService(
        { listOrders: () => [] } as never,
        trips,
        undefined,
        {
          getEvidenceSubjectGovernance: (_family: string, orderId: string) => ({
            activeLegalHolds: orderId === "order-h" ? [{ holdId: "hold" }] : [],
            activeDeletionExceptions: [],
          }),
        } as never,
      ),
      new ReportingFilingService(
        new AuditNotificationService(),
        undefined,
        store,
      ),
      {} as never,
      {} as never,
    ),
  );
  downloads = new ControlledDownloadController(store);
});

/** Every page of the list, so a short page cannot hide a missing trip. */
async function listAll(query: AgencyTripRecordQuery) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const { data } = await portal.listTripRecords(
      agency,
      { ...query, page: String(page), pageSize: "2" } as never,
      {},
    );
    items.push(...data.items);
    if (page * 2 >= data.total) {
      expect(items).toHaveLength(data.total);
      return items;
    }
  }
}

let keySequence = 0;
async function exportCsv(scope: AgencyTripExportScope) {
  const preview = (await portal.previewTripExport(agency, { scope }, {})).data;
  keySequence += 1;
  const { jobId } = (
    await portal.createTripExport(
      agency,
      {
        scope,
        purpose: "Synthetic F17 check",
        idempotencyKey: `f17-scope-${keySequence}`,
      },
      {},
    )
  ).data;
  let job = (await portal.getTripExportJob(agency, jobId, {})).data;
  for (let i = 0; i < 200 && job.status !== "completed"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    job = (await portal.getTripExportJob(agency, jobId, {})).data;
  }
  expect(job.status).toBe("completed");
  const issued = (await portal.issueTripExportDownload(agency, jobId, {})).data;
  const url = new URL(issued.download.downloadUrl, "http://api.invalid");
  const [kind, subject] = url.pathname.split("/").slice(-2) as [string, string];
  const signed = (name: string) => url.searchParams.get(name) ?? undefined;
  const file = await downloads.resolve(
    kind,
    decodeURIComponent(subject),
    signed("signed_at"),
    signed("expires_at"),
    signed("key_id"),
    signed("manifest_hash"),
    signed("sig"),
    signed("sig_v"),
  );
  const chunks: Buffer[] = [];
  for await (const chunk of file.getStream()) chunks.push(Buffer.from(chunk));
  const bytes = Buffer.concat(chunks);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    issued.manifestHash,
  );
  const [header, ...lines] = bytes
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(`[${line}]`) as string[]);
  const rows = lines.map((cells) =>
    Object.fromEntries(header!.map((name, index) => [name, cells[index]!])),
  );
  return {
    counts: [preview.recordCount, job.recordCount, issued.recordCount],
    rows,
    text: bytes.toString("utf8"),
  };
}

const day = (date: string) => ({ reservedFrom: date, reservedTo: date });
const CASES: Array<[string, AgencyTripExportScope, string]> = [
  ["the Taipei day before midnight", day("2026-10-31"), "a"],
  ["the Taipei day after midnight", day("2026-11-01"), "bcde"],
  ["the month before midnight", { month: "2026-10" }, "a"],
  ["the month after midnight", { month: "2026-11" }, "bcdehi"],
  [
    "both ends across a month",
    { reservedFrom: "2026-10-31", reservedTo: "2026-11-01" },
    "abcde",
  ],
  [
    "both ends across a year",
    { reservedFrom: "2026-12-31", reservedTo: "2027-01-01" },
    "fg",
  ],
  ["a start day only", { reservedFrom: "2027-01-01" }, "g"],
  ["an end day only, without expired trips", { reservedTo: "2026-10-31" }, "a"],
  [
    "a month with both days",
    {
      month: "2026-11",
      reservedFrom: "2026-10-31",
      reservedTo: "2026-11-01",
    },
    "bcde",
  ],
  ["a month with a plate", { month: "2026-11", plateNo: "HOLD-1" }, "hi"],
  [
    "a day with exact identifiers",
    {
      ...day("2026-11-01"),
      orderNo: "F17-SECRET-b",
      orderId: "order-b",
      tripId: "trip-b",
      recordId: "mtr-b",
    },
    "b",
  ],
  ["no filter", {}, "abcdefghi"],
];

describe("F17 agency trip list and CSV use one scope", () => {
  it.each(CASES)(
    "gives the same trips for %s",
    async (_name, scope, letters) => {
      const expected = [...letters].map((letter) => `mtr-${letter}`);
      const listed = await listAll(scope);
      const csv = await exportCsv(scope);

      expect(listed.map((item) => item.recordId).sort()).toEqual(expected);
      expect(csv.rows.map((row) => row.recordId).sort()).toEqual(expected);
      expect(csv.counts).toEqual(Array(3).fill(expected.length));

      // Stored timestamps and masking stay as they were.
      for (const row of csv.rows) {
        const trip = TRIPS.find((item) => `mtr-${item.id}` === row.recordId)!;
        const item = listed.find((entry) => entry.recordId === row.recordId)!;
        expect(row.reservedAt).toBe(trip.reservedAt);
        expect(item.reservedAt).toBe(trip.reservedAt);
        expect(row.orderNoMasked).toBe(item.orderNoMasked);
      }
      expect(csv.text).not.toContain("F17-SECRET");
      expect(JSON.stringify(listed)).not.toContain("F17-SECRET");
    },
  );

  it("gives an empty list and an empty export for a day without trips", async () => {
    const scope = day("2026-11-02");
    expect(await listAll(scope)).toEqual([]);
    expect(await exportCsv(scope)).toMatchObject({
      counts: [0, 0, 0],
      rows: [],
    });
  });

  it("keeps legalHold a list-only filter that the export refuses", async () => {
    const list = async (legalHold: "all" | "active" | "none") =>
      (await listAll({ plateNo: "HOLD-1", legalHold }))
        .map((item) => item.recordId)
        .sort();
    expect(await list("active")).toEqual(["mtr-h"]);
    expect(await list("none")).toEqual(["mtr-i"]);
    expect(await list("all")).toEqual(["mtr-h", "mtr-i"]);

    for (const legalHold of ["active", "none"]) {
      const scope = { plateNo: "HOLD-1", legalHold } as AgencyTripExportScope;
      await expect(
        portal.previewTripExport(agency, { scope }, {}),
      ).rejects.toMatchObject({ code: "AGENCY_QUERY_PARAMETER_UNSUPPORTED" });
    }
  });
});
