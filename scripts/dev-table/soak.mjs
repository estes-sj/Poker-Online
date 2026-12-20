// Long-run 10-player soak test against the isolated dev stack (see README). Registers 10 accounts,
// seats them through seat requests, and plays N hands over WebSocket + HTTP like real clients do:
// run it twice votes, rebuys and re-seats after busting, slow players and turn timeouts.
// Checks chip conservation, hand progress, hidden cards and server errors on every snapshot.
//
//   node scripts/dev-table/soak.mjs [--hands 150] [--seed 1] [--out dir]
//     [--restart]        restart the game process mid-hand every ~25 hands (needs --restart-cmd)
//     [--flaky-ws]       randomly drop sockets and reconnect after 0.5-6s
//     [--double-submit]  send every action twice at once, and replay it 1.5s later
//     [--burst]          every player polls GET every 100ms
//     [--browsers N]     the first N players play through real Chromium pages on --web (default
//                        http://localhost:3100); 60% phone, 40% desktop. Needs playwright-core in
//                        PLAYWRIGHT_DIR (default ~/.cache/poker-shot) and CHROMIUM_PATH.
//     [--media]          browser players also turn on fake cam and mic
//     [--crash]          every --break-every (4) hands break the game at a chosen point (preflop, flop, turn, river, run it
//                        twice vote, all-in runout, between hands) by one of: SIGKILL and restart, SIGKILL
//                        and stay down 40s, SIGTERM and restart, Postgres paused 3-15s, host washes the hand.
//                        --crash-kinds picks a subset, e.g. "db,wash". Kill kinds need --kill-cmd, --term-cmd and --start-cmd (see game-proc.sh).
//     [--shrink]         everyone but the first two sits out for hands 40-54, so the table plays heads-up and then refills
//
// Always on: an 11th account competes for the 10 seats, players sit out and leave between hands,
// and the host pauses the table every ~30 hands.
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};

const API = process.env.DEV_API_URL ?? "http://localhost:14100";
const GAME = process.env.DEV_GAME_URL ?? "http://localhost:14200";
const GAME_WS = GAME.replace(/^http/, "ws") + "/ws";
const HANDS = Number(option("hands", 150));
const OUT = option("out", `/tmp/soak-${Date.now().toString(36)}`);
const RESTART_CMD = option("restart-cmd", null);
const KILL_CMD = option("kill-cmd", null);
const TERM_CMD = option("term-cmd", null);
const START_CMD = option("start-cmd", null);
// After a break the table must move again within a turn timeout (20s) plus slack.
const RECOVERY_MS = Number(option("recovery-ms", 45_000));
const GAME_PID_CMD = option("pid-cmd", null);
const PG_CONTAINER = option("pg", "pokerdev-postgres-1");
// Turn time + time bank + longest runout (2 boards x 5 cards x 2s) + auto-start delay + slack.
const STALL_MS = Number(option("stall-ms", 75_000));

let seed = Number(option("seed", 1)) >>> 0;
function random() {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

mkdirSync(OUT, { recursive: true });
const violations = [];
const counters = { actions: 0, actionErrors: 0, staleAccepted: 0, http5xx: 0, timeouts: 0, rebuys: 0, reseats: 0, restarts: 0, wsDrops: 0, wsBytes: 0, ritVotes: 0, sitOuts: 0, leaves: 0, pauses: 0, fullTableSeatTries: 0, headsUpHands: 0, breaks: 0, washes: 0, http5xxDuringDbOutage: 0 };
const recoveries = [];
let dbDown = false;
const latencies = [];
const errorSamples = {};

function violation(kind, detail) {
  const entry = { at: new Date().toISOString(), kind, detail };
  violations.push(entry);
  appendFileSync(`${OUT}/violations.jsonl`, JSON.stringify(entry) + "\n");
  console.error(`VIOLATION ${kind}: ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 400)}`);
}

async function call(base, path, body, token, method = "POST") {
  const startedAt = Date.now();
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
  } catch (error) {
    // The server being down (a restart under --restart) is not a test failure by itself.
    return { ok: false, status: 0, json: { error: `network: ${error.cause?.code ?? error.message}` }, ms: Date.now() - startedAt };
  }
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (response.status >= 500 && dbDown) {
    counters.http5xxDuringDbOutage += 1; // expected while --crash has Postgres paused
  } else if (response.status >= 500) {
    counters.http5xx += 1;
    violation("http_5xx", `${method} ${path} ${response.status} ${text.slice(0, 200)}`);
  }
  return { ok: response.ok, status: response.status, json, ms: Date.now() - startedAt };
}

