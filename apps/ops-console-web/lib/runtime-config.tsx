type RuntimeConfig = {
  apiBaseUrl: string;
  platformAdminBaseUrl?: string;
  opsAssistantEnabled?: boolean;
};

const DEFAULT_SERVER_API_BASE_URL = "http://localhost:3001";
const DEFAULT_BROWSER_API_BASE_URL = "/control-plane-proxy";
const RUNTIME_CONFIG_WINDOW_KEY = "__DRTS_RUNTIME_CONFIG__";

declare global {
  interface Window {
    __DRTS_RUNTIME_CONFIG__?: RuntimeConfig;
  }
}

function resolveServerApiBaseUrl(): string {
  return (
    process.env.DRTS_API_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    DEFAULT_SERVER_API_BASE_URL
  );
}

function resolveBrowserApiBaseUrl(): string {
  return process.env.NEXT_PUBLIC_API_URL || DEFAULT_BROWSER_API_BASE_URL;
}

export function getRuntimeApiBaseUrl(): string {
  if (typeof window === "undefined") {
    return resolveServerApiBaseUrl();
  }

  return (
    window.__DRTS_RUNTIME_CONFIG__?.apiBaseUrl || resolveBrowserApiBaseUrl()
  );
}

export function isRuntimeOpsAssistantEnabled(envValue?: string): boolean {
  if (envValue !== undefined) {
    return envValue.trim().toLowerCase() === "true";
  }

  if (typeof window !== "undefined") {
    const runtimeFlag = window.__DRTS_RUNTIME_CONFIG__?.opsAssistantEnabled;
    if (typeof runtimeFlag === "boolean") {
      return runtimeFlag;
    }
  }

  return (
    (typeof process !== "undefined"
      ? process.env.NEXT_PUBLIC_OPS_ASSISTANT_ENABLED
      : undefined
    )
      ?.trim()
      .toLowerCase() === "true"
  );
}

export function RuntimeConfigScript() {
  // The Cloud Run origin is supplied after image build. Read it on the server
  // per request, like the existing API base, rather than baking a client value.
  const environment = process.env;
  const platformAdminBaseUrl = (
    environment.NEXT_PUBLIC_PLATFORM_ADMIN_URL ||
    environment.NEXT_PUBLIC_PLATFORM_ADMIN_ORIGIN ||
    environment.DRTS_PLATFORM_ADMIN_URL ||
    ""
  )
    .trim()
    .replace(/\/$/, "");
  const opsAssistantEnabled =
    environment.NEXT_PUBLIC_OPS_ASSISTANT_ENABLED?.trim().toLowerCase() ===
    "true";
  const config: RuntimeConfig = {
    apiBaseUrl: resolveBrowserApiBaseUrl(),
    platformAdminBaseUrl,
    opsAssistantEnabled,
  };
  const serializedConfig = JSON.stringify(config).replace(/</g, "\\u003c");

  return (
    <script
      dangerouslySetInnerHTML={{
        __html: `window.${RUNTIME_CONFIG_WINDOW_KEY} = ${serializedConfig};`,
      }}
    />
  );
}
