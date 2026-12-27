import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digestBytes } from "../evidence/format.mjs";
import {
  stageBookingArchive,
  verifyBookingArchive,
} from "./booking-archive.mjs";

for (const scenario of [
  "manifest missing",
  "redirected run directory",
  "invalid manifest",
  "cleanup failed",
  "URI as bytes",
]) {
  test(
    "reject " + scenario + " without publishing or exposing diagnostics",
    async (t) => {
      const parent = await mkdtemp(join(tmpdir(), "archive-deny-"));
      t.after(() => rm(parent, { recursive: true, force: true }));
      const publication = join(parent, "publication");
      await mkdir(publication, { mode: 0o700 });
      for (const name of ["cases", "plans", "runs"]) {
        const path = join(publication, name);
        if (name === "runs" && scenario === "redirected run directory")
          await symlink(join(publication, "plans"), path);
        else await mkdir(path, { mode: 0o700 });
      }
      const bytes = Buffer.from("private-invalid-manifest");
      const runSha256 = digestBytes(bytes);
      if (scenario === "invalid manifest")
        await writeFile(join(publication, "runs", runSha256 + ".json"), bytes, {
          mode: 0o600,
        });
      const artifacts = new Map();
      if (scenario === "URI as bytes")
        artifacts.set("test", "private-file-name");
      const source = {
        publication,
        artifacts,
        control: {
          runSha256,
          conclusion: "success",
          cleanupConclusion:
            scenario === "cleanup failed" ? "failure" : "success",
        },
      };
      const expected = { message: "invalid_booking_archive" };
      await assert.rejects(stageBookingArchive(parent, source), expected);
      await assert.rejects(verifyBookingArchive(publication, source), expected);
      assert.deepEqual(await readdir(parent), ["publication"]);
    },
  );
}
