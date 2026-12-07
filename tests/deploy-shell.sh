#!/usr/bin/env bash
# Integration test of the shell CLI using simulated Tizen SDK responses.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

SDK="$TMP/SDK path with spaces"
mkdir -p "$SDK/tools/ide/bin"
cat > "$SDK/tools/sdb" <<'SDB'
#!/usr/bin/env bash
if [ "$1" = devices ]; then printf 'List of devices attached\n192.0.2.20:26101\tdevice\tSamsungTV\n'; fi
SDB
cat > "$SDK/tools/ide/bin/tizen" <<'TIZEN'
#!/usr/bin/env bash
set -eu
case "$1" in
  package)
    [ "$4" = '-s' ] && [ "$5" = 'TV Profile' ] && [ "$6" = '-o' ]
    [ -f "${9}/samsucks.js" ]
    touch "$7/SamSUCKS - Better Plex.wgt"
    ;;
  install)
    [ "$2" = '-s' ] && [ "$3" = '192.0.2.20:26101' ] && [ "$4" = '-n' ] && [ -f "$7/$5" ]
    case "${TEST_INSTALL:-success}" in
      bad-status) echo 'install completed'; exit 2 ;;
      bad-output) echo 'install error[118, -21], reason: failed' ;;
      unknown) echo 'command finished' ;;
      success) echo 'install completed' ;;
    esac
    ;;
  run)
    touch "$TEST_LAUNCH_MARKER"
    echo 'SamSUCKS was successfully launched'
    ;;
esac
TIZEN
chmod +x "$SDK/tools/sdb" "$SDK/tools/ide/bin/tizen"

# Copy the deployment sources so no machine-specific .env is read.
FIXTURE="$TMP/project with spaces"
mkdir -p "$FIXTURE/scripts"
cp -R "$ROOT/app" "$FIXTURE/"
cp "$ROOT/scripts/deploy.sh" "$ROOT/scripts/build.mjs" "$FIXTURE/scripts/"
ln -s "$ROOT/node_modules" "$FIXTURE/node_modules"
export TIZEN_STUDIO="$SDK" TV_IP=192.0.2.20 TIZEN_SIGN_PROFILE='TV Profile'
export TEST_LAUNCH_MARKER="$TMP/launch"
for TEST_INSTALL in bad-status bad-output unknown; do
  if TEST_INSTALL="$TEST_INSTALL" "$FIXTURE/scripts/deploy.sh" >"$TMP/result" 2>&1; then
    echo 'A failed install was accepted' >&2
    exit 1
  fi
  grep -q 'did not confirm installation' "$TMP/result"
  [ ! -e "$TEST_LAUNCH_MARKER" ]
done
"$FIXTURE/scripts/deploy.sh" >"$TMP/result"
grep -q 'Installation confirmed' "$TMP/result"
[ -e "$TEST_LAUNCH_MARKER" ]
echo 'Shell deployment tests passed.'
