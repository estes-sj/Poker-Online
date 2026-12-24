import type { Page } from "@playwright/test";

import { createRoom, expect, game, register, seatBots, seatPlayers, test, uniqueName, type Session } from "./fixtures";

// On desktop the hotkey is part of the button's name, as in "k Check".
const actionButton = (page: Page, name: string) => page.locator(".table-action-panel").getByRole("button", { name: new RegExp(`^(\\w )?${name}$`, "i") });
const pot = (page: Page) => page.locator(".table-center__pot");
const chips = (snapshot: any): number =>
  snapshot.players.reduce((total: number, player: any) => total + player.stack, 0) + (snapshot.currentHand?.pot ?? 0);

/** Clicks Check, or Call when there is a bet, whenever it is this player's turn, until the hand ends. */
async function playToShowdown(slug: string, host: Session, pages: Map<string, Page>) {
  await expect(async () => {
    const { currentHand } = await game(`/rooms/${slug}`, host.token);

    if (currentHand?.actorAccountId) {
      const page = pages.get(currentHand.actorAccountId)!;
      await actionButton(page, "(check|call [\\d,]+)").first().click({ timeout: 2000 });
    }

    expect((await game(`/rooms/${slug}`, host.token)).currentHand).toBeNull();
  }).toPass({ timeout: 40_000, intervals: [100] });
}

test("opens a table from the home page and finds it in the list", async ({ openAs }) => {
  const host = await register();
  const page = await openAs(host, "/");
  const name = `Friday ${uniqueName("")}`;
  await page.getByLabel("Table name").fill(name);
  await page.getByText("More options").click();
  await page.getByLabel("Custom blind schedule").click();
  await page.getByLabel("Level 1 big blind").fill("5");
  await page.getByRole("button", { name: "Open table" }).click();
  await expect(page.getByText("Big blind must be greater than the small blind.", { exact: true })).toBeVisible();

  await page.getByLabel("Level 1 big blind").fill("30");
  await page.getByRole("button", { name: "Open table" }).click();
  await expect(page.locator('#host-a-game a[href^="/rooms/"]')).toBeVisible();

  await expect(page.getByLabel("Table name")).toHaveValue(name);

  await page.reload();
  await page.getByRole("button", { name: "Same as last time" }).click();
  await expect(page.getByLabel("Table name")).toHaveValue(name);
  await page.getByText("More options").click();
  await expect(page.getByLabel("Level 1 big blind")).toHaveValue("30");

  await page.goto("/rooms");
  await page.getByRole("link", { name }).click();
  await expect(page.locator(".table-center")).toBeVisible();
  await expect(page.getByText("Mark ready and start a hand when the table is set.")).toBeVisible();
});

test("two people sit down, play a hand to showdown and chat", async ({ openAs }) => {
  const [host, player] = [await register(), await register()];
  const slug = await createRoom(host);
  const hostPage = await openAs(host, `/rooms/${slug}`);
  const playerPage = await openAs(player, `/rooms/${slug}`);

  const sit = async (page: Page, seat: number, confirm: string) => {
    await page.locator(".table-seat", { hasText: `Seat ${seat}` }).getByRole("button", { name: "Join" }).click();
    await page.getByRole("dialog", { name: "Seat request" }).getByRole("button", { name: confirm }).click();
  };
  await sit(hostPage, 1, "Sit down");
  await sit(playerPage, 3, "Send request");
  await playerPage.getByRole("dialog", { name: "Seat request sent" }).getByRole("button").last().click();
  await hostPage.getByRole("button", { name: "Let in" }).click();

  for (const page of [hostPage, playerPage]) {
    await page.locator(".table-center").getByRole("button", { name: "Ready" }).click();
  }

  await hostPage.locator(".table-center").getByRole("button", { name: "Start hand" }).click();
  await expect(pot(playerPage)).toHaveText("Pot 30");

  // Each player sees two cards of their own and none of the other player's.
  const views = await Promise.all([host, player].map((session) => game(`/rooms/${slug}`, session.token)));
  expect(views[0].currentHand.heroHoleCards).not.toEqual(views[1].currentHand.heroHoleCards);

  const pages = new Map([[host.account.id, hostPage], [player.account.id, playerPage]]);
  await playToShowdown(slug, host, pages);
  const snapshot = await game(`/rooms/${slug}`, host.token);
  expect(chips(snapshot)).toBe(2000);
  expect(snapshot.lastCompletedHand.board).toHaveLength(5);

  for (const page of [hostPage, playerPage]) {
    await expect(pot(page)).toHaveText("Pot 40");
  }

  await playerPage.locator(".table-chat-floater").getByRole("button", { name: "Chat", exact: true }).click();
  const composer = playerPage.getByPlaceholder("Type a table message");

  if (!(await composer.isVisible())) {
    await playerPage.locator(".table-chat-panel").getByRole("button", { name: "Chat", exact: true }).click();
  }

  await composer.fill("good hand");
  await composer.press("Enter");
  await expect.poll(async () => (await game(`/rooms/${slug}`, host.token)).chatMessages.at(-1)?.content).toBe("good hand");
});

