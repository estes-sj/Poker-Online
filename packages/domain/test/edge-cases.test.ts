import { describe, expect, it } from "vitest";

import { buildDeck, type Card } from "../src/cards";
import { compareEvaluatedHands, evaluateHoldemHand } from "../src/hand-evaluator";
import {
  applyPlayerAction,
  createTable,
  finishHand,
  getPlayerActionState,
  seatPlayer,
  setPlayerReady,
  startHand,
  type TableState,
} from "../src/table";

const SUIT_BY_LETTER = { c: "clubs", d: "diamonds", h: "hearts", s: "spades" } as const;

function card(text: string): Card {
  return { rank: text[0] as Card["rank"], suit: SUIT_BY_LETTER[text[1] as keyof typeof SUIT_BY_LETTER] };
}

function cards(text: string): Card[] {
  return text.split(" ").map(card);
}

// Builds a deck that deals the given hole cards (in dealing order, starting from the small blind)
// and then the given five board cards, with burns in between.
function stackedDeck(holes: string[], board: string): Card[] {
  const holeCards = holes.map(cards);
  const boardCards = cards(board);
  const top = [
    ...holeCards.map((pair) => pair[0]!),
    ...holeCards.map((pair) => pair[1]!),
  ];
  const used = new Set([...top, ...boardCards].map((entry) => `${entry.rank}${entry.suit}`));
  const filler = buildDeck().filter((entry) => !used.has(`${entry.rank}${entry.suit}`));
  const burn = () => filler.shift()!;
  return [
    ...top,
    burn(), ...boardCards.slice(0, 3),
    burn(), boardCards[3]!,
    burn(), boardCards[4]!,
    ...filler,
  ];
}

function buildTable(stacks: number[], options: { deck?: Card[]; runItTwice?: boolean; smallBlind?: number; bigBlind?: number; ante?: number } = {}): TableState {
  let table = createTable({
    slug: "edge",
    name: "Edge",
    adminAccountId: "a",
    visibility: "private",
    maxPlayers: 10,
    startingStack: 10_000,
    blindSchedule: [{ level: 1, smallBlind: options.smallBlind ?? 100, bigBlind: options.bigBlind ?? 200, ante: options.ante, durationMinutes: 20 }],
    autoStartNextHand: false,
    autoStartDelaySeconds: 0,
    runItTwiceEnabled: options.runItTwice ?? false,
    passwordProtected: false,
  });

  stacks.forEach((stack, seatIndex) => {
    const accountId = "abcdefghij"[seatIndex]!;
    table = seatPlayer(table, { accountId, displayName: accountId, seatIndex, stack });
    table = setPlayerReady(table, accountId, true);
  });

  return startHand(table, { random: () => 0.3, deck: options.deck });
}

function stack(table: TableState, accountId: string): number {
  return table.players.find((player) => player.accountId === accountId)!.stack;
}

function chips(table: TableState): number {
  return table.players.reduce((sum, player) => sum + player.stack, 0) + (table.currentHand?.pot ?? 0);
}

describe("side pots", () => {
  it("pays four all-in levels to the right players", () => {
    // Button a, small blind b, big blind c, first to act d. Dealing starts at b.
    const deck = stackedDeck(["Kh Kd", "Qh Qd", "7d 8c", "As Ac"], "2c 5d 9h Js 3s");
    let table = buildTable([1_000, 3_000, 6_000, 10_000], { deck });

    table = applyPlayerAction(table, { accountId: "d", type: "all_in" });
    table = applyPlayerAction(table, { accountId: "a", type: "all_in" });
    table = applyPlayerAction(table, { accountId: "b", type: "all_in" });
    table = applyPlayerAction(table, { accountId: "c", type: "all_in" });

    expect(table.currentHand).toBeNull();
    expect(stack(table, "a")).toBe(4_000);
    expect(stack(table, "b")).toBe(6_000);
    expect(stack(table, "c")).toBe(6_000);
    expect(stack(table, "d")).toBe(4_000);
  });

  it("returns the excess to a big blind who folds instead of checking behind a short all-in", () => {
    let table = buildTable([10_000, 10_000, 10_000, 150]);

    table = applyPlayerAction(table, { accountId: "d", type: "all_in" });
    table = applyPlayerAction(table, { accountId: "a", type: "fold" });
    table = applyPlayerAction(table, { accountId: "b", type: "fold" });
    table = applyPlayerAction(table, { accountId: "c", type: "fold" });

    expect(table.currentHand).toBeNull();
    expect(stack(table, "d")).toBe(400);
    expect(stack(table, "c")).toBe(9_850);
    expect(chips(table)).toBe(30_150);
  });

  it("gives the odd chip of a split pot to the first winner left of the button", () => {
    // Board plays for everyone: a broadway straight.
    const deck = stackedDeck(["2c 3d", "4h 5s", "6c 7d"], "As Kd Qh Jc Ts");
    let table = buildTable([10_000, 10_000, 10_000], { deck, smallBlind: 25, bigBlind: 50 });

    table = applyPlayerAction(table, { accountId: "a", type: "call" });
    table = applyPlayerAction(table, { accountId: "b", type: "fold" });
    table = applyPlayerAction(table, { accountId: "c", type: "check" });
    for (let street = 0; street < 3; street += 1) {
      table = applyPlayerAction(table, { accountId: "c", type: "check" });
      table = applyPlayerAction(table, { accountId: "a", type: "check" });
    }

    expect(table.currentHand).toBeNull();
    expect(table.lastCompletedHand?.totalPot).toBe(125);
    expect(stack(table, "c")).toBe(10_013);
    expect(stack(table, "a")).toBe(10_012);
  });
});

