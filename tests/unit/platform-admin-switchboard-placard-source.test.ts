import { describe, expect, it } from "vitest";

import type { PublicInfoVersionRecord } from "@drts/contracts";

import {
  formatPlacardSourceOptionLabel,
  getPreferredPlacardSourceVersion,
  getPreferredLivePlacard,
  getPlacardRetiredSourceAuditNote,
  getPlacardSourceSelectionHint,
  isPlacardSourceSelectionBlocked,
} from "../../apps/platform-admin-web/app/switchboard/placard-source";

function makeVersion(
  overrides: Partial<PublicInfoVersionRecord>,
): PublicInfoVersionRecord {
  return {
    versionId: "version-001",
    title: "Public Info",
    callPhone: null,
    complaintPhone: null,
    callRateText: null,
    fareText: null,
    paymentMethodText: null,
    status: "draft",
    effectiveFrom: null,
    effectiveTo: null,
    publishedBy: null,
    publishedAt: null,
    createdAt: "2026-04-24T00:00:00.000Z",
    updatedAt: "2026-04-24T00:00:00.000Z",
    ...overrides,
  };
}

describe("platform admin switchboard placard source rules", () => {
  it("marks retired sources unavailable in the option label", () => {
    expect(
      formatPlacardSourceOptionLabel(
        {
          title: "2026 Q3 Public Info",
          status: "retired",
        },
        "en",
      ),
    ).toBe("2026 Q3 Public Info (retired source unavailable)");
  });

  it("blocks placard generation for retired sources and explains why", () => {
    const retiredSource = {
      title: "2026 Q2 Public Info",
      status: "retired",
    } as const;

    expect(isPlacardSourceSelectionBlocked(retiredSource)).toBe(true);
    expect(getPlacardSourceSelectionHint(retiredSource, "en")).toBe(
      "Retired source selected: generate is blocked because placards must be linked to an active draft or published disclosure version.",
    );
    expect(getPlacardRetiredSourceAuditNote("en")).toContain(
      "cannot be used to generate new placards",
    );
  });

  it("keeps published and draft sources selectable with the correct hint", () => {
    expect(
      isPlacardSourceSelectionBlocked({
        title: "2026 Q4 Public Info",
        status: "published",
      }),
    ).toBe(false);
    expect(
      getPlacardSourceSelectionHint(
        {
          title: "2026 Q4 Public Info",
          status: "published",
        },
        "en",
      ),
    ).toBe(
      "Published source selected: generated placard will inherit the live disclosure timestamp.",
    );
    expect(
      getPlacardSourceSelectionHint(
        {
          title: "2026 Draft Public Info",
          status: "draft",
        },
        "en",
      ),
    ).toBe(
      "Draft source selected: generated placard stays draft until the linked public info is published.",
    );
  });

  it("prefers published, then draft, and never auto-selects retired-only sources", () => {
    expect(
      getPreferredPlacardSourceVersion([
        makeVersion({
          versionId: "retired-001",
          title: "2026 Q1 Public Info",
          status: "retired",
        }),
      ]),
    ).toBeNull();

    expect(
      getPreferredPlacardSourceVersion([
        makeVersion({
          versionId: "retired-001",
          title: "2026 Q1 Public Info",
          status: "retired",
        }),
        makeVersion({
          versionId: "draft-001",
          title: "2026 Q2 Public Info",
          status: "draft",
        }),
      ]),
    ).toMatchObject({ versionId: "draft-001" });

    expect(
      getPreferredPlacardSourceVersion([
        makeVersion({
          versionId: "draft-001",
          title: "2026 Q2 Public Info",
          status: "draft",
        }),
        makeVersion({
          versionId: "published-001",
          title: "2026 Q3 Public Info",
          status: "published",
        }),
      ]),
    ).toMatchObject({ versionId: "published-001" });
  });
});

describe("current placard requires a matching publication", () => {
  const old = {
    publicInfoVersionId: "first",
    publishedAt: "2026-12-25T01:00:00Z",
  };
  const current = {
    publicInfoVersionId: "second",
    publishedAt: "2026-12-26T01:00:00Z",
  };
  const earlier = {
    first: makeVersion({
      versionId: "first",
      status: "published",
      fareText: "100 元",
    }),
  };
  const latest = {
    first: { ...earlier.first, status: "retired" as const },
    second: makeVersion({
      versionId: "second",
      status: "published",
      fareText: "200 元",
    }),
  };

  it("does not label the old fare current in either order of a split read", () => {
    expect(getPreferredLivePlacard([old], latest, "first")).toBeNull();
    for (const order of [
      [current, old],
      [old, current],
    ]) {
      expect(getPreferredLivePlacard(order, earlier, "second")).toBeNull();
      expect(getPreferredLivePlacard(order, latest, "first")).toBeNull();
      expect(getPreferredLivePlacard(order, latest, "second")).toBe(current);
    }
  });

  it("requires one verifiable published ID even when both responses contain the same placards", () => {
    for (const missing of [null, undefined, ""]) {
      expect(getPreferredLivePlacard([current], latest, missing)).toBeNull();
    }
    expect(
      getPreferredLivePlacard(
        [current, old],
        { ...latest, ...earlier },
        "second",
      ),
    ).toBeNull();
  });

  it("ignores a newer placard for a draft or deleted source after verifying the publication", () => {
    const future = { ...current, publicInfoVersionId: "future" };
    const papers = [future, current, old];
    expect(
      getPreferredLivePlacard(
        papers,
        { ...latest, future: { status: "draft" } },
        "second",
      ),
    ).toBe(current);
    expect(getPreferredLivePlacard(papers, latest, "second")).toBe(current);
    expect(getPreferredLivePlacard(papers, latest, "future")).toBeNull();
  });

  it("keeps missing, retired, unpublished and draft-only records out of the preview", () => {
    expect(getPreferredLivePlacard([], latest, "second")).toBeNull();
    expect(getPreferredLivePlacard([current], {}, "second")).toBeNull();
    expect(
      getPreferredLivePlacard([old], { first: latest.first }, "first"),
    ).toBeNull();
    expect(
      getPreferredLivePlacard(
        [current],
        { second: { status: "draft" } },
        "second",
      ),
    ).toBeNull();
    expect(
      getPreferredLivePlacard(
        [{ ...current, publishedAt: null }, old],
        latest,
        "second",
      ),
    ).toBeNull();
    expect(
      getPreferredLivePlacard(
        [{ ...current, publishedAt: null }, current],
        latest,
        "second",
      ),
    ).toBe(current);
  });
});
