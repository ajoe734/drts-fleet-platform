"""Check the 44-module PBX package that build-pbx.sh makes, before a run may use it.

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
    archive_bytes=19_053_204,
    archive_sha256="892cda83bb14a84573144670d1795e823582e4ae4f3f58a99a8b3e2eb77bb4d9",
    manifest_bytes=56_737,
    manifest_sha256="fa246ee5ee93d46f921cc94fc87e87f07f50e7023fc2b07e0769badf534f69af",
    lock=json.loads(LOCK.read_text(encoding="utf-8")),
)

if __name__ == "__main__":
    try:
        print(json.dumps(_verify_package(sys.argv[1], PIN)))
    except EvidenceError as error:
        sys.exit(f"PBX package refused: {error}")
