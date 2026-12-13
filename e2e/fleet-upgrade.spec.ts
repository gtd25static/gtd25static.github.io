// The user's fleet, updated from the bae7227 build to this one, in the browser:
// two devices without Paranoid Mode and two with it (one the remote-unlock
// protected laptop, approved by a phone; one with a secondary passphrase), set
// up on the OLD build, then the server switched to the NEW build on the same
// origin (same IndexedDB, same service worker), each device taking the update
// the way it would: the update prompt. Checked: nothing lost, no sync-password
// prompt, the repository moved to the v2 formats by itself, remote unlock moved
// to HPKE and works, the secondary passphrase still opens.
//
// Needs the old build: run with OLD_DIST=<path to a bae7227 `dist`>
//   (git worktree add --detach ../gtd25.worktrees/fixtures-bae7227 bae7227 && npm run build there)
// Skipped without it.
import { createServer, type Server } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { test, expect } from './fixtures';
import type { FakeGitHub } from './fake-github';
import {
  MAIN_PASSPHRASE, SECONDARY_PASSPHRASE, appShell, closeSettings, configureSync, createList, createTask, enableParanoid,
  lock, lockHeading, openApp, openSettings, setSecondaryPassphrase, unlock, taskCards, openList, findMarkers,
} from './helpers';

const OLD_DIST = process.env.OLD_DIST;
const NEW_DIST = resolve(process.cwd(), 'dist'); // playwright runs from the project root
const PORT = 4319;
const BASE = `http://localhost:${PORT}`;
const LIST = 'Fleet list secret';
const TASKS = ['Fleet task one secret', 'Fleet task two secret'];
const LAPTOP_TASK = 'Laptop task secret';

const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.wasm': 'application/wasm', '.ico': 'image/x-icon',
};

/** A static server whose root can be switched: the same origin serves the old build, then the new one. */
function startServer(): { server: Server; serve: (dir: string) => void } {
  let root = '';
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', BASE).pathname);
    let file = join(root, path);
    if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) file = join(root, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(readFileSync(file));
  });
  server.listen(PORT);
  return { server, serve: (dir) => { root = dir; } };
}

async function device(browser: Browser, github: FakeGitHub): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: BASE });
  await github.install(context);
  const page = await context.newPage();
  await openApp(page);
  return { context, page };
}

async function nameDevice(page: Page, name: string): Promise<void> {
  const dialog = await openSettings(page, 'Security');
  const field = dialog.getByLabel("This device's name");
  await field.fill(name);
  await field.locator('xpath=ancestor::div[contains(@class,"items-end")][1]').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText(/Device name saved|Saved \(will publish on next sync\)/).first()).toBeVisible();
  await closeSettings(page);
}

async function expectContent(page: Page, extra: string[] = []): Promise<void> {
  await openList(page, LIST, { timeout: 90_000 });
  for (const title of [...TASKS, ...extra]) await expect(taskCards(page).filter({ hasText: title })).toBeVisible({ timeout: 60_000 });
}

/** The main script of the build in `dir` (hashed: it names the build). */
function mainScript(dir: string): string {
  const m = /<script[^>]*src="([^"]*\/assets\/index-[^"]+\.js)"/.exec(readFileSync(join(dir, 'index.html'), 'utf8'));
  if (!m) throw new Error(`no main script in ${dir}/index.html`);
  return m[1];
}

/** Take the update the way the user would: reload, and accept the prompt the app shows. */
async function takeUpdate(page: Page): Promise<void> {
  const target = mainScript(NEW_DIST);
  const running = () => page.evaluate(() => Array.from(document.scripts).map((s) => new URL(s.src || 'x:', location.href).pathname));
  const button = page.getByRole('button', { name: 'Update now' });
  await expect(async () => {
    if ((await running()).includes(target)) return;
    if (!(await button.isVisible())) await page.reload();
    await expect(button).toBeVisible({ timeout: 15_000 });
    await button.click();
    await expect.poll(running, { timeout: 20_000 }).toContain(target);
  }).toPass({ timeout: 180_000 });
}

