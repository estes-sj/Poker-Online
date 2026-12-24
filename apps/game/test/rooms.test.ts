import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { prisma } from "../../../packages/db/src/index.js";
import type { RoomSnapshot } from "../src/runtime/room-service.js";
import { buildGameServer } from "../src/server.js";

const { app, registry } = buildGameServer();
let baseUrl = "";
let siteAdmin: Player;

interface Player {
  id: string;
  username: string;
  token: string;
}

beforeAll(async () => {
  await app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  siteAdmin = await createPlayer({ username: "siteadmin" });
});

afterAll(async () => {
  await app.close();
});

async function createPlayer(overrides: { username?: string; isGuest?: boolean } = {}): Promise<Player> {
  const username = overrides.username ?? `player-${randomUUID().slice(0, 12)}`;
  const token = `session_${randomUUID()}`;
  const user = await prisma.user.create({
    data: {
      email: `${username}@example.test`,
      username,
      passwordHash: "unused",
      isGuest: overrides.isGuest ?? false,
      sessions: {
        create: { tokenHash: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 3_600_000) },
      },
    },
  });
  return { id: user.id, username, token };
}

async function request(method: "GET" | "POST", path: string, player?: Player, body?: object) {
  const response = await app.inject({
    method,
    url: `/v1${path}`,
    headers: player ? { authorization: `Bearer ${player.token}` } : {},
    ...(method === "POST" ? { payload: body ?? {} } : {}),
  });
  return { status: response.statusCode, json: response.json() };
}

async function ok(method: "GET" | "POST", path: string, player?: Player, body?: object) {
  const result = await request(method, path, player, body);
  expect(result.status, `${path}: ${JSON.stringify(result.json).slice(0, 200)}`).toBeLessThan(300);
  return result.json;
}

async function createRoom(host: Player, options: object = {}): Promise<string> {
  const room = await ok("POST", "/rooms", host, { name: `Room ${randomUUID()}`, startingStack: 1000, maxPlayers: 6, autoStartNextHand: false, ...options });
  return room.slug;
}

/** Seats the host at seat 0 and every other player through a seat request the host approves. */
async function seatAll(slug: string, players: Player[]) {
  const [host] = players;

  for (const [seatIndex, player] of players.entries()) {
    const snapshot: RoomSnapshot = await ok("POST", `/rooms/${slug}/seat`, player, { displayName: player.username, seatIndex });

    if (player !== host) {
      const seatRequest = snapshot.pendingSeatRequests.find((entry) => entry.accountId === player.id)!;
      await ok("POST", `/rooms/${slug}/seat-request/decision`, host, { requestId: seatRequest.id, approved: true });
    }

    await ok("POST", `/rooms/${slug}/ready`, player, { isReady: true });
  }
}

async function startedTable(playerCount: number, options: object = {}) {
  const players = await Promise.all(Array.from({ length: playerCount }, () => createPlayer()));
  const slug = await createRoom(players[0]!, options);
  await seatAll(slug, players);
  const snapshot: RoomSnapshot = await ok("POST", `/rooms/${slug}/start`, players[0]);
  const actor = (current: RoomSnapshot) => players.find((player) => player.id === current.currentHand!.actorAccountId)!;
  return { slug, players, host: players[0]!, snapshot, actor };
}

async function databaseError(): Promise<Error> {
  return prisma.$queryRawUnsafe("select broken").then(() => new Error("unreachable"), (error: Error) => error);
}

const chipsOnTable = (snapshot: RoomSnapshot) =>
  snapshot.players.reduce((total, player) => total + player.stack, 0) + (snapshot.currentHand?.pot ?? 0);

