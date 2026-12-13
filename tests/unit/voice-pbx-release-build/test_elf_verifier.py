"""Compile small ELF boundary fixtures; optionally exercise every real staged module.

The C fixtures test the inspector, not Asterisk functionality. Full-build evidence
comes exclusively from PBX_STAGED_BUILD and the production staged artifacts.
"""

import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "operations/verification/voice-pbx-release-build"))
from build import SOURCE_PATHS, catalog, digest
from verify import Elf, Invalid, verify


class ElfBoundaryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="pbx-elf-inspector-")
        cls.root = Path(cls.temp.name)
        (cls.root / "dep.c").write_text("int fixture_api(void) { return 42; }\n")
        (cls.root / "dep.map").write_text("FIXTURE_1.0 { global: fixture_api; local: *; };\n")
        subprocess.run(["gcc", "-shared", "-fPIC", "dep.c", "-Wl,-soname,libfixture.so.1",
                        "-Wl,--version-script,dep.map", "-o", "libfixture.so.1"],
                       cwd=cls.root, check=True, timeout=15)
        (cls.root / "module.c").write_text('''
#include <stddef.h>
struct info {
  void *self, *load, *reload, *unload;
  const char *name, *description, *key;
  unsigned flags; char sum[33]; unsigned char priority;
  const char *requires, *optional, *enhances;
  void *reserved[4]; int support;
};
_Static_assert(sizeof(struct info) == 160, "fixture ABI size");
_Static_assert(offsetof(struct info, sum) == 60, "fixture sum offset");
_Static_assert(offsetof(struct info, requires) == 96, "fixture requires offset");
static struct info __attribute__((used)) __mod_info = {
 .name = "res_fixture", .description = "ELF boundary fixture",
 .sum = "0123456789abcdef0123456789abcdef", .requires = "res_fixture_dep"
};
extern int fixture_api(void);
extern int missing_strong(void);
extern int missing_weak(void) __attribute__((weak));
int fixture_entry(void) { return fixture_api() + missing_strong() + (missing_weak ? missing_weak() : 0); }
''')
        subprocess.run(["gcc", "-shared", "-fPIC", "module.c", "-L.", "-l:libfixture.so.1",
                        "-Wl,-rpath,$ORIGIN", "-o", "res_fixture.so"], cwd=cls.root, check=True, timeout=15)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_read_real_shared_elf(self):
        elf = Elf(self.root / "res_fixture.so")
        self.assertEqual(elf.machine, 62)
        self.assertIn("libfixture.so.1", elf.needed)
        self.assertIn("$ORIGIN", elf.rpaths)
        self.assertIn("fixture_entry", elf.defined())
        self.assertIn("missing_strong", elf.required_symbols())
        self.assertNotIn("missing_weak", elf.required_symbols())

    def test_read_relocated_module_metadata(self):
        info = Elf(self.root / "res_fixture.so").module_info()
        self.assertEqual(info, [{"name": "res_fixture", "buildoptSum": "0123456789abcdef0123456789abcdef",
                                 "requires": ["res_fixture_dep"]}])

    def test_read_real_versioned_linkage(self):
        elf = Elf(self.root / "res_fixture.so")
        self.assertIn(("libfixture.so.1", "FIXTURE_1.0"), elf.version_needs.values())
        dep = Elf(self.root / "libfixture.so.1")
        self.assertEqual(dep.soname, "libfixture.so.1")
        self.assertIn("FIXTURE_1.0", dep.version_defs)
        self.assertIn("fixture_api", dep.defined())

    def test_source_text_is_not_an_elf(self):
        with self.assertRaisesRegex(Invalid, "Not ELF64"):
            Elf(self.root / "module.c")

    def test_wrong_machine_rejected(self):
        data = bytearray((self.root / "res_fixture.so").read_bytes())
        struct.pack_into("<H", data, 18, 183)  # AArch64, against amd64 contract.
        file = self.root / "wrong-machine.so"
        file.write_bytes(data)
        with self.assertRaisesRegex(Invalid, "ABI mismatch"):
            Elf(file)

    def test_catalog_reads_both_authoritative_arrays(self):
        text = 'export const ASTERISK_REQUIRED_MODULES: ReadonlyArray<string> = ["chan_pjsip.so"];\n'
        text += 'export const ASTERISK_PILOT_CUSTOM_MODULES: ReadonlyArray<string> = ["format_drts_paired.so"];'
        self.assertEqual(catalog(text)["ASTERISK_REQUIRED_MODULES"], ["chan_pjsip.so"])
        with self.assertRaisesRegex(ValueError, "Missing authoritative"):
            catalog(text.split("\n")[0])
        with self.assertRaisesRegex(ValueError, "Invalid module catalog"):
            catalog(text.replace('"chan_pjsip.so"', '"chan_pjsip.so", "chan_pjsip.so"'))

    def test_websocket_catalog_stage_without_timing_is_rejected(self):
        # The presence check must fail even when every catalog filename exists.
        # Placeholder files suffice here. The real-stage suite exercises their ELF.
        stage = self.root / "catalog-only-stage"
        moddir = stage / "opt/drts-pbx/lib/asterisk/modules"
        moddir.mkdir(parents=True)
        names = catalog((ROOT / SOURCE_PATHS[1]).read_text())
        for name in sum(names.values(), []):
            (moddir / name).touch()
        with self.assertRaisesRegex(Invalid, r"Missing required staged module: res_timing_timerfd\.so"):
            verify(stage, ROOT, [])

        (moddir / "res_timing_timerfd.so").symlink_to(moddir / "chan_websocket.so")
        with self.assertRaisesRegex(Invalid, "Timing backend must be a regular staged module"):
            verify(stage, ROOT, [])


