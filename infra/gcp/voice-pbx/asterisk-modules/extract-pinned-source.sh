#!/bin/sh
set -eu
module_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
. "$module_dir/pinned-source.sh"
archive=${1:?Pass the downloaded official tar.gz}
destination=${2:?Pass a new disposable build directory}
archive=$(realpath "$archive")
# Check bytes before extraction, including when the archive was renamed.
printf '%s  %s\n' "$ASTERISK_ARCHIVE_SHA256" "$archive" | sha256sum --check --strict -
mkdir "$destination"
tar -xzf "$archive" -C "$destination"
printf '%s\n' "$ASTERISK_ARCHIVE_SHA256" > "$destination/asterisk-$ASTERISK_VERSION/.drts-upstream-archive.sha256"
