#!/usr/bin/env bash
# Local end-to-end check: runs Lit Chat against a stand-in chat site on this machine.
#
# What it shows: the app starts, loads the "chat page", and its message logger
# records the chat's own BOSH traffic and nothing else. The stand-in site
# (server.js) also plays an outside server that tries to slip two forged private
# messages in, one through a redirected request and one through an image. Neither
# may reach the chat log.
#
# It also has the chat page open the log viewer, the room list and the stories
# window, and checks that each shows its page. These pages are read from inside
# the packaged app, which can fail in a packaged build while the source tree
# works, so run this on the build you are about to release. The new-profile
# dialog is not covered: only the menu opens it.
#
# It never touches the real site or your profiles:
#   - every host name is mapped to 127.0.0.1 or made unresolvable, so no request
#     leaves this machine
#   - the app gets a throwaway config directory
#   - it runs on a virtual display, with no session bus (so no notifications)
#     and no sound
#
# Usage:
#   tools/e2e/run.sh                                the source tree this script is in
#   tools/e2e/run.sh path/to/checkout               another source tree
#   tools/e2e/run.sh dist/linux-unpacked/lit-chat   a packaged build
#   tools/e2e/run.sh LitChat-linux.AppImage         an AppImage
#
# Environment:
#   ELECTRON      electron binary for a source tree (default: its node_modules/.bin/electron)
#   E2E_TIMEOUT   seconds to wait for the page to finish (default 30)
#   E2E_KEEP=1    keep the work directory; it is always kept when the check fails
#
# Needs Linux with xvfb-run, openssl and node. Exit status: 0 pass, 1 fail,
# 2 could not run.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
TARGET="${1:-$ROOT}"
TIMEOUT="${E2E_TIMEOUT:-30}"

# Paths are printed with the home directory shortened to ~, so the output can be
# pasted somewhere public without showing an account name.
show() { case "$1" in "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;; *) printf '%s' "$1" ;; esac; }

for tool in xvfb-run openssl node timeout pgrep; do
  command -v "$tool" >/dev/null 2>&1 || { echo "e2e: $tool is needed but not installed" >&2; exit 2; }
done

if [ -d "$TARGET" ]; then
  APPDIR="$(cd "$TARGET" && pwd)"
  BIN="${ELECTRON:-$APPDIR/node_modules/.bin/electron}"
  [ -x "$BIN" ] || { echo "e2e: no electron at $(show "$BIN") (run npm ci there, or set ELECTRON)" >&2; exit 2; }
  CMD=("$BIN" "$APPDIR")
  WHAT="source tree $(show "$APPDIR")"
elif [ -f "$TARGET" ] && [ -x "$TARGET" ]; then
  CMD=("$(cd "$(dirname "$TARGET")" && pwd)/$(basename "$TARGET")")
  WHAT="$(show "${CMD[0]}")"
else
  echo "e2e: $(show "$TARGET") is neither a source tree nor an executable" >&2; exit 2
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/litchat-e2e.XXXXXX")"
CFG="$WORK/config"
SERVER_PID=""; APP_PID=""; STATUS=2

# Stops the app and waits until every process in its group is gone, so that
# nothing is still writing into the work directory when it is removed.
stop_app() {
  [ -n "$APP_PID" ] || return 0
  kill "$APP_PID" 2>/dev/null
  wait "$APP_PID" 2>/dev/null
  for _ in $(seq 100); do pgrep -g "$APP_PID" >/dev/null 2>&1 || break; sleep 0.1; done
  kill -KILL -- "-$APP_PID" 2>/dev/null
  APP_PID=""
}

cleanup() {
  stop_app
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
  wait 2>/dev/null
  if [ "$STATUS" -eq 0 ] && [ "${E2E_KEEP:-}" != 1 ]; then rm -rf "$WORK"; else echo "work directory kept: $(show "$WORK")"; fi
}
trap cleanup EXIT

# The app's instance socket and the virtual display's files go into the work
# directory too, so nothing is left behind in the system's temporary folder.
mkdir -p "$WORK/tmp"
APP_ENV=("TMPDIR=$WORK/tmp")
case "$TARGET" in
  # Unpack instead of mounting, so it also runs where FUSE is not available.
  *.AppImage) APP_ENV+=(APPIMAGE_EXTRACT_AND_RUN=1) ;;
esac

mkdir -p "$CFG/lit-chat/profiles/default"
echo '{"theme":"dark","prefs":{"notifications":false}}' > "$CFG/lit-chat/profiles/default/settings.json"

openssl req -x509 -newkey rsa:2048 -nodes -keyout "$WORK/key.pem" -out "$WORK/cert.pem" \
  -days 2 -subj "/CN=localhost" >/dev/null 2>&1 || { echo "e2e: could not make a certificate" >&2; exit 2; }

