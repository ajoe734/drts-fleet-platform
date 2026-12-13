/**
 * No-network regression for FLEET-HOSTED-MAILBOX-HELPER-PATH-20261203.
 * Launches two tiny fixtures through the real tsx CLI, the same way
 * ci-integ.yml runs `pnpm exec tsx tests/e2e/fleet-human-role-hosted/
 * fleet-human-roles.ts`, to prove the old `import.meta.dirname` pattern
 * fails under that launch mode and the new `resolveSiblingScriptPath`
 * pattern (protocol.ts) succeeds under the exact same runtime.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const require = createRequire(import.meta.url);

function resolveTsxCli(): string | null {
  try {
    return require.resolve("tsx/dist/cli.mjs", { paths: [repoRoot] });
  } catch {
    // Fall through to a direct pnpm-store scan below.
  }
  const pnpmDir = path.join(repoRoot, "node_modules", ".pnpm");
  if (!existsSync(pnpmDir)) return null;
  const match = readdirSync(pnpmDir).find((name) => name.startsWith("tsx@"));
  if (!match) return null;
  const cli = path.join(pnpmDir, match, "node_modules", "tsx", "dist", "cli.mjs");
  return existsSync(cli) ? cli : null;
}

function runFixture(fixture: string) {
  const tsxCli = resolveTsxCli();
  if (!tsxCli) return null;
  return spawnSync(process.execPath, [tsxCli, path.join(here, "fixtures", fixture)], {
    cwd: here,
    encoding: "utf-8",
    timeout: 30_000,
  });
}

describe("same-file directory resolution under tsx's real launch mode", () => {
  it("reproduces the historical failure: import.meta.dirname is undefined under tsx", () => {
    const result = runFixture("tsx-dirname-old.ts");
    if (!result) return; // tsx unresolvable in this sandbox; CI always has it installed.
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/paths\[0\]|Received undefined/);
  });

  it("resolves the sibling mailbox helper via the fixed protocol.ts helper", () => {
    const result = runFixture("tsx-dirname-new.ts");
    if (!result) return;
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout.trim()) as { resolved: string; content: string };
    expect(parsed.resolved).toBe(path.join(here, "fixtures", "sibling-marker.txt"));
    expect(parsed.content.trim()).toBe("fleet-hosted-mailbox-helper-path-marker");
  });
});
