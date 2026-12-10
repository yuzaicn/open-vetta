#!/usr/bin/env bash
set -euo pipefail

# Sync local /Applications/Vetta.app to the latest macOS ARM64 release published by the fork.
REPO="${VETTA_FORK_REPO:-yuzaicn/open-vetta}"
INSTALL_DIR="${VETTA_INSTALL_DIR:-/Applications}"
APP_NAME="Vetta.app"
APP_PATH="${INSTALL_DIR}/${APP_NAME}"
BACKUP_DIR="${VETTA_BACKUP_DIR:-${HOME}/.vetta/app-backups}"
FORCE=0
SKIP_BACKUP=0
TARGET_TAG=""

while [[ $# -gt 0 ]]; do
	case "$1" in
		--repo) REPO="$2"; shift 2 ;;
		--tag) TARGET_TAG="$2"; shift 2 ;;
		--force) FORCE=1; shift ;;
		--no-backup) SKIP_BACKUP=1; shift ;;
		-h|--help)
			cat <<'EOF'
Usage: update-local-from-fork.sh [--repo owner/repo] [--tag v0.6.47] [--force] [--no-backup]

Downloads the latest (or specified) macOS ARM64 zip + latest-mac.yml from the fork GitHub Release,
verifies SHA-512, verifies embedded app-update.yml points to the fork, backs up the existing app
(unless --no-backup), installs into /Applications/Vetta.app, and clears macOS quarantine.
EOF
			exit 0
			;;
		*) echo "Unknown option: $1" >&2; exit 1 ;;
	esac
done

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
	echo "This script targets macOS arm64 (Apple Silicon)." >&2
	exit 1
fi

AUTH_HEADER=()
if [[ -n "${GH_TOKEN:-}" ]]; then
	AUTH_HEADER=(-H "Authorization: Bearer ${GH_TOKEN}")
elif command -v gh >/dev/null 2>&1; then
	if TOKEN="$(env -u GH_TOKEN -u GITHUB_TOKEN gh auth token 2>/dev/null)"; then
		AUTH_HEADER=(-H "Authorization: Bearer ${TOKEN}")
	fi
fi

API_URL="https://api.github.com/repos/${REPO}/releases/latest"
if [[ -n "${TARGET_TAG}" ]]; then
	API_URL="https://api.github.com/repos/${REPO}/releases/tags/${TARGET_TAG}"
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/vetta-fork-update.XXXXXX")"
trap 'rm -rf "${WORK_DIR}"' EXIT

RELEASE_JSON="${WORK_DIR}/release.json"
curl -fsSL --http1.1 \
	-H "Accept: application/vnd.github+json" \
	"${AUTH_HEADER[@]}" \
	"${API_URL}" \
	-o "${RELEASE_JSON}"

eval "$(python3 - "${RELEASE_JSON}" <<'PY'
import json, shlex, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
tag = data["tag_name"]
version = tag.lstrip("v")
assets = {a["name"]: a["browser_download_url"] for a in data.get("assets", [])}
yml_url = assets.get("latest-mac.yml", "")
zip_candidates = [name for name in assets if name.endswith(".zip") and "arm64" in name]
if not zip_candidates:
    zip_candidates = [name for name in assets if name.endswith(".zip")]
if not zip_candidates:
    raise SystemExit("No macOS .zip asset found in release " + tag)
zip_name = sorted(zip_candidates)[0]
print(f"RELEASE_TAG={shlex.quote(tag)}")
print(f"RELEASE_VERSION={shlex.quote(version)}")
print(f"ZIP_NAME={shlex.quote(zip_name)}")
print(f"ZIP_URL={shlex.quote(assets[zip_name])}")
print(f"YML_URL={shlex.quote(yml_url)}")
PY
)"

CURRENT_VERSION="none"
CURRENT_OWNER=""
if [[ -f "${APP_PATH}/Contents/Info.plist" ]]; then
	CURRENT_VERSION="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "${APP_PATH}/Contents/Info.plist" 2>/dev/null || echo "unknown")"
fi
if [[ -f "${APP_PATH}/Contents/Resources/app-update.yml" ]]; then
	CURRENT_OWNER="$(awk -F': *' '$1=="owner"{print $2}' "${APP_PATH}/Contents/Resources/app-update.yml" 2>/dev/null || true)"
fi

EXPECTED_OWNER="${REPO%%/*}"
EXPECTED_REPO="${REPO#*/}"

echo "Local:  ${CURRENT_VERSION} (owner=${CURRENT_OWNER:-unknown})"
echo "Remote: ${RELEASE_VERSION} (${REPO} @ ${RELEASE_TAG})"

if [[ "${FORCE}" -eq 0 && "${CURRENT_VERSION}" == "${RELEASE_VERSION}" && "${CURRENT_OWNER}" == "${EXPECTED_OWNER}" ]]; then
	echo "Already up to date with ${REPO} ${RELEASE_TAG}."
	exit 0
