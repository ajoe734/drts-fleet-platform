"""Check the 43-module PBX package that build-pbx.sh makes, before a run may use it.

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
    archive_bytes=18_928_143,
    archive_sha256="00c2794987bbcbc1e07f480330fa062d71f55c760c8db49d2861633195b0240c",
    manifest_bytes=56_262,
    manifest_sha256="0b2034533ec4cda76c10bf6512f581f2a65947ddf0719023ef9ddcd6e2701d35",
    lock=json.loads(LOCK.read_text(encoding="utf-8")),
)

if __name__ == "__main__":
    try:
        print(json.dumps(_verify_package(sys.argv[1], PIN)))
    except EvidenceError as error:
        sys.exit(f"PBX package refused: {error}")