describe("short all-ins", () => {
  it("does not let a player who already acted re-raise a short all-in", () => {
    let table = buildTable([10_000, 700, 10_000]);

    table = applyPlayerAction(table, { accountId: "a", type: "raise", amount: 600 });
    table = applyPlayerAction(table, { accountId: "b", type: "all_in" });
    table = applyPlayerAction(table, { accountId: "c", type: "call" });

    const state = getPlayerActionState(table, "a");
    expect(state?.callAmount).toBe(100);
    expect(state?.minRaiseTo).toBeNull();
    expect(state?.allowedActions).toEqual(["fold", "call"]);
    expect(() => applyPlayerAction(table, { accountId: "a", type: "raise", amount: 1_100 })).toThrow();
    expect(() => applyPlayerAction(table, { accountId: "a", type: "all_in" })).toThrow();
  });

  it("reopens betting when short all-ins add up to a full raise", () => {
    let table = buildTable([10_000, 700, 1_100]);

    table = applyPlayerAction(table, { accountId: "a", type: "raise", amount: 600 });
    table = applyPlayerAction(table, { accountId: "b", type: "all_in" });
    table = applyPlayerAction(table, { accountId: "c", type: "all_in" });

    expect(getPlayerActionState(table, "a")?.allowedActions).toContain("all_in");
  });

  it("still lets a player call all-in for less after a short all-in", () => {
    let table = buildTable([10_000, 700, 10_000, 650]);

    // Button a, small blind b, big blind c, d first.
    table = applyPlayerAction(table, { accountId: "d", type: "call" });
    table = applyPlayerAction(table, { accountId: "a", type: "raise", amount: 600 });
    table = applyPlayerAction(table, { accountId: "b", type: "all_in" });
    table = applyPlayerAction(table, { accountId: "c", type: "call" });

    expect(getPlayerActionState(table, "d")?.allowedActions).toEqual(["fold", "all_in"]);
  });
});

describe("short blinds", () => {
  it("keeps the full big blind as the price to call when the big blind is short", () => {
    const table = buildTable([10_000, 10_000, 120, 10_000]);
    const state = getPlayerActionState(table, "d");

    expect(table.currentHand?.currentBet).toBe(200);
    expect(state?.callAmount).toBe(200);
    expect(state?.minRaiseTo).toBe(400);
  });

  it("only asks the heads-up button to match a short big blind", () => {
    let table = buildTable([10_000, 120]);

    expect(getPlayerActionState(table, "a")?.callAmount).toBe(20);
    table = applyPlayerAction(table, { accountId: "a", type: "call" });

    expect(table.currentHand).toBeNull();
    expect(chips(table)).toBe(10_120);
  });

  it("finishes a hand where everyone is all-in from the blinds", () => {
    const table = buildTable([80, 60]);

    expect(table.currentHand).toBeNull();
    expect(table.lastCompletedHand?.winningReason).toBe("showdown");
    expect(chips(table)).toBe(140);
  });

  it("offers run it twice when everyone is all-in from the blinds and antes", () => {
    const table = buildTable([10, 40, 50], { runItTwice: true, ante: 10 });

    expect(table.currentHand?.runItTwicePrompt?.eligibleAccountIds).toEqual(["a", "b", "c"]);
  });
});

describe("washing a hand", () => {
  it("refunds every chip put in, antes and blinds included", () => {
    let table = buildTable([10_000, 10_000, 10_000, 10_000], { ante: 25 });

    table = applyPlayerAction(table, { accountId: "d", type: "raise", amount: 600 });
    table = applyPlayerAction(table, { accountId: "a", type: "call" });
    table = finishHand(table);

    expect(table.currentHand).toBeNull();
    expect(table.players.map((player) => player.stack)).toEqual([10_000, 10_000, 10_000, 10_000]);
  });
});

describe("hand evaluator", () => {
  const evaluate = (text: string) => evaluateHoldemHand(cards(text));
  const compare = (left: string, right: string) => Math.sign(compareEvaluatedHands(evaluate(left), evaluate(right)));

  it("ranks the wheel as the lowest straight", () => {
    expect(evaluate("Ah 2d 3c 4s 5h Kd Kc").category).toBe(4);
    expect(compare("Ah 2d 3c 4s 5h 9d 9c", "2h 3d 4c 5s 6h 9d 9c")).toBe(-1);
  });

  it("orders the categories", () => {
    expect(compare("Ah Kh 2h 7h 9h 3c 4d", "9c Td Jh Qs Kh 2c 2d")).toBe(1);
    expect(compare("Kh Kd Kc Qh Qd Qc 2s", "Ah Kh Qh Jh 9h 2c 3d")).toBe(1);
    expect(compare("9h Th Jh Qh Kh 2c 2d", "Ac Ad Ah As Kd 2c 3d")).toBe(1);
  });

  it("builds a full house from two sets of trips", () => {
    const hand = evaluate("Kh Kd Kc Qh Qd Qc 2s");
    expect(hand.category).toBe(6);
    expect(hand.tiebreakers.slice(0, 2)).toEqual([13, 12]);
  });

  it("uses kickers and splits identical hands", () => {
    expect(compare("Ah Ad Kc 7s 4h 3d 2c", "As Ac Qc 7d 4s 3h 2d")).toBe(1);
    expect(compare("As Kd Qh Jc Ts 2c 3d", "As Kd Qh Jc Ts 4h 5s")).toBe(0);
    expect(compare("Ah Kh Qd Jc 9s 3d 2c", "Ad Kd Qs Jh 8c 3s 2h")).toBe(1);
  });
});