@unittest.skipUnless(os.environ.get("PBX_STAGED_BUILD"), "PBX_STAGED_BUILD absent: full-build artifact tests not run")
class RealStagedPackageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.work = Path(os.environ["PBX_STAGED_BUILD"]).resolve(strict=True)
        cls.stage = cls.work / "stage"
        cls.snapshot = cls.work / "snapshot"
        cls.library_dirs = os.environ["PBX_LIBRARY_DIRS"].split(":")
        cls.moddir = cls.stage / "opt/drts-pbx/lib/asterisk/modules"
        cls.results = []

    @classmethod
    def tearDownClass(cls):
        output = Path(os.environ.get("PBX_NEGATIVE_RESULTS", cls.work / "negative-results.json"))
        output.write_text(json.dumps(cls.results, indent=2) + "\n")

    def inspect(self):
        return verify(self.stage, self.snapshot, self.library_dirs)

    def reject_edit(self, file, old, new, reason):
        original = file.read_bytes()
        self.assertIn(old, original)
        try:
            file.write_bytes(original.replace(old, new))
            with self.assertRaisesRegex((Invalid, OSError), reason) as error:
                self.inspect()
            self.results.append({"mutation": str(file), "rejected": str(error.exception), "restoredSha256": None})
        finally:
            file.write_bytes(original)
            if self.results:
                self.results[-1]["restoredSha256"] = digest(file)

    def test_actual_positive(self):
        report = self.inspect()
        self.assertFalse(report["runtimeExecuted"])
        self.assertGreaterEqual(len(report["modules"]), 40)
        self.assertEqual(report["requiredTimingModule"], "res_timing_timerfd.so")
        timer = self.moddir / report["requiredTimingModule"]
        timing_elf = next(entry for entry in report["dependencyClosure"] if entry["path"] == str(timer))
        self.assertEqual(timing_elf["sha256"], digest(timer))

    def test_each_required_module_is_mandatory(self):
        report = self.inspect()
        names = [*sum(report["requiredCatalog"].values(), []), report["requiredTimingModule"]]
        for name in names:
            with self.subTest(name=name):
                file = self.moddir / name
                moved = file.with_suffix(".negative-test-held")
                self.assertFalse(moved.exists())
                before = digest(file)
                file.rename(moved)
                try:
                    with self.assertRaisesRegex(Invalid, "Missing required staged module: " + re_escape(name)) as error:
                        self.inspect()
                    self.results.append({"removed": name, "rejected": str(error.exception), "restoredSha256": before})
                finally:
                    moved.rename(file)
                self.assertEqual(digest(file), before)

    def test_source_file_cannot_substitute_module(self):
        file = self.moddir / "chan_pjsip.so"
        original = file.read_bytes()
        try:
            file.write_text("/* chan_pjsip.c exists; no linked artifact */\n")
            with self.assertRaisesRegex(Invalid, "Not ELF64"):
                self.inspect()
        finally:
            file.write_bytes(original)
        self.results.append({"sourceOnlySubstitute": "chan_pjsip.so", "rejected": "Not ELF64"})

    def test_daemon_version_mismatch(self):
        self.reject_edit(self.stage / "opt/drts-pbx/sbin/asterisk", b"\x0022.12.0\x00", b"\x0022.11.0\x00", "version mismatch")

    def test_module_build_option_abi_mismatch(self):
        report = self.inspect()
        old = report["buildoptSum"].encode()
        self.reject_edit(self.moddir / "chan_pjsip.so", old, b"f" * 32, "ABI mismatch")

    def test_timing_backend_build_option_abi_mismatch(self):
        report = self.inspect()
        self.reject_edit(self.moddir / report["requiredTimingModule"], report["buildoptSum"].encode(),
                         b"f" * 32, "ABI mismatch")

    def test_missing_linux_timerfd_import(self):
        self.reject_edit(self.moddir / "res_timing_timerfd.so", b"timerfd_create\x00",
                         b"missing_create\x00", "Missing Linux timerfd linkage")

    def test_missing_timing_registration_import(self):
        self.reject_edit(self.moddir / "res_timing_timerfd.so", b"_ast_register_timing_interface\x00",
                         b"_bad_register_timing_interface\x00", "Missing key linked symbol: _ast_register_timing_interface")

    def test_wrong_elf_machine(self):
        self.reject_edit(self.moddir / "chan_pjsip.so", b"\x03\x00\x3e\x00\x01\x00\x00\x00",
                         b"\x03\x00\xb7\x00\x01\x00\x00\x00", "ELF ABI mismatch")

    def test_pjproject_version_mismatch(self):
        self.reject_edit(self.stage / "opt/drts-pbx/lib/libasteriskpj.so.2", b"\x002.17\x00", b"\x000.00\x00", "pjproject version")

    def test_srtp_version_mismatch(self):
        self.reject_edit(self.stage / "opt/drts-pbx/lib/libsrtp2.so.1", b"libsrtp2 2.6.0\x00", b"libsrtp2 2.5.0\x00", "SRTP version")

    def test_unresolved_dynamic_dependency(self):
        self.reject_edit(self.moddir / "res_srtp.so", b"libsrtp2.so.1\x00", b"libFAIL2.so.1\x00", "not dynamically linked to staged SRTP")

    def test_unresolved_transitive_dependency(self):
        self.reject_edit(self.stage / "opt/drts-pbx/lib/libasteriskpj.so.2", b"libuuid.so.1\x00",
                         b"libFAIL.so.1\x00", "DT_NEEDED unresolved")

    def test_missing_pj_daemon_dependency(self):
        self.reject_edit(self.stage / "opt/drts-pbx/sbin/asterisk", b"libasteriskpj.so.2\x00",
                         b"libNONEXISTpJ.so.2\x00", "not linked to bundled pjproject")

    def test_missing_paired_optional_api(self):
        self.reject_edit(self.moddir / "func_drts_paired_recording.so", b"__ast_drts_paired_recording_is_armed\x00",
                         b"__bad_drts_paired_recording_is_armed\x00", "Missing paired recorder optional API linkage")

    def test_missing_local_module_self_symbol(self):
        self.reject_edit(self.moddir / "app_stasis.so", b"__internal_app_stasis_self\x00",
                         b"__badxxxxx_app_stasis_self\x00", "Missing module self symbol/registration linkage")

    def test_unresolved_symbol_version(self):
        self.reject_edit(self.moddir / "chan_pjsip.so", b"GLIBC_2.2.5\x00", b"GLIBC_9.9.9\x00", "Symbol version unresolved")

    def test_missing_patched_daemon_export(self):
        self.reject_edit(self.stage / "opt/drts-pbx/sbin/asterisk", b"ast_drts_carrier_write_swap\x00",
                         b"bad_drts_carrier_write_swap\x00", "Missing daemon exports")

    def test_catalog_cannot_be_replaced_to_hide_missing_modules(self):
        self.reject_edit(self.snapshot / SOURCE_PATHS[1], b'"res_pjsip.so"', b'"bad_pjsip.so"',
                         "Snapshot differs from reviewed manifest/catalog")

    def test_unresolved_strong_module_import(self):
        elf = Elf(self.moddir / "chan_pjsip.so")
        symbol = next(s for s in elf.dynamic_symbols if s["name"].startswith("ast_")
                      and not s["index"] and s["bind"] == 1 and not s["versionFile"])
        old = symbol["name"].encode() + b"\x00"
        self.reject_edit(elf.path, old, b"bad_" + old[4:], "Undefined strong symbols")

    def test_dependency_soname_mismatch(self):
        self.reject_edit(self.stage / "opt/drts-pbx/lib/libasteriskpj.so.2",
                         b"libasteriskpj.so.2\x00", b"badasteriskpj.so.2\x00", "Dependency SONAME mismatch")

    def test_z_artifacts_restored_and_still_verify(self):
        self.inspect()


def re_escape(value):
    import re
    return re.escape(value)


if __name__ == "__main__":
    unittest.main()
