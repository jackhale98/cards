import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/**
 * Leaving by accident, and finding the way back: the browser's Back at a table, a table's code still
 * there after a wrong turn, and what everyone's told when a game is ended.
 */

/** A phone: a tab of its own (each tab is its own player; `?net=local` links tabs together). */
async function phone(ctx: BrowserContext, name: string, code?: string): Promise<Page> {
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 852, height: 393 });
  await page.goto('/?net=local&seed=7&still');
  await page.fill('input[aria-label="Your name"]', name);
  if (code) {
    await page.fill('input[aria-label="Table code"]', code);
    await page.click('text=Deal me in');
  } else await page.click('text=Start a table');
  await page.waitForURL(/#\/room\//);
  await expect(page.locator('.lobby')).toBeVisible();
  return page;
}
const codeOf = (page: Page) => page.url().split('/').pop()!;
async function hearts(context: BrowserContext) {
  const hana = await phone(context, 'Hana');
  const gus = await phone(context, 'Gus', codeOf(hana));
  await expect(hana.locator('.lobby li', { hasText: 'Gus' })).toBeVisible();
  await hana.locator('[data-game="hearts"]').first().click();
  await hana.click('text=+ Add bot');
  await hana.click('text=+ Add bot');
  await hana.click('button:has-text("Deal Hearts")');
  for (const p of [hana, gus]) await expect(p.getByRole('group', { name: 'Your hand' })).toBeVisible();
  return { hana, gus, code: codeOf(hana) };
}

test('Back at a table closes the sheet that’s open; for a host with players it asks before anything closes', async ({ context }) => {
  const { hana, gus, code } = await hearts(context);
  await hana.getByRole('button', { name: 'Menu' }).click();
  await expect(hana.getByRole('dialog')).toBeVisible();
  await hana.goBack();
  await expect(hana.getByRole('dialog')).toHaveCount(0);
  await expect(hana.locator('.table')).toBeVisible();
  expect(codeOf(hana)).toBe(code);
  // with nothing open, it asks; and staying leaves everything as it was
  await hana.goBack();
  const ask = hana.getByRole('dialog', { name: 'Leave the table?' });
  await expect(ask).toBeVisible();
  await ask.getByRole('button', { name: 'Stay' }).click();
  await expect(ask).toHaveCount(0);
  await expect(hana.locator('.table')).toBeVisible();
  await expect(gus.locator('.table')).toBeVisible();
  await expect(gus.locator('.reconnect')).toHaveCount(0);
});

test('Back closes a sheet for a player who came by an invite too; another address typed in goes there at once', async ({ context }) => {
  const host = await phone(context, 'Hana');
  const guest = await context.newPage();
  await guest.goto(`/?net=local#/join/${codeOf(host)}`);
  await guest.fill('input[aria-label="Your name"]', 'Ann');
  await guest.click('text=Deal me in');
  await expect(guest.locator('.lobby')).toBeVisible();
  const at = guest.url();
  await guest.click('.look-btn');
  await guest.locator('.sheet').waitFor();
  await guest.goBack();
  await expect(guest.locator('.sheet')).toHaveCount(0);
  await expect(guest.locator('.lobby')).toBeVisible();
  expect(guest.url()).toBe(at);
  await guest.click('.look-btn');
  await guest.locator('.sheet').waitFor();
  await guest.goto('/?net=local#/tv');
  await expect(guest.locator('[aria-label="Pairing code"]')).toBeVisible();
});

test('a player who leaves by accident goes back to the table from the home screen, to the same cards; not once it’s closed', async ({ context }) => {
  const { hana, gus, code } = await hearts(context);
  const cards = () => gus.locator('.hand .slot').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')).sort());
  await expect(gus.locator('.hand .slot')).toHaveCount(13);
  const had = await cards();
  await gus.goBack();
  await gus.getByRole('button', { name: `Back to table ${code}` }).click();
  await expect(gus.locator('.hand .slot')).toHaveCount(13, { timeout: 15_000 });
  expect(await cards()).toEqual(had);
  // the host closes the table: nothing to go back to
  await hana.getByRole('button', { name: 'Menu' }).click();
  await hana.getByRole('button', { name: 'Leave table' }).click();
  await hana.getByRole('button', { name: 'Close the table for everyone' }).click();
  await expect(gus.getByRole('button', { name: 'Start a table' })).toBeVisible({ timeout: 15_000 });
  await expect(gus.getByRole('button', { name: /Back to table/ })).toHaveCount(0);
});

