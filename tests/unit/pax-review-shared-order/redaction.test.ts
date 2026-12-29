import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("keeps failed Playwright readbacks out of logs, error contexts and attachments", () => {
  const dir = mkdtempSync(join(tmpdir(), "pax-readback-"));
  const report = join(dir, "report.json");
  const inputs = {
    PROBE_SESSION: randomUUID(),
    PROBE_REFRESH: randomUUID(),
    PROBE_AUTH: randomUUID(),
  };
  const leaked = (s: string) =>
    Object.values(inputs).some((value) => s.includes(value));
  try {
    // Never relay the intentionally failing child, even when testing a vulnerable revision.
    const linux = process.platform === "linux";
    // Match the Ubuntu runner's pipe. Only the parent receives workflow
    // commands. Parse them in memory, never forward them to the outer CI job.
    const child = spawnSync(
      linux ? "bash" : process.execPath,
      [
        ...(linux
          ? ["-o", "pipefail", "-c", '"$@" | cat', "probe", process.execPath]
          : []),
        createRequire(import.meta.url).resolve("@playwright/test/cli"),
        "test",
        "-c",
        join(__dirname, "probe"),
        "--workers=1",
        "--reporter=list,json",
        "--output",
        join(dir, "results"),
      ],
      {
        env: {
          ...process.env,
          ...inputs,
          GITHUB_ACTIONS: String(linux),
          RUNNER_OS: "Linux",
          GITHUB_RUN_ID: "1",
          PAX_REVIEW_SHARED_DEV_SMOKE: "true",
          PLAYWRIGHT_JSON_OUTPUT_FILE: report,
        },
        timeout: 90_000,
        encoding: "utf8",
      },
    );
    expect(child.status).toBe(1);
    const json = readFileSync(report, "utf8");
    const specs = JSON.parse(json).suites[0].specs;
    expect(specs.length).toBe(2);
    const leaks = new Set<string>();
    const commands: string[] = [];
    const output = child.stdout.replace(
      /^::add-mask::([^\r\n]+)$/gm,
      (_, value) => {
        commands.push(value);
        return "";
      },
    );
    if (leaked(output + child.stderr)) leaks.add("stdio");
    if (leaked(json)) leaks.add("JSON report");
    for (const spec of specs) {
      const result = spec.tests[0].results[0];
      expect(result.status).toBe("failed");
      expect(/timed out|timeout/i.test(result.error.message)).toBe(
        spec.title === "timeout",
      );
      expect(/Request context disposed/.test(result.error.message)).toBe(
        spec.title === "disposed",
      );
      if (leaked(JSON.stringify(result.errors))) leaks.add("errors");
      const names = result.attachments.map(
        (item: { name: string }) => item.name,
      );
      expect(names.includes("error-context")).toBe(true);
      expect(names.includes("before-shared-dev-owned-API-facts")).toBe(true);
      expect(names.some((name: string) => name.startsWith("after-"))).toBe(
        false,
      );
      for (const item of result.attachments) {
        if (item.body && leaked(Buffer.from(item.body, "base64").toString()))
          leaks.add("attachment");
      }
    }
    for (const file of readdirSync(dir, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (
        file.isFile() &&
        leaked(readFileSync(join(file.parentPath, file.name), "utf8"))
      )
        leaks.add(
          file.name === "error-context.md" ? "error context" : "artifact",
        );
    }
    expect([...leaks]).toEqual([]);
    if (linux) {
      expect(
        child.stdout.match(/unfinished reporter line\n::add-mask::/g)?.length,
      ).toBe(2);
      for (const value of [inputs.PROBE_SESSION, inputs.PROBE_REFRESH])
        expect(commands.filter((item) => item === value).length).toBe(2);
      expect(commands.length).toBe(4);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 105_000);
