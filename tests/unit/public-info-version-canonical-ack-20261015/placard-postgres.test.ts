import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { expect, it } from "vitest";
import type {
  PlacardVersionRecord,
  PublicInfoVersionRecord,
} from "@drts/contracts";
import { DatabaseService } from "../../../apps/api/src/common/db";
import { InMemoryDocumentArtifactStore } from "../../../apps/api/src/common/document-artifacts";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ControlledDownloadController } from "../../../apps/api/src/modules/controlled-download/controlled-download.controller";
import { PlatformAdminController } from "../../../apps/api/src/modules/platform-admin/platform-admin.controller";
import { PlatformAdminRepository } from "../../../apps/api/src/modules/platform-admin/platform-admin.repository";
import { PlatformAdminService } from "../../../apps/api/src/modules/platform-admin/platform-admin.service";
import { getPreferredLivePlacard } from "../../../apps/platform-admin-web/app/switchboard/placard-source";
import { identity } from "./wire-fixture";

async function checkDownload(
  controller: ControlledDownloadController,
  placard: PlacardVersionRecord,
  source: PublicInfoVersionRecord,
) {
  const url = new URL(placard.artifactDownloadUrl!, "http://localhost");
  const param = (key: string) => url.searchParams.get(key)!;
  expect(url.pathname).toBe(`/downloads/placard/${placard.placardVersionId}`);
  const file = await controller.resolve(
    "placard",
    placard.placardVersionId,
    param("signed_at"),
    param("expires_at"),
    param("key_id"),
    param("manifest_hash"),
    param("sig"),
    param("sig_v"),
  );
  const parts: Buffer[] = [];
  for await (const part of file.getStream()) parts.push(Buffer.from(part));
  const bytes = Buffer.concat(parts);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    placard.artifactManifestHash,
  );
  const task = getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: false,
    disableFontFace: true,
  });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) => ("str" in item ? item.str : ""))
      .join("")
      .replace(/\s/g, "");
    for (const value of [
      placard.versionCode,
      source.versionId,
      source.callPhone,
      source.complaintPhone,
      source.callRateText,
      source.fareText,
      source.paymentMethodText,
    ]) {
      expect(text).toContain(value!.replace(/\s/g, ""));
    }
  } finally {
    await task.destroy();
  }
}

async function read(controller: PlatformAdminController) {
  const info = (await controller.listPublicInfoVersions()).data.items;
  const placards = (await controller.listPlacardVersions()).data.items;
  return {
    info,
    placards,
    byId: Object.fromEntries(info.map((row) => [row.versionId, row])),
  };
}

// run-placard-postgres.sh supplies a private Unix socket and the full migration set.
it.runIf(process.env.C096_PG_SOCKET)(
  "C096 reads both releases on already-running PG services and keeps the original PDFs",
  async () => {
    const { Pool } = createRequire(resolve("apps/api/package.json"))("pg");
    const store = new InMemoryDocumentArtifactStore();
    const downloads = new ControlledDownloadController(store);
    const databases: DatabaseService[] = [];
    async function start() {
      const db = new DatabaseService(
        new Pool({
          host: process.env.C096_PG_SOCKET,
          port: 5432,
          user: "postgres",
          database: "postgres",
          connectionTimeoutMillis: 4000,
          statement_timeout: 12000,
        }),
      );
      databases.push(db);
      const repository = new PlatformAdminRepository(db);
      const service = new PlatformAdminService(
        new AuditNotificationService(),
        repository,
        undefined,
        store,
      );
      await service.onModuleInit();
      return {
        repository,
        service,
        controller: new PlatformAdminController(service),
      };
    }
    try {
      const writer = await start();
      const readers = [await start(), await start()];
      const { controller } = writer;
      async function issue(n: number) {
        const draft = (
          await controller.createPublicInfoVersion({
            title: `合成公告 ${n}`,
            callPhone: `0000-000-00${n}`,
            complaintPhone: `0000-000-10${n}`,
            callRateText: `通話每分鐘 ${n} 元`,
            fareText: `模擬起跳 ${n}00 元`,
            paymentMethodText: `模擬支付 ${n}`,
          })
        ).data;
        const generate = async () =>
          (
            await controller.generatePlacardVersion({
              publicInfoVersionId: draft.versionId,
              versionCode: `c096-${n}`,
              templateName: "seatback-standard-tc",
            })
          ).data;
        const pending = n === 1 ? await generate() : null;
        const info = (
          await controller.publishPublicInfoVersion(
            draft.versionId,
            {},
            identity,
          )
        ).data;
        const placard = pending
          ? (
              await controller.publishPlacardVersion(
                pending.placardVersionId,
                {},
                identity,
              )
            ).data
          : await generate();
        expect(placard.publishedAt).toBeTruthy();
        for (const reader of readers) {
          const snapshot = await read(reader.controller);
          expect(
            await reader.repository.getPublicInfoVersionRecord(info.versionId),
          ).toEqual(info);
          expect
            .soft(snapshot.info.filter((row) => row.status === "published"))
            .toEqual([info]);
          expect.soft(snapshot.placards).toContainEqual(placard);
          expect
            .soft(getPreferredLivePlacard(snapshot.placards, snapshot.byId))
            .toEqual(placard);
        }
        return { info, placard, snapshot: await read(controller) };
      }
      const first = await issue(1);
      await checkDownload(downloads, first.placard, first.info);
      const second = await issue(2);
      const reader = readers[0]!;
      expect
        .soft(
          getPreferredLivePlacard(
            first.snapshot.placards,
            second.snapshot.byId,
          ),
        )
        .toBeNull();
      expect
        .soft(
          getPreferredLivePlacard(
            second.snapshot.placards,
            first.snapshot.byId,
          ),
        )
        .toBeNull();
      for (const peer of readers) {
        const snapshot = await read(peer.controller);
        expect(snapshot.byId[first.info.versionId]).toEqual({
          ...first.info,
          status: "retired",
          effectiveTo: second.info.publishedAt,
          updatedAt: second.info.publishedAt,
        });
        expect(
          await peer.service.getPlacardVersion(first.placard.placardVersionId),
        ).toEqual(first.placard);
        expect(
          await peer.service.getPlacardVersion(second.placard.placardVersionId),
        ).toEqual(second.placard);
      }
      await checkDownload(downloads, first.placard, first.info);
      await checkDownload(downloads, second.placard, second.info);
      await expect(
        reader.controller.generatePlacardVersion({
          versionCode: "retired",
          publicInfoVersionId: first.info.versionId,
          templateName: "seatback",
        }),
      ).rejects.toMatchObject({ code: "PUBLIC_INFO_VERSION_RETIRED" });
      const draft = (
        await controller.createPublicInfoVersion({
          title: "跨服務草稿",
          callPhone: "0000-000-003",
        })
      ).data;
      const pending = (
        await reader.controller.generatePlacardVersion({
          versionCode: "draft",
          publicInfoVersionId: draft.versionId,
          templateName: "seatback",
        })
      ).data;
      expect(pending.publishedAt).toBeNull();
      const published = (
        await readers[1]!.controller.publishPlacardVersion(
          pending.placardVersionId,
          {},
          identity,
        )
      ).data;
      expect(published.publishedAt).toBeTruthy();
      expect((await read(controller)).placards).toContainEqual(published);
      await reader.controller.deleteDraftPublicInfoVersion(
        draft.versionId,
        identity,
      );
      expect((await read(controller)).byId[draft.versionId]).toBeUndefined();
    } finally {
      await Promise.all(databases.map((db) => db.onModuleDestroy()));
    }
  },
);
