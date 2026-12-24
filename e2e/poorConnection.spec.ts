import { existsSync } from 'node:fs';
import { expect, test, type Browser, type Page, type WebSocketRoute } from '@playwright/test';
import { showing } from './cards';

test.setTimeout(150_000);

/**
 * A table over a bad connection, through our relay (run here: see playwright.config.ts): each phone
 * a browser of its own, linked by the relay alone. A `Line` is a phone's connection to it, which
 * can die without a word (as when a phone moves from Wi-Fi to cell: its socket still looks open,
 * and nothing gets through), or lose a message.
 */
const RELAY = `ws://127.0.0.1:${Number(process.env.PW_PORT ?? 4173) + 2}`;
test.skip(!existsSync('relay/node_modules/.bin/wrangler'), 'the relay isn’t installed here: pnpm -C relay install');

class Line {
  /** Sockets opened so far. */
  opened = 0;
  private dead = new Set<number>();
  /** True: this message from the relay never arrives. */
  lose: (text: string) => boolean = () => false;
  /** Every socket open now dies, and nobody's told. */
  die() {
    for (let i = 1; i <= this.opened; i++) this.dead.add(i);
  }
  take(ws: WebSocketRoute) {
    const me = ++this.opened;
    const relay = ws.connectToServer();
    ws.onMessage((m) => void (this.dead.has(me) || relay.send(m)));
    relay.onMessage((m) => void (this.dead.has(me) || this.lose(String(m)) || ws.send(m)));
    ws.onClose((code, reason) => void (this.dead.has(me) || relay.close({ code, reason })));
    relay.onClose((code, reason) => void (this.dead.has(me) || ws.close({ code, reason })));
  }
}