describe("access", () => {
  it("needs a session to act and ignores an account id in the body", async () => {
    const [host, other] = [await createPlayer(), await createPlayer()];
    expect((await request("POST", "/rooms", undefined, { name: "Nope" })).status).toBe(401);

    const slug = await createRoom(host);
    const response = await request("POST", `/rooms/${slug}/admin/pause`, other, { accountId: host.id, isPaused: true });
    expect(response.status).toBe(400);
    expect(response.json.error).toMatch(/Only the room admin/);
  });

  it("limits every host control to the host", async () => {
    const { slug, players: [host, other] } = await startedTable(2);
    const calls: Array<[string, object]> = [
      ["admin/pause", { isPaused: true }],
      ["admin/wash-hand", {}],
      ["admin/stop", {}],
      ["admin/archive", {}],
      ["admin/remove-player", { targetAccountId: host!.id }],
      ["admin/seat-bot", { seatIndex: 4 }],
      ["start", {}],
    ];

    for (const [path, body] of calls) {
      const response = await request("POST", `/rooms/${slug}/${path}`, other, body);
      expect(response.status, path).toBe(400);
      expect(response.json.error, path).toMatch(/Only the room admin/);
    }
  });

  it("hides a password-protected table until the right password is given", async () => {
    const [host, viewer] = [await createPlayer(), await createPlayer()];
    const slug = await createRoom(host, { password: "open sesame" });

    expect((await ok("GET", `/rooms/${slug}`, viewer)).viewerHasRoomAccess).toBe(false);
    expect((await request("POST", `/rooms/${slug}/seat`, viewer, { displayName: "V", seatIndex: 1 })).status).toBe(400);
    expect((await request("POST", `/rooms/${slug}/join`, viewer, { password: "wrong" })).json.error).toMatch(/incorrect/);
    expect((await ok("POST", `/rooms/${slug}/join`, viewer, { password: "open sesame" })).viewerHasRoomAccess).toBe(true);
    expect((await ok("GET", `/rooms/${slug}`, viewer)).viewerHasRoomAccess).toBe(true);
  });

  it("keeps guests out unless the site and the table allow them", async () => {
    const [host, guest] = [await createPlayer(), await createPlayer({ isGuest: true })];
    const [closed, open] = [await createRoom(host), await createRoom(host, { allowGuests: true })];
    const seat = async (slug: string) => (await request("POST", `/rooms/${slug}/seat`, guest, { displayName: "G", seatIndex: 1 })).status;

    expect((await request("POST", "/admin/settings", host, { guestMode: "all" })).status).toBe(403);
    await ok("POST", "/admin/settings", siteAdmin, { guestMode: "per-room" });
    expect([await seat(closed), await seat(open)]).toEqual([400, 200]);

    await ok("POST", "/admin/settings", siteAdmin, { guestMode: "off" });
    expect(await seat(open)).toBe(400);
    expect((await request("POST", "/rooms", guest, { name: "Guest room" })).status).toBe(400);
  });

  it("lists a player's own seats and results, and nobody else's", async () => {
    const { slug, players: [host, other], actor, snapshot } = await startedTable(2);
    await ok("POST", `/rooms/${slug}/action`, actor(snapshot), { actionType: "fold" });
    const mine = await Promise.all([host!, other!].map(async (player) => (await ok("GET", "/me/rooms", player)).find((room: { slug: string }) => room.slug === slug)));
    expect(mine[0].netResult).toBe(mine[0].stack - 1000);
    expect(mine[0].netResult).not.toBe(0);
    expect(mine[1].netResult).toBe(-mine[0].netResult);
    expect((await ok("GET", "/me/rooms", await createPlayer())).some((room: { slug: string }) => room.slug === slug)).toBe(false);
    expect((await request("GET", "/me/rooms")).status).toBe(401);
  });

  it("lists public tables only", async () => {
    const host = await createPlayer();
    const [listed, hidden] = [await createRoom(host), await createRoom(host, { isPubliclyListed: false })];
    const slugs = (await ok("GET", "/rooms")).map((room: { slug: string }) => room.slug);

    expect(slugs).toContain(listed);
    expect(slugs).not.toContain(hidden);
  });
});

