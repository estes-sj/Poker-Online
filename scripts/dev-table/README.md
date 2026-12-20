# Dev bot table

An isolated stack with a seeded bot game, for layout work and screenshots. It never touches the main stack's database.

```sh
# 1. API + game on :14100/:14200 with their own throwaway Postgres (needs the poker-api/poker-game images from `docker compose build`)
docker compose -f scripts/dev-table/compose.yml up -d

# 2. Web app on :3100 against that stack
cd apps/web && API_INTERNAL_BASE_URL=http://localhost:14100 GAME_INTERNAL_BASE_URL=http://localhost:14200 \
  LIVEKIT_INTERNAL_BASE_URL=http://localhost:17880 HOUSE_RULES_CONFIG_PATH=$PWD/../../config/house-rules.json node_modules/.bin/next dev -p 3100

# 3. Hero "Sam" + 8 named bots, first hand dealt; writes the room URL and session
#    NO_START=1 seats everyone without dealing; SPECTATE=1 leaves the hero standing so open seats show
node scripts/dev-table/seed.mjs 8 > /tmp/seed.json

# 4. Keep the hero playing so hands reach the flop, showdown and the hero's turn
node scripts/dev-table/autoplay.mjs /tmp/seed.json 1800 &

# 5. Phone screenshots (default 393x852 @3x, i.e. iPhone 15/16 Pro), N shots every M ms
CHROMIUM_PATH=/path/to/chrome node scripts/dev-table/shoot.mjs /tmp/seed.json /tmp/shots 12 2500
```

`shoot.mjs` needs `playwright-core` installed outside the repo (`PLAYWRIGHT_DIR`, default `~/.cache/poker-shot`). It signs in by writing the session to localStorage, dismisses the phone-layout notice and hides the Next.js dev badge. Pass width and height as extra arguments for other devices (for example `375 667`).

`media-check.mjs` taps Cam and then Mic on the phone dock, using Chromium's fake camera and microphone against the dev LiveKit (:17880). It checks that each tap turns its device on. Run it on a `NO_START=1` seed.

`/rooms/sample-table` is the static demo table, with mocked camera tiles and reactions. Shoot it with a seed file whose `url` points there.

Tear down with `docker compose -f scripts/dev-table/compose.yml down`. Postgres runs on tmpfs, so data does not survive.

## Soak test

`soak.mjs` plays a full 10-player session against the dev stack. It also checks the table and records metrics as it goes.

Setup:
- Registers 10 accounts and seats them through seat requests.
- Plays over WebSocket and HTTP, the same way the web client does.
- Covers run it twice votes, rebuys and re-seats after busting, slow players and turn timeouts.

- An 11th account competes for the 10 seats, so seat requests at a full table get exercised.
- Players sit out for 1-3 hands, leave between hands and come back, and the host pauses for 5-10s every ~30 hands.
- `--shrink` sits out everyone but the first two players for hands 40-54, so the table plays heads-up and then refills.

Checks on every snapshot:
- chip conservation (buy-ins = chips on the table + cash-outs)
- hand count never skips or goes back
- no stalls
- no hidden cards sent
- no 5xx errors
- never more than 10 seated players, never two on one seat
- the button moves to the next seat dealt into each hand
- each finished hand pays out exactly its pot
- nothing moves while the table is paused

At the end it pauses the table and checks `RoomHandHistory`: one row per finished hand, none missing, each paying out its pot.

Every 10 hands it writes action latency, room state size and game memory to `metrics.csv`.

```sh
node scripts/dev-table/soak.mjs --hands 150 --seed 1 --out /tmp/soak
# Chaos options: --flaky-ws, --double-submit, --burst, and --restart --restart-cmd "<restart the game service>"
# --pg <container> and --db <database> point the history check at another Postgres (default pokerdev-postgres-1 and poker)
# Real browsers: --browsers 10 [--media] --web http://localhost:3100 (needs CHROMIUM_PATH and playwright-core, as for shoot.mjs)
```

It exits non-zero if anything was flagged. Each problem is written to `violations.jsonl`, and browser console or page errors go to `browser-issues.jsonl`.

## Testing a full table

| When | What | Time |
|------|------|------|
| Every commit | `pnpm typecheck && pnpm test` (rules, 10-seat fuzz, API, table races) | 1-2 min |
| Every push | `pnpm test:e2e` in GitHub Actions (desktop Chrome, Android Chrome, iPhone Safari) | ~10 min |
| Before every deploy | `scripts/dev-table/gate.sh` | ~2.5 h |
| Before UI or WebSocket changes | `soak.mjs --hands 60 --browsers 10 --media`, then `shoot.mjs` at 393x852 and 375x667 on a full seed | ~30 min |
| Before big releases | Real-people session, checklist below | ~45 min |

`gate.sh` runs three soak runs and stops at the first failure: clean (150 hands, `--shrink`), chaos (`--flaky-ws --double-submit --burst`), and crash (`--crash`, below). It uses API/game on :14100/:14200 if they answer, otherwise it starts this compose stack. Images come from `docker compose build`, so build first when testing new code.

### Breaking a game mid-hand

`--crash` breaks the game every 4 hands (`--break-every`) and checks that the table moves on within 45s (`--recovery-ms`). Breaks rotate through 7 points in a hand (preflop, flop, turn, river, run it twice vote, all-in runout, between hands) and 5 kinds:
- `kill`: SIGKILL the game service and start it again
- `kill-long`: SIGKILL and stay down 40s, longer than a turn
- `term`: SIGTERM and restart, like a deploy
- `db`: pause Postgres for 3-15s
- `wash`: the host washes the hand

Each break and its recovery time go to `recoveries.jsonl`. All the usual checks keep running, so a lost hand, lost chips or a double payout also fail the run. `--crash-kinds db,wash` picks a subset.

Kill kinds need a game service the test can kill. `game-proc.sh` runs one from source on :14300 against the dev Postgres:

```sh
P=scripts/dev-table/game-proc.sh
$P start
DEV_GAME_URL=http://localhost:14300 node scripts/dev-table/soak.mjs --hands 160 --crash \
  --kill-cmd "$P kill" --term-cmd "$P term" --start-cmd "$P start"
$P stop
```

Real-people checklist (10 phones and laptops):
- [ ] all 10 seat requests approved; an 11th person is refused cleanly
- [ ] all-in with side pots pays the right players
- [ ] run it twice vote, both boards shown
- [ ] rebuy after busting
- [ ] sit out, then come back
- [ ] leave between hands and re-seat
- [ ] host pause and resume, mid-hand
- [ ] phone to background mid-hand, then back: table catches up
- [ ] cam and mic on for all 10 tiles
- [ ] chat and reactions
- [ ] hand history matches what people saw
