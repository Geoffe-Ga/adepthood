import { expect, test, type Locator } from '@playwright/test';

import { backendUrl, signUp, tokenFor } from './journalHabitsBrowserSupport';
import { body as bodyField, selection, selectRange } from './markdownFieldBrowserSupport';

/**
 * The journal's inline marks and links, end to end (#3253, #3255): typed by
 * hand, or put on by the keyboard and the toolbar, stored byte for byte, and
 * read back as real elements after a cold reload. That each mark leaves the
 * caret where the mirror draws it is measured in journal-live-markdown.
 */

test('the inline marks and links render after a cold reload while the source stays unchanged (#3253)', async ({
  page,
}) => {
  const email = await signUp(page, 'journal-markdown-inline');
  const token = await tokenFor(page.request, email);
  const body =
    'I ~~hated~~ ==loved== the `*quiet*` at [the lake](https://example.org/lake) #rest\nsee https://example.org/map, not [this](javascript:alert(1))';
  await page.getByTestId('journal-new-entry').click();
  const createResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/journal/',
  );
  await page.getByTestId('journal-title-input').fill('Marked page');
  const field = page.getByTestId('journal-body-input');
  await field.click();
  await page.keyboard.type(body);
  await expect(field).toHaveValue(body);

  // The mirror styles each mark as it is typed, and never as something to press.
  const mirror = page.getByTestId('journal-body-mirror');
  await expect(mirror.locator('[data-testid^="journal-live-link-"]')).toHaveText([
    'the lake',
    'https://example.org/map',
  ]);
  await expect(mirror.locator('a')).toHaveCount(0);

  const [created] = await Promise.all([
    createResponse,
    page.getByTestId('journal-finish-button').click(),
  ]);
  expect(created.ok()).toBe(true);
  const entryId = ((await created.json()) as { id: number }).id;

  const expectMarks = async (): Promise<void> => {
    const read = page.getByTestId('journal-body-read');
    const marked = (style: string): Locator =>
      read.locator(`[data-testid^="journal-markdown-${style}-"]`);
    await expect(marked('strike')).toHaveText('hated');
    await expect(marked('strike')).toHaveCSS('text-decoration-line', 'line-through');
    await expect(marked('highlight')).toHaveText('loved');
    await expect(marked('code')).toHaveText('*quiet*');
    await expect(marked('code')).toHaveCSS('font-family', /monospace/u);
    await expect(marked('tag')).toHaveText('#rest');
    await expect(marked('link')).toHaveText(['the lake', 'https://example.org/map']);
    await expect(marked('link').nth(0)).toHaveAttribute('href', 'https://example.org/lake');
    await expect(marked('link').nth(1)).toHaveAttribute('href', 'https://example.org/map');
    await expect(read).toContainText(
      'see https://example.org/map, not [this](javascript:alert(1))',
    );
    for (const raw of ['~~', '==', '`', '](https']) await expect(read).not.toContainText(raw);
  };
  await expectMarks();

  await expect
    .poll(async () => {
      const stored = await page.request.get(`${backendUrl()}/journal/${entryId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return ((await stored.json()) as { message: string }).message;
    })
    .toBe(body);

  await page.reload();
  await page.getByTestId(`journal-shelf-open-${entryId}`).click();
  await expectMarks();

  // Pressing the link opens its address in a new tab and leaves the entry where it is.
  await page
    .context()
    .route('https://example.org/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>The lake</title>' }),
    );
  const entryUrl = page.url();
  const [opened] = await Promise.all([
    page.context().waitForEvent('page'),
    page.getByTestId('journal-body-read').getByRole('link', { name: 'the lake' }).click(),
  ]);
  await expect(opened).toHaveURL('https://example.org/lake');
  expect(page.url()).toBe(entryUrl);
  await expect(page.getByTestId('journal-body-read')).toBeVisible();
});

test('strike, link and heading work from the keyboard and the toolbar, and survive a reload (#3255)', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const email = await signUp(page, 'journal-live-commands');
  const token = await tokenFor(page.request, email);
  await page.getByTestId('journal-new-entry').click();
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/journal/',
  );
  await page.getByTestId('journal-title-input').fill('Marked by hand');
  const field = bodyField(page);
  await field.click();
  await page.keyboard.type('by the lake we swam');
  await page.keyboard.press('Enter');
  await page.keyboard.type('cold and warm');
  const press = (name: string) =>
    page.getByTestId('journal-format-toolbar').getByRole('button', { name, exact: true }).click();

  // Keyboard: a link waits for its address, with the caret where that goes.
  await page.evaluate(() => navigator.clipboard.writeText('not an address'));
  await selectRange(field, 3, 11);
  await page.keyboard.press('ControlOrMeta+k');
  await expect(field).toHaveValue('by [the lake]() we swam\ncold and warm');
  expect(await selection(field)).toEqual([14, 14]);
  await page.keyboard.type('https://example.org/lake');
  const linked = 'by [the lake](https://example.org/lake) we swam';
  await expect(field).toHaveValue(`${linked}\ncold and warm`);

  // Keyboard strike, then the same command from the toolbar on another word.
  const second = linked.length + 1;
  await selectRange(field, second, second + 'cold'.length);
  await page.keyboard.press('ControlOrMeta+Shift+x');
  await expect(field).toHaveValue(`${linked}\n~~cold~~ and warm`);
  const warm = second + '~~cold~~ and '.length;
  await selectRange(field, warm, warm + 'warm'.length);
  await press('Strikethrough');
  await expect(field).toHaveValue(`${linked}\n~~cold~~ and ~~warm~~`);
  await expect(page.getByTestId('journal-format-strike')).toHaveAttribute('aria-pressed', 'true');
  await press('Strikethrough');
  await expect(field).toHaveValue(`${linked}\n~~cold~~ and warm`);

  // Toolbar link, filled from a clipboard that holds an address.
  await page.evaluate(() => navigator.clipboard.writeText('https://example.org/map'));
  await selectRange(field, warm, warm + 'warm'.length);
  await press('Link');
  const marked = `${linked}\n~~cold~~ and [warm](https://example.org/map)`;
  await expect(field).toHaveValue(marked);

  // The heading level by keyboard, then one step on from the toolbar.
  await selectRange(field, 1, 1);
  await page.keyboard.press('ControlOrMeta+Alt+1');
  await expect(field).toHaveValue(`# ${marked}`);
  await press('Heading: level 1. Press for level 2.');
  const message = `## ${marked}`;
  await expect(field).toHaveValue(message);
  await expect(field).toBeFocused();

  const entryId = ((await (await created).json()) as { id: number }).id;
  await page.getByTestId('journal-finish-button').click();
  await expect(page.getByTestId('journal-body-read')).toBeVisible();
  await expect
    .poll(async () => {
      const stored = await page.request.get(`${backendUrl()}/journal/${entryId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return ((await stored.json()) as { message: string }).message;
    })
    .toBe(message);

  await page.reload();
  await page.getByTestId(`journal-shelf-open-${entryId}`).click();
  const read = page.getByTestId('journal-body-read');
  await expect(read.locator('h2')).toHaveText('by the lake we swam');
  await expect(read.locator('[data-testid^="journal-markdown-strike-"]')).toHaveText('cold');
  const links = read.locator('[data-testid^="journal-markdown-link-"]');
  await expect(links).toHaveText(['the lake', 'warm']);
  await expect(links.nth(1)).toHaveAttribute('href', 'https://example.org/map');
});