describe("seating", () => {
  it("rejects seats that do not exist, before the host has to answer", async () => {
    const [host, player] = [await createPlayer(), await createPlayer()];
    const slug = await createRoom(host);

    for (const seatIndex of [-1, 6, 1.5]) {
      expect((await request("POST", `/rooms/${slug}/seat`, player, { displayName: "P", seatIndex })).status, `seat ${seatIndex}`).toBe(400);
    }

    expect((await ok("GET", `/rooms/${slug}`, host)).pendingSeatRequests).toEqual([]);
  });

  it("signs chat messages with the sender's own name", async () => {
    const [host, viewer] = [await createPlayer(), await createPlayer()];
    const slug = await createRoom(host);
    const snapshot = await ok("POST", `/rooms/${slug}/chat`, viewer, { content: "I fold every hand", displayName: host.username });
    expect(snapshot.chatMessages.at(-1).displayName).toBe(viewer.username);
  });

  it("gives a contested seat to one player", async () => {
    const [host, first, second] = [await createPlayer(), await createPlayer(), await createPlayer()];
    const slug = await createRoom(host);
    await ok("POST", `/rooms/${slug}/seat`, first, { displayName: "First", seatIndex: 2 });
    const pending: RoomSnapshot = await ok("POST", `/rooms/${slug}/seat`, second, { displayName: "Second", seatIndex: 2 });
    const requestIds = [first, second].map((player) => pending.pendingSeatRequests.find((entry) => entry.accountId === player.id)!.id);
    const decisions = await Promise.all(requestIds.map((requestId) =>
      request("POST", `/rooms/${slug}/seat-request/decision`, host, { requestId, approved: true })));

    expect(decisions.map((decision) => decision.status).sort()).toEqual([200, 400]);
    expect((await ok("GET", `/rooms/${slug}`, host)).players).toHaveLength(1);
  });

  it("keeps every chat message sent at the same time", async () => {
    const host = await createPlayer();
    const slug = await createRoom(host);
    await seatAll(slug, [host]);
    await Promise.all(Array.from({ length: 10 }, (_, index) => ok("POST", `/rooms/${slug}/chat`, host, { content: `message ${index}` })));

    const contents = (await ok("GET", `/rooms/${slug}`, host)).chatMessages.map((message: { content: string }) => message.content);
    expect(new Set(contents).size).toBe(10);
  });
});

