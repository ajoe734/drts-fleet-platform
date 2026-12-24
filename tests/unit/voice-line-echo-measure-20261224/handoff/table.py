"""Tabulates handoff.test.ts: accepted at once / after repeating / to a human."""

import collections
import glob
import json
import sys

folder, *names = sys.argv[1:]
CASES = 168
HUMAN = "CONFIRMATION_HANDOFF_REQUESTED"


def read(name):
    paths = glob.glob(f"{glob.escape(folder)}/{name}.*.jsonl")
    rows = [json.loads(line) for path in paths for line in open(path)]
    if len(rows) != CASES:
        sys.exit(f"{name}: {len(rows)} of {CASES} cases")
    return rows


def cell(rows):
    seen = collections.Counter(row["outcome"] for row in rows)
    text = f"{seen.pop('first', 0)}/{seen.pop('repeated', 0)}/{seen.pop(HUMAN, 0)}"
    return text + "".join(f" + {n} {what}" for what, n in seen.items())


def table(title, keys, label, rows_of):
    print(f"\n{title}\n")
    print("| | " + " | ".join(map(label, keys)) + " |")
    print("|---" * (len(keys) + 1) + "|")
    for name, rows in rows_of:
        print(f"| {name} | " + " | ".join(cell(rows(key)) for key in keys) + " |")


runs = {name: read(name) for name in names}
gains = sorted({row["gain"] for row in runs[names[0]]})
delays = sorted({row["delayMs"] for row in runs[names[0]]})
print("Rows: kind of echo and canceller tail in ms (0 is no canceller).")
print("Cells: accepted at once / after the question was repeated / to a human.")
for after in ("300ms", "1s"):
    table(
        f"Answer {after} after " + ("playback" if after == "300ms" else "the echo ended"),
        gains,
        lambda gain: f"echo {gain:.1%}",
        [
            (name, lambda gain, rows=rows: [r for r in rows if (r["after"], r["gain"]) == (after, gain)])
            for name, rows in runs.items()
        ],
    )
table(
    "By delay, echo of 2% and more, both times",
    delays,
    lambda delay: f"{delay} ms",
    [
        (name, lambda delay, rows=rows: [r for r in rows if r["delayMs"] == delay and r["gain"] >= 0.02])
        for name, rows in runs.items()
    ],
)
if "copy-0" in runs:
    tails = ((0, 0), (1, 4), (5, 9), (10, 40))
    table(
        "By `tailPackets`, copy-0, lines with an echo",
        tails,
        lambda tail: f"{tail[0]}–{tail[1]}",
        [
            (after, lambda tail, after=after: [
                r for r in runs["copy-0"]
                if r["after"] == after and r["gain"] and tail[0] <= r["tail"] <= tail[1]
            ])
            for after in ("300ms", "1s")
        ],
    )
