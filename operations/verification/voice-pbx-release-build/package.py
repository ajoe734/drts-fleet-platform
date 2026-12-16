#!/usr/bin/env python3
"""Create deterministic staging archives; compare two independently built packages."""

import argparse
import gzip
import json
from pathlib import Path
import tarfile

from build import LOCK, identity
from verify import verify


def pack(stage, snapshot, library_dirs, output):
    report = verify(stage, snapshot, library_dirs)
    stage = Path(stage).resolve()
    # Only normalized artifact identities enter the package. Absolute build paths,
    # commands and toolchain evidence remain in the adjacent build evidence.
    metadata = {"lock": LOCK, "asteriskVersion": report["asteriskVersionFromElf"],
                "pjprojectVersion": report["pjprojectVersionFromElf"],
                "srtpVersion": report["srtpVersionFromElf"], "buildoptSum": report["buildoptSum"],
                "catalog": report["requiredCatalog"], "requiredTimingModule": report["requiredTimingModule"],
                "runtimeExecuted": False,
                "elf": [{k: e[k] for k in ("sha256", "bytes", "soname", "needed", "versionNeeds")}
                        | {"file": str(Path(e["path"]).relative_to(stage))
                           if Path(e["path"]).is_relative_to(stage) else Path(e["path"]).name,
                           "external": not Path(e["path"]).is_relative_to(stage)}
                        for e in sorted(report["dependencyClosure"], key=lambda x: Path(x["path"]).name)]}
    manifest = stage / "opt/drts-pbx/share/drts-build.json"
    manifest.parent.mkdir(parents=True, exist_ok=True)
    manifest.write_text(json.dumps(metadata, indent=2, sort_keys=True) + "\n")
    # Runtime archive: omit SDK headers/pkg-config files containing build flags.
    # Full make-install output remains in stage for inspection.
    members = {Path(e["path"]) for e in report["dependencyClosure"] if Path(e["path"]).is_relative_to(stage)}
    members.add(manifest)
    members.update(p for p in (stage / "opt/drts-pbx/share/licenses").rglob("*") if p.is_file())
    for link in (stage / "opt/drts-pbx/lib").glob("*.so*"):
        if link.is_symlink() and link.resolve() in members:
            members.add(link)
    for member in list(members):
        members.update(parent for parent in member.parents if parent != stage and parent.is_relative_to(stage))
    with Path(output).open("xb") as raw:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0, compresslevel=9) as zipped:
            with tarfile.open(mode="w", fileobj=zipped, format=tarfile.PAX_FORMAT) as archive:
                for path in sorted(members):
                    info = archive.gettarinfo(str(path), str(path.relative_to(stage)))
                    info.uid = info.gid = 0
                    info.uname = info.gname = "root"
                    info.mtime = 1797033600
                    info.pax_headers = {}
                    info.mode = 0o777 if info.issym() else 0o755 if info.isdir() or path.read_bytes()[:4] == b"\x7fELF" else 0o644
                    if info.isfile():
                        with path.open("rb") as stream:
                            archive.addfile(info, stream)
                    elif info.isdir() or info.issym():
                        archive.addfile(info)
                    else:
                        raise ValueError("Unexpected special file in staging: " + str(path))
    return identity(output)


def compare(left, right):
    import hashlib
    def entries(path):
        result = {}
        with tarfile.open(path) as archive:
            for member in archive:
                stream = archive.extractfile(member) if member.isfile() else None
                result[member.name] = {"type": member.type.decode(), "mode": member.mode,
                                       "link": member.linkname, "bytes": member.size,
                                       "sha256": hashlib.file_digest(stream, "sha256").hexdigest() if stream else None}
        return result
    a, b = entries(left), entries(right)
    different = [name for name in sorted(a.keys() | b.keys()) if a.get(name) != b.get(name)]
    report = {"left": identity(left), "right": identity(right), "differentEntries": different,
              "identical": not different and identity(left)["sha256"] == identity(right)["sha256"]}
    if not report["identical"]:
        raise ValueError(json.dumps(report, indent=2))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    create = sub.add_parser("create")
    create.add_argument("--stage", type=Path, required=True)
    create.add_argument("--snapshot", type=Path, required=True)
    create.add_argument("--library-dir", action="append", default=[])
    create.add_argument("--output", type=Path, required=True)
    diff = sub.add_parser("compare")
    diff.add_argument("--left", type=Path, required=True)
    diff.add_argument("--right", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "create":
        result = pack(args.stage, args.snapshot, args.library_dir, args.output)
    else:
        result = compare(args.left, args.right)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