describe("playing a hand", () => {
  it("shows each player only their own cards", async () => {
    const { slug, players } = await startedTable(3);
    const outsider = await createPlayer();
    const views: RoomSnapshot[] = await Promise.all(players.map((player) => ok("GET", `/rooms/${slug}`, player)));
    const hands = views.map((view) => JSON.stringify(view.currentHand!.heroHoleCards));

    expect(new Set(hands).size).toBe(3);
    views.forEach((view, index) => {
      const others = hands.filter((_, other) => other !== index);
      others.forEach((cards) => expect(JSON.stringify(view)).not.toContain(cards));
    });
    expect((await ok("GET", `/rooms/${slug}`, outsider)).currentHand.heroHoleCards).toBeNull();
    expect((await ok("GET", `/rooms/${slug}`)).currentHand.heroHoleCards).toBeNull();
  });

  it("plays to showdown and keeps every chip", async () => {
    const { slug, snapshot, actor } = await startedTable(3);
    let current = snapshot;

    for (let step = 0; current.currentHand && step < 30; step += 1) {
      expect(chipsOnTable(current)).toBe(3000);
      const player = actor(current);
      const view: RoomSnapshot = await ok("GET", `/rooms/${slug}`, player);
      const actionType = view.currentHand!.heroActionState!.allowedActions.includes("check") ? "check" : "call";
      current = await ok("POST", `/rooms/${slug}/action`, player, { actionType });
    }

    expect(current.currentHand).toBeNull();
    expect(chipsOnTable(current)).toBe(3000);
    expect(current.lastCompletedHand!.board).toHaveLength(5);
  });

  it("rejects a move out of turn, a stale move and a double tap", async () => {
    const { slug, players, snapshot, actor } = await startedTable(3);
    const player = actor(snapshot);
    const waiting = players.find((entry) => entry !== player)!;
    const move = { actionType: "call", handId: snapshot.currentHand!.id, actionCount: snapshot.currentHand!.actions.length };

    expect((await request("POST", `/rooms/${slug}/action`, waiting, { actionType: "call" })).status).toBe(400);
    expect((await request("POST", `/rooms/${slug}/action`, player, { ...move, handId: "old-hand" })).status).toBe(400);

    const taps = await Promise.all([1, 2].map(() => request("POST", `/rooms/${slug}/action`, player, move)));
    expect(taps.map((tap) => tap.status).sort()).toEqual([200, 400]);
  });

  it("refunds everyone when the host washes the hand", async () => {
    const { slug, host, snapshot, actor } = await startedTable(2);
    await ok("POST", `/rooms/${slug}/action`, actor(snapshot), { actionType: "call" });
    const washed: RoomSnapshot = await ok("POST", `/rooms/${slug}/admin/wash-hand`, host);

    expect(washed.currentHand).toBeNull();
    expect(washed.players.map((player) => player.stack)).toEqual([1000, 1000]);
  });

  it("blocks moves while paused", async () => {
    const { slug, host, snapshot, actor } = await startedTable(2);
    await ok("POST", `/rooms/${slug}/admin/pause`, host, { isPaused: true });
    expect((await request("POST", `/rooms/${slug}/action`, actor(snapshot), { actionType: "call" })).status).toBe(400);

    await ok("POST", `/rooms/${slug}/admin/pause`, host, { isPaused: false });
    expect((await request("POST", `/rooms/${slug}/action`, actor(snapshot), { actionType: "call" })).status).toBe(200);
  });

  it("archives a played table with its hands and then freezes it", async () => {
    const { slug, host, snapshot, actor } = await startedTable(2);
    expect((await request("POST", `/rooms/${slug}/admin/archive`, host)).status).toBe(400);

    await ok("POST", `/rooms/${slug}/action`, actor(snapshot), { actionType: "fold" });
    const archived: RoomSnapshot = await ok("POST", `/rooms/${slug}/admin/archive`, host);
    expect(archived.archive!.hands).toHaveLength(1);
    expect((await request("POST", `/rooms/${slug}/chat`, host, { content: "hello" })).status).toBe(400);
  });
});