async function must(base, path, body, token, method) {
  const result = await call(base, path, body, token, method);
  if (!result.ok) {
    throw new Error(`${path}: ${result.status} ${JSON.stringify(result.json)}`);
  }
  return result.json;
}

// ---- setup -------------------------------------------------------------------------------
const suffix = Date.now().toString(36);
const slug = `soak-${suffix}`;
// One long name to check that seats truncate it cleanly. Eleven players for ten seats, so someone always waits.
const NAMES = ["Sam", "Priya", "Rex", "Talia", "Wes", "Mira", "Leo", "Jules", "Nina", "Bartholomew Jonesworth", "Zed"];
const SEATS = 10;
const players = [];

for (const [index, name] of NAMES.entries()) {
  const username = `p${index}${suffix}`;
  const session = await must(API, "/v1/auth/register", { email: `${username}@example.test`, username, password: "soak-password-123" });
  players.push({
    index,
    name,
    session,
    browser: null,
    token: session.token,
    accountId: session.account.id,
    slow: index === 3 || index === 7,
    snapshot: null,
    socket: null,
    pendingKey: null,
    lastSeatAttempt: 0,
    sitOutUntilHand: 0,
  });
}

const admin = players[0];
await must(GAME, "/v1/rooms", {
  slug,
  name: "Soak Test",
  maxPlayers: SEATS,
  startingStack: 5_000,
  autoStartNextHand: true,
  autoStartDelaySeconds: 2,
  runItTwiceEnabled: true,
  blindSchedule: [
    { level: 1, smallBlind: 25, bigBlind: 50, durationMinutes: 2 },
    { level: 2, smallBlind: 50, bigBlind: 100, durationMinutes: 2 },
    { level: 3, smallBlind: 75, bigBlind: 150, ante: 25, durationMinutes: 2 },
    { level: 4, smallBlind: 100, bigBlind: 200, ante: 25, durationMinutes: 2 },
    { level: 5, smallBlind: 150, bigBlind: 300, ante: 50, durationMinutes: 2 },
    { level: 6, smallBlind: 200, bigBlind: 400, ante: 50, durationMinutes: 2 },
  ],
}, admin.token);
await must(GAME, `/v1/rooms/${slug}/seat`, { displayName: admin.name, seatIndex: 0 }, admin.token);

for (const player of players.slice(1, SEATS)) {
  await must(GAME, `/v1/rooms/${slug}/seat`, { displayName: player.name, seatIndex: player.index }, player.token);
}

let snapshot = await must(GAME, `/v1/rooms/${slug}`, null, admin.token, "GET");
for (const request of snapshot.pendingSeatRequests) {
  await must(GAME, `/v1/rooms/${slug}/seat-request/decision`, { requestId: request.id, approved: true }, admin.token);
}
for (const player of players.slice(0, SEATS)) {
  await must(GAME, `/v1/rooms/${slug}/ready`, { isReady: true }, player.token);
}
await must(GAME, `/v1/rooms/${slug}/start`, {}, admin.token);
const startedAt = Date.now();
console.log(`room ${slug}, writing to ${OUT}`);

// ---- per-player client -------------------------------------------------------------------
function connect(player) {
  const socket = new WebSocket(GAME_WS);
  player.socket = socket;
  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({ type: "subscribe_room", slug, sessionToken: player.token }));
  });
  socket.addEventListener("message", (event) => {
    counters.wsBytes += event.data.length;
    const message = JSON.parse(event.data);
    if (message.type === "room_snapshot") {
      onSnapshot(player, message.payload);
    }
  });
  socket.addEventListener("close", () => {
    if (player.socket === socket && !stopped) {
      player.socket = null;
      setTimeout(() => !stopped && !player.socket && connect(player), 500 + random() * 2_000);
    }
  });
  socket.addEventListener("error", () => {});
}

function chooseAction(state, stack) {
  const allowed = state.allowedActions;
  const roll = random();
  if (roll < 0.08 && allowed.includes("all_in")) {
    return { actionType: "all_in" };
  }
  if (roll < 0.3 && state.minRaiseTo !== null && (allowed.includes("bet") || allowed.includes("raise"))) {
    const span = state.maxRaiseTo - state.minRaiseTo;
    return { actionType: allowed.includes("bet") ? "bet" : "raise", amount: state.minRaiseTo + Math.floor(random() * random() * span) };
  }
  if (allowed.includes("check")) {
    return { actionType: "check" };
  }
  if (allowed.includes("call") && (state.callAmount <= stack * 0.4 || roll < 0.5)) {
    return { actionType: "call" };
  }
  return { actionType: "fold" };
}

