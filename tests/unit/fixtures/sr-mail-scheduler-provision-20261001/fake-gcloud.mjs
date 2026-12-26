#!/usr/bin/env node
// Offline stand-in for `gcloud` used only by
// tests/unit/sr-mail-scheduler-provision-20261001.test.ts to exercise
// infra/gcp/dev/scheduler/confirm-job-attempt.sh's completion-decision logic
// without any live GCP calls. It emulates just enough of `gcloud scheduler
// jobs run` and `gcloud logging read` to drive that script's branches:
// reading a small fixture of synthetic log records (set via
// FAKE_GCLOUD_FIXTURE) and applying the same job_id/location/requestMethod/
// route/timestamp filters the real Cloud Logging query in
// confirm-job-attempt.sh expresses, so a stale, wrong-job, wrong-region, or
// wrong-method fixture record is excluded exactly as the live filter would
// exclude it. Scheduler records expose a scalar `status` field (a
// google.rpc.Code name string, e.g. "OK"/"NOT_FOUND") mirroring the real
// AttemptFinished log's `jsonPayload.status` shape -- not a nested
// `status.code` object, which belongs to the unrelated `Job` REST resource.
//
// R5 fix (SR-MAIL-SCHEDULER-PROVISION-20261001 F2, success-path gap): this
// used to hard-code its output shape per record `type` regardless of the
// `--format=value(...)` string the script under test actually passed, so it
// could not have caught a mismatch between that selector and the real
// `confirm-job-attempt.sh` projection -- it was validating the script's
// *filter* logic, not its *field selection*. It now parses the requested
// `value(...)` field list out of the real `--format` argument and projects
// each field from the matched record generically (`projectField` below), so
// changing the selector in confirm-job-attempt.sh without updating this
// fixture's field map is the only way to get a wrong column out of this
// stand-in -- the same failure mode a live `gcloud logging read` would
// produce.
//
// DEV-FIX-B65A58A40C8EB615: also answers the script's lookup of the API's own
// log lines (`type: "app"` records, matched on `textPayload`). Two fixture
// switches drive the cases a live log can produce: `failAppLogQuery` makes
// that lookup exit non-zero with an account name on stderr, as gcloud does
// for a missing permission, and a record's `visibleFromAppQuery: N` hides it
// until the Nth lookup, as a late log entry would be. The `secrets versions`
// calls serve the runbook's step 2 block from `fixture.secret`: a synthetic
// registry, the version names successive `describe` calls return, and the file
// a new version is written to.

import { appendFileSync, copyFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);

const fixturePath = process.env.FAKE_GCLOUD_FIXTURE;
const fixture = fixturePath
  ? JSON.parse(readFileSync(fixturePath, "utf8"))
  : { records: [] };

const callLogPath = process.env.FAKE_GCLOUD_CALL_LOG;
if (callLogPath) {
  appendFileSync(callLogPath, `${JSON.stringify(args)}\n`);
}

if (args[0] === "scheduler" && args[1] === "jobs" && args[2] === "run") {
  process.exit(0);
}

if (args[0] === "secrets" && args[1] === "versions" && fixture.secret) {
  const { registry, versions, addedPath } = fixture.secret;
  if (args[2] === "describe") {
    const describeNumber = readFileSync(callLogPath, "utf8")
      .split("\n")
      .filter((line) => line.includes('"describe"')).length;
    process.stdout.write(
      `${versions[Math.min(describeNumber, versions.length) - 1]}\n`,
    );
    process.exit(0);
  }
  if (args[2] === "access") {
    process.stdout.write(JSON.stringify(registry));
    process.exit(0);
  }
  if (args[2] === "add") {
    const dataFile = args
      .find((arg) => arg.startsWith("--data-file="))
      .slice("--data-file=".length);
    copyFileSync(dataFile, addedPath);
    process.exit(0);
  }
}

