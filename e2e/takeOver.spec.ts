import { expect, test, type Page } from '@playwright/test';
import { handCards, showing } from './cards';
import { cardsLanded } from './wait';

/** Someone who comes once the game has begun: they watch, and may take over a bot's seat. */

type Hooks = { __advance: (n: number) => number };
const name = (page: Page, who: string) => page.fill('input[aria-label="Your name"]', who);

test('a latecomer takes over a bot’s seat mid-game, and plays its cards', async ({ page, context }) => {
  await page.setViewportSize({ width: 852, height: 393 });
  await page.goto('/?net=local&seed=7&still');
  await name(page, 'Hana');
  await page.click('text=Start a table');
  await page.waitForURL(/#\/room\//);
  const code = page.url().split('/').pop();
  await page.locator('[data-game="hearts"]').first().click();
  for (let i = 0; i < 3; i++) await page.click('text=+ Add bot');
  await page.click('button:has-text("Deal Hearts")');
  await page.locator('.table').waitFor();
  // a trick under way
  await page.evaluate(() => (window as unknown as Hooks).__advance(6));

  const kim = await context.newPage();
  await kim.setViewportSize({ width: 667, height: 375 });
  await kim.goto(`/?net=local&seed=7&still#/join/${code}`);
  await name(kim, 'Kim');
  await kim.click('text=Deal me in');
  await kim.locator('.table').waitFor();
  await expect(kim.locator('.me')).toContainText('Watching');
  await expect(handCards(kim)).toHaveCount(0);

  // whose seat: each bot, and how it's doing
  await kim.getByRole('button', { name: 'Take over for a bot' }).click();
  const sheet = kim.getByRole('dialog', { name: 'Take over for' });
  await expect(sheet.locator('.target')).toHaveText([/Ada\s*\d+ pts/, /Bix\s*\d+ pts/, /Cleo\s*\d+ pts/]);
  // (names whole, even on a small phone held upright)
  await kim.setViewportSize({ width: 360, height: 640 });
  expect(await sheet.locator('.tname').evaluateAll((els) => els.every((e) => e.scrollWidth <= e.clientWidth))).toBe(true);
  await kim.setViewportSize({ width: 667, height: 375 });
  await sheet.getByRole('button', { name: /Bix/ }).click();

  // the cards are Kim's now, and everyone sees who has the seat
  await expect(kim.locator('.me')).toContainText('Kim');
  await expect.poll(() => handCards(kim).count()).toBeGreaterThan(8);
  await cardsLanded(kim);
  await expect(kim.getByRole('button', { name: /^Take over for/ })).toHaveCount(0);
  await expect(page.locator('.seats')).toContainText('Kim');
  await expect(page.locator('.seats')).not.toContainText('Bix');

  // and Kim plays them: the game waits for a card, and takes it
  const ready = kim.locator('.hand .slot:not([aria-disabled="true"])');
  const turn = () => kim.locator('.bar .btn', { hasText: 'Play' });
  await expect
    .poll(
      async () => {
        if (await turn().count()) return true;
        await page.evaluate(() => (window as unknown as Hooks).__advance(1));
        return false;
      },
      { timeout: 20_000, intervals: [200] },
    )
    .toBe(true);
  const had = await handCards(kim).count();
  await cardsLanded(kim);
  await ready.first().click({ position: await showing(ready.first()) });
  await turn().click();
  await expect(handCards(kim)).toHaveCount(had - 1);
});

test('with one bot, the button names it and one tap takes the seat, in a real-time game too', async ({ page, context }) => {
  await page.goto('/?net=local&seed=7&still');
  await name(page, 'Hana');
  await page.click('text=Start a table');
  await page.waitForURL(/#\/room\//);
  const code = page.url().split('/').pop();
  await page.locator('[data-game="slapjack"]').first().click();
  await page.click('text=+ Add bot');
  await page.click('button:has-text("Deal Slapjack")');
  await page.locator('.table').waitFor();

  const kim = await context.newPage();
  await kim.setViewportSize({ width: 852, height: 393 });
  await kim.goto(`/?net=local&seed=7&still#/join/${code}`);
  await name(kim, 'Kim');
  await kim.click('text=Deal me in');
  await kim.getByRole('button', { name: 'Take over for Ada' }).click();
  await expect(kim.locator('.me')).toContainText('Kim');
  await expect(page.locator('.seats')).toContainText('Kim');
});