function onSnapshot(player, next) {
  player.snapshot = next;
  const hand = next.currentHand;

  if (hand && ("holeCards" in hand || "remainingDeck" in hand)) {
    violation("leaked_cards", `${player.name} received holeCards/remainingDeck`);
  }

  if (player === admin) {
    checkTable(next);
  }

  const state = hand?.heroActionState;
  if (state?.canAct && !player.browser) {
    const key = `${hand.id}:${hand.actions.length}`;
    if (player.pendingKey !== key) {
      player.pendingKey = key;
      void act(player, key, state);
    }
  }

  const prompt = hand?.runItTwicePrompt;
  if (prompt?.eligibleAccountIds.includes(player.accountId) && !prompt.responsesByAccountId[player.accountId]) {
    const key = `${hand.id}:rit`;
    if (player.pendingKey !== key) {
      player.pendingKey = key;
      void (async () => {
        await sleep(200 + random() * 1_500);
        counters.ritVotes += 1;
        await call(GAME, `/v1/rooms/${slug}/run-it-twice`, { willing: random() < 0.7 }, player.token);
      })();
    }
  }
}

async function act(player, key, state) {
  if (random() < 0.005) {
    counters.timeouts += 1; // let the turn timer fold or check for this player
    return;
  }
  await sleep(player.slow ? 700 + random() * 2_500 : 80 + random() * 300);
  if (player.pendingKey !== key) {
    return;
  }
  const me = player.snapshot?.players.find((entry) => entry.accountId === player.accountId);
  // Like the web client, name the decision being answered so a stale or repeated click is refused.
  const [handId, actionCount] = key.split(":");
  const body = { ...chooseAction(state, me?.stack ?? 0), handId, actionCount: Number(actionCount) };
  const send = () => call(GAME, `/v1/rooms/${slug}/action`, body, player.token);
  const results = await Promise.all(flag("double-submit") ? [send(), send()] : [send()]);
  for (const result of results) {
    counters.actions += 1;
    latencies.push(result.ms);
    if (!result.ok) {
      counters.actionErrors += 1;
      const message = result.json?.error ?? String(result.status);
      errorSamples[message] = (errorSamples[message] ?? 0) + 1;
    }
  }
  if (flag("double-submit") && results.some((result) => result.ok)) {
    await sleep(1_500);
    const replay = await send();
    // Accepted replays mean an old click was applied to a later decision.
    if (replay.ok) {
      counters.staleAccepted += 1;
    }
  }
}

// ---- table checks ------------------------------------------------------------------------
let lastProgressKey = "";
let lastProgressAt = Date.now();
let lastHandCount = 0;
let stallReported = false;
let lastDealt = null; // { handNumber, dealerSeat }
const checkedPots = new Set();
let pausedKey = null;

function dealtInSeats(next) {
  const hand = next.currentHand;
  const ids = new Set([...Object.keys(hand.contributions ?? {}), ...(hand.playersToAct ?? []), ...hand.foldedAccountIds, ...hand.actions.map((action) => action.actorAccountId)]);
  return next.players.filter((player) => ids.has(player.accountId)).map((player) => player.seatIndex).sort((left, right) => left - right);
}

function progressKey(next) {
  const hand = next.currentHand;
  return [next.handCount, hand?.actions.length ?? "-", hand?.street ?? "-", JSON.stringify(hand?.runItTwicePrompt?.responsesByAccountId ?? null), next.lastCompletedHand?.handId ?? "-"].join("|");
}

