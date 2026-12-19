import Fastify from "fastify";
import cors from "@fastify/cors";
import { disconnectPrisma } from "../../../packages/db/src/index.js";
import { getPublicErrorMessage } from "../../../packages/db/src/public-error.js";
import { RawData, WebSocket, WebSocketServer } from "ws";

import { registerRoutes } from "./http/routes.js";
import { PrismaRoomRegistry } from "./runtime/prisma-room-registry.js";
import type { AutoExpiringRoom, RoomRegistry, RoomSnapshot } from "./runtime/room-service.js";

const BOT_ACCOUNT_ID_PREFIX = "bot_";
const BOT_ACTION_DELAY_MS = 900;
const BOT_SUGGESTED_GESTURE_DELAY_MS = 900;
const RUN_IT_TWICE_RESOLUTION_DELAY_MS = 1200;
const BIG_RAISE_SUGGESTED_EMOJIS = ["😮", "🤨", "😤", "🔥"] as const;
const TANKING_SUGGESTED_EMOJIS = ["⏳", "👀", "😴", "🤨"] as const;
const BIG_WIN_SUGGESTED_EMOJIS = ["👏", "🔥", "💸", "😮"] as const;
const BIG_RAISE_MIN_CALL_BIG_BLIND_MULTIPLE = 6;
const BIG_RAISE_MIN_CALL_POT_RATIO = 0.42;
const TANKING_TRIGGER_MIN_ELAPSED_MS = 12000;
const BIG_WIN_SUGGESTED_MAX_AGE_MS = 9000;
const BIG_WIN_MIN_POT_BIG_BLIND_MULTIPLE_PER_PLAYER = 18;
const DEFAULT_BOT_SUGGESTED_GESTURE_REACTION_PROBABILITY = 0.5;

interface ClientMessage {
  type: "subscribe_room" | "seat_player" | "set_ready" | "admin_start_hand";
  slug: string;
  sessionToken?: string;
  displayName?: string;
  seatIndex?: number;
  isReady?: boolean;
}

const WEBSOCKET_HEARTBEAT_INTERVAL_MS = 20_000;
const RESTART_RECONNECT_GRACE_MS = 30_000;
const DATABASE_RETRY_DELAY_MS = 1_000;

interface Subscription {
  slug: string;
  accountId?: string;
}

