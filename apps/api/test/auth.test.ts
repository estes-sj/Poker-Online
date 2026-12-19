import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setGuestMode } from "../../../packages/db/src/guest-policy.js";
import { prisma } from "../../../packages/db/src/index.js";
import { buildApiServer } from "../src/server.js";
import { retireInactiveGuests } from "../src/services/guest-retirement.js";

const app = buildApiServer();
const DAY_MS = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

function uniqueName(prefix = "user") {
  return `${prefix}${randomUUID().slice(0, 8)}`;
}

// Each call gets its own client address by default, so rate limits only matter where a test sets one.
async function post(path: string, body: object = {}, options: { token?: string; address?: string } = {}) {
  const response = await app.inject({
    method: "POST",
    url: path,
    headers: {
      "x-forwarded-for": options.address ?? randomUUID(),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    payload: body,
  });
  return { status: response.statusCode, json: response.json() };
}

async function me(token?: string) {
  const response = await app.inject({ url: "/v1/auth/me", headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: response.statusCode, json: response.json() };
}

async function register(username = uniqueName()) {
  const result = await post("/v1/auth/register", { email: `${username}@example.test`, username, password: "password-123" });
  expect(result.status).toBe(201);
  return result.json as { token: string; account: { id: string; username: string; email: string } };
}

async function createGuest(displayName = "Guest Gia") {
  await setGuestMode(prisma, "all");
  const result = await post("/v1/auth/guest", { displayName });
  expect(result.status).toBe(201);
  return result.json as { token: string; recoveryCode: string; account: { id: string; username: string } };
}

describe("accounts", () => {
  it("registers, signs in by username or email in any case, and never returns the password", async () => {
    const { account, token } = await register();

    expect((await me(token)).json.account.id).toBe(account.id);

    for (const identifier of [account.username.toUpperCase(), account.email.toUpperCase()]) {
      const login = await post("/v1/auth/login", { identifier, password: "password-123" });
      expect(login.status).toBe(200);
      expect(login.json.account.id).toBe(account.id);
      expect(JSON.stringify(login.json)).not.toMatch(/password/i);
    }
  });

  it("rejects bad sign-ups", async () => {
    const { account } = await register();
    const base = { email: `${uniqueName()}@example.test`, username: uniqueName(), password: "password-123" };

    for (const [override, message] of [
      [{ password: "short" }, /8 characters/],
      [{ username: "ab" }, /3 characters/],
      [{ username: "a@b.test" }, /cannot contain @/],
      [{ username: account.username.toUpperCase() }, /already taken/],
      [{ email: account.email.toUpperCase() }, /already registered/],
      [{ email: "nope" }, /must be valid/],
      [{ email: "" }, /required/],
    ] as const) {
      const result = await post("/v1/auth/register", { ...base, ...override });
      expect(result.status).toBe(400);
      expect(result.json.error).toMatch(message);
    }
  });

  it("gives the same answer for a wrong password and an unknown account", async () => {
    const { account } = await register();
    const wrongPassword = await post("/v1/auth/login", { identifier: account.username, password: "wrong-password" });
    const unknown = await post("/v1/auth/login", { identifier: uniqueName(), password: "wrong-password" });

    expect(wrongPassword.status).toBe(401);
    expect(unknown).toEqual(wrongPassword);
  });

  it("limits repeated sign-in attempts from one address", async () => {
    const address = randomUUID();
    const attempt = () => post("/v1/auth/login", { identifier: "nobody", password: "wrong-password" }, { address });
    const statuses: number[] = [];

    for (let index = 0; index < 11; index += 1) {
      statuses.push((await attempt()).status);
    }

    expect(statuses).toEqual([...Array(10).fill(401), 429]);
  });

  it("rejects missing, unknown and expired sessions", async () => {
    expect((await me()).status).toBe(401);
    expect((await me("session_unknown")).status).toBe(401);

    const { account, token } = await register();
    await prisma.session.updateMany({ where: { userId: account.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await me(token)).status).toBe(401);
  });

  it("extends an active session once half its lifetime has passed", async () => {
    const { account, token } = await register();
    await prisma.session.updateMany({ where: { userId: account.id }, data: { expiresAt: new Date(Date.now() + DAY_MS) } });
    expect((await me(token)).status).toBe(200);

    const session = await prisma.session.findFirstOrThrow({ where: { userId: account.id } });
    expect(session.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * DAY_MS);
  });

  it("creates the configured admin account at startup", async () => {
    const login = await post("/v1/auth/login", { identifier: "siteadmin", password: "site-admin-password" });
    expect(login.status).toBe(200);
  });
});

describe("guests", () => {
  it("only creates guests when guest play is on", async () => {
    await setGuestMode(prisma, "off");
    expect((await post("/v1/auth/guest", { displayName: "Gia" })).status).toBe(403);

    await setGuestMode(prisma, "per-room");
    expect((await post("/v1/auth/guest", { displayName: "Gia", roomSlug: "no-such-room" })).status).toBe(403);

    await setGuestMode(prisma, "all");
    expect((await post("/v1/auth/guest", { displayName: "G" })).status).toBe(400);
    expect((await post("/v1/auth/guest", { displayName: "Gia" })).status).toBe(201);
  });

  it("recovers a guest with a loosely typed code and drops the old code after a new one", async () => {
    const guest = await createGuest();
    const typed = guest.recoveryCode.toLowerCase().replace(/-/g, " ");
    const recovered = await post("/v1/auth/guest/recover", { recoveryCode: typed });
    expect(recovered.json.account.id).toBe(guest.account.id);

    const rotated = await post("/v1/auth/guest/recovery-code", {}, { token: guest.token });
    expect((await post("/v1/auth/guest/recover", { recoveryCode: guest.recoveryCode })).status).toBe(400);
    expect((await post("/v1/auth/guest/recover", { recoveryCode: rotated.json.recoveryCode })).status).toBe(200);
  });

  it("upgrades a guest to a full account and keeps the same identity", async () => {
    const guest = await createGuest();
    const username = uniqueName("upgraded");
    const credentials = { email: `${username}@example.test`, username, password: "password-123" };
    const upgraded = await post("/v1/auth/upgrade", credentials, { token: guest.token });

    expect(upgraded.status).toBe(200);
    expect(upgraded.json.account).toMatchObject({ id: guest.account.id, isGuest: false, username });
    expect((await post("/v1/auth/login", { identifier: username, password: "password-123" })).json.account.id).toBe(guest.account.id);
    expect((await post("/v1/auth/guest/recover", { recoveryCode: guest.recoveryCode })).status).toBe(400);
    expect((await post("/v1/auth/upgrade", credentials, { token: guest.token })).status).toBe(403);
  });

  it("retires only inactive guests", async () => {
    const [stale, active] = [await createGuest(), await createGuest()];
    await prisma.user.update({ where: { id: stale.account.id }, data: { lastSeenAt: new Date(Date.now() - 91 * DAY_MS) } });
    await retireInactiveGuests(prisma);

    expect((await me(stale.token)).status).toBe(401);
    expect((await me(active.token)).status).toBe(200);
  });
});

describe("device links", () => {
  it("signs in one other device, once", async () => {
    const { account, token } = await register();
    const { code } = (await post("/v1/auth/device-link", {}, { token })).json;
    const claims = await Promise.all([
      post("/v1/auth/device-link/claim", { code }),
      post("/v1/auth/device-link/claim", { code }),
    ]);

    expect(claims.map((claim) => claim.status).sort()).toEqual([200, 400]);
    expect(claims.find((claim) => claim.status === 200)?.json.account.id).toBe(account.id);
  });

  it("rejects expired and replaced codes", async () => {
    const { account, token } = await register();
    const first = (await post("/v1/auth/device-link", {}, { token })).json.code;
    const second = (await post("/v1/auth/device-link", {}, { token })).json.code;
    expect((await post("/v1/auth/device-link/claim", { code: first })).status).toBe(400);

    await prisma.deviceLinkCode.updateMany({ where: { userId: account.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await post("/v1/auth/device-link/claim", { code: second })).status).toBe(400);
  });

  it("needs a session", async () => {
    expect((await post("/v1/auth/device-link")).status).toBe(403);
  });
});

describe("media tokens", () => {
  it("issues a token for the signed-in player only", async () => {
    expect((await post("/v1/media/token", { slug: "any-room" })).status).toBe(401);

    const { account, token } = await register();
    const media = await post("/v1/media/token", { slug: "any-room" }, { token });
    expect(media.status).toBe(200);
    expect(media.json.participant.accountId).toBe(account.id);
  });

  it("keeps strangers out of a password-protected room", async () => {
    const [host, joined, stranger] = [await register(), await register(), await register()];
    const slug = uniqueName("locked-");
    await prisma.room.create({
      data: {
        slug,
        name: "Locked",
        adminId: host.account.id,
        passwordHash: "salt:hash",
        maxPlayers: 6,
        startingStack: 1000,
        blindSchedule: [],
        runtimeState: { joinedViewerAccountIds: [joined.account.id] },
      },
    });

    const statuses = await Promise.all([host, joined, stranger].map(async ({ token }) => (await post("/v1/media/token", { slug }, { token })).status));
    expect(statuses).toEqual([200, 200, 403]);
  });
});
