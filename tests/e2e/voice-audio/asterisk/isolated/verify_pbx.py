"""Check the 45-module PBX package that build-pbx.sh makes, before a run may use it.

The check itself is the spike's. Its own pin stays on the 41-module package that the spike's
evidence came from.
"""

import json
import sys
from dataclasses import replace
from pathlib import Path

ROOT = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(ROOT / "tests/e2e/voice-audio/sip-ua-spike"))

from verify_capture import PINNED_PBX_PACKAGE, EvidenceError, _verify_package  # noqa: E402

LOCK = ROOT / "operations/verification/voice-pbx-release-build/inputs.lock.json"
PIN = replace(
    PINNED_PBX_PACKAGE,
    archive_bytes=19_234_067,
    archive_sha256="b189f9157e0137456a74d702137ed611ca8638d91e59261b8306c0c9d0768cae",
    manifest_bytes=57_222,
    manifest_sha256="cb3b87b8a26b1fa97cabe87aedc0aa908b982b8509703ff7b04dd0babd128b68",
    lock=json.loads(LOCK.read_text(encoding="utf-8")),
)

if __name__ == "__main__":
    try:
        print(json.dumps(_verify_package(sys.argv[1], PIN)))
    except EvidenceError as error:
        sys.exit(f"PBX package refused: {error}")
