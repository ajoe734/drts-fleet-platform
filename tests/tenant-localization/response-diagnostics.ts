import type { Page, Response } from "@playwright/test";

const mediaTypes = new Set([
  "application/json",
  "application/problem+json",
  "application/octet-stream",
  "text/html",
  "text/plain",
  "text/x-component",
]);

function mediaType(header: string | undefined) {
  const type = header?.split(";", 1)[0]?.trim().toLowerCase();
  if (!type) return "unknown";
  if (mediaTypes.has(type)) return type;
  return type.endsWith("+json") ? "application/*+json" : "other";
}

function byteCount(value: number | undefined) {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? value
    : "unknown";
}

async function metadata(response: Response | null) {
  const status = response?.status();
  const headers = response?.headers();
  const length = headers?.["content-length"]?.trim();
  const fields = {
    status: status ?? "unknown",
    mediaType: mediaType(headers?.["content-type"]),
    contentLength: byteCount(
      length && /^\d+$/.test(length) ? Number(length) : undefined,
    ),
    responseBodySize: byteCount(undefined),
  };
  if (!response) return fields;

  // Encoded bytes reported by Playwright, independent of the declared length.
  // Pending/failed requests must never hold up the original failure.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sizes = await Promise.race([
      response.request().sizes(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, 250);
      }),
    ]);
    fields.responseBodySize = byteCount(sizes?.responseBodySize);
  } catch {
    // A closed page or failed transfer may have no sizes.
  } finally {
    clearTimeout(timer);
  }
  return fields;
}

function isJsonEnd(error: unknown) {
  return (
    error instanceof Error &&
    /unexpected end of JSON input/i.test(error.message)
  );
}

export async function navigateWithDiagnostics(
  page: Page,
  route: string,
  settle: (response: Response | null) => Promise<void>,
) {
  let document: Response | null = null;
  const requests: Response[] = [];
  let jsonUnexpectedEnd = false;
  let phase = "navigation";
  const onError = (error: Error) => {
    jsonUnexpectedEnd ||= isJsonEnd(error);
  };
  const onResponse = (response: Response) => {
    const kind = response.request().resourceType();
    if (kind === "document") document = response;
    if (kind === "fetch" || kind === "xhr") {
      requests.push(response);
      if (requests.length > 8) requests.shift();
    }
  };

  page.on("response", onResponse);
  page.on("pageerror", onError);
  try {
    const response = await page.goto(route, { waitUntil: "domcontentloaded" });
    document = response;
    phase = "settle";
    await settle(response);
  } catch (error) {
    try {
      // The list reporter and the uploaded JSON report both retain stderr.
      // A parse error is a page-level signal, not proof of which request failed.
      const [main, ...recent] = await Promise.all(
        [document, ...requests].map(metadata),
      );
      const report = {
        phase,
        jsonUnexpectedEnd: jsonUnexpectedEnd || isJsonEnd(error),
        document: main,
        requests: recent,
      };
      console.error(`[tenant-localization] ${JSON.stringify(report)}`);
    } catch {
      // Diagnostic failures must not change the assertion or navigation error.
    }
    throw error;
  } finally {
    page.off("response", onResponse);
    page.off("pageerror", onError);
  }
}
