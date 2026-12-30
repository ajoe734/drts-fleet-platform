// Simulator-only HTTPS fixture. The process binds to loopback and never proxies requests.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { setTimeout as wait } from "node:timers/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createNativePassengerDemoScenario, NATIVE_DEMO_BASE_URL } =
  require("../../../apps/passenger-app/lib/demo/native-passenger-demo.ts") as typeof import("../../../apps/passenger-app/lib/demo/native-passenger-demo.js");

const fixture = createNativePassengerDemoScenario();
let settingsReads = 0;
let firstAccount = true;
let restoredAccount = false;
const tls = process.argv[2];
if (!tls) throw new Error("Missing test TLS directory");
const server = createServer(
  {
    cert: readFileSync(tls + "/server.pem"),
    key: readFileSync(tls + "/server.key"),
  },
  async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    try {
      const path = req.url ?? "/";
      if (path === "/api/passenger-app/auth/providers") {
        res.end(JSON.stringify({ data: { providers: ["phone", "email"] } }));
        return;
      }
      let body = "";
      for await (const part of req) body += part;
      const response = await fixture.fetchFn(NATIVE_DEMO_BASE_URL + path, {
        method: req.method ?? "GET",
        headers: { authorization: req.headers.authorization ?? "" },
        body,
      });
      if (path === "/api/passenger-app/me" && req.method === "GET") {
        // The second Maestro flow keeps the same Keychain and fixture session.
        const restoring = existsSync(tls + "/restore");
        if (firstAccount || (restoring && !restoredAccount)) {
          firstAccount = false;
          restoredAccount = restoring;
          await wait(22000);
        }
      }
      if (path === "/api/passenger-app/settings" && ++settingsReads === 1) {
        // A late response must leave the retried booking form usable.
        await wait(22000);
      }
      res.statusCode = response.status;
      res.end(JSON.stringify(await response.json()));
    } catch {
      res.writeHead(500).end("{}");
    }
  },
);
server.listen(39443, "127.0.0.1", () => console.log("Simulator fixture ready"));