test('ending a game midway takes a second tap, and the others are told', async ({ context }) => {
  const { hana, gus } = await hearts(context);
  await hana.getByRole('button', { name: 'Menu' }).click();
  await hana.getByRole('button', { name: 'Back to lobby' }).click();
  await expect(hana.locator('.table')).toBeVisible();
  await hana.getByRole('button', { name: 'End this game for everyone?' }).click();
  await expect(hana.locator('.lobby')).toBeVisible();
  await expect(gus.locator('.lobby')).toBeVisible();
  await expect(gus.getByText('The game was ended — back to the lobby')).toBeVisible();
});

test('a code nobody’s hosting is still in the box after Cancel, to put right', async ({ page }) => {
  await page.goto('/?net=local');
  await page.fill('input[aria-label="Your name"]', 'Gus');
  await page.fill('input[aria-label="Table code"]', 'KCRSP');
  await page.click('text=Deal me in');
  await expect(page.getByText('Finding table')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('input[aria-label="Table code"]')).toHaveValue('KCRSP');
  // (never having sat there, there's no table to go back to)
  await expect(page.getByRole('button', { name: /Back to table/ })).toHaveCount(0);
});

test('a table whose code doesn’t download says so, and opens after all on another try', async ({ page }) => {
  await page.goto('/?net=local');
  await page.fill('input[aria-label="Your name"]', 'Hana');
  let down = true;
  await page.route(/\/src\/net\/host\.ts/, (r) => (down ? r.abort() : r.continue()));
  await page.click('text=Start a table');
  await expect(page.getByText('Couldn’t open your table')).toBeVisible();
  down = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('.lobby')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.lobby li', { hasText: 'Hana' })).toContainText('host');
});

for (const size of [
  { name: 'phone on its side', width: 667, height: 320 },
  { name: 'portrait phone', width: 390, height: 844 },
]) {
  test(`a long name, its buttons and the way to leave all fit the lobby (${size.name})`, async ({ context }) => {
    const hana = await phone(context, 'Hana');
    const gus = await phone(context, 'Christopher Leeds', codeOf(hana));
    await hana.setViewportSize(size);
    // (wide letters, as some phones have: what fits in these fits in most)
    await hana.addStyleTag({ content: `:root { --font-ui: 'DejaVu Sans', Verdana, sans-serif }` });
    const row = hana.locator('.lobby li', { hasText: 'Christopher' });
    await expect(row).toBeVisible();
    const inside = await row.evaluate((li) => {
      const block = li.closest('.block')!.getBoundingClientRect();
      const name = li.querySelector('.ptext')!.getBoundingClientRect();
      return { fits: li.getBoundingClientRect().right <= block.right, name: name.width };
    });
    expect(inside.fits).toBe(true);
    expect(inside.name).toBeGreaterThan(70);
    for (const name of ['Share invite', 'TV', 'Leave']) await expect(hana.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
    // …and someone dropping out says so in full, over nothing that matters
    await hana.locator('[data-game="rummy-500"]').first().click();
    await hana.locator('.dealbar button.primary').click();
    if (size.width < size.height) await hana.getByText('Continue anyway').click();
    await gus.close();
    const said = hana.locator('.dropped');
    await expect(said).toContainText('Christopher Leeds has dropped out.', { timeout: 20_000 });
    const [box, stock] = [(await said.boundingBox())!, (await hana.locator('main .zones [data-zone]').first().boundingBox())!];
    expect(box.y + box.height).toBeLessThanOrEqual(stock.y + 1);
    expect(await said.locator('span').evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  });
}
