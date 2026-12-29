import { createServer } from "node:http";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { test, type Page } from "@playwright/test";
import { recordOrderEvidence } from "../../../e2e/pax-review-shared-order/evidence";
import { createJourneyProgress } from "../../../e2e/pax-review-shared-order/progress";

// Run only in the private child of redaction.test.ts. The Playwright worker
// must actually fail so its normal list, JSON and error-context writers run.
for (const trigger of ["timeout", "disposed"]) {
  test(trigger, async ({ playwright }, info) => {
    const { PROBE_SESSION, PROBE_REFRESH, PROBE_AUTH } = process.env;
    if (!PROBE_SESSION || !PROBE_REFRESH || !PROBE_AUTH)
      throw new Error("Missing offline probe inputs");
    const request = await playwright.request.newContext({
      timeout: 1000,
      extraHTTPHeaders: {
        Cookie: `pax_session=${PROBE_SESSION}; pax_refresh=${PROBE_REFRESH}`,
        "X-Serverless-Authorization": `Bearer ${PROBE_AUTH}`,
      },
    });
    const server = createServer((req, res) => {
      if (
        !req.headers.cookie?.includes(PROBE_REFRESH) ||
        !req.headers.cookie.includes(PROBE_SESSION) ||
        !req.headers["x-serverless-authorization"]?.includes(PROBE_AUTH)
      ) {
        res.writeHead(400).end();
        return;
      }
      if (req.url?.includes("/before/record")) {
        res.setHeader("Set-Cookie", [
          `pax_session=${PROBE_SESSION}; HttpOnly; Path=/`,
          `pax_refresh=${PROBE_REFRESH}; HttpOnly; Path=/`,
        ]);
        res.end(
          JSON.stringify({
            data: {
              ride: { order: { order_id: "before" } },
              unexpected: { refresh_token: PROBE_REFRESH },
            },
          }),
        );
        return;
      }
      res.writeHead(200).flushHeaders();
      if (trigger === "disposed") void request.dispose();
      // Otherwise leave the response open until the real request times out.
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No loopback server");
      process.env.PAX_REVIEW_PASSENGER_ORIGIN = `http://127.0.0.1:${address.port}`;
      const pax = {
        request,
        screenshot: async () => Buffer.from("offline"),
      } as unknown as Page;
      const progress = createJourneyProgress(
        info.outputPath("safe-progress.json"),
      );
      // Reproduce a worker registering masks between the list reporter's
      // separate writes of a line and its newline on the runner pipe.
      if (process.platform === "linux")
        appendFileSync(
          `/proc/${process.ppid}/fd/1`,
          "unfinished reporter line",
        );
      await recordOrderEvidence("before", "before", { pax }, info);
      await progress.step("readback", () =>
        recordOrderEvidence("after", "after", { pax }, info),
      );
    } finally {
      server.closeAllConnections();
      server.close();
      await request.dispose();
    }
  });
}