function checkTable(next) {
  const key = progressKey(next);
  if (key !== lastProgressKey) {
    lastProgressKey = key;
    lastProgressAt = Date.now();
    stallReported = false;
  }

  if (next.handCount < lastHandCount) {
    violation("hand_count_went_back", `${lastHandCount} -> ${next.handCount}`);
  } else if (next.handCount > lastHandCount + 1 && lastHandCount > 0) {
    violation("hand_count_skipped", `${lastHandCount} -> ${next.handCount}`);
  }
  lastHandCount = Math.max(lastHandCount, next.handCount);

  const bought = Object.values(next.buyInState.buyInTotalByAccount).reduce((sum, value) => sum + value, 0);
  const cashedOut = Object.values(next.ledgerState.buyOutByAccount).reduce((sum, value) => sum + value, 0);
  const onTable = next.players.reduce((sum, player) => sum + player.stack, 0) + (next.currentHand?.pot ?? 0);
  if (bought !== onTable + cashedOut) {
    violation("chip_conservation", { handCount: next.handCount, bought, onTable, cashedOut, diff: bought - onTable - cashedOut });
  }

  const seats = next.players.map((player) => player.seatIndex);
  if (seats.length > SEATS || new Set(seats).size !== seats.length || seats.some((seat) => seat < 0 || seat >= SEATS)) {
    violation("seat_overflow", { seats });
  }

  const hand = next.currentHand;
  // The button moves to the next seat dealt into the new hand, wrapping around.
  if (hand && hand.handNumber !== lastDealt?.handNumber) {
    const dealt = dealtInSeats(next);
    if (dealt.length === 2) counters.headsUpHands += 1;
    if (lastDealt && hand.handNumber === lastDealt.handNumber + 1 && dealt.length > 0) {
      const expected = dealt.find((seat) => seat > lastDealt.dealerSeat) ?? dealt[0];
      if (hand.dealerSeat !== expected) {
        violation("button_skip", { handNumber: hand.handNumber, previous: lastDealt.dealerSeat, dealerSeat: hand.dealerSeat, expected, dealt });
      }
    }
    lastDealt = { handNumber: hand.handNumber, dealerSeat: hand.dealerSeat };
  }

  const done = next.lastCompletedHand;
  if (done && !checkedPots.has(done.handId)) {
    checkedPots.add(done.handId);
    const paid = done.winners.reduce((sum, winner) => sum + winner.amountWon, 0);
    if (paid !== done.totalPot) {
      violation("pot_mismatch", { handNumber: done.handNumber, totalPot: done.totalPot, paid });
    }
  }

  // Nothing at the table may move while the host has it paused.
  const handKey = `${hand?.id ?? "-"}:${hand?.actions.length ?? "-"}:${hand?.street ?? "-"}`;
  if (next.status !== "paused") {
    pausedKey = null;
  } else if (pausedKey === null) {
    pausedKey = handKey;
  } else if (pausedKey !== handKey) {
    violation("paused_progress", { from: pausedKey, to: handKey });
    pausedKey = handKey;
  }
}

setInterval(() => {
  if (!stallReported && Date.now() - lastProgressAt > STALL_MS) {
    stallReported = true;
    const hand = admin.snapshot?.currentHand;
    violation("stall", { seconds: Math.round((Date.now() - lastProgressAt) / 1000), handCount: admin.snapshot?.handCount, status: admin.snapshot?.status, street: hand?.street, actor: hand?.actorAccountId, rit: hand?.runItTwicePrompt, nextHandStartsAt: admin.snapshot?.nextHandStartsAt, activePlayers: admin.snapshot?.players.filter((player) => player.stack > 0 && player.isReady && !player.isSittingOut).length });
  }
}, 2_000);

// ---- housekeeping: polling fallback, seat requests, rebuys -------------------------------
let stopped = false;

async function housekeeping() {
  while (!stopped) {
    for (const player of players) {
      const result = await call(GAME, `/v1/rooms/${slug}`, null, player.token, "GET").catch(() => null);
      if (!result?.ok) {
        continue;
      }
      onSnapshot(player, result.json);
      const next = result.json;
      const me = next.players.find((entry) => entry.accountId === player.accountId);

      if (player === admin) {
        for (const request of next.pendingSeatRequests) {
          await call(GAME, `/v1/rooms/${slug}/seat-request/decision`, { requestId: request.id, approved: true }, admin.token);
        }
        for (const request of next.pendingRebuyRequests) {
          await call(GAME, `/v1/rooms/${slug}/rebuy-request/decision`, { requestId: request.id, approved: true }, admin.token);
        }
      }

      const handCount = next.handCount;
      const shrinking = flag("shrink") && handCount >= 40 && handCount < 55;
      const wantsOut = (shrinking && player.index > 1) || handCount < player.sitOutUntilHand;
      if (me && me.isSittingOut !== wantsOut) {
        await call(GAME, `/v1/rooms/${slug}/sit-out`, { isSittingOut: wantsOut }, player.token);
        continue;
      }
      if (me && player !== admin && !shrinking && !me.isSittingOut && random() < 0.002) {
        // Sit out for 1-3 hands, then come back.
        player.sitOutUntilHand = handCount + 1 + Math.floor(random() * 3);
        counters.sitOuts += 1;
        continue;
      }
      if (me && player !== admin && !next.currentHand && me.stack > 0 && random() < 0.002) {
        const left = await call(GAME, `/v1/rooms/${slug}/leave-seat`, {}, player.token);
        if (left.ok) {
          counters.leaves += 1;
          player.lastSeatAttempt = Date.now() + 5_000 + random() * 15_000; // stay away a while
        }
        continue;
      }

      if (me && me.stack === 0 && !next.currentHand && !next.pendingRebuyRequests.some((request) => request.accountId === player.accountId)) {
        const rebuy = await call(GAME, `/v1/rooms/${slug}/rebuy`, { amount: next.buyInState.minRebuyAmount }, player.token);
        if (rebuy.ok) counters.rebuys += 1;
      } else if (me && !me.isReady) {
        await call(GAME, `/v1/rooms/${slug}/ready`, { isReady: true }, player.token);
      } else if (!me && !next.pendingSeatRequests.some((request) => request.accountId === player.accountId) && Date.now() - player.lastSeatAttempt > 3_000) {
        player.lastSeatAttempt = Date.now();
        const taken = new Set(next.players.map((entry) => entry.seatIndex));
        const seatIndex = Array.from({ length: SEATS }, (_, index) => index).find((index) => !taken.has(index));
        if (seatIndex !== undefined) {
          const seat = await call(GAME, `/v1/rooms/${slug}/seat`, { displayName: player.name, seatIndex }, player.token);
          if (seat.ok) counters.reseats += 1;
        } else {
          // Table is full: asking for a taken seat must be refused cleanly (5xx and overflow are caught elsewhere).
          counters.fullTableSeatTries += 1;
          await call(GAME, `/v1/rooms/${slug}/seat`, { displayName: player.name, seatIndex: Math.floor(random() * SEATS) }, player.token);
        }
      }
    }
    await sleep(flag("burst") ? 100 : 1_500);
  }
}

