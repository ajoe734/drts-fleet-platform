import { randomUUID } from "node:crypto";
import type {
  ObjectStoreClient,
  ObjectStoreGetResult,
} from "../../../../apps/voice-media-worker/src/recording/object-store-client";

// One ephemeral in-memory store per isolated test. The store assigns every
// version and storage time. There is no latest lookup. This is not GCS.
export class ArchiveTestStore implements ObjectStoreClient {
  private readonly versions = new Map<
    string,
    { key: string; value: ObjectStoreGetResult }
  >();
  constructor(private readonly now: () => Date = () => new Date()) {}
  get size() {
    return this.versions.size;
  }
  async putObjectVersion(
    key: string,
    bytes: Uint8Array,
    metadata: Readonly<Record<string, string>>,
  ) {
    const versionId = randomUUID();
    const storedAt = this.now().toISOString();
    this.versions.set(versionId, {
      key,
      value: {
        versionId,
        storedAt,
        body: Uint8Array.from(bytes),
        metadata: { ...metadata },
      },
    });
    return { versionId, storedAt };
  }
  async getObjectVersion(key: string, versionId: string) {
    const item = this.versions.get(versionId);
    if (!item || item.key !== key) throw new Error("Unknown recording version");
    return structuredClone(item.value);
  }
  clear() {
    this.versions.clear();
  }
}
