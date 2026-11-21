import { describe, expect, it } from "vitest";

import {
  addPlayerChips,
  applyPlayerAction,
  applyRunItTwiceDecision,
  createTable,
  expirePendingRunItTwiceDecision,
  getActivePlayers,
  getPlayerActionState,
  leaveSeat,
  resolvePendingRunItTwiceDecision,
  seatPlayer,
  setPlayerConnection,
  setPlayerReady,
  setPlayerSittingOut,
  startHand,
  type PlayerActionInput,
  type TableState,
} from "../src/table";

// Plays long randomized 10-seat sessions and checks table invariants after every step.
// FUZZ_HANDS and FUZZ_SEED override the defaults; a failure prints the seed and recent actions.
const HANDS = Number(process.env.FUZZ_HANDS ?? 2_000);
const SEEDS = process.env.FUZZ_SEED ? [Number(process.env.FUZZ_SEED)] : [1, 2, 3, 4];
const MAX_STEPS_PER_HAND = 400;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function totalChips(table: TableState): number {
  return table.players.reduce((sum, player) => sum + player.stack, 0) + (table.currentHand?.pot ?? 0);
}

function checkInvariants(table: TableState, expectedChips: number): void {
  for (const player of table.players) {
    if (!Number.isInteger(player.stack) || player.stack < 0) {
      throw new Error(`Bad stack ${player.stack} for ${player.accountId}`);
    }
  }

  if (totalChips(table) !== expectedChips) {
    throw new Error(`Chip total ${totalChips(table)} != expected ${expectedChips}`);
  }

  const hand = table.currentHand;

  if (!hand) {
    return;
  }

  const contributionSum = Object.values(hand.contributions).reduce((sum, amount) => sum + amount, 0);

  if (contributionSum !== hand.pot) {
    throw new Error(`Pot ${hand.pot} != contributions ${contributionSum}`);
  }

  const streetValues = Object.values(hand.streetContributions);

  if (hand.currentBet < Math.max(0, ...streetValues)) {
    throw new Error(`currentBet ${hand.currentBet} is below a street contribution`);
  }

  for (const [accountId, amount] of Object.entries(hand.streetContributions)) {
    if (amount > (hand.contributions[accountId] ?? 0)) {
      throw new Error(`Street contribution exceeds total for ${accountId}`);
    }
  }

  for (const accountId of hand.playersToAct) {
    const player = table.players.find((entry) => entry.accountId === accountId);

    if (!player || !hand.holeCards[accountId] || hand.foldedAccountIds.includes(accountId) || player.stack <= 0) {
      throw new Error(`Non-actionable player ${accountId} queued to act`);
    }
  }

  if (hand.playersToAct.length === 0 && !hand.runItTwicePrompt) {
    throw new Error("Hand is in progress but nobody can act (stall)");
  }

  const cards = [...Object.values(hand.holeCards).flat(), ...hand.board, ...hand.remainingDeck].map((card) => `${card.rank}${card.suit}`);

  if (new Set(cards).size !== cards.length || cards.length > 52) {
    throw new Error("Duplicate or extra cards in play");
  }

  if (hand.smallBlindSeat === hand.bigBlindSeat) {
    throw new Error("Small and big blind are the same seat");
  }
}

function chooseAction(table: TableState, accountId: string, random: () => number): PlayerActionInput {
  const state = getPlayerActionState(table, accountId);

  if (!state?.canAct || state.allowedActions.length === 0) {
    throw new Error(`Queued actor ${accountId} cannot act`);
  }

  const allowed = state.allowedActions;
  const roll = random();

  // Weighted toward all-ins so side pots and runouts show up often.
  if (roll < 0.12 && allowed.includes("all_in")) {
    return { accountId, type: "all_in" };
  }

  if (roll < 0.3 && (allowed.includes("bet") || allowed.includes("raise")) && state.minRaiseTo !== null) {
    const type = allowed.includes("bet") ? "bet" : "raise";
    const span = state.maxRaiseTo - state.minRaiseTo;
    const amount = state.minRaiseTo + Math.floor(random() * random() * (span + 1));
    return { accountId, type, amount };
  }

  if (allowed.includes("check")) {
    return { accountId, type: random() < 0.05 ? "fold" : "check" };
  }

  if (allowed.includes("call") && roll < 0.75) {
    return { accountId, type: "call" };
  }

  return { accountId, type: "fold" };
}

