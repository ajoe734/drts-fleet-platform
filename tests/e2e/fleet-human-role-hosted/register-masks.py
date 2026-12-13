#!/usr/bin/env python3
"""Pass this job's stdout through and make its add-mask commands register.

GitHub Actions only honours a workflow command at the very start of a log
line. A line reporter or a subprocess writing cursor escapes before relaying
another process's stdout can prefix ``::add-mask::<secret>`` with those
escapes, and Actions never parses the result as a command. Strip that
prefix, for add-mask only: no other workflow command in this job's output
becomes active. Copied from
tests/e2e/owned-referral-business-journey/register-masks.py; kept local so
this task's write_scopes stay self-contained.
"""

from __future__ import annotations

import re
import sys
from typing import BinaryIO

PREFIXED_MASK = re.compile(rb"^(?:\x1b\[[0-?]*[ -/]*[@-~]|\r)+(?=::add-mask::)")


def normalize(line: bytes) -> bytes:
    return PREFIXED_MASK.sub(b"", line)


def run(source: BinaryIO, sink: BinaryIO) -> None:
    for line in iter(source.readline, b""):
        sink.write(normalize(line))
        sink.flush()


if __name__ == "__main__":
    run(sys.stdin.buffer, sys.stdout.buffer)
