#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist"
ZIP_PATH="${DIST_DIR}/xsweep.zip"
MODE="${1:-}"

verify_zip() {
  local zip_path="${1}"
  python3 - "${zip_path}" <<'PY'
import json, sys, zipfile

zip_path = sys.argv[1]
with zipfile.ZipFile(zip_path, "r") as zf:
    names = set(zf.namelist())
    if "manifest.json" not in names:
        sys.exit("Package verification failed: manifest.json missing from zip")
    manifest = json.loads(zf.read("manifest.json").decode("utf-8"))

required = []
sw = (manifest.get("background") or {}).get("service_worker")
if sw:
    required.append(sw)

for cs in manifest.get("content_scripts") or []:
    for js in cs.get("js") or []:
        required.append(js)

for icon_path in (manifest.get("icons") or {}).values():
    required.append(icon_path)

missing = [p for p in dict.fromkeys(required) if p not in names]
if missing:
    sys.exit(f"Package verification failed: missing files in {zip_path}: {', '.join(missing)}")

print(f"Verified {len(required)} manifest-referenced files in {zip_path}.")
PY
}

package_extension() {
  mkdir -p "${DIST_DIR}"
  rm -f "${ZIP_PATH}"

  (
    cd "${ROOT_DIR}"
    zip -r "${ZIP_PATH}" manifest.json background.js content.js views-interceptor.js icons/ -x "*.DS_Store"
  )
  echo "Packaged extension to ${ZIP_PATH}"
  verify_zip "${ZIP_PATH}"
}

if [[ "${MODE}" == "--publish-only" && -f "${ZIP_PATH}" ]]; then
  echo "Reusing existing package ${ZIP_PATH}"
  verify_zip "${ZIP_PATH}"
else
  package_extension
fi

if [[ "${MODE}" == "--package-only" ]]; then
  exit 0
fi

: "${CWS_PUBLISHER_ID:?Missing CWS_PUBLISHER_ID}"
: "${CWS_EXTENSION_ID:?Missing CWS_EXTENSION_ID}"
: "${CWS_SERVICE_ACCOUNT_JSON:?Missing CWS_SERVICE_ACCOUNT_JSON}"

EXPECTED_CWS_EXTENSION_ID="eoepleehlnfjicgkhgipfpbkjdaenpio"
if [[ "${CWS_EXTENSION_ID}" != "${EXPECTED_CWS_EXTENSION_ID}" ]]; then
  echo "Refusing to publish: CWS_EXTENSION_ID does not match XSweep's Chrome Web Store ID (${EXPECTED_CWS_EXTENSION_ID})." >&2
  echo "Please check this repository's CWS_EXTENSION_ID secret to prevent overwriting another extension." >&2
  exit 1
fi

get_service_account_token() {
  local sa_json="${1}"
  local jwt
  jwt="$(CWS_SA_JSON_INPUT="${sa_json}" python3 <<'PY'
import base64, json, os, subprocess, tempfile, time

raw = os.environ["CWS_SA_JSON_INPUT"]
data = json.loads(open(raw, "r", encoding="utf-8").read() if os.path.isfile(raw) else raw)

fd, key_path = tempfile.mkstemp(prefix="xsweep_cws_", suffix=".pem")
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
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
finally:
    try:
        os.unlink(key_path)
    except OSError:
        pass
PY
)"

  local token_json
  token_json="$(printf 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=%s' "${jwt}" \
    | curl -fsSL -X POST "https://oauth2.googleapis.com/token" \
      -H "Content-Type: application/x-www-form-urlencoded" \
      --data-binary @-)"

  python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])' <<< "${token_json}"
}

curl_api() {
  local tmp_out http_code
  tmp_out="$(mktemp)"
  http_code="$(curl -sSL -o "${tmp_out}" -w "%{http_code}" "$@")"
  local body
  body="$(cat "${tmp_out}")"
  rm -f "${tmp_out}"
  if [[ ! "${http_code}" =~ ^2[0-9][0-9]$ ]]; then
    echo "HTTP ${http_code} error response: ${body}" >&2
    return 1
  fi
  printf '%s' "${body}"
}

echo "Requesting access token via Service Account..."
ACCESS_TOKEN="$(get_service_account_token "${CWS_SERVICE_ACCOUNT_JSON}")"

echo "Uploading package via Chrome Web Store API v2 (publisher: ${CWS_PUBLISHER_ID}, item: ${CWS_EXTENSION_ID})..."
UPLOAD_JSON="$(curl_api -X POST \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H "Content-Type: application/zip" \
  --data-binary @"${ZIP_PATH}" \
  "https://chromewebstore.googleapis.com/upload/v2/publishers/${CWS_PUBLISHER_ID}/items/${CWS_EXTENSION_ID}:upload")"

echo "Upload response: ${UPLOAD_JSON}"
UPLOAD_STATE="$(python3 -c '
import json, sys
data = json.load(sys.stdin)
state = data.get("uploadState", "")
if state not in ("SUCCEEDED", "IN_PROGRESS", "SUCCESS"):
    sys.exit(f"Upload failed: {data}")
print(state)
' <<< "${UPLOAD_JSON}")"

if [[ "${UPLOAD_STATE}" == "IN_PROGRESS" ]]; then
  echo "Upload is IN_PROGRESS; polling fetchStatus..."
  STATUS_URL="https://chromewebstore.googleapis.com/v2/publishers/${CWS_PUBLISHER_ID}/items/${CWS_EXTENSION_ID}:fetchStatus"
  MAX_POLLS=12
  POLL_SLEEP=5
  POLL_SUCCEEDED=0

  for ((i = 1; i <= MAX_POLLS; i++)); do
    sleep "${POLL_SLEEP}"
    STATUS_JSON="$(curl_api -X GET \
      -H "Authorization: Bearer ${ACCESS_TOKEN}" \
      "${STATUS_URL}")"
    ASYNC_STATE="$(python3 -c '
import json, sys
data = json.load(sys.stdin)
state = data.get("lastAsyncUploadState") or data.get("uploadState") or ""
print(state)
' <<< "${STATUS_JSON}")"
    echo "Poll ${i}/${MAX_POLLS}: lastAsyncUploadState=${ASYNC_STATE}"

    if [[ "${ASYNC_STATE}" == "SUCCEEDED" || "${ASYNC_STATE}" == "SUCCESS" ]]; then
      POLL_SUCCEEDED=1
      break
    fi
    if [[ "${ASYNC_STATE}" == "FAILED" || "${ASYNC_STATE}" == "NOT_FOUND" ]]; then
      echo "Async upload failed: ${STATUS_JSON}" >&2
      exit 1
    fi
  done

  if [[ "${POLL_SUCCEEDED}" -ne 1 ]]; then
    echo "Timed out waiting for async upload to succeed." >&2
    exit 1
  fi
fi

echo "Publishing item via Chrome Web Store API v2..."
PUBLISH_JSON="$(curl_api -X POST \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"publishType":"DEFAULT_PUBLISH"}' \
  "https://chromewebstore.googleapis.com/v2/publishers/${CWS_PUBLISHER_ID}/items/${CWS_EXTENSION_ID}:publish")"

echo "Publish response: ${PUBLISH_JSON}"
echo "Successfully uploaded and submitted XSweep to Chrome Web Store (v2)."
