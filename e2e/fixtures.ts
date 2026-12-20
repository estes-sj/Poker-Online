import { randomUUID } from "node:crypto";
import { test as base, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

import { API_URL, GAME_URL } from "./env";

export { expect };

export interface Session {
  token: string;
  account: { id: string; username: string; displayName: string; email: string | null; isGuest: boolean; createdAt: string };
}

export const uniqueName = (prefix = "e2e") => `${prefix}${randomUUID().slice(0, 8)}`;

async function call<T>(url: string, options: { token?: string; body?: object } = {}): Promise<T> {
  const response = await fetch(url, {
    method: options.body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      // The API limits sign-ins per address, and every test comes from this machine.
      "x-forwarded-for": randomUUID(),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();

  if (!response.ok) {
    throw new Error(`${url}: ${response.status} ${text}`);
  }

  return JSON.parse(text) as T;
}

export const api = <T = any>(path: string, body: object, token?: string) => call<T>(`${API_URL}/v1${path}`, { body, token });
export const game = <T = any>(path: string, token?: string, body?: object) => call<T>(`${GAME_URL}/v1${path}`, { body, token });

export function register(username = uniqueName()): Promise<Session> {
  return api<Session>("/auth/register", { email: `${username}@example.test`, username, password: "password-123" });
}

/** Opens a table through the API and returns its slug. */
export async function createRoom(host: Session, options: object = {}): Promise<string> {
  const room = await game<{ slug: string }>("/rooms", host.token, {
    name: `Table ${uniqueName("")}`,
    maxPlayers: 6,
    startingStack: 1000,
    autoStartNextHand: false,
    blindSchedule: [{ level: 1, smallBlind: 10, bigBlind: 20, durationMinutes: 60 }],
    ...options,
  });
  return room.slug;
}

/** Seats and readies players from seat 0. The first one is the host and approves the rest. */
export async function seatPlayers(slug: string, players: Session[]) {
  const [host] = players;

  for (const [seatIndex, player] of players.entries()) {
    const snapshot = await game(`/rooms/${slug}/seat`, player.token, { displayName: player.account.username, seatIndex });
    const request = snapshot.pendingSeatRequests.find((entry: { accountId: string }) => entry.accountId === player.account.id);

    if (request) {
      await game(`/rooms/${slug}/seat-request/decision`, host!.token, { requestId: request.id, approved: true });
    }

    await game(`/rooms/${slug}/ready`, player.token, { isReady: true });
  }
}

export async function seatBots(slug: string, host: Session, seats: number[]) {
  for (const seatIndex of seats) {
    await game(`/rooms/${slug}/admin/seat-bot`, host.token, { seatIndex });
  }
}

const HARMLESS = [
  // About one load in a hundred, React logs this on the long table list and redraws the page, with nothing wrong on screen.
  /\/rooms: Minified React error #418/,
  // Safari logs requests it drops when the page changes. A real cross-site mistake still fails in Chrome.
  /Failed to fetch RSC payload|due to access control checks/,
  // Logged when the page replaces its connection, for example right after a password unlocks the table.
  /WebSocket is closed before the connection is established/,
];

interface Fixtures {
  /** Opens a page signed in as the given player (or signed out), on the project's device. */
  openAs: (session: Session | null, path: string) => Promise<Page>;
  /** Text of browser errors a test expects, such as the 4xx reply to a wrong password. */
  expectedErrors: RegExp[];
}

export const test = base.extend<Fixtures>({
  expectedErrors: async ({}, use) => {
    await use([]);
  },
  // Fails any test whose pages log an error or throw, even if everything on screen looks right.
  openAs: async ({ browser, expectedErrors }, use) => {
    const contexts: BrowserContext[] = [];
    const errors: string[] = [];

    await use(async (session, path) => {
      const context = await newContext(browser, session);
      contexts.push(context);
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(`${page.url()}: ${error.message}`));
      page.on("console", (message) => {
        if (message.type() === "error") {
          errors.push(`${page.url()}: ${message.text()}`);
        }
      });
      await page.goto(path);
      return page;
    });

    await Promise.all(contexts.map((context) => context.close()));
    expect(errors.filter((error) => ![...HARMLESS, ...expectedErrors].some((pattern) => pattern.test(error)))).toEqual([]);
  },
});

async function newContext(browser: Browser, session: Session | null) {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": randomUUID() } });
  await context.addInitScript((stored) => {
    // Only on the first page of the tab, so signing out in a test sticks.
    if (stored && !window.sessionStorage.getItem("e2e-signed-in")) {
      window.localStorage.setItem("river-club-session", JSON.stringify(stored));
      window.sessionStorage.setItem("e2e-signed-in", "1");
    }

    window.sessionStorage.setItem("river-club-mobile-layout-recommendation-dismissed", "1");
  }, session);
  return context;
}
