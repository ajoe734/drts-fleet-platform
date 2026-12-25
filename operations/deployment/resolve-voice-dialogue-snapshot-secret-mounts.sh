#!/usr/bin/env bash
set -euo pipefail

# Resolves optional paired Secret Manager mounts for API voice dialogue snapshot
# and contact-role revision encryption:
#   - VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION
#   - VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY
#
# References:
#   - apps/api/src/modules/voice-booking/voice-dialogue-snapshot-crypto.ts
#   - apps/api/src/modules/voice-booking/voice-contact.service.ts (requireEncryptionKey)
#   - tests/e2e/voice-audio/asterisk/README.md ("The caller's number")
#
# Secret names:
#   - <secret_prefix>-voice-dialogue-snapshot-key-version
#   - <secret_prefix>-voice-dialogue-snapshot-encryption-key
#
# Required secret formats (provisioned externally by an authorized operator):
#   - <secret_prefix>-voice-dialogue-snapshot-encryption-key:
#     Standard RFC 4648 §4 base64-encoded 32-byte (256-bit) AES-256-GCM key,
#     canonically padded, with no whitespace (for example: openssl rand -base64 32).
#     Non-canonical base64 or wrong decoded byte length is treated as unconfigured
#     by resolveDialogueSnapshotEncryptionKey().
#   - <secret_prefix>-voice-dialogue-snapshot-key-version:
#     Non-empty opaque version label (for example: v1) stored alongside each
#     encrypted row so future key rotations can decrypt older rows.
#
# Metadata-only check:
#   Uses `gcloud secrets describe` exclusively and never creates, reads, or prints
#   secret values. Fails closed on non-NOT_FOUND GCP errors and on partial (1-of-2)
#   provisioning. When both secrets are absent, deployment proceeds with a warning
#   that calls carrying a caller number will be rejected by the API with HTTP 503.

if [[ $# -lt 2 || -z "${1:-}" || -z "${2:-}" ]]; then
  echo "Usage: $0 <secret_prefix> <project_id>" >&2
  exit 1
fi

SECRET_PREFIX="$1"
PROJECT_ID="$2"

key_version_secret="${SECRET_PREFIX}-voice-dialogue-snapshot-key-version"
encryption_key_secret="${SECRET_PREFIX}-voice-dialogue-snapshot-encryption-key"

describe_optional_secret() {
  local secret="$1"
  set +e
  local err_out
  err_out=$(gcloud secrets describe "$secret" --project "$PROJECT_ID" 2>&1 >/dev/null)
  local exit_code=$?
  set -e
  if [[ $exit_code -eq 0 ]]; then
    return 0
  elif printf '%s\n' "$err_out" | grep -q "NOT_FOUND"; then
    return 1
  else
    echo "::error::Failed to describe secret ${secret}. Reason: ${err_out}" >&2
    exit 1
  fi
}

key_version_present=false
encryption_key_present=false

if describe_optional_secret "$key_version_secret"; then
  key_version_present=true
fi

if describe_optional_secret "$encryption_key_secret"; then
  encryption_key_present=true
fi

if [[ "$key_version_present" == true && "$encryption_key_present" == true ]]; then
  echo "VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION=${key_version_secret}:latest,VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY=${encryption_key_secret}:latest"
elif [[ "$key_version_present" == true ]]; then
  echo "::error::Voice dialogue snapshot encryption configuration is partial: ${key_version_secret} exists, but missing ${encryption_key_secret}. Provision both secrets together or neither." >&2
  exit 1
elif [[ "$encryption_key_present" == true ]]; then
  echo "::error::Voice dialogue snapshot encryption configuration is partial: ${encryption_key_secret} exists, but missing ${key_version_secret}. Provision both secrets together or neither." >&2
  exit 1
else
  echo "::warning::Voice dialogue snapshot encryption secrets (${key_version_secret} and ${encryption_key_secret}) are absent; deploying without VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION and VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY. Calls carrying a caller number will be rejected by the API with HTTP 503 (VOICE_CONTACT_REVISION_ENCRYPTION_UNCONFIGURED)." >&2
  echo ""
fi
