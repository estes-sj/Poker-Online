import { api, expect, register, test, uniqueName } from "./fixtures";

test("creates an account, signs out and signs back in", async ({ openAs, expectedErrors }) => {
  expectedErrors.push(/401/);
  const username = uniqueName();
  const page = await openAs(null, "/");
  const account = page.locator("#account");

  await account.getByRole("tab", { name: "Create account" }).click();
  await account.getByLabel("Email").fill(`${username}@example.test`);
  await account.getByLabel("Username").fill(username);
  await account.getByLabel("Password").fill("password-123");
  await account.getByRole("button", { name: "Create account" }).click();
  await expect(account.getByText(username, { exact: true })).toBeVisible();

  await account.getByRole("button", { name: "Sign out" }).click();
  await page.reload();
  await account.getByRole("tab", { name: "Sign in" }).click();
  await account.getByLabel("Email or username").fill(username);
  await account.getByLabel("Password").fill("wrong-password");
  await account.getByRole("button", { name: "Sign in" }).click();
  await expect(account.getByText("Invalid credentials.")).toBeVisible();

  // What was typed survives the error, so only the password needs fixing.
  await expect(account.getByLabel("Email or username")).toHaveValue(username);
  await account.getByLabel("Password").fill("password-123");
  await account.getByRole("button", { name: "Sign in" }).click();
  await expect(account.getByText(username, { exact: true })).toBeVisible();

  await page.reload();
  await expect(account.getByText(username, { exact: true })).toBeVisible();
});

test("plays as a guest, then turns the guest into a full account", async ({ openAs }) => {
  const page = await openAs(null, "/");
  const account = page.locator("#account");
  await account.getByLabel("Display name").fill("Guest Gia");
  await account.getByRole("button", { name: "Continue as guest" }).click();
  await expect(account.getByText("Save your recovery code")).toBeVisible();
  const recoveryCode = await account.locator("code").innerText();
  await account.getByRole("button", { name: "I saved it" }).click();

  const otherDevice = await openAs(null, "/");
  await otherDevice.getByRole("button", { name: "Have a code from another device?" }).click();
  await otherDevice.getByLabel("Code").fill(recoveryCode.toLowerCase());
  await otherDevice.getByRole("button", { name: "Continue" }).click();
  await expect(otherDevice.locator("#account").getByText("Guest Gia")).toBeVisible();

  const username = uniqueName();
  await account.getByRole("button", { name: /Create full account/ }).click();
  await account.getByLabel("Email").fill(`${username}@example.test`);
  await account.getByLabel("Username").fill(username);
  await account.getByLabel("Password").fill("password-123");
  await account.getByRole("button", { name: "Create full account" }).click();
  await expect(account.getByText(`${username}@example.test`)).toBeVisible();
});

test("signs in another device with a one-time link", async ({ openAs, expectedErrors }) => {
  expectedErrors.push(/400/);
  const session = await register();
  const page = await openAs(session, "/");
  await page.getByRole("button", { name: /Use on another device/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(/[0-9A-Z]{3}.?[0-9A-Z]{3}/);
  const code = (await dialog.innerText()).match(/\b[0-9A-Z]{3}[ -]?[0-9A-Z]{3}\b/)![0].replace(/[ -]/, "");

  const other = await openAs(null, `/link/${code}?next=/rooms`);
  // The link itself also ends in /rooms, so match the path only.
  await expect(other).toHaveURL(/^[^?]+\/rooms$/);
  await other.goto("/");
  await expect(other.locator("#account").getByText(session.account.username, { exact: true })).toBeVisible();

  const late = await openAs(null, `/link/${code}`);
  await expect(late.getByText("This link did not work")).toBeVisible();
});

for (const next of ["//evil.test", "/\\evil.test", "/\t/evil.test"]) {
  test(`a device link never leads to another site (${JSON.stringify(next)})`, async ({ openAs }) => {
    const session = await register();
    const { code } = await api("/auth/device-link", {}, session.token);
    const page = await openAs(null, `/link/${code}?next=${encodeURIComponent(next)}`);
    await expect(page.locator("#account").getByText(session.account.username, { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:3110\/$/);
  });
}