/** Unlock with the passphrase — behind "Enter passphrase instead" where remote unlock is set up. */
async function unlockWithPassphrase(page: Page, passphrase: string): Promise<boolean> {
  const instead = page.getByRole('button', { name: /Enter passphrase instead/ });
  if (await instead.isVisible()) await instead.click();
  return unlock(page, passphrase);
}

const passwordPrompt = (page: Page) => page.getByRole('dialog').filter({ hasText: 'Encryption Password Required' });
const moveDialog = (page: Page) => page.getByRole('dialog', { name: 'Updating the encryption' });

test('the whole fleet updates from bae7227: nothing lost, no prompt, repository and remote unlock moved', async ({ browser, github }) => {
  test.skip(!OLD_DIST, 'set OLD_DIST to a bae7227 build to run');
  test.setTimeout(1_500_000);
  const { server, serve } = startServer();
  try {
    serve(resolve(OLD_DIST!));

    // --- on the OLD build ---
    const phone = await device(browser, github); // approver, Paranoid off
    await createList(phone.page, LIST);
    for (const t of TASKS) await createTask(phone.page, t);
    await configureSync(phone.page, github);
    await closeSettings(phone.page);
    await expect.poll(() => github.readText('gtd25-snapshot.json'), { timeout: 60_000 }).toBeTruthy();
    await nameDevice(phone.page, 'My Phone');

    const desktop = await device(browser, github); // Paranoid off
    await configureSync(desktop.page, github);
    await closeSettings(desktop.page);
    await expectContent(desktop.page);

    const laptop = await device(browser, github); // Paranoid, remote unlock via the phone
    await configureSync(laptop.page, github);
    await closeSettings(laptop.page);
    await nameDevice(laptop.page, 'Work Laptop');
    await enableParanoid(laptop.page, MAIN_PASSPHRASE);
    await closeSettings(laptop.page);
    await expectContent(laptop.page);
    await createTask(laptop.page, LAPTOP_TASK);
    const security = await openSettings(laptop.page, 'Security');
    await security.getByRole('button', { name: 'Set up remote unlock' }).click();
    await security.getByRole('checkbox', { name: /My Phone/ }).check();
    await security.getByRole('button', { name: 'Enable for selected' }).click();
    await laptop.page.getByPlaceholder('Vault passphrase').fill(MAIN_PASSPHRASE);
    await laptop.page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(laptop.page.getByText('Remote unlock enabled').first()).toBeVisible({ timeout: 60_000 });
    await closeSettings(laptop.page);
    const phoneSecurity = await openSettings(phone.page, 'Security');
    await phoneSecurity.getByRole('button', { name: 'Check for new invitations' }).click();
    await expect(phoneSecurity.locator('li').filter({ hasText: 'Work Laptop' })).toBeVisible({ timeout: 30_000 });
    await closeSettings(phone.page);

    const tablet = await device(browser, github); // Paranoid with a secondary passphrase
    await configureSync(tablet.page, github);
    await closeSettings(tablet.page);
    await enableParanoid(tablet.page, MAIN_PASSPHRASE);
    await closeSettings(tablet.page);
    await setSecondaryPassphrase(tablet.page, SECONDARY_PASSPHRASE);
    await closeSettings(tablet.page);
    await expectContent(tablet.page, [LAPTOP_TASK]);

    await lock(laptop.page);
    await lock(tablet.page);
    const oldSalt = JSON.parse(github.readText('gtd25-snapshot.json')!).encryptionSalt as string;
    expect(oldSalt.startsWith('$')).toBe(false);

    // --- the NEW build is deployed ---
    serve(NEW_DIST);

    // The desktop updates first: it moves the repository by itself (dialog), then shows everything.
    await takeUpdate(desktop.page);
    await expect.poll(() => (JSON.parse(github.readText('gtd25-snapshot.json')!).encryptionSalt as string).startsWith('$g2a$'), { timeout: 240_000 }).toBe(true);
    await expect(moveDialog(desktop.page)).toBeHidden({ timeout: 240_000 });
    await expect(passwordPrompt(desktop.page)).toHaveCount(0);
    await expectContent(desktop.page, [LAPTOP_TASK]);

    // The phone follows with the password it stores: no prompt.
    await takeUpdate(phone.page);
    await expectContent(phone.page, [LAPTOP_TASK]);
    await expect(passwordPrompt(phone.page)).toHaveCount(0);

    // The laptop updates at its lock screen, opens, follows, and moves its remote unlock to HPKE.
    await takeUpdate(laptop.page);
    await expect(lockHeading(laptop.page)).toBeVisible({ timeout: 60_000 });
    expect(await unlockWithPassphrase(laptop.page, MAIN_PASSPHRASE)).toBe(true);
    await expectContent(laptop.page, [LAPTOP_TASK]);
    await expect(passwordPrompt(laptop.page)).toHaveCount(0);
    await expect.poll(() => Object.entries(github.repoContents())
      .filter(([p]) => p.includes('gtd25-approver-'))
      .map(([, b]) => Buffer.from(b, 'base64').toString('utf8')).join('\n'), { timeout: 240_000 }).toContain('"rukHpke"');

    // A real remote unlock, in HPKE: the phone approves.
    const prompt = phone.page.getByRole('dialog', { name: 'Remote unlock requested' });
    await expect(async () => { // the phone takes the new key on its next tick
      await lock(laptop.page);
      await laptop.page.getByRole('button', { name: /Request unlock from a trusted device/ }).click();
      await expect(prompt).toBeVisible({ timeout: 45_000 });
    }).toPass({ timeout: 240_000 });
    const requestKey = github.paths().find((p) => p.startsWith('main:gtd25-unlock-req-'))!; // `branch:path`
    expect(github.readText(requestKey.slice('main:'.length))).toContain('"hpke"');
    await prompt.getByRole('button', { name: 'Approve unlock' }).click({ timeout: 10_000 });
    await expect(appShell(laptop.page)).toBeVisible({ timeout: 60_000 });

    // The tablet: updates locked, opens with its passphrase, everything there.
    await takeUpdate(tablet.page);
    await expect(lockHeading(tablet.page)).toBeVisible({ timeout: 60_000 });
    expect(await unlock(tablet.page, MAIN_PASSPHRASE)).toBe(true);
    await expectContent(tablet.page, [LAPTOP_TASK]);
    await expect(passwordPrompt(tablet.page)).toHaveCount(0);

    // The repository: v2 throughout, the old salt nowhere, no plaintext, no ECIES left.
    const files = Object.entries(github.repoContents()).map(([p, b]) => [p, Buffer.from(b, 'base64').toString('utf8')] as const);
    const dump = files.map(([, t]) => t).join('\n');
    expect(dump.includes(oldSalt)).toBe(false);
    expect(findMarkers(dump, [LIST, ...TASKS, LAPTOP_TASK])).toEqual([]);
    expect(dump).not.toContain('"epk"');
    for (const [p, t] of files.filter(([p]) => p.endsWith('.json'))) {
      for (const m of t.matchAll(/"_enc":"([^"]*)"/g)) expect(m[1].startsWith('g.'), `${p}: v2 ciphertext`).toBe(true);
    }

    // Last: the secondary passphrase still opens the tablet (slot 2 written by the old build).
    await lock(tablet.page);
    expect(await unlock(tablet.page, SECONDARY_PASSPHRASE)).toBe(true);
    await expect(appShell(tablet.page)).toBeVisible();

    for (const d of [phone, desktop, laptop, tablet]) await d.context.close();
  } finally {
    server.close();
  }
});
