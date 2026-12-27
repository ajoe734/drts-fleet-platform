import { expect, it } from "vitest";
import { ArchiveTestStore } from "./paired-archive-store";

it("assigns versions and times itself and keeps every version immutable", async () => {
  let now = Date.UTC(2026, 0, 1);
  const store = new ArchiveTestStore(() => new Date(now));
  const body = Buffer.from([3, 5]);
  const metadata = { channel: "outbound" };
  const first = await store.putObjectVersion("key", body, metadata);
  body.fill(7);
  metadata.channel = "inbound";
  now += 1000;
  const second = await store.putObjectVersion("key", body, metadata);
  expect(second.versionId).not.toBe(first.versionId);
  (await store.getObjectVersion("key", first.versionId)).body.fill(8);
  expect(await store.getObjectVersion("key", first.versionId)).toEqual({
    ...first,
    storedAt: "2026-01-01T00:00:00.000Z",
    body: Uint8Array.from([3, 5]),
    metadata: { channel: "outbound" },
  });
  expect(await store.getObjectVersion("key", second.versionId)).toEqual({
    ...second,
    storedAt: "2026-01-01T00:00:01.000Z",
    body: Uint8Array.from([7, 7]),
    metadata: { channel: "inbound" },
  });
});

it("reads only an exact key and version, and nothing after clear", async () => {
  const store = new ArchiveTestStore();
  const { versionId } = await store.putObjectVersion("key", Buffer.from([1]), {
    channel: "inbound",
  });
  expect(store.size).toBe(1);
  await expect(store.getObjectVersion("other", versionId)).rejects.toThrow(
    "Unknown recording version",
  );
  for (const version of ["latest", "", "1"])
    await expect(store.getObjectVersion("key", version)).rejects.toThrow(
      "Unknown recording version",
    );
  store.clear();
  expect(store.size).toBe(0);
  await expect(store.getObjectVersion("key", versionId)).rejects.toThrow(
    "Unknown recording version",
  );
});
