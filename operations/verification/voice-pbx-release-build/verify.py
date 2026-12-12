#!/usr/bin/env python3
"""Inspect staged ELF without dlopen, ldd, invoking a loader or running Asterisk."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import struct
import sys

from build import LINUX_TIMING_MODULE, LOCK, PREFIX, SOURCE_PATHS, catalog, identity


class Invalid(ValueError):
    pass


class Elf:
    """Small read-only ELF64/LSB reader for the pinned amd64 pilot ABI."""

    def __init__(self, path):
        self.path = Path(path).resolve(strict=True)
        self.data = self.path.read_bytes()
        if self.data[:6] != b"\x7fELF\x02\x01":
            raise Invalid(f"Not ELF64 little-endian: {path}")
        self.kind, self.machine = struct.unpack_from("<HH", self.data, 16)
        if self.machine != 62 or self.kind not in (2, 3):
            raise Invalid(f"ELF ABI mismatch: {path}")
        offset = struct.unpack_from("<Q", self.data, 40)[0]
        size, count, names = struct.unpack_from("<HHH", self.data, 58)
        sections = [struct.unpack_from("<IIQQQQIIQQ", self.data, offset + i * size) for i in range(count)]
        self.sections = sections
        names_data = self.section_data(sections[names])
        self.by_name = {self.cstring(names_data, s[0]): s for s in sections}
        self.relocations = {}
        for sec in sections:
            if sec[1] == 4:  # SHT_RELA; R_X86_64_RELATIVE fixes const pointers.
                for pos in range(sec[4], sec[4] + sec[5], sec[9]):
                    target, info, addend = struct.unpack_from("<QQq", self.data, pos)
                    if info & 0xFFFFFFFF == 8:
                        self.relocations[target] = addend
        self.symbols = []
        self.dynamic_symbols = []
        for sec in sections:
            if sec[1] not in (2, 11):
                continue
            strings = self.section_data(sections[sec[6]])
            for pos in range(sec[4], sec[4] + sec[5], sec[9]):
                name, info, other, index, value, length = struct.unpack_from("<IBBHQQ", self.data, pos)
                symbol = {"name": self.cstring(strings, name), "bind": info >> 4,
                          "type": info & 15, "visibility": other & 3, "index": index,
                          "value": value, "size": length}
                self.symbols.append(symbol)
                if sec[1] == 11:
                    self.dynamic_symbols.append(symbol)
        self.needed, self.soname, self.rpaths = [], None, []
        dynamic = self.by_name.get(".dynamic")
        if dynamic:
            strings = self.section_data(sections[dynamic[6]])
            for pos in range(dynamic[4], dynamic[4] + dynamic[5], 16):
                tag, value = struct.unpack_from("<qQ", self.data, pos)
                if tag == 1:
                    self.needed.append(self.cstring(strings, value))
                elif tag == 14:
                    self.soname = self.cstring(strings, value)
                elif tag in (15, 29):
                    self.rpaths += self.cstring(strings, value).split(":")
        self.version_needs = {}
        self.version_defs = set()
        self.version_def_indices = {}
        strings = self.section_data(self.by_name[".dynstr"]) if ".dynstr" in self.by_name else b""
        section = self.by_name.get(".gnu.version_r")
        if section:
            pos = section[4]
            while True:
                _, count, file, aux, next_record = struct.unpack_from("<HHIII", self.data, pos)
                aux_pos = pos + aux
                for _ in range(count):
                    _, _, index, name, next_aux = struct.unpack_from("<IHHII", self.data, aux_pos)
                    self.version_needs[index & 0x7FFF] = (self.cstring(strings, file), self.cstring(strings, name))
                    aux_pos += next_aux
                if not next_record:
                    break
                pos += next_record
        section = self.by_name.get(".gnu.version_d")
        if section:
            pos = section[4]
            while True:
                _, _, version_index, count, _, aux, next_record = struct.unpack_from("<HHHHIII", self.data, pos)
                aux_pos = pos + aux
                for i in range(count):
                    name, next_aux = struct.unpack_from("<II", self.data, aux_pos)
                    self.version_defs.add(self.cstring(strings, name))
                    if i == 0:
                        self.version_def_indices[version_index] = self.cstring(strings, name)
                    aux_pos += next_aux
                if not next_record:
                    break
                pos += next_record
        section = self.by_name.get(".gnu.version")
        for i, symbol in enumerate(self.dynamic_symbols):
            index = struct.unpack_from("<H", self.data, section[4] + i * 2)[0] if section else 0
            symbol["versionHidden"] = bool(index & 0x8000)
            index &= 0x7FFF
            symbol["version"] = (self.version_def_indices.get(index) if symbol["index"] else
                                 self.version_needs.get(index, (None, None))[1])
            symbol["versionFile"] = self.version_needs.get(index, (None, None))[0] if not symbol["index"] else None

    @staticmethod
    def cstring(data, offset):
        end = data.find(b"\0", offset)
        if offset < 0 or end < 0:
            raise Invalid("Invalid ELF string")
        return data[offset:end].decode("utf-8", errors="strict")

    def section_data(self, section):
        return self.data[section[4]:section[4] + section[5]]

    def at(self, address, size):
        for section in self.sections:
            if section[1] != 8 and section[3] <= address and address + size <= section[3] + section[5]:
                offset = section[4] + address - section[3]
                return self.data[offset:offset + size]
        raise Invalid(f"ELF address outside file: {self.path}: {address:x}")

    def pointed_string(self, address):
        pointer = self.relocations.get(address, struct.unpack("<Q", self.at(address, 8))[0])
        if not pointer:
            return ""
        for section in self.sections:
            if section[3] <= pointer < section[3] + section[5]:
                return self.cstring(self.section_data(section), pointer - section[3])
        raise Invalid("Invalid module-info pointer: " + str(self.path))

    def module_info(self):
        result = []
        for symbol in self.symbols:
            if symbol["name"] != "__mod_info" or not symbol["index"]:
                continue
            if symbol["size"] != 160:
                raise Invalid("ast_module_info ABI mismatch: " + str(self.path))
            address = symbol["value"]
            result.append({"name": self.pointed_string(address + 32),
                           "buildoptSum": self.cstring(self.at(address + 60, 33), 0),
                           "requires": list(filter(None, self.pointed_string(address + 96).split(",")))})
        return result

    def defined(self):
        return {s["name"] for s in self.dynamic_symbols if s["index"] and s["bind"] in (1, 2, 10)
                and s["visibility"] in (0, 3)}

    def required_symbols(self):
        return {s["name"] for s in self.dynamic_symbols if not s["index"] and s["bind"] == 1}

    def report(self):
        return {**identity(self.path), "elfClass": 64, "machine": "EM_X86_64", "type": self.kind,
                "soname": self.soname, "needed": self.needed, "rpaths": self.rpaths,
                "versionNeeds": sorted(set(self.version_needs.values())), "versionDefinitions": sorted(self.version_defs)}


def verify(stage, snapshot, library_dirs):
    stage = Path(stage).resolve(strict=True)
    snapshot = Path(snapshot).resolve(strict=True)
    catalogs = catalog((snapshot / SOURCE_PATHS[1]).read_text())
    manifest = (snapshot / SOURCE_PATHS[2]).read_text()
    # Ensure the catalog input is the exact reviewed file, not an edited smaller list.
    for rel, expected in LOCK["sourceFileSha256"].items():
        if identity(snapshot / rel)["sha256"] != expected:
            raise Invalid("Snapshot differs from reviewed manifest/catalog: " + rel)
    if LOCK["asterisk"]["sha256"] not in manifest:
        raise Invalid("Manifest/archive pin mismatch")
    prefix = stage / PREFIX.lstrip("/")
    moddir = prefix / "lib/asterisk/modules"
    for name in (*catalogs["ASTERISK_REQUIRED_MODULES"], *catalogs["ASTERISK_PILOT_CUSTOM_MODULES"],
                 LINUX_TIMING_MODULE):
        if not (moddir / name).is_file():
            raise Invalid("Missing required staged module: " + name)
    if (moddir / LINUX_TIMING_MODULE).resolve() != moddir / LINUX_TIMING_MODULE:
        raise Invalid("Timing backend must be a regular staged module: " + LINUX_TIMING_MODULE)
    daemon = Elf(prefix / "sbin/asterisk")
    if b"\0" + LOCK["asterisk"]["version"].encode() + b"\0" not in daemon.data:
        raise Invalid("Staged daemon Asterisk version mismatch")
    daemon_symbols = {"ast_get_version", "ast_module_register", "ast_drts_carrier_write_swap",
                      "ast_drts_carrier_write_current", "ast_drts_carrier_write_matches",
                      "ast_optional_api_provide", "ast_optional_api_unprovide",
                      "ast_optional_api_use", "ast_optional_api_unuse"}
    if daemon_symbols - daemon.defined():
        raise Invalid("Missing daemon exports: " + str(sorted(daemon_symbols - daemon.defined())))
    roots = [daemon]
    modules = {}
    # Inspect every installed module, including transitive module dependencies.
    for file in sorted(moddir.glob("*.so")):
        elf = Elf(file)
        info = elf.module_info()
        if len(info) != 1 or info[0]["name"] + ".so" != file.name:
            raise Invalid("Staged module name/metadata mismatch: " + file.name)
        key = "__internal_" + info[0]["name"] + "_self"
        # Upstream's export scripts localize module self functions. They are
        # real defined functions, not necessarily dynamic exports; registration
        # is performed by constructors importing the daemon's registration API.
        symbols = [s for s in elf.symbols if s["name"] == key and s["index"] and s["type"] == 2 and s["size"]]
        if not symbols or not {"ast_module_register", "ast_module_unregister"} <= elf.required_symbols():
            raise Invalid("Missing module self symbol/registration linkage: " + file.name)
        modules[info[0]["name"]] = {**elf.report(), **info[0], "keySymbols": symbols,
                                    "keyExports": [key] if key in elf.defined() else []}
        roots.append(elf)
    recorder = next(e for e in roots if e.path.name == "func_drts_paired_recording.so")
    hooks = {"__ast_drts_paired_recording_" + suffix for suffix in
             ("is_armed", "written_slot", "leg_departed", "stasis_end")}
    if not hooks <= recorder.defined() or not {"ast_optional_api_provide", "ast_optional_api_unprovide"} <= recorder.required_symbols():
        raise Invalid("Missing paired recorder optional API linkage")
    modules["func_drts_paired_recording"]["keyExports"].extend(sorted(hooks))
    builtin = daemon.module_info()
    if not builtin:
        raise Invalid("Missing daemon builtin module ABI records")
    sums = {m["buildoptSum"] for m in [*modules.values(), *builtin]}
    if len(sums) != 1 or not re.fullmatch("[a-f0-9]{32}", next(iter(sums))):
        raise Invalid("Staged module/daemon build-option ABI mismatch")
    available = set(modules) | {m["name"] for m in builtin}
    for module in [*modules.values(), *builtin]:
        missing = set(module["requires"]) - available
        if missing:
            raise Invalid(f"Module closure unresolved for {module['name']}: {sorted(missing)}")
    pj = Elf(prefix / "lib/libasteriskpj.so.2")
    if b"\0" + LOCK["pjproject"]["version"].encode() + b"\0" not in pj.data or "pj_get_version" not in pj.defined():
        raise Invalid("Linked pjproject version/export mismatch")
    res_pjproject = next(e for e in roots if e.path.name == "res_pjproject.so")
    res_pjsip = next(e for e in roots if e.path.name == "res_pjsip.so")
    # Bundled PJ is a daemon DT_NEEDED dependency. Asterisk intentionally
    # resolves module PJ imports through that global scope, not a per-module
    # DT_NEEDED edge. Read the real imports instead of assuming another layout.
    if "libasteriskpj.so.2" not in daemon.needed or "pj_init" not in res_pjproject.required_symbols() or "pj_get_version" not in res_pjsip.required_symbols():
        raise Invalid("Daemon/PJSIP modules are not linked to bundled pjproject")
    srtp = Elf(prefix / "lib/libsrtp2.so.1")
    if b"libsrtp2 " + LOCK["libsrtp"]["version"].encode() + b"\0" not in srtp.data:
        raise Invalid("Linked SRTP version mismatch")
    if not {"srtp_init", "srtp_get_version_string", "srtp_protect"} <= srtp.defined():
        raise Invalid("Missing SRTP exports")
    res_srtp = next(e for e in roots if e.path.name == "res_srtp.so")
    if "libsrtp2.so.1" not in res_srtp.needed or "srtp_init" not in res_srtp.required_symbols():
        raise Invalid("res_srtp is not dynamically linked to staged SRTP")
    roots.extend([srtp, pj])
    websocket = next(e for e in roots if e.path.name == "chan_websocket.so")
    timing = next(e for e in roots if e.path.name == LINUX_TIMING_MODULE)
    if not {"timerfd_create", "timerfd_settime", "timerfd_gettime"} <= timing.required_symbols():
        raise Invalid("Missing Linux timerfd linkage: " + LINUX_TIMING_MODULE)
    key_linkage = []
    for consumer, provider, symbols in (
            (websocket, daemon, {"ast_timer_open"}),
            # timing.h expands the registration macro to the underscored ELF symbol.
            (timing, daemon, {"_ast_register_timing_interface", "ast_unregister_timing_interface"}),
            (res_pjproject, pj, {"pj_init"}),
            (res_pjsip, pj, {"pj_get_version", "pjsip_endpt_create"}),
            (res_srtp, srtp, {"srtp_init", "srtp_protect"})):
        for symbol in sorted(symbols):
            if symbol not in consumer.required_symbols() or symbol not in provider.defined():
                raise Invalid("Missing key linked symbol: " + symbol)
            key_linkage.append({"consumer": consumer.path.name, "symbol": symbol,
                                "provider": provider.path.name, "providerSha256": identity(provider.path)["sha256"]})
    search = [prefix / "lib", *map(Path, library_dirs)]
    closure = {str(e.path): e for e in roots}
    queue = list(roots)
    edges = []
    direct = {}
    while queue:
        parent = queue.pop()
        resolved = {}
        for name in parent.needed:
            if "/" in name:
                raise Invalid("Non-SONAME DT_NEEDED: " + name)
            path = next((d / name for d in search if (d / name).is_file()), None)
            if path is None:
                raise Invalid(f"DT_NEEDED unresolved: {parent.path.name}: {name}")
            path = path.resolve()
            if str(path) not in closure:
                closure[str(path)] = Elf(path)
                queue.append(closure[str(path)])
            dependency = closure[str(path)]
            if dependency.soname != name:
                raise Invalid("Dependency SONAME mismatch: " + str(path))
            resolved[name] = dependency
            edges.append({"from": str(parent.path), "needed": name, "to": str(path)})
        direct[str(parent.path)] = resolved
        for name, version in parent.version_needs.values():
            if name not in resolved or version not in resolved[name].version_defs:
                raise Invalid(f"Symbol version unresolved: {parent.path.name}: {name}: {version}")
    exports = set().union(*(e.defined() for e in closure.values()))
    versioned_exports = {str(e.path): {(s["name"], s["version"]) for s in e.dynamic_symbols
                                    if s["index"] and s["bind"] in (1, 2, 10) and s["visibility"] in (0, 3)}
                         for e in closure.values()}
    for elf in closure.values():
        missing = elf.required_symbols() - exports
        if missing:
            raise Invalid(f"Undefined strong symbols: {elf.path.name}: {sorted(missing)}")
        for symbol in elf.dynamic_symbols:
            if symbol["index"] or symbol["bind"] != 1 or not symbol["versionFile"]:
                continue
            provider = direct[str(elf.path)].get(symbol["versionFile"])
            if not provider or (symbol["name"], symbol["version"]) not in versioned_exports[str(provider.path)]:
                raise Invalid(f"Versioned symbol unresolved: {elf.path.name}: {symbol['name']}@{symbol['version']}")
    return {"schemaVersion": 1, "runtimeExecuted": False, "verification": "static ELF only",
            "lock": LOCK, "daemon": daemon.report(), "daemonKeyExports": sorted(daemon_symbols),
            "asteriskVersionFromElf": LOCK["asterisk"]["version"],
            "pjprojectVersionFromElf": LOCK["pjproject"]["version"],
            "srtpVersionFromElf": LOCK["libsrtp"]["version"], "buildoptSum": next(iter(sums)),
            "requiredCatalog": catalogs, "requiredTimingModule": LINUX_TIMING_MODULE,
            "modules": modules, "builtinModules": builtin,
            "keyLinkage": key_linkage,
            "dependencyClosure": [e.report() for _, e in sorted(closure.items())], "dependencyEdges": edges,
            "externalLibrarySearch": list(map(str, search[1:])),
            "limitations": ["No daemon execution, dlopen, live SIP/ARI/RTP or deployment check",
                            "External OS libraries are resolved by the explicit offline search policy"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stage", required=True, type=Path)
    parser.add_argument("--snapshot", required=True, type=Path)
    parser.add_argument("--library-dir", action="append", default=[])
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    report = verify(args.stage, args.snapshot, args.library_dir)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(f"Verified daemon + {len(report['modules'])} modules; {len(report['dependencyClosure'])} ELF closure entries")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, struct.error) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
