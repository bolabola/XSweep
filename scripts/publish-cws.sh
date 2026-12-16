#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist"
ZIP_PATH="${DIST_DIR}/xsweep.zip"
PACKAGE_ONLY="${1:-}"

mkdir -p "${DIST_DIR}"
rm -f "${ZIP_PATH}"

cd "${ROOT_DIR}"
zip -r "${ZIP_PATH}" manifest.json background.js content.js views-interceptor.js icons/ -x "*.DS_Store"
echo "Packaged extension to ${ZIP_PATH}"

if [[ "${PACKAGE_ONLY}" == "--package-only" ]]; then
  exit 0
fi

: "${CWS_EXTENSION_ID:?Missing CWS_EXTENSION_ID}"
: "${CWS_CLIENT_ID:?Missing CWS_CLIENT_ID}"
: "${CWS_CLIENT_SECRET:?Missing CWS_CLIENT_SECRET}"
: "${CWS_REFRESH_TOKEN:?Missing CWS_REFRESH_TOKEN}"

echo "Requesting OAuth2 access token..."
TOKEN_JSON="$(curl -fsSL -X POST "https://oauth2.googleapis.com/token" \
  -d "client_id=${CWS_CLIENT_ID}" \
  -d "client_secret=${CWS_CLIENT_SECRET}" \
  -d "refresh_token=${CWS_REFRESH_TOKEN}" \
  -d "grant_type=refresh_token")"

ACCESS_TOKEN="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])' <<< "${TOKEN_JSON}")"

echo "Uploading package to Chrome Web Store (item: ${CWS_EXTENSION_ID})..."
UPLOAD_JSON="$(curl -fsSL -X PUT \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H "x-goog-api-version: 2" \
  -T "${ZIP_PATH}" \
  "https://www.googleapis.com/upload/chromewebstore/v1.1/items/${CWS_EXTENSION_ID}")"

echo "Upload response: ${UPLOAD_JSON}"
python3 -c '
import json, sys
data = json.load(sys.stdin)
state = data.get("uploadState")
if state != "SUCCESS":
    sys.exit(f"Upload failed: {data}")
' <<< "${UPLOAD_JSON}"

echo "Publishing item to Chrome Web Store..."
PUBLISH_JSON="$(curl -fsSL -X POST \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H "x-goog-api-version: 2" \
  -H "Content-Length: 0" \
  "https://www.googleapis.com/chromewebstore/v1.1/items/${CWS_EXTENSION_ID}/publish")"

echo "Publish response: ${PUBLISH_JSON}"
python3 -c '
import json, sys
data = json.load(sys.stdin)
status = data.get("status", [])
if not any(s in ("OK", "PUBLISHED_WITH_FRICTION_WARNING") for s in status):
    sys.exit(f"Publish failed: {data}")
' <<< "${PUBLISH_JSON}"

echo "Successfully uploaded and published XSweep to Chrome Web Store."