test("a new visitor signs up at the table and lands in the seat request", async ({ openAs }) => {
  const host = await register();
  const slug = await createRoom(host);
  const page = await openAs(null, `/rooms/${slug}`);
  await page.locator(".table-seat").getByRole("button", { name: "Join" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Sign in or register to continue" });
  await dialog.getByPlaceholder("display name").fill("Walk In");
  await dialog.getByRole("button", { name: "Continue as guest" }).click();
  await page.getByRole("dialog", { name: "Save your recovery code" }).getByRole("button", { name: "I saved it" }).click();
  await page.getByRole("dialog", { name: "Seat request" }).getByRole("button", { name: "Send request" }).click();
  await expect.poll(async () => (await game(`/rooms/${slug}`, host.token)).pendingSeatRequests.map((entry: any) => entry.displayName)).toEqual(["Walk In"]);
});

test("a locked table opens only with its password", async ({ openAs, expectedErrors }) => {
  expectedErrors.push(/400/);
  const [host, viewer] = [await register(), await register()];
  const slug = await createRoom(host, { password: "open sesame" });
  const page = await openAs(viewer, `/rooms/${slug}`);
  const gate = page.getByRole("dialog", { name: "Room password required" });

  await gate.getByPlaceholder("room password").fill("wrong");
  await gate.getByRole("button", { name: "Unlock room" }).click();
  await expect(gate.getByText("Room password is incorrect.")).toBeVisible();
  await gate.getByPlaceholder("room password").fill("open sesame");
  await gate.getByRole("button", { name: "Unlock room" }).click();
  await expect(page.locator(".table-center")).toBeVisible();
  await page.reload();
  await expect(page.locator(".table-center")).toBeVisible();
});

test("raises with the bet controls", async ({ openAs }) => {
  const players = [await register(), await register()];
  const slug = await createRoom(players[0]!);
  await seatPlayers(slug, players);
  const { currentHand } = await game(`/rooms/${slug}/start`, players[0]!.token, {});
  const actor = players.find((player) => player.account.id === currentHand.actorAccountId)!;
  const page = await openAs(actor, `/rooms/${slug}`);

  await actionButton(page, "raise").click();
  await page.locator(".table-action-panel input[type=number]").fill("80");
  await page.locator(".table-action-panel input[type=submit]").click();
  await expect.poll(async () => (await game(`/rooms/${slug}`, actor.token)).currentHand.currentBet).toBe(100);
  await expect(actionButton(page, "raise")).toBeHidden();
});

test("a double tap on Let in admits one player, not the next one too", async ({ openAs }) => {
  const [host, ...guests] = [await register(), await register(), await register()];
  const slug = await createRoom(host!);
  await seatPlayers(slug, [host!]);

  for (const [index, guest] of guests.entries()) {
    await game(`/rooms/${slug}/seat`, guest.token, { displayName: guest.account.username, seatIndex: index + 1 });
  }

  const page = await openAs(host!, `/rooms/${slug}`);
  await expect(page.getByText("1 more waiting")).toBeVisible();
  const button = page.getByRole("button", { name: "Let in" });
  await button.click({ trial: true });
  const box = (await button.boundingBox())!;
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2, { delay: 30 });
  await page.waitForTimeout(600);
  expect((await game(`/rooms/${slug}`, host!.token)).pendingSeatRequests).toHaveLength(1);
  await button.click();
  await expect.poll(async () => (await game(`/rooms/${slug}`, host!.token)).players.length).toBe(3);
});

test("raises by the size of the pot", async ({ openAs }) => {
  const players = [await register(), await register()];
  const slug = await createRoom(players[0]!);
  await seatPlayers(slug, players);
  const { currentHand } = await game(`/rooms/${slug}/start`, players[0]!.token, {});
  const actor = players.find((player) => player.account.id === currentHand.actorAccountId)!;
  const page = await openAs(actor, `/rooms/${slug}`);

  await actionButton(page, "raise").click();
  await page.getByRole("button", { name: "Pot", exact: true }).click();
  // Blinds of 10 and 20: call 10 into a pot of 40, then raise by 40.
  await page.getByRole("button", { name: "Raise to 60" }).click();
  await expect.poll(async () => (await game(`/rooms/${slug}`, actor.token)).currentHand.currentBet).toBe(60);
});

test("muting the table lasts through a reload", async ({ openAs }) => {
  const host = await register();
  const slug = await createRoom(host);
  const page = await openAs(host, `/rooms/${slug}`);
  await page.locator(".table-menu-cluster__button--sound").click();
  await page.getByRole("button", { name: "Mute all" }).click();
  await page.reload();
  await page.locator(".table-menu-cluster__button--sound").click();
  await expect(page.getByLabel("Your turn")).toHaveValue("0");
  await expect(page.getByRole("button", { name: "Turn sound on" })).toBeVisible();
});

test("mashing a button sends one move, never two", async ({ openAs, expectedErrors }) => {
  expectedErrors.push(/400/);
  const players = [await register(), await register()];
  const slug = await createRoom(players[0]!);
  await seatPlayers(slug, players);
  const { currentHand } = await game(`/rooms/${slug}/start`, players[0]!.token, {});
  const [first, second] = [...players].sort((player) => (player.account.id === currentHand.actorAccountId ? -1 : 1));
  const page = await openAs(first!, `/rooms/${slug}`);
  await openAs(second!, `/rooms/${slug}`);
  const button = actionButton(page, "call [\\d,]+");
  await button.waitFor();

  // Tap where the button is, as fast as the browser allows, even as the layout under the finger changes.
  const box = (await button.boundingBox())!;
  await Promise.all(Array.from({ length: 12 }, () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)));
  await expect(pot(page)).toHaveText("Pot 40");
  await page.waitForTimeout(500);
  const after = await game(`/rooms/${slug}`, first!.token);
  const moves = after.currentHand.actions.filter((action: any) => action.actorAccountId === first!.account.id && action.type === "call");
  expect(moves).toHaveLength(1);
  expect(after.currentHand.foldedAccountIds).toEqual([]);
  expect(chips(after)).toBe(2000);
});