export function buildGameServer() {
  const subscriptions = new Map<WebSocket, Subscription>();
  const sentRecentHandsKeys = new WeakMap<WebSocket, string>();
  const disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const autoStartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const bustCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const roomExpirationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const runItTwiceResolutionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const turnTimeoutTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const botSuggestedReactionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const botSuggestedReactionEventKeys = new Map<string, string>();
  let roomExpirationBootstrapRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const app = Fastify({ logger: true });
  let registry!: RoomRegistry;

  const broadcastRoom = async (slug: string) => {
    const sockets = Array.from(subscriptions.entries())
      .filter(([socket, subscription]) => subscription.slug === slug && socket.readyState === WebSocket.OPEN);

    if (sockets.length === 0) {
      return;
    }

    // Read the room once for every viewer; reading it per socket made each action cost one full
    // read per player, and that grows with every hand the room has played.
    const accountIds = Array.from(new Set(sockets.map(([, subscription]) => subscription.accountId)));
    let snapshots: RoomSnapshot[];

    try {
      snapshots = await registry.getViewerRoomSnapshots(slug, accountIds);
    } catch (error) {
      const message = JSON.stringify({ type: "error", message: getErrorMessage(error) });
      sockets.forEach(([socket]) => socket.send(message));
      return;
    }

    // Recent hands are most of a snapshot but only change when a hand ends (or cards are shown),
    // so send them to a socket only when they differ from what it last got.
    const recent = snapshots[0]?.recentCompletedHands ?? [];
    const recentKey = `${recent.length}:${recent[0]?.handId ?? ""}:${JSON.stringify(recent[0]?.revealedHoleCards ?? {})}`;
    const snapshotByAccount = new Map(accountIds.map((accountId, index) => [accountId, snapshots[index]!]));
    const messages = new Map<string, string>();
    const messageFor = (accountId: string | undefined, withRecentHands: boolean) => {
      const key = `${accountId ?? ""}:${withRecentHands}`;
      let message = messages.get(key);

      if (message === undefined) {
        const { recentCompletedHands, ...rest } = snapshotByAccount.get(accountId)!;
        message = JSON.stringify({ type: "room_snapshot", payload: withRecentHands ? { ...rest, recentCompletedHands } : rest });
        messages.set(key, message);
      }

      return message;
    };

    for (const [socket, subscription] of sockets) {
      const isCurrent = sentRecentHandsKeys.get(socket) === recentKey;
      sentRecentHandsKeys.set(socket, recentKey);
      socket.send(messageFor(subscription.accountId, !isCurrent));
    }
  };

  // A timer that hits a database outage has to run again, or the table waits forever for a room update
  // that only the timer would have caused.
  const retryAfterDatabaseError = (timers: Map<string, ReturnType<typeof setTimeout>>, slug: string, error: unknown, task: (slug: string) => Promise<void>) => {
    if (!(error instanceof Error) || !error.name.startsWith("PrismaClient") || timers.has(slug)) {
      return;
    }

    timers.set(slug, setTimeout(() => {
      timers.delete(slug);
      void task(slug);
    }, DATABASE_RETRY_DELAY_MS));
  };

  const clearAutoStartTimer = (slug: string) => {
    const timer = autoStartTimers.get(slug);

    if (!timer) {
      return;
    }

    clearTimeout(timer);
    autoStartTimers.delete(slug);
  };

  const clearTurnTimeoutTimer = (slug: string) => {
    const timer = turnTimeoutTimers.get(slug);

    if (!timer) {
      return;
    }

    clearTimeout(timer);
    turnTimeoutTimers.delete(slug);
  };

  const clearRunItTwiceResolutionTimer = (slug: string) => {
    const timer = runItTwiceResolutionTimers.get(slug);

    if (!timer) {
      return;
    }

    clearTimeout(timer);
    runItTwiceResolutionTimers.delete(slug);
  };

  const clearBotSuggestedReactionTimer = (slug: string) => {
    const timer = botSuggestedReactionTimers.get(slug);

    if (!timer) {
      return;
    }

    clearTimeout(timer);
    botSuggestedReactionTimers.delete(slug);
  };

  const clearBustCleanupTimer = (slug: string) => {
    const timer = bustCleanupTimers.get(slug);

    if (!timer) {
      return;
    }

    clearTimeout(timer);
    bustCleanupTimers.delete(slug);
  };

  const clearRoomExpirationTimer = (slug: string) => {
    const timer = roomExpirationTimers.get(slug);

    if (!timer) {
      return;
    }

    clearTimeout(timer);
    roomExpirationTimers.delete(slug);
  };

  const clearRoomExpirationBootstrapRetryTimer = () => {
    if (!roomExpirationBootstrapRetryTimer) {
      return;
    }

    clearTimeout(roomExpirationBootstrapRetryTimer);
    roomExpirationBootstrapRetryTimer = null;
  };

  const handleDeletedRooms = async (slugs: string[]) => {
    const deletedSlugs = new Set(slugs);

    for (const slug of deletedSlugs) {
      clearAutoStartTimer(slug);
      clearBustCleanupTimer(slug);
      clearRoomExpirationTimer(slug);
      clearRunItTwiceResolutionTimer(slug);
      clearTurnTimeoutTimer(slug);
      clearBotSuggestedReactionTimer(slug);
      botSuggestedReactionEventKeys.delete(slug);
    }

    for (const [socket, subscription] of subscriptions.entries()) {
      if (!deletedSlugs.has(subscription.slug)) {
        continue;
      }

      subscriptions.delete(socket);

      if (socket.readyState !== WebSocket.OPEN) {
        continue;
      }

      socket.send(JSON.stringify({
        type: "error",
        message: "This room was deleted by the admin.",
      }));
      socket.close(1000, "Room deleted");
    }
  };

  const getBustCleanupDueAtMs = (snapshot: RoomSnapshot): number | null => {
    if (snapshot.currentHand || !snapshot.lastCompletedHand) {
      return null;
    }

    const winningAccountIds = new Set(snapshot.lastCompletedHand.winners.map((winner) => winner.accountId));
    const hasBustedLoser = snapshot.players.some((player) => player.stack <= 0 && !winningAccountIds.has(player.accountId));

    if (!hasBustedLoser) {
      return null;
    }

    const concludedAtMs = Date.parse(snapshot.lastCompletedHand.concludedAt);

    if (Number.isNaN(concludedAtMs)) {
      return Date.now();
    }

    const allInRunout = snapshot.lastCompletedHand.allInRunout;

    if (!allInRunout || allInRunout.revealIntervalMs <= 0) {
      return concludedAtMs;
    }

    const revealSteps = allInRunout.runouts?.length
      ? allInRunout.runouts.reduce((total, runout) => total + Math.max(0, runout.board.length - allInRunout.startBoardCount), 0)
      : Math.max(0, snapshot.lastCompletedHand.board.length - allInRunout.startBoardCount);

    return concludedAtMs + revealSteps * allInRunout.revealIntervalMs;
  };

  const executeBustCleanup = async (slug: string) => {
    let snapshot: RoomSnapshot;

    try {
      snapshot = await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to read room before scheduled busted-seat cleanup.");
      retryAfterDatabaseError(bustCleanupTimers, slug, error, executeBustCleanup);
      return;
    }

    const cleanupDueAtMs = getBustCleanupDueAtMs(snapshot);

    if (cleanupDueAtMs === null) {
      return;
    }

    if (cleanupDueAtMs > Date.now()) {
      await scheduleRoomBustCleanup(slug);
      return;
    }

    try {
      await registry.cleanupBustedPlayers(slug);
    } catch (error) {
      app.log.debug({ slug, error }, "Scheduled busted-seat cleanup did not resolve cleanly.");
      retryAfterDatabaseError(bustCleanupTimers, slug, error, executeBustCleanup);
    }
  };

  const scheduleRoomBustCleanup = async (slug: string, known?: RoomSnapshot) => {
    clearBustCleanupTimer(slug);

    let snapshot: RoomSnapshot;

    try {
      snapshot = known ?? await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to schedule busted-seat cleanup.");
      retryAfterDatabaseError(bustCleanupTimers, slug, error, scheduleRoomBustCleanup);
      return;
    }

    const cleanupDueAtMs = getBustCleanupDueAtMs(snapshot);

    if (cleanupDueAtMs === null) {
      return;
    }

    const delayMs = Math.max(0, cleanupDueAtMs - Date.now());
    bustCleanupTimers.set(slug, setTimeout(() => {
      bustCleanupTimers.delete(slug);
      void executeBustCleanup(slug);
    }, delayMs));
  };

  const scheduleRoomExpirationFromEntry = (room: AutoExpiringRoom | null) => {
    if (!room) {
      return;
    }

    clearRoomExpirationTimer(room.slug);

    const dueAtMs = Date.parse(room.expiresAt);

    if (Number.isNaN(dueAtMs)) {
      app.log.warn({ slug: room.slug, expiresAt: room.expiresAt }, "Skipping invalid room-expiration timestamp.");
      return;
    }

    const delayMs = Math.max(0, dueAtMs - Date.now());
    roomExpirationTimers.set(room.slug, setTimeout(() => {
      roomExpirationTimers.delete(room.slug);
      void executeRoomExpiration(room.slug);
    }, delayMs));
  };

  const executeRoomExpiration = async (slug: string) => {
    let room: AutoExpiringRoom | null;

    try {
      room = await registry.getAutoExpiringRoom(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to read room before scheduled expiration.");
      return;
    }

    if (!room) {
      return;
    }

    const dueAtMs = Date.parse(room.expiresAt);

    if (Number.isNaN(dueAtMs)) {
      app.log.warn({ slug, expiresAt: room.expiresAt }, "Skipping invalid room-expiration timestamp.");
      return;
    }

    if (dueAtMs > Date.now()) {
      await scheduleRoomExpiration(slug);
      return;
    }

    try {
      const result = await registry.deleteManagedRooms({
        roomIds: [room.roomId],
      });

      if (result.deletedSlugs.length > 0) {
        app.log.info({ slug }, "Deleted room after idle auto-expiration.");
      }
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to delete room after scheduled expiration.");
    }
  };

  const scheduleRoomExpiration = async (slug: string) => {
    clearRoomExpirationTimer(slug);

    let room: AutoExpiringRoom | null;

    try {
      room = await registry.getAutoExpiringRoom(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to schedule room expiration.");
      return;
    }

    if (!room) {
      return;
    }

    scheduleRoomExpirationFromEntry(room);
  };

  const scheduleExistingRoomExpirations = async () => {
    let rooms: AutoExpiringRoom[];

    try {
      rooms = await registry.listAutoExpiringRooms();
    } catch (error) {
      app.log.warn({ error }, "Unable to load room expirations during startup.");

      if (!roomExpirationBootstrapRetryTimer) {
        roomExpirationBootstrapRetryTimer = setTimeout(() => {
          roomExpirationBootstrapRetryTimer = null;
          void scheduleExistingRoomExpirations();
        }, 5000);
      }

      return;
    }

    clearRoomExpirationBootstrapRetryTimer();

    for (const room of rooms) {
      scheduleRoomExpirationFromEntry(room);
    }
  };

  const shouldScheduleAutoStart = (snapshot: RoomSnapshot): boolean => {
    return Boolean(
      snapshot.autoStartNextHand
      && snapshot.nextHandStartsAt
      && !snapshot.currentHand
      && snapshot.status !== "paused"
    );
  };

  const startScheduledHand = async (slug: string) => {
    let snapshot: RoomSnapshot;

    try {
      snapshot = await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to read room before scheduled auto-start.");
      retryAfterDatabaseError(autoStartTimers, slug, error, startScheduledHand);
      return;
    }

    if (!shouldScheduleAutoStart(snapshot)) {
      return;
    }

    const nextHandTime = Date.parse(snapshot.nextHandStartsAt!);

    if (Number.isNaN(nextHandTime)) {
      app.log.warn({ slug, nextHandStartsAt: snapshot.nextHandStartsAt }, "Skipping invalid auto-start timestamp.");
      return;
    }

    if (nextHandTime > Date.now()) {
      await scheduleRoomAutoStart(slug);
      return;
    }

    try {
      await registry.startHand({
        slug,
        accountId: snapshot.adminAccountId,
      });
    } catch (error) {
      app.log.debug({ slug, error }, "Scheduled auto-start did not start a hand.");
      retryAfterDatabaseError(autoStartTimers, slug, error, startScheduledHand);
    }
  };

  const scheduleRoomAutoStart = async (slug: string, known?: RoomSnapshot) => {
    clearAutoStartTimer(slug);

    let snapshot: RoomSnapshot;

    try {
      snapshot = known ?? await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to schedule room auto-start.");
      retryAfterDatabaseError(autoStartTimers, slug, error, scheduleRoomAutoStart);
      return;
    }

    if (!shouldScheduleAutoStart(snapshot)) {
      return;
    }

    const nextHandTime = Date.parse(snapshot.nextHandStartsAt!);

    if (Number.isNaN(nextHandTime)) {
      app.log.warn({ slug, nextHandStartsAt: snapshot.nextHandStartsAt }, "Skipping invalid auto-start timestamp.");
      return;
    }

    const delayMs = Math.max(0, nextHandTime - Date.now());
    autoStartTimers.set(slug, setTimeout(() => {
      autoStartTimers.delete(slug);
      void startScheduledHand(slug);
    }, delayMs));
  };

  const shouldScheduleTurnTimeout = (snapshot: RoomSnapshot): boolean => {
    return Boolean(
      snapshot.currentHand
      && snapshot.currentHand.actorAccountId
      && !snapshot.currentHand.runItTwicePrompt
      && snapshot.turnState.currentTurnStartedAt
      && snapshot.turnState.turnSeconds !== null
      && snapshot.status === "active"
    );
  };

  const shouldScheduleRunItTwiceResolution = (snapshot: RoomSnapshot): boolean => {
    const prompt = snapshot.currentHand?.runItTwicePrompt;

    if (!prompt) {
      return false;
    }

    return Object.values(prompt.responsesByAccountId).includes("no")
      || prompt.eligibleAccountIds.every((accountId) => prompt.responsesByAccountId[accountId] === "yes");
  };

  const getRemainingRunItTwiceVoteMs = (snapshot: RoomSnapshot): number | null => {
    const prompt = snapshot.currentHand?.runItTwicePrompt;

    if (!prompt || shouldScheduleRunItTwiceResolution(snapshot) || snapshot.turnState.turnSeconds === null || !snapshot.turnState.currentTurnStartedAt || snapshot.status !== "active") {
      return null;
    }

    const voteStartedAt = Date.parse(snapshot.turnState.currentTurnStartedAt);

    if (Number.isNaN(voteStartedAt)) {
      return null;
    }

    return Math.max(0, (snapshot.turnState.turnSeconds * 1000) - (Date.now() - voteStartedAt));
  };

  const getPendingRunItTwiceBotAccountId = (snapshot: RoomSnapshot): string | null => {
    const prompt = snapshot.currentHand?.runItTwicePrompt;

    if (!prompt || snapshot.status !== "active") {
      return null;
    }

    return prompt.eligibleAccountIds.find((accountId) => isBotAccountId(accountId) && !prompt.responsesByAccountId[accountId]) ?? null;
  };

  const getRemainingTurnMs = (snapshot: RoomSnapshot): number | null => {
    if (!shouldScheduleTurnTimeout(snapshot)) {
      return null;
    }

    const turnStartedAt = Date.parse(snapshot.turnState.currentTurnStartedAt!);

    if (Number.isNaN(turnStartedAt)) {
      return null;
    }

    const actorAccountId = snapshot.currentHand!.actorAccountId!;
    const decisionBudgetMs = (snapshot.turnState.turnSeconds ?? 0) * 1000;
    const timeBankMs = snapshot.turnState.timeBankSeconds === null
      ? 0
      : snapshot.turnState.timeBankMsByAccount[actorAccountId] ?? snapshot.turnState.timeBankSeconds * 1000;
    const totalBudgetMs = decisionBudgetMs + timeBankMs;
    return Math.max(0, totalBudgetMs - (Date.now() - turnStartedAt));
  };

  // Counted from the start of the turn, so chat and reactions that reschedule the timer do not hold the bot up.
  const getBotDelayMs = (snapshot: RoomSnapshot): number => {
    const turnStartedAt = Date.parse(snapshot.turnState.currentTurnStartedAt ?? "");
    return Number.isNaN(turnStartedAt) ? BOT_ACTION_DELAY_MS : Math.max(0, BOT_ACTION_DELAY_MS - (Date.now() - turnStartedAt));
  };

  const executeBotTurn = async (slug: string) => {
    let snapshot: RoomSnapshot;

    try {
      snapshot = await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to read room before scheduled bot action.");
      retryAfterDatabaseError(turnTimeoutTimers, slug, error, executeBotTurn);
      return;
    }

    const actorAccountId = snapshot.currentHand?.actorAccountId;

    if (!actorAccountId || !isBotAccountId(actorAccountId) || snapshot.status !== "active") {
      return;
    }

    try {
      const actorSnapshot = await registry.getRoomSnapshot(slug, actorAccountId);
      const botAction = chooseBotTurnAction(actorSnapshot.currentHand?.heroActionState ?? null);

      if (!botAction) {
        await scheduleRoomTurnTimeout(slug);
        return;
      }

      await registry.actOnHand({
        slug,
        accountId: actorAccountId,
        actionType: botAction.actionType,
        amount: botAction.amount,
        handId: actorSnapshot.currentHand!.id,
        actionCount: actorSnapshot.currentHand!.actions.length,
      });
    } catch (error) {
      app.log.debug({ slug, error }, "Bot auto-action did not resolve cleanly.");
      retryAfterDatabaseError(turnTimeoutTimers, slug, error, executeBotTurn);
    }
  };

  const executeBotRunItTwiceDecision = async (slug: string) => {
    let snapshot: RoomSnapshot;

    try {
      snapshot = await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to read room before scheduled bot run-it-twice decision.");
      retryAfterDatabaseError(turnTimeoutTimers, slug, error, executeBotRunItTwiceDecision);
      return;
    }

    const botAccountId = getPendingRunItTwiceBotAccountId(snapshot);

    if (!botAccountId) {
      return;
    }

    try {
      await registry.submitRunItTwiceDecision({
        slug,
        accountId: botAccountId,
        willing: chooseBotRunItTwiceDecision(),
      });
    } catch (error) {
      app.log.debug({ slug, error }, "Bot run-it-twice decision did not resolve cleanly.");
      retryAfterDatabaseError(turnTimeoutTimers, slug, error, executeBotRunItTwiceDecision);
    }
  };

  const executeRunItTwiceResolution = async (slug: string) => {
    let snapshot: RoomSnapshot;

    try {
      snapshot = await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to read room before scheduled run-it-twice resolution.");
      retryAfterDatabaseError(runItTwiceResolutionTimers, slug, error, executeRunItTwiceResolution);
      return;
    }

    if (!shouldScheduleRunItTwiceResolution(snapshot)) {
      return;
    }

    try {
      await registry.resolvePendingRunItTwiceDecision(slug);
      await scheduleRoomBustCleanup(slug);
      await scheduleRoomAutoStart(slug);
      await scheduleRoomTurnTimeout(slug);
    } catch (error) {
      app.log.debug({ slug, error }, "Scheduled run-it-twice resolution did not resolve cleanly.");
      retryAfterDatabaseError(runItTwiceResolutionTimers, slug, error, executeRunItTwiceResolution);
    }
  };

  const executeTurnTimeout = async (slug: string) => {
    let snapshot: RoomSnapshot;

    try {
      snapshot = await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to read room before scheduled turn timeout.");
      retryAfterDatabaseError(turnTimeoutTimers, slug, error, executeTurnTimeout);
      return;
    }

    const remainingTurnMs = getRemainingTurnMs(snapshot);

    if (remainingTurnMs === null) {
      return;
    }

    if (remainingTurnMs > 0) {
      await scheduleRoomTurnTimeout(slug);
      return;
    }

    const actorAccountId = snapshot.currentHand?.actorAccountId;

    if (!actorAccountId) {
      return;
    }

    try {
      const actorSnapshot = await registry.getRoomSnapshot(slug, actorAccountId);
      const heroActionState = actorSnapshot.currentHand?.heroActionState;

      if (!heroActionState?.canAct) {
        await scheduleRoomTurnTimeout(slug);
        return;
      }

      const actionType = heroActionState.allowedActions.includes("check") ? "check" : "fold";
      // Name the decision that ran out: the player may act right now and already face a new one.
      await registry.actOnHand({
        slug,
        accountId: actorAccountId,
        actionType,
        handId: actorSnapshot.currentHand!.id,
        actionCount: actorSnapshot.currentHand!.actions.length,
      });
    } catch (error) {
      app.log.debug({ slug, error }, "Turn timeout auto-action did not resolve cleanly.");
      retryAfterDatabaseError(turnTimeoutTimers, slug, error, executeTurnTimeout);
    }
  };

  const executeBotSuggestedReaction = async (slug: string, expectedEventKey: string) => {
    let snapshot: RoomSnapshot;

    try {
      snapshot = await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to read room before scheduled bot suggested reaction.");
      return;
    }

    const candidate = await buildBotSuggestedReactionCandidate(registry, slug, snapshot);

    if (!candidate || candidate.eventKey !== expectedEventKey) {
      return;
    }

    const senderAccountId = chooseRandomItem(candidate.eligibleSenderAccountIds);
    const emoji = chooseRandomItem(candidate.emojis);

    if (!senderAccountId || !emoji) {
      return;
    }

    try {
      await registry.postReaction({
        slug,
        accountId: senderAccountId,
        emoji,
        targetAccountId: candidate.targetAccountId,
      });
    } catch (error) {
      app.log.debug({ slug, error }, "Bot suggested reaction did not resolve cleanly.");
    }
  };

  const executeRunItTwiceVoteTimeout = async (slug: string) => {
    let snapshot: RoomSnapshot;

    try {
      snapshot = await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to read room before scheduled run-it-twice timeout.");
      retryAfterDatabaseError(turnTimeoutTimers, slug, error, executeRunItTwiceVoteTimeout);
      return;
    }

    const remainingVoteMs = getRemainingRunItTwiceVoteMs(snapshot);

    if (remainingVoteMs === null) {
      return;
    }

    if (remainingVoteMs > 0) {
      await scheduleRoomTurnTimeout(slug);
      return;
    }

    try {
      await registry.expirePendingRunItTwiceDecision(slug);
    } catch (error) {
      app.log.debug({ slug, error }, "Run-it-twice timeout auto-decline did not resolve cleanly.");
      retryAfterDatabaseError(turnTimeoutTimers, slug, error, executeRunItTwiceVoteTimeout);
    }
  };

  const scheduleRoomTurnTimeout = async (slug: string, known?: RoomSnapshot) => {
    clearTurnTimeoutTimer(slug);

    let snapshot: RoomSnapshot;

    try {
      snapshot = known ?? await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to schedule room turn timeout.");
      retryAfterDatabaseError(turnTimeoutTimers, slug, error, scheduleRoomTurnTimeout);
      return;
    }

    const pendingRunItTwiceBotAccountId = getPendingRunItTwiceBotAccountId(snapshot);

    if (pendingRunItTwiceBotAccountId) {
      const remainingVoteMs = getRemainingRunItTwiceVoteMs(snapshot);

      if (remainingVoteMs !== null && remainingVoteMs <= 0) {
        turnTimeoutTimers.set(slug, setTimeout(() => {
          turnTimeoutTimers.delete(slug);
          void executeRunItTwiceVoteTimeout(slug);
        }, 0));
        return;
      }

      // No vote clock (decision timer off): the bot still has to vote or the hand never resolves.
      turnTimeoutTimers.set(slug, setTimeout(() => {
        turnTimeoutTimers.delete(slug);
        void executeBotRunItTwiceDecision(slug);
      }, Math.min(getBotDelayMs(snapshot), remainingVoteMs ?? BOT_ACTION_DELAY_MS)));
      return;
    }

    const remainingRunItTwiceVoteMs = getRemainingRunItTwiceVoteMs(snapshot);

    if (remainingRunItTwiceVoteMs !== null) {
      turnTimeoutTimers.set(slug, setTimeout(() => {
        turnTimeoutTimers.delete(slug);
        void executeRunItTwiceVoteTimeout(slug);
      }, remainingRunItTwiceVoteMs));
      return;
    }

    if (snapshot.currentHand?.actorAccountId && isBotAccountId(snapshot.currentHand.actorAccountId) && snapshot.status === "active") {
      turnTimeoutTimers.set(slug, setTimeout(() => {
        turnTimeoutTimers.delete(slug);
        void executeBotTurn(slug);
      }, getBotDelayMs(snapshot)));
      return;
    }

    const remainingTurnMs = getRemainingTurnMs(snapshot);

    if (remainingTurnMs === null) {
      return;
    }

    turnTimeoutTimers.set(slug, setTimeout(() => {
      turnTimeoutTimers.delete(slug);
      void executeTurnTimeout(slug);
    }, remainingTurnMs));
  };

  const scheduleRunItTwiceResolution = async (slug: string, known?: RoomSnapshot) => {
    let snapshot: RoomSnapshot;

    try {
      snapshot = known ?? await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to schedule run-it-twice resolution.");
      retryAfterDatabaseError(runItTwiceResolutionTimers, slug, error, scheduleRunItTwiceResolution);
      return;
    }

    if (!shouldScheduleRunItTwiceResolution(snapshot)) {
      clearRunItTwiceResolutionTimer(slug);
      return;
    }

    // Keep a running timer: chat and reactions also land here, and restarting the delay on each one
    // would hold up the hand for as long as the table keeps talking.
    if (runItTwiceResolutionTimers.has(slug)) {
      return;
    }

    runItTwiceResolutionTimers.set(slug, setTimeout(() => {
      runItTwiceResolutionTimers.delete(slug);
      void executeRunItTwiceResolution(slug);
    }, RUN_IT_TWICE_RESOLUTION_DELAY_MS));
  };

  const scheduleBotSuggestedReaction = async (slug: string, known?: RoomSnapshot) => {
    let snapshot: RoomSnapshot;

    try {
      snapshot = known ?? await registry.getRoomSnapshot(slug);
    } catch (error) {
      app.log.warn({ slug, error }, "Unable to schedule bot suggested reaction.");
      return;
    }

    const candidate = await buildBotSuggestedReactionCandidate(registry, slug, snapshot);

    if (!candidate) {
      clearBotSuggestedReactionTimer(slug);
      return;
    }

    if (botSuggestedReactionEventKeys.get(slug) === candidate.eventKey) {
      return;
    }

    clearBotSuggestedReactionTimer(slug);
    botSuggestedReactionEventKeys.set(slug, candidate.eventKey);

    if (candidate.probability <= 0) {
      return;
    }

    if (candidate.probability < 1 && Math.random() >= candidate.probability) {
      return;
    }

    botSuggestedReactionTimers.set(slug, setTimeout(() => {
      botSuggestedReactionTimers.delete(slug);
      void executeBotSuggestedReaction(slug, candidate.eventKey);
    }, BOT_SUGGESTED_GESTURE_DELAY_MS));
  };

  registry = new PrismaRoomRegistry(async (slug) => {
    await broadcastRoom(slug);
    // One shared read for all the timers below instead of one each.
    const snapshot = await registry.getRoomSnapshot(slug).catch(() => undefined);
    await scheduleRoomBustCleanup(slug, snapshot);
    await scheduleRoomAutoStart(slug, snapshot);
    await scheduleRoomExpiration(slug);
    await scheduleRunItTwiceResolution(slug, snapshot);
    await scheduleBotSuggestedReaction(slug, snapshot);
    await scheduleRoomTurnTimeout(slug, snapshot);
  }, async (slugs) => {
    await handleDeletedRooms(slugs);
  });
  const websocketServer = new WebSocketServer({ noServer: true });

  // Regular traffic lets clients spot sockets that died silently, such as after a Wi-Fi to mobile data switch.
  // A protocol ping that gets no pong by the next beat means the client is gone: drop the socket so
  // snapshots stop piling up in its send buffer and the player is marked disconnected.
  const unansweredPings = new WeakSet<WebSocket>();
  const heartbeatInterval = setInterval(() => {
    const ping = JSON.stringify({ type: "ping" });

    for (const client of websocketServer.clients) {
      if (unansweredPings.has(client)) {
        client.terminate();
        continue;
      }

      if (client.readyState === WebSocket.OPEN) {
        unansweredPings.add(client);
        client.ping();
        client.send(ping);
      }
    }
  }, WEBSOCKET_HEARTBEAT_INTERVAL_MS);

  app.register(cors, {
    origin: true,
  });

  app.addHook("onClose", async () => {
    clearInterval(heartbeatInterval);

    for (const timer of autoStartTimers.values()) {
      clearTimeout(timer);
    }

    for (const timer of bustCleanupTimers.values()) {
      clearTimeout(timer);
    }

    for (const timer of roomExpirationTimers.values()) {
      clearTimeout(timer);
    }

    for (const timer of runItTwiceResolutionTimers.values()) {
      clearTimeout(timer);
    }

    for (const timer of turnTimeoutTimers.values()) {
      clearTimeout(timer);
    }

    for (const timer of botSuggestedReactionTimers.values()) {
      clearTimeout(timer);
    }

    for (const timer of disconnectTimers.values()) {
      clearTimeout(timer);
    }

    autoStartTimers.clear();
    bustCleanupTimers.clear();
    roomExpirationTimers.clear();
    runItTwiceResolutionTimers.clear();
    turnTimeoutTimers.clear();
    botSuggestedReactionTimers.clear();
    botSuggestedReactionEventKeys.clear();
    disconnectTimers.clear();
    clearRoomExpirationBootstrapRetryTimer();
    await disconnectPrisma();
  });

  // Turn, run-it-twice, cleanup and auto-start timers live in memory, so pick up every live room
  // after a restart instead of waiting for someone to subscribe or act.
  const resumeLiveRooms = async () => {
    try {
      const rooms = await registry.listPublicRooms();

      for (const room of rooms) {
        if (room.status !== "active" && room.status !== "waiting") {
          continue;
        }

        const snapshot = await registry.getRoomSnapshot(room.slug);
        await scheduleRoomBustCleanup(room.slug, snapshot);
        await scheduleRoomAutoStart(room.slug, snapshot);
        await scheduleRunItTwiceResolution(room.slug, snapshot);
        await scheduleRoomTurnTimeout(room.slug, snapshot);

        // Disconnect timers did not survive the restart either. Anyone who has not resubscribed
        // within the grace period left while the server was down, so stop dealing them in.
        for (const player of snapshot.players) {
          const key = `${room.slug}:${player.accountId}`;

          if (!player.isConnected || isBotAccountId(player.accountId) || disconnectTimers.has(key)) {
            continue;
          }

          disconnectTimers.set(key, setTimeout(() => {
            disconnectTimers.delete(key);

            const isSubscribed = Array.from(subscriptions.values()).some((subscription) => subscription.slug === room.slug && subscription.accountId === player.accountId);

            if (!isSubscribed) {
              void registry.setPlayerConnection({ slug: room.slug, accountId: player.accountId, isConnected: false }).catch(() => undefined);
            }
          }, RESTART_RECONNECT_GRACE_MS));
        }
      }
    } catch (error) {
      app.log.warn({ error }, "Unable to resume room timers during startup.");
    }
  };

  app.addHook("onReady", async () => {
    await scheduleExistingRoomExpirations();
    await resumeLiveRooms();
  });

  app.register(async (instance) => {
    await registerRoutes(instance, registry);
  });

  app.server.on("upgrade", (request, socket, head) => {
    if (!request.url?.startsWith("/ws")) {
      socket.destroy();
      return;
    }

    websocketServer.handleUpgrade(request, socket, head, (websocket: WebSocket) => {
      websocketServer.emit("connection", websocket, request);
    });
  });

  websocketServer.on("connection", (socket: WebSocket) => {
    socket.send(JSON.stringify({ type: "connected" }));
    socket.on("pong", () => unansweredPings.delete(socket));

    socket.on("message", async (message: RawData) => {
      const payload = safeParse(message.toString());

      if (!payload) {
        socket.send(JSON.stringify({ type: "error", message: "Message must be valid JSON." }));
        return;
      }

      try {
        await handleClientMessage(registry, subscriptions, disconnectTimers, socket, payload, scheduleRoomBustCleanup, scheduleRoomAutoStart, scheduleRoomTurnTimeout, scheduleBotSuggestedReaction);
      } catch (error) {
        socket.send(JSON.stringify({ type: "error", message: getErrorMessage(error) }));
      }
    });

    socket.on("close", () => {
      void handleSocketClose(registry, subscriptions, disconnectTimers, socket);
    });
  });

  return { app, registry };
}

async function handleClientMessage(
  registry: RoomRegistry,
  subscriptions: Map<WebSocket, Subscription>,
  disconnectTimers: Map<string, ReturnType<typeof setTimeout>>,
  socket: WebSocket,
  payload: unknown,
  scheduleRoomBustCleanup: (slug: string) => Promise<void>,
  scheduleRoomAutoStart: (slug: string) => Promise<void>,
  scheduleRoomTurnTimeout: (slug: string) => Promise<void>,
  scheduleBotSuggestedReaction: (slug: string) => Promise<void>
): Promise<void> {
  const message = payload as Partial<ClientMessage>;

  if (typeof message.type !== "string" || typeof message.slug !== "string") {
    throw new Error("Messages must include a type and room slug.");
  }

  // The player identity comes from the session token. Without a valid token the socket is a spectator.
  const account = await registry.authenticate(typeof message.sessionToken === "string" ? message.sessionToken : undefined);

  switch (message.type) {
    case "subscribe_room": {
      const accountId = account?.id;

      // Cancel any pending disconnect timer for this player (e.g. fast page refresh).
      if (accountId) {
        const pendingDisconnect = disconnectTimers.get(`${message.slug}:${accountId}`);
        if (pendingDisconnect !== undefined) {
          clearTimeout(pendingDisconnect);
          disconnectTimers.delete(`${message.slug}:${accountId}`);
        }
      }

      subscriptions.set(socket, {
        slug: message.slug,
        accountId,
      });

      const snapshot = accountId
        ? await registry.setPlayerConnection({
            slug: message.slug,
            accountId,
            isConnected: true,
          })
        : await registry.getViewerRoomSnapshot(message.slug);

      socket.send(JSON.stringify({
        type: "room_snapshot",
        payload: snapshot,
      }));

      await scheduleRoomBustCleanup(message.slug);
      await scheduleRoomAutoStart(message.slug);
      await scheduleBotSuggestedReaction(message.slug);
      await scheduleRoomTurnTimeout(message.slug);

      return;
    }
    case "seat_player": {
      const accountId = requireAccountId(account);

      subscriptions.set(socket, {
        slug: message.slug,
        accountId,
      });

      await registry.seatPlayer({
        slug: message.slug,
        accountId,
        displayName: requireString(message.displayName, "displayName"),
        seatIndex: requireNumber(message.seatIndex, "seatIndex"),
      });
      return;
    }
    case "set_ready": {
      await registry.setReady({
        slug: message.slug,
        accountId: requireAccountId(account),
        isReady: requireBoolean(message.isReady, "isReady"),
      });
      return;
    }
    case "admin_start_hand": {
      await registry.startHand({
        slug: message.slug,
        accountId: requireAccountId(account),
      });
      return;
    }
    default:
      throw new Error(`Unsupported message type: ${String(message.type)}`);
  }
}

function requireAccountId(account: { id: string } | null): string {
  if (!account) {
    throw new Error("Your session has expired. Sign in again to continue.");
  }

  return account.id;
}

function handleSocketClose(
  registry: RoomRegistry,
  subscriptions: Map<WebSocket, Subscription>,
  disconnectTimers: Map<string, ReturnType<typeof setTimeout>>,
  socket: WebSocket
): void {
  const subscription = subscriptions.get(socket);
  subscriptions.delete(socket);

  if (!subscription?.accountId) {
    return;
  }

  // Debounce the disconnect: if subscribe_room arrives for the same player within
  // the window (e.g. page refresh), the timer is cancelled before it fires.
  const { slug, accountId } = subscription;
  const key = `${slug}:${accountId}`;

  const existing = disconnectTimers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing);
  }

  disconnectTimers.set(key, setTimeout(() => {
    disconnectTimers.delete(key);

    // Final guard: skip if another socket is already live for this player.
    const isStillConnected = Array.from(subscriptions.values()).some(
      (sub) => sub.slug === slug && sub.accountId === accountId
    );

    if (!isStillConnected) {
      void registry.setPlayerConnection({ slug, accountId, isConnected: false }).catch(() => {
        // Ignore disconnect cleanup failures.
      });
    }
  }, 3000));
}

