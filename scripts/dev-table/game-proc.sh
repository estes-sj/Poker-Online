#!/usr/bin/env bash
# Runs a game service from source against the dev Postgres, so crash tests can kill it.
#   scripts/dev-table/game-proc.sh start|kill|term|stop
# kill = SIGKILL (a crash), term = SIGTERM (a deploy). GAME_PORT defaults to 14300;
# DATABASE_URL defaults to the pokerdev Postgres container. Logs go to /tmp/poker-dev-game-<port>.log.
set -euo pipefail
cd "$(dirname "$0")/../../apps/game"
PORT="${GAME_PORT:-14300}"
PIDFILE="/tmp/poker-dev-game-$PORT.pid"
: "${DATABASE_URL:=postgresql://postgres:postgres@$(docker inspect pokerdev-postgres-1 --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}'):5432/poker}"
export DATABASE_URL

# tsx runs the server in a child process, so signal the whole process group.
signal() { [ -f "$PIDFILE" ] && kill "-$1" -- "-$(cat "$PIDFILE")" 2>/dev/null || true; }
wait_down() { for _ in $(seq 40); do curl -sf "localhost:$PORT/health" >/dev/null || return 0; sleep 0.25; done; }

case "${1:-}" in
  start)
    GAME_PORT=$PORT setsid node_modules/.bin/tsx src/index.ts >>"/tmp/poker-dev-game-$PORT.log" 2>&1 </dev/null &
    echo $! >"$PIDFILE"
    for _ in $(seq 120); do curl -sf "localhost:$PORT/health" >/dev/null && exit 0; sleep 0.25; done
    echo "game did not start on :$PORT" >&2; exit 1 ;;
  kill) signal KILL; wait_down ;;
  term|stop) signal TERM; wait_down ;;
  *) echo "usage: $0 start|kill|term|stop" >&2; exit 2 ;;
esac