describe("timers", () => {
  const options = {
    blindSchedule: [{ level: 1, smallBlind: 10, bigBlind: 20, durationMinutes: 60 }],
    autoStartNextHand: true,
    autoStartDelaySeconds: 1,
    turnSeconds: 1,
    timeBankSeconds: 0,
    timeBankRefillHands: null,
    isPubliclyListed: false,
    minBuyInAmount: 1000,
    maxBuyInRule: { kind: "fixed_amount", value: 5000 },
    revealAllShowdownHands: false,
    runItTwiceEnabled: true,
    suggestedGesturesEnabled: false,
    suggestedGesturePromptProbability: 0,
    botSuggestedGestureReactionProbability: 0,
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never applies a timeout to the player's next decision when they act at the buzzer", async () => {
    const { slug, host, snapshot, actor } = await startedTable(2, { blindSchedule: options.blindSchedule });
    const smallBlind = actor(snapshot);
    const raised: RoomSnapshot = await ok("POST", `/rooms/${slug}/action`, smallBlind, { actionType: "raise", amount: 60 });
    const bigBlind = actor(raised);
    const read = registry.getRoomSnapshot.bind(registry);
    let calledAtBuzzer = false;

    // The timeout looks up what the big blind may do; the big blind's call lands right after that.
    vi.spyOn(registry, "getRoomSnapshot").mockImplementation(async (roomSlug, accountId) => {
      const result = await read(roomSlug, accountId);

      if (roomSlug === slug && accountId === bigBlind.id && !calledAtBuzzer) {
        calledAtBuzzer = true;
        await ok("POST", `/rooms/${slug}/action`, bigBlind, { actionType: "call" });
      }

      return result;
    });
    await ok("POST", `/rooms/${slug}/admin/options`, host, options);
    await expect.poll(() => calledAtBuzzer, { timeout: 5000 }).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));

    // The big blind is first to act on the flop, so a leftover fold would end the hand here.
    const after: RoomSnapshot = await ok("GET", `/rooms/${slug}`, bigBlind);
    expect(after.currentHand?.street).toBe("flop");
    expect(after.currentHand?.actorAccountId).toBe(bigBlind.id);
  });

  it("still times a player out when the database fails at that moment", async () => {
    const { slug, host, snapshot } = await startedTable(2);
    const error = await databaseError();
    await ok("POST", `/rooms/${slug}/admin/options`, host, options);
    vi.spyOn(registry, "actOnHand").mockRejectedValueOnce(error);

    await expect.poll(async () => (await ok("GET", `/rooms/${slug}`)).lastCompletedHand?.handId, { timeout: 8000 }).toBe(snapshot.currentHand!.id);
  });

  it("still deals the next hand when the database fails at that moment", async () => {
    const { slug, host, snapshot, actor } = await startedTable(2);
    const error = await databaseError();
    await ok("POST", `/rooms/${slug}/admin/options`, host, { ...options, turnSeconds: null });
    const startHand = vi.spyOn(registry, "startHand").mockRejectedValueOnce(error);
    await ok("POST", `/rooms/${slug}/action`, actor(snapshot), { actionType: "fold" });

    await expect.poll(async () => (await ok("GET", `/rooms/${slug}`)).handCount, { timeout: 8000 }).toBe(2);
    expect(startHand).toHaveBeenCalledTimes(2);
  });
});

describe("server errors", () => {
  it("never shows a player database details", async () => {
    const { slug, host } = await startedTable(2);
    const error = await databaseError();
    expect(error.message).toMatch(/prisma/i);
    vi.spyOn(registry, "postChatMessage").mockRejectedValueOnce(error);
    vi.spyOn(registry, "authenticate").mockResolvedValueOnce({ id: host.id, username: host.username }).mockRejectedValueOnce(error);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await request("POST", `/rooms/${slug}/chat`, host, { content: "hi" });
      expect(response.json).toEqual({ error: "The game server had a problem. Try again." });
    }

    vi.restoreAllMocks();
  });
});