test("catches up after a reload and after losing the network mid-hand", async ({ openAs, expectedErrors }) => {
  expectedErrors.push(/ERR_INTERNET_DISCONNECTED|WebSocket|network|offline|Load failed|internal error/i);
  const players = [await register(), await register()];
  const slug = await createRoom(players[0]!);
  await seatPlayers(slug, players);
  const { currentHand } = await game(`/rooms/${slug}/start`, players[0]!.token, {});
  const actor = players.find((player) => player.account.id === currentHand.actorAccountId)!;
  const watcher = players.find((player) => player !== actor)!;
  const page = await openAs(watcher, `/rooms/${slug}`);
  await expect(pot(page)).toHaveText("Pot 30");
  await page.reload();
  await expect(pot(page)).toHaveText("Pot 30");

  await page.context().setOffline(true);
  await game(`/rooms/${slug}/action`, actor.token, { actionType: "call" });
  await page.waitForTimeout(500);
  await page.context().setOffline(false);
  await expect(pot(page)).toHaveText("Pot 40");
  await expect(actionButton(page, "check")).toBeEnabled();
});

test("plays on against bots, hand after hand", async ({ openAs }) => {
  const host = await register();
  const slug = await createRoom(host, { autoStartNextHand: true, autoStartDelaySeconds: 1, runItTwiceEnabled: false });
  await seatPlayers(slug, [host]);
  await seatBots(slug, host, [1, 2]);
  await game(`/rooms/${slug}/start`, host.token, {});
  const page = await openAs(host, `/rooms/${slug}`);

  await expect(async () => {
    const fold = actionButton(page, "fold");

    if (await fold.isEnabled({ timeout: 200 }).catch(() => false)) {
      await fold.click({ timeout: 1000 });
    }

    const snapshot = await game(`/rooms/${slug}`, host.token);
    const bought = Object.values<number>(snapshot.buyInState.buyInTotalByAccount).reduce((sum, value) => sum + value, 0);
    const cashedOut = Object.values<number>(snapshot.ledgerState.buyOutByAccount).reduce((sum, value) => sum + value, 0);
    expect(chips(snapshot) + cashedOut).toBe(bought);
    expect(snapshot.handCount).toBeGreaterThanOrEqual(3);
  }).toPass({ timeout: 55_000, intervals: [300] });
});

test("the host pauses, resumes and archives a table", async ({ openAs }) => {
  const players = [await register(), await register()];
  const slug = await createRoom(players[0]!);
  await seatPlayers(slug, players);
  await game(`/rooms/${slug}/start`, players[0]!.token, {});
  const page = await openAs(players[0]!, `/rooms/${slug}`);
  const status = async () => (await game(`/rooms/${slug}`, players[0]!.token)).status;
  const admin = async (name: RegExp) => {
    const drawer = page.locator(".table-menu-drawer");

    if (!(await drawer.isVisible())) {
      await page.locator(".table-menu-cluster__button--admin").click();
    }

    await drawer.getByRole("button", { name }).click();
  };

  await admin(/pause/i);
  await expect.poll(status).toBe("paused");
  await admin(/resume/i);
  await expect.poll(status).toBe("active");

  const { currentHand } = await game(`/rooms/${slug}`, players[0]!.token);
  await game(`/rooms/${slug}/action`, players.find((player) => player.account.id === currentHand.actorAccountId)!.token, { actionType: "fold" });
  await admin(/archive/i);
  await expect.poll(status).toBe("archived");
  await page.goto("/rooms");
  await expect(page.getByRole("link", { name: "Review" }).first()).toBeVisible();
  await page.goto(`/rooms/${slug}`);
  await expect(page.getByRole("button", { name: /replay/i }).first()).toBeVisible();
});
