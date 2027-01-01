// Installed over the API's preload. Only Google's public keys come from the
// stand-in. The API still checks signature, issuer, audience and principal.
import { appendFileSync } from "node:fs";
import { redirectGoogleIdentity } from "../../asterisk/isolated/google-identity.mjs";
import { observeDispatch } from "./walkthrough/dispatch.mjs";
import { identityOrigin } from "./walkthrough/shared.mjs";

const origStderrWrite = process.stderr.write.bind(process.stderr);
const diagPattern =
  /error|exception|500|409|400|failed|invalid|constraint|column|deadlock|voice-domain|owned-mobility|phase1_/i;
process.stderr.write = (chunk, ...rest) => {
  try {
    const text =
      typeof chunk === "string" ? chunk : (chunk?.toString?.("utf8") ?? "");
    for (const line of text.split(/\r?\n/)) {
      if (!line || !diagPattern.test(line)) continue;
      const clean = line
        .replace(/\+886\d+/g, "+886[REDACTED]")
        .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
        .slice(0, 400);
      appendFileSync(
        "/tmp/walkthrough/stand-ins.log",
        `[api-stderr] ${clean}\n`,
      );
    }
  } catch {
    // The optional walkthrough log must never interrupt the original stderr write.
  }
  return origStderrWrite(chunk, ...rest);
};

globalThis.fetch = redirectGoogleIdentity(globalThis.fetch, identityOrigin);
await import("./api-preload.real.mjs");
observeDispatch();
