import { closeSync, constants, fstatSync, openSync, writeSync } from "node:fs";
import type { Page } from "@playwright/test";

function onActionsWorker() {
  return (
    process.env.GITHUB_ACTIONS === "true" &&
    process.env.RUNNER_OS === "Linux" &&
    !!process.env.GITHUB_RUN_ID &&
    process.env.TEST_WORKER_INDEX !== undefined
  );
}

// The Ubuntu jobs run Playwright directly. Worker stdout/stderr (even fd 1)
// are captured in report.json BEFORE Actions processes workflow commands.
// Send only the mask directive to the runner's inherited stdout pipe. Never
// fall back to logging the value or writing to a redirected file.
function register(name: string, value: string) {
  if ((name !== "pax_refresh" && name !== "pax_session") || !value) return;
  const escaped = value
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
  // Another writer may have printed a partial line. Keep both line breaks
  // and the command in one PIPE_BUF-sized write so Actions sees a command.
  const command = Buffer.from(`\n::add-mask::${escaped}\n`);
  try {
    const fd = openSync(
      `/proc/${process.ppid}/fd/1`,
      constants.O_WRONLY | constants.O_NONBLOCK,
    );
    try {
      if (
        !fstatSync(fd).isFIFO() ||
        command.length > 4096 ||
        writeSync(fd, command) !== command.length
      )
        throw new Error();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error("Passenger cookie mask registration failed");
  }
}

export function maskSetCookies(headers: string[]) {
  if (!onActionsWorker()) return;
  for (const header of headers) {
    const pair = /^(pax_session|pax_refresh)=([^;]+)/.exec(header);
    if (pair) register(pair[1]!, pair[2]!);
  }
}

const watched = new WeakSet<Page>();

// Login and automatic BFF refreshes can both replace HttpOnly cookies.
export function watchPassengerCookies(page: Page, origin: string) {
  if (!onActionsWorker() || watched.has(page)) return;
  watched.add(page);
  page.on("response", async (response) => {
    if (!response.url().startsWith(`${origin}/api/passenger-app/`)) return;
    const headers = await response.headerValues("set-cookie").catch(() => []);
    maskSetCookies(headers);
  });
}

export async function maskPassengerCookies(page: Page, origin: string) {
  if (!onActionsWorker()) return;
  try {
    for (const cookie of await page.context().cookies(origin))
      register(cookie.name, cookie.value);
  } catch {
    throw new Error("Passenger cookie mask registration failed");
  }
}
