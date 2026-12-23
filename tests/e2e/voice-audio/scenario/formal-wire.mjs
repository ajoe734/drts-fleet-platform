import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

// Every apps/api response leaves through SnakeCaseInterceptor. Stand-in replies
// go through the same function, loaded from the API source, so they cannot
// drift from the wire. The rest of that file needs Nest and decorators.
const source = readFileSync(
  new URL(
    "../../../../apps/api/src/common/snake-case.interceptor.ts",
    import.meta.url,
  ),
  "utf8",
);
const from = source.indexOf("export function camelToSnakeCase");
const to = source.indexOf("@Injectable()");
if (from < 0 || to < from) throw new Error("The API serializer has moved");
const { deepToSnakeCase } = await import(
  `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source.slice(from, to)))}`
);

/** The wire reply for what a Voice API controller returned as `data`. */
export const formalReply = (data, status = 201) =>
  Response.json(
    deepToSnakeCase({
      data,
      meta: { requestId: "stand-in", timestamp: new Date().toISOString() },
    }),
    { status },
  );
