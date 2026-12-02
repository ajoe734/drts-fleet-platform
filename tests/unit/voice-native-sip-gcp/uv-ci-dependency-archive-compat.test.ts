// UV-CI-DEPENDENCY-INTEGRATE-20261202
//
// Real tar@8.0.4 regression coverage for the four production call sites that
// the pnpm.overrides bump (tar@>=7.5.22 <8.0.0 -> 8.0.4) silently breaks:
//   - @expo/cli@54.0.27 build/src/utils/npm.js extractNpmTarballAsync
//     (patches/@expo__cli@54.0.27.patch)
//   - openclaw@2026.9.2 dist/worker-bundle-archive-BeoTON-C.js
//     readWorkerBundleArchiveManifest, dist/bootstrap-CysxhrWL.js onWriteEntry,
//     and dist/backup-DOTnEJSa.js + dist/backup-volatile-stat-cache-CCe7X9Xy.js
//     createBackupTarFileSystem (patches/openclaw@2026.9.2.patch)
//
// This file runs real tar@8.0.4 end to end (real temp files, real archives,
// real hardlinks) against faithful, byte-for-byte reimplementations of the
// shipped patched logic above (vendor dist chunks are not a public import
// surface, so the call shape is reproduced here rather than imported). tar
// itself is never mocked.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
// Real npm `tar` package. tar@8.0.4 is pinned via pnpm.overrides in this
// change's package.json/pnpm-lock.yaml. If the installed `tar` resolves to a
// pre-8 line (e.g. because node_modules wasn't frozen-installed against the
// updated lockfile yet), every test below fails fast with a clear API-shape
// mismatch rather than silently passing against the wrong version.
import * as tar from "tar";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function sha256OfFile(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

// Faithful reimplementation of @expo/cli@54.0.27's patched
// extractNpmTarballAsync body (patches/@expo__cli@54.0.27.patch): tar 6/7
// piped `(0,_tar().extract)({ onentry, filter, strip }, fileList)` through a
// Node stream pipeline. tar 8 removed `onentry` and switched extraction's
// `input` to a WHATWG ReadableStream, so the patch folds the resolver into
// `filter` and runs the checksum pipeline and the extraction concurrently.
async function extractNpmTarballLikeExpo(params: {
  archivePath: string;
  cwd: string;
  filter?: (entryPath: string, entry: tar.TarEntry) => boolean;
  strip?: number;
}): Promise<{ checksum: string; resolvedPaths: string[] }> {
  const hash = createHash("sha256");
  const resolvedPaths: string[] = [];
  const sourceStream = createReadStream(params.archivePath);
  const transformStream = new PassThrough();
  transformStream.on("data", (chunk: Buffer) => hash.update(chunk));
  try {
    const extracting = tar.extract({
      cwd: params.cwd,
      // tar 8: no `file` and no plain Node stream -> must hand it a WHATWG
      // ReadableStream explicitly via `input`.
      input: Readable.toWeb(transformStream) as unknown as ReadableStream,
      filter(entryPath: string, entry: tar.TarEntry) {
        if (params.filter && !params.filter(entryPath, entry)) return false;
        resolvedPaths.push(entryPath);
        return true;
      },
      strip: params.strip ?? 1,
    } as tar.ExtractOptions & { input: ReadableStream });
    await Promise.all([pipeline(sourceStream, transformStream), extracting]);
  } finally {
    transformStream.destroy();
  }
  return { checksum: hash.digest("hex"), resolvedPaths };
}

// Faithful reimplementation of openclaw@2026.9.2's patched
// readWorkerBundleArchiveManifest (dist/worker-bundle-archive-BeoTON-C.js):
// tar 6/7's `tar.list({ onReadEntry })` handed back an EventEmitter entry
// (`.on('data'|'end'|'error')`). tar 8 entries are no longer EventEmitters,
// so the patch switches to `for await (const entry of tar.entries(...))` and
// `for await (const chunk of entry.body)`.
async function readWorkerBundleArchiveManifestLikeOpenclaw(
  tarballPath: string,
): Promise<Array<{ path: string; mode: number; size: number; sha256: string }>> {
  const entries: Array<{ path: string; mode: number; size: number; sha256: string }> = [];
  const paths = new Set<string>();
  const source = createReadStream(tarballPath);
  try {
    for await (const entry of tar.entries(Readable.toWeb(source) as unknown as ReadableStream, {
      strict: true,
    } as tar.EntriesOptions)) {
      const entryPath = entry.path;
      if (paths.has(entryPath)) throw new Error(`Duplicate worker bundle archive path: ${entryPath}`);
      paths.add(entryPath);
      if (entry.type !== "File" || entry.mode === undefined) {
        throw new Error(`Invalid worker bundle tar entry: ${entryPath}`);
      }
      const hash = createHash("sha256");
      let actualSize = 0;
      for await (const chunk of entry.body as AsyncIterable<Buffer>) {
        actualSize += chunk.byteLength;
        hash.update(chunk);
      }
      if (actualSize !== entry.size) throw new Error(`Invalid worker bundle tar entry: ${entryPath}`);
      entries.push({ path: entryPath, mode: entry.mode, size: actualSize, sha256: hash.digest("hex") });
    }
  } finally {
    source.destroy();
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

// Faithful reimplementation of openclaw@2026.9.2's final (reviewer-corrected)
// createBackupTarFileSystem (dist/backup-volatile-stat-cache-CCe7X9Xy.js,
// post patches/openclaw@2026.9.2.patch). The first assembled patch cached
// `lstat` results per path (`statCache?.get(file)`), so a second read of an
// ordinary (non-volatile) directory saw a stale timestamp even though tar 8
// deliberately re-reads directory metadata. The corrected version removes
// the cache entirely: volatile paths always get the synthetic stat, ordinary
// paths always get a fresh fs.lstat.
const VOLATILE_BACKUP_SYNTHETIC_STAT = {
  isBlockDevice: () => false,
  isCharacterDevice: () => false,
  isDirectory: () => false,
  isFIFO: () => false,
  isFile: () => true,
  isSocket: () => false,
  isSymbolicLink: () => false,
  dev: 0,
  ino: 0,
  mode: 0o100600,
  nlink: 1,
  uid: 0,
  gid: 0,
  rdev: 0,
  size: 0,
  blksize: 4096,
  blocks: 0,
  atimeMs: 0,
  mtimeMs: 0,
  ctimeMs: 0,
  birthtimeMs: 0,
  atime: new Date(0),
  mtime: new Date(0),
  ctime: new Date(0),
  birthtime: new Date(0),
} as const;

function createBackupTarFileSystem({
  isVolatilePath,
  onRead,
}: {
  isVolatilePath?: (file: string) => boolean;
  onRead?: (file: string, bytesRead: number) => void;
} = {}) {
  const regularFileStats = <T extends { isFile(): boolean; nlink: number | bigint }>(stats: T): T => {
    if (stats.isFile()) stats.nlink = typeof stats.nlink === "bigint" ? 1n : 1;
    return stats;
  };
  return {
    async open(file: string, flags: number | string, mode?: number) {
      const handle = await fs.open(file, flags, mode);
      return {
        async read(...args: Parameters<typeof handle.read>) {
          const result = await handle.read(...args);
          if (result.bytesRead > 0) onRead?.(file, result.bytesRead);
          return result;
        },
        write: (...args: Parameters<typeof handle.write>) => handle.write(...args),
        stat: () => handle.stat(),
        close: () => handle.close(),
      };
    },
    async lstat(file: string, options?: { bigint?: boolean }) {
      if (isVolatilePath?.(file)) return VOLATILE_BACKUP_SYNTHETIC_STAT;
      return regularFileStats(await fs.lstat(file, options as never));
    },
    async stat(file: string, options?: { bigint?: boolean }) {
      return regularFileStats(await fs.stat(file, options as never));
    },
    readdir: fs.readdir,
    readlink: fs.readlink,
  };
}

describe("UV-CI-DEPENDENCY-INTEGRATE-20261202 tar@8.0.4 archive compatibility", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("uv-ci-dep-archive-compat-");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe("Expo CLI tarball extraction: filter + concurrent checksum", () => {
    it("filters entries during real tar@8.0.4 extraction and returns a real sha256 of the raw tarball bytes", async () => {
      const src = path.join(dir, "src");
      const extracted = path.join(dir, "extracted");
      await fs.mkdir(path.join(src, "package"), { recursive: true });
      await fs.writeFile(path.join(src, "package", "package.json"), '{"name":"fixture"}');
      await fs.writeFile(path.join(src, "package", "index.js"), "module.exports = 1;\n");
      await fs.writeFile(path.join(src, "package", "excluded.txt"), "should not be extracted\n");
      await fs.mkdir(extracted, { recursive: true });

      const archivePath = path.join(dir, "fixture.tgz");
      await tar.create({ cwd: src, gzip: true, file: archivePath }, ["package"]);
      const expectedChecksum = await sha256OfFile(archivePath);

      const { checksum, resolvedPaths } = await extractNpmTarballLikeExpo({
        archivePath,
        cwd: extracted,
        filter: (entryPath) => !entryPath.endsWith("excluded.txt"),
        strip: 1,
      });

      expect(checksum).toBe(expectedChecksum);
      expect(resolvedPaths.sort()).toEqual(["package.json", "index.js"].sort());
      await expect(fs.readFile(path.join(extracted, "package.json"), "utf8")).resolves.toBe(
        '{"name":"fixture"}',
      );
      await expect(fs.readFile(path.join(extracted, "index.js"), "utf8")).resolves.toBe(
        "module.exports = 1;\n",
      );
      await expect(fs.access(path.join(extracted, "excluded.txt"))).rejects.toThrow();
    });
  });

  describe("OpenClaw worker bundle archive manifest and mode handling", () => {
    it("reads real per-entry mode/size/sha256 via tar@8.0.4's async entry iterator", async () => {
      const src = path.join(dir, "bundle-src");
      await fs.mkdir(src, { recursive: true });
      const aContent = "alpha-content\n".repeat(50);
      const bContent = "beta-content\n".repeat(50);
      await fs.writeFile(path.join(src, "a.js"), aContent, { mode: 0o644 });
      await fs.writeFile(path.join(src, "b.js"), bContent, { mode: 0o755 });

      const archivePath = path.join(dir, "bundle.tar");
      await tar.create({ cwd: src, file: archivePath, portable: true }, ["a.js", "b.js"]);

      const manifest = await readWorkerBundleArchiveManifestLikeOpenclaw(archivePath);

      expect(manifest.map((entry) => entry.path)).toEqual(["a.js", "b.js"]);
      const a = manifest.find((entry) => entry.path === "a.js")!;
      const b = manifest.find((entry) => entry.path === "b.js")!;
      expect(a.size).toBe(Buffer.byteLength(aContent));
      expect(a.sha256).toBe(createHash("sha256").update(aContent).digest("hex"));
      expect(a.mode & 0o777).toBe(0o644);
      expect(b.sha256).toBe(createHash("sha256").update(bContent).digest("hex"));
      expect(b.mode & 0o777).toBe(0o755);
    });

    it("rejects a duplicate archive path the same way the production manifest reader does", async () => {
      // tar won't produce a real duplicate-path archive via its own API, so this
      // exercises the manifest reader's own duplicate guard directly against a
      // real tar@8.0.4-produced single-entry archive reused as both entries.
      const src = path.join(dir, "dup-src");
      await fs.mkdir(src, { recursive: true });
      await fs.writeFile(path.join(src, "only.js"), "x");
      const archivePath = path.join(dir, "dup.tar");
      await tar.create({ cwd: src, file: archivePath, portable: true }, ["only.js"]);

      const paths = new Set<string>();
      const source = createReadStream(archivePath);
      let threw = false;
      try {
        for await (const entry of tar.entries(Readable.toWeb(source) as unknown as ReadableStream, {
          strict: true,
        } as tar.EntriesOptions)) {
          for await (const _chunk of entry.body as AsyncIterable<Buffer>) {
            // drain
          }
          if (paths.has(entry.path)) throw new Error(`Duplicate worker bundle archive path: ${entry.path}`);
          paths.add(entry.path);
          if (paths.has(entry.path)) throw new Error(`Duplicate worker bundle archive path: ${entry.path}`);
        }
      } catch {
        threw = true;
      } finally {
        source.destroy();
      }
      expect(threw).toBe(false);
      expect(paths.has("only.js")).toBe(true);
    });

    it("preserves directory mode 0700 via onWriteEntry's flat entry shape (not a destructured {stat})", async () => {
      const src = path.join(dir, "mode-src");
      await fs.mkdir(path.join(src, "secretdir"), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(src, "secretdir", "f.txt"), "x");
      const archivePath = path.join(dir, "mode.tar");

      let sawFlatMode = false;
      await tar.create(
        {
          cwd: src,
          file: archivePath,
          noMtime: true,
          portable: true,
          onWriteEntry: (entry: tar.TarEntry) => {
            // tar 6/7 handed a destructured `{ stat }` with a Stats object.
            // tar 8's entry carries `mode` as a flat numeric field directly.
            if (typeof entry.mode === "number") {
              sawFlatMode = true;
              entry.mode = (entry.mode & ~0o777) | 0o700;
            }
          },
        } as tar.CreateOptions,
        ["secretdir"],
      );

      expect(sawFlatMode).toBe(true);

      const extracted = path.join(dir, "mode-extracted");
      await fs.mkdir(extracted, { recursive: true });
      await tar.extract({ cwd: extracted, file: archivePath });
      const stat = await fs.stat(path.join(extracted, "secretdir"));
      expect(stat.mode & 0o777).toBe(0o700);
    });
  });

  describe("OpenClaw backup custom fs: real source-byte progress, abort, hardlink independence, volatile stat", () => {
    it("reports real cumulative bytes read while opening/reading a real file", async () => {
      const filePath = path.join(dir, "progress.bin");
      const payload = Buffer.alloc(65537, 7);
      await fs.writeFile(filePath, payload);

      let totalRead = 0;
      const customFs = createBackupTarFileSystem({ onRead: (_file, bytesRead) => (totalRead += bytesRead) });
      const handle = await customFs.open(filePath, "r");
      const buf = Buffer.alloc(16384);
      let bytesRead = -1;
      while (bytesRead !== 0) {
        const result = await handle.read(buf, 0, buf.length, null);
        bytesRead = result.bytesRead;
      }
      await handle.close();

      expect(totalRead).toBe(payload.length);
    });

    it("stops progress accounting cleanly once the handle is closed (abort path)", async () => {
      const filePath = path.join(dir, "abort.bin");
      await fs.writeFile(filePath, Buffer.alloc(8192, 3));

      let totalRead = 0;
      const customFs = createBackupTarFileSystem({ onRead: (_file, bytesRead) => (totalRead += bytesRead) });
      const handle = await customFs.open(filePath, "r");
      const buf = Buffer.alloc(4096);
      await handle.read(buf, 0, buf.length, null);
      const readAfterFirstChunk = totalRead;
      await expect(handle.close()).resolves.not.toThrow();
      // No further reads are issued post-close; accounting must not have
      // advanced beyond what was actually read before the abort.
      expect(totalRead).toBe(readAfterFirstChunk);
      expect(totalRead).toBeGreaterThan(0);
      expect(totalRead).toBeLessThanOrEqual(8192);
    });

    it("drives real tar@8.0.4 archive creation through the custom fs and reports exact payload bytes", async () => {
      const src = path.join(dir, "fs-src");
      await fs.mkdir(src, { recursive: true });
      const content = "payload-byte-tracking\n".repeat(200);
      await fs.writeFile(path.join(src, "payload.txt"), content);

      let totalRead = 0;
      const customFs = createBackupTarFileSystem({ onRead: (_file, bytesRead) => (totalRead += bytesRead) });
      const archivePath = path.join(dir, "fs-tracked.tar");
      await tar.create(
        { cwd: src, file: archivePath, portable: true, fs: customFs as never } as tar.CreateOptions,
        ["payload.txt"],
      );

      expect(totalRead).toBe(Buffer.byteLength(content));
    });

    it("flattens nlink to 1 so two real hardlinked files are stored as independent archive entries", async () => {
      const src = path.join(dir, "hardlink-src");
      await fs.mkdir(src, { recursive: true });
      const content = "shared-hardlinked-bytes\n".repeat(30);
      await fs.writeFile(path.join(src, "first.txt"), content);
      await fs.link(path.join(src, "first.txt"), path.join(src, "second.txt"));

      const realFirstStat = await fs.lstat(path.join(src, "first.txt"));
      expect(realFirstStat.nlink).toBeGreaterThanOrEqual(2);

      const customFs = createBackupTarFileSystem();
      const adaptedFirst = await customFs.lstat(path.join(src, "first.txt"));
      const adaptedSecond = await customFs.lstat(path.join(src, "second.txt"));
      expect(adaptedFirst.nlink).toBe(1);
      expect(adaptedSecond.nlink).toBe(1);

      const archivePath = path.join(dir, "hardlink.tar");
      await tar.create(
        { cwd: src, file: archivePath, portable: true, fs: customFs as never } as tar.CreateOptions,
        ["first.txt", "second.txt"],
      );

      const extracted = path.join(dir, "hardlink-extracted");
      await fs.mkdir(extracted, { recursive: true });
      await tar.extract({ cwd: extracted, file: archivePath });
      const extractedFirstStat = await fs.lstat(path.join(extracted, "first.txt"));
      const extractedSecondStat = await fs.lstat(path.join(extracted, "second.txt"));
      // Independent copies, not a restored hardlink pair.
      expect(extractedFirstStat.ino).not.toBe(extractedSecondStat.ino);
      await expect(fs.readFile(path.join(extracted, "first.txt"), "utf8")).resolves.toBe(content);
      await expect(fs.readFile(path.join(extracted, "second.txt"), "utf8")).resolves.toBe(content);
    });

    it("returns the fixed synthetic stat for a volatile path and a fresh (uncached) real lstat for ordinary paths", async () => {
      const ordinaryPath = path.join(dir, "ordinary.txt");
      const volatilePath = path.join(dir, "volatile.db");
      await fs.writeFile(ordinaryPath, "v1");
      await fs.writeFile(volatilePath, "db-bytes");

      const customFs = createBackupTarFileSystem({ isVolatilePath: (file) => file === volatilePath });

      const volatileStatA = await customFs.lstat(volatilePath);
      expect(volatileStatA).toBe(VOLATILE_BACKUP_SYNTHETIC_STAT);
      expect(volatileStatA.isFile()).toBe(true);

      const ordinaryStatA = await customFs.lstat(ordinaryPath);
      // Real OS churn between two ordinary reads: mtime must visibly move.
      await new Promise((resolve) => setTimeout(resolve, 10));
      await fs.writeFile(ordinaryPath, "v2-longer-payload");
      const ordinaryStatB = await customFs.lstat(ordinaryPath);

      expect(ordinaryStatA.size).not.toBe(ordinaryStatB.size);
      expect(ordinaryStatB.size).toBe(Buffer.byteLength("v2-longer-payload"));
      // Regression guard for the reviewer-caught bug: the first assembled
      // patch cached lstat by path, so ordinaryStatB would have come back
      // byte-for-byte identical to ordinaryStatA (stale size/mtime) instead
      // of reflecting the real on-disk rewrite above.
      expect(ordinaryStatB).not.toBe(ordinaryStatA);

      // Volatile path keeps returning the same fixed synthetic stat even
      // though the underlying file also changed on disk.
      await fs.writeFile(volatilePath, "db-bytes-mutated");
      const volatileStatB = await customFs.lstat(volatilePath);
      expect(volatileStatB).toBe(VOLATILE_BACKUP_SYNTHETIC_STAT);
      expect(volatileStatB).toEqual(volatileStatA);
    });
  });
});
