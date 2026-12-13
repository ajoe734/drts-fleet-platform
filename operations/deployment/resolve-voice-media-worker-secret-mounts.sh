#!/usr/bin/env bash
set -euo pipefail

# Resolves optional Secret Manager mounts for drts-dev-voice-media-worker.
# Uses metadata-only checks (`gcloud secrets describe`) and never reads or
# prints secret values. Fails closed on non-NOT_FOUND GCP errors.

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <secret_prefix> <project_id>" >&2
  exit 1
fi

SECRET_PREFIX="$1"
PROJECT_ID="$2"

internal_key_secret="${SECRET_PREFIX}-voice-media-internal-key"
openai_key_secret="${SECRET_PREFIX}-voice-openai-api-key"
gemini_key_secret="${SECRET_PREFIX}-voice-gemini-api-key"

describe_optional_secret() {
  local secret="$1"
  set +e
  local err_out
  err_out=$(gcloud secrets describe "$secret" --project "$PROJECT_ID" 2>&1 >/dev/null)
  local exit_code=$?
  set -e
  if [[ $exit_code -eq 0 ]]; then
    return 0
  elif echo "$err_out" | grep -q "NOT_FOUND"; then
    return 1
  else
    echo "::error::Failed to describe secret ${secret}. Reason: ${err_out}" >&2
    exit 1
  fi
}

mounts=()
native_route_enabled="false"

if describe_optional_secret "$internal_key_secret"; then
  mounts+=("VOICE_MEDIA_INTERNAL_KEY=${internal_key_secret}:latest")
else
  echo "::notice::Optional secret ${internal_key_secret} is absent; internal worker endpoints remain locked until configured." >&2
fi

if describe_optional_secret "$openai_key_secret"; then
  mounts+=("OPENAI_API_KEY=${openai_key_secret}:latest")
  mounts+=("VOICE_NATIVE_REALTIME_API_KEY=${openai_key_secret}:latest")
  native_route_enabled="true"
else
  echo "::notice::Optional secret ${openai_key_secret} is absent; native OpenAI Realtime voice route stays disabled until populated in GCP Secret Manager." >&2
fi

if describe_optional_secret "$gemini_key_secret"; then
  mounts+=("GEMINI_API_KEY=${gemini_key_secret}:latest")
else
  echo "::notice::Optional secret ${gemini_key_secret} is absent; create ${gemini_key_secret} in GCP Secret Manager to supply GEMINI_API_KEY." >&2
fi

secret_mounts=""
if [[ ${#mounts[@]} -gt 0 ]]; then
  secret_mounts="$(IFS=,; echo "${mounts[*]}")"
fi

echo "secret_mounts=${secret_mounts}"
echo "native_route_enabled=${native_route_enabled}"
