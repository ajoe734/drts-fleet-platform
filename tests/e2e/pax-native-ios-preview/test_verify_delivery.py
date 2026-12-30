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
        manifest = {"items": [{"metadata": {"bundle-identifier": delivery.BUNDLE},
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
        self.responses = [build.encode(), plistlib.dumps(manifest), ipa]
        self.receipt = {
            "gitCommitHash": self.source, "platform": "IOS", "status": "FINISHED",
            "distribution": "INTERNAL", "isForIosSimulator": False, "buildProfile": "configured-preview",
            "appBuildVersion": "9", "appVersion": "0.1.0",
            "connectionReadback": {"verified": True, "bundle": {
                "bundleSha256": hashlib.sha256(b"bundle").hexdigest()}},
            "artifact": {"bytes": len(ipa), "sha256": hashlib.sha256(ipa).hexdigest()},
        }

    def check(self):
        with patch.object(delivery, "download", side_effect=self.responses), patch.object(
            delivery.subprocess, "run", return_value=SimpleNamespace(stdout=plistlib.dumps(self.profile))
        ):
            delivery.verify(self.page, self.config, self.receipt, self.source, self.result)

    def test_complete_download(self):
        self.check()
        self.assertEqual(self.result["stage"], "verified")
        self.assertNotIn("test-device", str(self.result))
        self.assertNotIn(self.page, str(self.result))

    def test_live_page_and_manifest_with_missing_ipa_fail(self):
        self.responses[2] = HTTPError("https://example.invalid", 404, "Not found", {}, None)
        with self.assertRaises(HTTPError):
            self.check()
        self.assertEqual(self.result, {"stage": "ipa", "installationPage": 200, "manifestStatus": 200})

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
