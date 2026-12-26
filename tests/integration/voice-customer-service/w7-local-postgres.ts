import { execFileSync } from "node:child_process";

// Local runs use a freshly provisioned bootstrap database inside a disposable
// network namespace. Match the raw URL so pg and libpq cannot interpret query
// parameters, escaped hostnames or path normalization differently.
export function w7PostgresTarget(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const url = env.UV_BOOKING_TEST_DATABASE_URL;
  if (env.GITHUB_ACTIONS === "true")
    return url ? { source: "github-actions" as const, url } : undefined;
  if (env.CI && url)
    throw new Error("W7 PostgreSQL in CI requires the hosted workflow.");
  if (env.W7_LOCAL_POSTGRES === undefined) return undefined;
  if (
    env.W7_LOCAL_POSTGRES !== "1" ||
    env.CI ||
    env.GITHUB_ACTIONS ||
    env.PGHOSTADDR ||
    env.PGSERVICE ||
    !url ||
    !/^postgresql:\/\/postgres@127\.0\.0\.1:5432\/w7_test_[a-f0-9]{32}$/.test(
      url,
    )
  )
    throw new Error(
      "W7_LOCAL_POSTGRES=1 requires an isolated loopback UV_BOOKING_TEST_DATABASE_URL outside CI.",
    );
  return { source: "local-postgres" as const, url };
}

export function w7Version(target: ReturnType<typeof w7PostgresTarget>) {
  if (!target) throw new Error("W7 PostgreSQL target required.");
  const sourceSha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  return target.source === "local-postgres"
    ? { sourceSha, source: target.source, workflowSha: null, runId: null }
    : {
        sourceSha,
        workflowSha: process.env.GITHUB_SHA ?? null,
        runId: process.env.GITHUB_RUN_ID ?? null,
      };
}