async function phone(browser: Browser, name: string, code?: string): Promise<{ page: Page; line: Line }> {
  const context = await browser.newContext({ viewport: { width: 852, height: 393 }, baseURL: test.info().project.use.baseURL });
  const page = await context.newPage();
  const line = new Line();
  await page.routeWebSocket(/\/room\/lamplight/, (ws) => line.take(ws));
  // (no direct links: everything goes through the relay, as on many cell networks)
  await page.addInitScript(() => void delete (window as { RTCPeerConnection?: unknown }).RTCPeerConnection);
  await page.goto(`/?net=relay&relay=${RELAY}&seed=7${code ? `#/join/${code}` : ''}`);
  await page.fill('input[aria-label="Your name"]', name);
  await page.click(code ? 'text=Deal me in' : 'text=Start a table');
  await page.waitForURL(/#\/room\//);
  return { page, line };
}

/** Hana hosts Hearts with Ann, Ben and a bot. */
async function hearts(browser: Browser) {
  const hana = await phone(browser, 'Hana');
  const code = hana.page.url().split('/').pop()!;
  const ann = await phone(browser, 'Ann', code);
  await expect(hana.page.locator('.lobby li', { hasText: 'Ann' })).toBeVisible({ timeout: 20_000 });
  const ben = await phone(browser, 'Ben', code);
  await expect(hana.page.locator('.lobby li', { hasText: 'Ben' })).toBeVisible({ timeout: 20_000 });
  await hana.page.locator('[data-game="hearts"]').first().click();
  await hana.page.click('text=+ Add bot');
  await hana.page.click('button:has-text("Deal Hearts")');
  for (const p of [hana, ann, ben]) await expect(p.page.locator('.hand .slot')).toHaveCount(13, { timeout: 20_000 });
  return { hana, ann, ben, code };
}
const holding = (page: Page) => page.locator('.hand .slot').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')).sort());
/** Pick three cards and pass them. */
async function pass(page: Page) {
  for (const i of [0, 4, 8]) {
    const slot = page.locator('.hand .slot').nth(i);
    await slot.click({ position: await showing(slot) });
  }
  await page.getByRole('button', { name: /^Pass/ }).click();
}
/** Their pass has reached the host (there's nothing more for them to do until everyone has). */
const hasPassed = (page: Page, timeout = 25_000) => expect(page.getByRole('button', { name: /^Pass/ })).toHaveCount(0, { timeout });
const close = (...all: { page: Page }[]) => Promise.all(all.map((p) => p.page.context().close()));

test('a move made just as the phone changes networks gets there', async ({ browser }) => {
  const { hana, ann, ben } = await hearts(browser);
  ann.line.die();
  await pass(ann.page);
  // she's told it's on its way; then her phone has found its way back, and the move has been made, once
  await expect(ann.page.getByText('Sending your move…')).toBeVisible();
  await hasPassed(ann.page);
  await expect(ann.page.getByText('Sending your move…')).toBeHidden();
  expect(ann.line.opened).toBe(2);
  await close(hana, ann, ben);
});

test('the host changes networks: the players carry on where they were', async ({ browser }) => {
  const { hana, ann, ben } = await hearts(browser);
  hana.line.die();
  await pass(ann.page);
  await hasPassed(ann.page, 45_000);
  await pass(ben.page);
  await hasPassed(ben.page);
  await expect(ben.page.locator('.reconnect')).toHaveCount(0);
  await close(hana, ann, ben);
});

test('the host’s phone dies: a player takes over, though the relay’s first answer is lost, and the game goes on', async ({ browser }) => {
  const { hana, ann, ben } = await hearts(browser);
  const [anns, bens] = [await holding(ann.page), await holding(ben.page)];
  // (Ann's phone has a backup: it's sent a moment after the deal)
  await expect.poll(() => ann.page.evaluate(() => !!localStorage.getItem('cards.backup')), { timeout: 15_000 }).toBe(true);
  await close(hana);
  const take = ann.page.getByRole('button', { name: 'Take over hosting' });
  await expect(take).toBeVisible({ timeout: 45_000 });
  let lost = 0;
  ann.line.lose = (m) => m.includes('"takeover"') && m.includes('"key"') && lost++ === 0;
  await take.click();
  await expect(ann.page.getByText('You’re hosting the table now')).toBeVisible({ timeout: 40_000 });
  expect(lost).toBeGreaterThan(1);
  // everyone has the cards they had, and Ben's next move counts at the new host's table
  expect(await holding(ann.page)).toEqual(anns);
  await expect(ben.page.locator('.reconnect')).toHaveCount(0, { timeout: 20_000 });
  expect(await holding(ben.page)).toEqual(bens);
  await pass(ben.page);
  await hasPassed(ben.page, 20_000);
  await close(ann, ben);
});

test('the host leaves on purpose: the table carries on at the next player’s phone', async ({ browser }) => {
  const { hana, ann, ben } = await hearts(browser);
  const bens = await holding(ben.page);
  await hana.page.getByRole('button', { name: 'Menu' }).click();
  await hana.page.getByRole('button', { name: 'Leave table' }).click();
  await hana.page.getByRole('button', { name: 'Leave, and let Ann host' }).click();
  await expect(hana.page.getByRole('button', { name: 'Start a table' })).toBeVisible({ timeout: 15_000 });
  // (no waiting to be sure Hana's gone: she said so)
  await expect(ann.page.getByText('You’re hosting the table now')).toBeVisible({ timeout: 15_000 });
  await expect(ben.page.locator('.reconnect')).toHaveCount(0, { timeout: 15_000 });
  expect(await holding(ben.page)).toEqual(bens);
  await pass(ben.page);
  await hasPassed(ben.page, 20_000);
  await close(hana, ann, ben);
});

test('the host closes the table: everyone is told, and nobody is left looking for it', async ({ browser }) => {
  const { hana, ann, ben } = await hearts(browser);
  await hana.page.getByRole('button', { name: 'Menu' }).click();
  await hana.page.getByRole('button', { name: 'Leave table' }).click();
  await hana.page.getByRole('button', { name: 'Close the table for everyone' }).click();
  for (const p of [ann, ben]) await expect(p.page.getByRole('button', { name: 'Start a table' })).toBeVisible({ timeout: 15_000 });
  await close(hana, ann, ben);
});
