#!/usr/bin/env python3
"""Check the entire iPhone install path. Never print private URLs or device IDs."""
import argparse
import hashlib
import io
import json
import plistlib
import re
import subprocess
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

BUNDLE = "com.cctechsupport.drts.passenger"
UUID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"


class VerificationError(Exception):
    """Only fixed strings without input values may be included in this message."""


def require(condition, message):
    if not condition:
        raise VerificationError(message)


def download(url, limit):
    require(urlsplit(url).scheme == "https", "HTTPS required")
    request = Request(url, headers={"User-Agent": "itunesstored/1.0 iOS/18.5"})
    with urlopen(request, timeout=45) as response:
        require(response.status == 200 and urlsplit(response.url).scheme == "https",
                "Expected a complete HTTPS response")
        data = response.read(limit + 1)
        require(0 < len(data) <= limit, "Unexpected response size")
        return data


def check_ipa(data, receipt, result):
    require(len(data) == receipt["artifact"]["bytes"], "IPA length mismatch")
    digest = hashlib.sha256(data).hexdigest()
    require(digest == receipt["artifact"]["sha256"], "IPA checksum mismatch")
    result.update(archiveBytes=len(data), archiveSha256=digest)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        info_path, = [p for p in archive.namelist()
                      if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", p)]
        info = plistlib.loads(archive.read(info_path))
        require(info["CFBundleIdentifier"] == BUNDLE, "Wrong application")
        require(str(info["CFBundleVersion"]) == str(receipt["appBuildVersion"])
                and info["CFBundleShortVersionString"] == receipt["appVersion"],
                "Wrong application version")
        root = info_path.removesuffix("Info.plist")
        bundle_sha = hashlib.sha256(archive.read(root + "main.jsbundle")).hexdigest()
        require(receipt["connectionReadback"]["bundle"]["bundleSha256"] == bundle_sha,
                "Connection check is for another bundle")
        profile_bytes = archive.read(root + "embedded.mobileprovision")
        profile = plistlib.loads(subprocess.run(
            ["openssl", "cms", "-verify", "-inform", "DER", "-noverify"],
            input=profile_bytes, capture_output=True, timeout=20, check=True,
        ).stdout)
        # This checks the CMS payload. Apple code signing is checked separately on macOS.
        expiry = profile["ExpirationDate"].replace(tzinfo=timezone.utc)
        require(expiry > datetime.now(timezone.utc), "Expired provisioning profile")
        require(bool(profile.get("ProvisionedDevices")), "No registered devices")
        require(profile["Entitlements"]["application-identifier"].endswith("." + BUNDLE),
                "Wrong provisioning profile")
        result.update(version=info["CFBundleShortVersionString"], build=str(info["CFBundleVersion"]),
                      minimumIOS=info["MinimumOSVersion"], profileExpires=expiry.isoformat(),
                      hasRegisteredDevices=True, bundleSha256=bundle_sha)


def confirm_install(page, manifest):
    run = subprocess.run(
        ["node", str(Path(__file__).with_name("verify_install_page.mjs"))],
        input=json.dumps({"pageURL": page, "expected": manifest}),
        text=True, capture_output=True, timeout=95,
    )
    require(run.returncode == 0, "Installation button or iOS handoff unavailable")
    result = json.loads(run.stdout)
    require(result.get("pageStatus") == 200 and result.get("installClicked") is True
            and result.get("iosManifestMatches") is True, "Unexpected install destination")
    return result


def verify(page, config, receipt, source, result):
    result["stage"] = "receipt"
    require(re.fullmatch(r"[0-9a-f]{40}", source) and receipt["gitCommitHash"] == source,
            "Source does not match the signed receipt")
    require(receipt["platform"] == "IOS" and receipt["status"] == "FINISHED"
            and receipt["distribution"] == "INTERNAL" and receipt["isForIosSimulator"] is False
            and receipt["buildProfile"] == "configured-preview", "Wrong build profile")
    require(receipt["connectionReadback"]["verified"] is True, "Connection check required")
    result["stage"] = "page"
    build = re.fullmatch(r"https://expo\.dev/accounts/[^/?#]+/projects/[^/?#]+/builds/(" + UUID + ")", page)
    require(build, "Invalid installation page")
    project = re.search(r'"projectId":\s*"(' + UUID + ')"', config)
    require(project, "Missing EAS project ID")
    url = f"https://api.expo.dev/v2/projects/{project[1]}/builds/{build[1]}/manifest.plist"
    handoff = confirm_install(page, url)
    result.update(installationPage=handoff["pageStatus"], installClicked=True,
                  confirmClicked=bool(handoff.get("confirmClicked")), iosManifestMatches=True)
    result["stage"] = "manifest"
    item, = plistlib.loads(download(url, 1024 * 1024))["items"]
    metadata = item["metadata"]
    require(metadata.get("bundle-identifier") == BUNDLE and metadata.get("kind") == "software",
            "Wrong manifest")
    # EAS can supply a generic manifest version. Check the build identity in the IPA.
    for field in ("title", "bundle-version"):
        require(isinstance(metadata.get(field), str) and metadata[field].strip(),
                "Incomplete manifest metadata")
    result["manifestStatus"] = 200
    uri, = [a["url"] for a in item["assets"] if a["kind"] == "software-package"]
    result["stage"] = "ipa"
    size = receipt["artifact"]["bytes"]
    require(0 < size <= 200 * 1024 * 1024, "Unexpected receipt size")
    data = download(uri, size)
    result["ipaStatus"] = 200
    check_ipa(data, receipt, result)
    result["stage"] = "verified"
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--page-file", type=Path, required=True)
    parser.add_argument("--receipt-dir", type=Path, required=True)
    parser.add_argument("--source", required=True)
    args = parser.parse_args()
    result = {"checkedAt": datetime.now(timezone.utc).isoformat(),
              "environment": "EAS iOS configured-preview", "stage": "inputs"}
    try:
        receipt = json.loads((args.receipt_dir / "passenger-eas-build-receipt.json").read_text())
        config = (args.receipt_dir / "passenger-eas-config.log").read_text()
        if re.fullmatch(r"[0-9a-f]{40}", args.source):
            result["source"] = args.source
        verify(args.page_file.read_text().strip(), config, receipt, args.source, result)
    except HTTPError as error:
        result["httpError"] = error.code
    except VerificationError as error:
        result["failure"] = str(error)
    except Exception as error:
        result["failure"] = type(error).__name__
    print(json.dumps(result, indent=2))
    return 0 if result["stage"] == "verified" else 1


if __name__ == "__main__":
    sys.exit(main())
