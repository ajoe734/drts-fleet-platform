import json
import hashlib
import io
import plistlib
import unittest
import zipfile
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError

import verify_delivery as delivery


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        project = "12345678-0000-0000-0000-000000000000"
        build = "87654321-0000-0000-0000-000000000000"
        self.config = '{"projectId": "' + project + '"}'
        self.page = f"https://expo.dev/accounts/test/projects/test/builds/{build}"
        self.source = "a" * 40
        self.result = {}
        info = {"CFBundleIdentifier": delivery.BUNDLE, "CFBundleVersion": "9",
                "CFBundleShortVersionString": "0.1.0", "MinimumOSVersion": "15.1"}
        manifest = {"items": [{"metadata": {"bundle-identifier": delivery.BUNDLE,
                                            "kind": "software", "title": "Passenger",
                                            "bundle-version": "1.0"},
                               "assets": [{"kind": "software-package",
                                           "url": "https://example.invalid/app.ipa"}]}]}
        self.profile = {"ProvisionedDevices": ["test-device"],
                        "ExpirationDate": datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(days=1),
                        "Entitlements": {"application-identifier": "TEST." + delivery.BUNDLE}}
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, "w") as app:
            app.writestr("Payload/App.app/Info.plist", plistlib.dumps(info))
            app.writestr("Payload/App.app/embedded.mobileprovision", b"test")
            app.writestr("Payload/App.app/main.jsbundle", b"bundle")
        ipa = stream.getvalue()
        self.responses = [plistlib.dumps(manifest), ipa]
        self.handoff = {"pageStatus": 200, "installClicked": True, "confirmClicked": True,
                        "iosManifestMatches": True}
        self.receipt = {
            "gitCommitHash": self.source, "platform": "IOS", "status": "FINISHED",
            "distribution": "INTERNAL", "isForIosSimulator": False, "buildProfile": "configured-preview",
            "appBuildVersion": "9", "appVersion": "0.1.0",
            "connectionReadback": {"verified": True, "bundle": {
                "bundleSha256": hashlib.sha256(b"bundle").hexdigest()}},
            "artifact": {"bytes": len(ipa), "sha256": hashlib.sha256(ipa).hexdigest()},
        }

    def check(self):
        browser = SimpleNamespace(returncode=0, stdout=json.dumps(self.handoff))
        profile = SimpleNamespace(stdout=plistlib.dumps(self.profile))
        with patch.object(delivery, "download", side_effect=self.responses), patch.object(
            delivery.subprocess, "run", side_effect=[browser, profile]
        ):
            delivery.verify(self.page, self.config, self.receipt, self.source, self.result)

    def test_no_install_button_or_wrong_manifest_destination_fails(self):
        for field in ("installClicked", "iosManifestMatches"):
            with self.subTest(field=field), patch.dict(self.handoff, {field: False}):
                with self.assertRaisesRegex(delivery.VerificationError, "install destination"):
                    self.check()
                self.assertEqual(self.result["stage"], "page")

    def test_incomplete_manifest_fails(self):
        original = self.responses[0]
        for field in ("kind", "title", "bundle-version", "bundle-identifier"):
            with self.subTest(field=field):
                manifest = plistlib.loads(original)
                del manifest["items"][0]["metadata"][field]
                self.responses[0] = plistlib.dumps(manifest)
                with self.assertRaisesRegex(delivery.VerificationError, "manifest"):
                    self.check()
                self.assertEqual(self.result["stage"], "manifest")

    def test_complete_download(self):
        self.check()
        self.assertEqual(self.result["stage"], "verified")
        self.assertNotIn("test-device", str(self.result))
        self.assertNotIn(self.page, str(self.result))

    def test_live_page_and_manifest_with_missing_ipa_fail(self):
        self.responses[1] = HTTPError("https://example.invalid", 404, "Not found", {}, None)
        with self.assertRaises(HTTPError):
            self.check()
        self.assertEqual(self.result["stage"], "ipa")
        self.assertEqual(self.result["installationPage"], 200)
        self.assertEqual(self.result["manifestStatus"], 200)

    def test_mismatched_package_fails(self):
        self.receipt["artifact"]["sha256"] = "0" * 64
        with self.assertRaisesRegex(delivery.VerificationError, "checksum"):
            self.check()

    def test_other_source_fails(self):
        self.receipt["gitCommitHash"] = "b" * 40
        with self.assertRaisesRegex(delivery.VerificationError, "Source"):
            self.check()

    def test_expired_profile_fails(self):
        self.profile["ExpirationDate"] = datetime(2000, 1, 1)
        with self.assertRaisesRegex(delivery.VerificationError, "Expired"):
            self.check()

    def test_unverified_connection_fails(self):
        self.receipt["connectionReadback"]["verified"] = False
        with self.assertRaisesRegex(delivery.VerificationError, "Connection"):
            self.check()


if __name__ == "__main__":
    unittest.main()
