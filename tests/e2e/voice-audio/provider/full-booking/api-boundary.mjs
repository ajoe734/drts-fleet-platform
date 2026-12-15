import { createRequire } from "node:module";
import { observeHandoffFailures } from "./handoff-observation.mjs";
import { geocode } from "./maps.mjs";

// Installed before Nest loads the Google adapter. There are no Maps keys
// and no external application requests except Google public signing keys.
const points = JSON.parse(process.env.SYNTHETIC_STOPS);
const upstream = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (
    url.origin === "https://maps.googleapis.com" &&
    url.pathname === "/maps/api/geocode/json"
  ) {
    return Response.json(geocode(url.searchParams, points));
  }
  if (url.href === "https://www.googleapis.com/oauth2/v3/certs")
    return upstream(input, { ...init, redirect: "error" });
  throw Error("unexpected_api_egress");
};

// Observe the original filter at the exception boundary before Nest binds it.
const { SnakeCaseExceptionFilter } = createRequire(import.meta.url)(
  "../../../../../apps/api/dist/common/snake-case.exception-filter.js",
);
observeHandoffFailures(SnakeCaseExceptionFilter.prototype, (failure) =>
  process.send({ handoff_failure: failure }),
);
