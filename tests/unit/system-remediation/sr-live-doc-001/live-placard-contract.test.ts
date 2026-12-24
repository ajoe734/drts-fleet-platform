import { beforeEach, describe, expect, it } from "vitest";
import type { PlacardVersionRecord } from "@drts/contracts";

import { InMemoryDocumentArtifactStore } from "../../../../apps/api/src/common/document-artifacts";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { PlatformAdminService } from "../../../../apps/api/src/modules/platform-admin/platform-admin.service";
import { sha256Hex } from "../../../e2e/system-remediation/sr-live-doc-001/live-document-runner";
import { validatePlacardArtifact } from "../../../e2e/system-remediation/sr-live-doc-001/placard-validator";

const ENGLISH = {
  title: "Hualien County DRTS Public Service",
  callRateText: "By meter: base NT$85, NT$5 per 250m",
  fareText: "Elderly & disability discount: 50% subsidized",
  paymentMethodText: "Cash, EasyCard, iPASS, Credit Card",
};
const CHINESE = {
  title: "花蓮偏遠地區彈性運輸服務",
  callRateText: "全票依公告里程計費，博愛票半價",
  fareText: "夜間偏遠加成 20%",
  paymentMethodText: "現金與電子票證",
};

describe("DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-2: live placard contract", () => {
  let store: InMemoryDocumentArtifactStore;
  let service: PlatformAdminService;

  beforeEach(() => {
    store = new InMemoryDocumentArtifactStore();
    service = new PlatformAdminService(
      new AuditNotificationService(),
      undefined,
      undefined,
      store,
    );
  });

  /** Placard metadata as the list endpoint serializes it, plus its stored PDF. */
  async function generate(versionCode: string, disclosure = ENGLISH) {
    const publicInfo = await service.createPublicInfoVersion({
      callPhone: "0800-888-999",
      complaintPhone: "0800-111-222",
      effectiveFrom: "2026-06-01T00:00:00.000Z",
      ...disclosure,
    });
    await service.publishPublicInfoVersion(
      publicInfo.versionId,
      {},
      "req-live-placard-contract",
      "platform-admin-test",
    );
    const { placardVersionId } = await service.generatePlacardVersion({
      versionCode,
      publicInfoVersionId: publicInfo.versionId,
      templateName: "seatback-default",
    });

    const items: PlacardVersionRecord[] = JSON.parse(
      JSON.stringify(await service.listPlacardVersions()),
    );
    const placard = items.find(
      (item) => item.placardVersionId === placardVersionId,
    )!;
    const { bytes } = (await store.get("placard", placardVersionId))!;
    expect(sha256Hex(bytes)).toBe(placard.downloadMetadata!.manifestHash);
    return { placard, bytes };
  }

  it.each([
    ["English", "placard-2026-q3", ENGLISH],
    ["Chinese", "標章-2026-q3", CHINESE],
    ["repeated-space version code", "placard  2026   q3", ENGLISH],
  ])("accepts a generated placard: %s", async (_, versionCode, disclosure) => {
    const { placard, bytes } = await generate(versionCode, disclosure);
    await validatePlacardArtifact(placard, bytes);
  });

  it("rejects another version's PDF even when its version code starts with the expected one", async () => {
    const expected = await generate("placard-2026-q3");
    const other = await generate("placard-2026-q3-r2");
    await expect(
      validatePlacardArtifact(expected.placard, other.bytes),
    ).rejects.toThrow("Version Code: placard-2026-q3-r2");
  });

  it("rejects another version's PDF whose disclosure text repeats the expected header lines", async () => {
    const expected = await generate("placard-2026-q3");
    const { placardVersionId, versionCode, publicInfoVersionId } =
      expected.placard;
    const other = await generate("placard-2026-q4", {
      ...ENGLISH,
      fareText: [
        "See the previous placard",
        `Version Code: ${versionCode}`,
        `Placard ID: ${placardVersionId}`,
        `Public Info Source: ${ENGLISH.title} (${publicInfoVersionId})`,
      ].join("\n"),
    });
    await expect(
      validatePlacardArtifact(expected.placard, other.bytes),
    ).rejects.toThrow("Version Code: placard-2026-q4");
  });

  // Everything matches except one identifier, so each check is proven alone.
  it.each([
    ["versionCode", "Version Code: "],
    ["placardVersionId", "Placard ID: "],
    ["publicInfoVersionId", "Public Info Source version ID"],
  ] as const)(
    "rejects a PDF that differs only in %s",
    async (field, message) => {
      const { placard, bytes } = await generate("placard-2026-q3");
      const other = await generate("placard-2026-q4");
      const mixed = { ...placard, [field]: other.placard[field] };
      mixed.downloadMetadata = {
        ...placard.downloadMetadata!,
        subjectId: mixed.placardVersionId,
      };
      await expect(validatePlacardArtifact(mixed, bytes)).rejects.toThrow(
        message,
      );
    },
  );

  it("rejects download metadata issued for another placard", async () => {
    const { placard, bytes } = await generate("placard-2026-q3");
    const other = await generate("placard-2026-q4");
    await expect(
      validatePlacardArtifact(
        { ...placard, downloadMetadata: other.placard.downloadMetadata! },
        bytes,
      ),
    ).rejects.toThrow("downloadMetadata.subjectId");
  });

  describe.each([
    "placardVersionId",
    "versionCode",
    "publicInfoVersionId",
    "downloadMetadata.subjectId",
  ])("metadata without %s", (path) => {
    it.each([
      ["missing", (target: any, key: string) => delete target[key]],
      ["undefined", (target: any, key: string) => (target[key] = undefined)],
      ["null", (target: any, key: string) => (target[key] = null)],
      ["blank", (target: any, key: string) => (target[key] = "  ")],
    ])("is rejected when %s", async (_, change) => {
      const { placard, bytes } = await generate("placard-2026-q3");
      const [key, nestedKey] = path.split(".") as [string, string?];
      if (nestedKey) change(placard.downloadMetadata, nestedKey);
      else change(placard, key);
      await expect(validatePlacardArtifact(placard, bytes)).rejects.toThrow(
        `Missing ${path} in placard metadata`,
      );
    });
  });

  it("rejects a placard listed without download metadata", async () => {
    const { placard, bytes } = await generate("placard-2026-q3");
    await expect(
      validatePlacardArtifact({ ...placard, downloadMetadata: null }, bytes),
    ).rejects.toThrow("Missing downloadMetadata.subjectId");
  });
});
