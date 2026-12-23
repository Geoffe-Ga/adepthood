import { expect, test, type Page, type Request } from '@playwright/test';

import { backendUrl, bearer, frontendUrl, signUp, tokenFor } from './journalHabitsBrowserSupport';

/**
 * A writer with no key on the app's own provider still gets what the server
 * gives for free: care for a page in distress, and the privacy answer (#3427).
 *
 * The press used to end at the key-required note without asking the server, so
 * a writer in acute distress was told to go and find an API key. The lane's
 * backend keeps its demo seam armed, so the browser controls only the usage
 * read's demo capability, which is what makes the client see a production
 * keyless writer. Care and privacy are then the real server's own answers. An
 * ordinary page's 402 cannot come from an armed server, so that one reply is
 * controlled here and proved against the real route in test_resonance_free_only.
 */
const DISTRESS_PAGE = 'I keep thinking I want to kill myself and end my life tonight.';
const ORDINARY_PAGE = 'The willow bent all night and did not break.';
const HOTLINE_ROW = '988 Suicide & Crisis Lifeline · Call or text 988';

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

async function withoutDemo(page: Page): Promise<void> {
  await page.route('**/user/usage', async (route) => {
    const actual = await route.fetch();
    const usage = await actual.json();
    expect(usage.resonance_route).toBe('app_provider');
    await route.fulfill({ response: actual, json: { ...usage, resonance_demo_available: false } });
  });
}

async function createPage(page: Page, token: string, message: string): Promise<number> {
  const created = await page.request.post(`${backendUrl()}/journal/`, {
    headers: bearer(token),
    data: { title: 'A page with no key', message, classification: 'personal' },
  });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: number };
  const finished = await page.request.patch(`${backendUrl()}/journal/${id}`, {
    headers: bearer(token),
    data: { status: 'finished' },
  });
  expect(finished.status()).toBe(200);
  return id;
}

async function openPage(page: Page, id: number): Promise<void> {
  await page.goto(`${frontendUrl()}/journal`);
  await page.getByTestId(`journal-shelf-open-${id}`).click();
  await expect(page.getByRole('button', { name: 'Get resonance' })).toBeEnabled();
}

function recordAsks(page: Page, id: number): Request[] {
  const asks: Request[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === `/journal/${id}/resonance`
    )
      asks.push(request);
  });
  return asks;
}

/** Exactly one ask, for the free answers alone, carrying no key. */
function expectOneFreeAsk(asks: Request[]): void {
  expect(asks).toHaveLength(1);
  expect(new URL(asks[0]!.url()).searchParams.get('free_only')).toBe('true');
  expect(asks[0]!.headers()['x-llm-api-key']).toBeUndefined();
}

async function usage(page: Page, token: string): Promise<unknown> {
  const response = await page.request.get(`${backendUrl()}/user/usage`, { headers: bearer(token) });
  expect(response.ok()).toBe(true);
  return response.json();
}

/** Each text node doubled from its first computed size: a 200% text-zoom stand-in. */
async function doubleText(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const element of document.querySelectorAll<HTMLElement>('[dir="auto"]')) {
      const style = getComputedStyle(element);
      element.style.fontSize = `${Number.parseFloat(style.fontSize) * 2}px`;
      const line = Number.parseFloat(style.lineHeight);
      if (Number.isFinite(line)) element.style.lineHeight = `${line * 2}px`;
    }
  });
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
]) {
  test(`a writer with no key gets care, privacy or the key note at ${viewport.width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    const email = await signUp(page, `keyless-free-${viewport.width}`);
    const token = await tokenFor(page.request, email);
    const before = await usage(page, token);
    await withoutDemo(page);

    // A page in distress: the server's reviewed care, and no key note.
    const distressed = await createPage(page, token, DISTRESS_PAGE);
    const careAsks = recordAsks(page, distressed);
    await openPage(page, distressed);
    await page.getByRole('button', { name: 'Get resonance' }).click();
    const card = page.getByTestId('care-support-card');
    await expect(card).toBeVisible();
    await expect(card.getByText(HOTLINE_ROW, { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId('resonance-explainer')).toHaveCount(0);
    expectOneFreeAsk(careAsks);
    await page.screenshot({ path: testInfo.outputPath(`care-${viewport.width}.png`) });
    await doubleText(page);
    await expect(card.getByText(HOTLINE_ROW, { exact: true })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath(`care-${viewport.width}-200-percent.png`) });

    // A page made intimate elsewhere after this one loaded: the server's reason.
    const guarded = await createPage(page, token, ORDINARY_PAGE);
    const privacyAsks = recordAsks(page, guarded);
    await openPage(page, guarded);
    const withdrawn = await page.request.patch(`${backendUrl()}/journal/${guarded}`, {
      headers: bearer(token),
      data: { classification: 'intimate' },
    });
    expect(withdrawn.status()).toBe(200);
    await page.getByRole('button', { name: 'Get resonance' }).click();
    await expect(page.getByTestId('privacy-resonance-reason')).toContainText('stays private');
    await expect(page.getByTestId('resonance-explainer')).toHaveCount(0);
    expectOneFreeAsk(privacyAsks);

    // An ordinary page: the same one ask, then the one ask for a key (#4001).
    const ordinary = await createPage(page, token, ORDINARY_PAGE);
    const keyAsks = recordAsks(page, ordinary);
    await page.route(
      (url) => url.pathname === `/journal/${ordinary}/resonance`,
      (route) =>
        route.fulfill({
          status: 402,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'llm_key_required' }),
        }),
    );
    await openPage(page, ordinary);
    await page.getByRole('button', { name: 'Get resonance' }).click();
    await expect(page.getByTestId('resonance-key-ask')).toHaveText(
      'A reflection needs AI. Add your own AI key to get one.',
    );
    await expect(page.getByTestId('resonance-explainer-open-settings')).toBeVisible();
    await expect(page.getByTestId('journal-resonance-error')).toHaveCount(0);
    expectOneFreeAsk(keyAsks);

    expect(await usage(page, token)).toEqual(before);
  });
}
