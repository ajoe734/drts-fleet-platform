#!/usr/bin/env python3
"""Bounded offline PBX build. Never execute the daemon or install to the host."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import time

HERE = Path(__file__).resolve().parent
LOCK = json.loads((HERE / "inputs.lock.json").read_text())
SOURCE_PATHS = ["infra/gcp/voice-pbx/asterisk-modules", "infra/gcp/voice-pbx/lib/constants.ts",
                "infra/gcp/voice-pbx/templates/asterisk-build-manifest.yaml.template"]
PREFIX = "/opt/drts-pbx"
LINUX_TIMING_MODULE = "res_timing_timerfd.so"


def digest(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def identity(path):
    path = Path(path).resolve()
    return {"path": str(path), "sha256": digest(path), "bytes": path.stat().st_size}


def export_source(snapshot, *, repo=HERE.parents[2], lock=LOCK):
    """Export only the reviewed Git blobs. No checkout filters or implicit fetches."""
    # Missing objects in a partial clone must not start a network transfer.
    env = dict(os.environ, GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="")

    def git(*args, stdin=None):
        return subprocess.run(["git", "--no-replace-objects", *args], cwd=repo, env=env,
                              input=stdin, stdout=subprocess.PIPE, check=True, timeout=30).stdout

    pin = lock["sourceCommit"]
    if not re.fullmatch(r"[a-f0-9]{40}", pin):
        raise ValueError("Invalid PBX source commit")
    # Only a missing object permits substitution. Errors reading a local pin
    # or a pin whose contents fail verification must never fall back to HEAD.
    kind = git("cat-file", "--batch-check=%(objecttype)", stdin=(pin + "\n").encode())
    if kind == (pin + " missing\n").encode():
        resolved = git("rev-parse", "--verify", "HEAD^{commit}").decode().strip()
    elif kind == b"commit\n":
        resolved = pin
    else:
        raise ValueError("Invalid PBX source object")

    expected = lock["sourceFileSha256"]
    entries = {}
    listing = git("ls-tree", "-rzl", "--full-tree", resolved, "--", *SOURCE_PATHS)
    for entry in listing.split(b"\0"):
        if not entry:
            continue
        metadata, raw_path = entry.split(b"\t", 1)
        path = raw_path.decode()
        mode, kind, oid, size = metadata.decode().split()
        if path not in expected or path in entries:
            raise ValueError("Unexpected PBX source path: " + path)
        if kind != "blob" or mode != lock["sourceFileMode"] or mode != "100644":
            raise ValueError("Unexpected PBX source mode or type: " + path)
        entries[path] = (oid, int(size))
    missing = expected.keys() - entries.keys()
    if missing:
        raise ValueError("Missing PBX source paths: " + ", ".join(sorted(missing)))
    if sum(size for _, size in entries.values()) != lock["sourceBytes"]:
        raise ValueError("PBX source size differs from reviewed inputs")

    # The entire reviewed input is ~156 kB. Check it before writing any file.
    blobs = {}
    for path, (oid, _) in entries.items():
        data = git("cat-file", "blob", oid)
        if hashlib.sha256(data).hexdigest() != expected[path]:
            raise ValueError("PBX source digest mismatch: " + path)
        blobs[path] = data
    snapshot.mkdir()
    for path, data in blobs.items():
        target = snapshot / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        target.chmod(0o644)
    return resolved


def dependency_profile(sysroot):
    inventory = [{"file": str(p.relative_to(sysroot)), "sha256": digest(p), "bytes": p.stat().st_size,
                  "link": str(p.readlink()) if p.is_symlink() else None}
                 for p in sorted(sysroot.rglob("*")) if p.is_file()]
    fingerprint = hashlib.sha256(json.dumps(inventory, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    if fingerprint != LOCK["sysrootProfileSha256"]:
        raise ValueError("Unpinned sysroot profile: " + fingerprint)
    output = subprocess.run(["dpkg-query", "-W", "-f=${binary:Package}\t${Version}\n", *LOCK["hostPackages"]],
                            capture_output=True, text=True, check=True, timeout=30).stdout
    packages = dict(line.split("\t") for line in output.splitlines())
    if packages != LOCK["hostPackages"]:
        raise ValueError("Host toolchain/header package versions differ from inputs.lock.json")
    return inventory, packages


def catalog(constants):
    """Read the authoritative exported arrays, never a second hand-written catalog."""
    result = {}
    for key in ("ASTERISK_REQUIRED_MODULES", "ASTERISK_PILOT_CUSTOM_MODULES"):
        match = re.search(r"export const " + key + r"\s*:[^=]+?=\s*\[([^]]+)\]", constants)
        if not match:
            raise ValueError("Missing authoritative module catalog: " + key)
        names = re.findall(r'"([a-z0-9_]+\.so)"', match[1])
        if not names or len(names) != len(set(names)):
            raise ValueError("Invalid module catalog: " + key)
        result[key] = names
    return result


class Runner:
    def __init__(self, work, env):
        self.work, self.env = work, env

    def run(self, name, argv, cwd=None, timeout=300):
        log = self.work / (name + ".log")
        started = time.monotonic()
        with log.open("w") as stream:
            # GNU timeout kills the whole process group, including make children.
            command = ["timeout", "--signal=TERM", "--kill-after=10s", str(timeout), *map(str, argv)]
            stream.write(shlex.join(command) + "\n")
            stream.flush()
            result = subprocess.run(command, cwd=cwd, env=self.env, stdout=stream, stderr=subprocess.STDOUT)
        record = {"step": name, "argv": command, "cwd": str(cwd or Path.cwd()),
                  "exit": result.returncode, "seconds": round(time.monotonic() - started, 3),
                  "log": identity(log)}
        with (self.work / "commands.jsonl").open("a") as stream:
            stream.write(json.dumps(record) + "\n")
        print(f"{name}: exit {result.returncode} ({record['seconds']}s)", flush=True)
        if log.stat().st_size > 50 * 1024 * 1024:
            subprocess.run(["zstd", "--rm", str(log)], check=True, timeout=300)
        if result.returncode:
            raise RuntimeError(f"{name} failed; see {log}")


def extract(archive, destination):
    with tarfile.open(archive) as tar:
        # Refuse traversal, links outside the archive, devices and special files.
        tar.extractall(destination, filter="data")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", type=Path, required=True, help="New output directory, never an existing tree")
    for key in ("asterisk", "pjproject", "libsrtp"):
        parser.add_argument("--" + key + "-archive", type=Path, required=True)
    parser.add_argument("--sysroot", type=Path, required=True)
    parser.add_argument("--pkg-config", type=Path, required=True)
    parser.add_argument("--jobs", type=int, default=2, choices=range(1, 5))
    args = parser.parse_args()
    args.work = args.work.resolve()
    if args.work.exists():
        raise ValueError("Refusing to reuse a build tree; choose a new --work")
    if shutil.disk_usage(args.work.parent).free < 20 * 1024**3:
        raise ValueError("Less than 20 GiB free; stop before writing build evidence")
    archives = {}
    for key in ("asterisk", "pjproject", "libsrtp"):
        archives[key] = identity(getattr(args, key + "_archive"))
        if archives[key]["sha256"] != LOCK[key]["sha256"]:
            raise ValueError("Archive digest mismatch: " + key)
    sysroot = args.sysroot.resolve(strict=True)
    pkgconfig = args.pkg_config.resolve(strict=True)
    inventory, packages = dependency_profile(sysroot)
    host_libraries = {name: (Path('/lib/x86_64-linux-gnu') / name).resolve(strict=True)
                      for name in LOCK['hostLibrarySha256']}
    for name, file in host_libraries.items():
        if digest(file) != LOCK['hostLibrarySha256'][name]:
            raise ValueError('Unpinned host library: ' + name)
    args.work.mkdir()
    # The reused header sysroot has dangling development library links.
    # Private pinned shared aliases prevent silent static archive fallback.
    # Never repair/mutate the shared dependency sysroot in place.
    link_overlay = args.work / 'link-libs'
    link_overlay.mkdir()
    for alias, name in LOCK['hostLinkAliases'].items():
        (link_overlay / alias).symlink_to(host_libraries[name])
    env = {k: v for k, v in os.environ.items() if k not in
           {"MAKEFLAGS", "MFLAGS", "LD_PRELOAD", "LD_LIBRARY_PATH", "CFLAGS", "CPPFLAGS", "LDFLAGS"}}
    env.update({"LC_ALL": "C", "TZ": "UTC", "SOURCE_DATE_EPOCH": "1797033600", "ZERO_AR_DATE": "1"})
    runner = Runner(args.work, env)
    runner.run("toolchain", ["sh", "-c", "gcc --version; ld --version; make --version; python3 --version; uname -m"])
    snapshot = args.work / "snapshot"
    resolved_source = export_source(snapshot)
    modules = snapshot / SOURCE_PATHS[0]
    constants = (snapshot / SOURCE_PATHS[1]).read_text()
    catalogs = catalog(constants)
    source_inputs = [identity(p) for p in sorted(snapshot.rglob("*")) if p.is_file()]
    metadata = {"lock": LOCK, "archives": archives, "sourceInputs": source_inputs,
                "resolvedSourceCommit": resolved_source,
                "sysroot": str(sysroot), "pkgConfig": identity(pkgconfig), "jobs": args.jobs,
                "environment": {k: env[k] for k in ("LC_ALL", "TZ", "SOURCE_DATE_EPOCH", "ZERO_AR_DATE")},
                "catalog": catalogs, "requiredTimingModule": LINUX_TIMING_MODULE,
                "hostPackages": packages, "invocation": sys.argv,
                "hostLibraries": [identity(p) for p in host_libraries.values()],
                "runtimeExecuted": False, "hostInstall": False}
    (args.work / "inputs.json").write_text(json.dumps(metadata, indent=2) + "\n")
    # Inventory existing dependencies in place; no archive/sysroot copies.
    (args.work / "sysroot-inventory.json").write_text(json.dumps(inventory, indent=2) + "\n")
    runner.run("extract-asterisk", ["sh", modules / "extract-pinned-source.sh", archives["asterisk"]["path"], args.work / "source"])
    source = args.work / "source" / ("asterisk-" + LOCK["asterisk"]["version"])
    runner.run("prepare", ["sh", modules / "prepare-asterisk-source.sh", source])
    extract(archives["libsrtp"]["path"], args.work)
    srtp = args.work / ("libsrtp-" + LOCK["libsrtp"]["version"])
    stage = args.work / "stage"
    stage.mkdir()
    inc = f"-I{sysroot}/usr/include -I{sysroot}/usr/include/x86_64-linux-gnu -I{sysroot}/usr/include/libxml2"
    lib = sysroot / "usr/lib/x86_64-linux-gnu"
    link = f"-L{link_overlay} -L{lib} -Wl,-rpath-link,{lib}"
    env.update({"CPPFLAGS": inc, "LDFLAGS": link, "PKG_CONFIG": str(pkgconfig)})
    runner.run("srtp-configure", [srtp / "configure", "--prefix=" + PREFIX, "--enable-openssl",
                                f"CFLAGS=-O2 -g -fPIC -ffile-prefix-map={args.work}=/build/drts-pbx"], srtp)
    runner.run("srtp-build", ["make", f"-j{args.jobs}", "shared_library"], srtp)
    runner.run("srtp-stage", ["make", f"DESTDIR={stage}", "install"], srtp)
    cache = args.work / "download-cache"
    cache.mkdir()
    (cache / "pjproject-2.17.tar.bz2").symlink_to(archives["pjproject"]["path"])
    # No network needed: bundled pjproject uses only the verified cached tarball.
    runner.run("configure", [source / "configure", "--prefix=" + PREFIX, "--libdir=" + PREFIX + "/lib",
               "--sbindir=" + PREFIX + "/sbin", "--with-pjproject-bundled", "--without-jansson-bundled",
               "--with-srtp=" + str(stage) + PREFIX, "--with-externals-cache=" + str(cache),
               "--disable-xmldoc", "--without-libjwt"], source, timeout=600)
    runner.run("menuselect", ["make", "menuselect.makeopts"], source, timeout=120)
    # chan_websocket opens a timing interface without naming a backend in
    # .requires. This Linux staging profile must supply the timerfd backend.
    build_modules = {n.removesuffix(".so") for n in catalogs["ASTERISK_REQUIRED_MODULES"]}
    build_modules.add(LINUX_TIMING_MODULE.removesuffix(".so"))
    # Expand upstream .requires as build dependencies. The verifier reads
    # that closure independently from the actual staged ELF metadata.
    pending = list(build_modules)
    builtins = set()
    while pending:
        name = pending.pop()
        candidates = [source / d / (name + ".c") for d in ("res", "channels", "bridges", "codecs", "formats", "apps", "funcs", "pbx")]
        file = next((p for p in candidates if p.is_file()), None)
        if file is None:
            if not (source / "main" / (name + ".c")).is_file():
                raise ValueError("Unknown required module: " + name)
            builtins.add(name)
            continue
        for value in re.findall(r'\.requires\s*=\s*"([^"]*)"', file.read_text()):
            for dep in value.split(","):
                dep = dep.strip()
                if dep and dep not in build_modules:
                    build_modules.add(dep)
                    pending.append(dep)
    select = [str(source / "menuselect/menuselect"), "--disable-all"]
    # The paired pilot patch uses Asterisk's optional API for recorder hooks.
    # --disable-all also disables compiler features, not only modules.
    select.extend(["--enable", "OPTIONAL_API"])
    for name in sorted(build_modules - builtins):
        select.extend(["--enable", name])
    for name in ("DONT_OPTIMIZE", "BUILD_NATIVE", "BETTER_BACKTRACES", "COMPILE_DOUBLE"):
        select.extend(["--disable", name])
    select.append("menuselect.makeopts")
    runner.run("select-modules", select, source)
    runner.run("lastclean", ["make", ".lastclean"], source, timeout=120)
    # Upstream make_build_h ignores SOURCE_DATE_EPOCH. Supply only its generated
    # metadata deterministically; no maintained/patch-protected source is changed.
    (source / "include/asterisk/build.h").write_text(
        '#define BUILD_HOSTNAME "reproducible"\n#define BUILD_KERNEL "reproducible"\n'
        '#define BUILD_MACHINE "x86_64"\n#define BUILD_OS "Linux"\n'
        '#define BUILD_DATE "2026-12-12 00:00:00 UTC"\n#define BUILD_USER "builder"\n')
    compile_flags = f"{inc} -ffile-prefix-map={args.work}=/build/drts-pbx"
    link_flags = f"{link} -Wl,-rpath,{PREFIX}/lib"
    flags = [f"BUILD_CFLAGS={compile_flags}", f"BUILD_LDFLAGS={link_flags}",
             f"ASTCFLAGS={compile_flags}", f"ASTLDFLAGS={link_flags}",
             f"PJPROJECT_CFLAGS={compile_flags}", "NOISY_BUILD=yes"]
    runner.run("build", ["make", f"-j{args.jobs}", *flags], source, timeout=1800)
    runner.run("stage", ["make", f"DESTDIR={stage}", *flags, "install"], source, timeout=300)
    runner.run("custom-build", ["make", "-C", modules, f"ASTERISK_SRC={source}",
                               f"CPPFLAGS={inc} -ffile-prefix-map={args.work}=/build/drts-pbx", "all"], timeout=120)
    moddir = stage / PREFIX.lstrip("/") / "lib/asterisk/modules"
    for name in catalogs["ASTERISK_PILOT_CUSTOM_MODULES"]:
        shutil.copy2(modules / name, moddir / name)
    licenses = stage / PREFIX.lstrip("/") / "share/licenses"
    licenses.mkdir(parents=True)
    for name, file in (("asterisk-COPYING", source / "COPYING"), ("libsrtp-LICENSE", srtp / "LICENSE"),
                       ("pjproject-COPYING", source / "third-party/pjproject/source/COPYING")):
        shutil.copyfile(file, licenses / name)
    runner.run("source-recheck", ["sh", modules / "prepare-asterisk-source.sh", source, "verify"])
    # Verification and packaging are separate entry points, usable by the reviewer.
    print("Staged build complete: " + str(stage), flush=True)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
