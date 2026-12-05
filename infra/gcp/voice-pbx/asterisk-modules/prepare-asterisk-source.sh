#!/bin/sh
set -eu

source_root=${1:?Pass a disposable Asterisk 22.6.0 source tree}
mode=${2:-prepare}
module_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
patch_file="$module_dir/drts-paired-pilot.patch"
expected="$module_dir/asterisk-22.6.0-original.sha256"
source_root=$(CDPATH= cd "$source_root" && pwd)
stamp="$source_root/.drts-paired-pilot.sha256"

cd "$source_root"
if [ ! -r .version ] || [ "$(cat .version)" != "22.6.0" ]; then
	printf '%s\n' "Expected an extracted Asterisk 22.6.0 source tree." >&2
	exit 1
fi

# Use one lock per disposable build tree, including stamp verification.
exec 9>"$source_root/.drts-paired-pilot.lock"
flock -x 9
patch_hash=$(sha256sum "$patch_file")
if [ -e "$stamp" ]; then
	IFS= read -r previous_hash < "$stamp"
	if [ "$previous_hash" != "${patch_hash%% *}" ]; then
		printf '%s\n' "Paired PBX patch changed. Prepare a fresh pinned source tree." >&2
		exit 1
	fi
	tail -n +2 "$stamp" | sha256sum --check --quiet --strict -
	exit
fi

if [ "$mode" = verify ]; then
	printf '%s\n' "Paired PBX source is unprepared. Run make prepare-paired-source first." >&2
	exit 1
fi

sha256sum --check --quiet --strict "$expected"
patch --batch --fuzz=0 --dry-run -p1 < "$patch_file"
patch --batch --fuzz=0 -p1 < "$patch_file"

# Record resulting bytes. A retry verifies both patch identity and source.
temp=$(mktemp "$source_root/.drts-paired-pilot.sha256.XXXXXX")
trap 'test ! -f "$temp" || unlink "$temp"' EXIT HUP INT TERM
{
	printf '%s\n' "${patch_hash%% *}"
	awk '/^\+\+\+ b\// {sub(/^\+\+\+ b\//, ""); print}' "$patch_file" |
		while IFS= read -r file; do sha256sum "$file"; done
} > "$temp"
mv "$temp" "$stamp"
trap - EXIT HUP INT TERM
