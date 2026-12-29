import "./api-boundary.mjs";
import { createRequire } from "node:module";
import { observeHandoffFailures } from "./handoff-observation.mjs";

// Observe the original filter at the exception boundary before Nest binds it.
const { SnakeCaseExceptionFilter } = createRequire(import.meta.url)(
  "../../../../../apps/api/dist/common/snake-case.exception-filter.js",
);
observeHandoffFailures(SnakeCaseExceptionFilter.prototype, (failure) =>
  process.send({ handoff_failure: failure }),
);