// ---- chaos -------------------------------------------------------------------------------
async function chaos() {
  let lastRestartHand = 0;
  let lastPauseHand = 0;
  while (!stopped) {
    await sleep(1_000);
    if ((admin.snapshot?.handCount ?? 0) - lastPauseHand >= 30) {
      lastPauseHand = admin.snapshot.handCount;
      const paused = await call(GAME, `/v1/rooms/${slug}/admin/pause`, { isPaused: true }, admin.token);
      if (paused.ok) {
        counters.pauses += 1;
        await sleep(5_000 + random() * 5_000);
        for (let tries = 0; tries < 10 && !(await call(GAME, `/v1/rooms/${slug}/admin/pause`, { isPaused: false }, admin.token)).ok; tries += 1) {
          await sleep(1_000);
        }
      }
    }
    if (flag("flaky-ws") && random() < 0.08) {
      const player = players[Math.floor(random() * players.length)];
      if (player.socket) {
        counters.wsDrops += 1;
        const socket = player.socket;
        player.socket = null;
        socket.close();
        setTimeout(() => !stopped && !player.socket && connect(player), 500 + random() * 5_500);
      }
    }
    if (flag("crash")) await maybeBreak();
    const handCount = admin.snapshot?.handCount ?? 0;
    if (flag("restart") && RESTART_CMD && admin.snapshot?.currentHand && handCount - lastRestartHand >= 25) {
      lastRestartHand = handCount;
      counters.restarts += 1;
      console.log(`restarting game at hand ${handCount}`);
      execSync(RESTART_CMD, { stdio: "inherit" });
    }
  }
}

// ---- crash and recover --------------------------------------------------------------------
const PHASES = ["preflop", "flop", "turn", "river", "rit", "runout", "between"];
const KINDS = option("crash-kinds", "kill,kill-long,term,db,wash").split(",");
let breakNumber = 0;
const BREAK_EVERY = Number(option("break-every", 4));
let nextBreakHand = 5;
let phaseWaitStartedAt = 0;

function phaseOf(next) {
  const hand = next?.currentHand;
  if (hand?.runItTwicePrompt) return "rit";
  if (hand) return hand.street;
  const startsAt = next?.nextHandStartsAt ? Date.parse(next.nextHandStartsAt) : 0;
  if (startsAt <= Date.now()) return null;
  return next.lastCompletedHand?.allInRunout ? "runout" : "between";
}

function run(command) {
  try {
    execSync(command, { stdio: "inherit" });
  } catch (error) {
    violation("break_command_failed", `${command}: ${error.message.split("\n")[0]}`);
  }
}