function safeParse(raw: string): unknown | null {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function requireString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }

  return value;
}

function requireNumber(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`${fieldName} must be a valid number.`);
  }

  return value;
}

function requireBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${fieldName} must be a boolean.`);
  }

  return value;
}

function getErrorMessage(error: unknown): string {
  return getPublicErrorMessage(error, "The game server had a problem. Try again.");
}

function isBotAccountId(accountId: string): boolean {
  return accountId.startsWith(BOT_ACCOUNT_ID_PREFIX);
}

function chooseBotTurnAction(
  actionState: NonNullable<NonNullable<RoomSnapshot["currentHand"]>["heroActionState"]> | null,
): { actionType: "fold" | "check" | "call" | "bet" | "raise" | "all_in"; amount?: number } | null {
  if (!actionState?.canAct) {
    return null;
  }

  const aggressiveAction = actionState.allowedActions.includes("raise")
    ? "raise"
    : actionState.allowedActions.includes("bet")
      ? "bet"
      : null;

  if (actionState.allowedActions.includes("check")) {
    if (aggressiveAction && actionState.minRaiseTo !== null && Math.random() < 0.24) {
      return {
        actionType: aggressiveAction,
        amount: actionState.minRaiseTo,
      };
    }

    return { actionType: "check" };
  }

  if (actionState.allowedActions.includes("call")) {
    const callPressure = actionState.callAmount / Math.max(actionState.maxRaiseTo, 1);

    if (aggressiveAction && actionState.minRaiseTo !== null && callPressure <= 0.12 && Math.random() < 0.18) {
      return {
        actionType: aggressiveAction,
        amount: actionState.minRaiseTo,
      };
    }

    if (callPressure <= 0.3 || Math.random() < 0.2) {
      return { actionType: "call" };
    }
  }

  if (actionState.allowedActions.includes("all_in") && actionState.maxRaiseTo > 0 && Math.random() < 0.08) {
    return { actionType: "all_in" };
  }

  if (actionState.allowedActions.includes("fold")) {
    return { actionType: "fold" };
  }

  return null;
}

function chooseBotRunItTwiceDecision(): boolean {
  return Math.random() < 0.62;
}

interface BotSuggestedReactionCandidate {
  eventKey: string;
  targetAccountId: string;
  emojis: readonly string[];
  eligibleSenderAccountIds: string[];
  probability: number;
}

async function buildBotSuggestedReactionCandidate(
  registry: RoomRegistry,
  slug: string,
  snapshot: RoomSnapshot,
  nowMs = Date.now(),
): Promise<BotSuggestedReactionCandidate | null> {
  if (!snapshot.adminOptions.suggestedGesturesEnabled) {
    return null;
  }

  const probability = normalizeBotSuggestedGestureProbability(snapshot.adminOptions.botSuggestedGestureReactionProbability);

  return await buildBotBigRaiseSuggestedReactionCandidate(registry, slug, snapshot, probability)
    ?? buildBotTankingSuggestedReactionCandidate(snapshot, nowMs, probability)
    ?? buildBotBigWinSuggestedReactionCandidate(snapshot, nowMs, probability);
}

async function buildBotBigRaiseSuggestedReactionCandidate(
  registry: RoomRegistry,
  slug: string,
  snapshot: RoomSnapshot,
  probability: number,
): Promise<BotSuggestedReactionCandidate | null> {
  const currentHand = snapshot.currentHand;
  const actorAccountId = currentHand?.actorAccountId;

  if (!currentHand || !actorAccountId || !isBotAccountId(actorAccountId)) {
    return null;
  }

  const latestAction = currentHand.actions.at(-1);

  if (!latestAction || latestAction.actorAccountId === actorAccountId || latestAction.street !== currentHand.street) {
    return null;
  }

  if (latestAction.type !== "raise" && latestAction.type !== "all_in") {
    return null;
  }

  let actorSnapshot: RoomSnapshot;

  try {
    actorSnapshot = await registry.getRoomSnapshot(slug, actorAccountId);
  } catch {
    return null;
  }

  const heroActionState = actorSnapshot.currentHand?.heroActionState;

  if (!heroActionState?.canAct || heroActionState.hasFolded || heroActionState.isAllIn || heroActionState.callAmount <= 0) {
    return null;
  }

  const bigBlind = Math.max(1, currentHand.blindLevel.bigBlind);
  const potBeforeAction = Math.max(0, currentHand.pot - latestAction.amount);
  const callAmount = heroActionState.callAmount;
  const qualifiesByBlind = callAmount >= bigBlind * BIG_RAISE_MIN_CALL_BIG_BLIND_MULTIPLE;
  const qualifiesByPot = potBeforeAction > 0 && (callAmount / potBeforeAction) >= BIG_RAISE_MIN_CALL_POT_RATIO;

  if (!qualifiesByBlind && !qualifiesByPot) {
    return null;
  }

  return {
    eventKey: `${currentHand.id}:${latestAction.orderIndex}:${latestAction.actorAccountId}`,
    targetAccountId: latestAction.actorAccountId,
    emojis: BIG_RAISE_SUGGESTED_EMOJIS,
    eligibleSenderAccountIds: [actorAccountId],
    probability,
  };
}

function buildBotTankingSuggestedReactionCandidate(
  snapshot: RoomSnapshot,
  nowMs: number,
  probability: number,
): BotSuggestedReactionCandidate | null {
  const turnMetrics = buildBotTurnMetrics(snapshot, nowMs);

  if (!turnMetrics || turnMetrics.kind !== "turn" || !turnMetrics.actorAccountId) {
    return null;
  }

  const startedAtMs = Date.parse(snapshot.turnState.currentTurnStartedAt!);

  if (Number.isNaN(startedAtMs)) {
    return null;
  }

  const qualifies = turnMetrics.isUsingTimeBank || (turnMetrics.isMainLow && (nowMs - startedAtMs) >= TANKING_TRIGGER_MIN_ELAPSED_MS);

  if (!qualifies) {
    return null;
  }

  const eligibleSenderAccountIds = getEligibleBotSuggestedReactionSenders(snapshot, turnMetrics.actorAccountId);

  if (eligibleSenderAccountIds.length === 0) {
    return null;
  }

  return {
    eventKey: `${snapshot.currentHand!.id}:tank:${snapshot.turnState.currentTurnStartedAt}:${turnMetrics.actorAccountId}`,
    targetAccountId: turnMetrics.actorAccountId,
    emojis: TANKING_SUGGESTED_EMOJIS,
    eligibleSenderAccountIds,
    probability,
  };
}

function buildBotBigWinSuggestedReactionCandidate(
  snapshot: RoomSnapshot,
  nowMs: number,
  probability: number,
): BotSuggestedReactionCandidate | null {
  if (snapshot.currentHand || !snapshot.lastCompletedHand || isBotAllInRunoutActive(snapshot.lastCompletedHand, nowMs)) {
    return null;
  }

  const concludedAtMs = Date.parse(snapshot.lastCompletedHand.concludedAt);

  if (Number.isNaN(concludedAtMs) || (nowMs - concludedAtMs) > BIG_WIN_SUGGESTED_MAX_AGE_MS) {
    return null;
  }

  const topWinner = snapshot.lastCompletedHand.winners.reduce<NonNullable<RoomSnapshot["lastCompletedHand"]>["winners"][number] | null>((currentTopWinner, winner) => {
    if (!currentTopWinner || winner.amountWon > currentTopWinner.amountWon) {
      return winner;
    }

    return currentTopWinner;
  }, null);

  if (!topWinner) {
    return null;
  }

  const currentBigBlind = Math.max(1, snapshot.blindState.currentLevel?.bigBlind ?? 1);
  const livePlayerCount = Math.max(2, snapshot.players.filter((player) => player.stack > 0 && !player.isSittingOut).length);
  const bigWinThreshold = currentBigBlind * livePlayerCount * BIG_WIN_MIN_POT_BIG_BLIND_MULTIPLE_PER_PLAYER;

  if (topWinner.amountWon < bigWinThreshold) {
    return null;
  }

  const eligibleSenderAccountIds = getEligibleBotSuggestedReactionSenders(snapshot, topWinner.accountId);

  if (eligibleSenderAccountIds.length === 0) {
    return null;
  }

  return {
    eventKey: `${snapshot.lastCompletedHand.handId}:big_win:${topWinner.accountId}`,
    targetAccountId: topWinner.accountId,
    emojis: BIG_WIN_SUGGESTED_EMOJIS,
    eligibleSenderAccountIds,
    probability,
  };
}

function getEligibleBotSuggestedReactionSenders(snapshot: RoomSnapshot, targetAccountId: string): string[] {
  return snapshot.players
    .filter((player) => isBotAccountId(player.accountId) && player.accountId !== targetAccountId && player.stack > 0 && !player.isSittingOut)
    .map((player) => player.accountId);
}

function buildBotTurnMetrics(
  snapshot: RoomSnapshot | null,
  nowMs: number,
): null | {
  actorAccountId: string | null;
  kind: "turn" | "run-it-twice";
  isUsingTimeBank: boolean;
  isMainLow: boolean;
} {
  if (!snapshot?.currentHand || !snapshot.turnState.currentTurnStartedAt || snapshot.turnState.turnSeconds === null) {
    return null;
  }

  const startedAtMs = Date.parse(snapshot.turnState.currentTurnStartedAt);

  if (Number.isNaN(startedAtMs)) {
    return null;
  }

  if (snapshot.currentHand.runItTwicePrompt) {
    return {
      actorAccountId: null,
      kind: "run-it-twice",
      isUsingTimeBank: false,
      isMainLow: false,
    };
  }

  if (!snapshot.currentHand.actorAccountId) {
    return null;
  }

  const elapsedMs = Math.max(0, nowMs - startedAtMs);
  const mainBudgetMs = snapshot.turnState.turnSeconds * 1000;
  const actorTimeBankMs = snapshot.turnState.timeBankSeconds === null
    ? 0
    : snapshot.turnState.timeBankMsByAccount[snapshot.currentHand.actorAccountId] ?? snapshot.turnState.timeBankSeconds * 1000;
  const mainRemainingMs = Math.max(0, mainBudgetMs - elapsedMs);
  const overflowMs = Math.max(0, elapsedMs - mainBudgetMs);
  const timeBankRemainingMs = Math.max(0, actorTimeBankMs - overflowMs);
  const timeBankBudgetMs = actorTimeBankMs + overflowMs;

  return {
    actorAccountId: snapshot.currentHand.actorAccountId,
    kind: "turn",
    isUsingTimeBank: mainRemainingMs === 0 && timeBankBudgetMs > 0 && timeBankRemainingMs < timeBankBudgetMs,
    isMainLow: mainBudgetMs > 0 && mainRemainingMs / mainBudgetMs <= 0.3,
  };
}

function isBotAllInRunoutActive(lastCompletedHand: NonNullable<RoomSnapshot["lastCompletedHand"]>, nowMs: number): boolean {
  const allInRunout = lastCompletedHand.allInRunout;
  const finalBoards = getBotCompletedHandBoards(lastCompletedHand);

  if (!allInRunout || finalBoards.length === 0) {
    return false;
  }

  const totalRevealSteps = finalBoards.reduce((totalCards, board) => totalCards + Math.max(0, board.length - Math.min(allInRunout.startBoardCount, board.length)), 0);

  if (totalRevealSteps === 0 || allInRunout.revealIntervalMs <= 0) {
    return false;
  }

  const concludedAtMs = Date.parse(lastCompletedHand.concludedAt);

  if (Number.isNaN(concludedAtMs)) {
    return false;
  }

  const revealedSteps = Math.floor(Math.max(0, nowMs - concludedAtMs) / allInRunout.revealIntervalMs);
  return revealedSteps < totalRevealSteps;
}

function getBotCompletedHandBoards(lastCompletedHand: NonNullable<RoomSnapshot["lastCompletedHand"]>) {
  const runoutBoards = lastCompletedHand.allInRunout?.runouts?.map((runout) => runout.board) ?? [];
  return runoutBoards.length ? runoutBoards : [lastCompletedHand.board];
}

function normalizeBotSuggestedGestureProbability(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_BOT_SUGGESTED_GESTURE_REACTION_PROBABILITY;
  }

  return Math.max(0, Math.min(1, value));
}

function chooseRandomItem<T>(items: readonly T[]): T | null {
  if (items.length === 0) {
    return null;
  }

  return items[Math.floor(Math.random() * items.length)] ?? null;
}