node "$HERE/server.js" "$WORK" > "$WORK/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 50); do [ -s "$WORK/port" ] && break; sleep 0.1; done
[ -s "$WORK/port" ] || { echo "e2e: the stand-in site did not start:" >&2; cat "$WORK/server.log" >&2; exit 2; }
PORT="$(cat "$WORK/port")"

# The three names the stand-in site answers for go to it; every other name fails
# to resolve.
RULES="MAP chat.literotica.com 127.0.0.1:$PORT, MAP literotica.com 127.0.0.1:$PORT, MAP *.literotica.com 127.0.0.1:$PORT, MAP evil.test 127.0.0.1:$PORT, MAP * ~NOTFOUND"

echo "running $WHAT"
# timeout puts the app in its own process group and passes a TERM on to all of it.
( cd "$WORK" && exec env -u WAYLAND_DISPLAY -u LIT_PROFILE_SELECT \
    XDG_CONFIG_HOME="$CFG" DBUS_SESSION_BUS_ADDRESS="unix:path=/nonexistent" "${APP_ENV[@]}" \
    timeout "$((TIMEOUT + 10))" xvfb-run -a "${CMD[@]}" \
      --ozone-platform=x11 --mute-audio --ignore-certificate-errors \
      --remote-debugging-port=0 \
      --host-resolver-rules="$RULES" ) > "$WORK/app.log" 2>&1 &
APP_PID=$!

# The image is the last thing the page asks for. Once the site has seen that
# request, give the logger a moment and stop the app.
deadline=$((SECONDS + TIMEOUT))
finished=no
while kill -0 "$APP_PID" 2>/dev/null && [ "$SECONDS" -lt "$deadline" ]; do
  if grep -q '^GET evil\.test/pic\.jpg' "$WORK/server.log" 2>/dev/null; then finished=yes; sleep 3; break; fi
  sleep 0.5
done

# After the image the page asks for the app's own windows. The app prints the
# port its window list can be read from; wait until all three show their page.
WINDOWS="$WORK/windows.txt"; : > "$WINDOWS"
opened() { grep -c -E "^$1"$'\t'"$2" "$WINDOWS" 2>/dev/null || true; }
DEBUG_PORT="$(grep -o 'DevTools listening on ws://127\.0\.0\.1:[0-9]*' "$WORK/app.log" | grep -o '[0-9]*$' | head -1)"
if [ "$finished" = yes ] && [ -n "$DEBUG_PORT" ]; then
  for _ in $(seq 20); do
    node "$HERE/windows.js" "$DEBUG_PORT" > "$WINDOWS" 2>/dev/null
    [ "$(opened '(log-viewer|rooms|stories)\.html' '(Chat Logs|Rooms|Stories)')" -eq 3 ] && break
    sleep 0.5
  done
fi

stop_app

echo "--- requests the stand-in site saw ---"
sort "$WORK/server.log" | uniq -c
echo "--- what the app logged ---"
LOG="$WORK/chat.jsonl"
find "$CFG" -name 'chat-*.jsonl' -exec cat {} + > "$LOG" 2>/dev/null
if [ -s "$LOG" ]; then cat "$LOG"; else echo "(nothing)"; fi
echo "--- windows the app had open (page, title) ---"
if [ -s "$WINDOWS" ]; then sort "$WINDOWS"; else echo "(none found)"; fi

fail=0
check() { if [ "$2" = "$3" ]; then echo "ok    $1"; else echo "FAIL  $1 (expected $3, got $2)"; fail=1; fi; }
count() { grep -c -E "$1" "$2" 2>/dev/null || true; }

echo "--- result ---"
check "the page ran to its last step" "$finished" yes
check "the redirected request reached the outside server" "$(count '^POST evil\.test/collect' "$WORK/server.log")" 1
check "the sent message was logged" "$(count '"direction":"sent".*"body":"e2e sent message"' "$LOG")" 1
check "the genuine received message was logged" "$(count '"direction":"received".*"body":"e2e genuine room message"' "$LOG")" 1
check "no forged message was logged" "$(count 'FORGED' "$LOG")" 0
check "nothing else was logged" "$(wc -l < "$LOG" | tr -d ' ')" 2
check "the log viewer shows its page" "$(opened 'log-viewer\.html' 'Chat Logs')" 1
check "the room list shows its page" "$(opened 'rooms\.html' 'Rooms')" 1
check "the stories window shows its page" "$(opened 'stories\.html' 'Stories')" 1
check "no page failed to load" "$(count 'Failed to load URL' "$WORK/app.log")" 0
check "no script errors in the app's output" \
  "$(count 'Uncaught|Unhandled|TypeError|ReferenceError|SyntaxError|Cannot find module' "$WORK/app.log")" 0

STATUS=$fail
if [ "$fail" -eq 0 ]; then echo "PASS"; else echo "FAILED: the app's own output is in $(show "$WORK/app.log")"; fi
exit "$fail"