async function maybeBreak() {
  const next = admin.snapshot;
  if (!next || next.handCount < nextBreakHand || next.status === "paused") return;
  // Phases rotate every break and kinds every full phase cycle, so each kind meets each phase.
  const phase = PHASES[breakNumber % PHASES.length];
  const kind = KINDS[Math.floor(breakNumber / PHASES.length) % KINDS.length];
  if (kind === "wash" && (phase === "runout" || phase === "between")) {
    breakNumber += 1; // no hand to wash
    return;
  }
  if (phaseWaitStartedAt === 0) phaseWaitStartedAt = Date.now();
  if (phaseOf(next) !== phase) {
    // Run it twice votes and runouts are rare; give up on a phase after 3 minutes.
    if (Date.now() - phaseWaitStartedAt > 180_000) {
      recoveries.push({ kind, phase, skipped: "phase not reached" });
      breakNumber += 1;
      phaseWaitStartedAt = 0;
    }
    return;
  }
  phaseWaitStartedAt = 0;
  breakNumber += 1;
  nextBreakHand = next.handCount + BREAK_EVERY;
  if (kind.startsWith("kill") || kind === "term") {
    if (!KILL_CMD || !TERM_CMD || !START_CMD) {
      recoveries.push({ kind, phase, skipped: "needs --kill-cmd, --term-cmd and --start-cmd" });
      return;
    }
  }

  counters.breaks += 1;
  const before = progressKey(next);
  console.log(`break ${counters.breaks}: ${kind} at ${phase}, hand ${next.handCount}`);
  if (kind === "kill" || kind === "kill-long" || kind === "term") {
    run(kind === "term" ? TERM_CMD : KILL_CMD);
    if (kind === "kill-long") await sleep(40_000); // longer than a turn: the timer must still fire after
    run(START_CMD);
  } else if (kind === "db") {
    dbDown = true;
    run(`docker pause ${PG_CONTAINER}`);
    await sleep(3_000 + random() * 12_000);
    run(`docker unpause ${PG_CONTAINER}`);
    // Requests stuck on the paused database finish just after; let them land before counting 5xx again.
    setTimeout(() => { dbDown = false; }, 5_000);
  } else {
    const washed = await call(GAME, `/v1/rooms/${slug}/admin/wash-hand`, {}, admin.token);
    if (washed.ok) counters.washes += 1;
    else recoveries.push({ kind, phase, note: `wash refused: ${washed.json?.error}` });
  }

  // Recovered once the table moves past where it broke; the stall check still watches overall.
  const backAt = Date.now();
  while (!stopped && Date.now() - backAt < RECOVERY_MS) {
    await sleep(250);
    if (admin.snapshot && progressKey(admin.snapshot) !== before) break;
  }
  const seconds = Math.round((Date.now() - backAt) / 100) / 10;
  recoveries.push({ kind, phase, hand: next.handCount, recoveredSeconds: seconds });
  appendFileSync(`${OUT}/recoveries.jsonl`, JSON.stringify(recoveries.at(-1)) + "\n");
  if (Date.now() - backAt >= RECOVERY_MS) {
    violation("no_recovery", { kind, phase, hand: next.handCount, waitedSeconds: seconds, status: admin.snapshot?.status, street: admin.snapshot?.currentHand?.street });
  }
}

// ---- metrics -----------------------------------------------------------------------------
writeFileSync(`${OUT}/metrics.csv`, "hand,elapsed_s,actions,p50_ms,p95_ms,runtime_state_bytes,game_rss_kb,ws_bytes\n");
let lastMetricsHand = 0;

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function sample(command) {
  try { return execSync(command, { encoding: "utf8" }).trim(); } catch { return ""; }
}

function recordMetrics(handCount) {
  const window = latencies.splice(0);
  const stateBytes = sample(`docker exec ${PG_CONTAINER} psql -U postgres -d ${option("db", "poker")} -tAc "select pg_column_size(\\"runtimeState\\") from \\"Room\\" where slug='${slug}'"`);
  const pid = GAME_PID_CMD ? sample(GAME_PID_CMD) : "";
  const rss = pid ? sample(`ps -o rss= -p ${pid}`) : "";
  appendFileSync(`${OUT}/metrics.csv`, [handCount, Math.round((Date.now() - startedAt) / 1000), counters.actions, percentile(window, 0.5), percentile(window, 0.95), stateBytes, rss, counters.wsBytes].join(",") + "\n");
}

// ---- real browsers ------------------------------------------------------------------------
const BROWSERS = Number(option("browsers", 0));
const WEB = option("web", "http://localhost:3100");
const browserIssues = { consoleErrors: 0, pageErrors: 0, missingDecisionId: 0, wrongBetAmount: 0, clicks: 0, queuedClicks: 0, samples: [] };
let chromium = null;

function browserIssue(kind, detail) {
  if (browserIssues.samples.length < 40) browserIssues.samples.push({ kind, detail: String(detail).slice(0, 300) });
  appendFileSync(`${OUT}/browser-issues.jsonl`, JSON.stringify({ at: new Date().toISOString(), kind, detail: String(detail).slice(0, 2000) }) + "\n");
}

