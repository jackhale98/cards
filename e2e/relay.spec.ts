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

/**
 * Multi-table poker with its tables on the players' phones, stepped from a seed: the phone hosting
 * the table is knocked out, and hands it to the other player's phone on its way to the event.
 */
test('through the relay: a poker host is knocked out, and the other player’s phone hosts the table from there', async ({ context }) => {
  type Hooks = {
    __round?: () => number | null;
    __advance: (n: number) => number;
    __eventClock: (minutes: number) => void;
    __eventStep: (n: number) => number;
    __snapshot: () => string;
  };
  // (dealt from this seed, with the blinds below, the host is the first person out)
  const at = `${URL}&seed=3&still`;
  /** A few moves at the table this phone hosts, stopping if they knock it out (the next hand waits a few seconds: it's gone by then). */
  const play = (p: Page) =>
    p.evaluate(() => {
      const w = window as unknown as Hooks;
      const out = () => {
        const { lobby, state } = JSON.parse(w.__snapshot()).snap;
        const me = lobby.playing?.indexOf(lobby.seats.find((s: { host?: boolean }) => s.host)?.id) ?? -1;
        return state?.phase === 'handOver' && state.players[me]?.chips === 0;
      };
      for (let i = 0; i < 6 && w.__round?.() && !out(); i++) w.__advance(1);
    });
  /** The game at the table this phone hosts. */
  const game = (p: Page) =>
    p.evaluate(() => {
      const { state } = JSON.parse((window as unknown as Hooks).__snapshot()).snap;
      return { phase: state.phase as string, blind: state.data.bb as number };
    });
  const hosts = (p: Page) => p.evaluate(() => !!(window as unknown as Hooks).__round?.());
  const director = await context.newPage();
  await director.setViewportSize({ width: 1280, height: 800 });
  await director.goto(at);
  await director.fill('input[aria-label="Your name"]', 'Dee');
  await director.getByRole('button', { name: 'Run a tournament' }).click();
  await director.getByLabel('Game', { exact: true }).selectOption('holdem');
  await expect(director.getByText(/Directing · Texas Hold.em · Multi-table/)).toBeVisible({ timeout: 20_000 });
  await director.getByRole('button', { name: 'Players’ phones' }).click();
  const code = (await director.locator('.code').getAttribute('aria-label'))!.replace('Code ', '');
  const phones: Page[] = [];
  for (const name of ['Jack', 'Kim']) {
    const p = await context.newPage();
    await p.setViewportSize({ width: 852, height: 393 });
    await p.goto(at);
    await p.fill('input[aria-label="Your name"]', name);
    await p.fill('input[aria-label="Table code"]', code);
    await p.getByRole('button', { name: 'Sign me up' }).click();
    await expect(p.getByText("You're in.")).toBeVisible({ timeout: 20_000 });
    phones.push(p);
  }
  for (let i = 0; i < 2; i++) await director.getByRole('button', { name: 'Add a bot' }).click();
  await director.getByRole('button', { name: 'Start the tournament' }).click();
  for (const p of phones) await expect(p.locator('.table')).toBeVisible({ timeout: 40_000 });
  await expect.poll(async () => (await Promise.all(phones.map(hosts))).filter(Boolean).length, { timeout: 20_000 }).toBe(1);
  const host = (await hosts(phones[0])) ? phones[0] : phones[1];
  const other = phones.find((p) => p !== host)!;

  // the blinds go right up, once, for every hand from the second: put up as it's played, how fast this
  // machine is would decide who goes out first (and with the other person out, there's nobody to hand it to)
  const { blind } = await game(host);
  await director.evaluate(() => (window as unknown as Hooks).__eventClock(110));
  await expect
    .poll(
      async () => {
        await host.evaluate(() => (window as unknown as Hooks).__advance(1));
        return (await game(host)).phase;
      },
      { timeout: 30_000, intervals: [50] },
    )
    .toBe('handOver');
  await expect.poll(async () => (await game(host)).blind, { timeout: 15_000 }).toBeGreaterThan(blind);

  // the table played on until its host is out: their phone goes back to the event…
  await expect
    .poll(
      async () => {
        await play(host);
        return host.url();
      },
      { timeout: 60_000, intervals: [400] },
    )
    .toContain(`#/event/${code}`);
  // …and the other's hosts the table, well before anyone would have noticed it had gone quiet (45 seconds)
  await expect.poll(() => hosts(other), { timeout: 15_000 }).toBe(true);
  await expect(director.getByText(/phone is off/)).toHaveCount(0);
  await expect(host.getByText('Find my table')).toHaveCount(0);
  // it plays on, to the end of the tournament
  await expect
    .poll(
      async () => {
        await play(other);
        // (only bots left: the director's device has the table)
        await director.evaluate(() => (window as unknown as Hooks).__eventStep(20));
        return director.getByText('Final standings').isVisible();
      },
      { timeout: 90_000, intervals: [400] },
    )
    .toBe(true);
  await expect(director.getByLabel('Standings').locator('li:not(.head)').first().locator('.pts')).toHaveText('4000');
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
