import type { Page } from "@playwright/test";

import { api, createRoom, expect, game, register, seatBots, seatPlayers, test } from "./fixtures";

const mediaButton = (page: Page, name: "Cam" | "Mic") =>
  page.locator(`.table-chat-mobile-dock__button--${name.toLowerCase()}, .table-chat-panel__action-button:text-is("${name}")`).filter({ visible: true });

test("ten players all fit on the table", async ({ openAs }) => {
  const host = await register();
  const slug = await createRoom(host, { maxPlayers: 10 });
  await seatPlayers(slug, [host]);
  await seatBots(slug, host, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  await game(`/rooms/${slug}/start`, host.token, {});
  const page = await openAs(host, `/rooms/${slug}`);
  const { players } = await game(`/rooms/${slug}`, host.token);

  for (const player of players) {
    await expect(page.locator(".table-seat").filter({ hasText: player.displayName }).first()).toBeInViewport({ ratio: 0.9 });
  }
});

test("both players vote to run it twice and see two boards", async ({ openAs }) => {
  const players = [await register(), await register()];
  const slug = await createRoom(players[0]!, { runItTwiceEnabled: true });
  await seatPlayers(slug, players);
  const pages = await Promise.all(players.map((player) => openAs(player, `/rooms/${slug}`)));
  let snapshot = await game(`/rooms/${slug}/start`, players[0]!.token, {});

  for (let move = 0; move < 2; move += 1) {
    const actor = players.find((player) => player.account.id === snapshot.currentHand.actorAccountId)!;
    snapshot = await game(`/rooms/${slug}/action`, actor.token, { actionType: "all_in" });
  }

  await Promise.all(pages.map(async (page) => {
    await expect(page.locator(".table-action-panel").getByText("Run it twice?")).toBeVisible();
    await page.locator(".table-action-panel .action-button.green").click();
  }));

  for (const page of pages) {
    await expect(page.locator(".table-center").getByText("Run 2")).toBeVisible();
  }

  const { players: seats } = await game(`/rooms/${slug}`, players[0]!.token);
  expect(seats.reduce((sum: number, seat: any) => sum + seat.stack, 0)).toBe(2000);
});

test.describe("cameras", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Only Chromium can fake a camera.");

  test("players see each other's cameras while playing", async ({ openAs, isMobile }) => {
    const players = [await register(), await register(), await register()];
    const slug = await createRoom(players[0]!);
    await seatPlayers(slug, players);
    const pages = await Promise.all(players.map((player) => openAs(player, `/rooms/${slug}`)));

    // Everyone turns both on at the same moment, by tapping on phones and with the hotkeys on computers.
    await Promise.all(pages.map(async (page) => {
      if (isMobile) {
        await mediaButton(page, "Cam").click();
        await mediaButton(page, "Mic").click();
        return;
      }

      await mediaButton(page, "Cam").waitFor();
      await page.keyboard.press("v");
      await page.keyboard.press("m");
    }));
    await game(`/rooms/${slug}/start`, players[0]!.token, {});

    for (const page of pages) {
      await expect(mediaButton(page, "Cam")).toHaveClass(/--active/);
      await expect(mediaButton(page, "Mic")).toHaveClass(/--active/);
      await expect.poll(() => page.evaluate(() =>
        [...document.querySelectorAll("video")].filter((video) => video.readyState >= 2 && !video.paused && video.videoWidth > 0).length),
      { timeout: 25_000 }).toBeGreaterThanOrEqual(3);
      await expect(page.locator(".table-center__pot")).toHaveText("Pot 30");
    }
  });

  test("ten cameras and mics keep playing while a hand is played", async ({ openAs, expectedErrors }) => {
    expectedErrors.push(/400/);
    const players = [];

    for (let index = 0; index < 10; index += 1) {
      players.push(await register());
    }

    const slug = await createRoom(players[0]!, { maxPlayers: 10 });
    await seatPlayers(slug, players);
    const page = await openAs(players[0]!, `/rooms/${slug}`);

    // Nine full table pages would need ninety video decoders, so the other players only send.
    const tokens = await Promise.all(players.slice(1).map((player) => api("/media/token", { slug }, player.token)));
    const senders = await openAs(null, "/");
    await senders.addScriptTag({ path: "apps/web/node_modules/livekit-client/dist/livekit-client.umd.js" });
    await senders.evaluate(async (grants) => {
      const { Room } = (window as any).LivekitClient;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: 320, height: 180, frameRate: 15 } });
      (window as any).senders = await Promise.all(grants.map(async ({ token }: any) => {
        const room = new Room();
        await room.connect(`${location.origin.replace("http", "ws")}/livekit`, token, { autoSubscribe: false });
        await room.localParticipant.publishTrack(stream.getVideoTracks()[0]!.clone(), { simulcast: false, source: "camera" });
        await room.localParticipant.publishTrack(stream.getAudioTracks()[0]!.clone(), { source: "microphone" });
        return room;
      }));
    }, tokens);

    await mediaButton(page, "Cam").click();
    await mediaButton(page, "Mic").click();
    const clocks = () => page.evaluate(() =>
      [...document.querySelectorAll("video")].filter((video) => !video.paused && video.videoWidth > 0).map((video) => video.currentTime));
    await expect.poll(async () => (await clocks()).length, { timeout: 40_000 }).toBeGreaterThanOrEqual(10);

    const before = await clocks();
    let snapshot = await game(`/rooms/${slug}/start`, players[0]!.token, {});

    for (let move = 0; snapshot.currentHand?.actorAccountId && move < 60; move += 1) {
      const actor = players.find((player) => player.account.id === snapshot.currentHand.actorAccountId)!;

      if (actor === players[0]) {
        // The watching player mashes the button. Only the first press may count.
        await page.locator(".table-action-panel__button").filter({ hasText: /^(check|call)/i, visible: true }).first().click({ clickCount: 4 });
        await expect.poll(async () => (snapshot = await game(`/rooms/${slug}`, actor.token)).currentHand?.actorAccountId ?? null).not.toBe(actor.account.id);
        continue;
      }

      const owes = snapshot.currentHand.currentBet > (snapshot.currentHand.streetContributions[actor.account.id] ?? 0);
      snapshot = await game(`/rooms/${slug}/action`, actor.token, { actionType: owes ? "call" : "check" });
    }

    expect(snapshot.players.reduce((sum: number, player: any) => sum + player.stack, 0)).toBe(10_000);
    const after = await clocks();
    expect(after.length).toBeGreaterThanOrEqual(10);
    expect(after.filter((time) => time > Math.max(...before)).length).toBeGreaterThanOrEqual(10);
  });
});