async function openBrowser(player, browser) {
  const phone = player.index % 5 < 3;
  const context = await browser.newContext(phone
    ? { viewport: { width: player.index % 2 ? 375 : 393, height: player.index % 2 ? 667 : 852 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, permissions: ["camera", "microphone"], userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" }
    : { viewport: { width: 1440, height: 900 }, permissions: ["camera", "microphone"] });
  await context.addInitScript((session) => {
    window.localStorage.setItem("river-club-session", JSON.stringify(session));
    window.sessionStorage.setItem("river-club-mobile-layout-recommendation-dismissed", "1");
  }, player.session);
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") {
      browserIssues.consoleErrors += 1;
      browserIssue("console_error", `${player.name}: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => {
    browserIssues.pageErrors += 1;
    browserIssue("page_error", `${player.name}: ${error.message}`);
  });
  page.on("request", (request) => {
    if (request.method() !== "POST" || !request.url().endsWith("/action")) return;
    const body = JSON.parse(request.postData() ?? "{}");
    if (!body.handId || typeof body.actionCount !== "number") {
      browserIssues.missingDecisionId += 1;
      browserIssue("missing_decision_id", `${player.name}: ${request.postData()}`);
    }
    // Only a bet request answers a "Bet N" click; the label is consumed so later requests are not compared.
    const betLabel = body.actionType === "bet" ? /^bet ([\d,]+)$/.exec(player.lastClickedLabel ?? "") : null;
    player.lastClickedLabel = null;
    if (betLabel && body.amount !== Number(betLabel[1].replaceAll(",", ""))) {
      browserIssues.wrongBetAmount += 1;
      browserIssue("wrong_bet_amount", `${player.name} clicked "${player.lastClickedLabel}" but sent ${body.amount}`);
    }
  });
  await page.goto(`${WEB}/rooms/${slug}`, { waitUntil: "domcontentloaded" });
  player.browser = { page, phone };
  if (flag("media")) {
    const cam = phone ? ".table-chat-mobile-dock__button--cam" : ".table-chat-panel__action-button:text-is('Cam')";
    const mic = phone ? ".table-chat-mobile-dock__button--mic" : ".table-chat-panel__action-button:text-is('Mic')";
    await page.waitForSelector(cam, { timeout: 30_000 }).then(async () => {
      await page.click(cam);
      await page.waitForTimeout(1_500);
      await page.click(mic);
    }).catch((error) => browserIssue("media_toggle", `${player.name}: ${error.message}`));
  }
  void driveBrowser(player);
}

const CLICKABLE = /^(check|fold|call [\d,]+|bet [\d,]+|all-in [\d,]+)$/;

async function driveBrowser(player) {
  const { page } = player.browser;
  let lastDecision = null;
  while (!stopped) {
    await sleep(350);
    const hand = player.snapshot?.currentHand;
    const state = hand?.heroActionState;
    try {
      if (state?.canAct) {
        const decision = `${hand.id}:${hand.actions.length}`;
        if (decision === lastDecision) continue;
        const buttons = page.locator(".table-action-panel__button:visible:not([disabled])");
        // Labels are upper-cased by CSS, so compare in lower case.
        const labels = (await buttons.allInnerTexts()).map((text) => text.trim().replace(/\s+/g, " ").toLowerCase());
        const options = labels.map((label, index) => ({ label, index })).filter((entry) => CLICKABLE.test(entry.label));
        if (options.length === 0) {
          if (player.lastEmptyDecision !== decision) {
            player.lastEmptyDecision = decision;
            browserIssue("no_action_buttons", `${player.name}: [${labels.join(" | ")}]`);
          }
          continue;
        }
        const weight = (label) => label.startsWith("all-in") ? 0.3 : label.startsWith("bet") ? 1.5 : label === "fold" ? (labels.includes("check") ? 0 : 1.5) : 4;
        const total = options.reduce((sum, entry) => sum + weight(entry.label), 0);
        let roll = random() * total;
        const pick = options.find((entry) => (roll -= weight(entry.label)) <= 0) ?? options[0];
        lastDecision = decision;
        player.lastClickedLabel = pick.label;
        browserIssues.clicks += 1;
        await buttons.nth(pick.index).click({ timeout: 3_000 });
      } else if (hand && !hand.foldedAccountIds.includes(player.accountId) && hand.heroHoleCards && random() < 0.02) {
        // Queue a pre-action now and then so the auto-fire path gets exercised.
        const queue = page.locator(".table-action-panel__button.check-fold:visible:not([disabled])");
        if (await queue.count()) {
          browserIssues.queuedClicks += 1;
          player.lastClickedLabel = "Check or Fold";
          await queue.first().click({ timeout: 2_000 });
        }
      }
    } catch (error) {
      browserIssue("drive_error", `${player.name}: ${error.message.split("\n")[0]}`);
    }
  }
}

async function recordBrowserMetrics(handCount) {
  for (const player of players.filter((entry) => entry.browser)) {
    const metrics = await player.browser.page.evaluate(() => ({
      heap: performance.memory?.usedJSHeapSize ?? 0,
      nodes: document.getElementsByTagName("*").length,
      audio: document.getElementsByTagName("audio").length,
      playingVideos: [...document.getElementsByTagName("video")].filter((video) => video.readyState >= 2 && !video.paused).length,
    })).catch(() => null);
    if (metrics) {
      appendFileSync(`${OUT}/browser-metrics.csv`, [handCount, player.name, player.browser.phone ? "phone" : "desktop", metrics.heap, metrics.nodes, metrics.audio, metrics.playingVideos].join(",") + "\n");
    }
    if (handCount % 30 === 0 && (player.index === 0 || player.index === 1 || player.index === 3)) {
      await player.browser.page.screenshot({ path: `${OUT}/hand-${handCount}-${player.name}.png` }).catch(() => undefined);
    }
  }
}

if (BROWSERS > 0) {
  const playwrightDir = process.env.PLAYWRIGHT_DIR ?? `${homedir()}/.cache/poker-shot`;
  chromium = createRequire(`${playwrightDir}/package.json`)("playwright-core").chromium;
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--enable-precise-memory-info", ...(flag("media") ? ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] : [])],
  });
  writeFileSync(`${OUT}/browser-metrics.csv`, "hand,player,device,heap_bytes,dom_nodes,audio_elements,playing_videos\n");
  for (const player of players.slice(0, BROWSERS)) {
    await openBrowser(player, browser);
  }
}

// ---- run ---------------------------------------------------------------------------------
lastProgressAt = Date.now(); // opening browsers can take longer than a stall
players.forEach(connect);
void housekeeping();
void chaos();

while ((admin.snapshot?.handCount ?? 0) < HANDS) {
  await sleep(1_000);
  const handCount = admin.snapshot?.handCount ?? 0;
  if (handCount >= lastMetricsHand + 10) {
    lastMetricsHand = handCount - (handCount % 10);
    recordMetrics(handCount);
    if (BROWSERS > 0) await recordBrowserMetrics(handCount);
    console.log(`hand ${handCount}  actions ${counters.actions}  violations ${violations.length}`);
  }
  if (Date.now() - startedAt > Number(option("max-minutes", 90)) * 60_000) {
    violation("run_timeout", `only reached hand ${handCount}`);
    break;
  }
}

stopped = true;
players.forEach((player) => player.socket?.close());

// ---- ledger: every finished hand must be stored once, and pay out exactly its pot ---------
let ledger = "unreadable";
try {
  // Pause first so no hand finishes between reading the room and reading the database.
  await call(GAME, `/v1/rooms/${slug}/admin/pause`, { isPaused: true }, admin.token);
  await sleep(1_000);
  const final = await must(GAME, `/v1/rooms/${slug}`, null, admin.token, "GET");
  const completed = final.handCount - (final.currentHand ? 1 : 0);
  const sql = `select count(*), count(distinct h."handNumber"), coalesce(max(h."handNumber"), 0),
    count(*) filter (where (h.record->>'totalPot')::int <> (select coalesce(sum((w->>'amountWon')::int), 0) from jsonb_array_elements(h.record->'winners') w))
    from "RoomHandHistory" h join "Room" r on r.id = h."roomId" where r.slug = '${slug}'`;
  const [rows, distinct, maxHand, badPots] = execFileSync("docker", ["exec", PG_CONTAINER, "psql", "-U", "postgres", "-d", option("db", "poker"), "-tAc", sql], { encoding: "utf8" }).trim().split("|").map(Number);
  ledger = { completed, rows, distinct, maxHand, badPots };
  // Washed hands pay nobody and leave no history row.
  if (rows !== completed - counters.washes || distinct !== rows || maxHand > completed || badPots > 0) {
    violation("ledger_mismatch", ledger);
  }
} catch (error) {
  console.warn(`ledger check skipped: ${error.message.split("\n")[0]}`);
}
const summary = {
  slug,
  seed: Number(option("seed", 1)),
  flags: args.filter((arg) => arg.startsWith("--")),
  hands: admin.snapshot?.handCount,
  minutes: Math.round((Date.now() - startedAt) / 600) / 100,
  counters,
  actionErrorSamples: errorSamples,
  browserIssues: BROWSERS > 0 ? browserIssues : undefined,
  ledger,
  recoveries: recoveries.length > 0 ? recoveries : undefined,
  violations: violations.length,
  violationKinds: violations.reduce((kinds, entry) => ({ ...kinds, [entry.kind]: (kinds[entry.kind] ?? 0) + 1 }), {}),
};
writeFileSync(`${OUT}/summary.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(violations.length === 0 ? 0 : 1);
