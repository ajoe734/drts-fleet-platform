import { existsSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

// The Worker code that admits a call, bridges it and transfers it to an agent
// seat, loaded from its source. The isolated container has no build output, and
// a copy could drift from the candidate. Nothing is replaced: only
// `@drts/contracts` is narrowed to the one module that holds the schema this
// code uses at run time.
const root = new URL("../../../../", import.meta.url);
const worker = new URL("apps/voice-media-worker/src/", root);
const contracts = new URL("packages/contracts/src/", root);
const ours = (url) =>
  url?.endsWith(".ts") &&
  (url.startsWith(worker.href) || url.startsWith(contracts.href));

registerHooks({
  resolve(specifier, context, next) {
    if (!ours(context.parentURL)) return next(specifier, context);
    if (specifier === "@drts/contracts")
      return {
        url: new URL("voice-dialogue.ts", contracts).href,
        shortCircuit: true,
      };
    const file = new URL(`${specifier}.ts`, context.parentURL);
    return specifier.startsWith(".") && existsSync(file)
      ? { url: file.href, shortCircuit: true }
      : next(specifier, context);
  },
  load(url, context, next) {
    if (!ours(url)) return next(url, context);
    const source = readFileSync(fileURLToPath(url), "utf8");
    return {
      format: "module",
      source: stripTypeScriptTypes(source, { mode: "transform" }),
      shortCircuit: true,
    };
  },
});

export const { PbxGateway } = await import(
  new URL("pbx/pbx-gateway.ts", worker).href
);
// A function, not a class: it attaches the handoff loop to a PbxGateway.
export const { attachPbxHandoffWorker } = await import(
  new URL("handoff/pbx-handoff-worker.ts", worker).href
);
export const { createNativePbxWebSocketFactory } = await import(
  new URL("pbx/pbx-websocket-transport.ts", worker).href
);
export const { AriHttpClient } = await import(
  new URL("pbx/ari-http-client.ts", worker).href
);
export const { VoiceApiClient } = await import(
  new URL("server/voice-api-client.ts", worker).href
);