describe("a chatty table", () => {
  /** Keeps the room busy with a message every 100ms until the callback resolves. */
  async function whileChatting<T>(slug: string, player: Player, task: () => Promise<T>): Promise<T> {
    let isDone = false;
    const chatter = (async () => {
      while (!isDone) {
        await ok("POST", `/rooms/${slug}/chat`, player, { content: "come on" });
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })();

    try {
      return await task();
    } finally {
      isDone = true;
      await chatter;
    }
  }

  it("still runs out the board after a run it twice vote", async () => {
    const { slug, host, players, snapshot, actor } = await startedTable(2);
    const shoved: RoomSnapshot = await ok("POST", `/rooms/${slug}/action`, actor(snapshot), { actionType: "all_in" });
    const called: RoomSnapshot = await ok("POST", `/rooms/${slug}/action`, actor(shoved), { actionType: "all_in" });
    expect(called.currentHand!.runItTwicePrompt).not.toBeNull();

    await whileChatting(slug, host, async () => {
      await Promise.all(players.map((player) => ok("POST", `/rooms/${slug}/run-it-twice`, player, { willing: true })));
      await expect.poll(async () => (await ok("GET", `/rooms/${slug}`)).currentHand, { timeout: 5000 }).toBeNull();
    });
    expect((await ok("GET", `/rooms/${slug}`)).lastCompletedHand.allInRunout.runouts).toHaveLength(2);
  });

  it("does not hold up a bot's turn", async () => {
    const host = await createPlayer();
    const slug = await createRoom(host);
    await seatAll(slug, [host]);
    await ok("POST", `/rooms/${slug}/admin/seat-bot`, host, { seatIndex: 1 });
    const started: RoomSnapshot = await ok("POST", `/rooms/${slug}/start`, host);

    if (started.currentHand!.actorAccountId === host.id) {
      await ok("POST", `/rooms/${slug}/action`, host, { actionType: "call" });
    }

    const before = (await ok("GET", `/rooms/${slug}`)).currentHand.actions.length;
    await whileChatting(slug, host, () =>
      expect.poll(async () => (await ok("GET", `/rooms/${slug}`)).currentHand?.actions.length, { timeout: 5000 }).not.toBe(before));
  });
});

describe("a full table mashing buttons", () => {
  it("keeps every chip and keeps dealing", async () => {
    const players = await Promise.all(Array.from({ length: 10 }, () => createPlayer()));
    const [host] = players;
    const slug = await createRoom(host!, { maxPlayers: 10, autoStartNextHand: true, autoStartDelaySeconds: 0 });
    await seatAll(slug, players);
    const sockets = players.map(() => new WebSocket(`ws://${baseUrl}/ws`));
    const latest = new Map<string, RoomSnapshot>();
    const problems: string[] = [];
    const latencies: number[] = [];
    let handCount = 0;
    let lastProgress = "";
    let lastProgressAt = Date.now();
    let longestWaitMs = 0;

    const check = (snapshot: RoomSnapshot) => {
      const bought = Object.values(snapshot.buyInState.buyInTotalByAccount).reduce((sum, value) => sum + value, 0);
      const cashedOut = Object.values(snapshot.ledgerState.buyOutByAccount).reduce((sum, value) => sum + value, 0);

      if (bought !== chipsOnTable(snapshot) + cashedOut) {
        problems.push(`hand ${snapshot.handCount}: bought ${bought}, on table ${chipsOnTable(snapshot)}, cashed out ${cashedOut}`);
      }

      if (snapshot.handCount < handCount) {
        problems.push(`hand count went from ${handCount} to ${snapshot.handCount}`);
      }

      handCount = Math.max(handCount, snapshot.handCount);
      const progress = `${snapshot.handCount}:${snapshot.currentHand?.actions.length}:${snapshot.currentHand?.street}`;

      if (progress !== lastProgress) {
        longestWaitMs = Math.max(longestWaitMs, Date.now() - lastProgressAt);
        [lastProgress, lastProgressAt] = [progress, Date.now()];
      }
    };

    await Promise.all(sockets.map((socket, index) => new Promise((resolve) => {
      socket.once("open", () => socket.send(JSON.stringify({ type: "subscribe_room", slug, sessionToken: players[index]!.token })));
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString());

        if (message.type === "room_snapshot") {
          latest.set(players[index]!.id, message.payload);

          if (index === 0) {
            check(message.payload);
          }

          resolve(null);
        }
      });
    })));

    await ok("POST", `/rooms/${slug}/start`, host);
    const deadline = Date.now() + 12_000;
    const pick = <T>(items: readonly T[]) => items[Math.floor(Math.random() * items.length)]!;

    // Every player fires the same move two or three times at once, mixed with everything else they can press.
    await Promise.all(players.map(async (player, index) => {
      while (Date.now() < deadline) {
        const snapshot = latest.get(player.id)!;
        const seated = snapshot.players.find((entry) => entry.accountId === player.id);
        const state = snapshot.currentHand?.heroActionState;
        const moves: Array<[string, object]> = [];

        if (state?.canAct) {
          const actionType = pick(state.allowedActions.filter((action) => action !== "fold" || Math.random() < 0.3).concat(state.allowedActions.includes("check") ? "check" : "call"));
          const move = { actionType, amount: state.minRaiseTo ?? undefined, handId: snapshot.currentHand!.id, actionCount: snapshot.currentHand!.actions.length };
          moves.push(["action", move], ["action", move], ["action", { actionType: "fold", handId: move.handId, actionCount: move.actionCount }]);
        } else {
          moves.push(["action", { actionType: "check", handId: snapshot.currentHand?.id, actionCount: snapshot.currentHand?.actions.length }]);
        }

        if (snapshot.currentHand?.runItTwicePrompt) {
          moves.push(["run-it-twice", { willing: Math.random() < 0.7 }], ["run-it-twice", { willing: false }]);
        }

        if (seated?.stack === 0) {
          moves.push(["rebuy", { amount: 1000 }], ["rebuy", { amount: 1000 }]);
        }

        if (!seated) {
          moves.push(["seat", { displayName: "Back", seatIndex: pick([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) }]);
        } else if (!seated.isReady) {
          moves.push(["ready", { isReady: true }]);
        }

        if (Math.random() < 0.3) {
          moves.push(pick<[string, object]>([
            ["chat", { content: "gg" }],
            ["react", { emoji: "🔥" }],
            ["sit-out", { isSittingOut: Math.random() < 0.2 }],
            ["sit-out", { isSittingOut: false }],
            ["leave-seat", {}],
          ]));
        }

        if (index === 0) {
          snapshot.pendingSeatRequests.forEach((entry) => moves.push(["seat-request/decision", { requestId: entry.id, approved: true }]));
          snapshot.pendingRebuyRequests.forEach((entry) => moves.push(["rebuy-request/decision", { requestId: entry.id, approved: true }], ["rebuy-request/decision", { requestId: entry.id, approved: true }]));
          moves.push(["start", {}]);

          // A pause and a resume sent together can land in either order.
          if (snapshot.status === "paused") {
            moves.push(["admin/pause", { isPaused: false }]);
          }

          if (Math.random() < 0.05) {
            moves.push(["admin/wash-hand", {}], ["admin/pause", { isPaused: true }], ["admin/pause", { isPaused: false }]);
          }
        }

        const sentAt = Date.now();
        const results = await Promise.all(moves.map(([path, body]) => request("POST", `/rooms/${slug}/${path}`, player, body)));
        latencies.push(Date.now() - sentAt);
        results.filter((result) => result.status >= 500 || /prisma|undefined/i.test(result.json.error ?? "")).forEach((result) => problems.push(JSON.stringify(result.json)));
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 150));
      }
    }));

    sockets.forEach((socket) => socket.close());
    latencies.sort((left, right) => left - right);
    console.log(`mashed ${handCount} hands, longest wait ${longestWaitMs}ms, median reply ${latencies[Math.floor(latencies.length / 2)]}ms, slowest ${latencies.at(-1)}ms, rounds ${latencies.length}`);
    expect(problems.slice(0, 5)).toEqual([]);
    expect(handCount).toBeGreaterThan(1);
    // Everyone answers at once, so only the 1.2s pause after a run it twice vote may hold the table up.
    expect(Math.max(longestWaitMs, Date.now() - lastProgressAt)).toBeLessThan(4000);
  }, 40_000);
});