fi

ZIP_FILE="${WORK_DIR}/${ZIP_NAME}"
echo "Downloading ${ZIP_NAME} ..."
curl -fsSL --http1.1 "${AUTH_HEADER[@]}" "${ZIP_URL}" -o "${ZIP_FILE}"

if [[ -n "${YML_URL}" ]]; then
	YML_FILE="${WORK_DIR}/latest-mac.yml"
	curl -fsSL --http1.1 "${AUTH_HEADER[@]}" "${YML_URL}" -o "${YML_FILE}"
	python3 - "${YML_FILE}" "${ZIP_NAME}" "${ZIP_FILE}" <<'PY'
import base64, hashlib, re, sys
yml_text = open(sys.argv[1], encoding="utf-8").read()
zip_name, zip_path = sys.argv[2], sys.argv[3]
# Match url entry followed by sha512 in electron-builder latest-mac.yml
pattern = re.compile(r"-\s+url:\s*(\S+)\s*\n\s*sha512:\s*(\S+)", re.MULTILINE)
expected = None
for url, digest in pattern.findall(yml_text):
    if url == zip_name or url.endswith("/" + zip_name):
        expected = digest
        break
if not expected:
    raise SystemExit(f"Could not find sha512 for {zip_name} in latest-mac.yml")
h = hashlib.sha512()
with open(zip_path, "rb") as f:
    for chunk in iter(lambda: f.read(1024 * 1024), b""):
        h.update(chunk)
actual = base64.b64encode(h.digest()).decode("ascii")
if actual != expected:
    raise SystemExit(f"SHA-512 mismatch for {zip_name}: expected {expected}, got {actual}")
print(f"SHA-512 verified: {actual[:16]}...")
PY
fi

EXTRACT_DIR="${WORK_DIR}/extracted"
mkdir -p "${EXTRACT_DIR}"
ditto -xk "${ZIP_FILE}" "${EXTRACT_DIR}"

NEW_APP="${EXTRACT_DIR}/${APP_NAME}"
if [[ ! -d "${NEW_APP}" ]]; then
	echo "Extracted archive does not contain ${APP_NAME}." >&2
	exit 1
fi

NEW_VERSION="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "${NEW_APP}/Contents/Info.plist")"
NEW_UPDATE_YML="${NEW_APP}/Contents/Resources/app-update.yml"
if [[ "${NEW_VERSION}" != "${RELEASE_VERSION}" ]]; then
	echo "Version mismatch inside app bundle: expected ${RELEASE_VERSION}, got ${NEW_VERSION}." >&2
	exit 1
fi
grep -Eq "^owner:[[:space:]]*${EXPECTED_OWNER}$" "${NEW_UPDATE_YML}" || {
	echo "Embedded app-update.yml owner does not match ${EXPECTED_OWNER}." >&2
	exit 1
}
grep -Eq "^repo:[[:space:]]*${EXPECTED_REPO}$" "${NEW_UPDATE_YML}" || {
	echo "Embedded app-update.yml repo does not match ${EXPECTED_REPO}." >&2
	exit 1
}

if [[ "${SKIP_BACKUP}" -eq 0 && -d "${APP_PATH}" ]]; then
	mkdir -p "${BACKUP_DIR}"
	BACKUP_PATH="${BACKUP_DIR}/Vetta-${CURRENT_VERSION}-$(date +%Y%m%d-%H%M%S).app"
	echo "Backing up existing app to ${BACKUP_PATH} ..."
	cp -cR "${APP_PATH}" "${BACKUP_PATH}" 2>/dev/null || ditto "${APP_PATH}" "${BACKUP_PATH}"
fi

STAGE_APP="${INSTALL_DIR}/.${APP_NAME}.staging.$$"
PREV_APP="${INSTALL_DIR}/.${APP_NAME}.previous.$$"
rm -rf "${STAGE_APP}" "${PREV_APP}"
ditto "${NEW_APP}" "${STAGE_APP}"
xattr -dr com.apple.quarantine "${STAGE_APP}" 2>/dev/null || true

if [[ -d "${APP_PATH}" ]]; then
	mv "${APP_PATH}" "${PREV_APP}"
fi
if mv "${STAGE_APP}" "${APP_PATH}"; then
	rm -rf "${PREV_APP}"
else
	if [[ -d "${PREV_APP}" ]]; then
		mv "${PREV_APP}" "${APP_PATH}" || true
	fi
	rm -rf "${STAGE_APP}"
	echo "Failed to swap ${APP_PATH}." >&2
	exit 1
fi

echo "Installed ${APP_PATH} ${NEW_VERSION} (update feed: ${REPO})."
echo "Quit and reopen Vetta to run the updated version."
