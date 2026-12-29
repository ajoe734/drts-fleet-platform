#!/usr/bin/env bash
set -euo pipefail

# Resolves optional Secret Manager mounts for drts-dev-voice-media-worker.
# Uses metadata-only checks (`gcloud secrets describe` and
# `gcloud secrets versions describe`) and never reads or prints secret values.
# Fails closed on invalid versions, missing/disabled versions, or non-NOT_FOUND
# GCP errors.
#
# Switching OpenAI API key versions (both accounts kept ENABLED):
#   1. Keep both OpenAI key versions ENABLED in `<secret_prefix>-voice-openai-api-key`.
#   2. Set repository variable `DEV_VOICE_OPENAI_KEY_VERSION` to a positive integer
#      (e.g. `1` or `2`) or `latest` (unset defaults to `latest`).
#   3. Re-run `deploy-dev.yml` for the Cloud Run service to pick up the change.
#      Both `OPENAI_API_KEY` and `VOICE_NATIVE_REALTIME_API_KEY` mount that same
#      version; there is no automatic runtime account switching.
#   `voice-d2-live-provider-probe.yml` reads the same variable.

if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo "Usage: $0 <secret_prefix> <project_id> [openai_key_version]" >&2
  exit 1
fi

SECRET_PREFIX="$1"
PROJECT_ID="$2"
if [[ $# -ge 3 ]]; then
  RAW_OPENAI_KEY_VERSION="$3"
else
  RAW_OPENAI_KEY_VERSION="${DEV_VOICE_OPENAI_KEY_VERSION:-}"
fi

if [[ -z "$RAW_OPENAI_KEY_VERSION" ]]; then
  OPENAI_KEY_VERSION="latest"
  openai_key_version_explicit="false"
elif [[ "$RAW_OPENAI_KEY_VERSION" =~ ^(latest|[1-9][0-9]*)$ ]]; then
  OPENAI_KEY_VERSION="$RAW_OPENAI_KEY_VERSION"
  if [[ "$OPENAI_KEY_VERSION" != "latest" ]]; then
    openai_key_version_explicit="true"
  else
    openai_key_version_explicit="false"
  fi
else
  echo "::error::Invalid DEV_VOICE_OPENAI_KEY_VERSION: expected 'latest' or a positive integer." >&2
  exit 1
fi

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

verify_secret_version_enabled() {
  local secret="$1"
  local version="$2"
  local err_file
  err_file="$(mktemp)"
  local state=""
  set +e
  state="$(gcloud secrets versions describe "$version" \
    --secret "$secret" \
    --project "$PROJECT_ID" \
    --format="value(state)" 2>"$err_file")"
  local exit_code=$?
  set -e
  local err_out
  err_out="$(cat "$err_file")"
  rm -f "$err_file"
  state="$(printf '%s' "$state" | tr -d '[:space:]')"

  if [[ $exit_code -ne 0 ]]; then
    if echo "$err_out" | grep -q "NOT_FOUND"; then
      echo "::error::Secret ${secret} version ${version} was not found." >&2
    else
      echo "::error::Failed to describe secret ${secret} version ${version}. Reason: ${err_out}" >&2
    fi
    exit 1
  fi

  if [[ "$state" != "ENABLED" ]]; then
    echo "::error::Secret ${secret} version ${version} is not ENABLED (state=${state:-UNKNOWN}); refusing to mount or fall back to another version." >&2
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
  verify_secret_version_enabled "$openai_key_secret" "$OPENAI_KEY_VERSION"
  mounts+=("OPENAI_API_KEY=${openai_key_secret}:${OPENAI_KEY_VERSION}")
  mounts+=("VOICE_NATIVE_REALTIME_API_KEY=${openai_key_secret}:${OPENAI_KEY_VERSION}")
  native_route_enabled="true"
  echo "::notice::Resolved ${openai_key_secret} mount version=${OPENAI_KEY_VERSION}." >&2
elif [[ "$openai_key_version_explicit" == "true" ]]; then
  echo "::error::Requested secret ${openai_key_secret} version ${OPENAI_KEY_VERSION} does not exist because the secret was not found." >&2
  exit 1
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
