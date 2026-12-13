import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDriverOnboardingTransport } from "../../../apps/api/src/modules/driver-onboarding/driver-onboarding-transport";
import {
  classifyMitakeStatusCode,
  createSmsPortFromEnv,
  DEFAULT_MITAKE_API_URL,
  MitakeSmsAdapter,
  mitakeSmsConfigFromEnv,
  normalizeMitakeTaiwanMobile,
  parseMitakeSendResponse,
  TwilioSmsAdapter,
  type TwilioHttpTransport,
} from "../../../apps/api/src/modules/passenger-app/otp/sms.port";

const root = path.resolve(__dirname, "../../..");
const deployWorkflow = readFileSync(
  path.join(root, ".github/workflows/deploy-dev.yml"),
  "utf8",
);

const VALID_USERNAME = "smarttransport_api";
const VALID_PASSWORD = "MitakeSecretPassword#2026";
const VALID_PEPPER = "p".repeat(64);
const VALID_TWILIO_ENV = {
  TWILIO_ACCOUNT_SID: `AC${"a1b2c3d4".repeat(4)}`,
  TWILIO_API_KEY_SID: `SK${"e5f60718".repeat(4)}`,
  TWILIO_API_KEY_SECRET: "TwilioUnitSecretValue1234567890abcd",
  TWILIO_FROM_NUMBER: "+15551234567",
  PASSENGER_OTP_PEPPER: VALID_PEPPER,
};
const FIXED_NOW = Date.parse("2026-12-07T08:00:00.000Z");
const FIXED_EXPIRES_AT = new Date(FIXED_NOW + 300_000).toISOString();

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function extractWorkflowStep(source: string, stepName: string): string {
  const start = source.indexOf(`      - name: ${stepName}\n`);
  if (start < 0) throw new Error(`Missing workflow step: ${stepName}`);
  const end = source.indexOf("\n      - ", start + 1);
  const block = source.slice(start, end < 0 ? undefined : end);
  const runIdx = block.indexOf("        run: |\n");
  if (runIdx < 0) throw new Error(`Missing run block: ${stepName}`);
  return block
    .slice(runIdx + "        run: |\n".length)
    .split("\n")
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n")
    .split(/\n(?= {2}[a-z][a-z-]+:)/)[0]!;
}

