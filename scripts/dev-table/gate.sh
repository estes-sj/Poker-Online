#!/usr/bin/env bash
# Pre-deploy gate: three full-table soak runs against the isolated dev stack (never production).
#   scripts/dev-table/gate.sh [out-dir]
# Uses API/game on :14100/:14200 if they already answer, otherwise starts scripts/dev-table/compose.yml
# (which runs the poker-api/poker-game images, so build them first to test current code).
# RESTART_CMD restarts the game service for the restart run; it defaults to the compose container
# when this script started the stack, and the run is skipped when it cannot be known.
set -uo pipefail
cd "$(dirname "$0")/../.."
OUT="${1:-/tmp/gate-$(date +%s)}"
COMPOSE="docker compose -f scripts/dev-table/compose.yml"
healthy() { curl -sf localhost:14100/health >/dev/null && curl -sf localhost:14200/health >/dev/null; }

started=0
if ! healthy; then
  $COMPOSE up -d --force-recreate api game || exit 1
  started=1
  for _ in $(seq 60); do healthy && break; sleep 2; done
  healthy || { echo "dev stack did not come up"; exit 1; }
fi
[ "$started" = 1 ] && RESTART_CMD="${RESTART_CMD:-docker restart pokerdev-game-1}"

failed=0
run() {
  local name="$1"; shift
  echo "== $name: soak.mjs $*"
  if node scripts/dev-table/soak.mjs --out "$OUT/$name" "$@" > "$OUT/$name.log" 2>&1; then status=PASS; else status=FAIL; failed=1; fi
  echo "$status $name  $(node -e 'const s=require(process.argv[1]); console.log(`hands ${s.hands}, ${s.minutes} min, violations ${JSON.stringify(s.violationKinds)}`)' "$OUT/$name/summary.json" 2>/dev/null || echo "no summary, see $OUT/$name.log")"
  echo "     last metrics: $(tail -1 "$OUT/$name/metrics.csv" 2>/dev/null) (hand,elapsed_s,actions,p50_ms,p95_ms,state_bytes,rss_kb,ws_bytes)"
}

mkdir -p "$OUT"
run clean --hands 150 --seed 1 --shrink
[ "$failed" = 0 ] && run chaos --hands 100 --seed 2 --flaky-ws --double-submit --burst
if [ "$failed" = 0 ]; then
  if [ -n "${RESTART_CMD:-}" ]; then
    run restart --hands 100 --seed 3 --restart --restart-cmd "$RESTART_CMD"
  else
    echo "SKIP restart: set RESTART_CMD to restart the running game service"
  fi
fi

[ "$started" = 1 ] && $COMPOSE stop api game >/dev/null
echo "results in $OUT"
[ "$failed" = 0 ] && echo "GATE PASS" || echo "GATE FAIL"
exit "$failed"
