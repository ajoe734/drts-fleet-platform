#!/bin/sh
set -eu

source_root=${1:?Pass a disposable pinned Asterisk source tree}
mode=${2:-prepare}
module_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
patch_file="$module_dir/drts-paired-pilot.patch"
. "$module_dir/pinned-source.sh"
expected="$module_dir/asterisk-$ASTERISK_VERSION-original.sha256"
patched="$module_dir/asterisk-$ASTERISK_VERSION-patched.sha256"
source_root=$(CDPATH= cd "$source_root" && pwd)
stamp="$source_root/.drts-paired-pilot.sha256"

cd "$source_root"
case "$mode" in prepare|verify) ;; *) echo "Unknown preparation mode: $mode" >&2; exit 1;; esac
if [ ! -r .version ] || [ "$(cat .version)" != "$ASTERISK_VERSION" ]; then
	printf '%s\n' "Expected an extracted Asterisk $ASTERISK_VERSION source tree." >&2
	exit 1
fi
if [ ! -r .drts-upstream-archive.sha256 ] ||
	[ "$(cat .drts-upstream-archive.sha256)" != "$ASTERISK_ARCHIVE_SHA256" ]; then
	echo "Extract the verified official archive with extract-pinned-source.sh first." >&2
	exit 1
fi

# Use one lock per disposable build tree, including stamp verification.
exec 9>"$source_root/.drts-paired-pilot.lock"
flock -x 9
patch_hash=$(sha256sum "$patch_file")
if [ "${patch_hash%% *}" != "$ASTERISK_PATCH_SHA256" ]; then
	echo "Unreviewed paired PBX patch identity." >&2
	exit 1
fi
# Also protect unpatched ARI, WebSocket, PJSIP and required-module sources.
sha256sum --check --quiet --strict "$module_dir/asterisk-$ASTERISK_VERSION-media.sha256"
if [ -e "$stamp" ]; then
	IFS= read -r previous_hash < "$stamp"
	if [ "$previous_hash" != "${patch_hash%% *}" ]; then
		printf '%s\n' "Paired PBX patch changed. Prepare a fresh pinned source tree." >&2
		exit 1
	fi
	# The expected bytes are repository-owned, never trusted from a build stamp.
	sha256sum --check --quiet --strict "$patched"
	tail -n +2 "$stamp" | cmp -s "$patched" -
	exit
fi

if [ "$mode" = verify ]; then
	printf '%s\n' "Paired PBX source is unprepared. Run make prepare-paired-source first." >&2
	exit 1
fi

sha256sum --check --quiet --strict "$expected"
patch --batch --fuzz=0 --dry-run -p1 < "$patch_file"
patch --batch --fuzz=0 -p1 < "$patch_file"
sha256sum --check --quiet --strict "$patched"

# Record resulting bytes. A retry verifies both patch identity and source.
temp=$(mktemp "$source_root/.drts-paired-pilot.sha256.XXXXXX")
trap 'test ! -f "$temp" || unlink "$temp"' EXIT HUP INT TERM
{
	printf '%s\n' "${patch_hash%% *}"
	cat "$patched"
} > "$temp"
mv "$temp" "$stamp"
trap - EXIT HUP INT TERM
