#!/usr/bin/env bash
# Build, sign, install and launch the app on the TV configured in .env.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$ROOT/.env" ]; then
  set -a
  source "$ROOT/.env"
  set +a
fi

DEV=0; RUN=1; INSTALL=1
for arg in "$@"; do
  case "$arg" in
    --dev) DEV=1 ;;
    --no-run) RUN=0 ;;
    --build-only) INSTALL=0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 1 ;;
  esac
done

cd "$ROOT"
command -v node >/dev/null && node -e 'if (+process.versions.node.split(".")[0] < 20) process.exit(1)' ||
  { echo 'Install Node.js 20 or newer from https://nodejs.org/.' >&2; exit 1; }
if [ ! -f node_modules/esbuild/package.json ]; then npm ci --no-audit --no-fund; fi
if [ "$DEV" = 1 ]; then
  node scripts/build.mjs --dev
else
  node scripts/build.mjs
fi
[ "$INSTALL" = 1 ] || exit 0

[ -n "${TV_IP:-}" ] || { echo 'No TV configured. Run ./scripts/setup.sh first.' >&2; exit 1; }
TIZEN_STUDIO="${TIZEN_STUDIO:-$HOME/tizen-studio}"
SDB="$TIZEN_STUDIO/tools/sdb"
TIZEN="$TIZEN_STUDIO/tools/ide/bin/tizen"
TARGET="$TV_IP:${TV_SDB_PORT:-26101}"
APP_ID=$(sed -n 's/.*tizen:application id="\([^"]*\)".*/\1/p' "$ROOT/app/config.xml")
[ -x "$SDB" ] && [ -x "$TIZEN" ] ||
  { echo 'Tizen CLI or SDB is missing. Run ./scripts/setup.sh.' >&2; exit 1; }

"$SDB" connect "$TARGET" >/dev/null 2>&1 || true
if ! "$SDB" devices | awk -v target="$TARGET" '$1 == target && $2 == "device" { found = 1 } END { exit !found }'; then
  echo "Can't reach the TV at $TARGET. Check the network and Developer Mode host IP." >&2
  exit 1
fi

# Some SDK versions print a failure and still exit with code 0.
sdk_failure() {
  grep -Eiq '(^[[:space:]]*(error([[:space:]:]|$)|install error\[)|(^|[[:space:]])(failed|failure|exception)([[:space:]:.!]|$))' <<<"$1"
}
sdk_fail() {
  local code
  code=$(sed -nE 's/.*([Ii]nstall error|[Ee]rror code)[[:space:]]*\[?[[:space:]]*(-?[0-9]+).*/\2/p' <<<"$2" | head -1)
  printf '%s%s\n' "$1" "${code:+ TV error code $code.}" >&2
  exit 1
}

PACKAGE_DIR=$(mktemp -d "$ROOT/build/package.XXXXXX")
trap 'rm -rf "$PACKAGE_DIR"' EXIT
if ! result=$("$TIZEN" package -t wgt -s "${TIZEN_SIGN_PROFILE:-samsucks}" -o "$PACKAGE_DIR" -- "$ROOT/build/app" 2>&1) ||
   sdk_failure "$result"; then
  sdk_fail 'Signing failed. Check Web CLI and your Samsung TV certificate profile.' "$result"
fi
set -- "$PACKAGE_DIR"/*.wgt
[ "$#" -eq 1 ] && [ -f "$1" ] || sdk_fail 'Tizen Studio did not produce exactly one signed widget.' ''
[ "$1" = "$PACKAGE_DIR/samsucks.wgt" ] || mv "$1" "$PACKAGE_DIR/samsucks.wgt"
cp "$PACKAGE_DIR/samsucks.wgt" "$ROOT/build/samsucks.wgt"

if ! result=$("$TIZEN" install -s "$TARGET" -n samsucks.wgt -- "$PACKAGE_DIR" 2>&1) ||
   sdk_failure "$result" || ! grep -Eiq '(^|[[:space:]])(install completed|successfully installed)([[:space:].!:]|$)' <<<"$result"; then
  sdk_fail 'The TV did not confirm installation. Check Developer Mode, install permission, TV DUID and the original author certificate.' "$result"
fi
echo 'Installation confirmed. Package saved as build/samsucks.wgt.'
if [ "$RUN" = 1 ]; then
  if ! result=$("$TIZEN" run -s "$TARGET" -p "$APP_ID" 2>&1) ||
     sdk_failure "$result" || ! grep -Eiq '(successfully launched|launch completed)' <<<"$result"; then
    sdk_fail 'Installation succeeded, but launch was not confirmed. Open SamSUCKS from Home > Apps.' "$result"
  fi
  echo 'SamSUCKS launched.'
fi