describe("live updates", () => {
  function connect() {
    const socket = new WebSocket(`ws://${baseUrl}/ws`);
    const messages: Array<{ type: string; message?: string; payload?: RoomSnapshot }> = [];
    socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
    const send = (message: object | string) => socket.send(typeof message === "string" ? message : JSON.stringify(message));
    const opened = new Promise((resolve) => socket.once("open", resolve));
    return { socket, messages, send, opened };
  }

  it("sends each player their own view of a move", async () => {
    const { slug, players, snapshot, actor } = await startedTable(2);
    const clients = players.map(() => connect());
    const spectator = connect();
    const all = [...clients, spectator];

    try {
      await Promise.all(all.map((client) => client.opened));
      clients.forEach((client, index) => client.send({ type: "subscribe_room", slug, sessionToken: players[index]!.token }));
      spectator.send({ type: "subscribe_room", slug });
      await expect.poll(() => all.every((client) => client.messages.some((message) => message.type === "room_snapshot"))).toBe(true);

      await ok("POST", `/rooms/${slug}/action`, actor(snapshot), { actionType: "call" });
      const latest = (client: ReturnType<typeof connect>) => client.messages.filter((message) => message.type === "room_snapshot").at(-1)!.payload!;
      const actionCount = snapshot.currentHand!.actions.length + 1;
      await expect.poll(() => all.map((client) => latest(client).currentHand?.actions.length)).toEqual([actionCount, actionCount, actionCount]);

      expect(latest(clients[0]!).currentHand!.heroHoleCards).not.toEqual(latest(clients[1]!).currentHand!.heroHoleCards);
      expect(latest(spectator).currentHand!.heroHoleCards).toBeNull();
    } finally {
      all.forEach((client) => client.socket.close());
    }
  });

  it("answers bad messages with an error and stays open", async () => {
    const client = connect();

    try {
      await client.opened;
      client.send("not json");
      client.send({ type: "subscribe_room", slug: "no-such-room" });
      client.send({ type: "seat_player", slug: "no-such-room", displayName: "X", seatIndex: 0 });
      await expect.poll(() => client.messages.filter((message) => message.type === "error").length).toBe(3);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      client.socket.close();
    }
  });
});

