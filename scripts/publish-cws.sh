#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist"
ZIP_PATH="${DIST_DIR}/xsweep.zip"
PACKAGE_ONLY="${1:-}"

mkdir -p "${DIST_DIR}"
rm -f "${ZIP_PATH}"

cd "${ROOT_DIR}"
zip -r "${ZIP_PATH}" manifest.json background.js content.js icons/ -x "*.DS_Store"
echo "Packaged extension to ${ZIP_PATH}"

if [[ "${PACKAGE_ONLY}" == "--package-only" ]]; then
  exit 0
fi

: "${CWS_PUBLISHER_ID:?Missing CWS_PUBLISHER_ID}"
: "${CWS_EXTENSION_ID:?Missing CWS_EXTENSION_ID}"
: "${CWS_SERVICE_ACCOUNT_JSON:?Missing CWS_SERVICE_ACCOUNT_JSON}"

get_service_account_token() {
  local sa_json="${1}"
  local tmp_key
  tmp_key="$(mktemp)"
  trap 'rm -f "${tmp_key}"' RETURN

  local jwt
  jwt="$(python3 - "${sa_json}" "${tmp_key}" <<'PY'
import base64, json, os, subprocess, sys, time

raw = sys.argv[1]
key_path = sys.argv[2]
data = json.loads(open(raw, "r", encoding="utf-8").read() if os.path.isfile(raw) else raw)

with open(key_path, "w", encoding="utf-8") as f:
    f.write(data["private_key"])

def b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")

now = int(time.time())
header = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
claims = b64url(json.dumps({
    "iss": data["client_email"],
    "scope": "https://www.googleapis.com/auth/chromewebstore",
    "aud": "https://oauth2.googleapis.com/token",
    "iat": now,
    "exp": now + 3600,
}, separators=(",", ":")).encode())

signing_input = f"{header}.{claims}".encode("ascii")
sig = subprocess.check_output(["openssl", "dgst", "-sha256", "-sign", key_path], input=signing_input)
print(f"{header}.{claims}.{b64url(sig)}")
PY
)"

  local token_json
  token_json="$(curl -fsSL -X POST "https://oauth2.googleapis.com/token" \
    -d "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer" \
    -d "assertion=${jwt}")"

  python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])' <<< "${token_json}"
}

echo "Requesting access token via Service Account..."
ACCESS_TOKEN="$(get_service_account_token "${CWS_SERVICE_ACCOUNT_JSON}")"

echo "Uploading package via Chrome Web Store API v2 (publisher: ${CWS_PUBLISHER_ID}, item: ${CWS_EXTENSION_ID})..."
UPLOAD_JSON="$(curl -fsSL -X POST \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H "Content-Type: application/zip" \
  --data-binary @"${ZIP_PATH}" \
  "https://chromewebstore.googleapis.com/upload/v2/publishers/${CWS_PUBLISHER_ID}/items/${CWS_EXTENSION_ID}:upload")"

echo "Upload response: ${UPLOAD_JSON}"
python3 -c '
import json, sys
data = json.load(sys.stdin)
state = data.get("uploadState")
if state not in ("SUCCEEDED", "IN_PROGRESS", "SUCCESS"):
    sys.exit(f"Upload failed: {data}")
' <<< "${UPLOAD_JSON}"

echo "Publishing item via Chrome Web Store API v2..."
PUBLISH_JSON="$(curl -fsSL -X POST \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{}' \
  "https://chromewebstore.googleapis.com/v2/publishers/${CWS_PUBLISHER_ID}/items/${CWS_EXTENSION_ID}:publish")"

echo "Publish response: ${PUBLISH_JSON}"
echo "Successfully uploaded and submitted XSweep to Chrome Web Store (v2)."
