#!/bin/bash
# Starts Prompt Beach whenever cmux is open. Call it from your shell's startup file,
# in the background (README: "Start it with cmux"). Outside a cmux terminal it does
# nothing, since cmux only answers programs started inside it.
#
# - One server per cmux run. If the server this script started is still up and cmux
#   hasn't restarted since, nothing happens. After cmux restarts it is replaced, so
#   the new one starts inside the new cmux.
# - A server started some other way (npm start) on the same port is left alone.
# - The server is detached: closing the terminal that started it doesn't stop it.
#   Its log is in ~/.local/state/prompt-beach/server.log.
# - It opens the page in the default browser, unless a tab is already open.

[ -n "$CMUX_SOCKET_PATH" ] || exit 0

REPO=$(cd "$(dirname "$0")/.." && pwd)
PORT=${PORT:-4747}
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/prompt-beach"
PIDFILE="$STATE/server.pid"
mkdir -p "$STATE" || exit 1

# cmux restores many terminals at once: only one of them gets to start the server.
LOCK="$STATE/autostart.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  # A lock left behind by a run that died (over a minute old) doesn't count.
  [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ] || exit 0
  rmdir "$LOCK" 2>/dev/null
  mkdir "$LOCK" 2>/dev/null || exit 0
fi
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

# This cmux run: the process id of the cmux app this terminal belongs to.
APP="${CMUX_BUNDLED_CLI_PATH%%/Contents/*}"
[ -d "$APP" ] || APP=/Applications/cmux.app
# (ps, not pgrep: macOS pgrep can't read the app's command line.)
CMUX_PID=$(ps -axo pid=,command= | awk -v exe="$APP/Contents/MacOS/" '{ pid = $1; sub(/^ *[0-9]+ /, "") } index($0, exe) == 1 { print pid; exit }')
[ -n "$CMUX_PID" ] || exit 0

is_our_server() { [ -n "$1" ] && ps -o command= -p "$1" 2>/dev/null | grep -q 'server\.mjs'; }
answers() { curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/"; }

if [ -f "$PIDFILE" ]; then
  read -r OLD_PID OLD_CMUX <"$PIDFILE"
  if is_our_server "$OLD_PID"; then
    [ "$OLD_CMUX" = "$CMUX_PID" ] && exit 0
    # Started under a cmux that has since quit: replace it.
    kill "$OLD_PID" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do answers || break; sleep 0.5; done
  fi
  rm -f "$PIDFILE"
fi

# Someone else's server already has the port.
answers && exit 0

NODE=$(command -v node) || exit 1
cd "$REPO" || exit 1
nohup "$NODE" server.mjs --open >"$STATE/server.log" 2>&1 </dev/null &
# Remember the process that serves the port, not $!: a version manager's node
# (Volta's, for one) is a launcher that runs the real node as a child, and
# stopping the launcher would leave the server running.
for _ in $(seq 1 40); do
  PID=$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)
  [ -n "$PID" ] && break
  sleep 0.25
done
[ -n "$PID" ] && echo "$PID $CMUX_PID" >"$PIDFILE"