describe("site admin", () => {
  it("runs a club from creation to recorded game, and nobody else can", async () => {
    const [winner, loser] = [await createPlayer(), await createPlayer()];

    for (const path of ["/admin/clubs", "/admin/rooms", "/admin/settings", "/admin/users/search?query=player"]) {
      expect((await request("GET", path, winner)).status, path).toBe(403);
    }

    const club = await ok("POST", "/admin/clubs", siteAdmin, { name: `Club ${randomUUID()}` });
    await ok("POST", `/admin/clubs/${club.clubId}/members`, siteAdmin, { accountId: winner.id });
    await ok("POST", `/admin/clubs/${club.clubId}/members`, siteAdmin, { accountId: loser.id });
    await ok("POST", `/admin/clubs/${club.clubId}/games`, siteAdmin, {
      label: "Friday",
      playedAt: new Date().toISOString(),
      entries: [
        { accountId: winner.id, displayName: "Winner", totalBuyIn: 1000, cashOut: 1500 },
        { accountId: loser.id, displayName: "Loser", totalBuyIn: 1000, cashOut: 500 },
      ],
    });

    const details = await ok("GET", `/clubs/${club.slug}`);
    const profit = Object.fromEntries(details.leaderboard.map((entry: { accountId: string; totalProfit: number }) => [entry.accountId, entry.totalProfit]));
    expect(profit).toMatchObject({ [winner.id]: 500, [loser.id]: -500 });
    expect(details.gameHistory).toHaveLength(1);
  });

  it("deletes rooms and closes their sockets", async () => {
    const host = await createPlayer();
    const slug = await createRoom(host);
    const room = await prisma.room.findUniqueOrThrow({ where: { slug } });
    const socket = new WebSocket(`ws://${baseUrl}/ws`);
    await new Promise((resolve) => socket.once("open", resolve));
    const subscribed = new Promise((resolve) => socket.on("message", (data) => data.toString().includes("room_snapshot") && resolve(null)));
    socket.send(JSON.stringify({ type: "subscribe_room", slug }));
    await subscribed;
    const closed = new Promise((resolve) => socket.once("close", resolve));

    await ok("POST", "/admin/rooms/delete", siteAdmin, { roomIds: [room.id] });
    await closed;
    expect((await request("GET", `/rooms/${slug}`, host)).status).toBe(404);
  });
});