function runSession(seed: number, hands: number): { handsPlayed: number; runItTwice: number; sidePots: number } {
  const random = mulberry32(seed);
  const ids = Array.from({ length: 10 }, (_, index) => `p${index}`);
  let clock = Date.parse("2026-11-21T00:00:00.000Z");
  const now = () => new Date((clock += 1_000));
  const log: string[] = [];
  let table = createTable({
    slug: "fuzz",
    name: "Fuzz",
    adminAccountId: "p0",
    visibility: "private",
    maxPlayers: 10,
    startingStack: 10_000,
    blindSchedule: [
      { level: 1, smallBlind: 50, bigBlind: 100, durationMinutes: 20 },
      { level: 2, smallBlind: 100, bigBlind: 200, ante: 25, durationMinutes: 20 },
      { level: 3, smallBlind: 150, bigBlind: 300, ante: 50, durationMinutes: 20 },
      { level: 4, smallBlind: 250, bigBlind: 500, ante: 75, durationMinutes: 20 },
    ],
    autoStartNextHand: true,
    autoStartDelaySeconds: 5,
    runItTwiceEnabled: true,
    passwordProtected: false,
  }, now());
  let expectedChips = 0;

  for (const [seatIndex, accountId] of ids.entries()) {
    const stack = 100 + Math.floor(random() * 20_000);
    table = seatPlayer(table, { accountId, displayName: accountId, seatIndex, stack }, now());
    table = setPlayerReady(table, accountId, true, now());
    expectedChips += stack;
  }

  let handsPlayed = 0;
  let runItTwice = 0;
  let sidePots = 0;

  try {
    while (handsPlayed < hands) {
      // Between hands: rebuys, sitting out and in, disconnects, leaving and rejoining.
      for (const accountId of ids) {
        const player = table.players.find((entry) => entry.accountId === accountId);
        const roll = random();

        if (!player) {
          if (roll < 0.3) {
            const openSeat = Array.from({ length: 10 }, (_, index) => index).find((index) => !table.players.some((entry) => entry.seatIndex === index));
            if (openSeat !== undefined) {
              const stack = 500 + Math.floor(random() * 10_000);
              table = setPlayerReady(seatPlayer(table, { accountId, displayName: accountId, seatIndex: openSeat, stack }, now()), accountId, true, now());
              expectedChips += stack;
              log.push(`join ${accountId} seat ${openSeat} ${stack}`);
            }
          }
          continue;
        }

        if (player.stack === 0 && roll < 0.6) {
          const amount = 1_000 + Math.floor(random() * 9_000);
          table = addPlayerChips(table, accountId, amount, now());
          expectedChips += amount;
          log.push(`rebuy ${accountId} ${amount}`);
        } else if (roll < 0.03) {
          expectedChips -= player.stack;
          table = leaveSeat(table, accountId, now());
          log.push(`leave ${accountId}`);
        } else if (roll < 0.07) {
          table = setPlayerSittingOut(table, accountId, !player.isSittingOut, now());
          if (!player.isSittingOut === false) {
            table = setPlayerReady(table, accountId, true, now());
          }
          log.push(`toggle sit-out ${accountId}`);
        } else if (roll < 0.1) {
          table = setPlayerConnection(table, { accountId, isConnected: !player.isConnected }, now());
          log.push(`toggle connection ${accountId}`);
        }
      }

      if (getActivePlayers(table).length < 2) {
        for (const player of table.players) {
          table = setPlayerConnection(table, { accountId: player.accountId, isConnected: true }, now());
          if (player.isSittingOut) {
            table = setPlayerSittingOut(table, player.accountId, false, now());
          }
          table = setPlayerReady(table, player.accountId, true, now());
          if (player.stack === 0) {
            table = addPlayerChips(table, player.accountId, 5_000, now());
            expectedChips += 5_000;
          }
        }
      }

      if (getActivePlayers(table).length < 2) {
        continue;
      }

      table = startHand(table, { now: now(), random, elapsedBlindMinutes: handsPlayed });
      handsPlayed += 1;
      log.push(`start hand ${table.handCount} button ${table.buttonSeat}`);
      checkInvariants(table, expectedChips);
      let steps = 0;

      while (table.currentHand) {
        if ((steps += 1) > MAX_STEPS_PER_HAND) {
          throw new Error("Hand did not finish (possible infinite loop)");
        }

        const hand = table.currentHand;

        if (hand.runItTwicePrompt) {
          const prompt = hand.runItTwicePrompt;
          if (random() < 0.2) {
            table = expirePendingRunItTwiceDecision(table, now());
            log.push("rit expire");
          } else {
            for (const accountId of prompt.eligibleAccountIds) {
              const willing = random() < 0.7;
              table = applyRunItTwiceDecision(table, { accountId, willing }, now());
              log.push(`rit ${accountId} ${willing}`);
            }
          }
          if (prompt.eligibleAccountIds.every((accountId) => table.currentHand?.runItTwicePrompt?.responsesByAccountId[accountId] === "yes")) {
            runItTwice += 1;
          }
          table = resolvePendingRunItTwiceDecision(table, now());
        } else {
          const actor = hand.playersToAct[0]!;
          const action = chooseAction(table, actor, random);
          log.push(`${hand.street} ${actor} ${action.type}${action.amount ? ` ${action.amount}` : ""}`);
          table = applyPlayerAction(table, action, now());

          // Mid-hand disconnects must not break the hand.
          if (random() < 0.01) {
            const target = ids[Math.floor(random() * ids.length)]!;
            table = setPlayerConnection(table, { accountId: target, isConnected: random() < 0.5 }, now());
          }
        }

        checkInvariants(table, expectedChips);
      }

      const result = table.lastCompletedHand!;
      const paid = result.winners.reduce((sum, winner) => sum + winner.amountWon, 0);
      const committed = result.actions.reduce((sum, action) => sum + action.amount, 0);

      if (paid !== result.totalPot || result.totalPot !== committed) {
        throw new Error(`Paid ${paid} of pot ${result.totalPot} (actions committed ${committed})`);
      }

      if (result.winners.length > 1) {
        sidePots += 1;
      }
    }
  } catch (error) {
    const { remainingDeck: _deck, ...hand } = table.currentHand ?? { remainingDeck: [] };
    const state = JSON.stringify({ players: table.players, hand, lastCompletedHand: table.lastCompletedHand });
    throw new Error(`seed=${seed} hand=${table.handCount}: ${(error as Error).message}\n${log.slice(-40).join("\n")}\n${state}`);
  }

  return { handsPlayed, runItTwice, sidePots };
}

describe("randomized 10-seat sessions", () => {
  for (const seed of SEEDS) {
    it(`keeps every invariant for ${HANDS} hands (seed ${seed})`, () => {
      const stats = runSession(seed, HANDS);
      expect(stats.handsPlayed).toBe(HANDS);
      expect(stats.runItTwice).toBeGreaterThan(0);
      expect(stats.sidePots).toBeGreaterThan(0);
    }, 120_000);
  }
});
