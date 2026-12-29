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
  const hash = createHash("sha256").update(bytes).digest("hex");
  expect(hash).toBe(placard.artifactManifestHash);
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
      expect
        .soft(text, placard.versionCode)
        .toContain(value!.replace(/\s/g, ""));
    }
    return hash;
  } finally {
    await task.destroy();
  }
}

async function read(controller: PlatformAdminController) {
  const info = (await controller.listPublicInfoVersions()).data.items;
  const { items: placards, publishedPublicInfoVersionId } = (
    await controller.listPlacardVersions()
  ).data;
  return {
    info,
    placards,
    publishedPublicInfoVersionId,
    byId: Object.fromEntries(info.map((row) => [row.versionId, row])),
  };
}

type Snapshot = Awaited<ReturnType<typeof read>>;
function live(papers: Snapshot, sources = papers) {
  return getPreferredLivePlacard(
    papers.placards,
    sources.byId,
    papers.publishedPublicInfoVersionId,
  );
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
      const seed = await read(readers[0]!.controller);
      const initial = seed.placards.find(
        (row) => row.placardVersionId === "placard-demo-001",
      )!;
      expect(live(seed)).toEqual(initial);
      const initialSource = seed.byId[initial.publicInfoVersionId]!;
      const initialHash = await checkDownload(
        downloads,
        initial,
        initialSource,
      );

      async function createDraft(n: number) {
        return (
          await controller.createPublicInfoVersion({
            title: `合成公告 ${n}`,
            callPhone: `0000-000-00${n}`,
            complaintPhone: `0000-000-10${n}`,
            callRateText: `通話每分鐘 ${n} 元`,
            fareText: `模擬起跳 ${n}00 元`,
            paymentMethodText: `模擬支付 ${n}`,
          })
        ).data;
      }
      async function generate(source: PublicInfoVersionRecord, code: string) {
        return (
          await controller.generatePlacardVersion({
            publicInfoVersionId: source.versionId,
            versionCode: code,
            templateName: "seatback-standard-tc",
          })
        ).data;
      }
      async function issue(n: number) {
        const draft = await createDraft(n);
        const code = `c096-${n}`;
        const pending = n === 1 ? await generate(draft, code) : null;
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
          : await generate(info, code);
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
          expect.soft(live(snapshot)).toEqual(placard);
        }
        return { info, placard, snapshot: await read(controller) };
      }
      const first = await issue(1);
      await checkDownload(downloads, first.placard, first.info);
      const second = await issue(2);
      const reader = readers[0]!;
      expect.soft(live(first.snapshot, second.snapshot)).toBeNull();
      expect.soft(live(second.snapshot, first.snapshot)).toBeNull();
      const historical = second.snapshot.placards.find(
        (row) => row.placardVersionId === initial.placardVersionId,
      )!;
      expect(await checkDownload(downloads, historical, initialSource)).toBe(
        initialHash,
      );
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
      const withDraft = await read(controller);
      expect(withDraft.placards[0]).toEqual(published);
      expect(withDraft.byId[draft.versionId]?.status).toBe("draft");
      expect
        .soft(live(withDraft), "draft source ahead")
        .toEqual(second.placard);
      await reader.controller.deleteDraftPublicInfoVersion(
        draft.versionId,
        identity,
      );
      const afterDelete = await read(controller);
      expect(afterDelete.byId[draft.versionId]).toBeUndefined();
      expect(afterDelete.placards[0]).toEqual(published);
      expect
        .soft(live(afterDelete), "deleted source ahead")
        .toEqual(second.placard);

      // Issue the next placard before its source goes live, then issue another
      // placard for the still-current fare. The list order survives the cutover.
      const fourth = await createDraft(4);
      const nextDraft = await generate(fourth, "c096-4");
      const next = (
        await controller.publishPlacardVersion(
          nextDraft.placardVersionId,
          {},
          identity,
        )
      ).data;
      const reissue = await generate(second.info, "c096-2b");
      const before = await read(reader.controller);
      expect(live(before)).toEqual(reissue);
      const release = (
        await controller.publishPublicInfoVersion(
          fourth.versionId,
          {},
          identity,
        )
      ).data;
      const after = await read(readers[1]!.controller);
      expect(after.info.filter((row) => row.status === "published")).toEqual([
        release,
      ]);
      expect(after.placards.slice(0, 2)).toEqual([reissue, next]);
      expect(after.placards).toEqual(before.placards);
      expect
        .soft(live(after, before), "old info with 2b ahead of 4")
        .toBeNull();
      expect
        .soft(live(before, after), "old placards with 4 already issued")
        .toBeNull();
      expect(live(after)).toEqual(next);
      await checkDownload(downloads, next, release);
    } finally {
      await Promise.all(databases.map((db) => db.onModuleDestroy()));
    }
  },
);
