import { expect, test } from '@playwright/test';

test('a tournament’s director reloading straight after the start comes back to the round, its table where it was', async ({ context }) => {
  const [director, ann] = [await context.newPage(), await context.newPage()];
  await director.setViewportSize({ width: 1280, height: 800 });
  await director.goto('/?net=local');
  await director.fill('input[aria-label="Your name"]', 'Dee');
  await director.getByRole('button', { name: 'Run a tournament' }).click();
  await director.getByLabel('Game', { exact: true }).selectOption('gin-rummy');
  await expect(director.getByText('Directing · Gin Rummy')).toBeVisible({ timeout: 20_000 });
  const code = (await director.locator('.code').getAttribute('aria-label'))!.replace('Code ', '');
  await ann.setViewportSize({ width: 852, height: 393 });
  await ann.goto('/?net=local');
  await ann.fill('input[aria-label="Your name"]', 'Ann');
  await ann.fill('input[aria-label="Table code"]', code);
  await ann.getByRole('button', { name: 'Sign me up' }).click();
  await expect(director.locator('.people li')).toHaveCount(1);
  await director.getByRole('button', { name: 'Add a bot' }).click();
  await expect(director.locator('.people li')).toHaveCount(2);
  await director.getByRole('button', { name: 'Start the tournament' }).click();
  await director.reload();
  await expect(director.getByText(/^Round 1 of/)).toBeVisible({ timeout: 20_000 });
  await expect(ann.locator('.table')).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => ann.evaluate(() => (window as unknown as { __round?: () => number | null }).__round?.()), { timeout: 20_000 }).toBe(1);
  await expect(director.getByText('Starting…')).toHaveCount(0, { timeout: 20_000 });
});

test('the host reloading straight after the deal comes back to the same game, same hand', async ({ page }) => {
  await page.setViewportSize({ width: 852, height: 393 });
  await page.goto('/?net=local');
  await page.fill('input[aria-label="Your name"]', 'Hana');
  await page.click('text=Start a table');
  await page.waitForURL(/#\/room\//);
  await page.locator('[data-game="hearts"]').first().click();
  for (let i = 0; i < 3; i++) await page.click('text=+ Add bot');
  await page.click('button:has-text("Deal Hearts")');
  await expect(page.locator('.hand .slot')).toHaveCount(13);
  const hand = await page.locator('.hand .card').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')).sort());
  // (at once: the game is saved as the page goes, not only a moment after each change)
  await page.reload();
  await expect(page.locator('.hand .slot')).toHaveCount(13, { timeout: 15_000 });
  const again = await page.locator('.hand .card').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')).sort());
  expect(again).toEqual(hand);
});