if (args[0] === "logging" && args[1] === "read") {
  const filter = args[2] || "";
  const isSchedulerQuery = filter.includes("cloud_scheduler_job");
  const textPayloadPattern =
    filter.match(/textPayload=~"((?:[^"\\]|\\.)*)"/)?.[1] ?? null;
  const isAppLogQuery = textPayloadPattern !== null;
  const isRunQuery = filter.includes("cloud_run_revision") && !isAppLogQuery;
  const serviceName =
    filter.match(/resource\.labels\.service_name="([^"]+)"/)?.[1] ?? null;
  const minTimestamp = filter.match(/timestamp>="([^"]+)"/)?.[1] ?? null;
  const maxTimestamp = filter.match(/timestamp<="([^"]+)"/)?.[1] ?? null;
  const jobId = filter.match(/resource\.labels\.job_id="([^"]+)"/)?.[1] ?? null;
  const location =
    filter.match(/resource\.labels\.location="([^"]+)"/)?.[1] ?? null;
  const requestMethod =
    filter.match(/httpRequest\.requestMethod="([^"]+)"/)?.[1] ?? null;
  const routeSubstring =
    filter.match(/httpRequest\.requestUrl=~"([^"]+)"/)?.[1] ?? null;

  if (isAppLogQuery && fixture.failAppLogQuery) {
    process.stderr.write(
      "ERROR: (gcloud.logging.read) PERMISSION_DENIED: operator@example.com lacks logging.logEntries.list\n",
    );
    process.exit(1);
  }
  // This call is already in the call log, so the count includes it.
  const appQueryNumber =
    isAppLogQuery && callLogPath
      ? readFileSync(callLogPath, "utf8")
          .split("\n")
          .filter((line) => line.includes("textPayload=~")).length
      : 1;

  const records = Array.isArray(fixture.records) ? fixture.records : [];
  const candidates = records.filter((record) => {
    if (isSchedulerQuery && record.type !== "scheduler") return false;
    if (isRunQuery && record.type !== "run") return false;
    if (isAppLogQuery) {
      if (record.type !== "app") return false;
      if ((record.service ?? "drts-dev-api") !== serviceName) return false;
      if ((record.visibleFromAppQuery ?? 1) > appQueryNumber) return false;
      if (!new RegExp(textPayloadPattern).test(record.textPayload)) {
        return false;
      }
    }
    if (jobId && record.jobId !== jobId) return false;
    if (location && (record.location ?? "us-central1") !== location) {
      return false;
    }
    if (
      requestMethod &&
      (record.httpMethod ?? "POST") !== requestMethod
    ) {
      return false;
    }
    if (
      routeSubstring &&
      record.requestUrl &&
      !record.requestUrl.includes(routeSubstring)
    ) {
      return false;
    }
    if (minTimestamp && record.timestamp < minTimestamp) return false;
    if (maxTimestamp && record.timestamp > maxTimestamp) return false;
    return true;
  });

  if (candidates.length === 0) {
    process.exit(0);
  }
  // Newest first, up to --limit, like the real command.
  const limit = Number(
    args.find((arg) => arg.startsWith("--limit="))?.slice("--limit=".length) ??
      candidates.length,
  );
  const selected = candidates
    .sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1))
    .slice(0, limit);

  // Field map mirrors exactly what each gcloud `value(...)` selector token
  // means against a real AttemptFinished / Cloud Run HTTP request-log
  // record -- `jsonPayload.status` is the Scheduler outcome scalar,
  // `httpRequest.status` is the HTTP response code on either record type.
  const fieldValue = (record, field) => {
    switch (field) {
      case "timestamp":
        return record.timestamp ?? "";
      case "jsonPayload.status":
        return record.status ?? "";
      case "httpRequest.status":
        return record.httpStatus ?? "";
      case "textPayload":
        return record.textPayload ?? "";
      default:
        return "";
    }
  };

  const formatArg = args.find((arg) => arg.startsWith("--format="));
  const formatValue = formatArg ? formatArg.slice("--format=".length) : "";
  const fieldListMatch = formatValue.match(/^value\((.*)\)$/);
  const fields = fieldListMatch
    ? fieldListMatch[1].split(",").map((field) => field.trim())
    : ["timestamp"];

  for (const record of selected) {
    process.stdout.write(
      `${fields.map((field) => fieldValue(record, field)).join("\t")}\n`,
    );
  }
  process.exit(0);
}

process.exit(1);
