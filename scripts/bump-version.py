#!/usr/bin/env python3
"""Smartly bump manifest.json version against Chrome Web Store's current version.

Behavior:
- Supports Chrome Web Store API v2 Service Account auth
  (CWS_PUBLISHER_ID, CWS_EXTENSION_ID, CWS_SERVICE_ACCOUNT_JSON) via :fetchStatus.
- Falls back to legacy v1.1 OAuth refresh-token auth
  (CWS_EXTENSION_ID, CWS_CLIENT_ID, CWS_CLIENT_SECRET, CWS_REFRESH_TOKEN) if configured.
- If local manifest.json version is already greater than crxVersion, keeps local version as-is.
- Otherwise, bumps crxVersion's last segment by +1 (for 1-2 segment versions, appends .1/.0.1),
  writes it back to manifest.json, and reports bumped=true.
- Emits `bumped` and `version` to GITHUB_OUTPUT when running in GitHub Actions.
"""

from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
MANIFEST_PATH = ROOT_DIR / "manifest.json"
VERSION_PATTERN = re.compile(r'("version"\s*:\s*")([^"]+)(")')
EXPECTED_CWS_EXTENSION_ID = "eoepleehlnfjicgkhgipfpbkjdaenpio"


def parse_version(version: str) -> tuple[int, int, int, int]:
    parts = [int(p) for p in version.strip().split(".")]
    if not (1 <= len(parts) <= 4) or any(p < 0 or p > 65535 for p in parts):
        raise ValueError(f"Invalid Chrome extension version: {version!r}")
    return tuple(parts + [0] * (4 - len(parts)))  # type: ignore[return-value]


