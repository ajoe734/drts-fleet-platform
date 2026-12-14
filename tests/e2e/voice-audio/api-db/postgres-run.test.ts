import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withVoiceAudioDatabase } from "./postgres-run";

const { Pool } = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
)("pg") as typeof import("pg");

const env = {
  VOICE_AUDIO_HOSTED_PG: "1",
  VOICE_AUDIO_PG_CONTROL_URL:
    "postgresql://synthetic@127.0.0.1/voice_audio_control",
};

describe("voice audio database ownership (offline PG client boundary)", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["transient", "collision", "replaced", "unavailable"])(
    "guards cleanup after %s",
    async (fault) => {
      const failure = new Error(fault);
      const use = vi.fn();
      const end = vi
        .spyOn(Pool.prototype, "end")
        .mockImplementation(async () => {});
      const drops: string[] = [];
      let name = "";
      let oid: string | undefined;
      let lookups = 0;
      const query = async (sql: string, params?: string[]) => {
        if (sql.startsWith("CREATE DATABASE")) {
          name = sql.split('"')[1]!;
          expect(name).toMatch(/^voice_audio_[0-9a-f]{32}$/);
          if (fault === "collision") {
            oid = "42";
            throw failure;
          }
          oid = /OID (\d+)/.exec(sql)?.[1] ?? "43";
        } else if (sql.startsWith("SELECT oid::text")) {
          expect(params).toEqual([name]);
          if (++lookups === 1 || fault === "unavailable") throw failure;
          if (fault === "replaced") oid = "42";
          return { rows: oid ? [{ oid }] : [] };
        } else if (sql.startsWith("DROP DATABASE")) {
          drops.push(sql);
          oid = undefined;
        } else {
          throw new Error("Unexpected control query");
        }
        return { rows: [] };
      };
      vi.spyOn(Pool.prototype, "query").mockImplementation(
        query as typeof Pool.prototype.query,
      );

      const result = withVoiceAudioDatabase(env, use);
      if (fault === "replaced") {
        await expect(result).rejects.toThrow("changed database identity");
      } else {
        await expect(result).rejects.toBe(failure);
      }
      expect(use).not.toHaveBeenCalled();
      expect(end).toHaveBeenCalledTimes(1);
      if (fault === "transient") {
        expect(drops).toEqual([`DROP DATABASE "${name}"`]);
        expect(oid).toBeUndefined();
        expect(lookups).toBe(3);
      } else {
        expect(drops).toEqual([]);
        expect(oid).toBeDefined();
        expect(lookups).toBe(fault === "collision" ? 0 : 2);
      }
    },
  );
});
