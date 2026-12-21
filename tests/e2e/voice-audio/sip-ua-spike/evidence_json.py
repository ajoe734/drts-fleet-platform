"""Read UTF-8 SIP evidence without silently overwriting object fields."""

import json
from pathlib import Path
from typing import Any


class EvidenceError(ValueError):
    pass


JSON_ERRORS = (UnicodeDecodeError, json.JSONDecodeError, EvidenceError)


def _unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise EvidenceError("duplicate JSON field")
    return obj


def parse_evidence(raw: bytes) -> Any:
    """Check each object, including objects in arrays, before schema validation."""
    return json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)


def load_evidence(path: Path) -> Any:
    return parse_evidence(path.read_bytes())
