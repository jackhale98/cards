import { existsSync } from 'node:fs';
import { expect, test, type Browser, type Page } from '@playwright/test';

test.setTimeout(180_000);

/**
 * A tournament through our relay, run here (see playwright.config.ts), as phones go through it on
 * the real site: it vouches for each room's host and a message takes a moment to arrive, so a phone
 * says hello to the director twice before the first answer comes back. (Through the stand-in for one
 * browser, `?net=local`, that never happened, and a table whose host was turned away for answering
 * the first question stayed "Setting up…".) Two phones and bots: every phone's table is dealt.
 */
const RELAY = `ws://127.0.0.1:${Number(process.env.PW_PORT ?? 4173) + 2}`;
test.skip(!existsSync('relay/node_modules/.bin/wrangler'), 'the relay isn’t installed here: pnpm -C relay install');
const URL = `/?net=relay&relay=${RELAY}`;

test('through the relay: each phone’s table is seated and dealt, its host linked to the director', async ({ context }) => {
  const director = await context.newPage();
  await director.setViewportSize({ width: 1280, height: 800 });
  await director.goto(URL);
  await director.fill('input[aria-label="Your name"]', 'Dee');
  await director.getByRole('button', { name: 'Run a tournament' }).click();
  await director.getByLabel('Game', { exact: true }).selectOption('hearts');
  await expect(director.getByText('Directing · Hearts')).toBeVisible({ timeout: 20_000 });
  const code = (await director.locator('.code').getAttribute('aria-label'))!.replace('Code ', '');
  const phones: Page[] = [];
  for (const name of ['Jack', 'Kim']) {
    const p = await context.newPage();
    await p.setViewportSize({ width: 393, height: 852 });
    await p.goto(URL);
    await p.fill('input[aria-label="Your name"]', name);
    await p.fill('input[aria-label="Table code"]', code);
    await p.getByRole('button', { name: 'Sign me up' }).click();
    await expect(p.getByText("You're in.")).toBeVisible({ timeout: 20_000 });
    phones.push(p);
  }
  for (let i = 0; i < 6; i++) await director.getByRole('button', { name: 'Add a bot' }).click();
  await director.getByRole('button', { name: 'Start the tournament' }).click();
  for (const p of phones) await expect(p.locator('.table')).toBeVisible({ timeout: 40_000 });
  // (the director hears from every table: none still setting up)
  await expect(director.getByText('Setting up…')).toHaveCount(0, { timeout: 20_000 });
});

/** A phone (a browser of its own) at a table through the relay: hosting one, or joining `code`. */
async function phone(browser: Browser, name: string, code?: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 852, height: 393 }, baseURL: test.info().project.use.baseURL });
  const page = await context.newPage();
  await page.goto(`${URL}&seed=7${code ? `#/join/${code}` : ''}`);
  await page.fill('input[aria-label="Your name"]', name);
  await page.click(code ? 'text=Deal me in' : 'text=Start a table');
  await page.waitForURL(/#\/room\//);
  return page;
}
const holding = (page: Page) => page.locator('.hand .slot').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')).sort());

test('through the relay: the host’s phone dies, another player takes over, and everyone (the old host too) keeps their cards', async ({ browser }) => {
  const hana = await phone(browser, 'Hana');
  const code = hana.url().split('/').pop()!;
  const ann = await phone(browser, 'Ann', code);
  await expect(hana.locator('.lobby li', { hasText: 'Ann' })).toBeVisible({ timeout: 20_000 });
  const ben = await phone(browser, 'Ben', code);
  await expect(hana.locator('.lobby li', { hasText: 'Ben' })).toBeVisible({ timeout: 20_000 });
  await hana.locator('[data-game="hearts"]').first().click();
  await hana.click('text=+ Add bot');
  await hana.click('button:has-text("Deal Hearts")');
  for (const p of [hana, ann, ben]) await expect(p.locator('.hand .slot')).toHaveCount(13, { timeout: 20_000 });
  const cards = await Promise.all([hana, ann, ben].map(holding));
  // (the backups go out a moment after the deal)
  await hana.waitForTimeout(3000);

  await hana.goto('about:blank');
  await ann.getByRole('button', { name: 'Take over hosting' }).click({ timeout: 60_000 });
  await expect(ann.getByRole('button', { name: 'Take over hosting' })).toHaveCount(0, { timeout: 20_000 });
  await expect(ben.getByRole('button', { name: 'Take over hosting' })).toHaveCount(0, { timeout: 20_000 });
  await expect.poll(() => holding(ann), { timeout: 20_000 }).toEqual(cards[1]);
  await expect.poll(() => holding(ben), { timeout: 20_000 }).toEqual(cards[2]);

  // the old host is back: a player at Ann's table now, in the same seat
  await hana.goto(`${URL}#/room/${code}`);
  await expect.poll(() => holding(hana), { timeout: 30_000 }).toEqual(cards[0]);
  for (const p of [hana, ann, ben]) await p.context().close();
});