def bump_patch(version: str) -> str:
    parts = [int(p) for p in version.strip().split(".")]
    if not (1 <= len(parts) <= 4):
        raise ValueError(f"Invalid Chrome extension version: {version!r}")

    if len(parts) == 1:
        parts = [parts[0], 0, 1]
    elif len(parts) == 2:
        parts = [parts[0], parts[1], 1]
    else:
        idx = len(parts) - 1
        while idx >= 0:
            if parts[idx] < 65535:
                parts[idx] += 1
                break
            parts[idx] = 0
            idx -= 1
        else:
            raise ValueError(f"Cannot bump version further: {version!r}")

    return ".".join(str(p) for p in parts)


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def get_service_account_token(sa_json_input: str) -> str:
    raw = (
        Path(sa_json_input).read_text(encoding="utf-8")
        if os.path.isfile(sa_json_input)
        else sa_json_input
    )
    sa_data = json.loads(raw)

    fd, key_path = tempfile.mkstemp(prefix="xsweep_cws_", suffix=".pem")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(sa_data["private_key"])

        now = int(time.time())
        header = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
        claims = b64url(
            json.dumps(
                {
                    "iss": sa_data["client_email"],
                    "scope": "https://www.googleapis.com/auth/chromewebstore",
                    "aud": "https://oauth2.googleapis.com/token",
                    "iat": now,
                    "exp": now + 3600,
                },
                separators=(",", ":"),
            ).encode()
        )
        signing_input = f"{header}.{claims}".encode("ascii")
        sig = subprocess.check_output(
            ["openssl", "dgst", "-sha256", "-sign", key_path],
            input=signing_input,
        )
        jwt = f"{header}.{claims}.{b64url(sig)}"
    finally:
        try:
            os.unlink(key_path)
        except OSError:
            pass

    payload = urllib.parse.urlencode(
        {
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": jwt,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        "https://oauth2.googleapis.com/token",
        data=payload,
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data["access_token"]


def get_access_token(client_id: str, client_secret: str, refresh_token: str) -> str:
    payload = urllib.parse.urlencode(
        {
            "client_id": client_id,
            "client_secret": client_secret,
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        "https://oauth2.googleapis.com/token",
        data=payload,
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data["access_token"]


def extract_v2_crx_version(data: dict) -> str | None:
    if data.get("crxVersion"):
        return str(data["crxVersion"]).strip()
    candidates: list[str] = []
    for key in ("submittedItemRevisionStatus", "publishedItemRevisionStatus"):
        rev = data.get(key)
        if not isinstance(rev, dict):
            continue
        if rev.get("crxVersion"):
            candidates.append(str(rev["crxVersion"]).strip())
        for ch in rev.get("distributionChannels") or []:
            if isinstance(ch, dict) and ch.get("crxVersion"):
                candidates.append(str(ch["crxVersion"]).strip())
    if not candidates:
        return None
    return max(candidates, key=parse_version)


def get_cws_version_v2(publisher_id: str, extension_id: str, access_token: str) -> str | None:
    url = (
        f"https://chromewebstore.googleapis.com/v2/publishers/{publisher_id}"
        f"/items/{extension_id}:fetchStatus"
    )
    req = urllib.request.Request(
        url,
        headers={"Authorization": f"Bearer {access_token}"},
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return extract_v2_crx_version(data)


def get_cws_version(extension_id: str, access_token: str) -> str | None:
    url = f"https://www.googleapis.com/chromewebstore/v1.1/items/{extension_id}?projection=DRAFT"
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {access_token}",
            "x-goog-api-version": "2",
        },
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    crx_version = data.get("crxVersion")
    return str(crx_version).strip() if crx_version else None


def write_github_output(bumped: bool, version: str) -> None:
    output_path = os.environ.get("GITHUB_OUTPUT")
    if not output_path:
        return
    with open(output_path, "a", encoding="utf-8") as fh:
        fh.write(f"bumped={'true' if bumped else 'false'}\n")
        fh.write(f"version={version}\n")


def update_manifest_version(manifest_path: Path, new_version: str) -> None:
    raw = manifest_path.read_text(encoding="utf-8")
    updated, count = VERSION_PATTERN.subn(rf"\g<1>{new_version}\g<3>", raw, count=1)
    if count != 1:
        raise RuntimeError(f"Failed to locate version field in {manifest_path}")
    parsed = json.loads(updated)
    if parsed.get("version") != new_version:
        raise RuntimeError("Updated manifest JSON failed version verification")
    manifest_path.write_text(updated, encoding="utf-8")


def main() -> int:
    manifest_data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    local_version = str(manifest_data["version"]).strip()

    publisher_id = os.environ.get("CWS_PUBLISHER_ID", "").strip()
    ext_id = os.environ.get("CWS_EXTENSION_ID", "").strip()
    sa_json = os.environ.get("CWS_SERVICE_ACCOUNT_JSON", "").strip()
    client_id = os.environ.get("CWS_CLIENT_ID", "").strip()
    client_secret = os.environ.get("CWS_CLIENT_SECRET", "").strip()
    refresh_token = os.environ.get("CWS_REFRESH_TOKEN", "").strip()

    if ext_id and ext_id != EXPECTED_CWS_EXTENSION_ID:
        print(
            f"Refusing to query Chrome Web Store: CWS_EXTENSION_ID does not match "
            f"XSweep's expected ID ({EXPECTED_CWS_EXTENSION_ID}). "
            f"Please check this repository's CWS_EXTENSION_ID secret.",
            file=sys.stderr,
        )
        return 1

    has_v2 = all([publisher_id, ext_id, sa_json])
    has_v1 = all([ext_id, client_id, client_secret, refresh_token])

    if not has_v2 and not has_v1:
        print(f"CWS credentials not fully set; keeping local version {local_version}.")
        write_github_output(False, local_version)
        return 0

    try:
        if has_v2:
            access_token = get_service_account_token(sa_json)
            store_version = get_cws_version_v2(publisher_id, ext_id, access_token)
        else:
            access_token = get_access_token(client_id, client_secret, refresh_token)
            store_version = get_cws_version(ext_id, access_token)
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        print(f"Failed to query Chrome Web Store version: HTTP {exc.code} {body}", file=sys.stderr)
        return 1

    if not store_version:
        print(f"No existing version found on Chrome Web Store; keeping local version {local_version}.")
        write_github_output(False, local_version)
        return 0

    if parse_version(local_version) > parse_version(store_version):
        print(
            f"Local version ({local_version}) is already newer than Chrome Web Store "
            f"version ({store_version}); keeping {local_version}."
        )
        write_github_output(False, local_version)
        return 0

    new_version = bump_patch(store_version)
    update_manifest_version(MANIFEST_PATH, new_version)
    print(
        f"Local version ({local_version}) <= Chrome Web Store version ({store_version}); "
        f"bumped manifest.json to {new_version}."
    )
    write_github_output(True, new_version)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
