import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { handCards } from './cards';

test.setTimeout(240_000);

/**
 * A standby director takes over (in one browser, `?net=local`: the relay's escrow stood in for by
 * the browser's storage): the director's tab hands a second tab its standby link, starts a Swiss
 * of Gin with two phones, and closes after the first round; the standby, once the director has
 * gone quiet, takes over, and the tournament goes on to the second round and the final standings.
 */
const URL = '/?net=local&seed=7&still';

type Hooks = { __phase?: () => string | null; __round?: () => number | null; __advance: (n: number) => number; __eventStep: (n: number) => number };
const hosting = (p: Page) =>
  p.evaluate(() => {
    const w = window as unknown as Hooks;
    return w.__round?.() ? { round: w.__round!(), phase: w.__phase?.() ?? null } : null;
  });
/** The phone hosting round `round`'s table, stepped to the game's end. */
async function playOut(phones: Page[], round: number) {
  await expect
    .poll(
      async () => {
        for (const p of phones) {
          const at = await hosting(p);
          if (at?.round === round && at.phase && at.phase !== 'gameOver') await p.evaluate(() => (window as unknown as Hooks).__advance(400));
        }
        return (await Promise.all(phones.map(hosting))).some((x) => x?.round === round && x.phase === 'gameOver');
      },
      { timeout: 60_000 },
    )
    .toBe(true);
}

/** A director's tab with a Swiss of Gin set up (`n` rounds), and a second tab standing by from its link, with a copy. */
async function directorAndStandby(context: BrowserContext, n: number) {
  const director = await context.newPage();
  await director.setViewportSize({ width: 1280, height: 800 });
  await director.goto(URL);
  await director.fill('input[aria-label="Your name"]', 'Dee');
  await director.getByRole('button', { name: 'Run a tournament' }).click();
  await director.getByLabel('Game', { exact: true }).selectOption('gin-rummy');
  await expect(director.getByText('Directing · Gin Rummy')).toBeVisible({ timeout: 20_000 });
  const rounds = director.locator('.opt', { hasText: 'Rounds' });
  for (let i = 0; i < 5 && Number(await rounds.locator('b').textContent()) !== n; i++)
    await rounds.getByRole('button', { name: Number(await rounds.locator('b').textContent()) < n ? 'More rounds' : 'Fewer rounds' }).click();
  const code = (await director.locator('.code').getAttribute('aria-label'))!.replace('Code ', '');

  // the standby: a second tab opens the link from the director's sheet
  await director.getByRole('button', { name: 'Standby director' }).click();
  const link = await director.getByLabel('Standby link').inputValue();
  expect(link).toContain(`#/standby/${code}/`);
  const standby = await context.newPage();
  await standby.setViewportSize({ width: 1280, height: 800 });
  await standby.goto(link);
  await expect(standby.getByText('Copy of the tournament from')).toBeVisible({ timeout: 20_000 });
  await expect(director.getByText('A device is standing by, with a copy.')).toBeVisible();
  await director.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  return { director, standby, code };
}

/** A phone signed up for the tournament. */
async function signUp(context: BrowserContext, code: string, name: string) {
  const p = await context.newPage();
  await p.setViewportSize({ width: 852, height: 393 });
  await p.goto(URL);
  await p.fill('input[aria-label="Your name"]', name);
  await p.fill('input[aria-label="Table code"]', code);
  await p.getByRole('button', { name: 'Sign me up' }).click();
  await expect(p.getByText("You're in.")).toBeVisible();
  return p;
}

test('a standby director takes over when the director’s tab closes, and the tournament goes on', async ({ context }) => {
  const { director, standby, code } = await directorAndStandby(context, 2);
  const phones: Page[] = [];
  for (const name of ['Ann', 'Bo']) phones.push(await signUp(context, code, name));
  await expect(director.locator('.people li')).toHaveCount(2);
  await director.getByRole('button', { name: 'Start the tournament' }).click();
  for (const p of phones) await expect(p.locator('.table')).toBeVisible({ timeout: 20_000 });
  await playOut(phones, 1);
  await expect(director.getByText("Every table's done")).toBeVisible({ timeout: 20_000 });

  // the director's tab closes; once it's been quiet a while, the standby takes over (its copy may be
  // from before the round's results: the tables send them again when they link up)
  await director.close();
  await standby.getByRole('button', { name: 'Take over directing' }).click({ timeout: 60_000 });
  await expect(standby.getByText('Directing · Gin Rummy')).toBeVisible({ timeout: 20_000 });
  await expect(standby.getByText("Every table's done")).toBeVisible({ timeout: 20_000 });
  await standby.getByRole('button', { name: 'Next round now' }).click();
  await expect(standby.getByText('Round 2 of 2')).toBeVisible();
  await playOut(phones, 2);
  await standby.getByRole('button', { name: 'Finish' }).click({ timeout: 30_000 });
  await expect(standby.getByText('Final standings')).toBeVisible();
  for (const p of phones) await expect(p.getByText("That's the tournament!")).toBeVisible({ timeout: 20_000 });
});

test('the director’s tab and a table’s host’s close together: the standby carries on that table too, and its player comes back to it', async ({ context }) => {
  const { director, standby, code } = await directorAndStandby(context, 1);
  // (nobody else is at their table to take it over: Ann plays a bot)
  const ann = await signUp(context, code, 'Ann');
  await director.getByRole('button', { name: 'Add a bot' }).click();
  await expect(director.locator('.people li')).toHaveCount(2);
  await director.getByRole('button', { name: 'Start the tournament' }).click();
  await expect(ann.locator('.table')).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await hosting(ann))?.round, { timeout: 20_000 }).toBe(1);
  await ann.evaluate(() => (window as unknown as Hooks).__advance(6));
  // the standby has the table's backup within a few seconds
  await expect.poll(() => standby.evaluate((c) => localStorage.getItem(`cards.standby.${c}.tables`), code), { timeout: 20_000 }).toBeTruthy();

  await Promise.all([director.close(), ann.close()]);
  await standby.getByRole('button', { name: 'Take over directing' }).click({ timeout: 60_000 });
  await expect(standby.getByText('Directing · Gin Rummy')).toBeVisible({ timeout: 20_000 });
  // once its host has had time to be back, the table's hosted here: its game moves on
  await expect.poll(() => standby.evaluate(() => (window as unknown as Hooks).__eventStep(1)), { timeout: 90_000, intervals: [2000] }).toBeGreaterThan(0);
  // Ann opens the app again: back to the tournament, and their seat at the table
  const back = await context.newPage();
  await back.setViewportSize({ width: 852, height: 393 });
  await back.goto(`${URL}#/event/${code}`);
  await expect(back.locator('.table')).toBeVisible({ timeout: 20_000 });
  await expect(handCards(back).first()).toBeVisible();
  await expect
    .poll(
      async () => {
        await standby.evaluate(() => (window as unknown as Hooks).__eventStep(400));
        return standby.getByText('Final standings').isVisible();
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  await expect(back.getByText("That's the tournament!")).toBeVisible({ timeout: 20_000 });
});
