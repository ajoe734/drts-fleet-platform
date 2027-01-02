import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const step = JSON.parse(
  execFileSync(
    "python3",
    [
      "-c",
      `import json, sys, yaml
steps = yaml.safe_load(open(sys.argv[1]))["jobs"]["health-check"]["steps"]
print(json.dumps(next(s for s in steps if s.get("name") == "Verify API tenant state")))`,
      resolve(__dirname, "../../../.github/workflows/deploy-dev.yml"),
    ],
    { encoding: "utf8", timeout: 10000 },
  ),
);
const candidate = "a".repeat(40);
const ready = {
  service: "api",
  status: "ok",
  candidateSha: candidate,
  tenantStateReady: true,
};

// Execute the workflow's shell, curl and jq against a loopback HTTP fixture.
async function runGate(body: unknown, status = 200) {
  const server = createServer((req, res) => {
    res.writeHead(req.url === "/api/health" ? status : 204);
    res.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No test port");
    return await promisify(execFile)("bash", ["-c", step.run], {
      env: {
        PATH: process.env.PATH,
        API_URL: `http://127.0.0.1:${address.port}`,
        CANDIDATE_SHA: candidate,
      },
      timeout: 3500,
    });
  } finally {
    server.close();
    await once(server, "close");
  }
}

describe("shared dev deployment requires the candidate API's tenant state", () => {
  it("accepts a loaded directory on the requested revision", async () => {
    expect(step.env).toMatchObject({
      API_URL: "${{ steps.urls.outputs.api }}",
      CANDIDATE_SHA: "${{ needs.deploy.outputs.candidate_sha }}",
    });
    expect(step["continue-on-error"]).toBeUndefined();
    await expect(runGate(ready)).resolves.toBeDefined();
  });
  it.each([
    { tenantStateReady: false },
    { tenantStateReady: undefined },
    { tenantStateReady: "true" },
    { candidateSha: "b".repeat(40) },
    { status: "degraded" },
    { service: "other" },
  ])("rejects HTTP 200 with %o", async (override) => {
    await expect(runGate({ ...ready, ...override })).rejects.toMatchObject({
      code: 1,
    });
  });
  it("rejects a redirect even with a valid health payload", async () => {
    await expect(runGate(ready, 302)).rejects.toMatchObject({ code: 1 });
  });
});
