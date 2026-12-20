import type { Page } from "@playwright/test";

import { ADMIN } from "./env";
import { api, createRoom, expect, game, register, seatPlayers, test, uniqueName, type Session } from "./fixtures";

const siteAdmin = () => api<Session>("/auth/login", { identifier: ADMIN.username, password: ADMIN.password });

/** The page never scrolls sideways, and names what sticks out when it does. */
async function expectNoSideScroll(page: Page) {
  // Polled, because phones first receive the desktop layout and switch right after loading.
  await expect.poll(() => page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    return document.documentElement.scrollWidth <= width ? [] : [
      `page is ${document.documentElement.scrollWidth}px wide in ${width}px`,
      ...[...document.querySelectorAll("body *")]
        .filter((element) => element.getBoundingClientRect().right > width + 1)
        .slice(0, 5)
        .map((element) => `${element.tagName}.${element.className}`),
    ];
  })).toEqual([]);
}

test("every page fits the screen", async ({ openAs, expectedErrors }) => {
  expectedErrors.push(/link\/NOTACODE.*400/);
  const admin = await siteAdmin();
  const club = await game("/admin/clubs", admin.token, { name: `Club ${uniqueName("")}` });
  const page = await openAs(admin, "/");

  for (const path of ["/", "/rooms", "/clubs", `/clubs/${club.slug}`, "/link/NOTACODE", "/admin/rooms", "/admin/clubs", "/admin/settings", "/rooms/sample-table"]) {
    await test.step(path, async () => {
      await page.goto(path);
      await expect(page.locator("h1, h2, .table-center").filter({ visible: true }).first()).toBeVisible();
      await expectNoSideScroll(page);
    });
  }
});

test("the action buttons stay on screen and uncovered during a turn", async ({ openAs, viewport, isMobile }) => {
  const players = [await register(), await register()];
  const slug = await createRoom(players[0]!);
  await seatPlayers(slug, players);
  const { currentHand } = await game(`/rooms/${slug}/start`, players[0]!.token, {});
  const actor = players.find((player) => player.account.id === currentHand.actorAccountId)!;
  const page = await openAs(actor, `/rooms/${slug}`);
  const sizes = isMobile
    ? [viewport!, { width: 375, height: 667 }, { width: 844, height: 390 }, { width: 932, height: 430 }]
    : [viewport!, { width: 1024, height: 768 }, { width: 1920, height: 1080 }];

  for (const size of sizes) {
    await test.step(`${size.width}x${size.height}`, async () => {
      await page.setViewportSize(size);

      for (const name of [/call 10$/i, /raise$/i, /fold$/i]) {
        const button = page.locator(".table-action-panel").getByRole("button", { name });
        await expect(button).toBeInViewport({ ratio: 0.99 });
        // A trial click fails when anything else is on top of the button.
        await button.click({ trial: true });
      }

      await expectNoSideScroll(page);
    });
  }
});

test("only the site admin can manage rooms", async ({ openAs, expectedErrors }) => {
  expectedErrors.push(/403/);
  const host = await register();
  const name = `Doomed ${uniqueName("")}`;
  const slug = await createRoom(host, { name });

  const visitor = await openAs(host, "/admin/rooms");
  await expect(visitor.getByText("This account cannot manage rooms")).toBeVisible();
  await visitor.goto("/admin/settings");
  await expect(visitor.getByText("This account cannot change site settings")).toBeVisible();

  const page = await openAs(await siteAdmin(), "/admin/rooms");
  page.on("dialog", (dialog) => void dialog.accept());
  await page.getByLabel(`Select ${name}`).check();
  await page.getByRole("button", { name: "Delete selected" }).first().click();
  await expect(page.getByLabel(`Select ${name}`)).toBeHidden();
  await expect(game(`/rooms/${slug}`)).rejects.toThrow(/404/);
});

test("the admin creates a club that everyone can see", async ({ openAs }) => {
  const name = `Club ${uniqueName("")}`;
  const page = await openAs(await siteAdmin(), "/admin/clubs");
  await page.getByLabel(/club name/i).first().fill(name);
  await page.getByRole("button", { name: /create club/i }).click();
  await expect(page.getByText(name).first()).toBeVisible();

  const visitor = await openAs(null, "/clubs");
  await visitor.getByRole("link", { name }).first().click();
  await expect(visitor.getByRole("heading", { name })).toBeVisible();
});
