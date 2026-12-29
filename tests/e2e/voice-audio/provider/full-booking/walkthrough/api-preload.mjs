// Installed over the API's preload. Only Google's public keys come from the
// stand-in. The API still checks signature, issuer, audience and principal.
import { redirectGoogleIdentity } from "../../asterisk/isolated/google-identity.mjs";
import { observeDispatch } from "./walkthrough/dispatch.mjs";
import { identityOrigin } from "./walkthrough/shared.mjs";

globalThis.fetch = redirectGoogleIdentity(globalThis.fetch, identityOrigin);
await import("./api-preload.real.mjs");
observeDispatch();
