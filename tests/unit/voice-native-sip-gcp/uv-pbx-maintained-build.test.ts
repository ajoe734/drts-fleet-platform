import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const modules = resolve("infra/gcp/voice-pbx/asterisk-modules");
const scratch: string[] = [];
const sha = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const read = (name: string) => readFileSync(join(modules, name), "utf8");
function checksums(manifest: string) {
  return read(manifest)
    .trim()
    .split("\n")
    .map((line) => {
      const hash = line.slice(0, 64);
      const name = line.slice(66);
      if (!/^[a-f0-9]{64} {2}/.test(line) || !name) {
        throw new Error(`Invalid checksum entry in ${manifest}`);
      }
      return { hash, name };
    });
}
const pin = Object.fromEntries(
  read("pinned-source.sh")
    .split("\n")
    .filter((line) => line.startsWith("ASTERISK_"))
    .map((line) => line.split("=")),
);
function temp() {
  const path = mkdtempSync(join(tmpdir(), "drts-pbx-maintained-"));
  scratch.push(path);
  return path;
}
function run(command: string, args: string[]) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}
function prepare(source: string, mode = "prepare") {
  return run("sh", [join(modules, "prepare-asterisk-source.sh"), source, mode]);
}
afterEach(() => {
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
});

describe("UV-PBX maintained source gate", () => {
  it("refuses an unreviewed archive before extracting anything", () => {
    const root = temp();
    const archive = join(root, "asterisk-22.12.0.tar.gz");
    writeFileSync(archive, "unknown or changed upstream bytes");
    const result = run("sh", [
      join(modules, "extract-pinned-source.sh"),
      archive,
      join(root, "extract"),
    ]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("FAILED");
  });

  it.each(["22.6.0", "22.12.1", "22-current", ""])(
    "refuses source version %s",
    (version) => {
      const source = temp();
      writeFileSync(join(source, ".version"), version + "\n");
      const result = prepare(source);
      expect(result.status).not.toBe(0);
      expect(result.output).toContain("Expected an extracted Asterisk 22.12.0");
    },
  );

  it("refuses a relabelled source without verified-archive provenance", () => {
    const source = temp();
    writeFileSync(join(source, ".version"), "22.12.0\n");
    expect(prepare(source).output).toContain(
      "Extract the verified official archive",
    );
    expect(prepare(source).status).not.toBe(0);
  });

  it("pins patch identity and protects every patched and required-module source", () => {
    expect(sha(read("drts-paired-pilot.patch"))).toBe(
      pin.ASTERISK_PATCH_SHA256,
    );
    const original = read("asterisk-22.12.0-original.sha256")
      .trim()
      .split("\n");
    const patched = read("asterisk-22.12.0-patched.sha256").trim().split("\n");
    expect(original).toHaveLength(8);
    expect(patched).toHaveLength(11);
    for (const line of original) {
      expect(
        patched.some((entry) => entry.split(/\s+/)[1] === line.split(/\s+/)[1]),
      ).toBe(true);
    }
    // Context-free insertions applied to the wrong functions on the first real build.
    expect(read("drts-paired-pilot.patch")).not.toMatch(/^@@ -[1-9]\d*,0 /m);
    expect(read("asterisk-22.12.0-media.sha256")).toContain(
      "channels/chan_pjsip.c",
    );
    expect(read("asterisk-22.12.0-media.sha256")).toContain(
      "channels/chan_websocket.c",
    );
  });

  it("replays production C grant, writer, terminal, clock and sample alignment fixtures without services", () => {
    const root = temp();
    // The three new production headers are entirely represented by patch additions.
    let name = "";
    const headers = new Map<string, string[]>();
    for (const line of read("drts-paired-pilot.patch").split("\n")) {
      if (line.startsWith("--- ")) name = "";
      if (line.startsWith("+++ b/include/asterisk/drts_")) {
        name = line.slice(6);
        headers.set(name, []);
      } else if (name && line.startsWith("+"))
        headers.get(name)!.push(line.slice(1));
    }
    expect(headers.size).toBe(3);
    for (const [header, lines] of headers) {
      mkdirSync(join(root, "include/asterisk"), { recursive: true });
      writeFileSync(join(root, header), lines.join("\n") + "\n");
    }
    const result = run("python3", [
      join(modules, "fixtures/run-native.py"),
      root,
      join(root, "output"),
    ]);
    expect(result.output).toContain("PASS provider normal");
    expect(result.output).toContain("PASS provider later-stasis");
    expect(result.status, result.output).toBe(0);
  }, 60_000);

  it.skipIf(!process.env.ASTERISK_TEST_ARCHIVE)(
    "verifies official bytes, eight stock inputs and eleven patched inputs; rejects forged stamps",
    () => {
      const root = temp();
      const extracted = join(root, "extracted");
      const result = run("sh", [
        join(modules, "extract-pinned-source.sh"),
        process.env.ASTERISK_TEST_ARCHIVE!,
        extracted,
      ]);
      expect(result.status, result.output).toBe(0);
      const source = join(extracted, "asterisk-22.12.0");
      expect(prepare(source, "verify").status).not.toBe(0);
      for (const { name } of checksums("asterisk-22.12.0-original.sha256")) {
        const file = join(source, name);
        const bytes = readFileSync(file);
        writeFileSync(
          file,
          Buffer.concat([bytes, Buffer.from("\n/* unexpected input */\n")]),
        );
        expect(prepare(source).status, file).not.toBe(0);
        writeFileSync(file, bytes);
      }
      expect(prepare(source).status).toBe(0);
      expect(prepare(source).status).toBe(0);
      expect(prepare(source, "verify").status).toBe(0);
      const stamp = join(source, ".drts-paired-pilot.sha256");
      const knownStamp = readFileSync(stamp, "utf8");
      for (const { hash, name } of checksums(
        "asterisk-22.12.0-patched.sha256",
      )) {
        const file = join(source, name);
        const bytes = readFileSync(file);
        const altered = Buffer.concat([
          bytes,
          Buffer.from("\n/* forged post-patch input */\n"),
        ]);
        writeFileSync(file, altered);
        writeFileSync(stamp, knownStamp.replace(hash, sha(altered)));
        expect(prepare(source, "verify").status, name).not.toBe(0);
        writeFileSync(file, bytes);
        writeFileSync(stamp, knownStamp);
      }
      for (const name of [
        "channels/chan_websocket.c",
        "channels/chan_pjsip.c",
        "res/ari/resource_recordings.c",
      ]) {
        const file = join(source, name);
        const bytes = readFileSync(file);
        writeFileSync(
          file,
          Buffer.concat([bytes, Buffer.from("\n/* changed module */\n")]),
        );
        expect(prepare(source, "verify").status, name).not.toBe(0);
        writeFileSync(file, bytes);
      }
      writeFileSync(stamp, pin.ASTERISK_PATCH_SHA256 + "\n");
      expect(prepare(source, "verify").status).not.toBe(0);
      writeFileSync(stamp, knownStamp);
      expect(prepare(source, "verify").status).toBe(0);
    },
    60_000,
  );
});