function resolveDeploySmsMounts(availableSecretNames: readonly string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "pax-mitake-deploy-"));
  tempDirs.push(dir);
  const logFile = path.join(dir, "gcloud.log");
  const outFile = path.join(dir, "github.out");
  writeFileSync(logFile, "");
  writeFileSync(outFile, "");
  const gcloudPath = path.join(dir, "gcloud");
  writeFileSync(
    gcloudPath,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$COMMAND_LOG"
[[ "$1 $2" == 'secrets describe' ]] || exit 90
[[ "$4 $5" == '--project drts-dev-devcc-20260825' ]] || exit 91
[[ ",$AVAILABLE_SECRETS," == *",$3,"* ]]
`,
  );
  chmodSync(gcloudPath, 0o755);

  const script = extractWorkflowStep(
    deployWorkflow,
    "Resolve passenger app optional secret mounts",
  );
  const res = spawnSync("bash", ["-c", script], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      GITHUB_OUTPUT: outFile,
      SECRET_PREFIX: "drts-dev",
      PROJECT_ID: "drts-dev-devcc-20260825",
      COMMAND_LOG: logFile,
      AVAILABLE_SECRETS: availableSecretNames.join(","),
    },
  });
  const outputs = Object.fromEntries(
    readFileSync(outFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const idx = line.indexOf("=");
        return [line.slice(0, idx), line.slice(idx + 1)];
      }),
  );
  const commands = readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  return { ...res, outputs, commands };
}

describe("Mitake SmsPort adapter and Taiwan domestic SMS routing", () => {
  it("normalizes +886 and 09 Taiwan mobile formats and rejects non-Taiwan or malformed numbers", () => {
    expect(normalizeMitakeTaiwanMobile("+886988220716")).toBe("0988220716");
    expect(normalizeMitakeTaiwanMobile(" 0988220716 ")).toBe("0988220716");
    expect(normalizeMitakeTaiwanMobile("+15551234567")).toBeNull();
    expect(normalizeMitakeTaiwanMobile("0912345")).toBeNull();
    expect(normalizeMitakeTaiwanMobile("0223456789")).toBeNull();
  });

  it("enforces all-or-nothing config, OTP pepper length, HTTPS API URL, and timeout bounds", () => {
    expect(
      mitakeSmsConfigFromEnv({
        MITAKE_USERNAME: VALID_USERNAME,
        MITAKE_PASSWORD: VALID_PASSWORD,
        PASSENGER_OTP_PEPPER: VALID_PEPPER,
      }),
    ).toEqual({
      username: VALID_USERNAME,
      password: VALID_PASSWORD,
      apiUrl: DEFAULT_MITAKE_API_URL,
      timeoutMs: 10_000,
    });

    // Missing password -> null
    expect(
      mitakeSmsConfigFromEnv({
        MITAKE_USERNAME: VALID_USERNAME,
        PASSENGER_OTP_PEPPER: VALID_PEPPER,
      }),
    ).toBeNull();

    // Short pepper -> null
    expect(
      mitakeSmsConfigFromEnv({
        MITAKE_USERNAME: VALID_USERNAME,
        MITAKE_PASSWORD: VALID_PASSWORD,
        PASSENGER_OTP_PEPPER: "short",
      }),
    ).toBeNull();

    // Non-HTTPS or credential-bearing MITAKE_API_URL -> null
    expect(
      mitakeSmsConfigFromEnv({
        MITAKE_USERNAME: VALID_USERNAME,
        MITAKE_PASSWORD: VALID_PASSWORD,
        MITAKE_API_URL: "http://smsapi.mitake.com.tw/api/mtk/SmSend",
      }),
    ).toBeNull();
    expect(
      mitakeSmsConfigFromEnv({
        MITAKE_USERNAME: VALID_USERNAME,
        MITAKE_PASSWORD: VALID_PASSWORD,
        MITAKE_API_URL: "https://user:pass@smsapi.mitake.com.tw/api/mtk/SmSend",
      }),
    ).toBeNull();

    // Out-of-bounds timeout -> null
    expect(
      mitakeSmsConfigFromEnv({
        MITAKE_USERNAME: VALID_USERNAME,
        MITAKE_PASSWORD: VALID_PASSWORD,
        MITAKE_HTTP_TIMEOUT_MS: "100",
      }),
    ).toBeNull();
    expect(
      mitakeSmsConfigFromEnv({
        MITAKE_USERNAME: VALID_USERNAME,
        MITAKE_PASSWORD: VALID_PASSWORD,
        MITAKE_HTTP_TIMEOUT_MS: "35000",
      }),
    ).toBeNull();
  });

  it("parses Mitake SmSend text responses and classifies statuscodes accurately", () => {
    expect(
      parseMitakeSendResponse(
        "[1]\r\nmsgid=0892448417\r\nstatuscode=1\r\nAccountPoint=297\r\n",
      ),
    ).toEqual({
      msgid: "0892448417",
      statuscode: "1",
      accountPoint: 297,
    });

    expect(classifyMitakeStatusCode("0", 200)).toEqual({
      ok: true,
      deliveryStatus: "queued",
    });
    expect(classifyMitakeStatusCode("1", 200)).toEqual({
      ok: true,
      deliveryStatus: "sent",
    });
    expect(classifyMitakeStatusCode("2", 200)).toEqual({
      ok: true,
      deliveryStatus: "sent",
    });
    expect(classifyMitakeStatusCode("4", 200)).toEqual({
      ok: true,
      deliveryStatus: "delivered",
    });
    expect(classifyMitakeStatusCode("v", 200)).toEqual({
      ok: false,
      failureCategory: "invalid_number",
    });
    for (const code of ["c", "d", "e", "f", "k", "m", "n", "p", "s"]) {
      expect(classifyMitakeStatusCode(code, 200)).toEqual({
        ok: false,
        failureCategory: "credential_error",
      });
    }
    for (const code of ["a", "b", "r", "t", "u", "*", null]) {
      expect(classifyMitakeStatusCode(code, 200)).toEqual({
        ok: false,
        failureCategory: "temporary_failure",
      });
    }
    expect(classifyMitakeStatusCode("1", 403)).toEqual({
      ok: false,
      failureCategory: "credential_error",
    });
    expect(classifyMitakeStatusCode("1", 502)).toEqual({
      ok: false,
      failureCategory: "temporary_failure",
    });
  });

  it("places CharsetURL=UTF8 in the query string, normalizes dstaddr, encodes driver newlines, and masks secrets", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const transport: TwilioHttpTransport = async (url, init) => {
      calls.push({ url, body: init.body });
      return {
        status: 200,
        text: async () =>
          "[1]\nmsgid=0892448417\nstatuscode=1\nAccountPoint=297\n",
      };
    };

    const adapter = createSmsPortFromEnv(
      {
        MITAKE_USERNAME: VALID_USERNAME,
        MITAKE_PASSWORD: VALID_PASSWORD,
        PASSENGER_OTP_PEPPER: VALID_PEPPER,
      },
      transport,
      () => FIXED_NOW,
    );
    expect(adapter).toBeInstanceOf(MitakeSmsAdapter);
    expect(adapter.availability()).toBe("available");

    const otpResult = await adapter.sendOtp(
      "+886988220716",
      "654321",
      FIXED_EXPIRES_AT,
    );
    expect(otpResult).toEqual({
      status: "sent",
      provider: "mitake",
      messageSid: "0892448417",
      deliveryStatus: "sent",
      providerStatusCode: "1",
      httpStatus: 200,
      maskedTarget: "+886 988-***-716",
    });
    expect(JSON.stringify(otpResult)).not.toContain(VALID_PASSWORD);
    expect(JSON.stringify(otpResult)).not.toContain("654321");

    const otpUrl = new URL(calls[0]!.url);
    expect(otpUrl.origin + otpUrl.pathname).toBe(DEFAULT_MITAKE_API_URL);
    expect(otpUrl.searchParams.get("CharsetURL")).toBe("UTF8");
    expect(calls[0]!.body).not.toContain("CharsetURL");
    const otpParams = new URLSearchParams(calls[0]!.body);
    expect(otpParams.get("username")).toBe(VALID_USERNAME);
    expect(otpParams.get("password")).toBe(VALID_PASSWORD);
    expect(otpParams.get("dstaddr")).toBe("0988220716");
    expect(otpParams.get("smbody")).toBe(
      "[智行叫車] 您的驗證碼是 654321，5 分鐘內有效。請勿提供給他人。",
    );

    const onboardingResult = await (
      adapter as MitakeSmsAdapter
    ).sendDriverOnboarding("0988220716", "第一行\r\n第二行\n第三行");
    expect(onboardingResult.status).toBe("sent");
    const onboardingParams = new URLSearchParams(calls[1]!.body);
    expect(onboardingParams.get("dstaddr")).toBe("0988220716");
    expect(onboardingParams.get("smbody")).toBe("第一行\x06第二行\x06第三行");
  });

  it("handles missing msgid, provider failures, HTTP 502, and transport aborts safely", async () => {
    const adapterMissingMsgid = new MitakeSmsAdapter(
      {
        username: VALID_USERNAME,
        password: VALID_PASSWORD,
        apiUrl: DEFAULT_MITAKE_API_URL,
        timeoutMs: 5_000,
      },
      async () => ({
        status: 200,
        text: async () => "statuscode=1\n",
      }),
      () => FIXED_NOW,
    );
    await expect(
      adapterMissingMsgid.sendOtp("+886988220716", "123456", FIXED_EXPIRES_AT),
    ).resolves.toMatchObject({
      status: "failed",
      provider: "mitake",
      failureCategory: "temporary_failure",
    });

    const statuses = [
      ["statuscode=v\n", "invalid_number", "v"],
      ["statuscode=e\n", "credential_error", "e"],
      ["statuscode=k\n", "credential_error", "k"],
      ["statuscode=s\n", "credential_error", "s"],
      ["statuscode=a\n", "temporary_failure", "a"],
      ["statuscode=*\n", "temporary_failure", "*"],
    ] as const;

    for (const [bodyText, failureCategory, providerStatusCode] of statuses) {
      const adapter = new MitakeSmsAdapter(
        {
          username: VALID_USERNAME,
          password: VALID_PASSWORD,
          apiUrl: DEFAULT_MITAKE_API_URL,
          timeoutMs: 5_000,
        },
        async () => ({
          status: 200,
          text: async () => bodyText,
        }),
        () => FIXED_NOW,
      );
      await expect(
        adapter.sendOtp("+886988220716", "123456", FIXED_EXPIRES_AT),
      ).resolves.toEqual({
        status: "failed",
        provider: "mitake",
        failureCategory,
        providerStatusCode,
        httpStatus: 200,
        maskedTarget: "+886 988-***-716",
      });
    }

    const abortAdapter = new MitakeSmsAdapter(
      {
        username: VALID_USERNAME,
        password: VALID_PASSWORD,
        apiUrl: DEFAULT_MITAKE_API_URL,
        timeoutMs: 5_000,
      },
      async () => {
        throw new Error(`secret leak ${VALID_PASSWORD}`);
      },
      () => FIXED_NOW,
    );
    const abortRes = await abortAdapter.sendOtp(
      "+886988220716",
      "123456",
      FIXED_EXPIRES_AT,
    );
    expect(abortRes).toEqual({
      status: "failed",
      provider: "mitake",
      failureCategory: "temporary_failure",
      maskedTarget: "+886 988-***-716",
    });
    expect(JSON.stringify(abortRes)).not.toContain(VALID_PASSWORD);
  });

  it("selects Mitake over Twilio when MITAKE_* is present and fails closed on partial Mitake env", () => {
    const selectedMitake = createSmsPortFromEnv({
      ...VALID_TWILIO_ENV,
      MITAKE_USERNAME: VALID_USERNAME,
      MITAKE_PASSWORD: VALID_PASSWORD,
    });
    expect(selectedMitake).toBeInstanceOf(MitakeSmsAdapter);
    expect(selectedMitake.availability()).toBe("available");

    // Partial Mitake env must fail closed instead of silently falling back to Twilio
    const partialMitake = createSmsPortFromEnv({
      ...VALID_TWILIO_ENV,
      MITAKE_USERNAME: VALID_USERNAME,
    });
    expect(partialMitake).toBeInstanceOf(MitakeSmsAdapter);
    expect(partialMitake.availability()).toBe("not_configured");

    const fallbackTwilio = createSmsPortFromEnv(VALID_TWILIO_ENV);
    expect(fallbackTwilio).toBeInstanceOf(TwilioSmsAdapter);
    expect(fallbackTwilio.availability()).toBe("available");
  });

  it("routes driver onboarding SMS through Mitake and skips synthetic review numbers", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(
        async () =>
          new Response("[1]\nmsgid=99112233\nstatuscode=1\n", { status: 200 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const transport = createDriverOnboardingTransport({
      DRTS_ENV: "development",
      MITAKE_USERNAME: VALID_USERNAME,
      MITAKE_PASSWORD: VALID_PASSWORD,
    });
    const payload = {
      activationToken: "a".repeat(43),
      registrationCode: "482910",
      expiresAt: FIXED_EXPIRES_AT,
    };

    await expect(
      transport.send("sms", "synthetic-fixture", {
        ...payload,
        recipient: "+886900000001",
      }),
    ).resolves.toEqual({
      status: "skipped",
      reasonCode: "synthetic_recipient",
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(
      transport.send("sms", "real-driver", {
        ...payload,
        recipient: "+886988220716",
      }),
    ).resolves.toEqual({ status: "accepted" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl)).toContain("CharsetURL=UTF8");
    const params = new URLSearchParams(String(calledInit?.body ?? ""));
    expect(params.get("dstaddr")).toBe("0988220716");
    expect(params.get("smbody")).toContain("\x06");
  });
});

describe("deploy-dev.yml Mitake SMS secret group contract", () => {
  it("mounts Mitake secrets (and optional MITAKE_API_URL) without Twilio when Mitake credentials exist", () => {
    const res = resolveDeploySmsMounts([
      "drts-dev-mitake-username",
      "drts-dev-mitake-password",
      "drts-dev-passenger-otp-pepper",
      "drts-dev-twilio-account-sid",
      "drts-dev-twilio-api-key-sid",
      "drts-dev-twilio-api-key-secret",
      "drts-dev-twilio-from-number",
    ]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.outputs.sms_mounts_complete).toBe("true");
    expect(res.outputs.api).toContain(
      "MITAKE_USERNAME=drts-dev-mitake-username:latest",
    );
    expect(res.outputs.api).toContain(
      "MITAKE_PASSWORD=drts-dev-mitake-password:latest",
    );
    expect(res.outputs.api?.match(/PASSENGER_OTP_PEPPER=/g)).toHaveLength(1);
    expect(res.outputs.api).not.toContain("TWILIO_");
    expect(res.outputs.api).not.toContain("MITAKE_API_URL=");

    const withUrl = resolveDeploySmsMounts([
      "drts-dev-mitake-username",
      "drts-dev-mitake-password",
      "drts-dev-mitake-api-url",
      "drts-dev-passenger-otp-pepper",
    ]);
    expect(withUrl.status, withUrl.stderr).toBe(0);
    expect(withUrl.outputs.sms_mounts_complete).toBe("true");
    expect(withUrl.outputs.api).toContain(
      "MITAKE_API_URL=drts-dev-mitake-api-url:latest",
    );
  });

  it("leaves SMS unmounted when Mitake secrets are partial even if Twilio secrets exist", () => {
    const res = resolveDeploySmsMounts([
      "drts-dev-mitake-username",
      "drts-dev-mitake-api-url",
      "drts-dev-passenger-otp-pepper",
      "drts-dev-twilio-account-sid",
      "drts-dev-twilio-api-key-sid",
      "drts-dev-twilio-api-key-secret",
      "drts-dev-twilio-from-number",
    ]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.outputs.sms_mounts_complete).toBe("false");
    expect(res.outputs.otp_mounts_complete).toBe("true");
    expect(res.outputs.api).toBe(
      "PASSENGER_OTP_PEPPER=drts-dev-passenger-otp-pepper:latest",
    );
    expect(res.outputs.api).not.toContain("MITAKE_");
    expect(res.outputs.api).not.toContain("TWILIO_");
  });
});
